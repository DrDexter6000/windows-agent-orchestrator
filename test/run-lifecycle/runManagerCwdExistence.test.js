// test/run-lifecycle/runManagerCwdExistence.test.js
//
// R7-AB layer 2 — RunManager.start's PREDICTED working directory must be an
// EXISTING directory, refused in the preflight chain BEFORE any side effect
// (runDir creation, transcript write, worktree creation, spawn). This is the
// FOREGROUND family that never goes through dispatchRun: `run` without
// --background (commands/run.js → start) and `retry`.
//
// Same typed error as layer 1 — single SSOT class defined in
// src/runManager.js (re-exported by runDispatch.js); the prediction semantics
// are identical: the explicit cwd option when non-empty, else the registry
// entry's agent.cwd (after the getAgent(id, {cwd}) merge, agent.cwd IS the
// predicted spawn cwd — pinned by RCE-2/RCE-12).
//
// Capability scoping pinned here (RCE-6): the check is keyed on
// backendRequiresExistingDispatchCwd — a backend implementing
// preflightInvocation composes a LOCAL OS invocation and spawns with
// cwd: agent.cwd (the Node ENOENT-blames-the-executable trap), and kimi-web
// (HTTP attach, no preflightInvocation) declares requiresExistingDispatchCwd
// because its serve uses agent.cwd as a local workspace directory and rejects
// a missing cwd only after the run record exists.
//
// Boundaries pinned:
//   1. Refusal faces   — bad registry cwd / bad explicit cwd / exists-but-file
//      all refuse typed with ZERO runDir, ZERO transcript, ZERO worktree,
//      ZERO spawn (RCE-1..RCE-3, RCE-5).
//   2. Acceptance      — existing absolute cwd runs as before (run.started.cwd
//      still recorded); relative "." threads verbatim (RCE-4, RCE-12).
//   3. Channel e2e     — foreground CLI exit non-zero + typed stderr (RCE-7)。
//      （RCE-8 的 workflow agent 节点通道与 RCE-9 的 daemon 通道已随各自
//      子系统退役删除。）
//   4. Ordering        — the cwd refusal precedes the credential check,
//      mirroring layer 1's determinism argument (RCE-10).
//   5. SSOT identity   — start throws the SAME class layer 1 throws (RCE-11).
//   6. Scope invariant — kimi-web-shape backend declares
//      requiresExistingDispatchCwd + bad cwd refuses typed before any side
//      effect (RCE-6).
//   7. Resume channel  — the replay-by-respawn branch re-spawns locally, so
//      the same capability-gated assert covers a cwd deleted between start
//      and resume (RCE-13, R7-C C-5).
//
// Pure group: temp fixtures under os.tmpdir(), fake backends with injectable
// spawn, zero git (createWorktreeFn recorder), zero real dispatch, zero
// provider token. The only real subprocesses are the CLI end-to-end (RCE-7),
// which is REFUSED before any spawn.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { DispatchCwdNotFoundError } from "../../src/runManager.js";
import { readRegistry } from "../../src/registry.js";
import { readTranscript } from "../../src/transcript.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// ===== Helpers =====

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

/** List the .jsonl transcripts in a runs dir (empty list if the dir is absent). */
function listTranscripts(runDir) {
  if (!existsSync(runDir)) return [];
  return readdirSync(runDir).filter((f) => f.endsWith(".jsonl"));
}

// The placeholder cwd shape from the reproduced defect (config/agents.example.json
// researcher entry, pre-R8-1). The shipped template has since been de-placeholdered
// (cwd "." everywhere); these self-built fixtures keep the historical shape purely
// as a deterministic never-exists-on-disk path. Never created on disk here.
const PLACEHOLDER_CWD = "D:/projects/your-project";

/**
 * A fake PROCESS backend: declares preflightInvocation — the same capability
 * marker the M12-14 invocation-budget preflight keys on — so the layer-2 cwd
 * gate applies. spawn is recorded, never a real OS spawn.
 */
