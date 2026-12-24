// test/isolation-infra/waoNodeShim.test.js
//
// scripts/wao-node.cjs shim 探测链契约测试（R5-A 交付物 3）。
//
// 探测顺序（唯一权威 = shim 自身）：
//   腿 1  env WAO_NODE（文件存在且版本被守卫放行才用；存在但被拒 ⇒ exit 127）
//   腿 2  %LOCALAPPDATA%\Programs\nodejs-v22\node.exe（约定路径；v22 优先）
//   腿 3  %LOCALAPPDATA%\Programs\nodejs-v24\node.exe（v22 缺位/不可用时用）
//   腿 4  PATH 上的 node
//   每个候选都过 src/nodeVersionGuard.js（v23/v25/v24<24.23.0 拒）；约定目录的被拒/
//   探测失败 ⇒ 跳过试下一个（v22 坏了继续试 v24）。
//   兜底  exit 127 + 中文指引（不静默回退；如实列出查过的位置）
//
// 覆盖（真实 spawn + temp 环境，不用 mock）：
//   (a) WAO_NODE 命中优先于约定路径，且前两腿不加任何输出（stdout/stderr 纯净）
//   (b) 四腿全不命中 → exit 127 + 指引在 stderr（stdout 纯净）
//   (c) PATH 上是 v24.1.0（低于 24.23.0）→ 拒绝（exit 127 + guard reason；用 csc.exe
//       编译一个打印版本串的假 node.exe——.NET Framework csc 是 Windows 组件，零外部依赖）
//   (d) PATH 上是当前放行版本 → 成功转发 argv + stderr 打 using-from-PATH 行
//   (e) PATH 上是伪造的 v24.23.0 → 放行（下界本身可用）
//   (f) 腿 2/3 顺序：v22 与 v24 都在时用 v22；只有 v24 时用 v24
//   (g) 约定目录候选也过守卫：v22 目录里是不受支持的 v24.13.1 → 跳过、改用 v24 目录；
//       只剩它时 127 且指引写明"已跳过：版本不受支持"
//   (h) WAO_NODE 指向存在但版本不受支持的 node → 127 + 路径/版本/守卫原因（不静默回退）
//
// 环境构造要点：spawn 时用最小 env 整体替换（不带真实 PATH/LOCALAPPDATA/WAO_NODE，
// 本机默认 node 是不是放行版本不可依赖，不隔离会误触腿 4 分支）。node 可执行文件用
// 硬链接（同卷零拷贝），跨卷回退 copyFileSync；清理复用 test/_rmrfHelper.mjs。

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, linkSync, copyFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, delimiter } from "node:path";
import { fileURLToPath } from "node:url";

import { checkNodeVersion } from "../../src/nodeVersionGuard.js";
import { rmrfRetry } from "../_rmrfHelper.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..", "..");
const SHIM = join(REPO_ROOT, "scripts", "wao-node.cjs");
const SYSTEM_ROOT = process.env.SystemRoot || "C:\\Windows";
const SYSTEM32 = join(SYSTEM_ROOT, "System32");

// 在 dir 里放置一个当前测试运行 node 的可执行副本（硬链接优先，跨卷回退拷贝）。
function placeNodeExe(dir, name = "node.exe") {
  const dest = join(dir, name);
  try {
    linkSync(process.execPath, dest);
  } catch {
    copyFileSync(process.execPath, dest);
  }
  return dest;
}

// 最小 env：足够 Windows 子进程跑起来，但绝不含真实 PATH / LOCALAPPDATA / WAO_NODE /
// APPDATA。调用方按场景覆盖 PATH / LOCALAPPDATA / WAO_NODE。
function minimalEnv(overrides = {}) {
  return {
    SystemRoot: SYSTEM_ROOT,
    SystemDrive: process.env.SystemDrive || "C:",
    windir: SYSTEM_ROOT,
    ComSpec: process.env.ComSpec || join(SYSTEM32, "cmd.exe"),
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS,
    PATH: SYSTEM32, // System32 没有 node.exe——默认"PATH 上无 node"
    ...overrides,
  };
}

// 用 shim 跑一个子进程（shim 自身由当前测试运行 node 启动——canonical 套件
// 经 wao-node.cjs 执行，故 process.execPath 即放行版本之一）。
function runShim(env, args) {
  return spawnSync(process.execPath, [SHIM, ...args], {
    env,
    encoding: "utf8",
    timeout: 90_000,
    windowsHide: true,
  });
}

