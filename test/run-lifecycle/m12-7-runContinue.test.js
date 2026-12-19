// test/m12-7-runContinue.test.js
//
// M12-7: Lead-authorized correction continuation application service.
//
// continueRun spawns a NEW child run/transcript that resumes the parent's
// provider-native conversation IN THE PARENT'S RETAINED WORKTREE — no fresh
// worktree, no fresh session, no scope inference. Eligibility is decided
// read-only with closed-set refusals BEFORE any mutation (no lineage claim,
// no worktree transition, no transcript, no fork).
//
// These tests pin the eligibility refusals, the happy-path committed + uncommitted
// transitions, the spawn argv (reuse-worktree + lineage-resume + child delivery),
// the returned dispatch identity (parentRunId + continuation:true + rootRunId),
// and the durability of the parent delivery commit across the transition.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readdirSync, readFileSync, fstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { readTranscript, findState, findLatest, JsonlTranscript } from "../../src/transcript.js";
import { prepareContinuationWorktree } from "../../src/delivery.js";
import { continueRun as continueRunService, continuableLineageFact } from "../../src/application/runContinue.js";
import { getRunDelivery, getRunDeliveryReadiness } from "../../src/application/runDelivery.js";
import { determineRunSettlement } from "../../src/application/runSettlement.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { createLineageSupersession } from "../../src/application/lineageSupersession.js";
import { deriveLineageOpaqueUuid, deriveLineageReuseKeyHash } from "../../src/application/sessionReuse.js";
import { deriveStartedIdentity, laneFingerprint } from "../../src/application/identityProjection.js";
import { proveWorkspaceRoot } from "../../src/application/workspaceBinding.js";

// ----- git + registry + spawn helpers -----

// 第 266 批：续接服务接**注册表句柄**（入口合成一次往下传；服务不再读盘）。测试
// 入口=本包装器：把"盘上路径"用同一个合成器（registryFromDoc）换成句柄，调用形状与
// 断言不变。车道表取本安装表——与改前"缺省读本安装 config/lanes.json"同一份（子
// runner 的 --lanes-merge 哈希因此逐字不变）。
const continueRun = (input) => {
  if (!input.registryPath || input.registry) return continueRunService(input);
  let attempt;
  try {
    attempt = {
      registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()),
      error: null,
    };
  } catch (error) {
    // 读取失败与改前一样是**服务里那个位置**的失败：原样带着（服务在同一个读取点
    // 重放）；更早的闭集拒绝（malformed_input 等）照旧先出现。
    attempt = { registry: null, error };
  }
  return continueRunService({
    ...input,
    registry: attempt.registry,
    ...(attempt.error ? { registryError: attempt.error } : {}),
  });
};

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-m127-rc-"));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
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
      // 提示词经 stdin 交给 runner：记下写入的内容。
      stdin: { once() {}, end(text, cb) { call.stdinText = String(text ?? ""); cb?.(); } },
    };
  };
  return { fakeSpawn, calls };
}

function argVal(calls, flag) {
  const a = calls[0].args;
  const i = a.indexOf(flag);
  return i >= 0 ? a[i + 1] : undefined;
}

// Seed a parent run transcript. cwd must be a real git repo (workspace ownership
// proof). worktreePath/baseCommit/deliveryCommit describe the retained delivery
// worktree (committed when deliveryCommit is set).
async function seedParent({
  runDir, runId, agentId, cwd, backend = "claude-code",
  worktreePath, worktreeBranch, baseCommit, allowedPaths = ["src", "keep.txt"],
  deliveryCommit = null, rootRunId, terminalState = "completed",
  withLineage = true, withDeliveryContext = true, withProviderSession = true,
  // TD188（2026-09-27）：session.created 的 backendSessionId 可注入（默认保持既有
  // "provider-session-1"，存量测试字节不变）；boundProviderSessionId 非空时追加一条
  // run.provider_session_bound 绑定事实（delivery 复用 run 的运行期 native id 记录）。
  providerSessionId = "provider-session-1",
  boundProviderSessionId = null,
  decision = null,
  // 决定 0112 顺序测试用：run.started 可携带 0045 §1.3 的角色钉（{systemPrompt,
  // sha256}），供 continueRun 的 role_contract_drift 门核对。
  rolePin = null,
  // 第 254 批：谱系路由事实的模式——run_lineage（缺省）或会审席位的 consult_lineage。
  lineageMode = "run_lineage",
  // 第 254 批续修 1：无复用事件的会审席位靠本席自己的 run.started 事实判定——
  // 会审扇出写死的任务类型、以及要排除的继承来源（retry / 续修）。
  taskType = null,
  retryOf = null,
  continuation = false,
  // 第 300 批续修 2：终态后是否已落收尾完成事实（run.cleanup_done / cleanup_error）。
  // false = 刚写完终态、清理还没跑完（真实运行终态后 0–9 秒才写 cleanup_done）。
  cleanupDone = true,
  stopFact = true,
  stopVerified = true,
  terminalReason = "done",
  workerQuestionKind = null,
}) {
  mkdirSync(runDir, { recursive: true });
  const t = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId });
  await t.append("run.background_submitted", {
    background: true, cwd, deliveryRequested: true,
    ...(continuation ? { continuation: true, parentRunId: "run_parent_before" } : {}),
  });
  await t.transitionState(null, "pending", "background_spawned");
  await t.append("run.started", {
    backend,
    cwd,
    ...(taskType ? { taskType } : {}),
    ...(retryOf ? { retryOf } : {}),
    ...(worktreePath ? { worktreePath, worktreeBranch } : {}),
    ...(rolePin ? { rolePin } : {}),
    ...(withDeliveryContext ? {
      delivery: {
        mode: "git_commit_v1",
        baseCommit,
        allowedPaths,
        verificationCommands: ["node --test"],
      },
    } : {}),
  });
  if (withLineage) {
    await t.append("run.session_reuse", {
      mode: lineageMode,
      turn: "first",
      // 会审席位谱系不带 rootRunId（谱系键在 consultLineage 的槽里）。
      ...(lineageMode === "run_lineage" ? { rootRunId: rootRunId ?? runId } : {}),
    });
  }
  if (withProviderSession) {
    await t.append("session.created", { backend, backendSessionId: providerSessionId, serveUrl: null });
  }
  if (boundProviderSessionId) {
    await t.append("run.provider_session_bound", {
      backend,
      backendSessionId: providerSessionId,
      providerSessionId: boundProviderSessionId,
    });
  }
  if (deliveryCommit) {
    await t.append("run.delivery_created", {
      deliveryCommit,
      delivery: {
        schemaVersion: 1, kind: "git_commit", runId,
        baseCommit, deliveryCommit, branch: worktreeBranch, worktreePath, allowedPaths,
        changedFiles: ["keep.txt"], verification: { commands: ["node --test"] },
        acceptance: { status: "pending", reviewerType: "lead_agent" },
        integration: { status: "pending", targetCommit: null },
      },
    });
  }
  if (terminalState) {
    await t.transitionState("pending", terminalState, terminalReason);
    if (workerQuestionKind) {
      await t.append("run.worker_question", { kind: workerQuestionKind });
    }
    if (stopFact) {
      await t.append(stopVerified ? "run.stop_verified" : "run.stop_unverified", {
        outcome: stopVerified ? "verified" : "alive",
      });
    }
    if (cleanupDone) await t.append("run.cleanup_done", {});
  }
  if (decision) {
    await t.append(`run.delivery_${decision}`, {
      delivery: {
        schemaVersion: 1, kind: "git_commit", runId,
        baseCommit, deliveryCommit, branch: worktreeBranch, worktreePath, allowedPaths,
      },
    });
  }
}

// Build a committed parent: repo + worktree wao/<runId> at base + a delivery commit.
function buildCommittedParent(repo, runId) {
  const wt = join(repo, ".wao-worktrees", runId);
  git(`worktree add -b wao/${runId} "${wt}"`, repo);
  const base = git("rev-parse HEAD", repo);
  writeFileSync(join(wt, "keep.txt"), "keep-changed\n", "utf8");
  git("add -A", wt);
  // Use the WAO delivery identity so the commit is a legitimate delivery commit.
  git('-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "wao-delivery: ' + runId + '"', wt);
  const deliveryCommit = git("rev-parse HEAD", wt);
  return { wt, base, deliveryCommit, branch: `wao/${runId}` };
}

// M12-22: build a committed parent whose retained worktree carries an arbitrary
// set of changed files (relative to base). The cumulative-scope eligibility
// check derives the inherited changed paths from these real worktree facts.
function buildCommittedParentWithChanges(repo, runId, files) {
  const wt = join(repo, ".wao-worktrees", runId);
  git(`worktree add -b wao/${runId} "${wt}"`, repo);
  const base = git("rev-parse HEAD", repo);
  for (const f of files) {
    const parent = dirname(f);
    if (parent && parent !== ".") mkdirSync(join(wt, parent), { recursive: true });
    writeFileSync(join(wt, f), `changed ${f}\n`, "utf8");
  }
  git("add -A", wt);
  git('-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "wao-delivery: ' + runId + '"', wt);
  const deliveryCommit = git("rev-parse HEAD", wt);
  return { wt, base, deliveryCommit, branch: `wao/${runId}` };
}

// ----- eligibility refusals (read-only, before any mutation) -----

