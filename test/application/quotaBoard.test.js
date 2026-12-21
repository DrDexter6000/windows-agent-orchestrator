// test/application/quotaBoard.test.js
//
// 看板额度服务：注册表句柄、品牌、额度读取、时钟全部注入——不起子进程、不联网、不读环境变量。
// 读数用 quotaRead.js 的真实构造器拼；品牌一条构造真后端实例（构造没有副作用）。
// 走快照 store 的用例给它注入仓库 scratch 槽（.wao/runs/，gitignore）下的临时路径，
// 绝不读写真实快照文件。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createQuotaBoard,
  EMPTY_QUOTA_BOARD,
  projectSubscriptions,
  QUOTA_BOARD_MIN_INTERVAL_MS,
  QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS,
} from "../../src/application/quotaBoard.js";
import { collectLaneQuota, createQuotaCache } from "../../src/application/laneQuota.js";
import { AntigravityCliBackend, antigravityQuotaGroup } from "../../src/backends/antigravityCli.js";
import { quotaBrandFor } from "../../src/backends/factory.js";
import { noQuotaSource, quotaReadingFailed, quotaReadingOk, quotaWindow as w } from "../../src/backends/quotaRead.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const T0 = Date.parse("2026-12-13T13:00:00.000Z");
const RESET_MS = Date.parse("2026-12-13T15:30:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function makeClock(startMs = T0) {
  let now = startMs;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

const okReading = ({ limits, windows = [w(300, 26)], balances = [], observedAt = iso(T0) } = {}) => quotaReadingOk(
  { limits: limits ?? [{ limitId: null, limitName: null, windows }], balances }, observedAt, "fake-source",
);
const failed = quotaReadingFailed("http_error", iso(T0), "fake-source");

const entry = (backend = "codex") => ({ backend, cwd: "D:/wao-quota-board" });
const handleOf = (entries, holds = {}, rows = [], hidden = []) => ({
  effectiveEntries: () => entries, dispatchHolds: () => holds, dashboardHiddenLanes: () => new Set(hidden),
  lanesDoc: { lanes: rows },
});

/** byLane：车道 id → [读数, 缓存键]（读数也可以是 () => reading 的工厂——要按时钟
 *  盖 observedAt 的用例用）。calls 记每一轮读了哪些车道；gate 让一轮停在读取中。 */
function makeBoard({ entries = [["sonnet", entry()]], holds, rows, hidden, byLane = {}, brands = {}, readRegistryFn, clock = makeClock(), gate, snapshotPath } = {}) {
  const calls = [];
  const board = createQuotaBoard({
    registryPath: "D:/wao-quota-board/agents.json",
    readRegistryFn: readRegistryFn ?? (async () => handleOf(entries, holds, rows, hidden)),
    brandFor: (agent) => brands[agent.id] ?? null,
    collect: async ({ lanes, agents }) => {
      calls.push(lanes.map(({ id }) => id));
      assert.deepEqual(Object.keys(agents), lanes.map(({ id }) => id));
      await gate;
      const listed = lanes.filter(({ id }) => byLane[id]);
      return {
        readings: new Map(listed.map(({ id }) => [id, typeof byLane[id][0] === "function" ? byLane[id][0]() : byLane[id][0]])),
        cacheKeys: new Map(listed.filter(({ id }) => byLane[id][1]).map(({ id }) => [id, byLane[id][1]])),
      };
    },
    now: clock.now,
    snapshotPath,
  });
  return { board, calls };
}

/** 读完一轮后的应答。 */
async function settled(options) {
  const { board, calls } = makeBoard(options);
  board.read();
  await board.idle();
  return { answer: board.read(), calls };
}

test("订阅：同一缓存键合并成一格；没有键的各自一格；没有数据源的不进；按品牌、再按首条车道排，格内按车道表", async () => {
  const ids = ["kimi", "opus", "sonnet", "fable", "solo2", "solo1", "nosource", "weird"];
  const { answer } = await settled({
    entries: ids.map((id) => [id, entry()]),
    byLane: {
      kimi: [failed, "K-kimi"], opus: [okReading(), "K1"], sonnet: [okReading(), "K1"], fable: [okReading(), "K2"],
      solo1: [failed], solo2: [failed], nosource: [noQuotaSource(iso(T0))], weird: [okReading(), "K-w"],
    },
    brands: { kimi: "kimi", opus: "claude", sonnet: "claude", fable: "claude", solo1: "glm", solo2: "glm", nosource: "codex", weird: "acme" },
  });
  assert.deepEqual(answer.subscriptions.map((s) => [s.brand, s.lanes, s.status]), [
    ["claude", ["fable"], "ok"], ["claude", ["opus", "sonnet"], "ok"],
    ["glm", ["solo1"], "read_failed"], ["glm", ["solo2"], "read_failed"],
    ["kimi", ["kimi"], "read_failed"], [null, ["weird"], "ok"],
  ]);
  assert.equal(answer.laneBrands.nosource, "codex", "没有读数，logo 仍在");
  assert.equal(answer.laneBrands.weird, null, "闭集外的品牌不给名字，车道仍在名册里");
});

test("窗口与余额：只取没有名字的额度项（都有名字取第一项）；短的在前；剩余 = 100 − 已用；时刻转 ISO", async () => {
  const windowsOf = async (limits) => (await settled({ byLane: { sonnet: [okReading({ limits }), "K"] } })).answer.subscriptions[0].windows;
  assert.deepEqual(await windowsOf([
    { limitId: "s", limitName: "Secondary", windows: [w(300, 99)] },
    { limitId: null, limitName: null, windows: [w(10080, 0, RESET_MS), w(null, 50), w(300, 26.4, RESET_MS), w(60, 73.96, null, { percent: 10, at: T0 / 1000 })] },
  ]), [
    { windowMins: 60, leftPercent: 26, resetsAt: null, regen: true },
    { windowMins: 300, leftPercent: 73.6, resetsAt: iso(RESET_MS), regen: false },
    { windowMins: 10080, leftPercent: 100, resetsAt: iso(RESET_MS), regen: false },
    { windowMins: null, leftPercent: 50, resetsAt: null, regen: false },
  ]);
  const named = await windowsOf(["A", "B"].map((limitName, i) => ({ limitId: null, limitName, windows: [w(300, 10 + i, 8.7e15)] })));
  assert.deepEqual(named, [{ windowMins: 300, leftPercent: 90, resetsAt: null, regen: false }], "Date 表示不了的时刻给 null");
  const { answer } = await settled({ byLane: { sonnet: [okReading({ limits: [], balances: [{ currency: "CNY", total: 49.99 }] })] } });
  assert.deepEqual(answer.subscriptions[0].balances, [{ currency: "CNY", total: 49.99 }]);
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

test("读哪些车道：生效的，去掉暂停的和条目坏的；停用与暂停的车道仍有 logo；注册表读不出就什么也不说", async () => {
  const { answer, calls } = await settled({
    entries: [["sonnet", entry()], ["paused", entry()], ["broken", {}], ["bad id!", entry()]],
    holds: { paused: "说明" },
    rows: [{ id: "retired", backend: "codex" }],
    brands: { sonnet: "claude", paused: "deepseek", retired: "glm" },
  });
  assert.deepEqual(calls, [["sonnet"]]);
  assert.deepEqual(answer.laneBrands, { retired: "glm", sonnet: "claude", paused: "deepseek" });
  const bad = await settled({ readRegistryFn: async () => { throw new Error("D:/secret/path"); } });
  assert.deepEqual(bad.answer, EMPTY_QUOTA_BOARD);
  assert.deepEqual(bad.calls, []);
});

test("hideOnDashboard：被藏的车道不读额度、不出卡片；logo 仍在名册（历史统计照旧）", async () => {
  const { answer, calls } = await settled({
    entries: [["sonnet", entry()], ["quiet", entry()]],
    hidden: ["quiet", "alpha"],
    // 被藏的车道也有读数与缓存键：真被读了就会冒出第二格订阅，断言直接抓住。
    byLane: { sonnet: [okReading(), "K1"], quiet: [okReading(), "K2"] },
    brands: { sonnet: "claude", quiet: "glm" },
  });
  assert.deepEqual(calls, [["sonnet"]], "被藏的车道不进读取清单");
  assert.deepEqual(answer.hiddenLanes, ["alpha", "quiet"], "被藏车道 id 随应答给出（排序）");
  assert.deepEqual(answer.subscriptions, [{
    brand: "claude", lanes: ["sonnet"], status: "ok",
    observedAt: iso(T0),
    windows: [{ windowMins: 300, leftPercent: 74, resetsAt: null, regen: false }],
    balances: [],
  }]);
  assert.equal(answer.laneBrands.quiet, "glm", "被藏的车道 logo 仍在名册里");
});

test("hideOnDashboard：两条同缓存键的车道只藏一条，订阅卡留给另一条照常出", async () => {
  const { answer, calls } = await settled({
    entries: [["a1", entry()], ["a2", entry()]],
    hidden: ["a2"],
    byLane: { a1: [okReading(), "K"], a2: [okReading(), "K"] },
    brands: { a1: "claude", a2: "claude" },
  });
  assert.deepEqual(calls, [["a1"]]);
  assert.deepEqual(answer.hiddenLanes, ["a2"]);
  assert.deepEqual(answer.subscriptions.map((s) => s.lanes), [["a1"]], "藏一条不连累同键的另一条");
  assert.deepEqual(answer.laneBrands, { a1: "claude", a2: "claude" });
});

test("刷新门：普通请求满 10 分钟才起一轮（按上次读取开始算）", async () => {
  const clock = makeClock();
  const { board, calls } = makeBoard({ clock });
  board.read();
  await board.idle();
  assert.equal(calls.length, 1);
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS - 1);
  assert.equal(board.read().refreshing, false, "差 1 毫秒不到 10 分钟");
  clock.advance(1);
  assert.equal(board.read().refreshing, true, "满 10 分钟起一轮");
  await board.idle();
  assert.equal(calls.length, 2);
  clock.advance(1000);
  assert.equal(board.read().refreshing, false, "刚读完的请求不再读");
});

test("一轮没读成：留着上次的订阅和 readAt，30 秒后普通请求就再试；readAt 是本轮读数的观察时刻", async () => {
  const clock = makeClock();
  let broken = false;
  let observedAt = iso(T0); // 读数盖的时刻由用例控制：readAt 跟它走，不跟时钟走
  const { board } = makeBoard({
    clock, byLane: { sonnet: [() => okReading({ observedAt }), "K"] },
    readRegistryFn: async () => {
      clock.advance(5000); // 读取要花时间
      if (broken) throw new Error("half-written");
      return handleOf([["sonnet", entry()]]);
    },
  });
  board.read();
  await board.idle();
  const good = board.read();
  assert.deepEqual([good.readAt, good.subscriptions.length], [iso(T0), 1]);
  broken = true;
  observedAt = iso(T0 + QUOTA_BOARD_MIN_INTERVAL_MS + 30_000);
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS);
  board.read();
  await board.idle();
  assert.deepEqual(board.read(), good);
  broken = false;
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS);
  assert.equal(board.read().refreshing, true);
  await board.idle();
  assert.notEqual(board.read().readAt, good.readAt, "重试成功：readAt 换成本轮读数的观察时刻");
});

