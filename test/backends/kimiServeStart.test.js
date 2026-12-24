// test/backends/kimiServeStart.test.js
//
// 决定 0075：kimi worker serve 的按需拉起（ensureServeRunning）与启动锁。零真进程——fetch、
// spawn、睡眠、时钟、实例表、进程存活判定全部注入；锁目录与 serve 工作目录用系统临时目录
// 下的真实目录。启动锁是命名管道独占锁（TD-398）：跨进程互斥/被杀即放由本文件的子进程用例钉。
//
// 契约：
//   - 首探不是"连接被拒"/ 车道没声明工作目录 / 非回环地址 → 什么都不做（null）；
//   - 连接被拒 → 持锁者拉起一次（args / cwd / env / detached），等到应答后返回并放锁；
//   - 不拉的两种情形：别的进程持有启动锁、serve 进程活着但没在监听——只等，等不到报错并点名；
//   - 锁：管道锁不写文件、不按时间/pid 接管；拿不到锁不会硬拉；锁位置不可用（锁目录不在）
//     不拉并点名；
//   - 起了进程却等不到应答 → 报错并留下进程；按端口的"待就绪子进程"记录（普通文件，非锁）
//     挡住后面的派发重复拉起，子进程应答/退出或记录损坏时清掉；
//   - 错误文案取自闭集，不含 token 与 serveUrl。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  acquireServeStartLock,
  ensureServeRunning,
  holdServeStartLock,
  isKimiProcessAlive,
  kimiServeChildEnv,
  releaseServeStartLock,
  resolveKimiExe,
  serveStartLockName,
  serveStartPendingPath,
  settleOwnServeChild,
} from "../../src/backends/kimiServeStart.js";
import { acquireExclusiveLock, probeExclusiveLock } from "../../src/exclusiveLock.js";

const PORT = 58999;
const SERVE_URL = `http://127.0.0.1:${PORT}`;
const TOKEN = ["serve", "start", "tok", "0075"].join("-");

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Windows 上把路径整体翻转大小写（大小写不敏感 ⇒ 同一份路径）；其它平台原样。 */
function flipCase(p) {
  return p.split("").map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}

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

