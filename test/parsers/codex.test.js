import test from "node:test";
import assert from "node:assert/strict";
import { CodexStreamParser } from "../../src/backends/parsers/codex.js";

// 真实 codex --json 样本（基于实测，含混入的非 JSON ERROR 行）
const CODEX_SAMPLE = [
  '{"type":"thread.started","thread_id":"019e"}',
  '{"type":"turn.started"}',
  // 混入的非 JSON 日志行（实测见到 windows sandbox 错误等）
  'ERROR codex_core::exec: windows sandbox: CreateProcessWithLogonW failed: 1326',
  'ERROR codex_core::tools::router: something',
  // agent 消息
  '{"type":"item.completed","item":{"id":"i1","type":"agent_message","text":"Hello from codex!"}}',
  // 命令执行失败（不应触发 done failed）
  '{"type":"item.completed","item":{"id":"i2","type":"command_execution","command":"npm test","exit_code":1,"status":"failed","aggregated_output":"test failed"}}',
  // turn 完成
  '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}',
].join("\n");

test("codex 样本：跳过 ERROR 行，emit message + command + tool_result + metrics + model_request + done(completed)", () => {
  const times = [1000, 1500];
  const p = new CodexStreamParser({ clock: () => times.shift() });
  const events = p.feed(CODEX_SAMPLE + "\n");
  // message + command(from command_execution) + tool_result(its aggregated_output, 决定 0070)
  // + metrics(from turn.completed usage) + model_request + done
  assert.equal(events.length, 6);
  assert.equal(events[0].kind, "message");
  assert.equal(events[0].role, "assistant");
  assert.equal(events[0].parts[0].text, "Hello from codex!");
  assert.equal(events[1].kind, "command");
  assert.equal(events[1].command, "npm test");
  assert.equal(events[1].exitCode, 1);
  assert.deepEqual([events[2].kind, events[2].tool, events[2].output, events[2].isError], ["tool_result", "shell", "test failed", true]);
  assert.equal(events[3].kind, "metrics");
  assert.equal(events[3].tokens.input, 10);
  assert.equal(events[4].kind, "model_request");
  assert.equal(events[4].basis, "turn");
  assert.equal(events[4].outputTokens, 5, "codex output includes reasoning; no separate reasoning added");
  assert.equal(events[4].generationMs, 500);
  assert.equal(events[4].excludesToolTime, true);
  assert.equal(events[5].kind, "done");
  assert.equal(events[5].reason, "completed");
});

test("第 312 批 codex: 本地时钟起止 + turn 会话累计减前一轮", () => {
  const times = [1000, 2600, 3000, 4200];
  const p = new CodexStreamParser({ clock: () => times.shift() });
  assert.deepEqual(p.feed('{"type":"turn.started"}\n'), []);
  const first = p.feed('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":80,"reasoning_output_tokens":15}}\n');
  assert.deepEqual(first.find((e) => e.kind === "model_request"), {
    kind: "model_request", basis: "turn", outputTokens: 80, generationMs: 1600, endedAtMs: 2600, excludesToolTime: true,
  });
  assert.deepEqual(p.feed('{"type":"turn.started"}\n'), []);
  const second = p.feed('{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":120,"reasoning_output_tokens":25}}\n');
  assert.deepEqual(second.find((e) => e.kind === "model_request"), {
    kind: "model_request", basis: "turn", outputTokens: 40, generationMs: 1200, endedAtMs: 4200, excludesToolTime: true,
  }, "会话累计口径减掉前一轮累计 output（120 - 80）");
  const missing = p.feed('{"type":"turn.completed","usage":{"output_tokens":130}}\n');
  assert.equal(missing.some((e) => e.kind === "model_request"), false, "没有 turn.started 的帧不发（缺本地开始时刻）");
});

test("第 312 批 codex: resume 轮基线（上一轮会话累计 output）从首轮 usage 里减掉；缺基线/倒退不发", () => {
  const times = [1000, 2000];
  const p = new CodexStreamParser({ clock: () => times.shift(), continuation: true, priorCumulativeOutput: 500 });
  assert.deepEqual(p.feed('{"type":"turn.started"}\n'), []);
  const events = p.feed('{"type":"turn.completed","usage":{"output_tokens":560}}\n');
  assert.deepEqual(events.find((e) => e.kind === "model_request"), {
    kind: "model_request", basis: "turn", outputTokens: 60, generationMs: 1000, endedAtMs: 2000, excludesToolTime: true,
  });

  // 续接缺基线：首轮不发（不能把历史累计整笔计入）；同进程后续轮仍可按本进程上一轮求差
  const noBaseTimes = [1000, 2000, 2500, 3000];
  const noBase = new CodexStreamParser({ clock: () => noBaseTimes.shift(), continuation: true });
  noBase.feed('{"type":"turn.started"}\n');
  const skipped = noBase.feed('{"type":"turn.completed","usage":{"output_tokens":900}}\n');
  assert.equal(skipped.some((e) => e.kind === "model_request"), false, "缺基线不求差也不发");
  noBase.feed('{"type":"turn.started"}\n');
  const next = noBase.feed('{"type":"turn.completed","usage":{"output_tokens":950}}\n');
  assert.equal(next.find((e) => e.kind === "model_request").outputTokens, 50);

  // 累计值倒退：本轮不发；不能把整笔当增量
  const regressTimes = [1000, 2000, 2100, 2500, 2600, 3000];
  const r = new CodexStreamParser({ clock: () => regressTimes.shift() });
  r.feed('{"type":"turn.started"}\n');
  assert.equal(r.feed('{"type":"turn.completed","usage":{"output_tokens":100}}\n').find((e) => e.kind === "model_request").outputTokens, 100);
  r.feed('{"type":"turn.started"}\n');
  assert.equal(r.feed('{"type":"turn.completed","usage":{"output_tokens":80}}\n').some((e) => e.kind === "model_request"), false, "倒退不满求差，不发");
  r.feed('{"type":"turn.started"}\n');
  assert.equal(r.feed('{"type":"turn.completed","usage":{"output_tokens":120}}\n').find((e) => e.kind === "model_request").outputTokens, 40);
});

