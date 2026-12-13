// test/backends/httpQuota.test.js
//
// HTTP 来源的额度读取（src/backends/httpQuota.js；deepseek-acp / zcode / minimax-code
// 三个后端共用一份读取器）。fetch 一律注入，不联网；GLM 与 MiniMax 的响应取自
// 2026-12-13 的真实应答。
//
// 钉住的声称：
//   - 每个来源：真实应答的投影、一种坏形状、没有凭据；请求形状（地址、鉴权头、
//     不跟重定向）；key 不进读数也不进作用域键；
//   - GLM：model.id 以 bigmodel-api/ 开头才有数据源；Authorization 直接放 key（没有
//     Bearer）；success 不为 true 归 http_error；TIME_LIMIT 不取；unit 3×5=300、
//     6×1=10080，其它 unit 长度为 null；nextResetTime 毫秒、可能缺；
//   - MiniMax：区域缺省/ cn 用国内站、其它区用国际站且作用域分开；base_resp.status_code
//     不为 0 归 http_error；只取 model_name=general 的一项、两个窗口按起止时间算长度、
//     重置 = 结束时间。
import { test } from "node:test";
import assert from "node:assert/strict";

import { quotaReaderFor } from "../../src/backends/factory.js";
import { GLM_KEY_ENV, QUOTA_SOURCE } from "../../src/backends/httpQuota.js";
import { isQuotaReading, quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const OBSERVED_AT = "2026-12-13T09:00:00.000Z";
const KEY_ENV = "WAO_TEST_QUOTA_API_KEY";
const KEY = "wao-quota-test-key-sentinel";

// ── 夹具（2026-12-13 真实应答 + 有意的坏形状）────────────────────────────────

const BALANCE = {
  is_available: false,
  balance_infos: [{ currency: "CNY", total_balance: "-0.00", granted_balance: "0.00", topped_up_balance: "-0.00" }],
};
const WEEKLY = {
  subscription: { limit: 500, requests: 0, renewsAt: "2026-12-13T14:54:58.519Z" },
  planWeeklyLimit: { nextRegenAt: "2026-12-13T11:26:33.000Z", percentRemaining: 74.95900422857143, nextRegenPercent: 2 },
};
const GLM = {
  code: 200, msg: "Operation successful",
  data: {
    limits: [
      { type: "TIME_LIMIT", unit: 5, number: 1, usage: 4000, currentValue: 110, remaining: 3890, percentage: 2, nextResetTime: 1799632999983 },
      { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 9, nextResetTime: 1797167678434 },
      { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 49, nextResetTime: 1797604457984 },
    ],
    level: "max",
  },
  success: true,
};
const MINIMAX = {
  model_remains: [{
    start_time: 1797160058238, end_time: 1797178058238,
    current_interval_remaining_percent: 100, model_name: "general",
    weekly_start_time: 1797160058238, weekly_end_time: 1797764858238,
    current_weekly_remaining_percent: 100,
  }],
  base_resp: { status_code: 0, status_msg: "success" },
};

// ── 车道夹具与读取辅助 ────────────────────────────────────────────────────────

const lanes = {
  deepseek: (over = {}) => ({
    id: "lane", backend: "deepseek-acp", cwd: "D:/x", credentialEnv: KEY_ENV,
    model: { id: "m", providerID: "deepseek-official" }, ...over,
  }),
  zcode: (over = {}) => ({
    id: "lane", backend: "zcode", cwd: "D:/x", model: { id: "bigmodel-api/GLM-5.3" }, ...over,
  }),
  minimax: (over = {}) => ({
    id: "lane", backend: "minimax-code", cwd: "D:/x", credentialEnv: KEY_ENV, ...over,
  }),
};

const resolverWith = (key, name = KEY_ENV) => createEnvResolver(async (n) => (n === name ? key : undefined));

/** 走缓存层的同一条路：读取器 → 上下文 → 读取。key 不进读数（闭集收口之外还查串）。
 *  keyEnv 缺省按后端选：zcode 的 key 名固定（GLM_KEY_ENV），其余取 credentialEnv。 */
async function readWith(lane, fetchImpl, { timeoutMs, keyEnv } = {}) {
  const reader = quotaReaderFor(lane);
  const context = await reader.contextOf(lane, {
    resolver: resolverWith(KEY, keyEnv ?? (lane.backend === "zcode" ? GLM_KEY_ENV : KEY_ENV)),
  });
  const calls = [];
  const reading = await reader.read(lane, {
    context, timeoutMs, now: () => Date.parse(OBSERVED_AT),
    fetchImpl: (url, init) => { calls.push({ url, init }); return fetchImpl(url, init); },
  });
  assert.equal(isQuotaReading(reading), true, "读数恒为闭集形状");
  assert.ok(!JSON.stringify(reading).includes(KEY), "key 不进读数");
  return { reading, calls, context };
}

const json = (payload, status = 200) => async () => new Response(JSON.stringify(payload), { status });

// ── DeepSeek / Synthetic（原有来源，改名后语义不变）──────────────────────────

test("DeepSeek 余额：真实响应的投影与请求形状", async () => {
  const { reading, calls } = await readWith(lanes.deepseek(), json(BALANCE));
  assert.deepEqual(reading, {
    status: "ok", reasonCode: null, limits: [], resetCredits: null, ordinaryUsageAllowed: false,
    balances: [{ currency: "CNY", total: 0 }], observedAt: OBSERVED_AT, source: QUOTA_SOURCE,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.deepseek.com/user/balance");
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
});

test("Synthetic 周额度：真实响应 → 一个带下次恢复的窗口", async () => {
  const lane = lanes.deepseek({ model: { id: "m", providerID: "synthetic" } });
  const { reading, calls } = await readWith(lane, json(WEEKLY));
  assert.equal(calls[0].url, "https://api.synthetic.new/v2/quotas");
  assert.deepEqual(reading.limits, [{
    limitId: "planWeeklyLimit", limitName: null,
    windows: [{
      windowMins: 10080, usedPercent: 25, resetsAt: null,
      nextRegen: { percent: 2, at: Date.parse("2026-12-13T11:26:33.000Z") / 1000 },
    }],
  }]);
  assert.deepEqual([reading.balances, reading.ordinaryUsageAllowed], [[], null]);
});

test("上下文：未知 provider 没有数据源；没有 key、车道 env 带凭据各有原因码；作用域键不含 key", async () => {
  const contextOf = (lane, key) => quotaReaderFor(lane).contextOf(lane, { resolver: resolverWith(key) });
  assert.equal(await contextOf(lanes.deepseek({ model: { id: "m", providerID: "other-provider" } }), KEY), null);
  assert.deepEqual(await contextOf(lanes.deepseek(), undefined), { ok: false, reasonCode: "credential_missing" });
  assert.deepEqual(await contextOf(lanes.deepseek({ env: { WAO_TEST_TOKEN: "x" } }), KEY),
    { ok: false, reasonCode: "credential_rejected" });
  const keys = await Promise.all([
    contextOf(lanes.deepseek(), KEY), contextOf(lanes.deepseek(), `${KEY}-2`),
    contextOf(lanes.deepseek({ model: { id: "m", providerID: "synthetic" } }), KEY),
  ]);
  assert.equal(new Set(keys.map((c) => c.scopeKey)).size, 3);
  assert.ok(keys.every((c) => !c.scopeKey.includes(KEY)));
});

test("读不到：HTTP 失败、重定向、网络不通、超时、形状不对各归原因码，不带原文", async () => {
  const raise = (message) => async () => { throw new TypeError(message); };
  const untilAborted = (_url, { signal }) => new Promise((_resolve, reject) => {
    const alive = setTimeout(() => {}, 5_000);
    signal.addEventListener("abort", () => { clearTimeout(alive); reject(signal.reason); });
  });
  for (const [label, fetchImpl, reasonCode, lane, opts] of [
    ["401", json({ error: "RAW" }, 401), "http_error", lanes.deepseek(), {}],
    ["重定向", raise("redirect mode is set to error"), "http_error", lanes.deepseek(), {}],
    ["网络不通", raise("fetch failed"), "http_error", lanes.deepseek(), {}],
    ["超时", untilAborted, "timeout", lanes.deepseek(), { timeoutMs: 30 }],
    ["不是 JSON", async () => new Response("<html>"), "unexpected_shape", lanes.deepseek(), {}],
    ["is_available 不是布尔", json({ ...BALANCE, is_available: "no" }), "unexpected_shape", lanes.deepseek(), {}],
    ["没有 balance_infos", json({ is_available: true }), "unexpected_shape", lanes.deepseek(), {}],
    ["余额不是数字", json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "many" }] }), "unexpected_shape", lanes.deepseek(), {}],
    ["没有周额度", json({ subscription: {} }), "unexpected_shape",
      lanes.deepseek({ model: { id: "m", providerID: "synthetic" } }), {}],
    ["恢复时刻读不出", json({ planWeeklyLimit: { ...WEEKLY.planWeeklyLimit, nextRegenAt: "soon" } }), "unexpected_shape",
      lanes.deepseek({ model: { id: "m", providerID: "synthetic" } }), {}],
  ]) {
    const { reading } = await readWith(lane, fetchImpl, opts);
    assert.deepEqual(reading, quotaReadingFailed(reasonCode, OBSERVED_AT, QUOTA_SOURCE), label);
  }
});

