// test/application/laneQuota.test.js
//
// 第 220 批（TD-408 第一刀）：车道额度的进程内缓存与读取服务
// （src/application/laneQuota.js）。全部用注入的假读取器，不起任何子进程、不联网；
// 缺省的快照 store 一律换注入临时路径的实例，绝不读写真实快照文件。
//
// 钉住的声称：
//   - 同键并发只读一次（在途合并）；两条同作用域的车道拿到同一份读数；
//   - 键 = 来源 + 登录作用域；作用域与交给读取进程的 env/cwd 是同一次能力调用的
//     结果（缓存键不会和真正 spawn 的环境不同源）。不是车道名、也不是额度池名：
//     不同 CODEX_HOME 分开读，换作用域就重读；只有缓存键相同的车道才算"读的是
//     同一份"（cacheKeys 里给出）。
//   - ok 读数缓存 10 分钟（全机快照的新鲜度），但到最早的 resetsAt 提前失效；
//     重置时刻已过的读数不缓存；
//   - 失败不缓存；并发失败的读也只试一次；
//   - 没有读取器、未接线、条目无效的车道 → no_source，且不去问读取器；
//   - 读取器抛错 / 给不出作用域 → read_failed，不上抛，不连累别的车道，闭集外的
//     内容不外泄；车道 env 被凭据检查拒绝 → credential_rejected，同样不起进程；
//   - 一次调用里各车道共用同一个环境解析器（用户环境桥按名字只读一次）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { collectLaneQuota, createQuotaCache, LEAD_QUOTA_STORE_OPTIONS, leadStoreOptions, quotaCacheKey, QUOTA_CACHE_TTL_MS, QUOTA_LEAD_FRESHNESS_MS } from "../../src/application/laneQuota.js";
import { computeQuotaState } from "../../src/application/quotaState.js";
import { createQuotaSnapshotStore, QUOTA_SNAPSHOT_TTL_MS } from "../../src/application/quotaSnapshot.js";
import { isQuotaReading, noQuotaSource, quotaReadingFailed } from "../../src/backends/quotaRead.js";
import { quotaScopeKey } from "../../src/backends/codexQuota.js";
import { buildChildEnv } from "../../src/backends/processBackend.js";
import { createEnvResolver } from "../../src/application/credentialReadiness.js";

const T0 = Date.parse("2026-12-04T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const SOURCE = "fake-source";

function makeClock(startMs = T0) {
  let now = startMs;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

const okReading = (over = {}) => ({
  status: "ok", reasonCode: null, limits: [], resetCredits: null, ordinaryUsageAllowed: null,
  balances: [], observedAt: iso(T0), source: SOURCE, ...over,
});
const windowAt = (resetsAtSec) => ({
  limitId: "codex", limitName: "Codex",
  windows: [{ windowMins: 300, usedPercent: 37, resetsAt: resetsAtSec, nextRegen: null }],
});
const lane = (id, wiring = "wired") => ({ id, wiring });
const agent = (id, over = {}) => ({ id, backend: "fake", cwd: "D:/wao-lane-quota", ...over });

/** 读取上下文：能力调用一次算出 {环境, cwd, 作用域键}（假读取器只关心作用域键）。 */
const okContext = (scopeKey, over = {}) => ({
  ok: true, scopeKey, childEnv: { LANE_FAKE_ENV: "1" }, cwd: "D:/wao-lane-quota", ...over,
});

/** 假读取器：contextOfLane(agent) 给上下文（null = 该车道没有读取器），produce 给读数。 */
function recordingReaders(contextOfLane, produce = () => okReading()) {
  const calls = [];
  const readerFor = (a) => {
    const context = contextOfLane(a);
    if (context === null) return null;
    return {
      source: SOURCE,
      contextOf: async (subject, opts) => {
        calls.push({ phase: "context", id: subject.id, resolver: opts.resolver });
        return context;
      },
      read: async (subject, opts) => {
        calls.push({ phase: "read", id: subject.id, resolver: opts.resolver, context: opts.context });
        return produce(subject, opts);
      },
    };
  };
  return { calls, readerFor };
}
const readCalls = (calls) => calls.filter((c) => c.phase === "read");
const contextCalls = (calls) => calls.filter((c) => c.phase === "context");

/** 真实的作用域推导（子进程实际收到的 CODEX_HOME → 规范化路径），不起进程。 */
const realContextOf = (a) => {
  const cwd = a.cwd ?? "D:/wao-lane-quota";
  return okContext(quotaScopeKey(buildChildEnv(["CODEX_HOME"], a.env ?? {}, {}, {}), { cwd }), { cwd });
};

// ════ 缓存本体 ════

test("createQuotaCache：同键并发只加载一次（在途合并），加载完成后复用；别的键各算各的", async () => {
  const cache = createQuotaCache({ now: makeClock().now });
  let loads = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const load = async () => { loads += 1; await gate; return okReading(); };
  const pending = [cache.read("k", load), cache.read("k", load), cache.read("k", load)];
  const later = cache.read("k", load); // 第一次还没返回就到的请求
  await new Promise((r) => setImmediate(r));
  assert.equal(loads, 1, "在途期间的同键请求共用同一次加载");
  release();
  const readings = await Promise.all([...pending, later]);
  assert.equal(new Set(readings).size, 1, "拿到的是同一个读数对象");
  assert.equal(await cache.read("k", load), readings[0], "加载完成后 5 分钟内直接复用");
  assert.equal(loads, 1);
  await cache.read("other", load);
  assert.equal(loads, 2, "另一个键各加载各的");
});

test("quotaCacheKey：来源与作用域都进键，不同组合不撞键", () => {
  assert.equal(quotaCacheKey({ source: "a", scopeKey: "b" }), quotaCacheKey({ source: "a", scopeKey: "b" }));
  const keys = [
    quotaCacheKey({ source: "a", scopeKey: "b" }),
    quotaCacheKey({ source: "a", scopeKey: "c" }),
    quotaCacheKey({ source: "c", scopeKey: "b" }),
  ];
  assert.equal(new Set(keys).size, 3);
});

// ════ 服务：同键只读一次 ════

test("collectLaneQuota：同一作用域的两条车道只读一次，两条拿到同一份读数", async () => {
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"), (a) => okReading({ resetCredits: 2 }));
  const { readings } = await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } },
    { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) },
  );
  assert.equal(readCalls(calls).length, 1, "sol、astra 同作用域——读取器只被调一次");
  assert.deepEqual(contextCalls(calls).map((c) => c.id), ["sol", "astra"], "两条车道各自问了一次作用域（一次能力调用算全上下文）");
  assert.deepEqual([...readings.keys()], ["sol", "astra"], "每条车道都有读数，顺序=车道序");
  assert.equal(readings.get("sol"), readings.get("astra"), "两条车道是同一个读数对象");
  assert.equal(readings.get("sol").status, "ok");
  assert.equal(readings.get("sol").resetCredits, 2);
  // 读取器拿到的就是派生缓存键的那份上下文（env/cwd 不再第二次构建）。
  assert.equal(readCalls(calls)[0].context.scopeKey, "home-a");
  assert.deepEqual(readCalls(calls)[0].context.childEnv, { LANE_FAKE_ENV: "1" });
});

