// test/isolation-infra/platformProcess.test.js
//
// src/platform/ 的结束进程树与查进程。解析与选目标用夹具测（三个系统的样本在任何
// 系统上都能跑）；末尾一条起真进程，走本机系统的那条路。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  processTreeTargets,
  killProcessTree,
  killProcessTreeAndWait,
  startKillProcessTree,
  readProcessGroupTable,
} from "../../src/platform/processTree.js";
import {
  parseProcStat,
  parsePsSeconds,
  parsePsTimeTable,
  parsePsCommandList,
  PS_SYSTEM_MODULES,
  readProcessStartTimeMs,
  readProcessTable,
  listProcessCommandLines,
  readProcessName,
  countChildProcesses,
  readProcessStartMarker,
  startMarkerToMs,
  readListenerPids,
} from "../../src/platform/processInfo.js";
import { snapshotDescendants } from "../../src/backends/processActivity.js";
import { defaultRunnerScan, buildRunnerScanScript } from "../../src/application/runSettle.js";
import { defaultKillScan, defaultWmiSpawnBroker } from "../../src/application/runnerLaunch.js";
import { scanRunnersSync } from "../../scripts/reliability/componentDrills.mjs";
import { readExeProductVersion } from "../../scripts/reliability/harness-inventory.mjs";

const SELF = 50;
// pid ppid pgid
const HEAD = ["1 0 1", "10 1 10", "50 10 50"];
const table = (...rows) => [...HEAD, ...rows, ""].join("\n");

test("processTreeTargets: 目标不是组长——只走父子关系，绝不按组（同组的 WAO 子进程不动）", () => {
  const ps = table("60 50 50", "100 50 50", "101 100 50");
  assert.deepEqual(processTreeTargets(ps, 100, SELF), [101, 100]);
});

test("processTreeTargets: 目标是组长——被系统收养的同组进程也算，子先于父", () => {
  const ps = table("200 50 200", "  201   200   200", "202 1 200", "300 1 300");
  const targets = processTreeTargets(ps, 200, SELF);
  assert.deepEqual([...targets].sort(), [200, 201, 202]);
  assert.ok(targets.indexOf(201) < targets.indexOf(200));
});

test("processTreeTargets: 组长已退出——只有组号还认得出的子孙照样结束", () => {
  assert.deepEqual(processTreeTargets(table("302 1 300", "303 302 300"), 300, SELF), [303, 302, 300]);
});

test("processTreeTargets: 自己所在的组不按组杀；自己、祖先、1 号进程不列", () => {
  const ps = ["1 0 1", "10 1 400", "50 10 400", "70 1 400"].join("\n");
  assert.deepEqual(processTreeTargets(ps, 400, SELF), [400]);
  for (const spared of [1, 10, SELF]) assert.deepEqual(processTreeTargets(ps, spared, SELF), []);
});

// 非 Windows 的结束动作：表按轮给，记录发出的信号。
function posixKill({ tables, failures = {}, platform = "linux" }) {
  const signals = [];
  let reads = 0;
  return {
    signals,
    reads: () => reads,
    options: {
      platform,
      selfPid: SELF,
      listTable: () => tables(reads++),
      kill: (pid, signal) => {
        signals.push([pid, signal]);
        if (failures[pid]) throw Object.assign(new Error(failures[pid]), { code: failures[pid] });
      },
    },
  };
}

test("killProcessTree 非 Windows: 第二轮才冒出的子孙再杀一轮", () => {
  const rounds = [table("100 50 100", "101 100 100"), table("102 1 100"), table()];
  const fake = posixKill({ tables: (n) => rounds[n] });
  assert.deepEqual(killProcessTree(100, fake.options), { called: true, exitCode: 0 });
  assert.deepEqual(fake.signals, [[101, "SIGKILL"], [100, "SIGKILL"], [102, "SIGKILL"]]);
});

test("killProcessTree 非 Windows: 一直有新子孙也最多三轮", () => {
  const fake = posixKill({ tables: (n) => table("100 50 100", `${200 + n} 100 100`) });
  killProcessTree(100, fake.options);
  assert.equal(fake.reads(), 3);
  assert.deepEqual(fake.signals.map(([pid]) => pid), [200, 100, 201, 202]);
});

test("processTreeTargets: 祖先在目标组里也不按组杀", () => {
  // 本进程另起了组，父进程 10 还在 400 组里。
  const ps = ["1 0 1", "10 1 400", "50 10 50", "70 1 400"].join("\n");
  assert.deepEqual(processTreeTargets(ps, 400, SELF), [400]);
});

