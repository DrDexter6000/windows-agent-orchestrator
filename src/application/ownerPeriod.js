// src/application/ownerPeriod.js
//
// 看板"历史"页顶上那张时段卡的纯模块（GET /api/period 的数据面）：输入快照、now、
// days 与订阅列表，一次算好 counts / usage / subscriptions，全站口径、不随项目筛选
// 变。counts 里会审整场算一件、失败与超时都进 errors（worker 提问终态不算失败，不进 errors）；
// 页面那份列表只有 24 小时且可能被截断，所以在服务端对整份快照一次算好。usage 按**结束时间**
// 落在时段内的运行统计；fresh/cached 是读模型行上已算好的自身用量（metrics.usageTotals 的口径），
// 这里只加总与分组。
// 归档的运行不在读模型快照里，因此不在本统计内（runs/ 归档面是另一份读取器）。

import { consultBySeatRun, ownerLaneKey } from "./ownerAttention.js";
import { MODEL_REQUEST_BASES } from "../runEvent.js";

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
 * counts：行来源是整份快照（不是 /api/workers 的截断列表）。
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
    const question = (row.workerQuestion !== null && typeof row.workerQuestion === "object")
      || row.failure?.category === "worker_question";
    const failed = !question && (row.state === "failed" || row.state === "timed_out");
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
    if (!finished || !within(latest(seats.map((row) => msOf(row.terminalAt))))) continue;
    counts[seats.some((row) => row.taskType === "delivery_review") ? "deliveryReview" : "planReview"] += 1;
  }
  return counts;
}

/** 分组/汇总格：总数按全部运行累加；已知缓存子集只累加 cacheKnown !== false 的运行。 */
function createUsageBucket() {
  return { fresh: 0, cached: 0, knownCached: 0, knownTotal: 0, hasUnknownCache: false, name: null };
}

function addUsageToBucket(bucket, usage) {
  bucket.fresh += usage.fresh;
  bucket.cached += usage.cached;
  if (usage.cacheKnown === false) {
    if (usage.fresh + usage.cached > 0) bucket.hasUnknownCache = true;
    return;
  }
  bucket.knownCached += usage.cached;
  bucket.knownTotal += usage.fresh + usage.cached;
}

function withKnownCachePair(base, bucket) {
  if (bucket.hasUnknownCache) {
    return { ...base, cacheKnownCached: bucket.knownCached, cacheKnownTotal: bucket.knownTotal };
  }
  return base;
}

