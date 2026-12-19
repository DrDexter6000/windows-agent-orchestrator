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
  modelRequestEvent,
  boundedToolInput,
  boundedToolOutput,
  WRITE_INTENT_CORRELATION_STATUS,
} from "../../runEvent.js";

// MiniMax Code（`@minimax-ai/code`，npm bin `mcode`）`exec --output-format stream-json`
// 的解析器。每行一个 JSON 事件，公共字段 schemaVersion / sequence / timestampMs /
// runId / sessionId / turnId / type。
//
// 翻译规则（fixture = 两轮真实事件流，写在 test/fixtures/minimax-code/：
// probe1 = 写文件成功 + git status；probe6 = 工作树内写目录失败（status 3）+ edit 成功）：
//   session.started                          → runtimeActivityEvent("initialized")
//   item.started / item.updated / item.completed，item.type 分三种：
//     reasoning      → 增量（contentDelta）有界采样 runtimeActivity("streaming")；
//                       completed 的全文落一条带正文的 thinkingEvent（精确值 → 形状
//                       脱敏 → 截断，有界）
//     agent_message  → completed 的 content 才是助手正文（增量帧只采样体征，不拼一半的话）
//     tool_call      → 见下
//   turn.completed                           → metricsEvent(usage) + doneEvent("completed")
//   turn.failed                              → doneEvent("failed", error.message)；
//                                               同一原话留给 ProcessBackend 的退出兜底
//   exec.completed                           → 只捕获会话 id / 失败收口；成功不重复 done
//   model.replaced                           → 显式跳过（见下"已知例外"）
//   未知 type / 未知 item.type / 非 JSON 行 → 安全跳过（行流层已吞非 JSON 行）
//
// tool_call 的事实投影（`status` 数值含义以 fixture 为准）：
//   - 1 = 进行中（write/edit/bash 的 started 帧已带 input）、2 = 完成、
//     **3 = 失败**（probe6：写目录得 EISDIR，output 带
//     `ptc_child.record.is_error:true` + `structuredPreview.state:"not-applied"`）、
//     4/5 = 参数还在流式生成（`run_code` 的外壳帧，没有 input）。4/5/1 只作体征。
//   - `run_code` 是"编程式调工具"的外壳：真正的 `write` / `edit` / `bash` 作为子调用
//     单独到来，`parentToolCallId` 指回它。解析器只看子调用，外壳帧只当体征——不把
//     外壳当写/命令。关闭 PTC（`--no-ptc`）时这些工具直接作为顶层调用出现，按工具名
//     识别，不看父调用。
//   - 写文件工具 = `write` / `edit`（模型自报的改文件工具清单里还有 `save_run_code_script`，
//     见"已知例外"）。路径取 `input.file_path`（edit 的唯一写法）或 `input.path`
//     （write 的写法），原样下发——相对工作目录的路径或模型给的绝对路径；工作树解析
//     由控制面做，解析器不知道工作树，绝不自行拼路径。
//   - 写文件工具第一次带路径时发 write_intent（TRACKED，toolCallId = 子调用 id）；
//     终态成功（status 2 且 output 没有错误标记）才发 file_written（同一 toolCallId，
//     供隔离门按 TD-372 关联）；终态失败（status ≠ 2 或 output 带错误标记）发
//     `tool_result(isError=true)` 收口同 id 的写意图——**绝不**把没成功的写入记成
//     file_written，也绝不让意图挂到运行收尾（那会被判 write_intent_pending_at_completion）。
//   - `bash` 的子调用：终态发 command（wire 上的数值退出码取自
//     output.details.execution.exitCode / output.details.processOutput.exitCode）。
//   - 其它工具名（read/grep/glob/task/...）：非写、非命令的只读工具步，按
//     toolUseEvent(name, 有界 input) 发出；终态有结果时补一条有界 tool_result
//     （同一 toolCallId，失败标 isError）——不产生写入意图，隔离门看不到它们。
//   - 同一子调用的多个终态帧（updated 的终态 + 随后的 completed）只产出一条事实。
//
// 已知例外（如实登记，不猜着实现）：
//   - `save_run_code_script` 会写/覆盖 `.minimax/ptc/` 下的脚本文件，`space_*`（需 space
//     skill，`space_download` 等）也能写本地文件，但帧里的 input 到不了"真正的目标路径"
//     这一层（工具清单来自 probe6 的模型自述；没有这些调用的样本）——不映射成写入意图，
//     隔离门看不到它们；
//   - `task` / `task_append` 拉起的子 agent 会不会把工具调用落进本 run 的事件流，
//     目前没有证据，同样不映射；
//   - 非 PTC（`--no-ptc`）时写工具直接作为顶层调用；失败帧的字段形状还没观察过——
//     失败识别依赖 `status ≠ 2`、`ptc_child.record.is_error`、
//     `structuredPreview.state:"not-applied"` 三者任一（前两条都有真实探针）。
//   以上都登记在 `factory.js` CAPABILITY_NOTES 的 minimax-code enforcesWriteSandbox 项。
//
// 有界：写入意图表只保留未收口的 id（上限 256），终态集合按 run 内子调用数有界；
// 增量帧的 streaming 采样是固定节拍（不随事件数线性膨胀 transcript）。
const WRITE_TOOLS = new Set(["write", "edit"]);
const COMMAND_TOOL = "bash";
// fixture 实测：写/命令子调用完成时 status 为 2，失败为 3；1 进行中；4/5 参数流式生成中。
const COMPLETED_STATUS = 2;
const FAILED_STATUS = 3;
const TERMINAL_STATUSES = new Set([COMPLETED_STATUS, FAILED_STATUS]);
const UNKNOWN_TOOL_CALL_ID = "unknown";
const MAX_PENDING_WRITE_INTENTS = 256;
const STREAM_ACTIVITY_SAMPLE_INTERVAL = 32;
// turn.failed 没有 error.message 时的固定兜底文案（不回显任何写侧原文）。
const TURN_FAILED_FALLBACK = "minimax-code turn failed";
const EXEC_FAILED_FALLBACK = "minimax-code exec failed (status failed)";
// 写文件调用失败、且 output 里没有任何文本时的固定收口文案。
const WRITE_FAILED_TEXT = "write tool call did not complete";

