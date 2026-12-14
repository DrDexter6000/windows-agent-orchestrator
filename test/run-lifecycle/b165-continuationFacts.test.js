// test/run-lifecycle/b165-continuationFacts.test.js
//
// 第 165 批（TD-394）:
//   - run_continue prepends ONE fact line about the previous turn's outcome
//     (Lead-stopped / failed / timed_out; normal completion adds nothing), built
//     only from parent-transcript facts; the worktree sentence follows the
//     existing --reuse-worktree-json path;
//   - resume restores the in-flight correction channel from the run's FIRST
//     event, passes it to spawn, and the rebuilt Run keeps consuming the queue
//     (a correction queued after resume is not stranded); when the channel
//     cannot be restored the resume refuses instead of accepting silently.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import {
  JsonlTranscript,
  readTranscript,
  findState,
  findLatest,
} from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { stopRun } from "../../src/application/runStop.js";
import {
  continueRun as continueRunService,
  preflightContinue as preflightContinueService,
  continuationOutcomeFactLine,
  composeContinuationPrompt,
  CONTINUATION_FACT_MAX_LEN,
} from "../../src/application/runContinue.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

// 第 266 批：续接服务接**入口合成的注册表句柄**（服务不再读盘）。测试入口=本包装器：
// 把盘上路径用同一个合成器换成句柄（车道表取本安装表，与改前缺省读法同一份）。
const withRegistryHandle = (input, service) => (input.registryPath && !input.registry
  ? service({ ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) })
  : service(input));
const continueRun = (input) => withRegistryHandle(input, continueRunService);
const preflightContinue = (input) => withRegistryHandle(input, preflightContinueService);
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { Run } from "../../src/runManager.js";
import { correctRun } from "../../src/application/runCorrection.js";
import { projectCorrections } from "../../src/transcript.js";

const AGENT = "coder_hq";

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-b165-fact-repo-"));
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
function makeSpawn() {
  const calls = [];
  const spawnFn = (cmd, args, opts) => {
    const call = { cmd, args, opts, stdinText: null };
    calls.push(call);
    return { unref() {}, stdin: { once() {}, end(text, cb) { call.stdinText = String(text ?? ""); cb?.(); } } };
  };
  return { spawnFn, calls };
}

// ----- pure fact-line templates -----

const line = (events, state = "aborted", reuseWorktree = true) => continuationOutcomeFactLine({
  parentEvents: events, parentRunId: "run_parent", parentState: state, reuseWorktree,
});

test("B165-FACT-1: Lead-stopped template — verified / unverified / with and without worktree reuse", () => {
  const abortChange = { seq: 2, type: "run.state_change", runId: "run_parent", to: "aborted", reason: "stop_requested" };
  const verified = [
    { seq: 1, type: "run.stop_requested", runId: "run_parent", statedReason: "review failed" },
    abortChange,
    { seq: 3, type: "run.stop_verified", runId: "run_parent" },
  ];
  assert.equal(
    line(verified),
    "上一轮被 Lead 停止（理由：review failed）；停止已核实；本轮沿用上一轮保留的工作树。",
  );
  assert.equal(
    line([verified[0], verified[1]]),
    "上一轮被 Lead 停止（理由：review failed）；停止未核实；本轮沿用上一轮保留的工作树。",
  );
  assert.equal(
    line(verified, "aborted", false),
    "上一轮被 Lead 停止（理由：review failed）；停止已核实；",
  );
});

