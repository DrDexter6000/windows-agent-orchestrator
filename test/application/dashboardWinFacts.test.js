// test/application/dashboardWinFacts.test.js
//
// 第 145b 批：复用检查的三个进程与端口事实（本机的真查询、真进程、真端口）。
//   - readProcessCreatedAt：同一活进程两次读取严格相等（复用检查按严格相等比对）；
//   - listenerPidsOfPort：真实监听里的端口归属；空端口给空集；失败给 null；
//   - probeProcessIdentity：same / gone（pid 不在或创建时间对不上）/ unknown（读不出）。
// 只验 PowerShell 写法的用例注入 platform；要真 PowerShell 的在别处跳过。

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { execFile } from "node:child_process";

import {
  readProcessCreatedAt,
  listenerPidsOfPort,
  probeProcessIdentity,
  buildPortProbeScript,
  parsePortProbeOutput,
} from "../../src/application/dashboardWinFacts.js";
import { startMarkerToMs } from "../../src/platform/processInfo.js";

test("readProcessCreatedAt: two reads of THIS live process are strictly equal and plausible", async () => {
  const a = await readProcessCreatedAt(process.pid);
  const b = await readProcessCreatedAt(process.pid);
  assert.notEqual(a, null, "the read succeeds for a live process");
  assert.equal(a, b, "stable across reads (the reuse check compares with ===)");
  const age = Date.now() - startMarkerToMs(a); // Linux 上读到的是启动节拍
  assert.ok(age >= 0 && age < 15 * 60_000, `plausible creation time (${age} ms ago)`);
});

test("readProcessCreatedAt: a dead pid reads as null", async () => {
  // 找一个几乎必然不存在的 pid：大数。Get-CimInstance 查无 → null。
  assert.equal(await readProcessCreatedAt(999999998), null);
});

test("listenerPidsOfPort: a port this test listens on is owned by this pid; a free port is empty", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const owners = await listenerPidsOfPort(port);
    assert.notEqual(owners, null, "the probe itself succeeded");
    assert.ok(owners.includes(process.pid), `this process owns ${port} (got ${owners})`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  // 关闭后稍等内核收回，再查一个几乎必然没人监听的端口。
  const free = await listenerPidsOfPort(1); // 端口 1 通常无监听（tcpmux 不是监听服务）
  assert.notEqual(free, null, "probe succeeded");
  assert.equal(free.length, 0, "no listener on port 1");
});

test("listenerPidsOfPort (145b-fix): a failed PROBE is null; only a truly empty listen table is []", async () => {
  // 两种输出：查询报错（脚本的 catch 走 else 分支）→ null；ObjectNotFound（查无结果）
  // → 空哨兵 → []。第三种：子进程本身失败 → null。
  const probe = (execFileFn) => listenerPidsOfPort(8080, { platform: "win32", execFileFn });
  const errorProbe = async (cmd, args, opts, done) => done(null, "wao-port-error:" + String.fromCharCode(10));
  assert.equal(await probe(errorProbe), null, "a probe error is unknown, never 'nobody listening'");
  const emptyProbe = async (cmd, args, opts, done) => done(null, "wao-port:" + String.fromCharCode(10));
  assert.deepEqual(await probe(emptyProbe), [], "ObjectNotFound is a real empty table");
  const realProbe = async (cmd, args, opts, done) => done(null, "wao-port:123 456" + String.fromCharCode(10));
  assert.deepEqual(await probe(realProbe), [123, 456]);
  const failedProbe = async (cmd, args, opts, done) => done(new Error("powershell exited 1"), "");
  assert.equal(await probe(failedProbe), null, "a failed subprocess is unknown too");
});

