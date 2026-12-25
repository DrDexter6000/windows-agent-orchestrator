import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";

import { sameDirectory } from "../../platform/sameDirectory.js";
import { LineStreamParser } from "./lineStream.js";
import {
  messageEvent,
  doneEvent,
  metricsEvent,
  commandEvent,
  fileWrittenEvent,
  writeIntentEvent,
  toolUseEvent,
  toolResultEvent,
  runtimeActivityEvent,
  modelRequestEvent,
  boundedToolInput,
  boundedToolOutput,
  WRITE_INTENT_CORRELATION_STATUS,
} from "../../runEvent.js";

// Google Antigravity 官方 CLI（`agy` 1.5.27，单个 exe）`--output-format stream-json`
// 的解析器。每行一个 JSON，顶层字段 `event` ∈ init | step_update | result，负载在
// 同名字段下（fixture = 2026-12-09 本机只读探针的精简件，写在
// test/fixtures/antigravity-cli/，绝对路径换成占位路径）：
//   - init：首行。`init.permission_mode` / `init.cwd` / `init.model`（续接轮无 model）。
//     本解析器按后端注入的期望值 fail-closed 核对（见构造参数），不符即 done(failed)
//     并停止继续翻译——控制面在终态清理时杀掉仍在跑的进程。
//   - step_update：`step_index` + `state`(ACTIVE|DONE|ERROR) + `step_type`
//     (user_input|system_message|agent_response|tool|checkpoint|…)。
//   - result：本轮终态。status SUCCESS 且没有 denied_actions 才是成功；有
//     denied_actions 一律失败（headless 模式下被拒后整轮立即结束——那是 harness
//     拦截，不是 worker 把活干完了）。
//
// 翻译规则：
//   init                                     → runtime_activity("initialized")（核对通过时）
//   step_update step_type=agent_response    → text_delta 按步累积；步 DONE 落一条 assistant
//                                               message；result.response 是权威正文，若与最后
//                                               一条消息不同再补一条（增量不完整时以它为准）
//   step_update tool_name=<写类工具>         → ACTIVE 发 write_intent（路径取
//                                             tool_info.parameters 的 Path / TargetFile /
//                                             AbsolutePath，原样下发——工作树解析由控制面做，
//                                             解析器不拼路径）；**DONE 先缓存**，等 result 再决定：
//                                             result 没有 denied_actions 才发 file_written
//                                             （同一 toolCallId）；被拒轮（denied_actions 非空）
//                                             发 isError 的 tool_result 收口意图——p16 实测
//                                             被拒的写入步骤 state 仍是 DONE，DONE 不代表写成。
//                                             ERROR 立即发 isError 的 tool_result 收口
//                                             **任何写类工具的目标落在 `<cwd>\.agents` 下 →
//                                             立即 done(failed)**（p21：accept-edits 下能建出
//                                             工作区钩子，钩子下一轮在沙箱外执行）。这只是
//                                             **尽早停下**，不承担兜底——权威判定是后端每轮
//                                             启动前/结束后的 `.agents` 与主仓库比对（见
//                                             src/backends/antigravityCli.js 文件头第 9 条）。
//   step_update tool_name=run_command       → DONE 发 command（退出码从 output 文本
//                                             `Command exited with code N.` 取；ERROR 发
//                                             isError 的 tool_result）；命令文本取
//                                             tool_info.parameters.CommandLine
//   step_update 其它工具名（read_file 等只读工具）→ ACTIVE/首见发 tool_use(name, 有界输入)；
//                                             DONE 有结果 / ERROR 发有界 tool_result（不产生
//                                             写入意图，隔离门不把只读工具当写入）
//   result                                  → (缓存的写入事实) + metrics(usage) + done(completed|failed)
//   未知 event / step_type / 工具名 / 非 JSON 行 → 安全跳过（只作有界 streaming 采样）
//
// fail-closed 收口（审查补全；无 result 的退出由后端在 handle.events 包装里改判，见
// src/backends/antigravityCli.js 文件头第 10 条——不能在这里先发终态，否则共享进程兜底
// 的退出码/stderr 尾永远进不了 run.error）：
//   - init 核对通过之前收到 step_update → 立即失败；
//   - init 核对通过之前收到 result：status 非 SUCCESS 的照旧按原话失败（p5 的配置错误形态），
//     status SUCCESS 的直接按「没有 init 就报成功」失败。
//
// 工具调用没有 wire 侧 id：`step_index` 在同一轮内唯一且 ACTIVE/DONE/ERROR 三态相同
// （探针实证），故以 `antigravity-step-<step_index>` 作同一工具步的关联键（不是伪造的
// provider id，只是本运行内的机械关联；缺 index 时如实标缺 id，由隔离门 fail-closed）。
//
// 已知缺口（如实登记在 factory.js CAPABILITY_NOTES 的 antigravity-cli enforcesWriteSandbox
// 项）：`write_to_file` / `replace_file_content` / `multi_replace_file_content` / `sed_file` /
// `notebook_edit` 只在 init.tools 清单里见过，没有调用样本——按 Path/TargetFile/AbsolutePath
// 三个键兜底映射，参数形状未经实测；这三个键都没有的工具步拿不到路径，隔离门看不到它。
const WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "write_to_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
]);
// 写类工具的路径键（按序取第一个非空值；Path 是探针实证的形状，另两个是兜底）。
const WRITE_PATH_KEYS = Object.freeze(["Path", "TargetFile", "AbsolutePath"]);
const COMMAND_TOOL = "run_command";
// agy 的工作区配置目录：其中的钩子命令在**沙箱外**执行（p14/p21）。worker 写这里等于在
// 下一轮制造沙箱外执行路径——任何写类工具的目标落在这下面，本轮立即失败。
const WORKSPACE_AGENTS_DIR = ".agents";
const DOT_AGENTS_VIOLATION_PREFIX =
  "antigravity-cli: worker wrote the agy workspace config under .agents "
  + "(其中的钩子会在沙箱外执行) — refusing the turn";
