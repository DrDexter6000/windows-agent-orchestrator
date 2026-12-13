// test/backends/deepSeekQuota.test.js
//
// 第 287 批：deepseek-acp 后端的额度读取能力 quotaContext / readQuota
//（src/backends/deepSeekQuota.js）。按生效条目的 model.providerID 选两个固定
// 地址之一，GET + Bearer 凭据，内置 fetch（注入缝，测试不联网）。
//
// 钉住的声称：
//   - 两种真实响应的投影（白名单投影，响应其余字段一概不进读数）：
//     余额来源 → balances（-0.00 归一成 0）+ ordinaryUsageAllowed = is_available、
//     limits 空；周期窗口来源 → 一个 primary 窗口（windowMins 10080、
//     usedPercent = 100 − percentRemaining 保留一位小数、resetsAt null、
//     nextRegen = { percent, at（Unix 秒）}）、balances 空；
//   - 凭据：经 inheritedEnvNames + 传入的 resolver 解析（不读真实用户环境）；
//     车道 env 带凭据形状的键 → credential_rejected（派发同一道检查）；
//     解析不到值 → credential_missing，不发请求；
//   - 未知 providerID → 没有数据源（quotaContext 返回 null）；
//   - HTTP 面：非 2xx、重定向、网络不通 → http_error；超时 → timeout；
//     响应体超 64 KiB、JSON 解析不了、字段不对 → unexpected_shape；
//   - key、响应原文、错误原文一律不进读数；scopeKey = providerID + key 的
//     sha256，不含原文；
//   - 能力面：工厂按能力查询交出读取器。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { DeepSeekAcpBackend } from "../../src/backends/deepSeekAcp.js";
import { quotaReaderFor } from "../../src/backends/factory.js";
import { QUOTA_SOURCE } from "../../src/backends/deepSeekQuota.js";
import { isQuotaReading, noQuotaSource, quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const OBSERVED_AT = "2026-12-13T09:00:00.000Z";
const FIXED_NOW = () => Date.parse(OBSERVED_AT);
const KEY_ENV = "WAO_TEST_DEEPSEEK_API_KEY";
const KEY = "wao-quota-test-key-sentinel";
const DEEPSEEK_URL = "https://api.deepseek.com/user/balance";
const SYNTHETIC_URL = "https://api.synthetic.new/v2/quotas";
// 任务书给的两份真实响应（余额来源 / 周期窗口来源）。
const BALANCE_PAYLOAD = {
  is_available: false,
  balance_infos: [{ currency: "CNY", total_balance: "-0.00", granted_balance: "0.00", topped_up_balance: "-0.00" }],
};
const WEEKLY_PAYLOAD = {
  subscription: { limit: 500, requests: 0, renewsAt: "2026-12-13T14:54:58.519Z" },
  search: { limit: 10, requests: 3 },
  planWeeklyLimit: { nextRegenAt: "2026-12-13T11:26:33.000Z", percentRemaining: 74.95900422857143, nextRegenPercent: 2 },
};
const WEEKLY_REGEN_AT_SEC = Date.parse(WEEKLY_PAYLOAD.planWeeklyLimit.nextRegenAt) / 1000;

/** 不读真实 Windows 用户环境的解析器（测试里不碰凭据面）。 */
const noBridge = () => createEnvResolver(async () => undefined);
/** 用户环境桥的假读器：只对给定名字返回值。 */
const bridgeWith = (values) => createEnvResolver(async (name) => values[name]);

const agent = (over = {}) => ({
  id: "sol",
  backend: "deepseek-acp",
  cwd: "D:/wao-deepseek-quota",
  credentialEnv: KEY_ENV,
  model: { id: "m1", providerID: "deepseek-official" },
  ...over,
});

/** 记录调用并以给定应答（或抛错）回话的假 fetch。 */
function fakeFetch(reply) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return typeof reply === "function" ? reply(url, init) : reply;
  };
  impl.calls = calls;
  return impl;
}

