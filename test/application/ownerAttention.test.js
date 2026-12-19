// test/application/ownerAttention.test.js
//
// 第 140c 批（决定 0131）：Owner 看板的事项推导 deriveOwnerAttention，以及同源的两个纯
// 选择函数——Workers 默认范围（selectOwnerWorkers）与车道汇总（ownerLanes）。
//
// 夹具纪律：全部用手写的快照对象（形状取自 ownerReadModel.snapshot 的返回值），不读盘、
// 不调 git、不起服务；时间一律是 NOW 之前的相对时刻，所以每个阈值都有"恰好不越过 /
// 越过一毫秒"两侧的用例。
//
// 覆盖面（每条声称对应一个能证伪它的用例）：
//   - consult_split：不一致 / FIX_FIRST 成立；一致、Q1 全空、未声明 Q1、找不到被审运行
//     不成立；裁决 / 被取代解除；解除不了也确认不了时是 unknown
//   - 交付验证类：failed / unavailable 成立且 unavailable 不当作通过；passed、pending 不
//     成立（pending 计入 verifying）；复验通过、裁决、被取代三种解除；收口判定不清
//   - delivery_ambiguous：有交付记录（commit 读得到或 ambiguous 为真）才成立；没有交付记录
//     的失败 / 中止运行不算交付事项，也不进 Workers 默认范围
//   - awaiting_decision：超过 60 分钟才列；取代判定不了时照样列但标 unknown；收口时刻读不
//     到时是 unknown
//   - branchPresent 三值：true 才列；false 不列（已裁决的也不进 resolved）；null 不列、
//     计入 deliveryUnobservable
//   - 额度：按车道键分组取最后一次观测；quota_exhausted 进 decide、rate_limited / overloaded
//     进 anomalies，都带 capacityCode；同一运行的 failed 异常照留；后续成功解除；第 248 批：
//     runIds / projectSlugs 只列本轮的观测（同车道最近一次成功之后的那些；已了结取解除之前
//     那一轮；算不出起点时只留距最后一条观测 24 小时以内的那几条），第 250 批：证据也只取
//     本轮（按观测时刻升序的最多 10 条，解除证据附在末尾），不把几个月前的老运行拉回看板、
//     也不让它们回到 Copy for the Lead 的引用里；6 小时与 24 小时两侧；车道键回退 agentId；
//     没有车道键、观测时刻读不到不成立
//   - 24 小时窗口按种类：failed 与额度未了结项按证据时刻；交付类与会审事项不设年龄窗口；
//     已了结一律按 resolvedAt（失败 / 额度证据多老都不影响已了结栏）
//   - failed：后续成功（同谱系 / retryOf，且 startedAt >= 失败 terminalAt；并发兄弟不算）、
//     裁决解除；后续在跑与看不到后续两种 followUp（running 同样只认失败之后才开始的运行）；
//     只给 failure.{category, code}
//   - silent / process_only：超过 30 分钟才列；只有现时状态，不进 resolved
//   - 项目归属：projectSlugs（会审含会审所在项目与被审运行项目，其余含全部 runIds 的项目）；
//     Workers 的 attentionIds 与 /api/attention 同一筛选
//   - 读不到的运行不产生任何事项；稳定 id；kind / state / resolution / followUp 的闭集（每一种
//     都真的会出现）；resolved 的 24 小时窗口与排序；counts 与列表一致；标题取谱系根；
//     Workers 默认范围与排序；车道汇总

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  OWNER_ATTENTION_ANOMALY_KINDS,
  OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX,
  OWNER_ATTENTION_CAPACITY_FRESH_MS,
  OWNER_ATTENTION_DECIDE_AFTER_MS,
  OWNER_ATTENTION_DECIDE_KINDS,
  OWNER_ATTENTION_FOLLOW_UPS,
  OWNER_ATTENTION_HANDLING_EVIDENCE,
  OWNER_ATTENTION_HANDLING_KINDS,
  OWNER_ATTENTION_KINDS,
  OWNER_ATTENTION_QUIET_AFTER_MS,
  OWNER_ATTENTION_RESOLUTIONS,
  OWNER_ATTENTION_STATES,
  OWNER_ATTENTION_WINDOW_MS,
  consultSeatsArrived,
  consultBySeatRun,
  deriveOwnerAttention,
  ownerLanes,
  ownerRunTitles,
  selectOwnerWorkers,
} from "../../src/application/ownerAttention.js";
import { consultFailureVerdict, consultFollowsDescendants } from "../../src/application/consultFailures.js";

// ===== 夹具 =====

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const MINUTE = 60_000;
const HOUR = 3_600_000;
/** NOW 之前 ms 毫秒的 ISO 时刻。 */
const ago = (ms) => new Date(NOW - ms).toISOString();
const ALPHA = { slug: "alpha", name: "Alpha", repo: "available", branchesObservedAt: ago(0), consultRecords: "available" };
const BETA = { slug: "beta", name: "Beta", repo: "available", branchesObservedAt: ago(0), consultRecords: "available" };
const NONE = { status: "none", reason: null };
const LANE = { laneId: "glm-pro", agentId: "glm-pro" };

/** 一个"读得出"的运行行；缺省是已完成的根运行。字段集与 ownerReadModel.projectRun 一致。 */
function run(overrides = {}) {
  const runId = overrides.runId ?? "run_a";
  return {
    runId,
    project: { slug: "alpha", name: "Alpha" },
    availability: "ok",
    state: "completed",
    terminal: true,
    liveness: "terminal",
    stage: "terminal",
    agentId: "glm-pro",
    laneId: "glm-pro",
    roleId: "coder",
    readOnly: false,
    deliveryRequested: true,
    title: `任务 ${runId}`,
    titleBasis: "first_line",
    taskType: "code",
    typeBasis: "persisted",
    startedAt: ago(5 * HOUR),
    terminalAt: ago(4 * HOUR),
    stageSince: ago(5 * HOUR),
    lastEffectAt: ago(4 * HOUR),
    quietSince: ago(5 * HOUR),
    lastVitalAt: ago(4 * HOUR),
    lastProcessActiveAt: null,
    retryOf: null,
    parentRunId: null,
    delivery: null,
    failure: null,
    workerQuestion: null,
    capacity: null,
    lineageRootRunId: runId,
    lineageRootConflict: false,
    // 第 238 批：谱系根转录里的 run.lineage_closed 时间（没有就是 null）。
    lineageClosedAt: null,
    supersessionUndeterminable: false,
    legalDecision: null,
    supersededByRunId: null,
    ...overrides,
  };
}

/** 读不出的运行行（availability 非 ok 时读模型给的全部空值形状）。 */
const unreadable = (overrides = {}) => run({
  availability: "unreadable", project: null, state: null, terminal: null, liveness: "unknown", stage: "stage_unknown",
  agentId: null, laneId: null, roleId: null, readOnly: null, deliveryRequested: null, title: null, titleBasis: null,
  taskType: null, typeBasis: null, startedAt: null, terminalAt: null, stageSince: null, lastEffectAt: null,
  quietSince: null, lastVitalAt: null, lastProcessActiveAt: null, retryOf: null, parentRunId: null, delivery: null,
  failure: null, workerQuestion: null, capacity: null, lineageRootRunId: null, lineageRootConflict: null, supersessionUndeterminable: null,
  legalDecision: null, supersededByRunId: null,
  ...overrides,
});

/** 一个仍在跑的运行。 */
const live = (overrides = {}) => run({
  state: "running", terminal: false, liveness: "progress", stage: "active", deliveryRequested: false,
  ...overrides,
});

/** 交付事实（projectDelivery 的形状）；缺省是验证通过、待裁决、分支还在的已收口交付。 */
function delivered(overrides = {}) {
  return {
    settlement: { status: "settled", reason: "delivery_settled" },
    commit: "c".repeat(40),
    verification: { status: "passed", reverify: NONE },
    acceptance: { status: "pending", decidedAt: null },
    settledAt: ago(4 * HOUR),
    ambiguous: false,
    packagingFailure: null,
    isolationFailure: null,
    branchPresent: true,
    // 第 238 批：交付提交落在哪些本地分支上的观测（读模型的 delivery.branches）。
    branches: null,
    ...overrides,
  };
}
const FAILED_VERIFICATION = { status: "failed", reverify: NONE };
/** 刚收口不到 60 分钟的交付：不触发"等裁决"，用在只关心别的事项的用例里。 */
const fresh = (overrides = {}) => delivered({ settledAt: ago(30 * MINUTE), ...overrides });

/** 一个失败的运行（没有交付、没有额度证据）。 */
const failedRun = (overrides = {}) => run({
  state: "failed",
  failure: { category: "provider_error", code: "backend_error" },
  deliveryRequested: false,
  ...overrides,
});

/** 一次额度观测：失败的运行带着 capacity 事实。 */
const exhausted = (lane, observedAgoMs, overrides = {}) => failedRun({
  failure: { category: "provider_capacity", code: "quota_exhausted" },
  capacity: { code: "quota_exhausted", observedAt: ago(observedAgoMs) },
  laneId: lane.laneId,
  agentId: lane.agentId,
  ...overrides,
});

function consult(overrides = {}) {
  return {
    consultId: "consult_1",
    projectSlug: "alpha",
    createdAt: ago(3 * HOUR),
    reviewedRunId: "run_rev",
    q1Declared: true,
    seats: [],
    ...overrides,
  };
}
const seat = (runId, q1, over = {}) => ({ agentId: "seat", runId, runState: q1 === null ? "running" : "completed", q1, ...over });

function snapshot(runs, consults = [], projects = [ALPHA]) {
  return { generatedAt: ago(0), projects, runs, consults };
}

const derive = (snap, now = NOW) => deriveOwnerAttention(snap, { now });
const ids = (items) => items.map((item) => item.id);
const kinds = (items) => items.map((item) => item.kind);
const byId = (items, id) => items.find((item) => item.id === id) ?? null;
/** 一份结果的骨架：未了结事项的 id 与状态、已了结事项的解除依据与时刻。 */
const outcome = (out) => ({
  decide: out.decide.map((item) => [item.id, item.state]),
  anomalies: out.anomalies.map((item) => [item.id, item.state]),
  resolved: out.resolved.map((item) => [item.id, item.resolution, item.resolvedAt]),
});
/** "这件事不成立"：三栏都没有它。 */
const nowhere = (out, id) => assert.deepEqual(
  [...out.decide, ...out.anomalies, ...out.resolved].filter((item) => item.id === id), [], id,
);

// =====================================================================
// 阈值是导出的常量（待校准）
// =====================================================================
test("阈值常量：等裁决 60 分钟、额度证据 6 小时、静默 30 分钟、窗口 24 小时、额度证据最多 10 条", () => {
  assert.equal(OWNER_ATTENTION_DECIDE_AFTER_MS, 60 * MINUTE);
  assert.equal(OWNER_ATTENTION_CAPACITY_FRESH_MS, 6 * HOUR);
  assert.equal(OWNER_ATTENTION_QUIET_AFTER_MS, 30 * MINUTE);
  assert.equal(OWNER_ATTENTION_WINDOW_MS, 24 * HOUR);
  assert.equal(OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX, 10);
});

// =====================================================================
// consult_split — 交付会审结论不一致
// =====================================================================
test("consult_split: 各席 Q1 不一致 → 挂在被审运行上的 open 事项，证据是给出结论的席位", () => {
  const snap = snapshot(
    [
      run({ runId: "run_rev", title: "被审交付", delivery: fresh() }),
      run({ runId: "run_s1", title: "席 A", delivery: null, deliveryRequested: false, terminalAt: ago(2 * HOUR) }),
      run({ runId: "run_s2", title: "席 B", delivery: null, deliveryRequested: false, terminalAt: ago(HOUR) }),
    ],
    [consult({ seats: [seat("run_s1", "PASS"), seat("run_s2", "PASS_WITH_NOTES")] })],
  );
  const out = derive(snap);
  assert.deepEqual(out.decide, [{
    id: "consult_split:alpha:consult_1",
    kind: "consult_split",
    state: "open",
    runIds: ["run_rev"],
    projectSlugs: ["alpha"],
    since: ago(3 * HOUR),
    evidence: [
      { runId: "run_s1", at: ago(2 * HOUR), seq: null },
      { runId: "run_s2", at: ago(HOUR), seq: null },
    ],
    commit: "c".repeat(40),
    seatRunIds: ["run_s1", "run_s2"],
    // 第 238 批：同一件事里没有更新的运行、交付提交也不在别的分支上 → 真在等。
    handling: null,
  }]);
  assert.deepEqual(out.anomalies, []);
  assert.deepEqual(out.resolved, []);
});

test("consult_split: 有一席判 FIX_FIRST 就成立（哪怕只有一席给了结论）；结论一致不成立", () => {
  const snap = (seats) => snapshot([run({ runId: "run_rev", delivery: fresh() })], [consult({ seats })]);
  const oneSeat = derive(snap([seat(null, "FIX_FIRST")]));
  assert.deepEqual(kinds(oneSeat.decide), ["consult_split"]);
  assert.deepEqual(oneSeat.decide[0].evidence, [], "席位没有可指的运行就没有证据条目，但结论照样参与判定");
  assert.deepEqual(kinds(derive(snap([seat("run_s1", "PASS"), seat("run_s2", "PASS"), seat("run_s3", "PASS")])).decide), []);
  assert.deepEqual(kinds(derive(snap([seat("run_s1", "PASS_WITH_NOTES"), seat("run_s2", "PASS_WITH_NOTES")])).decide), []);
});

test("consult_split: Q1 为 null 的席位不参与判定，也不进证据；全部为 null 不成立", () => {
  // 一席 PASS、一席还没给结论：参与判定的席位一致。
  const consistent = derive(snapshot([run({ runId: "run_rev", delivery: fresh() })], [consult({
    seats: [seat("run_s1", "PASS"), seat("run_s2", null)],
  })]));
  assert.deepEqual(consistent.decide, []);
  // 参与的席位不一致时，证据里只有给了结论的那几席；席位运行不在快照里，时刻如实为 null。
  const split = derive(snapshot([run({ runId: "run_rev", delivery: fresh() })], [consult({
    seats: [seat("run_s1", "PASS"), seat("run_s2", null), seat("run_s3", "FIX_FIRST")],
  })]));
  assert.deepEqual(split.decide[0].evidence, [
    { runId: "run_s1", at: null, seq: null },
    { runId: "run_s3", at: null, seq: null },
  ]);
  // 没有任何席位给出结论：无从判定，不成立。
  const silent = derive(snapshot([run({ runId: "run_rev", delivery: fresh() })], [consult({
    seats: [seat("run_s1", null), seat(null, null)],
  })]));
  assert.deepEqual(silent.decide, []);
  assert.deepEqual(silent.resolved, []);
});

