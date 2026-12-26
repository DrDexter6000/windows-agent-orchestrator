// test/commands/dashboardServe.test.js
//
// 第 145b 批（修正一 #8/#11 改定）：`dashboard serve` 实例进程的启动期与生命周期
// （注入缝；无真实监听、无 PowerShell、无 WMI——真实链路在 ownerDashboardE2e.test.js）。
// 第 272 批：看板没有口令。状态目录核对通过后删掉旧版本留下的 link.key（尽力而为），再监听；
// 服务只拿到 runDir 与 port。
//   - 状态目录核对不过 → result(state_dir_rejected)，退出码 1；
//   - 监听 EADDRINUSE → result(port_in_use)；
//   - 监听后每条失败路径统一收尾（读不出创建时间 / 写候选失败 / 日志写失败）：
//     写 result、有界关服务、退出码 1，不抛错不挂住；
//   - close() 一直不完成 → 停机预算硬出口，退出码 1；
//   - 截止时间过了还没被发布（迟到的失败者）→ 关服务退出，不删别人的记录；
//   - 收到对得上的停机请求 → 优雅退出 + 删自己这一代的 candidate 与 stop 请求，
//     只在记录仍是自己代际时按内容核对地删它；错 nonce 的请求被无视；
//   - 发布后被换成别的代际（被替换的旧代）→ 退出，新记录保留；
//   - 候选携带自己加载的 build；
//   - 实例轮询只在"读到别的代际"或"连续两次确实不存在"时判定被替换，读出错下一轮再看；
//     到截止时刻没看到发布，要再读一次记录确实不是自己才退出（修正二第 4、5 条）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";

import { dashboardServeCommand } from "../../src/commands/dashboardServe.js";
import { normalizeRunDir, stateDirFor, DASHBOARD_LAUNCH_DEADLINE_MS } from "../../src/application/dashboardPaths.js";
import { readInstanceRecordEx } from "../../src/application/dashboardFiles.js";

const GEN = "0123456789abcdef";

