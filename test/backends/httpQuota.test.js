// 走 HTTP 的额度来源（src/backends/httpQuota.js）。fetch 一律注入；响应取自 2026-12-13 的真实应答。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { quotaReaderFor } from "../../src/backends/factory.js";
import { QUOTA_SOURCE } from "../../src/backends/httpQuota.js";
import { KimiWebBackend } from "../../src/backends/kimiWeb.js";
import { quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const OBSERVED_AT = "2026-12-13T09:00:00.000Z";
const KEY = "wao-quota-test-key-sentinel";
const KEY_ENV = "WAO_TEST_QUOTA_API_KEY";

const deepseek = { backend: "deepseek-acp", cwd: "D:/x", credentialEnv: KEY_ENV, model: { id: "m", providerID: "deepseek-official" } };
const synthetic = { ...deepseek, model: { id: "m", providerID: "synthetic" } };
const glm = { backend: "zcode", cwd: "D:/x", model: { id: "bigmodel-api/GLM-5.3" } };
const minimax = { backend: "minimax-code", cwd: "D:/x", credentialEnv: KEY_ENV };
const kimi = { backend: "kimi-web", cwd: "D:/x", serveUrl: "http://127.0.0.1:4310/", model: { id: "kimi-code/k3" }, tokenEnv: KEY_ENV };

const BALANCE = { is_available: false, balance_infos: [{ currency: "CNY", total_balance: "-0.00", granted_balance: "0.00" }] };
const WEEKLY = {
  subscription: { limit: 500, requests: 0 },
  planWeeklyLimit: { nextRegenAt: "2026-12-13T11:26:33.000Z", percentRemaining: 74.95900422857143, nextRegenPercent: 2 },
};
const GLM = {
  code: 200, success: true,
  data: {
    limits: [
      { type: "TIME_LIMIT", unit: 5, number: 1, usage: 4000, currentValue: 110, percentage: 2, nextResetTime: 1799632999983 },
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 9, nextResetTime: 1797167678434 },
      { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 49, nextResetTime: 1797604457984 },
    ],
  },
};
const MINIMAX = {
  model_remains: [{
    start_time: 1797160058238, end_time: 1797178058238, current_interval_remaining_percent: 100, model_name: "general",
    weekly_start_time: 1797160058238, weekly_end_time: 1797764858238, current_weekly_remaining_percent: 80,
  }],
  base_resp: { status_code: 0, status_msg: "success" },
};
const KIMI = {
  code: 0,
  data: { kind: "ok", quota: { usages: {
    limit5h: { usedRatio: 0.0304, resetAt: "2026-12-13T15:13:27Z" }, limit7d: { usedRatio: 0.5455, resetAt: "2026-12-17T20:13:27Z" },
  }, extraUsage: null } },
};

const contextOf = (lane) => quotaReaderFor(lane).contextOf(lane);
const json = (body, status = 200) => async () => new Response(JSON.stringify(body), { status });

async function read(lane, fetchImpl, opts = {}) {
  const context = await contextOf(lane);
  const calls = [];
  const reading = await quotaReaderFor(lane).read(lane, {
    context, now: () => Date.parse(OBSERVED_AT), ...opts,
    fetchImpl: (url, init) => { calls.push({ url, auth: init.headers.authorization, redirect: init.redirect }); return fetchImpl(url, init); },
  });
  assert.ok(!JSON.stringify(reading).includes(KEY), "key 不进读数");
  return { reading, calls };
}

// 真机的进程环境里可能有真 key：一律换成假的，断言失败的输出里才不会出现它。
const ENV_NAMES = [KEY_ENV, "ZHIPU_API_KEY"];
const saved = ENV_NAMES.map((name) => process.env[name]);
const setKeys = (value) => ENV_NAMES.forEach((name) => { if (value === undefined) delete process.env[name]; else process.env[name] = value; });
test.beforeEach(() => setKeys(KEY));
test.after(() => ENV_NAMES.forEach((name, i) => { if (saved[i] === undefined) delete process.env[name]; else process.env[name] = saved[i]; }));

const win = (windowMins, usedPercent, resetsAt, nextRegen = null) => ({ windowMins, usedPercent, resetsAt, nextRegen });

