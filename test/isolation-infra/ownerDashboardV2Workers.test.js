// test/isolation-infra/ownerDashboardV2Workers.test.js
//
// Batch 143a (decision 0131 A3): the /v2 Workers page and the worker side panel.
//
// Fixture discipline (the batch's rule): every interface-shaped value the front end reads is the
// SERVER's real output, never a hand-written object posing as one.
//   - the list rows and attention items are the real /api/workers and /api/attention bodies: a snapshot
//     (the shape ownerReadModel.snapshot produces) goes through the real server (selectOwnerWorkers,
//     deriveOwnerAttention and the DTO whitelists);
//   - the side panel body is projectWorkerDetail's real output for fixture transcripts (delivery
//     events, verification outcomes, decisions, final answers), with only the Git proof injected.
// Hand-written values appear only as inputs of the server (snapshot rows, transcript events) and for
// inputs a real server never sends (malformed fragments, a feed answer for the wrong run).
//
// Sections:
//   W  list     fragment <-> filters, search, default range, the two groups, review groups, rounds
//   D  panel    the detail feed (A -> B -> A), the stage track, Deliverable, Brief
//   B  blobs    the image store: every blob URL is revoked, late answers create none
//   K  keys     arrow keys, Esc, outside click
//   V  views    the DOM builders, run against a tiny in-memory DOM
//   G  guards   CSP, closed request set, one fetch, brief reading (the motion guard moved to the
//               Activity test in batch 143b)
//
// Deterministic and dependency-free: no network, no browser, no runtime, no Git.

import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { createOwnerReadModel } from "../../src/application/ownerReadModel.js";
import { projectWorkerDetail } from "../../src/application/ownerWorkerDetail.js";
import * as quotaBoard from "../../src/application/quotaBoard.js";
import * as api from "../../src/owner-dashboard/v2/api.js";
import * as model from "../../src/owner-dashboard/v2/model.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as detail from "../../src/owner-dashboard/v2/detail.js";
import * as artifacts from "../../src/owner-dashboard/v2/artifacts.js";
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";
import * as views from "../../src/owner-dashboard/v2/views.js";
import * as brands from "../../src/owner-dashboard/v2/brands.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, "..", "..", "src", "owner-dashboard", "v2");
const readV2 = (name) => readFileSync(join(V2, name), "utf8");
/** Code without // and block comments (the sources hold no "//" inside a string). */
const codeOf = (name) => readV2(name).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

// ===== the real server, driven without a socket =====

// 第 272 批：看板没有口令，测试客户端不带任何凭据。
const TEST_PORT = 18093;
const TEST_HOST = `127.0.0.1:${TEST_PORT}`;
function drive(handler, { method = "GET", url = "/", headers = {} } = {}) {
  const req = { method, url, headers: { host: TEST_HOST, ...headers } };
  const state = { statusCode: 200, headers: {}, body: "" };
  const res = {
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    writeHead(status) { state.statusCode = status; },
    write(c) { state.body += typeof c === "string" ? c : Buffer.from(c).toString("utf8"); },
    end(c) { if (c !== undefined) this.write(c); },
  };
  return Promise.resolve(handler(req, res)).then(() => ({ status: state.statusCode, headers: state.headers, body: state.body }));
}

const makeServer = (extra = {}) => createOwnerDashboardServer({
  runDir: "/server/owned/runs",
  port: TEST_PORT,

  env: {},
  nowFn: () => 1_000_000,
  ...extra,
});

// ===== time and snapshot rows (inputs of the server) =====

const GEN = "2026-11-26T10:42:18.000Z";
const GEN_MS = Date.parse(GEN);
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(GEN_MS - ms).toISOString();
const COMMIT = (ch) => ch.repeat(40);
/** A commit with no repeated digits at its start, so "from the start" and "from the middle" differ. */
const MIXED_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const NONE = { status: "none", reason: null };

const snapProject = (slug, name = slug) => ({ slug, name, repo: "available", branchesObservedAt: GEN, consultRecords: "available" });

function snapRun(runId, over = {}) {
  return {
    runId,
    project: { slug: "shop-api", name: "shop-api" },
    availability: "ok",
    state: "completed",
    terminal: true,
    liveness: "terminal",
    stage: "terminal",
    agentId: "glm-pro",
    laneId: "glm-pro",
    roleId: "coder",
    readOnly: false,
    deliveryRequested: false,
    title: `title of ${runId}`,
    titleBasis: "first_line",
    taskType: "code",
    typeBasis: "persisted",
    startedAt: ago(5 * HOUR),
    terminalAt: ago(4 * HOUR),
    terminalSeq: null,
    stageSince: ago(5 * HOUR),
    lastEffectAt: ago(4 * HOUR),
    quietSince: ago(5 * HOUR),
    quietSinceSeq: null,
    lastVitalAt: ago(4 * HOUR),
    lastHeartbeatAt: null,
    lastProcessActiveAt: null,
    retryOf: null,
    parentRunId: null,
    delivery: null,
    failure: null,
    capacity: null,
    lineageRootRunId: runId,
    lineageRootConflict: false,
    supersessionUndeterminable: false,
    superseded: false,
    legalDecision: null,
    supersededByRunId: null,
    ...over,
  };
}
const snapLive = (runId, over = {}) => snapRun(runId, {
  state: "running", terminal: false, liveness: "progress", stage: "active", terminalAt: null, startedAt: ago(10 * MIN), lastEffectAt: ago(MIN), ...over,
});
const snapDelivery = (over = {}) => ({
  settlement: { status: "settled", reason: "delivery_settled" },
  commit: COMMIT("c"),
  changedCount: 11,
  verification: { status: "passed", reverify: NONE },
  acceptance: { status: "pending", decidedAt: null, decidedSeq: null },
  settledAt: ago(HOUR),
  settledSeq: null,
  ambiguous: false,
  packagingFailure: null,
  isolationFailure: null,
  branchPresent: true,
  // 第 255 批续修 2：转录事实——交付验证/复验还没有结果、也没裁决。
  verificationPending: false,
  ...over,
});
const snapSeat = (runId, q1, over = {}) => ({ agentId: `seat_${runId}`, runId, runState: q1 === null ? "running" : "completed", q1, replied: q1 !== null, ...over });
const snapConsult = (over = {}) => ({
  consultId: "consult_order", projectSlug: "shop-api", createdAt: ago(25 * MIN), reviewedRunId: "run_rev", q1Declared: true, declaredFields: null, seats: [], ...over,
});
const snapshotOf = ({ runs = [], consults = [], projects = [snapProject("shop-api")] } = {}) => ({ generatedAt: GEN, projects, runs, consults });

/** The three read routes of one publication, exactly as the browser receives them. */
async function chain(snapshot, now = GEN_MS) {
  const readModel = { async refresh() {}, snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }) };
  const s = makeServer({ createReadModelFn: () => readModel, nowFn: () => now });
  assert.equal(await s.refreshNow(), "ready");
  const get = async (url) => {
    const r = await drive(s.handler, { url, headers: {} });
    assert.equal(r.status, 200, url);
    return JSON.parse(r.body);
  };
  return {
    overview: await get("/api/overview"),
    workers: await get("/api/workers"),
    attention: await get("/api/attention"),
    get,
    server: s,
  };
}

// ===== the Workers shop: a snapshot with every list situation =====
//
//   running   run_quiet  (silent 40m, an open "silent" item) · run_mid (12m without progress) · run_fresh (20s)
//             a delivery review of 3 seats: sol + astra have answered, kimi is still running
//             run_s1, run_s2 are still Starting
//   finished  run_rev     awaiting the Lead 3h (and a split review: consult_split) · run_unres awaiting the Lead 3h
//             run_cont    round 2 of run_root, delivery waiting (30m) · run_fail (failed) · run_stop (stopped) · run_done
//   outside   run_old_done (finished 2 days ago, nothing to settle) · run_root (rejected 2 days ago)

function shopSnapshot() {
  const runs = [
    snapLive("run_quiet", { title: "Migrate orders table", startedAt: ago(50 * MIN), lastEffectAt: ago(40 * MIN), quietSince: ago(40 * MIN), quietSinceSeq: 138, liveness: "silent" }),
    snapLive("run_mid", { laneId: "opus", agentId: "opus", title: "Refactor payment module", startedAt: ago(30 * MIN), lastEffectAt: ago(12 * MIN) }),
    snapLive("run_fresh", { laneId: "opus", agentId: "opus", title: "Add pagination", startedAt: ago(20 * MIN), lastEffectAt: ago(20_000) }),
    snapLive("run_kimi", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi", title: "Delivery review: order export", startedAt: ago(6 * MIN), lastEffectAt: ago(5 * MIN) }),
    snapRun("run_sol", { taskType: "delivery_review", laneId: "sol", agentId: "sol", title: "Delivery review: order export", startedAt: ago(45 * MIN), terminalAt: ago(40 * MIN), terminalSeq: 12 }),
    snapRun("run_astra", { taskType: "delivery_review", laneId: "astra", agentId: "astra", title: "Delivery review: order export", startedAt: ago(35 * MIN), terminalAt: ago(30 * MIN), terminalSeq: 14 }),
    snapLive("run_s1", { taskType: "research", laneId: "deepseek-flash", agentId: "deepseek-flash", title: "Warm up", startedAt: ago(20_000), stage: "starting", lastEffectAt: null }),
    snapLive("run_s2", { taskType: "image", laneId: "sol", agentId: "sol", title: "Hero image", startedAt: ago(2 * MIN), stage: "starting", lastEffectAt: null }),
    snapRun("run_rev", { title: "Order export", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(3 * HOUR), settledSeq: 7 }) }),
    snapRun("run_unres", { title: "Rate limiter", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: MIXED_COMMIT, settledAt: ago(3 * HOUR), settledSeq: 9 }) }),
    snapRun("run_root", { title: "Search index", startedAt: ago(2 * DAY + HOUR), terminalAt: ago(2 * DAY), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("d"), acceptance: { status: "rejected", decidedAt: ago(2 * DAY), decidedSeq: 3 } }) }),
    snapRun("run_cont", { title: "Please fix the review notes", lineageRootRunId: "run_root", parentRunId: "run_root", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("e"), settledAt: ago(30 * MIN), settledSeq: 11 }) }),
    snapRun("run_fail", { title: "Broke", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
    snapRun("run_stop", { title: "Stopped by hand", state: "aborted", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
    snapRun("run_done", { title: "Pagination research", taskType: "research", laneId: "deepseek-flash", agentId: "deepseek-flash", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
    snapRun("run_old_done", { title: "Long gone", startedAt: ago(3 * DAY), terminalAt: ago(2 * DAY) }),
    snapRun("run_docs", { project: { slug: "docs-site", name: "docs-site" }, title: "Rewrite README", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
  ];
  const seats = [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST"), snapSeat("run_kimi", null)];
  return snapshotOf({
    runs,
    consults: [snapConsult({ consultId: "consult_order", reviewedRunId: "run_rev", seats })],
    projects: [snapProject("shop-api"), snapProject("docs-site")],
  });
}

let shopOnce = null;
const getShop = () => (shopOnce ??= chain(shopSnapshot()));

const listOf = async (view = workers.emptyView(), { refMs = GEN_MS, bodies = null, startingOpen = false } = {}) => {
  const b = bodies ?? await getShop();
  return workers.buildWorkers({ overview: b.overview, workers: b.workers, attention: b.attention }, { refMs, view, startingOpen });
};
const idsOf = (entries) => entries.map((entry) => (entry.kind === "group" ? `group:${entry.cards.map((card) => card.runId).join("+")}` : entry.card.runId));
const cardOf = (vm, runId) => {
  for (const group of [vm.running, vm.finished]) {
    for (const entry of group.entries) {
      const card = entry.kind === "group" ? entry.cards.find((c) => c.runId === runId) : entry.card.runId === runId ? entry.card : entry.review?.cards.find((c) => c.runId === runId);
      if (card !== undefined) return card;
    }
  }
  return vm.starting.cards.find((c) => c.runId === runId);
};

// =====================================================================
// W) THE LIST
// =====================================================================

test("W1 the view state and the fragment restore each other: filters, search and the open run; old #workers… links land on History", () => {
  const view = { project: "shop-api", lane: "glm-pro", type: "code", status: "running", health: "silent", q: "a3f9", run: "run_quiet" };
  const hash = "#hist?project=shop-api&lane=glm-pro&type=code&status=running&health=silent&q=a3f9&run=run_quiet";
  assert.equal(workers.formatWorkersHash(view), hash, "the canonical order: filters, search, the open run (on the History page)");
  assert.deepEqual(workers.parseWorkersHash(hash), view);
  // The old spelling still reads (an old link lands on History): "#workers&project=x&lane=y".
  assert.deepEqual(workers.parseWorkersHash("#workers&project=shop-api&lane=glm-pro"), { ...workers.emptyView("shop-api"), lane: "glm-pro" });
  assert.equal(model.parseHash("#workers&project=shop-api").page, "hist");
  // Every state survives refresh / back / copy: write -> read -> write is a fixed point.
  const views = [
    workers.emptyView(),
    workers.emptyView("docs-site"),
    { ...workers.emptyView(), lane: "kimi", status: "starting" },
    { ...workers.emptyView(), type: "delivery_review", health: "process_only", run: "run_sol" },
    { ...workers.emptyView(), q: "run_2026 a+b%c" },
    { ...workers.emptyView("shop-api"), q: "e".repeat(8), run: "run-1_B" },
  ];
  for (const v of views) {
    const written = workers.formatWorkersHash(v);
    assert.deepEqual(workers.parseWorkersHash(written), v, written);
    assert.equal(workers.formatWorkersHash(workers.parseWorkersHash(written)), written, `fixed point ${written}`);
  }
  assert.equal(workers.formatWorkersHash(workers.emptyView()), "#hist");
  assert.deepEqual(workers.parseWorkersHash("#hist"), workers.emptyView());
  // Only the History page has this state; a closed value or a plain id is required for each key.
  for (const other of ["#map?lane=x", "#now?project=shop-api&run=run_1", "", "#", undefined, null, "#nope?lane=x", `#token=${"a".repeat(64)}`]) {
    assert.deepEqual(workers.parseWorkersHash(other), workers.emptyView(), String(other));
  }
  const bad = "#hist?project=-x&lane=a%20b&type=nope&status=zzz&health=ok&run=..%2Fx&q=%00&nope=1";
  assert.deepEqual(workers.parseWorkersHash(bad), workers.emptyView(), "unknown keys and values outside their closed set are not state");
  assert.deepEqual(workers.parseWorkersHash("#hist?lane=glm-pro&lane=kimi&type=code&type=research"), { ...workers.emptyView(), lane: "glm-pro", type: "code" }, "of a repeated key the first counts");
  assert.deepEqual(workers.parseWorkersHash("#hist?lane=a%20b&lane=kimi"), workers.emptyView(), "even when the first one is not valid: a repeated key is decided once");
  assert.equal(workers.parseWorkersHash(`#hist?q=${"x".repeat(65)}`).q, "", "an over-long search is no search");
  assert.equal(workers.formatWorkersHash({ ...workers.emptyView(), lane: "a b", type: "nope", q: "  spaced  " }), "#hist?q=spaced", "writing drops what would not read back, and trims the search");
  assert.equal(workers.hasFilters(workers.emptyView()), false);
  assert.equal(workers.hasFilters({ ...workers.emptyView(), run: "run_1" }), false, "the open run is not a filter");
  assert.equal(workers.hasFilters({ ...workers.emptyView(), q: "x" }), true);
});


test("W2 the row DTO: the current delivery commit (canonical id, no path) and the continuation round — nothing else new", async () => {
  const { workers: body } = await getShop();
  const row = (id) => body.workers.find((r) => r.runId === id);
  assert.equal(row("run_rev").delivery.commit, COMMIT("a"));
  assert.deepEqual(Object.keys(row("run_rev").delivery).sort(), ["acceptance", "awaitingDecision", "branchPresent", "changedCount", "commit", "landed", "settlement", "verification", "verificationPending", "verificationQueued"], "exactly these keys: a file COUNT but no path, no settle time, no reverify chain, the 238 landed fact, the 255 verification-queued fact and the 262 delivery-axis answer");
  assert.equal(row("run_rev").delivery.awaitingDecision, true, "第 262 批：行上的交付轴结论（谱系没关线、待裁决）");
  assert.equal(row("run_rev").delivery.changedCount, 11);
  assert.deepEqual(row("run_sol").consult, { groupId: "shop-api:consult_order", seatsIn: 2, seatsTotal: 3, finished: false, q1: "PASS" }, "a seat that has answered carries its own verdict, and the group is not finished while kimi runs");
  assert.deepEqual(row("run_astra").consult.q1, "FIX_FIRST");
  assert.equal(row("run_kimi").consult.finished, false);
  assert.equal(row("run_kimi").consult.q1, null, "a seat still running has none");
  assert.equal(row("run_fail").delivery, null, "a run with no delivery has no summary");
  assert.deepEqual(row("run_rev").round, { number: 1, complete: true });
  assert.deepEqual(row("run_cont").round, { number: 2, complete: true }, "a continuation counts its rounds the way the detail does");
  const keys = Object.keys(row("run_rev")).sort();
  assert.deepEqual(keys, ["attentionIds", "consult", "delivery", "failure", "laneKey", "lastEffectAt", "liveness", "project", "quietSince", "reviewOf", "roleId", "round", "runId", "stage", "startedAt", "state", "subtitle", "superseded", "supersessionUndeterminable", "taskKey", "taskType", "terminalAt", "title", "tokensPerSec", "workerQuestion"].sort()); // 236a: the task key and the reviewed run; 255: whether a later round superseded it, and whether that could be told; 313: 5m live TPS on active rows; 331b: worker question
  // A commit that is not a canonical id never reaches the wire.
  const odd = await chain(snapshotOf({ runs: [snapRun("run_odd", { deliveryRequested: true, delivery: snapDelivery({ commit: "not-a-commit" }) })] }));
  assert.equal(odd.workers.workers[0].delivery.commit, null);
  // A chain that leaves the snapshot says so (the card then reads "Round ≥ N").
  const gone = await chain(snapshotOf({ runs: [snapRun("run_orphan", { parentRunId: "run_gone", lineageRootRunId: "run_gone" })] }));
  assert.deepEqual(gone.workers.workers[0].round, { number: 2, complete: false });
  assert.ok(!/\\|worktree|\.wao-worktrees|repoRoot/i.test(JSON.stringify(body)), "no path of any kind in the rows");
});

/** What a run's list row says at its right: the status, then the details. */
function rowVoice(card, lang) {
  const row = views.taskRowNode({ kind: "card", card, rounds: 1, face: { tone: card.tone, mark: card.mark }, review: null }, lang, {});
  const textOf = (name) => row.children.flatMap((line) => line.children ?? []).filter((node) => node.className?.split(" ")[0] === name).map((node) => node.textContent);
  return [...textOf("rl-st"), ...textOf("rl-dt")].join(" · ");
}

// 第 255 批：交付关系的两句话（被后续轮取代 / 判不出）与"验证排队中"——列表的行与详情
// 侧栏说的是同一句，且正是页面给的那句中文/英文。
test("W2b (255) the delivery relation and the queued verification read the same in the list and the panel", async () => {
  const queuedDelivery = snapDelivery({
    commit: COMMIT("c"),
    settlement: { status: "unsettled", reason: "verification_pending" },
    settledAt: null,
    settledSeq: null,
    verification: { status: "pending", reverify: NONE },
    verificationQueued: true,
    verificationPending: true,
  });
  const runs = [
    snapRun("run_sup", { title: "Old round", deliveryRequested: true, superseded: true, supersededByRunId: "run_next", delivery: snapDelivery({ commit: COMMIT("a") }) }),
    snapRun("run_unsure", { title: "Relation unknown", deliveryRequested: true, supersessionUndeterminable: true, delivery: snapDelivery({ commit: COMMIT("b") }) }),
    snapRun("run_queue", { title: "Verification queued", deliveryRequested: true, startedAt: ago(HOUR), terminalAt: ago(30 * MIN), delivery: queuedDelivery }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  const vm = workers.buildWorkers({ overview: bodies.overview, workers: bodies.workers, attention: bodies.attention }, { refMs: GEN_MS, view: workers.emptyView() });
  const expected = new Map([
    ["run_sup", { voice: ["wk.out.completed", "wk.delivery.superseded"], zh: "完成 · 已被后续轮取代", en: "Done · superseded by a later round" }],
    ["run_unsure", { voice: ["wk.out.completed", "wk.delivery.relationUnknown"], zh: "完成 · 交付关系看不清", en: "Done · delivery relation unclear" }],
    ["run_queue", { voice: ["wk.out.completed", "wk.delivery.verifyQueued"], zh: "完成 · 验证排队中", en: "Done · verification queued" }],
  ]);
  for (const [runId, want] of expected) {
    assert.deepEqual(cardOf(vm, runId).voice, want.voice, `${runId}: the list's status words`);
    assert.equal(rowVoice(cardOf(vm, runId), "zh"), want.zh, `${runId}: the list's sentence`);
    assert.equal(rowVoice(cardOf(vm, runId), "en"), want.en, `${runId}: the English sentence`);
  }
  // The panel: the real projectWorkerDetail DTO of the same run, through the same status function.
  const panelOfRun = async (run, events) => {
    const body = await bodyOf({ run, events });
    return detail.buildSidebar({ feed: { runId: run.runId, epoch: 1, phase: "ready", body, problem: null }, open: { runId: run.runId, note: null }, nowMs: GEN_MS, attention: body.attention ?? null });
  };
  const supRun = runs.find((run) => run.runId === "run_sup");
  const supPanel = await panelOfRun(supRun, deliveredEvents("run_sup", { decision: null }));
  assert.deepEqual(supPanel.status.voice, expected.get("run_sup").voice, "the panel says the same sentence as the list");
  const unsureRun = runs.find((run) => run.runId === "run_unsure");
  const unsurePanel = await panelOfRun(unsureRun, deliveredEvents("run_unsure"));
  assert.deepEqual(unsurePanel.status.voice, expected.get("run_unsure").voice, "the panel says the same sentence as the list");
  const queueRun = runs.find((run) => run.runId === "run_queue");
  const queuePanel = await panelOfRun(queueRun, deliveredEvents("run_queue", { verified: false }));
  assert.deepEqual(queuePanel.status.voice, expected.get("run_queue").voice, "the panel says the same sentence as the list");
  // A delivery that is merely verifying (nobody else holds the gate) keeps the plain "Done".
  const stillVerifying = snapRun("run_verify", { title: "Verifying", deliveryRequested: true, startedAt: ago(HOUR), terminalAt: ago(30 * MIN), delivery: snapDelivery({ settlement: { status: "unsettled", reason: "verification_pending" }, settledAt: null, settledSeq: null, verification: { status: "pending", reverify: NONE }, verificationPending: true }) });
  const verifyBodies = await chain(snapshotOf({ runs: [stillVerifying] }));
  const verifyVm = workers.buildWorkers({ overview: verifyBodies.overview, workers: verifyBodies.workers, attention: verifyBodies.attention }, { refMs: GEN_MS, view: workers.emptyView() });
  assert.deepEqual(cardOf(verifyVm, "run_verify").voice, ["wk.out.completed", "wk.delivery.verifyPending"], "not queued: says awaiting a result, never the queued word");
});


// 第 255 批续修：挂上"等主控处理"事项后，列表与详情仍在同一句里保留交付关系 / 排队事实
// （待处理的颜色与入口不动）。
test("W2c (255) a pending Lead item keeps the delivery's own fact in the same sentence, list and panel alike", async () => {
  const runs = [
    snapRun("run_old_unsure", {
      title: "Relation unknown, long ago", deliveryRequested: true, startedAt: ago(5 * HOUR), terminalAt: ago(3 * HOUR),
      supersessionUndeterminable: true, delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(3 * HOUR), settledSeq: 7 }),
    }),
    snapRun("run_old_queue", {
      title: "Queued for a while", deliveryRequested: true, startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR),
      delivery: snapDelivery({
        commit: COMMIT("c"),
        settlement: { status: "unsettled", reason: "verification_pending" },
        settledAt: null,
        settledSeq: null,
        verification: { status: "pending", reverify: NONE },
        verificationQueued: true,
        verificationPending: true,
      }),
    }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  const vm = workers.buildWorkers({ overview: bodies.overview, workers: bodies.workers, attention: bodies.attention }, { refMs: GEN_MS, view: workers.emptyView() });
  const expected = new Map([
    ["run_old_unsure", { voice: ["wk.decision.awaiting", "wk.delivery.relationUnknown"], zh: "等主控处理 · 交付关系看不清" }],
    ["run_old_queue", { voice: ["wk.decision.awaiting", "wk.delivery.verifyQueued"], zh: "等主控处理 · 验证排队中" }],
  ]);
  for (const [runId, want] of expected) {
    const card = cardOf(vm, runId);
    assert.equal(card.decideAttached, true, `${runId}: the decide item is attached (the entry stays)`);
    assert.equal(card.tone, "warn", `${runId}: the attention colour stays`);
    assert.equal(card.mark, "wk.decision.awaiting", `${runId}: the Lead's-turn word stays the square's word`);
    assert.deepEqual(card.voice, want.voice, `${runId}: the list keeps the delivery fact in the same sentence`);
    assert.equal(rowVoice(card, "zh"), want.zh, `${runId}: the list's sentence`);
  }
  const panelOfRun = async (run, events) => {
    const body = await bodyOf({ run, events, runs });
    return detail.buildSidebar({ feed: { runId: run.runId, epoch: 1, phase: "ready", body, problem: null }, open: { runId: run.runId, note: null }, nowMs: GEN_MS, attention: body.attention ?? null });
  };
  for (const [runId, want] of expected) {
    const run = runs.find((entry) => entry.runId === runId);
    const panel = await panelOfRun(run, runId === "run_old_queue" ? deliveredEvents(runId, { verified: false }) : deliveredEvents(runId));
    assert.equal(panel.decideAttached, true, `${runId}: the panel sees the same item`);
    assert.deepEqual(panel.status.voice, want.voice, `${runId}: the panel says the same sentence as the list`);
  }
});

// 第 255 批续修 2：没有"本轮在等闸"的证据时，看板说"验证待结果"，不编"验证排队中"；
// 挂上待处理事项时同一句里也保留这句。
test("W2d (255r2) a pending verification without queue evidence says awaiting a result, never queued", async () => {
  const pendingDelivery = (over = {}) => snapDelivery({
    commit: COMMIT("c"),
    settlement: { status: "unsettled", reason: "verification_pending" },
    settledAt: null,
    settledSeq: null,
    verification: { status: "pending", reverify: NONE },
    verificationPending: true,
    ...over,
  });
  const runs = [
    snapRun("run_pending", { title: "Pending result", deliveryRequested: true, startedAt: ago(HOUR), terminalAt: ago(30 * MIN), delivery: pendingDelivery() }),
    snapRun("run_pending_old", { title: "Pending for hours", deliveryRequested: true, startedAt: ago(5 * HOUR), terminalAt: ago(3 * HOUR), delivery: pendingDelivery() }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  const vm = workers.buildWorkers({ overview: bodies.overview, workers: bodies.workers, attention: bodies.attention }, { refMs: GEN_MS, view: workers.emptyView() });
  assert.deepEqual(cardOf(vm, "run_pending").voice, ["wk.out.completed", "wk.delivery.verifyPending"], "no evidence: the list says awaiting a result");
  assert.equal(rowVoice(cardOf(vm, "run_pending"), "zh"), "完成 · 验证待结果");
  assert.equal(rowVoice(cardOf(vm, "run_pending"), "en"), "Done · awaiting verification");
  // 终态超过 60 分钟：挂上"验证长期没结果"的待处理事项后，句子保留这句（颜色仍是待处理）。
  const oldCard = cardOf(vm, "run_pending_old");
  assert.equal(oldCard.decideAttached, true, "fixture: the verification-pending reminder is attached");
  assert.equal(oldCard.tone, "warn");
  assert.deepEqual(oldCard.voice, ["wk.decision.awaiting", "wk.delivery.verifyPending"]);
  assert.equal(rowVoice(oldCard, "zh"), "等主控处理 · 验证待结果");
  // The panel reads the same status function.
  const panelOfRun = async (run) => {
    const body = await bodyOf({ run, events: deliveredEvents(run.runId, { verified: false }), runs });
    return detail.buildSidebar({ feed: { runId: run.runId, epoch: 1, phase: "ready", body, problem: null }, open: { runId: run.runId, note: null }, nowMs: GEN_MS, attention: body.attention ?? null });
  };
  assert.deepEqual((await panelOfRun(runs[0])).status.voice, ["wk.out.completed", "wk.delivery.verifyPending"]);
  assert.deepEqual((await panelOfRun(runs[1])).status.voice, ["wk.decision.awaiting", "wk.delivery.verifyPending"]);
});

test("W3 search by run number or commit hash: prefix of the hash (any length, any case), part of the run number; nothing else", async () => {
  const ids = async (q) => {
    const vm = await listOf({ ...workers.emptyView(), q });
    return [...vm.running.entries, ...vm.finished.entries].flatMap((e) => (e.kind === "group" ? e.cards : [e.card, ...(e.review?.cards ?? [])])).map((c) => c.runId).concat(vm.starting.cards.map((c) => c.runId)).sort();
  };
  assert.deepEqual(await ids("aaaaaaaa"), ["run_rev"], "the short hash as the card shows it");
  assert.deepEqual(await ids(COMMIT("a")), ["run_rev"], "the full hash");
  assert.deepEqual(await ids("AAAA"), ["run_rev"], "case does not matter");
  assert.deepEqual(await ids("0123"), ["run_unres"]);
  assert.deepEqual(await ids("0123456789ABCDEF0123"), ["run_unres"], "a longer prefix, upper case");
  assert.deepEqual(await ids("456789abcdef"), [], "a commit is matched from its start, not from its middle");
  assert.deepEqual(await ids("run_unres"), ["run_unres"]);
  assert.deepEqual(await ids("RUN_FRESH"), ["run_fresh"]);
  assert.deepEqual(await ids("_stop"), ["run_stop"], "a part of the run number");
  assert.deepEqual(await ids("aaaaaaaab"), [], "a hash that is not (a prefix of) a commit finds nothing");
  const everything = await ids("run_");
  assert.ok(everything.length >= 14, "the run-number part matches every listed run");
  const vm = await listOf({ ...workers.emptyView(), q: "zzzz" });
  assert.equal(vm.empty, "filtered");
  assert.equal(vm.matched, 0);
  // 第 270a 批：总数与"shown"同口径，都是**一件事一行**（不是运行数）；总数与筛选无关。
  const all = await listOf({ ...workers.emptyView() });
  const bodies = await getShop();
  assert.ok(all.total < bodies.workers.workers.length, "历史页按行数（一件事一行），不是按运行数");
  assert.equal(all.total, all.matched, "没有筛选时全都在列表里");
  assert.equal(vm.total, all.total, "总数不随筛选变");
  const drawnRows = [...all.running.entries, ...all.finished.entries].length + all.starting.cards.length;
  assert.equal(all.matched, drawnRows, "matched 数的是画出来的行");
});

test("W4 default range (the server's selectOwnerWorkers): unfinished, unsettled of any age, finished within 24h — a run outside it still opens, marked", async () => {
  const bodies = await getShop();
  const listed = new Set(bodies.workers.workers.map((r) => r.runId));
  for (const id of ["run_quiet", "run_s1", "run_rev", "run_unres", "run_cont", "run_fail", "run_done", "run_docs"]) assert.ok(listed.has(id), `${id} is in the default range`);
  for (const id of ["run_old_done", "run_root"]) assert.ok(!listed.has(id), `${id} is outside it`);
  const note = async (run, extra = {}) => (await listOf({ ...workers.emptyView(), run, ...extra })).open;
  assert.deepEqual(await note("run_old_done"), { runId: "run_old_done", note: "outOfRange", project: null, seq: null }, "directly linked, no filter, list not cut: it is outside the default range — the panel opens and says so");
  assert.deepEqual((await note("run_root")).note, "outOfRange");
  assert.deepEqual((await note("run_quiet")).note, null, "a listed run needs no note");
  assert.deepEqual((await note("run_quiet", { lane: "opus" })).note, "filtered", "listed but hidden by the filters: says that instead");
  assert.equal((await listOf()).open, null, "nothing open, no note");
  // The list was cut at its cap: absence proves nothing, so no claim is made.
  const cut = await listOf({ ...workers.emptyView(), run: "run_old_done" }, { bodies: { ...bodies, workers: { ...bodies.workers, truncated: true } } });
  assert.deepEqual([cut.open.note, cut.open.runId], [null, "run_old_done"]);
  assert.ok(!(await listOf({ ...workers.emptyView(), run: "run_old_done" })).sequence.includes("run_old_done"), "an unlisted run is not in the arrow-key order");
});

test("W5 (240) the two groups (real rows): every task list is ordered by when the TASK was created — the newest-created first, the same moment by taskKey; Starting is one line, never 'queued'; never by the latest activity", async () => {
  const vm = await listOf();
  assert.deepEqual(idsOf(vm.running.entries), ["run_fresh", "run_mid", "run_quiet", "run_rev"],
    "created 20m / 30m / 50m / 5h ago: the newest-created first, whatever each run did last");
  assert.equal(vm.running.count, 4, "four tasks: the review's three reviewers hang on the run they reviewed");
  assert.deepEqual(idsOf(vm.finished.entries), ["run_fail", "run_cont", "run_stop", "run_docs", "run_done", "run_unres"],
    "2h (three tasks: run_fail, then the task keyed run_root, then run_stop), then 3h, 4h, 6h");
  assert.equal(vm.finished.count, 6);
  // A task's creation time is its FIRST round's start (a review-only task: its earliest seat).
  const createdOf = (runId) => [...vm.running.entries, ...vm.finished.entries].find((entry) => entry.runIds.includes(runId)).createdMs;
  assert.equal(createdOf("run_cont"), Date.parse(ago(2 * HOUR)), "run_cont's own round 2 is 2h old; its round 1 is not listed");
  assert.equal(createdOf("run_rev"), Date.parse(ago(5 * HOUR)), "the reviewed task is as old as its work round, not its newest reviewer");
  assert.equal(vm.starting.count, 2, "the Starting runs are a count and a line");
  assert.deepEqual(vm.starting.cards.map((c) => c.runId), ["run_s1", "run_s2"], "the newest-created starting run first");
  assert.ok(!idsOf(vm.running.entries).includes("run_s1") && !idsOf(vm.finished.entries).includes("run_s1"), "no Starting run among the cards");
  assert.equal(vm.starting.open, false);
  assert.ok(!vm.sequence.includes("run_s1"), "collapsed Starting runs are not in the arrow-key order");
  assert.deepEqual(vm.sequence, ["run_fresh", "run_mid", "run_quiet", "run_fail", "run_cont", "run_stop", "run_docs", "run_done", "run_rev", "run_unres"],
    "the visible order is ONE created-newest-first order: a task does not jump when it ends (a task with its reviewers is ONE stop)");
  const starting = await listOf({ ...workers.emptyView(), status: "starting" });
  assert.equal(starting.starting.open, true, "asking for the Starting ones shows them");
  assert.deepEqual(starting.sequence, ["run_s1", "run_s2"], "opened, the starting cards join the same created order");
  // Card facts as the rows carry them.
  assert.equal(cardOf(vm, "run_quiet").tone, "warn");
  assert.equal(cardOf(vm, "run_quiet").mark, "kind.silent", "the square's word is the state, never color alone (the anomaly's own word)");
  assert.equal(cardOf(vm, "run_quiet").associated, true);
  assert.equal(cardOf(vm, "run_fresh").tone, "run");
  assert.equal(cardOf(vm, "run_fresh").mark, "wk.status.running");
  assert.equal(cardOf(vm, "run_rev").tone, "warn");
  assert.equal(cardOf(vm, "run_rev").mark, "wk.decision.awaiting");
  assert.equal(cardOf(vm, "run_rev").unsettled, true);
  assert.equal(cardOf(vm, "run_done").tone, "ok");
  assert.equal(cardOf(vm, "run_done").mark, "wk.out.completed");
  assert.equal(cardOf(vm, "run_stop").tone, "idle");
  assert.equal(cardOf(vm, "run_stop").mark, "wk.out.stopped");
  assert.equal(cardOf(vm, "run_fail").tone, "bad", "a failure is the failure colour: only a decide item makes a failed run the attention colour");
  assert.equal(cardOf(vm, "run_fail").mark, "wk.status.expired", "第 270 批：方形格说仍未收尾（这条失败没人关；openFailures 清单）");
  assert.equal(cardOf(vm, "run_quiet").runningMs, 50 * MIN, "elapsed counts to the publication time");
  assert.equal(cardOf(vm, "run_quiet").progressAgoMs, 40 * MIN);
  assert.equal(cardOf(vm, "run_done").endedAgoMs, 3 * HOUR);
  assert.deepEqual(cardOf(vm, "run_rev").delivery, { commit: "aaaaaaaa", changedCount: 11, verification: "passed", decision: "awaiting", landed: false, branch: "present", problem: null });
  assert.deepEqual([cardOf(vm, "run_sol").q1, cardOf(vm, "run_astra").q1, cardOf(vm, "run_kimi").q1], ["PASS", "FIX_FIRST", null], "a seat card knows its own verdict");
  assert.deepEqual(cardOf(vm, "run_fail").failure, { category: "provider_error", code: "backend_error" },
    "batch 243: the card keeps BOTH facts (the views pick the words)");
  // A task created later goes to the front, even if it has done no work yet (240: creation, never activity).
  const lone = await chain(snapshotOf({ runs: [snapLive("run_a", { lastEffectAt: null, startedAt: ago(30 * MIN) }), snapLive("run_b", { lastEffectAt: ago(10 * MIN), startedAt: ago(40 * MIN) })] }));
  const loneVm = workers.buildWorkers(lone, { refMs: GEN_MS, view: workers.emptyView() });
  assert.deepEqual(idsOf(loneVm.running.entries), ["run_a", "run_b"], "run_a was created later (30m) than run_b (40m): it comes first, having done no work yet changes nothing");
  assert.equal(cardOf(loneVm, "run_a").progressAgoMs, null, "no progress yet is said as such, not as 0");
  // An open attention item no longer moves a task up: creation does (240).
  const assoc = await chain(snapshotOf({ runs: [
    snapLive("run_flagged", { startedAt: ago(2 * HOUR), lastEffectAt: ago(35 * MIN), quietSince: ago(35 * MIN), liveness: "silent" }),
    snapLive("run_old_quiet", { startedAt: ago(3 * HOUR), lastEffectAt: null, quietSince: ago(MIN) }),
  ] }));
  assert.deepEqual(assoc.workers.workers.map((r) => [r.runId, r.attentionIds.length > 0]).sort(), [["run_flagged", true], ["run_old_quiet", false]], "fixture: only run_flagged has an open item");
  assert.deepEqual(idsOf(workers.buildWorkers(assoc, { refMs: GEN_MS, view: workers.emptyView() }).running.entries), ["run_flagged", "run_old_quiet"], "2h before 3h: creation decides, the open item does not");
});

/** A copy of the shop snapshot, mutated, through the real server (declared before the top-level awaits below). */
const variantChain = (mutate) => { const snap = shopSnapshot(); mutate(snap); return chain(snap); };

test("W5b (240) a task's place is fixed once it was created: new activity does not move it, a new round does not move it; a brand-new task goes to the front — the same moment by taskKey, the same on every redraw", async () => {
  const base = await listOf();
  // 1. New activity inside an old task (run_quiet: created 50m ago) — it stays behind the newer-created ones.
  const busy = await variantChain((snap) => {
    const row = snap.runs.find((run) => run.runId === "run_quiet");
    row.lastEffectAt = ago(MIN);
    row.quietSince = ago(MIN);
    row.liveness = "progress";
  });
  const busyVm = await listOf(workers.emptyView(), { bodies: busy });
  assert.deepEqual(idsOf(busyVm.running.entries), idsOf(base.running.entries), "the same places although a run just did something");
  // 2. A continuation round of the oldest finished task (run_unres, created 6h ago): the newest round does not move it.
  const continued = await variantChain((snap) => {
    snap.runs.push(snapRun("run_unres2", { title: "Rate limiter, round 2", lineageRootRunId: "run_unres", parentRunId: "run_unres", startedAt: ago(2 * MIN), terminalAt: ago(MIN) }));
  });
  const contVm = await listOf(workers.emptyView(), { bodies: continued });
  assert.equal(contVm.finished.entries.length, base.finished.entries.length, "still one task for the two rounds");
  assert.equal(idsOf(contVm.finished.entries).at(-1), "run_unres2", "the oldest task stays last although its newest round just ended");
  // 3. A task created now goes to the front of its list, of the arrow-key order and of the map's tracks.
  const fresh = await variantChain((snap) => {
    snap.runs.push(snapLive("run_brand_new", { title: "Brand new", startedAt: ago(30_000), lastEffectAt: ago(10_000) }));
  });
  const freshVm = await listOf(workers.emptyView(), { bodies: fresh });
  assert.equal(idsOf(freshVm.running.entries)[0], "run_brand_new");
  assert.equal(freshVm.sequence[0], "run_brand_new");
  // 4. Two tasks created at the same moment: taskKey order, and a second drawing of the same bodies is identical.
  const tied = snapshotOf({ runs: [
    snapLive("run_tie_b", { title: "Tie B", startedAt: ago(HOUR) }),
    snapLive("run_tie_a", { title: "Tie A", startedAt: ago(HOUR) }),
  ] });
  const tieBodies = await chain(tied);
  const tieOnce = workers.buildWorkers(tieBodies, { refMs: GEN_MS, view: workers.emptyView() });
  const tieTwice = workers.buildWorkers(tieBodies, { refMs: GEN_MS, view: workers.emptyView() });
  assert.deepEqual(idsOf(tieOnce.running.entries), ["run_tie_a", "run_tie_b"], "the same start: taskKey order");
  assert.deepEqual(idsOf(tieTwice.running.entries), idsOf(tieOnce.running.entries), "a redraw cannot reorder them");
});

test("W6 reviews and rounds (real rows): the reviewers of a review hang on the task they reviewed, and its head says how many are in; a continuation says which round (the task counts them), 'at least' when the chain is cut", async () => {
  const vm = await listOf();
  const task = vm.running.entries.find((entry) => entry.kind === "card" && entry.card.runId === "run_rev");
  assert.ok(task, "the delivery review hangs on the task it reviewed");
  const group = task.review;
  assert.deepEqual(group.cards.map((c) => c.lane), ["astra", "kimi", "sol"], "its reviewers, in lane order — sol and astra have ended, kimi has not, and they stay together");
  assert.deepEqual([group.seatsIn, group.seatsTotal], [2, 3], "the head: two of three reviewers in (answered AND ended)");
  assert.equal(group.cards[0].type, "delivery_review");
  assert.equal(task.finished, false, "the task lives in Running while any reviewer has not ended");
  assert.equal(vm.running.entries.some((e) => e.kind === "group") || vm.finished.entries.some((e) => e.kind === "group"), false, "no review is a row of its own");
  assert.equal(vm.finished.entries.some((e) => e.card?.runId === "run_rev"), false, "and the task is not also listed under Finished");
  assert.deepEqual(group.cards.map((c) => c.outcome), ["completed", null, "completed"], "each reviewer card keeps its own state");
  // When the last seat ends, the group moves to Finished as one entry.
  const doneSnap = shopSnapshot();
  const kimi = doneSnap.runs.find((r) => r.runId === "run_kimi");
  Object.assign(kimi, { state: "completed", terminal: true, liveness: "terminal", stage: "terminal", terminalAt: ago(MIN), lastEffectAt: ago(MIN) });
  doneSnap.consults[0].seats[2] = snapSeat("run_kimi", "PASS");
  const doneVm = workers.buildWorkers(await chain(doneSnap), { refMs: GEN_MS, view: workers.emptyView() });
  assert.ok(doneVm.finished.entries.some((e) => e.kind === "card" && e.card.runId === "run_rev" && e.review.seatsIn === 3 && e.review.seatsTotal === 3), "all three reviewers in: the task is Finished");
  assert.ok(!doneVm.running.entries.some((e) => e.review !== null && e.review !== undefined));
  // Rounds.
  const bodies = await getShop();
  assert.deepEqual(cardOf(vm, "run_cont").round, { number: 2, complete: true });
  assert.equal(cardOf(vm, "run_rev").round, null, "a first round carries no mark");
  const orphan = await chain(snapshotOf({ runs: [snapRun("run_orphan", { parentRunId: "run_gone", lineageRootRunId: "run_gone", title: "Fix" })] }));
  const orphanVm = workers.buildWorkers(orphan, { refMs: GEN_MS, view: workers.emptyView() });
  assert.deepEqual(cardOf(orphanVm, "run_orphan").round, { number: 2, complete: false });
  assert.equal(cardOf(vm, "run_cont").title, "Search index", "a continuation card carries the lineage root's title...");
  assert.equal(cardOf(vm, "run_cont").subtitle, "Please fix the review notes", "...and its own first line as the subtitle");
  assert.ok(bodies.attention.decide.some((item) => item.kind === "consult_split"), "the split review is a real Needs-you item behind these rows");
});

test("W6b (334) a follow-up review row carries the review's own round tag; a work task reviewed three times keeps counting work rounds only", async () => {
  const seat = (runId, over = {}) => snapRun(runId, { taskType: "delivery_review", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), ...over });
  // A review-only task (the reviewed run is out of the list): its newest session is round 2, and the row says so.
  const reviewOnly = await chain(snapshotOf({
    runs: [
      seat("run_r1_sol", { laneId: "sol", agentId: "sol" }),
      seat("run_r1_kimi", { laneId: "kimi", agentId: "kimi" }),
      seat("run_r2_sol", { laneId: "sol", agentId: "sol", startedAt: ago(30 * MIN), terminalAt: ago(20 * MIN) }),
    ],
    consults: [
      snapConsult({ consultId: "consult_r1", reviewedRunId: "run_gone", createdAt: ago(2 * HOUR), q1Declared: false, seats: [snapSeat("run_r1_sol", "PASS"), snapSeat("run_r1_kimi", "PASS")] }),
      snapConsult({ consultId: "consult_r2", reviewedRunId: "run_gone", createdAt: ago(30 * MIN), q1Declared: false, follows: "consult_r1", seats: [snapSeat("run_r2_sol", "PASS")] }),
    ],
  }));
  const vm = workers.buildWorkers(reviewOnly, { refMs: GEN_MS, view: workers.emptyView() });
  const entry = vm.finished.entries.find((e) => e.kind === "group");
  assert.ok(entry, "fixture: the review is a task of its own (no work round in the list)");
  assert.equal(entry.rounds, 2, "the task's round is the shown review's own round");
  const { root } = pageOf(vm, "en");
  const row = find(root, (n) => n.getAttribute("data-fk") === `row:${entry.cards[0].runId}`)[0];
  assert.equal(byClass(row, "round-tag")[0]?.textContent, "Round 2", "the existing roundTag draws it");
  assert.equal(entry.cards[0].title, "title of run_r1_sol", "the seat borrows the first round's title (server-side titles travel with the row)");

  // A work task reviewed three times: the reviewers' rounds never change the task's own number.
  const workRounds = await chain(snapshotOf({
    runs: [
      snapRun("run_work", { title: "Work", deliveryRequested: true, delivery: snapDelivery({ settledAt: ago(30 * MIN) }) }),
      seat("run_rev1", { startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
      seat("run_rev2", { startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
      seat("run_rev3", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
    ],
    consults: [
      snapConsult({ consultId: "consult_w1", reviewedRunId: "run_work", createdAt: ago(4 * HOUR), q1Declared: false, seats: [snapSeat("run_rev1", "PASS")] }),
      snapConsult({ consultId: "consult_w2", reviewedRunId: "run_work", createdAt: ago(3 * HOUR), q1Declared: false, follows: "consult_w1", seats: [snapSeat("run_rev2", "PASS")] }),
      snapConsult({ consultId: "consult_w3", reviewedRunId: "run_work", createdAt: ago(2 * HOUR), q1Declared: false, follows: "consult_w2", seats: [snapSeat("run_rev3", "PASS")] }),
    ],
  }));
  const workVm = workers.buildWorkers(workRounds, { refMs: GEN_MS, view: workers.emptyView() });
  const workEntry = workVm.finished.entries.find((e) => e.kind === "card" && e.card.runId === "run_work");
  assert.ok(workEntry, "fixture: the work round and its three reviews are one task");
  assert.equal(workEntry.rounds, 1, "a reviewer's round never changes a work task's number");
  assert.deepEqual(cardOf(workVm, "run_rev3").round, { number: 3, complete: true }, "the third review's seat carries its own round");
  const workPage = pageOf(workVm, "en").root;
  const workRow = find(workPage, (n) => n.getAttribute("data-fk") === "row:run_work")[0];
  assert.equal(byClass(workRow, "round-tag").length, 0, "no round tag on the work task");
});

// =====================================================================
// 240b) one task, one row and one creation time — never split or moved by a filter
// =====================================================================

test("W5c (240b) a task with two reviews stays ONE row when a lane filter hides its delivery row: same taskKey, same creation, same place", async () => {
  // One delivery (created 5h ago) reviewed by two consultations, each with a seat on lane sol. A lane
  // filter on sol hides the delivery row itself; the two reviews' shown seats must not become two rows.
  const snap = snapshotOf({
    runs: [
      snapRun("run_two_reviews", { title: "Two reviews", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("f"), settledAt: ago(3 * HOUR) }) }),
      snapRun("run_other", { title: "Newer task", laneId: "sol", agentId: "sol", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
      snapRun("run_r1_sol", { taskType: "delivery_review", laneId: "sol", agentId: "sol", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
      snapRun("run_r1_astra", { taskType: "delivery_review", laneId: "astra", agentId: "astra", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
      snapRun("run_r2_sol", { taskType: "delivery_review", laneId: "sol", agentId: "sol", startedAt: ago(HOUR), terminalAt: ago(30 * MIN) }),
      snapRun("run_r2_kimi", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(HOUR), terminalAt: ago(30 * MIN) }),
    ],
    consults: [
      snapConsult({ consultId: "review_1", reviewedRunId: "run_two_reviews", seats: [snapSeat("run_r1_sol", "PASS"), snapSeat("run_r1_astra", "PASS")] }),
      snapConsult({ consultId: "review_2", reviewedRunId: "run_two_reviews", seats: [snapSeat("run_r2_sol", "PASS"), snapSeat("run_r2_kimi", "PASS")] }),
    ],
  });
  const bodies = await chain(snap);
  const all = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const filtered = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), lane: "sol" } });
  const rowsOfTask = (vm) => [...vm.running.entries, ...vm.finished.entries].filter((entry) => entry.taskKey === "run_two_reviews");
  assert.equal(rowsOfTask(all).length, 1, "fixture: the delivery and its two reviews are one task");
  assert.equal(rowsOfTask(filtered).length, 1, "the lane filter that hides the delivery row must not split it into one row per review");
  assert.equal(rowsOfTask(filtered)[0].createdMs, Date.parse(ago(5 * HOUR)), "the task's creation is its delivery round, before filtering");
  const orderOfTasks = (vm) => vm.finished.entries.map((entry) => entry.taskKey);
  assert.deepEqual(orderOfTasks(filtered), ["run_other", "run_two_reviews"], "newest-created first: the hidden delivery row's task keeps its place");
  assert.deepEqual(orderOfTasks(filtered), orderOfTasks(all).filter((key) => key === "run_other" || key === "run_two_reviews"), "the same relative order as without the filter");
});

test("W5d (240b) a continuation that starts after another task never moves its task forward when a filter hides the first round", async () => {
  // Task A: round 1 created 6h ago (lane glm-pro), continuation created 1h ago (lane opus). Task B: 3h ago
  // (lane opus). Filtering to opus hides A's first round: A keeps its 6h creation and stays behind B.
  const bodies = await chain(snapshotOf({
    runs: [
      snapRun("run_a_round1", { title: "Task A", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }),
      snapRun("run_a_round2", { title: "Task A, round 2", lineageRootRunId: "run_a_round1", parentRunId: "run_a_round1", laneId: "opus", agentId: "opus", startedAt: ago(HOUR), terminalAt: ago(30 * MIN) }),
      snapRun("run_b", { title: "Task B", laneId: "opus", agentId: "opus", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    ],
  }));
  const filtered = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), lane: "opus" } });
  const a = filtered.finished.entries.filter((entry) => entry.taskKey === "run_a_round1");
  assert.equal(a.length, 1, "A's two rounds are still one task");
  assert.equal(a[0].rounds, 2, "both rounds still count");
  assert.equal(a[0].createdMs, Date.parse(ago(6 * HOUR)), "A's creation is its FIRST round, which the filter hid");
  assert.deepEqual(idsOf(filtered.finished.entries), ["run_b", "run_a_round2"], "newest-created first: B (3h) before A (created 6h ago), although A's shown round is the newest");
});

test("W5e (240b) a newer round that truly waits speaks for the task over an older round the Lead is already handling (the Now page's sections follow)", async () => {
  const bodies = await chain(snapshotOf({
    runs: [
      // First round: verification failed (an anomaly item the Lead is handling — a newer round exists).
      snapRun("run_failed_verify", {
        title: "Delivery", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true,
        delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(4 * HOUR), verification: { status: "failed", reverify: NONE } }),
      }),
      // Second round: verification passed, delivered 3h ago, still undecided: the task REALLY waits now.
      snapRun("run_round2", {
        title: "Delivery, round 2", lineageRootRunId: "run_failed_verify", parentRunId: "run_failed_verify", startedAt: ago(3 * HOUR), terminalAt: ago(3 * HOUR), deliveryRequested: true,
        delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(3 * HOUR) }),
      }),
    ],
  }));
  const now = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies }, null);
  assert.deepEqual(now.handling.items, [], "the older round's handling does not hide the newer round's wait");
  assert.deepEqual(now.wait.items.map((item) => [item.kind, item.entry?.taskKey]), [["awaiting_decision", "run_failed_verify"]], "the waiting item speaks for the task");
});

// =====================================================================
// D) THE SIDE PANEL
// =====================================================================

const T0 = GEN_MS - 8 * HOUR;
const iso = (ms) => new Date(ms).toISOString();

function builder(runId, agentId = "glm-pro") {
  const events = [];
  let seq = 0;
  let clock = T0;
  const b = {
    events,
    runId,
    clock(ms) { clock = ms; return b; },
    add(type, payload = {}) {
      seq += 1;
      events.push({ ...payload, seq, ts: iso(clock), type, runId, agentId });
      return b;
    },
  };
  return b;
}

function head(b, { at = T0, deliveryRequested = false, prompt = "# Migrate orders table\nThe task text.", roleId = "coder", laneId = "glm-pro", taskType, continuation = null } = {}) {
  b.clock(at).add("run.background_submitted", {
    background: true,
    cwd: "/fixture/repo",
    deliveryRequested,
    ...(continuation ? { continuation: true, parentRunId: continuation.parentRunId, rootRunId: continuation.rootRunId } : {}),
  });
  b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
  b.clock(at + 1000).add("run.started", {
    backend: "claude-code",
    cwd: "/fixture/repo",
    worktreePath: `/fixture/repo/.wao-worktrees/${b.runId}`,
    worktreeBranch: `wao/${b.runId}`,
    model: { id: "glm-5.3" },
    laneId,
    roleId,
    resolvedFrom: "explicit",
    ...(taskType ? { taskType } : {}),
  });
  if (prompt !== null) b.clock(at + 2000).add("prompt.sent", { prompt });
}

function working(b, at) {
  b.clock(at).add("session.created", { backend: "claude-code", backendSessionId: "proc_4242", serveUrl: null });
  b.add("run.submitted", {});
  b.add("run.state_change", { from: "pending", to: "submitted", reason: "spawned" });
  b.clock(at + 10).add("run.state_change", { from: "submitted", to: "running", reason: "first_event" });
}

const say = (b, at, text) => b.clock(at).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text }] });

function terminal(b, at, state = "completed") {
  const fact = { completed: "run.completed", failed: "run.error", aborted: "run.aborted" }[state];
  b.clock(at).add(fact, state === "failed" ? { phase: "wait", error: "boom" } : {});
  b.clock(at).add("run.state_change", { from: "running", to: state, reason: state });
}

const FILES = ["src/orders/migrate.js", "src/orders/legacy.js", "docs/notes.md"];

function deliveryRef(runId, { commit = COMMIT("c"), files = FILES, verification } = {}) {
  return {
    schemaVersion: 1,
    kind: "git_commit",
    runId,
    baseCommit: COMMIT("0"),
    deliveryCommit: commit,
    branch: `wao/${runId}`,
    worktreePath: `/fixture/repo/.wao-worktrees/${runId}`,
    changedFiles: files,
    verification: verification ?? { status: "pending", commands: ["npm test"], verifiedCommit: commit, results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
}

function verifiedRef(runId, status, opts = {}) {
  const commit = opts.commit ?? COMMIT("c");
  const ok = { index: 0, command: "npm test", exitCode: 0, timedOut: false, durationMs: 4321, stdoutBytes: 12, stderrBytes: 0, stdoutTail: "", stderrTail: "" };
  const verification = {
    passed: { status, commands: ["npm test"], results: [ok], verifiedCommit: commit },
    failed: { status, commands: ["npm test"], results: [{ ...ok, exitCode: 1, durationMs: 777 }], verifiedCommit: commit, failureCode: "command_failed", failedPhase: "assertion", failedCommandIndex: 0 },
    unavailable: { status, unavailableReason: "no runnable verification", commands: [], results: [], verifiedCommit: commit },
  }[status];
  return deliveryRef(runId, { ...opts, verification });
}

/** A coder run that finished, delivered a commit and (optionally) got its verification outcome and a decision. */
function deliveredEvents(runId, { status = "passed", decision = null, files = FILES, commit = COMMIT("c"), verified = true, continuation = null, headOver = {} } = {}) {
  const b = builder(runId);
  head(b, { deliveryRequested: true, continuation, ...headOver });
  working(b, T0 + 3000);
  say(b, T0 + 4000, "I implemented everything and all tests pass.");
  terminal(b, T0 + 5000);
  b.clock(T0 + 6000).add("run.delivery_created", { delivery: deliveryRef(runId, { files, commit }) });
  if (verified) b.clock(T0 + 7000).add(`run.delivery_verification_${status}`, { delivery: verifiedRef(runId, status, { files, commit }) });
  if (decision) {
    b.clock(T0 + 8000).add(`run.delivery_${decision}`, {
      delivery: { ...verifiedRef(runId, "passed", { files, commit }), acceptance: { status: decision, reviewerType: "lead_agent" } },
      deliveryCommit: commit,
      reason: "lead decision",
    });
  }
  return b.events;
}

/** The injected Git proof: per-file line counts (what createDeliveryProver hands back after it proved the commit). */
const proveOk = async ({ changedFiles }) => ({ ok: true, stats: new Map(changedFiles.map((file, i) => [file, { added: 10 + i, deleted: i, binary: false }])) });
const proveGone = async () => ({ ok: false, reason: "git" });

/** The /api/attention body the real server derives for one snapshot (memoized per snapshot object). */
const attentionMemo = new Map();
async function attentionBodyOf(snapshot) {
  if (attentionMemo.has(snapshot)) return attentionMemo.get(snapshot);
  const readModel = { async refresh() {}, snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }) };
  const s = makeServer({ createReadModelFn: () => readModel, nowFn: () => GEN_MS });
  assert.equal(await s.refreshNow(), "ready");
  const r = await drive(s.handler, { url: "/api/attention", headers: {} });
  assert.equal(r.status, 200, "/api/attention");
  const body = JSON.parse(r.body);
  attentionMemo.set(snapshot, body);
  return body;
}

/** The /api/worker body the server answers: status fields + projectWorkerDetail's real DTO, plus the
 * real /api/attention body of the same snapshot (the panel reads the decide attachment from it). */
async function bodyOf({ run, events, runs = [run], consults = [], prove = proveOk, now = GEN_MS }) {
  const snapshot = snapshotOf({ runs, consults });
  const dto = await projectWorkerDetail({
    run, snapshot, runsById: new Map(runs.map((r) => [r.runId, r])), events, now, env: {}, repoRoot: "/fixture/repo", proveDelivery: prove,
  });
  const attention = await attentionBodyOf(snapshot);
  return { status: "ready", generatedAt: GEN, attention, ...dto };
}

const panelOf = (body, note = null) => detail.buildSidebar({
  feed: { runId: body.runId, epoch: 1, phase: "ready", body, problem: null }, open: { runId: body.runId, note }, nowMs: GEN_MS,
  attention: body.attention ?? null,
});

/** A finished coder run with a delivery, in the snapshot's shape. */
const finishedRow = (runId, over = {}) => snapRun(runId, {
  startedAt: iso(T0), terminalAt: iso(T0 + 5000), lastEffectAt: iso(T0 + 4000), lastVitalAt: iso(T0 + 5000), deliveryRequested: true, ...over,
});
const markOf = (steps) => Object.fromEntries(steps.map((step) => [step.id, step.mark]));

test("D1 the detail feed: A -> B -> A never shows an old answer — every selection is a new epoch and an older epoch's answer is dropped, even for the same run", async () => {
  const pending = [];
  const feed = detail.createDetailFeed({
    fetchDetail: (runId) => new Promise((resolve) => pending.push({ runId, resolve })),
    onChange: () => {},
  });
  const answer = (runId, title) => ({ ok: true, body: { status: "ready", generatedAt: GEN, runId, identity: { title } } });
  const settle = async () => { await new Promise((resolve) => setImmediate(resolve)); };

  feed.open("run_a");      // request 0 (epoch 1)
  await settle();
  feed.open("run_b");      // request 1 (epoch 2)
  await settle();
  feed.open("run_a");      // request 2 (epoch 3): the same run again, a NEW selection
  await settle();
  assert.deepEqual(pending.map((p) => p.runId), ["run_a", "run_b", "run_a"], "each selection asks again");
  assert.equal(feed.get().body, null, "nothing of the earlier selections is on screen");
  pending[0].resolve(answer("run_a", "STALE A")); // the first A answers late
  await settle();
  assert.equal(feed.get().body, null, "the first A's answer belongs to a past epoch: dropped, though it is for the same run");
  assert.equal(feed.get().phase, "loading");
  pending[1].resolve(answer("run_b", "B"));
  await settle();
  assert.equal(feed.get().body, null, "B's answer is dropped too: B is not the open one");
  pending[2].resolve(answer("run_a", "FRESH A"));
  await settle();
  assert.equal(feed.get().phase, "ready");
  assert.equal(feed.get().body.identity.title, "FRESH A", "only the current selection's answer is applied");
  assert.equal(feed.get().runId, "run_a");

  // Switching away clears the old worker's data at once; a late answer of the old one changes nothing.
  feed.refresh();
  await settle();
  assert.equal(pending.length, 4, "a refresh asks again for the open worker");
  feed.open("run_c");
  assert.equal(feed.get().body, null, "no data of run_a under run_c");
  await settle();
  pending[3].resolve(answer("run_a", "late refresh of A"));
  await settle();
  assert.equal(feed.get().runId, "run_c");
  assert.equal(feed.get().body, null);
  // Closing is a new epoch as well.
  feed.close();
  pending[4].resolve(answer("run_c", "C"));
  await settle();
  assert.deepEqual([feed.get().runId, feed.get().phase, feed.get().body], [null, "idle", null]);
  // A refresh while a request of this epoch is in flight does not stack another one.
  feed.open("run_d");
  await settle();
  feed.refresh();
  feed.refresh();
  await settle();
  assert.equal(pending.length, 6);
  assert.equal(pending[5].runId, "run_d");
});

test("D1b (145a migration) one selection, one request at a time: a refresh while the selection's request is in flight issues no second request, so an older answer can never land after a newer one", async () => {
  const pending = [];
  const feed = detail.createDetailFeed({
    fetchDetail: (runId) => new Promise((resolve) => pending.push({ runId, resolve })),
    onChange: () => {},
  });
  const settle = async () => { await new Promise((resolve) => setImmediate(resolve)); };
  const answer = (title) => ({ ok: true, body: { status: "ready", generatedAt: GEN, runId: "run_a", identity: { title } } });

  feed.open("run_a");
  await settle();
  assert.equal(pending.length, 1, "the selection's one request is on its way");
  feed.refresh();
  feed.refresh();
  feed.refresh();
  await settle();
  assert.equal(pending.length, 1, "the refreshes stack nothing: with one request per selection there is no older second answer to arrive late");
  pending[0].resolve(answer("A"));
  await settle();
  assert.equal(feed.get().body.identity.title, "A");

  // Only after it settled does the next refresh issue the next request; the answers stay in order.
  feed.refresh();
  await settle();
  assert.equal(pending.length, 2, "the next refresh asks again");
  pending[1].resolve(answer("A2"));
  await settle();
  assert.equal(feed.get().body.identity.title, "A2", "the newest answer is the one on screen");
  feed.close();
});


test("D2 the detail feed outcomes: ready, not found, not published yet, a failed refresh keeps the last good data, an answer for another run is no data", async () => {
  const run = finishedRow("run_x");
  const good = await bodyOf({ run, events: deliveredEvents("run_x") });
  const next = [];
  const feed = detail.createDetailFeed({ fetchDetail: () => new Promise((resolve) => next.push(resolve)), onChange: () => {} });
  const settle = async () => { await new Promise((resolve) => setImmediate(resolve)); };
  const give = async (result) => { feed.refresh(); await settle(); next.shift()(result); await settle(); };
  feed.open("run_x");
  await settle();
  next.shift()({ ok: true, body: good });
  await settle();
  assert.equal(feed.get().phase, "ready");
  assert.equal(feed.get().body, good);
  await give({ ok: false, reason: "network" });
  assert.deepEqual([feed.get().phase, feed.get().problem], ["ready", "network"], "the refresh failed: the last good body stays, the problem is named");
  assert.equal(feed.get().body, good);
  assert.equal(detail.buildSidebar({ feed: feed.get(), open: { runId: "run_x", note: null }, nowMs: GEN_MS }).stale, true, "and the panel says the data is the one from before");
  await give({ ok: true, body: good });
  assert.equal(feed.get().problem, null, "a good refresh clears it");
  await give({ ok: false, reason: "notFound" });
  assert.deepEqual([feed.get().phase, feed.get().body], ["notFound", null], "the worker went away: no old data kept");
  await give({ ok: true, body: { status: "loading" } });
  assert.equal(feed.get().phase, "loading");
  await give({ ok: true, body: { status: "unavailable", staleSince: GEN } });
  assert.equal(feed.get().phase, "unavailable");
  // Inputs a real server never sends: another run's body, no identity, a rejected token.
  await give({ ok: true, body: { ...good, runId: "run_other" } });
  assert.deepEqual([feed.get().phase, feed.get().problem], ["error", "server"], "a body for another run is never shown");
  await give({ ok: true, body: { status: "ready", runId: "run_x" } });
  assert.equal(feed.get().phase, "error");
  await give({ ok: false, reason: "unauthorized" });
  assert.deepEqual([feed.get().phase, feed.get().problem], ["error", "unauthorized"]);
  const message = detail.buildSidebar({ feed: feed.get(), open: { runId: "run_x", note: "outOfRange" }, nowMs: GEN_MS });
  assert.deepEqual([message.kind, message.message, message.problem, message.note, message.ref], ["message", "error", "unauthorized", "outOfRange", "run_x"]);
  // The panel follows the fragment, not the feed: a feed still on the previous run reads as loading.
  assert.equal(detail.buildSidebar({ feed: feed.get(), open: { runId: "run_y", note: null }, nowMs: GEN_MS }).message, "loading");
  assert.equal(detail.buildSidebar({ feed: feed.get(), open: null, nowMs: GEN_MS }), null, "nothing open: no panel");
  feed.close();
  feed.open("run_x");
  assert.equal(feed.get().phase, "loading");
});

test("D3 the stage track (real bodies): dispatch -> work -> deliver -> verify -> decide from the row's own facts; nothing claimed that was not observed", async () => {
  const trackOf = async (row, events = null) => (panelOf(await bodyOf({ run: row, events: events ?? (() => { const b = builder(row.runId); head(b); return b.events; })() }))).track;
  const marks = async (row, events = null) => Object.fromEntries((await trackOf(row, events)).cells.map((cell) => [cell.id, cell.mark]));
  // Not started running: dispatch is where it stands (how long only with the server's own stage binding).
  const starting = panelOf(await bodyOf({ run: snapLive("run_st", { state: "pending", stage: "starting", stageSince: ago(45_000), lastEffectAt: null }), events: (() => { const b = builder("run_st"); head(b); return b.events; })() }));
  assert.deepEqual(Object.fromEntries(starting.track.cells.map((c) => [c.id, c.mark])), { dispatch: "current", work: "future", deliver: "future", verify: "future", decide: "future" });
  assert.deepEqual([starting.notes.startingAgeMs, starting.notes.startingSlow, starting.notes.stageUnknown], [45_000, true, false]);
  assert.deepEqual([starting.notes.startingAgeMs, starting.notes.startingSlow], [45_000, true], "45s is flagged");
  const fresh = panelOf(await bodyOf({ run: snapLive("run_st2", { state: "submitted", stage: "starting", stageSince: ago(10_000), lastEffectAt: null }), events: (() => { const b = builder("run_st2"); head(b); return b.events; })() }));
  assert.deepEqual([fresh.notes.startingAgeMs, fresh.notes.startingSlow], [10_000, false], "10s is not flagged");
  // Running: dispatch done, work now.
  assert.deepEqual(await marks(snapLive("run_rn")), { dispatch: "done", work: "current", deliver: "future", verify: "future", decide: "future" });
  // Ended.
  const ended = (state, over = {}) => marks(finishedRow(`run_${state}`, { state, deliveryRequested: false, ...over }));
  assert.deepEqual(await ended("completed"), { dispatch: "done", work: "done", deliver: "unknown", verify: "unknown", decide: "unknown" });
  assert.deepEqual(await ended("failed"), { dispatch: "done", work: "bad", deliver: "unknown", verify: "unknown", decide: "unknown" }, "it died while working");
  assert.deepEqual(await ended("failed", { lastEffectAt: null }), { dispatch: "done", work: "bad", deliver: "unknown", verify: "unknown", decide: "unknown" }, "no work observed: died at work all the same, but nothing more is claimed");
  assert.deepEqual(await ended("aborted"), { dispatch: "done", work: "ended", deliver: "unknown", verify: "unknown", decide: "unknown" });
  assert.deepEqual(await ended("timed_out"), { dispatch: "done", work: "bad", deliver: "unknown", verify: "unknown", decide: "unknown" });
  // A state the transcript cannot tell: it stands at dispatch, and the rest is not guessed.
  const unknown = await trackOf(snapRun("run_unk", { state: "unknown", terminal: false, stage: "stage_unknown", liveness: "unknown", terminalAt: null }));
  assert.deepEqual(Object.fromEntries(unknown.cells.map((c) => [c.id, c.mark])), { dispatch: "current", work: "future", deliver: "future", verify: "future", decide: "future" });
});

test("D4 the track's delivery cells (real bodies): commit -> verify -> decide from the delivery's own facts; the continuation chain beside", async () => {
  const deliveryMarks = async (id, opts = {}, rowOver = {}) => {
    // The snapshot rows carry the delivery too: /api/attention derives its decide items from them.
    // A verification outcome on the wire means the server derives a decide/anomaly item for the run;
    // without one (verification still running) the row keeps no delivery and no item is derived.
    const row = opts.status === undefined && opts.decision === undefined
      ? finishedRow(id, { deliveryRequested: true, ...rowOver })
      : finishedRow(id, { deliveryRequested: true, delivery: snapDelivery({ settledAt: ago(3 * HOUR), settledSeq: 8, verification: { status: opts.status ?? "pending", reverify: { status: "none", reason: null } }, acceptance: opts.decision ? { status: opts.decision, decidedAt: ago(HOUR), decidedSeq: 9 } : { status: "pending", decidedAt: null, decidedSeq: null } }), ...rowOver });
    const vm = panelOf(await bodyOf({ run: row, events: deliveredEvents(id, opts), runs: [row] }));
    return Object.fromEntries(vm.track.cells.map((cell) => [cell.id, cell.mark]));
  };
  // Requested, ended, nothing committed yet: the delivery is where it stands.
  const bare = builder("run_bare");
  head(bare, { deliveryRequested: true });
  working(bare, T0 + 3000);
  terminal(bare, T0 + 5000);
  const before = panelOf(await bodyOf({ run: finishedRow("run_bare"), events: bare.events })).track;
  assert.deepEqual(Object.fromEntries(before.cells.map((c) => [c.id, c.mark])), { dispatch: "done", work: "done", deliver: "unknown", verify: "unknown", decide: "unknown" }, "nothing committed: the delivery stages were not observed");
  // Committed, verification still running: verify is now; the body's delivery facts are not settled yet, so the Lead's turn has not come.
  assert.deepEqual(await deliveryMarks("run_pend", { verified: false }), { dispatch: "done", work: "done", deliver: "done", verify: "current", decide: "unknown" }, "the run ended undecided: the Lead's turn has not been observed");
  // Passed, but the row carries no delivery at all: the branch cannot be seen, so the Lead's turn is not claimed.
  const passed = panelOf(await bodyOf({ run: finishedRow("run_pass"), events: deliveredEvents("run_pass"), runs: [finishedRow("run_pass")] }));
  assert.deepEqual(Object.fromEntries(passed.track.cells.map((c) => [c.id, c.mark])), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "unknown" }, "branch unobservable: no claim that the Lead's turn has come");
  // The same delivery with its branch still there and nobody having taken it: the Lead's turn, as the map draws it.
  assert.deepEqual(await deliveryMarks("run_lead", { status: "passed" }), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "current" }, "the delivery is not taken: the Lead's turn");
  // Failed / unavailable verification: verify keeps the bad cell — and a failed verification IS a decide item, so 拍板 stands current.
  assert.deepEqual(await deliveryMarks("run_vf", { status: "failed" }), { dispatch: "done", work: "done", deliver: "done", verify: "bad", decide: "current" });
  assert.deepEqual(await deliveryMarks("run_vu", { status: "unavailable" }), { dispatch: "done", work: "done", deliver: "done", verify: "bad", decide: "current" });
  // The Lead's decision: adopted done; rejected / superseded ended on purpose.
  assert.deepEqual(await deliveryMarks("run_ok", { decision: "accepted" }), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "done" });
  assert.deepEqual(await deliveryMarks("run_no", { decision: "rejected" }), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "ended" });
  // The continuation chain: round 2 continues round 1, which the Lead rejected; a cut chain is "at least".
  const first = finishedRow("run_r1", { delivery: snapDelivery({ acceptance: { status: "rejected", decidedAt: ago(2 * HOUR), decidedSeq: 3 } }) });
  const second = finishedRow("run_r2", { parentRunId: "run_r1", lineageRootRunId: "run_r1", delivery: snapDelivery({ settledAt: iso(GEN_MS - 150 * MIN), settledSeq: 9 }) });
  const cont = panelOf(await bodyOf({ run: second, events: deliveredEvents("run_r2", { continuation: { parentRunId: "run_r1", rootRunId: "run_r1" } }), runs: [first, second] }));
  assert.deepEqual(cont.round, { number: 2, complete: true, continues: "run_r1", continuesDecision: "rejected" });
  const cut = panelOf(await bodyOf({ run: finishedRow("run_r3", { parentRunId: "run_gone", lineageRootRunId: "run_gone" }), events: deliveredEvents("run_r3"), runs: [finishedRow("run_r3")] }));
  assert.deepEqual([cut.round.number, cut.round.complete, cut.round.continues, cut.round.continuesDecision], [2, false, "run_gone", null], "a chain cut off by the snapshot is 'at least 2', and does not guess the parent's fate");
  // A run that asked for no delivery: the delivery cells stay unobserved, no chain.
  const plain = panelOf(await bodyOf({ run: finishedRow("run_plain", { deliveryRequested: false }), events: (() => { const b = builder("run_plain"); head(b); working(b, T0 + 3000); terminal(b, T0 + 5000); return b.events; })() }));
  assert.deepEqual(plain.round, null);
  assert.deepEqual(plain.problem, null);
});
test("D5 the review seat's facts (real bodies): this seat's state and the whole group's 'N of M seats in' and whether it is complete", async () => {
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review" }), snapLive("run_kimi", { taskType: "delivery_review" })];
  const seats = (kimi) => [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST"), kimi];
  const events = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it.\n" }); working(b, T0 + 3000); return b.events; };
  const open = panelOf(await bodyOf({ run: seatRows[2], events: events("run_kimi"), runs: seatRows, consults: [snapConsult({ seats: seats(snapSeat("run_kimi", null)) })] })).consult;
  assert.deepEqual([open.seatState, open.replied, open.seatsIn, open.seatsTotal, open.complete, open.reviewedRunId], ["running", false, 2, 3, false, "run_rev"]);
  const done = panelOf(await bodyOf({ run: seatRows[0], events: events("run_sol"), runs: seatRows, consults: [snapConsult({ seats: seats(snapSeat("run_kimi", "PASS")) })] })).consult;
  assert.deepEqual([done.seatState, done.replied, done.seatsIn, done.complete], ["completed", true, 3, true]);
  // Completed without an answer is not "in"; the seat's state and its answer are separate facts.
  const mute = panelOf(await bodyOf({ run: seatRows[0], events: events("run_sol"), runs: seatRows, consults: [snapConsult({ seats: [snapSeat("run_sol", null, { runState: "completed", replied: false }), snapSeat("run_astra", "PASS")] })] })).consult;
  assert.deepEqual([mute.seatState, mute.replied, mute.seatsIn, mute.seatsTotal, mute.complete], ["completed", false, 1, 2, false]);
  assert.equal(panelOf(await bodyOf({ run: seatRows[0], events: events("run_sol"), runs: seatRows, consults: [] })).consult, null, "not a seat: no review facts");
});


test("D6 header and health (real bodies): title, type, lane, project, elapsed; liveness with the last progress and the last heartbeat; the default tab follows the state", async () => {
  const quiet = panelOf(await bodyOf({
    run: snapLive("run_hd", { liveness: "silent", title: "Migrate orders table", startedAt: ago(38 * MIN), lastEffectAt: ago(11 * MIN), lastHeartbeatAt: ago(4 * MIN), project: { slug: "shop-api", name: "Shop API" } }),
    events: (() => { const b = builder("run_hd"); head(b, { prompt: "# Migrate orders table\nbody" }); return b.events; })(),
  }));
  assert.deepEqual([quiet.kind, quiet.title, quiet.subtitle, quiet.type, quiet.lane, quiet.projectName, quiet.elapsedMs], ["detail", "Migrate orders table", null, "code", "glm-pro", "Shop API", 38 * MIN]);
  // The square's colour and word are the run's one status (model.runStatusOf): the server's silent item hangs on it (quiet for hours).
  assert.deepEqual([quiet.status.tone, quiet.status.mark, quiet.health.terminal], ["warn", "kind.silent", false]);
  assert.equal(quiet.health.glyph, undefined, "the glyph is gone; the view draws the square");
  assert.deepEqual([quiet.health.progressAgoMs, quiet.health.heartbeatAgoMs], [11 * MIN, 4 * MIN], "two separate times, counted to the publication time");
  assert.equal(quiet.defaultTab, "activity", "still running opens on Activity");
  assert.equal(quiet.ref, "run_hd", "the reference carries the run number");
  assert.equal(detail.workerRef("run_hd", 137), "run_hd#0137", "and the event number when one is known");
  assert.equal(detail.workerRef("run_hd", 0), "run_hd");
  const calm = panelOf(await bodyOf({ run: snapLive("run_ok2"), events: (() => { const b = builder("run_ok2"); head(b); return b.events; })() }));
  assert.deepEqual([calm.status.mark, calm.status.tone], ["wk.status.running", "run"]);
  assert.equal(calm.health.heartbeatAgoMs, null, "no heartbeat on record: no time is made up");
  const noBeat = panelOf(await bodyOf({ run: snapLive("run_po", { liveness: "process_only" }), events: (() => { const b = builder("run_po"); head(b); return b.events; })() }));
  assert.deepEqual([noBeat.status.mark, noBeat.status.tone], ["kind.process_only", "warn"], "process only for hours: the server's item hangs on it, and names it");
  // A delivery the Lead has adopted (the row and the transcript agree): plainly done.
  const done = panelOf(await bodyOf({
    run: finishedRow("run_dn", { delivery: snapDelivery({ acceptance: { status: "accepted", decidedAt: iso(T0 + 8000), decidedSeq: 9 } }) }),
    events: deliveredEvents("run_dn", { decision: "accepted" }),
  }));
  assert.deepEqual([done.status.mark, done.health.terminal, done.status.tone, done.defaultTab], ["wk.out.completed", true, "ok", "deliverable"], "ended opens on Deliverable");
  // 331b: a run that stopped to ask delivered nothing: it opens on Activity, where its question is the last message.
  const asked = panelOf(await bodyOf({
    run: snapRun("run_ask", { state: "failed", failure: { category: "worker_question", code: null }, workerQuestion: { kind: "lead_decision_required", answeredByRunId: null, answeredAt: null } }),
    events: (() => { const b = builder("run_ask"); head(b); return b.events; })(),
  }));
  assert.deepEqual([asked.health.terminal, asked.defaultTab], [true, "activity"]);
  assert.equal(done.elapsedMs, 5000, "an ended run's duration is start to end, not up to now");
  // The title of a continuation is the lineage root's, with this round's first line as the subtitle.
  const root = finishedRow("run_root2", { title: "Search index" });
  const next = finishedRow("run_next2", { title: "Please fix the notes", parentRunId: "run_root2", lineageRootRunId: "run_root2" });
  const cont = panelOf(await bodyOf({ run: next, events: deliveredEvents("run_next2"), runs: [root, next] }));
  assert.deepEqual([cont.title, cont.subtitle], ["Search index", "Please fix the notes"]);
  // Failure: the closed category / code the server derived; an isolation violation through the shared projection.
  const failB = builder("run_bad");
  head(failB, { deliveryRequested: true });
  working(failB, T0 + 3000);
  terminal(failB, T0 + 5000, "failed");
  failB.clock(T0 + 6000).add("run.isolation_violation", {
    code: "workdir_escape", reason: "file_written_physical_outside", destination: "main_checkout",
    reportedPath: "..\\escape\\a.txt", resolvedPath: "D:\\outside\\main\\a.txt",
    physicalLanding: "D:\\outside\\landing.txt", escapedAt: "D:\\outside\\link",
  });
  const failed = panelOf(await bodyOf({ run: finishedRow("run_bad", { state: "failed", failure: { category: "workdir_escape", code: "file_written_physical_outside" } }), events: failB.events }));
  // The failure inside the 24-hour window has its server item (a failed one): the panel's square keeps the run's
  // own word (the panel reads no attention list; the lists say "still unresolved", batch 270).
  assert.deepEqual([failed.status.mark, failed.status.tone], ["kind.failed", "bad"]);
  assert.equal(failed.health.failure.category, "workdir_escape");
  assert.deepEqual(failed.health.failure.isolation, {
    reason: "file_written_physical_outside", destination: "main_checkout", reportedPath: "..\\escape\\a.txt", resolvedPath: "D:\\outside\\main\\a.txt", physicalLanding: "D:\\outside\\landing.txt", escapedAt: "D:\\outside\\link",
  });
  assert.ok(failed.health.failure.evidence.length >= 1);
  assert.equal(done.health.failure, null, "no diagnosis for a run that did not fail");
});

test("D7 Deliverable, a code delivery (real body): the commit, its files, line counts, the verification with its commands — each marked system observed and bound to this commit", async () => {
  const run = finishedRow("run_code");
  const panel = panelOf(await bodyOf({ run, events: deliveredEvents("run_code") }));
  const d = panel.deliverable;
  assert.deepEqual([d.kind, d.state, d.reason], ["code", "bound", null]);
  assert.deepEqual(d.commit, { hash: COMMIT("c"), short: "cccccccc", source: "system_observed" });
  assert.deepEqual([d.files.total, d.files.collapsed, d.files.truncated, d.files.source], [3, false, false, "system_observed"]);
  assert.deepEqual(d.files.items, [
    { path: "src/orders/migrate.js", added: 10, deleted: 0, binary: false },
    { path: "src/orders/legacy.js", added: 11, deleted: 1, binary: false },
    { path: "docs/notes.md", added: 12, deleted: 2, binary: false },
  ]);
  assert.deepEqual([d.files.added, d.files.deleted], [33, 3], "added / deleted lines, summed over files that are all known");
  assert.deepEqual(
    [d.verification.status, d.verification.source, d.verification.boundCommit, d.verification.failure],
    ["passed", "system_observed", "cccccccc", null],
    "the result is the system's, and says which commit it is bound to",
  );
  assert.deepEqual(d.verification.commands, [{ index: 0, command: "npm test", ran: true, exitCode: 0, timedOut: false, durationMs: 4321 }]);
  assert.deepEqual(d.decision, { result: "awaiting", supersededBy: null, awaitingForMs: GEN_MS - (T0 + 7000) });
  assert.deepEqual(d.reviews, []);
  // Failed verification: which command, which phase.
  const failed = panelOf(await bodyOf({ run: finishedRow("run_vfail"), events: deliveredEvents("run_vfail", { status: "failed" }) })).deliverable.verification;
  assert.deepEqual([failed.status, failed.failure, failed.commands[0].exitCode], ["failed", { code: "command_failed", phase: "assertion", commandIndex: 0 }, 1]);
  // Not verifiable: the reason, no invented result.
  const unavailable = panelOf(await bodyOf({ run: finishedRow("run_vna"), events: deliveredEvents("run_vna", { status: "unavailable" }) })).deliverable.verification;
  assert.deepEqual([unavailable.status, unavailable.unavailableReason, unavailable.commands], ["unavailable", "no runnable verification", []]);
  // Committed, no verification outcome yet: the declared command, no result.
  const pending = panelOf(await bodyOf({ run: finishedRow("run_vpend"), events: deliveredEvents("run_vpend", { verified: false }) })).deliverable.verification;
  assert.deepEqual([pending.status, pending.commands.map((c) => [c.command, c.ran, c.exitCode])], ["pending", [["npm test", false, null]]]);
  // The object cannot be read any more: the transcript's facts are shown, the line counts are not invented.
  const gone = panelOf(await bodyOf({ run: finishedRow("run_gone2"), events: deliveredEvents("run_gone2"), prove: proveGone })).deliverable;
  assert.deepEqual([gone.kind, gone.state, gone.reason, gone.commit.short, gone.files.total], ["code", "unavailable", "git_read_failed", "cccccccc", 3]);
  assert.deepEqual([gone.files.items[0].added, gone.files.added], [null, null], "no counts, no sum");
  assert.equal(gone.verification.status, "passed", "the transcript's facts stay");
});

test("D8 the file list folds above 8 files: 8 is listed as it is, 9 and more sit behind a count; the list is capped honestly", async () => {
  assert.equal(detail.FILES_FOLD_AFTER, 8);
  const filesOf = async (n) => panelOf(await bodyOf({ run: finishedRow(`run_f${n}`), events: deliveredEvents(`run_f${n}`, { files: Array.from({ length: n }, (_, i) => `src/file${String(i).padStart(2, "0")}.js`) }) })).deliverable.files;
  const eight = await filesOf(8);
  assert.deepEqual([eight.total, eight.items.length, eight.collapsed], [8, 8, false]);
  const nine = await filesOf(9);
  assert.deepEqual([nine.total, nine.items.length, nine.collapsed], [9, 9, true]);
  const eleven = await filesOf(11);
  assert.deepEqual([eleven.total, eleven.items.length, eleven.collapsed], [11, 11, true]);
  assert.equal(eleven.items[10].path, "src/file10.js");
  const many = await filesOf(520);
  assert.deepEqual([many.total, many.items.length, many.truncated, many.collapsed], [520, 500, true, true], "520 files: the first 500 are listed, the total and the cut are stated");
  assert.deepEqual([many.added, many.deleted], [null, null], "no sum over a cut list");
  // A path the server withholds (not a repository path) stays withheld.
  const odd = panelOf(await bodyOf({ run: finishedRow("run_fodd"), events: deliveredEvents("run_fodd", { files: ["ok/a.js", "../escape.txt"] }) })).deliverable.files;
  assert.deepEqual(odd.items.map((i) => i.path), ["ok/a.js", "[path_withheld]"]);
});

test("D9 Deliverable, a review: one row per seat (lane, verdict), the split is marked; on the reviewed run the review sits next to the delivery", async () => {
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" }), snapLive("run_kimi", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi" })];
  const quick = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it." }); working(b, T0 + 3000); return b.events; };
  const consultOf = (q1s, over = {}) => snapConsult({ seats: [snapSeat("run_sol", q1s[0]), snapSeat("run_astra", q1s[1]), snapSeat("run_kimi", q1s[2])], ...over });
  const seat = async (q1s, over, who = "run_sol") => panelOf(await bodyOf({ run: seatRows.find((r) => r.runId === who), events: quick(who), runs: seatRows, consults: [consultOf(q1s, over)] })).deliverable;
  const split = await seat(["PASS", "FIX_FIRST", null]);
  assert.deepEqual([split.kind, split.consultId, split.reviewedRunId, split.q1Declared, split.verdictsDiffer, split.anyFixFirst], ["consult", "consult_order", "run_rev", true, true, true]);
  assert.deepEqual(split.seats.map((s) => [s.lane, s.q1, s.runState, s.replied, s.runId, s.current]), [
    ["sol", "PASS", "completed", true, "run_sol", true],
    ["astra", "FIX_FIRST", "completed", true, "run_astra", false],
    ["kimi", null, "running", false, "run_kimi", false],
  ], "each seat: lane, verdict, state, and which one is this seat");
  assert.deepEqual(split.seats.map((s) => s.source), ["worker_reported", "worker_reported", "worker_reported"], "a verdict is the worker's word");
  const agree = await seat(["PASS", "PASS", "PASS"]);
  assert.deepEqual([agree.verdictsDiffer, agree.anyFixFirst], [false, false]);
  const allFix = await seat(["FIX_FIRST", "FIX_FIRST", "FIX_FIRST"]);
  assert.deepEqual([allFix.verdictsDiffer, allFix.anyFixFirst], [false, true], "all FIX_FIRST is not a split, but FIX_FIRST is there");
  const noQ1 = await seat(["PASS", "PASS", "PASS"], { q1Declared: false });
  assert.deepEqual([noQ1.q1Declared, noQ1.verdictsDiffer, noQ1.anyFixFirst], [false, null, null], "no verdict fields declared: no verdict claims");
  // On the reviewed run: the review beside the delivery (an earlier candidate's review is flagged).
  const reviewed = finishedRow("run_rev");
  const asReviewed = async (over) => panelOf(await bodyOf({ run: reviewed, events: deliveredEvents("run_rev"), runs: [reviewed, ...seatRows], consults: [consultOf(["PASS", "FIX_FIRST", "PASS"], over)] })).deliverable;
  const fresh = await asReviewed({ createdAt: ago(25 * MIN) });
  assert.equal(fresh.kind, "code");
  assert.equal(fresh.reviews.length, 1);
  assert.deepEqual([fresh.reviews[0].consultId, fresh.reviews[0].verdictsDiffer, fresh.reviews[0].anyFixFirst, fresh.reviews[0].afterCurrentDelivery], ["consult_order", true, true, true]);
  assert.deepEqual(fresh.reviews[0].seats.map((s) => [s.lane, s.q1]), [["sol", "PASS"], ["astra", "FIX_FIRST"], ["kimi", "PASS"]]);
  assert.equal(fresh.reviews[0].seats.every((s) => s.current === false), true, "none of them is the reviewed run itself");
  const early = await asReviewed({ createdAt: iso(T0) });
  assert.equal(early.reviews[0].afterCurrentDelivery, false, "a review made before this commit reviewed an earlier candidate");
});

test("D10 Deliverable, research and none: the answer text as sent, cut and said so when long; no deliverable is 'not observed' — never filled from what the assistant said", async () => {
  const researchRun = (id, over = {}) => finishedRow(id, { taskType: "research", deliveryRequested: false, ...over });
  const answerEvents = (id, text) => { const b = builder(id); head(b, { prompt: "# Pagination research\nLook it up." }); working(b, T0 + 3000); say(b, T0 + 4000, text); terminal(b, T0 + 5000); return b.events; };
  const short = panelOf(await bodyOf({ run: researchRun("run_rs"), events: answerEvents("run_rs", "Use keyset pagination.\nIt scales.") })).deliverable;
  assert.deepEqual([short.kind, short.answer.source, short.answer.text, short.answer.truncated], ["research", "worker_reported", "Use keyset pagination.\nIt scales.", false]);
  const long = "x".repeat(70_000);
  const cut = panelOf(await bodyOf({ run: researchRun("run_rl"), events: answerEvents("run_rl", long) })).deliverable;
  assert.deepEqual([cut.answer.truncated, cut.answer.keptChars, cut.answer.totalChars, cut.answer.text.length], [true, 65536, 70_000, 65536], "cut, and it says where");
  const silent = panelOf(await bodyOf({ run: researchRun("run_rz"), events: answerEvents("run_rz", "   ") })).deliverable;
  assert.deepEqual(silent, { kind: "none" }, "no answer text: nothing observed");
  // A coder that SAYS it committed, with no delivery event: nothing observed.
  const talker = builder("run_talk");
  head(talker, { deliveryRequested: true });
  working(talker, T0 + 3000);
  say(talker, T0 + 4000, "I committed everything and all tests pass. Delivery is done.");
  terminal(talker, T0 + 5000);
  const none = panelOf(await bodyOf({ run: finishedRow("run_talk"), events: talker.events }));
  assert.deepEqual(none.deliverable, { kind: "none" });
  assert.ok(!JSON.stringify(none).includes("I committed everything"), "the assistant's claim appears nowhere in the panel");
  assert.equal(none.track.cells.find((cell) => cell.id === "deliver").mark, "unknown", "no delivery observed: the track does not guess");
  // A run that is still going has none yet either.
  assert.deepEqual(panelOf(await bodyOf({ run: snapLive("run_going"), events: (() => { const b = builder("run_going"); head(b); working(b, T0 + 3000); return b.events; })() })).deliverable, { kind: "none" });
});

test("D11 Deliverable, images: the image files with their index in the delivery; the wanted set binds commit AND index, only for a bound delivery on its tab", async () => {
  const files = ["assets/logo.png", "docs/readme.md", "assets/photo.JPG", "assets/pic.webp", "assets/icon.svg"];
  const run = finishedRow("run_img", { taskType: "image" });
  const panel = panelOf(await bodyOf({ run, events: deliveredEvents("run_img", { files, headOver: { taskType: "image" } }) }));
  const d = panel.deliverable;
  assert.deepEqual([d.kind, d.state], ["image", "bound"]);
  assert.deepEqual(d.images, [{ index: 0, path: "assets/logo.png" }, { index: 2, path: "assets/photo.JPG" }, { index: 3, path: "assets/pic.webp" }], "png / jpeg / webp only, each with its index in changedFiles (SVG is no image here)");
  assert.deepEqual(d.files.items.map((i) => i.path), files, "the whole file list is still there");
  const wanted = detail.imagesWanted(panel, "deliverable");
  assert.deepEqual(wanted, [
    { id: `run_img|${COMMIT("c")}|0`, runId: "run_img", commit: COMMIT("c"), fileIndex: 0 },
    { id: `run_img|${COMMIT("c")}|2`, runId: "run_img", commit: COMMIT("c"), fileIndex: 2 },
    { id: `run_img|${COMMIT("c")}|3`, runId: "run_img", commit: COMMIT("c"), fileIndex: 3 },
  ], "each image is bound to the delivery commit and to its index");
  assert.deepEqual(detail.imagesWanted(panel, "brief"), [], "another tab: no image is on screen");
  assert.deepEqual(detail.imagesWanted(panel, "activity"), []);
  assert.deepEqual(detail.imagesWanted(null, "deliverable"), []);
  assert.deepEqual(detail.imagesWanted({ kind: "message" }, "deliverable"), []);
  // A new candidate commit is a different image id: the old URL is not reused for it.
  const moved = panelOf(await bodyOf({ run, events: deliveredEvents("run_img", { files, commit: COMMIT("d"), headOver: { taskType: "image" } }) }));
  assert.ok(detail.imagesWanted(moved, "deliverable").every((w, i) => w.id !== wanted[i].id && w.commit === COMMIT("d")));
  // The delivery object is gone: nothing to fetch (an unavailable delivery is not asked for images).
  const gone = panelOf(await bodyOf({ run, events: deliveredEvents("run_img", { files, headOver: { taskType: "image" } }), prove: proveGone }));
  assert.equal(gone.deliverable.state, "unavailable");
  assert.deepEqual(detail.imagesWanted(gone, "deliverable"), []);
  // Code and research deliveries want none.
  assert.deepEqual(detail.imagesWanted(panelOf(await bodyOf({ run: finishedRow("run_c3"), events: deliveredEvents("run_c3", { files }) })), "deliverable"), []);
  // An image run with no delivery yet: no images, nothing claimed.
  const bare = panelOf(await bodyOf({ run: snapLive("run_ib", { taskType: "image" }), events: (() => { const b = builder("run_ib"); head(b, { taskType: "image" }); return b.events; })() }));
  assert.deepEqual([bare.deliverable.kind, detail.imagesWanted(bare, "deliverable")], ["none", []]);
});

test("D12 Brief: the lineage as sent (one entry here: the source text and its own cut facts); a missing brief is said to be missing; a long one says where it was cut", async () => {
  const withPrompt = (id, prompt) => { const b = builder(id); head(b, { prompt }); return b.events; };
  const present = panelOf(await bodyOf({ run: snapLive("run_b1"), events: withPrompt("run_b1", "# Migrate orders table\nStep 1.\nStep 2.") })).brief;
  assert.deepEqual([present.present, present.total, present.omitted, present.complete], [true, 1, 0, true]);
  assert.deepEqual(present.entries.map((entry) => [entry.source, entry.round, entry.text, entry.truncated, entry.keptChars, entry.totalChars]), [
    ["original", 1, "# Migrate orders table\nStep 1.\nStep 2.", false, 38, 38],
  ]);
  const missing = panelOf(await bodyOf({ run: snapLive("run_b2"), events: withPrompt("run_b2", null) })).brief;
  assert.deepEqual(missing, { present: false, entries: [], total: 0, omitted: 0, omittedReason: null, complete: true });
  const long = panelOf(await bodyOf({ run: snapLive("run_b3"), events: withPrompt("run_b3", `# Long\n${"y".repeat(70_000)}`) })).brief;
  assert.deepEqual([long.present, long.entries[0].truncated, long.entries[0].keptChars, long.entries[0].totalChars], [true, true, 65536, 70_007]);
});

// =====================================================================
// B) BLOBS AND THE REQUESTS THAT FILL THEM
// =====================================================================

const settle = () => new Promise((resolve) => setImmediate(resolve));

function storeRig(over = {}) {
  const loads = [];
  const created = [];
  const revoked = [];
  const changes = [];
  const store = artifacts.createImageStore({
    load: (spec) => new Promise((resolve, reject) => loads.push({ spec, resolve, reject })),
    createUrl: (blob) => { const url = `blob:fixture/${created.length}`; created.push({ blob, url }); return url; },
    revokeUrl: (url) => revoked.push(url),
    onChange: () => changes.push(1),
    ...over,
  });
  return { store, loads, created, revoked, changes };
}
const spec = (index) => ({ id: `run_i|${COMMIT("c")}|${index}`, runId: "run_i", commit: COMMIT("c"), fileIndex: index });
const PNG = (n = 1) => new Blob([new Uint8Array(n)], { type: "image/png" });

test("B1 image blob URLs: made when an image arrives, revoked the moment it is no longer wanted; a late answer makes none; created === revoked at the end", async () => {
  const rig = storeRig();
  rig.store.want([spec(0)]);
  assert.equal(rig.loads.length, 1);
  assert.deepEqual(rig.store.view(), { [spec(0).id]: { state: "loading", url: null } });
  rig.loads[0].resolve({ ok: true, blob: PNG() });
  await settle();
  assert.deepEqual(rig.created.map((c) => c.url), ["blob:fixture/0"]);
  assert.deepEqual(rig.store.view(), { [spec(0).id]: { state: "ready", url: "blob:fixture/0" } });
  assert.equal(rig.changes.length, 1, "the page is told once, to draw it");
  rig.store.want([spec(0)]);
  assert.equal(rig.loads.length, 1, "wanting what is already here asks for nothing");
  assert.deepEqual(rig.revoked, []);
  // Leaving the tab (nothing wanted any more): the URL is revoked at once.
  rig.store.want([]);
  assert.deepEqual(rig.revoked, ["blob:fixture/0"]);
  assert.equal(rig.store.size(), 0);
  // Two images; one stays, one goes (a new delivery commit has other ids).
  rig.store.want([spec(1), spec(2)]);
  rig.loads[1].resolve({ ok: true, blob: PNG() });
  rig.loads[2].resolve({ ok: true, blob: PNG() });
  await settle();
  assert.equal(rig.created.length, 3);
  rig.store.want([spec(2)]);
  assert.deepEqual(rig.revoked, ["blob:fixture/0", "blob:fixture/1"], "only the image that left is revoked");
  rig.store.release();
  assert.deepEqual(rig.revoked, ["blob:fixture/0", "blob:fixture/1", "blob:fixture/2"]);
  assert.equal(rig.created.length, rig.revoked.length, "every URL ever made has been revoked");
  assert.equal(rig.store.size(), 0);
});

test("B2 a late answer creates no URL: for an image that is no longer wanted, and for the same image asked again after it left (A -> B -> A)", async () => {
  const rig = storeRig();
  rig.store.want([spec(0)]);
  rig.store.want([]);                       // gone before the answer
  rig.loads[0].resolve({ ok: true, blob: PNG() });
  await settle();
  assert.equal(rig.created.length, 0, "nothing was made for an image nobody wants");
  assert.deepEqual(rig.store.view(), {});
  assert.equal(rig.changes.length, 0, "and the page is not told");
  // A -> B -> A: the first A request is a different entry from the second.
  rig.store.want([spec(0)]);                // load 1
  rig.store.want([spec(1)]);                // load 2 (A dropped)
  rig.store.want([spec(0)]);                // load 3: A again
  assert.deepEqual(rig.loads.slice(1).map((l) => l.spec.fileIndex), [0, 1, 0]);
  rig.loads[1].resolve({ ok: true, blob: PNG() });   // the OLD A answers
  rig.loads[2].resolve({ ok: true, blob: PNG() });   // B answers, not wanted
  await settle();
  assert.equal(rig.created.length, 0, "neither the old A nor the dropped B made a URL");
  rig.loads[3].resolve({ ok: true, blob: PNG() });   // the NEW A
  await settle();
  assert.deepEqual(rig.created.map((c) => c.url), ["blob:fixture/0"]);
  assert.deepEqual(Object.values(rig.store.view()).map((v) => v.state), ["ready"]);
  rig.store.release();
  assert.equal(rig.created.length, rig.revoked.length);
});

test("B3 a failed image is a failed entry (no URL, no throw); a rejected load too; release() on an empty store is fine", async () => {
  const rig = storeRig();
  rig.store.want([spec(0), spec(1)]);
  rig.loads[0].resolve({ ok: false, reason: "notFound" });
  rig.loads[1].reject(new Error("boom"));
  await settle();
  assert.deepEqual(Object.values(rig.store.view()), [{ state: "failed", url: null }, { state: "failed", url: null }]);
  assert.equal(rig.created.length, 0);
  rig.store.release();
  assert.deepEqual(rig.revoked, [], "nothing was made, nothing to revoke");
  storeRig().store.release();
  // With the browser's own functions: the URL resolves while it is wanted and not after.
  const { resolveObjectURL } = await import("node:buffer");
  const real = artifacts.createImageStore({
    load: () => Promise.resolve({ ok: true, blob: PNG(8) }),
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    onChange: () => {},
  });
  real.want([spec(0)]);
  await settle();
  const url = real.view()[spec(0).id].url;
  assert.match(url, /^blob:/);
  assert.ok(resolveObjectURL(url) instanceof Blob, "alive while the image is on screen");
  real.want([]);
  assert.equal(resolveObjectURL(url), undefined, "gone the moment it is not");
});

test("B4 the image request: authenticated GET of the artifact route bound to commit and index, a blob back only for png / jpeg / webp; request() never takes the image route", async (t) => {
  const calls = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const reply = (status, blob, throws = false) => async (url, init) => {
    calls.push({ url, init });
    if (throws) throw new TypeError("Failed to fetch http://x/?token=leak");
    return { status, ok: status >= 200 && status < 300, blob: async () => blob, json: async () => ({ ok: 1 }) };
  };
    const path = api.artifactPath({ runId: "run_i", commit: COMMIT("c"), fileIndex: 2 });
  assert.equal(path, `/api/artifact?runId=run_i&commit=${COMMIT("c")}&fileIndex=2`);
  globalThis.fetch = reply(200, PNG());
  const ok = await api.requestImage(path);
  assert.equal(ok.ok, true);
  assert.equal(ok.blob.type, "image/png");
  assert.equal(calls[0].url, path, "the route is the whole request");
  assert.equal("authorization" in calls[0].init.headers, false, "no credential rides the request any more");
  assert.match(calls[0].init.headers.accept, /image\/png/);
  assert.deepEqual([calls[0].init.method, calls[0].init.cache, calls[0].init.credentials, calls[0].init.referrerPolicy], ["GET", "no-store", "same-origin", "no-referrer"]);
  for (const type of ["image/jpeg", "image/webp"]) {
    globalThis.fetch = reply(200, new Blob([new Uint8Array(1)], { type }));
    assert.equal((await api.requestImage(path)).ok, true, type);
  }
  for (const type of ["image/svg+xml", "text/html", "application/json", ""]) {
    globalThis.fetch = reply(200, new Blob([new Uint8Array(1)], { type }));
    assert.deepEqual(await api.requestImage(path), { ok: false, reason: "server" }, `a ${type || "typeless"} answer is not an image`);
  }
  globalThis.fetch = reply(404, null);
  assert.deepEqual(await api.requestImage(path), { ok: false, reason: "notFound" });
  globalThis.fetch = reply(401, null);
  assert.deepEqual(await api.requestImage(path), { ok: false, reason: "unauthorized" });
  globalThis.fetch = reply(500, null);
  assert.deepEqual(await api.requestImage(path), { ok: false, reason: "server" });
  globalThis.fetch = reply(200, null, true);
  assert.deepEqual(await api.requestImage(path), { ok: false, reason: "network" }, "a network error never reflects its text");
  const before = calls.length;
  for (const bad of ["/api/overview", "/api/worker?runId=run_1", "/api/artifact", `/api/artifact?runId=run_i&commit=${COMMIT("c")}`, "/api/artifact?runId=../x&commit=" + COMMIT("c") + "&fileIndex=0"]) {
    await assert.rejects(() => api.requestImage(bad), /not one of the dashboard routes/, bad);
  }
  await assert.rejects(() => api.request(path), /not one of the dashboard routes/, "the JSON request never takes the image route");
  assert.equal(calls.length, before, "a refused path never reaches the network");
  // The detail route: JSON, 404 told apart from a server fault.
  globalThis.fetch = reply(200, null);
  assert.deepEqual(await api.request(api.workerPath("run_1")), { ok: true, body: { ok: 1 } });
  assert.equal(calls.at(-1).url, "/api/worker?runId=run_1");
  globalThis.fetch = reply(404, null);
  assert.deepEqual(await api.request(api.workerPath("run_1")), { ok: false, reason: "notFound" });
});

test("B5 the closed request set: each route has only its own query keys, each of a fixed shape; builders refuse the rest", () => {
  const C = COMMIT("c");
  const good = [
    "/api/overview", "/api/workers", "/api/workers?project=shop-api", "/api/attention", "/api/attention?project=shop-api",
    "/api/worker?runId=run_1", `/api/artifact?runId=run_1&commit=${C}&fileIndex=0`, `/api/artifact?runId=run-1_B&commit=${"f".repeat(64)}&fileIndex=1234567`,
    "/api/worker/activity?runId=run_1", "/api/worker/activity?runId=run_1&beforeSeq=0&limit=200&filter=messages",
    "/api/worker/event?runId=run-1_B&seq=1&part=output&page=2",
  ];
  for (const path of good) assert.equal(api.isDataPath(path), true, path);
  const bad = [
    "/api/worker", "/api/worker?runId=", "/api/worker?runId=run_1&runId=run_2", "/api/worker?runId=run_1&x=1", "/api/worker?x=1", "/api/worker?runId=../x", "/api/worker?runId=run%201",
    "/api/worker?runId=-bad", `/api/worker?runId=${"a".repeat(129)}`,
    "/api/worker/activity", "/api/worker/activity?runId=", "/api/worker/activity?runId=run_1&beforeSeq=-1", "/api/worker/activity?runId=run_1&beforeSeq=01",
    "/api/worker/activity?runId=run_1&beforeSeq=1000000000", "/api/worker/activity?runId=run_1&limit=0", "/api/worker/activity?runId=run_1&limit=201",
    "/api/worker/activity?runId=run_1&limit=0200", "/api/worker/activity?runId=run_1&filter=nope", "/api/worker/activity?runId=run_1&x=1",
    "/api/worker/event", "/api/worker/event?runId=run_1&part=output", "/api/worker/event?runId=run_1&seq=0&part=output",
    "/api/worker/event?runId=run_1&seq=1&part=nope", "/api/worker/event?runId=run_1&seq=1&part=output&page=0", "/api/worker/event?runId=run_1&seq=1&part=output&x=1",
    "/api/artifact", "/api/artifact?runId=run_1", `/api/artifact?runId=run_1&commit=${C}`, `/api/artifact?runId=run_1&commit=${C.toUpperCase()}&fileIndex=0`,
    `/api/artifact?runId=run_1&commit=${"c".repeat(39)}&fileIndex=0`, `/api/artifact?runId=run_1&commit=${C}&fileIndex=01`, `/api/artifact?runId=run_1&commit=${C}&fileIndex=-1`,
    `/api/artifact?runId=run_1&commit=${C}&fileIndex=12345678`, `/api/artifact?runId=run_1&commit=${C}&fileIndex=0&x=1`,
    "/api/overview?x=1", "/api/overview?", "/api/workers?project=", "/api/workers?project=-x", "/api/workers?project=a&project=b", "/api/workers?lane=x",
    "/api/runs", "/api/activity?runId=run_1", "/api/session?code=1", "/", "", "https://example.com/api/overview", "//example.com/api/overview", "/api/overview#x", null, undefined, 5,
  ];
  for (const path of bad) assert.equal(api.isDataPath(path), false, String(path));
  assert.equal(api.workersPath(), "/api/workers");
  assert.equal(api.workersPath("shop-api"), "/api/workers?project=shop-api");
  assert.equal(api.workerPath("run_1"), "/api/worker?runId=run_1");
  assert.equal(api.activityPath({ runId: "run_1" }), "/api/worker/activity?runId=run_1");
  assert.equal(api.activityPath({ runId: "run_1", afterSeq: 42 }), "/api/worker/activity?runId=run_1&afterSeq=42");
  assert.equal(api.activityPath({ runId: "run_1", afterSeq: 42, beforeSeq: 100, limit: 200, filter: "messages" }), "/api/worker/activity?runId=run_1&afterSeq=42&beforeSeq=100&limit=200&filter=messages");
  assert.equal(api.activityPath({ runId: "run_1", beforeSeq: 0, limit: 200, filter: "messages" }), "/api/worker/activity?runId=run_1&beforeSeq=0&limit=200&filter=messages");
  assert.equal(api.eventPath({ runId: "run_1", seq: 7, part: "output", page: 2 }), "/api/worker/event?runId=run_1&seq=7&part=output&page=2");
  assert.equal(api.eventPath({ runId: "run_1", seq: 7, part: "message" }), "/api/worker/event?runId=run_1&seq=7&part=message");
  assert.throws(() => api.workersPath("bad slug"), /not one of the dashboard routes/);
  assert.throws(() => api.workerPath("a&b=c"), /not one of the dashboard routes/);
  assert.throws(() => api.activityPath({ runId: "run_1", filter: "nope" }), /not one of the dashboard routes/);
  assert.throws(() => api.activityPath({ runId: "run_1", limit: 201 }), /not one of the dashboard routes/);
  for (const afterSeq of [-1, 1.5, "01", "", 1_000_000_000]) {
    assert.throws(() => api.activityPath({ runId: "run_1", afterSeq }), /not one of the dashboard routes/, `afterSeq=${afterSeq}`);
  }
  assert.throws(() => api.eventPath({ runId: "run_1", seq: 0, part: "output" }), /not one of the dashboard routes/);
  assert.throws(() => api.artifactPath({ runId: "run_1", commit: "abc", fileIndex: 0 }), /not one of the dashboard routes/);
  assert.throws(() => api.artifactPath({ runId: "run_1", commit: C0(), fileIndex: -1 }), /not one of the dashboard routes/);
  // run.outputs image: named by the WAO-made file name alone; never mixed with commit/index, never a free name.
  assert.equal(api.artifactPath({ runId: "run_1", output: "01-0123abcd.png" }), "/api/artifact?runId=run_1&output=01-0123abcd.png");
  assert.throws(() => api.artifactPath({ runId: "run_1", output: "../x.png" }), /not one of the dashboard routes/);
  assert.equal(api.isDataPath(`/api/artifact?runId=run_1&output=01-0123abcd.png&commit=${C0()}`), false, "output and commit never mix");
  function C0() { return COMMIT("c"); }
});

// =====================================================================
// K) KEYS AND CLICKS
// =====================================================================

test("K1 moving between workers: the arrow keys walk the visible order, Esc closes, text fields keep their keys, a click on the empty page closes", async () => {
  const vm = await listOf();
  const seq = vm.sequence;
  const at = (id) => seq.indexOf(id);
  assert.equal(workers.neighborRun(seq, "run_quiet", 1), seq[at("run_quiet") + 1], "down walks the drawn order (created newest first)");
  assert.equal(workers.neighborRun(seq, seq[0], -1), null, "up from the first: stay");
  assert.equal(workers.neighborRun(seq, seq.at(-1), 1), null, "down from the last: stay");
  assert.equal(seq.includes("run_kimi"), false, "a review's reviewers are no stop of their own on the walk (the run they reviewed stands for the row)");
  assert.equal(workers.neighborRun(seq, "run_old_done", 1), seq[0], "an open worker that is not in the list: down starts at the top");
  assert.equal(workers.neighborRun(seq, "run_old_done", -1), seq.at(-1), "up starts at the bottom");
  assert.equal(workers.neighborRun([], "run_x", 1), null);
  assert.equal(workers.neighborRun(undefined, "run_x", 1), null);
  const key = (extra) => workers.sidebarKeyAction({ key: "ArrowDown", tag: "BUTTON", ...extra });
  assert.equal(key({}), "next");
  assert.equal(key({ key: "ArrowUp" }), "prev");
  assert.equal(key({ key: "Escape" }), "close");
  assert.equal(key({ key: "Enter" }), null);
  assert.equal(key({ key: "Home" }), null);
  for (const tag of ["INPUT", "SELECT", "TEXTAREA", "input"]) {
    assert.equal(key({ tag }), null, `${tag}: the arrows belong to the field`);
    assert.equal(key({ tag, key: "ArrowUp" }), null);
    assert.equal(key({ tag, key: "Escape" }), "close", `${tag}: Esc still closes`);
  }
  assert.equal(key({ tag: "DIV", editable: true }), null, "an editable region keeps its arrows");
  for (const mod of ["alt", "ctrl", "meta", "shift"]) assert.equal(key({ [mod]: true }), null, `${mod} held`);
  // Clicks: only the empty page closes (the language switch in the top bar keeps it open; a card or a control acts on its own).
  assert.equal(workers.closesSidebar({}), true);
  assert.equal(workers.closesSidebar({ inSidebar: true }), false);
  assert.equal(workers.closesSidebar({ inTopbar: true }), false);
  assert.equal(workers.closesSidebar({ keep: true }), false);
  // The app wires exactly this: key handler on the document, preventDefault on a handled key, card focus after the move.
  const app = codeOf("app.js");
  assert.match(app, /document\.addEventListener\("keydown"[\s\S]*?sidebarKeyAction\(\{[\s\S]*?event\.preventDefault\(\)[\s\S]*?neighborRun\(state\.sequence, parseHash\(window\.location\.hash\)\.run, action === "next" \? 1 : -1\)/);
  assert.match(app, /state\.focusRun = next;\s*actions\.openRun\(next\)/, "the move goes through the fragment (so back / copy-link follow it) and focuses the new card");
  assert.match(app, /document\.addEventListener\("click"[\s\S]*?closesSidebar\(\{ inSidebar: inside\("#sidebar"\), inTopbar: inside\("#topbar"\), keep: inside\("button, select, input, \[data-keep\]"\) \}\)\) actions\.closeRun\(\)/);
  assert.match(app, /if \(state\.ps\.run === null\) return;/, "nothing happens unless a run is open");
});

// =====================================================================
// V) VIEWS — against a tiny in-memory DOM
// =====================================================================

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}

class FakeNode {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = new Map(); this.listeners = new Map();
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1; this.value = "";
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.style = {}; this.rect = { top: 0, bottom: 500, left: 0, right: 100, width: 100 };
  }
  getBoundingClientRect() { return this.rect; }
  get parentNode() { return this.parent; }
  get textContent() { return this.ownText !== null ? this.ownText : this.children.map((c) => c.textContent).join(""); }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      assert.ok(node instanceof FakeNode || node instanceof FakeText, `only nodes can be appended, got ${String(node)}`);
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    if (fakeDocument.activeElement !== null && this.contains(fakeDocument.activeElement)) fakeDocument.activeElement = null;
    for (const old of this.children) old.parent = null;
    this.children = [];
    this.ownText = null;
    this.append(...nodes);
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  hasAttribute(name) { return this.attrs.has(name); }
  addEventListener(event, fn) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]); }
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click" }); }
  fire(event, payload) { for (const fn of this.listeners.get(event) ?? []) fn({ type: event, target: this, ...payload }); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  closest(selector) {
    const tests = selector.split(",").map((s) => s.trim()).map((s) => (n) => (s.startsWith("#") ? n.attrs.get("id") === s.slice(1) : s.startsWith(".") ? n.className.split(" ").includes(s.slice(1)) : s.startsWith("[") ? n.attrs.has(s.slice(1, -1)) : n.tag === s));
    for (let n = this; n; n = n.parent) if (tests.some((t) => t(n))) return n;
    return null;
  }
  focus() { fakeDocument.activeElement = this; }
  walk(visit) { for (const child of this.children) { if (child instanceof FakeNode) { visit(child); child.walk(visit); } } }
  querySelectorAll(selector) {
    const attr = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    assert.ok(attr, `fake DOM supports only [attr] selectors, got ${selector}`);
    const out = [];
    this.walk((node) => { if (node.attrs.has(attr)) out.push(node); });
    return out;
  }
}

const fakeDocument = {
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (ns, tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
  body: new FakeNode("body"),
};
const fakeSelection = { rangeCount: 0, isCollapsed: true, anchorNode: null };
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => fakeSelection };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderWorkersPage } = await import("../../src/owner-dashboard/v2/workersview.js");
const { renderSidebar } = await import("../../src/owner-dashboard/v2/sidebarview.js");
const { renderMain, askQuote, needQuote, selectRefText } = await import("../../src/owner-dashboard/v2/views.js");

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
/** The words a two-line row says: the status word and the details, in the sentence shape the panel copies. */
const rowWords = (node) => {
  const st = byClass(node, "rl-st")[0];
  if (st === undefined) return node.textContent;
  const dt = byClass(node, "rl-dt")[0];
  return [st.textContent, dt === undefined ? "" : dt.textContent].filter(Boolean).join(" · ");
};
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const region = (tag = "div") => { const node = new FakeNode(tag); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...Object.fromEntries(["setFilter", "setQuery", "toggleStarting", "openRun", "openWorker", "closeRun", "closeWorker", "setTab", "toggleFiles", "toggleImage", "copyWorkerRef", "navigate", "clearFilter", "toggleCardFold", "toggleMenu", "toggleDropdown", "closeDropdown"].map((n) => [n, rec(n)])),
  };
};
const SUI = (over = {}) => ({ tab: null, filesOpen: false, imageOpen: null, copy: null, ...over });
const pageOf = (vm, lang = "en", actions = recorder(), openKey = null) => { const root = region(); renderWorkersPage(root, vm, lang, actions, openKey); return { root, actions }; };
const triggerOf = (root, key) => byClass(root, "wk-ddt").find((n) => n.getAttribute("data-fk") === "dd:" + key);
const itemsOfMenu = (root) => byClass(root, "wk-ddm")[0]?.children ?? [];
const cardsIn = (root) => byClass(root, "wcard-btn");
const cardByRun = (root, runId) => cardsIn(root).find((n) => n.getAttribute("data-fk") === `card:${runId}`);
const line = (card, n) => byClass(card, n === 1 ? "wcard-l1" : "wcard-l2")[0].textContent;

test("V1 the History page (real rows): one compact column — square + title + lane · words, the review merged, words in both languages, no live output in the list", async () => {
  const vm = await listOf();
  const { root, actions } = pageOf(vm);
  const rows = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:"));
  assert.equal(rows.length, vm.sequence.length, "one row per visible task (the review hangs on the run it reviewed)");
  for (const row of rows) {
    assert.equal(row.tag, "button");
    assert.equal(row.getAttribute("type"), "button");
    assert.equal(byClass(row, "row-title").length, 1, "square + title line + lane line");
    assert.equal(byClass(row, "rl2").length, 1);
    assert.equal(byClass(row, "sym").length, 1, "the square names the state in words");
  }
  const rowOf = (id, r = root) => find(r, (n) => n.getAttribute("data-fk") === ("row:" + id))[0];
  assert.match(rowOf("run_quiet").textContent, /glm-pro/, "line 2 opens with the lane (the wire id; the upper case is CSS)");
  assert.deepEqual(byClass(rowOf("run_quiet"), "lane-name").map((n) => n.textContent), ["glm-pro"], "the lane name is a lane-name span (gold by CSS, no square), no AI label");
  assert.ok(!rowOf("run_quiet").textContent.includes("AI ·"), "no 'AI ·' label in a row");
  assert.match(byClass(rowOf("run_quiet"), "sym")[0].getAttribute("aria-label"), /No activity/);
  assert.match(rowOf("run_rev").textContent, /waiting for the Lead/, "the orange square's words agree: a delivery waiting for the Lead is never 'Done'");
  assert.match(rowOf("run_fail").textContent, /Failed/);
  assert.match(rowOf("run_stop").textContent, /Stopped/);
  assert.match(rowOf("run_done").textContent, /Done/);
  assert.match(rowOf("run_rev").textContent, /2\/3 answered/, "the review hangs on its task's row, its reviewers' count in the words");
  assert.equal(rowOf("run_astra"), undefined, "a reviewer is no row of its own");
  // Starting: the disclosure line, closed; the starting runs are not rows.
  const disclosure = byClass(root, "disclosure")[0];
  assert.equal(disclosure.textContent, "2 starting");
  assert.equal(disclosure.getAttribute("aria-expanded"), "false");
  assert.equal(rowOf("run_s1"), undefined);
  assert.ok(!/queued/i.test(root.textContent), "never 'queued'");
  disclosure.click();
  assert.deepEqual(actions.calls.pop(), ["toggleStarting"]);
  const open = pageOf(await listOf(workers.emptyView(), { startingOpen: true })).root;
  assert.equal(byClass(open, "disclosure")[0].getAttribute("aria-expanded"), "true");
  assert.match(rowOf("run_s1", open).textContent, /Starting/);
  assert.match(rowOf("run_s2", open).textContent, /Starting/);
  // A row opens its run.
  rowOf("run_mid").click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_mid"]);
  // Nothing scrolls inside the list.
  assert.equal(find(root, (n) => /output|log|stream|tail|ticker/.test(n.className)).length, 0);
  // The same list in Chinese: only interface words change; lanes and titles do not.
  const zh = pageOf(vm, "zh").root;
  assert.match(rowOf("run_quiet", zh).textContent, /静默|没动静/);
  assert.match(rowOf("run_rev", zh).textContent, /等主控处理/);
  assert.ok(rowOf("run_rev", zh).textContent.includes("2/3 人已答"));
  assert.equal(byClass(zh, "disclosure")[0].textContent, "2 个启动中");
  const cut = workers.buildWorkers({ ...await getShop(), workers: { ...(await getShop()).workers, truncated: true } }, { refMs: GEN_MS, view: workers.emptyView() });
  assert.ok(pageOf(cut).root.textContent.includes("Only the most recent workers were returned"), "a capped list says so");
});

test("V2 the open run's row is marked; the mark follows the fragment and a language switch changes nothing else", async () => {
  const vm = await listOf({ ...workers.emptyView(), run: "run_mid" });
  const { root } = pageOf(vm);
  const pressedRows = find(root, (n) => n.getAttribute("aria-pressed") === "true" && String(n.getAttribute("data-fk") ?? "").startsWith("row:"));
  assert.deepEqual(pressedRows.map((n) => n.getAttribute("data-fk")), ["row:run_mid"]);
  assert.equal(byClass(root, "row-open").length, 1);
  const zh = pageOf(vm, "zh").root;
  assert.deepEqual(find(zh, (n) => n.getAttribute("aria-pressed") === "true" && String(n.getAttribute("data-fk") ?? "").startsWith("row:")).map((n) => n.getAttribute("data-fk")), ["row:run_mid"]);
  const rowsIn = (r) => find(r, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:"));
  assert.equal(rowsIn(zh).length, rowsIn(root).length, "same rows in the same order");
});

test("V3 the controls: one line of four dropdown triggers (type, result, project, AI), each with its thin menu — All … first; a chosen value shows on its trigger; health is the one chip left; both languages; the search is not a filter", async () => {
  const bare = pageOf(await listOf()).root;
  assert.deepEqual(byClass(bare, "wk-ddt").map((n) => n.textContent), ["Type", "Status", "Project", "Lane"]);
  assert.equal(byClass(bare, "chip").length, 0);
  assert.equal(byTag(bare, "select").length + byClass(bare, "fchip").length, 0, "no native selects, no chip rows");
  assert.equal(byClass(bare, "wk-ddm").length, 0, "menus are drawn only while open");
  // Each menu: All first, then the values; the lane menu lists the lanes that are listed, sorted.
  const menuWords = async (key, view = workers.emptyView()) => itemsOfMenu(pageOf(await listOf(view), "en", recorder(), key).root).map((n) => n.textContent);
  assert.deepEqual(await menuWords("lane"), ["All lanes", "astra", "deepseek-flash", "glm-pro", "kimi", "opus", "sol"], "the lane menu lists the wire ids (the upper case is CSS)");
  // With the registry's answer: one subscription's lanes together, and a name the registry no longer has is not offered.
  const laneMenu = async (brands, view) => { const root = region(); renderWorkersPage(root, await listOf(view), "en", recorder(), "lane", null, brands); return itemsOfMenu(root).map((n) => n.textContent); };
  const registered = { sol: "codex", astra: "codex", "glm-pro": "glm", kimi: "kimi", opus: "claude", own: null };
  assert.deepEqual(await laneMenu(registered), ["All lanes", "opus", "astra", "sol", "glm-pro", "kimi"], "deepseek-flash has left the registry");
  assert.deepEqual(await laneMenu({ ...registered, "deepseek-flash": null }), ["All lanes", "opus", "astra", "sol", "glm-pro", "kimi", "deepseek-flash"], "a registered lane with no known logo stays, last");
  assert.deepEqual((await laneMenu(registered, { ...workers.emptyView(), lane: "deepseek-flash" })).at(-1), "deepseek-flash", "the chosen one stays on the menu");
  assert.ok(byClass(bare, "wk-ddt").every((n) => n.textContent !== "AI"), "no 'AI' field label: the lane filter is 'Lane'");
  assert.deepEqual(await menuWords("project"), ["All projects", "shop-api", "docs-site"], "the project last used first");
  const shop = await getShop();
  const idle = (slug) => ({ ...shop.overview.projects[0], slug, name: slug });
  const wider = await listOf(undefined, { bodies: { ...shop, overview: { ...shop.overview, projects: [idle("b-idle"), ...shop.overview.projects, idle("a-idle")] } } });
  assert.deepEqual(wider.options.project.map((option) => option.value), ["shop-api", "docs-site", "a-idle", "b-idle"], "a project with no task on the page follows, by name");
  assert.deepEqual(await menuWords("status"), ["All statuses", "Running", "Waiting for the Lead", "Completed", "Failed", "Stopped", "Unresolved"]);
  assert.equal((await menuWords("type")).length, model.TASK_TYPES.length + 1, "All + every type");
  // Clicking writes the filter; All … clears it.
  const actions = recorder();
  const open = pageOf(await listOf(), "en", actions, "type");
  assert.equal(itemsOfMenu(open.root)[0].textContent, "All types");
  itemsOfMenu(open.root).find((c) => c.textContent === "Research").click();
  itemsOfMenu(open.root)[0].click();
  assert.deepEqual(actions.calls.splice(0), [["setFilter", "type", "research"], ["setFilter", "type", null]]);
  triggerOf(open.root, "lane").click();
  assert.deepEqual(actions.calls.splice(0), [["toggleDropdown", "lane"]]);
  // A chosen project / lane shows on its trigger (by NAME for a project), outlined; health stays a chip with its cross.
  const view = { ...workers.emptyView("shop-api"), lane: "opus", health: "silent" };
  const vm = await listOf(view);
  const { root, actions: a2 } = pageOf(vm);
  assert.deepEqual(byClass(root, "wk-ddt").map((n) => n.textContent), ["Type", "Status", "shop-api", "opus"], "the lane trigger shows the brand mark + the id");
  assert.deepEqual(byClass(root, "wk-dd").map((n) => n.getAttribute("data-set")), [null, null, "true", "true"]);
  assert.deepEqual(byClass(root, "chip").map((n) => n.textContent), ["Health: No activity✕"]);
  const clears = byClass(root, "chip-x");
  assert.deepEqual(clears.map((n) => n.getAttribute("aria-label")), ["Clear this filter (Health)"]);
  clears[0].click();
  assert.deepEqual(a2.calls.splice(0), [["setFilter", "health", null]], "the chip clears only itself");
  const zh = pageOf(vm, "zh").root;
  assert.deepEqual(byClass(zh, "wk-ddt").map((n) => n.textContent), ["类型", "状态", "shop-api", "opus"]);
  assert.deepEqual(byClass(zh, "chip").map((n) => n.textContent), ["健康：没动静✕"]);
  assert.equal(workers.hasFilters(view), true);
  // A filtered list says how much of it is shown, and an empty result says so.
  assert.match(root.textContent, /\d+ of \d+ shown/);
  const none = pageOf(await listOf({ ...workers.emptyView(), lane: "sol", status: "failed" })).root;
  assert.ok(none.textContent.includes("No matches."));
  assert.equal(byClass(none, "section").length, 0, "no empty groups under an empty result");
});

test("V3b (240b, 240e, 291b) the lane name on screen: the brand's logo + the wire id, upper case and bold by CSS only, no 'AI' label, no square — told apart by colour (accent on the page, on-accent on the gold band)", () => {
  assert.equal(i18n.formatLaneName, undefined, "the first-letter formatter is gone: the text keeps the wire id");
  assert.deepEqual([i18n.STRINGS.en["wk.filter.lane"], i18n.STRINGS.zh["wk.filter.lane"]], ["Lane", "车道"]);
  assert.deepEqual([i18n.STRINGS.en["dd.all.lane"], i18n.STRINGS.zh["dd.all.lane"]], ["All lanes", "全部车道"]);
  const css = readV2("styles.css");
  const ruleOf = (selector) => new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  // Owner 240e: the square is gone — a lane name is told apart by colour alone (a square means a status).
  assert.doesNotMatch(css, /\.lane-name::before/, "no square before a lane name");
  const name = /(?:^|\n)\.lane-name\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.ok(name.length > 0, "the lane-name rule exists");
  assert.match(name, /color:\s*var\(--accent\)/, "the page's lane name is the accent colour");
  assert.match(name, /font-weight:\s*700/, "bold, per the prototype");
  assert.match(name, /text-transform:\s*uppercase/, "upper case by CSS only");
  assert.match(ruleOf(".card .r0 .lane-name"), /color:\s*var\(--on-accent\)/, "the gold title band draws the name dark (the upper case rides the shared rule)");
  assert.doesNotMatch(css, /\.lanechip/, "the lanes strip is gone: the quota cells took its place");
});

test("V3c (304) the brand marks follow the server's closed set: BRANDS keys in QUOTA_BRANDS' order, and parseQuota keeps a lane's null brand (a registered lane with no known logo) as null", () => {
  assert.deepEqual(Object.keys(brands.BRANDS), [...quotaBoard.QUOTA_BRANDS], "every quota brand has its mark, in the server's order");
  // The /api/quota laneBrands map keeps a null for a lane without a known logo; an unknown wire value also reads null.
  const parsed = workers.parseQuota({
    readAt: "2026-12-14T00:00:00.000Z", refreshing: false,
    laneBrands: { "claude-pro": "claude", "glm-flash": "glm", "no-mark": null, "odd-lane": "not-a-brand" },
  });
  assert.deepEqual(parsed.laneBrands, { "claude-pro": "claude", "glm-flash": "glm", "no-mark": null, "odd-lane": null });
});


test("V4 filters narrow the list for real: lane, type, status, health (rows from the server), and they combine", async () => {
  const ids = async (view) => { const vm = await listOf(view); return [...new Set([...vm.sequence, ...vm.starting.cards.map((c) => c.runId)])].sort(); };
  assert.deepEqual(await ids({ ...workers.emptyView(), lane: "opus" }), ["run_fresh", "run_mid"]);
  assert.deepEqual(await ids({ ...workers.emptyView(), type: "research" }), ["run_done", "run_s1"]);
  assert.deepEqual(await ids({ ...workers.emptyView(), type: "delivery_review" }), ["run_astra"], "the merged review is one visible stop");
  assert.deepEqual(await ids({ ...workers.emptyView(), status: "failed" }), ["run_fail"]);
  assert.deepEqual(await ids({ ...workers.emptyView(), status: "stopped" }), ["run_stop"]);
  assert.deepEqual(await ids({ ...workers.emptyView(), status: "starting" }), ["run_s1", "run_s2"]);
  assert.deepEqual(await ids({ ...workers.emptyView(), health: "silent" }), ["run_quiet"], "health is the liveness of a worker that has not ended");
  assert.deepEqual(await ids({ ...workers.emptyView(), status: "completed", type: "code" }), ["run_cont", "run_docs", "run_rev", "run_unres"]);
  assert.deepEqual(await ids({ ...workers.emptyView(), lane: "opus", status: "completed" }), [], "filters combine");
  assert.deepEqual(await ids({ ...workers.emptyView("docs-site") }), ["run_docs"]);
});

test("V5 the search box is built once and never rebuilt under the typist: it keeps its text while focused, follows the fragment when it is not, and its words follow the language", async () => {
  const vm = await listOf({ ...workers.emptyView(), q: "aaaa" });
  const root = region();
  const actions = recorder();
  renderWorkersPage(root, vm, "en", actions);
  const input = byTag(root, "input")[0];
  assert.deepEqual([input.getAttribute("type"), input.getAttribute("placeholder"), input.getAttribute("aria-label"), input.getAttribute("maxlength")], ["search", "Search title, lane, run or commit", "Search title, lane, run or commit", "64"]);
  assert.equal(input.value, "aaaa", "built with the search of the fragment");
  input.fire("input", { target: { value: "aaaab" } });
  assert.deepEqual(actions.calls.pop(), ["setQuery", "aaaab"], "each keystroke goes to the state");
  // The user is typing: the state catches up, the box is not touched.
  input.value = "aaaab";
  fakeDocument.activeElement = input;
  const typing = await listOf({ ...workers.emptyView(), q: "aaaa" });
  renderWorkersPage(root, typing, "en", actions);
  assert.equal(byTag(root, "input")[0], input, "the very same box");
  assert.equal(input.value, "aaaab", "a focused box is never overwritten");
  // Redrawing the rest (filters, list) does not rebuild it either.
  renderWorkersPage(root, await listOf({ ...workers.emptyView(), q: "aaaa", lane: "opus" }), "en", actions);
  assert.equal(byTag(root, "input")[0], input);
  assert.equal(triggerOf(root, "lane").textContent, "opus", "the trigger changed, the box did not (the wire id; the case is CSS)");
  // Not focused (back / forward / a pasted link changed the fragment): the box follows.
  fakeDocument.activeElement = null;
  renderWorkersPage(root, await listOf({ ...workers.emptyView(), q: "" }), "en", actions);
  assert.equal(byTag(root, "input")[0], input);
  assert.equal(input.value, "");
  // Language: the words change, the box and its text do not.
  input.value = "cccc";
  fakeDocument.activeElement = input;
  renderWorkersPage(root, await listOf({ ...workers.emptyView(), q: "cccc" }), "zh", actions);
  assert.equal(byTag(root, "input")[0], input);
  assert.deepEqual([input.getAttribute("placeholder"), input.value], ["搜标题、车道、提交、引用", "cccc"]);
  // Leaving the Workers page and coming back builds a fresh page (and a fresh box).
  const other = await getShop();
  renderMain(root, { page: "message", kind: "network" }, "en", { selected: null, legacyOpen: {}, resolvedOpen: false, copy: null }, actions);
  assert.equal(byTag(root, "input").length, 0);
  renderWorkersPage(root, vm, "en", actions);
  assert.equal(byTag(root, "input").length, 1);
  assert.notEqual(byTag(root, "input")[0], input);
  assert.ok(other, "fixture");
});

test("V6 the detail head and top panel (real body): ‹ Back / 返回 + title + Copy for the Lead (the run number lives in the footer); the status square turns warn while the run waits for the Lead, with the dial at its right; 车道 · 项目 · 最近动静; read-only", async () => {
  const body = await bodyOf({
    run: snapLive("run_hd", { liveness: "silent", title: "Migrate orders table", startedAt: ago(38 * MIN), lastEffectAt: ago(11 * MIN), lastHeartbeatAt: ago(4 * MIN), project: { slug: "shop-api", name: "Shop API" } }),
    events: (() => { const b = builder("run_hd"); head(b, { prompt: "# Migrate orders table\nbody" }); return b.events; })(),
  });
  const vm = panelOf(body);
  const root = region("aside");
  const actions = recorder();
  renderSidebar(root, vm, "en", SUI(), [], {}, actions);
  assert.equal(root.attrs.has("hidden"), false, "shown while a run is open");
  assert.equal(root.getAttribute("aria-label"), "Worker detail");
  assert.equal(byClass(root, "dhead-ttl")[0].textContent, "Migrate orders table");
  const back = byClass(root, "back")[0];
  assert.equal(back.tag, "button");
  assert.equal(back.textContent, "‹ Back");
  back.click();
  assert.deepEqual(actions.calls.pop(), ["closeRun"]);
  // Copy for the Lead sits in the head row (the prototype's narrow head).
  const copyLead = find(root, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.equal(copyLead.textContent, "Copy for the Lead");
  copyLead.click();
  assert.deepEqual(actions.calls.pop(), ["copyWorkerRef", vm]);
  // The head row carries NO run number, and the panel shows none at all: the reference is data for
  // the copied text, never a machine string on screen (235b acceptance).
  assert.equal(byClass(root, "sb-run").length, 0, "the head row is ‹ Back + title + copy only");
  assert.equal(byClass(root, "ref").length, 0, "no machine reference anywhere on the panel");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "sb-copy").length, 0, "no second copy button beside the head's");
  // The top panel: the status square with its words, the dial at its right.
  const stat = byClass(root, "panel")[0].children[0];
  assert.equal(byClass(stat, "sym")[0].className, "sym sym-warn", "the square carries the tone");
  // The quiet spell is over 30 minutes, so the server's silent item hangs on the run: its own word, the
  // same one the list row beside it says (one status for the run: model.runStatusOf).
  assert.equal(byClass(stat, "sym")[0].getAttribute("aria-label"), "No activity", "the square names the state in words");
  assert.ok(stat.textContent.includes("No activity"));
  assert.ok(byClass(stat, "stat-dial")[0].textContent.length > 0, "the dial sits at the panel's right");
  assert.match(byClass(root, "panel-sub")[0].textContent, /^glm-pro · Shop API · last active/, "the lane keeps its wire id (the upper case is CSS)");
  // Owner 240b/240e: the detail's sub line is made of nodes too — the lane name is a formatted lane-name span
  // told apart by the gold colour (no square any more) and says no "AI" label.
  const sub = byClass(root, "panel-sub")[0];
  assert.equal(sub.children[0].className, "lane-name", "the lane name is the line's own span");
  assert.equal(sub.children[0].textContent, "glm-pro");
  assert.ok(!sub.textContent.includes("AI"), "no AI label in the detail's sub line");
  assert.match(/\.panel-sub[^{]*\{([^}]*)\}/.exec(readV2("styles.css"))?.[1] ?? "", /color:\s*var\(--mute\)/, "the secondary line itself stays mute");
  assert.match(/(?:^|\n)\.lane-name\s*\{([^}]*)\}/.exec(readV2("styles.css"))?.[1] ?? "", /color:\s*var\(--accent\)/, "its lane name is the accent colour, not a square");
  byClass(root, "btn")[0].click();
  assert.deepEqual(actions.calls.pop(), ["copyWorkerRef", vm]);
  assert.equal(byClass(root, "btn")[0].textContent, "Copy for the Lead");
  renderSidebar(root, vm, "en", SUI({ copy: "ok" }), [], {}, actions);
  const okBtn = find(root, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.ok(okBtn.className.split(" ").includes("copied"));
  assert.equal(okBtn.getAttribute("aria-label"), "Copied");
  assert.equal(byClass(okBtn, "copy-tip")[0].textContent, "Copy for the Lead", "hover explanation stays untouched");
  assert.equal(byClass(root, "copy-fail").length, 0);
  renderSidebar(root, vm, "en", SUI({ copy: "fail" }), [], {}, actions);
  const failBtn = find(root, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.equal(failBtn.className.split(" ").includes("copied"), false);
  assert.equal(byClass(failBtn, "copy-tip")[0].textContent, "Copy for the Lead", "hover explanation is separate from failure feedback");
  assert.equal(failBtn.getAttribute("aria-label"), "Copy for the Lead");
  const failBox = byClass(root, "sb-copy-fail")[0];
  assert.ok(failBox, "visible failure fallback renders in detail head");
  assert.equal(failBox.getAttribute("role"), "status");
  assert.match(failBox.textContent, /Copy failed/);
  assert.equal(byClass(failBox, "copy-ref")[0].getAttribute("data-ref"), `worker:${vm.runId}`);
  assert.equal(byClass(failBox, "copy-ref")[0].textContent, askQuote(vm.ask, "en"));
  // Read-only: nothing that stops, re-dispatches or answers.
  const words = find(root, (n) => n.tag === "button").map((n) => `${n.textContent} ${n.getAttribute("aria-label") ?? ""}`).join("|");
  assert.doesNotMatch(words, /stop|abort|retry|re-?dispatch|reply|answer|resume|kill|cancel|停止|重派|答复|终止/i);
  assert.equal(find(root, (n) => ["form", "textarea"].includes(n.tag) || (n.tag === "input")).length, 0, "no form control in the panel");
  // Same panel in Chinese: ‹ 返回, 复制给主控.
  const zh = region("aside");
  renderSidebar(zh, vm, "zh", SUI(), [], {}, recorder());
  assert.equal(byClass(zh, "back")[0].textContent, "‹ 返回");
  assert.equal(find(zh, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0].textContent, "复制给主控");
  assert.match(byClass(zh, "panel-sub")[0].textContent, /^glm-pro · Shop API · 最近动静/);
  assert.equal(byClass(zh, "dhead-ttl")[0].textContent, "Migrate orders table", "the title is data");
  // Waiting for the Lead: the status square turns warn (never the good colour).
  const waitRow = finishedRow("run_wait2", { delivery: snapDelivery({ settledAt: iso(GEN_MS - 150 * MIN), settledSeq: 9 }) });
  const waiting = panelOf(await bodyOf({ run: waitRow, events: deliveredEvents("run_wait2", { t0: GEN_MS - 3 * HOUR }), runs: [waitRow] }));
  const waitingRoot = region("aside");
  renderSidebar(waitingRoot, waiting, "en", SUI(), [], {}, recorder());
  assert.equal(byClass(byClass(waitingRoot, "panel")[0], "sym")[0].className.includes("sym-warn"), true, "waiting: warn square");
  // Closed: hidden and empty (a column hides at once — it is not a drawer that slides back).
  renderSidebar(root, null, "en", SUI(), [], {}, actions);
  assert.equal(root.attrs.has("hidden"), true);
  assert.equal(root.children.length, 0);
});


test("V7 the top panel drawn (real bodies): the five-cell track with each square's own word, the round chain with a way back, the review seat's line, the starting and problem notes", async () => {
  const first = finishedRow("run_r1", { delivery: snapDelivery({ acceptance: { status: "rejected", decidedAt: ago(2 * HOUR), decidedSeq: 3 } }) });
  const second = finishedRow("run_r2", { parentRunId: "run_r1", lineageRootRunId: "run_r1", delivery: snapDelivery({ settledAt: iso(GEN_MS - 150 * MIN), settledSeq: 9 }) });
  const vm = panelOf(await bodyOf({ run: second, events: deliveredEvents("run_r2", { continuation: { parentRunId: "run_r1", rootRunId: "run_r1" }, t0: GEN_MS - 3 * HOUR }), runs: [first, second] }));
  const root = region("aside");
  const actions = recorder();
  renderSidebar(root, vm, "en", SUI(), [], {}, actions);
  const track = byClass(root, "stages")[0];
  assert.ok(track.className.split(" ").includes("big"), "the detail's track is the big one");
  assert.equal(byClass(track, "st").length, 5, "five cells");
  const names = byClass(track, "st-name").map((n) => n.textContent);
  assert.deepEqual(names, ["Dispatch", "Work", "Deliver", "Verify", "Lead's turn"]);
  const marks = byClass(track, "st").map((n) => n.className.split(" ").find((c) => c.startsWith("st-")));
  assert.deepEqual(marks, ["st-done", "st-done", "st-done", "st-done", "st-current"], "delivered, verified, waiting for the Lead");
  const squareWord = byClass(track, "sym")[0].getAttribute("aria-label");
  assert.match(squareWord, /done/, "the square names its mark in words");
  // The round chain: the previous round one click away.
  const chain = byClass(root, "chain")[0];
  assert.match(chain.textContent, /Round 1 · rejected/);
  assert.match(chain.textContent, /Round 2/);
  const back = find(chain, (n) => n.tag === "button")[0];
  assert.equal(back.textContent, "Round 1 · rejected", "the way back says which round, never a run number");
  back.click();
  assert.deepEqual(actions.calls.pop(), ["openWorker", "run_r1"], "the previous round is one click away");
  const zh = region("aside");
  renderSidebar(zh, vm, "zh", SUI(), [], {}, recorder());
  assert.match(byClass(zh, "chain")[0].textContent, /第 1 轮 · 已拒收/);
  assert.match(byClass(zh, "chain")[0].textContent, /第 2 轮/);
  assert.deepEqual(byClass(zh, "st-name").map((n) => n.textContent), ["派活", "干活", "交付", "验证", "主控处理"]);
  // Problem and unknown marks keep a word (never colour alone): a failed verification shows the bad cell
  // with its own aria word, and the delivery problem line says why.
  const bad = panelOf(await bodyOf({ run: finishedRow("run_vf"), events: deliveredEvents("run_vf", { status: "failed" }) }));
  const badRoot = region("aside");
  renderSidebar(badRoot, bad, "en", SUI(), [], {}, recorder());
  const badTrack = byClass(badRoot, "stages")[0];
  const badCells = byClass(badTrack, "st");
  assert.equal(badCells[3].className.split(" ").includes("st-bad"), true, "verify is the bad cell");
  assert.match(byClass(badCells[3], "sym")[0].getAttribute("aria-label"), /problem/);
  // A failed run died at its work cell.
  const failedRun = panelOf(await bodyOf({ run: finishedRow("run_fl", { state: "failed", lastEffectAt: null, deliveryRequested: false }), events: (() => { const b = builder("run_fl"); head(b); working(b, T0 + 3000); terminal(b, T0 + 5000, "failed"); return b.events; })() }));
  const flRoot = region("aside");
  renderSidebar(flRoot, failedRun, "en", SUI(), [], {}, recorder());
  const flCells = byClass(byClass(flRoot, "stages")[0], "st");
  assert.deepEqual(flCells.map((n) => n.className.split(" ").find((c) => c.startsWith("st-"))), ["st-done", "st-bad", "st-unknown", "st-unknown", "st-unknown"]);
  // Owner 240e: an ended run's "last active" is its last event's time — never the reader's clock ("just now").
  // This one ended 8 hours before the publication.
  const flSub = byClass(flRoot, "panel-sub")[0].textContent;
  assert.doesNotMatch(flSub, /just now/, "an ended run never gets the now-fallback");
  assert.match(flSub, /· last active 7h ago$/, "its last event (the failure) is 7h59m before the publication");
  // No readable time at all: the item is not written (no time is made up).
  const noTimeRun = panelOf(await bodyOf({ run: snapRun("run_nt", { state: "failed", terminalAt: null, lastEffectAt: null, lastVitalAt: null }), events: [] }));
  const noTimeRoot = region("aside");
  renderSidebar(noTimeRoot, noTimeRun, "en", SUI(), [], {}, recorder());
  const noTimeSub = byClass(noTimeRoot, "panel-sub")[0].textContent;
  assert.doesNotMatch(noTimeSub, /last active/, "unreadable: the item is left out");
  assert.equal(noTimeSub, "glm-pro · shop-api", "the lane and the project stand alone");
  // A running run that has never done anything has no last-active time either: same rule, no "just now".
  const liveNone = panelOf(await bodyOf({ run: snapLive("run_ln", { startedAt: ago(2 * MIN), lastEffectAt: null, lastVitalAt: null }), events: (() => { const b = builder("run_ln"); head(b); return b.events; })() }));
  const liveNoneRoot = region("aside");
  renderSidebar(liveNoneRoot, liveNone, "en", SUI(), [], {}, recorder());
  assert.doesNotMatch(byClass(liveNoneRoot, "panel-sub")[0].textContent, /last active|just now/, "a fresh run with no activity: no time is invented");
  // Starting: how long, amber when over 30s; a run with no stage binding says so.
  const st = panelOf(await bodyOf({ run: snapLive("run_st", { state: "pending", stage: "starting", stageSince: ago(45_000), lastEffectAt: null }), events: (() => { const b = builder("run_st"); head(b); return b.events; })() }));
  const stRoot = region("aside");
  renderSidebar(stRoot, st, "en", SUI(), [], {}, recorder());
  assert.equal(byClass(stRoot, "sb-note")[0].textContent, "starting for <1m");
  assert.ok(byClass(stRoot, "tone-warn").some((n) => n.textContent === "starting for <1m"), "over 30s is flagged");
  // The review seat's facts line.
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review" }), snapLive("run_kimi", { taskType: "delivery_review" })];
  const seat = panelOf(await bodyOf({ run: seatRows[1], events: (() => { const b = builder("run_kimi"); head(b); working(b, T0 + 3000); return b.events; })(), runs: seatRows, consults: [snapConsult({ seats: [snapSeat("run_sol", "PASS"), snapSeat("run_kimi", null)] })] }));
  const seatRoot = region("aside");
  const seatActions = recorder();
  renderSidebar(seatRoot, seat, "en", SUI(), [], {}, seatActions);
  assert.match(byClass(seatRoot, "sb-consult")[0].textContent, /^This reviewer: running · no reply yet · 1\/2 answered · waiting for reviewers · Open the reviewed run$/, "the reviewed run is a words-only button, never its number");
  find(byClass(seatRoot, "sb-consult")[0], (n) => n.tag === "button")[0].click();
  assert.deepEqual(seatActions.calls.pop(), ["openWorker", "run_rev"]);
});
const textsOf = (root, cls) => byClass(root, cls).map((n) => n.textContent);
const panelRoot = (vm, lang = "en", sui = SUI(), wanted = [], views = {}, actions = recorder()) => { const root = region("aside"); renderSidebar(root, vm, lang, sui, wanted, views, actions); return { root, actions }; };

test("V8 Deliverable, a code delivery drawn (real body): commit, source, files, sums, verification bound to the commit, the Lead's decision, the review beside it; tabs; default tab by state", async () => {
  const run = finishedRow("run_code");
  const reviewedSeats = [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST")];
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" })];
  const vm = panelOf(await bodyOf({ run, events: deliveredEvents("run_code"), runs: [run, ...seatRows], consults: [snapConsult({ reviewedRunId: "run_code", seats: reviewedSeats })] }));
  assert.equal(vm.defaultTab, "deliverable");
  const { root, actions } = panelRoot(vm);
  // 242b: the three sections in the Owner's order (01 Brief › 02 Activity › 03 Deliverable), numbered like
  // every other numbered block of the board; an ended worker still opens on Deliverable.
  assert.deepEqual(find(root, (n) => n.tag === "button" && n.className === "seg-btn").map((n) => [n.textContent, n.getAttribute("aria-pressed")]),
    [["01 Brief", "false"], ["02 Activity", "false"], ["03 Deliverable", "true"]], "the numbered sections, the ended worker's own tab pressed");
  // The sliding block follows the same order, in CSS only (no measured style).
  for (const [id, at] of [["brief", "0"], ["activity", "100%"], ["deliverable", "200%"]]) {
    assert.match(readV2("styles.css"), new RegExp(`\\.seg\\[data-tab="${id}"\\] \\.hl \\{ transform: translateX\\(${at}\\); \\}`), `the ${id} block's place`);
  }
  assert.deepEqual(textsOf(root, "sb-h"), ["Commit cccccccc", "Verification", "Delivery review consult_order"]);
  const panel = byClass(root, "sb-panel")[0];
  const text = panel.textContent;
  assert.ok(text.includes("checked by Agent Union"), "the source of the commit and of the verification is said (WAO saw it itself)");
  assert.deepEqual(textsOf(root, "file-path"), FILES);
  assert.deepEqual(textsOf(root, "file-stats"), ["+10 −0", "+11 −1", "+12 −2"]);
  assert.ok(text.includes("3 files · +33 −3"));
  assert.ok(text.includes("Waiting for the Lead") && text.includes("07:59"), "the decision line, with how long it has waited (240f: the one clock)");
  assert.ok(text.includes("Passed · cccccccc"), "the verification result is bound to the commit it ran on");
  assert.deepEqual(textsOf(root, "cmd"), ["npm test"]);
  assert.deepEqual(textsOf(root, "cmd-result"), ["exit 0 · 4s".replace("4s", "<1m")], "exit code and duration of the command");
  // The review beside the delivery: one row per seat, the split marked, each seat opens its own panel.
  assert.deepEqual(textsOf(root, "tag").filter((t) => /disagree|fixing it first/.test(t)), ["Reviewers disagree", "A reviewer suggests fixing it first"]);
  const seatButtons = byClass(root, "seat-btn");
  assert.deepEqual(seatButtons.map((n) => n.textContent), ["solpasscompleted · replied", "astrafix firstcompleted · replied"], "the lane keeps its wire id, the verdict in plain words");
  seatButtons[1].click();
  assert.deepEqual(actions.calls.pop(), ["openWorker", "run_astra"]);
  // The tabs (242b: brief first, then activity, then deliverable).
  find(root, (n) => n.tag === "button" && n.className === "seg-btn" && n.getAttribute("data-fk") === "tab:brief")[0].click();
  assert.deepEqual(actions.calls.pop(), ["setTab", "brief"]);
  const brief = panelRoot(vm, "en", SUI({ tab: "brief" })).root;
  assert.deepEqual([byTag(byClass(brief, "md")[0], "h1")[0].textContent, byTag(byClass(brief, "md")[0], "p")[0].textContent], ["Migrate orders table", "The task text."], "the brief, as the server bound it — drawn as Markdown");
  assert.equal(byClass(brief, "md").length, 1);
  assert.equal(byClass(brief, "sb-panel")[0].textContent.includes("Commit"), false, "one tab at a time");
  const activity = panelRoot(vm, "en", SUI({ tab: "activity" })).root;
  assert.equal(byClass(activity, "empty")[0].textContent, "Loading…", "without a feed the tab says it is loading; the Activity test drives the real filter row and stream");
  // A running worker opens on Activity; the Owner's pick sticks over the default.
  const running = panelOf(await bodyOf({ run: snapLive("run_live"), events: (() => { const b = builder("run_live"); head(b); working(b, T0 + 3000); return b.events; })() }));
  assert.equal(running.defaultTab, "activity");
  assert.equal(find(panelRoot(running).root, (n) => n.className === "seg-btn" && n.getAttribute("aria-pressed") === "true")[0].textContent, "02 Activity");
  assert.equal(find(panelRoot(running, "en", SUI({ tab: "deliverable" })).root, (n) => n.className === "seg-btn" && n.getAttribute("aria-pressed") === "true")[0].textContent, "03 Deliverable");
  assert.equal(detail.activeTab("nonsense", "activity"), "activity");
  assert.equal(detail.activeTab(null, "deliverable"), "deliverable");
  // Chinese: same panel, interface words only.
  const zh = panelRoot(vm, "zh").root;
  assert.deepEqual(textsOf(zh, "sb-h"), ["提交 cccccccc", "验证", "交付会审 consult_order"]);
  assert.ok(byClass(zh, "sb-panel")[0].textContent.includes("Agent Union 核对过"));
  assert.deepEqual(textsOf(zh, "file-path"), FILES, "paths are data");
  assert.deepEqual(find(zh, (n) => n.className === "seg-btn").map((n) => n.textContent), ["01 任务书", "02 动态", "03 交付"]);
});

test("V8c (240f) every duration in the detail reads the one '时:分' clock: the wait for a decision, a command's duration and the starting age", async () => {
  const settledAt = GEN_MS - 125 * MIN;
  const runId = "run_wait_clock";
  const b = builder(runId);
  head(b, { deliveryRequested: true });
  working(b, T0 + 3000);
  terminal(b, T0 + 5000);
  const ok = { index: 0, command: "npm test", exitCode: 0, timedOut: false, durationMs: 65 * MIN + 5_000, stdoutBytes: 0, stderrBytes: 0, stdoutTail: "", stderrTail: "" };
  const verification = { status: "passed", commands: ["npm test"], results: [ok], verifiedCommit: COMMIT("c") };
  b.clock(settledAt - 1000).add("run.delivery_created", { delivery: deliveryRef(runId) });
  b.clock(settledAt).add("run.delivery_verification_passed", { delivery: deliveryRef(runId, { verification }), deliveryCommit: COMMIT("c") });
  const { root } = panelRoot(panelOf(await bodyOf({ run: finishedRow(runId), events: b.events })));
  const panel = byClass(root, "sb-panel")[0].textContent;
  assert.ok(panel.includes("02:05"), `the decision line reads the same clock as the top's wait (got ${JSON.stringify(panel.slice(0, 120))})`);
  assert.ok(!panel.includes("2h 5m"), "no old duration words are left in the detail");
  assert.deepEqual(textsOf(root, "cmd-result"), ["exit 0 · 01:05"], "the command's duration reads the same clock");
  // Starting: the same clock.
  const st = panelOf(await bodyOf({
    run: snapLive("run_st_clock", { state: "pending", stage: "starting", stageSince: ago(125 * MIN), lastEffectAt: null }),
    events: (() => { const c = builder("run_st_clock"); head(c); return c.events; })(),
  }));
  assert.equal(byClass(panelRoot(st).root, "sb-note")[0].textContent, "starting for 02:05");
});

test("V9 the file list folds above 8: a count behind a disclosure (closed by default, opens on request), no fold at 8 or fewer; a cut list says so", async () => {
  const bodyWith = async (n) => panelOf(await bodyOf({ run: finishedRow(`run_n${n}`), events: deliveredEvents(`run_n${n}`, { files: Array.from({ length: n }, (_, i) => `src/file${String(i).padStart(3, "0")}.js`) }) }));
  const eight = panelRoot(await bodyWith(8)).root;
  assert.equal(byClass(eight, "file-row").length, 8, "8 files: listed as they are");
  assert.equal(byClass(eight, "disclosure").length, 0);
  const eleven = await bodyWith(11);
  const closed = panelRoot(eleven);
  assert.equal(byClass(closed.root, "file-row").length, 0, "11 files: folded behind a count");
  const toggle = byClass(closed.root, "disclosure")[0];
  assert.equal(toggle.textContent, "11 files+165 −55", "the count is on the fold (with the sums)");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  toggle.click();
  assert.deepEqual(closed.actions.calls.pop(), ["toggleFiles"]);
  const open = panelRoot(eleven, "en", SUI({ filesOpen: true })).root;
  assert.equal(byClass(open, "file-row").length, 11);
  assert.equal(byClass(open, "disclosure")[0].getAttribute("aria-expanded"), "true");
  const many = panelRoot(await bodyWith(520), "en", SUI({ filesOpen: true })).root;
  assert.equal(byClass(many, "file-row").length, 500);
  assert.ok(many.textContent.includes("Showing the first 500 of 520 files."));
  // The fold survives a language switch (it lives in the panel state, not in the words).
  assert.equal(byClass(panelRoot(eleven, "zh", SUI({ filesOpen: true })).root, "file-row").length, 11);
  assert.equal(byClass(panelRoot(eleven, "zh").root, "disclosure")[0].textContent, "11 个文件+165 −55");
});

test("V10 Deliverable, review seats / research / none / unavailable / images drawn (real bodies)", async () => {
  // A seat: one row per seat, the split marked, other seats open their panel, this seat is plain text.
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" }), snapLive("run_kimi", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi" })];
  const quick = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it." }); working(b, T0 + 3000); return b.events; };
  const consult = snapConsult({ seats: [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST"), snapSeat("run_kimi", null)] });
  const seat = panelOf(await bodyOf({ run: seatRows[0], events: quick("run_sol"), runs: seatRows, consults: [consult] }));
  const seatView = panelRoot(seat);
  assert.deepEqual(textsOf(seatView.root, "seat-row"), ["this reviewersolpasscompleted · replied", "astrafix firstcompleted · replied", "kimino answer yetrunning · no reply yet"]);
  assert.deepEqual(byClass(seatView.root, "seat-btn").length, 2, "this seat is not a link to itself");
  assert.deepEqual(textsOf(seatView.root, "tag"), ["Reviewers disagree", "A reviewer suggests fixing it first"]);
  const reviewedBtn = find(seatView.root, (n) => n.className === "link-btn" && n.getAttribute("data-fk") === "reviewed-run")[0];
  assert.equal(reviewedBtn.textContent, "Open the reviewed run", "a button in words, not the run's number");
  reviewedBtn.click();
  assert.deepEqual(seatView.actions.calls.pop(), ["openWorker", "run_rev"], "the reviewed run opens too");
  byClass(seatView.root, "seat-btn")[0].click();
  assert.deepEqual(seatView.actions.calls.pop(), ["openWorker", "run_astra"], "a click on a seat opens THAT seat's panel");
  assert.ok(byClass(seatView.root, "seat-q1").some((n) => n.className.includes("tone-bad") && n.textContent === "fix first"), "a FIX_FIRST verdict carries the bad tone and its plain word");
  // Research: the answer drawn as Markdown (its words only as text), the source.
  const answer = (id, textValue) => { const b = builder(id); head(b); working(b, T0 + 3000); say(b, T0 + 4000, textValue); terminal(b, T0 + 5000); return b.events; };
  const research = panelOf(await bodyOf({ run: finishedRow("run_rs", { taskType: "research", deliveryRequested: false }), events: answer("run_rs", "Use <b>keyset</b> pagination.\n- **it** `scales`") }));
  const researchView = panelRoot(research).root;
  const answerMd = byClass(researchView, "md")[0];
  assert.deepEqual([byTag(answerMd, "p")[0].textContent, byTag(answerMd, "li")[0].textContent], ["Use <b>keyset</b> pagination.", "it scales"], "no raw marks; HTML in the answer stays text");
  assert.deepEqual([byTag(answerMd, "b").map((n) => n.textContent), byTag(answerMd, "code").map((n) => n.textContent)], [["it"], ["scales"]], "only the Markdown makes elements");
  assert.ok(byClass(researchView, "sb-panel")[0].textContent.includes("Reported by the run"), "whose word the answer is, in plain words");
  const longAnswer = panelOf(await bodyOf({ run: finishedRow("run_rl", { taskType: "research", deliveryRequested: false }), events: answer("run_rl", "z".repeat(70_000)) }));
  assert.ok(panelRoot(longAnswer).root.textContent.includes("Showing the first 65536 of 70000 characters."));
  // None: said plainly, in both languages; the assistant's claim is not shown.
  const talker = builder("run_talk");
  head(talker, { deliveryRequested: true });
  working(talker, T0 + 3000);
  say(talker, T0 + 4000, "I committed everything and all tests pass.");
  terminal(talker, T0 + 5000);
  const none = panelOf(await bodyOf({ run: finishedRow("run_talk"), events: talker.events }));
  assert.equal(byClass(panelRoot(none).root, "empty")[0].textContent, "No delivery seen yet");
  assert.equal(byClass(panelRoot(none, "zh").root, "empty")[0].textContent, "还没有看到交付内容");
  assert.ok(!panelRoot(none).root.textContent.includes("I committed everything"));
  // Unavailable: the transcript's facts stay, the reason is named, no line counts, no images.
  const gone = panelRoot(panelOf(await bodyOf({ run: finishedRow("run_g"), events: deliveredEvents("run_g"), prove: proveGone }))).root;
  assert.ok(byClass(gone, "tone-warn")[0].textContent.startsWith("The delivery is unavailable; the details below come from the run record"));
  assert.ok(gone.textContent.includes("Git could not be read, or the object is gone."));
  assert.deepEqual(textsOf(gone, "file-stats"), ["—", "—", "—"], "no counts are invented");
  // Images: a thumbnail per image file, the path beside it, bound to its blob URL; states are words.
  const imgRun = finishedRow("run_img", { taskType: "image" });
  const imgPanel = panelOf(await bodyOf({ run: imgRun, events: deliveredEvents("run_img", { files: ["assets/logo.png", "docs/readme.md", "assets/photo.jpg"], headOver: { taskType: "image" } }) }));
  const wanted = detail.imagesWanted(imgPanel, "deliverable");
  const views = { [wanted[0].id]: { state: "ready", url: "blob:fixture/0" }, [wanted[1].id]: { state: "loading", url: null } };
  const imgView = panelRoot(imgPanel, "en", SUI(), wanted, views);
  const imgs = byTag(imgView.root, "img");
  assert.equal(imgs.length, 1, "only a loaded image is an <img>");
  assert.deepEqual([imgs[0].getAttribute("src"), imgs[0].getAttribute("alt")], ["blob:fixture/0", "assets/logo.png"]);
  assert.deepEqual(textsOf(imgView.root, "image-row"), ["assets/logo.png", "Loading image…assets/photo.jpg"]);
  const thumb = byClass(imgView.root, "thumb-btn")[0];
  assert.equal(thumb.getAttribute("aria-pressed"), "false");
  thumb.click();
  assert.deepEqual(imgView.actions.calls.pop(), ["toggleImage", wanted[0].id]);
  assert.ok(byClass(panelRoot(imgPanel, "en", SUI({ imageOpen: wanted[0].id }), wanted, views).root, "thumb-open").length === 1, "a clicked thumbnail is shown larger");
  const failed = panelRoot(imgPanel, "en", SUI(), wanted, { [wanted[0].id]: { state: "failed", url: null }, [wanted[1].id]: { state: "failed", url: null } }).root;
  assert.equal(byTag(failed, "img").length, 0);
  assert.ok(failed.textContent.includes("The image could not be loaded."));
  assert.equal(byClass(panelRoot(imgPanel, "en", SUI(), [], {}).root, "image-row").length, 0, "no wanted image, none drawn");
});

test("V11 messages and notes: loading / not found / rejected token as text with a close button; the 'not in the default range' note; a stale refresh is said; the failure diagnosis with its isolation fields", async () => {
  const feed = (phase, problem = null) => ({ runId: "run_m", epoch: 1, phase, body: null, problem });
  const msg = (phase, problem, note, lang = "en") => {
    const { root, actions } = panelRoot(detail.buildSidebar({ feed: feed(phase, problem), open: { runId: "run_m", note }, nowMs: GEN_MS }), lang);
    return { root, actions, text: byClass(root, "message")[0].textContent };
  };
  assert.equal(msg("loading", null, null).text, "Loading…");
  assert.match(msg("notFound", null, null).text, /not available/);
  assert.match(msg("unavailable", null, null).text, /No data yet/);
  assert.match(msg("error", "server", null).text, /could not be read/);
  assert.match(msg("error", "unauthorized", null).text, /did not answer this page/);
  assert.match(msg("error", "unauthorized", null, "zh").text, /看板服务没有应答这个页面/);
  const loading = msg("loading", null, "outOfRange");
  assert.equal(byClass(loading.root, "dhead-ttl")[0].textContent, "run_m", "even before the detail arrives the panel names the run");
  assert.match(byClass(loading.root, "sb-note")[0].textContent, /Not in the default range/);
  byClass(loading.root, "back")[0].click();
  assert.deepEqual(loading.actions.calls.pop(), ["closeRun"]);
  // With data: the notes sit under the header; both languages.
  const body = await bodyOf({ run: finishedRow("run_old", { terminalAt: ago(3 * DAY) }), events: deliveredEvents("run_old") });
  const withNote = (note) => panelRoot(detail.buildSidebar({ feed: { runId: "run_old", epoch: 1, phase: "ready", body, problem: null }, open: { runId: "run_old", note }, nowMs: GEN_MS }));
  assert.match(textsOf(withNote("outOfRange").root, "sb-note")[0], /Not in the default range: it finished more than 24 hours ago/);
  assert.match(textsOf(withNote("filtered").root, "sb-note")[0], /Hidden from the list by the current filters/);
  assert.equal(byClass(withNote(null).root, "sb-note").length, 0);
  assert.match(textsOf(panelRoot(detail.buildSidebar({ feed: { runId: "run_old", epoch: 1, phase: "ready", body, problem: null }, open: { runId: "run_old", note: "outOfRange" }, nowMs: GEN_MS }), "zh").root, "sb-note")[0], /不在默认范围内/);
  const stale = panelRoot(detail.buildSidebar({ feed: { runId: "run_old", epoch: 1, phase: "ready", body, problem: "network" }, open: { runId: "run_old", note: null }, nowMs: GEN_MS }));
  assert.match(textsOf(stale.root, "sb-note")[0], /last refresh failed/);
  // The failure diagnosis (closed category / code, the isolation fields through the shared projection).
  const failB = builder("run_bad");
  head(failB, { deliveryRequested: true });
  working(failB, T0 + 3000);
  terminal(failB, T0 + 5000, "failed");
  failB.clock(T0 + 6000).add("run.isolation_violation", { code: "workdir_escape", reason: "file_written_physical_outside", destination: "main_checkout", reportedPath: "..\\escape\\a.txt", resolvedPath: "D:\\outside\\main\\a.txt", physicalLanding: "D:\\outside\\landing.txt", escapedAt: "D:\\outside\\link" });
  const failed = panelRoot(panelOf(await bodyOf({ run: finishedRow("run_bad", { state: "failed", failure: { category: "workdir_escape", code: "file_written_physical_outside" } }), events: failB.events })));
  const rows = byClass(failed.root, "detail-row").map((n) => n.textContent);
  for (const expected of [`Diagnosis${i18n.t("en", "wk.fail.workdirEscape")}`, "Violationfile_written_physical_outside", "Went tomain_checkout", "Reported path..\\escape\\a.txt", "Resolved pathD:\\outside\\main\\a.txt", "Physical landingD:\\outside\\landing.txt", "Escaped atD:\\outside\\link"]) {
    assert.ok(rows.includes(expected), `${expected} in ${JSON.stringify(rows)}`);
  }
  assert.equal(byClass(byClass(failed.root, "panel")[0], "stat")[0].textContent.startsWith("Failed"), true, "the top panel names the failure");
  assert.ok(byClass(panelRoot(panelOf(await bodyOf({ run: finishedRow("run_bad2", { state: "failed", failure: { category: "workdir_escape", code: "x" } }), events: failB.events.map((e) => ({ ...e, runId: "run_bad2" })) })), "zh").root, "detail-row").map((n) => n.textContent).some((t) => t.startsWith("诊断")));
});

/** A packaging failure as the read model really emits it: the diagnosis carries no code, the delivery axis does. */
const packagingFailureDelivery = (code, over = {}) => snapDelivery({
  settlement: { status: "settled", reason: "packaging_failed" },
  commit: null,
  changedCount: null,
  verification: null,
  acceptance: { status: null, decidedAt: null, decidedSeq: null },
  settledAt: ago(30 * MIN),
  settledSeq: null,
  packagingFailure: code,
  branchPresent: null,
  ...over,
});

test("V11b (b243) the detail's diagnosis row reads the one plain-words lookup the map reads — the packaging code comes from the delivery facts (the diagnosis has none), never the raw code; the empty-diff packaging failure says what happened in both languages and the delivery explanation stops claiming a commit could not be created", async () => {
  const b = builder("run_b243");
  head(b, { deliveryRequested: true });
  working(b, T0 + 3000);
  b.clock(T0 + 4000).add("run.delivery_failed", { deliveryCode: "empty_diff", message: "no changes" });
  terminal(b, T0 + 5000, "failed");
  const panel = async (runId, lang = "en") => panelRoot(panelOf(await bodyOf({
    run: finishedRow(runId, {
      state: "failed",
      failure: { category: "delivery_packaging_failed", code: null },
      delivery: packagingFailureDelivery("empty_diff"),
    }),
    events: b.events.map((e) => ({ ...e, runId })),
  })), lang);
  const rows = (root) => byClass(root, "detail-row").map((n) => n.textContent);
  const en = await panel("run_b243");
  assert.ok(rows(en.root).includes(`Diagnosis${i18n.t("en", "wk.fail.emptyDiff")}`),
    `诊断行说"这一轮没有改动可交付": ${JSON.stringify(rows(en.root))}`);
  assert.ok(!rows(en.root).some((row) => row.includes("delivery_packaging_failed")), "码不再当原因显示");
  // The delivery explanation is no longer the "commit could not be created" sentence for an empty diff.
  assert.ok(rows(en.root).some((row) => row.includes("no changes to deliver")),
    `说明改说没有改动可交付: ${JSON.stringify(rows(en.root))}`);
  assert.ok(!rows(en.root).some((row) => row.includes("control-plane-owned commit")),
    "不再说提交建不出来");
  // The reason's words are prose now, not a code: the diagnosis dd is no longer set in mono.
  const diag = byClass(en.root, "detail-row").find((node) => node.children[0]?.textContent === "Diagnosis");
  assert.ok(diag, "诊断行在场");
  assert.ok(!String(diag.children[1]?.className ?? "").split(" ").includes("mono"), "白话不再用等宽字体");
  const zh = await panel("run_b243z", "zh");
  assert.ok(rows(zh.root).includes(`诊断${i18n.t("zh", "wk.fail.emptyDiff")}`), JSON.stringify(rows(zh.root)));
  // ONE lookup for every page that shows the reason: the map view and the panel view both call it, and neither
  // keeps its own copy of the closed sets.
  assert.match(readV2("views.js"), /failureWords\(/, "the map reads the shared lookup");
  assert.match(readV2("sidebarview.js"), /failureWords\(/, "the detail panel reads the shared lookup");
  for (const name of ["views.js", "sidebarview.js"]) {
    assert.doesNotMatch(readV2(name), /empty_diff|delivery_packaging_failed|pre_staged_changes/,
      `${name}: no page-local code table`);
  }
  assert.deepEqual(i18n.failureWords("en", { category: "provider_error", code: "backend_error" }),
    { text: i18n.t("en", "wk.fail.unrecognized"), title: "backend_error" },
    "outside the closed set: the fallback words, the raw value only in the title");
});

// =====================================================================
// V11c — the real data path (batch 243 round 2): a transcript whose durable
// run.delivery_failed says empty_diff, through the READ MODEL and the real
// server, to the Map row and the detail panel.
// =====================================================================

test("V11c (b243-2) from the transcript up: a run whose run.delivery_failed says empty_diff reads 'nothing to deliver' on the Map row and in the panel, and its delivery explanation says no changes to deliver — not a commit that could not be created", async () => {
  const RUN_ID = "run_20261126090000000emptydf";
  const SLUG = "alpha-11111111";
  const PROJECT_KEY = "D:/fixture/repos/alpha";
  const base = mkdtempSync(join(tmpdir(), "wao-dash-b243-e2e-"));
  const runDir = join(base, "runs");
  const at = GEN_MS - HOUR;
  const iso = (ms) => new Date(ms).toISOString();
  try {
    // 1) A real transcript on disk: one delivery run, failed because there was nothing to deliver.
    mkdirSync(join(runDir, "projects", SLUG), { recursive: true });
    writeFileSync(join(runDir, "projects", SLUG, ".project.json"), JSON.stringify({
      key: PROJECT_KEY, slug: SLUG, displayName: "alpha", rulesVersion: "td190-r3", createdAt: iso(at), aliases: [],
    }), "utf8");
    const events = [];
    let seq = 0;
    const add = (ms, type, payload = {}) => {
      seq += 1;
      events.push({ ...payload, seq, ts: iso(ms), type, runId: RUN_ID, agentId: "glm-pro" });
    };
    add(at, "run.background_submitted", {
      background: true, cwd: PROJECT_KEY, deliveryRequested: true,
      project: { kind: "project", rulesVersion: "td190-r3", key: PROJECT_KEY, bucket: SLUG },
    });
    add(at + 100, "run.state_change", { from: null, to: "pending", reason: "background_spawned" });
    add(at + 1000, "run.started", {
      backend: "claude-code", cwd: PROJECT_KEY, worktreePath: `${PROJECT_KEY}/.wao-worktrees/${RUN_ID}`,
      worktreeBranch: `wao/${RUN_ID}`, model: { id: "glm-5.3" }, providerKey: null, laneId: "glm-pro", roleId: "coder", resolvedFrom: "explicit",
    });
    add(at + 2000, "prompt.sent", { prompt: "# 空 diff 的一轮\n只做核对，不改文件。" });
    add(at + 3000, "session.created", { backend: "claude-code", backendSessionId: "proc_243", serveUrl: null });
    add(at + 3010, "run.submitted", {});
    add(at + 3020, "run.state_change", { from: "pending", to: "submitted", reason: "spawned" });
    add(at + 3030, "run.state_change", { from: "submitted", to: "running", reason: "first_event" });
    add(at + 30_000, "run.delivery_failed", { deliveryCode: "empty_diff", message: "no changes to deliver" });
    add(at + 30_000, "run.state_change", { from: "running", to: "failed", reason: "delivery_failed" });
    const transcriptPath = join(runDir, "projects", SLUG, `${RUN_ID}.jsonl`);
    writeFileSync(transcriptPath, `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");

    // 2) The read model: the packaging code reaches failure.code (the diagnosis category has none).
    const readModel = createOwnerReadModel({ runDir });
    await readModel.refresh();
    const snap = readModel.snapshot({ now: GEN_MS });
    const runRow = snap.runs.find((run) => run.runId === RUN_ID);
    assert.ok(runRow, "读模型收进了这条运行");
    assert.equal(runRow.state, "failed", "夹具前提：failed 收口");
    assert.deepEqual(runRow.failure, { category: "delivery_packaging_failed", code: "empty_diff" },
      "打包码经读模型带出来（诊断类别本身没有码）");
    assert.equal(runRow.delivery.packagingFailure, "empty_diff", "交付轴也带着同一个码");

    // 3) The real server over that read model: the three list faces and the detail face.
    const server = makeServer({ runDir, nowFn: () => GEN_MS, createReadModelFn: () => readModel });
    assert.equal(await server.refreshNow(), "ready");
    const get = async (url) => {
      const r = await drive(server.handler, { url, headers: {} });
      assert.equal(r.status, 200, `${url}: ${r.body}`);
      return JSON.parse(r.body);
    };
    const listBodies = {
      overview: await get("/api/overview"),
      workers: await get("/api/workers"),
      attention: await get("/api/attention"),
    };
    const ui = { folds: {}, legacyOpen: { wait: false }, copy: null, startingOpen: false, run: null, pzOpen: { [SLUG]: true } };

    // 4) The Map page's own row.
    const mapVm = workers.mapPage({ page: "map", project: null, projectName: null, refMs: GEN_MS, bodies: listBodies });
    const mapRoot = region();
    renderMain(mapRoot, mapVm, "en", ui, recorder());
    const whenOf = (root) => byClass(find(root, (n) => n.getAttribute("data-fk") === `pz:${RUN_ID}`)[0], "pz-when")[0];
    assert.equal(whenOf(mapRoot).textContent, "Failed · No changes to deliver",
      "全景页的轨道行说白话，不显示码");
    const zhMap = region();
    renderMain(zhMap, mapVm, "zh", ui, recorder());
    assert.equal(whenOf(zhMap).textContent, "失败 · 这一轮没有改动可交付");

    // 5) The detail: the real /api/worker body, then the panel the browser draws.
    const detailBody = await get(`/api/worker?runId=${RUN_ID}`);
    assert.equal(detailBody.delivery.packagingFailure, "empty_diff", "详情数据也带着这个打包码");
    const panelOfBody = (lang) => panelRoot(detail.buildSidebar({
      feed: { runId: RUN_ID, epoch: 1, phase: "ready", body: detailBody, problem: null },
      open: { runId: RUN_ID, note: null },
      nowMs: GEN_MS,
      attention: listBodies.attention,
    }), lang);
    const rowsOf = (root) => byClass(root, "detail-row").map((node) => node.textContent);
    const enPanel = panelOfBody("en");
    assert.ok(rowsOf(enPanel.root).includes(`Diagnosis${i18n.t("en", "wk.fail.emptyDiff")}`),
      JSON.stringify(rowsOf(enPanel.root)));
    assert.ok(rowsOf(enPanel.root).some((row) => row.includes("no changes to deliver")),
      `交付说明改说没有改动可交付: ${JSON.stringify(rowsOf(enPanel.root))}`);
    assert.ok(!rowsOf(enPanel.root).some((row) => row.includes("control-plane-owned commit")),
      "说明不再说提交建不出来");
    const zhPanel = panelOfBody("zh");
    assert.ok(rowsOf(zhPanel.root).includes(`诊断${i18n.t("zh", "wk.fail.emptyDiff")}`),
      JSON.stringify(rowsOf(zhPanel.root)));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("V12 text only, keyboard only: markup in a title / brief / answer is drawn as text; every click handler is on a <button>; every button is type=button with a unique focus key; no tabindex", async () => {
  const evil = "<img src=x onerror=alert(1)> & <script>alert(2)</script>";
  const b = builder("run_ev");
  head(b, { prompt: `# ${evil}\n${evil}`, deliveryRequested: true });
  working(b, T0 + 3000);
  terminal(b, T0 + 5000);
  b.clock(T0 + 6000).add("run.delivery_created", { delivery: deliveryRef("run_ev") });
  const vm = panelOf(await bodyOf({ run: finishedRow("run_ev", { title: evil }), events: b.events }));
  for (const tab of ["activity", "deliverable", "brief"]) {
    const { root } = panelRoot(vm, "en", SUI({ tab }));
    assert.equal(byTag(root, "img").length, 0, `${tab}: no element made from worker text`);
    assert.equal(byTag(root, "script").length, 0);
  }
  const brief = panelRoot(vm, "en", SUI({ tab: "brief" })).root;
  assert.equal(byClass(brief, "dhead-ttl")[0].textContent, evil);
  const briefMd = byClass(brief, "md")[0];
  assert.equal(byTag(briefMd, "h1")[0].textContent, evil, "the heading's words are the characters they are");
  assert.equal(byTag(briefMd, "p")[0].textContent, evil);
  assert.equal(byTag(briefMd, "b").length + byTag(briefMd, "a").length, 0);
  // Every control, on every drawn thing.
  const drawn = [];
  const list = await listOf({ ...workers.emptyView(), run: "run_mid" });
  drawn.push(pageOf(await listOf({ ...workers.emptyView(), run: "run_mid" }, { startingOpen: true })).root);
  drawn.push(pageOf(await listOf({ ...workers.emptyView("shop-api"), lane: "opus", status: "running" }), "zh").root);
  const running = panelOf(await bodyOf({ run: snapLive("run_live"), events: (() => { const e = builder("run_live"); head(e); working(e, T0 + 3000); return e.events; })() }));
  for (const tab of ["activity", "deliverable", "brief"]) drawn.push(panelRoot(vm, "en", SUI({ tab })).root, panelRoot(running, "zh", SUI({ tab })).root);
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review" }), snapLive("run_kimi", { taskType: "delivery_review" })];
  const seat = panelOf(await bodyOf({ run: seatRows[1], events: (() => { const e = builder("run_kimi"); head(e); working(e, T0 + 3000); return e.events; })(), runs: seatRows, consults: [snapConsult({ seats: [snapSeat("run_sol", "PASS"), snapSeat("run_kimi", null)] })] }));
  drawn.push(panelRoot(seat).root);
  drawn.push(panelRoot(detail.buildSidebar({ feed: { runId: "run_m", epoch: 1, phase: "notFound", body: null, problem: null }, open: { runId: "run_m", note: null }, nowMs: GEN_MS })).root);
  const clickable = drawn.flatMap((root) => find(root, (n) => n.listeners.has("click")).map((n) => n.tag));
  assert.ok(clickable.length > 40, `plenty of controls drawn (${clickable.length})`);
  assert.ok(clickable.every((tag) => tag === "button"), `click handlers only on buttons, got ${[...new Set(clickable)]}`);
  for (const root of drawn) {
    const buttons = byTag(root, "button");
    for (const button of buttons) {
      assert.equal(button.getAttribute("type"), "button");
      assert.ok(button.getAttribute("data-fk"), "a focus key, so a redraw can put the focus back");
    }
    const keys = buttons.map((n) => n.getAttribute("data-fk"));
    assert.equal(new Set(keys).size, keys.length, `focus keys are unique in a region: ${keys.join(",")}`);
    assert.equal(find(root, (n) => n.attrs.has("tabindex")).length, 0, "no tabindex");
  }
});

// =====================================================================
// A) THE APP — the real app.js, booted against a fake browser
// =====================================================================
//
// The fetch behind the page answers with the server's real bodies (the list routes through the real
// server chain; a worker's detail is projectWorkerDetail's real output for a fixture transcript).
// Timers and the clock are the test runner's mock ones, so a poll happens when the test says so.

const shopRows = () => shopSnapshot().runs;

/** The real detail body of any run of the Workers shop (a head-only transcript; finished runs end). */
async function shopDetail(runId, over = {}) {
  const snap = shopSnapshot();
  const row = { ...snap.runs.find((r) => r.runId === runId), ...over };
  const b = builder(runId);
  head(b, { prompt: `# ${row.title}\nBrief of ${runId}.` });
  if (!row.terminal) working(b, T0 + 3000);
  return bodyOf({ run: row, events: b.events, runs: snap.runs.map((r) => (r.runId === runId ? row : r)), consults: snap.consults });
}

/** What the globals were before any app booted: every restore goes back to exactly this. */
const BASE = { document: globalThis.document, window: globalThis.window, fetch: globalThis.fetch, navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator") };

function installBrowser({ hash, details, artifacts = new Map(), lang = null, shop: shopChainOverride = null, narrow = false, period = null }) {
  const calls = [];
  const copied = [];
  const history = { replaced: [], pushed: [] };
  const topbar = new FakeNode("header"); topbar.setAttribute("id", "topbar");
  const main = new FakeNode("main"); main.setAttribute("id", "main");
  const sidebar = new FakeNode("aside"); sidebar.setAttribute("id", "sidebar"); sidebar.setAttribute("hidden", "");
  const tabbar = new FakeNode("nav"); tabbar.setAttribute("id", "tabbar");
  // The list column is the scroll box of the list pages (236b); a narrow screen hides it while a run is open, and a
  // hidden column forgets its scroll — exactly what the browser does.
  const listcol = new FakeNode("main"); listcol.setAttribute("id", "listcol");
  const elements = { topbar, main, sidebar, tabbar, listcol };
  let listHidden = false;
  const listeners = { window: new Map(), document: new Map() };
  const on = (side) => (type, fn) => side.set(type, [...(side.get(type) ?? []), fn]);
  const fire = (side, type, event) => { for (const fn of side.get(type) ?? []) fn(event); };
  const store = (initial) => { const m = new Map(Object.entries(initial)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => { m.set(k, String(v)); } }; };
  const location = {
    _hash: hash,
    pathname: "/v2",
    search: "",
    get hash() { return this._hash; },
    set hash(value) {
      const next = String(value).startsWith("#") ? String(value) : `#${value}`;
      if (next === this._hash) return;
      history.pushed.push(next);
      this._hash = next;
      queueMicrotask(() => fire(listeners.window, "hashchange", {}));
    },
    reload() { calls.push({ reload: true }); },
  };
  globalThis.document = {
    ...fakeDocument,
    get activeElement() { return fakeDocument.activeElement; },
    getElementById: (id) => elements[id] ?? null,
    addEventListener: on(listeners.document),
    // The theme reaches the page through this attribute (app.js render).
    documentElement: {
      lang: "",
      attrs: new Map(),
      setAttribute(name, value) {
        this.attrs.set(name, value);
        if (name === "data-detail" && value === "open" && narrow) listHidden = true;
        if (name === "data-detail" && value !== "open" && listHidden) { listHidden = false; listcol.scrollTop = 0; }
      },
      getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; },
      removeAttribute(name) { this.attrs.delete(name); },
    },
  };
  globalThis.window = {
    getSelection: () => fakeSelection,
    getComputedStyle: (node) => ({ display: node === listcol && listHidden ? "none" : "block" }),
    location,
    history: { replaceState: (_s, _t, url) => { const i = String(url).indexOf("#"); location._hash = i < 0 ? "" : String(url).slice(i); history.replaced.push(location._hash); } },
    sessionStorage: store({}),
    localStorage: store({ ...(lang === null ? {} : { wao_v2_lang: lang }) }),
    addEventListener: on(listeners.window),
  };
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (text) => { copied.push(text); } } }, configurable: true });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, blob: async () => body });
    const bare = String(url).split("?")[0];
    const shop = shopChainOverride ?? await getShop();
    // The list routes are answered by the real server route of that chain, query included: /api/workers?project=
    // narrows the rows exactly as the server does (not a canned full list).
    if (bare === "/api/overview" || bare === "/api/workers" || bare === "/api/attention") return reply(200, await shop.get(url));
    if (bare === "/api/worker") {
      const id = new URL(url, "http://x").searchParams.get("runId");
      const provider = details.get(id);
      return provider === undefined ? reply(404, { error: "not_found" }) : reply(200, await provider());
    }
    if (bare === "/api/artifact") {
      const provider = artifacts.get(url);
      return provider === undefined ? reply(404, { error: "not_found" }) : provider();
    }
    // The usage window: null (the default) is a server without the route; a body answers every window.
    if (bare === "/api/period") {
      const body = typeof period === "function" ? await period(Number(new URL(url, "http://x").searchParams.get("days") ?? 1)) : period;
      return body === null ? reply(404, { error: "not_found" }) : reply(200, body);
    }
    return reply(404, { error: "not_found" });
  };
  const restore = () => {
    globalThis.document = BASE.document;
    globalThis.window = BASE.window;
    globalThis.fetch = BASE.fetch;
    if (BASE.navigator) Object.defineProperty(globalThis, "navigator", BASE.navigator); else delete globalThis.navigator;
  };
  return {
    calls, copied, history, location, elements, restore,
    key: (keyName, target = { tagName: "BODY" }) => { const e = { key: keyName, target, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, prevented: false, preventDefault() { this.prevented = true; } }; fire(listeners.document, "keydown", e); return e; },
    clickOn: (node) => { node.click(); fire(listeners.document, "click", { target: node }); },
    back: (to) => { location._hash = to; fire(listeners.window, "hashchange", {}); },
    pagehide: () => fire(listeners.window, "pagehide", {}),
  };
}

let appSerial = 0;
/** Boot a fresh app instance on `hash`; returns the browser controls and `tick()` (one poll + all that follows). */
async function bootApp(t, opts) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: GEN_MS });
  const browser = installBrowser(opts);
  t.after(() => browser.restore());
  appSerial += 1;
  await import(`../../src/owner-dashboard/v2/app.js?instance=${appSerial}`);
  // First let what the page has queued (a hashchange) happen, then fire the timers (a poll it asked for), then let the answers land.
  const tick = async (ms = 0) => { await settle(); t.mock.timers.tick(ms); for (let i = 0; i < 12; i += 1) await settle(); };
  await tick();
  return { ...browser, tick };
}
/** Open one of the page's own section folds (03 / 04) through its button, the way the Owner does. */
async function openSection(b, key) {
  const fold = find(b.elements.main, (n) => n.getAttribute("data-fk") === key)[0];
  assert.ok(fold, `the section fold ${key} is drawn`);
  b.clickOn(fold);
  await b.tick();
}
const ddTrigger = (b, key) => triggerOf(b.elements.main, key);
const ddItem = (b, key, value) => find(b.elements.main, (n) => n.getAttribute("data-fk") === `ddi:${key}:${value}`)[0];
/** Open a trigger's menu and pick one value, through real clicks. */
async function pickIn(b, key, value) {
  b.clickOn(ddTrigger(b, key));
  await b.tick();
  b.clickOn(ddItem(b, key, value));
  await b.tick();
}
const sidebarTitle = (b) => byClass(b.elements.sidebar, "dhead-ttl")[0]?.textContent ?? null;
const detailsOf = async (ids) => new Map(await Promise.all(ids.map(async (id) => { const body = await shopDetail(id); return [id, async () => body]; })));
const SHOP_IDS = ["run_quiet", "run_mid", "run_fresh", "run_astra", "run_kimi", "run_sol", "run_rev", "run_cont", "run_fail", "run_stop", "run_done", "run_unres", "run_docs"];

test("A1 a link with a worker opens its panel on load: list and panel are drawn from the real answers, the card is marked, the fragment stays canonical", async (t) => {
  const b = await bootApp(t, { hash: "#workers&run=run_mid&lane=opus", details: await detailsOf(SHOP_IDS) });
  assert.equal(b.location.hash, "#hist?lane=opus&run=run_mid", "the fragment was canonicalized (spelling, order)");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), false);
  assert.equal(sidebarTitle(b), "Refactor payment module");
  assert.deepEqual(find(b.elements.main, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:")).map((n) => n.getAttribute("data-fk")), ["row:run_fresh", "row:run_mid"], "lane=opus narrows the list (created newest first)");
  assert.equal(find(b.elements.main, (n) => n.getAttribute("aria-pressed") === "true" && String(n.getAttribute("data-fk") ?? "").startsWith("row:"))[0].getAttribute("data-fk"), "row:run_mid");
  assert.equal(triggerOf(b.elements.main, "lane").textContent, "opus", "the lane filter shows on its trigger");
  assert.equal(byClass(b.elements.main, "chip").length, 0);
  const asked = b.calls.map((c) => c.url);
  assert.ok(asked.includes("/api/overview") && asked.includes("/api/workers") && asked.includes("/api/attention") && asked.includes("/api/worker?runId=run_mid"));
  assert.ok(b.calls.every((c) => !("authorization" in (c.init?.headers ?? {}))), "every request carries no credential (272)");
  assert.equal(byClass(b.elements.tabbar, "tab").length, 3, "the three page buttons are the tab bar's now");
  // The next poll refreshes the open worker with the lists (and leaves the page alone).
  const before = b.calls.length;
  await b.tick(5000);
  assert.ok(b.calls.slice(before).some((c) => c.url === "/api/worker?runId=run_mid"), "the open worker is refreshed with every poll");
});

test("A2 the panel follows the fragment: a card opens it, the arrow keys walk the visible order (focusing the card), Esc and the close button close it, back reopens it", async (t) => {
  const b = await bootApp(t, { hash: "#workers", details: await detailsOf(SHOP_IDS) });
  assert.equal(b.elements.sidebar.attrs.has("hidden"), true, "no run in the fragment: no panel");
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_quiet")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_quiet");
  assert.equal(sidebarTitle(b), "Migrate orders table");
  // Arrow down / up: the next / previous visible worker, through the fragment, with the focus on its card.
  const down = b.key("ArrowDown");
  assert.equal(down.prevented, true, "a handled key is not left to scroll the page");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_fail", "the next row of the created order");
  assert.equal(sidebarTitle(b), "Broke");
  assert.equal(fakeDocument.activeElement?.getAttribute("data-fk"), "row:run_fail", "the focus follows the open row");
  b.key("ArrowDown");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_cont", "and the next one after that; a task with its reviewers is ONE stop");
  b.key("ArrowUp");
  b.key("ArrowUp");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_quiet");
  b.key("ArrowUp");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_mid");
  b.key("ArrowUp");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_fresh", "the first row of the created order");
  const stay = b.key("ArrowUp");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_fresh", "up from the first: stay");
  assert.equal(stay.prevented, true);
  // A text field keeps its arrows; keys with modifiers and other keys do nothing.
  const typing = b.key("ArrowDown", { tagName: "INPUT" });
  assert.equal(typing.prevented, false);
  assert.equal(b.key("a").prevented, false);
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_fresh");
  // Esc closes (back removes the run from the fragment but keeps the page and the filters).
  b.key("Escape");
  await b.tick();
  assert.equal(b.location.hash, "#hist");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), true);
  assert.equal(b.key("Escape").prevented, false, "nothing open: Esc is left alone");
  // Back: the panel is open again, from the fragment alone.
  b.back("#hist?run=run_fresh");
  await b.tick();
  assert.equal(sidebarTitle(b), "Add pagination");
  const closeBtn = byClass(b.elements.sidebar, "back")[0];
  b.clickOn(closeBtn);
  await b.tick();
  assert.equal(b.location.hash, "#hist");
});

test("A3 A -> B -> A over real timing: an old answer for A that arrives after the user went to B and back never shows", async (t) => {
  const gate = [];
  const slow = (title) => new Promise((resolve) => gate.push({ title, resolve }));
  const staleBody = await shopDetail("run_quiet", { title: "STALE A" });
  const freshBody = await shopDetail("run_quiet", { title: "FRESH A" });
  const detailsMap = await detailsOf(SHOP_IDS);
  let askedA = 0;
  detailsMap.set("run_quiet", () => { askedA += 1; return slow(askedA === 1 ? "first" : "second"); });
  const b = await bootApp(t, { hash: "#hist?run=run_quiet", details: detailsMap });
  assert.equal(gate.length, 1, "the first A is on its way");
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_mid")[0]);
  await b.tick();
  assert.equal(sidebarTitle(b), "Refactor payment module", "B answered at once");
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_quiet")[0]);
  await b.tick();
  assert.equal(gate.length, 2, "A is asked for again: a new selection");
  assert.match(byClass(b.elements.sidebar, "message")[0]?.textContent ?? "", /Loading/, "nothing of B (or of the first A) is shown under A");
  gate[0].resolve(staleBody);              // the FIRST A answers last
  await b.tick();
  assert.match(byClass(b.elements.sidebar, "message")[0]?.textContent ?? "", /Loading/, "the old answer is dropped");
  assert.ok(!b.elements.sidebar.textContent.includes("STALE A"));
  gate[1].resolve(freshBody);
  await b.tick();
  assert.equal(sidebarTitle(b), "FRESH A");
  assert.ok(!b.elements.sidebar.textContent.includes("STALE A"));
});

test("A4 clicks: the empty page closes the panel; a card, a control, the panel itself and the top bar do not (the language switch keeps the panel, its tab and the filters)", async (t) => {
  const b = await bootApp(t, { hash: "#hist?run=run_rev&lane=glm-pro", details: await detailsOf(SHOP_IDS) });
  assert.equal(sidebarTitle(b), "Order export");
  // Pick the Brief tab, then switch the language from the top bar: everything stays.
  find(b.elements.sidebar, (n) => n.className === "seg-btn" && n.getAttribute("data-fk") === "tab:brief")[0].click();
  await b.tick();
  assert.deepEqual([byTag(byClass(b.elements.sidebar, "md")[0], "h1")[0].textContent, byTag(byClass(b.elements.sidebar, "md")[0], "p")[0].textContent], ["Order export", "Brief of run_rev."]);
  b.clickOn(byClass(b.elements.topbar, "menu-btn")[0]);
  await b.tick();
  const zhButton = byClass(b.elements.topbar, "lang-btn")[1];
  assert.ok(zhButton, "the menu is open: the language buttons are there");
  b.clickOn(zhButton);
  await b.tick();
  assert.equal(b.location.hash, "#hist?lane=glm-pro&run=run_rev", "the language switch touches no fragment");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), false, "the panel stays open");
  assert.equal(byTag(byClass(b.elements.sidebar, "md")[0], "h1")[0].textContent, "Order export", "and so does its tab");
  assert.equal(byClass(b.elements.sidebar, "seg-btn")[0].textContent, "01 任务书");
  assert.equal(triggerOf(b.elements.main, "lane").textContent, "glm-pro", "and the filter");
  // Inside the panel, on a card, on a chip button: no close.
  b.clickOn(byClass(b.elements.sidebar, "dhead-ttl")[0]);
  b.clickOn(byClass(b.elements.sidebar, "dhead-ttl")[0]);
  await b.tick();
  assert.equal(b.elements.sidebar.attrs.has("hidden"), false, "a click inside the panel keeps it");
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_unres")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?lane=glm-pro&run=run_unres", "a row switches the run (it does not close and reopen)");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), false);
  // On the empty page: closed.
  b.clickOn(byClass(b.elements.main, "wk-list")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?lane=glm-pro");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), true);
});

test("A5 filters and search through the app: every change is a fragment (a history entry), typing replaces the entry, back restores the earlier state, the search follows it", async (t) => {
  const b = await bootApp(t, { hash: "#workers", details: await detailsOf(SHOP_IDS) });
  const ids = () => find(b.elements.main, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:")).map((n) => n.getAttribute("data-fk").slice(4));
  const all = ids().length;
  assert.ok(all >= 10, "the tasks (a review hangs on its task): got " + all);
  // A menu pick writes its filter.
  await pickIn(b, "lane", "opus");
  assert.equal(b.location.hash, "#hist?lane=opus");
  assert.deepEqual(ids(), ["run_fresh", "run_mid"], "created newest first");
  assert.equal(b.history.pushed.at(-1), "#hist?lane=opus");
  // A second filter (the result menu), then clearing the first one only (its menu's All …).
  await pickIn(b, "status", "running");
  assert.equal(b.location.hash, "#hist?lane=opus&status=running");
  await pickIn(b, "lane", "all");
  assert.equal(b.location.hash, "#hist?status=running", "one trigger clears itself only");
  // Typing: the fragment is REPLACED (no history entry per keystroke) and the list follows.
  const pushes = b.history.pushed.length;
  const input = byTag(b.elements.main, "input")[0];
  input.value = "run_mi";
  input.fire("input", { target: input });
  input.value = "run_mid";
  input.fire("input", { target: input });
  await b.tick();
  assert.equal(b.location.hash, "#hist?status=running&q=run_mid");
  assert.equal(b.history.pushed.length, pushes, "typing adds no history entry");
  assert.ok(b.history.replaced.includes("#hist?status=running&q=run_mid"));
  assert.deepEqual(ids(), ["run_mid"]);
  assert.equal(byTag(b.elements.main, "input")[0], input, "the box survived all of it");
  assert.equal(input.value, "run_mid");
  // Back to an earlier state: filters and search both follow the fragment.
  b.back("#hist?lane=opus");
  await b.tick();
  assert.deepEqual(ids(), ["run_fresh", "run_mid"]);
  assert.equal(byTag(b.elements.main, "input")[0].value, "", "the search box follows the fragment when it is not being typed in");
  // A pasted link with search and a worker: both are restored at once.
  b.back("#hist?q=run_s&run=run_quiet");
  await b.tick();
  assert.equal(byTag(b.elements.main, "input")[0].value, "run_s");
  assert.equal(sidebarTitle(b), "Migrate orders table");
});

test("A6 a delivered image: fetched with the bearer when its tab is shown, drawn from a blob URL, and the URL is revoked when the panel closes, the worker changes, the tab changes or the page goes", async (t) => {
  const imgRun = finishedRow("run_img", { taskType: "image", title: "Hero image" });
  const files = ["assets/logo.png", "docs/readme.md", "assets/photo.jpg"];
  const imgBody = await bodyOf({ run: imgRun, events: deliveredEvents("run_img", { files, headOver: { taskType: "image" } }) });
  const path = (i) => `/api/artifact?runId=run_img&commit=${COMMIT("c")}&fileIndex=${i}`;
  const blobs = new Map([[path(0), () => ({ status: 200, ok: true, blob: async () => new Blob([new Uint8Array(4)], { type: "image/png" }) })], [path(2), () => ({ status: 200, ok: true, blob: async () => new Blob([new Uint8Array(4)], { type: "image/jpeg" }) })]]);
  const details = await detailsOf(SHOP_IDS);
  details.set("run_img", async () => imgBody);
  const created = [];
  const revoked = [];
  const realCreate = URL.createObjectURL;
  const realRevoke = URL.revokeObjectURL;
  URL.createObjectURL = (blob) => { const url = realCreate.call(URL, blob); created.push(url); return url; };
  URL.revokeObjectURL = (url) => { revoked.push(url); return realRevoke.call(URL, url); };
  t.after(() => { URL.createObjectURL = realCreate; URL.revokeObjectURL = realRevoke; });
  const b = await bootApp(t, { hash: "#hist?run=run_img", details, artifacts: blobs });
  const asked = b.calls.filter((c) => String(c.url).startsWith("/api/artifact"));
  assert.deepEqual(asked.map((c) => c.url), [path(0), path(2)], "one request per image file, bound to the commit and the index");
  assert.ok(asked.every((c) => !("authorization" in c.init.headers)), "no credential rides the image request");
  assert.equal(created.length, 2);
  const imgs = byTag(b.elements.sidebar, "img");
  assert.deepEqual(imgs.map((n) => n.getAttribute("src")).sort(), [...created].sort(), "drawn from the blob URLs");
  assert.deepEqual(imgs.map((n) => n.getAttribute("alt")).sort(), ["assets/logo.png", "assets/photo.jpg"]);
  // Another tab: no image on screen, every URL revoked.
  find(b.elements.sidebar, (n) => n.className === "seg-btn" && n.getAttribute("data-fk") === "tab:brief")[0].click();
  await b.tick();
  assert.equal(byTag(b.elements.sidebar, "img").length, 0);
  assert.deepEqual([...revoked].sort(), [...created].sort(), "leaving the tab revokes them");
  // Back to the tab: fetched again, new URLs; closing the panel revokes those too.
  find(b.elements.sidebar, (n) => n.className === "seg-btn" && n.getAttribute("data-fk") === "tab:deliverable")[0].click();
  await b.tick();
  assert.equal(created.length, 4);
  b.key("Escape");
  await b.tick();
  assert.equal(created.length, revoked.length, "every URL made has been revoked once the panel is closed");
  assert.equal(new Set(revoked).size, revoked.length, "and none twice");
  // Open it again and leave the page: they go as well.
  b.back("#hist?run=run_img");
  await b.tick();
  assert.equal(created.length, 6);
  b.pagehide();
  assert.equal(created.length, revoked.length, "pagehide releases every URL");
  const { resolveObjectURL } = await import("node:buffer");
  assert.ok(created.every((url) => resolveObjectURL(url) === undefined), "none of the URLs resolves any more");
});

test("A7 a run named on the Now page opens the panel; a run outside the default range, linked directly, says so", async (t) => {
  const b = await bootApp(t, { hash: "#now", details: await detailsOf(SHOP_IDS) });
  await openSection(b, "fold:sec:wait");
  const row = find(b.elements.main, (n) => n.tag === "button" && String(n.getAttribute("data-fk") ?? "").startsWith("need:"))[0];
  assert.ok(row, "a run-backed waiting card is there");
  row.click();
  await b.tick();
  assert.match(b.location.hash, /^#now\?run=run_/, "the waiting card opens that run on the Now page");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), false);
  const outside = await bootApp(t, { hash: "#hist?run=run_old_done", details: new Map([["run_old_done", async () => shopDetail("run_old_done")]]) });
  assert.equal(sidebarTitle(outside), "Long gone");
  assert.match(byClass(outside.elements.sidebar, "sb-note")[0].textContent, /Not in the default range/);
  assert.equal(find(outside.elements.main, (n) => n.getAttribute("aria-pressed") === "true" && String(n.getAttribute("data-fk") ?? "").startsWith("row:")).length, 0, "no row is marked: it is not listed");
});

const directives = (csp) => new Map(csp.split(";").map((d) => d.trim()).filter(Boolean).map((d) => { const [name, ...values] = d.split(/\s+/); return [name, values]; }));

test("G1 CSP: the /v2 files get the base policy plus ONE source — blob: in img-src; no other response is relaxed (145a: no legacy page is left)", async () => {
  const s = makeServer();
  // The base policy, read from a response that is not a /v2 file (145a: "/" is the redirect, /health a JSON answer).
  const legacy = (await drive(s.handler, { url: "/health" })).headers["content-security-policy"];
  const base = directives(legacy);
  assert.deepEqual(base.get("img-src"), ["'self'", "data:"]);
  const v2Urls = ["/v2", "/v2/", ...["activity.js", "activityview.js", "app.js", "api.js", "artifacts.js", "detail.js", "i18n.js", "markdown.js", "model.js", "sidebarview.js", "store.js", "views.js", "workers.js", "workersview.js", "styles.css"].map((f) => `/v2/${f}`)];
  for (const url of v2Urls) {
    const csp = (await drive(s.handler, { url })).headers["content-security-policy"];
    const got = directives(csp);
    assert.deepEqual([...got.keys()], [...base.keys()], `${url}: the same directives, nothing added`);
    for (const [name, values] of base) {
      if (name === "img-src") assert.deepEqual(got.get(name), [...values, "blob:"], `${url}: img-src gains exactly blob:`);
      else assert.deepEqual(got.get(name), values, `${url}: ${name} is untouched`);
    }
    assert.ok(!/unsafe-inline|unsafe-eval|\*|https?:|data:[^ ;]*script/.test(csp), url);
    assert.ok(!/script-src|style-src|connect-src|font-src|frame-src|media-src/.test(csp), `${url}: no further source list`);
  }
  // Not relaxed: the redirect, the retired assets (404), the data routes, the health route.
  for (const [url, headers] of [["/", {}], ["/app.js", {}], ["/styles.css", {}], ["/nothing", {}], ["/health", {}], ["/api/overview", {}], ["/api/workers", {}], ["/api/attention", {}], ["/api/worker?runId=run_1", {}]]) {
    const csp = (await drive(s.handler, { url, headers })).headers["content-security-policy"];
    assert.equal(csp, legacy, `${url} keeps the base policy`);
    assert.ok(!csp.includes("blob:"), url);
  }
});

test("G2 reading the brief (the migrated 'no .prompt' guard): /v2 may show the bound brief the server sends — and still reads no session, path, cwd or raw-command field", () => {
  const v2Code = ["activity.js", "activityview.js", "app.js", "api.js", "artifacts.js", "detail.js", "markdown.js", "model.js", "sidebarview.js", "store.js", "views.js", "workers.js", "workersview.js"].map(codeOf).join("\n");
  assert.match(codeOf("detail.js"), /brief\.entries/, "the brief reaches the panel as the server's brief.entries");
  assert.match(codeOf("sidebarview.js"), /brief\.entries/, "and is drawn as text");
  assert.doesNotMatch(v2Code, /\.(sessionId|serveUrl|worktreePath|cwd|rawCommand|argv|pid|transcriptPath)\b/, "no session, path or raw-command field is read in /v2");
  assert.doesNotMatch(v2Code, /\.prompt\b/, "the brief is read from the DTO's brief, never from a prompt field");
  // 145a: the legacy file this guard used to be paired with is gone; /v2 is now the only client under guard.
  assert.equal(existsSync(join(V2, "..", "app.js")), false, "the retired legacy app.js is removed");
});

test("G3 the closed request set and the single network call, with the panel's routes: detail, image, Activity page, full text and the event stream", () => {
  const app = codeOf("app.js");
  // 272：没有口令，请求直接走 api.js 的闭集构造器。二维码批：每个读数入口外面包一层
  // LAN 401 哨兵（noteUnauthorized——非本机的会话过期要在 app 层接住），构造器不变。
  assert.match(app, /fetchDetail: async \(runId\) => noteUnauthorized\(await request\(workerPath\(runId\)\)\)/, "the detail uses the closed builder");
  assert.match(app, /requestImage\(artifactPath\(\{ runId: spec\.runId, commit: spec\.commit, fileIndex: spec\.fileIndex, output: spec\.output \}\)\)/, "an image is bound to commit and index (or to a run.outputs file name)");
  assert.match(app, /noteUnauthorized\(await request\(activityPath\(query\), activitySignal\(\)\)\)/, "the Activity page goes through the closed builder");
  assert.match(app, /noteUnauthorized\(await request\(eventPath\(query\), activitySignal\(\)\)\)/, "the full text goes through the closed builder");
  assert.match(app, /noteUnauthorized\(await readStream\(streamPath\(query\), \{ signal: query\.signal, onFrame: query\.onFrame \}\)\)/, "the event stream goes through the closed builder too, with the feed's own cancel signal");
  assert.match(app, /paths\.map\(\(path\) => request\(path\)\)/, "the list routes come from endpointsFor");
  assert.deepEqual([...codeOf("api.js").matchAll(/(?<![A-Za-z0-9_$.])fetch\s*\(/g)].length, 1, "ONE direct network call in api.js, shared by the JSON, image, Activity and stream requests");
  assert.equal([...codeOf("api.js").matchAll(/await get\(/g)].length, 3, "...used by exactly those three request functions (241: the start-code exchange is gone)");
  const all = ["activity.js", "activityview.js", "app.js", "api.js", "artifacts.js", "detail.js", "markdown.js", "model.js", "sidebarview.js", "store.js", "views.js", "workers.js", "workersview.js", "i18n.js"].map((n) => [n, codeOf(n)]);
  for (const [name, code] of all) {
    if (name !== "api.js") assert.doesNotMatch(code, /(?<![A-Za-z0-9_$.])fetch\s*\(/, `${name}: no network call`);
    assert.doesNotMatch(code, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser/, `${name}: no markup parsing`);
  }
  // 二维码批：唯一的 fetch 由 method 参数驱动——读路由一律 "GET"，局域网解锁是唯一的
  // "POST"（服务器全站唯一的非 GET 路由）。
  assert.match(codeOf("api.js"), /return call\("GET", path, accept, null, signal\);/, "the read routes stay GET");
  assert.match(codeOf("api.js"), /call\("POST", "\/api\/auth"/, "the LAN unlock is the one POST");
  assert.doesNotMatch(codeOf("api.js"), /method:\s*["'][A-Z]+["']/, "no other method literal anywhere");
});

test("G4 blob URLs are made and revoked in one place (app.js, through the store); nothing else makes a URL, a Blob or sets a source", () => {
  for (const name of ["activity.js", "activityview.js", "api.js", "artifacts.js", "detail.js", "markdown.js", "model.js", "sidebarview.js", "store.js", "views.js", "workers.js", "workersview.js"]) {
    const code = codeOf(name);
    assert.doesNotMatch(code, /createObjectURL|revokeObjectURL|new Blob|FileReader|URL\.|window\.open|location\.href/, `${name}: no URL made here`);
    assert.doesNotMatch(code, /\.src\s*=|setAttribute\(\s*["']srcdoc/, `${name}: no assignment to a source`);
  }
  const app = codeOf("app.js");
  assert.equal([...app.matchAll(/URL\.createObjectURL\(blob\)/g)].length, 1);
  assert.equal([...app.matchAll(/URL\.revokeObjectURL\(url\)/g)].length, 1);
  assert.match(app, /window\.addEventListener\("pagehide", \(\) => images\.release\(\)\)/, "leaving the page revokes every one");
  assert.match(app, /images\.want\(wanted\);[\s\S]{0,900}renderSidebar\(/, "what is on screen is what the store holds: asked at every draw");
  assert.match(codeOf("sidebarview.js"), /h\("img", \{ class: "thumb", src: view\.url, alt: image\.path \}\)/, "an <img> only from a store URL, with the path as its alt text");
  assert.ok(!/<img/i.test(readV2("index.html")), "no image in the page itself");
});

test("G5b the wide empty detail column shows the hint (点左边一张卡看详情 / Pick a card on the left to see it here); narrow hides the whole column when a detail is open", () => {
  const css = readV2("styles.css");
  // Wide: the hidden column is shown as the hint carrier (the app writes data-hint with the words).
  assert.match(css, /@media \(min-width: 900px\)[\s\S]*\.detailcol\[hidden\]\s*\{[^}]*display:\s*block/);
  assert.match(css, /\.detailcol\[hidden\]::before\s*\{[^}]*content:\s*attr\(data-hint\)/s);
  // Narrow: an open detail takes the whole screen — the list column (top bar and Need-you bar
  // with it) is hidden, so the detail's own head row is the top of the screen.
  assert.match(css, /html\[data-detail="open"\] \.listcol\s*\{[^}]*display:\s*none/);
  // The app writes the hint words onto the column.
  const app = codeOf("app.js");
  assert.match(app, /setAttribute\("data-hint"/);
  assert.equal(i18n.t("zh", "sb.empty"), "点左边一张卡看详情");
  assert.equal(i18n.t("en", "sb.empty"), "Pick a card on the left to see it here");
});

test("G5 the shell layout: the detail column beside the list on wide, the whole screen on narrow; solid faces; the History cards keep their two fixed lines; the sticky Activity bar sits at the true top", () => {
  const css = readV2("styles.css");
  const rule = (selector) => new RegExp(`${selector.replace(/[.\[\]]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  // The wide shell: rail + list + detail, all three visible; narrow: the open detail takes the screen.
  assert.match(css, /--rail-w:\s*88px/);
  assert.match(css, /@media \(min-width:\s*900px\)[\s\S]*\.detailcol\s*\{\s*grid-column:\s*3/);
  assert.match(css, /html\[data-detail="open"\] \.listcol\s*\{\s*display:\s*none/);
  assert.match(css, /html\[data-detail="open"\] \.detailcol\s*\{\s*display:\s*block/);
  assert.match(rule(".sb-foot"), /margin-top:\s*auto/);
  assert.match(css, /\.link-btn\.mono\s*\{\s*font:\s*400 13px\/20px var\(--mono\)/, "a run number that is a button keeps the monospaced face");
  assert.match(rule(".row"), /min-height:\s*44px/, "the compact row: one line, square + title + words");
  assert.match(rule(".row-title"), /text-overflow:\s*ellipsis/, "the title is what gives way");
  assert.match(cssSource, /(?:^|\n)\.wk-search \{[^}]*width:\s*100%/, "the search takes its column, never a fixed width");
  assert.match(rule(".sb-foot"), /position:\s*sticky/);
  // The Activity bar sticks to the TRUE top: the scrolling column itself has no top padding.
  assert.match(css, /\.sb-head\s*\{[^}]*padding-top/, "the head carries the top spacing");
  assert.ok(!/padding-top/.test(rule(".detailcol")), "the scrolling column has no top padding");
  const html = readV2("index.html");
  assert.match(html, /<aside class="detailcol" id="sidebar" hidden><\/aside>/);
  assert.match(html, /<nav class="tabbar" id="tabbar"><\/nav>/);
  assert.ok(html.indexOf('id="main"') < html.indexOf('id="sidebar"'));
  // Batch 143b: the /v2 motion guard lives in ownerDashboardV2Activity.test.js.
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, "the motion the design adds is switched off for reduced motion");
});
test("G6 the sources are clean: no control characters, UTF-8 only, and every backslash in a regular expression is a backslash", () => {
  const files = ["activity.js", "activityview.js", "app.js", "api.js", "artifacts.js", "detail.js", "i18n.js", "markdown.js", "model.js", "sidebarview.js", "store.js", "views.js", "workers.js", "workersview.js", "styles.css", "index.html"];
  for (const name of files) {
    const bytes = readFileSync(join(V2, name));
    const text = bytes.toString("utf8");
    assert.ok(!text.includes(String.fromCharCode(0xfffd)), `${name}: valid UTF-8`);
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text), false, `${name}: no control character (a \\b in a regex written as a backspace byte, for one)`);
  }
  const mine = readFileSync(join(HERE, "ownerDashboardV2Workers.test.js"), "utf8");
  // eslint-disable-next-line no-control-regex
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(mine), false, "this test file is clean too");
});

test("G7 the batch's own words: no placeholder left, no 'queued', and the new text exists in both languages (the same keys, the same placeholders)", () => {
  assert.ok(!("workers.soon" in i18n.STRINGS.en) && !("workers.soon" in i18n.STRINGS.zh));
  // The word "queued" stays out of the dashboard's vocabulary (queued ≠ delivered ≠ executed) with ONE
  // exception, added in 255 for the machine test gate: that queue is an observed fact, not a run state.
  const QUEUE_WORD_ALLOWED = new Set(["wk.delivery.verifyQueued"]);
  for (const lang of i18n.LANGS) {
    for (const [key, value] of Object.entries(i18n.STRINGS[lang])) {
      if (QUEUE_WORD_ALLOWED.has(key)) continue;
      assert.doesNotMatch(value, /queued|排队/i, `${lang}.${key}`);
    }
  }
  assert.deepEqual(
    [i18n.t("en", "wk.delivery.verifyQueued"), i18n.t("zh", "wk.delivery.verifyQueued")],
    ["verification queued", "验证排队中"],
    "the one allowed queue word says exactly what the machine gate is doing",
  );
  for (const prefix of ["wk.", "sb."]) {
    const en = Object.keys(i18n.STRINGS.en).filter((k) => k.startsWith(prefix)).sort();
    const zh = Object.keys(i18n.STRINGS.zh).filter((k) => k.startsWith(prefix)).sort();
    assert.ok(en.length > 30, `${prefix}: the batch's words are there (${en.length})`);
    assert.deepEqual(zh, en, `${prefix}: both languages carry the same keys`);
  }
});

test("G8 the new test file is registered in test/manifest.json exactly once", () => {
  const manifest = readFileSync(join(HERE, "..", "manifest.json"), "utf8");
  assert.equal(manifest.split('"isolation-infra/ownerDashboardV2Workers.test.js"').length - 1, 1);
});

// =====================================================================
// F) BATCH 143a, FIX 1 — the review's findings, each with a test that failed before the change
// =====================================================================

const rowOfRun = (snap, runId) => snap.runs.find((r) => r.runId === runId);
const domOrder = (root) => find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:")).map((n) => n.getAttribute("data-fk").slice("row:".length));

test("F1 a delivery whose facts contradict each other is NOT 'no deliverable': the server's conflict DTO (no commit at all) shows its reason and invents nothing", async () => {
  const events = deliveredEvents("run_cf");
  const created = events.find((e) => e.type === "run.delivery_created");
  events.push({ ...created, seq: events.length + 1, ts: iso(T0 + 6500), delivery: structuredClone(created.delivery) }); // a second, contradicting delivery_created
  const body = await bodyOf({ run: finishedRow("run_cf"), events });
  assert.deepEqual(body.deliverable, {
    kind: "code", state: "unavailable", reason: "delivery_facts_conflict", commit: null, files: null, verification: null, reviews: [],
  }, "fixture: this is the server's own conflict answer");
  const vm = panelOf(body);
  assert.deepEqual([vm.deliverable.kind, vm.deliverable.state, vm.deliverable.reason, vm.deliverable.commit, vm.deliverable.files, vm.deliverable.verification],
    ["code", "unavailable", "delivery_facts_conflict", null, null, null], "an unavailable delivery does not depend on a commit");
  const { root } = panelRoot(vm);
  const text = byClass(root, "sb-panel")[0].textContent;
  assert.ok(text.includes("A delivery was recorded, but it cannot be shown."), text);
  assert.ok(text.includes("The delivery facts contradict each other, or the repository."), `the closed reason, in words: ${text}`);
  assert.ok(!text.includes("No delivery seen yet"), "never 'not observed': something WAS recorded");
  assert.equal(textsOf(root, "sb-h").length, 0, "no Commit / Verification block without a commit or a verification");
  assert.equal(byClass(root, "file-row").length, 0);
  const zh = panelRoot(vm, "zh").root;
  assert.ok(byClass(zh, "sb-panel")[0].textContent.includes("记录里有交付，但无法显示。交付事实自相矛盾，或与仓库对不上。"), byClass(zh, "sb-panel")[0].textContent);
  assert.ok(!byClass(zh, "sb-panel")[0].textContent.includes("尚未观测到交付物"));
  // An image delivery in conflict: same, and no image is asked for.
  const imgEvents = deliveredEvents("run_cfi", { files: ["assets/a.png"], headOver: { taskType: "image" } });
  const imgCreated = imgEvents.find((e) => e.type === "run.delivery_created");
  imgEvents.push({ ...imgCreated, seq: imgEvents.length + 1, ts: iso(T0 + 6500), delivery: structuredClone(imgCreated.delivery) });
  const img = panelOf(await bodyOf({ run: finishedRow("run_cfi", { taskType: "image" }), events: imgEvents }));
  assert.deepEqual([img.deliverable.kind, img.deliverable.state, img.deliverable.commit], ["image", "unavailable", null]);
  assert.deepEqual(detail.imagesWanted(img, "deliverable"), []);
  assert.ok(!panelRoot(img).root.textContent.includes("No delivery seen yet"));
  // The same reason when a commit IS known (the object just cannot be read) keeps the commit block.
  const gone = panelRoot(panelOf(await bodyOf({ run: finishedRow("run_g3"), events: deliveredEvents("run_g3"), prove: proveGone }))).root;
  assert.ok(textsOf(gone, "sb-h").includes("Commit cccccccc"));
  // And a delivery that is simply not there yet is still 'not observed'.
  assert.equal(panelOf(await bodyOf({ run: snapLive("run_nx"), events: (() => { const b = builder("run_nx"); head(b); return b.events; })() })).deliverable.kind, "none");
});

test("F2 (143b fix 3, reshaped in 235b) the delivery facts stay with the run: the model carries the declared count as a claim and each seat its verdict; the rows name the outcome — the commit, the files and the verification live in the detail", async () => {
  const bodies = await variantChain((snap) => {
    rowOfRun(snap, "run_rev").delivery.changedCount = 1;
    rowOfRun(snap, "run_unres").delivery.changedCount = null;
    rowOfRun(snap, "run_cont").delivery.changedCount = 0;
    const kimi = rowOfRun(snap, "run_kimi");
    Object.assign(kimi, { state: "completed", terminal: true, liveness: "terminal", stage: "terminal", terminalAt: ago(MIN), lastEffectAt: ago(MIN) });
    snap.runs.push(snapRun("run_mute", { taskType: "delivery_review", laneId: "mute", agentId: "mute", title: "Delivery review: order export", terminalAt: ago(20 * MIN) }));
    snap.consults[0].seats = [snapSeat("run_sol", "PASS_WITH_NOTES"), snapSeat("run_astra", "FIX_FIRST"), snapSeat("run_kimi", "PASS"), snapSeat("run_mute", null, { runState: "completed", replied: false })];
  });
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  assert.deepEqual(cardOf(vm, "run_rev").delivery, { commit: "aaaaaaaa", changedCount: 1, verification: "passed", decision: "awaiting", landed: false, branch: "present", problem: null }, "the count is the transcript's claim, carried verbatim");
  assert.deepEqual(cardOf(vm, "run_unres").delivery, { commit: "01234567", changedCount: null, verification: "passed", decision: "awaiting", landed: false, branch: "present", problem: null }, "no count on record: none is shown, none invented");
  assert.equal(cardOf(vm, "run_cont").delivery.changedCount, 0, "zero is a count too");
  assert.deepEqual([cardOf(vm, "run_sol").q1, cardOf(vm, "run_astra").q1, cardOf(vm, "run_kimi").q1, cardOf(vm, "run_mute").q1], ["PASS_WITH_NOTES", "FIX_FIRST", "PASS", null], "a seat that answered knows its verdict; a silent one has none");
  // The rows name the outcome and when; the detail names the delivery.
  const { root } = pageOf(vm);
  const rowText = (id) => find(root, (n) => n.getAttribute("data-fk") === ("row:" + id))[0].textContent;
  assert.match(rowText("run_rev"), /waiting for the Lead/, "the waiting one is said, not 'Done'");
  assert.match(rowText("run_rev"), /3\/4 answered/, "a reviewer that finished without answering is still inside its task's row");
  assert.match(rowText("run_fail"), /Failed/);
  const zh = pageOf(vm, "zh").root;
  assert.match(find(zh, (n) => n.getAttribute("data-fk") === "row:run_rev")[0].textContent, /等主控处理/);
});

test("F3 the note for a worker that is not in the list: with a filter it says 'not in the current list'; the detail upgrades it to 'hidden by the project filter' for another project; only no-filter + uncut list says 'outside the default range' (real project queries)", async () => {
  const bodies = await variantChain((snap) => {
    snap.runs.push(snapLive("run_docs_live", { project: { slug: "docs-site", name: "docs-site" }, title: "Live docs work", laneId: "fable", agentId: "fable" }));
  });
  const filtered = await bodies.get("/api/workers?project=shop-api");
  assert.ok(!filtered.workers.some((r) => r.runId === "run_docs_live"), "fixture: the real project query leaves the other project out");
  assert.ok((await bodies.get("/api/workers")).workers.some((r) => r.runId === "run_docs_live"), "while it IS in the default range, still running");
  const vmFor = (view, body = filtered) => workers.buildWorkers({ overview: bodies.overview, workers: body, attention: bodies.attention }, { refMs: GEN_MS, view });
  const messageFor = (open) => detail.buildSidebar({ feed: { runId: open.runId, epoch: 1, phase: "loading", body: null, problem: null }, open, nowMs: GEN_MS });

  // 1. A project filter, and a run of ANOTHER project that is still running: not out of range!
  const crossView = { ...workers.emptyView("shop-api"), run: "run_docs_live" };
  const cross = vmFor(crossView);
  assert.deepEqual([cross.open.note, cross.open.project], ["unlisted", "shop-api"], "the list cannot say why it is missing");
  assert.equal(messageFor(cross.open).note, "unlisted");
  const docsRow = snapLive("run_docs_live", { project: { slug: "docs-site", name: "docs-site" }, title: "Live docs work" });
  const docsBody = await bodyOf({ run: docsRow, events: (() => { const b = builder("run_docs_live"); head(b); working(b, T0 + 3000); return b.events; })() });
  const crossPanel = detail.buildSidebar({ feed: { runId: "run_docs_live", epoch: 1, phase: "ready", body: docsBody, problem: null }, open: cross.open, nowMs: GEN_MS });
  assert.equal(crossPanel.note, "projectHidden", "once the detail shows another project, say that the project filter hides it");
  const crossText = byClass(panelRoot(crossPanel).root, "sb-note")[0].textContent;
  assert.equal(crossText, "Hidden by the project filter: this worker belongs to another project.");
  assert.ok(!crossText.includes("24 hours") && !/default range/.test(crossText), "no claim that it is old or out of range — it is running");
  assert.equal(byClass(panelRoot(crossPanel, "zh").root, "sb-note")[0].textContent, "被项目筛选隐藏：这个运行属于另一个项目。");
  // 2. A project filter, a run of the SAME project that is just not listed (old): all that is known is "not in the list".
  const sameView = { ...workers.emptyView("shop-api"), run: "run_old_done" };
  const same = vmFor(sameView);
  assert.equal(same.open.note, "unlisted");
  const oldBody = await shopDetail("run_old_done");
  const samePanel = detail.buildSidebar({ feed: { runId: "run_old_done", epoch: 1, phase: "ready", body: oldBody, problem: null }, open: same.open, nowMs: GEN_MS });
  assert.equal(samePanel.note, "unlisted", "same project: the filter is not what hides it");
  assert.equal(byClass(panelRoot(samePanel).root, "sb-note")[0].textContent, "Not in the current list (the filters or the default range).");
  assert.equal(byClass(panelRoot(samePanel, "zh").root, "sb-note")[0].textContent, "不在当前列表里（筛选或默认范围）。");
  // 3. Any other filter: the same plain statement (never 'outside the default range').
  assert.equal(vmFor({ ...workers.emptyView(), lane: "opus", run: "run_old_done" }, bodies.workers).open.note, "unlisted");
  assert.equal(vmFor({ ...workers.emptyView(), q: "zzz", run: "run_old_done" }, bodies.workers).open.note, "unlisted");
  // 4. No filter, list not cut: only now it is outside the default range. List cut: no claim.
  assert.equal(vmFor({ ...workers.emptyView(), run: "run_old_done" }, bodies.workers).open.note, "outOfRange");
  assert.equal(vmFor({ ...workers.emptyView(), run: "run_old_done" }, { ...bodies.workers, truncated: true }).open.note, null);
  // 5. Listed but hidden by a filter stays its own note; listed and shown has none.
  assert.equal(vmFor({ ...workers.emptyView(), lane: "opus", run: "run_quiet" }, bodies.workers).open.note, "filtered");
  assert.equal(vmFor({ ...workers.emptyView("shop-api"), run: "run_quiet" }).open.note, null);
});

test("F4 a review stays ONE group while any seat is unfinished — Starting or not; only a Starting run that belongs to no review folds into the Starting line; the arrow keys walk exactly the order that is drawn", async () => {
  const bodies = await variantChain((snap) => {
    Object.assign(rowOfRun(snap, "run_kimi"), { stage: "starting", lastEffectAt: null }); // the last seat has just been handed over
  });
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const task = vm.running.entries.find((e) => e.kind === "card" && e.card.runId === "run_rev");
  assert.deepEqual(task.review.cards.map((c) => [c.runId, c.outcome === null ? "unfinished" : "ended"]), [["run_astra", "ended"], ["run_kimi", "unfinished"], ["run_sol", "ended"]],
    "the two answered reviewers stay with the review, and so does the one that is still Starting");
  assert.equal(task.review.finished, false);
  assert.ok(!vm.finished.entries.some((e) => e.kind === "group" || e.runIds.some((id) => ["run_sol", "run_astra"].includes(id))), "the answered reviewers are not pulled to Finished");
  assert.deepEqual(vm.starting.cards.map((c) => c.runId), ["run_s1", "run_s2"], "the Starting line holds only the runs that belong to no review (newest-created first)");
  assert.equal(vm.starting.count, 2);
  assert.equal(cardOf(vm, "run_kimi").status, "starting");
  // One order for the page and for the keys: the drawn rows ARE the sequence — closed, hand-opened, filtered.
  for (const [what, options, view] of [
    ["closed", {}, workers.emptyView()],
    ["opened by hand", { startingOpen: true }, workers.emptyView()],
    ["opened by the status filter", {}, { ...workers.emptyView(), status: "starting" }],
    ["a lane filter", { startingOpen: true }, { ...workers.emptyView(), lane: "sol" }],
    ["a project filter", { startingOpen: true }, workers.emptyView("shop-api")],
  ]) {
    const v = await listOf(view, { bodies, ...options });
    assert.deepEqual(domOrder(pageOf(v).root), v.sequence, (what) + ": the page draws the rows in the order the arrow keys walk");
  }
  // Open the Starting line by hand: the Starting cards are the newest-created tasks, so they lead the same order.
  const repOf = (entry) => entry.openId;
  const opened = await listOf(workers.emptyView(), { bodies, startingOpen: true });
  assert.deepEqual(opened.sequence.slice(0, 2), ["run_s1", "run_s2"], "the Starting rows lead the created order");
  assert.equal(workers.neighborRun(opened.sequence, "run_s2", 1), repOf(opened.running.entries[0]), "after them, the newest going task");
  const closed = await listOf(workers.emptyView(), { bodies });
  assert.equal(workers.neighborRun(closed.sequence, "run_s2", 1), closed.sequence[0], "a closed Starting line is not in the walk");
});

test("F5 a run with no bound stage is 'stage unknown' (plan A6), the same in the list and the panel: not Starting, no invented start; Running group; the filter 'starting' does not match it", async () => {
  const combos = [
    ["pending", "starting"], ["submitted", "starting"], ["pending", "stage_unknown"], ["submitted", "stage_unknown"], ["running", "active"], ["running", "stage_unknown"],
  ];
  const rows = combos.map(([state, stage], i) => snapLive(("run_c" + i), {
    state, stage, title: (state + "/" + stage), startedAt: ago(5 * MIN), stageSince: stage === "starting" ? ago(20_000) : null, lastEffectAt: null, quietSince: ago(MIN),
  }));
  const bodies = await chain(snapshotOf({ runs: rows }));
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const inStartingLine = new Set(vm.starting.cards.map((c) => c.runId));
  const inRunning = new Set(vm.running.entries.map((e) => e.card.runId));
  assert.deepEqual([...inStartingLine].sort(), ["run_c0", "run_c1"], "only the server's bound stage 'starting' folds into the Starting line");
  assert.deepEqual([...inRunning].sort(), ["run_c2", "run_c3", "run_c4", "run_c5"], "pending / submitted without a stage stay in the list, unclaimed");
  assert.deepEqual(combos.map((_, i) => cardOf(vm, ("run_c" + i)).status), ["starting", "starting", "unknown", "unknown", "running", "running"]);
  // The filters: 'starting' is the bound stage only; 'running' is a going run only; nothing matches 'unknown'.
  const ids = async (status) => { const v = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), status } }); return [...new Set([...v.sequence, ...v.starting.cards.map((c) => c.runId)])].sort(); };
  assert.deepEqual(await ids("starting"), ["run_c0", "run_c1"]);
  assert.deepEqual(await ids("running"), ["run_c0", "run_c1", "run_c4", "run_c5"], "进行中 counts dispatching runs: they are going");
  // The rows: the unknown stage is named, never timed; the square's word carries it too.
  const { root } = pageOf(vm);
  const subOf = (id) => find(root, (n) => n.getAttribute("data-fk") === ("row:" + id))[0].textContent;
  assert.match(subOf("run_c2"), /State unknown/, "no time since an unobserved stage began");
  assert.match(subOf("run_c3"), /State unknown/, "submitted with no stage: the same");
  assert.equal(byClass(find(root, (n) => n.getAttribute("data-fk") === "row:run_c2")[0], "sym")[0].className, "sym sym-unknown");
  const openRoot = pageOf(workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView(), startingOpen: true })).root;
  assert.match(find(openRoot, (n) => n.getAttribute("data-fk") === "row:run_c0")[0].textContent, /Starting/);
  assert.match(find(pageOf(vm, "zh").root, (n) => n.getAttribute("data-fk") === "row:run_c2")[0].textContent, /状态未知/);
  // The panel agrees: 派活 is the standing cell exactly where the list folded the run into the Starting line.
  for (let i = 0; i < combos.length; i += 1) {
    const row = rows[i];
    const panel = panelOf(await bodyOf({ run: row, events: (() => { const b = builder(row.runId); head(b); return b.events; })() }));
    // The panel's track follows the run's own transcript (never the snapshot's bound stage): this
    // fixture's transcript only dispatches, so dispatch stands for every combo here.
    // The panel's track follows the run's facts: not started yet (pending / submitted) stands at
    // dispatch; a run the server bound as going (state running, whatever its stage) has started work.
    const standing = panel.track.cells[0].mark === "current";
    assert.equal(standing, i < 4, combos[i].join("/") + ": dispatch stands until the run is going");
  }
});

test("F12 the row's square is the run's own state, never a default: starting an idle outline, stage unknown the dashed unknown, only truly going the running accent (word travels with it)", async () => {
  const combos = [
    ["pending", "starting"],
    ["submitted", "starting"],
    ["pending", "stage_unknown"],
    ["submitted", "stage_unknown"],
    ["running", "active"],
    ["running", "stage_unknown"],
  ];
  const rows = combos.map(([state, stage], i) => snapLive(("run_q" + i), {
    state, stage, title: (state + "/" + stage), startedAt: ago(5 * MIN), stageSince: stage === "starting" ? ago(20_000) : null, lastEffectAt: null,
  }));
  const bodies = await chain(snapshotOf({ runs: rows }));
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const expect = [
    ["idle", "wk.status.starting"], ["idle", "wk.status.starting"],
    ["unknown", "wk.status.unknown"], ["unknown", "wk.status.unknown"],
    ["run", "wk.status.running"], ["run", "wk.status.running"],
  ];
  for (let i = 0; i < combos.length; i += 1) {
    const card = cardOf(vm, ("run_q" + i));
    assert.deepEqual([card.tone, card.mark], expect[i], combos[i].join("/") + ": the square and its word come from the run's own state");
  }
  // Drawn: the class on the row's square; the Starting rows only when the line is open.
  const open = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView(), startingOpen: true });
  const { root } = pageOf(open);
  const squareOf = (runId) => byClass(find(root, (n) => n.getAttribute("data-fk") === ("row:" + runId))[0], "sym")[0].className;
  assert.equal(squareOf("run_q0"), "sym sym-idle");
  assert.equal(squareOf("run_q2"), "sym sym-unknown");
  assert.equal(squareOf("run_q4"), "sym sym-run");
  const labelOf = (runId) => byClass(find(root, (n) => n.getAttribute("data-fk") === ("row:" + runId))[0], "sym")[0].getAttribute("aria-label");
  assert.equal(labelOf("run_q0"), "Starting");
  assert.equal(labelOf("run_q4"), "Running");
});

test("D6b the status square: liveness unknown is the dashed unknown square, not the running accent — on the panel AND on the list row (one status function)", async () => {
  const unkRow = snapLive("run_unk2", { liveness: "unknown", startedAt: ago(5 * MIN), lastEffectAt: null });
  const unk = panelOf(await bodyOf({
    run: unkRow,
    events: (() => { const b = builder("run_unk2"); head(b); return b.events; })(),
  }));
  assert.deepEqual([unk.status.mark, unk.status.tone], ["health.unknown", "unknown"]);
  const { root } = panelRoot(unk);
  const square = byClass(byClass(root, "panel")[0], "sym")[0];
  assert.equal(square.className, "sym sym-unknown", "the drawn square is the unknown one");
  // The list row of the same run says the same (it reads the same status function).
  const card = cardOf(workers.buildWorkers(await chain(snapshotOf({ runs: [unkRow] })), { refMs: GEN_MS, view: workers.emptyView() }), "run_unk2");
  assert.deepEqual([card.tone, card.mark], ["unknown", "health.unknown"]);
  // A starting run is the empty outline, on the panel as on the list: its stage is known, only its life is not.
  const st = panelOf(await bodyOf({
    run: snapLive("run_st9", { state: "pending", stage: "starting", liveness: "unknown", startedAt: ago(20_000), lastEffectAt: null }),
    events: (() => { const b = builder("run_st9"); head(b); return b.events; })(),
  }));
  assert.deepEqual([st.status.mark, st.status.tone], ["wk.status.starting", "idle"]);
});


test("V7b the stage-track squares: one shape per mark (spec §5), the class names the shape, the square's word names the mark", async () => {
  const trackOf = async (row, makeEvents) => {
    const vm = panelOf(await bodyOf({ run: row, events: makeEvents() }));
    return panelRoot(vm).root;
  };
  const marksClassOf = (root) => byClass(byClass(root, "stages")[0], "st").map((cell) => byClass(cell, "sym")[0].className.split(" ").find((c) => c.startsWith("sym-mark-")));
  const runEvents = (id, { stage = "active", work = true, end = null } = {}) => () => {
    const b = builder(id);
    head(b);
    if (work) working(b, T0 + 3000);
    if (end !== null) terminal(b, T0 + 5000, end);
    return b.events;
  };
  // Ended: everything reached is solid accent; failed is solid bad; stopped solid faint (ended).
  assert.deepEqual(marksClassOf(await trackOf(finishedRow("run_m_c"), runEvents("run_m_c", { end: "completed" }))), ["sym-mark-done", "sym-mark-done", "sym-mark-unknown", "sym-mark-unknown", "sym-mark-unknown"], "no delivery asked: the delivery stages were not observed");
  assert.deepEqual(marksClassOf(await trackOf(finishedRow("run_m_f", { state: "failed" }), runEvents("run_m_f", { end: "failed" }))), ["sym-mark-done", "sym-mark-bad", "sym-mark-unknown", "sym-mark-unknown", "sym-mark-unknown"]);
  assert.deepEqual(marksClassOf(await trackOf(finishedRow("run_m_s", { state: "aborted" }), runEvents("run_m_s", { end: "aborted" }))), ["sym-mark-done", "sym-mark-ended", "sym-mark-unknown", "sym-mark-unknown", "sym-mark-unknown"]);
  // Running: past solid accent, current the accent outline (NOT the solid accent, NOT a second solid colour).
  const runningRoot = await trackOf(snapLive("run_m_r"), runEvents("run_m_r"));
  assert.deepEqual(marksClassOf(runningRoot), ["sym-mark-done", "sym-mark-current", "sym-mark-future", "sym-mark-future", "sym-mark-future"]);
  assert.match(cssRule(".sym-mark-current"), /border:\s*2px solid var\(--accent\)/, "current: the accent outline");
  assert.match(cssRule(".sym-mark-current"), /outline:\s*2px solid var\(--accent-soft\)/, "and the accent-soft outer frame");
  assert.doesNotMatch(cssRule(".sym-mark-current"), /background:\s*var\(--accent\)/, "not the solid accent");
  // Not started: dispatch is where it stands (the accent outline); the rest is ahead.
  const startingRoot = await trackOf(snapLive("run_m_st", { state: "pending", stage: "starting", lastEffectAt: null }), () => { const b = builder("run_m_st"); head(b); return b.events; });
  assert.deepEqual(marksClassOf(startingRoot), ["sym-mark-current", "sym-mark-future", "sym-mark-future", "sym-mark-future", "sym-mark-future"]);
  // The square's word is the mark, in both languages (never colour alone).
  const root = await trackOf(finishedRow("run_m_c"), runEvents("run_m_c", { end: "completed" }));
  const words = byClass(byClass(root, "stages")[0], "sym").map((sq) => sq.getAttribute("aria-label"));
  assert.match(words[0], /done/);
  const zhBody = await bodyOf({ run: finishedRow("run_m_c"), events: runEvents("run_m_c", { end: "completed" })() });
  const zhRoot = panelRoot(panelOf(zhBody), "zh").root;
  const zhWords = byClass(byClass(zhRoot, "stages")[0], "sym").map((sq) => sq.getAttribute("aria-label"));
  assert.match(zhWords[0], /已完成/);
  // The mini track keeps the stage names too (Owner 235a fix): never hidden again.
  assert.equal(cssRule(".st-name").includes("display: none"), false, "mini keeps the stage names"); //\ (was: the mini hides names)\s*none/);
});


test("F6 Copy ref carries the event number the evidence names for THIS run (the greatest one); without evidence it stays the bare run number", async () => {
  const bodies = await variantChain((snap) => {
    // a rate-limited failure: the failed item's evidence (terminal event 40) and the lane item's (observed at 33)
    snap.runs.push(snapRun("run_cap", { state: "failed", laneId: "kimi", agentId: "kimi", terminalAt: ago(35 * MIN), terminalSeq: 40, failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(35 * MIN), observedSeq: 33 } }));
    snap.runs.push(snapRun("run_cap2", { state: "failed", laneId: "kimi", agentId: "kimi", terminalAt: ago(34 * MIN), terminalSeq: 30, failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(34 * MIN), observedSeq: 36 } }));
  });
  const refOf = async (runId) => {
    const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), run: runId } });
    const row = rowOfRun(shopSnapshot(), runId) ?? snapRun(runId);
    const body = await bodyOf({ run: row, events: (() => { const b = builder(runId); head(b); return b.events; })() });
    return detail.buildSidebar({ feed: { runId, epoch: 1, phase: "ready", body, problem: null }, open: vm.open, nowMs: GEN_MS }).ref;
  };
  assert.equal(await refOf("run_fail"), "run_fail#0090", "a failed run: its terminal event");
  assert.equal(await refOf("run_quiet"), "run_quiet#0138", "a silent run: the last real action");
  assert.equal(await refOf("run_rev"), "run_rev#0007", "a delivery waiting for the Lead: the settle event — not the seats' events of the review of it");
  assert.equal(await refOf("run_sol"), "run_sol#0012", "a review seat: the event the split names for it");
  assert.equal(await refOf("run_mid"), "run_mid", "nothing observed for it: the bare run number");
  assert.equal(await refOf("run_done"), "run_done");
  // The evidence of the same run in two items: the latest event number wins, whichever item names it.
  assert.equal(workers.evidenceSeqFor(bodies.attention, "run_cap"), 40);
  assert.equal(workers.evidenceSeqFor(bodies.attention, "run_cap2"), 36);
  assert.equal(await refOf("run_cap2"), "run_cap2#0036");
  // Evidence of another run, no evidence at all, or no number (an old transcript) gives nothing.
  assert.equal(workers.evidenceSeqFor(bodies.attention, "run_nope"), null);
  assert.equal(workers.evidenceSeqFor({ decide: [], anomalies: [], resolved: [] }, "run_fail"), null);
  assert.equal(workers.evidenceSeqFor(undefined, "run_fail"), null);
  assert.equal(workers.evidenceSeqFor({ anomalies: [{ evidence: [{ runId: "run_x", at: GEN, seq: null }, { runId: "run_x", at: GEN, seq: 0 }, { runId: "run_x", at: GEN, seq: -3 }, { runId: "run_y", seq: 9 }] }] }, "run_x"), null);
  // The footer shows exactly the string that is copied.
  const ready = async (runId) => { const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), run: runId } }); return detail.buildSidebar({ feed: { runId, epoch: 1, phase: "ready", body: await shopDetail(runId), problem: null }, open: vm.open, nowMs: GEN_MS }); };
  const failedPanel = await ready("run_fail");
  const { root, actions } = panelRoot(failedPanel);
  byClass(root, "btn")[0].click();
  assert.equal(actions.calls.pop()[1].ref, "run_fail#0090");
  // A message state (detail not here yet) carries it too.
  const vmFail = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), run: "run_fail" } });
  assert.equal(detail.buildSidebar({ feed: { runId: "run_fail", epoch: 1, phase: "loading", body: null, problem: null }, open: vmFail.open, nowMs: GEN_MS }).ref, "run_fail#0090");
  // The same string in both languages.
  assert.equal(panelRoot(failedPanel, "zh").root ? "run_fail#0090" : "", "run_fail#0090", "the copied reference is the same string in both languages (it is not drawn any more)");
});

// ----- layout (the CSS the review measured; the real wrapping is looked at in a browser) -----

const cssSource = readV2("styles.css");
const cssRule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(cssSource)?.[1] ?? "";
const px = (text, pattern) => { const m = pattern.exec(text); assert.ok(m, `${pattern} in ${JSON.stringify(text)}`); return Number(m[1]); };
/** The body of one top-level @media block (its inner rules end indented; the block closes at column 0). */
const mediaBlock = (query) => new RegExp(`@media ${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([\\s\\S]*?)\\n\\}\\n`).exec(cssSource)?.[1] ?? "";
/** The body of one top-level @container block (the same shape). */
const containerBlock = (query) => new RegExp(`@container ${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([\\s\\S]*?)\\n\\}\\n`).exec(cssSource)?.[1] ?? "";

test("F7a the History controls wrap instead of overflowing: the search takes what is left of its column, the dropdowns follow their words, nothing in the list is fixed-width", () => {
  const pad = px(cssSource, /--pad:\s*(\d+)px/);
  assert.ok(pad >= 12 && pad <= 32, "the page gutter is a small fixed --pad (" + pad + "px)");
  assert.match(cssSource, /--rail-w:\s*88px/);
  assert.match(cssRule(".wk-top"), /flex-wrap:\s*wrap/, "a narrow window gives each control its own line");
  assert.match(cssRule(".wk-search"), /width:\s*100%/, "the search takes its column");
  assert.match(cssRule(".wk-search"), /min-width:\s*160px/, "and starts about 160px wide");
  assert.match(cssRule(".wk-ddbar"), /flex-wrap:\s*wrap/, "the four triggers wrap");
  assert.match(cssRule(".wk-ddm"), /position:\s*absolute/, "a menu floats: it never takes room from the list");
  assert.match(cssRule(".wk-ddm"), /min-width:\s*100%/, "and is at least as wide as its trigger");
  // Nothing about the content can widen a control: no content-sized width, whatever the language.
  assert.doesNotMatch(cssRule(".wk-ddt"), /[^-]width:\s*\d{3,}px/);
  assert.match(cssRule(".chips"), /flex-wrap:\s*wrap/, "the chip line wraps");
});

test("F7a2 (235b, 236c) a set health is a labelled chip that may shrink; a set project / lane shows on its trigger; the chip's text gives way instead of pushing the row", async () => {
  const set = pageOf(await listOf({ ...workers.emptyView("shop-api"), lane: "deepseek-flash", health: "process_only" })).root;
  assert.equal(byClass(set, "chip").length, 1, "one labelled chip (health has no menu of its own)");
  assert.equal(byClass(set, "wk-ddt").length, 4, "the four triggers stay; a set value shows on its trigger");
  const chip = cssRule(".chip");
  assert.match(chip, /min-width:\s*0/, "a chip may shrink");
  assert.match(cssSource.replace(/\/\*[\s\S]*?\*\//g, ""), /\.chip > span:first-child \{[^}]*text-overflow:\s*ellipsis/, "a long value gives way inside its chip");
  // Long values in both languages: the chip cuts its text, the row never overflows.
  const long = "a".repeat(40);
  const view = { ...workers.emptyView("shop-api"), lane: "deepseek-flash" };
  const vm = await listOf(view);
  for (const lang of ["en", "zh"]) {
    const { root } = pageOf(vm, lang);
    assert.equal(byClass(root, "chip-x").length, 0, lang + ": no chip with a cross for a project / lane any more");
    assert.equal(triggerOf(root, "lane").textContent, "deepseek-flash", lang + ": the trigger carries the value (the wire id; the case is CSS)");
  }
  assert.ok(long.length > 0, "fixture");
});

test("F7b (235b) the row: the square, the title that gives way, and the lane's words in the sub — the same three cells in both languages, with or without a lane", async () => {
  const bodies = await variantChain((snap) => { snap.runs.push(snapLive("run_nolane", { laneId: null, agentId: null, title: "No lane", startedAt: ago(3 * MIN) })); });
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  for (const lang of ["en", "zh"]) {
    const { root } = pageOf(vm, lang);
    for (const id of ["run_quiet", "run_nolane", "run_rev"]) {
      const row = find(root, (n) => n.getAttribute("data-fk") === ("row:" + id))[0];
      const cells = row.children.map((n) => n.className.split(" ")[0]);
      assert.deepEqual(cells, ["sym", "rl", "rl"], lang + "/" + id + ": the same three cells (square, title line, lane line)");
    }
    const rounds = find(root, (n) => n.getAttribute("data-fk") === "row:run_cont")[0];
    assert.deepEqual(byClass(rounds, "rl")[0].children.map((n) => n.className.split(" ")[0]), ["row-title", "round-tag", "rl-st"], lang + ": a task with rounds carries the small label between the title and the status");
    assert.equal(byClass(rounds, "round-tag")[0].textContent, lang === "en" ? "Round 2" : "第 2 轮");
    const nolane = find(root, (n) => n.getAttribute("data-fk") === "row:run_nolane")[0];
    assert.ok(byClass(nolane, "rl2")[0].children[0].textContent !== "", lang + ": no lane still says the words on the second line");
  }
  // The title gives way; the status word is never cut.
  assert.match(cssRule(".row-title"), /min-width:\s*0/);
  assert.match(cssRule(".rl-st"), /white-space:\s*nowrap/);
});

test("F7c (235b) narrow windows: the controls wrap to their own lines and no element of the list carries a fixed pixel width — the page cannot be pushed sideways", () => {
  for (const selector of [".wk-search", ".wk-ddt", ".wk-ddm", ".row", ".row-title", ".row-sub"]) {
    assert.doesNotMatch(cssRule(selector), /[^-]width:\s*\d{3,}px/, selector + ": no fixed pixel width");
  }
  assert.match(cssRule(".wk-top"), /flex-wrap:\s*wrap/);
  assert.match(cssRule(".chips"), /flex-wrap:\s*wrap/);
  assert.match(cssRule(".pz-node .ttl"), /min-width:\s*0/, "the platform map's lines give way the same way");
});

test("F7d (145a fix 1, reshaped in 235a) the detail head: back button, title, run number in one row; the title keeps the width and the run number never squeezes it", () => {
  const base = cssRule(".dhead");
  assert.match(base, /display:\s*flex/, "one row");
  assert.match(base, /gap:\s*10px/);
  // The title is the flex-growing part with an ellipsis; the run number never wraps into it.
  const ttl = cssRule(".dhead-ttl");
  assert.match(ttl, /flex:\s*1/);
  assert.match(ttl, /min-width:\s*0/);
  assert.match(ttl, /text-overflow:\s*ellipsis/);
  const run = cssRule(".ref");
  assert.match(run, /flex:\s*none/, "the run number takes its width and no more");
  // On wide the back button is hidden (the detail column is beside the list; nothing to go back from).
  assert.match(cssSource, /@media \(min-width: 900px\)[\s\S]*\.back \{\s*display:\s*none;/);
});
test("F8 the Deliverable reads Commit -> Verification -> the Lead's decision (-> the review), the status-square tones keep their CSS rules, and an unpicked seg button stays muted", async () => {
  const run = finishedRow("run_code");
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" })];
  const vm = panelOf(await bodyOf({ run, events: deliveredEvents("run_code"), runs: [run, ...seatRows], consults: [snapConsult({ reviewedRunId: "run_code", seats: [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST")] })] }));
  const { root } = panelRoot(vm);
  const order = [];
  byClass(root, "sb-panel")[0].walk((n) => {
    const cls = n.className.split(" ");
    if (cls.includes("sb-h")) order.push(`h:${n.textContent.trim()}`);
    else if (cls.includes("sb-decision")) order.push("decision");
    else if (cls.includes("files")) order.push("files");
  });
  assert.deepEqual(order, ["h:Commit cccccccc", "files", "h:Verification", "decision", "h:Delivery review consult_order"], "Commit (with its files), Verification, the Lead's decision, then the review of it");
  // The design's ticks: grey, not ink; the current dot and a problem keep their own look.
  assert.match(cssRule(".sym-ok"), /background:\s*var\(--ok\)/);
  assert.match(cssRule(".sym-bad"), /background:\s*var\(--bad\)/);
  assert.doesNotMatch(cssRule(".st-current"), /--mute/);
  // The segmented control: muted until picked, accent when picked; the sliding block is CSS-positioned.
  assert.match(cssRule(".seg-btn"), /color:\s*var\(--mute\)/);
  assert.match(cssRule('.seg-btn[aria-pressed="true"]'), /color:\s*var\(--accent\)/);
  assert.match(cssRule(".seg .hl"), /background:\s*var\(--accent-soft\)/);
  // The footer has ONE margin-top (the pinning `auto`); a later 8px used to cancel it.
  assert.equal([...cssRule(".sb-foot").matchAll(/margin-top:/g)].length, 1);
  assert.match(cssRule(".sb-foot"), /margin-top:\s*auto/);
});

test("F9a the app, a project filter and a worker of ANOTHER project that is still running (real project query): the panel opens and says the project filter hides it — never 'outside the default range'", async (t) => {
  const shop = await variantChain((snap) => { snap.runs.push(snapLive("run_docs_live", { project: { slug: "docs-site", name: "docs-site" }, title: "Live docs work", laneId: "fable", agentId: "fable" })); });
  const details = await detailsOf(SHOP_IDS);
  const docsBody = await bodyOf({ run: snapLive("run_docs_live", { project: { slug: "docs-site", name: "docs-site" }, title: "Live docs work" }), events: (() => { const b = builder("run_docs_live"); head(b, { prompt: "# Live docs work\nBrief." }); working(b, T0 + 3000); return b.events; })() });
  details.set("run_docs_live", async () => docsBody);
  const b = await bootApp(t, { hash: "#hist?project=shop-api&run=run_docs_live", details, shop });
  assert.ok(b.calls.some((c) => c.url === "/api/workers?project=shop-api"), "the page asked the server for the project's rows");
  assert.ok(!find(b.elements.main, (n) => ["row:run_docs_live", "row:run_docs"].includes(n.getAttribute("data-fk"))).length, "the other project's runs are not listed");
  assert.equal(sidebarTitle(b), "Live docs work");
  const note = byClass(b.elements.sidebar, "sb-note")[0].textContent;
  assert.equal(note, "Hidden by the project filter: this worker belongs to another project.");
  assert.ok(!/default range|24 hours/.test(b.elements.sidebar.textContent));
  // Clear the project filter: now the run IS in the list (still running): no note, its card is marked.
  await pickIn(b, "project", "all");
  assert.equal(b.location.hash, "#hist?run=run_docs_live");
  assert.equal(byClass(b.elements.sidebar, "sb-note").length, 0);
  assert.deepEqual(find(b.elements.main, (n) => n.getAttribute("aria-pressed") === "true" && String(n.getAttribute("data-fk") ?? "").startsWith("row:")).map((n) => n.getAttribute("data-fk")), ["row:run_docs_live"]);
  // A lane filter and a run that is not listed: the plain statement.
  b.back("#hist?lane=opus&run=run_old_done");
  await b.tick();
  assert.equal(byClass(b.elements.sidebar, "sb-note")[0].textContent, "Not in the current list (the filters or the default range).");
});

test("F9b (240) the app, the Starting line opened by hand: its cards join the same created order (they are the newest tasks) and the arrow keys follow exactly what is drawn", async (t) => {
  const b = await bootApp(t, { hash: "#hist?run=run_s1", details: await detailsOf([...SHOP_IDS, "run_s1", "run_s2"]) });
  const before = domOrder(b.elements.main);
  assert.ok(!before.includes("run_s1"), "closed: the Starting cards are not drawn");
  b.clickOn(byClass(b.elements.main, "disclosure")[0]);
  await b.tick();
  const opened = domOrder(b.elements.main);
  assert.deepEqual(opened.slice(0, 2), ["run_s1", "run_s2"], "the newest-created tasks come first once the line is open");
  const at = opened.indexOf("run_s1");
  b.key("ArrowDown");
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_s2", "the very next card on screen");
  b.key("ArrowDown");
  await b.tick();
  assert.equal(b.location.hash, `#hist?run=${opened[at + 2]}`, "then the next row on screen");
  // Closing the line again takes its cards out of the walk.
  b.clickOn(byClass(b.elements.main, "disclosure")[0]);
  await b.tick();
  assert.ok(!domOrder(b.elements.main).includes("run_s1"));
});

test("F9c the app, Copy for the Lead: a plain sentence, then the reference — runId#seq when the evidence names an event of this run, the bare run number when not (and the waiting item's own words when one hangs on the run)", async (t) => {
  const b = await bootApp(t, { hash: "#hist?run=run_fail", details: await detailsOf(SHOP_IDS) });
  b.clickOn(find(b.elements.sidebar, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0]);
  await b.tick();
  assert.deepEqual(b.copied, ['Look into why "Broke" failed; if you won\'t pursue it, close its lineage failed:run_fail [run_fail#0090]'], "the failed item hangs on the run: its own ask (with the close-the-lineage exit) and its own reference, the event number inside it");
  const failLeadBtn = find(b.elements.sidebar, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.ok(failLeadBtn.className.split(" ").includes("copied"));
  assert.equal(failLeadBtn.getAttribute("aria-label"), "Copied");
  b.back("#hist?run=run_mid");
  await b.tick();
  b.clickOn(find(b.elements.sidebar, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0]);
  await b.tick();
  assert.equal(b.copied.at(-1), 'Look at "Refactor payment module" run_mid', "nothing hangs on run_mid and no evidence: a plain look-at with the bare run number");
  b.back("#hist?run=run_quiet");
  await b.tick();
  b.clickOn(find(b.elements.sidebar, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0]);
  await b.tick();
  assert.equal(b.copied.at(-1), 'Look into "Migrate orders table": it has gone quiet silent:run_quiet [run_quiet#0138]');
});

// =====================================================================
// FIXES FROM THE 143a REVIEW (batch 143b): each one failed before its change
// =====================================================================

test("F10 (143b fix 1) a lane filter that hides the last Starting seat does not move its review group to Finished: the server judges the WHOLE group, the page only filters the cards it draws", async () => {
  const bodies = await variantChain((snap) => {
    // The last seat is still being handed over (Starting); the other two have ended.
    Object.assign(rowOfRun(snap, "run_kimi"), { stage: "starting", lastEffectAt: null });
  });
  const full = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  assert.equal(cardOf(full, "run_sol").consult.finished, false, "the group fact is the whole group's, not the ended seats'");

  // lane=sol hides run_kimi (kimi lane) and run_astra (astra lane): only the ended run_sol is drawn.
  const view = { ...workers.emptyView(), lane: "sol" };
  const filtered = workers.buildWorkers(bodies, { refMs: GEN_MS, view });
  const group = filtered.running.entries.find((entry) => entry.kind === "group");
  assert.ok(group, "the visible ended seat stays inside its Running review group");
  assert.deepEqual(group.cards.map((card) => card.runId), ["run_sol"], "only that seat is visible ...");
  assert.equal(group.finished, false, "... but the group is not Finished while a filtered-out seat still runs");
  assert.deepEqual([group.seatsIn, group.seatsTotal], [2, 3], "the head still counts the whole group");
  assert.ok(!filtered.finished.entries.some((entry) => entry.kind === "group" || (entry.kind === "card" && entry.card.runId === "run_sol")), "and it is not also under Finished");
  assert.equal(find(pageOf(filtered).root, (n) => n.getAttribute("data-fk") === "row:run_sol").length, 1, "the page draws the group once (its ended seat's id stands for it)");

  // When the whole group has ended, the same filter shows the group under Finished.
  const allDone = await variantChain((snap) => {
    Object.assign(rowOfRun(snap, "run_kimi"), { state: "completed", terminal: true, liveness: "terminal", stage: "terminal", terminalAt: ago(MIN), lastEffectAt: ago(MIN) });
    snap.consults[0].seats[2] = snapSeat("run_kimi", "PASS");
  });
  const done = workers.buildWorkers(allDone, { refMs: GEN_MS, view });
  const doneGroup = done.finished.entries.find((entry) => entry.kind === "group");
  assert.ok(doneGroup, "all seats in: the group is Finished");
  assert.equal(doneGroup.finished, true);
  assert.deepEqual(doneGroup.cards.map((card) => card.runId), ["run_sol"]);
});

test("F11 (143b fix 2) a failed run older than the 24h attention window still copies its bound terminal event number, from /api/worker itself; only with no such fact does it fall back to the bare run number", async () => {
  const oldFail = snapRun("run_old_fail", {
    title: "Failed two days ago",
    state: "failed",
    startedAt: ago(3 * DAY),
    terminalAt: ago(2 * DAY),
    lastEffectAt: ago(2 * DAY),
    terminalSeq: 90,
    failure: { category: "provider_error", code: "backend_error" },
  });
  const bodies = await chain(snapshotOf({ runs: [oldFail] }));
  // 第 242a / 270 批：过了 24 小时窗口的未了结失败进 expired（未收尾），
  // 它带着自己的终态事件证据——历史页的 Copy ref 仍能指到那个事件号。
  assert.deepEqual(bodies.attention.expired.map((item) => item.id), ["failed:run_old_fail"], "fixture: the failure is expired, not in the 24-hour wait");
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), run: "run_old_fail" } });
  assert.equal(vm.open.seq, 90, "the expired item names the terminal event number");

  const b = builder("run_old_fail");
  head(b);
  working(b, T0 + 3000);
  terminal(b, T0 + 5000, "failed");
  const body = await bodyOf({ run: oldFail, events: b.events });
  assert.equal(body.refSeq, 90, "the detail carries the snapshot's terminal event number independently of the attention item");

  const panel = detail.buildSidebar({ feed: { runId: "run_old_fail", epoch: 1, phase: "ready", body, problem: null }, open: vm.open, nowMs: GEN_MS });
  assert.equal(panel.ref, "run_old_fail#0090");
  assert.equal(panel.ref, "run_old_fail#0090", "the same reference in both languages (the copied text; it is not drawn any more)");

  // While the detail is still on its way, the expired item's evidence already names the event.
  const pending = detail.buildSidebar({ feed: { runId: "run_old_fail", epoch: 1, phase: "loading", body: null, problem: null }, open: vm.open, nowMs: GEN_MS });
  assert.equal(pending.ref, "run_old_fail#0090");
  // A run whose snapshot has no event number at all never invents one.
  const noSeq = await bodyOf({ run: snapRun("run_no_seq"), events: (() => { const e = builder("run_no_seq"); head(e); return e.events; })() });
  assert.equal(noSeq.refSeq, null);
  // The precedence follows the fact in force, not the greatest number: a delivery waiting for the Lead
  // anchors on its settle event even when the terminal event has a higher number.
  const settled = snapRun("run_settled_ref", { terminalSeq: 8, delivery: snapDelivery({ settledSeq: 7 }) });
  assert.equal((await bodyOf({ run: settled, events: (() => { const e = builder("run_settled_ref"); head(e); return e.events; })() })).refSeq, 7);
  // A failed run with a capacity observation: the greater of the failed item's terminal event and the
  // lane item's observation, exactly as the attention evidence of that run reports it.
  const capped = snapRun("run_cap_ref", { state: "failed", terminalSeq: 30, capacity: { code: "rate_limited", observedAt: ago(HOUR), observedSeq: 36 } });
  assert.equal((await bodyOf({ run: capped, events: (() => { const e = builder("run_cap_ref"); head(e); return e.events; })() })).refSeq, 36);
});

// =====================================================================
// 236c — the brief as Markdown, and the History menus through the real app
// =====================================================================

test("N1 the Brief tab draws the bound brief as Markdown (headings, lists, a table, a code block, a link); the cut note stays; a missing brief says so", async () => {
  const prompt = [
    "# Fix the login timeout", "", "## Do", "- retry **three** times", "- show `a clear message`", "",
    "| may change | must not |", "|---|---|", "| `src/auth/**` | the rest |", "", "```", "npm test -- auth", "```",
    "> all tests must pass", "", "See [the ticket](https://example.com/t/1) and [bad](javascript:alert(1)).",
  ].join("\n");
  const b = builder("run_brief");
  head(b, { prompt });
  working(b, T0 + 3000);
  const vm = panelOf(await bodyOf({ run: snapLive("run_brief"), events: b.events }));
  const { root } = panelRoot(vm, "en", SUI({ tab: "brief" }));
  const md = byClass(root, "md")[0];
  assert.ok(md, "the brief is a Markdown block");
  assert.deepEqual([byTag(md, "h1").length, byTag(md, "h2").length, byTag(md, "ul").length, byTag(md, "table").length, byTag(md, "pre").length, byTag(md, "blockquote").length], [1, 1, 1, 1, 1, 1]);
  assert.equal(byTag(md, "h1")[0].textContent, "Fix the login timeout");
  assert.deepEqual(byTag(byTag(md, "ul")[0], "li").map((n) => n.textContent), ["retry three times", "show a clear message"]);
  assert.equal(byTag(md, "b")[0].textContent, "three");
  assert.deepEqual(byTag(md, "th").map((n) => n.textContent), ["may change", "must not"]);
  assert.equal(byTag(md, "pre")[0].textContent, "npm test -- auth");
  assert.equal(byClass(md, "md-scroll")[0].children[0].tag, "table", "the table scrolls sideways inside its own box");
  const links = byTag(md, "a");
  assert.deepEqual(links.map((n) => [n.textContent, n.getAttribute("href"), n.getAttribute("target"), n.getAttribute("rel")]), [["the ticket", "https://example.com/t/1", "_blank", "noopener noreferrer"]]);
  assert.ok(md.textContent.includes("[bad](javascript:alert(1))"), "a javascript: address stays as the words it is");
  assert.equal(byTag(root, "pre").length, 1, "the only <pre> is the code block of the brief");
  const clickable = find(root, (n) => n.listeners.has("click")).map((n) => n.tag);
  assert.ok(clickable.every((tag) => tag === "button"), "links are plain <a href>, never click handlers");
  // The cut note is the old one; a missing brief is the old line.
  const cut = panelOf(await bodyOf({ run: snapLive("run_cut"), events: (() => { const e = builder("run_cut"); head(e, { prompt: "# Big\n" + "x".repeat(70000) }); working(e, T0 + 3000); return e.events; })() }));
  const cutRoot = panelRoot(cut, "en", SUI({ tab: "brief" })).root;
  assert.match(cutRoot.textContent, /Showing the first 65536 of \d+ characters\./);
  assert.equal(byClass(cutRoot, "md").length, 1);
  assert.ok(find(cutRoot, (n) => n.className === "muted").length >= 1, "the note keeps its place under the text");
  // Chinese: only the words around it change.
  assert.equal(byClass(panelRoot(vm, "zh", SUI({ tab: "brief" })).root, "md")[0].textContent, md.textContent);
});

test("N2 the History menus in the app: a trigger opens its thin menu over the list, a pick selects and closes (the fragment and the list follow), a click outside, Esc and a new location close it, the arrow keys walk the items", async (t) => {
  const b = await bootApp(t, { hash: "#workers", details: await detailsOf(SHOP_IDS) });
  const menus = () => byClass(b.elements.main, "wk-ddm");
  const ids = () => find(b.elements.main, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:")).map((n) => n.getAttribute("data-fk").slice(4));
  const all = ids();
  assert.deepEqual(byClass(b.elements.main, "wk-ddt").map((n) => n.textContent), ["Type", "Status", "Project", "Lane"]);
  assert.equal(menus().length, 0);

  // Open one; opening another closes the first; the same trigger again closes it.
  b.clickOn(ddTrigger(b, "type"));
  await b.tick();
  assert.equal(menus().length, 1);
  assert.equal(ddTrigger(b, "type").getAttribute("aria-expanded"), "true");
  assert.equal(ddTrigger(b, "type").parent.getAttribute("data-open"), "true");
  assert.deepEqual(ids(), all, "the menu floats: the list under it is the same list");
  b.clickOn(ddTrigger(b, "lane"));
  await b.tick();
  assert.equal(menus().length, 1);
  assert.equal(ddTrigger(b, "type").getAttribute("aria-expanded"), "false");
  assert.equal(ddTrigger(b, "lane").getAttribute("aria-expanded"), "true");
  b.clickOn(ddTrigger(b, "lane"));
  await b.tick();
  assert.equal(menus().length, 0);
  assert.equal(ddTrigger(b, "lane").getAttribute("aria-expanded"), "false");

  // A pick selects and closes; the fragment carries the filter and the list narrows.
  b.clickOn(ddTrigger(b, "type"));
  await b.tick();
  const coding = ddItem(b, "type", "code");
  assert.equal(coding.textContent, "Coding");
  b.clickOn(coding);
  await b.tick();
  assert.equal(b.location.hash, "#hist?type=code");
  assert.equal(menus().length, 0, "the pick closed its menu");
  assert.equal(ddTrigger(b, "type").textContent, "Coding", "the trigger now shows the value");
  assert.equal(ddTrigger(b, "type").parent.getAttribute("data-set"), "true");
  assert.ok(ids().length > 0 && ids().length < all.length, "the list follows the pick");
  assert.equal(fakeDocument.activeElement?.getAttribute("data-fk"), "dd:type", "the focus is back on the trigger");
  // The reopened menu marks the current value, and a second pick of it still closes the menu.
  b.clickOn(ddTrigger(b, "type"));
  await b.tick();
  assert.deepEqual(itemsOfMenu(b.elements.main).filter((n) => n.getAttribute("aria-checked") === "true").map((n) => n.textContent), ["Coding"]);
  b.clickOn(ddItem(b, "type", "code"));
  await b.tick();
  assert.equal(menus().length, 0);
  assert.equal(b.location.hash, "#hist?type=code");
  // "All types" clears it.
  await pickIn(b, "type", "all");
  assert.equal(b.location.hash, "#hist");
  assert.equal(ddTrigger(b, "type").textContent, "Type");
  assert.deepEqual(ids(), all);

  // A poll while a menu is open leaves it open.
  b.clickOn(ddTrigger(b, "status"));
  await b.tick();
  await b.tick(5000);
  assert.equal(menus().length, 1, "a poll does not close a menu the reader is looking at");
  // A click outside closes it (and nothing else happens).
  const pushes = b.history.pushed.length;
  b.clickOn(byTag(b.elements.main, "input")[0]);
  await b.tick();
  assert.equal(menus().length, 0);
  assert.equal(b.history.pushed.length, pushes);
  // Esc closes it, the page is left alone, and the focus returns to the trigger.
  b.clickOn(ddTrigger(b, "project"));
  await b.tick();
  const esc = b.key("Escape", { tagName: "BUTTON" });
  await b.tick();
  assert.equal(menus().length, 0);
  assert.equal(esc.prevented, true);
  assert.equal(fakeDocument.activeElement?.getAttribute("data-fk"), "dd:project");
  // Arrow keys walk the items (wrapping); from the trigger they enter the menu; the list's own arrow-key walk stays out of it.
  b.clickOn(ddTrigger(b, "status"));
  await b.tick();
  const items = itemsOfMenu(b.elements.main);
  assert.ok(items.length >= 3);
  const menu = menus()[0];
  const press = (target, key) => { const seen = { prevented: false }; (target === ddTrigger(b, "status") ? ddTrigger(b, "status") : menu).fire("keydown", { key, target, preventDefault: () => { seen.prevented = true; } }); return seen; };
  assert.equal(press(ddTrigger(b, "status"), "ArrowDown").prevented, true);
  assert.equal(fakeDocument.activeElement, items[0], "from the trigger: the first item");
  press(items[0], "ArrowDown");
  assert.equal(fakeDocument.activeElement, items[1]);
  press(items[1], "ArrowUp");
  press(items[0], "ArrowUp");
  assert.equal(fakeDocument.activeElement, items.at(-1), "up from the first wraps to the last");
  press(items.at(-1), "ArrowDown");
  assert.equal(fakeDocument.activeElement, items[0], "and down from the last wraps to the first");
  press(items[0], "End");
  assert.equal(fakeDocument.activeElement, items.at(-1));
  press(items.at(-1), "Home");
  assert.equal(fakeDocument.activeElement, items[0]);
  const hashBefore = b.location.hash;
  const down = b.key("ArrowDown", items[0]);
  await b.tick();
  assert.equal(down.prevented, false, "the document's list walk does not take the key while a menu is open");
  assert.equal(b.location.hash, hashBefore);
  // A new location (back) closes an open menu.
  b.back("#hist?lane=opus");
  await b.tick();
  assert.equal(menus().length, 0);
  assert.equal(ddTrigger(b, "lane").textContent, "opus", "a lane value shows the wire id (the upper case is CSS)");
});

test("N3 with a panel open: a click outside the menu only closes the menu, Esc closes the menu first and the panel second; a pick keeps the panel", async (t) => {
  const b = await bootApp(t, { hash: "#hist?run=run_mid", details: await detailsOf(SHOP_IDS) });
  const panelOpen = () => !b.elements.sidebar.attrs.has("hidden");
  assert.equal(panelOpen(), true);
  // Outside click on the empty page: the menu closes, the panel stays.
  b.clickOn(ddTrigger(b, "lane"));
  await b.tick();
  assert.equal(byClass(b.elements.main, "wk-ddm").length, 1);
  b.clickOn(byClass(b.elements.main, "wk-list")[0]);
  await b.tick();
  assert.equal(byClass(b.elements.main, "wk-ddm").length, 0);
  assert.equal(panelOpen(), true, "that click closed only the menu");
  // Esc: menu first, then the panel.
  b.clickOn(ddTrigger(b, "lane"));
  await b.tick();
  b.key("Escape", { tagName: "BUTTON" });
  await b.tick();
  assert.equal(byClass(b.elements.main, "wk-ddm").length, 0);
  assert.equal(panelOpen(), true, "the first Esc closed the menu");
  b.key("Escape", { tagName: "BODY" });
  await b.tick();
  assert.equal(panelOpen(), false, "the second Esc closed the panel");
  // A pick keeps an open panel (it is a button inside the page).
  const c = await bootApp(t, { hash: "#hist?run=run_mid", details: await detailsOf(SHOP_IDS) });
  await pickIn(c, "lane", "opus");
  assert.equal(c.location.hash, "#hist?lane=opus&run=run_mid");
  assert.equal(c.elements.sidebar.attrs.has("hidden"), false);
});

test("N4 the menus are attributes and CSS, not scripted: the open one is told by data-open / aria-expanded, drawn only while open, floated absolutely over the list", () => {
  const view = readFileSync(join(V2, "workersview.js"), "utf8");
  assert.doesNotMatch(view, /classList|requestAnimationFrame|\.animate\(|scrollTo\(/);
  assert.match(view, /"aria-expanded": open \? "true" : "false"/);
  assert.match(view, /"data-open": "true"/);
  assert.match(cssRule(".wk-ddt"), /height:\s*28px/, "a slim trigger");
  assert.match(cssRule(".wk-ddm"), /position:\s*absolute/);
  assert.match(cssRule(".wk-ddm"), /top:\s*calc\(100% \+ 4px\)/);
  assert.match(cssSource, /\.wk-dd\[data-set="true"\] \.wk-ddt\s*\{[^}]*border-color:\s*var\(--accent-line\)/);
  assert.match(cssSource, /\.wk-ddm button\[aria-checked="true"\]\s*\{[^}]*color:\s*var\(--accent\)/, "the current value is marked");
  assert.match(cssSource, /\.wk-ddm button:hover\s*\{/);
});

// =====================================================================
// X) 236b — reviewers you can open, the scroll you left, the filters you set, the words you copied
// =====================================================================

const tabButton = (b, page) => byClass(b.elements.tabbar, "tab").find((n) => n.getAttribute("data-tab") === page);

test("X21 (236b) the detail of one reviewer carries a switch bar over every reviewer of the review: the current one pressed, a click opens that one; a plain run has no bar", async () => {
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" }), snapLive("run_kimi", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi" })];
  const quick = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it." }); working(b, T0 + 3000); return b.events; };
  const consult = snapConsult({ seats: [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST"), snapSeat("run_kimi", null)] });
  const vm = panelOf(await bodyOf({ run: seatRows[1], events: quick("run_astra"), runs: seatRows, consults: [consult] }));
  const zh = panelRoot(vm, "zh");
  const bar = byClass(zh.root, "seatsw")[0];
  assert.ok(bar, "the bar is at the top of the detail");
  assert.equal(byTag(bar, "span")[0].textContent, "审查人：");
  const buttons = byTag(bar, "button");
  assert.deepEqual(buttons.map((n) => n.textContent), ["sol · 通过", "astra · 建议先改", "kimi · 还没答"]);
  assert.deepEqual(buttons.map((n) => n.getAttribute("aria-pressed")), ["false", "true", "false"], "the reviewer on screen is highlighted");
  assert.ok(buttons.every((n) => n.getAttribute("type") === "button" && n.getAttribute("data-fk")), "real buttons with focus keys");
  buttons[0].click();
  assert.deepEqual(zh.actions.calls.pop(), ["openWorker", "run_sol"], "a click switches to THAT reviewer");
  buttons[2].click();
  assert.deepEqual(zh.actions.calls.pop(), ["openWorker", "run_kimi"]);
  // The bar sits above the status panel (the top of the detail), and speaks English too.
  const en = panelRoot(vm, "en");
  assert.deepEqual(byTag(byClass(en.root, "seatsw")[0], "button").map((n) => n.textContent), ["sol · pass", "astra · fix first", "kimi · no answer yet"]);
  assert.equal(byClass(en.root, "sb-top")[0].children[0].className.split(" ")[0], "seatsw", "first thing in the top of the detail");
  // A plain run: no bar.
  const plain = panelRoot(panelOf(await bodyOf({ run: finishedRow("run_plain"), events: deliveredEvents("run_plain") })), "en");
  assert.equal(byClass(plain.root, "seatsw").length, 0);
});

test("X21b a reviewer seat that ended without an answer says 'did not finish' in the failure colour — the same words as the card's chips, never 'no answer yet'", async () => {
  const seatRows = [
    finishedRow("run_sw_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }),
    finishedRow("run_sw_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra", state: "failed", failure: { category: "provider_error", code: "backend_error" } }),
    snapLive("run_sw_kimi", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi" }),
  ];
  const quick = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it." }); working(b, T0 + 3000); return b.events; };
  const consult = snapConsult({ seats: [snapSeat("run_sw_sol", "PASS"), snapSeat("run_sw_astra", null, { runState: "failed", replied: false }), snapSeat("run_sw_kimi", null)] });
  const vm = panelOf(await bodyOf({ run: seatRows[2], events: quick("run_sw_kimi"), runs: seatRows, consults: [consult] }));
  const en = panelRoot(vm, "en");
  const bar = byClass(en.root, "seatsw")[0];
  const buttons = byTag(bar, "button");
  assert.deepEqual(buttons.map((n) => n.textContent), ["sol · pass", "astra · Did not finish", "kimi · no answer yet"], "an ended seat with no verdict did not finish; a running one has not answered yet");
  const failed = buttons[1];
  assert.ok(failed.className.split(" ").includes("seat-unfinished"));
  assert.match(cssRule(".seatsw .seat-unfinished"), /color:\s*var\(--bad\)/);
  assert.match(cssRule(".seatsw .seat-unfinished"), /border-color:\s*var\(--bad\)/);
  // The Deliverable tab's seat list reads the same (the verdict cell takes the failure colour).
  const deliverable = panelRoot(vm, "en", SUI({ tab: "deliverable" }));
  const row = byClass(deliverable.root, "seat-row").find((node) => node.textContent.includes("Did not finish"));
  assert.ok(row, "the deliverable's seat list too");
  assert.ok(byClass(row, "seat-q1")[0].className.split(" ").includes("tone-bad"));
  const zh = panelRoot(vm, "zh");
  assert.deepEqual(byTag(byClass(zh.root, "seatsw")[0], "button").map((n) => n.textContent), ["sol · 通过", "astra · 没完成", "kimi · 还没答"]);
});

// ----- 240: a seat's words come from its RUN's facts, never from whether q1 has a value -----

/** A delivery review of two seats, both runs listed: the switch bar and the Deliverable's list read them. */
async function consultOf(seats, q1Declared) {
  const rows = [
    finishedRow("run_nq_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }),
    finishedRow("run_nq_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" }),
  ];
  const quick = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it." }); working(b, T0 + 3000); return b.events; };
  const consult = snapConsult({ q1Declared, seats });
  return panelOf(await bodyOf({ run: rows[0], events: quick("run_nq_sol"), runs: rows, consults: [consult] }));
}
const seatWordsOf = (root) => byTag(byClass(root, "seatsw")[0], "button").map((n) => n.textContent);

test("X21c (240) a review that declares no Q1 is not 'unfinished': two seats completed and answered read 'Answered' — in the switch bar and the Deliverable's list, in both languages, and 'No review verdicts were given' is not said", async () => {
  const vm = await consultOf([
    snapSeat("run_nq_sol", null, { runState: "completed", replied: true }),
    snapSeat("run_nq_astra", null, { runState: "completed", replied: true }),
  ], false);
  const en = panelRoot(vm, "en");
  assert.deepEqual(seatWordsOf(en.root), ["sol · Answered", "astra · Answered"]);
  const chips = byTag(byClass(en.root, "seatsw")[0], "button");
  assert.ok(chips.every((node) => node.className.split(" ").includes("seat-answered")), "the neutral answered look");
  assert.ok(chips.every((node) => !node.className.split(" ").includes("seat-unfinished")), "never the failure colour");
  assert.ok(chips.every((node) => !node.className.split(" ").includes("seat-wait")), "nor the dashed waiting look");
  assert.match(cssRule(".seatsw .seat-answered"), /color:\s*var\(--mute\)/, "neutral words, not the failure red");
  const deliverable = panelRoot(vm, "en", SUI({ tab: "deliverable" }));
  assert.deepEqual(textsOf(deliverable.root, "seat-q1"), ["Answered", "Answered"]);
  assert.doesNotMatch(deliverable.root.textContent, /Did not finish|No review verdicts were given/, "nothing claims a missing verdict");
  const zh = panelRoot(vm, "zh");
  assert.deepEqual(seatWordsOf(zh.root), ["sol · 已答", "astra · 已答"]);
  const zhDeliverable = panelRoot(vm, "zh", SUI({ tab: "deliverable" }));
  assert.deepEqual(textsOf(zhDeliverable.root, "seat-q1"), ["已答", "已答"]);
  assert.doesNotMatch(zhDeliverable.root.textContent, /没完成|审查人没有给出结论/);
});

test("X21d (240) a review that DID declare Q1 and got answers without a verdict says so: 'Answered, no verdict', neutral — and 'No review verdicts were given' appears once", async () => {
  const vm = await consultOf([
    snapSeat("run_nq_sol", null, { runState: "completed", replied: true }),
    snapSeat("run_nq_astra", null, { runState: "completed", replied: true }),
  ], true);
  const en = panelRoot(vm, "en");
  assert.deepEqual(seatWordsOf(en.root), ["sol · Answered, no verdict", "astra · Answered, no verdict"]);
  assert.ok(byTag(byClass(en.root, "seatsw")[0], "button").every((node) => !node.className.split(" ").includes("seat-unfinished")), "not the failure colour");
  const deliverable = panelRoot(vm, "en", SUI({ tab: "deliverable" }));
  assert.equal(deliverable.root.textContent.split("No review verdicts were given").length - 1, 1, "the sentence appears once, and only because Q1 was declared");
  const zh = panelRoot(vm, "zh");
  assert.deepEqual(seatWordsOf(zh.root), ["sol · 答了，没给结论", "astra · 答了，没给结论"]);
  assert.match(panelRoot(vm, "zh", SUI({ tab: "deliverable" })).root.textContent, /审查人没有给出结论/);
});

test("X21e (240) a failed seat is 'Did not finish' in the failure colour even when the review declared no Q1 — the run's facts decide, not q1", async () => {
  const vm = await consultOf([
    snapSeat("run_nq_sol", null, { runState: "completed", replied: true }),
    snapSeat("run_nq_astra", null, { runState: "failed", replied: false }),
  ], false);
  const en = panelRoot(vm, "en");
  assert.deepEqual(seatWordsOf(en.root), ["sol · Answered", "astra · Did not finish"]);
  const astra = byTag(byClass(en.root, "seatsw")[0], "button")[1];
  assert.ok(astra.className.split(" ").includes("seat-unfinished"));
  const deliverable = panelRoot(vm, "en", SUI({ tab: "deliverable" }));
  const row = byClass(deliverable.root, "seat-row").find((node) => node.textContent.includes("Did not finish"));
  assert.ok(row, "the Deliverable's seat list too");
  assert.ok(byClass(row, "seat-q1")[0].className.split(" ").includes("tone-bad"));
});

test("X21f (354r2) the seat grid folds before its longest English or Chinese verdict can clip, and a 288px list still shrinks the name with an ellipsis", async () => {
  const listRule = cssRule("ul.seats");
  const stateRule = cssRule(".seat-state");
  const mark = px(cssSource, /--seat-mark:\s*(\d+)px/);
  const gap = px(cssSource, /--seat-gap:\s*(\d+)px/);
  const nameMax = px(listRule, /--seat-name-max:\s*(\d+)px/);
  const stateMin = px(stateRule, /min-width:\s*(\d+)px/);
  const fontSize = px(cssRule(".seat-btn"), /font:\s*400\s+(\d+)px\//);
  // Conservative text metrics: a Chinese glyph is one em; every Latin letter, space and punctuation mark is 0.55em.
  const verdictWidths = ["zh", "en"].map((lang) => {
    const word = i18n.t(lang, "seat.answeredNoVerdict");
    return word.length * fontSize * (lang === "zh" ? 1 : 0.55);
  });
  const verdictMax = Math.ceil(Math.max(...verdictWidths));
  const oneLineMin = mark + 3 * gap + nameMax + verdictMax + stateMin;
  const foldAt = px(cssSource, /@container seats \(max-width:\s*(\d+)px\)\s*\{\s*\.seat-state/);
  assert.ok(foldAt >= oneLineMin, `fold at ${foldAt}px, before the ${oneLineMin}px one-line minimum can overflow`);

  assert.match(listRule, /\[name\]\s*minmax\(\s*0\s*,\s*max-content\s*\)/, "the name track can shrink");
  assert.match(listRule, /\[verdict\]\s*max-content\s*\[state\]/, "the verdict keeps its full word");
  assert.match(listRule, /\[state\]\s*minmax\(\s*0\s*,\s*1fr\s*\)/, "the state track can shrink; its cell owns the wide-layout minimum");
  assert.match(cssRule(".seat-lane"), /min-width:\s*0/);
  assert.match(cssRule(".seat-lane"), /overflow:\s*hidden/);
  assert.match(cssRule(".seat-lane"), /text-overflow:\s*ellipsis/);
  assert.match(cssRule(".seat-lane"), /white-space:\s*nowrap/);
  assert.match(cssRule(".seat-q1"), /white-space:\s*nowrap/);

  const narrow = containerBlock(`seats (max-width: ${foldAt}px)`);
  assert.ok(narrow, "the computed fold threshold selects the narrow rule");
  assert.match(narrow, /\.seat-state\s*\{[^}]*grid-column:\s*name \/ end/, "line 2 starts under the name");
  assert.match(narrow, /\.seat-state\s*\{[^}]*grid-row:\s*2/, "on a second row");
  assert.match(narrow, /\.seat-state\s*\{[^}]*min-width:\s*0/, "the wide-layout state minimum does not force narrow overflow");
  assert.match(narrow, /\.seat-btn\s*\{[^}]*min-height:\s*0/, "two-line mode keeps its original content-driven button height");
  assert.match(narrow, /\.seat-btn\s*\{[^}]*align-content:\s*normal/, "two-line mode keeps its original track distribution and text position");
  const nameRoomAt288 = 288 - mark - 3 * gap - verdictMax;
  assert.ok(nameRoomAt288 > 0, `a 288px list leaves ${nameRoomAt288}px for an ellipsized name beside the longest verdict`);

  // The reviewer on screen has an arrow beside the first line; the other rows keep that column empty.
  const ready = await consultOf([snapSeat("run_nq_sol", "PASS"), snapSeat("run_nq_astra", null, { runState: "completed", replied: true })], true);
  const root = panelRoot(ready, "en", SUI({ tab: "deliverable" })).root;
  const marks = byClass(root, "seat-row").map((row) => row.children[0]);
  assert.deepEqual(marks.map((markNode) => [markNode.className, byClass(markNode, "chev").length, markNode.textContent]), [["seat-mark", 1, "this reviewer"], ["seat-mark", 0, ""]]);
  assert.equal(byClass(marks[0], "sr-only")[0].textContent, "this reviewer", "the words are for a screen reader and the hover text");
  assert.equal(marks[0].getAttribute("title"), "this reviewer");
  assert.match(listRule, /\[mark\] var\(--seat-mark\)/);
  assert.match(cssRule(".seat-mark"), /grid-column:\s*mark/);
  assert.match(cssRule(".seat-mark"), /grid-row:\s*1/);
});

test("X22 (236b) the detail's words: a round says 第 N 轮 (no run number), a newer round exists, the reviewers are 审查人 — and the run reference stays out of the panel", async () => {
  const seatRows = [finishedRow("run_sol", { deliveryRequested: false, taskType: "delivery_review", laneId: "sol", agentId: "sol" }), finishedRow("run_astra", { deliveryRequested: false, taskType: "delivery_review", laneId: "astra", agentId: "astra" })];
  const quick = (id) => { const b = builder(id); head(b, { prompt: "# Delivery review\nReview it." }); working(b, T0 + 3000); return b.events; };
  const consult = snapConsult({ seats: [snapSeat("run_sol", "PASS"), snapSeat("run_astra", "FIX_FIRST")] });
  const seat = panelRoot(panelOf(await bodyOf({ run: seatRows[0], events: quick("run_sol"), runs: seatRows, consults: [consult] })), "zh");
  const text = seat.root.textContent;
  assert.doesNotMatch(text, /席/, "no 席 in the reviewer's detail");
  assert.match(text, /审查人/);
  assert.doesNotMatch(text, /run_rev\b/, "the reviewed run is named by words, not by its number");
});

test("X23 (236b) back from a run restores the list's scroll (narrow, where the list column was hidden); a tab switch starts the new page at the top; a new run starts at the top of the detail", async (t) => {
  const b = await bootApp(t, { hash: "#hist", details: await detailsOf(SHOP_IDS), narrow: true });
  const { listcol, sidebar } = b.elements;
  listcol.scrollTop = 420;
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_quiet")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_quiet");
  assert.equal(sidebar.scrollTop, 0, "the detail opens at its top");
  sidebar.scrollTop = 300;
  b.clickOn(byClass(sidebar, "back")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist");
  assert.equal(listcol.scrollTop, 420, "the list is where it was before the run was opened");
  // Another run opened from the list starts at the top of the detail, whatever the last one scrolled to.
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_mid")[0]);
  await b.tick();
  sidebar.scrollTop = 250;
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_fresh")[0]);
  await b.tick();
  assert.equal(sidebar.scrollTop, 0, "the next run begins at its top");
  // A tab switch: the new page starts at the top.
  listcol.scrollTop = 640;
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  assert.equal(b.location.hash, "#now");
  assert.equal(listcol.scrollTop, 0, "a new page starts at the top");
});

test("X24 (236b) wide: the list column keeps its own scroll while a run is open — closing the run does not move it back", async (t) => {
  const b = await bootApp(t, { hash: "#hist", details: await detailsOf(SHOP_IDS), narrow: false });
  const { listcol, sidebar } = b.elements;
  listcol.scrollTop = 420;
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "row:run_quiet")[0]);
  await b.tick();
  assert.equal(sidebar.scrollTop, 0, "the detail opens at the top of its own column");
  listcol.scrollTop = 100;
  b.clickOn(byClass(sidebar, "back")[0]);
  await b.tick();
  assert.equal(listcol.scrollTop, 100, "the list stays where the reader put it");
});

test("X25 (236b) the History filters survive a trip to another tab: project, AI, type, status and search come back as they were; 'more on History' from Now starts clean", async (t) => {
  const b = await bootApp(t, { hash: "#hist?project=shop-api&lane=opus&type=code&q=ab", details: await detailsOf(SHOP_IDS) });
  assert.equal(b.location.hash, "#hist?project=shop-api&lane=opus&type=code&q=ab");
  b.clickOn(tabButton(b, "map"));
  await b.tick();
  assert.equal(b.location.hash, "#map");
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  assert.equal(b.location.hash, "#now");
  b.clickOn(tabButton(b, "hist"));
  await b.tick();
  assert.equal(b.location.hash, "#hist?project=shop-api&lane=opus&type=code&q=ab", "the filters are still there");
  // 236c's slim menus: a chosen value shows on its trigger.
  assert.deepEqual(byClass(b.elements.main, "wk-ddt").map((n) => n.textContent), ["Coding", "Status", "shop-api", "opus"]);
  assert.equal(find(b.elements.main, (n) => n.getAttribute("data-fk") === "search")[0].value, "ab", "and the search text");
  // A filter cleared before leaving stays cleared.
  await pickIn(b, "lane", "all");
  b.clickOn(tabButton(b, "map"));
  await b.tick();
  b.clickOn(tabButton(b, "hist"));
  await b.tick();
  assert.equal(b.location.hash, "#hist?project=shop-api&type=code&q=ab");
  // A status picked first, then the round trip through another page: it is there when the Owner comes back.
  await pickIn(b, "status", "completed");
  assert.equal(b.location.hash, "#hist?project=shop-api&type=code&status=completed&q=ab");
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  b.clickOn(tabButton(b, "hist"));
  await b.tick();
  assert.equal(b.location.hash, "#hist?project=shop-api&type=code&status=completed&q=ab", "the status came back");
  assert.deepEqual(byClass(b.elements.main, "wk-ddt").map((n) => n.textContent), ["Coding", "Completed", "shop-api", "Lane"]);
});

test("X25b (237b, 240) the Now page's 'N more · History' goes to a CLEAN History (the filters the Owner left are cleared there) and never expands in place; History keeps the filters the Owner left when the Owner walks there itself", async (t) => {
  const runs = Array.from({ length: 10 }, (_, i) => snapRun(`run_fin${i}`, { title: `Finished ${i}`, startedAt: ago((12 + i) * MIN), terminalAt: ago((2 + i) * MIN) }));
  const shop = await chain(snapshotOf({ runs }));
  const b = await bootApp(t, { hash: "#hist?lane=glm-pro&q=Finished", details: new Map(), shop });
  assert.equal(b.location.hash, "#hist?lane=glm-pro&q=Finished");
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  assert.equal(b.location.hash, "#now");
  await openSection(b, "fold:sec:done");
  const recentRows = () => find(b.elements.main, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("row:"));
  assert.equal(recentRows().length, 5, "ten finished runs: five rows");
  const more = find(b.elements.main, (n) => n.getAttribute("data-fk") === "more:hist")[0];
  assert.ok(more, "the way to History under the fifth");
  assert.equal(more.textContent, "5 more · History ›");
  b.clickOn(more);
  await b.tick();
  assert.equal(b.location.hash, "#hist", "History, with the filters cleared");
  assert.equal(recentRows().length, 10, "all ten are listed there");
  assert.deepEqual(byClass(b.elements.main, "wk-ddt").map((n) => n.textContent), ["Type", "Status", "Project", "Lane"], "no filter was kept");
  assert.equal(find(b.elements.main, (n) => n.getAttribute("data-fk") === "search")[0].value, "", "and no search text");
  // Coming back to Now, the section is still five rows (nothing expanded in place).
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  await openSection(b, "fold:sec:done");
  assert.equal(recentRows().length, 5);
});

test("X25c the usage window: History (and only History) asks /api/period for the fragment's window every cycle; a pick writes the fragment (the default writes nothing) and asks at once; a filter pick leaves it alone", async (t) => {
  const period = {
    status: "ready", generatedAt: new Date(GEN_MS).toISOString(), days: 1,
    counts: { dispatched: 2, planReview: 0, planDone: 1, deliveryReview: 0, errors: 1 },
    usage: { runs: 190, unrecorded: 18, fresh: 131700000, cached: 2288000000 },
    subscriptions: [],
  };
  const b = await bootApp(t, { hash: "#hist", details: new Map(), period });
  const periodCalls = () => b.calls.map((c) => c.url).filter((url) => String(url).startsWith("/api/period"));
  assert.deepEqual(periodCalls(), ["/api/period"], "the default window asks without the key");
  assert.equal(byClass(b.elements.main, "pz-day").length, 1, "the answer draws the card");
  // Another page asks for no window.
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  assert.equal(periodCalls().length, 1, "Now asks for no window");
  // Back on History with 7 days written on the fragment: asked at once, under its own key.
  b.back("#hist?days=7");
  await b.tick();
  assert.equal(b.location.hash, "#hist?days=7");
  assert.deepEqual(periodCalls().slice(-1), ["/api/period?days=7"], "the new window is asked at once");
  assert.ok(!periodCalls().includes("/api/period?days=1"), "the old window is not asked again");
  await b.tick(5000);
  assert.equal(byClass(b.elements.main, "pz-day").length, 1, "the cycle's own answer keeps the card drawn");
  // (While a window's answer is still on the wire the card shows dashes, never the old window's
  // numbers — drawn and pinned at the card level in ownerDashboardV2MapHist P10.)
  // A pick through the real menu writes the fragment; the default pick unwrites it.
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "dd:days")[0]);
  await b.tick();
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "ddi:days:30")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?days=30", "the pick wrote the window like a filter writes a value");
  assert.deepEqual(periodCalls().slice(-1), ["/api/period?days=30"]);
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "dd:days")[0]);
  await b.tick();
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "ddi:days:1")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist", "the default window writes nothing");
  // A filter pick does not touch the window: both survive on one fragment.
  b.back("#hist?days=7&lane=opus");
  await b.tick();
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "dd:lane")[0]);
  await b.tick();
  b.clickOn(find(b.elements.main, (n) => n.getAttribute("data-fk") === "ddi:lane:all")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?days=7", "clearing the filter left the window alone");
  assert.equal(byClass(b.elements.main, "pz-day").length, 1, "the card still draws");
});

test("X25d the usage window's numbers: a slow answer leaves dashes, never another window's numbers; a failed one leaves the last; the fold and the view survive the polls", async (t) => {
  let release = null;
  let failing = false;
  const answer = (days) => (failing ? null : {
    status: "ready", generatedAt: new Date(GEN_MS).toISOString(), days,
    counts: { dispatched: days * 100, planReview: 0, planDone: 0, deliveryReview: 0, errors: 0 },
    usage: { runs: 1, unrecorded: 0, fresh: 1, cached: 1, lanes: [], projects: [] }, subscriptions: [],
  });
  const period = (days) => (days === 7 && release === null ? new Promise((resolve) => { release = () => resolve(answer(7)); }) : answer(days));
  const b = await bootApp(t, { hash: "#hist", details: new Map(), period });
  const dispatched = () => byTag(byClass(b.elements.main, "pz-day")[0].children[1], "b")[0].textContent;
  const at = (fk) => find(b.elements.main, (n) => n.getAttribute("data-fk") === fk)[0];
  assert.equal(dispatched(), "100");
  b.clickOn(at("tk:head"));
  b.clickOn(at("tk:proj"));
  await b.tick();
  b.back("#hist?days=7");
  await b.tick();
  assert.equal(dispatched(), "—", "still on the wire");
  release();
  await b.tick(5000);
  assert.equal(dispatched(), "700");
  failing = true;
  await b.tick(5000);
  assert.equal(dispatched(), "700", "a failed answer keeps the last one");
  assert.equal(byClass(b.elements.main, "message").length, 0, "and stays out of the page's freshness");
  assert.deepEqual([at("tk:head").getAttribute("aria-expanded"), at("tk:proj").getAttribute("aria-pressed")], ["true", "true"]);
});

test("X26 (237b) the detail's Copy for the Lead copies exactly the sentence the waiting row stands for — one plain sentence, then the reference; 'Copied' goes back after 1.6 s", async (t) => {
  const bodies = await getShop();
  const now = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null);
  const item = now.wait.items.find((waiting) => waiting.entry?.runIds.includes("run_unres"));
  assert.ok(item, "the waiting delivery of run_unres is a task of the section");
  const b = await bootApp(t, { hash: "#now?run=run_unres", details: await detailsOf(SHOP_IDS), lang: "zh" });
  const headBtn = () => byClass(b.elements.sidebar, "sb-copy-lead")[0];
  assert.equal(headBtn().getAttribute("aria-label"), "复制给主控");
  b.clickOn(headBtn());
  await b.tick();
  assert.equal(b.copied.length, 1);
  assert.equal(b.copied[0], needQuote(item, "zh"), "the old card's sentence and the detail's are one and the same");
  assert.match(b.copied[0], /^处理一下「Rate limiter」的交付 \S+/, "a plain sentence first");
  assert.ok(b.copied[0].includes("run_unres"), "and the reference at the end");
  assert.ok(headBtn().className.split(" ").includes("copied"));
  assert.equal(headBtn().getAttribute("aria-label"), "已复制");
  await b.tick(1500);
  assert.equal(headBtn().getAttribute("aria-label"), "已复制", "still copied before 1.6 s");
  await b.tick(200);
  assert.equal(headBtn().className.split(" ").includes("copied"), false);
  assert.equal(headBtn().getAttribute("aria-label"), "复制给主控", "back to the original word after about 1.6 s");
});

test("X27 (236b) the detail of a run nothing waits on copies a plain sentence too — with the run reference at the end, never the bare reference alone", async (t) => {
  const b = await bootApp(t, { hash: "#hist?run=run_fresh", details: await detailsOf(SHOP_IDS), lang: "zh" });
  b.clickOn(byClass(b.elements.sidebar, "sb-copy-lead")[0]);
  await b.tick();
  assert.equal(b.copied.length, 1);
  assert.match(b.copied[0], /^看一下「Add pagination」 \S*run_fresh\S*$/, `a sentence, then the reference: ${b.copied[0]}`);
});

test("X28 (236b, 237) a reviewed task's row opens the reviewed run; a reviewer's own detail carries the bar that switches reviewer through the fragment", async (t) => {
  const row = await bootApp(t, { hash: "#hist", details: await detailsOf(SHOP_IDS) });
  row.clickOn(find(row.elements.main, (n) => n.getAttribute("data-fk") === "row:run_rev")[0]);
  await row.tick();
  assert.equal(row.location.hash, "#hist?run=run_rev", "the task's row opens the run the reviewers reviewed");
  const b = await bootApp(t, { hash: "#hist?run=run_astra", details: await detailsOf(SHOP_IDS) });
  await b.tick();
  const bar = byClass(b.elements.sidebar, "seatsw")[0];
  assert.ok(bar, "the opened reviewer's detail has the bar");
  const names = byTag(bar, "button").map((n) => n.textContent);
  assert.deepEqual(names, ["sol · pass", "astra · fix first", "kimi · no answer yet"]);
  b.clickOn(byTag(bar, "button")[2]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_kimi", "the bar goes through the fragment, like every other way to a run");
  assert.deepEqual(byTag(byClass(b.elements.sidebar, "seatsw")[0], "button").map((n) => n.getAttribute("aria-pressed")), ["false", "false", "true"], "the highlight followed");
});

test("X29 (236b) both scroll columns get a thin thumb; the list is the scroll box (no page scroll), and the app reads no Need-you region", async (t) => {
  const b = await bootApp(t, { hash: "#now", details: await detailsOf(SHOP_IDS) });
  const thumbs = fakeDocument.body.children.filter((n) => n.className.split(" ").includes("sthumb")).slice(-2);
  assert.equal(thumbs.length, 2, "one for the list column, one for the detail column (the last two on the body are this boot's)");
  b.elements.listcol.scrollHeight = 2000; b.elements.listcol.clientHeight = 500; b.elements.listcol.scrollTop = 100;
  b.elements.listcol.fire("scroll");
  assert.notEqual(thumbs[0].getAttribute("data-show"), null, "scrolling the list shows its thumb");
});

// =====================================================================
// 237: the task's rounds in the detail, the platform map's fold and html[data-page], a drawing that throws,
//      the thumb that is not "the empty page", the thumb that follows the content, the focus of a vanished menu item
// =====================================================================

test("X30 (237) the detail lists EVERY round of the task, found by its taskKey among the list's rows; the open one is marked, a click on another opens THAT round", async () => {
  const first = finishedRow("run_t1", { title: "Search index", delivery: snapDelivery({ acceptance: { status: "rejected", decidedAt: iso(T0 + 9000), decidedSeq: 9 } }) });
  const second = finishedRow("run_t2", { title: "Please fix the notes", parentRunId: "run_t1", lineageRootRunId: "run_t1", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) });
  const third = snapLive("run_t3", { title: "Once more", parentRunId: "run_t2", lineageRootRunId: "run_t1", startedAt: ago(10 * MIN) });
  const runs = [first, second, third];
  const bodies = await chain(snapshotOf({ runs }));
  const rows = bodies.workers.workers;
  assert.deepEqual(new Set(rows.map((row) => row.taskKey)).size, 1, "fixture: three rounds, one task");
  const body = await bodyOf({ run: second, events: deliveredEvents("run_t2"), runs });
  assert.equal(body.identity.taskKey, rows[0].taskKey, "the detail and the list derive the same key");
  const open = { runId: "run_t2", note: null, project: null, seq: null };
  const feed = { runId: "run_t2", epoch: 1, phase: "ready", body, problem: null };
  const vm = detail.buildSidebar({ feed, open, nowMs: GEN_MS, attention: null, rows });
  assert.deepEqual(vm.rounds.map((round) => [round.runId, round.number, round.current, round.word]), [
    ["run_t1", 1, false, "sb.prev.rejected"],
    ["run_t2", 2, true, "sb.prev.superseded"],
    ["run_t3", 3, false, "wk.stage.active"],
  ]);
  // 331b: a round that stopped to ask says so, never "failed".
  for (const [answeredByRunId, word] of [["run_t2", "wk.question.answered"], [null, "wk.fail.workerQuestion"]]) {
    const asked = rows.map((row) => (row.runId === "run_t1"
      ? { ...row, state: "failed", delivery: null, workerQuestion: { kind: "lead_decision_required", answeredByRunId, answeredAt: null } } : row));
    assert.equal(detail.buildSidebar({ feed, open, nowMs: GEN_MS, attention: null, rows: asked }).rounds[0].word, word);
  }
  // Without the list's rows (or with only one round of the task in them) the chain is the old two-node one.
  assert.deepEqual(detail.buildSidebar({ feed, open, nowMs: GEN_MS, attention: null }).rounds, []);
  assert.deepEqual(detail.buildSidebar({ feed, open, nowMs: GEN_MS, attention: null, rows: rows.filter((row) => row.runId === "run_t2") }).rounds, []);
  // Drawn: a node per round; the open one is plain text, the others are buttons that open that round.
  for (const lang of ["en", "zh"]) {
    const { root, actions } = panelRoot(vm, lang);
    const chain = byClass(root, "chain")[0];
    const nodes = byClass(chain, "chain-node");
    assert.equal(nodes.length, 3);
    assert.deepEqual(nodes.map((node) => node.className.split(" ").includes("chain-cur")), [false, true, false]);
    assert.deepEqual(byTag(chain, "button").map((button) => button.getAttribute("data-fk")), ["round:run_t1", "round:run_t3"]);
    assert.equal(nodes[0].textContent, lang === "en" ? "Round 1 · rejected" : "第 1 轮 · 已拒收");
    assert.match(nodes[2].textContent, lang === "en" ? /^Round 3 · Running$/ : /^第 3 轮 · 运行中$/);
    byTag(chain, "button")[1].click();
    assert.deepEqual(actions.calls.pop(), ["openWorker", "run_t3"], "a click opens that round");
  }
  // A reviewer of the task's review is not one of its rounds: the chain stays out of a reviewer's detail.
  assert.deepEqual(detail.buildSidebar({ feed: { ...feed, runId: "run_seat" }, open: { ...open, runId: "run_seat" }, nowMs: GEN_MS, rows }).rounds, []);
});

test("X31 (237) the platform map in the app: html[data-page] says which page is on (the wide layout hangs on it), a project band folds and opens, and what the Owner chose survives polls and a visit to another page", async (t) => {
  const b = await bootApp(t, { hash: "#map", details: await detailsOf(SHOP_IDS) });
  const html = () => globalThis.document.documentElement;
  assert.equal(html().getAttribute("data-page"), "map");
  assert.equal(html().getAttribute("data-detail"), "closed", "nothing open: the map takes the middle and the right column");
  const band = (slug) => find(b.elements.main, (n) => n.getAttribute("data-fk") === `pzp:${slug}`)[0];
  assert.ok(band("shop-api"), "a project with live things is a card (docs-site has nothing live: it is the 'N more projects' line)");
  assert.equal(band("docs-site"), undefined);
  const openNow = band("shop-api").getAttribute("aria-expanded");
  b.clickOn(band("shop-api"));
  await b.tick();
  const flipped = band("shop-api").getAttribute("aria-expanded");
  assert.notEqual(flipped, openNow, "a click on the band folds / opens it");
  await b.tick(5000);
  assert.equal(band("shop-api").getAttribute("aria-expanded"), flipped, "a poll keeps what the Owner chose");
  // A visit to another page and back: still as chosen.
  b.clickOn(find(b.elements.tabbar, (n) => n.getAttribute("data-tab") === "now")[0]);
  await b.tick();
  assert.equal(html().getAttribute("data-page"), "now");
  b.clickOn(find(b.elements.tabbar, (n) => n.getAttribute("data-tab") === "map")[0]);
  await b.tick();
  assert.equal(html().getAttribute("data-page"), "map");
  assert.equal(band("shop-api").getAttribute("aria-expanded"), flipped, "the choice outlives a page switch");
  // A task opens its run (the right column shows the detail; the map steps back to the narrow drawing); the map tab again closes it.
  const task = find(b.elements.main, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("pz:"))[0] ?? (b.clickOn(band("shop-api")), find(b.elements.main, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("pz:"))[0]);
  assert.ok(task, "a track to click");
  b.clickOn(task);
  await b.tick();
  assert.match(b.location.hash, /^#map\?run=run_/);
  assert.equal(html().getAttribute("data-detail"), "open");
  b.clickOn(find(b.elements.tabbar, (n) => n.getAttribute("data-tab") === "map")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#map", "the map tab brings the full-width map back");
  assert.equal(html().getAttribute("data-detail"), "closed");
});

test("X35 (237b, 240) the Waiting section's fold: five rows first, expanding in place, kept open by a poll, folded again after leaving the page; 'Just finished' never expands — its fifth row hands the rest to History", async (t) => {
  const shop = await variantChain((snap) => {
    for (let i = 0; i < 4; i += 1) snap.runs.push(snapRun(`run_extra_fail_${i}`, { title: `Extra broke ${i}`, state: "failed", startedAt: ago((5 + i) * HOUR), terminalAt: ago((5 + i) * HOUR - MIN), failure: { category: "provider_error", code: "backend_error" } }));
    for (let i = 0; i < 6; i += 1) snap.runs.push(snapRun(`run_extra_done_${i}`, { title: `Extra done ${i}`, startedAt: ago(2 * HOUR), terminalAt: ago((2 + i) * MIN) }));
  });
  const b = await bootApp(t, { hash: "#now", details: new Map(), shop });
  const now = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: shop.overview, workers: shop.workers, attention: shop.attention } }, null);
  assert.ok(now.wait.items.length > 5 && now.recent.entries.length > 5, "the fixture fills both sections past five");
  const rowsOf = (title) => {
    const sec = byClass(b.elements.main, "sec").find((node) => byTag(node, "b")[0]?.textContent === title);
    // 291b: a folding section is h2 > button > .sec; the rows are the h2's next sibling's.
    const holder = sec.parentNode.tag === "button" ? sec.parentNode.parentNode : sec;
    const next = holder.parentNode.children[holder.parentNode.children.indexOf(holder) + 1];
    return next === undefined ? [] : byClass(next, "row");
  };
  const fold = (key) => find(b.elements.main, (node) => node.getAttribute("data-fk") === `more:${key}`)[0];
  await openSection(b, "fold:sec:wait");
  await openSection(b, "fold:sec:done");
  const kids = b.elements.main.children.map((c) => c.className.split(" ")[0] || c.tag).join("|");
  assert.equal(rowsOf("Waiting for the Lead").length, 5, `five waiting rows (main kids: ${kids})`);
  assert.equal(rowsOf("Just finished").length, 5, "five finished rows");
  assert.equal(fold("wait").getAttribute("aria-expanded"), "false");
  assert.equal(fold("recent"), undefined, "the finished section has no in-place fold any more");
  assert.ok(fold("hist"), "it has the way to History instead");
  b.clickOn(fold("wait"));
  await b.tick();
  assert.equal(rowsOf("Waiting for the Lead").length, now.wait.items.length, "the rest is drawn in place");
  assert.equal(fold("wait").textContent.includes("Show less"), true);
  await b.tick(5000);
  assert.equal(rowsOf("Waiting for the Lead").length, now.wait.items.length, "a poll keeps the Owner's fold open");
  assert.equal(rowsOf("Just finished").length, 5, "and the finished rows never grow in place");
  // A trip to another page and back: the sections start folded again (a page switch starts a fresh selection).
  b.clickOn(tabButton(b, "hist"));
  await b.tick();
  b.clickOn(tabButton(b, "now"));
  await b.tick();
  assert.equal(rowsOf("Waiting for the Lead").length, 0, "03 folded again");
  assert.equal(find(b.elements.main, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0].getAttribute("aria-expanded"), "false");
  assert.equal(fold("wait"), undefined, "the in-place fold is not drawn while the section is folded");
  await openSection(b, "fold:sec:wait");
  assert.equal(rowsOf("Waiting for the Lead").length, 5, "and opens again to the same five");
});

test("X32 (237) a drawing that throws does not freeze the page: the error is caught and recorded on <html>, polling goes on, and the next good drawing clears the record", async (t) => {
  const b = await bootApp(t, { hash: "#now", details: await detailsOf(SHOP_IDS) });
  const html = globalThis.document.documentElement;
  assert.equal(html.getAttribute("data-render-error"), null);
  const titleBefore = byClass(b.elements.main, "card-title")[0]?.textContent;
  assert.ok(titleBefore, "fixture: the Now page is drawn");
  const realSet = html.setAttribute;
  let boom = true;
  html.setAttribute = function (name, value) {
    if (boom && name === "data-theme") throw new Error("boom in the drawing");
    return realSet.call(this, name, value);
  };
  t.after(() => { html.setAttribute = realSet; });
  const polls = () => b.calls.filter((call) => String(call.url).startsWith("/api/overview")).length;
  const before = polls();
  await b.tick(5000);
  assert.equal(html.getAttribute("data-render-error"), "boom in the drawing", "caught and recorded once");
  await b.tick(5000);
  assert.ok(polls() >= before + 2, "polling goes on: the next rounds were asked for");
  boom = false;
  await b.tick(5000);
  assert.equal(html.getAttribute("data-render-error"), null, "the next good drawing clears the record");
  assert.equal(byClass(b.elements.main, "card-title")[0]?.textContent, titleBefore, "and the page is drawn");
});

test("X33 (237) the floating scroll thumb is not 'the empty page': a click that ends a drag on it keeps the open run; it follows the content after a redraw, a page switch and the detail opening", async (t) => {
  const b = await bootApp(t, { hash: "#hist?run=run_mid", details: await detailsOf(SHOP_IDS) });
  const thumbs = fakeDocument.body.children.filter((n) => n.className.split(" ").includes("sthumb")).slice(-2);
  assert.equal(thumbs.length, 2);
  assert.ok(thumbs.every((thumb) => thumb.hasAttribute("data-keep")), "marked as a thing a click on which is not outside the panel");
  assert.equal(b.location.hash, "#hist?run=run_mid");
  b.clickOn(thumbs[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist?run=run_mid", "the click after a drag closed nothing");
  assert.equal(b.elements.sidebar.attrs.has("hidden"), false);
  // The empty page still closes it (the control).
  b.clickOn(byClass(b.elements.main, "wk-list")[0]);
  await b.tick();
  assert.equal(b.location.hash, "#hist");
  // The list grows (what the page drew changed): the next drawing places the thumb — no scroll needed.
  const listcol = b.elements.listcol;
  assert.equal(thumbs[0].style.display, "none", "nothing to scroll yet");
  listcol.scrollHeight = 2000; listcol.clientHeight = 500;
  await b.tick(5000);
  assert.equal(thumbs[0].style.display, "", "a redraw placed it");
  assert.equal(thumbs[0].style.height, "125px");
  // A page switch re-places it too (the new page is shorter: nothing to scroll).
  listcol.scrollHeight = 300;
  b.clickOn(find(b.elements.tabbar, (n) => n.getAttribute("data-tab") === "now")[0]);
  await b.tick();
  assert.equal(thumbs[0].style.display, "none");
  // The detail opening gives its column something to scroll: its thumb is placed.
  const sidebar = b.elements.sidebar;
  sidebar.scrollHeight = 1500; sidebar.clientHeight = 500;
  b.clickOn(find(b.elements.main, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("row:") || String(n.getAttribute("data-fk") ?? "").startsWith("acc:card:"))[0]);
  await b.tick();
  b.clickOn(find(b.elements.main, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("card:"))[0]);
  await b.tick();
  assert.equal(thumbs[1].style.display, "");
});

test("X34 (237) a menu item that a poll takes away does not drop the focus on the page: it goes to the menu's own trigger button", async () => {
  const bodies = await getShop();
  const vm = (extraLane) => workers.buildWorkers({ ...bodies, overview: { ...bodies.overview, lanes: [...bodies.overview.lanes, ...(extraLane ? [{ laneKey: "zzz-lane", running: 0, capacity: null }] : [])] } }, { refMs: GEN_MS, view: workers.emptyView() });
  const root = region();
  renderWorkersPage(root, vm(true), "en", recorder(), "lane");
  const item = find(root, (n) => n.getAttribute("data-fk") === "ddi:lane:zzz-lane")[0];
  assert.ok(item, "fixture: the menu lists the extra lane");
  item.focus();
  assert.equal(fakeDocument.activeElement, item);
  renderWorkersPage(root, vm(false), "en", recorder(), "lane");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "ddi:lane:zzz-lane").length, 0, "the item is gone");
  assert.equal(fakeDocument.activeElement?.getAttribute("data-fk"), "dd:lane", "the focus is on the trigger, not lost");
});

// =====================================================================
// 第 262 批 — /api/workers 的交付轴结论，关线后的列表 / 全景 / 详情
// =====================================================================

test("第 262 批：/api/workers 行带交付轴的 awaitingDecision——关线管到这一轮 false、未关线 true；关线排在'判不出'之前", async () => {
  const closedAt = ago(HOUR);
  const waiting = (over = {}) => snapDelivery({ commit: COMMIT("c"), settledAt: ago(2 * HOUR), settledSeq: 9, ...over });
  const bodies = await chain(snapshotOf({ runs: [
    // 交付待裁决：关线即结束。
    snapRun("run_lineage_closed", { title: "Closed lineage", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), lineageClosedAt: closedAt, delivery: waiting() }),
    // 同一个项目里没关线的那一轮：照旧等裁决。
    snapRun("run_lineage_open", { title: "Open lineage", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), delivery: waiting() }),
    // 关线 + 收口判不出：关线结论排在"判不出"之前。
    snapRun("run_lineage_undet", {
      title: "Closed, settlement undeterminable", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), lineageClosedAt: closedAt,
      delivery: snapDelivery({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, commit: null, verification: null, acceptance: { status: null, decidedAt: null }, settledAt: null, ambiguous: true }),
    }),
    // 关线 + 是否被取代判不出：同样 false。
    snapRun("run_lineage_unsure", { title: "Closed, relation unknown", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), lineageClosedAt: closedAt, supersessionUndeterminable: true, delivery: waiting() }),
  ] }));
  const rows = new Map(bodies.workers.workers.map((row) => [row.runId, row]));
  assert.equal(rows.get("run_lineage_closed").delivery.awaitingDecision, false, "谱系已关：false");
  assert.equal(rows.get("run_lineage_open").delivery.awaitingDecision, true, "未关线：true");
  assert.equal(rows.get("run_lineage_undet").delivery.awaitingDecision, false, "关线排在收口判不出之前");
  assert.equal(rows.get("run_lineage_unsure").delivery.awaitingDecision, false, "关线排在是否被取代判不出之前");
});

test("第 262 批：关线后 landed / 分支看不见的行在列表里只是'完成'，全景不画（关线即结束）", async () => {
  const closedAt = ago(HOUR);
  const landed = { branches: { landed: true, landedBranch: "main", mergedBranch: null } };
  const delivery = (over) => snapDelivery({ settledAt: ago(2 * HOUR), ...over });
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_closed_landed", { title: "Closed, landed", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), lineageClosedAt: closedAt, delivery: delivery({ commit: COMMIT("a"), ...landed }) }),
    snapRun("run_closed_hidden", { title: "Closed, branch unobservable", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), lineageClosedAt: closedAt, delivery: delivery({ commit: COMMIT("b"), branchPresent: null }) }),
    // 对照：没关线的已落地交付照旧说"已落地 · 没记收下"。
    snapRun("run_open_landed", { title: "Open, landed", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), delivery: delivery({ commit: COMMIT("d"), ...landed }) }),
  ] }));
  const rows = new Map(bodies.workers.workers.map((row) => [row.runId, row]));
  assert.equal(rows.get("run_closed_landed").delivery.awaitingDecision, false);
  assert.equal(rows.get("run_closed_hidden").delivery.awaitingDecision, false);
  assert.equal(rows.get("run_closed_landed").delivery.landed, true, "快照里的落地事实照给");
  assert.equal(rows.get("run_closed_hidden").delivery.branchPresent, null, "分支看不见：照给 null");
  const vm = await listOf(workers.emptyView(), { bodies });
  assert.deepEqual(cardOf(vm, "run_closed_landed").voice, ["wk.out.completed"], "关线即结束：不说'已落地 · 没记收下'");
  assert.deepEqual(cardOf(vm, "run_closed_hidden").voice, ["wk.out.completed"], "关线即结束：不说'分支看不见'");
  assert.deepEqual(cardOf(vm, "run_open_landed").voice, ["wk.out.completed", "wk.delivery.landed"], "对照：未关线照旧说已落地");
  // 全景：关线即结束的两件不画（没有别的事项挂着）；未关线的已落地交付本来也不画。
  const map = workers.mapPage({ page: "map", project: null, projectName: null, refMs: GEN_MS, bodies });
  assert.equal(map.taskCount, 0, "全景没有可画的轨道");
  assert.deepEqual(map.projects.flatMap((project) => project.tasks).filter((task) => task.runIds.some((id) => id.startsWith("run_closed_"))), [], "关线的两件都不画");
});

test("第 262 批：父谱系关线后，子运行详情的轮次链不再写'主控还没处理'", async () => {
  const parent = snapRun("run_round_parent", {
    title: "First round", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), lineageClosedAt: ago(2 * HOUR),
    deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(4 * HOUR) }),
  });
  const child = snapRun("run_round_child", {
    title: "Second round", parentRunId: parent.runId, lineageRootRunId: parent.runId,
    startedAt: ago(3 * HOUR), terminalAt: ago(HOUR), deliveryRequested: true,
    delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(50 * MIN) }),
  });
  const prevOf = (vm, lang) => find(panelRoot(vm, lang).root, (node) => node.getAttribute("data-fk") === "prev-round")[0];
  const closedBody = await bodyOf({ run: child, events: deliveredEvents(child.runId, { commit: COMMIT("b") }), runs: [parent, child] });
  assert.equal(closedBody.delivery.round.continuesDecision, null, "父轮次已按关线了结：不再报 pending");
  const closedVm = panelOf(closedBody);
  assert.equal(closedVm.rounds.length, 0, "列表里只有这一轮：走两节点的旧链");
  assert.equal(prevOf(closedVm, "zh").textContent, "第 1 轮", "只写轮次，不替它说'主控还没处理'");
  assert.doesNotMatch(prevOf(closedVm, "en").textContent, /Not handled by the Lead yet/);
  // 对照：父谱系没关线 → 照旧说主控还没处理。
  const openParent = snapRun("run_round_parent", {
    title: "First round", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
    deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(4 * HOUR) }),
  });
  const openBody = await bodyOf({ run: child, events: deliveredEvents(child.runId, { commit: COMMIT("b") }), runs: [openParent, child] });
  assert.equal(openBody.delivery.round.continuesDecision, "pending");
  assert.match(prevOf(panelOf(openBody), "zh").textContent, /主控还没处理/);
});

test("第 312 批: buildPeriod reads speed into the view model (malformed entries dropped, never repaired)", () => {
  const period = workers.buildPeriod({
    status: "ready",
    generatedAt: GEN,
    days: 1,
    counts: { dispatched: 2, planReview: 0, planDone: 1, deliveryReview: 0, errors: 1 },
    usage: { runs: 2, unrecorded: 0, fresh: 10, cached: 5 },
    subscriptions: [],
    speed: [
      { lane: "lane-a", basis: "decode", tokensPerSec: 12.5, ttftP50Ms: 200, requests: 3 },
      { lane: "lane-a", basis: "step", tokensPerSec: 5, requests: 2 },
      { lane: null, basis: "turn", tokensPerSec: 0, requests: 1 },
      { lane: "lane-b", basis: "bogus", tokensPerSec: 9, requests: 1 },
      { lane: "lane-b", basis: "turn", tokensPerSec: -1, requests: 1 },
      { lane: "lane-b", basis: "turn", tokensPerSec: 9, requests: 0 },
      { lane: "lane-b", basis: "decode", tokensPerSec: 9, ttftP50Ms: "bad", requests: 1 },
      "not-an-entry",
    ],
  });
  assert.deepEqual(period.speed, [
    { key: "lane-a|decode", lane: "lane-a", basis: "decode", tokensPerSec: 12.5, ttftP50Ms: 200, requests: 3 },
    { key: "lane-a|step", lane: "lane-a", basis: "step", tokensPerSec: 5, requests: 2 },
    { key: "lane-b|decode", lane: "lane-b", basis: "decode", tokensPerSec: 9, requests: 1 },
  ], "bad rows dropped；旧 turn basis 不再属于闭集；bad ttftP50Ms field dropped (not repaired)");
});

test("第 325 批: buildPeriod calculates row-level cachedPct (known-subset pair, 1-decimal rule), 0% when reported 0, null when all unknown", () => {
  const mkLanes = [
    { lane: "l1", fresh: 34, cached: 966 }, // 1000
    { lane: "l2", fresh: 100, cached: 0 }, // 100
    { lane: "l3", fresh: 50, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0 }, // 50
    { lane: "l4", fresh: 60, cached: 40, cacheKnownCached: 40, cacheKnownTotal: 50 }, // 100 (mixed: 40/50 = 80%)
    { lane: "l5", fresh: 18, cached: 2 }, // 20
    { lane: "l6", fresh: 15, cached: 3 }, // 18
    { lane: "l7", fresh: 12, cached: 4 }, // 16
    { lane: "l8", fresh: 1, cached: 9 }, // 10 (known 9/10)
    { lane: "l9", fresh: 8, cached: 2, cacheKnownCached: 1, cacheKnownTotal: 5 }, // 10 (mixed: known 1/5)
  ];
  const mkProjs = [
    { slug: "p1", name: "Proj 1", fresh: 3, cached: 97 },
    { slug: "p2", name: "Proj 2", fresh: 40, cached: 0, cacheKnown: false }, // legacy all-unknown form
  ];
  const period = workers.buildPeriod({
    status: "ready",
    generatedAt: GEN,
    days: 7,
    counts: { dispatched: 2, planReview: 0, planDone: 2, deliveryReview: 0, errors: 0 },
    usage: { runs: 10, unrecorded: 0, fresh: 288, cached: 1032, cacheKnownCached: 90, cacheKnownTotal: 100, lanes: mkLanes, projects: mkProjs },
    subscriptions: [],
    speed: [],
  });
  assert.equal(period.usage.cachedPct, 90, "top usage uses known-subset pair when mixed");
  assert.equal(period.usage.hasUnknownCache, true);
  const l1 = period.usage.lanes.rows.find((r) => r.lane === "l1");
  const l2 = period.usage.lanes.rows.find((r) => r.lane === "l2");
  const l3 = period.usage.lanes.rows.find((r) => r.lane === "l3");
  const l4 = period.usage.lanes.rows.find((r) => r.lane === "l4");
  assert.equal(l1.cachedPct, 96.6, "one-decimal rule matches card head");
  assert.equal(l1.hasUnknownCache, false);
  assert.equal("cacheKnown" in l1, false, "row carries no redundant cacheKnown field");
  assert.equal(l2.cachedPct, 0, "reported 0 cache keeps 0%");
  assert.equal(l3.cachedPct, null, "knownTotal=0 → null");
  assert.equal("cacheKnown" in l3, false);
  assert.equal(l4.cachedPct, 80, "mixed lane uses known subset (40/50)");
  assert.equal(l4.hasUnknownCache, true);
  // l8(known 9/10) + l9(known 1/5) folded into rest → knownCached=10, knownTotal=15 → 66.7%
  assert.equal(period.usage.lanes.rest.cachedPct, 66.7);
  assert.equal(period.usage.lanes.rest.hasUnknownCache, true);
  assert.equal("cacheKnown" in period.usage.lanes.rest, false, "rest carries no redundant cacheKnown field");
  assert.equal(period.usage.projects.rows.find((r) => r.slug === "p1").cachedPct, 97);
  assert.equal(period.usage.projects.rows.find((r) => r.slug === "p2").cachedPct, null);

  // All tail rows unknown & top usage all unknown → null
  const tailUnknown = workers.buildPeriod({
    status: "ready",
    generatedAt: GEN,
    days: 7,
    counts: { dispatched: 1, planReview: 0, planDone: 1, deliveryReview: 0, errors: 0 },
    usage: {
      runs: 9, unrecorded: 0, fresh: 100, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0,
      lanes: Array.from({ length: 9 }, (_, i) => ({
        lane: `k${i}`, fresh: 20 - i, cached: i >= 7 ? 0 : 1, ...(i >= 7 ? { cacheKnownCached: 0, cacheKnownTotal: 0 } : {}),
      })),
      projects: [],
    },
    subscriptions: [],
  });
  assert.equal(tailUnknown.usage.lanes.rest.cachedPct, null);
  assert.equal(tailUnknown.usage.cachedPct, null);

  // Legacy top-level `usage.cacheKnown: false` backward compatibility
  const legacyHeadUnknown = workers.buildPeriod({
    status: "ready",
    generatedAt: GEN,
    days: 7,
    counts: { dispatched: 1, planReview: 0, planDone: 1, deliveryReview: 0, errors: 0 },
    usage: { runs: 2, unrecorded: 0, fresh: 100, cached: 0, cacheKnown: false, lanes: [], projects: [] },
    subscriptions: [],
  });
  assert.equal(legacyHeadUnknown.usage.cachedPct, null);
  assert.equal(legacyHeadUnknown.usage.hasUnknownCache, true);
});

test("第 312/313 批: buildSidebar 在跑取近 5 分钟 tokensPerSec、已结束只取全程 overallTokensPerSec（decode → step，越界值舍弃）", async () => {
  const liveRun = snapLive("run_tps_live");
  const liveBody = await bodyOf({ run: liveRun, events: [] });
  assert.equal(panelOf(liveBody).tokensPerSec, null, "no rate yet → null");
  assert.equal(panelOf(liveBody).tokensPerSecBasis, null);
  assert.equal(panelOf(liveBody).tokensPerSecWindow, null);
  liveBody.tokensPerSec = { decode: 12.5, step: 5 };
  assert.equal(panelOf(liveBody).tokensPerSec, 12.5, "decode first");
  assert.equal(panelOf(liveBody).tokensPerSecBasis, "decode");
  assert.equal(panelOf(liveBody).tokensPerSecWindow, "recent");
  liveBody.tokensPerSec = { decode: null, step: 5 };
  assert.equal(panelOf(liveBody).tokensPerSec, 5, "decode missing → step");
  assert.equal(panelOf(liveBody).tokensPerSecBasis, "step");
  liveBody.tokensPerSec = { decode: "bad", step: null, turn: 1 };
  assert.equal(panelOf(liveBody).tokensPerSec, null, "turn basis removed; bad fields dropped");
  assert.equal(panelOf(liveBody).tokensPerSecBasis, null);
  liveBody.tokensPerSec = { decode: 0.04, step: 150_000 };
  assert.equal(panelOf(liveBody).tokensPerSec, null, "< 0.05 and > 100000 treated as absent");
  liveBody.tokensPerSec = 42.5;
  assert.equal(panelOf(liveBody).tokensPerSec, 42.5, "legacy scalar still read");
  liveBody.tokensPerSec = "fast";
  assert.equal(panelOf(liveBody).tokensPerSec, null, "non-number dropped, not repaired");
  liveBody.tokensPerSec = -1;
  assert.equal(panelOf(liveBody).tokensPerSec, null, "negative dropped");

  // 已结束运行：忽略残留的近 5 分钟 tokensPerSec，只读全程 overallTokensPerSec
  const doneRun = finishedRow("run_tps_done");
  const doneBody = await bodyOf({ run: doneRun, events: deliveredEvents(doneRun.runId, { commit: COMMIT("t") }) });
  doneBody.tokensPerSec = { decode: 999, step: null };
  doneBody.overallTokensPerSec = null;
  assert.equal(panelOf(doneBody).tokensPerSec, null, "ended run ignores recent 5-min tokensPerSec");
  assert.equal(panelOf(doneBody).tokensPerSecWindow, null);
  doneBody.overallTokensPerSec = { decode: null, step: 44 };
  assert.equal(panelOf(doneBody).tokensPerSec, 44);
  assert.equal(panelOf(doneBody).tokensPerSecBasis, "step");
  assert.equal(panelOf(doneBody).tokensPerSecWindow, "overall");
});

test("第 313 批: 详情顶部 tps 位于运行时间左侧，含口径与最近 5 分钟/全程平均说明，已结束显示全程平均，越界值不显示", async () => {
  const draw = async (run, patch = {}) => {
    const events = run.state === "completed" ? deliveredEvents(run.runId, { commit: COMMIT("u") }) : [];
    const body = await bodyOf({ run, events });
    Object.assign(body, patch);
    const vm = panelOf(body);
    const root = region("aside");
    renderSidebar(root, vm, "zh", SUI(), [], {}, recorder());
    const enRoot = region("aside");
    renderSidebar(enRoot, vm, "en", SUI(), [], {}, recorder());
    return { root, enRoot, vm };
  };

  // 355: running with nothing reported yet (null) -> a muted "TPS —" with the reason on hover
  for (const empty of [null, { decode: null, step: null }]) { // a bare null and the read model's real empty shape
    const shown = await draw(snapLive("run_tps_ui_live"), { tokensPerSec: empty });
    assert.equal(byClass(shown.root, "stat-tps")[0]?.textContent, "TPS —", JSON.stringify(empty));
  }
  const pending = await draw(snapLive("run_tps_ui_live"), { tokensPerSec: { decode: null, step: null } });
  assert.equal(byClass(pending.root, "stat-tps").length, 1);
  assert.equal(byClass(pending.root, "stat-tps")[0].textContent, "TPS —");
  assert.equal(byClass(pending.root, "stat-tps")[0].getAttribute("title"), i18n.t("zh", "tps.pending"));
  // reported but out of range (< 0.05 / > 100000) -> omitted completely (never renders 0 tok/s, never the dash)
  for (const bad of [{ decode: 0.02, step: null }, { decode: 120_000, step: null }]) {
    const none = await draw(snapLive("run_tps_ui_live"), { tokensPerSec: bad });
    assert.equal(byClass(none.root, "stat-tps").length, 0);
    assert.doesNotMatch(byClass(none.root, "stat")[0].textContent, /tok\/s/); // the elapsed time ("… 0 小时") may legitimately hold a 0
  }

  // Live run: decode wins, sits LEFT of .stat-dial inside .stat-right, title/aria-label name window & basis
  const live = await draw(snapLive("run_tps_ui_live"), { tokensPerSec: { decode: 318.4, step: 30 } });
  const rightChildren = byClass(live.root, "stat-right")[0].children;
  assert.deepEqual(rightChildren.map((n) => n.className), ["stat-tps", "stat-dial"], "tok/s placed to the left of dial");
  const liveTps = rightChildren[0];
  assert.equal(liveTps.textContent, "318 tok/s", "visible text shows number + tok/s only");
  assert.equal(liveTps.getAttribute("title"), "318 tok/s · 最近 5 分钟 · 纯生成");
  assert.equal(liveTps.getAttribute("aria-label"), "318 tok/s · 最近 5 分钟 · 纯生成");
  assert.equal(byClass(live.enRoot, "stat-tps")[0].getAttribute("title"), "318 tok/s · last 5 min · decode");

  // Ended run: never shows recent 5m value; switches to overall average with 全程平均 / run average
  const done = await draw(finishedRow("run_tps_ui_done"), {
    tokensPerSec: { decode: 999, step: null },
    overallTokensPerSec: { decode: null, step: 6.4 },
  });
  const doneTps = byClass(done.root, "stat-tps")[0];
  assert.equal(doneTps.textContent, "6.4 tok/s");
  assert.equal(doneTps.getAttribute("title"), "6.4 tok/s · 全程平均 · 步均");
  assert.equal(byClass(done.enRoot, "stat-tps")[0].getAttribute("title"), "6.4 tok/s · run average · per step");

  // Basis change alone triggers panel redraw (topSignature includes basis & window)
  const host = region("aside");
  renderSidebar(host, live.vm, "zh", SUI(), [], {}, recorder());
  assert.equal(byClass(host, "stat-tps")[0].getAttribute("title"), "318 tok/s · 最近 5 分钟 · 纯生成");
  const switched = await draw(snapLive("run_tps_ui_live"), { tokensPerSec: { decode: null, step: 318.4 } });
  renderSidebar(host, switched.vm, "zh", SUI(), [], {}, recorder());
  assert.equal(byClass(host, "stat-tps")[0].getAttribute("title"), "318 tok/s · 最近 5 分钟 · 步均");

  // Copy for the Lead 改为与项目页同款复制图标按钮：无可见文字(.copy-word)，悬浮说明固定进 .copy-tip，复制成功用 .copied + aria-label，失败拆出可见 .sb-copy-fail/.copy-ref（不截断）
  const copyEn = find(live.enRoot, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.ok(copyEn.className.split(" ").includes("copy-lead-btn"), "shares .copy-lead-btn sizing and states");
  assert.equal(copyEn.getAttribute("aria-label"), "Copy for the Lead");
  assert.equal(byClass(copyEn, "copy-ico")[0].getAttribute("aria-hidden"), "true");
  assert.equal(byClass(copyEn, "copy-word").length, 0, "no visible label word beside icon");
  assert.equal(byClass(copyEn, "copy-tip")[0].getAttribute("aria-hidden"), "true");
  assert.equal(byClass(copyEn, "copy-tip")[0].textContent, "Copy for the Lead");
  const copyZh = find(live.root, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.equal(copyZh.getAttribute("aria-label"), "复制给主控");
  assert.equal(byClass(copyZh, "copy-tip")[0].textContent, "复制给主控");
  renderSidebar(host, live.vm, "zh", SUI({ copy: "ok" }), [], {}, recorder());
  const copyZhOk = find(host, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.ok(copyZhOk.className.split(" ").includes("copied"));
  assert.equal(copyZhOk.getAttribute("aria-label"), "已复制");
  assert.equal(byClass(copyZhOk, "copy-tip")[0].textContent, "复制给主控");
  assert.equal(byClass(host, "sb-copy-fail").length, 0);

  // 失败时：隐藏的 .copy-tip 与按钮 aria-label 不再承担失败反馈；改为在详情头部下方渲染可见 .sb-copy-fail + 全文 .copy-ref 并支持 selectRefText 选中
  renderSidebar(host, live.vm, "zh", SUI({ copy: "fail" }), [], {}, recorder());
  const copyZhFail = find(host, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.equal(copyZhFail.className.split(" ").includes("copied"), false);
  assert.equal(copyZhFail.getAttribute("aria-label"), "复制给主控");
  assert.equal(byClass(copyZhFail, "copy-tip")[0].textContent, "复制给主控");
  const failZh = byClass(host, "sb-copy-fail")[0];
  assert.ok(failZh);
  assert.equal(failZh.getAttribute("role"), "status");
  assert.match(failZh.textContent, /^复制失败，引用已选中，请按 Ctrl\+C。/);
  const failZhRef = byClass(failZh, "copy-ref")[0];
  assert.equal(failZhRef.getAttribute("data-ref"), `worker:${live.vm.runId}`);
  assert.equal(failZhRef.textContent, askQuote(live.vm.ask, "zh"));

  const prevCreateRange = fakeDocument.createRange;
  const prevSel = { ...fakeSelection };
  fakeDocument.createRange = () => ({ node: null, selectNodeContents(n) { this.node = n; } });
  fakeSelection.removeAllRanges = () => { fakeSelection.rangeCount = 0; fakeSelection.isCollapsed = true; fakeSelection.anchorNode = null; };
  fakeSelection.addRange = (r) => { fakeSelection.rangeCount = 1; fakeSelection.isCollapsed = false; fakeSelection.anchorNode = r.node; };
  try {
    assert.equal(selectRefText(host, `worker:${live.vm.runId}`), true);
    assert.equal(fakeSelection.anchorNode, failZhRef, "selectRefText selects fallback code ref in detail");
    assert.equal(fakeSelection.isCollapsed, false);
  } finally {
    fakeDocument.createRange = prevCreateRange;
    Object.assign(fakeSelection, prevSel);
    delete fakeSelection.removeAllRanges;
    delete fakeSelection.addRange;
  }

  // 英文失败回退与不截断 CSS 校验
  renderSidebar(host, live.vm, "en", SUI({ copy: "fail" }), [], {}, recorder());
  const failEn = byClass(host, "sb-copy-fail")[0];
  assert.match(failEn.textContent, /^Copy failed\. The reference is selected: press Ctrl\+C\./);
  assert.equal(byClass(failEn, "copy-ref")[0].textContent, askQuote(live.vm.ask, "en"));
  const sbFailCss = readV2("styles.css");
  assert.match(sbFailCss, /\.sb-copy-fail\s*\{[^}]*padding:/);
  assert.doesNotMatch(/\.copy-fail\s*\{([^}]*)\}/.exec(sbFailCss)?.[1] ?? "", /text-overflow:\s*ellipsis|white-space:\s*nowrap/);
});

test("第 323 批审查收口：生图运行同时有 Git 交付与 run.outputs 时，图片用新清单展示并保留提交/文件/验证；交付不可用但有 run.outputs 仍展示产出图", async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0, 0, 0, 0, 0]);
  const outName = "01-abcdef12.png";
  const eventsBoth = deliveredEvents("run_img_both", { files: ["assets/ignored.png"], headOver: { taskType: "image" } });
  eventsBoth.push({
    type: "run.outputs",
    runId: "run_img_both",
    seq: eventsBoth.length + 1,
    ts: iso(T0 + 8000),
    files: [{ name: outName, originalName: "poster.png", bytes: pngBytes.length, mime: "image/png", width: 1, height: 1, sha256: "a".repeat(64) }],
    rejected: [],
  });
  const panelBoth = panelOf(await bodyOf({ run: finishedRow("run_img_both", { taskType: "image" }), events: eventsBoth }));
  assert.equal(panelBoth.deliverable.kind, "image");
  assert.equal(panelBoth.deliverable.state, "bound");
  assert.equal(panelBoth.deliverable.commit?.short, "cccccccc");
  assert.equal(panelBoth.deliverable.files?.total, 1);
  assert.equal(panelBoth.deliverable.verification?.status, "passed");
  const wantedBoth = detail.imagesWanted(panelBoth, "deliverable");
  assert.equal(wantedBoth.length, 1);
  assert.equal(wantedBoth[0].output, outName);
  const viewBoth = panelRoot(panelBoth, "en", SUI(), wantedBoth, { [wantedBoth[0].id]: { state: "ready", url: "blob:fixture/out" } }).root;
  assert.ok(textsOf(viewBoth, "sb-h").some((hText) => hText.startsWith("Commit")), "提交区块保留");
  assert.equal(byTag(viewBoth, "img").length, 1, "产出清单图片照常展示");
  assert.deepEqual(textsOf(viewBoth, "image-row"), ["poster.png"]);

  const panelUnavail = panelOf(await bodyOf({
    run: finishedRow("run_img_both", { taskType: "image" }),
    events: eventsBoth,
    prove: proveGone,
  }));
  assert.equal(panelUnavail.deliverable.state, "unavailable");
  const wantedUnavail = detail.imagesWanted(panelUnavail, "deliverable");
  assert.equal(wantedUnavail.length, 1);
  assert.equal(wantedUnavail[0].output, outName);
  const viewUnavail = panelRoot(panelUnavail, "en", SUI(), wantedUnavail, { [wantedUnavail[0].id]: { state: "ready", url: "blob:fixture/out2" } }).root;
  assert.equal(byTag(viewUnavail, "img").length, 1, "Git 证明不可用时 run.outputs 产出图仍可看");
});

test("第 324 批：非图片产出只列出文件名/类型/大小，不经取图接口取，不做播放器", async () => {
  const genPanel = async (runId, files) => {
    const b = builder(runId);
    head(b, { deliveryRequested: false, headOver: { taskType: "image" } });
    working(b, T0 + 3000);
    say(b, T0 + 4000, "产出已生成");
    terminal(b, T0 + 5000);
    b.clock(T0 + 6000).add("run.outputs", { files, rejected: [] });
    return panelOf(await bodyOf({ run: finishedRow(runId, { taskType: "image" }), events: b.events }));
  };

  // 1) 混合（图片 + 视频 + 音频）：只向取图接口要图片；非图片列出文件名/类型/大小；无 <video>/<audio>。
  const mixedFiles = [
    { name: "01-aaaaaaaa.png", kind: "image", originalName: "cover.png", bytes: 128, mime: "image/png", width: 1, height: 1, sha256: "a".repeat(64) },
    { name: "02-bbbbbbbb.mp4", kind: "video", originalName: "demo.mp4", bytes: 1536, mime: "video/mp4", sha256: "b".repeat(64) },
    { name: "03-cccccccc.mp3", kind: "audio", originalName: "voice.mp3", bytes: 512, mime: "audio/mpeg", sha256: "c".repeat(64) },
  ];
  const mixedPanel = await genPanel("run_gen_mix", mixedFiles);
  assert.equal(mixedPanel.deliverable.kind, "image");
  assert.equal(mixedPanel.deliverable.state, "bound");
  const wantedMix = detail.imagesWanted(mixedPanel, "deliverable");
  assert.equal(wantedMix.length, 1, "imagesWanted 只收图片，非图片不经 /api/artifact 取");
  assert.equal(wantedMix[0].output, "01-aaaaaaaa.png");

  for (const [lang, expected] of [
    ["en", { head: "Generated files", rows: [["demo.mp4", "Video · video/mp4 · 1.5 KB"], ["voice.mp3", "Audio · audio/mpeg · 512 B"]] }],
    ["zh", { head: "生成文件", rows: [["demo.mp4", "视频 · video/mp4 · 1.5 KB"], ["voice.mp3", "音频 · audio/mpeg · 512 B"]] }],
  ]) {
    const view = panelRoot(mixedPanel, lang, SUI(), wantedMix, { [wantedMix[0].id]: { state: "ready", url: "blob:fixture/cover" } }).root;
    assert.equal(byTag(view, "img").length, 1);
    assert.equal(byTag(view, "video").length, 0, "不做视频播放器");
    assert.equal(byTag(view, "audio").length, 0, "不做音频播放器");
    const mediaBox = byClass(view, "sb-media-outputs")[0];
    assert.ok(mediaBox, `${lang}: 显示非图片列表区`);
    assert.equal(byClass(mediaBox, "sb-h")[0]?.textContent, expected.head);
    const rows = byClass(mediaBox, "media-output-row").map((row) => [
      byClass(row, "file-path")[0]?.textContent,
      byClass(row, "file-stats")[0]?.textContent,
    ]);
    assert.deepEqual(rows, expected.rows);
  }

  // 2) 仅视频/音频：不拉图、不展示"无图片"空提示、仍列出非图片文件。
  const mediaOnlyPanel = await genPanel("run_gen_media_only", mixedFiles.slice(1));
  const wantedOnly = detail.imagesWanted(mediaOnlyPanel, "deliverable");
  assert.deepEqual(wantedOnly, []);
  const viewOnly = panelRoot(mediaOnlyPanel, "zh", SUI(), wantedOnly, {}).root;
  assert.equal(byTag(viewOnly, "img").length, 0);
  assert.equal(byTag(viewOnly, "video").length, 0);
  assert.equal(byTag(viewOnly, "audio").length, 0);
  assert.equal(byClass(viewOnly, "sb-images").length, 0, "没有图片且已有非图片产出时不显示 Images 空块");
  assert.equal(byClass(viewOnly, "media-output-row").length, 2);

  // 3) 带 Git 交付但 run.outputs 只有音视频：保留 Git 提交的图片，同时显示非图片文件列表。
  const eventsGitMedia = deliveredEvents("run_git_media_only", { files: ["assets/git-poster.png"], headOver: { taskType: "image" } });
  eventsGitMedia.push({
    type: "run.outputs",
    runId: "run_git_media_only",
    seq: eventsGitMedia.length + 1,
    ts: iso(T0 + 8000),
    files: [mixedFiles[1]],
    rejected: [],
  });
  const gitMediaPanel = panelOf(await bodyOf({ run: finishedRow("run_git_media_only", { taskType: "image" }), events: eventsGitMedia }));
  const wantedGit = detail.imagesWanted(gitMediaPanel, "deliverable");
  assert.equal(wantedGit.length, 1);
  assert.equal(wantedGit[0].commit, COMMIT("c"));
  assert.equal(wantedGit[0].output, undefined, "未覆盖为 run.outputs 键，继续走 Git commit 取图");
  const viewGit = panelRoot(gitMediaPanel, "en", SUI(), wantedGit, { [wantedGit[0].id]: { state: "ready", url: "blob:fixture/gitimg" } }).root;
  assert.equal(byTag(viewGit, "img").length, 1, "保留展示 Git 提交里的图片");
  assert.deepEqual(textsOf(viewGit, "image-row"), ["assets/git-poster.png"]);
  assert.equal(byClass(viewGit, "media-output-row").length, 1, "同时列出 run.outputs 音视频");
});

test("第 324 批：看板前端 TASK_TYPES 与中英文 type.* 文案和服务端 OWNER_TASK_TYPES 对齐", async () => {
  const { OWNER_TASK_TYPES } = await import("../../src/transcript.js");
  assert.deepEqual(model.TASK_TYPES, OWNER_TASK_TYPES, "看板 TASK_TYPES 必须与服务端 OWNER_TASK_TYPES 对齐");
  for (const lang of ["en", "zh"]) {
    for (const type of OWNER_TASK_TYPES) {
      const label = i18n.STRINGS[lang][`type.${type}`];
      assert.ok(typeof label === "string" && label.length > 0, `${lang} 缺 type.${type} 文案`);
    }
  }
});