test("consult_split: 不是交付会审（没有被审运行 / 未声明 Q1）或被审运行不在快照里 → 不成立", () => {
  const seats = [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")];
  const reviewed = run({ runId: "run_rev", delivery: fresh() });
  for (const consultRow of [consult({ seats, reviewedRunId: null }), consult({ seats, q1Declared: false }), consult({ seats, q1Declared: null })]) {
    nowhere(derive(snapshot([reviewed], [consultRow])), "consult_split:alpha:consult_1");
  }
  nowhere(derive(snapshot([run({ runId: "run_other" })], [consult({ seats })])), "consult_split:alpha:consult_1");
  // 被审运行在快照里但读不出：没有交付事实可挂，同样不成立。
  nowhere(derive(snapshot([unreadable({ runId: "run_rev" })], [consult({ seats })])), "consult_split:alpha:consult_1");
});

test("consult_split: 被审运行已裁决 → resolved / decided，resolvedAt 是裁决时间", () => {
  const out = derive(snapshot(
    [run({ runId: "run_rev", delivery: fresh({ acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) })],
    [consult({ seats: [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")] })],
  ));
  assert.deepEqual(out.decide, []);
  assert.deepEqual(out.resolved, [{
    id: "consult_split:alpha:consult_1",
    kind: "consult_split",
    state: "resolved",
    runIds: ["run_rev"],
    projectSlugs: ["alpha"],
    since: ago(3 * HOUR),
    resolvedAt: ago(HOUR),
    resolution: "decided",
    evidence: [
      { runId: "run_s1", at: null, seq: null },
      { runId: "run_s2", at: null, seq: null },
      { runId: "run_rev", at: ago(HOUR), seq: null },
    ],
    commit: "c".repeat(40),
    seatRunIds: ["run_s1", "run_s2"],
  }]);
});

test("consult_split: 被审运行已被取代 → resolved / superseded，resolvedAt 取取代者的裁决时间，取不到为 null", () => {
  const reviewed = run({
    runId: "run_rev",
    delivery: fresh({ acceptance: { status: "pending", decidedAt: null } }),
    supersededByRunId: "run_child",
  });
  const seats = [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")];
  const child = run({ runId: "run_child", lineageRootRunId: "run_rev", delivery: fresh({ acceptance: { status: "accepted", decidedAt: ago(30 * MINUTE) } }) });
  const out = derive(snapshot([reviewed, child], [consult({ seats })]));
  assert.deepEqual(out.decide, []);
  assert.deepEqual(outcome(out).resolved, [["consult_split:alpha:consult_1", "superseded", ago(30 * MINUTE)]]);
  assert.deepEqual(out.resolved[0].evidence.at(-1), { runId: "run_child", at: ago(30 * MINUTE), seq: null });
  // 取代者不在快照里：仍是 resolved，但 resolvedAt 取不到，不进"已了结"栏。
  const gone = derive(snapshot([reviewed], [consult({ seats })]));
  assert.deepEqual(gone.decide, []);
  assert.deepEqual(gone.resolved, []);
});

test("consult_split: 解除不了、也确认不了「仍未解除」→ state: unknown，绝不写成已了结", () => {
  const seats = [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")];
  // "是否已被取代"没能判定。
  const undeterminable = derive(snapshot([run({ runId: "run_rev", delivery: fresh(), supersessionUndeterminable: true })], [consult({ seats })]));
  assert.deepEqual(outcome(undeterminable).decide, [["consult_split:alpha:consult_1", "unknown"]]);
  assert.equal("resolution" in undeterminable.decide[0], false, "unknown 不带解除依据");
  // 裁决状态读不到（没有可裁决的交付视图）同样确认不了。
  const noAcceptance = run({ runId: "run_rev", delivery: fresh({ acceptance: { status: null, decidedAt: null } }) });
  assert.deepEqual(outcome(derive(snapshot([noAcceptance], [consult({ seats })]))).decide, [["consult_split:alpha:consult_1", "unknown"]]);
  assert.deepEqual(undeterminable.resolved, []);
});

test("项目归属: 会审事项含会审所在项目与被审运行的项目；Workers 的 attentionIds 与 /api/attention 同一筛选", () => {
  const seats = [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")];
  // 会审开在 beta，被审运行在 alpha。
  const snap = snapshot(
    [run({ runId: "run_rev", delivery: fresh() })],
    [consult({ projectSlug: "beta", seats })],
    [ALPHA, BETA],
  );
  const out = derive(snap);
  assert.deepEqual(out.decide[0].projectSlugs, ["alpha", "beta"], "去重排序：会审所在项目与被审运行的项目");
  // 被审运行在 alpha：alpha 的 Workers 行挂着它，attention 在 alpha 与 beta 下都查得到；
  // beta 没有这个运行的行，但事项本身在 beta 下可见。两个筛选下都不会"有 id 查不到"。
  assert.deepEqual(
    selectOwnerWorkers(snap, out, { now: NOW, project: "alpha" }).map((row) => [row.run.runId, row.attentionIds]),
    [["run_rev", ["consult_split:beta:consult_1"]]],
  );
  assert.deepEqual(selectOwnerWorkers(snap, out, { now: NOW, project: "beta" }), []);
  for (const slug of ["alpha", "beta"]) {
    assert.ok(out.decide.some((item) => item.projectSlugs.includes(slug)), slug);
  }
  // 不属于这个项目的运行进不了 Workers，事项也挂不上去。
  assert.deepEqual(selectOwnerWorkers(snap, out, { now: NOW, project: "gamma" }), []);
});

// =====================================================================
// 交付验证类 — verification_failed / verification_unavailable / delivery_ambiguous
// =====================================================================
test("verification_failed / verification_unavailable: 有效状态决定种类；unavailable 不当作通过", () => {
  const failed = derive(snapshot([run({ delivery: fresh({ verification: FAILED_VERIFICATION }) })]));
  assert.deepEqual(failed.decide, [{
    id: "verification_failed:run_a",
    kind: "verification_failed",
    state: "open",
    runIds: ["run_a"],
    projectSlugs: ["alpha"],
    since: ago(30 * MINUTE),
    evidence: [{ runId: "run_a", at: ago(30 * MINUTE), seq: null }],
    commit: "c".repeat(40),
    handling: null, // 第 238 批
  }]);
  const unavailable = derive(snapshot([run({ delivery: fresh({ verification: { status: "unavailable", reverify: NONE } }) })]));
  assert.deepEqual(outcome(unavailable), { decide: [["verification_unavailable:run_a", "open"]], anomalies: [], resolved: [] });
});

test("交付验证类: passed 不是事项；pending 不是事项、计入 verifying；没有验证事实不成立", () => {
  const passed = derive(snapshot([run({ delivery: fresh() })]));
  assert.deepEqual(passed.decide, []);
  assert.equal(passed.counts.verifying, 0);
  // 刚结束还不到 60 分钟的在跑验证：正常在验证，不是事项（长期没有结果的那批见下一条）。
  const pending = derive(snapshot([run({
    terminalAt: ago(30 * MINUTE),
    delivery: delivered({
      verification: { status: "pending", reverify: NONE },
      settlement: { status: "unsettled", reason: "verification_pending" },
      settledAt: null,
    }),
  })]));
  assert.deepEqual(pending.decide, []);
  assert.equal(pending.counts.verifying, 1);
  // 打包失败：没有交付视图，验证与裁决都是 null——不成立，也不进 resolved，也不算"正在验证"。
  const packagingFailed = delivered({
    settlement: { status: "settled", reason: "packaging_failed" }, verification: null,
    acceptance: { status: null, decidedAt: null }, packagingFailure: "no_changes",
  });
  const out = derive(snapshot([run({ delivery: packagingFailed })]));
  assert.deepEqual(outcome(out), { decide: [], anomalies: [], resolved: [] });
  assert.equal(out.counts.verifying, 0);
});

test("第 240f 批（sol 必改 4）：交付已打包、验证长期没有结果 → verification_pending 事项（since = 终态时刻），这一轮因此有一行可找", () => {
  const DAY = 24 * HOUR;
  // age = 运行终态距现在多久；其余字段覆盖到交付事实里。
  const stuck = ({ age = 4 * DAY, ...deliveryOver } = {}) => run({
    runId: "run_pending",
    terminalAt: ago(age),
    delivery: delivered({
      verification: { status: "pending", reverify: NONE },
      settlement: { status: "unsettled", reason: "verification_pending" },
      settledAt: null,
      ...deliveryOver,
    }),
  });
  const out = derive(snapshot([stuck()]));
  assert.deepEqual(out.decide.map((item) => [item.id, item.kind, item.state, item.since]), [
    ["verification_pending:run_pending", "verification_pending", "open", ago(4 * DAY)],
  ], "终态 4 天、验证还 pending：一件 decide 事项，since 是终态时刻（'已等'从这算）");
  assert.equal(out.counts.verifying, 1, "仍然计入 verifying");
  assert.equal(out.counts.decide.open, 1, "也计入等主控的件数");
  assert.deepEqual(out.decide[0].evidence, [{ runId: "run_pending", at: ago(4 * DAY), seq: null }]);
  // 刚结束不到 60 分钟：正常在跑的验证，不是事项（宽的边界两侧）。
  assert.deepEqual(derive(snapshot([stuck({ age: OWNER_ATTENTION_DECIDE_AFTER_MS - 1 })])).decide, [], "恰好不越过 60 分钟不算");
  assert.equal(derive(snapshot([stuck({ age: OWNER_ATTENTION_DECIDE_AFTER_MS + 1 })])).decide.length, 1, "越过一毫秒就算");
  // 被裁决 / 已落地 / 没有交付提交 / 分支不在：都不算挂在主控手上的长期验证。
  for (const [why, over] of [
    ["已裁决", { acceptance: { status: "accepted", decidedAt: ago(HOUR) } }],
    ["已落地", { branches: { landed: true, landedBranch: "main", mergedBranch: null } }],
    ["没有交付提交", { commit: null }],
    ["分支不在", { branchPresent: false }],
  ]) {
    assert.deepEqual(derive(snapshot([stuck(over)])).decide, [], why);
  }
});

test("交付验证类: 同一交付复验通过 → resolved / reverify_passed", () => {
  const out = derive(snapshot([run({ delivery: delivered({
    verification: { status: "passed", reverify: { status: "complete", reason: "tooling_invalid" } },
    settledAt: ago(HOUR),
  }) })]));
  assert.deepEqual(out.decide, []);
  assert.deepEqual(out.resolved, [{
    id: "verification_failed:run_a",
    kind: "verification_failed",
    state: "resolved",
    runIds: ["run_a"],
    projectSlugs: ["alpha"],
    since: ago(HOUR),
    resolvedAt: ago(HOUR),
    resolution: "reverify_passed",
    evidence: [{ runId: "run_a", at: ago(HOUR), seq: null }],
    commit: "c".repeat(40),
  }]);
  // 复验还在跑：有效状态仍是失败，事项照旧 open。
  const reverifying = derive(snapshot([run({ delivery: fresh({ verification: { status: "failed", reverify: { status: "pending", reason: null } } }) })]));
  assert.deepEqual(outcome(reverifying).decide, [["verification_failed:run_a", "open"]]);
  // 复验没通过（有效状态 unavailable）：按有效状态归 verification_unavailable，仍未了结。
  const reverted = derive(snapshot([run({ delivery: fresh({ verification: { status: "unavailable", reverify: { status: "complete", reason: "environment_contaminated" } } }) })]));
  assert.deepEqual(outcome(reverted).decide, [["verification_unavailable:run_a", "open"]]);
});

test("交付验证类: 已裁决 → resolved / decided；已被取代 → resolved / superseded", () => {
  const decided = derive(snapshot([run({ delivery: fresh({ verification: FAILED_VERIFICATION, acceptance: { status: "rejected", decidedAt: ago(HOUR) } }) })]));
  assert.deepEqual(outcome(decided), { decide: [], anomalies: [], resolved: [["verification_failed:run_a", "decided", ago(HOUR)]] });
  const superseded = derive(snapshot([
    run({ delivery: fresh({ verification: FAILED_VERIFICATION }), supersededByRunId: "run_child" }),
    run({ runId: "run_child", lineageRootRunId: "run_a", delivery: fresh({ acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) }),
  ]));
  assert.deepEqual(outcome(superseded).resolved, [["verification_failed:run_a", "superseded", ago(HOUR)]]);
  assert.deepEqual(superseded.decide, []);
});

test("交付验证类: 取代判定不了 → unknown；裁决状态读不到 → unknown", () => {
  const undeterminable = derive(snapshot([run({ delivery: fresh({ verification: FAILED_VERIFICATION }), supersessionUndeterminable: true })]));
  assert.deepEqual(outcome(undeterminable).decide, [["verification_failed:run_a", "unknown"]]);
  const noAcceptance = derive(snapshot([run({ delivery: fresh({ verification: FAILED_VERIFICATION, acceptance: { status: null, decidedAt: null } }) })]));
  assert.deepEqual(outcome(noAcceptance).decide, [["verification_failed:run_a", "unknown"]]);
  assert.deepEqual(undeterminable.resolved, []);
  assert.deepEqual(noAcceptance.resolved, []);
});

test("delivery_ambiguous: 有交付记录且收口判定为 undeterminable / terminal_delivery_ambiguous 才成立；没有交付记录的不算", () => {
  const undeterminable = derive(snapshot([run({ delivery: delivered({
    settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null,
  }) })]));
  // 收口不清时读模型不给交付视图：裁决状态是 null，所以确认不了"仍未解除"→ unknown。
  const noView = delivered({
    settlement: { status: "undeterminable", reason: "terminal_delivery_ambiguous" }, settledAt: null,
    verification: null, acceptance: { status: null, decidedAt: null }, ambiguous: true,
  });
  assert.deepEqual(outcome(undeterminable).decide, [["delivery_ambiguous:run_a", "open"]]);
  assert.equal(undeterminable.decide[0].since, ago(4 * HOUR));
  assert.deepEqual(outcome(derive(snapshot([run({ delivery: noView })]))).decide, [["delivery_ambiguous:run_a", "unknown"]]);
  // 理由是 terminal_delivery_ambiguous 时不论 status 写的是什么都成立。
  assert.deepEqual(outcome(derive(snapshot([run({ delivery: { ...noView, settlement: { status: null, reason: "terminal_delivery_ambiguous" } } })]))).decide,
    [["delivery_ambiguous:run_a", "unknown"]]);
  // 有提交、收口不明（事实自相矛盾）→ 成立。
  assert.deepEqual(outcome(derive(snapshot([run({ delivery: delivered({
    settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null, ambiguous: false,
  }) })]))).decide, [["delivery_ambiguous:run_a", "open"]]);
  // 真实存储里那批 failed / aborted 运行：terminal_delivery_ambiguous，commit 与 ambiguous
  // 都读不出（只是隔离时建的分支没回收）→ 不成立，也不进 Workers 默认范围。
  const noRecord = run({
    runId: "run_dead", state: "failed", terminalAt: ago(891 * HOUR), startedAt: ago(892 * HOUR),
    deliveryRequested: true,
    delivery: delivered({
      settlement: { status: "undeterminable", reason: "terminal_delivery_ambiguous" }, settledAt: null,
      verification: null, acceptance: { status: null, decidedAt: null }, commit: null, ambiguous: false,
    }),
  });
  const dead = derive(snapshot([noRecord]));
  nowhere(dead, "delivery_ambiguous:run_dead");
  assert.deepEqual(dead.decide, []);
  // 没有交付记录：不产生交付事项；但它还是一条 891 小时前失败的运行——第 242a 批起
  // 以"过期未处理"的 failed 事项留在历史页（不是交付事项把它带进来的）。
  const deadRows = selectOwnerWorkers(snapshot([noRecord]), dead, { now: NOW });
  assert.deepEqual(deadRows.map((row) => [row.run.runId, row.attentionIds]), [["run_dead", ["failed:run_dead"]]]);
  assert.ok(!deadRows[0].attentionIds.some((id) => id.startsWith("delivery_ambiguous:")));
  // 同样形状但视图 ambiguous 为真（交付事实自相矛盾）：仍成立。
  const contradicted = derive(snapshot([run({
    runId: "run_dead", delivery: delivered({
      settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null,
      verification: null, acceptance: { status: null, decidedAt: null }, commit: null, ambiguous: true,
    }),
  })]));
  assert.deepEqual(outcome(contradicted).decide, [["delivery_ambiguous:run_dead", "unknown"]]);
  // 已收口、没有歧义的交付不成立。
  assert.deepEqual(derive(snapshot([run({ delivery: fresh() })])).decide, []);
});

// =====================================================================
// awaiting_decision — 等裁决超过 60 分钟
// =====================================================================
test("awaiting_decision: 交付已收口、待裁决、超过 60 分钟 → open；60 分钟以内不成立", () => {
  const out = derive(snapshot([run({ delivery: delivered({ settledAt: ago(3 * HOUR) }) })]));
  assert.deepEqual(out.decide, [{
    id: "awaiting_decision:run_a",
    kind: "awaiting_decision",
    state: "open",
    runIds: ["run_a"],
    projectSlugs: ["alpha"],
    since: ago(3 * HOUR),
    evidence: [{ runId: "run_a", at: ago(3 * HOUR), seq: null }],
    commit: "c".repeat(40),
    handling: null, // 第 238 批：没有更新的运行，交付提交也不在别的分支上
  }]);
  nowhere(derive(snapshot([run({ delivery: delivered({ settledAt: ago(HOUR) }) })])), "awaiting_decision:run_a");
  // 阈值两侧：恰好 60 分钟不算"超过"，多一毫秒就算。
  nowhere(derive(snapshot([run({ delivery: delivered({ settledAt: ago(OWNER_ATTENTION_DECIDE_AFTER_MS) }) })])), "awaiting_decision:run_a");
  assert.deepEqual(outcome(derive(snapshot([run({ delivery: delivered({ settledAt: ago(OWNER_ATTENTION_DECIDE_AFTER_MS + 1) }) })]))).decide,
    [["awaiting_decision:run_a", "open"]]);
});

test("awaiting_decision: 没收口（验证还在跑）的不算等裁决", () => {
  const unsettled = delivered({
    settlement: { status: "unsettled", reason: "verification_pending" },
    verification: { status: "pending", reverify: NONE }, settledAt: null,
  });
  nowhere(derive(snapshot([run({ delivery: unsettled })])), "awaiting_decision:run_a");
});

test("awaiting_decision: supersessionUndeterminable 为真时照样列，但标 unknown", () => {
  const out = derive(snapshot([run({ delivery: delivered({ settledAt: ago(3 * HOUR) }), supersessionUndeterminable: true })]));
  assert.deepEqual(outcome(out).decide, [["awaiting_decision:run_a", "unknown"]]);
  assert.equal("resolution" in out.decide[0], false);
  assert.deepEqual(out.resolved, []);
});

test("awaiting_decision: 收口时刻读不到 → 列为 unknown（since 为 null），不猜时长", () => {
  const out = derive(snapshot([run({ delivery: delivered({ settledAt: null }) })]));
  assert.deepEqual(outcome(out).decide, [["awaiting_decision:run_a", "unknown"]]);
  assert.equal(out.decide[0].since, null);
});

test("awaiting_decision: 已裁决 → resolved / decided（accepted 与 rejected 都算）；已被取代 → superseded", () => {
  for (const status of ["accepted", "rejected"]) {
    // 缺省夹具收口于 4 小时前、裁决于 1 小时前：等过 3 小时，才进"已了结"。
    const out = derive(snapshot([run({ delivery: delivered({ acceptance: { status, decidedAt: ago(HOUR) } }) })]));
    assert.deepEqual(outcome(out), { decide: [], anomalies: [], resolved: [["awaiting_decision:run_a", "decided", ago(HOUR)]] }, status);
  }
  const superseded = derive(snapshot([
    run({ delivery: delivered({ settledAt: ago(5 * HOUR) }), supersededByRunId: "run_child" }),
    run({ runId: "run_child", lineageRootRunId: "run_a", delivery: fresh({ acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) }),
  ]));
  assert.deepEqual(outcome(superseded), { decide: [], anomalies: [], resolved: [["awaiting_decision:run_a", "superseded", ago(HOUR)]] });
});

test("awaiting_decision: 等了多久算到解除那一刻——不到 60 分钟就裁决的哪一栏都不在；等过才裁决的裁决当下就进已了结", () => {
  const decidedAfter = (waitedMs) => derive(snapshot([run({
    delivery: delivered({ settledAt: ago(waitedMs + HOUR), acceptance: { status: "accepted", decidedAt: ago(HOUR) } }),
  })]));
  nowhere(decidedAfter(HOUR), "awaiting_decision:run_a");
  nowhere(decidedAfter(OWNER_ATTENTION_DECIDE_AFTER_MS), "awaiting_decision:run_a");
  assert.deepEqual(outcome(decidedAfter(OWNER_ATTENTION_DECIDE_AFTER_MS + 1)).resolved, [["awaiting_decision:run_a", "decided", ago(HOUR)]]);
  // 已被取代、但取代者没有裁决时间：说不清它等过多久，不进"已了结"。
  nowhere(derive(snapshot([run({ delivery: delivered({ settledAt: ago(5 * HOUR) }), supersededByRunId: "run_child" })])), "awaiting_decision:run_a");
  // 已裁决、但收口时刻读不到：同样说不清它等过多久，不进"已了结"（不拿 0 当收口时刻）。
  nowhere(derive(snapshot([run({ delivery: fresh({ settledAt: null, acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) })])), "awaiting_decision:run_a");
});

// =====================================================================
// 交付类事项的前提：branchPresent 三值
// =====================================================================
test("branchPresent: true 才列；false（交付已回收）不列，已裁决的也不进 resolved；null（仓库不可观测）不列、计入 deliveryUnobservable", () => {
  assert.equal(derive(snapshot([run({ delivery: fresh({ verification: FAILED_VERIFICATION, branchPresent: true }) })])).decide.length, 1);

  const reclaimed = derive(snapshot([
    run({ runId: "run_open", delivery: delivered({ verification: FAILED_VERIFICATION, branchPresent: false }) }),
    run({ runId: "run_decided", delivery: delivered({ acceptance: { status: "accepted", decidedAt: ago(HOUR) }, branchPresent: false }) }),
  ]));
  assert.deepEqual(outcome(reclaimed), { decide: [], anomalies: [], resolved: [] });
  assert.equal(reclaimed.counts.deliveryUnobservable, 0, "分支确认不在不算不可观测");

  const unobservable = derive(snapshot([
    run({ runId: "run_open", delivery: fresh({ verification: FAILED_VERIFICATION, branchPresent: null }) }),
    run({ runId: "run_decided", delivery: delivered({ acceptance: { status: "accepted", decidedAt: ago(HOUR) }, branchPresent: null }) }),
  ]));
  assert.deepEqual(outcome(unobservable), { decide: [], anomalies: [], resolved: [] });
  assert.equal(unobservable.counts.deliveryUnobservable, 2);
  assert.deepEqual(unobservable.counts.projects, [{
    slug: "alpha", running: 0, starting: 0,
    liveness: { terminal: 2, progress: 0, process_only: 0, silent: 0, unknown: 0 },
    verifying: 0, deliveryUnobservable: 2, decide: { open: 0, unknown: 0 }, anomalies: { open: 0, unknown: 0 },
  }]);
  // 没有请求交付的运行不算；分支都在的快照是 0，而不是缺这一项。
  assert.equal(derive(snapshot([run({ delivery: null })])).counts.deliveryUnobservable, 0);
  assert.equal(derive(snapshot([run({ delivery: fresh() })])).counts.deliveryUnobservable, 0);
});

// =====================================================================
// quota_exhausted / rate_limited — 按车道键分组
// =====================================================================
test("quota_exhausted: open 事项，id 是 capacity:<车道键>，since 与证据是额度观测", () => {
  const out = derive(snapshot([exhausted(LANE, HOUR)]));
  assert.deepEqual(out.decide, [{
    id: "capacity:glm-pro",
    kind: "quota_exhausted",
    state: "open",
    runIds: ["run_a"],
    projectSlugs: ["alpha"],
    since: ago(HOUR),
    laneKey: "glm-pro",
    capacityCode: "quota_exhausted",
    evidence: [{ runId: "run_a", at: ago(HOUR), seq: null }],
  }]);
  // 失败的运行本身另有一条异常；额度用尽也计入 Alerts：异常栏里有一件镜像（自己的 id，其余相同）。
  assert.deepEqual(outcome(out).anomalies, [["failed:run_a", "open"], ["capacity_alert:glm-pro", "open"]]);
  assert.deepEqual(byId(out.anomalies, "capacity_alert:glm-pro"), { ...out.decide[0], id: "capacity_alert:glm-pro" });
});

test("quota_exhausted: 同车道多次观测合成一组，取最后一次观测；不同车道各成一组", () => {
  const out = derive(snapshot([
    exhausted(LANE, 4 * HOUR, { runId: "run_old" }),
    exhausted(LANE, HOUR, { runId: "run_new" }),
  ]));
  assert.deepEqual(out.decide, [{
    id: "capacity:glm-pro",
    kind: "quota_exhausted",
    state: "open",
    runIds: ["run_old", "run_new"],
    projectSlugs: ["alpha"],
    since: ago(HOUR),
    laneKey: "glm-pro",
    capacityCode: "quota_exhausted",
    evidence: [
      { runId: "run_old", at: ago(4 * HOUR), seq: null }, // 证据按观测时刻从早到晚
      { runId: "run_new", at: ago(HOUR), seq: null },
    ],
  }]);
  const two = derive(snapshot([
    exhausted(LANE, HOUR),
    exhausted({ laneId: "kimi", agentId: "kimi" }, HOUR, { runId: "run_b" }),
  ]));
  assert.deepEqual(ids(two.decide), ["capacity:glm-pro", "capacity:kimi"]);
});

test("quota_exhausted: 车道键回退 agentId（会审席没有 laneId）", () => {
  const out = derive(snapshot([exhausted({ laneId: null, agentId: "auditor-seat" }, HOUR)]));
  assert.deepEqual(out.decide.map((item) => [item.id, item.laneKey]), [["capacity:auditor-seat", "auditor-seat"]]);
});

test("quota_exhausted: 同车道在观测之后有运行完成 → resolved / later_success", () => {
  const done = (runId, terminalAgoMs, lane = LANE) => run({
    runId, laneId: lane.laneId, agentId: lane.agentId, terminalAt: ago(terminalAgoMs), deliveryRequested: false,
  });
  const out = derive(snapshot([exhausted(LANE, HOUR), done("run_ok", 30 * MINUTE)]));
  assert.deepEqual(outcome(out), { decide: [], anomalies: [["failed:run_a", "open"]], resolved: [["capacity:glm-pro", "later_success", ago(30 * MINUTE)]] });
  assert.deepEqual(out.resolved[0].evidence, [
    { runId: "run_a", at: ago(HOUR), seq: null },
    { runId: "run_ok", at: ago(30 * MINUTE), seq: null },
  ]);
  // 不算后续成功：完成在观测之前、同 agentId 但 laneId 不同、同车道但没完成（又是失败）。
  for (const runs of [
    [exhausted(LANE, HOUR), done("run_early", 2 * HOUR)],
    [exhausted(LANE, HOUR), done("run_other_lane", 30 * MINUTE, { laneId: "kimi", agentId: "glm-pro" })],
    [exhausted(LANE, HOUR), exhausted(LANE, 30 * MINUTE, { runId: "run_again" })],
  ]) {
    assert.deepEqual(outcome(derive(snapshot(runs))).decide.filter(([id]) => id === "capacity:glm-pro"), [["capacity:glm-pro", "open"]]);
  }
});

test("quota_exhausted: 按车道键跨项目分组——别的项目里同车道后来跑成了，也算后续成功", () => {
  const kimis = { laneId: "kimi", agentId: "kimi" };
  const inBeta = { project: { slug: "beta", name: "Beta" } };
  const later = derive(snapshot([
    exhausted(kimis, 2 * HOUR, { runId: "run_q" }),
    run({ runId: "run_ok", ...kimis, ...inBeta, terminalAt: ago(HOUR), deliveryRequested: false }),
  ], [], [ALPHA, BETA]));
  assert.deepEqual(outcome(later).resolved, [["capacity:kimi", "later_success", ago(HOUR)]]);
  assert.deepEqual(later.resolved[0].projectSlugs, ["alpha"], "只有一次观测：事项归属观测所在的项目");
  // 同一车道的观测分布在两个项目：仍是一组；projectSlugs 含全部观测所在的项目，计数两边都算
  // ——与 /api/attention?project=X 能查到它一致。
  const spread = derive(snapshot([
    exhausted(kimis, 4 * HOUR, { runId: "run_q_alpha" }),
    exhausted(kimis, HOUR, { runId: "run_q_beta", ...inBeta }),
  ], [], [ALPHA, BETA]));
  assert.deepEqual(outcome(spread).decide, [["capacity:kimi", "open"]]);
  assert.deepEqual(spread.decide[0].projectSlugs, ["alpha", "beta"]);
  assert.deepEqual(spread.decide[0].runIds, ["run_q_alpha", "run_q_beta"]);
  assert.deepEqual(spread.counts.projects.map((entry) => entry.slug), ["alpha", "beta"]);
  assert.deepEqual(
    spread.counts.projects.map((entry) => entry.decide),
    [{ open: 1, unknown: 0 }, { open: 1, unknown: 0 }],
  );
});

test("quota_exhausted: 没有后续成功时，证据不超过 6 小时 open，超过 6 小时 unknown", () => {
  assert.deepEqual(outcome(derive(snapshot([exhausted(LANE, OWNER_ATTENTION_CAPACITY_FRESH_MS)]))).decide, [["capacity:glm-pro", "open"]]);
  assert.deepEqual(outcome(derive(snapshot([exhausted(LANE, OWNER_ATTENTION_CAPACITY_FRESH_MS + 1)]))).decide, [["capacity:glm-pro", "unknown"]]);
});

test("quota_exhausted: 只列 24 小时内的观测；观测时刻读不到、没有车道键的不成立", () => {
  assert.equal(derive(snapshot([exhausted(LANE, OWNER_ATTENTION_WINDOW_MS)])).decide.length, 1);
  nowhere(derive(snapshot([exhausted(LANE, OWNER_ATTENTION_WINDOW_MS + 1)])), "capacity:glm-pro");
  nowhere(derive(snapshot([exhausted(LANE, HOUR, { capacity: { code: "quota_exhausted", observedAt: null } })])), "capacity:glm-pro");
  nowhere(derive(snapshot([exhausted({ laneId: null, agentId: null }, HOUR)])), "capacity:glm-pro");
});

test("24 小时窗口: 未了结按证据时刻列，已了结按 resolvedAt 列——25 小时前的证据 + 1 小时前的后续成功仍进已了结", () => {
  const done = (runId, terminalAgoMs, startedAgoMs) => run({
    runId, laneId: LANE.laneId, agentId: LANE.agentId, startedAt: ago(startedAgoMs), terminalAt: ago(terminalAgoMs), deliveryRequested: false,
  });
  // 额度：观测在 25 小时前（窗口外），同车道 1 小时前跑成（resolvedAt 在窗口内）。
  const quota = derive(snapshot([exhausted(LANE, OWNER_ATTENTION_WINDOW_MS + HOUR), done("run_ok", HOUR, 2 * HOUR)]));
  assert.deepEqual(outcome(quota).decide, []);
  assert.deepEqual(outcome(quota).resolved, [["capacity:glm-pro", "later_success", ago(HOUR)]]);
  // 同一份证据窗口外、又没有后续成功：不成立（未了结按证据窗口）。
  const staleQuota = derive(snapshot([exhausted(LANE, OWNER_ATTENTION_WINDOW_MS + HOUR)]));
  nowhere(staleQuota, "capacity:glm-pro");
  assert.deepEqual(staleQuota.resolved, []);
  // 后续成功也在窗口外（30 小时前跑成）：不是"已了结"栏里的事项。
  const oldSuccess = derive(snapshot([exhausted(LANE, OWNER_ATTENTION_WINDOW_MS + HOUR), done("run_ok", 30 * HOUR, 40 * HOUR)]));
  assert.deepEqual(oldSuccess.resolved, []);
  // failed：25 小时前失败、1 小时前有后续成功（在失败之后才开始）→ 只进已了结，不进异常。
  const failed = failedRun({ runId: "run_root", terminalAt: ago(OWNER_ATTENTION_WINDOW_MS + HOUR) });
  const recovered = derive(snapshot([
    failed,
    run({ runId: "run_child", lineageRootRunId: "run_root", startedAt: ago(OWNER_ATTENTION_WINDOW_MS + 30 * MINUTE), terminalAt: ago(HOUR), deliveryRequested: false }),
  ]));
  assert.deepEqual(outcome(recovered).anomalies, []);
  assert.deepEqual(outcome(recovered).resolved, [["failed:run_root", "later_success", ago(HOUR)]]);
});

test("额度事项的证据只留最新 10 条观测（按观测时刻升序）；算不出本轮起点时 runIds 也退回这 10 条；解除证据照旧附在末尾", () => {
  // 同一车道 12 次观测，时刻从 12 小时前到 1 小时前（数组顺序故意打乱：按时刻取最新 10 条）。
  const observations = [];
  for (const observedAgoMs of [1, 5, 9, 2, 6, 10, 3, 7, 11, 4, 8, 12]) {
    observations.push(exhausted(LANE, observedAgoMs * HOUR, { runId: `run_${observedAgoMs}` }));
  }
  const out = derive(snapshot(observations));
  const item = byId(out.decide, "capacity:glm-pro");
  assert.equal(item.evidence.length, OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX, "只留 10 条");
  assert.deepEqual(item.evidence.map((entry) => entry.at), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((h) => ago(h * HOUR)),
    "取观测时刻最新的 10 条，再按时刻升序（11 小时前与 12 小时前的两条被截掉）");
  assert.deepEqual(item.evidence.map((entry) => entry.runId), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((h) => `run_${h}`));
  // 第 248 批：这一组之前没有成功可作本轮起点——runIds 退回证据那 10 条，不再列 11 / 12 小时前的老运行。
  assert.equal(item.runIds.length, OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX, "runIds 不超过证据");
  assert.deepEqual([...item.runIds].sort(), [...item.evidence.map((entry) => entry.runId)].sort(), "与证据同一批观测");
  assert.equal(item.since, ago(HOUR), "since 仍是最后一次观测");
  // 加了后续成功：解除证据追加在（截断后的）观测证据末尾。
  const resolved = derive(snapshot([
    ...observations,
    run({ runId: "run_ok", laneId: LANE.laneId, agentId: LANE.agentId, startedAt: ago(2 * HOUR), terminalAt: ago(30 * MINUTE), deliveryRequested: false }),
  ]));
  const resolvedItem = byId(resolved.resolved, "capacity:glm-pro");
  assert.equal(resolvedItem.evidence.length, OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX + 1);
  assert.deepEqual(resolvedItem.evidence.at(-1), { runId: "run_ok", at: ago(30 * MINUTE), seq: null });
});

test("rate_limited: 限流与上游过载进异常栏（不进口袋事项），分组与窗口/解除规则同额度；同一运行的 failed 异常照留", () => {
  const limited = (code, runId, observedAgoMs) => exhausted(LANE, observedAgoMs, {
    runId,
    failure: { category: "provider_capacity", code },
    capacity: { code, observedAt: ago(observedAgoMs) },
  });
  const out = derive(snapshot([limited("rate_limited", "run_a", HOUR), limited("overloaded", "run_b", 2 * HOUR)]));
  assert.deepEqual(out.decide, [], "限流不是拿主意事项");
  // 同一运行另有 failed 异常照留；一组额度事项取最后一次观测（rate_limited），页面据此写"限流"。
  assert.deepEqual(outcome(out).anomalies, [
    ["failed:run_a", "open"],
    ["failed:run_b", "open"],
    ["rate_limited:glm-pro", "open"],
  ]);
  assert.deepEqual(byId(out.anomalies, "rate_limited:glm-pro"), {
    id: "rate_limited:glm-pro",
    kind: "rate_limited",
    state: "open",
    runIds: ["run_a", "run_b"],
    projectSlugs: ["alpha"],
    since: ago(HOUR),
    laneKey: "glm-pro",
    capacityCode: "rate_limited",
    evidence: [
      { runId: "run_b", at: ago(2 * HOUR), seq: null },
      { runId: "run_a", at: ago(HOUR), seq: null },
    ],
  });
  // capacityCode 是实际的额度码：只看一次 overloaded 观测时页面写"上游过载"。
  const overloaded = derive(snapshot([limited("overloaded", "run_a", HOUR)]));
  assert.equal(byId(overloaded.anomalies, "rate_limited:glm-pro").capacityCode, "overloaded");
  // 与 quota_exhausted 分属两组、两栏，互不吞并。
  const mixed = derive(snapshot([limited("rate_limited", "run_a", HOUR), exhausted(LANE, HOUR, { runId: "run_q" })]));
  assert.deepEqual(ids(mixed.decide), ["capacity:glm-pro"]);
  assert.deepEqual(ids(mixed.anomalies), ["failed:run_a", "failed:run_q", "capacity_alert:glm-pro", "rate_limited:glm-pro"],
    "额度用尽的镜像与限流各一件，互不吞并");
  // 6 小时两侧与"之后有运行完成"同一套规则。
  assert.deepEqual(outcome(derive(snapshot([limited("overloaded", "run_a", OWNER_ATTENTION_CAPACITY_FRESH_MS + 1)]))).anomalies
    .filter(([id]) => id === "rate_limited:glm-pro"), [["rate_limited:glm-pro", "unknown"]]);
  const done = run({ runId: "run_ok", terminalAt: ago(30 * MINUTE), deliveryRequested: false });
  assert.deepEqual(outcome(derive(snapshot([limited("rate_limited", "run_a", HOUR), done]))).resolved,
    [["rate_limited:glm-pro", "later_success", ago(30 * MINUTE)]]);
  // 额度码不在闭集里的容量事实不成立。
  nowhere(derive(snapshot([failedRun({ capacity: { code: "mystery", observedAt: ago(HOUR) } })])), "capacity:glm-pro");
});

// =====================================================================
// 第 248 批：额度事项只带本轮的观测，不把几个月前的老运行拉回看板
// =====================================================================
test("第 248 批: 额度事项的 runIds / projectSlugs 只取本轮观测——同车道上次成功之前的失败不再挂回来", () => {
  const DAY = 24 * HOUR;
  const kimis = { laneId: "kimi", agentId: "kimi" };
  const inBeta = { project: { slug: "beta", name: "Beta" } };
  const quotaFailure = (runId, observedAgoMs, over = {}) => exhausted(kimis, observedAgoMs, {
    runId, startedAt: ago(observedAgoMs + 10 * MINUTE), terminalAt: ago(observedAgoMs), ...over,
  });
  // 现场：同车道 10 月有两条额度失败（其中一条在别的项目）；之后跑成过一次；今天又失败一次。
  const snap = snapshot([
    quotaFailure("run_oct_1", 40 * DAY),
    quotaFailure("run_oct_beta", 39 * DAY, inBeta),
    run({ runId: "run_ok_oct", ...kimis, startedAt: ago(38 * DAY + 10 * MINUTE), terminalAt: ago(38 * DAY), deliveryRequested: false }),
    quotaFailure("run_today", HOUR),
  ], [], [ALPHA, BETA]);

  const out = derive(snap);
  const item = byId(out.decide, "capacity:kimi");
  assert.ok(item !== null, "前提：今天的观测让额度事项成立");
  assert.deepEqual(
    { runIds: item.runIds, projectSlugs: item.projectSlugs, since: item.since },
    { runIds: ["run_today"], projectSlugs: ["alpha"], since: ago(HOUR) },
    "runIds / projectSlugs 只列本轮（38 天前那次成功之后）的观测；since 不变",
  );
  // 第 250 批：证据也只取本轮——10 月的老运行不再进证据，Copy for the Lead 的引用里因此只剩今天那条。
  assert.deepEqual(item.evidence.map((entry) => entry.runId), ["run_today"], "证据只列本轮的观测");
  assert.deepEqual(byId(out.anomalies, "capacity_alert:kimi").runIds, ["run_today"], "异常栏的镜像同样只带本轮");
  assert.deepEqual(byId(out.anomalies, "capacity_alert:kimi").evidence.map((entry) => entry.runId), ["run_today"], "镜像的证据同样只带本轮");

  // 各运行行：几个月前那几条老运行不再挂这件事（它们自己的"过期未处理"失败照旧）。
  const rows = new Map(selectOwnerWorkers(snap, out, { now: NOW }).map((row) => [row.run.runId, row.attentionIds]));
  for (const oldId of ["run_oct_1", "run_oct_beta"]) {
    assert.ok(rows.has(oldId), `前提：${oldId} 以过期未处理留在历史行里`);
    assert.ok(!rows.get(oldId).some((id) => id.startsWith("capacity")), `${oldId} 不挂额度事项`);
  }
  assert.equal(rows.has("run_ok_oct"), false, "成功那次运行在 24 小时窗口外，本来就不在默认范围里");
  assert.deepEqual(rows.get("run_today"), ["capacity:kimi", "capacity_alert:kimi", "failed:run_today"], "今天那条挂着这次的额度事项");
});

test("第 248 批对照: 同一轮里连续失败两次，两条都在 runIds 里", () => {
  const DAY = 24 * HOUR;
  const kimis = { laneId: "kimi", agentId: "kimi" };
  const fail1 = exhausted(kimis, 2 * HOUR, { runId: "run_fail_1", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) });
  const fail2 = exhausted(kimis, HOUR, { runId: "run_fail_2", startedAt: ago(90 * MINUTE), terminalAt: ago(HOUR) });
  const noBreak = byId(derive(snapshot([fail1, fail2])).decide, "capacity:kimi");
  assert.deepEqual(noBreak.runIds, ["run_fail_1", "run_fail_2"], "这一轮还没有成功打断：两条都算");
  // 再往前一轮的老失败 + 中间一次成功：只留本轮这两条。
  const afterSuccess = byId(derive(snapshot([
    exhausted(kimis, 40 * DAY, { runId: "run_old", startedAt: ago(41 * DAY), terminalAt: ago(40 * DAY) }),
    run({ runId: "run_ok", ...kimis, startedAt: ago(39 * DAY + 10 * MINUTE), terminalAt: ago(39 * DAY), deliveryRequested: false }),
    fail1,
    fail2,
  ])).decide, "capacity:kimi");
  assert.deepEqual(afterSuccess.runIds, ["run_fail_1", "run_fail_2"], "同一轮的两条都在；上一轮的老失败不在");
  // 读不出完成时刻的成功不能当本轮起点（与 earliestSuccess 同一口径）：退回证据那几条。
  const unreadableSuccess = byId(derive(snapshot([
    fail1,
    fail2,
    run({ runId: "run_ok_unreadable", ...kimis, state: "completed", terminalAt: null, deliveryRequested: false }),
  ])).decide, "capacity:kimi");
  assert.deepEqual(unreadableSuccess.runIds, ["run_fail_1", "run_fail_2"], "时刻读不出的成功不能把观测切成两轮");
});

test("第 248 批: 已了结的额度事项取解除之前的那一轮——解除之后才完成的成功不算本轮起点", () => {
  const DAY = 24 * HOUR;
  const kimis = { laneId: "kimi", agentId: "kimi" };
  const snap = snapshot([
    // 40 天前的老失败、39 天前的成功；今天 2 小时前又失败、30 分钟前跑成（解除）。
    exhausted(kimis, 40 * DAY, { runId: "run_a", startedAt: ago(41 * DAY), terminalAt: ago(40 * DAY) }),
    run({ runId: "run_ok_oct", ...kimis, startedAt: ago(39 * DAY + 10 * MINUTE), terminalAt: ago(39 * DAY), deliveryRequested: false }),
    exhausted(kimis, 2 * HOUR, { runId: "run_b", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    run({ runId: "run_ok_now", ...kimis, startedAt: ago(HOUR), terminalAt: ago(30 * MINUTE), deliveryRequested: false }),
  ]);
  const item = byId(derive(snap).resolved, "capacity:kimi");
  assert.ok(item !== null, "前提：30 分钟前同车道跑成 → 已了结");
  assert.deepEqual([item.resolution, item.resolvedAt], ["later_success", ago(30 * MINUTE)]);
  assert.deepEqual(item.runIds, ["run_b"], "解除之前那一轮（39 天前那次成功之后）的观测");
  assert.deepEqual(item.evidence.map((entry) => entry.runId), ["run_b", "run_ok_now"],
    "第 250 批：证据只取本轮（解除之前那一轮）的观测，解除证据照旧追加在末尾；10 月的老观测不进引用");
});

test("第 248b 批: 算不出本轮起点时，退路也只留距最后一条观测 24 小时以内的观测——老运行不因退路回到看板", () => {
  const DAY = 24 * HOUR;
  // 一条从没成功过的车道：12 次失败，最早一次 63 天前、最晚一次 1 小时前（今天）。
  const ages = [63, 56, 49, 42, 35, 28, 21, 14, 7, 2].map((days) => days * DAY).concat([23 * HOUR, HOUR]);
  const observations = ages.map((observedAgoMs, index) => exhausted(LANE, observedAgoMs, {
    runId: `run_${index}`, startedAt: ago(observedAgoMs + 10 * MINUTE), terminalAt: ago(observedAgoMs),
  }));
  const item = byId(derive(snapshot(observations)).decide, "capacity:glm-pro");
  assert.ok(item !== null, "前提：今天这条观测让额度事项成立");
  assert.deepEqual(item.runIds, ["run_10", "run_11"], "退路只有 24 小时以内的两条（23 小时前、1 小时前）");
  // 第 250 批：证据也只取本轮（退路那两条）；老观测不因为"最新 10 条"回到引用里。
  assert.deepEqual(item.evidence.map((entry) => entry.runId), ["run_10", "run_11"], "证据只有退路那两条");

  // 以最后一条观测为基准的 24 小时边界：恰好 24 小时仍在，多一毫秒就不在；最后一条观测本身保留。
  const boundary = (olderAgoMs) => byId(derive(snapshot([
    exhausted(LANE, olderAgoMs, { runId: "run_older", startedAt: ago(olderAgoMs + MINUTE), terminalAt: ago(olderAgoMs) }),
    exhausted(LANE, HOUR, { runId: "run_latest", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ])).decide, "capacity:glm-pro");
  assert.deepEqual(boundary(HOUR + OWNER_ATTENTION_WINDOW_MS).runIds, ["run_older", "run_latest"], "恰好 24 小时仍在退路里");
  assert.deepEqual(boundary(HOUR + OWNER_ATTENTION_WINDOW_MS + 1).runIds, ["run_latest"], "多一毫秒就不在；最后一条观测本身保留");
  assert.deepEqual(boundary(HOUR + OWNER_ATTENTION_WINDOW_MS).evidence.map((entry) => entry.runId), ["run_older", "run_latest"],
    "证据同样只取退路里的那两条");
  assert.deepEqual(boundary(HOUR + OWNER_ATTENTION_WINDOW_MS + 1).evidence.map((entry) => entry.runId), ["run_latest"],
    "多一毫秒的观测既不进 runIds 也不进证据");
});

test("第 250 批: 有本轮起点时，证据取本轮观测按时刻升序的最后 10 条——起点之前的观测一条都不进", () => {
  const DAY = 24 * HOUR;
  // 同一车道：40 天前跑成过一次（本轮起点）；之后 12 次额度失败（12 小时前到 1 小时前，数组顺序故意打乱）。
  const observations = [];
  for (const observedAgoMs of [3, 11, 5, 12, 1, 8, 6, 2, 10, 4, 9, 7]) {
    observations.push(exhausted(LANE, observedAgoMs * HOUR, {
      runId: `run_${observedAgoMs}`, startedAt: ago(observedAgoMs * HOUR + 10 * MINUTE), terminalAt: ago(observedAgoMs * HOUR),
    }));
  }
  const snap = snapshot([
    exhausted(LANE, 40 * DAY, { runId: "run_old", startedAt: ago(41 * DAY), terminalAt: ago(40 * DAY) }),
    run({ runId: "run_ok", laneId: LANE.laneId, agentId: LANE.agentId, startedAt: ago(39 * DAY + 10 * MINUTE), terminalAt: ago(39 * DAY), deliveryRequested: false }),
    ...observations,
  ]);
  const item = byId(derive(snap).decide, "capacity:glm-pro");
  assert.ok(item !== null, "前提：今天的观测让额度事项成立");
  assert.equal(item.runIds.length, 12, "runIds 照旧列本轮全部 12 条观测（起点之后）");
  assert.ok(!item.runIds.includes("run_old"), "起点之前的老观测不在 runIds");
  assert.equal(item.evidence.length, OWNER_ATTENTION_CAPACITY_EVIDENCE_MAX, "证据只留本轮最新的 10 条（起点之前的先被排掉）");
  assert.deepEqual(item.evidence.map((entry) => entry.runId), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((h) => `run_${h}`),
    "按观测时刻升序：11 / 12 小时前的两条最早，被截掉；10 月那条不在里面");
});

// =====================================================================
// failed — 失败的运行
// =====================================================================
test("failed: 24 小时内失败的运行 → open 异常；快照读得全、谱系根已知、没有链到它的后续 → followUp: none；原因只给 category 与 code", () => {
  const out = derive(snapshot([failedRun({ terminalAt: ago(HOUR), failure: { category: "provider_error", code: "backend_error", evidence: "SECRET /d/private/x" } })]));
  assert.deepEqual(out.anomalies, [{
    id: "failed:run_a",
    kind: "failed",
    state: "open",
    runIds: ["run_a"],
    projectSlugs: ["alpha"],
    since: ago(HOUR),
    followUp: "none",
    followUpRuns: [],
    failure: { category: "provider_error", code: "backend_error" },
    evidence: [{ runId: "run_a", at: ago(HOUR), seq: null }],
    handling: null, // 第 238 批：同谱系没有更新的运行，也没有交付提交落在别的分支上
  }]);
  assert.deepEqual(out.decide, []);
  assert.deepEqual(out.resolved, []);
});

test("failed: 超过 24 小时、终态时刻读不到、不是 failed 的不成立", () => {
  assert.equal(derive(snapshot([failedRun({ terminalAt: ago(OWNER_ATTENTION_WINDOW_MS) })])).anomalies.length, 1);
  // 第 242a / 270 批：超过窗口的未了结失败不再凭空消失——进了 expired（未收尾），
  // 但不在"等主控处理"栏里。
  const old = derive(snapshot([failedRun({ terminalAt: ago(OWNER_ATTENTION_WINDOW_MS + 1) })]));
  nowhere(old, "failed:run_a");
  assert.deepEqual(old.expired.map((item) => item.id), ["failed:run_a"]);
  // 第 270 批：终态时刻读不出、说不清年龄的也照样进 expired（未收尾，只是不占那两栏）。
  const noTime = derive(snapshot([failedRun({ terminalAt: null })]));
  nowhere(noTime, "failed:run_a");
  assert.deepEqual(noTime.expired.map((item) => [item.id, item.since]), [["failed:run_a", null]]);
  nowhere(derive(snapshot([run({ terminalAt: ago(HOUR) })])), "failed:run_a");
});

test("failed: 同一谱系里有运行在它之后完成 → resolved / later_success（取最早的那个）", () => {
  const root = failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(3 * HOUR) });
  // 后续运行在失败之后才开始（startedAt >= 失败的 terminalAt），完成时刻是 terminalAt。
  const child = (runId, terminalAgoMs) => run({
    runId, lineageRootRunId: "run_root", startedAt: ago(terminalAgoMs + 5 * MINUTE), terminalAt: ago(terminalAgoMs), deliveryRequested: false,
  });
  const out = derive(snapshot([root, child("run_c1", 2 * HOUR)]));
  assert.deepEqual(outcome(out), { decide: [], anomalies: [], resolved: [["failed:run_root", "later_success", ago(2 * HOUR)]] });
  assert.deepEqual(out.resolved[0], {
    id: "failed:run_root",
    kind: "failed",
    state: "resolved",
    runIds: ["run_root"],
    projectSlugs: ["alpha"],
    since: ago(3 * HOUR),
    resolvedAt: ago(2 * HOUR),
    resolution: "later_success",
    failure: { category: "provider_error", code: "backend_error" },
    evidence: [
      { runId: "run_root", at: ago(3 * HOUR), seq: null },
      { runId: "run_c1", at: ago(2 * HOUR), seq: null },
    ],
  });
  // 多个后续完成取最早的那个；完成在失败之前的不算。
  const several = derive(snapshot([root, child("run_c2", 50 * MINUTE), child("run_c1", 2 * HOUR), child("run_c0", 5 * HOUR)]));
  assert.equal(several.resolved[0].resolvedAt, ago(2 * HOUR));
  assert.deepEqual(several.resolved[0].evidence.at(-1), { runId: "run_c1", at: ago(2 * HOUR), seq: null });
});

test("failed: retryOf 指向它的运行在它之后完成也算后续成功（且在失败之后才开始）", () => {
  const out = derive(snapshot([
    failedRun({ runId: "run_first", terminalAt: ago(3 * HOUR) }),
    run({ runId: "run_retry", retryOf: "run_first", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), deliveryRequested: false }),
  ]));
  assert.deepEqual(outcome(out).resolved, [["failed:run_first", "later_success", ago(HOUR)]]);
  assert.deepEqual(out.anomalies, []);
});

test("failed: 并发跑着的兄弟运行不算解除——即使它完成得比失败晚，开始却在失败之前", () => {
  const root = failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(2 * HOUR) });
  // 兄弟运行 3 小时前就开始了（与失败并发），1 小时前完成：不是"后续成功"。
  const sibling = run({
    runId: "run_sibling", lineageRootRunId: "run_root", startedAt: ago(3 * HOUR), terminalAt: ago(HOUR), deliveryRequested: false,
  });
  const out = derive(snapshot([root, sibling]));
  assert.deepEqual(outcome(out).anomalies, [["failed:run_root", "open"]]);
  assert.deepEqual(out.resolved, []);
  // startedAt 读不到时也确认不了"在失败之后开始"：不当作后续成功。
  const unknownStart = run({
    runId: "run_child", lineageRootRunId: "run_root", startedAt: null, terminalAt: ago(HOUR), deliveryRequested: false,
  });
  assert.deepEqual(derive(snapshot([root, unknownStart])).resolved, []);
  // 等于失败时刻（同一毫秒）算"之后开始"。
  const sameMs = run({
    runId: "run_child", lineageRootRunId: "run_root", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), deliveryRequested: false,
  });
  assert.deepEqual(outcome(derive(snapshot([root, sameMs]))).resolved, [["failed:run_root", "later_success", ago(HOUR)]]);
  // followUp 也认同一个"后续"：并发在跑的兄弟（开始于失败之前）不算后续（读得全时是 none），
  // 开始时刻读不到的链到它的运行确认不了先后（unknown）；在失败之后才开始的才算（exists）。
  const liveSibling = live({ runId: "run_live_sibling", lineageRootRunId: "run_root", startedAt: ago(3 * HOUR) });
  assert.equal(derive(snapshot([root, liveSibling])).anomalies[0].followUp, "none");
  const liveUnknownStart = live({ runId: "run_live_unknown", lineageRootRunId: "run_root", startedAt: null });
  assert.equal(derive(snapshot([root, liveUnknownStart])).anomalies[0].followUp, "unknown");
  const liveLater = live({ runId: "run_live_later", lineageRootRunId: "run_root", startedAt: ago(2 * HOUR) });
  const later = derive(snapshot([root, liveLater])).anomalies[0];
  assert.equal(later.followUp, "exists");
  assert.deepEqual(later.followUpRuns, [{ runId: "run_live_later", state: "running" }]);
});

test("failed: 有后续 → open + followUp: exists，带后续 run 的当前状态（同谱系或 retryOf，且在失败之后才开始；运行中只是其中一种状态）", () => {
  const root = failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(3 * HOUR) });
  const byLineage = derive(snapshot([root, live({ runId: "run_child", lineageRootRunId: "run_root", startedAt: ago(2 * HOUR) })]));
  assert.deepEqual(outcome(byLineage).anomalies, [["failed:run_root", "open"]]);
  assert.equal(byLineage.anomalies[0].followUp, "exists");
  assert.deepEqual(byLineage.anomalies[0].followUpRuns, [{ runId: "run_child", state: "running" }]);
  const byRetry = derive(snapshot([
    failedRun({ runId: "run_first", terminalAt: ago(3 * HOUR) }),
    live({ runId: "run_retry", retryOf: "run_first", startedAt: ago(2 * HOUR) }),
  ]));
  assert.equal(byRetry.anomalies[0].followUp, "exists");
  assert.deepEqual(byRetry.anomalies[0].followUpRuns, [{ runId: "run_retry", state: "running" }]);
});

test("failed: 重试已经启动、又失败了 → 仍是 followUp: exists，状态是 failed（不再写后续未知）；各种未成功的状态都带出来", () => {
  const first = failedRun({ runId: "run_first", terminalAt: ago(3 * HOUR) });
  const retry = (runId, state, startedAgo, over = {}) => run({
    runId, retryOf: "run_first", state, terminal: !["running", "pending", "submitted"].includes(state), startedAt: ago(startedAgo),
    terminalAt: ["running", "pending", "submitted"].includes(state) ? null : ago(startedAgo - 10 * MINUTE), deliveryRequested: false, ...over,
  });
  const failedRetry = derive(snapshot([first, retry("run_retry", "failed", 2 * HOUR)]));
  assert.deepEqual(outcome(failedRetry).anomalies.filter(([id]) => id === "failed:run_first"), [["failed:run_first", "open"]], "原失败仍未了结（后续没成功）");
  assert.equal(byId(failedRetry.anomalies, "failed:run_first").followUp, "exists");
  assert.deepEqual(byId(failedRetry.anomalies, "failed:run_first").followUpRuns, [{ runId: "run_retry", state: "failed" }]);
  for (const state of ["aborted", "timed_out", "pending", "submitted"]) {
    const out = derive(snapshot([first, retry("run_retry", state, 2 * HOUR)]));
    assert.deepEqual(byId(out.anomalies, "failed:run_first").followUpRuns, [{ runId: "run_retry", state }], state);
  }
  // 几次重试：按开始先后列出（最新的在最后），至多 5 个。
  const chain = [retry("run_t1", "failed", 150 * MINUTE), retry("run_t2", "failed", 120 * MINUTE), retry("run_t3", "running", 60 * MINUTE)];
  const several = derive(snapshot([first, ...chain]));
  assert.deepEqual(byId(several.anomalies, "failed:run_first").followUpRuns.map((entry) => [entry.runId, entry.state]), [["run_t1", "failed"], ["run_t2", "failed"], ["run_t3", "running"]]);
  const many = derive(snapshot([first, ...Array.from({ length: 8 }, (_, i) => retry(`run_m${i}`, "failed", (170 - i * 10) * MINUTE))]));
  assert.deepEqual(byId(many.anomalies, "failed:run_first").followUpRuns.map((entry) => entry.runId), ["run_m3", "run_m4", "run_m5", "run_m6", "run_m7"], "最近的 5 个");
  // 后续成功了：事项了结（resolved），不再带 followUp。
  const solved = derive(snapshot([first, retry("run_ok", "completed", 2 * HOUR)]));
  assert.equal(byId(solved.anomalies, "failed:run_first"), null);
  assert.equal("followUp" in solved.resolved[0], false);
});

test("failed: 没有后续的证据——只有快照全部读得出、没有谱系冲突、失败运行自己的谱系根已知时才写 none；缺一条就是 unknown", () => {
  const failedAlone = (over = {}) => failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(3 * HOUR), ...over });
  const followUpOf = (runs) => byId(derive(snapshot(runs)).anomalies, "failed:run_root").followUp;
  assert.equal(followUpOf([failedAlone()]), "none");
  assert.equal(followUpOf([failedAlone(), run({ runId: "run_other", deliveryRequested: false })]), "none", "别的无关运行不影响");
  // 任何一个读不出的运行都可能是后续：证据不足。
  assert.equal(followUpOf([failedAlone(), unreadable({ runId: "run_blind" })]), "unknown");
  // 任何一个谱系声明冲突的运行也认不出归属。
  assert.equal(followUpOf([failedAlone(), run({ runId: "run_conflict", lineageRootRunId: null, lineageRootConflict: true, deliveryRequested: false })]), "unknown");
  // 失败运行自己的谱系根读不到：认不出谁链到它。
  assert.equal(followUpOf([failedAlone({ lineageRootRunId: null })]), "unknown");
  assert.equal(followUpOf([failedAlone({ lineageRootRunId: null, lineageRootConflict: true })]), "unknown");
  // 链到它、但开始时刻读不到的运行：确认不了先后。
  assert.equal(followUpOf([failedAlone(), live({ runId: "run_nostart", lineageRootRunId: "run_root", startedAt: null })]), "unknown");
  // 但已确认有后续时，别的读不出的运行不改变"有"。
  assert.equal(followUpOf([failedAlone(), live({ runId: "run_later", lineageRootRunId: "run_root", startedAt: ago(2 * HOUR) }), unreadable({ runId: "run_blind" })]), "exists");
});

test("failed: 它的交付已裁决 → resolved / decided", () => {
  const out = derive(snapshot([failedRun({
    terminalAt: ago(HOUR),
    delivery: fresh({ acceptance: { status: "rejected", decidedAt: ago(30 * MINUTE) } }),
  })]));
  assert.deepEqual(outcome(out), { decide: [], anomalies: [], resolved: [["failed:run_a", "decided", ago(30 * MINUTE)]] });
});

test("failed: 后续认不出时不说「没有后续」——谱系根读不到、后续运行读不出，followUp 都是 unknown；原因照抄闭集码", () => {
  const conflict = derive(snapshot([failedRun({
    lineageRootRunId: null, lineageRootConflict: true, terminalAt: ago(HOUR), failure: { category: "unknown", code: null },
  })]));
  assert.equal(conflict.anomalies[0].followUp, "unknown");
  assert.deepEqual(conflict.anomalies[0].followUpRuns, []);
  assert.deepEqual(conflict.anomalies[0].failure, { category: "unknown", code: null });
  const blind = derive(snapshot([
    failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(3 * HOUR) }),
    unreadable({ runId: "run_child" }),
  ]));
  assert.equal(blind.anomalies[0].followUp, "unknown");
  // 没有请求交付的失败运行不存在"已裁决"：仍是 open。
  assert.equal(blind.anomalies[0].state, "open");
});

// =====================================================================
// silent / process_only — 只有现时状态
// =====================================================================
test("silent / process_only: 非终态且超过 30 分钟才列；恰好 30 分钟不算", () => {
  const quietAgo = OWNER_ATTENTION_QUIET_AFTER_MS + 1;
  const silent = derive(snapshot([live({ liveness: "silent", quietSince: ago(quietAgo) })]));
  assert.deepEqual(silent.anomalies, [{
    id: "silent:run_a",
    kind: "silent",
    state: "open",
    runIds: ["run_a"],
    projectSlugs: ["alpha"],
    since: ago(quietAgo),
    evidence: [{ runId: "run_a", at: ago(quietAgo), seq: null }],
  }]);
  assert.deepEqual(derive(snapshot([live({ liveness: "silent", quietSince: ago(OWNER_ATTENTION_QUIET_AFTER_MS) })])).anomalies, []);
  const processOnly = derive(snapshot([live({ liveness: "process_only", quietSince: ago(HOUR) })]));
  assert.deepEqual(processOnly.anomalies.map((item) => [item.id, item.state, item.since]), [["process_only:run_a", "open", ago(HOUR)]]);
  // 有进展的、已终态的不列。
  assert.deepEqual(derive(snapshot([live({ liveness: "progress", quietSince: ago(HOUR) })])).anomalies, []);
  assert.deepEqual(derive(snapshot([run({ liveness: "silent", quietSince: ago(HOUR) })])).anomalies, []);
});

test("silent / process_only: quietSince 读不到 → 列为 unknown；只有现时状态，不进 resolved", () => {
  const unknownSince = derive(snapshot([live({ liveness: "silent", quietSince: null })]));
  assert.deepEqual(unknownSince.anomalies.map((item) => [item.id, item.state, item.since]), [["silent:run_a", "unknown", null]]);
  // 同一份快照，now 推进 11 分钟：越过门限后出现。
  const quiet = snapshot([live({ liveness: "silent", quietSince: ago(20 * MINUTE) })]);
  assert.deepEqual(derive(quiet).anomalies, []);
  assert.deepEqual(ids(derive(quiet, NOW + 11 * MINUTE).anomalies), ["silent:run_a"]);
  // 活性一旦不是 silent（运行有了进展），事项从列表消失，resolved 里也没有它。
  const progressed = snapshot([live({ liveness: "progress", quietSince: ago(20 * MINUTE) })]);
  assert.deepEqual(outcome(derive(progressed, NOW + 11 * MINUTE)), { decide: [], anomalies: [], resolved: [] });
});

// =====================================================================
// 读不到不当成"没有"或"已了结"
// =====================================================================
test("读不出的运行不产生任何事项，只计入 liveness.unknown", () => {
  const out = derive(snapshot([unreadable()]));
  assert.deepEqual(outcome(out), { decide: [], anomalies: [], resolved: [] });
  assert.equal(out.counts.liveness.unknown, 1);
  assert.equal(out.counts.running, 0);
  assert.equal(out.counts.deliveryUnobservable, 0);
});

test("deriveOwnerAttention: now 不是可表示的时刻 → TypeError（调用方的错，不发一份残缺结果）", () => {
  for (const options of [{ now: NaN }, { now: undefined }, { now: "1760000000000" }, {}]) {
    assert.throws(() => deriveOwnerAttention(snapshot([]), options), /now/i, JSON.stringify(options));
  }
});

test("deriveOwnerAttention: 不改动传入的快照（纯函数）", () => {
  const snap = mixedSnapshot();
  const before = JSON.stringify(snap);
  const first = derive(snap);
  selectOwnerWorkers(snap, first, { now: NOW });
  ownerLanes(snap, first);
  assert.equal(JSON.stringify(snap), before);
});

// =====================================================================
// 稳定 id、resolved 窗口、counts —— 共用一份混合夹具
// =====================================================================
function mixedSnapshot() {
  return snapshot([
    live({ runId: "run_live", quietSince: ago(40 * MINUTE), liveness: "silent", stage: "starting" }),
    exhausted({ laneId: "kimi", agentId: "kimi" }, HOUR, { runId: "run_fail", project: { slug: "beta", name: "Beta" } }),
    run({ runId: "run_wait", delivery: delivered({ settledAt: ago(3 * HOUR) }) }),
    run({ runId: "run_decided", delivery: delivered({
      verification: FAILED_VERIFICATION, acceptance: { status: "accepted", decidedAt: ago(HOUR) }, settledAt: ago(4 * HOUR),
    }) }),
    run({ runId: "run_unseen", delivery: delivered({ settledAt: ago(HOUR), branchPresent: null }) }),
  ], [consult({ reviewedRunId: "run_wait", seats: [seat("run_live", "FIX_FIRST"), seat("run_wait", "PASS")] })], [ALPHA, BETA]);
}

test("稳定 id: 同一份快照算两次结果相同；换 now 只改时效，id 不变", () => {
  const first = derive(mixedSnapshot());
  assert.deepEqual(derive(mixedSnapshot()), first);
  const later = derive(mixedSnapshot(), NOW + 10 * MINUTE);
  assert.deepEqual(outcome(later), outcome(first));
  // 未了结的按 since 从早到晚（等得最久的在前），同一时刻按 id。
  assert.deepEqual(ids(first.decide), ["awaiting_decision:run_wait", "consult_split:alpha:consult_1", "capacity:kimi"]);
  assert.deepEqual(ids(first.anomalies), ["failed:run_fail", "capacity_alert:kimi", "silent:run_live"]);
  assert.deepEqual(ids(first.resolved), ["awaiting_decision:run_decided", "verification_failed:run_decided"]);
});

// =====================================================================
// 第 331b 批：worker 停手提问（worker_question）
// =====================================================================
const workerQuestionRun = (overrides = {}) => failedRun({
  workerQuestion: { kind: "lead_decision_required", answeredByRunId: null, answeredAt: null },
  failure: { category: "worker_question", code: null },
  deliveryRequested: false,
  ...overrides,
});

test("worker_question: 立刻进 decide（不等 60 分钟），不再是 failed；30 小时后也不进 expired，handling 为 null", () => {
  const snap = snapshot([workerQuestionRun({ runId: "run_wq", terminalAt: ago(2 * MINUTE), terminalSeq: 7 })]);
  const out = derive(snap);
  const item = byId(out.decide, "worker_question:run_wq");
  assert.ok(item, JSON.stringify(out));
  assert.deepEqual(
    [item.kind, item.state, item.since, item.handling, item.questionKind],
    ["worker_question", "open", ago(2 * MINUTE), null, "lead_decision_required"],
  );
  assert.deepEqual(item.evidence, [{ runId: "run_wq", at: ago(2 * MINUTE), seq: 7 }]);
  assert.deepEqual(out.anomalies, []);
  assert.deepEqual(out.expired, []);
  nowhere(out, "failed:run_wq");
  assert.equal(out.counts.decide.open, 1);

  const later = derive(snap, NOW + 30 * HOUR);
  assert.ok(byId(later.decide, "worker_question:run_wq"), "30 小时后仍在 decide");
  assert.deepEqual(later.anomalies, []);
  assert.deepEqual(later.expired, []);
  nowhere(later, "failed:run_wq");
  // 默认 Workers 范围仍把这条超 24 小时未答复的提问运行带进来。
  const listed = selectOwnerWorkers(snap, later, { now: NOW + 30 * HOUR });
  assert.ok(listed.some((row) => row.run?.runId === "run_wq"), JSON.stringify(listed.map((row) => row.run?.runId)));
});

test("worker_question: answered 先于 lineage_closed；resolvedAt = answeredAt，证据是答复子运行", () => {
  const answeredAt = ago(HOUR);
  const snap = snapshot([workerQuestionRun({
    runId: "run_wq",
    terminalAt: ago(4 * HOUR),
    lineageClosedAt: ago(30 * MINUTE),
    workerQuestion: { kind: "scope_expansion_required", answeredByRunId: "run_answer", answeredAt },
  })]);
  const out = derive(snap);
  assert.deepEqual(out.decide, []);
  assert.deepEqual(out.anomalies, []);
  assert.deepEqual(out.expired, []);
  const resolved = byId(out.resolved, "worker_question:run_wq");
  assert.ok(resolved, JSON.stringify(out.resolved));
  assert.equal(resolved.resolution, "answered");
  assert.equal(resolved.resolvedAt, answeredAt);
  assert.equal(resolved.questionKind, "scope_expansion_required");
  assert.deepEqual(resolved.evidence.at(-1), { runId: "run_answer", at: answeredAt, seq: null });
  nowhere(out, "failed:run_wq");
});

test("worker_question: 未答复但谱系已关 → lineage_closed；resolvedAt 为关线时间", () => {
  const snap = snapshot([workerQuestionRun({
    runId: "run_wq",
    terminalAt: ago(4 * HOUR),
    lineageClosedAt: ago(HOUR),
  })]);
  const out = derive(snap);
  const resolved = byId(out.resolved, "worker_question:run_wq");
  assert.ok(resolved, JSON.stringify(out.resolved));
  assert.deepEqual([resolved.resolution, resolved.resolvedAt], ["lineage_closed", ago(HOUR)]);
  nowhere(out, "failed:run_wq");
});

test("闭集: 每种事项、每种状态、每种解除都出现，且字段取值都在导出的闭集里", () => {
  // 把剩余的种类与解除依据凑齐（mixedSnapshot 已有会审、等裁决、额度、失败、静默、裁决）。
  const kimis = { laneId: "kimi", agentId: "kimi" };
  const rich = derive(snapshot([
    exhausted(kimis, 2 * HOUR, { runId: "run_q" }), // 之后同车道有运行完成 → later_success
    run({ runId: "run_ok", ...kimis, terminalAt: ago(HOUR), deliveryRequested: false }),
    workerQuestionRun({ runId: "run_wq_open", terminalAt: ago(2 * HOUR) }),
    workerQuestionRun({
      runId: "run_wq_answered",
      terminalAt: ago(2 * HOUR),
      workerQuestion: { kind: "lead_decision_required", answeredByRunId: "run_wq_answer", answeredAt: ago(HOUR) },
    }),
    exhausted(LANE, HOUR, { // overloaded → rate_limited
      runId: "run_rl", failure: { category: "provider_capacity", code: "overloaded" }, capacity: { code: "overloaded", observedAt: ago(HOUR) },
    }),
    run({ runId: "run_unavail", delivery: fresh({ verification: { status: "unavailable", reverify: NONE } }) }),
    // 第 240f 批：交付已打包、验证长期没有结果 → verification_pending（闭集里的这一种也真的会出现）。
    run({ runId: "run_verify_pending", delivery: delivered({ verification: { status: "pending", reverify: NONE }, settlement: { status: "unsettled", reason: "verification_pending" }, settledAt: null }) }),
    run({ runId: "run_amb", delivery: fresh({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null }) }),
    run({ runId: "run_reverify", delivery: fresh({ verification: { status: "passed", reverify: { status: "complete", reason: "tooling_invalid" } } }) }),
    run({ runId: "run_sup", delivery: delivered({ settledAt: ago(5 * HOUR) }), supersededByRunId: "run_child" }),
    run({ runId: "run_child", lineageRootRunId: "run_sup", delivery: fresh({ acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) }),
    // 第 238 批：主控关掉了这条谱系 → failed 事项了结（lineage_closed）。
    failedRun({ runId: "run_closed", terminalAt: ago(3 * HOUR), lineageClosedAt: ago(2 * HOUR) }),
    // 第 238 批：同谱系里有一轮在失败之后才开始 → 主控在处理（handling = newer_run）。
    failedRun({ runId: "run_handling", terminalAt: ago(2 * HOUR) }),
    live({ runId: "run_handling_next", lineageRootRunId: "run_handling", deliveryRequested: false, startedAt: ago(HOUR) }),
    live({ runId: "run_po", liveness: "process_only", quietSince: ago(HOUR) }),
    live({ runId: "run_unk", liveness: "silent", quietSince: null }),
    live({ runId: "run_rl_child", lineageRootRunId: "run_rl", startedAt: ago(3 * HOUR) }), // run_rl 的后续还在跑（在失败之后开始）→ followUp: running
    // 第 242a 批：会审失败席位被跟进的一轮成功作答 → redispatched（已重发）。
    failedRun({ runId: "run_redispatch_fail", terminalAt: ago(3 * HOUR) }),
    run({ runId: "run_redispatch_ok", terminalAt: ago(2 * HOUR), startedAt: ago(4 * HOUR) }),
    // 第 269 批：交付审查会审的席位失败后，被审运行被收下 → subject_settled（被审交付已了结）。
    failedRun({ runId: "run_subject_fail", terminalAt: ago(3 * HOUR) }),
    run({
      runId: "run_subject_rev", terminalAt: ago(5 * HOUR),
      delivery: delivered({ settledAt: ago(90 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(HOUR) } }),
    }),
  ], [
    {
      consultId: "consult_redispatch_old", projectSlug: "alpha", createdAt: ago(4 * HOUR), reviewedRunId: null, q1Declared: false,
      seats: [{ agentId: "seat", runId: "run_redispatch_fail", runState: "failed", q1: null, replied: false }],
    },
    {
      consultId: "consult_redispatch_new", projectSlug: "alpha", createdAt: ago(2 * HOUR), follows: "consult_redispatch_old",
      reviewedRunId: null, q1Declared: false,
      seats: [{ agentId: "seat", runId: "run_redispatch_ok", runState: "completed", q1: "PASS", replied: true }],
    },
    {
      consultId: "consult_subject_settled", projectSlug: "alpha", createdAt: ago(4 * HOUR), reviewedRunId: "run_subject_rev", q1Declared: false,
      seats: [{ agentId: "seat", runId: "run_subject_fail", runState: "failed", q1: null, replied: false }],
    },
  ]));
  // followUp 的三个值都要真的出现：rich 里有后续（exists）、mixedSnapshot 读得全且没有后续（none）、blind 里有读不出的运行（unknown）。
  const blind = derive(snapshot([failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(3 * HOUR) }), unreadable({ runId: "run_child" })]));
  const all = [derive(mixedSnapshot()), rich, blind].flatMap((out) => [...out.decide, ...out.anomalies, ...out.resolved, ...out.expired]);
  for (const item of all) {
    assert.ok(OWNER_ATTENTION_STATES.includes(item.state), item.id);
    assert.ok(OWNER_ATTENTION_KINDS.includes(item.kind), item.id);
    assert.equal("resolution" in item, item.state === "resolved", `${item.id}: resolution 只在 resolved 时有`);
    assert.equal("resolvedAt" in item, item.state === "resolved", `${item.id}: resolvedAt 只在 resolved 时有`);
    if (item.state === "resolved") assert.ok(OWNER_ATTENTION_RESOLUTIONS.includes(item.resolution), item.id);
    if ("followUp" in item) {
      assert.equal(item.kind, "failed", item.id);
      assert.ok(OWNER_ATTENTION_FOLLOW_UPS.includes(item.followUp), item.id);
    }
    // 第 238 批：主控事项另带 handling（null 或两种证据之一）；其余种类没有这个字段。
    if ("handling" in item) {
      assert.ok(OWNER_ATTENTION_HANDLING_KINDS.includes(item.kind), `${item.id}: handling 只给主控事项`);
      if (item.handling !== null) {
        assert.ok(OWNER_ATTENTION_HANDLING_EVIDENCE.includes(item.handling.kind), item.id);
        assert.equal(typeof item.handling.evidence, "string", item.id);
      }
    }
    for (const entry of item.evidence) assert.deepEqual(entry, { runId: entry.runId, at: entry.at, seq: null }, `${item.id} 的证据只有 runId / at / seq`);
  }
  for (const out of [derive(mixedSnapshot()), rich]) {
    for (const item of out.decide) assert.ok(OWNER_ATTENTION_DECIDE_KINDS.includes(item.kind), `${item.id} 在 decide 栏`);
    for (const item of out.anomalies) assert.ok(OWNER_ATTENTION_ANOMALY_KINDS.includes(item.kind), `${item.id} 在 anomalies 栏`);
  }
  // 闭集里没有凑数的成员：每一种都真的会出现。
  assert.deepEqual([...new Set(all.map((item) => item.kind))].sort(), [...OWNER_ATTENTION_KINDS].sort());
  assert.deepEqual([...new Set(all.map((item) => item.state))].sort(), [...OWNER_ATTENTION_STATES].sort());
  assert.deepEqual([...new Set(all.map((item) => item.resolution).filter((value) => value !== undefined))].sort(), [...OWNER_ATTENTION_RESOLUTIONS].sort());
  assert.deepEqual([...new Set(all.map((item) => item.followUp).filter((value) => value !== undefined))].sort(), [...OWNER_ATTENTION_FOLLOW_UPS].sort());
});

test("resolved: 只收 resolvedAt 在 24 小时内的，按 resolvedAt 倒序；resolvedAt 为 null 的不进", () => {
  const decidedAt = (label, ms) => run({
    runId: `run_${label}`,
    // 收口后等了 3 小时才裁决（settledAt 比裁决早 3 小时），所以这件"等裁决"是成立过的。
    delivery: delivered({ acceptance: { status: "accepted", decidedAt: ago(ms) }, settledAt: ago(ms + 3 * HOUR) }),
  });
  const out = derive(snapshot([
    decidedAt("5h", 5 * HOUR),
    decidedAt("1h", HOUR),
    decidedAt("24h", OWNER_ATTENTION_WINDOW_MS),
    decidedAt("25h", OWNER_ATTENTION_WINDOW_MS + 1),
    run({ runId: "run_null", delivery: delivered({ acceptance: { status: "rejected", decidedAt: null }, settledAt: ago(30 * HOUR) }) }),
  ]));
  assert.deepEqual(out.resolved.map((item) => [item.id, item.resolvedAt]), [
    ["awaiting_decision:run_1h", ago(HOUR)],
    ["awaiting_decision:run_5h", ago(5 * HOUR)],
    ["awaiting_decision:run_24h", ago(OWNER_ATTENTION_WINDOW_MS)],
  ]);
  assert.deepEqual(out.decide, []);
});

test("counts: 全局与按项目，和 decide / anomalies 列表逐项一致", () => {
  const out = derive(mixedSnapshot());
  assert.deepEqual(out.counts, {
    running: 1, // run_live
    starting: 1, // run_live
    liveness: { terminal: 4, progress: 0, process_only: 0, silent: 1, unknown: 0 },
    verifying: 0,
    deliveryUnobservable: 1, // run_unseen：仓库不可观测，不当作 0
    decide: { open: 3, unknown: 0 }, // run_wait、run_decided 的会审、kimi 车道的额度
    anomalies: { open: 3, unknown: 0 }, // run_fail、run_live、kimi 车道额度用尽的镜像
    projects: [
      {
        slug: "alpha", running: 1, starting: 1,
        liveness: { terminal: 3, progress: 0, process_only: 0, silent: 1, unknown: 0 },
        verifying: 0, deliveryUnobservable: 1, decide: { open: 2, unknown: 0 }, anomalies: { open: 1, unknown: 0 },
      },
      {
        slug: "beta", running: 0, starting: 0,
        liveness: { terminal: 1, progress: 0, process_only: 0, silent: 0, unknown: 0 },
        verifying: 0, deliveryUnobservable: 0, decide: { open: 1, unknown: 0 }, anomalies: { open: 2, unknown: 0 },
      },
    ],
  });
  // 计数不是另算的：与列表逐项对得上（第 238 批：已经有人在处理的主控事项不计入 decide）。
  for (const [counts, slug] of [[out.counts, null], [out.counts.projects[0], "alpha"], [out.counts.projects[1], "beta"]]) {
    const inProject = (item) => slug === null || item.projectSlugs.includes(slug);
    for (const [list, key] of [[out.decide, "decide"], [out.anomalies, "anomalies"]]) {
      const counted = key === "decide" ? list.filter((item) => item.handling === null || item.handling === undefined) : list;
      assert.deepEqual(counts[key], {
        open: counted.filter((item) => item.state === "open" && inProject(item)).length,
        unknown: counted.filter((item) => item.state === "unknown" && inProject(item)).length,
      });
    }
  }
});

test("counts: 活性各值都数；定不了项目的运行只进全局；正在验证计入 verifying", () => {
  const out = derive(snapshot([
    live({ runId: "run_p", liveness: "progress", quietSince: ago(HOUR) }),
    live({ runId: "run_o", liveness: "process_only", quietSince: ago(5 * MINUTE) }),
    live({ runId: "run_s", liveness: "silent", quietSince: ago(5 * MINUTE) }),
    live({ runId: "run_v", deliveryRequested: true, delivery: delivered({
      settlement: { status: "unsettled", reason: "verification_pending" },
      verification: { status: "pending", reverify: NONE }, settledAt: null,
    }) }),
    run({ runId: "run_t" }),
    unreadable({ runId: "run_u", project: null }),
  ]));
  assert.deepEqual(out.counts.liveness, { terminal: 1, progress: 2, process_only: 1, silent: 1, unknown: 1 });
  assert.equal(out.counts.running, 4);
  assert.equal(out.counts.starting, 0);
  assert.equal(out.counts.verifying, 1);
  assert.equal(out.counts.projects.length, 1, "定不了项目的运行不凭空造出一个项目行");
  assert.deepEqual(out.counts.projects[0].liveness, { terminal: 1, progress: 2, process_only: 1, silent: 1, unknown: 0 });
  // 分支不可观测的"正在验证"不计入 verifying，计入 deliveryUnobservable。
  const blind = derive(snapshot([live({ runId: "run_v", delivery: delivered({
    settlement: { status: "unsettled", reason: "verification_pending" },
    verification: { status: "pending", reverify: NONE }, settledAt: null, branchPresent: null,
  }) })]));
  assert.equal(blind.counts.verifying, 0);
  assert.equal(blind.counts.deliveryUnobservable, 1);
});

// =====================================================================
// Workers 默认范围、卡片标题、车道汇总
// =====================================================================
test("selectOwnerWorkers: 默认范围 = 非终态 ∪ 挂着 open / unknown 交付或会审事项 ∪ 24 小时内终态；按 startedAt 倒序", () => {
  const snap = snapshot([
    run({ runId: "run_old", terminalAt: ago(30 * HOUR) }), // 太旧的终态
    live({ runId: "run_live", startedAt: ago(HOUR) }),
    run({ runId: "run_recent", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    run({ runId: "run_wait", startedAt: ago(50 * HOUR), terminalAt: ago(49 * HOUR), delivery: delivered({ settledAt: ago(49 * HOUR) }) }),
    failedRun({ runId: "run_fail", startedAt: ago(2 * HOUR + 30 * MINUTE), terminalAt: ago(2 * HOUR) }),
    unreadable({ runId: "run_unreadable" }),
  ]);
  const out = derive(snap);
  const rows = selectOwnerWorkers(snap, out, { now: NOW });
  assert.deepEqual(rows.map((row) => [row.run.runId, row.attentionIds, row.laneKey]), [
    ["run_live", [], "glm-pro"],
    ["run_fail", ["failed:run_fail"], "glm-pro"],
    ["run_recent", [], "glm-pro"],
    ["run_wait", ["awaiting_decision:run_wait"], "glm-pro"],
  ]);
  // 额度事项本身不把运行带进默认范围；但这条运行同时也是"超过 24 小时、未了结的失败"
  // ——第 242a 批起它以过期未处理留在历史页，默认范围因此有它（不是额度事项带进来的）。
  const capacityOnly = snapshot([
    exhausted(LANE, 20 * HOUR, { runId: "run_q", terminalAt: ago(30 * HOUR), startedAt: ago(31 * HOUR) }),
    live({ runId: "run_z" }),
  ]);
  const only = derive(capacityOnly);
  assert.deepEqual(ids(only.decide), ["capacity:glm-pro"], "前提：额度事项本身成立");
  assert.deepEqual(selectOwnerWorkers(capacityOnly, only, { now: NOW }).map((row) => [row.run.runId, row.attentionIds]), [
    ["run_z", []],
    ["run_q", ["capacity:glm-pro", "capacity_alert:glm-pro", "failed:run_q"]],
  ]);
  // 24 小时窗口两侧：恰好 24 小时还算在内，多一毫秒就不算。
  const justIn = snapshot([run({ runId: "run_edge", terminalAt: ago(OWNER_ATTENTION_WINDOW_MS) })]);
  assert.deepEqual(selectOwnerWorkers(justIn, derive(justIn), { now: NOW }).map((row) => row.run.runId), ["run_edge"]);
  const justOut = snapshot([run({ runId: "run_edge", terminalAt: ago(OWNER_ATTENTION_WINDOW_MS + 1) })]);
  assert.deepEqual(selectOwnerWorkers(justOut, derive(justOut), { now: NOW }), []);
});

test("selectOwnerWorkers: 按项目筛选；同一运行挂着多个事项时全部列出；已了结的事项不算挂着", () => {
  const snap = snapshot([
    exhausted(LANE, HOUR, { runId: "run_fail", startedAt: ago(2 * HOUR), project: { slug: "beta", name: "Beta" }, capacity: { code: "rate_limited", observedAt: ago(HOUR) }, failure: { category: "provider_capacity", code: "rate_limited" } }),
    live({ runId: "run_live", startedAt: ago(HOUR), project: { slug: "beta", name: "Beta" } }),
    live({ runId: "run_other", project: { slug: "gamma", name: "Gamma" }, laneId: null, agentId: "auditor-seat" }),
  ], [], [ALPHA, BETA, { slug: "gamma", name: "Gamma", repo: "unknown", branchesObservedAt: null, consultRecords: "unknown" }]);
  const out = derive(snap);
  const project = (slug) => selectOwnerWorkers(snap, out, { now: NOW, project: slug }).map((row) => [row.run.runId, row.attentionIds, row.laneKey]);
  // 限流事项在 anomalies 里；同一运行的 failed 异常照留。两条在 beta 下都查得到。
  assert.deepEqual(project("beta"), [["run_live", [], "glm-pro"], ["run_fail", ["failed:run_fail", "rate_limited:glm-pro"], "glm-pro"]]);
  assert.deepEqual(project("gamma"), [["run_other", [], "auditor-seat"]]);
  assert.deepEqual(project("delta"), []);
  assert.equal(selectOwnerWorkers(snap, out, { now: NOW }).length, 3, "不筛项目就是全部");
});

test("selectOwnerWorkers: 续修运行的标题取谱系根，本轮标题作副标题；根不在快照里只用本轮标题", () => {
  const snap = snapshot([
    run({ runId: "run_root", title: "根任务", terminalAt: ago(30 * HOUR), startedAt: ago(40 * HOUR) }),
    run({ runId: "run_child", title: "第 2 轮", lineageRootRunId: "run_root", terminalAt: ago(30 * HOUR), startedAt: ago(31 * HOUR), delivery: delivered({ settledAt: ago(29 * HOUR) }) }),
    run({ runId: "run_orphan", title: "孤儿续修", lineageRootRunId: "run_gone", terminalAt: ago(30 * HOUR), startedAt: ago(32 * HOUR), delivery: delivered({ settledAt: ago(29 * HOUR) }) }),
    live({ runId: "run_live", title: null, startedAt: ago(60 * HOUR) }),
    run({ runId: "run_plain", title: "普通运行", terminalAt: ago(30 * HOUR), startedAt: ago(33 * HOUR), delivery: delivered({ settledAt: ago(29 * HOUR) }) }),
  ]);
  const rows = selectOwnerWorkers(snap, derive(snap), { now: NOW });
  assert.deepEqual(rows.map((row) => [row.run.runId, row.title, row.subtitle]), [
    ["run_child", "根任务", "第 2 轮"],
    ["run_orphan", "孤儿续修", null],
    ["run_plain", "普通运行", null],
    ["run_live", null, null],
  ]);
  // 根运行自己的 lineageRootRunId 就是自己：不给自己当副标题。
  const rootRows = selectOwnerWorkers(snapshot([run({ runId: "run_root", title: "根任务" })]), derive(snapshot([])), { now: NOW });
  assert.deepEqual(rootRows.map((row) => [row.title, row.subtitle]), [["根任务", null]]);
});

// =====================================================================
// 第 334 批：follows 链的轮次与首轮席位（consultBySeatRun）、续接席借首轮标题（ownerRunTitles）
// =====================================================================
const seatEntry = (runId, over = {}) => ({ agentId: "seat", runId, runState: "completed", q1: null, replied: false, ...over });

test("consultBySeatRun: 会审席带本场会审的轮次（1..3）与首轮席位的运行 id；首轮缺席 / 成环 complete:false 且不借首轮；跨项目的 follows 不连；Worker 续修不是会审席", () => {
  const seatRun = (runId, over = {}) => run({ runId, delivery: null, deliveryRequested: false, ...over });
  const consults = [
    consult({ consultId: "consult_r1", seats: [seatEntry("run_r1a"), seatEntry("run_r1b")] }),
    consult({ consultId: "consult_r2", follows: "consult_r1", seats: [seatEntry("run_r2a")] }),
    consult({ consultId: "consult_r3", follows: "consult_r2", seats: [seatEntry("run_r3a")] }),
    // 首轮不在快照里：轮次如实是 2，但链断（complete:false），没有可指的首轮席位。
    consult({ consultId: "consult_cut", follows: "consult_missing", seats: [seatEntry("run_cut")] }),
    // 环：两场互指——声明的父边照数（continuationRound 同一口径），complete:false，没有首轮。
    consult({ consultId: "consult_c1", follows: "consult_c2", seats: [seatEntry("run_c1")] }),
    consult({ consultId: "consult_c2", follows: "consult_c1", seats: [seatEntry("run_c2")] }),
    // 自指：一条父边（轮次 2），complete:false。
    consult({ consultId: "consult_self", follows: "consult_self", seats: [seatEntry("run_self")] }),
  ];
  const snap = snapshot(
    ["run_r1a", "run_r1b", "run_r2a", "run_r3a", "run_cut", "run_c1", "run_c2", "run_self"].map((runId) => seatRun(runId)),
    consults,
  );
  const seats = consultBySeatRun(snap);
  assert.deepEqual(seats.get("run_r3a").round, { number: 3, complete: true });
  assert.deepEqual(seats.get("run_r2a").round, { number: 2, complete: true });
  assert.deepEqual(seats.get("run_r1a").round, { number: 1, complete: true });
  // 首轮席位（整链共指同一场）：链上每席都拿到同一份首轮清单。
  assert.deepEqual(seats.get("run_r1a").rootSeatRunIds, ["run_r1a", "run_r1b"]);
  assert.deepEqual(seats.get("run_r3a").rootSeatRunIds, ["run_r1a", "run_r1b"]);
  assert.deepEqual(seats.get("run_cut").round, { number: 2, complete: false });
  assert.deepEqual(seats.get("run_cut").rootSeatRunIds, []);
  assert.deepEqual(seats.get("run_c1").round, { number: 3, complete: false });
  assert.deepEqual(seats.get("run_c2").round, { number: 3, complete: false });
  assert.deepEqual(seats.get("run_self").round, { number: 2, complete: false });
  // 同项目优先：父记录在场、两边项目都可读且不同 → 不算父边（同"缺席"）；项目读不出时照旧连。
  const cross = consultBySeatRun(snapshot([seatRun("run_x2")], [
    consult({ consultId: "consult_x1", projectSlug: "alpha", seats: [seatEntry("run_x1")] }),
    consult({ consultId: "consult_x2", projectSlug: "beta", follows: "consult_x1", seats: [seatEntry("run_x2")] }),
  ], [ALPHA, BETA]));
  assert.deepEqual(cross.get("run_x2").round, { number: 2, complete: false });
  const unknownProject = consultBySeatRun(snapshot([seatRun("run_y2")], [
    consult({ consultId: "consult_y1", projectSlug: "alpha", seats: [seatEntry("run_y1")] }),
    consult({ consultId: "consult_y2", projectSlug: null, follows: "consult_y1", seats: [seatEntry("run_y2")] }),
  ]));
  assert.deepEqual(unknownProject.get("run_y2").round, { number: 2, complete: true }, "项目读不出：不猜，照旧连");
  // Worker 续修（parentRunId）不是会审席：consultBySeatRun 里没有它，轮次口径照旧走 continuationRound。
  const mixed = snapshot(
    [seatRun("run_r1a"), live({ runId: "run_cont", parentRunId: "run_r1a", lineageRootRunId: "run_r1a" })],
    [consult({ consultId: "consult_r1", seats: [seatEntry("run_r1a")] })],
  );
  assert.equal(consultBySeatRun(mixed).has("run_cont"), false);
});

test("ownerRunTitles: 续接会审席借首轮的标题（同车道优先），本轮标题作副标题；首轮不在快照里 / 没有可借的用自己的；谱系根照旧优先；Workers 行与直接调用同一答案", () => {
  const seatRun = (runId, over = {}) => run({ runId, delivery: null, deliveryRequested: false, ...over });
  const runs = [
    // 首轮两席都在车道 sol 上、都有标题：同车道的续接席借它们；别车道的借"第一个有标题的"。
    seatRun("run_r1a", { title: "车道 sol 的标题" }),
    seatRun("run_r1b", { title: "第二个 sol 的标题" }),
    // 首轮另一场会审只有 astra 一席（有标题）。
    seatRun("run_r1c", { laneId: "astra", agentId: "astra", title: "车道 astra 的标题" }),
    seatRun("run_r1d", { laneId: "astra", agentId: "astra", title: null }),
    // 续接轮各席。
    seatRun("run_r2_sol", { title: "本轮自己的标题" }),
    seatRun("run_r2_sol_plain", { title: null }),
    seatRun("run_r2_kimi", { laneId: "kimi", agentId: "kimi", title: null }),
    seatRun("run_r2_cut", { title: null }),
    // 首轮标题全空的一场：没有可借的，续接席用自己的。
    seatRun("run_r1e", { laneId: "opus", agentId: "opus", title: null }),
    seatRun("run_r2_opus", { laneId: "opus", agentId: "opus", title: null }),
  ];
  const consults = [
    consult({ consultId: "consult_r1", seats: [seatEntry("run_r1a"), seatEntry("run_r1b")] }),
    consult({ consultId: "consult_r2", follows: "consult_r1", seats: [seatEntry("run_r2_sol"), seatEntry("run_r2_sol_plain"), seatEntry("run_r2_kimi")] }),
    consult({ consultId: "consult_r3", seats: [seatEntry("run_r1c"), seatEntry("run_r1d")] }),
    consult({ consultId: "consult_r4", follows: "consult_r3", seats: [seatEntry("run_r2_astra")] }),
    consult({ consultId: "consult_r5", seats: [seatEntry("run_r1e")] }),
    consult({ consultId: "consult_r6", follows: "consult_r5", seats: [seatEntry("run_r2_opus")] }),
    // 首轮不在快照里的断链：没有可借的。
    seatRun("run_r2_cut"),
    consult({ consultId: "consult_cut", follows: "consult_missing", seats: [seatEntry("run_r2_cut")] }),
  ];
  runs.push(seatRun("run_r2_astra", { laneId: "astra", agentId: "astra", title: null }));
  const snap = snapshot(runs, consults);
  const runsById = new Map(runs.map((r) => [r.runId, r]));
  const seats = consultBySeatRun(snap);
  const titlesOf = (runId) => ownerRunTitles(runsById.get(runId), runsById, seats);
  // 同车道优先：首轮第一席（sol，有标题）不让给 astra 席——astra 席借的是自己车道的那一席。
  assert.deepEqual(titlesOf("run_r2_astra"), { title: "车道 astra 的标题", subtitle: null });
  // 没有同车道席位：借第一个有标题的（车道 sol 的第一席）。
  assert.deepEqual(titlesOf("run_r2_kimi"), { title: "车道 sol 的标题", subtitle: null });
  // 首轮席位没标题：跳过它借下一个；本轮自己的标题作副标题。
  assert.deepEqual(titlesOf("run_r2_sol"), { title: "车道 sol 的标题", subtitle: "本轮自己的标题" });
  assert.deepEqual(titlesOf("run_r2_sol_plain"), { title: "车道 sol 的标题", subtitle: null });
  // 首轮标题全空 / 首轮不在快照里：用自己的（没有副标题）。
  assert.deepEqual(titlesOf("run_r2_opus"), { title: null, subtitle: null });
  assert.deepEqual(titlesOf("run_r2_cut"), { title: null, subtitle: null });
  // 首轮席（round 1）不借。
  assert.deepEqual(titlesOf("run_r1a"), { title: "车道 sol 的标题", subtitle: null });
  // 谱系根照旧优先：续修的 Worker 运行借根的标题（不是会审席时 consultBySeatRun 查不到，照旧走根规则）。
  const workerCont = seatRun("run_cont", { title: "第 2 轮", parentRunId: "run_r1a", lineageRootRunId: "run_r1a", startedAt: ago(4 * HOUR + MINUTE) });
  assert.deepEqual(ownerRunTitles(workerCont, new Map([...runsById, [workerCont.runId, workerCont]]), seats), { title: "车道 sol 的标题", subtitle: "第 2 轮" });
  // Workers 行与直接调用同一答案（同一份 seatByRun 派生）。
  const rows = selectOwnerWorkers(snap, derive(snap), { now: NOW });
  for (const row of rows) {
    assert.deepEqual([row.title, row.subtitle], [titlesOf(row.run.runId).title, titlesOf(row.run.runId).subtitle], row.run.runId);
  }
});

test("ownerLanes: 有运行在跑或有额度事项的车道各一行；车道键回退 agentId", () => {
  const snap = snapshot([
    live({ runId: "run_1" }),
    live({ runId: "run_2" }),
    live({ runId: "run_seat", laneId: null, agentId: "auditor-seat" }),
    exhausted({ laneId: "kimi", agentId: "kimi" }, HOUR, { runId: "run_q" }),
    run({ runId: "run_idle", laneId: "idle", agentId: "idle", terminalAt: ago(HOUR) }), // 没在跑、没额度事项
    unreadable({ runId: "run_u" }),
  ]);
  assert.deepEqual(ownerLanes(snap, derive(snap)), [
    { laneKey: "auditor-seat", running: 1, capacity: null },
    { laneKey: "glm-pro", running: 2, capacity: null },
    { laneKey: "kimi", running: 0, capacity: { kind: "quota_exhausted", state: "open", observedAt: ago(HOUR) } },
  ]);
  // 额度事项只摘要未了结的：同车道之后有运行完成、事项进了"已了结"，车道就不再列出
  // （它既没在跑，也没有未了结的额度事项）。
  const recovered = snapshot([
    exhausted({ laneId: "kimi", agentId: "kimi" }, HOUR, { runId: "run_q" }),
    run({ runId: "run_ok", laneId: "kimi", agentId: "kimi", terminalAt: ago(30 * MINUTE), deliveryRequested: false }),
  ]);
  assert.deepEqual(derive(recovered).resolved.map((item) => item.id), ["capacity:kimi"], "前提：额度事项确已了结");
  assert.deepEqual(ownerLanes(recovered, derive(recovered)), []);
  // 证据超过 6 小时的额度事项是 unknown：照样占着车道的额度摘要。
  const staleQuota = snapshot([exhausted({ laneId: "kimi", agentId: "kimi" }, 7 * HOUR, { runId: "run_q" })]);
  assert.deepEqual(ownerLanes(staleQuota, derive(staleQuota)), [
    { laneKey: "kimi", running: 0, capacity: { kind: "quota_exhausted", state: "unknown", observedAt: ago(7 * HOUR) } },
  ]);
  // 同一车道既有 quota_exhausted 又有 rate_limited：摘要取 since 更晚的那一件；同一时刻
  // quota_exhausted 在前。
  const kimis = { laneId: "kimi", agentId: "kimi" };
  const limitedAt = (runId, observedAgoMs) => exhausted(kimis, observedAgoMs, {
    runId, failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(observedAgoMs) },
  });
  const tie = snapshot([exhausted(kimis, HOUR, { runId: "run_q" }), limitedAt("run_r", HOUR)]);
  assert.deepEqual(ownerLanes(tie, derive(tie)), [
    { laneKey: "kimi", running: 0, capacity: { kind: "quota_exhausted", state: "open", observedAt: ago(HOUR) } },
  ]);
  const laterLimited = snapshot([exhausted(kimis, 2 * HOUR, { runId: "run_q" }), limitedAt("run_r", 30 * MINUTE)]);
  assert.deepEqual(ownerLanes(laterLimited, derive(laterLimited)), [
    { laneKey: "kimi", running: 0, capacity: { kind: "rate_limited", state: "open", observedAt: ago(30 * MINUTE) } },
  ]);
  // 只有限流事项（在 anomalies 栏）的车道：照样有额度摘要。
  const limitedOnly = snapshot([limitedAt("run_r", HOUR)]);
  assert.deepEqual(ownerLanes(limitedOnly, derive(limitedOnly)), [
    { laneKey: "kimi", running: 0, capacity: { kind: "rate_limited", state: "open", observedAt: ago(HOUR) } },
  ]);
});

// =====================================================================
// 第 142 批修正一：证据事件号、交付提交、会审全部席位、额度进 Alerts、会审席到齐摘要
// =====================================================================
const seqsOf = (item) => item.evidence.map((entry) => entry.seq);

test("证据事件号: 每个当证据用的时间点带它所取事件的 seq（终态、静默起点、收口、裁决、取代者的裁决、后续成功、额度观测、席位终态）", () => {
  // failed：失败的终态事件。
  const failed = derive(snapshot([failedRun({ terminalAt: ago(HOUR), terminalSeq: 41 })]));
  assert.deepEqual(seqsOf(byId(failed.anomalies, "failed:run_a")), [41]);
  // silent：quietSince 所取事件。
  const silent = derive(snapshot([live({ runId: "run_s", liveness: "silent", quietSince: ago(40 * MINUTE), quietSinceSeq: 17 })]));
  assert.deepEqual(seqsOf(byId(silent.anomalies, "silent:run_s")), [17]);
  // 验证失败 / 等裁决：收口事件。
  const settled = derive(snapshot([
    run({ runId: "run_v", delivery: fresh({ verification: FAILED_VERIFICATION, settledSeq: 52 }) }),
    run({ runId: "run_w", delivery: delivered({ settledAt: ago(3 * HOUR), settledSeq: 53 }) }),
  ]));
  assert.deepEqual(seqsOf(byId(settled.decide, "verification_failed:run_v")), [52]);
  assert.deepEqual(seqsOf(byId(settled.decide, "awaiting_decision:run_w")), [53]);
  // 收口判定不清：终态事件。
  const ambiguous = derive(snapshot([run({
    runId: "run_amb", terminalSeq: 61,
    delivery: fresh({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null }),
  })]));
  assert.deepEqual(seqsOf(byId(ambiguous.decide, "delivery_ambiguous:run_amb")), [61]);
  // 已裁决：解除证据（末尾一条）是裁决事件；已被取代：取代者的裁决事件。
  const decided = derive(snapshot([run({
    runId: "run_d",
    delivery: delivered({ settledAt: ago(4 * HOUR), acceptance: { status: "accepted", decidedAt: ago(HOUR), decidedSeq: 63 }, settledSeq: 62 }),
  })]));
  assert.deepEqual(seqsOf(byId(decided.resolved, "awaiting_decision:run_d")), [62, 63]);
  const superseded = derive(snapshot([
    run({ runId: "run_old", delivery: delivered({ settledAt: ago(5 * HOUR), settledSeq: 70 }), supersededByRunId: "run_new" }),
    run({ runId: "run_new", lineageRootRunId: "run_old", delivery: fresh({ acceptance: { status: "accepted", decidedAt: ago(HOUR), decidedSeq: 71 } }) }),
  ]));
  assert.deepEqual(seqsOf(byId(superseded.resolved, "awaiting_decision:run_old")), [70, 71]);
  // 复验通过：收口事件（复验结果事件）。
  const reverified = derive(snapshot([run({
    runId: "run_rv",
    delivery: delivered({ verification: { status: "passed", reverify: { status: "complete", reason: "tooling_invalid" } }, settledAt: ago(HOUR), settledSeq: 80 }),
  })]));
  assert.deepEqual(seqsOf(byId(reverified.resolved, "verification_failed:run_rv")), [80]);
  // 失败后的后续成功：后续运行的终态事件；额度观测：判定所依据的那条 run.error。
  const later = derive(snapshot([
    failedRun({ runId: "run_f", terminalAt: ago(3 * HOUR), terminalSeq: 90, lineageRootRunId: "run_f" }),
    run({ runId: "run_f2", lineageRootRunId: "run_f", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), terminalSeq: 91, deliveryRequested: false }),
  ]));
  assert.deepEqual(seqsOf(byId(later.resolved, "failed:run_f")), [90, 91]);
  const quota = derive(snapshot([exhausted(LANE, HOUR, { runId: "run_q", capacity: { code: "quota_exhausted", observedAt: ago(HOUR), observedSeq: 33 } })]));
  assert.deepEqual(seqsOf(byId(quota.decide, "capacity:glm-pro")), [33]);
  assert.deepEqual(seqsOf(byId(quota.anomalies, "capacity_alert:glm-pro")), [33], "镜像件的证据相同");
  // 会审：给了结论的席位运行的终态事件。
  const split = derive(snapshot(
    [
      run({ runId: "run_rev", delivery: fresh() }),
      run({ runId: "run_s1", deliveryRequested: false, terminalAt: ago(2 * HOUR), terminalSeq: 12 }),
      run({ runId: "run_s2", deliveryRequested: false, terminalAt: ago(HOUR), terminalSeq: 14 }),
    ],
    [consult({ seats: [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")] })],
  ));
  assert.deepEqual(seqsOf(split.decide[0]), [12, 14]);
  // 读不到就是 null（旧转录没有 seq、或不是正整数）：绝不编造。
  for (const bad of [undefined, null, 0, -1, 1.5, "7", NaN]) {
    const out = derive(snapshot([failedRun({ terminalAt: ago(HOUR), terminalSeq: bad })]));
    assert.deepEqual(seqsOf(byId(out.anomalies, "failed:run_a")), [null], `terminalSeq ${String(bad)} -> null`);
  }
});

test("交付提交: 交付类事项带当前绑定的 commit（会审事项取被审运行的）；确定不了是 null；别的种类没有这个字段", () => {
  const commit = "a".repeat(40);
  const out = derive(snapshot(
    [
      run({ runId: "run_v", delivery: fresh({ verification: FAILED_VERIFICATION, commit }) }),
      run({ runId: "run_u", delivery: fresh({ verification: { status: "unavailable", reverify: NONE }, commit }) }),
      run({ runId: "run_w", delivery: delivered({ settledAt: ago(3 * HOUR), commit }) }),
      run({ runId: "run_amb", delivery: fresh({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null, commit }) }),
      // 创建与验证引用了不同提交：读模型故意不给 commit（ambiguous 为真）→ 事项在，提交未知。
      run({ runId: "run_unk", delivery: fresh({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null, commit: null, ambiguous: true }) }),
      run({ runId: "run_rev", delivery: fresh({ commit: "b".repeat(40) }) }),
      failedRun({ runId: "run_f" }),
      live({ runId: "run_quiet", liveness: "silent", quietSince: ago(40 * MINUTE) }),
    ],
    [consult({ seats: [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")] })],
  ));
  const commitOf = (items, id) => byId(items, id).commit;
  assert.equal(commitOf(out.decide, "verification_failed:run_v"), commit);
  assert.equal(commitOf(out.decide, "verification_unavailable:run_u"), commit);
  assert.equal(commitOf(out.decide, "awaiting_decision:run_w"), commit);
  assert.equal(commitOf(out.decide, "delivery_ambiguous:run_amb"), commit);
  assert.equal(commitOf(out.decide, "delivery_ambiguous:run_unk"), null, "唯一确定不了 → null（页面标未知）");
  assert.equal(commitOf(out.decide, "consult_split:alpha:consult_1"), "b".repeat(40), "会审事项取被审运行的提交");
  for (const item of [byId(out.anomalies, "failed:run_f"), byId(out.anomalies, "silent:run_quiet")]) {
    assert.equal("commit" in item, false, `${item.id}: 不是交付类事项，没有 commit 字段`);
  }
  // 已了结的也带（提交是事项挂着的那一版）。
  const decided = derive(snapshot([run({ delivery: delivered({ settledAt: ago(4 * HOUR), commit, acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) })]));
  assert.equal(decided.resolved[0].commit, commit);
});

test("会审牵涉的 worker: seatRunIds 是全部席位运行（含没给结论的），去重、保持席位顺序；evidence 仍只列给了结论的席位", () => {
  const out = derive(snapshot(
    [run({ runId: "run_rev", delivery: fresh() })],
    [consult({ seats: [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST"), seat("run_s3", null), seat("run_s1", "PASS"), { agentId: "x", q1: "PASS" }] })],
  ));
  assert.deepEqual(out.decide[0].runIds, ["run_rev"], "runIds 仍只是被审运行（事项挂着的运行不变）");
  assert.deepEqual(out.decide[0].seatRunIds, ["run_s1", "run_s2", "run_s3"]);
  assert.deepEqual(out.decide[0].evidence.map((entry) => entry.runId), ["run_s1", "run_s2", "run_s1"], "证据只列给了结论的席位");
  // 别的种类没有 seatRunIds。
  const other = derive(snapshot([run({ runId: "run_w", delivery: delivered({ settledAt: ago(3 * HOUR) }) })]));
  assert.equal("seatRunIds" in other.decide[0], false);
});

test("额度用尽也计入 Alerts: 只有额度用尽 → decide 一件、anomalies 一件镜像；顶部计数、项目计数、两栏列表同口径", () => {
  const out = derive(snapshot([exhausted(LANE, HOUR, { runId: "run_q" })]));
  assert.deepEqual(ids(out.decide), ["capacity:glm-pro"]);
  assert.deepEqual(ids(out.anomalies), ["failed:run_q", "capacity_alert:glm-pro"]);
  const mirror = byId(out.anomalies, "capacity_alert:glm-pro");
  assert.equal(mirror.kind, "quota_exhausted");
  assert.deepEqual({ ...mirror, id: "capacity:glm-pro" }, out.decide[0], "除 id 外与 decide 那件相同");
  assert.notEqual(mirror.runIds, out.decide[0].runIds, "不共享可变数组");
  assert.notEqual(mirror.evidence[0], out.decide[0].evidence[0]);
  // 计数：Needs you 1；Alerts = 失败的运行 + 额度镜像。全局与项目一致。
  assert.deepEqual(out.counts.decide, { open: 1, unknown: 0 });
  assert.deepEqual(out.counts.anomalies, { open: 2, unknown: 0 });
  assert.deepEqual(out.counts.projects[0].decide, { open: 1, unknown: 0 });
  assert.deepEqual(out.counts.projects[0].anomalies, { open: 2, unknown: 0 });
  // 车道行照旧点名（一行，不因镜像而重复）。
  assert.deepEqual(ownerLanes(snapshot([exhausted(LANE, HOUR, { runId: "run_q" })]), out).map((lane) => [lane.laneKey, lane.capacity?.kind]), [["glm-pro", "quota_exhausted"]]);
  // Workers 行挂着两件（各自的 id 都查得到）。
  const rows = selectOwnerWorkers(snapshot([exhausted(LANE, HOUR, { runId: "run_q" })]), out, { now: NOW });
  assert.deepEqual(rows[0].attentionIds, ["capacity:glm-pro", "failed:run_q", "capacity_alert:glm-pro"]);
});

test("额度用尽与限流同时出现: Needs you 只数额度用尽；Alerts 数额度镜像 + 限流；了结时 resolved 里额度只出现一次", () => {
  const limited = exhausted(LANE, HOUR, {
    runId: "run_rl", failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(HOUR) },
  });
  const both = derive(snapshot([limited, exhausted(LANE, 2 * HOUR, { runId: "run_q" })]));
  assert.deepEqual(ids(both.decide), ["capacity:glm-pro"]);
  assert.deepEqual(ids(both.anomalies).filter((id) => !id.startsWith("failed:")).sort(), ["capacity_alert:glm-pro", "rate_limited:glm-pro"]);
  assert.deepEqual(both.counts.decide, { open: 1, unknown: 0 });
  assert.deepEqual(both.counts.anomalies, { open: 4, unknown: 0 }, "两条失败 + 额度镜像 + 限流");
  // 之后同车道有运行完成：两栏的额度事项都了结，但 resolved 里额度只有一件（镜像不重复列）。
  const done = run({ runId: "run_ok", terminalAt: ago(30 * MINUTE), deliveryRequested: false });
  const resolved = derive(snapshot([exhausted(LANE, HOUR, { runId: "run_q" }), done]));
  assert.deepEqual(resolved.decide, []);
  assert.deepEqual(ids(resolved.anomalies), ["failed:run_q"], "了结的额度镜像不留在未了结的异常栏，失败的运行本身照旧");
  assert.deepEqual(resolved.resolved.filter((item) => item.kind === "quota_exhausted").map((item) => item.id), ["capacity:glm-pro"]);
  assert.deepEqual(resolved.counts.anomalies, { open: 1, unknown: 0 }, "只剩失败的运行本身");
  // 额度证据超过 6 小时：unknown 也两栏都有（都是未了结）。
  const stale = derive(snapshot([exhausted(LANE, OWNER_ATTENTION_CAPACITY_FRESH_MS + 1, { runId: "run_q" })]));
  assert.deepEqual([byId(stale.decide, "capacity:glm-pro").state, byId(stale.anomalies, "capacity_alert:glm-pro").state], ["unknown", "unknown"]);
  assert.deepEqual(stale.counts.anomalies, { open: 1, unknown: 1 });
  // 导出的闭集：quota_exhausted 在两栏的种类里，种类总集没有重复。
  assert.ok(OWNER_ATTENTION_DECIDE_KINDS.includes("quota_exhausted") && OWNER_ATTENTION_ANOMALY_KINDS.includes("quota_exhausted"));
  assert.equal(new Set(OWNER_ATTENTION_KINDS).size, OWNER_ATTENTION_KINDS.length);
});

test("会审几席已到: 已到终态且收到答复才算；完成但没答复不算、失败运行（replied 派生为 false）也不算；Workers 行上给 { groupId, seatsIn, seatsTotal, q1 }（q1 是本席已答复的闭集结论）", () => {
  const seats = [
    { agentId: "a", runId: "run_s1", runState: "completed", q1: "PASS", replied: true },
    { agentId: "b", runId: "run_s2", runState: "completed", q1: null, replied: false },
    // 第 242a 批：席位运行没有正常完成就不算已答——读模型给失败席位的 replied 恒为 false。
    { agentId: "c", runId: "run_s3", runState: "failed", q1: null, replied: false },
    { agentId: "d", runId: "run_s4", runState: "running", q1: null, replied: false },
    // 未到终态：即使输入里硬写 replied: true 也不数（终态门仍单独把关）。
    { agentId: "e", runId: "run_s5", runState: "running", q1: null, replied: true },
  ];
  assert.equal(consultSeatsArrived(seats), 1, "只有 s1（正常完成且答复）；s2 完成没答复、s3 失败、s4/s5 还在跑，都不算");
  assert.equal(consultSeatsArrived([]), 0);
  assert.equal(consultSeatsArrived(undefined), 0);
  assert.equal(consultSeatsArrived([{ runState: "completed" }]), 0, "replied 读不到不算已到");
  const snap = snapshot(
    [live({ runId: "run_s4" }), live({ runId: "run_other" }), run({ runId: "run_s1", deliveryRequested: false })],
    [consult({ seats })],
  );
  const rows = selectOwnerWorkers(snap, derive(snap), { now: NOW });
  const consultOfRow = (runId) => rows.find((row) => row.run.runId === runId).consult;
  assert.deepEqual(consultOfRow("run_s4"), { groupId: "alpha:consult_1", seatsIn: 1, seatsTotal: 5, finished: false, q1: null }, "还在跑、没有结论：q1 是 null；还有席没结束，整组未结束");
  assert.deepEqual(consultOfRow("run_s1"), { groupId: "alpha:consult_1", seatsIn: 1, seatsTotal: 5, finished: false, q1: "PASS" }, "同组各席共用组摘要，各带本席自己的结论");
  assert.equal(consultOfRow("run_other"), null, "不是会审席位");
  // q1：只有已答复的席位、且结论在闭集内才给；没答复就算 seat 上写着结论也不给，闭集外的值不透传。
  const verdicts = [
    { agentId: "a", runId: "run_v1", runState: "completed", q1: "FIX_FIRST", replied: true },
    { agentId: "b", runId: "run_v2", runState: "completed", q1: "PASS_WITH_NOTES", replied: true },
    { agentId: "c", runId: "run_v3", runState: "completed", q1: "PASS", replied: false },
    { agentId: "d", runId: "run_v4", runState: "completed", q1: "MAYBE", replied: true },
  ];
  const vsnap = snapshot(verdicts.map((seat) => run({ runId: seat.runId, deliveryRequested: false })), [consult({ seats: verdicts })]);
  const vrows = selectOwnerWorkers(vsnap, derive(vsnap), { now: NOW });
  const q1Of = (runId) => vrows.find((row) => row.run.runId === runId).consult.q1;
  assert.deepEqual(["run_v1", "run_v2", "run_v3", "run_v4"].map(q1Of), ["FIX_FIRST", "PASS_WITH_NOTES", null, null]);
  // 没有会审组记录（或记录里没有席位 / 没有 consultId）：没有这一项。
  const bare = snapshot([live({ runId: "run_s4" })], []);
  assert.equal(selectOwnerWorkers(bare, derive(bare), { now: NOW })[0].consult, null);
  const empty = snapshot([live({ runId: "run_s4" })], [consult({ seats: [] }), consult({ consultId: null, seats })]);
  assert.equal(selectOwnerWorkers(empty, derive(empty), { now: NOW })[0].consult, null);
  // 一个席位同时出现在两个组里：取 createdAt 更早（快照里排在前面）的那个组。
  const twice = snapshot([live({ runId: "run_s4" })], [
    consult({ consultId: "consult_1", seats: [seats[3]] }),
    consult({ consultId: "consult_2", seats }),
  ]);
  assert.equal(selectOwnerWorkers(twice, derive(twice), { now: NOW })[0].consult.groupId, "alpha:consult_1");
});

// =====================================================================
// 第 236a 批：taskKey（一件事一行的分组键）与 reviewOf
// =====================================================================
/** 行 → { runId: [taskKey, reviewOf] }。 */
const taskFacts = (rows) => Object.fromEntries(rows.map((row) => [row.run.runId, [row.taskKey, row.reviewOf]]));

test("selectOwnerWorkers: taskKey / reviewOf——普通运行取谱系根；续修轮与根同键；根读不到就是自己", () => {
  const snap = snapshot([
    run({ runId: "run_plain" }),
    run({ runId: "run_root" }),
    run({ runId: "run_round2", lineageRootRunId: "run_root" }),
    run({ runId: "run_round3", lineageRootRunId: "run_root" }),
    live({ runId: "run_null_root", lineageRootRunId: null }),
    live({ runId: "run_empty_root", lineageRootRunId: "" }),
    live({ runId: "run_conflict", lineageRootRunId: null, lineageRootConflict: true }),
    run({ runId: "run_orphan", lineageRootRunId: "run_gone" }), // 根不在快照里：键仍是根的 id（同谱系的各轮照样同键）
  ]);
  const facts = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW }));
  assert.deepEqual(facts, {
    run_plain: ["run_plain", null],
    run_root: ["run_root", null],
    run_round2: ["run_root", null],
    run_round3: ["run_root", null],
    run_null_root: ["run_null_root", null],
    run_empty_root: ["run_empty_root", null],
    run_conflict: ["run_conflict", null],
    run_orphan: ["run_gone", null],
  });
  for (const row of selectOwnerWorkers(snap, derive(snap), { now: NOW })) {
    assert.equal(typeof row.taskKey, "string");
    assert.ok(row.taskKey.length > 0, `${row.run.runId}: taskKey 非空`);
  }
});

test("selectOwnerWorkers: taskKey / reviewOf——交付审查席位与被审运行同键（被审运行在谱系里就取它的谱系根；不在快照里用 reviewedRunId 本身）", () => {
  const snap = snapshot(
    [
      run({ runId: "run_root" }),
      run({ runId: "run_rev", lineageRootRunId: "run_root" }), // 被审的是第 2 轮
      live({ runId: "run_s1", startedAt: ago(HOUR) }),
      live({ runId: "run_s2", startedAt: ago(2 * HOUR) }),
      live({ runId: "run_g1" }),
    ],
    [
      consult({ consultId: "consult_rev", reviewedRunId: "run_rev", seats: [seat("run_s1", "PASS"), seat("run_s2", null)] }),
      consult({ consultId: "consult_gone", reviewedRunId: "run_gone", seats: [seat("run_g1", null)] }),
    ],
  );
  const facts = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW }));
  assert.deepEqual(facts.run_s1, ["run_root", "run_rev"], "与被审运行（第 2 轮）同一件事：谱系根的键");
  assert.deepEqual(facts.run_s2, ["run_root", "run_rev"], "同一场会审的各席相同");
  assert.deepEqual(facts.run_rev, ["run_root", null], "被审运行自己不是审查席位");
  assert.equal(facts.run_s1[0], facts.run_rev[0], "席位与被审运行同键");
  assert.deepEqual(facts.run_g1, ["run_gone", "run_gone"], "被审运行不在快照里：用 reviewedRunId 本身");
});

test("selectOwnerWorkers: taskKey / reviewOf——方案会审（没有 reviewedRunId）各席同键 consult:<groupId>，与别的会审不同键", () => {
  const snap = snapshot(
    [live({ runId: "run_p1" }), live({ runId: "run_p2" }), live({ runId: "run_q1" }), live({ runId: "run_b1", project: { slug: "beta", name: "Beta" } })],
    [
      consult({ consultId: "consult_plan", reviewedRunId: null, seats: [seat("run_p1", "PASS"), seat("run_p2", null)] }),
      consult({ consultId: "consult_other", reviewedRunId: null, seats: [seat("run_q1", null)] }),
      consult({ consultId: "consult_plan", projectSlug: "beta", reviewedRunId: null, seats: [seat("run_b1", null)] }),
    ],
    [ALPHA, BETA],
  );
  const rows = selectOwnerWorkers(snap, derive(snap), { now: NOW });
  const facts = taskFacts(rows);
  assert.deepEqual(facts.run_p1, ["consult:alpha:consult_plan", null]);
  assert.deepEqual(facts.run_p2, ["consult:alpha:consult_plan", null]);
  assert.deepEqual(facts.run_q1, ["consult:alpha:consult_other", null]);
  assert.deepEqual(facts.run_b1, ["consult:beta:consult_plan", null], "同名会审在别的项目里是另一场");
  for (const row of rows) assert.equal(row.taskKey, `consult:${row.consult.groupId}`, `${row.run.runId}: 与行上 consult.groupId 同源`);
});

test("selectOwnerWorkers: taskKey / reviewOf——会审成员身份压过谱系；一个席位在两个组里取最早的组；给了 project 筛选时键不变", () => {
  const snap = snapshot(
    [
      run({ runId: "run_beta_rev", project: { slug: "beta", name: "Beta" } }),
      live({ runId: "run_seat", lineageRootRunId: "run_seat_root" }), // 自己有谱系，但在会审里：按会审算
      live({ runId: "run_twice" }),
      live({ runId: "run_plain" }),
    ],
    [
      // 席位在 alpha、被审运行在 beta：筛 alpha 时被审运行不在行里，席位的键仍按它算。
      consult({ consultId: "consult_x", reviewedRunId: "run_beta_rev", seats: [seat("run_seat", null), seat("run_twice", null)] }),
      consult({ consultId: "consult_y", reviewedRunId: null, seats: [seat("run_twice", null)] }),
    ],
    [ALPHA, BETA],
  );
  const all = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW }));
  assert.deepEqual(all.run_seat, ["run_beta_rev", "run_beta_rev"]);
  assert.deepEqual(all.run_twice, ["run_beta_rev", "run_beta_rev"], "两个组里取 createdAt 更早（排在前面）的那个");
  assert.deepEqual(all.run_beta_rev, ["run_beta_rev", null]);
  const alpha = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW, project: "alpha" }));
  assert.equal("run_beta_rev" in alpha, false, "前提：被审运行被项目筛选筛掉了");
  assert.deepEqual(alpha, { run_seat: all.run_seat, run_twice: all.run_twice, run_plain: all.run_plain }, "筛选不改键");
  const beta = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW, project: "beta" }));
  assert.deepEqual(beta, { run_beta_rev: all.run_beta_rev });
});

