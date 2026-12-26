// test/isolation-infra/ownerDashboardV2Now.test.js
//
// 第 235a 批：/v2 照原型重搭外壳与"现在"页。
//
//   R  routes    #now / #map / #hist 片段语法，旧链接落地（#overview → #map、
//                #workers… → #hist（筛选保留）、#attention… → #now 并落"需要你"），
//                run= 三个页都能带；每页各读哪三个接口。
//   T  track     阶段轨五格的推法（派活/干活/交付/验证/拍板；失败停在哪一格、
//                推不出来画"未观测"），行 DTO 与 /api/worker 两个入口。
//   D  dial      表盘时长：mm:ss，超过 1 小时 h:mm:ss；读不出是空。
//   N  now       "现在"页视图模型：需要你（decide 卡 + anomalies 紧凑行 + 7 天折叠）、
//                工作中（会审并成一张卡）、刚结束（没了结的在前）、车道格子。
//   V  views     画出来的节点：节标题编号、卡三行、"需要你"条、底栏/竖条/分段控件的
//                选中块只用 CSS 定位（html[data-page] / data-tab 属性）、菜单里的
//                语言与主题切换。
//
// 夹具纪律同其余看板测试：接口形状的值一律走真实服务端链。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import * as model from "../../src/owner-dashboard/v2/model.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";
import * as views236 from "../../src/owner-dashboard/v2/views.js";
import { renderSidebar } from "../../src/owner-dashboard/v2/sidebarview.js";
// 第 244 批：关线之后的现场快照（全景测试共用同一份夹具）。
import { cardsOpen, closedLineageSnapshot } from "./ownerDashboardV2PanoWorld.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, "..", "..", "src", "owner-dashboard", "v2");
const readV2 = (name) => readFileSync(join(V2, name), "utf8");

// ===== the real server chain =====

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

const GEN = "2026-11-26T10:42:18.000Z";
const GEN_MS = Date.parse(GEN);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(GEN_MS - ms).toISOString();
const COMMIT = (ch) => ch.repeat(40);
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
    workerQuestion: null,
    capacity: null,
    lineageRootRunId: runId,
    lineageRootConflict: false,
    supersessionUndeterminable: false,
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
  changedCount: 3,
  verification: { status: "passed", reverify: NONE },
  acceptance: { status: "pending", decidedAt: null, decidedSeq: null },
  settledAt: ago(HOUR),
  settledSeq: null,
  ambiguous: false,
  packagingFailure: null,
  isolationFailure: null,
  branchPresent: true,
  ...over,
});
const snapSeat = (runId, q1, over = {}) => ({ agentId: `seat_${runId}`, runId, runState: q1 === null ? "running" : "completed", q1, replied: q1 !== null, ...over });
const snapConsult = (over = {}) => ({
  consultId: "consult_order", projectSlug: "shop-api", createdAt: ago(25 * MIN), reviewedRunId: "run_rev", q1Declared: true, declaredFields: null, seats: [], ...over,
});
const snapshotOf = ({ runs = [], consults = [], projects = [snapProject("shop-api")] } = {}) => ({ generatedAt: GEN, projects, runs, consults });

async function chain(snapshot, now = GEN_MS) {
  const readModel = { async refresh() {}, snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }) };
  const s = makeServer({ createReadModelFn: () => readModel, nowFn: () => now });
  assert.equal(await s.refreshNow(), "ready");
  const get = async (url) => {
    const r = await drive(s.handler, { url, headers: {} });
    assert.equal(r.status, 200, url);
    return JSON.parse(r.body);
  };
  return { overview: await get("/api/overview"), workers: await get("/api/workers"), attention: await get("/api/attention"), get };
}

/**
 * The shop: a waiting delivery review with three seats (two answered), a running pair (one silent),
 * a starting run, a failed verification waiting for the Lead, a plain finished pair, and a throttled lane.
 */
function shopSnapshot() {
  const runs = [
    snapLive("run_r1", { title: "Migrate orders table", startedAt: ago(38 * MIN), liveness: "silent", quietSince: ago(40 * MIN), quietSinceSeq: 138, lastEffectAt: ago(40 * MIN) }),
    snapLive("run_r2", { laneId: "opus", agentId: "opus", title: "Refactor payment module", startedAt: ago(20 * MIN), lastEffectAt: ago(20_000) }),
    snapLive("run_st", { title: "Warm up", state: "pending", stage: "starting", startedAt: ago(20_000), lastEffectAt: null }),
    snapRun("run_rev", { title: "Order export", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(HOUR), settledSeq: 7 }) }),
    snapRun("run_s1", { title: "Seat one", laneId: "sol", agentId: "sol", taskType: "delivery_review", terminalAt: ago(40 * MIN), terminalSeq: 12 }),
    snapRun("run_s2", { title: "Seat two", laneId: "astra", agentId: "astra", taskType: "delivery_review", terminalAt: ago(30 * MIN), terminalSeq: 14 }),
    snapLive("run_k", { title: "Delivery review: order export", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(6 * MIN), lastEffectAt: ago(5 * MIN) }),
    snapRun("run_pay", { title: "Refactor payment module", deliveryRequested: true, terminalAt: ago(HOUR), delivery: snapDelivery({ commit: COMMIT("b"), verification: { status: "failed", reverify: NONE }, settledAt: ago(12 * MIN), settledSeq: 52 }) }),
    snapRun("run_done1", { title: "Done one", terminalAt: ago(HOUR) }),
    snapRun("run_fail", { title: "Broke", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
    snapRun("run_rl", { title: "Throttled", laneId: "kimi", agentId: "kimi", state: "failed", terminalAt: ago(35 * MIN), failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(35 * MIN), observedSeq: 33 } }),
  ];
  return snapshotOf({
    runs,
    consults: [snapConsult({ seats: [snapSeat("run_s1", "PASS"), snapSeat("run_s2", "FIX_FIRST"), snapSeat("run_k", null)] })],
    projects: [snapProject("shop-api")],
  });
}

const OK = (body) => ({ ok: true, body });
const OVERVIEW = "/api/overview";
const WORKERS = "/api/workers";
const ATTENTION = "/api/attention";
const PAGE_PATHS = { now: [OVERVIEW, ATTENTION, WORKERS], map: [OVERVIEW, WORKERS], hist: [OVERVIEW, WORKERS, ATTENTION] };

let shopOnce = null;
const getShop = () => (shopOnce ??= chain(shopSnapshot()));

const netOf = (bodies, page = "now", prev = model.INITIAL_NET, nowMs = GEN_MS) => {
  const byPath = { [OVERVIEW]: bodies.overview, [WORKERS]: bodies.workers, [ATTENTION]: bodies.attention };
  let net = prev;
  for (const name of ["now", "map", "hist"]) {
    const paths = model.endpointsFor(name);
    net = model.applyCycle(net, { page: name, paths, results: paths.map((path) => OK(byPath[path.split("?")[0]])) }, nowMs);
  }
  return net;
};

const nowVmOf = async (over = {}) => {
  const bodies = over.bodies ?? await getShop();
  const net = over.net ?? netOf(bodies);
  return workers.nowPage({ page: "now", project: over.project ?? null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, over.project ?? null);
};

// =====================================================================
// R) ROUTES
// =====================================================================

test("R1 the fragment grammar: #now / #map / #hist, default #now, run= on all three, project only on now/hist; section= is no state any more (236b)", () => {
  assert.deepEqual([...model.PAGES], ["now", "map", "hist"]);
  assert.equal(model.DEFAULT_PAGE, "now");
  assert.deepEqual(model.parseHash("#now"), { page: "now", project: null, run: null, lane: null, type: null, status: null, health: null, q: "", days: null });
  assert.deepEqual(model.parseHash("#map"), { page: "map", project: null, run: null, lane: null, type: null, status: null, health: null, q: "", days: null });
  assert.deepEqual(model.parseHash("#hist"), { page: "hist", project: null, run: null, lane: null, type: null, status: null, health: null, q: "", days: null });
  assert.deepEqual(model.parseHash(""), model.parseHash("#now"), "no fragment is the Now page");
  assert.deepEqual(model.parseHash("#nope"), model.parseHash("#now"));
  // run= on all three pages.
  assert.equal(model.parseHash("#now?run=run_1").run, "run_1");
  assert.equal(model.parseHash("#map?run=run_1").run, "run_1");
  assert.equal(model.parseHash("#hist?run=run_1").run, "run_1");
  assert.equal(model.parseHash("#now?run=..%2Fx").run, null, "a bad run id is no run");
  // project on now and hist; dropped on map (the old Overview carried none either).
  assert.equal(model.parseHash("#now?project=shop-api").project, "shop-api");
  assert.equal(model.parseHash("#hist?project=shop-api").project, "shop-api");
  assert.equal(model.parseHash("#map?project=shop-api").project, null);
  // The Need-you landing is gone: section= is no state on any page.
  for (const hash of ["#now?section=need", "#hist?section=need", "#now?section=nope"]) assert.deepEqual(model.parseHash(hash), model.parseHash(hash.split("?")[0]), hash);
  // hist-only filters.
  assert.equal(model.parseHash("#hist?lane=opus&type=code&status=running&health=silent&q=a3").lane, "opus");
  assert.equal(model.parseHash("#now?lane=opus").lane, null, "the filters belong to the History page alone");
});

test("R2 old links land: #overview → #map, #workers… → #hist with its filters, #attention… → #now (the old landing section is dropped)", () => {
  assert.equal(model.parseHash("#overview").page, "map");
  const hist = model.parseHash("#workers?project=shop-api&lane=opus&run=run_1");
  assert.equal(hist.page, "hist");
  assert.deepEqual([hist.project, hist.lane, hist.run], ["shop-api", "opus", "run_1"], "the filters and the open run survive the landing");
  const need = model.parseHash("#attention?project=shop-api&section=decide");
  assert.deepEqual([need.page, need.project], ["now", "shop-api"], "an old attention link lands on Now");
  assert.deepEqual(model.parseHash("#attention?section=anomalies"), model.parseHash("#now"));
  // The canonical writing round-trips; a legacy hash is replaced at boot.
  assert.equal(model.formatHash(model.parseHash("#workers?project=shop-api")), "#hist?project=shop-api");
  assert.equal(model.formatHash(model.parseHash("#attention?section=decide")), "#now");
  assert.equal(model.formatHash(model.parseHash("#overview")), "#map");
  for (const hash of ["#now", "#map", "#hist", "#now?run=run_1", "#now?project=shop-api&run=run_1", "#hist?project=shop-api&q=a3&run=run_1", "#map?run=run_1"]) {
    const ps = model.parseHash(hash);
    assert.equal(model.formatHash(ps), hash, `fixed point ${hash}`);
  }
  // The order is canonical: project, lane, type, status, health, q, run.
  assert.equal(model.formatHash({ ...model.parseHash("#hist"), project: "shop-api", q: "a3", run: "run_1" }), "#hist?project=shop-api&q=a3&run=run_1");
});

test("R3 each page reads its own routes: now = overview+attention+workers, map = overview+attention+workers (the rows' colours come from the items), hist = overview+workers+attention (project-narrowed)", () => {
  assert.deepEqual([...model.endpointsFor("now")], ["/api/overview", "/api/attention", "/api/workers"]);
  assert.deepEqual([...model.endpointsFor("map")], ["/api/overview", "/api/attention", "/api/workers"], "the map's square words come from the attention items");
  assert.deepEqual([...model.endpointsFor("hist")], ["/api/overview", "/api/workers", "/api/attention"]);
  assert.deepEqual([...model.endpointsFor("hist", "shop-api")], ["/api/overview", "/api/workers?project=shop-api", "/api/attention"]);
  assert.deepEqual([...model.endpointsFor("now", "shop-api")], ["/api/overview", "/api/attention", "/api/workers"], "the project filter narrows nothing on the wire for Now");
  for (const page of model.PAGES) {
    for (const path of [...model.endpointsFor(page), ...model.endpointsFor(page, "shop-api")]) {
      assert.match(path, /^\/api\//, `${page}: ${path}`);
    }
  }
});

// =====================================================================
// T) THE STAGE TRACK
// =====================================================================

const marksOf = (track) => Object.fromEntries(track.cells.map((cell) => [cell.id, cell.mark]));

test("T1 the stage track from a ROW (real bodies): not started = dispatch, running = work, ended with a commit = deliver, verifying or verified = verify, waiting or decided = decide", async () => {
  const { workers: body, attention } = await getShop();
  const row = (id) => body.workers.find((r) => r.runId === id);
  // The 拍板 cell stands where the run's status says it waits: a decide item of the attention hangs on it.
  const waits = (id) => model.attachmentOf(attention, id).decide;
  // Not started running: dispatch is the current cell, work is still ahead.
  assert.deepEqual(marksOf(model.trackFromRow(row("run_st"))), { dispatch: "current", work: "future", deliver: "future", verify: "future", decide: "future" });
  assert.equal(model.trackFromRow(row("run_st")).current, "dispatch");
  // Running: dispatch done, work current.
  assert.deepEqual(marksOf(model.trackFromRow(row("run_r2"))), { dispatch: "done", work: "current", deliver: "future", verify: "future", decide: "future" });
  assert.equal(model.trackFromRow(row("run_r2")).current, "work");
  // Ended with a delivery committed, verification passed, waiting for the Lead:
  // dispatch / work / deliver / verify done, decide current.
  assert.equal(waits("run_rev"), true, "fixture: the split review's decide item names it");
  assert.deepEqual(marksOf(model.trackFromRow(row("run_rev"), waits("run_rev"))), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "current" });
  assert.equal(model.trackFromRow(row("run_rev"), waits("run_rev")).current, "decide");
  // Without a decide item the same row is a delivery nobody took yet — the map draws it at the Lead's
  // station in the neutral colour, so the track stops there too (the run says "Done · delivery not taken yet").
  assert.deepEqual(marksOf(model.trackFromRow(row("run_rev"))), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "current" });
  // Verification failed: verify is the bad cell — and the delivery still waits for the Lead, so 拍板
  // is where it stands (the later stage wins, the bad cell keeps its colour).
  assert.deepEqual(marksOf(model.trackFromRow(row("run_pay"), waits("run_pay"))), { dispatch: "done", work: "done", deliver: "done", verify: "bad", decide: "current" });
  assert.equal(model.trackFromRow(row("run_pay"), waits("run_pay")).dead, null, "the run itself completed; the failure is the verification's");
  // A plain finished run with no delivery: ended, the delivery stages were never observed.
  const done = model.trackFromRow(row("run_done1"));
  assert.deepEqual(marksOf(done), { dispatch: "done", work: "done", deliver: "unknown", verify: "unknown", decide: "unknown" });
  // A failed run with no delivery died while working: work is bad, the stages after it are unobserved.
  assert.deepEqual(marksOf(model.trackFromRow(row("run_fail"))), { dispatch: "done", work: "bad", deliver: "unknown", verify: "unknown", decide: "unknown" });
  assert.equal(model.trackFromRow(row("run_fail")).dead, "failed");
});

test("T4 (240f, narrow review) a run that is STILL RUNNING while carrying a pending verification keeps ONE current cell: 干活 (the verification is not lit)", async () => {
  // The inference itself: a running row with a commit and a verification that has no result yet.
  const track = model.inferTrack({ state: "running", ran: true, delivery: { hasCommit: true, verify: "pending", stageActive: true } });
  assert.deepEqual(marksOf(track), { dispatch: "done", work: "current", deliver: "done", verify: "future", decide: "future" }, "running wins: only 干活 is in progress");
  assert.equal(track.current, "work");
  // Drawn: the map stands at the work station, not at "in review".
  const bodies = await chain(snapshotOf({ runs: [snapLive("run_running_pending", {
    title: "Running with a pending verification",
    taskType: "code",
    laneId: "sol",
    agentId: "sol",
    startedAt: ago(5 * MIN),
    delivery: snapDelivery({ verification: { status: "pending", reverify: NONE }, settlement: { status: "unsettled", reason: "verification_pending" }, settledAt: null, settledSeq: null }),
  })] }));
  const task = panoTaskOf(viewsOf(bodies).pano, "run_running_pending");
  assert.equal(task.station, 2, "the work station");
  assert.deepEqual(task.when, { kind: "run", sinceMs: Date.parse(ago(5 * MIN)) });
  const entry = viewsOf(bodies).now.active.entries.find((item) => item.runIds.includes("run_running_pending"));
  assert.deepEqual(marksOf(entry.facts.track), { dispatch: "done", work: "current", deliver: "done", verify: "future", decide: "future" }, "the card's cells agree");
});

test("T2 the track invents nothing: a stopped run ends where it stopped; no observed work is never claimed as work; unknown states stay at dispatch without a start time", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_stop", { title: "Stopped", state: "aborted", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
    snapRun("run_stop_late", { title: "Stopped after delivery", state: "aborted", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), deliveryRequested: true, delivery: snapDelivery({}) }),
    snapRun("run_quiet_start", { title: "No work seen", state: "failed", startedAt: ago(HOUR), terminalAt: ago(30 * MIN), lastEffectAt: null, failure: { category: "provider_error", code: "backend_error" } }),
    snapLive("run_pending", { title: "Pending", state: "pending", stage: "stage_unknown", startedAt: null, lastEffectAt: null }),
    snapRun("run_adopted", { title: "Adopted", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ acceptance: { status: "accepted", decidedAt: ago(HOUR), decidedSeq: 3 } }) }),
  ] }));
  const row = (id) => bodies.workers.workers.find((r) => r.runId === id);
  assert.deepEqual(marksOf(model.trackFromRow(row("run_stop"))), { dispatch: "done", work: "ended", deliver: "unknown", verify: "unknown", decide: "unknown" });
  assert.deepEqual(model.trackFromRow(row("run_stop")).dead, "stopped");
  assert.deepEqual(marksOf(model.trackFromRow(row("run_stop_late"))), { dispatch: "done", work: "done", deliver: "ended", verify: "done", decide: "current" }, "the delivery's own verification fact stays; a delivery nobody took is at the Lead's turn");
  assert.deepEqual(marksOf(model.trackFromRow(row("run_quiet_start"))), { dispatch: "done", work: "bad", deliver: "unknown", verify: "unknown", decide: "unknown" }, "no work observed: died at work all the same, but no claim that it worked");
  assert.deepEqual(marksOf(model.trackFromRow(row("run_pending"))), { dispatch: "current", work: "future", deliver: "future", verify: "future", decide: "future" });
  assert.deepEqual(marksOf(model.trackFromRow(row("run_adopted"))), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "done" });
  assert.equal(model.trackFromRow(row("run_adopted")).current, null);
});

// =====================================================================
// D) THE DIAL
// =====================================================================

test("D1 (240e) the one duration clock: 时:分, zero padded (12 分 08 秒 → 00:12, 1 小时 5 分 → 01:05), day words from a day on, the word form under a minute, unreadable empty", () => {
  assert.equal(i18n.formatDurationClock("zh", 12 * MIN + 8_000), "00:12", "12 分 08 秒 writes 00:12");
  assert.equal(i18n.formatDurationClock("zh", HOUR + 5 * MIN), "01:05", "1 小时 5 分 writes 01:05");
  assert.equal(i18n.formatDurationClock("en", 12 * MIN + 8_000), "00:12", "the clock is the same in both languages");
  // No seconds: the same minute one second later reads identically.
  assert.equal(i18n.formatDurationClock("zh", 12 * MIN + 58_000), i18n.formatDurationClock("zh", 12 * MIN + 8_000));
  assert.equal(i18n.formatDurationClock("zh", 0), "不到 1 分钟", "under a minute keeps the word form");
  assert.equal(i18n.formatDurationClock("en", 59_000), "<1m");
  assert.equal(i18n.formatDurationClock("zh", 23 * HOUR + 59 * MIN + 59_000), "23:59");
  assert.equal(i18n.formatDurationClock("zh", 25 * HOUR), "1 天 1 小时", "a day on: the day words (the wait format)");
  assert.equal(i18n.formatDurationClock("en", 25 * HOUR), "1d 1h");
  assert.equal(i18n.formatDurationClock("zh", -5), "不到 1 分钟", "a clock behind the facts never runs backwards");
  for (const bad of [null, undefined, NaN, Infinity, "5"]) assert.equal(i18n.formatDurationClock(bad), "");
  // Every element that carries a duration or a clock keeps its digits equal width (Owner 240e).
  const css = readV2("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const covered = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((rule) => /font-variant-numeric:\s*tabular-nums/.test(rule[2]))
    .flatMap((rule) => rule[1].split(",").map((selector) => selector.trim()));
  for (const selector of [".dur", ".tm", ".pz-when", ".act-time", ".card-foot dd", ".panel-sub", ".stat-dial", ".fresh", ".sb-note", ".brief-entry-ttl", ".rl-st", ".rl-dt", ".q-age"]) {
    assert.ok(covered.includes(selector), `${selector}: tabular-nums`);
  }
});

// =====================================================================
// N) THE NOW PAGE MODEL
// =====================================================================

test("N1 buildNow: the going tasks, then everything that has STOPPED for the Lead in ONE list (a card per task, longest wait first, older than 7 days folded apart), then Finished, then Lanes", async () => {
  const vm = await nowVmOf();
  assert.equal(vm.need.decide.total >= 2, true, "the split review and the failed verification are raised by the server");
  assert.deepEqual(vm.need.decide.items.map((item) => item.section), ["decide", "decide"]);
  assert.deepEqual(vm.need.anomalies.items.every((item) => item.section === "anomalies"), true);
  assert.equal(vm.need.decide.legacy.length, 0);
  // The waiting list holds what has STOPPED: the failed verification and the two failed runs. A silent run is
  // still going; a task whose review seat is still running is Running (Owner 240b: running first), even though
  // its split-review item exists; a throttled lane is the lane's own note.
  assert.deepEqual(vm.wait.items.map((item) => item.kind).sort(), ["failed", "failed", "verification_failed"]);
  const starts = vm.wait.items.map((item) => item.sinceMs);
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b), "longest wait first");
  assert.equal(vm.wait.sinceMs, starts[0], "the section line's number is the oldest wait");
  assert.equal(vm.wait.total, vm.wait.items.length + vm.wait.legacy.length);
  // Running keeps the existing order rule; a task with a review is ONE entry: its newest run stands for it, the reviewers hang on it.
  const reviewed = vm.active.entries.find((entry) => entry.runIds.includes("run_rev"));
  assert.ok(reviewed, "the reviewed order export is Running: its review seat is still out");
  assert.equal(reviewed.kind, "card");
  assert.equal(reviewed.card.runId, "run_rev", "the reviewed order export is ONE entry: the reviewed run stands for it");
  assert.deepEqual(reviewed.review.cards.map((card) => card.runId), ["run_s2", "run_k", "run_s1"], "reviewers by lane, then run id");
  assert.equal(reviewed.live.runId, "run_k", "the running seat speaks for the card");
  assert.ok(![...vm.active.entries, ...vm.recent.entries].some((entry) => entry.kind === "group"), "no review is a row of its own beside the task it reviewed");
  assert.deepEqual(vm.active.entries.map((entry) => entry.openId).sort(), ["run_r1", "run_r2", "run_rev"], "Running: the silent run, the working one and the reviewed delivery");
  assert.ok(!vm.wait.items.some((item) => item.id === "consult_split:alpha:consult_1"), "the split-review item does not pull the running task into Waiting");
  // Finished: what is left once the waiting and the going are out.
  assert.deepEqual(vm.recent.entries.map((entry) => entry.openId), ["run_done1"]);
  // The quota cells come straight from the overview body: the marked lane rides a cell.
  assert.ok(vm.quota.cells.length >= 1);
  assert.ok(vm.quota.cells.some((cell) => cell.marks.some((mark) => mark.lane === "kimi")), "the throttled lane's cell carries its mark");
});

test("N2 a decide card's quote ends with the run reference; the words differ per language, the reference does not", async () => {
  const vm = await nowVmOf();
  const item = vm.need.decide.items[0];
  const en = needQuote(item, "en");
  const zh = needQuote(item, "zh");
  assert.ok(en.endsWith(item.ref), `${en} ends with the reference`);
  assert.ok(zh.endsWith(item.ref), `${zh} ends with the reference`);
  assert.notEqual(en, zh);
  assert.ok(!en.includes("undefined") && !zh.includes("undefined"));
});

test("N2b (b246) a failed item's sentence adds the close-the-line exit — both languages, no command in it", () => {
  assert.equal(i18n.STRINGS.en["need.quote.failed"],
    'Look into why "{name}" failed; if you won\'t pursue it, close its lineage');
  assert.equal(i18n.STRINGS.zh["need.quote.failed"],
    "看一下「{name}」失败的原因；如果不再追，就关掉这条线");
  for (const lang of i18n.LANGS) {
    assert.doesNotMatch(i18n.STRINGS[lang]["need.quote.failed"], /lineage-close|--run-id|--reason-file/,
      `${lang}: the Lead gets the run number alongside, not a command in the sentence`);
  }
  // The other kinds' words are untouched.
  assert.equal(i18n.STRINGS.en["need.quote.look"], 'Look at "{name}"');
  assert.equal(i18n.STRINGS.zh["need.quote.look"], "看一下「{name}」");
});

