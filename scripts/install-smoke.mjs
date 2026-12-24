#!/usr/bin/env node
// scripts/install-smoke.mjs
//
// 从零安装后的短检查：在一份已经 `npm ci` 且 `npm link` 过的检出上跑，证明装完真能用。
// 各系统同一份脚本；不联网、不调模型。
//
//   npm run install-smoke -- [--only id,id] [--out <结果.json>]
//
// 每项打印一行 `[install-smoke] PASS|FAIL|PENDING <id> <一句话>`，一项失败后面的照跑；全过退出 0，
// 否则 1（参数写错 2）。PENDING = 失败但已登记在 test/platform-pending.json（kind:"smoke"），不算失败。临时文件都在脚本自己的 mkdtemp 里，结束时整个删掉。

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { isPidAlive, readOwnerLease } from "../src/application/ownerLiveness.js";
import { defaultKillTree } from "./canonical-test.mjs";
import { PLATFORM_PENDING_NAME, activeEntries } from "./platformPending.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// 假 worker：<标记文件> <pid 文件>。起一个孙进程，两个都一直不退，直到标记文件被删
// （本脚本被强杀、没人删标记时，五分钟后自己退）。
const FAKE_WORKER = `import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
const [marker, pidFile] = process.argv.slice(2);
setInterval(() => { if (!existsSync(marker)) process.exit(0); }, 200);
setTimeout(() => process.exit(0), 300_000);
if (pidFile) {
  const child = spawn(process.execPath, [process.argv[1], marker], { stdio: "ignore", windowsHide: true });
  writeFileSync(pidFile, JSON.stringify([process.pid, child.pid]));
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "fake worker running" }] } }));
}
`;

// 抢锁子进程：<锁模块 URL> <锁基目录> <超时毫秒> [hold]。打印 got / busy / released。
const LOCK_CHILD = `const [moduleUrl, baseDir, timeoutMs, hold] = process.argv.slice(2);
const { exclusiveLockName, acquireExclusiveLock } = await import(moduleUrl);
try {
  const release = await acquireExclusiveLock(exclusiveLockName("install-smoke", baseDir, "lock"), { timeoutMs: Number(timeoutMs) });
  console.log("got");
  if (!hold) await release();
  else {
    // 收到一行就释放（进程不退）；父进程关掉 stdin 就退出。
    process.stdin.once("data", async () => { await release(); console.log("released"); });
    process.stdin.once("end", () => process.exit(0));
  }
} catch (error) {
  if (error.code !== "EXCLUSIVE_LOCK_TIMEOUT") throw error;
  console.log("busy");
}
`;

// 子进程看到的是一台刚装好的机器：只带起进程要用的变量，加上防向下派发的两个标记。
// 其余（宿主标记、配置目录、GIT_*、密钥）一概不带。
const KEEP_ENV = new Set(["PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "WINDIR", "COMSPEC", "PROGRAMFILES", "PROGRAMDATA",
  "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "USERNAME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL",
  "WAO_IN_WORKER", "WAO_ALLOW_NESTED_DISPATCH"]);

const tail = (text) => String(text).trim().slice(-300);

/** 起子进程收输出；到 deadline 还没结束就杀掉并按失败报。 */
function run(label, file, args, { cwd, env, deadline, shell = false }) {
  return new Promise((done, fail) => {
    const child = spawn(file, args, { cwd, env, shell, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(async () => {
      timedOut = true;
      await defaultKillTree(child.pid); // 只结束本脚本自己起的进程树
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      fail(new Error(`超时：${label}`));
    }, Math.max(1, deadline - Date.now()));
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); fail(error); });
    child.on("close", (status) => { if (timedOut) return; clearTimeout(timer); done({ label, status, stdout, stderr }); });
  });
}

/** 命令须成功；返回它打印的第一个顶层 JSON 对象。 */
function jsonOf({ label, status, stdout, stderr }) {
  if (status !== 0) throw new Error(`${label} 退出码 ${status}：${tail(stderr || stdout)}`);
  const match = /^\{[\s\S]*?^\}/m.exec(stdout);
  if (!match) throw new Error(`${label} 没有打印 JSON：${tail(stdout)}`);
  return JSON.parse(match[0]);
}