test("selectOwnerWorkers: taskKey（交付审查续修）——一个运行的键 = 它的谱系根按三条规则算出的键：审查席位的续修与席位同键；方案会审席位的续修与席位同键", () => {
  const snap = snapshot(
    [
      run({ runId: "run_base" }),
      live({ runId: "run_seat" }), // 交付审查席位，审 run_base
      live({ runId: "run_retry", lineageRootRunId: "run_seat", parentRunId: "run_seat" }), // run_seat 的续修轮
      live({ runId: "run_retry2", lineageRootRunId: "run_seat", parentRunId: "run_retry" }),
      live({ runId: "p1" }), // 方案会审席位
      live({ runId: "p2" }),
      live({ runId: "p1_round2", lineageRootRunId: "p1", parentRunId: "p1" }), // p1 的续修轮
      live({ runId: "p1_orphan", lineageRootRunId: "p_gone", parentRunId: "p_gone" }), // 根不在快照里：按自己（普通运行）算
    ],
    [
      consult({ consultId: "consult_rev", reviewedRunId: "run_base", seats: [seat("run_seat", null)] }),
      consult({ consultId: "consult_plan", reviewedRunId: null, seats: [seat("p1", null), seat("p2", null)] }),
    ],
  );
  const facts = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW }));
  assert.deepEqual(facts, {
    run_base: ["run_base", null],
    run_seat: ["run_base", "run_base"],
    run_retry: ["run_base", null], // 续修轮不是会审记录里的席位：reviewOf 仍是 null
    run_retry2: ["run_base", null],
    p1: ["consult:alpha:consult_plan", null],
    p2: ["consult:alpha:consult_plan", null],
    p1_round2: ["consult:alpha:consult_plan", null],
    p1_orphan: ["p_gone", null],
  });
});