test("collectLaneQuota：只有缓存键相同的车道才算读的同一份（cacheKeys 给出），额度池名不参与", async () => {
  const { calls, readerFor } = recordingReaders((a) => okContext(`home-${a.id}`));
  const { readings, cacheKeys } = await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } },
    { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) },
  );
  assert.equal(readCalls(calls).length, 2, "登录作用域不同：各读各的");
  assert.notEqual(cacheKeys.get("sol"), cacheKeys.get("astra"), "不同作用域 → 不同缓存键");
  assert.notEqual(readings.get("sol"), readings.get("astra"), "两份读数");
});

test("collectLaneQuota：凭据检查拒绝 → credential_rejected，不读、不共用；别的车道照常", async () => {
  const { calls, readerFor } = recordingReaders((a) => (a.id === "sol"
    ? { ok: false, reasonCode: "credential_rejected" }
    : okContext("home-astra")));
  const { readings, cacheKeys } = await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } },
    { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) },
  );
  assert.deepEqual(readings.get("sol"), quotaReadingFailed("credential_rejected", iso(T0), SOURCE));
  assert.equal(cacheKeys.has("sol"), false, "没起读取进程就没有缓存键");
  assert.equal(readings.get("astra").status, "ok", "别的车道照常");
  assert.deepEqual(readCalls(calls).map((c) => c.id), ["astra"], "被拒的车道不调用读取器");
});

test("collectLaneQuota：键跟作用域走，不跟车道名——换了作用域就重读，换回来还是缓存", async () => {
  const scopes = { sol: okContext("home-a"), astra: okContext("home-a") };
  const { calls, readerFor } = recordingReaders((a) => scopes[a.id]);
  const cache = createQuotaCache({ now: makeClock().now });
  const input = { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } };

  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1);
  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1, "第二次调用命中缓存，不再读");

  scopes.astra = okContext("home-b");
  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 2, "astra 换了作用域——只为它重读");
  assert.equal(readCalls(calls).at(-1).id, "astra");
  scopes.astra = okContext("home-a");
  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 2, "换回原作用域：那份还在缓存里");
});

test("collectLaneQuota：不同 CODEX_HOME 分开读——作用域取自生效的 CODEX_HOME（车道 env）", async () => {
  const { calls, readerFor } = recordingReaders(realContextOf);
  // 本机形状的绝对路径；大小写不同算同一目录只在 Windows 成立，其他系统只差尾斜杠。
  const onWindows = process.platform === "win32";
  const input = {
    lanes: [lane("sol"), lane("astra"), lane("spare")],
    agents: {
      sol: agent("sol", { env: { CODEX_HOME: onWindows ? "C:\\Homes\\A" : "/homes/A" } }),
      astra: agent("astra", { env: { CODEX_HOME: onWindows ? "c:\\homes\\a\\" : "/homes/A/" } }), // 同一目录的另一种写法
      spare: agent("spare", { env: { CODEX_HOME: onWindows ? "C:\\Homes\\B" : "/homes/B" } }),
    },
  };
  const { readings } = await collectLaneQuota(input, {
    readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }),
  });
  assert.equal(readCalls(calls).length, 2, "两个登录作用域各读一次");
  assert.deepEqual([...new Set(readCalls(calls).map((c) => c.id))].sort(), ["sol", "spare"].sort(), "astra 与 sol 同作用域，被合并");
  assert.equal(readings.get("sol"), readings.get("astra"), "同一目录的不同写法命中同一份读数");
  assert.notEqual(readings.get("sol"), readings.get("spare"), "不同 CODEX_HOME 是两份读数");
});

