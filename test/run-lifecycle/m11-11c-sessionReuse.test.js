// test/m11-11c-sessionReuse.test.js
//
// M11-11C: expert session reuse — TDD tests (RED → GREEN).
//
// Feature: when the same MCP Lead session asks the same configured reusable
// expert another non-delivery question in the same bound Git workspace, WAO
// reuses the provider-native conversation (Claude Code session) for context/
// cache, while creating a NEW WAO run/transcript for independent supervision.
//
// Deliverable boundary: ONLY expert session reuse. No terminal-run follow-up,
// no tester handoff, no forecast removal, no stop-wording changes.
//
// Contract coverage (deterministic, no model calls):
//   1. registry policy sessionReuse:"lead_workspace" validated as a closed set;
//      agents without it retain current behavior (no --session-reuse-json).
//   2. reuse identity = Lead session + canonical bound workspace + canonical
//      agentId. Lead identity is server-owned/injectable, never exposed by MCP.
//   3. every request = fresh runId + transcript; backend conversation is the
//      only reused object.
//   4. reuse is strictly non-delivery; delivery dispatch always starts fresh.
//   5. provider-neutral: Claude Code first turn --session-id <uuid>, later turn
//      --resume <same uuid>; uuid derived deterministically; raw ids never
//      exposed via MCP.
//   6. resumable only after prior matching transcript has session.created;
//      non-terminal prior run → fail before new transcript/fork with a fixed
//      actionable busy error; never concurrently drive the same provider session.
//   7. backend that cannot express the reuse policy fails closed before spawn.
//   8. only bounded routing facts persisted; MCP never returns backendSessionId,
//      Lead id, workspace path, prompt, argv, PID, or provider payload.
//   9. registry_list projects configured reuse mode (nullable).
//  10. tracked example configures researcher + auditor as reusable.
//  11. docs live in existing SSOT locations.
//
// Causal chain proven: dispatchRun → detached runner argv → runBackground →
// RunManager → Claude backend compilation (not only a helper).

import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync, appendFileSync } from "node:fs";
import { resolveTranscriptPath, listTranscriptsDeep } from "../../src/projectBuckets.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { normalizeAgent } from "../../src/registry.js";
import { readTranscript, findState, findLatest } from "../../src/transcript.js";
import { dispatchRun as dispatchRunService, ReuseBusyError } from "../../src/application/runDispatch.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

// 第 266 批：派发服务接**入口合成的注册表句柄**（服务不再读盘）。测试入口=本包装器：
// 把盘上路径用同一个合成器换成句柄（车道表取本安装表，与改前缺省读法同一份）。
const dispatchRun = (input) => dispatchRunService(
  input.registryPath && !input.registry
    ? { ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) }
    : input,
);
import {
  SESSION_REUSE_MODES,
  isValidSessionReuseMode,
  deriveOpaqueUuid,
  deriveReuseKeyHash,
  resolveReuseTurn,
  resolveLineageFirstTurn,
  resolveLineageContinuationTurn,
  deriveLineageReuseKeyHash,
  reuseSlotLockName,
  validateSessionReuseRouting,
  createReuseStore,
  createLineageStore,
} from "../../src/application/sessionReuse.js";
import { ClaudeCodeBackend } from "../../src/backends/claudeCode.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { runBackground, runMain } from "../../src/backgroundRunner.js";
import { createWaoMcpServer } from "../../src/mcp/server.js";
import { CLAUDE_OAUTH_TOKEN_ENV } from "../../src/envPolicy.js";

// 本测试进程可能运行在 WAO worker 上下文里：nested-dispatch 守卫（决定 0047）按
// WAO_IN_WORKER 血统标记拒绝向下派发，真 RunManager.start / dispatchRun 走不到。删掉
// 血统标记并启用守卫自带的 Lead 豁免（WAO_ALLOW_NESTED_DISPATCH=1），模拟普通
// Lead/Host 侧调用环境——只影响本测试进程（同 leadWorkspaceClone.test.js 的写法）。
delete process.env.WAO_IN_WORKER;
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

// 决定 0114：claude-code 的 sessionReuse 稳定配置目录只在长期令牌模式下建立。
// 本文件所有 claude 复用用例都走真实 backend，测试期给一个假令牌（宿主是否已
// 迁移长期令牌不得改变结局），跑完恢复。
const SESSION_REUSE_TOKEN = "m11c-session-dummy-token";
// 决定 0114：会话目录父目录注入本文件临时根并整体清理——测试不得在真实 %TEMP%
// 留 wao-claude-session-* 目录。凭据源同样注入 fixture：普通运行路径只从这里
// 拷贝假凭据，绝不复制真实 ~/.claude/.credentials.json；终态统一 dispose。
let sessionDirRoot = null;
let credentialsSource = null;
const backends = [];
let restoreProcessToken = () => {};
before(() => {
  const prev = Object.getOwnPropertyDescriptor(process.env, CLAUDE_OAUTH_TOKEN_ENV);
  process.env[CLAUDE_OAUTH_TOKEN_ENV] = SESSION_REUSE_TOKEN;
  restoreProcessToken = () => {
    if (prev === undefined) delete process.env[CLAUDE_OAUTH_TOKEN_ENV];
    else process.env[CLAUDE_OAUTH_TOKEN_ENV] = prev.value;
  };
  sessionDirRoot = mkdtempSync(join(tmpdir(), "wao-m11c-session-root-"));
  credentialsSource = join(sessionDirRoot, "fixture.credentials.json");
  writeFileSync(credentialsSource, JSON.stringify({ claudeAiOauth: { accessToken: "dummy-not-a-real-token" } }), "utf8");
});
after(async () => {
  for (const backend of backends) await backend.dispose();
  restoreProcessToken();
  if (sessionDirRoot) cleanupDir(sessionDirRoot);
});

function makeClaudeBackend(options = {}) {
  const backend = new ClaudeCodeBackend({
    sessionConfigDirRoot: sessionDirRoot,
    oauthCredentialsSource: credentialsSource,
    ...options,
  });
  backends.push(backend);
  return backend;
}

// ===== Helpers =====

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

// 谱系 workspace 要过与 run_continue 同一个 Git 顶层证明（决定 0133）：续修谱系根的
// 用例需要一个真 Git 仓作为绑定工作区。
function initGitRepo(dir) {
  const run = (cmd) => execSync(cmd, { cwd: dir, stdio: "pipe" });
  run("git init");
  run("git config user.email t@t.com");
  run("git config user.name T");
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  run("git add -A");
  run("git commit -m init");
}
function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// Fake detached spawn: records the call, returns an unref-able handle (runner
// never actually runs — the transcript stays pending, which is what the busy
// check relies on).
function makeFakeSpawn() {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { unref() {} };
  };
  return { fakeSpawn, calls };
}

// A UUID v4 string: 8-4-4-4-12 hex, version nibble 4, variant 8/9/a/b.
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Fake child for ClaudeCodeBackend: a capturing spawnFn that returns an
// EventEmitter child emitting 'spawn' then 'close'(0), so the backend compiles
// argv (buildArgs) and the events stream can reach done(completed) without a
// real subprocess or model.
function makeCapturingSpawn() {
  const captures = [];
  const spawnFn = (binary, args, opts) => {
    captures.push({ binary, args: [...args], opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4242 + captures.length;
    setImmediate(() => {
      child.emit("spawn");
      setImmediate(() => child.emit("close", 0));
    });
    return child;
  };
  return { spawnFn, captures };
}

function makeScriptedClaudeSpawn(lines) {
  const captures = [];
  const spawnFn = (binary, args, opts) => {
    captures.push({ binary, args: [...args], opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = 4343 + captures.length;
    child.exitCode = null;
    child.signalCode = null;
    setImmediate(() => {
      child.emit("spawn");
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(`${lines.join("\n")}\n`, "utf8"));
        child.exitCode = 0;
        child.emit("close", 0);
      });
    });
    return child;
  };
  return { spawnFn, captures };
}

function reusableClaudeAgent(dir, extra = {}) {
  return {
    backend: "claude-code",
    binary: "fake-claude",
    cwd: dir,
    model: { id: "glm-5.2" },
    sessionReuse: "lead_workspace",
    ...extra,
  };
}

// =====================================================================
// Contract 1: registry sessionReuse is a closed set; absent ⇒ current behavior
// =====================================================================

test("M11-11C REG-1: sessionReuse:'lead_workspace' normalizes through", () => {
  const a = normalizeAgent("researcher", reusableClaudeAgent("D:/proj"));
  assert.equal(a.sessionReuse, "lead_workspace", "sessionReuse carried through normalizeAgent");
});

test("M11-11C REG-2: invalid sessionReuse mode rejected (closed set)", () => {
  const bad = ["lead-workspace", " Lead_workspace ", "session", "always", "LEAD_WORKSPACE", 1, true, {}];
  for (const mode of bad) {
    assert.throws(
      () => normalizeAgent("researcher", { ...reusableClaudeAgent("D:/proj"), sessionReuse: mode }),
      /sessionReuse|reuse/i,
      `invalid sessionReuse ${JSON.stringify(mode)} must be rejected`,
    );
  }
});

test("M11-11C REG-3: absent sessionReuse keeps current behavior (nullable)", () => {
  const a = normalizeAgent("coder_low", { backend: "claude-code", cwd: "D:/proj", model: { id: "m" } });
  assert.equal(a.sessionReuse, undefined, "non-reusable agent has no sessionReuse");
});

test("M11-11C REG-4: SESSION_REUSE_MODES is the frozen closed set", () => {
  assert.ok(Object.isFrozen(SESSION_REUSE_MODES));
  assert.deepEqual([...SESSION_REUSE_MODES], ["lead_workspace"]);
  assert.equal(isValidSessionReuseMode("lead_workspace"), true);
  assert.equal(isValidSessionReuseMode("nope"), false);
  assert.equal(isValidSessionReuseMode(undefined), false);
});

test("M11-11C ROUTE-1: valid routing envelope passes unchanged (first 3-key / resume 4-key with priorRunId)", () => {
  const first = {
    mode: "lead_workspace",
    turn: "first",
    opaqueUuid: "12345678-1234-4abc-8def-1234567890ab",
  };
  assert.equal(validateSessionReuseRouting(first), first);
  const resume = {
    mode: "lead_workspace",
    turn: "resume",
    opaqueUuid: "12345678-1234-4abc-8def-1234567890ab",
    priorRunId: "run_prior_20260921",
  };
  assert.equal(validateSessionReuseRouting(resume), resume);
});

test("M11-11C ROUTE-2: malformed routing never degrades into a fresh conversation", () => {
  const invalid = [
    null,
    {},
    { mode: "lead_workspace", turn: "other", opaqueUuid: "12345678-1234-4abc-8def-1234567890ab" },
    { mode: "lead_workspace", turn: "first", opaqueUuid: "not-a-uuid" },
    {
      mode: "lead_workspace",
      turn: "first",
      opaqueUuid: "12345678-1234-4abc-8def-1234567890ab",
      extra: true,
    },
    // §3.6/R2：resume 必须携带合法 priorRunId（缺失/非串/坏形状/带路径分隔符都拒）。
    { mode: "lead_workspace", turn: "resume", opaqueUuid: "12345678-1234-4abc-8def-1234567890ab" },
    { mode: "lead_workspace", turn: "resume", opaqueUuid: "12345678-1234-4abc-8def-1234567890ab", priorRunId: 42 },
    { mode: "lead_workspace", turn: "resume", opaqueUuid: "12345678-1234-4abc-8def-1234567890ab", priorRunId: "../evil" },
    { mode: "lead_workspace", turn: "resume", opaqueUuid: "12345678-1234-4abc-8def-1234567890ab", priorRunId: ".hidden" },
    // first 轮禁止携带 priorRunId（无前任；形状不放宽成"任意额外键"）。
    {
      mode: "lead_workspace",
      turn: "first",
      opaqueUuid: "12345678-1234-4abc-8def-1234567890ab",
      priorRunId: "run_prior_20260921",
    },
  ];
  for (const value of invalid) {
    assert.throws(
      () => validateSessionReuseRouting(value),
      /invalid internal routing envelope/,
    );
  }
});

// =====================================================================
// Contract 2 + 5: opaque UUID derivation — deterministic, isolated, valid v4
// =====================================================================

test("M11-11C UUID-1: deriveOpaqueUuid is a valid RFC4122 v4 uuid", () => {
  const uuid = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  assert.match(uuid, UUID_V4, "opaque uuid is a well-formed v4 uuid");
});

test("M11-11C UUID-2: same identity ⇒ same opaque uuid (deterministic)", () => {
  const a = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  const b = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  assert.equal(a, b, "deterministic for the same triple");
});

test("M11-11C UUID-3: cross-workspace isolation", () => {
  const a = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  const b = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/other", agentId: "researcher" });
  assert.notEqual(a, b, "different workspace ⇒ different uuid");
});

test("M11-11C UUID-4: cross-Lead isolation", () => {
  const a = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  const b = deriveOpaqueUuid({ leadSession: "lead-B", workspace: "D:/proj", agentId: "researcher" });
  assert.notEqual(a, b, "different Lead session ⇒ different uuid");
});

test("M11-11C UUID-5: cross-agent isolation", () => {
  const a = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  const b = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "auditor" });
  assert.notEqual(a, b, "different agentId ⇒ different uuid");
});

test("M11-11C UUID-6: workspace path-form tolerance (same dir described differently)", () => {
  const a = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/projects/app", agentId: "researcher" });
  const bs = [
    "D:\\projects\\app",
    "D:/projects/app/",
    "D://projects//app",
    "d:/projects/app", // drive-letter case folds (Windows identity semantics)
  ];
  for (const w of bs) {
    const b = deriveOpaqueUuid({ leadSession: "lead-A", workspace: w, agentId: "researcher" });
    assert.equal(b, a, `workspace ${JSON.stringify(w)} must canonicalize to the same uuid`);
  }
});