test("selectOwnerWorkers: taskKey（被审运行本身是席位）——取被审运行的 taskKey（递归），不是它的谱系键", () => {
  const snap = snapshot(
    [
      run({ runId: "run_base" }),
      live({ runId: "plan_a" }), // 方案会审席位
      live({ runId: "plan_b" }),
      live({ runId: "rev_of_plan" }), // 交付审查席位，审的是方案会审席位 plan_a
      live({ runId: "rev_of_rev" }), // 交付审查席位，审的是审查席位 rev_of_plan
      live({ runId: "seat_base" }), // 交付审查席位，审 run_base
      live({ runId: "seat_base_retry", lineageRootRunId: "seat_base", parentRunId: "seat_base" }),
      live({ runId: "rev_of_retry" }), // 审的是 seat_base 的续修轮
    ],
    [
      consult({ consultId: "consult_plan", reviewedRunId: null, seats: [seat("plan_a", null), seat("plan_b", null)] }),
      consult({ consultId: "consult_r1", reviewedRunId: "plan_a", seats: [seat("rev_of_plan", null)] }),
      consult({ consultId: "consult_r2", reviewedRunId: "rev_of_plan", seats: [seat("rev_of_rev", null)] }),
      consult({ consultId: "consult_r3", reviewedRunId: "run_base", seats: [seat("seat_base", null)] }),
      consult({ consultId: "consult_r4", reviewedRunId: "seat_base_retry", seats: [seat("rev_of_retry", null)] }),
    ],
  );
  const facts = taskFacts(selectOwnerWorkers(snap, derive(snap), { now: NOW }));
  assert.deepEqual(facts.rev_of_plan, ["consult:alpha:consult_plan", "plan_a"], "被审的是方案会审席位：取它的 consult 键，不是 plan_a 的谱系键");
  assert.deepEqual(facts.rev_of_rev, ["consult:alpha:consult_plan", "rev_of_plan"], "两层：reviewOf 仍只指直接被审的那次运行");
  assert.deepEqual(facts.rev_of_retry, ["run_base", "seat_base_retry"], "被审的是审查席位的续修轮：取它（= 席位 = 被审运行）的键");
  assert.deepEqual(facts.seat_base_retry, ["run_base", null]);
  assert.deepEqual(facts.plan_a, ["consult:alpha:consult_plan", null]);
});

