/**
 * RunEvent 类型定义与构造器（spec §2.2）。
 *
 * 所有 backend（HTTP 家族 / 进程式 claude-code / codex）的输出统一翻译成 RunEvent 序列。
 * 编排层（RunManager）只面对这个统一形状，永远不碰传输细节。
 *
 * 契约边界（M4 更新）：
 *   message + done + metrics 三类事件。
 *   metrics 是成本可观测的一部分（M4），从各 backend 已有的 usage 字段提取。
 *   证据链事件（command/file_written/tool_use/tool_result）spec §2.2 有定义，
 *   但实现延后到 M6 scorecard——证据审计是 scorecard 的职责，不是 backend 的。
 */

import { boundThinkingText, redactSecretShapes } from "./secretRedaction.js";

export const RUN_EVENT_KINDS = [
  "message",
  "done",
  "metrics",
  "command",
  "file_written",
  "write_intent",
  "tool_use",
  "tool_result",
  "thinking",
  "runtime_activity",
  // 第 165 批（TD-394）：后端确认收到一条在途纠偏（provider-neutral；由
  // claude-code 的 --replay-user-messages 回显映射而来，payload-free）。
  "correction_acknowledged",
  // 第 312 批：每次模型请求一条的计时/用量事实（只有数字；不是可用产出，
  // 也不是活性体征——只读给 Owner 看板汇总生成速度）。
  "model_request",
];

export const RUNTIME_ACTIVITY_STATUSES = Object.freeze([
  "initialized",
  "streaming",
  "provider_retry",
  // 决定 0068：收口门到点、控制面凭这项体征继续等时落的事实——worker 运行时的
  // 后代进程在干活 / 工作目录里有文件变化。
  "process_active",
  "files_changed",
  // 决定 0069：服务端证词（"这一轮还在跑"）让收口门续命时落的事实。
  "serve_active",
]);

const RUNTIME_ACTIVITY_STATUS_VALUES = new Set(RUNTIME_ACTIVITY_STATUSES);

// 控制面自己观察到的体征（本机进程、工作目录、服务端自述）——它们说明"还活着"，
// 但不是 worker / provider 流里出来的东西：不能当作 provider 曾在正常出流的证据。
export const OBSERVED_VITAL_SIGN_STATUSES = Object.freeze(["process_active", "files_changed", "serve_active"]);
export function isObservedVitalSign(ev) {
  return ev?.kind === "runtime_activity" && OBSERVED_VITAL_SIGN_STATUSES.includes(ev.status);
}

export const WRITE_INTENT_CORRELATION_STATUS = Object.freeze({
  TRACKED: "tracked",
  MISSING_TOOL_CALL_ID: "missing_tool_call_id",
  DUPLICATE_TOOL_CALL_ID: "duplicate_tool_call_id",
  PENDING_LIMIT: "pending_limit",
});

const WRITE_INTENT_CORRELATION_STATUS_VALUES = new Set(
  Object.values(WRITE_INTENT_CORRELATION_STATUS),
);

/** assistant/user/system 消息产出 */
export function messageEvent(role, parts) {
  return { kind: "message", role, parts };
}

/**
 * M12-21: closed-set done markers. A done event may carry ONE marker recording a
 * machine truth about the completion. "completed_empty" = the backend completed
 * (process exit 0 / parser done(completed)) but produced NO usable model effect
 * — transport success is NOT proof of a useful worker result, so this must never
 * read as ordinary success. Closed-set: only an exact member is ever attached,
 * and only on a completed done (a failed done never carries this marker). The
 * marker is a live in-stream signal; diagnoseFailure independently retrofits the
 * same truth from transcript evidence, so historical transcripts are covered too.
 */
export const DONE_MARKERS = Object.freeze(["completed_empty"]);
const DONE_MARKER_VALUES = new Set(DONE_MARKERS);