test("M11-11C UUID-7: opaque uuid never contains raw Lead id / workspace / agentId", () => {
  const uuid = deriveOpaqueUuid({
    leadSession: "lead-SECRET-session-id",
    workspace: "D:/secret/path",
    agentId: "researcher",
  });
  assert.ok(!uuid.includes("lead-SECRET"), "no Lead id fragment in opaque uuid");
  assert.ok(!uuid.includes("secret"), "no workspace fragment in opaque uuid");
  assert.ok(!uuid.includes("researcher"), "no agentId fragment in opaque uuid");
});

test("M11-11C KEY-1: deriveReuseKeyHash is a stable sha256 hex, isolated", () => {
  const k1 = deriveReuseKeyHash({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  const k2 = deriveReuseKeyHash({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
  const k3 = deriveReuseKeyHash({ leadSession: "lead-A", workspace: "D:/proj", agentId: "auditor" });
  assert.match(k1, /^[0-9a-f]{64}$/, "key hash is sha256 hex");
  assert.equal(k1, k2, "deterministic");
  assert.notEqual(k1, k3, "isolated across agents");
});

// =====================================================================
// Contract 6: resolveReuseTurn — first / resume / busy / crashed / stale
// =====================================================================

async function seedTranscript(runDir, runId, agentId, { terminal, sessionCreated } = {}) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId });
  await t.transitionState(null, "pending", "seed");
  await t.append("run.started", { backend: "claude-code" });
  if (sessionCreated) {
    await t.append("session.created", { backend: "process", backendSessionId: "proc_1" });
  }
  await t.transitionState("pending", "submitted", "seed");
  if (terminal) {
    await t.transitionState("submitted", "completed", "seed_done", {
      factEvents: [{ type: "run.completed", payload: {} }],
    });
  }
  return t;
}

test("M11-11C TURN-1: no prior routing entry ⇒ first turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn1-"));
  try {
    const decision = await resolveReuseTurn({
      runDir: dir, runId: "run_new_1",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    assert.equal(decision.kind, "first");
    assert.equal(decision.routing.mode, "lead_workspace");
    assert.equal(decision.routing.turn, "first");
    assert.match(decision.routing.opaqueUuid, UUID_V4);
    // Routing slot claimed for the new runId.
    const entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${deriveReuseKeyHash({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" })}.json`), "utf8"));
    assert.equal(entry.runId, "run_new_1");
  } finally { cleanupDir(dir); }
});

test("M11-11C TURN-2: prior terminal run WITH session.created ⇒ resume turn (same opaque uuid)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn2-"));
  try {
    await resolveReuseTurn({
      runDir: dir, runId: "run_first_2",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    await seedTranscript(dir, "run_first_2", "researcher", { terminal: true, sessionCreated: true });

    const decision = await resolveReuseTurn({
      runDir: dir, runId: "run_resume_2",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    assert.equal(decision.kind, "resume");
    assert.equal(decision.routing.turn, "resume");
    const expectedUuid = deriveOpaqueUuid({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
    assert.equal(decision.routing.opaqueUuid, expectedUuid, "resume reuses the same opaque uuid");
    // §3.6/R2：resume 信封携带前任 WAO runId（provider session id 绝不进信封/argv）。
    assert.equal(decision.routing.priorRunId, "run_first_2", "resume envelope carries the prior WAO runId");
    // Slot now points at the newest run.
    const entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${deriveReuseKeyHash({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" })}.json`), "utf8"));
    assert.equal(entry.runId, "run_resume_2");
  } finally { cleanupDir(dir); }
});

test("M11-11C TURN-3: prior NON-terminal run ⇒ busy (never concurrently drive same provider session)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn3-"));
  try {
    await resolveReuseTurn({
      runDir: dir, runId: "run_active_3",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    // Prior run is pending (in-flight) but never reached session.created.
    await seedTranscript(dir, "run_active_3", "researcher", { terminal: false, sessionCreated: false });

    const decision = await resolveReuseTurn({
      runDir: dir, runId: "run_second_3",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    assert.equal(decision.kind, "busy", "non-terminal prior run ⇒ busy");
    assert.equal(decision.activeRunId, "run_active_3", "busy reports the active runId (server-side only)");
  } finally { cleanupDir(dir); }
});

test("M11-11C TURN-4: prior terminal run WITHOUT session.created ⇒ first (crashed before backend conversation)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn4-"));
  try {
    await resolveReuseTurn({
      runDir: dir, runId: "run_crash_4",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    // Terminal failed but session.created never written (spawn failed pre-session).
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const t = new JsonlTranscript(join(dir, "run_crash_4.jsonl"), { runId: "run_crash_4", agentId: "researcher" });
    await t.transitionState(null, "pending", "seed");
    await t.transitionState("pending", "failed", "crashed_pre_session");

    const decision = await resolveReuseTurn({
      runDir: dir, runId: "run_new_4",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    assert.equal(decision.kind, "first", "terminal without session.created ⇒ no provider session to resume ⇒ first");
    assert.equal(decision.routing.turn, "first");
  } finally { cleanupDir(dir); }
});

test("M11-11C TURN-5: independent triples never collide (cross-lead / cross-workspace / cross-agent all first)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn5-"));
  try {
    const base = { runDir: dir, workspace: "D:/proj", agentId: "researcher", runId: "r_a" };
    const dA = await resolveReuseTurn({ ...base, leadSession: "lead-A", runId: "r_a" });
    const dB = await resolveReuseTurn({ ...base, leadSession: "lead-B", runId: "r_b" });
    const dC = await resolveReuseTurn({ ...base, leadSession: "lead-A", workspace: "D:/other", runId: "r_c" });
    const dD = await resolveReuseTurn({ ...base, leadSession: "lead-A", agentId: "auditor", runId: "r_d" });
    for (const d of [dA, dB, dC, dD]) assert.equal(d.kind, "first");
    const uuids = [dA, dB, dC, dD].map((d) => d.routing.opaqueUuid);
    assert.equal(new Set(uuids).size, 4, "all four triples get distinct opaque uuids");
  } finally { cleanupDir(dir); }
});

// ===== ADR-0031 §3.6 关联面（deepseek-acp 落地轮，2026-09-21）=====
//
// R3 矩阵的路由层两行（provider 中立，落在本 SSOT）：
//   - 绑定 session.created 存在但 backendSessionId 缺失/空/非字符串 → fail-closed 拒绝
//   - 路由条目损坏（存在但不可解析/形状坏）→ fail-closed 拒绝
// 既有降级（terminal 无 session.created ⇒ first；条目缺失 ⇒ first）保持不动。

test("§3.6 TURN-6: prior terminal + bound session.created with unusable backendSessionId ⇒ REFUSE (never silent fresh)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn6-"));
  try {
    const { JsonlTranscript } = await import("../../src/transcript.js");
    for (const bad of [undefined, "", null, 42, {}]) {
      cleanupDir(join(dir, ".session-reuse"));
      await resolveReuseTurn({
        runDir: dir, runId: "run_prior_6",
        leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
      });
      const t = new JsonlTranscript(join(dir, "run_prior_6.jsonl"), { runId: "run_prior_6", agentId: "researcher" });
      await t.transitionState(null, "pending", "seed");
      await t.append("session.created", { backend: "process", backendSessionId: bad });
      await t.transitionState("pending", "completed", "seed_done");
      await assert.rejects(
        () => resolveReuseTurn({
          runDir: dir, runId: "run_next_6",
          leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
        }),
        /no addressable provider session id.*refusing resume instead of silently starting a fresh provider conversation/s,
        `backendSessionId=${JSON.stringify(bad)} must refuse`,
      );
    }
  } finally { cleanupDir(dir); }
});

test("§3.6 TURN-7: routing entry present but DAMAGED (unparseable / malformed) ⇒ REFUSE; ABSENT stays first (M11-11C bootstrap contract unchanged)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-turn7-"));
  try {
    const keyHash = deriveReuseKeyHash({ leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" });
    const entryPath = join(dir, ".session-reuse", `${keyHash}.json`);
    // Audit finding A3 [高] (2026-09-21) reproductions: the last four shapes used
    // to be ACCEPTED by the reader and then fall through to turn:first — i.e. a
    // present-but-corrupt association silently started a FRESH provider
    // conversation, contradicting the §3.6 refusal contract. They are now damage.
    for (const damaged of [
      "{ not json",
      "[]",
      '{"noRunId":true}',
      '{"runId":""}',
      '{"runId":42}',
      '{"runId":"bad/id","updatedAt":1}',
      '{"runId":".dotfirst","updatedAt":1}',
      '{"runId":"-dashfirst","updatedAt":1}',
      '{"runId":"run_missing","updatedAt":"broken"}',
      '{"runId":"run_missing"}',
      // Re-check finding R1 [高] (2026-09-21): a NEGATIVE epoch used to read as
      // "long stale" and silently start a fresh conversation.
      '{"runId":"run_missing","updatedAt":-1}',
    ]) {
      mkdirSync(join(dir, ".session-reuse"), { recursive: true });
      writeFileSync(entryPath, damaged, "utf8");
      await assert.rejects(
        () => resolveReuseTurn({
          runDir: dir, runId: "run_next_7",
          leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
        }),
        /routing entry.*damaged.*refusing instead of silently starting a fresh provider conversation/s,
        `entry=${damaged} must refuse`,
      );
    }
    // Re-check finding R1 [高] (2026-09-21): a FUTURE updatedAt yields a negative
    // age in the transcript-missing branch — that is damage, not "an old crashed
    // entry", and must refuse instead of falling through to turn:first.
    mkdirSync(join(dir, ".session-reuse"), { recursive: true });
    writeFileSync(entryPath, JSON.stringify({ runId: "run_missing", updatedAt: Date.now() + 60_000 }), "utf8");
    await assert.rejects(
      () => resolveReuseTurn({
        runDir: dir, runId: "run_next_7b",
        leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
      }),
      /routing entry.*damaged.*refusing instead of silently starting a fresh provider conversation/s,
      "future updatedAt (negative age) must refuse",
    );

    // Re-check-2 finding R1' [高] (2026-09-21): when the entry's runId EQUALS the
    // incoming runId the "prior run claims this slot" branch is skipped — the
    // temporal validation must still run, or this shape falls through to
    // turn:first (fresh provider conversation) despite a tampered timestamp.
    for (const badTs of [Date.now() + 60_000, -1, "broken"]) {
      writeFileSync(entryPath, JSON.stringify({ runId: "run_self_7c", updatedAt: badTs }), "utf8");
      await assert.rejects(
        () => resolveReuseTurn({
          runDir: dir, runId: "run_self_7c",
          leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
        }),
        /routing entry.*damaged.*refusing instead of silently starting a fresh provider conversation/s,
        `self-runId entry with updatedAt=${JSON.stringify(badTs)} must refuse`,
      );
    }

    // 缺失（ENOENT）仍是 first——既有 bootstrap 合同不动（TURN-1 同款）。
    rmSync(join(dir, ".session-reuse"), { recursive: true, force: true });
    const decision = await resolveReuseTurn({
      runDir: dir, runId: "run_fresh_7",
      leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher",
    });
    assert.equal(decision.kind, "first", "absent entry stays first (M11-11C contract)");
  } finally { cleanupDir(dir); }
});

test("§3.6 RESOLVE-1: resolvePriorProviderSessionId 按 runId 绑定读取器取回；四种失败全拒（固定文案）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-resolve1-"));
  const { resolvePriorProviderSessionId } = await import("../../src/application/sessionReuse.js");
  try {
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const runId = "run_prior_resolve";
    const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: "researcher" });
    await t.transitionState(null, "pending", "seed");
    await t.append("session.created", { backend: "deepseek-acp", backendSessionId: "acp-uuid-1" });
    await t.transitionState("pending", "completed", "seed_done");
    // 正向：取回绑定 id。
    assert.equal(
      await resolvePriorProviderSessionId({ runDir: dir, priorRunId: runId }),
      "acp-uuid-1",
    );
    // 转录缺失 → 拒。
    await assert.rejects(
      () => resolvePriorProviderSessionId({ runDir: dir, priorRunId: "run_never_existed" }),
      /prior transcript for resume is missing or unparseable.*refusing instead of silently starting a fresh provider conversation/s,
    );
    // 转录损坏（非法 JSON 行）→ 拒。
    writeFileSync(join(dir, "run_corrupt.jsonl"), "{broken\n", "utf8");
    await assert.rejects(
      () => resolvePriorProviderSessionId({ runDir: dir, priorRunId: "run_corrupt" }),
      /prior transcript for resume is missing or unparseable/s,
    );
    // 无绑定 session.created → 拒。
    const t2 = new JsonlTranscript(join(dir, "run_nosession.jsonl"), { runId: "run_nosession", agentId: "researcher" });
    await t2.transitionState(null, "pending", "seed");
    await t2.transitionState("pending", "completed", "seed_done");
    await assert.rejects(
      () => resolvePriorProviderSessionId({ runDir: dir, priorRunId: "run_nosession" }),
      /no addressable provider session id/s,
    );
    // 绑定 session.created 但 backendSessionId 空 → 拒（R3 行 2 的 runner 侧同款）。
    const t3 = new JsonlTranscript(join(dir, "run_emptysid.jsonl"), { runId: "run_emptysid", agentId: "researcher" });
    await t3.transitionState(null, "pending", "seed");
    await t3.append("session.created", { backend: "deepseek-acp", backendSessionId: "" });
    await t3.transitionState("pending", "completed", "seed_done");
    await assert.rejects(
      () => resolvePriorProviderSessionId({ runDir: dir, priorRunId: "run_emptysid" }),
      /no addressable provider session id/s,
    );
    // 外 run 伪造 session.created 尾条（绑定别的 runId）不得被取回（绑定读取器纪律）。
    const foreign = JSON.stringify({
      type: "session.created", runId: "run_other", agentId: "x",
      backend: "deepseek-acp", backendSessionId: "foreign-sid",
    });
    appendFileSync(join(dir, `${runId}.jsonl`), foreign + "\n");
    assert.equal(
      await resolvePriorProviderSessionId({ runDir: dir, priorRunId: runId }),
      "acp-uuid-1",
      "外 run 尾条不改变绑定读取结果",
    );
  } finally { cleanupDir(dir); }
});