test("command_execution failed 不触发 done(failed)", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"x","status":"failed","exit_code":1}}\n',
  );
  // M6-4 起命令失败也 emit command（证据链用，exitCode=1），但绝不 emit done(failed)
  // —— 命令失败 ≠ run 失败（M2 已定），codex 可能继续运行。
  assert.ok(!events.some((e) => e.kind === "done"), "must not emit done for command failure");
});

test("turn.completed → done(completed)", () => {
  const p = new CodexStreamParser();
  const events = p.feed('{"type":"turn.completed"}\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "done");
  assert.equal(events[0].reason, "completed");
});

test("决定 0070: 命令开始帧带 command → 落 tool_use(shell)；结束帧的 aggregated_output 随 tool_result 落盘，command 仍只落一次", () => {
  const p = new CodexStreamParser();
  const started = p.feed(
    '{"type":"item.started","item":{"id":"item_1","type":"command_execution","command":"npm test","aggregated_output":"","exit_code":null,"status":"in_progress"}}\n',
  );
  assert.deepEqual(started, [{ kind: "tool_use", tool: "shell", input: { command: "npm test" } }]);
  const ok = p.feed(
    '{"type":"item.completed","item":{"id":"item_1","type":"command_execution","command":"npm test","aggregated_output":"# pass 3\\n# fail 0\\n","exit_code":0,"status":"completed"}}\n',
  );
  assert.deepEqual(ok.map((e) => e.kind), ["command", "tool_result"]);
  assert.equal(ok[0].exitCode, 0);
  assert.deepEqual([ok[1].tool, ok[1].output, ok[1].isError], ["shell", "# pass 3\n# fail 0\n", false]);
  const failed = p.feed(
    '{"type":"item.completed","item":{"id":"item_2","type":"command_execution","command":"false","aggregated_output":"boom","exit_code":2,"status":"failed"}}\n',
  );
  assert.equal(failed[0].exitCode, 2);
  assert.equal(failed[1].isError, true);
  // 没有 aggregated_output 的结束帧：只落 command（与此前相同）。
  const bare = p.feed('{"type":"item.completed","item":{"id":"item_3","type":"command_execution","command":"ls","exit_code":0}}\n');
  assert.deepEqual(bare.map((e) => e.kind), ["command"]);
  // 其它类型的开始帧仍忽略。
  assert.deepEqual(p.feed('{"type":"item.started","item":{"id":"m","type":"agent_message","text":""}}\n'), []);
});

test("item.started 不带 command 时被忽略", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.started","item":{"id":"x","type":"command_execution","status":"in_progress"}}\n',
  );
  assert.deepEqual(events, []);
});

test("无 turn.completed 时 flush 不假装 completed", () => {
  // 只喂 agent_message，不喂 turn.completed
  const p = new CodexStreamParser();
  p.feed('{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"hi"}}\n');
  const flushed = p.flush();
  // flush 不应补 done（进程退出码兜底是 ProcessBackend 的职责）
  assert.deepEqual(flushed, []);
});

test("多个 agent_message 都 emit", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"type":"agent_message","text":"first"}}\n' +
    '{"type":"item.completed","item":{"type":"agent_message","text":"second"}}\n',
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].parts[0].text, "first");
  assert.equal(events[1].parts[0].text, "second");
});

test("turn.completed 含 usage → emit metrics + done", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"turn.completed","usage":{"input_tokens":200,"output_tokens":80,"reasoning_output_tokens":15}}\n',
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].kind, "metrics");
  assert.equal(events[0].tokens.input, 200);
  assert.equal(events[0].tokens.output, 80);
  assert.equal(events[0].tokens.reasoning, 15);
  assert.equal(events[1].kind, "done");
  assert.equal(events[1].reason, "completed");
});

test("turn.completed 含缓存输入 → cacheRead/cacheWrite 映射；input 保留上游原值（tokenBudget 口径不变）", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"turn.completed","usage":{"input_tokens":200,"cached_input_tokens":120,"cache_write_input_tokens":10,"output_tokens":80,"reasoning_output_tokens":15}}\n',
  );
  assert.equal(events[0].kind, "metrics");
  assert.deepEqual(events[0].tokens, {
    input: 200,
    output: 80,
    reasoning: 15,
    cacheRead: 120,
    cacheWrite: 10,
  });
  assert.equal(events[1].reason, "completed");
});

test("turn.completed 无 usage → 只 emit done", () => {
  const p = new CodexStreamParser();
  const events = p.feed('{"type":"turn.completed"}\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "done");
});

// ===== M6-4: 证据链提取 =====

test("M6-4: command_execution → command 事件，含 command + exitCode", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"npm test","exit_code":0,"status":"completed"}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "command");
  assert.equal(events[0].command, "npm test");
  assert.equal(events[0].exitCode, 0);
});

