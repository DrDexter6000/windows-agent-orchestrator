// src/application/quotaBoard.js
//
// 看板"车道"页的额度服务（GET /api/quota）：生效、没被个人设定暂停、也没被
// hideOnDashboard 藏掉的车道各读一次额度，读的是同一份（collectLaneQuota 的缓存键相同）
// 就合并成一格订阅。
//
// 没有定时器：请求进来先用手上的结果应答；从没读过、或距上次读取**开始**满 10 分钟（手动刷新
// 满 30 秒），就在后台起一次。没有页面开着就不读。读数走全机共用的快照 store
// （quotaSnapshot.js）：常规一轮不 force——10 分钟内别的进程真读过就直接用文件里的；
// 手动刷新那一轮 force，跳过快照一定真读。应答只有下面投影挑出的字段，没有错误原文。
// readAt 是本轮各订阅读数 observedAt 里最早的（读的是文件里的旧格时不虚报新鲜）；
// 没有读数时记开始读的时刻。

import { normalizeAgent, readRegistry } from "../registry.js";
import { quotaBrandFor } from "../backends/factory.js";
import { collectLaneQuota } from "./laneQuota.js";
import { createQuotaSnapshotStore, QUOTA_SNAPSHOT_TTL_MS } from "./quotaSnapshot.js";

/** 品牌闭集，也是订阅的排列顺序；页面 v2/brands.js 按这些键取 logo。 */
export const QUOTA_BRANDS = Object.freeze([
  "claude", "codex", "deepseek", "synthetic", "glm", "kimi", "antigravity", "minimax",
]);

/** 还没读过、或没有配置注册表时的应答。 */
export const EMPTY_QUOTA_BOARD = Object.freeze({
  refreshing: false, readAt: null, subscriptions: Object.freeze([]), laneBrands: Object.freeze({}),
  hiddenLanes: Object.freeze([]),
});

export const QUOTA_BOARD_MIN_INTERVAL_MS = QUOTA_SNAPSHOT_TTL_MS;
export const QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS = 30_000;

/** 主额度项（没有名字的那一项；都有名字取第一项）的窗口，短的在前、长度未知的在最后。 */
function windowsOf({ limits }) {
  const main = limits.find((limit) => limit.limitName === null) ?? limits[0];
  return [...main?.windows ?? []]
    .sort((a, b) => (a.windowMins ?? Number.MAX_SAFE_INTEGER) - (b.windowMins ?? Number.MAX_SAFE_INTEGER))
    .map((w) => ({
      windowMins: w.windowMins,
      leftPercent: Math.min(100, Math.max(0, Math.round((100 - w.usedPercent) * 10) / 10)),
      resetsAt: w.resetsAt === null ? null : new Date(w.resetsAt * 1000).toJSON(), // 表示不了的时刻给 null
      regen: w.nextRegen !== null, // 逐步回补：没有整份重置的时刻
    }));
}

/** 一轮读数 → 订阅。没有数据源的车道不进来；没有缓存键的车道各自一格。格内按车道表顺序。 */
export function projectSubscriptions({ lanes, readings, cacheKeys, laneBrands }) {
  const groups = new Map();
  for (const { id } of lanes) {
    const reading = readings.get(id);
    if (!reading || reading.status === "no_source") continue;
    const key = cacheKeys.get(id) ?? { id };
    if (groups.has(key)) groups.get(key).lanes.push(id);
    else groups.set(key, { lanes: [id], reading });
  }
  const rank = ({ brand }) => (brand === null ? QUOTA_BRANDS.length : QUOTA_BRANDS.indexOf(brand));
  return [...groups.values()]
    .map(({ lanes: ids, reading }) => ({
      brand: laneBrands[ids[0]] ?? null,
      lanes: ids,
      status: reading.status,
      observedAt: reading.observedAt, // 本格自己的读数时刻：额度用尽标记的过时判定按它，页面"读于"仍用全局 readAt
      windows: windowsOf(reading),
      balances: reading.balances.map(({ currency, total }) => ({ currency, total })),
    }))
    .sort((a, b) => rank(a) - rank(b) || (a.lanes[0] < b.lanes[0] ? -1 : 1));
}

/**
 * 本轮的 readAt：各订阅读数 observedAt 里最早的——常规一轮吃到快照里的旧格时，页面
 * 的"读于"不比数据实际观察到的时刻新。没有读数（全 no_source / 没有可读车道）记
 * 开始读的时刻。只统计进订阅的读数（no_source 不进订阅）。
 */
