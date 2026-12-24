import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProcessBackend, turnPrompt, RESUMED_INSTRUCTIONS_HEADER, SAFE_INHERITED_ENV } from "../../src/backends/processBackend.js";
import { platformChildEnvNames } from "../../src/platform/childEnvNames.js";
import { isSecretEnvName } from "../../src/secretRedaction.js";
import { ClaudeCodeBackend } from "../../src/backends/claudeCode.js";
import { CodexBackend } from "../../src/backends/codex.js";
import { ClaudeStreamParser } from "../../src/backends/parsers/claudeCode.js";
import { CodexStreamParser } from "../../src/backends/parsers/codex.js";
import { diagnoseFailure } from "../../src/diagnosis.js";
import {
  runEventIsUsableEffect,
  DONE_MARKERS,
  messageEvent,
  commandEvent,
  fileWrittenEvent,
  toolUseEvent,
  toolResultEvent,
  thinkingEvent,
  runtimeActivityEvent,
  metricsEvent,
} from "../../src/runEvent.js";

const NODE = process.execPath;

// 测试进程绝不读真实 ~/.codex：codex 后端用例注入无操作的会话用量 reader。
const NO_SESSION_USAGE = Object.freeze({
  size: () => 0,
  createReader: () => ({ poll: async () => ({ records: [], found: false, hasMore: false }) }),
});

// mock 子进程：输出预设的 claude 风格 JSONL 后正常退出
function mockScript(lines, exitCode = 0) {
  // 用 base64 编码 JSONL 行，避免引号转义地狱
  const payload = Buffer.from(lines.join("\n")).toString("base64");
  return [
    `const p=Buffer.from("${payload}","base64").toString("utf8");`,
    `process.stdout.write(p+"\\n");`,
    `process.exit(${exitCode});`,
  ].join("");
}

// mock 长时进程：永不退出，用于测 abort
function mockLongRunning() {
  return `setInterval(()=>{},1000);`;
}

const CLAUDE_LINES = [
  '{"type":"assistant","message":{"content":[{"type":"text","text":"hi"}]}}',
  '{"type":"result","subtype":"success","is_error":false}',
];

function makeAgent(overrides = {}) {
  return {
    id: "test",
    backend: "claude-code",
    cwd: process.cwd(),
    binary: NODE,
    ...overrides,
  };
}

function makeBackend(parserClass = ClaudeStreamParser, buildArgs = (_agent, task) => ["-e", task.prompt]) {
  return new ProcessBackend({ parserClass, buildArgs });
}

test("spawn 输出 JSONL 的子进程 → events 流产出 message + done", async () => {
  const script = mockScript(CLAUDE_LINES);
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  assert.ok(events.some((e) => e.kind === "message" && e.role === "assistant"));
  assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"));
});

test("进程退出但无 done 事件 → 按 exit code 0 兜底 emit done(completed)", async () => {
  // 只输出 system 事件（parser 忽略），不输出 result
  const script = mockScript(['{"type":"system","subtype":"init"}'], 0);
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  // parser 没 emit done，进程 exit 0 → 兜底 done(completed)
  assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"));
});

test("TD-76: rawCapturePath 把 parser 输入前的原始 stdout 留旁路文件（不影响 transcript）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wao-rawcap-"));
  const capturePath = path.join(dir, "raw.log");
  try {
    const script = mockScript(CLAUDE_LINES);
    const backend = new ProcessBackend({
      parserClass: ClaudeStreamParser,
      buildArgs: () => ["-e", script],
      rawCapturePath: capturePath,
    });
    const agent = makeAgent();
    const handle = await backend.spawn(agent, { prompt: "test" });
    const events = [];
    for await (const ev of handle.events(new AbortController().signal)) {
      events.push(ev);
    }
    // 旁路文件应含原始 JSONL（parser 输入前，未翻译）
    const raw = await import("node:fs/promises").then((m) => m.readFile(capturePath, "utf8"));
    assert.match(raw, /"type":"assistant"/, "raw 文件应含原始 assistant 行");
    assert.match(raw, /"type":"result"/, "raw 文件应含原始 result 行");
    // transcript 事件不受影响（正常翻译）
    assert.ok(events.some((e) => e.kind === "message"), "raw-capture 不影响事件流");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-76: WAO_RAW_CAPTURE env 也启用 raw-capture（默认关）", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wao-rawcap-env-"));
  const capturePath = path.join(dir, "raw-env.log");
  const prevEnv = process.env.WAO_RAW_CAPTURE;
  try {
    process.env.WAO_RAW_CAPTURE = capturePath;
    const script = mockScript(['{"type":"assistant","message":{"content":[{"type":"text","text":"x"}]}}']);
    const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
    const handle = await backend.spawn(makeAgent(), { prompt: "test" });
    for await (const _ev of handle.events(new AbortController().signal)) { /* drain */ }
    const raw = await import("node:fs/promises").then((m) => m.readFile(capturePath, "utf8"));
    assert.match(raw, /"type":"assistant"/, "env 形态也应捕获 raw");
  } finally {
    if (prevEnv === undefined) delete process.env.WAO_RAW_CAPTURE; else process.env.WAO_RAW_CAPTURE = prevEnv;
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-76 + 第 311 批: thinking 块 → 带有界正文的 thinking 事件（signature 不落），text 仍正常产出", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wao-think-"));
  const capturePath = path.join(dir, "raw.log");
  try {
    // 真实 schema（GLM-5.2 网关实测）：thinking 单独成行，content 只有 thinking 块
    const THINKING_LINES = [
      '{"type":"assistant","message":{"id":"msg_x","content":[{"type":"thinking","thinking":"reasoning here","signature":"sig-NEVER-STORE"}]}}',
      '{"type":"assistant","message":{"id":"msg_x","content":[{"type":"text","text":"answer"}]}}',
      '{"type":"result","subtype":"success","is_error":false}',
    ];
    const script = mockScript(THINKING_LINES);
    const backend = new ProcessBackend({ parserClass: ClaudeStreamParser, buildArgs: () => ["-e", script], rawCapturePath: capturePath });
    const handle = await backend.spawn(makeAgent(), { prompt: "test" });
    const events = [];
    for await (const ev of handle.events(new AbortController().signal)) {
      events.push(ev);
    }
    const thinking = events.filter((e) => e.kind === "thinking");
    assert.equal(thinking.length, 1, "thinking 块应 emit 一个 thinking 事件");
    assert.equal(thinking[0].text, "reasoning here", "思考正文落进事件");
    assert.equal("signature" in thinking[0], false, "signature 绝不存");
    assert.equal("thinking" in thinking[0], false, "不是旧的 thinking 字段形状");
    assert.ok(!JSON.stringify(events).includes("sig-NEVER-STORE"));
    // text 仍正常产出（thinking 和 text 分行不互相吞）
    assert.ok(events.some((e) => e.kind === "message"), "text 行仍产出 message");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("进程 exit code 非 0 且无 done → 兜底 emit done(failed)", async () => {
  const script = mockScript(['{"type":"system"}'], 1); // exit 1
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  assert.ok(events.some((e) => e.kind === "done" && e.reason === "failed"));
});

test("进程 exit code 非 0 时 done(failed) 带 stderr 摘要", async () => {
  const script = [
    "process.stderr.write('provider error [429]: quota exhausted\\n');",
    "process.exit(1);",
  ].join("");
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }

  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed");
  assert.match(done.error, /process exited with code 1/);
  assert.match(done.error, /provider error \[429\]: quota exhausted/);
});

// ── TD-77 子项 B（stdout 尾留存进诊断）──────────────────────────────────
// 进程崩时往往没写 stderr（物理缺失），旧 detail 退化为 "process exited with code N"，
// Lead 看不到 worker 崩前 stdout 吐了什么。修复：无 stderr 时回落到 stdout 尾部摘要。
test("TD-77B: 进程 exit 非 0 + 无 stderr + 有 stdout → done.error 含 stdout 尾", async () => {
  // stdout 吐非 JSON 文本（parser 静默跳过非 JSON 行，不产事件 → 走 exit code 兜底）。
  // 模拟 worker 崩前在 stdout 吐了诊断信息但没写 stderr 的真实场景。
  const script = [
    "process.stdout.write('investigating src/app.py\\n');",
    "process.stdout.write('traceback: KeyError at line 42\\n');",
    "process.exit(1);",
  ].join("");
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }

  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed");
  assert.match(done.error, /process exited with code 1/);
  // 关键：无 stderr 时，stdout 尾部应进 detail（旧实现这里只有 exit code）
  assert.match(done.error, /stdout:/, "无 stderr 时 detail 应含 stdout: 段");
  assert.match(done.error, /traceback: KeyError/, "stdout 尾内容应进 detail");
});

test("TD-77B 回归: 进程 exit 非 0 + 有 stderr → 仍优先 stderr（stdout 不抢）", async () => {
  // 有 stderr 时 stderr 优先，stdout 不应混入 detail（避免噪声）。
  const script = [
    "process.stdout.write('some stdout noise\\n');",
    "process.stderr.write('fatal: provider 401 unauthorized\\n');",
    "process.exit(1);",
  ].join("");
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }

  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed");
  assert.match(done.error, /process exited with code 1/);
  assert.match(done.error, /provider 401 unauthorized/, "stderr 优先");
  assert.doesNotMatch(done.error, /stdout:/, "有 stderr 时不应掺 stdout 段");
});

// ── 解析器自报失败原话（可选接口 failureReason）─────────────────────────
// 运行时把失败原因写在 stdout 的协议帧里（codex 的 error/turn.failed），stderr 只有
// 常规提示。解析器记下原话，退出兜底把它拼进 done(failed).error → run.error(phase:wait)
// → 诊断；没有原话（别的运行时、或运行时没吐失败帧）时文案逐字不变。

// 跑一个 mock 子进程到事件流结束；parser 与后端选项按需注入。
async function runMockProcess(script, { parserClass = ClaudeStreamParser, ...opts } = {}) {
  const backend = new ProcessBackend({ parserClass, buildArgs: () => ["-e", script], ...opts });
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  return events;
}

function mockScriptWithStderr(lines, stderrText, exitCode) {
  const payload = Buffer.from(lines.join("\n")).toString("base64");
  return [
    `process.stdout.write(Buffer.from("${payload}","base64").toString("utf8")+"\\n");`,
    `process.stderr.write(${JSON.stringify(`${stderrText}\n`)});`,
    `process.exit(${exitCode});`,
  ].join("");
}

