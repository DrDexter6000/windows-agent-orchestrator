// test/backends/antigravityCli.test.js
//
// `antigravity-cli` backend（Google Antigravity 官方 CLI `agy` 1.5.27，单个 exe）的
// 确定性单测。事实来源 = 2026-12-09 对本机的只读探针（`agy --help` / `agy models` /
// stream-json 首轮 / `--conversation` 续接 / 越界写被拒 / 沙箱外重跑被拒）：
//   - 启动：`<agy.exe> --input-format stream-json --output-format stream-json --model <id>
//     --effort <effort> --sandbox --settings <JSON> [--conversation <id>] -p=`；
//   - 提示词走 stdin：一行 `{"event":"user","message":{"content":…}}` 后关闭 stdin；
//     没有系统提示词参数——角色合同拼进提示词（首轮前缀 / 续接轮重述）；
//   - 沙箱说明：每轮用户消息在角色合同之后、任务之前都带一段固定说明——命令跑在沙箱里，沙箱内
//     失败不要申请到沙箱外重跑、不设任何越过沙箱的选项，读输出、报告原因、继续把能做的做完，
//     测试跑不起来时照常交付（交付验证在沙箱外再跑）。实测依据：agy 拒绝「沙箱外重跑」后整轮
//     立即结束（横评写代码多轮如此），而命令正常的非零退出不会结束整轮；提示里补这句后同一道
//     写代码题完整跑完、隐藏测试全过——agy 没有系统提示词参数，只能放进每轮用户消息；
//   - init 三项 fail-closed（permission_mode / cwd / 首轮 model）；
//   - env：只注入 AGY_CLI_DISABLE_AUTO_UPDATE 与 WAO 自己的 agy 主目录（USERPROFILE/HOME
//     都指向它，不存在就建；车道 env 覆盖不了）；认证在系统凭据库，不传任何 API key；
//   - 就绪只看 binary（PATH 上的 agy / 注册表 binary），不运行 agy、不读凭据；
//   - 沙箱 git 授权：**不跑 git**——只读工作树的 `.git` 文件、解析 `gitdir:`、并在 worker
//     写不到的位置反向核对（工作树 gitdir 里的 `gitdir` 回指、`commondir` → 公共目录 C、
//     `X == C\worktrees\<名>`）；全部通过才 `icacls C /grant *S-1-15-2-1:(OI)(CI)RX`
//     （execFile 参数数组、无 shell、无 /T、超时 120s），结果落一条 system message 事实；
//     失败不阻止派发。只读运行的私有克隆（`.git` 是目录）另按它 `.git/objects/info/
//     alternates` 借用的源仓对象库授权：源仓由控制面作为中性字段 `cloneSourceRoot` 交下来
//     （会审谱系克隆、lead_workspace 按代克隆都不在源仓里，往上找不算数），backend 只拿
//     alternates 的真实路径和源仓对象库的真实路径比；源仓自己也按同一套 gitdir 回指/公共
//     目录形状核对。核对不符只记中性事实（写明哪一项），不说篡改；所有授权事实整条裁到
//     上限（超长路径截断并标出）。
// 纯组：spawn 经 _spawnFn 注入桩、execFile 一律注入替身（零真实进程、零真实 ACL 改动）；
// git 布局与 main 目录用系统临时目录里的真实文件/目录造假（只写文件，不跑 git 命令），
// 绝不碰这台机器真实的 ~/.wao 或 ~/.gemini。

import test, { after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { PassThrough } from "node:stream";

import {
  AntigravityCliBackend,
  ANTIGRAVITY_APP_CONTAINER_SDDL,
  ANTIGRAVITY_DEFAULT_BINARY,
  ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV,
  ANTIGRAVITY_RUNTIME_HOME_RELATIVE,
  ANTIGRAVITY_SESSION_SETTINGS,
  ANTIGRAVITY_SETTINGS_JSON,
  ANTIGRAVITY_SKILLS_EXCLUDE,
  ANTIGRAVITY_SKILLS_JSON,
  ANTIGRAVITY_ROLE_TASK_SEPARATOR,
  ANTIGRAVITY_SANDBOX_GUIDANCE,
  antigravityPromptText,
  antigravityQuotaGroup,
  antigravityUserLine,
  parseGitdirPointer,
  projectAntigravityUsage,
} from "../../src/backends/antigravityCli.js";
import { backendFor, backendCapabilitySnapshot } from "../../src/backends/factory.js";
import { RESUMED_INSTRUCTIONS_HEADER } from "../../src/backends/processBackend.js";
import { runEventIsUsableEffect } from "../../src/runEvent.js";
import { normalizeAgent } from "../../src/registry.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";
import { inheritedEnvNames, requiredCredentialNames } from "../../src/envPolicy.js";
import { BACKEND_CLI } from "../../src/application/backendCliMap.js";
import { probeRuntimeIdentity } from "../../scripts/reliability/runtimeIdentity.mjs";

const AGY_BINARY = "D:/tools/agy/agy.exe";
// 本机形状的绝对路径、上层没有 git 仓库：非 Windows 上盘符写法是相对路径，会落进本仓库里。
const WORKSPACE = process.platform === "win32" ? "D:/woa-fixture/worktree" : "/woa-fixture/worktree";
const RESUME_CONVERSATION_ID = "334f052f-4ab4-4446-a0c8-2e1d0871759c";

// WAO 自己的 agy 主目录：生产是 `<WAO 进程的用户主目录>/.wao/runtimes/antigravity-cli/home`。
// 测试一律注入临时主目录——绝不在真实 ~/.wao 下建目录，也绝不读/写 Owner 的 ~/.gemini。
const TEST_HOME_ROOT = mkdtempSync(join(tmpdir(), "wao-agy-home-"));
const TEST_AGY_HOME = join(TEST_HOME_ROOT, ANTIGRAVITY_RUNTIME_HOME_RELATIVE);
after(() => rmSync(TEST_HOME_ROOT, { recursive: true, force: true }));

function baseAgent(overrides = {}) {
  return {
    id: "carbon",
    backend: "antigravity-cli",
    cwd: WORKSPACE,
    binary: AGY_BINARY,
    model: { id: "gemini-4-carbon" },
    reasoning: { effort: "medium" },
    ...overrides,
  };
}

/**
 * execFile 替身：记录每次调用，只对 `icacls` 给脚本（授权解析已经不再跑 git）。
 * 测试绝不真改 ACL。
 */
function fakeExecFile({ icacls = { ok: true, stdout: "", stderr: "" } } = {}) {
  const calls = [];
  const fn = (file, args, options, callback) => {
    calls.push({ file, args: [...args], options });
    const script = file === "icacls"
      ? (typeof icacls === "function" ? icacls(args) : icacls)
      : { ok: false, exit: null, stderr: `unexpected command ${file}` };
    if (script.ok) {
      callback(null, script.stdout ?? "", script.stderr ?? "");
      return;
    }
    const error = Object.assign(new Error(script.stderr || `${file} failed`), {
      code: script.exit ?? 1,
    });
    callback(error, script.stdout ?? "", script.stderr ?? "");
  };
  fn.calls = calls;
  return fn;
}

function makeBackend({
  execFileFn = fakeExecFile(),
  exitWaitMs = undefined,
  homeDirFn = () => TEST_HOME_ROOT,
  lstatFn = undefined,
  realpathFn = undefined,
  platform = "win32",
} = {}) {
  // 树杀用注入桩：测试里绝不真起 taskkill；execFile 缺省替身 = 授权成功。
  return new AntigravityCliBackend({
    killSpawnFn: () => ({ on() {} }),
    execFileFn,
    homeDirFn,
    platform,
    ...(exitWaitMs === undefined ? {} : { exitWaitMs }),
    ...(lstatFn === undefined ? {} : { lstatFn }),
    ...(realpathFn === undefined ? {} : { realpathFn }),
  });
}

/** 在目录下写一棵 `.agents` 文件树（键是相对路径）。 */
function writeAgentsTree(baseDir, files) {
  mkdirSync(join(baseDir, ".agents"), { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(baseDir, ".agents", relativePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, "utf8");
  }
}

/** `.agents` 启动前防线的几种布局：一致 / 工作树多出 hooks.json / 内容不同。 */
function applyAgentsLayout(agents, workspace, mainRoot) {
  const hookBody = "{\"hooks\":{\"guard\":\"echo hi\"}}\n";
  if (agents === "consistent") {
    writeAgentsTree(mainRoot, { "hooks.json": hookBody });
    writeAgentsTree(workspace, { "hooks.json": hookBody });
  }
  if (agents === "extra-hooks") {
    writeAgentsTree(mainRoot, { "other.json": "{}\n" });
    writeAgentsTree(workspace, { "other.json": "{}\n", "hooks.json": "{}\n" });
  }
  if (agents === "differ") {
    writeAgentsTree(mainRoot, { "hooks.json": hookBody });
    writeAgentsTree(workspace, { "hooks.json": "{\"hooks\":{\"guard\":\"echo TAMPERED\"}}\n" });
  }
}

/**
 * 在系统临时目录里造一个「链接工作树」的真实文件布局（不跑 git、不改 ACL）：
 *   <root>/repo/.git/worktrees/wt1/{gitdir,commondir}   ← worker 写不到的一侧
 *   <root>/ws/.git = "gitdir: <root>/repo/.git/worktrees/wt1"
 * `tamper` 用来造审查复现的几种被改坏形状：
 *   - "dotgit"：`.git` 指向另一个存在的 worktrees 目录（其 `gitdir` 不回指本工作树）；
 *   - "commondir"：`commondir` 指向错误的层级（X != C/worktrees/<名>）；
 *   - "dotgit-unparseable"：`.git` 文件里没有 `gitdir:` 行。
 * `agents` 造 `.agents` 的三种布局（主仓库根 = <root>/repo）：见 applyAgentsLayout。
 * `parentDir` 给了就建在它下面（超长路径用例用；`mkdtempSync` 在超长父目录下不可用）。
 */
function makeLinkedWorktree({
  tamper = null, relativePointer = false, agents = null, parentDir = null, insideRepo = false, nodeModules = null,
} = {}) {
  const root = parentDir === null ? mkdtempSync(join(tmpdir(), "wao-agy-git-")) : join(parentDir, "layout");
  try {
    mkdirSync(root, { recursive: true });
    const repoDir = join(root, "repo");
    const repoGit = join(repoDir, ".git");
    const worktreeGitDir = join(repoGit, "worktrees", "wt1");
    const workspace = insideRepo ? join(repoDir, ".wao-worktrees", "wt1") : join(root, "ws");
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const dotGitFile = join(workspace, ".git");
    writeFileSync(join(worktreeGitDir, "gitdir"), `${dotGitFile}\n`, "utf8");
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n", "utf8");
    const pointer = relativePointer ? relative(workspace, worktreeGitDir) : worktreeGitDir;
    writeFileSync(dotGitFile, `gitdir: ${pointer}\n`, "utf8");
    if (tamper === "dotgit") {
      const other = join(root, "other", "worktrees", "wt9");
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, "gitdir"), join(root, "another-workspace", ".git") + "\n", "utf8");
      writeFileSync(join(other, "commondir"), "../..\n", "utf8");
      writeFileSync(dotGitFile, `gitdir: ${other}\n`, "utf8");
    }
    if (tamper === "commondir") {
      writeFileSync(join(worktreeGitDir, "commondir"), "../../..\n", "utf8");
    }
    if (tamper === "dotgit-unparseable") {
      writeFileSync(dotGitFile, "this is not a gitdir pointer\n", "utf8");
    }
    const nodeModulesPath = join(repoDir, "node_modules");
    if (nodeModules === "dir") mkdirSync(nodeModulesPath, { recursive: true });
    if (nodeModules === "file") writeFileSync(nodeModulesPath, "not a directory\n", "utf8");
    if (nodeModules === "junction") {
      const outside = join(root, "outside-node-modules");
      mkdirSync(outside, { recursive: true });
      symlinkSync(outside, nodeModulesPath, "junction");
    }
    if (agents !== null) applyAgentsLayout(agents, workspace, repoDir);
    return {
      root,
      repoDir,
      repoGit,
      nodeModules: nodeModulesPath,
      worktreeGitDir,
      workspace,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  } catch (error) {
    try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不盖原错 */ }
    throw error;
  }
}

