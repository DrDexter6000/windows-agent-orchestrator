import { LineStreamParser } from "./lineStream.js";
import { boundThinkingText } from "../../secretRedaction.js";
import {
  messageEvent,
  doneEvent,
  metricsEvent,
  commandEvent,
  fileWrittenEvent,
  writeIntentEvent,
  toolUseEvent,
  toolResultEvent,
  thinkingEvent,
  runtimeActivityEvent,
  correctionAcknowledgedEvent,
  modelRequestEvent,
  WRITE_INTENT_CORRELATION_STATUS,
} from "../../runEvent.js";

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit"]);
const MAX_PENDING_WRITE_INTENTS = 256;
const UNKNOWN_TOOL_CALL_ID = "unknown";
const STREAM_ACTIVITY_SAMPLE_INTERVAL = 64;

// 决定 0114：续修目标会话在 provider 侧不存在（真实样本：result 事件的 errors
// 里有 "No conversation found with session ID: <uuid>"，subtype=error_during_
// execution，0 token）。错误文本必须是固定句——provider 原文含 opaque uuid，
// 绝不能进转录或 MCP 输出。诊断按这个固定前缀把它归成具名原因（见 diagnosis.js）。
export const PROVIDER_SESSION_NOT_FOUND_ERROR =
  "provider session not found: the provider has no record of the resumed conversation";
const NO_CONVERSATION_FOUND_MARKER = "No conversation found with session ID";

// 只有出错帧才允许进入"会话不存在"收口：success 的正文/errors 无论写了什么，
// 都照常按成功路径处理（会审 opus 反例：success result 正文提到这句原文时被
// 误判成失败）。出错帧判定沿用 CLI 自己的字段。
function isErrorResultFrame(obj) {
  return obj?.is_error === true
    || (typeof obj?.subtype === "string" && obj.subtype.startsWith("error"));
}

// [metrics tokens 轴, result.usage 字段, result.modelUsage[模型] 字段]
const RESULT_COUNTS = [
  ["input", "input_tokens", "inputTokens"],
  ["output", "output_tokens", "outputTokens"],
  ["cacheRead", "cache_read_input_tokens", "cacheReadInputTokens"],
  ["cacheWrite", "cache_creation_input_tokens", "cacheCreationInputTokens"],
];

const NON_OUTPUT_USAGE_KEYS = [
  "input_tokens", "inputTokens", "cache_read_input_tokens", "cacheReadInputTokens",
  "cache_creation_input_tokens", "cacheCreationInputTokens", "reasoning_tokens", "reasoningTokens",
  "total_tokens", "totalTokens", "contextWindow", "costUSD",
];

/** 从 usage / modelUsage / model_usage_since_last_result 形状里取 output 计数（求和或直取）。 */
function outputTokensFromUsage(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (!value || typeof value !== "object") return null;
  for (const key of ["output_tokens", "outputTokens"]) {
    const direct = value[key];
    if (typeof direct === "number" && Number.isFinite(direct) && direct >= 0) return direct;
  }
  if (value.usage !== undefined) {
    const nested = outputTokensFromUsage(value.usage);
    if (nested !== null) return nested;
  }
  // 单条 usage 记录但缺 output：返回 null，不能把 input/cache 数字当成 output。
  if (NON_OUTPUT_USAGE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(value, key))) return null;
  let total = 0;
  let any = false;
  for (const entry of Array.isArray(value) ? value : Object.values(value)) {
    if (!entry || typeof entry !== "object") continue;
    const count = outputTokensFromUsage(entry);
    if (count !== null) {
      total += count;
      any = true;
    }
  }
  return any ? total : null;
}

function addCounts(totals, source, column) {
  for (const row of RESULT_COUNTS) {
    const value = source?.[row[column]];
    if (typeof value === "number" && Number.isFinite(value)) totals[row[0]] = (totals[row[0]] ?? 0) + value;
  }
}

function resultReportsMissingProviderSession(obj) {
  if (!isErrorResultFrame(obj)) return false;
  const texts = [];
  if (Array.isArray(obj.errors)) {
    for (const error of obj.errors) {
      if (typeof error === "string") texts.push(error);
      else if (typeof error?.message === "string") texts.push(error.message);
    }
  }
  // 出错帧的 result.result 也可能是同一句（不同 CLI 版本把原话放这里）；同样按
  // 固定句收口，避免任何路径把 uuid 带进转录。
  if (typeof obj.result === "string") texts.push(obj.result);
  return texts.some((text) => text.includes(NO_CONVERSATION_FOUND_MARKER));
}