test("刷新门：refresh=1 满 30 秒就起（普通请求 30 秒仍不读）", async () => {
  const clock = makeClock();
  const { board, calls } = makeBoard({ clock });
  board.read();
  await board.idle();
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS - 1);
  assert.equal(board.read({ refresh: true }).refreshing, false);
  clock.advance(1);
  assert.equal(board.read({ refresh: true }).refreshing, true, "refresh=1 满 30 秒");
  await board.idle();
  assert.equal(calls.length, 2);
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS);
  assert.equal(board.read().refreshing, false, "不带 refresh 的请求不吃 30 秒档");
});

test("一轮在途：先给手上的结果，logo 不等额度；后来的请求不另起一轮；close 不等它，也不再起新的", async () => {
  let release;
  const clock = makeClock();
  const { board, calls } = makeBoard({
    clock, brands: { sonnet: "claude" }, byLane: { sonnet: [okReading(), "K"] }, gate: new Promise((resolve) => { release = resolve; }),
  });
  assert.deepEqual(board.read(), { ...EMPTY_QUOTA_BOARD, refreshing: true });
  await new Promise((resolve) => { setImmediate(resolve); });
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS);
  assert.deepEqual(board.read({ refresh: true }), { refreshing: true, readAt: null, subscriptions: [], laneBrands: { sonnet: "claude" }, hiddenLanes: [] });
  board.close();
  release();
  await board.idle();
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS);
  const after = board.read({ refresh: true });
  assert.deepEqual([after.refreshing, after.subscriptions.length, calls.length], [false, 1, 1]);
});

