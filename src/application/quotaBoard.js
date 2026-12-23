// src/application/quotaBoard.js
//
// 看板"车道"页的额度服务（GET /api/quota）：生效、没被个人设定暂停、也没被
// hideOnDashboard 藏掉的车道各读一次额度，读的是同一份（collectLaneQuota 的缓存键相同）
// 就合并成一格订阅。
//
// 没有定时器：请求进来先用手上的结果应答；从没读过、或手上读数里最旧那份满 10 分钟
// （手动刷新满 30 秒，按上一轮开始算），就在后台起一次；整轮没读成 30 秒后再试，手动
// 刷新随时可以。没有页面开着就不读。常规一轮只重读到期的几份：看板自己的快照 store 用
// 略短的 9 分钟新鲜线（QUOTA_BOARD_SNAPSHOT_TTL_MS，由 10 分钟推出）——observedAt 前后
// 只差几秒的几份在同一轮里一起到期，一轮重读，不连着起好几轮小读取。真读失败的那份记
// 10 分钟冷却（从这次尝试算）：它很旧的 observedAt 不起轮，别的份到期的轮也不顺带提前
// 重读它；冷却期快照里被别的进程写进的新鲜读数照常借用。读数走全机共用的快照 store
// （quotaSnapshot.js）：常规一轮不 force——新鲜线内别的进程真读过就直接用文件里的；
// 手动刷新那一轮 force，跳过快照一定真读。应答只有下面投影挑出的字段，没有错误原文。
// readAt 是本轮各订阅读数 observedAt 里最早的（读的是文件里的旧格时不虚报新鲜）；
// 没有读数时记开始读的时刻。
//
// 额度状态（本批新增）：每个订阅在服务端算一个 quotaState（quotaState.js 的闭集词：
// surplus/normal/tight/exhausted/unknown/untracked），随订阅发给页面——页面只看
// 这个词标黄，不再自己按 20%/¥5 的写死线判。规则读注册表 routes.quota（没写或
// 写坏了用 quotaState 的缺省）。滚动恢复类的"紧张"标记跨轮沿用：读路线状态文件
// （routeState.js，按额度缓存键），只在标记变化时写回——和快照同一个"缓存不能丢
// 别人格"的纪律。路线状态文件只在真有滚动恢复类订阅时才读/写。

import { resolve } from "node:path";
import { normalizeAgent, readRegistry } from "../registry.js";
import { stoppedBalanceFlags } from "./quotaState.js";
import { quotaBrandFor } from "../backends/factory.js";
import { collectLaneQuota } from "./laneQuota.js";
import { computeQuotaState } from "./quotaState.js";
import { createQuotaSnapshotStore, QUOTA_SNAPSHOT_TTL_MS } from "./quotaSnapshot.js";
import { defaultRouteStatePath, readRouteState, updateRegenTight } from "./routeState.js";

/** 品牌闭集，也是订阅的排列顺序；页面 v2/brands.js 按这些键取 logo。 */
export const QUOTA_BRANDS = Object.freeze([
  "claude", "codex", "deepseek", "synthetic", "glm", "kimi", "antigravity", "minimax",
]);

/** 品牌的显示名（344 批续修：一屏额度表的"额度池"列从这里取，唯一一处——命令层
 *  不另写一份；键=QUOTA_BRANDS 同一闭集）。闭集外的品牌词原样显示（不猜）。 */
export const QUOTA_BRAND_LABELS = Object.freeze({
  claude: "Claude",
  codex: "Codex",
  deepseek: "DeepSeek",
  synthetic: "Synthetic",
  glm: "GLM",
  kimi: "Kimi",
  antigravity: "Antigravity",
  minimax: "MiniMax",
});

/** 还没读过、或没有配置注册表时的应答。 */
export const EMPTY_QUOTA_BOARD = Object.freeze({
  refreshing: false, readAt: null, subscriptions: Object.freeze([]), laneBrands: Object.freeze({}),
  hiddenLanes: Object.freeze([]),
});