test("自报失败原话: codex 的 error/turn.failed 原话 + 常规 stderr + exit 1 → done.error 含 codex: 原话", async () => {
  const quota = "You've hit your usage limit. Try again at 1:38 AM.";
  const lines = [
    '{"type":"thread.started","thread_id":"019e"}',
    JSON.stringify({ type: "error", message: quota }),
    JSON.stringify({ type: "turn.failed", error: { message: quota } }),
  ];
  const events = await runMockProcess(
    mockScriptWithStderr(lines, "Reading additional input from stdin...", 1),
    { parserClass: CodexStreamParser },
  );
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed");
  assert.equal(
    done.error,
    "process exited with code 1; codex: You've hit your usage limit. Try again at 1:38 AM.;"
      + " stderr: Reading additional input from stdin...",
  );
  // 失败帧不产 worker 事件（事件流形状不变）
  assert.ok(!events.some((e) => e.kind === "message" || e.kind === "tool_use"), "失败帧不产 worker 事件");
});

test("自报失败原话: 原话里的凭据值仍过脱敏", async () => {
  const name = "WAO_FAIL_MSG_SECRET";
  const secret = "fail-message-test-secret-value";
  const previous = process.env[name];
  process.env[name] = secret;
  try {
    const script = [
      `const v=process.env.${name};`,
      `process.stdout.write(JSON.stringify({type:"error",message:"auth failed for "+v})+"\\n");`,
      "process.stderr.write('boom\\n');",
      "process.exit(1);",
    ].join("");
    const events = await runMockProcess(script, {
      parserClass: CodexStreamParser,
      credentialEnvNames: () => [name],
    });
    const done = events.find((e) => e.kind === "done");
    assert.equal(done?.reason, "failed");
    assert.equal(done.error.includes(secret), false, "凭据值不得进 run.error");
    assert.match(done.error, /codex: auth failed for \[REDACTED:WAO_FAIL_MSG_SECRET\]/);
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
  }
});

test("自报失败原话: 跨在原截断点的凭据值整段脱敏（前缀不泄露）", async () => {
  // 原话长 525 字符、凭据值从第 461 个字符开始：若解析器先截到 500，脱敏器只看到
  // 凭据的前半段、匹配不上整值，前缀就原样进 run.error。脱敏必须先看到完整原话。
  const name = "WAO_FAIL_MSG_SPAN_SECRET";
  const secret = `span-canary-${"A".repeat(48)}`;
  const previous = process.env[name];
  process.env[name] = secret;
  try {
    const prefix = "x".repeat(460);
    const script = [
      `const v=process.env.${name};`,
      `process.stdout.write(JSON.stringify({type:"error",message:${JSON.stringify(prefix)}+v+" tail"})+"\\n");`,
      "process.stderr.write('boom\\n');",
      "process.exit(1);",
    ].join("");
    const events = await runMockProcess(script, {
      parserClass: CodexStreamParser,
      credentialEnvNames: () => [name],
    });
    const done = events.find((e) => e.kind === "done");
    assert.equal(done?.reason, "failed");
    assert.equal(done.error.includes(secret), false, "凭据整值不得进 run.error");
    assert.equal(done.error.includes(secret.slice(0, 10)), false, "凭据前缀（截断残留）不得进 run.error");
    assert.match(done.error, /\[REDACTED:WAO_FAIL_MSG_SPAN_SECRET\]/, "整值被替换标记取代");
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
  }
});

