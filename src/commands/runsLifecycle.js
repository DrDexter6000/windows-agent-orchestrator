// src/commands/runsLifecycle.js
//
// TD-410（第 228 批）：runs 生命周期/写面段从 src/commands/runs.js 原样拆出（纯
// 搬迁，行为不变）：continue/correct/delivery repackage/verify-commit/delivery/
// lineage-close/settle 及其参数解析 helper；命令入口与 RUNS_* 旗标集由 runs.js
// re-export 保持原导出面。

import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import { readTranscript, RECOVERY_CANDIDATE_KINDS } from "../transcript.js";
import { isValidRunId } from "../delivery.js";
// 第 299 批：CLI 裁决回执的未收尾提醒——被裁决运行所属项目从它自己的转录取
// （ownership 事实 → 主仓根），清单与短句与 MCP 同源。
import { resolveTranscriptPath } from "../projectBuckets.js";
import { findRunWorkspaceOwnership } from "../application/runWorkspaceOwnership.js";
import { mainWorktreeRoot } from "../projectIdentity.js";
import { createProjectOpenFailures, openFailuresReminderLine } from "../application/openFailures.js";
// B92：accept 被 verification_failed 拒的提示路径用 renderErrorText 复刻顶层
// 报错渲染（提示行接在既有输出之后）。
import { renderErrorText } from "../safeText.js";
import { createSecretRedactor } from "../secretRedaction.js";
// TD-250（A1b，决定 0056）：验收后线系上游会话卫生（kimi-web 能力位门控）。

// M9-6A: delivery query/decision delegated to shared application services.
// M11-10: readiness/wait delegated to the SAME shared service the MCP tool uses.
import {
  getRunDelivery,
  decideRunDelivery,
  getRunDeliveryReadiness,
  DELIVERY_WAIT_MS_MIN,
  DELIVERY_WAIT_MS_MAX,
  // B92：accept 被 verification_failed 拒时，既有报错后追加一行固定提示——
  // 指向验证失败采纳协议（与 MCP run_delivery_decide 同一句）。
  classifyDeliveryDecisionRejection,
  ACCEPT_VERIFICATION_FAILED_HINT,
} from "../application/runDelivery.js";
import {
  continueRun,
  projectContinueOutcome,
  CONTINUE_INHERITED_DELIVERY_NOTE,
} from "../application/runContinue.js";
import {
  correctRun,
  correctNextStep,
  CORRECTION_OUTCOMES,
  CORRECTION_REJECTION_REASONS,
  CORRECTION_ID_PATTERN,
  CORRECTION_ID_MAX_LEN,
  CORRECTION_PROMPT_MAX_LEN,
} from "../application/runCorrection.js";
import {
  runDeliveryRepackage,
  REPACKAGE_ALLOWED_PATHS_LIMIT,
  REPACKAGE_ALLOWED_PATH_MAX_LEN,
  classifyRepackageRejection,
} from "../application/runDeliveryRepackage.js";
// TD-240：verify-commit——采纳协议承载命令委托的同一应用服务与边界常量
//（与 MCP run_verify_commit 同一份，不抄第二份清单或上限）。
import {
  runVerifyCommit,
  LEAD_COMMIT_CHECK_STATUSES,
  LEAD_COMMIT_CHECK_CLEANUP_STATUSES,
  VERIFY_COMMIT_TIMEOUT_MS_MIN,
  VERIFY_COMMIT_TIMEOUT_MS_MAX,
} from "../application/runVerifyCommit.js";
// 续修的后端能力判定（supportsSessionReuse）用共享工厂构造的 backend 实例，
// 与 CLI 后台派发的 continuable 能力门同源（构造零副作用，不按名分支）。
import { backendFor as factoryBackendFor } from "../backends/factory.js";
import { describePendingVerificationGate } from "../application/verificationGateView.js";
import { buildNextStep, buildContinuationRefusedNextStep, NEXT_STEP_MAX_LEN } from "../application/runNextStep.js";
// 第 156 批修正一：CLI `runs continue` 与 MCP run_continue 同一个 label 构造函数
// 与同一条脱敏链（Owner 看板同源的 createSecretRedactor）。
import { buildDispatchLabel, appendLabelHint, isUsableLabel } from "../application/dispatchLabel.js";
// 第 137a 批续修 1：`runs continue` 的全局等待预算与 `wao run` 同一道门。
import { validateBoundedWaitTimeout } from "../application/timeoutPolicy.js";
import { proveWorkspaceRoot } from "../application/workspaceBinding.js";
import { KNOWN_BACKENDS, readRegistryAttempt } from "../registry.js";
// 第 137a 批：`runs continue --delivery-spec-file` 与 `wao run` 同一个解析器与
// 文件格式（同层 commands 模块间的既有写法，如 lifecycle.js ← run.js）。
import { loadDeliverySpec } from "./run.js";
// 第 137a 批：`runs continue` 会起 worker——与 CLI run 入口、MCP run_continue
// 处理器头同一道 0047 L1 门，先于一切副作用。
import { assertNotNestedDispatchContext } from "../nestedDispatchGuard.js";
import { parseOptions, resolveTargetCwd, loadPrompt, lanesDocForCall } from "./shared.js";
import { parseCommandsFileBuffer, supersededTextLine } from "./runsShared.js";
import { runsDeliveryReviewCommand, runsDeliveryReverifyCommand } from "./runsDeliveryReview.js";

// =====================================================================
// 第 137a 批：只在 MCP 有的三个操作的 CLI 入口（薄适配层，与 runs delivery
// reverify 同一模式）——委托 MCP 同一个应用服务，只输出闭集安全字段。
// =====================================================================

/** 三条命令各自的旗标集。导出只为测试钉住"帮助行 ↔ 解析器"两面不漂移。 */
export const RUNS_CONTINUE_FLAGS = Object.freeze([
  "--prompt-file", "--delivery-spec-file", "--cwd", "--format", "--run-dir", "--registry",
]);
export const RUNS_CORRECT_FLAGS = Object.freeze([
  "--correction-id", "--prompt-file", "--cwd", "--format", "--run-dir", "--observed-seq", "--registry",
]);
// 第 165 批（TD-394）：无值布尔旗标（出现即 true）。
export const RUNS_CORRECT_BOOLEAN_FLAGS = Object.freeze(["--stop-then-continue"]);
export const RUNS_DELIVERY_REPACKAGE_FLAGS = Object.freeze([
  "--allowed-path", "--cwd", "--format", "--run-dir",
]);
// 可重复的取值旗标；其余取值旗标重复即拒。
const RUNS_DELIVERY_REPACKAGE_REPEAT_FLAGS = Object.freeze(["--allowed-path"]);

// 文本面每张累计范围路径表最多列出的条数；完整的有界清单看 --format json。
const CONTINUE_SCOPE_PATHS_SHOWN = 10;

