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
    entry = { fresh: 0, cached: 0, name: null };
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

/** 结束时间不早于 from 的运行，逐个带上它的用量；没有可用用量的 tokens 为 null。 */
const endedSince = (rows, from) => rows
  .filter((row) => (msOf(row.terminalAt) ?? -Infinity) >= from)
  .map((row) => {
    const { fresh = null, cached = null } = row.usage ?? {};
    return { row, tokens: fresh === null && cached === null ? null : { fresh: fresh ?? 0, cached: cached ?? 0 } };
  });

/** 合计：个数、没有记录的个数、两种 token。 */
function totals(ended) {
  const sum = { runs: ended.length, unrecorded: 0, fresh: 0, cached: 0 };
  for (const { tokens } of ended) {
    if (tokens === null) sum.unrecorded += 1;
    else {
      sum.fresh += tokens.fresh;
      sum.cached += tokens.cached;
    }
  }
  return sum;
}

/** usage：lanes / projects 只列合计大于 0 的；说不清项目的归在 slug、name 都为 null 的一格。 */
function periodUsage(rows, from) {
  const ended = endedSince(rows, from);
  const lanes = new Map();
  const projects = new Map();
  for (const { row, tokens } of ended) {
    if (tokens === null || tokens.fresh + tokens.cached <= 0) continue;
    const slug = row.project?.slug ?? null;
    const project = bucketOf(projects, slug);
    project.name ??= row.project?.name ?? null;
    for (const entry of [bucketOf(lanes, ownerLaneKey(row)), project]) {
      entry.fresh += tokens.fresh;
      entry.cached += tokens.cached;
    }
  }
  return {
    ...totals(ended),
    lanes: ranked(lanes).map(([lane, { fresh, cached }]) => ({ lane, fresh, cached })),
    projects: ranked(projects).map(([slug, { name, fresh, cached }]) => ({ slug, name, fresh, cached })),
  };
}

/**
 * subscriptions：与额度的订阅一一对应、同序，不随 days 变。有每周窗口（不是逐步回补、有重置时刻）
 * 的从窗口起点算起，没有的按过去 7 天。
 */
function periodSubscriptions(rows, subscriptions, now) {
  return (subscriptions ?? []).map(({ brand, lanes, windows }) => {
    const weekly = windows.find((w) => w.windowMins === WEEKLY_WINDOW_MINS && !w.regen && msOf(w.resetsAt) !== null);
    const since = weekly === undefined ? null : msOf(weekly.resetsAt) - WEEK_MS;
    const { unrecorded, fresh, cached } = totals(endedSince(rows.filter((row) => lanes.includes(ownerLaneKey(row))), since ?? now - WEEK_MS));
    return {
      brand, lanes,
      since: since === null ? null : new Date(since).toJSON(),
      usedPercent: weekly === undefined ? null : Math.round((100 - weekly.leftPercent) * 10) / 10,
      fresh, cached, unrecorded,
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
