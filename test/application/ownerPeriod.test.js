// test/application/ownerPeriod.test.js
//
// 看板"历史"页时段统计的纯模块（/api/period 的数据面；路由层在
// test/isolation-infra/ownerDashboardApi.test.js）。
//
// 覆盖面（每条声称对应一个能证伪它的用例）：
//   - counts 五格：三档时段的
//     边界（恰在窗沿内/外）、会审整场算一件（dispatched / planReview /
//     deliveryReview）、未结束的场不算、失败与超时都进 errors、续接轮各算各的
//     dispatched/planDone（不按谱系并件）
//   - usage 只统计结束时间落在时段内的运行：未结束的不算、失败的算个数进
//     unrecorded、续接轮只算自己那份（快照行的 usage 已是自身用量，这里按行加总）
//   - 缓存口径两种：inputIncludesCacheRead 为 true 的行 fresh = input − cacheRead +
//     output；false 的行 fresh = input + cacheWrite + output（usage 字段由读模型经
//     metrics.usageTotals 算好，本模块只加总——两种口径的形状钉在 metrics 一侧）
//   - lanes / projects 只列 fresh + cached > 0 的，按合计降序（同分按键）；说不清
//     项目的行归进 slug/name 皆 null 的一格，说不清车道的归进 lane 为 null 的一格
//   - subscriptions 与输入一一对应、同序：每周窗口（windowMins 10080、非逐步回补、
//     有 resetsAt）给 since 与 usedPercent；没有这种窗口两者为 null；用量从
//     since 起、没有就按过去 7 天，按车道键归属；没读到额度（空表）输出空数组
//   - 纯函数不碰盘、不碰钟：now 由调用方给

import { test } from "node:test";
import assert from "node:assert/strict";

import { ownerPeriod, PERIOD_DAYS } from "../../src/application/ownerPeriod.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

/** 一行快照：给出时段统计真正读的字段，其余按"没有"处理。 */
function runRow({ runId, startedAt, terminalAt = null, state = "completed", taskType = "code", laneId = "lane-a", agentId = null, project = "proj-a", usage = null, modelRequests = null, workerQuestion = null } = {}) {
  return {
    runId,
    state,
    taskType,
    terminal: terminalAt === null ? false : true,
    startedAt: startedAt === null ? null : iso(startedAt),
    terminalAt: terminalAt === null ? null : iso(terminalAt),
    laneId,
    agentId,
    project: project === null ? null : { slug: project, name: `name-${project}` },
    usage,
    modelRequests,
    workerQuestion,
  };
}

/** 一份快照：runs + 会审组（consultBySeatRun 读 seats 的 runId/runState/replied）。 */
function snapshotOf(runs, consults = []) {
  return { generatedAt: iso(NOW), projects: [], runs, consults };
}

/** 会审组记录：一席一记录；finished 由席位运行状态推导（consultBySeatRun 的口径）。 */
function consultGroup({ consultId = "c1", seats, reviewedRunId = null, projectSlug = "proj-a" }) {
  return {
    consultId, projectSlug, createdAt: iso(NOW), reviewedRunId, q1Declared: null, declaredFields: null,
    seats: seats.map(({ runId, state = "completed", replied = true, q1 = null }) => ({ agentId: "rev", runId, runState: state, replied, q1 })),
  };
}

// =====================================================================
// counts
// =====================================================================

test("COUNTS: 普通运行进 dispatched/planDone/errors", () => {
  const runs = [
    // 时段内开始、未结束：dispatched。
    runRow({ runId: "r1", startedAt: NOW - HOUR, state: "running" }),
    // 时段内开始并完成：dispatched + planDone。
    runRow({ runId: "r2", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR }),
    // 时段内结束的失败：errors（也 startedAt 在窗内 → dispatched）。
    runRow({ runId: "r3", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, state: "failed" }),
    // 时段内结束的超时：errors。
    runRow({ runId: "r4", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, state: "timed_out" }),
    // 时段外开始的未结束运行：不进 dispatched。
    runRow({ runId: "r5", startedAt: NOW - 25 * HOUR, state: "running" }),
    // 时段外的完成与失败：都不进。
    runRow({ runId: "r6", startedAt: NOW - 30 * HOUR, terminalAt: NOW - 25 * HOUR }),
    runRow({ runId: "r7", startedAt: NOW - 30 * HOUR, terminalAt: NOW - 25 * HOUR, state: "failed" }),
  ];
  const { counts } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(counts, { dispatched: 4, planReview: 0, planDone: 1, deliveryReview: 0, errors: 2 });
});

