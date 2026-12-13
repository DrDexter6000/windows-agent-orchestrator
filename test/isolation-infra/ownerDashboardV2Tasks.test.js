// test/isolation-infra/ownerDashboardV2Tasks.test.js
//
// 第 237 批·模型这一半：一件事一行、用量时段（/api/period）、全景的站台图、上一批留下的几处（第 3 节）。
//
//   P  tasks   按 taskKey 合成一件事：续修的两轮一行带"第 2 轮"、交付审查的席位挂到被审的那件事上、
//              方案会审自成一组、代表取最新一轮、只有会审行时就是那场会审
//   S  sections "现在"页三节按件算：工作中 / 等主控处理（只放已经停下来等主控的事）/ 刚结束；
//              没动静 / 只有进程在动不进等待列表；失败是坏色；7 天以上的折叠放最后、不算进"最久已等"
//   D  period  用量时段卡读 /api/period 的回答：五格计数照单全收、畸形回答不成卡、清单剔畸留好
//   M  pano    全景只画活跃的事、站的推法、失败标红虚线、项目排序、收起规则
//
// 夹具纪律同其余看板测试：接口形状的值一律走真实服务端链。画出来的节点在 ownerDashboardV2Pano.test.js。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test } from "node:test";
import assert from "node:assert/strict";

import * as model from "../../src/owner-dashboard/v2/model.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";

import {
  COMMIT, DAY, GEN_MS, HOUR, MIN, ago, chain, snapConsult, snapDelivery, snapLive, snapProject, snapRun, snapSeat, snapshotOf, taskSnapshot,
} from "./ownerDashboardV2PanoWorld.js";

let worldOnce = null;
const getWorld = () => (worldOnce ??= chain(taskSnapshot()));
const mainOf = (bodies) => ({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });
const nowVm = async () => workers.nowPage(mainOf(await getWorld()), null);
const mapVm = async (bodies = null) => workers.mapPage({ ...mainOf(bodies ?? await getWorld()), page: "map" });
const entryOfRun = (vm, runId) => [...vm.active.entries, ...vm.recent.entries].find((entry) => (entry.kind === "card" ? entry.card.runId === runId : entry.cards.some((card) => card.runId === runId)));

// =====================================================================
// P) ONE THING, ONE ROW
// =====================================================================

test("P0 the server's rows carry what the grouping needs: taskKey on every row, reviewOf on the delivery reviewers only", async () => {
  const { workers: body } = await getWorld();
  assert.ok(body.workers.every((row) => typeof row.taskKey === "string" && row.taskKey !== ""));
  const byId = new Map(body.workers.map((row) => [row.runId, row]));
  assert.equal(byId.get("run_l1").taskKey, byId.get("run_l2").taskKey, "both rounds of one task share a key");
  assert.equal(byId.get("run_ex_s1").taskKey, byId.get("run_ex").taskKey, "a delivery reviewer shares the key of the run it reviewed");
  assert.equal(byId.get("run_ex_s1").reviewOf, "run_ex");
  assert.ok(byId.get("run_pc1").taskKey.startsWith("consult:"), "a plan review is a task of its own");
  assert.equal(byId.get("run_pc1").reviewOf, null);
});

test("P1 two rounds of one task are ONE entry: the newest round stands for it, 'round 2' is its count, the title is the root's", async () => {
  const vm = await nowVm();
  const entry = entryOfRun(vm, "run_l2");
  assert.ok(entry, "the task is listed");
  assert.equal(entry.kind, "card");
  assert.equal(entry.card.runId, "run_l2", "the representative is the latest round");
  assert.equal(entry.rounds, 2);
  assert.equal(entry.card.title, "Fix login timeout", "the continuation already carries the root's title");
  assert.equal(entry.card.status, "running");
  assert.equal([...vm.active.entries, ...vm.recent.entries].filter((e) => e.kind === "card" && (e.card.runId === "run_l1" || e.card.runId === "run_l2")).length, 1, "round 1 has no entry of its own");
  assert.ok(vm.active.entries.includes(entry), "a task whose newest round is running is going");
});

