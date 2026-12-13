// test/backends/cliQuota.test.js
//
// 命令行来源的额度读取（src/backends/cliQuota.js）与两个后端的接线
// （antigravity-cli 的 `usage --json`、claude-code 的最小 haiku 调用）。
//
// 钉住的声称：
//   - 子进程与真实派发同一套起法：车道入口（binary + prependArgs）之后恰接额度
//     子命令；windowsHide；stderr 不接管道（ignore）；环境来自 quotaProcessEnv
//     （backend 自持名以 runtimeEnv 为唯一权威——agy 的 USERPROFILE/HOME、claude 的
//     CLAUDE_CONFIG_DIR 反设剥离）；拿到响应（或超时/超限）后子进程被结束；
//   - stdout 有界：超限收 unexpected_shape 并结束子进程；
//   - 不应答 → timeout 且子进程被结束；可执行文件不存在 → spawn_failed；
//   - 投影：agy 只取 id 以 gemini- 开头的桶（已用 = 1 − remaining_fraction，重置 =
//     reset_time，可能缺）；claude 取第一条 rate_limit_event（五小时窗 300 分钟、
//     seven_day 开头的 10080 分钟，其余键各单列一个额度项；rejected → 可正常用量
//     = false）；
//   - claude 只在车道用 CLAUDE_CODE_OAUTH_TOKEN 时有数据源（缺席归
//     credential_missing，不起进程）；一次性 CLAUDE_CONFIG_DIR 建在 os.tmpdir()、
//     读完立即删（失败路径同样）；同一份令牌同一作用域（共用一次读取）；令牌值
//     不进任何日志；
//   - 凭据面：车道 env 带凭据形状的键 → credential_rejected（与派发同一道检查）。
//
// 子进程一律是 test/cliQuotaFake.helper.mjs（真 node 子进程）。绝不启动真实
// `agy` / `claude`、绝不联网、不读真实的 Windows 用户环境。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

import { AntigravityCliBackend } from "../../src/backends/antigravityCli.js";
import { ClaudeCodeBackend, QUOTA_PROMPT_ARGS, projectClaudeRateLimitEvent } from "../../src/backends/claudeCode.js";
import { ANTIGRAVITY_QUOTA_SOURCE, CLAUDE_QUOTA_SOURCE } from "../../src/backends/cliQuota.js";
import { quotaReaderFor } from "../../src/backends/factory.js";
import { QUOTA_READ_TIMEOUT_MS, isQuotaReading, quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const FAKE_HELPER = join(dirname(fileURLToPath(import.meta.url)), "..", "cliQuotaFake.helper.mjs");
const OBSERVED_AT = "2026-12-13T09:00:00.000Z";
const FIXED_NOW = () => Date.parse(OBSERVED_AT);
const TOKEN_VALUE = "wao-quota-claude-token-sentinel";

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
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

/** 不读真实 Windows 用户环境的解析器；bridgeWith 只对给定名字给值。 */
const noBridge = () => createEnvResolver(async () => undefined);
const bridgeWith = (values) => createEnvResolver(async (name) => values[name]);

/** 车道条目：binary = 真 node，prependArgs = 假 CLI，观察日志走车道 env。 */
function makeEnv({ mode = "ok", payload = "", extraEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli-quota-"));
  const logPath = join(dir, "fake.log");
  const baseEnv = { FAKE_QUOTA_MODE: mode, FAKE_QUOTA_LOG: logPath, FAKE_QUOTA_PAYLOAD: payload, ...extraEnv };
  const laneAgent = (backend, id) => (over = {}) => {
    const { env, ...rest } = over;
    return { id, backend, cwd: dir, binary: process.execPath, prependArgs: [FAKE_HELPER], env: { ...baseEnv, ...(env ?? {}) }, ...rest };
  };
  return { dir, logPath, agyAgent: laneAgent("antigravity-cli", "gem"), claudeAgent: laneAgent("claude-code", "sol") };
}

/** 记录 spawn 的替身（真实起进程），顺带数结束调用的次数。 */
function instrument(backend) {
  const spawns = [];
  const kills = [];
  const realKill = backend._kill.bind(backend);
  backend._spawnFn = (binary, args, opts) => {
    spawns.push({ binary, args, opts });
    return spawn(binary, args, opts);
  };
  backend._kill = (child) => { kills.push(child.pid); realKill(child); };
  return { spawns, kills };
}

function readFakeLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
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

const failedShape = (reasonCode, source) => quotaReadingFailed(reasonCode, OBSERVED_AT, source);

// 夹具（2026-12-13 真实应答的形状）。
const AGY_USAGE = {
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5083509683609009, reset_time: "2026-12-17T12:25:42Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.8425962924957275, reset_time: "2026-12-13T11:55:45Z" },
          ],
        },
        { name: "Claude and GPT models", buckets: [{ id: "3p-weekly", window: "weekly", remaining_fraction: 1 }] },
      ],
    },
  },
};
const claudeEventLine = (status = "allowed") => JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: {
    status, resetsAt: 1797175800, rateLimitType: "five_hour", isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.04, resetsAt: 1797175800, status },
      seven_day: { utilization: 0.55, resetsAt: 1797512400, status },
      interstitial: { utilization: 0.1, resetsAt: 1797200000, status },
    },
  },
});
const CLAUDE_PAYLOAD = [
  JSON.stringify({ type: "system", subtype: "init", session_id: "sess-fake" }),
  claudeEventLine(),
  JSON.stringify({ type: "result", subtype: "success", is_error: false }),
].join("\n");

