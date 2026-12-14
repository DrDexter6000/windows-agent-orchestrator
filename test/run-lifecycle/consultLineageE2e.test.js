// test/run-lifecycle/consultLineageE2e.test.js
//
// 第 163 批（TD-371）：会审谱系续接的端到端——不用派发/更新替身：
//   真实 Git 仓 + 真实谱系克隆 + 真实 dispatchRun → detached runner 的 runMain（进程内、
//   与生产同一份 argv/stdin 交接）→ RunManager.start → 本地假后端（只替身 provider，
//   不替身任何 WAO 代码）。后端替身的会话事实由收到的 task.sessionReuse 决定：带信封
//   就把 opaqueUuid 当 provider 会话 id 上报；拒绝续接的变体显式失败。
//
// 钉住：第二轮保留同一路径、同一会话身份、实际派发 turn:resume；源仓 HEAD 在冻结后
// 移动，第二轮仍钉在冻结 SHA；后端不接/不支持/地址不可用时席位记 resumeOff 并新开；
// 两个认领者真正并发只起一个进程、另一个 busy；退役删除在锁内完成、退役代不可再认领；
// 最终发给后端的那一条消息里标记/只读合同/两个 SHA/简报的顺序与次数；源仓 .git 不被
// 改动；谱系席的 runs resume 被拒绝重放。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { runConsult, rerenderConsultFromRecord } from "../../src/application/consultService.js";
import { dispatchRun } from "../../src/application/runDispatch.js";
import { runBackground, runMain } from "../../src/backgroundRunner.js";
import { turnPrompt } from "../../src/backends/processBackend.js";
import { RESUMED_INSTRUCTIONS_HEADER } from "../../src/application/roleContract.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { readRegistry, registryFromDoc as readRegistryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { readTranscript, findState } from "../../src/transcript.js";import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import {
  CONSULT_LINEAGE_REUSE_MAX_AGE_MS,
  applyConsultLineageReclaim,
  consultSlotLockName,
  createConsultLineageStore,
  planConsultLineageReclaim,
} from "../../src/application/consultLineage.js";
import { probeExclusiveLock } from "../../src/application/exclusiveLock.js";
import { inspectLineageClone } from "../../src/application/worktreeReclaim.js";

// 本测试可能运行在 WAO worker 进程内：nested-dispatch 守卫（0047）按 WAO_IN_WORKER 血统标记
// 拒绝向下派发，真实 dispatchRun 根本走不到。测试进程删除血统标记并启用守卫自带的 Lead 豁免
// （WAO_ALLOW_NESTED_DISPATCH=1），模拟普通 Lead/Host 侧调用环境——只影响本测试进程。
delete process.env.WAO_IN_WORKER;
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

const rm = (dir) => rmSync(dir, { recursive: true, force: true });
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), "wao-e2e-repo-"));
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "T");
  writeFileSync(join(root, "a.txt"), "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return root;
}

function commitAnother(root, text) {
  writeFileSync(join(root, "a.txt"), text);
  git(root, "commit", "-q", "-am", "next");
  return git(root, "rev-parse", "HEAD");
}

function hashGitDir(root) {
  const h = createHash("sha256");
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      let isDir = false;
      try { readdirSync(p); isDir = true; } catch { isDir = false; }
      if (isDir) walk(p, rel ? `${rel}/${name}` : name);
      else { h.update(rel ? `${rel}/${name}` : name); h.update(readFileSync(p)); }
    }
  };
  walk(join(root, ".git"), "");
  return h.digest("hex");
}