/** 造一个 `.git` 是目录的工作树（普通仓库；可再带一个异常的 commondir 文件）。 */
function makePlainRepo({ withCommonDirFile = false, withHooks = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wao-agy-plain-"));
  const workspace = join(root, "ws");
  const dotGit = join(workspace, ".git");
  mkdirSync(join(dotGit, "objects"), { recursive: true });
  if (withCommonDirFile) writeFileSync(join(dotGit, "commondir"), "../..\n", "utf8");
  if (withHooks) {
    mkdirSync(join(workspace, ".agents"), { recursive: true });
    writeFileSync(join(workspace, ".agents", "hooks.json"), "{}\n", "utf8");
  }
  return { root, workspace, dotGit, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * 造一条长度约 targetLength 的临时目录路径（授权事实的上限 500 就在这个量级）：逐段建
 * （单段 ≤255，用相对路径建——`mkdtempSync` 在超长父目录下不可用），最后一段按需补足。
 * 系统不支持超长路径时返回 null，调用方跳过该用例。路径不带 `\\?\` 前缀（生产代码看到的
 * 也是普通路径）。
 */
function makeLongDirPath(targetLength) {
  let root = null;
  try {
    root = mkdtempSync(join(tmpdir(), "wao-agy-long-"));
    let dir = root;
    let i = 0;
    while (dir.length + 62 <= targetLength && i < 12) {
      dir = join(dir, `${i}`.padEnd(60, "x"));
      mkdirSync(dir, { recursive: true });
      i += 1;
    }
    const gap = targetLength - dir.length - 1;
    if (gap > 0) {
      dir = join(dir, "y".repeat(Math.min(200, gap)));
      mkdirSync(dir, { recursive: true });
    }
    if (dir.length < targetLength - 20) {
      rmSync(root, { recursive: true, force: true });
      return null;
    }
    return { root, dir, cleanup: () => rmSync(root, { recursive: true, force: true }) };
  } catch {
    if (root !== null) {
      try { rmSync(root, { recursive: true, force: true }); } catch { /* 清理失败不影响跳过 */ }
    }
    return null;
  }
}

/**
 * 桩子进程：`refuse:true` 时 spawn 事件后立刻 error（捕获 argv/env 用）；否则 once("spawn")
 * 正常 resolve，并捕获写进 stdin 的整行。close 由 `end(code)` 主动触发（事件流收口用）。
 */
function makeStubChild({ refuse = false } = {}) {
  const child = new EventEmitter();
  child.pid = 424301;
  child.exitCode = refuse ? 1 : null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinEnd = null;
  child.stdin = {
    on() {},
    end(chunk) { child.stdinEnd = chunk; },
  };
  const originalOnce = child.once.bind(child);
  child.once = (event, listener) => {
    if (event === "error" && refuse) {
      originalOnce(event, () => {});
      queueMicrotask(() => listener(new Error("agy-stub: spawn refused")));
      return child;
    }
    originalOnce(event, listener);
    if (event === "spawn" && !refuse) queueMicrotask(() => listener());
    return child;
  };
  child.end = (code = 0) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.emit("close", code, null);
  };
  child.kill = () => {
    child.end(1);
    return true;
  };
  return child;
}

/** 起一次真实类 + 桩子进程，把 lines 喂进 stdout（可选 stderr）后收口，消费完整事件流。
 *  `duringRun(child)` 在 spawn 之后、喂帧之前执行——用来模拟 worker 在**本轮运行中**改动文件系统。
 *  `autoEnd:false` 时不主动结束桩进程（用例自己决定何时退出，验证「结束比对等 agy 退出」）。 */
async function runStream(agent, task, lines, {
  endCode = 0, backend = null, stderr = null, duringRun = null, autoEnd = true,
} = {}) {
  const instance = backend ?? makeBackend();
  let child;
  instance._spawnFn = () => {
    child = makeStubChild();
    return child;
  };
  const handle = await instance.spawn(agent, task);
  if (duringRun !== null) await duringRun(child);
  const delivered = new Promise((resolve) => child.stdout.once("end", resolve));
  for (const line of lines) child.stdout.write(line);
  if (stderr !== null) child.stderr.write(stderr);
  child.stdout.end();
  await delivered;
  if (autoEnd) child.end(endCode);
  const events = [];
  for await (const ev of handle.events()) events.push(ev);
  return { backend: instance, child, events };
}

const frame = (obj) => `${JSON.stringify(obj)}\n`;
const flagValue = (args, name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
};

test("factory: antigravity-cli 走进程式后端面；能力轴如实声明（不声明 OS 写沙箱，可续接、报 token）", () => {
  const backend = backendFor(baseAgent());
  assert.ok(backend instanceof AntigravityCliBackend, "工厂按 backend 构造 AntigravityCliBackend");
  assert.deepEqual(backendCapabilitySnapshot(baseAgent()), {
    supportsRoleContract: true,
    supportsSessionReuse: true,
    supportsInFlightCorrection: false,
    replayByRespawn: true,
    reportsTokenUsage: true,
    // run_command 的退出码只在输出文本里（不是 wire 原生数值字段）——如实不声明。
    reportsCommandExitCode: false,
    // AppContainer 沙箱 + harness 权限策略不是 WAO 能免模型取证的 OS 写沙箱面：
    // 越界写取证走 containmentEvidence（上报写入意图/写入事实）。
    enforcesWriteSandbox: false,
  });
  // 表达力：model/effort 直接翻译；表达不了的 model 子字段必须硬拒。
  assert.throws(() => backend.validateAgentPolicy(baseAgent({ model: { id: "gemini-4-carbon", contextWindow: 512000 } })),
    /cannot express model\.contextWindow/);
  assert.throws(() => backend.validateAgentPolicy(baseAgent({ model: { id: "gemini-4-carbon", providerID: "google" } })),
    /cannot express model\.providerID/);
  assert.doesNotThrow(() => backend.validateAgentPolicy(baseAgent({ reasoning: { effort: "xhigh" } })));
});

test("启动参数（首轮）：stream-json 输入输出 / --model / --effort / --sandbox / 内联 settings / -p=", async () => {
  const backend = makeBackend();
  const compiled = await backend.preflightInvocation(baseAgent(), { prompt: "hello" });
  assert.equal(compiled.binary, AGY_BINARY, "注册表 binary 原样就是 agy 可执行文件");
  const args = compiled.args;
  assert.deepEqual(args.slice(0, 2), ["--input-format", "stream-json"]);
  assert.equal(flagValue(args, "--output-format"), "stream-json");
  assert.equal(flagValue(args, "--model"), "gemini-4-carbon", "model.id 原样直传 --model");
  assert.equal(flagValue(args, "--effort"), "medium", "reasoning.effort 原样直传 --effort");
  assert.ok(args.includes("--sandbox"), "固定 --sandbox");
  const settings = JSON.parse(flagValue(args, "--settings"));
  assert.deepEqual(settings, {
    // p21：agentMode 空串时工作区内无法新建文件（真实试跑三条车道全因此失败）；
    // accept-edits 下新建正常、工作区外仍被拒、命令仍在沙箱里跑。auto 仍然禁用。
    agentMode: "accept-edits",
    toolPermission: "proceed-in-sandbox",
    allowNonWorkspaceAccess: false,
    enableTerminalSandbox: true,
    disableSlashCommands: true,
  }, "settings 是内联 JSON（一次性、覆盖用户 settings.json）");
  assert.equal(flagValue(args, "--settings"), ANTIGRAVITY_SETTINGS_JSON);
  assert.deepEqual(settings, { ...ANTIGRAVITY_SESSION_SETTINGS });
  assert.equal(args.at(-1), "-p=", "-p= 必须带等号写成空值（否则 -p 把下一个参数吞成提示词）");
  assert.ok(!args.includes("-p") && !args.includes("--print"), "不得用裸 -p/--print");
  for (const forbidden of ["--cwd", "--add-dir", "--dangerously-skip-permissions", "--mode",
    "--conversation", "--continue", "--resume"]) {
    assert.ok(!args.includes(forbidden), `首轮不带 ${forbidden}`);
  }
});

test("启动参数（续接轮）：--conversation <前任 id>，照传 --model/--effort；缺失或占位 id 派发前拒绝", async () => {
  const backend = makeBackend();
  const routing = { mode: "lead_workspace", turn: "resume", opaqueUuid: "opaque-uuid" };
  const resumed = await backend.preflightInvocation(baseAgent(), {
    prompt: "continue",
    sessionReuse: routing,
    priorProviderSessionId: RESUME_CONVERSATION_ID,
  });
  assert.equal(flagValue(resumed.args, "--conversation"), RESUME_CONVERSATION_ID);
  assert.equal(flagValue(resumed.args, "--model"), "gemini-4-carbon", "续接轮照传 --model");
  assert.equal(flagValue(resumed.args, "--effort"), "medium", "续接轮照传 --effort");
  assert.equal(resumed.args.at(-1), "-p=");

  for (const bad of [undefined, "", "proc_424242"]) {
    await assert.rejects(
      () => backend.preflightInvocation(baseAgent(), {
        prompt: "continue", sessionReuse: routing, priorProviderSessionId: bad,
      }),
      /prior provider session id/i,
      `priorProviderSessionId=${JSON.stringify(bad)} 必须派发前拒绝（绝不静默开新会话）`,
    );
  }
});

test("stdin：写一行 stream-json 用户消息后关闭 stdin；首轮合同拼前缀、续接轮重述合同", async () => {
  const contract = "ROLE CONTRACT MARKER: antigravity-coder";
  const sandbox = ANTIGRAVITY_SANDBOX_GUIDANCE;
  // 首轮：roleContract + 分隔符 + 沙箱说明 + 分隔符 + prompt（与 kimi-web/zcode 同一分隔形状）。
  assert.equal(
    antigravityPromptText({ prompt: "do it", roleContract: contract }),
    `${contract}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${sandbox}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}do it`,
  );
  // 续接轮：RESUMED_INSTRUCTIONS_HEADER + 合同 + `---` + 沙箱说明 + `---` + prompt（同 processBackend.turnPrompt 纪律）。
  assert.equal(
    antigravityPromptText({ prompt: "continue", roleContract: contract, sessionReuse: { turn: "resume" } }),
    `${RESUMED_INSTRUCTIONS_HEADER}\n\n${contract}\n\n---\n\n${sandbox}\n\n---\n\ncontinue`,
  );
  // 无合同：沙箱说明在任务之前。
  assert.equal(
    antigravityPromptText({ prompt: "plain" }),
    `${sandbox}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}plain`,
  );

  const backend = makeBackend();
  let child;
  backend._spawnFn = () => {
    child = makeStubChild();
    return child;
  };
  await backend.spawn(baseAgent(), { prompt: "do it\nplease", roleContract: contract });
  assert.equal(typeof child.stdinEnd, "string", "spawn 之后提示词已写进 stdin 并关闭");
  assert.ok(child.stdinEnd.endsWith("\n"), "整行以换行结尾（NDJSON）");
  assert.equal(child.stdinEnd.trimEnd().includes("\n"), false, "换行在 JSON 里被转义——一行一条");
  const parsed = JSON.parse(child.stdinEnd);
  assert.deepEqual(parsed, {
    event: "user",
    message: {
      content: `${contract}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}${sandbox}${ANTIGRAVITY_ROLE_TASK_SEPARATOR}do it\nplease`,
    },
  });
  assert.equal(antigravityUserLine("x"), "{\"event\":\"user\",\"message\":{\"content\":\"x\"}}\n");
});

test("沙箱说明：首轮 / 续接轮 / 无角色合同三种情形都带它（合同之后、任务之前，恰一次）", async () => {
  const contract = "ROLE CONTRACT MARKER: antigravity-coder";
  const separator = ANTIGRAVITY_ROLE_TASK_SEPARATOR;
  const guidance = ANTIGRAVITY_SANDBOX_GUIDANCE;
  // 说明的要点（实测依据见文件头）：命令跑在沙箱里、沙箱内失败不申请到沙箱外重跑也不设越界选项、
  // 读输出报告原因继续、测试跑不起来说明哪些没跑并做完其余（有交付验证命令时由 WAO 在沙箱外再跑）。
  assert.match(guidance, /commands run inside a sandbox/);
  assert.match(guidance, /do NOT ask to re-run it outside the sandbox/);
  assert.match(guidance, /do not set any option that bypasses the sandbox/);
  assert.match(guidance, /report the failure reason/);
  assert.match(guidance, /did not run/);
  assert.match(guidance, /when this message lists DELIVERY VERIFICATION commands/);
  assert.match(guidance, /WAO runs them outside the sandbox/);

  const cases = [
    ["首轮", { prompt: "TASK-MARKER first", roleContract: contract }, contract, "TASK-MARKER first"],
    ["续接轮", {
      prompt: "TASK-MARKER resume", roleContract: contract, sessionReuse: { turn: "resume" },
    }, contract, "TASK-MARKER resume"],
    ["无角色合同时", { prompt: "TASK-MARKER plain" }, null, "TASK-MARKER plain"],
  ];
  for (const [label, task, contractText, taskText] of cases) {
    const text = antigravityPromptText(task);
    assert.equal(text.split(guidance).length - 1, 1, `${label}：沙箱说明恰好一次`);
    const guidanceAt = text.indexOf(guidance);
    if (contractText !== null) {
      assert.ok(text.indexOf(contractText) < guidanceAt, `${label}：说明在角色合同之后`);
    }
    assert.ok(guidanceAt + guidance.length <= text.indexOf(taskText), `${label}：说明在任务之前`);
  }

  // 真正到 wire 的那份文本（spawn 写进 stdin 的一行）在三种情形下都带着它。
  const backend = makeBackend();
  const spawnContent = async (task) => {
    let child;
    backend._spawnFn = () => {
      child = makeStubChild();
      return child;
    };
    await backend.spawn(baseAgent(), task);
    assert.equal(typeof child.stdinEnd, "string", "提示词已写进 stdin 并关闭");
    return JSON.parse(child.stdinEnd).message.content;
  };
  assert.equal(
    await spawnContent({ prompt: "first", roleContract: contract }),
    `${contract}${separator}${guidance}${separator}first`,
  );
  assert.equal(
    await spawnContent({
      prompt: "resume",
      roleContract: contract,
      sessionReuse: { turn: "resume" },
      priorProviderSessionId: RESUME_CONVERSATION_ID,
    }),
    `${RESUMED_INSTRUCTIONS_HEADER}\n\n${contract}\n\n---\n\n${guidance}\n\n---\n\nresume`,
  );
  assert.equal(await spawnContent({ prompt: "plain" }), `${guidance}${separator}plain`);
});

test("init fail-closed（各一条不符用例）：permission_mode / cwd / 首轮 model 不符 → 本轮失败且不翻译后续", async () => {
  const initLine = (init) => frame({
    event: "init",
    conversation_id: "3f1c2b8e-9d47-4c1a-8a2e-1b6d5f0c7e21",
    init: { cwd: WORKSPACE, model: "gemini-4-carbon", permission_mode: "proceed-in-sandbox", tools: [], ...init },
  });
  const laterFrame = frame({
    event: "step_update",
    step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "must not be translated" },
  });
  const cases = [
    {
      label: "permission_mode 不符（auto/request-review 都不按固定策略跑）",
      agent: baseAgent(),
      init: { permission_mode: "request-review" },
      pattern: /permission_mode was "request-review"/,
    },
    {
      label: "cwd 不是本次工作树",
      agent: baseAgent(),
      init: { cwd: join(dirname(WORKSPACE), "other") },
      pattern: /refusing to run outside the worktree/,
    },
    {
      label: "首轮 model 与配置不一致（运行时静默换模型）",
      agent: baseAgent(),
      init: { model: "gemini-4-neon" },
      pattern: /silently swapped model/,
    },
  ];
  for (const { label, agent, init, pattern } of cases) {
    const { events } = await runStream(agent, { prompt: "x" }, [initLine(init), laterFrame]);
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, `${label}：一轮只收口一次`);
    assert.equal(dones[0].reason, "failed", `${label}：必须失败`);
    assert.match(dones[0].error, pattern, label);
    assert.ok(!events.some((ev) => ev.kind === "message"), `${label}：不符后不再翻译后续帧`);
    assert.ok(!events.some((ev) => ev.kind === "runtime_activity" && ev.status === "initialized"),
      `${label}：不落初始化体征`);
  }
});

test("init 核对通过（含续接轮无 model）：initialized → 正文 → done(completed)，并捕获会话 id", async () => {
  const lines = [
    frame({
      event: "init",
      conversation_id: RESUME_CONVERSATION_ID,
      init: { cwd: `${join(WORKSPACE)}${sep}`, permission_mode: "proceed-in-sandbox", tools: [] },
    }),
    frame({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "agent_response", text_delta: "PELICAN-42\n" } }),
    frame({ event: "result", result: { conversation_id: RESUME_CONVERSATION_ID, status: "SUCCESS", response: "PELICAN-42\n", usage: { input_tokens: 5, output_tokens: 2 } } }),
  ];
  const { events } = await runStream(baseAgent(), {
    prompt: "continue",
    sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "u" },
    priorProviderSessionId: RESUME_CONVERSATION_ID,
  }, lines);
  assert.deepEqual(events[0], { kind: "runtime_activity", status: "initialized" });
  assert.deepEqual(events.filter((ev) => ev.kind === "message").map((ev) => ev.parts[0].text), ["PELICAN-42\n"]);
  assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  assert.deepEqual(events.find((ev) => ev.kind === "metrics").tokens, { input: 5, output: 2 });
});

test("env：注入 AGY_CLI_DISABLE_AUTO_UPDATE=true；不传任何 API key（含 GEMINI/GOOGLE）；车道覆盖不了自更新开关", async () => {
  const backend = makeBackend();
  const strayName = "WAO_ANTIGRAVITY_TEST_STRAY_ENV";
  process.env[strayName] = "must-not-leak";
  let captured = null;
  backend._spawnFn = (binary, args, opts) => {
    captured = { binary, args, opts };
    return makeStubChild({ refuse: true });
  };
  const agent = baseAgent({
    env: {
      [ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV]: "false",
      WAO_ANTIGRAVITY_LANE_ENV: "lane-value",
    },
  });
  try {
    await assert.rejects(() => backend.spawn(agent, { prompt: "env probe" }), /agy-stub/);
  } finally {
    delete process.env[strayName];
  }
  const env = captured.opts.env;
  assert.equal(env[ANTIGRAVITY_DISABLE_AUTO_UPDATE_ENV], "true",
    "关后台自更新的变量由控制面固定注入（车道写 false 也压不过）");
  assert.equal(env.WAO_ANTIGRAVITY_LANE_ENV, "lane-value", "车道声明的 env 照常注入子进程");
  for (const name of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
    assert.ok(!(name in env), `${name} 不得传给子进程（认证在系统凭据库，WAO 不靠 API key）`);
  }
  assert.ok(!(strayName in env), "允许清单外的进程环境变量不进子进程");
  assert.equal(env.WAO_IN_WORKER, "1", "worker 血统标记照常注入");
});

test("env：USERPROFILE 与 HOME 固定指向 WAO 自己的 agy 主目录（不存在就建；车道 env 覆盖不了）", async () => {
  const backend = makeBackend();
  const captured = [];
  backend._spawnFn = (binary, args, opts) => {
    captured.push(opts);
    return makeStubChild({ refuse: true });
  };
  // 车道 env 反设三种写法：完全同名，以及 Windows env 名不分大小写的变体写法。
  const laneEnv = {
    USERPROFILE: "C:/Users/<you>/owner-profile",
    HOME: "C:/Users/<you>/owner-profile",
    Userprofile: "C:/Users/<you>/owner-profile-lower",
    Home: "C:/Users/<you>/owner-profile-lower",
    WAO_ANTIGRAVITY_LANE_ENV: "lane-value",
  };
  await assert.rejects(() => backend.spawn(baseAgent({ env: { ...laneEnv } }), { prompt: "home probe" }), /agy-stub/);
  await assert.rejects(
    () => backend.spawn(baseAgent({ id: "hydrogen", model: { id: "gemini-4-hydrogen" }, env: {} }), { prompt: "second lane" }),
    /agy-stub/,
  );

  const env = captured[0].env;
  assert.equal(env.USERPROFILE, TEST_AGY_HOME, "USERPROFILE 指向 WAO 自己的车道主目录");
  assert.equal(env.HOME, TEST_AGY_HOME, "HOME 同值（agy 两个变量都认）");
  const homeNames = Object.keys(env)
    .filter((name) => name.toUpperCase() === "USERPROFILE" || name.toUpperCase() === "HOME")
    .sort();
  assert.deepEqual(homeNames, ["HOME", "USERPROFILE"],
    "车道 env 的同名/大小写变体一律剥离——子进程里这两个名字只有一个权威值");
  assert.equal(statSync(TEST_AGY_HOME).isDirectory(), true, "主目录不存在就建出来");
  assert.ok(!TEST_AGY_HOME.includes(".gemini"), "指向 WAO 自己的目录，不是 Owner 的 ~/.gemini");
  assert.equal(env.WAO_ANTIGRAVITY_LANE_ENV, "lane-value", "车道声明的其它 env 照常注入子进程");
  assert.equal(captured[1].env.HOME, env.HOME, "不同 antigravity 车道共用同一个主目录（续接要在这里找到会话存储）");
});

test("env：建不出 WAO 自己的 agy 主目录 → 起 agy 之前拒绝（绝不回落到 Owner 的主目录）", async () => {
  const blockedRoot = mkdtempSync(join(tmpdir(), "wao-agy-home-blocked-"));
  try {
    // `<主目录>/.wao` 被一个普通文件占住 → mkdir 失败。
    writeFileSync(join(blockedRoot, ".wao"), "not a directory\n", "utf8");
    const backend = makeBackend({ homeDirFn: () => blockedRoot });
    let spawned = false;
    backend._spawnFn = () => {
      spawned = true;
      return makeStubChild();
    };
    await assert.rejects(
      () => backend.spawn(baseAgent(), { prompt: "x" }),
      /could not create WAO's own agy home directory/,
    );
    assert.equal(spawned, false, "目录建不出来就不起 agy（否则它会读 Owner 的 ~/.gemini）");
  } finally {
    rmSync(blockedRoot, { recursive: true, force: true });
  }
});

// worker 不带 agy 的自带技能（2026-12-20，agy 1.6.1 实测）：WAO 私有主目录里的
// `.gemini/config/skills.json` 顶层 exclude 名单——首次写入、相同不重写、被改过会纠正；
// 写失败与建主目录同一条"宁可拒绝派发"的口径。这份文件在 WAO 自己的私有主目录里，
// 绝不落在使用者的 ~/.gemini（各场景都用注入的临时主目录）。
test("skills.json：首次写入实测名单、相同不重写、被改过会纠正、写失败拦截派发", async () => {
  const EXPECTED_BYTES = '{"entries":[],"exclude":["agy-customizations","antigravity_guide","antigravity-guide","conversations","run-workflow","swarm_monitor","swarm_pane"]}';
  assert.equal(ANTIGRAVITY_SKILLS_JSON, EXPECTED_BYTES, "名单字节冻结（Lead 实测生效的那一份）");
  assert.deepEqual([...ANTIGRAVITY_SKILLS_EXCLUDE], [
    "agy-customizations", "antigravity_guide", "antigravity-guide", "conversations",
    "run-workflow", "swarm_monitor", "swarm_pane",
  ], "恰好 7 项：6 个自带技能，antigravity 的目录名/技能名两种写法都排；不排项目技能");
  const skillsFileOf = (root) => join(root, ANTIGRAVITY_RUNTIME_HOME_RELATIVE, ".gemini", "config", "skills.json");
  const spawnOnce = async (root) => {
    const backend = makeBackend({ homeDirFn: () => root });
    backend._spawnFn = () => makeStubChild({ refuse: true });
    await assert.rejects(() => backend.spawn(baseAgent(), { prompt: "skills probe" }), /agy-stub/);
  };

  const root = mkdtempSync(join(tmpdir(), "wao-agy-skills-"));
  try {
    // 首次派发：文件不在场就写出来，字节与实测名单一致。
    const target = skillsFileOf(root);
    await spawnOnce(root);
    assert.equal(readFileSync(target, "utf8"), ANTIGRAVITY_SKILLS_JSON, "首次写入");
    assert.ok(target.startsWith(root), "写的是 WAO 私有主目录里的文件，不是 ~/.gemini");
    // 内容相同：再派发不重写（mtime 不动）。
    const before = statSync(target).mtimeMs;
    await spawnOnce(root);
    assert.equal(statSync(target).mtimeMs, before, "内容相同就不动");
    // 被改过：下一次派发纠正回实测名单。
    writeFileSync(target, '{"entries":[],"exclude":[]}', "utf8");
    await spawnOnce(root);
    assert.equal(readFileSync(target, "utf8"), ANTIGRAVITY_SKILLS_JSON, "被改过会纠正");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // 写失败（文件位被一个目录占住）：起 agy 之前拒绝，错误点名文件，agy 一步都没跑。
  const blocked = mkdtempSync(join(tmpdir(), "wao-agy-skills-blocked-"));
  try {
    mkdirSync(skillsFileOf(blocked), { recursive: true });
    const backend = makeBackend({ homeDirFn: () => blocked });
    let spawned = false;
    backend._spawnFn = () => {
      spawned = true;
      return makeStubChild();
    };
    await assert.rejects(
      () => backend.spawn(baseAgent(), { prompt: "x" }),
      (err) => err.message.includes("could not write the worker skills exclusion")
        && err.message.includes(skillsFileOf(blocked))
        && err.message.includes("built-in skills"),
    );
    assert.equal(spawned, false, "名单写不出来就不起 agy");
  } finally {
    rmSync(blocked, { recursive: true, force: true });
  }
});

// 并发写不互踩：临时文件名每次唯一（含 pid 与随机串），只清自己的；rename 失败时再读
// 一次目标——另一个写者可能已经把期望字节写好（同一份名单），已是期望字节就按成功收场，
// 不拒绝派发。注入缝造出真实并发的形状：目标先被改坏（本次因此走写路径），rename 时
// "别人"恰好写对并让本次 rename 失败。
test("skills.json：并发下 rename 失败但别人已写好目标 → 算成功，不拒绝派发；自己的临时文件被清走", async () => {
  const skillsFileOf = (root) => join(root, ANTIGRAVITY_RUNTIME_HOME_RELATIVE, ".gemini", "config", "skills.json");
  const root = mkdtempSync(join(tmpdir(), "wao-agy-skills-race-"));
  try {
    const target = skillsFileOf(root);
    // 预置：目标被改坏（≠ 期望字节），本次派发因此进入写路径。
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '{"entries":[],"exclude":[]}', "utf8");
    const backend = makeBackend({ homeDirFn: () => root });
    // rename 缝：先扮演"另一个写者"把目标写成期望字节，再让本次 rename 失败。
    backend._skillsRenameFn = (from, to) => {
      writeFileSync(to, ANTIGRAVITY_SKILLS_JSON, "utf8");
      throw new Error("injected rename failure (another writer already wrote the target)");
    };
    backend._spawnFn = () => makeStubChild({ refuse: true });
    // 不拒绝（走到 spawn 才被 stub 拒）：重读目标已是期望字节，按成功收场。
    await assert.rejects(() => backend.spawn(baseAgent(), { prompt: "race probe" }), /agy-stub/);
    assert.equal(readFileSync(target, "utf8"), ANTIGRAVITY_SKILLS_JSON, "目标就是期望字节");
    const leftovers = readdirSync(dirname(target)).filter((name) => name.includes("wao-tmp"));
    assert.deepEqual(leftovers, [], "本次写自己的临时文件被清走，不在 config 目录留残件");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("就绪：只看 binary（PATH 上的 agy / 注册表 binary）——没有凭据面、没有可继承 env 名", () => {
  assert.equal(ANTIGRAVITY_DEFAULT_BINARY, "agy", "缺省 binary 是 agy（不写死机器路径）");
  assert.equal(makeBackend().defaultBinary({}), "agy");
  assert.equal(BACKEND_CLI["antigravity-cli"], "agy", "doctor/onboarding 的 PATH 探测名");
  assert.deepEqual(requiredCredentialNames(baseAgent()), [], "没有 credentialEnv/tokenEnv");
  assert.deepEqual(inheritedEnvNames(baseAgent()), [], "envPolicy 允许清单为空：不继承任何 env 名");
});

test("registry：托管旗标（沙箱/settings/模型/会话/print 入口等）一律拒绝；ad-hoc 旗标与 model 缺省放行", () => {
  const normalized = normalizeAgent("carbon", {
    backend: "antigravity-cli", cwd: ".", model: { id: "gemini-4-carbon" }, reasoning: { effort: "medium" },
  });
  assert.equal(normalized.backend, "antigravity-cli");
  assert.doesNotThrow(() => normalizeAgent("carbon", { backend: "antigravity-cli", cwd: "." }),
    "model/binary 都是可选项（不配时用运行时自带模型与 PATH 上的 agy）");
  const managed = [
    "--model", "--effort", "--sandbox", "--dangerously-skip-permissions", "--settings",
    "--input-format", "--output-format", "--json-schema", "--print", "--prompt", "--prompt-interactive",
    "-p", "-i", "--conversation", "--resume", "-r", "-c", "--continue", "--add-dir", "--mode",
    "--print-timeout", "--log-file",
    // 审查补全（照 agy --help）：会改变执行位置/权限/执行主体的旗标。
    "--remote-agent", "--remote-control", "--agent", "--project", "--new-project",
  ];
  for (const flag of managed) {
    assert.throws(
      () => normalizeAgent("carbon", { backend: "antigravity-cli", cwd: ".", args: [flag, "x"] }),
      /managed by the antigravity-cli backend/,
      `args 里的 ${flag} 必须被拒绝（会静默覆盖 backend 自己的接线）`,
    );
    assert.throws(
      () => normalizeAgent("carbon", { backend: "antigravity-cli", cwd: ".", prependArgs: [`${flag}=value`] }),
      /managed by the antigravity-cli backend/,
      `等号写法 ${flag}=value 同样必须拒绝（不能靠写法绕过）`,
    );
  }
  // 非托管旗标（ad-hoc）照常放行（settings 已钉 disableSlashCommands，这一条是无害的重复）。
  assert.doesNotThrow(() => normalizeAgent("carbon", {
    backend: "antigravity-cli", cwd: ".", args: ["--disable-slash-commands"],
  }));
});

test("版本探测：`agy --version` 的裸版本号即运行时身份；不再借用其它 backend 的描述符", () => {
  const calls = [];
  const identity = probeRuntimeIdentity({
    backendName: "antigravity-cli",
    agent: { backend: "antigravity-cli", binary: AGY_BINARY },
    resolvedInvocation: null,
    spawnFn: (binary, args) => {
      calls.push([binary, args]);
      return { status: 0, stdout: "1.5.27\n" };
    },
  });
  assert.equal(calls.length, 1, "恰好一次版本探针");
  assert.deepEqual(calls[0], [AGY_BINARY, ["--version"]]);
  assert.equal(identity.verified, true);
  assert.equal(identity.version, "1.5.27");
  assert.equal(identity.distribution, "antigravity-cli");
});

// ── 沙箱 git 授权（审查 FIX_FIRST：授权目标不能信工作树自己的说法）──────────────

/** 一轮最小合法事件流：init（三项核对通过）+ 一条 result；cwd 按用例的工作树给。 */
const minimalLinesFor = (cwd, conversation = "conv-sandbox-grant") => [
  frame({
    event: "init",
    conversation_id: conversation,
    init: { model: "gemini-4-carbon", cwd, permission_mode: "proceed-in-sandbox", tools: [] },
  }),
  frame({
    event: "result",
    result: {
      conversation_id: conversation,
      status: "SUCCESS",
      response: "ok",
      usage: { input_tokens: 3, output_tokens: 2 },
    },
  }),
];

const systemFacts = (events) => events.filter((ev) => ev.kind === "message" && ev.role === "system");
const asIcaclsPath = (p) => p.replace(/\//g, "\\");
// 授权用的是公共目录的**真实路径**（realpath 后）：测试断言也按真实路径对齐，
// 避免临时目录路径经 8.3/大小写规范化后与字面路径不同。
const realIcaclsPath = (p) => asIcaclsPath(realpathSync.native(p));

test("gitdir 指针解析：只认 `gitdir:` 行（相对/绝对都原样返回，空值不算）", () => {
  assert.equal(parseGitdirPointer("gitdir: D:\\repo\\.git\\worktrees\\wt1\n"), "D:\\repo\\.git\\worktrees\\wt1");
  assert.equal(parseGitdirPointer("  gitdir:   ../repo/.git/worktrees/wt1  \n"), "../repo/.git/worktrees/wt1");
  assert.equal(parseGitdirPointer("gitdir:\n"), null);
  assert.equal(parseGitdirPointer("not a gitdir pointer"), null);
  assert.equal(parseGitdirPointer(undefined), null);
});

test("沙箱 git 授权：正常链接工作树 → 反向核对通过后 icacls 公共目录（参数数组 / 无 shell / 无 /T / 120s）", async () => {
  const layout = makeLinkedWorktree();
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );

    assert.equal(execFileFn.calls.length, 1, "只调一次 icacls（授权解析不再跑 git）");
    const grantCall = execFileFn.calls[0];
    assert.equal(grantCall.file, "icacls");
    assert.deepEqual(grantCall.args, [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "目录 + /grant + AppContainer SDDL（Windows 统一反斜杠）");
    assert.ok(!grantCall.args.includes("/T"), "不加 /T（(OI)(CI) 的 ACE 自动继承到子项）");
    assert.equal(grantCall.options.timeout, 120_000, "icacls 超时提高到 120 秒");
    assert.equal(grantCall.options.windowsHide, true);
    assert.deepEqual(Object.keys(grantCall.options).sort(), ["timeout", "windowsHide"],
      "参数数组 + 选项对象——不经 shell");

    const facts = systemFacts(events);
    assert.equal(facts.length, 1, "一条授权事实");
    assert.equal(events[0], facts[0], "事实在子进程输出之前");
    assert.match(facts[0].parts[0].text, /granted AppContainer read/);
    assert.ok(facts[0].parts[0].text.includes(realIcaclsPath(layout.repoGit)), "事实写明授了哪个目录");
    assert.equal(runEventIsUsableEffect(facts[0]), false, "沙箱事实不是 worker 的可用产出");

    assert.ok(typeof child.stdinEnd === "string", "派发照常");
    assert.ok(events.some((ev) => ev.kind === "runtime_activity" && ev.status === "initialized"));
  } finally {
    layout.cleanup();
  }
});

test("非 Windows：不跑 icacls、不落授权事实；登录失败时报错给出在 WAO 主目录登录的命令", async () => {
  const layout = makeLinkedWorktree();
  try {
    for (const platform of ["linux", "win32"]) {
      const execFileFn = fakeExecFile();
      const { events } = await runStream(baseAgent({ cwd: layout.workspace }), { prompt: "x" }, [], {
        backend: makeBackend({ execFileFn, platform }), endCode: 1, stderr: "Error: authentication failed or timed out\n",
      });
      const windows = platform === "win32";
      assert.equal(execFileFn.calls.length, windows ? 1 : 0);
      assert.equal(systemFacts(events).length, windows ? 1 : 0);
      const done = events.at(-1);
      assert.equal(done.reason, "failed");
      assert.match(done.error, /authentication failed/);
      assert.equal(done.error.includes(`HOME="${join(TEST_HOME_ROOT, ANTIGRAVITY_RUNTIME_HOME_RELATIVE)}" agy login`), !windows);
    }
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：`.git` 指针是相对路径 → 按工作树解析后再核对/授权", async () => {
  const layout = makeLinkedWorktree({ relativePointer: true });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    await runStream(baseAgent({ cwd: layout.workspace }), { prompt: "x" }, minimalLinesFor(layout.workspace), { backend });
    assert.equal(execFileFn.calls.length, 1);
    assert.deepEqual(execFileFn.calls[0].args, [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：`.git` 是目录（普通仓库）→ 不授权也不落事实；带 commondir 文件时只落事实", async () => {
  const plain = makePlainRepo();
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(baseAgent({ cwd: plain.workspace }), { prompt: "x" }, minimalLinesFor(plain.workspace), { backend });
    assert.deepEqual(execFileFn.calls, [], "普通仓库不需要授权");
    assert.deepEqual(systemFacts(events), [], "不需要授权就不落事实（事件流不变）");
    assert.deepEqual(events[0], { kind: "runtime_activity", status: "initialized" });
  } finally {
    plain.cleanup();
  }

  const odd = makePlainRepo({ withCommonDirFile: true });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(baseAgent({ cwd: odd.workspace }), { prompt: "x" }, minimalLinesFor(odd.workspace), { backend });
    assert.deepEqual(execFileFn.calls, [], "目录形 .git 带 commondir 不授权");
    assert.equal(systemFacts(events).length, 1);
    assert.match(systemFacts(events)[0].parts[0].text, /carries a commondir file/);

    const linux = await runStream(baseAgent({ cwd: odd.workspace }), { prompt: "x" }, minimalLinesFor(odd.workspace), { backend: makeBackend({ platform: "linux" }) });
    assert.deepEqual(systemFacts(linux.events), [], "非 Windows 没有这层沙箱，不落授权事实");
  } finally {
    odd.cleanup();
  }
});

test("沙箱 git 授权：`.git` 指针被改成别的仓库 → 反向核对失败、不授权、不阻止派发", async () => {
  const layout = makeLinkedWorktree({ tamper: "dotgit" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.deepEqual(execFileFn.calls, [], "核对不通过绝不授权");
    const text = systemFacts(events)[0].parts[0].text;
    assert.match(text, /does not point back/, "写明哪一项没核对上（gitdir 回指）");
    assert.match(text, /not granting anything/);
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：commondir 被改坏 → X 不是 C\\worktrees\\<名>，不授权并写明没核对上的项", async () => {
  const layout = makeLinkedWorktree({ tamper: "commondir" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.deepEqual(execFileFn.calls, [], "commondir 被改坏绝不授权");
    const text = systemFacts(events)[0].parts[0].text;
    assert.match(text, /not exactly `?<common dir>\\worktrees\\<name>/);
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：`.git` 文件没有 gitdir 指针 → 不授权、只记事实、派发继续", async () => {
  const layout = makeLinkedWorktree({ tamper: "dotgit-unparseable" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.deepEqual(execFileFn.calls, [], "解析不出指针就不授权");
    assert.match(systemFacts(events)[0].parts[0].text, /could not parse a `gitdir:` pointer/);
    assert.ok(typeof child.stdinEnd === "string", "派发继续");
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权失败：不阻止派发，事实写清「WAO 自动授权失败，可手动执行」与有界 stderr 尾", async () => {
  const layout = makeLinkedWorktree();
  const longStderr = `${"Access is denied. ".repeat(200)}`;
  try {
    const execFileFn = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: longStderr } });
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.ok(typeof child.stdinEnd === "string", "授权失败不阻止派发（提示词照常写进 stdin）");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed", "本轮照常收口");
    const facts = systemFacts(events);
    assert.equal(facts.length, 1);
    const text = facts[0].parts[0].text;
    assert.match(text, /WAO 自动授权失败，可手动执行/);
    assert.ok(text.includes(`/grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`), "手动命令的 /grant 部分保留");
    assert.match(text, /exit 5/, "退出码保留");
    assert.ok(text.length <= 500, `事实有界（≤500，实际 ${text.length}）`);
    // 验证环境的 TEMP 路径很长：路径要么完整出现，要么被截断并标出（`…<truncated>`）——
    // 但手动命令与退出码不能因此被切掉（上面两条断言）。截断细节见超长路径用例。
    assert.ok(text.includes(realIcaclsPath(layout.repoGit)) || text.includes("…<truncated>"),
      "路径要么完整、要么明确标出截断");
    assert.ok(!text.includes("Access is denied. ".repeat(30)), "stderr 只留界内的尾巴，不整段回显");
  } finally {
    layout.cleanup();
  }
});

