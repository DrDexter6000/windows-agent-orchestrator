// test/isolation-infra/platformCensus.test.js
//
// 平台差异守卫：WAO 准备从只支持 Windows 走向 Linux / macOS，新的系统差异只放进
// src/platform/。本普查逐文件数 src/、scripts/、bin/（跳过 src/platform/）的两样东西，
// 并要求与下面的登记表相等：
//   1. `process.platform` 与 `os.platform()` 的读取；
//   2. 系统命令字面量：引号里整个就是命令名（可带 .exe），或以命令名起头的命令行
//      ——紧跟参数（/x、-x、${…}），或直接交给 exec / execSync。
// 只数代码：整行与行尾的 `//`、行首起的块注释不数。裸的短词 ps / where / cmd 紧跟在逗号后面
// 时是名单里的一项（如按工具名分类的集合），不算调用。
//
// 威胁模型：防的是顺手新增。不防同一文件里等量替换（删一处加一处），也不防刻意绕过
// （拼接命令名、解构 process、名单之外的命令）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SCAN_ROOTS = ["src", "scripts", "bin"];
const PLATFORM_DIR = "src/platform/";

const PLATFORM_READ = /\bprocess\.platform\b|(?<![.\w])(?:os\.)?platform\(\)/g;
const COMMANDS = "taskkill|tasklist|icacls|where|powershell|pwsh|cmd|wmic|schtasks|ps|pkill|lsof|osascript|launchctl|systemctl|notify-send|which|reg|killall|pgrep|caffeinate|systemd-inhibit";
const COMMAND_LITERAL = new RegExp(
  `\\bexec(?:Sync)?\\(\\s*["'\`](?:${COMMANDS})(?:\\.exe)?\\s`
  + `|(?!(?<=,\\s*)["'\`](?:ps|where|cmd)["'\`])(["'\`])(?:${COMMANDS})(?:\\.exe)?(?:\\1|\\s+(?=[-/$]))`,
  "g",
);

function codeOnly(source) {
  const kept = [];
  let inBlock = false;
  for (let line of source.split("\n")) {
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    let text = line.trim();
    while (text.startsWith("/*")) {
      const end = text.indexOf("*/", 2);
      inBlock = end < 0;
      text = inBlock ? "" : text.slice(end + 2).trim();
    }
    if (text && !text.startsWith("//")) kept.push(text.replace(/\s\/\/\s.*$/, ""));
  }
  return kept.join("\n");
}

/** {相对路径: 源码} → {相对路径: [平台读取数, 命令字面量数]}；两个都是 0 的文件不列。 */
function census(sources) {
  const out = {};
  for (const [file, source] of Object.entries(sources)) {
    if (file.startsWith(PLATFORM_DIR)) continue;
    const code = codeOnly(source);
    const counts = [PLATFORM_READ, COMMAND_LITERAL].map((pattern) => code.match(pattern)?.length ?? 0);
    if (counts.some((n) => n > 0)) out[file] = counts;
  }
  return out;
}

/** 实测与登记逐文件比对，返回每一处不相等的处置提示。 */
function diffCensus(actual, registered) {
  const problems = [];
  for (const file of new Set([...Object.keys(actual), ...Object.keys(registered)])) {
    const got = actual[file] ?? [0, 0];
    const want = registered[file] ?? [0, 0];
    const counts = `实测 [平台读取 ${got[0]}, 命令字面量 ${got[1]}]，登记 [${want[0]}, ${want[1]}]`;
    if (got.some((n, i) => n > want[i])) problems.push(`${file}: ${counts}——系统差异放进 ${PLATFORM_DIR}`);
    if (got.some((n, i) => n < want[i])) problems.push(`${file}: ${counts}——少了，把登记数改小（归零就删掉这一行）`);
  }
  return problems;
}

function readSources() {
  const sources = {};
  for (const root of SCAN_ROOTS) {
    for (const entry of readdirSync(join(REPO_ROOT, root), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(js|mjs|cjs)$/.test(entry.name)) continue;
      const path = join(entry.parentPath, entry.name);
      sources[relative(REPO_ROOT, path).replace(/\\/g, "/")] = readFileSync(path, "utf8");
    }
  }
  return sources;
}

