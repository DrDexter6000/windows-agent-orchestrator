// test/isolation-infra/ownerDashboardE2e.test.js
//
// 第 145b 批（决定 0131 第 2 条）：常驻看板的本机端到端——真实 WMI 子进程、
// 临时状态根（--state-root 显式传给子进程链，绝不碰真实 %LOCALAPPDATA%）、临时
// 运行目录。WMI 用例不跳过；跳过不算通过。
// 第 241 批：链接是 `http://127.0.0.1:<port>/v2/#key=<长期口令>`。
//
//   1. `wao dashboard --no-open` 经 WMI 拉起实例；启动它的命令进程退出后实例仍在服务；
//   2. 再运行一次复用同一实例（同 pid、同端口、同口令），口令直接能读 /api/overview；
//   3. 两个 `wao dashboard` 同时运行，只有一个实例；
//   4. 固定端口被占，立即报 port_in_use（不把占用者当看板、不动它）；
//   5. status 如实；stop 优雅退出，instance.json 被删；
//   6. restart 换新的 nonce 与 pid，口令不变（重启不换口令）；
//   7. 记录里的协议版本是旧协议时拒绝发链接（非零退出、restart 提示）；
//   8. `--rotate-link`：新口令立刻生效、旧口令立刻失效，打印新链接；
//   9. 端口变了（上次端口被占）：自动换口令，并明说旧书签作废。
//
// 测试结束前一定把起过的实例 stop；stop 不掉就按记录里的 pid 结束这个测试自己
// 起的进程，并让测试失败。启动器输出里的 URL/口令只进测试进程内存，不落盘。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:net";

import {
  normalizeRunDir,
  stateDirFor,
  DASHBOARD_LAUNCH_DEADLINE_MS,
  DASHBOARD_STOP_BUDGET_MS,
} from "../../src/application/dashboardPaths.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const CLI = join(ROOT, "src", "cli.js");

/** 运行一次真实的 `wao dashboard …`（本测试选中的 node 直接跑 cli.js）。 */
function runDashboard(args, { timeoutMs = 60_000 } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [CLI, "dashboard", ...args], {
      cwd: ROOT,
      env: { ...process.env, WAO_ALLOW_NESTED_DISPATCH: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c) => { stderr += c.toString("utf8"); });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* already gone */ }
    }, timeoutMs);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 读出状态目录里所有 candidate-*.json 的 pid（含未发布的输家）。 */
function collectCandidatePids(stateDir) {
  const out = [];
  try {
    for (const name of readdirSync(stateDir)) {
      if (!/^candidate-[0-9a-f]{16}.json$/.test(name)) continue;
      try {
        const value = JSON.parse(readFileSync(join(stateDir, name), "utf8"));
        if (Number.isInteger(value?.pid) && value.pid > 0) out.push(value.pid);
      } catch { /* 半写/坏文件跳过 */ }
    }
  } catch { /* 目录不在 */ }
  return [...new Set(out)];
}

/** 读状态目录里的 instance.json（缺失给 null）。 */
function readInstance(stateDir) {
  try {
    return JSON.parse(readFileSync(join(stateDir, "instance.json"), "utf8"));
  } catch {
    return null;
  }
}

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5_000) });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  return { status: response.status, body };
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** 这个测试文件自己起过的实例 pid（收尾兜底用）。 */
const startedPids = new Set();

// 收尾判"自己退出"的有界等待：没发布的候选进程最迟在启动期限加停机预算之后自行退出，
// 再留 5 秒给高负载下的进程退出（TD-194：两次全量里 stop 后立刻判活，被判成要强杀）。
const SELF_EXIT_GRACE_MS = DASHBOARD_LAUNCH_DEADLINE_MS + DASHBOARD_STOP_BUDGET_MS + 5_000;

