// test/runDeliveryRepackage.test.js
//
// M12-1S2: model-free delivery repackage for a retained disallowed_path
// packaging failure — application-service TDD tests.
//
// These tests are written RED-first against the not-yet-implemented
// runDeliveryRepackage service, the new delivery.js resolveDeliveryCommit
// helper, the new JsonlTranscript lock-scoped idempotent appends, and the
// recovery-aware projection/decide gate.
//
// Hard boundaries exercised:
//   - Reuses the original run's persisted worktree/base/verification config;
//     never calls a model, never resumes a worker, never infers paths, never
//     modifies verification commands, never auto accepts/rejects.
//   - Recomputes the full candidate inventory; rejects on read-fail/truncate/
//     empty; new allowedPaths must include the original scope and cover every
//     actual changed path.
//   - Reentrant, crash-recoverable, concurrency-safe: exactly one
//     run.delivery_created and exactly one final verification outcome for the
//     same input; different scopes never overwrite each other.
//   - No long lock: packaging/verification run outside the transcript lock.
//
// TD-226: every expected-policy rejection is a TYPED closed-set code
// (RepackageRejectionError + REPACKAGE_REJECTION_CODES SSOT) and, once the
// transcript is readable, appends exactly one bounded
// `run.delivery_repackage_rejected` audit event (payload { rejectionReason }).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

import {
  runDeliveryRepackage,
  RepackageRejectionError,
  REPACKAGE_REJECTION_CODES,
  classifyRepackageRejection,
} from "../../src/application/runDeliveryRepackage.js";
import { resolveDeliveryCommit, DeliveryError, prepareDeliveryRequest } from "../../src/delivery.js";
import { verifyDelivery } from "../../src/deliveryVerification.js";
import { computeCandidateInventory } from "../../src/application/candidateInventory.js";
import { getRunDelivery, getRunDeliveryReadiness } from "../../src/application/runDelivery.js";
import { decideRunDelivery } from "../../src/application/runDelivery.js";
import { runDeliveryReverify } from "../../src/application/runDeliveryReverify.js";
import {
  JsonlTranscript, readTranscript, RepackageCasPolicyError,
  REPACKAGE_CAS_POLICY_CODES, validateDeliveryFacts, findValidRepackageProvenance,
} from "../../src/transcript.js";
import { baseRepoFixture, copyGitRepo } from "../_gitRepoFixture.mjs";
import { ownerFilePath, readOwnerLease } from "../../src/application/ownerLiveness.js";

const RUN_ID = "run_m12s2_test";
const AGENT_ID = "coder_hq";

function git(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
  }).trim();
}

// TD-233 B 辅助：带 WAO 交付身份 env 的 git（commit-tree 需要内联身份，
// 不能依赖仓库 local config——身份必须恰是 assertWaoIdentityFields 比的那套）。
function gitWithIdentity(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "WAO Delivery",
      GIT_AUTHOR_EMAIL: "wao-delivery@local",
      GIT_COMMITTER_NAME: "WAO Delivery",
      GIT_COMMITTER_EMAIL: "wao-delivery@local",
    },
  }).trim();
}

// 持久场景工作树：共享母仓上一棵固定路径的链接工作树。每个场景把它复位到
// 母仓 HEAD（分支 -B 复位 + 清空未跟踪），等价于从零 `git worktree add`，
// 但没有每场景的登记/摘除开销，也没有 Windows 下 worktree remove 失败留下
// 的在册分支。嵌套场景（一个场景还没收尾又要新场景）仍需 { privateRepo: true }。
function removeWorktreeBestEffort(repo, worktreePath) {
  try {
    git(["worktree", "remove", "--force", worktreePath], repo);
    return;
  } catch {
    // Fall through: drop the directory, then prune the stale admin metadata.
  }
  try {
    rmSync(worktreePath, { recursive: true, force: true });
  } catch {
    // A locked file keeps the directory — prune still clears it once gone.
  }
  try {
    git(["worktree", "prune"], repo);
  } catch {
    // Best effort; the process-end after() retries removal.
  }
}

async function cleanupDir(dir) {
  if (sharedBase && dir === sharedBase.repo) {
    // 共享母仓跨场景存活：场景收尾只释放占用标记，真正的清理由 after() 统一做。
    scenarioInUse = false;
    return;
  }
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 5) return;
      await new Promise((r) => setTimeout(r, 60 * (attempt + 1)));
    }
  }
}

/** Pristine base (src/a.js committed); private repos copy it instead of re-running the init chain. */
const repoBase = baseRepoFixture("m12s2", async (dir) => {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "a.js"), "const a = 1;\n");
  await writeFile(join(dir, ".gitignore"), "node_modules/\n.wao-worktrees/\n");
  git(["add", "."], dir);
  git(["commit", "-m", "init"], dir);
  return git(["rev-parse", "HEAD"], dir);
});

/** Create a real temp git repo with src/a.js committed. */
async function makeRepo(prefix = "m12s2-repo-") {
  const base = await repoBase;
  return { repo: copyGitRepo(base.dir, prefix), baseCommit: base.value };
}

// One shared base repo per process: scenarios reset ONE persistent worktree of
// it instead of paying a full git init/config/add/commit each. Scenarios that
// must not share repo-level state (git replace fixtures, foreign-repo ownership
// proofs) keep a private repo via makeRepo.
let sharedBase = null;
let scenarioWorktreePath = null;
let scenarioInUse = false;

async function sharedBaseRepo() {
  if (!sharedBase) sharedBase = await makeRepo("m12s2-shared-base-");
  return sharedBase;
}

/**
 * Acquire the shared scenario worktree on the SAME branch name every scenario
 * uses (`wao/<RUN_ID>`), reset to base HEAD: -B plus clean makes one scenario's
 * moved/dirty leftovers unable to leak into the next. Nested scenarios (a live
 * scenario acquiring again) must use { privateRepo: true }.
 */
function addScenarioWorktree(repo) {
  if (scenarioInUse) {
    throw new Error("addScenarioWorktree: the shared scenario worktree is still held by an unfinished scenario; a nested scenario needs { privateRepo: true }");
  }
  if (!scenarioWorktreePath) {
    scenarioWorktreePath = join(repo, ".wao-worktrees", RUN_ID);
    git(["worktree", "add", scenarioWorktreePath, "-b", `wao/${RUN_ID}`], repo);
  } else {
    git(["checkout", "-q", "-f", "-B", `wao/${RUN_ID}`, sharedBase.baseCommit], scenarioWorktreePath);
    git(["clean", "-q", "-fdx"], scenarioWorktreePath);
  }
  scenarioInUse = true;
  return scenarioWorktreePath;
}

/** Create a real persistent linked worktree on branch wao/<runId> at HEAD. */
function makeLinkedWorktree(repo, runId = RUN_ID) {
  const worktreePath = join(repo, ".wao-worktrees", runId);
  git(["worktree", "add", worktreePath, "-b", `wao/${runId}`], repo);
  return worktreePath;
}

after(async () => {
  if (!sharedBase) return;
  const { repo } = sharedBase;
  if (scenarioWorktreePath) {
    try { removeWorktreeBestEffort(repo, scenarioWorktreePath); } catch { /* best effort */ }
  }
  try { git(["worktree", "prune"], repo); } catch { /* best effort */ }
  await rm(repo, { recursive: true, force: true });
});

function seedTranscript(runDir, runId, events) {
  const filePath = join(runDir, `${runId}.jsonl`);
  const lines = events.map((e, i) => JSON.stringify({
    ts: "2026-07-01T00:00:00.000Z",
    seq: i + 1,
    runId,
    agentId: AGENT_ID,
    ...e,
  }));
  writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

/**
 * Durable transcript facts for a failed delivery run whose packaging failed as
 * disallowed_path. The run.started delivery context carries the ORIGINAL
 * allowedPaths + verification declaration that repackage must reuse verbatim.
 */
function disallowedPathEvents({
  repo,
  worktreePath,
  baseCommit,
  allowedPaths = ["src"],
  verificationCommands = ["npm test"],
  verificationUnavailableReason = null,
  deliveryCode = "disallowed_path",
  verificationTimeoutMs = undefined,
}) {
  const verification = verificationCommands
    ? { verificationCommands }
    : { verificationUnavailableReason };
  return [
    { type: "run.background_submitted", cwd: repo, deliveryRequested: true },
    {
      type: "run.started",
      backend: "test",
      cwd: repo,
      worktreePath,
      worktreeBranch: `wao/${RUN_ID}`,
      delivery: {
        mode: "git_commit_v1",
        baseCommit,
        allowedPaths,
        ...verification,
        // M12-13: the original per-command execution budget is persisted on
        // run.started.delivery.verificationTimeoutMs. Only included when declared
        // (zero drift when absent); malformed values are seeded deliberately in
        // the fail-closed causal tests below.
        ...(verificationTimeoutMs !== undefined ? { verificationTimeoutMs } : {}),
      },
    },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "running", reason: "spawned" },
    { type: "run.delivery_failed", deliveryCode, message: "changes outside allowedPaths detected" },
    { type: "run.error", phase: "delivery", deliveryCode },
    { type: "run.state_change", from: "running", to: "failed", reason: "delivery_failed" },
  ];
}

/** Fake verifier that classifies the delivery as passed without running commands. */
const passedVerifier = async (deliveryRef) => ({
  delivery: {
    ...deliveryRef,
    verification: {
      ...deliveryRef.verification,
      status: "passed",
      verifiedCommit: deliveryRef.deliveryCommit,
      results: [],
    },
  },
  outcome: "passed",
});

const failedVerifier = async (deliveryRef) => ({
  delivery: {
    ...deliveryRef,
    verification: {
      ...deliveryRef.verification,
      status: "failed",
      failureCode: "command_failed",
      verifiedCommit: deliveryRef.deliveryCommit,
      results: [],
    },
  },
  outcome: "failed",
  failureCode: "command_failed",
});

/** Real verifier kernel with an injected runCommand (deterministic, no shell). */
function realVerifierWith(runCommand) {
  return (deliveryRef) => verifyDelivery(deliveryRef, { runCommand });
}

/**
 * Set up a complete disallowed_path scenario: repo + linked worktree at base,
 * a change OUTSIDE the original allowedPaths (so the original packaging failed),
 * and a seeded failed transcript. Returns everything the repackage needs.
 */
async function setupDisallowedScenario({
  allowedPaths = ["src"],
  verificationCommands = ["npm test"],
  verificationUnavailableReason = null,
  verificationTimeoutMs = undefined,
  privateRepo = false,
} = {}) {
  const { repo, baseCommit } = privateRepo ? await makeRepo() : await sharedBaseRepo();
  const runDir = await mkdtemp(join(tmpdir(), "m12s2-runs-"));
  const worktreePath = privateRepo ? makeLinkedWorktree(repo) : addScenarioWorktree(repo);
  // A real disallowed change: a new file at the repo root (outside "src").
  await writeFile(join(worktreePath, "root.txt"), "root change\n");
  // Plus an allowed change so the diff is non-empty within scope too.
  await writeFile(join(worktreePath, "src", "a.js"), "const a = 2;\n");
  seedTranscript(runDir, RUN_ID, disallowedPathEvents({
    repo, worktreePath, baseCommit, allowedPaths, verificationCommands,
    verificationUnavailableReason, verificationTimeoutMs,
  }));
  return { repo, baseCommit, runDir, worktreePath };
}

function backendFailureEvents({
  repo,
  worktreePath,
  baseCommit,
  reason = "backend_error",
  allowedPaths = ["src"],
  verificationCommands = ["npm test"],
  extraEvents = [],
  includeStopVerified = true,
  deliveryRequested = true,
  includeDeliveryContext = true,
}) {
  return [
    { type: "run.background_submitted", cwd: repo, deliveryRequested },
    {
      type: "run.started",
      backend: "test",
      cwd: repo,
      worktreePath,
      worktreeBranch: `wao/${RUN_ID}`,
      ...(includeDeliveryContext ? { delivery: {
        mode: "git_commit_v1",
        baseCommit,
        allowedPaths,
        verificationCommands,
      } } : {}),
    },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "running", reason: "spawned" },
    ...extraEvents,
    { type: "run.state_change", from: "running", to: "failed", reason },
    ...(includeStopVerified ? [{ type: "run.stop_verified", path: "_runCleanup" }] : []),
  ];
}

async function setupBackendFailureScenario({
  reason = "backend_error",
  extraEvents = [],
  includeStopVerified = true,
  deliveryRequested = true,
  includeDeliveryContext = true,
  privateRepo = false,
} = {}) {
  const { repo, baseCommit } = privateRepo ? await makeRepo("m124a-repo-") : await sharedBaseRepo();
  const runDir = await mkdtemp(join(tmpdir(), "m124a-runs-"));
  const worktreePath = privateRepo ? makeLinkedWorktree(repo) : addScenarioWorktree(repo);
  await writeFile(join(worktreePath, "src", "a.js"), "const a = 42;\n");
  seedTranscript(runDir, RUN_ID, backendFailureEvents({
    repo,
    worktreePath,
    baseCommit,
    reason,
    extraEvents,
    includeStopVerified,
    deliveryRequested,
    includeDeliveryContext,
  }));
  return { repo, baseCommit, runDir, worktreePath };
}

function readEvents(runDir, runId = RUN_ID) {
  return readTranscript(join(runDir, `${runId}.jsonl`));
}

