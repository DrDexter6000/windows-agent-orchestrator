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
//     一格里（同组成员都算——格成员在这里从路线表原文自算，公共 lanePlan 形状
//     不带内部派生字段）就是符合路线；符合照派；
//     不符合且 firm、没带 why：拒派 lane_off_route（零副作用）；不符合但不
//     firm：照派带回执行；带了 why：照派，理由进运行记录。所选车道在 escalate
//     里按"不符合"处理。
//   - 会审席位（plan-review/delivery-review）：席位被暂停或不在该用途的
//     order ∪ escalate 里，没带 why：拒。delivery-review 另核族系——席位与被审
//     作者同族系、或席位之间同族系，没带 why：拒；任一侧族系未知（UNKNOWN 或
//     读不出）不拦，回执行提示"族系未知，未核对"。轮换顺序只提示不拒。
//   - 降级：路线表没写 → 整个核对关掉（无行、无事实、不记轮换——老用户与测试
//     夹具完全不变）；写坏/算路线失败 → 照派，回执带一行"路线不可用，未核对"。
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
import { recordRotation, defaultRouteStatePath } from "./routeState.js";
import { DISPATCH_LABEL_MAX_CHARS } from "./dispatchLabel.js";

/** worker 类用途闭集（会审两用途由会审路径自带，不进 run/run_dispatch 的旗标）。 */
export const WORKER_ROUTE_PURPOSES = Object.freeze(["worker", "frontend-design", "image"]);
/** 会审用途闭集（派发侧由 --reviewed-run 推导，不接受旗标）。 */
export const CONSULT_ROUTE_PURPOSES = Object.freeze(["plan-review", "delivery-review"]);
/** 具名拒派码（CLI/MCP 的固定文案都带它）。 */
export const LANE_OFF_ROUTE_CODE = "lane_off_route";

/**
 * typed 拒派：所选车道不符合路线且 firm 且没带理由。零副作用（任何转录写入
 * 与 fork 之前抛出）。字段只含路线表派生的安全事实（用途、该派谁、路线理由、
 * 是否 escalate）——MCP 文案据此构造（dispatchSelectorErrorText 同款：注册表
 * 派生值可回显）。CLI 直接把 message 打给操作者。
 */
