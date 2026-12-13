// test/application/quotaBoard.test.js
//
// 看板额度服务（src/application/quotaBoard.js）：注册表句柄、品牌能力、额度读取
// 全部注入——不起任何子进程、不联网、不读真实注册表与任何环境变量。唯一的"真"
// 是形状：读数用 quotaRead.js 的真实构造器拼（保证闭集），品牌映射用例构造真后端
// 实例（构造零副作用：不 spawn、不发请求）。
//
// 钉住的声称：
//   - 选道：注册表生效条目 − 个人设定暂停（dispatchHolds）− 条目坏；注册表读不出
//     = 没有车道；一轮里的任何意外都不上抛。
//   - 合并：collectLaneQuota 的 cacheKeys 相同 = 一格；没有缓存键的车道各自一格；
//     no_source（含读数缺失的兜底）不进 subscriptions，但 laneBrands 仍在。
//   - 投影：主额度项 = limitName 为 null 的那一项（都有名字取第一项）；窗口按长度
//     升序、长度未知殿后；leftPercent = 100 − usedPercent，一位小数、夹 0..100；
//     resetsAt 转 ISO（表示不了 → null）；regen = 有 nextRegen；balances 两键白名单。
//   - 品牌：订阅取格内首车道的品牌；闭集外 = null；laneBrands 只收闭集内；
//     各后端的 brandOf（HTTP 来源的 SOURCES 表 + CLI 自报）经 quotaBrandFor 给得出
//     ——包括读失败 / 没有数据源的车道。
//   - 顺序：订阅按品牌闭集（未知殿后），同品牌按首条车道 id；格内车道按车道表顺序。
//   - 刷新门：第一次请求起一轮（refreshing:true）；10 分钟 / refresh=1 的 30 秒由
//     注入时钟驱动；同时只有一轮在途（在途的请求合并、不重叠）；close 后不再起
//     读取；ttl 0 的看板缓存不挡手动刷新（每轮真的重读），同作用域的车道一轮只读
//     一次（在途合并）。

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createQuotaBoard,
  projectQuotaBoard,
  QUOTA_BRANDS,
  EMPTY_QUOTA_BOARD,
  QUOTA_BOARD_MIN_INTERVAL_MS,
  QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS,
} from "../../src/application/quotaBoard.js";
import { collectLaneQuota } from "../../src/application/laneQuota.js";
import { quotaBrandFor } from "../../src/backends/factory.js";
import { noQuotaSource, quotaReadingFailed, quotaReadingOk, quotaWindow } from "../../src/backends/quotaRead.js";

const T0 = Date.parse("2026-12-13T13:00:00.000Z");
const RESET_MS = Date.parse("2026-12-13T15:30:00.000Z");
const REGEN_SEC = Math.floor(Date.parse("2026-12-13T14:00:00.000Z") / 1000);
const iso = (ms) => new Date(ms).toISOString();

