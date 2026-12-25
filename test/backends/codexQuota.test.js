// test/backends/codexQuota.test.js
//
// 第 220 批（TD-408 第一刀）：codex 后端的额度读取能力 readQuota / quotaContext。
//
// 钉住的声称：
//   - 握手序列恰为 initialize → initialized（通知）→ account/rateLimits/read
//     （params 只有 excludeResetCreditDetails:true），序列里从未出现 consume；
//   - 正常应答投影成闭集形状，输出里没有 accountId / rateLimitUpsell；
//   - 不应答 → timeout，子进程被结束；JSON-RPC 错误 → rpc_error；形状不对 →
//     unexpected_shape；可执行文件不存在/解析不了 → spawn_failed；子进程中途
//     退出、或根本不讲协议 → protocol_error；失败结果不带子进程原文；stdout 里
//     夹杂的非 JSON 行、通知、服务端反向请求、陌生 id 的应答都不影响读取；
//   - 子进程与真实派发同一套起法：车道配置的可执行文件、同一个 buildChildEnv
//     （CODEX_HOME 到达子进程，名单外的变量不进）、windowsHide；stderr 不接管道
//     （子进程灌满 stderr 也照常应答）；
//   - 凭据面：车道 env 里凭据形状的键走派发同一道检查（credential_rejected），
//     不起子进程；
//   - 登录作用域键跟子进程实际收到的 CODEX_HOME 走（进程环境 / 车道 env 覆盖 /
//     用户环境桥 / 未设用默认值）；相对路径按子进程 cwd 解析；Windows 上同名不同
//     大小写的键取子进程真正收到的那个值；
//   - 能力面：工厂按能力查询返回，未知后端得 null；它不是认证能力轴。
//
// 子进程一律是 test/codexAppServerFake.helper.mjs（真 node 子进程，假 app-server）
// ——本文件绝不启动真实 codex、绝不联网。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import { CodexBackend } from "../../src/backends/codex.js";
import { backendFor, quotaReaderFor, BACKEND_CAPABILITY_AXES } from "../../src/backends/factory.js";
import {
  QUOTA_SOURCE, QuotaShapeError, projectRateLimits, quotaScopeKey,
} from "../../src/backends/codexQuota.js";
import {
  QUOTA_STATUSES, QUOTA_READ_FAILED_REASONS, QUOTA_READ_TIMEOUT_MS,
  isQuotaReading, noQuotaSource, quotaReadingFailed,
} from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";
import { WAO_VERSION } from "../../src/version.js";

const FAKE_HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "codexAppServerFake.helper.mjs");
const OBSERVED_AT = "2026-12-04T12:00:00.000Z";
const FIXED_NOW = () => Date.parse(OBSERVED_AT);

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

/** 假 app-server 的车道条目：binary = 真 node，prependArgs = 假 app-server 脚本。 */
function makeEnv(mode = "ok", extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-codex-quota-"));
  const logPath = join(dir, "fake.log");
  const agent = (over = {}) => ({
    id: "sol",
    backend: "codex",
    cwd: dir,
    binary: process.execPath,
    prependArgs: [FAKE_HELPER],
    env: { FAKE_APP_SERVER_MODE: mode, FAKE_APP_SERVER_LOG: logPath, ...extraEnv },
    ...over,
  });
  return { dir, logPath, agent };
}

/** 不读真实 Windows 用户环境的解析器（测试里不碰凭据面）。 */
const noBridge = () => createEnvResolver(async () => undefined);

/** 用户环境桥的假读器：只对给定名字返回值，其余缺席。 */
const bridgeWith = (values) => createEnvResolver(async (name) => values[name]);

/** 车道额度上下文的作用域键：能力调用一次算出 {环境, cwd, 作用域键}。 */
async function scopeKeyOf(backend, agent, opts = {}) {
  const context = await backend.quotaContext(agent, opts);
  assert.equal(context.ok, true, "环境构建成功");
  return context.scopeKey;
}

function readFakeLog(logPath) {
  if (!existsSync(logPath)) return { start: null, requests: [] };
  const lines = readFileSync(logPath, "utf8").split("\n").filter(Boolean);
  const startLine = lines.find((l) => l.startsWith("#start "));
  return {
    start: startLine ? JSON.parse(startLine.slice("#start ".length)) : null,
    requests: lines.filter((l) => !l.startsWith("#start ")).map((l) => JSON.parse(l)),
  };
}