/** 子进程：真实占住按端口的启动锁，打印 "in" 后活到被杀。 */
function startServeStartLockHolder(port, lockDir, holdMs) {
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "backends", "kimiServeStart.js")).href;
  const script = `
    const { acquireServeStartLock } = await import(${JSON.stringify(moduleUrl)});
    const lock = await acquireServeStartLock({ port: Number(process.argv[1]), lockDir: process.argv[2] });
    if (!lock.held) { console.log("refused"); process.exit(0); }
    console.log("in");
    await new Promise((r) => setTimeout(r, Number(process.argv[3])));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, String(port), lockDir, String(holdMs)], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = new Promise((resolve) => child.on("close", () => resolve(out)));
  return { child, done, output: () => out };
}

function refusedError() {
  const error = new TypeError("fetch failed");
  error.cause = { code: "ECONNREFUSED" };
  return error;
}

/** 假 serve：state.mode = refused | ok | unauthorized | hang | transport；记录每次请求。 */
function fakeServe(initialMode = "refused") {
  const state = { mode: initialMode, calls: [] };
  const fetchImpl = async (url, init) => {
    state.calls.push({ url, authorization: init?.headers?.authorization });
    if (state.mode === "refused") throw refusedError();
    if (state.mode === "hang") throw Object.assign(new Error("aborted"), { name: "AbortError" });
    if (state.mode === "transport") throw new TypeError("socket hang up");
    if (state.mode === "unauthorized") {
      return { status: 401, text: async () => JSON.stringify({ code: 40100, msg: "unauthorized" }) };
    }
    return { status: 200, text: async () => JSON.stringify({ code: 0, msg: "ok", data: { items: [], has_more: false } }) };
  };
  return { state, fetchImpl };
}

/** 一组临时目录 + 注入件。时钟以真实时间为基（坏锁用文件修改时间），每读一次前进 clockStepMs。 */
function harness({ clockStepMs = 500 } = {}) {
  const lockDir = mkdtempSync(join(tmpdir(), "wao-serve-lock-"));
  const workspaceDir = mkdtempSync(join(tmpdir(), "wao-serve-ws-"));
  const kimiHome = mkdtempSync(join(tmpdir(), "wao-serve-home-"));
  let clock = Date.now();
  const h = {
    lockDir,
    workspaceDir,
    kimiHome,
    spawns: [],
    nowMs: () => { clock += clockStepMs; return clock; },
    sleepFn: async () => {},
    lockName: serveStartLockName(PORT, lockDir),
    cleanup: () => {
      for (const dir of [lockDir, workspaceDir, kimiHome]) rmSync(dir, { recursive: true, force: true });
    },
  };
  /** ensureServeRunning 的缺省入参：实例表为空、没有活着的旧进程、spawn 即视为 serve 起来。 */
  h.args = (serve, overrides = {}) => ({
    serveUrl: SERVE_URL, token: TOKEN, workspaceDir, kimiHome, kimiExe: process.execPath,
    env: BASE_ENV, fetchImpl: serve.fetchImpl,
    spawnFn: (exe, args, opts) => { h.spawns.push({ exe, args, opts }); serve.state.mode = "ok"; return { pid: 4242, unref() {} }; },
    sleepFn: h.sleepFn, nowMs: h.nowMs, lockDir,
    readInstancesFn: () => [], childAliveFn: () => false,
    // 空闲看护的启动缝：既有用例不真拉看护进程；什么时候启动由专用用例断言。
    startWatchFn: () => ({ started: true, pid: 31337 }),
    ...overrides,
  });
  return h;
}

const NO_SPAWN = () => { throw new Error("must not spawn"); };

const BASE_ENV = Object.freeze({
  PATH: "",
  HTTPS_PROXY: "http://proxy.invalid:8080",
  FOO_API_KEY: "k-value",
  SOME_TOKEN: "t-value",
  KIMI_CODE_HOME: "X:\\inherited-home",
  NORMAL_VARIABLE: "1",
  WAO_ALLOW_NESTED_DISPATCH: "1",
  wao_allow_nested_dispatch: "1",
  WAO_TARGET_CWD: "D:\\lead-workspace",
  Wao_Verification_Gate: "1",
  WAO_IN_WORKER: "0",
  // Lead 宿主的会话变量（剔除——与手动脚本 ^(CLAUDE|ANTHROPIC|WAO_) 对齐），
  // 大小写混用要覆盖；CLARENCE / ANTHOLOGY 是近似前缀的反例（不剔）。
  CLAUDECODE: "1",
  Claude_Code_MaxThinking: "1",
  ANTHROPICBASE: "x",
  anthropic_any_var: "y",
  CLARENCE: "keep-a",
  ANTHOLOGY: "keep-b",
});

test("0075: 首探不是连接被拒 → null，不拉起、不留锁；没声明工作目录或非回环地址 → 连探测都不发", async () => {
  const h = harness();
  try {
    // code 0、鉴权被拒、超时、其它传输错误：都不能证明端口上没有监听——不动，交给请求路径。
    for (const mode of ["ok", "unauthorized", "hang", "transport"]) {
      const serve = fakeServe(mode);
      assert.equal(await ensureServeRunning(h.args(serve, { spawnFn: NO_SPAWN })), null, mode);
      assert.equal(serve.state.calls.length, 1, `${mode}: 只探一次`);
      assert.equal(serve.state.calls[0].authorization, `Bearer ${TOKEN}`);
      assert.equal(await probeExclusiveLock(h.lockName), false, mode);
    }
    const down = fakeServe("refused");
    for (const overrides of [
      { workspaceDir: undefined },
      { workspaceDir: "" },
      { serveUrl: "http://10.1.2.3:58999" },
      { serveUrl: "not a url" },
    ]) {
      assert.equal(await ensureServeRunning(h.args(down, { spawnFn: NO_SPAWN, ...overrides })), null, JSON.stringify(overrides));
    }
    assert.equal(down.state.calls.length, 0, "不满足前提时不发请求");
  } finally { h.cleanup(); }
});

test("0075: 连接被拒 → 拉起一次（args / cwd / env / detached），等到应答后返回 started 并放锁", async () => {
  const h = harness();
  try {
    const serve = fakeServe("refused");
    const r = await ensureServeRunning(h.args(serve));
    assert.deepEqual({ started: r.started, pid: r.pid, answer: r.answer }, { started: true, pid: 4242, answer: "ok" });
    assert.ok(r.waitedMs > 0);
    assert.equal(h.spawns.length, 1);
    const [s] = h.spawns;
    assert.equal(s.exe, process.execPath);
    assert.deepEqual(s.args, ["web", "--no-open", "--port", String(PORT)]);
    assert.equal(s.opts.cwd, h.workspaceDir);
    assert.equal(s.opts.detached, true);
    assert.equal(s.opts.stdio, "ignore");
    // 环境：worker 标记恒注入；主目录显式指定；密钥类变量不带；代理与普通变量保留。
    assert.equal(s.opts.env.WAO_IN_WORKER, "1");
    assert.equal(s.opts.env.KIMI_CODE_HOME, h.kimiHome);
    assert.equal("FOO_API_KEY" in s.opts.env, false);
    assert.equal("SOME_TOKEN" in s.opts.env, false);
    assert.equal(s.opts.env.HTTPS_PROXY, BASE_ENV.HTTPS_PROXY);
    assert.equal(s.opts.env.NORMAL_VARIABLE, "1");
    // 会审（sol / kimi）：WAO 自己的变量不进长命 serve——嵌套派发的命令级豁免（否则成了所有
    // worker 的常驻豁免）、验证闸门、目标工作区指向；名字不分大小写。worker 标记是注入的，
    // 不取继承来的值。
    assert.deepEqual(Object.keys(s.opts.env).filter((n) => /^WAO_/i.test(n)), ["WAO_IN_WORKER"]);
    // Lead 宿主的会话变量（CLAUDE* / ANTHROPIC*，不分大小写）也不进——
    // 它们会跟进 serve 与此后所有 worker 的工具进程；近似前缀（CLARENCE / ANTHOLOGY）保留。
    for (const gone of ["CLAUDECODE", "Claude_Code_MaxThinking", "ANTHROPICBASE", "anthropic_any_var"]) {
      assert.equal(gone in s.opts.env, false, gone);
    }
    assert.equal(s.opts.env.CLARENCE, "keep-a");
    assert.equal(s.opts.env.ANTHOLOGY, "keep-b");
    assert.equal(await probeExclusiveLock(h.lockName), false, "锁已释放");

    // 没声明 kimiHome 的车道：继承来的 KIMI_CODE_HOME 被删（不把默认家的 serve 起到别处）。
    const env = kimiServeChildEnv(BASE_ENV, null);
    assert.equal("KIMI_CODE_HOME" in env, false);
    assert.equal(env.WAO_IN_WORKER, "1");
  } finally { h.cleanup(); }
});

test("0075: 别的进程持有启动锁 → 不拉起，只等到应答（started:false），不动别人的锁；锁放开后 → 接手并拉起", async () => {
  const h = harness();
  try {
    // 另一条派发 / recycle 占着同一把管道锁（测试进程自己当"别的进程"——同进程第二个
    // 监听者同样拿不到，跨进程由下面的 TD-398 用例钉）。
    const other = await acquireExclusiveLock(h.lockName);
    const serve = fakeServe("refused");
    let sleeps = 0;
    const r = await ensureServeRunning(h.args(serve, {
      spawnFn: NO_SPAWN,
      sleepFn: async () => { sleeps += 1; if (sleeps >= 2) serve.state.mode = "ok"; },
    }));
    assert.deepEqual({ started: r.started, pid: r.pid, answer: r.answer }, { started: false, pid: null, answer: "ok" });
    assert.equal(await probeExclusiveLock(h.lockName), true, "别人的锁没被抢走、也没被删");
    await other();

    // 锁放开：下一次拉起路径照常（管道锁随持有进程退出/释放，天然"接手"）。
    const serve2 = fakeServe("refused");
    const r2 = await ensureServeRunning(h.args(serve2));
    assert.equal(r2.started, true);
    assert.equal(h.spawns.length, 1);
    assert.equal(await probeExclusiveLock(h.lockName), false, "用完即放");
  } finally { h.cleanup(); }
});

test("0075 会审: 启动锁位置不可用（锁目录不在）→ 不拉，报错点名目录", async () => {
  const h = harness();
  try {
    // 锁目录不存在（临时目录异常）：没有去重就不拉——重复拉起的 serve 不会自己消失（它会
    // 改绑下一个端口继续运行）。报错点名锁位置（目录）。
    const serve = fakeServe("refused");
    const spawnsBefore = h.spawns.length;
    await assert.rejects(
      () => ensureServeRunning(h.args(serve, { lockDir: join(h.lockDir, "missing-dir") })),
      (err) => err.message.includes("(start_lock_unavailable ") && err.message.includes("missing-dir") && !err.message.includes(TOKEN),
    );
    assert.equal(h.spawns.length, spawnsBefore, "零 spawn");
  } finally { h.cleanup(); }
});

test("0075 会审: recycle 占锁期间到来的派发只等；recycle 放锁后派发照常", async () => {
  const h = harness();
  try {
    const theirs = await holdServeStartLock({ port: PORT, lockDir: h.lockDir });
    assert.equal(theirs.held, true);
    const serve = fakeServe("refused");
    let sleeps = 0;
    const r = await ensureServeRunning(h.args(serve, {
      spawnFn: NO_SPAWN,
      sleepFn: async () => { sleeps += 1; if (sleeps >= 3) serve.state.mode = "ok"; },
    }));
    assert.equal(r.started, false);
    assert.equal(await probeExclusiveLock(h.lockName), true, "recycle 的锁没有被派发抢走");
    await releaseServeStartLock(theirs);
    assert.equal(await probeExclusiveLock(h.lockName), false);
  } finally { h.cleanup(); }
});

test("TD-398 复核: 起了进程却等不到应答 → 待就绪记录挡住重复拉起；子进程死后记录清掉、下次照常拉", async () => {
  const h = harness({ clockStepMs: 10_000 });
  try {
    const serve = fakeServe("refused");
    const spawned = [];
    const alive = (pid) => pid === 555; // 替身：拉起的就是这个"活着的 kimi 进程"
    await assert.rejects(
      () => ensureServeRunning(h.args(serve, { spawnFn: (exe) => { spawned.push(exe); return { pid: 555, unref() {} }; }, childAliveFn: alive })),
      (err) => err.message.includes("could not be started (not_ready_in_time started pid 555, left running)")
        && !err.message.includes(TOKEN) && !err.message.includes(SERVE_URL),
    );
    assert.equal(spawned.length, 1);
    assert.equal(await probeExclusiveLock(h.lockName), false, "启动锁已放（管道锁随持有进程）");
    const pendingPath = serveStartPendingPath(PORT, h.lockDir);
    assert.equal(existsSync(pendingPath), true, "留下的是普通的待就绪记录，不是锁");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8")).childPid, 555);

    // 那个子进程仍活着：后来的派发不重复拉起（kimi 在端口被占时会改绑下一个端口并一直运行）。
    const serveB = fakeServe("refused");
    const spawnsBefore = h.spawns.length;
    await assert.rejects(
      () => ensureServeRunning(h.args(serveB, { spawnFn: NO_SPAWN, childAliveFn: alive })),
      /not_ready_in_time waiting on earlier_start_still_running_without_answering pid 555/,
      "活着的待就绪子进程按旧语义等待并点名",
    );
    assert.equal(h.spawns.length, spawnsBefore, "B 没有拉起第二个 serve");

    // 子进程死掉：记录清掉，下一次派发照常拉起。
    const serveC = fakeServe("refused");
    const r = await ensureServeRunning(h.args(serveC, { childAliveFn: () => false }));
    assert.equal(r.started, true, "pending pid 已死 → 照常拉起");
    assert.equal(existsSync(pendingPath), false, "子进程不在（这里注入为死）→ 记录不留");
  } finally { h.cleanup(); }
});

test("TD-398 复核: 子进程应答且实例记录出现 → 待就绪记录删除", async () => {
  const h = harness();
  try {
    const serve = fakeServe("refused");
    const r = await ensureServeRunning(h.args(serve, {
      readInstancesFn: () => (h.spawns.length > 0 ? [{ pid: 4242, port: PORT, startedAt: 1, heartbeatAt: Date.now() + 3_600_000 }] : []),
    }));
    assert.equal(r.started, true);
    assert.equal(r.answer, "ok");
    assert.equal(existsSync(serveStartPendingPath(PORT, h.lockDir)), false, "应答 + 实例记录 → 记录删除");
  } finally { h.cleanup(); }
});

test("TD-398 复核: 待就绪记录损坏（空 / 半截 / 非对象）→ 按不在处理并清掉，照常拉起", async () => {
  for (const body of ["", "{ truncated", "{}", JSON.stringify({ childPid: "not-a-pid" })]) {
    const h = harness();
    try {
      const pendingPath = serveStartPendingPath(PORT, h.lockDir);
      writeFileSync(pendingPath, body, "utf8");
      const serve = fakeServe("refused");
      const r = await ensureServeRunning(h.args(serve, { childAliveFn: () => false }));
      assert.equal(r.started, true, `坏记录 ${JSON.stringify(body)} 不挡拉起`);
      assert.equal(h.spawns.length, 1);
      assert.equal(existsSync(pendingPath), false, `坏记录 ${JSON.stringify(body)} 被清掉`);
    } finally { h.cleanup(); }
  }
});

test("0075 会审: serve 进程活着但没在监听（实例心跳新鲜且 pid 是活着的 kimi）→ 不拉、不建锁，等不到点名；记录是崩溃留下的 → 照常拉起", async () => {
  const h = harness({ clockStepMs: 10_000 });
  try {
    const instances = () => [{ serverId: "x", pid: 4321, port: PORT, startedAt: Date.now(), heartbeatAt: Date.now() + 3_600_000 }];
    const serve = fakeServe("refused");
    await assert.rejects(
      () => ensureServeRunning(h.args(serve, { spawnFn: NO_SPAWN, readInstancesFn: instances, childAliveFn: (pid) => pid === 4321 })),
      /not_ready_in_time waiting on serve_alive_not_listening pid 4321/,
    );
    assert.equal(await probeExclusiveLock(h.lockName), false);

    // 同一条记录，但那个 pid 已经不是活着的 kimi 进程（崩溃 / 断电留下的记录）。
    const serve2 = fakeServe("refused");
    const r = await ensureServeRunning(h.args(serve2, { readInstancesFn: instances, childAliveFn: () => false }));
    assert.equal(r.started, true);
    // 别的端口的记录不相干。
    const serve3 = fakeServe("refused");
    const other = () => [{ serverId: "y", pid: 4321, port: PORT + 1, startedAt: Date.now(), heartbeatAt: Date.now() + 3_600_000 }];
    assert.equal((await ensureServeRunning(h.args(serve3, { readInstancesFn: other, childAliveFn: () => true }))).started, true);
  } finally { h.cleanup(); }
});

test("0075: 拉不起来 → 固定文案的错误（原因取自闭集，不含 token 与 serveUrl），自己的锁不残留", async () => {
  const h = harness({ clockStepMs: 10_000 });
  try {
    const expectStartError = async (overrides, reason) => {
      const serve = fakeServe("refused");
      const spawns = [];
      await assert.rejects(
        () => ensureServeRunning(h.args(serve, { spawnFn: (exe) => { spawns.push(exe); return { pid: 5, unref() {} }; }, ...overrides })),
        (err) => err.message.includes("is not running and could not be started")
          && err.message.includes(`(${reason})`) && !err.message.includes(SERVE_URL) && !err.message.includes(TOKEN),
        reason,
      );
      assert.equal(spawns.length, 0, `${reason}: 零 spawn`);
      assert.equal(await probeExclusiveLock(h.lockName), false, `${reason}: 锁不残留`);
    };
    await expectStartError({ workspaceDir: join(h.workspaceDir, "missing") }, "workspace_dir_invalid");
    await expectStartError({ workspaceDir: h.kimiHome }, "workspace_dir_inside_kimi_home");
    await expectStartError({ kimiExe: join(h.workspaceDir, "no-such-kimi.exe") }, "kimi_exe_unresolvable");
    // spawn 自身失败：错误码只在形如 ENOENT 的闭集形状时带出。
    const serve = fakeServe("refused");
    await assert.rejects(
      () => ensureServeRunning(h.args(serve, { spawnFn: () => { const e = new Error("spawn ENOENT secret-path"); e.code = "ENOENT"; throw e; } })),
      (err) => err.message.includes("(kimi_spawn_failed ENOENT)") && !err.message.includes("secret-path"),
    );
    assert.equal(await probeExclusiveLock(h.lockName), false);
    const serve2 = fakeServe("refused");
    await assert.rejects(
      () => ensureServeRunning(h.args(serve2, { spawnFn: () => { const e = new Error("x"); e.code = "weird code with spaces"; throw e; } })),
      (err) => err.message.includes("(kimi_spawn_failed)"),
    );
    // 别的进程在拉、但一直没起来：等到上界后报错，别人的锁不动。
    const other = await acquireExclusiveLock(h.lockName);
    const serve3 = fakeServe("refused");
    await assert.rejects(
      () => ensureServeRunning(h.args(serve3, { spawnFn: NO_SPAWN })),
      (err) => err.message.includes("not_ready_in_time waiting on another_starter")
        && !err.message.includes(SERVE_URL) && !err.message.includes(TOKEN),
    );
    assert.equal(await probeExclusiveLock(h.lockName), true, "别人的锁原样留着");
    await other();
  } finally { h.cleanup(); }
});

test("0075 会审: 等待中的探测结果——HTTP 应答但不是 code 0 连续数拍 → 交回（answer=rejected）；超时与传输错误不算应答，继续等", async () => {
  const h = harness({ clockStepMs: 100 });
  try {
    // 拉起后端口有应答但不认这个 token（别的主目录的 serve 占了端口）。
    const serve = fakeServe("refused");
    const r = await ensureServeRunning(h.args(serve, { spawnFn: () => { serve.state.mode = "unauthorized"; return { pid: 7, unref() {} }; } }));
    assert.deepEqual({ started: r.started, answer: r.answer }, { started: true, answer: "rejected" });
    // 首探 1 + 循环首拍 1 + 持锁复探 1 + 连续 5 拍"有应答但不是 code 0"。
    assert.equal(serve.state.calls.length, 8);
    assert.equal(await probeExclusiveLock(h.lockName), false);

    // 拉起后先是超时、再是传输错误（各若干拍），最后才 code 0：不提前交回。
    for (const flaky of ["hang", "transport"]) {
      const s = fakeServe("refused");
      let sleeps = 0;
      const r2 = await ensureServeRunning(h.args(s, {
        spawnFn: () => { s.state.mode = flaky; return { pid: 8, unref() {} }; },
        sleepFn: async () => { sleeps += 1; if (sleeps >= 9) s.state.mode = "ok"; },
      }));
      assert.deepEqual({ started: r2.started, answer: r2.answer }, { started: true, answer: "ok" }, flaky);
      assert.ok(s.state.calls.length >= 12, `${flaky}: 一直等到真的应答`);
    }
  } finally { h.cleanup(); }
});

test("0075 会审: 自己拉起的 serve 落在了别的端口（目标端口期间被别人占了）→ 请它优雅退出，本次不算拉起者；落在目标端口 → 不动", async () => {
  const h = harness();
  try {
    // 实测（kimi 2.1.1）：端口被占时第二个 kimi web 不退出，改绑下一个端口并登记实例。
    const serve = fakeServe("refused");
    const shutdowns = [];
    const displacedArgs = h.args(serve, {
      readInstancesFn: () => (h.spawns.length > 0 ? [{ serverId: "dup", pid: 4242, port: PORT + 1, startedAt: 1, heartbeatAt: 1 }] : []),
      shutdownFn: async (args) => { shutdowns.push(args); return { outcome: "requested" }; },
    });
    const r = await ensureServeRunning(displacedArgs);
    assert.deepEqual(
      { started: r.started, pid: r.pid, answer: r.answer, displaced: r.displaced },
      { started: false, pid: null, answer: "ok", displaced: { pid: 4242, port: PORT + 1, shutdown: "requested" } },
    );
    assert.equal(shutdowns.length, 1);
    assert.equal(shutdowns[0].baseUrl, `http://127.0.0.1:${PORT + 1}`, "只关自己拉起的那个（它所在的端口）");
    assert.equal(shutdowns[0].token, TOKEN, "同一主目录的 token");
    assert.equal(await probeExclusiveLock(h.lockName), false);

    // 请不动：如实带回 failed。
    const serve2 = fakeServe("refused");
    const r2 = await ensureServeRunning(h.args(serve2, {
      readInstancesFn: () => [{ serverId: "dup", pid: 4242, port: PORT + 1, startedAt: 1, heartbeatAt: 1 }],
      shutdownFn: async () => ({ outcome: "failed", reason: "timeout" }),
      childAliveFn: () => false,
    }));
    assert.equal(r2.displaced.shutdown, "failed");

    // 自己的子进程就在目标端口上：不发任何关停请求。
    const serve3 = fakeServe("refused");
    const r3 = await ensureServeRunning(h.args(serve3, {
      readInstancesFn: () => (serve3.state.mode === "ok" ? [{ serverId: "mine", pid: 4242, port: PORT, startedAt: 1, heartbeatAt: 1 }] : []),
      shutdownFn: async () => { throw new Error("must not shut down"); },
    }));
    assert.deepEqual({ started: r3.started, pid: r3.pid, displaced: r3.displaced }, { started: true, pid: 4242, displaced: undefined });
  } finally { h.cleanup(); }
});

