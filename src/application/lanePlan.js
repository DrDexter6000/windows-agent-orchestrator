// src/application/lanePlan.js
//
// 派工路线（lanePlan）的备料与计算（本批自 src/commands/lanes.js 原样挪入）：
// 路线表（注册表 routes 的解析结果）× 车道行 × 额度状态 × 轮换记录 → 每个用途
// 此刻该派谁。命令层（wao lanes）与预检（lead_preflight 的 lanePlan 字段）都调
// 这里的同一个函数——不另写第二份。
//
// 与 routePlan.js 的分工：computeRoutePlan 是纯挑选函数（不读文件不读时钟）；
// 本模块负责它需要的全部备料——备车道行（lanesView.routeLaneRows）、备额度状态
// （quotaState.js，同缓存键共用一次计算）、读写路线状态文件（routeState.js——
// 滚动恢复类的紧张标记跨轮沿用）。全程不抛：路线表/状态文件的问题都落进
// lanePlan 的 issues 或降级说明，不连累调用方的其余输出。
//
// 两个读盘入口都有注入缝（routeStatePath 测试缝——测试绝不碰真实路径；persist=false
// 的调用方——预检是 readOnlyHint 的只读面——只读状态文件、不写回紧张标记）。

import { computeRoutePlan } from "./routePlan.js";
import { routeLaneRows, buildLanesView } from "./lanesView.js";
import { computeQuotaState } from "./quotaState.js";
import { readRouteState, updateRegenTight } from "./routeState.js";
import { peekLaneQuotaFromSnapshot } from "./laneQuota.js";
import { createEnvResolver } from "./credentialReadiness.js";
import { noQuotaSource } from "../backends/quotaRead.js";

/**
 * 一条车道的额度读数（读数缺失时兜成闭集形状的 no_source——不能让 --json 的
 * quota 字段整个消失、文本行也缺席）。读取服务对每条车道都会给读数；这一步是防御。
 */
export function quotaReadingFor(quotaById, laneId, observedAtIso) {
  const reading = quotaById?.get?.(laneId);
  return reading ?? noQuotaSource(observedAtIso);
}

/**
 * 备额度状态并算派工路线。注册表没写路线表时 plan=null、不读也不写路线状态文件
 * ——但额度状态照样备（缺省规则、无上次标记、纯显示不落盘）：缺省一屏的额度表
 * 状态列要用。整表降级（routes=null 有 issues）同口径：不算路线、降级说明随
 * lanePlan.issues 透出、状态按缺省规则。写了路线表时按 routes.quota 的规则算，
 * 滚动恢复类的紧张标记按缓存键读写路线状态文件（路径可注入，缺省 = 本检出根下的
 * 生产路径；persist=false 的调用方——预检是 readOnlyHint 的只读面——只读不写）。
 * 锁等待用会走的时钟（lockClock，config.lockClockFn 缝，缺省 Date.now——nowMsFn
 * 是"此刻"的观察缝，测试注入冻住的函数，不能当锁时钟）；观察时刻（nowMs，算状态
 * 用）与它分开。
 *
 * @returns {Promise<{plan: object|null, quotaStates: Object<string, object>}>}
 *   plan = computeRoutePlan 的产物（purposes/notes/issues，没写路线表=null）；
 *   quotaStates = 车道 id → computeQuotaState 的结果。
 * 内部缝：`routesResult` 传入已读到的 `{routes, issues, meta}`（routeCheck/
 * preflightLanePlan 复用同一次 handle.routes() 读取；meta 是解析器的内部结构化
 * 结果，routeCheck 直接消费，本模块只原样带下去、不解析中文文案）；
 * `includeAdoptedCells` 透传 computeRoutePlan 的内部选项（routeCheck/一屏取实际
 * 采纳的格与采纳链；真算了路线时 plan 另带 quotaStates；公共调用不传、输出形状
 * 不变）。
 */