/** run 完成 / 失败。reason 决定 RunManager 怎么转状态。 */
export function doneEvent(reason, error, marker) {
  if (reason !== "completed" && reason !== "failed") {
    throw new Error(`doneEvent reason must be completed|failed, got: ${reason}`);
  }
  const event = { kind: "done", reason };
  if (error) event.error = error;
  if (marker !== undefined) {
    if (!DONE_MARKER_VALUES.has(marker)) {
      throw new Error(`doneEvent marker must be one of ${JSON.stringify(DONE_MARKERS)}, got: ${marker}`);
    }
    event.marker = marker;
  }
  return event;
}

/**
 * M12-21: does this RunEvent represent a USABLE model effect? Usable effect =
 * non-blank assistant text, a command, a file_written, a tool_use, or a
 * tool_result. Runtime activity (runtime_activity/thinking), metrics, and
 * model_request timing/usage telemetry are TRANSPORT activity (the runtime
 * initialized/streamed) but NOT usable effect.
 * ProcessBackend tracks this at the stream boundary to decide whether a
 * completion carries the completed_empty marker. Non-blank text (trim) matches
 * assessRunEvidence._hasNonEmptyTextPart, so the live marker decision and the
 * historical evidence retrofit cannot disagree on whitespace-only output.
 */
export function runEventIsUsableEffect(ev) {
  if (!ev || typeof ev !== "object") return false;
  switch (ev.kind) {
    case "message":
      return ev.role === "assistant"
        && Array.isArray(ev.parts)
        && ev.parts.some((p) => p && typeof p.text === "string" && p.text.trim().length > 0);
    case "command":
    case "file_written":
    case "tool_use":
    case "tool_result":
      return true;
    default:
      return false;
  }
}

/**
 * 第 312 批：每次模型请求的计时/用量口径闭集。
 * - decode：有首字时刻，generationMs = 首字到结束；firstTokenMs = 开始到首字。
 * - step：只有整步耗时（含首字等待）。
 * - turn：只有整轮耗时。
 */
export const MODEL_REQUEST_BASES = Object.freeze(["decode", "step", "turn"]);
const MODEL_REQUEST_BASIS_VALUES = new Set(MODEL_REQUEST_BASES);

/**
 * 第 312 批：只给 Owner 汇总看的遥测事件（不是产出/活性体征/Lead 面内容）。
 * 单一定义处：Lead 输出（tail/collect/status）、静默窗与 Owner 时间线等所有入口共用。
 */
export function isOwnerOnlyTelemetryEvent(ev) {
  return Boolean(ev && typeof ev === "object" && ev.kind === "model_request");
}

/**
 * 第 312 批：一次模型请求的计时/用量事实（provider-neutral）。
 * outputTokens 是已按后端 outputIncludesReasoning 声明折成"含思考"的生成量；
 * 事件只带非负有限数字（及可选 boolean excludesToolTime），不带文本、模型 id 或会话 id。
 * 数字缺失/非法 → null（调用方不发这条）；basis 不在闭集 → 抛错。endedAtMs 是本地/上游
 * 请求完成时刻（epoch ms；Owner 五分钟窗按它划，不按转录写入时间 ts）。
 * 第 325 批：turn 口径扣除工具执行并集时长后带 `excludesToolTime: true`，读侧据此
 * 区分新旧口径。
 */
export function modelRequestEvent({ basis, outputTokens, generationMs, firstTokenMs, endedAtMs, excludesToolTime } = {}) {
  if (!MODEL_REQUEST_BASIS_VALUES.has(basis)) {
    throw new Error("modelRequestEvent basis is invalid");
  }
  const okNumber = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (!okNumber(outputTokens) || !okNumber(generationMs)) return null;
  const event = { kind: "model_request", basis, outputTokens, generationMs };
  if (okNumber(firstTokenMs)) event.firstTokenMs = firstTokenMs;
  if (okNumber(endedAtMs)) event.endedAtMs = endedAtMs;
  if (excludesToolTime === true) event.excludesToolTime = true;
  return event;
}

/**
 * metrics 事件（M4）：token 用量 + 成本。
 * 从各 backend 的 usage 字段提取。字段缺失时省略（不强制所有 backend 都有）。
 */