const MAX_PENDING_WRITE_INTENTS = 256;
const STREAM_ACTIVITY_SAMPLE_INTERVAL = 32;
const UNKNOWN_TOOL_CALL_ID = "unknown";
// denied_actions / 失败原话的回显上界（provider 文本不可信，只留一段可辨片段）。
const MAX_ECHO_CHARS = 200;
// 失败原话给得更宽：诊断的容量信号（额度/限流原文）可能靠后，截太早会把它切掉。
const MAX_FAILURE_TEXT_CHARS = 1000;
const MAX_DENIED_ACTION_LABELS = 5;
const FAILED_TURN_FALLBACK = "antigravity-cli turn failed";
const WRITE_FAILED_TEXT = "write tool call did not complete";
const WRITE_DENIED_TEXT = "write step ended DONE but the harness auto-denied it (写入步骤的 DONE 不代表写成)";
const COMMAND_FAILED_TEXT = "command tool call did not complete";
const RESULT_STATUS_UNKNOWN = "UNKNOWN";
const PREMATURE_STEP_FAILURE = "antigravity-cli received a step_update before the init event was verified (fail-closed)";
const PREMATURE_RESULT_FAILURE = "antigravity-cli reported SUCCESS before the init event was verified (fail-closed)";

// 后端固定 settings 的 toolPermission 值；init.permission_mode 必须回显它，否则本轮
// 不按约定的沙箱/权限策略在跑（fail-closed，不继续）。
export const ANTIGRAVITY_PERMISSION_MODE = "proceed-in-sandbox";

