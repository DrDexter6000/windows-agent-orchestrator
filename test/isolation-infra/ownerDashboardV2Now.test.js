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
//                正在干（会审并成一张卡）、刚结束（没了结的在前）、车道格子。
//   V  views     画出来的节点：节标题编号、卡三行、"需要你"条、底栏/竖条/分段控件的
//                选中块只用 CSS 定位（html[data-page] / data-tab 属性）、菜单里的
//                语言与主题切换。
//
// 夹具纪律同其余看板测试：接口形状的值一律走真实服务端链。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import * as model from "../../src/owner-dashboard/v2/model.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, "..", "..", "src", "owner-dashboard", "v2");
const readV2 = (name) => readFileSync(join(V2, name), "utf8");

// ===== the real server chain =====

function drive(handler, { method = "GET", url = "/", headers = {} } = {}) {
  const req = { method, url, headers: { ...headers } };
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
    const r = await drive(s.handler, { url, headers: { authorization: `Bearer ${s.token}` } });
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

test("R1 the fragment grammar: #now / #map / #hist, default #now, run= on all three, project only on now/hist, section only on now", () => {
  assert.deepEqual([...model.PAGES], ["now", "map", "hist"]);
  assert.equal(model.DEFAULT_PAGE, "now");
  assert.deepEqual(model.parseHash("#now"), { page: "now", project: null, section: null, run: null, lane: null, type: null, status: null, health: null, q: "" });
  assert.deepEqual(model.parseHash("#map"), { page: "map", project: null, section: null, run: null, lane: null, type: null, status: null, health: null, q: "" });
  assert.deepEqual(model.parseHash("#hist"), { page: "hist", project: null, section: null, run: null, lane: null, type: null, status: null, health: null, q: "" });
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
  // section only on now, only the canonical value.
  assert.equal(model.parseHash("#now?section=need").section, "need");
  assert.equal(model.parseHash("#hist?section=need").section, null);
  assert.equal(model.parseHash("#now?section=nope").section, null);
  // hist-only filters.
  assert.equal(model.parseHash("#hist?lane=opus&type=code&status=running&health=silent&q=a3").lane, "opus");
  assert.equal(model.parseHash("#now?lane=opus").lane, null, "the filters belong to the History page alone");
});

test("R2 old links land: #overview → #map, #workers… → #hist with its filters, #attention… → #now landing on the Need-you section", () => {
  assert.equal(model.parseHash("#overview").page, "map");
  const hist = model.parseHash("#workers?project=shop-api&lane=opus&run=run_1");
  assert.equal(hist.page, "hist");
  assert.deepEqual([hist.project, hist.lane, hist.run], ["shop-api", "opus", "run_1"], "the filters and the open run survive the landing");
  const need = model.parseHash("#attention?project=shop-api&section=decide");
  assert.deepEqual([need.page, need.project, need.section], ["now", "shop-api", "need"], "decide lands on the Need-you section");
  assert.equal(model.parseHash("#attention?section=anomalies").section, "need", "anomalies live under the Need-you section too");
  // The canonical writing round-trips; a legacy hash is replaced at boot.
  assert.equal(model.formatHash(model.parseHash("#workers?project=shop-api")), "#hist?project=shop-api");
  assert.equal(model.formatHash(model.parseHash("#attention?section=decide")), "#now?section=need");
  assert.equal(model.formatHash(model.parseHash("#overview")), "#map");
  for (const hash of ["#now", "#map", "#hist", "#now?run=run_1", "#now?section=need&run=run_1", "#hist?project=shop-api&q=a3&run=run_1", "#map?run=run_1"]) {
    const ps = model.parseHash(hash);
    assert.equal(model.formatHash(ps), hash, `fixed point ${hash}`);
  }
  // The order is canonical: project, section, lane, type, status, health, q, run.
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
  // Without a decide item the same row is a delivery nobody took yet — not a wait: 拍板 is not observed (the row says "Done · delivery not taken yet").
  assert.deepEqual(marksOf(model.trackFromRow(row("run_rev"))), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "unknown" });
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
  assert.deepEqual(marksOf(model.trackFromRow(row("run_stop_late"))), { dispatch: "done", work: "done", deliver: "ended", verify: "done", decide: "unknown" }, "the delivery's own verification fact stays; the stop ends the delivery stage");
  assert.deepEqual(marksOf(model.trackFromRow(row("run_quiet_start"))), { dispatch: "done", work: "bad", deliver: "unknown", verify: "unknown", decide: "unknown" }, "no work observed: died at work all the same, but no claim that it worked");
  assert.deepEqual(marksOf(model.trackFromRow(row("run_pending"))), { dispatch: "current", work: "future", deliver: "future", verify: "future", decide: "future" });
  assert.deepEqual(marksOf(model.trackFromRow(row("run_adopted"))), { dispatch: "done", work: "done", deliver: "done", verify: "done", decide: "done" });
  assert.equal(model.trackFromRow(row("run_adopted")).current, null);
});