function flagKey(flag) {
  return flag.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

/**
 * 三条命令共用的严格解析（runs delivery reverify 同纪律）：取值旗标各取下一个
 * 词作值（非空、不以 -- 开头），单值旗标重复即拒，可重复旗标收成数组，未知
 * 旗标拒绝，其余光词是位置参数。第 165 批：`booleanFlags` 声明的旗标**不带值**
 * （出现即 true，重复即拒）——`--stop-then-continue` 用它。报错只点名旗标名，
 * 不回显旗标值。
 */
function parseStrictRunArgs(args, { command, flags, repeatFlags = [], booleanFlags = [] }) {
  const singles = new Set(flags);
  const repeats = new Set(repeatFlags);
  const booleans = new Set(booleanFlags);
  const seen = new Set();
  const values = {};
  const lists = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (booleans.has(a)) {
      if (seen.has(a)) throw new Error(`${a} specified multiple times`);
      seen.add(a);
      values[flagKey(a)] = true;
      continue;
    }
    if (!singles.has(a)) {
      if (a.startsWith("--")) {
        // 认不出的旗标形状（带 = 或控制字符等）连名字也不回显。
        const name = /^--[A-Za-z0-9-]+$/.test(a) ? a : "(unprintable flag)";
        throw new Error(`unknown flag for ${command}: ${name}`);
      }
      positionals.push(a);
      continue;
    }
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${a} requires a value`);
    if (v.trim().length === 0) throw new Error(`${a} must be non-empty`);
    if (repeats.has(a)) {
      (lists[flagKey(a)] ??= []).push(v);
    } else {
      if (seen.has(a)) throw new Error(`${a} specified multiple times`);
      seen.add(a);
      values[flagKey(a)] = v;
    }
    i += 1;
  }
  return { values, lists, positionals };
}

/** 恰一个合法 runId（isValidRunId SSOT）；多一个、少一个或形状不对都在调用服务前拒绝。 */
function requireSingleRunId(positionals, { command, placeholder }) {
  if (positionals.length !== 1) throw new Error(`${command} requires exactly one <${placeholder}>`);
  const [runId] = positionals;
  if (!isValidRunId(runId)) throw new Error(`${command} requires a valid <${placeholder}>`);
  return runId;
}

/** --format 只认 json（缺省文本）；返回是否 JSON。 */
function requireTextOrJson(values) {
  if (values.format !== undefined && values.format !== "json") {
    throw new Error("--format only supports 'json' (text mode is default)");
  }
  return values.format === "json";
}

/**
 * 三条命令的授权工作区根：--cwd 显式给出，缺省 WAO_TARGET_CWD，再当前目录
 * （resolveTargetCwd，与 runs delivery reverify 同一条链）；随后证明它是 Git
 * 顶层（proveWorkspaceRoot——与 MCP 处理器的 proveCallWorkspaceRoot 同一证明），
 * 把证明后的规范根交给服务。证明失败原样上抛：子目录或非 Git 目录不会被
 * 服务的归属核验折成 workspace_mismatch。调用方输入不能直接指定工作区根。
 */
function proveAuthorizedWorkspaceRoot(cwdFlag, config) {
  const cwd = cwdFlag ? resolve(cwdFlag) : resolveTargetCwd({ cwd: undefined }, config);
  return proveWorkspaceRoot(cwd).root;
}

/**
 * 第 137a 批：`wao runs continue <parentRunId> --prompt-file FILE [--delivery-spec-file FILE]
 * [--cwd DIR] [--format json] [--run-dir DIR] [--registry FILE]`
 *
 * MCP run_continue 的 CLI 入口：委托同一个 continueRun，传参与 MCP 处理函数一致
 * （授权根先证明；服务级 requireCertified 为 false；带全局等待窗与后端选择器）。
 * 回执经应用层 projectContinueOutcome——与 MCP 输出除按面渲染的 nextStep 外同键
 * 同义；nextStep 是 CLI 面的等待命令，省略交付规格时末尾写明继承父合同。
 * 退出码：受理 0；闭集拒绝 1（正常结构化结果）；环境错误原样上抛（非零）。
 * 不回显 prompt、会话 id、绝对路径、命令行。
 *
 * @param {string[]} args — everything after `runs continue`
 * @param {object} config
 * @param {object} [hostDeps] — { continueRunFn } for testing
 */
export async function runsContinueCommand(args, config, hostDeps = {}) {
  // 0047 L1：续修会起 worker——与 CLI run 入口、MCP run_continue 处理器头同一道门，
  // 在一切副作用之前拒绝 worker 上下文。
  assertNotNestedDispatchContext();
  const { values, positionals } = parseStrictRunArgs(args, { command: "runs continue", flags: RUNS_CONTINUE_FLAGS });
  const parentRunId = requireSingleRunId(positionals, { command: "runs continue", placeholder: "parentRunId" });
  const asJson = requireTextOrJson(values);
  if (values.promptFile === undefined) throw new Error("runs continue requires --prompt-file FILE");
  // 续修 1：全局等待预算与 `wao run` 同一道门（run.js 的 validateBoundedWaitTimeout）。
  // config.waitTimeout 给了就必须是 [1000, 600000] 的整数——在任何副作用之前：它
  // 会被原样交给 runner，坏的值不该等到续修位已占、工作树已转换才失败。
  if (config?.waitTimeout !== undefined && config?.waitTimeout !== null) {
    validateBoundedWaitTimeout(config.waitTimeout);
  }
  // 与 `wao run --prompt-file` 同一个读取器；提示词全文交给服务，不进任何输出。
  const prompt = await loadPrompt({ promptFile: values.promptFile });
  // 与 `wao run --delivery-spec-file` 同一个解析器与文件格式（校验走
  // prepareDeliveryRequest SSOT——显式合同必须自带验证这条规则就在那里）；
  // 省略即 undefined，服务按决定 0130 继承父合同。
  const delivery = await loadDeliverySpec({ deliverySpecFile: values.deliverySpecFile });
  const authorizedWorkspaceRoot = proveAuthorizedWorkspaceRoot(values.cwd, config);
  const registryPath = resolve(values.registry ?? config.registry);
  // 本次续接的注册表句柄：命令入口合成一次（服务不再读盘）；那次读取失败也原样
  // 交给服务，在它原来的读取点重放（同一失败面、同一文案）。
  const registryAttempt = await readRegistryAttempt(
    registryPath,
    lanesDocForCall({ registry: values.registry }, config, config?.loadLanesConfigFn),
  );
  const raw = await (hostDeps.continueRunFn ?? continueRun)({
    parentRunId,
    prompt,
    delivery,
    runDir: resolve(values.runDir ?? config.runDir),
    registryPath,
    // b158a 修复一：续修的 drift 比对用同一个注册表句柄（与 MCP run_continue
    // 同一接线；子 runner 的 --lanes-merge 由 continueRun 内部穿线）。
    registry: registryAttempt.registry,
    ...(registryAttempt.error ? { registryError: registryAttempt.error } : {}),
    authorizedWorkspaceRoot,
    // 与 MCP 处理函数一致。认证清单门（WAO_MCP_REQUIRE_CERTIFIED）是 MCP 边界的
    // 部署开关，只在 MCP 适配层；CLI 是 Lead 的特权通道，不设这道门。
    requireCertified: false,
    // 全局等待窗与 CLI 后台派发同源（config.waitTimeout）。
    globalWaitTimeout: config.waitTimeout,
    // 与 MCP resolveBackendFor 同约定：未知 backend 折成 null（能力门 fail-closed）。
    backendFor: (agent) => (KNOWN_BACKENDS.includes(agent?.backend) ? factoryBackendFor(agent) : null),
  });
  const wire = projectContinueOutcome(raw, delivery);
  // 子运行 id 要写进等待命令：形状也按 runId SSOT 核一遍（投影只保证它是字符串）。
  if (wire.accepted && !isValidRunId(wire.runId)) throw new Error("runs continue bad child runId");
  // 第 156 批修正一：CLI `runs continue` 与 MCP run_continue 同一操作同一面——
  // label 用同一个构造函数与同一条脱敏链；构造抛错/越界按缺省（字段省略、命名
  // 提示不加）。不带 laneRules（车道随谱系固定）。
  let label = null;
  if (wire.accepted) {
    try {
      label = buildDispatchLabel({
        lane: wire.agentId,
        prompt,
        fallbackId: wire.runId,
        redactString: createSecretRedactor(process.env).redactString,
      });
    } catch {
      label = null;
    }
    if (!isUsableLabel(label)) label = null;
  }
  const result = {
    ...wire,
    ...(label != null ? { label } : {}),
    ...(wire.accepted
      ? {
          nextStep: appendLabelHint(buildNextStep({
            surface: "cli",
            situation: "dispatch_accepted",
            runId: wire.runId,
            // 省略交付规格时与 MCP 受理回执同一句后缀：写明用的是继承的父合同。
            // 第 265 批续修 1：只读谱系续接没有交付合同可继承——不写这半句。
            suffix: delivery === undefined && raw.readOnlyContinuation !== true
              ? CONTINUE_INHERITED_DELIVERY_NOTE
              : "",
            // 续修 1：调用方显式给了 --run-dir，等待命令就带上同一个值（照抄才
            // 找得到不在缺省目录里的子运行）；放不下实际值时这里写占位 <DIR>。
            runDirFlag: values.runDir ?? null,
          }), label, NEXT_STEP_MAX_LEN),
        }
      : wire.rejectionReason === "parent_resumed"
        ? { nextStep: buildNextStep({ surface: "cli", situation: "parent_resumed", runId: wire.parentRunId }) }
        // 第 254 批：会审席位父运行（拒绝原因仍是 not_continuable）——下一步是重开
        // 这一席走 consult 的 follows（与 MCP run_continue 同一句、按面渲染）。
        : raw.consultSeat === true
          ? { nextStep: buildNextStep({ surface: "cli", situation: "consult_seat", runId: wire.parentRunId }) }
          // 第 265 批：其余闭集拒绝统一由应用层选择下一步文案（与 MCP 同一份来源）：
          // 说清"哪类运行、为什么不能续、该怎么做"。
          : (() => {
            const refusedStep = buildContinuationRefusedNextStep({
              surface: "cli",
              runId: wire.parentRunId,
              rejectionReason: wire.rejectionReason,
              parentRunKind: raw.parentRunKind ?? null,
              // 第 265 批续修 1：具体原因/复用路由（内部事实，不投影进 wire）。
              notContinuableReason: raw.notContinuableReason ?? null,
              lineageReuseRoute: raw.lineageReuseRoute ?? null,
            });
            return refusedStep !== null ? { nextStep: refusedStep } : {};
          })()),
  };
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printContinueText(result);
  }
  if (!wire.accepted) process.exitCode = 1;
}

function printContinueText(result) {
  if (result.accepted) {
    console.log(`Run: ${result.runId}`);
    console.log(`Parent: ${result.parentRunId}`);
    console.log(`Root: ${result.rootRunId}`);
    console.log(`Agent: ${result.agentId}`);
    if (typeof result.label === "string" && result.label.length > 0) {
      console.log(`Label: ${result.label}`);
    }
    console.log(`State: ${result.state}`);
    console.log(`Next step: ${result.nextStep}`);
    return;
  }
  console.log(`Run: ${result.parentRunId}`);
  console.log(`Continuation refused: ${result.rejectionReason}`);
  if (typeof result.nextStep === "string" && result.nextStep.length > 0) {
    console.log(`Next step: ${result.nextStep}`);
  }
  if (result.guidance !== undefined) console.log(`Note: ${result.guidance}`);
  // 累计范围事实（仅 continuation_scope_incomplete）：计数 + 截断标记 + 前几条；
  // 完整有界清单用 --format json。
  const tables = [
    ["Inherited changed paths", "inheritedChangedPaths", "inheritedChangedCount", "inheritedChangedTruncated"],
    ["Uncovered inherited paths", "uncoveredInheritedPaths", "uncoveredInheritedCount", "uncoveredInheritedTruncated"],
  ];
  for (const [label, pathsKey, countKey, truncatedKey] of tables) {
    if (!Array.isArray(result[pathsKey])) continue;
    console.log(`${label}: ${result[countKey]}${result[truncatedKey] ? " (truncated)" : ""}`);
    for (const p of result[pathsKey].slice(0, CONTINUE_SCOPE_PATHS_SHOWN)) console.log(`  - ${p}`);
    const rest = result[pathsKey].length - CONTINUE_SCOPE_PATHS_SHOWN;
    if (rest > 0) console.log(`  ... ${rest} more; --format json lists all`);
  }
}

/**
 * 第 137a 批 / 第 165 批（TD-394）：`wao runs correct <runId> --correction-id ID
 * --prompt-file FILE [--stop-then-continue --observed-seq N] [--cwd DIR]
 * [--format json] [--run-dir DIR] [--registry FILE]`
 *
 * MCP run_correct 的 CLI 入口：委托同一个 correctRun，输出与 MCP 同一份
 * { runId, correctionId, outcome, reason, stop, childRunId, continueRejectionReason,
 * stopThenContinue }（闭集）。correctionId 的形状与 prompt 的长度按 MCP schema 的
 * 同一组常量在调用服务前校验。`--stop-then-continue` 是无值布尔旗标，必须配
 * `--observed-seq`；它会先停再续，因此与 `runs continue` 一样过防向下派发门、
 * 用同一组后端/registry/车道表接线（认证清单门是 MCP 边界开关，CLI 不设）。
 * 退出码：queued / pending / delivered / continued 为 0；rejected /
 * stopped_not_continued 为 1。不回显 prompt。
 *
 * @param {string[]} args — everything after `runs correct`
 * @param {object} config
 * @param {object} [hostDeps] — { correctRunFn } for testing
 */
export async function runsCorrectCommand(args, config, hostDeps = {}) {
  const { values, positionals } = parseStrictRunArgs(args, {
    command: "runs correct",
    flags: RUNS_CORRECT_FLAGS,
    booleanFlags: RUNS_CORRECT_BOOLEAN_FLAGS,
  });
  const runId = requireSingleRunId(positionals, { command: "runs correct", placeholder: "runId" });
  const asJson = requireTextOrJson(values);
  if (values.correctionId === undefined) throw new Error("runs correct requires --correction-id ID");
  if (values.correctionId.length > CORRECTION_ID_MAX_LEN || !CORRECTION_ID_PATTERN.test(values.correctionId)) {
    throw new Error(`--correction-id must be 1..${CORRECTION_ID_MAX_LEN} characters of [A-Za-z0-9_-]`);
  }
  const correctionId = values.correctionId;
  // 第 165 批：跨字段校验（--stop-then-continue 时 --observed-seq 必填）与位置
  // 形状都在任何副作用之前。
  const stopThenContinue = values.stopThenContinue === true;
  let observedSeq;
  if (values.observedSeq !== undefined) {
    if (!/^\d+$/.test(values.observedSeq)) throw new Error("--observed-seq must be a non-negative integer");
    observedSeq = Number(values.observedSeq);
    if (!Number.isSafeInteger(observedSeq)) throw new Error("--observed-seq must be a non-negative integer");
  }
  if (stopThenContinue && observedSeq === undefined) {
    throw new Error("--stop-then-continue requires --observed-seq N");
  }
  // 先停再续会起 worker：与 `runs continue` / `wao run` 同一道防向下派发门。
  if (stopThenContinue) assertNotNestedDispatchContext();
  if (values.promptFile === undefined) throw new Error("runs correct requires --prompt-file FILE");
  const prompt = await loadPrompt({ promptFile: values.promptFile });
  if (prompt.length === 0 || prompt.length > CORRECTION_PROMPT_MAX_LEN) {
    throw new Error(`--prompt-file must hold 1..${CORRECTION_PROMPT_MAX_LEN} characters`);
  }
  const authorizedWorkspaceRoot = proveAuthorizedWorkspaceRoot(values.cwd, config);
  // 先停再续三步（预检 → 停止 → 续派）共用同一个注册表句柄：命令入口合成一次。
  const registryPath = resolve(values.registry ?? config.registry);
  const registryAttempt = stopThenContinue
    ? await readRegistryAttempt(
      registryPath,
      lanesDocForCall({ registry: values.registry }, config, config?.loadLanesConfigFn),
    )
    : null;
  const raw = await (hostDeps.correctRunFn ?? correctRun)({
    runId,
    correctionId,
    prompt,
    runDir: resolve(values.runDir ?? config.runDir),
    authorizedWorkspaceRoot,
    stopThenContinue,
    ...(observedSeq !== undefined ? { observedSeq } : {}),
    // 先停再续的续派走与 `runs continue` 同一组接线（后端/registry/车道表/全局
    // 等待预算；认证清单门是 MCP 边界开关，CLI 不设）。有在途通道时不用这份接线。
    ...(stopThenContinue ? {
      registryPath,
      registry: registryAttempt.registry,
      ...(registryAttempt.error ? { registryError: registryAttempt.error } : {}),
      globalWaitTimeout: config.waitTimeout,
      requireCertified: false,
      backendFor: (agent) => (KNOWN_BACKENDS.includes(agent?.backend) ? factoryBackendFor(agent) : null),
      continueOptions: {
        // 只在真正走先停再续时调用：worker 上下文在起 worker 前再拒一次。
        prepareCall: async () => {
          assertNotNestedDispatchContext();
          return { ok: true };
        },
      },
    } : {}),
  });
  // 边界门拒绝带固定文案原样上抛（没有停止、没有续派）。
  if (typeof raw?.boundaryText === "string" && raw.boundaryText.length > 0) {
    throw new Error(raw.boundaryText);
  }
  // 闭集校验：任何不符都 fail closed（抛错、零输出）。
  if (raw.runId !== runId || raw.correctionId !== correctionId) throw new Error("runs correct identity mismatch");
  if (!CORRECTION_OUTCOMES.includes(raw.outcome)) throw new Error("runs correct bad outcome");
  if (raw.outcome === "rejected" ? !CORRECTION_REJECTION_REASONS.includes(raw.reason) : raw.reason != null) {
    throw new Error("runs correct bad reason");
  }
  let nextStepSituation = null;
  let nextStepDetail = null;
  if (raw.outcome === "rejected") {
    if (raw.reason === "terminal_run") {
      nextStepSituation = "terminal_run";
    } else if (raw.stopThenContinue === "refused_before_stop") {
      nextStepSituation = "refused_before_stop";
      nextStepDetail = raw.continueRejectionReason ?? null;
    } else if (raw.reason === "not_correctable" && raw.stop?.refusal) {
      nextStepSituation = "stop_refused";
      nextStepDetail = raw.stop.refusal;
    } else if (raw.reason === "not_correctable") {
      nextStepSituation = "not_correctable";
    }
  }
  const result = {
    runId,
    correctionId,
    outcome: raw.outcome,
    reason: raw.outcome === "rejected" ? raw.reason : null,
    stop: raw.stop ?? null,
    childRunId: raw.childRunId ?? null,
    continueRejectionReason: raw.continueRejectionReason ?? null,
    stopThenContinue: raw.stopThenContinue ?? null,
    ...(nextStepSituation !== null
      ? { nextStep: correctNextStep("cli", nextStepSituation, nextStepDetail) }
      : {}),
  };
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Run: ${result.runId}`);
    console.log(`Correction: ${result.correctionId}`);
    console.log(`Outcome: ${result.outcome}${result.reason === null ? "" : ` (${result.reason})`}`);
    if (result.stop !== null) {
      console.log(`Stop: requested, ${result.stop.verified ? "verified" : "not verified"}${result.stop.refusal === null ? "" : ` (${result.stop.refusal})`}`);
    }
    if (result.childRunId !== null) console.log(`Child run: ${result.childRunId}`);
    if (result.continueRejectionReason !== null) console.log(`Continuation refused: ${result.continueRejectionReason}`);
    if (typeof result.nextStep === "string") console.log(`Next step: ${result.nextStep}`);
  }
  if (result.outcome === "rejected" || result.outcome === "stopped_not_continued") process.exitCode = 1;
}