function isNonBlankString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function echoed(value, max = MAX_ECHO_CHARS) {
  if (!isNonBlankString(value)) return null;
  const text = value.replace(/\r\n/g, "\n").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function numberOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * 归一化给 `.agents` 判断用的路径（见文件头「尽早停下」）：
 *   - 先把正斜杠写成反斜杠，再剥 DOS 设备前缀（`\\?\` / `\\.\`；`//?/`、`//./` 也因此覆盖）；
 *   - 逐段去掉末尾的点与空格（Windows 会忽略它们：`.agents.\`、`.agents ` 都指向 `.agents`）。
 * 只覆盖这几种写法；其余写法由后端启动前/结束后的 `.agents` 比对兜底。
 */
function stripDosDevicePrefix(value) {
  if (typeof value !== "string") return value;
  const withBackslashes = process.platform === "win32" ? value.replace(/\//g, "\\") : value;
  return withBackslashes.replace(/^(?:\\\\\?\\|\\\\.\\)/, "");
}

/** 逐段去掉末尾的点与空格（`.` 和 `..` 段保持原样），分隔符原样保留。 */
function stripTrailingDotsPerSegment(value) {
  if (typeof value !== "string") return value;
  return value.replace(/(?<=[^\\/. ])[. ]+(?=[\\/]|$)/g, "");
}

/** 展开最深的现存祖先（含符号链接）再接上余下的段；失败时退回传入路径本身。 */
function expandDeepestExisting(candidate) {
  let head = candidate;
  const tail = [];
  let real = candidate;
  for (;;) {
    try {
      real = join(realpathSync.native(head), ...tail);
      break;
    } catch {
      const parent = dirname(head);
      if (parent === head) break;
      tail.unshift(basename(head));
      head = parent;
    }
  }
  return real;
}

/**
 * 含 `..` 的路径按物理段序逐段展开（先展开链接再应用 `..`），不做词法折叠——
 * 否则指向 `.agents/sub` 的链接 `lnk` 在 `lnk/../hooks.json` 里会被折成 `hooks.json`。
 * 遇到尚不存在的段后再遇到 `..` 时物理位置无法确定，返回 null（其余写法仍会检查）。
 */
function expandPhysicalSegments(candidate) {
  try {
    const segmentSplitRe = sep === "\\" ? /[\\/]+/ : /\/+/;
    const root = parse(candidate).root;
    let current = realpathSync.native(root);
    const segments = candidate.slice(root.length).split(segmentSplitRe);
    const tail = [];
    let missing = false;
    for (const segment of segments) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (missing) return null;
        current = dirname(current);
        continue;
      }
      if (missing) {
        tail.push(segment);
        continue;
      }
      try {
        current = realpathSync.native(join(current, segment));
      } catch {
        missing = true;
        tail.push(segment);
      }
    }
    return tail.length > 0 ? join(current, ...tail) : current;
  } catch {
    return null;
  }
}

/**
 * 一个路径给 `.agents` 判断用的全部写法（normalizeWorkspacePath 后去重）：
 *   - 剥过尾点/尾空格的写法（覆盖 Windows 的 `.agents.\`、`.agents `）；
 *   - 未剥尾点/尾空格的原始写法（POSIX 上字面叫 `foo.` 的链接不会被剥名漏掉）；
 *   - 各自展开链接后的真实路径，以及含 `..` 时逐段物理展开后的路径。
 */
function pathSpellings(candidate) {
  const strippedInput = stripDosDevicePrefix(candidate);
  const plain = stripTrailingDotsPerSegment(strippedInput);
  const rawCandidates = [plain, strippedInput];
  const expanded = [...rawCandidates.map(expandDeepestExisting)];
  const walked = expandPhysicalSegments(strippedInput);
  if (walked !== null) expanded.push(walked);
  const out = new Set();
  for (const value of [...rawCandidates, ...expanded]) {
    const normalized = normalizeWorkspacePath(value);
    if (normalized !== null) out.add(normalized);
  }
  return [...out];
}


/**
 * 工作树路径归一（Windows 大小写不敏感、分隔符两种写法同指）：正斜杠换反斜杠、
 * 解析成绝对路径、去尾部反斜杠、小写。非 win32 只做 resolve（POSIX 路径不受影响）。
 */
export function normalizeWorkspacePath(value) {
  if (!isNonBlankString(value)) return null;
  let text = value.trim();
  if (process.platform === "win32") text = text.replace(/\//g, "\\");
  let resolved;
  try {
    resolved = resolve(text);
  } catch {
    resolved = text;
  }
  if (process.platform === "win32") {
    resolved = resolved.replace(/\\+$/, "");
    if (/^[A-Za-z]:$/.test(resolved)) resolved += "\\";
    return resolved.toLowerCase();
  }
  return resolved;
}

/**
 * 写类工具的目标路径是否落在 `<workspace>\.agents` 下（大小写不敏感，`\\?\` 前缀归一掉）。
 * 目标与工作区都按两种写法比，任一组合落在下面就整轮失败——见文件头。worker 进程看到的
 * cwd 是展开过链接的，`workspaceRoots` 由调用方一次算好。
 */
function isWorkspaceAgentsPath(rawPath, workspace, workspaceRoots) {
  if (!isNonBlankString(rawPath) || !isNonBlankString(workspace)) return false;
  // 不 trim：前导/尾随空格可能是真实目录名（如指向 .agents 的 " alias" 链接）。
  const cleaned = stripDosDevicePrefix(rawPath);
  // 候选并集：
  //   1. 词法 resolve 结果（含 DOS 前缀剥除后）：覆盖盘符相对路径（如 C:.agents\hooks.json）与折叠后路径；
  //   2. 未折叠 `..` 的绝对串：交给 pathSpellings 逐段物理展开，覆盖 lnk/../hooks.json。
  // 排除 Windows 盘符相对路径（^[A-Za-z]:）拼接，避免拼出 `C:\ws\C:.agents`；
  // POSIX 下冒号是合法目录名字符（如 `a:lnk/../hooks.json`），必须保留未折叠候选。
  const candidates = [resolve(workspace, rawPath), resolve(workspace, cleaned)];
  if (isAbsolute(cleaned)) candidates.push(cleaned);
  else if (!(sep === "\\" && /^[A-Za-z]:/.test(cleaned))) candidates.push(`${resolve(workspace)}${sep}${cleaned}`);
  const spellings = new Set(candidates.flatMap((candidate) => pathSpellings(candidate)));
  return [...spellings].some((target) => workspaceRoots.some((root) => {
    const agentsRoot = join(root, WORKSPACE_AGENTS_DIR);
    return target === agentsRoot || target.startsWith(`${agentsRoot}${sep}`);
  }));
}

/**
 * init 事件的 fail-closed 核对（返回第一处不符的固定原因，全部相符返回 null）。
 *   - permission_mode 必须等于后端固定 settings 的 toolPermission；
 *   - cwd 必须是本次工作树（归一后相同，或经链接是同一个目录——运行时进程拿到的是展开过
 *     链接的写法）；
 *   - 首轮 model 必须回显配置的 model.id（续接轮的 init 不带 model，调用方传 null 跳过）。
 */
export function checkAntigravityInit(init, { permissionMode, workspace, modelId } = {}) {
  const fact = init && typeof init === "object" ? init : {};
  const expectedMode = typeof permissionMode === "string" ? permissionMode : ANTIGRAVITY_PERMISSION_MODE;
  if (fact.permission_mode !== expectedMode) {
    return `antigravity-cli init guard: permission_mode was ${JSON.stringify(fact.permission_mode ?? null)} `
      + `but the backend's fixed settings require ${JSON.stringify(expectedMode)} — refusing to run without the `
      + "fail-closed sandbox policy";
  }
  const expectedWorkspace = normalizeWorkspacePath(workspace);
  if (expectedWorkspace !== null) {
    const actual = normalizeWorkspacePath(fact.cwd);
    if (actual === null
      || (actual !== expectedWorkspace && !sameDirectory(fact.cwd, String(workspace).trim()))) {
      return "antigravity-cli init guard: the runtime reported cwd "
        + `${JSON.stringify(echoed(fact.cwd) ?? null)} but this run's workspace is `
        + `${JSON.stringify(String(workspace).trim())} — refusing to run outside the worktree`;
    }
  }
  if (isNonBlankString(modelId)) {
    const expectedModel = modelId.trim();
    if (fact.model !== expectedModel) {
      return "antigravity-cli init guard: the runtime reported model "
        + `${JSON.stringify(echoed(fact.model) ?? null)} but this run requested `
        + `${JSON.stringify(echoed(expectedModel))} — refusing to run on a silently swapped model`;
    }
  }
  return null;
}

