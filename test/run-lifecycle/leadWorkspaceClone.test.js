// test/run-lifecycle/leadWorkspaceClone.test.js
//
// 第 204 批（TD-310）：`sessionReuse: "lead_workspace"` 的**只读**复用轮改用与复用槽同寿的
// 私有克隆——同一代的每一轮都跑在同一个目录里（续接时 provider 会话的 cwd 不变），克隆放在
// WAO 运行目录下、被审仓里不多出任何东西。
//
// 覆盖（真实 Git 仓 + 真实克隆 + dispatchRun → runMain → RunManager.start → 假后端）：
//   1. 两轮复用：worker cwd 相同且是推导出的克隆路径；源仓前进一个提交后第二轮克隆 HEAD 跟上；
//      第二轮实际派发 turn:resume 且 opaque uuid 不变；
//   2. 身份不过（克隆 HEAD 被动过）：本轮不续接、换代到新路径、旧目录原样保留，运行事实记原因；
//   3. 换代清理：旧代无人占用 → 删；有活着的运行占用 → 保留；
//   4. 不带复用的只读轮仍走决定 0102 的临时私有克隆（ephemeral，跑完释放）；
//   5. 带交付的运行不受影响（无按代克隆、无 lead_workspace 路由，持久链接工作树照旧）。
// 第 204 批续修（sol FIX_FIRST）另加：
//   6. 删前不丢内容：旧克隆脏 / 有源仓找不到的独有提交都不删，记录留在待回收列表；
//   7. 同代克隆上还有停止未核验的运行 → 忙（ReuseBusyError、零派发、认领已撤回）；
//   8. 只读与非只读不共用一个 provider 会话（键材料多一个执行树形态标记，非只读逐字节不变）；
//   9. 换代先落槽再删旧代（写槽失败不留无记录孤儿）；目标路径已存在则跳代、原目录不动；
//   10. 待回收记录有界、只追加不覆盖；连续 fresh 后逐条处置；
//   11. 占用判定也看 cwd；runner 采用克隆时核对路径/目录名/分支身份。
// 第二轮续修（sol 复核 FIX_FIRST）：
//   12. 删前判脏看索引（skip-worktree 等隐藏标记 → 不删，clone_index_flags）；
//   13. 写槽失败的两条恢复路径（fresh 换代先落槽后删旧代；同代对齐失败回滚旧 SHA）；
//   14. 复用槽锁只取键前 16 位（派发/准备与无槽孤儿回收同一把锁）；
//   15. 认领中断不丢 priors（当前代没有 clone 也原样带过去）；转录枚举失败 = 占用未知；
//   16. runner 采用前复核叶目录（联接点被拒）；
// 第 253 批：槽里那一单还在跑时，fresh 的下一单照常派发——独立的槽、按代克隆与 provider 会话，
//   共享槽记录一个字不动；两单收口后不带 fresh 的下一单仍续接原来那条会话（17）；独立槽换代
//   仍用独立身份算会话 id；克隆准备失败只撤回独立槽（18）。
//
// 注入写法照 consultLineageE2e（真实 Git + 进程内 runner + 只替身 provider 的假后端）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { dispatchRun as dispatchRunService } from "../../src/application/runDispatch.js";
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
  LEAD_WORKSPACE_CLONE_SWITCH_REASONS,
  LEAD_WORKSPACE_CLONE_TREE,
  LEAD_WORKSPACE_STORE_DIR,
  isLeadWorkspaceCloneName,
  applyLeadWorkspaceCloneReclaim,
  leadWorkspaceClonePath,
  planLeadWorkspaceCloneReclaim,
  prepareLeadWorkspaceClone,
} from "../../src/application/leadWorkspaceClone.js";
import { collectRunPathUsages, consultCloneOccupancy } from "../../src/application/consultLineage.js";
import { laneFingerprint } from "../../src/application/identityProjection.js";
import {
  REUSE_SLOT_MAX_PENDING_CLONES, SESSION_REUSE_SLOT_LOCK_PURPOSE, appendPendingCloneRecord,
  createReuseStore, deriveOpaqueUuid, deriveReuseKeyHash, releaseReuseTurn, resolveReuseTurn,
  reuseSlotLockName,
} from "../../src/application/sessionReuse.js";
import { createReadOnlyClone } from "../../src/isolation.js";
import { runMain } from "../../src/backgroundRunner.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { JsonlTranscript, readTranscript } from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";

// 本测试进程可能运行在 WAO worker 上下文里：nested-dispatch 守卫（决定 0047）按
// WAO_IN_WORKER 血统标记与 worktree cwd 拒绝向下派发，真实 dispatchRun/dispatchRun 走不到。
// 删掉血统标记并启用守卫自带的 Lead 豁免（WAO_ALLOW_NESTED_DISPATCH=1），模拟普通
// Lead/Host 侧调用环境——只影响本测试进程。
delete process.env.WAO_IN_WORKER;
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

const rm = (dir) => rmSync(dir, { recursive: true, force: true });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "wao-lwc-repo-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "T");
  writeFileSync(join(root, "a.txt"), "one\n", "utf8");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return root;
}

function commitAnother(root, text) {
  writeFileSync(join(root, "a.txt"), text, "utf8");
  git(root, "commit", "-q", "-am", "next");
  return git(root, "rev-parse", "HEAD");
}

/** 本地假后端：只替身 provider。process 家族同形；会话 id 就是路由给的 opaque uuid（可续接）。 */
class FakeBackend {
  supportsRoleContract = true;
  supportsSessionReuse = true;
  supportsInFlightCorrection = true;
  resumeKeepsSessionInstructions = true;
  replayByRespawn = true;
  constructor(state, { unavailable = null } = {}) {
    this.state = state;
    this.unavailable = unavailable;
  }
  validateAgentPolicy() {}
  sessionReuseUnavailableReason() { return this.unavailable; }
  canResumeWithRecoveredSessionId() { return true; }
  async spawn(agent, task) {
    const n = this.state.spawns.length + 1;
    const routing = task.sessionReuse ?? null;
    const gate = this.state.gate ?? null;
    this.state.spawns.push({
      n, cwd: agent.cwd, head: git(agent.cwd, "rev-parse", "HEAD"), routing,
      // TD-441：私有克隆的源工作区（不分运行时的中性字段）——沙箱 git 授权按它核对。
      cloneSourceRoot: task.cloneSourceRoot ?? null,
    });
    return {
      backend: "process",
      backendSessionId: routing?.opaqueUuid ?? `proc_${9000 + n}`,
      messageId: `m${n}`,
      admittedSeq: n,
      ...(routing?.opaqueUuid ? { providerSessionId: () => routing.opaqueUuid } : {}),
      async *events() {
        // 第 253 批：gate 让运行停在非终态（用于"槽里有一单还在跑"的场景）。
        if (gate) await gate;
        yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "done\n" }] };
        yield { kind: "done", reason: "completed" };
      },
      abort: async () => {},
      isAlive: () => false,
    };
  }
}

/**
 * 一场「派发 → runner（进程内）→ RunManager.start → 假后端」的夹具。
 * dispatch(extra) 走真实 dispatchRun（假 spawn 接住 runner argv 后交给真实 runMain）。
 */
async function withLw({ unavailable = null, gate = null } = {}, fn) {
  const repo = makeRepo();
  const base = mkdtempSync(join(tmpdir(), "wao-lwc-"));
  const runDir = join(base, "runs");
  const registryPath = join(base, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    agents: {
      researcher: {
        backend: "claude-code", binary: "fake-claude", cwd: repo,
        model: { id: "model-lw" }, sessionReuse: "lead_workspace",
      },
      // 非复用只读轮用：没有 sessionReuse 策略。
      coder_low: { backend: "claude-code", binary: "fake-claude", cwd: repo, model: { id: "model-lw" } },
    },
  }), "utf8");
  const state = { spawns: [], gate };
  const backend = new FakeBackend(state, { unavailable });
  const runners = [];
  const launches = [];
  const ctx = { repo, base, runDir, registryPath, state, backend, runners, launches };
  ctx.dispatch = async (extra = {}) => {
    const spawnFn = (_exec, args) => {
      const stdin = new PassThrough();
      launches.push({ args, stdin });
      return { stdin, pid: 6000 + launches.length, unref() {}, kill() {}, on() {}, once() {} };
    };
    const result = await dispatchRun({
      registryPath,
      runDir,
      cwd: repo,
      prompt: "survey",
      skipCredentialCheck: true,
      userEnvReader: async () => undefined,
      leadSession: "lead-lwc",
      spawnFn,
      ...extra,
    });
    if (result?.accepted !== true) return result;
    const launch = launches[launches.length - 1];
    // 与生产同一条 runner 入口（argv 解析、提示词 stdin 交接、路由/克隆/快照参数）。
    runners.push(runMain(launch.args.slice(1), {
      stdin: launch.stdin, stdout: { write() {} }, backendFor: () => backend,
    }).catch(() => null));
    return result;
  };
  ctx.settle = async () => { await Promise.all(runners.splice(0)); };
  ctx.argsOf = (index) => launches[index].args;
  ctx.argVal = (index, flag) => {
    const args = launches[index].args;
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  ctx.events = async (runId) => readTranscript(resolveTranscriptPath(runDir, runId));
  ctx.startedOf = async (runId) => (await ctx.events(runId)).find((e) => e.type === "run.started");
  ctx.reuseEventOf = async (runId) => (await ctx.events(runId)).find((e) => e.type === "run.session_reuse");
  // 槽：目录里恰好一条（本用例只用一个复用身份）。
  ctx.slot = () => {
    const dir = join(runDir, ".session-reuse");
    const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
    assert.equal(names.length, 1, "恰好一条复用槽");
    const keyHash = names[0].replace(/\.json$/, "");
    return { keyHash, entry: JSON.parse(readFileSync(join(dir, names[0]), "utf8")) };
  };
  try {
    return await fn(ctx);
  } finally {
    await Promise.allSettled(runners.splice(0));
    rm(repo);
    rm(base);
  }
}