function makeProcessBackend() {
  const spawns = [];
  const backend = {
    supportsRoleContract: true,
    sessionOutlivesProcess: false,
    // Structured-policy gate (runManager.js M11-9 closeout) — no-op: this fake
    // expresses any policy; only the cwd gate is under test here.
    validateAgentPolicy() {},
    async preflightInvocation() { /* capability marker only — budget check is not under test */ },
    async spawn(agent, task) {
      spawns.push({ agent, task });
      return {
        backend: "claude-code",
        backendSessionId: "s1",
        messageId: "m1",
        admittedSeq: 1,
        async *events() {
          yield { type: "message", role: "assistant", text: "ok" };
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return { backend, spawns };
}

/**
 * A fake HTTP backend (kimi-web shape): NO preflightInvocation, but declares
 * requiresExistingDispatchCwd (serve uses agent.cwd as a local workspace dir)
 * — the layer-2 cwd gate applies.
 */
function makeHttpBackend() {
  const spawns = [];
  const backend = {
    supportsRoleContract: true,
    sessionOutlivesProcess: false,
    requiresExistingDispatchCwd: true,
    validateAgentPolicy() {},
    async spawn(agent, task) {
      spawns.push({ agent, task });
      return {
        backend: "kimi-web",
        backendSessionId: "s2",
        messageId: "m2",
        admittedSeq: 1,
        async *events() {
          yield { type: "message", role: "assistant", text: "ok" };
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return { backend, spawns };
}

/** RunManager with the REAL readRegistry (getAgent merge semantics) + fake backend. */
function makeManager({ registryPath, runDir, backend, createWorktreeFn, userEnvReader }) {
  return new RunManager({
    config: {
      registry: registryPath,
      runDir,
      pollInterval: 10,
      waitTimeout: 5000,
      timeout: 5000,
      retries: 0,
      defaultIsolation: "none",
    },
    readRegistry,
    backendFor: () => backend,
    userEnvReader: userEnvReader ?? (async () => ({})),
    ...(createWorktreeFn ? { createWorktreeFn } : {}),
  });
}

// =====================================================================
// 1. Refusal faces — typed, zero runDir, zero transcript, zero worktree, zero spawn
// =====================================================================

test("RCE-1: foreground start, registry agent.cwd nonexistent (researcher defect shape) → typed refusal, zero side effects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce1-"));
  const { backend, spawns } = makeProcessBackend();
  const worktrees = [];
  try {
    const registryPath = makeRegistry(dir, {
      researcher: { backend: "claude-code", cwd: PLACEHOLDER_CWD },
    });
    const runDir = join(dir, "runs");
    const manager = makeManager({
      registryPath, runDir, backend,
      createWorktreeFn: async (source) => { worktrees.push(source); return { path: join(dir, "wt"), branch: "wao/x" }; },
    });
    await assert.rejects(
      () => manager.start("researcher", { prompt: "分析这个模块" }),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError", "the SAME typed error as layer 1");
        assert.equal(e.reasonCode, "dispatch_cwd_not_found");
        assert.ok(e.message.includes(resolve(PLACEHOLDER_CWD)), "resolved placeholder path in the message");
        assert.match(e.message, /agent registry entry cwd/, "registry-entry source label");
        return true;
      },
    );
    assert.equal(existsSync(runDir), false, "runDir never created (mkdir happens after the gate)");
    assert.equal(spawns.length, 0, "zero backend spawns");
    assert.equal(worktrees.length, 0, "zero worktree attempts");
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-2: explicit cwd option pointing at a nonexistent path overrides a GOOD registry cwd → typed refusal with flag source", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce2-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    // Mechanism pin: the runner's --cwd reaches start as the cwd option and
    // getAgent(agentId, { cwd }) merges it OVER the registry entry — so the
    // predicted cwd here is the explicit bad path, not the existing registry dir.
    const registryPath = makeRegistry(dir, {
      researcher: { backend: "claude-code", cwd: dir },
    });
    const badCwd = join(dir, "no-such-target");
    const manager = makeManager({ registryPath, runDir: join(dir, "runs"), backend });
    await assert.rejects(
      () => manager.start("researcher", { prompt: "x", cwd: badCwd }),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError");
        assert.equal(e.reasonCode, "dispatch_cwd_not_found");
        assert.ok(e.message.includes(resolve(badCwd)), "the explicit path is the one named");
        assert.match(e.message, /--cwd flag/, "flag source label");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "zero spawns");
    assert.deepEqual(listTranscripts(join(dir, "runs")), [], "zero transcripts");
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-3: predicted cwd exists but is a FILE → refused (spawn would fail on it the same way)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce3-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const fileCwd = join(dir, "not-a-dir.txt");
    writeFileSync(fileCwd, "x", "utf8");
    const manager = makeManager({ registryPath, runDir: join(dir, "runs"), backend });
    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x", cwd: fileCwd }),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError");
        assert.ok(e.message.includes(fileCwd), "the offending path is named");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "zero spawns");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 2. Acceptance faces — existing cwds run exactly as before
// =====================================================================

test("RCE-4: legit registry cwd → start proceeds, run.started.cwd recorded (regression)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce4-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    const manager = makeManager({ registryPath, runDir, backend });
    const run = await manager.start("coder_low", { prompt: "hello" });
    assert.ok(run.runId, "start resolves and returns a run handle");
    assert.equal(spawns.length, 1, "backend spawned exactly once");
    assert.equal(spawns[0].agent.cwd, dir, "effective cwd is the (existing) registry cwd");
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(resolveTranscriptPath(runDir, run.runId));
    const started = events.find((e) => e.type === "run.started");
    assert.equal(started.cwd, dir, "run.started.cwd still recorded from the resolved agent cwd");
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-5: delivery run, worktree SOURCE directory (agent.cwd) missing → typed refusal BEFORE worktree creation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce5-"));
  const { backend, spawns } = makeProcessBackend();
  const worktrees = [];
  try {
    // The checked path is the worktree SOURCE directory (agent.cwd / explicit
    // cwd) — the worktree itself is WAO-created and always exists.
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: PLACEHOLDER_CWD },
    });
    const runDir = join(dir, "runs");
    const manager = makeManager({
      registryPath, runDir, backend,
      createWorktreeFn: async (source) => { worktrees.push(source); return { path: join(dir, "wt"), branch: "wao/x" }; },
    });
    await assert.rejects(
      () => manager.start("coder_low", {
        prompt: "deliver",
        isolate: true,
        delivery: {
          mode: "git_commit_v1",
          allowedPaths: ["src"],
          verificationCommands: ["npm test"],
        },
      }),
      (e) => e.name === "DispatchCwdNotFoundError",
    );
    assert.equal(worktrees.length, 0, "zero worktree creation attempts (refusal precedes)");
    assert.equal(existsSync(runDir), false, "runDir never created");
    assert.equal(spawns.length, 0, "zero spawns");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 3. Scope invariant — kimi-web-shape backend requires existing cwd
// =====================================================================

test("RCE-6: kimi-web-shape backend (requiresExistingDispatchCwd) + nonexistent cwd → typed refusal, zero side effects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce6-"));
  const { backend, spawns } = makeHttpBackend();
  try {
    // kimi-web shape: HTTP attach (no local spawn), but the serve uses
    // agent.cwd as a local workspace directory; the declared capability makes
    // the same gate refuse before runDir/transcript/worktree/spawn.
    const registryPath = makeRegistry(dir, {
      surveyor: { backend: "kimi-web", cwd: PLACEHOLDER_CWD, serveUrl: "http://127.0.0.1:4299", model: { id: "kimi-code/k3" }, tokenEnv: "RCE6_KW_TEST_TOKEN" },
    });
    const manager = makeManager({ registryPath, runDir: join(dir, "runs"), backend });
    await assert.rejects(
      () => manager.start("surveyor", { prompt: "x" }),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError");
        assert.equal(e.reasonCode, "dispatch_cwd_not_found");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "zero spawns");
    assert.equal(existsSync(join(dir, "runs")), false, "runDir never created");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 4. Channel end-to-end — foreground CLI
// =====================================================================

test("RCE-7: CLI e2e — foreground run + bad-cwd registry fixture → exit non-zero, stderr typed + path, run-dir zero .jsonl", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce7-"));
  try {
    const registryPath = makeRegistry(dir, {
      researcher: { backend: "claude-code", cwd: PLACEHOLDER_CWD },
    });
    const runDir = join(dir, "runs");
    // Foreground (no --background): commands/run.js → manager.start directly.
    const r = spawnSync(process.execPath, [
      "src/cli.js", "run", "researcher",
      "--prompt", "x",
      "--registry", registryPath,
      "--run-dir", runDir,
    ], { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, WAO_SKIP_VERSION_GUARD: "1" }, timeout: 30000 });
    assert.notEqual(r.status, 0, "the refused run must exit non-zero");
    assert.match(r.stderr, /dispatch_cwd_not_found/, "stderr carries the closed-set reason code");
    assert.match(r.stderr, /dispatch working directory does not exist/, "stderr carries the typed refusal");
    assert.ok(r.stderr.includes(resolve(PLACEHOLDER_CWD)), `stderr names the resolved path, got: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /node\.exe ENOENT/, "no misleading executable-ENOENT face");
    assert.deepEqual(listTranscripts(runDir), [], "run-dir has zero .jsonl — runDir never created");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 5. Ordering + SSOT identity
// =====================================================================

test("RCE-10: bad cwd AND missing required credential → the cwd refusal wins (deterministic, env-independent — mirrors layer 1)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce10-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    // The agent ALSO lacks its required credential env (machine-dependent
    // face). The cwd gate sits BEFORE the credential check — mirroring layer
    // 1's ordering — so the refusal is the deterministic, env-independent one.
    const registryPath = makeRegistry(dir, {
      coder_low: {
        backend: "deepseek-acp",
        cwd: PLACEHOLDER_CWD,
        credentialEnv: "RCE10_NO_SUCH_KEY",
      },
    });
    const manager = makeManager({ registryPath, runDir: join(dir, "runs"), backend });
    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x" }),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError", "the cwd refusal, not the credential error");
        assert.doesNotMatch(e.message, /missing required credential/i);
        return true;
      },
    );
    assert.equal(spawns.length, 0);
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-11: start throws the SAME SSOT class layer 1 throws (single class definition, two authorities)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce11-"));
  const { backend } = makeProcessBackend();
  const { DispatchCwdNotFoundError: fromDispatch } = await import("../../src/application/runDispatch.js");
  try {
    const registryPath = makeRegistry(dir, {
      researcher: { backend: "claude-code", cwd: PLACEHOLDER_CWD },
    });
    const manager = makeManager({ registryPath, runDir: join(dir, "runs"), backend });
    await assert.rejects(
      () => manager.start("researcher", { prompt: "x" }),
      (e) => {
        assert.ok(e instanceof DispatchCwdNotFoundError, "instanceof the SSOT class");
        assert.ok(e instanceof fromDispatch, "instanceof the class re-exported by runDispatch.js (layer 1 surface)");
        return true;
      },
    );
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 6. Acceptance — relative cwd threads verbatim (spawn semantics unchanged)
// =====================================================================

test("RCE-12: explicit relative cwd that exists (\".\") → accepted, threaded RESOLVED-ABSOLUTE to the backend (TD-198)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce12-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const manager = makeManager({ registryPath, runDir: join(dir, "runs"), backend });
    const run = await manager.start("coder_low", { prompt: "x", cwd: "." });
    assert.ok(run.runId, "a relative-but-existing cwd starts as before");
    assert.equal(spawns.length, 1);
    // TD-198 (2026-10-03): the OLD verbatim-relative contract is exactly the
    // defect — a relative spawn cwd carries no workspace identity (ownership
    // verifier rejects it; deepseek-acp refuses it). The resolved-absolute
    // path now flows to the backend through the single resolve authority.
    assert.equal(spawns[0].agent.cwd, resolve("."), "threaded resolved-absolute (TD-198 single authority)");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 7. Resume channel (R7-C C-5) — the replay re-spawn is a local spawn too
// =====================================================================

test("RCE-13: resume, non-delivery run whose started cwd no longer exists → typed refusal BEFORE any append/spawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce13-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    // A submitted (non-terminal) run transcript whose run.started.cwd points
    // at a directory that does not exist on this machine — the "cwd deleted
    // between start and resume" shape. The fake process backend declares
    // preflightInvocation and has NO streamEvents, so resume routes it into
    // the replay-by-respawn branch (a LOCAL re-spawn with cwd: agent.cwd) —
    // exactly the branch the C-5 assert guards. Without it, the re-spawn
    // would hit the misleading executable-ENOENT face (the R7-AB defect)
    // again on the resume channel.
    const registryPath = makeRegistry(dir, {
      researcher: { backend: "claude-code", cwd: PLACEHOLDER_CWD },
    });
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const runId = "run_rce13_resume";
    const lines = [
      { seq: 1, runId, agentId: "researcher", type: "run.started", backend: "claude-code", cwd: PLACEHOLDER_CWD },
      { seq: 2, runId, agentId: "researcher", type: "prompt.sent", prompt: "x" },
      { seq: 3, runId, agentId: "researcher", type: "run.state_change", from: null, to: "pending", reason: "created" },
      { seq: 4, runId, agentId: "researcher", type: "run.state_change", from: "pending", to: "submitted", reason: "spawned" },
      { seq: 5, runId, agentId: "researcher", type: "session.created", backend: "claude-code", backendSessionId: "s-rce13" },
    ];
    writeFileSync(join(runDir, `${runId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
    const manager = makeManager({ registryPath, runDir, backend });
    await assert.rejects(
      () => manager.resume(runId),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError", "the same typed error as start (layer 2)");
        assert.equal(e.reasonCode, "dispatch_cwd_not_found");
        assert.ok(e.message.includes(resolve(PLACEHOLDER_CWD)), "the re-spawn cwd is the one named");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "zero re-spawns for the refused resume");
    // Transcript bytes unchanged: no run.rerun append happened before the refusal.
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(resolveTranscriptPath(runDir, runId));
    assert.equal(events.length, lines.length, "no events appended by the refused resume");
    assert.equal(events.some((e) => e.type === "run.rerun"), false, "no run.rerun fact");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 7b. 只读重放（resume replay）——存在性检查与实际执行目录同一个值
// =====================================================================

/** 手写非终态转录（R13-C 绑定读要求每行带 runId+agentId）。readOnly 时带
 *  run.read_only_declared 与 worktreePath（本轮实际执行克隆）。 */
function writeReplayTranscript(runDir, runId, { agentId, backend, cwd, worktreePath, readOnly = true, model }) {
  mkdirSync(runDir, { recursive: true });
  const events = [
    {
      type: "run.started", runId, agentId, backend, cwd,
      ...(model ? { model } : {}),
      ...(worktreePath ? { worktreePath, worktreeBranch: `wao/${runId}`, worktreeStrategy: "ephemeral" } : {}),
    },
    ...(readOnly ? [{ type: "run.read_only_declared", runId, agentId }] : []),
    { type: "session.created", runId, agentId, backend, backendSessionId: "s_old" },
    { type: "prompt.sent", runId, agentId, prompt: "do it" },
    { type: "run.state_change", runId, agentId, from: "pending", to: "submitted", reason: "spawned" },
  ].map((e, i) => ({ seq: i + 1, ts: `2026-12-01T00:00:0${i}.000Z`, ...e }));
  writeFileSync(join(runDir, `${runId}.jsonl`), events.map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
}

const KIMI_REGISTRY_ENTRY = {
  backend: "kimi-web",
  serveUrl: "http://127.0.0.1:4299",
  model: { id: "kimi-code/k3" },
  tokenEnv: "RCE_REPLAY_KW_TEST_TOKEN",
};

test("RCE-15: 只读重放源目录已消失但隔离克隆还在 → 检查与后端调用都用克隆（process 与 kimi-web 各一条）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce15-"));
  try {
    for (const c of [
      { label: "process", agentId: "coder_low", backendName: "claude-code", make: makeProcessBackend, entry: {} },
      { label: "kimi-web", agentId: "surveyor", backendName: "kimi-web", make: makeHttpBackend, entry: KIMI_REGISTRY_ENTRY },
    ]) {
      const caseDir = join(dir, c.label);
      mkdirSync(caseDir, { recursive: true });
      const sourceCwd = join(caseDir, "source-gone");
      mkdirSync(sourceCwd, { recursive: true });
      rmSync(sourceCwd, { recursive: true, force: true });
      const clonePath = join(caseDir, "clone");
      mkdirSync(clonePath, { recursive: true });
      const registryPath = makeRegistry(caseDir, {
        [c.agentId]: { ...c.entry, backend: c.backendName, cwd: sourceCwd },
      });
      const runDir = join(caseDir, "runs");
      const runId = `run_rce15_${c.label.replace(/-/g, "")}`;
      writeReplayTranscript(runDir, runId, {
        agentId: c.agentId, backend: c.backendName, cwd: sourceCwd, worktreePath: clonePath, readOnly: true,
        model: c.entry.model,
      });
      const { backend, spawns } = c.make();
      const manager = makeManager({
        registryPath, runDir, backend,
        userEnvReader: async (name) => (name === KIMI_REGISTRY_ENTRY.tokenEnv ? "test-token-value" : undefined),
      });
      const resumed = await manager.resume(runId);
      assert.equal(resumed?.runId, runId, `${c.label}: resume 成立`);
      assert.equal(spawns.length, 1, `${c.label}: 重放后端恰一次`);
      assert.equal(spawns[0].agent.cwd, clonePath, `${c.label}: 后端收到克隆目录（不是已消失的源目录）`);
      assert.equal(existsSync(sourceCwd), false, `${c.label}: 源目录确实已消失`);
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-16: 只读重放实际执行目录（克隆）也没了 → 零副作用拒（process 与 kimi-web 各一条）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce16-"));
  try {
    for (const c of [
      { label: "process", agentId: "coder_low", backendName: "claude-code", make: makeProcessBackend, entry: {} },
      { label: "kimi-web", agentId: "surveyor", backendName: "kimi-web", make: makeHttpBackend, entry: KIMI_REGISTRY_ENTRY },
    ]) {
      const caseDir = join(dir, c.label);
      mkdirSync(caseDir, { recursive: true });
      const sourceCwd = join(caseDir, "source-gone");
      const clonePath = join(caseDir, "clone-missing");
      const registryPath = makeRegistry(caseDir, {
        [c.agentId]: { ...c.entry, backend: c.backendName, cwd: sourceCwd },
      });
      const runDir = join(caseDir, "runs");
      const runId = `run_rce16_${c.label.replace(/-/g, "")}`;
      writeReplayTranscript(runDir, runId, {
        agentId: c.agentId, backend: c.backendName, cwd: sourceCwd, worktreePath: clonePath, readOnly: true,
        model: c.entry.model,
      });
      const transcriptPath = join(runDir, `${runId}.jsonl`);
      const before = readFileSync(transcriptPath, "utf8");
      const { backend, spawns } = c.make();
      const manager = makeManager({ registryPath, runDir, backend });
      await assert.rejects(() => manager.resume(runId), `${c.label}: 实际执行目录缺失应拒绝`);
      assert.equal(spawns.length, 0, `${c.label}: 零 backend spawn`);
      assert.equal(readFileSync(transcriptPath, "utf8"), before, `${c.label}: 转录字节不变（零认领/零追加）`);
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-16b: kimi-web 非只读重放源目录缺失 → DispatchCwdNotFoundError 且零副作用", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce16b-"));
  const { backend, spawns } = makeHttpBackend();
  try {
    const registryPath = makeRegistry(dir, {
      surveyor: { ...KIMI_REGISTRY_ENTRY, cwd: PLACEHOLDER_CWD },
    });
    const runDir = join(dir, "runs");
    const runId = "run_rce16b_kimi_resume";
    writeReplayTranscript(runDir, runId, {
      agentId: "surveyor", backend: "kimi-web", cwd: PLACEHOLDER_CWD, worktreePath: null, readOnly: false,
      model: KIMI_REGISTRY_ENTRY.model,
    });
    const transcriptPath = join(runDir, `${runId}.jsonl`);
    const before = readFileSync(transcriptPath, "utf8");
    const manager = makeManager({
      registryPath, runDir, backend,
      userEnvReader: async (name) => (name === KIMI_REGISTRY_ENTRY.tokenEnv ? "test-token-value" : undefined),
    });
    await assert.rejects(
      () => manager.resume(runId),
      (e) => {
        assert.equal(e.name, "DispatchCwdNotFoundError");
        assert.equal(e.reasonCode, "dispatch_cwd_not_found");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "零 backend spawn");
    assert.equal(readFileSync(transcriptPath, "utf8"), before, "转录字节不变");
  } finally {
    cleanupDir(dir);
  }
});

test("RCE-17: kimi-web 有效显式 --cwd 覆盖已失效的 registry 默认 cwd → 照常执行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-rce17-"));
  const { backend, spawns } = makeHttpBackend();
  try {
    const registryPath = makeRegistry(dir, {
      surveyor: { ...KIMI_REGISTRY_ENTRY, cwd: PLACEHOLDER_CWD },
    });
    const manager = makeManager({
      registryPath,
      runDir: join(dir, "runs"),
      backend,
      userEnvReader: async (name) => (name === KIMI_REGISTRY_ENTRY.tokenEnv ? "test-token-value" : undefined),
    });
    const run = await manager.start("surveyor", { prompt: "x", cwd: dir });
    assert.ok(run.runId, "显式 cwd 有效 → start 成立");
    assert.equal(spawns.length, 1, "后端恰一次");
    assert.equal(spawns[0].agent.cwd, dir, "实际执行目录是显式 cwd，不因 registry 默认 cwd 失效被拒");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// TD-198 (2026-10-03) — absolute ownership cwd from the single resolve
// authority. A relative cwd (registry "." or a relative --cwd) carries no
// workspace identity: the ownership verifier rejects it ("unprovable
// ownership workspace") and deepseek-acp refuses it at spawn. run.started.cwd
// and the spawn cwd must both be the resolvePredictedDispatchCwd result.
// =====================================================================

test("TD198-1: registry cwd \".\" → run.started.cwd is ABSOLUTE and the spawn cwd matches it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td198-1-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: "." } });
    const runDir = join(dir, "runs");
    const manager = makeManager({ registryPath, runDir, backend });
    const run = await manager.start("coder_low", { prompt: "x" });

    const events = await readTranscript(resolveTranscriptPath(runDir, run.runId));
    const started = events.find((e) => e.type === "run.started");
    assert.ok(started, "run.started recorded");
    assert.equal(started.cwd, resolve("."), "run.started.cwd is the resolved ABSOLUTE path");
    assert.ok(isAbsolute(started.cwd), "recorded cwd is absolute");
    assert.equal(spawns.length, 1, "one spawn");
    assert.equal(spawns[0].agent.cwd, resolve("."), "spawn agent.cwd is the same absolute path (one authority)");
  } finally {
    cleanupDir(dir);
  }
});

test("TD198-2: explicit RELATIVE --cwd → both the fact and the spawn carry the resolved absolute", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td198-2-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    const manager = makeManager({ registryPath, runDir, backend });
    const run = await manager.start("coder_low", { prompt: "x", cwd: "." });

    const events = await readTranscript(resolveTranscriptPath(runDir, run.runId));
    const started = events.find((e) => e.type === "run.started");
    assert.equal(started.cwd, resolve("."), "explicit relative --cwd resolves against process.cwd()");
    assert.equal(spawns[0].agent.cwd, resolve("."), "spawn cwd matches the fact");
  } finally {
    cleanupDir(dir);
  }
});

test("TD198-3: explicit ABSOLUTE --cwd → recorded byte-identically (normalization is idempotent)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td198-3-"));
  const { backend, spawns } = makeProcessBackend();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    const manager = makeManager({ registryPath, runDir, backend });
    const run = await manager.start("coder_low", { prompt: "x", cwd: dir });

    const events = await readTranscript(resolveTranscriptPath(runDir, run.runId));
    const started = events.find((e) => e.type === "run.started");
    assert.equal(started.cwd, dir, "absolute cwd threads byte-identically");
    assert.equal(spawns[0].agent.cwd, dir, "spawn cwd unchanged for absolute input");
  } finally {
    cleanupDir(dir);
  }
});
