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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { dispatchRun } from "../../src/application/runDispatch.js";
import { readRegistryAttempt } from "../../src/registry.js";
import {
  applyLeadWorkspaceCloneReclaim,
  applyStandaloneSlotReclaim,
  leadWorkspaceClonePath,
  LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS,
  planLeadWorkspaceCloneReclaim,
  planStandaloneSlotReclaim,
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

test("LWC-R2b: 别的未终态运行以克隆子目录为 cwd → 计划之后起的 apply 跳过、重出计划保留（占用门）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwr-occupied-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS - 60_000).toISOString();
    const own = await makeClonedSlot({ runDir, repo, runId: "run_lwr_a", updatedAt: now - 2 * DAY });
    writeRunTranscript(runDir, { runId: "run_lwr_a", worktreePath: own.clonePath, ts: oldTs });
    const before = await planLeadWorkspaceCloneReclaim({ runDir, now: () => now });
    assert.deepEqual(before.items.map((i) => i.action), ["reclaim"]);

    writeRunTranscript(runDir, { runId: "run_lwr_other", cwd: join(own.clonePath, "sub"), ts: oldTs, terminal: null });
    const applied = await applyLeadWorkspaceCloneReclaim({ runDir, item: before.items[0], now: () => now });
    assert.deepEqual(applied, { outcome: "skipped", reason: "in_use" });
    assert.equal(existsSync(own.clonePath), true);
    const after = await planLeadWorkspaceCloneReclaim({ runDir, now: () => now });
    assert.deepEqual(after.items.map((i) => [i.action, i.reason]), [["keep", "in_use"]]);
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
      agentId: "researcher", prompt: "survey", registryPath, registry: (await readRegistryAttempt(registryPath)).registry, runDir, cwd: repo, readOnly: true,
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

// ============================================================================
// 第 256 批：独立复用槽文件（`.session-reuse/` 里按自己 runId 认领的那些）
//
// 共享槽忙时带 fresh 的派发认领一个键里带自己 runId 的独立槽，这个文件以前永远不删。
// 回收面只收「独立槽（条目带 standalone 标记）+ 运行终态 + 停止已核验 + 最后一次使用
// 结束 > 24h」；共享槽（没有标记 = 判不清）一个都不碰，仍在跑或判不清的保留。
// ============================================================================

const LWS_DAY = 24 * 60 * 60 * 1000;

/**
 * 写一条 `.session-reuse` 条目：standalone=true = 独立槽（键材料带 standaloneRunId），
 * false = 共享槽（键与条目都与本批之前逐字节同形，没有标记）。
 */
async function writeSlotEntry(runDir, { runId, updatedAt, standalone = true }) {
  const keyHash = deriveReuseKeyHash({
    leadSession: "lead-lws",
    workspace: "D:/proj",
    agentId: "researcher",
    ...(standalone ? { standaloneRunId: runId } : {}),
  });
  await createReuseStore(runDir).writeEntry(keyHash, {
    runId, updatedAt, ...(standalone ? { standalone: true } : {}),
  });
  return keyHash;
}

const slotPathOf = (runDir, keyHash) => join(runDir, ".session-reuse", `${keyHash}.json`);

test("LWS-256-1: 计划把独立槽（运行终态、停止已核验、空闲 > 24h）列进回收项；共享槽不进任何一项；apply 只删独立槽文件", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-plan-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const standaloneKey = await writeSlotEntry(runDir, { runId: "run_lws_256_a", updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, { runId: "run_lws_256_a", cwd: "D:/proj", ts: oldTs });
    // 共享槽：形状与独立槽一模一样，只是键与条目都没有独立标记。
    const sharedKey = await writeSlotEntry(runDir, {
      runId: "run_lws_256_shared", updatedAt: now - 2 * LWS_DAY, standalone: false,
    });
    writeRunTranscript(runDir, { runId: "run_lws_256_shared", cwd: "D:/proj", ts: oldTs });
    const sharedBefore = readFileSync(slotPathOf(runDir, sharedKey), "utf8");

    const plan = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(plan.items.map((i) => [i.action, i.reason, i.runId]), [["reclaim", "idle", "run_lws_256_a"]],
      "只有独立槽进计划，共享槽不在任何一项里");
    assert.equal(plan.reclaim, 1);
    assert.equal(plan.keep, 0);
    assert.equal(plan.items[0].keyHash, standaloneKey, "带完整槽键（apply 按同一把锁复核）");
    assert.equal(plan.items[0].lastUsedAt, Date.parse(oldTs), "记最后的可证明使用时刻");
    assert.equal(plan.items[0].updatedAt, now - 2 * LWS_DAY, "记计划时的认领时刻（apply 比对认领有没有变）");

    const applied = await applyStandaloneSlotReclaim({ runDir, item: plan.items[0], now: () => now });
    assert.deepEqual(applied, { outcome: "deleted" });
    assert.equal(existsSync(slotPathOf(runDir, standaloneKey)), false, "独立槽文件删掉");
    assert.equal(readFileSync(slotPathOf(runDir, sharedKey), "utf8"), sharedBefore, "共享槽一个字不动");
  } finally {
    rm(runDir);
  }
});

test("LWS-256-2: 在跑 / 停止未核验 / 最近使用 / 转录缺失 → 都保留并给闭集原因；keep 项误 apply 也不删", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-keep-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const aliveKey = await writeSlotEntry(runDir, { runId: "run_lws_256_alive", updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, { runId: "run_lws_256_alive", cwd: "D:/proj", ts: oldTs, terminal: null });
    const unverifiedKey = await writeSlotEntry(runDir, { runId: "run_lws_256_unverified", updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, {
      runId: "run_lws_256_unverified", cwd: "D:/proj", ts: oldTs, terminal: "completed", stopVerified: false,
    });
    const recentKey = await writeSlotEntry(runDir, { runId: "run_lws_256_recent", updatedAt: now - 1_000 });
    writeRunTranscript(runDir, { runId: "run_lws_256_recent", cwd: "D:/proj", ts: oldTs });
    const ghostKey = await writeSlotEntry(runDir, { runId: "run_lws_256_ghost", updatedAt: now - 2 * LWS_DAY });

    const plan = await planStandaloneSlotReclaim({ runDir, now: () => now });
    const byRun = new Map(plan.items.map((i) => [i.runId, i]));
    assert.deepEqual([byRun.get("run_lws_256_alive").action, byRun.get("run_lws_256_alive").reason], ["keep", "non_terminal"]);
    assert.deepEqual([byRun.get("run_lws_256_unverified").action, byRun.get("run_lws_256_unverified").reason], ["keep", "stop_unverified"]);
    assert.deepEqual([byRun.get("run_lws_256_recent").action, byRun.get("run_lws_256_recent").reason], ["keep", "recently_used"]);
    assert.deepEqual([byRun.get("run_lws_256_ghost").action, byRun.get("run_lws_256_ghost").reason], ["keep", "last_use_unknown"]);
    assert.equal(plan.reclaim, 0);
    assert.equal(plan.keep, 4);

    const nope = await applyStandaloneSlotReclaim({ runDir, item: byRun.get("run_lws_256_alive"), now: () => now });
    assert.deepEqual(nope, { outcome: "skipped", reason: "non_terminal" }, "apply 按磁盘现状重核同一组条件");
    for (const keyHash of [aliveKey, unverifiedKey, recentKey, ghostKey]) {
      assert.equal(existsSync(slotPathOf(runDir, keyHash)), true, "保留项的文件都在");
    }
  } finally {
    rm(runDir);
  }
});

test("LWS-256-3: apply 锁内重核——计划后被重新认领 → ownership_changed；标记没了 → not_standalone；槽不在 → already_gone；恢复条件后才删", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-apply-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_recheck";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    const transcriptPath = writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    const later = now + 2 * LWS_DAY;
    const store = createReuseStore(runDir);
    const plan = await planStandaloneSlotReclaim({ runDir, now: () => later });
    const item = plan.items.find((i) => i.action === "reclaim");
    assert.ok(item, JSON.stringify(plan.items));

    // 计划之后同一单又认领了一次（重试）→ 认领记录变了，跳过。
    await store.writeEntry(keyHash, { runId, updatedAt: later - 1_000, standalone: true });
    const reclaimed = await applyStandaloneSlotReclaim({ runDir, item, now: () => later });
    assert.deepEqual(reclaimed, { outcome: "skipped", reason: "ownership_changed" });

    // 标记消失（条目成了共享槽形态）→ 绝不删。
    await store.writeEntry(keyHash, { runId, updatedAt: item.updatedAt });
    const shared = await applyStandaloneSlotReclaim({ runDir, item, now: () => later });
    assert.deepEqual(shared, { outcome: "skipped", reason: "not_standalone" });

    // 转录缺失 → 判不出终态，保留。
    rm(transcriptPath);
    await store.writeEntry(keyHash, { runId, updatedAt: item.updatedAt, standalone: true });
    const ghost = await applyStandaloneSlotReclaim({ runDir, item, now: () => later });
    assert.deepEqual(ghost, { outcome: "skipped", reason: "last_use_unknown" });

    // 条件恢复（转录还在、认领未变、空闲）→ 删掉；再 apply 就是 already_gone。
    writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    const deleted = await applyStandaloneSlotReclaim({ runDir, item, now: () => later });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), false);
    const again = await applyStandaloneSlotReclaim({ runDir, item, now: () => later });
    assert.deepEqual(again, { outcome: "skipped", reason: "already_gone" });
    // 形状不对的计划项（没有键）具名跳过。
    assert.deepEqual(await applyStandaloneSlotReclaim({ runDir, item: { runId } }), { outcome: "skipped", reason: "bad_item" });
  } finally {
    rm(runDir);
  }
});