// ===== 推导（纯函数） =====

test("LWC-PATH: 克隆路径与分支只由 runDir + 槽键前 16 位 + 代数推导；目录名可识别", () => {
  const keyHash = "ab".repeat(32);
  const a = leadWorkspaceClonePath({ runDir: "D:/runs", keyHash, epoch: 0 });
  const b = leadWorkspaceClonePath({ runDir: "D:/runs", keyHash, epoch: 0 });
  const c = leadWorkspaceClonePath({ runDir: "D:/runs", keyHash, epoch: 1 });
  assert.deepEqual(a, b, "同一输入同一路径");
  assert.match(a.name, /^lw-abababababababab-e0$/);
  assert.equal(a.branch, `wao/${a.name}`);
  assert.ok(a.path.replace(/\\/g, "/").endsWith(`/${LEAD_WORKSPACE_STORE_DIR}/clones/${a.name}`));
  assert.notEqual(a.path, c.path, "换代数 = 新路径");
  assert.equal(isLeadWorkspaceCloneName(a.name), true);
  assert.equal(isLeadWorkspaceCloneName("consult-aaaaaaaaaaaaaaaa-b1"), false);
  assert.equal(isLeadWorkspaceCloneName("lw-x-e0"), false);
});

// ===== 1. 两轮复用：cwd 相同、克隆 HEAD 跟着源仓 =====

test("LWC-1: 只读复用两轮跑在同一按代克隆里（不是每轮一棵链接树）；源仓前进后第二轮克隆 HEAD 跟上、实际派发 turn:resume", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    assert.equal(r1.accepted, true);
    const { keyHash, entry: entry1 } = ctx.slot();
    const derived0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    const spawn1 = ctx.state.spawns[0];
    assert.equal(spawn1.cwd, derived0.path, "第一轮 worker 跑在推导出的克隆路径里");
    assert.equal(spawn1.head, sha1);
    assert.equal(realpathSync.native(spawn1.cloneSourceRoot), realpathSync.native(ctx.repo),
      "采用按代私有克隆时，源工作区作为 task.cloneSourceRoot 交给 backend（沙箱 git 授权按它核对）");
    assert.equal(existsSync(derived0.path), true);
    assert.equal(existsSync(join(ctx.repo, ".wao-worktrees")), false, "被审仓里不多出任何东西");
    assert.equal(git(ctx.repo, "status", "--porcelain"), "", "源仓干净");
    assert.equal(entry1.clone.head, sha1, "槽记下这一代检出的 SHA");
    assert.equal(entry1.epoch, undefined, "第 0 代沿用旧槽形状（无 epoch 字段）");
    const started1 = await ctx.startedOf(r1.runId);
    assert.equal(started1.worktreePath, derived0.path, "run.started 记下执行树=克隆");
    assert.equal(started1.worktreeStrategy, "persistent", "复用轮是保留树，跑完不删");
    assert.equal(started1.worktreeForm, undefined, "不是 0102 的 ephemeral 克隆形态");
    assert.equal((await ctx.reuseEventOf(r1.runId)).turn, "first");

    // 源仓前进一个提交；第二轮续接同一 provider 会话，克隆必须跟上当前 HEAD。
    const sha2 = commitAnother(ctx.repo, "two\n");
    const r2 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    assert.equal(r2.accepted, true);
    const spawn2 = ctx.state.spawns[1];
    assert.equal(spawn2.cwd, spawn1.cwd, "两轮 cwd 相同（续接时 provider 会话的 cwd 不变）");
    assert.equal(spawn2.head, sha2, "第二轮克隆 HEAD 跟上源仓当前 HEAD");
    assert.equal(spawn2.routing.turn, "resume", "实际派发的是续接");
    assert.equal(spawn2.routing.priorRunId, r1.runId);
    assert.equal(spawn2.routing.opaqueUuid, spawn1.routing.opaqueUuid, "同一代 opaque uuid");
    assert.equal((await ctx.reuseEventOf(r2.runId)).turn, "resume");
    const { entry: entry2 } = ctx.slot();
    assert.equal(entry2.clone.head, sha2, "槽里的检出 SHA 随对齐更新");
    assert.equal(entry2.runId, r2.runId);
    assert.equal(existsSync(derived0.path), true, "同一代克隆保留");
    assert.equal(existsSync(leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 1 }).path), false,
      "没有换代就不出现第二代路径");
    assert.equal(git(ctx.repo, "status", "--porcelain"), "", "源仓仍干净（克隆的写都落在 WAO 目录）");
  });
});

// ===== 2. 身份不过：换代、旧目录原样保留、运行事实记原因 =====

test("LWC-SUB: 从仓库子目录派发只读 lead_workspace → 克隆来自 Git 根，cloneSourceRoot 传的也是 Git 根", async () => {
  await withLw({}, async (ctx) => {
    // 派发 cwd 是仓库里的一个子目录：克隆从 Git 根建，交给 backend 的源仓根必须是 Git 根
    // （否则沙箱 git 授权的「源目录必须是仓库根」核对会把它拒掉）。
    const sub = join(ctx.repo, "nested", "sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "note.txt"), "sub\n", "utf8");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true, cwd: sub });
    await ctx.settle();
    assert.equal(r1.accepted, true);
    const spawn1 = ctx.state.spawns[0];
    assert.equal(spawn1.cwd, leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash: ctx.slot().keyHash, epoch: 0 }).path,
      "执行树仍是按代私有克隆");
    const sourceRoot = spawn1.cloneSourceRoot;
    assert.equal(typeof sourceRoot, "string", "task.cloneSourceRoot 在场");
    assert.equal(realpathSync.native(sourceRoot), realpathSync.native(ctx.repo),
      "cloneSourceRoot = 建克隆实际用的 Git 根（源目录是子目录也一样）");
    assert.notEqual(realpathSync.native(sourceRoot), realpathSync.native(sub), "不是派发子目录");
    // 第二轮（续接）同样给 Git 根。
    const r2 = await ctx.dispatch({ agentId: "researcher", readOnly: true, cwd: sub });
    await ctx.settle();
    assert.equal(r2.accepted, true);
    assert.equal(realpathSync.native(ctx.state.spawns[1].cloneSourceRoot), realpathSync.native(ctx.repo),
      "续接轮也传 Git 根");
  });
});

test("LWC-2: 克隆 HEAD 被动过（身份不过）→ 本轮不续接、换代到新路径首轮；旧目录原样保留；run.session_reuse 如实记原因", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const derived0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    const spawn1 = ctx.state.spawns[0];

    // 在克隆里造一个提交 = 克隆 HEAD 不再是槽里记的上次检出 SHA（模拟被动过）。
    git(derived0.path, "config", "user.email", "t@t.t");
    git(derived0.path, "config", "user.name", "T");
    git(derived0.path, "commit", "-q", "--allow-empty", "-m", "poisoned");
    const poisonedHead = git(derived0.path, "rev-parse", "HEAD");
    assert.notEqual(poisonedHead, sha1);

    const sha2 = commitAnother(ctx.repo, "two\n");
    const r2 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const spawn2 = ctx.state.spawns[1];
    const derived1 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 1 });
    assert.equal(spawn2.cwd, derived1.path, "换新一代：新路径");
    assert.notEqual(spawn2.cwd, spawn1.cwd);
    assert.equal(spawn2.head, sha2);
    assert.equal(spawn2.routing.turn, "first", "不冒充续接");
    assert.notEqual(spawn2.routing.opaqueUuid, spawn1.routing.opaqueUuid, "换代 = 新 provider 会话");
    // 旧目录不得被更新或删除：HEAD 仍是被动过的那个提交，目录还在。
    assert.equal(existsSync(derived0.path), true, "身份不明的目录保留");
    assert.equal(git(derived0.path, "rev-parse", "HEAD"), poisonedHead, "旧克隆未被 reset/更新");
    // 运行事实如实记下原因（闭集）+ 代数区间。
    const fact = await ctx.reuseEventOf(r2.runId);
    assert.equal(fact.turn, "first");
    assert.deepEqual(fact.cloneGenerationSwitch, {
      reason: "clone_identity_unproven", from: 0, to: 1,
    });
    assert.ok(LEAD_WORKSPACE_CLONE_SWITCH_REASONS.includes(fact.cloneGenerationSwitch.reason));
    assert.equal(fact.opaqueUuid, undefined, "运行事实不带 opaque uuid");
    assert.equal(fact.worktreePath, undefined, "运行事实不带路径");
    const { entry } = ctx.slot();
    assert.equal(entry.epoch, 1, "槽换代");
    assert.equal(entry.clone.head, sha2);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }], "旧代记录留给下一轮再尝试处置");
  });
});

// ===== 3. 换代清理：无占用删、有占用留 =====