export async function computeLanePlan({
  laneHandle, view, quotaById, quotaCacheKeys, quotaObservedAt, nowMs, lockClock, routeStatePath, persist = true,
  routesResult: providedRoutesResult, includeAdoptedCells = false,
}) {
  let routesResult = providedRoutesResult;
  if (routesResult === undefined) {
    try {
      routesResult = typeof laneHandle?.routes === "function" ? laneHandle.routes() : { routes: null, issues: [] };
    } catch {
      routesResult = { routes: null, issues: [] };
    }
  }
  if (routesResult.routes === null) {
    // 没写路线表（无 issue）或整表降级：plan 按降级口径（没写=null、降级=只有
    // issues），不碰路线状态文件；额度状态按缺省规则、无上次标记备一份——纯显示。
    const plan = routesResult.issues.length === 0
      ? null
      : computeRoutePlan({ routes: null, routeIssues: routesResult.issues, laneRows: new Map(), rotation: {}, nowMs, includeAdoptedCells });
    return { plan, quotaStates: quotaStatesOnly({ view, quotaById, quotaCacheKeys, quotaObservedAt, nowMs }) };
  }
  const stateDoc = readRouteState(routeStatePath);
  // 每条车道的额度状态：同缓存键的车道共用一次计算（同一份额度）；滚动恢复类
  // 的紧张标记按缓存键从路线状态文件取，标记变了写回（persist=false 的只读面不写）。
  const quotaStates = {};
  const tightChanges = {};
  const byGroup = new Map();
  for (const row of [...view.lanes, ...view.registryLanes]) {
    const reading = quotaReadingFor(quotaById, row.id, quotaObservedAt);
    const cacheKey = quotaCacheKeys?.get(row.id) ?? null;
    const groupKey = cacheKey ?? `lane:${row.id}`;
    if (!byGroup.has(groupKey)) {
      const prior = cacheKey !== null && stateDoc.regenTight[cacheKey] === true;
      const computed = computeQuotaState(reading, routesResult.routes?.quota ?? null, nowMs, prior ? true : null);
      byGroup.set(groupKey, computed);
      if (computed.rolling && cacheKey !== null && computed.tight !== prior) tightChanges[cacheKey] = computed.tight;
    }
    quotaStates[row.id] = byGroup.get(groupKey);
  }
  if (persist && Object.keys(tightChanges).length > 0) {
    try { await updateRegenTight(routeStatePath, tightChanges, { now: lockClock }); } catch { /* 写不了不连累显示 */ }
  }
  const plan = computeRoutePlan({
    routes: routesResult.routes,
    routeIssues: routesResult.issues,
    laneRows: routeLaneRows({ view, quotaStates, nowMs }),
    rotation: stateDoc.rotation,
    nowMs,
    includeAdoptedCells,
  });
  // 内部调用方的产物另带本次算好的额度状态（routeCheck 的额度提醒用，不另读额度）。
  return { plan: includeAdoptedCells ? { ...plan, quotaStates } : plan, quotaStates };
}

/** 没写路线表/整表降级时的额度状态：缺省规则、无上次标记（不读路线状态文件，
 *  不写回——状态词只进显示面）。同缓存键的车道共用一次计算。 */
function quotaStatesOnly({ view, quotaById, quotaCacheKeys, quotaObservedAt, nowMs }) {
  const quotaStates = {};
  const byGroup = new Map();
  for (const row of [...view.lanes, ...view.registryLanes]) {
    const reading = quotaReadingFor(quotaById, row.id, quotaObservedAt);
    const cacheKey = quotaCacheKeys?.get(row.id) ?? null;
    const groupKey = cacheKey ?? `lane:${row.id}`;
    if (!byGroup.has(groupKey)) byGroup.set(groupKey, computeQuotaState(reading, null, nowMs, null));
    quotaStates[row.id] = byGroup.get(groupKey);
  }
  return quotaStates;
}

