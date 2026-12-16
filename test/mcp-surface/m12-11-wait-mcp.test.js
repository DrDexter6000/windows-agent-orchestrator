// test/m12-11-wait-mcp.test.js
//
// M12-11 split — REAL MCP + CROSS-FIELD slice (manifest category: mcp).
//
// This file was split out of test/m12-11-wait-semantics.test.js at its existing
// section boundaries so the canonical wave's per-file process lifetime stays
// inside the SDK request budget under cross-file load. Every assertion is
// preserved verbatim; no test was added, removed, or relaxed.
//
// This slice carries:
//   M-*   real MCP behavior for run_await_result: output shape,
//         strict parsed boundary, and the descriptions' transport-recovery
//         contract.
//   X-*   cross-field invariants + cross-run contamination + backward compat
//         (X1-X4); the architecture-only X5 lives in m12-11-wait-projection.
//
// Spins up the MCP server over an in-memory transport on isolated git fixtures.
// Runs in the dedicated serial mcp wave (mcp category, concurrency 1).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { createWaoMcpServer } from "../../src/mcp/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { rmrfRetry } from "../_rmrfHelper.mjs";

// ===== Helpers =====

function cleanupDir(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

function makeGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  writeFileSync(join(dir, "R.md"), "x\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: dir });
}

function jl(obj) { return JSON.stringify(obj) + "\n"; }

function clockSleep(start = 1000000) {
  let t = start;
  return { now: () => t, sleep: (ms) => { t += ms; }, get: () => t, set: (v) => { t = v; } };
}

// Build a transcript on disk. terminal: false | "completed" | "failed" | "aborted" | "timed_out".
// waitPolicy may be {ms, source} to append a run.wait_policy fact.
function seedTranscript(runDir, runId, {
  agentId = "coder_low", messages = [], terminal = false, workspaceCwd, waitPolicy,
} = {}) {
  mkdirSync(runDir, { recursive: true });
  const a = agentId;
  const lines = [
    jl({ type: "run.submitted", agentId: a, ts: "2026-08-03T00:00:00.000Z", runId }),
    jl({ type: "session.created", backend: "process", backendSessionId: "proc_m1211", runId, agentId: a }),
    jl({ type: "run.started", backend: "claude-code", ts: "2026-08-03T00:00:01.000Z", runId, agentId: a }),
    jl({ type: "run.background_submitted", background: true, cwd: workspaceCwd, runId, agentId: a }),
    jl({ type: "run.state_change", to: "pending", reason: "created", ts: "2026-08-03T00:00:02.000Z", runId, agentId: a }),
    jl({ type: "run.state_change", to: "running", reason: "first_event", ts: "2026-08-03T00:00:03.000Z", runId, agentId: a }),
  ];
  if (waitPolicy) {
    lines.push(jl({ type: "run.wait_policy", waitTimeoutMs: waitPolicy.ms, source: waitPolicy.source, runId, agentId: a }));
  }
  for (const [i, text] of messages.entries()) {
    lines.push(jl({
      type: "run.event", kind: "message", role: "assistant",
      parts: [{ type: "text", text }], ts: `2026-08-03T00:00:${10 + i}.000Z`, runId, agentId: a,
    }));
  }
  if (terminal === "completed" || terminal === true) {
    lines.push(jl({ type: "run.completed", ts: "2026-08-03T00:10:00.000Z", runId, agentId: a }));
    lines.push(jl({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-08-03T00:10:01.000Z", runId, agentId: a }));
  } else if (terminal === "failed") {
    lines.push(jl({ type: "run.error", phase: "wait", error: "backend reported failure", ts: "2026-08-03T00:10:00.000Z", runId, agentId: a }));
    lines.push(jl({ type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-08-03T00:10:01.000Z", runId, agentId: a }));
  } else if (terminal === "aborted") {
    lines.push(jl({ type: "run.stop_requested", reason: "user", ts: "2026-08-03T00:10:00.000Z", runId, agentId: a }));
    lines.push(jl({ type: "run.aborted", ts: "2026-08-03T00:10:00.500Z", runId, agentId: a }));
    lines.push(jl({ type: "run.state_change", to: "aborted", reason: "user", ts: "2026-08-03T00:10:01.000Z", runId, agentId: a }));
  } else if (terminal === "timed_out") {
    lines.push(jl({ type: "run.timed_out", ts: "2026-08-03T00:10:00.000Z", runId, agentId: a }));
    lines.push(jl({ type: "run.state_change", to: "timed_out", reason: "timeout", ts: "2026-08-03T00:10:01.000Z", runId, agentId: a }));
  }
  writeFileSync(join(runDir, `${runId}.jsonl`), lines.join(""), "utf8");
}

async function buildClient(server) {
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  await server.connect(s1);
  const client = new Client({ name: "test", version: "0" }, { version: "0" });
  await client.connect(c1);
  return client;
}

// =====================================================================
// Section M — real MCP behavior for run_await_result (批 119：MCP run_wait 工具已真删除，
// 原 M1-M3/M6 的 MCP 工具面测试随工具退役；X1/X3 的 runWait 服务测试保留——CLI 面)。
// =====================================================================

test("M4: run_await_result output schema strict + observation/termination closed sets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-m4-"));
  try {
    makeGitRepo(dir);
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir: dir, workspaceRoot: dir });
    const client = await buildClient(server);
    try {
      const tools = await client.listTools();
      const t = tools.tools.find((x) => x.name === "run_await_result");
      const props = t.outputSchema.properties ?? {};
      assert.equal(t.outputSchema.additionalProperties, false, "strict output");
      assert.ok(props.observation && props.termination, "run_await_result exposes observation + termination");
      assert.deepEqual([...(props.observation.properties.outcome.enum ?? [])].sort(),
        ["attention", "point_in_time", "read_failure", "terminal", "window_expired"]);
    } finally { await client.close(); await server.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M5: run_await_result terminal via real transport → observation terminal + termination completion", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-m5-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1211-m5-rd-"));
  try {
    makeGitRepo(dir);
    seedTranscript(runDir, "run_m5", { workspaceCwd: dir, messages: ["FINAL"], terminal: "completed" });
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir, workspaceRoot: dir });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "run_await_result", arguments: { runId: "run_m5", waitMs: 0 } });
      assert.equal(res.isError, undefined);
      const p = res.structuredContent;
      assert.equal(p.observation.outcome, "terminal");
      assert.equal(p.termination.state, "completed");
      assert.equal(p.termination.source, "completion");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});