test("LWC-3a: 换代且旧克隆无人占用 → 旧克隆被删除（不报错）", async () => {
  await withLw({}, async (ctx) => {
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const derived0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    assert.equal(existsSync(derived0.path), true);
    // fresh 逃生口：换新一代（旧代连同克隆进 prior）。
    const r2 = await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    const derived1 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 1 });
    assert.equal(ctx.state.spawns[1].cwd, derived1.path);
    assert.notEqual(r1.runId, r2.runId);
    assert.equal(existsSync(derived0.path), false, "旧克隆在无占用时被删");
    assert.equal(existsSync(derived1.path), true, "新代克隆在场");
    const { entry } = ctx.slot();
    assert.equal(entry.epoch, 1);
    assert.equal(entry.priors, undefined, "删成功就不再留旧代记录");
  });
});

test("LWC-3b: 换代但旧克隆有活着的运行占用 → 保留（不报错）", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const derived0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    // 造一个"还在跑"的运行占用旧克隆（非终态 → 占用判定保留）。
    const occupantId = "run_lwc_occupant";
    const t = new JsonlTranscript(resolveTranscriptPath(ctx.runDir, occupantId), { runId: occupantId, agentId: "occupant" });
    await t.append("run.started", { backend: "claude-code", cwd: ctx.repo, worktreePath: derived0.path, worktreeStrategy: "persistent" });
    await t.transitionState(null, "pending", "seed");
    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    const derived1 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 1 });
    assert.equal(ctx.state.spawns[1].cwd, derived1.path, "本轮换成新一代");
    assert.equal(existsSync(derived0.path), true, "有占用的旧克隆保留");
    assert.equal(git(derived0.path, "rev-parse", "HEAD"), sha1, "保留的旧克隆不被改动");
    const { entry } = ctx.slot();
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }], "旧代记录留着（下轮再试）");
  });
});

// ===== 4. 不带复用的只读轮仍走 0102 的临时私有克隆 =====

test("LWC-4: 不带复用的只读轮不受影响——仍走 0102 ephemeral 私有克隆（.wao-worktrees，跑完释放）", async () => {
  await withLw({}, async (ctx) => {
    const r = await ctx.dispatch({ agentId: "coder_low", readOnly: true });
    assert.equal(r.accepted, true);
    const argv = ctx.argsOf(0);
    assert.ok(argv.includes("--read-only"));
    assert.ok(!argv.includes("--session-reuse-json"), "非复用派发不带复用路由");
    assert.ok(!argv.includes("--reuse-worktree-json"), "非复用派发不带克隆描述符");
    assert.ok(!argv.includes("--snapshot-git-head"));
    await ctx.settle();
    const started = await ctx.startedOf(r.runId);
    assert.equal(started.worktreeStrategy, "ephemeral");
    assert.equal(started.worktreeForm, "private_clone");
    assert.ok(started.worktreePath.replace(/\\/g, "/").includes("/.wao-worktrees/"), "0102 的位置");
    assert.equal(existsSync(started.worktreePath), false, "停止确认后临时克隆已释放");
    assert.equal(existsSync(join(ctx.runDir, LEAD_WORKSPACE_STORE_DIR)), false, "没有按代克隆");
  });
});

// ===== 5. 带交付的运行不受影响 =====

test("LWC-5: 带交付的运行不受影响——不复用、不建按代克隆，持久链接工作树照旧", async () => {
  await withLw({ unavailable: "token_required" }, async (ctx) => {
    const delivery = { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --version"] };
    const r = await ctx.dispatch({ agentId: "researcher", delivery });
    assert.equal(r.accepted, true, "带交付派发成立（lead_workspace 席位也不复用）");
    const argv = ctx.argsOf(0);
    assert.ok(argv.includes("--delivery-json"));
    assert.ok(!argv.includes("--session-reuse-json"), "交付恒不复用 provider 会话");
    assert.ok(!argv.includes("--reuse-worktree-json"), "交付不采用按代克隆");
    assert.ok(!argv.includes("--snapshot-git-head"));
    await ctx.settle();
    const started = await ctx.startedOf(r.runId);
    assert.ok(started.worktreePath.replace(/\\/g, "/").includes("/.wao-worktrees/"), "交付仍用链接工作树");
    assert.equal(started.worktreeStrategy, "persistent");
    assert.equal(started.worktreeForm, undefined, "交付树不是私有克隆");
    assert.equal((await ctx.events(r.runId)).some((e) => e.type === "run.session_reuse"), false, "无复用路由事实");
    assert.equal(existsSync(join(ctx.runDir, LEAD_WORKSPACE_STORE_DIR)), false, "没有 lead_workspace 克隆目录");
  });
});

// ===== 6. 克隆准备失败 fail-closed（零派发） =====

test("LWC-6: 克隆建不出来（源工作区不是 Git 仓）→ 拒绝派发、零 runner、认领已撤回", async () => {
  await withLw({}, async (ctx) => {
    const plain = mkdtempSync(join(tmpdir(), "wao-lwc-plain-"));
    try {
      writeFileSync(join(ctx.registryPath), JSON.stringify({
        agents: {
          researcher: {
            backend: "claude-code", binary: "fake-claude", cwd: plain,
            model: { id: "model-lw" }, sessionReuse: "lead_workspace",
          },
        },
      }), "utf8");
      await assert.rejects(
        () => ctx.dispatch({ agentId: "researcher", readOnly: true, cwd: plain }),
        /private clone.*source_unavailable|source_unavailable/,
        "没有可建克隆的源工作区 = 具名拒绝",
      );
      assert.equal(ctx.launches.length, 0, "零 runner");
      // 认领已撤回：槽里不留指向这次失败 run 的条目（下一次同身份派发不被卡成 busy）。
      const slotDir = join(ctx.runDir, ".session-reuse");
      const names = existsSync(slotDir) ? readdirSync(slotDir).filter((n) => n.endsWith(".json")) : [];
      assert.deepEqual(names, [], "认领已撤回（槽里没有遗留条目）");
    } finally {
      rm(plain);
    }
  });
});

// ===== 7. 模块级：prepareLeadWorkspaceClone 的槽丢失/同代保护 =====

test("LWC-7: 槽不属本轮（认领被换）→ slot_lost，不在别人的槽上建/改克隆", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-slot-"));
  const repo = makeRepo();
  try {
    const keyHash = deriveReuseKeyHash({ leadSession: "lead-lwc", workspace: repo, agentId: "researcher" });
    const store = createReuseStore(runDir);
    await store.writeEntry(keyHash, { runId: "run_someone_else", updatedAt: Date.now() });
    const prepared = await prepareLeadWorkspaceClone({
      runDir, runId: "run_mine", sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: store,
    });
    assert.deepEqual(prepared, { ok: false, reason: "slot_lost" });
    const clonesDir = join(runDir, LEAD_WORKSPACE_STORE_DIR, "clones");
    assert.deepEqual(readdirSync(clonesDir), [], "没有为别人的槽建克隆");
    const entry = await store.readEntry(keyHash);
    assert.equal(entry.runId, "run_someone_else", "别人的槽原样");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

test("LWC-8: 同代重跑（槽记着这一代检出的 SHA）→ 复用同一克隆并精确对齐；不动源仓", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-align-"));
  const repo = makeRepo();
  try {
    const keyHash = deriveReuseKeyHash({ leadSession: "lead-lwc", workspace: repo, agentId: "researcher" });
    const store = createReuseStore(runDir);
    const sha1 = git(repo, "rev-parse", "HEAD");
    await store.writeEntry(keyHash, { runId: "run_first", updatedAt: Date.now() });
    const first = await prepareLeadWorkspaceClone({
      runDir, runId: "run_first", sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: store,
    });
    assert.equal(first.ok, true);
    assert.equal(first.turn, "first");
    assert.equal(git(repo, "rev-parse", "HEAD"), sha1);
    // 同代换轮：槽里记着上次检出 SHA；源仓前进后精确 fetch + checkout -B。
    const sha2 = commitAnother(repo, "two\n");
    await store.writeEntry(keyHash, { runId: "run_second", updatedAt: Date.now(), clone: { head: sha1 } });
    const second = await prepareLeadWorkspaceClone({
      runDir, runId: "run_second", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: store,
    });
    assert.equal(second.ok, true);
    assert.equal(second.turn, "resume", "证明与对齐通过：仍续接");
    assert.equal(second.path, first.path, "同一代同一路径（cwd 不变）");
    assert.equal(git(second.path, "rev-parse", "HEAD"), sha2);
    const entry = await store.readEntry(keyHash);
    assert.deepEqual(entry.clone, { head: sha2 });
    assert.equal(git(repo, "rev-parse", "HEAD"), sha2, "源仓 HEAD 不被本轮改动");
    assert.equal(git(repo, "status", "--porcelain"), "", "源仓工作区干净");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

test("LWC-9: 续接轮但这一代没有克隆记录（老代）→ 换代首轮（会话 cwd 无法证明是推导路径）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-legacy-"));
  const repo = makeRepo();
  try {
    const keyHash = deriveReuseKeyHash({ leadSession: "lead-lwc", workspace: repo, agentId: "researcher" });
    const store = createReuseStore(runDir);
    // 本批之前的老代：resolveReuseTurn 已把槽认领给本轮（只有 runId/updatedAt/epoch），
    // 但这一代的会话当时跑在旧的链接工作树里——没有任何克隆记录。
    await store.writeEntry(keyHash, { runId: "run_next", updatedAt: Date.now() });
    const prepared = await prepareLeadWorkspaceClone({
      runDir, runId: "run_next", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: store,
    });
    assert.equal(prepared.ok, true);
    assert.equal(prepared.turn, "first", "不续接");
    assert.equal(prepared.epoch, 1, "换新一代");
    assert.deepEqual(prepared.generationSwitch, {
      reason: "clone_record_missing", fromEpoch: 0, toEpoch: 1, priorClone: "absent", pendingClones: 0,
    });
    const entry = await store.readEntry(keyHash);
    assert.equal(entry.epoch, 1);
    assert.equal(entry.clone.head, git(repo, "rev-parse", "HEAD"));
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== 9b. MCP 冻结 HEAD（frozenGitHead）与按代克隆共存 =====

test("LWC-11: MCP 冻结 HEAD 在场 → 克隆钉在该提交（不传第二个 pin）；第二轮仍续接且 cwd 不变", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true, frozenGitHead: sha1 });
    await ctx.settle();
    assert.equal(r1.accepted, true, "frozenGitHead + 只读复用可以共存（不撞 snapshotGitHead 的互斥门）");
    const argv1 = ctx.argsOf(0);
    assert.equal(argv1.includes("--frozen-git-head"), false, "冻结由克隆结构性钉住，不再传第二个 pin");
    assert.equal(ctx.argVal(0, "--snapshot-git-head"), sha1, "执行树的提交=冻结提交");
    const clonePath = JSON.parse(ctx.argVal(0, "--reuse-worktree-json")).path;
    assert.equal(git(clonePath, "rev-parse", "HEAD"), sha1);
    assert.equal(ctx.state.spawns[0].cwd, clonePath);

    // 源仓前进到 sha2；下一轮 MCP 会冻结新的"当前 HEAD"。
    const sha2 = commitAnother(ctx.repo, "two\n");
    const r2 = await ctx.dispatch({ agentId: "researcher", readOnly: true, frozenGitHead: sha2 });
    await ctx.settle();
    assert.equal(r2.accepted, true);
    const spawn2 = ctx.state.spawns[1];
    assert.equal(spawn2.cwd, clonePath, "同一克隆路径");
    assert.equal(spawn2.head, sha2, "克隆跟上本轮冻结的提交");
    assert.equal(spawn2.routing.turn, "resume", "仍续接同一 provider 会话");
    assert.equal(ctx.argVal(1, "--snapshot-git-head"), sha2);
    assert.equal(ctx.argsOf(1).includes("--frozen-git-head"), false);
  });
});

