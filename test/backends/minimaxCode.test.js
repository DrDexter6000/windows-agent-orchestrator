// test/backends/minimaxCode.test.js
//
// `minimax-code` backend（MiniMax 官方 CLI「MiniMax Code」，`@minimax-ai/code` 0.8.7；
// npm bin `mcode` 只是一层包装层）的确定性单测。事实来源 = Lead 的只读实测
// （`mcode exec --help`、probe1 一轮 stream-json、probe2 `--session` 续接、
// probe3/4 `--permission smart` 越界写被拒、probe6 工作树内写失败 status 3 + edit）：
//   - 启动：`<node> <包内 cli.js> exec --input - --cwd <工作树> --permission smart
//     --output-format stream-json`；提示词走 stdin；`--model minimax/<model.id>`；
//     有 effort 才带 `--effort`；
//   - **node 选择**：注册表 cover 的 `binary` 如果写了，就把它当 node 可执行文件
//     （必须是当初安装这个包的 node——包内原生模块按该 node 的 ABI 编译）；
//     没写就用 PATH 上的 `node`。**绝不用 WAO 自己的 `process.execPath`**；
//   - 续接：`--session <运行时自产的 sessionId>`，缺失或占位 id 在派发前 fail-closed；
//   - 角色合同：`--append-system-prompt-file <本次 spawn 的临时文件>`（预检阶段不建目录、
//     不写文件；文件在终态 dispose 删除）；
//   - 权限：**永远 smart**，绝不进 full（full 放行工作目录外写入）；托管的旗标不许经
//     车道 args 覆盖（registry 层拒绝）；
//   - 环境：子进程只带 env 允许清单（数据目录/区域），**API key 不进子进程 env**——
//     运行时从车道数据目录的配置取 key，worker shell 不该读到它。
// 纯组：spawn 经 _spawnFn 注入桩（零真实进程），就绪探测走真实临时目录。

import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import {
  MinimaxCodeBackend,
  MINIMAX_CONTRACT_DIR_PREFIX,
  MINIMAX_DATA_DIR_ENV,
  MINIMAX_REGION_ENV,
  minimaxCliCandidates,
} from "../../src/backends/minimaxCode.js";
import { backendFor, backendCapabilitySnapshot, probeMachineWiring } from "../../src/backends/factory.js";
import { normalizeAgent } from "../../src/registry.js";
import { inheritedEnvNames } from "../../src/envPolicy.js";
import { probeRuntimeIdentity } from "../../scripts/reliability/runtimeIdentity.mjs";

const API_KEY_ENV = "MINIMAX_API_KEY";

function baseAgent(overrides = {}) {
  return {
    id: "minimax",
    backend: "minimax-code",
    cwd: "D:/minimax-worktree",
    credentialEnv: API_KEY_ENV,
    model: { id: "MiniMax-M4" },
    ...overrides,
  };
}

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** 夹具包入口：把 cli.js 放临时目录，测试绝不依赖本机 npm 全局安装。 */
function fixtureCli() {
  const dir = tempDir("wao-minimax-pkg-");
  const cliJs = join(dir, "cli.js");
  writeFileSync(cliJs, "// fixture cli entry\n", "utf8");
  return { dir, cliJs, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function makeBackend(cliJs) {
  return new MinimaxCodeBackend({ cliCandidates: cliJs ? [cliJs] : [] });
}

/** %TEMP% 下本 backend 的合同目录残留（按前缀数）。 */
function contractDirs() {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith(MINIMAX_CONTRACT_DIR_PREFIX));
  } catch {
    return [];
  }
}

/**
 * 桩子进程：`refuse:true` 时 spawn 事件后立刻 error（捕获 argv/env 用）；
 * 否则 once("spawn") 正常 resolve（观察真实 spawn 后的临时文件，再自己 dispose）。
 */
function makeStubChild({ refuse = true } = {}) {
  const child = new EventEmitter();
  child.pid = 424243;
  child.exitCode = refuse ? 1 : null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const originalOnce = child.once.bind(child);
  child.once = (event, listener) => {
    if (event === "error" && refuse) {
      originalOnce(event, () => {});
      queueMicrotask(() => listener(new Error("minimax-stub: spawn refused")));
      return child;
    }
    originalOnce(event, listener);
    if (event === "spawn" && !refuse) queueMicrotask(() => listener());
    return child;
  };
  child.kill = () => true;
  return child;
}