test("COUNTS: worker 提问终态（failed / reason worker_question）不算 errors", () => {
  const question = { kind: "lead_decision_required", answeredByRunId: null, answeredAt: null };
  const runs = [
    runRow({ runId: "rq1", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, state: "failed", workerQuestion: question }),
    // 普通失败照旧进 errors，作对照。
    runRow({ runId: "rf1", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, state: "failed" }),
  ];
  const { counts } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(counts, { dispatched: 2, planReview: 0, planDone: 0, deliveryReview: 0, errors: 1 });
});

test("COUNTS: 边界——恰在窗沿（now − days×24h）那一刻算窗内，早一毫秒不算", () => {
  const from = NOW - DAY;
  const runs = [
    runRow({ runId: "edge-in-start", startedAt: from, terminalAt: from }),
    runRow({ runId: "edge-out-start", startedAt: from - 1, terminalAt: from - 1 }),
    runRow({ runId: "edge-in-end", startedAt: from - 2 * DAY, terminalAt: from }),
  ];
  const { counts } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  // dispatched 只数 edge-in-start（edge-in-end 开始在窗外）；planDone 与 errors 数两个窗内结束的。
  assert.equal(counts.dispatched, 1);
  assert.equal(counts.planDone, 2);
});

test("COUNTS: 会审整场算一件——dispatched 按最早一席、结论按整场结束与最晚一席", () => {
  const runs = [
    runRow({ runId: "seat1", startedAt: NOW - 3 * HOUR, terminalAt: NOW - HOUR }),
    runRow({ runId: "seat2", startedAt: NOW - 2 * HOUR, terminalAt: NOW - 30 * 60_000 }),
    // 同组之外再放一场没结束的：不进 planReview，但 dispatched 算一场。
    runRow({ runId: "seat3", startedAt: NOW - HOUR, terminalAt: null, state: "running" }),
    runRow({ runId: "seat4", startedAt: NOW - HOUR, terminalAt: NOW - 30 * 60_000 }),
  ];
  const consults = [
    consultGroup({ consultId: "plan-a", seats: [{ runId: "seat1" }, { runId: "seat2" }] }),
    // seat3 在快照里还没到终态：会审记录的席位状态与运行行要一致（consultBySeatRun 读记录里的 runState）。
    consultGroup({ consultId: "plan-b", seats: [{ runId: "seat3", state: "running" }, { runId: "seat4" }] }),
  ];
  const { counts } = ownerPeriod({ snapshot: snapshotOf(runs, consults), now: NOW, days: 1, subscriptions: [] });
  // dispatched：两场（各按最早一席的开始）；planReview：只有 plan-a 结束；席位不进 planDone/errors。
  assert.deepEqual(counts, { dispatched: 2, planReview: 1, planDone: 0, deliveryReview: 0, errors: 0 });
});