/** 本地假后端：只替身 provider。process 家族同形（resumeKeepsSessionInstructions，转录里 proc_ 占位 + 运行期会话绑定）。 */
class FakeLineageBackend {
  supportsRoleContract = true;
  supportsSessionReuse = true;
  // 第 165 批：派发按真实后端能力推导 correctable，runner 重放时同一能力须在场。
  supportsInFlightCorrection = true;
  resumeKeepsSessionInstructions = true;
  replayByRespawn = true;
  constructor(state) { this.state = state; }
  validateAgentPolicy() {}
  sessionReuseUnavailableReason() { return this.state.unavailable ?? null; }
  canResumeWithRecoveredSessionId(id) { return this.state.canResume ? this.state.canResume(id) : true; }
  async spawn(agent, task) {
    const s = this.state;
    const n = s.spawns.length + 1;
    s.spawns.push({
      n,
      cwd: agent.cwd,
      head: git(agent.cwd, "rev-parse", "HEAD"),
      task,
      // 最终送给后端的那一条消息：与真实 claude-code/codex 同一个 turnPrompt。
      message: turnPrompt(this, task),
    });
    if (s.spawnGate) await s.spawnGate;
    const reject = s.rejectResume && task.sessionReuse?.turn === "resume";
    const providerId = task.sessionReuse?.opaqueUuid;
    const gate = s.eventsGate;
    return {
      backend: "process",
      backendSessionId: `proc_${9000 + n}`,
      messageId: `m${n}`,
      admittedSeq: n,
      ...(providerId && !reject ? { providerSessionId: () => providerId } : {}),
      async *events() {
        if (gate) await gate;
        if (reject) {
          yield { kind: "done", reason: "failed", error: "provider refused to resume the session" };
          return;
        }
        yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "Q1: PASS\nQ2: A\n" }] };
        yield { kind: "done", reason: "completed" };
      },
      abort: async () => {},
      isAlive: () => false,
    };
  }
}

async function withE2e(opts, fn) {
  const repo = makeRepo();
  const base = mkdtempSync(join(tmpdir(), "wao-e2e-"));
  const runDir = join(base, "runs");
  const consultsDir = join(base, "consults");
  const registryPath = join(base, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    agents: { seat_a: { backend: "claude-code", binary: "fake-claude", cwd: repo, model: { id: "model-seat" } } },
  }), "utf8");
  // 第 266 批：会审扇出接**入口合成的注册表句柄**（服务不再读盘；席位派发同一个）。
  const registryHandle = readRegistryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), loadLanesConfig());
  const state = { spawns: [], ...opts };
  const backend = new FakeLineageBackend(state);
  const runners = [];
  const ctx = {
    repo, base, runDir, consultsDir, registryPath, state, backend, runners, beforeRunner: null, launches: [],
  };
  const dispatchFn = async (input) => {
    const launches = [];
    const spawnFn = (_exec, args) => {
      const stdin = new PassThrough();
      launches.push({ args, stdin });
      return { stdin, pid: 4000 + launches.length, unref() {}, kill() {}, on() {}, once() {} };
    };
    const result = await dispatchRun({ ...input, spawnFn, userEnvReader: async () => undefined });
    if (result?.accepted !== true) return result;
    const launch = launches[0];
    ctx.launches.push(launch.args);
    if (ctx.beforeRunner) await ctx.beforeRunner();
    // 与生产同一条 runner 入口（argv 解析、提示词 stdin 交接与摘要核对、路由/克隆/快照参数）。
    // runner 进程里失败的 run 以异常收口（退出码非 0）；进程内 catch 掉，结果以转录为准。
    ctx.runners.push(runMain(launch.args.slice(1), {
      stdin: launch.stdin, stdout: { write() {} }, backendFor: () => backend,
    }).catch(() => null));
    return result;
  };
  ctx.input = (extra = {}) => ({
    briefText: "会审任务书\n\n## Q1 方案可行吗\n\nQ2: 首选哪个\n",
    seats: [{ agentId: "seat_a" }],
    registryPath,
    // 第 266 批：入口读取结果（句柄 + 车道事实）整个交给会审服务。
    registryAttempt: { registry: registryHandle, error: null, laneFacts: registryHandle },
    runDir,
    consultsDir,
    workspaceRoot: repo,
    pollIntervalMs: 50,
    budgetFloorMs: 0,
    budgetMs: 60000,
    env: {},
    dispatchFn,
    backendForFn: () => backend,
    userEnvReader: async () => undefined,
    ...extra,
  });
  ctx.settle = async () => { await Promise.all(ctx.runners.splice(0)); };
  ctx.releaseEvents = () => {};
  ctx.holdEvents = () => { ctx.state.eventsGate = new Promise((resolve) => { ctx.releaseEvents = resolve; }); };
  try {
    return await fn(ctx);
  } finally {
    ctx.releaseEvents(); // 断言先失败时也放行，否则下一行永远等不完，真正的失败被"pending promise"盖住
    await Promise.allSettled(ctx.runners.splice(0));
    rm(repo);
    rm(base);
  }
}