/** 在有界时间内等这些 pid 自己退出；返回到时仍活着的。 */
async function stillAliveAfterGrace(pids) {
  const deadline = Date.now() + SELF_EXIT_GRACE_MS;
  let alive = pids.filter((pid) => pidAlive(pid));
  while (alive.length > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 250));
    alive = alive.filter((pid) => pidAlive(pid));
  }
  return alive;
}

/** 收尾：先试真正的 stop；还有活着的（含未发布的候选进程）就按 pid 结束并让测试失败。
 *  修正一 #16：兜底强杀只用来防止泄漏，用到它本身就是红——不能“杀掉了所以绿”。 */
async function stopEverything(stateDir, stateRootLabel) {
  for (const pid of collectCandidatePids(stateDir)) startedPids.add(pid);
  const stopped = await runDashboard(["stop", "--state-root", stateRootLabel, "--run-dir", RUN_DIR]);
  const stubborn = await stillAliveAfterGrace([...startedPids]);
  for (const pid of stubborn) {
    // 只按记录里取得的具体 pid 结束（本测试自己经命令链起起来的进程）。
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15_000 });
  }
  assert.deepEqual(
    stubborn,
    [],
    `收尾需要强杀 pid [${stubborn.join(", ")}] 才算失败：stop 之后它们本该自己退出（已按 pid 结束以免泄漏）`,
  );
  return stopped;
}

// 一个共享的世界：一个临时运行目录 + 一个临时状态根。
const RUN_DIR = mkdtempSync(join(tmpdir(), "wao-dash-e2e-runs-"));
mkdirSync(RUN_DIR, { recursive: true });
// 状态根必须是一个“还不存在”的目录（生产首次运行即如此）：ensure 只对新建目录设
// ACL，已存在而核对不过的目录按契约拒绝——所以这里给到 wao/dashboard 这一级。
// 修正一 #2/#16：目录名带空格（用户名带空格是常见形态，命令行要引用得住）。
const STATE_BASE = mkdtempSync(join(tmpdir(), "wao dash e2e state-"));
const STATE_ROOT = join(STATE_BASE, "wao dashboard root");
const STATE_DIR = stateDirFor(normalizeRunDir(resolve(RUN_DIR)), STATE_ROOT);
const DASH = ["--state-root", STATE_ROOT, "--run-dir", RUN_DIR];

const URL_LINE = /http:\/\/127\.0\.0\.1:(\d+)\/v2\/#key=([0-9a-f]{64})/;

/** 从一次启动器输出里拿 URL 行。 */
function urlOf(run) {
  const m = URL_LINE.exec(run.stdout);
  return m === null ? null : { port: Number(m[1]), key: m[2] };
}

test("E2E-1 WMI 拉起 + 命令进程退出后仍在服务；E2E-2 复用同一口令", async (t) => {
  const first = await runDashboard(["--no-open", ...DASH]);
  assert.equal(first.code, 0, `launcher exits 0 (stdout: ${first.stdout}\nstderr: ${first.stderr})`);
  const firstUrl = urlOf(first);
  assert.notEqual(firstUrl, null, "the key URL is printed once for --no-open");
  assert.ok(first.stdout.includes("#key=") && !first.stdout.includes("?key="), "the key rides the fragment only");

  const record = readInstance(STATE_DIR);
  assert.notEqual(record, null, "instance.json published");
  assert.equal(record.protocol, 2);
  startedPids.add(record.pid);
  assert.ok(pidAlive(record.pid), "the serve process is alive after the launcher exited");
  // 修正二 #3/#8：启动器用完就删自己的锁、发布后删掉消费过的候选——运行中的状态目录里只有
  // 实例记录、实例日志、长期口令与上次端口。
  assert.deepEqual(
    readdirSync(STATE_DIR).sort(),
    ["instance.json", "instance.log", "last-port.json", "link.key"],
    "no lock, no candidate, no residue while the instance runs",
  );
  const health = await fetchJson(`http://127.0.0.1:${record.port}/health`);
  assert.deepEqual([health.status, health.body.nonce], [200, record.nonce], "health answers with the recorded nonce");
  // E2E-2：链接里的口令直接能读数据。
  const overview = await fetchJson(`http://127.0.0.1:${record.port}/api/overview`, {
    authorization: `Bearer ${firstUrl.key}`,
  });
  assert.equal(overview.status, 200, "the link key reads /api/overview");

  // 再跑一次复用同一实例；口令不变（重启/复用都不换口令）。
  const second = await runDashboard(["--no-open", ...DASH]);
  assert.equal(second.code, 0);
  const secondUrl = urlOf(second);
  assert.notEqual(secondUrl, null);
  assert.equal(secondUrl.port, record.port, "same port");
  assert.equal(secondUrl.key, firstUrl.key, "the SAME long-term key (reuse keeps it)");
  const after = readInstance(STATE_DIR);
  assert.equal(after.pid, record.pid, "same pid — reused, not restarted");
});