test("COUNTS: 交付审查场进 deliveryReview——按席位行的 taskType 认；审查席位自己失败也进 errors", () => {
  const runs = [
    runRow({ runId: "rev1", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, taskType: "delivery_review", state: "completed" }),
    runRow({ runId: "rev2", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, taskType: "delivery_review", state: "failed" }),
  ];
  const consults = [consultGroup({ consultId: "d1", seats: [{ runId: "rev1" }, { runId: "rev2" }], reviewedRunId: "r-fixed" })];
  const { counts } = ownerPeriod({ snapshot: snapshotOf(runs, consults), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(counts, { dispatched: 1, planReview: 0, planDone: 0, deliveryReview: 1, errors: 1 });
});

test("COUNTS: 会审组没有席位运行在场（席位不在快照里）时不成场——不凭空数一件", () => {
  // 组记录在，但席位 runId 都不在快照 runs 里：只在行在场时成组。
  const consults = [consultGroup({ consultId: "ghost", seats: [{ runId: "seat-x" }, { runId: "seat-y" }] })];
  const { counts } = ownerPeriod({ snapshot: snapshotOf([], consults), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(counts, { dispatched: 0, planReview: 0, planDone: 0, deliveryReview: 0, errors: 0 });
});

test("COUNTS: 续接轮各算各的 dispatched/planDone——口径是运行，不按谱系并件", () => {
  const runs = [
    runRow({ runId: "root", startedAt: NOW - 5 * HOUR, terminalAt: NOW - 4 * HOUR }),
    runRow({ runId: "next", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR }),
  ];
  const { counts } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(counts, { dispatched: 2, planReview: 0, planDone: 2, deliveryReview: 0, errors: 0 });
});

test("COUNTS: 7 天窗把 3 天前的运行也数进来，1 天窗不数", () => {
  const runs = [runRow({ runId: "old", startedAt: NOW - 3 * DAY, terminalAt: NOW - 3 * DAY })];
  assert.equal(ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] }).counts.dispatched, 0);
  const seven = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 7, subscriptions: [] });
  assert.deepEqual(seven.counts, { dispatched: 1, planReview: 0, planDone: 1, deliveryReview: 0, errors: 0 });
});

// =====================================================================
// usage：结束时间落在时段内的运行；fresh/cached 加总
// =====================================================================

test("USAGE: 只数结束时间在窗内的运行；没结束、没结束时间的都不数", () => {
  const runs = [
    runRow({ runId: "a", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, usage: { fresh: 10, cached: 5 } }),
    runRow({ runId: "b", startedAt: NOW - HOUR, state: "running", usage: { fresh: 999, cached: 999 } }),
    runRow({ runId: "c", startedAt: NOW - 2 * DAY, terminalAt: NOW - 2 * DAY, usage: { fresh: 999, cached: 999 } }),
  ];
  const { usage } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(usage, {
    runs: 1, unrecorded: 0, fresh: 10, cached: 5,
    lanes: [{ lane: "lane-a", fresh: 10, cached: 5 }],
    projects: [{ slug: "proj-a", name: "name-proj-a", fresh: 10, cached: 5 }],
  });
});

test("USAGE: 没有可用用量的运行单列 unrecorded，不进 fresh/cached、不进 lanes/projects", () => {
  const runs = [
    runRow({ runId: "a", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, usage: null }),
    runRow({ runId: "b", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, usage: { fresh: 7, cached: 0 } }),
    runRow({ runId: "c", startedAt: NOW - HOUR, terminalAt: NOW - HOUR }),
  ];
  const { usage } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.equal(usage.runs, 3);
  assert.equal(usage.unrecorded, 2);
  assert.deepEqual([usage.fresh, usage.cached], [7, 0]);
  assert.deepEqual(usage.lanes, [{ lane: "lane-a", fresh: 7, cached: 0 }]);
});