// ════ 服务：失效 ════

test("collectLaneQuota：ok 读数缓存 10 分钟，但到最早的 resetsAt 提前失效", async () => {
  assert.equal(QUOTA_CACHE_TTL_MS, 10 * 60_000);
  const clock = makeClock();
  const resetsAtSec = (T0 + 60_000) / 1000; // 一分钟后重置，早于 5 分钟
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"), () => okReading({ limits: [windowAt(resetsAtSec)] }));
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  clock.advance(59_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 1, "重置前复用");
  clock.advance(2_000); // 越过 resetsAt
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 2, "到 resetsAt 即失效，还没到 5 分钟也重读");
});

test("collectLaneQuota：没有 resetsAt（或很晚）的读数活满 10 分钟；重置时刻已过的读数根本不缓存", async () => {
  const clock = makeClock();
  let current = okReading();
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"), () => current);
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  current = okReading({ limits: [windowAt(null)] }); // 窗口没有重置时刻
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  clock.advance(10 * 60_000 - 1_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 1, "差一秒到 10 分钟：仍复用");
  clock.advance(2_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 2, "满 10 分钟失效");

  const fresh = createQuotaCache({ now: clock.now });
  current = okReading({ limits: [windowAt((clock.now() - 1_000) / 1000)] }); // resetsAt 已过
  await collectLaneQuota(input, { readerFor, cache: fresh, now: clock.now });
  await collectLaneQuota(input, { readerFor, cache: fresh, now: clock.now });
  assert.equal(readCalls(calls).length, 4, "重置时刻已过的读数不缓存：连续两次各读一次");
});

test("collectLaneQuota：多个窗口取最早的重置时刻；两个上限（10 分钟 / resetsAt）取先到的", async () => {
  const clock = makeClock();
  const limits = [
    windowAt((T0 + 40 * 60_000) / 1000), // 晚于 10 分钟
    { limitId: "review", limitName: "Code Review", windows: [{ windowMins: 10080, usedPercent: 81, resetsAt: (T0 + 90_000) / 1000, nextRegen: null }] },
  ];
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"), () => okReading({ limits }));
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  clock.advance(89_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 1);
  clock.advance(2_000); // 最早的那个窗口重置了
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 2, "最早的 resetsAt 决定失效");
});

test("collectLaneQuota：缓存提前失效也看 nextRegen.at（第 287 批的下次恢复通道）", async () => {
  const clock = makeClock();
  const regenWindow = () => ({
    limitId: "planWeeklyLimit", limitName: null,
    windows: [{ windowMins: 10080, usedPercent: 25, resetsAt: null, nextRegen: { percent: 2, at: (T0 + 60_000) / 1000 } }],
  });
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"), () => okReading({ limits: [regenWindow()] }));
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  clock.advance(59_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 1, "下次恢复前复用");
  clock.advance(2_000); // 越过 nextRegen.at
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 2, "到 nextRegen.at 即失效（resetsAt=null 不挡）");
});

// ════ 服务：失败 ════

test("collectLaneQuota：失败不缓存；并发失败的读也只试一次", async () => {
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"), () => quotaReadingFailed("timeout", iso(T0), SOURCE));
  const cache = createQuotaCache({ now: makeClock().now });
  const input = { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } };

  const { readings } = await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1, "同一次调用里并发失败只试一次");
  assert.deepEqual(readings.get("sol"), quotaReadingFailed("timeout", iso(T0), SOURCE));
  assert.equal(readings.get("astra"), readings.get("sol"));

  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 2, "下一次调用重新读（失败没有进缓存）");
});

test("collectLaneQuota：没有读取器、未接线、条目无效的车道 → no_source，不去问读取器", async () => {
  const { calls, readerFor } = recordingReaders((a) => (a.id === "sol" ? okContext("home-a") : null));
  const { readings } = await collectLaneQuota({
    lanes: [lane("sol"), lane("other"), lane("off", "unwired"), lane("broken", "invalid")],
    agents: { sol: agent("sol"), other: agent("other"), broken: agent("broken") },
  }, { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) });
  assert.equal(readings.size, 4);
  assert.equal(readings.get("sol").status, "ok");
  assert.deepEqual(readings.get("other"), noQuotaSource(iso(T0)), "后端没有额度读取能力");
  assert.deepEqual(readings.get("off"), noQuotaSource(iso(T0)), "未接线");
  assert.deepEqual(readings.get("broken"), noQuotaSource(iso(T0)), "条目无效");
  assert.deepEqual(contextCalls(calls).map((c) => c.id), ["sol"], "没有读取器的车道到不了问作用域那一步；未接线/无效的车道根本不问读取器");
  assert.equal(readCalls(calls).length, 1);
});