test("selectOwnerWorkers: taskKey（成环与过深）——递归有深度上限（4 层）并防环，超限或成环时退回被审运行的 runId，不挂死", () => {
  // 互相审查：A 审 B、B 审 A；自己审自己：C。
  const loop = snapshot(
    [live({ runId: "loop_a" }), live({ runId: "loop_b" }), live({ runId: "loop_c" })],
    [
      consult({ consultId: "consult_a", reviewedRunId: "loop_b", seats: [seat("loop_a", null)] }),
      consult({ consultId: "consult_b", reviewedRunId: "loop_a", seats: [seat("loop_b", null)] }),
      consult({ consultId: "consult_c", reviewedRunId: "loop_c", seats: [seat("loop_c", null)] }),
    ],
  );
  const loopFacts = taskFacts(selectOwnerWorkers(loop, derive(loop), { now: NOW }));
  assert.deepEqual(loopFacts, {
    loop_a: ["loop_a", "loop_b"], // 走到 B 时发现它审的 A 已在链上：退回 A 的 runId
    loop_b: ["loop_b", "loop_a"],
    loop_c: ["loop_c", "loop_c"],
  });
  // 一条很长的审查链：r0 审 r1、r1 审 r2 …… r5 审 r6，r6 是普通运行。
  const chainRuns = Array.from({ length: 7 }, (_, i) => live({ runId: `r${i}` }));
  const chainConsults = Array.from({ length: 6 }, (_, i) => consult({ consultId: `consult_${i}`, reviewedRunId: `r${i + 1}`, seats: [seat(`r${i}`, null)] }));
  const chain = snapshot(chainRuns, chainConsults);
  const chainFacts = taskFacts(selectOwnerWorkers(chain, derive(chain), { now: NOW }));
  assert.deepEqual(chainFacts.r0, ["r5", "r1"], "第 5 次往下追之前停：退回那一层被审运行的 runId");
  for (const runId of ["r1", "r2", "r3", "r4", "r5", "r6"]) assert.equal(chainFacts[runId][0], "r6", `${runId}：4 层以内追到链尾`);
});

