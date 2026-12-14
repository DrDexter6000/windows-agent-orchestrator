// test/runsDelivery.test.js
//
// TD-103 Phase 3C-2: Lead acceptance record — runs delivery <runId>
//
// Tests the transcript-backed Lead acceptance command with atomic
// first-decision-wins behavior.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { execSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { JsonlTranscript, readTranscript, findState } from "../../src/transcript.js";
import { identifyProjectFromCwd, productionProjectIo, deriveProjectBucketSlug, PROJECT_IDENTITY_RULES_VERSION } from "../../src/projectIdentity.js";

// ===== Helpers =====

/** Create a temp dir with a transcript that has a completed delivery lifecycle. */
function makeDeliveryTranscript(prefix = "wao-3c2-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const runId = "run_3c2_test";
  const transcript = new JsonlTranscript(join(dir, `${runId}.jsonl`), {
    runId,
    agentId: "test",
  });
  return { dir, runId, transcript };
}

/** Write a full delivery lifecycle to a transcript: started → created → verified. */
async function writeFullDeliveryLifecycle(transcript, overrides = {}) {
  const deliveryRef = {
    schemaVersion: 1,
    kind: "git_commit",
    runId: transcript.context.runId,
    baseCommit: "b".repeat(40),
    deliveryCommit: "d".repeat(40),
    branch: `wao/${transcript.context.runId}`,
    worktreePath: "/fake/wt",
    changedFiles: ["src/a.js"],
    verification: {
      status: overrides.verificationStatus ?? "passed",
      commands: ["echo ok"],
      verifiedCommit: "d".repeat(40),
      results: [],
      ...(overrides.verificationFailureCode ? { failureCode: overrides.verificationFailureCode } : {}),
    },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
    ...overrides.ref,
  };

  await transcript.append("run.started", {
    // 第 299 批：裁决回执的提醒要从运行自己的转录取项目根；夹具可带上 cwd。
    ...(overrides.cwd === undefined ? {} : { cwd: overrides.cwd }),
    delivery: {
      mode: "git_commit_v1",
      baseCommit: "b".repeat(40),
      allowedPaths: ["src"],
      verificationCommands: ["echo ok"],
    },
    worktreePath: "/fake/wt",
    worktreeBranch: `wao/${transcript.context.runId}`,
  });
  await transcript.append("run.delivery_created", { delivery: deliveryRef });
  const verificationStatus = overrides.verificationStatus ?? "passed";
  const eventType = verificationStatus === "passed"
    ? "run.delivery_verification_passed"
    : verificationStatus === "failed"
      ? "run.delivery_verification_failed"
      : "run.delivery_verification_unavailable";
  await transcript.append(eventType, { delivery: deliveryRef });
  await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
  return deliveryRef;
}

async function cleanupDir(dir) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { if (attempt === 4) return; await new Promise((r) => setTimeout(r, 50 * (attempt + 1))); }
  }
}

/** Capture console.log output. */
async function captureLog(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => { lines.push(a.map(String).join(" ")); };
  try { await fn(); }
  finally { console.log = orig; }
  return lines.join("\n");
}

// ===== 3C-2 Tests =====

/**
 * 3C2-01: query reconstructs pending delivery after verification passed.
 */
test("3C2-Q01: query reconstructs pending delivery after verification passed", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-q01-");
  try {
    await writeFullDeliveryLifecycle(transcript);

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.runId, runId);
    assert.equal(parsed.terminalState, "completed");
    assert.ok(parsed.deliveryRef, "must have latest DeliveryRef");
    assert.equal(parsed.deliveryRef.deliveryCommit, "d".repeat(40));
    assert.equal(parsed.verification.status, "passed");
    assert.equal(parsed.acceptance.status, "pending");

    const text = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--run-dir", dir], {});
    });
    assert.match(text, /Delivery: d{40}/);
    assert.match(text, /Verification: passed/);
    assert.match(text, /Acceptance: pending/);
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-02: accept creates one accepted event and changes only acceptance in the returned DeliveryRef.
 */
test("3C2-A02: accept creates one accepted event, only acceptance changes", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a02-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "LGTM — tests pass and code is clean", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decisionAccepted, true);
    assert.equal(parsed.delivery.acceptance.status, "accepted");
    assert.equal(parsed.delivery.acceptance.reviewerType, "lead_agent");
    assert.equal(parsed.delivery.verification.status, "passed", "verification unchanged");
    assert.equal(parsed.delivery.deliveryCommit, "d".repeat(40), "deliveryCommit unchanged");

    const events = await readTranscript(transcript.filePath);
    const acceptedEvents = events.filter((e) => e.type === "run.delivery_accepted");
    assert.equal(acceptedEvents.length, 1, "exactly one accepted event");
    assert.equal(acceptedEvents[0].delivery.acceptance.status, "accepted");
    assert.ok(acceptedEvents[0].reason.includes("LGTM"), "reason preserved");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-03: reject creates one rejected event.
 */
test("3C2-A03: reject creates one rejected event", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a03-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "Missing edge case for empty input", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--reject", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decisionAccepted, true);
    assert.equal(parsed.delivery.acceptance.status, "rejected");

    const events = await readTranscript(transcript.filePath);
    const rejectedEvents = events.filter((e) => e.type === "run.delivery_rejected");
    assert.equal(rejectedEvents.length, 1, "exactly one rejected event");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-04: accept is refused when verification is failed. A delivery dispatched
 * with verificationUnavailableReason (declared unverifiable, 决定 0101) is
 * acceptable — see 3C2-A04b below.
 */
test("3C2-A04: accept refused when verification failed — 报错后带验证失败采纳协议提示行", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a04-");
  try {
    await writeFullDeliveryLifecycle(transcript, {
      verificationStatus: "failed",
      verificationFailureCode: "command_failed",
    });
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "looks good to me", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const { ACCEPT_VERIFICATION_FAILED_HINT } = await import("../../src/application/runDelivery.js");
    // B92：既有报错照旧打（顶层 catch 的同一渲染），其后多一行固定提示指向
    // 验证失败采纳协议；退出码 1 不变。
    const errors = [];
    const origError = console.error;
    console.error = (...a) => errors.push(a.map(String).join(" "));
    const prevExitCode = process.exitCode;
    try {
      await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    } finally {
      console.error = origError;
    }
    assert.match(errors[0], /cannot accept/i, "第一行仍是既有报错");
    assert.equal(errors[1], ACCEPT_VERIFICATION_FAILED_HINT, "第二行是固定提示（与 MCP 同一句）");
    assert.equal(errors.length, 2, "只有报错行 + 提示行");
    assert.equal(process.exitCode, 1, "退出码 1（与改前一致）");
    process.exitCode = prevExitCode ?? 0;

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0,
      "no accepted event should be written");
  } finally {
    await cleanupDir(dir);
  }
});