// =====================================================================
// Contracts 2,3,5,6,8: dispatchRun — argv threading, fresh runId/transcript,
// run.session_reuse audit event, busy-before-side-effects, delivery-always-fresh
// =====================================================================

test("M11-11C DISP-1: reusable first turn threads --session-reuse-json (turn:first) + run.session_reuse event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp1-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");
    const result = await dispatchRun({
      agentId: "researcher", prompt: "what is X",
      registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, true);
    assert.ok(result.runId);

    // argv carries --session-reuse-json with a first-turn routing payload.
    const argv = calls[0].args;
    const idx = argv.indexOf("--session-reuse-json");
    assert.ok(idx >= 0, "argv has --session-reuse-json");
    const routing = JSON.parse(argv[idx + 1]);
    assert.equal(routing.mode, "lead_workspace");
    assert.equal(routing.turn, "first");
    assert.match(routing.opaqueUuid, UUID_V4);

    // run.session_reuse audit event persisted (bounded routing fact only).
    const events = await readTranscript(resolveTranscriptPath(runDir, result.runId));
    const reuseEvent = findLatest(events, "run.session_reuse");
    assert.ok(reuseEvent, "run.session_reuse audit event written");
    assert.equal(reuseEvent.mode, "lead_workspace");
    assert.equal(reuseEvent.turn, "first");
    // Bounded routing fact — no opaque uuid / lead id / workspace persisted here.
    assert.equal(reuseEvent.opaqueUuid, undefined);
    assert.equal(reuseEvent.leadSession, undefined);
    assert.equal(reuseEvent.workspace, undefined);
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-2: second turn same triple ⇒ resume (turn:resume), NEW runId + NEW transcript (not appended)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp2-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");

    // Turn 1.
    const r1 = await dispatchRun({
      agentId: "researcher", prompt: "q1",
      registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    // Mark turn-1 terminal WITH session.created so turn-2 resumes.
    await seedTranscript(runDir, r1.runId, "researcher", { terminal: true, sessionCreated: true });

    // Turn 2.
    const r2 = await dispatchRun({
      agentId: "researcher", prompt: "q2",
      registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.notEqual(r1.runId, r2.runId, "fresh runId per turn (contract 3)");

    const routing1 = JSON.parse(calls[0].args[calls[0].args.indexOf("--session-reuse-json") + 1]);
    const routing2 = JSON.parse(calls[1].args[calls[1].args.indexOf("--session-reuse-json") + 1]);
    assert.equal(routing1.turn, "first");
    assert.equal(routing2.turn, "resume", "second turn is a resume");
    assert.equal(routing1.opaqueUuid, routing2.opaqueUuid, "same opaque uuid across turns");

    // Fresh transcript per turn (contract 3): two DISTINCT files, each stamped
    // with its OWN runId envelope — turn-2 was NOT appended to turn-1's run.
    // (dispatchRun writes background_submitted/pending/run.session_reuse; the
    // detached runner writes prompt.sent — faked out here, so we assert on the
    // durable envelope + routing event each turn produced.)
    const ev1 = await readTranscript(resolveTranscriptPath(runDir, r1.runId));
    const ev2 = await readTranscript(resolveTranscriptPath(runDir, r2.runId));
    assert.ok(ev1.every((e) => e.runId === r1.runId), "turn-1 transcript stamped with turn-1 runId only");
    assert.ok(ev2.every((e) => e.runId === r2.runId), "turn-2 transcript stamped with turn-2 runId only");
    assert.ok(!ev1.some((e) => e.runId === r2.runId), "turn-2 was NOT appended into turn-1's transcript");
    assert.ok(findLatest(ev1, "run.session_reuse")?.turn === "first");
    assert.ok(findLatest(ev2, "run.session_reuse")?.turn === "resume");
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-3: non-reusable agent retains current behavior (no --session-reuse-json, no leadSession required)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp3-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "m" } },
    });
    const result = await dispatchRun({
      agentId: "coder_low", prompt: "x",
      registryPath, runDir: join(dir, "runs"), spawnFn: fakeSpawn,
      // NOTE: no leadSession, no cwd — must still succeed.
    });
    assert.equal(result.accepted, true);
    assert.ok(!calls[0].args.includes("--session-reuse-json"), "non-reusable agent has no reuse argv");
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-4: reusable agent without leadSession ⇒ rejected before transcript/fork", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp4-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");
    await assert.rejects(() => dispatchRun({
      agentId: "researcher", prompt: "x",
      registryPath, runDir, cwd: dir, spawnFn: fakeSpawn, // no leadSession
    }), /leadSession/i);
    assert.equal(calls.length, 0, "no spawn");
    assert.ok(!existsSync(runDir) || readdirSync(runDir).filter((f) => f.endsWith(".jsonl")).length === 0,
      "no transcript written");
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-5 自动关闭: a delivery dispatch without a provable Git top-level workspace is fresh — no --session-reuse-json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp5-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    // dir is NOT a Git top-level → the auto lineage turns off (no_workspace).
    const result = await dispatchRun({
      agentId: "researcher", prompt: "deliver it",
      registryPath, runDir: join(dir, "runs"), cwd: dir, leadSession: "lead-A",
      spawnFn: fakeSpawn,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true);
    assert.equal(result.continuable, false);
    assert.equal(result.continuableOff, "no_workspace");
    const argv = calls[0].args;
    assert.ok(!argv.includes("--session-reuse-json"), "an auto-off delivery dispatch never reuses a session");
    assert.ok(argv.includes("--isolate"), "delivery still forces isolate");
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-5b 自动: delivery dispatch of a reusable agent roots a run_lineage (never lead_workspace expert reuse)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp5b-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    initGitRepo(dir);
    const result = await dispatchRun({
      agentId: "researcher", prompt: "deliver it",
      registryPath, runDir: join(dir, "runs"), cwd: dir, leadSession: "lead-A",
      spawnFn: fakeSpawn,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true);
    assert.equal(result.continuable, true);
    const routing = JSON.parse(calls[0].args[calls[0].args.indexOf("--session-reuse-json") + 1]);
    assert.equal(routing.mode, "run_lineage", "delivery is a lineage root, never an expert-reuse turn");
    assert.ok(calls[0].args.includes("--isolate"), "delivery still forces isolate");
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-6: busy — second dispatch while first non-terminal fails BEFORE new transcript/fork", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp6-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");

    // Turn 1 — fake runner never drives completion, so transcript stays pending.
    const r1 = await dispatchRun({
      agentId: "researcher", prompt: "q1",
      registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    const before = calls.length;

    // Turn 2 — same triple, first still in-flight.
    let caught = null;
    try {
      await dispatchRun({
        agentId: "researcher", prompt: "q2",
        registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
      });
    } catch (e) { caught = e; }
    assert.ok(caught instanceof ReuseBusyError, "second concurrent dispatch throws ReuseBusyError");
    assert.equal(calls.length, before, "no spawn for the busy dispatch (spawn count unchanged)");
    // No second transcript file appeared.
    // D2-②b：经深层枚举（turn-1 转录在 projects/<slug>/ 桶内）。
    const transcripts = listTranscriptsDeep(runDir);
    assert.equal(transcripts.length, 1, "only the first turn's transcript exists");
    assert.ok(transcripts[0].name.startsWith(r1.runId), "the surviving transcript is turn-1's");
  } finally { cleanupDir(dir); }
});

// ===== 第 253 批：槽里有一单在跑时，fresh 的后台派发照常受理 =====

/** 槽目录里的有界事实快照（只读，用于证明"共享槽一个字没动"）。 */
function reuseSlotFiles(runDir) {
  const dir = join(runDir, ".session-reuse");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json"))
    .map((n) => ({ name: n, content: readFileSync(join(dir, n), "utf8") }));
}

test("253 DISP-FRESH-BUSY: 同身份一单在跑时，fresh:true 的后台派发照常受理（首轮路由、独立会话、共享槽不动）；不带 fresh 的仍 busy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-253-disp-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");
    const r1 = await dispatchRun({
      agentId: "researcher", prompt: "q1", registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(r1.accepted, true);
    const slotBefore = reuseSlotFiles(runDir);
    assert.equal(slotBefore.length, 1, "第一单认领了共享槽");

    const r2 = await dispatchRun({
      agentId: "researcher", prompt: "q2", fresh: true,
      registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(r2.accepted, true, "槽忙不再拒绝 fresh 派发");
    assert.equal(r2.providerSessionRouting, "first_turn_requested", "回执如实说首轮");
    assert.equal(calls.length, 2, "新的一单照常被 fork");
    const routingOf = (i) => JSON.parse(calls[i].args[calls[i].args.indexOf("--session-reuse-json") + 1]);
    assert.equal(routingOf(0).turn, "first");
    assert.equal(routingOf(1).turn, "first");
    assert.notEqual(routingOf(1).opaqueUuid, routingOf(0).opaqueUuid, "开的是独立的新会话（不驱动在跑那单的会话）");
    const after = reuseSlotFiles(runDir);
    assert.equal(after.length, 2, "fresh 那单有自己的槽，共享槽没被覆写");
    const r1Slot = after.find((f) => f.content.includes(r1.runId));
    assert.equal(r1Slot.content, slotBefore[0].content, "在跑那单的槽记录一个字不动");
    // 第 256 批：独立槽在条目里留标记——槽键是身份哈希，回收面只凭它区分独立槽与共享槽。
    const standaloneSlot = after.find((f) => f !== r1Slot);
    assert.equal(JSON.parse(standaloneSlot.content).standalone, true, "独立槽带回收面认得的标记");
    assert.equal(JSON.parse(r1Slot.content).standalone, undefined, "共享槽永远不带这个标记");

    // 不带 fresh：同一情形照旧拒绝，且零 fork。
    await assert.rejects(
      () => dispatchRun({
        agentId: "researcher", prompt: "q3", registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
      }),
      (error) => {
        assert.equal(error.name, "ReuseBusyError", "同一 provider 会话不并发驱动的契约不变");
        return true;
      },
    );
    assert.equal(calls.length, 2, "busy 拒绝零 fork");
  } finally { cleanupDir(dir); }
});

test("M11-11C DISP-7: cross-triple dispatches do not busy each other (independent supervision)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-disp7-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      researcher: reusableClaudeAgent(dir),
      auditor: { ...reusableClaudeAgent(dir), model: { id: "opus" } },
    });
    const runDir = join(dir, "runs");
    // Same Lead + workspace, two different reusable experts — both first, neither busy.
    const r1 = await dispatchRun({
      agentId: "researcher", prompt: "q", registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    const r2 = await dispatchRun({
      agentId: "auditor", prompt: "q", registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(r1.accepted, true);
    assert.equal(r2.accepted, true);
    assert.notEqual(r1.runId, r2.runId);
    assert.equal(calls.length, 2);
  } finally { cleanupDir(dir); }
});

// =====================================================================
// Contract 7: RunManager capability check — unsupported backend fails closed
// =====================================================================

test("M11-11C CAP-1: backend without supportsSessionReuse + sessionReuse task ⇒ fail-closed (no spawn)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-cap1-"));
  try {
    let spawnCalls = 0;
    const mockBackend = {
      supportsRoleContract: true,
      validateAgentPolicy() {},
      async spawn() { spawnCalls += 1; return { backend: "x", backendSessionId: "s", events: async function* () {}, abort: async () => {} }; },
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "claude-code", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({
      config: { registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 1000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry, transcriptDir: dir, backendFor: () => mockBackend,
    });
    await assert.rejects(
      () => manager.start("researcher", {
        prompt: "x",
        sessionReuse: { mode: "lead_workspace", opaqueUuid: deriveOpaqueUuid({ leadSession: "l", workspace: dir, agentId: "researcher" }), turn: "first" },
      }),
      /sessionReuse|does not support.*reuse|supportsSessionReuse/i,
    );
    assert.equal(spawnCalls, 0, "unsupported backend never spawned");
  } finally { cleanupDir(dir); }
});

test("M11-11C CAP-2: ClaudeCodeBackend declares supportsSessionReuse === true", () => {
  const b = new ClaudeCodeBackend({});
  assert.equal(b.supportsSessionReuse, true);
});