// =====================================================================
// D) THE DIAL
// =====================================================================

test("D1 the dial format: mm:ss under an hour, h:mm:ss above, negative clamps to 0, unreadable is empty", () => {
  assert.equal(i18n.formatDial(0), "00:00");
  assert.equal(i18n.formatDial(4_000), "00:04");
  assert.equal(i18n.formatDial(12 * 60_000 + 4_000), "12:04");
  assert.equal(i18n.formatDial(59 * 60_000 + 59_000), "59:59");
  assert.equal(i18n.formatDial((60 + 12) * 60_000 + 4_000), "1:12:04");
  assert.equal(i18n.formatDial(24 * HOUR + 730_000), "24:12:10");
  assert.equal(i18n.formatDial(-5), "00:00", "a clock behind the facts never runs backwards");
  for (const bad of [null, undefined, NaN, Infinity, "5"]) assert.equal(i18n.formatDial(bad), "");
});

// =====================================================================
// N) THE NOW PAGE MODEL
// =====================================================================

test("N1 buildNow: Need-you first (decide cards, then anomaly rows, the older than 7 days folded), then Running, then Finished, then Lanes", async () => {
  const vm = await nowVmOf();
  assert.equal(vm.need.decide.total >= 2, true, "the split review and the failed verification are waiting");
  assert.deepEqual(vm.need.decide.items.map((item) => item.section), ["decide", "decide"]);
  assert.deepEqual(vm.need.anomalies.items.every((item) => item.section === "anomalies"), true);
  assert.equal(vm.need.decide.legacy.length, 0);
  // Running keeps the existing order rule and merges a review's seats into ONE entry.
  const kinds = vm.active.entries.map((entry) => entry.kind);
  assert.ok(kinds.includes("group"), "the review's seats are one entry");
  const group = vm.active.entries.find((entry) => entry.kind === "group");
  assert.deepEqual(group.cards.map((card) => card.runId), ["run_s2", "run_k", "run_s1"], "seats by lane, then run id");
  // Finished: the unsettled deliveries first (newest end within them), then the settled ones by the newest end.
  assert.equal(vm.recent.entries[0].unsettled, true, "a waiting delivery is first");
  assert.equal(vm.recent.entries[1].unsettled, true, "both waiting deliveries lead");
  const settledEnds = vm.recent.entries.slice(2).map((entry) => (entry.kind === "card" ? entry.card.terminalMs : entry.terminalMs));
  assert.deepEqual(settledEnds, [...settledEnds].sort((a, b) => b - a), "newest end first within the settled rest");
  // Lanes come straight from the overview body.
  assert.ok(vm.lanes.length >= 1);
  const lane = vm.lanes.find((l) => l.laneKey === "kimi");
  assert.ok(lane, "the throttled lane is listed");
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
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1; this.value = "";
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0;
  }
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
const fakeDocument = { activeElement: null, createElement: (tag) => new FakeNode(tag), createTextNode: (text) => new FakeText(text) };
const fakeSelection = { rangeCount: 0, isCollapsed: true, anchorNode: null };
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => fakeSelection };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderTopbar, renderAlertBar, renderTabbar, renderMain, needQuote } = await import("../../src/owner-dashboard/v2/views.js");

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const region = () => { const node = new FakeNode("div"); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...Object.fromEntries(["navigate", "setLang", "setTheme", "openRun", "select", "toggleLegacy", "copyRef", "closeRun", "setTab", "toggleFiles", "toggleImage", "copyWorkerRef", "toggleMenu", "toggleCardFold"].map((n) => [n, rec(n)])),
  };
};