test("E2E-3 (145b-fix) 冷启动争锁：空状态目录并行两个 wao dashboard，最后只有一个实例", async () => {
  // 全新的运行目录 + 全新的状态根：两边都走"拉起"分支（真锁竞争）。
  const runDir2 = mkdtempSync(join(tmpdir(), "wao-dash-e2e-cold-"));
  mkdirSync(runDir2, { recursive: true });
  const stateBase2 = mkdtempSync(join(tmpdir(), "wao dash e2e cold-"));
  const stateRoot2 = join(stateBase2, "wao dashboard root");
  const stateDir2 = stateDirFor(normalizeRunDir(resolve(runDir2)), stateRoot2);
  const dash2 = ["--state-root", stateRoot2, "--run-dir", runDir2];
  const both = await Promise.all([
    runDashboard(["--no-open", ...dash2]),
    runDashboard(["--no-open", ...dash2]),
  ]);
  assert.ok(both.every((r) => r.code === 0), `both callers succeed (codes: ${both.map((r) => r.code)}, out: ${both.map((r) => r.stdout.slice(0, 160) + " | err: " + r.stderr.slice(0, 240))})`);
  const record = readInstance(stateDir2);
  assert.notEqual(record, null, "exactly one instance.json");
  startedPids.add(record.pid);
  const urls = both.map((r) => URL_LINE.exec(r.stdout)).filter((m) => m !== null).map((m) => Number(m[1]));
  assert.equal(urls.length, 2, "both printed a key URL");
  assert.deepEqual([...new Set(urls)], [record.port], "both URLs point at the ONE instance port");
  const candidatePids = collectCandidatePids(stateDir2);
  for (const pid of candidatePids) startedPids.add(pid);
  if (candidatePids.filter((x) => x !== record.pid).length > 0) {
    const deadline = Date.now() + 40_000;
    while (Date.now() < deadline) {
      if (candidatePids.filter((x) => x !== record.pid && pidAlive(x)).length === 0) break;
      await sleep(1000);
    }
    const leftover = candidatePids.filter((x) => x !== record.pid && pidAlive(x));
    assert.deepEqual(leftover, [], "the unpublished candidate exited by itself after its deadline");
  }
  const stop = await runDashboard(["stop", ...dash2]);
  assert.equal(stop.code, 0, `stop after the cold race (stdout: ${stop.stdout})`);
  rmSync(runDir2, { recursive: true, force: true });
  rmSync(stateBase2, { recursive: true, force: true });
});