test("M7: run_await_result description carries Host-neutral transport-recovery contract", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-m7-"));
  try {
    makeGitRepo(dir);
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir: dir, workspaceRoot: dir });
    const client = await buildClient(server);
    try {
      const tools = await client.listTools();
      const t = tools.tools.find((x) => x.name === "run_await_result");
      assert.ok(/observation unknown|unknown observation|no.*mutation|no control-plane/i.test(t.description),
        "description must say a missing result means observation unknown / no mutation");
      assert.ok(/run_await_result|run_status/.test(t.description), "must name a re-read tool");
      assert.ok(!/worker (is )?(alive|dead|stopped)/i.test(t.description), "must not claim worker alive/dead");
    } finally { await client.close(); await server.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// =====================================================================
// Section X — cross-field invariants + backward compatibility (X1-X4).
// (X5, the architecture-only projector source check, lives in
// m12-11-wait-projection.test.js — it is pure and carries no MCP I/O.)
// =====================================================================

test("X1: terminal ⇒ outcome=terminal AND liveness=terminal AND termination non-null (run_wait + run_await_result)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-x1-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1211-x1-rd-"));
  try {
    makeGitRepo(dir);
    seedTranscript(runDir, "run_x1", { workspaceCwd: dir, messages: ["done"], terminal: "completed" });
    const { runWait, runAwaitResult: runAwait } = {
      ...(await import("../../src/application/runWait.js")),
      ...(await import("../../src/application/runAwaitResult.js")),
    };
    for (const out of [
      await runWait({ runId: "run_x1", runDir, waitMs: 180000, sleepFn: () => Promise.resolve(), nowFn: () => 1 }),
      await runAwait({ runId: "run_x1", runDir, waitMs: 0 }),
    ]) {
      assert.equal(out.terminal, true);
      assert.equal(out.liveness, "terminal");
      assert.equal(out.observation.outcome, "terminal");
      assert.ok(out.termination, "termination non-null when terminal");
    }
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});