test("M6-4: command_execution 缺 exit_code（运行中）→ exitCode 字段省略", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"c2","type":"command_execution","command":"echo hi","status":"in_progress"}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "command");
  assert.equal(events[0].command, "echo hi");
  assert.ok(!("exitCode" in events[0]), "exitCode should be absent when missing");
});

test("M6-4: command_execution 失败(exit_code=1) → 仍 emit command（供 scorecard 判 exitCode≠0），不 emit done failed", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"c3","type":"command_execution","command":"npm test","exit_code":1,"status":"failed"}}\n',
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "command");
  assert.equal(events[0].exitCode, 1);
  // 关键：命令失败 ≠ run 失败（M2 已定），codex 可能继续运行
  assert.ok(!events.some((e) => e.kind === "done"));
});

test("M6-4: command_execution 无 command 字段 → 忽略（不崩）", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"c4","type":"command_execution","exit_code":0}}\n',
  );
  assert.deepEqual(events, []);
});

test("file_change item → file_written 证据（codex 写文件的真实 item type）", () => {
  // 真实捕获（codex exec --json，2026-06-24）：codex 写文件用 file_change item，
  // 不是 claude-code 的 Write tool。原 parser 只认 agent_message/command_execution，
  // 漏认 file_change → filesExist 认证检查找不到 file_written → 误判 tester draft-only。
  // file_change 结构：{type:"file_change", changes:[{path, kind}], status}
  // path 是绝对路径（codex 输出绝对路径），需原样保留供 scorecard 匹配。
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f1","type":"file_change","changes":[{"path":"D:\\\\proj\\\\wao_test.txt","kind":"add"}],"status":"completed"}}\n',
  );
  const fw = events.filter((e) => e.kind === "file_written");
  assert.equal(fw.length, 1, "file_change 应 emit file_written 事件");
  assert.match(fw[0].path, /wao_test\.txt$/, "file_written path 应含文件名");
});

test("file_change 多个 changes 都 emit（一次写多文件）", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f2","type":"file_change","changes":[{"path":"/a/x.js","kind":"add"},{"path":"/b/y.js","kind":"edit"}],"status":"completed"}}\n',
  );
  const fw = events.filter((e) => e.kind === "file_written");
  assert.equal(fw.length, 2, "两个 changes 都应 emit file_written");
});

test("file_change kind=delete 不 emit file_written（只记写入）", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f3","type":"file_change","changes":[{"path":"/a/old.txt","kind":"delete"}],"status":"completed"}}\n',
  );
  assert.ok(!events.some((e) => e.kind === "file_written"), "删除不应算 file_written");
});

// ===== TD-357: 只有 completed 的补丁才算写入 =====
// 上游 item.completed 的 file_change 带必填 status。三个值出自 Rust 侧
// codex-rs/exec/src/exec_events.rs：PatchApplyStatus = "in_progress" | "completed" |
// "failed"（app-server 的 Declined 折成 failed；回合结束时没完成的补丁项仍以
// item.completed 发出，status 保持 in_progress）；TypeScript SDK（items.ts）的
// PatchApplyStatus 只声明 completed 与 failed，解析器按 Rust 侧三值理解线上帧。
// 补丁失败时 item 仍会到达；原解析不看 status，给从未落地的路径发 file_written，
// 隔离门 ENOENT → workdir_escape，杀掉只是补丁没应用的 worker（11-19 sol 生图运行）。
// 现在只认 completed：in_progress（回合中断）、failed（含 declined）与缺字段都不记
// 写入；即便失败/中断的补丁可能已写了一部分文件，行为仍是只认 completed——codex 每次
// 调用都在 workspace-write 沙箱里，只许写工作目录与系统临时目录，部分写入不会落到别处；
// 交付打包按真实改动清点。其余情形落一条失败 tool_result。

test("TD-357: file_change status=failed 不发 file_written，只落一条 isError 的 tool_result", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f4","type":"file_change","changes":[{"path":"docs/product/assets/m4-concepts/notes.md","kind":"add"}],"status":"failed"}}\n',
  );
  assert.ok(!events.some((e) => e.kind === "file_written"), "失败的补丁不是写入证据");
  assert.equal(events.length, 1, "整个 item 只落一条工具结果事件");
  assert.equal(events[0].kind, "tool_result");
  assert.equal(events[0].isError, true, "失败状态标明 isError");
  assert.match(events[0].output, /did not complete/i, "标明补丁未完成（不断言未落地，失败补丁可能已部分落盘）");
  assert.match(events[0].output, /patch failed/i);
  assert.ok(!events[0].output.includes("notes.md"), "不回显被补丁涉及的路径");
});

test("TD-357: file_change status=in_progress（回合中断的补丁项）不算写入", () => {
  // 回合结束时没完成的补丁项仍以 item.completed 发出、status 保持 in_progress；
  // 它可能已写了一部分文件，但行为仍只认 completed（理由见本节头注释）。
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f4b","type":"file_change","changes":[{"path":"src/half-written.js","kind":"add"}],"status":"in_progress"}}\n',
  );
  assert.ok(!events.some((e) => e.kind === "file_written"), "未完成的补丁不是确认写入");
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "tool_result");
  assert.equal(events[0].isError, true);
  assert.match(events[0].output, /did not complete/i);
  assert.match(events[0].output, /no completed status/i, "标明没有 completed 状态");
  assert.ok(!events[0].output.includes("half-written.js"), "不回显被补丁涉及的路径");
});

