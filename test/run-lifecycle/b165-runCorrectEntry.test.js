// test/run-lifecycle/b165-runCorrectEntry.test.js
//
// 第 165 批（TD-394）: run_correct is the ONE correction entry.
//
// Service-level contracts under test:
//   - the four paths: live + in-flight channel (queue), live without channel and
//     no stopThenContinue (not_correctable), live without channel + explicit
//     stopThenContinue (read-only preflight → stop → continue), terminal
//     (terminal_run);
//   - stop-then-continue outcomes: preflight refusal NEVER stops; a refused or
//     unverified stop never continues; a stopped-but-not-continued continuation
//     is reported truthfully; a full success carries stop / childRunId;
//   - the same correctionId retried after a successful stop-then-continue sees a
//     terminal parent (terminal_run) — the path is NOT idempotent;
//   - the read-only preflight treats the still-running parent as about to be
//     terminal (its own lineage slot is not "busy" against itself);
//   - a continued child run derives its own in-flight correction channel from
//     the backend capability.
//
// No paid runtime: every provider spawn / stop is injected.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  JsonlTranscript,
  readTranscript,
  findLatest,
  findState,
  findLastEventSeq,
} from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { correctRun as correctRunService, correctNextStep } from "../../src/application/runCorrection.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

// 第 266 批：先停再续三步共用**入口合成的注册表句柄**（服务不再读盘）。测试入口=本
// 包装器：把盘上路径用同一个合成器换成句柄；调用形状与断言不变（车道表取本安装表，
// 与改前缺省读法同一份）。
const withRegistryHandle = (input, service) => (input.registryPath && !input.registry
  ? service({
    ...input,
    registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()),
  })
  : service(input));
const correctRun = (input) => withRegistryHandle(input, correctRunService);
const preflightContinue = (input) => withRegistryHandle(input, preflightContinueService);
const continueRun = (input) => withRegistryHandle(input, continueRunService);
import { continueRun as continueRunService, deliveryContinuableHint, preflightContinue as preflightContinueService } from "../../src/application/runContinue.js";
import { buildNextStep } from "../../src/application/runNextStep.js";

const AGENT = "coder_hq";

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-b165-rc-repo-"));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
}
function makeRegistry(dir, repo) {
  const p = join(dir, "agents.json");
  writeFileSync(p, JSON.stringify({ agents: { [AGENT]: { backend: "claude-code", cwd: repo } } }), "utf8");
  return p;
}
function buildCommittedParent(repo, runId) {
  const wt = join(repo, ".wao-worktrees", runId);
  git(`worktree add -b wao/${runId} "${wt}"`, repo);
  const base = git("rev-parse HEAD", repo);
  writeFileSync(join(wt, "keep.txt"), "keep-changed\n", "utf8");
  git("add -A", wt);
  git('-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "wao-delivery: ' + runId + '"', wt);
  const deliveryCommit = git("rev-parse HEAD", wt);
  return { wt, base, deliveryCommit, branch: `wao/${runId}` };
}