// ════ antigravity-cli ════

test("agy usage：真子进程读一次额度——入口恰接 usage --json，gemini 桶的投影，进程收尾", async () => {
  const { dir, logPath, agyAgent } = makeEnv({ payload: JSON.stringify(AGY_USAGE) });
  const homeRoot = mkdtempSync(join(tmpdir(), "wao-cli-quota-home-"));
  try {
    const backend = new AntigravityCliBackend({ homeDirFn: () => homeRoot });
    const { spawns, kills } = instrument(backend);
    const reading = await backend.readQuota(agyAgent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.equal(isQuotaReading(reading), true);
    assert.deepEqual(reading, {
      status: "ok", reasonCode: null,
      limits: [{
        limitId: null, limitName: null,
        windows: [
          { windowMins: 10080, usedPercent: (1 - 0.5083509683609009) * 100, resetsAt: Math.floor(Date.parse("2026-12-17T12:25:42Z") / 1000), nextRegen: null },
          { windowMins: 300, usedPercent: (1 - 0.8425962924957275) * 100, resetsAt: Math.floor(Date.parse("2026-12-13T11:55:45Z") / 1000), nextRegen: null },
        ],
      }],
      resetCredits: null, ordinaryUsageAllowed: null, balances: [],
      observedAt: OBSERVED_AT, source: ANTIGRAVITY_QUOTA_SOURCE,
    }, "两个 gemini 窗口按长度与剩余投影；3p 桶不取");
    assert.equal(JSON.stringify(reading).includes("3p-weekly"), false, "非 gemini 桶不进读数");

    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].binary, process.execPath, "用车道条目的 binary");
    assert.deepEqual(spawns[0].args, [FAKE_HELPER, "usage", "--json"], "车道入口之后恰接 usage --json");
    assert.equal(spawns[0].opts.windowsHide, true);
    assert.equal(spawns[0].opts.cwd, dir, "工作目录 = 车道 cwd");
    assert.deepEqual(spawns[0].opts.stdio, ["pipe", "pipe", "ignore"], "stderr 不读也不留");

    // runtimeEnv 的主目录覆盖到达子进程（登录面与真实派发同一份）；车道 env 的其余
    // 键照常透传（假 CLI 的日志路径就是车道 env 给的）。
    const [meta] = readFakeLog(logPath);
    void kills;
    const runtimeHome = join(homeRoot, ".wao", "runtimes", "antigravity-cli", "home");
    assert.equal(meta.userprofile, runtimeHome, "USERPROFILE = WAO 自己的 agy 主目录");
    assert.equal(meta.home, runtimeHome);
    assert.ok(await waitForExit(meta.pid), "子进程已结束");
  } finally {
    cleanupDir(dir);
    cleanupDir(homeRoot);
  }
});