// 腿 4 在 PATH 上找的文件名（约定目录里固定叫 node.exe）。
const PATH_NODE = process.platform === "win32" ? "node.exe" : "node";

// 编译一个"假 node.exe"：无论参数如何，stdout 打印指定版本串后退出 0。
// 用于腿 4 的版本判定分支（真机不提供每个边界的真 node 二进制，也不该依赖机器状态）。
// 非 Windows 用 shell 脚本充当。
function compileFakeNode(dir, versionString, name = "node.exe") {
  if (process.platform !== "win32") {
    const script = join(dir, name);
    writeFileSync(script, `#!/bin/sh\necho ${versionString}\n`, { mode: 0o755 });
    return script;
  }
  const candidates = [
    join(SYSTEM_ROOT, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(SYSTEM_ROOT, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const csc = candidates.find((c) => existsSync(c));
  assert.ok(csc, `测试环境缺少 .NET Framework csc.exe（Windows 组件）：${candidates[0]}`);
  const srcPath = join(dir, "fake-node.cs");
  writeFileSync(
    srcPath,
    "using System;class F{static int Main(){Console.WriteLine(\"" +
      versionString +
      "\");return 0;}}\n",
    "utf8"
  );
  const out = join(dir, name);
  const r = spawnSync(csc, ["/nologo", `/out:${out}`, srcPath], {
    encoding: "utf8",
    timeout: 90_000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, `csc 编译假 node 失败：${r.stderr || r.stdout}`);
  return out;
}

const lower = (s) => String(s || "").toLowerCase();
// 路径 → 字面正则（Windows 路径含反斜杠/括号，需转义；大小写不敏感匹配）。
const pathRe = (p) => new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

// ===== (a) 腿 1 优先于约定路径，且前两腿零额外输出 =====
test("(a) WAO_NODE 命中优先于约定路径；腿 1/2 命中时 stdout/stderr 均无 shim 自身输出", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-leg1-"));
  try {
    const legADir = join(tmp, "leg-a");
    mkdirSync(legADir);
    const exeA = placeNodeExe(legADir);
    // 约定路径也放一份（腿 2 同样命中）——若腿序错误会跑到这一份。
    const laRoot = join(tmp, "localappdata");
    mkdirSync(join(laRoot, "Programs", "nodejs-v22"), { recursive: true });
    const exeB = placeNodeExe(join(laRoot, "Programs", "nodejs-v22"));

    const r = runShim(
      minimalEnv({ WAO_NODE: exeA, LOCALAPPDATA: laRoot }),
      ["-e", "console.log(process.execPath)"]
    );
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    assert.equal(
      lower(r.stdout.trim()),
      lower(exeA),
      "赢的应是 WAO_NODE 指向的那份 node，而不是约定路径的 exeB"
    );
    assert.notEqual(lower(r.stdout.trim()), lower(exeB), "约定路径那份不应被执行");
    assert.equal(r.stderr, "", "腿 1/2 命中不打印任何 shim 输出（using-from-PATH 行只属腿 4）");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (b) 四腿全不命中 → exit 127 + 中文指引（stderr）=====
test("(b) WAO_NODE 未设、两个约定路径都不存在、PATH 无 node → exit 127，指引在 stderr，stdout 纯净", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-miss-"));
  try {
    const laRoot = join(tmp, "localappdata"); // 存在但没有 Programs\nodejs-v22 / nodejs-v24
    mkdirSync(laRoot);
    const r = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot }),
      ["-e", "console.log('should-not-run')"]
    );
    assert.equal(r.status, 127, `应 exit 127，实际 ${r.status}；stderr: ${r.stderr}`);
    assert.equal(r.stdout, "", "不静默回退：目标脚本绝不能被执行");
    assert.match(r.stderr, /WAO 需要 Node 22 或 Node 24/, "指引文案（中文）应在 stderr");
    assert.match(r.stderr, /WAO_NODE/, "指引应列出腿 1（env WAO_NODE）");
    assert.match(r.stderr, /nodejs-v22/, "指引应列出腿 2（v22 约定路径）");
    assert.match(r.stderr, /nodejs-v24/, "指引应列出腿 3（v24 约定路径）");
    assert.match(r.stderr, /或把受支持的 Node 装到 PATH/, "指引应包含腿 4 的补救（装到 PATH）");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (b1) 没有 LOCALAPPDATA（Linux、macOS）→ 不查、也不建议约定目录 =====
test("(b1) 没有 LOCALAPPDATA、PATH 无 node → exit 127，不查当前目录下的相对路径，也不建议约定目录", () => {
  for (const env of [{}, { WAO_NODE: join(REPO_ROOT, "no-such-node") }, { WAO_NODE: SHIM }]) {
    const r = runShim(minimalEnv(env), ["x.js"]);
    assert.equal(r.status, 127);
    assert.doesNotMatch(r.stderr, /nodejs-v2|Programs|约定目录/);
    assert.match(r.stderr, /WAO_NODE/);
  }
});

// ===== (b2) WAO_NODE 指向不存在的文件 → 补救只建议改指/清掉它，不建议往约定目录装 =====
test("(b2) WAO_NODE 指向不存在的文件、PATH 无 node → exit 127，补救不建议约定目录（它们没参与查找）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-envmiss-"));
  try {
    const laRoot = join(tmp, "localappdata");
    mkdirSync(laRoot);
    const r = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot, WAO_NODE: join(tmp, "no-such-node.exe") }),
      ["-e", "console.log('should-not-run')"]
    );
    assert.equal(r.status, 127, `应 exit 127，实际 ${r.status}；stderr: ${r.stderr}`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /已跳过/, "写明约定目录已跳过");
    assert.match(r.stderr, /清掉 WAO_NODE/, "补救建议改指或清掉 WAO_NODE");
    assert.doesNotMatch(r.stderr, /请把受支持的 Node 装到/, "不建议往没参与查找的约定目录装");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (c) PATH 上是 v24.1.0（低于放行下限）→ 拒绝 =====
test("(c) 最小 PATH 上是 v24.1.0 的 node（低于 24.23.0）→ exit 127 + guard 拒绝文案（不转发）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-v24-"));
  try {
    const fakeDir = join(tmp, "fake-node-dir");
    mkdirSync(fakeDir);
    const fake = compileFakeNode(fakeDir, "v24.1.0", PATH_NODE);
    const laRoot = join(tmp, "localappdata");
    mkdirSync(laRoot);

    const r = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot, PATH: [fakeDir, SYSTEM32].join(delimiter) }),
      ["-e", "console.log('should-not-run')"]
    );
    assert.equal(r.status, 127, `v24.1.0 应 exit 127，实际 ${r.status}；stderr: ${r.stderr}`);
    assert.equal(r.stdout, "", "被拒时目标脚本绝不能被执行");
    assert.match(r.stderr, /PATH 上的 node 版本被拒绝/, "拒绝分支应指明是 PATH 腿");
    assert.match(r.stderr, /v24\.1\.0/, "应打印探测到的版本");
    assert.match(r.stderr, pathRe(fake), "应打印实际解析到的 node 路径");
    // 单一真相：reason 直接来自 guard 的判定文案（现行支持区间）。
    assert.match(r.stderr, /Node 22 或 Node 24（≥24\.23\.0）/, "guard 的拒绝原因应原样出现");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (d) PATH 上是当前放行版本 → 成功转发 argv + stderr 打 using-from-PATH 行 =====
