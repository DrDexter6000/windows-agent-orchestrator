// src/application/routeCheck.js
//
// 派工路线的派发时核对（第 346 批）：派发那一刻按注册表路线表核对所选车道/会审
// 席位，产出 typed 拒派（lane_off_route）、核对事实（run.started.route 与回执
// 的 route 字段共用一份）与 advisory 行。
//
// 本模块是 modelFamily 的**唯一门控消费方**（Owner 2026-12-21 路线重做批准，
// 取代会审处"族系只陈列不拦截"的旧铁律）：会审席位的族系核对在这里做，会审
// 服务与派发服务调用它、不直接 import modelFamily。其余消费面仍是展示闭集
// （test/isolation-infra/modelFamily.test.js 的消费面守卫钉住）。
//
// 核对规则（任务书原话为准）：
//   - worker 类用途（worker/frontend-design/image）：所选车道在 pick 所在的那
//     一格里（同组成员都算——格成员由 routePlan 的"实际采纳的格"内部派生给出，
//     多跳 fallback 也一路带下来；公共 lanePlan 形状不带内部派生字段）就是符合
//     路线；符合照派；
//     不符合且 firm、没带 why：拒派 lane_off_route（零副作用）；不符合但不
//     firm：照派带回执行；带了 why：照派，理由进运行记录。进了候选的富余加码
//     车道与 order 里的格同等对待（是首选格就免理由；不是首选格时按普通非首选格
//     办）；只有不富余的 escalate 车道才按"不符合"且文案注明 escalate。
//   - 会审席位（plan-review/delivery-review）：席位被暂停或不在"实际采纳链上各用途的
//     order 格成员 ∪ 本用途 escalate"里，没带 why：拒。delivery-review 另核族系——
//     席位与被审作者同族系、或席位之间同族系，没带 why：拒；任一侧族系未知（UNKNOWN
//     或读不出）不拦，回执行提示"族系未知，未核对"。轮换顺序只提示不拒。
//   - 降级：路线表没写（或表在场但该用途没写）→ 整个核对关掉（无行、无事实、
//     不记轮换——老用户与测试夹具完全不变）；顶层 routes 不是对象 / 算路线失败 /
//     当前用途被作废（结构坏、成环；只看 routes().meta 的结构化结果
//     invalidPurposes 与 issue——不解析中文文案）/ 实际采纳的 fallback 链上有用途
//     被作废 → 照派，回执带一行"路线不可用，未核对"。fallback 指向已作废用途时
//     解析只切断那条边（非结构 issue），当前用途按自身路线照常核对。当前用途（或
//     采纳链上）只有非结构 issue（车道被剔出格、escalate 被去掉、fallback 边被
//     切断）→ 照常核对剩下的路线，仅加一行"路线有剔除项，已按剩余路线核对"；
//     拒派错误里也带同一条。顶层 notes/quota 的 issue 不影响核对；别的用途的
//     issue 与当前用途无关。
//
// 备料一律走 preflightLanePlan（与 lead_preflight / wao lanes 同一个入口）：
// 额度只借快照（不真读、总预算内）、路线状态文件只读不写。轮换记录（
// recordRotation）由调用方在新派受理后经 recordRouteRotation 记——失败吞掉，
// 不影响派发、回执不提。
//
// routeFact 的形状 SSOT 在 core（runManager.normalizeRouteFact——本模块经下向
// import 使用）；why 在这里先过脱敏再按既有 DISPATCH_LABEL_MAX_CHARS 截断。

import { normalizeRouteFact, ROUTE_FACT_EXPECTED_MAX } from "../runManager.js";
import { normalizeAgent } from "../registry.js";
import { modelFamilyOf, UNKNOWN_FAMILY } from "./modelFamily.js";
import { preflightLanePlan } from "./lanePlan.js";
import { tightWordOf } from "./quotaState.js";
import { recordRotation, defaultRouteStatePath } from "./routeState.js";
import { DISPATCH_LABEL_MAX_CHARS } from "./dispatchLabel.js";

/** worker 类用途闭集（会审两用途由会审路径自带，不进 run/run_dispatch 的旗标）。 */
export const WORKER_ROUTE_PURPOSES = Object.freeze(["worker", "frontend-design", "image"]);
/** 会审用途闭集（派发侧由 --reviewed-run 推导，不接受旗标）。 */
export const CONSULT_ROUTE_PURPOSES = Object.freeze(["plan-review", "delivery-review"]);
/** 具名拒派码（CLI/MCP 的固定文案都带它）。 */
export const LANE_OFF_ROUTE_CODE = "lane_off_route";
/** 缺省用途（调用方没写 purpose）拒派的补充说明：CLI 与 MCP 各用自己的词。 */
export const DEFAULTED_PURPOSE_NOTE_CLI = "（没写 --purpose，按 worker 算；会审请用 wao consult run，其他用途写 --purpose）";
export const DEFAULTED_PURPOSE_NOTE_MCP = "（没写 purpose，按 worker 算；会审请用 run_consult，其他用途写 purpose）";