async function waitForExit(pid, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

/** 包一层真实的树杀：既记下"结束子进程被调用"，又照常结束进程。 */
function countingKill(backend) {
  const kills = [];
  const realKill = backend._kill.bind(backend);
  backend._kill = (child) => {
    kills.push(child.pid);
    realKill(child);
  };
  return kills;
}

/** 临时设置进程环境变量并在结束时复原（不打印任何值）。 */
async function withProcessEnv(values, fn) {
  const saved = {};
  for (const name of Object.keys(values)) {
    saved[name] = process.env[name];
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const HANDSHAKE_METHODS = ["initialize", "initialized", "account/rateLimits/read"];
const failedShape = (reasonCode) => ({
  status: "read_failed",
  reasonCode,
  limits: [],
  resetCredits: null,
  ordinaryUsageAllowed: null,
  balances: [],
  observedAt: OBSERVED_AT,
  source: QUOTA_SOURCE,
});

// ════ 1. 真子进程：假 app-server ════

test("readQuota：正常应答 → ok；握手序列、字段、不泄漏 accountId/rateLimitUpsell、子进程收尾", async () => {
  const resetsAt = [1_800_000_000, 1_800_000_600];
  const { dir, logPath, agent } = makeEnv("ok", { FAKE_APP_SERVER_RESETS_AT: resetsAt.join(",") });
  try {
    await withProcessEnv({
      CODEX_HOME: join(dir, "proc-home"),
      WAO_QUOTA_TEST_UNINHERITED: "must-not-pass",
    }, async () => {
      const spawns = [];
      const backend = new CodexBackend();
      const kills = countingKill(backend);
      backend._spawnFn = (binary, args, opts) => {
        spawns.push({ binary, args, opts });
        return spawn(binary, args, opts);
      };

      const result = await backend.readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW });

      assert.deepEqual(result, {
        status: "ok",
        reasonCode: null,
        limits: [
          {
            limitId: "codex",
            limitName: "Codex",
            windows: [
              { windowMins: 300, usedPercent: 37, resetsAt: resetsAt[0], nextRegen: null },
              { windowMins: 10080, usedPercent: 81, resetsAt: resetsAt[1], nextRegen: null },
            ],
          },
          {
            limitId: "review",
            limitName: "Code Review",
            windows: [{ windowMins: null, usedPercent: 0, resetsAt: null, nextRegen: null }],
          },
        ],
        resetCredits: 2,
        ordinaryUsageAllowed: true,
        balances: [],
        observedAt: OBSERVED_AT,
        source: "codex-app-server",
      });

      // 输出里没有账号标识、推销横幅，也没有任何非白名单字段。
      const serialized = JSON.stringify(result);
      for (const banned of ["acct-FAKE_ACCOUNT_SENTINEL", "FAKE_UPSELL_SENTINEL", "Upgrade", "accountId", "rateLimitUpsell", "planType"]) {
        assert.ok(!serialized.includes(banned), `输出不得带 ${banned}`);
      }

      // 起法与真实派发同一套：车道配置的可执行文件 + "app-server" 子命令，windowsHide。
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].binary, process.execPath, "用车道条目的 binary");
      assert.deepEqual(spawns[0].args, [FAKE_HELPER, "app-server"], "prependArgs 之后恰一个 app-server");
      assert.equal(spawns[0].opts.windowsHide, true, "子进程 windowsHide");
      assert.equal(spawns[0].opts.cwd, dir, "工作目录 = 车道 cwd");
      assert.deepEqual(spawns[0].opts.stdio, ["pipe", "pipe", "ignore"],
        "stdin/stdout 是 JSON-RPC 管道，stderr 不读也不留（ignore）");
      assert.equal(kills.length, 1, "拿到响应后结束子进程（恰一次）");

      // 子进程环境由 buildChildEnv 构建：CODEX_HOME（继承名单内）到达，名单外变量不进。
      const { start, requests } = readFakeLog(logPath);
      assert.deepEqual(start.argv, ["app-server"], "假 app-server 的 argv[2..]：脚本路径之后恰一个 app-server");
      assert.equal(start.codexHome, join(dir, "proc-home"), "CODEX_HOME 经同一个 buildChildEnv 到达子进程");
      assert.equal(start.uninherited, null, "不在继承名单的进程变量不进子进程");

      // 握手序列：恰三条，第三条的 params 只有 excludeResetCreditDetails。
      assert.deepEqual(requests, [
        { id: 1, method: "initialize", params: { clientInfo: { name: "wao", version: WAO_VERSION } } },
        { method: "initialized" },
        { id: 2, method: "account/rateLimits/read", params: { excludeResetCreditDetails: true } },
      ]);
      assert.ok(!requests.some((r) => /consume/.test(JSON.stringify(r))), "请求序列里从未出现 consume");
      assert.deepEqual(requests.map((r) => r.method), HANDSHAKE_METHODS);

      // 子进程真的结束了。
      assert.ok(await waitForExit(start.pid), "读完后子进程已结束");
    });
  } finally { cleanupDir(dir); }
});