// Seed a parent transcript. `live` leaves it in the submitted phase (a running
// provider); `terminal` ends it. Full continuation context (delivery facts +
// worktree + provider session) is present unless `withContinuationContext:false`.
async function seedParent({
  runDir, runId, repo, correctable = false, live = true, terminalState = "completed",
  withContinuationContext = true, worktree = null,
}) {
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId: AGENT });
  await t.append("run.background_submitted", {
    background: true,
    cwd: repo,
    deliveryRequested: withContinuationContext,
    ...(correctable ? { correctable: true } : {}),
  });
  await t.transitionState(null, "pending", "background_spawned");
  await t.append("run.started", {
    backend: "claude-code",
    cwd: repo,
    ...(withContinuationContext && worktree ? {
      worktreePath: worktree.wt,
      worktreeBranch: worktree.branch,
      delivery: {
        mode: "git_commit_v1",
        baseCommit: worktree.base,
        allowedPaths: ["src", "keep.txt"],
        verificationCommands: ["node --test"],
      },
    } : {}),
  });
  if (withContinuationContext) {
    await t.append("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
    await t.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-1", serveUrl: null });
  }
  if (withContinuationContext && worktree) {
    await t.append("run.delivery_created", {
      deliveryCommit: worktree.deliveryCommit,
      delivery: {
        schemaVersion: 1, kind: "git_commit", runId,
        baseCommit: worktree.base, deliveryCommit: worktree.deliveryCommit,
        branch: worktree.branch, worktreePath: worktree.wt,
        allowedPaths: ["src", "keep.txt"],
        changedFiles: ["keep.txt"],
        verification: { commands: ["node --test"] },
        acceptance: { status: "pending", reviewerType: "lead_agent" },
        integration: { status: "pending", targetCommit: null },
      },
    });
  }
  await t.transitionState("pending", "submitted", "spawned");
  if (!live) {
    await t.transitionState("submitted", terminalState, "done");
    // 第 300 批续修 2：终态后已落停止事实 + 收尾完成事实（真实运行 0–9 秒后写 cleanup_done）。
    await t.append("run.stop_verified", { backend: "claude-code", path: "test" });
    await t.append("run.cleanup_done", {});
  }
  return t;
}

// A stop service that actually terminalizes the run (with the same durable
// facts runStop writes) so the continuation's full revalidation sees a terminal
// parent. `verify:false` skips the stop_verified fact. `cleanupDelayMs` writes
// run.cleanup_done that many ms after stop returns (真实运行晚一两秒的收尾)。
function makeStop({ verify = true, cleanupDelayMs = 0 } = {}) {
  const calls = [];
  const fn = async ({ runId, runDir, justification }) => {
    calls.push({ runId, runDir, justification });
    const path = resolveTranscriptPath(runDir, runId);
    const events = await readTranscript(path);
    const t = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(events) });
    const from = findState(events);
    const result = await t.transitionState(from, "aborted", "stop_requested", {
      attemptEvents: [{
        type: "run.stop_requested",
        payload: {
          backendSessionId: "provider-session-1",
          backend: "claude-code",
          reason: "user",
          ...(justification ? { statedReason: justification.reason, observedSeq: justification.observedSeq } : {}),
        },
      }],
      factEvents: [{ type: "run.aborted", payload: { backendSessionId: "provider-session-1", reason: "stop_requested" } }],
    });
    if (result.accepted && verify) {
      await t.append("run.stop_verified", { backend: "claude-code", path: "test" });
    }
    if (result.accepted) {
      const after = async () => {
        const ct = new JsonlTranscript(path, { runId, agentId: AGENT });
        await ct.append("run.cleanup_done", {});
      };
      if (cleanupDelayMs > 0) setTimeout(() => { after().catch(() => {}); }, cleanupDelayMs);
      else await after();
    }
    return {
      runId,
      terminalAccepted: result.accepted,
      terminalState: result.accepted ? "aborted" : result.state,
      sideEffectAttempted: result.accepted,
      stopVerified: result.accepted ? verify : null,
    };
  };
  return { fn, calls };
}

function makeSpawn() {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const call = { cmd, args, opts, stdinText: null };
    calls.push(call);
    return { unref() {}, stdin: { once() {}, end(text, cb) { call.stdinText = String(text ?? ""); cb?.(); } } };
  };
  return { spawnFn, calls };
}
function argVal(calls, flag) {
  const a = calls[0].args;
  const i = a.indexOf(flag);
  return i >= 0 ? a[i + 1] : undefined;
}

function baseInput(dir, repo, extra = {}) {
  return {
    correctionId: "fix-1",
    prompt: "add the missing test",
    runDir: dir,
    authorizedWorkspaceRoot: repo,
    registryPath: makeRegistry(dir, repo),
    backendFor: () => ({ supportsSessionReuse: true, supportsInFlightCorrection: true }),
    ...extra,
  };
}

