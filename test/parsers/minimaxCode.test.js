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
import {
  createSecretRedactor,
  THINKING_TRUNCATION_MARKER,
} from "../../src/secretRedaction.js";
import {
  TOOL_INPUT_TEXT_CAP,
  TOOL_OUTPUT_TEXT_CAP,
  TOOL_OUTPUT_TRUNCATION_SUFFIX,
} from "../../src/runEvent.js";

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
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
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
  // 成功写入不需要失败收口；run_code 是只读外壳工具步，按 tool_use + tool_result 照实记录。
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].tool, "call_function_cz9382hl50n4_1");
  assert.equal(results[0].isError, false);
  const runCode = events.find((ev) => ev.kind === "tool_use" && ev.tool === "run_code");
  assert.ok(runCode, "run_code 只读工具步出 tool_use");
  assert.equal(runCode.input.description, "创建 notes/first.txt 并运行 git status --short");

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
  // 整轮一条 decode：至少一个 item 打开且无工具执行的时间累计——打开区间共 3610 + 3619 = 7229ms，
  // 其中 run_code 执行 [64036,64875] 839ms（覆盖 write/bash 子调用；status 4/5 不执行；回退帧按已见最大值计）
  // → 7229 − 839 = 6390ms。
  assert.deepEqual(events.filter((ev) => ev.kind === "model_request"), [
    { kind: "model_request", basis: "decode", outputTokens: 716, generationMs: 6390, endedAtMs: 1796842270938 },
  ]);

  // 生命体征：reasoning 增量采样落 streaming（有界、无载荷）；completed reasoning 落带正文 thinking。
  assert.ok(events.some((ev) => ev.kind === "runtime_activity" && ev.status === "streaming"),
    "reasoning/tool_call 增量帧至少采样一条 streaming 体征");
  const thinking = events.filter((ev) => ev.kind === "thinking");
  assert.equal(thinking.length, 2, "两个 reasoning item 各落一条 thinking");
  for (const ev of thinking) {
    assert.equal(typeof ev.text, "string");
    assert.ok(ev.text.length > 0, "completed reasoning 的全文落进 thinking 正文");
    assert.equal("signature" in ev, false);
  }
  assert.ok(thinking[0].text.startsWith("The user wants me to create notes/first.txt"),
    "真实样张：第一条 reasoning 正文落进事件");

  // 收口：turn.completed → done(completed)，exec.completed 不再补一条。
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "completed");

  // 会话 id：运行时可寻址的 provider 会话 id（resume 轮 `--session` 的入参）。
  assert.equal(parser.sessionId(), SESSION_ID);

  // 边界：provider 模型名不跨解析器边界（只落 metrics 数）。
  const serialized = JSON.stringify(events);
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
  const failedWriteResults = results.filter((ev) => ev.isError === true);
  assert.equal(failedWriteResults.length, 1, "只有失败那条产出一条失败 tool_result（成功写不发失败收口）");
  assert.equal(failedWriteResults[0].tool, FAILED_WRITE_ID, "tool 字段=子调用 id（控制面据此收口同 id 的写意图）");
  assert.equal(failedWriteResults[0].isError, true);
  assert.match(String(failedWriteResults[0].output), /EISDIR/, "失败原话随 tool_result 落盘（脱敏在控制面做）");

  // 只有 edit 成功才发 file_written；失败写不产生任何 file_written。
  const written = events.filter((ev) => ev.kind === "file_written");
  assert.deepEqual(written, [
    { kind: "file_written", path: EDIT_ABS_PATH, toolCallId: EDIT_ID },
  ]);
  assert.ok(!written.some((ev) => ev.path === "notes"), "失败的写入不得变成 file_written 证据");

  // 重复终态帧（updated + completed）只产出一条失败收口 / 一条写入事实。
  assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 2);
  assert.equal(results.length, 4, "失败写一条 + 三只读工具各一条 tool_result");
  assert.equal(written.length, 1);

  // 读工具（read/run_code）照实记录为 tool_use + tool_result，但不被当成写入：
  // 不产 command、不发写入意图，读到的 README.md 也不得变成 write_intent/file_written。
  assert.equal(events.filter((ev) => ev.kind === "command").length, 0, "read/edit 不是命令");
  assert.ok(!intents.some((ev) => ev.path === "README.md" && ev.toolCallId !== EDIT_ID),
    "read 的 input.path 不得被当成写入意图");
  const readUses = events.filter((ev) => ev.kind === "tool_use" && ev.tool === "read");
  assert.equal(readUses.length, 2, "probe6 的两个 read 调用各出一条 tool_use");
  assert.deepEqual(readUses[0].input, { path: "README.md", limit: 3 }, "输入有界原样保留");
  const readResults = results.filter((ev) => ev.isError === false);
  assert.equal(readResults.length, 3, "两个 read + run_code 各出一条成功 tool_result");
  assert.ok(readResults.some((ev) => ev.tool === "c069220c-79e5-4c45-893b-e20f7d7f292d"));
  assert.ok(readResults.some((ev) => ev.tool === "b43a6df3-7f24-46af-9497-5aacd73ceb7f"));
  assert.ok(!written.some((ev) => ev.path === "README.md"), "read 不产生 file_written（edit 的绝对路径另算）");

  // 第 311 批：思考正文落进事件；超长那条有界截断且保留头尾。
  const thinking = events.filter((ev) => ev.kind === "thinking");
  assert.equal(thinking.length, 2);
  assert.equal(thinking[0].truncated, true);
  assert.ok(thinking[0].text.includes(THINKING_TRUNCATION_MARKER));
  assert.ok(thinking[0].text.startsWith("The user wants me to do three steps"));
  assert.ok(thinking[0].text.length > 4000, "长 reasoning 保留头 1000 + 尾 3000 + 标记");
  assert.ok(thinking[1].text.startsWith("Both steps done."));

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
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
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
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed([
    '{"type":"future.event.type","sessionId":"mvs_unknown_carrier","payload":{"x":1}}',
    '{"type":"model.replaced","requestedModel":{"providerId":"minimax","modelId":"x"},"model":{"providerId":"minimax_api","modelId":"y"}}',
    '{"type":"item.started","item":{"type":"hologram","contentDelta":"??"}}',
    'this line is not json at all',
    '{"type":"item.updated","item":{"id":"x","type":"tool_call","toolCall":{"id":"x","name":"mystery","status":1}}}',
    '{"type":"turn.completed"}',
  ].join("\n") + "\n");
  const flushed = parser.flush();
  // 非终态且没有输入的工具帧（mystery）只作体征采样，不产证据事件；其它未知事件不产事件。
  assert.equal(events.filter((ev) => ev.kind !== "runtime_activity").length, 1,
    "未知事件类型 / model.replaced / 未知 item 类型 / 非 JSON 行都不产事件；无输入的非终态工具帧只作体征");
  assert.ok(events.some((ev) => ev.kind === "runtime_activity" && ev.status === "streaming"));
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "completed");
  assert.deepEqual(flushed, []);
  assert.equal(parser.sessionId(), "mvs_unknown_carrier", "运行时广告的会话 id 照常捕获");
});