test("USAGE: lanes/projects 只列 fresh+cached>0 的，按合计降序、同分按键升序；说不清的归 null 格", () => {
  const runs = [
    // lane-b 合计最大 → 第一；lane-a 与 lane-c 同分（30）→ 按键升序；lane-zero 全 0 不列。
    runRow({ runId: "a", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-b", project: "proj-a", usage: { fresh: 40, cached: 60 } }),
    runRow({ runId: "b", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-c", project: "proj-b", usage: { fresh: 30, cached: 0 } }),
    runRow({ runId: "c", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-a", project: "proj-a", usage: { fresh: 20, cached: 10 } }),
    runRow({ runId: "d", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-zero", project: "proj-d", usage: { fresh: 0, cached: 0 } }),
    // 说不清车道（laneId/agentId 都没有）：归 lane 为 null 的一格。
    runRow({ runId: "e", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: null, project: "proj-a", usage: { fresh: 5, cached: 0 } }),
    // 说不清项目：归 slug/name 皆 null 的一格。
    runRow({ runId: "f", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: null, project: null, usage: { fresh: 3, cached: 0 } }),
    // 同一项目的两行相加。
    runRow({ runId: "g", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: null, project: "proj-a", usage: { fresh: 2, cached: 0 } }),
    runRow({ runId: "h", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: null, project: "proj-b", usage: { fresh: 8, cached: 0 } }),
  ];
  const { usage } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(usage.lanes, [
    { lane: "lane-b", fresh: 40, cached: 60 },
    { lane: "lane-a", fresh: 20, cached: 10 },
    { lane: "lane-c", fresh: 30, cached: 0 },
    { lane: null, fresh: 18, cached: 0 },
  ]);
  assert.deepEqual(usage.projects, [
    { slug: "proj-a", name: "name-proj-a", fresh: 67, cached: 70 },
    { slug: "proj-b", name: "name-proj-b", fresh: 38, cached: 0 },
    { slug: null, name: null, fresh: 3, cached: 0 },
  ]);
});

test("USAGE: 同分按键——项目格的 null slug 与实格同分时垫底是确定的，不靠比较器的偶然", () => {
  const runs = [
    runRow({ runId: "a", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, project: "proj-b", usage: { fresh: 8, cached: 0 } }),
    runRow({ runId: "b", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, project: null, usage: { fresh: 8, cached: 0 } }),
  ];
  const { usage } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(usage.projects, [
    { slug: "proj-b", name: "name-proj-b", fresh: 8, cached: 0 },
    { slug: null, name: null, fresh: 8, cached: 0 },
  ]);
});

test("USAGE: 车道键用 ownerLaneKey 的口径——没有 laneId 时回退 agentId", () => {
  const runs = [runRow({ runId: "a", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: null, agentId: "fallback-lane", usage: { fresh: 3, cached: 0 } })];
  const { usage } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(usage.lanes, [{ lane: "fallback-lane", fresh: 3, cached: 0 }]);
});

// =====================================================================
// subscriptions：一一对应、同序；每周窗口与 7 天用量
// =====================================================================

// The quota board gives one decimal; the period answer is a whole percent.
const weeklyWindow = (resetsAt) => ({ windowMins: 10080, leftPercent: 42.3, resetsAt: iso(resetsAt), regen: false });
const shortWindow = (resetsAt) => ({ windowMins: 300, leftPercent: 10, resetsAt: iso(resetsAt), regen: false });
const regenWindow = (resetsAt) => ({ windowMins: 10080, leftPercent: 1, resetsAt: iso(resetsAt), regen: true });

test("SUBSCRIPTIONS: 与输入一一对应、同序；每周窗口给 since 与 usedPercent", () => {
  const resetsAt = NOW + 3 * DAY;
  const subs = [
    { brand: "glm", lanes: ["glm-flash"], status: "ok", windows: [shortWindow(NOW), weeklyWindow(resetsAt)], balances: [] },
    { brand: "deepseek", lanes: ["deepseek-flash"], status: "ok", windows: [shortWindow(NOW)], balances: [] },
  ];
  const out = ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 1, subscriptions: subs }).subscriptions;
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    brand: "glm", lanes: ["glm-flash"],
    since: iso(resetsAt - 7 * DAY), usedPercent: 58, fresh: 0, cached: 0, unrecorded: 0,
  });
  // 没有每周窗口：since 与 usedPercent 皆 null。
  assert.deepEqual(out[1], {
    brand: "deepseek", lanes: ["deepseek-flash"],
    since: null, usedPercent: null, fresh: 0, cached: 0, unrecorded: 0,
  });
});

test("SUBSCRIPTIONS: 逐步回补的每周窗口不算'整份重置'的那种——since/usedPercent 为 null", () => {
  const subs = [{ brand: "glm", lanes: ["glm-flash"], status: "ok", windows: [regenWindow(NOW + DAY)], balances: [] }];
  const [out] = ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 1, subscriptions: subs }).subscriptions;
  assert.deepEqual([out.since, out.usedPercent], [null, null]);
});

test("SUBSCRIPTIONS: 用量从每周窗口的起点算、按车道键归属；unrecorded 同口径", () => {
  const resetsAt = NOW + DAY;
  const subs = [
    { brand: "glm", lanes: ["glm-flash"], status: "ok", windows: [weeklyWindow(resetsAt)], balances: [] },
    { brand: "kimi", lanes: ["kimi"], status: "ok", windows: [weeklyWindow(resetsAt)], balances: [] },
  ];
  const runs = [
    // 上个周期的最后一刻结束：过去 7 天之内，但不在本周额度里。
    runRow({ runId: "old", startedAt: NOW - 8 * DAY, terminalAt: NOW - 6 * DAY - 1, laneId: "glm-flash", usage: { fresh: 100, cached: 0 } }),
    // 正好在重置那一刻结束：算 glm。
    runRow({ runId: "edge", startedAt: NOW - 7 * DAY, terminalAt: NOW - 6 * DAY, laneId: "glm-flash", usage: { fresh: 10, cached: 1 } }),
    // 窗内：glm 两行相加。
    runRow({ runId: "g1", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "glm-flash", usage: { fresh: 20, cached: 2 } }),
    runRow({ runId: "g2", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "glm-flash", usage: { fresh: 30, cached: 3 } }),
    // 未记录的 glm 运行：进 unrecorded。
    runRow({ runId: "g3", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "glm-flash", usage: null }),
    // kimi 的在跑（未结束）运行：不结束不算。
    runRow({ runId: "k1", startedAt: NOW - HOUR, state: "running", laneId: "kimi", usage: { fresh: 5, cached: 0 } }),
    // kimi 的失败运行：进 unrecorded。
    runRow({ runId: "k2", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, state: "failed", laneId: "kimi", usage: null }),
    // 别的车道：两个订阅都不算。
    runRow({ runId: "o1", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "other", usage: { fresh: 9, cached: 9 } }),
  ];
  const out = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: subs }).subscriptions;
  assert.deepEqual(out[0], { brand: "glm", lanes: ["glm-flash"], since: iso(resetsAt - 7 * DAY), usedPercent: 58, fresh: 60, cached: 6, unrecorded: 1 });
  assert.deepEqual(out[1], { brand: "kimi", lanes: ["kimi"], since: iso(resetsAt - 7 * DAY), usedPercent: 58, fresh: 0, cached: 0, unrecorded: 1 });
});