test("LWS-256-4: 判不清一律保留——邻槽损坏（认领面看不全）/ 转录读不出，都不删", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-unclear-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_unclear";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });

    // 另一条槽坏了：认领面看不全，这时不判任何独立槽（present-but-invalid = damage）。
    const damagedPath = join(runDir, ".session-reuse", `${"f".repeat(64)}.json`);
    writeFileSync(damagedPath, JSON.stringify({ runId: "bad/id", updatedAt: now }), "utf8");
    const garbled = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(garbled.items.map((i) => [i.action, i.reason, i.runId]), [["keep", "slot_listing_incomplete", runId]]);
    assert.equal(garbled.reclaim, 0);
    rm(damagedPath);

    // 转录读不出：终态不可证（运行事实扫描报 transcript_unreadable）→ 保留。
    const boom = async () => { throw new Error("transcript unreadable"); };
    const unreadable = await planStandaloneSlotReclaim({ runDir, now: () => now, readTranscriptFn: boom });
    assert.deepEqual(unreadable.items.map((i) => [i.action, i.reason]), [["keep", "transcript_unreadable"]]);
    const item = unreadable.items[0];
    const applied = await applyStandaloneSlotReclaim({ runDir, item, now: () => now, readTranscriptFn: boom });
    assert.deepEqual(applied, { outcome: "skipped", reason: "transcript_unreadable" });
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true, "读不出就保留");
  } finally {
    rm(runDir);
  }
});