test("idle watch: ensureServeRunning 只在自己拉起、应答 ok、未被挤走时启动看护；看护起不来不让派发失败", async () => {
  const h = harness();
  try {
    const watchCalls = [];
    const watchFn = (args) => { watchCalls.push(args); return { started: true, pid: 7777 }; };

    // 自己拉起 + 应答 ok → 启动看护，参数与结果进返回值。
    const serve = fakeServe("refused");
    const r = await ensureServeRunning(h.args(serve, { startWatchFn: watchFn }));
    assert.deepEqual(watchCalls, [{ port: PORT, pid: 4242, kimiHome: h.kimiHome }]);
    assert.deepEqual(r.idleWatch, { started: true, pid: 7777 });

    // 看护启动抛错 → 派发照常成功，失败结果如实带回。
    const serve2 = fakeServe("refused");
    const r2 = await ensureServeRunning(h.args(serve2, { startWatchFn: () => { throw new Error("boom"); } }));
    assert.equal(r2.started, true);
    assert.equal(r2.answer, "ok");
    assert.deepEqual(r2.idleWatch, { started: false, reason: "start_failed" });
    assert.equal(watchCalls.length, 1);

    // 应答 rejected（端口被别家的 serve 占着）→ 不配看护。
    const serve3 = fakeServe("refused");
    const r3 = await ensureServeRunning(h.args(serve3, {
      spawnFn: () => { serve3.state.mode = "unauthorized"; return { pid: 7, unref() {} }; },
      startWatchFn: watchFn,
    }));
    assert.equal(r3.answer, "rejected");
    assert.equal("idleWatch" in r3, false);

    // 别的进程拉的（本次只等）→ 不配看护。
    const otherHolder = await acquireExclusiveLock(h.lockName);
    const serve4 = fakeServe("refused");
    let sleeps = 0;
    const r4 = await ensureServeRunning(h.args(serve4, {
      spawnFn: NO_SPAWN,
      startWatchFn: watchFn,
      sleepFn: async () => { sleeps += 1; if (sleeps >= 2) serve4.state.mode = "ok"; },
    }));
    assert.equal(r4.started, false);
    assert.equal(r4.answer, "ok");
    assert.equal("idleWatch" in r4, false);
    await otherHolder(); // 模拟持锁的另一方放锁

    // 被挤走的（自己拉的那个落在了别的端口）→ 不配看护。
    const serve5 = fakeServe("refused");
    const r5 = await ensureServeRunning(h.args(serve5, {
      readInstancesFn: () => (h.spawns.length > 0 ? [{ serverId: "dup", pid: 4242, port: PORT + 1, startedAt: 1, heartbeatAt: 1 }] : []),
      shutdownFn: async () => ({ outcome: "requested" }),
      startWatchFn: watchFn,
    }));
    assert.ok(r5.displaced, "前置：被挤走");
    assert.equal("idleWatch" in r5, false);
    assert.equal(watchCalls.length, 1, "只有第一个（自己拉起且 ok）情形启动过看护");
  } finally { h.cleanup(); }
});