// ===== 10. RunManager 侧：缺按代克隆描述符拒绝（零 spawn） =====
test("LWC-10: RunManager.start 对只读 lead_workspace 复用轮缺克隆描述符 → fail closed（零 spawn）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lwc-rm-"));
  try {
    const repo = makeRepo();
    let spawns = 0;
    const manager = new RunManager({
      config: { registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry: async () => ({
        getAgent(id) { return { id, backend: "claude-code", cwd: repo, sessionReuse: "lead_workspace" }; },
        listAgents() { return []; },
      }),
      transcriptDir: dir,
      backendFor: () => ({
        supportsRoleContract: true, supportsSessionReuse: true, validateAgentPolicy() {},
        async spawn() { spawns += 1; throw new Error("must not spawn"); },
      }),
    });
    await assert.rejects(
      () => manager.start("researcher", {
        prompt: "x", readOnly: true,
        sessionReuse: {
          mode: "lead_workspace",
          opaqueUuid: deriveOpaqueUuid({ leadSession: "l", workspace: repo, agentId: "researcher" }),
          turn: "first",
        },
      }),
      /requires reuseWorktree and snapshotGitHead/,
    );
    assert.equal(spawns, 0, "零 spawn");
    rm(repo);
  } finally {
    rm(dir);
  }
});


// ===== 11. 删前不丢内容（sol #1）：脏旧克隆、独有提交都不删 =====

/** 在克隆里留一个未跟踪文件（只读克隆的"脏"）。 */
function dirtyClone(clonePath) {
  writeFileSync(join(clonePath, "scratch.txt"), "uncommitted\n", "utf8");
}

/** 在克隆里造一个只在克隆侧分支上的提交（HEAD 不动 = 身份证明照样通过）。 */
function uniqueCommitOnSideBranch(clonePath) {
  git(clonePath, "config", "user.email", "t@t.t");
  git(clonePath, "config", "user.name", "T");
  git(clonePath, "checkout", "-q", "-b", "poison");
  git(clonePath, "commit", "-q", "--allow-empty", "-m", "unique");
  const sha = git(clonePath, "rev-parse", "HEAD");
  git(clonePath, "checkout", "-q", `wao/${clonePath.split(/[\\/]/).pop()}`);
  return sha;
}

test("LWC-12: 旧克隆工作区脏（有未提交文件）→ 换代时不删，记录留在待回收列表", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    dirtyClone(e0.path);

    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    assert.equal(existsSync(e0.path), true, "脏旧克隆不删");
    assert.equal(existsSync(join(e0.path, "scratch.txt")), true, "未提交文件原样保留");
    const entry = ctx.slot().entry;
    assert.equal(entry.epoch, 1);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }], "删不成就把记录留在待回收列表里");
    assert.equal(r1.accepted, true);
  });
});

test("LWC-13: 旧克隆里有源仓找不到的独有提交（HEAD 未动）→ 不删，记录留在待回收列表", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    const unique = uniqueCommitOnSideBranch(e0.path);
    assert.equal(git(e0.path, "rev-parse", "HEAD"), sha1, "HEAD 仍是记录里的 SHA（身份证明会过）");

    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    assert.equal(existsSync(e0.path), true, "有独有提交的旧克隆不删");
    assert.equal(git(e0.path, "rev-parse", "refs/heads/poison"), unique, "独有提交原样保留");
    const entry = ctx.slot().entry;
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }]);
  });
});

// ===== 12. 上一轮停止未核验（sol #2）：忙、零派发、认领已撤回 =====

test("LWC-14: 同代克隆上还有停止未核验的运行 → ReuseBusyError、零新 runner、认领已撤回、克隆未被动", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    // completed 先落盘、停止确认在后：追加一条更晚的 run.stop_unverified（last-wins）。
    appendFileSync(
      resolveTranscriptPath(ctx.runDir, r1.runId),
      `${JSON.stringify({ type: "run.stop_unverified", runId: r1.runId, ts: new Date().toISOString() })}\n`,
      "utf8",
    );

    await assert.rejects(
      () => ctx.dispatch({ agentId: "researcher", readOnly: true }),
      (error) => {
        assert.equal(error.name, "ReuseBusyError", "与既有 busy 同一错误形状");
        assert.equal(error.activeRunId, r1.runId, "报出占用者");
        return true;
      },
    );
    assert.equal(ctx.launches.length, 1, "零新 runner（零派发）");
    const entry = ctx.slot().entry;
    assert.equal(entry.runId, r1.runId, "认领已撤回：槽仍指向上轮");
    assert.equal(git(e0.path, "rev-parse", "HEAD"), sha1, "克隆未被动（没有 fetch/checkout）");
  });
});

// ===== 13. 只读与非只读不共用一个会话（sol #3） =====

test("LWC-15: 同一 Lead/工作区/车道/角色：只读与非只读的 uuid 不同；非只读 uuid 与本批之前逐字节相同", async () => {
  await withLw({}, async (ctx) => {
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    await ctx.dispatch({ agentId: "researcher" });
    await ctx.settle();
    const readOnlyRouting = JSON.parse(ctx.argVal(0, "--session-reuse-json"));
    const plainRouting = JSON.parse(ctx.argVal(1, "--session-reuse-json"));
    assert.notEqual(readOnlyRouting.opaqueUuid, plainRouting.opaqueUuid, "两种执行树形态各有自己的会话");

    // 非只读：键材料不带 tree 维 —— 与本批之前的派生逐字节相同。
    const identity = {
      leadSession: "lead-lwc",
      workspace: ctx.repo,
      agentId: "researcher",
      laneFingerprint: laneFingerprint({
        backend: "claude-code", modelId: "model-lw", providerID: null, providerKey: null,
      }),
      roleSha256: "none",
    };
    assert.equal(plainRouting.opaqueUuid, deriveOpaqueUuid(identity), "非只读 uuid 不变（存量会话不迁移）");
    // 只读：多一个执行树形态标记。
    assert.equal(
      readOnlyRouting.opaqueUuid,
      deriveOpaqueUuid({ ...identity, tree: LEAD_WORKSPACE_CLONE_TREE }),
      "只读 uuid 带执行树形态标记",
    );
    const slots = readdirSync(join(ctx.runDir, ".session-reuse")).filter((n) => n.endsWith(".json"));
    assert.equal(slots.length, 2, "只读与非只读各有各的槽");
    assert.ok(
      slots.includes(`${deriveReuseKeyHash({ ...identity, tree: LEAD_WORKSPACE_CLONE_TREE })}.json`),
      "只读槽键带执行树形态标记",
    );
    assert.ok(slots.includes(`${deriveReuseKeyHash(identity)}.json`), "非只读槽键与本批之前相同");
  });
});

// ===== 14. 换代次序（sol #4）：写槽失败不留孤儿；目标路径已存在则跳代 =====