// ===== 第 256 批续修 1：槽跟着它的克隆走；孪生转录互相矛盾 = 判不清 = 保留 =====

/** 给独立槽造一棵"它的克隆"（按槽键前 16 位 + 代数推导的名字，和派发同构）。
 *  upper=true：只用大写拼写落到盘上（Windows 上与小写推导路径仍是同一棵克隆）。 */
async function makeSlotClone(runDir, repo, { keyHash, epoch = 0, dirty = false, upper = false }) {
  const key16 = keyHash.slice(0, 16);
  const name = `lw-${key16}-e${epoch}`;
  const clonesRoot = join(runDir, ".lead-workspace", "clones");
  mkdirSync(clonesRoot, { recursive: true });
  const dirName = upper ? name.toUpperCase() : name;
  const clonePath = join(clonesRoot, dirName);
  await createReadOnlyClone(repo, name, { destPath: clonePath, branchName: `wao/${name}` });
  if (dirty) writeFileSync(join(clonePath, "scratch.txt"), "x\n", "utf8");
  return { name, dirName, clonePath };
}

test("LWS-256-5: 槽跟着克隆走——克隆被保留（脏/计划说不回收/apply 没删掉）时槽也保留；克隆不存在或这一轮删掉了才删槽", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-clone-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_cloned";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    const clone = await makeSlotClone(runDir, repo, { keyHash, dirty: true });

    // 没有克隆决策可参考（直接调用）⇒ 克隆还在就判不清，保留。
    const unknown = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(unknown.items.map((i) => [i.action, i.reason]), [["keep", "clone_kept"]]);

    // 克隆面这一轮判"保留"（脏）⇒ 槽保留，理由如实记。
    const keptCloneItem = { cloneName: clone.name, action: "keep", reason: "clone_dirty" };
    const kept = await planStandaloneSlotReclaim({ runDir, now: () => now, cloneItems: [keptCloneItem] });
    assert.deepEqual(kept.items.map((i) => [i.action, i.reason]), [["keep", "clone_kept"]]);
    assert.equal(kept.reclaim, 0);

    // 克隆面这一轮判回收 ⇒ 槽可以进回收项；但 apply 时克隆还在（这一轮没删成）⇒ 槽仍保留。
    const reclaimCloneItem = { cloneName: clone.name, action: "reclaim", reason: "idle" };
    const planned = await planStandaloneSlotReclaim({ runDir, now: () => now, cloneItems: [reclaimCloneItem] });
    assert.deepEqual(planned.items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]]);
    const item = planned.items[0];
    const whileClonePresent = await applyStandaloneSlotReclaim({ runDir, item, now: () => now });
    assert.deepEqual(whileClonePresent, { outcome: "skipped", reason: "clone_kept" }, "克隆还在就不删槽");
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true);

    // 克隆这一轮真的删掉了（或早就没了）⇒ 槽照常删。
    rmSync(clone.clonePath, { recursive: true, force: true });
    const deleted = await applyStandaloneSlotReclaim({ runDir, item, now: () => now });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), false);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

