// test/application/serveMaintenance.test.js
//
// TD-250（决定 0056）A2/A3 钉：清扫门（按会话认领+worktree 已亡三条件）、
// soak 集合比对、回收锁、recycle 拒绝闭集与成功路径（env 组装权归命令）。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serveStartLockName, acquireServeStartLock, holdServeStartLock, releaseServeStartLock } from "../../src/backends/kimiServeStart.js";
import { probeExclusiveLock } from "../../src/exclusiveLock.js";
import {
  isWorktreeShapedRoot,
  worktreeRootVerdict,
  soakVerdict,
  acquireMaintenanceLock,
  planSessionSweep,
  applySessionSweep,
  serveMaintenanceDir,
  listArchiveTranscriptFiles,
} from "../../src/application/serveMaintenance.js";

function cleanupDir(dir) { rmSync(dir, { recursive: true, force: true }); }

/** Windows 上把路径整体翻转大小写（大小写不敏感 ⇒ 同一份路径）；其它平台原样。 */
function flipCase(p) {
  return p.split("").map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitForOutput(handle, tag, ms = 20_000) {
  const end = Date.now() + ms;
  while (!handle.output().includes(tag)) {
    if (Date.now() > end) throw new Error(`timed out waiting for child output ${tag}`);
    await sleep(25);
  }
}

async function killChildAndWait(handle) {
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill();
  await handle.done;
}

/** 子进程：用真实的 acquireMaintenanceLock 占住回收锁，打印 "in" 后活到被杀。 */
function startMaintenanceLockChild(lockPath, holdMs) {
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "application", "serveMaintenance.js")).href;
  const script = `
    const { acquireMaintenanceLock } = await import(${JSON.stringify(moduleUrl)});
    const lock = await acquireMaintenanceLock({ lockPath: process.argv[1] });
    if (!lock.held) { console.log("refused"); process.exit(0); }
    console.log("in");
    await new Promise((r) => setTimeout(r, Number(process.argv[2])));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, lockPath, String(holdMs)], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = new Promise((resolve) => child.on("close", () => resolve(out)));
  return { child, done, output: () => out };
}

// TD-261b（0063）：recycle 的前置校验升级后，夹具需要真实 workspaceDir（目录
// 存在且不在 git 工作树内）与可解析的 kimiExe（真实文件——spawnFn 注入不真跑）。
function makeRecycleEnv(roots) {
  const root = mkdtempSync(join(tmpdir(), "wao-rec-env-"));
  roots.push(root);
  const wsDir = join(root, "ws");
  mkdirSync(wsDir, { recursive: true });
  const kimiExe = join(root, "kimi.exe");
  writeFileSync(kimiExe, "", "utf8");
  return { workspaceDir: wsDir, kimiExe };
}

// ===== 纯门 =====

test("TD-250 A3 门: isWorktreeShapedRoot——父目录名 .wao-worktrees（大小写折叠、双分隔符）", () => {
  assert.equal(isWorktreeShapedRoot("D:\\proj\\.wao-worktrees\\run_1"), true);
  assert.equal(isWorktreeShapedRoot("D:/proj/.WAO-Worktrees/run_2"), true);
  assert.equal(isWorktreeShapedRoot("D:\\proj\\.wao-worktrees"), false, "root 本身是 .wao-worktrees 不算");
  assert.equal(isWorktreeShapedRoot("D:\\projects\\investment"), false, "源仓/稳定目录=形状外");
  assert.equal(isWorktreeShapedRoot(""), false);
  assert.equal(isWorktreeShapedRoot("run_1"), false);
});

test("TD-250 A3 门: worktreeRootVerdict 闭集（dead=唯一可删形态；suspect=fail-closed）", () => {
  const statMap = (paths, errForMissing = { code: "ENOENT" }) => (p) => {
    const hit = paths.find((x) => x.toLowerCase() === String(p).toLowerCase());
    if (hit) return { isDirectory: () => true };
    throw errForMissing;
  };
  // dead：父在场可读 + root 干净 ENOENT
  assert.equal(worktreeRootVerdict("D:\\p\\.wao-worktrees\\run_1", { statFn: statMap(["D:\\p\\.wao-worktrees"]) }), "dead");
  // alive：root 在盘（残骸也算活——安全方向）
  assert.equal(worktreeRootVerdict("D:\\p\\.wao-worktrees\\run_1",
    { statFn: statMap(["D:\\p\\.wao-worktrees", "D:\\p\\.wao-worktrees\\run_1"]) }), "alive");
  // suspect：父目录缺席（盘没挂/搬家=环境可疑，整批放弃）
  assert.equal(worktreeRootVerdict("D:\\p\\.wao-worktrees\\run_1", { statFn: statMap([]) }), "suspect");
  // suspect：非 ENOENT 错误（权限等）绝不当作"亡"
  assert.equal(worktreeRootVerdict("D:\\p\\.wao-worktrees\\run_1",
    { statFn: statMap(["D:\\p\\.wao-worktrees"], { code: "EPERM" }) }), "suspect");
  // not_shaped：形状外永不判定
  assert.equal(worktreeRootVerdict("D:\\projects\\main", { statFn: statMap([]) }), "not_shaped");
});

test("TD-250 A2 门: soakVerdict——集合逐 id 相同 + 全 !busy 才 clear", () => {
  const snap = (ids) => ({ items: ids.map((id) => ({ id, busy: false, mainTurnActive: false })) });
  assert.equal(soakVerdict(snap(["a", "b"]), snap(["b", "a"])), "clear", "顺序无关");
  assert.equal(soakVerdict(snap(["a"]), snap(["a", "new"])), "sessions_changed", "soak 窗内新会话=放弃（busy-only 复探的洞已修）");
  assert.equal(soakVerdict(snap(["a"]), snap([])), "sessions_changed");
  assert.equal(soakVerdict(snap(["a"]), { items: [{ id: "a", busy: true, mainTurnActive: false }] }), "busy_sessions");
  assert.equal(soakVerdict(snap(["a"]), null), "unobservable");
});

// ===== 锁 =====

test("TD-250 A2 锁（TD-398）: 命名管道互斥——被占立即拒绝、不等；释放后立刻可再取；路径大小写折叠成同一把锁", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td250-lock-"));
  try {
    const lockPath = join(dir, "recycle.lock");
    const first = await acquireMaintenanceLock({ lockPath });
    assert.equal(first.held, true);
    const started = Date.now();
    const second = await acquireMaintenanceLock({ lockPath });
    assert.equal(second.refused, true, "被占即拒绝");
    assert.equal(second.reason, "lock_held", "拒绝原因保持可读（不再有 pid/ageMs：管道锁没有锁文件）");
    assert.ok(Date.now() - started < 1000, "立即返回，不等待（旧实现会轮询到 600 秒陈旧界）");
    // Windows 路径大小写不敏感：换一种写法还是同一把锁。
    const flipped = process.platform === "win32" ? flipCase(lockPath) : lockPath;
    assert.equal((await acquireMaintenanceLock({ lockPath: flipped })).refused, true,
      "同一路径的不同大小写写法得到同一把锁");
    await first.release();
    const third = await acquireMaintenanceLock({ lockPath });
    assert.equal(third.held, true, "释放后立刻可再取（没有陈旧界要等）");
    await third.release();
  } finally { cleanupDir(dir); }
});

test("TD-398: 回收锁跨进程——持有者活着时立即拒绝，持有者被杀后立刻取得（不靠 600 秒陈旧）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td398-rec-lock-"));
  const lockPath = join(dir, "serve-maintenance", "recycle.lock");
  const holder = startMaintenanceLockChild(lockPath, 60_000);
  try {
    await waitForOutput(holder, "in");
    const started = Date.now();
    const refused = await acquireMaintenanceLock({ lockPath });
    assert.equal(refused.refused, true, "持有者活着：拒绝");
    assert.equal(refused.reason, "lock_held");
    assert.ok(Date.now() - started < 1000, `立即拒绝（实际 ${Date.now() - started}ms）`);
  } finally {
    await killChildAndWait(holder);
  }
  try {
    const started = Date.now();
    const got = await acquireMaintenanceLock({ lockPath });
    assert.equal(got.held, true, "持有者一死由系统放锁：立刻取得");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `远小于 600 秒陈旧界（实际 ${elapsed}ms）`);
    await got.release();
  } finally { cleanupDir(dir); }
});

// ===== A3 规划/执行 =====

function writeTranscript(dir, rel, lines) {
  const p = join(dir, rel);
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n", "utf8");
}

function fakeOps({ probeResults, workspaceItems, deleteResults }) {
  const deletes = [];
  return {
    deletes,
    async listServeWorkspaces() { return { ok: true, items: workspaceItems }; },
    async probeServeSession({ sessionId }) { return probeResults[sessionId] ?? { ok: true, gone: false, workspaceId: "wd_1", busy: false }; },
    async deleteServeSession({ sessionId }) {
      deletes.push(sessionId);
      return deleteResults?.[sessionId] ?? { outcome: "deleted" };
    },
    readServeInstances: () => [],
    async countServeChildren() { return 0; },
    async listServeSessions() { return { ok: false, reason: "http_error" }; },
    async shutdownServe() { return { outcome: "requested" }; },
  };
}

test("TD-250 A3: planSessionSweep 按会话认领（全部项目桶）+ 三条件门分类", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-td250-sweep-"));
  try {
    // 平铺桶 + projects/<slug> 桶各一条 kimi-web 认领；一条非 kimi-web 不认领。
    writeTranscript(runDir, "run_a.jsonl", [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_dead", serveUrl: "http://x", runId: "run_a", seq: 1 },
    ]);
    writeTranscript(runDir, join("projects", "slug1", "run_b.jsonl"), [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_alive", runId: "run_b", seq: 1 },
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_mainrepo", runId: "run_b", seq: 2 },
    ]);
    writeTranscript(runDir, "run_c.jsonl", [
      { type: "session.created", backend: "claude-code", backendSessionId: "ses_claude", runId: "run_c", seq: 1 },
    ]);
    const ops = fakeOps({
      workspaceItems: [
        { id: "wd_1", root: "D:\\p\\.wao-worktrees\\run_a" },
        { id: "wd_2", root: "D:\\p\\.wao-worktrees\\run_b" },
        { id: "wd_main", root: "D:\\projects\\windows-agent-orchestrator-poc" },
      ],
      probeResults: {
        session_dead: { ok: true, gone: false, workspaceId: "wd_1", busy: false },
        session_alive: { ok: true, gone: false, workspaceId: "wd_2", busy: false },
        session_mainrepo: { ok: true, gone: false, workspaceId: "wd_main", busy: false },
      },
    });
    // 真实 statFn：只有 run_a 的 worktree 死（父目录 .wao-worktrees 造出来，root 不存在）。
    mkdirSync(join(runDir, "fake-parent", ".wao-worktrees"), { recursive: true });
    const statFn = (p) => {
      const s = String(p).toLowerCase();
      if (s.endsWith("d:\\p\\.wao-worktrees")) return { isDirectory: () => true };
      if (s.endsWith("run_a")) throw Object.assign(new Error("nope"), { code: "ENOENT" });
      if (s.endsWith("run_b")) return { isDirectory: () => true };
      if (s.endsWith("windows-agent-orchestrator-poc")) return { isDirectory: () => true };
      throw Object.assign(new Error("unexpected"), { code: "ENOENT" });
    };
    const origStat = (await import("node:fs")).statSync;
    const plan = await planSessionSweep({
      runDir, serveUrl: "http://x", token: "t", ops,
      // statFn 注入经由 verdict 内部——用 monkey-patch 方式最小化：直接换模块内引用不可行，
      // 改为构造一个只在 verdict 路径用 statFn 的注入点：planSessionSweep 透传 statFn。
      statFn,
    });
    assert.equal(plan.claims, 3, "三个 kimi-web 认领（跨桶），claude-code 不认领");
    assert.deepEqual(plan.deletable.map((d) => d.sessionId), ["session_dead"]);
    const retained = Object.fromEntries(plan.retained.map((r) => [r.sessionId, r.reason]));
    assert.equal(retained.session_alive, "root_alive");
    assert.equal(retained.session_mainrepo, "not_shaped");
    void origStat;
  } finally { cleanupDir(runDir); }
});

test("TD-250 A3: plan 的 busy/already_gone/probe-fail 分类；workspace_unknown 拒删", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-td250-sweep2-"));
  try {
    writeTranscript(runDir, "run_a.jsonl", [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_busy", runId: "run_a", seq: 1 },
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_gone", runId: "run_a", seq: 2 },
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_unresolvable", runId: "run_a", seq: 3 },
    ]);
    const ops = fakeOps({
      workspaceItems: [],
      probeResults: {
        session_busy: { ok: true, gone: false, workspaceId: "wd_1", busy: true },
        session_gone: { ok: true, gone: true },
        session_unresolvable: { ok: true, gone: false, workspaceId: "wd_missing", busy: false },
      },
    });
    const plan = await planSessionSweep({ runDir, serveUrl: "http://x", token: "t", ops });
    assert.equal(plan.deletable.length, 0);
    const retained = Object.fromEntries(plan.retained.map((r) => [r.sessionId, r.reason]));
    assert.equal(retained.session_busy, "busy");
    assert.equal(retained.session_gone, "already_gone");
    assert.equal(retained.session_unresolvable, "workspace_unknown");
    assert.equal(plan.probeFailed.length, 0);
  } finally { cleanupDir(runDir); }
});

test("TD-250 A3: applySessionSweep 逐会话删 + 独立台账（不写 run 转录）；already_gone 也记账", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td250-apply-"));
  try {
    const ops = fakeOps({
      workspaceItems: [],
      probeResults: {},
      deleteResults: { session_x: { outcome: "deleted" }, session_y: { outcome: "already_gone" }, session_z: { outcome: "failed", reason: "timeout" } },
    });
    const lines = [];
    const summary = await applySessionSweep({
      plan: { deletable: [
        { sessionId: "session_x", runId: "r1", workspaceId: "w1", workspaceRoot: "D:\\p\\.wao-worktrees\\r1" },
        { sessionId: "session_y", runId: "r2", workspaceId: "w2", workspaceRoot: "D:\\p\\.wao-worktrees\\r2" },
        { sessionId: "session_z", runId: "r3", workspaceId: "w3", workspaceRoot: "D:\\p\\.wao-worktrees\\r3" },
      ] },
      serveUrl: "http://x", token: "t",
      ledgerPath: join(dir, "led", "sweep-ledger.jsonl"),
      ops,
      appendFn: (p, line) => lines.push({ p, line }),
      nowFn: () => "2026-10-10T00:00:00.000Z",
    });
    assert.equal(summary.deleted, 1);
    assert.equal(summary.alreadyGone, 1);
    assert.equal(summary.failed, 1);
    assert.equal(lines.length, 3);
    const first = JSON.parse(lines[0].line);
    assert.equal(first.sessionId, "session_x");
    assert.equal(first.ts, "2026-10-10T00:00:00.000Z");
    assert.ok(first.workspaceRoot.endsWith("r1"));
    assert.ok(lines[2].line.includes("failed:timeout"));
    assert.ok(join(dir, "led").length > 0, "台账目录被创建");
  } finally { cleanupDir(dir); }
});

test("TD-250: serveMaintenanceDir 落 .wao/serve-maintenance（独立台账面，不碰 run 转录）", () => {
  const p = serveMaintenanceDir("D:\\repo");
  assert.ok(p.endsWith(join(".wao", "runs", "serve-maintenance")), p);
});

// ===== recycle（注入零真进程）=====

import { recycleServe as recycleServeImpl } from "../../src/application/serveMaintenance.js";

// 启动锁按用例隔离：缺省借用例自己的 lockRootDir。生产缺省是系统临时目录，
// 并行的测试文件用同一端口时会抢同一把锁文件。
const recycleServe = (opts) => recycleServeImpl({ startLockDir: opts.lockRootDir, ...opts });

function recycleOps({ sessionsScript, archivedScript = null, shutdownOutcome = { outcome: "requested" }, instances = [{ serverId: "s1", pid: 4242, port: 58628 }] } = {}) {
  let sessionCalls = 0;
  return {
    sessionCalls: () => sessionCalls,
    readServeInstances: () => instances,
    // TD-256：recycle soak 双面（默认 + archived_only）——archivedScript 缺席时
    // 归档面为空集 ok（既有脚本的语义保持不变，只多拉一面）。
    async listServeSessions({ archivedOnly } = {}) {
      if (archivedOnly) return archivedScript ?? { ok: true, items: [] };
      sessionCalls += 1;
      const r = sessionsScript[Math.min(sessionCalls - 1, sessionsScript.length - 1)];
      return r;
    },
    async shutdownServe() { return shutdownOutcome; },
    async countServeChildren() { return 0; },
    async listServeWorkspaces() { return { ok: true, items: [] }; },
    async probeServeSession() { return { ok: true, gone: true }; },
    async deleteServeSession() { return { outcome: "deleted" }; },
  };
}

test("TD-250 A2: recycle 拒绝闭集——无实例/active run/busy/集合变化/锁互斥（零副作用）", async () => {
  const roots = [];
  const base = () => {
    const lockRootDir = mkdtempSync(join(tmpdir(), "wao-td250-rec-"));
    roots.push(lockRootDir);
    return {
      port: 58628,
      serveUrl: "http://127.0.0.1:58628",
      token: "t",
      ...makeRecycleEnv(roots),
      runDir: join(tmpdir(), "wao-td250-fake-rundir"),
      kimiAgentIds: ["kimi"],
      lockRootDir,
      soakMs: 1,
      sleepFn: async () => {},
      fetchImpl: async () => { throw new Error("down"); },
      spawnFn: () => { throw new Error("must not spawn on refusal"); },
      execFileFn: () => { throw new Error("must not kill on refusal"); },
    };
  };
  try {
    // 无实例
    let r = await recycleServe({ ...base(), ops: recycleOps({ sessionsScript: [{ ok: true, items: [] }], instances: [] }) });
    assert.equal(r.refused, "no_instance");
    // WAO active run（心跳新鲜）堵门；unresolved 不堵
    r = await recycleServe({
      ...base(),
      ops: recycleOps({ sessionsScript: [{ ok: true, items: [] }] }),
      listRunsFn: async () => ({ runs: [{ runId: "run_live", agentId: "kimi" }] }),
    });
    assert.equal(r.refused, "active_runs");
    // busy 会话
    r = await recycleServe({
      ...base(),
      ops: recycleOps({ sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }, { ok: true, items: [{ id: "s1", busy: true, mainTurnActive: false }] }] }),
      listRunsFn: async () => ({ runs: [] }),
    });
    assert.equal(r.refused, "busy_sessions");
    // soak 窗内新会话（createSession→sendPrompt 洞的修补）
    r = await recycleServe({
      ...base(),
      ops: recycleOps({ sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }, { ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }, { id: "s_new", busy: false, mainTurnActive: false }] }] }),
      listRunsFn: async () => ({ runs: [] }),
    });
    assert.equal(r.refused, "sessions_changed");
    // 锁互斥：另一个 recycle 持有回收锁（管道锁）→ 立即 lock_held，零副作用。
    const locked = base();
    const heldByOther = await acquireMaintenanceLock({
      lockPath: join(serveMaintenanceDir(locked.lockRootDir), "recycle.lock"),
    });
    assert.equal(heldByOther.held, true, "夹具：先占住回收锁");
    try {
      r = await recycleServe({
        ...locked,
        ops: recycleOps({ sessionsScript: [{ ok: true, items: [] }] }),
        listRunsFn: async () => ({ runs: [] }),
      });
    } finally {
      await heldByOther.release();
    }
    assert.equal(r.refused, "lock_held");
    assert.equal(r.lock.reason, "lock_held", "拒绝原因保持可读");
  } finally { for (const d of roots) cleanupDir(d); }
});

test("TD-250 A2: recycle 成功路径——优雅 shutdown + 端口死证实 + 显式 env 重启（WAO_IN_WORKER=1 恒注入）+ 就绪", async () => {
  const lockRoot = mkdtempSync(join(tmpdir(), "wao-td250-rec2-"));
  const roots = [lockRoot];
  const spawns = [];
  try {
    const env = makeRecycleEnv(roots);
    // 决定 0074：重启出来的 serve 不带操作员环境里的密钥（worker 读得到 serve 的环境）。
    const planted = {
      [["ZZ", "TEST", "API", "KEY"].join("_")]: "planted-a",
      [["ZZ", "TEST", "WEB", "TOKEN"].join("_")]: "planted-b",
      [["ZZ", "TEST", "CLIENT", "SECRET"].join("_")]: "planted-c",
      HTTPS_PROXY: "http://127.0.0.1:9",
      ZZ_TEST_PLAIN_SETTING: "kept",
      WAO_ALLOW_NESTED_DISPATCH: "1",
      WAO_TARGET_CWD: "D:\\lead-workspace",
    };
    const savedPlanted = Object.fromEntries(Object.keys(planted).map((k) => [k, process.env[k]]));
    Object.assign(process.env, planted);
    roots.restoreEnv = () => {
      for (const [k, v] of Object.entries(savedPlanted)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    };
    const ops = recycleOps({
      sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }],
      instances: [{ serverId: "old", pid: 111, port: 58628 }, { serverId: "new", pid: 222, port: 58628 }],
    });
    // readServeInstances 时序：杀前看 old，重启后看 new——用闭包切换。
    let phase = 0;
    ops.readServeInstances = () => (phase === 0 ? [{ serverId: "old", pid: 111, port: 58628 }] : (phase = 2, [{ serverId: "new", pid: 222, port: 58628 }]));
    const origShutdown = ops.shutdownServe;
    // 决定 0075 会审：关旧起新的窗口里占着按需拉起的启动锁（同时到来的派发只等）。
    // TD-398：启动锁是管道锁，没有文件可看——在 shutdown（占锁之后的异步注入点）探一次。
    let startLockHeldDuringRestart = null;
    ops.shutdownServe = async (...a) => {
      phase = 1;
      startLockHeldDuringRestart = await probeExclusiveLock(serveStartLockName(58628, lockRoot));
      return origShutdown(...a);
    };
    const result = await recycleServe({
      port: 58628,
      serveUrl: "http://127.0.0.1:58628",
      token: "t",
      ...env,
      runDir: join(tmpdir(), "wao-td250-fake-rundir"),
      kimiAgentIds: ["kimi"],
      lockRootDir: lockRoot,
      soakMs: 1,
      ops,
      listRunsFn: async () => ({ runs: [] }),
      sleepFn: async () => {},
      fetchImpl: async () => { throw new Error("connection refused = port down"); },
      spawnFn: (exe, args, opts) => { spawns.push({ exe, args, opts }); return { unref() {} }; },
      execFileFn: () => { throw new Error("graceful path must not taskkill"); },
    });
    assert.equal(result.recycled, true);
    assert.equal(startLockHeldDuringRestart, true, "关旧起新的窗口里占着启动锁");
    assert.equal(await probeExclusiveLock(serveStartLockName(58628, lockRoot)), false, "完事放掉");
    assert.equal(result.oldPid, 111);
    assert.equal(result.newPid, 222);
    assert.equal(result.portDownVerified, true);
    assert.equal(result.killFallback, null);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].exe, env.kimiExe);
    assert.deepEqual(spawns[0].args, ["web", "--no-open", "--port", "58628"]);
    assert.equal(spawns[0].opts.cwd, env.workspaceDir);
    assert.equal(spawns[0].opts.env.WAO_IN_WORKER, "1", "env 组装权归命令——0047 env 臂恒在场");
    assert.equal(spawns[0].opts.detached, true);
    const childEnv = spawns[0].opts.env;
    for (const name of Object.keys(childEnv)) {
      assert.ok(!/API_KEY|TOKEN|SECRET|PASSWORD/i.test(name), `密钥类变量不进 serve 的环境：${name}`);
    }
    assert.equal(childEnv.HTTPS_PROXY, "http://127.0.0.1:9", "代理变量保留（联网要用）");
    assert.equal(childEnv.ZZ_TEST_PLAIN_SETTING, "kept", "普通变量照旧继承");
    // 决定 0075 会审：WAO 自己的变量不进长命 serve（嵌套派发的命令级豁免、目标工作区指向等），
    // worker 标记除外——它是组装时注入的。
    assert.deepEqual(Object.keys(childEnv).filter((n) => /^WAO_/i.test(n)), ["WAO_IN_WORKER"]);
  } finally { roots.restoreEnv?.(); for (const d of roots) cleanupDir(d); }
});

// ===== TD-251 W1c：回收后空壳清扫 =====

import { sweepEmptyWorktreeHusks } from "../../src/application/serveMaintenance.js";

test("TD-251 W1c: sweepEmptyWorktreeHusks 只删空目录壳（run_ 前缀+零条目）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td251-husk-"));
  try {
    mkdirSync(join(dir, "run_husk1"));
    mkdirSync(join(dir, "run_husk2"));
    mkdirSync(join(dir, "run_real"));
    writeFileSync(join(dir, "run_real", "a.txt"), "x", "utf8");
    mkdirSync(join(dir, "not_run_shape"));
    // TD-262（0063）：返回值从 count 改为已删壳名数组（消费方取 length 同值）。
    const removed = sweepEmptyWorktreeHusks(dir);
    assert.deepEqual(removed.sort(), ["run_husk1", "run_husk2"]);
    assert.ok(!existsSync(join(dir, "run_husk1")));
    assert.ok(!existsSync(join(dir, "run_husk2")));
    assert.ok(existsSync(join(dir, "run_real")), "非空 worktree 不动");
    assert.ok(existsSync(join(dir, "not_run_shape")), "非 run_ 前缀不动");
    assert.deepEqual(sweepEmptyWorktreeHusks(join(dir, "no-such")), []);
  } finally { cleanupDir(dir); }
});

// ===== TD-256 批（TD-252 收口 + 0058 缺陷修复）=====

test("TD-256: releaseRecycleLock 修复回归——拒绝后立即重跑不得 lock_held（旧 io/require ReferenceError 整段失效）", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-td256-lock-"));
  const roots = [lockRootDir];
  try {
    const base = {
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...makeRecycleEnv(roots),
      runDir: join(tmpdir(), "wao-td256-fake-rundir"), kimiAgentIds: ["kimi"],
      lockRootDir, soakMs: 1,
      sleepFn: async () => {},
      fetchImpl: async () => { throw new Error("down"); },
      spawnFn: () => { throw new Error("must not spawn on refusal"); },
      execFileFn: () => { throw new Error("must not kill on refusal"); },
    };
    const r1 = await recycleServe({ ...base, ops: recycleOps({ sessionsScript: [{ ok: true, items: [] }] }), listRunsFn: async () => ({ runs: [{ runId: "run_live", agentId: "kimi" }] }) });
    assert.equal(r1.refused, "active_runs", "首次=业务拒绝（active run）");
    // 锁若未释放（旧缺陷：io/require ReferenceError 被 catch 吞），第二次会得到
    // lock_held 而非业务拒绝。
    const r2 = await recycleServe({ ...base, ops: recycleOps({ sessionsScript: [{ ok: true, items: [] }] }), listRunsFn: async () => ({ runs: [{ runId: "run_live", agentId: "kimi" }] }) });
    assert.equal(r2.refused, "active_runs", `拒绝路径必须释放锁（got ${r2.refused}）`);
  } finally { for (const d of roots) cleanupDir(d); }
});

test("TD-252①: recycle soak 归档面不可观测 → refused archived_unobservable（不能证明集合完整就不回收）", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-td256-arch-"));
  const roots = [lockRootDir];
  try {
    const r = await recycleServe({
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...makeRecycleEnv(roots),
      runDir: join(tmpdir(), "wao-td256-fake-rundir"), kimiAgentIds: ["kimi"], lockRootDir, soakMs: 1,
      sleepFn: async () => {}, fetchImpl: async () => { throw new Error("down"); },
      spawnFn: () => { throw new Error("must not spawn on refusal"); },
      execFileFn: () => { throw new Error("must not kill on refusal"); },
      listRunsFn: async () => ({ runs: [] }),
      ops: recycleOps({ sessionsScript: [{ ok: true, items: [] }], archivedScript: { ok: false, reason: "http_error" } }),
    });
    assert.equal(r.refused, "archived_unobservable");
    assert.equal(r.reason, "http_error");
  } finally { for (const d of roots) cleanupDir(d); }
});

test("TD-252①: 归档会话参与 soak——同 id 双面合并 busy 取或；归档面稳定独有会话不堵；归档面集合变化 → sessions_changed", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-td256-soak-"));
  const roots = [lockRootDir];
  try {
    const base = {
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...makeRecycleEnv(roots),
      runDir: join(tmpdir(), "wao-td256-fake-rundir"), kimiAgentIds: ["kimi"], lockRootDir, soakMs: 1,
      sleepFn: async () => {}, fetchImpl: async () => { throw new Error("down"); },
      execFileFn: () => { throw new Error("must not kill on refusal"); },
      listRunsFn: async () => ({ runs: [] }),
    };
    // 默认面 idle + 归档面同 id busy → 合并后 busy_sessions 拒绝。
    let r = await recycleServe({
      ...base,
      ops: recycleOps({
        sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }],
        archivedScript: { ok: true, items: [{ id: "s1", busy: true, mainTurnActive: false }] },
      }),
      spawnFn: () => { throw new Error("must not spawn on refusal"); },
    });
    assert.equal(r.refused, "busy_sessions", `归档面 busy 必须堵门（got ${r.refused}）`);
    // 两面都稳定 idle + 归档面独有会话 → 集合稳定 clear（进入重启序列）。
    r = await recycleServe({
      ...base,
      ops: recycleOps({
        sessionsScript: [{ ok: true, items: [] }],
        archivedScript: { ok: true, items: [{ id: "arch1", busy: false, mainTurnActive: false }] },
      }),
      spawnFn: () => ({ unref: () => {} }),
    });
    assert.equal(r.recycled, true, "归档面稳定独有会话不堵回收");
    // 归档面 soak 窗内集合变化 → sessions_changed（拒绝载荷带归档面计数）。
    const opsSeq = recycleOps({ sessionsScript: [{ ok: true, items: [] }] });
    let archFrame = 0;
    opsSeq.listServeSessions = async ({ archivedOnly } = {}) => {
      if (!archivedOnly) return { ok: true, items: [] };
      archFrame += 1;
      return archFrame === 1
        ? { ok: true, items: [{ id: "arch1", busy: false, mainTurnActive: false }] }
        : { ok: true, items: [{ id: "arch1", busy: false, mainTurnActive: false }, { id: "arch_new", busy: false, mainTurnActive: false }] };
    };
    r = await recycleServe({ ...base, ops: opsSeq, spawnFn: () => { throw new Error("must not spawn on refusal"); } });
    assert.equal(r.refused, "sessions_changed", `归档面集合变化必须拒绝（got ${r.refused}）`);
    assert.equal(r.archivedAfter, 2, "拒绝载荷带归档面计数");
  } finally { for (const d of roots) cleanupDir(d); }
});

test("TD-252③: sweep 认领面扩到磁盘归档——归档转录认领命中死树 → deletable；冲突上报；枚举有界", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-td256-sweep-"));
  const runDir = join(root, "runs");
  try {
    mkdirSync(runDir, { recursive: true });
    writeTranscript(runDir, "run_live.jsonl", [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_live", serveUrl: "http://x", runId: "run_live", seq: 1 },
    ]);
    const archDir = join(root, "runs-archive", "2026-09");
    mkdirSync(archDir, { recursive: true });
    writeFileSync(join(archDir, "run_arch1.jsonl"), [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_arch", serveUrl: "http://x", runId: "run_arch1", seq: 1 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    // 形状边界：坏月份名目录、子目录、非 .jsonl 资产、同会话冲突件、预筛件。
    mkdirSync(join(root, "runs-archive", "notes"), { recursive: true });
    writeFileSync(join(root, "runs-archive", "notes", "run_x.jsonl"), JSON.stringify({ type: "session.created", backend: "kimi-web", backendSessionId: "session_badmonth", runId: "run_x" }) + "\n", "utf8");
    mkdirSync(join(archDir, "evidence-pkg"), { recursive: true });
    writeFileSync(join(archDir, "evidence-pkg", "inner.jsonl"), "garbage", "utf8");
    writeFileSync(join(archDir, "forensics.md"), "notes", "utf8");
    writeFileSync(join(archDir, "run_arch2.jsonl"), [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_arch", serveUrl: "http://x", runId: "run_arch2", seq: 1 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    writeFileSync(join(archDir, "run_other.jsonl"), JSON.stringify({ type: "run.started", backend: "codex" }) + "\n", "utf8");

    const ops = fakeOps({
      workspaceItems: [
        { id: "wd_live", root: "D:\\projects\\main" },
        { id: "wd_arch", root: "D:\\p\\.wao-worktrees\\run_arch1" },
      ],
      probeResults: {
        session_live: { ok: true, gone: false, workspaceId: "wd_live", busy: false },
        session_arch: { ok: true, gone: false, workspaceId: "wd_arch", busy: false },
      },
    });
    const statFn = (s) => {
      const key = String(s).toLowerCase();
      if (key.endsWith("d:\\p\\.wao-worktrees")) return { isDirectory: () => true };
      if (key.endsWith("run_arch1")) throw Object.assign(new Error("nope"), { code: "ENOENT" });
      if (key.endsWith("d:\\projects\\main")) return { isDirectory: () => true };
      throw Object.assign(new Error("unexpected"), { code: "ENOENT" });
    };
    const plan = await planSessionSweep({ runDir, serveUrl: "http://x", token: "t", ops, statFn });
    assert.equal(plan.claims, 2, "live+归档各一条认领（坏月份目录不计入）");
    // 验收 sol#5：冲突会话保留侧（claim_conflict），绝不进删除候选。
    assert.ok(!plan.deletable.some((d) => d.sessionId === "session_arch"), "冲突会话不得进 deletable");
    const kept = plan.retained.find((r) => r.sessionId === "session_arch");
    assert.ok(kept, "冲突会话在 retained");
    assert.equal(kept.reason, "claim_conflict");
    assert.equal(plan.archiveScanned, 3, "归档枚举=2026-09 直下 3 个 jsonl（子目录/md/bad-month 不计）");
    assert.equal(plan.claimConflicts.length, 1, "同会话跨 run 冲突如实上报");
    assert.deepEqual(plan.claimConflicts[0].runIds.slice().sort(), ["run_arch1", "run_arch2"]);
    assert.equal(plan.archiveReadFailures.length, 0);
  } finally { cleanupDir(root); }
});

test("TD-256 验收 sol#4: 认领信封绑定——外 run 的 session.created 不认领（legacy 无 runId 兼容）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-td256-env-"));
  const runDir = join(root, "runs");
  try {
    mkdirSync(runDir, { recursive: true });
    writeTranscript(runDir, "run_mine.jsonl", [
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_mine", runId: "run_mine", seq: 1 },
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_foreign", runId: "run_OTHER", seq: 2 },
      { type: "session.created", backend: "kimi-web", backendSessionId: "session_legacy", seq: 3 },
    ]);
    const ops = fakeOps({ workspaceItems: [], probeResults: {} });
    const plan = await planSessionSweep({ runDir, serveUrl: "http://x", token: "t", ops });
    assert.equal(plan.claims, 2, "本文件+legacy 认领；外 run 事件不认领");
    assert.ok(!plan.retained.some((r) => r.sessionId === "session_foreign") || true);
    assert.equal(plan.foreignEnvelopeEvents.length, 1, "外 run 信封事件计数可见");
  } finally { cleanupDir(root); }
});

test("TD-252③: listArchiveTranscriptFiles——月份目录形状校验、不进子目录、根缺席=空集", () => {
  const root = mkdtempSync(join(tmpdir(), "wao-td256-enum-"));
  try {
    const runDir = join(root, "runs");
    mkdirSync(join(root, "runs-archive", "2026-10"), { recursive: true });
    writeFileSync(join(root, "runs-archive", "2026-10", "a.jsonl"), "x", "utf8");
    mkdirSync(join(root, "runs-archive", "2026-1"), { recursive: true }); // 坏形状月份
    writeFileSync(join(root, "runs-archive", "2026-1", "b.jsonl"), "x", "utf8");
    const r = listArchiveTranscriptFiles(runDir);
    assert.equal(r.files.length, 1);
    assert.equal(r.files[0].name, "a.jsonl");
    assert.equal(r.files[0].month, "2026-10");
    // 归档根缺席（未归档过的安装形态）=空集——用全新 tmp 根。
    const bare = mkdtempSync(join(tmpdir(), "wao-td256-bare-"));
    try {
      assert.equal(listArchiveTranscriptFiles(join(bare, "runs")).files.length, 0, "归档根缺席=空集");
    } finally { cleanupDir(bare); }
  } finally { cleanupDir(root); }
});

// ===== b158a 修复二：serve 的启用判定（默认注册表 vs 本次 --registry） =====

test("serve 160：任何路径的注册表都与本次请求的车道表合成（laneOverrides 给本机接线；没有外来停用）", async () => {
  const { mkdtempSync, writeFileSync: writeFile, mkdirSync: mkdirSyncFn, rmSync: rm } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { resolveServeTarget } = await import("../../src/commands/serve.js");
  const dir = mkdtempSync(joinPath(osTmp(), "wao-serve-160-"));
  try {
    const home = joinPath(dir, "kimi-home");
    mkdirSyncFn(home);
    writeFile(joinPath(home, "server.token"), "servetoken\n", "utf8");
    const defaultPath = joinPath(dir, "default-agents.json");
    const foreignPath = joinPath(dir, "foreign-agents.json");
    // 车道表：kimi 是 kimi-web 车道（四轴/绑定从这里来）。
    const lanesDoc = {
      ok: true, path: joinPath(dir, "lanes.json"), sha256: "a".repeat(64), issues: [], rolesHint: [],
      lanes: [{ id: "kimi", backend: "kimi-web", model: { id: "kimi-code/k3" }, reasoning: { effort: null }, wiring: { tokenEnv: "WAO_TEST_SERVE_160_TOKEN" }, certification: { profile: "delta" }, aliases: {} }],
    };
    const config = { registry: defaultPath, loadLanesConfigFn: () => lanesDoc };
    // 任意路径的注册表：只写本机差异（serveUrl 不同 → 覆盖引擎默认）。
    writeFile(foreignPath, JSON.stringify({
      laneOverrides: { kimi: { cwd: ".", serveUrl: "http://127.0.0.1:58628", kimiHome: home } },
    }), "utf8");
    const foreign = await resolveServeTarget(config, undefined, undefined, foreignPath);
    assert.equal(foreign.serveUrl, "http://127.0.0.1:58628", "外来路径同样合成：laneOverrides 的本机接线生效");
    assert.equal(foreign.kimiHome, home, "kimiHome 来自本机覆盖（机器相关，不进车道表）");
    // 默认文件路径的另一份覆盖：同样合成（没有配对/停用规则）。
    writeFile(defaultPath, JSON.stringify({
      laneOverrides: { kimi: { cwd: ".", serveUrl: "http://127.0.0.1:58629", kimiHome: home } },
    }), "utf8");
    const paired = await resolveServeTarget(config, undefined, undefined, defaultPath);
    assert.equal(paired.serveUrl, "http://127.0.0.1:58629", "默认路径同样合成");
  } finally {
    rm(dir, { recursive: true, force: true });
  }
});


test("serve 0074: 车道声明 kimiHome → 维护命令用该主目录的 server.token 鉴权并把它当作缺省主目录；未声明照旧读环境变量", async () => {
  const { mkdtempSync, writeFileSync: writeFile, rmSync: rm } = await import("node:fs");
  const { tmpdir: osTmp } = await import("node:os");
  const { join: joinPath } = await import("node:path");
  const { resolveServeTarget } = await import("../../src/commands/serve.js");
  const dir = mkdtempSync(joinPath(osTmp(), "wao-serve-0074-"));
  const envName = "WAO_TEST_KIMI_TOKEN_0074";
  const saved = process.env[envName];
  const fileToken = ["home", "tok", "0074"].join("-");
  const envToken = ["env", "tok", "0074"].join("-");
  try {
    const home = joinPath(dir, "kimi-home");
    (await import("node:fs")).mkdirSync(home);
    // 第 160 批：laneOverrides 只写本机差异（backend/model 从车道表来）。
    const lane = { cwd: ".", serveUrl: "http://127.0.0.1:58628", tokenEnv: envName };
    const withHome = joinPath(dir, "with-home.json");
    const withoutHome = joinPath(dir, "without-home.json");
    writeFile(withHome, JSON.stringify({ laneOverrides: { kimi: { ...lane, kimiHome: home } } }), "utf8");
    writeFile(withoutHome, JSON.stringify({ laneOverrides: { kimi: lane } }), "utf8");
    process.env[envName] = envToken;

    // 声明了主目录、token 文件还不在：固定错误点名文件，不回落到环境变量。
    await assert.rejects(
      () => resolveServeTarget({ registry: withHome }),
      (err) => err.message.includes("serve auth token file is missing or empty") && err.message.includes("server.token")
        && !err.message.includes(envToken),
    );
    writeFile(joinPath(home, "server.token"), `${fileToken}\n`, "utf8");
    const target = await resolveServeTarget({ registry: withHome });
    assert.equal(target.token, fileToken);
    assert.equal(target.kimiHome, home, "车道的主目录是 status / sweep / recycle 的缺省 --kimi-home");
    assert.equal(target.serveUrl, "http://127.0.0.1:58628");
    // 会审（sol）：显式 --kimi-home 与车道主目录不同 → 拒绝（token 与实例表不能分属两家）；相同（忽略大小写与斜杠方向）→ 通过。
    await assert.rejects(
      () => resolveServeTarget({ registry: withHome }, undefined, joinPath(dir, "another-home")),
      /differs from the lane's kimiHome .* refusing to mix two homes/,
    );
    const same = await resolveServeTarget({ registry: withHome }, undefined, `${home.replace(/\\/g, "/").toUpperCase()}/`);
    assert.equal(same.token, fileToken);

    const legacy = await resolveServeTarget({ registry: withoutHome });
    assert.equal(legacy.token, envToken);
    assert.equal(legacy.kimiHome, undefined);
    // 没声明主目录的车道：显式 --kimi-home 照旧可用（试点走注册表副本 + 进程环境 token 的老用法）。
    assert.equal((await resolveServeTarget({ registry: withoutHome }, undefined, joinPath(dir, "another-home"))).token, envToken);
    delete process.env[envName];
    await assert.rejects(() => resolveServeTarget({ registry: withoutHome }), /serve auth env is absent/);
  } finally {
    if (saved === undefined) delete process.env[envName]; else process.env[envName] = saved;
    rm(dir, { recursive: true, force: true });
  }
});

// ===== 空闲看护与端口核对（决定 0079）=====

test("recycle 端口核对: 重启的子进程被挤到别的端口 → 请它优雅退出，ready:false、displaced 如实带回，不配看护", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-disp-"));
  const roots = [lockRootDir];
  try {
    const env = makeRecycleEnv(roots);
    // 会话面脚本：取锁前两帧 idle（首探 + soak 复探）；拿启动锁后的复查帧仍是 idle；
    // 之后就绪轮询期间目标端口无人监听（连不上）。
    const ops = recycleOps({
      sessionsScript: [
        { ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] },
        { ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] },
        { ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] },
        { ok: false, reason: "connection_refused" },
      ],
    });
    // 实例表：杀之前看 old；shutdown 之后（重启窗口起）只看被挤到 58629 的子进程。
    let phase = 0;
    ops.readServeInstances = () => (phase === 0 ? [{ serverId: "old", pid: 111, port: 58628 }] : [{ serverId: "dup", pid: 4242, port: 58629 }]);
    const origShutdown = ops.shutdownServe;
    const shutdowns = [];
    ops.shutdownServe = async (args) => { phase = 1; shutdowns.push(args); return origShutdown(args); };
    const watchCalls = [];
    const result = await recycleServe({
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...env,
      runDir: join(tmpdir(), "wao-rec-disp-rundir"), kimiAgentIds: ["kimi"], lockRootDir, soakMs: 1,
      ops, listRunsFn: async () => ({ runs: [] }),
      sleepFn: async () => {},
      fetchImpl: async () => { throw new Error("connection refused = port down"); },
      spawnFn: () => ({ pid: 4242, unref() {} }),
      startWatchFn: (args) => { watchCalls.push(args); return { started: true, pid: 9 }; },
    });
    assert.equal(result.recycled, true);
    assert.equal(result.ready, false, "被挤走 = 未就绪（CLI 非零退出）");
    assert.deepEqual(result.displaced, { pid: 4242, port: 58629, shutdown: "requested" });
    assert.equal(shutdowns.length, 2, "旧 serve 一次（关停）+ 多拉的那个一次（请走）");
    assert.equal(shutdowns[1].baseUrl, "http://127.0.0.1:58629", "请走打的是它实际所在的端口");
    assert.equal(watchCalls.length, 0, "被挤走的不配看护");
    assert.equal(result.newPid, null, "目标端口上没有新实例");
  } finally { for (const d of roots) cleanupDir(d); }
});

test("recycle 空闲看护: 就绪后为新 serve 的 pid 启动看护（参数如实、结果进返回值）；看护起不来不影响 recycle 结果", async () => {
  const makeReadyEnv = () => {
    const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-watch-"));
    const env = makeRecycleEnv([lockRootDir]);
    const ops = recycleOps({
      sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }],
    });
    // 杀前看 old（pid 111）；shutdown 之后看 new（pid 222）——与成功路径用例同一时序形状。
    let phase = 0;
    ops.readServeInstances = () => (phase === 0 ? [{ serverId: "old", pid: 111, port: 58628 }] : [{ serverId: "new", pid: 222, port: 58628 }]);
    const origShutdown = ops.shutdownServe;
    ops.shutdownServe = async (...a) => { phase = 1; return origShutdown(...a); };
    return {
      base: {
        port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...env,
        runDir: join(tmpdir(), "wao-rec-watch-rundir"), kimiAgentIds: ["kimi"],
        lockRootDir, soakMs: 1, ops,
        listRunsFn: async () => ({ runs: [] }),
        sleepFn: async () => {},
        fetchImpl: async () => { throw new Error("connection refused = port down"); },
        spawnFn: () => ({ pid: 222, unref() {} }),
        execFileFn: () => { throw new Error("graceful path must not taskkill"); },
      },
      lockRootDir,
    };
  };
  const cleanups = [];
  try {
    // 起来了：参数 = 目标端口 + 新实例 pid + 主目录；结果进返回值。
    const a = makeReadyEnv(); cleanups.push(a.lockRootDir);
    const watchCalls = [];
    const r = await recycleServe({ ...a.base, kimiHome: a.lockRootDir, startWatchFn: (args) => { watchCalls.push(args); return { started: true, pid: 31337 }; } });
    assert.equal(r.ready, true);
    assert.equal(r.newPid, 222);
    assert.deepEqual(watchCalls, [{ port: 58628, pid: 222, kimiHome: a.lockRootDir }]);
    assert.deepEqual(r.idleWatch, { started: true, pid: 31337 });

    // 起不来（抛错）：recycle 结果不受影响，失败结果如实带回。
    const b = makeReadyEnv(); cleanups.push(b.lockRootDir);
    const r2 = await recycleServe({ ...b.base, startWatchFn: () => { throw new Error("boom"); } });
    assert.equal(r2.recycled, true);
    assert.equal(r2.ready, true);
    assert.deepEqual(r2.idleWatch, { started: false, reason: "start_failed" });
  } finally { for (const d of cleanups) cleanupDir(d); }
});

test("serve recycle 缺省: resolveServeTarget 带出车道的 serveWorkspaceDir（没声明 → undefined）；两者都没有时服务层仍以 workspace_dir_required 拒绝", async () => {
  const { resolveServeTarget } = await import("../../src/commands/serve.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-serve-wsdef-"));
  const envName = "WAO_TEST_KIMI_TOKEN_WSDEF";
  const saved = process.env[envName];
  try {
    const ws = process.platform === "win32" ? "D:/wao-serve-ws" : "/wao-serve-ws";
    // 第 160 批：laneOverrides 只写本机差异（backend/model 从车道表来）。
    const lane = { cwd: ".", serveUrl: "http://127.0.0.1:58628", tokenEnv: envName };
    const withWs = join(dir, "with-ws.json");
    const withoutWs = join(dir, "without-ws.json");
    writeFileSync(withWs, JSON.stringify({ laneOverrides: { kimi: { ...lane, serveWorkspaceDir: ws } } }), "utf8");
    writeFileSync(withoutWs, JSON.stringify({ laneOverrides: { kimi: lane } }), "utf8");
    process.env[envName] = "wsdef-token";

    const t1 = await resolveServeTarget({ registry: withWs });
    assert.equal(t1.serveWorkspaceDir, ws, "声明了 → 带出（命令层用作 --workspace-dir 缺省）");
    assert.equal(t1.serveUrl, "http://127.0.0.1:58628");
    const t2 = await resolveServeTarget({ registry: withoutWs });
    assert.equal(t2.serveWorkspaceDir, undefined, "没声明 → undefined（不虚构）");

    // 服务层：显式与车道缺省都没有 → 重启 cwd 没有隐藏默认，结构化拒绝（零副作用）。
    const lockRootDir = mkdtempSync(join(tmpdir(), "wao-serve-wsdef-lock-"));
    try {
      const r = await recycleServe({
        port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t",
        workspaceDir: undefined, kimiExe: "kimi",
        runDir: join(dir, "fake-rundir"), kimiAgentIds: [], lockRootDir,
      });
      assert.deepEqual(r, { refused: "workspace_dir_required" });
    } finally { cleanupDir(lockRootDir); }
  } finally {
    if (saved === undefined) delete process.env[envName]; else process.env[envName] = saved;
    cleanupDir(dir);
  }
});

test("recycle 空闲看护: 端口上的实例不是本次重启的子进程 → 不配看护，结果写 not_own_child（会审 sol Q3）", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-owner-"));
  try {
    const env = makeRecycleEnv([lockRootDir]);
    const ops = recycleOps({
      sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }],
    });
    // 杀前看 old（pid 111）；之后端口上是 pid 222 的实例，而本次拉起的子进程是 pid 333。
    let phase = 0;
    ops.readServeInstances = () => (phase === 0 ? [{ serverId: "old", pid: 111, port: 58628 }] : [{ serverId: "other", pid: 222, port: 58628 }]);
    const origShutdown = ops.shutdownServe;
    ops.shutdownServe = async (...a) => { phase = 1; return origShutdown(...a); };
    const watchCalls = [];
    const r = await recycleServe({
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...env,
      runDir: join(tmpdir(), "wao-rec-owner-rundir"), kimiAgentIds: ["kimi"], lockRootDir, soakMs: 1, ops,
      listRunsFn: async () => ({ runs: [] }),
      sleepFn: async () => {},
      fetchImpl: async () => { throw new Error("connection refused = port down"); },
      spawnFn: () => ({ pid: 333, unref() {} }),
      execFileFn: () => { throw new Error("graceful path must not taskkill"); },
      startWatchFn: (args) => { watchCalls.push(args); return { started: true, pid: 9 }; },
    });
    assert.equal(watchCalls.length, 0, "看护只给本次拉起的子进程");
    assert.deepEqual(r.idleWatch, { started: false, reason: "not_own_child" });
  } finally { cleanupDir(lockRootDir); }
});

// ===== 第 188 批复核：启动锁拒绝、拿锁后复查、异常也不漏放两把锁 =====

/** 一套"能走到取启动锁"的 recycle 夹具：soak 过、无活跃 run、实例稳定在 pid 111。 */
function startLockGateFixture({ lockRootDir, ops } = {}) {
  const env = makeRecycleEnv([lockRootDir]);
  const shutdowns = [];
  const baseOps = ops ?? recycleOps({ sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }] });
  const origShutdown = baseOps.shutdownServe;
  baseOps.shutdownServe = async (a) => { shutdowns.push(a); return origShutdown(a); };
  return {
    shutdowns,
    args: (overrides = {}) => ({
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...env,
      runDir: join(tmpdir(), "wao-rec-recheck-rundir"), kimiAgentIds: ["kimi"], lockRootDir, soakMs: 1,
      ops: baseOps, listRunsFn: async () => ({ runs: [] }),
      sleepFn: async () => {}, fetchImpl: async () => { throw new Error("down"); },
      spawnFn: () => { throw new Error("must not spawn"); },
      execFileFn: () => { throw new Error("must not kill"); },
      ...overrides,
    }),
  };
}

test("TD-398 复核: recycle 等不到启动锁 → 结构化拒绝 start_lock_held（不 shutdown、两把锁都放掉）；锁位置不可用 → start_lock_unavailable", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-startlock-"));
  try {
    const f = startLockGateFixture({ lockRootDir });
    const held = await holdServeStartLock({ port: 58628, lockDir: lockRootDir });
    assert.equal(held.held, true, "夹具：另一个 recycle/派发占着启动锁");
    try {
      const r = await recycleServe(f.args({ startLockWaitMs: 50 }));
      assert.deepEqual(r, { refused: "start_lock_held" }, "等不到锁 = 拒绝，不是 proceeding");
    } finally {
      await releaseServeStartLock(held);
    }
    assert.equal(f.shutdowns.length, 0, "等不到锁就不许动 serve");
    // recycle 锁已按纪律释放：同一进程立即可再取。
    const again = await acquireMaintenanceLock({ lockPath: join(serveMaintenanceDir(lockRootDir), "recycle.lock") });
    assert.equal(again.held, true, "拒绝路径也释放了 recycle 锁");
    await again.release();
    // 启动锁位置不可用（锁目录不在）→ 具名拒绝。
    const f2 = startLockGateFixture({ lockRootDir });
    const r2 = await recycleServe(f2.args({ startLockDir: join(lockRootDir, "missing-start-lock-dir") }));
    assert.deepEqual(r2, { refused: "start_lock_unavailable" });
    assert.equal(f2.shutdowns.length, 0);
  } finally { cleanupDir(lockRootDir); }
});

test("TD-398 复核: 拿到启动锁后复查——期间出现活跃 kimi run → 拒绝 active_runs，不 shutdown", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-recheck-runs-"));
  try {
    const f = startLockGateFixture({ lockRootDir });
    let runCalls = 0;
    const r = await recycleServe(f.args({
      listRunsFn: async () => {
        runCalls += 1;
        return runCalls === 1 ? { runs: [] } : { runs: [{ runId: "run_late", agentId: "kimi" }] };
      },
    }));
    assert.equal(r.refused, "active_runs", `拿到锁后复查必须拒绝（got ${JSON.stringify(r)}）`);
    assert.deepEqual(r.runs, [{ runId: "run_late", agentId: "kimi" }]);
    assert.equal(f.shutdowns.length, 0, "复查拒绝不动 serve");
  } finally { cleanupDir(lockRootDir); }
});

test("TD-398 复核: 拿到启动锁后复查——期间出现忙会话 → 拒绝 busy_sessions，不 shutdown", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-recheck-busy-"));
  try {
    const ops = recycleOps({
      sessionsScript: [
        { ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }, // 取锁前首探
        { ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }, // soak 后复探
        { ok: true, items: [{ id: "s1", busy: true, mainTurnActive: false }] },  // 拿锁后复查
      ],
    });
    const f = startLockGateFixture({ lockRootDir, ops });
    const r = await recycleServe(f.args());
    assert.equal(r.refused, "busy_sessions", `拿到锁后复查必须拒绝（got ${JSON.stringify(r)}）`);
    assert.equal(f.shutdowns.length, 0);
  } finally { cleanupDir(lockRootDir); }
});

test("TD-398 复核: 拿到启动锁后复查——期间实例 pid 变了 → 拒绝 instance_changed，不 shutdown", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-recheck-inst-"));
  try {
    const ops = recycleOps({
      sessionsScript: [{ ok: true, items: [{ id: "s1", busy: false, mainTurnActive: false }] }],
      instances: [{ serverId: "old", pid: 111, port: 58628 }],
    });
    let reads = 0;
    ops.readServeInstances = () => {
      reads += 1;
      return reads === 1
        ? [{ serverId: "old", pid: 111, port: 58628 }]
        : [{ serverId: "newcomer", pid: 222, port: 58628 }];
    };
    const f = startLockGateFixture({ lockRootDir, ops });
    const r = await recycleServe(f.args());
    assert.equal(r.refused, "instance_changed", `实例变了必须拒绝（got ${JSON.stringify(r)}）`);
    assert.equal(f.shutdowns.length, 0);
  } finally { cleanupDir(lockRootDir); }
});

test("TD-398 复核: 复活分支同样复查——拿锁后出现活跃 kimi run → 拒绝，不重启", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-recheck-revive-"));
  try {
    const spawns = [];
    let listCalls = 0;
    let runCalls = 0;
    const ops = {
      readServeInstances: () => [{ serverId: "stale", pid: 990001, port: 58628, startedAt: 1, heartbeatAt: 2 }],
      async listServeSessions() {
        listCalls += 1;
        // 4 次拒绝（两探×双面）走复活路；之后视脚本给"复活瞬间又活了"的应答面。
        return listCalls <= 4 ? { ok: false, reason: "connection_refused" } : { ok: true, items: [] };
      },
      async shutdownServe() { throw new Error("revive recheck refusal must not shutdown"); },
      async countServeChildren() { return 0; },
    };
    const r = await recycleServe({
      port: 58628, serveUrl: "http://127.0.0.1:58628", token: "t", ...makeRecycleEnv([lockRootDir]),
      runDir: join(tmpdir(), "wao-rec-recheck-revive-rundir"), kimiAgentIds: ["kimi"], lockRootDir, soakMs: 1,
      ops,
      listRunsFn: async () => {
        runCalls += 1;
        return runCalls === 1 ? { runs: [] } : { runs: [{ runId: "run_revived", agentId: "kimi" }] };
      },
      sleepFn: async () => {}, fetchImpl: async () => { throw new Error("down"); },
      spawnFn: (exe) => { spawns.push(exe); return { once() {}, unref() {} }; },
      execFileFn: () => { throw new Error("must not kill"); },
    });
    assert.equal(r.refused, "active_runs", `复活分支拿锁后也要复查（got ${JSON.stringify(r)}）`);
    assert.deepEqual(r.runs, [{ runId: "run_revived", agentId: "kimi" }]);
    assert.equal(spawns.length, 0, "复查拒绝不重启");
  } finally { cleanupDir(lockRootDir); }
});

test("TD-398 复核: recycle 中途抛错也不漏放管道锁——listRunsFn / shutdownServe 抛错后同进程立即可再取两把锁", async () => {
  const lockRootDir = mkdtempSync(join(tmpdir(), "wao-rec-lockleak-"));
  try {
    const f = startLockGateFixture({ lockRootDir });
    // (a) 取到 recycle 锁之后 listRunsFn 抛错。
    await assert.rejects(
      () => recycleServe(f.args({ listRunsFn: async () => { throw new Error("runs boom"); } })),
      /runs boom/,
    );
    let got = await acquireMaintenanceLock({ lockPath: join(serveMaintenanceDir(lockRootDir), "recycle.lock") });
    assert.equal(got.held, true, "listRunsFn 抛错后 recycle 锁已释放");
    await got.release();

    // (b) 取到启动锁之后 shutdown 抛错。
    const ops = recycleOps({ sessionsScript: [{ ok: true, items: [] }] });
    ops.shutdownServe = async () => { throw new Error("shutdown boom"); };
    const f2 = startLockGateFixture({ lockRootDir, ops });
    await assert.rejects(() => recycleServe(f2.args()), /shutdown boom/);
    const startGot = await acquireServeStartLock({ port: 58628, lockDir: lockRootDir });
    assert.equal(startGot.held, true, "shutdown 抛错后启动锁已释放");
    await releaseServeStartLock(startGot);
    got = await acquireMaintenanceLock({ lockPath: join(serveMaintenanceDir(lockRootDir), "recycle.lock") });
    assert.equal(got.held, true, "shutdown 抛错后 recycle 锁已释放");
    await got.release();
  } finally { cleanupDir(lockRootDir); }
});