/**
 * 第 248 批的现场：kimi 车道 10 月有两条额度用尽失败，之后同车道跑成过一次，今天又失败一次。
 * 只有今天那条在等主控；10 月那几条老运行只在历史里。
 */
function quotaRoundSnapshot() {
  const lane = { laneId: "kimi", agentId: "kimi" };
  const failed = (runId, observedAgoMs, over = {}) => snapRun(runId, {
    title: `Reply with exactly: ${runId}`,
    ...lane,
    state: "failed",
    startedAt: ago(observedAgoMs + 10 * MIN),
    terminalAt: ago(observedAgoMs),
    failure: { category: "provider_capacity", code: "quota_exhausted" },
    capacity: { code: "quota_exhausted", observedAt: ago(observedAgoMs), observedSeq: null },
    ...over,
  });
  return snapshotOf({
    runs: [
      failed("run_oct_1", 40 * DAY),
      failed("run_oct_2", 39 * DAY, { project: { slug: "docs-site", name: "docs-site" } }),
      snapRun("run_ok_oct", { ...lane, title: "October retry", startedAt: ago(38 * DAY + 10 * MIN), terminalAt: ago(38 * DAY) }),
      failed("run_today", HOUR, { title: "Reply with exactly: ok", startedAt: ago(2 * HOUR) }),
    ],
    projects: [snapProject("shop-api"), snapProject("docs-site")],
  });
}

test("N3 (248) the Now page waits on TODAY's quota failure only — October's runs are not pulled back", async () => {
  const bodies = await chain(quotaRoundSnapshot());
  const vm = await nowVmOf({ bodies });
  assert.equal(vm.wait.total, 1, "one thing waits for the Lead");
  assert.deepEqual(vm.wait.items.map((item) => [item.id, item.runIds]), [["capacity:kimi", ["run_today"]]], "the item names today's run only");
  assert.equal(vm.wait.items[0].entry?.card.runId, "run_today", "the waiting card is today's task");
  assert.deepEqual(vm.need.decide.items.map((item) => item.runIds), [["run_today"]], "the decide item carries this round only");
  // 第 250 批：Copy for the Lead 复制出的整句也只引用今天那条——10 月的老运行不进引用。
  const copy = views236.needQuote(vm.wait.items[0], "en");
  assert.equal(copy, 'Look into "kimi": its quota is used up capacity:kimi [run_today]', "the copied sentence references today's run only");
  assert.equal(vm.wait.items[0].ref, "capacity:kimi [run_today]", "the reference is built from this round's evidence only");
  const ask = workers.askOfTask(bodies.attention, bodies.workers.workers, "run_today", "Reply with exactly: ok");
  assert.deepEqual([ask.kind, ask.name], ["quota_exhausted", "kimi"], "the detail's ask is the lane's quota item");
  assert.equal(ask.ref, "capacity:kimi [run_today]", "the detail's Copy for the Lead carries the same today-only reference");
  assert.equal(views236.askQuote(ask, "en"), copy, "the waiting row and the detail copy the same sentence");
  for (const oldId of ["run_oct_1", "run_oct_2"]) assert.equal(copy.includes(oldId), false, `${oldId} is not in the copy`);
  const shown = [
    ...vm.active.entries.flatMap((entry) => entry.runIds),
    ...vm.wait.items.flatMap((item) => [...item.runIds, ...item.seatRunIds]),
    ...vm.wait.legacy.flatMap((item) => [...item.runIds, ...item.seatRunIds]),
    ...vm.handling.items.flatMap((item) => [...item.runIds, ...item.seatRunIds]),
    ...vm.recent.entries.flatMap((entry) => entry.runIds),
  ];
  for (const oldId of ["run_oct_1", "run_oct_2", "run_ok_oct"]) assert.equal(shown.includes(oldId), false, `${oldId} is not on the Now page`);
});

// =====================================================================
// V) THE SHELL AND THE NOW PAGE VIEWS
// =====================================================================

// A tiny in-memory DOM (the same shape the other dashboard tests use).
class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}
class FakeNode {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = new Map(); this.listeners = new Map();
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1; this.value = ""; this.style = {};
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.style = {}; this.rect = { top: 0, bottom: 500, left: 0, right: 100, width: 100 };
  }
  getBoundingClientRect() { return this.rect; }
  fire(event, payload = {}) { for (const fn of this.listeners.get(event) ?? []) fn({ type: event, target: this, ...payload }); }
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
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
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
const fakeDocument = { activeElement: null, createElement: (tag) => new FakeNode(tag), createElementNS: (ns, tag) => new FakeNode(tag), createTextNode: (text) => new FakeText(text), body: new FakeNode("body") };
const fakeSelection = { rangeCount: 0, isCollapsed: true, anchorNode: null };
// The fake page goes in BEFORE the tests run and out after them (a hook, not a statement of the module body: the views are
// plain static imports, they touch `document` only when a test calls them).
before(() => {
  globalThis.document = fakeDocument;
  globalThis.window = { getSelection: () => fakeSelection };
});
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderTopbar, renderAlertBar, renderTabbar, renderMain, needQuote } = views236;

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const region = () => { const node = new FakeNode("div"); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...Object.fromEntries(["navigate", "setLang", "setTheme", "openRun", "select", "toggleLegacy", "copyRef", "closeRun", "setTab", "toggleFiles", "toggleImage", "copyWorkerRef", "toggleMenu", "toggleCardFold", "setFolds", "toggleMore"].map((n) => [n, rec(n)])),
  };
};

const psOf = (over = {}) => ({ page: "now", project: null, section: null, run: null, lane: null, type: null, status: null, health: null, q: "", ...over });

test("V1 the thin top bar: Agent Union + 看板, the freshness words (Live / Polling / Offline · last / Not updating · as of), and the ⋯ menu with the language switch and the theme switch that says what it does", () => {
  const topbarOf = (over = {}) => ({
    page: "now",
    freshness: { kind: "polling", sinceMs: null },
    ...over,
  });
  const root = region();
  const actions = recorder();
  renderTopbar(root, topbarOf(), "en", actions, "dark", false);
  assert.equal(byClass(root, "brand")[0]?.textContent, "Agent UnionDashboard", "the brand and its small word");
  assert.deepEqual(byClass(root, "brand").map((n) => n.children[0].textContent), ["Agent Union"]);
  assert.equal(byClass(root, "brand-sub")[0]?.textContent, "Dashboard");
  const menuBtn = byClass(root, "menu-btn")[0];
  assert.equal(menuBtn.textContent, "⋯");
  menuBtn.click();
  assert.deepEqual(actions.calls.pop(), ["toggleMenu", true], "the ⋯ opens the menu");
  assert.equal(byClass(root, "menu").length, 0, "closed: no menu is drawn");
  // Open: the menu carries the language and the theme switches.
  const open = region();
  renderTopbar(open, topbarOf(), "en", actions, "dark", true);
  const menu = byClass(open, "menu")[0];
  assert.ok(menu, "open: the menu is drawn");
  const buttons = byTag(menu, "button");
  assert.deepEqual(buttons.map((b) => [b.textContent, b.getAttribute("aria-pressed")]), [["EN", "true"], ["中", "false"], ["Switch to light", null]], "the theme button names its action; the language buttons keep their pressed state");
  buttons[1].click();
  assert.deepEqual(actions.calls.pop(), ["setLang", "zh"]);
  buttons[2].click();
  assert.deepEqual(actions.calls.pop(), ["setTheme", "light"]);
  // 中文: the words switch, the shape does not.
  const zh = region();
  renderTopbar(zh, topbarOf(), "zh", actions, "dark", true);
  assert.equal(byClass(zh, "brand-sub")[0]?.textContent, "看板");
  assert.deepEqual(byTag(byClass(zh, "menu")[0], "button").map((b) => [b.textContent, b.getAttribute("aria-pressed")]), [["EN", "false"], ["中", "true"], ["切换到浅色", null]]);
  // The old nav buttons and counts are gone from the bar.
  assert.equal(byClass(root, "nav-btn").length, 0);
  assert.equal(byClass(root, "badge").length, 0);
});

test("V2 the freshness words: Live while fresh, Auto-refresh while nothing is loaded yet; Offline · last [date] HH:MM only while a request fails, Not updating since [date] HH:MM when the server answers but the data lags (a time not from today carries its date)", () => {
  const words = (freshness, lang = "en") => {
    const root = region();
    renderTopbar(root, { page: "now", freshness }, lang, recorder(), "dark", false);
    return byClass(root, "fresh")[0].textContent;
  };
  const at = new Date(2026, 11, 6, 12, 4).getTime();
  assert.match(words({ kind: "polling", sinceMs: null }), /Live/);
  assert.match(words({ kind: "loading", sinceMs: null }), /Auto-refresh/);
  // The request fails: the server is unreachable — "Offline · last …", as before.
  assert.equal(words({ kind: "stale", cause: "offline", sinceMs: at }), `Offline · last ${i18n.formatWhen(at)}`);
  assert.equal(words({ kind: "stale", cause: "offline", sinceMs: at }, "zh"), `已断开 · 最后 ${i18n.formatWhen(at)}`);
  const today = Date.now();
  assert.equal(words({ kind: "stale", cause: "offline", sinceMs: today }), `Offline · last ${i18n.formatClock(today)}`, "today: the bare clock");
  assert.match(words({ kind: "stale", cause: "offline", sinceMs: today - 3 * DAY }), /^Offline · last \d+-\d\d \d\d:\d\d$/, "an earlier day: date and clock");
  assert.equal(words({ kind: "stale", cause: "offline", sinceMs: null }), "Offline");
  // The server answers, its refresh lags: the data is old, the page is NOT disconnected.
  // {time} is WHEN the data started being old (generatedAt + 30s, or the server's first failed refresh),
  // not when the data itself was made: "since", never "as of".
  assert.equal(words({ kind: "stale", cause: "lagging", sinceMs: at }), `Not updating since ${i18n.formatWhen(at)}`);
  assert.equal(words({ kind: "stale", cause: "lagging", sinceMs: at }, "zh"), `数据未更新 · 自 ${i18n.formatWhen(at)} 起`);
  assert.equal(words({ kind: "stale", cause: "lagging", sinceMs: today }), `Not updating since ${i18n.formatClock(today)}`);
  assert.equal(words({ kind: "stale", cause: "lagging", sinceMs: null }), "Not updating");
  assert.equal(words({ kind: "stale", cause: "lagging", sinceMs: null }, "zh"), "数据未更新");
  assert.equal(words({ kind: "polling", sinceMs: null }, "zh"), "实时");
  assert.equal(words({ kind: "loading", sinceMs: null }, "zh"), "自动刷新");
  assert.equal(words({ kind: "idle", sinceMs: null }), "");
});

test("V3 the Need-you bar is gone: the top bar draws the brand, the freshness and the menu — no counts, no bar, nothing that jumps", () => {
  const root = region();
  renderTopbar(root, { page: "now", freshness: { kind: "polling", sinceMs: null }, counts: { needsYou: 2, alerts: 1 } }, "zh", recorder(), "dark", false);
  assert.deepEqual(byClass(root, "top")[0].children.map((c) => c.className.split(" ")[0]), ["brand", "fresh", "icon-btn"]);
  assert.equal(byClass(root, "alert").length, 0);
  assert.ok(!root.textContent.includes("需要你") && !root.textContent.includes("拍板"));
  assert.equal(views236.renderAlertBar, undefined, "the bar's renderer is deleted");
  assert.equal(readV2("index.html").includes('id="alert"'), false, "and its region");
});

test("V4 the tab bar: three numbered tabs (01 Lanes / 02 Projects / 03 History); the selected one is ALWAYS the full solid accent cell, no sliding block, no quiet state", () => {
  const root = region();
  const actions = recorder();
  renderTabbar(root, "now", "en", actions);
  const tabs = byClass(root, "tab");
  assert.deepEqual(tabs.map((b) => b.textContent), ["01Lanes", "02Projects", "03History"]);
  assert.deepEqual(tabs.map((b) => b.getAttribute("data-tab")), ["now", "map", "hist"]);
  assert.deepEqual(tabs.map((b) => b.getAttribute("aria-current")), ["page", null, null]);
  assert.equal(byClass(root, "hl").length, 0, "no sliding block: the cell itself carries the state");
  tabs[1].click();
  assert.deepEqual(actions.calls.pop(), ["navigate", "map"], "a tab goes to its page; the app brings back the page's own filters");
  const zh = region();
  renderTabbar(zh, "hist", "zh", actions);
  assert.deepEqual(byClass(zh, "tab").map((b) => b.textContent), ["01车道", "02项目", "03历史"]);
  assert.deepEqual(byClass(zh, "tab").map((b) => b.getAttribute("aria-current")), [null, null, "page"]);
  const css = readV2("styles.css");
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{[^}]*background:\s*var\(--accent\)/s);
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{[^}]*color:\s*var\(--on-accent\)/s);
  assert.doesNotMatch(css, /data-quiet/, "no state turns the selected tab into an outline");
  assert.match(css, /@media \(min-width:\s*900px\)/, "the rail layout joins at 900px");
});

test("V5 the Now page: the fixed numbered sections (01 Local lanes, 02 Working always, 03 / 04 folded), the running cards, and inside the folds the waiting and finished rows; the quota grid takes the lanes' place", async () => {
  const root = region();
  const actions = recorder();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", ui236(), actions);
  const secs = byClass(root, "sec");
  assert.deepEqual(secs.map((s) => [byTag(s, "em")[0]?.textContent, byTag(s, "b")[0]?.textContent]), [["01", "Local lanes"], ["02", "Working"], ["03", "Waiting for the Lead"], ["04", "Just finished"]]);
  assert.deepEqual(secs.slice(1).map((s) => byClass(s, "sec-n")[0].textContent), [String(vm.active.entries.length + vm.starting.count), String(vm.wait.total), String(vm.recent.entries.length)], "the counts beside the titles");
  // 03 / 04 are folds, closed by default: no waiting or finished rows until the Owner opens them.
  assert.equal(find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:")).length, 0, "03 closed");
  assert.equal(find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("row:")).length, 0, "04 closed");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0].getAttribute("aria-expanded"), "false");
  // Wide: the selected run's own card carries the accent outline (ui.run = the fragment's run).
  const runId = vm.active.entries[0].kind === "card" ? vm.active.entries[0].card.runId : vm.active.entries[0].cards[0].runId;
  renderMain(root, vm, "en", ui236({ run: runId }), actions);
  assert.equal(byClass(root, "card").filter((card) => card.className.split(" ").includes("card-open")).length, 1, "exactly the open run's card is outlined");
  renderMain(root, vm, "en", ui236(), actions);
  assert.equal(byClass(root, "card").filter((card) => card.className.split(" ").includes("card-open")).length, 0);
  // The folds open: the waiting tasks are the same compact rows as Just finished - line 1 title ... status, line 2 lane ... wait.
  renderMain(root, vm, "zh", ui236({ folds: { "sec:wait": true } }), actions);
  const waiting = find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:"));
  assert.equal(waiting.length, Math.min(5, vm.wait.items.length), "one row per waiting task");
  const first = waiting[0];
  assert.equal(byClass(first, "row-title").length, 1, "the title");
  assert.equal(byClass(first, "rl2").length, 1, "one line of words under it");
  assert.match(byClass(first, "rl2")[0].textContent, /已等 \d/, "the waiting time");
  assert.equal(byClass(root, "wcard").length + byClass(root, "copybox").length, 0, "no wide card, no copy fold");
  first.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", vm.wait.items[0].entry?.openId ?? vm.wait.items[0].workers[0].runId], "the row opens the detail");
  // Running cards: a review's reviewers are buttons under its title rows; solo ones carry the track.
  const activeCards = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("card:"));
  assert.equal(activeCards.length, vm.active.entries.length + vm.starting.cards.length, "one card per unfinished entry");
  assert.equal(byClass(root, "seats").length, 1, "the running review's card carries its reviewers as chips");
  assert.ok(waiting.every((row) => byClass(row, "seat").length === 0), "the waiting rows count reviewers in words; no seat chips on them");
  // The quota grid stands where the lanes strip was: one cell per cell of the model.
  assert.equal(byClass(root, "q").length, vm.quota.cells.length);
  // The dial ticks carry their since value.
  const dials = find(root, (n) => n.attrs.has("data-dial"));
  assert.ok(dials.length >= 1, "the cards carry dial durations");
  assert.ok(dials.every((d) => /^\d+$/.test(d.getAttribute("data-dial"))), "data-dial is the epoch ms to count from");
  // Every square speaks (the card square names its state) and every clickable is a button.
  for (const sq of find(root, (n) => n.className.split(" ").includes("sym"))) {
    if (sq.getAttribute("aria-hidden") === "true") continue;
    assert.ok(typeof sq.getAttribute("aria-label") === "string" && sq.getAttribute("aria-label").length > 0, "the square says what it means");
  }
  for (const node of find(root, (n) => n.listeners.has("click"))) assert.equal(node.tag, "button");
  for (const b of byTag(root, "button")) assert.equal(b.getAttribute("type"), "button");
  // A picked cell keeps the tasks its lanes are still at work on: a reviewer who has answered no longer counts.
  const review = vm.active.entries.find((entry) => entry.members?.some((seat) => seat.outcome === null) && entry.members.some((seat) => seat.outcome !== null));
  for (const done of [false, true]) {
    const lane = review.members.find((seat) => (seat.outcome !== null) === done).lane;
    const pickedRoot = region();
    const quota = { ...vm.quota, cells: [{ key: "sub:x", brand: null, title: lane, lanes: [lane], runningByLane: {}, running: 0, ok: true, windows: [], balances: [], marks: [] }] };
    renderMain(pickedRoot, { ...vm, quota }, "en", ui236({ pick: "sub:x" }), actions);
    assert.equal(byClass(pickedRoot, "card-title").some((node) => node.textContent === (review.title ?? review.card.title)), !done, done ? "answered" : "still out");
  }
  // An empty page: 01 and 02 always draw; 02 says in one line that nothing runs; a section with nothing in it folds nothing.
  const empty = region();
  renderMain(empty, { ...vm, active: { entries: [] }, starting: { count: 0, cards: [] }, postWork: 0, wait: { items: [], legacy: [], total: 0, sinceMs: null }, handling: { items: [], total: 0 }, recent: { entries: [] }, quota: { cells: [], readAtMs: null, refreshing: false } }, "en", ui236(), actions);
  assert.deepEqual(secTitles(empty), ["Local lanes", "Working"], "the two fixed sections are always drawn");
  assert.equal(byClass(empty, "lanes-none")[0].textContent, "No task is running here right now");
  assert.equal(find(empty, (n) => n.getAttribute("data-fk") === "fold:sec:wait" || n.getAttribute("data-fk") === "fold:sec:done").length, 0, "an empty section folds nothing");
});

test("V6 opening a run from any page goes through the fragment (openRun); a waiting card, a finished row and a running card all name it; the folds toggle in place", async () => {
  const root = region();
  const actions = recorder();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", ui236({ folds: { "sec:wait": true, "sec:done": true } }), actions);
  const openRun = (node) => { node.click(); const call = actions.calls.pop(); return call; };
  const cardBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("card:"))[0];
  const cardCall = openRun(cardBtn);
  assert.deepEqual([cardCall[0], cardCall[1]], ["openRun", cardBtn.getAttribute("data-fk").slice("card:".length)]);
  const waitBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("need:"))[0];
  const waitCall = openRun(waitBtn);
  assert.equal(waitCall[0], "openRun");
  assert.match(waitCall[1], /^run_/, "a run-backed waiting card opens that run");
  const recentBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:"))[0];
  const recentCall = openRun(recentBtn);
  assert.deepEqual([recentCall[0], recentCall[1]], ["openRun", recentBtn.getAttribute("data-fk").slice("row:".length)]);
  // The card's arrow toggles without leaving the page.
  const foldBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("acc:"))[0];
  assert.ok(foldBtn, "the card's arrow");
  foldBtn.click();
  assert.deepEqual(actions.calls.pop()[0], "toggleCardFold");
  const secFold = find(root, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0];
  secFold.click();
  assert.deepEqual(actions.calls.pop(), ["toggleCardFold", "sec:wait"], "the section fold is the page's own fold record");
});

test("W1 the top bar lives INSIDE the list column (rail | list column | detail column); there is no Need-you region", () => {
  const html = readV2("index.html");
  const colAt = html.indexOf('id="listcol"');
  const topAt = html.indexOf('id="topbar"');
  const closeAt = html.indexOf("</main>");
  assert.ok(colAt > 0, "the list column exists");
  assert.ok(topAt > colAt && topAt < closeAt, "the top bar is inside the list column (not across the window)");
  assert.ok(!html.includes('id="alert"'), "no Need-you bar region");
});

test("W2 narrow: an open detail takes the whole screen — the list column (top bar with it) is hidden", () => {
  const css = readV2("styles.css");
  assert.match(css, /html\[data-detail="open"\] \.listcol \{ display: none; \}/);
  assert.match(css, /html\[data-detail="open"\] \.detailcol \{ display: block; \}/);
});

test("W3 (240e) the duration clock: 时:分 under 24h, '6 天 18 小时' above — never 151:17:37, never seconds", () => {
  const DAY = 86_400_000;
  assert.equal(i18n.formatDurationClock("en", 12 * MIN + 4_000), "00:12");
  assert.equal(i18n.formatDurationClock("zh", 12 * MIN + 4_000), "00:12");
  assert.equal(i18n.formatDurationClock("en", DAY + 2 * 3_600_000), "1d 2h");
  assert.equal(i18n.formatDurationClock("zh", DAY + 2 * 3_600_000), "1 天 2 小时");
  assert.equal(i18n.formatDurationClock("en", 6 * DAY + 7 * 3_600_000), "6d 7h");
  assert.equal(i18n.formatDurationClock("zh", 6 * DAY + 7 * 3_600_000), "6 天 7 小时");
  assert.equal(i18n.formatDurationClock("en", 151 * 3_600_000 + 17 * 60_000), "6d 7h", "151:17:37 never appears");
});

test("W4 a running card with no activity time still reads clean — its stage word, no dash, nothing undefined", async () => {
  const bodies = await chain(snapshotOf({ runs: [snapLive("run_none", { title: "No signal", startedAt: ago(MIN), lastEffectAt: null })] }));
  const at = (lang) => {
    const root = region();
    renderMain(root, workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null, null), lang, ui236(), recorder());
    return byClass(find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("card:run_none"))[0], "r1")[0].textContent;
  };
  const en = at("en");
  assert.match(en, /No signal/);
  assert.match(en, /working$/);
  assert.ok(!en.includes("—") && !en.includes("undefined"), "no dash is drawn");
  assert.match(at("zh"), /干活中$/);
});

test("V9 (292) a running card is folded by default: its gold band and its title row; a click opens the track, the reviewers and the details together; the section head opens or folds them all", async () => {
  const vm = await nowVmOf();
  const draw = (folds) => { const root = region(); const actions = recorder(); renderMain(root, vm, "en", { ...ui236(), folds }, actions); return { root, actions }; };
  const { root, actions } = draw({});
  const cards = byClass(root, "card");
  assert.equal(cards.length, vm.active.entries.length + vm.starting.cards.length);
  assert.deepEqual(["stages", "seats", "card-foot"].map((name) => byClass(root, name).length), [0, 0, 0]);
  for (const card of cards) assert.deepEqual([byClass(card, "r0").length, byClass(card, "r1").length], [1, 1]);
  const arrow = byClass(cards[0], "card-fold")[0];
  assert.equal(arrow.getAttribute("aria-expanded"), "false");
  arrow.click();
  const [name, key] = actions.calls.pop();
  assert.equal(name, "toggleCardFold");
  const open = byClass(draw({ [key]: true }).root, "card");
  assert.equal(byClass(open[0], "card-fold")[0].getAttribute("aria-expanded"), "true");
  assert.deepEqual(open.map((card) => byClass(card, "card-foot").length), open.map((_, index) => (index === 0 ? 1 : 0)), "only that card opens");
  // The head: "Show more" until every card is open, then "Show less".
  const keys = vm.active.entries.map((entry) => `card:${entry.key}`).concat(vm.starting.cards.map((card) => `card:${card.taskKey}`));
  for (const [folds, word, next] of [[{ [key]: true }, "Show more", true], [Object.fromEntries(keys.map((one) => [one, true])), "Show less", false]]) {
    const drawn = draw(folds);
    const head = find(drawn.root, (n) => n.getAttribute("data-fk") === "fold:sec:run")[0];
    assert.equal(byClass(head, "sec-x")[0].textContent, word);
    head.click();
    assert.deepEqual(drawn.actions.calls.pop(), ["setFolds", keys, next]);
  }
  // The last running card ends while the head has the focus: the focus goes to the head above, not to the page.
  const { root: kept, actions: rec } = draw({});
  find(kept, (n) => n.getAttribute("data-fk") === "fold:sec:run")[0].focus();
  renderMain(kept, { ...vm, active: { ...vm.active, entries: [] }, starting: { ...vm.starting, cards: [], count: 0 } }, "en", { ...ui236(), folds: {} }, rec);
  assert.equal(fakeDocument.activeElement?.getAttribute("data-fk"), "fold:sec:quota");
});