test("快照 store：常规一轮吃文件（10 分钟内别的进程写过就不真读）；手动刷新 force 真读；readAt 不虚报新鲜", async (t) => {
  // 快照路径注入仓库 scratch 槽下的独占目录（gitignore），用例结束即删；绝不碰真实快照文件。
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "quota-board-store-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const snapshotPath = join(dir, "snapshot.json");
  const clock = makeClock();
  let readCalls = 0;
  const readerFor = () => ({
    source: "fake-source",
    contextOf: async () => ({ ok: true, scopeKey: "scope:shared" }),
    read: async () => {
      readCalls += 1;
      return okReading({ observedAt: iso(clock.now()) });
    },
  });
  // 真实 collectLaneQuota：读取器注入，快照 store 用看板注入的临时路径。
  const make = () => createQuotaBoard({
    registryPath: "x",
    readRegistryFn: async () => handleOf([["a1", entry()], ["a2", entry()]]),
    brandFor: () => "claude",
    collect: (input, overrides) => collectLaneQuota(input, { ...overrides, readerFor }),
    now: clock.now,
    snapshotPath,
  });
  const first = make();
  first.read();
  await first.idle();
  assert.equal(readCalls, 1, "首轮：快照文件空，真读一次（同作用域的两条车道合并）");
  assert.equal(first.read().readAt, iso(T0), "readAt 是读数的观察时刻");

  // 另一个"进程"（新的看板 + 新的 store 实例）：常规一轮不 force，直接用文件里的格。
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS + 1);
  const second = make();
  second.read();
  await second.idle();
  const answer = second.read();
  assert.equal(readCalls, 1, "常规一轮不 force：吃到别的进程写的快照格，不真读");
  assert.deepEqual(answer.subscriptions, [{
    brand: "claude", lanes: ["a1", "a2"], status: "ok",
    observedAt: iso(T0),
    windows: [{ windowMins: 300, leftPercent: 74, resetsAt: null, regen: false }],
    balances: [],
  }], "两条车道同键同读数 → 合并成一格订阅");
  assert.equal(answer.readAt, iso(T0), "readAt 不虚报：还是那份读数真正被观察到的时刻");
  assert.deepEqual(answer.laneBrands, { a1: "claude", a2: "claude" });

  // 手动刷新：force 跳过快照，一定真读。
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS + 1);
  second.read({ refresh: true });
  await second.idle();
  assert.equal(readCalls, 2, "手动刷新那一轮 force：真读了一次");
  assert.equal(second.read().readAt, iso(clock.now()), "刷新后 readAt 换成新读数的观察时刻");
});