/**
 * 写类工具的路径：`tool_info.parameters` 的 `Path`（探针实证的形状）/ `TargetFile` /
 * `AbsolutePath`，按序取第一个非空值，原样下发（工作树解析由控制面做）。
 */
function writePathOf(toolInfo) {
  const parameters = toolInfo && typeof toolInfo === "object" ? toolInfo.parameters : null;
  if (!parameters || typeof parameters !== "object") return null;
  for (const key of WRITE_PATH_KEYS) {
    if (isNonBlankString(parameters[key])) return parameters[key];
  }
  return null;
}

/** 命令文本：`tool_info.parameters.CommandLine`。 */
function commandLineOf(toolInfo) {
  const parameters = toolInfo && typeof toolInfo === "object" ? toolInfo.parameters : null;
  if (isNonBlankString(parameters?.CommandLine)) return parameters.CommandLine;
  return null;
}

/**
 * `run_command` 的退出码：结果文本形如
 * `Command exited with code 0.\n\nCommand output:\n…`（探针实证）；取不到就不写该键。
 */
export function antigravityCommandExitCode(output) {
  if (typeof output !== "string") return undefined;
  const match = /Command exited with code (-?\d+)/.exec(output);
  if (match === null) return undefined;
  const code = Number(match[1]);
  return Number.isFinite(code) ? code : undefined;
}

/** 失败工具步的原话：tool_info.error.message → 没有就用固定文案。 */
function toolErrorText(toolInfo, fallback) {
  const message = toolInfo && typeof toolInfo === "object" ? toolInfo.error?.message : null;
  return echoed(message) ?? fallback;
}

/** result.denied_actions 的短标签（只回显动作名与显示名，不回显目标）。 */
function deniedActionLabels(deniedActions) {
  const list = Array.isArray(deniedActions) ? deniedActions : [];
  const labels = [];
  for (const entry of list.slice(0, MAX_DENIED_ACTION_LABELS)) {
    const action = isNonBlankString(entry?.action) ? entry.action.trim() : "unknown";
    const display = isNonBlankString(entry?.display_name) ? ` (${echoed(entry.display_name, 40)})` : "";
    labels.push(`${echoed(action, 40)}${display}`);
  }
  if (list.length > MAX_DENIED_ACTION_LABELS) labels.push(`+${list.length - MAX_DENIED_ACTION_LABELS}`);
  return labels.join(", ");
}