test("minimax-code 解析器：usage 带缓存写入量就映射（没带就不写该键）", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(frame({
    type: "turn.completed",
    usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 7, cacheWriteTokens: 3, totalTokens: 24 },
  }));
  const metrics = events.filter((ev) => ev.kind === "metrics");
  assert.deepEqual(metrics[0].tokens, { input: 10, output: 4, cacheRead: 7, cacheWrite: 3 });
  const second = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const noWrite = second.feed(frame({ type: "turn.completed", usage: { inputTokens: 1, outputTokens: 2 } }));
  assert.deepEqual(noWrite.filter((ev) => ev.kind === "metrics")[0].tokens, { input: 1, output: 2 },
    "没有缓存写入量时不伪造该键");
});

test("minimax-code 解析器：write 缺 toolCallId 不伪造关联，重复终态帧不重复 file_written", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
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
    const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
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

// ===== 第 311 批：思考正文（有界、脱敏、含 fixture 冒烟）与只读工具步 =====

test("第 311 批: minimax reasoning 正文落进 thinking；超长截断保留头尾；sk- 形状跨 1000 截断点先脱敏", () => {
  const token = `sk-${"m".repeat(24)}`;
  const raw = `${"h".repeat(989)} ${token} ${"t".repeat(5000)}`;
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(frame({
    type: "item.completed",
    item: { id: "r1:reasoning", type: "reasoning", content: raw },
  }));
  const thinking = events.find((ev) => ev.kind === "thinking");
  assert.ok(thinking, "completed reasoning → thinking 事件");
  assert.equal(thinking.truncated, true);
  assert.ok(thinking.text.startsWith(`${"h".repeat(989)} `));
  assert.ok(thinking.text.endsWith("t".repeat(3000)));
  assert.ok(thinking.text.includes(THINKING_TRUNCATION_MARKER));
  assert.ok(!thinking.text.includes(token), "raw sk- token not stored");
  assert.ok(!thinking.text.includes("sk-mmm"), "no chopped secret prefix");
  assert.ok(thinking.text.includes("[REDACTED]"), "redaction marker survives the head boundary");
});

test("第 311 批: minimax reasoning 精确值脱敏先于截断", () => {
  const secret = `minimax-secret-${"s".repeat(60)}`;
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({ MINIMAX_API_KEY: secret }) });
  const raw = `${"p".repeat(995)}${secret}${"q".repeat(5000)}`;
  const events = parser.feed(frame({
    type: "item.completed",
    item: { id: "r2:reasoning", type: "reasoning", content: raw },
  }));
  const thinking = events.find((ev) => ev.kind === "thinking");
  assert.equal(thinking.truncated, true);
  assert.ok(!thinking.text.includes(secret));
  assert.ok(!thinking.text.includes("minimax-secret-"), "no truncated secret prefix");
});