test("M11-11C CAP-3: malformed routing fails before transcript or spawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-cap3-"));
  try {
    let spawnCalls = 0;
    const mockBackend = {
      supportsRoleContract: true,
      supportsSessionReuse: true,
      validateAgentPolicy() {},
      async spawn() {
        spawnCalls += 1;
        throw new Error("must not spawn");
      },
    };
    const manager = new RunManager({
      config: {
        registry: "x",
        runDir: dir,
        pollInterval: 10,
        waitTimeout: 1000,
        timeout: 5000,
        retries: 0,
        defaultIsolation: "none",
      },
      readRegistry: async () => ({
        getAgent(id) { return { id, backend: "claude-code", cwd: dir }; },
        listAgents() { return []; },
      }),
      transcriptDir: dir,
      backendFor: () => mockBackend,
    });

    await assert.rejects(
      () => manager.start("researcher", {
        prompt: "x",
        sessionReuse: {
          mode: "lead_workspace",
          turn: "first",
          opaqueUuid: "malformed",
        },
      }),
      /invalid internal routing envelope/,
    );
    assert.equal(spawnCalls, 0);
    assert.equal(
      readdirSync(dir).some((name) => name.endsWith(".jsonl")),
      false,
      "malformed routing creates no transcript",
    );
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// Contract 5: Claude argv compilation (buildArgs) — first --session-id once,
//             later --resume once (no --session-id)
// =====================================================================

test("M11-11C ARGV-1: first turn → claude argv has --session-id <uuid> exactly once, no --resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-argv1-"));
  const { spawnFn, captures } = makeCapturingSpawn();
  try {
    const backend = makeClaudeBackend({ spawnFn });
    const uuid = deriveOpaqueUuid({ leadSession: "lead-A", workspace: dir, agentId: "researcher" });
    await backend.spawn(reusableClaudeAgent(dir), { prompt: "hi", sessionReuse: { mode: "lead_workspace", opaqueUuid: uuid, turn: "first" } });
    const args = captures[0].args;
    const sidIdx = args.indexOf("--session-id");
    assert.ok(sidIdx >= 0, "--session-id present on first turn");
    assert.equal(args[sidIdx + 1], uuid, "--session-id value is the opaque uuid");
    assert.equal(args.filter((a) => a === "--session-id").length, 1, "--session-id appears exactly once");
    assert.equal(args.indexOf("--resume"), -1, "no --resume on first turn");
    assert.equal(args.indexOf("--no-session-persistence"), -1,
      "reusable first turn must persist the provider session");
    assert.equal(args.filter((a) => a === "--include-partial-messages").length, 1);
    assert.equal(args.filter((a) => a === "--exclude-dynamic-system-prompt-sections").length, 1);
    assert.equal(captures[0].opts.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS, "1");
  } finally { cleanupDir(dir); }
});

test("M11-11C ARGV-2: resume turn → claude argv has --resume <uuid> exactly once, no --session-id", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-argv2-"));
  const { spawnFn, captures } = makeCapturingSpawn();
  try {
    const backend = makeClaudeBackend({ spawnFn });
    const uuid = deriveOpaqueUuid({ leadSession: "lead-A", workspace: dir, agentId: "researcher" });
    await backend.spawn(reusableClaudeAgent(dir), {
      prompt: "more",
      sessionReuse: { mode: "lead_workspace", opaqueUuid: uuid, turn: "resume", priorRunId: "run_prior_argv2" },
    });
    const args = captures[0].args;
    const resIdx = args.indexOf("--resume");
    assert.ok(resIdx >= 0, "--resume present on resume turn");
    assert.equal(args[resIdx + 1], uuid, "--resume value is the same opaque uuid");
    assert.equal(args.filter((a) => a === "--resume").length, 1, "--resume appears exactly once");
    assert.equal(args.indexOf("--session-id"), -1, "no --session-id on resume turn");
    assert.equal(args.indexOf("--no-session-persistence"), -1,
      "resume turn must retain the provider session");
  } finally { cleanupDir(dir); }
});

test("M11-11C ARGV-3: no sessionReuse task ⇒ neither --session-id nor --resume (unchanged baseline)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-argv3-"));
  const { spawnFn, captures } = makeCapturingSpawn();
  try {
    const backend = makeClaudeBackend({ spawnFn });
    await backend.spawn(reusableClaudeAgent(dir), { prompt: "hi" });
    const args = captures[0].args;
    assert.equal(args.indexOf("--session-id"), -1);
    assert.equal(args.indexOf("--resume"), -1);
    assert.equal(args.filter((a) => a === "--no-session-persistence").length, 1,
      "ordinary one-shot runs do not leave provider session state behind");
  } finally { cleanupDir(dir); }
});

test("M12-Claude ENV-1: delivery mode disables Claude built-in agents and Git instructions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-claude-env-delivery-"));
  const { spawnFn, captures } = makeCapturingSpawn();
  try {
    const backend = makeClaudeBackend({ spawnFn });
    await backend.spawn(reusableClaudeAgent(dir), { prompt: "delivery", deliveryMode: true });
    const env = captures[0].opts.env;
    assert.equal(env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS, "1");
    assert.equal(env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS, "1");
  } finally { cleanupDir(dir); }
});

test("M12-Claude ENV-2: ordinary mode disables built-in agents but leaves Git instructions unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-claude-env-ordinary-"));
  const { spawnFn, captures } = makeCapturingSpawn();
  try {
    const backend = makeClaudeBackend({ spawnFn });
    await backend.spawn(reusableClaudeAgent(dir), { prompt: "ordinary" });
    const env = captures[0].opts.env;
    assert.equal(env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS, "1");
    assert.equal(env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS, undefined);
  } finally { cleanupDir(dir); }
});

test("M12-Claude TRANSCRIPT-1: latest stream activity and cache metrics persist without raw payload leakage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-claude-latest-transcript-"));
  const rawSecrets = ["SECRET_INIT_PAYLOAD", "SECRET_RETRY_DETAIL", "SECRET_STREAM_DELTA"];
  const { spawnFn, captures } = makeScriptedClaudeSpawn([
    JSON.stringify({ type: "system", subtype: "init", session_id: rawSecrets[0] }),
    JSON.stringify({ type: "system", subtype: "api_retry", error: rawSecrets[1] }),
    JSON.stringify({ type: "stream_event", event: { delta: { text: rawSecrets[2] } } }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      usage: {
        input_tokens: 11,
        output_tokens: 7,
        cache_read_input_tokens: 101,
        cache_creation_input_tokens: 13,
      },
      total_cost_usd: 0.02,
    }),
  ]);
  try {
    const result = await runBackground({
      agentId: "researcher",
      prompt: "no-model transcript probe",
      registry: { agents: { researcher: reusableClaudeAgent(dir) } },
      runDir: dir,
      backendFor: () => makeClaudeBackend({ spawnFn }),
      waitTimeout: 5000,
      pollInterval: 10,
    });
    assert.equal(result.completed, true);

    const events = await readTranscript(resolveTranscriptPath(dir, result.runId));
    const statuses = events
      .filter((event) => event.type === "run.event" && event.kind === "runtime_activity")
      .map((event) => event.status);
    assert.deepEqual(statuses, ["initialized", "provider_retry", "streaming"]);

    const metrics = findLatest(events, "run.metrics");
    assert.deepEqual(metrics.tokens, {
      input: 11,
      output: 7,
      cacheRead: 101,
      cacheWrite: 13,
    });
    assert.equal(metrics.tokens.reasoning, undefined, "cache creation is not reasoning");

    const transcriptText = readFileSync(resolveTranscriptPath(dir, result.runId), "utf8");
    for (const secret of rawSecrets) {
      assert.equal(transcriptText.includes(secret), false, `raw provider payload is not persisted: ${secret}`);
    }
    assert.ok(captures[0].args.includes("--include-partial-messages"));
    assert.ok(captures[0].args.includes("--exclude-dynamic-system-prompt-sections"));
    assert.equal(captures[0].opts.env.CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS, "1");
  } finally { cleanupDir(dir); }
});

// =====================================================================
// Contract 5 causal chain: dispatchRun → runner argv → runBackground →
// RunManager → Claude backend --session-id compilation
// =====================================================================

test("M11-11C CHAIN-1: dispatchRun runner argv → runBackground → RunManager → claude --session-id (first)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-chain1-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");

    // (1) dispatchRun produces the detached runner argv.
    await dispatchRun({
      agentId: "researcher", prompt: "causal q",
      registryPath, runDir, cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    const runnerArgv = calls[0].args;
    const routingIdx = runnerArgv.indexOf("--session-reuse-json");
    assert.ok(routingIdx >= 0, "dispatchRun threaded --session-reuse-json into runner argv");
    const routingFromArgv = JSON.parse(runnerArgv[routingIdx + 1]);

    // (2) runMain parses --session-reuse-json the same way the runner does.
    const parsed = await runMain_parseOnly(runnerArgv.slice(1)); // drop node-exe argv[0] slot
    assert.deepEqual(parsed.sessionReuse, routingFromArgv, "runMain parses --session-reuse-json faithfully");

    // (3) runBackground threads it to RunManager → Claude backend, compiling --session-id.
    const { spawnFn: capSpawn, captures } = makeCapturingSpawn();
    const bgDir = mkdtempSync(join(tmpdir(), "wao-m11c-chain1-bg-"));
    try {
      const result = await runBackground({
        agentId: "researcher",
        prompt: "causal q",
        registry: { agents: { researcher: reusableClaudeAgent(bgDir, { cwd: bgDir }) } },
        runDir: bgDir,
        sessionReuse: routingFromArgv,
        backendFor: () => makeClaudeBackend({ spawnFn: capSpawn }),
        waitTimeout: 5000,
        pollInterval: 10,
      });
      assert.equal(result.completed, true, "runBackground drove the reused run to completed");
      const claudeArgs = captures[0].args;
      const sidIdx = claudeArgs.indexOf("--session-id");
      assert.ok(sidIdx >= 0, "claude argv compiled --session-id from the threaded routing");
      assert.equal(claudeArgs[sidIdx + 1], routingFromArgv.opaqueUuid, "compiled uuid matches the dispatched one");
      assert.equal(claudeArgs.indexOf("--resume"), -1, "first turn → no --resume");
    } finally { cleanupDir(bgDir); }
  } finally { cleanupDir(dir); }
});

test("M11-11C CHAIN-2: resume routing through runBackground → claude --resume (no --session-id)", async () => {
  const bgDir = mkdtempSync(join(tmpdir(), "wao-m11c-chain2-"));
  const { spawnFn: capSpawn, captures } = makeCapturingSpawn();
  try {
    const uuid = deriveOpaqueUuid({ leadSession: "lead-A", workspace: bgDir, agentId: "researcher" });
    // §3.6：runManager.start 在 resume 轮按 priorRunId 从转录取回 provider session id——
    // 铺一份前任转录（claude-code 的 id 形如 proc_<pid>）。
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const prior = new JsonlTranscript(join(bgDir, "run_prior_chain2.jsonl"), { runId: "run_prior_chain2", agentId: "researcher" });
    await prior.transitionState(null, "pending", "seed");
    await prior.append("session.created", { backend: "process", backendSessionId: "proc_1234" });
    await prior.transitionState("pending", "completed", "seed_done");
    const result = await runBackground({
      agentId: "researcher",
      prompt: "follow up",
      registry: { agents: { researcher: reusableClaudeAgent(bgDir, { cwd: bgDir }) } },
      runDir: bgDir,
      sessionReuse: { mode: "lead_workspace", opaqueUuid: uuid, turn: "resume", priorRunId: "run_prior_chain2" },
      backendFor: () => makeClaudeBackend({ spawnFn: capSpawn }),
      waitTimeout: 5000,
      pollInterval: 10,
    });
    assert.equal(result.completed, true);
    const claudeArgs = captures[0].args;
    assert.equal(claudeArgs.indexOf("--session-id"), -1);
    const resIdx = claudeArgs.indexOf("--resume");
    assert.ok(resIdx >= 0);
    assert.equal(claudeArgs[resIdx + 1], uuid);
  } finally { cleanupDir(bgDir); }
});

// ===== TD188（2026-09-27）：Kimi/Codex delivery 续谱的运行期 native id 绑定链 =====
//
// 生产事故（TD-188）：Kimi 交付父 run 只留 session.created=proc_43244（进程占位
// 身份），续接把 proc_PID 交给 `kimi -r` → Session not found。修复后的链路：
// delivery + sessionReuse run 在终态分派前把 wire 上观察到的 native id 以独立
// 有界事实 run.provider_session_bound 关联落盘（session.created 保持唯一 proc
// 身份——M12-19 process_missing 恢复依赖），共享读取器取回 native id，continueRun
// 据此放行真实 provider 会话续接。本节用真实 Kimi/Codex parser 帧驱动
// RunManager.start（delivery + run_lineage 首轮）到 waitForCompletion，钉整链。

// 通用进程式 fake child：真实 parser 帧喂 stdout，然后按 exitCode 退出。
function makeScriptedProcessSpawn(frames, { pid, exitCode = 1 } = {}) {
  const captures = [];
  const spawnFn = (binary, args, opts) => {
    captures.push({ binary, args: [...args], opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.pid = pid;
    child.exitCode = null;
    child.signalCode = null;
    setImmediate(() => {
      child.emit("spawn");
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from(frames.map((f) => JSON.stringify(f)).join("\n") + "\n", "utf8"));
        child.exitCode = exitCode;
        child.emit("close", exitCode);
      });
    });
    return child;
  };
  return { spawnFn, captures };
}

// 最小 git repo（delivery worktree 需要真实 HEAD）。
async function makeGitRepo(prefix) {
  const { execSync } = await import("node:child_process");
  const repo = mkdtempSync(join(tmpdir(), prefix));
  const run = (cmd) => execSync(cmd, { cwd: repo, stdio: "pipe" });
  run("git init -b main");
  run('git config user.email t@t.com');
  run('git config user.name t');
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  run("git add -A");
  run('git commit -m base');
  return repo;
}

// 测试进程绝不读真实 ~/.codex：codex 后端注入无操作的会话用量 reader。
const NO_CODEX_SESSION_USAGE = Object.freeze({
  size: () => 0,
  createReader: () => ({ poll: async () => ({ records: [], found: false, hasMore: false }) }),
});

