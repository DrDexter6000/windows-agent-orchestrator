import test from "node:test";
import assert from "node:assert/strict";
import { ClaudeStreamParser, PROVIDER_SESSION_NOT_FOUND_ERROR } from "../../src/backends/parsers/claudeCode.js";
import { commandEvent, fileWrittenEvent, toolUseEvent, toolResultEvent } from "../../src/runEvent.js";

// 真实 claude stream-json 样本（基于实测，已精简到关键字段）
const CLAUDE_SAMPLE = [
  // system init（仅投影闭集状态，不泄漏 session/model）
  '{"type":"system","subtype":"init","session_id":"abc","model":"claude-3-5"}',
  // assistant 消息，含 thinking + text（只应取 text）
  '{"type":"assistant","message":{"id":"msg_1","role":"assistant","content":[{"type":"thinking","thinking":"let me think"},{"type":"text","text":"Hello!"}]}}',
  // result 成功（应 emit done completed）
  '{"type":"result","subtype":"success","is_error":false,"result":"Hello!","session_id":"abc"}',
].join("\n");

test("claude 样本：emit init + message(assistant text) + thinking + done(completed)", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(CLAUDE_SAMPLE + "\n");
  // TD-76：thinking 块现 emit 心跳事件（不存内容）。parser 先 emit message（text 循环），
  // 再 emit thinking（block 循环）——顺序 message,thinking,done（不影响心跳语义）。
  assert.equal(events.length, 4);
  assert.deepEqual(events[0], { kind: "runtime_activity", status: "initialized" });
  assert.equal(events[1].kind, "message");
  assert.equal(events[1].role, "assistant");
  assert.deepEqual(events[1].parts, [{ type: "text", text: "Hello!" }]);
  assert.equal(events[2].kind, "thinking");
  assert.equal(events[3].kind, "done");
  assert.equal(events[3].reason, "completed");
  assert.ok(!JSON.stringify(events[0]).includes("abc"), "session id never crosses the parser boundary");
  assert.ok(!JSON.stringify(events[0]).includes("claude-3-5"), "model id never crosses the parser boundary");
});

test("TD-76: thinking 块 emit 心跳事件（不存内容），text 仍取", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"inner"},{"type":"text","text":"outer"}]}}\n',
  );
  // thinking + text 同行 → message（取 text，先）+ thinking 事件（不存内容，后）
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "message");
  assert.equal(events[0].parts[0].text, "outer");
  assert.equal(events[1].kind, "thinking");
  assert.ok(!("thinking" in events[1]), "thinking 事件不存内容（方案 A）");
});

test("assistant 多个 text 块都 emit", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"text","text":"part1"},{"type":"text","text":"part2"}]}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].parts.length, 2);
  assert.equal(events[0].parts[0].text, "part1");
  assert.equal(events[0].parts[1].text, "part2");
});

test("TD-12 回归修复: 同 message.id 的 thinking 行与 text 行都必须保留（非重发）", () => {
  // 真实 claude-code stream-json：同一条 assistant message 的 thinking 块和 text 块
  // 分两条到达，共享同一 message.id（实测 DeepSeek via wrapper 捕获，2026-06-24）。
  // 早期 TD-12 去重误把同 id 的第二条（text）当重发丢弃 → assistant text 全丢 →
  // 认证 hasAssistantText 失败 + 真实任务输出空。
  // 修复后：去重只针对"字面完全相同的行"，thinking/text 不同 content 不丢。
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"id":"msg_1","content":[{"type":"thinking","thinking":"let me think"}]}}\n'
    + '{"type":"assistant","message":{"id":"msg_1","content":[{"type":"text","text":"PONG"}]}}\n',
  );
  const messages = events.filter((e) => e.kind === "message");
  assert.equal(messages.length, 1, "text 行应 emit 为 message");
  assert.equal(messages[0].parts[0].text, "PONG", "text 内容必须保留（thinking 行的 id 相同不得误杀）");
});

test("TD-12: 真正的字面重发（同 id + 同 content）仍去重", () => {
  // 真重发：两条完全一样的 text 行（同 id + 同 text）。这种才该去重。
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"id":"msg_dup","content":[{"type":"text","text":"same"}]}}\n'
    + '{"type":"assistant","message":{"id":"msg_dup","content":[{"type":"text","text":"same"}]}}\n',
  );
  const messages = events.filter((e) => e.kind === "message");
  assert.equal(messages.length, 1, "完全相同的重发行应去重");
});

test("TD-12: 不同 message.id 的 assistant 行各自 emit（去重不误伤）", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"id":"msg_a","content":[{"type":"text","text":"a"}]}}\n'
    + '{"type":"assistant","message":{"id":"msg_b","content":[{"type":"text","text":"b"}]}}\n',
  );
  const messages = events.filter((e) => e.kind === "message");
  assert.equal(messages.length, 2, "不同 message.id 应各自 emit");
});