function flagValue(args, name) {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
}

test("factory: minimax-code 走进程式后端面；能力轴如实声明（无 OS 写沙箱、可续接、报 token/退出码）", () => {
  const backend = backendFor(baseAgent());
  assert.ok(backend instanceof MinimaxCodeBackend, "工厂按 backend 构造 MinimaxCodeBackend");
  assert.deepEqual(backendCapabilitySnapshot(baseAgent()), {
    supportsRoleContract: true,
    supportsSessionReuse: true,
    supportsInFlightCorrection: false,
    replayByRespawn: true,
    reportsTokenUsage: true,
    reportsCommandExitCode: true,
    // mcode 的 smart 权限策略不是 OS 写沙箱：越界写由运行时自己的权限门拒绝，
    // 控制面取证走 containmentEvidence（上报写入），不走 sandboxEnforcement。
    enforcesWriteSandbox: false,
  });
  // 表达力：model/reasoning 都能直接翻译（车道表配 effort=max，每次派发带 --effort）。
  // 表达不了的 model 子字段必须硬拒（不静默丢弃路由字段）。
  assert.throws(() => backend.validateAgentPolicy(baseAgent({ model: { id: "MiniMax-M4", contextWindow: 200000 } })),
    /cannot express model\.contextWindow/);
  assert.throws(() => backend.validateAgentPolicy(baseAgent({ model: { id: "MiniMax-M4", providerID: "minimax" } })),
    /cannot express model\.providerID/);
  assert.doesNotThrow(() => backend.validateAgentPolicy(baseAgent({ reasoning: { effort: "high" } })));
});

test("启动参数：首轮 <node> <cli.js> exec --input - --cwd <工作树> --permission smart --output-format stream-json --model minimax/<id>", async () => {
  const cli = fixtureCli();
  try {
    const backend = makeBackend(cli.cliJs);
    const compiled = await backend.preflightInvocation(baseAgent(), { prompt: "hello" });
    assert.equal(compiled.binary, "node", "没写 binary → 用 PATH 上的 node（绝不是 WAO 自己的 process.execPath）");
    assert.notEqual(compiled.binary, process.execPath);
    assert.equal(compiled.args[0], cli.cliJs, "第一个参数是包内 cli.js（不走 mcode.cmd 包装层）");
    const args = compiled.args.slice(1);
    assert.deepEqual(args.slice(0, 3), ["exec", "--input", "-"]);
    assert.equal(flagValue(args, "--cwd"), "D:/minimax-worktree", "工作树显式交给 --cwd（与 spawn cwd 同值）");
    assert.equal(flagValue(args, "--permission"), "smart", "权限档位固定 smart");
    assert.ok(!args.includes("full") && !args.includes("off"), "绝不带 full/off（full 放行工作目录外写入）");
    assert.equal(flagValue(args, "--output-format"), "stream-json");
    assert.equal(flagValue(args, "--model"), "minimax/MiniMax-M4", "模型按上游 provider/model 语法拼接");
    assert.equal(flagValue(args, "--effort"), null, "reasoning.effort 缺省时不带 --effort（车道表配了 max，派发时带 `--effort max`）");
    assert.equal(flagValue(args, "--session"), null, "首轮不带 --session");
    assert.ok(!args.includes("--append-system-prompt-file"), "预检阶段不创建合同文件、不带该旗标");
  } finally {
    cli.cleanup();
  }
});