/**
 * typed 拒派：所选车道不符合路线且 firm 且没带理由。零副作用（任何转录写入
 * 与 fork 之前抛出）。字段只含路线表派生的安全事实（用途、该派谁、路线理由、
 * 是否 escalate）——MCP 文案据此构造（dispatchSelectorErrorText 同款：注册表
 * 派生值可回显）。CLI 直接把 message 打给操作者（含 CLI 版缺省用途说明；
 * MCP 用 purposeDefaulted 字段在 dispatchRouteOffText 里拼自己的版本）。
 */
export class LaneOffRouteError extends Error {
  constructor({ purpose, lane, expected, reason, inEscalate = false, seats = null, pruned = false, purposeDefaulted = false }) {
    const expectedText = expected.length > 0 ? expected.join("、") : "路线此刻没有可用 pick";
    const prunedText = pruned === true ? `。${ROUTE_PRUNED_LINE}` : "";
    const isDefaultedWorker = seats === null && purposeDefaulted === true;
    if (seats !== null) {
      super(
        `拒派（${LANE_OFF_ROUTE_CODE}）：${purpose} 会审席位不合格——${seats.join("；")}。`
        + `按路线该用这些席位：${expectedText}。坚持本次席位请加 --why "<理由>"${prunedText}`,
      );
    } else {
      const why = inEscalate ? `（${lane} 在路线的 escalate 里，同样要理由）` : "";
      super(
        `拒派（${LANE_OFF_ROUTE_CODE}）：按 ${purpose} 路线此刻该派 ${expectedText}——${reason}。`
        + `坚持派 ${lane} 请加 --why "<理由>"${why}${prunedText}${isDefaultedWorker ? DEFAULTED_PURPOSE_NOTE_CLI : ""}`,
      );
    }
    this.name = "LaneOffRouteError";
    this.reasonCode = LANE_OFF_ROUTE_CODE;
    this.purpose = purpose;
    this.lane = lane;
    this.expected = [...expected];
    this.reason = reason;
    this.inEscalate = inEscalate;
    this.seats = seats;
    this.pruned = pruned === true;
    this.purposeDefaulted = isDefaultedWorker;
  }
}

/**
 * 用途的缺省推导（第 346 批口径）：显式 --purpose 优先（闭集校验在这里做——
 * CLI/MCP 边界各自还有自己的拒绝面）；不写时带交付与普通派发都按 worker 算，
 * 只读派发（--read-only）不核对（null）。defaulted 标出用途是不是缺省推出来的
 * （调用方没写），供拒派文案说明。
 * @returns {{purpose: string, defaulted: boolean}|null} 推导结果，或 null=不核对
 */
export function resolveDispatchPurpose({ purposeFlag, readOnly = false } = {}) {
  if (typeof purposeFlag === "string" && purposeFlag.length > 0) {
    return WORKER_ROUTE_PURPOSES.includes(purposeFlag) ? { purpose: purposeFlag, defaulted: false } : null;
  }
  return readOnly ? null : { purpose: "worker", defaulted: true };
}

/**
 * 核对事实的构造：why 先过脱敏再按既有 DISPATCH_LABEL_MAX_CHARS 截断（与派发
 * label 同一条脱敏链语义），expected 截到形状上限；末尾过 core 的形状门——
 * 返回 null = 形状不对（调用方丢键，不失败派发）。
 */
export function buildRouteFact({ verdict, purpose, expected, why, redactString }) {
  const fact = {
    purpose: typeof purpose === "string" ? purpose : "",
    verdict,
    expected: (Array.isArray(expected) ? expected : [])
      .filter((id) => typeof id === "string" && id.length > 0)
      .slice(0, ROUTE_FACT_EXPECTED_MAX),
  };
  if (typeof why === "string" && why.length > 0) {
    const redacted = typeof redactString === "function" ? redactString(why) : why;
    fact.why = redacted.length > DISPATCH_LABEL_MAX_CHARS
      ? `${redacted.slice(0, DISPATCH_LABEL_MAX_CHARS - 1)}…`
      : redacted;
    if (fact.why.length === 0) delete fact.why;
  }
  return normalizeRouteFact(fact);
}