test("TD-12: 无 message.id 的 assistant 行不去重（向后兼容）", () => {
  // 旧格式/部分场景可能无 id，此时不得因去重逻辑丢消息。
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"text","text":"no-id-1"}]}}\n'
    + '{"type":"assistant","message":{"content":[{"type":"text","text":"no-id-2"}]}}\n',
  );
  const messages = events.filter((e) => e.kind === "message");
  assert.equal(messages.length, 2, "无 message.id 的行不应被去重");
});

test("result is_error=true → done(failed)", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"result","subtype":"error","is_error":true,"result":"boom"}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "done");
  assert.equal(events[0].reason, "failed");
  assert.ok(events[0].error);
});

test("system/rate_limit 事件被忽略", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"system","subtype":"hook_started"}\n' +
    '{"type":"rate_limit_event","rate_limit_info":{}}\n',
  );
  assert.deepEqual(events, []);
});

test("system/api_retry 投影为闭集 provider_retry，不泄漏错误或重试 payload", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"system","subtype":"api_retry","error":"SECRET_PROVIDER_ERROR","attempt":3,"delay_ms":9000}\n',
  );
  assert.deepEqual(events, [{ kind: "runtime_activity", status: "provider_retry" }]);
  assert.ok(!JSON.stringify(events).includes("SECRET_PROVIDER_ERROR"));
  assert.ok(!JSON.stringify(events).includes("9000"));
});

test("partial stream events are sampled into bounded payload-free streaming activity", () => {
  const p = new ClaudeStreamParser();
  const lines = [];
  for (let i = 0; i < 65; i += 1) {
    lines.push(JSON.stringify({
      type: "stream_event",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: `SECRET-${i}` } },
    }));
  }
  const events = p.feed(lines.join("\n") + "\n");
  assert.deepEqual(events, [
    { kind: "runtime_activity", status: "streaming" },
    { kind: "runtime_activity", status: "streaming" },
  ]);
  assert.ok(!JSON.stringify(events).includes("SECRET-"), "raw text deltas never cross the parser boundary");
});

test("TD-76: assistant 无 text 块（纯 thinking）emit thinking 心跳（非 message，非空）", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"thinking","thinking":"only thinking"}]}}\n',
  );
  // TD-76：纯 thinking 行现 emit thinking 事件（心跳持续），不再产出空（消除思考假死）
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "thinking");
  assert.ok(!("thinking" in events[0]), "不存内容");
});

test("首条 assistant 消息 usage → run.metrics.firstRequest；后续 assistant 不覆盖", () => {
  const p = new ClaudeStreamParser();
  p.feed(
    '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"hi"}],'
    + '"usage":{"input_tokens":20,"cache_read_input_tokens":5,"cache_creation_input_tokens":2,"output_tokens":3}}}\n',
  );
  p.feed(
    '{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"more"}],'
    + '"usage":{"input_tokens":99,"cache_read_input_tokens":50}}}\n',
  );
  const events = p.feed(
    '{"type":"result","subtype":"success","is_error":false,'
    + '"usage":{"input_tokens":120,"output_tokens":9,"cache_read_input_tokens":60}}\n',
  );
  const metrics = events.find((event) => event.kind === "metrics");
  assert.deepEqual(metrics.firstRequest, { input: 20, cacheRead: 5 },
    "只记第一个请求的 input/cacheRead（不拿第二个请求或总计覆盖）");
});

test("result 含 usage → emit metrics + done", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"result","subtype":"success","is_error":false,' +
    '"usage":{"input_tokens":100,"output_tokens":50,"cache_read_input_tokens":12,"cache_creation_input_tokens":10},' +
    '"total_cost_usd":0.02}\n',
  );
  // metrics 在 done 之前
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "metrics");
  assert.equal(events[0].tokens.input, 100);
  assert.equal(events[0].tokens.output, 50);
  assert.equal(events[0].tokens.cacheRead, 12);
  assert.equal(events[0].tokens.cacheWrite, 10);
  assert.equal(events[0].tokens.reasoning, undefined,
    "Claude cache creation tokens are not reasoning tokens");
  assert.equal(events[0].costUsd, 0.02);
  assert.equal(events[1].kind, "done");
  assert.equal(events[1].reason, "completed");
});

test("result 无 usage → 只 emit done（不崩溃）", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed('{"type":"result","subtype":"success","is_error":false}\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "done");
});

// ===== M6-3: 证据链提取 =====

test("M6-3: Bash 工具 → command 事件，含 command 文本", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_1","name":"Bash","input":{"command":"npm test"}}]}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "command");
  assert.equal(events[0].command, "npm test");
  assert.equal(events[0].toolCallId, "tu_1");
  assert.ok(!("exitCode" in events[0]), "Bash 无退出码时不带 exitCode");
});