const jsonResponse = (payload, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  // TextEncoder 的结果自带独立 ArrayBuffer（Buffer 小块会落进共享池，.buffer 不是整段原文）。
  arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(payload)).buffer,
  body: null,
});

/** 后端 + 上下文，一次算好（readQuota 的缓存层传回的是同一个 context）。 */
async function contextOf(a, opts = {}) {
  const backend = new DeepSeekAcpBackend();
  return backend.quotaContext(a, opts);
}

// ════ 投影 ════

test("readQuota：余额来源真实响应 → balances 投影（-0.00 归一 0）+ ordinaryUsageAllowed=is_available，limits 空", async () => {
  const fetch = fakeFetch(jsonResponse(BALANCE_PAYLOAD));
  const backend = new DeepSeekAcpBackend();
  const reading = await backend.readQuota(agent(), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW, fetchImpl: fetch,
  });
  assert.deepEqual(reading, {
    status: "ok",
    reasonCode: null,
    limits: [],
    resetCredits: null,
    ordinaryUsageAllowed: false,
    balances: [{ currency: "CNY", total: 0 }],
    observedAt: OBSERVED_AT,
    source: QUOTA_SOURCE,
  });
  assert.equal(isQuotaReading(reading), true, "读数是闭集形状");

  // 请求形状：恰一次、GET、两个固定地址之一、redirect 禁止、Bearer 凭据头。
  assert.equal(fetch.calls.length, 1);
  assert.equal(fetch.calls[0].url, DEEPSEEK_URL);
  assert.equal(fetch.calls[0].init.method, "GET");
  assert.equal(fetch.calls[0].init.redirect, "error");
  assert.equal(fetch.calls[0].init.headers.authorization, `Bearer ${KEY}`);
  assert.ok(fetch.calls[0].init.signal instanceof AbortSignal, "请求带超时中止信号");

  // key 与响应原文不进读数。
  const serialized = JSON.stringify(reading);
  assert.ok(!serialized.includes(KEY), "key 原文不进读数");
  assert.ok(!serialized.includes("granted_balance") && !serialized.includes("topped_up_balance"),
    "响应原文不进读数（只拷白名单字段）");
});

test("readQuota：周期窗口来源真实响应 → 一个 primary 窗口（10080 分钟、usedPercent 取一位小数、nextRegen=Unix 秒）", async () => {
  const fetch = fakeFetch(jsonResponse(WEEKLY_PAYLOAD));
  const backend = new DeepSeekAcpBackend();
  const reading = await backend.readQuota(agent({ model: { id: "m1", providerID: "synthetic" } }), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW, fetchImpl: fetch,
  });
  assert.deepEqual(reading, {
    status: "ok",
    reasonCode: null,
    limits: [{
      limitId: "planWeeklyLimit",
      limitName: null,
      windows: [{
        kind: "primary", windowMins: 10080, usedPercent: 25, resetsAt: null,
        nextRegen: { percent: 2, at: WEEKLY_REGEN_AT_SEC },
      }],
    }],
    resetCredits: null,
    ordinaryUsageAllowed: null,
    balances: [],
    observedAt: OBSERVED_AT,
    source: QUOTA_SOURCE,
  });
  assert.equal(isQuotaReading(reading), true, "读数是闭集形状");
  assert.equal(fetch.calls[0].url, SYNTHETIC_URL, "synthetic 车道打它的固定地址");
  const serialized = JSON.stringify(reading);
  assert.ok(!serialized.includes("subscription") && !serialized.includes("renewsAt"),
    "subscription 与 search 不投影");
  assert.ok(!serialized.includes("74.959"), "percentRemaining 原值不进读数");
});

// ════ 凭据面 ════