/** 手上最旧读数满这 10 分钟就起下一轮常规读取（不按上一轮开始算）；没有可读键时按它
 *  一轮；真读失败的那份从尝试起隔它才再真读。手动刷新的门是 30 秒（按上一轮开始算）。 */
export const QUOTA_BOARD_MIN_INTERVAL_MS = QUOTA_SNAPSHOT_TTL_MS;
export const QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS = 30_000;
/** 看板自己的快照 store 新鲜线：比全机缺省略短 1 分钟（由 10 分钟推出）。observedAt
 *  前后只差几秒的几份在同一轮里一起到期，一轮重读，不连着起好几轮小读取。快照 store
 *  的缺省 10 分钟（quotaSnapshot.js）与 Lead 侧 30 分钟（laneQuota.js）都不动。 */
export const QUOTA_BOARD_SNAPSHOT_TTL_MS = QUOTA_SNAPSHOT_TTL_MS - 60_000;

/** 主额度项（没有名字的那一项；都有名字取第一项）的窗口，短的在前、长度未知的在最后。
 *  服务端把信号都标好，页面只认标记：
 *  - `used: true`：这个窗口已用 ≥100%（按原始数判，不按取整后的剩余）；
 *  - tight 且该窗口是判定窗口（quotaState.windowIndex，主额度项原列表下标——投影
 *    排序后按下标对回去）：订阅类的重置窗口带 `behind: true`（页面画缺口与"超前"
 *    数字），"其余"类的窗口带 `low: true`（页面只把百分比变橙）；滚动恢复类的
 *    判定窗口两个都不带（页面按 regen+tight 整条画橙）；
 *  - surplus 且该窗口是判定窗口：带 `surplus: true`（页面在额度条右侧写"富余"）。
 *  其余窗口不带标记字段。 */
function windowsOf({ limits }, stateWindowIndex = null, quotaState = null) {
  const main = limits.find((limit) => limit.limitName === null) ?? limits[0];
  return [...(main?.windows ?? []).map((w, i) => ({ w, i }))]
    .sort((a, b) => (a.w.windowMins ?? Number.MAX_SAFE_INTEGER) - (b.w.windowMins ?? Number.MAX_SAFE_INTEGER))
    .map(({ w, i }) => {
      const mark = {};
      if (w.usedPercent >= 100) mark.used = true;
      if (i === stateWindowIndex) {
        if (quotaState === "tight") {
          if (w.resetsAt !== null) mark.behind = true;
          else if (w.nextRegen === null) mark.low = true;
        } else if (quotaState === "surplus") {
          mark.surplus = true;
        }
      }
      return {
        windowMins: w.windowMins,
        leftPercent: Math.min(100, Math.max(0, Math.round((100 - w.usedPercent) * 10) / 10)),
        resetsAt: w.resetsAt === null ? null : new Date(w.resetsAt * 1000).toJSON(), // 表示不了的时刻给 null
        regen: w.nextRegen !== null, // 逐步回补：没有整份重置的时刻
        ...mark,
      };
    });
}

/** 每行余额带 `stopped: true`（低于停用线，与 quotaState=exhausted 同一套判定）。 */
function balancesOf(reading, rules) {
  const flags = stoppedBalanceFlags(reading, rules);
  return reading.balances.map(({ currency, total }, i) => ({
    currency, total,
    ...(flags[i] ? { stopped: true } : {}),
  }));
}

/** 一轮读数 → 订阅。没有数据源的车道不进来；没有缓存键的车道各自一格。格内按车道表顺序。
 *  quotaStates（车道 id → computeQuotaState 的结果，statesFor 的产物）给出每格的额度状态；
 *  判定窗口（quotaState.windowIndex）按状态带标记：tight 的订阅类重置窗口带 `behind: true`
 *  （页面在额度条与时间竖线之间画缺口），tight 的其余类窗口带 `low: true`；surplus 的判定
 *  窗口带 `surplus: true`（页面在额度条右侧写"富余"）。没给=null（旧调用面/防御——页面把
 *  null 当不标黄、不标 behind/surplus）。 */