function isNonBlankString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

const finiteMs = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** 单轮生成时长：至少一个 item 打开且没有工具在执行的帧间时间；帧时间回退按已见最大值计。 */
class TurnDecodeTimer {
  constructor() {
    this.reset(null);
  }

  reset(startedAt = null) {
    this._lastMs = finiteMs(startedAt);
    this._items = new Set();
    this._tools = new Set();
    this._generationMs = 0;
  }

  frame(time) {
    const at = finiteMs(time);
    if (at === null) return;
    if (this._lastMs === null) {
      this._lastMs = at;
      return;
    }
    const now = Math.max(at, this._lastMs);
    if (this._items.size > 0 && this._tools.size === 0) this._generationMs += now - this._lastMs;
    this._lastMs = now;
  }

  setItem(key, open) {
    if (open) this._items.add(key);
    else this._items.delete(key);
  }

  setTool(key, executing) {
    if (executing) this._tools.add(key);
    else this._tools.delete(key);
  }

  finish(time) {
    this.frame(time);
    return Number.isFinite(this._generationMs) && this._generationMs > 0 ? this._generationMs : null;
  }
}



function numberOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** 写文件工具的路径：edit 用 `input.file_path`，write 用 `input.path`（两者都认）。 */
function writePathOf(input) {
  if (isNonBlankString(input?.file_path)) return input.file_path;
  if (isNonBlankString(input?.path)) return input.path;
  return null;
}

/**
 * 工具调用终态帧带不带失败标记（probe6 的真实形状 + 防御性回退）：
 *   - `output.details.ptc_child.record.is_error === true` / `record.status === "failed"`；
 *   - `structuredPreview.state === "not-applied"`（写入没有落地）。
 */
function toolCallHasError(toolCall) {
  const record = toolCall?.output?.details?.ptc_child?.record;
  if (record?.is_error === true || record?.status === "failed") return true;
  if (toolCall?.structuredPreview?.state === "not-applied") return true;
  return false;
}

/** 失败收口用的原文：output.content[].text 拼接；没有就给固定文案。 */
function toolOutputText(output) {
  const parts = Array.isArray(output?.content) ? output.content : [];
  const text = parts
    .map((part) => (typeof part?.text === "string" ? part.text : ""))
    .filter((piece) => piece.length > 0)
    .join("\n")
    .trim();
  return text.length > 0 ? text : WRITE_FAILED_TEXT;
}

function isTerminalToolFrame(phase, status) {
  if (phase === "item.completed") return true;
  return TERMINAL_STATUSES.has(status);
}

/**
 * bash 子调用 output 里的数值退出码：执行结论（execution.exitCode）优先，
 * 进程输出（processOutput.exitCode）兜底。都没有 → undefined（command 事件不带退出码）。
 */
