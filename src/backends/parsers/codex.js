import { LineStreamParser, TurnToolTimer } from "./lineStream.js";
import {
  messageEvent, doneEvent, metricsEvent, commandEvent, fileWrittenEvent, writeIntentEvent, toolUseEvent, toolResultEvent,
  modelRequestEvent, WRITE_INTENT_CORRELATION_STATUS,
} from "../../runEvent.js";

/**
 * Codex CLI --json 解析器（M2-4，M4 加 token 提取，M6-4 加证据链，file_change 提取 2026-06-24）。
 *
 * 翻译规则：
 *   type:"item.completed" + item.type:"agent_message"       → messageEvent("assistant", text)
 *   type:"item.started"   + item.type:"command_execution"   → toolUseEvent("shell", { command })（决定 0070）
 *   type:"item.completed" + item.type:"command_execution"   → commandEvent（证据链用）
 *                                                             + toolResultEvent("shell", aggregated_output)（决定 0070）
 *   type:"item.started"   + item.type:"file_change"         → 每个写入类 change 一条 writeIntentEvent（TD-361，见下）
 *   type:"item.completed" + item.type:"file_change"         → status 为 "completed" 时 fileWrittenEvent（每个非 delete change）；
 *                                                            否则一条 isError 的 toolResultEvent（TD-357，补丁未完成）
 *   type:"turn.completed"                                    → metricsEvent(usage) + doneEvent("completed")
 *   type:"error"        + message                            → 不 emit；记下过程报错的原话供失败兜底
 *   type:"turn.failed"  + error.message                      → 不 emit；记下本轮终局的原话供失败兜底
 *   type:"item.started" / "item.completed"                   → 照常翻译；顺带清掉过程报错的原话
 *   type:"turn.started" / "turn.completed"                   → 照常翻译；顺带清掉全部失败原话
 *   其它                                                      → 忽略
 *
 * 自报失败（额度到顶、上游拒绝等）：原因原话只在这两种帧里，stderr 往往只有常规提示
 * （"Reading additional input from stdin..."）。原话经 failureReason() 交给 ProcessBackend
 * 的退出兜底，拼进 run.error(phase:wait)。不 emit 事件：现有 RunEvent 种类都不能承载
 * provider 错误原文而不改变语义——message 会被读成 worker 产出并算作可用产出，
 * runtime_activity 是无载荷闭集——故事件流形状不变。
 *
 * 两种原话分开记：turn.failed 是本轮的终局，只在新一轮开始（turn.started）或本轮完成
 * （turn.completed）时清掉——同一轮失败收尾之后到达的 item.* 帧（例如失败命令的完成帧）
 * 不会把它清掉；type:error 是过程中的报错（可能随后重试恢复），之后任何推进帧都清掉它，
 * 它只在"报错之后再无进展就退出"时才算退出原因。两者都在时以本轮终局为准。
 *
 * 原话不在解析器里截断：脱敏按完整密钥值整段匹配，任何在脱敏之前的截断都会把跨在截断
 * 点上的值切碎、前缀原样漏出，而脱敏把前面的值换成标记后，残留前缀还可能挪进可见范围
 * （secretRedaction.js 记过同类教训）。这一行已经整行缓冲并解析过，多记一份原话不改变
 * 内存量级；有界截断只由 ProcessBackend 在脱敏之后做（保留开头）。
 *
 * command_execution 无论成败都 emit command 事件（供 scorecard 判 exitCode），
 * 但绝不 emit done(failed)——命令失败 ≠ run 失败（M2 已定），codex 可能继续运行。
 *
 * 决定 0070（2026-10-13，原始流实测）：命令开始帧（item.started，status:"in_progress"）已带
 * command——此前只认 item.completed，长命令在途的几分钟里转录是空的，Lead 看不到 worker
 * 在跑什么。现在开始时落一条 tool_use；结束帧的 aggregated_output 随 tool_result 落盘
 * （isError = 退出码非 0）。command 事件仍只在结束时落一次、带线上的退出码——证据计数里
 * command 的个数不变。
 *
 * file_change（2026-06-24 修复）：codex 写文件用 file_change item（不是 claude-code 的 Write tool）。
 * 原漏认 → filesExist 认证找不到 file_written → 误判 tester draft-only。现每个 add/edit change
 * emit 一个 fileWrittenEvent（path 保留绝对路径原样，供 scorecard 按文件名匹配）；delete 不算写入。
 *
 * TD-357（2026-11-20）：file_change 的 `status` 是上游 PatchApplyStatus 必填字段。
 * 三个值的出处是 Rust 侧 codex-rs/exec/src/exec_events.rs：`"in_progress" |
 * "completed" | "failed"`；app-server 的 Declined 也折成 `"failed"`，回合结束时没完成
 * 的补丁项会以 item.completed 发出、status 仍是 `"in_progress"`。TypeScript SDK
 * （sdk/typescript/src/items.ts）的 `PatchApplyStatus` 只声明 `"completed"` 与
 * `"failed"`，与 Rust 侧枚举不同——解析器按 Rust 侧三值理解线上帧。补丁写失败时 item
 * 仍会以 item.completed 到达，原解析只看 changes、不看 status，给从未落地的路径发了
 * file_written——隔离门在磁盘上找不到它（ENOENT），重试后判 workdir_escape，杀掉根本
 * 只是补丁没应用的 worker（11-19 sol 生图运行即此形，该 file_change 的 status 是 failed）。
 *
 * 现在只有 `status === "completed"` 才记写入；`in_progress`（回合中断）、`failed`
 * （含 declined）与缺字段都不记文件写入——缺字段按上游必填的违约形状处理，与未完成同侧
 * fail closed：没有正面 completed 就不宣称写过。行为上仍只认 completed，即使失败/中断的
 * 补丁可能已经写了一部分文件：codex 每次调用都在 workspace-write 沙箱里，只许写工作目录
 * 与系统临时目录，部分写入不会落到别处；交付打包按真实改动清点。这些情形落一条既有形状的
 * 失败 tool_result（isError:true），让活动页看得见补丁未完成——不新增事件类型，也不回显
 * 上游 status 原文。
 *
 * TD-361（写意图）：补丁应用之前 `exec --json` 先发 item.started（file_change、in_progress，
 * 带 item.id 与 changes[].path，codex-cli 0.171.0 实测）。此刻对每个写入类 change 发一条
 * TRACKED write_intent，toolCallId = `<item.id>#<change 在 changes 数组里的序号>`、path 原样。
 * 控制面据此在"意图时刻"判界内，文件写了又删之后的 file_written 才不被判越界（见 runManager 的
 * TD-372 放行）。只从 item.started 发意图，绝不在 file_written 那一刻补发——那等于按分类时刻
 * 的磁盘放宽。item.completed 时按路径把 change 对回意图：对上的 file_written 带同一个
 * toolCallId，对不上的照旧只发不带 toolCallId 的 file_written；补丁没完成、完成帧里缺了的 change、
 * 回合或流结束时仍没收口的意图，各发一条 isError 的 tool_result（tool = toolCallId）收口——
 * 控制面在 run 以 completed 结束时对未收口意图判失败。拿不到稳定 id 不发意图；同一条目只发一次；
 * 未收口意图到 128 条就不再发新意图（控制面上限 256，不能被这里打到）。
 */