/**
 * 第 137a 批：`wao runs delivery repackage <runId> --allowed-path P [--allowed-path P]...
 * [--cwd DIR] [--format json] [--run-dir DIR]`
 *
 * MCP run_delivery_repackage 的 CLI 入口：委托同一个 runDeliveryRepackage，本进程
 * 等到打包与验证结束——没有 MCP 的有界等待，也不返回 pending（验证可能很久；
 * 宿主有后台命令行时放后台跑）。输出 MCP 同一份闭集字段；期望内的政策拒绝是
 * 正常结构化结果（status ok + 闭集 rejectionReason，交付字段缺席）、退出码 1；
 * 意外错误原样上抛。--allowed-path 的条数与单条长度上限取应用层导出的常量
 * （MCP schema 同一组）。
 *
 * @param {string[]} args — everything after `delivery repackage`
 * @param {object} config
 * @param {object} [hostDeps] — { getRunDeliveryRepackageFn } for testing
 */
async function runsDeliveryRepackageCommand(args, config, hostDeps = {}) {
  const { values, lists, positionals } = parseStrictRunArgs(args, {
    // 未知旗标的报错点名子命令本身（与 runs delivery reverify 同一写法）。
    command: "delivery repackage",
    flags: RUNS_DELIVERY_REPACKAGE_FLAGS,
    repeatFlags: RUNS_DELIVERY_REPACKAGE_REPEAT_FLAGS,
  });
  const runId = requireSingleRunId(positionals, { command: "runs delivery repackage", placeholder: "runId" });
  const asJson = requireTextOrJson(values);
  const allowedPaths = lists.allowedPath ?? [];
  if (allowedPaths.length === 0) throw new Error("runs delivery repackage requires at least one --allowed-path P");
  if (allowedPaths.length > REPACKAGE_ALLOWED_PATHS_LIMIT) {
    throw new Error(`--allowed-path exceeds ${REPACKAGE_ALLOWED_PATHS_LIMIT} paths`);
  }
  const tooLongAt = allowedPaths.findIndex((p) => p.length > REPACKAGE_ALLOWED_PATH_MAX_LEN);
  if (tooLongAt !== -1) {
    // 只报第几条超长，不回显路径。
    throw new Error(`--allowed-path entry ${tooLongAt + 1} exceeds ${REPACKAGE_ALLOWED_PATH_MAX_LEN} characters`);
  }
  const authorizedWorkspaceRoot = proveAuthorizedWorkspaceRoot(values.cwd, config);
  let raw;
  try {
    raw = await (hostDeps.getRunDeliveryRepackageFn ?? runDeliveryRepackage)({
      runId,
      runDir: resolve(values.runDir ?? config.runDir),
      allowedPaths,
      authorizedWorkspaceRoot,
    });
  } catch (error) {
    // 与 MCP 同义：类型化的政策拒绝是正常结果（闭集码），不是错误。
    const rejectionReason = classifyRepackageRejection(error);
    if (rejectionReason === null) throw error;
    const rejected = { status: "ok", runId, rejectionReason };
    if (asJson) {
      console.log(JSON.stringify(rejected, null, 2));
    } else {
      console.log(`Run: ${runId}`);
      console.log(`Repackage rejected: ${rejectionReason}`);
    }
    process.exitCode = 1;
    return;
  }
  // 闭集校验：任何不符都 fail closed（抛错、零输出）。
  if (raw.runId !== runId) throw new Error("repackage runId mismatch");
  // 续修 1（会审）：先查类型——数组 ["<合法 SHA>"] 会被正则强转成字符串放行。
  if (typeof raw.deliveryCommit !== "string" || !/^[0-9a-fA-F]{40}$|^[0-9a-fA-F]{64}$/.test(raw.deliveryCommit)) {
    throw new Error("repackage bad deliveryCommit");
  }
  if (!["passed", "failed", "unavailable"].includes(raw.verificationStatus)) {
    throw new Error("repackage bad verificationStatus");
  }
  if (!["packaged", "recovered"].includes(raw.source)) throw new Error("repackage bad source");
  if (!RECOVERY_CANDIDATE_KINDS.includes(raw.recoveryKind)) throw new Error("repackage bad recoveryKind");
  if (typeof raw.created !== "boolean") throw new Error("repackage created not boolean");
  const result = {
    status: "ok",
    runId,
    deliveryCommit: raw.deliveryCommit,
    verificationStatus: raw.verificationStatus,
    source: raw.source,
    recoveryKind: raw.recoveryKind,
    created: raw.created,
    rejectionReason: null,
  };
  if (asJson) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`Run: ${result.runId}`);
    console.log(`Delivery: ${result.deliveryCommit}`);
    console.log(`Verification: ${result.verificationStatus}`);
    console.log(`Source: ${result.source}`);
    console.log(`Recovery kind: ${result.recoveryKind}`);
    console.log(`Created: ${result.created}`);
  }
}