// =====================================================================
// 第 238 批：主控在处理（A）/ 已落地（B）/ 谱系关闭（C）/ 颜色与计数（D）
// =====================================================================

/** 一个交付事项（>60 分钟未裁决）的交付事实；branches 是读模型给的"提交落在哪些本地分支上"。 */
const undecided = (branches, overrides = {}) => delivered({ settledAt: ago(3 * HOUR), branches, ...overrides });

test("A newer_run: 同一 taskKey 里有在事项证据时刻之后才开始、并且还在跑的一轮 → handling = newer_run，证据是那个 runId；同一件事自己的席位与证据不算", () => {
  const snap = snapshot([
    run({ runId: "run_rev", delivery: undecided(null) }),
    live({ runId: "run_round2", lineageRootRunId: "run_rev", parentRunId: "run_rev", startedAt: ago(HOUR) }),
  ]);
  const out = derive(snap);
  assert.deepEqual(out.decide.map((item) => [item.id, item.handling]), [
    ["awaiting_decision:run_rev", { kind: "newer_run", evidence: "run_round2" }],
  ]);
  // 已经在处理的不算"等主控拍板"的件数（D）。
  assert.deepEqual(out.counts.decide, { open: 0, unknown: 0 });

  // 会审席位属于这件事本身：它们比会审的 createdAt 晚开始，但不算"更新的运行"。
  const consultSnap = snapshot(
    [
      run({ runId: "run_rev", delivery: fresh({ settledAt: ago(4 * HOUR) }) }),
      run({ runId: "run_s1", delivery: null, deliveryRequested: false, startedAt: ago(2 * HOUR), terminalAt: ago(90 * MINUTE) }),
      run({ runId: "run_s2", delivery: null, deliveryRequested: false, startedAt: ago(HOUR), terminalAt: ago(30 * MINUTE) }),
    ],
    [consult({ createdAt: ago(3 * HOUR), seats: [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")] })],
  );
  const consultOut = derive(consultSnap);
  const splitItem = byId(consultOut.decide, "consult_split:alpha:consult_1");
  assert.equal(splitItem.handling, null, "席位是这件事自己的证据，不是新一轮");

  // 第 238b 批：交付审查席位（审查还在跑 / 已经结束）由下面那条专门的用例钉住。

  // 开始时刻不晚于 since 的（并发兄弟）不算。
  const sameTime = snapshot([
    run({ runId: "run_rev", delivery: undecided(null) }),
    run({ runId: "run_sibling", lineageRootRunId: "run_rev", startedAt: ago(3 * HOUR), terminalAt: ago(30 * MINUTE) }),
  ]);
  assert.equal(derive(sameTime).decide[0].handling, null, "同一时刻开始的不算更新");
});

test("A 审查跑完就不算证据（第 238b 批）：审查进行中 → 交付的等裁决是「主控在处理」；审查全部结束、未裁决 → 回到「等主控处理」（橙色、计件数）", () => {
  const reviewSnap = (running) => snapshot(
    [
      run({ runId: "run_rev", delivery: fresh({ settledAt: ago(4 * HOUR) }) }),
      running
        ? live({ runId: "run_s1", delivery: null, deliveryRequested: false, startedAt: ago(2 * HOUR), terminalAt: null, lastEffectAt: ago(30 * MINUTE) })
        : run({ runId: "run_s1", delivery: null, deliveryRequested: false, startedAt: ago(2 * HOUR), terminalAt: ago(30 * MINUTE) }),
    ],
    [consult({
      consultId: "consult_review", createdAt: ago(3 * HOUR),
      seats: [seat("run_s1", null, { runState: running ? "running" : "completed" })],
    })],
  );
  const running = derive(reviewSnap(true));
  assert.deepEqual(byId(running.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_s1" }, "审查还在跑：主控在处理");
  assert.deepEqual(running.counts.decide, { open: 0, unknown: 0 });
  const ended = derive(reviewSnap(false));
  assert.equal(byId(ended.decide, "awaiting_decision:run_rev").handling, null, "席位已结束：不算证据，回到等主控处理");
  assert.deepEqual(ended.counts.decide, { open: 1, unknown: 0 }, "重新计入等主控的件数（橙色）");
  // 同一件事里有更新的一轮**工作**（非席位）：它结束了、自己也没有未了结的主控事项 → 不算处理过
  // （第 240b 批：被停 / 失败超过窗口 / 没有交付 / 交付被拒之后，旧事项回到"真在等"）。
  const work = derive(snapshot([
    run({ runId: "run_rev", delivery: fresh({ settledAt: ago(4 * HOUR) }) }),
    run({ runId: "run_round2", lineageRootRunId: "run_rev", startedAt: ago(HOUR), terminalAt: ago(30 * MINUTE) }),
  ]));
  assert.equal(byId(work.decide, "awaiting_decision:run_rev").handling, null, "结束的一轮没有未了结事项：回到真在等");
  assert.deepEqual(work.counts.decide, { open: 1, unknown: 0 }, "重新计入等主控的件数（橙色）");
});

test("A 第 240b 批：更新的一轮被停 / 失败超过 24 小时 / 没有交付 → 旧事项回到真在等（橙色）", () => {
  const older = (runId) => run({ runId, delivery: undecided(null) });
  // 被停：终态 aborted，自己没有任何主控事项。
  const stopped = derive(snapshot([
    older("run_rev"),
    run({ runId: "run_round2", state: "aborted", lineageRootRunId: "run_rev", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ]));
  assert.equal(byId(stopped.decide, "awaiting_decision:run_rev").handling, null, "被停的一轮不算在处理");
  assert.deepEqual(stopped.counts.decide, { open: 1, unknown: 0 });
  // 失败已超过 24 小时：failed 事项自己也已出窗口，旧事项不能被它永远压住。
  const failedOld = derive(snapshot([
    run({ runId: "run_rev", delivery: undecided(null, { settledAt: ago(48 * HOUR) }) }),
    failedRun({ runId: "run_round2", lineageRootRunId: "run_rev", startedAt: ago(40 * HOUR), terminalAt: ago(30 * HOUR) }),
  ]));
  assert.equal(byId(failedOld.decide, "awaiting_decision:run_rev").handling, null, "失败超过 24 小时的一轮不算在处理");
  assert.deepEqual(failedOld.counts.decide, { open: 1, unknown: 0 });
  // 没有交付：正常完成，没有交付事实，也没有事项。
  const noDelivery = derive(snapshot([
    older("run_rev"),
    run({ runId: "run_round2", lineageRootRunId: "run_rev", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ]));
  assert.equal(byId(noDelivery.decide, "awaiting_decision:run_rev").handling, null, "没有交付的一轮不算在处理");
  assert.deepEqual(noDelivery.counts.decide, { open: 1, unknown: 0 });
});

test("A 第 240b 批：更新的一轮还在跑，或它自己还挂着未了结的主控事项 → 旧事项算「主控在处理」", () => {
  const running = derive(snapshot([
    run({ runId: "run_rev", delivery: undecided(null) }),
    live({ runId: "run_round2", lineageRootRunId: "run_rev", startedAt: ago(HOUR) }),
  ]));
  assert.deepEqual(byId(running.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "还在跑：在处理");
  assert.deepEqual(running.counts.decide, { open: 0, unknown: 0 });
  // 它自己还挂着未了结的主控事项：新一轮的交付也到了待裁决（>60 分钟）→ 旧事项仍算在处理。
  const pending = derive(snapshot([
    run({ runId: "run_rev", delivery: undecided(null, { settledAt: ago(5 * HOUR) }) }),
    run({ runId: "run_round2", lineageRootRunId: "run_rev", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), delivery: delivered({ settledAt: ago(3 * HOUR) }) }),
  ]));
  assert.deepEqual(byId(pending.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "它自己的交付也等裁决：在处理");
  assert.deepEqual(pending.counts.decide, { open: 1, unknown: 0 }, "只有旧事项被压住；新一轮自己的待裁决仍计件数");
});

test("A 第 240f 批：新一轮刚交付、待裁决提醒还没生成时，旧事项也算「主控在处理」——交付事实本身就挂在主控手上；被拒收 / 已落地 / 没有交付仍回到真在等", () => {
  // run_rev 交付 8 小时未裁决；run_round2 是它的续修。opus 的三种状态表：还在跑 / 30 分钟前交付 / 3 小时前交付。
  const pair = (round2) => snapshot([
    run({ runId: "run_rev", delivery: undecided(null, { settledAt: ago(8 * HOUR) }) }),
    run({ runId: "run_round2", lineageRootRunId: "run_rev", parentRunId: "run_rev", startedAt: ago(2 * HOUR), terminalAt: ago(30 * MINUTE), delivery: null, ...round2 }),
  ]);
  const running = derive(pair(live({ runId: "run_round2", lineageRootRunId: "run_rev", parentRunId: "run_rev", startedAt: ago(HOUR) })));
  assert.deepEqual(byId(running.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "还在跑");
  assert.deepEqual(running.counts.decide, { open: 0, unknown: 0 });
  // 30 分钟前交付：它自己的待裁决事项还不满 60 分钟、还没生成——但交付已打包、未裁决、没落地，算挂着。
  const freshRound = derive(pair({ delivery: delivered({ settledAt: ago(30 * MINUTE) }) }));
  assert.deepEqual(byId(freshRound.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "刚交付：交付事实算主控在处理");
  assert.deepEqual(freshRound.counts.decide, { open: 0, unknown: 0 }, "旧事项被压住；新一轮自己的待裁决还不满 60 分钟，不生成事项");
  // 已交付、验证还在跑（还没收口）：交付提交已经在主控手上，旧事项同样算在处理。
  const verifyingRound = derive(pair({
    delivery: delivered({
      settledAt: null,
      settlement: { status: "unsettled", reason: "verification_pending" },
      verification: { status: "pending", reverify: NONE },
    }),
  }));
  assert.deepEqual(byId(verifyingRound.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "验证进行中：交付事实算主控在处理");
  assert.deepEqual(verifyingRound.counts.decide, { open: 0, unknown: 0 }, "验证还没收口：新一轮自己没有待裁决事项");
  // 3 小时前交付：新一轮自己的待裁决事项已经生成，旧事项仍算在处理。
  const olderRound = derive(pair({ startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), delivery: delivered({ settledAt: ago(3 * HOUR) }) }));
  assert.deepEqual(byId(olderRound.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "交付已满 60 分钟");
  assert.deepEqual(olderRound.counts.decide, { open: 1, unknown: 0 }, "这次计的是新一轮自己的待裁决");
  // 已交付、验证失败、还没裁决：交付挂在主控手上（要主控处理），旧事项同样算在处理。
  const failedVerificationRound = derive(pair({ delivery: delivered({ settledAt: ago(HOUR), verification: { status: "failed", reverify: NONE } }) }));
  assert.deepEqual(byId(failedVerificationRound.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_round2" }, "验证失败未裁决：交付事实算主控在处理");
  assert.deepEqual(failedVerificationRound.counts.decide, { open: 1, unknown: 0 }, "新一轮自己的验证失败事项计 1 件");
  // 被拒收 = 已裁决：不算挂着，旧事项回到真在等。
  const rejectedRound = derive(pair({ delivery: delivered({ settledAt: ago(30 * MINUTE), acceptance: { status: "rejected", decidedAt: ago(20 * MINUTE) } }) }));
  assert.equal(byId(rejectedRound.decide, "awaiting_decision:run_rev").handling, null, "被拒收：回到真在等");
  assert.deepEqual(rejectedRound.counts.decide, { open: 1, unknown: 0 });
  // 已落地：主控已经收下，不算挂着。
  const landedRound = derive(pair({ delivery: delivered({ settledAt: ago(30 * MINUTE), branches: { landed: true, landedBranch: "main", mergedBranch: null } }) }));
  assert.equal(byId(landedRound.decide, "awaiting_decision:run_rev").handling, null, "已落地：回到真在等");
  assert.deepEqual(landedRound.counts.decide, { open: 1, unknown: 0 });
  // 仓库读不出新一轮的分支：它自己也不会出待裁决事项，旧事项不能跟着藏起来。
  const unseenRound = derive(pair({ delivery: delivered({ settledAt: ago(30 * MINUTE), branchPresent: null }) }));
  assert.equal(byId(unseenRound.decide, "awaiting_decision:run_rev").handling, null, "分支读不出：回到真在等");
  // 没有交付：回到真在等。
  const noDelivery = derive(pair({}));
  assert.equal(byId(noDelivery.decide, "awaiting_decision:run_rev").handling, null, "没有交付：回到真在等");
  assert.deepEqual(noDelivery.counts.decide, { open: 1, unknown: 0 });
});

test("A 第 240b 批：审查席位的续修（谱系根是席位）——续修还在跑算处理中，已结束不算，按谱系根识别而不是只认登记的席位", () => {
  const reviewSnap = (terminalAt) => snapshot(
    [
      run({ runId: "run_rev", delivery: fresh({ settledAt: ago(4 * HOUR) }) }),
      run({ runId: "run_s1", delivery: null, deliveryRequested: false, startedAt: ago(3 * HOUR), terminalAt: ago(90 * MINUTE) }),
      terminalAt === null
        ? live({ runId: "run_s1_retry", lineageRootRunId: "run_s1", parentRunId: "run_s1", startedAt: ago(2 * HOUR) })
        : run({ runId: "run_s1_retry", lineageRootRunId: "run_s1", parentRunId: "run_s1", startedAt: ago(2 * HOUR), terminalAt }),
    ],
    [consult({
      consultId: "consult_review", createdAt: ago(3 * HOUR),
      seats: [seat("run_s1", null, { runState: "completed" })],
    })],
  );
  // 续修的 runId 不在会审组里：以谱系根 run_s1 识别它属于这场审查。
  const running = derive(reviewSnap(null));
  assert.deepEqual(byId(running.decide, "awaiting_decision:run_rev").handling, { kind: "newer_run", evidence: "run_s1_retry" }, "审查续修还在跑：在处理");
  assert.deepEqual(running.counts.decide, { open: 0, unknown: 0 });
  const ended = derive(reviewSnap(ago(30 * MINUTE)));
  assert.equal(byId(ended.decide, "awaiting_decision:run_rev").handling, null, "审查续修已结束：不算证据，回到真在等");
  assert.deepEqual(ended.counts.decide, { open: 1, unknown: 0 });
});
test("A merged_elsewhere: 交付提交已是别的本地分支头的祖先 → handling = merged_elsewhere，证据是分支名（比 newer_run 先说话）", () => {
  const out = derive(snapshot([
    run({ runId: "run_rev", delivery: undecided({ landed: false, landedBranch: null, mergedBranch: "wao/integration" }) }),
  ]));
  assert.deepEqual(out.decide[0].handling, { kind: "merged_elsewhere", evidence: "wao/integration" });
  assert.deepEqual(out.counts.decide, { open: 0, unknown: 0 }, "在处理的不计入 decide 件数");
  // 两种证据都在场：merged_elsewhere 先说话（它点名收进了哪条分支）。
  const both = derive(snapshot([
    run({ runId: "run_rev", delivery: undecided({ landed: false, landedBranch: null, mergedBranch: "integration" }) }),
    run({ runId: "run_round2", lineageRootRunId: "run_rev", startedAt: ago(HOUR), delivery: fresh() }),
  ]));
  assert.deepEqual(both.decide[0].handling, { kind: "merged_elsewhere", evidence: "integration" });
  // 落在默认分支上的不算"别的分支"（那是"已落地"：见 B）。
  const landed = derive(snapshot([
    run({ runId: "run_rev", delivery: undecided({ landed: true, landedBranch: "main", mergedBranch: null }) }),
  ]));
  nowhere(landed, "awaiting_decision:run_rev");
});

test("A 仓库读不了 → handling 为 null，并按 deliveryUnobservable 计数，不当作'没收进去'", () => {
  // 仓库不可观测：branchPresent 为 null（读模型的同一次观测结果），delivery.branches 也为 null。
  const out = derive(snapshot([
    failedRun({ runId: "run_failed", terminalAt: ago(HOUR), delivery: delivered({ branchPresent: null, branches: null }) }),
  ]));
  const item = byId(out.anomalies, "failed:run_failed");
  assert.equal(item.handling, null, "读不出就不下'有人在处理'的结论");
  assert.equal(item.state, "open");
  assert.equal(out.counts.deliveryUnobservable, 1, "读不出按现有的 deliveryUnobservable 计数");
});

test("B 已落地: 交付提交已是默认分支头的祖先、还没裁决 → 三栏都不列，也不计入 decide 件数；B 优先于 A", () => {
  const snap = snapshot([
    run({ runId: "run_landed", delivery: undecided({ landed: true, landedBranch: "main", mergedBranch: null }) }),
    // 同时有"更新的运行"：按 B 处理（先看已落地）。
    run({ runId: "run_landed2", delivery: undecided({ landed: true, landedBranch: "master", mergedBranch: "integration" }) }),
    run({ runId: "run_next", lineageRootRunId: "run_landed2", startedAt: ago(HOUR), delivery: fresh() }),
    // 没落地、没在处理的那件照旧在等（对照）。
    run({ runId: "run_waiting", delivery: undecided({ landed: false, landedBranch: null, mergedBranch: null }) }),
  ]);
  const out = derive(snap);
  nowhere(out, "awaiting_decision:run_landed");
  nowhere(out, "awaiting_decision:run_landed2");
  assert.deepEqual(ids(out.decide), ["awaiting_decision:run_waiting"]);
  assert.deepEqual(out.counts.decide, { open: 1, unknown: 0 });
  assert.deepEqual(out.resolved, [], "已落地不是'已了结'：它只是还没记收下");
});

test("C lineage_closed: 根转录里有 run.lineage_closed → 谱系里各运行的 failed 事项了结，resolvedAt 取那条事件的时间；席位自己就是谱系根时同样适用", () => {
  // 根失败、后代失败：两者都因谱系关闭了结（后代从根转录取到同一个时间）。
  const out = derive(snapshot([
    failedRun({ runId: "run_root", lineageRootRunId: "run_root", terminalAt: ago(3 * HOUR), lineageClosedAt: ago(HOUR) }),
    failedRun({ runId: "run_child", lineageRootRunId: "run_root", terminalAt: ago(2 * HOUR), lineageClosedAt: ago(HOUR) }),
  ]));
  assert.deepEqual(out.anomalies, [], "了结的不留在异常栏");
  assert.deepEqual(out.resolved.map((item) => [item.id, item.resolution, item.resolvedAt]), [
    ["failed:run_child", "lineage_closed", ago(HOUR)],
    ["failed:run_root", "lineage_closed", ago(HOUR)],
  ]);
  for (const item of out.resolved) {
    assert.deepEqual(item.evidence.at(-1), { runId: "run_root", at: ago(HOUR), seq: null }, "证据是根转录里的那条事件");
  }
  // 会审席位失败、席位自己就是谱系根：同样适用。
  const seatRoot = derive(snapshot(
    [failedRun({ runId: "run_seat", taskType: "delivery_review", terminalAt: ago(2 * HOUR), lineageClosedAt: ago(30 * MINUTE) })],
    [consult({ reviewedRunId: "run_rev", seats: [seat("run_seat", "PASS")] })],
  ));
  assert.deepEqual(seatRoot.resolved.map((item) => [item.id, item.resolution]), [["failed:run_seat", "lineage_closed"]]);
  // 关闭时间在 24 小时窗口外 → 只从异常栏消失，不进"已了结"栏。
  const old = derive(snapshot([
    failedRun({ runId: "run_old", terminalAt: ago(40 * HOUR), lineageClosedAt: ago(OWNER_ATTENTION_WINDOW_MS + 1) }),
  ]));
  assert.deepEqual(old.anomalies, []);
  assert.deepEqual(old.resolved, []);
});

test("C 第 244 批：谱系已关 → 谱系里各运行的 awaiting_decision 按 lineage_closed 了结，resolvedAt 取关线事件的时间", () => {
  const closedAt = ago(HOUR);
  const out = derive(snapshot([
    run({ runId: "run_root", lineageRootRunId: "run_root", lineageClosedAt: closedAt, delivery: delivered({ settledAt: ago(4 * HOUR) }) }),
    run({ runId: "run_child", lineageRootRunId: "run_root", lineageClosedAt: closedAt, delivery: delivered({ settledAt: ago(4 * HOUR) }) }),
  ]));
  assert.deepEqual(ids(out.decide), [], "关线后旧轮次不再等主控（第 244 批的现场：1–11 轮全变回 open）");
  assert.deepEqual(out.resolved.map((item) => [item.id, item.state, item.resolution, item.resolvedAt]), [
    ["awaiting_decision:run_child", "resolved", "lineage_closed", closedAt],
    ["awaiting_decision:run_root", "resolved", "lineage_closed", closedAt],
  ]);
  for (const item of out.resolved) {
    assert.deepEqual(item.evidence.at(-1), { runId: "run_root", at: closedAt, seq: null }, "证据是根转录里的那条关线事件");
  }
  assert.deepEqual(out.counts.decide, { open: 0, unknown: 0 });
});

test("C 第 244 批：谱系已关 → 交付验证失败 / 验证长期没结果 / 收口不清 / 会审分裂同样按 lineage_closed 了结", () => {
  const closedAt = ago(HOUR);
  const closedRun = (over) => run({ lineageRootRunId: "run_root", lineageClosedAt: closedAt, ...over });
  const out = derive(snapshot(
    [
      closedRun({ runId: "run_vf", delivery: fresh({ verification: FAILED_VERIFICATION }) }),
      closedRun({
        runId: "run_pending",
        terminalAt: ago(3 * 24 * HOUR),
        delivery: delivered({
          verification: { status: "pending", reverify: NONE },
          settlement: { status: "unsettled", reason: "verification_pending" },
          settledAt: null,
        }),
      }),
      closedRun({ runId: "run_amb", delivery: delivered({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" } }) }),
      closedRun({ runId: "run_rev", delivery: fresh() }),
    ],
    [consult({ seats: [seat("run_s1", "PASS"), seat("run_s2", "FIX_FIRST")] })],
  ));
  assert.deepEqual(ids(out.decide), []);
  assert.deepEqual(out.anomalies, []);
  assert.deepEqual(out.resolved.map((item) => [item.id, item.resolution, item.resolvedAt]), [
    ["consult_split:alpha:consult_1", "lineage_closed", closedAt],
    ["delivery_ambiguous:run_amb", "lineage_closed", closedAt],
    ["verification_failed:run_vf", "lineage_closed", closedAt],
    ["verification_pending:run_pending", "lineage_closed", closedAt],
  ]);
  for (const item of out.resolved) {
    assert.deepEqual(item.evidence.at(-1), { runId: "run_root", at: closedAt, seq: null }, "证据是根转录里的那条关线事件");
  }
});

test("C 第 244 批：已有的了结方式优先，lineage_closed 排最后", () => {
  const closedAt = ago(HOUR);
  const closedRun = (runId, over) => run({ runId, lineageRootRunId: "run_root", lineageClosedAt: closedAt, ...over });
  // 已裁决：decided 先说话（交付等了 3 小时才裁决，够格进"已了结"）。
  const decided = derive(snapshot([closedRun("run_dec", {
    delivery: delivered({ settledAt: ago(4 * HOUR), acceptance: { status: "accepted", decidedAt: closedAt } }),
  })]));
  assert.deepEqual(outcome(decided).resolved, [["awaiting_decision:run_dec", "decided", closedAt]]);
  // 已被取代：superseded 先说话。
  const superseded = derive(snapshot([
    closedRun("run_sup", { delivery: delivered({ settledAt: ago(5 * HOUR) }), supersededByRunId: "run_next" }),
    run({ runId: "run_next", lineageRootRunId: "run_root", delivery: delivered({ settledAt: ago(2 * HOUR), acceptance: { status: "accepted", decidedAt: closedAt } }) }),
  ]));
  assert.deepEqual(outcome(superseded).resolved, [["awaiting_decision:run_sup", "superseded", closedAt]]);
  // 复验通过：reverify_passed 先说话。
  const reverified = derive(snapshot([closedRun("run_rev", {
    delivery: delivered({
      verification: { status: "passed", reverify: { status: "complete", reason: "tooling_invalid" } },
      settledAt: closedAt,
    }),
  })]));
  assert.deepEqual(outcome(reverified).resolved, [["verification_failed:run_rev", "reverify_passed", closedAt]]);
});

test("C 第 244 批对照：谱系没关、有一轮已被收下 → 旧轮次照旧按 superseded 了结，行为不变", () => {
  const out = derive(snapshot([
    run({ runId: "run_root", delivery: delivered({ settledAt: ago(4 * HOUR) }), supersededByRunId: "run_child" }),
    run({ runId: "run_child", lineageRootRunId: "run_root", delivery: delivered({ settledAt: ago(2 * HOUR), acceptance: { status: "accepted", decidedAt: ago(HOUR) } }) }),
  ]));
  assert.deepEqual(out.decide, []);
  assert.deepEqual(out.resolved.map((item) => [item.id, item.resolution, item.resolvedAt]), [
    ["awaiting_decision:run_root", "superseded", ago(HOUR)],
  ], "被后代取代的旧轮次：解除方式仍是 superseded，不是 lineage_closed");
});

test("C 第 244 批：关线时间读不出就不了结——不拿一个读不出的时刻去结束事项", () => {
  const badClose = derive(snapshot([run({
    runId: "run_bc", lineageRootRunId: "run_root", lineageClosedAt: "not-a-time",
    delivery: delivered({ settledAt: ago(2.5 * HOUR) }),
  })]));
  assert.deepEqual(outcome(badClose).decide, [["awaiting_decision:run_bc", "open"]]);
  assert.deepEqual(badClose.resolved, []);
});

test("D 颜色与件数: decide 列表里 handling 非空的不计入件数；额度事项与 failed 照旧；'现在'页与全景读同一份分类", () => {
  const snap = snapshot([
    // 真在等：交付待裁决、没人碰过。
    run({ runId: "run_waiting", delivery: undecided({ landed: false, landedBranch: null, mergedBranch: null }) }),
    // 在处理：同一件事有更新的一轮（还在跑，第 240b 批：结束了就不算）。
    run({ runId: "run_handled", delivery: undecided({ landed: false, landedBranch: null, mergedBranch: null }) }),
    live({ runId: "run_handled_next", lineageRootRunId: "run_handled", startedAt: ago(HOUR) }),
    // 在处理的失败：同谱系有一轮在失败之后开始。
    failedRun({ runId: "run_failed", terminalAt: ago(2 * HOUR) }),
    live({ runId: "run_failed_next", lineageRootRunId: "run_failed", startedAt: ago(HOUR) }), // 还在跑：不算后续成功
  ]);
  const out = derive(snap);
  assert.deepEqual(out.decide.map((item) => [item.id, item.state, item.handling?.kind ?? null]), [
    ["awaiting_decision:run_handled", "open", "newer_run"],
    ["awaiting_decision:run_waiting", "open", null],
  ], "在处理的事照旧列出来（页面把它放进另一节），只是不计件数");
  assert.deepEqual(out.counts.decide, { open: 1, unknown: 0 }, "橙色只给真在等的");
  // 异常栏照旧全数（失败本身仍是一条异常），但它的 handling 让全景用中性色。
  assert.deepEqual(ids(out.anomalies), ["failed:run_failed"]);
  assert.equal(byId(out.anomalies, "failed:run_failed").handling?.kind, "newer_run");
  assert.equal(out.counts.anomalies.open, 1);
  // 同一个判断也落在 Workers 行上：真在等的那件挂着 decide 事项，处理中的不挂。
  const rows = selectOwnerWorkers(snap, out, { now: NOW });
  const attached = (runId) => rows.find((row) => row.run.runId === runId).attentionIds;
  assert.deepEqual(attached("run_waiting"), ["awaiting_decision:run_waiting"]);
  assert.deepEqual(attached("run_handled"), ["awaiting_decision:run_handled"]);
});

// =====================================================================
// 第 242a 批：会审失败席位的"已重发"了结 + 过期未处理（历史页）
// =====================================================================

test("第 242a 批 redispatched: 跟进的一轮（follows 链）有同名席位成功作答 → 旧场失败席位按『已重发』了结；跟进还没成 / 换了席位都不算", () => {
  const failed = failedRun({ runId: "run_seat_fail", terminalAt: ago(5 * HOUR), failure: { category: "provider_capacity", code: "overloaded" } });
  const laterDone = run({
    runId: "run_seat_retry_ok", state: "completed", terminalAt: ago(2 * HOUR), startedAt: ago(3 * HOUR),
  });
  const laterRunning = live({ runId: "run_seat_retry_running", startedAt: ago(1 * HOUR) });
  const otherAgentDone = run({ runId: "run_other_agent", state: "completed", terminalAt: ago(90 * MINUTE), startedAt: ago(2 * HOUR) });
  const consultRow = (overrides) => ({
    consultId: "consult_old", projectSlug: "alpha", createdAt: ago(6 * HOUR), reviewedRunId: null, q1Declared: false,
    seats: [{ agentId: "seat", runId: "run_seat_fail", runState: "failed", q1: null, replied: false }],
    ...overrides,
  });
  // 只有换人的后续：不算成功跟进。
  const otherSeat = consultRow({
    consultId: "consult_wrong_seat", createdAt: ago(2 * HOUR), follows: "consult_old",
    seats: [{ agentId: "someone_else", runId: "run_other_agent", runState: "completed", q1: null, replied: true }],
  });
  // 同名席位跟进但还在跑：不算成功。
  const stillRunning = consultRow({
    consultId: "consult_running", createdAt: ago(1 * HOUR), follows: "consult_old",
    seats: [{ agentId: "seat", runId: "run_seat_retry_running", runState: "running", q1: null, replied: false }],
  });
  const answered = consultRow({
    consultId: "consult_retry", createdAt: ago(2 * HOUR), follows: "consult_old",
    seats: [
      { agentId: "seat", runId: "run_seat_retry_ok", runState: "completed", q1: "PASS", replied: true },
      { agentId: "someone_else", runId: "run_other_agent", runState: "completed", q1: "PASS", replied: true },
    ],
  });
  const snap = snapshot([failed, laterDone, laterRunning, otherAgentDone], [consultRow({}), otherSeat, stillRunning, answered]);

  // 跟进还没成：旧失败照旧在"等主控处理"里。
  const pending = derive(snapshot([failed, laterDone, laterRunning, otherAgentDone], [consultRow({}), otherSeat, stillRunning]));
  assert.deepEqual(outcome(pending).anomalies, [["failed:run_seat_fail", "open"]], "只有等待中的跟进轮 → 旧失败仍开着");
  assert.deepEqual(pending.expired, []);

  // 跟进轮成功作答：旧失败 → 已了结 / redispatched（已重发），证据是那一轮的席位运行。
  const out = derive(snap);
  assert.deepEqual(outcome(out).anomalies, []);
  assert.deepEqual(outcome(out).resolved, [["failed:run_seat_fail", "redispatched", ago(2 * HOUR)]]);
  assert.ok(OWNER_ATTENTION_RESOLUTIONS.includes("redispatched"), "闭集含 redispatched");
  const item = byId(out.resolved, "failed:run_seat_fail");
  assert.deepEqual(item.evidence.at(-1), { runId: "run_seat_retry_ok", at: ago(2 * HOUR), seq: null });
});

// =====================================================================
// 第 269 批：交付审查席位失败后，被审的那次交付已经有了结论（subject_settled）
// =====================================================================

test("第 269 批 subject_settled: 交付审查会审的席位失败后，被审运行被收下 / 被取代 / 谱系已关闭 → 失败事项跟着了结（被审交付已了结）", () => {
  // 席位在 ago(3h) 失败；它是"交付审查会审"consult_review 的一席，被审运行是 run_subject。
  const seatFail = failedRun({ runId: "run_seat_fail", terminalAt: ago(3 * HOUR) });
  const reviewConsult = (overrides = {}) => ({
    consultId: "consult_review", projectSlug: "alpha", createdAt: ago(4 * HOUR), reviewedRunId: "run_subject", q1Declared: false,
    seats: [{ agentId: "seat", runId: "run_seat_fail", runState: "failed", q1: null, replied: false }],
    ...overrides,
  });
  const seatEvidence = { runId: "run_seat_fail", at: ago(3 * HOUR), seq: null };

  // 1) 之后被审运行被收下（accepted）：了结，resolvedAt 是裁决时间，证据指被审运行。
  const acceptedSubject = run({
    runId: "run_subject", terminalAt: ago(5 * HOUR),
    delivery: delivered({ settledAt: ago(90 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(HOUR) } }),
  });
  const accepted = derive(snapshot([seatFail, acceptedSubject], [reviewConsult()]));
  assert.deepEqual(outcome(accepted).anomalies, []);
  assert.deepEqual(outcome(accepted).resolved, [["failed:run_seat_fail", "subject_settled", ago(HOUR)]]);
  assert.ok(OWNER_ATTENTION_RESOLUTIONS.includes("subject_settled"), "闭集含 subject_settled");
  assert.deepEqual(byId(accepted.resolved, "failed:run_seat_fail").evidence, [
    seatEvidence,
    { runId: "run_subject", at: ago(HOUR), seq: null },
  ]);

  // 2) 之后被审运行被收下的后代取代（supersededByRunId）：取取代者的裁决时间。
  const supersededSubject = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR), supersededByRunId: "run_subject_next",
    delivery: delivered({ settledAt: ago(HOUR), acceptance: { status: "pending", decidedAt: null } }),
  });
  const successor = run({
    runId: "run_subject_next", lineageRootRunId: "run_subject", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR),
    delivery: delivered({ settledAt: ago(50 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(30 * MINUTE) } }),
  });
  const superseded = derive(snapshot([seatFail, supersededSubject, successor], [reviewConsult()]));
  assert.deepEqual(outcome(superseded).resolved, [["failed:run_seat_fail", "subject_settled", ago(30 * MINUTE)]]);
  assert.deepEqual(byId(superseded.resolved, "failed:run_seat_fail").evidence.at(-1),
    { runId: "run_subject_next", at: ago(30 * MINUTE), seq: null });

  // 3) 被审运行所在谱系已关闭（第三条）：取那条事件的时间，证据沿用根 runId。
  //    同时给失败席位自己的谱系一个更晚的关闭事件：判定顺序里 subject_settled 在 lineage_closed 之前。
  const closedSeat = failedRun({ runId: "run_seat_fail", terminalAt: ago(3 * HOUR), lineageClosedAt: ago(HOUR) });
  const closedSubject = run({
    runId: "run_subject", lineageRootRunId: "run_subject_root", lineageClosedAt: ago(2 * HOUR), terminalAt: ago(5 * HOUR),
    delivery: delivered({ settledAt: ago(50 * MINUTE) }),
  });
  const closed = derive(snapshot([closedSeat, closedSubject], [reviewConsult()]));
  assert.deepEqual(outcome(closed).resolved, [["failed:run_seat_fail", "subject_settled", ago(2 * HOUR)]]);
  assert.deepEqual(byId(closed.resolved, "failed:run_seat_fail").evidence.at(-1),
    { runId: "run_subject_root", at: ago(2 * HOUR), seq: null });

  // 裁决 / 取代早于席位失败：交付收下之后才开的这场审查，席位失败是真事 → 不了结（仍 open）。
  const earlyAccepted = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR),
    delivery: delivered({ settledAt: ago(5 * HOUR + 30 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(5 * HOUR) } }),
  });
  const early = derive(snapshot([seatFail, earlyAccepted], [reviewConsult()]));
  assert.deepEqual(outcome(early).anomalies, [["failed:run_seat_fail", "open"]]);
  assert.deepEqual(outcome(early).resolved, []);
  const earlySuperseded = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR), supersededByRunId: "run_subject_next",
    delivery: delivered({ settledAt: ago(5 * HOUR), acceptance: { status: "pending", decidedAt: null } }),
  });
  const earlySuccessor = run({
    runId: "run_subject_next", lineageRootRunId: "run_subject", terminalAt: ago(4 * HOUR),
    delivery: delivered({ settledAt: ago(4 * HOUR + 30 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(4 * HOUR) } }),
  });
  const earlySupersession = derive(snapshot([seatFail, earlySuperseded, earlySuccessor], [reviewConsult()]));
  assert.deepEqual(outcome(earlySupersession).anomalies, [["failed:run_seat_fail", "open"]]);
  assert.deepEqual(outcome(earlySupersession).resolved, []);

  // 方案会审（没有 reviewedRunId）的失败席位：即使这次交付在失败之后被收下，也不了结。
  const planConsult = reviewConsult({ consultId: "consult_plan", reviewedRunId: null });
  const plan = derive(snapshot([seatFail, acceptedSubject], [planConsult]));
  assert.deepEqual(outcome(plan).anomalies, [["failed:run_seat_fail", "open"]]);
  assert.deepEqual(outcome(plan).resolved, []);

  // 说不清的几种：被审运行不在快照里 / 被审运行读不出 / 裁决时刻读不出 / 取代者不在快照里
  // → 都按未了结处理，照旧列出（不冒充已了结）。
  const unreadableSubject = derive(snapshot([seatFail, unreadable({ runId: "run_subject" })], [reviewConsult()]));
  assert.deepEqual(outcome(unreadableSubject).anomalies, [["failed:run_seat_fail", "open"]]);
  const absentSubject = derive(snapshot([seatFail], [reviewConsult()]));
  assert.deepEqual(outcome(absentSubject).anomalies, [["failed:run_seat_fail", "open"]]);
  const noDecidedAt = run({
    runId: "run_subject", terminalAt: ago(5 * HOUR),
    delivery: delivered({ settledAt: ago(90 * MINUTE), acceptance: { status: "accepted", decidedAt: null } }),
  });
  const withoutMoment = derive(snapshot([seatFail, noDecidedAt], [reviewConsult()]));
  assert.deepEqual(outcome(withoutMoment).anomalies, [["failed:run_seat_fail", "open"]]);
  const successorOutside = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR), supersededByRunId: "run_subject_next",
    delivery: delivered({ settledAt: ago(HOUR), acceptance: { status: "pending", decidedAt: null } }),
  });
  const noSuccessorRow = derive(snapshot([seatFail, successorOutside], [reviewConsult()]));
  assert.deepEqual(outcome(noSuccessorRow).anomalies, [["failed:run_seat_fail", "open"]]);
  assert.deepEqual(outcome(noSuccessorRow).resolved, []);

  // 早的候选不遮住晚的候选：裁决早于失败（收下之后才开的审查）、关线晚于失败 → 按关线了结。
  const earlyThenClosed = run({
    runId: "run_subject", terminalAt: ago(9 * HOUR), lineageRootRunId: "run_subject_root", lineageClosedAt: ago(2 * HOUR),
    delivery: delivered({ settledAt: ago(9 * HOUR + 30 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(8 * HOUR) } }),
  });
  const closedAfterEarly = derive(snapshot([seatFail, earlyThenClosed], [reviewConsult()]));
  // 被审交付收口后等了 1.5 小时才裁决（> 60 分钟）→ 它自己也进"已了结"栏；本用例只关心席位失败那一件。
  assert.deepEqual(outcome(closedAfterEarly).resolved, [
    ["failed:run_seat_fail", "subject_settled", ago(2 * HOUR)],
    ["awaiting_decision:run_subject", "decided", ago(8 * HOUR)],
  ]);
  assert.deepEqual(byId(closedAfterEarly.resolved, "failed:run_seat_fail").evidence.at(-1),
    { runId: "run_subject_root", at: ago(2 * HOUR), seq: null });

  // 一条来源的时刻读不出，不连累另一条：裁决时刻坏掉、关线晚于失败 → 按关线了结。
  const badDecisionGoodClose = run({
    runId: "run_subject", terminalAt: ago(9 * HOUR), lineageRootRunId: "run_subject_root", lineageClosedAt: ago(2 * HOUR),
    delivery: delivered({ settledAt: ago(90 * MINUTE), acceptance: { status: "accepted", decidedAt: "not-a-time" } }),
  });
  const closedDespiteBadDecision = derive(snapshot([seatFail, badDecisionGoodClose], [reviewConsult()]));
  assert.deepEqual(outcome(closedDespiteBadDecision).resolved, [["failed:run_seat_fail", "subject_settled", ago(2 * HOUR)]]);

  // 坏转录的看板形状：重复 rejected 的交付拿不到 acceptance（status 为 null）；根声明冲突不给关线时间。
  // 两种都不了结（与 preflight 同口径，另见 ownerReadModel 的投影用例）。
  const duplicateRejected = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR),
    delivery: delivered({ settledAt: ago(90 * MINUTE), acceptance: { status: null, decidedAt: null, decidedSeq: null } }),
  });
  const dupRejected = derive(snapshot([seatFail, duplicateRejected], [reviewConsult()]));
  assert.deepEqual(outcome(dupRejected).anomalies, [["failed:run_seat_fail", "open"]]);
  const conflictingRoot = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR), lineageRootConflict: true, lineageRootRunId: null, lineageClosedAt: null,
    delivery: delivered({ settledAt: ago(90 * MINUTE) }),
  });
  const conflict = derive(snapshot([seatFail, conflictingRoot], [reviewConsult()]));
  assert.deepEqual(outcome(conflict).anomalies, [["failed:run_seat_fail", "open"]]);
});

test("第 269 批 subject_settled: 同时满足已重发与被审交付已了结 → 按已重发（redispatched）了结", () => {
  const failed = failedRun({ runId: "run_seat_fail", terminalAt: ago(5 * HOUR) });
  const acceptedSubject = run({
    runId: "run_subject", terminalAt: ago(6 * HOUR),
    delivery: delivered({ settledAt: ago(90 * MINUTE), acceptance: { status: "accepted", decidedAt: ago(HOUR) } }),
  });
  const retrySeat = run({ runId: "run_seat_retry_ok", state: "completed", startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR) });
  const oldConsult = {
    consultId: "consult_old", projectSlug: "alpha", createdAt: ago(6 * HOUR), reviewedRunId: "run_subject", q1Declared: false,
    seats: [{ agentId: "seat", runId: "run_seat_fail", runState: "failed", q1: null, replied: false }],
  };
  const retryConsult = {
    consultId: "consult_retry", projectSlug: "alpha", createdAt: ago(3 * HOUR), follows: "consult_old",
    reviewedRunId: "run_subject", q1Declared: false,
    seats: [{ agentId: "seat", runId: "run_seat_retry_ok", runState: "completed", q1: "PASS", replied: true }],
  };
  const out = derive(snapshot([failed, retrySeat, acceptedSubject], [oldConsult, retryConsult]));
  // 先说话的是"已重发"：证据是跟进的那一轮席位运行（不是被审运行的裁决）。
  assert.deepEqual(outcome(out).resolved, [["failed:run_seat_fail", "redispatched", ago(2 * HOUR)]]);
  assert.deepEqual(byId(out.resolved, "failed:run_seat_fail").evidence.at(-1),
    { runId: "run_seat_retry_ok", at: ago(2 * HOUR), seq: null });
});

