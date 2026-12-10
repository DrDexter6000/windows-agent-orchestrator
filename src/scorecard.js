import { stat } from "node:fs/promises";
import { resolve, isAbsolute } from "node:path";
import { execFileSync } from "node:child_process";
import { assessRunEvidence } from "./runEvidenceAssessment.js";
import { DONE_MARKERS } from "./runEvent.js";
// 验收脚本按验证命令对待：剥离安装根提示，env 名取自安装根模块，不另抄。
import { INSTALL_ROOT_ENV } from "./installRoot.js";

/**
 * scorecard：证据链门控（M6-5，spec §6.1）。
 *
 * 定位：横切层，独立于编排和执行。
 *   - 不信任 agent 自报的"完成"
 *   - 检查 transcript 里的真实事件（命令是否真跑、产出文件是否存在、测试是否真通过）
 *   - 门控判定来自程序检查，不来自 LLM 理解
 *
 * 输入：transcript 事件数组（含 run.event 类型的证据事件）。
 * 不读 transcript 文件——调用方负责读（和 aggregateRunMetrics 一致）。
 *
 * TD-153（2026-09-18）：检查名闭集 SSOT。六名曾以字面量散落本文件多处（TD-150 批B
 * 审计追加项），新形态会静默泄入 run_status 的 failedChecks。现全仓唯一登记处 =
 * CHECK_NAME；构造端一律经 CHECK_NAME.X 引用（笔误 → undefined → 构造端不变式当场
 * throw，而非经投影字符串过滤静默消失）；投影端（application/runStatus.js）与 wire
 * schema（mcp/server.js 的 z.enum）都从 SCORECARD_CHECK_NAMES 派生，三层不可能漂移。
 *
 * @typedef {Object} ScorecardRules
 * @property {string[]} [requireCommands]  必须执行且 exitCode=0 的命令（包含匹配）
 * @property {string[]} [requireFiles]    必须写入且真实存在的文件（cwd 相对路径）
 * @property {boolean} [requireEvidence]  true=必须有至少一条证据事件
 *
 * @typedef {Object} ScorecardCheck
 * @property {string} name
 * @property {boolean} passed
 * @property {string} evidence    证据描述（人读）
 * @property {string} [detail]    失败时的详情
 *
 * @typedef {Object} ScorecardResult
 * @property {boolean} passed
 * @property {ScorecardCheck[]} checks
 */

/**
 * TD-153：scorecard 检查名"户口本"——全仓唯一登记处（冻结）。
 * 新增/改名检查必须先落这里：登记未发射会被矩阵并集等值测试抓住（死名），
 * 发射未登记会被构造端不变式当场 throw。
 */
export const CHECK_NAME = Object.freeze({
  HAS_DONE_EVENT: "hasDoneEvent",
  HAS_EVIDENCE: "hasEvidence",
  HAS_ASSISTANT_TEXT: "hasAssistantText",
  ACCEPTANCE: "acceptance",
  COMMANDS_PASSED: "commandsPassed",
  FILES_EXIST: "filesExist",
});

/** TD-153：派生闭集数组（冻结）。投影端校验与 MCP wire enum 均由此派生。 */
export const SCORECARD_CHECK_NAMES = Object.freeze(Object.values(CHECK_NAME));

/**
 * 决定 0072 的唯一判定：配了 scorecard.rules.requireCommands、而 backend 类不产出
 * 命令退出码证据（reportsCommandExitCode 非 true）→ 这条规则通不过。registry
 * validate 的警告与派发面（CLI 与 MCP 回执）的提示共用这一处判定，不另写第二份。
 *
 * `options.short` 给 MCP 受理回执用的短版：同一判定、同一事实，只是措辞更短——
 * 回执的 nextStep 上限 480 字符，真实 runId + 合同提醒之后只放得下这句短版；
 * CLI 的 stderr 仍用全文。
 *
 * @param {object} agent — registry 条目（只读 backend/scorecard）
 * @param {{reportsCommandExitCode?: boolean}|null} capabilities — backendCapabilitySnapshot
 *   的产物（null = 未知 backend，按"不产出"读——与能力轴的严格 === true 纪律一致）
 * @param {{short?: boolean}} [options] — short=true 返回回执用短版
 * @returns {string|null} 提示文本；配置不冲突/没配 requireCommands 时 null
 */