test("TD-357: file_change 缺 status 不发 file_written（上游必填字段缺失 = fail closed）", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f5","type":"file_change","changes":[{"path":"src/never-applied.js","kind":"add"}]}}\n',
  );
  assert.ok(!events.some((e) => e.kind === "file_written"), "没有正面 completed 就不宣称写过");
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "tool_result");
  assert.equal(events[0].isError, true);
  assert.match(events[0].output, /did not complete/i);
  assert.match(events[0].output, /no completed status/i, "缺字段与 failed 区分，便于诊断");
});

test("TD-357: file_change 的其它 status 值同样不算写入（未来形状不被误读）", () => {
  const p = new CodexStreamParser();
  for (const status of ["partial", "Completed", ""]) {
    const events = p.feed(
      `${JSON.stringify({ type: "item.completed", item: { id: "f6", type: "file_change", changes: [{ path: "/a/x.js", kind: "add" }], status } })}\n`,
    );
    assert.ok(!events.some((e) => e.kind === "file_written"), `status=${JSON.stringify(status)} 不记写入`);
    assert.equal(events[0]?.kind, "tool_result");
    assert.equal(events[0]?.isError, true);
  }
});

test("TD-357: completed 的补丁（含多 change）仍逐条 emit file_written——正向对照不被收紧", () => {
  const p = new CodexStreamParser();
  const events = p.feed(
    '{"type":"item.completed","item":{"id":"f7","type":"file_change","changes":[{"path":"/a/x.js","kind":"add"},{"path":"/b/y.js","kind":"edit"},{"path":"/c/old.js","kind":"delete"}],"status":"completed"}}\n',
  );
  assert.deepEqual(events.map((e) => e.kind), ["file_written", "file_written"]);
  assert.deepEqual(events.map((e) => e.path), ["/a/x.js", "/b/y.js"]);
  assert.ok(!events.some((e) => e.kind === "tool_result"), "成功补丁不落失败工具结果");
});

// ===== TD-361: file_change 在补丁应用之前（item.started）发写意图 =====
// codex-cli 0.171.0 实测：exec --json 在补丁应用前先发 item.started（type:file_change、
// status:in_progress，带 item.id 与 changes[].path），应用后发 item.completed。解析器在
// item.started 对每个写入类 change 发一条 TRACKED write_intent（toolCallId = 条目 id#change 序号），
// item.completed(completed) 时按路径把 change 对回意图，发同 id、同原文路径的 file_written。
// 绝不在 file_written 那一刻补发意图：没见过 item.started 的写入照旧只发无 toolCallId 的 file_written。

const fcStarted = (id, changes) => `${JSON.stringify({ type: "item.started", item: { id, type: "file_change", changes, status: "in_progress" } })}\n`;
const fcDone = (id, changes, statusFields = { status: "completed" }) => `${JSON.stringify({ type: "item.completed", item: { id, type: "file_change", changes, ...statusFields } })}\n`;
const kinds = (events) => events.map((e) => e.kind);

test("TD-361 codex: item.started → write_intent（TRACKED、id#序号、路径原样；delete 不发意图、序号按原数组位置）；item.completed → 同 id 同路径的 file_written", () => {
  const p = new CodexStreamParser();
  const changes = [
    { path: "D:\\proj\\src\\a.js", kind: "add" },
    { path: "D:\\proj\\src\\old.js", kind: "delete" },
    { path: "D:\\proj\\src\\c.js", kind: "edit" },
  ];
  const started = p.feed(fcStarted("item_7", changes));
  assert.deepEqual(started, [
    { kind: "write_intent", path: "D:\\proj\\src\\a.js", toolCallId: "item_7#0", correlationStatus: "tracked" },
    { kind: "write_intent", path: "D:\\proj\\src\\c.js", toolCallId: "item_7#2", correlationStatus: "tracked" },
  ]);
  const done = p.feed(fcDone("item_7", changes));
  assert.deepEqual(done, [
    { kind: "file_written", path: "D:\\proj\\src\\a.js", toolCallId: "item_7#0" },
    { kind: "file_written", path: "D:\\proj\\src\\c.js", toolCallId: "item_7#2" },
  ]);
});

test("TD-361 codex: 完成帧之前没见过的写入（只有 item.completed）——只发不带 toolCallId 的 file_written，零意图", () => {
  const p = new CodexStreamParser();
  const events = p.feed(fcDone("item_8", [{ path: "src/never-announced.js", kind: "add" }]));
  assert.deepEqual(events, [{ kind: "file_written", path: "src/never-announced.js" }]);
  assert.ok(!Object.hasOwn(events[0], "toolCallId"));
});