const psOf = (over = {}) => ({ page: "now", project: null, section: null, run: null, lane: null, type: null, status: null, health: null, q: "", ...over });

test("V1 the thin top bar: WAO + 看板, the freshness words (Live / Polling / Offline · last HH:MM), and the ⋯ menu with the language and theme switches", () => {
  const topbarOf = (over = {}) => ({
    page: "now",
    counts: { needsYou: 2, alerts: 1 },
    freshness: { kind: "polling", sinceMs: null },
    ...over,
  });
  const root = region();
  const actions = recorder();
  renderTopbar(root, topbarOf(), "en", actions, "dark", false);
  assert.equal(byClass(root, "brand")[0]?.textContent, "WAODashboard", "the brand and its small word");
  assert.deepEqual(byClass(root, "brand").map((n) => n.children[0].textContent), ["WAO"]);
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
  assert.deepEqual(buttons.map((b) => [b.textContent, b.getAttribute("aria-pressed")]), [["EN", "true"], ["中", "false"], ["Dark", "true"]]);
  buttons[1].click();
  assert.deepEqual(actions.calls.pop(), ["setLang", "zh"]);
  buttons[2].click();
  assert.deepEqual(actions.calls.pop(), ["setTheme", "light"]);
  // 中文: the words switch, the shape does not.
  const zh = region();
  renderTopbar(zh, topbarOf(), "zh", actions, "dark", true);
  assert.equal(byClass(zh, "brand-sub")[0]?.textContent, "看板");
  assert.deepEqual(byTag(byClass(zh, "menu")[0], "button").map((b) => [b.textContent, b.getAttribute("aria-pressed")]), [["EN", "false"], ["中", "true"], ["深色", "true"]]);
  // The old nav buttons and counts are gone from the bar.
  assert.equal(byClass(root, "nav-btn").length, 0);
  assert.equal(byClass(root, "badge").length, 0);
});

test("V2 the freshness words: Live while fresh, Polling while nothing is loaded yet, Offline · last HH:MM when stale", () => {
  const words = (freshness, lang = "en") => {
    const root = region();
    renderTopbar(root, { page: "now", counts: null, freshness }, lang, recorder(), "dark", false);
    return byClass(root, "fresh")[0].textContent;
  };
  const at = new Date(2026, 11, 6, 12, 4).getTime();
  assert.match(words({ kind: "polling", sinceMs: null }), /Live/);
  assert.match(words({ kind: "loading", sinceMs: null }), /Polling/);
  assert.equal(words({ kind: "stale", sinceMs: at }), `Offline · last ${i18n.formatClock(at)}`);
  assert.equal(words({ kind: "stale", sinceMs: at }, "zh"), `已断开 · 最后 ${i18n.formatClock(at)}`);
  assert.equal(words({ kind: "stale", sinceMs: null }), "Offline");
  assert.equal(words({ kind: "polling", sinceMs: null }, "zh"), "实时");
  assert.equal(words({ kind: "loading", sinceMs: null }, "zh"), "轮询");
  assert.equal(words({ kind: "idle", sinceMs: null }), "");
});

test("V3 the Need-you bar: one solid accent block with the count and the two sentences, a button to the Need-you section; hidden when there is nothing; it takes the quiet flag", () => {
  const alertVm = (needsYou, alerts) => ({ counts: needsYou === null ? null : { needsYou, alerts }, fresh: { kind: "polling", sinceMs: null } });
  const draw = (vm, lang = "en") => {
    const root = region();
    const actions = recorder();
    renderAlertBar(root, vm, lang, actions);
    return { root, actions };
  };
  // Nothing: the bar says so (the app hides the region).
  const calm = draw(alertVm(0, 0));
  assert.equal(byClass(calm.root, "alert").length, 0);
  // Something: 需要你 [3] 2 awaiting · 1 in trouble › (textContent joins without spaces)
  const busy = draw(alertVm(2, 1));
  const bar = byClass(busy.root, "alert")[0];
  assert.equal(bar.tag, "button");
  assert.equal(byClass(bar, "alert-k")[0].textContent, "Needs you");
  assert.equal(byClass(bar, "alert-n")[0].textContent, "3");
  assert.equal(byClass(bar, "alert-x")[0].textContent, "2 awaiting your decision · 1 in trouble");
  assert.equal(byClass(bar, "alert-go")[0].textContent, "›");
  bar.click();
  assert.deepEqual(busy.actions.calls.pop(), ["navigate", "now", null, "need"]);
  const zh = draw(alertVm(2, 1), "zh");
  assert.equal(byClass(zh.root, "alert-k")[0].textContent, "需要你");
  assert.equal(byClass(zh.root, "alert-x")[0].textContent, "2 件等主控拍板 · 1 件出了状况");
  // Only decide items: the trouble sentence is left out.
  assert.equal(byClass(draw(alertVm(2, 0)).root, "alert-x")[0].textContent, "2 awaiting your decision");
  // No data yet: no bar.
  assert.equal(byClass(draw(alertVm(null, null)).root, "alert").length, 0);
});