const WRITE_KINDS = new Set(["add", "edit", "update", "create"]);
const MAX_OPEN_WRITE_INTENTS = 128;
// 第 325 批：codex 工具项类型（推理 reasoning 与发言 agent_message 不在此列，不扣时间）。
const CODEX_TOOL_ITEM_TYPES = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
  "collab_tool_call",
  "dynamic_tool_call",
  "custom_tool_call",
  "tool_call",
]);

function isStableToolCallId(value) {
  return typeof value === "string" && value.trim().length > 0 && value !== "unknown";
}

// 固定文案：不回显上游 status 原文，也不回显路径。
const PATCH_FAILED_TEXT = "file_change did not complete: the patch failed";
const NO_COMPLETED_STATUS_TEXT = "file_change did not complete: no completed status";
const CHANGE_NOT_APPLIED_TEXT = "file_change did not complete: this change is not in the applied patch";
const INCOMPLETE_AT_END_TEXT = "file_change did not complete: the turn ended before the patch finished";

// 只做换行归一与去首尾空白，不截断（理由见类注释）。
function normalizeFailureMessage(message) {
  return message.replace(/\r\n/g, "\n").trim();
}

export class CodexStreamParser extends LineStreamParser {
  constructor({ clock, continuation, priorCumulativeOutput } = {}) {
    super();
    // 自报失败原话（没有则为 null）：turnFailure 是本轮终局（turn.failed），
    // transientError 是过程报错（type:error）。不进事件流：只在进程非零退出、
    // 解析器没产出 done 时由 ProcessBackend 的失败兜底读出。
    this.turnFailure = null;
    this.transientError = null;
    // TD-361：file_change 条目 id → 该条目尚未收口的写意图 [{ toolCallId, path }]。条目完成
    // （或回合/流结束收口）后留一个空数组而不删键——迟到的重复 item.started 不会再发意图。
    this._intentsByItem = new Map();
    this._openIntents = 0;
    // 第 312 批：codex 帧没有时间戳，用 turn.started / turn.completed 的本地到达
    // 时刻（可注入时钟）；usage 是会话累计口径，每轮减掉前一轮累计 output。
    this._clock = typeof clock === "function" ? clock : () => Date.now();
    this._turnStartedAt = null;
    this._toolTimer = new TurnToolTimer();
    this._continuation = continuation === true;
    this._firstTurn = true;
    this._previousCumulativeOutput = typeof priorCumulativeOutput === "number"
      && Number.isFinite(priorCumulativeOutput) && priorCumulativeOutput >= 0
      ? priorCumulativeOutput
      : null;
  }