test("自报失败原话: 脱敏后超上限时保留开头 —— 额度原话仍能归 provider_capacity/quota_exhausted", async () => {
  // 原话脱敏前 500 字符（解析器不截），替换标记比原值长 → 脱敏后 522 字符，由共享上限
  // 截断。原因在开头，截断必须保留开头；按尾部截会把 "hit your usage limit" 开头的
  // "hit" 砍掉，诊断随之落回 crash。
  const name = "WAO_FAIL_MSG_QUOTA_SECRET";
  const secret = "quota-canary-9";
  const previous = process.env[name];
  process.env[name] = secret;
  try {
    const head = "You've hit your usage limit.";
    const filler = "Please try again later. ".repeat(19);
    const message = `${head} ${secret} ${filler}`;
    assert.equal(message.length, 500, "脱敏前原话正好在共享上限上（解析器不截短）");
    const script = [
      `const v=process.env.${name};`,
      `const msg=${JSON.stringify(`${head} `)}+v+${JSON.stringify(` ${filler}`)};`,
      `process.stdout.write(JSON.stringify({type:"error",message:msg})+"\\n");`,
      "process.stderr.write('Reading additional input from stdin...\\n');",
      "process.exit(1);",
    ].join("");
    const events = await runMockProcess(script, {
      parserClass: CodexStreamParser,
      credentialEnvNames: () => [name],
    });
    const done = events.find((e) => e.kind === "done");
    assert.equal(done?.reason, "failed");
    assert.equal(done.error.includes(secret), false, "凭据值不得进 run.error");
    assert.ok(
      done.error.startsWith(`process exited with code 1; codex: ${head} `),
      "截断保留开头：原话仍以用量到顶那句开头",
    );
    assert.match(done.error, /\[REDACTED:WAO_FAIL_MSG_QUOTA_SECRET\]/, "凭据值被替换标记取代");
    assert.match(
      done.error,
      /…; stderr: Reading additional input from stdin\.\.\.$/,
      "超上限处以省略标记收尾，stderr 尾照旧附在后面",
    );

    // 诊断吃的是后端真正拼出的这条 run.error：有原话开头 → provider_capacity / quota_exhausted。
    const runId = "run_codex_quota_truncated";
    const d = diagnoseFailure([
      { type: "run.submitted", runId, ts: "2026-10-15T01:38:00.000Z" },
      { type: "run.error", phase: "wait", runId, error: done.error, ts: "2026-10-15T01:38:12.000Z" },
      { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T01:38:12.003Z" },
    ], runId);
    assert.equal(d.category, "provider_capacity", "截断后开头仍在 → 归类不落回 crash");
    assert.equal(d.code, "quota_exhausted");
  } finally {
    if (previous === undefined) delete process.env[name]; else process.env[name] = previous;
  }
});

test("自报失败原话: 64 KB 之外跨界的凭据也整段脱敏（解析器不在脱敏前截断）", async () => {
  // 前 8 段是同一个已登记的 8190 字符凭据（共 65520 字符），另一个已登记凭据从第 65520
  // 字符开始、跨过 64 KB。若解析器在 64 KB 处先截，后一个凭据只剩前缀；前 8 段脱敏成短
  // 标记后，残留前缀会挪进 500 字符的可见范围。
  const big = "WAO_FAIL_MSG_BIG_A";
  const edge = "WAO_FAIL_MSG_EDGE_B";
  const bigValue = `big-a-${"A".repeat(8184)}`;
  const edgeValue = `edge-b-canary-${"B".repeat(37)}`;
  const saved = { [big]: process.env[big], [edge]: process.env[edge] };
  process.env[big] = bigValue;
  process.env[edge] = edgeValue;
  try {
    assert.equal(bigValue.length * 8, 65520);
    const script = [
      `const a=process.env.${big};const b=process.env.${edge};`,
      'process.stdout.write(JSON.stringify({type:"error",message:a.repeat(8)+b+" tail"})+"\\n");',
      "process.stderr.write('Reading additional input from stdin...\\n');",
      "process.exitCode=1;", // process.exit would drop what macOS has not flushed to the pipe yet
    ].join("");
    const events = await runMockProcess(script, {
      parserClass: CodexStreamParser,
      credentialEnvNames: () => [big, edge],
    });
    const done = events.find((e) => e.kind === "done");
    assert.equal(done?.reason, "failed");
    assert.equal(done.error.includes(edgeValue.slice(0, 10)), false, "跨界凭据的前缀不得进 run.error");
    assert.match(done.error, /\[REDACTED:WAO_FAIL_MSG_EDGE_B\]/, "跨界凭据被整段替换");
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test("自报失败原话: turn.failed 之后同一轮的 item.completed 不清掉终局原话", async () => {
  const quota = "You've hit your usage limit. Try again at 1:38 AM.";
  const stderrTail = "Reading additional input from stdin...";
  const script = mockScriptWithStderr([
    '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"npm test"}}',
    JSON.stringify({ type: "turn.failed", error: { message: quota } }),
    '{"type":"item.completed","item":{"id":"c1","type":"command_execution","command":"npm test","exit_code":1}}',
  ], stderrTail, 1);
  const done = (await runMockProcess(script, { parserClass: CodexStreamParser })).find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed");
  assert.equal(done.error, `process exited with code 1; codex: ${quota}; stderr: ${stderrTail}`);
});

test("自报失败原话: 失败帧之后的推进帧清掉原话（陈旧错误不成为退出原因）", async () => {
  const quota = "You've hit your usage limit. Try again at 1:38 AM.";
  const stderrTail = "Reading additional input from stdin...";
  const progressFrames = [
    ["item.started", '{"type":"item.started","item":{"id":"c1","type":"command_execution","command":"echo hi"}}'],
    ["item.completed", '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"working"}}'],
    ["turn.started", '{"type":"turn.started"}'],
  ];
  for (const [label, frame] of progressFrames) {
    const script = mockScriptWithStderr(
      [JSON.stringify({ type: "error", message: quota }), frame],
      stderrTail,
      1,
    );
    const done = (await runMockProcess(script, { parserClass: CodexStreamParser })).find((e) => e.kind === "done");
    assert.equal(done?.reason, "failed");
    assert.equal(
      done.error,
      `process exited with code 1; stderr: ${stderrTail}`,
      `推进帧（${label}）之后陈旧的失败原话不得进退出报错`,
    );
  }

  // 失败之后再无进展就退出 → 原话才是退出原因（改前的行为，逐字保留）。
  const direct = mockScriptWithStderr([JSON.stringify({ type: "error", message: quota })], stderrTail, 1);
  const directDone = (await runMockProcess(direct, { parserClass: CodexStreamParser })).find((e) => e.kind === "done");
  assert.equal(directDone.error, `process exited with code 1; codex: ${quota}; stderr: ${stderrTail}`);

  // 推进之后又出现新的失败帧 → 新的原话重新进报错（清除不是单向闩锁）。
  const refreshed = mockScriptWithStderr([
    JSON.stringify({ type: "error", message: quota }),
    '{"type":"item.completed","item":{"id":"m1","type":"agent_message","text":"working"}}',
    JSON.stringify({ type: "turn.failed", error: { message: "stream error: upstream refused the turn" } }),
  ], stderrTail, 1);
  const refreshedDone = (await runMockProcess(refreshed, { parserClass: CodexStreamParser }))
    .find((e) => e.kind === "done");
  assert.equal(
    refreshedDone.error,
    `process exited with code 1; codex: stream error: upstream refused the turn; stderr: ${stderrTail}`,
  );
});

test("无失败原话: 退出报错逐字不变（stderr 优先 / 无 stderr 回落 stdout 尾）", async () => {
  // 别的运行时（claude-code 解析器不覆写 failureReason）→ 老的 stderr 文案。
  const withStderr = [
    "process.stdout.write('some stdout noise\\n');",
    "process.stderr.write('fatal: provider 401 unauthorized\\n');",
    "process.exit(1);",
  ].join("");
  const stderrDone = (await runMockProcess(withStderr)).find((e) => e.kind === "done");
  assert.equal(stderrDone?.reason, "failed");
  assert.equal(stderrDone.error, "process exited with code 1; stderr: fatal: provider 401 unauthorized");

  // 无 stderr → 回落 stdout 尾（逐字不变）。
  const stdoutOnly = [
    "process.stdout.write('investigating\\nboom\\n');",
    "process.exit(1);",
  ].join("");
  const stdoutDone = (await runMockProcess(stdoutOnly)).find((e) => e.kind === "done");
  assert.equal(stdoutDone?.reason, "failed");
  assert.equal(stdoutDone.error, "process exited with code 1; stdout: investigating\nboom");

  // codex 没吐失败帧 → 与别的运行时同一条老文案。
  const codexNoFailure = mockScriptWithStderr(
    ['{"type":"thread.started","thread_id":"019e"}'],
    "Reading additional input from stdin...",
    1,
  );
  const codexDone = (await runMockProcess(codexNoFailure, { parserClass: CodexStreamParser }))
    .find((e) => e.kind === "done");
  assert.equal(codexDone?.reason, "failed");
  assert.equal(codexDone.error, "process exited with code 1; stderr: Reading additional input from stdin...");
});

// 第 220 批会审必改项：额度读取每轮都走 _kill（树杀 taskkill）。taskkill 起不来
// 时会在子进程对象上异步 emit 'error'（不是抛出）；没有监听就是未捕获异常，会把
// 承载 `wao lanes --quota` 的整个进程带崩。监听只吞错——杀没杀成由调用方的
// SIGKILL 兜底判定。
test("第 220 批：taskkill 起不来（ENOENT）不让命令崩——error 被吞掉，不触发同步兜底", async () => {
  const backend = new ProcessBackend({
    parserClass: ClaudeStreamParser,
    buildArgs: () => [],
    killSpawnFn: () => {
      const killer = new EventEmitter();
      setImmediate(() => {
        const error = new Error("spawn taskkill ENOENT");
        error.code = "ENOENT";
        killer.emit("error", error);
      });
      return killer;
    },
  });
  let killed = 0;
  const child = { pid: 4242, exitCode: null, signalCode: null, kill() { killed += 1; } };
  backend._kill(child);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(killed, 0, "异步的 spawn 失败走 error 事件，不是这里的同步兜底分支");
});

test("abort 能杀掉长时进程", async () => {
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockLongRunning()]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  assert.ok(handle.backendSessionId, "should have a pid-based session id");
  assert.equal(handle.isAlive(), true, "process alive before abort");

  await handle.abort();

  // taskkill 异步（fire-and-forget spawn），轮询等待进程真正退出。
  // 窗口放宽到 5s：并发 npm test 负载下 taskkill 子进程调度可能 >2s（Windows 进程终止
  // 语义：/T /F 杀整树，父进程退出与 OS 回收 PID 有延迟）。断言不放宽——仍要求 isAlive===false。
  const deadline = Date.now() + 5000;
  while (handle.isAlive() && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(handle.isAlive(), false, "process should be dead after abort");
});

test("signal abort 让 events 流终止", async () => {
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockLongRunning()]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const controller = new AbortController();
  const events = [];
  const collectPromise = (async () => {
    for await (const ev of handle.events(controller.signal)) {
      events.push(ev);
    }
  })();

  // 100ms 后 abort signal
  setTimeout(() => controller.abort(), 100);
  await collectPromise;

  // 流应已终止（events 可能为空，但流必须结束）
  assert.equal(handle.isAlive(), false, "signal abort should kill process");
});

test("Windows: agent.binary 指向 .cmd wrapper 时可正常启动", { skip: process.platform !== "win32" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wao-cmd-wrapper-"));
  const scriptPath = path.join(dir, "mock wrapper.cmd");
  const payload = Buffer.from(CLAUDE_LINES.join("\n") + "\n").toString("base64");
  await writeFile(scriptPath, [
    "@echo off",
    `"${NODE}" -e "process.stdout.write(Buffer.from('${payload}','base64').toString('utf8'))"`,
  ].join("\r\n"));

  try {
    const backend = makeBackend(ClaudeStreamParser, () => []);
    const agent = makeAgent({ binary: scriptPath });
    const handle = await backend.spawn(agent, { prompt: "test" });

    const events = [];
    for await (const ev of handle.events(new AbortController().signal)) {
      events.push(ev);
    }

    assert.ok(events.some((e) => e.kind === "message" && e.parts?.[0]?.text === "hi"));
    assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("agent.prependArgs 在 runtime args 前注入 wrapper 参数", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wao-prepend-wrapper-"));
  const wrapperPath = path.join(dir, "mock-wrapper.mjs");
  await writeFile(wrapperPath, [
    "const text = process.argv.slice(2).join('|');",
    "process.stdout.write(JSON.stringify({",
    "  type: 'assistant',",
    "  message: { content: [{ type: 'text', text }] },",
    "}) + '\\n');",
    "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }) + '\\n');",
  ].join("\n"));

  try {
    const backend = makeBackend(ClaudeStreamParser, (_agent, task) => ["--", task.prompt]);
    const agent = makeAgent({
      binary: NODE,
      prependArgs: [wrapperPath, "--provider", "deepseek"],
    });
    const handle = await backend.spawn(agent, { prompt: "Read <sent_a.txt content>" });

    const events = [];
    for await (const ev of handle.events(new AbortController().signal)) {
      events.push(ev);
    }

    const message = events.find((e) => e.kind === "message");
    assert.equal(message?.parts?.[0]?.text, "--provider|deepseek|--|Read <sent_a.txt content>");
    assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// --- TD-A: 进程式 backend silentTimeout ---
// RunManager 算出 silentTimeout 传给 handle.events(signal, {silentTimeout})，
// 但原 processBackend.events 签名是 (signal)，第二参数被丢弃 → 静默死循环只能干等 waitTimeout。
// 修复：events 接第二参数，_streamEvents 里同款语义——
// silentTimeout 内若无任何 parser 事件 → doneEvent("failed", "silent timeout...")。

test("TD-A: 静默进程 + silentTimeout → 在超时窗口内 done(failed, silent timeout)", async () => {
  // 永不退出、不输出任何东西的进程（模拟 provider 静默拒绝/重试死循环）
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockLongRunning()]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const start = Date.now();
  const events = [];
  for await (const ev of handle.events(new AbortController().signal, { silentTimeout: 300 })) {
    events.push(ev);
  }
  const elapsed = Date.now() - start;

  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed", "静默应在 silentTimeout 后失败");
  assert.match(done?.error ?? "", /silent timeout/i, "失败原因应含 silent timeout");
  // 应在 silentTimeout 附近触发，而非干等到很久之后
  assert.ok(elapsed < 2000, `应在 silentTimeout 附近失败，实际 ${elapsed}ms`);
  // 清理：杀掉长时进程
  await handle.abort();
});

test("TD-A: silentTimeout 内有事件 → 不误杀，正常完成", async () => {
  // 正常输出 assistant message 的进程，不应被 silentTimeout 误杀。
  // silentTimeout 用宽松窗口（1000ms）：全量 suite 并发时进程 spawn→parser 首事件有抖动，
  // 太短的窗口（如 100ms）会在高负载下误杀正常响应。此测试验证的是"有响应不触发 silent"，
  // 用宽松窗口表达该不变量，避免对调度时序过度敏感。
  const script = mockScript(CLAUDE_LINES);
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal, { silentTimeout: 1000 })) {
    events.push(ev);
  }
  // 有事件 → 应正常 completed，而非 silent timeout
  assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"), "有响应不应被 silentTimeout 误杀");
  assert.ok(!events.some((e) => e.kind === "done" && /silent timeout/i.test(e.error ?? "")), "不应有 silent timeout 事件");
});

test("TD-A: 不传 silentTimeout → 行为不变（向后兼容）", async () => {
  // 不传 silentTimeout 时，长时进程应持续到 signal abort（不被静默超时打断）
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockLongRunning()]);
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "test" });

  const controller = new AbortController();
  const events = [];
  const consumePromise = (async () => {
    for await (const ev of handle.events(controller.signal)) {
      events.push(ev);
    }
  })();
  await new Promise((r) => setTimeout(r, 200)); // 等一会
  controller.abort(); // 主动终止
  await consumePromise;
  // 不传 silentTimeout → 不应有 silent timeout done
  assert.ok(!events.some((e) => e.kind === "done" && /silent timeout/i.test(e.error ?? "")), "未配 silentTimeout 不应触发");
  await handle.abort();
});

// ── TD-79（Python 环境隔离：agent.env 注入子进程）─────────────────────────
// read-only worker（如 researcher）跑 pip install 会污染全局 Python env。
// 修复：registry worker 可声明 env 字段（如 PIP_REQUIRE_VIRTUALENV），processBackend
// spawn 时注入子进程 env，让 pip 自己拒绝安装（OS-native 机制）。
test("TD-79: agent.env 字段注入子进程 env（PIP_REQUIRE_VIRTUALENV 等）", async () => {
  // 子进程把可疑 env 写进 assistant message 文本，parser 提取后断言。
  const script = [
    "const v = process.env.PIP_REQUIRE_VIRTUALENV || '(unset)';",
    "const u = process.env.PYTHONNOUSERSITE || '(unset)';",
    `process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"PIPRV="+v+";PYNS="+u}]}})+"\\n");`,
    `process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false})+"\\n");`,
  ].join("");
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent({
    env: { PIP_REQUIRE_VIRTUALENV: "1", PYTHONNOUSERSITE: "1" },
  });
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const msg = events.find((e) => e.kind === "message" && e.role === "assistant");
  assert.ok(msg, "应有 assistant message");
  const text = (msg.parts ?? []).map((p) => p.text).filter(Boolean).join("");
  assert.match(text, /PIPRV=1/, "agent.env.PIP_REQUIRE_VIRTUALENV 注入子进程");
  assert.match(text, /PYNS=1/, "agent.env.PYTHONNOUSERSITE 注入子进程");
});

test("TD-79 回归: 无 agent.env 时子进程不染多余 env（不破坏原行为）", async () => {
  // 无 env 字段时 PIP_REQUIRE_VIRTUALENV 应为 unset（验证默认不注入）。
  const script = [
    "const v = process.env.PIP_REQUIRE_VIRTUALENV || '(unset)';",
    `process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"PIPRV="+v}]}})+"\\n");`,
    `process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false})+"\\n");`,
  ].join("");
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", script]);
  const agent = makeAgent(); // 无 env
  const handle = await backend.spawn(agent, { prompt: "test" });

  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const msg = events.find((e) => e.kind === "message" && e.role === "assistant");
  const text = (msg.parts ?? []).map((p) => p.text).filter(Boolean).join("");
  assert.match(text, /PIPRV=\(unset\)/, "无 agent.env 时不注入 PIP_REQUIRE_VIRTUALENV");
});

test("TD-104: worker environment includes assigned credential but excludes unrelated provider keys", async () => {
  const previousAssigned = process.env.WAO_ASSIGNED_API_KEY;
  const previousUnrelated = process.env.WAO_UNRELATED_API_KEY;
  process.env.WAO_ASSIGNED_API_KEY = "assigned-test-secret";
  process.env.WAO_UNRELATED_API_KEY = "unrelated-test-secret";
  try {
    const script = [
      "const assigned = Boolean(process.env.WAO_ASSIGNED_API_KEY);",
      "const unrelated = Boolean(process.env.WAO_UNRELATED_API_KEY);",
      `process.stdout.write(JSON.stringify({type:"assistant",message:{content:[{type:"text",text:"assigned="+assigned+";unrelated="+unrelated}]}})+"\\n");`,
      `process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false})+"\\n");`,
    ].join("");
    const backend = new ProcessBackend({
      parserClass: ClaudeStreamParser,
      buildArgs: () => ["-e", script],
      credentialEnvNames: () => ["WAO_ASSIGNED_API_KEY"],
    });
    const handle = await backend.spawn(makeAgent(), { prompt: "test" });
    const events = [];
    for await (const event of handle.events(new AbortController().signal)) events.push(event);
    const text = events.find((event) => event.kind === "message")?.parts?.[0]?.text;
    assert.equal(text, "assigned=true;unrelated=false");
  } finally {
    if (previousAssigned === undefined) delete process.env.WAO_ASSIGNED_API_KEY;
    else process.env.WAO_ASSIGNED_API_KEY = previousAssigned;
    if (previousUnrelated === undefined) delete process.env.WAO_UNRELATED_API_KEY;
    else process.env.WAO_UNRELATED_API_KEY = previousUnrelated;
  }
});

test("TD-104: process backends declare only their assigned credential channels", () => {
  const claude = new ClaudeCodeBackend();
  const codex = new CodexBackend();

  // credentialEnvNames delegates to the env-policy SSOT, which keys off
  // agent.backend. Pass the backend field so the SSOT resolves the static list.
  // TD-229（2026-10-07）+ 决定 0106：claude-code（唯一 OAuth 通道）无条件继承
  // 长期令牌名——OPTIONAL（缺席不阻断）。
  assert.deepEqual(claude.credentialEnvNames({ backend: "claude-code" }), ["CLAUDE_CODE_OAUTH_TOKEN"]);
  assert.deepEqual(codex.credentialEnvNames({ backend: "codex" }), ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME"]);
});

test("TD-104: secret-like values are rejected from agent.env", async () => {
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", "process.exit(0)"]);
  await assert.rejects(
    () => backend.spawn(makeAgent({ env: { EMBEDDED_API_KEY: "test-secret-registry-value" } }), { prompt: "test" }),
    /secret-like.*agent\.env|agent\.env.*secret-like/i,
  );
});

test("TD-104: raw capture redacts an explicitly assigned credential split across stdout chunks", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wao-rawcap-secret-"));
  const capturePath = path.join(dir, "raw.log");
  const previous = process.env.WAO_SPLIT_CHANNEL;
  const secret = "split-test-secret-value-104";
  process.env.WAO_SPLIT_CHANNEL = secret;
  try {
    const script = [
      "const value=process.env.WAO_SPLIT_CHANNEL;",
      `process.stdout.write('{"type":"assistant","message":{"content":[{"type":"text","text":"'+value.slice(0,10));`,
      `setTimeout(()=>{process.stdout.write(value.slice(10)+'"}]}}\\n');process.stdout.write('{"type":"result","subtype":"success","is_error":false}\\n');},10);`,
    ].join("");
    const backend = new ProcessBackend({
      parserClass: ClaudeStreamParser,
      buildArgs: () => ["-e", script],
      rawCapturePath: capturePath,
      credentialEnvNames: () => ["WAO_SPLIT_CHANNEL"],
    });
    const handle = await backend.spawn(makeAgent(), { prompt: "test" });
    for await (const _event of handle.events(new AbortController().signal)) {
    }
    const raw = await import("node:fs/promises").then((module) => module.readFile(capturePath, "utf8"));
    assert.equal(raw.includes(secret), false);
    assert.match(raw, /\[REDACTED:WAO_SPLIT_CHANNEL\]/);
    assert.equal(JSON.stringify(handle.redact({ value: secret })).includes(secret), false);
  } finally {
    if (previous === undefined) delete process.env.WAO_SPLIT_CHANNEL;
    else process.env.WAO_SPLIT_CHANNEL = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("TD-105: done queued while consumer is paused is drained before closed stream returns", async () => {
  const script = [
    `process.stdout.write('{"type":"assistant","message":{"content":[{"type":"text","text":"working"}]}}\\n');`,
    `setTimeout(()=>process.stdout.write('{"type":"result","subtype":"success","is_error":false}\\n'),20);`,
  ].join("");
  const backend = new ProcessBackend({
    parserClass: ClaudeStreamParser,
    buildArgs: () => ["-e", script],
  });
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();

  const first = await iterator.next();
  assert.equal(first.value?.kind, "message");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const second = await iterator.next();

  assert.equal(second.done, false);
  assert.equal(second.value?.kind, "done");
  assert.equal(second.value?.reason, "completed");
});

// ── M12-14：控制面 env（runtimeEnv/waoEnv）优先级钉死 ─────────────────────
// claude-code 的 auto-memory 隔离依赖这条机制：buildChildEnv 合并序
// { ...inherited, ...credEnv, ...agentEnv, ...waoEnv }——backend runtimeEnv
// （waoEnv 段）必须压过同名 agent.env，否则 agent/task 配置可以反设安全 flag。
// 这是 provider-neutral 的共享层不变量，单独钉死，防未来重排合并序。
test("M12-14: backend runtimeEnv 覆盖同名 agent.env（控制面 env 优先级最高）", async () => {
  const captures = [];
  const spawnFn = (binary, args, opts) => {
    captures.push({ binary, args: [...args], opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 7171;
    child.exitCode = null;
    child.signalCode = null;
    setImmediate(() => {
      child.emit("spawn");
      setImmediate(() => { child.exitCode = 0; child.emit("close", 0); });
    });
    return child;
  };
  const backend = new ProcessBackend({
    parserClass: ClaudeStreamParser,
    buildArgs: () => ["-e", "process.exit(0)"],
    runtimeEnv: () => ({ WAO_MANAGED_SAFETY_FLAG: "1" }),
    spawnFn,
  });
  const agent = makeAgent({ env: { WAO_MANAGED_SAFETY_FLAG: "0" } });
  const handle = await backend.spawn(agent, { prompt: "t" });
  for await (const _ev of handle.events(new AbortController().signal)) { /* drain */ }
  assert.equal(captures.length, 1, "恰好一次 spawn");
  assert.equal(captures[0].opts.env.WAO_MANAGED_SAFETY_FLAG, "1", "runtimeEnv（waoEnv）必须压过 agent.env");
});

// ── M12-16：correctable wire（单 stream-json 进程 + stdin 投递）─────────────
//
// provider-neutral 能力 + Claude wire。correctable 任务把首个 prompt 经 stdin
// 投递（claude -p --input-format stream-json，无 positional prompt），并在 handle
// 上挂 sendCorrection，使后续纠正轮次投递到【同一】live 进程。非 correctable 路径
// 字节级兼容（stdio "ignore"，-p <prompt> positional，无 sendCorrection）。
// "delivered" 只证明字节进入 runtime stdin，不证明模型执行（queued≠delivered≠executed）。

// fake 子进程：捕获 argv/stdio/stdin 写入，emit spawn。stdout/close 不触发
// （argv/stdin 断言不需要 drain events）。
function makeCapturingChild() {
  const stdinChunks = [];
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.destroyed = false;
  stdin.writableEnded = false;
  stdin.write = (chunk, cb) => {
    stdinChunks.push(Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk));
    if (typeof cb === "function") setImmediate(() => cb(null));
    return true; // no backpressure
  };
  stdin.end = (chunk) => {
    if (chunk !== undefined) stdinChunks.push(String(chunk));
    stdin.writableEnded = true;
  };
  const child = new EventEmitter();
  child.stdin = stdin;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.pid = 80808;
  child.exitCode = null;
  child.signalCode = null;
  setImmediate(() => child.emit("spawn"));
  return { child, stdinChunks, stdinText: () => stdinChunks.join("") };
}

test("M12-16: capability 声明 — base ProcessBackend=false，ClaudeCodeBackend=true（读 boolean 不认 runtime 名）", () => {
  const base = new ProcessBackend({ parserClass: ClaudeStreamParser, buildArgs: () => [] });
  assert.equal(base.supportsInFlightCorrection, false, "base ProcessBackend 默认不支持");
  const claude = new ClaudeCodeBackend({});
  assert.equal(claude.supportsInFlightCorrection, true, "ClaudeCodeBackend 声明支持");
});

test("M12-16: correctable ClaudeCode argv = -p --input-format stream-json（无 positional prompt）；初始 prompt 经 stdin 投递为 stream-json", async () => {
  const cap = makeCapturingChild();
  const argv = [];
  const spawnFn = (binary, args, opts) => {
    argv.push([...args]);
    return cap.child;
  };
  const backend = new ClaudeCodeBackend({ spawnFn });
  const handle = await backend.spawn(makeAgent(), { prompt: "do the thing", correctable: true });

  const args = argv[0];
  assert.ok(args.includes("-p"), "correctable 仍带 -p（print mode）");
  assert.ok(args.includes("--input-format"), "correctable 带 --input-format");
  assert.equal(args[args.indexOf("--input-format") + 1], "stream-json", "input-format=stream-json");
  // positional prompt 绝不出现（prompt 改走 stdin）
  assert.equal(args.includes("do the thing"), false, "correctable 不把 prompt 作为 positional argv");
  // stdio[0] 必须是 pipe（否则无法投递）
  // 初始 prompt 已作为一条整 stream-json 行写入 stdin
  const lines = cap.stdinText().split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, "恰好一条初始 prompt 行");
  const envelope = JSON.parse(lines[0]);
  assert.equal(envelope.type, "user");
  assert.equal(envelope.message.role, "user");
  assert.equal(envelope.message.content[0].text, "do the thing");
  // 第 165 批：每条 stdin user 帧都带 WAO 生成的 uuid（回显对账键）。
  assert.equal(typeof envelope.uuid, "string");
  assert.ok(envelope.uuid.length > 0);
  // correctable handle 必须挂 sendCorrection
  assert.equal(typeof handle.sendCorrection, "function");
  assert.equal(handle.supportsSendCorrection, true);
});

test("M12-16: sendCorrection 投递一条整 stream-json user-message 行；交回 {ok:true, uuid}", async () => {
  const cap = makeCapturingChild();
  const backend = new ClaudeCodeBackend({ spawnFn: () => cap.child });
  const handle = await backend.spawn(makeAgent(), { prompt: "initial", correctable: true });
  const before = cap.stdinText();
  const res = await handle.sendCorrection("fix the off-by-one");
  assert.equal(res.ok, true);
  assert.equal(typeof res.uuid, "string");
  const added = cap.stdinText().slice(before.length);
  const envelope = JSON.parse(added.trim());
  assert.equal(envelope.type, "user");
  assert.equal(envelope.uuid, res.uuid, "写入帧上的 uuid 与回执一致");
  assert.equal(envelope.message.content[0].text, "fix the off-by-one");
  // 一条整行（以换行结尾）
  assert.ok(added.endsWith("\n"), "sendCorrection 写一条以换行结尾的整行");
});

test("M12-16: sendCorrection 在 stdin 已关闭时返回 closed-set {ok:false, reason:'stdin_closed'}", async () => {
  const cap = makeCapturingChild();
  const backend = new ClaudeCodeBackend({ spawnFn: () => cap.child });
  const handle = await backend.spawn(makeAgent(), { prompt: "initial", correctable: true });
  // 模拟 provider 进程已关闭 stdin（进程退出/管道断开）
  cap.child.stdin.destroyed = true;
  const res = await handle.sendCorrection("late correction");
  assert.equal(res.ok, false);
  assert.equal(res.reason, "stdin_closed");
  // 没有新字节进入（写被拒）
  assert.equal(cap.stdinText().includes("late correction"), false);
});

test("M12-16: sendCorrection write error (NOT a closed stdin) → closed-set {ok:false, reason:'send_failed'}; listeners never accumulate across corrections", async () => {
  const cap = makeCapturingChild();
  const backend = new ClaudeCodeBackend({ spawnFn: () => cap.child });
  const handle = await backend.spawn(makeAgent(), { prompt: "initial", correctable: true });
  // stdin is OPEN (passes the pre-check), but the write itself fails — a bounded
  // send failure, NOT stdin_closed. Route the failure via the async write
  // callback (the realistic mid-write error path).
  cap.child.stdin.write = (chunk, cb) => {
    if (typeof cb === "function") setImmediate(() => cb(new Error("EPIPE")));
    return true;
  };
  const beforeErr = cap.child.stdin.listenerCount("error");
  const beforeDrain = cap.child.stdin.listenerCount("drain");
  for (let i = 0; i < 3; i += 1) {
    const res = await handle.sendCorrection(`turn ${i}`);
    assert.equal(res.ok, false, `turn ${i} refused`);
    assert.equal(res.reason, "send_failed", `turn ${i} is send_failed, not stdin_closed`);
  }
  // Tail (b): the per-correction error/drain listeners must detach on settle,
  // NOT accumulate with the correction count.
  assert.equal(cap.child.stdin.listenerCount("error"), beforeErr, "no error-listener accumulation");
  assert.equal(cap.child.stdin.listenerCount("drain"), beforeDrain, "no drain-listener accumulation");
});

test("M12-16: sendCorrection synchronous write throw → {ok:false, reason:'send_failed'}; error listener detached (no leak)", async () => {
  const cap = makeCapturingChild();
  const backend = new ClaudeCodeBackend({ spawnFn: () => cap.child });
  const handle = await backend.spawn(makeAgent(), { prompt: "initial", correctable: true });
  cap.child.stdin.write = () => { throw new Error("sync write boom"); };
  const beforeErr = cap.child.stdin.listenerCount("error");
  const res = await handle.sendCorrection("late");
  assert.equal(res.ok, false);
  assert.equal(res.reason, "send_failed");
  assert.equal(cap.child.stdin.listenerCount("error"), beforeErr, "sync-throw path detaches the error listener too");
});

// 第 83 批 A：子进程死后写 stdin（EPIPE）不得打死 runner。现场（2026-11-07）同族：
// 子进程退出后下一次 stdin 写的回调收 EPIPE，**同时**管道发出无人监听的 'error'
// 事件——runner 整个进程退出码 1。correctable 分支的初始 prompt 写入失败本就走
// kill + 有界 throw 收口；本例钉的是：回调收错的同时管道发 'error' 事件（与真实
// 流同一次序：先回调、后事件；close 随后），spawn 仍有界拒绝、测试进程不崩。删掉
// processBackend correctable 分支的常驻 stdin 'error' 监听 → 未捕获异常 → 本文件
// 判红。
test("correctable 初始 prompt 写入失败（EPIPE 先于 close）→ 有界 spawn 失败，进程不崩", async () => {
  const cap = makeCapturingChild();
  const backend = new ClaudeCodeBackend({ spawnFn: () => cap.child });
  cap.child.stdin.write = (_chunk, cb) => {
    const error = new Error("write EPIPE");
    setImmediate(() => {
      cap.child.exitCode = 0; // EPIPE 先到，close 随后；_kill 对已退出进程是 no-op
      (typeof cb === "function" ? cb : () => {})(error);
      cap.child.stdin.emit("error", error);
      cap.child.emit("close", 0, null);
    });
    return true;
  };
  await assert.rejects(
    backend.spawn(makeAgent(), { prompt: "doomed", correctable: true }),
    /correctable spawn failed to write initial prompt to stdin: write EPIPE/,
  );
});

test("非 correctable 路径 — -p 不带位置参数，提示词以纯文本写进 stdin 后关闭，无 sendCorrection", async () => {
  const cap = makeCapturingChild();
  const argv = [];
  const stdioSeen = [];
  const spawnFn = (binary, args, opts) => {
    argv.push([...args]);
    stdioSeen.push(opts.stdio);
    return cap.child;
  };
  const backend = new ClaudeCodeBackend({ spawnFn });
  const handle = await backend.spawn(makeAgent(), { prompt: "ordinary run 长任务书" });
  const args = argv[0];
  assert.equal(stdioSeen[0][0], "pipe", "提示词走 stdin");
  assert.ok(args.includes("-p"), "非 correctable 仍带 -p");
  assert.equal(args.some((a) => a.includes("ordinary run")), false, "提示词不进命令行");
  assert.equal(args.includes("--input-format"), false, "非 correctable 不带 --input-format");
  assert.equal(handle.sendCorrection, undefined, "非 correctable handle 不挂 sendCorrection");
  assert.equal(handle.supportsSendCorrection, undefined);
  assert.equal(cap.stdinText(), "ordinary run 长任务书", "原样纯文本，不是 stream-json");
  assert.equal(cap.child.stdin.writableEnded, true, "写完即关闭 stdin");
});

test("codex 的提示词同样走 stdin，提示位写 -", async () => {
  const cap = makeCapturingChild();
  const argv = [];
  const backend = new CodexBackend({
    spawnFn: (binary, args) => { argv.push([...args]); return cap.child; },
    sessionUsage: NO_SESSION_USAGE,
  });
  await backend.spawn(makeAgent(), { prompt: "评审这个提交" });
  assert.equal(argv[0][argv[0].length - 1], "-");
  assert.equal(argv[0].includes("评审这个提交"), false);
  assert.equal(cap.stdinText(), "评审这个提交");
  assert.equal(cap.child.stdin.writableEnded, true);
});

test("M12-16: base ProcessBackend（supportsInFlightCorrection=false）即使 task.correctable=true 也不启用 correctable（能力门 defense-in-depth）", async () => {
  const cap = makeCapturingChild();
  const stdioSeen = [];
  const spawnFn = (binary, args, opts) => { stdioSeen.push(opts.stdio); return cap.child; };
  // 显式 encodeUserMessage，但 supportsInFlightCorrection 仍是 base 的 false
  const backend = new ProcessBackend({
    parserClass: ClaudeStreamParser,
    buildArgs: (_a, task) => ["-p", task.prompt],
    spawnFn,
    encodeUserMessage: (text) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }),
  });
  const handle = await backend.spawn(makeAgent(), { prompt: "x", correctable: true });
  assert.equal(stdioSeen[0][0], "ignore", "无能力声明 → 不 pipe stdin（即使 task.correctable=true）");
  assert.equal(handle.supportsSendCorrection, undefined, "无能力 → 不挂 sendCorrection");
  assert.equal(cap.stdinText(), "", "无能力 → 不写 stdin");
});

// ── M12-21：completed-empty truth — result.result fallback through the real ──
// process backend (fresh-vs-resume determinism).
//
// A provider runtime may deliver the worker's final answer ONLY in the terminal
// `result.result` field (no streamed assistant text) — a "resumed"/non-streamed
// completion. The parser must recover it as exactly one assistant message so
// the run is not misread as completed-empty. When the same text WAS already
// streamed ("fresh" streamed completion), the result repeat must NOT duplicate.
// These run the recovery through the real ProcessBackend + ClaudeStreamParser
// (the _emittedAssistantTexts Set lives for one run = one parser instance).

test("M12-21: resumed-style completion (result.result only, no streamed text) → recover one assistant message", async () => {
  // system init + result success with the answer ONLY in result.result.
  const lines = [
    '{"type":"system","subtype":"init"}',
    '{"type":"result","subtype":"success","is_error":false,"result":"recovered answer"}',
  ];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const messages = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(messages.length, 1, "exactly one recovered assistant message");
  assert.equal(messages[0].parts[0].text, "recovered answer");
  assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"), "done(completed) preserved");
});

test("M12-21: fresh-style completion (streamed text + identical result.result) → no duplicate", async () => {
  // The answer is streamed as an assistant message, then the result event
  // repeats the identical text. The fallback must NOT emit a second message.
  const lines = [
    '{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"live answer"}]}}',
    '{"type":"result","subtype":"success","is_error":false,"result":"live answer"}',
  ];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const messages = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(messages.length, 1, "identical streamed + result text must not duplicate");
  assert.equal(messages[0].parts[0].text, "live answer");
  assert.ok(events.some((e) => e.kind === "done" && e.reason === "completed"));
});

// ── M12-21 Lead correction: completed-empty marker at the ProcessBackend stream ──
//
// Contract #1/#4: a completion (parser done(completed) OR the exit-code-0
// fallback) that produced NO usable model effect must NOT read as ordinary
// success — ProcessBackend attaches the closed-set `completed_empty` marker to
// the done event. A completion WITH a usable effect (assistant text / command /
// file_written / tool_use / tool_result) stays an ordinary completed (no
// marker). A FAILED done never carries the marker. runtime_activity / thinking /
// metrics are transport activity, NOT usable effect.
//
// These are deterministic end-to-end tests through the real ProcessBackend +
// ClaudeStreamParser (the hasUsableEffect flag lives for one run = one stream).

test("M12-21: parser done(completed) with NO usable effect → done carries completed_empty marker", async () => {
  // A bare success result (no streamed assistant text, no result.result, no
  // tool/command evidence): the parser emits done(completed) and nothing usable.
  const lines = ['{"type":"result","subtype":"success","is_error":false}'];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "completed", "parser emitted a completion");
  assert.equal(done?.marker, "completed_empty", "no-effect completion carries the closed-set marker");
});

test("M12-21: exit-code-0 fallback with NO usable effect → done carries completed_empty marker", async () => {
  // Parser ignores the system line → emits no done; process exits 0 → the
  // exit-code-0 fallback synthesizes done(completed). With no usable effect it
  // carries completed_empty (transport success is not a useful result).
  const lines = ['{"type":"system","subtype":"init"}'];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines, 0)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "completed", "exit-0 fallback synthesizes a completion");
  assert.equal(done?.marker, "completed_empty", "no-effect exit-0 completion carries the marker");
});