test("quotaContext：作用域键 = providerID + key 的 sha256，不含原文；不同 key/provider 不撞键", async () => {
  const backend = new DeepSeekAcpBackend();
  const context = await backend.quotaContext(agent(), { resolver: bridgeWith({ [KEY_ENV]: KEY }) });
  assert.equal(context.ok, true);
  assert.equal(context.url, DEEPSEEK_URL);
  assert.equal(context.providerID, "deepseek-official");
  assert.equal(context.scopeKey, `deepseek-official:${createHash("sha256").update(KEY).digest("hex")}`);
  assert.ok(!context.scopeKey.includes(KEY), "作用域键不含 key 原文");

  const otherKey = await backend.quotaContext(agent(), { resolver: bridgeWith({ [KEY_ENV]: `${KEY}-2` }) });
  const otherProvider = await backend.quotaContext(agent({ model: { id: "m1", providerID: "synthetic" } }), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }),
  });
  assert.notEqual(otherKey.scopeKey, context.scopeKey, "不同 key 不同作用域");
  assert.notEqual(otherProvider.scopeKey, context.scopeKey, "不同 providerID 不同作用域");
});

test("quotaContext：车道 env 带凭据形状的键 → credential_rejected（派发同一道检查）；解析不到值 → credential_missing", async () => {
  const backend = new DeepSeekAcpBackend();
  const rejected = await backend.quotaContext(agent({ env: { WAO_TEST_TOKEN: "test-secret-value" } }), {
    resolver: noBridge(),
  });
  assert.deepEqual(rejected, { ok: false, reasonCode: "credential_rejected" });

  const missing = await backend.quotaContext(agent(), { resolver: noBridge() });
  assert.deepEqual(missing, { ok: false, reasonCode: "credential_missing" });
});

test("readQuota：缺 key → credential_missing，不发请求", async () => {
  const fetch = fakeFetch(jsonResponse(BALANCE_PAYLOAD));
  const backend = new DeepSeekAcpBackend();
  const reading = await backend.readQuota(agent(), { resolver: noBridge(), now: FIXED_NOW, fetchImpl: fetch });
  assert.deepEqual(reading, quotaReadingFailed("credential_missing", OBSERVED_AT, QUOTA_SOURCE));
  assert.equal(fetch.calls.length, 0, "没有凭据就不发请求");
});

test("quotaContext / readQuota：未知 providerID → 没有数据源（context null，读数 no_source）", async () => {
  const backend = new DeepSeekAcpBackend();
  const context = await backend.quotaContext(agent({ model: { id: "m1", providerID: "other-provider" } }), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }),
  });
  assert.equal(context, null, "没有数据源：上下文为 null");
  const fetch = fakeFetch(jsonResponse(BALANCE_PAYLOAD));
  const reading = await backend.readQuota(agent({ model: { id: "m1", providerID: "other-provider" } }), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW, fetchImpl: fetch,
  });
  assert.deepEqual(reading, noQuotaSource(OBSERVED_AT));
  assert.equal(fetch.calls.length, 0, "没有数据源也不发请求");
});

// ════ HTTP 面 ════

test("readQuota：非 2xx、重定向、网络不通 → http_error；响应原文不进读数", async () => {
  const backend = new DeepSeekAcpBackend();
  const optsOf = (fetch) => ({ resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW, fetchImpl: fetch });

  const unauthorized = fakeFetch(jsonResponse({ RAW_ERROR_SENTINEL: "no-keys-here" }, 401));
  const unauthorizedReading = await backend.readQuota(agent(), optsOf(unauthorized));
  assert.deepEqual(unauthorizedReading, quotaReadingFailed("http_error", OBSERVED_AT, QUOTA_SOURCE));
  assert.ok(!JSON.stringify(unauthorizedReading).includes("RAW_ERROR_SENTINEL"), "非 2xx 的响应原文不进读数");

  // redirect: "error" 下 fetch 对重定向直接拒绝（与内置 fetch 同形状）。
  const redirect = fakeFetch(async () => { throw new TypeError("redirect mode is 'error'"); });
  assert.deepEqual(await backend.readQuota(agent(), optsOf(redirect)),
    quotaReadingFailed("http_error", OBSERVED_AT, QUOTA_SOURCE));

  const refused = fakeFetch(async () => { throw new Error("ECONNREFUSED 127.0.0.1:443"); });
  assert.deepEqual(await backend.readQuota(agent(), optsOf(refused)),
    quotaReadingFailed("http_error", OBSERVED_AT, QUOTA_SOURCE),
    "网络不通也归 http_error");
  const refusedSerialized = JSON.stringify(await backend.readQuota(agent(), optsOf(refused)));
  assert.ok(!refusedSerialized.includes("ECONNREFUSED"), "网络错误原文不进读数");
});

