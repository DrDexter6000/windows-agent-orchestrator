// test/run-lifecycle/b265-readOnlyContinuation.test.js
//
// 第 265 批：只读派发也可以续接。
//
// 合同（docs/02-architecture.md §4.10、docs/dispatch.md「只读声明」）：
//   - 只读后台派发在"没有别的 provider 会话路由"时建 run_lineage 谱系根（与带
//     交付的自动续谱根同一套 resolveLineageFirstTurn / session reuse 机制）；
//   - CLI 的一次性 Lead 会话（leadSessionOneShot）优先建可续谱系，不再走
//     lead_workspace 首轮（一次性会话本来就复用不了，换了只赚不亏）；
//   - 谱系根的执行树沿用只读轮既有形态：ephemeral 私有克隆（决定 0102）——
//     终态停止核验后释放；续接时按根转录记下的基点把同一路径的克隆对准/重建
//     （会话 cwd 必须与上一轮逐字相同）；
//   - 续接仍是只读：子运行没有 delivery 块、不改交付、写 run.read_only_declared；
//     只读父运行续接时带 delivery 块 = 具名拒绝（read_only_delivery_conflict）；
//   - 续不了的回执说明"哪类运行、为什么、该怎么做"（CLI 与 MCP 同一份文案来源）。
//
// 这些用例在实现之前是红的（第 265 批先红后绿）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, realpathSync, renameSync, symlinkSync, readFileSync as readFileSyncImpl } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JsonlTranscript, readTranscript, findLatest, findState } from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { dispatchRun as dispatchRunService } from "../../src/application/runDispatch.js";
import {
  continueRun as continueRunService,
  preflightContinue as preflightContinueService,
  projectContinueOutcome,
} from "../../src/application/runContinue.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { buildContinuationRefusedNextStep } from "../../src/application/runNextStep.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { createReadOnlyClone } from "../../src/isolation.js";
import { ensurePrivateClone } from "../../src/application/privateClone.js";
import { backendFor as factoryBackendFor } from "../../src/backends/factory.js";
import {
  canonicalizeWorkspacePath,
  createLineageStore,
  deriveLineageOpaqueUuid,
  deriveLineageReuseKeyHash,
} from "../../src/application/sessionReuse.js";
import { deriveStartedIdentity, laneFingerprint } from "../../src/application/identityProjection.js";

// ===== helpers =====

// 第 266 批：派发/续接服务接**入口合成的注册表句柄**（服务不再读盘）。测试入口=本
// 包装器：把盘上路径用同一个合成器换成句柄，调用形状与断言不变（车道表取本安装表，
// 与改前缺省读法同一份）。
function withRegistryHandle(input, service) {
  if (!input.registryPath || input.registry) return service(input);
  return service({
    ...input,
    registry: registryFromDoc(JSON.parse(readFileSyncImpl(input.registryPath, "utf8")), loadLanesConfig()),
  });
}
const dispatchRun = (input) => withRegistryHandle(input, dispatchRunService);
const continueRun = (input) => withRegistryHandle(input, continueRunService);
const preflightContinue = (input) => withRegistryHandle(input, preflightContinueService);

function makeRepo(prefix = "wao-b265-ro-") {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  const git = (...args) => String(execFileSync("git", args, {
    cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  })).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t.t");
  git("config", "user.name", "T");
  writeFileSync(join(repo, "a.txt"), "one\n", "utf8");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  return { repo, git, head: git("rev-parse", "HEAD") };
}

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

function makeFakeSpawn() {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    const call = { cmd, args, opts, stdinText: null };
    calls.push(call);
    return {
      unref() {},
      stdin: { once() {}, end(text, cb) { call.stdinText = String(text ?? ""); cb?.(); } },
    };
  };
  return { fakeSpawn, calls };
}

const argVal = (calls, flag) => {
  const i = calls[0].args.indexOf(flag);
  return i >= 0 ? calls[0].args[i + 1] : undefined;
};

const cleanup = (...dirs) => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); };

const READ_ONLY_AGENT = { backend: "claude-code", cwd: null };

/**
 * 播种一个"新形态"只读谱系根转录（与 dispatchRun 写出的 durable facts 同形）：
 * background_submitted → pending → run.started(private_clone) → run.session_reuse
 * (run_lineage/first) → run.read_only_declared → session.created → [terminal] →
 * [stop 核实 / 树处置 / cleanup]。
 *
 * 第 265 批续修 1：默认落"停止已核实 + 树已释放 + cleanup_done"——只读续接的
 * 资格要求这三样（stopVerdict/treeDisposition/stopUnconfirmedSkip 供反例覆盖）。
 */
async function seedReadOnlyRoot({
  runDir, runId, agentId, repo, clonePath, branch, baseCommit,
  backend = "claude-code", providerSessionId = "proc_4321",
  terminalState = "completed", withLineage = true, withDeclaration = true,
  withSession = true,
  lineageMode = "run_lineage",
  // 第 265 批续修 2：派发时落盘的"为什么没建谱系"事实（CONTINUABLE_OFF_REASONS）。
  continuableOff = null,
  stopVerdict = "verified",
  treeDisposition = "released",
  stopUnconfirmedSkip = false,
  withCleanup = true,
}) {
  mkdirSync(runDir, { recursive: true });
  const t = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId });
  await t.append("run.background_submitted", {
    background: true, cwd: repo, scorecardConfigured: false, deliveryRequested: false,
    ...(continuableOff !== null ? { continuableOff } : {}),
  });
  const pending = await t.transitionState(null, "pending", "background_spawned");
  assert.equal(pending.accepted, true);
  await t.append("run.started", {
    backend,
    cwd: repo,
    worktreePath: clonePath,
    worktreeBranch: branch,
    worktreeForm: "private_clone",
    worktreeBaseCommit: baseCommit,
    worktreeStrategy: "ephemeral",
  });
  if (withLineage) {
    await t.append("run.session_reuse", { mode: lineageMode, turn: "first", rootRunId: runId });
  }
  if (withDeclaration) await t.appendReadOnlyDeclared();
  if (withSession) await t.append("session.created", { backend, backendSessionId: providerSessionId, serveUrl: null });
  if (terminalState) {
    await t.transitionState("pending", terminalState, "done");
    if (stopVerdict === "verified") {
      await t.append("run.stop_verified", { backend, path: "_runCleanup", outcome: "verified" });
    } else if (stopVerdict === "unverified") {
      await t.append("run.stop_unverified", { backend, path: "_runCleanup", outcome: "alive" });
    }
    if (treeDisposition === "released") await t.append("run.worktree_released", {});
    else if (treeDisposition === "skipped") {
      await t.append("run.worktree_release_skipped", { reason: "tree_in_use" });
    }
    if (stopUnconfirmedSkip) {
      // 释放被"停止未核实"挡住：树的处置没落定（不能算清理完成）。
      await t.append("run.worktree_release_skipped", { reason: "stop_unconfirmed" });
    }
    if (withCleanup) await t.append("run.cleanup_done", {});
  }
  return t;
}