export function requireCommandsExitCodeWarning(agent, capabilities, { short = false } = {}) {
  const requireCommands = agent?.scorecard?.rules?.requireCommands;
  if (!Array.isArray(requireCommands) || requireCommands.length === 0) return null;
  if (capabilities?.reportsCommandExitCode === true) return null;
  if (short) {
    return "该车道不报命令退出码，requireCommands 规则过不了（见 wao registry validate）";
  }
  return `${agent.backend} 配了 scorecard.rules.requireCommands，但该 backend 类不产出命令退出码证据（reportsCommandExitCode 非 true）——命令事件不带数值退出码时评分不再推断，这条规则通不过（命令跑没跑看得到，过没过看不到）；改用 requireAcceptance 由独立脚本验收，或把 mode 设为 "warn"`;
}

/**
 * TD-153 构造端不变式：每个 emitted check.name 必须 ∈ SCORECARD_CHECK_NAMES 且不重复。
 * checkScorecard 唯一 return 前调用；导出仅供测试直接钉 throw 语义。
 * @param {ScorecardCheck[]} checks
 * @returns {void} 合法集无返回值；违例 throw
 */
export function assertScorecardCheckNames(checks) {
  const seen = new Set();
  for (const c of checks) {
    if (!SCORECARD_CHECK_NAMES.includes(c?.name)) {
      throw new Error(`scorecard: check name not in closed set: ${String(c?.name)}`);
    }
    if (seen.has(c.name)) {
      throw new Error(`scorecard: duplicate check name: ${c.name}`);
    }
    seen.add(c.name);
  }
}

/**
 * 执行 scorecard 检查。
 * @param {{events: Array, cwd: string, rules: ScorecardRules, inferCommandExitCode?: boolean}} ctx
 *   inferCommandExitCode：是否允许用 tool_result 的成败推断命令退出码（默认 false）。
 * @returns {Promise<ScorecardResult>}
 */