test("LWC-16: 换代写槽失败 → 旧克隆仍在、新代目录被清掉（不留无记录孤儿）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-wfail-"));
  const repo = makeRepo();
  try {
    const store = createReuseStore(runDir);
    let failWrites = false;
    const flaky = {
      dir: store.dir,
      io: store.io,
      readEntry: (k) => store.readEntry(k),
      deleteEntry: (k) => store.deleteEntry(k),
      listEntries: () => store.listEntries(),
      writeEntry: async (k, entry) => {
        if (failWrites) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return store.writeEntry(k, entry);
      },
    };
    const identity = {
      leadSession: "lead-lwc", workspace: repo, agentId: "researcher", tree: LEAD_WORKSPACE_CLONE_TREE,
    };
    const keyHash = deriveReuseKeyHash(identity);
    const decision = await resolveReuseTurn({
      runDir, runId: "run_wfail_1", ...identity, reuseStore: flaky,
    });
    assert.equal(decision.kind, "first");
    const first = await prepareLeadWorkspaceClone({
      runDir, runId: "run_wfail_1", sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: flaky,
    });
    assert.equal(first.ok, true);
    const sha1 = git(repo, "rev-parse", "HEAD");
    const e0 = leadWorkspaceClonePath({ runDir, keyHash, epoch: 0 });
    assert.equal(git(e0.path, "rev-parse", "HEAD"), sha1);
    // 把 e0 弄成身份不过（HEAD 被动过）→ 下一轮必须换代。
    git(e0.path, "config", "user.email", "t@t.t");
    git(e0.path, "config", "user.name", "T");
    git(e0.path, "commit", "-q", "--allow-empty", "-m", "poisoned");
    const poisoned = git(e0.path, "rev-parse", "HEAD");

    failWrites = true;
    const switched = await prepareLeadWorkspaceClone({
      runDir, runId: "run_wfail_1", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: flaky,
    });
    assert.equal(switched.ok, false);
    assert.equal(switched.reason, "slot_write_failed");
    const e1 = leadWorkspaceClonePath({ runDir, keyHash, epoch: 1 });
    assert.equal(existsSync(e0.path), true, "旧克隆仍在（写槽失败发生在删旧之前）");
    assert.equal(git(e0.path, "rev-parse", "HEAD"), poisoned, "旧克隆未被改动");
    assert.equal(existsSync(e1.path), false, "新代目录被清掉（不留无记录孤儿）");
    const entry = await store.readEntry(keyHash);
    assert.equal(entry.runId, "run_wfail_1");
    assert.deepEqual(entry.clone, { head: sha1 }, "槽没写成：仍是上一轮写入的样子");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

test("LWC-17: 换代目标路径已存在但槽里没有这一代记录 → 跳代、原目录不动", async () => {
  await withLw({}, async (ctx) => {
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    git(e0.path, "config", "user.email", "t@t.t");
    git(e0.path, "config", "user.name", "T");
    git(e0.path, "commit", "-q", "--allow-empty", "-m", "poisoned"); // 身份不过 → 换代
    const e1 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 1 });
    mkdirSync(e1.path, { recursive: true });
    writeFileSync(join(e1.path, "marker.txt"), "foreign\n", "utf8");

    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const e2 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 2 });
    assert.equal(ctx.state.spawns[1].cwd, e2.path, "跳过已存在的 e1，落到 e2");
    assert.equal(existsSync(join(e1.path, "marker.txt")), true, "已存在且无记录的目录原样不动");
    assert.equal(existsSync(join(e1.path, ".git")), false, "没有被对齐/重置成克隆");
    assert.equal(ctx.slot().entry.epoch, 2);
  });
});

// ===== 15. 待回收记录不覆盖（sol #5）：连续 fresh 后记录都在、最终都能被处置 =====

test("LWC-18: 连续两次 fresh 后三代记录都在（只追加不覆盖）；清理后可一次处置干净", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    dirtyClone(e0.path);

    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    let entry = ctx.slot().entry;
    assert.equal(entry.epoch, 1);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }], "第一次 fresh：旧代记录进列表");
    const e1 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 1 });
    dirtyClone(e1.path);

    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    entry = ctx.slot().entry;
    assert.equal(entry.epoch, 2);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }, { epoch: 1, head: sha1 }],
      "第二次 fresh：两代记录都在（只追加不覆盖）");
    assert.equal(existsSync(e0.path), true, "脏 e0 保留");
    assert.equal(existsSync(e1.path), true, "脏 e1 保留");

    // 清掉两处的未提交文件 → 下一次派发逐条处置：都删、记录清空。
    rm(join(e0.path, "scratch.txt"));
    rm(join(e1.path, "scratch.txt"));
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    entry = ctx.slot().entry;
    assert.equal(entry.epoch, 2);
    assert.equal(entry.priors, undefined, "删成功就不再留旧代记录");
    assert.equal(existsSync(e0.path), false, "e0 已处置");
    assert.equal(existsSync(e1.path), false, "e1 已处置");
  });
});

// ===== 16. 占用判定也看 cwd（sol #6） =====

test("LWC-19: 以克隆为 cwd 的运行也算占用（无 worktreePath）；换代时因此保留旧克隆", async () => {
  await withLw({}, async (ctx) => {
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    const occupantId = "run_lwc_cwd_occupant";
    const t = new JsonlTranscript(resolveTranscriptPath(ctx.runDir, occupantId), { runId: occupantId, agentId: "occupant" });
    await t.append("run.started", { backend: "claude-code", cwd: e0.path });
    await t.transitionState(null, "pending", "seed");
    const occupancy = await consultCloneOccupancy(ctx.runDir, e0.path);
    assert.equal(occupancy.occupied, true, "cwd 落在克隆里的非终态运行 = 占用");
    assert.equal(occupancy.runId, occupantId);

    // 运行结束后不算占用（终态 + 停止已核验）。
    const t2 = new JsonlTranscript(resolveTranscriptPath(ctx.runDir, occupantId), {
      runId: occupantId, agentId: "occupant", initialSeq: 10,
    });
    await t2.transitionState("pending", "completed", "seed_done");
    await t2.append("run.stop_verified", { outcome: "verified" });
    assert.equal((await consultCloneOccupancy(ctx.runDir, e0.path)).occupied, false, "终态且停止已核验 = 不占用");

    // 再占一次（停止未核验也算占用）：换代时旧克隆必须保留。
    await t2.append("run.stop_unverified", { outcome: "alive" });
    assert.equal((await consultCloneOccupancy(ctx.runDir, e0.path)).occupied, true, "停止未核验 = 占用");
    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    assert.equal(existsSync(e0.path), true, "有 cwd 占用的旧克隆保留");
    const entry = ctx.slot().entry;
    assert.deepEqual(entry.priors, [{ epoch: 0, head: git(ctx.repo, "rev-parse", "HEAD") }]);
  });
});

// ===== 17. runner 采用克隆时核对身份（sol #7） =====

test("LWC-20: RunManager 拒绝路径/目录名/分支不符的按代克隆描述符（零 spawn）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lwc-ident-"));
  const repo = makeRepo();
  try {
    const head = git(repo, "rev-parse", "HEAD");
    let spawns = 0;
    const manager = new RunManager({
      config: { registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry: async () => ({
        getAgent(id) { return { id, backend: "claude-code", cwd: repo, sessionReuse: "lead_workspace" }; },
        listAgents() { return []; },
      }),
      transcriptDir: dir,
      backendFor: () => ({
        supportsRoleContract: true, supportsSessionReuse: true, validateAgentPolicy() {},
        async spawn() { spawns += 1; throw new Error("must not spawn"); },
      }),
    });
    const reuse = {
      mode: "lead_workspace",
      opaqueUuid: deriveOpaqueUuid({ leadSession: "l", workspace: repo, agentId: "researcher" }),
      turn: "first",
    };
    const startWith = (path, branch, runId) => manager.start("researcher", {
      prompt: "x", readOnly: true, runId, sessionReuse: reuse,
      reuseWorktree: { path, branch }, snapshotGitHead: head,
    });

    // (a) 目录名不是 lw-<16hex>-e<n>。
    const badName = "lw-adopted";
    const badNamePath = join(dir, ".lead-workspace", "clones", badName);
    await createReadOnlyClone(repo, badName, { destPath: badNamePath, branchName: `wao/${badName}` });
    await assert.rejects(() => startWith(badNamePath, `wao/${badName}`, "run_lwc_id_a"),
      /lead_workspace_clone_identity_mismatch/, "目录名不符 → 拒绝");

    // (b) 路径不在 <runDir>/.lead-workspace/clones/ 下（名字形状对也不行）。
    const outsideName = "lw-0011223344556677-e0";
    const outsidePath = join(dir, "elsewhere", outsideName);
    mkdirSync(join(dir, "elsewhere"), { recursive: true });
    await createReadOnlyClone(repo, outsideName, { destPath: outsidePath, branchName: `wao/${outsideName}` });
    await assert.rejects(() => startWith(outsidePath, `wao/${outsideName}`, "run_lwc_id_b"),
      /lead_workspace_clone_identity_mismatch/, "路径不符 → 拒绝");

    // (c) 路径与名字都对，但实际当前分支不是 wao/<目录名>。
    const goodName = "lw-8899aabbccddeeff-e0";
    const goodPath = join(dir, ".lead-workspace", "clones", goodName);
    await createReadOnlyClone(repo, goodName, { destPath: goodPath, branchName: `wao/${goodName}` });
    git(goodPath, "checkout", "-q", "-b", "other-branch");
    await assert.rejects(() => startWith(goodPath, `wao/${goodName}`, "run_lwc_id_c"),
      /lead_workspace_clone_identity_mismatch/, "实际分支不符 → 拒绝");
    // 分支名不符（描述符给的与目录名推导的不一致）同样拒绝。
    git(goodPath, "checkout", "-q", `wao/${goodName}`);
    await assert.rejects(() => startWith(goodPath, "wao/some-other-branch", "run_lwc_id_d"),
      /lead_workspace_clone_identity_mismatch/, "描述符分支不符 → 拒绝");

    assert.equal(spawns, 0, "全部零 spawn");
  } finally {
    rm(dir);
    rm(repo);
  }
});

