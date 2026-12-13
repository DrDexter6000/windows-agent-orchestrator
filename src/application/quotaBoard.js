// src/application/quotaBoard.js
//
// 看板"车道"页的额度服务（GET /api/quota 的数据面）：注册表里生效、没被个人设定
// 暂停的车道各读一次额度，读取同一份（collectLaneQuota 的缓存键相同）的合并成一
// 格订阅。运行时差异留在后端——品牌经 factory 的 quotaBrandFor 能力查询拿（HTTP
// 来源的品牌声明在 httpQuota.js 的 SOURCES 表里，CLI 后端各自 brandOf 给出），本
// 模块只认品牌闭集，不按运行时名分支。
//
// 刷新门（没有定时器——没有页面开着就没有请求，也就不读）：请求进来立刻用手上的
// 结果应答；从没读过、或上次读取**开始**距今满 minIntervalMs（缺省 10 分钟；
// refresh=1 满 refreshMinIntervalMs，缺省 30 秒）就在后台起一次读取（应答
// refreshing:true）。同时只有一次读取在途。读取自身的进程内缓存用 ttlMs:0 的一
// 份——laneQuota 的 5 分钟缓存会挡住手动刷新；ttl 0 时结算即删、同键并发的读取
// 在结算前共用一个 Promise（在途合并仍成立）。
//
// 本模块从不因读额度而抛出：注册表读不出/条目坏 = 没有车道；读取失败是读数的一
// 种（quotaRead.js 闭集）；close() 之后的 read 只应答手上的结果，不再起新读取，
// 在途的那一轮不等（读取自带 15 秒上限）。应答里没有错误原文、路径、地址、key
// ——读数形状是闭集，投影只挑合同里的字段。

import { normalizeAgent, readRegistry } from "../registry.js";
import { quotaBrandFor } from "../backends/factory.js";
import { collectLaneQuota, createQuotaCache } from "./laneQuota.js";

/**
 * 品牌闭集与订阅排序的合同顺序（唯一出处；页面 v2/brands.js 的键是它的投影）。
 * 认不出的品牌一律读作 null（订阅里给 null，laneBrands 不收）。
 */
export const QUOTA_BRANDS = Object.freeze([
  "claude", "codex", "deepseek", "synthetic", "glm", "kimi", "antigravity", "minimax",
]);

/** 还没读过 / 没有配置注册表时的应答（三者都空，不读）。 */
export const EMPTY_QUOTA_BOARD = Object.freeze({
  refreshing: false,
  readAt: null,
  subscriptions: Object.freeze([]),
  laneBrands: Object.freeze({}),
});

/** 刷新门：无 refresh 请求的读取间隔下限（上次读取开始起算）。 */
export const QUOTA_BOARD_MIN_INTERVAL_MS = 10 * 60_000;
/** refresh=1 的读取间隔下限（上次读取开始起算）。 */
export const QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS = 30_000;

const brandRank = (brand) => {
  const at = QUOTA_BRANDS.indexOf(brand);
  return at === -1 ? QUOTA_BRANDS.length : at;
};

const brandValue = (brands, laneId) => {
  const brand = brands instanceof Map ? brands.get(laneId) : undefined;
  return QUOTA_BRANDS.includes(brand) ? brand : null;
};

/** leftPercent = 100 − usedPercent，一位小数、夹在 0..100。 */
function leftPercentOf(usedPercent) {
  const left = Math.round((100 - Number(usedPercent)) * 10) / 10;
  return Math.min(100, Math.max(0, left));
}

/** Unix 秒 → ISO；Date 表示不了的值如实给 null（一个坏时刻不毁整格订阅）。 */
function isoFromUnixSec(sec) {
  const ms = Number(sec) * 1000;
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? new Date(ms).toISOString() : null;
}

/**
 * 订阅格的窗口投影：只取主额度项（limitName 为 null 的那一项；都有名字取第一项），
 * 按窗口长度升序（长度未知殿后）；regen = 有 nextRegen（逐步回补、没有重置时刻）。
 */