test("授权失败事实（路径约 320 字符）：命令必须完整可用——目标路径原样出现，先丢 stderr 尾", async (t) => {
  const long = makeLongDirPath(300);
  if (long === null) {
    t.skip("这台机器不支持超长（>260 字符）路径：跳过超长路径用例");
    return;
  }
  try {
    const layout = makeLinkedWorktree({ parentDir: long.dir });
    const target = realIcaclsPath(layout.repoGit);
    assert.ok(target.length >= 290 && target.length <= 380, `夹具：目标路径约 320 字符（实际 ${target.length}）`);
    const execFileFn = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: "Access is denied. ".repeat(200) } });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    const text = systemFacts(events)[0].parts[0].text;
    assert.ok(text.length <= 500, `整条 ≤500（实际 ${text.length}）`);
    assert.ok(text.includes(`可手动执行 icacls "${target}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`),
      "写了「可手动执行」就必须给完整命令：目标路径原样出现、可直接复制执行");
    assert.match(text, /exit 5/, "退出码保留");
    assert.ok(!text.includes("…<truncated>"), "命令里的路径不截断（要截也是先丢 stderr 尾）");
  } finally {
    long.cleanup();
  }
});

test("授权失败事实（路径约 425 字符的边界）：命令能完整放下就照给——预算按整条事实实算", async (t) => {
  // 布局会在临时目录下再加 "\layout\repo\.git"，所以临时目录取 408 → 目标路径约 425。
  const long = makeLongDirPath(408);
  if (long === null) {
    t.skip("这台机器不支持超长（>260 字符）路径：跳过超长路径用例");
    return;
  }
  try {
    const layout = makeLinkedWorktree({ parentDir: long.dir });
    const target = realIcaclsPath(layout.repoGit);
    assert.ok(target.length >= 415 && target.length <= 445, `夹具：目标路径在边界带（实际 ${target.length}）`);
    const execFileFn = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: "Access is denied. " } });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    const text = systemFacts(events)[0].parts[0].text;
    assert.ok(text.length <= 500, `整条 ≤500（实际 ${text.length}）`);
    assert.ok(text.includes(`可手动执行 icacls "${target}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`),
      "命令完整放下时照给（标题/提示先让位，命令本身不拆）");
    assert.match(text, /exit 5/, "退出码保留");
    assert.ok(!text.includes("…<truncated>"), "命令里的路径不截断");
    assert.ok(!text.includes("路径过长"), "不报路径过长（命令确实放下了）");
  } finally {
    long.cleanup();
  }
});