test("V10 (292) the stage track's line is gold up to the stage reached, the running one included", () => {
  const linksOf = (...marks) => byClass(views236.stageTrack({ current: "work", dead: null, cells: ["dispatch", "work", "deliver", "verify", "decide"].map((id, index) => ({ id, mark: marks[index] })) }, "en"), "link").map((link) => link.className.includes("link-done"));
  assert.deepEqual(linksOf("done", "current", "future", "future", "future"), [true, false, false, false]);
  assert.deepEqual(linksOf("done", "done", "done", "current", "future"), [true, true, true, false]);
  assert.deepEqual(linksOf("done", "bad", "unknown", "unknown", "unknown"), [true, false, false, false]);
  assert.deepEqual(linksOf("done", "ended", "unknown", "unknown", "unknown"), [true, false, false, false]);
  // A stage nobody observed on the way does not break the line.
  assert.deepEqual(linksOf("done", "done", "unknown", "current", "future"), [true, true, true, false]);
  assert.deepEqual(linksOf("done", "done", "unknown", "unknown", "done"), [true, true, true, true]);
});

test("W5 the card's stage track names its five stages (the last is the Lead's turn); the state word stands on the title row, not on the track", async () => {
  const root = region();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", ui236(), recorder());
  const track = byClass(root, "stages").find((t) => !t.className.split(" ").includes("big"));
  assert.ok(track, "a mini track on a card");
  assert.deepEqual(byClass(track, "st-name").map((n) => n.textContent), ["Dispatch", "Work", "Deliver", "Verify", "Lead's turn"], "every square is named (the Owner cannot read bare squares)");
  assert.equal(byClass(track, "stlab").length, 0, "no word at the track's right end");
  assert.ok(byClass(track.parentNode, "stt")[0].textContent.length > 0, "the status word is on the title row of the same card");
  assert.doesNotMatch(readV2("styles.css"), /\.stages\.mini \.st \.sym[^}]*width:\s*10px/);
  assert.match(readV2("styles.css"), /\.sym-mark-unknown \{ background: none; border: 2px dashed var\(--faint\); \}/);
  const zh = region();
  renderMain(zh, vm, "zh", ui236(), recorder());
  assert.deepEqual(byClass(byClass(zh, "stages").find((t) => !t.className.split(" ").includes("big")), "st-name").map((n) => n.textContent), ["派活", "干活", "交付", "验证", "主控处理"]);
});

test("W6 the compact row is two lines: the title gives way on the first, the lane and the words take their own line (no copy box any more)", () => {
  const css = readV2("styles.css");
  const rule = /\.row-2\s*\{([^}]*)\}/.exec(css)[1];
  assert.match(rule, /grid-template-rows:\s*auto auto/, "two rows: the title above, the lane line below");
  assert.match(/\.row-2 \.rl\s*\{([^}]*)\}/.exec(css)[1], /grid-column:\s*2 \/ 4/, "each line spans past the square");
  assert.match(/\.rl2 \.lane-name\s*\{([^}]*)\}/.exec(css)[1], /text-overflow:\s*ellipsis/, "a long lane gives way");
  assert.match(/\.row-title\s*\{([^}]*)\}/.exec(css)[1], /min-width:\s*0/, "a long title gives way");
  assert.match(/\.row-title\s*\{([^}]*)\}/.exec(css)[1], /text-overflow:\s*ellipsis/);
  assert.match(/\.rl-st\s*\{([^}]*)\}/.exec(css)[1], /white-space:\s*nowrap/, "the status word is never cut");
  assert.match(/\.rl-dt\s*\{([^}]*)\}/.exec(css)[1], /white-space:\s*nowrap/, "and neither are the details");
  assert.equal(/\.copybox/.test(css), false, "the waiting card's copy box is gone");
});

test("W7 the columns scroll, the page does not — and no native scrollbar shows or takes room (the thin thumb is X10/X11)", () => {
  const css = readV2("styles.css");
  assert.match(css, /\.listcol,\s*\.detailcol\s*\{[^}]*overflow-y:\s*auto/s, "the two columns are their own scroll regions");
  assert.match(css, /scrollbar-width:\s*none/);
  assert.doesNotMatch(css, /scrollbar-gutter/);
  assert.match(css, /\.sb-panel \{[^}]*padding-bottom:\s*(?:[7-9]\d|\d{3})px/s);
  assert.match(css, /\.sb-foot \{[^}]*position:\s*sticky/s);
});

test("W8 the three detail tabs render into the SAME container, and it is not its own scroll region (the detail column is the one scroll box)", async () => {
  const track = { cells: ["dispatch", "work", "deliver", "verify", "decide"].map((id, i) => ({ id, mark: i === 0 ? "done" : i === 1 ? "current" : "future" })), current: "work", dead: null };
  const dvm = { kind: "detail", runId: "run_tabs", note: null, ref: "run_tabs", ask: { kind: null, name: "Tabs", ref: "run_tabs" }, title: "Tabs", subtitle: null, type: "code", lane: "glm-pro", projectName: "shop-api", elapsedMs: 1000, refMs: GEN_MS, health: { terminal: false, word: "progress", tone: "run", progressAgoMs: 1000, heartbeatAgoMs: null, failure: null }, status: model.runStatusOf({ state: "running", stage: "active", liveness: "progress" }), track, notes: { startingAgeMs: null, startingSlow: false, stageUnknown: false }, round: null, rounds: [], problem: null, consult: null, defaultTab: "activity", deliverable: { kind: "none" }, brief: { present: false, entries: [], total: 0, omitted: 0, omittedReason: null, complete: true }, stale: false };
  const panels = [];
  for (const tab of ["activity", "deliverable", "brief"]) {
    const root = region();
    renderSidebar(root, dvm, "en", { tab, filesOpen: false, imageOpen: null, copy: null, eventCopy: null }, [], {}, { setTab() {}, openWorker() {}, closeRun() {}, toggleFiles() {}, toggleImage() {}, copyWorkerRef() {} }, null);
    const panel = byClass(root, "sb-panel")[0];
    assert.ok(panel, tab + ": the tab body renders into the sb-panel");
    panels.push(panel);
  }
  assert.ok(panels.every((panel) => panel.className === "sb-panel"), "the three tabs share the ONE plain container");
  const css = readV2("styles.css");
  assert.ok(!/\.sb-panel\s*\{[^}]*overflow:\s*auto/.test(css), "the tab body is not an independent scroll region");
});

test("V7 the guard's own words: no Animated word, the reduced-motion rule exists, and the seg/tab highlight slides are CSS transitions on transform", () => {
  const css = readV2("styles.css");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  // The seg positions its block per tab.
  for (const tab of ["activity", "deliverable", "brief"]) {
    assert.match(css, new RegExp(`\\.seg\\[data-tab="${tab}"\\][^{]*\\.hl`), `.seg[data-tab=${tab}] positions the block`);
  }
  // No shadows anywhere (the quiet selection uses a border, not an inset shadow) — except the one floating
  // filter menu (236c), the floating "N new events" button (237) and the copy tooltip (313), all drawn with --pop-shadow.
  assert.doesNotMatch(css.replace(/\.wk-ddm \{[^}]*\}/, "").replace(/\.act-new-btn \{[^}]*\}/, "").replace(/\.copy-tip \{[^}]*\}/, ""), /box-shadow|text-shadow|drop-shadow/);
});

// =====================================================================
// X) 236b — THE SHELL AND THE NOW PAGE AFTER THE v4 PROTOTYPE
// =====================================================================
//
// Owner 12-07: no "Needs you" bar or section (the Lead asks in the session when it needs the Owner);
// the Now page is Running / Waiting for the Lead / Just finished / Lanes; every run card is the same two rows
// (AI name · time / title · status); every reviewer of a review is a button; no native scrollbar anywhere.

const ui236 = (over = {}) => ({ legacyOpen: { wait: false }, copy: null, startingOpen: false, run: null, pick: null, brands: {}, ...over, folds: cardsOpen(over.folds) });
const drawNow = async (lang = "en", over = {}, vmOver = undefined) => {
  const root = region();
  const actions = recorder();
  renderMain(root, vmOver ?? await nowVmOf(), lang, ui236(over), actions);
  return { root, actions };
};
const secTitles = (root) => byClass(root, "sec").map((sec) => byTag(sec, "b")[0]?.textContent);
const textOfAll = (nodes) => nodes.map((n) => n.textContent);

test("X1 (236b, 240, 291b) the Now page has its fixed sections in this order — Quota left, Running, Waiting for the Lead (folded), Just finished (folded); no Needs-you section, no jump target", async () => {
  const en = await drawNow("en");
  assert.deepEqual(secTitles(en.root), ["Local lanes", "Working", "Waiting for the Lead", "Just finished"]);
  assert.deepEqual(byClass(en.root, "sec").map((s) => byTag(s, "em")[0].textContent), ["01", "02", "03", "04"]);
  const zh = await drawNow("zh");
  assert.deepEqual(secTitles(zh.root), ["本机车道", "工作中", "等主控处理", "刚结束"]);
  assert.equal(find(en.root, (n) => n.attrs.has("data-section-title") || n.attrs.has("tabindex")).length, 0, "nothing on the page is a landing mark any more");
});

test("X2 (236b, 237b) 'Waiting for the Lead': what has STOPPED, one compact row per task, longest wait first; the folded head carries the oldest wait; a silent run and a task whose review seat is still running are not here", async () => {
  const vm = await nowVmOf();
  assert.ok(vm.wait, "the view model carries the waiting list");
  assert.equal(vm.wait.items.length, 3, "the failed verification and the two failed runs — a task per row, not an item per row");
  const folded = await drawNow("zh");
  const head = byClass(find(folded.root, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0], "sec")[0];
  assert.match(byClass(head, "q-hint")[0].textContent, /^最久已等 \d/, "the folded head names the oldest wait");
  assert.equal(byClass(head, "q-hint")[0].getAttribute("data-dial"), String(vm.wait.sinceMs), "the hint ticks from the oldest wait");
  assert.equal(byClass(head, "sec-x").length, 0, "Owner 12-18: the warning takes the place of 'Show more' (one short head line)");
  const enFolded = await drawNow("en");
  assert.match(byClass(find(enFolded.root, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0], "q-hint")[0].textContent, /^longest wait \d/);
  const { root } = await drawNow("zh", { folds: { "sec:wait": true } });
  const openHead = find(root, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0];
  assert.deepEqual([byClass(openHead, "q-hint").length, byClass(openHead, "sec-x").map((n) => n.textContent)], [0, ["收起"]], "opened: no hint, the close word stays");
  const rows = rowsAfter(root, "等主控处理");
  assert.equal(rows.length, vm.wait.items.length);
  const since = rows.map((row) => Number(byClass(row, "dur")[0].getAttribute("data-dial")));
  assert.deepEqual(since, [...since].sort((a, b) => a - b), "the longest wait (the earliest start) comes first");
  for (const row of rows) {
    assert.equal(byClass(row, "row-title").length, 1, "the task name");
    assert.equal(byClass(row, "rl-st").length, 1, "the status word");
    const square = byClass(row, "sym")[0];
    assert.ok(typeof square.getAttribute("aria-label") === "string" && square.getAttribute("aria-label").length > 0, "the square says its state");
    assert.match(byClass(row, "dur")[0].textContent, /^已等 \d/, "the waiting time (its H:MM format is pinned at its own format test)");
    assert.equal(byClass(row, "seat").length + byClass(row, "copybox").length + byClass(row, "card-fold").length, 0, "no chips, no copy line, no details fold: the row opens the detail");
    assert.ok(!row.textContent.includes("需要你") && !row.textContent.includes("拍板"));
  }
  // The split review's task is Running (its seat is still out); it is not a waiting row, but its card carries the reviewers.
  assert.ok(!rows.some((row) => byClass(row, "row-title")[0].textContent === "Order export"), "a task with a running review seat is not a waiting row");
  const reviewedCard = byClass(root, "card").find((card) => byClass(card, "card-title")[0]?.textContent === "Order export");
  assert.ok(reviewedCard, "it is a Running card");
  assert.equal(byClass(reviewedCard, "stt")[0].textContent, "会审中", "the running seat's stage is the card's status word");
  assert.ok(byClass(reviewedCard, "seat").length >= 1, "its reviewers are chips on the running card");
  // The delivery waiting: orange (the server's decide item hangs on it), "delivered".
  const pay = rows.find((row) => byClass(row, "row-title")[0].textContent === "Refactor payment module");
  assert.equal(byClass(pay, "rl-st")[0].textContent, "交付了");
  assert.equal(byClass(pay, "sym")[0].getAttribute("aria-label"), "等主控处理", "orange stays the decide item's: the same word as everywhere");
  // A failure waits too, in the failure colour; a silent run does not wait (it is going, its card says how long it has been quiet).
  const broke = rows.find((row) => byClass(row, "row-title")[0].textContent === "Broke");
  assert.equal(byClass(broke, "rl-st")[0].textContent, "失败");
  assert.ok(byClass(broke, "sym")[0].className.split(" ").includes("sym-bad"), "a failure is red");
  assert.ok(!rows.some((row) => byClass(row, "row-title")[0].textContent === "Migrate orders table"), "a silent run is not a waiting row");
});

test("X3 (237b) the waiting row stands for one sentence; the detail's Copy for the Lead copies exactly that, reference at the end (the row itself has no copy control)", async () => {
  const vm = await nowVmOf();
  const bodies = await getShop();
  const item = vm.wait.items.find((i) => i.kind === "verification_failed");
  const ask = workers.askOfTask(bodies.attention, bodies.workers.workers, "run_pay", "Refactor payment module");
  assert.deepEqual([ask.kind, ask.name, ask.ref], [item.kind, item.headline, item.ref], "the speaking item of the task, not the first item on the run");
  const quote = views236.askQuote(ask, "zh");
  assert.equal(quote, needQuote(item, "zh"));
  assert.ok(quote.endsWith(item.ref) && quote.startsWith("看一下"), `a sentence, then the reference: ${quote}`);
  const { root } = await drawNow("zh");
  assert.equal(byClass(root, "copybox").length, 0, "the section copies nothing itself: the detail's head does");
});

test("X3b (331b) worker 提问：看板与接口把它当提问（未答复橙色等主控答复、已答复是已答复），不算失败、不在未收尾标记与复制清单里", async () => {
  const questionFact = (over = {}) => ({
    kind: "lead_decision_required", answeredByRunId: null, answeredAt: null, ...over,
  });
  const open = snapRun("run_wq_open", {
    title: "Ask about scope", state: "failed", startedAt: ago(30 * MIN), terminalAt: ago(2 * MIN), terminalSeq: 33,
    failure: { category: "worker_question", code: null },
    workerQuestion: questionFact({ kind: "scope_expansion_required" }),
  });
  const answered = snapRun("run_wq_answered", {
    title: "Ask answered", state: "failed", startedAt: ago(30 * MIN), terminalAt: ago(4 * MIN),
    failure: { category: "worker_question", code: null },
    workerQuestion: questionFact({ answeredByRunId: "run_wq_answer", answeredAt: ago(3 * MIN) }),
  });
  const answer = snapRun("run_wq_answer", {
    title: "Answer round", state: "completed", startedAt: ago(3 * MIN), terminalAt: ago(MIN),
  });
  const realFail = snapRun("run_wq_fail", {
    title: "Real failure", state: "failed", startedAt: ago(30 * MIN), terminalAt: ago(6 * MIN),
    failure: { category: "provider_error", code: "backend_error" },
  });
  const bodies = await chain(snapshotOf({ runs: [open, answered, answer, realFail] }));
  const row = (runId) => bodies.workers.workers.find((entry) => entry.runId === runId);
  assert.deepEqual(row("run_wq_open").workerQuestion, {
    kind: "scope_expansion_required", answeredByRunId: null, answeredAt: null,
  });
  assert.deepEqual(row("run_wq_answered").workerQuestion, {
    kind: "lead_decision_required", answeredByRunId: "run_wq_answer", answeredAt: ago(3 * MIN),
  });
  assert.equal(row("run_wq_fail").workerQuestion, null);

  // 未了结清单仍把提问列为 kind: "question"（prune/preflight 的同一份数据）；看板附件它只作 decide，不作为未收尾失败。
  const openItems = bodies.attention.openFailures;
  const questionItem = openItems.find((item) => item.runIds.includes("run_wq_open"));
  assert.ok(questionItem && questionItem.kind === "question", JSON.stringify(openItems));
  assert.ok(!openItems.some((item) => item.runIds.includes("run_wq_answered")));
  assert.ok(openItems.some((item) => item.runIds.includes("run_wq_fail") && item.kind !== "question"));
  const attached = model.attachmentsOf(bodies.attention);
  assert.deepEqual([attached.get("run_wq_open")?.decide, attached.get("run_wq_open")?.expired], [true, false]);
  assert.deepEqual([attached.get("run_wq_answered")?.decide ?? false, attached.get("run_wq_answered")?.expired ?? false], [false, false]);
  assert.equal(attached.get("run_wq_fail")?.expired, true, "真失败照旧标未收尾");
  // "Since your last visit"：提问行不算 failed。
  const overview = model.buildOverview(
    { overview: bodies.overview, workers: bodies.workers },
    { refMs: GEN_MS, visit: model.visitWindow({ storedMs: GEN_MS - 10 * MIN, nowMs: GEN_MS }) },
  );
  assert.equal(overview.since.failed, 1, "只有真失败进 failed；提问不算");
  assert.equal(overview.since.finished, 1);

  // 没人答复就关了线：中性的"停下来问主控"，不是红色的失败。
  const closed = model.runStatusOf({ state: "failed", stage: "ended", liveness: "terminal", workerQuestion: questionFact() });
  assert.deepEqual([closed.tone, closed.mark, closed.voice], ["idle", "wk.fail.workerQuestion", ["wk.fail.workerQuestion"]]);

  // 平台图的复制清单不列提问。
  const pano = workers.buildPano(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS },
  );
  const rest = pano.rests.find((entry) => entry.key === "shop-api");
  assert.ok(rest, JSON.stringify(pano.rests));
  assert.deepEqual(rest.failures.map((entry) => entry.runIds), [["run_wq_fail"]]);
  assert.equal(rest.unresolved, 1, "未收尾件数也不算提问");
  // 站台图：提问停在主控处理，走过的只有派活与干活；详情与列表的进度同一口径。
  const asked = pano.projects.flatMap((project) => project.tasks).find((task) => task.runId === "run_wq_open");
  assert.deepEqual([asked.mode, asked.station, asked.askedAt, asked.failedAt], ["wait", 5, 2, 0]);
  assert.deepEqual(model.trackFromRow(row("run_wq_open"), true).cells.map((cell) => cell.mark), ["done", "ended", "unknown", "unknown", "current"]);
  assert.deepEqual(model.trackFromRow(row("run_wq_answered"), false).cells.map((cell) => cell.mark), ["done", "ended", "unknown", "unknown", "unknown"]);

  // Now 页：未答复的提问是等待项（橙色），已答复的不在等待项里。
  const vm = workers.nowPage({
    page: "now", project: null, projectName: null, refMs: GEN_MS,
    bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
  }, null);
  const waitItem = vm.wait.items.find((item) => item.kind === "worker_question");
  assert.ok(waitItem, JSON.stringify(vm.wait.items.map((item) => item.kind)));
  assert.deepEqual([waitItem.runIds, waitItem.questionKind, waitItem.handling], [["run_wq_open"], "scope_expansion_required", null]);
  assert.deepEqual([waitItem.face.tone, waitItem.face.mark], ["warn", "wk.question.asked"]);
  assert.ok(!vm.wait.items.some((item) => item.runIds.includes("run_wq_answered")));
  assert.equal(i18n.t("en", "kind.worker_question"), "Worker has a question");
  assert.equal(i18n.t("zh", "kind.worker_question"), "worker 有问题要问");
  assert.equal(i18n.t("en", "wk.question.asked"), "Asked the Lead");
  assert.equal(i18n.t("zh", "wk.question.asked"), "在等主控答复");
  assert.equal(i18n.t("en", "wk.question.answered"), "Question answered");
  assert.equal(i18n.t("zh", "wk.question.answered"), "问题已答复");
  assert.ok(needQuote(waitItem, "en").startsWith('Answer the worker\'s question in "Ask about scope"'), needQuote(waitItem, "en"));
  assert.ok(needQuote(waitItem, "zh").startsWith("回答一下「Ask about scope」里 worker 的问题"), needQuote(waitItem, "zh"));

  const rowOfTitle = (root, title) => find(root, (node) => node.className.split(" ").includes("row")
    && byClass(node, "row-title")[0]?.textContent === title)[0];
  const en = (await drawNow("en", { folds: { "sec:wait": true, "sec:done": true } }, vm)).root;
  const enOpen = rowOfTitle(en, "Ask about scope");
  const enAnswered = rowOfTitle(en, "Ask answered");
  assert.ok(enOpen && enAnswered, "两个提问的行都画出来了");
  assert.equal(byClass(enOpen, "rl-st")[0].textContent, "Asked the Lead");
  assert.ok(byClass(enOpen, "rl-st")[0].className.split(" ").includes("warn"), "未答复提问是橙色");
  assert.ok(byClass(enOpen, "sym")[0].className.split(" ").includes("sym-warn"));
  assert.equal(byClass(enAnswered, "rl-st")[0].textContent, "Question answered");
  assert.ok(!byClass(enAnswered, "rl-st")[0].className.split(" ").includes("warn"), "已答复不再橙色");
  assert.ok(!byClass(enAnswered, "sym")[0].className.split(" ").includes("sym-warn"));
  assert.ok(!byClass(enAnswered, "sym")[0].className.split(" ").includes("sym-bad"), "已答复不是失败色");
  const zh = (await drawNow("zh", { folds: { "sec:wait": true, "sec:done": true } }, vm)).root;
  assert.equal(byClass(rowOfTitle(zh, "Ask about scope"), "rl-st")[0].textContent, "在等主控答复");
  assert.equal(byClass(rowOfTitle(zh, "Ask answered"), "rl-st")[0].textContent, "问题已答复");
});

test("X4b (240b, 240f) the type hat on a going card covers every known type — code / research / test / image / plan review / delivery review; only untyped carries none; outlined, never filled", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapLive("run_hat_code", { title: "Code hat", taskType: "code", laneId: "sol", agentId: "sol", startedAt: ago(5 * MIN) }),
    snapLive("run_hat_research", { title: "Research hat", taskType: "research", laneId: "astra", agentId: "astra", startedAt: ago(6 * MIN) }),
    snapLive("run_hat_test", { title: "Test hat", taskType: "test", laneId: "opus", agentId: "opus", startedAt: ago(7 * MIN) }),
    snapLive("run_hat_image", { title: "Image hat", taskType: "image", laneId: "kimi", agentId: "kimi", startedAt: ago(8 * MIN) }),
    snapLive("run_hat_review", { title: "Review run", taskType: "delivery_review", laneId: "fable", agentId: "fable", startedAt: ago(9 * MIN) }),
    snapLive("run_hat_plan", { title: "Plan run", taskType: "plan_review", laneId: "sonnet", agentId: "sonnet", startedAt: ago(9 * MIN) }),
    snapLive("run_hat_untyped", { title: "Untyped run", taskType: "untyped", laneId: "glm-pro", agentId: "glm-pro", startedAt: ago(10 * MIN) }),
  ] }));
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies }, null);
  const { root } = await drawNow("en", {}, vm);
  const cardOf = (title) => byClass(root, "card").find((card) => byClass(card, "card-title")[0]?.textContent === title);
  const hats = (title) => byClass(cardOf(title), "lane-hat").map((node) => node.textContent);
  assert.deepEqual(hats("Code hat"), ["Coding"]);
  assert.deepEqual(hats("Research hat"), ["Research"]);
  assert.deepEqual(hats("Test hat"), ["Testing"]);
  assert.deepEqual(hats("Image hat"), ["Image"]);
  assert.deepEqual(hats("Review run"), ["Delivery review"], "a delivery review names itself");
  assert.deepEqual(hats("Plan run"), ["Plan review"], "a plan review names itself");
  assert.deepEqual(hats("Untyped run"), [], "an untyped task has no hat (never guessed)");
  const zh = (await drawNow("zh", {}, vm)).root;
  const zhCard = (title) => byClass(zh, "card").find((card) => byClass(card, "card-title")[0]?.textContent === title);
  assert.deepEqual(byClass(zhCard("Code hat"), "lane-hat").map((node) => node.textContent), ["写代码"]);
  assert.deepEqual(byClass(zhCard("Review run"), "lane-hat").map((node) => node.textContent), ["交付会审"]);
  assert.deepEqual(byClass(zhCard("Plan run"), "lane-hat").map((node) => node.textContent), ["方案会审"]);
  const hatRow = byClass(zhCard("Code hat"), "r0-lane")[0];
  assert.deepEqual(hatRow.children.map((node) => node.className.split(" ")[0]), ["lane-name", "lane-hat"], "the hat sits right after the lane name, before the timer");
  // The hat is an outlined block, not a solid fill; it never wraps.
  const cssHat = /\.card \.r0 \.lane-hat\s*\{([^}]*)\}/.exec(readV2("styles.css"))?.[1] ?? "";
  assert.match(cssHat, /border:\s*1px solid var\(--on-accent\)/);
  assert.match(cssHat, /background:\s*none/);
  assert.match(cssHat, /padding:\s*0 7px/);
  assert.match(cssHat, /font:\s*400 12px/);
  assert.match(cssHat, /white-space:\s*nowrap/);
  assert.doesNotMatch(cssHat, /background:\s*var\(--(?:accent|on-accent)\)/, "no solid background");
});