function windowsOf(reading) {
  const limits = Array.isArray(reading.limits) ? reading.limits : [];
  const main = limits.find((limit) => limit?.limitName === null) ?? limits[0] ?? null;
  const windows = Array.isArray(main?.windows) ? [...main.windows] : [];
  windows.sort((a, b) => (a.windowMins === null ? 1 : 0) - (b.windowMins === null ? 1 : 0)
    || (a.windowMins ?? 0) - (b.windowMins ?? 0));
  return windows.map((w) => ({
    windowMins: w.windowMins ?? null,
    leftPercent: leftPercentOf(w.usedPercent),
    resetsAt: w.resetsAt === null || w.resetsAt === undefined ? null : isoFromUnixSec(w.resetsAt),
    regen: w.nextRegen !== null && w.nextRegen !== undefined,
  }));
}

/** 订阅格的余额投影：闭集的两键原样过白名单。 */
function balancesOf(reading) {
  const rows = Array.isArray(reading.balances) ? reading.balances : [];
  return rows.map((row) => ({ currency: row?.currency, total: row?.total }));
}

/**
 * 一轮读取的订阅投影（纯函数）。no_source（与读数缺失的防御兜底）的车道不进
 * subscriptions；cacheKeys 相同 = 读取的是同一份，合并成一格；没有缓存键的车道
 * 各自一格。订阅顺序 = 品牌闭集顺序（认不出的殿后），同品牌按首条车道 id；格内
 * 车道按车道表顺序。laneBrands 收每条选中车道的闭集内品牌（no_source 的车道也
 * 在——它只是没有读数，不是没有身份）。
 */
export function projectQuotaBoard({ lanes, readings, cacheKeys, brands, readAt }) {
  const laneList = Array.isArray(lanes) ? lanes : [];
  const groups = new Map();
  for (const lane of laneList) {
    const id = lane?.id;
    if (typeof id !== "string") continue;
    const reading = readings instanceof Map ? readings.get(id) : undefined;
    const status = reading?.status;
    if (status !== "ok" && status !== "read_failed") continue;
    const key = cacheKeys instanceof Map ? cacheKeys.get(id) : undefined;
    const groupKey = typeof key === "string" && key.length > 0 ? key : { lane: id };
    const group = groups.get(groupKey);
    if (group) {
      if (!group.lanes.includes(id)) group.lanes.push(id);
    } else {
      groups.set(groupKey, { lanes: [id], reading });
    }
  }
  const subscriptions = [...groups.values()].map((group) => ({
    brand: brandValue(brands, group.lanes[0]),
    lanes: group.lanes,
    status: group.reading.status,
    windows: windowsOf(group.reading),
    balances: balancesOf(group.reading),
  }));
  subscriptions.sort((a, b) => brandRank(a.brand) - brandRank(b.brand)
    || (a.lanes[0] < b.lanes[0] ? -1 : a.lanes[0] > b.lanes[0] ? 1 : 0));
  const laneBrands = {};
  for (const lane of laneList) {
    const id = lane?.id;
    if (typeof id !== "string") continue;
    const brand = brandValue(brands, id);
    if (brand !== null) laneBrands[id] = brand;
  }
  return { readAt: readAt ?? null, subscriptions, laneBrands };
}

/**
 * 看板额度服务。全部 IO 都有注入缝（测试不起真命令、不联网、不读真实注册表）。
 *
 * @param {object} [opts]
 * @param {string} [opts.registryPath] 注册表路径（每次读取前重新读）
 * @param {Function} [opts.readRegistryFn] 注册表读取缝（缺省 readRegistry；路径同上）
 * @param {Function} [opts.brandFor] 品牌能力缝（缺省 factory 的 quotaBrandFor）
 * @param {Function} [opts.collect] 额度读取缝（缺省 collectLaneQuota；第二参收
 *   { cache, now } 的 override）
 * @param {object} [opts.cache] 额度缓存（缺省本服务自己的 createQuotaCache({ttlMs:0})）
 * @param {() => number} [opts.now] 时钟（毫秒；测试拨钟驱动刷新门）
 * @param {number} [opts.minIntervalMs] 无 refresh 请求的读取间隔下限
 * @param {number} [opts.refreshMinIntervalMs] refresh=1 的读取间隔下限
 * @returns {{ read(query?): Promise<object>, idle(): Promise<void>, close: Function }}
 *   read({refresh}) — 立即落定：手上的结果 + 此刻是否有一轮在途；
 *   idle() — 等在途的一轮结束（没有在途就立即落定；从不拒绝）；
 *   close() — 之后不再起新读取（幂等）。
 */