function readOnlyRootFixture(repoFixture, dir, runId) {
  const clonePath = join(repoFixture.repo, ".wao-worktrees", runId);
  return {
    clonePath,
    branch: `wao/${runId}`,
    baseCommit: repoFixture.head,
    runDir: dir,
    runId,
    agentId: "coder_hq",
    repo: repoFixture.repo,
  };
}

// ===== 派发：只读运行建可续谱系根 =====

test("B265-RO-1: 只读后台派发建 run_lineage 谱系根（续接谱系与 session reuse 同一套机制）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-dispatch-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } });
    const result = await dispatchRun({
      agentId: "coder_hq",
      prompt: "survey the repo",
      registryPath,
      runDir: join(dir, "runs"),
      cwd: repo.repo,
      readOnly: true,
      leadSession: "cli-one-shot-session",
      // CLI 是一次性 Lead 会话（与 src/commands/run.js 一致）——只读运行应优先建
      // 可续谱系根，而不是一轮就结束的 lead_workspace 首轮。
      leadSessionOneShot: true,
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.continuable, true, "只读派发也是可续谱系根");
    assert.equal("continuableOff" in result, false, "开成了就不带关闭原因");
    assert.equal(result.providerSessionRouting, "first_turn_requested");

    const argv = calls[0].args;
    assert.ok(argv.includes("--read-only"));
    assert.ok(argv.includes("--isolate"));
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.mode, "run_lineage", "与带交付的自动续谱根同一套路由");
    assert.equal(routing.turn, "first");
    assert.ok(argVal(calls, "--reuse-material-json"), "身份材料随路由冻结交给 runner");

    const events = await readTranscript(resolveTranscriptPath(join(dir, "runs"), result.runId));
    const reuse = findLatest(events, "run.session_reuse");
    assert.equal(reuse.mode, "run_lineage");
    assert.equal(reuse.turn, "first");
    assert.equal(reuse.rootRunId, result.runId, "根就是本 run");
    assert.equal(findState(events), "pending");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-2: 一次性 Lead 会话不抢 lead_workspace；稳定 Lead 会话仍保持原复用路由", async () => {
  const cliRepo = makeRepo();
  const cliDir = mkdtempSync(join(tmpdir(), "wao-b265-ro-cli-"));
  const mcpRepo = makeRepo();
  const mcpDir = mkdtempSync(join(tmpdir(), "wao-b265-ro-mcp-"));
  try {
    for (const dir of [cliDir, mcpDir]) {
      makeRegistry(dir, { researcher: { backend: "claude-code", cwd: dir === cliDir ? cliRepo.repo : mcpRepo.repo, sessionReuse: "lead_workspace" } });
    }
    const cliSpawn = makeFakeSpawn();
    const cli = await dispatchRun({
      agentId: "researcher",
      prompt: "brainstorm",
      registryPath: join(cliDir, "agents.json"),
      runDir: join(cliDir, "runs"),
      cwd: cliRepo.repo,
      readOnly: true,
      leadSession: "one-shot",
      leadSessionOneShot: true,
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: cliSpawn.fakeSpawn,
    });
    assert.equal(cli.continuable, true, "一次性会话的只读运行改走可续谱系");
    assert.equal(JSON.parse(argVal(cliSpawn.calls, "--session-reuse-json")).mode, "run_lineage");

    const mcpSpawn = makeFakeSpawn();
    const mcp = await dispatchRun({
      agentId: "researcher",
      prompt: "brainstorm",
      registryPath: join(mcpDir, "agents.json"),
      runDir: join(mcpDir, "runs"),
      cwd: mcpRepo.repo,
      readOnly: true,
      leadSession: "stable-host-session",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: mcpSpawn.fakeSpawn,
    });
    assert.equal(mcp.continuable, false, "lead_workspace 复用轮不是 run 谱系");
    assert.equal(JSON.parse(argVal(mcpSpawn.calls, "--session-reuse-json")).mode, "lead_workspace",
      "MCP 专家复用的既有语义不变");
  } finally { cleanup(cliDir, mcpDir, cliRepo.repo, mcpRepo.repo); }
});

test("B265-RO-3: 后端不支持会话复用时只读派发照常，回执带闭集 continuableOff", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-off-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } });
    const result = await dispatchRun({
      agentId: "coder_hq",
      prompt: "x",
      registryPath,
      runDir: join(dir, "runs"),
      cwd: repo.repo,
      readOnly: true,
      backendFor: () => ({ supportsSessionReuse: false }),
      spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, true, "派发照常");
    assert.equal(result.continuable, false);
    assert.equal(result.continuableOff, "backend_unsupported", "同一闭集原因，CLI/MCP 都已有枚举");
    assert.equal(calls[0].args.includes("--session-reuse-json"), false);
  } finally { cleanup(dir, repo.repo); }
});

// ===== 谱系根的执行树：ephemeral 私有克隆（决定 0102 形态不变） =====