async function driveDeliveryLineageRoot({ backendName, BackendClass, frames, nativeId, pid, runId, dir, repo, registryPath }) {
  const { spawnFn } = makeScriptedProcessSpawn(frames, { pid, exitCode: 1 });
  const agent = { id: "coder_hq", backend: backendName, cwd: repo, binary: process.execPath };
  const mgr = new RunManager({
    config: { registry: registryPath, runDir: dir, pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0, defaultIsolation: "none" },
    readRegistry: async () => ({
      getAgent: (id, overrides = {}) => ({
        ...agent,
        ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
      }),
      listAgents: () => [],
    }),
    backendFor: () => new BackendClass({ spawnFn, sessionUsage: NO_CODEX_SESSION_USAGE }),
  });
  const run = await mgr.start("coder_hq", {
    prompt: "do the delivery",
    cwd: repo,
    isolate: true,
    runId,
    runDir: dir,
    delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
    sessionReuse: { mode: "run_lineage", opaqueUuid: "11111111-2222-4333-8444-555555555555", turn: "first" },
  });
  // 子进程 exit 1 → done(failed)：waitForCompletion 以既有 failed 契约 throw；
  // TD188 绑定写侧位于终态分派**之前**，throw 前已落盘（下方按转录断言）。
  await assert.rejects(
    () => run.waitForCompletion({ waitTimeout: 5000 }),
    (err) => err instanceof Error && /process exited with code 1/.test(err.message),
  );
  return run;
}

test("TD188 CHAIN-3: codex delivery 续谱根（真实 parser 帧）→ 晚绑定 run.provider_session_bound → resolver 取回 native id → continueRun 接受", async () => {
  const repo = await makeGitRepo("wao-td188-c3-repo-");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-c3-"));
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { resolvePriorProviderSessionId, PROVIDER_SESSION_BOUND_EVENT } = await import("../../src/application/sessionReuse.js");
  const { continueRun } = await import("../../src/application/runContinue.js");
  const NATIVE = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
  const runId = "run_td188_codex_root";
  const registryPath = makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo, binary: process.execPath } });
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await driveDeliveryLineageRoot({
      backendName: "codex", BackendClass: CodexBackend, runId, dir, repo, registryPath,
      pid: 43244, nativeId: NATIVE,
      frames: [
        { type: "thread.started", thread_id: NATIVE },
        { type: "item.completed", item: { type: "agent_message", text: "did the work" } },
      ],
    });

    // 转录事实：唯一 session.created（proc 身份，M12-19 恢复不变）+ 恰一条绑定事实。
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    const created = events.filter((e) => e.type === "session.created" && e.runId === runId);
    assert.equal(created.length, 1, "delivery run 不补第二条 session.created");
    assert.equal(created[0].backend, "process");
    assert.equal(created[0].backendSessionId, "proc_43244");
    const bound = events.filter((e) => e.type === PROVIDER_SESSION_BOUND_EVENT && e.runId === runId);
    assert.equal(bound.length, 1, "恰一条 run.provider_session_bound");
    assert.equal(bound[0].backend, "process");
    assert.equal(bound[0].backendSessionId, "proc_43244", "绑定事实关联原 spawn 身份");
    assert.equal(bound[0].providerSessionId, NATIVE, "绑定事实携带 wire 观察到的 native id");

    // 共享读取器取回 native id（而非 proc_43244）。
    assert.equal(await resolvePriorProviderSessionId({ runDir: dir, priorRunId: runId }), NATIVE);

    // dispatch 侧 durable lineage 事实（runDispatch.js 在派发时写入本形状；这里直接
    // 驱动 RunManager，按同一形状补记，continueRun 的 lineage 门读它）。
    const { JsonlTranscript } = await import("../../src/transcript.js");
const t = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: "coder_hq" })
    await t.append("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });

    // 端到端：continuable 交付续接被接受，runner 携带 resume 路由 fork。
    const r = await continueRun({
      parentRunId: runId, prompt: "fix",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath,
      // 第 266 批：续接服务接入口合成的注册表句柄（服务不再读盘）。
      registry: registryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), loadLanesConfig()),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => new CodexBackend(),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "绑定事实就绪后，codex continuable 交付可用真实 provider 会话续接");
    assert.equal(calls.length, 1);
    const routing = JSON.parse(calls[0].args[calls[0].args.indexOf("--session-reuse-json") + 1]);
    assert.equal(routing.turn, "resume");
    assert.equal(routing.priorRunId, runId);
  } finally { cleanupDir(dir); cleanupDir(repo); }
});

test("TD188 CHAIN-4: codex delivery 续谱根（真实 parser 帧）→ 同一晚绑定/取回链", async () => {
  const repo = await makeGitRepo("wao-td188-c4-repo-");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-c4-"));
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { resolvePriorProviderSessionId, PROVIDER_SESSION_BOUND_EVENT } = await import("../../src/application/sessionReuse.js");
  const THREAD = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
  const runId = "run_td188_codex_root";
  const registryPath = makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo, binary: process.execPath } });
  try {
    await driveDeliveryLineageRoot({
      backendName: "codex", BackendClass: CodexBackend, runId, dir, repo, registryPath,
      pid: 51007, nativeId: THREAD,
      frames: [
        { type: "thread.started", thread_id: THREAD },
        { type: "item.completed", item: { type: "agent_message", text: "did the work" } },
        // 不发 turn.completed：进程 exit 1 → done(failed)，避免真实 delivery 打包。
      ],
    });
    const events = await readTranscript(resolveTranscriptPath(dir, runId));
    const created = events.filter((e) => e.type === "session.created" && e.runId === runId);
    assert.equal(created.length, 1);
    assert.equal(created[0].backendSessionId, "proc_51007");
    const bound = events.filter((e) => e.type === PROVIDER_SESSION_BOUND_EVENT && e.runId === runId);
    assert.equal(bound.length, 1, "codex thread.started 广告的 thread id 同样晚绑定为独立事实");
    assert.equal(bound[0].providerSessionId, THREAD);
    assert.equal(bound[0].backendSessionId, "proc_51007");
    assert.equal(await resolvePriorProviderSessionId({ runDir: dir, priorRunId: runId }), THREAD);
  } finally { cleanupDir(dir); cleanupDir(repo); }
});

// ===== TD188 返工（合并第二席）：RunManager.start 直接 resume 的真实 backend 反例/正例 =====
//
// 包 1 的 start 侧钩子此前只有 claude 正例（CHAIN-2）间接覆盖；本节用真实
// CodexBackend 直接驱动 start 的 resume 轮：
//   - 反例：proc-only 前任 → start 侧钩子拒绝（断言钩子专属文案"process placeholder
//     identity"，证明不是 buildArgs 兜底），零 spawn、零 child 转录；
//   - 正例：有效绑定前任 → 真实 backend buildArgs argv 携带 exec resume <native>
//     （proc 占位绝不进 argv）。
// 非 delivery 形状（无工作树/Git 依赖），按风险挑最少足够用例（codex × 反/正）。

const TD188_REUSE_UUID = "11111111-2222-4333-8444-555555555555";
const TD188_CODEX_THREAD = "01a0c56d-981d-7ad3-9613-0050e1546f8d";

function makeReuseResumeManager({ runDir, backend, backendName }) {
  return new RunManager({
    config: {
      registry: join(runDir, "agents.json"), runDir,
      pollInterval: 10, waitTimeout: 5000, timeout: 5000, retries: 0, defaultIsolation: "none",
    },
    readRegistry: async () => ({
      getAgent: (id, overrides = {}) => ({
        id, backend: backendName, cwd: runDir, binary: process.execPath,
        ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
      }),
      listAgents: () => [],
    }),
    backendFor: () => backend,
  });
}

async function seedReusePrior(runDir, runId, { backendName, spawnSessionId, binding = null }) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId: "coder_hq" });
  await t.append("run.started", { backend: backendName });
  await t.transitionState(null, "pending", "created");
  await t.append("session.created", { backend: "process", backendSessionId: spawnSessionId, serveUrl: null });
  if (binding) await t.append("run.provider_session_bound", binding);
  await t.transitionState("pending", "completed", "done");
}

test("TD188-START-2: start 直接 resume（真实 CodexBackend）proc-only 前任 → 同一 start 侧拒绝，零 spawn/零 child 转录", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-st2-"));
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { spawnFn, captures } = makeScriptedProcessSpawn([], { pid: 2, exitCode: 0 });
  try {
    await seedReusePrior(dir, "run_st2_prior", { backendName: "codex", spawnSessionId: "proc_51007" });
    const mgr = makeReuseResumeManager({
      runDir: dir,
      backend: new CodexBackend({ spawnFn, sessionUsage: NO_CODEX_SESSION_USAGE }),
      backendName: "codex",
    });
    await assert.rejects(
      () => mgr.start("coder_hq", {
        prompt: "follow up", cwd: dir, runId: "run_st2_child", runDir: dir,
        sessionReuse: { mode: "run_lineage", opaqueUuid: TD188_REUSE_UUID, turn: "resume", priorRunId: "run_st2_prior" },
      }),
      /process placeholder identity/,
    );
    assert.equal(captures.length, 0, "零 spawn");
    assert.deepEqual(
      readdirSync(dir).filter((n) => n.endsWith(".jsonl")),
      ["run_st2_prior.jsonl"],
      "零 child 转录",
    );
  } finally { cleanupDir(dir); }
});

test("TD188-START-4: start 直接 resume（真实 CodexBackend）有效绑定前任 → 真实 buildArgs argv 携带 exec resume <native>", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-st4-"));
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { spawnFn, captures } = makeScriptedProcessSpawn([], { pid: 4, exitCode: 0 });
  try {
    await seedReusePrior(dir, "run_st4_prior", {
      backendName: "codex",
      spawnSessionId: "proc_51007",
      binding: { backend: "process", backendSessionId: "proc_51007", providerSessionId: TD188_CODEX_THREAD },
    });
    const mgr = makeReuseResumeManager({
      runDir: dir,
      backend: new CodexBackend({ spawnFn, sessionUsage: NO_CODEX_SESSION_USAGE }),
      backendName: "codex",
    });
    const run = await mgr.start("coder_hq", {
      prompt: "follow up", cwd: dir, runId: "run_st4_child", runDir: dir,
      sessionReuse: { mode: "run_lineage", opaqueUuid: TD188_REUSE_UUID, turn: "resume", priorRunId: "run_st4_prior" },
    });
    assert.ok(run, "有效绑定前任 → start 接受");
    assert.equal(captures.length, 1);
    const args = captures[0].args;
    const i = args.indexOf("resume");
    assert.ok(i >= 0, "argv 含 exec resume");
    assert.equal(args[i - 1], "exec");
    assert.equal(args[i + 1], TD188_CODEX_THREAD, "codex argv 以真实 thread id 续接");
    assert.ok(!args.some((a) => String(a).includes("proc_51007")), "proc 占位绝不进 argv");
  } finally { cleanupDir(dir); }
});

// Local mirror of runMain's flag parser, to prove the runner reads the exact
// argv dispatchRun produced (without forking a real node subprocess).
async function runMain_parseOnly(argvSlice) {
  // Reuse backgroundRunner.parseSimpleFlags via runMain's contract by importing
  // it lazily — but parseSimpleFlags is not exported. Instead replicate the same
  // two-token rule the runner uses, and additionally assert runMain itself can
  // consume a synthesized argv end-to-end is covered by CHAIN-1/2 via runBackground.
  const opts = {};
  for (let i = 0; i < argvSlice.length; i += 1) {
    const a = argvSlice[i];
    if (a.startsWith("--")) {
      const next = argvSlice[i + 1];
      if (next && !next.startsWith("--")) { opts[a.slice(2)] = next; i += 1; }
    }
  }
  return { sessionReuse: opts["session-reuse-json"] ? JSON.parse(opts["session-reuse-json"]) : undefined };
}

// =====================================================================
// Contracts 2,8,9: MCP — server-owned leadSession, non-leakage, registry_list
// =====================================================================