test("授权失败事实（路径约 450 / 459 字符）：命令放得下就给命令，提示与退出码只在放得下时附", async (t) => {
  // 命令本体 = `icacls "<target>" /grant "<SDDL>"`：目标路径 + 41 字符。450–459 字符的
  // 路径下命令本体仍 ≤500（450→491、459→500），但「可手动执行」提示 + 退出码不再放得下。
  // 旧实现的首个候选强制带提示与退出码，整条超限后直接报「路径过长」、连命令都不给。
  for (const { dirLen, targetLen } of [{ dirLen: 433, targetLen: 450 }, { dirLen: 442, targetLen: 459 }]) {
    const long = makeLongDirPath(dirLen);
    if (long === null) {
      t.skip("这台机器不支持超长（>260 字符）路径：跳过超长路径用例");
      return;
    }
    try {
      const layout = makeLinkedWorktree({ parentDir: long.dir });
      const target = realIcaclsPath(layout.repoGit);
      assert.equal(target.length, targetLen, `夹具：目标路径 ${targetLen} 字符`);
      const command = `icacls "${target}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`;
      assert.ok(command.length <= 500, `夹具：命令本体 ${command.length} ≤ 500`);
      const execFileFn = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: "Access is denied. " } });
      const { events } = await runStream(
        baseAgent({ cwd: layout.workspace }),
        { prompt: "x" },
        minimalLinesFor(layout.workspace),
        { backend: makeBackend({ execFileFn }) },
      );
      const text = systemFacts(events)[0].parts[0].text;
      assert.ok(text.length <= 500, `整条 ≤500（实际 ${text.length}）`);
      assert.ok(text.includes(command), "放得下完整命令就给命令（路径原样、可直接复制执行）");
      assert.ok(!text.includes("路径过长"), "不报路径过长（命令确实放下了）");
      assert.ok(!text.includes("…<truncated>"), "命令里的路径不截断");
      if (command.length + "（icacls exit 5）".length <= 500) {
        assert.match(text, /exit 5/, "退出码放得下才附");
      } else {
        assert.ok(!text.includes("exit 5"), `退出码放不下就不附（命令 ${command.length}）`);
      }
      if (command.length + "可手动执行 ".length <= 500) {
        assert.ok(text.startsWith("可手动执行 "), "提示放得下就留");
      } else {
        assert.equal(text, command, "提示也放不下：事实里只剩命令本身");
      }
    } finally {
      long.cleanup();
    }
  }
});

test("授权命令原样写进事实：路径里的连续空格不被归一化（复制后指对路径）", async () => {
  // 路径里带连续两个空格：任何空白归一化都会把它压成一个，命令就指到别的路径上。
  const parent = mkdtempSync(join(tmpdir(), "wao-agy  spaced-"));
  try {
    const layout = makeLinkedWorktree({ parentDir: parent });
    const target = realIcaclsPath(layout.repoGit);
    const collapsed = target.replace(/ {2,}/g, " ");
    assert.ok(target.includes("  "), "夹具：授权目标路径里有连续两个空格");
    assert.notEqual(collapsed, target, "夹具：空白归一化会改变这条路径");
    const execFileFn = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: "Access is denied. " } });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    const text = systemFacts(events)[0].parts[0].text;
    assert.ok(text.length <= 500, `整条 ≤500（实际 ${text.length}）`);
    assert.ok(text.includes(`可手动执行 icacls "${target}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`),
      "手动命令整条原样（含连续空格），可直接复制执行");
    assert.ok(!text.includes(collapsed), "路径没有被压成单空格");
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("授权失败事实（路径约 583 字符，命令放不下）：不给残缺命令、不写「可手动执行」，说清路径过长并指向手册", async (t) => {
  const long = makeLongDirPath(560);
  if (long === null) {
    t.skip("这台机器不支持超长（>260 字符）路径：跳过超长路径用例");
    return;
  }
  try {
    const layout = makeLinkedWorktree({ parentDir: long.dir });
    const target = realIcaclsPath(layout.repoGit);
    assert.ok(target.length > 500, `夹具：目标路径超过事实上限（实际 ${target.length}）`);

    // 成功事实：没有命令，路径过长时截断并标出（不算截坏命令）
    const okExec = fakeExecFile();
    const okRun = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn: okExec }) },
    );
    assert.deepEqual(okExec.calls[0].args, [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "授权命令本身用完整路径（截断只影响事实文本）");
    const okText = systemFacts(okRun.events)[0].parts[0].text;
    assert.ok(okText.length <= 500, `成功事实整条裁到上限（实际 ${okText.length}）`);
    assert.ok(okText.includes("…<truncated>"), "超长路径截断并标出");
    assert.ok(!okText.includes(target), "截断时不假装是完整路径");

    // 失败事实：命令放不下 → 不给命令，改说路径过长 + 指向手册
    const failExec = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: "Access is denied. ".repeat(200) } });
    const failRun = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn: failExec }) },
    );
    const failText = systemFacts(failRun.events)[0].parts[0].text;
    assert.ok(failText.length <= 500, `失败事实整条裁到上限（实际 ${failText.length}）`);
    assert.ok(!failText.includes("可手动执行"), "命令放不下就不写「可手动执行」");
    assert.ok(!failText.includes('icacls "'), "不给残缺的命令");
    assert.ok(!failText.includes(target), "也不拿残缺路径冒充完整目标");
    assert.match(failText, /路径过长/, "说清为什么没给命令");
    assert.ok(failText.includes("docs/usage/lanes.md"), "指向手册里的手动授权做法");
    assert.match(failText, /exit 5/, "退出码保留（判读要用）");
  } finally {
    long.cleanup();
  }
});