test("第 311 批: minimax 只读工具步出 tool_use（有界输入）与 tool_result（有界输出），不产写入意图", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const longPath = `p`.repeat(TOOL_INPUT_TEXT_CAP + 500);
  const longOutput = `o`.repeat(TOOL_OUTPUT_TEXT_CAP + 500);
  const events = parser.feed(
    frame({
      type: "item.started",
      item: { type: "tool_call", toolCall: { id: "read_big", name: "read", status: 1, input: { path: longPath, limit: 2 } } },
    })
    + frame({
      type: "item.completed",
      item: {
        type: "tool_call",
        toolCall: {
          id: "read_big", name: "read", status: 2, input: { path: longPath, limit: 2 },
          output: { content: [{ type: "text", text: longOutput }] },
        },
      },
    }),
  );
  assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 0, "只读工具不被当成写入");
  assert.equal(events.filter((ev) => ev.kind === "file_written").length, 0);
  const use = events.find((ev) => ev.kind === "tool_use");
  assert.equal(use.tool, "read");
  assert.equal(use.input.limit, 2);
  assert.ok(use.input.path.length <= TOOL_INPUT_TEXT_CAP + "…[truncated]".length);
  assert.ok(use.input.path.endsWith("…[truncated]"));
  const result = events.find((ev) => ev.kind === "tool_result");
  assert.equal(result.tool, "read_big");
  assert.equal(result.isError, false);
  assert.equal(result.output, `${"o".repeat(TOOL_OUTPUT_TEXT_CAP)}${TOOL_OUTPUT_TRUNCATION_SUFFIX}`);
  assert.equal(events.filter((ev) => ev.kind === "tool_result").length, 1, "重复终态帧只发一次 tool_result");
});

