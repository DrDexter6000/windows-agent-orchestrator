// test/application/laneQuota.test.js
//
// 第 220 批（TD-408 第一刀）：车道额度的进程内缓存与读取服务
// （src/application/laneQuota.js）。全部用注入的假读取器，不起任何子进程、不联网。
//
// 钉住的声称：
//   - 同键并发只读一次（在途合并）；两条同作用域的车道拿到同一份读数；
//   - 键 = 来源 + 登录作用域（生效 CODEX_HOME 的规范化路径），不是车道名、也不是
//     额度池名：不同 CODEX_HOME 分开读，换作用域就重读；
//   - ok 读数缓存 5 分钟，但到最早的 resetsAt 提前失效；重置时刻已过的读数不缓存；
//   - 失败不缓存；并发失败的读也只试一次；
//   - 没有读取器、未接线、条目无效的车道 → no_source，且不去问读取器；
//   - 读取器抛错 / 给不出作用域 / 给出闭集外的读数 → read_failed，不上抛，不连累
//     别的车道，闭集外的内容不外泄；
//   - 一次调用里各车道共用同一个环境解析器（用户环境桥按名字只读一次）。
import { test } from "node:test";
import assert from "node:assert/strict";

import { collectLaneQuota, createQuotaCache, quotaCacheKey, QUOTA_CACHE_TTL_MS } from "../../src/application/laneQuota.js";
import { noQuotaSource, quotaReadingFailed } from "../../src/backends/quotaRead.js";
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
  observedAt: iso(T0), source: SOURCE, ...over,
});
const windowAt = (resetsAtSec) => ({
  limitId: "codex", limitName: "Codex",
  windows: [{ kind: "primary", windowMins: 300, usedPercent: 37, resetsAt: resetsAtSec }],
});
const lane = (id, wiring = "wired") => ({ id, wiring });
const agent = (id, over = {}) => ({ id, backend: "fake", cwd: "D:/wao-lane-quota", ...over });

/** 假读取器：scopeOfLane(agent) 给作用域（null = 该车道没有读取器），produce 给读数。 */
function recordingReaders(scopeOfLane, produce = () => okReading()) {
  const calls = [];
  const readerFor = (a) => {
    const scope = scopeOfLane(a);
    if (scope === null) return null;
    return {
      source: SOURCE,
      scopeOf: async (subject, opts) => { calls.push({ phase: "scope", id: subject.id, resolver: opts.resolver }); return scope; },
      read: async (subject, opts) => { calls.push({ phase: "read", id: subject.id, resolver: opts.resolver }); return produce(subject, opts); },
    };
  };
  return { calls, readerFor };
}
const readCalls = (calls) => calls.filter((c) => c.phase === "read");
const scopesOf = (calls) => calls.filter((c) => c.phase === "scope").map((c) => c.id);

/** 真实的作用域推导（生效 CODEX_HOME → 规范化路径），不起进程。 */
const realScopeOf = (a) => quotaScopeKey(buildChildEnv(["CODEX_HOME"], a.env ?? {}, {}, {}));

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
  const { calls, readerFor } = recordingReaders(() => "home-a", (a) => okReading({ resetCredits: 2 }));
  const readings = await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } },
    { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) },
  );
  assert.equal(readCalls(calls).length, 1, "sol、astra 同作用域——读取器只被调一次");
  assert.deepEqual(scopesOf(calls), ["sol", "astra"], "两条车道各自问了一次作用域");
  assert.deepEqual([...readings.keys()], ["sol", "astra"], "每条车道都有读数，顺序=车道序");
  assert.equal(readings.get("sol"), readings.get("astra"), "两条车道是同一个读数对象");
  assert.equal(readings.get("sol").status, "ok");
  assert.equal(readings.get("sol").resetCredits, 2);
});

test("collectLaneQuota：键跟作用域走，不跟车道名——换了作用域就重读，换回来还是缓存", async () => {
  const scopes = { sol: "home-a", astra: "home-a" };
  const { calls, readerFor } = recordingReaders((a) => scopes[a.id]);
  const cache = createQuotaCache({ now: makeClock().now });
  const input = { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } };

  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1);
  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1, "第二次调用命中缓存，不再读");

  scopes.astra = "home-b";
  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 2, "astra 换了作用域——只为它重读");
  assert.equal(readCalls(calls).at(-1).id, "astra");
  scopes.astra = "home-a";
  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 2, "换回原作用域：那份还在缓存里");
});

