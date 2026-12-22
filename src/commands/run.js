// src/commands/run.js
//
// TD-98 阶段 2e-3（TD-98 收尾）：run 命令族从 cli.js 拆出。
//
// 命令族：run <agentId>
// 这是核心派工闭环——RunManager 驱动、background fork、scorecard 门控、失败诊断注入。
//
// 对外导出：runCommand / runAndWait
// 模块内部 helper（不导出）：loadScorecardRules / parseScorecardRules /
//   loadScorecardFromTranscript / spawnBackgroundRunner
//
// 依赖：
//   - 共享工具：./shared.js（parseOptions/loadPrompt/newRunManager/resolveIsolateFlag）
//   - CLI help：../cliHelp.js（COMMAND_NAMES 顶层命令名闭集 / RUN_USAGE_TEXT 用法页）
//   - 外部模块：../transcript.js（JsonlTranscript/readTranscript）、../cliRunSummary.js
//     （renderRunSummary）
//   - 动态 import（runAndWait catch 块）：../diagnosis.js、../transcript.js
//   - node built-in：fs/promises（readFile）、child_process（spawn）、path（join/resolve/dirname）、
//     url（fileURLToPath）
//
// 路径修正（TD-98 阶段 2e-3，从 src/cli.js 搬到 src/commands/run.js）：
//   1. backgroundRunner.js：原 join(dirname(import.meta.url), "backgroundRunner.js") 解析到
//      src/backgroundRunner.js；现在多一层 .. → src/backgroundRunner.js（src/commands/ -> src/）。
//   2. runAndWait 动态 import：./diagnosis.js → ../diagnosis.js，./transcript.js → ../transcript.js。

import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { readTranscript, findFirstBound } from "../transcript.js";
import { renderRunSummary } from "../cliRunSummary.js";
// R18 (TD-128 W1)：scorecard 报表事实读取的绑定作用域——metrics.js 单一定义处
// （boundReportScope；commands → core 下向边，与 runs.js 既有 metrics import 同款）。
import { boundReportScope } from "../metrics.js";
import { parseOptions, loadPrompt, newRunManager, resolveIsolateFlag, resolveReadOnlyFlag, resolveInputFlag, lanesDocForCall, cliWaitOptions } from "./shared.js";
import { resolveDispatchTarget, listRoleLibrary, laneDispatchHold, dispatchHoldAdvisoryLine } from "../dispatchResolution.js";
// 0097 §4：派发时回显所选车道一行事实（只陈列非推荐；fail-open——null 不打印）。
import { laneFactsLine } from "../application/laneFactsLine.js";
// 第 156 批：laneRules（规则条数 + 指针 + 此刻高峰快照——stderr 行与 JSON
// 字段同源，208 批起不再复制规则全文）与 label（[车道] 任务名，TD-384）。单一
// 构造/渲染；依赖边由 test/registry-roles/laneTraits.test.js 钉。修正一：取规则
// 那一跳抛错用共享降级形；label 与 Owner 看板同一条脱敏链（createSecretRedactor）。
import { buildLaneRules, degradedLaneRules, renderLaneRulesLines } from "../application/laneRules.js";
import { buildDispatchLabel, appendLabelHint, isUsableLabel } from "../application/dispatchLabel.js";
import { createSecretRedactor } from "../secretRedaction.js";
import { readRegistry, readRegistryAttempt } from "../registry.js";
import { prepareDeliveryRequest } from "../delivery.js";
import { COMMAND_NAMES, RUN_USAGE_TEXT } from "../cliHelp.js";
// M9-2A: background dispatch delegated to shared application service.
// Round 6 Bundle R6-A (F-5-12): DeliveryCwdRequiredError is the typed refusal
// for a --background delivery dispatch without an explicit --cwd.
// R10-A: assertValidModelOverride is the core SSOT shape gate for the
// per-dispatch --model override (hosted in src/run/dispatchInputs.js;
// re-exported through runManager.js and runDispatch per the typed-error
// precedent).
// R11-1: assertValidReasoningOverride is the same SSOT discipline for the
// per-dispatch --reasoning effort override (closed REASONING_EFFORTS set).
import { dispatchRun, DeliveryCwdRequiredError, CONTINUABLE_OFF_FOREGROUND, assertValidModelOverride, assertValidReasoningOverride } from "../application/runDispatch.js";
// M12-7/0114：CLI background continuable 与 MCP 同一能力门——共享工厂构造的
// backend 实例用于 supportsSessionReuse 判定（构造零副作用）。
import { backendFor as factoryBackendFor, backendCapabilitySnapshot } from "../backends/factory.js";
// 决定 0072（第 260 批）：requireCommands × backend 提示与 registry validate 同一处判定。
import { requireCommandsExitCodeWarning } from "../scorecard.js";
// ADR 0035 S3: dispatch-startup advisory line renderer (repo resource counts;
// fail-open — any git failure/timeout omits the line entirely).
import { renderDispatchResourceAdvisory } from "../dispatchResourceAdvisory.js";
import { renderMcpHostAdvisory } from "../application/mcpWorkspaceActivation.js";
import { assertNotNestedDispatchContext } from "../nestedDispatchGuard.js";
// 第 346 批：派发时按路线核对（唯一门控模块 routeCheck；拒派=typed
// LaneOffRouteError，零副作用；核对事实随派发进 run.started.route）。
import {
  checkWorkerDispatchRoute,
  resolveDispatchPurpose,
  routeReceiptValue,
  recordRouteRotation,
  WORKER_ROUTE_PURPOSES,
} from "../application/routeCheck.js";
import { defaultRouteStatePath } from "../application/routeState.js";
// TD-319：报错输出口渲染 + 有意分行的报错构造（派发选择器拒绝 / delivery-spec
// 内层提示），行内控制字符可见化、行数不变。
import { linesError, renderErrorText } from "../safeText.js";

async function loadScorecardRules(options) {
  if (options.scorecardRules && options.scorecardRulesFile) {
    throw new Error("--scorecard-rules and --scorecard-rules-file are mutually exclusive");
  }
  if (options.scorecardRulesFile) {
    options.scorecardRules = await readFile(resolve(options.scorecardRulesFile), "utf8");
    options.scorecardRulesSource = "--scorecard-rules-file";
  } else if (options.scorecardRules) {
    options.scorecardRulesSource = "--scorecard-rules";
  }
  return options;
}

/**
 * TD-103 Phase 3C-1: Load and validate a delivery spec from a JSON file.
 *
 * The file contains the existing RunManager delivery request:
 *   { mode: "git_commit_v1", allowedPaths: [...], verificationCommands: [...] }
 *
 * Validates through the existing prepareDeliveryRequest() SSOT — does not
 * duplicate mode/path/verification rules. Returns the validated delivery
 * object suitable for RunManager.start({delivery}), or undefined if no
 * --delivery-spec-file was given.
 *
 * 第 137a 批起导出：`runs continue --delivery-spec-file`（runs.js）用同一个解析器
 * 与文件格式，不在别处复制第二份。
 *
 * @param {object} options — parsed CLI options
 * @returns {Promise<object|undefined>} validated delivery request or undefined
 */