// B92：别的拒因（这里：没有交付事实的 delivery_unavailable）不带提示行，
// 照旧原样上抛。
test("3C2-A04c: accept refused for a non-verification reason — 原样上抛、零提示行", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a04c-");
  try {
    // 终态运行、无任何交付事实 → tryAppendDecision 以 delivery_unavailable 拒。
    await transcript.append("run.started", { backend: "claude-code" });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "looks good to me", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const { ACCEPT_VERIFICATION_FAILED_HINT } = await import("../../src/application/runDelivery.js");
    const errors = [];
    const origError = console.error;
    console.error = (...a) => errors.push(a.map(String).join(" "));
    try {
      await assert.rejects(
        () => runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {}),
        (err) => {
          assert.ok(!/cannot accept/i.test(err.message), "拒因不是 verification_failed 的报错");
          return true;
        },
        "非 verification_failed 拒因照旧上抛",
      );
    } finally {
      console.error = origError;
    }
    assert.equal(errors.length, 0, "没有提示行（也没有本命令自打的报错行）");
    assert.ok(errors.join("\n") !== ACCEPT_VERIFICATION_FAILED_HINT);
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-A04b (决定 0101): a real `runs delivery <runId> --accept` succeeds for a
 * delivery whose created ref declared no runnable verification — JSON shows
 * acceptance accepted + verification unavailable.
 */
test("3C2-A04b: accept succeeds for a declared-unverifiable (unavailable) delivery", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a04b-");
  try {
    await writeFullDeliveryLifecycle(transcript, {
      verificationStatus: "unavailable",
      ref: {
        verification: {
          status: "unavailable",
          unavailableReason: "docs-only change; nothing runnable",
          commands: [],
          verifiedCommit: "d".repeat(40),
          results: [],
        },
      },
    });
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "manually reviewed; docs-only change", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decisionAccepted, true);
    assert.equal(parsed.delivery.acceptance.status, "accepted");
    assert.equal(parsed.delivery.verification.status, "unavailable");

    const events = await readTranscript(transcript.filePath);
    const acceptedEvents = events.filter((e) => e.type === "run.delivery_accepted");
    assert.equal(acceptedEvents.length, 1, "exactly one accepted event");
    assert.equal(acceptedEvents[0].delivery.verification.status, "unavailable");
    assert.equal(acceptedEvents[0].delivery.acceptance.status, "accepted");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-05: reject is allowed for verification failed.
 */
test("3C2-A05: reject allowed for verification failed", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a05-");
  try {
    await writeFullDeliveryLifecycle(transcript, {
      verificationStatus: "failed",
      verificationFailureCode: "command_failed",
    });
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "verification failed, rejecting", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--reject", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decisionAccepted, true);
    assert.equal(parsed.delivery.acceptance.status, "rejected");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-06: missing/blank reason file fails before append.
 */
test("3C2-A06: missing/blank reason file fails before append", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a06-");
  try {
    await writeFullDeliveryLifecycle(transcript);

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    // No reason file at all
    await assert.rejects(
      () => runsDeliveryCommand([runId, "--accept", "--reason-file", join(dir, "nonexistent.txt"), "--run-dir", dir], {}),
      /reason/i,
      "missing reason file should fail",
    );

    // Blank reason file
    const blankPath = join(dir, "blank.txt");
    writeFileSync(blankPath, "   \n  \n", "utf8");
    await assert.rejects(
      () => runsDeliveryCommand([runId, "--accept", "--reason-file", blankPath, "--run-dir", dir], {}),
      /reason/i,
      "blank reason file should fail",
    );

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0,
      "no accepted event for missing/blank reason");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-07: accept+reject flags together fail before append.
 */
test("3C2-A07: accept+reject together fail before append", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a07-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "can't decide", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    await assert.rejects(
      () => runsDeliveryCommand([runId, "--accept", "--reject", "--reason-file", reasonPath, "--run-dir", dir], {}),
      /mutually exclusive|both/i,
      "accept+reject together should fail",
    );
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-08: ordinary non-delivery is a valid structured/text query result.
 */
test("3C2-A08: ordinary non-delivery reports not requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-3c2-a08-"));
  const runId = "run_3c2_nodelivery";
  const transcript = new JsonlTranscript(join(dir, `${runId}.jsonl`), { runId, agentId: "test" });
  try {
    // Write a completed run with NO delivery events
    await transcript.append("run.started", {});
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const output = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--run-dir", dir], {});
    });
    assert.match(output, /Delivery: \(not requested\)/);
  } finally {
    await cleanupDir(dir);
  }
});

test("M11-11D-CLI: text output distinguishes pending packaging from packaging failure", async () => {
  const pendingDir = mkdtempSync(join(tmpdir(), "wao-m111d-cli-pending-"));
  const failedDir = mkdtempSync(join(tmpdir(), "wao-m111d-cli-failed-"));
  try {
    const pendingRunId = "run_m111d_cli_pending";
    const pendingTranscript = new JsonlTranscript(
      join(pendingDir, `${pendingRunId}.jsonl`),
      { runId: pendingRunId, agentId: "test" },
    );
    await pendingTranscript.append("run.background_submitted", { deliveryRequested: true });
    await pendingTranscript.append("run.started", { backend: "backgroundRunner" });

    const failedRunId = "run_m111d_cli_failed";
    const failedTranscript = new JsonlTranscript(
      join(failedDir, `${failedRunId}.jsonl`),
      { runId: failedRunId, agentId: "test" },
    );
    await failedTranscript.append("run.background_submitted", { deliveryRequested: true });
    await failedTranscript.append("run.delivery_failed", { deliveryCode: "base_commit_mismatch" });

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const pendingOutput = await captureLog(async () => {
      await runsDeliveryCommand([pendingRunId, "--run-dir", pendingDir], {});
    });
    const failedOutput = await captureLog(async () => {
      await runsDeliveryCommand([failedRunId, "--run-dir", failedDir], {});
    });

    assert.match(pendingOutput, /Delivery: \(requested, not packaged yet\)/);
    assert.match(failedOutput, /Packaging failed: base_commit_mismatch/);
  } finally {
    await cleanupDir(pendingDir);
    await cleanupDir(failedDir);
  }
});

test("M11-11D-CLI-WAIT: readiness text distinguishes requested from ordinary non-delivery", async () => {
  const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
  const requestedOutput = await captureLog(async () => {
    await runsDeliveryCommand(
      ["run_wait_requested", "--wait-ms", "1000", "--run-dir", "."],
      {},
      {
        getRunDeliveryReadinessFn: async () => ({
          runId: "run_wait_requested",
          terminalState: "running",
          readiness: "waiting_for_packaging",
          waitReturnedEarly: false,
          deliveryAvailable: false,
          deliveryRequested: true,
          deliveryFailure: null,
        }),
      },
    );
  });
  const ordinaryOutput = await captureLog(async () => {
    await runsDeliveryCommand(
      ["run_wait_ordinary", "--wait-ms", "1000", "--run-dir", "."],
      {},
      {
        getRunDeliveryReadinessFn: async () => ({
          runId: "run_wait_ordinary",
          terminalState: "completed",
          readiness: "not_requested",
          waitReturnedEarly: true,
          deliveryAvailable: false,
          deliveryRequested: false,
          deliveryFailure: null,
        }),
      },
    );
  });

  assert.match(requestedOutput, /Delivery: \(requested, not packaged yet\)/);
  assert.match(ordinaryOutput, /Delivery: \(not requested\)/);
});

/**
 * 3C2-09: repeated identical decision appends no second event and returns existing decision.
 */
test("3C2-A09: repeated identical decision appends no second event", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a09-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "approved", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    // First accept
    const out1 = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed1 = JSON.parse(out1);
    assert.equal(parsed1.decisionAccepted, true);

    // Second accept (same decision)
    const out2 = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed2 = JSON.parse(out2);
    assert.equal(parsed2.decisionAccepted, false, "second identical decision should be a loser");
    assert.ok(parsed2.existing, "loser should get existing decision");
    assert.equal(parsed2.existing.status, "accepted");

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1,
      "still exactly one accepted event");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-10: later opposite decision loses and appends no contradictory event.
 */
test("3C2-A10: later opposite decision loses, no contradictory event", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a10-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "approved", "utf8");
    const rejectPath = join(dir, "reject.txt");
    writeFileSync(rejectPath, "rejected because bad", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    // First: accept
    await captureLog(async () => {
      await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    // Second: reject (opposite)
    const out2 = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--reject", "--reason-file", rejectPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed2 = JSON.parse(out2);
    assert.equal(parsed2.decisionAccepted, false, "opposite decision should lose");
    assert.equal(parsed2.existing.status, "accepted", "existing decision is accepted");

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_rejected").length, 0,
      "no contradictory rejected event");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-11: two JsonlTranscript instances racing through Promise.all produce exactly one decision event.
 */
test("3C2-A11: two transcript instances racing → exactly one decision event", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a11-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "approved by both", "utf8");

    // Two separate transcript instances pointing to the same file
    const t1 = new JsonlTranscript(join(dir, `${runId}.jsonl`), { runId, agentId: "test", initialSeq: 5 });
    const t2 = new JsonlTranscript(join(dir, `${runId}.jsonl`), { runId, agentId: "test", initialSeq: 5 });

    const results = await Promise.all([
      t1.tryAppendDecision({
        deliveryRef: { deliveryCommit: "d".repeat(40), acceptance: { status: "pending", reviewerType: "lead_agent" } },
        decision: "accepted",
        reason: "approved by both",
      }),
      t2.tryAppendDecision({
        deliveryRef: { deliveryCommit: "d".repeat(40), acceptance: { status: "pending", reviewerType: "lead_agent" } },
        decision: "accepted",
        reason: "approved by both",
      }),
    ]);

    const winners = results.filter((r) => r.accepted);
    const losers = results.filter((r) => !r.accepted);
    assert.equal(winners.length, 1, "exactly one winner");
    assert.equal(losers.length, 1, "exactly one loser");

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1,
      "exactly one accepted event on disk");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-12: two real forked Node processes with IPC ready/go barrier produce exactly one decision event.
 * No sleep-based race test.
 */
test("3C2-A12: two forked processes with IPC barrier → exactly one decision event", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a12-");
  try {
    await writeFullDeliveryLifecycle(transcript);
    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "fork-approved", "utf8");

    // Fork two child processes that use tryAppendDecision, synchronized via IPC
    const { fork } = await import("node:child_process");
    const { pathToFileURL } = await import("node:url");
    const transcriptUrl = pathToFileURL(resolve(process.cwd(), "src/transcript.js")).href;
    const filePath = join(dir, runId + ".jsonl").replace(/\\/g, "/");
    const workerScript = join(dir, "worker.mjs");
    writeFileSync(workerScript, `
import { JsonlTranscript } from "${transcriptUrl}";
import { pathToFileURL } from "node:url";
const runId = "${runId}";
const filePath = "${filePath}";
const reason = "fork-approved";
const deliveryCommit = "${"d".repeat(40)}";

const t = new JsonlTranscript(filePath, { runId, agentId: "test", initialSeq: 10 });

process.on("message", async (msg) => {
  if (msg === "go") {
    const result = await t.tryAppendDecision({
      deliveryRef: { deliveryCommit, acceptance: { status: "pending", reviewerType: "lead_agent" } },
      decision: "accepted",
      reason,
    });
    process.send({ accepted: result.accepted });
    process.exit(0);
  }
});
process.send("ready");
`, "utf8");

    const children = [fork(workerScript), fork(workerScript)];
    // Wait for both to be ready
    const readyPromises = children.map((c) => new Promise((r) => c.on("message", (m) => { if (m === "ready") r(); })));
    await Promise.all(readyPromises);
    // Send go to both simultaneously
    for (const c of children) c.send("go");
    // Collect results
    const resultPromises = children.map((c) => new Promise((r) => c.on("message", (m) => { if (m && typeof m.accepted === "boolean") r(m); })));
    const results = await Promise.all(resultPromises);
    for (const c of children) c.kill();

    const winners = results.filter((r) => r.accepted);
    assert.equal(winners.length, 1, "exactly one winner across forked processes");

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1,
      "exactly one accepted event on disk");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-13: accepted/rejected event reason passes through transcript redaction.
 */
test("3C2-A13: decision reason passes through transcript redaction", async () => {
  // Set a test secret in process.env so the redactor picks it up.
  // Value is constructed at runtime to avoid tripping the static secret scanner.
  const testSecret = ["TEST", "SECRET", "VALUE", "12345"].join("_");
  process.env.TEST_API_KEY = testSecret;
  try {
    const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-a13-");
    // Create transcript AFTER setting env so redactor captures the secret
    const freshTranscript = new JsonlTranscript(join(dir, `${runId}.jsonl`), { runId, agentId: "test" });
    try {
      await writeFullDeliveryLifecycle(freshTranscript);
      const reasonPath = join(dir, "reason.txt");
      // Include the test secret in the reason
      writeFileSync(reasonPath, `approved — api key is ${testSecret}`, "utf8");

      const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
      await captureLog(async () => {
        await runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
      });

      const events = await readTranscript(freshTranscript.filePath);
      const acceptedEvent = events.find((e) => e.type === "run.delivery_accepted");
      assert.ok(acceptedEvent, "accepted event must exist");
      const eventJson = JSON.stringify(acceptedEvent);
      assert.ok(!eventJson.includes(testSecret),
        "secret value must be redacted from transcript");
      assert.ok(eventJson.includes("approved"),
        "non-secret part of reason must survive");
      assert.ok(eventJson.includes("[REDACTED:"),
        "redaction marker must be present");
    } finally {
      await cleanupDir(dir);
    }
  } finally {
    delete process.env.TEST_API_KEY;
  }
});

/**
 * 3C2-14: simulated append failure propagates and does not set in-memory success flag.
 */
test("3C2-A14: append failure propagates, no in-memory success", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-3c2-a14-"));
  const runId = "run_3c2_a14";
  const realPath = join(dir, `${runId}.jsonl`);
  const transcript = new JsonlTranscript(realPath, { runId, agentId: "test" });
  try {
    await writeFullDeliveryLifecycle(transcript);

    // Create a "blocker" file that makes the target path's parent a file, not a dir.
    // tryAppendDecision does mkdir(recursive) first, which will fail with ENOTDIR
    // because a regular file exists where a directory is expected.
    const blockerDir = join(dir, "blocker_file");
    writeFileSync(blockerDir, "I am a file, not a directory", "utf8");
    const badPath = join(blockerDir, "subdir", `${runId}.jsonl`);
    const badTranscript = new JsonlTranscript(badPath, { runId, agentId: "test", initialSeq: 10 });

    await assert.rejects(
      () => badTranscript.tryAppendDecision({
        deliveryRef: { deliveryCommit: "d".repeat(40), acceptance: { status: "pending", reviewerType: "lead_agent" } },
        decision: "accepted",
        reason: "approved",
      }),
      (err) => err instanceof Error,
      "append failure must propagate (not silently succeed)",
    );

    // No accepted event should be on disk
    const events = await readTranscript(realPath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0,
      "no accepted event after append failure");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * 3C2-15: ordinary run/status/runs aggregation behavior is unchanged.
 */
test("3C2-A15: ordinary runs list behavior unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-3c2-a15-"));
  const runId = "run_3c2_ordinary";
  const transcript = new JsonlTranscript(join(dir, `${runId}.jsonl`), { runId, agentId: "test" });
  try {
    // Ordinary run with no delivery
    await transcript.append("run.started", { agentId: "test" });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const { runsCommand } = await import("../../src/commands/runs.js");
    // runs list should still work
    const out = await captureLog(async () => {
      await runsCommand(["list", "--run-dir", dir], {});
    });
    assert.ok(out.includes(runId), "ordinary run should appear in list");
  } finally {
    await cleanupDir(dir);
  }
});

// ===== Phase 3C-2 audit closeout: durable precondition RED tests =====
// TD-179 rework: A/B now pin the BOUNDED PENDING REJECTION — a completed run
// with a uniquely valid committed delivery whose created ref EXPLICITLY
// declares verification "pending" and which has NO verification outcome may be
// explicitly REJECTED. Accept still requires effective passed; a NON-completed
// run and a legacy absent verification status keep the old refusal.

/**
 * A. Only run.delivery_created, verification=pending (EXPLICIT), no verification
 * outcome event, run completed → the TD-179 bounded pending rejection settles.
 */
test("3C2-PRE-A: reject on explicit pending verification of a completed run settles (TD-179)", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-pre-a-");
  try {
    // Write delivery_created but NO verification event
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
      branch: `wao/${runId}`, worktreePath: "/fake/wt", changedFiles: ["src/a.js"],
      verification: { status: "pending", commands: ["echo ok"] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    await transcript.append("run.started", { delivery: { mode: "git_commit_v1", baseCommit: "b".repeat(40), allowedPaths: ["src"], verificationCommands: ["echo ok"] } });
    await transcript.append("run.delivery_created", { delivery: ref });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "rejecting before verification", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--reject", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decisionAccepted, true, "TD-179: reject on pending verification of a completed run settles");
    assert.equal(parsed.delivery.verification.status, "pending", "the decision snapshot keeps verification pending");
    assert.equal(parsed.delivery.acceptance.status, "rejected");

    const events = await readTranscript(transcript.filePath);
    const rejected = events.filter((e) => e.type === "run.delivery_rejected");
    assert.equal(rejected.length, 1, "exactly one rejected event");
    assert.equal(rejected[0].delivery.verification.status, "pending");

    // A LATE real outcome stays displayable while acceptance stays rejected.
    await transcript.append("run.delivery_verification_passed", {
      delivery: { ...ref, verification: { status: "passed", commands: ["echo ok"], verifiedCommit: "d".repeat(40), results: [] } },
    });
    const queryOut = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--run-dir", dir, "--format", "json"], {});
    });
    const view = JSON.parse(queryOut);
    assert.equal(view.verification.status, "passed", "the late outcome is the verification truth");
    assert.equal(view.acceptance.status, "rejected", "the durable rejection is not undone");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * B. Verification outcome completely missing (no verification event at all).
 * Accept still fails closed; reject settles (TD-179) on the completed run.
 */
test("3C2-PRE-B: missing verification outcome → accept fails closed, reject settles (TD-179)", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-pre-b-");
  try {
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
      branch: `wao/${runId}`, worktreePath: "/fake/wt", changedFiles: ["src/a.js"],
      verification: { status: "pending", commands: ["echo ok"] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    await transcript.append("run.started", {});
    await transcript.append("run.delivery_created", { delivery: ref });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "some reason", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const { ACCEPT_VERIFICATION_FAILED_HINT } = await import("../../src/application/runDelivery.js");
    // B92 续修 3：pending（验证还在跑，结果缺失）拒因虽是 verification_failed，
    // 但有效状态不是 failed——不附采纳协议提示（Lead 该等验证跑完），照旧上抛。
    const errors = [];
    const origError = console.error;
    console.error = (...a) => errors.push(a.map(String).join(" "));
    try {
      await assert.rejects(
        () => runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir], {}),
        /verification|cannot accept/i,
        "accept with missing verification must fail",
      );
    } finally {
      console.error = origError;
    }
    assert.equal(errors.length, 0, "命令内零输出（含提示行——pending 不带提示）");
    assert.ok(errors.join("\n") !== ACCEPT_VERIFICATION_FAILED_HINT);
    const out = await captureLog(async () => {
      await runsDeliveryCommand([runId, "--reject", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.decisionAccepted, true, "TD-179: reject settles the pending verification");

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_rejected").length, 1,
      "exactly one rejected event");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * TD-179-B1. A NON-completed run keeps the pending-rejection refusal, and a
 * legacy created ref with an ABSENT verification status gains no new
 * rejection eligibility.
 */
test("TD-179-3C2-B1: pending reject refused on a non-completed run and on a legacy absent verification status", async () => {
  const cases = [
    {
      label: "non-completed run (still running)",
      ref: { verification: { status: "pending", commands: ["echo ok"] } },
      terminal: [["run.state_change", { from: "submitted", to: "running", reason: "first_event" }]],
    },
    {
      label: "completed run, legacy created ref with ABSENT verification status",
      ref: {},
      terminal: [["run.state_change", { from: "running", to: "completed", reason: "done" }]],
    },
  ];
  for (const c of cases) {
    const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-td179b1-");
    try {
      const ref = {
        schemaVersion: 1, kind: "git_commit", runId,
        baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
        branch: `wao/${runId}`, worktreePath: "/fake/wt", changedFiles: ["src/a.js"],
        acceptance: { status: "pending", reviewerType: "lead_agent" },
        integration: { status: "pending", targetCommit: null },
        ...c.ref,
      };
      await transcript.append("run.started", { delivery: { mode: "git_commit_v1" } });
      await transcript.append("run.delivery_created", { delivery: ref });
      for (const [type, payload] of c.terminal) await transcript.append(type, payload);

      const reasonPath = join(dir, "reason.txt");
      writeFileSync(reasonPath, "early reject", "utf8");
      const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
      await assert.rejects(
        () => runsDeliveryCommand([runId, "--reject", "--reason-file", reasonPath, "--run-dir", dir, "--format", "json"], {}),
        (err) => {
          assert.match(err.message, /pending|verification|completed|outcome/i, `${c.label}: refusal message`);
          return true;
        },
        `${c.label}: reject must be refused`,
      );
      const events = await readTranscript(transcript.filePath);
      assert.equal(events.filter((e) => e.type === "run.delivery_rejected").length, 0,
        `${c.label}: no rejected event appended`);
    } finally {
      await cleanupDir(dir);
    }
  }
});

/**
 * C. Two run.delivery_created events (duplicate delivery).
 * Accept/reject must fail closed; must not "take the latest and proceed".
 */
test("3C2-PRE-C: two delivery_created events → fail closed", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-pre-c-");
  try {
    const ref1 = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d1".padEnd(40, "1"),
      branch: `wao/${runId}`, worktreePath: "/fake/wt", changedFiles: ["src/a.js"],
      verification: { status: "passed", commands: ["echo ok"], verifiedCommit: "d1".padEnd(40, "1"), results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    const ref2 = {
      ...ref1,
      deliveryCommit: "d2".padEnd(40, "2"),
      verification: { ...ref1.verification, verifiedCommit: "d2".padEnd(40, "2") },
    };
    await transcript.append("run.started", {});
    await transcript.append("run.delivery_created", { delivery: ref1 });
    await transcript.append("run.delivery_verification_passed", { delivery: ref1 });
    await transcript.append("run.delivery_created", { delivery: ref2 });
    await transcript.append("run.delivery_verification_passed", { delivery: ref2 });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "which one?", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    await assert.rejects(
      () => runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir], {}),
      /multiple|exactly one|ambiguous/i,
      "accept with duplicate delivery must fail",
    );

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0,
      "no accepted event for duplicate delivery");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * D. Verification event's deliveryCommit does not match delivery_created's deliveryCommit.
 * Accept/reject must fail closed.
 */
test("3C2-PRE-D: verification commit mismatch → fail closed", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-pre-d-");
  try {
    const createdRef = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
      branch: `wao/${runId}`, worktreePath: "/fake/wt", changedFiles: ["src/a.js"],
      verification: { status: "pending", commands: ["echo ok"] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    const verifiedRef = {
      ...createdRef,
      deliveryCommit: "e".repeat(40), // different commit!
      verification: { status: "passed", commands: ["echo ok"], verifiedCommit: "e".repeat(40), results: [] },
    };
    await transcript.append("run.started", {});
    await transcript.append("run.delivery_created", { delivery: createdRef });
    await transcript.append("run.delivery_verification_passed", { delivery: verifiedRef });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "accepting mismatched", "utf8");

    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    await assert.rejects(
      () => runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir], {}),
      /mismatch|inconsistent|deliveryCommit/i,
      "accept with commit mismatch must fail",
    );

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0,
      "no accepted event for commit mismatch");
  } finally {
    await cleanupDir(dir);
  }
});

/**
 * E. Stale caller TOCTOU: CLI pre-reads, then transcript gets a duplicate delivery
 * before the atomic claim. The in-lock check must reject based on latest transcript.
 */
test("3C2-PRE-E: stale caller — in-lock recheck rejects duplicate added after pre-read", async () => {
  const { dir, runId, transcript } = makeDeliveryTranscript("wao-3c2-pre-e-");
  try {
    // Write a valid delivery lifecycle
    await writeFullDeliveryLifecycle(transcript);

    const reasonPath = join(dir, "reason.txt");
    writeFileSync(reasonPath, "stale caller accept", "utf8");

    // Pre-read the transcript (simulating CLI's lock-external read)
    const preEvents = await readTranscript(transcript.filePath);
    const { latestRef } = _reconstructDeliveryExported(preEvents);
    assert.ok(latestRef, "pre-read must find a delivery ref");

    // Now inject a SECOND delivery_created before the decision attempt
    const secondRef = {
      ...latestRef,
      deliveryCommit: "f".repeat(40),
      verification: { status: "passed", commands: ["echo ok"], verifiedCommit: "f".repeat(40), results: [] },
    };
    await transcript.append("run.delivery_created", { delivery: secondRef });
    await transcript.append("run.delivery_verification_passed", { delivery: secondRef });

    // The decision command should fail because the in-lock check sees two deliveries
    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    await assert.rejects(
      () => runsDeliveryCommand([runId, "--accept", "--reason-file", reasonPath, "--run-dir", dir], {}),
      /multiple|exactly one|ambiguous/i,
      "in-lock recheck must detect duplicate delivery added after pre-read",
    );

    const events = await readTranscript(transcript.filePath);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0,
      "no accepted event despite stale caller having a valid pre-read");
  } finally {
    await cleanupDir(dir);
  }
});