test("E2E-5 status 如实；stop 优雅退出且 instance.json 被删，口令文件留着（下次还用）", async () => {
  const record = readInstance(STATE_DIR);
  assert.notEqual(record, null);
  const keyBefore = readFileSync(join(STATE_DIR, "link.key"), "utf8");
  const status = await runDashboard(["status", ...DASH]);
  assert.equal(status.code, 0);
  assert.ok(status.stdout.includes(`pid ${record.pid}`) && status.stdout.includes(`端口 ${record.port}`), `status prints facts (got: ${status.stdout})`);
  assert.ok(!/[0-9a-f]{64}/.test(status.stdout), "no link key in status output");

  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0, `stop exits 0 (stdout: ${stop.stdout}\nstderr: ${stop.stderr})`);
  assert.ok(!existsSync(join(STATE_DIR, "instance.json")), "instance.json removed by the instance itself");
  assert.equal(pidAlive(record.pid), false, "the serve process exited gracefully");
  // 一次拉起加 stop 之后，状态目录只剩实例日志、长期口令与上次端口（锁不再常驻）。
  assert.deepEqual(readdirSync(STATE_DIR).sort(), ["instance.log", "last-port.json", "link.key"], "no lock/candidate/result/stop/stale residue");
  assert.equal(readFileSync(join(STATE_DIR, "link.key"), "utf8"), keyBefore, "the key file survives a stop");
});

test("E2E-6 restart 换新的 pid 与 nonce；口令不变", async (t) => {
  // 先起一个实例（正常 stop 之后 last-port.json 还在：这次拉起应该把它拿回来）。
  const remembered = (() => {
    try {
      return JSON.parse(readFileSync(join(STATE_DIR, "last-port.json"), "utf8")).port;
    } catch {
      return null;
    }
  })();
  const up = await runDashboard(["--no-open", ...DASH]);
  assert.equal(up.code, 0);
  const upUrl = urlOf(up);
  assert.notEqual(upUrl, null);
  if (remembered !== null) assert.equal(upUrl.port, remembered, "a normal stop does not lose the port: the next start takes it back");
  const old = readInstance(STATE_DIR);
  startedPids.add(old.pid);

  const restarted = await runDashboard(["restart", "--no-open", ...DASH], { timeoutMs: 90_000 });
  assert.equal(restarted.code, 0, `restart exits 0 (stdout: ${restarted.stdout}\nstderr: ${restarted.stderr})`);
  const fresh = readInstance(STATE_DIR);
  assert.notEqual(fresh, null);
  startedPids.add(fresh.pid);
  assert.notEqual(fresh.pid, old.pid, "a new process");
  assert.notEqual(fresh.nonce, old.nonce, "a fresh nonce");
  assert.equal(pidAlive(old.pid), false, "the old generation exited before the new one started");

  // 口令不变（重启、代码升级都不换口令）：旧链接在新实例上照常能读。
  const restartedUrl = urlOf(restarted);
  assert.equal(restartedUrl.key, upUrl.key, `restart keeps the long-term key (ports ${upUrl.port} -> ${restartedUrl.port})`);
  const overview = await fetchJson(`http://127.0.0.1:${fresh.port}/api/overview`, { authorization: `Bearer ${upUrl.key}` });
  assert.equal(overview.status, 200, "the key from before the restart still works");
  // 旧格式的交换路由不再存在。
  const retired = await fetchJson(`http://127.0.0.1:${fresh.port}/api/session`, { authorization: `Bearer ${upUrl.key}` });
  assert.equal(retired.status, 404, "the retired exchange route is the fixed 404");
  // 收尾：停掉新代。
  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0);
});