test("readQuota：超时 → timeout；中止后不再等响应", async () => {
  const backend = new DeepSeekAcpBackend();
  const fetch = fakeFetch((url, init) => new Promise((resolve, reject) => {
    init.signal.addEventListener("abort", () => reject(new Error("The operation was aborted")));
    const timer = setTimeout(() => resolve(jsonResponse(BALANCE_PAYLOAD)), 5_000);
    if (typeof timer.unref === "function") timer.unref(); // 已被中止收口的应答不拖住事件循环
  }));
  const reading = await backend.readQuota(agent(), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW, fetchImpl: fetch, timeoutMs: 30,
  });
  assert.deepEqual(reading, quotaReadingFailed("timeout", OBSERVED_AT, QUOTA_SOURCE));
});

test("readQuota：响应体超 64 KiB / JSON 解析不了 / 字段不对 → unexpected_shape", async () => {
  const backend = new DeepSeekAcpBackend();
  const optsOf = (fetch) => ({ resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW, fetchImpl: fetch });

  const oversized = fakeFetch({
    ok: true, status: 200,
    arrayBuffer: async () => new TextEncoder().encode("a".repeat(64 * 1024 + 1)).buffer,
    body: null,
  });
  assert.deepEqual(await backend.readQuota(agent(), optsOf(oversized)),
    quotaReadingFailed("unexpected_shape", OBSERVED_AT, QUOTA_SOURCE), "超过 64 KiB 不解析");

  const notJson = fakeFetch({
    ok: true, status: 200,
    arrayBuffer: async () => new TextEncoder().encode("<html>gateway noise</html>").buffer,
    body: null,
  });
  assert.deepEqual(await backend.readQuota(agent(), optsOf(notJson)),
    quotaReadingFailed("unexpected_shape", OBSERVED_AT, QUOTA_SOURCE), "非 JSON 响应");

  for (const [label, payload] of [
    ["is_available 不是布尔", { is_available: "no", balance_infos: [] }],
    ["balance_infos 缺席", { is_available: true }],
    ["total_balance 不是数字串", { is_available: true, balance_infos: [{ currency: "CNY", total_balance: "many" }] }],
    ["planWeeklyLimit 缺席", { subscription: {} }],
    ["percentRemaining 不是数字", { planWeeklyLimit: { nextRegenAt: "2026-12-13T11:26:33.000Z", percentRemaining: "75", nextRegenPercent: 2 } }],
    ["nextRegenAt 解析不了", { planWeeklyLimit: { nextRegenAt: "soon", percentRemaining: 75, nextRegenPercent: 2 } }],
  ]) {
    const bad = fakeFetch(jsonResponse(payload));
    const reading = await backend.readQuota(agent(), optsOf(bad));
    assert.deepEqual(reading, quotaReadingFailed("unexpected_shape", OBSERVED_AT, QUOTA_SOURCE), label);
  }
});

// ════ 能力面 ════

test("工厂能力查询：deepseek-acp 车道交出读取器（source 标签），缓存层可按能力取用", async () => {
  const reader = quotaReaderFor(agent());
  assert.ok(reader, "deepseek-acp 有额度读取能力");
  assert.equal(reader.source, QUOTA_SOURCE);
  const context = await reader.contextOf(agent(), { resolver: bridgeWith({ [KEY_ENV]: KEY }) });
  assert.equal(context.ok, true);
  const reading = await reader.read(agent(), {
    resolver: bridgeWith({ [KEY_ENV]: KEY }), now: FIXED_NOW,
    context, fetchImpl: fakeFetch(jsonResponse(BALANCE_PAYLOAD)),
  });
  assert.equal(reading.status, "ok");
  assert.equal(reading.source, QUOTA_SOURCE);
});