test("M12-21: completion WITH assistant text → ordinary completed, NO marker", async () => {
  // Streamed assistant text is a usable effect → completion stays ordinary.
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(CLAUDE_LINES)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "completed");
  assert.equal(done?.marker, undefined, "a real assistant effect suppresses the marker");
});

test("M12-21B: completion with WHITESPACE-ONLY assistant text → done carries completed_empty marker", async () => {
  // M12-21B gap #2 (live path): a worker that emits only whitespace assistant
  // text did no usable model work. runEventIsUsableEffect trims (matching
  // assessRunEvidence._hasNonEmptyTextPart), so the live ProcessBackend
  // hasUsableEffect gate treats whitespace-only text as no effect and the
  // completion still carries completed_empty. This is the live counterpart to
  // the historical retrofit test in diagnosis.test.js — the two decisions must
  // agree on blank output.
  const lines = [
    '{"type":"assistant","message":{"id":"m_ws","content":[{"type":"text","text":"   \\n\\t  "}]}}',
    '{"type":"result","subtype":"success","is_error":false}',
  ];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const msg = events.find((e) => e.kind === "message" && e.role === "assistant");
  assert.ok(msg, "the whitespace-only assistant message was emitted");
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "completed");
  assert.equal(done?.marker, "completed_empty", "whitespace-only output does not suppress the marker");
});

