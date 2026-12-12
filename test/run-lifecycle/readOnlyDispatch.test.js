// test/run-lifecycle/readOnlyDispatch.test.js
//
// Round 4 Bundle B — read-only run DECLARATION wiring (advisory + in-flight
// alerting, NO hard gate) across the four boundaries:
//
//   1. dispatchRun service   — readOnly pushes --isolate --read-only to the
//      detached runner argv (closing the delivery-only --isolate gap for the
//      non-delivery branch); readOnly × delivery is refused by a TYPED error
//      (ReadOnlyDeliveryConflictError) before ANY side effect; 第 265 批起只读
//      非交付派发照带交付派发同一套规则建 run_lineage 可续谱系根（可续不改变
//      只读语义）；readOnly × correctable coexists (a correction is a Lead instruction).
//   2. RunManager.start      — readOnly FORCES worktree isolation (TD-251 W1a:
//      non-reuse=ephemeral deferred release, reuse=persistent; overrides
//      isolate:false), fails CLOSED on worktree
//      creation failure (typed ReadOnlyWorktreeRequiredError, zero transcript
//      side effects — the legacy degrade-to-source-cwd stays readOnly-free),
//      and persists the exactly-once run.read_only_declared durable fact with
//      an empty bounded payload.
//   3. MCP run_dispatch      — handler-layer mutual exclusion (fixed safe text
//      + closed-set reason code read_only_delivery_conflict; NOT a top-level
//      schema .refine()), readOnly threading to the dispatcher, and the
//      additive input/output schema members on tools/list.
//   4. CLI `run --read-only` — × --delivery-spec-file / × --no-isolate are
//      refused before any side effect; the foreground path threads the
//      declaration into RunManager.start.
//
// Owner constraint pinned here (the no-hard-gate regression): a read-only run
// whose worker writes files anyway reaches its NATURAL terminal state —
// nothing stops, aborts, or fails the run — while the confirmed file_written
// evidence stays in the transcript (the evidence channel) and the activity
// projection surfaces writes_observed for the Lead's final judgment.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import { dispatchRun as dispatchRunService, ReadOnlyDeliveryConflictError } from "../../src/application/runDispatch.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

// 第 266 批：派发服务接**入口合成的注册表句柄**（服务不再读盘）。测试入口=本包装器：
// 把盘上路径用同一个合成器换成句柄（车道表取本安装表，与改前缺省读法同一份）。
const dispatchRun = (input) => dispatchRunService(
  input.registryPath && !input.registry
    ? { ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) }
    : input,
);
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { ReadOnlyWorktreeRequiredError } from "../../src/runManager.js";
import { IsolationRootLinkError, createWorktree } from "../../src/isolation.js";
import { readTranscript, findState } from "../../src/transcript.js";
import { diagnoseFailure, READ_ONLY_WORKTREE_REQUIRED_MESSAGE } from "../../src/diagnosis.js";
import { readRunActivity } from "../../src/application/runActivity.js";
import { projectRunActivity } from "../../src/application/runActivityProjection.js";

// ===== Helpers =====

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name t", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m init", { cwd: dir, stdio: "pipe" });
}

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

function makeFakeSpawn() {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { unref() {} };
  };
  return { fakeSpawn, calls };
}

const FAKE_WORKTREE = "D:/wao-fake/worktree_wt";

/** A recording process backend whose event stream is configurable. */
function recordingBackend(events = []) {
  const spawns = [];
  const backend = {
    supportsRoleContract: true,
    sessionOutlivesProcess: false,
    async spawn(agent, task) {
      spawns.push({ agent, task });
      return {
        backend: "claude-code",
        backendSessionId: "s1",
        messageId: "m1",
        admittedSeq: 1,
        async *events() {
          for (const ev of events) yield ev;
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return { backend, spawns };
}

/** RunManager with an injectable createWorktreeFn/createReadOnlyCloneFn + fake backend. */
function makeManager({ dir, backend, createWorktreeFn, createReadOnlyCloneFn, agentCwd = dir }) {
  return new RunManager({
    config: {
      registry: join(dir, "agents.json"),
      runDir: join(dir, "runs"),
      pollInterval: 10,
      waitTimeout: 5000,
      timeout: 5000,
      retries: 0,
      defaultIsolation: "none",
    },
    readRegistry: async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return { id, backend: "claude-code", cwd: agentCwd, ...defined };
      },
      listAgents() { return []; },
    }),
    backendFor: () => backend,
    userEnvReader: async () => ({}),
    ...(createWorktreeFn ? { createWorktreeFn } : {}),
    ...(createReadOnlyCloneFn ? { createReadOnlyCloneFn } : {}),
  });
}

/** TD-397 复核：runId 占用的释放标记在 <runDir>/.claims/<runId>.g0.released。 */
function claimReleased(dir, runId) {
  return existsSync(join(dir, "runs", ".claims", `${runId}.g0.released`));
}

/** 真 git 仓 + 临时 junction 目标，供"先拒绝、移除联接点后同 runId 重试"用例。 */
function makeLinkedRepo(dir) {
  const repo = join(dir, "repo");
  mkdirSync(repo);
  makeGitRepo(repo);
  const outside = mkdtempSync(join(tmpdir(), "wao-td397-outside-"));
  symlinkSync(outside, join(repo, ".wao-worktrees"), "junction");
  return { repo, outside };
}

// =====================================================================
// 1. dispatchRun service
// =====================================================================

test("RO-D1: readOnly:true pushes BOTH --isolate and --read-only to the runner argv (non-delivery branch)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-d1-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const result = await dispatchRun({
      agentId: "coder_low",
      prompt: "survey only",
      registryPath,
      runDir: join(dir, "runs"),
      readOnly: true,
      spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, true);
    assert.equal(calls.length, 1, "spawn exactly once");
    const argv = calls[0].args;
    assert.ok(argv.includes("--isolate"), "readOnly forces --isolate on the runner path");
    assert.ok(argv.includes("--read-only"), "readOnly threads the declaration flag");
    assert.ok(!argv.includes("--delivery-json"), "no delivery payload on a read-only dispatch");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-D2: no readOnly → argv carries NEITHER flag (byte-compatible ordinary dispatch)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-d2-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    await dispatchRun({
      agentId: "coder_low",
      prompt: "ordinary task",
      registryPath,
      runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
    });
    const argv = calls[0].args;
    assert.ok(!argv.includes("--isolate"), "no --isolate without readOnly/delivery");
    assert.ok(!argv.includes("--read-only"), "no --read-only without the declaration");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-D3: readOnly × delivery → typed ReadOnlyDeliveryConflictError, zero transcript, zero fork", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-d3-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    await assert.rejects(
      () => dispatchRun({
        agentId: "coder_low",
        prompt: "x",
        registryPath,
        runDir,
        readOnly: true,
        delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
        spawnFn: fakeSpawn,
      }),
      (e) => {
        assert.equal(e.name, "ReadOnlyDeliveryConflictError", "typed error name");
        assert.equal(e.reasonCode, "read_only_delivery_conflict", "closed-set reason code");
        assert.match(e.message, /read_only_delivery_conflict/);
        return true;
      },
    );
    assert.equal(calls.length, 0, "no fork on the contradictory declaration");
    const files = existsSync(runDir) ? execSync("cmd /c dir /b", { cwd: runDir, stdio: "pipe" }).toString() : "";
    assert.equal(files.trim(), "", "zero transcript written (no orphaned pending run)");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-D4 (第 165 批): readOnly × in-flight correction channel coexists (derived from backend capability)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-d4-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    await dispatchRun({
      agentId: "coder_low",
      prompt: "x",
      registryPath,
      runDir: join(dir, "runs"),
      readOnly: true,
      // 第 165 批：通道由后端能力推导，不再是派发开关。
      backendFor: () => ({ supportsInFlightCorrection: true }),
      spawnFn: fakeSpawn,
    });
    const argv = calls[0].args;
    assert.ok(argv.includes("--correctable"));
    assert.ok(argv.includes("--isolate"));
    assert.ok(argv.includes("--read-only"));
  } finally {
    cleanupDir(dir);
  }
});