test("第 242a / 270 批 expired: 未了结的 failed 事项过了 24 小时窗口 → 进 expired（未收尾），不再从看板消失；等主控处理仍只列 24 小时内", () => {
  const stale = failedRun({ runId: "run_stale_fail", terminalAt: ago(25 * HOUR), failure: { category: "provider_capacity", code: "overloaded" } });
  const fresh = failedRun({ runId: "run_fresh_fail", terminalAt: ago(2 * HOUR) });
  const justInside = failedRun({ runId: "run_edge_fail", terminalAt: ago(24 * HOUR) });
  const snap = snapshot([stale, fresh, justInside]);
  const out = derive(snap);
  assert.deepEqual(outcome(out).anomalies, [["failed:run_edge_fail", "open"], ["failed:run_fresh_fail", "open"]], "24 小时内照旧在等主控处理（含恰好 24 小时），按 since 从早到晚");
  assert.deepEqual(out.expired.map((item) => [item.id, item.kind, item.state]), [["failed:run_stale_fail", "failed", "open"]]);
  const expiredItem = out.expired[0];
  assert.equal(expiredItem.since, ago(25 * HOUR));
  assert.deepEqual(expiredItem.failure, { category: "provider_capacity", code: "overloaded" });
  // 不计进 decide / anomalies 计数（"等主控处理"件数照旧只数窗口内）。
  assert.deepEqual(out.counts.anomalies, { open: 2, unknown: 0 });
  // 历史页要有一行：Workers 默认范围把它带进来，attentionIds 指向这条过期事项。
  const rows = selectOwnerWorkers(snap, out, { now: NOW });
  const row = rows.find((entry) => entry.run.runId === "run_stale_fail");
  assert.ok(row !== undefined, "未收尾的运行仍在 Workers/历史页的默认范围里");
  assert.deepEqual(row.attentionIds, ["failed:run_stale_fail"]);
  // 已了结的旧失败不进 expired（1 小时前有后续成功 → 只进已了结栏）。
  const succeeded = failedRun({ runId: "run_old_but_done", terminalAt: ago(30 * HOUR) });
  const laterOk = run({ runId: "run_late_ok", state: "completed", lineageRootRunId: "run_old_but_done", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) });
  const done = derive(snapshot([succeeded, laterOk]));
  assert.deepEqual(done.expired, []);
  assert.deepEqual(outcome(done).resolved, [["failed:run_old_but_done", "later_success", ago(HOUR)]]);
  // 第 270 批：终态时刻读不出、说不清年龄的也进 expired（未收尾；只是不占那两栏）。
  const noTime = derive(snapshot([failedRun({ runId: "run_no_time", terminalAt: null })]));
  assert.deepEqual(noTime.expired.map((item) => [item.id, item.since]), [["failed:run_no_time", null]]);
  nowhere(noTime, "failed:run_no_time");
});