// ── GLM（zcode）───────────────────────────────────────────────────────────────

test("GLM：真实响应 → 一个 TOKENS 额度项两个窗口（unit 3×5=300、6×1=10080），TIME_LIMIT 不取", async () => {
  const { reading, calls } = await readWith(lanes.zcode(), json(GLM));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://open.bigmodel.cn/api/monitor/usage/quota/limit");
  assert.equal(calls[0].init.headers.authorization, KEY, "Authorization 直接放 key，没有 Bearer");
  assert.equal(calls[0].init.redirect, "error");
  assert.deepEqual(reading.limits, [{
    limitId: "TOKENS_LIMIT", limitName: null,
    windows: [
      { windowMins: 300, usedPercent: 9, resetsAt: Math.floor(1797167678434 / 1000), nextRegen: null },
      { windowMins: 10080, usedPercent: 49, resetsAt: Math.floor(1797604457984 / 1000), nextRegen: null },
    ],
  }]);
  assert.deepEqual([reading.balances, reading.ordinaryUsageAllowed, reading.resetCredits], [[], null, null]);
});

test("GLM：未知 unit 窗口长度为 null；nextResetTime 缺则重置未知；success 不为 true 归 http_error", async () => {
  const { reading } = await readWith(lanes.zcode(), json({
    data: { limits: [{ type: "CREDIT_LIMIT", percentage: 3.25 }] }, success: true,
  }));
  assert.deepEqual(reading.limits, [{
    limitId: "CREDIT_LIMIT", limitName: null,
    windows: [{ windowMins: null, usedPercent: 3.25, resetsAt: null, nextRegen: null }],
  }]);

  const { reading: noReset } = await readWith(lanes.zcode(), json({
    data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 1, percentage: 0 }] }, success: true,
  }));
  assert.deepEqual(noReset.limits[0].windows, [{ windowMins: 60, usedPercent: 0, resetsAt: null, nextRegen: null }]);

  const { reading: failed } = await readWith(lanes.zcode(), json({ ...GLM, success: false }));
  assert.deepEqual(failed, quotaReadingFailed("http_error", OBSERVED_AT, QUOTA_SOURCE));
});