test("SUBSCRIPTIONS: 重置时刻刚过、额度还没重读——上一周的百分比不再报，按过去 7 天算", () => {
  const subs = [{ brand: "glm", lanes: ["glm-flash"], status: "ok", windows: [weeklyWindow(NOW - 5 * 60_000)], balances: [] }];
  const runs = [runRow({ runId: "before", startedAt: NOW - 7 * DAY - HOUR, terminalAt: NOW - 7 * DAY - 60_000, laneId: "glm-flash", usage: { fresh: 1, cached: 0 } })];
  const [out] = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: subs }).subscriptions;
  assert.deepEqual([out.since, out.usedPercent, out.fresh], [null, null, 0]);
});

test("SUBSCRIPTIONS: 用量窗口不随 days 变——30 天档的订阅用量仍是过去 7 天", () => {
  const subs = [{ brand: "glm", lanes: ["glm-flash"], status: "ok", windows: [], balances: [] }];
  const runs = [
    runRow({ runId: "in7", startedAt: NOW - 3 * DAY, terminalAt: NOW - 3 * DAY, laneId: "glm-flash", usage: { fresh: 1, cached: 0 } }),
    runRow({ runId: "in20", startedAt: NOW - 20 * DAY, terminalAt: NOW - 20 * DAY, laneId: "glm-flash", usage: { fresh: 2, cached: 0 } }),
  ];
  const [out] = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 30, subscriptions: subs }).subscriptions;
  assert.deepEqual([out.fresh, out.cached, out.unrecorded], [1, 0, 0]);
});

test("SUBSCRIPTIONS: 没读到额度（空表）与没有注入——空数组", () => {
  assert.deepEqual(ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 1, subscriptions: [] }).subscriptions, []);
  assert.deepEqual(ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 1, subscriptions: null }).subscriptions, []);
});

test("SUBSCRIPTIONS: 车道键回退 agentId 也认得（ownerLaneKey 口径）", () => {
  const subs = [{ brand: "glm", lanes: ["glm-flash"], status: "ok", windows: [], balances: [] }];
  const runs = [runRow({ runId: "a", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: null, agentId: "glm-flash", usage: { fresh: 4, cached: 0 } })];
  const [out] = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: subs }).subscriptions;
  assert.deepEqual([out.fresh, out.unrecorded], [4, 0]);
});

// =====================================================================
// speed：第 312 批 —— 车道 × basis 的生成速度（总输出 ÷ 总生成时长）
// =====================================================================

