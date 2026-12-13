// test/backends/deepSeekQuota.test.js
//
// deepseek-acp 后端的额度读取（src/backends/deepSeekQuota.js）。fetch 一律注入，不联网；
// 两份响应取自 2026-12-13 的真实应答。
import { test } from "node:test";
import assert from "node:assert/strict";

import { quotaReaderFor } from "../../src/backends/factory.js";
import { QUOTA_SOURCE } from "../../src/backends/deepSeekQuota.js";
import { isQuotaReading, quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const OBSERVED_AT = "2026-12-13T09:00:00.000Z";
const KEY_ENV = "WAO_TEST_QUOTA_API_KEY";
const KEY = "wao-quota-test-key-sentinel";
const BALANCE = {
  is_available: false,
  balance_infos: [{ currency: "CNY", total_balance: "-0.00", granted_balance: "0.00", topped_up_balance: "-0.00" }],
};
const WEEKLY = {
  subscription: { limit: 500, requests: 0, renewsAt: "2026-12-13T14:54:58.519Z" },
  planWeeklyLimit: { nextRegenAt: "2026-12-13T11:26:33.000Z", percentRemaining: 74.95900422857143, nextRegenPercent: 2 },
};

const agent = (providerID = "deepseek-official", over = {}) => ({
  id: "lane", backend: "deepseek-acp", cwd: "D:/x", credentialEnv: KEY_ENV, model: { id: "m", providerID }, ...over,
});
const resolverWith = (key) => createEnvResolver(async (name) => (name === KEY_ENV ? key : undefined));
const json = (payload, status = 200) => async () => new Response(JSON.stringify(payload), { status });

/** 走缓存层的同一条路：读取器 → 上下文 → 读取。 */
async function readWith(fetchImpl, { providerID, timeoutMs } = {}) {
  const lane = agent(providerID);
  const reader = quotaReaderFor(lane);
  const context = await reader.contextOf(lane, { resolver: resolverWith(KEY) });
  const calls = [];
  const reading = await reader.read(lane, {
    context, timeoutMs, now: () => Date.parse(OBSERVED_AT),
    fetchImpl: (url, init) => { calls.push({ url, init }); return fetchImpl(url, init); },
  });
  assert.equal(isQuotaReading(reading), true, "读数恒为闭集形状");
  assert.ok(!JSON.stringify(reading).includes(KEY), "key 不进读数");
  return { reading, calls };
}

test("DeepSeek 余额：真实响应的投影与请求形状", async () => {
  const { reading, calls } = await readWith(json(BALANCE));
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
  const { reading, calls } = await readWith(json(WEEKLY), { providerID: "synthetic" });
  assert.equal(calls[0].url, "https://api.synthetic.new/v2/quotas");
  assert.deepEqual(reading.limits, [{
    limitId: "planWeeklyLimit", limitName: null,
    windows: [{
      kind: "primary", windowMins: 10080, usedPercent: 25, resetsAt: null,
      nextRegen: { percent: 2, at: Date.parse("2026-12-13T11:26:33.000Z") / 1000 },
    }],
  }]);
  assert.deepEqual([reading.balances, reading.ordinaryUsageAllowed], [[], null]);
});

test("上下文：未知服务商没有数据源；没有 key、车道 env 带凭据各有原因码；作用域键不含 key", async () => {
  const contextOf = (lane, key) => quotaReaderFor(lane).contextOf(lane, { resolver: resolverWith(key) });
  assert.equal(await contextOf(agent("other-provider"), KEY), null);
  assert.deepEqual(await contextOf(agent(), undefined), { ok: false, reasonCode: "credential_missing" });
  assert.deepEqual(await contextOf(agent("synthetic", { env: { WAO_TEST_TOKEN: "x" } }), KEY),
    { ok: false, reasonCode: "credential_rejected" });
  const keys = await Promise.all([
    contextOf(agent(), KEY), contextOf(agent(), `${KEY}-2`), contextOf(agent("synthetic"), KEY),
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
  for (const [label, fetchImpl, reasonCode, opts] of [
    ["401", json({ error: "RAW" }, 401), "http_error"],
    ["重定向", raise("redirect mode is set to error"), "http_error"],
    ["网络不通", raise("fetch failed"), "http_error"],
    ["超时", untilAborted, "timeout", { timeoutMs: 30 }],
    ["不是 JSON", async () => new Response("<html>"), "unexpected_shape"],
    ["响应过大", async () => new Response(" ".repeat(64 * 1024) + JSON.stringify(BALANCE)), "unexpected_shape"],
    ["is_available 不是布尔", json({ ...BALANCE, is_available: "no" }), "unexpected_shape"],
    ["没有 balance_infos", json({ is_available: true }), "unexpected_shape"],
    ["余额不是数字", json({ is_available: true, balance_infos: [{ currency: "CNY", total_balance: "many" }] }), "unexpected_shape"],
    ["没有周额度", json({ subscription: {} }), "unexpected_shape", { providerID: "synthetic" }],
    ["恢复时刻读不出", json({ planWeeklyLimit: { ...WEEKLY.planWeeklyLimit, nextRegenAt: "soon" } }), "unexpected_shape", { providerID: "synthetic" }],
  ]) {
    const { reading } = await readWith(fetchImpl, opts);
    assert.deepEqual(reading, quotaReadingFailed(reasonCode, OBSERVED_AT, QUOTA_SOURCE), label);
  }
});