function makeClock(startMs = T0) {
  let now = startMs;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

// ===== 读数夹具（真实构造器 → 闭集形状） =====

const w = (windowMins, usedPercent, resetMs = null, nextRegen = null) =>
  quotaWindow(windowMins, usedPercent, resetMs, nextRegen);
const okReading = ({ windows = [], balances = [] } = {}) => quotaReadingOk(
  { limits: windows.length > 0 ? [{ limitId: null, limitName: null, windows }] : [], balances },
  iso(T0), "fake-source",
);
const failed = (reasonCode = "http_error") => quotaReadingFailed(reasonCode, iso(T0), "fake-source");
const noSource = () => noQuotaSource(iso(T0));

// ===== 注册表句柄与读取缝 =====

/** 能过 normalizeAgent 的最小生效条目（codex：只要 backend + cwd）。 */
const entry = (backend = "codex") => ({ backend, cwd: "D:/wao-quota-board" });
const handleOf = (entries, holds = {}) => ({
  effectiveEntries: () => entries,
  dispatchHolds: () => holds,
});

/** 假读取：按车道 id 给读数与缓存键；记录每次收到的车道表与条目（选道断言用）。 */
function collectOf(byLane = {}) {
  const calls = [];
  const collect = async (input) => {
    calls.push({ lanes: input.lanes, agents: input.agents, overrides: input.overrides ?? null });
    const readings = new Map();
    const cacheKeys = new Map();
    for (const { id } of input.lanes) {
      const spec = byLane[id] ?? {};
      readings.set(id, spec.reading ?? noSource());
      if (typeof spec.cacheKey === "string") cacheKeys.set(id, spec.cacheKey);
    }
    return { readings, cacheKeys };
  };
  return { collect, calls };
}

const brandOf = (byLane = {}) => (agent) => byLane[agent.id] ?? null;

/** 建服务：注册表句柄 / 品牌 / 读取全部注入，时钟可拨。 */
function makeBoard({
  entries = [], holds = {}, byLane = {}, brands = {}, registryThrows = false,
  clock = makeClock(),
} = {}) {
  const fake = collectOf(byLane);
  const board = createQuotaBoard({
    registryPath: "D:/wao-quota-board/agents.json",
    readRegistryFn: async () => {
      if (registryThrows) throw new Error("registry fixture failure");
      return handleOf(entries, holds);
    },
    brandFor: brandOf(brands),
    collect: fake.collect,
    now: clock.now,
  });
  return { board, calls: fake.calls };
}

// ===== 投影（纯函数） =====

test("投影：缓存键相同合并成一格、没有缓存键各自一格、no_source 与读数缺失不进订阅", () => {
  const lanes = [
    { id: "sonnet" }, { id: "opus" },            // 同一缓存键 → 一格
    { id: "solo1" }, { id: "solo2" },            // read_failed 且没有缓存键 → 各自一格
    { id: "nosource" },                          // no_source → 不进订阅
    { id: "ghost" },                             // 读数缺失（防御兜底）→ 不进订阅
  ];
  const readings = new Map([
    ["sonnet", okReading({ windows: [w(300, 26)] })],
    ["opus", okReading({ windows: [w(300, 26)] })],
    ["solo1", failed("credential_missing")],
    ["solo2", failed("http_error")],
    ["nosource", noSource()],
  ]);
  const cacheKeys = new Map([["sonnet", "K1"], ["opus", "K1"]]);
  const brands = new Map([["sonnet", "claude"], ["opus", "claude"], ["solo1", "claude"], ["solo2", "claude"], ["nosource", "claude"], ["ghost", "claude"]]);
  const board = projectQuotaBoard({ lanes, readings, cacheKeys, brands, readAt: iso(T0) });
  assert.deepEqual(board.subscriptions.map((s) => ({ brand: s.brand, lanes: s.lanes, status: s.status })), [
    // 同品牌按首条车道 id：solo1 < solo2 < sonnet（"sol" < "son"）。
    { brand: "claude", lanes: ["solo1"], status: "read_failed" },
    { brand: "claude", lanes: ["solo2"], status: "read_failed" },
    { brand: "claude", lanes: ["sonnet", "opus"], status: "ok" },
  ]);
  // no_source 与读数缺失的车道不进订阅，但品牌仍在（它只是没有读数，不是没有身份）。
  assert.deepEqual(board.laneBrands, {
    sonnet: "claude", opus: "claude", solo1: "claude", solo2: "claude", nosource: "claude", ghost: "claude",
  });
});

test("投影：订阅按品牌闭集排序（未知殿后），同品牌按首条车道 id，格内按车道表顺序", () => {
  const lanes = [
    { id: "kimi" },                                // kimi
    { id: "opus" }, { id: "sonnet" },              // claude，同键，首车道 opus
    { id: "fable" },                               // claude，另一份，首车道 fable
    { id: "glm-lane" },                            // glm
    { id: "weird" },                               // 品牌认不出 → null，殿后
  ];
  const readings = new Map([
    ["kimi", failed("http_error")],
    ["opus", okReading({ windows: [w(300, 26)] })],
    ["sonnet", okReading({ windows: [w(300, 26)] })],
    ["fable", okReading({ windows: [w(300, 26)] })],
    ["glm-lane", okReading({ windows: [w(300, 26)] })],
    ["weird", okReading({ windows: [w(300, 26)] })],
  ]);
  const cacheKeys = new Map([["kimi", "K-kimi"], ["opus", "K1"], ["sonnet", "K1"], ["fable", "K2"], ["glm-lane", "K-glm"], ["weird", "K-w"]]);
  const brands = new Map([["kimi", "kimi"], ["opus", "claude"], ["sonnet", "claude"], ["fable", "claude"], ["glm-lane", "glm"], ["weird", "acme"]]);
  const board = projectQuotaBoard({ lanes, readings, cacheKeys, brands, readAt: iso(T0) });
  assert.deepEqual(board.subscriptions.map((s) => [s.brand, s.lanes]), [
    ["claude", ["fable"]],           // 同品牌：首车道 id fable < opus
    ["claude", ["opus", "sonnet"]],  // 格内按车道表顺序（声明序，非字母序）
    ["glm", ["glm-lane"]],
    ["kimi", ["kimi"]],
    [null, ["weird"]],
  ]);
});

test("投影：窗口只取主额度项、按长度升序（未知殿后）、leftPercent 一位小数夹 0..100、resetsAt 转 ISO、regen 如实", () => {
  const reading = okReading();
  const limits = [
    { limitId: "s", limitName: "Secondary", windows: [w(300, 99)] },   // 有名字的项不取
    { limitId: null, limitName: null, windows: [
      w(10080, 0, RESET_MS),
      w(300, 26.4, RESET_MS),
      w(null, 50),
      w(60, 73.96, null, { percent: 10, at: REGEN_SEC }),              // regen 窗口
    ] },
  ];
  const board = projectQuotaBoard({
    lanes: [{ id: "a" }],
    readings: new Map([["a", { ...reading, limits }]]),
    cacheKeys: new Map([["a", "K1"]]),
    brands: new Map([["a", "claude"]]),
    readAt: iso(T0),
  });
  assert.deepEqual(board.subscriptions[0].windows, [
    { windowMins: 60, leftPercent: 26, resetsAt: null, regen: true },
    { windowMins: 300, leftPercent: 73.6, resetsAt: iso(RESET_MS), regen: false },
    { windowMins: 10080, leftPercent: 100, resetsAt: iso(RESET_MS), regen: false },
    { windowMins: null, leftPercent: 50, resetsAt: null, regen: false },
  ]);
});

test("投影：都有名字取第一项；leftPercent 的夹取表驱动；Date 表示不了的时刻如实 null", () => {
  const named = (name, used) => ({ limitId: null, limitName: name, windows: [w(300, used, RESET_MS)] });
  const leftOf = (limits) => projectQuotaBoard({
    lanes: [{ id: "a" }],
    readings: new Map([["a", { ...okReading({ windows: [w(300, 1)] }), limits }]]),
    cacheKeys: new Map([["a", "K1"]]),
    brands: new Map([["a", "claude"]]),
    readAt: null,
  }).subscriptions[0].windows[0].leftPercent;
  assert.deepEqual(leftOf([named("A", 10), named("B", 90)]), 90, "都有名字 → 第一项");
  // leftPercent = 100 − used，一位小数、夹 0..100（读数侧的 usedPercent 已是一位小数）。
  assert.deepEqual([0, 26.4, 37.25, 99.96, 100, 100.4, -5].map((used) => leftOf([named("A", used)])),
    [100, 73.6, 62.7, 0, 0, 0, 100]);
  // resetsAt 超出 Date 表示范围 → null（一个坏时刻不毁整格订阅）。
  const beyond = projectQuotaBoard({
    lanes: [{ id: "a" }],
    readings: new Map([["a", okReading({ windows: [w(300, 0, 8.7e15)] })]]),
    cacheKeys: new Map([["a", "K1"]]),
    brands: new Map([["a", "claude"]]),
    readAt: null,
  });
  assert.deepEqual(beyond.subscriptions[0].windows[0].resetsAt, null);
});

test("投影：balances 两键白名单——敌意附加字段不透传；readAt 原样过", () => {
  const board = projectQuotaBoard({
    lanes: [{ id: "a" }],
    readings: new Map([["a", { status: "ok", reasonCode: null, limits: [], resetCredits: null, ordinaryUsageAllowed: null, balances: [{ currency: "CNY", total: 49.99, evil: "x" }], observedAt: iso(T0), source: "fake" }]]),
    cacheKeys: new Map(),
    brands: new Map([["a", "deepseek"]]),
    readAt: iso(T0),
  });
  assert.deepEqual(board.subscriptions[0].balances, [{ currency: "CNY", total: 49.99 }]);
  assert.equal(board.readAt, iso(T0));
  assert.deepEqual(projectQuotaBoard({ lanes: [], readings: new Map(), cacheKeys: new Map(), brands: new Map(), readAt: null }).readAt, null);
});

// ===== 品牌 =====

test("品牌：闭集外 = null；订阅取格内首车道的品牌", () => {
  const board = projectQuotaBoard({
    lanes: [{ id: "a" }, { id: "b" }],
    readings: new Map([["a", okReading({ windows: [w(300, 26)] })], ["b", okReading({ windows: [w(300, 26)] })]]),
    cacheKeys: new Map([["a", "K1"], ["b", "K1"]]),
    brands: new Map([["a", "acme"], ["b", "claude"]]),
    readAt: null,
  });
  assert.deepEqual(board.subscriptions[0].brand, null, "品牌取首车道，闭集外读作 null");
  assert.deepEqual(board.laneBrands, { b: "claude" }, "laneBrands 只收闭集内的品牌（b 是 claude，a 的 acme 不收）");
  const known = projectQuotaBoard({
    lanes: [{ id: "a" }, { id: "b" }],
    readings: new Map([["a", okReading({ windows: [w(300, 26)] })], ["b", okReading({ windows: [w(300, 26)] })]]),
    cacheKeys: new Map([["a", "K1"], ["b", "K1"]]),
    brands: new Map([["a", "glm"], ["b", "kimi"]]),
    readAt: null,
  });
  assert.deepEqual(known.subscriptions[0].brand, "glm", "同格车道品牌不一致时取首车道");
});

test("品牌闭集：成员与顺序是合同（页面 v2/brands.js 的键是它的投影）", () => {
  assert.deepEqual(QUOTA_BRANDS, ["claude", "codex", "deepseek", "synthetic", "glm", "kimi", "antigravity", "minimax"]);
});

test("品牌：各后端的 brandOf（真后端实例，构造零副作用——不 spawn、不发请求、不读 env）", () => {
  assert.equal(quotaBrandFor({ backend: "claude-code" }), "claude");
  assert.equal(quotaBrandFor({ backend: "codex" }), "codex");
  assert.equal(quotaBrandFor({ backend: "antigravity-cli" }), "antigravity");
  assert.equal(quotaBrandFor({ backend: "kimi-web" }), "kimi");
  assert.equal(quotaBrandFor({ backend: "minimax-code" }), "minimax");
  assert.equal(quotaBrandFor({ backend: "deepseek-acp", model: { id: "m", providerID: "deepseek-official" } }), "deepseek");
  assert.equal(quotaBrandFor({ backend: "deepseek-acp", model: { id: "m", providerID: "not-a-source" } }), null);
  assert.equal(quotaBrandFor({ backend: "zcode", model: { id: "bigmodel-api/glm-5" } }), "glm");
  assert.equal(quotaBrandFor({ backend: "zcode", model: { id: "other/model" } }), null, "非智谱模型没有品牌");
  assert.equal(quotaBrandFor({ backend: "no-such-backend" }), null, "未知后端品牌不猜");
});

// ===== 服务：选道与坏注册表 =====

test("服务：生效条目 − 个人设定暂停 − 条目坏；collect 收到的车道与条目同源", async () => {
  const { board, calls } = makeBoard({
    entries: [
      ["sonnet", entry()],
      ["paused", entry()],
      ["broken", {}],            // 缺 backend → normalizeAgent 抛 → 没有车道
      ["bad id!", entry()],      // id 非法 → 没有车道
    ],
    holds: { paused: "Owner 的暂停派发说明" },
    byLane: { sonnet: { reading: okReading({ windows: [w(300, 26)] }), cacheKey: "K1" } },
    brands: { sonnet: "claude" },
  });
  const first = await board.read();
  assert.deepEqual(first, { refreshing: true, readAt: null, subscriptions: [], laneBrands: {} }, "第一答：还没读过，后台起一轮");
  await board.idle();
  const second = await board.read();
  assert.equal(second.refreshing, false);
  assert.equal(second.readAt, iso(T0));
  assert.deepEqual(second.subscriptions, [{
    brand: "claude", lanes: ["sonnet"], status: "ok",
    windows: [{ windowMins: 300, leftPercent: 74, resetsAt: null, regen: false }],
    balances: [],
  }]);
  assert.deepEqual(second.laneBrands, { sonnet: "claude" });
  // 选道：只有未暂停、能过 normalize 的生效条目进读取；agents 与车道同一次合成。
  assert.deepEqual(calls[0].lanes, [{ id: "sonnet", wiring: "wired" }]);
  assert.deepEqual(Object.keys(calls[0].agents), ["sonnet"]);
});

test("服务：注册表读不出 = 没有车道（不抛、不读额度、错误原文不出应答）", async () => {
  const { board, calls } = makeBoard({ registryThrows: true, byLane: { sonnet: { reading: okReading({ windows: [w(300, 26)] }), cacheKey: "K1" } } });
  await board.read();
  await board.idle();
  const answer = await board.read();
  assert.deepEqual(answer.subscriptions, []);
  assert.deepEqual(answer.laneBrands, {});
  assert.notEqual(answer.readAt, null, "读过（只是没有车道），readAt 照实给");
  assert.deepEqual(calls, [], "没有车道就不起额度读取");
});

test("服务：句柄的 dispatchHolds 抛错 → 车道照读（暂停面只告知不拦截，不挡整份读取）", async () => {
  const handle = handleOf([["sonnet", entry()]]);
  handle.dispatchHolds = () => { throw new Error("holds fixture failure"); };
  const { collect, calls } = collectOf({ sonnet: { reading: okReading({ windows: [w(300, 26)] }), cacheKey: "K1" } });
  const board = createQuotaBoard({
    registryPath: "x", readRegistryFn: async () => handle, brandFor: () => "claude",
    collect, now: makeClock().now,
  });
  await board.read();
  await board.idle();
  assert.deepEqual(calls[0].lanes, [{ id: "sonnet", wiring: "wired" }]);
});

// ===== 服务：刷新门 =====

test("刷新门：普通请求满 10 分钟才起一轮（按上次读取开始算）", async () => {
  const clock = makeClock();
  const { board, calls } = makeBoard({ entries: [["sonnet", entry()]], byLane: { sonnet: { cacheKey: "K1" } }, clock });
  await board.read();
  await board.idle();
  assert.equal(calls.length, 1);
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS - 1);
  assert.equal((await board.read()).refreshing, false, "差 1 毫秒不到 10 分钟");
  clock.advance(1);
  assert.equal((await board.read()).refreshing, true, "满 10 分钟起一轮");
  await board.idle();
  assert.equal(calls.length, 2);
  clock.advance(1000);
  assert.equal((await board.read()).refreshing, false, "刚读完的请求不再读");
});