/**
 * Claude Code stream-json 解析器（M2-3，M4 加 token 提取，M6-3 加证据链）。
 *
 * 翻译规则：
 *   type:"assistant" + content 含 text 块     → messageEvent("assistant", text块们)
 *   type:"assistant" + content 含 tool_use 块 → 证据事件（见 extractToolUse）
 *   type:"user" + content 含 tool_result 块   → toolResultEvent（证据链用）
 *   type:"user" + isReplay:true + uuid      → correctionAcknowledgedEvent(uuid)（第 165 批：
 *                                              --replay-user-messages 的接收回显；只认带
 *                                              WAO uuid 的回显，无关回显丢弃）
 *   type:"result" + success                   → metricsEvent(usage) + doneEvent("completed");
 *                                              if non-blank result.result carries the final
 *                                              answer and no identical assistant text was
 *                                              streamed, emit one assistant message first
 *                                              (M12-21 completed-empty recovery)
 *   type:"result" + success + 后台任务未做完    → metricsEvent(usage)（+ 同上补发规则），
 *                                              但不发 doneEvent("completed")——见下方
 *                                              `system/background_tasks_changed`
 *   type:"result" + success + num_turns 为数字 0 → 只发 metricsEvent(usage)。这不是
 *                                              回合结束：续接时 CLI 先为上一会话被打断
 *                                              的后台任务补发通知、再发一个没有任何模型
 *                                              回合的 success result，之后才处理新提示词
 *                                              （b197；见 handleLine 内注释）。
 *                                              num_turns 缺失或非数字时行为不变；
 *                                              出错帧照旧收口。
 *   type:"result" + 出错帧（is_error 或 subtype 以 error 开头）的 errors/result
 *                                              含 No conversation found with session ID
 *                                             → metricsEvent(usage) + doneEvent("failed",
 *                                              PROVIDER_SESSION_NOT_FOUND_ERROR)——固定句，
 *                                              不回显 provider 原文里的 opaque uuid（0114）
 *   type:"result" + error                     → metricsEvent(usage) + doneEvent("failed")
 *   result 帧的用量                           → 见 _resultMetrics
 *   system init/api_retry                     → payload-free runtime activity
 *   system/background_tasks_changed            → 记住"还有没有后台任务"（零载荷，只留布尔）；
 *                                              不发事件
 *   stream_event                              → sampled payload-free activity
 *   其它 system/rate_limit                    → 忽略
 *
 * assistant 消息可能同时含 text + tool_use：message 和证据事件都 emit。
 * 顺序：先 message（text），后证据（tool_use），与 content 块顺序无关——
 * 因为 text 是产出，tool_use 是动作，text 在前更符合"先说再做"的阅读直觉。
 */