test("readQuota：车道 env 的 CODEX_HOME 压过进程环境（与派发同一优先级）", async () => {
  const { dir, logPath, agent } = makeEnv("ok");
  try {
    await withProcessEnv({ CODEX_HOME: join(dir, "proc-home") }, async () => {
      await new CodexBackend().readQuota(agent({ env: { ...agent().env, CODEX_HOME: join(dir, "agent-home") } }), { resolver: noBridge() });
      const { start } = readFakeLog(logPath);
      assert.equal(start.codexHome, join(dir, "agent-home"), "车道声明的 CODEX_HOME 生效");
      assert.ok(await waitForExit(start.pid));
    });
  } finally { cleanupDir(dir); }
});

test("readQuota：用户环境桥——CODEX_HOME 只在用户级环境里时同样到达子进程（派发同一条桥）", async () => {
  const { dir, logPath, agent } = makeEnv("ok");
  try {
    await withProcessEnv({ CODEX_HOME: undefined }, async () => {
      await new CodexBackend().readQuota(agent(), { resolver: bridgeWith({ CODEX_HOME: join(dir, "user-env-home") }) });
      const { start } = readFakeLog(logPath);
      assert.equal(start.codexHome, join(dir, "user-env-home"), "用户级 CODEX_HOME 经桥到达子进程");
      assert.ok(await waitForExit(start.pid));
    });
  } finally { cleanupDir(dir); }
});

test("readQuota：夹杂的无关输出不打断握手——非 JSON 行、通知、服务端反向请求、陌生 id 的应答", async () => {
  for (const mode of ["noise", "nonjson"]) {
    const { dir, logPath, agent } = makeEnv(mode);
    try {
      const result = await new CodexBackend().readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW });
      assert.equal(result.status, "ok", `mode=${mode}`);
      assert.equal(result.observedAt, OBSERVED_AT);
      assert.deepEqual(result.limits.map((l) => l.limitId), ["codex", "review"]);
      const { start, requests } = readFakeLog(logPath);
      assert.deepEqual(requests.map((r) => r.method), HANDSHAKE_METHODS, "仍只有三条：反向请求没有被应答");
      assert.ok(await waitForExit(start.pid), `mode=${mode} 子进程已结束`);
    } finally { cleanupDir(dir); }
  }
});

test("readQuota：不应答 → timeout，子进程被结束，结果不带原文", async () => {
  const { dir, logPath, agent } = makeEnv("silent");
  try {
    const backend = new CodexBackend();
    const kills = countingKill(backend);
    // 预算给到 2 秒：足够假 app-server 起来并答完 initialize（机器再忙也不会在握手
    // 之前就超时），随后的沉默由这个预算收口。
    const startedAt = Date.now();
    const result = await backend.readQuota(agent(), { resolver: noBridge(), timeoutMs: 2_000, now: FIXED_NOW });
    assert.deepEqual(result, failedShape("timeout"));
    assert.ok(Date.now() - startedAt < 10_000, "按给定的超时收口，不拖到默认 15 秒");
    const { start, requests } = readFakeLog(logPath);
    assert.deepEqual(requests.map((r) => r.method), HANDSHAKE_METHODS, "三条都已发出");
    assert.equal(kills.length, 1, "超时后结束子进程");
    assert.ok(await waitForExit(start.pid), "子进程已结束");
  } finally { cleanupDir(dir); }
});

test("readQuota：JSON-RPC 错误 → rpc_error，错误原文不进结果", async () => {
  const { dir, logPath, agent } = makeEnv("rpc_error");
  try {
    const result = await new CodexBackend().readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.deepEqual(result, failedShape("rpc_error"));
    assert.ok(!JSON.stringify(result).includes("FAKE_RAW_ERROR_TEXT"), "错误信息不回显响应原文");
    const { start } = readFakeLog(logPath);
    assert.ok(await waitForExit(start.pid));
  } finally { cleanupDir(dir); }
});

test("readQuota：形状不对 → unexpected_shape", async () => {
  const { dir, logPath, agent } = makeEnv("bad_shape");
  try {
    const result = await new CodexBackend().readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.deepEqual(result, failedShape("unexpected_shape"));
    const { start } = readFakeLog(logPath);
    assert.ok(await waitForExit(start.pid));
  } finally { cleanupDir(dir); }
});