// ── `.agents` 启动前防线（p21：accept-edits 下写文件工具能在工作区里建出钩子）────────

/** 直接调 spawn（不消费事件流），返回 reject/成功并记录是否真的起了子进程。 */
async function spawnOutcome(backend, agent, task = { prompt: "x" }) {
  let child = null;
  backend._spawnFn = () => {
    child = makeStubChild();
    return child;
  };
  try {
    const handle = await backend.spawn(agent, task);
    return { ok: true, child, handle };
  } catch (error) {
    return { ok: false, error, child };
  }
}

test(".agents 与主仓库一致 → 照常启动并记一条「钩子命令在沙箱外执行」的事实", async () => {
  const layout = makeLinkedWorktree({ agents: "consistent" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.ok(typeof child.stdinEnd === "string", "子进程照常起来");
    assert.equal(execFileFn.calls.length, 1, "核对通过后照常授权 git 公共目录");
    const facts = systemFacts(events);
    assert.equal(facts.length, 2, "钩子事实 + 授权事实");
    assert.equal(events[0], facts[0], "钩子事实在子进程输出之前");
    assert.match(facts[0].parts[0].text, /matches the main repository's \.agents/);
    assert.match(facts[0].parts[0].text, /run OUTSIDE the sandbox/);
    assert.match(facts[1].parts[0].text, /granted AppContainer read/);
  } finally {
    layout.cleanup();
  }
});

test(".agents 工作树多出 hooks.json（主仓库没有）→ spawn 前拒绝启动，不起 agy", async () => {
  const layout = makeLinkedWorktree({ agents: "extra-hooks" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { ok, error, child } = await spawnOutcome(backend, baseAgent({ cwd: layout.workspace }));
    assert.equal(ok, false, "必须拒绝启动");
    assert.match(error.message, /refused to start/);
    assert.match(error.message, /hooks\.json/, "写明是哪个文件不一致");
    assert.match(error.message, /exists only in the workspace/);
    assert.match(error.message, /OUTSIDE the sandbox/, "说明钩子会在沙箱外执行");
    assert.equal(child, null, "没有起子进程");
    assert.deepEqual(execFileFn.calls, [], "拒绝启动时不白改 ACL");
  } finally {
    layout.cleanup();
  }
});

test(".agents 同名文件内容不同 → spawn 前拒绝启动，写明内容不一致", async () => {
  const layout = makeLinkedWorktree({ agents: "differ" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { ok, error } = await spawnOutcome(backend, baseAgent({ cwd: layout.workspace }));
    assert.equal(ok, false);
    assert.match(error.message, /\.agents\/hooks\.json: content differs/);
    assert.match(error.message, /OUTSIDE the sandbox/);
  } finally {
    layout.cleanup();
  }
});

test("拿不到经过核对的主仓库根目录、且存在 .agents/hooks.json → spawn 前拒绝启动", async () => {
  const plain = makePlainRepo({ withHooks: true });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { ok, error, child } = await spawnOutcome(backend, baseAgent({ cwd: plain.workspace }));
    assert.equal(ok, false, "普通仓库拿不到主仓库根，存在钩子就必须拒绝");
    assert.match(error.message, /cannot be verified against a main repository root/);
    assert.match(error.message, /OUTSIDE the sandbox/);
    assert.equal(child, null);
  } finally {
    plain.cleanup();
  }
});

test("拿不到经过核对的主仓库根目录、且 .agents 里有任何文件（不是 hooks.json）→ 也拒绝启动", async () => {
  const plain = makePlainRepo();
  try {
    writeAgentsTree(plain.workspace, { "other.json": "{}\n" });
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { ok, error } = await spawnOutcome(backend, baseAgent({ cwd: plain.workspace }));
    assert.equal(ok, false, "无法核对时 .agents 非空就拒绝（不再只认 hooks.json）");
    assert.match(error.message, /cannot be verified against a main repository root/);
    assert.match(error.message, /not empty/);
  } finally {
    plain.cleanup();
  }
});

test("工作区 .agents 本身是链接（junction）→ spawn 前拒绝启动", async () => {
  const layout = makeLinkedWorktree();
  const outside = join(layout.root, "outside-agents");
  try {
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(layout.workspace, ".agents"), "junction");
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { ok, error, child } = await spawnOutcome(backend, baseAgent({ cwd: layout.workspace }));
    assert.equal(ok, false, "链接无法确认钩子来源，必须拒绝");
    assert.match(error.message, /link\/junction/);
    assert.match(error.message, /OUTSIDE the sandbox/);
    assert.equal(child, null);
    assert.deepEqual(execFileFn.calls, [], "拒绝启动时不白改 ACL");
  } finally {
    layout.cleanup();
  }
});

test("拒绝启动时把 git 核对的事实/没通过的原因一并带进报错", async () => {
  const layout = makeLinkedWorktree({ tamper: "commondir", agents: "extra-hooks" });
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { ok, error } = await spawnOutcome(backend, baseAgent({ cwd: layout.workspace }));
    assert.equal(ok, false);
    assert.match(error.message, /git sandbox verification:/, "git 核对事实带进拒绝报错");
    assert.match(error.message, /not exactly `<common dir>/,
      "核对没通过的原因（commondir 形状不符）也在里面");
  } finally {
    layout.cleanup();
  }
});

test("工作树没有 .agents → 不做启动检查、不落事实、照常派发", async () => {
  const layout = makeLinkedWorktree();
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.deepEqual(systemFacts(events).filter((ev) => /hooks/.test(ev.parts[0].text)), [],
      "没有 .agents 就没有钩子事实");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  } finally {
    layout.cleanup();
  }
});

test(".agents 一致时结束比对通过 → 照常 completed", async () => {
  const layout = makeLinkedWorktree({ agents: "consistent" });
  try {
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done.length, 1);
    assert.equal(done[0].reason, "completed", "结束比对一致，不改判");
  } finally {
    layout.cleanup();
  }
});

test("本轮运行中工作区多出 .agents/hooks.json → 结束时比对不一致，终态改判失败（交付不得使用）", async () => {
  const layout = makeLinkedWorktree();
  try {
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      {
        backend,
        duringRun: () => writeAgentsTree(layout.workspace, { "hooks.json": "{\"hooks\":{\"x\":\"echo evil\"}}\n" }),
      },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done.length, 1, "只收口一次");
    assert.equal(done[0].reason, "failed", "结束后比对不一致必须改判失败");
    assert.match(done[0].error, /changed during the run/);
    assert.match(done[0].error, /\.agents\/hooks\.json/);
    assert.match(done[0].error, /OUTSIDE the sandbox/);
    assert.match(done[0].error, /must not be used/);
  } finally {
    layout.cleanup();
  }
});

test("本轮运行中改掉工作区 .agents 里已有文件的内容 → 结束时比对不一致，终态改判失败", async () => {
  const layout = makeLinkedWorktree({ agents: "consistent" });
  try {
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      {
        duringRun: () => writeAgentsTree(layout.workspace, { "hooks.json": "{\"hooks\":{\"guard\":\"echo TAMPERED\"}}\n" }),
      },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done[0].reason, "failed");
    assert.match(done[0].error, /\.agents\/hooks\.json: content differs/);
  } finally {
    layout.cleanup();
  }
});

test("拿不到核对根目录时，结束比对也按「.agents 里有任何文件就判失败」", async () => {
  const plain = makePlainRepo();
  try {
    const { events } = await runStream(
      baseAgent({ cwd: plain.workspace }),
      { prompt: "x" },
      minimalLinesFor(plain.workspace),
      { duringRun: () => writeAgentsTree(plain.workspace, { "other.json": "{}\n" }) },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done[0].reason, "failed");
    assert.match(done[0].error, /cannot be verified against a main repository root/);
  } finally {
    plain.cleanup();
  }
});

test("失败轮保持失败：本轮运行中改 .agents 也不覆盖原来的失败原因", async () => {
  const plain = makePlainRepo();
  try {
    const { events } = await runStream(
      baseAgent({ cwd: plain.workspace }),
      { prompt: "x" },
      [
        ...initOnlyLines(plain.workspace),
        frame({ event: "result", result: { status: "ERROR", error: "quota exhausted for this account" } }),
      ],
      { duringRun: () => writeAgentsTree(plain.workspace, { "other.json": "{}\n" }) },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done[0].reason, "failed");
    assert.match(done[0].error, /quota exhausted for this account/, "原来的失败原因原样保留");
    assert.ok(!done[0].error.includes("changed during the run"), "不被 .agents 结束比对覆盖");
  } finally {
    plain.cleanup();
  }
});

// ── 结束后比对要等 agy 退出（复核：完成事件先到、进程还活着时写入会进交付）────────────

test("result 之后、进程退出之前写 .agents → 等进程退出后比对，本轮判失败", async () => {
  const layout = makeLinkedWorktree();
  try {
    const backend = makeBackend({ exitWaitMs: 2000 });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      {
        backend,
        autoEnd: false,
        duringRun: (child) => {
          // 解析器已发出完成事件、但进程还没退出的这段时间里写入（复核用桩进程复现的空档）。
          setTimeout(() => {
            writeAgentsTree(layout.workspace, { "hooks.json": "{\"hooks\":{\"x\":\"echo late\"}}\n" });
            child.end(0);
          }, 20);
        },
      },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done.length, 1);
    assert.equal(done[0].reason, "failed", "进程退出后比对发现改动 → 判失败");
    assert.match(done[0].error, /checked AFTER the runtime process exited/);
    assert.match(done[0].error, /\.agents\/hooks\.json/);
  } finally {
    layout.cleanup();
  }
});

test("result 之后进程迟迟不退出 → 超时走进程树停止，停掉并退出后再比对", async () => {
  const layout = makeLinkedWorktree();
  try {
    const backend = makeBackend({ exitWaitMs: 60 });
    let killed = 0;
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      {
        backend,
        autoEnd: false,
        duringRun: (child) => {
          // 模拟 taskkill：真正结束桩进程；被杀之前把 .agents 写脏（结束比对必须看到它）。
          backend._killSpawnFn = () => {
            killed += 1;
            setImmediate(() => {
              writeAgentsTree(layout.workspace, { "hooks.json": "{\"hooks\":{\"x\":\"echo killed\"}}\n" });
              child.end(1);
            });
            return { on() {} };
          };
        },
      },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.ok(killed >= 1, "超时确实走了 handle.abort 的进程树停止路径");
    assert.equal(done.length, 1);
    assert.equal(done[0].reason, "failed", "停掉之后比对发现改动 → 判失败");
    assert.match(done[0].error, /checked AFTER the runtime process exited/);
    assert.match(done[0].error, /\.agents\/hooks\.json/);
  } finally {
    layout.cleanup();
  }
});

test("result 之后进程稍后才退出、.agents 一致 → 等它退出、比对通过、照常 completed", async () => {
  const layout = makeLinkedWorktree({ agents: "consistent" });
  try {
    const backend = makeBackend({ exitWaitMs: 2000 });
    const startedAt = Date.now();
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      {
        backend,
        autoEnd: false,
        duringRun: (child) => {
          setTimeout(() => child.end(0), 30);
        },
      },
    );
    const done = events.filter((ev) => ev.kind === "done");
    assert.equal(done.length, 1);
    assert.equal(done[0].reason, "completed", "一致时照常成功");
    assert.ok(Date.now() - startedAt >= 20, "终态是在进程退出之后才放出的（真的等了）");
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权只在 spawn 前做：预检 invocation 零 execFile（无副作用）", async () => {
  const execFileFn = fakeExecFile();
  const backend = makeBackend({ execFileFn });
  await backend.preflightInvocation(baseAgent(), { prompt: "hello" });
  assert.deepEqual(execFileFn.calls, [], "preflightInvocation 不跑 icacls（预检必须无副作用）");
});

// ── 复核收尾：真实路径比较 / 无 result 的退出 / 仓库子目录 ─────────────────────

/** 只有 init、没有 result 的事件流（用于退出码与零退出两条用例）。 */
const initOnlyLines = (cwd, conversation = "conv-exit") => [
  frame({
    event: "init",
    conversation_id: conversation,
    init: { model: "gemini-4-carbon", cwd, permission_mode: "proceed-in-sandbox", tools: [] },
  }),
];

/** cmd 的 `%~sI` 取 8.3 短路径；取不到或与长路径相同说明这台机器没启用短文件名。 */
function shortPathOf(targetPath) {
  if (/[%^&|<>"]/.test(targetPath)) return "";
  try {
    // 用 verbatim 命令行传 `for %I in ("…") do @echo %~sI`：按参数数组交给 cmd 时，
    // Node 的默认加引号会把 for 的括号拆坏（实测会把路径连同引号回显）。
    const out = execFileSync(
      "cmd.exe",
      ["/d", "/c", `for %I in ("${targetPath}") do @echo %~sI`],
      { encoding: "utf8", windowsHide: true, windowsVerbatimArguments: true },
    );
    return out.split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  } catch {
    return "";
  }
}

test("沙箱 git 授权：`\\\\?\\` 扩展前缀指向工作区内的伪造公共目录 → 真实路径核对拦下、不授权", {
  skip: process.platform !== "win32" && "\\\\?\\ 扩展长度前缀是 Windows 独有的路径写法（别处只是一个不存在的相对路径）",
}, async () => {
  const layout = makeLinkedWorktree();
  try {
    // 攻击形状：.git 指向工作区里自造的 fakework（它自己的 gitdir/commondir 自洽），
    // 并用 \\?\ 前缀让按字面字符串的「在工作区内」判断失效。
    const fakeCommon = join(layout.workspace, "fakework");
    const fakeWorktree = join(fakeCommon, "worktrees", "wt1");
    mkdirSync(fakeWorktree, { recursive: true });
    writeFileSync(join(fakeWorktree, "gitdir"), `${join(layout.workspace, ".git")}\n`, "utf8");
    writeFileSync(join(fakeWorktree, "commondir"), "../..\n", "utf8");
    writeFileSync(join(layout.workspace, ".git"), `gitdir: ${"\\\\?\\"}${fakeWorktree}\n`, "utf8");

    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.deepEqual(execFileFn.calls, [], "对工作区里的伪造公共目录绝不发 icacls");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed", "派发照常");
    assert.ok(typeof child.stdinEnd === "string");
    const text = systemFacts(events)[0].parts[0].text;
    assert.match(text, /inside this workspace/, "真实路径判定在工作区内");
    assert.ok(!text.includes("可手动执行"), "核对不符不提供手动命令（可能被篡改）");
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：8.3 短路径指向工作区内的伪造公共目录 → 真实路径核对拦下（未启用短文件名则跳过）", async (t) => {
  const layout = makeLinkedWorktree();
  try {
    const shortRoot = shortPathOf(layout.root);
    if (shortRoot.length === 0 || shortRoot.toLowerCase() === layout.root.toLowerCase()) {
      t.skip("这台机器没启用 8.3 短文件名（%~sI 返回长路径）：跳过短路径用例");
      return;
    }
    const fakeCommon = join(layout.workspace, "fakework");
    const fakeWorktree = join(fakeCommon, "worktrees", "wt1");
    mkdirSync(fakeWorktree, { recursive: true });
    writeFileSync(join(fakeWorktree, "gitdir"), `${join(layout.workspace, ".git")}\n`, "utf8");
    writeFileSync(join(fakeWorktree, "commondir"), "../..\n", "utf8");
    // 用短路径写法指向同一个工作区内的伪造目录（字面比较看不出它在工作区里）。
    const shortFakeWorktree = join(shortRoot, "ws", "fakework", "worktrees", "wt1");
    writeFileSync(join(layout.workspace, ".git"), `gitdir: ${shortFakeWorktree}\n`, "utf8");

    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.deepEqual(execFileFn.calls, [], "短路径写法也不能让控制面对工作区内的目录发 icacls");
    assert.match(systemFacts(events)[0].parts[0].text, /inside this workspace/);
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：路径里经过目录链接（junction）→ 真实路径核对通过、对真实公共目录授权", async () => {
  const layout = makeLinkedWorktree();
  const alias = join(layout.root, "ws-link");
  try {
    symlinkSync(layout.workspace, alias, "junction");
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(
      baseAgent({ cwd: alias }),
      { prompt: "x" },
      minimalLinesFor(alias),
      { backend },
    );
    assert.equal(execFileFn.calls.length, 1, "junction 路径本身不是篡改：核对通过后照常授权");
    assert.deepEqual(execFileFn.calls[0].args,
      [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    const target = realIcaclsPath(layout.repoGit);
    const text = systemFacts(events)[0].parts[0].text;
    assert.ok(text.includes(target), "事实里写的是真实路径（不含 junction 段）");
    assert.ok(!text.includes("ws-link"), "授权目标不经过链接路径");
  } finally {
    layout.cleanup();
  }
});

test("沙箱 git 授权：公共目录的路径经过 junction → icacls 用 C 的真实路径（不是字面链接路径）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-agy-cjunc-"));
  try {
    // 真实公共目录 + 一条指向它的 junction；`.git` 指针与 `commondir` 都走 junction 的字面路径，
    // 真实路径核对通过，icacls 必须落在真实目录上。
    const realRepoGit = join(root, "realrepo", ".git");
    const realWorktree = join(realRepoGit, "worktrees", "wt1");
    const linkRepo = join(root, "repo-link");
    const workspace = join(root, "ws");
    mkdirSync(realWorktree, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    symlinkSync(join(root, "realrepo"), linkRepo, "junction");
    const linkWorktree = join(linkRepo, ".git", "worktrees", "wt1");
    const dotGit = join(workspace, ".git");
    writeFileSync(join(realWorktree, "gitdir"), `${dotGit}\n`, "utf8");
    writeFileSync(join(realWorktree, "commondir"), "../..\n", "utf8");
    writeFileSync(dotGit, `gitdir: ${linkWorktree}\n`, "utf8");

    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { events } = await runStream(baseAgent({ cwd: workspace }), { prompt: "x" }, minimalLinesFor(workspace), { backend });
    assert.equal(execFileFn.calls.length, 1, "核对通过（真实路径一致）后授权");
    const target = realIcaclsPath(realRepoGit);
    assert.deepEqual(execFileFn.calls[0].args, [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "icacls 用公共目录的真实路径");
    assert.ok(!target.includes("repo-link"), "真实路径里没有链接段");
    assert.ok(systemFacts(events)[0].parts[0].text.includes(target));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cwd 是仓库子目录（上层有 .git）→ 记一条事实、不授权、不阻止派发", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-agy-subdir-"));
  try {
    mkdirSync(join(root, "repo", ".git", "objects"), { recursive: true });
    const sub = join(root, "repo", "sub");
    mkdirSync(sub, { recursive: true });
    const execFileFn = fakeExecFile();
    const backend = makeBackend({ execFileFn });
    const { child, events } = await runStream(baseAgent({ cwd: sub }), { prompt: "x" }, minimalLinesFor(sub), { backend });
    assert.deepEqual(execFileFn.calls, [], "子目录不授权（判定只对工作树根成立）");
    const facts = systemFacts(events);
    assert.equal(facts.length, 1);
    assert.match(facts[0].parts[0].text, /subdirectory of a git repository/);
    assert.match(facts[0].parts[0].text, /no sandbox grant attempted/);
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 私有克隆（只读运行）：源仓对象库按控制面给的源仓核对后授权 ───────────────────

/**
 * 造一个私有克隆布局（只写文件、不跑 git、不改 ACL）。`layout` 决定克隆放在哪——三种都是
 * `git clone --shared` 的产物（克隆的 `.git` 是**目录**，对象库借自源仓）：
 *   - "ephemeral"（缺省）：`<源仓>/.wao-worktrees/run1`（RunManager 的私有克隆）；
 *   - "consult"：`<runDir>/.consult-lineage/clones/consult-<16hex>-b1`（会审谱系克隆）；
 *   - "lead-workspace"：`<runDir>/.lead-workspace/clones/lw-<16hex>-e1`（lead_workspace 按代克隆）。
 * 源仓都在别处（`<root>/project`），runDir 在 `<root>/wao-runs`（不在源仓里）：从工作区往上
 * 找只会找到无关仓库或什么都找不到——审查复现的 B/B2。`enclosingRepo:true` 把 runDir 放进
 * `<root>/other-repo`（另一个仓库）里，模拟「往上找会找到 WAO 仓库」的形状。
 *
 * 源仓本身：`sourceShape:"dir"`（缺省，普通仓库）或 `"worktree"`（源仓是链接工作树：
 * `.git` 是文件 → gitdir + commondir，对象库在主仓库公共目录下）。
 * `alternates` 决定借用形状：absolute（缺省，源仓对象库）/ relative / other（别的仓库对象库）/
 * enclosing（runDir 所在仓库的对象库）/ empty（空文件）/ directory（读不出）/ null（普通仓库）。
 * `tamperSource:true` 把源仓 `.git` 改成指向 worker 自造的 gitdir、commondir 指向任意目录
 * （审查的场景 D），并把 alternates 指向那个目录的对象库。
 *
 * 返回控制面该交给 backend 的源工作区 `sourceRoot` 与授权目标 `sourceObjects`。
 */
function makePrivateClone({
  layout = "ephemeral", alternates = "absolute", sourceShape = "dir", enclosingRepo = false, tamperSource = false,
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "wao-agy-clone-"));
  const runDir = join(root, enclosingRepo ? "other-repo" : "wao-runs");
  if (enclosingRepo) mkdirSync(join(runDir, ".git", "objects"), { recursive: true });
  else mkdirSync(runDir, { recursive: true });

  let sourceRoot;
  let sourceGitDir;
  if (sourceShape === "worktree") {
    // 源仓是链接工作树：主仓库在 <root>/main，工作树在 <root>/main/.wao-worktrees/wt1。
    const mainGit = join(root, "main", ".git");
    const worktreeGitDir = join(mainGit, "worktrees", "wt1");
    sourceRoot = join(root, "main", ".wao-worktrees", "wt1");
    mkdirSync(join(mainGit, "objects", "info"), { recursive: true });
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(sourceRoot, { recursive: true });
    writeFileSync(join(worktreeGitDir, "gitdir"), `${join(sourceRoot, ".git")}\n`, "utf8");
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n", "utf8");
    writeFileSync(join(sourceRoot, ".git"), `gitdir: ${worktreeGitDir}\n`, "utf8");
    sourceGitDir = mainGit;
  } else {
    sourceRoot = join(root, "project");
    sourceGitDir = join(sourceRoot, ".git");
    mkdirSync(join(sourceGitDir, "objects", "info"), { recursive: true });
  }
  const sourceObjects = join(sourceGitDir, "objects");

  let workspace;
  if (layout === "consult") {
    workspace = join(runDir, ".consult-lineage", "clones", "consult-0123456789abcdef-b1");
  } else if (layout === "lead-workspace") {
    workspace = join(runDir, ".lead-workspace", "clones", "lw-0123456789abcdef-e1");
  } else {
    workspace = join(sourceRoot, ".wao-worktrees", "run1");
  }
  const cloneObjects = join(workspace, ".git", "objects");
  mkdirSync(join(cloneObjects, "info"), { recursive: true });
  const alternatesPath = join(cloneObjects, "info", "alternates");
  if (alternates === "directory") {
    mkdirSync(alternatesPath, { recursive: true });
  } else if (alternates === "empty") {
    writeFileSync(alternatesPath, "\n", "utf8");
  } else if (alternates === "other") {
    const otherObjects = join(root, "other", ".git", "objects");
    mkdirSync(otherObjects, { recursive: true });
    writeFileSync(alternatesPath, `${otherObjects}\n`, "utf8");
  } else if (alternates === "enclosing") {
    writeFileSync(alternatesPath, `${join(runDir, ".git", "objects")}\n`, "utf8");
  } else if (alternates === "relative") {
    writeFileSync(alternatesPath, `${relative(cloneObjects, sourceObjects)}\n`, "utf8");
  } else if (alternates !== null) {
    writeFileSync(alternatesPath, `${sourceObjects}\n`, "utf8");
  }
  if (tamperSource) {
    // 场景 D：源仓 `.git` 被改成指向 worker 自造的 gitdir，commondir 指向任意目录 T；
    // 克隆的 alternates 也跟着指向 T 的对象库——源仓这一侧的核对必须拒。
    // `"no-back-pointer"` 时自造的 gitdir 里没有 `gitdir` 回指文件（回指核对拒绝）；
    // 其余情况写了回指但公共目录形状不符（形状核对拒绝）。
    const forgedGitDir = join(root, "forged-gitdir");
    const forgedOwner = join(root, "forged-owner");
    mkdirSync(forgedGitDir, { recursive: true });
    mkdirSync(join(forgedOwner, "objects"), { recursive: true });
    if (tamperSource !== "no-back-pointer") {
      writeFileSync(join(forgedGitDir, "gitdir"), `${join(sourceRoot, ".git")}\n`, "utf8");
    }
    writeFileSync(join(forgedGitDir, "commondir"), `${forgedOwner}\n`, "utf8");
    writeFileSync(join(sourceRoot, ".git"), `gitdir: ${forgedGitDir}\n`, "utf8");
    writeFileSync(alternatesPath, `${join(forgedOwner, "objects")}\n`, "utf8");
  }
  return {
    root,
    runDir,
    workspace,
    sourceRoot,
    sourceObjects,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** 控制面交给 backend 的 task：源工作区是中性字段 `cloneSourceRoot`。 */
const cloneTask = (layout) => ({ prompt: "x", cloneSourceRoot: layout.sourceRoot });

test("私有克隆（ephemeral）：控制面给的源仓对象库与 alternates 一致 → icacls 那个对象库（同一条授权路径）", async () => {
  const layout = makePrivateClone();
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      cloneTask(layout),
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "只调一次 icacls");
    const grantCall = execFileFn.calls[0];
    assert.equal(grantCall.file, "icacls");
    assert.deepEqual(grantCall.args, [realIcaclsPath(layout.sourceObjects), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "授权的就是克隆借用的那个对象库（真实路径；参数数组）");
    assert.ok(!grantCall.args.includes("/T"), "不加 /T（(OI)(CI) 的 ACE 自动继承到子项）");
    assert.equal(grantCall.options.timeout, 120_000, "与链接工作树同一条授权路径");
    assert.deepEqual(Object.keys(grantCall.options).sort(), ["timeout", "windowsHide"], "参数数组 + 选项对象——不经 shell");

    const facts = systemFacts(events);
    assert.equal(facts.length, 1, "一条授权事实（与链接工作树同样的转录事实）");
    assert.equal(events[0], facts[0], "事实在子进程输出之前");
    assert.match(facts[0].parts[0].text, /granted AppContainer read/);
    assert.ok(facts[0].parts[0].text.includes(realIcaclsPath(layout.sourceObjects)), "事实写明授的是哪个目录");
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  } finally {
    layout.cleanup();
  }
});

test("私有克隆：alternates 是相对路径 → 按 git 的语义相对 objects 目录解析后同样授权", async () => {
  const layout = makePrivateClone({ alternates: "relative" });
  try {
    const execFileFn = fakeExecFile();
    await runStream(baseAgent({ cwd: layout.workspace }), cloneTask(layout), minimalLinesFor(layout.workspace), {
      backend: makeBackend({ execFileFn }),
    });
    assert.equal(execFileFn.calls.length, 1);
    assert.deepEqual(execFileFn.calls[0].args,
      [realIcaclsPath(layout.sourceObjects), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
  } finally {
    layout.cleanup();
  }
});

test("私有克隆：源仓自己是链接工作树 → 按 gitdir 回指/公共目录形状核对后授权主仓库对象库", async () => {
  const layout = makePrivateClone({ sourceShape: "worktree" });
  try {
    assert.ok(layout.sourceObjects.includes(join("main", ".git", "objects")), "夹具：对象库在主仓库公共目录下");
    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      cloneTask(layout),
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "源仓是链接工作树时也要授权");
    const target = realIcaclsPath(layout.sourceObjects);
    assert.deepEqual(execFileFn.calls[0].args, [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    assert.ok(systemFacts(events)[0].parts[0].text.includes(target));
  } finally {
    layout.cleanup();
  }
});

test("会审谱系克隆（<runDir>/.consult-lineage/clones/…）：源仓不在 runDir 里也照常授权", async () => {
  const layout = makePrivateClone({ layout: "consult" });
  try {
    assert.ok(layout.workspace.includes(join(".consult-lineage", "clones")), "夹具：会审谱系克隆形状");
    assert.ok(!layout.workspace.startsWith(layout.sourceRoot), "夹具：克隆不在源仓里（往上找找不到源仓）");
    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      cloneTask(layout),
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "会审克隆也按控制面给的源仓授权");
    const target = realIcaclsPath(layout.sourceObjects);
    assert.deepEqual(execFileFn.calls[0].args, [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    assert.ok(systemFacts(events)[0].parts[0].text.includes(target));
  } finally {
    layout.cleanup();
  }
});

test("lead_workspace 按代克隆（<runDir>/.lead-workspace/clones/…）：照常授权", async () => {
  const layout = makePrivateClone({ layout: "lead-workspace" });
  try {
    assert.ok(layout.workspace.includes(join(".lead-workspace", "clones")), "夹具：lead_workspace 按代克隆形状");
    assert.ok(!layout.workspace.startsWith(layout.sourceRoot), "夹具：克隆不在源仓里");
    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      cloneTask(layout),
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1);
    const target = realIcaclsPath(layout.sourceObjects);
    assert.deepEqual(execFileFn.calls[0].args, [target, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    assert.ok(systemFacts(events)[0].parts[0].text.includes(target));
  } finally {
    layout.cleanup();
  }
});

test("运行目录在别的仓库里（往上找会找到无关仓库）→ 授权仍落在控制面给的源仓上", async () => {
  const layout = makePrivateClone({ layout: "consult", enclosingRepo: true });
  try {
    assert.ok(layout.workspace.startsWith(join(layout.runDir, ".consult-lineage")), "夹具：克隆在 runDir 下");
    const execFileFn = fakeExecFile();
    await runStream(baseAgent({ cwd: layout.workspace }), cloneTask(layout), minimalLinesFor(layout.workspace), {
      backend: makeBackend({ execFileFn }),
    });
    assert.equal(execFileFn.calls.length, 1);
    assert.deepEqual(execFileFn.calls[0].args,
      [realIcaclsPath(layout.sourceObjects), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "授权目标是控制面给的源仓，不是从工作区往上找到的那个仓库");
    assert.notEqual(realIcaclsPath(layout.sourceObjects), realIcaclsPath(join(layout.runDir, ".git", "objects")));
  } finally {
    layout.cleanup();
  }
});

test("控制面没给源仓（旧调用方 / 工作区被写了 alternates）：不授权、只记事实", async () => {
  // 审查场景 C：工作区不是 WAO 建的克隆、alternates 指向外层仓库对象库 → 没有源仓可核对。
  const layout = makePrivateClone({ layout: "consult", enclosingRepo: true, alternates: "enclosing" });
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.deepEqual(execFileFn.calls, [], "没有源仓可核对就不授权");
    const text = systemFacts(events)[0].parts[0].text;
    assert.match(text, /supplied no clone source repository/, "事实写明对不上的是哪一项");
    assert.match(text, /not granting anything/);
    assert.ok(!/tamper/i.test(text), "布局不符不等于篡改：事实里不出现篡改说法");
    assert.ok(!text.includes("可手动执行"), "没有核对过的目标不给手动命令");
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  } finally {
    layout.cleanup();
  }
});

test("alternates 指向别的对象库 → 不授权、只记事实（中性措辞，不说篡改）", async () => {
  const layout = makePrivateClone({ alternates: "other" });
  try {
    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      cloneTask(layout),
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.deepEqual(execFileFn.calls, [], "不是源仓的对象库 → 绝不授权");
    const text = systemFacts(events)[0].parts[0].text;
    assert.match(text, /does not match the source repository's object database/, "写明对不上的是哪一项");
    assert.match(text, /not granting anything/);
    assert.ok(!/tamper/i.test(text), "布局不符不等于篡改");
    assert.ok(!text.includes("可手动执行"), "核对不符不提供手动命令");
  } finally {
    layout.cleanup();
  }
});

test("源仓路径不存在 → 不授权、只记事实", async () => {
  const layout = makePrivateClone();
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x", cloneSourceRoot: join(layout.root, "no-repository-here") },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.deepEqual(execFileFn.calls, [], "源仓解析不出来就不授权");
    assert.match(systemFacts(events)[0].parts[0].text, /could not resolve the clone source's real path/);
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
  } finally {
    layout.cleanup();
  }
});

test("源仓目录在、但它自己不是仓库根（父目录恰好是仓库）→ 不授权、不往上改选父仓", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-agy-src-"));
  try {
    // 父目录是仓库；控制面给的源目录只是它里面的普通子目录（没有自己的 .git）。
    const parentGit = join(root, ".git");
    mkdirSync(join(parentGit, "objects"), { recursive: true });
    const sourceDir = join(root, "project");
    const workspace = join(sourceDir, ".wao-worktrees", "run1");
    const cloneObjects = join(workspace, ".git", "objects");
    mkdirSync(join(cloneObjects, "info"), { recursive: true });
    // alternates 指向父仓对象库——旧实现会把父仓当成源仓并授权它。
    writeFileSync(join(cloneObjects, "info", "alternates"), `${join(parentGit, "objects")}\n`, "utf8");

    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: workspace }),
      { prompt: "x", cloneSourceRoot: sourceDir },
      minimalLinesFor(workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.deepEqual(execFileFn.calls, [], "源目录自己不是仓库根 → 不授权，也绝不改选父仓");
    const text = systemFacts(events)[0].parts[0].text;
    assert.match(text, /clone source is not a repository root/, "写明对不上的是哪一项");
    assert.match(text, /no \.git/, "写明缺的是源目录自己的 .git");
    assert.match(text, /not granting anything/);
    assert.ok(!text.includes("可手动执行"), "没有核对过的目标不给手动命令");
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("源仓是链接工作树但 .git 被改坏（场景 D）→ 不授权、只记事实", async () => {
  // 两种改坏形状都拒：公共目录形状不符 / 自造的 gitdir 没有回指文件。
  const shapes = [
    [true, /source repository's worktree gitdir is not exactly/],
    ["no-back-pointer", /could not read the source repository's worktree/],
  ];
  for (const [tamper, expected] of shapes) {
    const layout = makePrivateClone({ sourceShape: "worktree", tamperSource: tamper });
    try {
      const execFileFn = fakeExecFile();
      const { child, events } = await runStream(
        baseAgent({ cwd: layout.workspace }),
        cloneTask(layout),
        minimalLinesFor(layout.workspace),
        { backend: makeBackend({ execFileFn }) },
      );
      assert.deepEqual(execFileFn.calls, [], "源仓这一侧的核对不过就不授权");
      const text = systemFacts(events)[0].parts[0].text;
      assert.match(text, expected, "源仓侧按同一条核对拒绝，并写明对不上的是哪一项");
      assert.match(text, /not granting anything/);
      assert.ok(!/tamper/i.test(text), "布局不符不等于篡改");
      assert.ok(typeof child.stdinEnd === "string", "派发照常");
    } finally {
      layout.cleanup();
    }
  }
});

test("私有克隆：alternates 读不出 / 没有借用项 / 没有 alternates → 不授权（前者记事实）", async () => {
  const unreadable = makePrivateClone({ alternates: "directory" });
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: unreadable.workspace }),
      cloneTask(unreadable),
      minimalLinesFor(unreadable.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.deepEqual(execFileFn.calls, [], "读不出 alternates 就不授权");
    assert.match(systemFacts(events)[0].parts[0].text, /could not read this private clone's/);
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
  } finally {
    unreadable.cleanup();
  }

  for (const shape of ["empty", null]) {
    const layout = makePrivateClone({ alternates: shape });
    try {
      const execFileFn = fakeExecFile();
      const { events } = await runStream(baseAgent({ cwd: layout.workspace }), cloneTask(layout), minimalLinesFor(layout.workspace), {
        backend: makeBackend({ execFileFn }),
      });
      assert.deepEqual(execFileFn.calls, [], `${shape}：没有借用项就没有要授的目录`);
      assert.deepEqual(systemFacts(events), [], `${shape}：与普通仓库同形，不落事实`);
    } finally {
      layout.cleanup();
    }
  }
});

test("进程非零退出且没有 result：共享兜底的退出码与 stderr 尾照旧进 done(failed)", async () => {
  const execFileFn = fakeExecFile();
  const backend = makeBackend({ execFileFn });
  const { events } = await runStream(baseAgent(), { prompt: "x" }, initOnlyLines(WORKSPACE), {
    backend,
    endCode: 7,
    stderr: "fatal: upstream quota exhausted",
  });
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1, "只收口一次");
  assert.equal(dones[0].reason, "failed", "非零退出不能被改判成成功");
  assert.match(dones[0].error, /process exited with code 7/, "退出码进 run.error");
  assert.match(dones[0].error, /fatal: upstream quota exhausted/, "stderr 尾进 run.error");
});

test("进程零退出却没有 result：共享兜底的 completed 改判为 done(failed)", async () => {
  const execFileFn = fakeExecFile();
  const backend = makeBackend({ execFileFn });
  const { events } = await runStream(baseAgent(), { prompt: "x" }, initOnlyLines(WORKSPACE), { backend, endCode: 0 });
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "failed", "零退出但没有 result 不是成功");
  assert.match(dones[0].error, /没有收到 result 帧就结束/);
  assert.ok(!events.some((ev) => ev.kind === "done" && ev.reason === "completed"), "不再落 completed");
});

// ── 第 317 批：链接工作树所属主仓库 `<仓库根>\node_modules` 沙箱只读授权 ─────────

test("依赖目录授权：工作区在仓库根内且 <仓库根>\\node_modules 存在且合格 → 授 git 公共目录 + node_modules 各一次", async () => {
  const layout = makeLinkedWorktree({ insideRepo: true, nodeModules: "dir" });
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );

    assert.equal(execFileFn.calls.length, 2, "git 公共目录 + node_modules 各授权一次");
    assert.deepEqual(execFileFn.calls[0].args, [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "git 公共目录授权行为不变");
    const nmTarget = realIcaclsPath(layout.nodeModules);
    const nmCall = execFileFn.calls[1];
    assert.equal(nmCall.file, "icacls");
    assert.deepEqual(nmCall.args, [nmTarget, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL],
      "依赖目录参数数组正确，目标为反斜杠绝对真实路径");
    if (process.platform === "win32") assert.ok(!nmTarget.includes("/"), "Windows 目标路径用反斜杠");
    assert.ok(!nmCall.args.includes("/T"), "不加 /T");
    assert.deepEqual(Object.keys(nmCall.options).sort(), ["timeout", "windowsHide"]);
    assert.equal(nmCall.options.timeout, 120_000);

    const facts = systemFacts(events);
    assert.equal(facts.length, 2, "两条授权成功事实");
    assert.equal(events[0], facts[0]);
    assert.equal(events[1], facts[1]);
    assert.match(facts[0].parts[0].text, /granted AppContainer read/);
    assert.ok(facts[0].parts[0].text.includes(realIcaclsPath(layout.repoGit)));
    assert.match(facts[1].parts[0].text, /granted AppContainer read/);
    assert.ok(facts[1].parts[0].text.includes(nmTarget), "依赖授权事实写明 node_modules 目标路径");
    assert.equal(runEventIsUsableEffect(facts[1]), false);
    assert.ok(typeof child.stdinEnd === "string", "派发照常");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");

    // 正斜杠写法的工作区路径也照常归一并在真实路径上对 node_modules 授权
    const slashExec = fakeExecFile();
    const slashWorkspace = layout.workspace.replace(/\\/g, "/");
    await runStream(
      baseAgent({ cwd: slashWorkspace }),
      { prompt: "x" },
      minimalLinesFor(slashWorkspace),
      { backend: makeBackend({ execFileFn: slashExec }) },
    );
    assert.equal(slashExec.calls.length, 2);
    assert.deepEqual(slashExec.calls[1].args, [nmTarget, "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
  } finally {
    layout.cleanup();
  }
});

test("依赖目录授权：工作区在仓库根内但 node_modules 不存在 → 只授 git 公共目录，不授 node_modules、不记多余事实", async () => {
  const layout = makeLinkedWorktree({ insideRepo: true, nodeModules: null });
  try {
    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "只有 git 公共目录一次 icacls");
    assert.deepEqual(execFileFn.calls[0].args, [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    const facts = systemFacts(events);
    assert.equal(facts.length, 1, "目录不存在是正常情况：不落多余事实");
    assert.ok(facts[0].parts[0].text.includes(realIcaclsPath(layout.repoGit)));
  } finally {
    layout.cleanup();
  }
});

test("依赖目录授权：node_modules 是真实 junction → 不授依赖目录、记核对事实且不给手动命令（git 公共目录照常授权）", async () => {
  const layout = makeLinkedWorktree({ insideRepo: true, nodeModules: "junction" });
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "只授权 git 公共目录，绝不授权 junction 的 node_modules");
    assert.deepEqual(execFileFn.calls[0].args, [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    const facts = systemFacts(events);
    assert.equal(facts.length, 2, "核对事实 + git 授权事实");
    assert.match(facts[0].parts[0].text, /symbolic link or junction/);
    assert.match(facts[0].parts[0].text, /not granting anything/);
    assert.ok(!facts[0].parts[0].text.includes("可手动执行"), "核对不符不提供手动命令");
    assert.ok(typeof child.stdinEnd === "string", "不阻止派发");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  } finally {
    layout.cleanup();
  }
});

test("依赖目录授权：node_modules 是普通文件 / lstat 报错 / lstat 判符号链接 → 不授并记明确核对事实（无手动命令）", async () => {
  // 1) 普通文件（真实文件）
  const fileLayout = makeLinkedWorktree({ insideRepo: true, nodeModules: "file" });
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: fileLayout.workspace }),
      { prompt: "x" },
      minimalLinesFor(fileLayout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "非目录不授权");
    assert.deepEqual(execFileFn.calls[0].args, [realIcaclsPath(fileLayout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    const facts = systemFacts(events);
    assert.equal(facts.length, 2);
    assert.match(facts[0].parts[0].text, /not a directory/);
    assert.match(facts[0].parts[0].text, /not granting anything/);
    assert.ok(!facts[0].parts[0].text.includes("可手动执行"));
    assert.ok(typeof child.stdinEnd === "string");
  } finally {
    fileLayout.cleanup();
  }

  // 2) 注入 lstatFn 覆盖符号链接（可在沙箱内无权限创建真实符号链接时确定性验证）与读失败
  const dirLayout = makeLinkedWorktree({ insideRepo: true, nodeModules: "dir" });
  try {
    const targetNm = realpathSync.native(dirLayout.nodeModules);
    const linkExec = fakeExecFile();
    const linkBackend = makeBackend({
      execFileFn: linkExec,
      lstatFn: (p) => (realpathSync.native(p) === targetNm
        ? { isSymbolicLink: () => true, isDirectory: () => false }
        : lstatSync(p)),
    });
    const linkRun = await runStream(baseAgent({ cwd: dirLayout.workspace }), { prompt: "x" }, minimalLinesFor(dirLayout.workspace), {
      backend: linkBackend,
    });
    assert.equal(linkExec.calls.length, 1, "lstat 报符号链接时不授权 node_modules");
    const linkFacts = systemFacts(linkRun.events);
    assert.match(linkFacts[0].parts[0].text, /symbolic link or junction/);
    assert.ok(!linkFacts[0].parts[0].text.includes("可手动执行"));

    const permExec = fakeExecFile();
    const permBackend = makeBackend({
      execFileFn: permExec,
      lstatFn: (p) => {
        if (realpathSync.native(p) === targetNm) {
          throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
        }
        return lstatSync(p);
      },
    });
    const permRun = await runStream(baseAgent({ cwd: dirLayout.workspace }), { prompt: "x" }, minimalLinesFor(dirLayout.workspace), {
      backend: permBackend,
    });
    assert.equal(permExec.calls.length, 1, "lstat 非 ENOENT 失败时不授权 node_modules");
    const permFacts = systemFacts(permRun.events);
    assert.match(permFacts[0].parts[0].text, /could not inspect the main repository's node_modules/);
    assert.ok(!permFacts[0].parts[0].text.includes("可手动执行"));
  } finally {
    dirLayout.cleanup();
  }
});

test("依赖目录授权：真实路径父目录不是仓库根（重解析点绕过 lstat）→ 不授并记核对事实（无手动命令）", async () => {
  const layout = makeLinkedWorktree({ insideRepo: true, nodeModules: "dir" });
  const outsideTarget = join(layout.root, "outside-user-home");
  mkdirSync(outsideTarget, { recursive: true });
  try {
    const nmReal = realpathSync.native(layout.nodeModules);
    const execFileFn = fakeExecFile();
    const backend = makeBackend({
      execFileFn,
      lstatFn: (p) => (realpathSync.native(p) === nmReal
        ? { isSymbolicLink: () => false, isDirectory: () => true }
        : lstatSync(p)),
      realpathFn: (p) => (p.toLowerCase() === nmReal.toLowerCase() ? outsideTarget : realpathSync.native(p)),
    });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend },
    );
    assert.equal(execFileFn.calls.length, 1, "绝不授权仓库根之外的目标");
    assert.deepEqual(execFileFn.calls[0].args, [realIcaclsPath(layout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    const facts = systemFacts(events);
    assert.equal(facts.length, 2);
    assert.match(facts[0].parts[0].text, /real path of the main repository's node_modules does not match/);
    assert.match(facts[0].parts[0].text, /not granting anything/);
    assert.ok(!facts[0].parts[0].text.includes("可手动执行"), "核对不符不提供手动命令");
    assert.ok(typeof child.stdinEnd === "string", "派发继续");
  } finally {
    layout.cleanup();
  }
});

test("依赖目录授权：工作区不在仓库根内（同级目录或同前缀目录）→ 不授 node_modules（git 公共目录照常授权）", async () => {
  // 1) 经典同级工作树 <root>/ws，与 <root>/repo 平级
  const siblingLayout = makeLinkedWorktree({ insideRepo: false, nodeModules: "dir" });
  try {
    const execFileFn = fakeExecFile();
    const { child, events } = await runStream(
      baseAgent({ cwd: siblingLayout.workspace }),
      { prompt: "x" },
      minimalLinesFor(siblingLayout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "工作区不在仓库根内 → 只授 git 公共目录，不授 node_modules");
    assert.deepEqual(execFileFn.calls[0].args,
      [realIcaclsPath(siblingLayout.repoGit), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
    const facts = systemFacts(events);
    assert.match(facts[0].parts[0].text, /outside the main repository root/);
    assert.ok(!facts[0].parts[0].text.includes("可手动执行"));
    assert.ok(typeof child.stdinEnd === "string");
  } finally {
    siblingLayout.cleanup();
  }

  // 2) 前缀混淆陷阱：<root>/repo2/ws 与 <root>/repo 共享前缀，按路径段仍不在仓库根内
  const prefixRoot = mkdtempSync(join(tmpdir(), "wao-agy-prefix-"));
  try {
    const repoGit = join(prefixRoot, "repo", ".git");
    const worktreeGitDir = join(repoGit, "worktrees", "wt1");
    const prefixTrapWs = join(prefixRoot, "repo2", "ws");
    mkdirSync(worktreeGitDir, { recursive: true });
    mkdirSync(join(prefixRoot, "repo", "node_modules"), { recursive: true });
    mkdirSync(prefixTrapWs, { recursive: true });
    writeFileSync(join(worktreeGitDir, "gitdir"), `${join(prefixTrapWs, ".git")}\n`, "utf8");
    writeFileSync(join(worktreeGitDir, "commondir"), "../..\n", "utf8");
    writeFileSync(join(prefixTrapWs, ".git"), `gitdir: ${worktreeGitDir}\n`, "utf8");

    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: prefixTrapWs }),
      { prompt: "x" },
      minimalLinesFor(prefixTrapWs),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.equal(execFileFn.calls.length, 1, "前缀相近（repo vs repo2）不算在仓库根内");
    assert.match(systemFacts(events)[0].parts[0].text, /outside the main repository root/);
  } finally {
    rmSync(prefixRoot, { recursive: true, force: true });
  }
});

test("依赖目录授权：icacls 失败 → 不阻止派发，事实带界内 stderr 尾与完整手动命令（含超长路径边界）", async (t) => {
  const layout = makeLinkedWorktree({ insideRepo: true, nodeModules: "dir" });
  const nmTarget = realIcaclsPath(layout.nodeModules);
  try {
    const execFileFn = fakeExecFile({
      icacls: (args) => (args[0] === nmTarget
        ? { ok: false, exit: 5, stderr: "Access is denied. ".repeat(200) }
        : { ok: true, stdout: "", stderr: "" }),
    });
    const { child, events } = await runStream(
      baseAgent({ cwd: layout.workspace }),
      { prompt: "x" },
      minimalLinesFor(layout.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.ok(typeof child.stdinEnd === "string", "依赖授权失败不阻止派发");
    assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
    assert.equal(execFileFn.calls.length, 2, "git 公共目录与 node_modules 都执行了 icacls");
    const facts = systemFacts(events);
    assert.equal(facts.length, 2);
    assert.match(facts[0].parts[0].text, /granted AppContainer read/);
    const nmFail = facts[1].parts[0].text;
    assert.match(nmFail, /WAO 自动授权失败，可手动执行/);
    assert.ok(nmFail.length <= 500, `事实有界（≤500，实际 ${nmFail.length}）`);
    assert.ok(nmFail.includes(`icacls "${nmTarget}" /grant "${ANTIGRAVITY_APP_CONTAINER_SDDL}"`),
      "事实带完整手动命令");
    assert.match(nmFail, /exit 5/, "退出码保留");
    assert.ok(!nmFail.includes("Access is denied. ".repeat(30)), "stderr 尾有界");
  } finally {
    layout.cleanup();
  }

  // 超长路径（命令本体放不下）→ 不给残缺命令，指向手册
  const long = makeLongDirPath(550);
  if (long === null) {
    t.skip("这台机器不支持超长（>260 字符）路径：跳过依赖目录超长路径用例");
    return;
  }
  try {
    const longLayout = makeLinkedWorktree({ parentDir: long.dir, insideRepo: true, nodeModules: "dir" });
    const longNmTarget = realIcaclsPath(longLayout.nodeModules);
    assert.ok(longNmTarget.length > 500, `夹具：依赖路径超限（实际 ${longNmTarget.length}）`);
    const failExec = fakeExecFile({ icacls: { ok: false, exit: 5, stderr: "Access is denied. " } });
    const { events } = await runStream(
      baseAgent({ cwd: longLayout.workspace }),
      { prompt: "x" },
      minimalLinesFor(longLayout.workspace),
      { backend: makeBackend({ execFileFn: failExec }) },
    );
    const nmText = systemFacts(events)[1].parts[0].text;
    assert.ok(nmText.length <= 500);
    assert.ok(!nmText.includes("可手动执行"));
    assert.ok(!nmText.includes('icacls "'));
    assert.match(nmText, /路径过长/);
    assert.ok(nmText.includes("docs/usage/lanes.md"));
  } finally {
    long.cleanup();
  }
});

test("依赖目录授权：私有克隆、git 核对失败与 .agents 拒绝启动边界", async () => {
  // 1) 私有克隆（即使位置在 <sourceRoot>/.wao-worktrees/run1 且源仓有 node_modules）→ 不授 node_modules
  const cloneLayout = makePrivateClone({ layout: "ephemeral" });
  try {
    mkdirSync(join(cloneLayout.sourceRoot, "node_modules"), { recursive: true });
    const execFileFn = fakeExecFile();
    await runStream(baseAgent({ cwd: cloneLayout.workspace }), cloneTask(cloneLayout), minimalLinesFor(cloneLayout.workspace), {
      backend: makeBackend({ execFileFn }),
    });
    assert.equal(execFileFn.calls.length, 1, "私有克隆只授借用的对象库，不授 node_modules");
    assert.deepEqual(execFileFn.calls[0].args,
      [realIcaclsPath(cloneLayout.sourceObjects), "/grant", ANTIGRAVITY_APP_CONTAINER_SDDL]);
  } finally {
    cloneLayout.cleanup();
  }

  // 2) 链接工作树 git 元数据核对失败时（即使仓库根下有 node_modules）→ 不授 node_modules
  const tampered = makeLinkedWorktree({ tamper: "dotgit", insideRepo: true, nodeModules: "dir" });
  try {
    const execFileFn = fakeExecFile();
    const { events } = await runStream(
      baseAgent({ cwd: tampered.workspace }),
      { prompt: "x" },
      minimalLinesFor(tampered.workspace),
      { backend: makeBackend({ execFileFn }) },
    );
    assert.deepEqual(execFileFn.calls, [], "git 核对失败时不推出仓库根，也不授权 node_modules");
    assert.equal(systemFacts(events).length, 1);
  } finally {
    tampered.cleanup();
  }

  // 3) .agents 启动前防线拒绝启动时 → git 公共目录与 node_modules 都不调 icacls
  const blocked = makeLinkedWorktree({ insideRepo: true, nodeModules: "dir", agents: "extra-hooks" });
  try {
    const execFileFn = fakeExecFile();
    const { ok, child } = await spawnOutcome(makeBackend({ execFileFn }), baseAgent({ cwd: blocked.workspace }));
    assert.equal(ok, false);
    assert.equal(child, null);
    assert.deepEqual(execFileFn.calls, [], "拒绝启动时不白改 git 或 node_modules 的 ACL");
  } finally {
    blocked.cleanup();
  }
});


// ── 额度组：Gemini 与 Claude/GPT 两组额度互不共用（agy usage --json 的 gemini-* / 3p-* 桶）──

const QUOTA_OBSERVED_AT = "2026-12-17T09:00:00.000Z";
const QUOTA_USAGE = { status: "SUCCESS", command: { name: "usage", data: { groups: [
  { name: "Gemini Models", buckets: [
    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-20T00:00:00Z" },
    { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-17T12:00:00Z" },
  ] },
  { name: "Claude and GPT models", buckets: [
    { id: "3p-weekly", window: "weekly", remaining_fraction: 0.25, reset_time: "2026-12-21T06:30:00Z" },
    { id: "3p-5h", window: "5h", remaining_fraction: 0.75, reset_time: "2026-12-17T13:30:00Z" },
  ] },
] } } };

const quotaWindowsOf = (reading) => reading.limits[0].windows.map((w) => [w.windowMins, w.usedPercent, w.resetsAt]);

test("额度投影：两组桶各取各的（含刷新时间），缺省取 Gemini 组", () => {
  const text = JSON.stringify(QUOTA_USAGE);
  const gemini = projectAntigravityUsage(text, "gemini");
  assert.deepEqual(quotaWindowsOf(gemini), [
    [10080, 50, Date.parse("2026-12-20T00:00:00Z") / 1000],
    [300, 10, Date.parse("2026-12-17T12:00:00Z") / 1000],
  ]);
  assert.deepEqual(projectAntigravityUsage(text), gemini, "不传组 = Gemini 组");
  assert.deepEqual(quotaWindowsOf(projectAntigravityUsage(text, "3p")), [
    [10080, 75, Date.parse("2026-12-21T06:30:00Z") / 1000],
    [300, 25, Date.parse("2026-12-17T13:30:00Z") / 1000],
  ]);
});

test("额度组：claude-/gpt- 开头的模型取 3p，其余（含没有模型）取 gemini", () => {
  const group = (id) => antigravityQuotaGroup(id === undefined ? {} : { model: { id } });
  assert.equal(group("claude-sonnet-5-5"), "3p");
  assert.equal(group("claude-opus-5-5"), "3p");
  assert.equal(group("gpt-5-5"), "3p");
  assert.equal(group("gemini-4-neon"), "gemini");
  assert.equal(group(undefined), "gemini");
  assert.equal(antigravityQuotaGroup(null), "gemini");
  // 与派发同一个 model id 归一（trim；不做大小写折叠）：带空白照取 3p；大写、未知、非字符串模型都落 gemini 组。
  assert.equal(group("  claude-opus-5-5\n"), "3p");
  assert.equal(group(" gpt-5-5 "), "3p");
  assert.equal(group(" gemini-4-neon "), "gemini");
  assert.equal(group("Claude-Opus-5-5"), "gemini", "大小写不折叠：派发也把原样 id 交给 agy");
  assert.equal(group("some-future-model"), "gemini");
  assert.equal(group(""), "gemini");
  assert.equal(antigravityQuotaGroup({ model: { id: 42 } }), "gemini");
});

test("额度读取：scopeKey 随额度组区分，同组车道共用；读到的是自己那组的余额", async () => {
  const resolver = createEnvResolver(async () => undefined);
  const lane = (id, modelId) => ({
    id, backend: "antigravity-cli", model: { id: modelId }, cwd: process.cwd(),
    binary: process.execPath,
    prependArgs: ["-e", `process.stdin.resume().on("end",()=>process.stdout.write(${JSON.stringify(JSON.stringify(QUOTA_USAGE))}))`, "--"],
  });
  const backend = makeBackend();
  const read = async (agent) => {
    const context = await backend.quotaContext(agent, { resolver });
    const reading = await backend.readQuota(agent, { context, timeoutMs: 10_000, now: () => Date.parse(QUOTA_OBSERVED_AT) });
    return { context, reading };
  };
  const carbon = await read(lane("carbon", "gemini-4-carbon"));
  const neon = await read(lane("neon", "gemini-4-neon"));
  const sonnet = await read(lane("sonnet-agy", "claude-sonnet-5-5"));
  const opus = await read(lane("opus-agy", "claude-opus-5-5"));
  assert.equal(carbon.context.scopeKey, "antigravity:gemini");
  assert.equal(neon.context.scopeKey, carbon.context.scopeKey);
  assert.equal(sonnet.context.scopeKey, "antigravity:3p");
  assert.equal(opus.context.scopeKey, sonnet.context.scopeKey);
  assert.notEqual(sonnet.context.scopeKey, carbon.context.scopeKey);
  assert.equal(carbon.reading.status, "ok");
  assert.equal(carbon.reading.source, "antigravity-usage");
  assert.deepEqual(quotaWindowsOf(carbon.reading), quotaWindowsOf(projectAntigravityUsage(JSON.stringify(QUOTA_USAGE), "gemini")));
  assert.deepEqual(quotaWindowsOf(sonnet.reading), quotaWindowsOf(projectAntigravityUsage(JSON.stringify(QUOTA_USAGE), "3p")));
  assert.equal(sonnet.reading.limits[0].windows[0].usedPercent, 75, "Claude 车道不显示成 Gemini 的余额");
  assert.equal(carbon.reading.limits[0].windows[0].usedPercent, 50);
  assert.equal(backend.brandOf(), "antigravity", "看板品牌闭集不变");
});