// ===== 第 120 批：被取代（已有被采纳的后代）=====

/** 平铺 JSONL 写入（事件自带 ts/seq/runId/agentId，与写侧形状同序）。 */
function writeFlatTranscript(dir, runId, events) {
  writeFileSync(
    join(dir, `${runId}.jsonl`),
    events.map((e, i) => JSON.stringify({
      ts: "2026-11-20T00:00:00.000Z", seq: i + 1, runId, agentId: "coder_low", ...e,
    })).join("\n") + "\n",
    "utf8",
  );
}

function flatDeliveryRef(runId, { status = "pending", acceptance = "pending" } = {}) {
  return {
    schemaVersion: 1,
    kind: "git_commit",
    runId,
    baseCommit: "b".repeat(40),
    deliveryCommit: "d".repeat(40),
    branch: `wao/${runId}`,
    worktreePath: "D:/fake/wt",
    changedFiles: ["src/a.js"],
    verification: { status, commands: [], verifiedCommit: "d".repeat(40), results: [] },
    acceptance: { status: acceptance, reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
}

test("SUP-CLI-01: 被取代的交付——文本多一行、--format json 带 supersededByRunId（不改 acceptance）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-sup-cli-"));
  const ROOT = "run_sup_cli_root";
  const CHILD = "run_sup_cli_child";
  try {
    // 第 120 批续修（审查 A5→H）：本地 CLI 不核验被查询运行的归属，后代 D 也不核验；
    // 这里保留 Git 初始化的工作区只为走真实 CLI 路径。
    execSync("git init -q", { cwd: dir, stdio: "pipe" });
    execSync("git config user.email t@t", { cwd: dir, stdio: "pipe" });
    execSync("git config user.name T", { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# ws\n", "utf8");
    execSync("git add -A", { cwd: dir, stdio: "pipe" });
    execSync("git commit -q -m i", { cwd: dir, stdio: "pipe" });
    const rootRef = flatDeliveryRef(ROOT);
    writeFlatTranscript(dir, ROOT, [
      { type: "run.started", backend: "claude-code", cwd: dir, delivery: { mode: "git_commit_v1", baseCommit: "b".repeat(40) } },
      { type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: ROOT },
      { type: "run.delivery_created", delivery: rootRef },
      {
        type: "run.delivery_verification_passed",
        delivery: { ...rootRef, verification: { ...rootRef.verification, status: "passed" } },
      },
      { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    ]);
    const childRef = flatDeliveryRef(CHILD);
    writeFlatTranscript(dir, CHILD, [
      { type: "run.background_submitted", background: true, continuation: true, parentRunId: ROOT, rootRunId: ROOT, cwd: dir },
      { type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: ROOT },
      { type: "run.started", backend: "claude-code", cwd: dir, delivery: { mode: "git_commit_v1", baseCommit: "b".repeat(40) } },
      { type: "run.delivery_created", delivery: childRef },
      {
        type: "run.delivery_verification_passed",
        delivery: { ...childRef, verification: { ...childRef.verification, status: "passed" } },
      },
      { type: "run.state_change", from: "running", to: "completed", reason: "done" },
      {
        type: "run.delivery_accepted",
        delivery: {
          ...childRef,
          verification: { ...childRef.verification, status: "passed" },
          acceptance: { status: "accepted", reviewerType: "lead_agent" },
        },
        deliveryCommit: childRef.deliveryCommit,
        reason: "ok",
      },
    ]);
    const { runsDeliveryCommand } = await import("../../src/commands/runs.js");
    const expectedLine = `Superseded: a descendant delivery was already accepted (${CHILD}); no Lead decision is needed here`;

    const text = await captureLog(async () => {
      await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", dir], {});
    });
    assert.ok(text.split("\n").includes(expectedLine), `文本多一行: ${text}`);
    assert.match(text, /Acceptance: pending/, "acceptance 不改（仍是 pending）");

    const waitText = await captureLog(async () => {
      await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", dir, "--wait-ms", "1000"], {});
    });
    assert.ok(waitText.split("\n").includes(expectedLine), `--wait-ms 文本也给: ${waitText}`);

    const jsonOut = await captureLog(async () => {
      await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", dir, "--format", "json"], {});
    });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.supersededByRunId, CHILD, "--format json 带派生字段");
    assert.equal(parsed.acceptance.status, "pending", "不改 acceptance");

    const waitJson = await captureLog(async () => {
      await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", dir, "--wait-ms", "1000", "--format", "json"], {});
    });
    assert.equal(JSON.parse(waitJson).supersededByRunId, CHILD, "waitMs 的 JSON 同一字段");

    // 第 120 批续修（K4/H）：本地 CLI 不核验被查询运行的归属，也不给后代 D 加
    // 单边归属门——`--cwd` 指向无关目录时照常给出后代（提示不会悄悄消失）。
    const otherDir = mkdtempSync(join(tmpdir(), "wao-sup-cli-other-"));
    try {
      execSync("git init -q", { cwd: otherDir, stdio: "pipe" });
      const otherText = await captureLog(async () => {
        await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", otherDir], {});
      });
      assert.ok(otherText.split("\n").includes(expectedLine), `--cwd 指向无关目录仍给出后代: ${otherText}`);
      const otherJson = await captureLog(async () => {
        await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", otherDir, "--format", "json"], {});
      });
      assert.equal(JSON.parse(otherJson).supersededByRunId, CHILD, "无关 --cwd 的 JSON 同一字段");
      const otherWait = await captureLog(async () => {
        await runsDeliveryCommand([ROOT, "--run-dir", dir, "--cwd", otherDir, "--wait-ms", "1000"], {});
      });
      assert.ok(otherWait.split("\n").includes(expectedLine), `无关 --cwd 的 --wait-ms 也给: ${otherWait}`);
    } finally {
      await cleanupDir(otherDir);
    }

    // 已采纳的子运行：没有派生字段，也不多那一行。
    const childText = await captureLog(async () => {
      await runsDeliveryCommand([CHILD, "--run-dir", dir, "--cwd", dir], {});
    });
    assert.ok(!childText.includes("Superseded:"), `自身已裁决 → 不出派生: ${childText}`);
    const childJson = await captureLog(async () => {
      await runsDeliveryCommand([CHILD, "--run-dir", dir, "--cwd", dir, "--format", "json"], {});
    });
    assert.equal("supersededByRunId" in JSON.parse(childJson), false,
      "非被取代的运行不带该字段（读面形状逐字节不变）");
  } finally {
    await cleanupDir(dir);
  }
});

// ===== 第 299 批：CLI 裁决回执的未收尾提醒 =====
//
// 真 CLI 子进程 + 临时 runDir（不碰仓库的 runs/）。项目根既不取命令 cwd（客户进程
// 故意跑在 runDir 里），也不是 tmpdir（避免被认成 scratch 桶）——提醒必须来自被裁决
// 运行自己的转录：ownership cwd → mainWorktreeRoot → 该项目桶的未收尾清单。

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const REMINDER_DECIDED_RUN = "run_b299_decided";
const REMINDER_FAILED_RUN = "run_b299_failed";

/** 可被 identifyProjectFromCwd 认成 project 的临时目录（避开 os.tmpdir 的 scratch 判定）。 */
function makeReminderProjectRoot() {
  mkdirSync(join(REPO_ROOT, ".wao", "runs"), { recursive: true });
  return mkdtempSync(join(REPO_ROOT, ".wao", "runs", "b299-project-"));
}

/**
 * 第 299 批夹具：一个项目桶（.project.json + 索引），可带一件未收尾失败。
 * listReadFails：桶路径是一个文件，清单读取会抛错——裁决已落盘，提醒应安静。
 */
function makeReminderFixture({ withFailure = true, listReadFails = false } = {}) {
  const runDir = mkdtempSync(join(tmpdir(), "wao-b299-reminder-"));
  const projectRoot = makeReminderProjectRoot();
  const identity = identifyProjectFromCwd(projectRoot, productionProjectIo());
  const slug = deriveProjectBucketSlug(identity);
  mkdirSync(join(runDir, "projects"), { recursive: true });
  writeFileSync(join(runDir, "projects", ".index.json"), JSON.stringify({
    version: 1, updatedAt: new Date().toISOString(), entries: { [identity.key]: slug },
  }), "utf8");
  if (listReadFails) {
    writeFileSync(join(runDir, "projects", slug), "not a directory", "utf8");
  } else {
    const bucketDir = join(runDir, "projects", slug);
    mkdirSync(bucketDir, { recursive: true });
    writeFileSync(join(bucketDir, ".project.json"), JSON.stringify({
      key: identity.key,
      slug,
      displayName: identity.displayName,
      rulesVersion: PROJECT_IDENTITY_RULES_VERSION,
      createdAt: new Date().toISOString(),
      aliases: [],
    }), "utf8");
    if (withFailure) {
      writeFlatTranscript(bucketDir, REMINDER_FAILED_RUN, [
        {
          type: "run.started",
          backend: "antigravity-cli",
          cwd: projectRoot,
          project: { kind: "project", key: identity.key, bucket: slug },
        },
        { type: "run.state_change", from: "running", to: "failed", reason: "backend_error" },
      ]);
    }
  }
  const reasonPath = join(runDir, "reason.txt");
  writeFileSync(reasonPath, "b299 reminder fixture", "utf8");
  return { runDir, projectRoot, reasonPath };
}

async function makeReminderDecidedRun(runDir, projectRoot) {
  const transcript = new JsonlTranscript(join(runDir, `${REMINDER_DECIDED_RUN}.jsonl`), {
    runId: REMINDER_DECIDED_RUN,
    agentId: "test",
  });
  await writeFullDeliveryLifecycle(transcript, { cwd: projectRoot });
}

function runReminderCli(fixture, extraArgs) {
  return spawnSync(process.execPath, [
    join(REPO_ROOT, "src", "cli.js"), "runs", "delivery", REMINDER_DECIDED_RUN,
    ...extraArgs, "--run-dir", fixture.runDir,
  ], {
    // 故意不是项目根：Lead 常从别处裁决，提醒的 root 必须来自运行的转录。
    cwd: fixture.runDir,
    encoding: "utf8",
    timeout: 120_000,
    env: { ...process.env, WAO_SKIP_VERSION_GUARD: "1" },
  });
}

async function cleanupReminderFixture(fixture) {
  await cleanupDir(fixture.runDir);
  await cleanupDir(fixture.projectRoot);
}

test("B299-1: CLI accept 提醒同一项目的未收尾失败——stderr 一行，JSON stdout 键不变", async () => {
  const fixture = makeReminderFixture({ withFailure: true });
  try {
    await makeReminderDecidedRun(fixture.runDir, fixture.projectRoot);
    const run = runReminderCli(fixture, ["--accept", "--reason-file", fixture.reasonPath, "--format", "json"]);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(parsed).sort(), ["decisionAccepted", "delivery", "deliveryCommit", "reason"],
      "裁决回执的键不变");
    assert.equal(parsed.decisionAccepted, true);
    assert.ok(!run.stdout.includes("open item:"), "提醒只走 stderr：--format json 的 stdout 一个字节都不变");
    assert.match(run.stderr, new RegExp(
      `open item: 1 unresolved failed task\\(s\\); [^\\n]*wao runs diagnose ${REMINDER_FAILED_RUN}`,
    ));
  } finally {
    await cleanupReminderFixture(fixture);
  }
});