test("每个来源：请求地址、鉴权头与真实应答的投影", async () => {
  const bearer = `Bearer ${KEY}`;
  for (const [lane, body, url, auth, windows] of [
    [synthetic, WEEKLY, "https://api.synthetic.new/v2/quotas", bearer, [win(10080, 25, null, { percent: 2, at: 1797161193 })]],
    [glm, GLM, "https://open.bigmodel.cn/api/monitor/usage/quota/limit", KEY, [win(300, 9, 1797167678), win(10080, 49, 1797604457)]],
    [minimax, MINIMAX, "https://www.minimaxi.com/v1/token_plan/remains", bearer, [win(300, 0, 1797178058), win(10080, 20, 1797764858)]],
    [{ ...minimax, env: { MCODE_REGION: "global" } }, MINIMAX, "https://api.minimax.io/v1/token_plan/remains", bearer, [win(300, 0, 1797178058), win(10080, 20, 1797764858)]],
    [kimi, KIMI, "http://127.0.0.1:4310/api/v1/oauth/usage", bearer, [win(300, 3, 1797174807), win(10080, 54.6, 1797538407)]],
  ]) {
    const { reading, calls } = await read(lane, json(body));
    assert.deepEqual(calls, [{ url, auth, redirect: "error" }]);
    assert.deepEqual(reading, {
      status: "ok", reasonCode: null, limits: [{ limitId: null, limitName: null, windows }],
      resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: OBSERVED_AT, source: QUOTA_SOURCE,
    }, url);
  }
  const { reading } = await read(deepseek, json(BALANCE));
  assert.deepEqual([reading.limits, reading.ordinaryUsageAllowed, reading.balances], [[], false, [{ currency: "CNY", total: 0 }]]);
});

test("GLM：不认识的窗口单位与缺失的重置时刻如实为 null", async () => {
  const { reading } = await read(glm, json({ success: true, data: { limits: [{ type: "CREDIT_LIMIT", unit: 9, number: 1, percentage: 3.25 }] } }));
  assert.deepEqual(reading.limits[0].windows, [win(null, 3.3, null)]);
});

test("kimi：给哪个窗口出哪个——只有月、只有周都照出，monthCode 不取；月长按自然月从重置倒推（月末收进 2 月）", async () => {
  const five = { usedRatio: 0, resetAt: "2026-12-23T15:13:27Z" };
  const month = { usedRatio: 0.1673, resetAt: "2027-01-13T00:00:00Z" };
  const week = { usedRatio: 0.5455, resetAt: "2026-12-17T20:13:27Z" };
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000); // resetsAt 的单位是 Unix 秒
  const body = (usages) => ({ code: 0, data: { kind: "ok", quota: { usages, extraUsage: null } } });
  const windowsOf = async (usages) => (await read(kimi, json(body(usages)))).reading.limits[0].windows;
  // 没有周额度的套餐的真实形状：月窗口（12-13 → 1-13 是 31 天 = 44640 分钟）；monthCode 在场不取。
  assert.deepEqual(await windowsOf({ limit5h: five, monthTotal: month, monthCode: month }), [
    win(300, 0, sec(five.resetAt)), win(44640, 16.7, sec(month.resetAt)),
  ]);
  // 不给的窗口写成 null，与没有这个键一样。
  assert.deepEqual(await windowsOf({ limit5h: five, limit7d: null, monthTotal: null }), [win(300, 0, sec(five.resetAt))]);
  // 只有周（别的套餐仍可能只有周）。
  assert.deepEqual(await windowsOf({ limit7d: week }), [win(10080, 54.6, sec(week.resetAt))]);
  // 月长跟着重置时刻走：3 月 15 日倒推 2 月 15 日是 28 天；3 月 31 日收进 2 月 28 日（2027 非闰年），不溢进 3 月。
  assert.deepEqual(await windowsOf({ monthTotal: { usedRatio: 0, resetAt: "2027-03-15T00:00:00Z" } }),
    [win(40320, 0, sec("2027-03-15T00:00:00Z"))]);
  assert.deepEqual(await windowsOf({ monthTotal: { usedRatio: 0, resetAt: "2027-03-31T00:00:00Z" } }),
    [win(44640, 0, sec("2027-03-31T00:00:00Z"))]);
  // 三个都没有，或月项数坏（usedRatio 不是数）：整份照旧 unexpected_shape，不悄悄丢掉那一项。
  const failed = quotaReadingFailed("unexpected_shape", OBSERVED_AT, QUOTA_SOURCE);
  const failedShape = async (usages, label) => {
    const { reading } = await read(kimi, json(body(usages)));
    assert.deepEqual(reading, failed, label);
  };
  await failedShape({}, "三个都没有");
  await failedShape({ limit5h: five, monthTotal: { usedRatio: null, resetAt: month.resetAt } }, "月项数坏不悄悄丢");
});