test("Windows 命令工具（PowerShell/Cmd）也 → command 事件（不只认 Bash）", () => {
  // 真实捕获（DeepSeek via claude-code，2026-06-24）：Windows 上 claude-code 暴露的是
  // PowerShell 工具而非 Bash，input 字段同为 command。原 parser 只认 name==="Bash"，
  // PowerShell 命令掉到通用 toolUse → commandsPassed 认证永远找不到命令 → 误判能力缺失。
  // 这是认证 draft-only 误判的根因（不是模型不会跑命令）。
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_ps","name":"PowerShell","input":{"command":"node --version","description":"Check Node version"}}]}}\n'
    + '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_cmd","name":"Cmd","input":{"command":"dir"}}]}}\n',
  );
  const cmds = events.filter((e) => e.kind === "command");
  assert.equal(cmds.length, 2, "PowerShell + Cmd 都应识别为 command 事件");
  assert.equal(cmds[0].command, "node --version", "PowerShell command 文本应保留");
  assert.equal(cmds[1].command, "dir", "Cmd command 文本应保留");
});

test("M12-4B-A: Write 工具先发 write_intent，不提前发 file_written", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_2","name":"Write","input":{"file_path":"src/result.js","content":"x"}}]}}\n',
  );
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    kind: "write_intent",
    path: "src/result.js",
    toolCallId: "tu_2",
    correlationStatus: "tracked",
  });
});

test("M12-4B-A: Edit / MultiEdit 工具先发 write_intent", () => {
  const p = new ClaudeStreamParser();
  const events1 = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_3","name":"Edit","input":{"file_path":"a.js"}}]}}\n',
  );
  assert.deepEqual(events1[0], {
    kind: "write_intent",
    path: "a.js",
    toolCallId: "tu_3",
    correlationStatus: "tracked",
  });

  p.flush();
  const events2 = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_4","name":"MultiEdit","input":{"file_path":"b.js"}}]}}\n',
  );
  assert.deepEqual(events2[0], {
    kind: "write_intent",
    path: "b.js",
    toolCallId: "tu_4",
    correlationStatus: "tracked",
  });
});

test("M12-4B-B: matching successful write result confirms file_written exactly once", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"write_ok","name":"Write","input":{"file_path":"src/new.js","content":"x"}}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_ok","content":"created","is_error":false}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_ok","content":"duplicate","is_error":false}]}}\n',
  );
  assert.deepEqual(events.map((event) => event.kind), [
    "write_intent",
    "tool_result",
    "file_written",
    "tool_result",
  ]);
  assert.deepEqual(
    events.filter((event) => event.kind === "file_written"),
    [{ kind: "file_written", path: "src/new.js", toolCallId: "write_ok" }],
  );
});

test("M12-4B-B: failed and mismatched results never confirm file_written", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"write_fail","name":"Write","input":{"file_path":"src/fail.js"}}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"unknown_id","content":"ok","is_error":false}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_fail","content":"denied","is_error":true}]}}\n',
  );
  assert.equal(events.filter((event) => event.kind === "file_written").length, 0);
  assert.equal(events.filter((event) => event.kind === "tool_result").length, 2);
});

test("M12-4B-B: omitted is_error preserves success compatibility and confirms exactly once", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"write_omitted","name":"Write","input":{"file_path":"src/omitted.js"}}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_omitted","content":"created"}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_omitted","content":"duplicate"}]}}\n',
  );
  assert.deepEqual(
    events.filter((event) => event.kind === "file_written"),
    [{ kind: "file_written", path: "src/omitted.js", toolCallId: "write_omitted" }],
  );
  assert.deepEqual(
    events.filter((event) => event.kind === "tool_result").map((event) => event.isError),
    [false, false],
  );
});

test("M12-4B-B: missing and duplicate call ids expose bounded unconfirmable statuses", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Write","input":{"file_path":"missing.js"}}]}}\n'
    + '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"duplicate","name":"Write","input":{"file_path":"first.js"}}]}}\n'
    + '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"duplicate","name":"Edit","input":{"file_path":"second.js"}}]}}\n',
  );
  assert.deepEqual(
    events.map((event) => ({
      toolCallId: event.toolCallId,
      correlationStatus: event.correlationStatus,
    })),
    [
      { toolCallId: "unknown", correlationStatus: "missing_tool_call_id" },
      { toolCallId: "duplicate", correlationStatus: "tracked" },
      { toolCallId: "duplicate", correlationStatus: "duplicate_tool_call_id" },
    ],
  );
});

test("M12-4B-B: two open write intents correlate out of order", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":['
    + '{"type":"tool_use","id":"write_a","name":"Write","input":{"file_path":"a.js"}},'
    + '{"type":"tool_use","id":"write_b","name":"Edit","input":{"file_path":"b.js"}}'
    + ']}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_b","content":"ok","is_error":false}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_a","content":"ok","is_error":false}]}}\n',
  );
  assert.deepEqual(
    events.filter((event) => event.kind === "file_written").map((event) => ({
      path: event.path,
      toolCallId: event.toolCallId,
    })),
    [
      { path: "b.js", toolCallId: "write_b" },
      { path: "a.js", toolCallId: "write_a" },
    ],
  );
});