  /** item.started 的 file_change：对每个写入类 change 发一条 TRACKED write_intent。 */
  _announceFileChange(item) {
    if (!isStableToolCallId(item.id) || this._intentsByItem.has(item.id)) return [];
    const intents = [];
    const events = [];
    (Array.isArray(item.changes) ? item.changes : []).forEach((ch, index) => {
      if (this._openIntents >= MAX_OPEN_WRITE_INTENTS) return;
      // 空串/纯空白路径当作没有路径：控制面把它判 lexical_outside，会在补丁的错误结果
      // 收口之前直接让 run 失败。file_written 的行为不动。
      if (typeof ch?.path !== "string" || ch.path.trim().length === 0 || !WRITE_KINDS.has(ch.kind)) return;
      const toolCallId = `${item.id}#${index}`;
      intents.push({ toolCallId, path: ch.path });
      events.push(writeIntentEvent(ch.path, toolCallId, WRITE_INTENT_CORRELATION_STATUS.TRACKED));
      this._openIntents += 1;
    });
    this._intentsByItem.set(item.id, intents);
    return events;
  }

  /** 取走一个条目的全部未收口意图（并把该条目标成已见）。 */
  _takeIntents(itemId) {
    if (!isStableToolCallId(itemId)) return [];
    const intents = this._intentsByItem.get(itemId) ?? [];
    this._intentsByItem.set(itemId, []);
    this._openIntents -= intents.length;
    return intents;
  }

  /** 每条意图一条 isError 的 tool_result（tool = toolCallId）——控制面据此收口。 */
  _closeIntents(intents, message) {
    return intents.map((intent) => toolResultEvent(intent.toolCallId, message, true));
  }