test("RO-D5 (第 165 批 / 第 265 批): readOnly × delivery 硬拒；只读非交付派发建可续谱系根", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-d5-"));
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  makeGitRepo(repo);
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    // 1) 只读 + 交付：既有 readOnly × delivery 硬拒（只读运行永远不是交付）。
    await assert.rejects(
      () => dispatchRun({
        agentId: "coder_low",
        prompt: "x",
        registryPath,
        runDir: join(dir, "runs"),
        readOnly: true,
        delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
        leadSession: "lead-session-1",
        cwd: repo,
        backendFor: () => ({ supportsSessionReuse: true }),
        spawnFn: fakeSpawn,
      }),
      (e) => e.name === "ReadOnlyDeliveryConflictError",
      "the pre-existing readOnly×delivery gate refuses the combination",
    );
    assert.equal(calls.length, 0, "no fork");
    // 2) 只读非交付（第 265 批）：能续的后端建 run_lineage 谱系根——runs continue
    //    事后可续接同一 provider 会话；只读语义不变（--read-only 照旧）。
    const r = await dispatchRun({
      agentId: "coder_low",
      prompt: "x",
      registryPath,
      runDir: join(dir, "runs2"),
      readOnly: true,
      leadSession: "lead-session-1",
      cwd: repo,
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.equal(r.continuable, true, "只读派发也建可续谱系根");
    assert.equal("continuableOff" in r, false, "开成了就不带关闭原因");
    assert.ok(calls[0].args.includes("--read-only"));
    const routing = JSON.parse(calls[0].args[calls[0].args.indexOf("--session-reuse-json") + 1]);
    assert.equal(routing.mode, "run_lineage");
    assert.equal(routing.turn, "first");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 2. RunManager.start
// =====================================================================

test("RO-R1: readOnly forces worktree isolation over an explicit isolate:false and writes the declaration exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-r1-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    let wtCalls = 0;
    let cloneCalls = 0;
    const manager = makeManager({
      dir,
      backend,
      // 决定 0102：readOnly 非复用轮的树形态=私有克隆——隔离缝走 cloneFn。
      createReadOnlyCloneFn: async () => {
        cloneCalls += 1;
        return { path: FAKE_WORKTREE, branch: "wao/run_ro_r1", baseCommit: "a".repeat(40), form: "private_clone" };
      },
      createWorktreeFn: async () => {
        wtCalls += 1;
        return { path: FAKE_WORKTREE, branch: "wao/run_ro_r1" };
      },
    });
    const run = await manager.start("coder_low", {
      prompt: "survey",
      // The declaration must override an explicit opt-OUT of isolation.
      isolate: false,
      readOnly: true,
    });
    assert.equal(cloneCalls, 1, "isolation created via the private-clone seam despite isolate:false");
    assert.equal(wtCalls, 0, "createWorktreeFn is NOT the readOnly isolation seam (decision 0102)");
    // The worker spawns INSIDE the worktree.
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].agent.cwd, FAKE_WORKTREE, "backend spawn cwd is the worktree");
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.equal(started.worktreePath, FAKE_WORKTREE, "run.started persists the worktree authority");
    const declarations = events.filter((e) => e.type === "run.read_only_declared");
    assert.equal(declarations.length, 1, "exactly one declaration fact");
    // Bounded, no sensitive payload: the envelope IS the fact.
    const payloadKeys = Object.keys(declarations[0]).filter((k) => !["ts", "seq", "runId", "agentId", "type"].includes(k));
    assert.deepEqual(payloadKeys, [], "declaration payload is empty by construction");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-W1: 私有克隆的源仓根（建克隆时实际用的那个）作为 task.cloneSourceRoot 交给 backend；普通运行不带这个键", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-r3-"));
  try {
    // 从仓库子目录派发：克隆来自 Git 根，交给 backend 的必须是根（不是 agent.cwd 那个子目录）。
    const subdir = join(dir, "nested", "sub");
    mkdirSync(subdir, { recursive: true });
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: subdir } });
    const cloned = recordingBackend([{ kind: "done", reason: "completed" }]);
    const subdirManager = makeManager({
      dir,
      backend: cloned.backend,
      agentCwd: subdir,
      createReadOnlyCloneFn: async () => ({
        path: FAKE_WORKTREE,
        branch: "wao/run_ro_w1",
        baseCommit: "a".repeat(40),
        form: "private_clone",
        // 建克隆的代码解析出的源仓根（子目录入口也一样）
        sourceRoot: dir,
      }),
    });
    await subdirManager.start("coder_low", { prompt: "survey", readOnly: true });
    assert.equal(cloned.spawns.length, 1);
    assert.equal(cloned.spawns[0].task.cloneSourceRoot, dir,
      "cloneSourceRoot 是建克隆实际用的源仓根，不是 agent.cwd（子目录）");
    assert.notEqual(cloned.spawns[0].task.cloneSourceRoot, subdir, "不是子目录");

    // 克隆代码没给源仓根 → 不带这个键（backend 不授权、只记事实；绝不拿 agent.cwd 顶上）。
    const anonymous = recordingBackend([{ kind: "done", reason: "completed" }]);
    const anonymousManager = makeManager({
      dir,
      backend: anonymous.backend,
      agentCwd: subdir,
      createReadOnlyCloneFn: async () => ({
        path: FAKE_WORKTREE, branch: "wao/run_ro_w1b", baseCommit: "b".repeat(40), form: "private_clone",
      }),
    });
    await anonymousManager.start("coder_low", { prompt: "survey", readOnly: true });
    assert.equal("cloneSourceRoot" in anonymous.spawns[0].task, false,
      "没有源仓根就不带这个键（不回落到 agent.cwd）");

    // 对照：普通运行没有隔离树，也不带这个键（旧行为逐字节不变）。
    const plain = recordingBackend([{ kind: "done", reason: "completed" }]);
    const plainManager = makeManager({ dir, backend: plain.backend });
    await plainManager.start("coder_low", { prompt: "work" });
    assert.equal("cloneSourceRoot" in plain.spawns[0].task, false, "普通运行不带 cloneSourceRoot");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-R2: worktree creation failure × readOnly → typed fail-closed refusal with ZERO side effects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-r2-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({
      dir,
      backend,
      // 决定 0102：readOnly 的隔离创建走私有克隆缝——失败同型 fail-closed。
      createReadOnlyCloneFn: async () => {
        throw new Error("git clone failed");
      },
    });
    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x", readOnly: true }),
      (e) => {
        assert.equal(e.name, "ReadOnlyWorktreeRequiredError", "typed error name");
        assert.equal(e.reasonCode, "read_only_worktree_required", "closed-set reason code");
        // 第 254 批续修 1：诊断按"WAO 自己写死的整句报错"兼容旧转录——这句是
        // 单一常量（诊断与错误类共用），改文案必须同时改这里，不能让两处分叉。
        assert.equal(e.message, READ_ONLY_WORKTREE_REQUIRED_MESSAGE, "固定报错文本 = 诊断侧常量");
        assert.ok(!e.message.includes("git worktree add failed"), "no operational detail echoed");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "no backend spawn");
    // Zero transcript side effects: no run.started, no run.isolation_failed,
    // no declaration, no pending transition — the degrade path is plugged.
    const runFiles = existsSync(join(dir, "runs")) ? join(dir, "runs") : null;
    if (runFiles) {
      const jsonl = execSync("cmd /c dir /b", { cwd: runFiles, stdio: "pipe" }).toString().split(/\r?\n/).filter((f) => f.endsWith(".jsonl"));
      assert.deepEqual(jsonl, [], "no transcript file written");
    }
  } finally {
    cleanupDir(dir);
  }
});