test("刷新门：refresh=1 满 30 秒就起（普通请求 30 秒仍不读）", async () => {
  const clock = makeClock();
  const { board, calls } = makeBoard({ entries: [["sonnet", entry()]], byLane: { sonnet: { cacheKey: "K1" } }, clock });
  await board.read();
  await board.idle();
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS - 1);
  assert.equal((await board.read({ refresh: true })).refreshing, false);
  clock.advance(1);
  assert.equal((await board.read({ refresh: true })).refreshing, true, "refresh=1 满 30 秒");
  await board.idle();
  assert.equal(calls.length, 2);
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS);
  assert.equal((await board.read()).refreshing, false, "不带 refresh 的请求不吃 30 秒档");
});

test("刷新门：同时只有一轮在途——在途的后续请求（含 refresh=1）合并，不重叠", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let collectCalls = 0;
  const collect = async () => {
    collectCalls += 1;
    await gate;
    return { readings: new Map([["sonnet", okReading({ windows: [w(300, 26)] })]]), cacheKeys: new Map([["sonnet", "K1"]]) };
  };
  const clock = makeClock();
  const board = createQuotaBoard({
    registryPath: "x", readRegistryFn: async () => handleOf([["sonnet", entry()]]),
    brandFor: () => "claude", collect, now: clock.now,
  });
  const first = await board.read();
  assert.equal(first.refreshing, true);
  const second = await board.read({ refresh: true });
  assert.equal(second.refreshing, true, "在途的一轮还没结束");
  assert.equal(collectCalls, 1, "不重叠：门再开也不起第二轮");
  release();
  await board.idle();
  const third = await board.read();
  assert.equal(third.refreshing, false, "刚读完的请求不再读");
  assert.deepEqual(third.subscriptions.map((s) => s.lanes), [["sonnet"]], "在途那轮的结果照常发布");
  assert.equal(collectCalls, 1);
});