/**
 * TD-240（2026-10-08，裁定①-⑥）: `runs verify-commit <runId> --commit <sha>`
 * `--commands-file FILE [--timeout-ms N] [--run-dir DIR] [--cwd DIR] [--format json]`
 *
 * 采纳协议承载命令：在临时 worktree 检出指定提交 → 执行 commands-file 的命令
 * → 以 run.lead_commit_check_started/_outcome 事件族追加证据 → 清理。
 * Delegates to the SAME runVerifyCommit application service——CLI 不重实现算法、
 * 不解析转录、不复制边界常量。CLI owns only:
 *   - strict argv parsing（runs wait/reverify 同纪律：未知 flag 拒绝）
 *   - --commit 全形 canonical SHA 语法前置（40/64 小写 hex——短形拒绝；服务端
 *     再 rev-parse 等值校验）
 *   - --commands-file 读取 + 字节 sha256 + 共享解析器（parseCommandsFileBuffer，
 *     reverify 同一解析器与边界）
 *   - --timeout-ms 严格整数闭区间 [1000,7200000]（service 导出常量）
 *   - authorizedWorkspaceRoot 由既有 cwd/workspace proof 路径产生
 *   - SIGINT 尽力路径：置 interrupt 标志（服务在命令间/命令后收敛为 aborted）
 *   - 安全输出：闭集字段 only——绝不出现 accepted/verified 措辞（裁定⑥）、
 *     绝不回显命令文本/尾内容/路径/env
 *
 * outcome 非 passed 或 cleanup 失败 → 打印结果后置 process.exitCode=1
 * （清理失败"结果照记+整体非零退出"）。
 *
 * @param {string[]} args — everything after `verify-commit`
 * @param {object} config
 * @param {object} [hostDeps] — { runVerifyCommitFn } service injection for testing
 */