test("E2E-7 (145b-fix + sol 可选 3) 旧协议实例：拒绝发链接；status 照常；协议仍是 1 时直接 restart 能迁过来", async () => {
  // 起一个真实例，把它的记录协议字段改成 1（pid/创建时间/端口/nonce 都是真的——活的）。
  const up = await runDashboard(["--no-open", ...DASH]);
  assert.equal(up.code, 0, "instance up");
  const live = readInstance(STATE_DIR);
  assert.notEqual(live, null);
  startedPids.add(live.pid);
  writeFileSync(join(STATE_DIR, "instance.json"), JSON.stringify({ ...live, protocol: 1 }));
  const refused = await runDashboard(["--no-open", ...DASH]);
  assert.notEqual(refused.code, 0, "non-zero exit for a LIVE incompatible instance");
  assert.ok(refused.stdout.includes("restart") || refused.stderr.includes("restart"), "the fixed restart hint");
  assert.ok(!refused.stdout.includes("#key="), "NO link is handed out for the old protocol");
  // 迁移出口：旧实例的 status 照常可用（stop 不看协议，只核对身份与记录形状）。
  const status = await runDashboard(["status", ...DASH]);
  assert.equal(status.code, 0, `status works on the old-protocol instance (stdout: ${status.stdout})`);
  assert.ok(status.stdout.includes("协议版本 1"), "status reports the old protocol");

  // 记录仍是协议 1 时直接 restart：stop 认得旧记录，新代以新协议拉起并发布链接。
  const restarted = await runDashboard(["restart", "--no-open", ...DASH], { timeoutMs: 90_000 });
  assert.equal(restarted.code, 0, `restart migrates the old instance (stdout: ${restarted.stdout}\nstderr: ${restarted.stderr})`);
  const fresh = readInstance(STATE_DIR);
  assert.notEqual(fresh, null, "a new record exists");
  startedPids.add(fresh.pid);
  assert.equal(fresh.protocol, 2, "the new generation speaks the current protocol");
  assert.notEqual(fresh.pid, live.pid, "a new process");
  assert.equal(pidAlive(live.pid), false, "the old protocol's process is gone");
  const restartedUrl = urlOf(restarted);
  assert.notEqual(restartedUrl, null, "a working link is printed after the restart");
  assert.equal((await fetchJson(`http://127.0.0.1:${fresh.port}/api/overview`, { authorization: `Bearer ${restartedUrl.key}` })).status, 200, "the new link works");
  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0);
});

test("E2E-10 (口径 2 + opus 必改 2): a CORRUPT key file is repaired before the child starts — real path, no fake child", async () => {
  // 先正常起一次拿到状态目录与口令，再停掉。
  await stopEverything(STATE_DIR, STATE_ROOT);
  const up = await runDashboard(["--no-open", ...DASH]);
  assert.equal(up.code, 0);
  const firstUrl = urlOf(up);
  const record = readInstance(STATE_DIR);
  startedPids.add(record.pid);
  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0);
  // 把口令文件写坏（子进程会因此起不来；修复必须发生在起子进程之前）。
  const keyFile = join(STATE_DIR, "link.key");
  writeFileSync(keyFile, "half-writt");
  const repaired = await runDashboard(["--no-open", ...DASH], { timeoutMs: 90_000 });
  assert.equal(repaired.code, 0, `wao dashboard repairs the corrupt key and starts (stdout: ${repaired.stdout}\nstderr: ${repaired.stderr})`);
  assert.ok(repaired.stdout.includes("看板口令文件损坏，已换新口令，旧书签作废，请用新链接。"), "the fixed corruption line");
  const newUrl = urlOf(repaired);
  assert.notEqual(newUrl, null, "a link with the new key is printed");
  assert.notEqual(newUrl.key, firstUrl.key, "the old key is gone");
  assert.match(readFileSync(keyFile, "utf8"), /^[0-9a-f]{64}$/, "the file on disk is a valid key again");
  assert.equal(readFileSync(keyFile, "utf8"), newUrl.key, "…and it is the key the link carries");
  const fresh = readInstance(STATE_DIR);
  startedPids.add(fresh.pid);
  assert.equal((await fetchJson(`http://127.0.0.1:${fresh.port}/api/overview`, { authorization: `Bearer ${firstUrl.key}` })).status, 401, "the old bookmarked key is refused");
  assert.equal((await fetchJson(`http://127.0.0.1:${fresh.port}/api/overview`, { authorization: `Bearer ${newUrl.key}` })).status, 200, "the new link works");
  const finalStop = await runDashboard(["stop", ...DASH]);
  assert.equal(finalStop.code, 0);
});