function world(overrides = {}) {
  const w = {
    stateDirOk: true,
    listenError: null,
    port: 9471,
    exits: [],
    closed: 0,
    connectionsClosed: 0,
    instance: null, // 模拟 instance.json 的内容（由测试推进）
    ...overrides,
  };
  const base = mkdtempSync(join(tmpdir(), "wao-serve-unit-"));
  mkdirSync(join(base, "runs"), { recursive: true });
  const runDir = normalizeRunDir(join(base, "runs"));
  const stateRoot = join(base, "state");
  const stateDir = stateDirFor(runDir, stateRoot);
  mkdirSync(stateDir, { recursive: true });
  const args = ["--run-dir", join(base, "runs"), "--state-root", stateRoot, "--generation", GEN];

  const fakeServer = {
    nonce: "ab".repeat(16),
    server: { closeAllConnections() { w.connectionsClosed += 1; } },
    listen: async () => {
      if (w.listenError !== null) throw w.listenError;
      return { port: w.port, host: "127.0.0.1", family: "IPv4" };
    },
    close: async () => { w.closed += 1; },
  };

  return {
    w, base, stateDir, runDir,
    injections: {
      log: () => {},
      createServerFn: () => fakeServer,
      // 封闭世界：网卡读数注入（默认选不出局域网地址 → 不传 lanHost）；真选址行为在
      // 专门的 LAN 用例里注入。
      selectLanAddressesFn: () => ({ primary: null, candidates: [] }),
      // 回环影子核验注入：默认"回环口径下没人"（真查询行为在专门的 LAN 用例里注入）。
      loopbackOwnersFn: async () => [],
      verifyStateDirFn: async () => (w.stateDirOk ? { ok: true } : { ok: false, reason: "acl_rejected" }),
      readCreatedAtFn: async () => 1_700_000_000_000,
      exitFn: (code) => { w.exits.push(code); },
      stopBudgetMs: 250,
    },
    args,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

const readInstance = (stateDir) => {
  try {
    return JSON.parse(readFileSync(join(stateDir, "instance.json"), "utf8"));
  } catch {
    return null;
  }
};
const readResult = (stateDir) => {
  try {
    return JSON.parse(readFileSync(join(stateDir, `result-${GEN}.json`), "utf8"));
  } catch {
    return null;
  }
};

/** 假服务器没有监听句柄：用一个 ref 的定时器撑住事件循环（生产由监听句柄承担）。 */
const holdLoop = () => setInterval(() => {}, 50);

test("serve: a rejected state dir writes result(state_dir_rejected) and exits non-zero", async (t) => {
  const setup = world({ stateDirOk: false });
  t.after(setup.cleanup);
  await dashboardServeCommand(setup.args, {}, setup.injections);
  assert.deepEqual(readResult(setup.stateDir), { reason: "state_dir_rejected" });
  assert.equal(setup.w.exits[0], 1);
});

test("serve: EADDRINUSE writes result(port_in_use) — the squatter is neither adopted nor killed", async (t) => {
  const setup = world({});
  setup.w.listenError = Object.assign(new Error("listen EADDRINUSE"), { code: "EADDRINUSE" });
  t.after(setup.cleanup);
  await dashboardServeCommand(setup.args, {}, setup.injections);
  assert.deepEqual(readResult(setup.stateDir), { reason: "port_in_use" });
  assert.equal(setup.w.exits[0], 1);
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "no candidate for a failed listen");
});

test("serve (145b-fix): an unreadable own creation time is a bounded failure AFTER listen — result written, closed, exit 1, no throw", async (t) => {
  const setup = world({});
  setup.injections.readCreatedAtFn = async () => null;
  t.after(setup.cleanup);
  await dashboardServeCommand(setup.args, {}, setup.injections);
  assert.deepEqual(readResult(setup.stateDir), { reason: "serve_error" });
  assert.deepEqual(setup.w.exits, [1], "exit code 1, exactly once, no hang");
  assert.equal(setup.w.closed, 1, "the listening server was closed");
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "no candidate without a creation time");
});

test("serve (145b-fix): a FAILED candidate write is a bounded failure — result written, closed, exit 1", async (t) => {
  const setup = world({});
  setup.injections.writeCandidateFn = async () => { throw Object.assign(new Error("EPERM"), { code: "EPERM" }); };
  t.after(setup.cleanup);
  await dashboardServeCommand(setup.args, {}, setup.injections);
  assert.deepEqual(readResult(setup.stateDir), { reason: "serve_error" });
  assert.deepEqual(setup.w.exits, [1]);
  assert.equal(setup.w.closed, 1, "the poll timer never existed — the unified fail path closed the server");
});

test("serve (145b-fix): a FAILED instance-log write after listen is a bounded failure — result written, closed, exit 1", async (t) => {
  const setup = world({});
  let lines = 0;
  setup.injections.createLoggerFn = () => ({
    line() {
      lines += 1;
      if (lines >= 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" }); // 第二行（监听成功之后）起写不进
    },
  });
  t.after(setup.cleanup);
  await dashboardServeCommand(setup.args, {}, setup.injections);
  assert.ok(lines >= 2, "the log was actually written to (and failed)");
  assert.deepEqual(readResult(setup.stateDir), { reason: "serve_error" });
  assert.deepEqual(setup.w.exits, [1], "exit code 1, exactly once, no throw, no hang");
  assert.equal(setup.w.closed, 1, "the listening server was closed by the unified failure path");
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "no candidate without a working log");
});

test("serve (145b-fix): a stuck server.close() hits the stop-budget hard exit — code 1, no hang", async (t) => {
  const setup = world({});
  const stuckServer = {
    nonce: "ab".repeat(16),
    server: { closeAllConnections() { setup.w.connectionsClosed += 1; } },
    listen: async () => ({ port: setup.w.port, host: "127.0.0.1", family: "IPv4" }),
    close: () => new Promise(() => {}), // 在途刷新永远不完成
  };
  setup.injections.createServerFn = () => stuckServer;
  const hold = holdLoop();
  const args = [...setup.args, "--deadline", String(Date.now() + 1200)];
  const started = Date.now();
  await dashboardServeCommand(args, {}, setup.injections);
  clearInterval(hold);
  assert.deepEqual(setup.w.exits, [1], "the budget exit fired with code 1");
  assert.equal(readResult(setup.stateDir), null, "a late-loser exit is not a failure result");
  assert.ok(Date.now() - started < 5000, "bounded: far below the test timeout");
});