/** 轮询到 probe 返回真值；过了 deadline 就以 what 报失败。 */
async function until(deadline, what, probe) {
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error(`超时：${what}`);
    await sleep(100);
  }
}

// PATH 上的全局命令经系统 shell 起（它不一定是可直接执行的文件）。命令串都是常量。
const globalWao = (args, { dir, env, deadline }) =>
  run(`wao ${args}`, `wao ${args}`, [], { cwd: dir, env, deadline, shell: true });

async function globalEntry(ctx) {
  const { version } = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const printed = await globalWao("--version", ctx);
  if (printed.status !== 0) throw new Error(`PATH 上的 wao 跑不起来（npm link 过了吗）：${tail(printed.stderr)}`);
  if (printed.stdout.trim() !== version) throw new Error(`wao --version 是 ${tail(printed.stdout)}，package.json 是 ${version}`);
  // 安装根：对表外宿主名做 `mcp bind` 只打印一段带安装根路径的注册片段，不读不写宿主配置。
  const { stdio } = jsonOf(await globalWao("mcp bind --host install-smoke", ctx));
  const linked = realpathSync.native(resolve(stdio.args[0], "..", ".."));
  if (linked !== realpathSync.native(ROOT)) throw new Error(`全局 wao 指向 ${linked}，不是本检出 ${ROOT}`);
  return `全局 wao ${version}，安装根就是本检出`;
}

async function doctor(ctx) {
  // 指向不存在的注册表 = 刚装完的状态，也不去读本检出的私有注册表。
  const result = await globalWao("doctor --format json --registry none.json", ctx);
  if (result.status !== 0) {
    const verdict = /"verdict": "([^"]*)"/.exec(result.stdout)?.[1];
    throw new Error(`wao doctor 退出码 ${result.status}：${verdict ?? tail(result.stderr)}`);
  }
  return `wao doctor 正常结束：${jsonOf(result).verdict}`;
}