/** 回执的 route 字段值：符合路线只给字符串 "ok"，其余给事实对象。 */
export function routeReceiptValue(fact) {
  return fact?.verdict === "ok" ? "ok" : fact;
}

/**
 * 路线表解析的结构化视图（routes().meta）：缺省空（对象注入缝/旧形状句柄没有
 * meta 时不猜中文文案，按无结构化 issue 处理）。
 */
function routeMetaOf(routesResult) {
  const meta = routesResult && typeof routesResult === "object" ? routesResult.meta : null;
  const issues = Array.isArray(meta?.issues)
    ? meta.issues.filter((issue) => issue && typeof issue === "object" && !Array.isArray(issue))
    : [];
  const invalidPurposes = Array.isArray(meta?.invalidPurposes)
    ? meta.invalidPurposes.filter((purpose) => typeof purpose === "string")
    : [];
  return { issues, invalidPurposes };
}

/**
 * 一次路线计算的备料 + 降级口径（worker 与会审共用）：
 *   - { status: "skipped" }         —— 没写路线表，或表正常但**该用途没写**：
 *                                      与"没写路线表完全不变"同口径（无行、
 *                                      无事实、不记轮换）；
 *   - { status: "unchecked", plan } —— 顶层 routes 不是对象、算路抛错、
 *                                      handle.routes()/effectiveEntries() 自己抛错、
 *                                      当前用途被作废（meta.invalidPurposes）或实际
 *                                      采纳链上有用途被作废：照派 + "路线不可用"行；
 *   - { status: "checked", plan, purposePlan, route, routeTable, adoptedCell,
 *     adoptedChain, pruned } —— 真核对；pruned=当前用途或采纳链上有非结构 issue
 *     （车道被剔出格 / escalate 被去掉）→ 照常核对剩下的路线，只加一行剔除提示。
 *
 * 路线状态文件的缺省路径兜底在 routeCheck 一处（所有调用面共用）；缺省根可由
 * packageRoot 注入（测试用，仍走 defaultRouteStatePath() 同一实现）；测试一律
 * 注入临时路径/临时根，绝不碰真实仓库文件。registryAgents 用生效条目的廉价归一
 * （凭据/认证面不进核对）；inventory 缺席——清单 issue 只影响展示，不影响路线
 * 数学。route = 该用途的路线表原始条目（order/escalate/fallback 原文——escalate
 * 判定与会审 allowed 都读它，不用已按车道行过滤过的 plan 投影）。
 * handle.routes() 只读一次：第一次的结果带下来复用（routeTable/meta 判定与
 * preflightLanePlan 算出路线共用同一份）。
 */