test("X4m (240f, Owner) every going card says what kind of work it is: a speaking review seat wears its own review type, and a review-only card counts its reviewers beside the hat naming the review", async () => {
  // A delivery review seat speaks for a running task: its hat is the seat's own type, never the task's coding.
  const deliveryVm = viewsOf(await chain(multiMemberSnapshot())).now;
  const deliveryEntry = taskEntryOf(deliveryVm, "run_round1");
  const deliveryRoot = (await drawNow("zh", {}, deliveryVm)).root;
  const deliveryCard = byClass(deliveryRoot, "card").find((node) => byClass(node, "card-title")[0]?.textContent === deliveryEntry.card.title);
  assert.ok(deliveryCard, `the Running card is drawn (${deliveryEntry.card.title})`);
  assert.equal(byClass(deliveryCard, "lane-hat")[0].textContent, "交付会审");
  assert.equal(byClass(byClass(deliveryCard, "r0")[0], "lane")[0].textContent, "kimi", "the band still names the representative seat's lane (the wire id; the case is CSS)");
  // A plan review with no work round: "2 reviewers" (the hat already says which review) + the plan-review hat.
  const planBodies = await chain(snapshotOf({
    runs: [
      snapLive("run_plan_a", { title: "Plan review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(20 * MIN) }),
      snapRun("run_plan_b", { title: "Plan review", taskType: "plan_review", laneId: "sol", agentId: "sol", startedAt: ago(20 * MIN), terminalAt: ago(5 * MIN), terminalSeq: 3 }),
    ],
    consults: [snapConsult({ consultId: "review_plan", reviewedRunId: null, createdAt: ago(25 * MIN), seats: [snapSeat("run_plan_a", null), snapSeat("run_plan_b", "PASS")] })],
  }));
  const planRoot = (await drawNow("zh", {}, viewsOf(planBodies).now)).root;
  const planCard = byClass(planRoot, "card").find((node) => byClass(node, "card-title")[0]?.textContent === "Plan review");
  assert.equal(byClass(byClass(planCard, "r0")[0], "lane")[0].textContent, "2 位审查人");
  assert.equal(byClass(planCard, "lane-hat")[0].textContent, "方案会审");
  // One reviewer: the band names that seat's lane, the hat still says it is a plan review.
  const oneBodies = await chain(snapshotOf({
    runs: [snapLive("run_plan_one", { title: "Solo plan", taskType: "plan_review", laneId: "fable", agentId: "fable", startedAt: ago(10 * MIN) })],
    consults: [snapConsult({ consultId: "review_one", reviewedRunId: null, seats: [snapSeat("run_plan_one", null)] })],
  }));
  const oneRoot = (await drawNow("zh", {}, viewsOf(oneBodies).now)).root;
  const oneCard = byClass(oneRoot, "card").find((node) => byClass(node, "card-title")[0]?.textContent === "Solo plan");
  assert.equal(byClass(byClass(oneCard, "r0")[0], "lane")[0].textContent, "fable");
  assert.equal(byClass(oneCard, "lane-hat")[0].textContent, "方案会审");
});

/** 240f: old snapshots where the review seat run lost its taskType (the server derived "code" from the coder role). */
function legacySeatTypeSnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_delivering", { title: "Delivery to review", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a") }) }),
      snapLive("run_seat_legacy", { title: "Legacy seat (delivery)", taskType: "code", laneId: "kimi", agentId: "kimi", startedAt: ago(10 * MIN) }),
      snapLive("run_plan_legacy", { title: "Legacy seat (plan)", taskType: "code", laneId: "opus", agentId: "opus", startedAt: ago(9 * MIN) }),
    ],
    consults: [
      snapConsult({ consultId: "review_legacy", reviewedRunId: "run_delivering", createdAt: ago(15 * MIN), seats: [snapSeat("run_seat_legacy", null)] }),
      snapConsult({ consultId: "review_plan_legacy", reviewedRunId: null, createdAt: ago(15 * MIN), seats: [snapSeat("run_plan_legacy", null)] }),
    ],
  });
}

test("X4p (240f, narrow review) a confirmed review seat whose old run carried no review type wears the consult's own kind — delivery review / plan review", async () => {
  const bodies = await chain(legacySeatTypeSnapshot());
  const now = viewsOf(bodies).now;
  const drawn = await drawNow("zh", {}, now);
  const hatsOf = (runId) => {
    const entry = taskEntryOf(now, runId);
    assert.ok(entry, `fixture: ${runId} has a task`);
    const card = byClass(drawn.root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === (entry.card?.title ?? entry.title));
    assert.ok(card, `fixture: ${runId}'s card is drawn`);
    return byClass(card, "lane-hat").map((node) => node.textContent);
  };
  assert.deepEqual(hatsOf("run_delivering"), ["交付会审"], "a seat of a delivery review is a delivery review, not the role's coding");
  assert.deepEqual(hatsOf("run_plan_legacy"), ["方案会审"], "a seat with no reviewed run is a plan review");
});

test("X4q (240f, narrow review) the History / Workers type filter uses the same derived type as the card: an old plan-review seat is found under Plan review, an old delivery-review seat under Delivery review — never only under Coding", async () => {
  const bodies = await chain(legacySeatTypeSnapshot());
  const ids = (type) => workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), type } }).sequence;
  assert.ok(ids("plan_review").includes("run_plan_legacy"), "the legacy plan-review seat filters as a plan review");
  assert.ok(ids("delivery_review").includes("run_seat_legacy"), "the legacy delivery-review seat filters as a delivery review");
  assert.ok(!ids("code").includes("run_plan_legacy"), "not hidden under Coding (its role-derived type)");
  assert.ok(!ids("code").includes("run_seat_legacy"), "not hidden under Coding (its role-derived type)");
  assert.ok(ids("code").includes("run_delivering"), "the reviewed work run keeps its own work type");
});

/** The Owner's 240b report: round 1 waits for a decision, round 2 is delivered (its commit is in another
 * branch) and a review seat is still running. The whole task must be drawn in Running only. */
function runningSeatSnapshot(seatRunning = true) {
  return snapshotOf({
    runs: [
      snapRun("run_round1", { title: "Two rounds", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(5 * HOUR), settledSeq: 3 }) }),
      snapRun("run_round2", { title: "Two rounds, round 2", lineageRootRunId: "run_round1", parentRunId: "run_round1", startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(3 * HOUR), settledSeq: 4, branches: { landed: false, landedBranch: null, mergedBranch: "integration" } }) }),
      seatRunning
        ? snapLive("run_seat_live", { title: "Review: two rounds", taskType: "delivery_review", laneId: "sonnet", agentId: "sonnet", startedAt: ago(10 * MIN) })
        : snapRun("run_seat_live", { title: "Review: two rounds", taskType: "delivery_review", laneId: "sonnet", agentId: "sonnet", startedAt: ago(10 * MIN), terminalAt: ago(MIN), terminalSeq: 9 }),
    ],
    consults: [snapConsult({ consultId: "review_two_rounds", reviewedRunId: "run_round2", createdAt: ago(15 * MIN), seats: [snapSeat("run_seat_live", seatRunning ? null : "PASS")] })],
  });
}

test("X4c (240b) a task with a running member is Running only — its waiting / handling items stay parked; when the member ends it returns to Being handled", async () => {
  const liveBodies = await chain(runningSeatSnapshot(true));
  const live = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: liveBodies }, null);
  const taskOf = (entry) => entry !== null && entry.runIds.includes("run_round1");
  assert.ok(live.active.entries.some(taskOf), "the task is in Running: its review seat is still out");
  assert.ok(!live.wait.items.some((item) => taskOf(item.entry)), "it is not a Waiting row");
  assert.ok(!live.handling.items.some((item) => taskOf(item.entry)), "it is not a Being-handled row");
  const { root } = await drawNow("en", {}, live);
  const card = byClass(root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === "Two rounds");
  assert.ok(card, "one card for the task");
  assert.equal(byClass(byClass(card, "r0")[0], "lane")[0].textContent, "sonnet", "the gold band names the running seat's lane (the wire id; the case is CSS)");
  assert.equal(byClass(card, "stt")[0].textContent, "In review", "the status word is the running seat's stage");
  assert.equal(byClass(root, "card").filter((node) => byClass(node, "card-title")[0]?.textContent === "Two rounds").length, 1, "one member, one card");
  // The section count and the lane "running" sum agree in this fixture (one running member in the task).
  const laneRunning = liveBodies.overview.lanes.reduce((sum, lane) => sum + lane.running, 0);
  assert.equal(live.active.entries.length, laneRunning, "Running count = the lanes' running sum");

  // The seat ends: no member is running any more → the parked handled item brings the task back to Being handled.
  const endedBodies = await chain(runningSeatSnapshot(false));
  const ended = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: endedBodies }, null);
  assert.ok(!ended.active.entries.some(taskOf), "no longer in Running");
  assert.ok(ended.handling.items.some((item) => taskOf(item.entry)), "back to Being handled");
  assert.ok(!ended.wait.items.some((item) => taskOf(item.entry)), "still not a plain waiting row");
});

/** 240f (sol's fixture): the same delivery reviewed twice — the older session still has a seat out, the newer
 * session has ended. The whole task is Running: "running" is a fact of ALL its members. */
function twoReviewSessionsSnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_twice", { title: "Reviewed twice", deliveryRequested: true, startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(3 * HOUR), settledSeq: 3 }) }),
      snapLive("run_old_seat", { title: "Older session seat", taskType: "delivery_review", laneId: "opus", agentId: "opus", startedAt: ago(20 * MIN) }),
      snapRun("run_new_seat", { title: "Newer session seat", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(10 * MIN), terminalAt: ago(5 * MIN), terminalSeq: 9 }),
    ],
    consults: [
      snapConsult({ consultId: "review_old", reviewedRunId: "run_twice", createdAt: ago(30 * MIN), seats: [snapSeat("run_old_seat", null)] }),
      snapConsult({ consultId: "review_new", reviewedRunId: "run_twice", createdAt: ago(15 * MIN), seats: [snapSeat("run_new_seat", "PASS")] }),
    ],
  });
}

test("X4d (240f) 'running' counts EVERY member: an older review session with a live seat keeps the task in Running although the newest session has ended", async () => {
  const bodies = await chain(twoReviewSessionsSnapshot());
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies }, null);
  const taskOf = (entry) => entry !== null && entry.runIds.includes("run_twice");
  const entry = vm.active.entries.find(taskOf);
  assert.ok(entry, "the task is in Running: the older session's seat is still out");
  assert.equal(entry.kind, "card");
  assert.equal(entry.card.runId, "run_twice");
  assert.equal(vm.active.entries.length, 1, "one task, one card");
  assert.ok(!vm.handling.items.some((item) => taskOf(item.entry)), "not parked in Being handled");
  assert.ok(!vm.wait.items.some((item) => taskOf(item.entry)), "not a waiting row");
  // Section 02's count is that one task; the lanes' own running count is the seat's one run.
  const laneRunning = bodies.overview.lanes.reduce((sum, lane) => sum + lane.running, 0);
  assert.equal(laneRunning, 1, "the fixture's one busy run");
  // The card shows the newest session (display is another matter) but is timed by the ONE running member.
  assert.equal(entry.review.groupId, "shop-api:review_new", "the newest session is what the card displays");
  assert.equal(entry.live?.runId, "run_old_seat", "the live seat of the older session is the running representative");
  assert.equal(entry.sinceMs, Date.parse(ago(20 * MIN)), "the timer counts from the representative's own start");
  // The map draws the same task in review, in the same member's lane.
  const pano = workers.mapPage({ page: "map", project: null, projectName: null, refMs: GEN_MS, bodies });
  const task = pano.projects.flatMap((project) => project.tasks).find((item) => item.runIds.includes("run_twice"));
  assert.ok(task, "the task is on the map");
  assert.equal(task.station, 4);
  assert.equal(task.when.kind, "review");
  assert.equal(task.lane, "opus", "the map's lane is the same running representative's");
  // Drawn: one Running card, in review, in that seat's lane; no work-type hat while the seat speaks.
  const { root } = await drawNow("zh", {}, vm);
  const card = byClass(root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === "Reviewed twice");
  assert.ok(card, "the card is drawn in Running");
  assert.equal(byClass(card, "stt")[0].textContent, "会审中");
  assert.equal(byClass(byClass(card, "r0")[0], "lane")[0].textContent, "opus");
  assert.equal(byClass(card, "tm")[0].getAttribute("data-dial"), String(Date.parse(ago(20 * MIN))), "the band's timer is the representative's");
  assert.deepEqual(byClass(card, "lane-hat").map((node) => node.textContent), ["交付会审"], "the speaking seat's own type hat (a review, not coding)");
});

test("X4e (240f) one representative for the card and the map: a running review seat times the card, leaves the task's own stage track and wears its own type hat; the map reads the same member", async () => {
  const bodies = await chain(runningSeatSnapshot(true));
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies }, null);
  const entry = vm.active.entries.find((item) => item.kind === "card" && item.card.runId === "run_round2");
  assert.ok(entry, "round 2's task is Running");
  assert.equal(entry.live.runId, "run_seat_live", "the latest-started live member speaks");
  assert.equal(entry.sinceMs, Date.parse(ago(10 * MIN)), "from the seat's start, not round 2's (4h ago)");
  const row = (runId) => bodies.workers.workers.find((item) => item.runId === runId);
  const seatTrack = model.trackFromRow(row("run_seat_live"), false);
  const taskTrack = model.trackFromRow(row("run_round2"), false);
  assert.equal(taskTrack.current, "decide", "fixture: the task's own delivered-not-taken track stands at the Lead's turn");
  assert.notEqual(taskTrack.current, seatTrack.current, "fixture: the seat's own stage differs from the task's");
  // 240f (Lead's ruling): while a review seat runs, the five cells stand at 验证 in progress — the platform
  // map's 4th station ("in review"); 主控处理 waits until nothing of the task runs.
  assert.deepEqual(entry.track.cells.map((cell) => [cell.id, cell.mark]), [
    ["dispatch", "done"], ["work", "done"], ["deliver", "done"], ["verify", "current"], ["decide", "future"],
  ], "the five cells stand at verify in progress, exactly where the map draws the task");
  assert.equal(entry.track.current, "verify");
  // The map: the same task, its reviews from the session, its lane from the same representative.
  const pano = workers.mapPage({ page: "map", project: null, projectName: null, refMs: GEN_MS, bodies });
  const task = pano.projects.flatMap((project) => project.tasks).find((item) => item.runIds.includes("run_round1"));
  assert.ok(task);
  assert.equal(task.station, 4, "in review, not at a work stage");
  assert.equal(task.when.kind, "review");
  assert.deepEqual(task.reviewers, { total: 1, in: 0, split: false });
  assert.equal(task.lane, "sonnet", "the map's lane is the running seat's, like the card's");
  // Drawn: the lane and the timer are the representative's; the hat is the seat's own review type; the track's current cell is 验证.
  const { root } = await drawNow("zh", {}, vm);
  const card = byClass(root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === "Two rounds");
  assert.equal(byClass(byClass(card, "r0")[0], "lane")[0].textContent, "sonnet");
  assert.equal(byClass(card, "tm")[0].getAttribute("data-dial"), String(Date.parse(ago(10 * MIN))));
  assert.deepEqual(byClass(card, "lane-hat").map((node) => node.textContent), ["交付会审"], "the seat's own type, not the task's coding");
  const current = byClass(card, "st").find((cell) => cell.className.split(" ").includes("st-current"));
  assert.equal(current?.getAttribute("data-st"), "verify", "the card's current stage is verify in progress, not the seat's 'work'");
  // The seat ends: the same task goes back to the inference's own track — 主控处理 is current again.
  const endedBodies = await chain(runningSeatSnapshot(false));
  const ended = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: endedBodies }, null);
  const stopped = ended.handling.items.find((item) => item.entry !== null && item.entry.runIds.includes("run_round1"))?.entry;
  assert.ok(stopped, "with the seat ended the task waits for the Lead (being handled)");
  assert.deepEqual(stopped.track.cells.map((cell) => [cell.id, cell.mark]), [
    ["dispatch", "done"], ["work", "done"], ["deliver", "done"], ["verify", "done"], ["decide", "current"],
  ], "back to the task's own track: the Lead's turn is current");
  assert.equal(stopped.track.current, "decide");
});

// ===== 240f (sol review): ONE representative derivation, read by both pages =====

/** 240f (sol's must-fix 1): a task with several members — a running continuation, and two review seats started at
 *  the same moment (the larger runId must win the tie). */
function multiMemberSnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_round1", { title: "Many members", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(5 * HOUR), settledSeq: 3 }) }),
      snapRun("run_round2", { title: "Many members, round 2", lineageRootRunId: "run_round1", parentRunId: "run_round1", startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(3 * HOUR), settledSeq: 4 }) }),
      snapLive("run_round3", { title: "Many members, round 3", lineageRootRunId: "run_round1", parentRunId: "run_round2", startedAt: ago(HOUR) }),
      snapLive("run_seat_a", { title: "Seat A", taskType: "delivery_review", laneId: "sol", agentId: "sol", startedAt: ago(10 * MIN) }),
      snapLive("run_seat_b", { title: "Seat B", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(10 * MIN) }),
    ],
    consults: [snapConsult({ consultId: "review_many", reviewedRunId: "run_round2", createdAt: ago(15 * MIN), seats: [snapSeat("run_seat_a", null), snapSeat("run_seat_b", null)] })],
  });
}

/** 240f (sol's must-fix 2a): the API returns only the seats — the accepted work round is two days old and outside
 *  the default range. The delivery-review card must still be drawn by its representative seat. */
function seatsOnlySnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_accept", { title: "Accepted delivery", deliveryRequested: true, startedAt: ago(2 * DAY + HOUR), terminalAt: ago(2 * DAY), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(2 * DAY), acceptance: { status: "accepted", decidedAt: ago(2 * DAY), decidedSeq: 2 } }) }),
      snapLive("run_only_seat", { title: "Review of accepted", taskType: "delivery_review", laneId: "sonnet", agentId: "sonnet", startedAt: ago(10 * MIN) }),
    ],
    consults: [snapConsult({ consultId: "review_only", reviewedRunId: "run_accept", createdAt: ago(15 * MIN), seats: [snapSeat("run_only_seat", null)] })],
  });
}

/** 240f (sol's must-fix 2b): the oldest work round still runs; the newest work round and its review ended. */
function oldWorkRunningSnapshot() {
  return snapshotOf({
    runs: [
      snapLive("run_old_live", { title: "Old round live", taskType: "code", laneId: "opus", agentId: "opus", startedAt: ago(6 * HOUR) }),
      snapRun("run_new_done", { title: "New round done", lineageRootRunId: "run_old_live", parentRunId: "run_old_live", taskType: "code", laneId: "sonnet", agentId: "sonnet", startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("c"), settledAt: ago(2 * HOUR), settledSeq: 5 }) }),
      snapRun("run_seat_done", { title: "Seat done", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(90 * MIN), terminalAt: ago(HOUR), terminalSeq: 6 }),
    ],
    consults: [snapConsult({ consultId: "review_old_new", reviewedRunId: "run_new_done", createdAt: ago(2 * HOUR), seats: [snapSeat("run_seat_done", "PASS")] })],
  });
}

const viewsOf = (bodies, refMs = GEN_MS) => ({
  now: workers.nowPage({ page: "now", project: null, projectName: null, refMs, bodies }, null),
  pano: workers.mapPage({ page: "map", project: null, projectName: null, refMs, bodies }),
});
const taskEntryOf = (vm, runId) => [
  ...vm.active.entries,
  ...(vm.recent?.entries ?? []),
  ...vm.wait.items.map((item) => item.entry),
  ...vm.handling.items.map((item) => item.entry),
].find((entry) => entry !== null && entry !== undefined && entry.runIds.includes(runId)) ?? null;
const panoTaskOf = (pano, runId) => pano.projects.flatMap((project) => project.tasks).find((task) => task.runIds.includes(runId)) ?? null;
/** The facts both pages must agree on, in one shape. */
const agreementOf = (entry, task) => ({
  representative: [entry.facts.representative?.runId ?? null, task.representative],
  lane: [entry.facts.lane, task.lane],
  sinceMs: [entry.facts.sinceMs, task.sinceMs],
  reviewers: [entry.facts.review === null ? null : [entry.facts.review.seatsIn, entry.facts.review.seatsTotal], task.reviewers === null ? null : [task.reviewers.in, task.reviewers.total]],
  split: [entry.facts.split, task.reviewers === null ? null : task.reviewers.split],
});

test("X4f (240f, sol's must-fix 1–2) one derivation for both pages: a review seat behind a running round, seats-only rows, and an old round still running — same representative / lane / stage / timer / counts, also with members reversed and after a poll", async () => {
  const cases = [
    {
      name: "a review seat speaks (a newer work round behind it still runs)",
      snapshot: multiMemberSnapshot, runId: "run_round1", rep: "run_seat_b", lane: "kimi", sinceAgo: 10 * MIN,
      stt: "会审中", stage: "review", station: 4, review: [0, 2],
    },
    {
      name: "only the seats are listed (the accepted work round left the default range)",
      snapshot: seatsOnlySnapshot, runId: "run_only_seat", rep: "run_only_seat", lane: "sonnet", sinceAgo: 10 * MIN,
      stt: "0/1 人已答", stage: "review", station: 4, review: [0, 1],
    },
    {
      name: "the oldest work round runs, the newest work round and its review ended",
      snapshot: oldWorkRunningSnapshot, runId: "run_old_live", rep: "run_old_live", lane: "opus", sinceAgo: 6 * HOUR,
      stt: "干活中", stage: "work", station: 2, review: [1, 1],
    },
  ];
  for (const item of cases) {
    const bodies = await chain(item.snapshot());
    const seen = [];
    const builds = [
      [bodies, GEN_MS, "as published"],
      [{ ...bodies, workers: { ...bodies.workers, workers: [...bodies.workers.workers].reverse() } }, GEN_MS, "members reversed"],
      [bodies, GEN_MS + 5 * MIN, "after a poll"],
    ];
    for (const [bodiesIn, refMs, how] of builds) {
      const { now, pano } = viewsOf(bodiesIn, refMs);
      const entry = taskEntryOf(now, item.runId);
      const task = panoTaskOf(pano, item.runId);
      assert.ok(entry, `${item.name} (${how}): the task has an entry`);
      assert.ok(task, `${item.name} (${how}): the task is on the map`);
      // Drawn first (the behaviour the Owner sees): the band, status, timer and the one current cell.
      const drawn = await drawNow("zh", {}, now);
      const cardTitle = entry.card?.title ?? entry.title;
      const card = byClass(drawn.root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === cardTitle);
      assert.ok(card, `${item.name} (${how}): the card is drawn`);
      assert.equal(byClass(byClass(card, "r0")[0], "lane")[0].textContent, item.lane, `${item.name} (${how}): the band's lane (the wire id; the case is CSS)`);
      assert.equal(byClass(card, "stt")[0].textContent, item.stt, `${item.name} (${how}): the status word`);
      assert.equal(byClass(card, "tm")[0].getAttribute("data-dial"), String(Date.parse(ago(item.sinceAgo))), `${item.name} (${how}): the timer's anchor`);
      assert.deepEqual(byClass(card, "st").filter((cell) => cell.className.split(" ").includes("st-current")).map((cell) => cell.getAttribute("data-st")), [item.stage === "review" ? "verify" : "work"], `${item.name} (${how}): one current cell, the representative's`);
      assert.equal(task.station, item.station, `${item.name} (${how}): the map's station`);
      // Then the one derivation: both pages read the same facts object.
      const facts = entry.facts;
      assert.deepEqual(agreementOf(entry, task), {
        representative: [item.rep, item.rep],
        lane: [item.lane, item.lane],
        sinceMs: [Date.parse(ago(item.sinceAgo)), Date.parse(ago(item.sinceAgo))],
        reviewers: [item.review, item.review],
        split: [false, false],
      }, `${item.name} (${how}): both pages give the same representative, lane, timer, counts and tag`);
      if (item.stage === "review") {
        assert.equal(task.when.kind, "review", `${item.name} (${how}): the map says in review`);
        assert.equal(facts.track.current, "verify", `${item.name} (${how}): the card stands at verify`);
        assert.deepEqual(facts.track.cells.filter((cell) => cell.mark === "current").map((cell) => cell.id), ["verify"], `${item.name} (${how}): ONLY verify is in progress (主控处理 off)`);
      } else {
        assert.deepEqual(facts.status, { kind: "stage", stage: "work" }, `${item.name} (${how}): the status follows the running work round`);
        assert.equal(task.when.kind, "run", `${item.name} (${how}): the map's running words`);
        assert.deepEqual(facts.track.cells.filter((cell) => cell.mark === "current").map((cell) => cell.id), ["work"], `${item.name} (${how}): the running round's own cell`);
      }
      seen.push(JSON.stringify({ rep: facts.representative?.runId, lane: facts.lane, sinceMs: facts.sinceMs, track: facts.track.cells, status: facts.status, split: facts.split }));
    }
    assert.deepEqual(seen, [seen[0], seen[0], seen[0]], `${item.name}: reversed members and a later poll change nothing`);
  }
});