test("X2: read_failure ⇒ outcome=read_failure AND liveness=unknown AND termination null (run_await_result)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-x2-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1211-x2-rd-"));
  try {
    makeGitRepo(dir);
    seedTranscript(runDir, "run_x2", { workspaceCwd: dir, messages: [], terminal: false });
    const { runAwaitResult } = await import("../../src/application/runAwaitResult.js");
    const out = await runAwaitResult({
      runId: "run_x2", runDir, waitMs: 0,
      readTranscriptFn: async () => { throw new Error("gone"); },
    });
    assert.equal(out.observationOutcome, "read_failure");
    assert.equal(out.observation.outcome, "read_failure");
    assert.equal(out.liveness, "unknown");
    assert.equal(out.ownerHeartbeat, "unknown");
    assert.equal(out.termination, null);
    assert.ok(["transcript_parse_failed", "legacy_event_shape", "snapshot_unavailable"].includes(out.readFailureReason),
      "existing readFailureReason closed set preserved");
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});

test("X3: backward compat — run_wait old fields still present and typed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-x3-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1211-x3-rd-"));
  try {
    makeGitRepo(dir);
    seedTranscript(runDir, "run_x3", { workspaceCwd: dir, messages: [], terminal: false });
    const clk = clockSleep();
    const { runWait } = await import("../../src/application/runWait.js");
    const out = await runWait({
      runId: "run_x3", runDir, waitMs: 180000,
      nowFn: clk.now, pollIntervalMs: 2000, sleepFn: async (ms) => { clk.sleep(ms); },
    });
    for (const k of ["runId", "agentId", "state", "terminal", "cursor", "returnedEarly",
      "liveness", "activityEventCount", "lastActivityKind", "ownerHeartbeat"]) {
      assert.ok(k in out, `old field ${k} still present`);
    }
    assert.equal(typeof out.cursor, "number");
    assert.equal(typeof out.activityEventCount, "number");
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});

// =====================================================================
// 第 310 批：run_await_result 成功回执末尾附一次"等 Lead 收口"（注入候选 + 进程内
// 一次性状态；content[0] / structuredContent / 工具面都不动）。
// =====================================================================

test("第 310 批：run_await_result 成功回执末尾附一次提醒；content[0] / structuredContent 不变；错误回执不变", async () => {
  const { createLeadReminder } = await import("../../src/application/leadReminder.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-310-await-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-310-await-rd-"));
  try {
    makeGitRepo(dir);
    seedTranscript(runDir, "run_310_await", { workspaceCwd: dir, messages: ["FINAL"], terminal: "completed" });
    const candidate = {
      id: "delivery:run_old",
      runId: "run_old",
      kind: "verification_pending",
      since: new Date(Date.now() - 4 * 3_600_000).toISOString(),
    };
    const reminder = createLeadReminder({
      listFn: async () => ({ attention: [candidate] }),
      workerContextFn: () => null,
    });
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir, workspaceRoot: dir, leadReminder: reminder });
    const client = await buildClient(server);
    try {
      const args = { runId: "run_310_await", waitMs: 0 };
      const cold = await client.callTool({ name: "run_await_result", arguments: args });
      assert.equal(cold.isError, undefined, `等待成功：${cold.content?.[0]?.text ?? ""}`);
      assert.equal(cold.content.length, 1, "冷缓存：这一次不带提醒（回执绝不等刷新）");
      await new Promise((resolve) => setImmediate(resolve));
      const res = await client.callTool({ name: "run_await_result", arguments: args });
      assert.equal(res.isError, undefined);
      assert.equal(res.content.length, 2, "成功回执末尾多一个 text 项");
      assert.deepEqual(res.content[0], cold.content[0], "第一项（JSON）不变");
      assert.deepEqual(res.structuredContent, JSON.parse(res.content[0].text), "structuredContent 不变");
      assert.match(res.content[1].text, /run_old 验证长期没结果/);
      assert.ok(Buffer.byteLength(res.content[1].text, "utf8") <= 600);

      const again = await client.callTool({ name: "run_await_result", arguments: args });
      assert.equal(again.content.length, 1, "同一件事只提一次");

      const refused = await client.callTool({ name: "run_await_result", arguments: { runId: "not a run id", waitMs: 0 } });
      assert.equal(refused.isError, true, "非法 runId：固定错误");
      assert.equal(refused.content.length, 1, "错误回执不变");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});