test("E2E-1: 第二轮保留同一路径与会话身份、实际派发 turn:resume；源仓 HEAD 在冻结后移动仍钉冻结 SHA；最终消息顺序与次数；源仓 .git 未被改动", async () => {
  await withE2e({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const gitBefore = hashGitDir(ctx.repo);
    const r1 = await runConsult(ctx.input({ briefText: "第一轮任务书\n\n## Q1 旧问题唯一标记 OLD-BRIEF\n" }));
    await ctx.settle();
    assert.equal(hashGitDir(ctx.repo), gitBefore, "第一轮（建克隆、跑 runner）没有改动源仓 .git 下的任何文件");
    assert.deepEqual(r1.seats[0].resumeOff, { reason: "no_parent_round" });
    const first = ctx.state.spawns[0];
    assert.equal(first.task.sessionReuse.turn, "first");
    assert.equal(first.head, sha1);
    assert.match(first.cwd.replace(/\\/g, "/"), /\/\.consult-lineage\/clones\/consult-[0-9a-f]{16}-b1$/, "席位跑在 WAO 自己目录里谱系稳定路径的克隆里");
    assert.equal(existsSync(join(ctx.repo, ".wao-worktrees")), false, "被审仓里没有多出任何目录");

    // 源仓前进到 sha2，作为第二轮的冻结目标；runner 起动前源仓又前进到 sha3。
    const sha2 = commitAnother(ctx.repo, "two\n");
    let sha3 = null;
    ctx.beforeRunner = async () => { sha3 = commitAnother(ctx.repo, "three\n"); ctx.beforeRunner = null; };
    const r2 = await runConsult(ctx.input({
      briefText: "第二轮任务书\n\n## Q1 新问题唯一标记 NEW-BRIEF\n\nQ2: 继续\n", follows: r1.consultId,
    }));
    await ctx.settle();
    const second = ctx.state.spawns[1];
    assert.ok(sha3 && sha3 !== sha2, "冻结之后源仓确实又前进了");
    assert.equal(r2.targetSha, sha2);
    assert.equal(second.task.sessionReuse.turn, "resume", "实际派发的是 turn:resume");
    assert.equal(second.task.sessionReuse.priorRunId, r1.seats[0].runId);
    assert.equal(second.task.sessionReuse.opaqueUuid, first.task.sessionReuse.opaqueUuid, "同一会话身份");
    assert.equal(second.cwd, first.cwd, "同一克隆路径");
    assert.equal(second.head, sha2, "源仓 HEAD 移动后，第二轮仍钉在冻结 SHA（不是 sha3，也没有 frozen_base_mismatch 整席失败）");
    assert.equal(r2.seats[0].runState, "completed");
    assert.deepEqual(r2.seats[0].resumedFrom, { runId: r1.seats[0].runId, consultId: r1.consultId, round: 1 });
    assert.equal(r2.seats[0].resumeOff, undefined);
    assert.equal(r2.seats[0].providerSessionRelation, "resumed_own");

    // 最终送给后端的那一条消息：[WAO control plane] 标记 → 只读合同 → 两个 SHA → 本轮简报。
    const msg = second.message;
    const count = (needle) => msg.split(needle).length - 1;
    assert.equal(count(RESUMED_INSTRUCTIONS_HEADER), 1, "[WAO control plane] 重述头恰一次");
    assert.equal(count("READ-ONLY EXECUTION CONTRACT"), 1, "只读合同正文恰一次（不再被 turnPrompt 重述第二遍）");
    assert.equal(count(sha1), 1);
    assert.equal(count(sha2), 2, "本轮 SHA：一次是'本轮审查的提交'，一次是'以它为准'");
    assert.equal(count("NEW-BRIEF"), 1);
    assert.equal(count("OLD-BRIEF"), 0, "不重发旧简报");
    assert.equal(msg.indexOf(RESUMED_INSTRUCTIONS_HEADER), 0, "消息以标记头开头");
    assert.ok(RESUMED_INSTRUCTIONS_HEADER.length < msg.indexOf("READ-ONLY EXECUTION CONTRACT"));
    assert.ok(msg.indexOf("READ-ONLY EXECUTION CONTRACT") < msg.indexOf(sha1));
    assert.ok(msg.indexOf(sha1) < msg.indexOf(sha2));
    assert.ok(msg.indexOf(sha2) < msg.indexOf("NEW-BRIEF"));

    // 重读（consult show 同一投影）：确认是定格的、与创建时一致。
    const reread = await rerenderConsultFromRecord({
      record: r2.record, runDir: ctx.runDir, consultsDir: ctx.consultsDir, env: {},
    });
    assert.deepEqual(reread.seats[0].resumedFrom, r2.seats[0].resumedFrom);
    assert.equal(reread.bricks.sessionIndependence, r2.bricks.sessionIndependence);
  });
});