export class LaneOffRouteError extends Error {
  constructor({ purpose, lane, expected, reason, inEscalate = false, seats = null }) {
    const expectedText = expected.length > 0 ? expected.join("、") : "路线此刻没有可用 pick";
    if (seats !== null) {
      super(
        `拒派（${LANE_OFF_ROUTE_CODE}）：${purpose} 会审席位不合格——${seats.join("；")}。`
        + `按路线该用这些席位：${expectedText}。坚持本次席位请加 --why "<理由>"`,
      );
    } else {
      const why = inEscalate ? `（${lane} 在路线的 escalate 里，同样要理由）` : "";
      super(
        `拒派（${LANE_OFF_ROUTE_CODE}）：按 ${purpose} 路线此刻该派 ${expectedText}——${reason}。`
        + `坚持派 ${lane} 请加 --why "<理由>"${why}`,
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
  }
}

/**
 * 用途的缺省推导（第 346 批口径）：显式 --purpose 优先（闭集校验在这里做——
 * CLI/MCP 边界各自还有自己的拒绝面）；不写时带交付与普通派发都按 worker 算，
 * 只读派发（--read-only）不核对（null）。
 * @returns {string|null} 用途，或 null=不核对
 */
export function resolveDispatchPurpose({ purposeFlag, readOnly = false } = {}) {
  if (typeof purposeFlag === "string" && purposeFlag.length > 0) {
    return WORKER_ROUTE_PURPOSES.includes(purposeFlag) ? purposeFlag : null;
  }
  return readOnly ? null : "worker";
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
 * 一次路线计算的备料 + 降级口径（worker 与会审共用）：
 *   - { status: "skipped" }         —— 没写路线表，或表正常但**该用途没写**：
 *                                      与"没写路线表完全不变"同口径（无行、
 *                                      无事实、不记轮换）；
 *   - { status: "unchecked", plan } —— 整表读坏（routes=null 带 issue）、算路
 *                                      抛错、handle.routes()/effectiveEntries()
 *                                      自己抛错（整段备料同一个 try）：照派 +
 *                                      "路线不可用"行。**局部 issue 不关整表**
 *                                      ——表解析在、当前用途正常算出就照常核对；
 *   - { status: "checked", plan, purposePlan, route, routeTable } —— 真核对。
 *
 * 路线状态文件的缺省路径兜底在 routeCheck 一处（所有调用面共用）；测试一律
 * 注入临时路径。registryAgents 用生效条目的廉价归一（凭据/认证面不进核对）；
 * inventory 缺席——清单 issue 只影响展示，不影响路线数学。route = 该用途的
 * 路线表原始条目（order/escalate/fallback 原文——escalate 判定与会审 allowed
 * 都读它，不用已按车道行过滤过的 plan 投影）。
 */
async function computePlanForCheck({
  purpose, laneHandle, lanesDoc, nowMs, routeStatePath, peekFn, snapshotPath, userEnvReader,
}) {
  const handle = laneHandle ?? null;
  try {
    let registryAgents = {};
    if (handle && typeof handle.effectiveEntries === "function") {
      for (const [id, raw] of handle.effectiveEntries()) {
        try { registryAgents[id] = normalizeAgent(id, raw); } catch { /* 坏条目不接线 */ }
      }
    }
    const plan = await preflightLanePlan({
      laneHandle: handle,
      ...(lanesDoc !== undefined ? { lanesDoc } : {}),
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents,
      ...(Number.isFinite(nowMs) ? { nowMs } : { nowMs: Date.now() }),
      ...(routeStatePath !== undefined ? { routeStatePath } : { routeStatePath: defaultRouteStatePath() }),
      ...(typeof peekFn === "function" ? { peekFn } : {}),
      ...(snapshotPath !== undefined ? { snapshotPath } : {}),
      ...(userEnvReader !== undefined ? { userEnvReader } : {}),
    });
    if (plan === null) {
      // 没写路线表（无 issue；preflightLanePlan 的同款口径）→ 完全不变。
      // 表在场但车道视图等备料失败（plan null）→ checked 不了 → unchecked。
      let probe = null;
      try { probe = typeof handle?.routes === "function" ? handle.routes() : null; } catch { probe = null; }
      return probe?.routes != null
        ? { status: "unchecked", plan: null, purposePlan: null, route: null, routeTable: null, purpose }
        : { status: "skipped", plan: null, purposePlan: null, route: null, routeTable: null, purpose };
    }
    let routeTable = null;
    try { routeTable = (typeof handle?.routes === "function" ? handle.routes() : null)?.routes ?? null; } catch { routeTable = null; }
    const purposePlan = plan.purposes?.[purpose] ?? null;
    if (purposePlan === null || typeof purposePlan !== "object") {
      // 该用途没算出来：整表读坏（routes=null）→ unchecked；表正常但用途没写
      // → skipped（当作没写：无行、无事实、不记轮换）。
      return routeTable === null
        ? { status: "unchecked", plan, purposePlan: null, route: null, routeTable, purpose }
        : { status: "skipped", plan, purposePlan: null, route: null, routeTable, purpose };
    }
    const route = routeTable?.purposes?.[purpose] ?? null;
    return { status: "checked", plan, purposePlan, route, routeTable, purpose };
  } catch {
    return { status: "unchecked", plan: null, purposePlan: null, route: null, routeTable: null, purpose };
  }
}

/**
 * pick 所在格的成员（worker 类核对的 expected）：本用途 order 里的格；pick 是
 * fallback 采纳来的 → fallback 路线 order 里的格；都不在（兜底出的车道）→
 * [pick] 自身。routeTable 是路线表解析原文——公共面（lead_preflight、
 * wao lanes --json）的 lanePlan 形状不含内部派生字段，pick 的格在这里自算。
 */
function expectedCellOf(route, routeTable, pickId) {
  if (pickId == null) return [];
  const cellIn = (order) => (Array.isArray(order)
    ? order.find((ids) => Array.isArray(ids) && ids.includes(pickId)) ?? null
    : null);
  const own = cellIn(route?.order);
  if (own) return own;
  const fbName = typeof route?.fallback === "string" ? route.fallback : null;
  const fb = cellIn(fbName ? routeTable?.purposes?.[fbName]?.order : null);
  return fb ?? [pickId];
}

/** 降级行（表坏/算不出/用途没写）：恰一行，照派。 */
const UNCHECKED_LINE = "路线不可用，未核对";

/**
 * worker 类用途的派发核对（CLI run 与 MCP run_dispatch 共用同一函数）。
 * 拒派抛 LaneOffRouteError（零副作用）；其余返回核对结果。
 *
 * @param {object} input
 * @param {string} input.purpose 用途（worker/frontend-design/image；其余 → skipped）
 * @param {string} input.lane 所选车道（解析后的车道键）
 * @param {string} [input.why] --why 原文（有则不拒，脱敏后进事实）
 * @param {Function} [input.redactString] 脱敏链（缺省原样透传——嵌入调用方自管）
 * @param {object} [input.laneHandle] 注册表句柄（routes()/effectiveEntries()）
 * @param {object} [input.lanesDoc] 本次请求的车道表
 * @param {number} [input.nowMs] 此刻
 * @param {string} [input.routeStatePath] 路线状态文件路径（测试缝）
 * @param {Function} [input.peekFn] 额度快照借读缝（测试）
 * @param {string} [input.snapshotPath] 快照文件路径（测试缝）
 * @param {Function} [input.userEnvReader] 用户环境按名只读读器（透传 peek）
 * @returns {Promise<{status: "skipped"|"unchecked"|"checked", fact: object|null,
 *   line: string|null, rotationEligible: boolean}>}
 *   fact=核对事实（skipped 时 null）；line=文本出口的提示行（ok/skipped 时 null）；
 *   rotationEligible=路线表在场（受理后该记轮换）。
 */
export async function checkWorkerDispatchRoute({
  purpose, lane, why, redactString, laneHandle, lanesDoc,
  nowMs, routeStatePath, peekFn, snapshotPath, userEnvReader,
} = {}) {
  if (!WORKER_ROUTE_PURPOSES.includes(purpose)) {
    return { status: "skipped", fact: null, line: null, rotationEligible: false, purpose, lane };
  }
  const checked = await computePlanForCheck({
    purpose, laneHandle, lanesDoc, nowMs, routeStatePath, peekFn, snapshotPath, userEnvReader,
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
  // pick 所在格在这里自算（路线表原文；公共面 lanePlan 不带内部派生字段）。
  const expected = expectedCellOf(checked.route, checked.routeTable, purposePlan.pick);
  if (expected.includes(lane)) {
    return {
      status: "checked",
      fact: buildRouteFact({ verdict: "ok", purpose, expected, why: undefined, redactString }),
      line: null,
      rotationEligible,
      purpose,
      lane,
    };
  }
  // escalate 判定读路线表原文（plan 投影的 escalate 已按车道行过滤过，会漏
  // "车道行缺失"的 escalate 车道——原文才是 Owner 写下的清单）。
  const inEscalate = Array.isArray(checked.route?.escalate) && checked.route.escalate.includes(lane);
  if (typeof why === "string" && why.length > 0) {
    return {
      status: "checked",
      fact: buildRouteFact({ verdict: "off_route_why", purpose, expected, why, redactString }),
      line: `路线偏离（带理由照派）：按 ${purpose} 路线该派 ${expectedTextOf(expected)}；所选 ${lane}`,
      rotationEligible,
      purpose,
      lane,
    };
  }
  // escalate 车道不论 firm 都要理由（任务书："按不符合处理，要 --why"）。
  if (purposePlan.firm !== true && !inEscalate) {
    return {
      status: "checked",
      fact: buildRouteFact({ verdict: "unsure", purpose, expected, why: undefined, redactString }),
      line: `路线偏离照派（路线不 firm）：按 ${purpose} 路线该派 ${expectedTextOf(expected)}；所选 ${lane}`,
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
  });
}

function expectedTextOf(expected) {
  return expected.length > 0 ? expected.join("、") : "路线此刻没有可用 pick";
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
 * （其余备料缝与 checkWorkerDispatchRoute 同名同义）
 * @returns {Promise<{status: "skipped"|"unchecked"|"checked", fact: object|null,
 *   lines: string[], rotationEligible: boolean}>}
 */
export async function checkConsultSeats({
  purpose, seats, why, holdOf, agentsById, authorIdentity, redactString,
  laneHandle, lanesDoc, nowMs, routeStatePath, peekFn, snapshotPath, userEnvReader,
} = {}) {
  const seatList = (Array.isArray(seats) ? seats : []).filter((id) => typeof id === "string" && id.length > 0);
  if (!CONSULT_ROUTE_PURPOSES.includes(purpose) || seatList.length === 0) {
    return { status: "skipped", fact: null, lines: [], rotationEligible: false, purpose, seats: seatList };
  }
  const checked = await computePlanForCheck({
    purpose, laneHandle, lanesDoc, nowMs, routeStatePath, peekFn, snapshotPath, userEnvReader,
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
  // 允许的席位集：order 各格成员（拍平）+ escalate，按出现顺序去重——都读路线
  // 表原文（route.order/route.escalate），不夸大允许集。
  const allowed = [];
  const seen = new Set();
  const pushAllowed = (id) => {
    if (typeof id === "string" && id.length > 0 && !seen.has(id)) { seen.add(id); allowed.push(id); }
  };
  for (const ids of (Array.isArray(checked.route?.order) ? checked.route.order : [])) {
    if (Array.isArray(ids)) for (const id of ids) pushAllowed(id);
  }
  for (const id of (Array.isArray(checked.route?.escalate) ? checked.route.escalate : [])) pushAllowed(id);

  const lines = [];
  const offenders = [];
  for (const seat of seatList) {
    const hold = typeof holdOf === "function" ? holdOf(seat) : null;
    if (hold) { offenders.push(`${seat} 被暂停（${typeof hold === "string" ? hold : "dispatchHold"}）`); continue; }
    if (!allowed.includes(seat)) offenders.push(`${seat} 不在 ${purpose} 路线的 order/escalate 里`);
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
  if (offenders.length > 0) {
    lines.push(`路线偏离（带理由照派）：${offenders.join("；")}`);
  }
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
 * @returns {Promise<boolean>} 是否记成了（仅供测试观察；生产调用方不看）
 */
export async function recordRouteRotation({ purpose, lane, runId, at, routeStatePath } = {}) {
  try {
    const result = await recordRotation(
      // 缺省路径兜底在 routeCheck 一处（与核对备料同一个缺省）；测试一律注入。
      routeStatePath === undefined ? defaultRouteStatePath() : routeStatePath,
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