test("killProcessTree 非 Windows: 进程表读不到不等于没有子孙——只敢动自己起的直接子进程，退出码给 null", async () => {
  // 两种读不到：取表给 null，或直接抛。
  for (const unreadable of [() => null, () => { throw new Error("no table"); }]) {
    const other = posixKill({ tables: unreadable });
    assert.deepEqual(killProcessTree(100, other.options), { called: true, exitCode: null });
    assert.deepEqual(other.signals, [], "不知道谁是祖先，一个信号都不发");

    const own = posixKill({ tables: unreadable });
    assert.deepEqual(killProcessTree(100, { ...own.options, ownChild: true }), { called: true, exitCode: null });
    assert.deepEqual(own.signals, [[100, "SIGKILL"]]);
  }

  const waited = posixKill({ tables: () => null });
  assert.deepEqual(await killProcessTreeAndWait(100, waited.options), { ok: false });

  const started = posixKill({ tables: () => null });
  startKillProcessTree(100, started.options);
  assert.deepEqual(started.signals, [[100, "SIGKILL"]]);

  const later = posixKill({ tables: (n) => (n === 0 ? table("100 50 100", "101 100 100") : null) });
  assert.deepEqual(killProcessTree(100, later.options), { called: true, exitCode: null });
  assert.deepEqual(later.signals, [[101, "SIGKILL"], [100, "SIGKILL"]], "已发的信号保留");
});

test("killProcessTree 非 Windows: 退出码分目标已不在与出错；不该杀的 pid 不发信号", () => {
  const gone = posixKill({ tables: () => table(), failures: { 100: "ESRCH" } });
  assert.deepEqual(killProcessTree(100, gone.options), { called: true, exitCode: 128 });

  const denied = posixKill({ tables: () => table("100 50 100"), failures: { 100: "EPERM" } });
  assert.deepEqual(killProcessTree(100, denied.options), { called: true, exitCode: null });

  const spared = posixKill({ tables: () => table() });
  for (const pid of [1, 10, SELF, 0, -1, undefined]) {
    assert.deepEqual(killProcessTree(pid, spared.options), { called: false, exitCode: null });
  }
  assert.deepEqual(spared.signals, []);
});

test("startKillProcessTree 非 Windows: 只结束自己起的直接子进程", () => {
  const own = posixKill({ tables: () => table("100 50 50") });
  assert.equal(startKillProcessTree(100, own.options), null);
  assert.deepEqual(own.signals, [[100, "SIGKILL"]]);

  const other = posixKill({ tables: () => table("100 1 100") });
  startKillProcessTree(100, other.options);
  assert.deepEqual(other.signals, [], "父进程不是本进程 = 这个 pid 已不是要结束的那个");
});

test("startKillProcessTree: 注入的 spawnFn 在任何系统上都代替 taskkill", () => {
  for (const platform of ["win32", "linux", "darwin"]) {
    const calls = [];
    const killer = startKillProcessTree(4242, {
      platform,
      spawnFn: (...args) => { calls.push(args); return "killer"; },
      spawnOptions: { windowsHide: true },
    });
    assert.equal(killer, "killer");
    assert.deepEqual(calls, [["taskkill", ["/pid", "4242", "/T", "/F"], { windowsHide: true }]]);
  }
});

test("killProcessTreeAndWait: Windows 等 taskkill 的结果；非 Windows 发信号", async () => {
  let seen;
  const execFileFn = (cmd, args, options, callback) => { seen = [cmd, args, options]; callback(new Error("exit 128")); };
  assert.deepEqual(await killProcessTreeAndWait(77, { execFileFn, platform: "win32" }), { ok: false });
  assert.deepEqual(seen, ["taskkill", ["/PID", "77", "/T", "/F"], { timeout: 15_000, windowsHide: true }]);

  const fake = posixKill({ tables: () => table("77 1 77") });
  assert.deepEqual(await killProcessTreeAndWait(77, fake.options), { ok: true });
  assert.deepEqual(fake.signals, [[77, "SIGKILL"]]);
});

test("parseProcStat: 进程名带空格和括号时从最后一个 \")\" 之后数", () => {
  const line = "7 (a) b (c)) S 3 5 7 0 -1 4194560 0 0 0 0 11 22 0 0 20 0 1 0 12345 1000 100\n";
  assert.deepEqual(parseProcStat(line), { name: "a) b (c)", state: "S", ppid: 3, pgrp: 5, cpuTicks: 33, startTicks: 12345 });
  for (const bad of ["", "7 no-parens S 3", "7 (x) S 3", null]) assert.equal(parseProcStat(bad), null);
});