async function buildInMemoryClient(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

test("M11-11C MCP-1: server injects a stable leadSession into the dispatcher (server-owned, not model-supplied)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-mcp1-"));
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: "pipe" });
    execSync('git config user.name t', { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# x\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    let captured = null;
    const fakeDispatch = async (input) => { captured = input; return { accepted: true, runId: "run_mcp1", agentId: "researcher", state: "pending" }; };
    const server = createWaoMcpServer({ registryPath, runDir: "/srv/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatch, certGateOverride: false });
    const client = await buildInMemoryClient(server);
    try {
      await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "hi", expectedWorkspaceRoot: dir } });
      assert.ok(captured.leadSession, "dispatcher received a server-owned leadSession");
      assert.match(captured.leadSession, UUID_V4, "leadSession is a uuid (server-generated)");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M11-11C MCP-2: leadSession is STABLE across calls in one server (same Lead session)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-mcp2-"));
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: "pipe" });
    execSync('git config user.name t', { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# x\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const seen = [];
    const fakeDispatch = async (input) => { seen.push(input.leadSession); return { accepted: true, runId: `r${seen.length}`, agentId: "researcher", state: "pending" }; };
    const server = createWaoMcpServer({ registryPath, runDir: "/srv/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatch, certGateOverride: false });
    const client = await buildInMemoryClient(server);
    try {
      await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "a", expectedWorkspaceRoot: dir } });
      await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "b", expectedWorkspaceRoot: dir } });
      assert.equal(seen.length, 2);
      assert.equal(seen[0], seen[1], "same Lead session identity across calls in one server");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M11-11C MCP-3: run_dispatch output never leaks leadSession/opaqueUuid/workspace/prompt/argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-mcp3-"));
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: "pipe" });
    execSync('git config user.name t', { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# x\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const OPAQUE = deriveOpaqueUuid({ leadSession: "x", workspace: dir, agentId: "researcher" });
    const fakeDispatch = async (input) => ({
      accepted: true, runId: "run_mcp3", agentId: "researcher", state: "pending",
      // M12-25: providerSessionRouting is required truth (no MCP fallback); the
      // reusable researcher's first turn requests a provider session.
      providerSessionRouting: "first_turn_requested",
      // Internal leakage bait — none of this may surface:
      transcriptPath: "/secret/run_mcp3.jsonl",
      leadSession: input.leadSession,
      opaqueUuid: OPAQUE,
      workspace: dir,
      argv: ["--session-id", OPAQUE],
    });
    const server = createWaoMcpServer({ registryPath, runDir: "/srv/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatch, certGateOverride: false });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "secret-prompt", expectedWorkspaceRoot: dir } });
      const dumped = JSON.stringify(res);
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);

      // Current exact safe key set: the four original scalars plus the additive
      // bounded workspaceProof (M12-6 FR-03) and the additive providerSessionRouting
      // (M12-25). Strict — the dispatcher's bait
      // (transcriptPath/leadSession/opaqueUuid/workspace/argv) must never surface.
      assert.deepEqual(
        Object.keys(parsed).sort(),
        ["accepted", "agentId", "continuable", "label", "nextStep", "providerSessionRouting", "runId", "state", "workspaceProof"],
        "only the safe keys: four scalars + additive workspaceProof + additive providerSessionRouting + additive nextStep (decision 0095) + additive label (decision 0134; laneRules retired in batch 347)",
      );
      assert.equal(parsed.accepted, true);
      assert.equal(parsed.runId, "run_mcp3");
      assert.equal(parsed.agentId, "researcher");
      assert.equal(parsed.state, "pending");

      // workspaceProof exposes ONLY the intended safe binding fields: source,
      // canonical gitHead, dirty flag, and three nullable match booleans — never
      // the absolute workspace path, prompt, argv, PID, or session id. Strict.
      assert.deepEqual(
        Object.keys(parsed.workspaceProof).sort(),
        ["dirty", "expectedDirtyMatch", "expectedGitHeadMatch", "expectedWorkspaceRootMatch", "gitHead", "source"],
        "workspaceProof has only source/head/dirty + 3 nullable match booleans",
      );
      assert.ok(
        ["call_target", "server_config", "mcp_root"].includes(parsed.workspaceProof.source),
        "proof source is the closed-set enum",
      );
      assert.ok(/^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(parsed.workspaceProof.gitHead), "proof gitHead is canonical hex");
      assert.equal(typeof parsed.workspaceProof.dirty, "boolean", "proof dirty is boolean");
      // No head/dirty expectations supplied ⇒ those booleans are null; the root
      // expectation is structurally satisfied (the target IS the requested root).
      assert.equal(parsed.workspaceProof.expectedGitHeadMatch, null);
      assert.equal(parsed.workspaceProof.expectedDirtyMatch, null);
      assert.equal(parsed.workspaceProof.expectedWorkspaceRootMatch, true);

      // Original no-leak guarantees preserved (leadSession/opaqueUuid/raw
      // workspace path/prompt/argv) — none of the dispatcher bait may surface.
      assert.ok(!dumped.includes(OPAQUE), "no opaque uuid leak");
      assert.ok(!dumped.includes("leadSession"), "no leadSession key leak");
      assert.ok(!dumped.includes("/secret/run_mcp3"), "no transcript path leak");
      // Decision 0134: label is the one field allowed to carry prompt-derived
      // text (the brief's bounded, redacted title, as on the Owner dashboard);
      // the no-leak guarantee holds once it is stripped.
      assert.equal(parsed.label, "[researcher] secret-prompt");
      const withoutLabel = dumped.split(JSON.stringify(parsed.label)).join("").split(parsed.label).join("");
      assert.ok(!withoutLabel.includes("secret-prompt"), "no prompt leak outside label");
      assert.ok(!dumped.includes("--session-id"), "no argv leak");
      // The raw workspace path is never echoed by the proof (cross-platform
      // forward-slash canonicalization, matching the canonical FR-03 contract).
      assert.ok(!dumped.includes(dir.replace(/\\/g, "/")), "no raw workspace path leak in proof");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M11-11C MCP-4: busy dispatch → fixed actionable text, no runId/sessionId/LeadId/workspace leak", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-mcp4-"));
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: "pipe" });
    execSync('git config user.name t', { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# x\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    // 四类标识互不相同：任何一类出现在回执里都能被单独抓到。
    const ACTIVE_RUN = "run_still_active_mcp4";
    const SESSION_ID = "9c1f0d2e-4a55-4b8c-9d21-7f6e5a4b3c2d";
    const LEAD_ID = "lead-mcp4-omega-7f31";
    const WORKSPACE = "D:/ws-mcp4-zeta-4a19";
    // 抛一个带全部诱饵的 busy：适配层只准回固定文案，绝不插值错误对象里的任何值。
    const fakeDispatch = async () => {
      throw Object.assign(new Error("busy"), {
        name: "ReuseBusyError",
        activeRunId: ACTIVE_RUN,
        sessionId: SESSION_ID,
        leadSession: LEAD_ID,
        workspace: WORKSPACE,
      });
    };
    const server = createWaoMcpServer({ registryPath, runDir: "/srv/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatch, certGateOverride: false });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "again", expectedWorkspaceRoot: dir } });
      assert.equal(res.isError, true, "busy dispatch is a tool error");
      const dumped = JSON.stringify(res);
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/active|busy|in-flight|in progress/i.test(text), "fixed actionable busy text present");
      // 第 253 批：拒绝文案补半句——要并行跑一单独立的活，可以带 fresh: true。
      assert.ok(/fresh: true/.test(text), "busy 文案指明 fresh: true 这条并行出路");
      for (const [label, bait] of [["runId", ACTIVE_RUN], ["session id", SESSION_ID], ["Lead id", LEAD_ID], ["workspace path", WORKSPACE]]) {
        assert.ok(!dumped.includes(bait), `${label} never leaked`);
      }
      assert.ok(!dumped.includes("opaqueUuid"), "no opaque uuid field leaked");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M11-11C MCP-5: lead_preflight workers projects sessionReuse (nullable) for each agent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-mcp5-"));
  try {
    const registryPath = makeRegistry(dir, {
      researcher: reusableClaudeAgent(dir),                 // reusable
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "m" } }, // not reusable
    });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      // 决定 0129：原 registry_list 的 worker 条目并入 lead_preflight.workers。
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      const byId = Object.fromEntries(parsed.workers.map((a) => [a.id, a]));
      assert.equal(byId.researcher.sessionReuse, "lead_workspace", "researcher projects reuse mode");
      // 瘦身：没配（常态）不带该键——"没配"与"配了"仍可分辨。
      assert.equal("sessionReuse" in byId.coder_low, false, "non-reusable agent omits the key (default not written)");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M11-11C MCP-6: run_dispatch input schema does NOT accept leadSession/workspace/sessionReuse (model cannot supply)", async () => {
  const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs" });
  let callCount = 0;
  const fakeDispatch = async () => { callCount += 1; return { accepted: true, runId: "x", agentId: "y", state: "pending" }; };
  // Re-register would be ideal, but the strict input schema is already fixed at
  // server build; assert via a fresh server with the injected dispatcher.
  const server2 = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs", dispatchRunFn: fakeDispatch });
  const client = await buildInMemoryClient(server2);
  try {
    const bad = [
      { agentId: "x", prompt: "y", leadSession: "attacker" },
      { agentId: "x", prompt: "y", workspace: "D:/evil" },
      { agentId: "x", prompt: "y", sessionReuse: "lead_workspace" },
    ];
    for (const args of bad) {
      let rejected = false;
      let result = null;
      try { result = await client.callTool({ name: "run_dispatch", arguments: args }); }
      catch { rejected = true; }
      if (!rejected) { assert.equal(result.isError, true, `rejected: ${JSON.stringify(Object.keys(args))}`); rejected = true; }
      assert.ok(rejected, `model must not supply ${JSON.stringify(Object.keys(args))}`);
    }
    assert.equal(callCount, 0, "dispatcher never called for model-supplied identity args");
  } finally {
    await client.close();
    await server2.close();
    await server.close();
  }
});

// ===================== 第 253 批续修：MCP 层的受理、文案与工具说明 =====================

test("253 MCP-7: 槽忙时带 fresh 的派发在 MCP 层被受理；不带 fresh 的拒绝回执不泄漏会话 id/Lead id/工作区", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-253-mcp7-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: "pipe" });
    execSync('git config user.name t', { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# x\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");
    const seen = [];
    // 真实 dispatchRun + 假 spawn：证明 MCP 适配层（schema → handler → 服务）整条路上受理。
    const dispatcher = (input) => {
      seen.push(input);
      return dispatchRun({ ...input, spawnFn: fakeSpawn, skipCredentialCheck: true });
    };
    const server = createWaoMcpServer({ registryPath, runDir, workspaceRoot: dir, dispatchRunFn: dispatcher, certGateOverride: false });
    const client = await buildInMemoryClient(server);
    const UUID_V4_ANY = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/;
    try {
      const first = await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "q1", expectedWorkspaceRoot: dir, readOnly: true } });
      assert.equal(first.isError, undefined, "第一单被受理");
      const firstRunId = JSON.parse(first.content.find((b) => b.type === "text").text).runId;

      // 第一单还在跑（假 spawn 不跑 runner，转录停在 pending）：带 fresh 照常受理。
      const second = await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "q2", expectedWorkspaceRoot: dir, readOnly: true, fresh: true } });
      assert.equal(second.isError, undefined, "槽忙不再把 fresh 派发折成错误");
      const secondText = second.content.find((b) => b.type === "text").text;
      const secondParsed = JSON.parse(secondText);
      assert.equal(secondParsed.accepted, true);
      assert.equal(secondParsed.providerSessionRouting, "first_turn_requested", "回执如实说首轮");
      assert.ok(!UUID_V4_ANY.test(JSON.stringify(second)), "受理回执不带任何会话 id");

      // 不带 fresh：拒绝，且回执里找不到 runId / 会话 id / Lead id / 工作区路径。
      const third = await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "q3", expectedWorkspaceRoot: dir, readOnly: true } });
      assert.equal(third.isError, true, "不带 fresh 仍是拒绝");
      const dumped = JSON.stringify(third);
      const text = third.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/fresh: true/.test(text), "拒绝文案仍指明 fresh: true 这条出路");
      assert.ok(!dumped.includes(firstRunId), "回执不含在跑那单的 runId");
      assert.ok(!dumped.includes(seen[0].leadSession), "回执不含 Lead 会话 id");
      assert.ok(!dumped.includes(dir), "回执不含工作区路径");
      assert.ok(!UUID_V4_ANY.test(dumped), "回执不含任何会话 id");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("253 MCP-8: 克隆还被占着（clone_busy）用不含 fresh 提示的固定文案——那时带 fresh 会重置会话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-253-mcp8-"));
  try {
    const { execSync } = await import("node:child_process");
    execSync("git init", { cwd: dir, stdio: "pipe" });
    execSync('git config user.email t@t.com', { cwd: dir, stdio: "pipe" });
    execSync('git config user.name t', { cwd: dir, stdio: "pipe" });
    writeFileSync(join(dir, "README.md"), "# x\n", "utf8");
    execSync("git add README.md", { cwd: dir, stdio: "pipe" });
    execSync("git commit -m init", { cwd: dir, stdio: "pipe" });

    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const HOLDER_RUN = "run_clone_holder_253";
    const fakeDispatch = async () => { throw new ReuseBusyError(HOLDER_RUN, "clone"); };
    const server = createWaoMcpServer({ registryPath, runDir: "/srv/runs", workspaceRoot: dir, dispatchRunFn: fakeDispatch, certGateOverride: false });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_dispatch", arguments: { agentId: "researcher", prompt: "again", expectedWorkspaceRoot: dir, readOnly: true } });
      assert.equal(res.isError, true);
      const dumped = JSON.stringify(res);
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/wait|settle|stop/i.test(text), "仍是可执行文案（等它收口）");
      assert.ok(!/fresh/.test(text), "克隆忙时不提示 fresh（那时带 fresh 会换代重置会话）");
      assert.ok(!dumped.includes(HOLDER_RUN), "占用者 runId 不回显");
      assert.ok(!dumped.includes("opaqueUuid"), "不泄漏会话 id 字段");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("253 MCP-9: tools/list 的 fresh 参数带使用说明（宿主看得到，不只是源码注释）", async () => {
  const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs" });
  const client = await buildInMemoryClient(server);
  try {
    const tools = (await client.listTools()).tools;
    const dispatchTool = tools.find((t) => t.name === "run_dispatch");
    const fresh = dispatchTool?.inputSchema?.properties?.fresh;
    assert.ok(fresh, "run_dispatch 的 fresh 参数在 wire 上");
    assert.equal(typeof fresh.description, "string", "fresh 带 description（tools/list 可见）");
    assert.ok(fresh.description.length > 0 && fresh.description.length <= 400, "简短（≤400 字符）");
    assert.match(fresh.description, /fresh provider session/i, "说明 fresh 的语义");
    assert.match(fresh.description, /active|in flight|busy/i, "说明槽忙时也受理");
  } finally { await client.close(); await server.close(); }
});

// =====================================================================
// 0052 Hole ② revision: fail-and-drop + epoch + fresh escape hatch (2026-10-10)
// Red team = consult_20261010102629908o3cfxj (opus + kimi): resume doesn't ask whether the
// predecessor succeeded, uuid deterministic derivation makes "dropping a session" structurally impossible,
// no escape hatch. This batch's re-pins: only completed gets resume; abandoning swaps the generation;
// fresh is a Lead discretionary reset.
// 第 253 批修订：fresh 不再被"槽里那一单还在跑"挡住——它本来就不驱动槽里那条会话；它按自己的
// runId 认领独立槽与独立 uuid 开新会话，共享槽的记录一个字不动（不带 fresh 时仍 busy）。
// =====================================================================