test("M12-7-RC-01: malformed parentRunId / prompt / delivery refused as malformed_input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-mal-"));
  try {
    const r1 = await continueRun({ parentRunId: "bad/id", prompt: "x", delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] }, runDir: dir, registryPath: dir, authorizedWorkspaceRoot: dir, leadSession: "s" });
    assert.equal(r1.accepted, false);
    assert.equal(r1.rejectionReason, "malformed_input");
    assert.equal(r1.continuation, true);

    const r2 = await continueRun({ parentRunId: "run_parent_ok", prompt: "", delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] }, runDir: dir, registryPath: dir, authorizedWorkspaceRoot: dir, leadSession: "s" });
    assert.equal(r2.rejectionReason, "malformed_input");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M12-7-RC-02: invalid child delivery shape refused as invalid_delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-ivd-"));
  try {
    const r = await continueRun({
      parentRunId: "run_parent_ok", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"] }, // no verification
      runDir: dir, registryPath: dir, authorizedWorkspaceRoot: dir, leadSession: "s",
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "invalid_delivery");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M12-7-RC-03: missing parent transcript refused as parent_not_found", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-pnf-"));
  try {
    const r = await continueRun({
      parentRunId: "run_parent_ghost", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: dir, authorizedWorkspaceRoot: dir, leadSession: "s",
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "parent_not_found");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("M12-7-RC-04: non-terminal parent refused as parent_not_terminal", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-pnt-"));
  try {
    await seedParent({ runDir: dir, runId: "run_parent_nt", agentId: "coder_hq", cwd: repo, baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main", terminalState: null });
    const r = await continueRun({
      parentRunId: "run_parent_nt", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "parent_not_terminal");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-05: parent without lineage event refused as not_continuable (legacy)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-leg-"));
  try {
    await seedParent({ runDir: dir, runId: "run_parent_legacy", agentId: "coder_hq", cwd: repo, baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main", withLineage: false });
    const r = await continueRun({
      parentRunId: "run_parent_legacy", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "not_continuable");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// 第 254 批：会审席位父运行（consult_lineage 谱系）。它属于某场会审、不是 run
// 谱系，所以续派仍按 not_continuable 拒绝（不扩闭集），但服务层把"这是会审席位"
// 这个内部事实交给适配层渲染一句下一步（重开这一席走 consult 的 follows）。
test("b254: consult-seat parent refused as not_continuable with the consult-seat exit fact (no new rejection reason)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b254-rc-seat-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_seat", agentId: "coder_hq", cwd: repo,
      baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main",
      lineageMode: "consult_lineage",
    });
    const r = await continueRun({
      parentRunId: "run_parent_seat", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "not_continuable", "拒绝原因仍在原闭集里");
    assert.equal(r.consultSeat, true, "服务层给出会审席位事实（不进 wire 投影）");
    // 负对照：普通谱系没有这个标记（它是 run 谱系，走到后面的资格门）。
    await seedParent({
      runDir: dir, runId: "run_parent_lineage", agentId: "coder_hq", cwd: repo,
      baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main",
      withProviderSession: false,
    });
    const r2 = await continueRun({
      parentRunId: "run_parent_lineage", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r2.accepted, false);
    assert.notEqual(r2.consultSeat, true, "普通谱系不带会审席位标记");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// 第 254 批续修 1：后端不支持会话复用（或没开令牌模式）的席位转录里没有
// consult_lineage，但会审扇出在本席 run.started 写死了任务类型（plan_review /
// delivery_review）——这是本席自己的转录事实，覆盖无复用席位；继承了任务类型的
// 普通 retry / 续修要排除（它们不是这一场会审的席位）。
test("b254 续修 1: 无复用事件的会审席位按本席 run.started 任务类型判定；继承任务类型的 retry/续修排除", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-b254-rc-seat2-"));
  const baseCommit = git("rev-parse HEAD", repo);
  const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
  const ask = (runId) => continueRun({
    parentRunId: runId, prompt: "fix it",
    delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
    runDir: dir, registryPath, authorizedWorkspaceRoot: repo, leadSession: "s",
    backendFor: () => ({ supportsSessionReuse: true }),
  });
  try {
    const seeds = [
      { runId: "run_seat_plan", taskType: "plan_review", seat: true, why: "方案会审席（无复用事件）" },
      { runId: "run_seat_delivery", taskType: "delivery_review", seat: true, why: "交付会审席（无复用事件）" },
      { runId: "run_seat_retry", taskType: "plan_review", retryOf: "run_seat_plan_original", seat: false, why: "继承了会审任务类型的普通 retry" },
      { runId: "run_seat_continuation", taskType: "delivery_review", continuation: true, seat: false, why: "继承了会审任务类型的续修子运行" },
      { runId: "run_plain_code", taskType: "code", seat: false, why: "普通 code 运行" },
      { runId: "run_untyped", seat: false, why: "没有任务类型的旧运行" },
    ];
    for (const seed of seeds) {
      await seedParent({
        runDir: dir, runId: seed.runId, agentId: "coder_hq", cwd: repo,
        baseCommit, worktreePath: repo, worktreeBranch: "main",
        withLineage: false, taskType: seed.taskType, retryOf: seed.retryOf, continuation: seed.continuation,
      });
      const r = await ask(seed.runId);
      assert.equal(r.accepted, false, `${seed.runId}: 一律拒绝续派`);
      assert.equal(r.rejectionReason, "not_continuable", `${seed.runId}: 拒绝原因不扩闭集`);
      assert.equal(r.consultSeat === true, seed.seat, `${seed.runId}: ${seed.why}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-06: wrong workspace refused as workspace_mismatch", async () => {
  const repo = makeRepo();
  const other = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-wm-"));
  try {
    await seedParent({ runDir: dir, runId: "run_parent_wm", agentId: "coder_hq", cwd: repo, baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main" });
    const r = await continueRun({
      parentRunId: "run_parent_wm", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: other, leadSession: "s", // different workspace
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "workspace_mismatch");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true }); }
});

test("M12-7-RC-06b: 同一仓库的另一棵工作树不算别的项目；父根用 proveWorkspaceRoot 规范化（第 300 批续修 1）", async () => {
  // 仓库与链接工作树都放在系统临时目录（Git 公共目录直接认得出同一仓，不再靠项目身份）。
  const repo = makeRepo();
  const sideParent = mkdtempSync(join(tmpdir(), "wao-m127-side-"));
  const side = join(sideParent, "wt");
  git(`worktree add "${side}" -b side`, repo);
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-wt-"));
  const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
  const provenRepo = proveWorkspaceRoot(repo).root;
  const provenSide = proveWorkspaceRoot(side).root;
  const expectedUuid = (rootRunId, workspace) => deriveLineageOpaqueUuid({
    workspace,
    agentId: "coder_hq",
    rootRunId,
    laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
    roleSha256: "none",
  });
  const call = (parentRunId, authorizedWorkspaceRoot, spawnFn) => continueRun({
    parentRunId, prompt: "fix it",
    delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
    runDir: dir, registryPath, authorizedWorkspaceRoot, leadSession: "s",
    spawnFn, skipCredentialCheck: true,
    backendFor: () => ({ supportsSessionReuse: true }),
  });
  const routingOf = (calls) => JSON.parse(argVal(calls, "--session-reuse-json"));
  try {
    // 父运行从链接工作树派出，续接时给主检出：目录不一致、Git 公共目录相同 → 放行，
    // 后续用父运行记录的根（链接工作树，规范化之后），不是调用方给的主检出。
    const parentA = buildCommittedParent(repo, "run_parent_wt_a");
    await seedParent({
      runDir: dir, runId: "run_parent_wt_a", agentId: "coder_hq", cwd: side,
      worktreePath: parentA.wt, worktreeBranch: parentA.branch, baseCommit: parentA.base, deliveryCommit: parentA.deliveryCommit,
    });
    const spawnA = makeFakeSpawn();
    const a = await call("run_parent_wt_a", repo, spawnA.fakeSpawn);
    assert.equal(a.accepted, true, JSON.stringify(a));
    assert.equal(argVal(spawnA.calls, "--cwd"), provenSide, "子运行用 proveWorkspaceRoot 规范化后的父根");
    assert.equal(routingOf(spawnA.calls).opaqueUuid, expectedUuid("run_parent_wt_a", provenSide),
      "谱系键用规范化后的工作区，不是转录里的原始写法");
    assert.equal(JSON.parse(argVal(spawnA.calls, "--reuse-worktree-json")).path, parentA.wt,
      "执行树仍是父运行保留的工作树");

    // 反过来：父运行从主检出派出，续接时给链接工作树 → 同样放行，仍用父运行的根。
    const parentB = buildCommittedParent(repo, "run_parent_wt_b");
    await seedParent({
      runDir: dir, runId: "run_parent_wt_b", agentId: "coder_hq", cwd: repo,
      worktreePath: parentB.wt, worktreeBranch: parentB.branch, baseCommit: parentB.base, deliveryCommit: parentB.deliveryCommit,
    });
    const spawnB = makeFakeSpawn();
    const b = await call("run_parent_wt_b", side, spawnB.fakeSpawn);
    assert.equal(b.accepted, true, JSON.stringify(b));
    assert.equal(argVal(spawnB.calls, "--cwd"), provenRepo, "子运行用父运行记录的根（主检出）");
    assert.equal(routingOf(spawnB.calls).opaqueUuid, expectedUuid("run_parent_wt_b", provenRepo));

    // 同一目录的另一种大小写/分隔符写法：父根先经 proveWorkspaceRoot 规范化，谱系键相同。
    const altSpelling = process.platform === "win32"
      ? repo.toUpperCase().replace(/\//g, "\\")
      : repo.replace(/\\/g, "/");
    const parentC = buildCommittedParent(repo, "run_parent_wt_c");
    await seedParent({
      runDir: dir, runId: "run_parent_wt_c", agentId: "coder_hq", cwd: altSpelling,
      worktreePath: parentC.wt, worktreeBranch: parentC.branch, baseCommit: parentC.base, deliveryCommit: parentC.deliveryCommit,
    });
    const spawnC = makeFakeSpawn();
    const c = await call("run_parent_wt_c", repo, spawnC.fakeSpawn);
    assert.equal(c.accepted, true, JSON.stringify(c));
    assert.equal(argVal(spawnC.calls, "--cwd"), provenRepo, "原始写法被规范化成同一个根");
    assert.equal(routingOf(spawnC.calls).opaqueUuid, expectedUuid("run_parent_wt_c", provenRepo),
      "同一目录两种大小写/分隔符写法 → 同一谱系键");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(sideParent, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});


/** 把一份转录里每条事件的 ts 改成同一个时刻（模拟"很久以前结束"的父轮）。 */
function backdateTranscript(filePath, iso) {
  const lines = readFileSync(filePath, "utf8").split("\n").filter((line) => line.trim().length > 0);
  writeFileSync(filePath, `${lines.map((line) => JSON.stringify({ ...JSON.parse(line), ts: iso })).join("\n")}\n`, "utf8");
}

test("M12-7-RC-06c: 父轮刚结束、cleanup_done 还没落 → busy；收尾完成后续原会话（第 300 批续修 2）", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_cleanup");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-cleanup-"));
  try {
    const runId = "run_parent_cleanup";
    await seedParent({
      runDir: dir, runId, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
      cleanupDone: false, stopFact: false,
    });
    const input = {
      parentRunId: runId, prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const spawn = makeFakeSpawn();
    const before = await continueRun({ ...input, spawnFn: spawn.fakeSpawn });
    assert.equal(before.accepted, false);
    assert.equal(before.rejectionReason, "busy", "终态刚写、cleanup_done 还没落：原会话保留，等一会儿再来");
    assert.equal(spawn.calls.length, 0, "没有起 runner");

    // cleanup_done（整会话清理做完）落下 → 接回原会话。
    await new JsonlTranscript(join(dir, `${runId}.jsonl`), { runId, agentId: "coder_hq" })
      .append("run.cleanup_done", {});
    const after = await continueRun({ ...input, spawnFn: spawn.fakeSpawn });
    assert.equal(after.accepted, true, JSON.stringify(after));
    const routing = JSON.parse(argVal(spawn.calls, "--session-reuse-json"));
    assert.equal(routing.turn, "resume");
    assert.equal(routing.priorRunId, runId);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-06d: 父轮很久以前结束、没有 cleanup_done（runner 中途死了/旧记录）→ 续接（第 300 批续修 2）", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_quiet");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-quiet-"));
  try {
    const runId = "run_parent_quiet";
    await seedParent({
      runDir: dir, runId, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
      cleanupDone: false, stopFact: false,
    });
    backdateTranscript(join(dir, `${runId}.jsonl`), new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const spawn = makeFakeSpawn();
    const r = await continueRun({
      parentRunId: runId, prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: spawn.fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, true, JSON.stringify(r));
    assert.equal(JSON.parse(argVal(spawn.calls, "--session-reuse-json")).turn, "resume");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});


test("M12-7-RC-06e: 从祖先 A 续接、锁内实际前任 B 还没 cleanup_done → busy；B 收尾完成 → 放行（第 300 批续修 2）", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_prior_a");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-prior-"));
  const A = "run_parent_prior_a";
  const B = "run_parent_prior_b";
  try {
    await seedParent({
      runDir: dir, runId: A, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    // B 是槽里实际选中的后一轮：已终态，但 cleanup_done 还没落。
    const bt = new JsonlTranscript(join(dir, `${B}.jsonl`), { runId: B, agentId: "coder_hq" });
    await bt.append("run.background_submitted", { background: true, cwd: repo, continuation: true, parentRunId: A, rootRunId: A, deliveryRequested: true });
    await bt.transitionState(null, "pending", "background_spawned");
    await bt.append("run.started", { backend: "claude-code", cwd: repo });
    await bt.append("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: A });
    await bt.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-b" });
    await bt.transitionState("pending", "completed", "done");
    const key = deriveLineageReuseKeyHash({
      workspace: repo, agentId: "coder_hq", rootRunId: A,
      laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
      roleSha256: "none",
    });
    mkdirSync(join(dir, ".lineage-reuse"), { recursive: true });
    writeFileSync(join(dir, ".lineage-reuse", `${key}.json`), JSON.stringify({ runId: B, updatedAt: 2000 }), "utf8");

    const input = {
      parentRunId: A, prompt: "fix it",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const spawn = makeFakeSpawn();
    const blocked = await continueRun({ ...input, spawnFn: spawn.fakeSpawn });
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.rejectionReason, "busy", "实际前任 B 还在收尾：不能从祖先 A 绕过去");
    assert.equal(spawn.calls.length, 0);

    await bt.append("run.cleanup_done", {});
    const accepted = await continueRun({ ...input, spawnFn: spawn.fakeSpawn });
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    assert.equal(JSON.parse(argVal(spawn.calls, "--session-reuse-json")).priorRunId, B,
      "会话从锁内实际前任 B 恢复");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});


test("M12-7-RC-07: backend without session reuse refused as unsupported_backend", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_unsup");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-uns-"));
  try {
    await seedParent({ runDir: dir, runId: "run_parent_unsup", agentId: "coder_hq", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit });
    const r = await continueRun({
      parentRunId: "run_parent_unsup", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: false }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "unsupported_backend");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-08: missing retained worktree refused as missing_worktree", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-mw-"));
  try {
    // Persist a worktreePath that does not exist on disk.
    await seedParent({ runDir: dir, runId: "run_parent_mw", agentId: "coder_hq", cwd: repo, worktreePath: join(repo, ".wao-worktrees", "never_existed"), worktreeBranch: "wao/run_parent_mw", baseCommit: git("rev-parse HEAD", repo), deliveryCommit: null });
    const r = await continueRun({
      parentRunId: "run_parent_mw", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "missing_worktree");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ----- happy path: committed parent -----

test("M12-7-RC-09: committed parent → child resumes in retained worktree; parent commit intact; argv carries reuse+resume+delivery", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_happy");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-hap-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({ runDir: dir, runId: "run_parent_happy", agentId: "coder_hq", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit });

    const result = await continueRun({
      parentRunId: "run_parent_happy", prompt: "correct the bug",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });

    // Dispatch identity + continuation lineage.
    assert.equal(result.accepted, true);
    assert.equal(result.parentRunId, "run_parent_happy");
    assert.equal(result.continuation, true);
    assert.equal(result.rootRunId, "run_parent_happy");
    assert.equal(result.agentId, "coder_hq");
    assert.ok(result.runId && result.runId !== "run_parent_happy", "child runId generated");
    assert.equal(result.state, "pending");

    // Spawned exactly once, detached; the prompt goes over stdin, not argv.
    // TD-341（第 89 批 A）：stderr 是打开的 .runner-<childRunId>.stderr fd，派发
    // 侧在 spawn 之后已关闭自己的句柄。
    assert.equal(calls.length, 1, "spawned once");
    assert.equal(calls[0].opts.detached, true);
    assert.equal(calls[0].opts.stdio[0], "pipe");
    assert.equal(calls[0].opts.stdio[1], "ignore");
    assert.equal(typeof calls[0].opts.stdio[2], "number", "stderr 是打开的 fd（.runner-<childRunId>.stderr）");
    assert.ok(existsSync(join(dir, `.runner-${result.runId}.stderr`)), "stderr 证据文件已在 runDir 创建");
    let fdClosed = false;
    try { fstatSync(calls[0].opts.stdio[2]); } catch { fdClosed = true; }
    assert.ok(fdClosed, "父进程在 spawn 之后关闭了自己的 fd");
    assert.ok(calls[0].args.includes("--prompt-stdin"));
    assert.ok(!calls[0].args.includes("correct the bug"), "prompt not on the runner's command line");
    assert.equal(calls[0].stdinText, "correct the bug");

    // argv: reuses the worktree, resumes the lineage session, ships the child delivery.
    const reuse = JSON.parse(argVal(calls, "--reuse-worktree-json"));
    assert.equal(reuse.branch, `wao/${result.runId}`);
    assert.equal(reuse.path, parent.wt);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.mode, "run_lineage");
    assert.equal(routing.turn, "resume");
    assert.ok(calls[0].args.includes("--isolate"));
    const djson = JSON.parse(argVal(calls, "--delivery-json"));
    assert.equal(djson.mode, "git_commit_v1");
    // frozen-git-head must NOT be present (reuseWorktree is mutually exclusive).
    assert.ok(!calls[0].args.includes("--frozen-git-head"), "no frozen-git-head on continuation");

    // Worktree transitioned to the CHILD branch at base; parent delivery tree is
    // unstaged working changes; the parent commit object is still reviewable.
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), `wao/${result.runId}`);
    assert.equal(git("rev-parse HEAD", parent.wt), parent.base);
    const status = git("status --porcelain=v1 --untracked-files=all", parent.wt);
    assert.match(status, /keep\.txt/);
    assert.equal(git(`cat-file -e ${parent.deliveryCommit}`, parent.wt), "", "parent commit object intact");

    // Child transcript durable facts: continuation-marked background_submitted +
    // run.session_reuse (run_lineage resume) + pending.
    const childEvents = await readTranscript(resolveTranscriptPath(dir, result.runId));
    const submitted = findLatest(childEvents, "run.background_submitted");
    assert.equal(submitted.continuation, true);
    assert.equal(submitted.parentRunId, "run_parent_happy");
    const reuseEvt = findLatest(childEvents, "run.session_reuse");
    assert.equal(reuseEvt.mode, "run_lineage");
    assert.equal(reuseEvt.turn, "resume");
    assert.equal(findState(childEvents), "pending");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("TD-341-A（runContinue）: stderr 打开失败 → stdio[2] 退回 \"ignore\"，续接照常接受", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_sefb");
  const dir = mkdtempSync(join(tmpdir(), "wao-td341a-rcfb-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({ runDir: dir, runId: "run_parent_sefb", agentId: "coder_hq", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit });
    const result = await continueRun({
      parentRunId: "run_parent_sefb", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
      openRunnerStderrFn: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
    });
    assert.equal(result.accepted, true, "打开失败不阻止续接派发");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.stdio[2], "ignore", "退回 ignore");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("第 331a 批：worker_question 父运行 → 续修事实行说等待答复（不说失败）；继承合同覆盖已留改动；显式替换必须覆盖累计范围", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-331a-rc-wq-"));
  const parentRunId = "run_parent_wq";
  const wt = join(repo, ".wao-worktrees", parentRunId);
  try {
    git(`worktree add -b wao/${parentRunId} "${wt}"`, repo);
    const base = git("rev-parse HEAD", repo);
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, "keep.txt"), "worker-left-change\n", "utf8");
    writeFileSync(join(wt, "src", "new.js"), "newWorkerFile();\n", "utf8");
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
    await seedParent({
      runDir: dir, runId: parentRunId, agentId: "coder_hq", cwd: repo,
      worktreePath: wt, worktreeBranch: `wao/${parentRunId}`, baseCommit: base,
      allowedPaths: ["src", "keep.txt"], deliveryCommit: null,
      terminalState: "failed", terminalReason: "worker_question", workerQuestionKind: "lead_decision_required",
    });
    // 提问父运行还没打包：point-in-time / waitMs=0 / 收口都立即给出 worker_question。
    const point = await getRunDelivery({ runId: parentRunId, runDir: dir, authorizedWorkspaceRoot: repo });
    assert.equal(point.deliveryAvailable, false);
    assert.equal(point.deliveryFailure, null);
    assert.deepEqual(point.workerQuestion, { kind: "lead_decision_required" });
    assert.equal(point.candidateInventory ?? null, null, "提问不暴露恢复候选");
    const readiness = await getRunDeliveryReadiness({
      runId: parentRunId, runDir: dir, waitMs: 1000, authorizedWorkspaceRoot: repo,
    });
    assert.equal(readiness.readiness, "worker_question");
    assert.equal(readiness.waitReturnedEarly, true);
    assert.deepEqual(readiness.workerQuestion, { kind: "lead_decision_required" });
    const parentEvents = await readTranscript(resolveTranscriptPath(dir, parentRunId));
    assert.equal(determineRunSettlement(parentEvents, parentRunId).reason, "worker_question");

    // 显式替换合同缺 keep.txt（worker 已改的路径）→ 累计范围门拒绝（既有 continuation_scope_incomplete）
    const refusedSpawn = makeFakeSpawn();
    const refused = await continueRun({
      parentRunId, prompt: "Lead answer",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath, authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: refusedSpawn.fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(refused.accepted, false);
    assert.equal(refused.rejectionReason, "continuation_scope_incomplete");
    assert.equal(refusedSpawn.calls.length, 0, "拒绝发生在任何变更前");

    // 省略 delivery → 继承父合同（覆盖 src + keep.txt），正文说"等待 Lead 决定…带来答复"
    const { fakeSpawn, calls } = makeFakeSpawn();
    const accepted = await continueRun({
      parentRunId, prompt: "Lead answer: use option A",
      runDir: dir, registryPath, authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    assert.equal(calls.length, 1);
    const childId = accepted.runId;
    assert.match(calls[0].stdinText, /上一轮停下等待 Lead 决定，本轮带来 Lead 的答复；本轮沿用上一轮保留的工作树。/);
    assert.ok(!calls[0].stdinText.includes("上一轮以失败结束"), "不得说上一轮失败");
    assert.ok(calls[0].stdinText.endsWith("\n\nLead answer: use option A"));
    const djson = JSON.parse(argVal(calls, "--delivery-json"));
    assert.deepEqual(djson.allowedPaths, ["keep.txt", "src"], "继承合同覆盖 worker 已留改动");
    const childEvents = await readTranscript(resolveTranscriptPath(dir, childId));
    assert.equal(childEvents[0].type, "run.background_submitted");
    assert.equal(childEvents[0].continuation, true);
    assert.equal(childEvents[0].parentRunId, parentRunId);
    assert.ok(existsSync(join(wt, "src", "new.js")), "worker 留下的改动保留");
    assert.equal(readFileSync(join(wt, "keep.txt"), "utf8"), "worker-left-change\n");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("第 331a 批：显式替换合同覆盖 worker 已留改动 → 续修受理", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-331a-rc-wq2-"));
  const parentRunId = "run_parent_wq2";
  const wt = join(repo, ".wao-worktrees", parentRunId);
  try {
    git(`worktree add -b wao/${parentRunId} "${wt}"`, repo);
    const base = git("rev-parse HEAD", repo);
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, "keep.txt"), "worker-left\n", "utf8");
    writeFileSync(join(wt, "src", "new.js"), "workerNew();\n", "utf8");
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
    await seedParent({
      runDir: dir, runId: parentRunId, agentId: "coder_hq", cwd: repo,
      worktreePath: wt, worktreeBranch: `wao/${parentRunId}`, baseCommit: base,
      allowedPaths: ["src", "keep.txt"], deliveryCommit: null,
      terminalState: "failed", terminalReason: "worker_question", workerQuestionKind: "scope_expansion_required",
    });
    const { fakeSpawn, calls } = makeFakeSpawn();
    const accepted = await continueRun({
      parentRunId, prompt: "Lead grants explicit replacement",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath, authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    assert.equal(calls.length, 1);
    assert.match(calls[0].stdinText, /上一轮停下等待 Lead 决定，本轮带来 Lead 的答复/);
    assert.ok(!calls[0].stdinText.includes("以失败结束"));
    assert.deepEqual(JSON.parse(argVal(calls, "--delivery-json")).allowedPaths, ["keep.txt", "src"]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-10: busy lineage slot refused as busy (concurrent continuation), no worktree mutation", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_busy");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-busy-"));
  try {
    await seedParent({ runDir: dir, runId: "run_parent_busy", agentId: "coder_hq", cwd: repo, worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit });
    // Pre-seed the lineage store with a non-terminal owner (an in-flight child).
    // 决定 0114：谱系身份只取根运行钉住的事实（run.started 的 backend/model +
    // rolePin）——这里按 seedParent 写入的 run.started 派生同一组材料。
    const { resolveLineageFirstTurn, deriveLineageReuseKeyHash } = await import("../../src/application/sessionReuse.js");
    const { deriveStartedIdentity, laneFingerprint } = await import("../../src/application/identityProjection.js");
    const lineageMaterial = {
      laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
      roleSha256: "none",
    };
    await resolveLineageFirstTurn({ runDir: dir, runId: "run_parent_busy", workspace: repo, agentId: "coder_hq", rootRunId: "run_parent_busy", ...lineageMaterial, now: 1000 });
    // A non-terminal child occupying the slot.
    const ct = new JsonlTranscript(join(dir, "run_child_inflight.jsonl"), { runId: "run_child_inflight", agentId: "coder_hq" });
    await ct.append("run.started", { backend: "claude-code" });
    await ct.transitionState(null, "pending", "created");
    await ct.append("run.session_reuse", { mode: "run_lineage", turn: "resume", rootRunId: "run_parent_busy" });
    // Overwrite the lineage entry to point at the in-flight child (non-terminal owner).
    const { default: fsp } = await import("node:fs/promises");
    const { join: j } = await import("node:path");
    // Recompute the lineage key the same way the module does, then write the entry.
    const key = deriveLineageReuseKeyHash({ workspace: repo, agentId: "coder_hq", rootRunId: "run_parent_busy", ...lineageMaterial });
    await fsp.mkdir(j(dir, ".lineage-reuse"), { recursive: true });
    await fsp.writeFile(j(dir, ".lineage-reuse", `${key}.json`), JSON.stringify({ runId: "run_child_inflight", updatedAt: 2000 }));

    const r = await continueRun({
      parentRunId: "run_parent_busy", prompt: "correct the bug",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "busy");
    assert.equal(r.activeRunId, "run_child_inflight");
    // Parent worktree untouched (still on the parent branch at the delivery commit).
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), "wao/run_parent_busy");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-11（242a/TD-422）: accepted parent can continue once — child baseline is the accepted delivery commit, parent decision untouched and never superseded", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_accepted");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-accepted-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_accepted", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, decision: "accepted",
    });
    const r = await continueRun({
      parentRunId: "run_parent_accepted", prompt: "small follow-up fix",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, true, "已收下的交付可以再续一轮");
    assert.equal(r.parentRunId, "run_parent_accepted");
    assert.equal(calls.length, 1, "子运行照常派发一次");

    // 子轮基线 = 已收下的那个交付提交（不是谱系基线），工作树干净地停在它上面。
    assert.equal(git("rev-parse HEAD", parent.wt), parent.deliveryCommit, "子轮从已收下的交付提交起");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), `wao/${r.runId}`);
    assert.equal(git("status --porcelain", parent.wt), "", "已收下的改动都在提交里，不再当候选重打包");
    assert.equal(JSON.parse(argVal(calls, "--reuse-worktree-json")).path, parent.wt);

    // 父轮裁决不变：仍是一条 accepted，没有写成被取代、也没有被改写。
    const parentEvents = await readTranscript(join(dir, "run_parent_accepted.jsonl"));
    assert.equal(parentEvents.filter((e) => e.type === "run.delivery_accepted" && e.runId === "run_parent_accepted").length, 1);
    assert.equal(parentEvents.some((e) => e.type === "run.delivery_rejected" && e.runId === "run_parent_accepted"), false);
    assert.equal(findState(parentEvents), "completed");
    const supersession = createLineageSupersession({ runDir: dir });
    const parentFacts = await supersession.forRunId("run_parent_accepted");
    assert.equal(parentFacts.decided, true);
    assert.equal(parentFacts.supersededByRunId, null, "已收下的父轮不会被当成'被取代'");

    // 子轮的交付是自己的一轮：自己的 run.started 会以已收下提交为 base（runner 读 HEAD），
    // 交付合同独立（argv 里带自己的 delivery），裁决由 Lead 对这一轮单独做。
    const childEvents = await readTranscript(r.transcriptPath);
    const submitted = childEvents.find((e) => e.type === "run.background_submitted");
    assert.equal(submitted.continuation, true);
    assert.equal(submitted.parentRunId, "run_parent_accepted");
    assert.equal(submitted.deliveryRequested, true);
    const deliveryArg = JSON.parse(argVal(calls, "--delivery-json"));
    assert.deepEqual(deliveryArg.allowedPaths, ["keep.txt"]);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-12: no provider session cannot be resumed", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_no_session");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-no-session-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_no_session", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, withProviderSession: false,
    });
    const r = await continueRun({
      parentRunId: "run_parent_no_session", prompt: "fix",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "no_provider_session");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-13: cross-run envelope injection invalidates parent identity before mutation", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_cross");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-cross-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_cross", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    appendFileSync(join(dir, "run_parent_cross.jsonl"), `${JSON.stringify({
      type: "run.session_reuse", runId: "run_attacker", agentId: "coder_hq",
      ts: new Date().toISOString(), seq: 999, mode: "run_lineage", turn: "resume",
      rootRunId: "run_attacker",
    })}\n`, "utf8");
    const r = await continueRun({
      parentRunId: "run_parent_cross", prompt: "fix",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "parent_not_found");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-14: Windows user-env credential bridge reaches the continuation runner", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_cred");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-cred-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const keyName = "WAO_M127_TEST_KEY";
  const oldValue = process.env[keyName];
  delete process.env[keyName];
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_cred", agentId: "coder_hq", cwd: repo,
      backend: "deepseek-acp",
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    const r = await continueRun({
      parentRunId: "run_parent_cred", prompt: "fix",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: {
        backend: "deepseek-acp", cwd: repo,
        credentialEnv: keyName,
      } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      userEnvReader: async (name) => (name === keyName ? "user-env-secret" : undefined),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.env[keyName], "user-env-secret");
  } finally {
    if (oldValue === undefined) delete process.env[keyName]; else process.env[keyName] = oldValue;
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("M12-7-RC-14b: changed backend/model cannot inherit a different provider session", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_config");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-config-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_config", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    const r = await continueRun({
      parentRunId: "run_parent_config", prompt: "fix",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir,
      registryPath: makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo, model: { id: "other" } } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "worker_configuration_changed");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-15: argv rejection is pre-mutation and leaves the lineage immediately retryable", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_argv");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-argv-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_argv", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    // An oversized delivery spec (still on argv) trips the guard; the prompt no longer counts.
    await assert.rejects(() => continueRun({
      parentRunId: "run_parent_argv", prompt: "x",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: [`node --test ${"x".repeat(25000)}`] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("must not spawn"); },
    }), /argv too long/);
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch, "argv guard runs before worktree transition");

    const { fakeSpawn, calls } = makeFakeSpawn();
    const retry = await continueRun({
      parentRunId: "run_parent_argv", prompt: "narrow correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: join(dir, "agents.json"),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }), spawnFn: fakeSpawn,
    });
    assert.equal(retry.accepted, true, "no stale claim blocks an immediate valid retry");
    assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-16: synchronous spawn failure rolls back worktree, transcript, and lineage claim", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_spawn");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-spawn-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_spawn", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    await assert.rejects(() => continueRun({
      parentRunId: "run_parent_spawn", prompt: "narrow correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("synthetic spawn failure"); },
    }), /synthetic spawn failure/);
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch);
    assert.equal(git("rev-parse HEAD", parent.wt), parent.deliveryCommit);
    const childTranscripts = (await import("node:fs")).readdirSync(dir)
      .filter((name) => name.startsWith("run_") && name.endsWith(".jsonl") && name !== "run_parent_spawn.jsonl");
    assert.deepEqual(childTranscripts, [], "failed pre-spawn child leaves no orphan transcript");

    const { fakeSpawn, calls } = makeFakeSpawn();
    const retry = await continueRun({
      parentRunId: "run_parent_spawn", prompt: "retry correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: join(dir, "agents.json"),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }), spawnFn: fakeSpawn,
    });
    assert.equal(retry.accepted, true);
    assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-RC-17: second-proof drift is reported without overwriting external worktree state", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_toctou");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-toctou-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_toctou", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    const r = await continueRun({
      parentRunId: "run_parent_toctou", prompt: "narrow correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      prepareContinuationWorktreeFn: (worktreePath) => {
        git("branch external-drift", worktreePath);
        git("symbolic-ref HEAD refs/heads/external-drift", worktreePath);
        writeFileSync(join(worktreePath, "external.txt"), "external-owner-state\n", "utf8");
        throw new Error("synthetic second-proof drift");
      },
      spawnFn: () => { throw new Error("must not spawn"); },
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "worktree_drift");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), "external-drift");
    assert.equal((await import("node:fs")).readFileSync(join(parent.wt, "external.txt"), "utf8"), "external-owner-state\n");
    const childTranscripts = (await import("node:fs")).readdirSync(dir)
      .filter((name) => name.startsWith("run_") && name.endsWith(".jsonl") && name !== "run_parent_toctou.jsonl");
    assert.deepEqual(childTranscripts, []);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ----- M12-22: continuation cumulative-scope truth (read-only eligibility) -----
//
// A Lead continuing a terminal rejected/undecided delivery must learn BEFORE
// dispatch whether the retained parent changes are outside the child scope. The
// cumulative-scope check derives the retained candidate's actual changed paths
// from authoritative Git/worktree facts and compares them to the child delivery
// allowedPaths. Uncovered inherited paths => continuation_scope_incomplete, a
// safe structured refusal naming the bounded repo-relative facts so the Lead can
// explicitly approve a cumulative scope and retry. It runs read-only BEFORE any
// lineage claim / worktree transition / transcript / spawn, so a refusal has
// zero side effects.

function childTranscriptsFor(dir, parentRunId) {
  return readdirSync(dir)
    .filter((name) => name.startsWith("run_") && name.endsWith(".jsonl") && name !== `${parentRunId}.jsonl`);
}

test("M12-22-RC-01: parent retains A/B/C; child allows only D => continuation_scope_incomplete with bounded facts, zero side effects", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParentWithChanges(repo, "run_parent_scope", ["a.txt", "b.txt", "c.txt"]);
  const dir = mkdtempSync(join(tmpdir(), "wao-m1222-rc01-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_scope", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["a.txt", "b.txt", "c.txt"],
    });
    const r = await continueRun({
      parentRunId: "run_parent_scope", prompt: "narrow correction",
      // Child scope is only D — it does NOT cover the inherited A/B/C.
      delivery: { mode: "git_commit_v1", allowedPaths: ["d.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("must not spawn"); },
    });

    // Closed-set refusal + continuation marker.
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "continuation_scope_incomplete");
    assert.equal(r.continuation, true);

    // Exact bounded, sorted, deduplicated inherited + uncovered facts.
    assert.deepEqual(r.inheritedChangedPaths, ["a.txt", "b.txt", "c.txt"]);
    assert.equal(r.inheritedChangedCount, 3);
    assert.equal(r.inheritedChangedTruncated, false);
    assert.deepEqual(r.uncoveredInheritedPaths, ["a.txt", "b.txt", "c.txt"]);
    assert.equal(r.uncoveredInheritedCount, 3);
    assert.equal(r.uncoveredInheritedTruncated, false);

    // Zero side effects: parent worktree untouched (still on parent branch at the
    // delivery commit), no child transcript written, no spawn.
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch);
    assert.equal(git("rev-parse HEAD", parent.wt), parent.deliveryCommit);
    assert.deepEqual(childTranscriptsFor(dir, "run_parent_scope"), []);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-22-RC-02: child allowedPaths is a cumulative superset (A/B/C/D) => continuation proceeds in the same worktree/session", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParentWithChanges(repo, "run_parent_superset", ["a.txt", "b.txt", "c.txt"]);
  const dir = mkdtempSync(join(tmpdir(), "wao-m1222-rc02-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_superset", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["a.txt", "b.txt", "c.txt"],
    });
    const r = await continueRun({
      parentRunId: "run_parent_superset", prompt: "narrow correction",
      // Cumulative superset: covers inherited A/B/C plus the correction delta D.
      // A path authorized here may later be restored to base and disappear from
      // the final delivery; WAO does not interpret that semantic choice — final
      // packaging stays governed by the existing containment gate (unchanged).
      delivery: { mode: "git_commit_v1", allowedPaths: ["a.txt", "b.txt", "c.txt", "d.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });

    assert.equal(r.accepted, true);
    assert.equal(r.continuation, true);
    assert.equal(r.rootRunId, "run_parent_superset");
    assert.equal(calls.length, 1, "spawned once");
    // Same retained worktree + lineage resume: no fresh worktree/session.
    const reuse = JSON.parse(argVal(calls, "--reuse-worktree-json"));
    assert.equal(reuse.path, parent.wt);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.turn, "resume");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-22-RC-03: directory allowedPaths cover descendants on a segment boundary; sibling/outside paths are uncovered", async () => {
  // Positive: "src" covers src/x.js and src/y.js on the segment boundary.
  const repo1 = makeRepo();
  const parent1 = buildCommittedParentWithChanges(repo1, "run_parent_dir_ok", ["src/x.js", "src/y.js"]);
  const dir1 = mkdtempSync(join(tmpdir(), "wao-m1222-rc03a-"));
  const { fakeSpawn: spawn1, calls: calls1 } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir1, runId: "run_parent_dir_ok", agentId: "coder_hq", cwd: repo1,
      worktreePath: parent1.wt, worktreeBranch: parent1.branch, baseCommit: parent1.base,
      deliveryCommit: parent1.deliveryCommit, allowedPaths: ["src"],
    });
    const r1 = await continueRun({
      parentRunId: "run_parent_dir_ok", prompt: "narrow correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir1, registryPath: makeRegistry(dir1, { coder_hq: { backend: "claude-code", cwd: repo1 } }),
      authorizedWorkspaceRoot: repo1, leadSession: "lead-session-1",
      spawnFn: spawn1, backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r1.accepted, true, "directory allowedPath covers its descendants");
    assert.equal(calls1.length, 1);
  } finally { rmSync(dir1, { recursive: true, force: true }); rmSync(repo1, { recursive: true, force: true }); }

  // Negative: "src" does NOT cover src2/z.js (segment boundary) nor other.js.
  const repo2 = makeRepo();
  const parent2 = buildCommittedParentWithChanges(repo2, "run_parent_dir_no", ["src/x.js", "src2/z.js", "other.js"]);
  const dir2 = mkdtempSync(join(tmpdir(), "wao-m1222-rc03b-"));
  try {
    await seedParent({
      runDir: dir2, runId: "run_parent_dir_no", agentId: "coder_hq", cwd: repo2,
      worktreePath: parent2.wt, worktreeBranch: parent2.branch, baseCommit: parent2.base,
      deliveryCommit: parent2.deliveryCommit, allowedPaths: ["src"],
    });
    const r2 = await continueRun({
      parentRunId: "run_parent_dir_no", prompt: "narrow correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir2, registryPath: makeRegistry(dir2, { coder_hq: { backend: "claude-code", cwd: repo2 } }),
      authorizedWorkspaceRoot: repo2, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("must not spawn"); },
    });
    assert.equal(r2.accepted, false);
    assert.equal(r2.rejectionReason, "continuation_scope_incomplete");
    // Segment boundary: src2/z.js and other.js are uncovered; src/x.js is covered.
    assert.deepEqual(r2.inheritedChangedPaths, ["other.js", "src/x.js", "src2/z.js"]);
    assert.deepEqual(r2.uncoveredInheritedPaths, ["other.js", "src2/z.js"]);
    assert.equal(r2.uncoveredInheritedCount, 2);
    // Zero side effects.
    assert.equal(git("symbolic-ref --short HEAD", parent2.wt), parent2.branch);
    assert.deepEqual(childTranscriptsFor(dir2, "run_parent_dir_no"), []);
  } finally { rmSync(dir2, { recursive: true, force: true }); rmSync(repo2, { recursive: true, force: true }); }
});

test("M12-22-RC-04: malformed/absolute/traversal derived facts fail closed without leaking; cross-run stays parent_not_found", async () => {
  const { computeContinuationCumulativeScope } = await import("../../src/application/runContinue.js");
  const base = "0".repeat(40);

  // Pure helper: traversal / absolute / backslash / read-failure / throwing
  // reader all collapse to null — never partial truth, never an echo.
  assert.equal(computeContinuationCumulativeScope("/wt", base, ["src"], () => ["../etc/passwd"]), null);
  assert.equal(computeContinuationCumulativeScope("/wt", base, ["src"], () => ["/abs/secret"]), null);
  assert.equal(computeContinuationCumulativeScope("/wt", base, ["src"], () => ["C:\\secrets\\key"]), null);
  assert.equal(computeContinuationCumulativeScope("/wt", base, ["src"], () => null), null);
  assert.equal(computeContinuationCumulativeScope("/wt", base, ["src"], () => { throw new Error("git boom"); }), null);
  // Malformed child allowedPaths also fail closed (defense in depth).
  assert.equal(computeContinuationCumulativeScope("/wt", base, ["../bad"], () => ["src/x.js"]), null);

  // Service-level: a proven parent whose injected reader yields a traversal path
  // fails closed (generic, non-leaking error) with zero side effects — the
  // malformed path never reaches the refusal facts or the error text.
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_mal");
  const dir = mkdtempSync(join(tmpdir(), "wao-m1222-rc04-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_mal", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    const leakToken = "../escape/secret.txt";
    let captured;
    await assert.rejects(() => continueRun({
      parentRunId: "run_parent_mal", prompt: "x",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => { throw new Error("must not spawn"); },
      listChangedPathsFn: () => [leakToken],
    }), (err) => { captured = err; return true; });
    assert.ok(captured instanceof Error);
    assert.ok(!String(captured.message).includes(leakToken), "malformed path never leaks into the error");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch, "zero worktree mutation");
    assert.deepEqual(childTranscriptsFor(dir, "run_parent_mal"), [], "zero transcript mutation");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-22-RC-05: cumulative-scope inventory caps at the existing inventory limit with truthful truncation flags", async () => {
  const { computeContinuationCumulativeScope } = await import("../../src/application/runContinue.js");
  const { INVENTORY_PATHS_LIMIT } = await import("../../src/application/candidateInventory.js");
  const base = "0".repeat(40);

  // 300 covered paths under "cov/" — complete, but the inherited list truncates.
  const manyCovered = Array.from({ length: 300 }, (_, i) => `cov/file${i}.js`);
  const r1 = computeContinuationCumulativeScope("/wt", base, ["cov"], () => manyCovered);
  assert.equal(r1.complete, true);
  assert.equal(r1.inheritedChangedCount, 300);
  assert.equal(r1.inheritedChangedPaths.length, INVENTORY_PATHS_LIMIT);
  assert.equal(r1.inheritedChangedTruncated, true);
  assert.equal(r1.uncoveredInheritedCount, 0);
  assert.equal(r1.uncoveredInheritedPaths.length, 0);
  assert.equal(r1.uncoveredInheritedTruncated, false);

  // 300 uncovered paths under "out/" — incomplete, BOTH lists truncate.
  const manyOutside = Array.from({ length: 300 }, (_, i) => `out/file${i}.js`);
  const r2 = computeContinuationCumulativeScope("/wt", base, ["cov"], () => manyOutside);
  assert.equal(r2.complete, false);
  assert.equal(r2.inheritedChangedCount, 300);
  assert.equal(r2.inheritedChangedTruncated, true);
  assert.equal(r2.uncoveredInheritedCount, 300);
  assert.equal(r2.uncoveredInheritedPaths.length, INVENTORY_PATHS_LIMIT);
  assert.equal(r2.uncoveredInheritedTruncated, true);
});

// ----- TD188（2026-09-27）：Codex continuable 交付续接用真实 provider 会话 -----
//
// 生产事故（TD-188，run_20260926235905551efnojy）：Kimi 交付父 run 只留下
// session.created.backendSessionId=proc_43244（本地进程占位身份），continueRun
// 放行后 runner 把它交给 `kimi -r`，上游 Session not found、child 零工具执行。
// 修复合同：完整可续接检查（共享读取器 + backend-owned 可用性钩子）在 registry
// 身份一致与 backend 支持检查之后、lineage claim / worktree 转换 / child
// transcript / spawn 之前完成；缺真实 provider 会话证据 → 既有 no_provider_session，
// 零 claim / 零工作树变化 / 零 child 记录 / 零 spawn。历史 proc-only
// 父本轮明确不可续接（不迁移旧数据）；claude legacy proc/opaque 路径照常续接。

test("TD188-RC-2: Codex 父 run 仅 proc_ 占位身份 → no_provider_session（同类 fail-closed）", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_codex_proconly");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-rc2-"));
  const { CodexBackend } = await import("../../src/backends/codex.js");
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_codex_proconly", agentId: "coder_hq", cwd: repo,
      backend: "codex",
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
      providerSessionId: "proc_43244",
    });
    const r = await continueRun({
      parentRunId: "run_parent_codex_proconly", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: (agent) => new CodexBackend(),
      spawnFn: () => { throw new Error("must not spawn"); },
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "no_provider_session");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "no lineage claim written");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch, "worktree untouched");
    assert.deepEqual(childTranscriptsFor(dir, "run_parent_codex_proconly"), [], "zero child transcripts");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("TD188-RC-3: Codex 父 run 带绑定事实（真实 native id）→ 续接被接受，spawn 恰一次（resume 路由）", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_codex_bound");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-rc3-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const NATIVE = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_codex_bound", agentId: "coder_hq", cwd: repo,
      backend: "codex",
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
      providerSessionId: "proc_43244",
      boundProviderSessionId: NATIVE, // 运行期 wire 广告的 native id 已按 TD188 绑定
    });
    const r = await continueRun({
      parentRunId: "run_parent_codex_bound", prompt: "correct the bug",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: (agent) => new CodexBackend(),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.equal(r.rootRunId, "run_parent_codex_bound");
    assert.equal(calls.length, 1, "spawned once");
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.mode, "run_lineage");
    assert.equal(routing.turn, "resume");
    assert.equal(routing.priorRunId, "run_parent_codex_bound");
    // 工作树已转换到 child 分支 @base（成功路径既有语义不回退）。
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), `wao/${r.runId}`);
    assert.equal(git("rev-parse HEAD", parent.wt), parent.base);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("TD188-RC-4: 坏绑定事实（重复/空/占位/关联不一致）→ no_provider_session，零副作用", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-rc4-"));
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { JsonlTranscript: JT } = await import("../../src/transcript.js");
  const NATIVE = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
  const badShapes = ["duplicate", "empty", "placeholder", "mismatch"];
  try {
    for (const shape of badShapes) {
      const runId = `run_parent_codex_bad_${shape}`;
      const p = buildCommittedParent(repo, runId);
      await seedParent({
        runDir: dir, runId, agentId: "coder_hq", cwd: repo,
        backend: "codex",
        worktreePath: p.wt, worktreeBranch: p.branch, baseCommit: p.base,
        deliveryCommit: p.deliveryCommit,
        providerSessionId: "proc_43244",
      });
      const t = new JT(join(dir, `${runId}.jsonl`), { runId, agentId: "coder_hq" });
      if (shape === "duplicate") {
        await t.append("run.provider_session_bound", { backend: "codex", backendSessionId: "proc_43244", providerSessionId: NATIVE });
        await t.append("run.provider_session_bound", { backend: "codex", backendSessionId: "proc_43244", providerSessionId: `${NATIVE}-x` });
      } else if (shape === "empty") {
        await t.append("run.provider_session_bound", { backend: "codex", backendSessionId: "proc_43244", providerSessionId: "" });
      } else if (shape === "placeholder") {
        await t.append("run.provider_session_bound", { backend: "codex", backendSessionId: "proc_43244", providerSessionId: "proc_43244" });
      } else {
        await t.append("run.provider_session_bound", { backend: "codex", backendSessionId: "proc_999", providerSessionId: NATIVE });
      }
      const r = await continueRun({
        parentRunId: runId, prompt: "fix",
        delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
        runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo } }),
        authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
        backendFor: (agent) => new CodexBackend(),
        spawnFn: () => { throw new Error("must not spawn"); },
      });
      assert.equal(r.accepted, false, `shape=${shape}`);
      assert.equal(r.rejectionReason, "no_provider_session", `shape=${shape}`);
      assert.equal(git("symbolic-ref --short HEAD", p.wt), p.branch, `worktree untouched (shape=${shape})`);
    }
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "no lineage claim written for any bad shape");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("TD188-RC-5: Claude 父 run 仅 proc 身份（legacy opaque 路径）→ 续接照常接受", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_claude_opaque");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-rc5-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const { ClaudeCodeBackend } = await import("../../src/backends/claudeCode.js");
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_claude_opaque", agentId: "coder_hq", cwd: repo,
      backend: "claude-code",
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
      providerSessionId: "proc_1234", // claude parser 不广告 native id：真实形状就是 proc-only
    });
    const r = await continueRun({
      parentRunId: "run_parent_claude_opaque", prompt: "correct the bug",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: (agent) => new ClaudeCodeBackend(),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "claude 续接编译 routing.opaqueUuid（--resume <uuid>），proc 身份不是阻断");
    assert.equal(calls.length, 1);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.turn, "resume");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ----- TD188 返工 R1（高）：lineage 锁内验证【最终实际前任】 -----
//
// continueRun 预检的是请求的 parentRunId，但 resume 实际读取的 prior 由 lineage 槽
// 决定：有 entry 时是 entry.runId（前任 owner B），无 entry 才回落 parent。返工前：
// 父 A 有效 + 槽内前任 B 身份无效（proc-only）时，旧候选先 claim 槽位 / 转换工作树 /
// 建 child 转录 / fork runner，直到 RunManager.start 才拒 B（副作用已发生）。
// 修复：既有 lineage 锁内确定最终实际 prior，对它执行共享读取器 + 既有 backend 钩子
// 校验，通过后才写 claim；routing 使用同一已验证 prior。失败零副作用（entry 原字节
// 不动、树分支/HEAD/字节不动、零 child、零 spawn）——不是 claim 后回滚冒充。

test("TD188-R1-RC-6: 槽内实际前任 B（≠请求父 A）不可续接 → no_provider_session；entry 字节/树/字节全不动、零 child/零 spawn", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_r1_a");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-r1c6-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { resolveLineageFirstTurn, deriveLineageReuseKeyHash } = await import("../../src/application/sessionReuse.js");
  const { deriveStartedIdentity, laneFingerprint } = await import("../../src/application/identityProjection.js");
  const OWNER = "run_r1_owner_b";
  const NATIVE = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
  const LEAD = "lead-session-1";
  // 决定 0114：谱系材料=根 run.started 记录的车道轴 + 角色钉（此父 run 无角色）。
  const lineageMaterial = {
    laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "codex" })),
    roleSha256: "none",
  };
  try {
    // 请求父 A：有效（kimi + 绑定事实）——9b 预检通过，证明后续拒绝来自槽内实际前任 B。
    await seedParent({
      runDir: dir, runId: "run_parent_r1_a", agentId: "coder_hq", cwd: repo,
      backend: "codex",
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
      providerSessionId: "proc_43244", boundProviderSessionId: NATIVE,
    });
    // 真实 store：lineage 槽前 owner = B（≠ A），终态但只有 proc 占位身份（无可续接证据）。
    await resolveLineageFirstTurn({
      runDir: dir, runId: OWNER, workspace: repo,
      agentId: "coder_hq", rootRunId: "run_parent_r1_a", ...lineageMaterial, now: 1000,
    });
    const bt = new JsonlTranscript(join(dir, `${OWNER}.jsonl`), { runId: OWNER, agentId: "coder_hq" });
    await bt.append("run.started", { backend: "codex" });
    await bt.transitionState(null, "pending", "created");
    await bt.append("session.created", { backend: "codex", backendSessionId: "proc_777", serveUrl: null });
    await bt.transitionState("pending", "completed", "done");
    await bt.append("run.cleanup_done", {});

    // 快照：entry 原始字节 + 工作树分支/HEAD/字节。
    const key = deriveLineageReuseKeyHash({ workspace: repo, agentId: "coder_hq", rootRunId: "run_parent_r1_a", ...lineageMaterial });
    const entryPath = join(dir, ".lineage-reuse", `${key}.json`);
    const entryBefore = readFileSync(entryPath, "utf8");
    const headBefore = git("rev-parse HEAD", parent.wt);
    const statusBefore = git("status --porcelain=v1 --untracked-files=all", parent.wt);

    const r = await continueRun({
      parentRunId: "run_parent_r1_a", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: LEAD,
      backendFor: (agent) => new CodexBackend(),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, false, "槽内实际前任 B 不可续接 → 既有 no_provider_session（锁内、claim 前）");
    assert.equal(r.rejectionReason, "no_provider_session");
    // 零副作用四件套 + entry 原字节不动。
    assert.equal(calls.length, 0, "零 spawn");
    assert.equal(readFileSync(entryPath, "utf8"), entryBefore, "lineage entry 字节不动（claim 未写，非回滚恢复）");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch, "工作树分支不动");
    assert.equal(git("rev-parse HEAD", parent.wt), headBefore, "HEAD 不动");
    assert.equal(git("status --porcelain=v1 --untracked-files=all", parent.wt), statusBefore, "工作树字节不动");
    const jsonlFiles = readdirSync(dir).filter((n) => n.endsWith(".jsonl")).sort();
    assert.deepEqual(jsonlFiles, [`${OWNER}.jsonl`, "run_parent_r1_a.jsonl"].sort(), "零 child 转录（B 与 A 之外无新文件）");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("TD188-R1-RC-7: 槽内实际前任 B 有效（绑定事实）→ 续接接受；routing.priorRunId = 锁内已验证的同一实际前任 B", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_r1_pos");
  const dir = mkdtempSync(join(tmpdir(), "wao-td188-r1c7-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { resolveLineageFirstTurn } = await import("../../src/application/sessionReuse.js");
  const { deriveStartedIdentity, laneFingerprint } = await import("../../src/application/identityProjection.js");
  const OWNER = "run_r1_owner_pos";
  const NATIVE = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
  const LEAD = "lead-session-1";
  const lineageMaterial = {
    laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "codex" })),
    roleSha256: "none",
  };
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_r1_pos", agentId: "coder_hq", cwd: repo,
      backend: "codex",
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
      providerSessionId: "proc_43244", boundProviderSessionId: NATIVE,
    });
    // 槽前 owner B：终态 + 有效绑定事实（resume 实际要读的前任就是它）。
    await resolveLineageFirstTurn({
      runDir: dir, runId: OWNER, workspace: repo,
      agentId: "coder_hq", rootRunId: "run_parent_r1_pos", ...lineageMaterial, now: 1000,
    });
    const bt = new JsonlTranscript(join(dir, `${OWNER}.jsonl`), { runId: OWNER, agentId: "coder_hq" });
    await bt.append("run.started", { backend: "codex" });
    await bt.transitionState(null, "pending", "created");
    await bt.append("session.created", { backend: "codex", backendSessionId: "proc_777", serveUrl: null });
    await bt.append("run.provider_session_bound", {
      backend: "codex", backendSessionId: "proc_777", providerSessionId: NATIVE,
    });
    await bt.transitionState("pending", "completed", "done");
    await bt.append("run.cleanup_done", {});

    const r = await continueRun({
      parentRunId: "run_parent_r1_pos", prompt: "correct the bug",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "codex", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: LEAD,
      backendFor: (agent) => new CodexBackend(),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "实际前任 B 带有效绑定事实 → 续接接受（正对照）");
    assert.equal(calls.length, 1);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.priorRunId, OWNER, "routing 携带锁内已验证的同一实际前任 B（而非请求父 A）");
    assert.equal(routing.turn, "resume");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// 会审（kimi）：续接派发的提示词交接超时同样有界——结束 runner，走派发前回滚，线系立即可重试。
test("M12-7 prompt handoff 超时：结束 runner 并回滚，线系可立即重试", async () => {
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_handoff");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-handoff-"));
  try {
    await seedParent({
      runDir: dir, runId: "run_parent_handoff", agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit,
    });
    let kills = 0;
    await assert.rejects(() => continueRun({
      parentRunId: "run_parent_handoff", prompt: "narrow correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: () => ({ unref() {}, kill() { kills += 1; }, stdin: { once() {}, end() {} } }),
      promptHandoffTimeoutMs: 30,
    }), /prompt handoff timed out/);
    assert.equal(kills, 1, "runner 被结束");
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), parent.branch, "回滚：父树回到原分支");
    assert.equal(git("rev-parse HEAD", parent.wt), parent.deliveryCommit);

    const { fakeSpawn, calls } = makeFakeSpawn();
    const retry = await continueRun({
      parentRunId: "run_parent_handoff", prompt: "retry correction",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: join(dir, "agents.json"),
      authorizedWorkspaceRoot: repo, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }), spawnFn: fakeSpawn,
    });
    assert.equal(retry.accepted, true, "线系没被占住");
    assert.equal(calls.length, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// 决定 0112：continuableLineageFact——continueRun 第 5 步的谱系判定纯函数
//（条件逐条照搬），与交付收口时的可续提示（deliveryContinuableHint）共用；
// 外加两条多重不合格的顺序测试，证明 continueRun 的拒绝码不因共用函数改变。
// ═══════════════════════════════════════════════════════════════════════════

const FACT_RUN = "run_20261104000000000fact01";
const OTHER_RUN = "run_20261104000000000fact02";

test("0112-LIN-1: continuableLineageFact 正反例——first/resume 过；mode/turn/root 形状与缺事件不过", () => {
  const ev = (o) => ({ runId: FACT_RUN, agentId: "coder_hq", ...o });
  // first：根是自己。
  assert.deepEqual(
    continuableLineageFact([ev({ type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: FACT_RUN })], FACT_RUN),
    { rootRunId: FACT_RUN, turn: "first" },
  );
  // resume：根是线系里别的 run。
  assert.deepEqual(
    continuableLineageFact([ev({ type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: OTHER_RUN })], FACT_RUN),
    { rootRunId: OTHER_RUN, turn: "resume" },
  );
  // mode 不对（lead_workspace 不是续谱）。
  assert.equal(
    continuableLineageFact([ev({ type: "run.session_reuse", mode: "lead_workspace", turn: "first", rootRunId: FACT_RUN })], FACT_RUN),
    null,
  );
  // turn 不对。
  assert.equal(
    continuableLineageFact([ev({ type: "run.session_reuse", mode: "run_lineage", turn: "bogus", rootRunId: FACT_RUN })], FACT_RUN),
    null,
  );
  // first 的 rootRunId 必须是自己。
  assert.equal(
    continuableLineageFact([ev({ type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: OTHER_RUN })], FACT_RUN),
    null,
  );
  // rootRunId 形状坏（不过 isValidRunId 的保守字符白名单）。
  assert.equal(
    continuableLineageFact([ev({ type: "run.session_reuse", mode: "run_lineage", turn: "resume", rootRunId: "not a run" })], FACT_RUN),
    null,
  );
  // 缺事件（无 run.session_reuse）。
  assert.equal(continuableLineageFact([ev({ type: "run.started", backend: "claude-code" })], FACT_RUN), null);
  // 取绑定本 run 的最后一条：前一条合法、后一条损坏 → null（findLatestBound 语义）。
  assert.equal(
    continuableLineageFact([
      ev({ type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: FACT_RUN }),
      ev({ type: "run.session_reuse", mode: "run_lineage", turn: "bogus", rootRunId: FACT_RUN }),
    ], FACT_RUN),
    null,
  );
  // 他 run 的谱系事件不参与绑定。
  assert.equal(
    continuableLineageFact([{ type: "run.session_reuse", runId: OTHER_RUN, agentId: "coder_hq", mode: "run_lineage", turn: "first", rootRunId: OTHER_RUN }], FACT_RUN),
    null,
  );
});

test("0112-ORD-1: 角色正文漂移 + 无谱系事件 → role_contract_drift（拒绝码不变，前置门先拒）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-ord1-"));
  // TD-314 同款：临时角色文件写在 os.tmpdir() 下，绝对路径钉进 rolePin。
  const roleDir = mkdtempSync(join(tmpdir(), "wao-0112-ord-roles-"));
  try {
    const { createHash } = await import("node:crypto");
    const rolePath = join(roleDir, "_0112_ord_role.md");
    const content = "# Ord Role\nMARKER_0112_ORD\n";
    writeFileSync(rolePath, content, "utf8");
    const sha = createHash("sha256").update(content, "utf8").digest("hex");
    await seedParent({
      runDir: dir, runId: "run_parent_ord1", agentId: "coder_hq", cwd: repo,
      baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main",
      withLineage: false, // 双重不合格：同时没有谱系事件
      rolePin: { systemPrompt: rolePath, sha256: sha },
    });
    // 派发后角色正文被改。
    writeFileSync(rolePath, "# Ord Role TAMPERED\nMARKER_0112_ORD\n", "utf8");

    const r = await continueRun({
      parentRunId: "run_parent_ord1", prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "role_contract_drift", "角色漂移门先于 lineage 门，不被 not_continuable 掩盖");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
    rmSync(roleDir, { recursive: true, force: true });
  }
});

test("0112-ORD-2: 根已闭合 + 无 session.created → lineage_closed（拒绝码不变，闭合门先于会话门）", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-rc-ord2-"));
  try {
    const runId = "run_parent_ord2";
    await seedParent({
      runDir: dir, runId, agentId: "coder_hq", cwd: repo,
      baseCommit: git("rev-parse HEAD", repo), worktreePath: repo, worktreeBranch: "main",
      withLineage: true, rootRunId: runId, // 根是自己
      withProviderSession: false, // 双重不合格：同时缺 provider 会话事件
    });
    // 根转录带闭合事实（决定 0058 的 run.lineage_closed）。
    appendFileSync(
      join(dir, `${runId}.jsonl`),
      JSON.stringify({
        type: "run.lineage_closed", runId, agentId: "coder_hq",
        rootRunId: runId, reason: "lead closed the lineage", reasonSha256: "0".repeat(64),
      }) + "\n",
      "utf8",
    );

    const r = await continueRun({
      parentRunId: runId, prompt: "fix it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(r.accepted, false);
    assert.equal(r.rejectionReason, "lineage_closed", "线系闭合门先于 no_provider_session 门");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

// ===== 242a 第 2 轮（TD-422）：真实收下入口 → 续接 → reclaim 释放会话 → 续接被拒 =====

test("R2-2（242a/TD-422）: 真实 decide accepted → 不收树不删会话 → 续接成功；另一个已收下的运行被 reclaim 后：会话释放、续接 missing_worktree 并说明已被回收", async () => {
  const { decideRunDelivery } = await import("../../src/application/runDelivery.js");
  const { projectContinueOutcome } = await import("../../src/application/runContinue.js");
  const { planWorktreeReclaim, applyWorktreeReclaim } = await import("../../src/application/worktreeReclaim.js");
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_parent_realaccept");
  const reclaimed = buildCommittedParent(repo, "run_parent_reclaimed");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-realaccept-"));
  const seedAccepted = async ({ runId, wt, deliveryCommit, base }) => {
    await seedParent({
      runDir: dir, runId, agentId: "coder_hq", cwd: repo,
      worktreePath: wt, worktreeBranch: `wao/${runId}`, baseCommit: base, deliveryCommit,
    });
    // 给真实裁决补上验证通过事实（accept 门要求有效验证 passed）。
    const before = await readTranscript(join(dir, `${runId}.jsonl`));
    const created = before.find((e) => e.type === "run.delivery_created" && e.runId === runId);
    const writer = new JsonlTranscript(join(dir, `${runId}.jsonl`), {
      runId, agentId: "coder_hq", initialSeq: before.at(-1)?.seq ?? 0,
    });
    await writer.append("run.delivery_verification_passed", {
      delivery: {
        ...created.delivery,
        verification: { ...created.delivery.verification, status: "passed", verifiedCommit: deliveryCommit, results: [] },
      },
    });
    const decision = await decideRunDelivery({ runId, runDir: dir, decision: "accepted", reason: "LGTM" });
    assert.equal(decision.accepted, true, `${runId} 真实裁决受理`);
  };
  try {
    const { fakeSpawn, calls } = makeFakeSpawn();
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });

    // ── A) 真实收下（不当场回收）→ 仍能续接同一 worker，子轮从已收下提交起 ──
    await seedAccepted({ runId: "run_parent_realaccept", wt: parent.wt, deliveryCommit: parent.deliveryCommit, base: parent.base });
    assert.ok(existsSync(parent.wt), "收下时不再当场回收工作树");
    const afterAccept = await readTranscript(join(dir, "run_parent_realaccept.jsonl"));
    assert.equal(afterAccept.some((e) => e.type === "run.worktree_released"), false, "不再写 run.worktree_released");
    assert.equal(afterAccept.some((e) => e.type?.startsWith("run.upstream_session_")), false, "收下时不释放上游会话");
    assert.equal(git("rev-parse HEAD", parent.wt), parent.deliveryCommit, "工作树仍停在已收下的提交");
    const child = await continueRun({
      parentRunId: "run_parent_realaccept", prompt: "small follow-up",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath,
      authorizedWorkspaceRoot: repo, leadSession: "s", spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(child.accepted, true, "收下之后仍可续接同一 worker");
    assert.equal(git("rev-parse HEAD", parent.wt), parent.deliveryCommit, "子轮基线 = 已收下的那个交付提交");
    assert.equal(calls.length, 1);
    const afterChild = await readTranscript(join(dir, "run_parent_realaccept.jsonl"));
    assert.equal(afterChild.filter((e) => e.type === "run.delivery_accepted" && e.runId === "run_parent_realaccept").length, 1,
      "父轮裁决不被改写");

    // ── B) 另一个已收下的运行被 reclaim：删树 + 回收期释放上游会话 ──
    await seedAccepted({ runId: "run_parent_reclaimed", wt: reclaimed.wt, deliveryCommit: reclaimed.deliveryCommit, base: reclaimed.base });
    const planPath = join(dir, "reclaim-plan.json");
    // 计划/执行都用"20 分钟后"的时钟：15 分钟 recent_event 窗已过（真实回收发生在收下之后）。
    const reclaimNow = Date.now() + 20 * 60_000;
    const plan = await planWorktreeReclaim({ repoCwd: repo, runDir: dir, outPath: planPath, now: () => reclaimNow });
    assert.ok(plan.plan.items.some((item) => item.runId === "run_parent_reclaimed" && item.action === "remove_tree"),
      "计划里有已收下运行的树的删除项：" + JSON.stringify(plan.plan.items.filter((item) => item.runId === "run_parent_reclaimed")));
    const released = [];
    const applied = await applyWorktreeReclaim({
      planPath, expectSha256: plan.planSha256, runDir: dir, now: () => reclaimNow,
      // 第 266 批：入口合成的 attempt（句柄成功、无错误）——回收整批共用同一个句柄；
      // 读失败与"没配置"是两条记录，这里给的是"配置了且读成功"。
      registryAttempt: {
        registry: { getAgent: (id) => (id === "coder_hq" ? { id: "coder_hq", backend: "kimi-web", cwd: repo } : null) },
        error: null,
      },
      backendForFn: () => ({
        supportsSessionRelease: true,
        async releaseSession(agent, sessionId) { released.push(sessionId); return { outcome: "deleted" }; },
      }),
    });
    assert.equal(applied.refused, undefined, JSON.stringify(applied.refused ?? null));
    assert.equal(existsSync(reclaimed.wt), false, "reclaim 回收了工作树");
    assert.deepEqual(released, ["provider-session-1"], "reclaim 对声明能力车道释放了上游会话");
    assert.deepEqual(applied.sessionReleases, [{ runId: "run_parent_reclaimed", outcome: "deleted" }]);
    const afterReclaim = await readTranscript(join(dir, "run_parent_reclaimed.jsonl"));
    assert.ok(afterReclaim.some((e) => e.type === "run.upstream_session_deleted"), "释放结果写进该运行转录");
    assert.equal(afterReclaim.filter((e) => e.type === "run.delivery_accepted").length, 1, "回收不改写裁决");

    // ── C) 被回收之后再续接：照旧 missing_worktree，提示说明已被回收、请另派 ──
    const refused = await continueRun({
      parentRunId: "run_parent_reclaimed", prompt: "again",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath,
      authorizedWorkspaceRoot: repo, leadSession: "s", spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(refused.accepted, false);
    assert.equal(refused.rejectionReason, "missing_worktree");
    const wire = projectContinueOutcome(refused, { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] });
    assert.match(wire.guidance, /already reclaimed/, "提示说明已被回收，请另派");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

// ===== 242a 第 3 轮（opus 必改 1）：续接过的线系 reclaim =====

/** 已收下父运行：seed + 验证通过事实 + 真实 decide accepted。 */
async function seedAcceptedParent({ dir, repo, runId, wt, base, deliveryCommit, registryPath }) {
  const { decideRunDelivery } = await import("../../src/application/runDelivery.js");
  await seedParent({
    runDir: dir, runId, agentId: "coder_hq", cwd: repo,
    worktreePath: wt, worktreeBranch: `wao/${runId}`, baseCommit: base, deliveryCommit,
  });
  const before = await readTranscript(join(dir, `${runId}.jsonl`));
  const created = before.find((e) => e.type === "run.delivery_created" && e.runId === runId);
  const writer = new JsonlTranscript(join(dir, `${runId}.jsonl`), {
    runId, agentId: "coder_hq", initialSeq: before.at(-1)?.seq ?? 0,
  });
  await writer.append("run.delivery_verification_passed", {
    delivery: {
      ...created.delivery,
      verification: { ...created.delivery.verification, status: "passed", verifiedCommit: deliveryCommit, results: [] },
    },
  });
  const decision = await decideRunDelivery({ runId, runDir: dir, decision: "accepted", reason: "LGTM" });
  assert.equal(decision.accepted, true, `${runId} 真实裁决受理`);
  return registryPath;
}

test("R3-1（242a 第 3 轮）: 续接过的线系（同一棵树切到 wao/<子轮>）从 plan 到 apply：整树与两轮分支一起回收，同一上游会话只释放一次", async () => {
  const { packagedDeliveryEvents, acceptedDecisionEvent } = await import("../_worktreeReclaimHarness.mjs");
  const { planWorktreeReclaim, applyWorktreeReclaim } = await import("../../src/application/worktreeReclaim.js");
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_lp");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-lineage-reclaim-"));
  try {
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
    await seedAcceptedParent({
      dir, repo, runId: "run_lp", wt: parent.wt, base: parent.base, deliveryCommit: parent.deliveryCommit, registryPath,
    });
    const { fakeSpawn } = makeFakeSpawn();
    const child = await continueRun({
      parentRunId: "run_lp", prompt: "fix the narrow issue",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath,
      authorizedWorkspaceRoot: repo, leadSession: "s", spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(child.accepted, true);
    // 真实续接已把树切到 wao/<子轮>：在同一棵树里提交子轮交付（模拟子轮跑完收下的形状）。
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), `wao/${child.runId}`);
    writeFileSync(join(parent.wt, "keep.txt"), "keep-child\n", "utf8");
    git("add -A", parent.wt);
    git('-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "child delivery"', parent.wt);
    const childCommit = git("rev-parse HEAD", parent.wt);
    // 子轮转录补全生产形状：run.started（共用同一棵树）、session.created（同一 provider 会话）、
    // 合法交付链 + 已收下、终态。
    const childEvents = await readTranscript(child.transcriptPath);
    const childWriter = new JsonlTranscript(child.transcriptPath, {
      runId: child.runId, agentId: "coder_hq", initialSeq: childEvents.at(-1)?.seq ?? 0,
    });
    await childWriter.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-1", serveUrl: null });
    await childWriter.append("run.started", {
      backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: `wao/${child.runId}`,
      delivery: { mode: "git_commit_v1", baseCommit: parent.deliveryCommit, allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
    });
    for (const event of packagedDeliveryEvents(child.runId, { baseCommit: parent.deliveryCommit })) {
      await childWriter.append(event.type, event.delivery === undefined ? {} : { delivery: event.delivery });
    }
    const accepted = acceptedDecisionEvent(child.runId, { baseCommit: parent.deliveryCommit });
    await childWriter.append(accepted.type, { delivery: accepted.delivery, deliveryCommit: accepted.deliveryCommit, reason: accepted.reason });
    await childWriter.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    // 计划：树在 wao/<子轮> 上，按 lineage-close 的同一判定不算漂移；整条线系都已裁决 → 回收。
    const planPath = join(dir, "reclaim-plan.json");
    const reclaimNow = Date.now() + 20 * 60_000;
    const plan = await planWorktreeReclaim({ repoCwd: repo, runDir: dir, outPath: planPath, now: () => reclaimNow });
    const treeItem = plan.plan.items.find((item) => item.runId === "run_lp" && item.action === "remove_tree");
    assert.ok(treeItem !== undefined,
      "续接过的线系应能回收整树：" + JSON.stringify(plan.plan.items.filter((i) => ["run_lp", child.runId].includes(i.runId))));
    assert.equal(treeItem.category, "reclaim");
    assert.ok(plan.plan.items.some((item) => item.runId === child.runId && item.action === "delete_branch"),
      "子轮分支也要回收");

    // 执行：树与两轮分支一起去掉；同一会话只释放一次（子轮沿用父轮的会话 id）。
    const released = [];
    const applied = await applyWorktreeReclaim({
      planPath, expectSha256: plan.planSha256, runDir: dir, now: () => reclaimNow,
      // 第 266 批：入口合成的 attempt（句柄成功、无错误）——回收整批共用同一个句柄；
      // 读失败与"没配置"是两条记录，这里给的是"配置了且读成功"。
      registryAttempt: {
        registry: { getAgent: (id) => (id === "coder_hq" ? { id: "coder_hq", backend: "kimi-web", cwd: repo } : null) },
        error: null,
      },
      backendForFn: () => ({
        supportsSessionRelease: true,
        async releaseSession(agent, sessionId) { released.push(sessionId); return { outcome: "deleted" }; },
      }),
    });
    assert.equal(applied.refused, undefined, JSON.stringify(applied.refused ?? null));
    assert.equal(existsSync(parent.wt), false, "续接过的线系树被回收：" + JSON.stringify(applied.results));
    assert.equal(git(`branch --list wao/run_lp`, repo), "", "父轮分支回收");
    assert.equal(git(`branch --list wao/${child.runId}`, repo), "", "子轮分支回收");
    assert.deepEqual(released, ["provider-session-1"], "同一上游会话只释放一次");
    assert.deepEqual(applied.sessionReleases.map((r) => r.outcome).sort(), ["deleted", "skipped"]);
    assert.ok(applied.sessionReleases.some((r) => r.reason === "duplicate_session"));
    const parentAfter = await readTranscript(join(dir, "run_lp.jsonl"));
    assert.ok(parentAfter.some((e) => e.type === "run.upstream_session_deleted"), "释放结果写进父转录");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("R3-1b（242a 第 3 轮）: 线系里还有没裁决的子轮 → 整棵树照旧保留（shared_tree_kept）", async () => {
  const { packagedDeliveryEvents } = await import("../_worktreeReclaimHarness.mjs");
  const { planWorktreeReclaim } = await import("../../src/application/worktreeReclaim.js");
  const repo = makeRepo();
  const parent = buildCommittedParent(repo, "run_lk");
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-lineage-keep-"));
  try {
    const registryPath = makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
    await seedAcceptedParent({
      dir, repo, runId: "run_lk", wt: parent.wt, base: parent.base, deliveryCommit: parent.deliveryCommit, registryPath,
    });
    const { fakeSpawn } = makeFakeSpawn();
    const child = await continueRun({
      parentRunId: "run_lk", prompt: "still under review",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath,
      authorizedWorkspaceRoot: repo, leadSession: "s", spawnFn: fakeSpawn,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(child.accepted, true);
    // 子轮已打包交付、但还没裁决（线系在等主控）。
    const childEvents = await readTranscript(child.transcriptPath);
    const childWriter = new JsonlTranscript(child.transcriptPath, {
      runId: child.runId, agentId: "coder_hq", initialSeq: childEvents.at(-1)?.seq ?? 0,
    });
    await childWriter.append("run.started", {
      backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: `wao/${child.runId}`,
      delivery: { mode: "git_commit_v1", baseCommit: parent.deliveryCommit, allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
    });
    for (const event of packagedDeliveryEvents(child.runId, { baseCommit: parent.deliveryCommit })) {
      await childWriter.append(event.type, event.delivery === undefined ? {} : { delivery: event.delivery });
    }
    await childWriter.append("run.state_change", { from: "running", to: "completed", reason: "done" });

    const plan = await planWorktreeReclaim({ repoCwd: repo, runDir: dir, now: () => Date.now() + 20 * 60_000 });
    const treeItems = plan.plan.items.filter((item) => item.runId === "run_lk" && item.action === "remove_tree");
    assert.deepEqual(treeItems, [], "线系里还有没裁决的子轮：树保留");
    const parentItem = plan.plan.items.find((item) => item.runId === "run_lk");
    assert.equal(parentItem.category, "tree_shared");
    assert.equal(parentItem.reason, "shared_tree_kept");
    const childItem = plan.plan.items.find((item) => item.runId === child.runId);
    assert.equal(childItem.reason, "delivery_packaged_undecided", "子轮自己待裁决");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

// ===== 第 328 批：spawn 阶段失败的续修子运行不再阻断谱系 =====

function seedLineageSlot(dir, repo, rootRunId, ownerRunId) {
  const key = deriveLineageReuseKeyHash({
    workspace: repo, agentId: "coder_hq", rootRunId,
    laneFingerprint: laneFingerprint(deriveStartedIdentity({ backend: "claude-code" })),
    roleSha256: "none",
  });
  mkdirSync(join(dir, ".lineage-reuse"), { recursive: true });
  writeFileSync(join(dir, ".lineage-reuse", `${key}.json`), JSON.stringify({ runId: ownerRunId, updatedAt: 2000 }), "utf8");
}

// 按真实事故形状落一条续修子运行转录：首条续修事实 → pending → 会话复用事实
// （含真实会话前任 priorRunId）→ run.started（带交付块）→ [可选 session.created /
// provider_session_bound] → prompt.sent → run.error（默认 phase:"spawn"）→
// failed（默认 reason:"spawn_error"）。提前退出路径不写 run.cleanup_done（无法
// 证明 worker 已停）；需要模拟安静窗已过时由测试把 ts 回拨（quietElapsed）。
async function seedSpawnFailedContinuation({
  runDir, runId, parentRunId, rootRunId, agentId = "coder_hq", cwd,
  backend = "claude-code", worktreePath, worktreeBranch, baseCommit,
  allowedPaths = ["src", "keep.txt"],
  withContinuationFact = true,
  continuationFactFirst = true,
  continuationFactOverrides = {},
  duplicateContinuationFact = false,
  lineageRootRunId = rootRunId,
  priorRunId = parentRunId,
  withPriorRunId = true,
  withSessionCreated = false,
  withProviderSessionBound = false,
  errorPhase = "spawn",
  failureReason = "spawn_error",
  errorText = "zcode session/resume timed out after 60000ms",
  quietElapsed = false,
}) {
  mkdirSync(runDir, { recursive: true });
  const t = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId });
  const fact = {
    background: true, cwd, deliveryRequested: true,
    continuation: true, parentRunId, rootRunId,
    ...continuationFactOverrides,
  };
  if (withContinuationFact && continuationFactFirst) {
    await t.append("run.background_submitted", fact);
  }
  await t.transitionState(null, "pending", "background_spawned");
  if (withContinuationFact && !continuationFactFirst) {
    await t.append("run.background_submitted", fact);
  }
  if (duplicateContinuationFact) {
    await t.append("run.background_submitted", fact);
  }
  await t.append("run.session_reuse", {
    mode: "run_lineage",
    turn: "resume",
    rootRunId: lineageRootRunId,
    ...(withPriorRunId ? { priorRunId } : {}),
  });
  await t.append("run.started", {
    backend, cwd, worktreePath, worktreeBranch,
    delivery: { mode: "git_commit_v1", baseCommit, allowedPaths, verificationCommands: ["node --test"] },
  });
  if (withSessionCreated) {
    await t.append("session.created", { backend, backendSessionId: `provider-session-${runId}`, serveUrl: null });
  }
  if (withProviderSessionBound) {
    await t.append("run.provider_session_bound", {
      backend,
      backendSessionId: "proc_12345",
      providerSessionId: `native-provider-${runId}`,
    });
  }
  await t.append("prompt.sent", { prompt: "continue the lineage" });
  await t.append("run.error", { phase: errorPhase, error: errorText });
  await t.transitionState("pending", "failed", failureReason);
  if (quietElapsed) {
    backdateTranscript(join(runDir, `${runId}.jsonl`), new Date(Date.now() - 10 * 60 * 1000).toISOString());
  }
  return t;
}

test("b328-RC-1: continuing a spawn-failed child C1 resolves to root R and resumes R's provider session (real worktree)", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc1_root";
  const C1 = "run_b328_rc1_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc1-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
      allowedPaths: ["keep.txt"], quietElapsed: true,
    });
    seedLineageSlot(dir, repo, R, C1);
    // C1's own continuation transitioned the retained worktree to wao/C1 at base
    // with R's delivery tree as unstaged candidate, then died inside spawn.
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });

    const result = await continueRun({
      parentRunId: C1, prompt: "continue from the failed spawn",
      // delivery omitted → inherited from the REQUESTED parent C1's run.started
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(result.parentRunId, C1);
    assert.equal(result.rootRunId, R);
    assert.equal(calls.length, 1, "spawned once");
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.mode, "run_lineage");
    assert.equal(routing.turn, "resume");
    assert.equal(routing.priorRunId, R, "the resumed provider session is recovered from root R");
    const childEvents = await readTranscript(result.transcriptPath);
    const childReuse = findLatest(childEvents, "run.session_reuse");
    assert.equal(childReuse.priorRunId, R, "child transcript records the actual resume prior");
    const deliveryArg = JSON.parse(argVal(calls, "--delivery-json"));
    assert.deepEqual(deliveryArg.allowedPaths, ["keep.txt"],
      "delivery contract still comes from requested parent C1's run.started");
    const reuseArg = JSON.parse(argVal(calls, "--reuse-worktree-json"));
    assert.equal(reuseArg.path, parent.wt);
    assert.equal(reuseArg.branch, `wao/${result.runId}`);
    // Worktree proof passed; the cumulative tree is the root's delivery candidate.
    assert.equal(git("symbolic-ref --short HEAD", parent.wt), `wao/${result.runId}`);
    assert.equal(git("rev-parse HEAD", parent.wt), parent.base);
    assert.match(git("status --porcelain=v1 --untracked-files=all", parent.wt), /keep\.txt/);
    assert.equal(readFileSync(join(parent.wt, "keep.txt"), "utf8"), "keep-changed\n",
      "cumulative candidate is the root's tree");
    assert.equal(git(`cat-file -e ${parent.deliveryCommit}`, parent.wt), "", "root delivery commit intact");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-2: continuing root R while the lineage slot names spawn-failed C1 resolves to R", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc2_root";
  const C1 = "run_b328_rc2_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc2-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
      quietElapsed: true,
    });
    seedLineageSlot(dir, repo, R, C1);
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });

    const result = await continueRun({
      parentRunId: R, prompt: "continue the root again",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true, JSON.stringify(result));
    assert.equal(result.parentRunId, R);
    assert.equal(calls.length, 1);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.turn, "resume");
    assert.equal(routing.priorRunId, R, "slot's spawn-failed C1 resolves back to R");
    const childEvents = await readTranscript(result.transcriptPath);
    assert.equal(findLatest(childEvents, "run.session_reuse").priorRunId, R);
    assert.match(git("status --porcelain=v1 --untracked-files=all", parent.wt), /keep\.txt/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-3: two stacked spawn-failed children C1 → C2 resolve back to R", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc3_root";
  const C1 = "run_b328_rc3_child1";
  const C2 = "run_b328_rc3_child2";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc3-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
      quietElapsed: true,
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C2, parentRunId: C1, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C2}`, baseCommit: parent.base,
      priorRunId: R, quietElapsed: true,
    });
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    prepareContinuationWorktree(parent.wt, {
      parentRunId: C1, childRunId: C2, baseCommit: parent.base, deliveryCommit: null,
    });
    seedLineageSlot(dir, repo, R, C2);

    const fromC2 = await continueRun({
      parentRunId: C2, prompt: "continue after two spawn failures",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(fromC2.accepted, true, JSON.stringify(fromC2));
    const routing1 = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing1.priorRunId, R, "C2's recorded prior R resolves the chain to R");

    // 再验槽位多跳：请求从 R 续修、槽位仍指着 C2。
    seedLineageSlot(dir, repo, R, C2);
    const fromR = await continueRun({
      parentRunId: R, prompt: "continue root with stacked slot",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(fromR.accepted, true, JSON.stringify(fromR));
    assert.equal(calls.length, 2);
    const args2 = calls[1].args;
    const routing2 = JSON.parse(args2[args2.indexOf("--session-reuse-json") + 1]);
    assert.equal(routing2.priorRunId, R, "slot C2's recorded prior R resolves down to R");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-4: spawn-failed child with ONLY session.created is not skipped", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc4_root";
  const C1 = "run_b328_rc4_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc4-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
      withSessionCreated: true, quietElapsed: true,
    });
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    seedLineageSlot(dir, repo, R, C1);

    const fromC1 = await continueRun({
      parentRunId: C1, prompt: "continue the spawn-failed child with a session",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(fromC1.accepted, true, JSON.stringify(fromC1));
    const routing1 = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing1.priorRunId, C1, "session.created alone keeps the child as prior: not skipped");

    seedLineageSlot(dir, repo, R, C1);
    const fromR = await continueRun({
      parentRunId: R, prompt: "continue root while slot names session-bound spawn-failed C1",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(fromR.accepted, true, JSON.stringify(fromR));
    assert.equal(calls.length, 2);
    const args2 = calls[1].args;
    const routing2 = JSON.parse(args2[args2.indexOf("--session-reuse-json") + 1]);
    assert.equal(routing2.priorRunId, C1, "slot names session-bound C1: not skipped");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-4b: spawn-failed child with ONLY run.provider_session_bound is not skipped", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc4b_root";
  const C1 = "run_b328_rc4b_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc4b-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
      withProviderSessionBound: true, quietElapsed: true,
    });
    seedLineageSlot(dir, repo, R, C1);

    const baseInput = {
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    // Not skipped: the child itself is selected as prior and then fails the existing
    // session check (no session.created) — a skip to R would have accepted with R.
    const fromC1 = await continueRun({ ...baseInput, parentRunId: C1, prompt: "continue bound child" });
    assert.equal(fromC1.accepted, false);
    assert.equal(fromC1.rejectionReason, "no_provider_session");
    const fromR = await continueRun({ ...baseInput, parentRunId: R, prompt: "continue root via bound slot" });
    assert.equal(fromR.accepted, false);
    assert.equal(fromR.rejectionReason, "no_provider_session");
    assert.equal(calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-4c: a child with session.created that failed later (not spawn phase) is not skipped", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc4c_root";
  const C1 = "run_b328_rc4c_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc4c-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
      withSessionCreated: true, errorPhase: "provider", failureReason: "backend_error",
      quietElapsed: true,
    });
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    seedLineageSlot(dir, repo, R, C1);

    const fromC1 = await continueRun({
      parentRunId: C1, prompt: "continue the later-failed child",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(fromC1.accepted, true, JSON.stringify(fromC1));
    const routing1 = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing1.priorRunId, C1, "C1 has its own session: not skipped");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-5: missing/duplicated first-event fact or another root keeps no_provider_session", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc5_root";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc5-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    const variants = [
      { childId: "run_b328_rc5_no_fact", opts: { withContinuationFact: false } },
      { childId: "run_b328_rc5_late_fact", opts: { continuationFactFirst: false } },
      { childId: "run_b328_rc5_dup_fact", opts: { duplicateContinuationFact: true } },
      {
        childId: "run_b328_rc5_other_root",
        opts: { continuationFactOverrides: { rootRunId: "run_b328_other_root" } },
      },
      { childId: "run_b328_rc5_no_prior", opts: { withPriorRunId: false } },
    ];
    const baseInput = {
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    for (const variant of variants) {
      await seedSpawnFailedContinuation({
        runDir: dir, runId: variant.childId, parentRunId: R, rootRunId: R, cwd: repo,
        worktreePath: parent.wt, worktreeBranch: `wao/${variant.childId}`, baseCommit: parent.base,
        quietElapsed: true,
        ...variant.opts,
      });
      const direct = await continueRun({
        ...baseInput, parentRunId: variant.childId, prompt: "continue invalid child",
      });
      assert.equal(direct.accepted, false, `${variant.childId}: refused`);
      assert.equal(direct.rejectionReason, "no_provider_session",
        `${variant.childId}: missing/duplicated/inconsistent edge keeps today's refusal`);
      seedLineageSlot(dir, repo, R, variant.childId);
      const viaRoot = await continueRun({
        ...baseInput, parentRunId: R, prompt: "continue root through invalid slot",
      });
      assert.equal(viaRoot.accepted, false, `${variant.childId}: slot path refused`);
      assert.equal(viaRoot.rejectionReason, "no_provider_session",
        `${variant.childId}: slot path keeps no_provider_session`);
    }
    assert.equal(calls.length, 0, "zero spawns on every refusal");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-6: spawn-failed C2 resumes its recorded actual prior C1, not delivery parent R", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc6_root";
  const C1 = "run_b328_rc6_child1";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc6-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    // C1: completed continuation of R (with its own session; its slot prior was R).
    const c1 = new JsonlTranscript(join(dir, `${C1}.jsonl`), { runId: C1, agentId: "coder_hq" });
    await c1.append("run.background_submitted", {
      background: true, cwd: repo, deliveryRequested: true,
      continuation: true, parentRunId: R, rootRunId: R,
    });
    await c1.transitionState(null, "pending", "background_spawned");
    await c1.append("run.session_reuse", {
      mode: "run_lineage", turn: "resume", rootRunId: R, priorRunId: R,
    });
    await c1.append("run.started", {
      backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: `wao/${C1}`,
      delivery: { mode: "git_commit_v1", baseCommit: parent.base, allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
    });
    await c1.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-c1", serveUrl: null });
    await c1.transitionState("pending", "completed", "done");
    await c1.append("run.cleanup_done", {});
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    seedLineageSlot(dir, repo, R, C1);

    // Continue from R while slot names C1 → C2 really resumes C1's session.
    const c2 = await continueRun({
      parentRunId: R, prompt: "continue root again while slot names C1",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(c2.accepted, true, JSON.stringify(c2));
    const routingC2 = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routingC2.priorRunId, C1, "C2 resumes C1's session, not R's");
    const c2Events = await readTranscript(c2.transcriptPath);
    const c2Reuse = findLatest(c2Events, "run.session_reuse");
    assert.equal(c2Reuse.rootRunId, R);
    assert.equal(c2Reuse.priorRunId, C1, "child records actual resume prior, not delivery parent R");

    // C2 spawn-fails in production shape (text after continueRun wrote its head facts).
    const c2Writer = new JsonlTranscript(c2.transcriptPath, {
      runId: c2.runId, agentId: "coder_hq", initialSeq: c2Events.at(-1)?.seq ?? 0,
    });
    await c2Writer.append("run.started", {
      backend: "claude-code", cwd: repo, worktreePath: parent.wt, worktreeBranch: `wao/${c2.runId}`,
      delivery: { mode: "git_commit_v1", baseCommit: parent.base, allowedPaths: ["src", "keep.txt"], verificationCommands: ["node --test"] },
    });
    await c2Writer.append("prompt.sent", { prompt: "continue root again while slot names C1" });
    await c2Writer.append("run.error", { phase: "spawn", error: "zcode session/resume timed out after 60000ms" });
    await c2Writer.transitionState("pending", "failed", "spawn_error");
    // No cleanup_done on early exit (cannot prove the worker is gone); let the
    // quiet window elapse by backdating the recorded event timestamps.
    backdateTranscript(c2.transcriptPath, new Date(Date.now() - 10 * 60 * 1000).toISOString());

    const next = await continueRun({
      parentRunId: c2.runId, prompt: "continue after C2 spawn failed",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(next.accepted, true, JSON.stringify(next));
    assert.equal(calls.length, 2);
    const args2 = calls[1].args;
    const routingNext = JSON.parse(args2[args2.indexOf("--session-reuse-json") + 1]);
    assert.equal(routingNext.priorRunId, C1, "next continuation resumes C1, not R");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-7: delivery lineage spawn-failed child is busy until the quiet window, then resumes root", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc7_root";
  const C1 = "run_b328_rc7_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc7-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
    });
    // Production shape: spawn-failed early exit writes NO run.cleanup_done.
    const c1Events = await readTranscript(join(dir, `${C1}.jsonl`));
    assert.equal(findLatest(c1Events, "run.cleanup_done"), undefined,
      "spawn-failed fixture has no cleanup_done");
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    seedLineageSlot(dir, repo, R, C1);
    const input = {
      parentRunId: C1, prompt: "continue delivery child immediately after spawn failure",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const blocked = await continueRun(input);
    assert.equal(blocked.accepted, false, JSON.stringify(blocked));
    assert.equal(blocked.rejectionReason, "busy", "no cleanup_done yet and quiet window has not elapsed");
    assert.equal(calls.length, 0);

    backdateTranscript(join(dir, `${C1}.jsonl`), new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const accepted = await continueRun(input);
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    assert.equal(calls.length, 1);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.priorRunId, R, "after the quiet window the child resolves to root R");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("b328-RC-8: slot owner cleanup gate still runs before walking; quiet window settles it", async () => {
  const repo = makeRepo();
  const R = "run_b328_rc8_root";
  const C1 = "run_b328_rc8_child";
  const parent = buildCommittedParent(repo, R);
  const dir = mkdtempSync(join(tmpdir(), "wao-b328-rc8-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    await seedParent({
      runDir: dir, runId: R, agentId: "coder_hq", cwd: repo,
      worktreePath: parent.wt, worktreeBranch: parent.branch, baseCommit: parent.base,
      deliveryCommit: parent.deliveryCommit, allowedPaths: ["src", "keep.txt"],
    });
    await seedSpawnFailedContinuation({
      runDir: dir, runId: C1, parentRunId: R, rootRunId: R, cwd: repo,
      worktreePath: parent.wt, worktreeBranch: `wao/${C1}`, baseCommit: parent.base,
    });
    seedLineageSlot(dir, repo, R, C1);
    prepareContinuationWorktree(parent.wt, {
      parentRunId: R, childRunId: C1, baseCommit: parent.base, deliveryCommit: parent.deliveryCommit,
    });
    const input = {
      parentRunId: R, prompt: "continue root while slot owner is fresh",
      runDir: dir, registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      authorizedWorkspaceRoot: repo, leadSession: "s",
      spawnFn: fakeSpawn, skipCredentialCheck: true,
      backendFor: () => ({ supportsSessionReuse: true }),
    };
    const blocked = await continueRun(input);
    assert.equal(blocked.accepted, false, JSON.stringify(blocked));
    assert.equal(blocked.rejectionReason, "busy", "requested prior (slot owner) cleanup gate runs before walking");
    assert.equal(calls.length, 0);
    backdateTranscript(join(dir, `${C1}.jsonl`), new Date(Date.now() - 10 * 60 * 1000).toISOString());
    const accepted = await continueRun(input);
    assert.equal(accepted.accepted, true, JSON.stringify(accepted));
    assert.equal(calls.length, 1);
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.priorRunId, R);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});