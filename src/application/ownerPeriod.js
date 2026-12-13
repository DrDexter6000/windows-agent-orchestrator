// src/application/ownerPeriod.js
//
// 看板"历史"页顶上那张时段卡的纯模块（GET /api/period 的数据面）：输入快照、now、
// days 与订阅列表，一次算好 counts / usage / subscriptions，全站口径、不随项目筛选
// 变。counts 与 /v2/workers.js 的 buildDay 逐项同口径（会审整场算一件、失败与超时
// 都进 errors），只是窗口可变——页面那份列表只有 24 小时且可能被截断，所以服务端
// 对整份快照一次算好。usage 按**结束时间**落在时段内的运行统计；fresh/cached 是
// 读模型行上已算好的自身用量（metrics.usageTotals 的口径），这里只加总与分组。
// 归档的运行不在读模型快照里，因此不在本统计内（runs/ 归档面是另一份读取器）。

import { TERMINAL_STATES } from "../transcript.js";
import { consultBySeatRun, ownerLaneKey } from "./ownerAttention.js";

/** 时段档位闭集：days 只取这三档（不给 days 等于 1，由路由层定缺省）。 */
export const PERIOD_DAYS = Object.freeze([1, 7, 30]);

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
// 每周额度窗口的长度（quotaBoard 投影里 windowMins 的值）：since 取这种窗口的起点。
const WEEKLY_WINDOW_MINS = 10080;