test("P2 the reviewers of a delivery review hang on the task they reviewed: one entry, the reviewed run stands for it, the reviewers are its block", async () => {
  const vm = await nowVm();
  const waiting = vm.wait.items.map((item) => item.entry).filter(Boolean);
  const entry = waiting.find((e) => e.kind === "card" && e.card.runId === "run_ex");
  assert.ok(entry, "the reviewed run's task is waiting for the Lead");
  assert.deepEqual(entry.review.cards.map((card) => card.runId).sort(), ["run_ex_s1", "run_ex_s2", "run_ex_s3"]);
  assert.equal(entry.review.finished, true);
  assert.equal(entry.review.seatsTotal, 3);
  assert.deepEqual(entry.review.cards.map((card) => card.q1).sort(), ["FIX_FIRST", "PASS", "PASS_WITH_NOTES"]);
  for (const id of ["run_ex_s1", "run_ex_s2", "run_ex_s3"]) assert.equal(entryOfRun(vm, id), undefined, `${id} is not a row of its own`);
  assert.ok(![...vm.active.entries, ...vm.recent.entries].some((e) => e.kind === "group" && e.cards.some((card) => card.runId === "run_ex_s1")), "and no merged-review row either");
  assert.equal(entry.finished, true);
});

test("P3 a plan review is a task of its own: its seats are one group entry, the reviewed-run grouping does not touch it", async () => {
  const vm = await nowVm();
  const group = vm.active.entries.find((entry) => entry.kind === "group");
  assert.ok(group, "the plan review is going (one reviewer is still out)");
  assert.deepEqual(group.cards.map((card) => card.runId).sort(), ["run_pc1", "run_pc2", "run_pc3"]);
  assert.equal(group.seatsIn, 2);
  assert.equal(group.seatsTotal, 3);
  assert.equal(group.finished, false);
  assert.ok(group.key.length > 0);
});

test("P4 the representative is the latest non-review round; with only review rows the review itself stands for the task", () => {
  const rows = [
    { runId: "run_a", taskKey: "t1", reviewOf: null, state: "completed", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), title: "Old title", laneKey: "sol", taskType: "code", round: { number: 1, complete: true }, consult: null, project: { slug: "p", name: "p" } },
    { runId: "run_b", taskKey: "t1", reviewOf: null, state: "completed", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), title: "Old title", laneKey: "sol", taskType: "code", round: { number: 2, complete: true }, consult: null, project: { slug: "p", name: "p" } },
    { runId: "run_c", taskKey: "t1", reviewOf: "run_a", state: "completed", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), title: "Review", laneKey: "kimi", taskType: "delivery_review", round: { number: 1, complete: true }, consult: { groupId: "p:g1", seatsIn: 1, seatsTotal: 1, finished: true, q1: "PASS" }, project: { slug: "p", name: "p" } },
    { runId: "run_d", taskKey: "t9", reviewOf: "run_gone", state: "completed", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR), title: "Review of a run out of the list", laneKey: "opus", taskType: "delivery_review", round: { number: 1, complete: true }, consult: { groupId: "p:g2", seatsIn: 1, seatsTotal: 1, finished: true, q1: "PASS" }, project: { slug: "p", name: "p" } },
  ];
  const vm = workers.buildWorkers({ overview: { projects: [], lanes: [], counts: {} }, workers: { workers: rows }, attention: { decide: [], anomalies: [], resolved: [] } }, { refMs: GEN_MS, view: workers.emptyView() });
  const entries = [...vm.running.entries, ...vm.finished.entries];
  assert.equal(entries.length, 2, "two tasks, four rows");
  const work = entries.find((entry) => entry.kind === "card");
  assert.equal(work.card.runId, "run_b", "the newest round (by start) stands for it, whatever order the rows came in");
  assert.equal(work.rounds, 2);
  assert.deepEqual(work.review.cards.map((card) => card.runId), ["run_c"], "the review hangs on the task although it reviewed round 1");
  const review = entries.find((entry) => entry.kind === "group");
  assert.deepEqual(review.cards.map((card) => card.runId), ["run_d"], "only review rows: the review is the task");
});

test("P5 the History list is one row per task, in the list's own order (sequence = the entries' first runs)", async () => {
  const bodies = await getWorld();
  const vm = workers.workersPage({ ...mainOf(bodies), page: "hist" }, workers.emptyView());
  const tasks = new Set(bodies.workers.workers.map((row) => row.taskKey));
  assert.equal(vm.sequence.length, tasks.size, "one row per task");
  assert.equal(new Set(vm.sequence).size, vm.sequence.length);
  assert.ok(vm.sequence.includes("run_l2") && !vm.sequence.includes("run_l1"));
  assert.ok(!vm.sequence.includes("run_ex_s1"), "a reviewer is not a row of its own");
});