test("node 选择：注册表 binary 就是 node 可执行文件（用于起包内 cli.js）；prependArgs 可覆盖入口", async () => {
  const cli = fixtureCli();
  try {
    const pinnedNode = "D:/tools/node24/node.exe";
    const backend = makeBackend(cli.cliJs);
    const compiled = await backend.preflightInvocation(baseAgent({ binary: pinnedNode }), { prompt: "x" });
    assert.equal(compiled.binary, pinnedNode, "binary 写了就用它当 node（装包时用的那个 node）");
    assert.equal(compiled.args[0], cli.cliJs);

    const overridden = await makeBackend(null).preflightInvocation(
      baseAgent({ binary: pinnedNode, prependArgs: ["D:/pkg/@minimax-ai/code/cli.js"] }),
      { prompt: "x" },
    );
    assert.deepEqual(overridden.args, ["D:/pkg/@minimax-ai/code/cli.js", "exec", "--input", "-",
      "--cwd", "D:/minimax-worktree", "--permission", "smart", "--output-format", "stream-json",
      "--model", "minimax/MiniMax-M4"]);
    assert.equal(overridden.binary, pinnedNode);

    // 包入口找不到且没有人工 prependArgs：fail-closed（不退回 .cmd、不用 process.execPath）。
    await assert.rejects(
      () => makeBackend(null).preflightInvocation(baseAgent(), { prompt: "x" }),
      /cannot locate the package entrypoint/,
    );
  } finally {
    cli.cleanup();
  }
});

test("启动参数：模型 id 已带 provider 前缀时原样使用；effort 原样下发", async () => {
  const cli = fixtureCli();
  try {
    const backend = makeBackend(cli.cliJs);
    const compiled = await backend.preflightInvocation(
      baseAgent({ model: { id: "minimax/MiniMax-M4" }, reasoning: { effort: "xhigh" } }),
      { prompt: "hello" },
    );
    const args = compiled.args.slice(1);
    assert.equal(flagValue(args, "--model"), "minimax/MiniMax-M4");
    assert.equal(flagValue(args, "--effort"), "xhigh");
  } finally {
    cli.cleanup();
  }
});

test("续接轮：--session <前任 provider 会话 id>；缺失或 proc_<pid> 占位在派发前拒绝，绝不静默开新会话", async () => {
  const cli = fixtureCli();
  try {
    const backend = makeBackend(cli.cliJs);
    const routing = { mode: "lead_workspace", turn: "resume", opaqueUuid: "opaque-uuid" };
    const resumed = await backend.preflightInvocation(baseAgent(), {
      prompt: "continue",
      sessionReuse: routing,
      priorProviderSessionId: "mvs_b3d83576e0aa4510bb2c32eea337526d",
    });
    assert.equal(flagValue(resumed.args, "--session"), "mvs_b3d83576e0aa4510bb2c32eea337526d");

    await assert.rejects(
      () => backend.preflightInvocation(baseAgent(), { prompt: "continue", sessionReuse: routing }),
      /prior provider session id/i,
    );
    await assert.rejects(
      () => backend.preflightInvocation(baseAgent(), {
        prompt: "continue", sessionReuse: routing, priorProviderSessionId: "proc_424242",
      }),
      /prior provider session id/i,
    );
    const fresh = await backend.preflightInvocation(baseAgent(), {
      prompt: "first", sessionReuse: { mode: "lead_workspace", turn: "first", opaqueUuid: "u" },
    });
    assert.ok(!fresh.args.includes("--session"), "首轮由运行时自建会话，不带 --session");
  } finally {
    cli.cleanup();
  }
});

test("角色合同：只在 spawn 时建临时文件；预检零残留；终态 dispose 删除", async () => {
  const cli = fixtureCli();
  const contract = "ROLE CONTRACT MARKER: minimax-coder\n" + "x".repeat(4096);
  const before = contractDirs().length;
  try {
    const backend = makeBackend(cli.cliJs);
    const preflight = await backend.preflightInvocation(baseAgent(), { prompt: "task", roleContract: contract });
    assert.ok(!preflight.args.includes("--append-system-prompt-file"), "预检不建合同文件、不带该旗标");
    assert.equal(contractDirs().length, before, "预检之后 %TEMP% 下没有合同目录残留");

    // spawn 时创建：桩子进程在 argv 里能看到文件，且此刻文件内容逐字一致。
    const captured = {};
    backend._spawnFn = (binary, args, opts) => {
      const at = args.indexOf("--append-system-prompt-file");
      captured.contractPath = at === -1 ? null : args[at + 1];
      captured.binary = binary;
      captured.opts = opts;
      if (captured.contractPath !== null) captured.content = readFileSync(captured.contractPath, "utf8");
      return makeStubChild({ refuse: true });
    };
    await assert.rejects(() => backend.spawn(baseAgent(), { prompt: "task", roleContract: contract }), /minimax-stub/);
    assert.ok(isAbsolute(captured.contractPath), "合同文件是绝对路径");
    assert.ok(captured.contractPath.startsWith(tmpdir()), "合同文件在 os.tmpdir()，不进工作树");
    assert.equal(captured.content, contract, "合同内容逐字一致");
    assert.equal(captured.binary, "node");
    // spawn 失败路径当场 dispose：不留目录。
    assert.equal(contractDirs().length, before, "spawn 失败后没有合同目录残留");

    // 正常 spawn 后由终态 dispose 删除。
    const okBackend = makeBackend(cli.cliJs);
    okBackend._spawnFn = () => makeStubChild({ refuse: false });
    await okBackend.spawn(baseAgent(), { prompt: "task", roleContract: contract });
    assert.equal(contractDirs().length, before + 1, "运行期合同目录在场（子进程要读它）");
    await okBackend.dispose();
    assert.equal(contractDirs().length, before, "终态 dispose 删除合同目录（无 %TEMP% 残留）");
  } finally {
    cli.cleanup();
  }
});

