// test/application/leadWorkspaceCloneReclaim.test.js
//
// 第 204 批（TD-310）：`wao worktree reclaim` 的 leadWorkspaceClones 面（与会审谱系克隆
// lineageClones 平行）——直接扫 `<runDir>/.lead-workspace/clones/`，空闲、干净、无独有
// 提交才进回收项；apply 在对应槽锁内重核再删；删掉当前代克隆后，同一代下一轮会因"记录
// 在、目录不在"在原路径重建，会话照常续接。
//
// 覆盖：
//   R1 计划：空闲干净的克隆进回收项（带槽记录与最后使用时刻）；
//   R2 保留原因闭集：脏、独有提交、在跑、最近使用、没有可证明的最后使用；
//   R3 apply + 下一轮在原路径重建并续接（真实 dispatchRun → runner → 假后端）；
//   R4 apply 重核：计划之后变脏 / 槽被新认领 → 跳过；变干净后再 apply 才删；
//   R5 找不到槽按无槽处理（扫目录的回收面能清掉孤儿克隆）；
//   R6 目录已不在 / 名字不合形状 → 具名跳过；
//   R7 克隆根是联接点 → 整面保留；
//   R8 计划之后同键派发在原路径重建了克隆 → 两次 apply 都 ownership_changed 跳过；
//   R9 克隆 HEAD 出计划前就与槽记录不同 → 按计划记下的实际 HEAD 核对，可回收。
//
// 时间用注入的 now 造"最后一次使用已超过 24 小时"（不等待真实时间）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { dispatchRun } from "../../src/application/runDispatch.js";
import {
  applyLeadWorkspaceCloneReclaim,
  leadWorkspaceClonePath,
  LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS,
  planLeadWorkspaceCloneReclaim,
  prepareLeadWorkspaceClone,
} from "../../src/application/leadWorkspaceClone.js";
import { createReuseStore, deriveReuseKeyHash, resolveReuseTurn } from "../../src/application/sessionReuse.js";
import { createReadOnlyClone } from "../../src/isolation.js";
import { runMain } from "../../src/backgroundRunner.js";
import { readTranscript } from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";

delete process.env.WAO_IN_WORKER;
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

const rm = (dir) => rmSync(dir, { recursive: true, force: true });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
const DAY = 24 * 60 * 60 * 1000;

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "wao-lwr-repo-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "T");
  writeFileSync(join(root, "a.txt"), "one\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return root;
}