test("collectLaneQuota：读取器抛错 / 给不出作用域 → read_failed，不上抛，不连累别的车道", async () => {
  const cache = createQuotaCache({ now: makeClock().now });
  const expected = quotaReadingFailed("unexpected_shape", iso(T0), SOURCE);

  const throwing = recordingReaders((a) => (a.id === "sol" ? okContext("home-a") : okContext("home-b")), (a) => {
    if (a.id === "sol") throw new Error("RAW_READER_ERROR_TEXT");
    return okReading();
  });
  const { readings } = await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } },
    { readerFor: throwing.readerFor, cache, now: makeClock().now },
  );
  assert.deepEqual(readings.get("sol"), expected, "抛错归 unexpected_shape");
  assert.ok(!JSON.stringify(readings.get("sol")).includes("RAW_READER_ERROR_TEXT"), "错误原文不进读数");
  assert.equal(readings.get("astra").status, "ok", "别的车道照常");
  await collectLaneQuota(
    { lanes: [lane("sol")], agents: { sol: agent("sol") } },
    { readerFor: throwing.readerFor, cache, now: makeClock().now },
  );
  assert.equal(readCalls(throwing.calls).length, 3, "抛错的读也不缓存");

  const noScope = recordingReaders(() => okContext("ignored"), () => okReading());
  noScope.readerFor = (a) => ({ source: SOURCE, contextOf: async () => ({ ok: false, reasonCode: "spawn_failed" }), read: async () => { noScope.calls.push({ phase: "read", id: a.id }); return okReading(); } });
  const { readings: scopeless } = await collectLaneQuota(
    { lanes: [lane("sol")], agents: { sol: agent("sol") } },
    { readerFor: noScope.readerFor, now: makeClock().now },
  );
  assert.deepEqual(scopeless.get("sol"), quotaReadingFailed("spawn_failed", iso(T0), SOURCE), "给不出作用域 = 环境构建不了");
  assert.equal(readCalls(noScope.calls).length, 0, "不给作用域就不去读");
});

test("collectLaneQuota：上下文为 null = 该车道没有数据源 → no_source；闭集内的失败原因码如实透传（credential_missing）", async () => {
  const noSource = recordingReaders(() => null, () => okReading());
  const { readings } = await collectLaneQuota(
    { lanes: [lane("sol")], agents: { sol: agent("sol") } },
    { readerFor: noSource.readerFor, now: makeClock().now },
  );
  assert.deepEqual(readings.get("sol"), noQuotaSource(iso(T0)), "读取器答 null（如按 providerID 没有固定地址）= 没有数据源");
  assert.equal(readCalls(noSource.calls).length, 0, "没有数据源就不去读");

  const missing = recordingReaders(() => okContext("ignored"), () => okReading());
  missing.readerFor = (a) => ({
    source: SOURCE,
    contextOf: async () => ({ ok: false, reasonCode: "credential_missing" }),
    read: async () => { missing.calls.push({ phase: "read", id: a.id }); return okReading(); },
  });
  const { readings: missingReadings } = await collectLaneQuota(
    { lanes: [lane("sol")], agents: { sol: agent("sol") } },
    { readerFor: missing.readerFor, now: makeClock().now },
  );
  assert.deepEqual(missingReadings.get("sol"), quotaReadingFailed("credential_missing", iso(T0), SOURCE),
    "凭据解析不到值：读取前就被挡下");
  assert.equal(readCalls(missing.calls).length, 0, "不发请求");
});

test("collectLaneQuota：读取器给出闭集外的读数 → read_failed（unexpected_shape），不缓存、不外泄", async () => {
  const clock = makeClock();
  const expected = quotaReadingFailed("unexpected_shape", iso(T0), SOURCE);
  const malformed = [
    { status: "weird-status", reasonCode: "RAW_REASON_TEXT" },
    { ...quotaReadingFailed("timeout", iso(T0), SOURCE), reasonCode: "RAW_NOT_A_CLOSED_CODE" },
    { ...okReading(), limits: "not-an-array" },
    { ...okReading(), limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: "1", usedPercent: 1, resetsAt: 1 }] }] }, // windowMins 不是整数
    { ...okReading(), limits: [{ limitId: "codex", limitName: "Codex", windows: [{ usedPercent: 1 }] }] }, // 缺键
    { ...okReading(), resetCredits: -1 },
    { ...okReading(), resetCredits: "two" },
    { ...okReading(), ordinaryUsageAllowed: "yes" },
    { ...okReading(), balances: "not-an-array" },
    { ...okReading(), balances: [{ currency: "CNY" }] }, // 余额缺 total
    { ...okReading(), balances: [{ currency: "CNY", total: "many" }] }, // total 不是数字
    { ...okReading(), balances: [{ currency: "CNY", total: 0, granted: 1 }] }, // 余额多带一个键
    { ...okReading(), limits: [{ limitId: "codex", limitName: null, windows: [{ windowMins: 1, usedPercent: 1, resetsAt: null, nextRegen: { percent: 1 } }] }] }, // nextRegen 缺 at
    { ...okReading(), limits: [{ limitId: "codex", limitName: null, windows: [{ windowMins: 1, usedPercent: 1, resetsAt: null, nextRegen: { percent: "2", at: 1 } }] }] }, // nextRegen.percent 不是数字
    { ...okReading(), limits: [{ limitId: "codex", limitName: null, windows: [{ windowMins: 1, usedPercent: 1, resetsAt: null, nextRegen: 2 }] }] }, // nextRegen 不是对象也不是 null
    { ...okReading(), accountId: "acct-SHOULD_NOT_PASS" }, // 读数层多带一个键
    { ...okReading(), limits: [{ ...windowAt(1), accountId: "acct-SHOULD_NOT_PASS" }] }, // 额度项层多带一个键
    { ...okReading(), limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 1, usedPercent: 1, resetsAt: 1, accountId: "acct-SHOULD_NOT_PASS" }] }] }, // 窗口层多带一个键
    { ...okReading(), source: null },
    { ...noQuotaSource(iso(T0)), limits: [windowAt(1)] },
    null, undefined, "ok", 42,
  ];
  for (const [i, reading] of malformed.entries()) {
    const cache = createQuotaCache({ now: clock.now });
    const { calls, readerFor } = recordingReaders(() => okContext(`home-malformed-${i}`), () => reading);
    const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };
    const got = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).readings.get("sol");
    assert.deepEqual(got, expected, `用例 ${i}：${JSON.stringify(reading)}`);
    await collectLaneQuota(input, { readerFor, cache, now: clock.now });
    assert.equal(readCalls(calls).length, 2, `用例 ${i}：闭集外的读数不缓存`);
  }
});