export function createQuotaBoard({
  registryPath,
  readRegistryFn = readRegistry,
  brandFor = quotaBrandFor,
  collect = collectLaneQuota,
  cache,
  now = Date.now,
  minIntervalMs = QUOTA_BOARD_MIN_INTERVAL_MS,
  refreshMinIntervalMs = QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS,
} = {}) {
  const quotaCache = cache ?? createQuotaCache({ ttlMs: 0, now });
  let readAt = null;
  let subscriptions = EMPTY_QUOTA_BOARD.subscriptions;
  let laneBrands = EMPTY_QUOTA_BOARD.laneBrands;
  let startedAt = null; // 上一次读取的开始时刻（刷新门按开始算，与完成无关）
  let inflight = null;
  let closed = false;

  /** 时钟只读不抛：读不出的时刻让刷新门保持关闭（fail-closed，不猜）。 */
  const clockMs = () => {
    try {
      const at = now();
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  };

  const payload = () => ({ refreshing: inflight !== null, readAt, subscriptions, laneBrands });

  /** 注册表里生效、没被个人设定暂停的车道（条目坏 = 没有车道）。 */
  function lanesOf(handle) {
    const lanes = [];
    const agents = {};
    if (!handle) return { lanes, agents };
    let holds = {};
    try {
      holds = typeof handle.dispatchHolds === "function" ? handle.dispatchHolds() ?? {} : {};
    } catch {
      holds = {};
    }
    let entries = [];
    try {
      entries = typeof handle.effectiveEntries === "function" ? handle.effectiveEntries() ?? [] : [];
    } catch {
      entries = [];
    }
    for (const [id, raw] of entries) {
      if (typeof id !== "string") continue;
      // 个人设定暂停派发的车道不读（dispatchHolds 是注册表句柄的现有读取面）。
      if (Object.prototype.hasOwnProperty.call(holds, id)) continue;
      let agent = null;
      try {
        agent = normalizeAgent(id, raw);
      } catch {
        agent = null;
      }
      if (agent === null) continue;
      lanes.push({ id, wiring: "wired" });
      agents[id] = agent;
    }
    return { lanes, agents };
  }

  /** 一轮读取：注册表重读 → 选车道 → 品牌与额度 → 合并投影。从不抛出。 */
  async function round() {
    try {
      let handle = null;
      try {
        handle = await readRegistryFn(registryPath);
      } catch {
        handle = null; // 注册表坏了当没有车道，不抛
      }
      const { lanes, agents } = lanesOf(handle);
      // 品牌：每条选中车道都要给得出（没有数据源、读失败也一样）。
      const brands = new Map();
      for (const lane of lanes) {
        let brand = null;
        try {
          brand = brandFor(agents[lane.id]);
        } catch {
          brand = null;
        }
        brands.set(lane.id, brand);
      }
      let readings = new Map();
      let cacheKeys = new Map();
      // 没有车道（注册表坏 / 全部暂停）就不起读取面。
      if (lanes.length > 0) {
        try {
          const collected = await collect({ lanes, agents }, { cache: quotaCache, now });
          if (collected?.readings instanceof Map) readings = collected.readings;
          if (collected?.cacheKeys instanceof Map) cacheKeys = collected.cacheKeys;
        } catch {
          // collectLaneQuota 的合同是从不抛出；万一抛了，这轮按空读数收口。
        }
      }
      const at = clockMs();
      const board = projectQuotaBoard({
        lanes, readings, cacheKeys, brands,
        readAt: at === null ? null : new Date(at).toISOString(),
      });
      readAt = board.readAt;
      subscriptions = board.subscriptions;
      laneBrands = board.laneBrands;
    } catch {
      // 本模块的合同：一轮的任何意外都不上抛、不连累下一次应答（手上的结果原样保留）。
    }
  }

  return {
    read(query = {}) {
      if (!closed) {
        const at = clockMs();
        const refresh = query?.refresh === true;
        const due = at !== null
          && (startedAt === null
            || at - startedAt >= (refresh ? refreshMinIntervalMs : minIntervalMs));
        if (due && inflight === null) {
          startedAt = at;
          const pending = round();
          inflight = pending;
          // 落定后摘掉在途标记（round 的合同是从不拒绝；拒收分支只是防御）。
          pending.then(() => {
            if (inflight === pending) inflight = null;
          }, () => {
            if (inflight === pending) inflight = null;
          });
        }
      }
      return Promise.resolve(payload());
    },
    idle() {
      return inflight === null ? Promise.resolve() : inflight.then(() => {}, () => {});
    },
    close() {
      closed = true;
    },
  };
}