test("端口核对 settleOwnServeChild（按需拉起与 recycle 共用）：在目标端口不动；别的端口请它优雅退出；请不动如实 failed；无记录/pid 不可知 → null", async () => {
  const sleepFn = async () => {};
  const shutdowns = [];
  const shutdownFn = async (args) => { shutdowns.push(args); return { outcome: "requested" }; };
  const base = { port: PORT, token: TOKEN, kimiHome: "X:/fake-home", shutdownFn, sleepFn };

  // 子进程就在目标端口上 → 不发任何关停请求。
  let instances = [{ serverId: "mine", pid: 4242, port: PORT, startedAt: 1, heartbeatAt: 1 }];
  assert.equal(await settleOwnServeChild({ ...base, pid: 4242, readInstancesFn: () => instances }), null);
  assert.equal(shutdowns.length, 0);

  // 落在别的端口 → 用同一主目录的 token 请它退出（打它所在的端口）。
  instances = [{ serverId: "dup", pid: 4242, port: PORT + 1, startedAt: 1, heartbeatAt: 1 }];
  assert.deepEqual(
    await settleOwnServeChild({ ...base, pid: 4242, readInstancesFn: () => instances }),
    { pid: 4242, port: PORT + 1, shutdown: "requested" },
  );
  assert.equal(shutdowns.length, 1);
  assert.equal(shutdowns[0].baseUrl, `http://127.0.0.1:${PORT + 1}`);
  assert.equal(shutdowns[0].token, TOKEN);

  // 请不动：如实带回 failed（不强杀——本函数没有任何杀进程的路径）。
  const failing = async () => ({ outcome: "failed", reason: "timeout" });
  assert.equal(
    (await settleOwnServeChild({ ...base, pid: 4242, readInstancesFn: () => instances, shutdownFn: failing })).shutdown,
    "failed",
  );

  // 实例记录一直没出现（没登记就退出了，或还没写）→ 轮询 polls 次后 null。
  let reads = 0;
  const readInstancesFn = () => { reads += 1; return []; };
  assert.equal(await settleOwnServeChild({ ...base, pid: 4242, readInstancesFn, polls: 3 }), null);
  assert.equal(reads, 3);

  // pid 不可知（等待者 / 异常形状）→ 无从核对，零读表。
  reads = 0;
  assert.equal(await settleOwnServeChild({ ...base, pid: null, readInstancesFn }), null);
  assert.equal(reads, 0);
});