test("readQuota：根本不讲协议（只吐非 JSON 就退出）→ protocol_error；握手后中途退出 → protocol_error", async () => {
  for (const mode of ["garbage", "die"]) {
    const { dir, logPath, agent } = makeEnv(mode);
    try {
      const result = await new CodexBackend().readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW, timeoutMs: 5_000 });
      assert.deepEqual(result, failedShape("protocol_error"), `mode=${mode}`);
      const { start } = readFakeLog(logPath);
      assert.ok(await waitForExit(start.pid), `mode=${mode} 子进程已结束`);
    } finally { cleanupDir(dir); }
  }
});

test("readQuota：可执行文件不存在 / 解析不了 → spawn_failed（不启动任何进程）", async () => {
  const missing = makeEnv("ok");
  try {
    const result = await new CodexBackend().readQuota(
      missing.agent({ binary: join(missing.dir, "no-such-node.exe"), prependArgs: [] }),
      { resolver: noBridge(), now: FIXED_NOW },
    );
    assert.deepEqual(result, failedShape("spawn_failed"));
    assert.equal(existsSync(missing.logPath), false, "没有任何进程起来写日志");
  } finally { cleanupDir(missing.dir); }

  const unresolvable = makeEnv("ok");
  try {
    const backend = new CodexBackend();
    backend.resolveBinary = async () => { throw new Error("no codex on this machine"); };
    const bare = unresolvable.agent({ binary: undefined, prependArgs: undefined });
    const result = await backend.readQuota(bare, { resolver: noBridge(), now: FIXED_NOW });
    assert.deepEqual(result, failedShape("spawn_failed"));
    assert.equal(existsSync(unresolvable.logPath), false);
  } finally { cleanupDir(unresolvable.dir); }
});

test("入口解析：Windows 安装目录里有 codex.js 就用 node 起它；没有（含 Linux、macOS）用 PATH 上的 codex", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-codex-entry-"));
  try {
    const binDir = join(dir, "bin");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "codex.cmd"), "");
    const agent = { id: "sol", backend: "codex", cwd: dir };
    const onPath = { PATH: binDir, PATHEXT: ".CMD" };
    // TD-496 新增 npm_config_prefix、homedir 与 npm root -g 回退：隔离到空 home 并清掉 npm 注入的前缀，
    // 避免本机真实全局 codex.js 被当成命中（PATH 只有 binDir 无 npm，npm root -g 兜底也不会起子进程）。
    const emptyHome = join(dir, "empty-home");
    mkdirSync(emptyHome);
    const isolatedNpm = {
      npm_config_prefix: undefined, NPM_CONFIG_PREFIX: undefined,
      USERPROFILE: emptyHome, HOME: emptyHome,
    };

    await withProcessEnv({ ...onPath, ...isolatedNpm, APPDATA: undefined, LOCALAPPDATA: undefined }, async () => {
      // 非 Windows 原样交给 spawn 走 PATH；Windows 上由基类按 PATH 找到实际文件。
      const binary = process.platform === "win32" ? join(binDir, "codex.cmd") : "codex";
      assert.deepEqual(await new CodexBackend().resolveInvocationPrefix(agent), { binary, args: [] });
    });

    const appData = join(dir, "appdata");
    const jsDir = join(appData, "npm", "node_modules", "@openai", "codex", "bin");
    mkdirSync(jsDir, { recursive: true });
    writeFileSync(join(jsDir, "codex.js"), "");
    await withProcessEnv({ ...onPath, ...isolatedNpm, APPDATA: appData, LOCALAPPDATA: undefined }, async () => {
      assert.deepEqual(await new CodexBackend().resolveInvocationPrefix(agent), {
        binary: process.execPath,
        args: [`${appData}/npm/node_modules/@openai/codex/bin/codex.js`],
      });
    });
  } finally { cleanupDir(dir); }
});

test("readQuota：失败结果从不抛出，也不带任何自由文本", async () => {
  assert.equal(QUOTA_READ_TIMEOUT_MS, 15_000, "默认超时 15 秒（钉常量，不真等）");
  const { dir, agent } = makeEnv("silent");
  try {
    const backend = new CodexBackend();
    // 解析器抛错（读不到环境）也不上抛：归 spawn_failed。
    const result = await backend.readQuota(agent(), {
      resolver: { resolve: async () => { throw new Error("resolver exploded RAW_TEXT"); } },
      now: FIXED_NOW,
      timeoutMs: 300,
    });
    assert.ok(QUOTA_STATUSES.includes(result.status));
    assert.ok(QUOTA_READ_FAILED_REASONS.includes(result.reasonCode));
    assert.ok(!JSON.stringify(result).includes("RAW_TEXT"));
    const { start } = readFakeLog(join(dir, "fake.log"));
    if (start) assert.ok(await waitForExit(start.pid));
  } finally { cleanupDir(dir); }
});