test("环境：子进程只带允许清单（数据目录/区域），API key 不进子进程 env", async () => {
  const cli = fixtureCli();
  const dataDir = tempDir("wao-minimax-data-");
  const strayName = "WAO_MINIMAX_TEST_STRAY_ENV";
  const previousKey = process.env[API_KEY_ENV];
  process.env[API_KEY_ENV] = "minimax-test-key-value";
  process.env[strayName] = "must-not-leak";
  try {
    const backend = makeBackend(cli.cliJs);
    const agent = baseAgent({ env: { [MINIMAX_DATA_DIR_ENV]: dataDir, [MINIMAX_REGION_ENV]: "cn" } });
    const captured = [];
    backend._spawnFn = (binary, args, opts) => {
      captured.push({ binary, args, opts });
      return makeStubChild({ refuse: true });
    };
    await assert.rejects(() => backend.spawn(agent, { prompt: "env probe" }), /minimax-stub/);
    assert.equal(captured.length, 1);
    const env = captured[0].opts.env;
    assert.equal(env[MINIMAX_DATA_DIR_ENV], dataDir, "私有数据目录来自注册表覆盖的 env");
    assert.equal(env[MINIMAX_REGION_ENV], "cn", "区域来自注册表覆盖的 env（代码不写死）");
    assert.ok(!(API_KEY_ENV in env), "API key 不传给子进程（运行时从车道数据目录的配置取 key）");
    assert.ok(!(strayName in env), "允许清单外的变量不进子进程");
    assert.equal(env.WAO_IN_WORKER, "1", "worker 血统标记照常注入");

    // 就绪检查面不变：凭据名仍在应继承名单里（WAO 自己的进程据此判断 key 在不在）。
    assert.ok(inheritedEnvNames(agent).includes(API_KEY_ENV), "就绪检查仍看 MINIMAX_API_KEY 是否设置");
  } finally {
    if (previousKey === undefined) delete process.env[API_KEY_ENV];
    else process.env[API_KEY_ENV] = previousKey;
    delete process.env[strayName];
    cli.cleanup();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("就绪：只看两件事——MINIMAX_API_KEY 在允许清单里（凭据面）、数据目录在不在（本机探测）", () => {
  const agent = baseAgent();
  assert.deepEqual(inheritedEnvNames(agent).sort(),
    [API_KEY_ENV, MINIMAX_DATA_DIR_ENV, MINIMAX_REGION_ENV].sort(),
    "envPolicy 只放必须的变量名（凭据 + 数据目录 + 区域）");

  // 没写数据目录：onboarding/doctor 都拿得到可行动的点名（missingKeys）。
  const missing = probeMachineWiring(agent, { isFileFn: () => false });
  assert.deepEqual(missing.missingKeys, [MINIMAX_DATA_DIR_ENV]);
  assert.deepEqual(missing.values, {}, "不写占位值");

  // 写了但目录不存在：未就绪（不阻塞派发；doctor 出 WARN）。
  const ghostDir = join(tmpdir(), "wao-minimax-ghost-dir-does-not-exist");
  const ghost = probeMachineWiring(baseAgent({ env: { [MINIMAX_DATA_DIR_ENV]: ghostDir } }), { isFileFn: () => false });
  assert.deepEqual(ghost.unreadyNames, [MINIMAX_DATA_DIR_ENV]);

  // 目录在：就绪。
  const dataDir = tempDir("wao-minimax-ready-");
  try {
    const ready = probeMachineWiring(baseAgent({ env: { [MINIMAX_DATA_DIR_ENV]: dataDir } }), { isFileFn: () => false });
    assert.deepEqual(ready.missingKeys, []);
    assert.deepEqual(ready.unreadyNames, []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }

  // 相对路径不是可信的数据目录（运行时机不同会解析到不同落点）。
  const relative = probeMachineWiring(baseAgent({ env: { [MINIMAX_DATA_DIR_ENV]: "relative/data" } }), { isFileFn: () => false });
  assert.deepEqual(relative.invalidKeys, [MINIMAX_DATA_DIR_ENV]);
});

test("registry：credentialEnv 必填；车道 args 里的托管旗标（权限/工作目录/会话/输出格式等）一律拒绝", () => {
  const normalized = normalizeAgent("minimax", {
    backend: "minimax-code", cwd: ".", credentialEnv: API_KEY_ENV, model: { id: "MiniMax-M4" },
  });
  assert.equal(normalized.backend, "minimax-code");
  assert.throws(
    () => normalizeAgent("minimax", { backend: "minimax-code", cwd: "." }),
    /credentialEnv is required/,
  );
  const managed = ["--permission", "--cwd", "--config", "--profile", "--session", "--continue",
    "--output-format", "--input", "--model", "--effort"];
  for (const flag of managed) {
    assert.throws(
      () => normalizeAgent("minimax", {
        backend: "minimax-code", cwd: ".", credentialEnv: API_KEY_ENV, args: [flag, "x"],
      }),
      /managed by the minimax-code backend/,
      `args 里的 ${flag} 必须被拒绝（会静默覆盖 backend 自己的接线）`,
    );
    assert.throws(
      () => normalizeAgent("minimax", {
        backend: "minimax-code", cwd: ".", credentialEnv: API_KEY_ENV, prependArgs: [flag],
      }),
      /managed by the minimax-code backend/,
      `prependArgs 里的 ${flag} 必须被拒绝`,
    );
    assert.throws(
      () => normalizeAgent("minimax", {
        backend: "minimax-code", cwd: ".", credentialEnv: API_KEY_ENV, args: [`${flag}=value`],
      }),
      /managed by the minimax-code backend/,
      `等号写法 ${flag}=value 同样必须被拒绝（不能靠写法绕过）`,
    );
  }
  // 非托管旗标（ad-hoc）照常放行（如关闭 PTC）。
  assert.doesNotThrow(() => normalizeAgent("minimax", {
    backend: "minimax-code", cwd: ".", credentialEnv: API_KEY_ENV, args: ["--no-ptc"],
  }));
});

test("入口解析：按包内 cli.js 候选找入口；缺省用 PATH node；绝不退回 .cmd", async () => {
  const dir = tempDir("wao-minimax-cli-");
  try {
    const cliJs = join(dir, "cli.js");
    writeFileSync(cliJs, "// fixture\n", "utf8");
    const backend = new MinimaxCodeBackend({ cliCandidates: [join(dir, "absent", "cli.js"), cliJs] });
    const compiled = await backend.preflightInvocation(baseAgent(), { prompt: "x" });
    assert.equal(compiled.binary, "node", "缺省 node 来自 PATH（不是 process.execPath）");
    assert.equal(compiled.args[0], cliJs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("入口发现：非 Windows 从 PATH 上的 mcode 链接认出包内 cli.js；指向包外的不认；Windows 不看 PATH", (t) => {
  const dir = realpathSync(tempDir("wao-minimax-path-"));
  try {
    // npm 在 POSIX 上的布局：<prefix>/bin/mcode 是指向包内脚本的相对软链接。
    const pkg = join(dir, "lib", "node_modules", "@minimax-ai", "code");
    const lookalike = join(dir, "lib", "node_modules", "@minimax-ai", "code-fork");
    for (const root of [pkg, lookalike]) {
      mkdirSync(join(root, "bin"), { recursive: true });
      writeFileSync(join(root, "cli.js"), "// fixture\n", "utf8");
      writeFileSync(join(root, "bin", "mcode.js"), "// fixture\n", "utf8");
    }
    const binWith = (name, target) => {
      const binDir = join(dir, name);
      mkdirSync(binDir);
      symlinkSync(relative(binDir, target), join(binDir, "mcode"), "file");
      return binDir;
    };
    let good;
    try {
      good = binWith("bin", join(pkg, "bin", "mcode.js"));
    } catch (error) {
      if (error?.code !== "EPERM") throw error;
      t.skip("此环境不允许创建文件软链接");
      return;
    }
    const stray = binWith("stray", join(lookalike, "bin", "mcode.js"));
    // 不是链接的同名文件（Windows 上 npm 生成的 shell 包装就长这样）不认。
    const plain = join(dir, "plain");
    mkdirSync(plain);
    writeFileSync(join(plain, "mcode"), "#!/bin/sh\n", "utf8");
    const find = (dirs, platform) => minimaxCliCandidates({ PATH: dirs.join(delimiter) }, { platform });

    assert.deepEqual(find([join(dir, "absent"), stray, plain, good], "linux"), [join(pkg, "cli.js")]);
    assert.deepEqual(find([stray, plain], "darwin"), []);
    assert.deepEqual(find([good], "win32"), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("版本探测：入口没解析出来时如实记未核实，不把 `<binary>`（node）的版本当成 minimax 的版本", async () => {
  // 后端侧：写了 binary（node）但包入口找不到 → resolveInvocationPrefix 抛固定错误；
  // 可靠性与盘点脚本会吞掉这个错、把 resolvedInvocation 置空（harness-inventory 的
  // defaultResolveInvocation）。
  const backend = makeBackend(null);
  await assert.rejects(
    () => backend.preflightInvocation(baseAgent({ binary: "D:/tools/node/node.exe" }), { prompt: "x" }),
    /cannot locate the package entrypoint/,
  );
  let spawnCalls = 0;
  const unresolved = probeRuntimeIdentity({
    backendName: "minimax-code",
    agent: { backend: "minimax-code", binary: "D:/tools/node/node.exe" },
    resolvedInvocation: null,
    spawnFn: () => {
      spawnCalls += 1;
      return { status: 0, stdout: "v22.23.1\n" };
    },
  });
  assert.equal(spawnCalls, 0, "入口没解析出来时不执行 `<binary> --version`");
  assert.equal(unresolved.verified, false, "找不到入口必须如实未核实");
  assert.equal(unresolved.version, null, "不把 node 的版本当 minimax 版本");
  assert.match(unresolved.reason, /entrypoint prefix was not resolved/);

  // 正向对照：入口前缀在场时用 node + cli.js 探版本（指纹/版本都来自真实产物）。
  const resolved = probeRuntimeIdentity({
    backendName: "minimax-code",
    agent: { backend: "minimax-code", binary: "D:/tools/node/node.exe" },
    resolvedInvocation: { binary: "D:/tools/node/node.exe", args: ["D:/pkg/@minimax-ai/code/cli.js"] },
    spawnFn: (binary, args) => ({ status: 0, stdout: `${String(args[0]).endsWith("cli.js") ? "0.8.7" : "wrong-target"}\n` }),
  });
  assert.equal(resolved.verified, true);
  assert.equal(resolved.version, "0.8.7", "探测的是包内 cli.js，不是 node 自己");
});

test("就绪探针里的承重 env 声明：声明了却解析不到 → unreadyNames（只报名字）", () => {
  const probe = probeMachineWiring(baseAgent({ env: { [MINIMAX_DATA_DIR_ENV]: tmpdir() } }), {
    isFileFn: () => false,
    loadBearingEnvDecls: [{ name: MINIMAX_REGION_ENV, kind: "plain" }],
    resolveLoadBearingEnvFull: ({ declared, agentEnv, processEnv }) => {
      const value = agentEnv?.[declared.name] ?? processEnv?.[declared.name];
      return typeof value === "string" && value.length > 0 ? { status: "ok", source: "agent-env" } : { status: "missing", source: null };
    },
  });
  assert.deepEqual(probe.unreadyNames, [MINIMAX_REGION_ENV]);
});