export async function loadDeliverySpec(options) {
  if (!options.deliverySpecFile) return undefined;
  const raw = await readFile(resolve(options.deliverySpecFile), "utf8");
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`--delivery-spec-file must contain valid JSON: ${options.deliverySpecFile}`);
  }
  // Validate through SSOT — throws DeliveryError on schema violations.
  // A-3（friction 2026-08-15 #3）：带 {"delivery": ...} 外层包装的 spec 会在 SSOT
  // 处被拒（第 135 批起 mode 可省，包装形状通常先在 allowedPaths 上拒绝）——
  // catch-and-annotate：只在既有拒绝上追加 INNER 提示，不接受任何新输入，
  // SSOT 仍是拒绝权威。
  //
  // 第 165 批（TD-394）：correctable / continuable 已从派发规格删除。旧规格文件
  // 里出现这两个字段时**明确拒绝**并给一句迁移提示——不能静默忽略：旧的
  // continuable:false 原本是显式关闭，静默忽略会把它变成自动开启。
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
    && (parsed.correctable !== undefined || parsed.continuable !== undefined)) {
    throw new Error(
      "--delivery-spec-file: the correctable and continuable fields were removed "
      + "(the switch no longer exists). Every background run whose backend supports in-flight "
      + "correction can be corrected in flight; a delivery run is continuable automatically when "
      + "the environment permits. Remove the field and retry.",
    );
  }
  let validated;
  try {
    validated = prepareDeliveryRequest(parsed);
  } catch (error) {
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)
        && typeof parsed.delivery === "object" && parsed.delivery !== null) {
      // TD-319：两行有意分行（原拒绝 + INNER 提示）——linesError 构造，
      // .message 与改前 join("\n") 逐字一致。
      throw linesError([
        error.message,
        `(hint: --delivery-spec-file expects the INNER delivery object {"allowedPaths": [...], ...} — remove the outer {"delivery": ...} wrapper)`,
      ]);
    }
    throw error;
  }
  return {
    mode: validated.mode,
    allowedPaths: validated.allowedPaths,
    ...(validated.verification.commands.length > 0
      ? { verificationCommands: validated.verification.commands }
      : { verificationUnavailableReason: validated.verification.unavailableReason }),
    // M12-6 (FR-05): forward Lead-authored setup commands when declared.
    ...(validated.verification.setupCommands?.length > 0
      ? { verificationSetupCommands: validated.verification.setupCommands }
      : {}),
    // M12-13: forward the per-command execution timeout when declared (absent →
    // zero drift on the spec-derived request).
    ...(validated.verification.verificationTimeoutMs !== undefined
      ? { verificationTimeoutMs: validated.verification.verificationTimeoutMs }
      : {}),
  };
}

/**
 * 解析 --scorecard-rules 的值（JSON 字符串）。
 * 例：'{"requireCommands":["npm test"],"requireFiles":["out.js"]}'
 */
function parseScorecardRules(raw, source = "--scorecard-rules") {
  if (typeof raw !== "string") return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`${source} must be valid JSON, got: ${raw}`);
  }
}

// P4 决策A：从 transcript 取已落盘的 scorecard.checked 事件（runManager 无论通过/失败
// 都 append）。无 scorecard（run 没配规则）→ null，renderRunSummary 不输出 scorecard 段。
// R18 (TD-128 W1)：scorecard 事实读取绑定到本 run 信封（boundReportScope 单一定
// 义处；首条纪律与修复前 events.find 的首条序语义一致）——本 run 无自身
// scorecard.checked 时，外 run/伪造尾条不再供给 run 汇总的 scorecard 段。
// R18 起导出（导出仅为探针位：test/run-lifecycle/boundReadSweep.test.js 直测
// 篡改形状；调用面仍只有本文件的 runCommand）。
export async function loadScorecardFromTranscript(transcriptPath, runId = null) {
  try {
    const events = await readTranscript(transcriptPath);
    const scope = boundReportScope(events, runId);
    const sc = scope
      ? findFirstBound(scope, "scorecard.checked", runId)
      : events.find((e) => e.type === "scorecard.checked");
    return sc ? { passed: sc.passed, checks: sc.checks } : null;
  } catch {
    return null; // transcript 读失败不阻断 header 渲染
  }
}

