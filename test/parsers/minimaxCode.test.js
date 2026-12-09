// test/parsers/minimaxCode.test.js
//
// `minimax-code` backend（MiniMax 官方 CLI「MiniMax Code」，`@minimax-ai/code`）的
// stream-json 解析器单测。fixture 取自 Lead 在 0.8.7 上的两轮真实
// `--output-format stream-json` 事件流（已精简；绝对路径换成占位路径
// `D:/wao-fixture/worktree`，仓库内不得出现探针机器路径）：
//   - probe1-stream.jsonl：写文件（成功）+ 跑 git status；
//   - probe6-write-fail-edit.jsonl：工作树内写目录失败（真实终态 `status: 3`，output 带
//     EISDIR + `ptc_child.record.is_error`）与 `edit` 成功（`input.file_path` 绝对路径）。
// 另有一条**合成**流 `synthetic-turn-failed-402.jsonl`：402 报错原文来自任务书记录，
// 没有对应的 stream-json 探针，事件形状未证实（只用来钉"失败原话 → 归类"这条映射）。
//
// 契约（src/backends/parsers/minimaxCode.js 文件头）：
//   session.started                          → runtime_activity("initialized")
//   item.* reasoning                         → 增量采样 runtime_activity("streaming")；completed 落 thinking
//   item.* agent_message completed           → assistant message（正文以 completed.content 为准）
//   tool_call write/edit（父 run_code 的子调用）→ started/updated 带 input 时 write_intent(tracked)；
//                                              终态成功（status 2）file_written（同一 toolCallId）；
//                                              终态失败（status ≠ 2 或 output 带错误）用
//                                              tool_result(isError=true) 收口意图，绝不发 file_written
//   tool_call bash                           → 终态 command（带 wire 上的数值退出码）
//   turn.completed                           → metrics + done(completed)
//   turn.failed                              → done(failed)，原话交给失败兜底（provider_capacity 归类）
//   未知事件类型 / 未知 item 类型 / 非 JSON 行 → 安全跳过，不抛
//
// 纯组：只喂 fixture 与内存字符串，零进程、零网络、零 token。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { MinimaxCodeParser } from "../../src/backends/parsers/minimaxCode.js";
import { providerCapacityCodeOfText } from "../../src/diagnosis.js";

const STREAM_FIXTURE = "test/fixtures/minimax-code/probe1-stream.jsonl";
const WRITE_FAIL_EDIT_FIXTURE = "test/fixtures/minimax-code/probe6-write-fail-edit.jsonl";
const SYNTHETIC_FAILED_FIXTURE = "test/fixtures/minimax-code/synthetic-turn-failed-402.jsonl";

const readFixture = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

const SESSION_ID = "mvs_b3d83576e0aa4510bb2c32eea337526d";
const WRITE_TOOL_CALL_ID = "5e89f6c5-5994-4876-8512-e2fafa7110cd";
const BASH_TOOL_CALL_ID = "41ae7d9a-883d-4841-8930-f5983f752138";
const FINAL_ANSWER = "done\n\nCreated [notes/first.txt](D:/wao-fixture/worktree/notes/first.txt) "
  + "with the single line `codeword=JADE-77`; `git status --short` output was `?? notes/`.";

// probe6：真实 status 3 的失败写 + 真实 edit 成功。
const FAILED_WRITE_ID = "203ccbb7-6bb5-4b10-85f4-5b88c11ec849";
const EDIT_ID = "5052533b-dedf-4cf2-b19f-72fd7a615ab3";
const EDIT_ABS_PATH = "D:\\wao-fixture\\worktree\\README.md";
const FAILEDIT_SESSION_ID = "mvs_e9c3815ed93341409f185806c1a5d9e7";

function feedWhole(text) {
  const parser = new MinimaxCodeParser();
  const events = parser.feed(text);
  return { parser, events: [...events, ...parser.flush()] };
}

function frame(obj) {
  return `${JSON.stringify(obj)}\n`;
}