async function seedTerminalTranscript(runDir, runId, agentId, terminalState, { sessionCreated = true } = {}) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const t = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId });
  await t.transitionState(null, "pending", "seed");
  await t.append("run.started", { backend: "claude-code" });
  if (sessionCreated) {
    await t.append("session.created", { backend: "process", backendSessionId: "sess_native_1" });
  }
  await t.transitionState("pending", "submitted", "seed");
  await t.transitionState("submitted", terminalState, "seed_done");
  return t;
}

test("0052 ABANDON-1: failed/aborted/timed_out + session.created ⇒ abandon (first + epoch+1 + new uuid); when generation-1 completes it resumes with the current-generation uuid and epoch no longer increments", async () => {
  for (const badState of ["failed", "aborted", "timed_out"]) {
    const dir = mkdtempSync(join(tmpdir(), "wao-0052-ab1-"));
    try {
      const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
      const uuid0 = deriveOpaqueUuid(id);
      const key = deriveReuseKeyHash(id);
      await resolveReuseTurn({ ...id, runDir: dir, runId: "run_bad_1" });
      await seedTerminalTranscript(dir, "run_bad_1", "researcher", badState);

      const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_1" });
      assert.equal(d.kind, "first", `${badState} ⇒ abandon（first，绝不 resume）`);
      assert.notEqual(d.routing.opaqueUuid, uuid0,
        `${badState} ⇒ new generation uuid (the poisoned old session is structurally unreachable)`);
      const entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
      assert.equal(entry.runId, "run_next_1", `${badState} ⇒ slot overwritten`);
      assert.equal(entry.epoch, 1, `${badState} ⇒ epoch+1 recorded in slot`);

      await seedTerminalTranscript(dir, "run_next_1", "researcher", "completed");
      const r = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_resume_1" });
      assert.equal(r.kind, "resume", "generation-1 completes ⇒ resumable");
      assert.equal(r.routing.opaqueUuid, d.routing.opaqueUuid, "resume uses the current-generation uuid");
      const entry2 = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
      assert.equal(entry2.epoch, 1, "epoch not incremented on resume");
    } finally { cleanupDir(dir); }
  }
});

test("0052 ABANDON-2: completed with no session.created ⇒ first and epoch kept (old degrade semantics unchanged; conversation never started, nothing to poison)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0052-ab2-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    await resolveReuseTurn({ ...id, runDir: dir, runId: "run_crash_2" });
    await seedTerminalTranscript(dir, "run_crash_2", "researcher", "completed", { sessionCreated: false });
    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_2" });
    assert.equal(d.kind, "first");
    assert.equal(d.routing.opaqueUuid, deriveOpaqueUuid(id), "epoch unchanged ⇒ same-generation uuid");
    const entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
    assert.equal(entry.epoch, undefined, "no epoch in slot (old shape is byte-compatible)");
  } finally { cleanupDir(dir); }
});

test("0052 FRESH-1: fresh=true × completed predecessor ⇒ abandon per Lead's order (first + epoch+1); without fresh the same scenario resumes (control group)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0052-f1-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const uuid0 = deriveOpaqueUuid(id);
    await resolveReuseTurn({ ...id, runDir: dir, runId: "run_ok_1" });
    await seedTerminalTranscript(dir, "run_ok_1", "researcher", "completed");

    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_1", fresh: true });
    assert.equal(d.kind, "first", "fresh forces abandonment even if predecessor completed");
    assert.notEqual(d.routing.opaqueUuid, uuid0, "fresh switches the generation");
    const key = deriveReuseKeyHash(id);
    let entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
    assert.equal(entry.epoch, 1, "fresh increments generation");

    // Control group: after generation-1 completes, dispatching without fresh resumes normally.
    await seedTerminalTranscript(dir, "run_next_1", "researcher", "completed");
    const r = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_resume_1" });
    assert.equal(r.kind, "resume");
    assert.equal(r.routing.opaqueUuid, d.routing.opaqueUuid, "resume uses the current-generation uuid (fresh doesn't break the chain)");
    entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
    assert.equal(entry.epoch, 1);
  } finally { cleanupDir(dir); }
});

// ===== 第 253 批：fresh 不被"同一专家还在跑"挡住 =====

/** 共享槽里种一单在跑（非终态），返回它与槽的事实。 */
async function seedBusySharedSlot(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
  const keyHash = deriveReuseKeyHash(id);
  await resolveReuseTurn({ ...id, runDir: dir, runId: "run_active_253" });
  await seedTerminalTranscript(dir, "run_active_253", "researcher", "submitted");
  return { dir, id, keyHash, slotPath: join(dir, ".session-reuse", `${keyHash}.json`) };
}

/** 收口种下的那单（同一转录追加终态；from 只是信息性）。 */
async function settleSeededRun(runDir, runId) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId: "researcher" });
  const result = await t.transitionState("submitted", "completed", "seed_done");
  assert.equal(result.accepted, true, "种下的那单可以收口");
}

test("253 FRESH-BUSY-1: 共享槽里有一单在跑 + 同身份 fresh:true ⇒ 照常受理（首轮、独立槽与独立会话），在跑那单的槽记录逐字节不变", async () => {
  const { dir, id, slotPath } = await seedBusySharedSlot("wao-253-fb1-");
  try {
    const sharedUuid = deriveOpaqueUuid(id);
    const before = readFileSync(slotPath, "utf8");
    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_par_253", fresh: true });
    assert.equal(d.kind, "first", "fresh 不再因槽忙被拒");
    assert.equal(d.routing.turn, "first", "路由是首轮");
    assert.equal(d.epoch, 0, "独立槽没有前任，代数从头开始");
    assert.notEqual(d.routing.opaqueUuid, sharedUuid, "开的是独立的新会话，不重用在跑那单的 uuid");
    assert.equal(d.claim.keyHash, deriveReuseKeyHash({ ...id, standaloneRunId: "run_par_253" }),
      "按自己的 runId 认领独立槽（共享槽不参与）");
    assert.equal(readFileSync(slotPath, "utf8"), before, "在跑那单的槽记录一个字不动");
    assert.ok(readFileSync(join(dir, ".session-reuse", `${d.claim.keyHash}.json`), "utf8").includes("run_par_253"),
      "独立槽记在它自己的键下");

    // 两单并行的 fresh 各开各的会话：绝不能拿同一个 uuid 并发驱动一条 provider 会话。
    const d2 = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_par_253b", fresh: true });
    assert.equal(d2.kind, "first");
    assert.notEqual(d2.routing.opaqueUuid, d.routing.opaqueUuid, "并发两单 fresh 各有各的会话");
    assert.equal(readFileSync(slotPath, "utf8"), before, "共享槽仍未被碰");
    assert.equal(reuseSlotFiles(dir).length, 3, "共享槽 + 两单各自的独立槽");
  } finally { cleanupDir(dir); }
});

test("253 FRESH-BUSY-2: 同一情形不带 fresh ⇒ 仍是 busy（同一 provider 会话不并发驱动），槽不动、零新槽", async () => {
  const { dir, id, slotPath } = await seedBusySharedSlot("wao-253-fb2-");
  try {
    const before = readFileSync(slotPath, "utf8");
    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_253" });
    assert.equal(d.kind, "busy", "不带 fresh 时照旧拒绝");
    assert.equal(d.activeRunId, "run_active_253", "报出占用者");
    assert.equal(readFileSync(slotPath, "utf8"), before, "被拒的派发不改槽");
    assert.equal(reuseSlotFiles(dir).length, 1, "拒了就不认领任何槽");
  } finally { cleanupDir(dir); }
});

test("253 FRESH-BUSY-3: 在跑那单收口后，不带 fresh 的下一单照旧续接它（并行的 fresh 那单不影响）", async () => {
  const { dir, id, keyHash, slotPath } = await seedBusySharedSlot("wao-253-fb3-");
  try {
    const parallel = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_par_253", fresh: true });
    assert.equal(parallel.kind, "first");
    await settleSeededRun(dir, "run_active_253");
    const next = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_253" });
    assert.equal(next.kind, "resume", "续接的是在跑收口那单");
    assert.equal(next.routing.priorRunId, "run_active_253");
    assert.equal(next.routing.opaqueUuid, deriveOpaqueUuid(id),
      "续接用的仍是共享槽这一代的 uuid（fresh 那单没动它）");
    const entry = JSON.parse(readFileSync(slotPath, "utf8"));
    assert.equal(entry.runId, "run_next_253", "共享槽此时才被本单认领");
    assert.equal(entry.epoch, undefined, "代数没被并行 fresh 那单抬高");
    assert.notEqual(deriveReuseKeyHash({ ...id, standaloneRunId: "run_par_253" }), keyHash,
      "独立槽与共享槽是两个键");
  } finally { cleanupDir(dir); }
});

test("0052 FRESH-3: fresh=true with no entry ⇒ plain first (epoch 0, nothing to abandon)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0052-f3-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_first_1", fresh: true });
    assert.equal(d.kind, "first");
    assert.equal(d.routing.opaqueUuid, deriveOpaqueUuid(id), "no predecessor ⇒ generation-0 uuid");
    const key = deriveReuseKeyHash(id);
    const entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
    assert.equal(entry.epoch, undefined, "no epoch field (old shape)");
  } finally { cleanupDir(dir); }
});

test("253 FRESH-BUSY-4: 「转录还没出现 + 条目新鲜」（在飞判定的另一格）带 fresh 同样照常受理；不带 fresh 仍 busy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-253-fb4-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    const clock = Date.now();
    // 认领了槽位但转录尚未落盘（runner 还在起步）：age 新鲜 = 在飞。
    await resolveReuseTurn({ ...id, runDir: dir, runId: "run_active_253", now: clock });
    const slotPath = join(dir, ".session-reuse", `${key}.json`);
    const before = readFileSync(slotPath, "utf8");
    const busy = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_253", now: clock });
    assert.equal(busy.kind, "busy");
    assert.equal(busy.activeRunId, "run_active_253");
    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_par_253", fresh: true, now: clock });
    assert.equal(d.kind, "first");
    assert.equal(d.routing.turn, "first");
    assert.equal(readFileSync(slotPath, "utf8"), before, "共享槽（在飞那单的认领）不动");
  } finally { cleanupDir(dir); }
});

test("253 FRESH-BUSY-5: 槽记录损坏（present-but-invalid）时 fresh 也不静默开新会话——fail-closed 不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-253-fb5-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    mkdirSync(join(dir, ".session-reuse"), { recursive: true });
    writeFileSync(join(dir, ".session-reuse", `${key}.json`),
      JSON.stringify({ runId: "bad/id", updatedAt: Date.now() }), "utf8");
    await assert.rejects(
      () => resolveReuseTurn({ ...id, runDir: dir, runId: "run_par_253", fresh: true }),
      /damaged.*refusing instead of silently starting a fresh provider conversation/s,
      "损坏的槽不被 fresh 当成'没有前任'",
    );
  } finally { cleanupDir(dir); }
});

test("253 CLOCK-1: 时钟在拿锁之后取——近同时认领写下的 updatedAt 不得把正常槽误判为损坏（受控交错）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-253-clock-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    const store = createReuseStore(dir);
    // io.stat 是 withKeyLock 在拿锁之前的最后一个 await：卡住它 = 把这一单停在"已取过时间、
    // 还没拿到锁"的窗口里（旧实现正是在进锁前取时钟，于是这段等待会让它手里的时间过期）。
    let armed = true;
    let reachedStat;
    const parked = new Promise((resolve) => { reachedStat = resolve; });
    let releaseStat;
    const gate = new Promise((resolve) => { releaseStat = resolve; });
    const gatedStore = {
      ...store,
      io: {
        ...store.io,
        stat: async (p) => {
          if (armed) { armed = false; reachedStat(); await gate; }
          return store.io.stat(p);
        },
      },
    };

    const freshCall = resolveReuseTurn({ ...id, runDir: dir, runId: "run_par_253", fresh: true, reuseStore: gatedStore });
    await parked;
    // 让它手里的时间比随后那次认领写下的 updatedAt 早出未来容差（1000ms）之外。
    await lockSleep(1_400);
    const plain = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_plain_253", reuseStore: store });
    assert.equal(plain.kind, "first", "常规单先认领共享槽");
    const claimed = await store.readEntry(key);
    assert.equal(claimed.runId, "run_plain_253");

    releaseStat();
    const d = await freshCall;
    assert.equal(d.kind, "first", "刚认领的槽不是损坏：fresh 照常走独立槽");
    assert.notEqual(d.routing.opaqueUuid, plain.routing.opaqueUuid, "仍是两条会话");
    assert.deepEqual(await store.readEntry(key), claimed, "共享槽保持常规单那一条，没被改写");
    // 真正的未来时间戳照旧拒绝（容差仍生效）。
    const futureClock = Date.now() - 60_000;
    await assert.rejects(
      () => resolveReuseTurn({ ...id, runDir: dir, runId: "run_future_253", now: futureClock, reuseStore: store }),
      /damaged.*refusing instead of silently starting a fresh provider conversation/s,
      "远在未来的 updatedAt 仍是 damage（不因移动到锁内而放松）",
    );
  } finally { cleanupDir(dir); }
});

// ===== 第 256 批：谱系槽认领也在拿锁之后取时间（沿用 253 CLOCK-1 的受控交错手法）=====
//
// 复用槽与独立槽在上一批已改成"拿到槽锁之后才取时间"；谱系槽的认领还在拿锁前取时间，
// 于是同一谱系键两单在 1 秒内抢锁时，等锁那一单手里的时间比对手刚写下的 updatedAt 早出
// 未来容差（1000ms），自己看到的记录被当成"槽损坏"：首轮的槽存储故障会被派发静默吞掉
// （continuable 悄悄降级成不可续），续接轮直接被拒。