test("M12-4B-B: pending write correlation is capped at 256 entries", () => {
  const p = new ClaudeStreamParser();
  const intents = Array.from({ length: 257 }, (_, index) => (
    `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"write_${index}","name":"Write","input":{"file_path":"file_${index}.js"}}]}}`
  ));
  const results = Array.from({ length: 257 }, (_, index) => (
    `{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"write_${index}","content":"ok","is_error":false}]}}`
  ));
  const events = p.feed(`${[...intents, ...results].join("\n")}\n`);
  const intentEvents = events.filter((event) => event.kind === "write_intent");
  assert.equal(intentEvents[255].correlationStatus, "tracked");
  assert.equal(intentEvents[256].correlationStatus, "pending_limit");
  const confirmed = events.filter((event) => event.kind === "file_written");
  assert.equal(confirmed.length, 256);
  assert.equal(confirmed[0].path, "file_0.js");
  assert.equal(confirmed[0].toolCallId, "write_0");
  assert.equal(confirmed.at(-1).path, "file_255.js");
  assert.equal(confirmed.at(-1).toolCallId, "write_255");
});

test("M6-3: 其它工具（如 Grep）→ tool_use 事件", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_5","name":"Grep","input":{"pattern":"TODO"}}]}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "tool_use");
  assert.equal(events[0].tool, "Grep");
  assert.deepEqual(events[0].input, { pattern: "TODO" });
});

test("M6-3: text + tool_use 混合 → message + 证据都 emit，不丢", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[' +
    '{"type":"text","text":"running tests"},' +
    '{"type":"tool_use","id":"tu_6","name":"Bash","input":{"command":"npm test"}}' +
    ']}}\n',
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "message");
  assert.equal(events[0].role, "assistant");
  assert.equal(events[1].kind, "command");
  assert.equal(events[1].command, "npm test");
});

test("M6-3: user 消息的 tool_result(is_error:true) → toolResultEvent", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"command not found","is_error":true}]}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "tool_result");
  assert.equal(events[0].tool, "tu_1");
  assert.equal(events[0].isError, true);
});

test("M6-3: user 消息的 tool_result(is_error:false) → toolResultEvent", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_2","content":"ok","is_error":false}]}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].isError, false);
});

test("M6-3: Bash 工具无 input.command 字段 → 忽略（不崩）", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_7","name":"Bash","input":{}}]}}\n',
  );
  assert.deepEqual(events, []);
});

test("M6-3: Write 工具无 file_path → 忽略（不崩）", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_8","name":"Write","input":{}}]}}\n',
  );
  assert.deepEqual(events, []);
});

// ---------------------------------------------------------------------------
// M12-21: completed-empty truth — result.result fallback recovery.
//
// Production fact: a provider runtime may reach a successful `result` event
// carrying the worker's final answer ONLY in `result.result` (no streamed
// assistant text). Without recovery, that text is lost → the run looks empty
// → a Lead can mistake a worker that produced real output for completed-empty.
//
// Contract:
//   - On a successful result event with NON-BLANK `result.result` AND no
//     identical assistant text already emitted, emit EXACTLY ONE assistant
//     message BEFORE done(completed).
//   - If identical assistant text was already streamed, do NOT duplicate.
//   - Blank/whitespace-only `result.result` emits NO fallback message.
//   - Normal metrics/error/done are preserved.
// ---------------------------------------------------------------------------

test("M12-21: result success with non-blank result + no prior assistant → emit one assistant message before done", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"system","subtype":"init"}\n'
    + '{"type":"result","subtype":"success","is_error":false,"result":"final answer"}\n',
  );
  const messages = events.filter((e) => e.kind === "message");
  const doneIdx = events.findIndex((e) => e.kind === "done");
  const msgIdx = events.findIndex((e) => e.kind === "message");
  assert.equal(messages.length, 1, "exactly one fallback assistant message");
  assert.equal(messages[0].role, "assistant");
  assert.deepEqual(messages[0].parts, [{ type: "text", text: "final answer" }]);
  assert.ok(msgIdx !== -1 && doneIdx !== -1 && msgIdx < doneIdx, "fallback message precedes done");
});

test("M12-21: result with usage + non-blank result + no prior assistant → metrics then message then done", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"result","subtype":"success","is_error":false,' +
    '"usage":{"input_tokens":10,"output_tokens":5},' +
    '"result":"recovered"}\n',
  );
  assert.deepEqual(events.map((e) => e.kind), ["metrics", "message", "done"]);
  assert.equal(events[1].role, "assistant");
  assert.deepEqual(events[1].parts, [{ type: "text", text: "recovered" }]);
});

test("M12-21: result.result identical to already-streamed assistant text → NOT duplicated", () => {
  // The worker streamed "Hello!" then the result event repeats "Hello!".
  // The fallback must NOT emit a second assistant message.
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hello!"}]}}\n'
    + '{"type":"result","subtype":"success","is_error":false,"result":"Hello!"}\n',
  );
  const messages = events.filter((e) => e.kind === "message");
  assert.equal(messages.length, 1, "identical result text must not duplicate the streamed message");
  assert.equal(messages[0].parts[0].text, "Hello!");
});