/** 运行目录里现在登记着的后台 runner pid（本次检查的运行目录只有自己的运行）。 */
function runnerPids(runs) {
  if (!existsSync(runs)) return [];
  return readdirSync(runs)
    .filter((name) => name.startsWith(".owner-"))
    .map((name) => readOwnerLease(runs, name.slice(".owner-".length), Date.now()).pid)
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

async function dispatchStop({ dir, env, deadline }) {
  const repo = join(dir, "repo");
  const runs = join(dir, "runs");
  const marker = join(dir, "alive");
  const pidFile = join(dir, "pids.json");
  const worker = join(dir, "fake-worker.mjs");
  const registry = join(dir, "agents.json");
  mkdirSync(repo);
  writeFileSync(marker, "");
  writeFileSync(worker, FAKE_WORKER);
  writeFileSync(registry, JSON.stringify({
    agents: {
      smoke_worker: { backend: "claude-code", binary: process.execPath, prependArgs: [worker, marker, pidFile], cwd: repo },
    },
  }));
  const git = async (...args) => {
    const result = await run(`git ${args.join(" ")}`, "git", args, { cwd: repo, env, deadline });
    if (result.status !== 0) throw new Error(`${result.label} 退出码 ${result.status}：${tail(result.stderr)}`);
  };
  await git("init", "-q");
  await git("-c", "user.name=install-smoke", "-c", "user.email=install-smoke@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "init");

  // 用本检出的 CLI：派发、后台 runner、停止、收口都走真实路径。
  const wao = async (...args) => jsonOf(await run(`wao ${args[0]}`, process.execPath,
    [join(ROOT, "bin", "wao.js"), ...args], { cwd: repo, env, deadline }));
  const runners = new Set();
  try {
    const { runId } = await wao("run", "smoke_worker", "--prompt", "install smoke", "--background",
      "--cwd", repo, "--registry", registry, "--run-dir", runs);
    const running = await until(deadline, "status 一直没到 running", async () => {
      const status = await wao("status", runId, "--run-dir", runs);
      if (["completed", "failed", "aborted", "timed_out"].includes(status.state)) {
        throw new Error(`派发后运行直接到了 ${status.state}`);
      }
      return status.state === "running" && existsSync(pidFile) ? status : null;
    });
    for (const pid of runnerPids(runs)) runners.add(pid);
    const fakes = JSON.parse(readFileSync(pidFile, "utf8"));
    if (!fakes.every((pid) => isPidAlive(pid))) throw new Error("停止前假 worker 或孙进程已经不在");

    const stopped = await wao("stop", runId, "--observed-seq", String(running.observedSeq),
      "--reason", "install smoke check", "--run-dir", runs, "--registry", registry);
    if (stopped.terminalState !== "aborted" || stopped.verified !== true) {
      const { terminalState, verified, outcome, taskkillCalled, taskkillExitCode } = stopped;
      throw new Error(`stop 结果 ${JSON.stringify({ terminalState, verified, outcome, taskkillCalled, taskkillExitCode })}`);
    }
    await until(deadline, "stop 之后假 worker 或孙进程还在", () => !fakes.some((pid) => isPidAlive(pid)));
    const { state } = await wao("status", runId, "--run-dir", runs);
    if (state !== "aborted") throw new Error(`stop 之后 status 是 ${state}`);
    const { candidates } = await wao("runs", "settle", "--run-dir", runs);
    if (candidates.some((c) => c.runId === runId)) throw new Error("停止后的运行仍列在 runs settle 候选里");
    return "后台派发到 running，stop 已核实中止，假 worker 与孙进程都不在了，runs settle 正常";
  } finally {
    // 删掉标记，假进程自己退出，runner 随后收尾；过时还在的按登记的 pid 结束。
    for (const pid of runnerPids(runs)) runners.add(pid);
    rmSync(marker, { force: true });
    const fakes = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, "utf8")) : [];
    await until(Date.now() + 10_000, "收尾", () => ![...fakes, ...runners].some((pid) => isPidAlive(pid)))
      .catch(() => Promise.all([...runners, ...fakes].filter((pid) => isPidAlive(pid)).map((pid) => defaultKillTree(pid))));
  }
}

function lockTools({ dir, env, deadline }) {
  const script = join(dir, "lock-child.mjs");
  writeFileSync(script, LOCK_CHILD);
  const moduleUrl = pathToFileURL(join(ROOT, "src", "exclusiveLock.js")).href;
  const attempt = async (cwd, timeoutMs) => {
    const result = await run("抢锁子进程", process.execPath, [script, moduleUrl, dir, String(timeoutMs)], { cwd, env, deadline });
    if (result.status !== 0) throw new Error(`抢锁子进程退出码 ${result.status}：${tail(result.stderr)}`);
    return result.stdout.trim();
  };
  const hold = async (cwd) => {
    const child = spawn(process.execPath, [script, moduleUrl, dir, "5000", "hold"], { cwd, env, windowsHide: true });
    let output = "";
    let errors = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { errors += chunk; });
    child.stdin.on("error", () => {});
    const exited = new Promise((done) => child.on("close", done));
    const kill = async () => { child.kill("SIGKILL"); await exited; };
    const says = (word) => until(deadline, `持锁子进程没有打印 ${word}`, () => {
      if (output.includes(word)) return true;
      if (child.exitCode !== null) throw new Error(`持锁子进程提前退出：${tail(errors || output)}`);
      return false;
    });
    try {
      await says("got");
    } catch (error) {
      await kill();
      throw error;
    }
    return { release: async () => { child.stdin.write("release\n"); await says("released"); }, kill };
  };
  return { attempt, hold };
}