test("X4k (240f, narrow review) an opened card's last line names ONE run: the opened run's project and start — the gold band keeps the representative seat", async () => {
  const bodies = await chain(multiMemberSnapshot());
  const { now } = viewsOf(bodies);
  const entry = taskEntryOf(now, "run_round1");
  const drawn = await drawNow("zh", {}, now);
  const card = byClass(drawn.root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === entry.card.title);
  assert.ok(card, "the multi-member card is drawn");
  // The gold band still names the running review seat (the representative member).
  assert.equal(byClass(byClass(card, "r0")[0], "lane")[0].textContent, "kimi");
  // The opened card's last line belongs to the run the card opens (round 3): its project, its own speed (355: running
  // with nothing reported yet, so the muted dash) and its start, nothing else.
  assert.equal(entry.openId, "run_round3");
  assert.deepEqual(byTag(byClass(card, "card-foot")[0], "dd").map((node) => node.textContent), [entry.card.projectName, "—", i18n.formatWhen(entry.card.startedMs)]);
  assert.match(/\.card-foot dd \{([^}]*)\}/.exec(readV2("styles.css"))[1], /overflow:\s*hidden; text-overflow:\s*ellipsis; white-space:\s*nowrap/, "a long project name is cut, never a second line");
  assert.equal(byTag(byClass(card, "card-foot")[0], "dd")[0].getAttribute("title"), entry.card.projectName, "the whole name is in its title");
});

/** 240f (narrow review): a reviewed work round that was ACCEPTED, with one review seat still out (or ended). */
function acceptedReviewSnapshot(seatRunning = true) {
  return snapshotOf({
    runs: [
      snapRun("run_accepted", { title: "Done and reviewed", deliveryRequested: true, startedAt: ago(3 * HOUR), terminalAt: ago(HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(HOUR), acceptance: { status: "accepted", decidedAt: ago(50 * MIN), decidedSeq: 3 } }) }),
      seatRunning
        ? snapLive("run_review_seat", { title: "Review after accept", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(10 * MIN) })
        : snapRun("run_review_seat", { title: "Review after accept", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(10 * MIN), terminalAt: ago(MIN), terminalSeq: 9 }),
    ],
    consults: [snapConsult({ consultId: "review_after_accept", reviewedRunId: "run_accepted", createdAt: ago(15 * MIN), seats: [snapSeat("run_review_seat", seatRunning ? null : "PASS", { runState: seatRunning ? "running" : "completed" })] })],
  });
}

test("X4l (240f, narrow review) a running review seat keeps the Lead's turn OFF even when the reviewed work round was accepted; when the seat ends the work run's own track returns", async () => {
  const liveBodies = await chain(acceptedReviewSnapshot(true));
  const live = viewsOf(liveBodies);
  const entry = live.now.active.entries.find((item) => item.runIds.includes("run_accepted"));
  assert.ok(entry, "the task is Running while the seat is out");
  assert.deepEqual(marksOf(entry.facts.track), {
    dispatch: "done", work: "done", deliver: "done", verify: "current", decide: "future",
  }, "the seat speaks: 验证 in progress, 主控处理 off (accepted or not)");
  assert.equal(panoTaskOf(live.pano, "run_accepted").station, 4);
  // The seat ends: the work run's own inference returns — accepted ⇒ the Lead's turn is done again.
  const ended = viewsOf(await chain(acceptedReviewSnapshot(false)));
  const endedEntry = ended.now.recent.entries.find((item) => item.runIds.includes("run_accepted"));
  assert.ok(endedEntry, "the task is in Just finished (its work run ended within two hours)");
  assert.deepEqual(marksOf(endedEntry.facts.track), {
    dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "done",
  });
  assert.equal(endedEntry.facts.track.current, null);
});

/** 240f (narrow review): an OLD round still verifying (its reminder already handled by the server — a newer round
 *  exists) and the NEWER round delivered 30 minutes ago with verification PASSED, settled, not taken yet (its own
 *  decision item is not due before 60 minutes). */
function oldPendingNewPassedSnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_old_pending", {
        title: "Two rounds",
        startedAt: ago(6 * HOUR),
        terminalAt: ago(4 * HOUR),
        deliveryRequested: true,
        delivery: snapDelivery({
          commit: COMMIT("a"),
          settledAt: null,
          settledSeq: null,
          settlement: { status: "unsettled", reason: "verification_pending" },
          verification: { status: "pending", reverify: NONE },
        }),
      }),
      snapRun("run_new_passed", {
        title: "Two rounds, round 2",
        lineageRootRunId: "run_old_pending",
        parentRunId: "run_old_pending",
        startedAt: ago(HOUR),
        terminalAt: ago(30 * MIN),
        deliveryRequested: true,
        delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(25 * MIN), settledSeq: 5 }),
      }),
    ],
  });
}

test("X4n (240f, narrow review; 242b round 10) an OLD round's pending-verification reminder never pulls the displayed NEW round back to the verify station — the reminder names the displayed round as its 'newer round', so it does not speak at all: both pages follow the shown round's own status", async () => {
  const bodies = await chain(oldPendingNewPassedSnapshot());
  const { now, pano } = viewsOf(bodies);
  const reminder = bodies.attention.decide.find((item) => item.id === "verification_pending:run_old_pending");
  assert.ok(reminder, "the old round's pending verification is a decide item");
  assert.equal(reminder.handling?.kind, "newer_run", "the server already handed it to the Lead (a newer round exists)");
  // 242b round 10: its "newer round" IS the displayed round, so it is silenced — no Being-handled row; the task is
  // its own finished delivery again.
  assert.equal(now.handling.items.some((item) => item.kind === "verification_pending"), false, "the reminder does not make the task a Being-handled row");
  assert.ok(now.recent.entries.some((entry) => entry.runIds.includes("run_new_passed")), "the task stands in Just finished");
  // The map follows the displayed round's own track: the Lead's station, its delivery words — never the verify
  // station the old reminder would have named.
  const task = panoTaskOf(pano, "run_old_pending");
  assert.equal(task.station, 5, "the map follows the displayed track");
  assert.deepEqual(task.when, { kind: "delivered", agoMs: 30 * MIN }, "and its own delivery");
});

/** 240f (3rd narrow review, Owner's ruling): the old round still verifies (its reminder is already handled — a newer
 *  round exists), and the NEW round delivered 30 minutes ago is ALSO still verifying. No item may move the square. */
function oldPendingNewPendingSnapshot() {
  const verifying = (commit) => snapDelivery({
    commit,
    settledAt: null,
    settledSeq: null,
    settlement: { status: "unsettled", reason: "verification_pending" },
    verification: { status: "pending", reverify: NONE },
  });
  return snapshotOf({
    runs: [
      snapRun("run_old_pending", { title: "Two rounds", startedAt: ago(6 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: verifying(COMMIT("a")) }),
      snapRun("run_new_pending", { title: "Two rounds, round 2", lineageRootRunId: "run_old_pending", parentRunId: "run_old_pending", startedAt: ago(HOUR), terminalAt: ago(30 * MIN), deliveryRequested: true, delivery: verifying(COMMIT("b")) }),
    ],
  });
}

/** 240f (4th narrow review): the old round is still waiting for the Lead (its pending-verification reminder has no
 *  successor it can hand itself to — the newer round ended without an Owner item), and the NEW round ended 30 minutes
 *  ago with a delivery record but no commit: its own track stands at 交付. */
function oldPendingNewUnpackagedSnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_old_wait", { title: "Two rounds", startedAt: ago(6 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: null, settledSeq: null, settlement: { status: "unsettled", reason: "verification_pending" }, verification: { status: "pending", reverify: NONE } }) }),
      snapRun("run_new_unpackaged", { title: "Two rounds, round 2", lineageRootRunId: "run_old_wait", parentRunId: "run_old_wait", startedAt: ago(3 * HOUR), terminalAt: ago(30 * MIN), deliveryRequested: true, delivery: snapDelivery({ commit: null, changedCount: 0, settledAt: null, settledSeq: null, settlement: { status: "unsettled", reason: null }, verification: { status: "none", reverify: NONE } }) }),
    ],
  });
}

/** 240f: a delivery that passed and settled 15 minutes ago, nobody has taken it — no item is due before 60 minutes. */
function freshDeliverySnapshot() {
  return snapshotOf({ runs: [snapRun("run_fresh", { title: "Not taken yet", deliveryRequested: true, startedAt: ago(2 * HOUR), terminalAt: ago(20 * MIN), delivery: snapDelivery({ commit: COMMIT("c"), settledAt: ago(15 * MIN), settledSeq: 3 }) })] });
}

test("X4o (240f, Owner) ONE station rule, table-driven: the map's station is always the displayed track's current cell — a Lead item only colours and words it, for ITS OWN round's kind", async () => {
  const failedBodies = () => chain(snapshotOf({ runs: [
    snapRun("run_verify_failed", { title: "Failed verification", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("d"), settledAt: ago(4 * HOUR), verification: { status: "failed", reverify: NONE } }) }),
  ] }));
  const runningPendingBodies = () => chain(snapshotOf({ runs: [snapLive("run_running_pending", {
    title: "Running with a pending verification", taskType: "code", laneId: "sol", agentId: "sol", startedAt: ago(5 * MIN),
    delivery: snapDelivery({ verification: { status: "pending", reverify: NONE }, settlement: { status: "unsettled", reason: "verification_pending" }, settledAt: null, settledSeq: null }),
  })] }));
  const planReviewBodies = () => chain(snapshotOf({
    runs: [
      snapLive("run_plan_a", { title: "Plan review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(20 * MIN) }),
      snapRun("run_plan_b", { title: "Plan review", taskType: "plan_review", laneId: "sol", agentId: "sol", startedAt: ago(20 * MIN), terminalAt: ago(5 * MIN), terminalSeq: 3 }),
    ],
    consults: [snapConsult({ consultId: "review_plan", reviewedRunId: null, createdAt: ago(25 * MIN), seats: [snapSeat("run_plan_a", null), snapSeat("run_plan_b", "PASS")] })],
  }));
  const bareFailureBodies = () => chain(snapshotOf({ runs: [
    snapRun("run_fail_item", { title: "Broke", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
  ] }));
  const cases = [
    {
      name: "sol's 4th-review fixture: the old round's reminder still waits (another round's item), the displayed new round stands at 交付",
      runId: "run_old_wait",
      bodies: () => chain(oldPendingNewUnpackagedSnapshot()),
      station: 3,
      mode: "wait",
      when: { kind: "wait", sinceMs: Date.parse(ago(4 * HOUR)) },
    },
    {
      name: "old pending reminder (handled by the displayed round, so silenced — 242b round 10) + the displayed new round still verifying",
      runId: "run_old_pending",
      bodies: () => chain(oldPendingNewPendingSnapshot()),
      station: 4,
      mode: "run",
      when: { kind: "stage", stage: "verify" },
    },
    {
      name: "X4n: old pending reminder (silenced — 242b round 10) + displayed new round already passed",
      runId: "run_old_pending",
      bodies: () => chain(oldPendingNewPassedSnapshot()),
      station: 5,
      mode: "fresh",
      when: { kind: "delivered", agoMs: 30 * MIN },
    },
    { name: "X4j pending: the displayed round is verifying (its own reminder)", runId: "run_verify", bodies: () => chain(verificationOnlySnapshot()), station: 4, mode: "run", when: { kind: "stage", stage: "verify" } },
    { name: "X4j passed: the displayed round waits for the Lead (its own item)", runId: "run_verify", bodies: () => chain(verificationOnlySnapshot({ status: "passed" })), station: 5, mode: "wait", when: { kind: "wait", sinceMs: Date.parse(ago(4 * HOUR)) } },
    { name: "a review seat speaks", runId: "run_round1", bodies: () => chain(multiMemberSnapshot()), station: 4, mode: "run", when: { kind: "review", in: 0, total: 2 } },
    { name: "a work round is running (pending verification does not light 验证)", runId: "run_running_pending", bodies: runningPendingBodies, station: 2, mode: "run", when: { kind: "run", sinceMs: Date.parse(ago(5 * MIN)) } },
    { name: "verification failed, waiting for the Lead", runId: "run_verify_failed", bodies: failedBodies, station: 5, mode: "wait", when: { kind: "wait", sinceMs: Date.parse(ago(4 * HOUR)) } },
    { name: "a plan review with no work round still stands at the work station", runId: "run_plan_a", bodies: planReviewBodies, station: 2, mode: "run", when: { kind: "review", in: 1, total: 2 } },
    { name: "a delivery nobody has taken stands neutral at the Lead's station", runId: "run_fresh", bodies: () => chain(freshDeliverySnapshot()), station: 5, mode: "fresh", when: { kind: "delivered", agoMs: 20 * MIN } },
    { name: "no current cell but an item hangs on it: the endpoint writing (the Lead's station)", runId: "run_fail_item", bodies: bareFailureBodies, station: 5, mode: "bad", when: { kind: "failed", why: { category: "provider_error", code: "backend_error" } } },
    { name: "accepted (no current cell: not drawn, same as the Now page's empty current cell)", runId: "run_accepted", bodies: () => chain(acceptedReviewSnapshot(false)), station: null, mode: null, when: null },
  ];
  for (const item of cases) {
    const { now, pano } = viewsOf(await item.bodies());
    const entry = taskEntryOf(now, item.runId);
    assert.ok(entry, `${item.name}: the task has a Now entry`);
    const track = entry.facts.track;
    const trackStation = track === null || track.current === null ? null : ["dispatch", "work", "deliver", "verify", "decide"].indexOf(track.current) + 1;
    const task = panoTaskOf(pano, item.runId);
    // With a current cell the station IS that cell; without one the map keeps its endpoint writing (the table's value).
    const expected = trackStation ?? item.station;
    if (trackStation !== null) assert.equal(trackStation, item.station, `${item.name}: the table records the track's current cell`);
    assert.equal(task === null ? null : task.station, expected, `${item.name}: the map's station (track cell, or the endpoint writing)`);
    assert.equal(task === null ? null : task.mode, item.mode, `${item.name}: the item only colours it`);
    assert.deepEqual(task === null ? null : task.when, item.when, `${item.name}: and words it`);
    if (expected === null) assert.equal(task, null, `${item.name}: no station ⇒ no map task, exactly like the Now track`);
  }
});

/** 240f (sol's must-fix 3): two review sessions on one delivery — the older split (PASS / FIX_FIRST), the newer one
 *  either unanimous or split too. Both pages must take the split tag and the head count from the SHOWN session. */
function twoSessionsSnapshot({ newSplit = false } = {}) {
  const runs = [
    snapRun("run_twice", { title: "Reviewed twice", deliveryRequested: true, startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(3 * HOUR), settledSeq: 3 }) }),
    snapRun("run_old_s1", { title: "Old seat one", taskType: "delivery_review", laneId: "sol", agentId: "sol", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), terminalSeq: 5 }),
    snapRun("run_old_s2", { title: "Old seat two", taskType: "delivery_review", laneId: "astra", agentId: "astra", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), terminalSeq: 6 }),
    snapRun("run_new_s1", { title: "New seat one", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(2 * HOUR), terminalAt: ago(90 * MIN), terminalSeq: 7 }),
  ];
  if (newSplit) runs.push(snapRun("run_new_s2", { title: "New seat two", taskType: "delivery_review", laneId: "opus", agentId: "opus", startedAt: ago(2 * HOUR), terminalAt: ago(85 * MIN), terminalSeq: 8 }));
  return snapshotOf({
    runs,
    consults: [
      snapConsult({ consultId: "review_old", reviewedRunId: "run_twice", createdAt: ago(4 * HOUR), seats: [snapSeat("run_old_s1", "PASS"), snapSeat("run_old_s2", "FIX_FIRST")] }),
      snapConsult({
        consultId: "review_new", reviewedRunId: "run_twice", createdAt: ago(2 * HOUR),
        seats: newSplit ? [snapSeat("run_new_s1", "PASS"), snapSeat("run_new_s2", "FIX_FIRST")] : [snapSeat("run_new_s1", "PASS")],
      }),
    ],
  });
}

test("X4g (240f, sol's must-fix 3) the split tag and the head count are the shown session's own — never the old session's item", async () => {
  for (const newSplit of [false, true]) {
    const bodies = await chain(twoSessionsSnapshot({ newSplit }));
    const { now, pano } = viewsOf(bodies);
    const entry = taskEntryOf(now, "run_twice");
    const task = panoTaskOf(pano, "run_twice");
    assert.ok(entry && task, "the task is drawn on both pages");
    // The old session's split is still its OWN server item — it just must not label the new session.
    assert.ok(bodies.attention.decide.some((item) => item.id === "consult_split:shop-api:review_old"), "the old session's item exists");
    // Now page's waiting row: the status word is the shown session's split fact, its words the shown session's count.
    const drawn = await drawNow("zh", { folds: { "sec:wait": true } }, now);
    const row = byClass(drawn.root, "row").find((node) => String(node.getAttribute("data-fk") ?? "").startsWith("need:consult_split:"));
    assert.ok(row, "the task's waiting row");
    assert.equal(byClass(row, "rl-st")[0].textContent, newSplit ? "审查意见不一" : "交付了", "the row's status word is the shown session's");
    assert.match(byClass(row, "rl2")[0].textContent, newSplit ? /2\/2 人已答/ : /1\/1 人已答/, "the row counts the shown session");
    // The map: the same session's tag (drawn as a small label) and count.
    const mapRoot = region();
    views236.renderMain(mapRoot, pano, "en", ui236({ pzOpen: { "shop-api": true } }), recorder());
    const drawnTask = find(mapRoot, (node) => node.getAttribute("data-fk") === `pz:${task.runId}`)[0];
    assert.ok(drawnTask, "the map draws the task");
    assert.deepEqual(byTag(byClass(drawnTask, "pz-tags")[0], "i").map((tag) => tag.textContent), newSplit ? ["2 reviewers", "Reviewers disagree"] : ["1 reviewer"], "the map tags the shown session");
    // Both read the one derivation; the shown session is the newest one.
    const shown = entry.facts.review;
    assert.equal(shown.groupId, "shop-api:review_new", "the newest session is the one shown");
    assert.equal(shown.verdictsDiffer, newSplit, "its own verdicts decide the split");
    assert.deepEqual(agreementOf(entry, task), {
      representative: [entry.facts.representative?.runId, entry.facts.representative?.runId],
      lane: [entry.facts.lane, entry.facts.lane],
      sinceMs: [entry.facts.sinceMs, entry.facts.sinceMs],
      reviewers: [newSplit ? [2, 2] : [1, 1], newSplit ? [2, 2] : [1, 1]],
      split: [newSplit, newSplit],
    }, `both pages take the same session's head count and split (newSplit=${newSplit})`);
  }
});

/** 240f (sol's must-fix 4): the older round waits for a decision; the newer round ended days ago with its
 *  verification still pending — that round must still have a row of its own to find. */
function stuckVerificationSnapshot() {
  return snapshotOf({
    runs: [
      snapRun("run_old", { title: "Stuck delivery", deliveryRequested: true, startedAt: ago(5 * DAY + HOUR), terminalAt: ago(5 * DAY), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(5 * DAY) }) }),
      snapRun("run_new", { title: "Stuck delivery, round 2", lineageRootRunId: "run_old", parentRunId: "run_old", deliveryRequested: true, startedAt: ago(4 * DAY + HOUR), terminalAt: ago(4 * DAY), delivery: snapDelivery({ commit: COMMIT("b"), settledAt: null, settlement: { status: "unsettled", reason: "verification_pending" }, verification: { status: "pending", reverify: NONE } }) }),
    ],
  });
}

test("X4h (240f, sol's must-fix 4) a newer round whose verification never settles keeps a findable row: round tag, '验证中' and its wait", async () => {
  const bodies = await chain(stuckVerificationSnapshot());
  const now = viewsOf(bodies).now;
  const item = now.wait.items.find((entry) => entry.kind === "verification_pending");
  assert.ok(item, "the stuck verification is a decide item, so the round stays listed");
  assert.equal(item.entry?.rounds, 2, "the task's round count");
  assert.equal(item.sinceMs, Date.parse(ago(4 * DAY)), "the wait counts from the round's end");
  const drawn = await drawNow("zh", { folds: { "sec:wait": true } }, now);
  const row = byClass(drawn.root, "row").find((node) => node.getAttribute("data-fk") === "need:verification_pending:run_new");
  assert.ok(row, "one row names the newer round");
  assert.equal(byClass(row, "round-tag")[0].textContent, "第 2 轮");
  assert.equal(byClass(row, "rl-st")[0].textContent, "验证中");
  const dial = byClass(row, "dur")[0];
  assert.equal(dial.getAttribute("data-dial"), String(Date.parse(ago(4 * DAY))), "the wait is anchored at the round's end");
  assert.match(dial.textContent, /^已等 \S/, "the row carries the wait time (the app's ticker keeps it current)");
  // The older round's handling fact is untouched (the newer round exists) — the task is drawn once, for the new round.
  const older = bodies.attention.decide.find((entry) => entry.id === "awaiting_decision:run_old");
  assert.equal(older?.handling?.kind, "newer_run");
});

/** 240f (narrow review): one delivered run, its verification either still pending or already passed. */
function verificationOnlySnapshot({ status = "pending" } = {}) {
  return snapshotOf({
    runs: [snapRun("run_verify", {
      title: "Verifying delivery",
      deliveryRequested: true,
      startedAt: ago(5 * HOUR),
      terminalAt: ago(4 * HOUR),
      delivery: snapDelivery({
        commit: COMMIT("b"),
        settledAt: status === "pending" ? null : ago(4 * HOUR),
        settlement: status === "pending"
          ? { status: "unsettled", reason: "verification_pending" }
          : { status: "settled", reason: "delivery_settled" },
        verification: { status, reverify: NONE },
      }),
    })],
  });
}

test("X4j (240f, narrow review) a verification with no result never advances the stage: the reminder keeps both pages at 验证; with a result the Lead's turn comes back", async () => {
  // Pending: the verification_pending item asks the Lead, but it is a reminder — the track and the map stay at 验证.
  const pendingBodies = await chain(verificationOnlySnapshot());
  const pending = viewsOf(pendingBodies);
  const pendingItem = pending.now.wait.items.find((entry) => entry.kind === "verification_pending");
  assert.ok(pendingItem, "the pending verification is a decide item (the reminder)");
  assert.deepEqual(marksOf(pendingItem.entry.facts.track), {
    dispatch: "done", work: "done", deliver: "done", verify: "current", decide: "unknown",
  }, "no result: 验证 in progress, 主控处理 off");
  assert.equal(pendingItem.entry.facts.track.current, "verify");
  const pendingTask = panoTaskOf(pending.pano, "run_verify");
  assert.equal(pendingTask.station, 4, "the map stays at the verify station");
  assert.deepEqual(pendingTask.when, { kind: "stage", stage: "verify" });
  // The detail's track reads the same inference (the sidebar's trackFromBody uses the same function).
  const pendingRow = pendingBodies.workers.workers.find((row) => row.runId === "run_verify");
  assert.equal(model.trackFromRow(pendingRow, true).current, "verify", "the row's track with the attached reminder is still at verify");

  // With a result (passed, settled, awaiting a decision): the usual rules take over — the Lead's turn.
  const passedBodies = await chain(verificationOnlySnapshot({ status: "passed" }));
  const passed = viewsOf(passedBodies);
  const passedItem = passed.now.wait.items.find((entry) => entry.kind === "awaiting_decision");
  assert.ok(passedItem, "the settled delivery waits for the Lead");
  assert.deepEqual(marksOf(passedItem.entry.facts.track), {
    dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "current",
  }, "a result: 验证 done, 主控处理 now");
  const passedTask = panoTaskOf(passed.pano, "run_verify");
  assert.equal(passedTask.station, 5);
});