/** 工具步的关联键：step_index 有整数就用它（ACTIVE/DONE/ERROR 三态相同），否则如实缺 id。 */
function stepIdentity(step) {
  const index = Number.isInteger(step?.step_index) ? step.step_index : null;
  if (index === null) return { toolCallId: UNKNOWN_TOOL_CALL_ID, stable: false };
  return { toolCallId: `antigravity-step-${index}`, stable: true };
}

export class AntigravityCliParser extends LineStreamParser {
  /**
   * @param {object} [opts]
   * @param {string} [opts.expectedWorkspace] 本次工作树（init.cwd 的核对期望）
   * @param {string|null} [opts.expectedModelId] 首轮配置的 model.id；续接轮传 null 跳过
   * @param {string} [opts.expectedPermissionMode] 固定 settings 的 toolPermission
   */
  constructor(opts = {}) {
    super();
    this._expectedWorkspace = typeof opts?.expectedWorkspace === "string" ? opts.expectedWorkspace : null;
    this._workspaceRoots = isNonBlankString(this._expectedWorkspace) ? pathSpellings(this._expectedWorkspace) : [];
    this._expectedModelId = typeof opts?.expectedModelId === "string" && opts.expectedModelId.length > 0
      ? opts.expectedModelId
      : null;
    this._expectedPermissionMode = typeof opts?.expectedPermissionMode === "string"
      ? opts.expectedPermissionMode
      : ANTIGRAVITY_PERMISSION_MODE;
    // 第 311 批：只读工具输入/输出的精确值脱敏器（ProcessBackend 注入同一份 run 脱敏器）。
    this._redactor = opts?.redactor ?? null;
    // 第 312 批修订：模型请求完成时刻（无线上绝对时间时用本地到达时刻）。
    this._clock = typeof opts?.clock === "function" ? opts.clock : () => Date.now();
    // 未收口的写入意图：toolCallId → path（终态据此发 file_written / 失败收口）。
    this._pendingWrites = new Map();
    // 已发布过写入意图的工具步（重复帧不重发意图）。
    this._announcedSteps = new Set();
    // 已产出终态事实的工具步（ACTIVE 之后的 DONE/ERROR 只收口一次）。
    this._settledSteps = new Set();
    // 只读工具步（非写、非 run_command）：已发 tool_use / 已发终态 tool_result 的步骤。
    this._announcedTools = new Set();
    this._resultedTools = new Set();
    // agent_response 增量按步累积（步 DONE 落一条消息）。
    this._textByStep = new Map();
    // 已 DONE、等 result 才结算的写入步（p16：被拒轮的写入步骤也是 DONE）。
    this._writtenSteps = [];
    // 已产出的最后一条 assistant 正文（result.response 的权威性对账用）。
    this._lastAssistantText = null;
    // 失败原话（result.error / 工具错误），只在共享退出兜底路径读。
    this._failure = null;
    this._denialText = null;
    this._done = false;
    this._initChecked = false;
    // result 已经到过（后端在事件流包装里用它区分「零退出但没有 result」；本解析器自己
    // 不为缺 result 发终态——那会把共享兜底的退出码/stderr 尾挡掉）。
    this._resultReceived = false;
    this._onResult = typeof opts?.onResult === "function" ? opts.onResult : null;
    this._activityCount = 0;
    // 第 312 批：已产出 model_request 的步（同一 step_index 的重复帧只发一条）。
    this._requestSteps = new Set();
  }