/** ISO 时刻字符串 → epoch ms；读不出（null、非串、不可解析）就是 null。 */
function msOf(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** 一组可含 null 的时刻里最早/最晚的一个；全读不出就是 null。 */
const earliest = (values) => {
  const known = values.filter((ms) => ms !== null);
  return known.length === 0 ? null : Math.min(...known);
};
const latest = (values) => {
  const known = values.filter((ms) => ms !== null);
  return known.length === 0 ? null : Math.max(...known);
};

/**
 * counts：buildDay 的五格，窗口可变。行来源是整份快照（不是 /api/workers 的截断列表）。
 * 会审席位按 consultBySeatRun 的席位→会审映射成场：dispatched 按每场最早一席的开始、
 * 结论按整场结束（consult.finished，全部席位到终态）与每场最晚一席的结束。
 */
function periodCounts(rows, seatByRun, from) {
  const within = (ms) => ms !== null && ms >= from;
  const counts = { dispatched: 0, planReview: 0, planDone: 0, deliveryReview: 0, errors: 0 };
  const sessions = new Map();
  for (const row of rows) {
    const consult = seatByRun.get(row.runId)?.consult ?? null;
    const endedMs = msOf(row.terminalAt);
    const failed = row.state === "failed" || row.state === "timed_out";
    if (failed && within(endedMs)) counts.errors += 1;
    if (consult === null) {
      if (within(msOf(row.startedAt))) counts.dispatched += 1;
      if (row.state === "completed" && within(endedMs)) counts.planDone += 1;
      continue;
    }
    const session = sessions.get(consult.groupId);
    if (session === undefined) sessions.set(consult.groupId, { seats: [row], finished: consult.finished });
    else session.seats.push(row);
  }
  for (const { seats, finished } of sessions.values()) {
    if (within(earliest(seats.map((row) => msOf(row.startedAt))))) counts.dispatched += 1;
    // 整场是否结束是映射给的整组事实；缺了才退回"看得见的席都到终态"（buildDay 同一回退）。
    const over = typeof finished === "boolean" ? finished : seats.every((row) => TERMINAL_STATES.includes(row.state));
    if (!over || !within(latest(seats.map((row) => msOf(row.terminalAt))))) continue;
    counts[seats.some((row) => row.taskType === "delivery_review") ? "deliveryReview" : "planReview"] += 1;
  }
  return counts;
}

/** 分组加总格：按键取格子，没有就新建。 */
function bucketOf(map, key) {
  let entry = map.get(key);
  if (entry === undefined) {
    entry = { fresh: 0, cached: 0, name: undefined };
    map.set(key, entry);
  }
  return entry;
}

/** 合计降序；同分按键升序、null 键垫底（顺序是确定的，不靠比较器的偶然）。 */
function ranked(entries) {
  return [...entries.entries()].sort(([leftKey, left], [rightKey, right]) => {
    const leftTotal = left.fresh + left.cached;
    const rightTotal = right.fresh + right.cached;
    if (leftTotal !== rightTotal) return rightTotal - leftTotal;
    if ((leftKey === null) !== (rightKey === null)) return leftKey === null ? 1 : -1;
    const a = leftKey ?? "";
    const b = rightKey ?? "";
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * usage：结束时间落在时段内的运行。runs 是个数；unrecorded 是其中没有可用用量的
 * 个数（快照行的 usage 为 null，或 fresh/cached 皆 null）。lanes / projects 只列
 * fresh + cached > 0 的；说不清车道/项目的行各归一格键为 null 的（projects 的
 * slug 与 name 皆 null），两种格都按合计降序、同分按键升序、null 垫底。
 */
function periodUsage(rows, from) {
  let runs = 0;
  let unrecorded = 0;
  let fresh = 0;
  let cached = 0;
  const lanes = new Map();
  const projects = new Map();
  for (const row of rows) {
    const ended = msOf(row.terminalAt);
    if (ended === null || ended < from) continue;
    runs += 1;
    const usage = row.usage ?? null;
    if (!usage || (usage.fresh === null && usage.cached === null)) {
      unrecorded += 1;
      continue;
    }
    const rowFresh = usage.fresh ?? 0;
    const rowCached = usage.cached ?? 0;
    fresh += rowFresh;
    cached += rowCached;
    if (rowFresh + rowCached <= 0) continue;
    const lane = bucketOf(lanes, ownerLaneKey(row));
    lane.fresh += rowFresh;
    lane.cached += rowCached;
    const slug = typeof row.project?.slug === "string" && row.project.slug.length > 0 ? row.project.slug : null;
    const project = bucketOf(projects, slug);
    if (project.name === undefined) {
      project.name = typeof row.project?.name === "string" && row.project.name.length > 0 ? row.project.name : null;
    }
    project.fresh += rowFresh;
    project.cached += rowCached;
  }
  return {
    runs,
    unrecorded,
    fresh,
    cached,
    lanes: ranked(lanes).map(([lane, entry]) => ({ lane, fresh: entry.fresh, cached: entry.cached })),
    projects: ranked(projects).map(([slug, entry]) => ({ slug, name: entry.name ?? null, fresh: entry.fresh, cached: entry.cached })),
  };
}

/**
 * subscriptions：与输入的订阅一一对应、同序。since 取每周窗口（windowMins 10080、
 * 不是逐步回补、有 resetsAt）的起点，usedPercent = 100 − 剩余；没有这种窗口时两者
 * 为 null。用量与未记录数一律按**过去 7 天**算（不随 days 档变），按 ownerLaneKey
 * 的车道键归属到订阅的车道。
 */
function periodSubscriptions(rows, subscriptions, now) {
  const from = now - WEEK_MS;
  return (Array.isArray(subscriptions) ? subscriptions : []).map((sub) => {
    const lanes = Array.isArray(sub?.lanes) ? sub.lanes.filter((id) => typeof id === "string") : [];
    const laneKeys = new Set(lanes);
    const weekly = (Array.isArray(sub?.windows) ? sub.windows : [])
      .find((w) => w?.windowMins === WEEKLY_WINDOW_MINS && w?.regen === false && msOf(w?.resetsAt) !== null);
    let fresh = 0;
    let cached = 0;
    let unrecorded = 0;
    for (const row of rows) {
      if (laneKeys.size === 0) break;
      const laneKey = ownerLaneKey(row);
      if (laneKey === null || !laneKeys.has(laneKey)) continue;
      const ended = msOf(row.terminalAt);
      if (ended === null || ended < from) continue;
      const usage = row.usage ?? null;
      if (!usage || (usage.fresh === null && usage.cached === null)) {
        unrecorded += 1;
        continue;
      }
      fresh += usage.fresh ?? 0;
      cached += usage.cached ?? 0;
    }
    return {
      brand: typeof sub?.brand === "string" ? sub.brand : null,
      lanes,
      since: weekly === undefined ? null : new Date(msOf(weekly.resetsAt) - WEEKLY_WINDOW_MINS * 60_000).toJSON(),
      usedPercent: typeof weekly?.leftPercent === "number" ? 100 - weekly.leftPercent : null,
      fresh,
      cached,
      unrecorded,
    };
  });
}

/**
 * 时段统计（全站口径）。
 *
 * @param {object} input
 * @param {object} input.snapshot — 读模型快照（runs 行带 usage；consults 供会审分组）
 * @param {number} input.now — 发布时刻（epoch ms）；时段 = 到它为止的 days × 24 小时
 * @param {number} input.days — PERIOD_DAYS 之一
 * @param {Array|null} input.subscriptions — quotaBoard 只读入口给出的订阅（没读到为空）
 * @returns {{days: number, counts: object, usage: object, subscriptions: Array}}
 */
export function ownerPeriod({ snapshot, now, days, subscriptions }) {
  if (!PERIOD_DAYS.includes(days)) {
    throw new TypeError(`ownerPeriod: days must be one of ${PERIOD_DAYS.join(", ")}`);
  }
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new TypeError("ownerPeriod: now must be a finite epoch ms");
  }
  const rows = (Array.isArray(snapshot?.runs) ? snapshot.runs : []).filter((row) => row !== null && typeof row === "object");
  const from = now - days * DAY_MS;
  return {
    days,
    counts: periodCounts(rows, consultBySeatRun(snapshot), from),
    usage: periodUsage(rows, from),
    subscriptions: periodSubscriptions(rows, subscriptions, now),
  };
}