test("(d) PATH 上是放行版本的 node → exit 0、argv 透传、stderr 打 using-from-PATH 行（stdout 纯净）", () => {
  // 前置：canonical 套件经 wao-node.cjs 运行，process.execPath 即 guard 放行的版本。
  // 用 guard 单一真相断言前置成立（而非硬编码 major）。
  const selfVer = spawnSync(process.execPath, ["--version"], { encoding: "utf8" }).stdout.trim();
  assert.ok(
    checkNodeVersion(selfVer).ok,
    `前置失败：测试运行 node ${selfVer} 应被 versionGuard 放行（canonical 下应为受支持版本）`
  );

  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-path-ok-"));
  try {
    const legDir = join(tmp, "leg-path");
    mkdirSync(legDir);
    const exe = placeNodeExe(legDir, PATH_NODE);
    const laRoot = join(tmp, "localappdata");
    mkdirSync(laRoot);

    const env = minimalEnv({ LOCALAPPDATA: laRoot, PATH: [legDir, SYSTEM32].join(delimiter) });
    // 转发 + argv 透传：子进程应看到腿 4 的 node，且额外参数原样到达。
    const r = runShim(env, [
      "-e",
      "console.log(process.execPath); console.log(JSON.stringify(process.argv.slice(1)))",
      "wao-arg-1",
      "wao-arg-2",
    ]);
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const lines = r.stdout.trim().split(/\r?\n/);
    assert.equal(lower(lines[0]), lower(exe), "执行的应是 PATH 腿解析到的 node");
    assert.equal(lines[1], JSON.stringify(["wao-arg-1", "wao-arg-2"]), "argv 应逐个透传");

    const m = r.stderr.match(/wao-node: using node (v\d+\.\d+\.\d+) from PATH \((.+)\)/);
    assert.ok(m, `stderr 应含 using-from-PATH 行，实际 stderr: ${r.stderr}`);
    assert.ok(checkNodeVersion(m[1]).ok, `行内版本 ${m[1]} 应是 guard 放行版本`);
    assert.equal(lower(m[2]), lower(exe), "行内路径应是实际解析到的 node.exe");
    // stdout 纯净：using 行绝不能进 stdout（管道消费方解析 stdout）。
    assert.equal(r.stdout.indexOf("wao-node: using"), -1, "using-from-PATH 行不得进 stdout");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (e) PATH 上是 v24.23.0（放行下界本身）→ 放行 =====
test("(e) PATH 上是 v24.23.0 的 node（放行下界）→ exit 0 + using-from-PATH 行", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-v24-ok-"));
  try {
    const fakeDir = join(tmp, "fake-node-dir");
    mkdirSync(fakeDir);
    const fake = compileFakeNode(fakeDir, "v24.23.0", PATH_NODE);
    const laRoot = join(tmp, "localappdata");
    mkdirSync(laRoot);

    const r = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot, PATH: [fakeDir, SYSTEM32].join(delimiter) }),
      ["--any-args"]
    );
    assert.equal(r.status, 0, `v24.23.0 应放行，实际 exit ${r.status}；stderr: ${r.stderr}`);
    assert.equal(r.stdout.trim(), "v24.23.0", "应转发到该 node（假 node 原样打印版本串）");
    const m = r.stderr.match(/wao-node: using node (v\d+\.\d+\.\d+) from PATH \((.+)\)/);
    assert.ok(m, `stderr 应含 using-from-PATH 行，实际 stderr: ${r.stderr}`);
    assert.equal(m[1], "v24.23.0", "行内版本应是探测到的版本");
    assert.equal(lower(m[2]), lower(fake), "行内路径应是实际解析到的 node.exe");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (f) 腿 2/3 顺序：v22 优先，v24 兜底 =====
test("(f) 约定路径：nodejs-v22 与 nodejs-v24 都在时用 v22；只有 v24 时用 v24", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-leg23-"));
  try {
    const laRoot = join(tmp, "localappdata");
    const v22Dir = join(laRoot, "Programs", "nodejs-v22");
    const v24Dir = join(laRoot, "Programs", "nodejs-v24");
    mkdirSync(v22Dir, { recursive: true });
    mkdirSync(v24Dir, { recursive: true });
    const exeV22 = placeNodeExe(v22Dir);
    const exeV24 = placeNodeExe(v24Dir);

    // 两份都在 ⇒ v22 赢（本机默认 v22 优先）。
    const both = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot }),
      ["-e", "console.log(process.execPath)"]
    );
    assert.equal(both.status, 0, `stderr: ${both.stderr}`);
    assert.equal(lower(both.stdout.trim()), lower(exeV22), "v22 约定路径优先于 v24");
    assert.equal(both.stderr, "", "约定路径命中不打印 shim 输出");

    // 只有 v24 ⇒ 用 v24（v22 缺位不阻塞受支持的 v24）。
    rmrfRetry(v22Dir);
    const only24 = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot }),
      ["-e", "console.log(process.execPath)"]
    );
    assert.equal(only24.status, 0, `stderr: ${only24.stderr}`);
    assert.equal(lower(only24.stdout.trim()), lower(exeV24), "v22 缺位时用约定路径的 v24");
    assert.equal(only24.stderr, "", "约定路径命中不打印 shim 输出");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (g) 约定目录候选也要过版本守卫（不是"文件存在就用"）=====