test("V4 the tab bar: three numbered tabs (01 Now / 02 Map / 03 History); the selected one is a full solid accent cell (quiet: soft block with an outline), no sliding block", () => {
  const root = region();
  const actions = recorder();
  renderTabbar(root, "now", "en", actions);
  const tabs = byClass(root, "tab");
  assert.deepEqual(tabs.map((b) => b.textContent), ["01Now", "02Map", "03History"]);
  assert.deepEqual(tabs.map((b) => b.getAttribute("data-tab")), ["now", "map", "hist"]);
  assert.deepEqual(tabs.map((b) => b.getAttribute("aria-current")), ["page", null, null]);
  assert.equal(byClass(root, "hl").length, 0, "no sliding block: the cell itself carries the state");
  tabs[1].click();
  assert.deepEqual(actions.calls.pop(), ["navigate", "map", null, null]);
  const zh = region();
  renderTabbar(zh, "hist", "zh", actions);
  assert.deepEqual(byClass(zh, "tab").map((b) => b.textContent), ["01现在", "02全景", "03历史"]);
  assert.deepEqual(byClass(zh, "tab").map((b) => b.getAttribute("aria-current")), [null, null, "page"]);
  const css = readV2("styles.css");
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{[^}]*background:\s*var\(--accent\)/s);
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{[^}]*color:\s*var\(--on-accent\)/s);
  assert.match(css, /\[data-quiet="true"\][^{]*\.tab\[aria-current="page"\][^{]*\{[^}]*background:\s*var\(--accent-soft\)/s);
  assert.match(css, /\[data-quiet="true"\][^{]*\.tab\[aria-current="page"\][^{]*\{[^}]*color:\s*var\(--accent\)/s);
  assert.match(css, /@media \(min-width:\s*900px\)/, "the rail layout joins at 900px");
});

test("V5 the Now page: numbered section headers, the decide cards with a copy box, the anomaly rows, the lanes grid; empty sections are not drawn", async () => {
  const root = region();
  const actions = recorder();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", { selected: null, legacyOpen: { decide: false, anomalies: false }, resolvedOpen: false, copy: null, startingOpen: false }, actions);
  // Numbered sections in order, none empty.
  const secs = byClass(root, "sec");
  assert.deepEqual(secs.map((s) => [byTag(s, "em")[0]?.textContent, byTag(s, "b")[0]?.textContent]), [["01", "Needs you"], ["02", "Running"], ["03", "Finished"], ["04", "Lanes"]]);
  // The Need-you section is focusable by code (the landing).
  const needTitle = find(root, (n) => n.getAttribute("data-section-title") === "need")[0];
  assert.ok(needTitle, "the Need-you header carries the landing mark");
  assert.equal(needTitle.getAttribute("tabindex"), "-1");
  // Wide: the selected run's own card carries the accent outline (ui.run = the fragment's run).
  const runId = vm.active.entries[0].kind === "card" ? vm.active.entries[0].card.runId : vm.active.entries[0].cards[0].runId;
  renderMain(root, vm, "en", { selected: null, legacyOpen: { decide: false, anomalies: false }, resolvedOpen: false, copy: null, startingOpen: false, folds: {}, run: runId }, actions);
  const openCards = byClass(root, "card").filter((card) => card.className.split(" ").includes("card-open"));
  assert.equal(openCards.length, 1, "exactly the open run's card is outlined");
  renderMain(root, vm, "en", { selected: null, legacyOpen: { decide: false, anomalies: false }, resolvedOpen: false, copy: null, startingOpen: false }, actions);
  assert.equal(byClass(root, "card").filter((card) => card.className.split(" ").includes("card-open")).length, 0);
  // The decide cards: three lines + a copy box + a details fold.
  const cards = byClass(root, "card");
  const hasFk = (card, prefix) => find(card, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith(prefix)).length > 0;
  const needCards = cards.filter((card) => hasFk(card, "need:"));
  assert.equal(needCards.length, vm.need.decide.items.length, "one card per decide item");
  const first = needCards[0];
  assert.equal(byClass(first, "card-r1").length, 1, "line 1");
  assert.equal(byClass(first, "card-r2").length, 1, "line 2");
  const copyBox = byClass(first, "copybox")[0];
  assert.ok(copyBox, "the copy box");
  const copyBtn = byTag(copyBox, "button")[0];
  copyBtn.click();
  const call = actions.calls.pop();
  assert.equal(call[0], "copyRef");
  assert.equal(call[1].id, vm.need.decide.items[0].id);
  assert.ok(typeof call[2] === "string" && call[2].endsWith(call[1].ref), "the copied phrase ends with the reference");
  // The split review's card shows its seats, not a track; the other card shows the track.
  const seatsCards = needCards.filter((card) => byClass(card, "seat").length > 0);
  const trackCards = needCards.filter((card) => byClass(card, "stages").length > 0);
  assert.equal(seatsCards.length, 1);
  assert.equal(trackCards.length, 1);
  // Anomaly rows: compact, one per anomaly, not cards.
  const anomRows = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("anom:"));
  assert.equal(anomRows.length, vm.need.anomalies.items.length, "one compact row per anomaly");
  // Running cards (the review merged into one; the Starting ones are cards too).
  const activeCards = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("card:"));
  assert.equal(activeCards.length, vm.active.entries.length + vm.starting.cards.length, "one card per unfinished entry");
  // Lanes grid.
  const lanes = byClass(root, "lanes")[0];
  assert.equal(byClass(lanes, "lanechip").length, vm.lanes.length);
  // Card line 2 opens with the lane name, then the sentence.
  const laneWord = vm.need.decide.items[0].workers[0]?.lane;
  assert.ok(typeof laneWord === "string" && laneWord.length > 0, "the decide item carries its lane");
  assert.ok(byClass(first, "card-r2")[0].textContent.includes(laneWord + " · "), "line 2 opens with the lane name");
  // The copy box shows only the human sentence — the machine reference rides in the copied text.
  const boxText = find(byClass(first, "copybox")[0], (n) => n.className.split(" ").includes("copy-say"))[0].textContent;
  const fullQuote = needQuote(vm.need.decide.items[0], "en");
  assert.ok(fullQuote.endsWith(vm.need.decide.items[0].ref), "the copied text ends with the reference");
  assert.equal(boxText, fullQuote.slice(0, fullQuote.length - vm.need.decide.items[0].ref.length - 1), "the box shows only the sentence");
  assert.ok(!boxText.includes("run_"), "no machine reference on screen");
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
});