test("M12-4A-RED-OK: backend-failed retained candidate is projected and repackaged without a model", async () => {
  for (const reason of ["backend_error", "backend_stream_ended"]) {
    const { repo, baseCommit, runDir } = await setupBackendFailureScenario({ reason });
    try {
      const before = await getRunDelivery({
        runId: RUN_ID,
        runDir,
        authorizedWorkspaceRoot: repo,
        computeInventoryFn: computeCandidateInventory,
      });
      assert.equal(before.terminalState, "failed");
      assert.equal(before.deliveryAvailable, false);
      assert.equal(before.deliveryFailure, null);
      assert.equal(before.candidateKind, "backend_failed");
      assert.deepEqual(before.candidateInventory.actualChangedPaths, ["src/a.js"]);
      assert.equal(before.candidateInventory.actualChangedTruncated, false);

      const result = await runDeliveryRepackage({
        runId: RUN_ID,
        runDir,
        allowedPaths: ["src"],
        authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      });
      assert.equal(result.recoveryKind, "backend_failed");
      assert.equal(result.verificationStatus, "passed");

      const retry = await runDeliveryRepackage({
        runId: RUN_ID,
        runDir,
        allowedPaths: ["src"],
        authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      });
      assert.equal(retry.deliveryCommit, result.deliveryCommit);
      assert.equal(retry.created, false);
      assert.equal(retry.verificationRecorded, false);
      assert.equal(retry.recoveryKind, "backend_failed");

      const events = await readEvents(runDir);
      const provenance = events.find((event) => event.type === "run.delivery_repackaged");
      assert.equal(provenance.recoveryKind, "backend_failed");
      assert.equal(events.filter((event) => event.type === "run.delivery_created").length, 1);
      assert.equal(events.filter((event) => event.type === "run.delivery_verification_passed").length, 1);
      assert.equal(events.filter(
        (event) => event.type === "run.state_change" && event.to === "failed",
      ).length, 1);

      const after = await getRunDelivery({
        runId: RUN_ID,
        runDir,
        authorizedWorkspaceRoot: repo,
        computeInventoryFn: computeCandidateInventory,
      });
      assert.equal(after.deliveryAvailable, true);
      assert.equal(after.deliveryRef.baseCommit, baseCommit);
      assert.equal(after.verification.status, "passed");

      const acceptance = await decideRunDelivery({
        runId: RUN_ID,
        runDir,
        decision: "accepted",
        reason: "backend recovery reviewed",
      });
      assert.equal(acceptance.accepted, true);
      const finalEvents = await readEvents(runDir);
      assert.equal(finalEvents.filter((event) => event.type === "run.delivery_accepted").length, 1);
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }
});

test("M12-4A-RED-GATES: backend candidate requires quiet stop, exact base, complete non-empty diff, and no conflicts", async () => {
  const cases = [
    {
      name: "missing stop_verified",
      setup: { includeStopVerified: false },
    },
    {
      name: "stop_unverified",
      setup: { extraEvents: [{ type: "run.stop_unverified", outcome: "still_running" }] },
    },
    {
      // M12-13: the durable isolation fact carries the flat top-level code the
      // system writes (runManager appends { code: "workdir_escape" }); the query
      // stays unambiguous and surfaces isolationFailure — and this run is NOT a
      // recovery candidate (candidateInventory stays null, repackage rejects).
      name: "isolation conflict",
      setup: { extraEvents: [{ type: "run.isolation_violation", code: "workdir_escape" }] },
    },
    {
      // M12-13: a violation WITHOUT a classifiable code is a malformed isolation
      // fact — the delivery view fails closed to ambiguous at the query
      // (identical to the malformed matrix in m12-13-isolation-failure IR-02).
      name: "malformed isolation violation (no code) → ambiguous",
      setup: { extraEvents: [{ type: "run.isolation_violation" }] },
      queryRejects: true,
    },
    {
      name: "failed scorecard",
      setup: { extraEvents: [{ type: "scorecard.checked", passed: false }] },
    },
    {
      name: "budget conflict",
      setup: { extraEvents: [{ type: "run.budget_exceeded" }] },
    },
    {
      name: "timeout conflict",
      setup: { extraEvents: [{ type: "run.timed_out" }] },
    },
    {
      name: "abort conflict",
      setup: { extraEvents: [{ type: "run.aborted" }] },
    },
    {
      name: "non-backend terminal reason",
      setup: { reason: "scorecard_fail" },
    },
    {
      name: "multiple terminal transitions",
      setup: {
        extraEvents: [{
          type: "run.state_change",
          from: "running",
          to: "failed",
          reason: "backend_error",
        }],
      },
    },
    {
      name: "delivery not requested",
      setup: { deliveryRequested: false, includeDeliveryContext: false },
    },
    {
      name: "existing Lead acceptance",
      setup: { extraEvents: [{ type: "run.delivery_accepted" }] },
      queryRejects: true,
    },
    {
      name: "existing Lead rejection",
      setup: { extraEvents: [{ type: "run.delivery_rejected" }] },
      queryRejects: true,
    },
    {
      name: "orphan recovery provenance",
      setup: {
        extraEvents: [{
          type: "run.delivery_repackaged",
          source: "packaged",
          recoveryKind: "backend_failed",
        }],
      },
    },
  ];

  for (const item of cases) {
    const { repo, runDir } = await setupBackendFailureScenario(item.setup);
    try {
      if (item.queryRejects) {
        await assert.rejects(() => getRunDelivery({
          runId: RUN_ID,
          runDir,
          authorizedWorkspaceRoot: repo,
          computeInventoryFn: computeCandidateInventory,
        }), /ambiguous/, item.name);
      } else {
        const view = await getRunDelivery({
          runId: RUN_ID,
          runDir,
          authorizedWorkspaceRoot: repo,
          computeInventoryFn: computeCandidateInventory,
        });
        assert.equal(view.candidateInventory ?? null, null, item.name);
        assert.equal(view.candidateKind ?? null, null, item.name);
      }
      await assert.rejects(
        () => runDeliveryRepackage({
          runId: RUN_ID,
          runDir,
          allowedPaths: ["src"],
          authorizedWorkspaceRoot: repo,
          resolveDeliveryCommitFn: resolveDeliveryCommit,
          verifyDeliveryFn: passedVerifier,
          computeInventoryFn: computeCandidateInventory,
        }),
        /runDeliveryRepackage/,
        item.name,
      );
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }

  const drift = await setupBackendFailureScenario();
  try {
    git(["commit", "--allow-empty", "-m", "advance"], drift.worktreePath);
    const view = await getRunDelivery({
      runId: RUN_ID,
      runDir: drift.runDir,
      authorizedWorkspaceRoot: drift.repo,
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(view.candidateInventory ?? null, null);
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID,
      runDir: drift.runDir,
      allowedPaths: ["src"],
      authorizedWorkspaceRoot: drift.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    }), /base|HEAD|candidate/i);
  } finally {
    await cleanupDir(drift.repo);
    await cleanupDir(drift.runDir);
  }

  const invalidInventory = await setupBackendFailureScenario();
  try {
    for (const inventory of [
      {
        originalAllowedPaths: ["src"],
        originalAllowedCount: 1,
        originalAllowedTruncated: false,
        actualChangedPaths: [],
        actualChangedCount: 0,
        actualChangedTruncated: false,
        disallowedPaths: [],
        disallowedCount: 0,
        disallowedTruncated: false,
      },
      {
        originalAllowedPaths: ["src"],
        originalAllowedCount: 1,
        originalAllowedTruncated: false,
        actualChangedPaths: ["src/a.js"],
        actualChangedCount: 257,
        actualChangedTruncated: true,
        disallowedPaths: [],
        disallowedCount: 0,
        disallowedTruncated: false,
      },
    ]) {
      const view = await getRunDelivery({
        runId: RUN_ID,
        runDir: invalidInventory.runDir,
        authorizedWorkspaceRoot: invalidInventory.repo,
        computeInventoryFn: () => inventory,
      });
      assert.equal(view.candidateInventory ?? null, null);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID,
        runDir: invalidInventory.runDir,
        allowedPaths: ["src"],
        authorizedWorkspaceRoot: invalidInventory.repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier,
        computeInventoryFn: () => inventory,
      }), /inventory|candidate/i);
    }
  } finally {
    await cleanupDir(invalidInventory.repo);
    await cleanupDir(invalidInventory.runDir);
  }
});

test("M12-4A-SCOPE: backend recovery never narrows original scope or omits an actual path", async () => {
  const narrowing = await setupBackendFailureScenario();
  try {
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID,
      runDir: narrowing.runDir,
      allowedPaths: ["src/other.js"],
      authorizedWorkspaceRoot: narrowing.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    }), /original|allowedPaths|scope/i);
  } finally {
    await cleanupDir(narrowing.repo);
    await cleanupDir(narrowing.runDir);
  }

  const nonCovering = await setupBackendFailureScenario();
  try {
    await writeFile(join(nonCovering.worktreePath, "root.txt"), "outside original scope\n");
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID,
      runDir: nonCovering.runDir,
      allowedPaths: ["src"],
      authorizedWorkspaceRoot: nonCovering.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    }), /cover|actual|allowedPaths/i);
  } finally {
    await cleanupDir(nonCovering.repo);
    await cleanupDir(nonCovering.runDir);
  }
});

// ============================================================
// Happy path: success + run_delivery becomes reviewable
// ============================================================

test("M12-1S2-OK: repackage succeeds, records provenance, run_delivery reviewable", async () => {
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    const result = await runDeliveryRepackage({
      runId: RUN_ID,
      runDir,
      allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    });

    // Canonical delivery commit, recovered/packaged source.
    assert.ok(result.deliveryCommit, "deliveryCommit present");
    assert.match(result.deliveryCommit, /^[0-9a-f]{40}$/, "canonical 40-hex");
    assert.equal(result.verificationStatus, "passed");
    assert.equal(result.source, "packaged");
    assert.equal(result.created, true);
    assert.equal(result.verificationRecorded, true);

    // Exactly one delivery_created + one recovery provenance + one verification.
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_repackaged").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);

    // The recovery provenance binds the unique DeliveryRef + approved scope.
    const provenance = events.find((e) => e.type === "run.delivery_repackaged");
    assert.equal(provenance.delivery.deliveryCommit, result.deliveryCommit);
    assert.deepEqual(provenance.approvedAllowedPaths, ["root.txt", "src"]);

    // Verification config reused value-for-value from the original run.started.
    const created = events.find((e) => e.type === "run.delivery_created");
    assert.deepEqual(created.delivery.verification.commands, ["npm test"]);

    // The original terminal failed is NOT rewritten to completed.
    const view = await getRunDelivery({ runId: RUN_ID, runDir, authorizedWorkspaceRoot: repo });
    assert.equal(view.terminalState, "failed");
    assert.equal(view.deliveryAvailable, true);
    assert.equal(view.verification.status, "passed");

    // run_delivery projects reviewable via the readiness handshake.
    const readiness = await getRunDeliveryReadiness({
      runId: RUN_ID, runDir, waitMs: 1000, authorizedWorkspaceRoot: repo,
    });
    assert.equal(readiness.readiness, "reviewable");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("第 260 批: 重新打包与派发同一条 allowedPaths 校验——目录条目与尾斜杠写法都接受", async () => {
  for (const { dirEntry, expected } of [
    { dirEntry: "tests", expected: ["root.txt", "src", "tests"] },
    { dirEntry: "tests/", expected: ["root.txt", "src", "tests"] },
    // 反斜杠写法与派发一致：归一到正斜杠后照常接受（精确文件条目）。
    { dirEntry: "tests\\added.test.js", expected: ["root.txt", "src", "tests/added.test.js"] },
  ]) {
    const { repo, runDir, worktreePath } = await setupDisallowedScenario();
    try {
      await mkdir(join(worktreePath, "tests"), { recursive: true });
      await writeFile(join(worktreePath, "tests", "added.test.js"), "test\n");
      const result = await runDeliveryRepackage({
        runId: RUN_ID,
        runDir,
        // 与派发同一形状：目录条目 + 尾斜杠 + 反斜杠归一化。
        allowedPaths: ["src", "root.txt", dirEntry],
        authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      });
      assert.equal(result.created, true, `写法 ${JSON.stringify(dirEntry)} 照常受理`);
      const events = await readEvents(runDir);
      const provenance = events.find((e) => e.type === "run.delivery_repackaged");
      assert.deepEqual(provenance.approvedAllowedPaths, expected,
        "持久化合同是归一化后的正斜杠形状");
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }
});

test("第 260 批续修 1: 重新打包用派发入口的完整校验——通配符与控制字符都拒，且零副作用", async () => {
  const barred = [
    "tests/**", // 通配符（派发入口也拒）
    "tests/a?.test.js", // ? 通配符
    "tests/bad\u007f.test.js", // DEL 控制字符
  ];
  for (const entry of barred) {
    const { repo, runDir } = await setupDisallowedScenario();
    try {
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID,
        runDir,
        allowedPaths: ["src", "root.txt", entry],
        authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), (err) => err instanceof RepackageRejectionError && err.code === "malformed_input",
      `条目 ${JSON.stringify(entry)} 必须拒绝`);
      const events = await readEvents(runDir);
      assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 0,
        "拒绝发生在任何打包副作用之前");
    } finally {
      await cleanupDir(repo);
      await cleanupDir(runDir);
    }
  }
  // 派发入口同一条完整校验：DEL 也在合同校验里被拒（两侧一致，不是只在一侧拦）。
  assert.throws(
    () => prepareDeliveryRequest({ allowedPaths: ["src", "bad\u007f.js"], verificationUnavailableReason: "x" }),
    (err) => err instanceof DeliveryError && (err.deliveryCode ?? err.code) === "invalid_allowed_paths",
  );
});