test("M12-21: blank / whitespace-only result.result → NO fallback assistant message", () => {
  const p = new ClaudeStreamParser();
  const blank = p.feed('{"type":"result","subtype":"success","is_error":false,"result":"   "}\n');
  assert.equal(blank.filter((e) => e.kind === "message").length, 0, "whitespace result emits no message");
  assert.equal(blank.at(-1).kind, "done");
  assert.equal(blank.at(-1).reason, "completed");

  const empty = p.feed('{"type":"result","subtype":"success","is_error":false,"result":""}\n');
  assert.equal(empty.filter((e) => e.kind === "message").length, 0, "empty result emits no message");

  const missing = p.feed('{"type":"result","subtype":"success","is_error":false}\n');
  assert.equal(missing.filter((e) => e.kind === "message").length, 0, "missing result emits no message");
});

test("M12-21: error result with result text → done(failed), NO fallback assistant message", () => {
  // The fallback is for SUCCESSFUL completions only. An error result must keep
  // routing to done(failed) and must not invent a recovered assistant message.
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"result","subtype":"error","is_error":true,"result":"boom details"}\n',
  );
  assert.equal(events.filter((e) => e.kind === "message").length, 0);
  assert.equal(events.at(-1).kind, "done");
  assert.equal(events.at(-1).reason, "failed");
});

// 决定 0114：续修目标会话不存在（真实 CLI result 形状）→ 固定句 done(failed)，
// provider errors 原文里的 opaque uuid 绝不进事件流。
test("0114: result.errors 含 No conversation found → done(failed) 固定句，不回显 uuid", () => {
  const uuid = "7f3c2b1a-9d8e-4f6a-8b5c-1d2e3f4a5b6c";
  const p = new ClaudeStreamParser();
  const events = p.feed(JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    duration_ms: 2,
    num_turns: 1,
    total_cost_usd: 0,
    errors: [`No conversation found with session ID: ${uuid}`],
  }) + "\n");
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  assert.equal(done.error, PROVIDER_SESSION_NOT_FOUND_ERROR, "固定句（可被诊断按前缀识别）");
  assert.ok(!JSON.stringify(events).includes(uuid), "opaque uuid 永不进事件流");
  assert.ok(!/No conversation found/.test(done.error), "provider 原文不回显");
});

test("0114: 同一句只出现在错误帧的 result.result（无 errors）也按固定句失败", () => {
  const uuid = "7f3c2b1a-9d8e-4f6a-8b5c-1d2e3f4a5b6c";
  const p = new ClaudeStreamParser();
  const events = p.feed(JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: true,
    result: `No conversation found with session ID: ${uuid}`,
  }) + "\n");
  assert.equal(events.at(-1).kind, "done");
  assert.equal(events.at(-1).reason, "failed");
  assert.equal(events.at(-1).error, PROVIDER_SESSION_NOT_FOUND_ERROR);
  assert.ok(!JSON.stringify(events).includes(uuid));
});

// 会审 opus 反例（决定 0114）：成功的 result 正文恰好提到这句原文，也不得被
// 判成 provider 会话不存在——成功就是成功。
test("0114: success result 正文含 No conversation found → 仍是 completed", () => {
  const uuid = "7f3c2b1a-9d8e-4f6a-8b5c-1d2e3f4a5b6c";
  const p = new ClaudeStreamParser();
  const events = p.feed(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: `For reference the provider says: No conversation found with session ID: ${uuid}`,
  }) + "\n");
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "completed", "成功帧不因正文提到该句而失败");
  assert.ok(!events.some((e) => e.kind === "done" && e.reason === "failed"));
  assert.equal(events.some((e) => e.error === PROVIDER_SESSION_NOT_FOUND_ERROR), false);
});

test("0114: is_error:false 但 subtype 以 error 开头的 errors 原文 → 仍按固定句失败", () => {
  const uuid = "7f3c2b1a-9d8e-4f6a-8b5c-1d2e3f4a5b6c";
  const p = new ClaudeStreamParser();
  const events = p.feed(JSON.stringify({
    type: "result",
    subtype: "error_during_execution",
    is_error: false,
    errors: [`No conversation found with session ID: ${uuid}`],
  }) + "\n");
  assert.equal(events.at(-1).kind, "done");
  assert.equal(events.at(-1).reason, "failed");
  assert.equal(events.at(-1).error, PROVIDER_SESSION_NOT_FOUND_ERROR);
  assert.ok(!JSON.stringify(events).includes(uuid));
});