test("B299-2: 同一项目没有未收尾失败 → stderr 没有提醒", async () => {
  const fixture = makeReminderFixture({ withFailure: false });
  try {
    await makeReminderDecidedRun(fixture.runDir, fixture.projectRoot);
    const run = runReminderCli(fixture, ["--accept", "--reason-file", fixture.reasonPath, "--format", "json"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).decisionAccepted, true);
    assert.ok(!run.stderr.includes("open item:"), `清单为空不提醒: ${run.stderr}`);
  } finally {
    await cleanupReminderFixture(fixture);
  }
});

test("B299-3: 重复裁决（已有旧裁决）不取清单、不提醒", async () => {
  const fixture = makeReminderFixture({ withFailure: true });
  try {
    await makeReminderDecidedRun(fixture.runDir, fixture.projectRoot);
    const first = runReminderCli(fixture, ["--accept", "--reason-file", fixture.reasonPath, "--format", "json"]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stderr, /open item: 1 unresolved failed task\(s\)/, "首次裁决照常提醒");
    const second = runReminderCli(fixture, ["--reject", "--reason-file", fixture.reasonPath, "--format", "json"]);
    assert.equal(second.status, 0, second.stderr);
    const parsed = JSON.parse(second.stdout);
    assert.equal(parsed.decisionAccepted, false, "first decision wins");
    assert.equal(parsed.existing.status, "accepted");
    assert.ok(!second.stderr.includes("open item:"), `没有记上裁决就不提醒: ${second.stderr}`);
  } finally {
    await cleanupReminderFixture(fixture);
  }
});