// ===== 18. 待回收记录：有界、只追加不覆盖（sol #5） =====

test("LWC-21: 待回收记录只追加不覆盖、同代去重、超过上限保留最新的 16 条（最旧的丢记录留目录）", () => {
  const record = (epoch, head) => ({ epoch, head: `${String(epoch).padStart(2, "0")}`.repeat(20).slice(0, 40) });
  // 只追加：不同代都留着、顺序按先后。
  const two = appendPendingCloneRecord(appendPendingCloneRecord([], record(0)), record(1));
  assert.deepEqual(two.map((g) => g.epoch), [0, 1]);
  // 不覆盖：同一代再写一次不产生第二条。
  const dedup = appendPendingCloneRecord(two, record(1));
  assert.deepEqual(dedup.map((g) => g.epoch), [0, 1]);
  // 有界：超过上限丢最旧的（目录保留，交给回收面扫目录处置）。
  let list = [];
  for (let epoch = 0; epoch < REUSE_SLOT_MAX_PENDING_CLONES + 4; epoch += 1) list = appendPendingCloneRecord(list, record(epoch));
  assert.equal(list.length, REUSE_SLOT_MAX_PENDING_CLONES);
  assert.equal(list[0].epoch, 4, "最旧的 4 条记录被丢掉（目录仍留在盘上）");
  assert.equal(list[list.length - 1].epoch, REUSE_SLOT_MAX_PENDING_CLONES + 3);
});

// ============================================================================
// 第 204 批续修第二轮（sol 复核 FIX_FIRST）
// ============================================================================

const LW_DAY = 24 * 60 * 60 * 1000;

/** 模块级用例的复用身份（与 dispatchRun 的键材料同维：带执行树形态标记）。 */
function moduleIdentity(repo, leadSession = "lead-lwc") {
  return { leadSession, workspace: repo, agentId: "researcher", tree: LEAD_WORKSPACE_CLONE_TREE };
}

/** 可续接的终态转录：completed + 绑定本 run 的非空 provider session id。 */
async function seedResumableRun(runDir, runId, agentId = "researcher") {
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId });
  await t.transitionState(null, "pending", "seed");
  await t.append("run.started", { backend: "test" });
  await t.append("session.created", { backend: "test", backendSessionId: `proc_seed_${runId}` });
  await t.transitionState("pending", "submitted", "seed");
  await t.transitionState("submitted", "completed", "seed_done");
}

/** 可注入写失败（其余读写照常）的槽存储包装。 */
function flakyStore(store, shouldFail) {
  return {
    dir: store.dir,
    io: store.io,
    readEntry: (keyHash) => store.readEntry(keyHash),
    deleteEntry: (keyHash) => store.deleteEntry(keyHash),
    listEntries: () => store.listEntries(),
    writeEntry: async (keyHash, entry) => {
      if (shouldFail()) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return store.writeEntry(keyHash, entry);
    },
  };
}

// ===== sol 新 #1：删前判脏要看索引 =====

test("LWC-22: skip-worktree 隐藏的已跟踪改动 → fresh 换代不删旧克隆；回收面保留（clone_index_flags）", async () => {
  await withLw({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const { keyHash } = ctx.slot();
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    // 已跟踪文件 a.txt：设 skip-worktree 后改它——`git status` 看不到这份改动。
    git(e0.path, "update-index", "--skip-worktree", "a.txt");
    writeFileSync(join(e0.path, "a.txt"), "hidden change\n", "utf8");
    assert.equal(git(e0.path, "status", "--porcelain"), "", "隐藏标记让 status 看着干净");

    await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
    await ctx.settle();
    assert.equal(existsSync(e0.path), true, "索引里有隐藏标记：不删");
    assert.equal(readFileSync(join(e0.path, "a.txt"), "utf8"), "hidden change\n", "被隐藏的改动原样在");
    const entry = ctx.slot().entry;
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }], "记录留在待回收列表");

    // 回收面同样保留并给闭集原因。
    const plan = await planLeadWorkspaceCloneReclaim({
      runDir: ctx.runDir, now: () => Date.now() + 2 * LW_DAY,
    });
    const item = plan.items.find((i) => i.cloneName === e0.name);
    assert.deepEqual([item.action, item.reason], ["keep", "clone_index_flags"]);
  });
});

// ===== sol 新 #2a：fresh 换代写槽失败 =====

test("LWC-23: fresh 换代写槽失败 → 新克隆被清掉、旧克隆原样；撤回后下一轮照常同代续接", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-wfail-fresh-"));
  const repo = makeRepo();
  try {
    const store = createReuseStore(runDir);
    let failWrites = false;
    const flaky = flakyStore(store, () => failWrites);
    const identity = moduleIdentity(repo);
    const keyHash = deriveReuseKeyHash(identity);
    const sha1 = git(repo, "rev-parse", "HEAD");
    const first = await resolveReuseTurn({ runDir, runId: "run_fresh_a", ...identity, reuseStore: flaky });
    assert.equal(first.kind, "first");
    const prepped = await prepareLeadWorkspaceClone({
      runDir, runId: "run_fresh_a", sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: flaky,
    });
    assert.equal(prepped.ok, true, JSON.stringify(prepped));
    await seedResumableRun(runDir, "run_fresh_a");
    const e0 = leadWorkspaceClonePath({ runDir, keyHash, epoch: 0 });
    assert.equal(git(e0.path, "rev-parse", "HEAD"), sha1);
    commitAnother(repo, "two\n"); // 源仓前进：下一轮的目标 SHA 会变

    // fresh 换代：认领阶段就把旧代写进 priors。
    const fresh = await resolveReuseTurn({ runDir, runId: "run_fresh_b", ...identity, fresh: true, reuseStore: flaky });
    assert.equal(fresh.kind, "first");
    assert.equal(fresh.epoch, 1);
    failWrites = true;
    const failed = await prepareLeadWorkspaceClone({
      runDir, runId: "run_fresh_b", sourceRoot: repo, keyHash, epoch: 1, turn: "first", reuseStore: flaky,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "slot_write_failed");
    const e1 = leadWorkspaceClonePath({ runDir, keyHash, epoch: 1 });
    assert.equal(existsSync(e1.path), false, "新代目录被清掉（不留无记录孤儿）");
    assert.equal(existsSync(e0.path), true, "旧克隆原样在（写槽失败发生在动旧代之前）");
    assert.equal(git(e0.path, "rev-parse", "HEAD"), sha1, "旧克隆未被改动");

    // 撤回认领：恢复的旧槽仍指向一个存在的目录。
    failWrites = false;
    assert.equal(await releaseReuseTurn({ runDir, claim: fresh.claim, reuseStore: flaky }), true);
    let entry = await store.readEntry(keyHash);
    assert.equal(entry.runId, "run_fresh_a");
    assert.deepEqual(entry.clone, { head: sha1 });
    assert.equal(existsSync(e0.path), true, "恢复的槽指向的目录存在");

    // 下一轮照常同代续接（不被迫换代）。
    const next = await resolveReuseTurn({ runDir, runId: "run_fresh_c", ...identity, reuseStore: flaky });
    assert.equal(next.kind, "resume");
    const resumed = await prepareLeadWorkspaceClone({
      runDir, runId: "run_fresh_c", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: flaky,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.turn, "resume");
    assert.equal(resumed.generationSwitch, null);
    assert.equal(resumed.path, e0.path);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== sol 新 #2b：同代续接写槽失败 → checkout 回旧 SHA =====

test("LWC-24: 同代续接对齐后写槽失败 → 克隆 checkout 回旧 SHA；撤回后下一轮仍同代续接、不换代", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-wfail-resume-"));
  const repo = makeRepo();
  try {
    const store = createReuseStore(runDir);
    let failWrites = false;
    const flaky = flakyStore(store, () => failWrites);
    const identity = moduleIdentity(repo);
    const keyHash = deriveReuseKeyHash(identity);
    const sha1 = git(repo, "rev-parse", "HEAD");
    const first = await resolveReuseTurn({ runDir, runId: "run_res_a", ...identity, reuseStore: flaky });
    assert.equal(first.kind, "first");
    const prepped = await prepareLeadWorkspaceClone({
      runDir, runId: "run_res_a", sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: flaky,
    });
    assert.equal(prepped.ok, true);
    await seedResumableRun(runDir, "run_res_a");
    const e0 = leadWorkspaceClonePath({ runDir, keyHash, epoch: 0 });
    const sha2 = commitAnother(repo, "two\n");

    const decision = await resolveReuseTurn({ runDir, runId: "run_res_b", ...identity, reuseStore: flaky });
    assert.equal(decision.kind, "resume");
    assert.equal(decision.epoch, 0);
    failWrites = true;
    const failed = await prepareLeadWorkspaceClone({
      runDir, runId: "run_res_b", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: flaky,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.reason, "slot_write_failed");
    assert.equal(git(e0.path, "rev-parse", "HEAD"), sha1, "写槽失败 → 克隆 checkout 回槽里记的旧 SHA");
    const entryAfterFailure = await store.readEntry(keyHash);
    assert.deepEqual(entryAfterFailure.clone, { head: sha1 }, "槽仍是旧值（写失败）——与磁盘一致");

    // 撤回认领 → 下一轮照旧同代续接（证明没有被迫换代）。
    failWrites = false;
    assert.equal(await releaseReuseTurn({ runDir, claim: decision.claim, reuseStore: flaky }), true);
    const next = await resolveReuseTurn({ runDir, runId: "run_res_c", ...identity, reuseStore: flaky });
    assert.equal(next.kind, "resume");
    const resumed = await prepareLeadWorkspaceClone({
      runDir, runId: "run_res_c", sourceRoot: repo, keyHash, epoch: 0, turn: "resume", reuseStore: flaky,
    });
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.turn, "resume", "同代续接");
    assert.equal(resumed.epoch, 0);
    assert.equal(resumed.generationSwitch, null, "不换代");
    assert.equal(git(resumed.path, "rev-parse", "HEAD"), sha2, "这一轮正常对齐到源仓当前 HEAD");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== sol 新 #3：槽锁只取键前 16 位 =====

test("LWC-25: 复用槽锁名只取槽键前 16 位（完整键与 16 位前缀同一把锁）；谱系锁行为不变", () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-lock-"));
  try {
    const full = "ab".repeat(32);
    const short = full.slice(0, 16);
    assert.equal(
      reuseSlotLockName(SESSION_REUSE_SLOT_LOCK_PURPOSE, runDir, full),
      reuseSlotLockName(SESSION_REUSE_SLOT_LOCK_PURPOSE, runDir, short),
      "有槽（完整键）与无槽孤儿（16 位前缀）落在同一把锁上",
    );
    assert.notEqual(
      reuseSlotLockName("lineage-reuse-slot", runDir, full),
      reuseSlotLockName("lineage-reuse-slot", runDir, short),
      "谱系槽锁仍用完整键（行为不变）",
    );
    assert.notEqual(
      reuseSlotLockName(SESSION_REUSE_SLOT_LOCK_PURPOSE, runDir, full),
      reuseSlotLockName("lineage-reuse-slot", runDir, full),
      "两种用途仍是两把锁",
    );
  } finally {
    rm(runDir);
  }
});

// ===== sol 新 #4：认领中断不丢待回收列表 =====

test("LWC-26: 换代时当前代没有 clone 记录 → 已有 priors 原样带过去；认领后未建克隆再接管仍在", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-priors-carry-"));
  const repo = makeRepo();
  try {
    const store = createReuseStore(runDir);
    const identity = moduleIdentity(repo);
    const keyHash = deriveReuseKeyHash(identity);
    const head0 = "1".repeat(40);
    const clock = Date.now();
    // 老槽：epoch 1，没有当前代的 clone 记录，但有待回收列表。
    await store.writeEntry(keyHash, {
      runId: "run_carry_a", updatedAt: clock - 2 * LW_DAY, epoch: 1, priors: [{ epoch: 0, head: head0 }],
    });
    const decision = await resolveReuseTurn({ runDir, runId: "run_carry_b", ...identity, fresh: true, reuseStore: store, now: clock });
    assert.equal(decision.kind, "first");
    assert.equal(decision.epoch, 2);
    let entry = await store.readEntry(keyHash);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: head0 }], "当前代没有 clone：已有列表原样带过去（不丢）");

    // 认领写槽后没建克隆就"退出"：下一轮按现有接管方式（转录缺失 + 过期）重新认领。
    const takeover = await resolveReuseTurn({
      runDir, runId: "run_carry_c", ...identity, reuseStore: store, now: clock + 6 * 60 * 1000,
    });
    assert.equal(takeover.kind, "first");
    entry = await store.readEntry(keyHash);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: head0 }], "接管后的槽里仍有之前所有 priors");

    // 当前代有 clone 记录时：追加它（只追加不覆盖）。
    const head1 = "2".repeat(40);
    await store.writeEntry(keyHash, {
      runId: "run_carry_d", updatedAt: clock - 2 * LW_DAY, epoch: 3,
      clone: { head: head1 }, priors: [{ epoch: 0, head: head0 }],
    });
    await resolveReuseTurn({ runDir, runId: "run_carry_e", ...identity, fresh: true, reuseStore: store, now: clock });
    entry = await store.readEntry(keyHash);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: head0 }, { epoch: 3, head: head1 }], "旧列表保留 + 当前代追加");
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== sol 新 #5：转录枚举不全按占用未知处理 =====