test("off Windows the same rule holds: only a real 'nothing found' is an empty table, any other failure is unknown", async () => {
  const lsof = (error, stdout = "", stderr = "", bindHost = undefined) => listenerPidsOfPort(8080, {
    platform: "darwin",
    ...(bindHost !== undefined ? { bindHost } : {}),
    execFileFn: (cmd, args, opts, done) => done(error, stdout, stderr),
  });
  const exit1 = Object.assign(new Error("exit 1"), { code: 1 });
  assert.deepEqual(await lsof(exit1), [], "lsof found nothing");
  assert.equal(await lsof(exit1, "", "lsof: WARNING"), null, "a complaint is not 'nobody listens'");
  assert.equal(await lsof(Object.assign(new Error("no lsof"), { code: "ENOENT" })), null);
  // -Fpn 字段输出：p<pid> 起段，n<addr>:<port> 是本地地址。回环口径（缺省 127.0.0.1）
  // 只收 127.0.0.1 行；通配行（* / 0.0.0.0）只在 0.0.0.0 口径收；IPv6 与别的端口不收。
  const sections = "p123\nn*:8080\np456\nn127.0.0.1:8080\np789\nn0.0.0.0:8080\np999\nn[::1]:8080\np310\nn*:8081\n";
  assert.deepEqual(await lsof(null, sections), [456], "127.0.0.1 (the default) matches only the loopback line");
  assert.deepEqual(await lsof(null, sections, "", "127.0.0.1"), [456], "an explicit 127.0.0.1 is the same");
  assert.deepEqual(await lsof(null, sections, "", "0.0.0.0"), [123, 789], "the wildcard binding matches *: and 0.0.0.0: lines");
  assert.deepEqual(await lsof(null, "p123\nn*:8080\n"), [], "a wildcard-only table has no loopback owner → definitely nobody ([]), not unknown");
  assert.deepEqual(await lsof(null, "p123\nn*:8080\n", "", "0.0.0.0"), [123], "…but it IS the wildcard owner");
  assert.deepEqual(await lsof(null, "p123\nn127.0.0.1:9999\n"), [], "a different port never matches (parsed sections, zero hits)");
  assert.equal(await lsof(null, ""), null, "completely empty output is 'cannot tell' (null)");
  assert.equal(await listenerPidsOfPort(8080, { platform: "darwin", bindHost: "10.0.0.1", execFileFn: (c, a, o, done) => done(null, "p1\nn*:8080\n") }), null,
    "an invalid bindHost is null without any match logic");
});

const NEEDS_POWERSHELL = process.platform === "win32" ? false : "needs a real Windows PowerShell";

test("listener probe wrapper (real PowerShell): ONLY a real 'no such listener' is an empty table — a missing command, a module that will not load or any other error is unknown", { skip: NEEDS_POWERSHELL }, async () => {
  // 直接跑生产的外壳。PowerShell 把"命令找不到""模块加载失败"和"查无结果"都归在
  // ObjectNotFound 类别里；只有 FullyQualifiedErrorId 以 CmdletizationQuery_NotFound 开头的
  // 才是真的"没有这个监听"。撤销第 6 条（按类别判）时，下面第二、三条会读成 []，本用例变红。
  const run = (body) => new Promise((resolve) => {
    const env = { ...process.env };
    delete env.PSModulePath; // 与生产子进程同一环境纪律
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", buildPortProbeScript(body)],
      { windowsHide: true, timeout: 20_000, env },
      (err, stdout) => resolve(err ? null : String(stdout ?? "")),
    );
  });
  const noSuchListener = await run("$c=@(Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort 1 | Select-Object -ExpandProperty OwningProcess); 'wao-port:' + ((@($c | ForEach-Object { [uint32]$_ })) -join ' ')");
  assert.deepEqual(parsePortProbeOutput(noSuchListener), [], "Get-NetTCPConnection finding nothing is a truly empty table");
  const missingCommand = await run("Get-WaoNoSuchCommand -Port 1 | Out-Null; 'wao-port:'");
  assert.equal(parsePortProbeOutput(missingCommand), null, "a command that does not exist is unknown, never 'nobody listens'");
  assert.match(String(missingCommand), /wao-port-error:/, "and it takes the error branch");
  const otherNotFound = await run(`Get-Item -LiteralPath 'C:\\wao-no-such-path-${process.pid}' | Out-Null; 'wao-port:'`);
  assert.equal(parsePortProbeOutput(otherNotFound), null, "another ObjectNotFound (a path) is not a listener table either");
  const otherError = await run("[int]::Parse('nope') | Out-Null; 'wao-port:'");
  assert.equal(parsePortProbeOutput(otherError), null, "any other PowerShell error is unknown");
});
// 父进程环境里有真实的 PS7 模块目录就用它，没有才退回假路径；两种都跑，名字里注明（不写路径值）。
const REAL_PS7_MODULE_DIR = (process.env.PSModulePath ?? "").split(";").find((p) => /PowerShell[\\/]7/i.test(p));
const PS7_MODE = REAL_PS7_MODULE_DIR !== undefined
  ? "PSModulePath: the REAL PS7 module dir of the parent environment"
  : "PSModulePath: a FAKE PS7-style path (this environment has no PowerShell\\7 module dir)";