test("readQuota：子进程先把 stderr 灌满再应答也不阻塞——stderr 不接管道（stdio: ignore）", async () => {
  const { dir, logPath, agent } = makeEnv("stderr_flood");
  try {
    const result = await new CodexBackend().readQuota(agent(), {
      resolver: noBridge(), now: FIXED_NOW, timeoutMs: 5_000,
    });
    assert.equal(result.status, "ok", "stderr 写满不会把读取拖到超时");
    assert.deepEqual(result.limits.map((l) => l.limitId), ["codex", "review"], "应答照常投影");
    const { start, requests } = readFakeLog(logPath);
    assert.deepEqual(requests.map((r) => r.method), HANDSHAKE_METHODS, "握手照常走完");
    assert.ok(await waitForExit(start.pid), "子进程已结束");
  } finally { cleanupDir(dir); }
});

test("readQuota：车道 env 带凭据形状的键 → credential_rejected（与派发同一道检查），不起子进程", async () => {
  for (const name of ["OPENAI_API_KEY", "LANE_ACCESS_TOKEN", "SOME_SECRET"]) {
    const { dir, logPath, agent } = makeEnv("ok");
    try {
      const laneAgent = agent({ env: { ...agent().env, [name]: "test-secret-value" } });
      const result = await new CodexBackend().readQuota(laneAgent, { resolver: noBridge(), now: FIXED_NOW });
      assert.deepEqual(result, failedShape("credential_rejected"), name);
      assert.equal(existsSync(logPath), false, `没有起子进程（${name}）`);
    } finally { cleanupDir(dir); }
  }
});

// ════ 2. 纯函数：响应投影 ════

const window = (over = {}) => ({ usedPercent: 10, windowDurationMins: 60, resetsAt: 1_800_000_000, ...over });

test("projectRateLimits：优先 rateLimitsByLimitId（键在 limitId 为空时顶上），没有才退回 rateLimits", () => {
  const byId = projectRateLimits({
    rateLimits: { limitId: "legacy", limitName: "Legacy", primary: window(), secondary: null },
    rateLimitsByLimitId: {
      codex: { limitId: "codex", limitName: "Codex", primary: window(), secondary: window() },
      extra: { limitId: null, limitName: null, primary: null, secondary: window({ usedPercent: 0 }) },
    },
    ordinaryUsageAllowed: false,
    rateLimitResetCredits: { availableCount: 0 },
  }, OBSERVED_AT);
  assert.equal(byId.status, "ok");
  assert.deepEqual(byId.limits.map((l) => [l.limitId, l.limitName, l.windows.length]), [
    ["codex", "Codex", 2],
    ["extra", null, 1], // limitId 缺失用映射键；limitName 缺失如实为 null
  ]);
  assert.equal(byId.resetCredits, 0, "0 张也是事实，不折叠成 null");
  assert.equal(byId.ordinaryUsageAllowed, false);

  for (const absent of [null, undefined, {}]) {
    const fallback = projectRateLimits({
      rateLimits: { limitId: "legacy", limitName: "Legacy", primary: window(), secondary: null },
      rateLimitsByLimitId: absent,
    }, OBSERVED_AT);
    assert.deepEqual(fallback.limits, [{ limitId: "legacy", limitName: "Legacy", windows: [{ windowMins: 60, usedPercent: 10, resetsAt: 1_800_000_000, nextRegen: null }] }],
      `rateLimitsByLimitId=${JSON.stringify(absent)} 时退回单桶 rateLimits`);
  }
});

test("projectRateLimits：重置券与可正常用量缺失如实为 null；窗口里可空的字段保留 null；超长标签截断", () => {
  const reading = projectRateLimits({
    rateLimits: {
      limitId: "x".repeat(500),
      limitName: "y".repeat(500),
      primary: { usedPercent: 100, windowDurationMins: null, resetsAt: null },
      secondary: null,
    },
    ordinaryUsageAllowed: null,
    rateLimitResetCredits: null,
  }, OBSERVED_AT);
  assert.equal(reading.resetCredits, null);
  assert.equal(reading.ordinaryUsageAllowed, null);
  assert.deepEqual(reading.limits[0].windows, [{ windowMins: null, usedPercent: 100, resetsAt: null, nextRegen: null }]);
  assert.deepEqual(reading.balances, [], "codex 侧没有余额通道：balances 如实为空");
  assert.ok(reading.limits[0].limitId.length <= 120 && reading.limits[0].limitName.length <= 120, "来自网络的标签有长度上界");

  const noReading = projectRateLimits({ rateLimits: { primary: null, secondary: null } }, OBSERVED_AT);
  assert.deepEqual(noReading.limits, [{ limitId: null, limitName: null, windows: [] }], "没有窗口的额度项照样列出（不凭空造窗口）");
});