test("LWC-27: 转录枚举失败 = 占用未知：换代不删旧克隆、回收面保留", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-lwc-occ-unknown-"));
  const repo = makeRepo();
  try {
    const store = createReuseStore(runDir);
    const identity = moduleIdentity(repo);
    const keyHash = deriveReuseKeyHash(identity);
    const sha1 = git(repo, "rev-parse", "HEAD");
    const first = await resolveReuseTurn({ runDir, runId: "run_occ_a", ...identity, reuseStore: store });
    assert.equal(first.kind, "first");
    const prepped = await prepareLeadWorkspaceClone({
      runDir, runId: "run_occ_a", sourceRoot: repo, keyHash, epoch: 0, turn: "first", reuseStore: store,
    });
    assert.equal(prepped.ok, true);
    const e0 = leadWorkspaceClonePath({ runDir, keyHash, epoch: 0 });
    assert.equal(existsSync(e0.path), true);
    await seedResumableRun(runDir, "run_occ_a");
    // 一个真实的项目桶目录：注入的 io 在 stat 它时抛 EACCES（枚举失败）。
    const bucket = join(runDir, "projects", "seed-bucket");
    mkdirSync(bucket, { recursive: true });
    const failingIo = {
      statSync: (p) => {
        if (String(p).replace(/\\/g, "/").endsWith("/projects/seed-bucket")) {
          throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        }
        return statSync(p);
      },
    };

    const collected = await collectRunPathUsages(runDir, readTranscript, { io: failingIo });
    assert.equal(collected.ok, false);
    assert.equal(collected.why, "transcripts_unlistable");
    const occupancy = await consultCloneOccupancy(runDir, e0.path, readTranscript, { io: failingIo });
    assert.equal(occupancy.occupied, true, "枚举失败 = 占用未知 → 按占用");

    // 换代：占用未知 → 旧克隆保留，记录留在待回收列表。
    const fresh = await resolveReuseTurn({ runDir, runId: "run_occ_b", ...identity, fresh: true, reuseStore: store });
    assert.equal(fresh.kind, "first");
    const switched = await prepareLeadWorkspaceClone({
      runDir, runId: "run_occ_b", sourceRoot: repo, keyHash, epoch: fresh.epoch, turn: "first", reuseStore: store, io: failingIo,
    });
    assert.equal(switched.ok, true, JSON.stringify(switched));
    assert.equal(switched.pendingClones, 1, "旧代记录保留在待回收列表");
    assert.equal(existsSync(e0.path), true, "占用未知 → 换代不删旧克隆");
    const entry = await store.readEntry(keyHash);
    assert.deepEqual(entry.priors, [{ epoch: 0, head: sha1 }]);

    // 回收面：占用未知 → 保留（闭集原因）。
    const later = Date.now() + 2 * LW_DAY;
    const plan = await planLeadWorkspaceCloneReclaim({ runDir, now: () => later, io: failingIo });
    const item = plan.items.find((i) => i.cloneName === e0.name);
    assert.deepEqual([item.action, item.reason], ["keep", "transcripts_unlistable"]);
    // apply（按槽里的真实记录构造回收项）：占用未知 → 跳过，目录保留。
    const applied = await applyLeadWorkspaceCloneReclaim({
      runDir, item: { cloneName: e0.name, keyHash, recordedHead: sha1 }, now: () => later, io: failingIo,
    });
    assert.deepEqual(applied, { outcome: "skipped", reason: "in_use" }, "apply 同样按占用未知跳过");
    assert.equal(existsSync(e0.path), true);
  } finally {
    rm(runDir);
    rm(repo);
  }
});

// ===== sol 新 #6：runner 采用前复核叶目录 =====

test("LWC-28: 合规命名的克隆目录换成指向源仓的 junction（分支/HEAD 都对得上）→ runner 仍拒绝、零 spawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-lwc-leaf-"));
  const fakeSource = makeRepo();
  try {
    const leafName = "lw-0011223344556677-e0";
    const clonesRoot = join(dir, LEAD_WORKSPACE_STORE_DIR, "clones");
    mkdirSync(clonesRoot, { recursive: true });
    const leafPath = join(clonesRoot, leafName);
    // 源仓里切出与描述符一致的分支：分支与 HEAD 都对得上，只有"目录是联接点"不符。
    git(fakeSource, "checkout", "-q", "-b", `wao/${leafName}`);
    const head = git(fakeSource, "rev-parse", "HEAD");
    symlinkSync(fakeSource, leafPath, process.platform === "win32" ? "junction" : "dir");
    let spawns = 0;
    const manager = new RunManager({
      config: { registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000, timeout: 5000, retries: 0, defaultIsolation: "none" },
      readRegistry: async () => ({
        getAgent(id) { return { id, backend: "claude-code", cwd: fakeSource, sessionReuse: "lead_workspace" }; },
        listAgents() { return []; },
      }),
      transcriptDir: dir,
      backendFor: () => ({
        supportsRoleContract: true, supportsSessionReuse: true, validateAgentPolicy() {},
        async spawn() { spawns += 1; throw new Error("must not spawn"); },
      }),
    });
    await assert.rejects(
      () => manager.start("researcher", {
        prompt: "x", readOnly: true, runId: "run_lwc_leaf_a",
        sessionReuse: {
          mode: "lead_workspace",
          opaqueUuid: deriveOpaqueUuid({ leadSession: "l", workspace: fakeSource, agentId: "researcher" }),
          turn: "first",
        },
        reuseWorktree: { path: leafPath, branch: `wao/${leafName}` },
        snapshotGitHead: head,
      }),
      /lead_workspace_clone_identity_mismatch/,
      "叶目录是联接点 → 拒绝",
    );
    assert.equal(spawns, 0, "零 spawn");
  } finally {
    rm(dir);
    rm(fakeSource);
  }
});