test("E2E-11 (round 4 / sol 必改 1): --rotate-link while STOPPED publishes nothing — the next launch says the old bookmarks are void", async () => {
  await stopEverything(STATE_DIR, STATE_ROOT);
  const up = await runDashboard(["--no-open", ...DASH]);
  assert.equal(up.code, 0);
  const firstUrl = urlOf(up);
  const record = readInstance(STATE_DIR);
  startedPids.add(record.pid);
  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0);
  const recordFile = join(STATE_DIR, "last-port.json");
  const recordBefore = readFileSync(recordFile, "utf8");

  const rotated = await runDashboard(["--rotate-link", ...DASH]);
  assert.equal(rotated.code, 0, `rotate-link exits 0 (stdout: ${rotated.stdout}\nstderr: ${rotated.stderr})`);
  assert.ok(rotated.stdout.includes("看板没在运行"), "no link was published");
  assert.equal(readFileSync(recordFile, "utf8"), recordBefore, "the publish record did NOT move (no link was issued)");

  const next = await runDashboard(["--no-open", ...DASH], { timeoutMs: 90_000 });
  assert.equal(next.code, 0, `the next launch starts (stdout: ${next.stdout}\nstderr: ${next.stderr})`);
  assert.ok(next.stdout.includes("口令换过了，旧书签作废，请用新链接。"), "the stale fingerprint makes the next publish say the key changed");
  const fresh = urlOf(next);
  assert.notEqual(fresh, null);
  assert.equal(fresh.port, record.port, "back on the published port");
  assert.notEqual(fresh.key, firstUrl.key, "the stopped rotation was not adopted; the launch rotated again");
  const live = readInstance(STATE_DIR);
  startedPids.add(live.pid);
  assert.equal((await fetchJson(`http://127.0.0.1:${live.port}/api/overview`, { authorization: `Bearer ${firstUrl.key}` })).status, 401, "the old bookmark is refused");
  assert.equal((await fetchJson(`http://127.0.0.1:${live.port}/api/overview`, { authorization: `Bearer ${fresh.key}` })).status, 200, "the new link works");
  const finalStop = await runDashboard(["stop", ...DASH]);
  assert.equal(finalStop.code, 0);
});

test("E2E-8 (241) --rotate-link：旧口令当场失效、新口令当场生效，打印新链接", async () => {
  const up = await runDashboard(["--no-open", ...DASH]);
  assert.equal(up.code, 0);
  const old = urlOf(up);
  assert.notEqual(old, null);
  const record = readInstance(STATE_DIR);
  startedPids.add(record.pid);
  assert.equal((await fetchJson(`http://127.0.0.1:${record.port}/api/overview`, { authorization: `Bearer ${old.key}` })).status, 200, "the old link works before the rotation");

  const rotated = await runDashboard(["--rotate-link", ...DASH]);
  assert.equal(rotated.code, 0, `rotate exits 0 (stdout: ${rotated.stdout}\nstderr: ${rotated.stderr})`);
  assert.ok(rotated.stdout.includes("口令已更换"), "the rotation is reported");
  const fresh = urlOf(rotated);
  assert.notEqual(fresh, null, "the new link is printed");
  assert.equal(fresh.port, record.port, "the port does not change");
  assert.notEqual(fresh.key, old.key, "a new key");

  assert.equal((await fetchJson(`http://127.0.0.1:${record.port}/api/overview`, { authorization: `Bearer ${old.key}` })).status, 401,
    "the OLD key is refused immediately (no restart)");
  assert.equal((await fetchJson(`http://127.0.0.1:${record.port}/api/overview`, { authorization: `Bearer ${fresh.key}` })).status, 200,
    "the NEW key works immediately");
  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0);
});