// =====================================================================
// S) THE NOW PAGE'S THREE SECTIONS, COUNTED BY TASK
// =====================================================================

test("S1 the three sections hold each task once: going / waiting for the Lead / just finished; the counts are tasks, not runs", async () => {
  const vm = await nowVm();
  const tasks = (list) => list.map((entry) => entry.key);
  const waiting = vm.wait.items.map((item) => item.entry?.key ?? item.id);
  assert.equal(new Set([...tasks(vm.active.entries), ...waiting, ...tasks(vm.recent.entries)]).size, vm.active.entries.length + vm.wait.items.length + vm.recent.entries.length, "no task is in two sections");
  assert.equal(vm.active.entries.length + vm.starting.count, 4, "login (two rounds), the plan review, the silent run, the docs run");
  assert.equal(vm.wait.total, 2, "the reviewed order export (two items, one task) and the failed run");
  assert.equal(vm.recent.entries.length, 3, "the plain finished run, the fresh delivery nobody took, the taken one");
});

test("S2 'waiting for the Lead' holds only what has stopped for the Lead: delivered / reviewers disagree / failed — never a run that is still going (silent, process only, throttled)", async () => {
  const vm = await nowVm();
  const kinds = vm.wait.items.map((item) => item.kind).sort();
  assert.deepEqual(kinds, ["consult_split", "failed"], "one item per task: the reviewers' disagreement stands for the order export (its delivery item is the same task)");
  assert.ok(!vm.wait.items.some((item) => ["silent", "process_only", "rate_limited"].includes(item.kind)));
  assert.ok(vm.need.anomalies.items.some((item) => item.kind === "silent"), "the server still raises the silent item");
  const quiet = vm.active.entries.find((entry) => entry.kind === "card" && entry.card.runId === "run_quiet");
  assert.ok(quiet, "the silent run is in Running");
  assert.equal(quiet.card.tone, "warn", "in the attention colour");
  assert.ok(quiet.card.quietMs >= 39 * MIN, "which says how long it has been quiet");
});

test("S3 a failed run is the failure colour in the waiting list; only a decide item hanging on a run makes it the attention colour (runStatusOf decides, once)", async () => {
  const vm = await nowVm();
  const failed = vm.wait.items.find((item) => item.kind === "failed");
  assert.equal(failed.face.tone, "bad");
  assert.equal(failed.entry.card.tone, "bad");
  const split = vm.wait.items.find((item) => item.kind === "consult_split");
  assert.equal(split.face.tone, "warn", "a decide item (the delivery waits / the reviewers disagree) is the attention colour");
  // The one function, directly.
  const failedFacts = { state: "failed", stage: "terminal", liveness: "terminal", anomalyKind: "failed" };
  assert.equal(model.runStatusOf(failedFacts).tone, "bad", "a failed run with the server's failed item");
  assert.equal(model.runStatusOf({ ...failedFacts, anomalyKind: "rate_limited" }).tone, "bad", "failed stays failed whatever the other item says");
  assert.equal(model.runStatusOf({ ...failedFacts, decideAttached: true }).tone, "warn", "a decide item on it: the attention colour");
  assert.equal(model.runStatusOf({ state: "running", stage: "active", liveness: "silent", anomalyKind: "silent" }).tone, "warn", "a silent running run keeps the attention colour");
  assert.equal(model.groupStatusOf({ finished: true, seatFailedCount: 1, seatDecideCount: 0, anomalyKind: "failed" }).tone, "bad", "a failed reviewer is the failure colour too");
});

test("S4 one waiting entry per task: the primary item is the reviewers' disagreement, its time is that item's own wait, and the entry knows its task", async () => {
  const vm = await nowVm();
  const split = vm.wait.items.find((item) => item.kind === "consult_split");
  assert.equal(split.entry.card.runId, "run_ex");
  assert.equal(split.sinceMs, GEN_MS - 2 * HOUR, "the split review was raised 2 hours ago: the speaking item's own wait, not the delivery's 3 hours");
  assert.equal(split.durationMs, 2 * HOUR);
  assert.deepEqual(vm.wait.items.map((item) => item.sinceMs), [GEN_MS - 2 * HOUR, GEN_MS - 30 * MIN], "the speaking items' own waits, the longest first");
  assert.equal(vm.wait.sinceMs, GEN_MS - 2 * HOUR, "the section's oldest wait counts the speaking items' own waits");
});