/** 写一条运行转录（合成 JSONL：可控 ts 造"最后一次使用已过 24 小时"）。 */
function writeRunTranscript(runDir, {
  runId, worktreePath = null, cwd = null, ts, terminal = "completed", stopVerified = true,
}) {
  const events = [
    { type: "run.started", runId, backend: "claude-code", ...(cwd ? { cwd } : {}), ...(worktreePath ? { worktreePath } : {}), ts },
    { type: "session.created", runId, backend: "claude-code", backendSessionId: `native-${runId}`, ts },
  ];
  if (terminal) {
    events.push({ type: "run.state_change", runId, to: terminal, reason: "seed", ts });
    if (stopVerified) events.push({ type: "run.stop_verified", runId, outcome: "verified", ts });
  } else {
    events.push({ type: "run.state_change", runId, to: "running", reason: "seed", ts });
  }
  const path = resolveTranscriptPath(runDir, runId);
  writeFileSync(path, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
  return path;
}

/** 在 runDir 里造一棵 slot 引用的克隆（epoch 0）+ 槽记录；返回槽键与克隆路径。 */
async function makeClonedSlot({
  runDir, repo, runId = "run_lwr_a", updatedAt, sourceHead = null, leadSession = null,
}) {
  const store = createReuseStore(runDir);
  const identity = {
    leadSession: leadSession ?? `lead-lwr-${runId}`, workspace: repo, agentId: "researcher", tree: "lead_workspace_clone",
  };
  const keyHash = deriveReuseKeyHash(identity);
  await store.writeEntry(keyHash, { runId, updatedAt });
  const prepared = await prepareLeadWorkspaceClone({
    runDir, runId, sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: store, now: updatedAt,
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  return { store, keyHash, clonePath: prepared.path, sourceHead: sourceHead ?? prepared.targetSha };
}

// ===== R1 计划：空闲干净的克隆进回收项 =====

test("LWC-R1: 计划把空闲、干净、无独有提交的克隆列进回收项（带槽键/最后使用/代数）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-plan-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();
    const { keyHash, clonePath } = await makeClonedSlot({ runDir, repo, updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, { runId: "run_lwr_a", worktreePath: clonePath, ts: oldTs });
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => now });
    assert.equal(plan.reclaim, 1);
    assert.equal(plan.keep, 0);
    assert.deepEqual(plan.items.map((i) => [i.action, i.reason, i.epoch]), [["reclaim", "idle", 0]]);
    const item = plan.items[0];
    assert.equal(item.keyHash, keyHash, "带完整槽键");
    assert.equal(item.cloneName, `lw-${keyHash.slice(0, 16)}-e0`);
    assert.equal(item.pendingRecord, false, "当前代的记录不是待回收记录");
    assert.equal(item.lastUsedAt, Date.parse(oldTs));
    assert.equal(item.runId, "run_lwr_a");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== R2 保留原因闭集 =====

test("LWC-R2: 脏 / 独有提交 / 在跑 / 最近使用 / 无法证明最后使用 → 都保留并给闭集原因", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-keep-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();

    // dirty：空闲但工作区有未跟踪文件
    const dirty = await makeClonedSlot({ runDir, repo, runId: "run_lwr_dirty", updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, { runId: "run_lwr_dirty", worktreePath: dirty.clonePath, ts: oldTs });
    writeFileSync(join(dirty.clonePath, "scratch.txt"), "x\n", "utf8");

    // unique commits：克隆侧分支上的提交，HEAD 不动
    const unique = await makeClonedSlot({ runDir, repo, runId: "run_lwr_unique", updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, { runId: "run_lwr_unique", worktreePath: unique.clonePath, ts: oldTs });
    git(unique.clonePath, "config", "user.email", "t@t.t");
    git(unique.clonePath, "config", "user.name", "T");
    git(unique.clonePath, "checkout", "-q", "-b", "poison");
    git(unique.clonePath, "commit", "-q", "--allow-empty", "-m", "unique");
    git(unique.clonePath, "checkout", "-q", `wao/${unique.clonePath.split(/[\\/]/).pop()}`);

    // in use：非终态运行
    const inUse = await makeClonedSlot({ runDir, repo, runId: "run_lwr_alive", updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, { runId: "run_lwr_alive", worktreePath: inUse.clonePath, ts: oldTs, terminal: null });

    // recently used：最后使用 1 小时前
    const recent = await makeClonedSlot({ runDir, repo, runId: "run_lwr_recent", updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, {
      runId: "run_lwr_recent", worktreePath: recent.clonePath, ts: new Date(now - 60 * 60 * 1000).toISOString(),
    });

    // last use unknown：无槽、也没有任何运行用过它 → 没有可证明的"最后一次使用结束"
    const unknownName = "lw-0123456789abcdef-e0";
    const unknownPath = join(runDir, ".lead-workspace", "clones", unknownName);
    await createReadOnlyClone(repo, unknownName, { destPath: unknownPath, branchName: `wao/${unknownName}` });
    const unknown = { clonePath: unknownPath };

    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => now });
    const byName = new Map(plan.items.map((i) => [i.cloneName, i]));
    const nameOf = (p) => p.clonePath.split(/[\\/]/).pop();
    assert.deepEqual([byName.get(nameOf(dirty)).action, byName.get(nameOf(dirty)).reason], ["keep", "clone_dirty"]);
    assert.deepEqual([byName.get(nameOf(unique)).action, byName.get(nameOf(unique)).reason], ["keep", "unique_commits"]);
    assert.deepEqual([byName.get(nameOf(inUse)).action, byName.get(nameOf(inUse)).reason], ["keep", "in_use"]);
    assert.deepEqual([byName.get(nameOf(recent)).action, byName.get(nameOf(recent)).reason], ["keep", "recently_used"]);
    assert.deepEqual([byName.get(nameOf(unknown)).action, byName.get(nameOf(unknown)).reason], ["keep", "last_use_unknown"]);
    assert.equal(plan.reclaim, 0);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== R3 apply + 下一轮在原路径重建并续接 =====

/** 本地假后端：会话 id = 路由的 opaque uuid（可续接）。 */
class FakeBackend {
  supportsRoleContract = true;
  supportsSessionReuse = true;
  supportsInFlightCorrection = true;
  resumeKeepsSessionInstructions = true;
  replayByRespawn = true;
  constructor(state) { this.state = state; }
  validateAgentPolicy() {}
  sessionReuseUnavailableReason() { return null; }
  canResumeWithRecoveredSessionId() { return true; }
  async spawn(agent, task) {
    const n = this.state.spawns.length + 1;
    const routing = task.sessionReuse ?? null;
    this.state.spawns.push({ n, cwd: agent.cwd, head: git(agent.cwd, "rev-parse", "HEAD"), routing });
    return {
      backend: "process",
      backendSessionId: routing?.opaqueUuid ?? `proc_${9000 + n}`,
      messageId: `m${n}`,
      admittedSeq: n,
      ...(routing?.opaqueUuid ? { providerSessionId: () => routing.opaqueUuid } : {}),
      async *events() {
        yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "done\n" }] };
        yield { kind: "done", reason: "completed" };
      },
      abort: async () => {},
      isAlive: () => false,
    };
  }
}

async function withDispatch(fn) {
  const repo = makeRepo();
  const base = mkdtempSync(join(tmpdir(), "wao-lwr-disp-"));
  const runDir = join(base, "runs");
  const registryPath = join(base, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    agents: {
      researcher: {
        backend: "claude-code", binary: "fake-claude", cwd: repo,
        model: { id: "model-lw" }, sessionReuse: "lead_workspace",
      },
    },
  }), "utf8");
  const state = { spawns: [] };
  const backend = new FakeBackend(state);
  const runners = [];
  const ctx = { repo, base, runDir, registryPath, state, backend, runners };
  ctx.dispatch = async () => {
    const launches = [];
    const spawnFn = (_exec, args) => {
      const stdin = new PassThrough();
      launches.push({ args, stdin });
      return { stdin, pid: 7000 + launches.length, unref() {}, kill() {}, on() {}, once() {} };
    };
    const result = await dispatchRun({
      agentId: "researcher", prompt: "survey", registryPath, runDir, cwd: repo, readOnly: true,
      skipCredentialCheck: true, userEnvReader: async () => undefined, leadSession: "lead-lwr",
      spawnFn,
    });
    assert.equal(result.accepted, true, JSON.stringify(result));
    const launch = launches[0];
    runners.push(runMain(launch.args.slice(1), {
      stdin: launch.stdin, stdout: { write() {} }, backendFor: () => backend,
    }).catch(() => null));
    return result;
  };
  ctx.settle = async () => { await Promise.all(runners.splice(0)); };
  ctx.slot = () => {
    const dir = join(runDir, ".session-reuse");
    const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
    assert.equal(names.length, 1);
    return {
      keyHash: names[0].replace(/\.json$/, ""),
      entry: JSON.parse(readFileSync(join(dir, names[0]), "utf8")),
    };
  };
  try {
    return await fn(ctx);
  } finally {
    await Promise.allSettled(runners.splice(0));
    rm(repo);
    rm(base);
  }
}

test("LWC-R3: 回收当前代空闲克隆后，下一轮在原路径重建并照常续接（同一 cwd）", async () => {
  await withDispatch(async (ctx) => {
    const r1 = await ctx.dispatch();
    await ctx.settle();
    const { keyHash, entry } = ctx.slot();
    const derived = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    assert.equal(existsSync(derived.path), true);
    const recordedHead = entry.clone.head;
    assert.equal(git(derived.path, "rev-parse", "HEAD"), recordedHead);

    // 计划 + apply（把时钟推到 24h 之后）。
    const later = Date.now() + 2 * DAY;
    const plan = await planLeadWorkspaceCloneReclaim({ runDir: ctx.runDir, now: () => later });
    const item = plan.items.find((i) => i.cloneName === derived.name);
    assert.deepEqual([item.action, item.reason], ["reclaim", "idle"]);
    const applied = await applyLeadWorkspaceCloneReclaim({ runDir: ctx.runDir, item, now: () => later });
    assert.deepEqual(applied, { outcome: "deleted" });
    assert.equal(existsSync(derived.path), false, "空闲克隆已回收");
    const after = ctx.slot().entry;
    assert.deepEqual(after.clone, { head: recordedHead }, "当前代的 clone 记录不清（下一轮在原路径重建）");

    // 下一轮：记录在、目录不在 → 同路径重建，实际派发 turn:resume。
    await ctx.dispatch();
    await ctx.settle();
    const spawn2 = ctx.state.spawns[1];
    assert.equal(spawn2.cwd, derived.path, "在原路径重建（同一 cwd）");
    assert.equal(spawn2.routing.turn, "resume", "会话照常续接");
    assert.equal(spawn2.routing.priorRunId, r1.runId);
    assert.equal(existsSync(derived.path), true);
    assert.equal(ctx.slot().entry.clone.head, spawn2.head, "槽里的检出 SHA 更新到本轮目标");
  });
});

// ===== R4 apply 重核 =====

test("LWC-R4: apply 锁内重核：计划之后变脏 → 跳过；槽被新认领（更新时间变新）→ 跳过；恢复后能删", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-apply-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();
    const { store, keyHash, clonePath } = await makeClonedSlot({ runDir, repo, updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, { runId: "run_lwr_apply", worktreePath: clonePath, ts: oldTs });
    const later = now + 2 * DAY;
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => later });
    const item = plan.items.find((i) => i.action === "reclaim");
    assert.ok(item);

    // 计划之后变脏 → apply 跳过，目录保留。
    writeFileSync(join(clonePath, "late.txt"), "x\n", "utf8");
    const dirtySkip = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
    assert.deepEqual(dirtySkip, { outcome: "skipped", reason: "clone_dirty" });
    assert.equal(existsSync(clonePath), true);
    rm(join(clonePath, "late.txt"));

    // 计划之后槽被新认领（updatedAt 变新）→ 最近使用，跳过。
    const claimed = await store.readEntry(keyHash);
    await store.writeEntry(keyHash, { ...claimed, updatedAt: later - 60_000 });
    const recentSkip = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
    assert.deepEqual(recentSkip, { outcome: "skipped", reason: "recently_used" });
    assert.equal(existsSync(clonePath), true);

    // 槽恢复成旧更新时间 + 克隆干净 → 删。
    await store.writeEntry(keyHash, claimed);
    const deleted = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(existsSync(clonePath), false);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== R5 找不到槽按无槽处理 =====

test("LWC-R5: 没有槽的克隆也能被扫目录的回收面处置（计划 keyHash=null，apply 按前缀加锁后删）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-slotless-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();
    const name = "lw-deadbeefdeadbeef-e0";
    const clonePath = join(runDir, ".lead-workspace", "clones", name);
    (await import("node:fs")).mkdirSync(join(runDir, ".lead-workspace", "clones"), { recursive: true });
    await createReadOnlyClone(repo, name, { destPath: clonePath, branchName: `wao/${name}` });
    writeRunTranscript(runDir, { runId: "run_lwr_orphan", worktreePath: clonePath, ts: oldTs });
    const later = now + 2 * DAY;
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => later });
    const item = plan.items.find((i) => i.cloneName === name);
    assert.deepEqual([item.action, item.reason, item.keyHash], ["reclaim", "idle", null]);
    const applied = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
    assert.deepEqual(applied, { outcome: "deleted" });
    assert.equal(existsSync(clonePath), false);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== R6 具名跳过 =====