test("collectLaneQuota：缓存过期后重读失败——给上层的是失败读数，不是那份旧数据；恢复后照常", async () => {
  const clock = makeClock();
  let current = okReading({ limits: [windowAt((T0 + 60_000) / 1000)] });
  const { calls, readerFor } = recordingReaders(() => okContext("home-stale"), () => current);
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  const fresh = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).readings.get("sol");
  assert.equal(fresh.status, "ok");
  clock.advance(61_000); // 缓存到 resetsAt 失效
  current = quotaReadingFailed("timeout", iso(clock.now()), SOURCE);
  const stale = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).readings.get("sol");
  assert.deepEqual(stale, quotaReadingFailed("timeout", iso(clock.now()), SOURCE), "过期后读到失败就是失败，不拿旧数据顶");
  assert.notEqual(stale, fresh);
  assert.equal(readCalls(calls).length, 2);

  current = okReading({ resetCredits: 5 });
  const back = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).readings.get("sol");
  assert.equal(back.status, "ok", "下一次成功照常返回并重新缓存");
  assert.equal(back.resetCredits, 5);
  assert.equal((await collectLaneQuota(input, { readerFor, cache, now: clock.now })).readings.get("sol"), back, "恢复后的读数又进缓存");
  assert.equal(readCalls(calls).length, 3);
});

// ════ 服务：解析器与进程级缓存 ════

test("collectLaneQuota：一次调用里各车道共用同一个环境解析器；不给就自建一个", async () => {
  const resolver = createEnvResolver(async () => undefined);
  const { calls, readerFor } = recordingReaders(() => okContext("home-a"));
  await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") }, resolver },
    { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) },
  );
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.equal(call.resolver, resolver, "作用域与读取都拿到同一个解析器（用户环境桥按名字只读一次）");

  // 不给解析器时自建：经 userEnvReader 缝确认它被装了进去（不读真实的 Windows 用户环境）。
  const asked = [];
  const bare = recordingReaders(() => okContext("home-bare-resolver"));
  await collectLaneQuota(
    { lanes: [lane("solo")], agents: { solo: agent("solo") } },
    {
      readerFor: bare.readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }),
      userEnvReader: async (name) => { asked.push(name); return undefined; },
    },
  );
  const built = bare.calls[0].resolver;
  assert.ok(built && typeof built.resolve === "function", "不给解析器时自建");
  await built.resolve("WAO_QUOTA_TEST_PROBE_NAME");
  assert.deepEqual(asked, ["WAO_QUOTA_TEST_PROBE_NAME"], "自建的解析器用的是注入的 userEnvReader");
});

test("collectLaneQuota：不传 cache 走快照 store（overrides.snapshotPath 注入临时路径）——两次调用共一份文件，第二次不再读", async (t) => {
  // 夹具目录建在仓库 scratch 槽（.wao/runs/，gitignore）下，用例结束即删；绝不碰真实快照文件。
  // 不传 cache：走的是缺省分支（snapshotPath 只在这个分支生效）——把缺省改回进程内
  // 缓存、或抽掉 snapshotPath 缝，这条都会红。
  const base = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lane-quota-store-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = makeClock();
  const { calls, readerFor } = recordingReaders(() => okContext("home-snapshot-store"));
  const input = { lanes: [lane("solo")], agents: { solo: agent("solo") } };
  const overrides = { readerFor, snapshotPath: join(dir, "snapshot.json"), now: clock.now };
  await collectLaneQuota(input, overrides);
  assert.equal(readCalls(calls).length, 1);
  await collectLaneQuota(input, overrides);
  assert.equal(readCalls(calls).length, 1, "第二次调用命中快照文件，不起读取器——缺省确实是快照 store");
});