const OTHER_GEN = "fedcba9876543210";
const NONCE = "ab".repeat(16);

const ownRecord = (setup, extra = {}) => ({
  protocol: 4, runDir: setup.runDir, pid: process.pid, processCreatedAt: 1_700_000_000_000,
  port: setup.w.port, nonce: NONCE, generation: GEN, build: { readable: true, srcTree: "f".repeat(40), dirty: false },
  bindHost: "0.0.0.0", lanHost: null, ...extra,
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 有上限的条件等待：条件一成立立刻返回；上限只是机器很忙时的兜底，不是要等的时间。
async function waitFor(predicate, ms = 15_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await sleep(10);
  }
  return false;
}
const candidateUp = (setup) => existsSync(join(setup.stateDir, `candidate-${GEN}.json`));
const writeStop = (setup) => writeFileSync(join(setup.stateDir, `stop-${GEN}.request`), JSON.stringify({ nonce: NONCE }));

test("serve (272): a leftover link.key is deleted before listen, and the server is created with runDir + port only", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 25;
  const created = [];
  const original = setup.injections.createServerFn;
  setup.injections.createServerFn = (input) => { created.push(input); return original(input); };
  const keyFile = join(setup.stateDir, "link.key");
  writeFileSync(keyFile, "ab".repeat(32)); // 第 241 批的残留
  const hold = holdLoop();
  await dashboardServeCommand([...setup.args, "--deadline", String(Date.now() + 600)], {}, setup.injections);
  clearInterval(hold);
  assert.deepEqual(setup.w.exits, [0], "the unpublished candidate exited as a late loser");
  assert.equal(existsSync(keyFile), false, "the retired key file is gone");
  assert.deepEqual(Object.keys(created[0]).sort(), ["host", "lan", "port", "runDir"], "the server gets the listen facts only (LAN batch: lan + host; no key path, no secret)");
  assert.equal(created[0].runDir, setup.runDir);
  assert.deepEqual([created[0].lan, created[0].host], [true, "0.0.0.0"], "the DEFAULT serve is the dual-bind LAN mode");
});

test("serve: 进程配置带注册表路径时，服务的配置里带上建好的车道额度面（quotaBoard.read/close）", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 25;
  const created = [];
  const original = setup.injections.createServerFn;
  setup.injections.createServerFn = (input) => { created.push(input); return original(input); };
  const hold = holdLoop();
  await dashboardServeCommand(
    [...setup.args, "--deadline", String(Date.now() + 600)],
    { registry: "D:/wao-dashboard-fixture/agents.json" },
    setup.injections,
  );
  clearInterval(hold);
  const board = created[0].quotaBoard;
  assert.ok(board && typeof board.read === "function" && typeof board.close === "function",
    "额度面是 { read, close } 形状的服务（注册表路径在它自己肚子里，不进服务配置）");
  assert.deepEqual(Object.keys(created[0]).filter((k) => k !== "quotaBoard").sort(), ["host", "lan", "port", "runDir"]);
});

test("serve (272): an undeletable link.key (a directory) does not stop the start", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 25;
  mkdirSync(join(setup.stateDir, "link.key")); // 删不掉的残留
  const hold = holdLoop();
  await dashboardServeCommand([...setup.args, "--deadline", String(Date.now() + 600)], {}, setup.injections);
  clearInterval(hold);
  assert.deepEqual(setup.w.exits, [0], "the instance started and exited as a late loser");
  assert.equal(readResult(setup.stateDir), null, "no failure was recorded");
});