test("minimax-code 事件流（probe1）：消息 / 写入意图 + file_written / 命令 / metrics / 会话 id", () => {
  const { parser, events } = feedWhole(readFixture(STREAM_FIXTURE));

  // 启动体征：session.started → payload-free initialized。
  assert.deepEqual(events[0], { kind: "runtime_activity", status: "initialized" });

  // 助手正文：以 completed 的 content 为准（增量 contentDelta 不拼、不重复）。
  const messages = events.filter((ev) => ev.kind === "message");
  assert.equal(messages.length, 1, "恰好一条 assistant 消息（completed.content 为准，增量帧不 emit）");
  assert.equal(messages[0].role, "assistant");
  assert.deepEqual(messages[0].parts, [{ type: "text", text: FINAL_ANSWER }]);

  // 写入：意图（started 时拿得到 input.path）+ 完成事实（终态 status 2）各一条，同一 toolCallId。
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.equal(intents.length, 1, "同一子调用只发一次写入意图（updated 重复帧不重发）");
  assert.deepEqual(intents[0], {
    kind: "write_intent",
    path: "notes/first.txt",
    toolCallId: WRITE_TOOL_CALL_ID,
    correlationStatus: "tracked",
  });
  const written = events.filter((ev) => ev.kind === "file_written");
  assert.equal(written.length, 1, "updated 与 completed 的终态帧只产出一条 file_written（去重）");
  assert.deepEqual(written[0], { kind: "file_written", path: "notes/first.txt", toolCallId: WRITE_TOOL_CALL_ID });
  assert.equal(events.filter((ev) => ev.kind === "tool_result").length, 0, "成功写入不需要失败收口");

  // 命令：bash 子调用终态 → command（wire 原生数值退出码），同样只一条。
  const commands = events.filter((ev) => ev.kind === "command");
  assert.equal(commands.length, 1, "updated 与 completed 的终态帧只产出一条 command（去重）");
  assert.equal(commands[0].command, "git status --short");
  assert.equal(commands[0].exitCode, 0);
  assert.equal(commands[0].toolCallId, BASH_TOOL_CALL_ID);

  // 用量：turn.completed.usage → metrics（本运行口径；input 不含 cacheRead，见后端 inputIncludesCacheRead=false）。
  const metrics = events.filter((ev) => ev.kind === "metrics");
  assert.equal(metrics.length, 1);
  assert.deepEqual(metrics[0].tokens, { input: 18535, output: 716, cacheRead: 25384 });

  // 生命体征：reasoning 增量采样落 streaming（有界、无载荷）；completed reasoning 落 thinking 且不带内容。
  assert.ok(events.some((ev) => ev.kind === "runtime_activity" && ev.status === "streaming"),
    "reasoning/tool_call 增量帧至少采样一条 streaming 体征");
  const thinking = events.filter((ev) => ev.kind === "thinking");
  assert.equal(thinking.length, 2, "两个 reasoning item 各落一条 thinking");
  for (const ev of thinking) assert.deepEqual(Object.keys(ev), ["kind"], "thinking 事件不存内容");

  // 收口：turn.completed → done(completed)，exec.completed 不再补一条。
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "completed");

  // 会话 id：运行时可寻址的 provider 会话 id（resume 轮 `--session` 的入参）。
  assert.equal(parser.sessionId(), SESSION_ID);

  // 边界：reasoning 正文、provider 模型名都不跨解析器边界（只落 metrics 数）。
  const serialized = JSON.stringify(events);
  assert.ok(!serialized.includes("The user wants me to create"), "reasoning 正文不落事件");
  assert.ok(!serialized.includes("MiniMax-M4") && !serialized.includes("minimax_api"),
    "wire 上的模型/供应商标识不跨解析器边界");
});