test("关停：close 后不再起新读取（在途的那一轮不等、结果照常落地）", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let collectCalls = 0;
  const collect = async () => {
    collectCalls += 1;
    await gate;
    return { readings: new Map([["sonnet", okReading({ windows: [w(300, 26)] })]]), cacheKeys: new Map([["sonnet", "K1"]]) };
  };
  const board = createQuotaBoard({
    registryPath: "x", readRegistryFn: async () => handleOf([["sonnet", entry()]]),
    brandFor: () => "claude", collect, now: makeClock().now,
  });
  await board.read();
  board.close();
  release();
  await board.idle();
  assert.deepEqual((await board.read()).subscriptions.map((s) => s.lanes), [["sonnet"]], "在途一轮的结果照常发布");
  const clock = makeClock(T0 + QUOTA_BOARD_MIN_INTERVAL_MS * 10);
  // close 后时钟怎么走都不再读：重建一个 closed 状态的核对面。
  const closedBoard = createQuotaBoard({
    registryPath: "x", readRegistryFn: async () => handleOf([["sonnet", entry()]]),
    brandFor: () => "claude", collect, now: clock.now,
  });
  closedBoard.close();
  const answer = await closedBoard.read({ refresh: true });
  assert.equal(answer.refreshing, false);
  assert.deepEqual(answer.subscriptions, []);
  assert.deepEqual(answer.laneBrands, {});
  assert.equal(collectCalls, 1, "关停后读取面一次都没再起");
});

