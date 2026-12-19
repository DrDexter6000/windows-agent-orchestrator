import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

import {
  codexSessionSize,
  createCodexRequestTracker,
  createCodexSessionReader,
  extractCodexModelRequests,
} from "../../src/backends/codexSessionUsage.js";
import { CodexBackend } from "../../src/backends/codex.js";

const CREATED_AT = Date.parse("2026-12-19T10:00:00.000Z");

function uuidV7For(ms) {
  const hex = ms.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7abc-8def-0123456789ab`;
}

const iso = (ms) => new Date(ms).toISOString();
const line = (timestamp, ordinal, type, payload) => JSON.stringify({ timestamp, ordinal, type, payload });
const taskStarted = (ms, ordinal = 1) => line(iso(ms), ordinal, "event_msg", { type: "task_started", turn_id: "turn_1" });
const taskComplete = (ms, ordinal = 2) => line(iso(ms), ordinal, "event_msg", { type: "task_complete", turn_id: "turn_1" });
const tokenUsage = (ms, ordinal, outputTokens, threadId) => line(iso(ms), ordinal, "token_usage_record", {
  thread_id: threadId,
  turn_id: "turn_1",
  usage: { input_tokens: 100, output_tokens: outputTokens, reasoning_output_tokens: 1, total_tokens: 100 + outputTokens },
});
const customToolOutput = (ms, ordinal) => line(iso(ms), ordinal, "response_item", {
  type: "custom_tool_call_output", call_id: "call_1", output: "tool says hi",
});
const functionToolOutput = (ms, ordinal) => line(iso(ms), ordinal, "response_item", {
  type: "function_call_output", call_id: "call_2", output: "fn says hi",
});

function dayFilePath(home, createdMs, threadId, dayOffset = 0) {
  const base = new Date(createdMs);
  const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset);
  const dir = join(
    home,
    "sessions",
    String(day.getFullYear()).padStart(4, "0"),
    String(day.getMonth() + 1).padStart(2, "0"),
    String(day.getDate()).padStart(2, "0"),
  );
  return { dir, file: join(dir, `rollout-2026-12-19T10-00-00-${threadId}.jsonl`) };
}

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), "wao-codex-session-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeSession(home, threadId, createdMs, text, dayOffset = 0) {
  const { dir, file } = dayFilePath(home, createdMs, threadId, dayOffset);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, text, "utf8");
  return { dir, file };
}

async function readAll(reader) {
  const records = [];
  for (let round = 0; round < 4096; round += 1) {
    const batch = await reader.poll();
    records.push(...batch.records);
    if (!batch.found || !batch.hasMore) break;
  }
  return records;
}

test("codex reader: two requests with tool outputs between → step records with output_tokens and time diffs", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const text = [
    taskStarted(t0, 1),
    tokenUsage(t0 + 1000, 2, 10, threadId),
    customToolOutput(t0 + 5000, 3),
    tokenUsage(t0 + 9000, 4, 25, threadId),
    functionToolOutput(t0 + 12000, 5),
    tokenUsage(t0 + 15500, 6, 7, threadId),
    taskComplete(t0 + 16000, 7),
  ].join("\n") + "\n";
  writeSession(home, threadId, CREATED_AT, text);

  const reader = createCodexSessionReader({ home, threadId, offset: 0 });
  const records = await readAll(reader);
  assert.deepEqual(extractCodexModelRequests(records), [
    { basis: "step", outputTokens: 10, generationMs: 1000, endedAtMs: t0 + 1000 },
    { basis: "step", outputTokens: 25, generationMs: 4000, endedAtMs: t0 + 9000 },
    { basis: "step", outputTokens: 7, generationMs: 3500, endedAtMs: t0 + 15500 },
  ]);
});

test("codex reader: a command finishing in the background after the tool output changes nothing", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const backgroundFinish = line(iso(t0 + 6000), 4, "event_msg", {
    type: "command_completed", command: "long-running", exit_code: 0,
  });
  const backgroundResponse = line(iso(t0 + 7000), 5, "response_item", {
    type: "mcp_tool_call_end", call_id: "call_1", output: "done",
  });
  const text = [
    taskStarted(t0, 1),
    customToolOutput(t0 + 2000, 2),
    backgroundFinish,
    backgroundResponse,
    tokenUsage(t0 + 9000, 6, 9, threadId),
    taskComplete(t0 + 9500, 7),
  ].join("\n") + "\n";
  writeSession(home, threadId, CREATED_AT, text);
  const records = await readAll(createCodexSessionReader({ home, threadId, offset: 0 }));
  assert.deepEqual(extractCodexModelRequests(records), [
    { basis: "step", outputTokens: 9, generationMs: 7000, endedAtMs: t0 + 9000 },
  ], "background command completion records do not reset the request start");
});

test("codex reader: resumed file counts only bytes after the offset; lookup checks UUIDv7 day and neighbours", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const oldText = [
    taskStarted(CREATED_AT - 100_000, 1),
    tokenUsage(CREATED_AT - 99_000, 2, 50, threadId),
    taskComplete(CREATED_AT - 98_000, 3),
  ].join("\n") + "\n";
  // 文件放在创建日的后一天目录（邻居目录也能找到）。
  const { file } = writeSession(home, threadId, CREATED_AT, oldText, 1);
  assert.equal(codexSessionSize(home, threadId), Buffer.byteLength(oldText, "utf8"));
  const offset = codexSessionSize(home, threadId);
  appendFileSync(file, [
    taskStarted(t0, 4),
    tokenUsage(t0 + 2000, 5, 12, threadId),
    taskComplete(t0 + 2500, 6),
  ].join("\n") + "\n");
  const records = await readAll(createCodexSessionReader({ home, threadId, offset }));
  assert.deepEqual(extractCodexModelRequests(records), [
    { basis: "step", outputTokens: 12, generationMs: 2000, endedAtMs: t0 + 2000 },
  ], "only the newly appended turn counts");

  // 前一天目录也能找到。
  const previousThread = uuidV7For(CREATED_AT + 60_000);
  const previous = dayFilePath(home, CREATED_AT + 60_000, previousThread, -1);
  mkdirSync(previous.dir, { recursive: true });
  writeFileSync(previous.file, oldText, "utf8");
  assert.equal(codexSessionSize(home, previousThread), Buffer.byteLength(oldText, "utf8"));
});

test("codex reader: half-written last line waits for the rest", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const usageLine = tokenUsage(t0 + 2000, 2, 33, threadId);
  const split = Math.floor(usageLine.length / 2);
  const { file } = writeSession(home, threadId, CREATED_AT, `${taskStarted(t0, 1)}\n${usageLine.slice(0, split)}`);
  const reader = createCodexSessionReader({ home, threadId, offset: 0 });
  const tracker = createCodexRequestTracker();
  const first = await reader.poll();
  assert.deepEqual(first.records.map((r) => r.type), ["start"], "half line is not parsed yet");
  assert.deepEqual(extractCodexModelRequests(first.records, tracker), []);
  appendFileSync(file, `${usageLine.slice(split)}\n${taskComplete(t0 + 2500, 3)}\n`);
  const second = await reader.poll();
  assert.deepEqual(second.records.map((r) => r.type), ["usage", "complete"]);
  assert.deepEqual(extractCodexModelRequests(second.records, tracker), [
    { basis: "step", outputTokens: 33, generationMs: 2000, endedAtMs: t0 + 2000 },
  ]);
});

test("codex reader: a multi-megabyte foreign line is skipped without being kept", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const huge = line(iso(t0 + 1500), 2, "response_item", {
    type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(5 * 1024 * 1024) }],
  });
  const text = [
    taskStarted(t0, 1),
    huge,
    tokenUsage(t0 + 5000, 3, 21, threadId),
    taskComplete(t0 + 5500, 4),
  ].join("\n") + "\n";
  writeSession(home, threadId, CREATED_AT, text);
  const reader = createCodexSessionReader({ home, threadId, offset: 0 });
  const records = [];
  let polls = 0;
  for (let round = 0; round < 512; round += 1) {
    const batch = await reader.poll();
    polls += 1;
    records.push(...batch.records);
    if (!batch.hasMore) break;
  }
  assert.ok(polls > 1, "huge line is consumed over multiple bounded polls");
  assert.deepEqual(records.map((r) => r.type), ["start", "usage", "complete"]);
  assert.equal(JSON.stringify(records).includes("xxxx"), false, "foreign line content is never kept");
  assert.deepEqual(extractCodexModelRequests(records), [
    { basis: "step", outputTokens: 21, generationMs: 5000, endedAtMs: t0 + 5000 },
  ], "the foreign message line is not a start; task_started remains the start");
});

test("codex reader: usage without a start yields no record; usage consumes the start", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  writeSession(home, threadId, CREATED_AT, `${tokenUsage(t0, 1, 4, threadId)}\n`);
  const bare = await readAll(createCodexSessionReader({ home, threadId, offset: 0 }));
  assert.deepEqual(extractCodexModelRequests(bare), []);

  const secondThread = uuidV7For(CREATED_AT + 1000);
  const text = [
    taskStarted(t0, 1),
    tokenUsage(t0 + 1000, 2, 8, secondThread),
    tokenUsage(t0 + 2000, 3, 9, secondThread),
  ].join("\n") + "\n";
  writeSession(home, secondThread, CREATED_AT + 1000, text);
  const records = await readAll(createCodexSessionReader({ home, threadId: secondThread, offset: 0 }));
  assert.deepEqual(extractCodexModelRequests(records), [
    { basis: "step", outputTokens: 8, generationMs: 1000, endedAtMs: t0 + 1000 },
  ], "the second usage has no start since the previous one");
});

test("codex reader: bad timestamps and missing usage numbers yield no record", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const badStart = line("not-a-time", 1, "event_msg", { type: "task_started" });
  writeSession(home, threadId, CREATED_AT, `${badStart}\n${tokenUsage(t0 + 1000, 2, 5, threadId)}\n`);
  const first = await readAll(createCodexSessionReader({ home, threadId, offset: 0 }));
  assert.deepEqual(extractCodexModelRequests(first), []);

  const secondThread = uuidV7For(CREATED_AT + 1000);
  const badUsageTimestamp = line("garbage", 2, "token_usage_record", {
    usage: { output_tokens: 5 }, thread_id: secondThread,
  });
  const text = [
    taskStarted(t0, 1),
    badUsageTimestamp,
    tokenUsage(t0 + 2000, 3, 6, secondThread),
  ].join("\n") + "\n";
  writeSession(home, secondThread, CREATED_AT + 1000, text);
  const second = await readAll(createCodexSessionReader({ home, threadId: secondThread, offset: 0 }));
  assert.deepEqual(extractCodexModelRequests(second), [], "bad usage timestamp still consumes the start");

  const thirdThread = uuidV7For(CREATED_AT + 2000);
  const missingOutput = line(iso(t0 + 1000), 2, "token_usage_record", { usage: {}, thread_id: thirdThread });
  writeSession(home, thirdThread, CREATED_AT + 2000, `${taskStarted(t0, 1)}\n${missingOutput}\n`);
  const third = await readAll(createCodexSessionReader({ home, threadId: thirdThread, offset: 0 }));
  assert.deepEqual(extractCodexModelRequests(third), []);
});

test("codex reader: missing file / missing folder / invalid thread id → no records, no throw", async (t) => {
  const home = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  assert.equal(codexSessionSize(home, threadId), 0);
  const reader = createCodexSessionReader({ home, threadId, offset: 0 });
  const batch = await reader.poll();
  assert.deepEqual(batch, { records: [], found: false, hasMore: false });
  const bad = createCodexSessionReader({ home, threadId: "not-a-uuid", offset: 0 });
  assert.deepEqual(await bad.poll(), { records: [], found: false, hasMore: false });
  const tracker = createCodexRequestTracker();
  assert.deepEqual(extractCodexModelRequests([], tracker), []);
});

// ===== 通过 backend 接线：事件流里带出 step 记录，done 前排空 =====

function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 55555;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { on() {}, end() {} };
  const originalOnce = child.once.bind(child);
  child.once = (event, listener) => {
    originalOnce(event, listener);
    if (event === "spawn") queueMicrotask(() => listener());
    return child;
  };
  child.kill = () => true;
  return child;
}

const codexFrame = (obj) => `${JSON.stringify(obj)}\n`;
const NO_SESSION_USAGE = Object.freeze({
  size: () => 0,
  createReader: () => ({ poll: async () => ({ records: [], found: false, hasMore: false }) }),
});

function codexAgent(dir, home) {
  return {
    id: "coder_codex",
    backend: "codex",
    cwd: dir,
    binary: "fake-codex",
    env: home ? { CODEX_HOME: home } : {},
  };
}

test("codex backend: step records arrive while the run is going and before done", async (t) => {
  const home = makeHome(t);
  const workDir = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  writeSession(home, threadId, CREATED_AT, [
    taskStarted(t0, 1),
    tokenUsage(t0 + 1500, 2, 12, threadId),
    taskComplete(t0 + 2000, 3),
  ].join("\n") + "\n");
  const child = makeFakeChild();
  let clock = 0;
  const backend = new CodexBackend({
    spawnFn: () => child,
    sessionUsageClock: () => clock,
  });
  const handle = await backend.spawn(codexAgent(workDir, home), { prompt: "do it" });
  const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();
  child.stdout.emit("data", Buffer.from(
    codexFrame({ type: "thread.started", thread_id: threadId })
    + codexFrame({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "working" } }),
  ));
  const first = await iterator.next();
  assert.equal(first.value?.kind, "message", "the read does not hold up the event that starts it");
  // The record comes with a later event, once the read is done.
  let record = null;
  for (let n = 0; n < 200 && record === null; n += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    child.stdout.emit("data", Buffer.from(codexFrame({ type: "item.completed", item: { id: `n${n}`, type: "agent_message", text: "more" } })));
    const next = await iterator.next();
    if (next.value.kind !== "model_request") continue;
    record = next.value;
    assert.equal((await iterator.next()).value.kind, "message", "the event it came with follows");
  }
  assert.deepEqual(record, {
    kind: "model_request", basis: "step", outputTokens: 12, generationMs: 1500, endedAtMs: t0 + 1500,
  });
  assert.equal(child.exitCode, null, "child not closed yet");
  child.stdout.emit("data", Buffer.from(codexFrame({
    type: "turn.completed", usage: { input_tokens: 10, output_tokens: 12 },
  })));
  child.emit("close", 0);
  const rest = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) rest.push(next.value);
  assert.deepEqual(rest.map((e) => e.kind), ["metrics", "done"]);
  assert.equal(rest[1].reason, "completed");
});

test("codex backend: resume reads only appended bytes (pre-spawn size offset)", async (t) => {
  const home = makeHome(t);
  const workDir = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const t0 = CREATED_AT + 1000;
  const oldText = [
    taskStarted(CREATED_AT - 50_000, 1),
    tokenUsage(CREATED_AT - 49_000, 2, 50, threadId),
    taskComplete(CREATED_AT - 48_000, 3),
  ].join("\n") + "\n";
  const { file } = writeSession(home, threadId, CREATED_AT, oldText);
  const child = makeFakeChild();
  const backend = new CodexBackend({ spawnFn: () => child, sessionUsageClock: () => 0 });
  const handle = await backend.spawn(codexAgent(workDir, home), {
    prompt: "continue",
    sessionReuse: { mode: "run_lineage", turn: "resume", opaqueUuid: "00000000-0000-4000-8000-000000000000", priorRunId: "run_prior" },
    priorProviderSessionId: threadId,
  });
  appendFileSync(file, [
    taskStarted(t0, 4),
    tokenUsage(t0 + 3000, 5, 8, threadId),
    taskComplete(t0 + 3500, 6),
  ].join("\n") + "\n");
  const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();
  child.stdout.emit("data", Buffer.from(
    codexFrame({ type: "thread.started", thread_id: threadId })
    + codexFrame({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "resumed" } }),
  ));
  child.emit("close", 0);
  const events = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
  assert.deepEqual(events.find((e) => e.kind === "model_request"), {
    kind: "model_request", basis: "step", outputTokens: 8, generationMs: 3000, endedAtMs: t0 + 3000,
  });
  assert.equal(events.filter((e) => e.kind === "model_request").length, 1, "old turn bytes are not re-read");
});

test("codex backend: a resumed thread whose old file was not found before the spawn gives no records", async (t) => {
  const home = makeHome(t);
  const workDir = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  const child = makeFakeChild();
  const backend = new CodexBackend({ spawnFn: () => child, sessionUsageClock: () => 0 });
  const handle = await backend.spawn(codexAgent(workDir, home), {
    prompt: "continue",
    sessionReuse: { mode: "run_lineage", turn: "resume", opaqueUuid: "00000000-0000-4000-8000-000000000000", priorRunId: "run_prior" },
    priorProviderSessionId: threadId,
  });
  // The file appears only now: which turns in it are this run's cannot be told.
  writeSession(home, threadId, CREATED_AT, [
    taskStarted(CREATED_AT - 50_000, 1), tokenUsage(CREATED_AT - 49_000, 2, 50, threadId), taskComplete(CREATED_AT - 48_000, 3),
  ].join("\n") + "\n");
  child.stdout.emit("data", Buffer.from(codexFrame({ type: "thread.started", thread_id: threadId })
    + codexFrame({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "resumed" } })));
  child.emit("close", 0);
  const kinds = [];
  for await (const event of handle.events(new AbortController().signal)) kinds.push(event.kind);
  assert.ok(kinds.includes("message") && kinds.includes("done"));
  assert.equal(kinds.includes("model_request"), false);
});

test("codex backend: failed turn reads once and does not wait for task_complete", async (t) => {
  const home = makeHome(t);
  const workDir = makeHome(t);
  const threadId = uuidV7For(CREATED_AT);
  writeSession(home, threadId, CREATED_AT, `${taskStarted(CREATED_AT + 1000, 1)}\n`);
  const child = makeFakeChild();
  const backend = new CodexBackend({ spawnFn: () => child, sessionUsageClock: () => 0 });
  const handle = await backend.spawn(codexAgent(workDir, home), { prompt: "fail" });
  const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();
  const startedAt = Date.now();
  child.stdout.emit("data", Buffer.from(
    codexFrame({ type: "thread.started", thread_id: threadId })
    + codexFrame({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "working" } }),
  ));
  child.emit("close", 1);
  const events = [];
  for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1000, `failed turn did not wait for the 2s complete window (took ${elapsed}ms)`);
  assert.equal(events.find((e) => e.kind === "done")?.reason, "failed");
  assert.equal(events.some((e) => e.kind === "model_request"), false);
});

test("codex backend: a read that hangs holds up no event, no failure and only a bounded end", async () => {
  const run = async (exitCode, lastFrame) => {
    const child = makeFakeChild();
    const backend = new CodexBackend({
      spawnFn: () => child,
      sessionUsage: { size: () => 0, createReader: () => ({ poll: () => new Promise(() => {}) }) },
    });
    const handle = await backend.spawn(codexAgent(tmpdir(), tmpdir()), { prompt: "x" });
    const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();
    child.stdout.emit("data", Buffer.from(codexFrame({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "hi" } })));
    const times = [];
    let at = performance.now();
    const kinds = [];
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      times.push(performance.now() - at);
      kinds.push(next.value.kind);
      if (next.value.kind === "message") {
        if (lastFrame) child.stdout.emit("data", Buffer.from(codexFrame(lastFrame)));
        child.emit("close", exitCode);
      }
      at = performance.now();
    }
    return { kinds, times };
  };
  const failed = await run(1, null);
  assert.deepEqual(failed.kinds, ["message", "done"]);
  assert.ok(failed.times[0] < 150 && failed.times[1] < 1000, `failure is prompt: ${failed.times}`);
  const completed = await run(0, { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } });
  assert.deepEqual(completed.kinds, ["message", "metrics", "done"]);
  assert.ok(completed.times[2] < 4000, `the end is bounded: ${completed.times}`);
});

test("codex backend: an abort ends the wait at once, and nothing is read after the end", async () => {
  const child = makeFakeChild();
  let polls = 0;
  let release;
  const backend = new CodexBackend({
    spawnFn: () => child,
    sessionUsage: { size: () => 0, createReader: () => ({ poll: () => { polls += 1; return new Promise((resolve) => { release = resolve; }); } }) },
  });
  const handle = await backend.spawn(codexAgent(tmpdir(), tmpdir()), { prompt: "x" });
  const controller = new AbortController();
  const iterator = handle.events(controller.signal)[Symbol.asyncIterator]();
  child.stdout.emit("data", Buffer.from(codexFrame({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } })));
  child.emit("close", 0);
  assert.equal((await iterator.next()).value.kind, "metrics");
  const end = iterator.next();
  await new Promise((resolve) => setTimeout(resolve, 25));
  const at = performance.now();
  controller.abort();
  assert.equal((await end).value.kind, "done");
  assert.ok(performance.now() - at < 500, "the abort does not wait out the 2 s");
  release({ records: [], found: true, hasMore: false });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(polls, 1, "a read that returns late starts no other");
});

test("codex backend: missing session folder (or unreadable reader) leaves the event stream unchanged", async () => {
  const workDir = mkdtempSync(join(tmpdir(), "wao-codex-no-home-"));
  const emptyHome = mkdtempSync(join(tmpdir(), "wao-codex-empty-"));
  try {
    const frames = codexFrame({ type: "thread.started", thread_id: uuidV7For(CREATED_AT) })
      + codexFrame({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "hi" } })
      + codexFrame({ type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } });
    const run = async (backend) => {
      const child = makeFakeChild();
      backend._spawnFn = () => child;
      const handle = await backend.spawn(codexAgent(workDir, emptyHome), { prompt: "hi" });
      const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();
      child.stdout.emit("data", Buffer.from(frames));
      child.emit("close", 0);
      const events = [];
      for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value);
      return events;
    };
    const startedAt = Date.now();
    const real = await run(new CodexBackend({ sessionUsageClock: () => 0 }));
    assert.ok(Date.now() - startedAt < 1000, "missing folder does not wait 2s");
    const reference = await run(new CodexBackend({ sessionUsage: NO_SESSION_USAGE }));
    assert.deepEqual(real, reference, "event stream is byte-identical to no session usage feature");
    assert.deepEqual(real.map((e) => e.kind), ["message", "metrics", "done"]);

    const locked = await run(new CodexBackend({
      sessionUsage: {
        size: () => 0,
        createReader: () => ({ poll: async () => { throw Object.assign(new Error("locked"), { code: "EBUSY" }); } }),
      },
    }));
    assert.deepEqual(locked, reference, "reader failures never affect the run");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(emptyHome, { recursive: true, force: true });
  }
});