test("Lead 侧新鲜线 30 分钟：快照格 10–30 分钟之间直接用，不重复真读；过 30 分钟才重读（快照文件缺省的 10 分钟线不变）", async (t) => {
  // snapshotPath 缝与缺省 store 同一个建法（leadStoreOptions）——缝的行为就是缺省的行为。
  const base = join(dirname(fileURLToPath(import.meta.url)), "..", "..", ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "lane-quota-lead-freshness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = makeClock();
  const { calls, readerFor } = recordingReaders(() => okContext("home-lead-freshness"));
  const input = { lanes: [lane("solo")], agents: { solo: agent("solo") } };
  const overrides = { readerFor, snapshotPath: join(dir, "snapshot.json"), now: clock.now };
  assert.equal(QUOTA_LEAD_FRESHNESS_MS, 30 * 60_000, "Lead 侧新鲜线是 30 分钟");
  assert.notEqual(QUOTA_LEAD_FRESHNESS_MS, QUOTA_SNAPSHOT_TTL_MS, "快照文件缺省的 10 分钟线保持不变");
  await collectLaneQuota(input, overrides);
  assert.equal(readCalls(calls).length, 1);
  clock.advance(QUOTA_SNAPSHOT_TTL_MS + 1); // 10 分钟过一点：旧 10 分钟线该重读，Lead 侧 30 分钟线直接用
  await collectLaneQuota(input, overrides);
  assert.equal(readCalls(calls).length, 1, "10 分钟后不重读（30 分钟新鲜线）");
  clock.advance((QUOTA_LEAD_FRESHNESS_MS - 1) - (QUOTA_SNAPSHOT_TTL_MS + 1)); // 距读数观察时刻恰差 1 毫秒不到 30 分钟
  await collectLaneQuota(input, overrides);
  assert.equal(readCalls(calls).length, 1, "差 1 毫秒不到 30 分钟仍不重读");
  clock.advance(1);
  await collectLaneQuota(input, overrides);
  assert.equal(readCalls(calls).length, 2, "满 30 分钟重读一次");
});

test("Lead 侧缺省 store 的构造参数可断言：leadStoreOptions() 带 30 分钟新鲜线，path/now 缝透传", () => {
  assert.equal(LEAD_QUOTA_STORE_OPTIONS.ttlMs, QUOTA_LEAD_FRESHNESS_MS, "缺省 store 确实用 leadStoreOptions() 构造（同一冻结对象）");
  assert.deepEqual(leadStoreOptions(), { ttlMs: QUOTA_LEAD_FRESHNESS_MS }, "缺省只带新鲜线（路径惰性解析）");
  const clock = () => 1;
  const opts = leadStoreOptions({ path: "D:/x/snapshot.json", now: clock });
  assert.equal(opts.ttlMs, QUOTA_LEAD_FRESHNESS_MS);
  assert.equal(opts.path, "D:/x/snapshot.json", "path 原样透传");
  assert.equal(opts.now, clock, "now 时钟原样透传（同一引用）");
  assert.equal(leadStoreOptions({ path: "D:/x" }).ttlMs, 30 * 60_000, "缺省 store 的新鲜线就是 30 分钟（不碰真实路径即可断言）");
});

test("collectLaneQuota：输入缺 lane/agents 字段时给空结果，不抛出", async () => {
  const { readings } = await collectLaneQuota({}, { readerFor: () => null, now: makeClock().now });
  assert.equal(readings.size, 0);
  const { readings: noAgents } = await collectLaneQuota({ lanes: [lane("sol")] }, { readerFor: () => { throw new Error("must not be asked"); }, now: makeClock().now });
  assert.deepEqual(noAgents.get("sol"), noQuotaSource(iso(T0)), "没有生效条目 = 未接线口径");
});

// ── 344 续修二：peekLaneQuotaFromSnapshot（预检的额度借读；只借快照、绝不真读）──
//
// 钉住的声称：
//   - 30 分钟新鲜线内借到快照里的新鲜格；过了线按 snapshot_miss（未知）处理；
//   - readerFor 注入缝与 collectLaneQuota 同款；读取器的 read **绝不被调用**；
//   - cacheKeys 对"算得出作用域"的车道照给（含没借到读数的）；
//   - contextOf 并发、整段有总预算（budgetMs 缝）；超预算的车道按未知、预检照常；
//   - 快照文件整轮恰读一次（peekAll 一次，不按车道数重读）；全程不写盘。

import { peekLaneQuotaFromSnapshot, snapshotMissReading, QUOTA_SNAPSHOT_PEEK_BUDGET_MS, QUOTA_SNAPSHOT_PEEK_BUDGET_MS as PEEK_BUDGET } from "../../src/application/laneQuota.js";

const peekTmp = () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-peek-"));
  return { dir, snapshotPath: join(dir, "snapshot.json") };
};

test("QUOTA_SNAPSHOT_PEEK_BUDGET_MS：借读总预算常量在唯一一处（3 秒）", () => {
  assert.equal(QUOTA_SNAPSHOT_PEEK_BUDGET_MS, 3000);
  assert.equal(PEEK_BUDGET, QUOTA_SNAPSHOT_PEEK_BUDGET_MS);
});