test("X4 (236b) a run card is two rows: row 0 gold band with the AI's name and the timer, row 1 square + task name + status word; then the track (stages named, the last one 'Lead's turn') or the reviewers", async () => {
  const vm = await nowVmOf();
  const { root, actions } = await drawNow("zh");
  const cards = byClass(root, "card").filter((card) => find(card, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("card:")).length > 0);
  assert.equal(cards.length, vm.active.entries.length + vm.starting.cards.length);
  for (const card of cards) {
    assert.deepEqual(card.children.slice(0, 2).map((node) => [node.className, node.children[0].className]), [["card-fold", "r0"], ["card-main", "r1"]], "the gold band, then title and status");
    const r0 = byClass(card, "r0")[0];
    assert.deepEqual(r0.children.map((c) => c.className.split(" ")[0]), ["r0-lane", "tm"], "name (and its hat) left, timer right");
    const laneRow = byClass(r0, "r0-lane")[0];
    assert.equal(byClass(laneRow, "lane").length, 1, "the lane name");
    assert.deepEqual(byClass(r0, "tm").length, 1);
    assert.match(byClass(r0, "tm")[0].textContent, /^已运行 \S/, "the timer keeps its prefix (its format is D1's)");
    const r1 = byClass(card, "r1")[0];
    assert.deepEqual(r1.children.map((c) => c.className.split(" ")[0]), ["sym", "card-title", "stt"], "square, title, status word");
    assert.ok(r1.children[0].getAttribute("aria-label")?.length > 0, "the square still speaks");
    assert.equal(byClass(card, "stlab").length, 0, "the status word moved up to row 1");
    assert.equal(byClass(card, "alert").length, 0);
  }
  // The solo cards carry the five named stages; the last is the Lead's turn, never 拍板.
  const solo = cards.find((card) => byClass(card, "stages").length > 0);
  assert.deepEqual(textOfAll(byClass(solo, "st-name")), ["派活", "干活", "交付", "验证", "主控处理"]);
  const enSolo = byClass((await drawNow("en")).root, "stages")[0];
  assert.deepEqual(textOfAll(byClass(enSolo, "st-name")), ["Dispatch", "Work", "Deliver", "Verify", "Lead's turn"]);
  // The status words (right side of row 1): working / HH:MM quiet / in review (the running seat).
  const bySTitle = (title) => cards.find((card) => byClass(card, "card-title")[0].textContent === title);
  assert.equal(byClass(bySTitle("Refactor payment module"), "stt")[0].textContent, "干活中");
  assert.equal(byClass(bySTitle("Migrate orders table"), "stt")[0].textContent, "没动静 00:40", "240f: the one clock, no seconds");
  assert.equal(byClass(bySTitle("Order export"), "stt")[0].textContent, "会审中", "a running review seat's stage is the status word");
  // The type hat says what the representative is doing: a running review seat wears its own type (240f, Owner),
  // a running work round keeps the task's own type hat.
  assert.deepEqual(byClass(bySTitle("Refactor payment module"), "lane-hat").map((n) => n.textContent), ["写代码"]);
  assert.deepEqual(byClass(bySTitle("Order export"), "lane-hat").map((n) => n.textContent), ["交付会审"], "240f: the speaking review seat's own type");
  // (A delivered task whose reviewers are still out, and a plan review, are drawn in ownerDashboardV2Pano.test.js.)
  void actions;
});

test("X5 (236b, 237b) every reviewer is a button that opens THAT reviewer's run; the running card draws them as chips (waiting rows count them in words); the words are plain (通过 / 通过·有意见 / 建议先改 / 还没答)", async () => {
  const vm = await nowVmOf();
  const reviewed = vm.active.entries.find((entry) => entry.runIds.includes("run_rev"));
  const group = { cards: reviewed.review.cards };
  const { root, actions } = await drawNow("zh", { folds: { "sec:wait": true } });
  assert.ok(!rowsAfter(root, "等主控处理").some((node) => byClass(node, "row-title")[0].textContent === "Order export"), "the running review task is not a waiting row");
  const runningCard = byClass(root, "card").find((card) => byClass(card, "card-title")[0]?.textContent === "Order export");
  assert.ok(byClass(runningCard, "seat").length >= 1, "the running card draws the reviewers as buttons");
  // The reviewer component itself (the running review's row card uses it): a button per reviewer, its own run.
  const seats = byTag(views236.seatsNode(group.cards.map((card) => ({ runId: card.runId, lane: card.lane, q1: card.q1, ended: card.outcome !== null })), "zh", actions), "button");
  assert.equal(seats.length, group.cards.length);
  assert.ok(seats.every((seat) => seat.getAttribute("type") === "button"), "a seat is a real button");
  assert.deepEqual(seats.map((seat) => seat.textContent), group.cards.map((c, i) => `${c.lane}${["建议先改", "还没答", "通过"][i]}`), "the lane keeps its wire id (the upper case is CSS)");
  assert.equal(new Set(seats.map((s) => s.getAttribute("data-fk"))).size, seats.length, "each button has its own focus key");
  seats.forEach((seat, i) => {
    seat.click();
    assert.deepEqual(actions.calls.pop(), ["openRun", group.cards[i].runId], `seat ${i} opens its own run`);
  });
  for (const [q1, word] of [["PASS", "通过"], ["PASS_WITH_NOTES", "通过·有意见"], ["FIX_FIRST", "建议先改"], [null, "还没答"]]) {
    const node = views236.seatsNode([{ runId: "run_x", lane: "opus", q1 }], "zh", actions);
    assert.equal(byClass(node, "lane-name")[0].textContent + word, byTag(node, "button")[0].textContent, `the word for ${q1}`);
  }
});

/** The waiting section's rows and the finished section's rows, found by the section header that precedes them. */
const rowsAfter = (root, title) => {
  const sec = byClass(root, "sec").find((s) => byTag(s, "b")[0]?.textContent === title);
  assert.ok(sec, `the ${title} section`);
  // 291b: a folding section is h2 > button > .sec; the rows are the h2's next sibling's.
  const holder = sec.parentNode.tag === "button" ? sec.parentNode.parentNode : sec;
  const next = holder.parentNode.children[holder.parentNode.children.indexOf(holder) + 1];
  return next === undefined ? [] : byClass(next, "row");
};

test("X34 (237b, 291b) 'Waiting for the Lead' is compact rows — the same two-line component as 'Just finished' — square, title, the item's status word at line 1's right, the waiting time and the reviewers counted in words on line 2; no gold band, no seat chips, no copy fold", async () => {
  const vm = await nowVmOf();
  const { root, actions } = await drawNow("zh", { folds: { "sec:wait": true, "sec:done": true } });
  assert.equal(byClass(root, "wcard").length, 0, "the wide waiting cards are gone");
  assert.equal(byClass(root, "copybox").length, 0, "the copy line is gone from the section");
  const waitRows = rowsAfter(root, "等主控处理");
  assert.equal(waitRows.length, Math.min(5, vm.wait.items.length), "one compact row per waiting task");
  for (const row of waitRows) {
    assert.equal(row.tag, "button");
    assert.ok(row.className.split(" ").includes("row"));
    assert.equal(row.children[0].className.split(" ").includes("sym"), true, "the square");
    assert.equal(byClass(row, "row-title").length, 1, "the title on line 1");
    assert.equal(byClass(row, "rl-st").length, 1, "the status word at line 1's right");
    assert.equal(byClass(row, "rl2").length, 1, "the lane and the words on line 2");
  }
  const waiting = waitRows.find((row) => byClass(row, "row-title")[0].textContent === "Refactor payment module");
  assert.ok(waiting, "the failed verification's task");
  assert.match(byClass(waiting, "rl-st")[0].textContent, /交付了/, "the item that speaks is the delivered-but-failed verification");
  assert.match(byClass(waiting, "rl2")[0].textContent, /已等 \d/, "the waiting time, with its prefix");
  assert.equal(byClass(waiting, "seat").length, 0);
  assert.ok(byClass(waiting, "sym")[0].className.split(" ").includes("sym-warn"), "a decide item is orange");
  assert.ok(byClass(waiting, "rl-st")[0].className.split(" ").includes("warn"), "and the status word with it");
  const broke = waitRows.find((row) => byClass(row, "row-title")[0].textContent === "Broke");
  assert.ok(byClass(broke, "sym")[0].className.split(" ").includes("sym-bad"), "a failure is red");
  assert.equal(byClass(broke, "rl-st")[0].textContent, "失败");
  waiting.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_pay"], "the row opens the detail");
  // The same component: the class shape of a waiting row and a finished row is the same.
  const recentRows = rowsAfter(root, "刚结束");
  assert.ok(recentRows.length > 0);
  const shape = (row) => row.children.map((child) => child.className.split(" ")[0]).join("|");
  assert.deepEqual([...new Set([...waitRows, ...recentRows].map(shape))], ["sym|rl|rl"], "one row component, the same parts");
});

test("X36 (237b) 'Waiting for the Lead' shows five tasks and folds the rest in place behind a button; the fold stays open over a poll, and the header keeps the whole count", async () => {
  const runs = [];
  for (let i = 0; i < 6; i += 1) runs.push(snapRun(`run_w${i}`, { title: `Waited ${i}`, state: "failed", startedAt: ago((6 - i) * HOUR), terminalAt: ago((6 - i) * HOUR - MIN), failure: { category: "provider_error", code: "backend_error" } }));
  const bodies = await chain(snapshotOf({ runs }));
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null);
  assert.equal(vm.wait.items.length, 6);
  const { root, actions } = await drawNow("zh", { folds: { "sec:wait": true } }, vm);
  assert.equal(rowsAfter(root, "等主控处理").length, 5, "five waiting rows");
  const moreWait = find(root, (n) => n.getAttribute("data-fk") === "more:wait")[0];
  assert.ok(moreWait, "a fold under the fifth row");
  assert.equal(moreWait.textContent.includes("还有 1 件") && moreWait.textContent.includes("展开"), true, "the waiting fold says how many and what it does");
  assert.equal(moreWait.getAttribute("aria-expanded"), "false");
  moreWait.click();
  assert.deepEqual(actions.calls.pop(), ["toggleMore", "wait"], "the fold is a button of the page");
  const open = await drawNow("zh", { moreOpen: { wait: true }, folds: { "sec:wait": true } }, vm);
  assert.equal(rowsAfter(open.root, "等主控处理").length, 6, "opened, every waiting task is drawn");
  const lessWait = find(open.root, (n) => n.getAttribute("data-fk") === "more:wait")[0];
  assert.equal(lessWait.textContent.includes("收起"), true, "the same place now says 'show less'");
  assert.equal(lessWait.getAttribute("aria-expanded"), "true");
  const waitSec = byClass(open.root, "sec").find((sec) => byTag(sec, "b")[0]?.textContent === "等主控处理");
  assert.equal(byClass(waitSec, "sec-n")[0].textContent, "6", "the header still counts every task");
  // Exactly five: no button at all.
  const five = await chain(snapshotOf({ runs: runs.slice(0, 5) }));
  const fiveVm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: five.overview, workers: five.workers, attention: five.attention } }, null);
  assert.equal(fiveVm.wait.items.length, 5);
  const fiveRoot = (await drawNow("zh", { folds: { "sec:wait": true } }, fiveVm)).root;
  assert.equal(find(fiveRoot, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("more:")).length, 0, "five is not more");
});

test("X37 (237b) the seven-day-old leftovers stay folded at the end of the section, after the 'more' button", async () => {
  const runs = [];
  for (let i = 0; i < 6; i += 1) runs.push(snapRun(`run_w${i}`, { title: `Waited ${i}`, state: "failed", startedAt: ago((6 - i) * HOUR), terminalAt: ago((6 - i) * HOUR - MIN), failure: { category: "provider_error", code: "backend_error" } }));
  runs.push(snapRun("run_oldw", { title: "Old wait", deliveryRequested: true, startedAt: ago(8 * DAY + HOUR), terminalAt: ago(8 * DAY), delivery: snapDelivery({ commit: COMMIT("o"), settledAt: ago(8 * DAY) }) }));
  const bodies = await chain(snapshotOf({ runs }));
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null);
  assert.equal(vm.wait.items.length, 6);
  assert.equal(vm.wait.legacy.length, 1);
  assert.equal(vm.wait.total, 7);
  const { root } = await drawNow("zh", { folds: { "sec:wait": true } }, vm);
  const parts = root.children.map((child) => child.className.split(" ")[0]);
  assert.equal(parts[parts.indexOf("row-more") + 1], "legacy", "the leftover fold comes after the 'more' button");
  assert.equal(byClass(root, "legacy")[0].textContent.includes("遗留"), true, "and it is still a fold of its own");
});

test("X6 (236b) the Need-you bar is gone: no export, no region, no style, no quiet flag — the selected tab is always the solid block", () => {
  assert.equal(views236.renderAlertBar, undefined);
  const html = readV2("index.html");
  assert.doesNotMatch(html, /id="alert"|alertbar/);
  const css = readV2("styles.css");
  assert.doesNotMatch(css, /\.alert\b|\.alertbar|data-quiet|alert-/);
  for (const name of ["app.js", "views.js", "model.js", "workers.js"]) assert.doesNotMatch(readV2(name), /renderAlertBar|alertEl|data-quiet|topbarCounts|needsYou/, `${name}: nothing of the bar is left`);
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{[^}]*background:\s*var\(--accent\)/s);
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{[^}]*color:\s*var\(--on-accent\)/s);
});

test("X7 (236b) no 'Needs you' / 拍板 / 'awaiting your decision' anywhere on the site, in either language — in the string tables and in the code's own words", () => {
  const banned = /需要你|拍板|awaiting your decision|needs? you\b|waiting for your call|your call/i;
  for (const lang of ["en", "zh"]) for (const [key, value] of Object.entries(i18n.STRINGS[lang])) assert.doesNotMatch(value, banned, `${lang} ${key}: ${value}`);
  for (const name of ["app.js", "views.js", "model.js", "workers.js", "workersview.js", "sidebarview.js", "detail.js", "index.html"]) {
    const code = readV2(name).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    assert.doesNotMatch(code, /需要你|拍板|awaiting your decision|Needs you|alert\.(decide|trouble)|at\.needsYou|top\.needsYou/, `${name}`);
  }
});

test("X8 (236b) the white words: AI / reviewers / a newer round exists / Lead's turn / waiting for the Lead — both languages, and no 席 left on the page", () => {
  const { en, zh } = i18n.STRINGS;
  assert.deepEqual([zh["wk.filter.lane"], zh["wk.chip.lane"]], ["车道", "车道：{name}"]);
  assert.deepEqual([en["wk.filter.lane"], en["wk.chip.lane"]], ["Lane", "Lane: {name}"]);
  assert.deepEqual([zh["st.decide"], en["st.decide"]], ["主控处理", "Lead's turn"]);
  assert.deepEqual([zh["wk.decision.awaiting"], en["wk.decision.awaiting"]], ["等主控处理", "waiting for the Lead"]);
  assert.deepEqual([zh["wk.status.decide"], en["wk.status.decide"]], ["等主控处理", "Waiting for the Lead"]);
  assert.deepEqual([zh["sb.prev.superseded"], en["sb.prev.superseded"]], ["有更新的一轮", "a newer round exists"]);
  assert.deepEqual([zh["sb.d.decision.superseded"], en["sb.d.decision.superseded"]], ["有更新的一轮", "A newer round exists"]);
  assert.deepEqual([zh["seat.pass"], zh["seat.notes"], zh["seat.fix"], zh["seat.wait"]], ["通过", "通过·有意见", "建议先改", "还没答"]);
  // 第 239 批：任务书谱系的来源词就是 Owner 点名要的白话（原任务书 / 续修 / 先停再续 / 纠偏），
  // 只有这四个来源键放行"续修 / Continuation"；其余界面词照旧不许用这些行话。
  // 第 255 批：交付与后续轮的关系由 Owner 点名的两句话说出来——"已被后续轮取代"承认"取代"一词。
  const GATE_AND_RELATION_WORDS = new Set(["wk.delivery.superseded"]);
  for (const [key, value] of Object.entries(zh)) {
    if (key.startsWith("sb.brief.source.") || GATE_AND_RELATION_WORDS.has(key)) continue;
    assert.doesNotMatch(value, /席|取代|续接|续修/, `zh ${key}: ${value}`);
  }
  for (const [key, value] of Object.entries(en)) {
    if (key.startsWith("sb.brief.source.") || GATE_AND_RELATION_WORDS.has(key)) continue;
    assert.doesNotMatch(value, /\bseats?\b|superseded|continuation/i, `en ${key}: ${value}`);
  }
  assert.deepEqual([zh["wk.delivery.superseded"], en["wk.delivery.superseded"]], ["已被后续轮取代", "superseded by a later round"], "Owner 点名的两句话之一");
  assert.deepEqual(
    ["original", "continuation", "stop_then_continue", "correction"].map((source) => zh[`sb.brief.source.${source}`]),
    ["原任务书", "续修", "先停再续", "纠偏"],
  );
  assert.deepEqual(
    ["original", "continuation", "stop_then_continue", "correction"].map((source) => en[`sb.brief.source.${source}`]),
    ["Original brief", "Continuation", "Stop then continue", "Correction"],
  );
});

test("X9 (236b) no page title: below the top bar there is only a 12px gap; the page name stays for screen readers", async () => {
  const { root } = await drawNow("zh");
  assert.deepEqual(root.children.slice(0, 2).map((c) => c.className), ["sr-only", "page-gap"]);
  assert.equal(root.children[1].textContent, "", "the gap carries no words");
  assert.equal(byClass(root, "page-title").length, 0);
  const css = readV2("styles.css");
  assert.match(css, /\.page-gap\s*\{[^}]*height:\s*12px/s);
  assert.doesNotMatch(css, /\.page-title/);
});

test("X10 (236b) no native scrollbar anywhere, and none of its width: every scroll box hides it; a thin 3px accent thumb floats instead", () => {
  const css = readV2("styles.css");
  assert.match(css, /(?:^|\n)\*\s*\{[^}]*scrollbar-width:\s*none/s);
  assert.match(css, /\*::-webkit-scrollbar\s*\{[^}]*display:\s*none/s);
  assert.doesNotMatch(css, /scrollbar-gutter|scrollbar-color|::-webkit-scrollbar-(?:thumb|track|corner)/, "no scrollbar is styled, none takes room");
  assert.match(css, /\.sthumb\s*\{[^}]*position:\s*fixed[^}]*width:\s*3px[^}]*background:\s*var\(--accent\)/s);
  assert.match(css, /\.sthumb\s*\{[^}]*opacity:\s*0[^}]*transition:[^}]*opacity/s, "it fades by a CSS transition");
  assert.match(css, /\.sthumb\[data-show\]\s*\{[^}]*opacity:\s*[.0-9]+/s, "shown by an attribute, not a class change");
  assert.match(css, /\.sthumb\[data-hot\]\s*\{[^}]*transform:\s*scaleX\(2\)[^}]*pointer-events:\s*auto/s, "near the right edge it widens (scaleX from its right edge: nothing reflows) and can be dragged");
  assert.doesNotMatch(/\.sthumb\s*\{[^}]*\}/s.exec(css)[0].match(/transition:[^;]*/)[0], /width/, "the transition never names width");
});

test("X11 (236b) the thin thumb: it shows while the box scrolls and fades after 1 s, widens near the right edge (14px), drags by setting scrollTop; all by data-* attributes", () => {
  const timers = [];
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, dead: false }); return timers.length; };
  globalThis.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].dead = true; };
  try {
    assert.equal(typeof views236.thinThumb, "function", "views.js owns the thumb (DOM code)");
    const box = new FakeNode("div");
    box.scrollHeight = 1000; box.clientHeight = 500; box.scrollTop = 250;
    const thumb = views236.thinThumb(box);
    assert.ok(thumb.className.split(" ").includes("sthumb"));
    assert.ok(fakeDocument.body.children.includes(thumb), "it floats on the page body");
    assert.equal(thumb.getAttribute("data-show"), null, "hidden until something scrolls");
    box.fire("scroll");
    assert.notEqual(thumb.getAttribute("data-show"), null, "scrolling shows it");
    assert.deepEqual([thumb.style.height, thumb.style.top, thumb.style.left], ["250px", "125px", "95px"], "length = visible share, place = scroll share, hugging the right edge");
    const hide = timers.filter((x) => !x.dead).at(-1);
    assert.equal(hide.ms, 1000, "it stays 1 second after the last scroll");
    hide.fn();
    assert.equal(thumb.getAttribute("data-show"), null, "then it fades out");
    box.fire("mousemove", { clientX: 90 });
    assert.notEqual(thumb.getAttribute("data-hot"), null, "within 14px of the right edge it wakes up");
    assert.deepEqual([thumb.style.left], ["95px"], "it widens by CSS (scaleX from the right edge); the place does not move");
    box.fire("mousemove", { clientX: 40 });
    assert.equal(thumb.getAttribute("data-hot"), null, "away from the edge it goes back to sleep");
    box.fire("mousemove", { clientX: 95 });
    thumb.fire("pointerdown", { clientY: 100, pointerId: 1 });
    assert.notEqual(thumb.getAttribute("data-drag"), null);
    thumb.fire("pointermove", { clientY: 150 });
    assert.equal(box.scrollTop, 350, "dragging moves the content straight away (50px of thumb = 100px of page)");
    thumb.fire("pointerup", {});
    assert.equal(thumb.getAttribute("data-drag"), null);
    // Nothing to scroll: nothing to show.
    box.scrollHeight = 400;
    box.fire("scroll");
    assert.equal(thumb.style.display, "none");
  } finally {
    globalThis.setTimeout = real.setTimeout;
    globalThis.clearTimeout = real.clearTimeout;
  }
});

/** A thumb on a box that can scroll, with the timers under the test's hand (every setTimeout is recorded, none runs by itself). */
function thumbWorld() {
  const timers = [];
  const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms, dead: false }); return timers.length; };
  globalThis.clearTimeout = (id) => { if (timers[id - 1]) timers[id - 1].dead = true; };
  const box = new FakeNode("div");
  box.scrollHeight = 1000; box.clientHeight = 500; box.scrollTop = 250;
  const thumb = views236.thinThumb(box);
  return {
    box, thumb, timers,
    pending: () => timers.filter((x) => !x.dead),
    restore() { globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout; },
  };
}

test("X11b (237) a drag the system takes away (pointercancel, the capture lost) ends like a release: data-drag, data-hot and data-show do not hang on for good", () => {
  for (const ending of ["pointercancel", "lostpointercapture"]) {
    const w = thumbWorld();
    try {
      w.box.fire("mousemove", { clientX: 95 });
      w.thumb.fire("pointerdown", { clientY: 100, pointerId: 1 });
      assert.notEqual(w.thumb.getAttribute("data-drag"), null);
      assert.notEqual(w.thumb.getAttribute("data-hot"), null);
      w.thumb.fire(ending, {});
      assert.equal(w.thumb.getAttribute("data-drag"), null, `${ending}: the drag is over`);
      assert.equal(w.thumb.getAttribute("data-hot"), null, `${ending}: it goes back to sleep`);
      // And it fades like after any scroll: the timer is there and, run, takes data-show away.
      const hide = w.pending().at(-1);
      assert.equal(hide.ms, 1000);
      hide.fn();
      assert.equal(w.thumb.getAttribute("data-show"), null, `${ending}: faded out`);
      // A release that follows the cancel (the capture is let go after pointerup too) changes nothing more.
      w.thumb.fire("lostpointercapture", {});
      assert.equal(w.thumb.getAttribute("data-drag"), null);
    } finally {
      w.restore();
    }
  }
});

test("X11c (237) the pointer that rests at the right edge and then leaves the whole column: the thumb fades one second later, it does not stay shown", () => {
  const w = thumbWorld();
  try {
    w.box.fire("mousemove", { clientX: 95 });
    assert.notEqual(w.thumb.getAttribute("data-hot"), null);
    assert.notEqual(w.thumb.getAttribute("data-show"), null);
    // The fade timer that was running while the pointer rested on it does not take a hot thumb away.
    w.pending().at(-1).fn();
    assert.notEqual(w.thumb.getAttribute("data-show"), null, "held while the pointer is on it");
    // The pointer leaves the column: asleep at once, and a new fade is armed.
    const armedBefore = w.timers.length;
    w.box.fire("mouseleave", {});
    assert.equal(w.thumb.getAttribute("data-hot"), null);
    assert.equal(w.timers.length, armedBefore + 1, "a NEW fade timer is armed by the leaving");
    const hide = w.timers.at(-1);
    assert.equal(hide.ms, 1000, "a fade is armed again");
    hide.fn();
    assert.equal(w.thumb.getAttribute("data-show"), null, "and it fades");
    // Leaving through the thumb itself is the same.
    w.box.fire("mousemove", { clientX: 95 });
    const armedThumb = w.timers.length;
    w.thumb.fire("mouseleave", {});
    assert.equal(w.timers.length, armedThumb + 1, "the same through the thumb itself");
    w.timers.at(-1).fn();
    assert.equal(w.thumb.getAttribute("data-show"), null);
    // While it is being dragged the pointer may leave the column: the drag holds it.
    w.thumb.fire("pointerdown", { clientY: 100, pointerId: 1 });
    w.box.fire("mouseleave", {});
    assert.notEqual(w.thumb.getAttribute("data-drag"), null);
  } finally {
    w.restore();
  }
});

test("X11d (237) the thumb is 'not the empty page' and follows the content: it carries data-keep, and placeThumbs() puts every thumb where its box says (the app calls it after every drawing)", () => {
  const w = thumbWorld();
  try {
    assert.notEqual(w.thumb.getAttribute("data-keep"), null, "a click on it never closes the open run");
    assert.equal(typeof views236.placeThumbs, "function");
    assert.equal(w.thumb.style.height, "250px", "placed when it is made (nothing needs a scroll first)");
    w.box.scrollHeight = 2000;
    views236.placeThumbs();
    assert.equal(w.thumb.style.height, "125px", "the box grew: the thumb is re-placed");
    assert.equal(w.thumb.getAttribute("data-show"), null, "placing does not show it");
    w.box.scrollHeight = 400;
    views236.placeThumbs();
    assert.equal(w.thumb.style.display, "none", "nothing to scroll: nothing shown");
    assert.match(readV2("app.js"), /placeThumbs\(\);/, "the app re-places the thumbs at the end of every drawing");
  } finally {
    w.restore();
  }
});