test("E2E-2: 后端不能/不愿续接：令牌缺失与能力不支持 → 照常新开（不带复用信封）；会话地址不可用 → 新一代；后端拒绝 → resume_rejected", async () => {
  // a) 令牌缺失（claude-code 形态）：照常新开，普通只读派发，不建谱系克隆。
  await withE2e({ unavailable: "token_required" }, async (ctx) => {
    const r1 = await runConsult(ctx.input());
    await ctx.settle();
    assert.deepEqual(r1.seats[0].resumeOff, { reason: "claude_token_mode_off" });
    const spawn = ctx.state.spawns[0];
    assert.equal(spawn.task.sessionReuse, undefined, "没有复用信封");
    assert.equal(ctx.launches[0].includes("--session-reuse-json"), false);
    assert.doesNotMatch(spawn.cwd.replace(/\\/g, "/"), /consult-[0-9a-f]{16}-b\d+/, "不是谱系克隆");
    assert.equal(r1.seats[0].providerSessionRelation, "fresh");
  });
  // b) 取回的会话 id 地址不可用：新一代、新路径、旧目录保留。
  await withE2e({ canResume: () => false }, async (ctx) => {
    const r1 = await runConsult(ctx.input());
    await ctx.settle();
    const r2 = await runConsult(ctx.input({ follows: r1.consultId }));
    await ctx.settle();
    const [a, b] = ctx.state.spawns;
    assert.equal(b.task.sessionReuse.turn, "first", "不冒充续接");
    assert.notEqual(b.task.sessionReuse.opaqueUuid, a.task.sessionReuse.opaqueUuid);
    assert.match(b.cwd.replace(/\\/g, "/"), /-b2$/);
    assert.equal(existsSync(a.cwd), true, "旧克隆保留");
    assert.deepEqual(r2.seats[0].resumeOff, { reason: "session_unaddressable" });
  });
  // c) 已请求续接，后端拒绝（run 失败、没有确认）：回执 resume_rejected，不写 resumedFrom。
  await withE2e({ rejectResume: true }, async (ctx) => {
    const r1 = await runConsult(ctx.input());
    await ctx.settle();
    const r2 = await runConsult(ctx.input({ follows: r1.consultId }));
    await ctx.settle();
    assert.equal(ctx.state.spawns[1].task.sessionReuse.turn, "resume");
    assert.equal(r2.seats[0].runState, "failed");
    assert.equal(r2.seats[0].resumedFrom, undefined);
    assert.deepEqual(r2.seats[0].resumeOff, { reason: "resume_rejected" });
    assert.equal(r2.seats[0].providerSessionRelation, "unknown");
    assert.equal(/全部已按新会话模式启动/.test(r2.bricks.sessionIndependence), false);
  });
});