// ===== 三个系统的 exe 解析与进程核验 =====

test("resolveKimiExe（Linux / macOS）: 文件名是 kimi、PATH 以 \":\" 分隔，次序 kimiHome/bin → PATH → ~/.kimi-code/bin", () => {
  const fromHome = join("/kh", "bin", "kimi");
  const fromPath = [join("/usr/bin", "kimi"), join("/opt/k", "kimi")];
  const fallback = join("/home/u", ".kimi-code", "bin", "kimi");
  for (const platform of ["linux", "darwin"]) {
    const resolve = (present) => resolveKimiExe({
      platform, kimiHome: "/kh", env: { PATH: "/usr/bin:/opt/k" }, homeDirFn: () => "/home/u",
      existsFn: (p) => present.includes(p),
    });
    assert.deepEqual(resolve([fallback, ...fromPath, fromHome]), { exe: fromHome, candidates: [fromHome, ...fromPath, fallback] }, platform);
    assert.deepEqual(resolve([]), { refused: "kimi_exe_unresolvable", tried: [fromHome, ...fromPath, fallback] }, platform);
  }
});

test("isKimiProcessAlive: 进程活着且程序名含 kimi 才算；别的名字、读不到、读取抛错、pid 不在都按不是", async () => {
  const named = (name) => ({ readProcessNameFn: async () => name });
  assert.equal(await isKimiProcessAlive(process.pid, named("kimi")), true);
  assert.equal(await isKimiProcessAlive(process.pid, named("kimi.exe")), true);
  assert.equal(await isKimiProcessAlive(process.pid, named("node")), false);
  assert.equal(await isKimiProcessAlive(process.pid, named(null)), false);
  assert.equal(await isKimiProcessAlive(process.pid, { readProcessNameFn: async () => { throw new Error("boom"); } }), false);
  const unreachable = { readProcessNameFn: async () => { throw new Error("unreachable"); } };
  assert.equal(await isKimiProcessAlive(0, unreachable), false);
  assert.equal(await isKimiProcessAlive(2 ** 31 - 2, named("kimi")), false, "分配不到的 pid");
});