test("LWC-R6: 目录已不在 → already_gone；名字不合形状 → bad_item", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-skip-"));
  const repo = makeRepo();
  try {
    const gone = await applyLeadWorkspaceCloneReclaim({
      runDir, item: { cloneName: "lw-0011223344556677-e0" },
    });
    assert.deepEqual(gone, { outcome: "skipped", reason: "already_gone" });
    const bad = await applyLeadWorkspaceCloneReclaim({ runDir, item: { cloneName: "lw-adopted" } });
    assert.deepEqual(bad, { outcome: "skipped", reason: "bad_item" });
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== R7 克隆根是链接 → 整面保留 =====

test("LWC-R7: 克隆根被换成联接点 → 计划整面保留（clones_root_link），绝不顺着链接删东西", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-link-"));
  const outside = mkdtempSync(join(tmpdir(), "wao-lwr-link-out-"));
  try {
    const root = join(runDir, ".lead-workspace");
    rmSync(root, { recursive: true, force: true });
    writeFileSync(join(outside, "keep.txt"), "x\n", "utf8");
    (await import("node:fs")).mkdirSync(join(outside, "clones"), { recursive: true });
    // Windows 目录联接（junction）不需要管理员权限；非 Windows 用符号链接。
    (await import("node:fs")).symlinkSync(outside, root, process.platform === "win32" ? "junction" : "dir");
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => Date.now() + 2 * DAY });
    assert.deepEqual(plan.items.map((i) => [i.action, i.reason]), [["keep", "clones_root_link"]]);
    assert.deepEqual(readdirSync(outside).sort(), ["clones", "keep.txt"], "链接目标里的东西原样");
  } finally {
    rm(runDir);
    rm(outside);
  }
});