export function projectSubscriptions({ lanes, readings, cacheKeys, laneBrands, quotaStates = null, rules = null }) {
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
    .map(({ lanes: ids, reading }) => {
      const state = quotaStates === null ? null : quotaStates[ids[0]] ?? null;
      const quotaState = state === null ? null : state.state;
      const stateWindowIndex = state === null ? null : state.windowIndex ?? null;
      return {
        brand: laneBrands[ids[0]] ?? null,
        lanes: ids,
        status: reading.status,
        quotaState, // 同格车道同一份读数 → 同一状态
        observedAt: reading.observedAt, // 本格自己的读数时刻：额度用尽标记的过时判定按它，页面"读于"仍用全局 readAt
        windows: windowsOf(reading, stateWindowIndex, quotaState),
        balances: balancesOf(reading, rules),
      };
    })
    .sort((a, b) => rank(a) - rank(b) || (a.lanes[0] < b.lanes[0] ? -1 : 1));
}

/** 注册表句柄 → routes.quota 的解析结果（没写、写坏或句柄不带 routes() 时=null=全缺省）。 */
function quotaRulesOf(handle) {
  let routes = null;
  try {
    routes = typeof handle?.routes === "function" ? handle.routes() : null;
  } catch {
    routes = null; // 句柄不会抛，防御注入对象
  }
  return routes?.routes?.quota ?? null;
}

/**
 * 一轮读数 → 每条车道的额度状态词（同缓存键的车道同一份读数、同一状态）。滚动
 * 恢复类的紧张标记按缓存键从路线状态文件读，变了就写回；只有真有滚动恢复类订阅
 * 才碰那个文件。任何文件读写失败都不抛（读=当空、写=下次再试），不连累这一轮。
 * 观察时刻（nowMs，算状态用）与锁时钟（clock，抢锁等待的 deadline 靠它推进——
 * 必须是会走的时钟）分开传。
 */