test("V6 opening a run from any page goes through the fragment (openRun); the details fold and the anomaly row both name it", async () => {
  const root = region();
  const actions = recorder();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", { selected: null, legacyOpen: { decide: false, anomalies: false }, resolvedOpen: false, copy: null, startingOpen: false }, actions);
  const openRun = (node) => { node.click(); const call = actions.calls.pop(); return call; };
  const cardBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("card:"))[0];
  const cardCall = openRun(cardBtn);
  assert.deepEqual([cardCall[0], cardCall[1]], ["openRun", cardBtn.getAttribute("data-fk").slice("card:".length)]);
  const anomBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("anom:"))[0];
  const anomCall = openRun(anomBtn);
  assert.equal(anomCall[0], "openRun");
  assert.equal(typeof anomCall[1], "string");
  assert.match(anomCall[1], /^run_/, "a run-backed anomaly row opens that run");
  const recentBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:"))[0];
  const recentCall = openRun(recentBtn);
  assert.deepEqual([recentCall[0], recentCall[1]], ["openRun", recentCall[1] && recentBtn.getAttribute("data-fk").slice("row:".length)]);
  // The details fold toggles without leaving the page.
  const foldBtn = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("acc:"))[0];
  assert.ok(foldBtn, "the details fold");
  foldBtn.click();
  assert.deepEqual(actions.calls.pop()[0], "toggleCardFold");
});