// =====================================================================
// 242a 第 2 轮：跟进成功的时间先后、谱系关闭、环（与 preflight 共用判定）
// =====================================================================

test("R2-4（242a）: 跟进席位先于旧席位的失败结束 → 不算成功跟进，旧失败仍开着；谱系根 lineage-close 才算了结（consultFailureVerdict 与 preflight 共用）", () => {
  const failed = failedRun({ runId: "run_seat_fail", terminalAt: ago(2 * HOUR), failure: { category: "provider_capacity", code: "overloaded" } });
  const earlyAnswer = run({ runId: "run_seat_early", state: "completed", startedAt: ago(5 * HOUR), terminalAt: ago(3 * HOUR) });
  const consultRow = (overrides) => ({
    consultId: "consult_old", projectSlug: "alpha", createdAt: ago(6 * HOUR), reviewedRunId: null, q1Declared: false,
    seats: [{ agentId: "seat", runId: "run_seat_fail", runState: "failed", q1: null, replied: false }],
    ...overrides,
  });
  const earlyFollow = consultRow({
    consultId: "consult_early", createdAt: ago(4 * HOUR), follows: "consult_old",
    seats: [{ agentId: "seat", runId: "run_seat_early", runState: "completed", q1: "PASS", replied: true }],
  });
  // 判定本体直接钉：跟进在失败之前结束 → 成功跟进不成立。
  assert.equal(consultFailureVerdict({
    failedAtMs: Date.parse(failed.terminalAt),
    followUps: [{ runId: "run_seat_early", completed: true, answered: true, terminalAtMs: Date.parse(earlyAnswer.terminalAt), terminalAt: earlyAnswer.terminalAt }],
    lineageClosedAt: null,
  }), null, "跟进先答完、原席位后失败不算跟进成功");
  const openOut = derive(snapshot([failed, earlyAnswer], [consultRow({}), earlyFollow]));
  assert.deepEqual(outcome(openOut).anomalies, [["failed:run_seat_fail", "open"]], "看板仍列着旧失败");

  // 谱系根上的 run.lineage_closed 才算（看板取快照的 lineageClosedAt；preflight 读根转录，同一事实）。
  const closedOut = derive(snapshot([failedRun({ runId: "run_seat_fail", terminalAt: ago(2 * HOUR), lineageClosedAt: ago(HOUR) })]));
  assert.deepEqual(outcome(closedOut).resolved, [["failed:run_seat_fail", "lineage_closed", ago(HOUR)]]);
  assert.deepEqual(consultFailureVerdict({ failedAtMs: Date.parse(failed.terminalAt), followUps: [], lineageClosedAt: ago(HOUR) }).resolution, "lineage_closed");

  // 时间与谱系关闭同时在场：先说话的是"成功跟进"（与 round-1 的解除先后一致）。
  assert.equal(consultFailureVerdict({
    failedAtMs: Date.parse(failed.terminalAt),
    followUps: [{ runId: "run_seat_late", completed: true, answered: true, terminalAtMs: Date.parse(ago(HOUR)), terminalAt: ago(HOUR) }],
    lineageClosedAt: ago(30 * MINUTE),
  }).resolution, "redispatched");
});

test("R2-5a（242a）: --follows 链成环时，环上的关系不用来了结旧失败（旧失败保留）", () => {
  const failed = failedRun({ runId: "run_seat_fail", terminalAt: ago(2 * HOUR) });
  const laterAnswer = run({ runId: "run_seat_later", state: "completed", startedAt: ago(4 * HOUR), terminalAt: ago(30 * MINUTE) });
  const cycleA = {
    consultId: "consult_a", projectSlug: "alpha", createdAt: ago(6 * HOUR), reviewedRunId: null, q1Declared: false,
    seats: [{ agentId: "seat", runId: "run_seat_fail", runState: "failed", q1: null, replied: false }],
  };
  const cycleB = {
    consultId: "consult_b", projectSlug: "alpha", createdAt: ago(5 * HOUR), reviewedRunId: null, q1Declared: false,
    follows: "consult_a",
    seats: [{ agentId: "seat", runId: "run_seat_later", runState: "completed", q1: "PASS", replied: true }],
  };
  // A→B→A 成环：B 的答复不能给 A 的失败结案。
  const cycleAWithParent = { ...cycleA, follows: "consult_b" };
  const out = derive(snapshot([failed, laterAnswer], [cycleAWithParent, cycleB]));
  assert.deepEqual(outcome(out).anomalies, [["failed:run_seat_fail", "open"]], "环上的跟进答复不用来了结旧失败");
  assert.deepEqual(consultFollowsDescendants([cycleAWithParent, cycleB]).get("consult_a").size, 0, "环上的 consult 没有可用后续");
  // 非环对照：同样的两场去掉回边 → 成功跟进成立。
  const acyclic = derive(snapshot([failed, laterAnswer], [cycleA, cycleB]));
  assert.deepEqual(outcome(acyclic).resolved, [["failed:run_seat_fail", "redispatched", ago(30 * MINUTE)]]);
});

// =====================================================================
// 第 269 批续修：subjectConclusions 的候选口径（"晚于失败、取最早"只写在判定里）
// =====================================================================

test("R269-1: subjectConclusions —— 剔除读不出的 / 不严格晚于失败的，取最早（同刻按 runId 码元序），三种了结按序", () => {
  const failedAtMs = Date.parse(ago(3 * HOUR));
  const verdict = (subjectConclusions, over = {}) => consultFailureVerdict({ failedAtMs, followUps: [], subjectConclusions, ...over });

  // 取最早，不是最晚；早候选在场也不遮住晚候选。
  assert.equal(verdict([{ at: ago(HOUR), runId: "run_late" }, { at: ago(2 * HOUR), runId: "run_early" }]).resolvedAt, ago(2 * HOUR));
  assert.equal(verdict([{ at: ago(HOUR), runId: "run_late" }, { at: ago(2 * HOUR), runId: "run_early" }]).runId, "run_early");
  assert.equal(verdict([{ at: ago(5 * HOUR), runId: "run_before" }, { at: ago(2 * HOUR), runId: "run_after" }]).resolvedAt,
    ago(2 * HOUR), "早于失败的候选不算，但不遮住晚于失败的候选");

  // 同一时刻按 runId 码元序取小。
  assert.equal(verdict([{ at: ago(2 * HOUR), runId: "run_b" }, { at: ago(2 * HOUR), runId: "run_a" }]).runId, "run_a");

  // 不严格晚于失败（同一时刻 / 更早）→ 不成立。
  assert.equal(verdict([{ at: ago(3 * HOUR), runId: "run_same" }]), null, "同一时刻不了结");
  assert.equal(verdict([{ at: ago(4 * HOUR), runId: "run_earlier" }]), null);

  // 时刻读不出的候选被忽略，好候选照旧成立；只剩坏时刻 → 不成立。
  assert.equal(verdict([{ at: "not-a-time", runId: "run_bad" }, { at: ago(HOUR), runId: "run_ok" }]).runId, "run_ok");
  assert.equal(verdict([{ at: null, runId: "run_null" }, { at: ago(HOUR), runId: "run_ok" }]).runId, "run_ok");
  assert.equal(verdict([{ at: null, runId: "run_null" }]), null);

  // failedAtMs 读不出：这一条不成立（谱系关闭那一支不受影响）。
  assert.equal(consultFailureVerdict({
    failedAtMs: null, followUps: [], subjectConclusions: [{ at: ago(HOUR), runId: "run_ok" }],
  }), null);
  assert.equal(consultFailureVerdict({
    failedAtMs: null, followUps: [], subjectConclusions: [], lineageClosedAt: ago(HOUR),
  }).resolution, "lineage_closed");

  // 三种了结按 redispatched → subject_settled → lineage_closed 的先后取第一种。
  const later = [{ at: ago(HOUR), runId: "run_ok" }];
  assert.equal(consultFailureVerdict({
    failedAtMs,
    followUps: [{ runId: "run_seat", completed: true, answered: true, terminalAtMs: Date.parse(ago(90 * MINUTE)), terminalAt: ago(90 * MINUTE) }],
    subjectConclusions: later,
    lineageClosedAt: ago(30 * MINUTE),
  }).resolution, "redispatched");
  assert.equal(consultFailureVerdict({
    failedAtMs, followUps: [], subjectConclusions: later, lineageClosedAt: ago(30 * MINUTE),
  }).resolution, "subject_settled");
  assert.equal(consultFailureVerdict({
    failedAtMs, followUps: [], subjectConclusions: later, lineageClosedAt: null,
  }).resolvedAt, ago(HOUR));
  assert.equal(consultFailureVerdict({
    failedAtMs, followUps: [], subjectConclusions: [], lineageClosedAt: ago(30 * MINUTE),
  }).resolution, "lineage_closed");
});