test("SPEED: 按车道 × basis 汇总；decode/step 与 turn 分开；窗口外运行排除；无 model_request 不计", () => {
  const runs = [
    runRow({
      runId: "a1", startedAt: NOW - 3 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: {
        decode: { outputTokens: 100, generationMs: 1000, requests: 1, ttftP50Ms: 200, ttftMs: [200] },
        turn: { outputTokens: 20, generationMs: 1000, requests: 1, excludesToolTime: true },
      },
    }),
    runRow({
      runId: "a2", startedAt: NOW - 3 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: {
        decode: { outputTokens: 300, generationMs: 2000, requests: 2, ttftP50Ms: 400, ttftMs: [300, 500] },
      },
    }),
    runRow({
      runId: "b1", startedAt: NOW - 3 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-b",
      modelRequests: { step: { outputTokens: 80, generationMs: 500, requests: 4 } },
    }),
    // 第 312 批修订：generationMs ≤ 0 的样组成对排除，零时长样本的输出不能混进别的样本的时长。
    runRow({
      runId: "zero", startedAt: NOW - 3 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: {
        decode: { outputTokens: 9999, generationMs: 0, requests: 1, ttftP50Ms: 1, ttftMs: [1] },
      },
    }),
    runRow({ runId: "empty", startedAt: NOW - 3 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-a", modelRequests: null }),
    // 窗外（2 天前结束）的 decode 不计入 24 小时窗。
    runRow({
      runId: "old", startedAt: NOW - 3 * DAY, terminalAt: NOW - 2 * DAY, laneId: "lane-a",
      modelRequests: { decode: { outputTokens: 9999, generationMs: 1000, requests: 1, ttftP50Ms: 9999, ttftMs: [9999] } },
    }),
  ];
  const { speed } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(speed, [
    // 总输出 ÷ 总时长 = 400 ÷ 3s = 133.333...，不是 (100 + 150)/2 = 125。
    { lane: "lane-a", basis: "decode", tokensPerSec: 400 / 3, ttftP50Ms: 300, requests: 3 },
    { lane: "lane-a", basis: "turn", tokensPerSec: 20, requests: 1 },
    { lane: "lane-b", basis: "step", tokensPerSec: 160, requests: 4 },
  ]);
  const seven = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 7, subscriptions: [] }).speed;
  assert.equal(seven.find((row) => row.lane === "lane-a" && row.basis === "decode").requests, 4,
    "7 天窗包含 2 天前的运行");
});

test("SPEED: 总输出 ÷ 总时长 ≠ 各次速度的平均（构造反例）", () => {
  const runs = [
    runRow({ runId: "s1", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: { decode: { outputTokens: 100, generationMs: 1000, requests: 1, ttftP50Ms: 10, ttftMs: [10] } } }),
    runRow({ runId: "s2", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: { decode: { outputTokens: 300, generationMs: 2000, requests: 1, ttftP50Ms: 20, ttftMs: [20] } } }),
  ];
  const [decode] = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] }).speed;
  assert.ok(Math.abs(decode.tokensPerSec - 400 / 3) < 1e-9, "总输出÷总时长 = 400/3s");
  assert.notEqual(decode.tokensPerSec, ((100 / 1) + (300 / 2)) / 2, "不是各次速度的平均（125）");
  assert.equal(decode.ttftP50Ms, 15, "两行各一个首字样本的中位数");
});

test("SPEED: 没有 model_request 的运行不计入也不当 0", () => {
  const runs = [runRow({ runId: "x", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-a" })];
  assert.deepEqual(ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] }).speed, []);
  assert.deepEqual(ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 1, subscriptions: [] }).speed, []);
});

// =====================================================================
// 输出形状与参数
// =====================================================================

test("SHAPE: days 原样回显；PERIOD_DAYS 是闭集 1/7/30；非法 days 抛 TypeError", () => {
  assert.deepEqual(PERIOD_DAYS, [1, 7, 30]);
  assert.equal(ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 7, subscriptions: [] }).days, 7);
  for (const bad of [0, -1, 2, 1.5, "7", null, undefined]) {
    assert.throws(() => ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: bad, subscriptions: [] }), TypeError, `days=${bad}`);
  }
});