test("S5 older than 7 days: folded behind the last of the waiting list, not part of 'the longest wait', but part of the count; every folded item has the face the view reads", async () => {
  const bodies = await getWorld();
  const oldRow = { ...bodies.workers.workers.find((row) => row.runId === "run_bad"), runId: "run_old", taskKey: "run_old", title: "Eight days ago", startedAt: ago(8 * DAY + HOUR), terminalAt: ago(8 * DAY), attentionIds: [] };
  const oldItem = {
    id: "failed:run_old", kind: "failed", state: "open", runIds: ["run_old"], projectSlugs: ["shop-api"], since: ago(8 * DAY),
    evidence: [{ runId: "run_old", at: ago(8 * DAY), seq: null }], failure: { category: "provider_error", code: "backend_error" }, followUp: "none", followUpRuns: [],
  };
  const withOld = {
    ...bodies,
    workers: { ...bodies.workers, workers: [...bodies.workers.workers, oldRow] },
    attention: { ...bodies.attention, anomalies: [...bodies.attention.anomalies, oldItem] },
  };
  const vm = workers.nowPage(mainOf(withOld), null);
  assert.equal(vm.wait.legacy.length, 1);
  assert.equal(vm.wait.legacy[0].id, "failed:run_old");
  assert.equal(vm.wait.items.length, 2, "the fold is not among the plain items");
  assert.equal(vm.wait.total, 3, "it still counts");
  assert.equal(vm.wait.sinceMs, GEN_MS - 2 * HOUR, "'the longest wait' does not look at the fold");
  for (const item of [...vm.wait.items, ...vm.wait.legacy]) assert.ok(item.face && typeof item.face.tone === "string" && typeof item.face.mark === "string", `${item.id} has the face the card reads`);
});

test("S6 a silent item older than 7 days is not a waiting item at all (it is a going run), so it can neither fold nor crash", async () => {
  const bodies = await getWorld();
  const oldSilent = { id: "silent:run_quiet", kind: "silent", state: "open", runIds: ["run_quiet"], projectSlugs: ["shop-api"], since: ago(9 * DAY), evidence: [] };
  const vm = workers.nowPage(mainOf({ ...bodies, attention: { ...bodies.attention, anomalies: [...bodies.attention.anomalies.filter((item) => item.kind !== "silent"), oldSilent] } }), null);
  assert.equal(vm.wait.legacy.length, 0);
  assert.ok(vm.active.entries.some((entry) => entry.kind === "card" && entry.card.runId === "run_quiet"));
});

// =====================================================================
// D) THE USAGE WINDOW (/api/period)
// =====================================================================

/** The contract's own shape, small numbers where they help. The page reads it; it never counts runs itself. */
const periodBody = (over = {}) => ({
  status: "ready",
  generatedAt: new Date(GEN_MS).toISOString(),
  days: 7,
  counts: { dispatched: 83, planReview: 9, planDone: 51, deliveryReview: 23, errors: 4 },
  usage: { runs: 1099, unrecorded: 454, fresh: 131700000, cached: 2288000000 },
  subscriptions: [],
  ...over,
});
const periodOf = async (body) => workers.workersPage({ ...mainOf(await getWorld()), page: "hist" }, workers.emptyView(), false, body).period;
const cellsOf = (period) => Object.fromEntries(period.cells.map((cell) => [cell.id, cell.n]));

test("D1 the card's five cells are the answer's own counts, in the fixed order (派发 › 方案会审 › 方案执行 › 交付会审 › 出错); the page computes none of them and invents nothing", async () => {
  const period = await periodOf(periodBody());
  assert.deepEqual(period.cells.map((cell) => cell.id), ["dispatched", "planReview", "planDone", "deliveryReview", "errors"]);
  assert.deepEqual(cellsOf(period), { dispatched: 83, planReview: 9, planDone: 51, deliveryReview: 23, errors: 4 });
  assert.equal(period.days, 7);
  assert.equal(period.refMs, GEN_MS, "as of the answer's own generatedAt");
  // The day card of the workers rows is gone: the window is the route's, the page's old buildDay with it.
  const vm = workers.workersPage({ ...mainOf(await getWorld()), page: "hist" }, workers.emptyView());
  assert.ok(!("day" in vm), "no day card is computed from the rows any more");
  for (const table of [i18n.STRINGS.en, i18n.STRINGS.zh]) {
    assert.equal(table["pz.atLeast"], undefined, "the lower-bound word is gone with it");
    assert.equal(table["pz.day"], undefined, "the title is the window's own word now, not a fixed one");
  }
});