test("TD-361 codex: 失败的补丁——意图由每条 change 各一条 isError 的 tool_result（tool=toolCallId）收口，既有的整条目 tool_result 照旧", () => {
  for (const statusFields of [{ status: "failed" }, { status: "in_progress" }, {}, { status: "partial" }]) {
    const p = new CodexStreamParser();
    const changes = [{ path: "src/x.js", kind: "add" }, { path: "src/y.js", kind: "edit" }];
    assert.equal(kinds(p.feed(fcStarted("item_9", changes))).join(), "write_intent,write_intent");
    const events = p.feed(fcDone("item_9", changes, statusFields));
    assert.ok(!events.some((e) => e.kind === "file_written"), `${JSON.stringify(statusFields)} 不发 file_written`);
    assert.deepEqual(events[0].tool, "file_change", "既有的整条目失败结果仍在最前");
    assert.equal(events[0].isError, true);
    const closers = events.filter((e) => e.kind === "tool_result" && e.tool !== "file_change");
    assert.deepEqual(closers.map((e) => e.tool), ["item_9#0", "item_9#1"], "每条已发意图各一条收口");
    assert.ok(closers.every((e) => e.isError === true));
    assert.ok(closers.every((e) => !String(e.output).includes("x.js") && !String(e.output).includes("y.js")), "不回显路径");
    assert.equal(events.length, 3);
  }
});

test("TD-361 codex: 没有稳定 id（缺 id / 空白 / 非字符串 / unknown）不发意图——完成帧照今天只发无 toolCallId 的 file_written", () => {
  for (const id of [undefined, "", "   ", "unknown", 42, null]) {
    const p = new CodexStreamParser();
    const startedItem = { type: "file_change", changes: [{ path: "src/a.js", kind: "add" }], status: "in_progress", ...(id === undefined ? {} : { id }) };
    assert.deepEqual(p.feed(`${JSON.stringify({ type: "item.started", item: startedItem })}\n`), [], `id=${JSON.stringify(id)}`);
    const done = p.feed(`${JSON.stringify({ type: "item.completed", item: { ...startedItem, status: "completed" } })}\n`);
    assert.deepEqual(done, [{ kind: "file_written", path: "src/a.js" }], `id=${JSON.stringify(id)}`);
  }
});

test("TD-361 codex: 同一条目重复出现（item.started 多次，甚至完成之后再来一帧）——意图只发一次", () => {
  const p = new CodexStreamParser();
  const changes = [{ path: "src/a.js", kind: "add" }];
  assert.equal(p.feed(fcStarted("item_10", changes)).length, 1);
  assert.deepEqual(p.feed(fcStarted("item_10", changes)), [], "在途重复帧不再发意图");
  assert.equal(p.feed(fcDone("item_10", changes)).length, 1);
  assert.deepEqual(p.feed(fcStarted("item_10", changes)), [], "完成之后迟到的 started 帧不再发意图");
  // 完成帧重复：第二次没有意图可对，退回无 toolCallId 的 file_written，不再带同一个 id。
  assert.deepEqual(p.feed(fcDone("item_10", changes)), [{ kind: "file_written", path: "src/a.js" }]);
});

test("TD-361 codex: 尚未收口的意图到 128 条就不再发新意图（这些写入只发 file_written）；收口后额度回来", () => {
  const p = new CodexStreamParser();
  const only = (i) => [{ path: `src/f${i}.js`, kind: "add" }];
  for (let i = 0; i < 128; i += 1) {
    assert.equal(p.feed(fcStarted(`cap_${i}`, only(i))).length, 1, `第 ${i + 1} 条仍发意图`);
  }
  assert.deepEqual(p.feed(fcStarted("cap_128", only(128))), [], "第 129 条在途写入不再发意图");
  assert.deepEqual(p.feed(fcDone("cap_128", only(128))), [{ kind: "file_written", path: "src/f128.js" }], "第 129 条完成时只发无 toolCallId 的 file_written");
  // 一个多 change 条目整体按 change 计：额度满时它的每个 change 都不发。
  assert.deepEqual(p.feed(fcStarted("cap_multi", [{ path: "m1.js", kind: "add" }, { path: "m2.js", kind: "add" }])), []);
  // 收口一条，额度回来一条。
  assert.equal(p.feed(fcDone("cap_0", only(0))).length, 1);
  const after = p.feed(fcStarted("cap_after", only(999)));
  assert.equal(after.length, 1);
  assert.equal(after[0].toolCallId, "cap_after#0");
  assert.deepEqual(p.feed(fcStarted("cap_after2", only(1000))), [], "额度又满");
});

test("TD-361 codex: 完成帧里对不上意图的 change 照今天只发无 toolCallId 的 file_written；意图里有、完成帧里没有的 change 用 isError tool_result 收口", () => {
  const p = new CodexStreamParser();
  p.feed(fcStarted("item_11", [{ path: "src/a.js", kind: "add" }, { path: "src/b.js", kind: "add" }]));
  const events = p.feed(fcDone("item_11", [{ path: "src/a.js", kind: "add" }, { path: "src/other.js", kind: "add" }]));
  assert.deepEqual(events, [
    { kind: "file_written", path: "src/a.js", toolCallId: "item_11#0" },
    { kind: "file_written", path: "src/other.js" },
    events[2],
  ]);
  assert.equal(events[2].kind, "tool_result");
  assert.equal(events[2].tool, "item_11#1", "src/b.js 的意图没有对上任何完成帧的 change → 错误结果收口");
  assert.equal(events[2].isError, true);
  assert.ok(!String(events[2].output).includes("b.js"));
});

test("TD-361 codex: 同一条目里两条相同路径的 change——按出现顺序一一对回各自的意图，每个 id 只确认一次", () => {
  const p = new CodexStreamParser();
  const changes = [{ path: "src/same.js", kind: "add" }, { path: "src/same.js", kind: "edit" }];
  p.feed(fcStarted("item_12", changes));
  assert.deepEqual(p.feed(fcDone("item_12", changes)), [
    { kind: "file_written", path: "src/same.js", toolCallId: "item_12#0" },
    { kind: "file_written", path: "src/same.js", toolCallId: "item_12#1" },
  ]);
});