test("SHAPE: 空快照给全零——counts 全 0、usage 全 0 且 lanes/projects 为空数组", () => {
  const out = ownerPeriod({ snapshot: snapshotOf([]), now: NOW, days: 7, subscriptions: [] });
  assert.deepEqual(out.counts, { dispatched: 0, planReview: 0, planDone: 0, deliveryReview: 0, errors: 0 });
  assert.deepEqual(out.usage, { runs: 0, unrecorded: 0, fresh: 0, cached: 0, lanes: [], projects: [] });
  assert.deepEqual(out.speed, []);
});

test("SPEED: turn 口径只计带 excludesToolTime=true 的新样本，旧 turn 样本排除；decode/step 不受影响", () => {
  const runs = [
    runRow({
      runId: "legacy-turn", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: {
        decode: { outputTokens: 100, generationMs: 1000, requests: 1 },
        turn: { outputTokens: 9999, generationMs: 1000, requests: 5 },
      },
    }),
    runRow({
      runId: "new-turn", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-a",
      modelRequests: {
        step: { outputTokens: 50, generationMs: 500, requests: 1 },
        turn: { outputTokens: 400, generationMs: 2000, requests: 2, excludesToolTime: true },
      },
    }),
    runRow({
      runId: "legacy-only-turn", startedAt: NOW - 2 * HOUR, terminalAt: NOW - HOUR, laneId: "lane-b",
      modelRequests: {
        turn: { outputTokens: 240, generationMs: 10000, requests: 1 },
      },
    }),
  ];
  const { speed } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.deepEqual(speed, [
    { lane: "lane-a", basis: "decode", tokensPerSec: 100, requests: 1 },
    { lane: "lane-a", basis: "step", tokensPerSec: 100, requests: 1 },
    { lane: "lane-a", basis: "turn", tokensPerSec: 200, requests: 2 },
  ]);
});

test("USAGE: 混入未上报缓存的运行按已知子集与总用量分开累加（顶栏与车道/项目同口径）", () => {
  const runs = [
    runRow({ runId: "k1", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-a", project: "proj-a", usage: { fresh: 20, cached: 80 } }),
    runRow({ runId: "m1", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-mix", project: "proj-mix", usage: { fresh: 10, cached: 40 } }),
    runRow({ runId: "m2", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-mix", project: "proj-mix", usage: { fresh: 50, cached: 0, cacheKnown: false } }),
    runRow({ runId: "u1", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-b", project: "proj-b", usage: { fresh: 70, cached: 0, cacheKnown: false } }),
  ];
  const { usage } = ownerPeriod({ snapshot: snapshotOf(runs), now: NOW, days: 1, subscriptions: [] });
  assert.equal(usage.fresh, 150);
  assert.equal(usage.cached, 120);
  // 顶栏已知子集：k1(20+80) + m1(10+40) = knownCached 120, knownTotal 150（u1 与 m2 不拉低分母）
  assert.equal(usage.cacheKnownCached, 120);
  assert.equal(usage.cacheKnownTotal, 150);
  assert.deepEqual(usage.lanes, [
    { lane: "lane-a", fresh: 20, cached: 80 },
    { lane: "lane-mix", fresh: 60, cached: 40, cacheKnownCached: 40, cacheKnownTotal: 50 },
    { lane: "lane-b", fresh: 70, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0 },
  ]);
  assert.deepEqual(usage.projects, [
    { slug: "proj-a", name: "name-proj-a", fresh: 20, cached: 80 },
    { slug: "proj-mix", name: "name-proj-mix", fresh: 60, cached: 40, cacheKnownCached: 40, cacheKnownTotal: 50 },
    { slug: "proj-b", name: "name-proj-b", fresh: 70, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0 },
  ]);

  const allUnknown = ownerPeriod({
    snapshot: snapshotOf([
      runRow({ runId: "u3", startedAt: NOW - HOUR, terminalAt: NOW - HOUR, laneId: "lane-b", project: "proj-b", usage: { fresh: 50, cached: 0, cacheKnown: false } }),
    ]),
    now: NOW, days: 1, subscriptions: [],
  }).usage;
  assert.equal(allUnknown.cacheKnownCached, 0);
  assert.equal(allUnknown.cacheKnownTotal, 0, "全部未上报缓存时已知分母为 0（界面显示 —）");
});