export function metricsEvent({ input, output, reasoning, cacheRead, cacheWrite, costUsd } = {}) {
  const tokens = {};
  if (typeof input === "number") tokens.input = input;
  if (typeof output === "number") tokens.output = output;
  if (typeof reasoning === "number") tokens.reasoning = reasoning;
  if (typeof cacheRead === "number") tokens.cacheRead = cacheRead;
  if (typeof cacheWrite === "number") tokens.cacheWrite = cacheWrite;
  const event = { kind: "metrics", tokens };
  if (typeof costUsd === "number") event.costUsd = costUsd;
  return event;
}

// ===== 证据链事件（M6-1，TD-9）=====
// 这几类是 scorecard 证据链的来源（spec §2.2）。
// Backend 从 runtime 原始输出里提取这些结构化证据，落盘到 transcript，
// scorecard 读 transcript 核验——程序判定，不靠 LLM。

/**
 * agent 执行的 shell 命令（证据链用）。
 * @param {string} command 命令文本
 * @param {number} [exitCode] 退出码；运行中或未知时省略
 * @param {{toolCallId?: string}} [meta] runtime 工具调用 id，用于和 tool_result 关联
 */
export function commandEvent(command, exitCode, meta = {}) {
  const event = { kind: "command", command };
  if (typeof exitCode === "number") event.exitCode = exitCode;
  if (typeof meta.toolCallId === "string") event.toolCallId = meta.toolCallId;
  return event;
}

/**
 * agent 写入文件（证据链用）。
 * @param {string} path 文件路径
 * @param {{toolCallId?: string}} [meta] runtime 工具调用 id，用于确认对应 write_intent
 */
export function fileWrittenEvent(path, meta = {}) {
  const event = { kind: "file_written", path };
  if (typeof meta.toolCallId === "string") event.toolCallId = meta.toolCallId;
  return event;
}

/**
 * Agent intends to write a path. This is containment telemetry, not confirmed
 * write evidence; only a later matching successful tool result may produce
 * file_written.
 * @param {string} path target path
 * @param {string} toolCallId opaque runtime tool call id
 * @param {string} correlationStatus bounded correlation status
 */
export function writeIntentEvent(path, toolCallId, correlationStatus) {
  if (!WRITE_INTENT_CORRELATION_STATUS_VALUES.has(correlationStatus)) {
    throw new Error("writeIntentEvent correlationStatus is invalid");
  }
  return { kind: "write_intent", path, toolCallId, correlationStatus };
}

/**
 * agent 正在思考（TD-76 thinking 信号；第 311 批起可带有界正文）。
 * 用途：让 worker 思考期间心跳持续（`lastActivityKind="在思考"`），消除"思考假死"→
 * provider_disconnect 误判。思考仍不算可用产出；正文必须经 boundThinkingText
 * （精确值 → 形状脱敏 → 截断）后传入：{ text, truncated }。不带参数时与旧形状完全
 * 一致（{ kind: "thinking" }），旧转录与旧调用方不变。绝不存 thinking 块的 signature。
 */
export function thinkingEvent({ text, truncated } = {}, redactor = null) {
  const event = { kind: "thinking" };
  // 缺精确值脱敏器 → fail-closed：只回无正文心跳，不冒只做形状/截断的风险。
  if (!redactor || typeof redactor.redactString !== "function") return event;
  if (typeof text !== "string" || text.length === 0) return event;
  if (truncated === true) {
    // 调用方已截断：确保两层脱敏做过（幂等），不再二次截断。
    event.text = redactSecretShapes(redactor.redactString(text));
    event.truncated = true;
    return event;
  }
  const bounded = boundThinkingText(text, redactor);
  if (bounded !== null) {
    event.text = bounded.text;
    if (bounded.truncated) event.truncated = true;
  }
  return event;
}

/**
 * 第 165 批（TD-394）：后端确认收到一条在途纠偏。provider-neutral；只带 WAO 生成的
 * uuid（stdin 帧上的对账键），不回显纠偏正文。只有声明 `acknowledgesCorrections`
 * 的后端会产出它；RunManager 用它与"已送达未确认"集合对账。首条任务提示的回显也
 * 带 uuid，但集合里没有它，直接忽略。
 */