test(`every powershell child drops PSModulePath from its inherited environment (pwsh-7 parent must not break Get-Acl/CIM) (${PS7_MODE})`, async () => {
  const seen = [];
  const execFileFn = (cmd, args, opts, done) => {
    seen.push(opts?.env ?? null);
    done(null, "wao-port:" + String.fromCharCode(10));
  };
  const prev = process.env.PSModulePath;
  process.env.PSModulePath = `${REAL_PS7_MODULE_DIR ?? "C:\\fake\\pwsh7\\modules"};${prev ?? ""}`;
  try {
    await listenerPidsOfPort(8081, { platform: "win32", execFileFn });
  } finally {
    if (prev === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = prev;
  }
  assert.ok(seen.length >= 1);
  for (const env of seen) {
    assert.ok(env !== null, "the child env is constructed explicitly");
    assert.equal("PSModulePath" in env, false, "PSModulePath is dropped so Windows PowerShell uses its own defaults");
  }
});

test("listenerPidsOfPort: an invalid port reads as null without spawning", async () => {
  let spawns = 0;
  const execFileFn = (...args) => { spawns += 1; return execFile(...args); };
  assert.equal(await listenerPidsOfPort(70000, { execFileFn }), null);
  assert.equal(spawns, 0, "validation happens before any subprocess");
});

test("probeProcessIdentity: same / gone / unknown closed set", async () => {
  const createdAt = await readProcessCreatedAt(process.pid);
  assert.notEqual(createdAt, null);
  assert.equal(await probeProcessIdentity(process.pid, createdAt), "same", "exact match -> same");
  assert.equal(await probeProcessIdentity(process.pid, createdAt - 60_000), "gone", "a different creation time is a reused pid -> gone");
  assert.equal(await probeProcessIdentity(999999998, createdAt), "gone", "a dead pid is gone");
  assert.equal(await probeProcessIdentity(process.pid, Number.NaN), "unknown", "an unreadable anchor is unknown, never a guess");
  assert.equal(await probeProcessIdentity(-1, createdAt), "unknown", "a malformed pid is unknown");
  // 注入缝：活着但读不出创建时间 -> unknown。
  assert.equal(
    await probeProcessIdentity(process.pid, createdAt, { readCreatedAtFn: async () => null }),
    "unknown",
    "alive but creation time unreadable -> unknown (refuse to reuse, refuse to conclude)",
  );
  // 注入缝：读创建时间时进程刚好退出 -> gone。
  const aliveThenDead = [true, false];
  assert.equal(
    await probeProcessIdentity(process.pid, createdAt, { isAliveFn: () => aliveThenDead.shift(), readCreatedAtFn: async () => null }),
    "gone",
  );
  // 注入缝：probe 抛错 -> unknown。
  assert.equal(
    await probeProcessIdentity(process.pid, createdAt, { isAliveFn: () => { throw new Error("probe failed"); } }),
    "unknown",
  );
});