test("D2 a body without a publication, or that does not carry the numbers, is not a card: null, the card goes undrawn — never a made-up number", async () => {
  assert.equal(await periodOf(null), null, "the answer has not arrived");
  assert.equal(await periodOf({ status: "loading" }), null, "nothing published yet: only the status field");
  assert.equal(await periodOf(periodBody({ status: "unavailable" })), null);
  assert.equal(await periodOf(periodBody({ counts: { ...periodBody().counts, dispatched: -1 } })), null, "a negative count is not a count");
  assert.equal(await periodOf(periodBody({ counts: { ...periodBody().counts, errors: 1.5 } })), null);
  assert.equal(await periodOf(periodBody({ counts: null })), null);
  assert.equal(await periodOf(periodBody({ usage: { ...periodBody().usage, runs: "1099" } })), null);
  assert.equal(await periodOf(periodBody({ usage: null })), null);
  assert.equal(await periodOf(periodBody({ days: 9 })), null, "a window the card does not know is not a card");
});

test("D3 the lists drop their malformed entries and keep the good ones: only counted lanes / projects are listed (biggest first), a subscription with no usage speaks only when something ran unrecorded on it", async () => {
  const period = await periodOf(periodBody({
    usage: {
      runs: 1099, unrecorded: 454, fresh: 100, cached: 200,
      lanes: [
        { lane: "sonnet", fresh: 30, cached: 0 },
        { lane: "kimi", fresh: 0, cached: 0 }, // nothing counted: not listed
        { lane: "opus", fresh: 10, cached: 40 },
        { lane: "sol", fresh: "x", cached: 1 }, // unreadable numbers: dropped
        { lane: "neon", fresh: 1, cached: 1 },
      ],
      projects: [
        { slug: "alpha-1a2b3c4d", name: "alpha", fresh: 5, cached: 5 },
        { slug: null, name: null, fresh: 7, cached: 0 }, // the unassigned: kept, it sorts by ""
        { slug: "beta", name: null, fresh: 3, cached: 1 },
      ],
    },
    subscriptions: [
      { brand: "glm", lanes: ["glm-flash"], since: "2026-12-11T14:34:00.000Z", usedPercent: 58, fresh: 375, cached: 350, unrecorded: 30 },
      { brand: null, lanes: [], since: null, usedPercent: null, fresh: 0, cached: 0, unrecorded: 0 }, // no brand, no lanes: dropped
      { brand: "kimi", lanes: ["kimi"], since: null, usedPercent: 200, fresh: 0, cached: 0, unrecorded: 1 }, // no usage, something unrecorded: kept, "no records"
      { brand: "codex", lanes: ["sol"], since: null, usedPercent: null, fresh: 0, cached: 0, unrecorded: 0 }, // neither: dropped
    ],
  }));
  // The biggest total first; a tie reads by the row's key.
  assert.deepEqual(period.usage.lanes.rows.map((row) => [row.lane, row.total]), [["opus", 50], ["sonnet", 30], ["neon", 2]]);
  // The biggest total first; a tie reads by the row's key. The unassigned row keeps its nulls (the view draws its own word for it).
  assert.deepEqual(period.usage.projects.rows.map((row) => [row.slug, row.name, row.total]), [["alpha-1a2b3c4d", "alpha", 10], [null, null, 7], ["beta", null, 4]]);
  // The subscriptions keep /api/quota's own order; the two silent ones drop off.
  assert.deepEqual(period.usage.subscriptions.map((row) => [row.title, row.total, row.usedPercent, row.unrecorded]), [["GLM", 725, 58, 30], ["Kimi", 0, null, 1]]);
  assert.equal(period.usage.subscriptions[1].brand, "kimi", "a no-record row keeps its brand: the view draws it");
});

// =====================================================================
// M) THE PLATFORM MAP
// =====================================================================

const taskOf = (vm, runId) => vm.projects.flatMap((project) => project.tasks).find((task) => task.runId === runId);