export function correctionAcknowledgedEvent(uuid) {
  if (typeof uuid !== "string" || uuid.length === 0) {
    throw new Error("correctionAcknowledgedEvent requires a non-empty uuid");
  }
  return { kind: "correction_acknowledged", uuid };
}

/**
 * Provider runtime activity projected into a payload-free closed set.
 * Raw retry errors, stream deltas, session ids, models, and timing payloads
 * never cross this boundary.
 */
export function runtimeActivityEvent(status) {
  if (!RUNTIME_ACTIVITY_STATUS_VALUES.has(status)) {
    throw new Error("runtime activity status is invalid");
  }
  return { kind: "runtime_activity", status };
}

/**
 * agent 调用工具（证据链用，未被 command/file_written 覆盖的通用工具）。
 * @param {string} tool 工具名
 * @param {unknown} input 工具输入
 */
export function toolUseEvent(tool, input) {
  return { kind: "tool_use", tool, input };
}

/**
 * 工具执行结果（证据链用）。isError 强制必填——证据判定靠它区分成败。
 * @param {string} tool 这次工具调用的 toolCallId（关联键，与 write_intent/file_written/command
 *   的 toolCallId 相同；拿不到 id 时才退回工具名）。RunManager 按它关闭失败调用的写意图。
 * @param {unknown} output 工具输出
 * @param {boolean} isError 是否出错
 */
export function toolResultEvent(tool, output, isError) {
  if (typeof isError !== "boolean") {
    throw new Error("toolResultEvent isError must be a boolean");
  }
  return { kind: "tool_result", tool, output, isError };
}

// ===== 第 311 批：只读工具步的输入/输出有界化（antigravity-cli / minimax-code 共用）=====
// 只读工具步照实记录为 tool_use / tool_result，但输入与输出不能把整份文件或整段脚本
// 搬进转录：字符串逐字段有界、嵌套层数与条目数封顶，保持对象形状不变。脱敏顺序与
// 思考一致：精确值（redactor）→ 形状 redactSecretShapes → 截断——脱敏必须在截断
// 之前，否则跨截断点的密钥会被切碎漏过。缺 redactor 时至少做形状脱敏，不悄悄裸截断。
export const TOOL_INPUT_TEXT_CAP = 2000;
export const TOOL_OUTPUT_TEXT_CAP = 4000;
export const TOOL_OUTPUT_TRUNCATION_SUFFIX = "…[truncated]";
// 缺精确值脱敏器时，超过上限的工具文本不保留任何内容，改成固定占位（与思考
// 缺 redactor 只发无正文心跳的口径一致）。
export const TOOL_TEXT_WITHHELD_PLACEHOLDER = "[withheld: no secret redactor]";
const TOOL_INPUT_MAX_DEPTH = 8;
const TOOL_INPUT_MAX_ENTRIES = 64;

function hasRedactor(redactor) {
  return Boolean(redactor && typeof redactor.redactString === "function");
}

function redactToolText(text, redactor) {
  const exact = hasRedactor(redactor) ? redactor.redactString(text) : text;
  return redactSecretShapes(exact);
}