test("M12-1S2-OK-REAL: real verifier kernel classifies a passing command as passed", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    const runCommand = async () => ({
      exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdoutBytes: 0, stderrBytes: 0,
    });
    const result = await runDeliveryRepackage({
      runId: RUN_ID,
      runDir,
      allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: realVerifierWith(runCommand),
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.verificationStatus, "passed");
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Recovery accept chain (contract #8)
// ============================================================

test("M12-1S2-ACCEPT: Lead accept succeeds only on the strict recovery chain", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    // Recovery accept: terminal=failed + disallowed_path + provenance + passed.
    const accept = await decideRunDelivery({
      runId: RUN_ID, runDir, decision: "accepted", reason: "recovery verified",
    });
    assert.equal(accept.accepted, true);
    assert.equal(accept.event.type, "run.delivery_accepted");
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-ACCEPT-DENY: accept rejected when verification not passed", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: failedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    await assert.rejects(() => decideRunDelivery({
      runId: RUN_ID, runDir, decision: "accepted", reason: "nope",
    }), /must be passed/);
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-ACCEPT-DENY-NO-PROVENANCE: accept rejected without recovery provenance", async () => {
  // A normal failed run with a NON-disallowed failure code has no recovery path.
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    // Rewrite the transcript so the failure is empty_diff (not disallowed_path),
    // and seed a synthetic delivery_created+verification_passed so facts validate
    // — but with NO recovery provenance. Accept must be rejected.
    const fakeCommit = "c".repeat(40);
    const fakeBase = "b".repeat(40);
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
      baseCommit: fakeBase, deliveryCommit: fakeCommit, branch: `wao/${RUN_ID}`,
      worktreePath, changedFiles: ["src/a.js"],
      verification: { status: "passed", commands: ["npm test"], verifiedCommit: fakeCommit, results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    seedTranscript(runDir, RUN_ID, [
      { type: "run.background_submitted", cwd: repo, deliveryRequested: true },
      { type: "run.started", backend: "test", cwd: repo, worktreePath,
        delivery: { mode: "git_commit_v1", baseCommit: fakeBase, allowedPaths: ["src"], verificationCommands: ["npm test"] } },
      { type: "run.state_change", from: null, to: "failed", reason: "empty_diff" },
      { type: "run.delivery_created", delivery: ref },
      { type: "run.delivery_verification_passed", delivery: ref },
    ]);
    await assert.rejects(() => decideRunDelivery({
      runId: RUN_ID, runDir, decision: "accepted", reason: "x",
    }), /completed|recovery/);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// 决定 0101：原始合同声明 verificationUnavailableReason 的恢复场景。重打包后
// 验证为 unavailable（真实验证器对空命令短路，不跑任何命令），accept 在
// provenance + 谓词齐备时成功；run 的终态 failed 不被改写。
test("决定 0101-RECOVER: repackage with a declared-unavailable verification accepts on the recovery chain", async () => {
  const { repo, runDir } = await setupDisallowedScenario({
    verificationCommands: null,
    verificationUnavailableReason: "docs-only change; nothing runnable",
  });
  try {
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      // 真实验证器核对已提交 ref 后对"空命令 + 非空理由"短路为 unavailable；
      // 任何命令执行都是契约违反。
      verifyDeliveryFn: realVerifierWith(async () => { throw new Error("must not run: declared unverifiable"); }),
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.verificationStatus, "unavailable");
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_unavailable").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_repackaged").length, 1, "recovery provenance present");
    const created = events.find((e) => e.type === "run.delivery_created");
    assert.deepEqual(created.delivery.verification.commands, []);
    assert.equal(created.delivery.verification.unavailableReason, "docs-only change; nothing runnable");

    const accept = await decideRunDelivery({
      runId: RUN_ID, runDir, decision: "accepted", reason: "manually reviewed; docs-only",
    });
    assert.equal(accept.accepted, true);
    assert.equal(accept.event.type, "run.delivery_accepted");
    assert.equal(accept.event.delivery.verification.status, "unavailable", "accepted snapshot declares unavailable");

    // run 的终态 failed 照旧不被改写。
    const view = await getRunDelivery({ runId: RUN_ID, runDir, authorizedWorkspaceRoot: repo });
    assert.equal(view.terminalState, "failed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// 决定 0101 负向：没有 provenance 时，声明无可跑验证的交付照旧拒绝恢复 accept。
test("决定 0101-RECOVER-DENY: declared-unverifiable accept still refused without recovery provenance", async () => {
  const { repo, runDir, worktreePath } = await setupDisallowedScenario({
    verificationCommands: null,
    verificationUnavailableReason: "docs-only change; nothing runnable",
  });
  try {
    // 重新 seed：终态 failed + created 声明 + 原始 unavailable，但无
    // run.delivery_repackaged provenance —— accept 必须照旧拒绝。
    const fakeCommit = "c".repeat(40);
    const fakeBase = "b".repeat(40);
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
      baseCommit: fakeBase, deliveryCommit: fakeCommit, branch: `wao/${RUN_ID}`,
      worktreePath, changedFiles: ["src/a.js"],
      verification: { status: "unavailable", unavailableReason: "docs-only change; nothing runnable", commands: [], verifiedCommit: fakeCommit, results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    seedTranscript(runDir, RUN_ID, [
      { type: "run.background_submitted", cwd: repo, deliveryRequested: true },
      { type: "run.started", backend: "test", cwd: repo, worktreePath,
        delivery: { mode: "git_commit_v1", baseCommit: fakeBase, allowedPaths: ["src"], verificationUnavailableReason: "docs-only change; nothing runnable" } },
      { type: "run.state_change", from: null, to: "failed", reason: "empty_diff" },
      { type: "run.delivery_created", delivery: ref },
      { type: "run.delivery_verification_unavailable", delivery: ref },
    ]);
    await assert.rejects(() => decideRunDelivery({
      runId: RUN_ID, runDir, decision: "accepted", reason: "x",
    }), /completed|recovery/);
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// 决定 0101 第 2 条：恢复资格只看原始验证，不看 effective。原始 failed 的恢复交付即使
// 之后 reverify passed，accept 照旧拒绝（终态 failed，又不是 recovery accept）。
test("决定 0101-RECOVER-ORIGINAL-ONLY: a recovery delivery whose original verification failed stays refused after a passing reverify", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: failedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    await runDeliveryReverify({
      runId: RUN_ID, runDir, authorizedWorkspaceRoot: repo, reason: "tooling_invalid",
      verifyDeliveryFn: passedVerifier,
    });
    const facts = validateDeliveryFacts(await readEvents(runDir), { expectedRunId: RUN_ID, allowVerificationPending: true });
    assert.equal(facts.verificationStatus, "failed", "the original verification stays failed");
    assert.equal(facts.effectiveVerificationStatus, "passed", "the reverify chain passed");
    assert.equal(facts.recoveryAcceptable, false, "recovery eligibility reads the original status only");
    await assert.rejects(() => decideRunDelivery({
      runId: RUN_ID, runDir, decision: "accepted", reason: "reverify passed",
    }), /run terminal state is failed/);
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Verification failed/unavailable stays reviewable; never auto-reject (#9)
// ============================================================

test("M12-1S2-VERIFY-FAILED: failed verification is reviewable; Lead may reject", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: failedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.verificationStatus, "failed");
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_failed").length, 1);
    // No automatic decision recorded.
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected").length, 0);
    // Still reviewable; Lead may reject.
    const readiness = await getRunDeliveryReadiness({
      runId: RUN_ID, runDir, waitMs: 1000, authorizedWorkspaceRoot: repo,
    });
    assert.equal(readiness.readiness, "reviewable");
    const reject = await decideRunDelivery({
      runId: RUN_ID, runDir, decision: "rejected", reason: "bad",
    });
    assert.equal(reject.accepted, true);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Crash recovery: branch moved but created-append failed (#6)
// ============================================================

test("M12-1S2-CRASH-CREATED: retry recovers the SAME commit from Git exact objects", async () => {
  const { repo, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    // First call: packaging moves the branch, but the created-append throws.
    let failCreated = true;
    const failingFactory = async (filePath, context) => {
      const t = new JsonlTranscript(filePath, context);
      const orig = t.tryAppendRepackageCreated.bind(t);
      t.tryAppendRepackageCreated = async (input) => {
        if (failCreated) { failCreated = false; throw new Error("disk full"); }
        return orig(input);
      };
      return t;
    };
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      transcriptFactory: failingFactory,
    }), /disk full/);

    // The branch MOVED to the delivery commit, but no delivery_created event.
    const movedCommit = git(["rev-parse", "HEAD"], worktreePath);
    assert.notEqual(movedCommit, git(["rev-parse", "HEAD^"], worktreePath));
    let events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 0);

    // Second call (normal): recover the SAME commit, do NOT re-package / lose it.
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.deliveryCommit, movedCommit, "recovered the exact same commit");
    assert.equal(result.source, "recovered");
    assert.equal(result.created, true);

    // Still exactly one commit in base..HEAD (no second delivery commit).
    assert.equal(git(["rev-list", "--count", `${git(["rev-parse", "HEAD^"], worktreePath)}..HEAD`], worktreePath), "1");

    events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// created persisted but verify throws / append fails (#7)
// ============================================================

test("M12-1S2-CREATED-VERIFY-THROWS: retry does NOT re-package after created persisted", async () => {
  const { repo, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    // First call: created appended, but the verifier throws.
    let verifyCalls = 0;
    const throwingVerifier = async (ref) => { verifyCalls += 1; throw new Error("verify boom"); };
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: throwingVerifier, computeInventoryFn: computeCandidateInventory,
    }), /verify boom/);

    const commitAfterFirst = git(["rev-parse", "HEAD"], worktreePath);
    let events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "created persisted");
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 0);

    // Second call: must NOT re-package (same commit), just verify + record outcome.
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.deliveryCommit, commitAfterFirst, "no second delivery commit");
    assert.equal(result.created, false, "created already existed");

    events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "still exactly one created");
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// 第 90 批：同一条"created 已落、验证抛错 → 重试只补验证结果、不重新打包"的
// 契约对另两类恢复候选（backend_failed / process_missing）同样成立——沿上面的
// M12-1S2-CREATED-VERIFY-THROWS 形状，输入照 TD-231 循环（td231Input +
// allowedPaths ["src"]；process_missing 另带进程探针三桩）。

test("M12-1S2-CREATED-VERIFY-THROWS-BACKEND: backend_failed retry does NOT re-package after created persisted", async () => {
  const { repo, runDir, worktreePath } = await setupBackendFailureScenario();
  try {
    // First call: created appended, but the verifier throws.
    const throwingVerifier = async () => { throw new Error("verify boom"); };
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: throwingVerifier, computeInventoryFn: computeCandidateInventory,
    }), /verify boom/);

    const commitAfterFirst = git(["rev-parse", "HEAD"], worktreePath);
    let events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "created persisted");
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 0);

    // Second call: must NOT re-package (same commit), just verify + record outcome.
    // A re-run of packaging could land on the same commit (recover branch, or an
    // identical commit-tree within the same second), so count the packaging and
    // inventory calls instead of trusting HEAD alone.
    let packagingCalls = 0;
    let inventoryCalls = 0;
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src"],
      authorizedWorkspaceRoot: repo,
      resolveDeliveryCommitFn: (ctx) => { packagingCalls += 1; return resolveDeliveryCommit(ctx); },
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: (...a) => { inventoryCalls += 1; return computeCandidateInventory(...a); },
    });
    assert.equal(packagingCalls, 0, "retry does not package again");
    assert.equal(inventoryCalls, 0, "retry does not recompute the inventory");
    assert.equal(result.deliveryCommit, commitAfterFirst, "no second delivery commit");
    assert.equal(git(["rev-parse", "HEAD"], worktreePath), commitAfterFirst);
    assert.equal(result.created, false, "created already existed");

    events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "still exactly one created");
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
    const provenance = events.filter((e) => e.type === "run.delivery_repackaged");
    assert.equal(provenance.length, 1);
    assert.equal(provenance[0].recoveryKind, "backend_failed", "recoveryKind unchanged");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-CREATED-VERIFY-THROWS-ORPHAN: process_missing retry does NOT re-package after created persisted", async () => {
  const { repo, runDir, worktreePath } = await setupOrphanScenario("m12s2-orphan-");
  const orphanInput = {
    nowFn: NOW, isAliveFn: deadProbe, ownerLeaseReader: missingLease,
  };
  try {
    // First call: settled the orphan (confirmation + terminal failed), appended
    // created — then the verifier throws.
    const throwingVerifier = async () => { throw new Error("verify boom"); };
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: throwingVerifier, computeInventoryFn: computeCandidateInventory,
      ...orphanInput,
    }), /verify boom/);

    const commitAfterFirst = git(["rev-parse", "HEAD"], worktreePath);
    let events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "created persisted");
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 0);
    assert.equal(events.filter((e) => e.type === "run.process_missing_confirmed").length, 1, "settled exactly once");
    assert.equal(events.filter((e) => e.type === "run.state_change" && e.to === "failed").length, 1, "terminal exactly once");

    // Second call: must NOT re-settle and NOT re-package (same commit). Count the
    // packaging and inventory calls — HEAD alone cannot tell a skip from a re-run.
    let packagingCalls = 0;
    let inventoryCalls = 0;
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src"],
      authorizedWorkspaceRoot: repo,
      resolveDeliveryCommitFn: (ctx) => { packagingCalls += 1; return resolveDeliveryCommit(ctx); },
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: (...a) => { inventoryCalls += 1; return computeCandidateInventory(...a); },
      ...orphanInput,
    });
    assert.equal(packagingCalls, 0, "retry does not package again");
    assert.equal(inventoryCalls, 0, "retry does not recompute the inventory");
    assert.equal(result.deliveryCommit, commitAfterFirst, "no second delivery commit");
    assert.equal(git(["rev-parse", "HEAD"], worktreePath), commitAfterFirst);
    assert.equal(result.created, false, "created already existed");

    events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "still exactly one created");
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
    const provenance = events.filter((e) => e.type === "run.delivery_repackaged");
    assert.equal(provenance.length, 1);
    assert.equal(provenance[0].recoveryKind, "process_missing", "recoveryKind unchanged");
    assert.equal(events.filter((e) => e.type === "run.process_missing_confirmed").length, 1, "retry does not re-settle");
    assert.equal(events.filter((e) => e.type === "run.state_change" && e.to === "failed").length, 1, "retry does not re-transition");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("TD-377: 非终态 process_missing 结算写终态带 expectedLastSeq；证明后被续跑认领先行 → 拒绝且不写终态", async () => {
  {
    const { repo, runDir } = await setupOrphanScenario("td377-orphan-");
    try {
      const beforeSettle = await readEvents(runDir);
      const expectedLastSeq = Math.max(...beforeSettle.map((e) => e.seq));
      const seen = [];
      const recordingFactory = async (filePath, context) => {
        const t = new JsonlTranscript(filePath, context);
        const real = t.transitionState.bind(t);
        t.transitionState = async (from, to, reason, options) => {
          seen.push({ from, to, reason, options: { ...options }, initialSeq: context.initialSeq });
          return real(from, to, reason, options);
        };
        return t;
      };
      const result = await runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
        nowFn: NOW, isAliveFn: deadProbe, ownerLeaseReader: missingLease,
        transcriptFactory: recordingFactory,
      });
      assert.equal(result.recoveryKind, "process_missing");
      const settlement = seen.find((s) => s.to === "failed");
      assert.ok(settlement, "非终态路径确实写了终态");
      assert.equal(settlement.reason, "process_missing");
      assert.equal(settlement.options.expectedLastSeq, expectedLastSeq,
        "写终态带证明开始时读到的最后 seq");
      assert.equal(settlement.initialSeq, expectedLastSeq, "与 transcript 构造的 initialSeq 同值");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 证明开始之后、锁内写入之前，一次续跑认领落盘 → expectedLastSeq 不符 →
  // 不写终态、不打包，按既有并发终态不可恢复拒绝。
  {
    const { repo, runDir } = await setupOrphanScenario("td377-orphan-race-");
    try {
      let injected = false;
      const racingFactory = async (filePath, context) => {
        const t = new JsonlTranscript(filePath, context);
        const real = t.transitionState.bind(t);
        t.transitionState = async (from, to, reason, options) => {
          if (!injected && to === "failed") {
            injected = true;
            const writer = new JsonlTranscript(filePath, {
              runId: RUN_ID, agentId: AGENT_ID, initialSeq: options?.expectedLastSeq ?? 0,
            });
            await writer.transitionState("running", "submitted", "resume_claimed");
          }
          return real(from, to, reason, options);
        };
        return t;
      };
      const codeAndMessage = (err) => err instanceof RepackageRejectionError
        && err.code === "concurrent_terminal_ineligible"
        && /the transcript changed after the proof began/.test(err.message);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
        nowFn: NOW, isAliveFn: deadProbe, ownerLeaseReader: missingLease,
        transcriptFactory: racingFactory,
      }), codeAndMessage, "码不变；文字如实说转录变了（不是并发终态）");
      assert.equal(injected, true, "夹具：认领在结算写入前落盘");
      const after = await readEvents(runDir);
      assert.equal(after.some((e) => e.type === "run.state_change" && e.to === "failed"), false,
        "证明作废 → 不写终态");
      assert.ok(after.some((e) => e.type === "run.state_change_rejected"
        && e.reason === "observed_seq_changed"), "拒绝审计落盘");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 对照：锁内确实已有不可恢复的终态——用**真实** transitionState 让并发完成赢下
  // （不是桩），拒因文案必须说终态。
  {
    const { repo, runDir } = await setupOrphanScenario("td377-orphan-terminal-");
    try {
      const terminalFactory = async (filePath, context) => {
        const t = new JsonlTranscript(filePath, context);
        const real = t.transitionState.bind(t);
        let raced = false;
        t.transitionState = async (from, to, reason, options) => {
          if (!raced) {
            raced = true;
            const winner = new JsonlTranscript(filePath, { runId: RUN_ID, agentId: AGENT_ID });
            const won = await winner.transitionState("running", "completed", "concurrent_winner");
            assert.equal(won.accepted, true, "夹具：真实并发终态赢下");
          }
          return real(from, to, reason, options);
        };
        return t;
      };
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
        nowFn: NOW, isAliveFn: deadProbe, ownerLeaseReader: missingLease,
        transcriptFactory: terminalFactory,
      }), (err) => err instanceof RepackageRejectionError
        && err.code === "concurrent_terminal_ineligible"
        && /a concurrent terminal state is not recovery-eligible/.test(err.message),
      "重读后已是终态 → 说终态（不是'转录变了'）");
      const after = await readEvents(runDir);
      assert.equal(after.filter((e) => e.type === "run.state_change" && e.to === "completed").length, 1,
        "真实的并发终态在案");
      assert.equal(after.some((e) => e.type === "run.state_change" && e.to === "failed"), false,
        "输家不写 failed 终态");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }
});