// ── 登记表：文件 → [process.platform 读取数, 系统命令字面量数] ──
// 只记现状。数字变小照改；变大先想能不能放进 src/platform/。
// application/runAttention.js 与 backends/deepSeekAcp.js 的字面量里含按工具名分类的名单。
// keepAwake.js：三个系统各一条防休眠命令，只有一处使用的外围功能，按约定不搬进 src/platform/。
// componentDrills.mjs：组件演练的同步退出扫描按系统挑走法（PowerShell 命令，或子进程跑结算扫描）。
const REGISTERED = {
  "scripts/canonical-test.mjs": [5, 2],
  "scripts/install-smoke.mjs": [1, 0],
  "scripts/migration/registry-lane-overrides.mjs": [1, 0],
  "scripts/reliability/componentDrills.mjs": [1, 1],
  "scripts/reliability/containmentEvidence.mjs": [1, 0],
  "scripts/reliability/dsh-acp/acp-config-option.mjs": [1, 0],
  "scripts/reliability/dsh-acp/acp-probe.mjs": [1, 0],
  "scripts/reliability/dsh-acp/acp-smoke.mjs": [1, 0],
  "scripts/reliability/dsh-acp/acp-tool-sample.mjs": [1, 0],
  "scripts/reliability/harness-inventory.mjs": [2, 2],
  "scripts/reliability/laneStats.mjs": [1, 0],
  "scripts/reliability/runtimeIdentity.mjs": [2, 1],
  "scripts/run-component-check.mjs": [1, 0],
  "scripts/wao-node.cjs": [1, 0],
  "src/alerts.js": [1, 0],
  "src/application/consultLineage.js": [1, 0],
  "src/application/credentialReadiness.js": [3, 3],
  "src/application/dashboardAcl.js": [1, 1],
  "src/application/dashboardPaths.js": [2, 0],
  "src/application/dashboardWinFacts.js": [1, 1],
  "src/application/leadOpenItems.js": [1, 0],
  "src/application/mcpWorkspaceActivation.js": [1, 0],
  "src/application/roleContract.js": [1, 0],
  "src/application/runAttention.js": [0, 2],
  "src/application/runSettle.js": [0, 1],
  "src/application/runnerLaunch.js": [1, 2],
  "src/application/runsMigrateProjects.js": [2, 0],
  "src/application/serveMaintenance.js": [1, 0],
  "src/application/skillLink.js": [2, 0],
  "src/application/workspaceBinding.js": [1, 0],
  "src/backends/antigravityCli.js": [1, 1],
  "src/backends/cliQuota.js": [2, 0],
  "src/backends/codex.js": [2, 3],
  "src/backends/codexQuota.js": [1, 0],
  "src/backends/deepSeekAcp.js": [1, 3],
  "src/backends/kimiServeStart.js": [1, 0],
  "src/backends/kimiWebPurity.js": [1, 0],
  "src/backends/parsers/antigravityCli.js": [3, 0],
  "src/backends/processActivity.js": [2, 1],
  "src/backends/processBackend.js": [3, 1],
  "src/backends/processJob.js": [1, 1],
  "src/backends/zcode.js": [1, 0],
  "src/commands/dashboard.js": [1, 0],
  "src/commands/doctor.js": [4, 4],
  "src/commands/key.js": [1, 1],
  "src/commands/observe.js": [1, 0],
  "src/commands/onboarding.js": [1, 2],
  "src/commands/runsQuery.js": [4, 0],
  "src/diagnosis.js": [2, 0],
  "src/entryPoint.js": [1, 0],
  "src/exclusiveLock.js": [1, 0],
  "src/gitLocalExclude.js": [1, 0],
  "src/hostAdapters/codexMcpConfig.js": [2, 0],
  "src/hostAdapters/hostRegistrationProbe.js": [3, 0],
  "src/isolation.js": [1, 0],
  "src/keepAwake.js": [1, 3],
  "src/machineGatePaths.js": [1, 0],
  "src/mcp/parentImage.js": [1, 1],
  "src/projectIdentity.js": [4, 0],
  "src/registry.js": [1, 0],
  "src/run/isolationContainment.js": [4, 0],
  "src/run/runOutputs.js": [1, 0],
  "src/smoke.js": [0, 1],
  "src/transcript.js": [1, 0],
  "src/waoCliPath.js": [1, 0],
};