function readAtOf(readings, startedAtMs) {
  const observed = [];
  for (const reading of readings?.values() ?? []) {
    if (!reading || reading.status === "no_source") continue;
    const ms = Date.parse(reading.observedAt);
    if (Number.isFinite(ms)) observed.push(ms);
  }
  return new Date(observed.length > 0 ? Math.min(...observed) : startedAtMs).toISOString();
}

/** 注册表句柄 → 要读的车道、它们的条目，以及名册里每条车道的品牌（认不出 = null；停用、暂停、藏起的也算：历史里还有它们）。 */
function lanesOf(handle, brandFor) {
  const holds = handle.dispatchHolds();
  const hidden = handle.dashboardHiddenLanes();
  const lanes = [];
  const agents = {};
  const laneBrands = {};
  const mark = (id, agent) => {
    const brand = brandFor(agent);
    laneBrands[id] = QUOTA_BRANDS.includes(brand) ? brand : laneBrands[id] ?? null;
  };
  for (const row of handle.lanesDoc?.lanes ?? []) mark(row.id, row);
  for (const [id, raw] of handle.effectiveEntries()) {
    let agent;
    try { agent = normalizeAgent(id, raw); } catch { continue; } // 坏条目 = 没有这条车道
    mark(id, agent);
    if (Object.hasOwn(holds, id) || hidden.has(id)) continue; // 暂停或被藏起：不读额度、不出卡片（logo 已记）
    lanes.push({ id, wiring: "wired" });
    agents[id] = agent;
  }
  return { lanes, agents, laneBrands, hiddenLanes: [...hidden].sort() };
}

/**
 * @param {object} opts registryPath（每次读取前重新读）；其余都是测试缝（snapshotPath
 *   给快照 store 注入临时路径，测试绝不碰真实快照文件）
 * @returns {{ read(query?: {refresh?: boolean}): object, peek(): object, idle(): Promise<void>, close(): void }}
 *   read 立刻给手上的结果（需要时顺手起一轮）；peek 只给手上的结果、绝不起读取；
 *   idle 等在途的一轮；close 之后不再起新读取，在途的不等
 */
export function createQuotaBoard({
  registryPath, readRegistryFn = readRegistry, brandFor = quotaBrandFor, collect = collectLaneQuota, now = Date.now,
  snapshotPath,
}) {
  // 全机共用的快照 store：常规一轮不 force（别的进程 10 分钟内读过就用文件），手动
  // 刷新那轮 force；同轮里同键的读取由 store 在途合并。
  const store = createQuotaSnapshotStore({ path: snapshotPath, now });
  let board = EMPTY_QUOTA_BOARD;
  let startedAt = -Infinity;
  let inflight = null;
  let closed = false;

  async function round(force) {
    const startedAtMs = now();
    try {
      const { lanes, agents, laneBrands, hiddenLanes } = lanesOf(await readRegistryFn(registryPath), brandFor);
      board = { ...board, laneBrands, hiddenLanes }; // logo 不等额度读完
      const { readings, cacheKeys } = await collect({ lanes, agents }, { cache: store, now, force });
      board = {
        laneBrands, hiddenLanes,
        readAt: readAtOf(readings, startedAtMs),
        subscriptions: projectSubscriptions({ lanes, readings, cacheKeys, laneBrands }),
      };
    } catch {
      // 这一轮没读成（多半是注册表正在被改写）：留着上次的结果和时间；照常轮询的从这一轮开始算 30 秒后再试，手动刷新随时可以。
      startedAt += QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS - QUOTA_BOARD_MIN_INTERVAL_MS;
    }
  }

  return {
    read({ refresh = false } = {}) {
      const wait = refresh ? QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS : QUOTA_BOARD_MIN_INTERVAL_MS;
      if (!closed && inflight === null && now() - startedAt >= wait) {
        startedAt = now();
        inflight = round(refresh === true).finally(() => { inflight = null; });
      }
      return { ...board, refreshing: inflight !== null };
    },
    // 只看不读：手上的结果原样给出，绝不因这次调用起一轮读取（/api/period 用——
    // 一个统计请求不该碰得起额度读取）。形状与 read 的返回一致。
    peek() {
      return { ...board, refreshing: inflight !== null };
    },
    idle: async () => { await inflight; },
    close() { closed = true; },
  };
}