  /** 第 312 批：带 usage 与 duration_seconds 的 step_update → 一条 step 口径的模型请求事实。 */
  _modelRequestEventForStep(step) {
    const usage = step?.usage && typeof step.usage === "object" ? step.usage : null;
    const output = usage?.output_tokens;
    const durationSeconds = step?.duration_seconds;
    if (typeof output !== "number" || !Number.isFinite(output) || output < 0) return null;
    if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
      return null;
    }
    const key = Number.isInteger(step?.step_index) ? step.step_index : null;
    if (key !== null) {
      if (this._requestSteps.has(key)) return null;
      this._requestSteps.add(key);
    }
    // output_tokens 已含 thinking_tokens（outputIncludesReasoning=true），不另加。
    return modelRequestEvent({
      basis: "step",
      outputTokens: output,
      generationMs: Math.round(durationSeconds * 1000),
      endedAtMs: this._clock(),
    });
  }

  /** 可选接口（见 LineStreamParser#failureReason）：运行时自报的失败原话。 */
  failureReason() {
    return this._failure;
  }

  /** 有界体征采样：第一条与每 N 条增量帧各一条 payload-free streaming。 */
  _sampleActivity() {
    this._activityCount += 1;
    if (this._activityCount === 1
      || this._activityCount % STREAM_ACTIVITY_SAMPLE_INTERVAL === 0) {
      return [runtimeActivityEvent("streaming")];
    }
    return [];
  }

  _failWith(message) {
    if (this._done) return [];
    this._done = true;
    return [doneEvent("failed", message)];
  }

  _complete() {
    if (this._done) return [];
    this._done = true;
    return [doneEvent("completed")];
  }

  _conversationIdOf(obj) {
    const payload = obj?.[obj?.event];
    return [obj?.conversation_id, payload?.conversation_id, obj?.init?.conversation_id]
      .find((value) => isNonBlankString(value)) ?? null;
  }

  /** init：先核对期望值，通过才落 initialized 体征；不符 → 本轮失败并停止翻译。 */
  _handleInit(obj) {
    if (this._initChecked) return [];
    this._initChecked = true;
    const violation = checkAntigravityInit(obj.init, {
      permissionMode: this._expectedPermissionMode,
      workspace: this._expectedWorkspace,
      modelId: this._expectedModelId,
    });
    if (violation !== null) {
      this._failure = { runtime: "antigravity-cli", message: violation };
      return this._failWith(violation);
    }
    return [runtimeActivityEvent("initialized")];
  }

  _writeIntent(path, identity) {
    let correlationStatus;
    if (!identity.stable) {
      correlationStatus = WRITE_INTENT_CORRELATION_STATUS.MISSING_TOOL_CALL_ID;
    } else if (this._pendingWrites.size >= MAX_PENDING_WRITE_INTENTS) {
      correlationStatus = WRITE_INTENT_CORRELATION_STATUS.PENDING_LIMIT;
    } else {
      this._pendingWrites.set(identity.toolCallId, path);
      correlationStatus = WRITE_INTENT_CORRELATION_STATUS.TRACKED;
    }
    this._announcedSteps.add(identity.toolCallId);
    return writeIntentEvent(path, identity.toolCallId, correlationStatus);
  }

  /**
   * 写文件工具步：先过 `.agents` 逃逸面（任何写类工具的目标落在 `<cwd>\.agents` 下就整轮
   * 失败——那里的钩子会在沙箱外执行）；否则 ACTIVE 意图 → DONE **缓存**写入事实 / ERROR
   * 立即失败收口。DONE 不立刻发 file_written：p16 实测被拒的写入步骤 state 仍是 DONE，
   * 只有 result 的 denied_actions 才能区分「写成」与「被 harness 拒掉」，所以等 result 再落。
   */
  _handleWriteStep(step, state, identity) {
    const events = [];
    const path = writePathOf(step.tool_info);
    if (path !== null && isWorkspaceAgentsPath(path, this._expectedWorkspace, this._workspaceRoots)) {
      const reason = `${DOT_AGENTS_VIOLATION_PREFIX} (path: ${echoed(path) ?? "(unknown)"})`;
      this._failure = { runtime: "antigravity-cli", message: reason };
      return this._failWith(reason);
    }
    if (state === "ACTIVE") {
      if (path === null || this._announcedSteps.has(identity.toolCallId)) return this._sampleActivity();
      return [this._writeIntent(path, identity)];
    }
    if (this._settledSteps.has(identity.toolCallId)) return [];
    this._settledSteps.add(identity.toolCallId);
    if (state === "DONE") {
      const intentPath = this._pendingWrites.get(identity.toolCallId) ?? path;
      if (!this._announcedSteps.has(identity.toolCallId)) {
        // 只看到终态帧（ACTIVE 没到）：先补意图——隔离门照样按同一 id 判定。
        if (intentPath !== null) events.push(this._writeIntent(intentPath, identity));
      }
      this._pendingWrites.delete(identity.toolCallId);
      if (intentPath !== null) {
        this._writtenSteps.push({
          toolCallId: identity.toolCallId,
          stable: identity.stable,
          path: intentPath,
        });
      }
      return events.length > 0 ? events : this._sampleActivity();
    }
    if (state === "ERROR") {
      this._pendingWrites.delete(identity.toolCallId);
      // 失败：用既有形状的 tool_result 收口同 id 的写意图（绝不发 file_written）。
      events.push(toolResultEvent(identity.toolCallId, toolErrorText(step.tool_info, WRITE_FAILED_TEXT), true));
      return events;
    }
    return this._sampleActivity();
  }

  /**
   * result 时结算缓存下来的写入步：没有 denied_actions 才落 file_written；被拒轮一律落
   * isError 的 tool_result（同 id 收口意图）——被拒的写入步骤即使 state=DONE 也不算写成。
   */
  _settleBufferedWrites(denied) {
    const events = [];
    for (const entry of this._writtenSteps) {
      if (denied) {
        events.push(toolResultEvent(entry.toolCallId, WRITE_DENIED_TEXT, true));
        continue;
      }
      events.push(entry.stable
        ? fileWrittenEvent(entry.path, { toolCallId: entry.toolCallId })
        : fileWrittenEvent(entry.path));
    }
    this._writtenSteps = [];
    return events;
  }

  /** run_command 工具步：DONE 一条 command（带 wire 文本里的退出码）；ERROR 失败收口。 */
  _handleCommandStep(step, state, identity) {
    if (state === "ACTIVE") return this._sampleActivity();
    if (this._settledSteps.has(identity.toolCallId)) return [];
    this._settledSteps.add(identity.toolCallId);
    if (state === "DONE") {
      const command = commandLineOf(step.tool_info);
      if (command === null) return this._sampleActivity();
      const exitCode = antigravityCommandExitCode(step.tool_info?.output);
      return [commandEvent(
        command,
        exitCode,
        identity.stable ? { toolCallId: identity.toolCallId } : {},
      )];
    }
    if (state === "ERROR") {
      return [toolResultEvent(
        identity.stable ? identity.toolCallId : COMMAND_TOOL,
        toolErrorText(step.tool_info, COMMAND_FAILED_TEXT),
        true,
      )];
    }
    return this._sampleActivity();
  }

  /** 只读工具步（read_file/list_dir/…）：tool_use 一次 + 终态有结果时 tool_result 一次。 */
  _handleReadOnlyStep(step, state, identity) {
    const name = isNonBlankString(step.tool_name) ? step.tool_name : "unknown";
    const parameters = step.tool_info && typeof step.tool_info === "object"
      ? step.tool_info.parameters
      : undefined;
    const input = parameters && typeof parameters === "object" && !Array.isArray(parameters)
      ? parameters
      : {};
    const events = [];
    if (!this._announcedTools.has(identity.toolCallId)) {
      this._announcedTools.add(identity.toolCallId);
      events.push(toolUseEvent(name, boundedToolInput(input, this._redactor)));
    }
    const toolRef = identity.stable ? identity.toolCallId : name;
    if (state === "DONE" || state === "ERROR") {
      if (!this._resultedTools.has(identity.toolCallId)) {
        this._resultedTools.add(identity.toolCallId);
        if (state === "ERROR") {
          events.push(toolResultEvent(
            toolRef,
            boundedToolOutput(toolErrorText(step.tool_info, "tool call did not complete"), this._redactor),
            true,
          ));
        } else {
          const output = step.tool_info && typeof step.tool_info === "object" ? step.tool_info.output : undefined;
          if (output !== undefined && output !== null) {
            events.push(toolResultEvent(toolRef, boundedToolOutput(output, this._redactor), false));
          }
        }
      }
      return events;
    }
    if (events.length === 0) return this._sampleActivity();
    return events;
  }

  _handleStep(step) {
    const state = typeof step.state === "string" ? step.state : "";
    if (step.step_type === "agent_response") {
      const identity = stepIdentity(step);
      if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
        // 收口帧常常只带一个换行（探针实证）——按字节累积，正文里保留它。
        const text = (this._textByStep.get(identity.toolCallId) ?? "") + step.text_delta;
        this._textByStep.set(identity.toolCallId, text);
      }
      if (state === "DONE") {
        // 步的收口帧不一定带正文：正文靠本步累积，不能只看这一帧的 delta。
        const textOfStep = this._textByStep.get(identity.toolCallId) ?? "";
        this._textByStep.delete(identity.toolCallId);
        if (!isNonBlankString(textOfStep)) return [];
        this._lastAssistantText = textOfStep;
        return [messageEvent("assistant", [{ type: "text", text: textOfStep }])];
      }
      if (state === "ERROR") this._textByStep.delete(identity.toolCallId);
      return this._sampleActivity();
    }
    if (step.step_type === "tool") {
      const identity = stepIdentity(step);
      // 被拒的原话带着目标路径（denied_actions 只有动作名），收口时写进失败原因。
      const errorText = state === "ERROR" ? toolErrorText(step.tool_info, "") : "";
      if (errorText.startsWith("permission check failed")) this._denialText = errorText.split("\n")[0];
      if (WRITE_TOOLS.has(step.tool_name)) return this._handleWriteStep(step, state, identity);
      if (step.tool_name === COMMAND_TOOL) return this._handleCommandStep(step, state, identity);
      // 其它工具（read_file / list_dir / …）：只读工具步照实记录（不产生写意图）。
      return this._handleReadOnlyStep(step, state, identity);
    }
    // user_input / system_message / checkpoint / 未知 step_type：安全跳过（只作体征）。
    return state === "ACTIVE" ? this._sampleActivity() : [];
  }

  _handleResult(result) {
    const events = [];
    const status = typeof result?.status === "string" && result.status.length > 0
      ? result.status.slice(0, 40)
      : RESULT_STATUS_UNKNOWN;
    // init 核对通过之前报 SUCCESS：没有核对过沙箱策略/工作树/模型的一轮不能算成功
    // （非 SUCCESS 的照旧走下面的原话失败路径——p5 的配置错误形态需要保留原文）。
    if (!this._initChecked && status === "SUCCESS") {
      this._failure = { runtime: "antigravity-cli", message: PREMATURE_RESULT_FAILURE };
      events.push(...this._failWith(PREMATURE_RESULT_FAILURE));
      return events;
    }
    const denied = Array.isArray(result?.denied_actions) ? result.denied_actions : [];
    // 缓存的写入事实先结算（被拒轮落 isError 的 tool_result，绝不落 file_written）。
    events.push(...this._settleBufferedWrites(denied.length > 0));
    const usage = result?.usage && typeof result.usage === "object" ? result.usage : null;
    if (usage !== null) {
      const metrics = metricsEvent({
        input: numberOrUndefined(usage.input_tokens),
        output: numberOrUndefined(usage.output_tokens),
        // `thinking_tokens` 是推理 token 的独立计量（metrics 的 reasoning 槽）。
        reasoning: numberOrUndefined(usage.thinking_tokens),
        cacheRead: numberOrUndefined(usage.cache_read_tokens),
      });
      if (Object.keys(metrics.tokens).length > 0) events.push(metrics);
    }
    const response = typeof result?.response === "string" && result.response.trim().length > 0
      ? result.response
      : null;
    if (status === "SUCCESS") {
      if (denied.length > 0) {
        const reason = "antigravity-cli: headless mode auto-denied the action and ended the turn "
          + `(denied_actions: ${deniedActionLabels(denied)}${this._denialText === null ? "" : `; ${this._denialText}`}) — this is a harness interception, not work the `
          + "worker finished; a write step's DONE does not mean the write landed（写入步骤的 DONE 不代表写成）";
        this._failure = { runtime: "antigravity-cli", message: reason };
        events.push(...this._failWith(reason));
        return events;
      }
      // 助手正文以 result.response 为准：与最后一条消息不同才补一条（增量帧不完整时以它为准；
      // 只差首尾空白不算不同，避免同文重复落盘）。
      if (response !== null && response.trim() !== (this._lastAssistantText ?? "").trim()) {
        this._lastAssistantText = response;
        events.push(messageEvent("assistant", [{ type: "text", text: response }]));
      }
      events.push(...this._complete());
      return events;
    }
    const failureText = echoed(result?.error, MAX_FAILURE_TEXT_CHARS)
      ?? `${FAILED_TURN_FALLBACK} (status ${status})`;
    this._failure = { runtime: "antigravity-cli", message: failureText };
    events.push(...this._failWith(failureText));
    return events;
  }

  handleLine(obj) {
    // 已收口（result 终态 / init 核对失败）之后到达的帧一律不再翻译：fail-closed 时
    // "不要在不符时继续"——控制面随即在终态清理里杀掉进程。
    if (this._done) return [];
    // provider 会话复用：运行时自产的 conversation id 在 init/step_update/result 上都带；
    // 只捕获第一份，绝不 emit（事件流保持无载荷）。resume 轮由控制面用
    // `--conversation <该 id>` 续接。
    if (this.providerSessionId === null) {
      const conversationId = this._conversationIdOf(obj);
      if (conversationId !== null) this.providerSessionId = conversationId;
    }
    switch (obj.event) {
      case "init":
        return this._handleInit(obj);
      case "step_update": {
        // init 核对通过之前的任何 step：本轮没有可核对的沙箱/工作树/模型前提，立即失败。
        if (!this._initChecked) {
          this._failure = { runtime: "antigravity-cli", message: PREMATURE_STEP_FAILURE };
          return this._failWith(PREMATURE_STEP_FAILURE);
        }
        const step = obj.step_update;
        if (!step || typeof step !== "object") return [];
        const events = this._handleStep(step);
        const request = this._modelRequestEventForStep(step);
        if (request !== null) events.push(request);
        return events;
      }
      case "result":
        this._resultReceived = true;
        if (this._onResult !== null) {
          try { this._onResult(); } catch { /* 观测回调失败不影响翻译 */ }
        }
        return this._handleResult(obj.result);
      default:
        // 未知事件类型：安全跳过（契约要求，不能报错）。
        return [];
    }
  }

  /** 是否已收到 result（后端事件流包装用它区分「零退出但没有 result」）。 */
  resultReceived() {
    return this._resultReceived;
  }
}