// ===== sol 新 #3：回收 apply 锁内重枚举、认领变了就跳过 =====

test("LWC-R8: 计划之后同键派发在原路径重建了克隆 → 两次 apply 都 ownership_changed 跳过，新克隆不被删", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-interleave-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();
    const leadSession = "lead-lwr-run_r8_a";
    const built = await makeClonedSlot({
      runDir, repo, runId: "run_r8_a", updatedAt: now - 2 * DAY, leadSession,
    });
    const { store, keyHash, clonePath } = built;
    const name = clonePath.split(/[\\/]/).pop();
    writeRunTranscript(runDir, { runId: "run_r8_a", worktreePath: clonePath, ts: oldTs });
    const later = now + 2 * DAY;
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => later });
    const item = plan.items.find((i) => i.cloneName === name);
    assert.deepEqual([item.action, item.reason], ["reclaim", "idle"], "计划时是空闲可回收的");
    const plannedHead = item.recordedHead;
    assert.equal(plannedHead, git(clonePath, "rev-parse", "HEAD"));

    // 同键派发（源仓前进后在同一路径重建克隆）：新目录、新 HEAD，槽改记新 SHA。
    writeFileSync(join(repo, "a.txt"), "two\n", "utf8");
    git(repo, "commit", "-q", "-am", "next");
    const sha2 = git(repo, "rev-parse", "HEAD");
    rm(clonePath);
    const next = await resolveReuseTurn({
      runDir,
      runId: "run_r8_b",
      leadSession,
      workspace: repo,
      agentId: "researcher",
      tree: "lead_workspace_clone",
      reuseStore: store,
    });
    assert.equal(next.kind, "resume");
    const prepared = await prepareLeadWorkspaceClone({
      runDir, runId: "run_r8_b", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: store,
    });
    assert.equal(prepared.ok, true, JSON.stringify(prepared));
    assert.equal(git(clonePath, "rev-parse", "HEAD"), sha2, "派发已在原路径重建了克隆");

    // 两个陈旧计划的回收 apply：锁内重枚举发现认领/HEAD 已变 → 都跳过。
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const applied = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
      assert.deepEqual(applied, { outcome: "skipped", reason: "ownership_changed" }, `第 ${attempt} 次 apply 跳过`);
      assert.equal(existsSync(clonePath), true, `第 ${attempt} 次 apply 后新克隆仍在`);
      assert.equal(git(clonePath, "rev-parse", "HEAD"), sha2, "新克隆的 HEAD 未被改动");
    }

    // 对照：用新状态重新计划，回收项才指向新克隆并可正常删除。
    const replanned = await planLeadWorkspaceCloneReclaim({ runDir, now: () => later });
    const freshItem = replanned.items.find((i) => i.cloneName === name);
    assert.deepEqual([freshItem.action, freshItem.reason], ["reclaim", "idle"]);
    assert.equal(freshItem.recordedHead, sha2);
    const deleted = await applyLeadWorkspaceCloneReclaim({ runDir, item: freshItem, now: () => later });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(existsSync(clonePath), false);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