test("LWS-256-6: 同一运行的孪生转录互相矛盾（一份终态一份非终态 / 终态不一致）⇒ 保留并记 twin_conflict；一致时照常回收", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-twin-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_twin";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    const flat = writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    const bucketDir = join(runDir, "projects", "wao");
    mkdirSync(bucketDir, { recursive: true });
    const bucketPath = join(bucketDir, `${runId}.jsonl`);

    // 一份终态、一份还在跑 ⇒ 判不清。
    writeFileSync(bucketPath, readFileSync(flat, "utf8").replace('"to":"completed"', '"to":"running"'), "utf8");
    const mixed = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(mixed.items.map((i) => [i.action, i.reason]), [["keep", "twin_conflict"]]);
    const mixedApply = await applyStandaloneSlotReclaim({ runDir, item: mixed.items[0], now: () => now });
    assert.deepEqual(mixedApply, { outcome: "skipped", reason: "twin_conflict" });

    // 两份都是终态但终态不一致（completed / failed）⇒ 同样判不清。
    writeFileSync(bucketPath, readFileSync(flat, "utf8").replace('"to":"completed"', '"to":"failed"'), "utf8");
    const different = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(different.items.map((i) => [i.action, i.reason]), [["keep", "twin_conflict"]]);

    // 两份一致（孪生副本）⇒ 不是矛盾，照常按空闲回收。
    writeFileSync(bucketPath, readFileSync(flat, "utf8"), "utf8");
    const same = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(same.items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]]);
  } finally {
    rm(runDir);
  }
});

// ===== 第 256 批续修 2：判定一律取常规转录读取的结论（路径/大小写、冲突、残缺） =====

