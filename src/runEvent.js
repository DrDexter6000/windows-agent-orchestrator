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
 * tool_result. Runtime activity (runtime_activity/thinking) and metrics are
 * TRANSPORT activity (the runtime initialized/streamed) but NOT usable effect.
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
 * agent 正在思考（TD-76 thinking 信号——方案 A：只记存在不存内容）。
 * 用途：让 worker 思考期间心跳持续（`lastActivityKind="在思考"`），消除"思考假死"→
 * provider_disconnect 误判。**不存 thinking 内容**（token/隐私成本；Lead 只需知道"在思考"
 * 不需知道"想什么"）。claude-code 实测 schema：content 数组里 {type:"thinking",thinking,signature}。
 */
export function thinkingEvent() {
  return { kind: "thinking" };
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