test("projectRateLimits：形状不对一律 QuotaShapeError（不猜、不部分采纳）", () => {
  const good = { rateLimits: { primary: window() } };
  const bad = [
    null,
    "string result",
    [],
    { ...good, rateLimitsByLimitId: [] },
    { ...good, rateLimitsByLimitId: { codex: null } },
    { ...good, rateLimitsByLimitId: { codex: { primary: { windowDurationMins: 5 } } } }, // 缺 usedPercent
    { ...good, rateLimitsByLimitId: { codex: { primary: { usedPercent: "37" } } } }, // 类型不对
    { ...good, rateLimitsByLimitId: { codex: { primary: "primary-window" } } },
    { ordinaryUsageAllowed: "yes", rateLimits: { primary: window() } },
    { rateLimits: { primary: window() }, rateLimitResetCredits: { availableCount: "two" } },
    { rateLimits: { primary: window() }, rateLimitResetCredits: "credits" },
    { rateLimits: null },
    { rateLimits: "not-an-object" },
    {},
  ];
  for (const [i, input] of bad.entries()) {
    assert.throws(() => projectRateLimits(input, OBSERVED_AT), QuotaShapeError, `用例 ${i}：${JSON.stringify(input)}`);
  }
});

// ════ 3. 登录作用域键 ════

test("quotaScopeKey：生效的 CODEX_HOME → 规范化路径；没设用默认值；Windows 下大小写与尾斜杠不分裂", () => {
  const def = quotaScopeKey({}, { homedir: () => "C:/Users/<you>", platform: "win32" });
  assert.equal(def, "c:\\users\\<you>\\.codex", "没设时用 <主目录>/.codex 的规范化路径");
  assert.equal(quotaScopeKey({ CODEX_HOME: "C:\\Homes\\A\\" }, { platform: "win32" }), "c:\\homes\\a", "去尾斜杠、小写");
  assert.equal(quotaScopeKey({ Codex_Home: "c:\\homes\\a" }, { platform: "win32" }), "c:\\homes\\a", "环境名大小写不敏感");
  assert.equal(
    quotaScopeKey({ CODEX_HOME: "/homes/A/", Other: "x" }, { platform: "linux" }),
    "/homes/A", "非 Windows 保留大小写",
  );
  assert.notEqual(
    quotaScopeKey({ CODEX_HOME: "C:\\Homes\\A" }, { platform: "win32" }),
    quotaScopeKey({ CODEX_HOME: "C:\\Homes\\B" }, { platform: "win32" }),
  );
});

test("quotaContext：同一登录作用域给同一个键，不同的分开——进程环境 / 车道 env / 用户环境桥 / 默认值", async () => {
  const backend = new CodexBackend();
  const base = { id: "sol", backend: "codex", cwd: "D:/wao-quota-scope" };
  // 本机形状的绝对路径：Windows 带盘符、键转小写；其他系统 / 开头、保留大小写。
  const onWindows = process.platform === "win32";
  const home = (name) => (onWindows ? `C:\\Homes\\${name}` : `/homes/${name}`);
  const key = (name) => (onWindows ? `c:\\homes\\${name.toLowerCase()}` : `/homes/${name}`);
  await withProcessEnv({ CODEX_HOME: undefined }, async () => {
    const byDefault = await scopeKeyOf(backend, base, { resolver: noBridge() });
    assert.equal(byDefault, quotaScopeKey({}, { homedir }), "未设 → 默认作用域");
    assert.equal(await scopeKeyOf(backend, { ...base, id: "astra" }, { resolver: noBridge() }), byDefault, "两条未设的车道同键");

    const bridged = await scopeKeyOf(backend, base, { resolver: bridgeWith({ CODEX_HOME: home("Bridged") }) });
    assert.equal(bridged, key("Bridged"), "用户级环境里的 CODEX_HOME 进键");

    await withProcessEnv({ CODEX_HOME: home("Process") }, async () => {
      const fromProcess = await scopeKeyOf(backend, base, { resolver: noBridge() });
      assert.equal(fromProcess, key("Process"), "进程环境进键");
      const fromAgent = await scopeKeyOf(backend,
        { ...base, env: { CODEX_HOME: home("Agent") } }, { resolver: noBridge() },
      );
      assert.equal(fromAgent, key("Agent"), "车道 env 压过进程环境——与派发同一优先级");
      assert.equal(new Set([byDefault, bridged, fromProcess, fromAgent]).size, 4, "四个作用域四个键");
    });
  });
});