// 第 254 批：只读建树失败的"运行里看得见"的那一半——detached runner 的启动失败
// 收口把 typed 错误的闭集 reasonCode 落进 run.error（phase:"start"，没有任何进程
// 起过），诊断面据此给出具名结论与出路，不再落成没有证据的空 unknown。
test("b254: backgroundRunner 只读建树失败 → run.error 带具名 reasonCode，诊断给具名结论", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b254-ro-start-"));
  const savedBypass = process.env.WAO_ALLOW_NESTED_DISPATCH;
  process.env.WAO_ALLOW_NESTED_DISPATCH = "1";
  try {
    const { runBackground } = await import("../../src/backgroundRunner.js");
    const nonGitCwd = join(dir, "not-a-repo");
    mkdirSync(nonGitCwd, { recursive: true });
    const runDir = join(dir, "runs");
    const runId = "run_b254_ro_startup";
    const result = await runBackground({
      agentId: "coder_low",
      prompt: "read only task",
      // 对象 registry = 测试注入缝（自包含，不读真实注册表/车道表）。
      registry: { agents: { coder_low: { backend: "claude-code", cwd: nonGitCwd, model: { id: "claude-sonnet-4-5" } } } },
      runDir,
      runId,
      cwd: nonGitCwd,
      readOnly: true,
      waitTimeout: 1000,
      pollInterval: 10,
    });
    assert.equal(result.failed, true, "启动阶段失败如实 failed");
    const events = await readTranscript(resolveTranscriptPath(runDir, runId));
    const startupError = events.find((e) => e.type === "run.error" && e.phase === "start");
    assert.ok(startupError, "启动失败 run.error 照常落盘");
    assert.equal(startupError.reasonCode, "read_only_worktree_required", "闭集理由码随事实落盘");
    assert.equal(findState(events), "failed", "failed 终态照常落盘");
    const d = diagnoseFailure(events, runId);
    assert.equal(d.category, "unknown", "类别沿用既有闭集");
    assert.equal(d.code, "read_only_worktree_required", "诊断面给出具名结论");
    assert.match(d.evidence[0].fact, /隔离工作树建不出来/);
    assert.match(d.evidence[0].fact, /Git 仓库/);
    assert.match(d.evidence[0].fact, /--cwd/);
  } finally {
    if (savedBypass === undefined) delete process.env.WAO_ALLOW_NESTED_DISPATCH;
    else process.env.WAO_ALLOW_NESTED_DISPATCH = savedBypass;
    cleanupDir(dir);
  }
});

