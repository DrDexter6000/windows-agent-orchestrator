// test/application/quotaBoard.test.js
//
// 看板额度服务：注册表句柄、品牌、额度读取、时钟全部注入——不起子进程、不联网、不读环境变量。
// 读数用 quotaRead.js 的真实构造器拼；品牌一条构造真后端实例（构造没有副作用）。
// 走快照 store 的用例给它注入仓库 scratch 槽（.wao/runs/，gitignore）下的临时路径，
// 绝不读写真实快照文件。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createQuotaBoard,
  EMPTY_QUOTA_BOARD,
  projectSubscriptions,
  QUOTA_BOARD_MIN_INTERVAL_MS,
  QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS,
  QUOTA_BOARD_SNAPSHOT_TTL_MS,
  QUOTA_BRANDS,
  QUOTA_BRAND_LABELS,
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
 *  盖 observedAt 的用例用）。calls 记每一轮读了哪些车道；gate 让一轮停在读取中。
 *  handle：整只注册表句柄的覆盖（带 routes() 的用例用）。 */
function makeBoard({ entries = [["sonnet", entry()]], holds, rows, hidden, byLane = {}, brands = {}, readRegistryFn, clock = makeClock(), gate, snapshotPath, routeStatePath, handle: handleOver } = {}) {
  const calls = [];
  const board = createQuotaBoard({
    registryPath: "D:/wao-quota-board/agents.json",
    readRegistryFn: readRegistryFn ?? (async () => handleOver ?? handleOf(entries, holds, rows, hidden)),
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
    routeStatePath,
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
    { windowMins: 10080, leftPercent: 100, resetsAt: iso(RESET_MS), regen: false, surplus: true },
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
    quotaState: "tight", // 服务端算的状态词（窗口无重置无恢复：剩余 < 一天的量 → 紧张）
    observedAt: iso(T0),
    windows: [{ windowMins: 300, leftPercent: 74, resetsAt: null, regen: false, low: true }],
    balances: [],
  }], "\"其余\"类紧张：判定窗口带 low（页面只把百分比变橙）");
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

test("刷新门：普通请求等手上最旧读数满 10 分钟才起一轮（没有读数时退回按上一轮开始算）", async () => {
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

test("快照 store：常规一轮吃文件（9 分钟新鲜线内别的进程写过就不真读）；手动刷新 force 真读；readAt 不虚报新鲜", async (t) => {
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
    quotaState: "tight", // 服务端算的状态词（窗口无重置无恢复：剩余 < 一天的量 → 紧张）
    observedAt: iso(T0),
    windows: [{ windowMins: 300, leftPercent: 74, resetsAt: null, regen: false, low: true }],
    balances: [],
  }], "两条车道同键同读数 → 合并成一格订阅；其余类紧张的判定窗口带 low");
  assert.equal(answer.readAt, iso(T0), "readAt 不虚报：还是那份读数真正被观察到的时刻");
  assert.deepEqual(answer.laneBrands, { a1: "claude", a2: "claude" });

  // 手动刷新：force 跳过快照，一定真读。
  clock.advance(QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS + 1);
  second.read({ refresh: true });
  await second.idle();
  assert.equal(readCalls, 2, "手动刷新那一轮 force：真读了一次");
  assert.equal(second.read().readAt, iso(clock.now()), "刷新后 readAt 换成新读数的观察时刻");
});

// ══ 本批新增：常规一轮的起点按手上最旧读数算；只重读到期的几份；真读失败记 10 分钟冷却 ══
//
// 走真实 collectLaneQuota + 临时快照路径（照上面快照 store 用例的做法）：读取器按条目的
// cwd 分作用域，各记各的真读次数；时钟与读取器全部注入，不起子进程、不联网。