test("第 310 批：run_await_result 读失败（read_failure）不附提醒、也不消耗提醒", async () => {
  const { createLeadReminder } = await import("../../src/application/leadReminder.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-310-await-readfail-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-310-await-readfail-rd-"));
  try {
    makeGitRepo(dir);
    const candidate = {
      id: "delivery:run_old",
      runId: "run_old",
      kind: "verification_pending",
      since: new Date(Date.now() - 4 * 3_600_000).toISOString(),
    };
    const reminder = createLeadReminder({
      listFn: async () => ({ attention: [candidate], complete: true }),
      workerContextFn: () => null,
    });
    // 先把缓存烘热（不 markShown：这一行还没真附到任何回执上）。
    const warmRoot = realpathSync(dir);
    assert.equal(reminder.take(warmRoot), null, "冷缓存");
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(reminder.take(warmRoot), "前提：缓存已就绪、行还没记账");
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir, workspaceRoot: dir, leadReminder: reminder });
    const client = await buildClient(server);
    try {
      // 转录不存在 → 服务如实返回 read_failure（语义失败，不是干净观测）。
      const readFailed = await client.callTool({ name: "run_await_result", arguments: { runId: "run_missing_transcript", waitMs: 0 } });
      assert.equal(readFailed.isError, undefined, readFailed.content?.[0]?.text ?? "");
      const parsed = JSON.parse(readFailed.content[0].text);
      assert.equal(parsed.observationOutcome, "read_failure");
      assert.equal(readFailed.content.length, 1, "读失败不附提醒");

      // 没有消耗提醒：下一次干净观测（observed）仍会附同一行。
      seedTranscript(runDir, "run_310_after_read_failure", { workspaceCwd: dir, messages: ["FINAL"], terminal: "completed" });
      const observed = await client.callTool({ name: "run_await_result", arguments: { runId: "run_310_after_read_failure", waitMs: 0 } });
      assert.equal(observed.isError, undefined, observed.content?.[0]?.text ?? "");
      assert.equal(observed.content.length, 2, "干净观测才附提醒");
      assert.match(observed.content[1].text, /run_old 验证长期没结果/);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});

test("X4: backward compat — run_await_result old fields still present and typed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1211-x4-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1211-x4-rd-"));
  try {
    makeGitRepo(dir);
    seedTranscript(runDir, "run_x4", { workspaceCwd: dir, messages: [], terminal: false });
    const { runAwaitResult } = await import("../../src/application/runAwaitResult.js");
    const out = await runAwaitResult({ runId: "run_x4", runDir, waitMs: 0 });
    for (const k of ["runId", "agentId", "state", "terminal", "cursor", "returnedEarly",
      "waitedMs", "observationOutcome", "readFailureReason", "liveness", "activityEventCount",
      "lastActivityKind", "ownerHeartbeat", "result", "outcome"]) {
      assert.ok(k in out, `old field ${k} still present`);
    }
  } finally { cleanupDir(dir); rmrfRetry(runDir); }
});
