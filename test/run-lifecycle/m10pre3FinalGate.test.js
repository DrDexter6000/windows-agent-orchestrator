// test/m10pre3FinalGate.test.js
//
// M10-pre3 final publication gate (micro)（daemon 用例已随 daemon 退役删除，
// 保留 runWait 边界的真实调用门）。
//
// These tests RED on 75d486f for literal evidence the prior report overclaimed:
//   F3: PRE3C-09c "accepts boundaries" only greps source; never calls runWait.
//
// No real model calls.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { JsonlTranscript } from "../../src/transcript.js";

function makeRunDir() {
  return mkdtempSync(join(tmpdir(), "wao-gate-"));
}
function makeGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  writeFileSync(join(dir, "R.md"), "x\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: dir });
}

// ============================================================
// F3: real runWait boundary calls at 30000 and 600000
// ============================================================

async function seedRunning(runDir, runId, wsDir) {
  const tp = resolveTranscriptPath(runDir, runId);
  const t = new JsonlTranscript(tp, { runId, agentId: "coder_low" });
  await t.append("run.started", { backend: "claude-code" });
  await t.append("run.background_submitted", { background: true, cwd: wsDir });
  await t.append("session.created", { backend: "process", backendSessionId: "p1" });
  await t.transitionState(null, "pending", "created");
  await t.transitionState("pending", "running", "first_event");
  return tp;
}

test("GATE-F3-01: runWait accepts waitMs=30000 (lower bound, decision 0095) — real call, structured result", async () => {
  const wsDir = makeRunDir();
  const runDir = makeRunDir();
  try {
    makeGitRepo(wsDir);
    await seedRunning(runDir, "run_lb", wsDir);
    const { runWait, RUN_WAIT_MIN_MS } = await import("../../src/application/runWait.js");
    // Fake clock that immediately exhausts the window so the call returns at
    // the boundary without real waiting. Each now() call advances past waitMs.
    const result = await runWait({
      runId: "run_lb", runDir, waitMs: RUN_WAIT_MIN_MS,
      sleepFn: () => Promise.resolve(),
      nowFn: (() => { let t = 1_000_000; return () => (t += 200_000); })(),
    });
    assert.equal(typeof result.liveness, "string");
    assert.equal(result.terminal, false);
    assert.equal(result.runId, "run_lb");
    assert.ok(["progress", "process_only", "silent"].includes(result.liveness),
      `lower-bound call must return a valid liveness; got ${result.liveness}`);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("GATE-F3-02: runWait accepts waitMs=600000 (upper bound) — real call, structured result", async () => {
  const wsDir = makeRunDir();
  const runDir = makeRunDir();
  try {
    makeGitRepo(wsDir);
    await seedRunning(runDir, "run_ub", wsDir);
    const { runWait } = await import("../../src/application/runWait.js");
    const result = await runWait({
      runId: "run_ub", runDir, waitMs: 600000,
      sleepFn: () => Promise.resolve(),
      nowFn: (() => { let t = 1_000_000; return () => (t += 700_000); })(),
    });
    assert.equal(typeof result.liveness, "string");
    assert.equal(result.terminal, false);
    assert.equal(result.runId, "run_ub");
    assert.ok(["progress", "process_only", "silent"].includes(result.liveness),
      `upper-bound call must return a valid liveness; got ${result.liveness}`);
  } finally {
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
});