test("LWS-256-7: 只改大小写的克隆目录/转录文件名不被漏看——克隆还在槽就保留；常规读取判冲突就保留（win32）", async (t) => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-case-"));
  const repo = makeRepo();
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_case";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    // 克隆目录只用大写拼写建出来：Windows 上按推导出的小写路径仍然访问得到它（同一棵克隆），
    // 而按字面拼写去 readdir 会漏看——漏看的后果是删掉槽、却把克隆留成永远清不掉的垃圾。
    const clone = await makeSlotClone(runDir, repo, { keyHash, upper: true });
    if (process.platform === "win32") {
      assert.equal(existsSync(join(runDir, ".lead-workspace", "clones", `lw-${keyHash.slice(0, 16)}-e0`)), true,
        "小写推导路径在 Windows 上仍命中大写目录（同一棵克隆）");
    }

    const planned = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(planned.items.map((i) => [i.action, i.reason]), [["keep", "clone_kept"]],
      "大小写变体的克隆目录也算它的克隆");
    const item = { keyHash, runId, updatedAt: now - 2 * LWS_DAY };
    assert.deepEqual(await applyStandaloneSlotReclaim({ runDir, item, now: () => now }),
      { outcome: "skipped", reason: "clone_kept" }, "apply 按同一判据");
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true);

    // 转录文件名只改大小写（孪生副本之一）：常规读取按 Windows 不分大小写仍看到两份并判冲突。
    if (process.platform !== "win32") {
      t.diagnostic("非 Windows：文件名大小写是不同文件，跳过孪生那条断言");
      return;
    }
    rmSync(join(runDir, ".lead-workspace"), { recursive: true, force: true });
    const flat = join(runDir, `${runId}.jsonl`);
    const bucketDir = join(runDir, "projects", "wao");
    mkdirSync(bucketDir, { recursive: true });
    const upperTwin = join(bucketDir, `${runId.toUpperCase()}.JSONL`);
    writeFileSync(upperTwin, readFileSync(flat, "utf8").replace('"to":"completed"', '"to":"running"'), "utf8");
    const twins = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(twins.items.map((i) => [i.action, i.reason]), [["keep", "twin_conflict"]],
      "常规读取看得到大小写不同的孪生副本且内容冲突 ⇒ 保留");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

test("LWS-256-8: 常规读取判冲突的两类——工作目录不一致、停止核验不一致——都保留（不是只比终态）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-conflict2-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_conflict2";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    const flat = writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    const bucketDir = join(runDir, "projects", "wao");
    mkdirSync(bucketDir, { recursive: true });
    const bucketPath = join(bucketDir, `${runId}.jsonl`);
    const flatText = readFileSync(flat, "utf8");

    // 两份都是 completed + 停止已核验，只有 run.started.cwd 不同 ⇒ 常规读取判冲突。
    writeFileSync(bucketPath, flatText.replace("D:/proj", "D:/other"), "utf8");
    const cwdConflict = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(cwdConflict.items.map((i) => [i.action, i.reason]), [["keep", "twin_conflict"]],
      "cwd 不一致也是冲突（旧逻辑只比终态/停止核验，会误删）");

    // 停止核验不一致：一份有 run.stop_verified、一份没有 ⇒ 常规读取同样判冲突。
    const withoutStop = flatText.split("\n").filter((line) => line.length > 0 && !line.includes("run.stop_verified")).join("\n") + "\n";
    writeFileSync(bucketPath, withoutStop, "utf8");
    const stopConflict = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(stopConflict.items.map((i) => [i.action, i.reason]), [["keep", "twin_conflict"]]);
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true);
  } finally {
    rm(runDir);
  }
});

test("LWS-256-9: 残缺转录（缺开头事件 run.started）⇒ 保留并记 transcript_incomplete，不当成可回收", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-started-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_nostart";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    const flat = writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    // 去掉 run.started：只剩终态 + 停止核验（转录开头丢失、尾部仍是合法 JSONL）。
    const text = readFileSync(flat, "utf8").split("\n")
      .filter((line) => line.length > 0 && !line.includes("run.started")).join("\n") + "\n";
    writeFileSync(flat, text, "utf8");

    const planned = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(planned.items.map((i) => [i.action, i.reason]), [["keep", "transcript_incomplete"]]);
    assert.deepEqual(await applyStandaloneSlotReclaim({ runDir, item: planned.items[0], now: () => now }),
      { outcome: "skipped", reason: "transcript_incomplete" });
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true);
  } finally {
    rm(runDir);
  }
});