/** 分组加总格：按键取格子，没有就新建。 */
function bucketOf(map, key) {
  let entry = map.get(key);
  if (entry === undefined) {
    entry = createUsageBucket();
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

/** 结束时间不早于 from 的运行。 */
const endedSince = (rows, from) => rows.filter((row) => (msOf(row.terminalAt) ?? -Infinity) >= from);

/** 合计：个数、没有记录的个数、两种 token（混入未知缓存时另带已知子集对）。 */
function totals(ended) {
  const bucket = createUsageBucket();
  let unrecorded = 0;
  for (const { usage } of ended) {
    if (usage === null) unrecorded += 1;
    else addUsageToBucket(bucket, usage);
  }
  return withKnownCachePair(
    { runs: ended.length, unrecorded, fresh: bucket.fresh, cached: bucket.cached },
    bucket,
  );
}

/** usage：lanes / projects 只列合计大于 0 的；说不清项目的归在 slug、name 都为 null 的一格。 */
function periodUsage(rows, from) {
  const ended = endedSince(rows, from);
  const lanes = new Map();
  const projects = new Map();
  for (const row of ended) {
    const { usage } = row;
    if (usage === null || usage.fresh + usage.cached <= 0) continue;
    const slug = row.project?.slug ?? null;
    const project = bucketOf(projects, slug);
    project.name ??= row.project?.name ?? null;
    for (const entry of [bucketOf(lanes, ownerLaneKey(row)), project]) {
      addUsageToBucket(entry, usage);
    }
  }
  return {
    ...totals(ended),
    lanes: ranked(lanes).map(([lane, entry]) => withKnownCachePair({ lane, fresh: entry.fresh, cached: entry.cached }, entry)),
    projects: ranked(projects).map(([slug, entry]) => withKnownCachePair({ slug, name: entry.name, fresh: entry.fresh, cached: entry.cached }, entry)),
  };
}

function medianOf(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const nonNegativeFinite = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0;

/**
 * 第 312 批：按车道 × basis 的生成速度（跟随 days 的结束时间窗）。速度 = 总输出 ÷
 * 总生成时长（不是各次速度的平均）；decode/step 与 turn 分开给，不合并；没有
 * model_request 的运行不计入、也不当 0。ttftP50Ms 只给 decode（有首字样本时）。
 */
function periodSpeed(rows, from) {
  const groups = new Map();
  for (const row of endedSince(rows, from)) {
    const requests = row.modelRequests;
    if (requests === null || typeof requests !== "object" || Array.isArray(requests)) continue;
    const lane = ownerLaneKey(row);
    for (const basis of MODEL_REQUEST_BASES) {
      const group = requests[basis];
      if (group === null || typeof group !== "object" || Array.isArray(group)) continue;
      // 第 325 批：turn 口径只计入带 excludesToolTime:true 的新样本，旧样本排除。
      if (basis === "turn" && group.excludesToolTime !== true) continue;
      if (!Number.isInteger(group.requests) || group.requests <= 0) continue;
      if (!nonNegativeFinite(group.outputTokens)) continue;
      // 第 312 批修订：generationMs ≤ 0 的样组成对排除（token 和时长一起排除），
      // 不让零时长样本的输出混进其它样本的总时长做分子。
      if (!nonNegativeFinite(group.generationMs) || group.generationMs <= 0) continue;
      const key = `${lane ?? "\u0000"}\u0000${basis}`;
      let bucket = groups.get(key);
      if (bucket === undefined) {
        bucket = {
          lane, basis, outputTokens: 0, generationMs: 0, requests: 0,
          ...(basis === "decode" ? { ttftMs: [] } : {}),
        };
        groups.set(key, bucket);
      }
      bucket.outputTokens += group.outputTokens;
      bucket.generationMs += group.generationMs;
      bucket.requests += group.requests;
      if (basis === "decode") {
        if (Array.isArray(group.ttftMs)) {
          for (const value of group.ttftMs) if (nonNegativeFinite(value)) bucket.ttftMs.push(value);
        } else if (nonNegativeFinite(group.ttftP50Ms)) {
          bucket.ttftMs.push(group.ttftP50Ms);
        }
      }
    }
  }
  const basisOrder = (basis) => MODEL_REQUEST_BASES.indexOf(basis);
  const entries = [...groups.values()]
    .filter((bucket) => bucket.generationMs > 0)
    .map((bucket) => {
      const out = {
        lane: bucket.lane,
        basis: bucket.basis,
        tokensPerSec: bucket.outputTokens / (bucket.generationMs / 1000),
        requests: bucket.requests,
      };
      if (bucket.basis === "decode") {
        const ttft = medianOf(bucket.ttftMs);
        if (ttft !== null) out.ttftP50Ms = ttft;
      }
      return out;
    })
    .sort((a, b) => {
      if ((a.lane === null) !== (b.lane === null)) return a.lane === null ? 1 : -1;
      const leftLane = a.lane ?? "";
      const rightLane = b.lane ?? "";
      if (leftLane !== rightLane) return leftLane < rightLane ? -1 : 1;
      return basisOrder(a.basis) - basisOrder(b.basis);
    });
  return entries;
}

/**
 * subscriptions：与额度的订阅一一对应、同序，不随 days 变。有每周窗口（不是逐步回补、重置时刻还没到）
 * 的从窗口起点算起，没有的按过去 7 天。重置时刻已过 = 手上的额度是上一周的，等下一次读取。
 */
function periodSubscriptions(rows, subscriptions, now) {
  return (subscriptions ?? []).map(({ brand, lanes, windows }) => {
    const weekly = windows.find((w) => w.windowMins === WEEKLY_WINDOW_MINS && !w.regen && msOf(w.resetsAt) > now);
    const since = weekly === undefined ? null : msOf(weekly.resetsAt) - WEEK_MS;
    const { unrecorded, fresh, cached } = totals(endedSince(rows.filter((row) => lanes.includes(ownerLaneKey(row))), since ?? now - WEEK_MS));
    return {
      brand, lanes,
      since: since === null ? null : new Date(since).toJSON(),
      usedPercent: weekly === undefined ? null : Math.round(100 - weekly.leftPercent),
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
 * @returns {{days: number, counts: object, usage: object, speed: Array, subscriptions: Array}}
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
    speed: periodSpeed(rows, from),
    subscriptions: periodSubscriptions(rows, subscriptions, now),
  };
}