test("LWC-R9: 克隆 HEAD 在出计划前就与槽记录不同（对齐后、写槽前退出）→ 计划与 apply 同一判据，可回收；批准之后再变才跳过", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-drift-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();
    const { clonePath } = await makeClonedSlot({ runDir, repo, runId: "run_r9_a", updatedAt: now - 2 * DAY });
    const name = clonePath.split(/[\\/]/).pop();
    const sha1 = git(clonePath, "rev-parse", "HEAD");
    writeRunTranscript(runDir, { runId: "run_r9_a", worktreePath: clonePath, ts: oldTs });

    // 模拟"同代对齐完成、写槽前退出"：克隆已在源仓的新提交上，槽仍记旧 SHA。
    writeFileSync(join(repo, "a.txt"), "two\n", "utf8");
    git(repo, "commit", "-q", "-am", "next");
    const sha2 = git(repo, "rev-parse", "HEAD");
    git(clonePath, "fetch", "-q", "origin", "main");
    git(clonePath, "checkout", "-q", "-B", `wao/${name}`, "FETCH_HEAD");
    assert.equal(git(clonePath, "rev-parse", "HEAD"), sha2);

    const later = now + 2 * DAY;
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => later });
    const item = plan.items.find((i) => i.cloneName === name);
    assert.deepEqual([item.action, item.reason], ["reclaim", "idle"]);
    assert.equal(item.recordedHead, sha1, "槽记录仍是旧 SHA");
    assert.equal(item.cloneHead, sha2, "计划记下克隆实际 HEAD");

    // 批准之后克隆又被动过 → 跳过。
    git(clonePath, "checkout", "-q", "-B", `wao/${name}`, sha1);
    const moved = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
    assert.deepEqual(moved, { outcome: "skipped", reason: "ownership_changed" });
    assert.equal(existsSync(clonePath), true);

    // 恢复到计划时的样子 → 同一份计划能删（以前这里会永远 ownership_changed）。
    git(clonePath, "checkout", "-q", "-B", `wao/${name}`, sha2);
    const deleted = await applyLeadWorkspaceCloneReclaim({ runDir, item, now: () => later });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(existsSync(clonePath), false);
  } finally {
    rm(runDir);
    rm(repo);
  }
});