test("M12-21: completion WITH a tool_use only (no text) → ordinary completed, NO marker", async () => {
  // An assistant turn whose only content is a tool_use (no text) still counts
  // as a usable effect — the worker took an action. The completion must NOT be
  // misread as completed-empty.
  const lines = [
    '{"type":"assistant","message":{"id":"m_tu","content":[{"type":"tool_use","id":"tu1","name":"Read","input":{"file_path":"/x"}}]}}',
    '{"type":"result","subtype":"success","is_error":false}',
  ];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  assert.ok(events.some((e) => e.kind === "tool_use"), "the tool_use evidence was emitted");
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "completed");
  assert.equal(done?.marker, undefined, "a tool_use effect suppresses the marker");
});

test("M12-21: failed done NEVER carries the completed_empty marker", async () => {
  // The marker is completion-only. A failed run keeps its failure shape.
  const lines = ['{"type":"result","subtype":"error","is_error":true,"result":"boom"}'];
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(lines)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  const events = [];
  for await (const ev of handle.events(new AbortController().signal)) {
    events.push(ev);
  }
  const done = events.find((e) => e.kind === "done");
  assert.equal(done?.reason, "failed", "error result → failed");
  assert.equal(done?.marker, undefined, "a failed done never carries the completion marker");
});

// ── M12-21: runEventIsUsableEffect predicate (the usable-effect definition) ──
//
// Pins the exact definition of "usable model effect" so the marker gate above
// cannot drift: the five evidence/effect kinds + non-empty assistant text count;
// transport-only signals (thinking / runtime_activity / metrics) and
// write_intent (containment telemetry, not a confirmed write) do NOT.