test("M1 only live things are drawn: going, waiting for the Lead, delivered and not taken — not a finished run, not a delivery the Lead took", async () => {
  const vm = await mapVm();
  const ids = vm.projects.flatMap((project) => project.tasks.map((task) => task.runId)).sort();
  assert.ok(ids.includes("run_l2") && ids.includes("run_ex") && ids.includes("run_bad") && ids.includes("run_quiet") && ids.includes("run_docs"));
  assert.ok(ids.includes("run_fresh"), "a delivery nobody has taken is not done yet");
  assert.ok(!ids.includes("run_done") && !ids.includes("run_acc"), "a plain finished run and a taken delivery belong to History");
  assert.ok(!ids.includes("run_l1") && !ids.includes("run_ex_s1"), "one task, one track");
  assert.equal(ids.length, new Set(ids).size);
});

test("M2 the station of a task comes from the stage track: dispatching 1, working 2, delivering 3, verifying 4, the Lead's turn 5; the stations are counted in tasks", async () => {
  const vm = await mapVm();
  assert.equal(taskOf(vm, "run_l2").station, 2, "a running run works");
  assert.equal(taskOf(vm, "run_ex").station, 5, "delivered and reviewed, waiting for the Lead");
  assert.equal(taskOf(vm, "run_fresh").station, 5, "delivered, not taken");
  assert.equal(taskOf(vm, "run_pc3").station, 2, "a plan review is at work (its first listed reviewer opens it)");
  assert.deepEqual(vm.stations.map((station) => station.id), ["dispatch", "work", "deliver", "verify", "decide"]);
  assert.deepEqual(vm.stations.map((station) => station.n), [0, 4, 0, 0, 3]);
  const verify = workers.buildPano({ overview: { projects: [], lanes: [], counts: {} }, workers: { workers: [{ runId: "run_v", taskKey: "run_v", reviewOf: null, state: "completed", stage: "terminal", liveness: "terminal", startedAt: ago(HOUR), terminalAt: ago(10 * MIN), lastEffectAt: ago(10 * MIN), title: "Verifying", laneKey: "sol", taskType: "code", round: { number: 1, complete: true }, consult: null, project: { slug: "p", name: "p" }, delivery: { commit: COMMIT("v"), changedCount: 1, settlement: { status: "pending", reason: null }, verification: { status: "pending" }, acceptance: { status: "pending" }, branchPresent: true } }] }, attention: { decide: [], anomalies: [], resolved: [] } }, { refMs: GEN_MS });
  assert.equal(verify.projects[0].tasks[0].station, 4, "a verification still running is at the verify station");
});

test("M3 a failed task stops at the Lead's turn, red; the station where it broke is marked and a dashed red line runs from there", async () => {
  const vm = await mapVm();
  const bad = taskOf(vm, "run_bad");
  assert.equal(bad.mode, "bad");
  assert.equal(bad.station, 5);
  assert.equal(bad.failedAt, 2, "it died while working");
  assert.equal(bad.when.kind, "failed");
  assert.deepEqual(bad.when.why, { category: "provider_error", code: "backend_error" },
    "batch 243: both failure facts travel; the views pick the plain words");
  assert.equal(taskOf(vm, "run_l2").failedAt, 0);
});

test("M4 the four looks: going, waiting, no activity, failed — and the time words each carries", async () => {
  const vm = await mapVm();
  assert.equal(taskOf(vm, "run_l2").mode, "run");
  assert.equal(taskOf(vm, "run_l2").when.kind, "run");
  assert.equal(taskOf(vm, "run_l2").when.sinceMs, GEN_MS - 12 * MIN);
  assert.equal(taskOf(vm, "run_ex").mode, "wait");
  assert.equal(taskOf(vm, "run_ex").when.kind, "wait");
  assert.equal(taskOf(vm, "run_ex").when.sinceMs, GEN_MS - 2 * HOUR, "the speaking item's own wait");
  assert.equal(taskOf(vm, "run_fresh").mode, "fresh");
  assert.equal(taskOf(vm, "run_fresh").when.kind, "delivered");
  assert.equal(taskOf(vm, "run_fresh").when.agoMs, 35 * MIN, "delivered 35 minutes ago (when the run ended: the row carries no settled time)");
  assert.equal(taskOf(vm, "run_quiet").mode, "quiet");
  assert.equal(taskOf(vm, "run_quiet").when.kind, "quiet");
  assert.equal(taskOf(vm, "run_quiet").when.quietMs, 40 * MIN);
});