/** 按脚本回放 instance.json 的读取结果（脚本读完后一律回"自己的记录"）。 */
function scriptedReads(setup, script) {
  let at = 0;
  const own = ownRecord(setup);
  return {
    consumed: () => at,
    fn: async () => {
      const item = at < script.length ? script[at] : "own";
      at += 1;
      if (item === "absent") return { status: "absent" };
      if (item === "error") return { status: "error" };
      if (item === "garbled") return { status: "present", raw: null, record: null }; // 在，但内容不认识（外部非原子写到一半等）
      if (item === "other") { const rec = ownRecord(setup, { generation: "9999888877776666", nonce: "cd".repeat(16) }); return { status: "present", raw: rec, record: rec }; }
      return { status: "present", raw: own, record: own };
    },
  };
}

async function runScripted(script) {
  const setup = world({});
  setup.injections.pollMs = 15;
  const reads = scriptedReads(setup, script);
  setup.injections.readInstanceFn = reads.fn;
  const hold = holdLoop();
  const command = dashboardServeCommand([...setup.args, "--deadline", String(Date.now() + 60_000)], {}, setup.injections);
  await waitFor(() => reads.consumed() >= script.length + 6 || setup.w.exits.length > 0);
  const exitedBeforeStop = [...setup.w.exits];
  if (exitedBeforeStop.length === 0) writeStop(setup);
  await command;
  clearInterval(hold);
  setup.cleanup();
  return { exitedBeforeStop, consumed: reads.consumed() };
}

test("serve (145b-fix2): one absent read — or absent / error / absent — is NOT 'replaced'; only another generation or two CONSECUTIVE absences are", async () => {
  for (const script of [
    ["own", "absent", "own", "absent", "own"],
    ["own", "absent", "error", "absent", "own"],
    ["own", "error", "error", "error", "own"],
    ["own", "garbled", "garbled", "garbled", "own"], // 内容不认识 ≠ 别的代际：下一轮再看
  ]) {
    const run = await runScripted(script);
    assert.deepEqual(run.exitedBeforeStop, [], `still serving after ${JSON.stringify(script)}`);
    assert.ok(run.consumed >= script.length, "the script really ran");
  }
  for (const script of [["own", "absent", "absent"], ["own", "other"]]) {
    const run = await runScripted(script);
    assert.deepEqual(run.exitedBeforeStop, [0], `replaced (clean exit) after ${JSON.stringify(script)}`);
  }
  // 还没被发布时，"不存在"本来就是常态：不判定任何事。
  const unpublished = await runScripted(["absent", "absent", "absent"]);
  assert.deepEqual(unpublished.exitedBeforeStop, [], "absence before publication is not a replacement");
});

test("serve (145b-fix2): at the deadline the instance reads the record ONE MORE time — only a record that is truly not its own makes it exit", async (t) => {
  const keepAlive = async (secondRead) => {
    const setup = world({});
    setup.injections.pollMs = 15;
    const deadline = Date.now() + 60_000;
    setup.injections.nowFn = () => deadline + 10; // 钟已过截止
    let reads = 0;
    const own = ownRecord(setup);
    setup.injections.readInstanceFn = async () => {
      reads += 1;
      if (reads % 2 === 1) return { status: "absent" }; // 每轮第一次读：还没看到发布
      return secondRead === "own" ? { status: "present", raw: own, record: own } : { status: secondRead };
    };
    const hold = holdLoop();
    const command = dashboardServeCommand([...setup.args, "--deadline", String(deadline)], {}, setup.injections);
    // 等到"该发生的事"发生（有上限的条件等待，不靠固定睡眠）：
    //   要退出的那一支等退出；要活着的两支等到至少两个完整轮询（每轮读两次）之后再断言还活着。
    if (secondRead === "absent") await waitFor(() => setup.w.exits.length > 0);
    else await waitFor(() => reads >= 4 || setup.w.exits.length > 0);
    const alive = setup.w.exits.length === 0;
    if (alive) writeStop(setup);
    await command;
    clearInterval(hold);
    setup.cleanup();
    return { alive, reads };
  };
  const published = await keepAlive("own");
  assert.equal(published.alive, true, "a publication that landed just before the deadline keeps the instance alive");
  assert.ok(published.reads >= 2);
  const unknown = await keepAlive("error");
  assert.equal(unknown.alive, true, "an unreadable second read is 'look again next round', not an exit");
  const gone = await keepAlive("absent");
  assert.equal(gone.alive, false, "two absent reads at the deadline: truly unpublished, it exits");
});