test("RO-R3: worktree creation failure WITHOUT readOnly keeps the legacy degrade (run.isolation_failed, source cwd)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-r3-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({
      dir,
      backend,
      createWorktreeFn: async () => {
        throw new Error("git worktree add failed");
      },
    });
    // Isolation requested (flag true) but NOT read-only → legacy degrade.
    const run = await manager.start("coder_low", { prompt: "x", isolate: true });
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(events.some((e) => e.type === "run.isolation_failed"), "legacy degrade fact persisted");
    assert.ok(!events.some((e) => e.type === "run.read_only_declared"), "no declaration on an ordinary run");
    assert.equal(spawns.length, 1, "ordinary degraded run still spawns");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-397: worktree creation through a link root × ordinary isolation → refuse, NO source-cwd degrade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td397-rm-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({
      dir,
      backend,
      createWorktreeFn: async () => {
        throw new IsolationRootLinkError(join(dir, ".wao-worktrees"), "link");
      },
    });
    // Isolation requested, but NEITHER delivery NOR read-only: exactly the
    // branch whose legacy behavior appended run.isolation_failed and fell back
    // to the source checkout. A link-root refusal must NOT take that branch.
    await assert.rejects(
      () => manager.start("coder_low", {
        prompt: "x", isolate: true, runId: "run_td397_link_refusal",
      }),
      (e) => {
        assert.equal(e.name, "IsolationRootLinkError", "the named refusal propagates");
        assert.equal(e.code, "isolation_root_link");
        return true;
      },
    );
    assert.equal(spawns.length, 0, "no backend spawn — in particular none in the source cwd");
    const runDir = join(dir, "runs");
    const jsonl = existsSync(runDir)
      ? readdirSync(runDir, { recursive: true }).map(String).filter((p) => p.endsWith(".jsonl"))
      : [];
    assert.deepEqual(jsonl, [],
      "zero transcript: no run.started and no run.isolation_failed degrade fact");
  } finally {
    cleanupDir(dir);
  }
});

// ===== TD-397 复核：派发前拒绝必须释放 runId 占用（否则同 runId 重试撞 .g0）=====

test("TD-397 复核: 普通隔离被链接根拒绝 → 占用已释放，移除联接点后同 runId 立即重试成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td397-claim-ordinary-"));
  let outside = null;
  try {
    const linked = makeLinkedRepo(dir);
    outside = linked.outside;
    const repo = linked.repo;
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    const { backend } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({ dir, backend, agentCwd: repo });
    const runId = "run_td397_claim_ordinary";

    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x", isolate: true, runId }),
      (e) => {
        assert.equal(e.name, "IsolationRootLinkError");
        return true;
      },
    );
    assert.ok(claimReleased(dir, runId), "拒绝后占用已释放（.g0.released 在场）");

    // 移除联接点后同一 runId 立即重试：占用未释放会在这里撞 transcript-resolution-conflict。
    rmSync(join(repo, ".wao-worktrees"), { force: true });
    const run = await manager.start("coder_low", { prompt: "x", isolate: true, runId });
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(events.some((e) => e.type === "run.started"), "同一 runId 重试派发成立");
    await run.waitForCompletion({ pollInterval: 5 }).catch(() => {});
  } finally {
    cleanupDir(dir);
    if (outside) cleanupDir(outside);
  }
});

test("TD-397 复核: delivery 建树失败 → 占用已释放，移除联接点后同 runId 立即重试成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td397-claim-delivery-"));
  let outside = null;
  try {
    const linked = makeLinkedRepo(dir);
    outside = linked.outside;
    const repo = linked.repo;
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    const { backend } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({ dir, backend, agentCwd: repo });
    const runId = "run_td397_claim_delivery";
    const delivery = {
      mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --version"],
    };

    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x", isolate: true, runId, delivery }),
      /Refusing to create the isolation root/,
    );
    assert.ok(claimReleased(dir, runId), "delivery 拒绝后占用已释放");

    rmSync(join(repo, ".wao-worktrees"), { force: true });
    const run = await manager.start("coder_low", { prompt: "x", isolate: true, runId, delivery });
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(events.some((e) => e.type === "run.started" && e.delivery), "同一 runId 重试派发成立");
    await run.waitForCompletion({ pollInterval: 5 }).catch(() => {});
  } finally {
    cleanupDir(dir);
    if (outside) cleanupDir(outside);
  }
});

test("TD-397 复核: readOnly 建树失败 → 占用已释放，移除联接点后同 runId 立即重试成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td397-claim-readonly-"));
  let outside = null;
  try {
    const linked = makeLinkedRepo(dir);
    outside = linked.outside;
    const repo = linked.repo;
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    const { backend } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({ dir, backend, agentCwd: repo });
    const runId = "run_td397_claim_readonly";

    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x", readOnly: true, runId }),
      (e) => {
        assert.equal(e.name, "ReadOnlyWorktreeRequiredError");
        return true;
      },
    );
    assert.ok(claimReleased(dir, runId), "readOnly 拒绝后占用已释放");

    rmSync(join(repo, ".wao-worktrees"), { force: true });
    const run = await manager.start("coder_low", { prompt: "x", readOnly: true, runId });
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.ok(started, "同一 runId 重试派发成立");
    assert.equal(started.worktreeForm, "private_clone", "重试走只读私有克隆");
    await run.waitForCompletion({ pollInterval: 5 }).catch(() => {});
  } finally {
    cleanupDir(dir);
    if (outside) cleanupDir(outside);
  }
});