async function lockTwoDirs(ctx) {
  const [first, second] = ["first", "second"].map((name) => join(ctx.dir, name));
  mkdirSync(first);
  mkdirSync(second);
  const { attempt, hold } = lockTools(ctx);
  const holder = await hold(first);
  try {
    if (await attempt(second, 300) !== "busy") throw new Error("锁被持有时，另一工作目录的进程也拿到了");
    await holder.release();
    if (await attempt(second, 1000) !== "got") throw new Error("持有者释放后仍拿不到锁");
  } finally {
    await holder.kill();
  }
  return "两个工作目录抢同一把锁：持有时拿不到，释放后立刻拿到";
}

async function lockCrash(ctx) {
  const { attempt, hold } = lockTools(ctx);
  const holder = await hold(ctx.dir);
  try {
    if (await attempt(ctx.dir, 300) !== "busy") throw new Error("锁被持有时另一个进程也拿到了");
  } finally {
    await holder.kill();
  }
  if (await attempt(ctx.dir, 1000) !== "got") throw new Error("持有者被强杀后，新进程拿不到同一把锁");
  return "持有者被强杀后，新进程立刻拿到同一把锁";
}

// [id, 时限毫秒, 检查]；时限合计两分钟。
const CHECKS = [
  ["global-entry", 15_000, globalEntry],
  ["doctor", 25_000, doctor],
  ["dispatch-stop", 60_000, dispatchStop],
  ["lock-two-dirs", 10_000, lockTwoDirs],
  ["lock-crash", 10_000, lockCrash],
];

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (!["--only", "--out"].includes(flag) || !value) throw new Error(`看不懂的参数：${argv.slice(i).join(" ")}`);
    options[flag.slice(2)] = value;
  }
  const only = options.only?.split(",");
  const unknown = only?.filter((id) => !CHECKS.some(([known]) => known === id)) ?? [];
  if (unknown.length > 0) throw new Error(`没有这个检查项：${unknown.join(", ")}`);
  return { only, out: options.out };
}

async function main({ only, out }) {
  const list = JSON.parse(readFileSync(join(ROOT, "test", PLATFORM_PENDING_NAME), "utf8"));
  const pending = new Set(activeEntries(list.entries, process.platform).filter((e) => e.kind === "smoke").map((e) => e.file));
  const tmp = mkdtempSync(join(tmpdir(), "wao-install-smoke-"));
  const results = [];
  try {
    const home = join(tmp, "home");
    const childTmp = join(tmp, "tmp");
    mkdirSync(home);
    mkdirSync(childTmp);
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) => KEEP_ENV.has(name.toUpperCase()))),
      WAO_NODE: process.execPath,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: join(home, "AppData", "Local"),
      APPDATA: join(home, "AppData", "Roaming"),
      TMPDIR: childTmp,
      TEMP: childTmp,
      TMP: childTmp,
      // 占位值：假 worker 不登录；给了它，派发就不会去读本机的长期令牌。
      CLAUDE_CODE_OAUTH_TOKEN: "placeholder",
    };
    for (const [id, limitMs, check] of CHECKS) {
      if (only && !only.includes(id)) continue;
      const dir = join(tmp, id);
      mkdirSync(dir);
      const started = Date.now();
      let ok = true;
      let detail;
      try {
        detail = await check({ dir, env, deadline: started + limitMs });
      } catch (error) {
        ok = false;
        detail = error.message;
      }
      detail = String(detail).replace(/\s+/g, " ").trim();
      const known = pending.has(id);
      console.log(`[install-smoke] ${ok ? "PASS" : known ? "PENDING" : "FAIL"} ${id} ${detail}`);
      if (ok && known) console.log(`[install-smoke] PENDING-NOW-GREEN ${id}`);
      results.push({ id, ok, pending: known, detail, durationMs: Date.now() - started });
    }
  } finally {
    try {
      rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (error) {
      console.error(`[install-smoke] 临时目录没删干净：${tmp}（${error.code}）`);
    }
  }
  const ok = results.every((result) => result.ok || result.pending);
  if (out) writeFileSync(resolve(out), `${JSON.stringify({ ok, results }, null, 2)}\n`);
  return ok ? 0 : 1;
}

let options = null;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(`[install-smoke] ${error.message}`);
  process.exitCode = 2;
}
if (options) process.exitCode = await main(options);