test("agy 作用域：同一个 WAO agy 主目录 = 同一作用域（三条车道只读一次）；主目录不同则分开", async () => {
  const homeA = mkdtempSync(join(tmpdir(), "wao-cli-quota-home-a-"));
  const homeB = mkdtempSync(join(tmpdir(), "wao-cli-quota-home-b-"));
  const { dir, agyAgent } = makeEnv();
  try {
    const contextOf = (homeRoot, over = {}) =>
      new AntigravityCliBackend({ homeDirFn: () => homeRoot })
        .quotaContext(agyAgent(over), { resolver: noBridge() });
    const a = await contextOf(homeA);
    const a2 = await contextOf(homeA);
    const b = await contextOf(homeB);
    assert.equal(a.ok, true);
    assert.equal(a.scopeKey, a2.scopeKey, "同一主目录同一作用域");
    assert.notEqual(a.scopeKey, b.scopeKey, "不同主目录不共用读数");

    // 车道 env 反设 USERPROFILE/HOME：与 spawn 同款剥离，作用域仍取 runtimeEnv 的值。
    const hijacked = await contextOf(homeA, { env: { USERPROFILE: "D:/hijacked", HOME: "D:/hijacked" } });
    assert.equal(hijacked.scopeKey, a.scopeKey, "自持名以 runtimeEnv 为唯一权威");
  } finally {
    cleanupDir(dir);
    cleanupDir(homeA);
    cleanupDir(homeB);
  }
});

test("agy 失败面：silent → timeout 且子进程被结束；坏形状/超限 → unexpected_shape；陌生 window 长度如实未知", async () => {
  const silent = makeEnv({ mode: "silent" });
  try {
    const backend = new AntigravityCliBackend();
    const { kills } = instrument(backend);
    const startedAt = Date.now();
    const reading = await backend.readQuota(silent.agyAgent(), { resolver: noBridge(), now: FIXED_NOW, timeoutMs: 1_500 });
    assert.deepEqual(reading, failedShape("timeout", ANTIGRAVITY_QUOTA_SOURCE));
    assert.ok(Date.now() - startedAt < 10_000, "按给定的超时收口，不拖到默认 15 秒");
    assert.equal(kills.length, 1, "超时后结束子进程");
    const [meta] = readFakeLog(silent.logPath);
    assert.ok(await waitForExit(meta.pid), "子进程已结束");
  } finally { cleanupDir(silent.dir); }

  for (const [label, mode] of [["坏形状", "bad_shape"], ["超限", "overflow"]]) {
    const env = makeEnv({ mode });
    try {
      const backend = new AntigravityCliBackend();
      const { kills } = instrument(backend);
      const reading = await backend.readQuota(env.agyAgent(), { resolver: noBridge(), now: FIXED_NOW, timeoutMs: 5_000 });
      assert.deepEqual(reading, failedShape("unexpected_shape", ANTIGRAVITY_QUOTA_SOURCE), label);
      if (mode === "overflow") assert.equal(kills.length, 1, "超限的失控输出被中途打断");
    } finally { cleanupDir(env.dir); }
  }

  const unknownWindow = makeEnv({ payload: JSON.stringify({
    status: "SUCCESS",
    command: { name: "usage", data: { groups: [{ buckets: [{ id: "gemini-30d", window: "30d", remaining_fraction: 0.5 }] }] } },
  }) });
  try {
    const reading = await new AntigravityCliBackend().readQuota(unknownWindow.agyAgent(), { resolver: noBridge(), now: FIXED_NOW });
    assert.deepEqual(reading.limits[0].windows, [{ windowMins: null, usedPercent: 50, resetsAt: null, nextRegen: null }],
      "陌生 window 值长度如实为 null，reset_time 缺则重置未知");
  } finally { cleanupDir(unknownWindow.dir); }
});

test("agy：可执行文件不存在 → spawn_failed（日志没有任何运行）；车道 env 带凭据形状的键 → credential_rejected 不起进程", async () => {
  const missing = makeEnv();
  try {
    const reading = await new AntigravityCliBackend().readQuota(
      missing.agyAgent({ binary: join(missing.dir, "no-such-node.exe"), prependArgs: [] }),
      { resolver: noBridge(), now: FIXED_NOW },
    );
    assert.deepEqual(reading, failedShape("spawn_failed", ANTIGRAVITY_QUOTA_SOURCE));
    assert.equal(existsSync(missing.logPath), false, "没有任何进程起来写日志");
  } finally { cleanupDir(missing.dir); }

  for (const name of ["GEMINI_API_KEY", "LANE_ACCESS_TOKEN"]) {
    const rejected = makeEnv({ extraEnv: { [name]: "test-secret-value" } });
    try {
      const reading = await new AntigravityCliBackend().readQuota(rejected.agyAgent(), { resolver: noBridge(), now: FIXED_NOW });
      assert.deepEqual(reading, failedShape("credential_rejected", ANTIGRAVITY_QUOTA_SOURCE), name);
      assert.equal(existsSync(rejected.logPath), false, `没有起子进程（${name}）`);
      assert.ok(!JSON.stringify(reading).includes("test-secret-value"));
    } finally { cleanupDir(rejected.dir); }
  }
});