const RUNS_VERIFY_COMMIT_KNOWN_FLAGS = new Set([
  "--commit", "--commands-file", "--timeout-ms",
  "--run-dir", "--cwd", "--format",
]);

export async function runsVerifyCommitCommand(args, config, hostDeps = {}) {
  const seenFlags = new Set();
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (RUNS_VERIFY_COMMIT_KNOWN_FLAGS.has(a)) {
      if (seenFlags.has(a)) throw new Error(`${a} specified multiple times`);
      seenFlags.add(a);
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) throw new Error(`${a} requires a value`);
      if (v.trim().length === 0) throw new Error(`${a} must be non-empty`);
      const key = a.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      flags[key] = v;
      i += 1;
    } else if (a.startsWith("--")) {
      throw new Error(`unknown flag for runs verify-commit: ${a}`);
    } else {
      positionals.push(a);
    }
  }

  if (positionals.length !== 1) {
    throw new Error("runs verify-commit requires exactly one <runId>");
  }
  const runId = positionals[0];
  if (runId.trim().length === 0 || !/^[A-Za-z0-9_-]+$/.test(runId)) {
    throw new Error("runs verify-commit requires a valid <runId>");
  }

  // 裁定③：SHA 过 isCanonicalCommitId 全形（40/64 小写 hex）——短形不接受。
  if (flags.commit === undefined) {
    throw new Error("runs verify-commit requires --commit <sha>");
  }
  if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(flags.commit)) {
    throw new Error("--commit must be a canonical full-form 40/64-hex commit id (short forms are not accepted)");
  }

  // 裁定③：commands-file 必填；读字节（sha256 基于同一份字节）+ 共享解析器。
  if (flags.commandsFile === undefined) {
    throw new Error("runs verify-commit requires --commands-file FILE (UTF-8 JSON string array)");
  }
  let commandsBuf;
  try {
    commandsBuf = await readFile(resolve(flags.commandsFile));
  } catch {
    throw new Error(`--commands-file must be valid UTF-8 JSON: ${flags.commandsFile}`);
  }
  const commands = await parseCommandsFileBuffer(
    commandsBuf, "--commands-file", flags.commandsFile, "command",
  );
  const commandsFileSha256 = createHash("sha256").update(commandsBuf).digest("hex");

  // 裁定③：--timeout-ms 单值闭区间 [1000,7200000]（service 导出边界——无第二份）。
  let timeoutMs;
  if (flags.timeoutMs !== undefined) {
    if (!/^\d+$/.test(flags.timeoutMs)) {
      throw new Error(`--timeout-ms must be an integer in [${VERIFY_COMMIT_TIMEOUT_MS_MIN}, ${VERIFY_COMMIT_TIMEOUT_MS_MAX}]`);
    }
    const n = Number(flags.timeoutMs);
    if (!Number.isInteger(n) || n < VERIFY_COMMIT_TIMEOUT_MS_MIN || n > VERIFY_COMMIT_TIMEOUT_MS_MAX) {
      throw new Error(`--timeout-ms must be an integer in [${VERIFY_COMMIT_TIMEOUT_MS_MIN}, ${VERIFY_COMMIT_TIMEOUT_MS_MAX}]`);
    }
    timeoutMs = n;
  }

  if (flags.format !== undefined && flags.format !== "json") {
    throw new Error("--format only supports 'json' (text mode is default)");
  }

  // authorizedWorkspaceRoot 走既有 cwd/workspace proof 路径（reverify/review 同款）
  // ——调用方输入不能直接命名 workspace root。
  const cwd = flags.cwd ? resolve(flags.cwd) : resolveTargetCwd({ cwd: undefined }, config);
  const runDir = resolve(flags.runDir ?? config.runDir);

  // SIGINT（Ctrl-C）尽力路径：置 interrupt 标志；服务在当前命令沉降后收敛为
  // aborted（子进程随控制台 Ctrl-C 自终止；未终止则 bounded by --timeout-ms）。
  const interrupt = { requested: false };
  const onSigint = () => { interrupt.requested = true; };
  process.on("SIGINT", onSigint);
  let raw;
  try {
    const service = hostDeps.runVerifyCommitFn ?? runVerifyCommit;
    raw = await service({
      runId,
      runDir,
      authorizedWorkspaceRoot: cwd,
      commit: flags.commit,
      commands,
      commandsFileSha256,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      invocationCwd: cwd,
      interrupt,
    });
  } finally {
    process.off("SIGINT", onSigint);
  }

  // 安全投影：闭集字段逐项校验（fail closed——服务结果形状不被信任直传）。
  if (raw.runId !== runId) throw new Error("verify-commit runId mismatch");
  if (raw.commit !== flags.commit) throw new Error("verify-commit commit mismatch");
  if (!/^[0-9a-f]{16,64}$/.test(String(raw.checkId ?? ""))) throw new Error("verify-commit bad checkId");
  if (!LEAD_COMMIT_CHECK_STATUSES.includes(raw.status)) throw new Error("verify-commit bad status");
  if (!LEAD_COMMIT_CHECK_CLEANUP_STATUSES.includes(raw.cleanup)) throw new Error("verify-commit bad cleanup");
  if (!Array.isArray(raw.results)) throw new Error("verify-commit bad results");
  for (const r of raw.results) {
    if (!r || typeof r.index !== "number" || typeof r.timedOut !== "boolean") {
      throw new Error("verify-commit bad result row");
    }
  }
  const result = {
    runId,
    checkId: raw.checkId,
    commit: raw.commit,
    status: raw.status,
    cleanup: raw.cleanup,
    results: raw.results.map((r) => ({
      index: r.index,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      durationMs: r.durationMs,
      ...(r.contentDrift === true ? { contentDrift: true } : {}),
    })),
  };

  if (flags.format === "json") {
    console.log(JSON.stringify(result, null, 2));
  } else {
    // 裁定⑥：text 输出绝不出现 accepted/verified 字样。
    console.log(`Run: ${result.runId}`);
    console.log(`Check: ${result.checkId}`);
    console.log(`Commit: ${result.commit}`);
    console.log(`Status: ${result.status}`);
    console.log(`Cleanup: ${result.cleanup}`);
    console.log(`Commands run: ${result.results.length}`);
    for (const r of result.results) {
      const drift = r.contentDrift === true ? " (worktree drift)" : "";
      console.log(`  [${r.index}] exit=${r.exitCode ?? "null"} timedOut=${r.timedOut} ${r.durationMs}ms${drift}`);
    }
  }
  // 清理失败/failed/aborted → 整体非零退出（结果已照记）。
  if (raw.exitCode !== 0) process.exitCode = 1;
}