test("M12-1S2-VERIFY-APPEND-FAIL: retry records outcome without re-packaging; exactly one outcome", async () => {
  const { repo, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    let failOutcome = true;
    const failingFactory = async (filePath, context) => {
      const t = new JsonlTranscript(filePath, context);
      const orig = t.tryAppendRepackageVerification.bind(t);
      t.tryAppendRepackageVerification = async (input) => {
        if (failOutcome) { failOutcome = false; throw new Error("append boom"); }
        return orig(input);
      };
      return t;
    };
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      transcriptFactory: failingFactory,
    }), /append boom/);

    const commitAfterFirst = git(["rev-parse", "HEAD"], worktreePath);
    let events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 0);

    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.deliveryCommit, commitAfterFirst, "no re-package");
    events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1, "exactly one outcome");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// No long lock: a slow package/verify probe does not block transcript append (#5)
// ============================================================

test("M12-1S2-NO-LONG-LOCK: slow packaging probe does not hold the transcript append lock", async () => {
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    let releasePackaging;
    let packagingEntered = false;
    const slowResolve = async (input) => {
      packagingEntered = true;
      await new Promise((res) => { releasePackaging = res; });
      return resolveDeliveryCommit(input);
    };
    const repackageP = runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: slowResolve,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    // Wait until packaging has entered (it now represents a >30s hold via the
    // controlled promise — no real wall-clock wait required).
    for (let i = 0; i < 200 && !packagingEntered; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(packagingEntered, true, "packaging entered");

    // While packaging is pending, an ordinary transcript append must complete
    // immediately — proving the append lock is NOT held during packaging.
    // 测试刻意写的合成探测事件（登记表只收生产事件类型；在此点名豁免）。
    const sideTranscript = new JsonlTranscript(join(runDir, `${RUN_ID}.jsonl`), {
      runId: RUN_ID, agentId: "side", syntheticEventTypes: ["run.note"],
    });
    let sideAppendDone = false;
    await Promise.race([
      (async () => { await sideTranscript.append("run.note", { probe: "side" }); sideAppendDone = true; })(),
      new Promise((_, rej) => setTimeout(() => rej(new Error("append blocked >2s")), 2000)),
    ]);
    assert.equal(sideAppendDone, true, "side append completed while packaging pending");

    // Release packaging and let the repackage finish.
    releasePackaging();
    await repackageP;
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Concurrency: same input → exactly one created + one outcome (#4)
// ============================================================

test("M12-1S2-CONC-SAME: two concurrent same-input repackages yield exactly one created + outcome", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    // Inject a deterministic resolver/verifier so the two calls converge on the
    // same ref without real concurrent-Git corruption in one worktree.
    const fakeCommit = "d".repeat(40);
    const fakeRef = {
      schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
      baseCommit: "b".repeat(40), deliveryCommit: fakeCommit, branch: `wao/${RUN_ID}`,
      worktreePath: "/fake", changedFiles: ["root.txt", "src/a.js"],
      verification: { status: "pending", commands: ["npm test"] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    let resolveCalls = 0;
    const fakeResolve = async () => ({
      ref: fakeRef,
      source: resolveCalls++ === 0 ? "packaged" : "recovered",
    });
    let verifyCalls = 0;
    const fakeVerify = async () => {
      const call = verifyCalls++;
      if (call > 0) await new Promise((resolve) => setTimeout(resolve, 40));
      const outcome = call === 0 ? "passed" : "failed";
      return {
        delivery: {
          ...fakeRef,
          verification: {
            ...fakeRef.verification,
            status: outcome,
            verifiedCommit: fakeCommit,
            results: [],
          },
        },
        outcome,
      };
    };

    const results = await Promise.all([
      runDeliveryRepackage({ runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: fakeResolve, verifyDeliveryFn: fakeVerify, computeInventoryFn: computeCandidateInventory }),
      runDeliveryRepackage({ runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: fakeResolve, verifyDeliveryFn: fakeVerify, computeInventoryFn: computeCandidateInventory }),
    ]);
    const created = results.filter((r) => r.created).length;
    const recorded = results.filter((r) => r.verificationRecorded).length;
    assert.equal(created, 1, "exactly one created");
    assert.equal(recorded, 1, "exactly one outcome recorded");
    assert.deepEqual(results.map((r) => r.verificationStatus), ["passed", "passed"]);
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
    const provenance = events.filter((e) => e.type === "run.delivery_repackaged");
    assert.equal(provenance.length, 1, "exactly one provenance");
    assert.ok(
      provenance[0].source === "packaged" || provenance[0].source === "recovered",
      "persisted source is closed-set",
    );
    assert.deepEqual(
      results.map((r) => r.source),
      [provenance[0].source, provenance[0].source],
      "both callers return the persisted winning source",
    );
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Different allowedPaths competing requests never overwrite (#4)
// ============================================================

test("M12-1S2-CONC-DIFF-SCOPE: a later different-scope repackage yields to the existing delivery", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    const first = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    // A second repackage with a DIFFERENT (but still-valid) scope must not
    // overwrite the first: it yields to the existing delivery commit.
    const second = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["root.txt", "src", "docs"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(second.deliveryCommit, first.deliveryCommit, "same commit, no overwrite");
    assert.equal(second.created, false, "second yielded to existing created");
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1, "still one created");
    assert.equal(events.filter((e) => e.type === "run.delivery_repackaged").length, 1, "still one provenance");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-RETRY-SCOPE: an idempotent retry must still cover the existing delivery", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    const before = await readEvents(runDir);
    await assert.rejects(
      () => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"],
        authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      }),
      (err) => err instanceof RepackageRejectionError && err.code === "scope_violation",
    );
    // TD-226: the ONLY transcript delta is exactly one bounded rejection audit
    // event — no created/outcome/provenance/state mutation.
    const after = await readEvents(runDir);
    assert.equal(after.length, before.length + 1, "exactly one appended event");
    const audit = after[after.length - 1];
    assert.equal(audit.type, "run.delivery_repackage_rejected");
    assert.equal(audit.rejectionReason, "scope_violation");
    assert.equal(audit.runId, RUN_ID);
    assert.deepEqual(Object.keys(audit).filter((k) => !["ts", "seq", "runId", "agentId", "type"].includes(k)), ["rejectionReason"], "bounded payload");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-RECOVERY-SCOPE: recovery re-proves committed paths against the current Lead scope", async () => {
  const { repo, worktreePath, baseCommit, runDir } = await setupDisallowedScenario();
  try {
    await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.throws(
      () => resolveDeliveryCommit({
        runId: RUN_ID,
        worktreePath,
        baseCommit,
        isolation: { type: "worktree", strategy: "persistent" },
        allowedPaths: ["src"],
        verificationCommands: ["npm test"],
      }),
      /outside allowedPaths|disallowed/i,
    );
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Fail-closed: every precondition violation rejects (#1, #2, #10)
// ============================================================

test("M12-1S2-FAIL-CLOSED: precondition violations reject without mutating the transcript", async () => {
  // foreign runId / cross-workspace: run ownership belongs to a different repo.
  const { repo, runDir } = await setupDisallowedScenario();
  const otherRepo = await makeRepo("m12s2-other-");
  try {
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: otherRepo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    }), /workspace|ownership|mismatch/i);
    // No delivery_created appended for the failed precondition.
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 0);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
    await cleanupDir(otherRepo);
  }
});

test("M12-1S2-FAIL-CLOSED-PATHS: malformed / non-superset / non-covering allowedPaths reject", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    // Malformed path (traversal).
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["../evil"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    }));
    // Does NOT include the original scope (drops "src").
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    }), /original|include|scope|cover/i);
    // Does NOT cover an actual changed path (root.txt left uncovered).
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    }), /cover|actual|scope/i);
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 0);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-FAIL-CLOSED-STATE: terminal/non-disallowed/decided/not-requested all reject", async () => {
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    const base = (extra) => disallowedPathEvents({
      repo, worktreePath, baseCommit, allowedPaths: ["src"], verificationCommands: ["npm test"],
    }).concat(extra);

    // terminal completed (not failed).
    seedTranscript(runDir, "run_completed1", base([{ type: "run.state_change", from: "running", to: "completed", reason: "done" }]).map((e) => e.type === "run.state_change" && e.to === "failed" ? { ...e, to: "completed", reason: "done" } : e).map((e, i) => ({ ...e, runId: "run_completed1", seq: i + 1 })));
    await assert.rejects(() => runDeliveryRepackage({ runId: "run_completed1", runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory }));

    // non-disallowed failure code.
    seedTranscript(runDir, "run_emptydiff1", disallowedPathEvents({ repo, worktreePath, baseCommit, allowedPaths: ["src"], verificationCommands: ["npm test"], deliveryCode: "empty_diff" }).map((e, i) => ({ ...e, runId: "run_emptydiff1", seq: i + 1 })));
    await assert.rejects(() => runDeliveryRepackage({ runId: "run_emptydiff1", runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory }));

    // already decided.
    const decidedRef = { schemaVersion: 1, kind: "git_commit", runId: "run_decided1", baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40), branch: "wao/run_decided1", worktreePath, changedFiles: ["src/a.js"], verification: { status: "passed", commands: ["npm test"], verifiedCommit: "d".repeat(40), results: [] }, acceptance: { status: "rejected", reviewerType: "lead_agent" }, integration: { status: "pending", targetCommit: null } };
    seedTranscript(runDir, "run_decided1", disallowedPathEvents({ repo, worktreePath, baseCommit, allowedPaths: ["src"], verificationCommands: ["npm test"] }).concat([
      { type: "run.delivery_created", delivery: decidedRef },
      { type: "run.delivery_repackaged", delivery: decidedRef, approvedAllowedPaths: ["src", "root.txt"], source: "packaged" },
      { type: "run.delivery_verification_passed", delivery: decidedRef },
      { type: "run.delivery_rejected", delivery: decidedRef, deliveryCommit: decidedRef.deliveryCommit, reason: "no" },
    ]).map((e, i) => ({ ...e, runId: "run_decided1", seq: i + 1 })));
    await assert.rejects(() => runDeliveryRepackage({ runId: "run_decided1", runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory }));
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-FAIL-CLOSED-ORPHAN: verification without created rejects before transcript mutation", async () => {
  const { repo, worktreePath, baseCommit, runDir } = await setupDisallowedScenario();
  try {
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
      baseCommit, deliveryCommit: "d".repeat(40), branch: `wao/${RUN_ID}`,
      worktreePath, changedFiles: ["src/a.js"],
      verification: { status: "failed", commands: ["npm test"], verifiedCommit: "d".repeat(40), results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    const filePath = join(runDir, `${RUN_ID}.jsonl`);
    const t = new JsonlTranscript(filePath, { runId: RUN_ID, agentId: AGENT_ID });
    await t.append("run.delivery_verification_failed", { delivery: ref });
    const before = await readEvents(runDir);
    await assert.rejects(
      () => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["root.txt", "src"],
        authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
        verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      }),
      (err) => err instanceof RepackageRejectionError && err.code === "durable_chain_inconsistent",
    );
    // TD-226: exactly one bounded rejection audit event, no other mutation.
    const after = await readEvents(runDir);
    assert.equal(after.length, before.length + 1);
    assert.equal(after[after.length - 1].type, "run.delivery_repackage_rejected");
    assert.equal(after[after.length - 1].rejectionReason, "durable_chain_inconsistent");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-1S2-FAIL-CLOSED-INVENTORY: empty/partial/truncated inventory rejects", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    // null inventory (read failure).
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: async () => null,
    }), /inventory/i);
    // empty actual changed paths.
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: async () => ({ originalAllowedPaths: ["src/a.js"], originalAllowedCount: 1, originalAllowedTruncated: false, actualChangedPaths: [], actualChangedCount: 0, actualChangedTruncated: false, disallowedPaths: [], disallowedCount: 0, disallowedTruncated: false }),
    }), /inventory|empty/i);
    // truncated inventory.
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier,
      computeInventoryFn: async () => ({ originalAllowedPaths: ["src/a.js"], originalAllowedCount: 1, originalAllowedTruncated: false, actualChangedPaths: ["src/a.js"], actualChangedCount: 300, actualChangedTruncated: true, disallowedPaths: ["root.txt"], disallowedCount: 1, disallowedTruncated: false }),
    }), /inventory|truncat/i);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// Idempotent re-entry: a full retry returns the same essential result (#4)