export class ClaudeStreamParser extends LineStreamParser {
  /**
   * @param {{expectedSessionId?: string, isResumeTurn?: boolean}} [opts] expectedSessionId：
   *   会审谱系续接派发给 CLI 的那个 UUID。init 帧报的 session_id **等于它**时才记为
   *   provider 会话 id（核对 UUID，让转录里有"后端确认接回同一会话"的事实）；不等或没给
   *   = 不捕获，原始 session_id 绝不落盘。isResumeTurn：本进程以 --resume 起（见 _resultMetrics）。
   */
  constructor({ expectedSessionId, isResumeTurn, redactor, clock } = {}) {
    super();
    this._expectedSessionId = typeof expectedSessionId === "string" && expectedSessionId.length > 0
      ? expectedSessionId : null;
    this._isResumeTurn = isResumeTurn === true;
    // 第 311 批：思考正文的精确值脱敏器（ProcessBackend 注入同一份 run 脱敏器）。
    this._redactor = redactor ?? null;
    // 第 312 批修订：每轮只从 result 帧取上游自己的计时；clock 只用来记请求完成时刻 endedAtMs。
    this._clock = typeof clock === "function" ? clock : () => Date.now();
    this._usageTotals = {};
    // TD-12：claude-code stream-json 偶发重发同一 message.id 的 assistant 行。
    // 按 id 去重，避免 transcript 重复 message + scorecard 计数偏高。
    // 每个 run 独立 parser 实例（见 ProcessBackend），故 Set 生命周期 = 单 run。
    this._seenMessageIds = new Set();
    // M12-4B: runtime-specific write confirmation correlation. Map insertion
    // order plus a fixed cap makes memory use bounded and deterministic.
    this._pendingWrites = new Map();
    this._streamActivityCount = 0;
    // b194（后台任务未做完时不得判完成）：claude-code 的 `-p --input-format
    // stream-json --replay-user-messages`（WAO 的每个 claude-code 运行都这样起，
    // stdin 一直开着好在途纠偏）在**每一轮**结束时都发一个 result 帧，哪怕它自己
    // 的后台子代理/后台任务还在跑；后台任务做完后 CLI 自己开新一轮、再发新的
    // result。因此"第一个 success 的 result = 运行完成"是错的：worker 只说了句
    // "已启动"，交付就被打包，子代理的改动没进去（b194 实测：65 个测试红）。
    // CLI 在 `system/background_tasks_changed` 里报**当前**仍在跑的后台任务全集
    // （前台子代理与前台 Bash 不出现），`tasks: []` = 全做完了。
    // 只记这个布尔：task_id/描述是 worker 文本，不进解析器边界，也不落转录。
    // 从未收到这种帧的运行（stdin 关闭的普通 -p 模式 CLI 自己会等后台任务）保持
    // 原样：pending 恒 false，第一个 success result 照旧收口。
    this._backgroundTasksPending = false;
    // M12-21: completed-empty truth — result.result fallback dedupe. A provider
    // runtime may deliver the worker's final answer ONLY in the terminal
    // `result.result` field (no streamed assistant text). To recover it without
    // duplicating an already-streamed identical answer, record the joined text
    // of every emitted assistant message and skip a result fallback whose text
    // is identical. Bounded: one entry per assistant message in this run.
    this._emittedAssistantTexts = new Set();
    // 第一个请求的用量：第一条主会话 assistant 消息的 message.usage（每个
    // assistant 消息对应一次模型请求；input/cache_read 是分开的计数，input 不含
    // 缓存）。只看第一条主会话行，后面的请求不覆盖；子代理帧（parent_tool_use_id
    // 非空）不是主会话请求，不算也不占"第一条"。
    this._firstRequest = null;
    this._firstRequestSeen = false;
  }

  /**
   * 第 312 批修订：每轮一条 step 口径的 model_request，只用上游 result 帧自己的计时。
   * outputTokens 取本轮输出（续接轮有 model_usage_since_last_result 就用它；否则
   * result.usage.output_tokens）——Claude 的 output 已含思考，不另加 reasoning。
   * generationMs = duration_api_ms（API 时间，含首字等待、不含工具）；firstTokenMs =
   * ttft_ms（有才给）；endedAtMs = 本帧到达的本地时刻（只作请求完成时刻）。
   */
  _resultModelRequest(obj) {
    const since = obj?.model_usage_since_last_result
      ?? obj?.modelUsageSinceLastResult
      ?? obj?.usage?.model_usage_since_last_result;
    const output = outputTokensFromUsage(since)
      ?? outputTokensFromUsage(obj?.usage);
    const durationMs = obj?.duration_api_ms;
    if (output === null || typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) {
      return null;
    }
    const ttftMs = obj?.ttft_ms;
    return modelRequestEvent({
      basis: "step",
      outputTokens: output,
      generationMs: durationMs,
      ...(typeof ttftMs === "number" && Number.isFinite(ttftMs) && ttftMs >= 0 ? { firstTokenMs: ttftMs } : {}),
      endedAtMs: this._clock(),
    });
  }

  // 一个 result 帧 → 截至此帧的本运行用量（读侧取最后一条）。CLI 2.1.337 实测：
  // usage 只算本帧主会话；modelUsage 与 total_cost_usd 含子代理、跨帧累计，但
  // --resume 后是否接着上一轮往上加，要看上一轮进程有没有来得及写 cost-state，
  // 所以续接轮两个都不用：只累加 usage，不给花费。
  _resultMetrics(obj) {
    addCounts(this._usageTotals, obj.usage, 1);
    if (this._isResumeTurn) return metricsEvent(this._usageTotals);
    const withSubagents = {};
    for (const entry of Object.values(obj.modelUsage ?? {})) addCounts(withSubagents, entry, 2);
    const tokens = Object.keys(withSubagents).length > 0 ? withSubagents : this._usageTotals;
    return metricsEvent({ ...tokens, costUsd: obj.total_cost_usd });
  }