export async function checkScorecard({ events, cwd, rules, inferCommandExitCode = false }) {
  const evidenceEvents = (events ?? []).filter((e) => e.type === "run.event");
  const toolResults = evidenceEvents.filter((e) => e.kind === "tool_result");
  // 决定 0072：推断只在调用方声明可信时启用（默认关）。RunManager 按 backend 类的
  // reportsCommandExitCode 声明传入——该轴的含义是"WAO 今天能否为这个 backend
  // 产出命令退出码证据（含本推断通道）"。此前这里对所有 backend 无条件推断：
  // zcode 的真实转录里 1335 条命令全部被推成 exit 0、从未推出过失败，kimi-web 的
  // "工具结束"同样被当成 exit 0。
  const commands = evidenceEvents
    .filter((e) => e.kind === "command")
    .map((cmd) => (inferCommandExitCode ? withInferredCommandExitCode(cmd, toolResults) : cmd));
  const files = evidenceEvents.filter((e) => e.kind === "file_written");
  const hasDone = (events ?? []).some((e) => e.type === "run.completed");
  const readOnlyDeclared = (events ?? []).some((e) => e.type === "run.read_only_declared");

  const checks = [];

  // 1. hasDoneEvent：节点是否真跑完（transcript 有完整事件链到 done）
  checks.push({
    name: CHECK_NAME.HAS_DONE_EVENT,
    passed: hasDone,
    evidence: hasDone ? "run.completed present" : "run.completed missing",
    ...(hasDone ? {} : { detail: "no run.completed event in transcript" }),
  });

  // 2. commandsPassed：requireCommands 里每个命令必须出现且 exitCode=0
  if (Array.isArray(rules?.requireCommands) && rules.requireCommands.length > 0) {
    checks.push(checkCommandsPassed(rules.requireCommands, commands, { inferCommandExitCode }));
  }

  // 3. filesExist：requireFiles 里每个文件必须 file_written + fs 真实存在
  if (Array.isArray(rules?.requireFiles) && rules.requireFiles.length > 0) {
    checks.push(await checkFilesExist(rules.requireFiles, files, cwd));
  }

  // 4. hasEvidence：requireEvidence 时检查至少一条证据
  // TD-97：复用统一证据评估（assessRunEvidence），不再自己数 evidenceEvents.length
  // TD-145：--read-only 声明的纯文本咨询 run 必然零证据事件。transcript 带
  // run.read_only_declared durable 事实且零证据时豁免（不判 false、无 detail）；
  // 有证据时维持原有自然通过路径与计数文案，未声明时失败行为原样保留。
  if (rules?.requireEvidence) {
    const a = assessRunEvidence(events);
    const readOnlyExempt = !a.hasAnyEvidence && readOnlyDeclared;
    // TD-150 批A：run.completed 携带闭集 marker（completed_empty）时，零证据失败
    // 的 detail 升级为区分性文案——backend 自报完成但未产生模型工作。判定仍 false：
    // marker 解释了为什么没有证据，但不把"没证据"变成"有证据"。
    // 非 DONE_MARKERS 成员的值 fail-closed，维持原文案。
    const completionMarker = (events ?? []).find(
      (e) => e.type === "run.completed"
        && typeof e.completionMarker === "string"
        && DONE_MARKERS.includes(e.completionMarker),
    )?.completionMarker;
    checks.push(readOnlyExempt ? {
      name: CHECK_NAME.HAS_EVIDENCE,
      passed: true,
      evidence: "read-only declared: evidence not required",
    } : {
      name: CHECK_NAME.HAS_EVIDENCE,
      passed: a.hasAnyEvidence,
      evidence: `${a.evidenceEventCount} evidence event(s) found`,
      ...(a.hasAnyEvidence ? {} : {
        detail: completionMarker
          ? `${completionMarker}: backend produced no model work`
          : "no command/file_written/tool_use/tool_result events",
      }),
    });
  }

  // 5. hasAssistantText：requireAssistantText 时检查至少一条 assistant message 含非空 text。
  // 纵深防御（codex 实测建议）：防 completed 但 assistantTextCount=0 的伪完成。
  // TD-97：复用统一证据评估（assessRunEvidence 兼容 run.message 临时形状 + run.event 落盘形状）。
  if (rules?.requireAssistantText) {
    const a = assessRunEvidence(events);
    checks.push({
      name: CHECK_NAME.HAS_ASSISTANT_TEXT,
      passed: a.hasAssistantText,
      evidence: a.hasAssistantText ? "assistant text answer present" : "no assistant text answer",
      ...(a.hasAssistantText ? {} : { detail: "completed but no assistant text part — possible pseudo-completion" }),
    });
  }

  // 6. requireAcceptance（P4 融合项 #4，决策 0011）：用户验收脚本。
  // 与 requireCommands 的语义差：requireCommands 验 worker 自己跑了什么命令；
  // requireAcceptance 验 worker 干的是对的——lead/user 提供的独立 oracle 脚本，
  // exit 0 = passed，exit≠0 = failed，detail 透传 stderr。是 scorecard 的新 check，非替代。
  if (rules?.requireAcceptance) {
    checks.push(await checkAcceptance(rules.requireAcceptance, cwd));
  }

  const passed = checks.every((c) => c.passed);
  // TD-153 构造端不变式（唯一 return 前）：emitted name 必须 ∈ 闭集且不重复。
  // CHECK_NAME.X 笔误 → undefined → 此处当场炸响，而不是经投影端字符串过滤
  // 静默消失（"name:undefined 检查凭空蒸发"的暗道封死）。
  assertScorecardCheckNames(checks);
  return { passed, checks };
}

/**
 * 检查 requireAcceptance：跑用户提供的验收脚本，exit 0 = 通过。
 * 决策 0011：acceptance script 是独立 oracle（lead/user 提供，非 worker 自己跑产出），
 * exit≠0 或抛异常 = 验收失败，stderr 透传到 detail。
 * 脚本路径相对 cwd 解析。用 node 跑（统一入口，避免 shebang/扩展名平台差异）。
 */