test("E2E-9 (241) 端口变了（上次端口被占）：自动换口令，并明说旧书签作废", async (t) => {
  // 先正常起一次，让"上次端口"被记住，然后停掉。
  await stopEverything(STATE_DIR, STATE_ROOT);
  const first = await runDashboard(["--no-open", ...DASH]);
  assert.equal(first.code, 0);
  const firstUrl = urlOf(first);
  assert.notEqual(firstUrl, null, "the first launch printed its link");
  const firstRecord = readInstance(STATE_DIR);
  startedPids.add(firstRecord.pid);
  const stop = await runDashboard(["stop", ...DASH]);
  assert.equal(stop.code, 0);
  const remembered = JSON.parse(readFileSync(join(STATE_DIR, "last-port.json"), "utf8")).port;
  assert.equal(remembered, firstRecord.port, "the published port was remembered");

  // 把"上次端口"占住（改用 127.0.0.1 上的一个真监听；占用者是本测试进程）。
  const squatter = createServer();
  await new Promise((r) => squatter.listen(remembered, "127.0.0.1", r));
  t.after(() => new Promise((r) => squatter.close(r)));

  const again = await runDashboard(["--no-open", ...DASH], { timeoutMs: 90_000 });
  assert.equal(again.code, 0, `the launcher falls back to a random port (stdout: ${again.stdout}\nstderr: ${again.stderr})`);
  assert.ok(again.stdout.includes("端口变了，旧书签作废，请用新链接"), "the port-change line is printed");
  const nextUrl = urlOf(again);
  assert.notEqual(nextUrl, null);
  assert.notEqual(nextUrl.port, remembered, "a different port");
  assert.notEqual(nextUrl.key, firstUrl.key, "the key rotated with the port");
  const record = readInstance(STATE_DIR);
  startedPids.add(record.pid);
  assert.equal((await fetchJson(`http://127.0.0.1:${record.port}/api/overview`, { authorization: `Bearer ${firstUrl.key}` })).status, 401,
    "the old bookmark's key is dead on the new port");
  assert.equal((await fetchJson(`http://127.0.0.1:${record.port}/api/overview`, { authorization: `Bearer ${nextUrl.key}` })).status, 200,
    "the new link works");
  const finalStop = await runDashboard(["stop", ...DASH]);
  assert.equal(finalStop.code, 0);
});

test("E2E-4 固定端口被占：立即报 port_in_use，不动占用者", async (t) => {
  // 清干净旧状态，保证这次必然走“拉起”分支。
  await stopEverything(STATE_DIR, STATE_ROOT);
  rmSync(join(STATE_DIR, "instance.json"), { force: true });

  const squatter = createServer();
  await new Promise((r) => squatter.listen(0, "127.0.0.1", r));
  const { port } = squatter.address();
  const squatterPid = process.pid; // 占端口的是本测试进程
  t.after(() => new Promise((r) => squatter.close(r)));

  const refused = await runDashboard(["--no-open", "--port", String(port), ...DASH], { timeoutMs: 90_000 });
  assert.notEqual(refused.code, 0, "non-zero exit");
  assert.ok(refused.stdout.includes("端口已被占用") || refused.stderr.includes("端口已被占用"),
    `the fixed port_in_use text is printed (stdout: ${refused.stdout}\nstderr: ${refused.stderr})`);
  assert.ok(pidAlive(squatterPid), "the port squatter was neither killed nor adopted");
  assert.equal(readInstance(STATE_DIR), null, "no instance.json was published");
  // 修正一 #5：启动器读到 result-<g>.json 后即删（读后即清），这里不再断言它残留；
  // 语义由 dashboardControl 单测钉住（removeResult 被调用）。
});

test("E2E 收尾：没有实例残留（含候选进程；强杀兜底即失败）", async () => {
  for (const pid of collectCandidatePids(STATE_DIR)) startedPids.add(pid);
  const stopped = await stopEverything(STATE_DIR, STATE_ROOT);
  assert.equal(readInstance(STATE_DIR), null, "no instance record left behind");
  for (const pid of startedPids) {
    assert.equal(pidAlive(pid), false, `pid ${pid} (started by this test) is gone`);
  }
  rmSync(RUN_DIR, { recursive: true, force: true });
  rmSync(STATE_BASE, { recursive: true, force: true });
});