test("LWS-256-10: 克隆目录读不出（clone_unreadable）与运行存储枚举报错（transcripts_unlistable）都保留", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-256-unread-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_256_unread";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });

    // 克隆根位置被换成一个文件：枚举克隆面读不出 ⇒ 判不清。
    mkdirSync(join(runDir, ".lead-workspace"), { recursive: true });
    writeFileSync(join(runDir, ".lead-workspace", "clones"), "not a directory\n", "utf8");
    const cloneUnreadable = await planStandaloneSlotReclaim({ runDir, now: () => now });
    assert.deepEqual(cloneUnreadable.items.map((i) => [i.action, i.reason]), [["keep", "clone_unreadable"]]);
    const item = { keyHash, runId, updatedAt: now - 2 * LWS_DAY };
    assert.deepEqual(await applyStandaloneSlotReclaim({ runDir, item, now: () => now }),
      { outcome: "skipped", reason: "clone_unreadable" });
    rmSync(join(runDir, ".lead-workspace"), { recursive: true, force: true });

    // 运行存储枚举报错（projects/ 读不出）⇒ 常规读取的结论是"看不全"，不据此删槽。
    mkdirSync(join(runDir, "projects"), { recursive: true });
    const badIo = { readdirSync: () => { throw new Error("readdir boom"); } };
    const unlistable = await planStandaloneSlotReclaim({ runDir, now: () => now, io: badIo });
    assert.deepEqual(unlistable.items.map((i) => [i.action, i.reason]), [["keep", "transcripts_unlistable"]]);
    assert.deepEqual(await applyStandaloneSlotReclaim({ runDir, item, now: () => now, io: badIo }),
      { outcome: "skipped", reason: "transcripts_unlistable" });
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true);
  } finally {
    rm(runDir);
  }
});

test("第 260 批: 某个项目桶 stat 读不出（EACCES）⇒ 常规读取看不全，在跑那单不被当成已结束——保留槽", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lws-260-bucket-"));
  try {
    const now = Date.now();
    const oldTs = new Date(now - LWS_DAY - 60_000).toISOString();
    const runId = "run_lws_260_live";
    const keyHash = await writeSlotEntry(runDir, { runId, updatedAt: now - 2 * LWS_DAY });
    // 旧平铺档：一份早已结束、停止已核验的副本（读法在桶读不全时会只看到它）。
    writeRunTranscript(runDir, { runId, cwd: "D:/proj", ts: oldTs });
    // 真正在跑的那份在项目桶里（桶 stat 这次读不出）；桶里是非终态。
    const bucketDir = join(runDir, "projects", "proj-live-12345678");
    mkdirSync(bucketDir, { recursive: true });
    writeFileSync(join(bucketDir, `${runId}.jsonl`), [
      { type: "run.started", runId, backend: "claude-code", cwd: "D:/proj", ts: oldTs },
      { type: "session.created", runId, backend: "claude-code", backendSessionId: "native-live", ts: oldTs },
      { type: "run.state_change", runId, to: "running", reason: "seed", ts: oldTs },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    const realStat = statSync;
    const badIo = {
      statSync: (p, ...rest) => {
        if (String(p) === bucketDir) {
          const e = new Error("EACCES: operation not permitted");
          e.code = "EACCES";
          throw e;
        }
        return realStat(p, ...rest);
      },
    };
    const planned = await planStandaloneSlotReclaim({ runDir, now: () => now, io: badIo });
    assert.deepEqual(planned.items.map((i) => [i.action, i.reason]), [["keep", "transcripts_unlistable"]],
      "桶读不出=常规读取看不全：不按旧平铺副本判成可回收");
    assert.deepEqual(await applyStandaloneSlotReclaim({ runDir, item: planned.items[0], now: () => now, io: badIo }),
      { outcome: "skipped", reason: "transcripts_unlistable" });
    assert.equal(existsSync(slotPathOf(runDir, keyHash)), true, "仍在跑那单的槽保留");
  } finally {
    rm(runDir);
  }
});