test("第 311 批修订: minimax 只读工具输入/输出精确值脱敏先于截断（跨截断点密钥不漏前缀）", () => {
  const secretIn = `mm-input-secret-${"z".repeat(60)}`;
  const secretOut = `mm-output-secret-${"z".repeat(60)}`;
  const redactor = createSecretRedactor({ MY_API_KEY: secretIn, OTHER_API_KEY: secretOut });
  const parser = new MinimaxCodeParser({ redactor });
  const longPath = `${"a".repeat(TOOL_INPUT_TEXT_CAP - 10)}${secretIn}${"b".repeat(500)}`;
  const longOut = `${"c".repeat(TOOL_OUTPUT_TEXT_CAP - 10)}${secretOut}${"d".repeat(500)}`;
  const events = parser.feed(frame({
    type: "item.completed",
    item: {
      type: "tool_call",
      toolCall: {
        id: "read_secret", name: "read", status: 2,
        input: { path: longPath },
        output: { content: [{ type: "text", text: longOut }] },
      },
    },
  }));
  const use = events.find((ev) => ev.kind === "tool_use");
  assert.ok(!use.input.path.includes(secretIn));
  assert.ok(!use.input.path.includes("mm-input-secret-"), "input: exact redaction before truncation");
  assert.ok(use.input.path.endsWith("…[truncated]"));
  const result = events.find((ev) => ev.kind === "tool_result");
  assert.ok(!result.output.includes(secretOut));
  assert.ok(!result.output.includes("mm-output-secret-"), "output: exact redaction before truncation");
  assert.ok(result.output.endsWith(TOOL_OUTPUT_TRUNCATION_SUFFIX));
});

test("第 311 批修订: minimax 缺 id 的多个只读工具调用不合用 unknown 去重键", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(
    frame({ type: "item.completed", item: { type: "tool_call", toolCall: { name: "read", status: 2, input: { path: "a.txt" }, output: { content: [{ type: "text", text: "A" }] } } } })
    + frame({ type: "item.completed", item: { type: "tool_call", toolCall: { name: "read", status: 2, input: { path: "b.txt" }, output: { content: [{ type: "text", text: "B" }] } } } })
    + frame({ type: "item.completed", item: { type: "tool_call", toolCall: { name: "grep", status: 2, input: { pattern: "x" }, output: { content: [{ type: "text", text: "hit" }] } } } }),
  );
  const uses = events.filter((ev) => ev.kind === "tool_use");
  assert.deepEqual(uses.map((ev) => ev.tool), ["read", "read", "grep"], "无 id 调用各自成事件，第二个起不被吞");
  assert.deepEqual(uses.map((ev) => ev.input.path ?? ev.input.pattern), ["a.txt", "b.txt", "x"]);
  assert.equal(events.filter((ev) => ev.kind === "tool_result").length, 3);
});

test("第 311 批修订: minimax 缺 id 的只读工具多帧（started/updated/completed）只在 completed 记一次", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const call = (phase, status, output) => {
    const toolCall = { name: "read", status, input: { path: "a.txt" } };
    if (output !== undefined) toolCall.output = output;
    return frame({ type: phase, item: { type: "tool_call", toolCall } });
  };
  const events = parser.feed(
    call("item.started", 1)
    + call("item.updated", 2, { content: [{ type: "text", text: "file body" }] })
    + call("item.completed", 2, { content: [{ type: "text", text: "file body" }] })
    + call("item.completed", 2, { content: [{ type: "text", text: "second call" }] }),
  );
  const uses = events.filter((ev) => ev.kind === "tool_use");
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.equal(uses.length, 2, "started/updated 不重复记 tool_use；每个无 id 调用只在 completed 记一次");
  assert.equal(results.length, 2);
  assert.equal(uses[0].tool, "read");
  assert.equal(uses[0].input.path, "a.txt");
  assert.equal(results[0].output, "file body");
  assert.equal(results[1].output, "second call");
  assert.equal(uses[1].input.path, "a.txt");
});