// ════ claude-code ════

test("claude：一次最小 haiku 调用读 rate_limit_event——argv、stdin ok、一次性配置目录读完即删", async () => {
  const { dir, logPath, claudeAgent } = makeEnv({ payload: CLAUDE_PAYLOAD });
  try {
    const backend = new ClaudeCodeBackend();
    const { spawns, kills } = instrument(backend);
    await withProcessEnv({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN_VALUE }, async () => {
      const reading = await backend.readQuota(claudeAgent(), { resolver: noBridge(), now: FIXED_NOW });
      assert.deepEqual(reading, {
        status: "ok", reasonCode: null,
        limits: [
          {
            limitId: null, limitName: null,
            windows: [
              { windowMins: 300, usedPercent: 0.04 * 100, resetsAt: 1797175800, nextRegen: null },
              { windowMins: 10080, usedPercent: 0.55 * 100, resetsAt: 1797512400, nextRegen: null },
            ],
          },
          { limitId: null, limitName: "interstitial", windows: [{ windowMins: null, usedPercent: 0.1 * 100, resetsAt: 1797200000, nextRegen: null }] },
        ],
        resetCredits: null, ordinaryUsageAllowed: true, balances: [],
        observedAt: OBSERVED_AT, source: CLAUDE_QUOTA_SOURCE,
      }, "基本两窗 + 其余键单列额度项；status allowed → 可正常用量 true");

      assert.equal(spawns.length, 1);
      assert.deepEqual(spawns[0].args, [FAKE_HELPER, ...QUOTA_PROMPT_ARGS], "车道入口之后是最小 haiku 调用的旗标");
      const [meta, stdinLine] = readFakeLog(logPath);
      void kills;
      assert.deepEqual(meta.argv, [...QUOTA_PROMPT_ARGS], "helper 的 argv[2..]：车道入口之后是最小 haiku 调用的旗标");
      assert.equal(stdinLine.stdin, "ok", "stdin 给 ok");
      assert.equal(meta.hasOauthToken, true, "长期令牌到达子进程（只记有无）");
      assert.ok(typeof meta.configDir === "string" && meta.configDir.startsWith(join(tmpdir(), "wao-claude-quota-")),
        "一次性 CLAUDE_CONFIG_DIR 建在 os.tmpdir()");
      assert.equal(existsSync(meta.configDir), false, "读完立即删");
      assert.ok(await waitForExit(meta.pid), "子进程已结束");
    });
  } finally { cleanupDir(dir); }
});

test("claude：一次性的 CLAUDE_CONFIG_DIR 在失败路径也删；车道 env 的反设被剥离", async () => {
  const env = makeEnv({ mode: "silent" });
  try {
    const backend = new ClaudeCodeBackend();
    const { kills } = instrument(backend);
    await withProcessEnv({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN_VALUE }, async () => {
      const agent = env.claudeAgent({ env: { claude_config_dir: "D:/hijacked" } });
      const reading = await backend.readQuota(agent, { resolver: noBridge(), now: FIXED_NOW, timeoutMs: 1_500 });
      assert.deepEqual(reading, failedShape("timeout", CLAUDE_QUOTA_SOURCE));
      assert.equal(kills.length, 1, "超时后结束子进程");
      const [meta] = readFakeLog(env.logPath);
      assert.notEqual(meta.configDir, "D:/hijacked", "车道 env 反设的配置目录被剥离");
      assert.ok(String(meta.configDir).startsWith(join(tmpdir(), "wao-claude-quota-")));
      assert.equal(existsSync(meta.configDir), false, "失败路径也删");
      assert.ok(await waitForExit(meta.pid));
    });
  } finally { cleanupDir(env.dir); }
});