test("E2E-3: 两个认领者真正并发（跟随同一父轮）：只起一个进程，另一个 busy 且零进程", async () => {
  await withE2e({}, async (ctx) => {
    const r1 = await runConsult(ctx.input());
    await ctx.settle();
    assert.equal(ctx.state.spawns.length, 1);
    ctx.holdEvents(); // 赢家的席位保持在跑
    const quick = { budgetMs: 0, budgetFloorMs: 0 };
    const [a, b] = await Promise.all([
      runConsult(ctx.input({ ...quick, follows: r1.consultId })),
      runConsult(ctx.input({ ...quick, follows: r1.consultId })),
    ]);
    // 等赢家的 runner 走到 spawn（进程只会在这里被起一次）。
    for (let i = 0; i < 1200 && ctx.state.spawns.length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
    const seats = [a.seats[0], b.seats[0]];
    const dispatched = seats.filter((s) => s.runId !== null);
    const blocked = seats.filter((s) => s.runId === null);
    assert.equal(dispatched.length, 1, "只有一个认领者派发");
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0].runState, "not_dispatched");
    assert.deepEqual(blocked[0].resumeOff, { reason: "busy" });
    assert.equal(ctx.state.spawns.length, 2, "第一轮 1 个 + 本轮赢家 1 个：输家零进程");
    ctx.releaseEvents();
    await ctx.settle();
  });
});

test("E2E-4: 退役删除在槽锁内完成；删除失败的退役代不可再被认领；之后新一代新开", async () => {
  await withE2e({}, async (ctx) => {
    const r1 = await runConsult(ctx.input());
    await ctx.settle();
    const clonePath = ctx.state.spawns[0].cwd;
    const lastTs = Math.max(...(await readTranscript(resolveTranscriptPath(ctx.runDir, r1.seats[0].runId)))
      .map((e) => Date.parse(e.ts ?? "")).filter(Number.isFinite));
    const later = lastTs + CONSULT_LINEAGE_REUSE_MAX_AGE_MS + 1000;
    const inspectCloneFn = inspectLineageClone;
    const plan = await planConsultLineageReclaim({ runDir: ctx.runDir, now: () => lastTs + 60_000, inspectCloneFn });
    assert.deepEqual(plan.items.map((i) => [i.action, i.reason]), [["keep", "recently_used"]], "刚用完不到 3 天");
    const due = await planConsultLineageReclaim({ runDir: ctx.runDir, now: () => later, inspectCloneFn });
    assert.deepEqual(due.items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]], "停止已核验、用完超过 3 天");
    const keyHash = due.items[0].keyHash;
    const lockName = consultSlotLockName(createConsultLineageStore(ctx.runDir), keyHash);
    const entryPath = join(ctx.runDir, ".consult-lineage", `${keyHash}.json`);

    let lockProbe = null;
    let stateAtRemoval = null;
    const failed = await applyConsultLineageReclaim({
      runDir: ctx.runDir, item: due.items[0], now: () => later, inspectCloneFn,
      removeFn: () => {
        lockProbe = probeExclusiveLock(lockName); // 同步发起：此刻锁被持有 → true
        stateAtRemoval = JSON.parse(readFileSync(entryPath, "utf8")).state;
      },
    });
    assert.equal(failed.outcome, "delete_failed", "目录还在 = 没删成");
    assert.equal(await lockProbe, true, "删除在槽锁内");
    assert.equal(stateAtRemoval, "retired", "先标退役");
    assert.equal(existsSync(clonePath), true);

    // 退役代不可再被认领：follows 它的会审不续接，开新一代、新路径。
    const r2 = await runConsult(ctx.input({ follows: r1.consultId }));
    await ctx.settle();
    assert.deepEqual(r2.seats[0].resumeOff, { reason: "generation_retired" });
    const second = ctx.state.spawns[1];
    assert.equal(second.task.sessionReuse.turn, "first");
    assert.match(second.cwd.replace(/\\/g, "/"), /-b2$/);

    // 重试：退役代无需再等 3 天，真删；旧代记录随之清空。
    const deleted = await applyConsultLineageReclaim({
      runDir: ctx.runDir, item: due.items[0], now: () => later, inspectCloneFn,
    });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(existsSync(clonePath), false);
    assert.equal(existsSync(second.cwd), true, "新一代的克隆不受影响");
    const entry = await createConsultLineageStore(ctx.runDir).readEntry(keyHash);
    assert.deepEqual(entry.prior.map((g) => [g.branch, g.clone, g.state]), [[1, null, "retired"]]);
  });
});