test("quotaContext：相对路径的 CODEX_HOME 按子进程（车道）的 cwd 解析——cwd 不同就是两个登录作用域", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-codex-quota-rel-"));
  const cwds = { sol: join(dir, "lane-sol"), astra: join(dir, "lane-astra") };
  mkdirSync(cwds.sol, { recursive: true });
  mkdirSync(cwds.astra, { recursive: true });
  const logPath = join(dir, "fake.log");
  const relativeHome = "codex-home";
  const laneAgent = (id) => ({
    id,
    backend: "codex",
    cwd: cwds[id],
    binary: process.execPath,
    prependArgs: [FAKE_HELPER],
    env: { FAKE_APP_SERVER_MODE: "ok", FAKE_APP_SERVER_LOG: logPath, CODEX_HOME: relativeHome },
  });
  try {
    const backend = new CodexBackend();
    const solScope = await scopeKeyOf(backend, laneAgent("sol"), { resolver: noBridge() });
    const astraScope = await scopeKeyOf(backend, laneAgent("astra"), { resolver: noBridge() });
    assert.notEqual(solScope, astraScope, "同一条相对路径落在两个车道目录上：两个作用域，不能共用读数");
    assert.equal(solScope, quotaScopeKey({ CODEX_HOME: relativeHome }, { cwd: cwds.sol }),
      "作用域按子进程 cwd 解析相对路径");
    assert.equal(astraScope, quotaScopeKey({ CODEX_HOME: relativeHome }, { cwd: cwds.astra }));

    // 真子进程：两条车道各起一次；子进程收到的仍是那条相对路径，但 cwd 是各自车道的。
    await backend.readQuota(laneAgent("sol"), { resolver: noBridge(), now: FIXED_NOW });
    await backend.readQuota(laneAgent("astra"), { resolver: noBridge(), now: FIXED_NOW });
    const starts = readFileSync(logPath, "utf8").split("\n").filter((l) => l.startsWith("#start "))
      .map((l) => JSON.parse(l.slice("#start ".length)));
    assert.equal(starts.length, 2, "两个作用域各读一次");
    assert.deepEqual(starts.map((s) => s.cwd).sort(), [cwds.sol, cwds.astra].sort(), "子进程 cwd = 车道 cwd");
    for (const start of starts) assert.equal(start.codexHome, relativeHome, "子进程收到的是同一条相对路径");
  } finally { cleanupDir(dir); }
});

test("quotaContext：Windows 同名不同大小写的 CODEX_HOME——缓存键取子进程真正收到的值", { skip: process.platform !== "win32" }, async () => {
  const { dir, logPath, agent } = makeEnv("ok");
  try {
    await withProcessEnv({ CODEX_HOME: join(dir, "inherited-home") }, async () => {
      // 车道 env 再写一个小写变体：两条键都进子进程环境对象，但 Windows 上子进程只
      // 收到大小写排序最前的那一个（实测；钉在真子进程的观察上）。
      const laneAgent = agent({ env: { ...agent().env, codex_home: join(dir, "agent-lower-home") } });
      const backend = new CodexBackend();
      const scope = await scopeKeyOf(backend, laneAgent, { resolver: noBridge() });
      await backend.readQuota(laneAgent, { resolver: noBridge(), now: FIXED_NOW });
      const { start } = readFakeLog(logPath);
      assert.equal(start.codexHome, join(dir, "inherited-home"), "子进程实际收到的是继承的 CODEX_HOME");
      assert.equal(scope, quotaScopeKey({ CODEX_HOME: join(dir, "inherited-home") }),
        "缓存键用的就是子进程实际收到的那个值");
    });
  } finally { cleanupDir(dir); }
});

test("quotaContext：环境构建不了（车道 env 带向下派发豁免标记）→ spawn_failed，不抛出", async () => {
  const backend = new CodexBackend();
  const rejected = { id: "sol", backend: "codex", cwd: "D:/wao-quota-scope", env: { WAO_ALLOW_NESTED_DISPATCH: "1" } };
  const context = await backend.quotaContext(rejected, { resolver: noBridge() });
  assert.deepEqual(context, { ok: false, reasonCode: "spawn_failed" });
  const reading = await backend.readQuota(rejected, { resolver: noBridge(), now: FIXED_NOW });
  assert.deepEqual(reading, failedShape("spawn_failed"));
});