// ============================================================

test("M12-1S2-IDEMPOTENT: retrying a completed repackage yields the same delivery + outcome", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    const first = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    const second = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(second.deliveryCommit, first.deliveryCommit);
    assert.equal(second.verificationStatus, first.verificationStatus);
    assert.equal(second.created, false);
    assert.equal(second.verificationRecorded, false);
    const events = await readEvents(runDir);
    assert.equal(events.filter((e) => e.type === "run.delivery_created").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_verification_passed").length, 1);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// M12-13: the ORIGINAL per-command execution budget must survive
// reconstruction and reach the verifier (Problem A). Absent stays zero-drift;
// present-but-malformed fails closed before any side effect.
// ============================================================

test("M12-13-REPKG-TIMEOUT-OK: a valid long persisted verificationTimeoutMs is preserved through reconstruction, the repackage-created ref, and the verifier call", async () => {
  const { repo, runDir } = await setupDisallowedScenario({
    // A Lead-declared long per-command budget (10 min) that would otherwise drift
    // to the 300000 default if dropped during reconstruction.
    verificationTimeoutMs: 600000,
  });
  try {
    const verifyCalls = [];
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: async (ref, opts) => {
        verifyCalls.push({ ref, opts });
        return {
          delivery: {
            ...ref,
            verification: {
              ...ref.verification,
              status: "passed",
              verifiedCommit: ref.deliveryCommit,
              results: [],
            },
          },
          outcome: "passed",
        };
      },
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.verificationStatus, "passed");

    // The verifier received the ORIGINAL declared per-command budget — NOT the
    // 300000 default.
    assert.equal(verifyCalls.length, 1, "verifier called exactly once");
    assert.equal(verifyCalls[0].opts.timeoutMs, 600000,
      "repackage verification is supplied the authoritative declared timeout");

    // The repackage-created DeliveryRef carries the declared budget (preserved
    // through reconstruction -> packaging).
    const events = await readEvents(runDir);
    const created = events.find((e) => e.type === "run.delivery_created");
    assert.equal(created.delivery.verification.verificationTimeoutMs, 600000,
      "repackage-created DeliveryRef persists the declared timeout");

    // An idempotent retry must still supply the SAME authoritative budget to the
    // (now-skipped) verifier path — the bound ref + budget survive re-entry.
    const retryVerifyCalls = [];
    const retry = await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: async (ref, opts) => {
        retryVerifyCalls.push(opts);
        return { delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" };
      },
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(retry.created, false, "idempotent retry yielded to the existing delivery");
    assert.equal(retry.verificationRecorded, false, "outcome already recorded");
    // No re-verify on the idempotent path (existing outcome is authoritative).
    assert.equal(retryVerifyCalls.length, 0);
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-13-REPKG-TIMEOUT-ABSENT: absent verificationTimeoutMs is zero drift — verifier receives no timeoutMs, created ref gains no key", async () => {
  const { repo, runDir } = await setupDisallowedScenario();
  try {
    const verifyCalls = [];
    await runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
      authorizedWorkspaceRoot: repo, resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: async (ref, opts = {}) => {
        verifyCalls.push(opts);
        return { delivery: { ...ref, verification: { ...ref.verification, status: "passed", verifiedCommit: ref.deliveryCommit, results: [] } }, outcome: "passed" };
      },
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(verifyCalls.length, 1);
    assert.equal(
      Object.prototype.hasOwnProperty.call(verifyCalls[0], "timeoutMs"),
      false,
      "absent timeout → verifier receives NO timeoutMs (consumer default applies)",
    );
    const events = await readEvents(runDir);
    const created = events.find((e) => e.type === "run.delivery_created");
    assert.equal(
      Object.prototype.hasOwnProperty.call(created.delivery.verification, "verificationTimeoutMs"),
      false,
      "absent timeout → created ref gains NO verificationTimeoutMs key (zero drift)",
    );
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

test("M12-13-REPKG-TIMEOUT-MALFORMED: a malformed/out-of-range persisted verificationTimeoutMs fails closed BEFORE inventory / packaging / append / verification", async () => {
  // A present-but-malformed persisted value must never be silently defaulted or
  // widened: it rejects in Phase 0 (preconditions) BEFORE any inventory read, Git
  // packaging, delivery append, or verifier execution. All closed-set malformations
  // (string / fraction / below-min / above-max / null) must behave identically.
  // TD-226: the rejection is TYPED (candidate_contract_malformed); the ONLY
  // transcript interaction is the single bounded audit attempt (the injected
  // factory refuses to write, so the file bytes stay unchanged — proving the
  // audit is secondary and cannot mask the typed rejection).
  // All six malformations reject in Phase 0 from persisted facts alone — the
  // worktree stays untouched, so one scenario serves them all: reseed the
  // transcript with the next bad value each iteration.
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    for (const bad of ["600000", 600000.5, 999, 7200001, null, "oops"]) {
      seedTranscript(runDir, RUN_ID, disallowedPathEvents({
        repo, worktreePath, baseCommit, allowedPaths: ["src"],
        verificationCommands: ["npm test"], verificationTimeoutMs: bad,
      }));
      const filePath = join(runDir, `${RUN_ID}.jsonl`);
      const bytesBefore = readFileSync(filePath, "utf8").length;
      let inventoryCalls = 0;
      let resolveCalls = 0;
      let verifyCalls = 0;
      let transcriptCalls = 0;
      await assert.rejects(
        () => runDeliveryRepackage({
          runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"],
          authorizedWorkspaceRoot: repo,
          computeInventoryFn: async () => { inventoryCalls += 1; return null; },
          resolveDeliveryCommitFn: async () => { resolveCalls += 1; throw new Error("must not package"); },
          verifyDeliveryFn: async () => { verifyCalls += 1; throw new Error("must not verify"); },
          transcriptFactory: async () => { transcriptCalls += 1; throw new Error("must not append"); },
        }),
        (err) => err instanceof RepackageRejectionError && err.code === "candidate_contract_malformed",
        `malformed ${JSON.stringify(bad)} must fail closed`,
      );
      assert.equal(inventoryCalls, 0, `inventory NOT called for ${JSON.stringify(bad)}`);
      assert.equal(resolveCalls, 0, `resolve NOT called for ${JSON.stringify(bad)}`);
      assert.equal(verifyCalls, 0, `verify NOT called for ${JSON.stringify(bad)}`);
      assert.equal(transcriptCalls, 1, `only the TD-226 rejection audit attempt for ${JSON.stringify(bad)}`);
      assert.equal(
        readFileSync(filePath, "utf8").length,
        bytesBefore,
        `transcript bytes unchanged for ${JSON.stringify(bad)}`,
      );
    }
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// ============================================================
// TD-226: typed closed-set rejection codes + bounded audit event
// ============================================================

/** Durable facts for a NONTERMINAL process-backed orphan (M12-19 shape). */
function orphanSeedEvents({ repo, worktreePath, baseCommit, pid = 999999 }) {
  return [
    { type: "run.background_submitted", cwd: repo, deliveryRequested: true },
    {
      type: "run.started", backend: "claude-code", cwd: repo, worktreePath,
      worktreeBranch: `wao/${RUN_ID}`,
      delivery: { mode: "git_commit_v1", baseCommit, allowedPaths: ["src"], verificationCommands: ["npm test"] },
    },
    { type: "session.created", backend: "process", backendSessionId: `proc_${pid}` },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "submitted", reason: "spawned" },
    { type: "run.state_change", from: "submitted", to: "running", reason: "first_event" },
  ];
}

async function setupOrphanScenario(prefix = "td226-orphan-", privateRepo = false) {
  const { repo, baseCommit } = privateRepo ? await makeRepo(prefix) : await sharedBaseRepo();
  const runDir = await mkdtemp(join(tmpdir(), `${prefix}runs-`));
  const worktreePath = privateRepo ? makeLinkedWorktree(repo) : addScenarioWorktree(repo);
  await writeFile(join(worktreePath, "src", "a.js"), "const a = 2;\n");
  seedTranscript(runDir, RUN_ID, orphanSeedEvents({ repo, worktreePath, baseCommit }));
  return { repo, baseCommit, runDir, worktreePath };
}

const deadProbe = () => false;
const aliveProbe = () => true;
const missingLease = () => ({ present: false });
const NOW = () => 100000;

const isCode = (code) => (err) => err instanceof RepackageRejectionError && err.code === code;

test("TD-226-CODES: every REPACKAGE_REJECTION_CODES member is constructibly triggered", async () => {
  // The SSOT is frozen and every member is reachable — no dead codes, no
  // untyped leftovers (the same discipline M12-9 applied to decide).
  assert.equal(Object.isFrozen(REPACKAGE_REJECTION_CODES), true);
  assert.equal(new Set(REPACKAGE_REJECTION_CODES).size, REPACKAGE_REJECTION_CODES.length);
  assert.equal(REPACKAGE_REJECTION_CODES.length, 13);

  // 1. malformed_input — allowedPaths not an array.
  {
    const { repo, runDir } = await setupDisallowedScenario();
    try {
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: "src", authorizedWorkspaceRoot: repo,
        verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      }), isCode("malformed_input"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 2. run_not_found — well-formed runId, no transcript file.
  {
    const { repo } = await makeRepo("td226-nf-");
    const runDir = await mkdtemp(join(tmpdir(), "td226-nf-runs-"));
    try {
      await assert.rejects(() => runDeliveryRepackage({
        runId: "run_missing_xyz", runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      }), isCode("run_not_found"));
      assert.equal(existsSync(join(runDir, "run_missing_xyz.jsonl")), false, "no transcript invented");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 3. workspace_not_authorized — run belongs to another workspace. The refusal
  // must not write an audit fact into that other project's transcript.
  {
    const { repo, runDir } = await setupDisallowedScenario();
    const otherRepo = await makeRepo("td226-other-");
    try {
      const tpath = join(runDir, `${RUN_ID}.jsonl`);
      const before = readFileSync(tpath, "utf8");
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: otherRepo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("workspace_not_authorized"));
      assert.equal(readFileSync(tpath, "utf8"), before,
        "no run.delivery_repackage_rejected audit is written into another project's transcript");
      const after = await readEvents(runDir);
      assert.equal(after.filter((e) => e.type === "run.delivery_repackage_rejected").length, 0,
        "zero audit events for a workspace-ownership refusal");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); await cleanupDir(otherRepo); }
  }

  // 3b. Another project's run whose durable chain is ALSO inconsistent: the
  // chain checks run before the phase proofs, so ownership must be proved
  // first — the refusal is workspace_not_authorized and nothing is written.
  for (const shape of ["orphan outcome", "two created"]) {
    const { repo, worktreePath, baseCommit, runDir } = await setupDisallowedScenario();
    const otherRepo = await makeRepo("td226-other-chain-");
    try {
      const ref = {
        schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
        baseCommit, deliveryCommit: "d".repeat(40), branch: `wao/${RUN_ID}`,
        worktreePath, changedFiles: ["src/a.js"],
        verification: { status: "failed", commands: ["npm test"], verifiedCommit: "d".repeat(40), results: [] },
        acceptance: { status: "pending", reviewerType: "lead_agent" },
        integration: { status: "pending", targetCommit: null },
      };
      const tpath = join(runDir, `${RUN_ID}.jsonl`);
      const t = new JsonlTranscript(tpath, { runId: RUN_ID, agentId: AGENT_ID });
      if (shape === "orphan outcome") {
        await t.append("run.delivery_verification_failed", { delivery: ref });
      } else {
        await t.append("run.delivery_created", { delivery: ref });
        await t.append("run.delivery_created", { delivery: ref });
      }
      const before = readFileSync(tpath, "utf8");
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: otherRepo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("workspace_not_authorized"), shape);
      assert.equal(readFileSync(tpath, "utf8"), before, `${shape}: transcript byte-identical`);
    } finally { await cleanupDir(repo); await cleanupDir(runDir); await cleanupDir(otherRepo); }
  }

  // 4. candidate_ineligible — terminal completed (not failed).
  {
    const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
    try {
      const completed = disallowedPathEvents({
        repo, worktreePath, baseCommit, allowedPaths: ["src"], verificationCommands: ["npm test"],
      }).map((e) => (e.type === "run.state_change" && e.to === "failed"
        ? { ...e, to: "completed", reason: "done" }
        : e));
      seedTranscript(runDir, RUN_ID, completed);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("candidate_ineligible"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 5. candidate_contract_malformed — malformed persisted verificationTimeoutMs.
  {
    const { repo, runDir } = await setupDisallowedScenario({ verificationTimeoutMs: "600000" });
    try {
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("candidate_contract_malformed"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 6. worktree_unusable — backend_failed candidate HEAD drifted off the base.
  {
    const { repo, runDir, worktreePath } = await setupBackendFailureScenario();
    try {
      git(["commit", "--allow-empty", "-m", "advance"], worktreePath);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("worktree_unusable"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 7/8/9. inventory_unavailable / inventory_incomplete / inventory_empty.
  {
    const inventoryCases = [
      ["inventory_unavailable", async () => null],
      ["inventory_incomplete", async () => ({
        originalAllowedPaths: ["src"], originalAllowedCount: 1, originalAllowedTruncated: false,
        actualChangedPaths: ["src/a.js"], actualChangedCount: 300, actualChangedTruncated: true,
        disallowedPaths: [], disallowedCount: 0, disallowedTruncated: false,
      })],
      ["inventory_empty", async () => ({
        originalAllowedPaths: ["src"], originalAllowedCount: 1, originalAllowedTruncated: false,
        actualChangedPaths: [], actualChangedCount: 0, actualChangedTruncated: false,
        disallowedPaths: [], disallowedCount: 0, disallowedTruncated: false,
      })],
    ];
    for (const [code, fakeInventory] of inventoryCases) {
      const { repo, runDir } = await setupDisallowedScenario();
      try {
        await assert.rejects(() => runDeliveryRepackage({
          runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo,
          resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
          computeInventoryFn: fakeInventory,
        }), isCode(code));
      } finally { await cleanupDir(repo); await cleanupDir(runDir); }
    }
  }

  // 10. scope_violation — new allowedPaths do not cover an actual changed path.
  {
    const { repo, runDir } = await setupDisallowedScenario();
    try {
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("scope_violation"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 11. durable_chain_inconsistent — orphan verification outcome (no created).
  {
    const { repo, worktreePath, baseCommit, runDir } = await setupDisallowedScenario();
    try {
      const ref = {
        schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
        baseCommit, deliveryCommit: "d".repeat(40), branch: `wao/${RUN_ID}`,
        worktreePath, changedFiles: ["src/a.js"],
        verification: { status: "failed", commands: ["npm test"], verifiedCommit: "d".repeat(40), results: [] },
        acceptance: { status: "pending", reviewerType: "lead_agent" },
        integration: { status: "pending", targetCommit: null },
      };
      const t = new JsonlTranscript(join(runDir, `${RUN_ID}.jsonl`), { runId: RUN_ID, agentId: AGENT_ID });
      await t.append("run.delivery_verification_failed", { delivery: ref });
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["root.txt", "src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("durable_chain_inconsistent"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 12. concurrent_terminal_ineligible — settlement loses first-terminal-wins
  // to a concurrent `completed` terminal that is not recovery-eligible.
  {
    const { repo, runDir } = await setupOrphanScenario("td226-race-");
    try {
      const racingFactory = async (filePath, context) => {
        const t = new JsonlTranscript(filePath, context);
        t.transitionState = async () => {
          await t.append("run.state_change", { from: "running", to: "completed", reason: "external" });
          return { accepted: false };
        };
        return t;
      };
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory, transcriptFactory: racingFactory,
        nowFn: NOW, isAliveFn: deadProbe, ownerLeaseReader: missingLease,
      }), isCode("concurrent_terminal_ineligible"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // 13. liveness_proof_failed — orphan whose detached process is still alive.
  {
    const { repo, runDir } = await setupOrphanScenario("td226-alive-");
    try {
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
        nowFn: NOW, isAliveFn: aliveProbe, ownerLeaseReader: missingLease,
      }), isCode("liveness_proof_failed"));
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }
});

test("TD-226-AUDIT: a typed rejection appends exactly one bounded audit event; unexpected errors append none", async () => {
  // Typed rejection (scope_violation): exactly one audit event, bounded payload.
  {
    const { repo, runDir } = await setupDisallowedScenario();
    try {
      const before = await readEvents(runDir);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }), isCode("scope_violation"));
      const after = await readEvents(runDir);
      assert.equal(after.length, before.length + 1, "exactly one appended event");
      const audit = after[after.length - 1];
      assert.equal(audit.type, "run.delivery_repackage_rejected");
      assert.equal(audit.rejectionReason, "scope_violation");
      assert.equal(audit.runId, RUN_ID);
      assert.equal(typeof audit.ts, "string");
      assert.equal(typeof audit.seq, "number");
      assert.deepEqual(
        Object.keys(audit).sort(),
        ["agentId", "rejectionReason", "runId", "seq", "ts", "type"],
        "bounded payload — no paths, no credentials, no counts",
      );
      // No state/delivery mutation rides along with the audit.
      for (const mutated of ["run.delivery_created", "run.delivery_verification_passed", "run.state_change", "run.delivery_repackaged"]) {
        assert.equal(
          after.filter((e) => e.type === mutated).length,
          before.filter((e) => e.type === mutated).length,
          `no new ${mutated}`,
        );
      }
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // Unexpected error (packaging infra failure): NO audit event — the collapsed
  // fixed error path stays byte-identical.
  {
    const { repo, runDir } = await setupDisallowedScenario();
    try {
      const before = await readEvents(runDir);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo,
        resolveDeliveryCommitFn: async () => { throw new Error("git packaging boom"); },
        verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      }), /git packaging boom/);
      const after = await readEvents(runDir);
      assert.equal(after.filter((e) => e.type === "run.delivery_repackage_rejected").length, 0,
        "unexpected errors write no rejection audit");
      assert.equal(after.length, before.length, "transcript unchanged");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }

  // malformed_input: the gates fire BEFORE the transcript read — no audit event.
  {
    const { repo, runDir } = await setupDisallowedScenario();
    try {
      const before = await readEvents(runDir);
      await assert.rejects(() => runDeliveryRepackage({
        runId: RUN_ID, runDir, allowedPaths: [], authorizedWorkspaceRoot: repo,
        verifyDeliveryFn: passedVerifier, computeInventoryFn: computeCandidateInventory,
      }), isCode("malformed_input"));
      assert.deepEqual(await readEvents(runDir), before, "no audit for malformed_input");
    } finally { await cleanupDir(repo); await cleanupDir(runDir); }
  }
});

test("TD-226-CLASSIFIER: classification is TYPE-gated — plain Errors and unknown codes stay null", () => {
  // A plain Error carrying the EXACT old gate sentence must NOT classify.
  assert.equal(
    classifyRepackageRejection(new Error("runDeliveryRepackage: new allowedPaths do not cover actual changed paths: src/x")),
    null,
  );
  // The dedicated type with an unknown code fails closed.
  assert.equal(classifyRepackageRejection(new RepackageRejectionError("not_a_real_code", "x")), null);
  // The dedicated type with a member code → the code (message wording irrelevant).
  assert.equal(
    classifyRepackageRejection(new RepackageRejectionError("scope_violation", "completely different wording")),
    "scope_violation",
  );
  // Non-error throwables never classify.
  assert.equal(classifyRepackageRejection("scope_violation"), null);
  assert.equal(classifyRepackageRejection(null), null);
});

// 会审修回归钉（2026-10-08，astra C3-REFUTE / opus P2-1）：持久化 allowedPaths 损坏
// 归 candidate_contract_malformed（非 malformed_input），且在 phases 内 → 落审计。
test("TD-226 council fix: persisted allowedPaths corruption → candidate_contract_malformed + audit", async () => {
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    // 重播同形事件，唯独持久化合同的 allowedPaths 非法（Lead 本次入参合法）。
    const corrupted = disallowedPathEvents({
      repo, worktreePath, baseCommit, allowedPaths: ["../outside"], verificationCommands: ["npm test"],
    });
    seedTranscript(runDir, RUN_ID, corrupted);
    const before = (await readEvents(runDir)).length;
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    }), isCode("candidate_contract_malformed"));
    const after = await readEvents(runDir);
    assert.equal(after.length, before + 1, "phases 内拒绝 → 恰落一条审计");
    assert.equal(after[after.length - 1].type, "run.delivery_repackage_rejected");
    assert.equal(after[after.length - 1].rejectionReason, "candidate_contract_malformed");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// 会审修回归钉（2026-10-08，astra C2-REFUTE）：既有 DeliveryRef 结构损坏
// （schemaVersion:2）→ durable_chain_inconsistent（typed + 审计），不再
// DeliveryError 透传塌缩零诊断。断言结果面：无论 provenance 门或 ref 断言先拦，
// 终局必须是该 typed 码。
test("TD-226 council fix: corrupted existing DeliveryRef → durable_chain_inconsistent (typed, audited)", async () => {
  const { repo, baseCommit, runDir, worktreePath } = await setupDisallowedScenario();
  try {
    const badRef = {
      schemaVersion: 2, // 不在支持闭集 → assertCommittedDeliveryRef 必抛
      kind: "git_commit", runId: RUN_ID,
      baseCommit, deliveryCommit: "d".repeat(40), branch: `wao/${RUN_ID}`,
      worktreePath, changedFiles: ["src/a.js"],
      verification: { status: "passed", commands: ["npm test"], verifiedCommit: "d".repeat(40), results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    const t = new JsonlTranscript(join(runDir, `${RUN_ID}.jsonl`), { runId: RUN_ID, agentId: AGENT_ID });
    await t.append("run.delivery_created", { delivery: badRef });
    await t.append("run.delivery_repackaged", { source: "recovered", recoveryKind: "disallowed_scope", delivery: badRef });
    const before = (await readEvents(runDir)).length;
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    }), isCode("durable_chain_inconsistent"));
    const after = await readEvents(runDir);
    assert.equal(after.length, before + 1, "typed 拒绝落一条审计");
    assert.equal(after[after.length - 1].rejectionReason, "durable_chain_inconsistent");
  } finally {
    await cleanupDir(repo);
    await cleanupDir(runDir);
  }
});

// TD-231: deterministic CAS races. Inject exactly once at the lock boundary;
// compare the transcript after the injected winner with the rejected attempt.
const td231Input = (s) => ({
  runId: RUN_ID, runDir: s.runDir, authorizedWorkspaceRoot: s.repo,
  allowedPaths: ["root.txt", "src"], verifyDeliveryFn: passedVerifier,
});

// TD-235：按内核契约构造带 resolveBranch 标记的注入 fault（不可枚举，同
// delivery.js tagResolveBranch 的选形）；branch 为 null/undefined 时不打标
// （模拟无标记错误——注入或旧内核形态）。
function taggedResolveFault(deliveryCode, message, branch) {
  const fault = new DeliveryError(deliveryCode, message);
  if (branch) Object.defineProperty(fault, "resolveBranch", { value: branch });
  return fault;
}

function assertAuditDelta(before, after, code) {
  assert.deepEqual(after.slice(0, before.length), before, "existing facts preserved");
  const delta = after.slice(before.length);
  assert.equal(delta.length, code ? 1 : 0, "only the bounded audit may be appended");
  if (code) {
    assert.equal(delta[0].type, "run.delivery_repackage_rejected");
    assert.equal(delta[0].rejectionReason, code);
    assert.deepEqual(Object.keys(delta[0]).sort(), ["agentId", "rejectionReason", "runId", "seq", "ts", "type"]);
  }
  assert.equal(new Set(after.map((e) => e.seq)).size, after.length, "seq remains unique");
}

const casCases = [
  { name: "multiple created", code: "durable_chain_inconsistent", inject: async (t, a) => {
    await t.append("run.delivery_created", { delivery: a.delivery });
    await t.append("run.delivery_created", { delivery: a.delivery });
  } },
  { name: "invalid existing chain", code: "durable_chain_inconsistent", inject: async (t, a) => {
    await t.append("run.delivery_created", { delivery: a.delivery });
  } },
  { name: "winner scope exceeds loser", code: "scope_violation", inject: async (t, a, original) => {
    const winner = { ...a.delivery, changedFiles: [...a.delivery.changedFiles, "winner.txt"] };
    await original({ ...a, delivery: winner, approvedAllowedPaths: [...a.approvedAllowedPaths, "winner.txt"] });
  } },
  { name: "canonical id invariant", code: null, mutate: (a) => ({ ...a, delivery: { ...a.delivery, deliveryCommit: "HEAD" } }) },
  { name: "recovery kind changed", code: "candidate_ineligible", mutate: (a) => ({ ...a, recoveryKind: "backend_failed" }) },
  { name: "original scope lost", code: "candidate_contract_malformed", mutate: (a) => ({ ...a, approvedAllowedPaths: ["root.txt"] }) },
  { name: "created count changed before outcome", phase: "verification", code: "durable_chain_inconsistent", inject: async (t, a) => {
    // 会审验收修（opus R3/glm-pro P2-3）：>1 条 created 与 created 侧及预读孪生门
    // 同归 durable_chain_inconsistent（同一事实跨阶段同码）；0 条才是
    // candidate_ineligible（竞态输给并发定型）。
    await t.append("run.delivery_created", { delivery: a.delivery });
  } },

  { name: "multiple outcomes", phase: "verification", code: "durable_chain_inconsistent", inject: async (t, a) => {
    await t.append("run.delivery_verification_passed", { delivery: a.delivery });
    await t.append("run.delivery_verification_failed", { delivery: a.delivery });
  } },
  { name: "outcome belongs to another delivery", phase: "verification", code: "durable_chain_inconsistent", inject: async (t, a) => {
    await t.append("run.delivery_verification_passed", { delivery: { ...a.delivery, deliveryCommit: "e".repeat(40) } });
  } },
];
for (const item of casCases) {
  test("TD-231 CAS: " + item.name, async () => {
    const s = await setupDisallowedScenario();
    let beforeCas;
    let injections = 0;
    try {
      const method = item.phase === "verification" ? "tryAppendRepackageVerification" : "tryAppendRepackageCreated";
      const racingFactory = async (filePath, context) => {
        const t = new JsonlTranscript(filePath, context);
        const original = t[method].bind(t);
        t[method] = async (args) => {
          assert.equal(injections++, 0, "one injection, never repeated by audit factory");
          if (item.inject) await item.inject(t, args, original);
          beforeCas = await readEvents(s.runDir);
          try {
            return await original(item.mutate ? item.mutate(args) : args);
          } catch (err) {
            assert.equal(err instanceof RepackageCasPolicyError, Boolean(item.code));
            if (item.code) assert.equal(err.code, item.code, "CAS typed code before application bridge");
            throw err;
          }
        };
        return t;
      };
      await assert.rejects(runDeliveryRepackage({ ...td231Input(s), transcriptFactory: racingFactory }),
        item.code ? isCode(item.code) : (err) => err instanceof Error && classifyRepackageRejection(err) === null);
      assert.equal(injections, 1);
      assertAuditDelta(beforeCas, await readEvents(s.runDir), item.code);
    } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
  });
}

test("TD-231 winner remains valid and acceptable after loser audit", async () => {
  const s = await setupDisallowedScenario();
  let winner;
  let beforeCas;
  try {
    await assert.rejects(runDeliveryRepackage({
      ...td231Input(s),
      resolveDeliveryCommitFn: async (ctx) => {
        // Winner packages its wider scope after the loser's inventory read.
        await writeFile(join(s.worktreePath, "winner.txt"), "winner\n");
        winner = resolveDeliveryCommit({ ...ctx, allowedPaths: [...ctx.allowedPaths, "winner.txt"] });
        return winner;
      },
      transcriptFactory: async (filePath, context) => {
        const t = new JsonlTranscript(filePath, context);
        const original = t.tryAppendRepackageCreated.bind(t);
        t.tryAppendRepackageCreated = async (args) => {
          await original({ ...args, approvedAllowedPaths: [...args.approvedAllowedPaths, "winner.txt"] });
          await t.tryAppendRepackageVerification(await passedVerifier(winner.ref));
          beforeCas = await readEvents(s.runDir);
          return original(args);
        };
        return t;
      },
    }), isCode("scope_violation"));
    const after = await readEvents(s.runDir);
    assertAuditDelta(beforeCas, after, "scope_violation");
    const facts = validateDeliveryFacts(after);
    assert.equal(facts.valid, true);
    assert.equal(facts.recoveryAcceptable, true);
    assert.ok(findValidRepackageProvenance(after, RUN_ID, winner.ref));
    const accepted = await decideRunDelivery({ runId: RUN_ID, runDir: s.runDir, decision: "accepted", reason: "reviewed winner" });
    assert.equal(accepted.accepted, true);
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

for (const kind of ["parent", "message", "dirty", "committed path after inventory"]) {
  test("TD-231 real Git artifact: " + kind, async () => {
    const s = await setupDisallowedScenario();
    const ctx = { runId: RUN_ID, worktreePath: s.worktreePath, baseCommit: s.baseCommit,
      isolation: { type: "worktree", strategy: "persistent" }, allowedPaths: ["root.txt", "src"], verificationCommands: ["npm test"] };
    const expected = kind === "committed path after inventory" ? "scope_violation" : "worktree_unusable";
    const messages = { parent: /parent does not match|exactly one parent/, message: /message mismatch/, dirty: /dirty during recovery/ };
    try {
      if (kind === "message" || kind === "parent") {
        git(["add", "."], s.worktreePath);
        git(["commit", "-m", "foreign commit"], s.worktreePath);
        if (kind === "parent") git(["commit", "--allow-empty", "-m", "another foreign commit"], s.worktreePath);
      } else if (kind === "dirty") {
        resolveDeliveryCommit(ctx);
        await writeFile(join(s.worktreePath, "src", "a.js"), "dirty after package\n");
      }
      const before = await readEvents(s.runDir);
      let observed;
      await assert.rejects(runDeliveryRepackage({
        ...td231Input(s),
        computeInventoryFn: async (...args) => {
          const inventory = await computeCandidateInventory(...args);
          if (kind === "committed path after inventory") {
            await writeFile(join(s.worktreePath, "extra.txt"), "extra committed path\n");
            resolveDeliveryCommit({ ...ctx, allowedPaths: ["extra.txt", ...ctx.allowedPaths] });
          }
          return inventory;
        },
        resolveDeliveryCommitFn: (input) => {
          try { return resolveDeliveryCommit(input); } catch (err) { observed = err; throw err; }
        },
      }), isCode(expected));
      assert.ok(observed instanceof DeliveryError);
      assert.equal(observed.deliveryCode, kind === "committed path after inventory" ? "disallowed_path" : "artifact_mismatch");
      if (messages[kind]) assert.match(observed.message, messages[kind]);
      assertAuditDelta(before, await readEvents(s.runDir), expected);
    } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
  });
}

test("TD-231 backend_failed worker staged changes before crashing — reset to baseline, packaging proceeds (决定 0130)", async () => {
  const s = await setupBackendFailureScenario();
  try {
    git(["add", "src/a.js"], s.worktreePath);
    // 第 135 批：打包不再拒绝暂存改动——先混合重置索引（不动工作树），以工作树
    // 为准打包成功；worktree_unusable 只留给重置本身失败（fail-closed）。
    const result = await runDeliveryRepackage({ ...td231Input(s), allowedPaths: ["src"] });
    assert.equal(result.source, "packaged");
    assert.equal(result.recoveryKind, "backend_failed");
    assert.equal(result.created, true);
    assert.equal(result.verificationStatus, "passed");
    assert.equal(git(["rev-parse", "HEAD"], s.worktreePath), result.deliveryCommit);
    assert.equal(
      git(["show", result.deliveryCommit + ":src/a.js"], s.worktreePath),
      readFileSync(join(s.worktreePath, "src", "a.js"), "utf8").replace(/\r?\n$/, ""),
      "delivery commit carries the worktree content (git helper trims trailing newline)",
    );
    const after = await readEvents(s.runDir);
    const created = after.filter((e) => e.type === "run.delivery_created").at(-1);
    assert.deepEqual(created.delivery.stagedResetPaths, ["src/a.js"], "the reset fact rides on the created ref");
    assert.ok(after.some((e) => e.type === "run.delivery_repackaged"), "provenance lands");
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

for (const phase of ["created", "verification"]) {
  test("TD-231 locked " + phase + " read EACCES is unexpected with zero audit", async (t) => {
    const s = await setupDisallowedScenario();
    const fault = Object.assign(new Error("read denied"), { code: "EACCES" });
    let beforeCas;
    try {
      await assert.rejects(runDeliveryRepackage({ ...td231Input(s), transcriptFactory: async (filePath, context) => {
        const transcript = new JsonlTranscript(filePath, context);
        const method = phase === "created" ? "tryAppendRepackageCreated" : "tryAppendRepackageVerification";
        const original = transcript[method].bind(transcript);
        transcript[method] = async (args) => {
          beforeCas = await readEvents(s.runDir);
          const read = fsPromises.readFile;
          const mocked = t.mock.method(fsPromises, "readFile", async (path, ...rest) => {
            if (path === filePath) throw fault;
            return read(path, ...rest);
          });
          syncBuiltinESMExports();
          try { return await original(args); }
          finally { mocked.mock.restore(); syncBuiltinESMExports(); }
        };
        return transcript;
      } }), (err) => err === fault && classifyRepackageRejection(err) === null);
      assertAuditDelta(beforeCas, await readEvents(s.runDir), null);
    } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
  });
}

for (const recoveryKind of ["backend_failed", "process_missing"]) {
  for (const deliveryCode of ["cleanup_failed", "artifact_mismatch"]) {
    test("TD-231 rollback fault stays unexpected: " + recoveryKind + "/" + deliveryCode, async () => {
      const s = recoveryKind === "backend_failed" ? await setupBackendFailureScenario() : await setupOrphanScenario();
      let beforeResolve;
      let fault;
      try {
        await assert.rejects(runDeliveryRepackage({ ...td231Input(s), allowedPaths: ["src"],
          nowFn: NOW, isAliveFn: deadProbe, ownerLeaseReader: missingLease,
          resolveDeliveryCommitFn: (ctx) => {
            beforeResolve = readFileSync(join(s.runDir, RUN_ID + ".jsonl"), "utf8");
            assert.equal(git(["rev-parse", "HEAD"], s.worktreePath), s.baseCommit, "Phase 0 proved base");
            git(["commit", "--allow-empty", "-m", "failed package residue"], s.worktreePath);
            assert.notEqual(git(["rev-parse", "HEAD"], s.worktreePath), s.baseCommit);
            if (deliveryCode === "cleanup_failed") {
              fault = new DeliveryError("cleanup_failed", "injected packaging cleanup failure");
              throw fault;
            }
            // The resolver's fallback loses the original cleanup failure and
            // reports artifact_mismatch against the unproven residual HEAD.
            try { return resolveDeliveryCommit(ctx); } catch (err) { fault = err; throw err; }
          },
        }), (err) => err === fault && err.deliveryCode === deliveryCode && classifyRepackageRejection(err) === null);
        assert.equal(readFileSync(join(s.runDir, RUN_ID + ".jsonl"), "utf8"), beforeResolve);
        assert.equal((await readEvents(s.runDir)).filter((e) => e.type === "run.delivery_repackage_rejected").length, 0);
      } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
    });
  }
}

test("TD-231 bridge fail-closed negatives and local delivery whitelist", async () => {
  const s = await setupDisallowedScenario();
  try {
    const plain = "tryAppendRepackageCreated: existing recovery chain is invalid";
    const faults = [
      new Error(plain),
      Object.assign(new Error(plain), { code: "durable_chain_inconsistent" }),
      new RepackageCasPolicyError("unknown", plain),
      Object.assign(new Error("artifact mismatch"), { deliveryCode: "artifact_mismatch" }),
      ...["unknown", "commit_failed", "cleanup_failed", "commit_integrity", "staging_mismatch", "recovery_unavailable", "toString"].map((code) => new DeliveryError(code, "x")),
    ];
    for (const fault of faults) {
      const before = await readEvents(s.runDir);
      for (const boundary of ["resolve", "cas"]) {
        const injection = boundary === "resolve" ? { resolveDeliveryCommitFn: () => { throw fault; } } : {
          // Avoid Git changes in this negative matrix; only the CAS bridge is under test.
          resolveDeliveryCommitFn: () => ({ ref: {}, source: "packaged" }),
          transcriptFactory: (filePath, context) => {
            const t = new JsonlTranscript(filePath, context);
            t.tryAppendRepackageCreated = async () => { throw fault; };
            return t;
          },
        };
        await assert.rejects(runDeliveryRepackage({ ...td231Input(s), ...injection }), (err) => err === fault);
        assertAuditDelta(before, await readEvents(s.runDir), null);
      }
    }
    // TD-235 精确化（会审 astra 判定，取代 opus R1 的 headAtBase 单判据）：
    // artifact_mismatch→worktree_unusable 桥只在【resolveBranch==="recover"】
    // 且【Phase 0 实测 HEAD≠base】时成立。注入 fault 按内核契约带标记；其余
    // 码（disallowed_path 等）的映射不要求标记。
    for (const [deliveryCode, expected, driftPreamble] of [
      ["artifact_mismatch", "worktree_unusable", true],
      ["disallowed_path", "scope_violation", false],
      ["pre_staged_changes", "worktree_unusable", false],
      ["empty_diff", "inventory_empty", false],
    ]) {
      if (driftPreamble) git(["commit", "--allow-empty", "-m", "foreign"], s.worktreePath);
      const before = await readEvents(s.runDir);
      await assert.rejects(runDeliveryRepackage({
        ...td231Input(s),
        resolveDeliveryCommitFn: () => {
          throw taggedResolveFault(deliveryCode, "arbitrary wording",
            deliveryCode === "artifact_mismatch" ? "recover" : undefined);
        },
      }), isCode(expected));
      assertAuditDelta(before, await readEvents(s.runDir), expected);
    }
    // TD-235 守卫矩阵（_resolve 注入，确定性，不打真并发竞态）：除
    // recover+真漂移外一律原样抛出——无标记错误默认按基础设施故障处理
    // （失败安全方向），不洗成可重试的政策拒绝、零审计。
    // 行元组 [resolveBranch, drift（外来提交前奏→Phase 0 实测 headAtBase=false）, 期望]。
    for (const [branch, drift, expected] of [
      ["recover", true, "worktree_unusable"], // 真漂移 + recover 全验失败 → 政策拒绝
      ["recover", false, null], // Phase 0 实测 base：漂移发生在本次尝试内 → 意外（R1 语义保留）
      ["package", true, null],  // TD-235 修复：陈旧 Phase 0 测值不得洗白 package 回退失败
      ["package", false, null],
      [null, true, null],       // 无标记（注入/旧内核形态）→ 意外（失败安全默认）
      [null, false, null],
    ]) {
      const s2 = await setupDisallowedScenario({ privateRepo: true });
      try {
        if (drift) git(["commit", "--allow-empty", "-m", "foreign"], s2.worktreePath);
        const fault = taggedResolveFault("artifact_mismatch", "TD-235 guard matrix fault", branch);
        const before = await readEvents(s2.runDir);
        await assert.rejects(runDeliveryRepackage({
          ...td231Input(s2),
          resolveDeliveryCommitFn: () => { throw fault; },
        }), expected
          ? isCode(expected)
          : (err) => err === fault && classifyRepackageRejection(err) === null,
          `resolveBranch=${branch} headAtBase=${drift ? "false" : "true"} → ${expected ?? "保持原错误"}`);
        assertAuditDelta(before, await readEvents(s2.runDir), expected);
      } finally { await cleanupDir(s2.repo); await cleanupDir(s2.runDir); }
    }
    // TD-235 并发场景钉（台账①，opus R1 场景的精确化复现）：Phase 0 恰见他方
    // 打包的中间态（实测 headAtBase=false），他方随后回退到 base；本方 resolve
    // 入口见 HEAD==base（package 分支），本方打包回退失败 → 不得按陈旧的
    // Phase 0 测值洗成可重试的 worktree_unusable（保持原错误可见、零审计）。
    {
      const s2 = await setupDisallowedScenario({ privateRepo: true });
      try {
        git(["commit", "--allow-empty", "-m", "foreign intermediate"], s2.worktreePath);
        const fault = taggedResolveFault(
          "artifact_mismatch", "packaging rollback failed (concurrent winner rolled back)", "package");
        const before = await readEvents(s2.runDir);
        await assert.rejects(runDeliveryRepackage({
          ...td231Input(s2),
          resolveDeliveryCommitFn: async () => {
            // Phase 0 已实测漂移（此刻分支仍在他方中间态）；他方回退到 base 后
            // 本方才进入 resolve——入口 HEAD==base，走的是 package 分支。
            assert.notEqual(git(["rev-parse", "HEAD"], s2.worktreePath), s2.baseCommit,
              "前置自检：Phase 0 必已实测 headAtBase=false");
            git(["update-ref", `refs/heads/wao/${RUN_ID}`, s2.baseCommit], s2.repo);
            assert.equal(git(["rev-parse", "HEAD"], s2.worktreePath), s2.baseCommit,
              "回退后 resolve 入口 HEAD==base（package 分支）");
            throw fault;
          },
        }), (err) => err === fault && classifyRepackageRejection(err) === null,
          "不得洗成可重试的 worktree_unusable（TD-235：保持原错误可见）");
        assertAuditDelta(before, await readEvents(s2.runDir), null);
      } finally { await cleanupDir(s2.repo); await cleanupDir(s2.runDir); }
    }
    const source = readFileSync(new URL("../../src/application/runDeliveryRepackage.js", import.meta.url), "utf8");
    const literal = source.match(/const REPACKAGE_DELIVERY_POLICY_CODES = Object\.freeze\((\{[^}]+\})\);/);
    assert.ok(literal, "local whitelist is frozen, not exported");
    const table = Function("return (" + literal[1] + ")")();
    assert.deepEqual(table, { artifact_mismatch: "worktree_unusable", disallowed_path: "scope_violation", pre_staged_changes: "worktree_unusable", empty_diff: "inventory_empty" });
    assert.ok(Object.values(table).every((code) => REPACKAGE_REJECTION_CODES.includes(code)));
    assert.ok(REPACKAGE_CAS_POLICY_CODES.every((code) => REPACKAGE_REJECTION_CODES.includes(code)));
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});


// =====================================================================
// TD-233（2026-10-08，双席方案会审裁定删门 + opus 前置加固）：
// A. 崩溃窗口救回——backend_failed 候选，工作树里躺着一个【合法 WAO 打包提交】
//    （Phase 2 完成、Phase 3 落盘前崩溃），created 缺席 → repackage 走 recover
//    全验成功，source:"recovered"（原硬门在此形态永久拒绝——不对称修复的正例）。
// B. 合并提交伪造（opus 真实 Git 反例）——单父强校验拒绝。
// =====================================================================
test("TD-233 A: backend_failed crash-window candidate with a provable WAO packaging commit is RECOVERED", async () => {
  const s = await setupBackendFailureScenario();
  try {
    // 模拟崩溃窗口：在 worktree 用【真实 packageDelivery】打出一个合法提交
    // （消息/身份/分支全对），但不写任何 delivery 转录事件（created 缺席）。
    const { packageDelivery } = await import("../../src/delivery.js");
    const ref = packageDelivery({
      runId: RUN_ID,
      worktreePath: s.worktreePath,
      baseCommit: s.baseCommit,
      branch: `wao/${RUN_ID}`,
      isolation: { type: "worktree", strategy: "persistent" },
      allowedPaths: ["src"],
      verificationCommands: ["npm test"],
    });
    // worktree 干净、HEAD=交付提交、无 created——正是崩溃窗口形态。
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir, allowedPaths: ["src", "root.txt"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.source, "recovered", "崩溃窗口候选按 recover 救回");
    assert.equal(result.created, true, "created 在本次尝试落盘");
    assert.equal(result.deliveryCommit, ref.deliveryCommit, "恢复的交付提交=原打包提交");
    assert.equal(result.verificationStatus, "passed");
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

test("TD-233 B: merge-commit forgery (second parent smuggles changes past first-parent diff) is rejected", async () => {
  const s = await setupBackendFailureScenario();
  try {
    // opus 验收复现形态（真实 [base, X] 合并，比方案轮反例更严格）：commit-tree
    // 直接构造 parents=[base, side] 的合并提交 M，树里带 src/forged.js——旧
    // `HEAD^`==base ✓、count==1 ✓、diff-tree（比第一父树）=[] 全过，改动被藏进
    // changedFiles:[]。单父强校验必拒。
    git(["add", "."], s.worktreePath);
    git(["commit", "-m", "side changes"], s.worktreePath);
    const sideHash = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    // 建 tree：当前 index（base 树 + src/forged.js）
    mkdirSync(join(s.worktreePath, "src"), { recursive: true });
    writeFileSync(join(s.worktreePath, "src", "forged.js"), "forged\n", "utf8");
    git(["add", "src/forged.js"], s.worktreePath);
    git(["reset", "-q", "--soft", s.baseCommit], s.worktreePath);
    const tree = git(["write-tree"], s.worktreePath).trim();
    const forged = gitWithIdentity(s.worktreePath,
      ["commit-tree", tree, "-p", s.baseCommit, "-p", sideHash, "-m", `wao-delivery: ${RUN_ID}`]).trim();
    git(["update-ref", `refs/heads/wao/${RUN_ID}`, forged], s.worktreePath);
    git(["reset", "-q", "--hard", forged], s.worktreePath);
    await assert.rejects(
      () => runDeliveryRepackage({
        runId: RUN_ID, runDir: s.runDir, allowedPaths: ["src", "root.txt", "src/forged.js"], authorizedWorkspaceRoot: s.repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }),
      (e) => e instanceof Error && /exactly one parent/.test(e.message || ""),
      "合并提交被单父强校验拒绝（改动无处藏匿）",
    );
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

// ── TD-236：refs/replace 攻击面（会审 opus 实测形态的行为钉）──────────────────

test("TD-236: refs/replace 整体替换洗白被 GIT_NO_REPLACE_OBJECTS 阻断", async () => {
  // git replace 写的是仓库级 refs/replace —— 私有仓，不进共享母仓。
  const s = await setupBackendFailureScenario({ privateRepo: true });
  try {
    // 真身 M：走私改动 + 攻击者消息/身份（单父 base）。
    writeFileSync(join(s.worktreePath, "src", "evil.js"), "smuggled\n", "utf8");
    git(["add", "."], s.worktreePath);
    git(["-c", "user.name=attacker", "-c", "user.email=attacker@evil",
      "commit", "-m", "smuggled"], s.worktreePath);
    const M = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    // 替身 F：干净允许面改动 + WAO 交付消息/身份（单父 base）。
    git(["checkout", "-q", s.baseCommit, "--", "."], s.worktreePath);
    git(["reset", "-q", "--hard", s.baseCommit], s.worktreePath);
    writeFileSync(join(s.worktreePath, "src", "a.js"), "const a = 43;\n", "utf8");
    git(["add", "src/a.js"], s.worktreePath);
    gitWithIdentity(s.worktreePath, ["commit", "-m", `wao-delivery: ${RUN_ID}`]);
    const F = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    // git replace M F：replace 生效的读取会把 M 看成 F（消息/树全来自替身）。
    git(["replace", M, F], s.worktreePath);
    // 终态 HEAD=M：若交付读取未禁 replace，各层检查读到的是 F（消息对、树干净）
    // → M 被当合法交付收编（洗白）；禁用后读到真身 → 拒绝。
    git(["checkout", "-q", M], s.worktreePath);
    await assert.rejects(
      () => runDeliveryRepackage({
        runId: RUN_ID, runDir: s.runDir,
        allowedPaths: ["src", "root.txt", "src/a.js", "src/evil.js"],
        authorizedWorkspaceRoot: s.repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }),
      (e) => e instanceof Error,
      "replace 替身不得让走私提交通过任何一层（真身消息/树不符即拒）",
    );
    // 反向钉：被拒后不得产生任何交付事实（无 repackage 侧提交）。
    const head = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    assert.equal(head, M, "被拒后 worktree HEAD 保持 M（无打包回退）");
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

test("TD-236: --graft 伪造单父被禁用 replace 阻断（父链检查层独立钉）", async () => {
  // git replace --graft 同样写仓库级 refs/replace —— 私有仓。
  const s = await setupBackendFailureScenario({ privateRepo: true });
  try {
    const main = git(["rev-parse", "--abbrev-ref", "HEAD"], s.worktreePath).trim() || "master";
    git(["add", "."], s.worktreePath);
    git(["commit", "-m", "side changes"], s.worktreePath);
    const side = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    git(["checkout", "-q", s.baseCommit], s.worktreePath);
    git(["checkout", "-q", "-b", "wao-graft"], s.worktreePath);
    writeFileSync(join(s.worktreePath, "src", "grafted.js"), "grafted\n", "utf8");
    git(["add", "src/grafted.js"], s.worktreePath);
    gitWithIdentity(s.worktreePath,
      ["commit", "-m", `wao-delivery: ${RUN_ID}`]);
    const single = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    git(["merge", "--no-ff", "-m", "merge smuggle", side], s.worktreePath);
    const X = git(["rev-parse", "HEAD"], s.worktreePath).trim();
    git(["checkout", "-q", single], s.worktreePath);
    gitWithIdentity(s.worktreePath, ["commit", "--allow-empty", "-m", "x"], s.worktreePath);
    // graft：让 X 的读取形态呈现为 [single] 单父（替身链）。
    git(["replace", "--graft", X, single], s.worktreePath);
    git(["checkout", "-q", X], s.worktreePath);
    assert.notEqual(single, X, "夹具自检：X 与 single 是不同对象");
    assert.notEqual(main, "", "夹具自检");
    await assert.rejects(
      () => runDeliveryRepackage({
        runId: RUN_ID, runDir: s.runDir,
        allowedPaths: ["src", "root.txt", "src/grafted.js"],
        authorizedWorkspaceRoot: s.repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
        computeInventoryFn: computeCandidateInventory,
      }),
      (e) => e instanceof Error && !/unexpected internal/.test(String(e.message)),
      "graft 替身不得骗过父链/内容任一层",
    );
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

// ═══════════════════════════════════════════════════════════════════════════
// B91（TD-337/TD-345）：验证期间持 owner 心跳租约。验证者是调用 repackage 的
// 这个进程：进闸前起拍、验证返回或抛错都在 finally 停拍释放；已有结果的重试
// 分支不碰租约。探测全部走真实租约文件（runDir 是临时目录）或计数桩，零真实
// 进程扫描、不起真实子进程。
// ═══════════════════════════════════════════════════════════════════════════

test("B91-LEASE-HELD: verification holds a fresh own-pid lease and releases it when verify resolves", async () => {
  const s = await setupBackendFailureScenario();
  try {
    let leaseDuringVerify = null;
    const slowVerifier = async (deliveryRef) => {
      leaseDuringVerify = readOwnerLease(s.runDir, RUN_ID, Date.now());
      await new Promise((resolve) => setTimeout(resolve, 120));
      return passedVerifier(deliveryRef);
    };
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir,
      allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: slowVerifier,
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(result.verificationStatus, "passed");
    // 验证进行中：租约在、新鲜、pid 是本进程（等待器据此判 owner_fresh 继续等）。
    assert.equal(leaseDuringVerify?.present, true, "验证期间租约在");
    assert.equal(leaseDuringVerify.wellFormed, true, "租约格式正确");
    assert.equal(leaseDuringVerify.fresh, true, "租约新鲜");
    assert.equal(leaseDuringVerify.pid, process.pid, "租约 pid 是本进程");
    // 验证返回后：租约已释放（finally 停拍）。
    assert.equal(existsSync(ownerFilePath(s.runDir, RUN_ID)), false, "verify 返回后租约已释放");
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

test("B91-LEASE-THROWN: a throwing verifier still releases the lease in finally", async () => {
  const s = await setupBackendFailureScenario({ privateRepo: true });
  try {
    let leaseDuringVerify = null;
    const slowThrowingVerifier = async (deliveryRef) => {
      leaseDuringVerify = readOwnerLease(s.runDir, RUN_ID, Date.now());
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error("verifier crashed");
    };
    await assert.rejects(
      () => runDeliveryRepackage({
        runId: RUN_ID, runDir: s.runDir,
        allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
        resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: slowThrowingVerifier,
        computeInventoryFn: computeCandidateInventory,
      }),
      /verifier crashed/,
    );
    assert.equal(leaseDuringVerify?.present, true, "抛错前租约在");
    assert.equal(leaseDuringVerify.pid, process.pid, "租约 pid 是本进程");
    // 抛错路径同样在 finally 里释放：不留下死进程形状的新鲜租约。
    assert.equal(existsSync(ownerFilePath(s.runDir, RUN_ID)), false, "verify 抛错后租约已释放");
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

test("B91-LEASE-RETRY: the existing-outcome idempotent retry never touches the lease", async () => {
  const s = await setupBackendFailureScenario({ privateRepo: true });
  try {
    const first = await runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir,
      allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
    });
    assert.equal(first.verificationStatus, "passed");
    // 已有结果的重试分支（early return）不 start 也不 stop——计数桩为 0。
    const holderCalls = { start: 0, stop: 0 };
    const retry = await runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir,
      allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: passedVerifier,
      computeInventoryFn: computeCandidateInventory,
      ownerLeaseHolder: {
        start() { holderCalls.start += 1; },
        stop() { holderCalls.stop += 1; },
      },
    });
    assert.equal(retry.created, false);
    assert.equal(retry.verificationRecorded, false);
    assert.deepEqual(holderCalls, { start: 0, stop: 0 }, "已有结果的重试不写租约");
    assert.equal(existsSync(ownerFilePath(s.runDir, RUN_ID)), false, "租约文件也不存在");
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

test("B91-LEASE-SEAM: the ownerLeaseHolder seam brackets gate+verify with exactly one start/stop", async () => {
  const s = await setupBackendFailureScenario({ privateRepo: true });
  try {
    const order = [];
    const holder = {
      start() { order.push("start"); },
      stop() { order.push("stop"); },
    };
    const verifier = async (deliveryRef) => {
      order.push("verify");
      return passedVerifier(deliveryRef);
    };
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir,
      allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit, verifyDeliveryFn: verifier,
      computeInventoryFn: computeCandidateInventory,
      ownerLeaseHolder: holder,
    });
    assert.equal(result.verificationStatus, "passed");
    // 起拍在验证之前（排队也算验证时间）、释放恰一次且在验证之后。
    assert.deepEqual(order, ["start", "verify", "stop"]);
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

test("B91-LEASE-RETRY-CREATED: a retry with created but no outcome takes the lease again and holds it until the outcome is written", async () => {
  const s = await setupBackendFailureScenario({ privateRepo: true });
  try {
    // First call: created lands, the verifier throws — no outcome.
    await assert.rejects(() => runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir,
      allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: async () => { throw new Error("verify boom"); },
      computeInventoryFn: computeCandidateInventory,
    }), /verify boom/);
    assert.equal(existsSync(ownerFilePath(s.runDir, RUN_ID)), false, "the throwing call released its lease");

    // Retry: the holder sees start, then stop only after the outcome is on disk.
    const order = [];
    const holder = {
      start() { order.push("start"); },
      stop() {
        const outcomes = readFileSync(join(s.runDir, RUN_ID + ".jsonl"), "utf8")
          .split("\n").filter(Boolean).map((l) => JSON.parse(l))
          .filter((e) => e.type === "run.delivery_verification_passed").length;
        order.push(`stop:outcomes=${outcomes}`);
      },
    };
    const result = await runDeliveryRepackage({
      runId: RUN_ID, runDir: s.runDir,
      allowedPaths: ["src"], authorizedWorkspaceRoot: s.repo,
      resolveDeliveryCommitFn: resolveDeliveryCommit,
      verifyDeliveryFn: async (ref) => { order.push("verify"); return passedVerifier(ref); },
      computeInventoryFn: computeCandidateInventory,
      ownerLeaseHolder: holder,
    });
    assert.equal(result.created, false);
    assert.equal(result.verificationStatus, "passed");
    assert.deepEqual(order, ["start", "verify", "stop:outcomes=1"]);
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});

// 第 135 批续修 3（决定 0130 修订条）：清点与真实索引无关——仅索引删除
// （git rm --cached）不再算成改动路径，重打包不再误报 scope_violation。
test("0130-续修3: git rm --cached in the retained worktree is invisible to the repackage inventory (no scope_violation), commit carries only real changes", async () => {
  const s = await setupDisallowedScenario();
  try {
    // 在原合同之外留一个"只删索引不删工作树"的形态：.gitignore 在基线被跟踪、
    // 工作树字节未动、只从索引删除。清点必须看不见它（与重置后同一口径）。
    git(["rm", "--cached", ".gitignore"], s.worktreePath);
    const result = await runDeliveryRepackage({
      ...td231Input(s),
      allowedPaths: ["root.txt", "src"], // 不授权 .gitignore——它不是真实改动
    });
    assert.equal(result.source, "packaged");
    assert.equal(result.recoveryKind, "disallowed_scope");
    assert.equal(result.verificationStatus, "passed");
    assert.equal(git(["rev-parse", "HEAD"], s.worktreePath), result.deliveryCommit);
    const committed = git(["show", result.deliveryCommit, "--name-only", "--format="], s.worktreePath)
      .split("\n").filter(Boolean).sort();
    assert.deepEqual(committed, ["root.txt", "src/a.js"], "commit carries exactly the real changes");
    // 工作树的 .gitignore 仍在（重置把索引带回了基线，工作树文件未被动过）。
    assert.ok(readFileSync(join(s.worktreePath, ".gitignore"), "utf8").includes("node_modules/"));
  } finally { await cleanupDir(s.repo); await cleanupDir(s.runDir); }
});