async function computePlanForCheck({
  purpose, laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
}) {
  const handle = laneHandle ?? null;
  try {
    let registryAgents = {};
    if (handle && typeof handle.effectiveEntries === "function") {
      for (const [id, raw] of handle.effectiveEntries()) {
        try { registryAgents[id] = normalizeAgent(id, raw); } catch { /* 坏条目不接线 */ }
      }
    }
    // 第一次读 handle.routes() 的结果带下来：后面判定表/用途作废与交给
    // preflightLanePlan 算路线都复用这一份（不调第二次）。
    let routesResult;
    try {
      routesResult = typeof handle?.routes === "function"
        ? handle.routes()
        : { routes: null, issues: [], meta: { issues: [], invalidPurposes: [] } };
    } catch {
      routesResult = { routes: null, issues: [], meta: { issues: [], invalidPurposes: [] } };
    }
    if (routesResult === null || typeof routesResult !== "object") {
      routesResult = { routes: null, issues: [], meta: { issues: [], invalidPurposes: [] } };
    }
    const routeTable = routesResult.routes ?? null;
    const routeIssues = Array.isArray(routesResult.issues) ? routesResult.issues : [];
    const routeMeta = routeMetaOf(routesResult);
    if (routeTable === null) {
      // 没写路线表 → skipped（完全不变）；顶层 routes 不是对象（结构化 issue：
      // purpose=null, field="routes"）→ unchecked。旧形状句柄没有 meta 但带
      // routeIssues 时按有 issue 处理（不解析文案）。
      const topLevelBad = routeMeta.issues.some(
        (issue) => issue.purpose == null && issue.field === "routes" && issue.structural === true,
      ) || (routeMeta.issues.length === 0 && routeIssues.length > 0);
      return topLevelBad
        ? { status: "unchecked", plan: null, purposePlan: null, route: null, routeTable: null, purpose }
        : { status: "skipped", plan: null, purposePlan: null, route: null, routeTable: null, purpose };
    }
    const invalidPurposes = new Set(routeMeta.invalidPurposes);
    const route = routeTable?.purposes?.[purpose] ?? null;
    // 当前用途被作废（结构坏 / 成环）：按未给处理但区别于"没写"——作废是降级
    // （unchecked），没写是 skipped。结构化判据不看中文文案。
    if (invalidPurposes.has(purpose)) {
      return { status: "unchecked", plan: null, purposePlan: null, route, routeTable, purpose };
    }
    if (route === null) {
      // 表在场但该用途没写：当作没写——skipped（无行、无事实、不记轮换）。
      return { status: "skipped", plan: null, purposePlan: null, route: null, routeTable, purpose };
    }
    // 声明 fallback 链上有用途被作废（防御：解析已切断指向作废用途的 fallback 边）→ unchecked。
    {
      const seen = new Set();
      let atName = purpose;
      while (typeof atName === "string" && atName.length > 0 && !seen.has(atName)) {
        if (invalidPurposes.has(atName)) {
          return { status: "unchecked", plan: null, purposePlan: null, route, routeTable, purpose };
        }
        seen.add(atName);
        atName = routeTable?.purposes?.[atName]?.fallback ?? null;
      }
    }
    const plan = await preflightLanePlan({
      laneHandle: handle,
      ...(lanesDoc !== undefined ? { lanesDoc } : {}),
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents,
      ...(Number.isFinite(nowMs) ? { nowMs } : { nowMs: Date.now() }),
      routeStatePath: resolveRouteStatePath({ routeStatePath, packageRoot }),
      ...(typeof peekFn === "function" ? { peekFn } : {}),
      ...(snapshotPath !== undefined ? { snapshotPath } : {}),
      ...(userEnvReader !== undefined ? { userEnvReader } : {}),
      routesResult,
      includeAdoptedCells: true,
    });
    if (plan === null) {
      // 路线表在场但车道视图等备料失败（plan null）→ checked 不了 → unchecked。
      return { status: "unchecked", plan: null, purposePlan: null, route: null, routeTable: null, purpose };
    }
    const purposePlan = plan.purposes?.[purpose] ?? null;
    if (purposePlan === null || typeof purposePlan !== "object") {
      // 该用途没算出来：表正常但用途没写 → skipped（当作没写：无行、无事实、
      // 不记轮换）。
      return { status: "skipped", plan, purposePlan: null, route: null, routeTable, purpose };
    }
    const adoptedCell = Array.isArray(plan.adoptedCells?.[purpose]) ? plan.adoptedCells[purpose] : [];
    const adoptedChain = Array.isArray(plan.adoptedChains?.[purpose]) && plan.adoptedChains[purpose].length > 0
      ? plan.adoptedChains[purpose]
      : [purpose];
    const adoptedChainCells = Array.isArray(plan.adoptedChainCells?.[purpose])
      ? plan.adoptedChainCells[purpose]
      : null;
    // 实际采纳的 fallback 链上有用途被作废 → unchecked。
    if (adoptedChain.some((name) => invalidPurposes.has(name))) {
      return { status: "unchecked", plan, purposePlan: null, route, routeTable, purpose };
    }
    // 非结构 issue（车道被剔出格 / escalate 被去掉）：只提示剔除项，不整用途降级。
    const chainSet = new Set([purpose, ...adoptedChain]);
    const pruned = routeMeta.issues.some((issue) => typeof issue.purpose === "string"
      && issue.purpose.length > 0 && issue.structural === false && chainSet.has(issue.purpose));
    return {
      status: "checked", plan, purposePlan, route, routeTable, purpose, adoptedCell, adoptedChain,
      adoptedChainCells, pruned, quotaStates: plan.quotaStates,
    };
  } catch {
    return { status: "unchecked", plan: null, purposePlan: null, route: null, routeTable: null, purpose };
  }
}

/** 路线状态文件路径：显式 routeStatePath 优先；缺省仍走 defaultRouteStatePath()
 *  （packageRoot 仅测试注入根，缺省生产检出根）。 */
function resolveRouteStatePath({ routeStatePath, packageRoot }) {
  if (routeStatePath !== undefined) return routeStatePath;
  return defaultRouteStatePath(packageRoot !== undefined ? { packageRoot } : undefined);
}

/** 降级行（表坏/算不出/当前用途或采纳链作废）：恰一行，照派。 */
const UNCHECKED_LINE = "路线不可用，未核对";
/** 剔除项提示行（当前用途/采纳链上只有非结构 issue）：照常核对剩下的路线，恰一行。 */
export const ROUTE_PRUNED_LINE = "路线有剔除项，已按剩余路线核对";