// ---------------------------------------------------------------------------
// b194: 后台子代理/后台任务没做完时，不得把这一轮判成运行完成。
//
// 生产实测（claude-code 2.1.330，WAO 的 `-p --input-format stream-json
// --replay-user-messages`，stdin 一直开着以支持在途纠偏）：CLI 在**每一轮**结束都发
// 一个 result 帧，哪怕它自己的后台子代理还在跑；后台任务做完后 CLI 自己开新一轮、
// 再发新的 result。旧解析器见第一个 success result 就发 done(completed)——worker 只
// 说了句"已启动"，交付就被打包，三个子代理的改动没进去（65 个测试红）。
// `system/background_tasks_changed.tasks` 是**当前**仍在跑的后台任务全集（前台子代理
// 与前台 Bash 不出现），`[]` = 全做完。从未收到这种帧的运行（stdin 关闭的普通 -p 模式
// CLI 自己会等后台任务）行为完全不变。
// ---------------------------------------------------------------------------

const bgTasksFrame = (tasks) => JSON.stringify({
  type: "system",
  subtype: "background_tasks_changed",
  tasks,
}) + "\n";
const bgTask = (id) => ({
  task_id: id,
  run_id: `r_${id}`,
  task_type: "local_agent",
  subagent_type: "general-purpose",
  description: "edit the failing tests",
});

test("b194: 后台任务未做完时的 success result 不发 done；列表清空后的 result 才收口", () => {
  const p = new ClaudeStreamParser();
  const pending = p.feed(
    '{"type":"system","subtype":"init"}\n'
    + bgTasksFrame([bgTask("a1")])
    + '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"LAUNCHED"}]}}\n'
    + '{"type":"result","subtype":"success","is_error":false,"result":"LAUNCHED",'
    + '"usage":{"input_tokens":10,"output_tokens":5}}\n'
    + bgTasksFrame([bgTask("a1"), bgTask("a2")])
    + '{"type":"result","subtype":"success","is_error":false,"result":"two subagents still working",'
    + '"usage":{"input_tokens":20,"output_tokens":7}}\n',
  );
  // init + 已流式发出的 "LAUNCHED" + 两个 result 各自的 metrics（第二个 result 的正文
  // 没流式发过，M12-21 补发规则照旧在 metrics 之后补一条 assistant message）。
  assert.deepEqual(pending.map((e) => e.kind), [
    "runtime_activity",
    "message",
    "metrics",
    "metrics",
    "message",
  ]);
  assert.equal(pending.filter((e) => e.kind === "done").length, 0, "还有后台任务时绝不发 done");
  assert.ok(!JSON.stringify(pending).includes("task_id"), "后台任务帧零载荷：task id 不进事件流");
  assert.ok(!JSON.stringify(pending).includes("edit the failing tests"), "后台任务描述是 worker 文本，不进事件流");

  const drained = p.feed(
    bgTasksFrame([])
    + '{"type":"result","subtype":"success","is_error":false,"result":"All three subagents have finished",'
    + '"usage":{"input_tokens":30,"output_tokens":9}}\n',
  );
  assert.deepEqual(drained.map((e) => e.kind), ["metrics", "message", "done"]);
  assert.equal(drained.at(-1).reason, "completed");
  assert.equal(pending.concat(drained).filter((e) => e.kind === "done").length, 1,
    "整个运行只在最后收口一次");
});

test("b194: 从未收到 background_tasks_changed 的运行行为完全不变", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    '{"type":"system","subtype":"init"}\n'
    + '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Hello!"}]}}\n'
    + '{"type":"result","subtype":"success","is_error":false,"result":"Hello!",'
    + '"usage":{"input_tokens":100,"output_tokens":50}}\n',
  );
  assert.deepEqual(events.map((e) => e.kind), ["runtime_activity", "message", "metrics", "done"]);
  assert.equal(events.at(-1).reason, "completed");
});

test("b194: 只见过空列表（tasks: []）的运行照旧在第一个 success result 收口", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    bgTasksFrame([])
    + '{"type":"result","subtype":"success","is_error":false,"result":"done"}\n',
  );
  assert.deepEqual(events.map((e) => e.kind), ["message", "done"]);
  assert.equal(events.at(-1).reason, "completed");
});

test("b194: 后台任务未做完时的出错 result 仍立即收口为 failed", () => {
  const p = new ClaudeStreamParser();
  const generic = p.feed(
    bgTasksFrame([bgTask("a1")])
    + '{"type":"result","subtype":"error","is_error":true,"result":"boom",'
    + '"usage":{"input_tokens":10,"output_tokens":1}}\n',
  );
  assert.deepEqual(generic.map((e) => e.kind), ["metrics", "done"]);
  assert.equal(generic.at(-1).reason, "failed");

  // 0114：会话不存在仍走固定句，UUID 不进事件流。
  const uuid = "7f3c2b1a-9d8e-4f6a-8b5c-1d2e3f4a5b6c";
  const sessionGone = p.feed(
    bgTasksFrame([bgTask("a2")])
    + JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [`No conversation found with session ID: ${uuid}`],
    }) + "\n",
  );
  assert.equal(sessionGone.at(-1).kind, "done");
  assert.equal(sessionGone.at(-1).reason, "failed");
  assert.equal(sessionGone.at(-1).error, PROVIDER_SESSION_NOT_FOUND_ERROR);
  assert.ok(!JSON.stringify(sessionGone).includes(uuid));
});