test("peekLaneQuotaFromSnapshot：30 分钟内借到新鲜格（readerFor 缝同款）；read 绝不被调；不写盘；cacheKeys 照给", async () => {
  const { dir, snapshotPath } = peekTmp();
  try {
    const clock = makeClock();
    // 先经 read 落一份新鲜格（对照组：read 路径照常），之后借读绝不再碰 read。
    const setupStore = createQuotaSnapshotStore({ path: snapshotPath, now: clock.now, ttlMs: QUOTA_LEAD_FRESHNESS_MS });
    const key = quotaCacheKey({ source: SOURCE, scopeKey: "home-a" });
    await setupStore.read(key, async () => okReading({ limits: [{ limitId: "codex", limitName: "Codex", windows: [{ windowMins: 300, usedPercent: 37, resetsAt: T0 / 1000 + 3600, nextRegen: null }] }] }));
    let readCalled = 0;
    const readerFor = (a) => ({
      source: SOURCE,
      contextOf: async () => okContext("home-a"),
      read: async () => { readCalled += 1; return okReading(); },
    });
    const { readings, cacheKeys } = await peekLaneQuotaFromSnapshot({
      lanes: [lane("sol"), lane("astra")],
      agents: { sol: agent("sol"), astra: agent("astra") },
      snapshotPath,
      now: clock.now,
      readerFor,
    });
    assert.equal(readCalled, 0, "借读绝不触发真读（reader.read 零调用）");
    assert.equal(readings.get("sol").status, "ok", "新鲜格借到");
    assert.equal(readings.get("sol").limits[0].windows[0].usedPercent, 37, "借到的是快照里那份读数");
    assert.deepEqual(readings.get("astra"), readings.get("sol"), "同键车道同一份读数");
    assert.deepEqual([...cacheKeys.values()], [key, key], "cacheKeys 照给（借到读数的车道）");
    const after = readFileSync(snapshotPath, "utf8");
    // 再借一轮：仍不写盘（peekAll 只读）。
    await peekLaneQuotaFromSnapshot({
      lanes: [lane("sol")], agents: { sol: agent("sol") }, snapshotPath, now: clock.now, readerFor,
    });
    assert.equal(readFileSync(snapshotPath, "utf8"), after, "借读全程不写快照");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("peekLaneQuotaFromSnapshot：过 30 分钟新鲜线 → snapshot_miss（未知），cacheKeys 保留；quotaState 判 unknown", async () => {
  const { dir, snapshotPath } = peekTmp();
  try {
    const clock = makeClock();
    const store = createQuotaSnapshotStore({ path: snapshotPath, now: clock.now, ttlMs: QUOTA_LEAD_FRESHNESS_MS });
    const key = quotaCacheKey({ source: SOURCE, scopeKey: "home-a" });
    await store.read(key, async () => okReading());
    const readerFor = (a) => ({ source: SOURCE, contextOf: async () => okContext("home-a"), read: async () => { throw new Error("借读不得真读"); } });
    clock.advance(QUOTA_LEAD_FRESHNESS_MS + 1);
    const { readings, cacheKeys } = await peekLaneQuotaFromSnapshot({
      lanes: [lane("sol")], agents: { sol: agent("sol") }, snapshotPath, now: clock.now, readerFor,
    });
    const reading = readings.get("sol");
    assert.equal(reading.status, "read_failed", "过期 → read_failed（未知，不是 no_source）");
    assert.equal(reading.reasonCode, "snapshot_miss", "原因如实写 snapshot_miss（不冒充 timeout）");
    assert.deepEqual([...cacheKeys.values()], [key], "cacheKeys 保留（紧张标记按它沿用）");
    // 预检语义：quotaState → unknown → firm=false。
    const state = computeQuotaState(reading, null, clock.now(), null);
    assert.equal(state.state, "unknown", "额度未知");
    assert.equal(state.reason, "快照里没有新鲜读数（未真读），状态未知", "理由不写'读取失败'（344 续修三）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("peekLaneQuotaFromSnapshot：contextOf 卡死 → 总预算内返回、超时车道按 snapshot_miss；快照整轮恰读一次", async () => {
  const { dir, snapshotPath } = peekTmp();
  try {
    const clock = makeClock();
    const readerFor = (a) => ({
      source: SOURCE,
      contextOf: () => new Promise(() => {}), // 永不落定：卡死的车道
      read: async () => { throw new Error("借读不得真读"); },
    });
    let peekAllCalls = 0;
    const createStore = (opts) => {
      const inner = createQuotaSnapshotStore(opts);
      return {
        read: inner.read,
        peek: inner.peek,
        peekAll: (keys) => { peekAllCalls += 1; return inner.peekAll(keys); },
        path: inner.path,
      };
    };
    const started = Date.now();
    const { readings } = await peekLaneQuotaFromSnapshot({
      lanes: [lane("sol"), lane("astra")],
      agents: { sol: agent("sol"), astra: agent("astra") },
      snapshotPath, now: clock.now, readerFor, budgetMs: 80, createStore,
    });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5_000, `总预算内返回（实际 ${elapsed}ms；预算失灵会等到 contextOf 落定或定时器泄漏）`);
    assert.ok(elapsed >= 60, "确实等了预算（不是秒回假绿）");
    for (const id of ["sol", "astra"]) {
      assert.equal(readings.get(id).reasonCode, "snapshot_miss", `${id} 超预算 → snapshot_miss（未知，预检照常）`);
    }
    assert.equal(peekAllCalls, 1, "两条车道整轮只 peekAll 一次（快照文件恰读一次）");
    assert.equal(QUOTA_SNAPSHOT_PEEK_BUDGET_MS, 3000, "缺省预算 3 秒（本测用 budgetMs 缝收短）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("snapshotMissReading：形状同 read_failed，原因如实 snapshot_miss，过 isQuotaReading 闭集校验", () => {
  const miss = snapshotMissReading(iso(T0), SOURCE);
  assert.deepEqual(miss, {
    status: "read_failed", reasonCode: "snapshot_miss",
    limits: [], resetCredits: null, ordinaryUsageAllowed: null, balances: [],
    observedAt: iso(T0), source: SOURCE,
  });
  // 闭集成员化后走正常构造：借读结果能通过共享形状校验（不再是闭集外的特批形状）。
  assert.ok(isQuotaReading(miss), "借读结果过 isQuotaReading");
});

test("peekLaneQuotaFromSnapshot：与 collect 同口径的分类——contextOf null → no_source、{ok:false} → 原因码如实、抛错 → unexpected_shape（344 续修三）", async () => {
  const { dir, snapshotPath } = peekTmp();
  try {
    const readerFor = (a) => {
      if (a.id === "sol") return { source: SOURCE, contextOf: async () => null, read: async () => { throw new Error("不得真读"); } };
      if (a.id === "astra") return { source: SOURCE, contextOf: async () => ({ ok: false, reasonCode: "credential_missing" }), read: async () => { throw new Error("不得真读"); } };
      if (a.id === "bob") return { source: SOURCE, contextOf: async () => ({ ok: false, reasonCode: "mystery_code" }), read: async () => { throw new Error("不得真读"); } };
      return { source: SOURCE, contextOf: async () => { throw new Error("contextOf 爆了"); }, read: async () => { throw new Error("不得真读"); } };
    };
    const { readings, cacheKeys } = await peekLaneQuotaFromSnapshot({
      lanes: [lane("sol"), lane("astra"), lane("bob"), lane("err")],
      agents: { sol: agent("sol"), astra: agent("astra"), bob: agent("bob"), err: agent("err") },
      snapshotPath, now: makeClock().now, readerFor,
    });
    // null = 后端约定的"没有数据源"：no_source（→ untracked，结论照算），不是未知。
    assert.deepEqual(readings.get("sol"), noQuotaSource(iso(T0)), "contextOf null → no_source");
    // {ok:false, reasonCode}：原因码如实透传；闭集外的码兜 unexpected_shape。
    assert.equal(readings.get("astra").status, "read_failed");
    assert.equal(readings.get("astra").reasonCode, "credential_missing", "闭集内的原因码如实透传");
    assert.equal(readings.get("bob").status, "read_failed");
    assert.equal(readings.get("bob").reasonCode, "unexpected_shape", "闭集外的码兜 unexpected_shape");
    // 抛错：collect 同口径 → unexpected_shape。
    assert.equal(readings.get("err").status, "read_failed");
    assert.equal(readings.get("err").reasonCode, "unexpected_shape", "contextOf 抛错 → unexpected_shape（collect 同款）");
    // 四类都算不出作用域 → 无缓存键。
    assert.equal(cacheKeys.size, 0, "没有可借的格就没有缓存键");
    // 结论语义：no_source → untracked（不挡 firm）；read_failed → unknown（firm=false）。
    assert.equal(computeQuotaState(readings.get("sol"), null, T0, null).state, "untracked");
    assert.equal(computeQuotaState(readings.get("astra"), null, T0, null).state, "unknown");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("peekLaneQuotaFromSnapshot：peekAll 收到空键清单不读文件（readFileFn 计数）", async () => {
  const { dir, snapshotPath } = peekTmp();
  try {
    const readerFor = (a) => ({ source: SOURCE, contextOf: async () => null, read: async () => { throw new Error("不得真读"); } });
    let peekAllKeys = null;
    let fileReads = 0;
    const createStore = (opts) => {
      const inner = createQuotaSnapshotStore({
        ...opts,
        readFileFn: (file) => { fileReads += 1; return readFileSync(file, "utf8"); },
      });
      return {
        read: inner.read, peek: inner.peek,
        peekAll: (keys) => { peekAllKeys = [...keys]; return inner.peekAll(keys); },
        path: inner.path,
      };
    };
    await peekLaneQuotaFromSnapshot({
      lanes: [lane("sol")], agents: { sol: agent("sol") },
      snapshotPath, now: makeClock().now, readerFor, createStore,
    });
    assert.deepEqual(peekAllKeys, [], "键清单为空");
    assert.equal(fileReads, 0, "空键清单 → 快照文件零读取（peekAll 早退）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