test("GLM：坏形状（data.limits 缺、percentage 缺、number 不是整数）→ unexpected_shape", async () => {
  for (const [label, body] of [
    ["没有 data.limits", { data: {}, success: true }],
    ["limits 不是数组", { data: { limits: {} }, success: true }],
    ["percentage 不是数字", { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: "9" }] }, success: true }],
    ["number 不是整数", { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: "5", percentage: 9 }] }, success: true }],
    ["nextResetTime 不是整数", { data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 9, nextResetTime: "soon" }] }, success: true }],
  ]) {
    const { reading } = await readWith(lanes.zcode(), json(body));
    assert.deepEqual(reading, quotaReadingFailed("unexpected_shape", OBSERVED_AT, QUOTA_SOURCE), label);
  }
});

test("GLM：model.id 不以 bigmodel-api/ 开头没有数据源；key 固定取 ZHIPU_API_KEY，缺席归 credential_missing", async () => {
  const contextOf = (lane, key) => quotaReaderFor(lane).contextOf(lane, { resolver: resolverWith(key, GLM_KEY_ENV) });
  assert.equal(await contextOf(lanes.zcode({ model: { id: "glm-5.3" } }), KEY), null, "裸 id 没有数据源");
  assert.equal(await contextOf(lanes.zcode({ model: { id: "other/GLM-5.3" } }), KEY), null, "别的前缀没有数据源");
  assert.deepEqual(await contextOf(lanes.zcode(), undefined), { ok: false, reasonCode: "credential_missing" });
  const context = await contextOf(lanes.zcode(), KEY);
  assert.equal(context.ok, true);
  assert.ok(!context.scopeKey.includes(KEY), "作用域键不含 key 原文");

  // 车道 credentialEnv 不参与：GLM 的 key 名固定。
  const viaCredentialEnv = await quotaReaderFor(lanes.zcode({ credentialEnv: KEY_ENV }))
    .contextOf(lanes.zcode({ credentialEnv: KEY_ENV }), { resolver: resolverWith(KEY) });
  assert.equal(viaCredentialEnv.ok, false, "credentialEnv 不是 GLM 的 key 名");
  assert.equal(viaCredentialEnv.reasonCode, "credential_missing");
});