  /**
   * 可选接口（ProcessBackend 的非零退出兜底路径调用）：CLI 没发 result 帧、只把
   * "No conversation found with session ID: <uuid>" 写进 stderr 后非零退出时，
   * run.error 必须用同一固定句收口——stderr 尾部里的 uuid 绝不进转录。
   * 返回 null 时退出文案与既有逻辑逐字相同。
   */
  exitFailureText({ stderr = "", stdout = "" } = {}) {
    for (const text of [stderr, stdout]) {
      if (typeof text === "string" && text.includes(NO_CONVERSATION_FOUND_MARKER)) {
        return PROVIDER_SESSION_NOT_FOUND_ERROR;
      }
    }
    return null;
  }

  handleLine(obj) {
    if (obj.type === "system") {
      if (obj.subtype === "init") {
        if (this._expectedSessionId !== null && obj.session_id === this._expectedSessionId) {
          this.providerSessionId = this._expectedSessionId;
        }
        return [runtimeActivityEvent("initialized")];
      }
      if (obj.subtype === "api_retry") return [runtimeActivityEvent("provider_retry")];
      // b194：记住最近一次后台任务全集是不是空的（见构造函数注释）。只认数组 →
      // 畸形帧不改变已知状态：扣住完成是可恢复的（进程退出兜底会收口），把真实的
      // pending 集合当空放过去则会重演 b194 的提前打包。
      if (obj.subtype === "background_tasks_changed") {
        if (Array.isArray(obj.tasks)) this._backgroundTasksPending = obj.tasks.length > 0;
        return [];
      }
      return [];
    }
    if (obj.type === "stream_event") {
      const events = [];
      this._streamActivityCount += 1;
      if (this._streamActivityCount === 1
        || this._streamActivityCount % STREAM_ACTIVITY_SAMPLE_INTERVAL === 0) {
        events.push(runtimeActivityEvent("streaming"));
      }
      return events;
    }
    if (obj.type === "assistant") {
      const content = obj.message?.content;
      if (!Array.isArray(content)) return [];
      // 首个请求用量（见构造函数注释）。usage 在 message.usage；只记上游报出
      // 的 input_tokens 与 cache_read_input_tokens。子代理帧不算、也不占"第一条"。
      if (!this._firstRequestSeen && !obj.parent_tool_use_id) {
        this._firstRequestSeen = true;
        const usage = obj.message?.usage;
        if (usage && typeof usage === "object") {
          const firstRequest = {};
          if (typeof usage.input_tokens === "number" && Number.isFinite(usage.input_tokens)) {
            firstRequest.input = usage.input_tokens;
          }
          if (typeof usage.cache_read_input_tokens === "number"
            && Number.isFinite(usage.cache_read_input_tokens)) {
            firstRequest.cacheRead = usage.cache_read_input_tokens;
          }
          if (Object.keys(firstRequest).length > 0) this._firstRequest = firstRequest;
        }
      }
      // TD-12 去重（回归修复 2026-06-24）：原实现按 message.id 去重，但 claude-code 对
      // 同一 message 的 thinking 块和 text 块分两条 stream-json 行发出，共享同一 message.id。
      // 仅按 id 去重会误杀 text 行（content 不同但 id 相同）→ assistant text 全丢。
      // 现按 (id + content 签名) 去重：只有字面完全相同的重发行才跳过。
      const msgId = obj.message?.id;
      if (msgId) {
        const sig = msgId + "|" + JSON.stringify(content);
        if (this._seenMessageIds.has(sig)) return [];
        this._seenMessageIds.add(sig);
      }
      const events = [];
      const textParts = content
        .filter((c) => c.type === "text" && c.text)
        .map((c) => ({ type: "text", text: c.text }));
      // 子代理的报告不是 worker 的发言：不落，免得被当成运行的回答。
      if (textParts.length > 0 && !obj.parent_tool_use_id) {
        events.push(messageEvent("assistant", textParts));
        // M12-21: record the streamed answer so a terminal result.result that
        // merely repeats it is not emitted again (exact-text dedupe).
        this._emittedAssistantTexts.add(textParts.map((p) => p.text).join(""));
      }
      for (const block of content) {
        if (block.type === "tool_use") {
          const ev = extractToolUse(block, this._pendingWrites);
          if (ev) events.push(ev);
        }
        // TD-76 thinking 心跳；第 311 批起带有界正文（精确值 → 形状脱敏 → 截断）。
        // claude-code 实测（GLM-5.2 网关）：thinking 和 text 分两条 assistant 行（共享
        // message.id），thinking 行 content 只有 [{type:"thinking",thinking,signature}]。
        // block.thinking → 正文；block.signature 绝不跨解析器边界。
        if (block.type === "thinking") {
          const bounded = boundThinkingText(block.thinking, this._redactor);
          events.push(thinkingEvent(bounded ?? {}, this._redactor));
        }
      }
      return events;
    }
    if (obj.type === "user") {
      const content = obj.message?.content;
      // 第 165 批（TD-394）：`--replay-user-messages` 把每条从 stdin 收下的 user
      // 消息回显一次（isReplay:true，内容是原文），并原样带回 stdin 帧上的 uuid。
      // 只交带 uuid 的回显——后台任务完成通知等无关回显没有 WAO uuid，直接忽略，
      // 不参与纠偏确认计数。首条任务提示的回显也带 uuid，但 Run 只按"已送达未确认"
      // 集合对账，不认识就忽略。
      if (obj.isReplay === true && typeof obj.uuid === "string" && obj.uuid.length > 0) {
        return [correctionAcknowledgedEvent(obj.uuid)];
      }
      if (obj.isReplay === true) return [];
      if (!Array.isArray(content)) return [];
      const events = [];
      for (const block of content) {
        if (block.type === "tool_result") {
          const toolCallId = normalizeToolCallId(block.tool_use_id);
          const pendingPath = this._pendingWrites.get(toolCallId);
          const hasPendingWrite = pendingPath !== undefined;
          const isError = Boolean(block.is_error);
          if (hasPendingWrite) {
            // First matching result wins, including malformed results. Removing
            // before confirmation makes duplicate results idempotent.
            this._pendingWrites.delete(toolCallId);
          }
          events.push(toolResultEvent(toolCallId, block.content, isError));
          if (hasPendingWrite && !isError) {
            events.push(fileWrittenEvent(pendingPath, { toolCallId }));
          }
        }
      }
      return events;
    }
    if (obj.type === "result") {
      const events = [];
      // 提取 token usage（M4）
      if (obj.usage) {
        const metrics = this._resultMetrics(obj);
        if (this._firstRequest) metrics.firstRequest = this._firstRequest;
        events.push(metrics);
      }
      // 第 312 批修订：每轮一条 step 口径 model_request，只用 result 帧上游计时/本轮输出。
      if (obj.num_turns !== 0 || isErrorResultFrame(obj)) {
        const request = this._resultModelRequest(obj);
        if (request !== null) events.push(request);
      }
      // 决定 0114：续修目标会话不存在——只在出错帧（is_error 或 subtype 以 error
      // 开头）且带这句原文时用固定句收口（provider 原话里的 opaque uuid 绝不进
      // 转录）；success 帧无论正文写了什么都照常成功。
      if (resultReportsMissingProviderSession(obj)) {
        events.push(doneEvent("failed", PROVIDER_SESSION_NOT_FOUND_ERROR));
        return events;
      }
      if (obj.is_error || obj.subtype === "error") {
        events.push(doneEvent("failed", obj.result ?? obj.subtype ?? "claude error"));
      } else {
        // b197（2026-12-02）：`num_turns: 0` 的 success result 不是一个模型回合，不能当
        // 回合结束收口。实测（claude-code 2.1.330，`claude --resume <会话>` +
        // `-p --input-format stream-json --replay-user-messages`）：续接时 CLI 先为父
        // 会话里被打断的后台任务补发 `system/task_notification`，再发一个
        // `result/success`——result 为空串、input/output 0 token、`num_turns: 0`、
        // `is_error: false`——然后才处理 stdin 上的新提示词。把它读成完成，运行 3 秒
        // 就以 completed_empty 收口：0 token、worker 根本没干活，交付却照常打包出
        // 一棵与父交付相同的树、再跑一遍验证（b197 实测）。
        // 只扣"数字 0"：num_turns 缺失或非数字（旧 CLI / 其它 provider 形状）保持原行为。
        // 出错帧不受影响：is_error 的帧已在上面收口；subtype 以 error 开头的帧
        //（is_error 缺省/为 false 的旧形状，见 0114 的 isErrorResultFrame）照原路走，
        // 即使带 num_turns: 0 也不被这条规则改写。metrics 照发（全 0，无害）。
        // M12-21 的 result.result 补发也一并跳过：零回合的正文不是模型回答（实际是空串）。
        // 若进程只发了这种空回合就退出，共享退出兜底（exit 0 → completed /
        // completed_empty）照旧收口——解析器不伪造完成，见 ProcessBackend。
        if (obj.num_turns === 0 && !isErrorResultFrame(obj)) return events;
        // M12-21: completed-empty truth — recover a final answer that the
        // provider delivered ONLY in the terminal result.result field (no
        // streamed assistant text). Without this recovery the answer is lost
        // and the run looks empty, letting a Lead mistake real output for a
        // completed-empty worker. Emit exactly one assistant message before
        // done, and only when the text is non-blank and not identical to text
        // already streamed (exact dedupe). Normal metrics/done are preserved.
        const resultText = typeof obj.result === "string" ? obj.result : "";
        if (resultText.trim() && !this._emittedAssistantTexts.has(resultText)) {
          events.push(messageEvent("assistant", [{ type: "text", text: resultText }]));
          this._emittedAssistantTexts.add(resultText);
        }
        // b194：这个 success 只证明"这一轮结束"，不证明运行结束。CLI 仍报着后台
        // 任务时扣住完成——它做完后台工作会自己开新一轮、再发 result，那次的
        // tasks 已空（或进程退出由共享退出兜底收口）。metrics 与上面的 M12-21
        // 补发规则照旧。
        if (!this._backgroundTasksPending) events.push(doneEvent("completed"));
      }
      return events;
    }
    return [];
  }
}

