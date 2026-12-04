// test/backends/codexQuota.test.js
//
// 第 220 批（TD-408 第一刀）：codex 后端的额度只读能力 readQuota / quotaScope。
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
//     （CODEX_HOME 到达子进程，名单外的变量不进）、windowsHide；
//   - 登录作用域键跟生效的 CODEX_HOME 走（进程环境 / 车道 env 覆盖 / 用户环境桥 /
//     未设用默认值）；
//   - 能力面：只有 codex 后端有这两个方法，工厂按能力查询返回，其余后端与未知
//     后端得 null；它不是认证能力轴。
//
// 子进程一律是 test/codexAppServerFake.helper.mjs（真 node 子进程，假 app-server）
// ——本文件绝不启动真实 codex、绝不联网。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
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
              { kind: "primary", windowMins: 300, usedPercent: 37, resetsAt: resetsAt[0] },
              { kind: "secondary", windowMins: 10080, usedPercent: 81, resetsAt: resetsAt[1] },
            ],
          },
          {
            limitId: "review",
            limitName: "Code Review",
            windows: [{ kind: "primary", windowMins: null, usedPercent: 0, resetsAt: null }],
          },
        ],
        resetCredits: 2,
        ordinaryUsageAllowed: true,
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
      assert.deepEqual(spawns[0].opts.stdio, ["pipe", "pipe", "pipe"], "stdio 三路管道（JSON-RPC 走 stdio）");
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
    assert.deepEqual(fallback.limits, [{ limitId: "legacy", limitName: "Legacy", windows: [{ kind: "primary", windowMins: 60, usedPercent: 10, resetsAt: 1_800_000_000 }] }],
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
  assert.deepEqual(reading.limits[0].windows, [{ kind: "primary", windowMins: null, usedPercent: 100, resetsAt: null }]);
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

test("quotaScope：同一登录作用域给同一个键，不同的分开——进程环境 / 车道 env / 用户环境桥 / 默认值", async () => {
  const backend = new CodexBackend();
  const base = { id: "sol", backend: "codex", cwd: "D:/wao-quota-scope" };
  await withProcessEnv({ CODEX_HOME: undefined }, async () => {
    const byDefault = await backend.quotaScope(base, { resolver: noBridge() });
    assert.equal(byDefault, quotaScopeKey({}, { homedir }), "未设 → 默认作用域");
    assert.equal(await backend.quotaScope({ ...base, id: "astra" }, { resolver: noBridge() }), byDefault, "两条未设的车道同键");

    const bridged = await backend.quotaScope(base, { resolver: bridgeWith({ CODEX_HOME: "C:\\Homes\\Bridged" }) });
    assert.equal(bridged, "c:\\homes\\bridged", "用户级环境里的 CODEX_HOME 进键");

    await withProcessEnv({ CODEX_HOME: "C:\\Homes\\Process" }, async () => {
      const fromProcess = await backend.quotaScope(base, { resolver: noBridge() });
      assert.equal(fromProcess, "c:\\homes\\process", "进程环境进键");
      const fromAgent = await backend.quotaScope(
        { ...base, env: { CODEX_HOME: "C:\\Homes\\Agent" } }, { resolver: noBridge() },
      );
      assert.equal(fromAgent, "c:\\homes\\agent", "车道 env 压过进程环境——与派发同一优先级");
      assert.equal(new Set([byDefault, bridged, fromProcess, fromAgent]).size, 4, "四个作用域四个键");
    });
  });
});

test("quotaScope：环境构建不了（车道 env 带向下派发豁免标记）→ null，不抛出", async () => {
  const backend = new CodexBackend();
  const scope = await backend.quotaScope(
    { id: "sol", backend: "codex", cwd: "D:/wao-quota-scope", env: { WAO_ALLOW_NESTED_DISPATCH: "1" } },
    { resolver: noBridge() },
  );
  assert.equal(scope, null);
  const reading = await backend.readQuota(
    { id: "sol", backend: "codex", cwd: "D:/wao-quota-scope", env: { WAO_ALLOW_NESTED_DISPATCH: "1" } },
    { resolver: noBridge(), now: FIXED_NOW },
  );
  assert.deepEqual(reading, failedShape("spawn_failed"));
});

// ════ 4. 能力面 ════

test("能力面：只有 codex 后端有 readQuota/quotaScope；工厂按能力查询，其余后端与未知后端得 null；不是认证能力轴", () => {
  const codex = backendFor({ backend: "codex" });
  assert.equal(typeof codex.readQuota, "function");
  assert.equal(typeof codex.quotaScope, "function");
  assert.equal(codex.quotaSource, QUOTA_SOURCE);

  const reader = quotaReaderFor({ backend: "codex" });
  assert.equal(reader.source, "codex-app-server");
  assert.equal(typeof reader.scopeOf, "function");
  assert.equal(typeof reader.read, "function");

  const others = [
    ["claude-code", { backend: "claude-code", cwd: "D:/x" }],
    ["deepseek-acp", { backend: "deepseek-acp", cwd: "D:/x" }],
    ["kimi-web", { backend: "kimi-web", serveUrl: "http://127.0.0.1:4310", cwd: "D:/x", model: { id: "kimi-code/k3" }, tokenEnv: "T" }],
    ["zcode", { backend: "zcode", cwd: "D:/x" }],
  ];
  for (const [name, spec] of others) {
    const backend = backendFor(spec);
    assert.equal(typeof backend.readQuota, "undefined", `${name} 不实现额度读取`);
    assert.equal(typeof backend.quotaScope, "undefined", `${name} 不实现作用域键`);
    assert.equal(quotaReaderFor(spec), null, `${name} 没有额度数据源`);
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