function exitCodeOf(output) {
  const details = output && typeof output === "object" ? output.details : null;
  const execution = details && typeof details.execution === "object" ? details.execution : null;
  const processOutput = details && typeof details.processOutput === "object" ? details.processOutput : null;
  return numberOrUndefined(execution?.exitCode) ?? numberOrUndefined(processOutput?.exitCode);
}

export class MinimaxCodeParser extends LineStreamParser {
  constructor(opts = {}) {
    super();
    // 第 311 批：思考正文的精确值脱敏器（ProcessBackend 注入同一份 run 脱敏器）。
    this._redactor = opts?.redactor ?? null;
    // 第 312 批修订：模型请求完成时刻（优先帧上的 timestampMs，否则本地到达时刻）。
    this._clock = typeof opts?.clock === "function" ? opts.clock : () => Date.now();
    // 单轮生成计时：工具执行区间与等待区间（无打开 item）都从整轮里扣除。
    this._decodeTimer = new TurnDecodeTimer();
    // 未收口的写入意图：toolCallId → path（终态据此发 file_written / 失败收口）。
    this._pendingWrites = new Map();
    // 已发布过写入意图的子调用（含缺 id 的 "unknown" 桶）：重复帧不重发意图。
    this._announcedWrites = new Set();
    // 已产出终态事实的写文件子调用（updated 的终态帧 + completed 会重复到达，只发一次）。
    this._settledWrites = new Set();
    // 已产出 command 的子调用（同上，去重）。
    this._commandCalls = new Set();
    // 只读工具步：已发 tool_use / 已发终态 tool_result 的子调用（重复帧去重）。
    this._announcedTools = new Set();
    this._resultedTools = new Set();
    // 失败原话（turn.failed 的 error.message / exec.completed 的失败状态），
    // 只在 ProcessBackend 非零退出兜底路径读（脱敏与截断由共享层做）。
    this._failure = null;
    this._done = false;
    this._activityCount = 0;
  }