test("parsePsSeconds: etime 与 time 的各种写法", () => {
  const cases = {
    "00:05": 5,
    "   12:34": 754,
    "01:02:03": 3723,
    "2-03:04:05": 183845,
    "0:00.01": 0.01,
    "1234:56.78": 74096.78,
  };
  for (const [text, seconds] of Object.entries(cases)) assert.equal(parsePsSeconds(text), seconds, text);
  for (const bad of ["", "-", "5", "a:b", undefined]) assert.equal(parsePsSeconds(bad), null);
});

test("macOS 的 ps 输出: 时间表与进程清单", () => {
  assert.deepEqual(
    [...parsePsTimeTable("    1     0  12:00.50\n  200     1   0:00.01\n junk\n")],
    [[1, { ppid: 0, cpu100ns: 7_205_000_000, ioBytes: 0 }], [200, { ppid: 1, cpu100ns: 100_000, ioBytes: 0 }]],
  );
  const names = "  100 node\n  101 node\n  102 Google Chrome\n  103 node\n  104 \n";
  const commands = [
    "  100     1 01:00 S    /usr/local/bin/node /w/wao.js --run-id run_a",
    "  101     1 00:10 Ss   (node)",
    "  102     1 00:10 R+   /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --x",
    "  103     1 00:00 Z    (node)",
    "  104     1 00:10 S    /opt/bin/node x.js",
  ].join("\n");
  assert.deepEqual(parsePsCommandList(names, commands, 100_000), [
    { pid: 100, ppid: 1, name: "node", commandLine: "/usr/local/bin/node /w/wao.js --run-id run_a", startedAtMs: 40_000 },
    { pid: 101, ppid: 1, name: "node", commandLine: null, startedAtMs: 90_000 },
    { pid: 102, ppid: 1, name: "Google Chrome", commandLine: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --x", startedAtMs: 90_000 },
    { pid: 104, ppid: 1, name: "node", commandLine: "/opt/bin/node x.js", startedAtMs: 90_000 },
  ]);
});

test("macOS 进程清单: 先查命令行，再查名字", async () => {
  const seen = [];
  const execFileFn = (cmd, args, options, callback) => {
    seen.push(args.join(" "));
    callback(null, args.includes("-axwwo") ? "  100     1 01:00 S    /usr/bin/node a.js\n" : "  100 node\n");
  };
  const rows = await listProcessCommandLines({ platform: "darwin", execFileFn });
  assert.deepEqual(seen, ["-axwwo pid=,ppid=,etime=,stat=,command=", "-axo pid=,ucomm="]);
  assert.deepEqual(rows.map((row) => [row.pid, row.name]), [[100, "node"]]);
});

// ---- Linux 的 /proc 夹具 ----
const fail = (code) => Object.assign(new Error(code), { code });
const statLine = (pid, comm, state, ppid, ticks = 0, start = 0, pgrp = pid) =>
  `${pid} (${comm}) ${state} ${ppid} ${pgrp} ${pgrp} 0 -1 4194560 0 0 0 0 ${ticks} 0 0 0 20 0 1 0 ${start} 1000 100`;

function fakeProc(files, { links = {}, errors = {} } = {}) {
  return {
    readFile: (path) => {
      if (errors[path]) throw fail(errors[path]);
      if (Object.hasOwn(files, path)) return files[path];
      throw fail("ENOENT");
    },
    readdir: () => ["self", ...new Set(Object.keys(files).map((path) => path.split("/")[2]).filter((n) => /^\d+$/.test(n)))],
    readlink: (path) => {
      if (Object.hasOwn(links, path)) return links[path];
      throw fail("EACCES");
    },
  };
}

const PROC = fakeProc({
  "/proc/stat": "cpu  1 2 3\nbtime 1700000000\nprocesses 9\n",
  "/proc/100/stat": statLine(100, "MainThread", "S", 1, 250, 500),
  "/proc/100/io": "rchar: 1000\nwchar: 24\nsyscr: 7\nread_bytes: 4096\n",
  "/proc/100/cmdline": "node\0/w/wao.js\0--run-id\0run_a\0",
  "/proc/100/comm": "Kimi\n",
  "/proc/101/stat": statLine(101, "node", "R", 100, 1, 600),
  "/proc/101/cmdline": "",
  "/proc/102/stat": statLine(102, "old", "Z", 100),
  "/proc/103/stat": statLine(103, "gone", "S", 100),
  "/proc/999/status": "vanished between readdir and stat",
}, {
  links: { "/proc/100/exe": "/usr/bin/node (deleted)" },
  errors: { "/proc/101/cmdline": "EACCES", "/proc/103/cmdline": "ENOENT" },
});

test("Linux 启动时间: btime 加启动节拍（每秒 100）；读不到 → null", async () => {
  assert.equal(await readProcessStartTimeMs(100, { platform: "linux", io: PROC }), 1_700_000_005_000);
  assert.equal(await readProcessStartTimeMs(555, { platform: "linux", io: PROC }), null);
  assert.equal(await readProcessStartTimeMs(100, { platform: "aix", io: PROC }), null);
});

test("Windows 查进程的命令先限定系统自带模块（否则环境不全时会全扫，超过时限）", async () => {
  const seen = [];
  const execFileFn = (cmd, args, options, callback) => { seen.push(args.at(-1)); callback(new Error("exit 1")); };
  const system = { platform: "win32", execFileFn };
  assert.equal(await readProcessStartTimeMs(42, system), null);
  assert.equal(await countChildProcesses(42, system), -1);
  assert.deepEqual(await defaultRunnerScan("run_x", execFileFn, null, { platform: "win32" }), { failed: true });
  assert.equal(seen.length, 3);
  for (const command of seen) assert.ok(command.startsWith(PS_SYSTEM_MODULES), command);
});

test("TD-495: 所有自带 PS_SYSTEM_MODULES 的 PowerShell 入口（-Command / -EncodedCommand）前缀不重复且不缺", async () => {
  const assertPrefixedOnce = (script, label) => {
    assert.ok(script.startsWith(PS_SYSTEM_MODULES), `${label} 以 PS_SYSTEM_MODULES 开头`);
    assert.equal(script.split(PS_SYSTEM_MODULES).length - 1, 1, `${label} 只拼一次前缀`);
  };

  // 进程扫描脚本本体自带前缀，外部调用方不再手工拼。
  assertPrefixedOnce(buildRunnerScanScript("run_x", 1700000000000), "buildRunnerScanScript");

  // runnerLaunch 的两条可注入 Windows 路：-Command 扫描与 -EncodedCommand WMI 起桥。
  let killCommand;
  await defaultKillScan("run_x", 1700000000000, {
    execFileFn: (cmd, args, opts, cb) => { killCommand = args[args.indexOf("-Command") + 1]; cb(new Error("stop")); },
  });
  assertPrefixedOnce(killCommand, "defaultKillScan");

  let wmiArgs;
  const wmiChild = new EventEmitter();
  wmiChild.stdout = new EventEmitter();
  wmiChild.stderr = new EventEmitter();
  wmiChild.kill = () => {};
  await defaultWmiSpawnBroker({
    commandLine: "node wao.js",
    cwd: process.cwd(),
    timeoutMs: 5000,
    psSpawnFn: (cmd, args) => {
      wmiArgs = args;
      setImmediate(() => wmiChild.emit("close", 0));
      return wmiChild;
    },
  });
  const encoded = wmiArgs[wmiArgs.indexOf("-EncodedCommand") + 1];
  assertPrefixedOnce(Buffer.from(encoded, "base64").toString("utf16le"), "defaultWmiSpawnBroker");

  // 组件演练的同步扫描与盘点脚本的 exe 版本读取。
  let drillCommand;
  assert.deepEqual(scanRunnersSync("run_x", 1700000000000, 5000, {
    platform: "win32",
    spawnFn: (cmd, args) => { drillCommand = args[args.indexOf("-Command") + 1]; return { status: 0, stdout: "wao-scan-ok:0:0" }; },
  }), { alive: false });
  assertPrefixedOnce(drillCommand, "componentDrills.scanRunnersSync");

  const dir = mkdtempSync(join(tmpdir(), "wao-ps-prefix-"));
  try {
    const exe = join(dir, "app.exe");
    writeFileSync(exe, "");
    let invCommand;
    readExeProductVersion(exe, {
      spawnFn: (cmd, args) => { invCommand = args[args.indexOf("-Command") + 1]; return { status: 0, stdout: "1.2.3\n" }; },
    });
    assertPrefixedOnce(invCommand, "harness-inventory.readExeProductVersion");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 执行器封装为模块私有的四个文件：核对每个 -Command/-EncodedCommand argv 元素到 ] 之间带 PS_SYSTEM_MODULES。
  const repoRoot = resolve(import.meta.dirname, "../..");
  const privateWrapperFiles = [
    "src/application/dashboardAcl.js",
    "src/application/dashboardWinFacts.js",
    "src/backends/processActivity.js",
    "src/backends/processJob.js",
  ];
  for (const rel of privateWrapperFiles) {
    const src = readFileSync(join(repoRoot, rel), "utf8");
    const flags = [...src.matchAll(/"-(?:Encoded)?Command"/g)].map((m) => m.index);
    assert.ok(flags.length >= 1, `${rel} 应至少有一处 PowerShell -Command/-EncodedCommand 调用`);
    for (const at of flags) {
      const argSlice = src.slice(at, src.indexOf("]", at));
      assert.ok(argSlice.includes("PS_SYSTEM_MODULES"), `${rel}: ${argSlice} 缺 PS_SYSTEM_MODULES`);
    }
  }
});

test("macOS 启动时间: etime 反推，LC_ALL=C；ps 失败 → null", async () => {
  let seen;
  const execFileFn = (cmd, args, options, callback) => { seen = [cmd, args, options.env.LC_ALL]; callback(null, "01:00\n"); };
  const before = Date.now();
  const started = await readProcessStartTimeMs(42, { platform: "darwin", execFileFn });
  assert.ok(started >= before - 60_000 && started <= Date.now() - 60_000);
  assert.deepEqual(seen, ["ps", ["-o", "etime=", "-p", "42"], "C"]);
  const broken = (cmd, args, options, callback) => callback(new Error("exit 1"));
  assert.equal(await readProcessStartTimeMs(42, { platform: "darwin", execFileFn: broken }), null);
});

test("进程身份值: Linux 给启动节拍，系统对时让 btime 跳了也不变；换成时刻时才用 btime", async () => {
  const procAt = (btime) => fakeProc({
    "/proc/stat": `btime ${btime}\n`,
    "/proc/100/stat": statLine(100, "node", "S", 1, 0, 500),
  });
  for (const btime of [1_700_000_000, 1_700_000_003]) {
    const io = procAt(btime);
    assert.equal(await readProcessStartMarker(100, { platform: "linux", io }), 500);
    assert.equal(startMarkerToMs(500, { platform: "linux", io }), (btime + 5) * 1000);
  }
  assert.equal(await readProcessStartMarker(555, { platform: "linux", io: PROC }), null);
  assert.equal(await readProcessStartMarker(100, { platform: "aix", io: PROC }), null);
  assert.ok(Number.isNaN(startMarkerToMs(500, { platform: "linux", io: fakeProc({}) })), "读不到 btime 不编时间");
  assert.equal(startMarkerToMs(1_700_000_000_000, { platform: "darwin" }), 1_700_000_000_000);
});

test("进程身份值: macOS 用 ps lstart（固定 C 与 UTC），读不到 → null", async () => {
  let seen;
  const printing = (stdout) => (cmd, args, options, callback) => {
    seen = [cmd, args, options.env.LC_ALL, options.env.TZ];
    callback(null, stdout);
  };
  assert.equal(
    await readProcessStartMarker(42, { platform: "darwin", execFileFn: printing("Thu Dec  3 04:05:06 2026    \n") }),
    Date.UTC(2026, 11, 3, 4, 5, 6),
  );
  assert.deepEqual(seen, ["ps", ["-o", "lstart=", "-p", "42"], "C", "UTC"]);
  for (const execFileFn of [printing(""), printing("garbage\n"), (cmd, args, options, callback) => callback(new Error("exit 1"))]) {
    assert.equal(await readProcessStartMarker(42, { platform: "darwin", execFileFn }), null);
  }
});

test("端口归属: Linux 查 /proc/net/tcp 与各进程的 fd（绑定口径：0100007F=127.0.0.1、00000000=0.0.0.0）；有人监听但认不出持有者是 null，不是 []", async () => {
  const row = (local, state, inode) => `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1`;
  const tcp = [
    "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
    row("0100007F:1F90", "0A", 111), // 8080
    row("0100007F:1F91", "0A", 222), // 8081：持有者的 fd 读不了
    row("00000000:1F92", "0A", 333), // 8082：通配监听（0.0.0.0）
    row("0100007F:1F93", "01", 444), // 8083：已连接，不是监听
  ].join("\n");
  // pid → fd 表；null = 别的账户的进程，fd 目录读不了。
  const fds = { 100: { 0: "/dev/null", 3: "socket:[111]" }, 200: null, 300: { 4: "socket:[333]", 5: "socket:[444]" } };
  const io = {
    readFile: (path) => { if (path === "/proc/net/tcp") return tcp; throw fail("ENOENT"); },
    readdir: (path) => {
      if (path === "/proc") return ["net", ...Object.keys(fds)];
      const entries = fds[path.split("/")[2]];
      if (entries === null) throw fail("EACCES");
      return Object.keys(entries);
    },
    readlink: (path) => { const [, , pid, , fd] = path.split("/"); return fds[pid][fd]; },
  };
  const owners = (port, over = {}) => readListenerPids(port, { platform: "linux", io, ...over });
  assert.deepEqual(await owners(8080), [100], "缺省口径 127.0.0.1");
  assert.deepEqual(await owners(8080, { bindHost: "127.0.0.1" }), [100]);
  assert.deepEqual(await owners(8082, { bindHost: "0.0.0.0" }), [300], "通配监听按 0.0.0.0 口径查到");
  assert.deepEqual(await owners(8082, { bindHost: "127.0.0.1" }), [], "通配监听不在回环口径里（真没有）");
  assert.deepEqual(await owners(8080, { bindHost: "0.0.0.0" }), [], "回环监听不在通配口径里（真没有）");
  assert.equal(await owners(8081), null);
  for (const port of [8083, 9999]) assert.deepEqual(await owners(port), [], `${port}`);
  assert.equal(await owners(8080, { io: fakeProc({}) }), null, "/proc/net/tcp 读不到");
  assert.equal(await readListenerPids(8080, { platform: "aix", io }), null);
  assert.equal(await owners(8080, { bindHost: "192.168.1.1" }), null, "非法绑定口径一律 null（fail-closed）");
});

test("端口归属: macOS 调 lsof（-Fpn：p<pid> 起段、n<addr>:<port> 本地地址）；只有查无结果是 []", async () => {
  let seen;
  const answering = (error, stdout = "", stderr = "") => (cmd, args, options, callback) => {
    seen = [cmd, args];
    callback(error, stdout, stderr);
  };
  const owners = (execFileFn, over = {}) => readListenerPids(8080, { platform: "darwin", execFileFn, ...over });
  const sections = "p41\nn*:8080\np42\nn127.0.0.1:8080\np43\nn0.0.0.0:8080\n";
  assert.deepEqual(await owners(answering(null, sections)), [42], "缺省口径 127.0.0.1 只收回环行");
  assert.deepEqual(seen, ["/usr/sbin/lsof", ["-nP", "-i4TCP:8080", "-sTCP:LISTEN", "-Fpn"]], "-i4TCP 严格限定 IPv4 TCP（纯 IPv6 通配不混入）");
  assert.deepEqual(await owners(answering(null, sections), { bindHost: "0.0.0.0" }), [41, 43], "通配口径收 *: 与 0.0.0.0: 行");
  assert.deepEqual(await owners(answering(null, "p41\nn*:8080\n")), [], "正常退出、解析到了有效的 p/n 行、但没命中回环口径 → []（确定没人，不是查不出）");
  const exit = (code) => Object.assign(new Error("lsof"), { code });
  assert.deepEqual(await owners(answering(exit(1))), []);
  for (const failed of [answering(exit(1), "", "lsof: no pwd entry"), answering(exit(2)), answering(exit("ENOENT")), answering(null, "")]) {
    assert.equal(await owners(failed), null);
  }
  assert.equal(await owners(() => { throw new Error("spawn failed"); }), null);
  assert.equal(await owners(answering(null, sections), { bindHost: "192.168.1.1" }), null, "非法绑定口径一律 null");
  assert.equal(await readListenerPids(0, { platform: "darwin", execFileFn: answering(null, "p1\nn*:8080\n") }), null, "端口 0 非法：平台层入口直接校验");
  assert.equal(await readListenerPids(70000, { platform: "linux", io: {} }), null, "端口超界：平台层入口直接校验");
});

test("Linux 进程表: 读不到的进程跳过、僵尸不算、I/O 读不到记 0", async () => {
  const rows = await readProcessTable({ platform: "linux", io: PROC });
  assert.deepEqual([...rows], [
    [100, { ppid: 1, cpu100ns: 25_000_000, ioBytes: 1024 }],
    [101, { ppid: 100, cpu100ns: 100_000, ioBytes: 0 }],
    [103, { ppid: 100, cpu100ns: 0, ioBytes: 0 }],
  ]);
  assert.equal(await readProcessTable({ platform: "win32" }), null);
  assert.equal(await countChildProcesses(100, { platform: "linux", io: PROC }), 2);
  const descendants = await snapshotDescendants(100, { platform: "linux", io: PROC });
  assert.deepEqual([...descendants.keys()], [101, 103]);
});

test("Linux 进程清单: 名字认可执行文件；刚退出的跳过；读不到命令行为 null", async () => {
  assert.deepEqual(await listProcessCommandLines({ platform: "linux", io: PROC }), [
    { pid: 100, ppid: 1, name: "node", commandLine: "node /w/wao.js --run-id run_a", startedAtMs: 1_700_000_005_000 },
    { pid: 101, ppid: 100, name: null, commandLine: null, startedAtMs: 1_700_000_006_000 },
  ]);
  assert.equal(listProcessCommandLines({ platform: "win32" }), null);
  await assert.rejects(() => listProcessCommandLines({ platform: "linux", io: fakeProc({}) }));
});

test("Linux 进程清单: 命令行被拒且可执行文件读不到时名字为 null；内核线程仍用 stat 名", async () => {
  const io = fakeProc({
    "/proc/stat": "btime 1700000000\n",
    "/proc/7/stat": statLine(7, "kworker/0:1", "S", 2),
    "/proc/7/cmdline": "",
    "/proc/8/stat": statLine(8, "MainThread", "S", 1),
    "/proc/9/stat": statLine(9, "MainThread", "S", 1),
  }, {
    links: { "/proc/9/exe": "/usr/bin/node" },
    errors: { "/proc/8/cmdline": "EACCES", "/proc/9/cmdline": "EACCES" },
  });
  const rows = await listProcessCommandLines({ platform: "linux", io });
  assert.deepEqual(
    rows.map((row) => [row.pid, row.name, row.commandLine]),
    [[7, "kworker/0:1", null], [8, null, null], [9, "node", null]],
  );
});

test("countChildProcesses: Linux 不读 io；macOS 把超时传给 ps", async () => {
  const reads = [];
  const io = { ...PROC, readFile: (path) => { reads.push(path); return PROC.readFile(path); } };
  assert.equal(await countChildProcesses(100, { platform: "linux", io }), 2);
  assert.deepEqual(reads.filter((path) => path.endsWith("/io")), []);

  let timeout;
  const execFileFn = (cmd, args, options, callback) => { timeout = options.timeout; callback(null, "101 100 0:00.00\n"); };
  assert.equal(await countChildProcesses(100, { platform: "darwin", execFileFn, timeoutMs: 1234 }), 1);
  assert.equal(timeout, 1234);
});

test("readProcessName: Linux 读 comm，macOS 用 ps；查不到 → null", async () => {
  assert.equal(await readProcessName(100, { platform: "linux", io: PROC }), "kimi");
  assert.equal(await readProcessName(555, { platform: "linux", io: PROC }), null);
  const execFileFn = (cmd, args, options, callback) => callback(null, "kimi\n");
  assert.equal(await readProcessName(100, { platform: "darwin", execFileFn }), "kimi");
});

test("readProcessName: Linux 的 comm 是 Node 主线程占位名时改认可执行文件；读不到 exe 就照报", async () => {
  const io = fakeProc(
    { "/proc/200/comm": "MainThread\n", "/proc/201/comm": "MainThread\n" },
    { links: { "/proc/200/exe": "/home/u/.kimi-code/bin/Kimi (deleted)" } },
  );
  assert.equal(await readProcessName(200, { platform: "linux", io }), "kimi");
  assert.equal(await readProcessName(201, { platform: "linux", io }), "mainthread");
});

test("结束进程树的取表: Linux 读 /proc（不起 ps），进程组号照样认得出", () => {
  const noPs = () => assert.fail("Linux 不该起 ps");
  // 50 是本进程；100 是组长；102 的父进程已退出、被系统收养，只剩组号认得出。
  const io = fakeProc({
    "/proc/50/stat": statLine(50, "node", "S", 1),
    "/proc/100/stat": statLine(100, "sh", "S", 50),
    "/proc/101/stat": statLine(101, "a) (b", "S", 100, 0, 0, 100),
    "/proc/102/stat": statLine(102, "node", "S", 1, 0, 0, 100),
    "/proc/103/stat": statLine(103, "node", "Z", 100, 0, 0, 100),
  });
  assert.equal(
    readProcessGroupTable({ platform: "linux", io, spawnSyncFn: noPs }),
    "50 1 50\n100 50 100\n101 100 100\n102 1 100\n",
  );

  const signals = [];
  const kill = (pid) => signals.push(pid);
  const options = { platform: "linux", io, spawnSyncFn: noPs, selfPid: 50, kill };
  assert.deepEqual(killProcessTree(100, options), { called: true, exitCode: 0 });
  assert.deepEqual(signals, [101, 102, 100]);

  signals.length = 0;
  startKillProcessTree(101, options);
  assert.deepEqual(signals, [], "101 的父进程不是本进程");
  startKillProcessTree(100, options);
  assert.deepEqual(signals, [101, 102, 100]);

  // 读不到、或一行也没有（本进程自己总该在表里）→ null。
  for (const unreadable of [{ ...io, readdir: () => { throw fail("EACCES"); } }, fakeProc({})]) {
    assert.equal(readProcessGroupTable({ platform: "linux", io: unreadable }), null);
  }
});

test("结束进程树的取表: macOS 走 ps；ps 起不来、退出非零或没有输出 → null", () => {
  let seen;
  const ps = (cmd, args) => { seen = [cmd, args]; return { status: 0, stdout: "    1     0     1\n  200     1   200\n" }; };
  assert.equal(readProcessGroupTable({ platform: "darwin", spawnSyncFn: ps }), "    1     0     1\n  200     1   200\n");
  assert.deepEqual(seen, ["ps", ["-axo", "pid=,ppid=,pgid="]]);
  for (const broken of [
    () => ({ status: 1, stdout: "1 0 1" }),
    () => ({ status: null }),
    () => ({ status: 0, stdout: "" }),
    () => { throw new Error("ENOENT"); },
  ]) {
    assert.equal(readProcessGroupTable({ platform: "darwin", spawnSyncFn: broken }), null);
  }
});

// ---- 真进程（本机系统的那条路，不按平台跳过）----
test("真进程: defaultRunnerScan 认得出带 --run-id 的 node，它结束后认不出", async () => {
  const runId = `run_${randomBytes(12).toString("hex")}`;
  const notBeforeMs = Date.now(); // 读不到命令行的进程只算此后创建的
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)", "--", "--run-id", runId], {
    stdio: "ignore", windowsHide: true,
  });
  const exited = once(child, "exit");
  // 本机别的 node 正在退出时命令行读不到，扫描如实答"查不清"（failed）：等它过去再查。
  const scan = async () => {
    let result = await defaultRunnerScan(runId, undefined, notBeforeMs);
    for (let i = 0; i < 15 && result.failed; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      result = await defaultRunnerScan(runId, undefined, notBeforeMs);
    }
    return result;
  };
  try {
    await once(child, "spawn");
    assert.deepEqual(await scan(), { alive: true });
    child.kill("SIGKILL");
    await exited;
    assert.deepEqual(await scan(), { alive: false });
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

const isAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== "ESRCH"; }
};
async function waitUntilGone(pid) {
  for (let i = 0; i < 100 && isAlive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  return !isAlive(pid);
}

test("真进程: 查得到孙进程与启动时间；killProcessTree 之后两个 pid 都不在", async () => {
  const sleeper = "setTimeout(() => {}, 120000)";
  const script = "const { spawn } = require('node:child_process');"
    + `const c = spawn(process.execPath, ['-e', ${JSON.stringify(sleeper)}], { stdio: 'ignore', windowsHide: true });`
    + `process.stdout.write(c.pid + '\\n'); ${sleeper};`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  const exited = once(child, "exit");
  let grandchild;
  try {
    child.stdout.setEncoding("utf8");
    const [line] = await once(child.stdout, "data");
    grandchild = Number(line.trim());
    assert.ok(Number.isInteger(grandchild) && grandchild > 0);

    const startedAt = await readProcessStartTimeMs(child.pid);
    assert.ok(Math.abs(Date.now() - startedAt) < 30_000, `startedAt=${startedAt} now=${Date.now()}`);
    assert.ok((await snapshotDescendants(child.pid)).has(grandchild));
    assert.ok(await countChildProcesses(child.pid) >= 1);

    assert.deepEqual(killProcessTree(child.pid), { called: true, exitCode: 0 });
    await exited;
    assert.ok(await waitUntilGone(child.pid), "child still alive");
    assert.ok(await waitUntilGone(grandchild), "grandchild still alive");
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (grandchild && isAlive(grandchild)) process.kill(grandchild, "SIGKILL");
  }
});