test("W1 the top bar and the Need-you bar live INSIDE the list column (rail | list column | detail column)", () => {
  const html = readV2("index.html");
  const colAt = html.indexOf('id="listcol"');
  const topAt = html.indexOf('id="topbar"');
  const alertAt = html.indexOf('id="alert"');
  const closeAt = html.indexOf("</main>");
  assert.ok(colAt > 0, "the list column exists");
  assert.ok(topAt > colAt && topAt < closeAt, "the top bar is inside the list column (not across the window)");
  assert.ok(alertAt > topAt && alertAt < closeAt, "the Need-you bar is inside the list column too");
});

test("W2 narrow: an open detail takes the whole screen — the list column (top bar and Need-you bar with it) is hidden", () => {
  const css = readV2("styles.css");
  assert.match(css, /html\[data-detail="open"\] \.listcol \{ display: none; \}/);
  assert.match(css, /html\[data-detail="open"\] \.detailcol \{ display: block; \}/);
});

test("W3 dial durations: dial clock under 24h, day words above — never 151:17:37", () => {
  const DAY = 86_400_000;
  assert.equal(i18n.formatDialText("en", 12 * 60_000 + 4_000), "12:04");
  assert.equal(i18n.formatDialText("zh", 12 * 60_000 + 4_000), "12:04");
  assert.equal(i18n.formatDialText("en", DAY + 2 * 3_600_000), "1d 2h");
  assert.equal(i18n.formatDialText("zh", DAY + 2 * 3_600_000), "1 天 2 小时");
  assert.equal(i18n.formatDialText("en", 6 * DAY + 7 * 3_600_000), "6d 7h");
  assert.equal(i18n.formatDialText("zh", 6 * DAY + 7 * 3_600_000), "6 天 7 小时");
  assert.equal(i18n.formatDialText("en", 151 * 3_600_000 + 17 * 60_000), "6d 7h", "151:17:37 never appears");
});

test("W4 a running card with no activity time says so — no dash", async () => {
  const bodies = await chain(snapshotOf({ runs: [snapLive("run_none", { title: "No signal", startedAt: ago(MIN), lastEffectAt: null })] }));
  const at = (lang) => {
    const root = region();
    renderMain(root, workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }, null), lang, { selected: null, legacyOpen: { decide: false, anomalies: false }, resolvedOpen: false, copy: null, startingOpen: false, folds: {} }, recorder());
    return byClass(find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("card:run_none"))[0].parentNode, "card-r2")[0].textContent;
  };
  const en = at("en");
  assert.match(en, /no activity yet/);
  assert.ok(!en.includes("—"), "no dash is drawn");
  assert.match(at("zh"), /还没有动静/);
});

test("W5 the mini stage track names its stages and always carries the right-hand stage word", async () => {
  const root = region();
  const vm = await nowVmOf();
  const ui = { selected: null, legacyOpen: { decide: false, anomalies: false }, resolvedOpen: false, copy: null, startingOpen: false, folds: {} };
  renderMain(root, vm, "en", ui, recorder());
  const track = byClass(root, "stages").find((t) => !t.className.split(" ").includes("big"));
  assert.ok(track, "a mini track on a card");
  assert.deepEqual(byClass(track, "st-name").map((n) => n.textContent), ["Dispatch", "Work", "Deliver", "Verify", "Decide"], "every square is named (the Owner cannot read bare squares)");
  const lab = byClass(track, "stlab")[0];
  assert.ok(lab && lab.textContent.length > 0, "the right-hand stage word is ALWAYS there");
  assert.doesNotMatch(readV2("styles.css"), /\.stages\.mini \.st \.sym[^}]*width:\s*10px/);
  assert.match(readV2("styles.css"), /\.sym-mark-unknown \{ background: none; border: 2px dashed var\(--faint\); \}/);
  const zh = region();
  renderMain(zh, vm, "zh", ui, recorder());
  assert.deepEqual(byClass(byClass(zh, "stages").find((t) => !t.className.split(" ").includes("big")), "st-name").map((n) => n.textContent), ["派活", "干活", "交付", "验证", "拍板"]);
});