test("TD-361 codex: 回合收口时仍没有 item.completed 的意图——在 metrics/done 之前用 isError tool_result 收口，done 照旧 completed", () => {
  const p = new CodexStreamParser();
  p.feed(fcStarted("item_13", [{ path: "src/a.js", kind: "add" }]));
  const events = p.feed('{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":2}}\n');
  assert.deepEqual(kinds(events), ["tool_result", "metrics", "done"]);
  assert.equal(events[0].tool, "item_13#0");
  assert.equal(events[0].isError, true);
  assert.equal(events[2].reason, "completed");
  // 收口过的意图不会二次收口。
  assert.deepEqual(kinds(p.feed('{"type":"turn.completed"}\n')), ["done"]);
});

test("TD-361 codex: 流在没有 turn.completed 时结束（进程退出 flush）——未收口意图同样用 isError tool_result 收口", () => {
  const p = new CodexStreamParser();
  p.feed(fcStarted("item_14", [{ path: "src/a.js", kind: "add" }, { path: "src/b.js", kind: "edit" }]));
  const events = p.flush();
  assert.deepEqual(events.map((e) => [e.kind, e.tool, e.isError]), [
    ["tool_result", "item_14#0", true],
    ["tool_result", "item_14#1", true],
  ]);
  assert.deepEqual(p.flush(), [], "flush 幂等");
});

test("TD-361 codex: 只有 delete 的条目不发意图，也不留下待收口的东西", () => {
  const p = new CodexStreamParser();
  assert.deepEqual(p.feed(fcStarted("item_15", [{ path: "src/old.js", kind: "delete" }])), []);
  assert.deepEqual(p.feed(fcDone("item_15", [{ path: "src/old.js", kind: "delete" }])), []);
  assert.deepEqual(kinds(p.feed('{"type":"turn.completed"}\n')), ["done"]);
});

test("TD-361 codex: 空串/纯空白的 change 路径不发意图（控制面会把空白路径直接判 lexical_outside）；其余 change 照常，file_written 与失败补丁照旧", () => {
  for (const blank of ["", "   ", "\t "]) {
    const p = new CodexStreamParser();
    assert.deepEqual(p.feed(fcStarted("item_blank", [{ path: blank, kind: "add" }])), [], `path=${JSON.stringify(blank)}`);
    // 完成帧带真实路径：没有意图可依，只发无 toolCallId 的 file_written。
    assert.deepEqual(p.feed(fcDone("item_blank", [{ path: "src/real.js", kind: "add" }])), [{ kind: "file_written", path: "src/real.js" }]);
    // 补丁本来就失败：没有意图要收口，只落既有的那一条整条目 tool_result。
    const q = new CodexStreamParser();
    assert.deepEqual(q.feed(fcStarted("item_blank_fail", [{ path: blank, kind: "add" }])), []);
    const failed = q.feed(fcDone("item_blank_fail", [{ path: blank, kind: "add" }], { status: "failed" }));
    assert.deepEqual(failed.map((e) => [e.kind, e.tool, e.isError]), [["tool_result", "file_change", true]]);
    assert.deepEqual(kinds(q.feed('{"type":"turn.completed"}\n')), ["done"], "没有待收口意图");
  }
  // 同一条目里空白与真实路径混着：只有真实路径的 change 发意图（序号仍按原数组位置）。
  const mixed = new CodexStreamParser();
  const changes = [{ path: "  ", kind: "add" }, { path: "src/ok.js", kind: "add" }];
  assert.deepEqual(mixed.feed(fcStarted("item_mixed", changes)), [
    { kind: "write_intent", path: "src/ok.js", toolCallId: "item_mixed#1", correlationStatus: "tracked" },
  ]);
  assert.deepEqual(mixed.feed(fcDone("item_mixed", changes)), [
    { kind: "file_written", path: "  " },
    { kind: "file_written", path: "src/ok.js", toolCallId: "item_mixed#1" },
  ], "空白路径的 file_written 行为不动（无 id）");
});

// ===== 自报失败原话（可选接口 failureReason）=====
// codex 失败时原因原话只在 stdout 的 JSON 里：type:"error" 的 message，或
// turn.failed 的 error.message；stderr 往往只有 "Reading additional input from
// stdin..." 这类常规提示。解析器把原话记下（不截断；本轮终局优先于过程报错），ProcessBackend
// 在非零退出兜底时读出并拼进 run.error。两种帧都不 emit 事件——事件流形状不变
// （现有 RunEvent 种类承载不了 provider 错误原文：message 会被读成 worker 产出）。

test("自报失败: type:error 记下 message，不 emit 事件", () => {
  const p = new CodexStreamParser();
  assert.equal(p.failureReason(), null, "没有失败帧时没有原话");
  const events = p.feed('{"type":"error","message":"You\'ve hit your usage limit. Try again at 1:38 AM."}\n');
  assert.deepEqual(events, [], "失败帧不产事件");
  assert.deepEqual(p.failureReason(), {
    runtime: "codex",
    message: "You've hit your usage limit. Try again at 1:38 AM.",
  });
});