test("b194: 被扣住的每个 result 的 metrics 都照发，done 只出现在最后一个 result", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    bgTasksFrame([bgTask("a1")])
    + '{"type":"result","subtype":"success","is_error":false,'
    + '"usage":{"input_tokens":10,"output_tokens":1},"total_cost_usd":0.01}\n'
    + bgTasksFrame([bgTask("a1")])
    + '{"type":"result","subtype":"success","is_error":false,'
    + '"usage":{"input_tokens":20,"output_tokens":2}}\n'
    + bgTasksFrame([])
    + '{"type":"result","subtype":"success","is_error":false,'
    + '"usage":{"input_tokens":30,"output_tokens":3}}\n',
  );
  const metrics = events.filter((e) => e.kind === "metrics");
  assert.deepEqual(metrics.map((m) => m.tokens.input), [10, 20, 30]);
  assert.equal(metrics[0].costUsd, 0.01);
  assert.deepEqual(events.filter((e) => e.kind === "done").map((e) => e.reason), ["completed"]);
  assert.equal(events.at(-1).kind, "done");
});

test("b194: 畸形的 background_tasks_changed 帧不放掉已记录的 pending 集合", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    bgTasksFrame([bgTask("a1")])
    + '{"type":"system","subtype":"background_tasks_changed"}\n'
    + '{"type":"system","subtype":"background_tasks_changed","tasks":"not-an-array"}\n'
    + '{"type":"result","subtype":"success","is_error":false,"result":"still waiting"}\n',
  );
  assert.equal(events.filter((e) => e.kind === "done").length, 0,
    "缺 tasks / tasks 非数组的帧不改变已知状态（扣住完成可恢复，放过去会重演 b194）");
});

test("b194: 扣住的完成不在流结束处伪造——解析器 flush 不补 done", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(
    bgTasksFrame([bgTask("a1")])
    + '{"type":"result","subtype":"success","is_error":false,"result":"working"}\n',
  );
  assert.equal(events.filter((e) => e.kind === "done").length, 0);
  assert.deepEqual(p.flush(), [], "解析器不伪造完成；进程退出后由共享退出码兜底收口");
});

// ---------------------------------------------------------------------------
// b197: 续接时 CLI 先发一个"没有任何模型回合"的 success result（num_turns: 0），
// 之后才处理新提示词——它不能当回合结束收口。
//
// 生产实测（claude-code 2.1.330，`claude --resume <会话>` + `-p --input-format
// stream-json --replay-user-messages`；父会话的三个后台子代理在第一个 result 后被
// 强杀，5 秒后写入新提示词）：
//   1.6s system/task_notification ×3（父会话被打断的后台任务补发通知）
//   1.8s system/init
//   1.8s result/success  result=""  usage 0/0  num_turns=0  is_error=false
//   2.2s system/init
//   5.0s user isReplay:true（WAO 写入的新提示词的回显）
//   ...  assistant / tool_use / tool_result（真正干活）
//   13.6s result/success result="DONE: ..." usage 6/639 num_turns=3
// 旧解析器在 1.8s 那个空 result 就发 done(completed)——运行 3 秒以 completed_empty
// 收口，交付打包出一棵与父交付相同的树（b197）。
// 只扣"数字 0"：num_turns 缺失或非数字时行为不变；出错帧不受影响。
// 若进程只发了这种空回合就退出，共享退出兜底（exit 0 → completed /
// completed_empty）照旧收口（解析器不伪造完成——见上面 b194 的 flush 用例）。
// ---------------------------------------------------------------------------

const zeroTurnResult = (over = {}) => JSON.stringify({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "",
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0 },
  ...over,
}) + "\n";

test("b197: 续接帧序列——空回合 result 不收口，真实 result 只在最后收口一次", () => {
  const p = new ClaudeStreamParser();
  const uuid = "3f1c2b4a-5d6e-4f70-8a91-b2c3d4e5f607";
  const events = p.feed(
    '{"type":"system","subtype":"task_notification","task_id":"old-a1"}\n'
    + '{"type":"system","subtype":"task_notification","task_id":"old-a2"}\n'
    + '{"type":"system","subtype":"task_notification","task_id":"old-a3"}\n'
    + '{"type":"system","subtype":"init","session_id":"abc"}\n'
    + zeroTurnResult()
    + '{"type":"system","subtype":"init","session_id":"abc"}\n'
    + JSON.stringify({
      type: "user",
      uuid,
      isReplay: true,
      message: { role: "user", content: [{ type: "text", text: "new prompt" }] },
    }) + "\n"
    + '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"DONE: fix applied"}]}}\n'
    + '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"ok","is_error":false}]}}\n'
    + JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "DONE: fix applied",
      num_turns: 3,
      usage: { input_tokens: 6, output_tokens: 639 },
    }) + "\n",
  );
  // 三个 task_notification 是未知 system 子类型（忽略）；空回合只有 metrics。
  assert.deepEqual(events.map((e) => e.kind), [
    "runtime_activity",       // init
    "metrics",                // 空回合 result（0/0）
    "runtime_activity",       // 第二个 init
    "correction_acknowledged", // 新提示词回显
    "message",                // assistant 真正干活
    "tool_result",            // tool_result 证据
    "metrics",                // 真实 result 的用量
    "done",                   // 唯一的收口
  ]);
  assert.equal(events[1].tokens.input, 0);
  assert.equal(events[1].tokens.output, 0);
  assert.equal(events[6].tokens.input, 6);
  assert.equal(events[6].tokens.output, 639);
  assert.equal(events.filter((e) => e.kind === "done").length, 1, "空回合不额外产生 done");
  assert.equal(events.at(-1).reason, "completed");
  assert.equal(events.at(-1).marker, undefined, "真实 result 收口不带 completed_empty");
  assert.ok(!JSON.stringify(events).includes("old-a1"), "后台任务补发通知零载荷");
});