  /** 优先使用帧自带 timestampMs，缺失时落到注入时钟（避免同步喂真实 fixture 时时钟差为 0）。 */
  _eventTime(obj) {
    return typeof obj?.timestampMs === "number" && Number.isFinite(obj.timestampMs)
      ? obj.timestampMs
      : this._clock();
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

  /** 单条 done：turn.failed 与 exec.completed(failed) 只收口一次。 */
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

  /**
   * 写文件子调用（write / edit）：意图（首次带路径）→ 终态事实（成功 = file_written；
   * 失败 = isError 的 tool_result 收口意图）。两者用同一个 toolCallId。
   */
  _handleWriteToolCall({ toolCallId, stableId, toolCall, phase }) {
    const events = [];
    const path = writePathOf(toolCall.input);
    if (path !== null && !this._announcedWrites.has(toolCallId)) {
      let correlationStatus;
      if (!stableId) {
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.MISSING_TOOL_CALL_ID;
      } else if (this._pendingWrites.size >= MAX_PENDING_WRITE_INTENTS) {
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.PENDING_LIMIT;
      } else {
        this._pendingWrites.set(toolCallId, path);
        correlationStatus = WRITE_INTENT_CORRELATION_STATUS.TRACKED;
      }
      // 同一子调用只发一次意图（含缺 id / 超过待定上限的情形，避免重复帧刷屏）。
      this._announcedWrites.add(toolCallId);
      events.push(writeIntentEvent(path, toolCallId, correlationStatus));
    }
    const terminal = isTerminalToolFrame(phase, toolCall.status);
    if (terminal && !this._settledWrites.has(toolCallId)) {
      const failed = toolCall.status !== COMPLETED_STATUS || toolCallHasError(toolCall);
      const intentPath = this._pendingWrites.get(toolCallId) ?? path;
      this._settledWrites.add(toolCallId);
      this._pendingWrites.delete(toolCallId);
      if (failed) {
        // 失败：用既有形状的 tool_result 收口同 id 的写意图（不回显未确认的写入）。
        events.push(toolResultEvent(toolCallId, toolOutputText(toolCall.output), true));
      } else if (intentPath !== null) {
        // 没有稳定 id 时不伪造 toolCallId（控制面按缺 id 如实处理关联）。
        events.push(stableId
          ? fileWrittenEvent(intentPath, { toolCallId })
          : fileWrittenEvent(intentPath));
      }
    }
    if (events.length === 0 && phase !== "item.completed") {
      return this._sampleActivity();
    }
    return events;
  }

  /** bash 子调用：终态一条 command（wire 原生退出码）；进行中只作体征。 */
  _handleCommandToolCall({ toolCallId, stableId, command, status, output, phase }) {
    if (command === null) return phase === "item.completed" ? [] : this._sampleActivity();
    if (status !== COMPLETED_STATUS) return phase === "item.completed" ? [] : this._sampleActivity();
    if (this._commandCalls.has(toolCallId)) return [];
    this._commandCalls.add(toolCallId);
    const ev = commandEvent(command, exitCodeOf(output), stableId ? { toolCallId } : {});
    return [ev];
  }

  /** 只读工具步（非写、非命令）：tool_use 一次 + 有结果的终态 tool_result 一次。 */
  _handleReadOnlyToolCall({ toolCallId, stableId, name, input, status, output, phase }) {
    const events = [];
    const terminal = isTerminalToolFrame(phase, status);
    const hasInput = input && typeof input === "object" && Object.keys(input).length > 0;
    if (!stableId) {
      // 没有稳定 id 的调用无法跨帧关联：只在 item.completed 那一帧记一次
      // tool_use + tool_result（started/updated 帧只作体征），避免多帧重复记录；
      // 也不共用 "unknown" 去重键（否则第二个无 id 调用会被吞）。
      if (phase !== "item.completed") return this._sampleActivity();
      events.push(toolUseEvent(name, boundedToolInput(input ?? {}, this._redactor)));
      const isError = status !== COMPLETED_STATUS || toolCallHasError({ output });
      const text = boundedToolOutput(output, this._redactor);
      events.push(toolResultEvent(
        toolCallId,
        text.length > 0 ? text : (isError ? "tool call did not complete" : ""),
        isError,
      ));
      return events;
    }
    if (!this._announcedTools.has(toolCallId) && (hasInput || terminal || phase === "item.completed")) {
      this._announcedTools.add(toolCallId);
      events.push(toolUseEvent(name, boundedToolInput(input ?? {}, this._redactor)));
    }
    if (terminal && !this._resultedTools.has(toolCallId)) {
      const isError = status !== COMPLETED_STATUS || toolCallHasError({ output });
      const hasOutput = output !== undefined && output !== null;
      if (hasOutput || isError) {
        this._resultedTools.add(toolCallId);
        const text = boundedToolOutput(output, this._redactor);
        events.push(toolResultEvent(
          toolCallId,
          text.length > 0 ? text : "tool call did not complete",
          isError,
        ));
      }
    }
    if (events.length === 0 && phase !== "item.completed") {
      return this._sampleActivity();
    }
    return events;
  }

  _handleItem(obj) {
    const item = obj.item;
    if (!item || typeof item !== "object") return [];
    const phase = obj.type;
    const itemKey = typeof item.id === "string" && item.id.length > 0 ? item.id : "";
    if (phase === "item.started") this._decodeTimer.setItem(itemKey, true);
    else if (phase === "item.completed") this._decodeTimer.setItem(itemKey, false);
    if (item.type === "reasoning") {
      // completed 的 content 是这段推理的全文——带正文的 thinking 事件（有界）。
      if (phase === "item.completed" && isNonBlankString(item.content)) {
        const bounded = boundThinkingText(item.content, this._redactor);
        return [thinkingEvent(bounded ?? {}, this._redactor)];
      }
      return this._sampleActivity();
    }
    if (item.type === "agent_message") {
      if (phase === "item.completed" && isNonBlankString(item.content)) {
        return [messageEvent("assistant", [{ type: "text", text: item.content }])];
      }
      return this._sampleActivity();
    }
    if (item.type === "tool_call") {
      const toolCall = item.toolCall && typeof item.toolCall === "object" ? item.toolCall : {};
      const rawId = typeof toolCall.id === "string" && toolCall.id.length > 0
        ? toolCall.id
        : (typeof item.id === "string" && item.id.length > 0 ? item.id : null);
      const toolCallId = rawId ?? UNKNOWN_TOOL_CALL_ID;
      const stableId = rawId !== null;
      const status = toolCall.status;
      // 只有 status === 1 或缺失时算执行中（status 4/5 等非执行帧不算）；
      // 终态（item.completed 或 status 2/3）结束执行。
      const terminal = isTerminalToolFrame(phase, status);
      const executing = !terminal && (status === 1 || status === undefined || status === null);
      const toolKey = stableId ? toolCallId : "";
      if (terminal) this._decodeTimer.setTool(toolKey, false);
      else if (executing) this._decodeTimer.setTool(toolKey, true);
      const input = toolCall.input && typeof toolCall.input === "object" ? toolCall.input : {};
      if (WRITE_TOOLS.has(toolCall.name)) {
        return this._handleWriteToolCall({
          toolCallId,
          stableId,
          toolCall: { ...toolCall, input },
          phase,
        });
      }
      if (toolCall.name === COMMAND_TOOL) {
        return this._handleCommandToolCall({
          toolCallId,
          stableId,
          command: typeof input.command === "string" ? input.command : null,
          status,
          output: toolCall.output,
          phase,
        });
      }
      // 其它工具（read/grep/glob/…）：非写、非命令的只读工具步照实记录。
      return this._handleReadOnlyToolCall({
        toolCallId,
        stableId,
        name: typeof toolCall.name === "string" && toolCall.name.length > 0 ? toolCall.name : "unknown",
        input,
        status,
        output: toolCall.output,
        phase,
      });
    }
    // 未知 item.type：安全跳过（不猜语义、不产事件）。
    return [];
  }

  handleLine(obj) {
    // provider 会话复用：运行时自产的会话 id（`mvs_…`）在每条事件上都带；只捕获第一份，
    // 绝不 emit（事件流保持无载荷）。resume 轮由控制面用 `--session <该 id>` 续接。
    if (this.providerSessionId === null && isNonBlankString(obj.sessionId)) {
      this.providerSessionId = obj.sessionId;
    }
    const time = this._eventTime(obj);
    if (obj.type === "turn.started") {
      this._decodeTimer.reset(time);
      return [];
    }
    if (obj.type === "item.started" || obj.type === "item.updated" || obj.type === "item.completed") {
      this._decodeTimer.frame(time);
      return this._handleItem(obj);
    }
    this._decodeTimer.frame(time);
    switch (obj.type) {
      case "exec.started":
        return [];
      case "session.started":
        return [runtimeActivityEvent("initialized")];
      case "turn.completed": {
        const events = [];
        const endedAtMs = time;
        const generationMs = this._decodeTimer.finish(time);
        this._decodeTimer.reset(null);
        const usage = obj.usage && typeof obj.usage === "object" ? obj.usage : null;
        if (usage !== null) {
          const metrics = metricsEvent({
            input: numberOrUndefined(usage.inputTokens),
            output: numberOrUndefined(usage.outputTokens),
            cacheRead: numberOrUndefined(usage.cacheReadTokens),
            // 上游只有响应真带缓存写入量时才出现（README：totalTokens 含缓存写入；
            // 本机两轮探针都没出现该字段，字段名按 cacheReadTokens 的对称形状取）。
            cacheWrite: numberOrUndefined(usage.cacheWriteTokens),
          });
          if (Object.keys(metrics.tokens).length > 0) events.push(metrics);
          // 整轮一条 decode：outputIncludesReasoning="unknown" → 只用 output；时间只算
          // 生成（扣工具执行与无打开 item 的等待）；≤0 或不可信时不发。
          if (generationMs !== null) {
            const request = modelRequestEvent({
              basis: "decode",
              outputTokens: usage.outputTokens,
              generationMs,
              endedAtMs,
            });
            if (request !== null) events.push(request);
          }
        }
        events.push(...this._complete());
        return events;
      }
      case "turn.failed": {
        this._decodeTimer.reset(null);
        const message = isNonBlankString(obj.error?.message)
          ? obj.error.message.replace(/\r\n/g, "\n").trim()
          : null;
        if (message !== null) this._failure = { runtime: "minimax-code", message };
        return this._failWith(message ?? TURN_FAILED_FALLBACK);
      }
      case "exec.completed": {
        const result = obj.result && typeof obj.result === "object" ? obj.result : null;
        if (this.providerSessionId === null && isNonBlankString(result?.sessionId)) {
          this.providerSessionId = result.sessionId;
        }
        if (result?.status === "failed") {
          // 失败原话优先取 turn.failed 的那一条（更具体）；没有固定文案兜底。
          return this._failWith(this._failure?.message ?? EXEC_FAILED_FALLBACK);
        }
        return [];
      }
      case "model.replaced":
        // 运行时把显式 --model 换成了别的模型（README：stream-json 也会发这条）。
        // 现有事件类型没有"模型身份事实"：runtime_activity 是闭集无载荷、message 会被读成
        // worker 产出——不发明形状，如实跳过；例外登记在 CAPABILITY_NOTES。
        return [];
      default:
        // 未知事件类型：安全跳过（契约要求，不能报错）。
        return [];
    }
  }
}