test("M12-21: DONE_MARKERS is the exact closed set [completed_empty]", () => {
  assert.deepEqual([...DONE_MARKERS], ["completed_empty"]);
});

test("M12-21: runEventIsUsableEffect — five effect kinds + non-blank assistant text count; transport does not", () => {
  // Usable effects.
  assert.equal(runEventIsUsableEffect(messageEvent("assistant", [{ type: "text", text: "hi" }])), true);
  assert.equal(runEventIsUsableEffect(commandEvent("ls", 0)), true);
  assert.equal(runEventIsUsableEffect(fileWrittenEvent("/p", {})), true);
  assert.equal(runEventIsUsableEffect(toolUseEvent("Read", {})), true);
  assert.equal(runEventIsUsableEffect(toolResultEvent("Read", "ok", false)), true);
  // NOT usable: empty-text / non-assistant messages.
  assert.equal(runEventIsUsableEffect(messageEvent("assistant", [{ type: "text", text: "" }])), false, "empty assistant text is not usable");
  assert.equal(runEventIsUsableEffect(messageEvent("assistant", [])), false, "no parts is not usable");
  assert.equal(runEventIsUsableEffect(messageEvent("user", [{ type: "text", text: "hi" }])), false, "user message is not a worker effect");
  // M12-21B: whitespace-only assistant text is NOT a usable effect — it must not
  // suppress the completed_empty marker. This matches assessRunEvidence._hasNonEmptyTextPart
  // (trim), so the live ProcessBackend marker decision and the historical evidence retrofit
  // cannot disagree on blank output.
  assert.equal(runEventIsUsableEffect(messageEvent("assistant", [{ type: "text", text: "   " }])), false, "whitespace-only assistant text is not usable");
  assert.equal(runEventIsUsableEffect(messageEvent("assistant", [{ type: "text", text: "\n\t  \r\n" }])), false, "newline/tab-only assistant text is not usable");
  assert.equal(runEventIsUsableEffect(messageEvent("assistant", [{ type: "text", text: "  " }, { type: "text", text: "ok" }])), true, "a non-blank part among blank parts is usable");

  // NOT usable: transport-only signals (runtime activity / thinking / metrics).
  assert.equal(runEventIsUsableEffect(runtimeActivityEvent("streaming")), false);
  assert.equal(runEventIsUsableEffect(thinkingEvent()), false);
  const bodyThinking = thinkingEvent(
    { text: "thinking with bounded body" },
    { redactString: (value) => value },
  );
  assert.equal(bodyThinking.text, "thinking with bounded body");
  assert.equal(runEventIsUsableEffect(bodyThinking), false,
    "第 311 批：带正文的 thinking 仍不是可用产出");
  assert.equal(runEventIsUsableEffect(metricsEvent({ input: 1 })), false);
  assert.equal(runEventIsUsableEffect({ kind: "model_request", basis: "turn", outputTokens: 10, generationMs: 5 }), false,
    "第 312 批：model_request 计时/用量事实不是可用产出");
  // NOT usable: write_intent is containment telemetry, not a confirmed write.
  assert.equal(runEventIsUsableEffect({ kind: "write_intent", path: "/p", toolCallId: "t1", correlationStatus: "tracked" }), false);
  // NOT usable: garbage / missing.
  assert.equal(runEventIsUsableEffect(null), false);
  assert.equal(runEventIsUsableEffect(undefined), false);
  assert.equal(runEventIsUsableEffect({ kind: "no_such_kind" }), false);
});

// ── R14（2026-08-18，TD-129a）：ProcessBackend 家族 messageId 真实契约哨兵 ──
//
// 背景（R13-C 的夹具空档）：cli.test.js 的 D 形状测试只钉【夹具链】的盘上形状
// （诚实夹具不返回 messageId → transcript 落盘无键）——若真实 processBackend.js
// 开始返回 messageId，夹具不变、该断言不红，"后端家族开始写 messageId"无任何
// 测试会察觉。本哨兵直接断言【后端真实产物】：ProcessBackend.spawn 返回体
// messageId/admittedSeq === undefined（processBackend.js 显式写死）。红 = 家族
// 开始真实返回 messageId（HTTP 家族的形状），
// 提示重新评估 R13-C 的全部 D 形状结论（cli.test.js R13-CLI-3 注释指向此处）。
//
// 断言取值不取键：spawn 返回体上键【存在】且值为 undefined（显式
// `messageId: undefined`），传输有意义的是序列化产物——JSON.stringify 丢
// undefined 值键，故 transcript 落盘无 messageId/admittedSeq 键，一并钉住。
test("R14-W3: 真实契约哨兵 — ProcessBackend 家族 spawn 结果 messageId/admittedSeq === undefined（后端开始真实返回 messageId 时本断言变红）", async () => {
  // (1) base ProcessBackend + 真实子进程（NODE 跑 mock 脚本）——真实后端产物。
  const backend = makeBackend(ClaudeStreamParser, () => ["-e", mockScript(CLAUDE_LINES)]);
  const handle = await backend.spawn(makeAgent(), { prompt: "test" });
  assert.equal(handle.messageId, undefined, "base ProcessBackend spawn 结果 messageId === undefined");
  assert.equal(handle.admittedSeq, undefined, "base ProcessBackend spawn 结果 admittedSeq === undefined");
  // 传输真相：序列化产物不含这两个键（undefined 被 JSON.stringify 丢弃）——
  // 这就是"该家族合法 TD-54 双写落盘均裸"的机制根源。
  assert.equal(JSON.stringify(handle).includes("messageId"), false, "序列化产物不含 messageId 键");
  assert.equal(JSON.stringify(handle).includes("admittedSeq"), false, "序列化产物不含 admittedSeq 键");
  // drain 真实子进程，不留孤儿。
  for await (const _ev of handle.events(new AbortController().signal)) { /* drain */ }

  // (2) 家族成员（claude-code / codex 均 extends ProcessBackend，
  //     其 spawn 返回体由 ProcessBackend.spawn 统一构造）。注入捕获型假 child
  //     只替换进程层——被测的返回体形状仍是真实 backend 代码的产物。
  const family = [
    ["claude-code", ClaudeCodeBackend],
    ["codex", CodexBackend],
  ];
  for (const [name, Klass] of family) {
    const cap = makeCapturingChild();
    const familyBackend = new Klass({ spawnFn: () => cap.child });
    const familyHandle = await familyBackend.spawn(makeAgent({ backend: name }), { prompt: "t" });
    assert.equal(familyHandle.messageId, undefined, `${name} spawn 结果 messageId === undefined`);
    assert.equal(familyHandle.admittedSeq, undefined, `${name} spawn 结果 admittedSeq === undefined`);
    assert.equal(JSON.stringify(familyHandle).includes("messageId"), false, `${name} 序列化产物不含 messageId 键`);
  }
});