// P2（M7）→ M9-2A：fork detached runner 托管一个 background run。
// 派发逻辑已提取到共享 application service (dispatchRun)；本函数只负责 CLI 适配——
// 选项整理 + 把 service 结构化结果映射到既有 JSON 输出契约（不变）。
async function spawnBackgroundRunner(agentId, options, config, delivery, resolvedFrom, laneRules = null, registryHandle = null, routeInfo = null) {
  if (options.scorecardRules) {
    parseScorecardRules(options.scorecardRules, options.scorecardRulesSource);
  }
  // TD-98 阶段 2e-3 路径修正：本模块在 src/commands/，backgroundRunner.js 在 src/。
  const runnerPath = join(dirname(fileURLToPath(import.meta.url)), "..", "backgroundRunner.js");
  // 测试缝（同 loadLanesConfigFn / readRegistry 模式）：CLI 适配层只做选项整理与
  // 输出映射，允许注入共享 service 以断言穿线形状而不 fork 真实 runner。
  const runDispatch = typeof config?.dispatchRunFn === "function" ? config.dispatchRunFn : dispatchRun;
  let result;
  try {
    result = await runDispatch({
      agentId,
      prompt: options.prompt ?? "",
      registryPath: resolve(options.registry ?? config.registry),
      // b158a 修复一：后台派发用 runCommand 解析块的同一个注册表句柄（一次调用恰一个）。
      registry: registryHandle,
      runDir: resolve(options.runDir ?? config.runDir),
      runId: options.runId,
      cwd: options.cwd,
      waitTimeout: options.waitTimeout ? Number(options.waitTimeout) : undefined,
      // M10-pre closeout: thread server-owned global config.waitTimeout to the runner.
      globalWaitTimeout: config.waitTimeout,
      pollInterval: options.pollInterval ?? config.pollInterval ?? 1000,
      scorecardRules: options.scorecardRules,
      scorecardMode: options.scorecardMode,
      // M9-2A (§70)：background 路径不再静默忽略 requireCertified——与 foreground 一致透传。
      requireCertified: Boolean(options.requireCertified),
      // Round 4 Bundle B: thread the read-only declaration (validated against
      // --delivery-spec-file up in runCommand) to the shared dispatch service —
      // the runner receives --isolate --read-only and RunManager.start persists
      // the exactly-once declaration fact.
      readOnly: resolveReadOnlyFlag(options),
      // 参考文件（--input，可重复）：派发服务在任何副作用之前校验。
      inputs: resolveInputFlag(options),
      // M9-7A: forward validated delivery request for background delivery runs.
      delivery,
      // 第 165 批（TD-394）：continuable / correctable 不再是派发入参——在途纠偏
      // 按后端能力推导，交付谱系根按决定 0133 的自动规则建立。
      // M12-7/0114/0133：能力门与 MCP 同源——由共享工厂构造的 backend 声明判定
      // supportsSessionReuse 与环境条件（构造零副作用，不按名分支）；自动续修
      // 同样靠它，故恒透传。
      backendFor: (agent) => factoryBackendFor(agent),
      // 0045 W4d：别名派发同样走 lane/role 执行，但身份注记仍是 alias。
      ...(resolvedFrom === "alias" ? { resolvedFrom: "alias" } : {}),
      // R10-A: per-dispatch model override (already shape-gated + certified-
      // exclusive up in runCommand). undefined when absent = byte-compatible.
      modelOverride: options.model,
      // R11-1: per-dispatch reasoning effort override (already closed-set-gated
      // + certified-exclusive up in runCommand). undefined when absent =
      // byte-compatible.
      reasoningOverride: options.reasoning,
      // 0045 W2b：显式车道+角色穿线到 detached runner（runner 侧重解析生效，
      // R3 "启动前重查"）。前台路径不经此（resolvedTarget 直达 start）。
      resolvedLane: options.lane,
      resolvedRole: options.role,
      // 第 346 批：派发时路线核对的事实（入口已过形状门；null = 没做核对，
      // argv 与事实字节不变）。
      ...(routeInfo?.fact ? { routeFact: routeInfo.fact } : {}),
      // 0045 W4b：alias 派发的角色注记（生效复用策略按角色取；runCommand 在调用
      // 前把它放进 options.resolvedRoleId——本函数无 resolvedTarget 作用域）。
      ...(options.resolvedRoleId !== undefined ? { resolvedRoleId: options.resolvedRoleId } : {}),
      // 隔离三态与标签按前台语义原样穿线（--isolate→true / --no-isolate→false /
      // 都不给→undefined 沿用配置；--tag 可重复，parseOptions 已收齐）。
      isolate: resolveIsolateFlag(options),
      tags: options.tag,
      runnerPath,
      // M11-11C: CLI dispatch is a one-shot process — there is no stable Lead
      // session across CLI invocations, so reusable experts always start a fresh
      // provider conversation here (a one-shot leadSession yields a unique reuse
      // key with no prior entry ⇒ first turn). The MCP server is the only caller
      // that supplies a stable Lead session for actual reuse.
      // 第 265 批：把"一次性"如实告诉共享服务——只读派发改走可续谱系根
      // （run_lineage），追问上一轮用 runs continue，而不是一轮就结束的
      // lead_workspace 首轮（那个首轮在 CLI 里永远复用不了）。
      leadSession: randomUUID(),
      leadSessionOneShot: true,
    });
  } catch (error) {
    // TD-110 (D2 A3)：sessionReuse 拒绝加 flag 指引。按 error.name 识别 shared
    // service 的 typed error（前景：前台路径不解析 sessionReuse，只有 background
    // 派发经 dispatchRun 可达）。打印原闭集 message（不重写）+ 一行静态指引——
    // 指引是固定安全文本，不拼接任何动态内容。其他错误原样上抛（顶层 catch 不变）。
    if (error && error.name === "SessionReuseWorkspaceRequiredError") {
      console.error(renderErrorText(error));
      console.error("pass --cwd <git-root> for sessionReuse agents");
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  if (!result.accepted) {
    console.log(JSON.stringify({
      runId: result.runId,
      agentId: result.agentId,
      transcript: result.transcriptPath,
      background: true,
      terminalAccepted: false,
      terminalState: result.terminalState,
      // 决定 0133：续修回显（所有派发都带；被拒的派发没建成谱系根）。
      continuable: result.continuable === true,
      note: `not forked: transcript already terminal (${result.terminalState}); wait to settlement: \`wao runs wait ${result.runId} --until-settled\`; exit 6 is a reminder — continue with its re-arm command`,
    }, null, 2));
    return;
  }
  // 决定 0072（第 260 批）：受理回执的 requireCommands × backend 提示。与 registry
  // validate 同一判定/同一文案；只提示、不拒绝——stderr 一行，不改 JSON 与退出码。
  if (typeof result.scorecardAdvisory === "string" && result.scorecardAdvisory.length > 0) {
    console.error(`[wao] advisory: ${result.scorecardAdvisory}`);
  }
  // 第 156 批修正一（TD-384）：label 只构造一次，JSON 字段与 note 末尾的命名
  // 提示共用；抛错/越界值按缺省（字段省略、提示不加），脱敏链与 Owner 看板同源。
  let label = null;
  try {
    label = buildDispatchLabel({
      lane: agentId,
      prompt: options.prompt ?? "",
      fallbackId: result.runId,
      redactString: createSecretRedactor(process.env).redactString,
    });
  } catch {
    label = null;
  }
  if (!isUsableLabel(label)) label = null;
  console.log(JSON.stringify({
    runId: result.runId,
    agentId: result.agentId,
    transcript: result.transcriptPath,
    background: true,
    // 第 156 批（TD-384）：[<车道>] <任务名>——宿主后台任务的结构化名字（取不到
    // 标题退回 runId）；note 末尾的命名短提示与之同源。
    ...(label != null ? { label } : {}),
    // 第 156 批：Owner 规则原文 + 此刻高峰快照（与 stderr 同一构造；失败只降级
    // 该字段）。与 laneFacts 不同，它进 JSON——Lead 筛 JSON 时规则不再被滤掉。
    ...(laneRules != null ? { laneRules } : {}),
    // 决定 0133：续修回显。continuable 所有派发都带；缺省（自动）下带交付的派发
    // 没开成时再带闭集原因 continuableOff（非交付派发、显式关闭不带）。
    continuable: result.continuable === true,
    ...(result.continuableOff !== undefined ? { continuableOff: result.continuableOff } : {}),
    // R10-A: echo the EFFECTIVE model ({...(registry model), id: override} —
    // siblings included) so a mistyped model id is visible NOW, not turns
    // later when the provider rejects it. Present only when --model was given
    // (ordinary dispatches stay byte-identical).
    ...(result.effectiveModel ? { model: result.effectiveModel } : {}),
    // R11-1: echo the EFFECTIVE reasoning policy ({...(registry reasoning),
    // effort: override}) under the same advisory discipline. Present only
    // when --reasoning was given (ordinary dispatches stay byte-identical).
    ...(result.effectiveReasoning ? { reasoning: result.effectiveReasoning } : {}),
    // 第 346 批：路线核对结果（符合路线 = 字符串 "ok"；其余 = 事实对象
    // {purpose, verdict, expected, why?}）。没写路线表/只读派发 = 键缺省。
    ...(routeInfo?.fact ? { route: routeReceiptValue(routeInfo.fact) } : {}),
    note: appendLabelHint(
      "detached runner owns lifecycle (token gate / observation-deadline notice / natural terminal — deadline expiry only reminds, it never stops the worker). Wait to settlement: `wao runs wait <runId> --until-settled`; exit 6 is a reminder — continue with its re-arm command.",
      label,
    ),
  }, null, 2));
  // 第 346 批：新派受理（真的起了运行）后记一次轮换（quiet——失败吞掉、不回执）。
  await recordDispatchRotationQuietly(routeInfo, result.runId, config);
}

/** 第 346 批：受理后的轮换记录（rotationEligible=路线表在场才记；路径注入缝
 *  config.routeStatePath，缺省生产路径；recordRouteRotation 内部吞错）。 */
async function recordDispatchRotationQuietly(routeInfo, runId, config) {
  if (!routeInfo?.rotationEligible || typeof runId !== "string" || runId.length === 0) return;
  await recordRouteRotation({
    purpose: routeInfo.purpose,
    lane: routeInfo.lane,
    runId,
    at: Date.now(),
    ...(config?.routeStatePath !== undefined ? { routeStatePath: config.routeStatePath } : { routeStatePath: defaultRouteStatePath() }),
  });
}

export async function runCommand(args, config) {
  // 0047 L1：CLI 入口门——worker 上下文先于注册表解析拒绝（否则 worker 会看到
  // 困惑的 ENOENT 而不是 0047 文案；真机 dogfood run_20261006200100467i0ddgr 实证
  // 的分层修正）。--help 短路仍在前（只读用法页不设防）。
  if (args[0] !== "--help" && args[0] !== "-h") {
    assertNotNestedDispatchContext();
  }
  // A-2（friction 2026-08-15 #2）：run --help 打印用法页。--help 必须是 run 之后
  // 的第一个参数（run <agentId> --help 会被 parseOptions 当布尔 flag 吞掉，
  // 用法页只在这一位短路）。
  if (args[0] === "--help" || args[0] === "-h") {
    console.log(RUN_USAGE_TEXT);
    return;
  }
  const [agentId0, ...tail] = args;
  // 0045 W2：flags-only 形态（--lane/--role 显式派发无位置 agentId）。args[0]
  // 以 "--" 开头时全部走 parseOptions；agentId 留空由下方 lane/role 解析闭集
  // 判定（只给 lane 或只给 role 或全空 → dispatch_selector_invalid）。
  const flagsOnly = typeof args[0] === "string" && args[0].startsWith("--");
  let [agentId, ...rest] = flagsOnly ? [undefined, ...args] : [agentId0, ...tail];
  const options = parseOptions(flagsOnly ? rest : tail);
  if (!agentId && !flagsOnly) {
    throw new Error("run requires <agentId>");
  }
  if (!agentId && !options.lane && !options.role) {
    throw new Error("run requires <agentId> (or --lane <lane> --role <role>)");
  }
  // A-1（friction 2026-08-15 #1）：agentId 位置误填了顶层命令名（如 `run status ...`）
  // → did-you-mean 提示。纯检查、零副作用，先于超时校验/文件读取/manager 构造。
  if (agentId && COMMAND_NAMES.includes(agentId) && !options.prompt && !options.promptFile) {
    throw linesError([
      "Provide --prompt or --prompt-file",
      `(hint: "${agentId}" is a top-level WAO command, not an agentId — did you mean \`${agentId} ...\` without the \`run\` prefix? Full list: \`npm run cli -- help\`)`,
    ]);
  }
  // M10-pre closeout-3: validate ALL timeout values at the CLI boundary BEFORE any
  // side effects (loadDeliverySpec, manager.start, dispatchRun). This is the single
  // gate for the foreground path — RunManager.resolveWaitTimeout does not range-check.
  //
  // Two values are validated:
  //   1. Explicit --wait-timeout: if the flag is present at all (including empty string
  //      or whitespace), it must be a valid integer in [1000, 600000]. Empty/whitespace
  //      is NOT silently treated as "not provided" — it is rejected.
  //   2. Global config.waitTimeout: if config provides it, it must also pass the same
  //      bounded check. A corrupted config/default.json must not bypass the 10-minute cap.
  // Both checks happen before loadDeliverySpec / manager.start / dispatchRun.
  const { validateBoundedWaitTimeout } = await import("../application/timeoutPolicy.js");
  if (options.waitTimeout !== undefined && options.waitTimeout !== null) {
    validateBoundedWaitTimeout(Number(options.waitTimeout));
  }
  if (config?.waitTimeout !== undefined && config?.waitTimeout !== null) {
    validateBoundedWaitTimeout(config.waitTimeout);
  }
  // Round 6 Bundle R6-A (F-5-12): a BACKGROUND delivery dispatch requires an
  // explicit --cwd. dispatchRun builds the delivery ownership record
  // (run.background_submitted.cwd) from this exact flag; without it the run is
  // only rejected at `runs delivery review` time ("malformed ownership"), AFTER
  // the detached worker has burned the whole execution chain. Refuse at the argv
  // boundary instead: this is a pure flag-presence check placed with the other
  // pre-side-effect validations — before loadDeliverySpec reads the spec, before
  // loadPrompt, and long before transcript creation / worktree / fork (zero side
  // effects, typed closed-set error). Foreground delivery runs are intentionally
  // NOT gated here: their ownership authority is run.started.cwd (a complete fact
  // recorded from the resolved agent cwd), so this late-failure face does not
  // exist there. The MCP run_dispatch path is unaffected by construction — its
  // cwd is the host-proven workspace binding, never a CLI flag.
  if (options.background && options.deliverySpecFile && !options.cwd) {
    throw new DeliveryCwdRequiredError();
  }
  // R10-A: per-dispatch model override (--model <modelId>) — single-dispatch,
  // never persisted to the registry. Boundary shape gate + the hard mutual
  // exclusion with --require-certified, both BEFORE any side effect
  // (loadDeliverySpec, loadPrompt, manager.start, dispatchRun). The
  // authoritative start-level refusal (runManager.js) is the same semantics;
  // this early face gives the operator the flag-level fix guidance without
  // leaving a transcript behind. Value-insensitive by design: the
  // certification matrix is recorded per provider+model, so ANY override —
  // even one matching the registry id — voids the certified combination claim.
  if (options.model !== undefined) {
    assertValidModelOverride(options.model);
    if (options.requireCertified) {
      throw new Error(
        "--model is mutually exclusive with --require-certified "
        + "(model_override_certified_conflict): the certification matrix is recorded per "
        + "provider+model, so a one-off override invalidates the certified combination — "
        + "drop one of the two flags",
      );
    }
  }
  // R11-1: per-dispatch reasoning effort override (--reasoning <effort>) —
  // boundary closed-set gate + the hard mutual exclusion with
  // --require-certified, both BEFORE any side effect, mirroring the --model
  // block above. ANY override in play refuses the certified combination (the
  // reasoning block fires when the reasoning flag is present, naming
  // --reasoning in the text — the combined-policy refusal names the flag
  // actually at fault). Value-insensitive by design, same rationale.
  if (options.reasoning !== undefined) {
    assertValidReasoningOverride(options.reasoning);
    if (options.requireCertified) {
      throw new Error(
        "--reasoning is mutually exclusive with --require-certified "
        + "(reasoning_override_certified_conflict): the certification matrix is recorded per "
        + "provider+model under the registry's reasoning policy, so a one-off effort override "
        + "changes the execution envelope the certified combination was measured under — "
        + "drop one of the two flags",
      );
    }
  }
  // 第 346 批：--purpose 闭集门与 --why 形状门（都在任何副作用之前）。
  // --purpose 缺省推导见 resolveDispatchPurpose：带交付与普通派发都按 worker 算，
  // 只读派发不核对；--why 是偏离路线时的坚持理由（脱敏+限长后进 run.started.route）。
  if (options.purpose !== undefined && (typeof options.purpose !== "string" || !WORKER_ROUTE_PURPOSES.includes(options.purpose))) {
    throw new Error(
      `--purpose must be one of the closed set: ${WORKER_ROUTE_PURPOSES.join(" | ")} — omit it to default by dispatch kind (worker; --read-only dispatches are not checked)`,
    );
  }
  if (options.why !== undefined && (typeof options.why !== "string" || options.why.trim().length === 0)) {
    throw new Error("--why expects a non-empty reason text, e.g. --why \"用户指定\"");
  }
  // 0045 §1.4：lane/role 显式派发解析（任何 --registry 都与本安装车道表合成）。
  // explicit × --background 具名拒绝（后台穿线）；--explain 只打印解析结果零
  // 副作用；错误=闭集码+received+完整合法全集+修正例。
  let resolvedTarget = null;
  // TD-283：目标车道的 Owner 暂停派发说明——解析块内取（lanesDoc 已在作用域），
  // 块外打印。--explain 在块内早退，不受影响。
  let dispatchHoldLine = null;
  // 0097 §4：所选车道一行事实（解析块内取，块外打印；fail-open）。
  let laneFactsText = null;
  // 第 156 批：规则条数 + 指针 + 此刻高峰快照（解析块内取，块外打印；构造
  // 失败自降级为"不可用"行——fail-degrade，绝不阻塞派发）。laneRulesFn：测试缝。
  let laneRules = null;
  // 第 346 批：解析所得车道键（路线核对与轮换记录的"所选车道"）。legacy-agent
  // 裸键=车道键本身，与 dispatchHoldAdvisoryLine 的取法同一。
  let routeLaneId = null;
  const wantsLaneRole = options.lane !== undefined || options.role !== undefined;
  // 0045 W4d：别名派发也要经解析块（agentId 可能是车道别名）。原 A-1 顺序
  // （prompt 校验先于注册表解析）保持：无 prompt 时先拒绝，不触发解析。
  if (options.prompt === undefined && options.promptFile === undefined
    && options.deliverySpecFile === undefined && !options.explain
    && !COMMAND_NAMES.includes(agentId ?? "")) {
    throw new Error("Provide --prompt or --prompt-file");
  }
  const earlyDeliveryRef = { value: undefined };
  {
    // DC-5/A-3 原顺序：delivery spec 校验 + --isolate 检查先于注册表解析——
    // 解析块读磁盘注册表的 ENOENT 不得劫持 spec/isolate 的既有拒绝面。
    earlyDeliveryRef.value = await loadDeliverySpec(options);
    if (earlyDeliveryRef.value && !resolveIsolateFlag(options)) {
      throw new Error("delivery mode requires --isolate (persistent worktree isolation)");
    }
    // Round 4 Bundle B: --read-only is a Lead DECLARATION (advisory observation,
    // never a gate). Both rejections run before any side effect (manager.start /
    // dispatchRun / transcript write)——与 DC-5/A-3 同理上移到注册表解析之前：
    // 隔离 worktree 无私有 config/agents.json 时其 ENOENT 会劫持这两个声明
    // 冲突拒绝面（TD-239 批验收实测）。--explain 例外（验收会审 astra/sol 反例）：
    // explain 在解析块内短路返回解析 JSON，从不到达这些拒绝——保持该语义。
    //   - × --delivery-spec-file: a read-only run is observation, never a
    //     delivery — the combination is contradictory.
    //   - × --no-isolate: read-only forces isolation; explicitly demanding no
    //     isolation contradicts the declaration.
    if (!options.explain) {
      const readOnlyEarly = resolveReadOnlyFlag(options);
      if (readOnlyEarly && earlyDeliveryRef.value) {
        throw new Error(
          "--read-only is mutually exclusive with --delivery-spec-file "
          + "(read_only_delivery_conflict: a read-only run is advisory observation, never a delivery)",
        );
      }
      if (readOnlyEarly && resolveIsolateFlag(options) === false) {
        throw new Error(
          "--read-only requires isolation; --no-isolate contradicts a read-only declaration "
          + "(remove --no-isolate, or drop --read-only)",
        );
      }
    }
  }
  // b158a 修复一：本次调用的注册表句柄——解析块内合成一次，前台/后台派发块共用
  // 同一个对象（一次调用恰一个：解析、提示行、规则块、前台 start、后台 dispatchRun
  // 都从它取）；块外声明以便两处分岔都读它。
  let requestRegistry = null;
  let lanesMergeDoc = null;
  if (true) {
    const registryPath = resolve(options.registry ?? config?.registry ?? "config/agents.json");
    // 一次调用恰读一次车道表（不再有配对判定）——解析块、前台 start、
    // 后台 dispatchRun 共用同一份；表的哈希经 --lanes-merge 交给 detached runner
    //（runDispatch 内部）。loadLanesConfigFn/lanesDocFn 是测试缝（夹具表注入）。
    lanesMergeDoc = lanesDocForCall(options, config, config?.loadLanesConfigFn);
    // 注册表句柄：读一次（注入缝优先——测试/嵌入面的 readRegistry）。读取失败在
    // 这里按改前同一位置抛出（前台/后台的既有失败面与文案不变）。
    const registryAttempt = await readRegistryAttempt(
      registryPath,
      lanesMergeDoc,
      {},
      config?.readRegistry ?? readRegistry,
    );
    if (registryAttempt.error) throw registryAttempt.error;
    const reg = registryAttempt.registry;
    requestRegistry = reg;
    const resolution = resolveDispatchTarget({
      handle: reg,
      agentId, lane: options.lane, role: options.role,
      roleLibrary: listRoleLibrary(),
    });
    if (options.explain) {
      const explanation = resolution.kind === "error"
        ? { status: "error", code: resolution.code, message: resolution.message, received: resolution.received, choices: resolution.choices }
        : { status: "resolved", source: resolution.source, agentId: resolution.agentId, laneId: resolution.laneId ?? null, roleId: resolution.roleId ?? null, lanesSha256: resolution.lanesSha256 ?? null };
      console.log(JSON.stringify(explanation, null, 2));
      return;
    }
    if (resolution.kind === "error") {
      // 注入空注册表面（listAgents 空）不构成"确定未知"——回落 legacy 直查
      // （start 的注册表权威给最终判定；测试/嵌入注入面照旧工作）。
      const injectedEmpty = resolution.code === "unknown_agent"
        && typeof config?.readRegistry === "function";
      if (!injectedEmpty) {
        const choices = resolution.choices ?? {};
        const lines = [resolution.message];
        if (choices.forms) lines.push(`合法形态: ${choices.forms.join(" | ")}`);
        if (choices.aliases) lines.push(`合法 alias: ${choices.aliases.join(", ")}`);
        if (choices.lanes?.length) lines.push(`合法 lane: ${choices.lanes.join(", ")}`);
        if (choices.roles?.length) lines.push(`合法 role: ${choices.roles.join(", ")}`);
        lines.push(`修正示例: npm run cli -- run --lane ${choices.lanes?.[0] ?? "<lane>"} --role ${choices.roles?.[0] ?? "<role>"} --prompt "任务文本"`);
        // TD-319：有意分行的拒绝——linesError 构造（.message 与改前 join("\n")
        // 逐字一致），输出口按行转义，行内的控制字符不再增殖行数。
        throw linesError(lines);
      }
    }
    if (resolution.source === "explicit") {
      agentId = resolution.agentId; // 前台路径的接线席位（过渡）；后台路径 runner 侧重解析
      // 后台路径把解析所得的车道+角色（canonical 形式）与 resolvedRoleId 穿给
      // 共享 service：根身份材料的角色 sha 必须与 runner 角色库钉住同源，否则
      // 会记成 "none"（决定 0114）。
      if (typeof resolution.laneId === "string") options.lane = resolution.laneId;
      if (typeof resolution.roleId === "string") {
        options.role = resolution.roleId;
        options.resolvedRoleId = resolution.roleId;
      }
      if (!options.background) resolvedTarget = resolution;
    } else if (resolution.source === "alias") {
      // W4d：别名=执行——agentId 换为车道键（接线条目），角色经 resolvedTarget。
      agentId = resolution.agentId;
      resolvedTarget = resolution;
      // 后台 alias 同样要带 --lane/--role 给 runner（否则角色不进 run.started、
      // 冻结材料也对不上）；resolvedFrom 另行保留 alias 注记。
      if (typeof resolution.laneId === "string") options.lane = resolution.laneId;
      if (typeof resolution.roleId === "string") {
        options.role = resolution.roleId;
        options.resolvedRoleId = resolution.roleId; // 后台政策/身份材料语义
      }
    }
    // legacy-agent：无注解可记，resolvedTarget 保持 null（行为与 W2 前一致）
    // TD-283：按最终派发目标（解析所得 laneId，或裸键=车道键本身）取暂停说明。
    // 暂停映射来自本次请求的注册表句柄（车道信息唯一合成入口）。目标不是带说明
    // 的车道 → null（不打印）。仅提示，不改任何派发决策与退出码。
    const holdLaneId = resolution.kind === "resolved" && typeof resolution.laneId === "string" ? resolution.laneId : agentId;
    dispatchHoldLine = dispatchHoldAdvisoryLine(holdLaneId, laneDispatchHold(reg, holdLaneId));
    routeLaneId = holdLaneId;
    // 0097 §4：同一目标键取回显行（与 dispatchHold 同一句柄）。画像不可用返回
    // null，不打印。laneFactsLineFn：测试缝（夹具注入；生产路径缺省真实实现）。
    laneFactsText = (config?.laneFactsLineFn ?? laneFactsLine)(holdLaneId, { handle: reg });
    // 规则块与车道事实行同源同句柄；取规则那一跳抛错用共享降级形（"不可用"行，
    // 与 laneFacts 缺席同一纪律；受理/派发照常）。
    try {
      laneRules = (config?.laneRulesFn ?? buildLaneRules)({ handle: reg });
    } catch {
      laneRules = degradedLaneRules();
    }
  }
  // TD-103 Phase 3C-1: load and validate delivery spec before any side effects.
  // （已在解析块前提前加载 earlyDelivery——此处复用同一结果，不二次读盘。）
  const delivery = earlyDeliveryRef.value;
  // Delivery requires --isolate; reject before spawn.
  if (delivery && !resolveIsolateFlag(options)) {
    throw new Error("delivery mode requires --isolate (persistent worktree isolation)");
  }
  // Round 4 Bundle B 的两个 --read-only 冲突拒绝已上移至解析块前（DC-5/A-3
  // 反劫持同款）；此处仅保留声明解析供下方前后台派发面使用。
  const readOnly = resolveReadOnlyFlag(options);
  // 第 346 批：派发时按路线核对（CLI 与 MCP 同一个核对函数；拒派 = typed
  // LaneOffRouteError，在任何 fork/start 之前抛出，零副作用）。用途缺省：
  // 带交付与普通派发都按 worker 算；只读派发不核对。核对行为本身不抛非拒派
  // 错（preflightLanePlan 整段降级）；注入缝 checkDispatchRouteFn / 路线状态
  // 路径 routeStatePath（测试绝不碰真实文件）。
  const routePurpose = resolveDispatchPurpose({ purposeFlag: options.purpose, readOnly });
  let routeInfo = null;
  if (routePurpose !== null) {
    routeInfo = await (config?.checkDispatchRouteFn ?? checkWorkerDispatchRoute)({
      purpose: routePurpose,
      lane: routeLaneId,
      ...(typeof options.why === "string" && options.why.trim().length > 0 ? { why: options.why.trim() } : {}),
      redactString: createSecretRedactor(process.env).redactString,
      laneHandle: requestRegistry,
      ...(lanesMergeDoc !== undefined ? { lanesDoc: lanesMergeDoc } : {}),
      ...(config?.routeStatePath !== undefined ? { routeStatePath: config.routeStatePath } : {}),
      ...(typeof config?.laneQuotaPeekFn === "function" ? { peekFn: config.laneQuotaPeekFn } : {}),
      ...(config?.quotaSnapshotPath !== undefined ? { snapshotPath: config.quotaSnapshotPath } : {}),
    });
    if (routeInfo.line) console.error(`[wao] ${routeInfo.line}`);
  }

  // ADR 0035 S3（fail-open advisory）：派发启动时向 Lead 报一行仓库资源存量
  // （注册 worktree 总数 + wao/run_* 分支总数，RAW 计数、无阈值）。计数走 git 子进程，失败/超时 → 该行完全省略，不报错、
  // 不加失败码、不影响任何既有输出与退出码（machineGatePaths 的 advisory
  // discipline 先例）。stderr 输出（printObservationDeadlineNotice 先例：不污染
  // --format json 的 stdout 管道）。采样 cwd = 显式 --cwd（有则用之），否则 CLI
  // 进程 cwd——两查询都是 repo 级事实，同一 repo 任何 worktree 观测一致，无需
  // 复刻 RunManager 的 agent 默认 cwd 解析。
  const advisoryLine = renderDispatchResourceAdvisory(
    options.cwd ? resolve(options.cwd) : process.cwd(),
  );
  if (advisoryLine) console.error(advisoryLine);
  // 第 156 批：Owner 车道规则原文 + 此刻各额度池高峰（修正一：顺序与 consult run
  // 一致——规则块 → 暂停说明行 → 所选车道事实行；同款 advisory 纪律，每条一行；
  // 降级时恰一行"不可用"）。
  for (const line of renderLaneRulesLines(laneRules)) console.error(`[wao] ${line}`);
  // TD-283：目标车道带 Owner 暂停说明 → stderr 一行 advisory（dispatchResource-
  // Advisory 同款纪律：只提示、不拦截、不改退出码、不污染 stdout 管道）。
  if (dispatchHoldLine) console.error(dispatchHoldLine);
  // 0097 §4：派发那一刻（前台与后台都在这里分岔前）往 stderr 打所选车道一行
  // 事实（只陈列，不是推荐；同款 advisory 纪律，fail-open——null 不打印）。
  if (laneFactsText) console.error(`[wao] ${laneFactsText}`);
  // 决定 0066：派发发生在可识别的宿主会话里而该宿主未注册 WAO MCP 时，明确告知
  // Lead 自己走的是命令行通道（同为 fail-open advisory：stderr 一行，不阻塞）。
  const mcpHostAdvisory = renderMcpHostAdvisory({
    cwd: options.cwd ? resolve(options.cwd) : process.cwd(),
  });
  if (mcpHostAdvisory) console.error(mcpHostAdvisory);
  // M9-7A: background delivery is now supported — the delivery request is
  // forwarded through the shared dispatchRun service to the detached runner.
  // P2（M7）：--background = detached runner 托管。CLI 预生成 runId、fork runner、立即返回。
  // runner 拥有 worker handle，驱动 waitForCompletion（含 token 闸门/超时/兜底 abort），
  // 写共享 transcript；派发进程退出后生命周期仍由 runner 接管。
  if (options.background) {
    options.prompt = await loadPrompt(options);
    await loadScorecardRules(options);
    return spawnBackgroundRunner(agentId, options, config, delivery, resolvedTarget?.source, laneRules, requestRegistry, routeInfo);
  }
  options.wait = true;
  await loadScorecardRules(options);
  // 第 156 批：prompt 只读一次——manager.start 与 label（[车道] 任务名）同源。
  const promptText = await loadPrompt(options);
  const manager = newRunManager(config);
  const run = await manager.start(agentId, {
    prompt: promptText,
    registry: options.registry,
    // b158a 修复一：前台派发用解析块的同一个注册表句柄（一次调用恰一个；
    // RunManager 不再自己读盘）。
    registryHandle: requestRegistry,
    runDir: options.runDir,
    tags: options.tag,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.runId ? { runId: options.runId } : {}),
    isolate: resolveIsolateFlag(options),
    requireCertified: Boolean(options.requireCertified),
    // M8-1：默认 scorecard 模式。warn(默认)=开启留痕不阻塞 | hard=升级硬闸 | off=完全关闭。
    ...(options.scorecardMode ? { scorecardMode: options.scorecardMode } : {}),
    ...(options.scorecardRules ? { scorecard: { rules: parseScorecardRules(options.scorecardRules, options.scorecardRulesSource) } } : {}),
    // TD-103 Phase 3C-1: pass validated delivery request to RunManager.
    ...(delivery ? { delivery } : {}),
    // Round 4 Bundle B: the read-only declaration (already validated against
    // --delivery-spec-file / --no-isolate above). RunManager.start forces
    // isolation, fails closed without a worktree, and persists the
    // exactly-once run.read_only_declared fact.
    ...(readOnly ? { readOnly: true } : {}),
    // 参考文件（--input，可重复）：RunManager.start 在任何副作用之前校验，克隆建好后拷入。
    ...(resolveInputFlag(options) !== undefined ? { inputs: resolveInputFlag(options) } : {}),
    // R10-A: per-dispatch model override (shape-gated + certified-exclusive
    // above). RunManager.start synthesizes it over the registry model policy
    // (siblings preserved) and persists the explicit modelOverride fact.
    ...(options.model !== undefined ? { modelOverride: options.model } : {}),
    // R11-1: per-dispatch reasoning effort override (closed-set-gated +
    // certified-exclusive above). RunManager.start synthesizes it over the
    // registry reasoning policy (siblings preserved) and persists the explicit
    // reasoningOverride fact. Composable with --model (the Owner scenario
    // "gpt-5.6-sol + xhigh").
    ...(options.reasoning !== undefined ? { reasoningOverride: options.reasoning } : {}),
    // 0045 W2：派发目标解析结果（alias=身份注解 / explicit=车道+角色组合，
    // 角色经 P1 钉住机制在 start 内生效）。absent = 字节兼容。
    ...(resolvedTarget ? { resolvedTarget } : {}),
    // 第 346 批：路线核对事实（形状门在 runManager.normalizeRouteFact；null =
    // 没做核对，run.started 载荷字节不变）。
    ...(routeInfo?.fact ? { routeFact: routeInfo.fact } : {}),
  });
  // R10-A/R11-1: echo the EFFECTIVE policies (the synthesized agent's model /
  // reasoning — the override value plus preserved siblings) at dispatch
  // success, BEFORE the wait: a mistyped id or an unsupported effort is
  // visible immediately instead of only when the provider rejects it turns
  // later. The echo is ADVISORY: it shows what WAO threaded, not that the
  // provider accepts the values (R10-C wording discipline). Text format only
  // — the JSON format carries the same facts as structured fields on the
  // result instead, so its output stays machine-parseable. A model-only
  // override keeps the historical single-line form byte-identical.
  const format = options.format ?? "text";
  // 决定 0072（第 260 批）：派发面提示——所选车道配了 scorecard.rules.requireCommands
  // 而 backend 类不产出命令退出码证据。与 registry validate 同一判定/同一文案；stderr
  // 一行 advisory（同其它派发提示：只提示、不拒绝、不改退出码；构造失败静默省略）。
  try {
    const requireCommandsWarning = requireCommandsExitCodeWarning(run.agent, backendCapabilitySnapshot(run.agent));
    if (requireCommandsWarning) console.error(`[wao] advisory: ${requireCommandsWarning}`);
  } catch {
    // advisory 纪律：提示面任何失败都不影响已启动的派发。
  }
  if ((options.model !== undefined || options.reasoning !== undefined) && format !== "json") {
    const parts = [];
    if (options.model !== undefined) parts.push(`model: ${JSON.stringify(run.agent.model)}`);
    if (options.reasoning !== undefined) parts.push(`reasoning: ${JSON.stringify(run.agent.reasoning)}`);
    console.log(`effective ${parts.join(", ")}`);
  }
  // 第 346 批：前台派发受理（start 成立）即记轮换——与后台/MCP/会审同一口径
  // （等待终态之前；quiet——失败吞掉）。
  await recordDispatchRotationQuietly(routeInfo, run.transcript.context.runId, config);
  // 第 156 批（TD-384）：文本格式带一行 label（start 后 runId 已知，取不到标题
  // 退回 runId）；JSON 面不重复（label 归 --background 的 JSON 与 MCP 回执）。
  // 修正一：构造抛错/越界值只让这一行缺省；脱敏链与 Owner 看板同源。
  if (format !== "json") {
    let fgLabel = null;
    try {
      fgLabel = buildDispatchLabel({
        lane: agentId,
        prompt: promptText,
        fallbackId: run.transcript.context.runId,
        redactString: createSecretRedactor(process.env).redactString,
      });
    } catch {
      fgLabel = null;
    }
    if (isUsableLabel(fgLabel)) console.log(`label: ${fgLabel}`);
  }
  const waitResult = await runAndWait(run, options);
  // P4 决策A：scorecard 从 transcript 的 scorecard.checked 事件取（runManager 无论通过/失败都落盘）。
  // TD-53 修复：注入前置于格式分支之前——原 json 分支 early-return 在注入之前，丢字段。
  // 现 json 与 text 两路都带 scorecard（renderRunSummary 读 waitResult.scorecard，行为不变）。
  // R18：runId 取 transcript 句柄自身的 context.runId（本 run 权威 id）。
  const scorecard = await loadScorecardFromTranscript(
    run.transcript.filePath,
    run.transcript.context.runId,
  );
  if (scorecard) waitResult.scorecard = scorecard;
  // R10-A: structured effective-model field for --format json (the text format
  // got the standalone echo line above). Same synthesized object the
  // transcript's run.started recorded.
  if (options.model !== undefined && format === "json") {
    waitResult.model = run.agent.model;
  }
  // R11-1: structured effective-reasoning field for --format json (same
  // discipline as the model field above).
  if (options.reasoning !== undefined && format === "json") {
    waitResult.reasoning = run.agent.reasoning;
  }
  // 决定 0133：前台 CLI 不能建谱系——带交付的前台派发在 JSON 里如实回显
  // continuable:false 与 continuableOff:"foreground"（前台没有同一套自动判定）。
  // 非交付前台派发输出不变。
  if (delivery && format === "json") {
    waitResult.continuable = false;
    waitResult.continuableOff = CONTINUABLE_OFF_FOREGROUND;
  }
  // 第 156 批：前台 JSON 同样带 laneRules（任务书的"--format json 的结果里也带"；
  // 派发时点已打到 stderr，这里是结果侧的同一份）。
  if (format === "json" && laneRules != null) {
    waitResult.laneRules = laneRules;
  }
  // 第 346 批：前台 JSON 带路线核对结果（"ok" | 事实对象）；派发时点的提示行
  // 已打到 stderr。没做核对（没写路线表/只读派发）= 不加。
  if (format === "json" && routeInfo?.fact) {
    waitResult.route = routeReceiptValue(routeInfo.fact);
  }
  if (format === "json") {
    console.log(JSON.stringify(waitResult, null, 2));
    return;
  }
  console.log(renderRunSummary(waitResult, { agentId }));
  // 失败时 header 已含 error，不再 dump assistant 文本。
  if (waitResult.failed) return;
  // 成功：header 之下打印 worker 的 assistant 文本（保留既有产出可见性）。
  if (waitResult.messages) {
    for (const msg of waitResult.messages) {
      if (msg.info?.role === "assistant" && msg.parts) {
        for (const part of msg.parts) {
          if (part.type === "text" && part.text) {
            console.log(part.text);
          }
        }
      }
    }
  }
}

/**
 * ADR-0030（TD-151）：等待窗到期通知行——前台 CLI 在到期**时刻**打印（stderr，
 * 不污染 --format json 的 stdout 管道），随后继续等到自然终态。指引两条出路：
 * 有界观察走 `runs wait` 窗口（到期只结束观察、exit 0）；要 worker 脱离派发进程
 * 存活用 --background。单行、固定安全文案 + runId/等待策略数值（不回显路径/环境）。
 */
export function printObservationDeadlineNotice(runId, { waitTimeoutMs, source } = {}) {
  console.error(
    `[${runId}] observation deadline reached (waitTimeout ${waitTimeoutMs}ms, source ${source})`
    + " — worker NOT stopped, still waiting for natural terminal;"
    + " wait to settlement: `runs wait <runId> --until-settled` (exit 6 is a reminder — continue with its re-arm command); dispatcher-independent survival: --background",
  );
}

/**
 * 包装 waitForCompletion：捕获 failed 抛错，转为结构化结果返回。
 * 让主控能看到 worker 失败的证据（runId/failed/error），决定是否接手，
 * 而不是 CLI 崩溃 exit 1 什么也不输出。
 *
 * ADR-0030（TD-151）：注入 onObservationDeadline 回调（调用方已提供则尊重不覆盖）
 * ——到期即打印通知行（见 printObservationDeadlineNotice）；waitForCompletion 自身
 * 只落 run.observation_deadline_reached 事实并继续监督。结果对象在到期时附
 * observationDeadlineReached:true（结构化可见性；timedOut 仍只反映 legacy 终态）。
 *
 * TD-95 #6（复盘）：error 截断到 500 字符（后端 raw stderr 最多 4000 字符，噪声高）；
 * failed 时注入 diagnosis 字段（复用 diagnoseFailure，帮 Lead 快速分类不用读 raw error）。
 */
export async function runAndWait(run, options) {
  const runId = run.transcript.context.runId;
  const waitOptions = {
    ...cliWaitOptions(options),
    ...(options.onObservationDeadline ? {} : {
      onObservationDeadline: (info) => printObservationDeadlineNotice(runId, info),
    }),
  };
  try {
    const result = await run.waitForCompletion(waitOptions);
    return {
      runId,
      ...result,
      ...(run.observationDeadlineReached ? { observationDeadlineReached: true } : {}),
    };
  } catch (error) {
    // waitForCompletion 在 done(failed) 时抛错。转为结构化失败结果，
    // 让调用方（主控/CLI）能看到失败原因，而非裸 crash。
    const rawError = error.message ?? String(error);
    // TD-95 #6：截断 error 到 500 字符（含后缀）+ 附 transcript path
    const MAX_ERROR = 500;
    const SUFFIX = `... (truncated, ${rawError.length} chars total — see transcript)`;
    const truncatedError = rawError.length > MAX_ERROR
      ? rawError.slice(0, MAX_ERROR - SUFFIX.length) + SUFFIX
      : rawError;
    // TD-95 #6：注入 diagnosis（读 transcript 分类）。transcript 不存在也给 unknown（不崩）。
    // TD-98 阶段 2e-3 路径修正：本模块在 src/commands/，diagnosis.js/transcript.js 在 src/，
    // 故动态 import 用 ../（原 cli.js 在 src/ 用 ./）。
    let diagnosis = null;
    try {
      const { diagnoseFailure } = await import("../diagnosis.js");
      const { readTranscript: readTranscriptForDiagnosis } = await import("../transcript.js");
      let events = [];
      try { events = await readTranscriptForDiagnosis(run.transcript.filePath); } catch {}
      // M11-8C final gate: bind runId so a cross-run run.delivery_failed cannot
      // pollute this run's diagnosis.
      diagnosis = diagnoseFailure(events, run.transcript.context.runId);
    } catch {
      // diagnoseFailure 本身崩（不该发生）→ diagnosis 留 null
    }
    return {
      runId: run.transcript.context.runId,
      completed: false,
      failed: true,
      timedOut: false,
      error: truncatedError,
      transcript: run.transcript.filePath,
      ...(diagnosis ? { diagnosis } : {}),
      // ADR-0030（TD-151）：failed 抛错路径同样携带到期事实（若到期先于失败）。
      ...(run.observationDeadlineReached ? { observationDeadlineReached: true } : {}),
    };
  }
}