test("E2E-5: runs resume 拒绝重放谱系席（恢复身份无法从转录证明）；转录字节不变、零新进程", async () => {
  await withE2e({}, async (ctx) => {
    ctx.holdEvents();
    const r1 = await runConsult(ctx.input({ budgetMs: 0, budgetFloorMs: 0 }));
    for (let i = 0; i < 1200 && ctx.state.spawns.length < 1; i += 1) await new Promise((r) => setTimeout(r, 25));
    const runId = r1.seats[0].runId;
    const transcriptPath = resolveTranscriptPath(ctx.runDir, runId);
    // 等启动事实落齐再快照：session.created 之后 runner 还会写 prompt.sent、
    // run.submitted、pending→submitted 迁移，以及 waitForCompletion 的 run.wait_policy；
    // 只等其中一部分会在"合法追加"之间留下时间窗（曾把后续事件误判成拒绝写入）。
    for (let i = 0; i < 1200; i += 1) {
      const events = await readTranscript(transcriptPath).catch(() => []);
      if (findState(events) === "submitted"
        && events.some((e) => e.type === "run.submitted")
        && events.some((e) => e.type === "run.wait_policy")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const before = readFileSync(transcriptPath);
    const manager = new RunManager({
      config: { runDir: ctx.runDir, registry: ctx.registryPath, pollInterval: 10 },
      readRegistry: (p, lanes) => readRegistry(p, lanes),
      backendFor: () => ctx.backend,
    });
    await assert.rejects(
      () => manager.resume(runId, { runDir: ctx.runDir, registry: ctx.registryPath }),
      /consult_lineage_not_replayable/,
    );
    assert.deepEqual(readFileSync(transcriptPath), before, "拒绝发生在任何追加/起进程之前");
    assert.equal(ctx.state.spawns.length, 1, "零新进程");
    ctx.releaseEvents();
    await ctx.settle();
  });
});

test("E2E-6: RunManager.start 的快照门：新建的（普通只读）克隆钉在快照提交（源仓已前进）；采用的克隆 HEAD 不符 / 缺克隆 → 零 spawn 拒绝", async () => {
  await withE2e({}, async (ctx) => {
    const sha1 = git(ctx.repo, "rev-parse", "HEAD");
    const sha2 = commitAnother(ctx.repo, "two\n");
    const registry = { agents: { seat_a: { backend: "claude-code", binary: "fake-claude", cwd: ctx.repo, model: { id: "model-seat" } } } };
    const bg = async (extra) => {
      try {
        return await runBackground({
          agentId: "seat_a", prompt: "p", registry, runDir: ctx.runDir, readOnly: true,
          backendFor: () => ctx.backend, waitTimeout: 5000, pollInterval: 10, ...extra,
        });
      } catch (error) {
        return { threw: String(error?.message ?? error) };
      }
    };
    // 非谱系的会审席（普通只读私有克隆）：钉在快照 sha1，源仓前进到 sha2 也不拒绝。
    const ok = await bg({ snapshotGitHead: sha1 });
    assert.equal(ok.completed, true, JSON.stringify(ok));
    assert.equal(ctx.state.spawns[0].head, sha1, "执行树钉在快照提交，不是源仓此刻的 HEAD");

    // 谱系路由必须带克隆与快照。
    const routing = { mode: "consult_lineage", opaqueUuid: "00000000-0000-4000-8000-000000000001", turn: "first" };
    const missing = await bg({ sessionReuse: routing, snapshotGitHead: sha1 });
    assert.match(missing.threw ?? JSON.stringify(missing), /requires reuseWorktree and snapshotGitHead/);

    // 采用的克隆 HEAD 不是快照提交 → 拒绝，零 spawn。
    const clone = join(ctx.repo, ".wao-worktrees", "adopted");
    git(ctx.repo, "clone", "-q", "--shared", "--no-checkout", ctx.repo, clone);
    git(clone, "checkout", "-q", "-b", "wao/adopted", sha1);
    const spawnsBefore = ctx.state.spawns.length;
    const wrong = await bg({
      sessionReuse: routing, snapshotGitHead: sha2, reuseWorktree: { path: clone, branch: "wao/adopted" },
    });
    assert.match(wrong.threw ?? JSON.stringify(wrong), /consult_lineage_clone_head_mismatch/);
    assert.equal(ctx.state.spawns.length, spawnsBefore, "零 spawn");

    // 快照与交付/frozenGitHead 不兼容。
    const both = await bg({ snapshotGitHead: sha1, frozenGitHead: sha2 });
    assert.match(both.threw ?? JSON.stringify(both), /snapshotGitHead requires/);
  });
});

test("E2E-7: 会审建在链接工作树里：克隆照样在 WAO 目录，回收计划不依赖源仓就看得到它", async () => {
  await withE2e({}, async (ctx) => {
    const linked = join(mkdtempSync(join(tmpdir(), "wao-e2e-linked-")), "wt");
    git(ctx.repo, "worktree", "add", "-q", linked, "-b", "wt-consult");
    try {
      const r1 = await runConsult(ctx.input({ workspaceRoot: linked }));
      await ctx.settle();
      const spawn1 = ctx.state.spawns[0];
      assert.match(spawn1.cwd.replace(/\\/g, "/"), /\/\.consult-lineage\/clones\/consult-/, "克隆在 WAO 目录，不在链接工作树里");
      assert.equal(existsSync(join(linked, ".wao-worktrees")), false);
      const lastTs = Math.max(...(await readTranscript(resolveTranscriptPath(ctx.runDir, r1.seats[0].runId)))
        .map((e) => Date.parse(e.ts ?? "")).filter(Number.isFinite));
      const plan = await planConsultLineageReclaim({
        runDir: ctx.runDir, now: () => lastTs + CONSULT_LINEAGE_REUSE_MAX_AGE_MS + 1000, inspectCloneFn: inspectLineageClone,
      });
      assert.deepEqual(plan.items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]]);
      assert.equal(typeof plan.items[0].workspace, "string", "计划带这条谱系的源工作区（主检出）");
    } finally {
      rm(join(linked, ".."));
    }
  });
});

