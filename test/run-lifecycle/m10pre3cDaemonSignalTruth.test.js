// test/m10pre3cDaemonSignalTruth.test.js
//
// M10-pre3C: abort signal truth（daemon 用例已随 daemon 退役删除）。
//
// These tests RED on 2eae950 for the correct reasons:
//   - an external AbortSignal can be misrecorded as timed_out instead of
//     aborted;
//   - runWait service does not enforce its waitMs range itself.
//
// All process-side assertions use short, deterministic waits (no long real
// wait). No real model calls.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { readTranscript } from "../../src/transcript.js";

function makeRunDir() {
  return mkdtempSync(join(tmpdir(), "wao-pre3c-"));
}

// ============================================================
// RED 5: external signal → aborted, not timed_out
// ============================================================

// Direct RunManager: an external AbortSignal must not become timed_out.
test("PRE3C-05: external options.signal → exactly one aborted, zero timed_out", async () => {
  const dir = makeRunDir();
  try {
    const config = { registry: "config/agents.json", runDir: dir, pollInterval: 5, timeout: 1000, retries: 0 };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "fake", cwd: dir }; },
      listAgents() { return []; },
    });
    let aborted = false;
    const backendFor = () => ({
      async spawn() {
        return {
          backend: "fake", backendSessionId: "ses_ext",
          abort: async () => { aborted = true; },
          // runManager calls events(signal, opts) positionally.
          events: async function* (signal) {
            // Hang until external signal aborts.
            while (!signal?.aborted && !aborted) await new Promise((r) => setTimeout(r, 5));
          },
        };
      },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor });
    const run = await manager.start("a1", { prompt: "x" });
    // No waitTimeout → disabled deadline. External signal aborts.
    const ext = new AbortController();
    const waitP = run.waitForCompletion({ signal: ext.signal });
    await new Promise((r) => setTimeout(r, 30));
    ext.abort();
    const result = await waitP;

    assert.equal(run.state, "aborted", "external signal must terminal as aborted");
    assert.equal(result.aborted, true);

    const events = await readTranscript(run.transcript.filePath);
    const timedOut = events.filter((e) => e.type === "run.timed_out");
    assert.equal(timedOut.length, 0, "external signal must NOT produce run.timed_out");
    // 终态唯一性（GATE-F2-01 的恢复钉——外部停止路径在真实 RunManager 上同样
    // 钉死三条）：绑定 runId 的 aborted 终态 state_change 恰一条、run.aborted
    // fact 恰一条、零 run.timed_out。
    const abortedChanges = events.filter((e) => e.type === "run.state_change" && e.runId === run.runId && e.to === "aborted");
    assert.equal(abortedChanges.length, 1, "exactly one aborted terminal state_change");
    const abortedFacts = events.filter((e) => e.type === "run.aborted" && e.runId === run.runId);
    assert.equal(abortedFacts.length, 1, "exactly one run.aborted fact");
    const boundTerminals = events.filter((e) => e.type === "run.state_change" && e.runId === run.runId
      && ["completed", "failed", "aborted", "timed_out"].includes(e.to));
    assert.equal(boundTerminals.length, 1, "no fabricated second terminal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A real deadline timer still → exactly one timed_out (regression guard).
test("PRE3C-08: real deadline timer → exactly one timed_out", async () => {
  const dir = makeRunDir();
  try {
    const config = { registry: "config/agents.json", runDir: dir, pollInterval: 5, timeout: 1000, retries: 0 };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "fake", cwd: dir }; },
      listAgents() { return []; },
    });
    const backendFor = () => ({
      async spawn() {
        return {
          backend: "fake", backendSessionId: "ses_to",
          abort: async () => {},
          events: async function* (signal) {
            while (!signal?.aborted) await new Promise((r) => setTimeout(r, 5));
          },
        };
      },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor });
    const run = await manager.start("a2", { prompt: "x" });
    // ADR-0030 迁移：到期=通知不杀——观察事实后行使 Lead 决定（abort）。
    const waitP = run.waitForCompletion({ waitTimeout: 60, pollInterval: 5 });
    const factP = new Promise((res) => {
      const iv = setInterval(async () => {
        try {
          const ev = await readTranscript(run.transcript.filePath);
          if (ev.some((e) => e.type === "run.observation_deadline_reached")) { clearInterval(iv); res(); }
        } catch {}
      }, 5);
    });
    await factP;
    await run.abort("user");
    await waitP;
    assert.equal(run.state, "aborted", "ADR-0030：到期不再 timed_out");
    const events = await readTranscript(run.transcript.filePath);
    const timedOut = events.filter((e) => e.type === "run.timed_out");
    assert.equal(timedOut.length, 0, "ADR-0030：定时器不产生 run.timed_out");
    assert.equal(events.filter((e) => e.type === "run.observation_deadline_reached").length, 1, "到期事实恰好一条");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================
// RED 8: runWait service bounds 30000..600000（决定 0095：下限 180000→30000）
// ============================================================

test("PRE3C-09: runWait rejects waitMs below 30000", async () => {
  const dir = makeRunDir();
  const runDir = makeRunDir();
  try {
    const { runWait } = await import("../../src/application/runWait.js");
    await assert.rejects(
      () => runWait({ runId: "r", runDir, waitMs: 29999, sleepFn: () => Promise.resolve(), nowFn: () => Date.now() }),
      /waitMs|30000/i,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(runDir, { recursive: true, force: true }); }
});

test("PRE3C-09b: runWait rejects waitMs above 600000", async () => {
  const dir = makeRunDir();
  const runDir = makeRunDir();
  try {
    const { runWait } = await import("../../src/application/runWait.js");
    await assert.rejects(
      () => runWait({ runId: "r", runDir, waitMs: 600001, sleepFn: () => Promise.resolve(), nowFn: () => Date.now() }),
      /waitMs|600000/i,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(runDir, { recursive: true, force: true }); }
});

test("PRE3C-09c: runWait accepts both boundary values (RUN_WAIT_MIN_MS and RUN_WAIT_MAX_MS) and runs the wait", async () => {
  const runDir = makeRunDir();
  try {
    const { runWait, RUN_WAIT_MIN_MS, RUN_WAIT_MAX_MS } = await import("../../src/application/runWait.js");
    assert.equal(RUN_WAIT_MIN_MS, 30000, "decision 0095");
    assert.equal(RUN_WAIT_MAX_MS, 600000);
    const runId = "run_bounds";
    writeFileSync(join(runDir, `${runId}.jsonl`), [
      { type: "run.started", runId, agentId: "a", ts: "2026-10-30T00:00:00.000Z" },
      { type: "run.state_change", runId, agentId: "a", from: "running", to: "completed", reason: "done", ts: "2026-10-30T00:00:01.000Z" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    for (const waitMs of [RUN_WAIT_MIN_MS, RUN_WAIT_MAX_MS]) {
      let t = 0;
      const r = await runWait({ runId, runDir, waitMs, sleepFn: async (ms) => { t += ms; }, nowFn: () => t });
      assert.equal(r.terminal, true, `boundary ${waitMs}: the wait runs and observes the terminal state`);
    }
  } finally { rmSync(runDir, { recursive: true, force: true }); }
});