// ===== 17. 槽里那一单还在跑时，fresh 的下一单照常派发（第 253 批） =====

test("LWC-29: 只读复用轮在跑时同身份 fresh:true 照常派发——独立槽/按代克隆/会话，共享槽不动；两单收口后不带 fresh 的仍续接在跑那单", async () => {
  let releaseGate = () => {};
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  await withLw({ gate }, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    assert.equal(r1.accepted, true);
    const { keyHash } = ctx.slot(); // 此刻只有共享槽
    const e0 = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash, epoch: 0 });
    const sharedSlotPath = join(ctx.runDir, ".session-reuse", `${keyHash}.json`);
    const sharedBefore = readFileSync(sharedSlotPath, "utf8");
    const routing1 = JSON.parse(ctx.argVal(0, "--session-reuse-json"));

    let r2;
    try {
      // 第一单还停在非终态（gate 未放行）：fresh 的下一单必须照常受理。
      r2 = await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true });
      assert.equal(r2.accepted, true, "槽忙不再拒绝 fresh 的只读复用派发");
      assert.equal(r2.providerSessionRouting, "first_turn_requested", "回执如实说首轮");
      assert.equal(readFileSync(sharedSlotPath, "utf8"), sharedBefore, "在跑那单的槽记录一个字不动");
      const slots = readdirSync(join(ctx.runDir, ".session-reuse")).filter((n) => n.endsWith(".json"));
      assert.equal(slots.length, 2, "fresh 那单认领自己的独立槽，共享槽仍在");
      const standaloneKey = slots.map((n) => n.replace(/\.json$/, "")).find((k) => k !== keyHash);
      assert.ok(standaloneKey, "独立槽键与共享槽不同");
      const e0b = leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash: standaloneKey, epoch: 0 });
      assert.equal(existsSync(e0b.path), true, "fresh 那单拿到自己的按代克隆");
      assert.notEqual(e0b.path, e0.path, "两单各有各的执行树");
      const routing2 = JSON.parse(ctx.argVal(1, "--session-reuse-json"));
      assert.equal(routing2.turn, "first");
      assert.notEqual(routing2.opaqueUuid, routing1.opaqueUuid, "独立的新 provider 会话");
      assert.equal(JSON.parse(ctx.argVal(1, "--reuse-worktree-json")).path, e0b.path,
        "runner 采用 fresh 那单自己的克隆");
      // 第 256 批：克隆准备会重写独立槽条目——独立标记必须随认领记录一起保留，否则回收面
      // 再也认不出这个槽（只能永远留着，槽文件只增不减）。
      const standaloneSlot = JSON.parse(readFileSync(join(ctx.runDir, ".session-reuse", `${standaloneKey}.json`), "utf8"));
      assert.equal(standaloneSlot.standalone, true, "克隆准备重写条目时保留独立槽标记");
      assert.equal(standaloneSlot.runId, r2.runId);
      assert.equal(typeof standaloneSlot.clone?.head, "string", "同一份认领记录里仍带克隆头");
    } finally {
      releaseGate(); // 断言失败也不把第一单挂在 gate 上（否则收尾等不到它）
    }

    await ctx.settle();
    assert.equal((await ctx.reuseEventOf(r2.runId)).turn, "first", "fresh 那单的审计事实是首轮");
    assert.equal(JSON.parse(readFileSync(sharedSlotPath, "utf8")).runId, r1.runId, "两单收口后共享槽仍指向原来那单");

    // 不带 fresh 的下一单照旧续接原来那单（fresh 那单没改共享槽这一代）。
    const r3 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    await ctx.settle();
    const spawn3 = ctx.state.spawns[2];
    assert.equal(r3.accepted, true);
    assert.equal(spawn3.routing.turn, "resume", "续接的仍是在跑收口那单");
    assert.equal(spawn3.routing.priorRunId, r1.runId);
    assert.equal(spawn3.routing.opaqueUuid, routing1.opaqueUuid, "续接同一代 uuid");
    assert.equal(spawn3.cwd, e0.path, "续接跑在共享槽这一代的克隆里");
    assert.equal(spawn3.head, sha1);
    assert.equal(JSON.parse(readFileSync(sharedSlotPath, "utf8")).runId, r3.runId, "此时共享槽才换成本单");
  });
});

// ===== 18. 独立槽换代仍用独立身份；克隆准备失败只撤回独立槽（第 253 批续修） =====

test("LWC-30: 独立槽在克隆准备时换代（generationSwitch）仍用独立身份算会话 id——不与共享槽同代撞同一条会话", async () => {
  await withLw({}, async (ctx) => {
    // 只读复用轮的完整身份（与 runDispatch 的键材料逐项一致）。
    const readOnlyIdentity = {
      leadSession: "lead-lwc",
      workspace: ctx.repo,
      agentId: "researcher",
      laneFingerprint: laneFingerprint({
        backend: "claude-code", modelId: "model-lw", providerID: null, providerKey: null,
      }),
      roleSha256: "none",
      tree: LEAD_WORKSPACE_CLONE_TREE,
    };
    const sharedKey = deriveReuseKeyHash(readOnlyIdentity);
    const sharedSlotPath = join(ctx.runDir, ".session-reuse", `${sharedKey}.json`);
    // 共享槽停在第 1 代、且那一单还在跑（非终态转录）：同代会话 id 就是下面这条。
    const holderRun = "run_shared_gen1";
    const holder = new JsonlTranscript(join(ctx.runDir, `${holderRun}.jsonl`), { runId: holderRun, agentId: "researcher" });
    await holder.transitionState(null, "pending", "seed");
    await holder.append("run.started", { backend: "claude-code", cwd: ctx.repo });
    await holder.transitionState("pending", "submitted", "seed");
    mkdirSync(join(ctx.runDir, ".session-reuse"), { recursive: true });
    writeFileSync(sharedSlotPath, JSON.stringify({ runId: holderRun, updatedAt: Date.now(), epoch: 1 }), "utf8");
    const sharedBefore = readFileSync(sharedSlotPath, "utf8");

    // 独立槽的第 0 代克隆目录预先存在但槽里没有记录 → 克隆准备会换代到第 1 代。
    const standaloneKey = deriveReuseKeyHash({ ...readOnlyIdentity, standaloneRunId: "run_par_253" });
    mkdirSync(leadWorkspaceClonePath({ runDir: ctx.runDir, keyHash: standaloneKey, epoch: 0 }).path, { recursive: true });

    const r = await ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true, runId: "run_par_253" });
    await ctx.settle();
    assert.equal(r.accepted, true);
    const routing = JSON.parse(ctx.argVal(0, "--session-reuse-json"));
    assert.equal(routing.turn, "first", "换代后仍是首轮");
    const sharedGen1Uuid = deriveOpaqueUuid({ ...readOnlyIdentity, epoch: 1 });
    assert.notEqual(routing.opaqueUuid, sharedGen1Uuid,
      "不能拿共享槽同代的会话 id（否则两单会并发驱动同一条 provider 会话）");
    assert.notEqual(routing.opaqueUuid, deriveOpaqueUuid(readOnlyIdentity), "也不是共享槽第 0 代");
    assert.equal(routing.opaqueUuid,
      deriveOpaqueUuid({ ...readOnlyIdentity, standaloneRunId: "run_par_253", epoch: 1 }),
      "换代沿用认领时的完整身份（含 standaloneRunId）");
    assert.equal(readFileSync(sharedSlotPath, "utf8"), sharedBefore, "共享槽一个字不动");
  });
});

test("LWC-31: 槽忙时带 fresh、克隆准备失败 → 撤回只删独立槽，共享槽原样", async () => {
  let releaseGate = () => {};
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  await withLw({ gate }, async (ctx) => {
    const r1 = await ctx.dispatch({ agentId: "researcher", readOnly: true });
    assert.equal(r1.accepted, true);
    const { keyHash } = ctx.slot();
    const sharedSlotPath = join(ctx.runDir, ".session-reuse", `${keyHash}.json`);
    const sharedBefore = readFileSync(sharedSlotPath, "utf8");
    // 让独立槽那单在认领之后、建克隆时失败：源仓不再是 Git 顶层（source_unavailable）。
    rmSync(join(ctx.repo, ".git"), { recursive: true, force: true });
    try {
      await assert.rejects(
        () => ctx.dispatch({ agentId: "researcher", readOnly: true, fresh: true }),
        /could not be prepared \(source_unavailable\)/,
        "克隆建不出来就零派发（不降级）",
      );
      const slots = readdirSync(join(ctx.runDir, ".session-reuse")).filter((n) => n.endsWith(".json"));
      assert.deepEqual(slots, [`${keyHash}.json`], "独立槽已撤回，只剩共享槽");
      assert.equal(readFileSync(sharedSlotPath, "utf8"), sharedBefore, "共享槽原样（撤回没碰它）");
    } finally {
      releaseGate();
    }
  });
});