test("E2E-8: 同一仓库换工作树续接：树 A → 中途删掉 → 树 B → 主检出，三轮同一会话同一克隆（键认主检出，不认发起的工作树）", async () => {
  await withE2e({}, async (ctx) => {
    const baseA = mkdtempSync(join(tmpdir(), "wao-e2e-wta-"));
    const wtA = join(baseA, "wt");
    git(ctx.repo, "worktree", "add", "-q", wtA, "-b", "wt-a");
    const baseB = mkdtempSync(join(tmpdir(), "wao-e2e-wtb-"));
    const wtB = join(baseB, "wt");
    git(ctx.repo, "worktree", "add", "-q", wtB, "-b", "wt-b");
    try {
      const r1 = await runConsult(ctx.input({ workspaceRoot: wtA }));
      await ctx.settle();
      assert.deepEqual(r1.seats[0].resumeOff, { reason: "no_parent_round" });
      const first = ctx.state.spawns[0];
      const uuid = first.task.sessionReuse.opaqueUuid;
      const clonePath = first.cwd;

      // 树 A 删掉：第 2 轮从树 B follows，照样续上同一会话同一克隆。
      rmSync(baseA, { recursive: true, force: true });
      const sha2 = commitAnother(wtB, "two\n");
      const r2 = await runConsult(ctx.input({ workspaceRoot: wtB, follows: r1.consultId }));
      await ctx.settle();
      const second = ctx.state.spawns[1];
      assert.equal(second.task.sessionReuse.turn, "resume");
      assert.equal(second.task.sessionReuse.opaqueUuid, uuid, "同一 provider 会话身份");
      assert.equal(second.cwd, clonePath, "同一克隆路径");
      assert.equal(second.head, sha2);
      assert.deepEqual(r2.seats[0].resumedFrom, { runId: r1.seats[0].runId, consultId: r1.consultId, round: 1 });

      // 第 3 轮从主检出 follows：仍同一会话、同一克隆。
      const sha3 = commitAnother(ctx.repo, "three\n");
      const r3 = await runConsult(ctx.input({ workspaceRoot: ctx.repo, follows: r2.consultId }));
      await ctx.settle();
      const third = ctx.state.spawns[2];
      assert.equal(third.task.sessionReuse.turn, "resume");
      assert.equal(third.task.sessionReuse.opaqueUuid, uuid);
      assert.equal(third.cwd, clonePath);
      assert.equal(third.head, sha3);
      assert.deepEqual(r3.seats[0].resumedFrom, { runId: r2.seats[0].runId, consultId: r2.consultId, round: 2 });

      // 槽记的源工作区是主检出：回收面拿它核对克隆 origin 仍然对得上。
      const lastTs = Math.max(...(await readTranscript(resolveTranscriptPath(ctx.runDir, r3.seats[0].runId)))
        .map((e) => Date.parse(e.ts ?? "")).filter(Number.isFinite));
      const plan = await planConsultLineageReclaim({
        runDir: ctx.runDir, now: () => lastTs + CONSULT_LINEAGE_REUSE_MAX_AGE_MS + 1000,
        inspectCloneFn: inspectLineageClone,
      });
      assert.deepEqual(plan.items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]]);
      assert.equal(plan.items[0].workspace, realpathSync(ctx.repo).replace(/\\/g, "/"), "槽里的源工作区 = 主检出");
    } finally { rm(baseB); }
  });
});