test("decode 时间线：整轮 − 工具执行 − 等待（无打开 item），手算期望 5086ms", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(
    frame({ type: "turn.started", timestampMs: 0 })
    + frame({ type: "item.started", timestampMs: 4931, item: { id: "r1", type: "reasoning", contentDelta: "think" } })
    + frame({ type: "item.updated", timestampMs: 5239, item: { id: "r1", type: "reasoning", contentDelta: "more" } })
    + frame({ type: "item.started", timestampMs: 5239, item: { id: "m1", type: "agent_message", contentDelta: "say" } })
    + frame({ type: "item.updated", timestampMs: 5239, item: { id: "m1", type: "agent_message", contentDelta: "more" } })
    + frame({ type: "item.started", timestampMs: 5239, item: { id: "tc1", type: "tool_call", toolCall: { id: "tc1", name: "bash", status: 4 } } })
    + frame({ type: "item.updated", timestampMs: 5300, item: { id: "tc1", type: "tool_call", toolCall: { id: "tc1", name: "bash", status: 5 } } })
    + frame({ type: "item.updated", timestampMs: 7837, item: { id: "tc1", type: "tool_call", toolCall: { id: "tc1", name: "bash", status: 1, input: { command: "echo hi" } } } })
    + frame({ type: "item.updated", timestampMs: 8154, item: { id: "tc1", type: "tool_call", toolCall: { id: "tc1", name: "bash", status: 2, input: { command: "echo hi" }, output: { content: [{ type: "text", text: "hi" }] } } } })
    + frame({ type: "item.completed", timestampMs: 8163, item: { id: "r1", type: "reasoning", content: "think" } })
    + frame({ type: "item.completed", timestampMs: 8163, item: { id: "m1", type: "agent_message", content: "say" } })
    + frame({ type: "item.completed", timestampMs: 8163, item: { id: "tc1", type: "tool_call", toolCall: { id: "tc1", name: "bash", status: 2, input: { command: "echo hi" }, output: { content: [{ type: "text", text: "hi" }] } } } })
    + frame({ type: "item.started", timestampMs: 11250, item: { id: "r2", type: "reasoning", contentDelta: "next" } })
    + frame({ type: "item.completed", timestampMs: 13421, item: { id: "r2", type: "reasoning", content: "next" } })
    + frame({ type: "turn.completed", timestampMs: 13613, usage: { inputTokens: 10, outputTokens: 321 } }),
  );
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.deepEqual(req, {
    kind: "model_request", basis: "decode", outputTokens: 321, generationMs: 5086, endedAtMs: 13613,
  });
  // 手算：整轮 13613 − 工具 [7837,8154]=317 − 等待 (4931 + (11250−8163)=3087 + (13613−13421)=192 = 8210) = 5086。
  assert.equal("firstTokenMs" in req, false, "decode 整轮口径不带 firstTokenMs");
});

test("decode 时间线：并行工具的执行区间取并集只扣一次，所有 item 收完前不算等待", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(
    frame({ type: "turn.started", timestampMs: 0 })
    + frame({ type: "item.started", timestampMs: 100, item: { id: "t1", type: "tool_call", toolCall: { id: "t1", name: "bash", status: 4 } } })
    + frame({ type: "item.updated", timestampMs: 200, item: { id: "t1", type: "tool_call", toolCall: { id: "t1", name: "bash", status: 1, input: { command: "a" } } } })
    + frame({ type: "item.started", timestampMs: 300, item: { id: "t2", type: "tool_call", toolCall: { id: "t2", name: "read", status: 4 } } })
    + frame({ type: "item.updated", timestampMs: 400, item: { id: "t2", type: "tool_call", toolCall: { id: "t2", name: "read", status: 1, input: { path: "b" } } } })
    + frame({ type: "item.updated", timestampMs: 500, item: { id: "t1", type: "tool_call", toolCall: { id: "t1", name: "bash", status: 2, input: { command: "a" }, output: { content: [{ type: "text", text: "ok" }] } } } })
    + frame({ type: "item.updated", timestampMs: 700, item: { id: "t2", type: "tool_call", toolCall: { id: "t2", name: "read", status: 2, input: { path: "b" }, output: { content: [{ type: "text", text: "ok" }] } } } })
    + frame({ type: "item.completed", timestampMs: 800, item: { id: "t1", type: "tool_call", toolCall: { id: "t1", name: "bash", status: 2, input: { command: "a" }, output: { content: [{ type: "text", text: "ok" }] } } } })
    + frame({ type: "item.completed", timestampMs: 800, item: { id: "t2", type: "tool_call", toolCall: { id: "t2", name: "read", status: 2, input: { path: "b" }, output: { content: [{ type: "text", text: "ok" }] } } } })
    + frame({ type: "turn.completed", timestampMs: 1000, usage: { inputTokens: 10, outputTokens: 40 } }),
  );
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.equal(req.generationMs, 200, "整轮 1000 − 等待 100+200 − 工具并集 [200,700]=500 = 200");
  assert.equal(req.basis, "decode");
});