  /** 回合/流结束时仍没收口的全部意图。 */
  _closeAllIntents() {
    const events = [];
    for (const itemId of this._intentsByItem.keys()) {
      events.push(...this._closeIntents(this._takeIntents(itemId), INCOMPLETE_AT_END_TEXT));
    }
    return events;
  }

  flush() {
    return [...super.flush(), ...this._closeAllIntents()];
  }

  /** 自报失败原话，本轮终局优先（可选接口，见 LineStreamParser#failureReason）。 */
  failureReason() {
    return this.turnFailure ?? this.transientError;
  }

  handleLine(obj) {
    // provider 会话复用（2026-09-21）：codex 在**第一帧**广告 thread id，resume 时
    // 回显同一个 id。只捕获、不 emit——事件流保持逐字节不变。
    if (obj.type === "thread.started" && typeof obj.thread_id === "string" && obj.thread_id.length > 0) {
      this.providerSessionId = obj.thread_id;
      return [];
    }
    // 自报失败帧：按种类记下原话（同种后到的覆盖先到的），不 emit 事件。
    if (obj.type === "error" || obj.type === "turn.failed") {
      if (obj.type === "turn.failed") {
        this._turnStartedAt = null;
        this._toolTimer.reset(null);
      }
      const message = obj.type === "error" ? obj.message : obj.error?.message;
      if (typeof message === "string" && message.trim().length > 0) {
        const reason = { runtime: "codex", message: normalizeFailureMessage(message) };
        if (obj.type === "turn.failed") this.turnFailure = reason;
        else this.transientError = reason;
      }
      return [];
    }
    // 推进帧（事件流本身照常翻译）：新一轮开始或本轮完成，之前的失败原话都已陈旧；
    // 轮内的 item.* 只说明过程报错之后又有进展，不推翻本轮终局。
    if (obj.type === "turn.started" || obj.type === "turn.completed") {
      this.turnFailure = null;
      this.transientError = null;
    } else if (obj.type === "item.started" || obj.type === "item.completed") {
      this.transientError = null;
    }
    if (obj.type === "turn.started") {
      const startedAt = this._clock();
      this._turnStartedAt = startedAt;
      this._toolTimer.reset(startedAt);
      return [];
    }
    if (obj.type === "item.started") {
      const item = obj.item;
      if (this._turnStartedAt !== null && item && typeof item === "object" && CODEX_TOOL_ITEM_TYPES.has(item.type)) {
        const itemKey = typeof item.id === "string" && item.id.length > 0 ? item.id : null;
        this._toolTimer.startTool(itemKey, this._clock, item.type);
      }
      if (item?.type === "command_execution" && typeof item.command === "string") {
        return [toolUseEvent("shell", { command: item.command })];
      }
      if (item?.type === "file_change") return this._announceFileChange(item);
      return [];
    }
    if (obj.type === "item.completed") {
      const item = obj.item;
      if (this._turnStartedAt !== null && item && typeof item === "object" && CODEX_TOOL_ITEM_TYPES.has(item.type)) {
        const itemKey = typeof item.id === "string" && item.id.length > 0 ? item.id : null;
        this._toolTimer.endTool(itemKey, this._clock, item.type);
      }
      if (item?.type === "agent_message" && typeof item.text === "string") {
        return [messageEvent("assistant", [{ type: "text", text: item.text }])];
      }
      if (item?.type === "command_execution" && typeof item.command === "string") {
        const ev = commandEvent(item.command, typeof item.exit_code === "number" ? item.exit_code : undefined);
        if (typeof item.aggregated_output !== "string") return [ev];
        return [ev, toolResultEvent("shell", item.aggregated_output, typeof item.exit_code === "number" && item.exit_code !== 0)];
      }
      if (item?.type === "file_change") {
        // TD-361: this item's still-open write intents are settled by this frame.
        const intents = this._takeIntents(item.id);
        if (item.status !== "completed") {
          // TD-357: a failed/malformed patch must never become file_written
          // evidence. One existing-shape tool result for the whole item keeps
          // the activity page honest; the raw upstream status is not echoed.
          // TD-361: each announced change is closed by its own error result.
          const text = item.status === "failed" ? PATCH_FAILED_TEXT : NO_COMPLETED_STATUS_TEXT;
          return [toolResultEvent("file_change", text, true), ...this._closeIntents(intents, text)];
        }
        const events = [];
        for (const ch of Array.isArray(item.changes) ? item.changes : []) {
          // 只记写入类（add/edit/create/update），delete 不算 file_written
          if (typeof ch.path === "string" && WRITE_KINDS.has(ch.kind)) {
            // TD-361: confirm with the id announced for this exact path; a change
            // that was never announced stays a bare file_written (no relaxation).
            const at = intents.findIndex((intent) => intent.path === ch.path);
            events.push(at < 0
              ? fileWrittenEvent(ch.path)
              : fileWrittenEvent(ch.path, { toolCallId: intents.splice(at, 1)[0].toolCallId }));
          }
        }
        return [...events, ...this._closeIntents(intents, CHANGE_NOT_APPLIED_TEXT)];
      }
      return [];
    }
    if (obj.type === "turn.completed") {
      // TD-361: an announced patch that never got its item.completed must not
      // leave an open intent behind the completed done.
      const events = this._closeAllIntents();
      const completedAt = this._turnStartedAt === null ? null : this._clock();
      const generationMs = completedAt === null ? null : this._toolTimer.finishTurn(completedAt);
      this._turnStartedAt = null;
      this._toolTimer.reset(null);
      const u = obj.usage;
      if (u) {
        // input 轴保留上游 input_tokens 原值（总输入，含缓存子集）——tokenBudget
        // 闸门的比对值与改动前相同。cached_input_tokens / cache_write_input_tokens
        // 是其中的缓存子集（Codex CLI TokenUsage 形状），1:1 映射进 cacheRead /
        // cacheWrite；缓存占比由读侧按后端声明 inputIncludesCacheRead=true 计算。
        events.push(metricsEvent({
          input: u.input_tokens,
          output: u.output_tokens,
          reasoning: u.reasoning_output_tokens,
          cacheRead: typeof u.cached_input_tokens === "number" ? u.cached_input_tokens : undefined,
          cacheWrite: typeof u.cache_write_input_tokens === "number" ? u.cache_write_input_tokens : undefined,
        }));
        // 第 312 批：整轮一条 turn（outputIncludesReasoning=true → output 已含
        // reasoning）。usage 是会话累计：新会话首轮记原值；续接轮首轮必须减掉
        // 前轮累计基线；后续轮减前一轮累计。缺基线或累计值倒退求不出差 → 不发这条。
        // 第 325 批：扣除工具执行区间并集时长，减后 ≤0 或不可信时不发，带 excludesToolTime:true。
        const rawOutput = u.output_tokens;
        if (typeof rawOutput === "number" && Number.isFinite(rawOutput) && rawOutput >= 0) {
          let outputTokens = null;
          if (this._firstTurn && this._continuation) {
            if (this._previousCumulativeOutput !== null && rawOutput >= this._previousCumulativeOutput) {
              outputTokens = rawOutput - this._previousCumulativeOutput;
            }
          } else if (this._previousCumulativeOutput === null) {
            outputTokens = rawOutput;
          } else if (rawOutput >= this._previousCumulativeOutput) {
            outputTokens = rawOutput - this._previousCumulativeOutput;
          }
          this._previousCumulativeOutput = rawOutput;
          this._firstTurn = false;
          if (outputTokens !== null && generationMs !== null && completedAt !== null) {
            const request = modelRequestEvent({
              basis: "turn",
              outputTokens,
              generationMs,
              endedAtMs: completedAt,
              excludesToolTime: true,
            });
            if (request !== null) events.push(request);
          }
        }
      }
      events.push(doneEvent("completed"));
      return events;
    }
    return [];
  }
}