test("自报失败: turn.failed 记下 error.message，不 emit 事件", () => {
  const p = new CodexStreamParser();
  const events = p.feed('{"type":"turn.failed","error":{"message":"stream error: upstream refused the turn"}}\n');
  assert.deepEqual(events, [], "失败帧不产事件");
  assert.deepEqual(p.failureReason(), {
    runtime: "codex",
    message: "stream error: upstream refused the turn",
  });
});

test("自报失败: 两种帧都来时以本轮终局为准", () => {
  const p = new CodexStreamParser();
  p.feed('{"type":"error","message":"first failure"}\n');
  assert.equal(p.failureReason().message, "first failure");
  p.feed('{"type":"turn.failed","error":{"message":"second failure"}}\n');
  assert.equal(p.failureReason().message, "second failure", "本轮终局优先于过程报错");
  p.feed('{"type":"error","message":"late transient"}\n');
  assert.equal(p.failureReason().message, "second failure", "终局之后的过程报错不覆盖终局");
});

test("自报失败: 解析器不按读者长度截短原话（脱敏需要完整密钥值）", () => {
  const p = new CodexStreamParser();
  const long = `head-marker ${"x".repeat(600)}`;
  p.feed(`${JSON.stringify({ type: "error", message: long })}\n`);
  const reason = p.failureReason();
  assert.equal(reason.message, long, "远低于原始上限的原话原样保留（后端脱敏后才截）");
  assert.ok(reason.message.startsWith("head-marker "), "原因在开头");
});

test("自报失败: 解析器不截断原话（70 KB 原样保留，截断只在脱敏之后）", () => {
  const p = new CodexStreamParser();
  const long = `head-marker ${"x".repeat(70 * 1024)}`;
  p.feed(`${JSON.stringify({ type: "error", message: long })}\n`);
  assert.equal(p.failureReason().message, long, "任何在脱敏之前的截断都可能切碎密钥值");
});

test("自报失败: 本轮终局只被新一轮或本轮完成清掉，轮内的 item.* 不清", () => {
  // 失败收尾之后同一轮还可能到达 item.*（例如失败命令的完成帧），它们不推翻本轮终局。
  for (const frame of [
    '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo hi"}}',
    '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"echo hi","exit_code":1}}',
  ]) {
    const p = new CodexStreamParser();
    p.feed('{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}\n');
    p.feed(`${frame}\n`);
    assert.equal(p.failureReason()?.message, "You've hit your usage limit.", `轮内帧不清终局：${frame}`);
  }
  for (const frame of ['{"type":"turn.started"}', '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}']) {
    const p = new CodexStreamParser();
    p.feed('{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}\n');
    p.feed(`${frame}\n`);
    assert.equal(p.failureReason(), null, `新一轮或本轮完成清掉终局：${frame}`);
  }
});

test("自报失败: 过程报错之后的推进帧清掉原话（陈旧错误不算终局原因）", () => {
  // 运行又往前走说明之前的过程报错已陈旧（可能已重试恢复）：只有"报错之后再无进展
  // 就退出"时，原话才是退出原因。
  const progressFrames = [
    '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo hi"}}',
    '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"recovered"}}',
    '{"type":"turn.started"}',
    '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}',
  ];
  for (const frame of progressFrames) {
    const p = new CodexStreamParser();
    p.feed('{"type":"error","message":"You\'ve hit your usage limit."}\n');
    assert.ok(p.failureReason(), `失败帧先记下原话（${frame}）`);
    p.feed(`${frame}\n`);
    assert.equal(p.failureReason(), null, `推进帧清掉已陈旧的原话：${frame}`);
  }
});

test("自报失败: 推进之后新的失败帧重新记下原话（清除不是单向闩锁）", () => {
  const p = new CodexStreamParser();
  p.feed('{"type":"error","message":"stale rate limit"}\n');
  p.feed('{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"recovered"}}\n');
  assert.equal(p.failureReason(), null);
  p.feed('{"type":"turn.failed","error":{"message":"final failure"}}\n');
  assert.equal(p.failureReason().message, "final failure", "新的失败帧重新成为退出原因");
});

test("自报失败: 缺 message 的失败帧与其它事件一样被忽略（不崩、无原话）", () => {
  const p = new CodexStreamParser();
  assert.deepEqual(p.feed('{"type":"error"}\n'), []);
  assert.deepEqual(p.feed('{"type":"turn.failed","error":{}}\n'), []);
  assert.deepEqual(p.feed('{"type":"error","message":"   "}\n'), []);
  assert.equal(p.failureReason(), null, "空原话不算失败原话");
});

test("整轮 TPS 扣除工具时间：单个工具扣减，reasoning 不扣除，带 excludesToolTime", () => {
  let now = 1000;
  const p = new CodexStreamParser({ clock: () => now });
  p.feed('{"type":"turn.started"}\n');
  now = 1100;
  p.feed('{"type":"item.started","item":{"id":"r1","type":"reasoning","text":"thinking"}}\n');
  now = 1500;
  p.feed('{"type":"item.completed","item":{"id":"r1","type":"reasoning","text":"thinking"}}\n');
  now = 2000;
  p.feed('{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo hi"}}\n');
  now = 3500;
  p.feed('{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"echo hi","exit_code":0,"aggregated_output":"hi"}}\n');
  now = 5000;
  const events = p.feed('{"type":"turn.completed","usage":{"input_tokens":100,"output_tokens":80}}\n');
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.equal(req.basis, "turn");
  assert.equal(req.outputTokens, 80);
  assert.equal(req.generationMs, 2500, "整轮 4000ms - 工具 1500ms = 2500ms；reasoning 400ms 不扣除");
  assert.equal(req.excludesToolTime, true);
});