test("TD-397 复核: mkdir 失败（EACCES）→ 普通隔离走降级，不中止派发", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td397-eacces-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    makeGitRepo(repo);
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const deniedMkdir = () => {
      const error = new Error("EACCES: permission denied, mkdir");
      error.code = "EACCES";
      throw error;
    };
    const manager = makeManager({
      dir,
      backend,
      agentCwd: repo,
      createWorktreeFn: (cwd, name) => createWorktree(cwd, name, { mkdirFn: deniedMkdir }),
    });

    // 建目录失败不是链接拒绝：普通隔离按既有降级继续（run.isolation_failed + 源 cwd）。
    const run = await manager.start("coder_low", {
      prompt: "x", isolate: true, runId: "run_td397_eacces_degrade",
    });
    const events = await readTranscript(run.transcript.filePath);
    const isolationFailed = events.find((e) => e.type === "run.isolation_failed");
    assert.ok(isolationFailed, "legacy degrade fact persisted");
    assert.match(isolationFailed.error, /could not create/i, "降级事实带 mkdir 失败原因");
    assert.equal(spawns.length, 1, "degraded run still spawns");
    assert.equal(spawns[0].agent.cwd, repo, "worker runs in the source checkout (legacy degrade)");
    await run.waitForCompletion({ pollInterval: 5 }).catch(() => {});
  } finally {
    cleanupDir(dir);
  }
});

test("RO-R4: RunManager.start refuses readOnly × delivery (defense-in-depth at the spawn authority)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-r4-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend } = recordingBackend([]);
    const manager = makeManager({ dir, backend });
    await assert.rejects(
      () => manager.start("coder_low", {
        prompt: "x",
        readOnly: true,
        delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      }),
      /read_only_delivery_conflict/,
    );
    const runDir = join(dir, "runs");
    if (existsSync(runDir)) {
      const jsonl = execSync("cmd /c dir /b", { cwd: runDir, stdio: "pipe" }).toString().split(/\r?\n/).filter((f) => f.endsWith(".jsonl"));
      assert.deepEqual(jsonl, [], "zero transcript on the refusal");
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RO-R5: NO HARD GATE — a readOnly run with confirmed writes reaches its NATURAL terminal state; evidence + observation stay honest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-r5-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    // The worker writes two files INSIDE the isolated worktree, then completes.
    // Nothing below stops, aborts, or fails the run on the observed writes.
    const { backend } = recordingBackend([
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "editing" }] },
      { kind: "file_written", path: `${FAKE_WORKTREE}/src/a.js`, tool: "Write", toolCallId: "tc1" },
      { kind: "file_written", path: `${FAKE_WORKTREE}/docs/b.md`, tool: "Write", toolCallId: "tc2" },
      { kind: "done", reason: "completed" },
    ]);
    const manager = makeManager({
      dir,
      backend,
      // 决定 0102：readOnly 非复用轮的树形态=私有克隆。
      createReadOnlyCloneFn: async () => ({
        path: FAKE_WORKTREE, branch: "wao/run_ro_r5", baseCommit: "a".repeat(40), form: "private_clone",
      }),
    });
    const run = await manager.start("coder_low", { prompt: "supposedly read-only", readOnly: true });
    const waitResult = await run.waitForCompletion({ pollInterval: 10 });

    // Natural terminal state: completed — NOT aborted/failed by the writes.
    assert.equal(waitResult.completed, true, "run completes naturally despite observed writes");
    const events = await readTranscript(run.transcript.filePath);
    assert.equal(findState(events), "completed", "state machine settles completed");
    assert.ok(!events.some((e) => e.type === "run.stop_requested"), "no stop side effect");
    assert.ok(!events.some((e) => e.type === "run.aborted"), "no abort side effect");
    // The evidence channel is ALIVE: confirmed file_written facts hit the transcript.
    const writes = events.filter((e) => e.type === "run.event" && e.kind === "file_written");
    assert.equal(writes.length, 2, "both writes persisted as durable evidence");

    // The shared read-only observation over the REAL transcript: writes_observed.
    const snapshot = await readRunActivity({
      runId: run.transcript.context.runId,
      runDir: join(dir, "runs"),
    });
    const page = projectRunActivity(snapshot, {
      runId: run.transcript.context.runId,
    });
    assert.equal(page.readOnlyObservation.status, "writes_observed");
    assert.equal(page.readOnlyObservation.complete, true);
    assert.deepEqual(page.readOnlyObservation.writtenPaths, ["docs/b.md", "src/a.js"]);
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 3. MCP run_dispatch surface
// =====================================================================

async function buildServerClient({ dir, registryPath, dispatcher }) {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createWaoMcpServer({
    registryPath,
    runDir: join(dir, "runs"),
    workspaceRoot: dir,
    ...(dispatcher ? { dispatchRunFn: dispatcher } : {}),
  });
  const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client };
}

function fakeDispatchResult() {
  return {
    accepted: true,
    runId: "run_20260816090000000rotest",
    agentId: "coder_low",
    state: "pending",
    providerSessionRouting: "not_used",
  };
}