const LINEAGE_MATERIAL_256 = Object.freeze({
  workspace: "D:/proj",
  agentId: "coder_hq",
  laneFingerprint: "lane:" + "ab".repeat(8),
  roleSha256: "none",
});

/** 把一单调到"已开始、还没拿到锁"：withKeyLock 拿锁前最后一个 await 是 io.stat（同 CLOCK-1）。 */
function gatedLineageStore(dir) {
  const store = createLineageStore(dir);
  let armed = true;
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let reachedGate;
  const parked = new Promise((resolve) => { reachedGate = resolve; });
  return {
    store: {
      ...store,
      io: {
        ...store.io,
        stat: async (p) => {
          if (armed) { armed = false; reachedGate(); await gate; }
          return store.io.stat(p);
        },
      },
    },
    parked,
    release: () => releaseGate(),
  };
}

test("256 CLOCK-LIN-1: 谱系首轮认领的时钟在拿锁之后取——等锁期间别人认领的槽不得被判损坏（受控交错）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-256-lin1-"));
  try {
    const lineage = { ...LINEAGE_MATERIAL_256, rootRunId: "run_lin_root_256" };
    const key = deriveLineageReuseKeyHash(lineage);
    const slotPath = join(dir, ".lineage-reuse", `${key}.json`);
    const gated = gatedLineageStore(dir);
    const parkedCall = resolveLineageFirstTurn({
      runDir: dir, runId: "run_lin_a_256", ...lineage, reuseStore: gated.store,
    });
    await gated.parked;
    // 让等锁这一单手里的时间比随后那次认领写下的 updatedAt 早出未来容差（1000ms）之外。
    await lockSleep(1_400);
    const b = await resolveLineageFirstTurn({ runDir: dir, runId: "run_lin_b_256", ...lineage });
    assert.equal(b.kind, "first", "另一单先认领谱系槽");
    const bEntry = JSON.parse(readFileSync(slotPath, "utf8"));
    // 让等锁那一单看到"前任终态"（写不写都不影响它是 first；这里让它真去认领槽位）。
    await seedTerminalTranscript(dir, "run_lin_b_256", "coder_hq", "completed");

    gated.release();
    const a = await parkedCall;
    assert.equal(a.kind, "first", "等锁那一单照常认领（旧实现把它判成槽损坏，派发静默降级成不可续）");
    const entry = JSON.parse(readFileSync(slotPath, "utf8"));
    assert.equal(entry.runId, "run_lin_a_256", "槽归等锁那一单");
    assert.ok(entry.updatedAt >= bEntry.updatedAt,
      "写槽用的是拿锁之后取的时间（不早于等锁期间对手写下的 updatedAt）");

    // 真正的未来时间戳照旧拒绝（容差仍生效，不因移动到锁内而放松）。
    await assert.rejects(
      () => resolveLineageFirstTurn({
        runDir: dir, runId: "run_lin_future_256", ...lineage, now: Date.now() - 60_000,
      }),
      /routing entry.*damaged/s,
      "远在未来的 updatedAt 仍是 damage",
    );
  } finally { cleanupDir(dir); }
});

test("256 CLOCK-LIN-2: 谱系续接的时钟在拿锁之后取——等锁期间别人认领的槽不得被当损坏拒绝（受控交错）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-256-lin2-"));
  try {
    const lineage = { ...LINEAGE_MATERIAL_256, rootRunId: "run_lin_root_256b" };
    // 根先认领谱系槽，根运行终态（父可续接）。
    await resolveLineageFirstTurn({ runDir: dir, runId: "run_lin_root_256b", ...lineage });
    await seedTerminalTranscript(dir, "run_lin_root_256b", "coder_hq", "completed");

    const gated = gatedLineageStore(dir);
    const parkedCall = resolveLineageContinuationTurn({
      runDir: dir, runId: "run_lin_child_1_256", parentRunId: "run_lin_root_256b", ...lineage,
      reuseStore: gated.store,
    });
    await gated.parked;
    await lockSleep(1_400);
    const c2 = await resolveLineageContinuationTurn({
      runDir: dir, runId: "run_lin_child_2_256", parentRunId: "run_lin_root_256b", ...lineage,
    });
    assert.equal(c2.kind, "resume", "另一单先续接并占住槽");

    gated.release();
    const c1 = await parkedCall;
    assert.equal(c1.kind, "busy", "等锁那一单看到刚认领的槽按在跑处理（旧实现判成槽损坏、直接拒掉）");
    assert.equal(c1.activeRunId, "run_lin_child_2_256");
  } finally { cleanupDir(dir); }
});

test("0052 EPOCH-1: uuid generation compatibility—epoch 0/absent same as legacy school, ≥1 differs and is monotonic; keyHash ignores epoch entirely (slots don't drift across generations)", () => {
  const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
  const legacy = deriveOpaqueUuid(id);
  assert.equal(deriveOpaqueUuid({ ...id, epoch: 0 }), legacy, "epoch 0 = no field added ⇒ byte-identical (zero migration for live sessions)");
  const e1 = deriveOpaqueUuid({ ...id, epoch: 1 });
  const e2 = deriveOpaqueUuid({ ...id, epoch: 2 });
  assert.notEqual(e1, legacy);
  assert.notEqual(e1, e2, "generation numbers strictly monotonic and distinguishable");
  for (const v of [e1, e2]) assert.match(v, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "still a legal RFC4122 v4");
  assert.equal(deriveReuseKeyHash({ ...id, epoch: 5 }), deriveReuseKeyHash(id),
    "keyHash 从不消费 epoch（路由槽=身份锚点，不随代数漂移）");
  assert.throws(() => deriveOpaqueUuid({ ...id, epoch: -1 }), /epoch/);
  assert.throws(() => deriveOpaqueUuid({ ...id, epoch: 1.5 }), /epoch/);
});

test("0052 EPOCH-2: 槽内 epoch 在场但非法（负/小数/字符串/null）⇒ damage 拒绝（形状纪律不因新字段放松）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0052-ep2-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    mkdirSync(join(dir, ".session-reuse"), { recursive: true });
    for (const bad of [-1, 1.5, "1", null]) {
      writeFileSync(join(dir, ".session-reuse", `${key}.json`),
        JSON.stringify({ runId: "run_x_1", updatedAt: Date.now() - 60_000, epoch: bad }), "utf8");
      await assert.rejects(
        () => resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_1" }),
        /damaged.*refusing instead of silently starting a fresh provider conversation/s,
        `epoch=${JSON.stringify(bad)} must be treated as damage`,
      );
    }
  } finally { cleanupDir(dir); }
});

test("256 MARKER-1: 槽条目里的 standalone 字段在场但不是 true（false/null/字符串/1）⇒ damage 拒绝（形状纪律不放宽）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-256-marker-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    mkdirSync(join(dir, ".session-reuse"), { recursive: true });
    for (const bad of [false, null, "true", 1]) {
      writeFileSync(join(dir, ".session-reuse", `${key}.json`),
        JSON.stringify({ runId: "run_marker_1", updatedAt: Date.now() - 60_000, standalone: bad }), "utf8");
      await assert.rejects(
        () => resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_1" }),
        /damaged.*refusing instead of silently starting a fresh provider conversation/s,
        `standalone=${JSON.stringify(bad)} must be treated as damage（绝不静默读成共享槽）`,
      );
      // 回收面的同一次读也判为"认领面看不全"（不是"没有这个槽"）。
      const listed = await createReuseStore(dir).listEntries();
      assert.equal(listed.complete, false, `standalone=${JSON.stringify(bad)} 让槽清单不完整`);
    }
  } finally { cleanupDir(dir); }
});

test("槽文件被别的进程短暂占住（EPERM/EBUSY）时重试改名与删除；其他错误照旧立即抛出且不留临时文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-slot-transient-"));
  try {
    const { io } = createReuseStore(dir);
    const failing = (name, codes) => async (...args) => {
      const code = codes.shift();
      if (code) throw Object.assign(new Error(code), { code });
      return io[name](...args);
    };
    for (const create of [createReuseStore, createLineageStore]) {
      const held = create(dir, {
        rename: failing("rename", ["EPERM", "EBUSY"]), unlink: failing("unlink", ["EPERM"]),
      });
      const file = join(held.dir, "k.json");
      await held.writeEntry("k", { runId: "run_a" });
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { runId: "run_a" });
      await held.deleteEntry("k");
      assert.equal(existsSync(file), false);
      await held.deleteEntry("k"); // 不在 = 已删

      const denied = create(dir, { rename: failing("rename", ["EACCES"]) });
      await assert.rejects(denied.writeEntry("k", { runId: "run_b" }), { code: "EACCES" });
      assert.deepEqual(readdirSync(held.dir), []);
    }
  } finally { cleanupDir(dir); }
});

test("0052 STALE-1: 转录缺失且条目过期 ⇒ first + epoch+1（不可知=可能已中毒，同弃档纪律）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0052-st1-"));
  try {
    const id = { leadSession: "lead-A", workspace: "D:/proj", agentId: "researcher" };
    const key = deriveReuseKeyHash(id);
    const uuid0 = deriveOpaqueUuid(id);
    const t0 = Date.now();
    await resolveReuseTurn({ ...id, runDir: dir, runId: "run_ghost_1", now: t0 });
    // 不写转录；条目已过期（注入 24h 后的时钟）。
    const d = await resolveReuseTurn({ ...id, runDir: dir, runId: "run_next_1", now: t0 + 24 * 3600 * 1000 });
    assert.equal(d.kind, "first", "stale 崩溃收回槽位");
    assert.notEqual(d.routing.opaqueUuid, uuid0, "stale 崩溃换代（状态不可知按可能已中毒处理）");
    const entry = JSON.parse(readFileSync(join(dir, ".session-reuse", `${key}.json`), "utf8"));
    assert.equal(entry.epoch, 1);
  } finally { cleanupDir(dir); }
});

// ===== TD-398: 复用路由锁 = 命名管道独占锁（进程一死由系统放锁）=====

const lockSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function flipCasePath(p) {
  return p.split("").map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}

async function waitForChildOutput(handle, tag, ms = 20_000) {
  const end = Date.now() + ms;
  while (!handle.output().includes(tag)) {
    if (Date.now() > end) throw new Error(`timed out waiting for child output ${tag}`);
    await lockSleep(25);
  }
}

async function killLockChild(handle) {
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill();
  await handle.done;
}

/** 子进程：在锁内阻塞在 readEntry 上（打印 "in" 表示已持锁），一直持有到被杀。 */
function startReuseLockHolder(runDir, identity, holdMs) {
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "application", "sessionReuse.js")).href;
  const script = `
    const { resolveReuseTurn } = await import(${JSON.stringify(moduleUrl)});
    const blockingStore = {
      dir: process.argv[1] + "/.session-reuse",
      readEntry: async () => {
        console.log("in");
        await new Promise((r) => setTimeout(r, Number(process.argv[2])));
        return null;
      },
      writeEntry: async () => {},
    };
    await resolveReuseTurn({
      runDir: process.argv[1], runId: "run_lock_holder",
      leadSession: process.argv[3], workspace: process.argv[4], agentId: process.argv[5],
      reuseStore: blockingStore,
    });
  `;
  const args = [runDir, String(holdMs), identity.leadSession, identity.workspace, identity.agentId];
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, ...args], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = new Promise((resolve) => child.on("close", () => resolve(out)));
  return { child, done, output: () => out };
}

test("TD-398: 复用路由锁跨进程——持有者活着时等待者 5 秒超时（旧实现 30 秒后按年龄接管）；被杀即放行；路径大小写折叠成同一把锁", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m11c-lock-"));
  const identity = { leadSession: "lead-lock", workspace: "D:/proj", agentId: "researcher" };
  const keyHash = deriveReuseKeyHash(identity);
  const flipped = process.platform === "win32" ? flipCasePath(dir) : dir;
  const holder = startReuseLockHolder(dir, identity, 60_000);
  try {
    await waitForChildOutput(holder, "in");
    if (process.platform === "win32") {
      assert.equal(reuseSlotLockName("session-reuse-slot", flipped, keyHash),
        reuseSlotLockName("session-reuse-slot", dir, keyHash),
        "Windows 不区分路径大小写：同一运行目录的不同写法必须派生同一把锁");
    }
    const started = Date.now();
    await assert.rejects(
      () => resolveReuseTurn({ runDir: flipped, runId: "run_lock_waiter", ...identity }),
      (error) => {
        assert.match(error.message, /^sessionReuse: timed out waiting for routing lock \(key [0-9a-f]{8}\)$/,
          "等待超时文案保持不变");
        assert.equal(error.cause?.code, "EXCLUSIVE_LOCK_TIMEOUT", "超时来自管道锁");
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 4_900, `等满 5 秒预算才报错（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 20_000, `超时有上界（实际 ${elapsed}ms）`);
  } finally {
    await killLockChild(holder);
  }
  try {
    // 持有者已死：系统自动放锁，不必等任何陈旧界（旧实现是 30 秒）。
    const started = Date.now();
    const d = await resolveReuseTurn({ runDir: flipped, runId: "run_lock_waiter", ...identity });
    const elapsed = Date.now() - started;
    assert.equal(d.kind, "first", "锁一放开就正常判 first 并认领槽位");
    assert.ok(elapsed < 2_000, `持有者一死立刻放行（实际 ${elapsed}ms，远小于 30 秒陈旧界）`);
  } finally { cleanupDir(dir); }
});