test("claude 作用域：同一份令牌同一作用域，不同令牌分开；没有令牌 → credential_missing，不起进程", async () => {
  const { dir, claudeAgent } = makeEnv();
  try {
    const backend = new ClaudeCodeBackend();
    const spawns = [];
    backend._spawnFn = (...args) => { spawns.push(args); return spawn(...args); };
    await withProcessEnv({ CLAUDE_CODE_OAUTH_TOKEN: undefined }, async () => {
      const contextOf = (agent, resolver) => backend.quotaContext(agent, { resolver });
      const a = await contextOf(claudeAgent(), bridgeWith({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN_VALUE }));
      const a2 = await contextOf(claudeAgent(), bridgeWith({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN_VALUE }));
      const b = await contextOf(claudeAgent(), bridgeWith({ CLAUDE_CODE_OAUTH_TOKEN: `${TOKEN_VALUE}-2` }));
      assert.equal(a.ok, true);
      assert.equal(a.scopeKey, a2.scopeKey, "同一令牌同一作用域");
      assert.notEqual(a.scopeKey, b.scopeKey, "不同令牌不共用读数");
      assert.ok(!a.scopeKey.includes(TOKEN_VALUE), "令牌值不进作用域键（摘要形状）");
      assert.deepEqual(await contextOf(claudeAgent(), noBridge()), { ok: false, reasonCode: "credential_missing" },
        "进程环境与用户环境桥都没有令牌 = 没有数据源");

      const reading = await backend.readQuota(claudeAgent(), { resolver: noBridge(), now: FIXED_NOW });
      assert.deepEqual(reading, failedShape("credential_missing", CLAUDE_QUOTA_SOURCE));
      assert.equal(spawns.length, 0, "没有令牌不起任何进程");
    });
  } finally { cleanupDir(dir); }
});

test("claude：车道 env 带凭据形状的键 → credential_rejected（与派发同一道检查）", async () => {
  const { dir, claudeAgent } = makeEnv({ extraEnv: { ANTHROPIC_API_KEY: "test-secret-value" } });
  try {
    await withProcessEnv({ CLAUDE_CODE_OAUTH_TOKEN: TOKEN_VALUE }, async () => {
      const reading = await new ClaudeCodeBackend().readQuota(claudeAgent(), { resolver: noBridge(), now: FIXED_NOW });
      assert.deepEqual(reading, failedShape("credential_rejected", CLAUDE_QUOTA_SOURCE));
      assert.ok(!JSON.stringify(reading).includes("test-secret-value"));
    });
  } finally { cleanupDir(dir); }
});

// ════ 投影纯函数与常量 ════

test("projectClaudeRateLimitEvent：rejected → 可正常用量 false；没有 rate_limit_event / 没有基本窗口 → 形状不对", () => {
  const rejected = projectClaudeRateLimitEvent(claudeEventLine("rejected"), OBSERVED_AT);
  assert.equal(rejected.ordinaryUsageAllowed, false);
  assert.deepEqual(rejected.limits[0].windows.map((w) => [w.windowMins, w.usedPercent]), [[300, 0.04 * 100], [10080, 0.55 * 100]]);

  for (const [label, text] of [
    ["没有 rate_limit_event", JSON.stringify({ type: "system", subtype: "init" })],
    ["rate_limit_event 没有 unifiedWindows", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed" } })],
    ["只有陌生键", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { odd: { utilization: 1 } } } })],
    ["utilization 不是数字", JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: "0.1" } } } })],
    ["空输出", ""],
  ]) {
    assert.throws(() => projectClaudeRateLimitEvent(text, OBSERVED_AT), Error, label);
  }
});

test("读数都是闭集形状；默认超时 15 秒（钉常量，不真等）；能力面：两个后端经工厂拿到读取器", async () => {
  assert.equal(QUOTA_READ_TIMEOUT_MS, 15_000);
  const ok = projectClaudeRateLimitEvent(CLAUDE_PAYLOAD, OBSERVED_AT);
  assert.equal(isQuotaReading(ok), true);

  for (const [name, spec, source] of [
    ["antigravity-cli", { backend: "antigravity-cli", cwd: "D:/x" }, ANTIGRAVITY_QUOTA_SOURCE],
    ["claude-code", { backend: "claude-code", cwd: "D:/x" }, CLAUDE_QUOTA_SOURCE],
  ]) {
    const reader = quotaReaderFor(spec);
    assert.equal(reader.source, source, `${name} 的来源标签`);
    assert.equal(typeof reader.read, "function");
    assert.equal(typeof reader.contextOf, "function");
  }
});