test("decode 时间线：没有工具的步骤只扣等待", () => {
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(
    frame({ type: "turn.started", timestampMs: 0 })
    + frame({ type: "item.started", timestampMs: 100, item: { id: "r1", type: "reasoning", contentDelta: "a" } })
    + frame({ type: "item.updated", timestampMs: 150, item: { id: "r1", type: "reasoning", contentDelta: "b" } })
    + frame({ type: "item.started", timestampMs: 200, item: { id: "m1", type: "agent_message", contentDelta: "c" } })
    + frame({ type: "item.completed", timestampMs: 400, item: { id: "r1", type: "reasoning", content: "ab" } })
    + frame({ type: "item.completed", timestampMs: 600, item: { id: "m1", type: "agent_message", content: "cd" } })
    + frame({ type: "turn.completed", timestampMs: 700, usage: { inputTokens: 10, outputTokens: 50 } }),
  );
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.equal(req.generationMs, 500, "open [100,600]=500；等待 100+100=200；整轮 700−200=500");
  assert.equal(req.outputTokens, 50);
});

test("decode 时间线：帧没有 timestampMs 时用注入时钟；时钟不动导致非正不发", () => {
  const times = [1000, 1200, 1300, 1600, 1900, 2200];
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}), clock: () => times.shift() });
  const events = parser.feed(
    frame({ type: "turn.started" })
    + frame({ type: "item.started", item: { id: "r1", type: "reasoning", contentDelta: "a" } })
    + frame({ type: "item.started", item: { id: "m1", type: "agent_message", contentDelta: "b" } })
    + frame({ type: "item.completed", item: { id: "r1", type: "reasoning", content: "a" } })
    + frame({ type: "item.completed", item: { id: "m1", type: "agent_message", content: "b" } })
    + frame({ type: "turn.completed", usage: { inputTokens: 1, outputTokens: 30 } }),
  );
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.equal(req.generationMs, 700, "clock 1000..2200：open [1200,1900]=700，等待 200+300=500，2200−1000−500=700");

  const frozen = new MinimaxCodeParser({ redactor: createSecretRedactor({}), clock: () => 5000 });
  const frozenEvents = frozen.feed(
    frame({ type: "turn.started" })
    + frame({ type: "item.started", item: { id: "r1", type: "reasoning", contentDelta: "a" } })
    + frame({ type: "item.completed", item: { id: "r1", type: "reasoning", content: "a" } })
    + frame({ type: "turn.completed", usage: { inputTokens: 1, outputTokens: 30 } }),
  );
  assert.equal(frozenEvents.find((e) => e.kind === "model_request"), undefined, "非正时长不发");
});