test("W6 the copy box column can never flow under the button: the column shrinks, the sentence clips, the hint stacks under it", () => {
  const rule = /\.copybox \.q\s*\{([^}]*)\}/.exec(readV2("styles.css"))[1];
  assert.match(rule, /min-width:\s*0/, "the column can shrink");
  const say = /\.copybox \.q \.copy-say\s*\{([^}]*)\}/.exec(readV2("styles.css"))[1];
  assert.match(say, /overflow:\s*hidden/, "the sentence is the line that clips");
  assert.match(say, /text-overflow:\s*ellipsis/);
  const hint = /\.copybox \.copy-hint\s*\{([^}]*)\}/.exec(readV2("styles.css"))[1];
  assert.match(hint, /display:\s*block/, "the hint sits under the sentence, never beside it");
});

test("W7 the page scrolls as one — no inner column scrollbars; scrollbars are thin, square, quiet", () => {
  const css = readV2("styles.css");
  assert.ok(!/\.col\s*\{[^}]*overflow:\s*auto/.test(css), "the columns are not their own scroll regions");
  assert.match(css, /html \{[^}]*scrollbar-gutter:\s*stable/s);
  assert.match(css, /scrollbar-width:\s*thin/);
  assert.match(css, /scrollbar-color:\s*var\(--line2\)\s*transparent/);
  assert.match(css, /::-webkit-scrollbar \{[^}]*width:\s*4px/s);
  assert.match(css, /::-webkit-scrollbar-thumb \{[^}]*background:\s*var\(--line2\)/s);
  assert.match(css, /::-webkit-scrollbar-thumb:hover \{[^}]*background:\s*var\(--mute\)/s);
  assert.match(css, /\.sb-panel \{[^}]*padding-bottom:\s*(?:[7-9]\d|\d{3})px/s);
  assert.match(css, /\.sb-foot \{[^}]*position:\s*sticky/s);
});

test("W8 the three detail tabs render into the SAME container, and it is not its own scroll region", async () => {
  const { renderSidebar } = await import("../../src/owner-dashboard/v2/sidebarview.js");
  const track = { cells: ["dispatch", "work", "deliver", "verify", "decide"].map((id, i) => ({ id, mark: i === 0 ? "done" : i === 1 ? "current" : "future" })), current: "work", dead: null };
  const dvm = { kind: "detail", runId: "run_tabs", note: null, ref: "run_tabs", title: "Tabs", subtitle: null, type: "code", lane: "glm-pro", projectName: "shop-api", elapsedMs: 1000, refMs: GEN_MS, health: { terminal: false, word: "progress", tone: "run", progressAgoMs: 1000, heartbeatAgoMs: null, failure: null }, status: model.runStatusOf({ state: "running", stage: "active", liveness: "progress" }), track, notes: { startingAgeMs: null, startingSlow: false, stageUnknown: false }, round: null, problem: null, consult: null, defaultTab: "activity", deliverable: { kind: "none" }, brief: { present: false, text: "", truncated: false, keptChars: 0, totalChars: 0 }, stale: false };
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
  assert.match(css, /scrollbar-gutter:\s*stable/);
});

test("V7 the guard's own words: no Animated word, the reduced-motion rule exists, and the seg/tab highlight slides are CSS transitions on transform", () => {
  const css = readV2("styles.css");
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  // The seg positions its block per tab.
  for (const tab of ["activity", "deliverable", "brief"]) {
    assert.match(css, new RegExp(`\\.seg\\[data-tab="${tab}"\\][^{]*\\.hl`), `.seg[data-tab=${tab}] positions the block`);
  }
  // No shadows anywhere (the quiet selection uses a border, not an inset shadow) — except the one floating
  // filter menu (236c), whose single shadow tier is drawn with --pop-shadow.
  assert.doesNotMatch(css.replace(/\.wk-ddm \{[^}]*\}/, ""), /box-shadow|text-shadow|drop-shadow/);
});