// ===== TD-103 Phase 3C-2: Lead acceptance record =====
// M9-6A: _reconstructDelivery migrated to src/application/runDelivery.js
// so CLI and MCP share one reconstruction algorithm.

/**
 * runs delivery <runId> — Lead acceptance record.
 *
 * Read-only query:
 *   runs delivery <runId> [--run-dir DIR] [--cwd DIR] [--format json]
 *
 * Read-only bounded wait (M11-10):
 *   runs delivery <runId> --wait-ms N [--run-dir DIR] [--cwd DIR] [--format json]
 *
 * Decision:
 *   runs delivery <runId> --accept --reason-file FILE [--format json]
 *   runs delivery <runId> --reject --reason-file FILE [--format json]
 *
 * Records a Lead verdict via transcript-backed atomic first-decision-wins.
 * Never manufactures the verdict or infers semantic correctness.
 *
 * M9-6A: query/decision logic delegated to shared application services
 * (getRunDelivery / decideRunDelivery). CLI owns argv parsing + text/JSON I/O only.
 * M11-10: --wait-ms delegates to the SAME readiness/wait service the MCP
 * run_delivery tool uses (getRunDeliveryReadiness); the CLI never re-parses the
 * transcript or invents its own readiness algorithm.
 */

/**
 * Coerce the argv `--wait-ms` value into an integer in the shared bounds.
 * Validates at the CLI boundary using the SAME constants the application
 * service and the MCP zod schema are built from, so an invalid value is rejected
 * before any service is called (and before the transcript is read).
 * @private
 */
function _coerceWaitMs(raw) {
  // parseOptions yields either the literal true (flag with no value) or a string.
  if (raw === true || typeof raw !== "string") {
    throw new Error("--wait-ms requires an integer value");
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < DELIVERY_WAIT_MS_MIN || n > DELIVERY_WAIT_MS_MAX) {
    throw new Error(
      `--wait-ms must be an integer in [${DELIVERY_WAIT_MS_MIN}, ${DELIVERY_WAIT_MS_MAX}], got: ${JSON.stringify(raw)}`,
    );
  }
  return n;
}

/** Human-readable rendering of a readiness result (non-json --wait-ms output). */
function _printReadinessText(result) {
  console.log(`Run: ${result.runId} (${result.terminalState})`);
  // waitReturnedEarly only says the service stopped before the window ended. It is
  // not a settlement verdict (decision 0095): a still-running run, a failed
  // re-read and a malformed reverify chain return early too. `runs wait
  // --until-settled` is the command that judges settlement.
  console.log(`Readiness: ${result.readiness}${result.waitReturnedEarly ? " (returned early)" : " (wait expired)"}`);
  // TD-137②：等待窗到期（waitReturnedEarly:false）时服务附带的同族上限交叉
  // 提示——提前返回时服务不带该字段，此处自然不打印。
  if (result.waitWindowHint) {
    console.log(`Hint: ${result.waitWindowHint}`);
  }
  if (result.deliveryAvailable) {
    console.log(`Delivery: ${result.deliveryRef?.deliveryCommit ?? "(none)"}`);
    console.log(`Verification: ${result.verification?.status ?? "(none)"}`);
    console.log(`Acceptance: ${result.acceptance?.status ?? "(none)"}`);
  } else if (result.deliveryFailure) {
    console.log(`Packaging failed: ${result.deliveryFailure.code}`);
  } else if (result.workerQuestion) {
    console.log(`Worker question: ${result.workerQuestion.kind} — read it with wao collect ${result.runId}; answer with wao runs continue ${result.runId} --prompt-file <FILE>`);
  } else if (result.deliveryRequested) {
    console.log("Delivery: (requested, not packaged yet)");
  } else {
    console.log("Delivery: (not requested)");
  }
  const adoption = _adoptionLine(result.adoption, result.acceptance?.status ?? null, result.deliveryRequested);
  if (adoption) console.log(adoption);
  // 第 120 批：派生"被取代"的一行（与即时查询同一句；--format json 走字段）。
  if (result.supersededByRunId) console.log(supersededTextLine(result.supersededByRunId));
}

/** 决定 0098 §6：adoption 三态文本行。found 打提交 sha（truncated 追 " …"）；
 * not_found 打缺 trailer 行，但 acceptance 为 accepted 时不打（accepted 交付
 * 本来不要求 trailer）；unchecked 打闭集原因。没请求交付的运行谈不上采纳，
 * 只在 found 时打。无 adoption（注入假服务）不打。 */
function _adoptionLine(adoption, acceptanceStatus, deliveryRequested) {
  if (!adoption || typeof adoption !== "object") return null;
  if (adoption.status === "found") {
    const shas = adoption.commits.join(", ") + (adoption.truncated ? " …" : "");
    return `Adopted in: ${shas} (WAO-Adopted-From on ${adoption.branch ?? "(branch unknown)"})`;
  }
  if (deliveryRequested !== true) return null;
  if (adoption.status === "not_found") {
    if (acceptanceStatus === "accepted") return null;
    return `No WAO-Adopted-From trailer on ${adoption.branch ?? "(branch unknown)"}`;
  }
  return `Adoption not checked (${adoption.uncheckedReason})`;
}