test("E2E-9: 目标提交只在某棵工作树的游离 HEAD 上、没有任何分支指着：照样续上，克隆检出的就是那个提交；两个仓库仍互不相认", async () => {
  await withE2e({}, async (ctx) => {
    const baseA = mkdtempSync(join(tmpdir(), "wao-e2e-wtd-"));
    const wtA = join(baseA, "wt");
    git(ctx.repo, "worktree", "add", "-q", "--detach", wtA);
    try {
      const sha1 = git(ctx.repo, "rev-parse", "HEAD");
      const r1 = await runConsult(ctx.input());
      await ctx.settle();
      const first = ctx.state.spawns[0];
      assert.equal(first.head, sha1);

      // 树 A 上提交一个没有任何分支指着的提交；第 2 轮从树 A follows：克隆对准它。
      writeFileSync(join(wtA, "detached.txt"), "d\n");
      git(wtA, "add", "-A");
      git(wtA, "commit", "-qm", "detached-only");
      const detachedSha = git(wtA, "rev-parse", "HEAD");
      assert.equal(git(ctx.repo, "branch", "--list", "--contains", detachedSha), "", "确实没有分支指着这个提交");
      const r2 = await runConsult(ctx.input({ workspaceRoot: wtA, follows: r1.consultId }));
      await ctx.settle();
      const second = ctx.state.spawns[1];
      assert.equal(second.task.sessionReuse.turn, "resume");
      assert.equal(second.task.sessionReuse.opaqueUuid, first.task.sessionReuse.opaqueUuid, "同一会话身份");
      assert.equal(second.cwd, first.cwd, "同一克隆");
      assert.equal(second.head, detachedSha, "克隆检出的就是游离提交");
      assert.equal(r2.targetSha, detachedSha);

      // 另一个仓库：互不相认，按新会话新开（新键 → 新一代新路径）。
      const otherRoot = makeRepo();
      try {
        const r3 = await runConsult(ctx.input({ workspaceRoot: otherRoot, follows: r2.consultId }));
        await ctx.settle();
        assert.deepEqual(r3.seats[0].resumeOff, { reason: "parent_not_last_round" });
        const third = ctx.state.spawns[2];
        assert.equal(third.task.sessionReuse.turn, "first");
        assert.notEqual(third.cwd, first.cwd, "换了仓库的键 → 新克隆路径");
        const keyOf = (p) => /consult-([0-9a-f]{16})-/.exec(p.replace(/\\/g, "/"))[1];
        assert.notEqual(keyOf(third.cwd), keyOf(first.cwd), "新键（槽按仓库分）");
      } finally { rm(otherRoot); }
    } finally { rm(baseA); }
  });
});