async function checkAcceptance(scriptPath, cwd) {
  const absPath = isAbsolute(scriptPath) ? scriptPath : resolve(cwd, scriptPath);
  // 剥安装根提示（env 名在 installRoot.js）。经全局 `wao`
  // 派发的运行带着 WAO_INSTALL_ROOT 进本进程；验收脚本在 run 的 worktree 内执行，
  // 它里面起的 CLI 必须按 worktree 解析配置，不能被引去读主检出。除此之外
  // 环境原样继承（不构造第二套 env 面）。
  const {
    [INSTALL_ROOT_ENV]: _strippedInstallRoot,
    ...acceptanceEnv
  } = process.env;
  try {
    // node 跑脚本：统一入口，跨平台稳（不需 .mjs 在 PATH 或 shebang）。
    execFileSync(process.execPath, [absPath], { cwd, env: acceptanceEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 60000 });
    return { name: CHECK_NAME.ACCEPTANCE, passed: true, evidence: `exit 0: ${scriptPath}` };
  } catch (e) {
    // exit≠0、超时、脚本抛错都进 catch。
    const stderr = (e.stderr?.toString("utf8") ?? "").trim();
    const reason = e.status != null ? `exit ${e.status}`
      : e.killed ? `timed out (60s)`
      : (e.message ?? "failed");
    const detail = stderr ? `${reason}: ${stderr}` : reason;
    return { name: CHECK_NAME.ACCEPTANCE, passed: false, evidence: `exit≠0: ${scriptPath}`, detail };
  }
}

// TD-220 验收修（2026-10-07 sol 会审 Q2）：退出码推断（toolCallId→tool_result.isError
// → 0/1）的可靠性是 per-backend 的已证事实，不是普适 wire 语义。ADR-0032 §8 只对
// claude-code 证明过该推断通道（command 事件 wire 不带退出码、tool_result 以
// toolCallId 关联且 isError 语义已证）；codex wire 自带 exitCode、推断不触发；
// kimi-web 的 tool done ≠ exit 0（kimiWeb.js 声明无已证退出码通道）——对它推断
// 会把「工具完成」伪造成「exit 0」。消费方（runActivityProjection）以本闭集门控
// 推断；这不是 runtime 编排分支，是数据来源可靠性声明（单一真相在本模块）。
// 决定 0072：checkScorecard 自己的推断另由调用方按 backend 类的
// reportsCommandExitCode 声明门控（见 checkScorecard）。决定 0073 起两道门在效果上
// 一致：声明 true 的只剩自带数值退出码的 codex（推断不触发）和本闭集里的
// claude-code。两处实现没有并轨：
// 活动投影按转录里的 backend 名查本闭集，评分按 backend 实例读声明。
export const EXIT_CODE_INFERENCE_PROVEN_BACKENDS = Object.freeze(
  new Set(["claude-code"]),
);

export function withInferredCommandExitCode(command, toolResults) {
  if (typeof command.exitCode === "number") return command;
  if (typeof command.toolCallId !== "string") return command;
  const result = toolResults.find((r) => r.tool === command.toolCallId);
  if (!result || typeof result.isError !== "boolean") return command;
  return { ...command, exitCode: result.isError ? 1 : 0 };
}

/**
 * 检查 requireCommands：每个命令必须在 command 证据里出现且 exitCode===0。
 * 包含匹配（因 runtime 可能包装命令，如 "npm test --verbose"）。
 */