test("B165-RC-1: live run WITH an in-flight channel queues; stopThenContinue is reported not_needed and never stops", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-q-"));
  const stop = makeStop();
  try {
    const runId = "run_b165_rc_queue";
    await seedParent({ runDir: dir, runId, repo, correctable: true, withContinuationContext: false });
    const r = await correctRun({
      ...baseInput(dir, repo, { runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn }),
    });
    assert.equal(r.outcome, "queued");
    assert.equal(r.stopThenContinue, "not_needed");
    assert.equal(r.stop, null);
    assert.equal(r.childRunId, null);
    assert.equal(stop.calls.length, 0, "有在途通道时给 stopThenContinue 也不停");
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.equal(events.filter((e) => e.type === "run.correction_requested").length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-2: live run WITHOUT a channel and no stopThenContinue → not_correctable (no stop, no append)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-nc-"));
  const stop = makeStop();
  try {
    const runId = "run_b165_rc_not_correctable";
    await seedParent({ runDir: dir, runId, repo, withContinuationContext: false });
    const r = await correctRun({ ...baseInput(dir, repo, { runId, stopRunFn: stop.fn }) });
    assert.equal(r.outcome, "rejected");
    assert.equal(r.reason, "not_correctable");
    assert.equal(r.stop, null);
    assert.equal(stop.calls.length, 0);
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.equal(events.some((e) => e.type === "run.correction_requested"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-3: a terminal run is terminal_run even without a channel (exit is run_continue)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-term-"));
  try {
    const runId = "run_b165_rc_terminal";
    await seedParent({ runDir: dir, runId, repo, live: false, withContinuationContext: false });
    const r = await correctRun({ ...baseInput(dir, repo, { runId, stopThenContinue: true, observedSeq: 0 }) });
    assert.equal(r.outcome, "rejected");
    assert.equal(r.reason, "terminal_run");
    assert.equal(r.stop, null);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-4: a pending run without a channel cannot be stop-then-continued (not_ready, no stop)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-pend-"));
  const stop = makeStop();
  try {
    const runId = "run_b165_rc_pending";
    const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: AGENT });
    await t.append("run.background_submitted", { background: true, cwd: repo, deliveryRequested: false });
    await t.transitionState(null, "pending", "background_spawned");
    const r = await correctRun({ ...baseInput(dir, repo, { runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn }) });
    assert.equal(r.outcome, "rejected");
    assert.equal(r.reason, "not_ready");
    assert.equal(stop.calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-5: preflight failure refuses BEFORE the stop (nothing is stopped), carrying the continuation's own reason", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-pre-"));
  const stop = makeStop();
  const spawn = makeSpawn();
  try {
    const runId = "run_b165_rc_preflight_refused";
    // No continuation context: the preflight refuses parent_not_terminal? No —
    // treatParentTerminal accepts the live parent; it then refuses no_delivery.
    await seedParent({ runDir: dir, runId, repo, withContinuationContext: false });
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(r.outcome, "rejected");
    assert.equal(r.reason, "not_correctable");
    assert.equal(r.continueRejectionReason, "not_continuable");
    assert.equal(r.stopThenContinue, "refused_before_stop", "预检在停止之前拒绝");
    assert.equal(r.stop, null);
    assert.equal(stop.calls.length, 0, "预检不过就不停");
    assert.equal(spawn.calls.length, 0);
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.equal(events.some((e) => e.type === "run.stop_requested"), false, "零停止事实");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-6: a REFUSED stop never continues; the receipt carries the closed-set stop refusal", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-stopref-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_stop_refused");
  const spawn = makeSpawn();
  try {
    const runId = "run_b165_rc_stop_refused";
    await seedParent({ runDir: dir, runId, repo, worktree: parent });
    const stopCalls = [];
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 7, stopRunFn: async (input) => {
          stopCalls.push(input);
          return { runId, preconditionFailed: "observation_stale", terminalAccepted: false, stopVerified: null };
        },
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(r.outcome, "rejected");
    assert.equal(r.reason, "not_correctable");
    assert.equal(r.stop.requested, true);
    assert.equal(r.stop.verified, false);
    assert.equal(r.stop.refusal, "observation_stale");
    assert.equal(r.stopThenContinue, "performed");
    assert.equal(stopCalls.length, 1);
    assert.equal(stopCalls[0].justification.reason, "Lead 选择先停再续纠偏（correctionId fix-1）");
    assert.equal(stopCalls[0].justification.observedSeq, 7);
    assert.equal(spawn.calls.length, 0, "停止被拒就不续");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-6b: stop refused because the run is already terminal maps to terminal_run (not performed, nextStep exits at run_continue)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-stopterm-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_stop_terminal");
  const spawn = makeSpawn();
  try {
    const runId = "run_b165_rc_stop_terminal";
    await seedParent({ runDir: dir, runId, repo, worktree: parent });
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0,
        stopRunFn: async () => ({ runId, rejected: true, terminalAccepted: false, terminalState: "completed", sideEffectAttempted: false, stopVerified: null }),
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(r.outcome, "rejected");
    assert.equal(r.reason, "terminal_run", "已终态不是 not_correctable");
    assert.equal(r.stop.refusal, "terminal");
    assert.equal(r.stopThenContinue, null, "已终态不写 performed");
    assert.equal(spawn.calls.length, 0);
    assert.match(correctNextStep("mcp", "terminal_run"), /run_continue/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-6b: not_correctable nextStep presents stop-then-continue as the way to correct now, per surface", () => {
  const mcp = correctNextStep("mcp", "not_correctable");
  const cli = correctNextStep("cli", "not_correctable");
  for (const s of [mcp, cli]) {
    assert.match(s, /this is the way to correct it now/);
    assert.match(s, /edits and context are kept/);
    assert.match(s, /costs a whole round/);
  }
  assert.match(mcp, /stopThenContinue: true/);
  assert.match(mcp, /run_status activitySummary\.observedSeq/);
  assert.match(cli, /--stop-then-continue --observed-seq N/);
  assert.doesNotMatch(cli, /stopThenContinue: true/);
});

test("B165-RC-7: an UNVERIFIED stop never continues → stopped_not_continued", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-unver-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_unverified");
  const spawn = makeSpawn();
  const stop = makeStop({ verify: false });
  try {
    const runId = "run_b165_rc_unverified";
    await seedParent({ runDir: dir, runId, repo, worktree: parent });
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(r.outcome, "stopped_not_continued");
    assert.equal(r.reason, null);
    assert.deepEqual(r.stop, { requested: true, verified: false, refusal: "stop_unverified" });
    assert.equal(r.continueRejectionReason, null);
    assert.equal(spawn.calls.length, 0, "未核实就不续");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-8: stopped but the continuation is refused → stopped_not_continued with the continuation's closed-set reason", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-stopnc-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_stop_then_refused");
  const stop = makeStop();
  try {
    const runId = "run_b165_rc_stop_then_refused";
    await seedParent({ runDir: dir, runId, repo, worktree: parent });
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        continueOptions: {
          continueRunFn: async () => ({ accepted: false, rejectionReason: "busy" }),
        },
      }),
    });
    assert.equal(r.outcome, "stopped_not_continued");
    assert.deepEqual(r.stop, { requested: true, verified: true, refusal: null });
    assert.equal(r.continueRejectionReason, "busy");
    assert.equal(r.childRunId, null);
    assert.equal(stop.calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-9: success → continued with stop receipt + childRunId; a child run derives its own in-flight channel", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-continued-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_continued");
  const stop = makeStop();
  const spawn = makeSpawn();
  try {
    const runId = "run_b165_rc_continued";
    await seedParent({ runDir: dir, runId, repo, worktree: parent });
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        // 父运行停止后，续派用真实服务（同一份 preflight + 完整复验）。
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(r.outcome, "continued");
    assert.equal(r.reason, null);
    assert.deepEqual(r.stop, { requested: true, verified: true, refusal: null });
    assert.equal(r.stopThenContinue, "performed");
    assert.equal(r.continueRejectionReason, null);
    assert.ok(r.childRunId && r.childRunId !== runId);
    assert.equal(spawn.calls.length, 1);
    // 第 165 批：续派子运行按后端能力推导 correctable。
    assert.ok(spawn.calls[0].args.includes("--correctable"));
    const childEvents = await readTranscript(resolveTranscriptPath(dir, r.childRunId));
    assert.equal(findLatest(childEvents, "run.background_submitted").correctable, true);
    assert.equal(findState(childEvents), "pending");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-10: the same correctionId retried after a successful stop-then-continue returns the SAME continued child (no second stop)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-retry-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_retry");
  const stop = makeStop();
  const spawn = makeSpawn();
  try {
    const runId = "run_b165_rc_retry";
    await seedParent({ runDir: dir, runId, repo, worktree: parent });
    const first = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(first.outcome, "continued");
    assert.equal(typeof first.childRunId, "string");
    const retry = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(retry.outcome, "continued", "同 correctionId 重试原样回报 continued");
    assert.equal(retry.childRunId, first.childRunId, "同一个 childRunId，不再起第二个子运行");
    assert.equal(stop.calls.length, 1, "重试不再停第二次");
    assert.equal(spawn.calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-11b (第 165 批): an aborted parent waits for cleanup_done, then needs a verified stop", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-stopgate-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_stopgate");
  try {
    const runId = "run_b165_rc_stopgate";
    await seedParent({ runDir: dir, runId, repo, live: true, worktree: parent });
    const path = resolveTranscriptPath(dir, runId);
    const t0 = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(await readTranscript(path)) });
    await t0.append("run.stop_requested", {
      backendSessionId: "provider-session-1", backend: "codex", reason: "user", statedReason: "stop before gate",
    });
    await t0.transitionState("submitted", "aborted", "stop_requested");
    const input = {
      parentRunId: runId,
      prompt: "fix it",
      runDir: dir,
      registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const before = await preflightContinue(input);
    assert.equal(before.ok, false);
    assert.equal(before.refusal.rejectionReason, "busy", "刚停、cleanup_done 还没落：过一会儿再来（不是换会话）");
    // 收尾完成，但停止未核验 → 具名拒绝。
    const t = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(await readTranscript(path)) });
    await t.append("run.cleanup_done", {});
    const unverified = await preflightContinue(input);
    assert.equal(unverified.ok, false);
    assert.equal(unverified.refusal.rejectionReason, "parent_stop_unverified");
    // 停止核实事实到达后，同一续派预检通过。
    await t.append("run.stop_verified", { backend: "claude-code", path: "test" });
    const after = await preflightContinue(input);
    assert.equal(after.ok, true, JSON.stringify(after.refusal ?? null));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-11c (recheck): a stop_verified left by ANOTHER process does not verify the winning stop", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-stale-verify-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_stale_verify");
  try {
    const runId = "run_b165_rc_stale_verify";
    await seedParent({ runDir: dir, runId, repo, live: true, worktree: parent });
    const path = resolveTranscriptPath(dir, runId);
    const t = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(await readTranscript(path)) });
    // 另一个进程留下的旧核实事实（赢得终态之前）。
    await t.append("run.stop_verified", { backendSessionId: "provider-session-1", path: "resume_claim_cleanup" });
    // 本次赢得终态的 Lead 停止请求；随后终态化，但核实还没写。
    await t.append("run.stop_requested", {
      backendSessionId: "provider-session-1", backend: "codex", reason: "user", statedReason: "stop before fix",
    });
    await t.transitionState("submitted", "aborted", "stop_requested");
    const input = {
      parentRunId: runId,
      prompt: "fix it",
      runDir: dir,
      registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const staleOnly = await preflightContinue(input);
    assert.equal(staleOnly.ok, false);
    assert.equal(staleOnly.refusal.rejectionReason, "busy",
      "cleanup_done 还没落：先等收尾（旧 resume_claim_cleanup 的核实本来也不算）");
    // 收尾完成，但那条旧核实不算本次停止 → parent_stop_unverified。
    const t1 = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(await readTranscript(path)) });
    await t1.append("run.cleanup_done", {});
    const staleAfterCleanup = await preflightContinue(input);
    assert.equal(staleAfterCleanup.ok, false);
    assert.equal(staleAfterCleanup.refusal.rejectionReason, "parent_stop_unverified",
      "旧 resume_claim_cleanup 的核实不算本次停止");
    // 本次停止自己的核实事实到达后才放行。
    const t2 = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(await readTranscript(path)) });
    await t2.append("run.stop_verified", { backendSessionId: "provider-session-1", backend: "codex" });
    const verified = await preflightContinue(input);
    assert.equal(verified.ok, true, JSON.stringify(verified.refusal ?? null));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-11d: stop-then-continue 对交付父轮也等 cleanup_done（不是立即 busy）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-cleanup-wait-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_cleanup_wait");
  try {
    const runId = "run_b165_rc_cleanup_wait";
    await seedParent({ runDir: dir, runId, repo, live: true, worktree: parent });
    const stop = makeStop({ cleanupDelayMs: 300 });
    const spawn = makeSpawn();
    const r = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0, stopRunFn: stop.fn,
        continueOptions: {
          spawnFn: spawn.spawnFn,
          readOnlyCleanupWaitMs: 5000,
          readOnlyCleanupPollMs: 20,
        },
      }),
    });
    assert.equal(r.outcome, "continued", JSON.stringify(r));
    assert.equal(stop.calls.length, 1);
    assert.equal(spawn.calls.length, 1, "等 cleanup_done 落下后才受理（不是立即 busy）");
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.ok(events.some((e) => e.type === "run.cleanup_done"), "收尾事实确实晚于停止返回");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-12 (final): a crash-replayed parent is refused by run_continue and by stop-then-continue preflight (not stopped)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-resumed-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_resumed");
  try {
    const runId = "run_b165_rc_resumed";
    await seedParent({ runDir: dir, runId, repo, live: true, worktree: parent });
    const path = resolveTranscriptPath(dir, runId);
    const t = new JsonlTranscript(path, { runId, agentId: AGENT, initialSeq: findLastEventSeq(await readTranscript(path)) });
    await t.append("run.rerun", { originalSessionId: "provider-session-1", newSessionId: "provider-session-2", reason: "replay" });

    const stopCalls = [];
    const spawn = makeSpawn();
    const stopThenContinue = await correctRun({
      ...baseInput(dir, repo, {
        runId, stopThenContinue: true, observedSeq: 0,
        stopRunFn: async (input) => { stopCalls.push(input); return { runId, terminalAccepted: true, stopVerified: true }; },
        continueOptions: { spawnFn: spawn.spawnFn },
      }),
    });
    assert.equal(stopThenContinue.outcome, "rejected");
    assert.equal(stopThenContinue.stopThenContinue, "refused_before_stop");
    assert.equal(stopThenContinue.continueRejectionReason, "parent_resumed");
    assert.equal(stopThenContinue.stop, null, "预检阶段拒绝，没有停");
    assert.equal(stopCalls.length, 0, "没有调用停止服务");
    assert.equal(spawn.calls.length, 0);
    assert.match(correctNextStep("mcp", "refused_before_stop", "parent_resumed"),
      /replayed after a crash.*Dispatch a new run/);

    await t.transitionState("submitted", "completed", "done");
    const continued = await continueRun({
      parentRunId: runId,
      prompt: "fix it",
      runDir: dir,
      registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("must not spawn"); },
    });
    assert.equal(continued.accepted, false);
    assert.equal(continued.rejectionReason, "parent_resumed");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-13 (final): the ACTUAL lineage prior (not just the requested parent) is checked for run.rerun", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-actual-prior-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_a");
  try {
    const A = "run_b165_rc_a";
    const B = "run_b165_rc_b";
    await seedParent({ runDir: dir, runId: A, repo, live: false, terminalState: "completed", worktree: parent });

    // B is the lineage slot's actual prior (A was continued once into B; B then
    // crashed and was replayed). The request names A, but the session would be
    // recovered from B — B's run.rerun must refuse the continuation.
    const bt = new JsonlTranscript(resolveTranscriptPath(dir, B), { runId: B, agentId: AGENT });
    await bt.append("run.background_submitted", { cwd: repo, deliveryRequested: true });
    await bt.transitionState(null, "pending", "background_spawned");
    await bt.append("run.started", { backend: "claude-code", cwd: repo });
    await bt.append("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: A });
    await bt.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-b" });
    await bt.append("run.rerun", { originalSessionId: "provider-session-b", newSessionId: "provider-session-b2", reason: "replay" });
    await bt.transitionState("pending", "submitted", "spawned");
    await bt.transitionState("submitted", "completed", "done");

    const { deriveLineageReuseKeyHash } = await import("../../src/application/sessionReuse.js");
    const { deriveStartedIdentity, laneFingerprint } = await import("../../src/application/identityProjection.js");
    const key = deriveLineageReuseKeyHash({
      workspace: repo, agentId: AGENT, rootRunId: A,
      laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
      roleSha256: "none",
    });
    const slotDir = join(dir, ".lineage-reuse");
    mkdirSync(slotDir, { recursive: true });
    const slotPath = join(slotDir, `${key}.json`);
    writeFileSync(slotPath, JSON.stringify({ runId: B, updatedAt: 2000 }), "utf8");

    const r = await continueRun({
      parentRunId: A, prompt: "fix it",
      runDir: dir, registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("must not spawn"); },
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "parent_resumed", "实际前任 B 被重放过，不能续派");
    assert.deepEqual(JSON.parse(readFileSync(slotPath, "utf8")), { runId: B, updatedAt: 2000 },
      "槽位没有被改写");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RC-14 (final): a replayed run's delivery hint never suggests continuation; nextStep says it cannot be continued", async () => {
  const runId = "run_b165_rc_hint";
  const events = [
    { type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId },
    { type: "run.rerun", runId, originalSessionId: "s1", newSessionId: "s2", reason: "replay" },
  ];
  assert.equal(await deliveryContinuableHint({ events, runId, runDir: tmpdir() }), false,
    "重放过的运行不提示可续派");
  assert.match(buildNextStep({ surface: "mcp", situation: "parent_resumed" }),
    /replayed after a crash.*Dispatch a new run/);
  assert.match(buildNextStep({ surface: "cli", situation: "parent_resumed", runId }),
    /replayed after a crash.*wao run/);
});

test("B165-RC-11: the read-only preflight treats the still-running parent as about to be terminal", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-rc-busy-"));
  const parent = buildCommittedParent(repo, "run_b165_rc_busy");
  try {
    const runId = "run_b165_rc_busy";
    await seedParent({ runDir: dir, runId, repo, live: true, worktree: parent });
    const input = {
      parentRunId: runId,
      prompt: "fix it",
      runDir: dir,
      registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const stillRunning = await preflightContinue(input);
    assert.equal(stillRunning.ok, false);
    assert.equal(stillRunning.refusal.rejectionReason, "parent_not_terminal");
    const aboutToStop = await preflightContinue({ ...input, treatParentTerminal: true });
    assert.equal(aboutToStop.ok, true, `父运行自己占着谱系槽，预检不把它当 busy: ${JSON.stringify(aboutToStop.refusal ?? null)}`);
    // 预检只读：没有槽、没有子转录。
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.equal(findState(events), "submitted", "预检不改父运行状态");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});