test("collectLaneQuota：不同 CODEX_HOME 分开读——作用域取自生效的 CODEX_HOME（车道 env）", async () => {
  const { calls, readerFor } = recordingReaders(realScopeOf);
  const input = {
    lanes: [lane("sol"), lane("astra"), lane("spare")],
    agents: {
      sol: agent("sol", { env: { CODEX_HOME: "C:\\Homes\\A" } }),
      astra: agent("astra", { env: { CODEX_HOME: "c:\\homes\\a\\" } }), // 同一目录的另一种写法
      spare: agent("spare", { env: { CODEX_HOME: "C:\\Homes\\B" } }),
    },
  };
  const readings = await collectLaneQuota(input, {
    readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }),
  });
  assert.equal(readCalls(calls).length, 2, "两个登录作用域各读一次");
  assert.deepEqual([...new Set(readCalls(calls).map((c) => c.id))].sort(), ["sol", "spare"].sort(), "astra 与 sol 同作用域，被合并");
  assert.equal(readings.get("sol"), readings.get("astra"), "同一目录的不同写法命中同一份读数");
  assert.notEqual(readings.get("sol"), readings.get("spare"), "不同 CODEX_HOME 是两份读数");
});

// ════ 服务：失效 ════

test("collectLaneQuota：ok 读数缓存 5 分钟，但到最早的 resetsAt 提前失效", async () => {
  assert.equal(QUOTA_CACHE_TTL_MS, 5 * 60_000);
  const clock = makeClock();
  const resetsAtSec = (T0 + 60_000) / 1000; // 一分钟后重置，早于 5 分钟
  const { calls, readerFor } = recordingReaders(() => "home-a", () => okReading({ limits: [windowAt(resetsAtSec)] }));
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

test("collectLaneQuota：没有 resetsAt（或很晚）的读数活满 5 分钟；重置时刻已过的读数根本不缓存", async () => {
  const clock = makeClock();
  let current = okReading();
  const { calls, readerFor } = recordingReaders(() => "home-a", () => current);
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  current = okReading({ limits: [windowAt(null)] }); // 窗口没有重置时刻
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  clock.advance(5 * 60_000 - 1_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 1, "差一秒到 5 分钟：仍复用");
  clock.advance(2_000);
  await collectLaneQuota(input, { readerFor, cache, now: clock.now });
  assert.equal(readCalls(calls).length, 2, "满 5 分钟失效");

  const fresh = createQuotaCache({ now: clock.now });
  current = okReading({ limits: [windowAt((clock.now() - 1_000) / 1000)] }); // resetsAt 已过
  await collectLaneQuota(input, { readerFor, cache: fresh, now: clock.now });
  await collectLaneQuota(input, { readerFor, cache: fresh, now: clock.now });
  assert.equal(readCalls(calls).length, 4, "重置时刻已过的读数不缓存：连续两次各读一次");
});

test("collectLaneQuota：多个窗口取最早的重置时刻；两个上限（5 分钟 / resetsAt）取先到的", async () => {
  const clock = makeClock();
  const limits = [
    windowAt((T0 + 40 * 60_000) / 1000), // 晚于 5 分钟
    { limitId: "review", limitName: "Code Review", windows: [{ kind: "secondary", windowMins: 10080, usedPercent: 81, resetsAt: (T0 + 90_000) / 1000 }] },
  ];
  const { calls, readerFor } = recordingReaders(() => "home-a", () => okReading({ limits }));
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

// ════ 服务：失败 ════

test("collectLaneQuota：失败不缓存；并发失败的读也只试一次", async () => {
  const { calls, readerFor } = recordingReaders(() => "home-a", () => quotaReadingFailed("timeout", iso(T0), SOURCE));
  const cache = createQuotaCache({ now: makeClock().now });
  const input = { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") } };

  const readings = await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1, "同一次调用里并发失败只试一次");
  assert.deepEqual(readings.get("sol"), quotaReadingFailed("timeout", iso(T0), SOURCE));
  assert.equal(readings.get("astra"), readings.get("sol"));

  await collectLaneQuota(input, { readerFor, cache, now: makeClock().now });
  assert.equal(readCalls(calls).length, 2, "下一次调用重新读（失败没有进缓存）");
});

test("collectLaneQuota：没有读取器、未接线、条目无效的车道 → no_source，不去问读取器", async () => {
  const { calls, readerFor } = recordingReaders((a) => (a.id === "sol" ? "home-a" : null));
  const readings = await collectLaneQuota({
    lanes: [lane("sol"), lane("other"), lane("off", "unwired"), lane("broken", "invalid")],
    agents: { sol: agent("sol"), other: agent("other"), broken: agent("broken") },
  }, { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) });
  assert.equal(readings.size, 4);
  assert.equal(readings.get("sol").status, "ok");
  assert.deepEqual(readings.get("other"), noQuotaSource(iso(T0)), "后端没有额度读取能力");
  assert.deepEqual(readings.get("off"), noQuotaSource(iso(T0)), "未接线");
  assert.deepEqual(readings.get("broken"), noQuotaSource(iso(T0)), "条目无效");
  assert.deepEqual(scopesOf(calls), ["sol"], "没有读取器的车道到不了问作用域那一步；未接线/无效的车道根本不问读取器");
  assert.equal(readCalls(calls).length, 1);
});

test("collectLaneQuota：读取器抛错 / 给不出作用域 → read_failed，不上抛，不连累别的车道", async () => {
  const cache = createQuotaCache({ now: makeClock().now });
  const expected = quotaReadingFailed("unexpected_shape", iso(T0), SOURCE);

  const throwing = recordingReaders((a) => (a.id === "sol" ? "home-a" : "home-b"), (a) => {
    if (a.id === "sol") throw new Error("RAW_READER_ERROR_TEXT");
    return okReading();
  });
  const readings = await collectLaneQuota(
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

  const noScope = recordingReaders(() => "ignored", () => okReading());
  noScope.readerFor = (a) => ({ source: SOURCE, scopeOf: async () => null, read: async () => { noScope.calls.push({ phase: "read", id: a.id }); return okReading(); } });
  const scopeless = await collectLaneQuota(
    { lanes: [lane("sol")], agents: { sol: agent("sol") } },
    { readerFor: noScope.readerFor, now: makeClock().now },
  );
  assert.deepEqual(scopeless.get("sol"), quotaReadingFailed("spawn_failed", iso(T0), SOURCE), "给不出作用域 = 环境构建不了");
  assert.equal(readCalls(noScope.calls).length, 0, "不给作用域就不去读");
});

test("collectLaneQuota：读取器给出闭集外的读数 → read_failed（unexpected_shape），不缓存、不外泄", async () => {
  const clock = makeClock();
  const expected = quotaReadingFailed("unexpected_shape", iso(T0), SOURCE);
  const malformed = [
    { status: "weird-status", reasonCode: "RAW_REASON_TEXT" },
    { ...quotaReadingFailed("timeout", iso(T0), SOURCE), reasonCode: "RAW_NOT_A_CLOSED_CODE" },
    { ...okReading(), limits: "not-an-array" },
    { ...okReading(), limits: [{ limitId: "codex", limitName: "Codex", windows: [{ kind: "tertiary", windowMins: 1, usedPercent: 1, resetsAt: 1 }] }] },
    { ...okReading(), limits: [{ limitId: "codex", limitName: "Codex", windows: [{ kind: "primary", usedPercent: 1 }] }] }, // 缺键
    { ...okReading(), resetCredits: -1 },
    { ...okReading(), resetCredits: "two" },
    { ...okReading(), ordinaryUsageAllowed: "yes" },
    { ...okReading(), accountId: "acct-SHOULD_NOT_PASS" }, // 读数层多带一个键
    { ...okReading(), limits: [{ ...windowAt(1), accountId: "acct-SHOULD_NOT_PASS" }] }, // 额度项层多带一个键
    { ...okReading(), limits: [{ limitId: "codex", limitName: "Codex", windows: [{ kind: "primary", windowMins: 1, usedPercent: 1, resetsAt: 1, accountId: "acct-SHOULD_NOT_PASS" }] }] }, // 窗口层多带一个键
    { ...okReading(), source: null },
    { ...noQuotaSource(iso(T0)), limits: [windowAt(1)] },
    null, undefined, "ok", 42,
  ];
  for (const [i, reading] of malformed.entries()) {
    const cache = createQuotaCache({ now: clock.now });
    const { calls, readerFor } = recordingReaders(() => `home-malformed-${i}`, () => reading);
    const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };
    const got = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).get("sol");
    assert.deepEqual(got, expected, `用例 ${i}：${JSON.stringify(reading)}`);
    await collectLaneQuota(input, { readerFor, cache, now: clock.now });
    assert.equal(readCalls(calls).length, 2, `用例 ${i}：闭集外的读数不缓存`);
  }
});

test("collectLaneQuota：缓存过期后重读失败——给上层的是失败读数，不是那份旧数据；恢复后照常", async () => {
  const clock = makeClock();
  let current = okReading({ limits: [windowAt((T0 + 60_000) / 1000)] });
  const { calls, readerFor } = recordingReaders(() => "home-stale", () => current);
  const cache = createQuotaCache({ now: clock.now });
  const input = { lanes: [lane("sol")], agents: { sol: agent("sol") } };

  const fresh = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).get("sol");
  assert.equal(fresh.status, "ok");
  clock.advance(61_000); // 缓存到 resetsAt 失效
  current = quotaReadingFailed("timeout", iso(clock.now()), SOURCE);
  const stale = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).get("sol");
  assert.deepEqual(stale, quotaReadingFailed("timeout", iso(clock.now()), SOURCE), "过期后读到失败就是失败，不拿旧数据顶");
  assert.notEqual(stale, fresh);
  assert.equal(readCalls(calls).length, 2);

  current = okReading({ resetCredits: 5 });
  const back = (await collectLaneQuota(input, { readerFor, cache, now: clock.now })).get("sol");
  assert.equal(back.status, "ok", "下一次成功照常返回并重新缓存");
  assert.equal(back.resetCredits, 5);
  assert.equal((await collectLaneQuota(input, { readerFor, cache, now: clock.now })).get("sol"), back, "恢复后的读数又进缓存");
  assert.equal(readCalls(calls).length, 3);
});