/** 把剔除项提示并进文本行（恰一行；原本没有行就用它自己）。 */
function withPrunedLine(line, pruned) {
  if (!pruned) return line;
  return typeof line === "string" && line.length > 0 ? `${line}；${ROUTE_PRUNED_LINE}` : ROUTE_PRUNED_LINE;
}

/** 额度提醒（只告知）：所选车道此刻紧张或用尽时恰一行，多席用顿号并起来；
 *  都不是=null。 */
function quotaReminderOf(lanes, quotaStates) {
  const notes = [...new Set(lanes)].flatMap((lane) => {
    const quota = quotaStates?.[lane];
    if (quota?.state === "exhausted") return [`${lane} 用尽`];
    return quota?.state === "tight" ? [`${lane} ${tightWordOf(quota)}`] : [];
  });
  return notes.length > 0 ? `额度提醒：${notes.join("、")}` : null;
}

/**
 * worker 类用途的派发核对（CLI run 与 MCP run_dispatch 共用同一函数）。
 * 拒派抛 LaneOffRouteError（零副作用）；其余返回核对结果。
 *
 * @param {object} input
 * @param {string} input.purpose 用途（worker/frontend-design/image；其余 → skipped）
 * @param {boolean} [input.purposeDefaulted] 用途是否由缺省推导得出（调用方没写 purpose）
 * @param {string} input.lane 所选车道（解析后的车道键）
 * @param {string} [input.why] --why 原文（有则不拒，脱敏后进事实）
 * @param {Function} [input.redactString] 脱敏链（缺省原样透传——嵌入调用方自管）
 * @param {object} [input.laneHandle] 注册表句柄（routes()/effectiveEntries()）
 * @param {object} [input.lanesDoc] 本次请求的车道表
 * @param {number} [input.nowMs] 此刻
 * @param {string} [input.routeStatePath] 路线状态文件路径（测试缝）
 * @param {string} [input.packageRoot] 缺省路线状态文件根（测试缝；不传走
 *   defaultRouteStatePath() 的生产根——与 routeStatePath 二选一，前者优先）
 * @param {Function} [input.peekFn] 额度快照借读缝（测试）
 * @param {string} [input.snapshotPath] 快照文件路径（测试缝）
 * @param {Function} [input.userEnvReader] 用户环境按名只读读器（透传 peek）
 * @returns {Promise<{status: "skipped"|"unchecked"|"checked", fact: object|null,
 *   line: string|null, rotationEligible: boolean}>}
 *   fact=核对事实（skipped 时 null）；line=文本出口的提示行（含额度提醒；skipped、
 *   或符合路线且没有剔除项/额度提醒时 null）；rotationEligible=真核对过（受理后该
 *   记轮换）。
 */