test("B265-RO-4: 只读谱系根走私有克隆缝（ephemeral、终态停止核验后释放）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-clone-"));
  try {
    const agentId = "kimi";
    const backend = {
      supportsRoleContract: true,
      supportsSessionReuse: true,
      async spawn() {
        return {
          backend: "kimi-web",
          backendSessionId: "session_ro_root",
          events: async function* () {
            yield { kind: "message", parts: [{ type: "text", text: "ok" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const calls = { clone: 0, worktree: 0 };
    const manager = new RunManager({
      config: { registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry: async () => ({ getAgent(id) { return { id, backend: "kimi-web", cwd: repo.repo }; }, listAgents() { return []; } }),
      transcriptDir: dir,
      backendFor: () => backend,
      createReadOnlyCloneFn: async (...a) => { calls.clone += 1; return createReadOnlyClone(...a); },
    });
    const runId = "run_ro_root1";
    const routing = {
      mode: "run_lineage",
      opaqueUuid: deriveLineageOpaqueUuid({
        workspace: repo.repo, agentId, rootRunId: runId,
        laneFingerprint: laneFingerprint({ backend: "kimi-web", modelId: null, providerID: null, providerKey: null }),
        roleSha256: "none",
      }),
      turn: "first",
    };
    const run = await manager.start(agentId, { prompt: "survey", readOnly: true, runId, sessionReuse: routing });
    assert.equal(calls.clone, 1, "只读谱系根用私有克隆缝");
    assert.equal(calls.worktree, 0, "不建链接工作树");
    const started = (await readTranscript(run.transcript.filePath)).find((e) => e.type === "run.started");
    const clonePath = join(repo.repo, ".wao-worktrees", runId);
    assert.equal(started.worktreePath, clonePath);
    assert.equal(started.worktreeBranch, `wao/${runId}`);
    assert.equal(started.worktreeForm, "private_clone");
    assert.equal(started.worktreeStrategy, "ephemeral");
    assert.equal(started.worktreeBaseCommit, repo.head);
    assert.ok(existsSync(clonePath));
    await run.waitForCompletion({});
    assert.ok(!existsSync(clonePath), "停止核验后释放（TD-251 的存量抑制语义不变）");
  } finally { cleanup(dir, repo.repo); }
});

// ===== 续接：同一 provider 会话、仍是只读、克隆按记录对准 =====

test("B265-RO-5: runs continue 只读谱系根 → 续接同一 provider 会话；克隆按记录基点重建；子运行仍只读", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-continue-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_root5");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    // 根克隆已按 TD-251 在终态释放——续接应把它在原路径重建（会话 cwd 不变）。
    assert.equal(existsSync(fx.clonePath), false);

    const result = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });

    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(result.continuation, true);
    assert.equal(result.rootRunId, fx.runId);
    assert.equal(result.readOnlyContinuation, true, "内部事实：本轮没有交付合同");

    const argv = calls[0].args;
    assert.ok(argv.includes("--read-only"), "子运行仍只读");
    assert.ok(!argv.includes("--delivery-json"), "只读续接不带交付");
    assert.equal(argVal(calls, "--snapshot-git-head"), fx.baseCommit,
      "runner 侧按根转录记录的提交复核实际执行树");
    const reuse = JSON.parse(argVal(calls, "--reuse-worktree-json"));
    assert.equal(reuse.path, fx.clonePath, "与根同一棵执行树（cwd 必须逐字相同）");
    assert.equal(reuse.branch, fx.branch);
    assert.equal(canonicalizeWorkspacePath(reuse.sourceRoot), canonicalizeWorkspacePath(repo.repo),
      "克隆源仓根 = 原只读派发建克隆时的同一来源（Git 顶层），不是 run.started.cwd 原样");
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.mode, "run_lineage");
    assert.equal(routing.turn, "resume");
    assert.equal(routing.priorRunId, fx.runId, "从根转录取回会话");
    const expectedUuid = deriveLineageOpaqueUuid({
      workspace: canonicalizeWorkspacePath(repo.repo),
      agentId: fx.agentId,
      rootRunId: fx.runId,
      laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
      roleSha256: "none",
    });
    assert.equal(routing.opaqueUuid, expectedUuid, "同一个 provider 会话（同一 opaque uuid）");

    // 克隆在原路径按记录的基点重建，分支仍是根的分支。
    assert.ok(existsSync(fx.clonePath), "续接前把释放掉的克隆按记录基点重建");
    assert.equal(repo.git("-C", fx.clonePath, "rev-parse", "HEAD"), fx.baseCommit);
    assert.equal(repo.git("-C", fx.clonePath, "symbolic-ref", "--short", "HEAD"), fx.branch);

    const childEvents = await readTranscript(resolveTranscriptPath(dir, result.runId));
    const submitted = findLatest(childEvents, "run.background_submitted");
    assert.equal(submitted.continuation, true);
    assert.equal(submitted.parentRunId, fx.runId);
    assert.equal(submitted.deliveryRequested, false, "只读续接不请求交付");
    const childReuse = findLatest(childEvents, "run.session_reuse");
    assert.equal(childReuse.mode, "run_lineage");
    assert.equal(childReuse.turn, "resume");
    assert.equal(childReuse.rootRunId, fx.runId);
    assert.equal(findState(childEvents), "pending");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-6: 只读父运行 + 显式 delivery → read_only_delivery_conflict；回执文案给出路（CLI/MCP 同源）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-rdc-"));
  const fx = readOnlyRootFixture(repo, dir, "run_ro_root6");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "read_only_delivery_conflict", "闭集新增成员（与派发面同名冲突）");
    assert.equal(raw.parentRunKind, "read_only");
    // 两面同一份投影 + 同一份下一步文案来源。
    assert.equal(projectContinueOutcome(raw, {}).rejectionReason, "read_only_delivery_conflict");
    const cliText = buildContinuationRefusedNextStep({
      surface: "cli", runId: fx.runId, rejectionReason: raw.rejectionReason, parentRunKind: raw.parentRunKind,
    });
    const mcpText = buildContinuationRefusedNextStep({
      surface: "mcp", rejectionReason: raw.rejectionReason, parentRunKind: raw.parentRunKind,
    });
    for (const text of [cliText, mcpText]) {
      assert.equal(typeof text, "string");
      assert.match(text, /read-only/);
      assert.match(text, /delivery/);
      assert.match(text, /omit/i);
      assert.ok(text.length <= 480);
    }
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-7: 旧式只读运行（没有可续谱系）→ not_continuable，回执说清哪类运行/为什么/该怎么做", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-legacy-"));
  const fx = readOnlyRootFixture(repo, dir, "run_ro_legacy7");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      withLineage: false,
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "not_continuable");
    assert.equal(raw.parentRunKind, "read_only");
    const text = buildContinuationRefusedNextStep({
      surface: "cli", runId: fx.runId, rejectionReason: raw.rejectionReason, parentRunKind: raw.parentRunKind,
    });
    assert.match(text, /read-only run/i, "说清这是哪类运行");
    assert.match(text, /no provider session|without a continuable lineage/i, "说清为什么不能续");
    assert.match(text, /wao run .*--read-only/, "给出该怎么做的 CLI 写法");
    assert.match(text, /dispatch a new run/i, "也给出 MCP/通用写法");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-8: 普通续接遇清理未收尾 → 立即 busy（不等）；事实落下后重试受理", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-busy-"));
  const { fakeSpawn } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_busy8");
  try {
    const t = await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      treeDisposition: "none", withCleanup: false,
    });
    const input = {
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      // 故意给较长等待窗：普通续接不应使用它（第 265 批续修 2：有界等待只服务
      // "先停再续"），必须立即 busy。
      readOnlyCleanupWaitMs: 15000,
      readOnlyCleanupPollMs: 20,
    };
    const startedAt = Date.now();
    const busy = await continueRun(input);
    assert.equal(busy.accepted, false);
    assert.equal(busy.rejectionReason, "busy", "上一轮的树处置还没落定，不能抢同一棵树");
    assert.ok(Date.now() - startedAt < 2000, "普通续接不等清理（不消耗 15s 等待窗）");
    const busyText = buildContinuationRefusedNextStep({
      surface: "mcp", rejectionReason: busy.rejectionReason, parentRunKind: busy.parentRunKind,
    });
    assert.match(busyText, /settle|finish|cleanup/i, "busy 文案说明等它落定再试");

    await t.append("run.worktree_released", {});
    await t.append("run.cleanup_done", {});
    const retry = await continueRun(input);
    assert.equal(retry.accepted, true, JSON.stringify(retry));
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-9: 记录的执行树不可证明（路径被换成普通目录）→ worktree_drift", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-drift-"));
  const fx = readOnlyRootFixture(repo, dir, "run_ro_drift9");
  try {
    mkdirSync(fx.clonePath, { recursive: true });
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "worktree_drift");
    assert.ok(existsSync(fx.clonePath), "已存在的来路不明目录不删（只清本次建的克隆）");
  } finally { cleanup(dir, repo.repo); }
});