test("readAt：本轮各订阅读数里最早的 observedAt；没有读数（全 no_source）记开始读的时刻", async () => {
  const { answer } = await settled({
    entries: [["sonnet", entry()], ["opus", entry()], ["quiet", entry()]],
    byLane: {
      sonnet: [okReading({ observedAt: iso(T0 + 120_000) }), "K1"],
      opus: [okReading({ observedAt: iso(T0 + 60_000) }), "K2"],
      quiet: [noQuotaSource(iso(T0))],
    },
  });
  assert.equal(answer.readAt, iso(T0 + 60_000), "取订阅读数里最早的 observedAt（no_source 不进订阅、不参与）");
  const none = await settled({ byLane: { quiet: [noQuotaSource(iso(T0))] }, entries: [["quiet", entry()]] });
  assert.equal(none.answer.readAt, iso(T0), "没有订阅读数：退回开始读的时刻");
});

test("订阅带自己的读数时刻 observedAt（额度用尽标记的过时判定按它，页面'读于'仍用全局 readAt）", async () => {
  const { answer } = await settled({
    entries: [["sonnet", entry()], ["opus", entry()]],
    byLane: {
      sonnet: [okReading({ observedAt: iso(T0 + 120_000) }), "K1"],
      opus: [okReading({ observedAt: iso(T0 + 60_000) }), "K2"],
    },
  });
  assert.deepEqual(answer.subscriptions.map((s) => [s.lanes, s.observedAt]),
    [[["opus"], iso(T0 + 60_000)], [["sonnet"], iso(T0 + 120_000)]],
    "每格带自己的 observedAt，不互相拖拽（格序按品牌、再按首条车道）");
  assert.equal(answer.readAt, iso(T0 + 60_000), "全局 readAt 仍是各订阅里最早的");
});