test("B165-FACT-1b (第 165 批): non-Lead aborts name the closed-set source; rejected stop attempts do not count", () => {
  const external = [
    { seq: 1, type: "run.stop_requested", runId: "run_parent", statedReason: "stale attempt" },
    { seq: 2, type: "run.state_change", runId: "run_parent", to: "aborted", reason: "target_changed" },
    { seq: 3, type: "run.state_change", runId: "run_parent", to: "aborted", reason: "external_signal" },
  ];
  assert.equal(line(external), "上一轮被中止（external_signal）；本轮沿用上一轮保留的工作树。");
  // 赢得终态的是第二条 stop_requested（seq 更大）；被拒的第一条不参与。
  const twoStops = [
    { seq: 1, type: "run.stop_requested", runId: "run_parent", statedReason: "rejected one" },
    { seq: 2, type: "run.state_change_rejected", runId: "run_parent" },
    { seq: 3, type: "run.stop_requested", runId: "run_parent", statedReason: "winning one" },
    { seq: 4, type: "run.state_change", runId: "run_parent", to: "aborted", reason: "stop_requested" },
  ];
  assert.equal(line(twoStops), "上一轮被 Lead 停止（理由：winning one）；停止未核实；本轮沿用上一轮保留的工作树。");
  // 终态之后被拒的停止请求也不参与。
  const afterTerminal = [
    { seq: 1, type: "run.stop_requested", runId: "run_parent", statedReason: "winning one" },
    { seq: 2, type: "run.state_change", runId: "run_parent", to: "aborted", reason: "stop_requested" },
    { seq: 3, type: "run.stop_requested", runId: "run_parent", statedReason: "too late" },
  ];
  assert.equal(line(afterTerminal), "上一轮被 Lead 停止（理由：winning one）；停止未核实；本轮沿用上一轮保留的工作树。");
});

test("B165-FACT-2: failed template uses the diagnoseFailure category", () => {
  const events = [
    { type: "run.error", runId: "run_parent", phase: "provider", error: "401 Unauthorized" },
    { type: "run.state_change", runId: "run_parent", to: "failed" },
  ];
  assert.equal(line(events, "failed"), "上一轮以失败结束（provider_auth）；本轮沿用上一轮保留的工作树。");
});

test("B165-FACT-3: legacy timed_out template; normal completion adds nothing", () => {
  const timedOut = [{ type: "run.state_change", runId: "run_parent", to: "timed_out" }];
  assert.equal(line(timedOut, "timed_out"), "上一轮以超时结束；本轮沿用上一轮保留的工作树。");
  assert.equal(line([{ type: "run.state_change", runId: "run_parent", to: "completed" }], "completed"), null);
  assert.equal(composeContinuationPrompt("do it", null), "do it");
  assert.equal(composeContinuationPrompt("do it", "事实行"), "事实行\n\ndo it");
});

test("B165-FACT-4: stop reason is exact-secret redacted, flattened to one line, and capped at 200 chars", () => {
  const marker = "b165-unique-secret-value";
  const before = process.env.WAO_B165_API_KEY;
  process.env.WAO_B165_API_KEY = marker;
  try {
    const stopEvents = (statedReason) => [
      { seq: 1, type: "run.stop_requested", runId: "run_parent", statedReason },
      { seq: 2, type: "run.state_change", runId: "run_parent", to: "aborted", reason: "stop_requested" },
    ];
    const redacted = line(stopEvents(`line one\nline two ${marker}`));
    assert.equal(redacted.includes(marker), false, "exact secret value must not reach the prompt");
    assert.match(redacted, /\[REDACTED:WAO_B165_API_KEY\]/);
    assert.equal(redacted.includes("\n"), false, "control chars flattened to one line");
    const long = line(stopEvents("r".repeat(500)));
    const reasonPart = long.slice(long.indexOf("理由：") + 3, long.indexOf("）；停止"));
    assert.equal(reasonPart.length, 200, "reason capped at 200 chars");
    assert.ok(long.length <= CONTINUATION_FACT_MAX_LEN);
  } finally {
    if (before === undefined) delete process.env.WAO_B165_API_KEY; else process.env.WAO_B165_API_KEY = before;
  }
});

// ----- end-to-end: the lead's prompt is prefixed by the fact line -----