// ===== 第 265 批续修 1：停止核验 / 最终前任 / 克隆证明 / 先停再续 =====

test("B265-RO-10: 非 aborted 父轮的停止未核实不再拒绝续接（第 300 批）；树处置已落定即受理", async () => {
  // 第 300 批：停止核验只对 aborted 父轮要求——failed/completed/timed_out 是运行
  // 自己结束，不再因"停止未核验"拒绝。树的处置门照旧（这里已 released/cleanup）。
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-stop-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_stop10");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      terminalState: "failed",
      stopVerdict: "unverified",
      treeDisposition: "released",
      withCleanup: true,
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      readOnlyCleanupWaitMs: 100,
      readOnlyCleanupPollMs: 10,
    });
    assert.equal(raw.accepted, true, JSON.stringify(raw));
    assert.equal(calls.length, 1, "会话已建立、树处置已落定 → 受理并起 runner");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-10b: aborted 父轮停止未核实仍拒绝（停止门只对 aborted 保留）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-stop-aborted-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_stop10b");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      terminalState: "aborted",
      stopVerdict: "unverified",
      treeDisposition: "released",
      withCleanup: true,
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      readOnlyCleanupWaitMs: 100,
      readOnlyCleanupPollMs: 10,
    });
    assert.equal(raw.accepted, false, "aborted 的停止未核实不能受理");
    assert.equal(raw.rejectionReason, "parent_stop_unverified");
    assert.equal(calls.length, 0, "没有起 runner");
    const text = buildContinuationRefusedNextStep({
      surface: "mcp", rejectionReason: raw.rejectionReason, parentRunKind: raw.parentRunKind,
    });
    assert.match(text, /stop is not verified|stop verified/i);
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-11: 拿根 runId 续接仍检查谱系槽最终前任的树处置；停止核验只对 aborted", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-prior-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_root11");
  const childId = "run_ro_child11";
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    // 槽的最终前任是后续轮 C（终态 failed、停止未核实、树处置还没写）。
    const child = new JsonlTranscript(join(dir, `${childId}.jsonl`), { runId: childId, agentId: fx.agentId });
    await child.append("run.background_submitted", { background: true, cwd: repo.repo, continuation: true, parentRunId: fx.runId, rootRunId: fx.runId });
    await child.transitionState(null, "pending", "background_spawned");
    await child.append("run.started", { backend: "claude-code", cwd: repo.repo, worktreePath: fx.clonePath, worktreeBranch: fx.branch, worktreeStrategy: "persistent" });
    await child.append("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: fx.runId });
    await child.appendReadOnlyDeclared();
    await child.append("session.created", { backend: "claude-code", backendSessionId: "native-child11", serveUrl: null });
    await child.transitionState("pending", "failed", "done");
    await child.append("run.stop_unverified", { backend: "claude-code", path: "_runCleanup", outcome: "alive" });
    const keyHash = deriveLineageReuseKeyHash({
      workspace: canonicalizeWorkspacePath(repo.repo),
      agentId: fx.agentId,
      rootRunId: fx.runId,
      laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
      roleSha256: "none",
    });
    const store = createLineageStore(dir);
    await store.writeEntry(keyHash, { runId: childId, updatedAt: Date.now() });

    const input = {
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      readOnlyCleanupWaitMs: 100,
      readOnlyCleanupPollMs: 10,
    };
    const blocked = await continueRun(input);
    assert.equal(blocked.accepted, false, "最终前任的树处置没落定不能被根 runId 绕过");
    assert.equal(blocked.rejectionReason, "busy", "failed 最终前任：停止未核实不再拒绝，树处置未落定仍 busy");
    assert.equal(calls.length, 0);

    // 停止核实到达：非 aborted 本不要求它，树处置仍未落定 → 继续 busy。
    await child.append("run.stop_verified", { backend: "claude-code", path: "_runCleanup", outcome: "verified" });
    const pendingCleanup = await continueRun(input);
    assert.equal(pendingCleanup.accepted, false);
    assert.equal(pendingCleanup.rejectionReason, "busy", "最终前任还在收尾 → busy");
    assert.equal(calls.length, 0);

    // 正对照：最终前任的树处置落下后，同一根 runId 可以续。
    await child.append("run.worktree_released", {});
    await child.append("run.cleanup_done", {});
    const accepted = await continueRun(input);
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-12: 先停再续——预检通过；停止后按有界线等树处置落定再受理", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-stopthencontinue-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_stoprun12");
  try {
    // 父运行还在跑（run_correct 停之前的那次预检）。
    const t = await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      terminalState: null,
    });
    const input = {
      parentRunId: fx.runId,
      prompt: "stop then continue",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      readOnlyCleanupWaitMs: 5000,
      readOnlyCleanupPollMs: 20,
      // run_correct 停止之后调 continueRun 时显式要求等清理（其他续接不等）。
      awaitParentCleanup: true,
    };
    const pre = await preflightContinue({ ...input, treatParentTerminal: true });
    assert.equal(pre.ok, true, "停之前的预检通过（停止未核验在停止之后才判定）");

    // 停止服务落终态 + 停止核实；runner 的树处置/cleanup 稍后才写。
    // （先停再续的识别 = Lead 停止请求赢了终态：stop_requested → aborted(stop_requested)。）
    await t.append("run.stop_requested", { statedReason: "lead stop then continue" });
    await t.transitionState("pending", "aborted", "stop_requested");
    await t.append("run.stop_verified", { backend: "claude-code", path: "stop", outcome: "verified" });
    const appending = (async () => {
      await new Promise((r) => setTimeout(r, 80));
      await t.append("run.worktree_released", {});
      await t.append("run.cleanup_done", {});
    })();
    const result = await continueRun(input);
    await appending;
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.ok(calls[0].args.includes("--read-only"));
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-12b: 手动停止后的普通续接——清理未收尾立即 busy，不做有界等待", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-manualstop-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_manual12b");
  try {
    const t = await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      terminalState: null,
    });
    await t.append("run.stop_requested", { statedReason: "lead manual stop" });
    await t.transitionState("pending", "aborted", "stop_requested");
    await t.append("run.stop_verified", { backend: "claude-code", path: "stop", outcome: "verified" });
    let polls = 0;
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "plain continue",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      readOnlyCleanupWaitMs: 5000,
      readOnlyCleanupPollMs: 20,
      readOnlyCleanupSleepFn: async () => { polls += 1; },
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "busy");
    assert.equal(polls, 0, "普通续接不进有界等待");
    assert.equal(calls.length, 0);
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-13: 保留克隆 HEAD 被推进 → 续接拒绝 worktree_drift（prove 带 expectedHead）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-head-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_head13");
  try {
    const clone = await createReadOnlyClone(repo.repo, fx.runId);
    execFileSync("git", ["-C", clone.path, "-c", "user.email=t@t", "-c", "user.name=T", "commit", "--allow-empty", "-qm", "advance"], { stdio: "pipe" });
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false, "HEAD 推进后不再是记录的克隆，不能续");
    assert.equal(raw.rejectionReason, "worktree_drift");
    assert.equal(calls.length, 0);
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-14: RunManager 层真正走只读续接子运行（采用记录的树 + resume 会话 + 克隆源仓）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-rm-continue-"));
  try {
    const rootRunId = "run_ro_rmroot14";
    const childRunId = "run_ro_rmchild14";
    const clone = await createReadOnlyClone(repo.repo, rootRunId);
    const sourceRoot = realpathSync(repo.repo);
    // 前任根转录（RunManager 的 resume 关联读器从 runDir 取回 provider session id）。
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${rootRunId}.jsonl`), [
      { type: "run.background_submitted", runId: rootRunId, agentId: "kimi", cwd: repo.repo, seq: 1 },
      { type: "run.started", runId: rootRunId, agentId: "kimi", backend: "kimi-web", cwd: repo.repo, worktreePath: clone.path, worktreeBranch: clone.branch, worktreeForm: "private_clone", worktreeBaseCommit: clone.baseCommit, seq: 2 },
      { type: "session.created", runId: rootRunId, agentId: "kimi", backend: "kimi-web", backendSessionId: "native-root14", seq: 3 },
      { type: "run.state_change", runId: rootRunId, agentId: "kimi", from: "running", to: "completed", reason: "done", seq: 4 },
    ].map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");

    const spawns = [];
    const backend = {
      supportsRoleContract: true,
      supportsSessionReuse: true,
      async spawn(agent, task) {
        spawns.push({ agent, task });
        return {
          backend: "kimi-web",
          backendSessionId: "native-child14",
          messageId: "m1",
          admittedSeq: 1,
          events: async function* () {
            yield { kind: "message", parts: [{ type: "text", text: "ok" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const manager = new RunManager({
      config: { registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry: async () => ({ getAgent(id) { return { id, backend: "kimi-web", cwd: repo.repo }; }, listAgents() { return []; } }),
      transcriptDir: dir,
      backendFor: () => backend,
    });
    const routing = {
      mode: "run_lineage",
      opaqueUuid: deriveLineageOpaqueUuid({
        workspace: canonicalizeWorkspacePath(repo.repo),
        agentId: "kimi",
        rootRunId,
        laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "kimi-web" })),
        roleSha256: "none",
      }),
      turn: "resume",
      priorRunId: rootRunId,
    };
    const run = await manager.start("kimi", {
      prompt: "follow up",
      readOnly: true,
      runId: childRunId,
      sessionReuse: routing,
      reuseWorktree: { path: clone.path, branch: clone.branch, sourceRoot },
      snapshotGitHead: clone.baseCommit,
    });
    assert.equal(spawns.length, 1, "真正走到 backend spawn（不是假 spawn 抄 argv）");
    assert.equal(spawns[0].agent.cwd, clone.path, "worker 在记录的克隆里跑");
    assert.equal(spawns[0].task.sessionReuse.mode, "run_lineage");
    assert.equal(spawns[0].task.sessionReuse.turn, "resume");
    assert.equal(spawns[0].task.sessionReuse.priorRunId, rootRunId);
    assert.equal(spawns[0].task.cloneSourceRoot, sourceRoot, "克隆源仓交给 backend（TD-441 中性字段）");
    const events = await readTranscript(run.transcript.filePath);
    const started = events.find((e) => e.type === "run.started");
    assert.equal(started.worktreePath, clone.path);
    assert.equal(events.some((e) => e.type === "run.read_only_declared"), true);
    await run.waitForCompletion({});
    assert.ok(existsSync(clone.path), "续接子运行终态后不删采用的克隆（谱系可继续续接）");

    // runner 侧复核：HEAD 被推进后 RunManager.start 在 spawn 前拒绝。
    execFileSync("git", ["-C", clone.path, "-c", "user.email=t@t", "-c", "user.name=T", "commit", "--allow-empty", "-qm", "advance"], { stdio: "pipe" });
    const spawnsBefore = spawns.length;
    await assert.rejects(
      () => manager.start("kimi", {
        prompt: "again",
        readOnly: true,
        runId: "run_ro_rmchild14b",
        sessionReuse: routing,
        reuseWorktree: { path: clone.path, branch: clone.branch, sourceRoot },
        snapshotGitHead: clone.baseCommit,
      }),
      /read_only_lineage_clone_identity_mismatch/,
    );
    assert.equal(spawns.length, spawnsBefore, "复核不过 → 零 spawn");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-15: 因后端能力没建谱系 → not_continuable 说具体原因（provider-session reuse）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-unsupported-"));
  const fx = readOnlyRootFixture(repo, dir, "run_ro_unsup15");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      withLineage: false, continuableOff: "backend_unsupported",
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      // 当前注册表里的后端"支持"复用：原因只能来自派发时落盘的事实，不按当下推断。
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "not_continuable");
    assert.equal(raw.notContinuableReason, "backend_unsupported");
    const text = buildContinuationRefusedNextStep({
      surface: "cli", runId: fx.runId, rejectionReason: raw.rejectionReason,
      parentRunKind: raw.parentRunKind, notContinuableReason: raw.notContinuableReason,
    });
    assert.match(text, /does not declare provider-session reuse/i, "说具体原因，不给通用说法");
    assert.match(text, /--read-only --background --prompt-file/, "重派命令带 --background（否则前台永不可续）");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-16: 只读 lead_workspace 复用轮 → 出路是同一 Lead 会话再派（不是新派一单）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-lwroute-"));
  const fx = readOnlyRootFixture(repo, dir, "run_ro_lw16");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      withLineage: true,
      lineageMode: "lead_workspace",
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "not_continuable");
    assert.equal(raw.lineageReuseRoute, "lead_workspace");
    const mcpText = buildContinuationRefusedNextStep({
      surface: "mcp", rejectionReason: raw.rejectionReason,
      parentRunKind: raw.parentRunKind, lineageReuseRoute: raw.lineageReuseRoute,
    });
    assert.match(mcpText, /same Lead session/i);
    assert.match(mcpText, /reconnects the same conversation/i);
    assert.ok(!/^Dispatch a new run/.test(mcpText), "不把'新派一单'当主要出路");
  } finally { cleanup(dir, repo.repo); }
});

// ===== 第 265 批续修 2：runner 复核复用 provePrivateClone / 清理绑定本次创建 / 派发原因持久化 =====

function seedPriorRootTranscript({ dir, runId, agentId, repo, clonePath, branch, baseCommit }) {
  writeFileSync(join(dir, `${runId}.jsonl`), [
    { type: "run.background_submitted", runId, agentId, cwd: repo, seq: 1 },
    {
      type: "run.started", runId, agentId, backend: "kimi-web", cwd: repo,
      worktreePath: clonePath, worktreeBranch: branch,
      worktreeForm: "private_clone", worktreeBaseCommit: baseCommit, seq: 2,
    },
    { type: "session.created", runId, agentId, backend: "kimi-web", backendSessionId: `native-${runId}`, seq: 3 },
    { type: "run.state_change", runId, agentId, from: "running", to: "completed", reason: "done", seq: 4 },
  ].map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
}

function makeContinuationManager({ dir, repo, spawns }) {
  const backend = {
    supportsRoleContract: true,
    supportsSessionReuse: true,
    async spawn(agent, task) {
      spawns.push({ agent, task });
      return {
        backend: "kimi-web",
        backendSessionId: "native-child",
        messageId: "m1",
        admittedSeq: 1,
        events: async function* () {
          yield { kind: "message", parts: [{ type: "text", text: "ok" }] };
          yield { kind: "done", reason: "completed" };
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return new RunManager({
    config: { registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000, timeout: 5000, retries: 0, defaultIsolation: "none" },
    readRegistry: async () => ({
      getAgent(id) { return { id, backend: "kimi-web", cwd: repo }; },
      listAgents() { return []; },
    }),
    transcriptDir: dir,
    backendFor: () => backend,
  });
}

function lineageRouting({ repo, rootRunId, agentId = "kimi" }) {
  return {
    mode: "run_lineage",
    opaqueUuid: deriveLineageOpaqueUuid({
      workspace: canonicalizeWorkspacePath(repo),
      agentId,
      rootRunId,
      laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "kimi-web" })),
      roleSha256: "none",
    }),
    turn: "resume",
    priorRunId: rootRunId,
  };
}

test("B265-RO-17: runner 接手前克隆父目录被换成目录联接 → provePrivateClone 挡住（零 spawn）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-junction-"));
  const holder = join(dir, "trees-holder");
  const rootRunId = "run_ro_jroot17";
  const junctionPath = join(repo.repo, ".wao-worktrees");
  try {
    const clone = await createReadOnlyClone(repo.repo, rootRunId);
    seedPriorRootTranscript({ dir, runId: rootRunId, agentId: "kimi", repo: repo.repo, clonePath: clone.path, branch: clone.branch, baseCommit: clone.baseCommit });
    // sol 复现：runner 接手前把克隆父目录换成目录联接（git 读法全部照常可读）。
    renameSync(junctionPath, holder);
    symlinkSync(holder, junctionPath, "junction");
    assert.ok(existsSync(clone.path), "前提：经联接点仍能读到记录的克隆路径");

    const spawns = [];
    const manager = makeContinuationManager({ dir, repo: repo.repo, spawns });
    const routing = lineageRouting({ repo: repo.repo, rootRunId });
    await assert.rejects(
      () => manager.start("kimi", {
        prompt: "follow up",
        readOnly: true,
        runId: "run_ro_jchild17",
        sessionReuse: routing,
        reuseWorktree: { path: clone.path, branch: clone.branch, sourceRoot: realpathSync(repo.repo) },
        snapshotGitHead: clone.baseCommit,
      }),
      /read_only_lineage_clone_identity_mismatch/,
    );
    assert.equal(spawns.length, 0, "父目录是目录联接 → 证明 not_owned/link，零 spawn");
  } finally {
    try { rmSync(junctionPath, { recursive: true, force: true }); } catch { /* junction 清不掉时随仓库清理 */ }
    cleanup(holder, dir, repo.repo);
  }
});

test("B265-RO-18: 重建失败只清本次创建的克隆；已存在目录原样保留（created 事实）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-created-"));
  const fx = readOnlyRootFixture(repo, dir, "run_ro_created18");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    // 注入"建成功但随后证明不过"的创建缝：建完把分支换掉 → prove branch 失败。
    let createCalls = 0;
    const createFn = async (sourceRoot, cloneName, opts) => {
      createCalls += 1;
      const created = await createReadOnlyClone(sourceRoot, cloneName, opts);
      execFileSync("git", ["-C", created.path, "-c", "user.email=t@t", "-c", "user.name=T", "checkout", "-q", "-b", "not-the-lineage-branch"], { stdio: "pipe" });
      return created;
    };
    const { fakeSpawn } = makeFakeSpawn();
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      privateCloneCreateFn: createFn,
    });
    assert.equal(createCalls, 1, "路径不在 → 走创建分支");
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "worktree_drift");
    assert.equal(existsSync(fx.clonePath), false, "创建成功但证明不过 → 清掉本次建的克隆");

    // 已存在但不是克隆的目录：ensurePrivateClone 必须报 created:false，调用方不删它。
    const foreignDir = join(repo.repo, ".wao-worktrees", "run_ro_foreign18");
    mkdirSync(foreignDir, { recursive: true });
    const ensured = await ensurePrivateClone({
      ancestorDirs: [realpathSync(repo.repo)],
      cloneRoot: join(repo.repo, ".wao-worktrees"),
      cloneName: "run_ro_foreign18",
      branch: "wao/run_ro_foreign18",
      sourceRoot: repo.repo,
      targetSha: fx.baseCommit,
    });
    assert.equal(ensured.ok, false);
    assert.equal(ensured.created, false, "既有目录不是本次创建");
    assert.ok(existsSync(foreignDir), "既有目录原样保留");
  } finally { cleanup(dir, repo.repo); }
});

test("B265-RO-19: 派发时把没建谱系的原因写进 background_submitted；续接读它说具体原因", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-ro-off-reason-"));
  const { fakeSpawn } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_offreason19");
  try {
    // A. 真实派发：claude 空令牌 → 会话复用建立不了，原因随首条事实落盘。
    const dispatchSpawn = makeFakeSpawn();
    const dispatched = await dispatchRun({
      agentId: "coder_hq",
      prompt: "survey only",
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      runDir: join(dir, "runs"),
      cwd: repo.repo,
      readOnly: true,
      skipCredentialCheck: true,
      backendFor: factoryBackendFor,
      resolvedCredentials: { CLAUDE_CODE_OAUTH_TOKEN: "" },
      spawnFn: dispatchSpawn.fakeSpawn,
    });
    assert.equal(dispatched.accepted, true);
    assert.equal(dispatched.continuable, false);
    assert.equal(dispatched.continuableOff, "session_reuse_unavailable");
    const dispatchedEvents = await readTranscript(resolveTranscriptPath(join(dir, "runs"), dispatched.runId));
    const submitted = dispatchedEvents.find((e) => e.type === "run.background_submitted");
    assert.equal(submitted.continuableOff, "session_reuse_unavailable",
      "同一个闭集原因随 run.background_submitted 落盘（不新造事件）");

    // B. 续接拒绝读派发事实（不看当前注册表推断：backendFor 声明可复用）。
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      withLineage: false,
      continuableOff: "session_reuse_unavailable",
    });
    const raw = await continueRun({
      parentRunId: fx.runId,
      prompt: "follow up",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(raw.accepted, false);
    assert.equal(raw.rejectionReason, "not_continuable");
    assert.equal(raw.notContinuableReason, "session_reuse_unavailable", "读派发当时的事实");
    const text = buildContinuationRefusedNextStep({
      surface: "cli", runId: fx.runId, rejectionReason: raw.rejectionReason,
      parentRunKind: raw.parentRunKind, notContinuableReason: raw.notContinuableReason,
    });
    assert.match(text, /token\/credential was unavailable/i, "说具体原因（令牌不可用）");
    assert.match(text, /--read-only --background --prompt-file/, "重派命令带 --background");
  } finally { cleanup(dir, repo.repo); }
});

// ===== 第 328 批续修：只读谱系 spawn 失败的收尾事实与前任回溯 =====

function backdateTranscriptFile(filePath, iso) {
  const lines = readFileSyncImpl(filePath, "utf8").split("\n").filter((line) => line.trim().length > 0);
  writeFileSync(filePath, `${lines.map((line) => JSON.stringify({ ...JSON.parse(line), ts: iso })).join("\n")}\n`, "utf8");
}

// 生产形状：spawn 阶段失败（提前退出，无法证明 worker 已停）不写 run.cleanup_done。
async function seedReadOnlySpawnFailedChild({
  runDir, repo, fx, childId,
}) {
  const child = new JsonlTranscript(join(runDir, `${childId}.jsonl`), { runId: childId, agentId: fx.agentId });
  await child.append("run.background_submitted", {
    background: true, cwd: repo, continuation: true,
    parentRunId: fx.runId, rootRunId: fx.runId, deliveryRequested: false,
  });
  await child.transitionState(null, "pending", "background_spawned");
  await child.append("run.session_reuse", {
    mode: "run_lineage", turn: "resume", rootRunId: fx.runId, priorRunId: fx.runId,
  });
  await child.append("run.started", {
    backend: "claude-code",
    cwd: repo,
    worktreePath: fx.clonePath,
    worktreeBranch: fx.branch,
    worktreeForm: "private_clone",
    worktreeBaseCommit: fx.baseCommit,
    worktreeStrategy: "ephemeral",
  });
  await child.appendReadOnlyDeclared();
  await child.append("prompt.sent", { prompt: "continue read-only" });
  await child.append("run.error", { phase: "spawn", error: "zcode session/resume timed out after 60000ms" });
  await child.transitionState("pending", "failed", "spawn_error");
  return child;
}

async function seedLineageSlotForTest(dir, repo, rootRunId, agentId, ownerRunId) {
  const keyHash = deriveLineageReuseKeyHash({
    workspace: canonicalizeWorkspacePath(repo),
    agentId,
    rootRunId,
    laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
    roleSha256: "none",
  });
  const store = createLineageStore(dir);
  await store.writeEntry(keyHash, { runId: ownerRunId, updatedAt: Date.now() });
}

test("b328-RO-1: read-only spawn-failed child is busy until the quiet window, then resumes root", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-b328-ro1-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_b328_root1");
  const C1 = "run_ro_b328_child1";
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    await seedReadOnlySpawnFailedChild({ runDir: dir, repo: repo.repo, fx, childId: C1 });
    const childEvents = await readTranscript(join(dir, `${C1}.jsonl`));
    assert.equal(findLatest(childEvents, "run.cleanup_done"), undefined,
      "spawn-failed child has no cleanup_done");
    await seedLineageSlotForTest(dir, repo.repo, fx.runId, fx.agentId, C1);
    const baseInput = {
      parentRunId: C1,
      prompt: "follow up after read-only spawn failure",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const blocked = await continueRun(baseInput);
    assert.equal(blocked.accepted, false, JSON.stringify(blocked));
    assert.equal(blocked.rejectionReason, "busy", "read-only tree check waits for the quiet window");
    assert.equal(calls.length, 0);

    const result = await continueRun({
      ...baseInput,
      // The existing read-only cleanup clock injection: quiet window elapsed.
      readOnlyCleanupNowFn: () => Date.now() + 10 * 60 * 1000,
    });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(result.readOnlyContinuation, true);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.priorRunId, fx.runId, "resumes the root's provider session after the quiet window");
  } finally { cleanup(dir, repo.repo); }
});

test("b328-RO-2: read-only slot owner fresh → busy before walking back; quiet window settles it", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-b328-ro2-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_b328_root2");
  const C1 = "run_ro_b328_child2";
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
    });
    await seedReadOnlySpawnFailedChild({ runDir: dir, repo: repo.repo, fx, childId: C1 });
    await seedLineageSlotForTest(dir, repo.repo, fx.runId, fx.agentId, C1);
    const input = {
      parentRunId: fx.runId,
      prompt: "follow up from root while slot owner is fresh",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      readOnlyCleanupWaitMs: 100,
      readOnlyCleanupPollMs: 10,
    };
    const blocked = await continueRun(input);
    assert.equal(blocked.accepted, false, JSON.stringify(blocked));
    assert.equal(blocked.rejectionReason, "busy", "requested prior's cleanup/tree disposition gate runs before walking");
    assert.equal(calls.length, 0);
    backdateTranscriptFile(join(dir, `${C1}.jsonl`), new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const accepted = await continueRun(input);
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.priorRunId, fx.runId);
  } finally { cleanup(dir, repo.repo); }
});

test("b328-RO-3: normal read-only run without tree disposition stays busy even after the quiet window", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b265-b328-ro3-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const fx = readOnlyRootFixture(repo, dir, "run_ro_b328_root3");
  try {
    await seedReadOnlyRoot({
      runDir: dir, runId: fx.runId, agentId: fx.agentId, repo: repo.repo,
      clonePath: fx.clonePath, branch: fx.branch, baseCommit: fx.baseCommit,
      treeDisposition: "none", withCleanup: false,
    });
    backdateTranscriptFile(join(dir, `${fx.runId}.jsonl`), new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const blocked = await continueRun({
      parentRunId: fx.runId,
      prompt: "continue normally-ended read-only run without tree disposition",
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo.repo } }),
      authorizedWorkspaceRoot: repo.repo,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(blocked.accepted, false, JSON.stringify(blocked));
    assert.equal(blocked.rejectionReason, "busy", "non-spawn-failed runs still require explicit tree disposition");
    assert.equal(calls.length, 0);
  } finally { cleanup(dir, repo.repo); }
});