/** 快照路径测试缝：仓库 scratch 槽（.wao/runs/，gitignore）下的独占目录，用例结束即删。 */
function tempSnapshotDir(t, prefix) {
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 真实 collectLaneQuota 的看板：读取器按条目 cwd 查（byCwd），reads 记各作用域的真读
 *  次数，roundsOf 给起轮次数。预置快照格的测试直接写 snapshotPath 下的快照文件。 */
function makeRealBoard({ clock, snapshotPath, entries, byCwd }) {
  const reads = {};
  let rounds = 0;
  const board = createQuotaBoard({
    registryPath: "x",
    readRegistryFn: async () => handleOf(entries),
    brandFor: () => "claude",
    collect: (input, overrides) => {
      rounds += 1;
      return collectLaneQuota(input, {
        ...overrides,
        readerFor: (agent) => {
          const reader = byCwd[agent.cwd];
          return {
            source: reader.source,
            contextOf: async () => ({ ok: true, scopeKey: reader.scopeKey }),
            read: async () => {
              reads[reader.scopeKey] = (reads[reader.scopeKey] ?? 0) + 1;
              return reader.read();
            },
          };
        },
      });
    },
    now: clock.now,
    snapshotPath,
  });
  return { board, reads, roundsOf: () => rounds };
}

/** 两条车道、两个作用域的条目（cwd 区分作用域；键里只有 source + scopeKey）。 */
const twoLanes = [
  ["a1", { backend: "codex", cwd: "D:/quota-a" }],
  ["b1", { backend: "codex", cwd: "D:/quota-b" }],
];

test("起点按最旧读数：两份读数晚于轮开始几秒，5 秒轮询 40 分钟——任何时刻 readAt 落后不超 10 分钟加几秒，订阅始终 ok，每份恰每 10 分钟一次真读", async (t) => {
  for (const [lagA, lagB] of [[1_000, 4_000], [1_000, 7_000]]) { // 第二组：b 的到期时刻落在两次 5 秒轮询之间
    const dir = tempSnapshotDir(t, "quota-board-oldest-");
    const clock = makeClock();
    const byCwd = {
      "D:/quota-a": { source: "fake-source", scopeKey: "scope:a", read: () => okReading({ observedAt: iso(clock.now() + lagA) }) },
      "D:/quota-b": { source: "fake-source", scopeKey: "scope:b", read: () => okReading({ observedAt: iso(clock.now() + lagB) }) },
    };
    const { board, reads } = makeRealBoard({ clock, snapshotPath: join(dir, "snapshot.json"), entries: twoLanes, byCwd });
    board.read();
    await board.idle();
    assert.deepEqual(reads, { "scope:a": 1, "scope:b": 1 }, `延迟 ${lagA / 1000}s/${lagB / 1000}s：首轮各真读一次`);
    for (let elapsed = 5_000; elapsed <= 40 * 60_000; elapsed += 5_000) {
      clock.advance(5_000);
      board.read();
      await board.idle();
      const answer = board.read();
      assert.deepEqual(answer.subscriptions.map((s) => s.status), ["ok", "ok"],
        `第 ${elapsed / 1000} 秒（延迟 ${lagA / 1000}s/${lagB / 1000}s）：读成功的份不得变成 read_failed`);
      const age = clock.now() - Date.parse(answer.readAt);
      assert.ok(age <= QUOTA_BOARD_MIN_INTERVAL_MS + 10_000,
        `第 ${elapsed / 1000} 秒：readAt 落后 ${Math.round(age / 1000)} 秒——手上最旧读数满 10 分钟就该重读了`);
    }
    assert.deepEqual(reads, { "scope:a": 4, "scope:b": 4 }, `延迟 ${lagA / 1000}s/${lagB / 1000}s：40 分钟恰 4 次真读（首轮 + 10/20/30 分钟各一轮），不多读`);
  }
});

test("重置提前到期的成功份：别的份到期的轮里被重读，始终不出现失败状态（等待期误伤修复前红：它被当成失败份抛 undefined）", async (t) => {
  const dir = tempSnapshotDir(t, "quota-board-reset-");
  const snapshotPath = join(dir, "snapshot.json");
  // 预置：a 的窗口 T0+6 分钟重置（store 在重置时刻提前判旧，早于它满 10 分钟）；
  // b 的读数 observedAt = T0 − 1 分钟（T0+9 分钟到期，早于 a 的 10 分钟门）。
  writeFileSync(snapshotPath, JSON.stringify({
    version: 1,
    cells: {
      '["fake-source","scope:a"]': okReading({ windows: [w(300, 26, T0 + 6 * 60_000)], observedAt: iso(T0) }),
      '["fake-source","scope:b"]': okReading({ observedAt: iso(T0 - 60_000) }),
    },
  }));
  const clock = makeClock(T0 + 2 * 60_000);
  const byCwd = {
    "D:/quota-a": { source: "fake-source", scopeKey: "scope:a", read: () => okReading({ windows: [w(300, 26, clock.now() + 6 * 60_000)], observedAt: iso(clock.now()) }) },
    "D:/quota-b": { source: "fake-source", scopeKey: "scope:b", read: () => okReading({ observedAt: iso(clock.now()) }) },
  };
  const { board, reads } = makeRealBoard({ clock, snapshotPath, entries: twoLanes, byCwd });
  board.read();
  await board.idle();
  assert.deepEqual(reads, {}, "两份都新鲜：起轮但零真读");
  clock.advance(7 * 60_000); // T0+9 分钟：b 满 10 分钟起轮（a 的 10 分钟门还没到，但它的格在 T0+6 分钟已过重置时刻）
  board.read();
  await board.idle();
  const answer = board.read();
  assert.deepEqual(reads, { "scope:a": 1, "scope:b": 1 }, "b 到期起轮：a 的格已过重置时刻，一并重读");
  assert.deepEqual(answer.subscriptions.map((s) => s.status), ["ok", "ok"], "重读成功：全程不出现 read_failed");
  assert.equal(answer.readAt, iso(T0 + 9 * 60_000), "readAt 是新读数的观察时刻");
});

test("成功 → 失败 → 恢复成功：恢复后按正常节奏读，不残留等待", async (t) => {
  const dir = tempSnapshotDir(t, "quota-board-recover-");
  const snapshotPath = join(dir, "snapshot.json");
  const clock = makeClock();
  let failNext = false; // 置真后 a 的下一次真读失败一次
  const byCwd = {
    "D:/quota-a": {
      source: "fake-source", scopeKey: "scope:a",
      read: () => {
        if (failNext) {
          failNext = false;
          return quotaReadingFailed("http_error", iso(clock.now()), "fake-source");
        }
        return okReading({ observedAt: iso(clock.now()) });
      },
    },
    "D:/quota-b": { source: "fake-source", scopeKey: "scope:b", read: () => okReading({ observedAt: iso(clock.now()) }) },
  };
  const { board, reads, roundsOf } = makeRealBoard({ clock, snapshotPath, entries: twoLanes, byCwd });
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:a": 1, "scope:b": 1 }, "首轮成功");
  clock.advance(10 * 60_000); // T0+10 分钟：a 这次真读失败，从这次尝试记 10 分钟等待
  failNext = true;
  board.read();
  await board.idle();
  assert.deepEqual([reads["scope:a"], reads["scope:b"], roundsOf()], [2, 2, 2], "a 失败一次（等待期记到 T0+20 分钟），b 照常真读");
  clock.advance(100_000); // T0+11 分 40 秒：等待期内手动刷新 force 重试 a → 成功
  board.read({ refresh: true });
  await board.idle();
  assert.equal(reads["scope:a"], 3, "手动刷新立刻重试成功（force 不看等待期）");
  clock.advance(35_000);
  board.read();
  await board.idle();
  assert.equal(roundsOf(), 3, "恢复后 5 秒轮询不起轮（不残留等待，也不提前起轮）");
  clock.advance(9 * 60_000 + 25_000); // T0+21 分 40 秒：新读数满 10 分钟
  board.read();
  await board.idle();
  assert.deepEqual([reads["scope:a"], reads["scope:b"], roundsOf()], [4, 4, 4], "满 10 分钟各自重读一次");
});

test("只重读到期的几份：快照里两份相差 5 分钟——各自到期各自真读，没到期的不读", async (t) => {
  assert.equal(QUOTA_BOARD_SNAPSHOT_TTL_MS, 9 * 60_000, "看板 store 的新鲜线是 9 分钟（由 10 分钟推出，略短于全机缺省）");
  const dir = tempSnapshotDir(t, "quota-board-stagger-");
  const snapshotPath = join(dir, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify({
    version: 1,
    cells: {
      '["fake-source","scope:a"]': okReading({ observedAt: iso(T0) }),
      '["fake-source","scope:b"]': okReading({ observedAt: iso(T0 + 5 * 60_000) }),
    },
  }));
  const clock = makeClock(T0 + 5 * 60_000);
  const byCwd = {
    "D:/quota-a": { source: "fake-source", scopeKey: "scope:a", read: () => okReading({ observedAt: iso(clock.now()) }) },
    "D:/quota-b": { source: "fake-source", scopeKey: "scope:b", read: () => okReading({ observedAt: iso(clock.now()) }) },
  };
  const { board, reads } = makeRealBoard({ clock, snapshotPath, entries: twoLanes, byCwd });
  board.read();
  await board.idle();
  assert.deepEqual(reads, {}, "两份都在新鲜线内：起轮但零真读");
  clock.advance(5 * 60_000 + 1); // a 满 10 分钟，b 才 5 分钟
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:a": 1 }, "a 到期真读；b 没到期不读");
  clock.advance(5 * 60_000); // b 满 10 分钟（a 的新读数才 5 分钟）
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:a": 1, "scope:b": 1 }, "b 到期才轮到它");
});

test("失败冷却：持续失败的那份从尝试算隔 10 分钟才再真读；别的份到期的轮不顺带提前读它；5 秒轮询不空转；手动刷新立刻重试它", async (t) => {
  const dir = tempSnapshotDir(t, "quota-board-cooldown-");
  const snapshotPath = join(dir, "snapshot.json");
  // 预置：正常份 observedAt = T0 − 4 分钟（T0+6 分钟到期）；失败份没有格。
  writeFileSync(snapshotPath, JSON.stringify({
    version: 1,
    cells: { '["fake-source","scope:ok"]': okReading({ observedAt: iso(T0 - 4 * 60_000) }) },
  }));
  const clock = makeClock();
  const byCwd = {
    "D:/quota-fail": { source: "fake-source", scopeKey: "scope:fail", read: () => quotaReadingFailed("http_error", iso(clock.now()), "fake-source") },
    "D:/quota-ok": { source: "fake-source", scopeKey: "scope:ok", read: () => okReading({ observedAt: iso(clock.now()) }) },
  };
  const { board, reads, roundsOf } = makeRealBoard({
    clock, snapshotPath,
    entries: [["f1", { backend: "codex", cwd: "D:/quota-fail" }], ["a1", { backend: "codex", cwd: "D:/quota-ok" }]],
    byCwd,
  });
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:fail": 1 }, "首轮：失败份真读一次（记 10 分钟冷却），正常份吃文件里的新鲜格");
  for (let elapsed = 5_000; elapsed <= 26 * 60_000; elapsed += 5_000) {
    clock.advance(5_000);
    board.read();
    await board.idle();
  }
  assert.deepEqual(reads, { "scope:fail": 3, "scope:ok": 3 },
    "26 分钟：失败份在 0/10/20 分钟各试一次（每 10 分钟至多一次），正常份在 6/16/26 分钟各读一次（到期错开互不带）");
  assert.equal(roundsOf(), 6, "26 分钟只起 6 轮（0/6/10/16/20/26 分钟），5 秒轮询不空转");
  clock.advance(60_000); // T0+27 分钟：失败份的冷却（到 T0+30 分钟）还剩 3 分钟
  board.read({ refresh: true });
  await board.idle();
  assert.deepEqual([reads["scope:fail"], reads["scope:ok"]], [4, 4], "手动刷新 force：整轮强制真读，不受冷却限制，失败份立刻重试");
  clock.advance(5_000);
  board.read();
  await board.idle();
  assert.equal(roundsOf(), 7, "刷新又失败重新记上冷却：普通轮询不再起轮（下一轮等满 10 分钟）");
});

test("失败的那份由几条车道共用：等待照样记住——别的份按时重读，失败那份不被提前再读", async (t) => {
  const failLane = { backend: "codex", cwd: "D:/quota-fail" };
  const shared = [["f1", failLane], ["f2", failLane], ["f3", failLane]];
  const okLane = ["a1", { backend: "codex", cwd: "D:/quota-ok" }];
  const nonOk = () => quotaReadingFailed("http_error", iso(T0), "fake-source");
  const raises = () => { throw new Error("boom"); };
  for (const [failure, entries] of [[nonOk, [okLane, ...shared]], [nonOk, [...shared, okLane]], [raises, [okLane, ...shared]], [raises, [...shared, okLane]]]) {
    const snapshotPath = join(tempSnapshotDir(t, "quota-board-shared-"), "snapshot.json");
    writeFileSync(snapshotPath, JSON.stringify({
      version: 1,
      cells: { '["fake-source","scope:ok"]': okReading({ observedAt: iso(T0 - 4 * 60_000) }) }, // T0+6 分钟到期
    }));
    const clock = makeClock();
    const { board, reads } = makeRealBoard({
      clock, snapshotPath, entries,
      byCwd: {
        "D:/quota-fail": { source: "fake-source", scopeKey: "scope:fail", read: failure },
        "D:/quota-ok": { source: "fake-source", scopeKey: "scope:ok", read: () => okReading({ observedAt: iso(clock.now()) }) },
      },
    });
    board.read();
    await board.idle();
    for (let elapsed = 5_000; elapsed < 10 * 60_000; elapsed += 5_000) {
      clock.advance(5_000);
      board.read();
      await board.idle();
    }
    assert.deepEqual(reads, { "scope:fail": 1, "scope:ok": 1 }, "10 分钟内：正常份到期就读了，失败份只试过一次");
    clock.advance(5_000);
    board.read();
    await board.idle();
    assert.deepEqual(reads, { "scope:fail": 2, "scope:ok": 1 }, "满 10 分钟再试失败份");
  }
});

test("手动刷新：共用一份额度的车道有的准备得慢，仍只真读一次", async (t) => {
  const clock = makeClock();
  let reads = 0;
  const board = createQuotaBoard({
    registryPath: "x",
    readRegistryFn: async () => handleOf([["f1", { backend: "codex", cwd: "D:/fast" }], ["f2", { backend: "codex", cwd: "D:/slow" }]]),
    brandFor: () => "claude",
    collect: (input, overrides) => collectLaneQuota(input, {
      ...overrides,
      readerFor: (agent) => ({
        source: "fake-source",
        contextOf: async () => {
          if (agent.cwd === "D:/slow") await new Promise((resolve) => { setTimeout(resolve, 30); }); // 同伴早已读完
          return { ok: true, scopeKey: "one" };
        },
        read: async () => { reads += 1; return quotaReadingFailed("http_error", iso(clock.now()), "fake-source"); },
      }),
    }),
    now: clock.now,
    snapshotPath: join(tempSnapshotDir(t, "quota-board-slow-"), "snapshot.json"),
  });
  board.read({ refresh: true });
  await board.idle();
  assert.equal(reads, 1);
});

test("借来的读数窗口提前重置：原等待一到就重读，不多等", async (t) => {
  const snapshotPath = join(tempSnapshotDir(t, "quota-board-borrow-reset-"), "snapshot.json");
  const clock = makeClock();
  const byCwd = { "D:/quota-fail": { source: "fake-source", scopeKey: "scope:fail", read: () => quotaReadingFailed("http_error", iso(clock.now()), "fake-source") },
    "D:/quota-ok": { source: "fake-source", scopeKey: "scope:ok", read: () => okReading({ observedAt: iso(clock.now()) }) } };
  const okCell = okReading({ observedAt: iso(T0 - 4 * 60_000) });
  writeFileSync(snapshotPath, JSON.stringify({ version: 1, cells: { '["fake-source","scope:ok"]': okCell } }));
  const { board, reads } = makeRealBoard({
    clock, snapshotPath, byCwd, entries: [["f1", { backend: "codex", cwd: "D:/quota-fail" }], ["a1", { backend: "codex", cwd: "D:/quota-ok" }]],
  });
  board.read();
  await board.idle();
  clock.advance(3 * 60_000);
  writeFileSync(snapshotPath, JSON.stringify({ version: 1, cells: {
    '["fake-source","scope:ok"]': okCell,
    '["fake-source","scope:fail"]': okReading({ windows: [w(300, 26, T0 + 8 * 60_000)], observedAt: iso(clock.now()) }),
  } }));
  clock.advance(3 * 60_000); // T0+6 分钟：正常份到期起轮，借用新读数
  board.read();
  await board.idle();
  assert.equal(reads["scope:fail"], 1, "借用，不真读");
  clock.advance(4 * 60_000); // T0+10 分钟：等待到期，借来的格 T0+8 分钟已重置
  board.read();
  await board.idle();
  assert.equal(reads["scope:fail"], 2, "按时重读");
});

test("读取抛错且没有旧格：等待期内的轮次不把它的时刻改新", async (t) => {
  const snapshotPath = join(tempSnapshotDir(t, "quota-board-throw-"), "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify({ version: 1, cells: { '["fake-source","scope:ok"]': okReading({ observedAt: iso(T0 - 4 * 60_000) }) } }));
  const clock = makeClock();
  const { board } = makeRealBoard({
    clock, snapshotPath, entries: twoLanes,
    byCwd: {
      "D:/quota-a": { source: "fake-source", scopeKey: "scope:fail", read: () => { throw new Error("boom"); } },
      "D:/quota-b": { source: "fake-source", scopeKey: "scope:ok", read: () => okReading({ observedAt: iso(clock.now()) }) },
    },
  });
  board.read();
  await board.idle();
  clock.advance(6 * 60_000); // 正常份到期起轮
  board.read();
  await board.idle();
  const failedSub = board.read().subscriptions.find((s) => s.lanes.includes("a1"));
  assert.deepEqual([failedSub.status, failedSub.observedAt], ["read_failed", iso(T0)]);
});

test("失败冷却期里别的进程写进了新读数：下一个起轮用上它，不顺带真读；借来的格到期才再真读", async (t) => {
  const dir = tempSnapshotDir(t, "quota-board-takeover-");
  const snapshotPath = join(dir, "snapshot.json");
  writeFileSync(snapshotPath, JSON.stringify({
    version: 1,
    cells: { '["fake-source","scope:ok"]': okReading({ observedAt: iso(T0 - 4 * 60_000) }) },
  }));
  const clock = makeClock();
  const byCwd = {
    "D:/quota-fail": { source: "fake-source", scopeKey: "scope:fail", read: () => quotaReadingFailed("http_error", iso(clock.now()), "fake-source") },
    "D:/quota-ok": { source: "fake-source", scopeKey: "scope:ok", read: () => okReading({ observedAt: iso(clock.now()) }) },
  };
  const { board, reads } = makeRealBoard({
    clock, snapshotPath,
    entries: [["f1", { backend: "codex", cwd: "D:/quota-fail" }], ["a1", { backend: "codex", cwd: "D:/quota-ok" }]],
    byCwd,
  });
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:fail": 1 }, "首轮失败份真读一次，冷却到 T0+10 分钟");
  clock.advance(3 * 60_000); // T0+3 分钟：别的进程把失败份的新读数写进快照（直接写文件模拟）
  const doc = JSON.parse(readFileSync(snapshotPath, "utf8"));
  doc.cells['["fake-source","scope:fail"]'] = okReading({ observedAt: iso(clock.now()) });
  writeFileSync(snapshotPath, JSON.stringify(doc));
  clock.advance(3 * 60_000); // T0+6 分钟：正常份到期，起轮
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:fail": 1, "scope:ok": 1 }, "起轮只真读了到期的正常份；失败份用别进程写的格，不真读");
  const answer = board.read();
  assert.equal(answer.subscriptions.find((s) => s.lanes.includes("f1")).observedAt, iso(T0 + 3 * 60_000), "失败份的订阅换成了别进程写的新读数");
  assert.equal(answer.readAt, iso(T0 + 3 * 60_000), "readAt 取最旧的观察时刻，不虚报");
  clock.advance(7 * 60_000 + 5_000); // T0+13 分钟过 5 秒：借来的格满 10 分钟（过了 9 分钟新鲜线）
  board.read();
  await board.idle();
  assert.deepEqual(reads, { "scope:fail": 2, "scope:ok": 1 }, "借来的格到期才真读失败份；正常份的读数还新鲜，不读");
});

test("全 no_source：仍是 10 分钟一轮，5 秒轮询不空转", async (t) => {
  const dir = tempSnapshotDir(t, "quota-board-nosource-");
  const clock = makeClock();
  let rounds = 0;
  const board = createQuotaBoard({
    registryPath: "x",
    readRegistryFn: async () => handleOf([["quiet", entry()]]),
    brandFor: () => "claude",
    collect: (input, overrides) => {
      rounds += 1;
      return collectLaneQuota(input, { ...overrides, readerFor: () => null }); // 后端没有额度能力 = no_source
    },
    now: clock.now,
    snapshotPath: join(dir, "snapshot.json"),
  });
  board.read();
  await board.idle();
  assert.equal(rounds, 1);
  for (let elapsed = 5_000; elapsed < 10 * 60_000; elapsed += 5_000) {
    clock.advance(5_000);
    board.read();
    await board.idle();
  }
  assert.equal(rounds, 1, "10 分钟内不起轮");
  clock.advance(5_000);
  board.read();
  await board.idle();
  assert.equal(rounds, 2, "满 10 分钟起下一轮");
});

test("没有可读车道（全被藏起）：仍是 10 分钟一轮，不空转", async () => {
  const clock = makeClock();
  const { board, calls } = makeBoard({ clock, entries: [["quiet", entry()]], hidden: ["quiet"] });
  board.read();
  await board.idle();
  assert.deepEqual(calls, [[]], "没有可读车道也照常起轮（读数是空的）");
  for (let elapsed = 5_000; elapsed < 10 * 60_000; elapsed += 5_000) {
    clock.advance(5_000);
    board.read();
    await board.idle();
  }
  assert.equal(calls.length, 1, "10 分钟内不起轮");
  clock.advance(5_000);
  board.read();
  await board.idle();
  assert.equal(calls.length, 2, "满 10 分钟起下一轮");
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

// ══ 本批新增：订阅的额度状态（quotaState）与服务端路线状态文件的紧张标记 ══

const REGEN_SEC = Math.floor((T0 + 3600_000) / 1000);
/** 滚动恢复类读数：周窗口没有重置时刻、带 nextRegen。 */
const regenReading = (used) => okReading({ windows: [w(10080, used, null, { percent: 5, at: REGEN_SEC })] });

test("quotaState：每个订阅带服务端算的状态词；read_failed=unknown；no_source 不进订阅", async () => {
  const { answer } = await settled({
    entries: [["sonnet", entry()], ["opus", entry()], ["kimi", entry()]],
    byLane: {
      sonnet: [okReading({ windows: [w(10080, 10, T0 + 3.5 * 86_400_000)] }), "K1"], // 剩 90、离重置 3.5 天：比值 1.8 > 1.2 → surplus
      opus: [failed, "K2"],
      kimi: [regenReading(85), "K3"], // 剩 15 ≤ 20 → tight
    },
    brands: { sonnet: "claude", opus: "claude", kimi: "kimi" },
  });
  assert.deepEqual(answer.subscriptions.map((s) => [s.brand, s.status, s.quotaState]), [
    ["claude", "read_failed", "unknown"],
    ["claude", "ok", "surplus"],
    ["kimi", "ok", "tight"],
  ]);
});

test("quotaState：routes.quota 的规则从注册表句柄进来（没写/routes() 抛错用缺省；watchBelowPct 不再生效）", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wao-quota-board-rules-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeStatePath = join(dir, "route-state.json"); // 隔离紧张标记文件，不碰默认状态文件
  const rulesHandle = {
    ...handleOf([["sonnet", entry()]]),
    routes: () => ({ routes: { purposes: {}, quota: { regen: { tightAtPct: 10 }, watchBelowPct: 1 }, notes: [] }, issues: [] }),
  };
  // 滚动恢复剩 15%：缺省 tightAtPct=20 → tight；句柄 tightAtPct=10 → normal；句柄夹带的 watchBelowPct 不影响规则。
  const reading = regenReading(85);
  const withRules = await settled({ byLane: { sonnet: [reading, "K"] }, handle: rulesHandle, routeStatePath });
  assert.equal(withRules.answer.subscriptions[0].quotaState, "normal", "routes.quota.regen 覆盖缺省线");
  const withoutRules = await settled({ byLane: { sonnet: [reading, "K"] }, routeStatePath });
  assert.equal(withoutRules.answer.subscriptions[0].quotaState, "tight", "没写 routes.quota 用缺省");
  // routes() 抛错不连累这一轮（防御注入对象）。
  const throwing = { ...handleOf([["sonnet", entry()]]), routes: () => { throw new Error("bad handle"); } };
  const defensive = await settled({ byLane: { sonnet: [reading, "K"] }, handle: throwing, routeStatePath });
  assert.equal(defensive.answer.subscriptions[0].quotaState, "tight", "routes() 抛错=缺省规则");
});

test("滚动恢复的紧张标记读写路线状态文件：变了才写、下一轮沿用、解除删键", async (t) => {
  // 路线状态路径注入仓库 scratch 槽下的独占目录（gitignore），用例结束即删；绝不碰真实文件。
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "quota-board-route-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeStatePath = join(dir, "route-state.json");
  let used = 85; // 剩 15 ≤ 20 → 紧张
  const first = makeBoard({ byLane: { sonnet: [() => regenReading(used), "K-regen"] }, routeStatePath });
  first.board.read();
  await first.board.idle();
  assert.equal(first.board.read().subscriptions[0].quotaState, "tight");
  const saved = JSON.parse(readFileSync(routeStatePath, "utf8"));
  assert.deepEqual(saved, { version: 1, rotation: {}, regenTight: { "K-regen": true } }, "标记随缓存键落盘");
  const fileBefore = readFileSync(routeStatePath, "utf8");
  // 恢复到中间段（剩 30，介于 20–40）：沿用落盘的紧张标记 → 还是 tight；标记没变不写盘。
  used = 70;
  const second = makeBoard({ byLane: { sonnet: [() => regenReading(used), "K-regen"] }, routeStatePath });
  second.board.read();
  await second.board.idle();
  assert.equal(second.board.read().subscriptions[0].quotaState, "tight", "中间段沿用落盘的紧张标记");
  assert.equal(readFileSync(routeStatePath, "utf8"), fileBefore, "沿用不写盘");
  // 恢复到 ≥40：解除并删键。
  used = 50;
  const third = makeBoard({ byLane: { sonnet: [() => regenReading(used), "K-regen"] }, routeStatePath });
  third.board.read();
  await third.board.idle();
  assert.equal(third.board.read().subscriptions[0].quotaState, "normal");
  assert.deepEqual(JSON.parse(readFileSync(routeStatePath, "utf8")).regenTight, {}, "解除即删键");
});

test("没有滚动恢复类订阅时不碰路线状态文件（路径上文件始终不存在）", async (t) => {
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "quota-board-route-state-skip-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeStatePath = join(dir, "route-state.json");
  const { board } = makeBoard({
    byLane: { sonnet: [okReading({ windows: [w(10080, 10, T0 + 3.5 * 86_400_000)] }), "K"] },
    routeStatePath,
  });
  board.read();
  await board.idle();
  assert.equal(existsSync(routeStatePath), false, "订阅类路线不读写路线状态文件");
});

test("quotaState 成员传播：多条车道共用同一个滚动恢复缓存键 → 合并格带上状态词；另一键的格各带各的", async (t) => {
  const { answer } = await settled({
    entries: [["a1", entry()], ["a2", entry()], ["b1", entry()]],
    byLane: {
      a1: [regenReading(85), "K-shared"], // 同键合并一格；滚动恢复 tight
      a2: [regenReading(85), "K-shared"],
      b1: [regenReading(85), "K-other"], // 另一格同样 tight
    },
    brands: { a1: "claude", a2: "claude", b1: "codex" },
  });
  assert.deepEqual(answer.subscriptions.map((s) => [s.lanes, s.quotaState]), [
    [["a1", "a2"], "tight"], // 合并格：状态词代表共用份额度的全部成员（statesFor 对 members 逐条赋值）
    [["b1"], "tight"],
  ]);
});

// ── 续修第三轮：tight 的订阅只有判定窗口带 behind；其余窗口/状态不带 ──────────

const toSec = (ms) => Math.floor(ms / 1000); // 读数窗口的 resetsAt 单位是 Unix 秒
const DAY = 86_400_000;

test("behind/used/low/stopped：比值紧张标 behind、底线紧张标 low；used 按原始 ≥100%；余额按停用线", async () => {
  const { answer } = await settled({
    entries: [["tightLane", entry()], ["normalLane", entry()], ["rollingLane", entry()], ["shortLane", entry()], ["floorLongLane", entry()], ["edgeLane", entry()], ["usedLane", entry()]],
    byLane: {
      // 比值紧张：5 小时剩 50% 不紧张；周剩 50%、离重置 5 天 → 比值 0.7 <0.8，判定窗口是周窗口（下标 1）。
      tightLane: [okReading({ windows: [w(300, 50, T0 + 2 * 3600_000), w(10080, 50, T0 + 5 * DAY)] }), "K1"],
      // normal：无任何标记。
      normalLane: [okReading({ windows: [w(300, 20, T0 + 2 * 3600_000), w(10080, 10, T0 + 6.9 * DAY)] }), "K2"],
      // 滚动恢复类 tight：判定窗口 resetsAt=null、nextRegen 在场 → behind/low 都不带。
      rollingLane: [okReading({ windows: [w(10080, 85, null, { percent: 5, at: toSec(T0 + 3600_000) })] }), "K3"],
      // 5 小时 20% 底线紧张：带 low，不带 behind。
      shortLane: [okReading({ windows: [w(300, 95, T0 + 3600_000)] }), "K4"],
      // 周 5% 底线紧张（比值 1.68 ≥0.8）：带 low，不带 behind。
      floorLongLane: [okReading({ windows: [w(10080, 97, T0 + 3 * 3600_000)] }), "K7"],
      // 99.6%：原始 <100 → 不带 used；余额低于停用线（¥5 < 缺省 ¥10）→ 余额带 stopped。
      edgeLane: [okReading({ windows: [w(10080, 99.6, T0 + 3.5 * DAY)], balances: [{ currency: "CNY", total: 5 }] }), "K5"],
      // 窗口用到 100% → exhausted 且该窗口带 used（与 tight 的 behind/low 互斥：exhausted 判在 tight 前）。
      usedLane: [okReading({ windows: [w(300, 100, T0 + 2 * 3600_000)] }), "K6"],
    },
    brands: { tightLane: "claude", normalLane: "claude", rollingLane: "kimi", shortLane: "codex", floorLongLane: "glm", edgeLane: "deepseek", usedLane: "codex" },
  });
  const byLane = Object.fromEntries(answer.subscriptions.map((s) => [s.lanes[0], s]));
  assert.deepEqual(byLane.tightLane.quotaState, "tight");
  assert.deepEqual(byLane.tightLane.windows.map((w) => [w.windowMins, w.behind ?? null, w.low ?? null, w.used ?? null]), [
    [300, null, null, null], [10080, true, null, null],
  ], "比值紧张 behind 按下标标在判定窗口（10080）且不标 low；300min 不带标记");
  assert.deepEqual(byLane.usedLane.quotaState, "exhausted");
  assert.deepEqual(byLane.usedLane.windows.map((w) => [w.windowMins, w.used ?? null, w.behind ?? null]), [
    [300, true, null],
  ], "窗口用到 100% 带 used；exhausted 不标 behind");
  assert.deepEqual(byLane.normalLane.quotaState, "normal");
  assert.ok(byLane.normalLane.windows.every((w) => w.behind === undefined && w.used === undefined && w.low === undefined), "normal 无任何标记");
  assert.deepEqual(byLane.rollingLane.quotaState, "tight");
  assert.ok(byLane.rollingLane.windows.every((w) => w.behind === undefined && w.low === undefined), "滚动恢复类紧张两个标记都不带（页面按 regen+tight 整条画橙）");
  assert.deepEqual(byLane.shortLane.quotaState, "tight");
  assert.deepEqual(byLane.shortLane.windows.map((w) => [w.windowMins, w.behind ?? null, w.low ?? null]), [[300, null, true]],
    "5 小时 20% 底线紧张带 low、不带 behind");
  assert.deepEqual(byLane.floorLongLane.quotaState, "tight");
  assert.deepEqual(byLane.floorLongLane.windows.map((w) => [w.windowMins, w.behind ?? null, w.low ?? null]), [[10080, null, true]],
    "长档 5% 底线紧张带 low、不带 behind");
  assert.deepEqual(byLane.edgeLane.quotaState, "exhausted", "余额低于停用线 → exhausted");
  assert.deepEqual(byLane.edgeLane.windows.map((w) => [w.windowMins, w.used ?? null]), [[10080, null]],
    "99.6% 不带 used（原始数 <100，取整后的剩余不参与）");
  assert.deepEqual(byLane.edgeLane.balances, [{ currency: "CNY", total: 5, stopped: true }], "余额行带 stopped");
});

test("看板标记：周富余但 5 小时剩 19% → 整格 tight，只有 5 小时判定窗口带 low（周不带 surplus/behind）", async () => {
  const { answer } = await settled({
    entries: [["k1", entry()]],
    byLane: {
      k1: [okReading({ windows: [w(10080, 20, T0 + 1 * DAY), w(300, 81, T0 + 2 * 3600_000)] }), "K-low"],
    },
    brands: { k1: "claude" },
  });
  const sub = answer.subscriptions[0];
  assert.equal(sub.quotaState, "tight");
  assert.deepEqual(sub.windows, [
    { windowMins: 300, leftPercent: 19, resetsAt: new Date(T0 + 2 * 3600_000).toISOString(), regen: false, low: true },
    { windowMins: 10080, leftPercent: 80, resetsAt: new Date(T0 + 1 * DAY).toISOString(), regen: false },
  ]);
});

test("surplus：判定窗口带 surplus 标记（订阅类与滚动恢复类）；非判定窗口与正常/紧张不带", async () => {
  const { answer } = await settled({
    entries: [["sub", entry()], ["rolling", entry()], ["plain", entry()]],
    byLane: {
      // 订阅类 surplus：判定窗口是周窗口（下标 1）；5 小时窗口不带。
      sub: [okReading({ windows: [w(300, 10, T0 + 2 * 3600_000), w(10080, 2, T0 + 2.5 * DAY)] }), "K1"],
      // 滚动恢复类 surplus：判定窗口（唯一恢复窗口）带 surplus。
      rolling: [okReading({ windows: [w(10080, 15, null, { percent: 5, at: toSec(T0 + 3600_000) })] }), "K2"],
      // 正常：无标记。
      plain: [okReading({ windows: [w(10080, 10, T0 + 6.9 * DAY)] }), "K3"],
    },
    brands: { sub: "claude", rolling: "kimi", plain: "glm" },
  });
  const byLane = Object.fromEntries(answer.subscriptions.map((s) => [s.lanes[0], s]));
  assert.equal(byLane.sub.quotaState, "surplus");
  assert.deepEqual(byLane.sub.windows.map((w) => [w.windowMins, w.surplus ?? null]), [[300, null], [10080, true]],
    "surplus 标在判定窗口（按下标对回排序后的窗口），其余窗口不带");
  assert.equal(byLane.rolling.quotaState, "surplus");
  assert.deepEqual(byLane.rolling.windows.map((w) => [w.windowMins, w.surplus ?? null]), [[10080, true]],
    "滚动恢复类 surplus 的判定窗口也带 surplus");
  assert.equal(byLane.plain.quotaState, "normal");
  assert.ok(byLane.plain.windows.every((w) => w.surplus === undefined), "normal 不带 surplus");
  // tight / exhausted 不带 surplus（既有状态各走自己的标记）。
  assert.ok(byLane.sub.windows.every((w) => w.behind === undefined && w.low === undefined),
    "surplus 不走 tight 的 behind/low 标记");
});

test("锁时钟：冻住的观察时钟下，路线状态锁被占且未过期 → 一轮读取在上限内返回且不写盘（lockClock 参数）", async (t) => {
  // 路线状态路径注入仓库 scratch 槽下的独占目录（gitignore），用例结束即删。
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "quota-board-lock-clock-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const routeStatePath = join(dir, "route-state.json");
  // 活锁：别人刚盖戳、未过期。观察时钟冻住在 T0——锁时钟用真实 Date.now（缺省）。
  const lockPath = join(dir, "route-state.lock");
  writeFileSync(lockPath, JSON.stringify({ holder: "someone-else", at: Date.now() }));
  const clock = makeClock();
  const { board } = makeBoard({ byLane: { sonnet: [() => regenReading(85), "K-regen"] }, routeStatePath, clock });
  const started = Date.now();
  board.read();
  await board.idle();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 10_000, `一轮读取在上限内返回（实际 ${elapsed}ms；锁时钟错用冻住的 now 会挂死）`);
  assert.equal(board.read().subscriptions[0].quotaState, "tight", "状态照常算（第一遍无标记也判紧张）");
  assert.equal(existsSync(routeStatePath), false, "没拿到锁：不写盘");
  assert.deepEqual(JSON.parse(readFileSync(lockPath, "utf8")), { holder: "someone-else", at: JSON.parse(readFileSync(lockPath, "utf8")).at }, "别人的锁原样保留");
});

// ── 344 批续修：品牌显示名表（一屏额度表的唯一出处；命令层不另写一份）────────

test("QUOTA_BRAND_LABELS：键与 QUOTA_BRANDS 同一闭集，显示名一一对应", () => {
  assert.deepEqual(Object.keys(QUOTA_BRAND_LABELS), [...QUOTA_BRANDS], "键集与品牌闭集全等（顺序也一致）");
  assert.deepEqual(QUOTA_BRAND_LABELS, {
    claude: "Claude", codex: "Codex", deepseek: "DeepSeek", synthetic: "Synthetic",
    glm: "GLM", kimi: "Kimi", antigravity: "Antigravity", minimax: "MiniMax",
  }, "显示名逐字钉住（文案一改测试即红）");
});