function pendingVerificationGateLine(gate) {
  if (!gate) return null;
  if (gate.lease === "free") return "Verification gate: no lease held (the gate does not explain this pending state; see: runs gate)";
  if (gate.lease === "corrupt") return "Verification gate: lease record corrupt (see: runs gate)";
  const h = gate.holder ?? {};
  const age = Number.isFinite(h.heartbeatAgeMs) ? `, heartbeat age ${h.heartbeatAgeMs} ms` : "";
  if (gate.lease === "held_by_this_run") return `Verification gate: lease held by this run${age} (see: runs gate)`;
  const who = [h.owner, h.runId, h.agentId].filter(Boolean).join(" / ") || "(unidentified)";
  // 真实租约的 startedAt 是毫秒时间戳——文本行换成 ISO 时间（JSON 输出保留原值）。
  const startedText = Number.isFinite(h.startedAt) ? new Date(h.startedAt).toISOString() : h.startedAt;
  const since = startedText !== undefined ? `, started ${startedText}` : "";
  return `Verification gate: lease held by ${who}${since}${age} — verifications on this machine run one at a time behind this lease (see: runs gate)`;
}

/**
 * 第 299 批：裁决落盘后取一次被裁决运行所属项目的未收尾失败，落成 MCP 同一句提醒。
 * root 不是命令的 cwd（Lead 常从别处裁决）：从运行自己的转录取 ownership cwd，再经
 * mainWorktreeRoot 归到主仓根——工作树已被删掉时也能从路径形状回到主仓。判不出项目、
 * 清单为空、任何读失败都只是没有这一行；冷读可能几秒，裁决已经先落盘并打印，这里
 * 不加超时（晚到的只是提醒）。注入缝与同文件其它命令的 hostDeps 写法一致。
 *
 * @param {object} input
 * @param {object} [input.hostDeps] — { openFailuresFn } for testing
 * @param {string} input.runDir
 * @param {string} input.runId
 * @returns {Promise<string|null>}
 */
async function deliveryOpenFailuresReminder({ hostDeps, runDir, runId }) {
  const reader = createProjectOpenFailures({ runDir });
  try {
    const openFailures = typeof hostDeps?.openFailuresFn === "function"
      ? hostDeps.openFailuresFn
      : ({ root }) => reader.list(root);
    const events = await readTranscript(resolveTranscriptPath(runDir, runId));
    const cwd = findRunWorkspaceOwnership(events, runId)?.cwd ?? null;
    if (typeof cwd !== "string" || cwd.length === 0) return null;
    const result = await openFailures({ runDir, root: mainWorktreeRoot(cwd) });
    return openFailuresReminderLine({ items: result?.items, complete: result?.complete, surface: "cli" });
  } catch {
    return null;
  } finally {
    reader.close();
  }
}