test("读不到：各归原因码，不带原文", async () => {
  const raise = (code) => async () => { throw Object.assign(new TypeError("RAW fetch failed"), { cause: { code } }); };
  const untilAborted = (_url, { signal }) => new Promise((_resolve, reject) => {
    const alive = setTimeout(() => {}, 5_000);
    signal.addEventListener("abort", () => { clearTimeout(alive); reject(signal.reason); });
  });
  for (const [label, lane, fetchImpl, reasonCode, opts] of [
    ["401", deepseek, json({ error: "RAW" }, 401), "http_error"],
    ["网络不通", deepseek, raise("ECONNREFUSED"), "http_error"],
    ["超时", deepseek, untilAborted, "timeout", { timeoutMs: 30 }],
    ["GLM 说失败", glm, json({ ...GLM, success: false }), "http_error"],
    ["MiniMax 说失败", minimax, json({ ...MINIMAX, base_resp: { status_code: 1004 } }), "http_error"],
    ["kimi 说失败", kimi, json({ code: 40101 }), "http_error"],
    ["不是 JSON", deepseek, async () => new Response("<html>"), "unexpected_shape"],
    ["is_available 不是布尔", deepseek, json({ ...BALANCE, is_available: "no" }), "unexpected_shape"],
    ["余额是空的", deepseek, json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "" }] }), "unexpected_shape"],
    ["剩余百分比为 null", synthetic, json({ planWeeklyLimit: { ...WEEKLY.planWeeklyLimit, percentRemaining: null } }), "unexpected_shape"],
    ["用量比例为 null", kimi, json({ code: 0, data: { quota: { usages: { limit5h: { usedRatio: null }, limit7d: { usedRatio: 0.1 } } } } }), "unexpected_shape"],
    ["时间为 null", minimax, json({ ...MINIMAX, model_remains: [{ ...MINIMAX.model_remains[0], start_time: null }] }), "unexpected_shape"],
    ["没有周额度", synthetic, json({ subscription: {} }), "unexpected_shape"],
    ["恢复时刻读不出", synthetic, json({ planWeeklyLimit: { ...WEEKLY.planWeeklyLimit, nextRegenAt: "soon" } }), "unexpected_shape"],
    ["没有模型额度", glm, json({ success: true, data: { limits: [GLM.data.limits[0]] } }), "unexpected_shape"],
    ["percentage 为 null", glm, json({ success: true, data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: null }] } }), "unexpected_shape"],
    ["没有 general 项", minimax, json({ ...MINIMAX, model_remains: [{ model_name: "video" }] }), "unexpected_shape"],
    ["kimi 没登录", kimi, json({ code: 0, data: { kind: "unavailable" } }), "unexpected_shape"],
  ]) {
    const { reading } = await read(lane, fetchImpl, opts);
    assert.deepEqual(reading, quotaReadingFailed(reasonCode, OBSERVED_AT, QUOTA_SOURCE), label);
  }
});

test("上下文：没有来源为 null；没有 key、车道 env 带凭据各有原因码；作用域按来源与 key 分开且不含 key", async () => {
  assert.equal(await contextOf({ ...deepseek, model: { id: "m", providerID: "other" } }), null);
  assert.equal(await contextOf({ ...glm, model: { id: "deepseek-x/deepseek-flash" } }), null);
  for (const lane of [deepseek, glm, minimax]) {
    assert.deepEqual(await contextOf({ ...lane, env: { WAO_TEST_TOKEN: "x" } }), { ok: false, reasonCode: "credential_rejected" });
  }
  const keys = [
    await contextOf(deepseek), await contextOf(synthetic), await contextOf(glm),
    await contextOf(minimax), await contextOf({ ...minimax, env: { MCODE_REGION: "global" } }),
  ].map((context) => context.scopeKey);
  setKeys(`${KEY}-2`);
  keys.push((await contextOf(deepseek)).scopeKey);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(keys.every((key) => !key.includes(KEY)));

  setKeys(undefined);
  for (const lane of [deepseek, glm, minimax, { ...kimi }]) {
    const context = await quotaReaderFor(lane).contextOf(lane, { resolver: createEnvResolver(async () => undefined) });
    assert.deepEqual(context, { ok: false, reasonCode: "credential_missing" }, lane.backend);
  }
});

test("kimi：声明了主目录的车道只认主目录里的令牌文件，不回落到 tokenEnv", async (t) => {
  const kimiHome = mkdtempSync(join(tmpdir(), "wao-kimi-quota-"));
  t.after(() => rmSync(kimiHome, { recursive: true, force: true }));
  assert.deepEqual(await contextOf({ ...kimi, kimiHome }), { ok: false, reasonCode: "credential_missing" });
  writeFileSync(join(kimiHome, "server.token"), `${KEY}-home`);
  assert.equal((await contextOf({ ...kimi, kimiHome })).key, `${KEY}-home`);
});

test("kimi：读之前先按派发的办法保证 serve 在场，拉不起来就如实失败", async () => {
  const ensured = [];
  const backend = new KimiWebBackend({ ensureServeFn: async (input) => { ensured.push([input.workspaceDir, input.token]); throw new Error("RAW"); } });
  const lane = { ...kimi, serveWorkspaceDir: "D:/serve" };
  setKeys(undefined); // 令牌只在用户环境里，当前进程没有
  const resolver = createEnvResolver(async () => KEY);
  const reading = await backend.readQuota(lane, {
    context: await backend.quotaContext(lane, { resolver }), now: () => Date.parse(OBSERVED_AT),
    fetchImpl: async () => { throw new TypeError("fetch failed"); },
  });
  assert.deepEqual(ensured, [["D:/serve", KEY]]);
  assert.deepEqual(reading, quotaReadingFailed("http_error", OBSERVED_AT, QUOTA_SOURCE));
});