export async function checkWorkerDispatchRoute({
  purpose, lane, why, redactString, laneHandle, lanesDoc, purposeDefaulted = false,
  nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
} = {}) {
  if (!WORKER_ROUTE_PURPOSES.includes(purpose)) {
    return { status: "skipped", fact: null, line: null, rotationEligible: false, purpose, lane };
  }
  const checked = await computePlanForCheck({
    purpose, laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
  });
  // 没核对就不记轮换：只有真核对（checked）才轮换入账。
  const rotationEligible = checked.status === "checked";
  if (checked.status === "skipped") {
    return { status: "skipped", fact: null, line: null, rotationEligible: false, purpose, lane };
  }
  if (checked.status === "unchecked") {
    return {
      status: "unchecked",
      fact: buildRouteFact({ verdict: "unchecked", purpose, expected: [], why: undefined, redactString }),
      line: UNCHECKED_LINE,
      rotationEligible,
      purpose,
      lane,
    };
  }
  const purposePlan = checked.purposePlan;
  const pruned = checked.pruned === true;
  const reminder = quotaReminderOf([lane], checked.quotaStates);
  const withReminder = (line) => [line, reminder].filter(Boolean).join("；") || null;
  // pick 所在格直接取 routePlan 算出的"实际采纳的格"（多跳 fallback 也带下来了；
  // 不从 reason 文案反推）。
  const expected = Array.isArray(checked.adoptedCell) ? checked.adoptedCell : [];
  if (expected.includes(lane)) {
    return {
      status: "checked",
      fact: buildRouteFact({ verdict: "ok", purpose, expected, why: undefined, redactString }),
      line: withReminder(pruned ? ROUTE_PRUNED_LINE : null),
      rotationEligible,
      purpose,
      lane,
    };
  }
  // escalate 判定读路线表原文（plan 投影的 escalate 已按车道行过滤过，会漏
  // "车道行缺失"的 escalate 车道——原文才是 Owner 写下的清单）。进了候选的富余
  // 加码车道是路线的唯一格之一，不当 escalate 特殊处理：不是首选格时按普通非
  // 首选格办（firm 才拒、拒派文案不带 escalate 注记）。
  const inSurplusEscalateCell = Array.isArray(purposePlan.escalateSurplus)
    && purposePlan.escalateSurplus.includes(lane);
  const inEscalate = !inSurplusEscalateCell
    && Array.isArray(checked.route?.escalate) && checked.route.escalate.includes(lane);
  if (typeof why === "string" && why.length > 0) {
    return {
      status: "checked",
      fact: buildRouteFact({ verdict: "off_route_why", purpose, expected, why, redactString }),
      line: withReminder(withPrunedLine(
        `路线偏离（带理由照派）：按 ${purpose} 路线该派 ${expectedTextOf(expected)}；所选 ${lane}`,
        pruned,
      )),
      rotationEligible,
      purpose,
      lane,
    };
  }
  // 不富余的 escalate 车道不论 firm 都要理由（任务书："按不符合处理，要 --why"）；
  // 富余加码车道与 order 里的格同等对待（firm 时才拒）。
  if (purposePlan.firm !== true && !inEscalate) {
    return {
      status: "checked",
      fact: buildRouteFact({ verdict: "unsure", purpose, expected, why: undefined, redactString }),
      line: withReminder(withPrunedLine(
        `路线偏离照派（路线不 firm）：按 ${purpose} 路线该派 ${expectedTextOf(expected)}；所选 ${lane}`,
        pruned,
      )),
      rotationEligible,
      purpose,
      lane,
    };
  }
  throw new LaneOffRouteError({
    purpose,
    lane,
    expected,
    reason: typeof purposePlan.reason === "string" && purposePlan.reason.length > 0
      ? purposePlan.reason
      : "路线给的理由缺席",
    inEscalate,
    pruned,
    purposeDefaulted,
  });
}

function expectedTextOf(expected) {
  return expected.length > 0 ? expected.join("、") : "路线此刻没有可用 pick";
}

/**
 * 会审席位的允许集与资格判据（会审核对与 `wao lanes` 一屏"多席依次"共用同一份，
 * 不在命令层另抄一套）：
 *   - chain：routePlan 给出的实际采纳链（含本用途；未采纳 fallback 时只有本用途；
 *     缺省按 [purpose]）；
 *   - chainCells：routePlan 给出的采纳链上的唯一格（含进候选的富余加码单格）；
 *     传入时允许集从这些格出（不再从原始 routes 的 order 反推）；不传时退回旧
 *     口径（按 chain 各用途原始 order 格）以兼容旧调用面；
 *   - allowed：这些格的成员（按链序）+ 本用途 escalate，按出现顺序去重——fallback
 *     借来的车道与实际进了候选的富余加码车道都在允许集里（一屏首选与席位核对
 *     同一判据）；备用用途的整个 escalate 不进来；
 *   - check(seat, holdOf)：未被暂停且在 allowed 里才算 accepted（与 checkConsultSeats
 *     的拒派判据逐字同源）；本用途 escalate 里的席位带 requiresWhy（一屏据此标
 *     加码；会审席位用加码车道不要理由，所以会审一屏写"疑难时用"）。
 * @param {object} input
 * @param {string} input.purpose 本用途名
 * @param {{purposes?: object}|null|undefined} input.routes 解析后的路线表
 * @param {string[]} [input.chain] 实际采纳链（含本用途）
 * @param {string[][]|null} [input.chainCells] 采纳链上的唯一格（routePlan 内部派生）
 */