test("(g) 约定目录候选被守卫拒绝时跳过：v22 目录里是 v24.13.1 → 改用 v24 目录；只剩它时 127 且指引写明跳过", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-conv-skip-"));
  try {
    const laRoot = join(tmp, "localappdata");
    const v22Dir = join(laRoot, "Programs", "nodejs-v22");
    const v24Dir = join(laRoot, "Programs", "nodejs-v24");
    mkdirSync(v22Dir, { recursive: true });
    mkdirSync(v24Dir, { recursive: true });
    // v22 约定目录里放一个会报 v24.13.1 的假 node（低于 24.23.0，守卫必拒）。
    const fakeBad = compileFakeNode(v22Dir, "v24.13.1");
    // v24 约定目录里放受支持的真 node 副本（若 shim 只看"文件存在"就会跑到假的那份）。
    const goodV24 = placeNodeExe(v24Dir);

    const r = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot }),
      ["-e", "console.log(process.execPath)"]
    );
    assert.equal(r.status, 0, `应跳过不受支持的约定目录候选、改用 v24，stderr: ${r.stderr}`);
    assert.equal(lower(r.stdout.trim()), lower(goodV24), "v22 目录的候选被拒 ⇒ 用 v24 目录");
    assert.notEqual(lower(r.stdout.trim()), lower(fakeBad), "被拒的候选绝不能被执行");
    assert.equal(r.stderr, "", "约定目录命中不打印 shim 输出");

    // 只剩这份不受支持的 v22 候选 ⇒ exit 127，指引写明该候选"已跳过：版本不受支持"
    // （不是笼统说"没找到"）。
    rmrfRetry(v24Dir);
    const only = runShim(
      minimalEnv({ LOCALAPPDATA: laRoot }),
      ["-e", "console.log('should-not-run')"]
    );
    assert.equal(only.status, 127, `应 exit 127，实际 ${only.status}；stderr: ${only.stderr}`);
    assert.equal(only.stdout, "", "不得执行不受支持的候选");
    assert.match(only.stderr, pathRe(v22Dir), "指引列出实际查过的 v22 约定路径");
    assert.match(only.stderr, /已跳过：v24\.13\.1 不受支持/, "指引写明该候选因版本不受支持被跳过");
  } finally {
    rmrfRetry(tmp);
  }
});