// ===== 看板自己的缓存（ttl 0）与真实 collectLaneQuota 的接线 =====

test("ttl 0 的看板缓存：手动刷新真的重读（5 分钟缓存挡不住 refresh=1）；同作用域的车道一轮只读一次", async () => {
  const clock = makeClock();
  let readCalls = 0;
  const readerFor = () => ({
    source: "fake-source",
    contextOf: async () => ({ ok: true, scopeKey: "scope:shared" }),
    read: async () => {
      readCalls += 1;
      return okReading({ windows: [w(300, 26)] });
    },
  });
  // 真实 collectLaneQuota：读取器注入、缓存用看板自己那份（ttlMs 0）。
  const collect = (input, overrides) => collectLaneQuota(input, { ...overrides, readerFor });
  const board = createQuotaBoard({
    registryPath: "x",
    readRegistryFn: async () => handleOf([["a1", entry()], ["a2", entry()]]),
    brandFor: () => "claude",
    collect,
    now: clock.now,
  });
  await board.read();
  await board.idle();
  assert.equal(readCalls, 1, "同一作用域的两条车道合并成一次读取");
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS + 1);
  await board.read({ refresh: true });
  await board.idle();
  assert.equal(readCalls, 2, "ttl 0：上一轮的读数不缓存，手动刷新真读了一次");
  const answer = await board.read();
  assert.deepEqual(answer.subscriptions, [{
    brand: "claude", lanes: ["a1", "a2"], status: "ok",
    windows: [{ windowMins: 300, leftPercent: 74, resetsAt: null, regen: false }],
    balances: [],
  }], "两条车道同键同读数 → 合并成一格订阅");
  assert.deepEqual(answer.laneBrands, { a1: "claude", a2: "claude" });
});

// ===== 空应答与冻结形状 =====

test("EMPTY_QUOTA_BOARD：形状冻结，还没读过的服务首次应答与它一致", async () => {
  assert.deepEqual(EMPTY_QUOTA_BOARD, { refreshing: false, readAt: null, subscriptions: [], laneBrands: {} });
  assert.ok(Object.isFrozen(EMPTY_QUOTA_BOARD));
  assert.ok(Object.isFrozen(EMPTY_QUOTA_BOARD.subscriptions));
  const { board } = makeBoard({ entries: [["sonnet", entry()]] });
  const first = await board.read();
  assert.equal(first.refreshing, true, "首轮在途：refreshing 如实");
  const { refreshing: _omit, ...rest } = first;
  assert.deepEqual(rest, { readAt: null, subscriptions: [], laneBrands: {} }, "还没读过 = 三者都空");
});