/** 一个真子进程，在 ms 毫秒内反复调用 dashboardFiles 的移除原语（旧代的收尾）。 */
function hammer(dir, fnName, arg, ms) {
  const filesUrl = new URL("../../src/application/dashboardFiles.js", import.meta.url).href;
  const script = `
    import * as files from ${JSON.stringify(filesUrl)};
    const [dir, fnName, arg, ms] = process.argv.slice(1);
    const end = Date.now() + Number(ms);
    let calls = 0;
    while (Date.now() < end) { await files[fnName](dir, arg); calls += 1; }
    console.log(calls);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, fnName, arg, String(ms)], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  let out = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  const done = new Promise((resolve) => {
    child.once("exit", () => resolve(Number(out.trim()) || 0));
    child.once("error", () => resolve(0));
  });
  return { done, kill: () => { try { child.kill(); } catch { /* 已退出 */ } } };
}

test("serve (145b-fix2) REAL TWO PROCESSES: an old generation hammering its own cleanup never makes the LIVE instance conclude it was replaced", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 10;
  // 借实例自己的记录读取观察"轮询已经看到发布"（看到自己那一代就算数）。
  let seenOwn = 0;
  setup.injections.readInstanceFn = async (dir) => {
    const read = await readInstanceRecordEx(dir);
    if (read.status === "present" && read.record?.generation === GEN) seenOwn += 1;
    return read;
  };
  const hold = holdLoop();
  const command = dashboardServeCommand([...setup.args, "--deadline", String(Date.now() + 60_000)], {}, setup.injections);
  assert.equal(await waitFor(() => candidateUp(setup)), true, "the instance is up");
  writeFileSync(join(setup.stateDir, "instance.json"), JSON.stringify(ownRecord(setup)));
  assert.equal(await waitFor(() => seenOwn >= 1), true, "the poll has SEEN its own publication");
  // 另一个真进程：旧代反复收尾（删"自己的"记录——代际对不上，它什么都不该碰）。
  const old = hammer(setup.stateDir, "removeInstanceRecordIfGeneration", OTHER_GEN, 1800);
  try {
    const calls = await old.done;
    assert.ok(calls > 20, `the other process really hammered (${calls} calls)`);
    assert.deepEqual(setup.w.exits, [], "the live instance never judged itself replaced while the old generation was cleaning up");
    assert.equal(readInstance(setup.stateDir)?.generation, GEN, "its record was never taken");
  } finally {
    old.kill();
    writeStop(setup);
    await command;
    clearInterval(hold);
  }
});

test("serve (145b-fix3): an unpublished candidate whose reads keep failing past the deadline does not live forever — it exits once the failure has lasted a launch deadline", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 15;
  const deadline = Date.now() + 60_000;
  let clock = deadline + 1_000; // 刚过截止
  setup.injections.nowFn = () => clock;
  let reads = 0;
  setup.injections.readInstanceFn = async () => { reads += 1; return { status: "error" }; }; // 一直读不出
  const hold = holdLoop();
  const command = dashboardServeCommand([...setup.args, "--deadline", String(deadline)], {}, setup.injections);
  try {
    assert.equal(await waitFor(() => reads >= 6), true, "several polls ran");
    assert.deepEqual(setup.w.exits, [], "just past the deadline an unreadable record is 'look again next round', not an exit");
    clock = deadline + DASHBOARD_LAUNCH_DEADLINE_MS + 1; // 读不出已持续超过一个拉起期限
    assert.equal(await waitFor(() => setup.w.exits.length > 0), true, "it gave up: nobody could ever name this process, so it must not outlive its deadline for good");
    assert.deepEqual(setup.w.exits, [0], "the same clean 'deadline passed, never published' exit");
  } finally {
    if (setup.w.exits.length === 0) writeStop(setup); // 断言失败时也别把进程挂住
    await command;
    clearInterval(hold);
  }
});
test("serve: an unpublished generation past its deadline is a late loser — it closes and exits, touching no record", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  const others = { protocol: 3, runDir: setup.runDir, pid: 1, processCreatedAt: 1, port: 1, nonce: "cd".repeat(16), generation: "ffffffffffffffff", build: { readable: false, srcTree: null, dirty: null }, bindHost: "127.0.0.1", lanHost: null };
  writeFileSync(join(setup.stateDir, "instance.json"), JSON.stringify(others));
  const args = [...setup.args, "--deadline", String(Date.now() + 1200)];
  const hold = holdLoop();
  await dashboardServeCommand(args, {}, setup.injections);
  clearInterval(hold);
  assert.deepEqual(setup.w.exits, [0]);
  assert.equal(setup.w.closed, 1, "the server was closed");
  assert.deepEqual(readInstance(setup.stateDir), others, "another generation's record is untouched");
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "its own candidate was cleaned up on exit");
});

test("serve: a matching stop request stops it gracefully; its OWN record, candidate and stop request are removed; a wrong nonce is ignored", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  const args = [...setup.args, "--deadline", String(Date.now() + 60_000)];
  const hold = holdLoop();
  const command = dashboardServeCommand(args, {}, setup.injections);
  await new Promise((r) => setTimeout(r, 300));
  const mine = { protocol: 4, runDir: setup.runDir, pid: process.pid, processCreatedAt: 1_700_000_000_000, port: setup.w.port, nonce: "ab".repeat(16), generation: GEN, build: { readable: true, srcTree: "f".repeat(40), dirty: false }, bindHost: "0.0.0.0", lanHost: null };
  writeFileSync(join(setup.stateDir, "instance.json"), JSON.stringify(mine));
  // 先来一个错 nonce 的请求：必须被无视。
  writeFileSync(join(setup.stateDir, `stop-${GEN}.request`), JSON.stringify({ nonce: "ff".repeat(16) }));
  await new Promise((r) => setTimeout(r, 1500));
  assert.deepEqual(setup.w.exits, [], "a wrong-nonce request never stops the instance");
  // 对得上的请求：优雅退出并清理。
  writeFileSync(join(setup.stateDir, `stop-${GEN}.request`), JSON.stringify({ nonce: "ab".repeat(16) }));
  await command;
  clearInterval(hold);
  assert.deepEqual(setup.w.exits, [0]);
  assert.equal(setup.w.closed, 1);
  assert.equal(readInstance(setup.stateDir), null, "its own instance.json was removed (content-verified)");
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "own candidate removed");
  assert.equal(existsSync(join(setup.stateDir, `stop-${GEN}.request`)), false, "own stop request removed");
});

test("serve: once published, being superseded by another generation exits the old one; the NEW record and ITS files survive", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 20;
  let seenOwn = 0; // 借实例自己的记录读取观察"轮询已经看到发布"
  setup.injections.readInstanceFn = async (dir) => {
    const read = await readInstanceRecordEx(dir);
    if (read.status === "present" && read.record?.generation === GEN) seenOwn += 1;
    return read;
  };
  const args = [...setup.args, "--deadline", String(Date.now() + 60_000)];
  const hold = holdLoop();
  const command = dashboardServeCommand(args, {}, setup.injections);
  assert.equal(await waitFor(() => candidateUp(setup)), true, "the instance is up");
  const mine = { protocol: 4, runDir: setup.runDir, pid: process.pid, processCreatedAt: 1_700_000_000_000, port: setup.w.port, nonce: "ab".repeat(16), generation: GEN, build: { readable: true, srcTree: "f".repeat(40), dirty: false }, bindHost: "0.0.0.0", lanHost: null };
  writeFileSync(join(setup.stateDir, "instance.json"), JSON.stringify(mine));
  assert.equal(await waitFor(() => seenOwn >= 1), true, "the poll has SEEN its own publication before it is replaced");
  writeFileSync(join(setup.stateDir, "instance.json"), JSON.stringify({ ...mine, generation: "9999888877776666", nonce: "cd".repeat(16) }));
  await command;
  clearInterval(hold);
  assert.deepEqual(setup.w.exits, [0]);
  const kept = readInstance(setup.stateDir);
  assert.notEqual(kept, null, "the NEW generation's record is kept");
  assert.equal(kept.generation, "9999888877776666");
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "the OLD generation's candidate was still cleaned (own name only)");
});

test("serve (LAN): auto-selection lands ONLY in the candidate (the server derives dynamically); an explicit --lan-host is pinned into the server config", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 25;
  setup.injections.selectLanAddressesFn = () => ({ primary: "192.168.50.23", candidates: [{ address: "192.168.50.23", iface: "Wi-Fi", kind: "physical" }] });
  const created = [];
  const original = setup.injections.createServerFn;
  setup.injections.createServerFn = (input) => { created.push(input); return original(input); };
  const hold = holdLoop();
  const command = dashboardServeCommand([...setup.args, "--deadline", String(Date.now() + 60_000)], {}, setup.injections);
  try {
    assert.equal(await waitFor(() => candidateUp(setup)), true, "the instance is up");
    assert.equal(created[0].lan, true);
    assert.equal(created[0].host, "0.0.0.0");
    assert.equal(created[0].lanHost, undefined, "auto-selection is NOT pinned into the server config (the server refreshes its own 5s-TTL snapshot)");
    const candidate = JSON.parse(readFileSync(join(setup.stateDir, `candidate-${GEN}.json`), "utf8"));
    assert.deepEqual([candidate.bindHost, candidate.lanHost], ["0.0.0.0", "192.168.50.23"], "the candidate records the selection for status display");
    assert.equal(Object.keys(candidate).length, 7, "the closed 7-key candidate");
  } finally {
    writeStop(setup); // 收尾：优雅退出（候选读到之后的断言失败也别把进程挂住）
    await command;
    clearInterval(hold);
  }

  // 显式 --lan-host：服务端固定进白名单与 /api/lan。
  const pinned = world({});
  t.after(pinned.cleanup);
  pinned.injections.pollMs = 25;
  pinned.injections.selectLanAddressesFn = () => ({ primary: null, candidates: [] });
  const pinnedCreated = [];
  const pinnedOriginal = pinned.injections.createServerFn;
  pinned.injections.createServerFn = (input) => { pinnedCreated.push(input); return pinnedOriginal(input); };
  const pinnedHold = holdLoop();
  const pinnedCommand = dashboardServeCommand([...pinned.args, "--lan-host", "10.0.0.5", "--deadline", String(Date.now() + 60_000)], {}, pinned.injections);
  try {
    assert.equal(await waitFor(() => existsSync(join(pinned.stateDir, `candidate-${GEN}.json`))), true, "the pinned instance is up");
    assert.equal(pinnedCreated[0].lanHost, "10.0.0.5", "an explicit --lan-host IS pinned into the server config");
    const candidate = JSON.parse(readFileSync(join(pinned.stateDir, `candidate-${GEN}.json`), "utf8"));
    assert.equal(candidate.lanHost, "10.0.0.5");
  } finally {
    writeStop(pinned);
    await pinnedCommand;
    clearInterval(pinnedHold);
  }
});

test("serve (LAN): --local-only flips to lan:false + 127.0.0.1 (no lanHost anywhere); --lan-host pins it; the two are exclusive", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.pollMs = 25;
  setup.injections.selectLanAddressesFn = () => ({ primary: "192.168.50.23", candidates: [] });
  const created = [];
  const original = setup.injections.createServerFn;
  setup.injections.createServerFn = (input) => { created.push(input); return original(input); };
  const hold = holdLoop();
  const command = dashboardServeCommand([...setup.args, "--local-only", "--deadline", String(Date.now() + 60_000)], {}, setup.injections);
  try {
    assert.equal(await waitFor(() => candidateUp(setup)), true, "the instance is up");
    assert.deepEqual([created[0].lan, created[0].host, created[0].lanHost], [false, "127.0.0.1", undefined], "local-only is loopback only");
    const candidate = JSON.parse(readFileSync(join(setup.stateDir, `candidate-${GEN}.json`), "utf8"));
    assert.deepEqual([candidate.bindHost, candidate.lanHost], ["127.0.0.1", null], "the candidate says local-only (lanHost null)");
  } finally {
    writeStop(setup);
    await command;
    clearInterval(hold);
  }

  const pinned = world({});
  t.after(pinned.cleanup);
  pinned.injections.pollMs = 25;
  pinned.injections.selectLanAddressesFn = () => ({ primary: null, candidates: [] });
  const pinnedCreated = [];
  const pinnedOriginal = pinned.injections.createServerFn;
  pinned.injections.createServerFn = (input) => { pinnedCreated.push(input); return pinnedOriginal(input); };
  const pinnedHold = holdLoop();
  const pinnedCommand = dashboardServeCommand([...pinned.args, "--lan-host", "10.0.0.5", "--deadline", String(Date.now() + 60_000)], {}, pinned.injections);
  try {
    assert.equal(await waitFor(() => existsSync(join(pinned.stateDir, `candidate-${GEN}.json`))), true, "the pinned instance is up");
    assert.deepEqual([pinnedCreated[0].lan, pinnedCreated[0].host, pinnedCreated[0].lanHost], [true, "0.0.0.0", "10.0.0.5"], "an explicit --lan-host pins the address (even when the NIC read finds none)");
  } finally {
    writeStop(pinned);
    await pinnedCommand;
    clearInterval(pinnedHold);
  }
  const bare = world({});
  await assert.rejects(
    () => dashboardServeCommand([...bare.args, "--local-only", "--lan-host", "10.0.0.5"], {}, bare.injections),
    /不能同时使用/,
  );
  const malformed = world({});
  await assert.rejects(
    () => dashboardServeCommand([...malformed.args, "--lan-host", "not-an-ip"], {}, malformed.injections),
    /--lan-host/,
  );
});

test("serve (LAN): a loopback shadow on a wildcard-bound port is port_in_use (the launcher's port-change retry keeps working)", async (t) => {
  const setup = world({});
  t.after(setup.cleanup);
  setup.injections.loopbackOwnersFn = async () => [1337]; // 回环口径下已有别人：通配 bind 的自己不在那个口径里
  await dashboardServeCommand([...setup.args, "--deadline", String(Date.now() + 60_000)], {}, setup.injections);
  assert.deepEqual(readResult(setup.stateDir), { reason: "port_in_use" });
  assert.deepEqual(setup.w.exits, [1]);
  assert.equal(setup.w.closed, 1, "the bound server was closed");
  assert.equal(existsSync(join(setup.stateDir, `candidate-${GEN}.json`)), false, "no candidate for a shadowed port");
  // 查询读不出（null）≠ 有人：如实继续启动。
  const uncertain = world({});
  t.after(uncertain.cleanup);
  uncertain.injections.pollMs = 25;
  uncertain.injections.loopbackOwnersFn = async () => null;
  const created = [];
  const original = uncertain.injections.createServerFn;
  uncertain.injections.createServerFn = (input) => { created.push(input); return original(input); };
  const hold = holdLoop();
  const command = dashboardServeCommand([...uncertain.args, "--deadline", String(Date.now() + 60_000)], {}, uncertain.injections);
  try {
    assert.equal(await waitFor(() => candidateUp(uncertain)), true, "an unreadable loopback query does not stop the start");
    assert.notEqual(created.length, 0);
  } finally {
    writeStop(uncertain);
    await command;
    clearInterval(hold);
  }
});