test("X12 (236b) the background grid is centred on the page (it was drawn from the left edge, so the right side looked wider)", () => {
  assert.match(readV2("styles.css"), /(?:^|\n)body\s*\{[^}]*background-position:\s*center top/s);
});

test("X13 (236b) wide or narrow, the page itself never scrolls: the list and the detail are their own scroll boxes inside a screen-high shell", () => {
  const css = readV2("styles.css");
  assert.match(css, /(?:^|\n)html,\s*body\s*\{[^}]*height:\s*100%[^}]*overflow:\s*hidden/s);
  assert.match(css, /(?:^|\n)#app\s*\{[^}]*height:\s*100dvh/s);
  assert.match(css, /(?:^|\n)\.listcol,\s*\.detailcol\s*\{[^}]*overflow-y:\s*auto[^}]*height:\s*100%/s);
  const wide = /@media \(min-width:\s*900px\)\s*\{([\s\S]*?)\r?\n\}\r?\n/.exec(css)[1];
  assert.match(wide, /#app\s*\{[^}]*grid-template-columns:\s*var\(--rail-w\)\s+minmax\(400px,\s*min\(52%,\s*760px\)\)\s+minmax\(360px,\s*1fr\)/s, "three columns beside each other with a 360px detail floor (TD-479)");
  assert.doesNotMatch(wide, /min-height:\s*100vh/, "no column stretches the document");
});

test("X14 (236b) the theme menu says what the click does: Switch to light / 切换到浅色 on dark, Switch to dark / 切换到深色 on light", () => {
  const draw = (lang, theme) => {
    const root = region();
    const actions = recorder();
    renderTopbar(root, { page: "now", freshness: { kind: "polling", sinceMs: null } }, lang, actions, theme, true);
    const button = byClass(root, "theme-btn")[0];
    return { button, actions };
  };
  assert.equal(draw("en", "dark").button.textContent, "Switch to light");
  assert.equal(draw("en", "light").button.textContent, "Switch to dark");
  assert.equal(draw("zh", "dark").button.textContent, "切换到浅色");
  assert.equal(draw("zh", "light").button.textContent, "切换到深色");
  const { button, actions } = draw("zh", "dark");
  button.click();
  assert.deepEqual(actions.calls.pop(), ["setTheme", "light"]);
});

test("X15 (236b) clock times carry their date once they are not today (12-01 11:01); durations above a day read 6 天 18 小时; every timer has its prefix", async () => {
  const at = (month, day, h, m) => new Date(2026, month - 1, day, h, m).getTime();
  const now = at(12, 7, 12, 0);
  assert.equal(i18n.formatWhen(at(12, 7, 8, 53), now), "08:53");
  assert.equal(i18n.formatWhen(at(12, 1, 11, 1), now), "12-01 11:01");
  assert.equal(i18n.formatWhen(at(11, 30, 23, 5), now), "11-30 23:05");
  assert.equal(i18n.formatWhen(at(12, 6, 23, 59), now), "12-06 23:59", "yesterday is not today");
  assert.equal(i18n.formatWhen(NaN, now), "--:--");
  const DAY6 = 6 * DAY + 18 * HOUR;
  assert.equal(i18n.formatDurationClock("zh", DAY6), "6 天 18 小时");
  assert.equal(i18n.formatDurationClock("en", DAY6), "6d 18h");
  assert.equal(i18n.formatDurationClock("zh", 12 * MIN + 4_000), "00:12", "the run's clock reads like the wait's");
  assert.equal(i18n.formatDurationClock("zh", 2 * HOUR + 10 * MIN + 5_000), "02:10", "no seconds: 2 小时 10 分 5 秒 reads 02:10");
  // Owner 240e: ONE format for every duration — the waiting clock and the running clock are the same function.
  for (const lang of ["zh", "en"]) {
    assert.deepEqual(
      [7 * MIN + 3_000, HOUR + 53 * MIN + 14_000, 8 * HOUR + 39 * MIN, 13 * HOUR + 28 * MIN, 23 * HOUR + 59 * MIN + 59_000].map((ms) => i18n.formatDurationClock(lang, ms)),
      ["00:07", "01:53", "08:39", "13:28", "23:59"],
      `${lang}: HH:MM, no seconds, the hour padded`,
    );
    assert.equal(i18n.formatDurationClock(lang, 25 * HOUR), lang === "zh" ? "1 天 1 小时" : "1d 1h", `${lang}: 25h is the day/hour words`);
  }
  // The four boundaries the Owner named (240): 7m 3s, 8h 39m, 23h 59m 59s, 25h.
  assert.deepEqual(
    [7 * MIN + 3_000, 8 * HOUR + 39 * MIN, 23 * HOUR + 59 * MIN + 59_000, 25 * HOUR].map((ms) => i18n.formatDurationClock("en", ms)),
    ["00:07", "08:39", "23:59", "1d 1h"],
    "the one duration format: HH:MM under a day, day words above",
  );
  assert.equal(i18n.t("zh", "dial.run", { d: "00:12" }), "已运行 00:12");
  assert.equal(i18n.t("zh", "dial.wait", { d: "01:02" }), "已等 01:02");
  assert.equal(i18n.t("en", "dial.wait", { d: "00:07" }), "waiting 00:07");
  assert.equal(i18n.t("zh", "dial.oldest", { d: "6 天 18 小时" }), "最久已等 6 天 18 小时");
  assert.equal(i18n.t("en", "dial.oldest", { d: "6d 18h" }), "longest wait 6d 18h");
  for (const lang of ["zh", "en"]) {
    const { root } = await drawNow(lang, { folds: { "sec:wait": true } });
    const dials = find(root, (n) => n.attrs.has("data-dial"));
    assert.ok(dials.length >= 7);
    const prefix = lang === "zh" ? /^(已运行|已等|最久已等) / : /^(running|waiting|longest wait) /;
    for (const node of dials) assert.match(node.textContent, prefix, "a timer never looks like a clock time");
  }
  // The opened card's start time reads the date too.
  const { root } = await drawNow("zh");
  const started = byClass(root, "card").flatMap((card) => byTag(card, "dd")).map((dd) => dd.textContent).filter((t) => /^\d\d:\d\d$|^\d+-\d\d \d\d:\d\d$/.test(t));
  assert.ok(started.length > 0, "the cards' details name a start time");
});

test("X16 (291b) the quota cells: a running lane without an answer is a bare cell — logo + name + 'N 个在跑'; a lane's throttle mark rides its cell in the warning colour; a lane name is upper case and bold by CSS only", async () => {
  const vm = await nowVmOf();
  const { root } = await drawNow("zh", { folds: { "sec:quota": true } }, vm);
  const cells = byClass(root, "q");
  assert.equal(cells.length, vm.quota.cells.length, "one cell per cell of the model");
  const cellOf = (lane) => cells.find((cell) => [...byClass(cell, "q-h")[0].children, ...byClass(cell, "q-l")[0]?.children ?? []].some((n) => n.textContent === lane));
  // A running lane without an answer: a bare cell, name + count (the wire id; the upper case is CSS).
  const glm = cellOf("glm-pro");
  assert.ok(glm, "the running lane is drawn");
  assert.equal(byClass(glm, "q-run")[0].textContent, "2 在跑");
  // A lane with a capacity mark and no subscription: its bare cell carries the note in the warning colour.
  const kimi = cellOf("kimi");
  assert.ok(kimi, "the marked lane is drawn");
  const note = byClass(kimi, "tone-warn").find((n) => /限流/.test(n.textContent));
  assert.ok(note, "the mark says why");
  assert.match(note.textContent, /^限流 · 最近观测于 (\d+-\d\d )?\d\d:\d\d$/, "with its date when it is not from today");
  // The idle lanes are not drawn at all (no quota source, nothing going): 02's line says the page is quiet.
  // A lane name is upper case and bold by CSS; the text keeps the wire id; no square anywhere.
  assert.equal(byTag(byClass(kimi, "q-h")[0], "b")[0].textContent, "kimi", "the bare cell's title is the lane itself");
  assert.doesNotMatch(readV2("styles.css"), /\.lane-name::before/, "no ::before square on a lane name");
  const css = readV2("styles.css");
  assert.match(css, /\.lane-name\s*\{[^}]*color:\s*var\(--accent\)/s, "the page's lane name is the accent colour");
  assert.match(css, /\.lane-name\s*\{[^}]*font-weight:\s*700/s, "bold, per the prototype");
  assert.match(css, /\.lane-name\s*\{[^}]*text-transform:\s*uppercase/s, "upper case by CSS only");
  assert.match(css, /\.card \.r0 \.lane-name\s*\{[^}]*color:\s*var\(--on-accent\)/s, "the gold band's lane name is dark");
  assert.doesNotMatch(css, /\.lanechip/, "the lanes strip is gone");
});

test("X17 (236b) the Now page's old Need-you landing is gone from the fragment too: section= is no state, an old link lands on Now", () => {
  assert.deepEqual(model.parseHash("#now?section=need"), model.parseHash("#now"));
  assert.deepEqual(model.parseHash("#attention?section=decide"), model.parseHash("#now"));
  assert.equal(model.formatHash(model.parseHash("#now?section=need&run=run_1")), "#now?run=run_1");
  assert.ok(!("section" in model.parseHash("#now")), "the page state has no section");
  assert.equal(views236.focusSection, undefined);
});

// =====================================================================
// Y) 第 238 批 — "等主控处理"拆成三类：真在等 / 主控在处理 / 已落地（服务端出事实）
// =====================================================================

/**
 * The 238 shop: one delivery nobody touched, one the Lead is already on (a newer round), one whose commit
 * was taken into another branch, and one already landed while nobody recorded the decision.
 */
function shop238() {
  const runs = [
    snapRun("run_wait", { title: "Waiting one", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(3 * HOUR), settledSeq: 7 }) }),
    snapRun("run_handled", { title: "Handled one", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(3 * HOUR), settledSeq: 8 }) }),
    // The newer round already ended, but it carries its own undecided delivery (taken into integration):
    // it counts as "the Lead is on it" for the older round, and its own item is handled too (240b).
    snapRun("run_next", {
      title: "Handled one, round 2", lineageRootRunId: "run_handled", taskType: "code",
      startedAt: ago(150 * MIN), terminalAt: ago(HOUR), deliveryRequested: true,
      delivery: snapDelivery({ commit: COMMIT("e"), settledAt: ago(121 * MIN), settledSeq: 11, branches: { landed: false, landedBranch: null, mergedBranch: "integration" } }),
    }),
    snapLive("run_busy", { title: "Busy elsewhere", startedAt: ago(20 * MIN), lastEffectAt: ago(MIN) }),
    snapRun("run_plain", { title: "Plain done", terminalAt: ago(90 * MIN) }), // one plain finished task: "Just finished" still exists
    snapRun("run_merged", {
      title: "Merged one", deliveryRequested: true, terminalAt: ago(2 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("c"), settledAt: ago(3 * HOUR), settledSeq: 9, branches: { landed: false, landedBranch: null, mergedBranch: "integration" } }),
    }),
    snapRun("run_landed", {
      title: "Landed one", deliveryRequested: true, terminalAt: ago(2 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("d"), settledAt: ago(3 * HOUR), settledSeq: 10, branches: { landed: true, landedBranch: "main", mergedBranch: null } }),
    }),
  ];
  return snapshotOf({ runs });
}

test("Y1 (238) 事项分类：真在等的 handling 为 null、主控在处理的两件各带自己的证据、已落地的三栏都不列；件数只数真在等的", async () => {
  const { attention, overview } = await chain(shop238());
  const byKind = (id) => attention.decide.find((item) => item.id === id) ?? null;
  assert.deepEqual(byKind("awaiting_decision:run_wait")?.handling, null, "没人碰过：真在等");
  assert.deepEqual(byKind("awaiting_decision:run_handled")?.handling, { kind: "newer_run", evidence: "run_next" }, "同一件事里有更新的一轮");
  assert.deepEqual(byKind("awaiting_decision:run_merged")?.handling, { kind: "merged_elsewhere", evidence: "integration" }, "提交收进了别的本地分支");
  assert.equal(byKind("awaiting_decision:run_landed"), null, "已落地的不进任何一栏");
  assert.deepEqual(overview.counts.decide, { open: 1, unknown: 0 }, "橙色只给真在等的（D）");
});

test("Y2 (238) 现在页：'主控在处理'一节在'等主控处理'后面、'刚结束'前面；中性色、不计等待时间；已落地的不在任何一节", async () => {
  const bodies = await chain(shop238());
  const vm = await nowVmOf({ bodies });
  assert.equal(vm.wait.total, 1, "等主控处理只剩真在等的那件");
  assert.equal(vm.handling.total, 2, "主控在处理两件");
  assert.equal(vm.wait.sinceMs, Date.parse(ago(3 * HOUR)), "最久已等只看真在等的");
  for (const item of vm.handling.items) {
    assert.equal(item.face.tone, "idle", "中性色");
    assert.equal(item.durationMs, null, "不计等待时间");
  }
  const recentTitles = vm.recent.entries.map((entry) => (entry.kind === "group" ? entry.title : entry.card.title));
  assert.ok(!recentTitles.includes("Landed one"), "已落地的不进'刚结束'");
  assert.ok(!recentTitles.includes("Waiting one") && !recentTitles.includes("Handled one"), "等待 / 在处理的任务各在自己的节里，不重复出现");

  const en = region();
  renderMain(en, vm, "en", ui236({ folds: { "sec:wait": true } }), recorder());
  assert.deepEqual(secTitles(en), ["Local lanes", "Working", "Waiting for the Lead", "Just finished"], "节序：订阅余量 → 正在干 → 等主控处理(内含主控在处理) → 刚结束");
  assert.deepEqual(byClass(en, "sec").map((s) => byTag(s, "em")[0].textContent), ["01", "02", "03", "04"]);
  const sub = byClass(en, "q-sub")[0];
  assert.equal(sub.textContent, "Being handled 2", "the small head inside the fold; the count is the handled tasks");
  const handledRows = byClass(en.children[en.children.indexOf(sub) + 1], "row");
  // 242b round 8: a task speaks through its NEWEST round — "Handled one" is its round 2 (taken into integration), so its
  // own fact speaks, not round 1's "a newer round exists".
  assert.deepEqual(handledRows.map((row) => byClass(row, "rl-st")[0].textContent), ["Being handled: in integration", "Being handled: in integration"]);
  assert.deepEqual(handledRows.map((row) => byClass(row, "rl2")[0].textContent), ["glm-pro", "glm-pro"]);
  const squares = handledRows.map((row) => byClass(row, "sym")[0].className);
  assert.ok(squares.every((cls) => cls.includes("sym-idle")), "每行都是中性色方块");
  // 语言：中文的节名与状态字。
  const zh = region();
  renderMain(zh, vm, "zh", ui236({ folds: { "sec:wait": true } }), recorder());
  assert.deepEqual(secTitles(zh), ["本机车道", "工作中", "等主控处理", "刚结束"]);
  const zhSub = byClass(zh, "q-sub")[0];
  const zhHandled = byClass(zh.children[zh.children.indexOf(zhSub) + 1], "row");
  assert.deepEqual(zhHandled.map((row) => byClass(row, "rl-st")[0].textContent), ["主控在处理：已收进 integration", "主控在处理：已收进 integration"]);
});

test("Y3 (238) 全景：主控处理这一站用同一份分类——真在等的橙/红、在处理的中性色、已落地的不画；'现在'页与全景件数一致", async () => {
  const bodies = await chain(shop238());
  const vm = await nowVmOf({ bodies });
  const pano = workers.buildPano(bodies, { refMs: GEN_MS });
  const tasks = pano.projects.flatMap((project) => project.tasks);
  assert.equal(tasks.some((task) => task.title === "Landed one"), false, "已落地的不画");
  assert.equal(pano.stations[4].n, vm.wait.total + vm.handling.total, "主控处理站 = 真在等 + 在处理");
  const waitTask = tasks.find((task) => task.runId === "run_wait");
  const handledTasks = tasks.filter((task) => task.station === 5 && task.mode !== "wait");
  assert.deepEqual([waitTask?.station, waitTask?.mode], [5, "wait"], "真在等的照旧停在主控处理站、橙色");
  assert.deepEqual(handledTasks.map((task) => task.mode).sort(), ["handling", "handling"], "在处理的两个都是中性色");
  assert.ok(handledTasks.every((task) => task.when.kind === "handling"), "理由来自服务端的事实");
});

// =====================================================================
// Z) 第 240 批 — "刚结束"只看 2 小时、"Worker 车道"在最上面
// =====================================================================

/** The ended rows of the section, by title (the section's own order). */
const recentTitles = (vm) => vm.recent.entries.map((entry) => (entry.kind === "group" ? entry.title : entry.card.title));

test("Z1 (240) 'Just finished' holds only what ended within 2 hours (one named constant, the representative round's end): 1h59m in / 2h1m out; five rows, then 'N more · History' which opens a clean History", async () => {
  const runs = [
    snapRun("run_fresh", { title: "Fresh", terminalAt: ago(10 * MIN) }),
    ...Array.from({ length: 4 }, (_, i) => snapRun(`run_new${i}`, { title: `New ${i}`, terminalAt: ago((i + 2) * 10 * MIN) })),
    snapRun("run_edge_in", { title: "Edge in", terminalAt: ago(HOUR + 59 * MIN) }),
    snapRun("run_edge_out", { title: "Edge out", terminalAt: ago(2 * HOUR + MIN) }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null);
  assert.equal(workers.RECENT_WINDOW_MS, 2 * HOUR, "the window is ONE named constant");
  assert.deepEqual(recentTitles(vm).sort(), ["Fresh", "New 0", "New 1", "New 2", "New 3", "Edge in"].sort(), "1h59m in; 2h1m is History's only");
  const { root, actions } = await drawNow("zh", { folds: { "sec:done": true } }, vm);
  assert.equal(rowsAfter(root, "刚结束").length, 5, "still five rows at most");
  const more = find(root, (n) => n.getAttribute("data-fk") === "more:hist")[0];
  assert.ok(more, "under the fifth row: the way to History");
  assert.equal(more.textContent, "还有 1 件 · 去历史 ›");
  assert.equal(more.tag, "button");
  assert.equal(more.getAttribute("type"), "button");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "more:recent").length, 0, "the section never expands in place any more");
  more.click();
  assert.deepEqual(actions.calls.pop(), ["navigate", "hist", true], "a clean History (its filters cleared)");
  const en = (await drawNow("en", { folds: { "sec:done": true } }, vm)).root;
  assert.equal(find(en, (n) => n.getAttribute("data-fk") === "more:hist")[0].textContent, "1 more · History ›");
  // Exactly five in the window: no button at all.
  const fiveBodies = await chain(snapshotOf({ runs: runs.slice(0, 5) }));
  const fiveVm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: fiveBodies.overview, workers: fiveBodies.workers, attention: fiveBodies.attention } }, null);
  assert.equal(fiveVm.recent.entries.length, 5);
  const fiveRoot = (await drawNow("zh", { folds: { "sec:done": true } }, fiveVm)).root;
  assert.equal(find(fiveRoot, (n) => n.getAttribute("data-fk") === "more:hist").length, 0, "five is not more");
});

test("Z2 (240, 291b) the quota section sits on top (01), the cells a grid under its line; when nothing runs anywhere 02 says so in one line — never an empty section", async () => {
  const vm = await nowVmOf();
  const { root } = await drawNow("en", {}, vm);
  const secs = byClass(root, "sec");
  assert.deepEqual([byTag(secs[0], "em")[0].textContent, byTag(secs[0], "b")[0].textContent], ["01", "Local lanes"]);
  const parts = root.children.map((child) => child.className.split(" ")[0]);
  assert.equal(parts[parts.indexOf("q-fold") + 1], "q-grid", "the cells are right under the first section line");
  assert.equal(byClass(root, "q").length, vm.quota.cells.length);
  assert.equal(byClass(root, "lanes-none").length, 0, "something is running: no line");
  // Nothing running anywhere and no cells: 02's one line says so (in both languages).
  const idle = { ...vm, quota: { ...vm.quota, cells: [] }, active: { entries: [] }, starting: { count: 0, cards: [] }, postWork: 0 };
  const idleRoot = (await drawNow("en", {}, idle)).root;
  assert.equal(byClass(idleRoot, "lanes-none")[0].textContent, "No task is running here right now");
  assert.equal(byClass((await drawNow("zh", {}, idle)).root, "lanes-none")[0].textContent, "这里现在没有任务在跑");
  // Compact: the cells are a grid, two columns narrow, four on the wide drawing.
  const css = readV2("styles.css");
  const qGrid = [...css.matchAll(/\.q-grid\s*\{([^}]*)\}/g)].map((m) => m[1]);
  assert.ok(qGrid.some((body) => /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/.test(body)), "narrow: two columns");
  assert.ok(qGrid.some((body) => /repeat\(4, minmax\(0, 1fr\)\)/.test(body)), "wide: four columns");
});

test("Z3 (240) an answered seat is never 'did not finish' on a card or a row: a completed seat without a verdict reads 'Answered' (no Q1 declared), and the task's count names no unfinished reviewer", async () => {
  // A running plan review: one seat still out, one completed and answered, no Q1 declared.
  const groupRuns = [
    snapLive("run_pr1", { title: "Plan review", taskType: "plan_review", laneId: "sol", agentId: "sol", startedAt: ago(15 * MIN) }),
    snapRun("run_pr2", { title: "Plan review seat", taskType: "plan_review", laneId: "astra", agentId: "astra", terminalAt: ago(5 * MIN) }),
  ];
  const groupBodies = await chain(snapshotOf({
    runs: groupRuns,
    consults: [snapConsult({ reviewedRunId: null, q1Declared: false, seats: [snapSeat("run_pr1", null), snapSeat("run_pr2", null, { runState: "completed", replied: true })] })],
  }));
  const groupVm = await nowVmOf({ bodies: groupBodies });
  const groupRoot = (await drawNow("zh", {}, groupVm)).root;
  const card = byClass(groupRoot, "card").find((node) => byClass(node, "seat").length > 0);
  assert.ok(card, "the running review's card carries the reviewer chips");
  assert.deepEqual(byClass(card, "seat").map((seat) => seat.textContent), ["astra已答", "sol还没答"], "the completed seat answered, the running one has not; the lane keeps its wire id (the case is CSS)");
  assert.ok(!byClass(card, "seat").some((seat) => seat.className.split(" ").includes("seat-unfinished")), "no failure colour");
  assert.doesNotMatch(card.textContent, /没完成/);
  // A delivered task whose review answered every seat: its waiting row counts the answers, no unfinished seat.
  const deliveredRuns = [
    snapRun("run_rev2", { title: "Order export", deliveryRequested: true, terminalAt: ago(4 * HOUR), delivery: snapDelivery({ settledAt: ago(3 * HOUR) }) }),
    snapRun("run_rs1", { title: "Seat one", laneId: "sol", agentId: "sol", taskType: "delivery_review", terminalAt: ago(40 * MIN) }),
    snapRun("run_rs2", { title: "Seat two", laneId: "astra", agentId: "astra", taskType: "delivery_review", terminalAt: ago(35 * MIN) }),
  ];
  const deliveredBodies = await chain(snapshotOf({
    runs: deliveredRuns,
    consults: [snapConsult({ reviewedRunId: "run_rev2", q1Declared: false, seats: [snapSeat("run_rs1", null, { runState: "completed", replied: true }), snapSeat("run_rs2", null, { runState: "completed", replied: true })] })],
  }));
  const deliveredVm = await nowVmOf({ bodies: deliveredBodies });
  const item = deliveredVm.wait.items.find((waiting) => waiting.entry?.runIds.includes("run_rev2"));
  assert.ok(item, "the delivered task waits for the Lead");
  const waitRoot = (await drawNow("zh", { folds: { "sec:wait": true } }, deliveredVm)).root;
  const row = find(waitRoot, (node) => node.getAttribute("data-fk") === `need:${item.id}`)[0];
  assert.ok(row, "its waiting row");
  const sub = byClass(row, "rl2")[0].textContent;
  assert.match(sub, /2\/2 人已答/, "both seats answered");
  assert.doesNotMatch(sub, /没完成/, "no reviewer is counted as not finished");
});