function checkCommandsPassed(requireCommands, commands, { inferCommandExitCode = false } = {}) {
  const missing = [];
  const failed = [];
  let unknownExit = false;
  for (const required of requireCommands) {
    const matched = commands.find((c) =>
      typeof c.command === "string" && c.command.includes(required),
    );
    if (!matched) {
      missing.push(required);
    } else if (matched.exitCode !== 0) {
      failed.push(`${required} (exitCode=${matched.exitCode ?? "undefined"})`);
      if (typeof matched.exitCode !== "number") unknownExit = true;
    }
  }
  const passed = missing.length === 0 && failed.length === 0;
  const details = [];
  // "not executed:" 也是机器读的形状（scripts/reliability/scorecardEvidence.mjs）：
  // 认证层据此把"命令没跑"保留为真失败，不归到"退出码证据不可得"。
  if (missing.length > 0) details.push(`not executed: ${missing.join(", ")}`);
  if (failed.length > 0) details.push(`failed (exitCode!=0): ${failed.join(", ")}`);
  // 决定 0072：命令跑过、但这个 backend 给不出退出码（也不允许推断）——"没通过"
  // 的原因是证据拿不到，不是命令失败。把这句话和出口写给 Lead，并限定到退出码
  // 未知的那些命令（同一条规则里可能还有观察到非零退出的真失败）。措辞里不出现
  // "exitCode=<数字>"：认证脚本靠那个形状区分"观察到的非零退出"与"证据不可得"。
  if (unknownExit && !inferCommandExitCode) {
    details.push("where exitCode=undefined: the command ran, but no exit code was recorded for it and this backend's tool results are not accepted as exit-code evidence (reportsCommandExitCode is not true), so it cannot be confirmed here: verify the outcome with requireAcceptance, or set mode \"warn\"");
  }
  return {
    name: CHECK_NAME.COMMANDS_PASSED,
    passed,
    evidence: `${commands.length} command(s) recorded`,
    ...(passed ? {} : { detail: details.join("; ") }),
  };
}

/**
 * 检查 requireFiles：每个文件 file_written 证据（首选）或磁盘存在（fallback）即通过。
 * 方案A（2026-06-25）：codex 有时用 command_execution（shell）写文件，不 emit file_written
 * 事件。原逻辑无 file_written 直接判 missing（即使磁盘有文件）→ 误判 codex 任务失败。
 * 现改为：无 file_written 证据时，fallback 查磁盘——文件在 cwd 存在就算通过（任务真完成了）。
 */
async function checkFilesExist(requireFiles, fileEvents, cwd) {
  const missing = [];
  const notOnDisk = [];
  const onDiskOnly = []; // 方案A：无证据但磁盘存在的文件（记录来源，审计用）
  for (const required of requireFiles) {
    // 路径匹配要灵活：runtime 可能传绝对路径（claude Write 工具），
    // 而 requireFiles 里可能是相对路径。用尾部匹配兼容（同 command 的包含匹配逻辑）。
    const declared = fileEvents.find(
      (f) => typeof f.path === "string" && pathMatches(f.path, required),
    );
    if (!declared) {
      // 方案A fallback：无 file_written 证据时查磁盘。codex 用 command 写文件时证据缺失，
      // 但文件真实写了（磁盘存在）→ 算通过。文件既无证据又不在磁盘才判 missing。
      try {
        await stat(resolve(cwd, required));
        onDiskOnly.push(required); // 磁盘存在但无证据——通过，但记录审计
        continue;
      } catch {
        missing.push(required);
        continue;
      }
    }
    // 文件存在检查：优先用 file_written 事件里的真实路径（绝对或相对），
    // 再 fallback 到 cwd 拼接 required。
    const checkPath = isAbsolute(declared.path) ? declared.path : resolve(cwd, declared.path);
    try {
      await stat(checkPath);
    } catch {
      notOnDisk.push(required);
    }
  }
  const passed = missing.length === 0 && notOnDisk.length === 0;
  const details = [];
  if (missing.length > 0) details.push(`not written: ${missing.join(", ")}`);
  if (notOnDisk.length > 0) details.push(`written but missing on disk: ${notOnDisk.join(", ")}`);
  if (onDiskOnly.length > 0) details.push(`exists on disk, no file_written evidence: ${onDiskOnly.join(", ")}`);
  return {
    name: CHECK_NAME.FILES_EXIST,
    passed,
    evidence: `${fileEvents.length} file_written event(s) recorded`,
    ...(passed ? {} : { detail: details.join("; ") }),
  };
}

/**
 * 路径匹配：精确匹配 OR 尾部匹配（兼容绝对路径 vs 相对路径）。
 * 规范化分隔符后比较（Windows 下 file_written 可能是反斜杠）。
 */
function pathMatches(actual, required) {
  const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const a = norm(actual);
  const r = norm(required);
  if (a === r) return true;
  // 尾部匹配：required 是 actual 的后缀（如 required="out.js", actual="D:/proj/out.js"）
  return a.endsWith("/" + r);
}