test("存活核验是异步的：给出 false 的 Promise 不得被当成活着", async () => {
  const h = harness({ clockStepMs: 10_000 });
  try {
    const instances = () => [{ serverId: "x", pid: 4321, port: PORT, startedAt: Date.now(), heartbeatAt: Date.now() + 3_600_000 }];
    writeFileSync(serveStartPendingPath(PORT, h.lockDir), JSON.stringify({ childPid: 4321 }), "utf8");
    const r = await ensureServeRunning(h.args(fakeServe("refused"), { readInstancesFn: instances, childAliveFn: async () => false }));
    assert.equal(r.started, true, "实例记录与待就绪记录的 pid 都核验为不在 → 照常拉起");
  } finally { h.cleanup(); }
});

// ===== TD-398：启动锁 = 命名管道独占锁（进程一死由系统放锁）=====

test("TD-398: 启动锁跨进程——持有者活着时拿不到（不等待）、被杀后立刻拿到；同一锁目录的不同写法是同一把锁", async () => {
  const lockDir = mkdtempSync(join(tmpdir(), "wao-td398-serve-lock-"));
  const holder = startServeStartLockHolder(PORT, lockDir, 60_000);
  try {
    await waitForOutput(holder, "in");
    const started = Date.now();
    const blocked = await acquireServeStartLock({ port: PORT, lockDir });
    assert.equal(blocked.held, false, "持有者活着：拿不到");
    assert.equal(blocked.unavailable, undefined, "不是锁位置不可用，只是被占用");
    assert.ok(Date.now() - started < 1000, `取锁不等待（实际 ${Date.now() - started}ms；旧实现会读到未到龄的锁文件）`);
    if (process.platform === "win32") {
      assert.equal(serveStartLockName(PORT, flipCase(lockDir)), serveStartLockName(PORT, lockDir),
        "Windows 不区分路径大小写：同一锁目录的不同写法必须派生同一把锁");
    }
    assert.equal(await probeExclusiveLock(serveStartLockName(PORT, lockDir)), true);
  } finally {
    await killChildAndWait(holder);
  }
  try {
    const started = Date.now();
    const taken = await acquireServeStartLock({ port: PORT, lockDir });
    assert.equal(taken.held, true, "持有者一死由系统放锁：立刻拿到");
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_000, `远小于旧的 120 秒陈旧界（实际 ${elapsed}ms）`);
    await releaseServeStartLock(taken);
    assert.equal(await probeExclusiveLock(serveStartLockName(PORT, lockDir)), false, "放锁后立刻可再取");
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
});