test("b197: 单独一个 num_turns: 0 的 success result 不发 done（也不走 M12-21 补发）", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(zeroTurnResult());
  assert.deepEqual(events.map((e) => e.kind), ["metrics"], "只有 metrics（全 0），没有 done");
  // 即使正文非空也不补发 assistant 消息：零回合的正文不是模型回答（真实帧是空串）。
  const withText = p.feed(zeroTurnResult({ result: "no model turn happened" }));
  assert.deepEqual(withText.map((e) => e.kind), ["metrics"], "零回合跳过 M12-21 正文补发");
  assert.deepEqual(p.flush(), [], "解析器不伪造完成；进程退出后由共享退出码兜底收口");
});

test("b197: num_turns 缺失或非数字时行为不变", () => {
  const cases = [
    { label: "缺失", frame: { result: "Hello!" } },
    { label: "字符串 \"0\"", frame: { result: "Hello!", num_turns: "0" } },
    { label: "null", frame: { result: "Hello!", num_turns: null } },
    { label: "1", frame: { result: "Hello!", num_turns: 1 } },
  ];
  for (const { label, frame } of cases) {
    const p = new ClaudeStreamParser();
    const events = p.feed(JSON.stringify({
      type: "result", subtype: "success", is_error: false, ...frame,
    }) + "\n");
    assert.equal(events.filter((e) => e.kind === "done").length, 1, `${label}：照旧收口`);
    assert.equal(events.at(-1).reason, "completed", `${label}：completed`);
  }
});

test("b197: 出错帧不受影响——num_turns: 0 的出错帧仍按原路收口", () => {
  const p = new ClaudeStreamParser();
  const events = p.feed(JSON.stringify({
    type: "result", subtype: "error", is_error: true, result: "boom", num_turns: 0,
    usage: { input_tokens: 1, output_tokens: 0 },
  }) + "\n");
  assert.deepEqual(events.map((e) => e.kind), ["metrics", "done"]);
  assert.equal(events.at(-1).reason, "failed");

  // is_error 为 false、subtype 以 error 开头的旧形状（见 0114 的 isErrorResultFrame）：
  // 本规则不碰它，行为与改动前一致（success 分支照旧 done(completed)）。
  const legacyErrorShape = new ClaudeStreamParser();
  const legacy = legacyErrorShape.feed(JSON.stringify({
    type: "result", subtype: "error_during_execution", is_error: false, result: "", num_turns: 0,
  }) + "\n");
  assert.deepEqual(legacy.map((e) => e.kind), ["done"]);
  assert.equal(legacy.at(-1).reason, "completed", "出错形状的帧不受零回合规则改写");
});

test("b197 + b194 叠加：后台任务未做完时零回合 result 也不收口，做完后的真实 result 才收口", () => {
  const p = new ClaudeStreamParser();
  const pending = p.feed(
    bgTasksFrame([bgTask("a1")])
    + zeroTurnResult()
    + '{"type":"result","subtype":"success","is_error":false,"result":"still working",'
    + '"num_turns":2,"usage":{"input_tokens":10,"output_tokens":2}}\n',
  );
  assert.equal(pending.filter((e) => e.kind === "done").length, 0,
    "零回合 result 不清 pending、也不收口；有正文的 result 仍按 b194 扣住");
  // 任务列表清空后，零回合 result 依旧不算收口——只有真实回合的 result 才收口。
  const stillHeld = p.feed(bgTasksFrame([]) + zeroTurnResult());
  assert.equal(stillHeld.filter((e) => e.kind === "done").length, 0, "零回合 result 在任何 pending 状态下都不收口");
  const drained = p.feed('{"type":"result","subtype":"success","is_error":false,"result":"DONE",'
    + '"num_turns":3,"usage":{"input_tokens":30,"output_tokens":9}}\n');
  assert.deepEqual(drained.map((e) => e.kind), ["metrics", "message", "done"]);
  assert.equal(drained.at(-1).reason, "completed");
  assert.equal(pending.concat(stillHeld, drained).filter((e) => e.kind === "done").length, 1,
    "整个运行只在真实 result 处收口一次");
});