test("RO-M1: MCP readOnly+delivery → fixed safe text + closed-set reason code; dispatcher never called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-m1-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    let calls = 0;
    const { server, client } = await buildServerClient({
      dir, registryPath,
      dispatcher: async () => { calls += 1; return fakeDispatchResult(); },
    });
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: {
          agentId: "coder_low",
          prompt: "x",
          readOnly: true,
          expectedWorkspaceRoot: dir,
          delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
        },
      });
      assert.equal(res.isError, true, "refused");
      const text = res.content.map((c) => c.text || "").join(" ");
      assert.match(text, /read_only_delivery_conflict/, "closed-set reason code surfaces");
      assert.match(text, /never a delivery/, "fixed actionable guidance");
      assert.equal(calls, 0, "dispatcher call count stays 0 (zero transcript, zero fork)");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RO-M2: MCP readOnly:true threads readOnly to the dispatcher; accepted dispatch returns the structured result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-m2-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const seen = [];
    const { server, client } = await buildServerClient({
      dir, registryPath,
      dispatcher: async (input) => { seen.push(input); return fakeDispatchResult(); },
    });
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "survey only", readOnly: true, expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined, "accepted");
      assert.equal(seen.length, 1);
      assert.equal(seen[0].readOnly, true, "declaration threaded to the service");
      assert.equal(res.structuredContent.runId, "run_20260816090000000rotest");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RO-M3: MCP dispatch WITHOUT readOnly threads no readOnly key (byte-unchanged ordinary path)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-m3-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const seen = [];
    const { server, client } = await buildServerClient({
      dir, registryPath,
      dispatcher: async (input) => { seen.push(input); return fakeDispatchResult(); },
    });
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "ordinary", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined);
      assert.equal(seen.length, 1);
      assert.equal("readOnly" in seen[0], false, "no readOnly key on the ordinary path");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RO-M4: tools/list schemas are additive — run_dispatch input gains readOnly; run_activity output gains optional readOnlyObservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-m4-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { server, client } = await buildServerClient({ dir, registryPath });
    try {
      const tools = (await client.listTools()).tools;
      const rd = tools.find((t) => t.name === "run_dispatch");
      assert.ok(rd.inputSchema.properties.readOnly, "readOnly input member present");
      assert.equal(rd.inputSchema.properties.readOnly.type, "boolean");
      assert.equal(rd.inputSchema.additionalProperties, false, "input stays strict");
      assert.ok(!rd.inputSchema.required.includes("readOnly"), "readOnly stays optional (absent = old behavior)");
      const ra = tools.find((t) => t.name === "run_activity");
      assert.ok(ra.outputSchema.properties.readOnlyObservation, "readOnlyObservation output member present");
      assert.ok(!ra.outputSchema.required.includes("readOnlyObservation"),
        "readOnlyObservation is optional (undeclared runs keep the field absent)");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 4. CLI `run --read-only`
// =====================================================================

test("RO-C1: run --read-only × --delivery-spec-file is rejected before any side effect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-c1-"));
  try {
    const spec = join(dir, "spec.json");
    writeFileSync(spec, JSON.stringify({
      mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"],
    }), "utf8");
    const { runCommand } = await import("../../src/commands/run.js");
    await assert.rejects(
      () => runCommand(["glm-flash", "--prompt", "x", "--read-only", "--delivery-spec-file", spec, "--isolate"], {}),
      (e) => {
        assert.match(e.message, /read_only_delivery_conflict/);
        assert.match(e.message, /--read-only is mutually exclusive with --delivery-spec-file/);
        return true;
      },
    );
    // Zero side effects: the rejection happens before manager construction /
    // transcript writes (config {} has no runDir writes here).
  } finally {
    cleanupDir(dir);
  }
});

test("RO-C2: run --read-only × --no-isolate is rejected as a contradictory declaration", async () => {
  const { runCommand } = await import("../../src/commands/run.js");
  await assert.rejects(
    () => runCommand(["glm-flash", "--prompt", "x", "--read-only", "--no-isolate"], {}),
    /--no-isolate contradicts a read-only declaration/,
  );
});

test("RO-C2a: --explain short-circuits ahead of the hoisted read-only conflict rejections (验收会审 astra/sol 反例)", async () => {
  // 冲突拒绝上移到注册表解析之前（DC-5/A-3 反劫持）后，explain 语义必须
  // 保持：打印解析结果即返，从不到达这些拒绝。
  const { runCommand } = await import("../../src/commands/run.js");
  const readRegistry = async () => ({
    getAgent(id, overrides = {}) {
      const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
      return { id, backend: "claude-code", cwd: ".", ...defined };
    },
    listAgents() { return []; },
  });
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-c2a-"));
  try {
    const spec = join(dir, "spec.json");
    writeFileSync(spec, JSON.stringify({
      mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"],
    }), "utf8");
    for (const argv of [
      ["glm-flash", "--prompt", "x", "--explain", "--read-only", "--no-isolate"],
      ["glm-flash", "--prompt", "x", "--explain", "--read-only", "--delivery-spec-file", spec, "--isolate"],
    ]) {
      const logs = [];
      const origLog = console.log;
      console.log = (s) => logs.push(String(s));
      try {
        await runCommand(argv, {
          readRegistry,
          // b158a 修复一：注入句柄是自包含注册表（无 rawEntries）→ 显式停用合并。
          loadLanesConfigFn: () => null,
        });
      } finally {
        console.log = origLog;
      }
      assert.match(logs.join("\n"), /"status"/, `${argv.join(" ")} 打印解析 JSON 即返`);
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RO-C3: the usage page and command summary list --read-only", async () => {
  const { RUN_USAGE_TEXT, HELP_TEXT } = await import("../../src/cliHelp.js");
  assert.match(RUN_USAGE_TEXT, /--read-only/, "RUN_USAGE_TEXT lists the flag");
  const runLine = HELP_TEXT.split(/\r?\n/).find((l) => l.startsWith("  run <agentId>"));
  assert.ok(runLine, "HELP_TEXT has the run summary line");
  assert.match(runLine, /\[--read-only\]/, "summary line carries the flag");
  // The honest advisory-not-gate semantics ride the usage page.
  assert.match(RUN_USAGE_TEXT, /never a gate|advisory observation/i);
});

test("RO-C4: foreground `run --read-only` forces isolation and persists the declaration (real git worktree)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-c4-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { runCommand } = await import("../../src/commands/run.js");
    const { backend } = recordingBackend([{ kind: "done", reason: "completed" }]);

    // No --isolate on the argv: the declaration alone must force the worktree.
    const config = {
      registry: registryPath,
      runDir: join(dir, "runs"),
      backendFor: () => backend,
    };
    const origLog = console.log;
    const lines = [];
    console.log = (...a) => { lines.push(a.map(String).join(" ")); };
    try {
      await runCommand(["coder_low", "--prompt", "survey", "--read-only"], config);
    } finally {
      console.log = origLog;
    }
    const runLine = lines.find((l) => l.includes("run_2"));
    assert.ok(runLine, "run summary printed");
    const runIdSeen = runLine.match(/run_\d+[a-z0-9]+/)?.[0];
    assert.ok(runIdSeen, "runId captured");

    const events = await readTranscript(resolveTranscriptPath(join(dir, "runs"), runIdSeen));
    const started = events.find((e) => e.type === "run.started");
    assert.ok(started.worktreePath, "foreground readOnly run started inside a REAL worktree");
    assert.ok(started.worktreePath.includes(".wao-worktrees"), "worktree under the repo's worktree root");
    assert.ok(events.some((e) => e.type === "run.read_only_declared"), "declaration persisted on the CLI foreground path");
  } finally {
    cleanupDir(dir);
  }
});