test("decode 时间线：帧时间回退按已见最新时刻计，不判不可信", () => {
  // 过程中有回退帧（1100、1250、1280 都早于已见 1300）——按已见最新时刻算，
  // 打开区间 [1200,1600] 内扣掉回退造成的零长度段后仍是 400ms。
  const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const events = parser.feed(
    frame({ type: "turn.started", timestampMs: 1000 })
    + frame({ type: "item.started", timestampMs: 1200, item: { id: "r1", type: "reasoning", contentDelta: "a" } })
    + frame({ type: "item.updated", timestampMs: 1100, item: { id: "r1", type: "reasoning", contentDelta: "b" } })
    + frame({ type: "item.updated", timestampMs: 1300, item: { id: "r1", type: "reasoning", contentDelta: "c" } })
    + frame({ type: "item.completed", timestampMs: 1250, item: { id: "r1", type: "reasoning", content: "abc" } })
    + frame({ type: "item.started", timestampMs: 1280, item: { id: "r2", type: "reasoning", contentDelta: "d" } })
    + frame({ type: "item.completed", timestampMs: 1600, item: { id: "r2", type: "reasoning", content: "d" } })
    + frame({ type: "turn.completed", timestampMs: 1700, usage: { inputTokens: 1, outputTokens: 40 } }),
  );
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req, "回退帧不算损坏");
  assert.equal(req.generationMs, 400, "打开且无工具的时间：[1200,1300]+[1300,1600]=400");

  // item 收完晚于 turn.completed 的时间戳：turn.completed 的回退按已见 3200 计，生成 2100ms。
  const late = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const evLate = late.feed(
    frame({ type: "turn.started", timestampMs: 1000 })
    + frame({ type: "item.started", timestampMs: 1100, item: { id: "r1", type: "reasoning", contentDelta: "a" } })
    + frame({ type: "item.completed", timestampMs: 3200, item: { id: "r1", type: "reasoning", content: "a" } })
    + frame({ type: "turn.completed", timestampMs: 3000, usage: { inputTokens: 1, outputTokens: 50 } }),
  );
  assert.equal(evLate.find((e) => e.kind === "model_request")?.generationMs, 2100);
});

test("decode 时间线：不用 durationMs；结果非正不发", () => {
  for (const durationMs of [undefined, 0, 500, 999999]) {
    const parser = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
    const events = parser.feed(
      frame({ type: "turn.started", timestampMs: 1000 })
      + frame({ type: "item.started", timestampMs: 1100, item: { id: "r1", type: "reasoning", contentDelta: "a" } })
      + frame({ type: "item.completed", timestampMs: 1600, item: { id: "r1", type: "reasoning", content: "a" } })
      + frame({ type: "turn.completed", timestampMs: 3000, ...(durationMs === undefined ? {} : { durationMs }), usage: { inputTokens: 1, outputTokens: 60 } }),
    );
    const req = events.find((e) => e.kind === "model_request");
    assert.ok(req);
    assert.equal(req.generationMs, 500, "只看帧时间 [1100,1600]；durationMs 不参与");
  }

  // 打开区间为 0（无 item）→ 不发
  const empty = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const evEmpty = empty.feed(
    frame({ type: "turn.started", timestampMs: 1000 })
    + frame({ type: "turn.completed", timestampMs: 3000, usage: { inputTokens: 1, outputTokens: 60 } }),
  );
  assert.equal(evEmpty.find((e) => e.kind === "model_request"), undefined, "没有打开 item → 0 → 不发");

  // 工具执行占满打开区间 → 生成 0 → 不发
  const tool = new MinimaxCodeParser({ redactor: createSecretRedactor({}) });
  const evTool = tool.feed(
    frame({ type: "turn.started", timestampMs: 1000 })
    + frame({ type: "item.started", timestampMs: 1100, item: { id: "t1", type: "tool_call", toolCall: { id: "t1", name: "bash", status: 1, input: { command: "a" } } } })
    + frame({ type: "item.completed", timestampMs: 1500, item: { id: "t1", type: "tool_call", toolCall: { id: "t1", name: "bash", status: 2, input: { command: "a" }, output: { content: [] } } } })
    + frame({ type: "turn.completed", timestampMs: 2000, usage: { inputTokens: 1, outputTokens: 60 } }),
  );
  assert.equal(evTool.find((e) => e.kind === "model_request"), undefined, "工具执行占满打开区间 → 0 → 不发");
});