// ── TD-246（2026-10-10 摩擦处置批）：嵌套派发豁免标记注入拒收 ──────────────
// 豁免是 Lead 命令级授权（0047 语义），worker 的任何配置面不得携带：车道配置
// 携带=拒绝；继承/凭据解析路径=大小写不敏感剔除；控制面 waoEnv 段不受限。
import { buildChildEnv } from "../../src/backends/processBackend.js";

test("TD-246: agent.env 携带豁免标记（精确名）→ 具名拒绝", () => {
  assert.throws(
    () => buildChildEnv([], { WAO_ALLOW_NESTED_DISPATCH: "1" }, {}),
    (err) => err.message.includes("WAO_ALLOW_NESTED_DISPATCH") && err.message.includes("not allowed"),
  );
});

test("TD-246: agent.env 小写变体同样拒绝（Windows env 名大小写不敏感）", () => {
  assert.throws(
    () => buildChildEnv([], { wao_allow_nested_dispatch: "1" }, {}),
    (err) => err.message.includes("wao_allow_nested_dispatch"),
  );
});

test("TD-246: 继承路径剔除——即便名字进了继承白名单也不透传", () => {
  const saved = process.env.WAO_ALLOW_NESTED_DISPATCH;
  process.env.WAO_ALLOW_NESTED_DISPATCH = "1";
  try {
    const env = buildChildEnv(["WAO_ALLOW_NESTED_DISPATCH"], {}, {});
    assert.equal(env.WAO_ALLOW_NESTED_DISPATCH, undefined, "豁免标记不走继承");
  } finally {
    if (saved === undefined) delete process.env.WAO_ALLOW_NESTED_DISPATCH;
    else process.env.WAO_ALLOW_NESTED_DISPATCH = saved;
  }
});

test("TD-246: 凭据解析路径剔除（注册表把凭据名配成豁免标记的情形）", () => {
  const env = buildChildEnv(["WAO_ALLOW_NESTED_DISPATCH"], {}, {}, { WAO_ALLOW_NESTED_DISPATCH: "1" });
  assert.equal(env.WAO_ALLOW_NESTED_DISPATCH, undefined, "豁免标记不解析为凭据");
});

test("TD-246: 控制面 waoEnv 段仍是权威来源（控制面自持，不在拒收范围）", () => {
  const env = buildChildEnv([], {}, { WAO_ALLOW_NESTED_DISPATCH: "1" });
  assert.equal(env.WAO_ALLOW_NESTED_DISPATCH, "1", "waoEnv 段=控制面自持段，语义不变");
});

// ===== 继承名单随系统而异：Windows 一字不多，其余系统另放行 HOME 等 =====

const WINDOWS_INHERITED_ENV = [
  "ALL_PROXY", "APPDATA", "COLORTERM", "COMSPEC", "HOMEDRIVE", "HOMEPATH",
  "HTTP_PROXY", "HTTPS_PROXY", "LANG", "LC_ALL", "LOCALAPPDATA", "NODE_EXTRA_CA_CERTS",
  "NO_PROXY", "NUMBER_OF_PROCESSORS", "OS", "PATH", "PATHEXT", "PROCESSOR_ARCHITECTURE",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "SSL_CERT_DIR",
  "SSL_CERT_FILE", "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TERM", "TMP", "USERDOMAIN",
  "USERNAME", "USERPROFILE", "WINDIR",
];
const POSIX_INHERITED_ENV = [
  "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "TZ", "LC_CTYPE", "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS",
];

test("继承名单：Windows 与原名单完全相同；Linux、macOS 另放行 HOME 等，且没有凭据形状的名字", () => {
  assert.deepEqual(platformChildEnvNames("win32"), []);
  assert.deepEqual(platformChildEnvNames("linux"), POSIX_INHERITED_ENV);
  assert.deepEqual(platformChildEnvNames("darwin"), POSIX_INHERITED_ENV);
  const extra = process.platform === "win32" ? [] : POSIX_INHERITED_ENV;
  assert.deepEqual([...SAFE_INHERITED_ENV].sort(), [...WINDOWS_INHERITED_ENV, ...extra].sort());
  assert.deepEqual(POSIX_INHERITED_ENV.filter(isSecretEnvName), []);
});

test("buildChildEnv: HOME 只在非 Windows 从本进程继承", () => {
  const saved = process.env.HOME;
  process.env.HOME = "wao-test-home";
  try {
    assert.equal(buildChildEnv([], {}, {}).HOME, process.platform === "win32" ? undefined : "wao-test-home");
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
});

// ===== 决定 0070：进程式后端的静默期取样（只供观察，不收口） =====

// 假 child 正常退出（关队列）。测试无论成败都要调，否则事件流永远等下去。
function closeChild(cap, code = 0) {
  cap.child.exitCode = code;
  cap.child.emit("exit", code, null);
  cap.child.emit("close", code, null);
}

async function waitUntil(predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return predicate();
}

test("0070-B1: 转录静默期间，取样读到后代进程在干活 → 落 runtime_activity(process_active)；不影响完成路径", async () => {
  const cap = makeCapturingChild();
  let cpuMs = 0;
  const backend = new ClaudeCodeBackend({
    spawnFn: () => cap.child,
    // 每次取样累计 CPU 都多 400ms：任何一个观察窗比对都读得到活动。
    processProbe: async () => new Map([[5001, { cpu100ns: (cpuMs += 400) * 10_000, ioBytes: 0 }]]),
    deliverableProbe: async () => null,
    quietSampleAfterMs: 300,
    quietSampleWindowMs: 300,
  });
  const handle = await backend.spawn(makeAgent(), { prompt: "run the suite" });
  const events = [];
  const consume = (async () => { for await (const ev of handle.events()) events.push(ev); })();
  try {
    assert.ok(await waitUntil(() => events.some((e) => e.kind === "runtime_activity")), "静默期内落了体征事实");
    assert.ok(events.every((e) => e.kind === "runtime_activity" && e.status === "process_active"), JSON.stringify(events));
  } finally {
    closeChild(cap);
    await consume;
  }
  // 取样事实不改变完成判定：进程 exit 0 且没有可用产出 → completed_empty（与没有取样时相同）。
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "completed");
  assert.equal(done.marker, "completed_empty", "runtime_activity 不算可用产出");
});

test("0070-B2: 取样读不到任何体征 → 不落事实，也绝不收口（进程式后端没有静默收口门）", async () => {
  const cap = makeCapturingChild();
  let probes = 0;
  const backend = new ClaudeCodeBackend({
    spawnFn: () => cap.child,
    processProbe: async () => { probes += 1; return new Map([[5001, { cpu100ns: 0, ioBytes: 0 }]]); },
    deliverableProbe: async () => "fp-constant",
    quietSampleAfterMs: 300,
    quietSampleWindowMs: 300,
  });
  const handle = await backend.spawn(makeAgent(), { prompt: "wait" });
  const events = [];
  const consume = (async () => { for await (const ev of handle.events()) events.push(ev); })();
  try {
    // 至少走完一轮（基线 + 比对 = 两次取样）。
    assert.ok(await waitUntil(() => probes >= 2), `取样发生过（实际 ${probes} 次）`);
    assert.deepEqual(events, [], "没读到体征：零事件，流仍在等，没有被收口");
  } finally {
    closeChild(cap);
    await consume;
  }
  assert.equal(events.at(-1).kind, "done");
});

test("0070-B3: silentTimeout 的\"启动后零事件\"语义不被取样事实改变（体征事实不是 worker 事件）", async () => {
  const cap = makeCapturingChild();
  let probes = 0;
  const backend = new ClaudeCodeBackend({
    spawnFn: () => cap.child,
    processProbe: async () => { probes += 1; return new Map([[5001, { cpu100ns: probes * 4_000_000, ioBytes: 0 }]]); },
    deliverableProbe: async () => null,
    quietSampleAfterMs: 200,
    quietSampleWindowMs: 200,
  });
  const handle = await backend.spawn(makeAgent(), { prompt: "wait" });
  const events = [];
  // silentTimeout 900ms：期间取样会落体征事实，但它们不是 worker 事件——到点照样判静默。
  const consume = (async () => { for await (const ev of handle.events(undefined, { silentTimeout: 900 })) events.push(ev); })();
  try {
    await consume;
  } finally {
    closeChild(cap);
  }
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /^silent timeout: no events within 900ms/);
  assert.ok(events.some((e) => e.kind === "runtime_activity" && e.status === "process_active"), "取样事实在静默判定之前落过");
});

test("0070-B4: 注入假 spawn 而不给探针 → 不建取样器（既有测试的等待节奏不变）；真 spawn 下缺省为真探针", async () => {
  const fake = new ClaudeCodeBackend({ spawnFn: () => makeCapturingChild().child });
  assert.equal(fake._processProbe, null);
  assert.equal(fake._deliverableProbe, null);
  const real = new ClaudeCodeBackend({});
  assert.equal(typeof real._processProbe, "function");
  assert.equal(typeof real._deliverableProbe, "function");
});

test("0070-B5（会审 sol）: 取样探针还在跑的时候进程退出了 → 探针一返回就收尾，不等下一个取样定时器", async () => {
  const cap = makeCapturingChild();
  let probing = null;
  const backend = new ClaudeCodeBackend({
    spawnFn: () => cap.child,
    // 探针要跑 400ms；基线之后的下一个定时器是 60s。
    processProbe: () => {
      probing ??= Date.now();
      return new Promise((r) => setTimeout(() => r(new Map([[5001, { cpu100ns: 0, ioBytes: 0 }]])), 400));
    },
    deliverableProbe: async () => null,
    quietSampleAfterMs: 200,
    quietSampleWindowMs: 60_000,
  });
  const handle = await backend.spawn(makeAgent(), { prompt: "wait" });
  const events = [];
  const consume = (async () => { for await (const ev of handle.events()) events.push(ev); })();
  assert.ok(await waitUntil(() => probing !== null), "基线探针开始了");
  // 探针在途时进程退出：这次唤醒发生在没有等待器的时候。
  closeChild(cap);
  const closedAt = Date.now();
  await consume;
  assert.ok(Date.now() - closedAt < 3000, `收尾用了 ${Date.now() - closedAt}ms——不是等 60s 的取样定时器`);
  assert.equal(events.at(-1).kind, "done");
});