// =====================================================================
// 5. 只读执行合同注入（start + resume，2026-11-03）
//
// 只读运行此前没有控制面合同——Lead 每份任务书都得手抄同一批只读边界。
// 控制面现在在 start 与 resume 把 composeReadOnlyExecutionContract() 前置于
// 角色合同（与交付合同同一拼法、同一 transport、同一 fail-closed 能力门），
// 合同不进 rolePin.sha256；resume 只认本 run 绑定的 run.read_only_declared，
// 且只读 run 只要 run.started 记了 worktreePath，resume 就在那棵树里执行
//（persistent 复用轮此前会跑回源仓）。
// =====================================================================

/** 手写转录：run.started（带隔离策略与 worktreePath）+ 绑定声明 + session +
 *  prompt + 非终态（td262 同款形状——R13-C 绑定读要求每行带 runId+agentId）。 */
function writeReadOnlyTranscript(dir, runId, agentId, { strategy, worktreePath, declared = true } = {}) {
  const ev = (obj) => JSON.stringify(obj) + "\n";
  const lines = [
    ev({ type: "run.started", runId, agentId, backend: "claude-code", cwd: dir,
      ...(worktreePath ? { worktreePath, worktreeBranch: `wao/${runId}` } : {}),
      ...(strategy ? { worktreeStrategy: strategy } : {}),
      ts: "2026-11-03T00:00:00.000Z", seq: 1 }),
  ];
  if (declared) lines.push(ev({ type: "run.read_only_declared", runId, agentId, ts: "2026-11-03T00:00:00.100Z", seq: 2 }));
  lines.push(
    ev({ type: "session.created", runId, agentId, backend: "claude-code", backendSessionId: "s_old", ts: "2026-11-03T00:00:00.200Z", seq: 3 }),
    ev({ type: "prompt.sent", runId, agentId, prompt: "survey only", ts: "2026-11-03T00:00:00.300Z", seq: 4 }),
    ev({ type: "run.state_change", runId, agentId, from: "pending", to: "submitted", reason: "spawned", ts: "2026-11-03T00:00:00.400Z", seq: 5 }),
  );
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "runs", `${runId}.jsonl`), lines.join(""), "utf8");
}

/** resume 用的重放桩管理器（td262 同款 fake backend：replayByRespawn=true）。 */
function replayManager(dir, registryPath, spawnCapture) {
  const fakeBackend = {
    supportsRoleContract: true, sessionOutlivesProcess: false, replayByRespawn: true,
    async spawn(agent, task) {
      if (spawnCapture) {
        spawnCapture.agents = spawnCapture.agents ?? [];
        spawnCapture.agents.push(agent);
        spawnCapture.tasks = spawnCapture.tasks ?? [];
        spawnCapture.tasks.push(task);
      }
      return {
        backend: "claude-code", backendSessionId: "s_new", messageId: "m1", admittedSeq: 9,
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
        isAlive: () => false,
      };
    },
    defaultBinary() { return "claude"; }, credentialEnvNames: () => [],
  };
  return new RunManager({
    config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
    readRegistry: async () => { const { readRegistry } = await import("../../src/registry.js"); return readRegistry(registryPath); },
    transcriptDir: join(dir, "runs"), backendFor: () => fakeBackend, userEnvReader: async () => ({}),
  });
}