test("quotaContext：凭据形状的键走派发的同一道检查 → credential_rejected，不起子进程", async () => {
  const { dir, logPath, agent } = makeEnv("ok");
  try {
    const laneAgent = agent({ env: { ...agent().env, OPENAI_API_KEY: "test-secret-value" } });
    const backend = new CodexBackend();
    const context = await backend.quotaContext(laneAgent, { resolver: noBridge() });
    assert.deepEqual(context, { ok: false, reasonCode: "credential_rejected" }, "能力调用就给闭集原因，不碰环境");
    assert.equal(existsSync(logPath), false, "没有起子进程");
  } finally { cleanupDir(dir); }
});

// ════ 4. 能力面 ════

test("能力面：七个后端都有 readQuota/quotaContext（来源标签各归各）；工厂按能力查询；未知后端得 null；不是认证能力轴", () => {
  const expectedSources = {
    "codex": "codex-app-server",
    "deepseek-acp": "provider-quota-api",
    "zcode": "provider-quota-api",
    "minimax-code": "provider-quota-api",
    "antigravity-cli": "antigravity-usage",
    "claude-code": "claude-rate-limit-event",
    "kimi-web": "provider-quota-api",
  };
  for (const [name, source] of Object.entries(expectedSources)) {
    const spec = name === "kimi-web"
      ? { backend: name, serveUrl: "http://127.0.0.1:4310", cwd: "D:/x", model: { id: "kimi-code/k3" }, tokenEnv: "T" }
      : { backend: name, cwd: "D:/x" };
    const backend = backendFor(spec);
    assert.equal(typeof backend.readQuota, "function", `${name} 实现额度读取`);
    assert.equal(typeof backend.quotaContext, "function", `${name} 实现读取上下文`);
    assert.equal(backend.quotaSource, source, `${name} 的来源标签`);
    const reader = quotaReaderFor(spec);
    assert.equal(reader.source, source, `${name} 经工厂拿到同一来源标签`);
    assert.equal(typeof reader.contextOf, "function");
    assert.equal(typeof reader.read, "function");
  }
  assert.equal(quotaReaderFor({ backend: "no-such-backend" }), null, "未知后端不猜");
  assert.ok(!BACKEND_CAPABILITY_AXES.some((axis) => /quota/i.test(axis)), "额度读取不是认证能力轴");
});

// ════ 5. 后端产出与闭集形状对得上 ════

test("后端产出的读数都是闭集形状：ok 投影、各种失败、以及真子进程路径的结果都过 isQuotaReading", async () => {
  const okShape = projectRateLimits({
    rateLimitsByLimitId: { codex: { limitId: "codex", limitName: "Codex", primary: window(), secondary: null, planType: "pro" } },
    ordinaryUsageAllowed: null, rateLimitResetCredits: null, accountId: "acct-FAKE_ACCOUNT_SENTINEL",
  }, OBSERVED_AT);
  assert.equal(isQuotaReading(okShape), true, "ok 投影过得了消费侧的收口（非白名单字段没被带出来）");
  for (const reason of QUOTA_READ_FAILED_REASONS) {
    assert.equal(isQuotaReading(quotaReadingFailed(reason, OBSERVED_AT, QUOTA_SOURCE)), true, `read_failed/${reason}`);
  }
  assert.equal(isQuotaReading(noQuotaSource(OBSERVED_AT)), true);

  // 真子进程路径（假 app-server）的 ok 与失败读数同样过。
  const good = makeEnv("ok");
  const bad = makeEnv("rpc_error");
  try {
    const backend = new CodexBackend();
    const okReading = await backend.readQuota(good.agent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.equal(isQuotaReading(okReading), true);
    const failedReading = await backend.readQuota(bad.agent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.equal(isQuotaReading(failedReading), true);
  } finally {
    cleanupDir(good.dir);
    cleanupDir(bad.dir);
  }
});

test("readQuota：注入的 spawn 没给 stdio 管道 → spawn_failed，并把那个子进程结束掉", async () => {
  const { dir, agent } = makeEnv("ok");
  try {
    const backend = new CodexBackend();
    let killed = 0;
    backend._spawnFn = () => ({ pid: 424242, exitCode: null, signalCode: null, kill: () => { killed += 1; } });
    const result = await backend.readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.deepEqual(result, failedShape("spawn_failed"));
    assert.equal(killed, 1, "没留活的子进程");
  } finally { cleanupDir(dir); }
});