test("minimax-code 事件流（probe6）：写入失败用 tool_result(isError) 收口，不发 file_written；edit 按写文件工具映射", () => {
  const { parser, events } = feedWhole(readFixture(WRITE_FAIL_EDIT_FIXTURE));

  // 写入意图：失败写与 edit 各一条（edit 的路径是绝对路径，原样下发）。
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.deepEqual(
    intents.map((ev) => [ev.toolCallId, ev.path, ev.correlationStatus]),
    [
      [FAILED_WRITE_ID, "notes", "tracked"],
      [EDIT_ID, EDIT_ABS_PATH, "tracked"],
    ],
  );

  // 失败写入：终态 status 3（不是 2）→ 一条 isError 的 tool_result 收口意图，绝不给 file_written。
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.equal(results.length, 1, "只有失败那条产出一条 tool_result（成功写不发失败收口）");
  assert.equal(results[0].tool, FAILED_WRITE_ID, "tool 字段=子调用 id（控制面据此收口同 id 的写意图）");
  assert.equal(results[0].isError, true);
  assert.match(String(results[0].output), /EISDIR/, "失败原话随 tool_result 落盘（脱敏在控制面做）");

  // 只有 edit 成功才发 file_written；失败写不产生任何 file_written。
  const written = events.filter((ev) => ev.kind === "file_written");
  assert.deepEqual(written, [
    { kind: "file_written", path: EDIT_ABS_PATH, toolCallId: EDIT_ID },
  ]);
  assert.ok(!written.some((ev) => ev.path === "notes"), "失败的写入不得变成 file_written 证据");

  // 重复终态帧（updated + completed）只产出一条失败收口 / 一条写入事实。
  assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 2);
  assert.equal(results.length, 1);
  assert.equal(written.length, 1);

  // 读工具（read/run_code）不产证据事件：不把非写工具当写入。
  assert.equal(events.filter((ev) => ev.kind === "command").length, 0, "read/edit 不是命令");
  assert.ok(!intents.some((ev) => ev.path === "README.md" && ev.toolCallId !== EDIT_ID),
    "read 的 input.path 不得被当成写入意图");

  // 助手消息：probe6 有两段（开场说明 + 最终汇报），以各自 completed.content 为准。
  const messages = events.filter((ev) => ev.kind === "message");
  assert.equal(messages.length, 2);
  assert.match(messages.at(-1).parts[0].text, /^Both file operations are done/);
  assert.match(messages.at(-1).parts[0].text, /EISDIR/);

  // 用量：本运行口径；缓存读取单列（input 不含缓存）。probe6 没有缓存写入量。
  const metrics = events.filter((ev) => ev.kind === "metrics");
  assert.deepEqual(metrics[0].tokens, { input: 588, output: 2565, cacheRead: 45072 });

  assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  assert.equal(parser.sessionId(), FAILEDIT_SESSION_ID);
});

test("minimax-code 事件流：跨 chunk 分片喂入与整段喂入事件完全一致（行缓冲）", () => {
  const text = readFixture(STREAM_FIXTURE);
  const whole = feedWhole(text).events;
  const parser = new MinimaxCodeParser();
  const chunked = [];
  for (let i = 0; i < text.length; i += 37) {
    chunked.push(...parser.feed(text.slice(i, i + 37)));
  }
  chunked.push(...parser.flush());
  assert.deepEqual(chunked, whole, "任意分片边界都不改变事件序列");
});

test("minimax-code 失败流（合成形状）：turn.failed + 402 余额不足 → done(failed)，归类 provider_capacity/quota_exhausted", () => {
  const { parser, events } = feedWhole(readFixture(SYNTHETIC_FAILED_FIXTURE));
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1, "turn.failed 与 exec.completed(failed) 只收口一次");
  assert.equal(dones[0].reason, "failed");
  assert.equal(dones[0].error, "upstream error: 402 insufficient balance (1008)",
    "失败原话随 done 交给控制面（脱敏在共享层做）");

  // 解析器保存的失败原话（ProcessBackend 非零退出兜底读它）：
  assert.deepEqual(parser.failureReason(), {
    runtime: "minimax-code",
    message: "upstream error: 402 insufficient balance (1008)",
  });

  // 归类与 WAO 既有闭集对齐：provider 额度类（不是 crash/unknown）。
  assert.equal(providerCapacityCodeOfText(parser.failureReason().message), "quota_exhausted");
});