// ── TD-352：resume 轮不刷新会话级指令的后端，把本轮合同重述进提示词 ───────────────
//
// claude `--resume` 不采用新的 `--append-system-prompt`，codex `exec resume` 不采用新的
// `-c developer_instructions`（2026-11-18 实测）。续修轮放宽的 allowedPaths 只能随提示词
// 到达 worker。

const TD352_CONTRACT = "DELIVERY EXECUTION CONTRACT\n- AUTHORIZED_PATHS_JSON: [\"docs\",\"src\"]\n\n---\n\nROLE: coder";
const TD352_RESUME = { mode: "run_lineage", turn: "resume", opaqueUuid: "00000000-0000-4000-8000-000000000352", priorRunId: "run_prior" };

test("TD-352: capability 声明——base ProcessBackend=false，ClaudeCodeBackend 与 CodexBackend=true", () => {
  const base = new ProcessBackend({ parserClass: ClaudeStreamParser, buildArgs: () => [] });
  assert.equal(base.resumeKeepsSessionInstructions, false);
  assert.equal(new ClaudeCodeBackend({}).resumeKeepsSessionInstructions, true);
  assert.equal(new CodexBackend({}).resumeKeepsSessionInstructions, true);
});

test("TD-352: turnPrompt 只在声明了能力的后端、resume 轮、有角色合同时重述；其余原样", () => {
  const flagged = { resumeKeepsSessionInstructions: true };
  const restated = turnPrompt(flagged, { prompt: "do it", roleContract: TD352_CONTRACT, sessionReuse: TD352_RESUME });
  assert.equal(restated, `${RESUMED_INSTRUCTIONS_HEADER}\n\n${TD352_CONTRACT}\n\n---\n\ndo it`);
  assert.ok(restated.includes('AUTHORIZED_PATHS_JSON: ["docs","src"]'), "本轮的授权清单随提示词到达");
  assert.equal(turnPrompt(flagged, { prompt: "do it", roleContract: TD352_CONTRACT, sessionReuse: { ...TD352_RESUME, turn: "first" } }), "do it", "首轮走会话级通道，不重述");
  assert.equal(turnPrompt(flagged, { prompt: "do it", roleContract: TD352_CONTRACT }), "do it", "非复用运行不重述");
  assert.equal(turnPrompt(flagged, { prompt: "do it", sessionReuse: TD352_RESUME }), "do it", "没有角色合同不重述");
  assert.equal(turnPrompt({}, { prompt: "do it", roleContract: TD352_CONTRACT, sessionReuse: TD352_RESUME }), "do it", "未声明能力的后端不重述");
  assert.equal(turnPrompt({ resumeKeepsSessionInstructions: "yes" }, { prompt: "do it", roleContract: TD352_CONTRACT, sessionReuse: TD352_RESUME }), "do it", "能力按 === true 读取");
  assert.equal(turnPrompt(flagged, { prompt: "do it", roleContract: "", sessionReuse: TD352_RESUME }), "do it", "空的角色合同不重述");
});

test("TD-352: 重述开头的措辞——替换对话里更早的每一份合同（系统指令与此前消息），点名只读合同与授权清单", () => {
  assert.match(RESUMED_INSTRUCTIONS_HEADER, /^\[WAO control plane\] /);
  assert.match(RESUMED_INSTRUCTIONS_HEADER, /replace every earlier copy/);
  assert.match(RESUMED_INSTRUCTIONS_HEADER, /read-only contract/);
  assert.match(RESUMED_INSTRUCTIONS_HEADER, /in your system instructions and in earlier messages/);
  assert.match(RESUMED_INSTRUCTIONS_HEADER, /AUTHORIZED_PATHS_JSON/);
  assert.match(RESUMED_INSTRUCTIONS_HEADER, /follow these\.$/);
});

test("TD-352: 声明了重述的后端都走标准输入送提示词（否则重述不会生效）", () => {
  for (const backend of [new ClaudeCodeBackend({}), new CodexBackend({})]) {
    assert.equal(backend.resumeKeepsSessionInstructions, true);
    assert.equal(backend.promptViaStdin, true);
  }
});

test("TD-352: CodexBackend 真实 spawn 的 resume 轮——stdin 以重述开头，命令行仍恰好一次带 developer_instructions", async () => {
  const cap = makeCapturingChild();
  const argv = [];
  const backend = new CodexBackend({
    spawnFn: (binary, args) => { argv.push([...args]); return cap.child; },
    sessionUsage: NO_SESSION_USAGE,
  });
  await backend.spawn(makeAgent({ backend: "codex" }), {
    prompt: "continue the work",
    roleContract: TD352_CONTRACT,
    sessionReuse: TD352_RESUME,
    priorProviderSessionId: "01a0c56d-981d-7ad3-9613-0050e1546f8d",
  });
  const written = cap.stdinText();
  assert.ok(written.startsWith(RESUMED_INSTRUCTIONS_HEADER));
  assert.ok(written.includes('AUTHORIZED_PATHS_JSON: ["docs","src"]'));
  assert.ok(written.endsWith("continue the work"));
  const devArgs = argv[0].filter((a) => a.startsWith("developer_instructions="));
  assert.equal(devArgs.length, 1, "会话级通道照旧恰好一次");
  assert.ok(argv[0].includes("resume"), "确实是 exec resume");
});

class Td352Backend extends ProcessBackend {
  resumeKeepsSessionInstructions = true;
  promptViaStdin = true;
  supportsInFlightCorrection = true;
}

test("TD-352: resume 轮经标准输入写入的提示词带重述的合同（promptViaStdin 路径）", async () => {
  const cap = makeCapturingChild();
  const backend = new Td352Backend({ parserClass: ClaudeStreamParser, buildArgs: () => [], spawnFn: () => cap.child });
  await backend.spawn(makeAgent(), { prompt: "continue the work", roleContract: TD352_CONTRACT, sessionReuse: TD352_RESUME });
  const written = cap.stdinText();
  assert.ok(written.startsWith(RESUMED_INSTRUCTIONS_HEADER), "重述在前");
  assert.ok(written.includes('AUTHORIZED_PATHS_JSON: ["docs","src"]'));
  assert.ok(written.endsWith("continue the work"), "Lead 的提示词在后");
});

test("TD-352: 首轮经标准输入写入的提示词不带重述（字节不变）", async () => {
  const cap = makeCapturingChild();
  const backend = new Td352Backend({ parserClass: ClaudeStreamParser, buildArgs: () => [], spawnFn: () => cap.child });
  await backend.spawn(makeAgent(), { prompt: "start the work", roleContract: TD352_CONTRACT, sessionReuse: { ...TD352_RESUME, turn: "first" } });
  assert.equal(cap.stdinText(), "start the work");
});

test("TD-352: correctable 的 resume 轮，首条 stream-json 用户消息带重述的合同", async () => {
  const cap = makeCapturingChild();
  const backend = new Td352Backend({
    parserClass: ClaudeStreamParser,
    buildArgs: () => [],
    spawnFn: () => cap.child,
    encodeUserMessage: (text) => JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } }),
  });
  await backend.spawn(makeAgent(), { prompt: "continue", roleContract: TD352_CONTRACT, sessionReuse: TD352_RESUME, correctable: true });
  const lines = cap.stdinText().split("\n").filter((l) => l.length > 0);
  assert.equal(lines.length, 1, "恰好一条初始用户消息");
  const text = JSON.parse(lines[0]).message.content[0].text;
  assert.ok(text.startsWith(RESUMED_INSTRUCTIONS_HEADER));
  assert.ok(text.includes('AUTHORIZED_PATHS_JSON: ["docs","src"]'));
  assert.ok(text.endsWith("continue"));
});

test("TD-352: 首轮交付合同预先授权以同一标记开头的重述——codex 不让用户消息改写 developer 级指令", async () => {
  const { composeDeliveryExecutionContract, RESUMED_INSTRUCTIONS_MARKER } = await import("../../src/application/roleContract.js");
  assert.ok(RESUMED_INSTRUCTIONS_HEADER.startsWith(RESUMED_INSTRUCTIONS_MARKER), "重述的开头就是合同里说的那个标记");
  const scoped = composeDeliveryExecutionContract({ allowedPaths: ["src"] });
  const clause = scoped.split("\n").find((l) => l.startsWith("- A later turn of this conversation may restate this contract"));
  assert.ok(clause, "带授权清单的交付合同里有预先授权条款");
  assert.ok(clause.includes(`"${RESUMED_INSTRUCTIONS_MARKER}"`), "条款点名同一个标记");
  assert.ok(clause.includes("AUTHORIZED_PATHS_JSON"), "条款写明授权清单也随重述替换");
  assert.match(clause, /issued by this same control plane/, "条款写明重述来自同一控制面");
  assert.match(clause, /replaces this contract and any earlier restatement/, "条款写明替换本合同与此前重述");
  assert.ok(!composeDeliveryExecutionContract().includes(RESUMED_INSTRUCTIONS_MARKER), "无授权清单的基础合同不变");
});

test("TD-352: 首轮只读合同同样预先授权重述——同一角色先只读、后普通派发可复用原会话", async () => {
  const { composeReadOnlyExecutionContract, RESUMED_INSTRUCTIONS_MARKER } = await import("../../src/application/roleContract.js");
  const lines = composeReadOnlyExecutionContract().split("\n");
  const clause = lines.at(-1);
  assert.ok(clause.startsWith("- A later turn of this conversation may restate"), "只读合同末行是预先授权条款");
  assert.ok(clause.includes(`"${RESUMED_INSTRUCTIONS_MARKER}"`), "条款点名同一个标记");
  assert.match(clause, /issued by this same control plane/, "条款写明重述来自同一控制面");
  assert.match(clause, /replaces this contract and any earlier restatement/, "条款写明替换本合同与此前重述");
  assert.match(clause, /a restatement without this read-only contract ends read-only mode for that turn\.$/, "条款写明不带只读合同的重述当轮不再只读");
  assert.equal(lines.filter((l) => l.includes(RESUMED_INSTRUCTIONS_MARKER)).length, 1, "恰一次");
});