export function consultSeatRules({ purpose, routes, chain, chainCells = null } = {}) {
  const purposes = routes && typeof routes === "object" ? routes.purposes : null;
  const chainNames = Array.isArray(chain) && chain.length > 0
    ? chain.filter((name) => typeof name === "string" && name.length > 0)
    : (typeof purpose === "string" && purpose.length > 0 ? [purpose] : []);
  const orderIds = [];
  const escalateIds = [];
  const allowed = [];
  const seen = new Set();
  const push = (list, id) => {
    if (typeof id !== "string" || id.length === 0) return;
    list.push(id);
    if (!seen.has(id)) { seen.add(id); allowed.push(id); }
  };
  if (Array.isArray(chainCells)) {
    for (const ids of chainCells) {
      if (Array.isArray(ids)) for (const id of ids) push(orderIds, id);
    }
  } else {
    for (const name of chainNames) {
      const route = purposes?.[name];
      for (const ids of (Array.isArray(route?.order) ? route.order : [])) {
        if (Array.isArray(ids)) for (const id of ids) push(orderIds, id);
      }
    }
  }
  const ownRoute = purpose !== undefined ? purposes?.[purpose] : null;
  for (const id of (Array.isArray(ownRoute?.escalate) ? ownRoute.escalate : [])) push(escalateIds, id);
  const allowedSet = new Set(allowed);
  const escalateSet = new Set(escalateIds);
  return {
    allowed,
    check(seat, holdOf) {
      const hold = typeof holdOf === "function" ? holdOf(seat) : null;
      if (hold) return { accepted: false, kind: "paused", hold, requiresWhy: false };
      if (!allowedSet.has(seat)) return { accepted: false, kind: "not_allowed", hold: null, requiresWhy: false };
      return { accepted: true, kind: null, hold: null, requiresWhy: escalateSet.has(seat) };
    },
  };
}

/**
 * 会审席位的核对（consultService 在扇出前调一次；拒派在**任何席位派出之前**抛出）。
 * delivery-review 才核族系；任一侧族系未知不拦，给一行提示。轮换顺序只提示。
 *
 * @param {object} input
 * @param {string} input.purpose 用途（plan-review/delivery-review；其余 → skipped）
 * @param {string[]} input.seats 席位车道键清单（派发顺序；别名解析后的键）
 * @param {string} [input.why] --why 原文
 * @param {Function} [input.holdOf] 车道 → 暂停说明（truthy=被暂停；缺省都算没暂停）
 * @param {object} [input.agentsById] 车道键 → 归一条目（族系从 model.id/backend 算）
 * @param {{backend?: string|null, modelId?: string|null}} [input.authorIdentity]
 *   被审 run 的 run.started 身份事实（读不出 → 族系未知，不拦）
 * @param {Function} [input.redactString] 脱敏链
 * @param {string} [input.packageRoot] 缺省路线状态文件根（测试缝，同 worker 核对）
 * （其余备料缝与 checkWorkerDispatchRoute 同名同义）
 * @returns {Promise<{status: "skipped"|"unchecked"|"checked", fact: object|null,
 *   lines: string[], rotationEligible: boolean}>}
 */