/**
 * 从 claude 的 tool_use 块提取证据事件（M6-3）。
 * - Bash/PowerShell/Cmd → commandEvent（含 command 文本）
 *   （Windows 上 claude-code 暴露 PowerShell/Cmd 而非 Bash，input.command 字段相同。
 *    2026-06-24 实测：原只认 Bash → PowerShell 命令掉到通用 toolUse → commandsPassed 永远
 *    认证失败 → 误判 DeepSeek/GLM 不会跑命令。现三类命令工具都识别。）
 * - Write/Edit/MultiEdit → writeIntentEvent（含 path + opaque toolCallId）
 * - 其它 → toolUseEvent（通用）
 * 字段缺失时返回 null（静默忽略，不崩）。
 */
const COMMAND_TOOLS = new Set(["Bash", "PowerShell", "Cmd"]);

function extractToolUse(block, pendingWrites) {
  const name = block.name;
  const input = block.input ?? {};
  if (COMMAND_TOOLS.has(name)) {
    if (typeof input.command === "string") {
      return commandEvent(input.command, undefined, { toolCallId: block.id });
    }
    return null;
  }
  if (WRITE_TOOLS.has(name)) {
    if (typeof input.file_path === "string") {
      const toolCallId = normalizeToolCallId(block.id);
      let correlationStatus;
      if (toolCallId === UNKNOWN_TOOL_CALL_ID) {
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.MISSING_TOOL_CALL_ID;
      } else if (pendingWrites.has(toolCallId)) {
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.DUPLICATE_TOOL_CALL_ID;
      } else if (pendingWrites.size >= MAX_PENDING_WRITE_INTENTS) {
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.PENDING_LIMIT;
      } else {
        pendingWrites.set(toolCallId, input.file_path);
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.TRACKED;
      }
      return writeIntentEvent(input.file_path, toolCallId, correlationStatus);
    }
    return null;
  }
  return toolUseEvent(name ?? "unknown", input);
}

function normalizeToolCallId(value) {
  return typeof value === "string"
    && value.length > 0
    && value !== UNKNOWN_TOOL_CALL_ID
    ? value
    : UNKNOWN_TOOL_CALL_ID;
}