async function statesFor({ lanes, readings, cacheKeys, rules, routeStatePath, nowMs, clock }) {
  const groups = new Map(); // 组键（缓存键；无键车道各自一组）→ {cacheKey, reading, state, rolling, members}
  const laneStates = {};
  for (const { id } of lanes) {
    const reading = readings.get(id);
    if (!reading || reading.status === "no_source") continue; // 与订阅同一扇门：no_source 不进格
    const key = cacheKeys.get(id) ?? null;
    const groupKey = key ?? `lane:${id}`;
    let group = groups.get(groupKey);
    if (group === undefined) {
      // 第一遍按没有上次标记算（紧张标记只影响滚动恢复类的中间段与结果词）。
      const computed = computeQuotaState(reading, rules, nowMs, null);
      group = { cacheKey: key, reading, result: computed, rolling: computed.rolling, members: [] };
      groups.set(groupKey, group);
    }
    group.members.push(id);
    laneStates[id] = group.result;
  }
  const rolling = [...groups.values()].filter((group) => group.rolling && typeof group.cacheKey === "string");
  if (rolling.length === 0) return laneStates;
  const file = readRouteState(routeStatePath);
  const changes = {};
  for (const group of rolling) {
    const prior = file.regenTight[group.cacheKey] === true;
    const recomputed = computeQuotaState(group.reading, rules, nowMs, prior ? true : null);
    group.result = recomputed;
    for (const id of group.members) laneStates[id] = group.result;
    if (recomputed.tight !== prior) changes[group.cacheKey] = recomputed.tight;
  }
  if (Object.keys(changes).length > 0) {
    try { await updateRegenTight(routeStatePath, changes, { now: clock }); } catch { /* 写不了下次再试 */ }
  }
  return laneStates;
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
 *   给快照 store 注入临时路径，routeStatePath 给路线状态文件注入临时路径——测试绝不
 *   碰真实文件）
 * @returns {{ read(query?: {refresh?: boolean}): object, peek(): object, idle(): Promise<void>, close(): void }}
 *   read 立刻给手上的结果（需要时顺手起一轮）；peek 只给手上的结果、绝不起读取；
 *   idle 等在途的一轮；close 之后不再起新读取，在途的不等
 */
export function createQuotaBoard({
  registryPath, readRegistryFn = readRegistry, brandFor = quotaBrandFor, collect = collectLaneQuota, now = Date.now,
  snapshotPath, routeStatePath, lockClock = Date.now,
}) {
  // 全机共用的快照 store：常规一轮不 force（新鲜线内别的进程读过就用文件），手动
  // 刷新那轮 force；同轮里同键的读取由 store 在途合并。新鲜线用看板自己的 9 分钟
  // （QUOTA_BOARD_SNAPSHOT_TTL_MS），不是缺省的 10 分钟——常规一轮只重读到期的几份。
  const store = createQuotaSnapshotStore({ path: snapshotPath, now, ttlMs: QUOTA_BOARD_SNAPSHOT_TTL_MS });
  // 真读失败的等待期（只有失败过的键才有条目；成功的键一律直接走 store.read，由它判
  // 新鲜与重置时刻）：缓存键 → { until, reading?, error? }。until 前绝不真读这份——
  // 旧格很旧的 observedAt 不得让 5 秒轮询连着起轮，别的份到期的轮也不得顺带提前真读它。
  // 等待期内快照里有新鲜格就借（别的进程写进的新读数照用，借到时 until 取它与该读数
  // observedAt + 10 分钟的较晚者）；没有就沿用失败那轮的应答（或重抛上次的错，由
  // collect 收口成失败读数）。条目在下一次真读前清掉（手动刷新 force 也算）。
  const failures = new Map();
  /** 这份读数几时到期：observedAt（不可解析按 fallback）+ 10 分钟。 */
  const interestOf = (reading, fallbackAtMs) => {
    const at = Date.parse(reading?.observedAt ?? "");
    return (Number.isFinite(at) ? at : fallbackAtMs) + QUOTA_BOARD_MIN_INTERVAL_MS;
  };
  const cache = {
    async read(key, load, opts = {}) {
      const waiting = failures.get(key);
      if (opts.force !== true && waiting !== undefined && now() < waiting.until) {
        // 等待期：绝不真读。快照里有新鲜格就借——别的进程写进的新读数照用；
        // 没有就沿用失败那轮的应答，连应答都没有就重抛上次的错。
        const fresh = store.peek(key);
        if (fresh !== null) {
          failures.set(key, { until: Math.max(waiting.until, interestOf(fresh, now())), reading: fresh });
          return fresh;
        }
        if (waiting.reading !== undefined) return waiting.reading;
        throw waiting.error;
      }
      // 真读之前先清条目，失败才重新记：共用这份额度的几条车道并进同一次在途读取，
      // 读完再删会把同伴刚记下的失败删掉。
      failures.delete(key);
      let failedNow = false;
      const produced = await store.read(key, async () => {
        const attemptAtMs = now();
        try {
          const reading = await load();
          if (reading?.status !== "ok") {
            failedNow = true; // 真读失败（非 ok）：从这次尝试算 10 分钟后才再真读这份
            failures.set(key, { until: attemptAtMs + QUOTA_BOARD_MIN_INTERVAL_MS, reading });
          }
          return reading;
        } catch (error) {
          failedNow = true;
          failures.set(key, { until: attemptAtMs + QUOTA_BOARD_MIN_INTERVAL_MS, error });
          throw error;
        }
      }, opts);
      if (failedNow) {
        // store 给的是旧格兜底或原样的非 ok 读数：留作等待期的应答
        failures.set(key, { ...failures.get(key), reading: produced });
      }
      return produced;
    },
  };
  // 路线状态文件（滚动恢复类的紧张标记）：路径可注入（测试缝，绝不碰真实路径）；
  // 缺省 = 模块检出根下的生产路径（惰性解析）。
  const fixedRouteStatePath = typeof routeStatePath === "string" && routeStatePath.length > 0
    ? resolve(routeStatePath) : null;
  let lazyRouteStatePath = null;
  const routeStatePathOf = () => {
    if (fixedRouteStatePath !== null) return fixedRouteStatePath;
    if (lazyRouteStatePath === null) lazyRouteStatePath = defaultRouteStatePath();
    return lazyRouteStatePath;
  };
  let board = EMPTY_QUOTA_BOARD;
  let startedAt = -Infinity; // 上一轮的开始时刻：手动刷新的 30 秒门按它
  let nextRegularAt = 0; // 下一轮常规读取可起的时刻：手上最旧读数满 10 分钟（冷却键按其冷却结束）
  let retryNotBefore = 0; // 整轮没读成后的退避：这之前常规请求不再起新轮
  let inflight = null;
  let closed = false;

  async function round(force) {
    const startedAtMs = now();
    try {
      const handle = await readRegistryFn(registryPath);
      const { lanes, agents, laneBrands, hiddenLanes } = lanesOf(handle, brandFor);
      board = { ...board, laneBrands, hiddenLanes }; // logo 不等额度读完
      const { readings, cacheKeys } = await collect({ lanes, agents }, { cache, now, force });
      const rules = quotaRulesOf(handle);
      const quotaStates = await statesFor({
        lanes, readings, cacheKeys,
        rules,
        routeStatePath: routeStatePathOf(),
        nowMs: startedAtMs,
        clock: lockClock, // 抢锁的 deadline 靠它推进：now 是观察缝（测试注入冻住的函数），不能当锁时钟
      });
      board = {
        laneBrands, hiddenLanes,
        readAt: readAtOf(readings, startedAtMs),
        subscriptions: projectSubscriptions({ lanes, readings, cacheKeys, laneBrands, quotaStates, rules }),
      };
      // 下一轮常规门：对本轮每份读数算到期时刻取最早——有等待条目的键按条目的 until
      //（等待期里借到新读数时已取较晚者），其余按读数 observedAt + 10 分钟（没有缓存
      // 键的失败读数同样按它，不空转）；一份都算不出（没有读数、或 observedAt 都不可
      // 解析）才按本轮开始 + 10 分钟。
      let dueAtMs = null;
      for (const [laneId, reading] of readings) {
        const key = cacheKeys.get(laneId);
        const waiting = key !== undefined ? failures.get(key) : undefined;
        let candidate = waiting !== undefined ? waiting.until : null;
        if (candidate === null) {
          const at = Date.parse(reading?.observedAt ?? "");
          if (Number.isFinite(at)) candidate = at + QUOTA_BOARD_MIN_INTERVAL_MS;
        }
        if (candidate !== null && (dueAtMs === null || candidate < dueAtMs)) dueAtMs = candidate;
      }
      nextRegularAt = dueAtMs ?? startedAtMs + QUOTA_BOARD_MIN_INTERVAL_MS;
      retryNotBefore = 0;
    } catch {
      // 这一轮没读成（多半是注册表正在被改写）：留着上次的结果和时间；从这一轮开始算
      // 30 秒后常规请求再试，手动刷新随时可以。
      retryNotBefore = startedAtMs + QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS;
      startedAt = -Infinity; // 刷新门立即开
    }
  }

  return {
    read({ refresh = false } = {}) {
      const at = now();
      const due = refresh === true
        ? at - startedAt >= QUOTA_BOARD_REFRESH_MIN_INTERVAL_MS
        : at >= nextRegularAt && at >= retryNotBefore;
      if (!closed && inflight === null && due) {
        startedAt = at;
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