test("B299-4: 清单读取失败 → 安静，退出码仍为 0，已打印的裁决结果不变", async () => {
  const fixture = makeReminderFixture({ listReadFails: true });
  try {
    await makeReminderDecidedRun(fixture.runDir, fixture.projectRoot);
    const run = runReminderCli(fixture, ["--accept", "--reason-file", fixture.reasonPath, "--format", "json"]);
    assert.equal(run.status, 0, `清单读失败不改退出码: ${run.stderr}`);
    const parsed = JSON.parse(run.stdout);
    assert.equal(parsed.decisionAccepted, true);
    assert.ok(!run.stderr.includes("open item:"), `读失败安静: ${run.stderr}`);
  } finally {
    await cleanupReminderFixture(fixture);
  }
});

/** Exported wrapper for testing _reconstructDelivery (not part of public API). */
function _reconstructDeliveryExported(events) {
  // Inline copy of the logic for test-side pre-read verification
  let latestRef = null;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === "run.delivery_created" && events[i].delivery) {
      latestRef = events[i].delivery;
      break;
    }
  }
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if ((e.type === "run.delivery_verification_passed"
      || e.type === "run.delivery_verification_failed"
      || e.type === "run.delivery_verification_unavailable")
      && e.delivery) {
      latestRef = e.delivery;
      break;
    }
  }
  return { latestRef };
}