test("B165-FACT-5: continueRun sends the fact line before the Lead prompt (Lead-stopped parent)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-fact-e2e-"));
  const parent = buildCommittedParent(repo, "run_b165_fact_parent");
  const spawn = makeSpawn();
  try {
    const runId = "run_b165_fact_parent";
    const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: AGENT });
    await t.append("run.background_submitted", { background: true, cwd: repo, deliveryRequested: true });
    await t.transitionState(null, "pending", "background_spawned");
    await t.append("run.started", {
      backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch,
      delivery: { mode: "git_commit_v1", baseCommit: parent.base, allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
    });
    await t.append("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
    await t.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-1", serveUrl: null });
    await t.append("run.delivery_created", {
      deliveryCommit: parent.deliveryCommit,
      delivery: { schemaVersion: 1, kind: "git_commit", runId, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit, branch: parent.branch, worktreePath: parent.wt, allowedPaths: ["src", "keep.txt"], changedFiles: ["keep.txt"], verification: { commands: ["node --test"] }, acceptance: { status: "pending", reviewerType: "lead_agent" }, integration: { status: "pending", targetCommit: null } },
    });
    await t.transitionState("pending", "aborted", "stop_requested", {
      attemptEvents: [{ type: "run.stop_requested", payload: { statedReason: "review failed", observedSeq: 0 } }],
      factEvents: [{ type: "run.aborted", payload: { reason: "stop_requested" } }],
    });
    await t.append("run.stop_verified", { backend: "claude-code" });
    await t.append("run.cleanup_done", {});

    const r = await continueRun({
      parentRunId: runId,
      prompt: "add the missing test",
      runDir: dir,
      registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      spawnFn: spawn.spawnFn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, true);
    assert.equal(
      spawn.calls[0].stdinText,
      "上一轮被 Lead 停止（理由：review failed）；停止已核实；本轮沿用上一轮保留的工作树。\n\nadd the missing test",
    );
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ----- early provider-session binding (issue 2) -----

test("B165-BIND-1: the provider session id is bound mid-run, so stop-then-continue preflight passes before stream end", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-bind-"));
  const parent = buildCommittedParent(repo, "run_b165_bind_parent");
  try {
    const runId = "run_b165_bind_parent";
    const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: AGENT });
    await t.append("run.background_submitted", { background: true, cwd: repo, deliveryRequested: true });
    await t.transitionState(null, "pending", "background_spawned");
    await t.append("run.started", {
      backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch,
      delivery: { mode: "git_commit_v1", baseCommit: parent.base, allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
    });
    await t.append("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
    await t.append("session.created", { backend: "claude-code", backendSessionId: "proc_123", serveUrl: null });
    await t.append("run.delivery_created", {
      deliveryCommit: parent.deliveryCommit,
      delivery: { schemaVersion: 1, kind: "git_commit", runId, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit, branch: parent.branch, worktreePath: parent.wt, allowedPaths: ["src", "keep.txt"], changedFiles: ["keep.txt"], verification: { commands: ["node --test"] }, acceptance: { status: "pending", reviewerType: "lead_agent" }, integration: { status: "pending", targetCommit: null } },
    });
    await t.transitionState("pending", "submitted", "spawned");
    await t.transitionState("submitted", "running", "first_message");

    const run = new Run({
      runId,
      agentId: AGENT,
      agent: { cwd: repo },
      backend: {},
      handle: { providerSessionId: () => "thread_b165_native" },
      transcript: t,
      result: { backend: "claude-code", backendSessionId: "proc_123" },
      config: { pollInterval: 10, runDir: dir },
      onRemove: () => {},
      effectiveCwd: repo,
      deliveryContext: { worktreePath: parent.wt },
      sessionReuse: { mode: "run_lineage", turn: "first", opaqueUuid: "11111111-1111-4111-8111-111111111111", rootRunId: runId },
    });
    const preflightInput = {
      parentRunId: runId,
      prompt: "fix it",
      runDir: dir,
      registryPath: makeRegistry(dir, repo),
      authorizedWorkspaceRoot: repo,
      backendFor: () => ({
        supportsSessionReuse: true,
        // 模拟 codex：进程占位身份不可续，native id 可续。
        canResumeWithRecoveredSessionId: (id) => !String(id).startsWith("proc_"),
      }),
      treatParentTerminal: true,
    };

    // Before the early bind the run only has the process placeholder identity.
    const before = await preflightContinue(preflightInput);
    assert.equal(before.ok, false);
    assert.equal(before.refusal.rejectionReason, "no_provider_session");

    await run._bindProviderSession();
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    const bound = events.filter((e) => e.type === "run.provider_session_bound");
    assert.equal(bound.length, 1, "exactly one binding fact, written mid-run");
    assert.equal(bound[0].providerSessionId, "thread_b165_native");
    assert.equal(bound[0].backendSessionId, "proc_123");
    assert.equal(events.filter((e) => e.type === "session.created").length, 1,
      "早绑不写第二条 session.created（停止目标仍是带 hostPid 的那条）");
    // 幂等：再来一次不写第二条。
    await run._bindProviderSession();
    assert.equal((await readTranscript(resolveTranscriptPath(dir, runId))).filter((e) => e.type === "run.provider_session_bound").length, 1);

    const after = await preflightContinue(preflightInput);
    assert.equal(after.ok, true, "预检在运行中途就能通过（不必等流结束）");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ----- mid-run binding must not break the stop target; latest binding wins -----

test("B165-BIND-2: a non-delivery reused run binds mid-run without a second session.created; run_stop still kills the original pid", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-bind2-"));
  const runId = "run_b165_bind2";
  try {
    const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: AGENT });
    await t.append("run.background_submitted", { background: true, cwd: repo });
    await t.transitionState(null, "pending", "background_spawned");
    await t.append("run.started", { backend: "claude-code", cwd: repo });
    await t.append("session.created", {
      backend: "process", backendSessionId: "proc_12345", hostPid: 12345,
    });
    await t.transitionState("pending", "submitted", "spawned");
    await t.transitionState("submitted", "running", "first_message");

    const run = new Run({
      runId, agentId: AGENT, agent: { cwd: repo }, backend: {},
      handle: { providerSessionId: () => "thread_bind2" },
      transcript: t, result: { backend: "process", backendSessionId: "proc_12345" },
      config: { pollInterval: 10, runDir: dir }, onRemove: () => {},
      effectiveCwd: repo, deliveryContext: null,
      sessionReuse: { mode: "run_lineage", turn: "first", opaqueUuid: "22222222-2222-4222-8222-222222222222", rootRunId: runId },
    });
    // Concurrent calls share one in-flight promise → exactly one binding fact.
    await Promise.all([run._bindProviderSession(), run._bindProviderSession()]);
    let events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.equal(events.filter((e) => e.type === "run.provider_session_bound").length, 1);
    const created = events.filter((e) => e.type === "session.created");
    assert.equal(created.length, 1, "运行中途不写第二条 session.created");
    assert.equal(created[0].hostPid, 12345, "停止目标仍是原进程");
    assert.equal(events.filter((e) => e.type === "run.provider_session_bound")[0].providerSessionId, "thread_bind2");

    const killed = [];
    let alive = true;
    const stop = await stopRun({
      runId, runDir: dir, authorizedWorkspaceRoot: repo,
      justification: { reason: "b165 early-binding stop target", observedSeq: events.at(-1).seq },
      deps: {
        identify: async () => ({ verdict: "same", basis: "identity_confirmed" }),
        kill: (pid) => {
          killed.push(pid);
          alive = false;
          return { called: true, exitCode: 0 };
        },
        isAlive: () => alive,
        waitForExit: async () => false,
        alert: async () => {},
      },
    });
    assert.equal(stop.stopVerified, true, JSON.stringify(stop));
    assert.deepEqual(killed, [12345], "击杀的是原进程，不是 stop_route_unavailable");
    events = await readTranscript(resolveTranscriptPath(dir, runId));
    assert.equal(findState(events), "aborted");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ----- resume restores the in-flight correction channel -----

function seedResumableCorrectableTranscript(runDir, runId, repo, { correctable = true } = {}) {
  mkdirSync(runDir, { recursive: true });
  const lines = [
    { seq: 1, runId, agentId: AGENT, type: "run.background_submitted", background: true, cwd: repo, deliveryRequested: false, ...(correctable ? { correctable: true } : {}) },
    { seq: 2, runId, agentId: AGENT, type: "run.state_change", from: null, to: "pending", reason: "created" },
    { seq: 3, runId, agentId: AGENT, type: "run.started", backend: "claude-code", cwd: repo },
    { seq: 4, runId, agentId: AGENT, type: "prompt.sent", prompt: "x" },
    { seq: 5, runId, agentId: AGENT, type: "run.state_change", from: "pending", to: "submitted", reason: "spawned" },
    { seq: 6, runId, agentId: AGENT, type: "session.created", backend: "claude-code", backendSessionId: "s-old" },
  ];
  const path = join(runDir, `${runId}.jsonl`);
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
  return path;
}

function makeResumeBackend({ sent }) {
  const spawnTasks = [];
  const preflightTasks = [];
  const backend = {
    replayByRespawn: true,
    supportsInFlightCorrection: true,
    acknowledgesCorrections: true,
    validateAgentPolicy() {},
    async preflightInvocation(_agent, task) { preflightTasks.push(task); },
    async spawn(_agent, task) {
      spawnTasks.push(task);
      return {
        backend: "claude-code",
        backendSessionId: "s-new",
        messageId: "m_new",
        admittedSeq: 1,
        redact: (v) => v,
        sendCorrection: async (text) => { sent.push(text); return { ok: true }; },
        async *events() {
          // 首条任务提示的回显；RunManager 丢弃第一次确认。
          yield { kind: "correction_acknowledged" };
          yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] };
          yield { kind: "done", reason: "completed" };
          // done 分支会送出待送纠偏；随后确认它并再产出一轮 result。
          for (let i = 0; i < 4; i += 1) {
            if (sent.length <= i) return;
            yield { kind: "correction_acknowledged" };
            yield { kind: "done", reason: "completed" };
          }
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return { backend, spawnTasks, preflightTasks };
}

test("B165-RESUME-1: resume restores correctable from the first event and a post-resume correction is delivered, not stranded", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-resume-"));
  const runDir = join(dir, "runs");
  const sent = [];
  const { backend, spawnTasks, preflightTasks } = makeResumeBackend({ sent });
  try {
    const runId = "run_b165_resume_correctable";
    seedResumableCorrectableTranscript(runDir, runId, repo);
    const manager = new RunManager({
      config: { registry: "x", runDir, pollInterval: 10, waitTimeout: 3000 },
      readRegistry: async () => ({
        getAgent: (id) => ({ id, backend: "claude-code", cwd: repo }),
        listAgents: () => [],
      }),
      transcriptDir: runDir,
      backendFor: () => backend,
      userEnvReader: async () => ({}),
    });
    const run = await manager.resume(runId, { runDir, registry: "x" });
    assert.ok(run, "resume succeeded");
    assert.equal(run.correctable, true, "重建的 Run 继续消费纠偏队列");
    assert.equal(spawnTasks.at(-1).correctable, true, "spawn 收到恢复出的 correctable");
    assert.equal(preflightTasks.at(-1).correctable, true, "预检与真实 spawn 同形状");

    // Queue a correction after resume (the cross-process run_correct path).
    const queued = await correctRun({
      runId, correctionId: "after-resume", prompt: "fix after resume",
      runDir, authorizedWorkspaceRoot: repo,
    });
    assert.equal(queued.outcome, "queued");

    const result = await run.waitForCompletion({ pollInterval: 10 });
    assert.equal(result.completed, true);
    assert.deepEqual(sent, ["fix after resume"], "送达的纠偏被执行轮消费，不搁浅");
    const events = await readTranscript(resolveTranscriptPath(runDir, runId));
    assert.equal(projectCorrections(events, runId).get("after-resume").status, "delivered");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-RESUME-2: when the channel cannot be restored, resume fails closed before spawning (run_correct can never strand)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-resume-nocap-"));
  const runDir = join(dir, "runs");
  let spawns = 0;
  try {
    const runId = "run_b165_resume_no_capability";
    seedResumableCorrectableTranscript(runDir, runId, repo);
    const backend = {
      replayByRespawn: true,
      // no supportsInFlightCorrection
      validateAgentPolicy() {},
      async spawn() { spawns += 1; throw new Error("must not spawn"); },
    };
    const manager = new RunManager({
      config: { registry: "x", runDir, pollInterval: 10, waitTimeout: 3000 },
      readRegistry: async () => ({
        getAgent: (id) => ({ id, backend: "claude-code", cwd: repo }),
        listAgents: () => [],
      }),
      transcriptDir: runDir,
      backendFor: () => backend,
      userEnvReader: async () => ({}),
    });
    await assert.rejects(
      () => manager.resume(runId, { runDir, registry: "x" }),
      /resume_refused \(correctable_channel_unavailable\)/,
    );
    assert.equal(spawns, 0, "零 respawn");
    const events = await readTranscript(resolveTranscriptPath(runDir, runId));
    assert.equal(findLatest(events, "run.rerun"), undefined, "转录未写 rerun");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});