function safeHeadSlice(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const cc = text.charCodeAt(end - 1);
  if (cc >= 0xd800 && cc <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function boundInputValue(value, depth, redactor) {
  if (typeof value === "string") {
    if (!hasRedactor(redactor)) {
      return value.length > TOOL_INPUT_TEXT_CAP
        ? TOOL_TEXT_WITHHELD_PLACEHOLDER
        : redactSecretShapes(value);
    }
    const safe = redactToolText(value, redactor);
    return safe.length <= TOOL_INPUT_TEXT_CAP
      ? safe
      : `${safeHeadSlice(safe, TOOL_INPUT_TEXT_CAP)}…[truncated]`;
  }
  if (value === null || typeof value !== "object") return value;
  if (depth >= TOOL_INPUT_MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    const capped = value.slice(0, TOOL_INPUT_MAX_ENTRIES)
      .map((item) => boundInputValue(item, depth + 1, redactor));
    if (value.length > TOOL_INPUT_MAX_ENTRIES) capped.push(`[+${value.length - TOOL_INPUT_MAX_ENTRIES} more]`);
    return capped;
  }
  const entries = Object.entries(value);
  const out = {};
  for (const [key, item] of entries.slice(0, TOOL_INPUT_MAX_ENTRIES)) {
    out[key] = boundInputValue(item, depth + 1, redactor);
  }
  if (entries.length > TOOL_INPUT_MAX_ENTRIES) out["…"] = `[+${entries.length - TOOL_INPUT_MAX_ENTRIES} more]`;
  return out;
}

/** 只读工具步的输入：每个字符串先精确值→形状脱敏，再截到 ≤2000 字符；结构有界。
 *  缺 redactor 时短文本做形状脱敏、超限文本返回固定占位（不保留内容）。 */
export function boundedToolInput(input, redactor = null) {
  return boundInputValue(input, 0, redactor);
}

function blockText(block) {
  if (!block || typeof block !== "object") return "";
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (block.type === "content" && block.content && typeof block.content === "object"
    && block.content.type === "text" && typeof block.content.text === "string") {
    return block.content.text;
  }
  return "";
}

// 对象输出在 JSON.stringify 之前先对每个字符串做精确值+形状脱敏：序列化会把
// 引号/反斜杠转义，转义后密钥字面再也匹配不上。
function redactJsonStrings(value, redactor, depth = 0) {
  if (typeof value === "string") return redactToolText(value, redactor);
  if (value === null || typeof value !== "object") return value;
  if (depth >= TOOL_INPUT_MAX_DEPTH) return "[truncated]";
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonStrings(item, redactor, depth + 1));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[redactToolText(key, redactor)] = redactJsonStrings(item, redactor, depth + 1);
  }
  return out;
}

function jsonOutputText(output, redactor) {
  try {
    return JSON.stringify(redactJsonStrings(output, redactor)) ?? "";
  } catch {
    return redactToolText(String(output), redactor);
  }
}

function rawToolOutputText(output, redactor) {
  if (typeof output === "string") return redactToolText(output, redactor);
  if (Array.isArray(output)) {
    const fromBlocks = output.map(blockText).filter((text) => text.length > 0).join("\n");
    return fromBlocks.length > 0 ? redactToolText(fromBlocks, redactor) : jsonOutputText(output, redactor);
  }
  if (output && typeof output === "object") {
    // minimax 的 tool_call.output 形状：{ content: [{type:"text",text}], details }；
    // 没有可展示文本时先把对象里每个字符串脱敏，再转有界 JSON。
    if (Array.isArray(output.content)) {
      const fromBlocks = output.content.map(blockText).filter((text) => text.length > 0).join("\n");
      if (fromBlocks.length > 0) return redactToolText(fromBlocks, redactor);
    }
    return jsonOutputText(output, redactor);
  }
  return output === null || output === undefined ? "" : redactToolText(String(output), redactor);
}

/** 只读工具结果的展示文本：提取文本块（字符串/文本块数组/minimax content 数组），
 *  否则对象内字符串逐个脱敏后再 JSON；先精确值→形状脱敏，再保留开头至多 4000 字符
 *  + 固定截断标记。缺 redactor 时短文本做形状脱敏、超限返回固定占位（不保留内容）。 */
export function boundedToolOutput(output, redactor = null) {
  const safe = rawToolOutputText(output, redactor);
  if (!hasRedactor(redactor) && safe.length > TOOL_OUTPUT_TEXT_CAP) {
    return TOOL_TEXT_WITHHELD_PLACEHOLDER;
  }
  if (safe.length <= TOOL_OUTPUT_TEXT_CAP) return safe;
  return `${safeHeadSlice(safe, TOOL_OUTPUT_TEXT_CAP)}${TOOL_OUTPUT_TRUNCATION_SUFFIX}`;
}