test("minimax-code 解析器：未知事件类型 / 未知 item 类型 / model.replaced / 非 JSON 行安全跳过，不抛", () => {
  const parser = new MinimaxCodeParser();
  const events = parser.feed([
    '{"type":"future.event.type","sessionId":"mvs_unknown_carrier","payload":{"x":1}}',
    '{"type":"model.replaced","requestedModel":{"providerId":"minimax","modelId":"x"},"model":{"providerId":"minimax_api","modelId":"y"}}',
    '{"type":"item.started","item":{"type":"hologram","contentDelta":"??"}}',
    'this line is not json at all',
    '{"type":"item.updated","item":{"id":"x","type":"tool_call","toolCall":{"id":"x","name":"mystery","status":1}}}',
    '{"type":"turn.completed"}',
  ].join("\n") + "\n");
  const flushed = parser.flush();
  // 未知 tool_call（mystery）只作体征（一次 streaming 采样），不产证据事件；
  // turn.completed 收口（无 usage 时只收口）。
  assert.equal(events.filter((ev) => ev.kind !== "runtime_activity").length, 1,
    "未知事件类型 / model.replaced / 未知 item 类型 / 非 JSON 行都不产事件；未知工具只作体征");
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "completed");
  assert.deepEqual(flushed, []);
  assert.equal(parser.sessionId(), "mvs_unknown_carrier", "运行时广告的会话 id 照常捕获");
});

test("minimax-code 解析器：usage 带缓存写入量就映射（没带就不写该键）", () => {
  const parser = new MinimaxCodeParser();
  const events = parser.feed(frame({
    type: "turn.completed",
    usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 7, cacheWriteTokens: 3, totalTokens: 24 },
  }));
  const metrics = events.filter((ev) => ev.kind === "metrics");
  assert.deepEqual(metrics[0].tokens, { input: 10, output: 4, cacheRead: 7, cacheWrite: 3 });
  const second = new MinimaxCodeParser();
  const noWrite = second.feed(frame({ type: "turn.completed", usage: { inputTokens: 1, outputTokens: 2 } }));
  assert.deepEqual(noWrite.filter((ev) => ev.kind === "metrics")[0].tokens, { input: 1, output: 2 },
    "没有缓存写入量时不伪造该键");
});

test("minimax-code 解析器：write 缺 toolCallId 不伪造关联，重复终态帧不重复 file_written", () => {
  const parser = new MinimaxCodeParser();
  const events = parser.feed([
    frame({ type: "item.started", item: { type: "tool_call", toolCall: { name: "write", status: 1, input: { path: "a.txt" } } } }),
    frame({ type: "item.updated", item: { type: "tool_call", toolCall: { name: "write", status: 2, input: { path: "a.txt" }, output: {} } } }),
    frame({ type: "item.completed", item: { type: "tool_call", toolCall: { name: "write", status: 2, input: { path: "a.txt" }, output: {} } } }),
  ].join(""));
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.equal(intents.length, 1);
  assert.equal(intents[0].correlationStatus, "missing_tool_call_id", "缺 id 时如实标关联缺口");
  const written = events.filter((ev) => ev.kind === "file_written");
  assert.equal(written.length, 1);
  assert.equal(written[0].path, "a.txt");
  assert.ok(!("toolCallId" in written[0]), "没有稳定 id 时不伪造 toolCallId");
});

test("minimax-code 解析器：终态失败的另一形状（status 3 无 output / status 2 但 output 标记错误）同样收口意图", () => {
  for (const failureFrame of [
    // status 3 且没有 output：仍按失败收口，绝不发 file_written。
    { type: "item.completed", item: { type: "tool_call", toolCall: { id: "w1", name: "write", status: 3, input: { path: "b.txt" } } } },
    // status 2 但 output 里子调用记录标了 is_error（防御：失败不一定报 3）。
    {
      type: "item.completed",
      item: {
        type: "tool_call",
        toolCall: {
          id: "w2", name: "write", status: 2, input: { path: "c.txt" },
          output: { content: [{ type: "text", text: "write failed" }], details: { ptc_child: { record: { status: "failed", is_error: true } } } },
        },
      },
    },
  ]) {
    const parser = new MinimaxCodeParser();
    const events = parser.feed(frame({
      type: "item.started",
      item: { type: "tool_call", toolCall: { id: failureFrame.item.toolCall.id, name: "write", status: 1, input: failureFrame.item.toolCall.input } },
    }) + frame(failureFrame));
    assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 1);
    assert.equal(events.filter((ev) => ev.kind === "file_written").length, 0, "失败形状不得产生写入证据");
    const results = events.filter((ev) => ev.kind === "tool_result");
    assert.equal(results.length, 1);
    assert.equal(results[0].isError, true);
  }
});