test("整轮 TPS 扣除工具时间：两个重叠工具取并集只扣一次", () => {
  let now = 1000;
  const p = new CodexStreamParser({ clock: () => now });
  p.feed('{"type":"turn.started"}\n');
  now = 1500;
  p.feed('{"type":"item.started","item":{"id":"m1","type":"mcp_tool_call","server":"s","tool":"t"}}\n');
  now = 2000;
  p.feed('{"type":"item.started","item":{"id":"w1","type":"web_search","query":"wao"}}\n');
  now = 3000;
  p.feed('{"type":"item.completed","item":{"id":"m1","type":"mcp_tool_call","server":"s","tool":"t"}}\n');
  now = 4000;
  p.feed('{"type":"item.completed","item":{"id":"w1","type":"web_search","query":"wao"}}\n');
  now = 4500;
  p.feed('{"type":"item.started","item":{"id":"f1","type":"file_change","changes":[]}}\n');
  now = 5000;
  p.feed('{"type":"item.completed","item":{"id":"f1","type":"file_change","changes":[]}}\n');
  now = 6000;
  const events = p.feed('{"type":"turn.completed","usage":{"input_tokens":40,"output_tokens":50}}\n');
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.equal(req.generationMs, 2000, "总 5000ms - (并集 [1500,4000]=2500 + [4500,5000]=500) = 2000ms");
  assert.equal(req.excludesToolTime, true);
});

test("整轮 TPS 扣除工具时间：未收到结束的工具区间截到轮结束", () => {
  let now = 1000;
  const p = new CodexStreamParser({ clock: () => now });
  p.feed('{"type":"turn.started"}\n');
  now = 2000;
  p.feed('{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"sleep 5"}}\n');
  now = 3200;
  const events = p.feed('{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":40}}\n');
  const req = events.find((e) => e.kind === "model_request");
  assert.ok(req);
  assert.equal(req.generationMs, 1000, "总 2200ms - 截断区间 [2000,3200]=1200ms = 1000ms");
  assert.equal(req.excludesToolTime, true);
});

test("整轮 TPS 扣除工具时间：扣完 <= 0 或时钟倒退不可信时不发样本，且不破坏后续轮累计基线", () => {
  let now = 1000;
  const p = new CodexStreamParser({ clock: () => now });
  p.feed('{"type":"turn.started"}\n');
  p.feed('{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo x"}}\n');
  now = 3000;
  const ev1 = p.feed('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":60}}\n');
  assert.equal(ev1.find((e) => e.kind === "model_request"), undefined, "工具占满整轮（剩 0ms）不发样本");

  // 下一轮仍应以 60 为累计输出基线
  now = 4000;
  p.feed('{"type":"turn.started"}\n');
  now = 5000;
  const ev2 = p.feed('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":100}}\n');
  const req2 = ev2.find((e) => e.kind === "model_request");
  assert.ok(req2);
  assert.equal(req2.outputTokens, 40);
  assert.equal(req2.generationMs, 1000);
  assert.equal(req2.excludesToolTime, true);

  // 时钟倒退 / 不可信也不发样本
  let backNow = 2000;
  const pBack = new CodexStreamParser({ clock: () => backNow });
  pBack.feed('{"type":"turn.started"}\n');
  backNow = 1500;
  const evBack = pBack.feed('{"type":"turn.completed","usage":{"input_tokens":5,"output_tokens":10}}\n');
  assert.equal(evBack.find((e) => e.kind === "model_request"), undefined, "负时长不可信不发样本");
});

test("整轮 TPS 扣除工具时间：turn.failed 重置轮起点与计时器，工具越界不静默截断", () => {
  let now = 1000;
  const pFail = new CodexStreamParser({ clock: () => now });
  pFail.feed('{"type":"turn.started"}\n');
  now = 1200;
  pFail.feed('{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo 1"}}\n');
  now = 2000;
  pFail.feed('{"type":"turn.failed","error":{"message":"quota"}}\n');
  now = 3000;
  const orphanComplete = pFail.feed('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":20}}\n');
  assert.equal(orphanComplete.find((e) => e.kind === "model_request"), undefined, "turn.failed 后不配对的 turn.completed 不发样本");

  // 新一轮恢复后正常计时，不受前一轮未闭合工具影响
  now = 4000;
  pFail.feed('{"type":"turn.started"}\n');
  now = 5000;
  const evOk = pFail.feed('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":50}}\n');
  const reqOk = evOk.find((e) => e.kind === "model_request");
  assert.ok(reqOk);
  assert.equal(reqOk.outputTokens, 30);
  assert.equal(reqOk.generationMs, 1000);

  // 已闭合工具终点晚于轮终点 → 判不可信不发样本（不静默截断）
  let outNow = 2000;
  const pOut = new CodexStreamParser({ clock: () => outNow });
  pOut.feed('{"type":"turn.started"}\n');
  outNow = 2200;
  pOut.feed('{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo 2"}}\n');
  outNow = 3500;
  pOut.feed('{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"echo 2","exit_code":0,"aggregated_output":""}}\n');
  outNow = 3000;
  const evLate = pOut.feed('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":40}}\n');
  assert.equal(evLate.find((e) => e.kind === "model_request"), undefined, "工具终点晚于轮终点判不可信");
});