test("平台差异普查：src/、scripts/、bin/ 逐文件两个数与登记表相等", () => {
  const sources = readSources();
  // 防扫描面静默失明：三个根都扫到了东西。
  for (const root of SCAN_ROOTS) {
    assert.ok(Object.keys(sources).some((file) => file.startsWith(`${root}/`)), `${root}/ 一个文件也没扫到`);
  }
  assert.deepEqual(diffCensus(census(sources), REGISTERED), []);
});

test("负证：新文件、增、减都红；src/platform/ 不数", () => {
  const registered = { "src/a.js": [1, 1] };
  const one = 'if (process.platform === "win32") spawn("taskkill", []);';
  assert.deepEqual(diffCensus(census({ "src/a.js": one }), registered), []);

  const added = diffCensus(census({ "src/a.js": one, "bin/new.js": 'spawn("lsof", []);' }), registered);
  assert.equal(added.length, 1);
  assert.match(added[0], /bin\/new\.js.*系统差异放进 src\/platform\//);

  const more = diffCensus(census({ "src/a.js": `${one}\nconst p = process.platform;` }), registered);
  assert.equal(more.length, 1);
  assert.match(more[0], /系统差异放进 src\/platform\//);

  const fewer = diffCensus(census({ "src/a.js": 'spawn("taskkill", []);' }), registered);
  assert.equal(fewer.length, 1);
  assert.match(fewer[0], /把登记数改小/);

  assert.match(diffCensus(census({}), registered)[0], /把登记数改小/);
  assert.deepEqual(census({ "src/platform/win.js": one }), {});
});

test("负证：注释里出现不算，注释之后的代码照数", () => {
  const comments = [
    '// process.platform spawn("ps")',
    '  // "taskkill"',
    "/**",
    ' * @param {string} platform — process.platform',
    ' * "cmd.exe"',
    " */",
    '/* "lsof" */',
    'const x = 1; // process.platform spawn("ps")',
  ].join("\n");
  assert.deepEqual(census({ "src/a.js": comments }), {});
  assert.deepEqual(census({ "src/a.js": 'if (platform() === "linux" || os.platform() === "darwin") open("http://x");' }), { "src/a.js": [2, 0] });
  assert.deepEqual(census({ "src/a.js": '/*\n x\n*/ spawn("ps");\n/* y */ process.platform;' }), { "src/a.js": [1, 1] });
  // 以 /* 开头的行内文字（如 glob）不会把后面的代码吞掉。
  assert.deepEqual(census({ "src/a.js": 'const g = "src/**";\nspawn("pkill");' }), { "src/a.js": [0, 1] });
});

test("命令字面量判法：命令行与带 .exe 的要数，名单里的裸短词与普通句子不数", () => {
  const count = (source) => census({ "src/a.js": source })["src/a.js"]?.[1] ?? 0;
  for (const call of [
    'spawn("ps", ["-ef"])',
    'const c = win ? "where" : other',
    'join(root, "System32", "cmd.exe")',
    'execSync(`where ${name}`)',
    'execSync("taskkill /pid 1")',
    'execSync("where pwsh")',
    'const argv = ["ps", "-ef"]',
    'spawn("pwsh.exe", [])',
  ]) assert.equal(count(call), 1, call);
  for (const other of [
    'new Set(["bash", "cmd", "ps", "where"])',
    'throw new Error("powershell timeout")',
    'const label = "where exitCode is missing"',
    'const d = join(base, "PowerShell")',
  ]) assert.equal(count(other), 0, other);
});