test("RO-RC1: start × readOnly 前置只读合同——带角色时合同在前、角色在后、各恰一次；rolePin 仍取原始角色正文", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc1-"));
  try {
    const rolePath = join(dir, "_ro_role.md");
    writeFileSync(rolePath, "# Surveyor\nRead-only surveyor role body.", "utf8");
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir, systemPrompt: rolePath } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = new RunManager({
      config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
      readRegistry: async () => { const { readRegistry } = await import("../../src/registry.js"); return readRegistry(registryPath); },
      transcriptDir: join(dir, "runs"),
      backendFor: () => backend,
      userEnvReader: async () => ({}),
      createReadOnlyCloneFn: async () => ({ path: FAKE_WORKTREE, branch: "wao/run_ro_rc1", baseCommit: "a".repeat(40), form: "private_clone" }),
    });
    const run = await manager.start("coder_low", { prompt: "survey", readOnly: true });
    assert.equal(spawns.length, 1);
    const rc = spawns[0].task.roleContract;
    assert.ok(rc.startsWith("READ-ONLY EXECUTION CONTRACT"), "只读合同前置在身份头与角色之前");
    assert.equal(rc.indexOf("READ-ONLY EXECUTION CONTRACT"), rc.lastIndexOf("READ-ONLY EXECUTION CONTRACT"), "只读合同恰一次");
    assert.equal(rc.indexOf("Read-only surveyor role body."), rc.lastIndexOf("Read-only surveyor role body."), "角色正文恰一次");
    assert.ok(rc.endsWith("Read-only surveyor role body."), "角色正文在合同之后");
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    const { roleContractSha256 } = await import("../../src/application/roleContract.js");
    assert.equal(started.rolePin.sha256, roleContractSha256("# Surveyor\nRead-only surveyor role body."),
      "rolePin.sha256 只取原始角色正文——合同不进哈希");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC2: start × readOnly 无角色 → task.roleContract 恰为只读合同本身", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc2-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({
      dir, backend,
      createReadOnlyCloneFn: async () => ({ path: FAKE_WORKTREE, branch: "wao/run_ro_rc2", baseCommit: "a".repeat(40), form: "private_clone" }),
    });
    await manager.start("coder_low", { prompt: "survey", readOnly: true });
    const { composeReadOnlyExecutionContract } = await import("../../src/application/roleContract.js");
    assert.equal(spawns[0].task.roleContract, composeReadOnlyExecutionContract(), "无角色 = 只有合同");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC3: 非只读非交付运行不带只读合同（roleContract 缺席，字节兼容）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc3-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({ dir, backend });
    await manager.start("coder_low", { prompt: "ordinary" });
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].task.roleContract, undefined, "普通运行不带任何执行合同");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC4: start × readOnly × 后端不声明 supportsRoleContract → 按交付合同同时机 fail closed（零副作用）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc4-"));
  try {
    makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const bare = { ...recordingBackend([]).backend, supportsRoleContract: undefined };
    const manager = makeManager({ dir, backend: bare });
    await assert.rejects(
      () => manager.start("coder_low", { prompt: "x", readOnly: true }),
      /read-only mode requires role contract injection/,
      "与交付合同同形状的固定错误",
    );
    assert.equal(spawns.length, 0, "零 spawn");
    const runDir = join(dir, "runs");
    if (existsSync(runDir)) {
      const jsonl = execSync("cmd /c dir /b", { cwd: runDir, stdio: "pipe" }).toString().split(/\r?\n/).filter((f) => f.endsWith(".jsonl"));
      assert.deepEqual(jsonl, [], "零转录写入（拒绝先于一切副作用）");
    }
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC5: 只读 run resume 重新前置只读合同恰一次（绑定的 run.read_only_declared 是唯一事实源）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc5-"));
  try {
    makeGitRepo(dir);
    const runId = "run_ro_rc5";
    const wt = join(dir, ".wao-worktrees", runId);
    mkdirSync(wt, { recursive: true });
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    // 真实 start 写出绑定声明 + worktreePath（非终态——不等待完成）。
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = new RunManager({
      config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
      readRegistry: async () => { const { readRegistry } = await import("../../src/registry.js"); return readRegistry(registryPath); },
      transcriptDir: join(dir, "runs"),
      backendFor: () => backend,
      userEnvReader: async () => ({}),
      createReadOnlyCloneFn: async () => ({ path: wt, branch: `wao/${runId}`, baseCommit: "a".repeat(40), form: "private_clone" }),
    });
    const run = await manager.start("coder_low", { prompt: "survey", readOnly: true, runId });
    assert.equal(run.runId, runId, "custom runId pinned for the resume lookup");
    assert.equal(spawns.length, 1);
    const capture = {};
    const resuming = replayManager(dir, registryPath, capture);
    const resumed = await resuming.resume(runId, { runDir: join(dir, "runs"), registry: registryPath });
    assert.ok(resumed, "resume accepted");
    assert.equal(capture.tasks.length, 1, "replay spawned once");
    const rc = capture.tasks[0].roleContract;
    assert.ok(rc.startsWith("READ-ONLY EXECUTION CONTRACT"), "resume 重新前置同一份只读合同");
    assert.equal(rc.indexOf("READ-ONLY EXECUTION CONTRACT"), rc.lastIndexOf("READ-ONLY EXECUTION CONTRACT"), "恰一次");
    assert.equal(resumed.readOnlyDeclared, true, "重建的 Run 透传只读声明");
    assert.equal(capture.agents[0].cwd, wt, "只读轮 resume 的执行 cwd=隔离树");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC6: 非只读 run resume 不注入只读合同", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc6-"));
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const { backend, spawns } = recordingBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeManager({ dir, backend });
    const run = await manager.start("coder_low", { prompt: "ordinary" });
    assert.equal(spawns.length, 1);
    const capture = {};
    const resuming = replayManager(dir, registryPath, capture);
    const resumed = await resuming.resume(run.runId, { runDir: join(dir, "runs"), registry: registryPath });
    assert.ok(resumed, "resume accepted");
    assert.equal(capture.tasks[0].roleContract, undefined, "非只读不带合同");
    assert.equal(resumed.readOnlyDeclared, false, "非只读重建 Run 无声明");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC7: persistent 只读轮（复用轮）resume 在 run.started 记下的 worktreePath 里执行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc7-"));
  try {
    makeGitRepo(dir);
    const runId = "run_ro_rc7";
    const wt = join(dir, ".wao-worktrees", runId);
    mkdirSync(wt, { recursive: true });
    writeReadOnlyTranscript(dir, runId, "rc7", { strategy: "persistent", worktreePath: wt });
    const registryPath = makeRegistry(dir, { rc7: { backend: "claude-code", cwd: dir } });
    const capture = {};
    const manager = replayManager(dir, registryPath, capture);
    const resumed = await manager.resume(runId, { runDir: join(dir, "runs"), registry: registryPath });
    assert.ok(resumed, "resume accepted");
    assert.equal(capture.agents[0].cwd, wt, "replay spawn 的执行 cwd=persistent 只读树（不再跑回源仓）");
    assert.equal(resumed.effectiveCwd, wt, "Run 的执行位置=那棵树");
    assert.equal(resumed.agent.cwd, dir, "Run.agent 仍按源仓解析");
    assert.ok(capture.tasks[0].roleContract.startsWith("READ-ONLY EXECUTION CONTRACT"), "合同同样前置");
    assert.equal(resumed.deferredWorktreeRelease, null, "persistent 树无 deferred 释放在场");
  } finally {
    cleanupDir(dir);
  }
});

test("RO-RC8: persistent 只读轮树缺失 → 拒绝 resume（报错形状照 ephemeral 那条，零转录写入）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ro-rc8-"));
  try {
    makeGitRepo(dir);
    const runId = "run_ro_rc8";
    writeReadOnlyTranscript(dir, runId, "rc8", { strategy: "persistent", worktreePath: join(dir, ".wao-worktrees", runId) });
    const registryPath = makeRegistry(dir, { rc8: { backend: "claude-code", cwd: dir } });
    const manager = replayManager(dir, registryPath, null);
    await assert.rejects(
      manager.resume(runId, { runDir: join(dir, "runs"), registry: registryPath }),
      /resume_refused: read-only worktree missing/,
      "树不在=只读隔离合同不可在源仓兑现",
    );
    const events = readFileSync(join(dir, "runs", `${runId}.jsonl`), "utf8").trim().split("\n");
    assert.equal(events.length, 5, "拒绝零转录写入");
  } finally {
    cleanupDir(dir);
  }
});