test("peek：只给手上的结果，任何时机都不起一轮——从来没读过时是空表", async () => {
  const clock = makeClock();
  const { board, calls } = makeBoard({ clock });
  // 从没读过：peek 是空表（与 read 缺省应答同一形状），且不因这次调用起读取。
  assert.deepEqual(board.peek(), { refreshing: false, readAt: null, subscriptions: [], laneBrands: {}, hiddenLanes: [] });
  assert.equal(calls.length, 0);
  // 读过一轮之后：peek 给手上的订阅；过了刷新门也一样——peek 绝不起一轮。
  board.read();
  await board.idle();
  assert.equal(calls.length, 1);
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS + 1);
  const peeked = board.peek();
  assert.equal(peeked.refreshing, false);
  assert.equal(calls.length, 1, "过了刷新门 peek 也不读");
  assert.deepEqual(board.read().subscriptions, peeked.subscriptions, "peek 与 read 的内容一致");
  await board.idle();
  assert.equal(calls.length, 2, "read 自己照旧按门起轮");
  // close 之后 peek 仍是手上的结果。
  board.close();
  clock.advance(QUOTA_BOARD_MIN_INTERVAL_MS + 1);
  assert.equal(board.peek().refreshing, false);
  assert.equal(calls.length, 2, "close 后 peek 不读");
});

test("antigravity 两个额度组：真后端的作用域键不同 → 看板分成两格、wao lanes 不互称共用；同组车道仍合并", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wao-quota-board-agy-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const backend = new AntigravityCliBackend({ homeDirFn: () => home, killSpawnFn: () => ({ on() {} }) });
  const readerFor = () => ({
    source: backend.quotaSource,
    contextOf: (agent, opts) => backend.quotaContext(agent, opts),
    // 不起 agy：按车道所属额度组给不同余额，证明各读各的。
    read: async (agent) => (antigravityQuotaGroup(agent) === "3p"
      ? okReading({ windows: [w(300, 80)] })
      : okReading({ windows: [w(300, 10)] })),
  });
  const lane = (id, modelId) => [id, { backend: "antigravity-cli", cwd: "D:/wao-quota-board", model: { id: modelId } }];
  const entries = [
    lane("carbon", "gemini-4-carbon"), lane("neon", "gemini-4-neon"),
    lane("sonnet-agy", "claude-sonnet-5-5"), lane("opus-agy", "claude-opus-5-5"),
  ];
  const input = { lanes: entries.map(([id]) => ({ id, wiring: "wired" })), agents: Object.fromEntries(entries) };
  const { readings, cacheKeys } = await collectLaneQuota(input, { readerFor, cache: createQuotaCache({ ttlMs: 0 }), userEnvReader: async () => undefined });
  assert.equal(cacheKeys.get("carbon"), cacheKeys.get("neon"));
  assert.equal(cacheKeys.get("sonnet-agy"), cacheKeys.get("opus-agy"));
  assert.notEqual(cacheKeys.get("carbon"), cacheKeys.get("sonnet-agy"), "wao lanes 的共用判定看缓存键：两组不同键");
  const laneBrands = Object.fromEntries(entries.map(([id]) => [id, "antigravity"]));
  const subscriptions = projectSubscriptions({ lanes: input.lanes, readings, cacheKeys, laneBrands });
  assert.deepEqual(subscriptions.map((s) => [s.brand, s.lanes, s.windows[0].leftPercent]), [
    ["antigravity", ["carbon", "neon"], 90],
    ["antigravity", ["sonnet-agy", "opus-agy"], 20],
  ]);
});