// ── MiniMax（minimax-code）────────────────────────────────────────────────────

test("MiniMax：真实响应 → general 一项两个窗口（长度按起止时间算，重置 = 结束时间）", async () => {
  const { reading, calls } = await readWith(lanes.minimax(), json(MINIMAX));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://www.minimaxi.com/v1/token_plan/remains", "区域缺省 = 国内站");
  assert.equal(calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.deepEqual(reading.limits, [{
    limitId: null, limitName: null,
    windows: [
      { windowMins: 300, usedPercent: 0, resetsAt: Math.floor(1797178058238 / 1000), nextRegen: null },
      { windowMins: 10080, usedPercent: 0, resetsAt: Math.floor(1797764858238 / 1000), nextRegen: null },
    ],
  }]);
  assert.deepEqual([reading.balances, reading.ordinaryUsageAllowed], [[], null]);
});

test("MiniMax：区域/env——缺省与 cn 同站；其它区用国际站且作用域分开；同 key 不同区不共用", async () => {
  const contextOf = (lane) => quotaReaderFor(lane).contextOf(lane, { resolver: resolverWith(KEY) });
  const cn = await contextOf(lanes.minimax());
  const cnExplicit = await contextOf(lanes.minimax({ env: { MCODE_REGION: "cn" } }));
  const intl = await contextOf(lanes.minimax({ env: { MCODE_REGION: "intl" } }));
  assert.equal(cn.scopeKey, cnExplicit.scopeKey, "缺省与 cn 是同一个作用域");
  assert.notEqual(cn.scopeKey, intl.scopeKey, "不同区不共用读数");

  const intlRead = await readWith(lanes.minimax({ env: { MCODE_REGION: "intl" } }), json(MINIMAX));
  assert.equal(intlRead.calls[0].url, "https://api.minimax.io/v1/token_plan/remains", "其它区 = 国际站");
});

test("MiniMax：base_resp.status_code 不为 0 归 http_error；没有 general 项、窗口字段缺失归 unexpected_shape", async () => {
  const { reading } = await readWith(lanes.minimax(),
    json({ ...MINIMAX, base_resp: { status_code: 1004, status_msg: "invalid api key" } }));
  assert.deepEqual(reading, quotaReadingFailed("http_error", OBSERVED_AT, QUOTA_SOURCE));

  for (const [label, body] of [
    ["没有 model_remains", { base_resp: { status_code: 0 } }],
    ["没有 general 项", { model_remains: [{ model_name: "abab" }], base_resp: { status_code: 0 } }],
    ["缺每周窗", { model_remains: [{ ...MINIMAX.model_remains[0], weekly_start_time: undefined }] , base_resp: { status_code: 0 } }],
    ["remaining 不是数字", { model_remains: [{ ...MINIMAX.model_remains[0], current_interval_remaining_percent: "100" }], base_resp: { status_code: 0 } }],
  ]) {
    const { reading: failed } = await readWith(lanes.minimax(), json(body));
    assert.deepEqual(failed, quotaReadingFailed("unexpected_shape", OBSERVED_AT, QUOTA_SOURCE), label);
  }
});

test("MiniMax：没有 key、车道 env 带凭据各有原因码；作用域键不含 key", async () => {
  const contextOf = (lane, key) => quotaReaderFor(lane).contextOf(lane, { resolver: resolverWith(key) });
  assert.deepEqual(await contextOf(lanes.minimax(), undefined), { ok: false, reasonCode: "credential_missing" });
  assert.deepEqual(await contextOf(lanes.minimax({ env: { WAO_TEST_TOKEN: "x" } }), KEY),
    { ok: false, reasonCode: "credential_rejected" });
  const context = await contextOf(lanes.minimax(), KEY);
  assert.ok(!context.scopeKey.includes(KEY));
});

// ── 能力面：三个后端共用同一份读取器与来源标签 ───────────────────────────────

test("能力面：deepseek-acp / zcode / minimax-code 都经工厂拿到同一来源标签的读取器", async () => {
  for (const lane of [lanes.deepseek(), lanes.zcode(), lanes.minimax()]) {
    const reader = quotaReaderFor(lane);
    assert.equal(typeof reader.read, "function");
    assert.equal(typeof reader.contextOf, "function");
    assert.equal(reader.source, QUOTA_SOURCE);
  }
});