// ════ 服务：解析器与进程级缓存 ════

test("collectLaneQuota：一次调用里各车道共用同一个环境解析器；不给就自建一个", async () => {
  const resolver = createEnvResolver(async () => undefined);
  const { calls, readerFor } = recordingReaders(() => "home-a");
  await collectLaneQuota(
    { lanes: [lane("sol"), lane("astra")], agents: { sol: agent("sol"), astra: agent("astra") }, resolver },
    { readerFor, now: makeClock().now, cache: createQuotaCache({ now: makeClock().now }) },
  );
  assert.ok(calls.length >= 3);
  for (const call of calls) assert.equal(call.resolver, resolver, "作用域与读取都拿到同一个解析器（用户环境桥按名字只读一次）");

  // 不给解析器时自建：经 userEnvReader 缝确认它被装了进去（不读真实的 Windows 用户环境）。
  const asked = [];
  const bare = recordingReaders(() => "home-bare-resolver");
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

test("collectLaneQuota：不给缓存时用进程级缓存——两次调用只读一次", async () => {
  // 进程级缓存是模块里的单例：这里用别处没用过的作用域名，避免与同文件其它用例串味。
  const { calls, readerFor } = recordingReaders(() => "home-process-singleton");
  const input = { lanes: [lane("solo")], agents: { solo: agent("solo") } };
  await collectLaneQuota(input, { readerFor, now: makeClock().now });
  await collectLaneQuota(input, { readerFor, now: makeClock().now });
  assert.equal(readCalls(calls).length, 1, "第二次调用命中进程级缓存");
});

test("collectLaneQuota：输入缺 lane/agents 字段时给空结果，不抛出", async () => {
  const readings = await collectLaneQuota({}, { readerFor: () => null, now: makeClock().now });
  assert.equal(readings.size, 0);
  const noAgents = await collectLaneQuota({ lanes: [lane("sol")] }, { readerFor: () => { throw new Error("must not be asked"); }, now: makeClock().now });
  assert.deepEqual(noAgents.get("sol"), noQuotaSource(iso(T0)), "没有生效条目 = 未接线口径");
});