export async function runsDeliveryCommand(args, config, hostDeps) {
  // M11-3C: `runs delivery review` sub-command — must be recognized BEFORE the
  // ordinary query/accept/reject parsing so "review" is not mistaken for a runId.
  if (args[0] === "review") {
    await runsDeliveryReviewCommand(args.slice(1), config, hostDeps);
    return;
  }
  // M12-6 FR-07: `runs delivery reverify` sub-command — recognized BEFORE the
  // ordinary query/accept/reject parsing so "reverify" is not mistaken for a
  // runId. Same dispatch discipline as "review".
  if (args[0] === "reverify") {
    await runsDeliveryReverifyCommand(args.slice(1), config, hostDeps);
    return;
  }
  // 第 137a 批：`runs delivery repackage` 子命令——与 review / reverify 同一分发
  // 纪律，先于普通查询解析，"repackage" 不会被当成 runId。
  if (args[0] === "repackage") {
    await runsDeliveryRepackageCommand(args.slice(1), config, hostDeps);
    return;
  }

  const options = parseOptions(args);
  const runDir = resolve(options.runDir ?? config.runDir);
  const [runId] = args.filter((a) => !a.startsWith("--"));
  if (!runId) {
    throw new Error("runs delivery requires <runId>");
  }

  // Read-only query (no --accept / --reject)
  if (!options.accept && !options.reject) {
    // 决定 0098：adoption 查询的仓库根——--cwd 显式给，缺省走 resolveTargetCwd
    //（WAO_TARGET_CWD / 当前目录）。只作 adoption 的根，不当 inventory 授权根。
    // 第 120 批续修（审查 A5）：同一个项目根还作被采纳后代 D 的归属核验根——
    // 核不过就不带出后代 runId。
    const adoptionRoot = resolveTargetCwd(options);
    // M11-10: optional bounded, read-only wait. The CLI delegates to the SAME
    // readiness/wait service the MCP run_delivery tool uses — no second
    // algorithm, no direct transcript parsing, zero transcript append.
    // 第 120 批续修（H）：本地 CLI 不核验被查询运行 X 的归属，因此也不给后代 D
    // 加单边归属门（否则从别的目录运行时 X 照常显示、提示却悄悄消失）；渲染前
    // 仍有 isValidRunId。
    if (options.waitMs !== undefined) {
      const waitMs = _coerceWaitMs(options.waitMs);
      const readinessService = hostDeps?.getRunDeliveryReadinessFn ?? getRunDeliveryReadiness;
      const result = await readinessService({
        runId, runDir, waitMs, adoptionRepoRoot: adoptionRoot,
      });
      const waitGate = await describePendingVerificationGate(result, runId, { createGate: hostDeps?.createGate });
      if (options.format === "json") {
        // 决定 0112：continuableHint 是服务内部布尔（只给 MCP 适配层选 nextStep
        // 用），不进 CLI 输出；文本面本就不显示。第 165 批（final）起同一份结果
        // 还带 resumedHint（parent_resumed 的判定输入），同属内部布尔——两个都
        // 剔除，其余字段原样输出。
        const wireResult = { ...result };
        delete wireResult.continuableHint;
        delete wireResult.resumedHint;
        delete wireResult.readFailed; // 第 310 批：服务内部布尔（读失败），不进 CLI 输出
        console.log(JSON.stringify(waitGate ? { ...wireResult, verificationGate: waitGate } : wireResult, null, 2));
      } else {
        _printReadinessText(result);
        if (waitGate) console.log(pendingVerificationGateLine(waitGate));
      }
      return;
    }
    const view = await getRunDelivery({
      runId, runDir, adoptionRepoRoot: adoptionRoot,
    });
    const pendingGate = await describePendingVerificationGate(view, runId, { createGate: hostDeps?.createGate });
    if (options.format === "json") {
      console.log(JSON.stringify(pendingGate ? { ...view, verificationGate: pendingGate } : view, null, 2));
    } else {
      console.log(`Run: ${view.runId} (${view.terminalState})`);
      if (view.deliveryAvailable) {
        console.log(`Delivery: ${view.deliveryRef.deliveryCommit}`);
        console.log(`Verification: ${view.verification.status}`);
        if (pendingGate) console.log(pendingVerificationGateLine(pendingGate));
        console.log(`Acceptance: ${view.acceptance.status}`);
      } else if (view.deliveryFailure) {
        console.log(`Packaging failed: ${view.deliveryFailure.code}`);
      } else if (view.workerQuestion) {
        console.log(`Worker question: ${view.workerQuestion.kind} — read it with wao collect ${view.runId}; answer with wao runs continue ${view.runId} --prompt-file <FILE>`);
      } else if (view.deliveryRequested) {
        console.log("Delivery: (requested, not packaged yet)");
      } else {
        console.log("Delivery: (not requested)");
      }
      const adoption = _adoptionLine(view.adoption, view.acceptance?.status ?? null, view.deliveryRequested);
      if (adoption) console.log(adoption);
      // 第 120 批：派生"被取代"的一行（`--format json` 走 supersededByRunId 字段）。
      if (view.supersededByRunId) console.log(supersededTextLine(view.supersededByRunId));
    }
    return;
  }

  // Decision mode
  if (options.accept && options.reject) {
    throw new Error("--accept and --reject are mutually exclusive");
  }
  const decision = options.accept ? "accepted" : "rejected";

  // Reason file is mandatory
  if (!options.reasonFile) {
    throw new Error("--reason-file is required for --accept or --reject");
  }
  let rawReason;
  try {
    rawReason = await readFile(resolve(options.reasonFile), "utf8");
  } catch {
    throw new Error(`--reason-file could not be read: ${options.reasonFile}`);
  }
  const reason = rawReason.trim();
  if (reason.length === 0) {
    throw new Error("--reason-file must contain non-empty UTF-8 text");
  }

  // Delegate to shared service — tryAppendDecision does in-lock validation.
  // 第 242a 批第 2 轮（TD-422）：accepted 不再当场放树/删上游会话——续接需要保留它们，
  // 释放与回收统一推迟到 `wao worktree reclaim`。
  // B92：accept 被 verification_failed 拒时，在既有报错输出（顶层 catch 的
  // renderErrorText，这里逐字复刻）之后多打一行固定提示——指向验证失败采纳
  // 协议（已带自己的修正合入其内容的登记出口）。续修 3：只在**有效**验证状态
  // 实际是 failed 时附提示（错误对象携带 transcript 判定门附上的
  // effectiveVerificationStatus）——pending（验证还在跑，该等）与 unavailable
  // 不把 Lead 引去手工采纳。别的拒因照旧原样上抛。
  let result;
  try {
    result = await decideRunDelivery({ runId, runDir, decision, reason });
  } catch (err) {
    if (decision === "accepted"
      && classifyDeliveryDecisionRejection(err) === "verification_failed"
      && err?.effectiveVerificationStatus === "failed") {
      console.error(renderErrorText(err));
      console.error(ACCEPT_VERIFICATION_FAILED_HINT);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  if (options.format === "json") {
    if (result.accepted) {
      console.log(JSON.stringify({
        decisionAccepted: true,
        delivery: result.event.delivery,
        deliveryCommit: result.event.deliveryCommit,
        reason: result.event.reason,
      }, null, 2));
    } else {
      console.log(JSON.stringify({
        decisionAccepted: false,
        existing: result.existing,
      }, null, 2));
    }
  } else {
    if (result.accepted) {
      console.log(`Decision recorded: ${decision} for ${result.event.deliveryCommit}`);
    } else {
      console.log(`Decision not recorded: existing ${result.existing.status} for ${result.existing.deliveryCommit}`);
    }
  }
  // 第 299 批：裁决已落盘、结果已照原样打印，才取未收尾清单；没有记上（已有旧裁决）
  // 或被拒的裁决不提醒。只写 stderr——--format json 的 stdout 逐字节不变。
  if (result.accepted) {
    const reminder = await deliveryOpenFailuresReminder({ hostDeps, runDir, runId });
    if (reminder !== null) console.error(reminder);
  }
}

/**
 * TD-254（决定 0058）：runs lineage-close --run-id <id> --reason-file <f> [--apply]
 * 线系闭合出口——枚举成员+门+（--apply）写闭合事实+按门释放保留 worktree（分支
 * 永不删）。数据逻辑全部在 ../application/lineageClose.js；本函数只做 argv/输出。
 */
export async function runsLineageCloseCommand(args, config) {
  const options = parseOptions(args);
  if (!options.runId) throw new Error("--run-id is required");
  if (!options.reasonFile) throw new Error("--reason-file is required");
  const { readFile } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  let reasonText;
  try {
    reasonText = await readFile(resolve(options.reasonFile), "utf8");
  } catch {
    throw new Error(`--reason-file could not be read: ${options.reasonFile}`);
  }
  if (reasonText.trim().length === 0) throw new Error("--reason-file must contain non-empty text");
  const { closeRunLineage } = await import("../application/lineageClose.js");
  const runDir = resolve(options.runDir ?? config.runDir);
  const result = await closeRunLineage({
    runId: options.runId,
    runDir,
    reasonText,
    apply: options.apply === true,
  });
  if (result?.refuse) {
    console.log(JSON.stringify({
      refused: result.refuse,
      ...(result.members ? { nonTerminalMembers: result.members } : {}),
      ...(result.busyRunId ? { busyRunId: result.busyRunId } : {}),
    }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

/**
 * `runs settle [--run-dir DIR]`（列候选）|
 * `runs settle --run-id <runId> --reason-file <FILE> [--apply] [--run-dir DIR]`。
 * 把 runner 已死的非终态运行结算成 failed（理由 process_missing + 确认事实）。
 * 数据逻辑全部在 ../application/runSettle.js；本函数只做 argv/输出。
 */
// TD-342：runs settle 不收位置参数。parseOptions 跳过不带 -- 的词（写法
// `runs settle <runId>` 会被静默当成"列出全部候选"），还会给布尔旗标 --apply
// 吞值（`--apply <词>` 把词吞成值变成干跑）。解析前按旗标规则走一遍参数：
// 取值旗标各取下一个词作值，--apply 不取值，别的 -- 旗标照 parseOptions 规则
//（下一个词不以 -- 开头就是它的值）——剩下的光词一律用法错，不列候选、不读
// 理由文件（runsGateCommand 同纪律）。
const SETTLE_VALUE_FLAGS = new Set(["--run-id", "--reason-file", "--run-dir"]);

export async function runsSettleCommand(args, config, deps = {}) {
  const positionals = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    if (a === "--apply") continue;
    const next = args[i + 1];
    if (SETTLE_VALUE_FLAGS.has(a)) {
      if (i + 1 < args.length) i += 1; // 取下一个词作值
      continue;
    }
    if (next && !next.startsWith("--")) i += 1;
  }
  if (positionals.length > 0) {
    throw new Error("runs settle takes no positional arguments; name the run with --run-id <runId>");
  }
  const options = parseOptions(args);
  const { settleRun, listSettleCandidates } = await import("../application/runSettle.js");
  const runDir = resolve(options.runDir ?? config.runDir ?? "runs");
  // 读器默认给真实实现（settle 的 _defaultDeps）；调用方（测试）经 deps 覆写。
  const settleDeps = { ...deps };
  if (!options.runId) {
    const result = await listSettleCandidates({ runDir, deps: settleDeps });
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  if (!options.reasonFile) {
    throw new Error("--reason-file is required with --run-id");
  }
  let reasonText;
  try {
    reasonText = await readFile(resolve(options.reasonFile), "utf8");
  } catch {
    throw new Error(`--reason-file could not be read: ${options.reasonFile}`);
  }
  if (reasonText.trim().length === 0) {
    throw new Error("--reason-file must contain non-empty UTF-8 text");
  }
  const result = await settleRun({
    runId: options.runId,
    runDir,
    reasonText,
    apply: options.apply === true,
    deps: settleDeps,
  });
  if (result?.refused) {
    console.log(JSON.stringify({ refused: result.refused, gates: result.gates ?? [] }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