export async function checkConsultSeats({
  purpose, seats, why, holdOf, agentsById, authorIdentity, redactString,
  laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
} = {}) {
  const seatList = (Array.isArray(seats) ? seats : []).filter((id) => typeof id === "string" && id.length > 0);
  if (!CONSULT_ROUTE_PURPOSES.includes(purpose) || seatList.length === 0) {
    return { status: "skipped", fact: null, lines: [], rotationEligible: false, purpose, seats: seatList };
  }
  const checked = await computePlanForCheck({
    purpose, laneHandle, lanesDoc, nowMs, routeStatePath, packageRoot, peekFn, snapshotPath, userEnvReader,
  });
  // 没核对就不记轮换：只有真核对（checked）才轮换入账。
  const rotationEligible = checked.status === "checked";
  if (checked.status === "skipped") {
    return { status: "skipped", fact: null, lines: [], rotationEligible: false, purpose, seats: seatList };
  }
  if (checked.status === "unchecked") {
    return {
      status: "unchecked",
      fact: buildRouteFact({ verdict: "unchecked", purpose, expected: [], why: undefined, redactString }),
      lines: [UNCHECKED_LINE],
      rotationEligible,
      purpose,
      seats: seatList,
    };
  }
  const purposePlan = checked.purposePlan;
  // 允许的席位集与资格判据（采纳链上各用途的 order 格成员 ∪ 本用途 escalate、
  // 未暂停）——与一屏"多席依次"同一个共享函数，不在这里另写一份。
  const seatRules = consultSeatRules({
    purpose,
    routes: checked.routeTable,
    chain: checked.adoptedChain,
    ...(checked.adoptedChainCells !== null ? { chainCells: checked.adoptedChainCells } : {}),
  });
  const allowed = seatRules.allowed;

  const lines = [];
  const offenders = [];
  for (const seat of seatList) {
    const eligibility = seatRules.check(seat, holdOf);
    if (eligibility.accepted) continue;
    if (eligibility.kind === "paused") {
      offenders.push(`${seat} 被暂停（${typeof eligibility.hold === "string" ? eligibility.hold : "dispatchHold"}）`);
    } else {
      offenders.push(`${seat} 不在 ${purpose} 路线的 order/escalate 里`);
    }
  }

  // 族系（只有 delivery-review 核）：同族才拒，未知不拦。
  let familyUnknown = false;
  if (purpose === "delivery-review") {
    const seatFamilies = seatList.map((seat) => {
      const agent = agentsById?.[seat] ?? null;
      const family = modelFamilyOf({
        modelId: agent?.model?.id ?? null,
        backend: agent?.backend ?? null,
      });
      return { seat, family };
    });
    const authorFamily = modelFamilyOf({
      modelId: authorIdentity?.modelId ?? null,
      backend: authorIdentity?.backend ?? null,
    });
    const known = (f) => f !== UNKNOWN_FAMILY;
    const sameFamilySeats = [];
    for (let i = 0; i < seatFamilies.length; i += 1) {
      for (let j = i + 1; j < seatFamilies.length; j += 1) {
        const a = seatFamilies[i];
        const b = seatFamilies[j];
        if (known(a.family) && a.family === b.family) {
          sameFamilySeats.push(`${a.seat} 与 ${b.seat} 同族系（${a.family}）`);
        }
      }
    }
    const authorMatches = seatFamilies
      .filter((s) => known(s.family) && known(authorFamily) && s.family === authorFamily)
      .map((s) => `${s.seat} 与被审作者同族系（${s.family}）`);
    if (seatFamilies.some((s) => !known(s.family)) || !known(authorFamily)) familyUnknown = true;
    offenders.push(...sameFamilySeats, ...authorMatches);
  }

  if (offenders.length > 0 && !(typeof why === "string" && why.length > 0)) {
    throw new LaneOffRouteError({
      purpose,
      lane: seatList.join("、"),
      expected: allowed,
      reason: offenders.join("；"),
      seats: offenders,
      pruned: checked.pruned === true,
    });
  }

  // 轮换顺序只提示：席位顺序与路线候选顺序不一致时一行（不拒）。
  const candidates = Array.isArray(purposePlan.candidates) ? purposePlan.candidates : [];
  const n = Math.min(seatList.length, candidates.length);
  const rotationOff = candidates.length > 0
    && seatList.slice(0, n).some((seat, i) => seat !== candidates[i]);
  if (rotationOff) {
    lines.push(`轮换提示：按 ${purpose} 路线候选顺序 ${candidates.join("、")}；本次 ${seatList.join("、")}`);
  }
  if (familyUnknown) lines.push("族系未知，未核对");
  if (checked.pruned === true) lines.push(ROUTE_PRUNED_LINE);
  if (offenders.length > 0) {
    lines.push(`路线偏离（带理由照派）：${offenders.join("；")}`);
  }
  const reminder = quotaReminderOf(seatList, checked.quotaStates);
  if (reminder !== null) lines.push(reminder);
  return {
    status: "checked",
    fact: buildRouteFact({
      // 族系未知也是"没核全"：verdict 用 unsure（不拦、照派），回执看得出没核
      // 完整；轮换顺序提示仍只是提示行，不影响 verdict。
      verdict: offenders.length > 0 ? "off_route_why" : (familyUnknown ? "unsure" : "ok"),
      purpose,
      expected: allowed,
      ...(offenders.length > 0 ? { why } : {}),
      redactString,
    }),
    lines,
    rotationEligible,
    purpose,
    seats: seatList,
  };
}

/**
 * 受理后的轮换记录（quiet 包装）：新派真的起了运行才调；任何失败吞掉——
 * 记录不影响派发，回执里也不提。
 * @param {object} [input]
 * @param {string} [input.routeStatePath] 路线状态文件路径（测试缝）
 * @param {string} [input.packageRoot] 缺省路径根（测试缝；缺省仍走 defaultRouteStatePath()）
 * @returns {Promise<boolean>} 是否记成了（仅供测试观察；生产调用方不看）
 */
export async function recordRouteRotation({ purpose, lane, runId, at, routeStatePath, packageRoot } = {}) {
  try {
    const result = await recordRotation(
      // 缺省路径兜底在 routeCheck 一处（与核对备料同一个缺省）；测试一律注入。
      resolveRouteStatePath({ routeStatePath, packageRoot }),
      purpose,
      { lane, runId, at },
      // 锁等待的 now 必须是会走的时钟：给毫秒数由 recordRotation 转 ISO，锁时钟
      // 缺省走库内缺省（withExclusiveFileLock 的 now 缺省），这里不传冻结值。
      {},
    );
    return result?.wrote === true;
  } catch {
    return false; // 记录失败不影响派发，回执不提
  }
}