test("Z4 (240) each Now section is ordered by when its TASK was created (newest first, the same moment by taskKey); 'Waiting for the Lead' keeps its longest-wait-first order", async () => {
  const runs = [
    // Finished: the older-created task ended LAST — the old "most recently ended first" rule would put it first.
    snapRun("run_fin_old", { title: "Older task", startedAt: ago(9 * HOUR), terminalAt: ago(5 * MIN) }),
    snapRun("run_fin_new", { title: "Newer task", startedAt: ago(3 * HOUR), terminalAt: ago(60 * MIN) }),
    // Running: the older task moved a minute ago, the newer one four minutes ago.
    snapLive("run_live_old", { title: "Older live", startedAt: ago(40 * MIN), lastEffectAt: ago(MIN) }),
    snapLive("run_live_new", { title: "Newer live", startedAt: ago(5 * MIN), lastEffectAt: ago(4 * MIN) }),
    // Being handled: their commits are already in another local branch; the older task was created first.
    snapRun("run_h_old", { title: "Older handled", startedAt: ago(9 * HOUR), terminalAt: ago(6 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(5 * HOUR), settledSeq: 3, branches: { landed: false, landedBranch: null, mergedBranch: "integration" } }) }),
    snapRun("run_h_old2", { title: "Older handled, round 2", lineageRootRunId: "run_h_old", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
    snapRun("run_h_new", { title: "Newer handled", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(3 * HOUR), settledSeq: 4, branches: { landed: false, landedBranch: null, mergedBranch: "release" } }) }),
    snapRun("run_h_new2", { title: "Newer handled, round 2", lineageRootRunId: "run_h_new", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
    // Waiting: two failed runs; the older wait started earlier and must stay first.
    snapRun("run_wait_old", { title: "Older broke", state: "failed", startedAt: ago(7 * HOUR), terminalAt: ago(6 * HOUR), failure: { category: "provider_error", code: "backend_error" } }),
    snapRun("run_wait_new", { title: "Newer broke", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), failure: { category: "provider_error", code: "backend_error" } }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  const vm = await nowVmOf({ bodies });
  const titles = (entries) => entries.map((entry) => (entry.kind === "group" ? entry.title : entry.card.title));
  assert.deepEqual(titles(vm.active.entries), ["Newer live", "Older live"], "created 5m / 40m ago");
  assert.deepEqual(titles(vm.recent.entries), ["Newer task", "Older task"], "created 3h / 9h ago — the one that ended last is still last");
  assert.deepEqual(vm.handling.items.map((item) => item.entry?.key ?? item.id), ["run_h_new", "run_h_old"], "created 5h / 9h ago, although the older one has waited longer");
  assert.deepEqual(vm.wait.items.map((item) => item.entry?.key ?? item.id), ["run_wait_old", "run_wait_new"], "the waiting list is untouched: the longest wait first");
  const since = vm.wait.items.map((item) => item.sinceMs);
  assert.deepEqual(since, [...since].sort((a, b) => a - b), "longest wait first, still");
  // Drawn in that order too.
  const { root } = await drawNow("en", { folds: { "sec:wait": true, "sec:done": true } }, vm);
  const cardTitles = byClass(root, "cards")[0].children.map((card) => byClass(card, "card-title")[0].textContent);
  assert.deepEqual(cardTitles, ["Newer live", "Older live"], "the Running cards in created order");
  assert.deepEqual(rowsAfter(root, "Just finished").map((row) => byClass(row, "row-title")[0].textContent), ["Newer task", "Older task"]);
  const sub = byClass(root, "q-sub")[0];
  const handledRows = byClass(root.children[root.children.indexOf(sub) + 1], "row");
  assert.deepEqual(handledRows.map((row) => byClass(row, "row-title")[0].textContent), ["Newer handled", "Older handled"], "Being handled in created order (a continuation row carries its task's own title)");
});

test("Z5 (240e, 240f) a review group's row: two or more reviewers name the review itself ('Review · 2 reviewers') on line 2, one reviewer names that seat's lane", async () => {
  // A plan review with no work run: one task, two reviewers, both answered — it ends in "Just finished".
  const pair = await chain(snapshotOf({
    runs: [
      snapRun("run_grp_opus", { title: "Plan review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(90 * MIN), terminalAt: ago(40 * MIN) }),
      snapRun("run_grp_sol", { title: "Plan review", taskType: "plan_review", laneId: "sol", agentId: "sol", startedAt: ago(90 * MIN), terminalAt: ago(30 * MIN) }),
    ],
    consults: [snapConsult({ consultId: "consult_plan", reviewedRunId: null, q1Declared: false, seats: [snapSeat("run_grp_opus", "PASS"), snapSeat("run_grp_sol", "PASS")] })],
  }));
  const vm = await nowVmOf({ bodies: pair });
  const entry = vm.recent.entries.find((item) => item.kind === "group");
  assert.ok(entry, "fixture: the review-only task is a group in 'Just finished'");
  const { root } = await drawNow("en", { folds: { "sec:done": true } }, vm);
  const row = rowsAfter(root, "Just finished").find((node) => byClass(node, "row-title")[0].textContent === "Plan review");
  assert.ok(row, "the review group is a row");
  // 240f (Owner's regression): one representative seat's lane would read as that seat alone — the review's own
  // words stand in for a two-reviewer review; the seat's lane is not drawn.
  assert.equal(byClass(row, "lane-name").length, 0, "no single representative's lane on a multi-seat review row");
  assert.equal(byClass(row, "rl-st")[0].textContent, "Done", "the status word at line 1's right");
  assert.equal(byClass(row, "rl2")[0].children[0].textContent, "Review · 2 reviewers", "line 2 opens with the review's own words");
  assert.equal(byClass(row, "rl-dt")[0].textContent, "2/2 answered", "the answers at line 2's right");
  assert.ok(!row.textContent.includes("opus"), "no lower-case raw id in the row");

  // One reviewer: the row names that seat's lane, as before (240e) — a lane-name node, first letter upper case.
  const single = await chain(snapshotOf({
    runs: [snapRun("run_grp_one", { title: "Solo review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(90 * MIN), terminalAt: ago(40 * MIN) })],
    consults: [snapConsult({ consultId: "consult_one", reviewedRunId: null, q1Declared: false, seats: [snapSeat("run_grp_one", "PASS")] })],
  }));
  const singleVm = await nowVmOf({ bodies: single });
  const singleRow = rowsAfter((await drawNow("en", { folds: { "sec:done": true } }, singleVm)).root, "Just finished").find((node) => byClass(node, "row-title")[0].textContent === "Solo review");
  const lanes = byClass(singleRow, "lane-name");
  assert.equal(lanes.length, 1, "the lane name is one lane-name node");
  assert.equal(lanes[0].textContent, "opus", "the wire id (the upper case is CSS)");
  assert.equal(byClass(singleRow, "rl-st")[0].textContent, "Done", "the status word at line 1's right");
  assert.equal(byClass(singleRow, "rl-dt")[0].textContent, "1/1 answered", "the answers at line 2's right");
});

test("X4i (240f, Owner's regression) a review-only row with two or more reviewers names the review, with one names its seat's lane — rows and the map read the same derivation", async () => {
  const bodies = await chain(snapshotOf({
    runs: [
      snapRun("run_pair_kimi", { title: "Pair review", taskType: "plan_review", laneId: "kimi", agentId: "kimi", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR), terminalSeq: 5, state: "failed", failure: { category: "backend_error", code: "backend_error" } }),
      snapRun("run_pair_fable", { title: "Pair review", taskType: "plan_review", laneId: "fable", agentId: "fable", startedAt: ago(3 * HOUR), terminalAt: ago(110 * MIN), terminalSeq: 6, state: "failed", failure: { category: "backend_error", code: "backend_error" } }),
      snapRun("run_solo_fable", { title: "Solo review", taskType: "plan_review", laneId: "fable", agentId: "fable", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), terminalSeq: 7, state: "failed", failure: { category: "backend_error", code: "backend_error" } }),
    ],
    consults: [
      snapConsult({ consultId: "consult_pair", reviewedRunId: null, q1Declared: false, seats: [snapSeat("run_pair_kimi", null, { runState: "failed" }), snapSeat("run_pair_fable", null, { runState: "failed" })] }),
      snapConsult({ consultId: "consult_solo", reviewedRunId: null, q1Declared: false, seats: [snapSeat("run_solo_fable", null, { runState: "failed" })] }),
    ],
  }));
  const { now, pano } = viewsOf(bodies);
  const drawn = await drawNow("zh", { folds: { "sec:wait": true } }, now);
  const rowOf = (title) => byClass(drawn.root, "row").find((node) => byClass(node, "row-title")[0].textContent === title);
  // Two reviewers: "会审 · 2 人", never one seat's lane.
  const pairRow = rowOf("Pair review");
  assert.ok(pairRow, "the two-seat review group has a waiting row");
  assert.equal(byClass(pairRow, "lane-name").length, 0, "no representative seat's lane on a two-reviewer row");
  assert.equal(byClass(pairRow, "rl-st")[0].textContent, "失败", "the status word at line 1's right");
  assert.equal(byClass(pairRow, "rl2")[0].children[0].textContent, "会审 · 2 人", "line 2 opens with the review itself");
  assert.match(byClass(pairRow, "rl-dt")[0].textContent, /^0\/2 人已答/, "its head count at line 2's right");
  assert.match(byClass(pairRow, "rl-dt")[0].textContent, /已等 /, "and its wait");
  // One reviewer: that seat's lane, in the gold lane-name node.
  const soloRow = rowOf("Solo review");
  assert.ok(soloRow, "the one-seat review group has a waiting row");
  const lanes = byClass(soloRow, "lane-name");
  assert.deepEqual(lanes.map((node) => node.textContent), ["fable"], "a one-reviewer row names its seat's lane (the wire id; the case is CSS)");
  assert.equal(byClass(soloRow, "rl2")[0].children[0].textContent, "fable", "line 2 opens with the lane");
  assert.equal(byClass(soloRow, "rl-st")[0].textContent, "失败");
  // The map's task line reads the SAME derivation: the review's words for two, the lane for one.
  const tasks = pano.projects.flatMap((project) => project.tasks);
  const pairTask = tasks.find((task) => task.title === "Pair review");
  const soloTask = tasks.find((task) => task.title === "Solo review");
  assert.deepEqual(pairTask.label, { kind: "review", seatsTotal: 2 });
  assert.deepEqual(soloTask.label, { kind: "lane", lane: "fable" });
  const mapRoot = region();
  views236.renderMain(mapRoot, pano, "zh", ui236({ pzOpen: { "shop-api": true } }), recorder());
  const mapTitle = (runId) => find(mapRoot, (node) => node.getAttribute("data-fk") === `pz:${runId}`)[0].getAttribute("title");
  assert.match(mapTitle(pairTask.runId), /会审 · 2 人/, "the map's two-reviewer line names the review");
  assert.match(mapTitle(soloTask.runId), /fable/, "the map's one-reviewer line names the lane (the wire id; the case is CSS)");
});

// =====================================================================
// 第 244 批 — 关线之后，旧轮次不能又在"此刻"页"等主控"
// =====================================================================

test("第 244 批（242b 现场）：谱系已关、没有未了结事项 → 此刻页不再算'在动'，不进等待 / 处理中 / 刚结束；历史页仍有这几轮", async () => {
  const bodies = await chain(closedLineageSnapshot());
  const vm = await nowVmOf({ bodies });
  assert.equal(vm.active.entries.length, 0, "不再算'在动'");
  assert.equal(vm.wait.total, 0, "不再'等主控'");
  assert.equal(vm.handling.total, 0, "也没有'主控在处理'");
  assert.equal(vm.recent.entries.length, 0, "都结束超过 2 小时：不在'刚结束'");
  assert.equal(vm.starting.count, 0);
  // 画出来也没有这件事的卡。
  const root = region();
  renderMain(root, vm, "zh", ui236(), recorder());
  assert.deepEqual(secTitles(root), ["本机车道", "工作中"], "本机车道与工作中两节常在；没有任何任务节（03 / 04 无事不画）");
  // 历史页（同一份 rows）仍有这条线的各轮。
  const history = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const entry = history.finished.entries.find((row) => row.runIds.includes("run_ln1"));
  assert.ok(entry, "历史页仍列着这件事");
  assert.deepEqual(entry.runIds.slice().sort(), ["run_ln1", "run_ln2", "run_ln3", "run_ln4"]);
});

test("第 313 批: 此刻页 02 Working 展开后的底行去掉项目标签、居中显示 TPS 318 tok/s（仅在有值时），审查席位同理且手机宽度不挤掉开始时间", async () => {
  const bodies = await chain(snapshotOf({
    projects: [snapProject("d2-domain", "d2-domain")],
    consults: [
      { consultId: "cg_live", createdAt: ago(10 * MIN), reviewedRunId: null, declaredFields: null, seats: [{ runId: "run_seat_live", agentId: "kimi", runState: "running", q1: null, replied: false }] },
    ],
    runs: [
      snapLive("run_work_tps", {
        project: { slug: "d2-domain", name: "d2-domain" },
        startedAt: ago(20 * MIN),
        tokensPerSec: { decode: 318.2, step: 40, turn: 10 },
      }),
      snapLive("run_work_null", {
        project: { slug: "d2-domain", name: "d2-domain" },
        startedAt: ago(30 * MIN),
        tokensPerSec: { decode: null, step: null }, // the read model's shape for "running, no sample yet"
      }),
      snapLive("run_work_tiny", {
        project: { slug: "d2-domain", name: "d2-domain" },
        startedAt: ago(35 * MIN),
        tokensPerSec: { decode: 0.02, step: null, turn: null },
      }),
      snapLive("run_seat_live", {
        project: { slug: "d2-domain", name: "d2-domain" },
        taskType: "plan_review",
        laneId: "kimi",
        agentId: "kimi",
        roleId: "reviewer",
        startedAt: ago(10 * MIN),
        tokensPerSec: { decode: null, step: 64, turn: 12 },
      }),
    ],
  }));
  const vm = await nowVmOf({ bodies });

  // 折叠时不显示 .card-foot（金色横条不动；drawNow 的 ui236 默认展开卡片，这里用空 folds 测真实折叠态）
  const collapsedRoot = region();
  renderMain(collapsedRoot, vm, "zh", { ...ui236(), folds: {} }, recorder());
  assert.equal(byClass(collapsedRoot, "card-foot").length, 0);

  // 全部展开
  const folds = Object.fromEntries(vm.active.entries.map((e) => [`card:${e.key}`, true]));
  const zhOpen = await drawNow("zh", { folds }, vm);
  const enOpen = await drawNow("en", { folds }, vm);

  const footOf = (root, title) => {
    const card = byClass(root, "card").find((node) => byClass(node, "card-title")[0]?.textContent === title);
    return byClass(card, "card-foot")[0];
  };

  // 有值在跑工作卡：d2-domain  TPS 318 tok/s  开始时间 HH:MM（去掉可见项目标签但保留 sr-only <dt> 供读屏，中英文 TPS 标签不变）
  const zhWork = footOf(zhOpen.root, "title of run_work_tps");
  const zhProjDt = byTag(zhWork.children[0], "dt")[0];
  assert.equal(zhProjDt.className, "sr-only", "项目标签用 sr-only 藏起，视觉上不占空间");
  assert.equal(zhProjDt.textContent, "项目");
  assert.equal(byTag(zhWork.children[0], "dd")[0].textContent, "d2-domain");
  assert.deepEqual(zhWork.children.slice(1).map((d) => [d.className, d.textContent]), [
    ["foot-tps", "TPS318 tok/s"],
    ["foot-start", `开始时间${i18n.formatWhen(vm.active.entries.find((e) => e.key === "run_work_tps").card.startedMs)}`],
  ]);
  assert.deepEqual(byTag(zhWork, "dt").map((n) => n.textContent), ["项目", "TPS", "开始时间"], "读屏可读到项目/TPS/开始时间");
  const enWork = footOf(enOpen.root, "title of run_work_tps");
  assert.equal(byTag(enWork.children[0], "dt")[0].className, "sr-only");
  assert.deepEqual(byTag(enWork, "dt").map((n) => n.textContent), ["Project", "TPS", "Started"], "英文读屏也可读到 Project");

  // 审查席位卡片同理显示最近 5 分钟值
  const zhSeat = footOf(zhOpen.root, "title of run_seat_live");
  assert.equal(byClass(zhSeat, "foot-tps")[0].textContent, "TPS64 tok/s");

  // 第 355 批：在跑、上游一个速度都还没报（null）→ 淡色 TPS —，悬停说明；报了但越界（< 0.05）仍整对不显示（不画 —、不画 0）
  const pendingFoot = footOf(zhOpen.root, "title of run_work_null");
  const pending = byClass(pendingFoot, "foot-tps");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].className, "foot-tps tps-pending");
  assert.equal(pending[0].textContent, "TPS—");
  assert.equal(pending[0].getAttribute("title"), i18n.t("zh", "tps.pending"));
  const tinyFoot = footOf(zhOpen.root, "title of run_work_tiny");
  assert.equal(byClass(tinyFoot, "foot-tps").length, 0);
  assert.doesNotMatch(tinyFoot.textContent, /TPS|tok\/s|—/);

  // 手机宽度不挤掉开始时间：项目格可截断、后面两格 flex: none 不换行
  const footProjRule = /\.card-foot \.foot-proj\s*\{([^}]*)\}/.exec(readV2("styles.css"))?.[1] ?? "";
  assert.match(footProjRule, /flex:\s*0 1 auto/);
  const footOtherRule = /\.card-foot div \+ div\s*\{([^}]*)\}/.exec(readV2("styles.css"))?.[1] ?? "";
  assert.match(footOtherRule, /flex:\s*none/);
  assert.match(footOtherRule, /white-space:\s*nowrap/);
});

test("第 313 批再续: 02 Working 空栏在有 verify/decide 任务时给单复数提示（与项目页同口径，按筛选无运行但别道在跑时不误报）；TD-473 阶段轨标签防挤压布局", async () => {
  const panoPostWorkCount = (bodies) => workers.buildPano(bodies, { refMs: GEN_MS }).stations
    .filter((s) => s.id === "verify" || s.id === "decide")
    .reduce((sum, s) => sum + s.n, 0);

  // 1) 单数（1 个 verify 中），无任何 worker 在干活
  const oneBodies = await chain(snapshotOf({
    runs: [
      snapRun("run_v1", {
        title: "Pending verify", deliveryRequested: true, terminalAt: ago(15 * MIN),
        delivery: snapDelivery({ verification: { status: "pending", reverify: NONE }, settlement: { status: "unsettled", reason: "verification_pending" }, settledAt: null, settledSeq: null }),
      }),
    ],
  }));
  const oneVm = await nowVmOf({ bodies: oneBodies });
  assert.equal(oneVm.postWork, 1);
  assert.equal(oneVm.postWork, panoPostWorkCount(oneBodies), "N 与项目页 verify+decide 同口径");
  assert.equal(byClass((await drawNow("en", {}, oneVm)).root, "lanes-none")[0].textContent, "No worker is working; 1 more task is being verified or awaiting acceptance (see Projects)");
  assert.equal(byClass((await drawNow("zh", {}, oneVm)).root, "lanes-none")[0].textContent, "没有 worker 在干活；另有 1 个任务在验证或等验收（见 项目 页）");

  // 2) 复数（1 verify + 1 decide，外加已完结不需受理的 run），仍只数 2 个
  const twoBodies = await chain(snapshotOf({
    runs: [
      snapRun("run_v2", {
        title: "Verify pending", deliveryRequested: true, terminalAt: ago(20 * MIN),
        delivery: snapDelivery({ verification: { status: "pending", reverify: NONE }, settlement: { status: "unsettled", reason: "verification_pending" }, settledAt: null, settledSeq: null }),
      }),
      snapRun("run_d2", {
        title: "Await decision", deliveryRequested: true, terminalAt: ago(25 * MIN),
        delivery: snapDelivery({ commit: COMMIT("b"), settledAt: ago(20 * MIN), settledSeq: 9 }),
      }),
      snapRun("run_done_plain", { title: "Plain finished", terminalAt: ago(30 * MIN) }),
    ],
  }));
  const twoVm = await nowVmOf({ bodies: twoBodies });
  assert.equal(twoVm.postWork, 2);
  assert.equal(twoVm.postWork, panoPostWorkCount(twoBodies), "与项目页 verify+decide 总数严格一致");
  assert.equal(byClass((await drawNow("en", {}, twoVm)).root, "lanes-none")[0].textContent, "No worker is working; 2 more tasks are being verified or awaiting acceptance (see Projects)");
  assert.equal(byClass((await drawNow("zh", {}, twoVm)).root, "lanes-none")[0].textContent, "没有 worker 在干活；另有 2 个任务在验证或等验收（见 项目 页）");

  // 2b) 只有旧失败或失败待主控处理时，不算"在验证或等验收"，02 Working 保持原空栏提示
  const oldFailBodies = await chain(snapshotOf({
    runs: [
      snapRun("run_old_fail", {
        title: "Old failed work",
        state: "failed",
        startedAt: ago(10 * DAY),
        terminalAt: ago(9 * DAY),
        lastEffectAt: ago(9 * DAY),
        failure: { category: "runtime_error", code: "nonzero_exit" },
      }),
      snapRun("run_verify_fail", {
        title: "Verify failed delivery",
        deliveryRequested: true,
        terminalAt: ago(2 * HOUR),
        delivery: snapDelivery({ verification: { status: "failed", reverify: NONE } }),
      }),
    ],
  }));
  const oldFailVm = await nowVmOf({ bodies: oldFailBodies });
  assert.equal(oldFailVm.postWork, 0, "旧失败与验证失败都不计入 postWork");
  assert.equal(byClass((await drawNow("en", {}, oldFailVm)).root, "lanes-none")[0].textContent, "No task is running here right now");
  assert.equal(byClass((await drawNow("zh", {}, oldFailVm)).root, "lanes-none")[0].textContent, "这里现在没有任务在跑");

  // 2c) 旧失败 + 1 个真实等待验收的交付：只数那 1 个真实交付，不把旧失败混进去
  const mixFailAndDelivery = await chain(snapshotOf({
    runs: [
      snapRun("run_old_fail_2", {
        title: "Old failed",
        state: "failed",
        startedAt: ago(10 * DAY),
        terminalAt: ago(9 * DAY),
        lastEffectAt: ago(9 * DAY),
        failure: { category: "runtime_error", code: "nonzero_exit" },
      }),
      snapRun("run_real_wait", {
        title: "Real delivery waiting",
        deliveryRequested: true,
        terminalAt: ago(20 * MIN),
        delivery: snapDelivery({ commit: COMMIT("d"), settledAt: ago(15 * MIN), settledSeq: 7 }),
      }),
    ],
  }));
  const mixFailVm = await nowVmOf({ bodies: mixFailAndDelivery });
  assert.equal(mixFailVm.postWork, 1, "只数 1 个真实待验收交付，排除旧失败");
  assert.equal(byClass((await drawNow("zh", {}, mixFailVm)).root, "lanes-none")[0].textContent, "没有 worker 在干活；另有 1 个任务在验证或等验收（见 项目 页）");

  // 3) 有别的车道在干活、只是当前选中的车道空闲（ui.pick）：02 仍显示原句而不误称"没有 worker 在干活"，且 active 非空时跳过计算 postWork
  const mixedBodies = await chain(snapshotOf({
    runs: [
      snapLive("run_busy_sol", { laneId: "sol", agentId: "sol" }),
      snapRun("run_wait_d", { deliveryRequested: true, terminalAt: ago(20 * MIN), delivery: snapDelivery({ settledAt: ago(15 * MIN), settledSeq: 4 }) }),
    ],
  }));
  const mixedVm = await nowVmOf({ bodies: mixedBodies });
  assert.equal(mixedVm.postWork, 0, "active 非空时不计算 postWork");
  const pickedVm = { ...mixedVm, quota: { ...mixedVm.quota, cells: [{ key: "sub:kimi", brand: null, title: "kimi", lanes: ["kimi"], runningByLane: {}, running: 0, ok: true, windows: [], balances: [], marks: [] }] } };
  assert.equal(byClass((await drawNow("en", { pick: "sub:kimi" }, pickedVm)).root, "lanes-none")[0].textContent, "No task is running here right now");
  assert.equal(byClass((await drawNow("zh", { pick: "sub:kimi" }, pickedVm)).root, "lanes-none")[0].textContent, "这里现在没有任务在跑");

  // 4) TD-473：阶段轨标签按容器宽设上限并允许换行/收紧字距，相邻格不重叠；unknown 仍保持虚线边框（既定样式）
  const css = readV2("styles.css");
  const stagesRule = /(?:^|\n)\.stages\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(stagesRule, /container-type:\s*inline-size/);
  assert.match(stagesRule, /width:\s*100%/);
  const stNameRule = /(?:^|\n)\.st-name\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(stNameRule, /width:\s*max-content/);
  assert.match(stNameRule, /max-width:\s*calc\(18cqi - 6px\)/);
  assert.match(stNameRule, /white-space:\s*normal/);
  assert.match(stNameRule, /text-align:\s*center/);
  assert.doesNotMatch(stNameRule, /white-space:\s*nowrap/);
  // The end names never wrap (Owner 12-17: "Lead's turn" on two lines); they grow inward from the edges.
  assert.match(css, /\.st:first-child \.st-name\s*\{[^}]*white-space:\s*nowrap[^}]*text-align:\s*left/);
  assert.match(css, /\.st:last-child \.st-name\s*\{[^}]*white-space:\s*nowrap[^}]*text-align:\s*right/);
  assert.match(css, /\.stages\.big \.st-name\s*\{[^}]*letter-spacing:\s*0\.03em/);
  assert.match(css, /\.st-future \.sym\s*\{[^}]*border:\s*2px solid var\(--line2\)/);
  assert.match(css, /\.st-unknown \.sym\s*\{[^}]*border:\s*2px dashed var\(--faint\)/);
});