test("M5 small labels: rounds when there are several, reviewers when there are some", async () => {
  const vm = await mapVm();
  assert.equal(taskOf(vm, "run_l2").rounds, 2);
  assert.equal(taskOf(vm, "run_quiet").rounds, 1);
  assert.deepEqual(taskOf(vm, "run_ex").reviewers, { total: 3, in: 3, split: true });
  assert.deepEqual(taskOf(vm, "run_pc3").reviewers, { total: 3, in: 2, split: false });
  assert.equal(taskOf(vm, "run_l2").reviewers, null);
});

test("M6 (240) the projects: ordered by their newest-created task, newest first; a project's trouble does not lift it; the project line counts live things", async () => {
  const vm = await mapVm();
  assert.deepEqual(vm.projects.map((project) => project.key), ["docs-site", "shop-api"], "docs-site's newest task was created 5m ago, shop-api's 12m ago");
  assert.deepEqual(vm.projects.map((project) => project.attention), [false, true], "something wrong inside does not reorder the projects");
  assert.equal(vm.projects[1].tasks.length, 6);
  assert.equal(vm.projects[1].name, "shop-api");
  assert.equal(vm.projectCount, 2, "every project is drawn");
});

function crowdedSnapshot(projectCount, perProject, { trouble = [] } = {}) {
  const runs = [];
  const projects = [];
  for (let i = 0; i < projectCount; i += 1) {
    const slug = `proj-${i}`;
    projects.push(snapProject(slug));
    for (let j = 0; j < perProject; j += 1) {
      const id = `run_p${i}_${j}`;
      const bad = trouble.includes(i) && j === 0;
      runs.push(bad
        ? snapRun(id, { project: { slug, name: slug }, title: `Broke ${i}`, state: "failed", startedAt: ago(50 * MIN), terminalAt: ago(30 * MIN), failure: { category: "provider_error", code: "backend_error" } })
        : snapLive(id, { project: { slug, name: slug }, title: `Job ${i}.${j}`, startedAt: ago((i + 1) * MIN) }));
    }
  }
  return snapshotOf({ runs, projects });
}

test("M7 (240) the map's default is FOLDED for every project: the old 'more than 12 tasks / more than 5 projects' rule and its 'a project with trouble stays open' exception are gone — a calm crowd of a few behaves the same", async () => {
  const calm = await mapVm(await chain(crowdedSnapshot(3, 2)));
  assert.equal(calm.crowded, undefined, "the crowd rule is gone from the view model");
  assert.ok(calm.projects.every((project) => !("open" in project)), "6 tasks, 3 projects: still no project opens by itself");
  const manyProjects = await mapVm(await chain(crowdedSnapshot(6, 1, { trouble: [4] })));
  assert.equal(manyProjects.projects.length, 6);
  assert.ok(manyProjects.projects.every((project) => !("open" in project)), "more than 5 projects, one with a failure: still folded by default");
  assert.equal(manyProjects.projects.at(-1).key, "proj-4", "the project in trouble sorts by its newest task (50m old), not by the trouble");
  assert.equal(manyProjects.projects.at(-1).attention, true, "and it does not open itself either");
  const manyTasks = await mapVm(await chain(crowdedSnapshot(2, 7)));
  assert.ok(manyTasks.projects.every((project) => !("open" in project)), "more than 12 tasks: folded just the same");
});

test("M11 (240) a project's tracks are ordered by when each TASK was created — newest first, the same moment by taskKey; a station or the latest activity never reorders them, and a redraw is identical", async () => {
  const runsOf = () => [
    snapLive("run_t_old", { title: "Old task", startedAt: ago(5 * HOUR) }),
    snapLive("run_t_new", { title: "New task", startedAt: ago(2 * MIN) }),
    snapLive("run_t_mid", { title: "Mid task", startedAt: ago(HOUR) }),
    snapLive("run_tie_b", { title: "Tie B", startedAt: ago(3 * HOUR) }),
    snapLive("run_tie_a", { title: "Tie A", startedAt: ago(3 * HOUR) }),
    // A delivered task at the Lead's station, created 4h ago: its station does not lift it over the newer ones.
    snapRun("run_t_delivered", { title: "Delivered task", deliveryRequested: true, startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), delivery: snapDelivery({ commit: COMMIT("d"), settledAt: ago(3 * HOUR) }) }),
  ];
  const order = ["run_t_new", "run_t_mid", "run_tie_a", "run_tie_b", "run_t_delivered", "run_t_old"];
  const vm = await mapVm(await chain(snapshotOf({ runs: runsOf() })));
  assert.deepEqual(vm.projects[0].tasks.map((task) => task.runId), order, "2m, 1h, 3h (taskKey order), 3h, 4h, 5h");
  assert.deepEqual(vm.projects[0].tasks.map((task) => task.createdMs), [2, 60, 180, 180, 240, 300].map((m) => GEN_MS - m * MIN));
  assert.equal(vm.projects[0].createdMs, GEN_MS - 2 * MIN, "the newest task is what places the project");
  // A redraw of the same bodies draws the same order (the same moment is broken by taskKey, never by luck).
  const again = await mapVm(await chain(snapshotOf({ runs: runsOf() })));
  assert.deepEqual(again.projects[0].tasks.map((task) => task.runId), order);
  // New activity inside the oldest task does not move it.
  const busyRuns = runsOf();
  busyRuns.find((run) => run.runId === "run_t_old").lastEffectAt = ago(MIN);
  const busyVm = await mapVm(await chain(snapshotOf({ runs: busyRuns })));
  assert.deepEqual(busyVm.projects[0].tasks.map((task) => task.runId), order, "a minute-old effect on the 5h-old task changes nothing");
});