// ===== (h) WAO_NODE 指向存在但版本不受支持的 node → 显式报错，不静默回退 =====
test("(h) WAO_NODE 存在但版本被拒 → exit 127 + 路径/版本/守卫原因（绝不静默改用约定目录或 PATH）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-shim-env-reject-"));
  try {
    const fakeDir = join(tmp, "fake-node-dir");
    mkdirSync(fakeDir);
    const fake = compileFakeNode(fakeDir, "v24.13.1");
    const laRoot = join(tmp, "localappdata");
    // 约定目录里放一份受支持的 node：若 shim 静默回退，就会跑到它并 exit 0。
    mkdirSync(join(laRoot, "Programs", "nodejs-v22"), { recursive: true });
    const fallback = placeNodeExe(join(laRoot, "Programs", "nodejs-v22"));

    const r = runShim(
      minimalEnv({ WAO_NODE: fake, LOCALAPPDATA: laRoot }),
      ["-e", "console.log(process.execPath)"]
    );
    assert.equal(r.status, 127, `应 exit 127，实际 ${r.status}；stderr: ${r.stderr}`);
    assert.equal(r.stdout, "", "显式覆盖被拒时什么都不能执行");
    assert.notEqual(lower(r.stdout.trim()), lower(fallback), "约定目录的兜底不得被静默使用");
    assert.match(r.stderr, /WAO 拒绝使用 env WAO_NODE/, "文案指明拒绝的是 WAO_NODE");
    assert.match(r.stderr, pathRe(fake), "报出实际路径");
    assert.match(r.stderr, /v24\.13\.1/, "报出探测到的版本");
    assert.match(r.stderr, /Node 22 或 Node 24（≥24\.23\.0）/, "原样引用守卫的原因（支持区间）");
  } finally {
    rmrfRetry(tmp);
  }
});