/**
 * 预检路径的 lanePlan（lead_preflight 的 lanePlan 字段；与 `wao lanes --json` 的
 * lanePlan 同一个函数、同一种产物）。344 续修二的顺序：**先看路线表**——没写
 * （或整表降级）就不碰快照、不调任何 contextOf（没写=null，降级=只回 issues）；
 * 真有路线表才备视图并借额度（peekLaneQuotaFromSnapshot：contextOf 并发、总预算
 * QUOTA_SNAPSHOT_PEEK_BUDGET_MS、快照文件恰读一次；快照里没有新鲜读数按
 * snapshot_miss=未知，绝不真读——预检的时间预算与只读纪律都由这一条守住）。
 * persist=false：预检是 readOnlyHint 的只读面，滚动恢复类的紧张标记只读不写。
 * 整段不抛：任何失败由调用方降级（lanePlan=null + 一条观察），不连累预检其余各节。
 *
 * @param {object} input
 * @param {object} [input.laneHandle] 本次请求的车道事实句柄（读取失败时是降级句柄）
 * @param {object} [input.lanesDoc]   本次请求的车道表
 * @param {object} [input.inventory]  getRegistryInventoryWithIssues 形状的清单快照
 * @param {object} [input.registryAgents] 生效条目（normalize 后）映射；注册表失败={}
 * @param {number} input.nowMs        此刻（与 lanes 顶层 now 同一次时钟读数；借读的
 *   新鲜度判定与 computeLanePlan 的高峰判定共用它）
 * @param {string} [input.routeStatePath] 路线状态文件路径（测试缝；缺省生产路径）
 * @param {Function} [input.peekFn]   额度快照借读缝（缺省 peekLaneQuotaFromSnapshot）
 * @param {string} [input.snapshotPath] 快照文件路径（测试缝，透传 peek）
 * @param {Function} [input.userEnvReader] 用户环境按名字只读一次的读器（在这里建一次
 *   env 解析器、整段复用）
 * @param {object} [input.routesResult] 已读到的 `{routes, issues, meta}`（内部复用缝：
 *   routeCheck 只读一次 handle.routes()，把结果带下来；不传仍现读）
 * @param {boolean} [input.includeAdoptedCells] 透传 computeRoutePlan 的内部选项
 *   （routeCheck 用；公共调用不传、输出形状不变）
 * @returns {Promise<object|null>} computeRoutePlan 的产物（purposes/notes/issues）
 */
export async function preflightLanePlan({
  laneHandle, lanesDoc, inventory, registryAgents, nowMs, routeStatePath, peekFn, snapshotPath, userEnvReader,
  routesResult: providedRoutesResult, includeAdoptedCells = false,
} = {}) {
  // 先看路线表（344 续修二）：没写路线表（或整表降级）就不碰快照、不调任何
  // contextOf——没写直接 null；整表降级只回 issues（computeRoutePlan 的同一降级
  // 产物，命令层走的就是这一支）。额度借读只在真有路线表要算时发生。
  let routesResult = providedRoutesResult;
  if (routesResult === undefined) {
    try {
      routesResult = typeof laneHandle?.routes === "function" ? laneHandle.routes() : { routes: null, issues: [] };
    } catch {
      routesResult = { routes: null, issues: [] };
    }
  }
  if (routesResult.routes === null) {
    return routesResult.issues.length === 0
      ? null
      : computeRoutePlan({ routes: null, routeIssues: routesResult.issues, laneRows: new Map(), rotation: {}, nowMs, includeAdoptedCells });
  }
  const view = buildLanesView({
    handle: laneHandle,
    lanesDoc,
    inventory,
    registryAgents,
    readyRows: [],
    registryError: null,
  });
  if (view.state !== "ok") return null;
  const peek = peekFn ?? peekLaneQuotaFromSnapshot;
  // 环境解析器在这里建一次、整段复用（env 桥按名字有缓存——预检只为额度借读建一个）。
  const resolver = userEnvReader !== undefined ? createEnvResolver(userEnvReader) : undefined;
  const { readings, cacheKeys } = await peek({
    lanes: [...view.lanes, ...view.registryLanes],
    agents: registryAgents,
    ...(resolver !== undefined ? { resolver } : {}),
    ...(snapshotPath !== undefined ? { snapshotPath } : {}),
    // 344 续修二：与 computeLanePlan 用同一个"此刻"（新鲜度判定与高峰判定同一时钟）。
    now: () => nowMs,
  });
  const { plan } = await computeLanePlan({
    laneHandle,
    view,
    quotaById: readings,
    quotaCacheKeys: cacheKeys,
    quotaObservedAt: new Date(nowMs).toISOString(),
    nowMs,
    lockClock: Date.now,
    ...(routeStatePath !== undefined ? { routeStatePath } : {}),
    persist: false,
    routesResult,
    includeAdoptedCells,
  });
  return plan;
}