test("M8 (273) projects with nothing live and nothing unresolved are not drawn — and no 'N more projects' line counts them any more", async () => {
  const snapshot = crowdedSnapshot(2, 1);
  snapshot.projects.push(snapProject("idle-1"), snapProject("idle-2"));
  const vm = await mapVm(await chain(snapshot));
  assert.deepEqual(vm.projects.map((project) => project.key), ["proj-0", "proj-1"], "only the two projects with runs");
  assert.equal("restCount" in vm, false, "the retired count is gone from the view model");
  assert.equal(vm.projectCount, 4, "the total still counts every project");
});

test("M10 the detail's Copy for the Lead asks what the waiting row asks: the speaking item of the TASK (not merely the first item on the open run), reference included", async () => {
  const bodies = await getWorld();
  const now = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null);
  const split = now.wait.items.find((item) => item.kind === "consult_split");
  assert.ok(split, "fixture: the reviewed task's speaking item is the split review");
  const ask = workers.askOfTask(bodies.attention, bodies.workers.workers, "run_ex", "Order export");
  assert.deepEqual([ask.kind, ask.name, ask.ref], [split.kind, split.headline, split.ref], "the same kind, name and reference the waiting row stands for");
  assert.equal(workers.askOfTask(bodies.attention, bodies.workers.workers, "run_done", "Done one"), null, "nothing waits on a plain finished run");
});

test("M9 the Lead's station is the Now page's own batch: orange only for a decide item, red for a failure, neutral for a fresh delivery, nothing for a delivery the Lead took", async () => {
  const vm = await mapVm();
  const now = await nowVm();
  const task = (id) => taskOf(vm, id);
  const waitOf = (id) => now.wait.items.find((item) => item.entry?.runIds.includes(id));
  // Delivered with a decide item: orange, in the Now waiting list too.
  assert.equal(task("run_ex").mode, "wait");
  assert.equal(task("run_ex").station, 5);
  assert.equal(waitOf("run_ex").face.tone, "warn");
  // Delivered, no decide item, not taken: neutral at the Lead's station, with the delivery's own time.
  assert.equal(task("run_fresh").mode, "fresh");
  assert.equal(task("run_fresh").station, 5);
  assert.equal(task("run_fresh").when.kind, "delivered");
  assert.equal(task("run_fresh").when.agoMs, 35 * MIN);
  assert.equal(waitOf("run_fresh"), undefined, "no decide item: it is not in the Now waiting list");
  assert.ok(now.recent.entries.some((entry) => entry.card?.runId === "run_fresh" && entry.card.voice.includes("wk.delivery.notTaken")), "but the Now page says the Lead has not taken it");
  // Delivered and taken: the server handled it; it is not drawn.
  assert.equal(task("run_acc"), undefined);
  // Counts: the station's number is the drawn tasks there; orange is the Now page's orange items.
  assert.equal(vm.stations[4].n, vm.projects.flatMap((project) => project.tasks).filter((taskItem) => taskItem.station === 5).length);
  assert.equal(vm.projects.flatMap((project) => project.tasks).filter((taskItem) => taskItem.mode === "wait").length, now.wait.items.filter((item) => item.face.tone === "warn").length);
  assert.equal(vm.projects.flatMap((project) => project.tasks).filter((taskItem) => taskItem.mode === "bad").length, now.wait.items.filter((item) => item.face.tone === "bad").length);
});
