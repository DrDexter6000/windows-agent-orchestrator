// test/isolation-infra/ownerDashboardV2MapHist.test.js
//
// Batch 235b: the Map page (projects → runs, after the Owner's prototype) and the History page
// (search + chip filters + one compact column of rows), plus the six leftovers of the 235a
// acceptance round:
//   A  wide: an open detail never hides the list column (the full-screen rule is narrow-only)
//   B  the detail panel's top-right dial (waiting counts from the delivery, in the cards' words)
//   D  the activity stream bar: spacing between the square and its words, row inside the margins
//   E  the copy box: the sentence on one line, the hint under it, the button on the right
//   F  the Now page's finished section: the first eight, the rest behind a History link
//   W  the wording sweep: no Attention/anomalies/liveness/unsettled/settle; zh without English UI words
//
// Fixture discipline (the batches' rule): the list rows and attention items are the real
// /api/overview, /api/workers and /api/attention bodies through the real server; the panel body is
// projectWorkerDetail's real output for fixture transcripts. Deterministic: no network, no browser.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { projectWorkerDetail } from "../../src/application/ownerWorkerDetail.js";
import * as model from "../../src/owner-dashboard/v2/model.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as views from "../../src/owner-dashboard/v2/views.js";
import * as detail from "../../src/owner-dashboard/v2/detail.js";
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";
import { OWNER_ATTENTION_DECIDE_KINDS } from "../../src/application/ownerAttention.js";
import { cardsOpen } from "./ownerDashboardV2PanoWorld.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, "..", "..", "src", "owner-dashboard", "v2");
const readV2 = (name) => readFileSync(join(V2, name), "utf8");
const cssSource = readV2("styles.css");
const cssRule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(cssSource)?.[1] ?? "";
/** The body of one top-level @media block (its inner rules end indented; the block closes at column 0). */
const mediaBlock = (query) => new RegExp(`@media ${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([\\s\\S]*?)\\r?\\n\\}\\r?\\n`).exec(cssSource)?.[1] ?? "";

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

const GEN = "2026-11-26T10:42:18.000Z";
const GEN_MS = Date.parse(GEN);
const MIN = 60_000;
const HOUR = 60 * MIN;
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
    const r = await drive(s.handler, { url, headers: {} });
    assert.equal(r.status, 200, url);
    return JSON.parse(r.body);
  };
  return { overview: await get("/api/overview"), workers: await get("/api/workers"), attention: await get("/api/attention"), get };
}

/**
 * The shop: a waiting delivery review with three seats (two answered), a running pair, a starting
 * run, a finished pair with one settled delivery waiting for the Lead, one failed run — the shape
 * the Now file's fixture draws, lean enough to count entries by hand.
 */
function shopSnapshot() {
  const runs = [
    snapLive("run_r1", { title: "Migrate orders table", startedAt: ago(38 * MIN), lastEffectAt: ago(40 * MIN) }),
    snapLive("run_r2", { laneId: "opus", agentId: "opus", title: "Refactor payment module", startedAt: ago(20 * MIN), lastEffectAt: ago(20_000) }),
    snapLive("run_st", { title: "Warm up", state: "pending", stage: "starting", startedAt: ago(20_000), lastEffectAt: null }),
    snapRun("run_rev", { title: "Order export", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(HOUR), settledSeq: 7 }) }),
    snapRun("run_s1", { title: "Seat one", laneId: "sol", agentId: "sol", taskType: "delivery_review", terminalAt: ago(40 * MIN), terminalSeq: 12 }),
    snapRun("run_s2", { title: "Seat two", laneId: "astra", agentId: "astra", taskType: "delivery_review", terminalAt: ago(30 * MIN), terminalSeq: 14 }),
    snapLive("run_k", { title: "Delivery review: order export", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(6 * MIN), lastEffectAt: ago(5 * MIN) }),
    snapRun("run_pay", { title: "Refactor payment module", deliveryRequested: true, terminalAt: ago(HOUR), delivery: snapDelivery({ commit: COMMIT("b"), verification: { status: "failed", reverify: NONE }, settledAt: ago(12 * MIN), settledSeq: 52 }) }),
    snapRun("run_done1", { title: "Done one", terminalAt: ago(HOUR) }),
    snapRun("run_fail", { title: "Broke", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
  ];
  return snapshotOf({
    runs,
    consults: [snapConsult({ seats: [snapSeat("run_s1", "PASS"), snapSeat("run_s2", "FIX_FIRST"), snapSeat("run_k", null)] })],
    projects: [snapProject("shop-api")],
  });
}

let shopOnce = null;
const getShop = () => (shopOnce ??= chain(shopSnapshot()));

const OK = (body) => ({ ok: true, body });
const OVERVIEW = "/api/overview";
const WORKERS = "/api/workers";
const ATTENTION = "/api/attention";
const netOf = (bodies, prev = model.INITIAL_NET, nowMs = GEN_MS) => {
  const byPath = { [OVERVIEW]: bodies.overview, [WORKERS]: bodies.workers, [ATTENTION]: bodies.attention };
  let net = prev;
  for (const name of ["now", "map", "hist"]) {
    const paths = model.endpointsFor(name);
    net = model.applyCycle(net, { page: name, paths, results: paths.map((path) => OK(byPath[path.split("?")[0]])) }, nowMs);
  }
  return net;
};
const visitFirst = () => ({ kind: "first", cutoffMs: null });
const mainOf = async (page, bodies = null) => model.buildMain({ net: netOf(bodies ?? await getShop()), page, project: null, visit: visitFirst(), nowMs: GEN_MS });

/** The map page's vm: buildMain's map result (the blocks' ordering facts) plus the runs per project. */
const mapVmOf = async (bodies = null) => workers.mapPage(await mainOf("map", bodies));

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}

class FakeNode {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = new Map(); this.listeners = new Map();
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1; this.value = "";
    // The usage bars' widths are CSSOM writes (the page's one allowed way); the fake records them here.
    this.style = {}; this.rect = null; this.rects = null;
  }
  // Measured only where the P6/P7 tests lay a box out (the fake DOM has no layout engine).
  getBoundingClientRect() {
    assert.ok(this.rect !== null, `measured before it was laid out: ${this.className || this.tag}`);
    return this.rect;
  }
  getClientRects() {
    assert.ok(this.rects !== null, `measured before it was laid out: ${this.className || this.tag}`);
    return this.rects;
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
  addEventListener(event, fn) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]); }
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click" }); }
  fire(event, payload) { for (const fn of this.listeners.get(event) ?? []) fn({ type: event, target: this, ...payload }); }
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

const fakeSelection = {
  rangeCount: 0, isCollapsed: true, anchorNode: null, ranges: [],
  removeAllRanges() { this.ranges = []; this.rangeCount = 0; this.isCollapsed = true; this.anchorNode = null; },
  addRange(range) { this.ranges.push(range); this.rangeCount = 1; this.isCollapsed = false; this.anchorNode = range.node; },
};
const fakeDocument = {
  activeElement: null, createElement: (tag) => new FakeNode(tag), createElementNS: (ns, tag) => new FakeNode(tag), createTextNode: (text) => new FakeText(text),
  // Only the copy-refused fallback selects its text (selectRefText); the fake range remembers its node.
  createRange: () => ({ node: null, selectNodeContents(node) { this.node = node; } }),
};
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => fakeSelection };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderMain, needQuote: viewsNeedQuote, selectRefText } = await import("../../src/owner-dashboard/v2/views.js");
const { renderWorkersPage } = await import("../../src/owner-dashboard/v2/workersview.js");
const { renderSidebar } = await import("../../src/owner-dashboard/v2/sidebarview.js");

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
    ...Object.fromEntries(["navigate", "setFilter", "setQuery", "setLang", "setTheme", "openRun", "toggleLegacy", "copyRef", "closeRun", "setTab", "toggleFiles", "toggleImage", "copyWorkerRef", "toggleMenu", "toggleCardFold", "toggleStarting", "toggleDropdown", "closeDropdown", "togglePano", "togglePanoRest", "copyOpenFailures", "toggleMore", "setPeriod", "toggleTkBy"].map((n) => [n, rec(n)])),
  };
};
const SUI = (over = {}) => ({ tab: null, filesOpen: false, imageOpen: null, copy: null, ...over });
const UI0 = (over = {}) => ({ selected: null, legacyOpen: { wait: false }, resolvedOpen: false, copy: null, startingOpen: false, folds: {}, pick: null, brands: {}, ...over });
/** `tk` is the usage card's own state, the app's: the window, whether the route has answered, the fold, the picked view. */
const pageOf = (vm, lang = "en", actions = recorder(), openKey = null, tk = null) => {
  const root = region();
  renderWorkersPage(root, vm, lang, actions, openKey, null, {}, tk);
  return { root, actions };
};

// =====================================================================
// A) wide: an open detail never hides the list column
// =====================================================================

test("A1 the full-screen detail is a NARROW rule only: wide keeps all three columns beside each other", () => {
  const narrow = mediaBlock("(width < 900px)");
  assert.match(narrow, /html\[data-detail="open"\] \.listcol\s*\{\s*display:\s*none/, "narrow: an open detail hides the list column (the top bar goes with it)");
  assert.match(narrow, /html\[data-detail="open"\] \.detailcol\s*\{\s*display:\s*block/, "narrow: the detail takes the screen");
  // The rules live ONLY inside the narrow block: neither the global area nor the wide block hides the list.
  assert.doesNotMatch(cssSource.split("@media")[0], /data-detail/, "no full-screen detail rule outside a media block");
  assert.doesNotMatch(mediaBlock("(min-width: 900px)"), /data-detail/, "wide: no rule hides the list when a detail is open");
  // Wide shows the open card's outline instead (the selection's place on a three-column screen).
  assert.match(cssRule(".card-open"), /border-color:\s*var\(--accent\)/);
});

// =====================================================================
// B) the detail panel's top-right dial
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

/** A delivered run's events; `t0` moves the whole transcript, so a delivery can sit days back. */
function deliveredEvents(runId, { status = "passed", decision = null, files = FILES, commit = COMMIT("c"), verified = true, continuation = null, headOver = {}, t0 = T0 } = {}) {
  const b = builder(runId);
  head(b, { deliveryRequested: true, continuation, ...headOver, at: t0 });
  working(b, t0 + 3000);
  say(b, t0 + 4000, "I implemented everything and all tests pass.");
  terminal(b, t0 + 5000);
  b.clock(t0 + 6000).add("run.delivery_created", { delivery: deliveryRef(runId, { files, commit }) });
  if (verified) b.clock(t0 + 7000).add(`run.delivery_verification_${status}`, { delivery: verifiedRef(runId, status, { files, commit }) });
  if (decision) {
    b.clock(t0 + 8000).add(`run.delivery_${decision}`, {
      delivery: { ...verifiedRef(runId, "passed", { files, commit }), acceptance: { status: decision, reviewerType: "lead_agent" } },
      deliveryCommit: commit,
      reason: "lead decision",
    });
  }
  return b.events;
}

const proveOk = async ({ changedFiles }) => ({ ok: true, stats: new Map(changedFiles.map((file, i) => [file, { added: 10 + i, deleted: i, binary: false }])) });

/** The /api/worker body the server answers: status fields + projectWorkerDetail's real DTO. */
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

test("B1 the panel's top-right dial: waiting counts from the delivery's settle moment in the cards' words (never empty), still running counts from the start", async () => {
  // 等拍板的前提：交付已收口、分支还在、等待超过了 decide 窗口——服务端才会派生 awaiting_decision。
  const row = finishedRow("run_waitB", { delivery: snapDelivery({ settledAt: iso(GEN_MS - 3 * HOUR - 7000), settledSeq: 9 }) });
  const body = await bodyOf({ run: row, events: deliveredEvents("run_waitB", { t0: GEN_MS - 3 * HOUR }), runs: [row] });
  const vm = panelOf(body);
  assert.equal(vm.track.current, "decide", "fixture: the run waits for the Lead");
  const root = region();
  const actions = recorder();
  renderSidebar(root, vm, "en", SUI(), [], {}, actions);
  const dial = byClass(root, "stat-dial")[0];
  const text = dial.textContent;
  assert.match(text, /^waiting \d/, `the wait, in the cards' words, at the panel's right (got ${JSON.stringify(text)})`);
  assert.equal(find(root, (n) => n.attrs.get("data-dialkind") === "wait").length, 1, "it is a live wait dial, not a frozen word");
  const zh = region();
  renderSidebar(zh, vm, "zh", SUI(), [], {}, recorder());
  assert.match(byClass(zh, "stat-dial")[0].textContent, /^已等 \d/, "same in Chinese (the timer carries its prefix)");
  // A day and more: the day words (never 36:10:00).
  const oldRow = finishedRow("run_waitB2", { startedAt: iso(GEN_MS - 31 * HOUR), terminalAt: iso(GEN_MS - 30 * HOUR), lastEffectAt: iso(GEN_MS - 30 * HOUR - 1000), lastVitalAt: iso(GEN_MS - 30 * HOUR), delivery: snapDelivery({ settledAt: iso(GEN_MS - 30 * HOUR + 6000), settledSeq: 12 }) });
  const oldBody = await bodyOf({ run: oldRow, events: deliveredEvents("run_waitB2", { t0: GEN_MS - 30 * HOUR }), runs: [oldRow] });
  const oldRoot = region();
  renderSidebar(oldRoot, panelOf(oldBody), "zh", SUI(), [], {}, recorder());
  assert.match(byClass(oldRoot, "stat-dial")[0].textContent, /天/, "above a day the panel reads day words");
});

// =====================================================================
// D) the stream bar: spacing, margins
// =====================================================================

test("D1 the Activity bar keeps its content off the page margins (no follow line, no stream row any more: the 动 / 静 mark lives in the filter row)", () => {
  assert.equal(cssRule(".act-follow"), "", "the old follow line (square + words) has no rule left");
  assert.equal(cssRule(".act-stream"), "", "the old stream-status row has no rule left");
  const bar = cssRule(".act-sticky");
  assert.match(bar, /padding:\s*6px var\(--pad\) 8px/, "the bar's content sits one gutter in, so the pulse rings stay inside it");
  assert.match(bar, /margin:\s*0 calc\(var\(--pad\) \* -1\)/, "its own face reaches the column's edges (the rows scrolling under it must not show beside it), the content does not");
});

// =====================================================================
// E) the copy line: gone from the Now page; the detail head keeps the same sentence
// =====================================================================

test("E1 the waiting row carries no copy box any more: the Copy for the Lead lives in the detail head, with the same sentence and its reference; the row is one button", async () => {
  const bodies = await getShop();
  const vm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });
  const root = region();
  renderMain(root, vm, "en", UI0({ folds: { "sec:wait": true } }), recorder());
  assert.equal(byClass(root, "copybox").length, 0, "no copy box on the page");
  const row = byClass(root, "row").find((node) => node.getAttribute("data-fk")?.startsWith("need:"));
  assert.ok(row, "a waiting row");
  assert.equal(row.tag, "button");
  assert.equal(byTag(row, "button").length, 0, "the whole row is the one button");
  const item = vm.wait.items[0];
  const sentence = viewsNeedQuote(item, "en");
  assert.ok(sentence.endsWith(item.ref), "the sentence still ends with the reference");
  assert.equal(cssRule(".copybox"), "", "the copy box's stylesheet is gone");
});

// =====================================================================
// F) the finished section: the first five of the last two hours, the rest on History
// =====================================================================

function wideFinishedSnapshot(plain = 11) {
  const runs = [
    // The newest-created one first in the section (240: creation, not "unsettled first"), then the plain runs.
    snapRun("run_u0", { title: "Undecided", deliveryRequested: true, startedAt: ago(20 * MIN), terminalAt: ago(15 * MIN), delivery: snapDelivery({ settledAt: ago(10 * MIN), settledSeq: 3 }) }),
    ...Array.from({ length: plain }, (_, i) => snapRun(`run_f${String(i).padStart(2, "0")}`, { title: `Finished ${i}`, startedAt: ago((i + 2) * 20 * MIN), terminalAt: ago((i + 1) * 6 * MIN) })),
    snapLive("run_alive", { title: "Still going" }),
  ];
  return snapshotOf({ runs, projects: [snapProject("shop-api")] });
}

const finishedVmOf = async (snapshot) => {
  const bodies = await chain(snapshot);
  return workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });
};

test("F1 (240) the finished section shows the first five and hands the rest to History — one button 'N more · History ›' that navigates with the filters cleared, never an in-place fold", async () => {
  const vm = await finishedVmOf(wideFinishedSnapshot());
  assert.equal(vm.recent.entries.length, 12, "fixture: twelve finished entries inside two hours");
  const root = region();
  const actions = recorder();
  renderMain(root, vm, "en", UI0({ folds: { "sec:done": true } }), actions);
  const finishedSec = byClass(root, "sec").find((s) => byTag(s, "b")[0]?.textContent === "Just finished");
  assert.ok(finishedSec, "the Just-finished section is drawn");
  const rows = byClass(root, "row").filter((r) => typeof r.getAttribute("data-fk") === "string" && r.getAttribute("data-fk").startsWith("row:"));
  assert.equal(rows.length, 5, "five rows, never sixty");
  assert.equal(rows[0].getAttribute("data-fk"), "row:run_u0", "the newest-created task first (240: creation, not 'unsettled first')");
  const more = find(root, (n) => n.getAttribute("data-fk") === "more:hist")[0];
  assert.ok(more, "the rest have History's own way");
  assert.equal(more.textContent, "7 more · History ›");
  more.click();
  assert.deepEqual(actions.calls.pop(), ["navigate", "hist", true], "a clean History: the Owner's filters cleared");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "more:recent").length, 0, "no in-place fold any more");
  // The same in Chinese; the Owner's own hide stays the page's, not the language's.
  const zh = region();
  renderMain(zh, vm, "zh", UI0({ folds: { "sec:done": true } }), recorder());
  assert.equal(byClass(zh, "row").length, 5);
  assert.equal(find(zh, (n) => n.getAttribute("data-fk") === "more:hist")[0].textContent, "还有 7 件 · 去历史 ›");
  // Five or fewer: no button at all.
  const five = region();
  renderMain(five, await finishedVmOf(wideFinishedSnapshot(4)), "en", UI0({ folds: { "sec:done": true } }), recorder());
  assert.equal(byClass(five, "row").length, 5);
  assert.equal(find(five, (n) => n.getAttribute("data-fk") === "more:hist").length, 0, "five is not more");
});

// =====================================================================
// M) the Map page: projects → runs
// =====================================================================

test("M1 the map groups by project: one card per project with live things, its band counts TASKS, one track per task (a review's reviewers are not tracks of their own)", async () => {
  const vm = await mapVmOf();
  assert.deepEqual(vm.projects.map((p) => p.key), ["shop-api"], "fixture: one project");
  const project = vm.projects[0];
  assert.equal(project.name, "shop-api");
  // Live things: the silent-ish run, the working one, the starting one, the delivered task whose reviewers are still out
  // (it waits for the Lead as soon as the reviewers disagree), the failed verification, the failed run. Not the finished plain run.
  assert.deepEqual(project.tasks.map((task) => task.runId).sort(), ["run_fail", "run_pay", "run_r1", "run_r2", "run_rev", "run_st"]);
  assert.equal(vm.taskCount, 6, "ten listed runs, six tasks");
  assert.ok(!project.tasks.some((task) => ["run_s1", "run_s2", "run_k"].includes(task.runId)), "the reviewers hang on the task they reviewed");
  assert.equal(project.tasks.find((task) => task.runId === "run_rev").reviewers.total, 3);
});

test("M2 (240) the map orders projects by their NEWEST-created task (newest first), never by trouble or the latest activity", async () => {
  const runs = [
    snapLive("run_a1", { title: "Shop work", startedAt: ago(3 * HOUR) }),
    snapRun("run_waitD", { project: { slug: "docs-site", name: "docs-site" }, title: "Docs decide", deliveryRequested: true, startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR), delivery: snapDelivery({ verification: { status: "failed", reverify: { status: "none", reason: null } }, settledAt: ago(30 * MIN), settledSeq: 9 }) }),
    snapRun("run_newD", { project: { slug: "docs-site", name: "docs-site" }, title: "New docs run", state: "failed", startedAt: ago(2 * MIN), terminalAt: ago(MIN), failure: { category: "provider_error", code: "backend_error" } }),
  ];
  const snapshot = snapshotOf({ runs, projects: [snapProject("shop-api"), snapProject("docs-site")] });
  const vm = await mapVmOf(await chain(snapshot));
  assert.deepEqual(vm.projects.map((p) => p.key), ["docs-site", "shop-api"], "docs-site's newest task is 2m old, shop-api's 3h — the trouble inside docs-site does not decide it");
  assert.deepEqual(vm.projects.map((p) => p.attention), [true, false], "and the project in trouble is not lifted by it");
});

test("M3 the map draws the prototype's cards: a gold band per project, a track per task that opens the detail, the failed one in red with a dashed line; folded by default (240), no summary line, no lanes strip", async () => {
  const vm = await mapVmOf();
  const folded = region();
  renderMain(folded, vm, "en", UI0(), recorder());
  assert.equal(byClass(folded, "pz-task").length, 0, "every project card starts folded (Owner 240)");
  assert.equal(byClass(folded, "pz-dens").length, 1, "the one line of squares stands in for the tracks");
  const root = region();
  const actions = recorder();
  renderMain(root, vm, "en", UI0({ pzOpen: { "shop-api": true } }), actions);
  const blocks = byClass(root, "pz-proj");
  assert.equal(blocks.length, 1);
  const head = byClass(blocks[0], "pz-ph")[0];
  assert.equal(byTag(head, "b")[0].textContent, "shop-api");
  assert.equal(byClass(head, "cnt")[0].textContent, "5 in motion · 1 went wrong",
    "the band counts the live tasks and the failed one apart (batch 299)");
  const tasks = byClass(blocks[0], "pz-task");
  assert.equal(tasks.length, 6, "a track per live task");
  const track = (id) => find(root, (n) => n.getAttribute("data-fk") === `pz:${id}`)[0];
  // A going run: the accent look, standing at the work station; its time is a dial.
  const live = track("run_r1");
  assert.ok(live.className.split(" ").includes("st-run") && live.getAttribute("data-s") === "2");
  assert.match(byClass(live, "pz-when")[0].textContent, /^running \d/);
  live.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_r1"], "a track opens the detail");
  // The failed one: at the Lead's turn, red, the break marked on the work station, the dashed line from there.
  const broke = track("run_fail");
  assert.ok(broke.className.split(" ").includes("st-bad"));
  assert.deepEqual([broke.getAttribute("data-s"), broke.getAttribute("data-f")], ["5", "2"]);
  assert.equal(byClass(broke, "broke").length, 1);
  assert.equal(byClass(broke, "pz-when")[0].textContent, "Failed · Something went wrong", "the reason is the interface's own word, joined to the plain one (batch 243)");
  assert.equal(byClass(broke, "pz-when")[0].getAttribute("title"), "backend_error", "the raw value sits in the title, not in the words");
  // The delivered task whose reviewers disagree but still have one seat running: it is a GOING task (Owner 240b:
  // running first), at the review stage, with its reviewers and the disagreement as small labels.
  const split = track("run_rev");
  assert.ok(split.className.split(" ").includes("st-run") && split.getAttribute("data-s") === "4", "running: it waits for no decision until its seat ends");
  // 240f (sol's must-fix 3, Lead's ruling): the tag is the SHOWN session's own fact (its seats' Q1), never borrowed
  // from an attention item — a session whose verdicts already disagree says so while it runs.
  assert.deepEqual(byClass(split, "pz-tags")[0].children.map((tag) => tag.textContent), ["3 reviewers", "Reviewers disagree"]);
  // The old project rows and their expanders are gone with the page that drew them.
  assert.equal(byClass(root, "rn").length + byClass(root, "rn-x").length + byClass(root, "prog").length, 0);
  assert.equal(byClass(root, "task").length, 0, "no task boxes: the interface has no task layer");
  assert.equal(byClass(root, "summary").length, 0, "no summary line (the prototype's map has none)");
  assert.equal(byClass(root, "since").length, 0, "no since-your-visit line here");
  assert.equal(byClass(root, "lanes").length, 0, "no lanes strip here (they live on the Now page)");
  assert.ok(!/示意|canvas|画布/.test(root.textContent), "the prototype's explainer note is not copied over");
});

test("M4 the map speaks both languages, words only where they belong", async () => {
  const vm = await mapVmOf();
  const zh = region();
  renderMain(zh, vm, "zh", UI0(), recorder());
  assert.match(byClass(zh, "pz-ph")[0].textContent, /5 件在动 · 1 件出了状况/, "the band's count reads in Chinese");
  const en = region();
  renderMain(en, vm, "en", UI0(), recorder());
  assert.match(byClass(en, "pz-ph")[0].textContent, /5 in motion · 1 went wrong/, "and in English");
});

// =====================================================================
// H) the History page: search, chip filters, one compact column
// =====================================================================

const histVmOf = async (view = null) => {
  const bodies = await getShop();
  return workers.buildWorkers(bodies, { refMs: GEN_MS, view: view ?? workers.emptyView() });
};

test("H1 the controls: a search box, then ONE line of four dropdown triggers (type, result, project, AI); each opens a thin menu with 'All …' first, the current value marked; no chip rows, no native selects", async () => {
  const vm = await histVmOf();
  const { root, actions } = pageOf(vm);
  assert.equal(byClass(root, "wk-search").length, 1, "the search box");
  const top = byClass(root, "wk-top")[0];
  assert.equal(top.children[0].className, "wk-search", "the search comes first");
  assert.equal(byClass(top.children[1], "wk-ddbar").length, 1, "the line of triggers sits under it");
  const triggers = byClass(root, "wk-ddt");
  assert.deepEqual(triggers.map((n) => n.textContent), ["Type", "Status", "Project", "Lane"], "one slim line, four triggers");
  assert.deepEqual(triggers.map((n) => n.getAttribute("aria-expanded")), ["false", "false", "false", "false"]);
  assert.equal(byClass(root, "fchip").length, 0, "no chip rows");
  assert.equal(byTag(root, "select").length, 0, "no native selects");
  assert.equal(byClass(root, "wk-ddm").length, 0, "no menu is drawn until one opens");
  triggers[0].click();
  assert.deepEqual(actions.calls.pop(), ["toggleDropdown", "type"], "a click on a trigger asks for its menu");
  // The menus: "All …" first, then every value of the data; the current one marked.
  const itemsOf = (key, view = null) => async () => {
    const page = pageOf(await histVmOf(view), "en", recorder(), key);
    const menu = byClass(page.root, "wk-ddm")[0];
    assert.equal(menu.getAttribute("role"), "menu");
    assert.deepEqual(byClass(page.root, "wk-ddt").map((n) => n.getAttribute("aria-expanded")), ["type", "status", "project", "lane"].map((k) => String(k === key)), "only the open trigger says it is expanded");
    assert.equal(byClass(page.root, "wk-dd").filter((n) => n.getAttribute("data-open") === "true").length, 1);
    return { menu, page };
  };
  const type = await itemsOf("type")();
  assert.equal(type.menu.children.length, 8, "All + every type the server sends");
  assert.equal(type.menu.children[0].textContent, "All types");
  assert.deepEqual(type.menu.children.map((n) => n.getAttribute("aria-checked")), ["true", ...Array(7).fill("false")], "unset: the All item is the current one");
  const status = await itemsOf("status")();
  assert.deepEqual(status.menu.children.map((n) => n.textContent), ["All statuses", "Running", "Waiting for the Lead", "Completed", "Failed", "Stopped", "Unresolved"]);
  assert.deepEqual((await itemsOf("project")()).menu.children.map((n) => n.textContent), ["All projects", "shop-api"]);
  const lane = await itemsOf("lane")();
  assert.equal(lane.menu.children[0].textContent, "All lanes");
  assert.ok(lane.menu.children.length > 3);
  const coding = type.menu.children.find((c) => c.textContent === "Coding");
  coding.click();
  assert.deepEqual(type.page.actions.calls.pop(), ["setFilter", "type", "code"], "a menu item sets that filter");
  type.menu.children[0].click();
  assert.deepEqual(type.page.actions.calls.pop(), ["setFilter", "type", null], "All … clears it");
  // A chosen value: the trigger shows it, outlined (data-set), and its menu marks it.
  const chosen = pageOf(await histVmOf({ ...workers.emptyView(), type: "code", lane: "opus" }), "en", recorder(), "type");
  assert.deepEqual(byClass(chosen.root, "wk-ddt").map((n) => n.textContent), ["Coding", "Status", "Project", "opus"], "the lane trigger shows the brand mark + the id (the upper case is CSS)");
  assert.deepEqual(byClass(chosen.root, "wk-dd").map((n) => n.getAttribute("data-set")), ["true", null, null, "true"]);
  assert.deepEqual(byClass(chosen.root, "wk-ddm")[0].children.filter((n) => n.getAttribute("aria-checked") === "true").map((n) => n.textContent), ["Coding"]);
  assert.equal(byClass(chosen.root, "chip").length, 0, "no chip with a cross: the trigger itself shows what is chosen");
  // The old links' health filter still lands (as a removable chip, without a dropdown of its own).
  const healthVm = await histVmOf({ ...workers.emptyView(), health: "silent" });
  const healthPage = pageOf(healthVm);
  assert.equal(byClass(healthPage.root, "chip").length, 1, "a set health shows as a removable chip");
  assert.equal(byClass(healthPage.root, "wk-ddt").length, 4, "still exactly four triggers");
});

test("H2 (240) the list is one compact column of TWO-LINE rows — the same component as 'Just finished': line 1 title (+ Round N), line 2 AI · state · time · reviewers; merged reviews, no cards, no nested boxes", async () => {
  const vm = await histVmOf();
  const { root, actions } = pageOf(vm);
  const rows = byClass(root, "rows").flatMap((r) => byClass(r, "row"));
  assert.equal(rows.length, vm.sequence.length, "one row per task (the reviewers hang on the run they reviewed)");
  assert.equal(byClass(root, "wcard").length, 0, "no wide cards");
  assert.equal(byClass(root, "wgroup").length, 0, "no nested group boxes");
  assert.equal(byClass(root, "section-title").length, 0, "no section heads: one column, the squares carry the state");
  for (const row of rows) {
    assert.ok(row.className.split(" ").includes("row-2"), "the Now page's two-line row component");
    assert.equal(byClass(row, "row-title").length, 1, "line 1: the title");
    assert.equal(byClass(row, "rl2").length, 1, "line 2: the lane and the words");
  }
  // The CSS puts the title (and its round tag) on the first line, the lane and the words on the second.
  const rule = /\.row-2\s*\{([^}]*)\}/.exec(cssSource)[1];
  assert.match(rule, /grid-template-rows:\s*auto auto/);
  assert.match(/\.row-2 \.rl\.rl2\s*\{([^}]*)\}/.exec(cssSource)[1], /grid-row:\s*2/, "the lane line is the second row");
  assert.doesNotMatch(cssSource, /\.row-2 \.round-tag/, "the round tag is not grid-placed: it rides the title inside the row's first line");
  const groupRow = rows.find((r) => r.getAttribute("data-fk") === "row:run_rev", "the reviewed task's row answers to the reviewed run");
  assert.ok(groupRow, "the review hangs on its task: one row");
  assert.ok(!rows.some((r) => r.getAttribute("data-fk") === "row:run_s2"), "a reviewer is not a row of its own");
  assert.equal(byClass(groupRow, "rl2")[0].children[0].textContent, "glm-pro", "line 2 opens with the lane (no AI label; the wire id, the case is CSS)");
  assert.match(groupRow.textContent, /2\/3 answered/, "the details say how many answered");
  groupRow.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_rev"], "opening it opens the task's newest run");
  const solo = rows.find((r) => r.getAttribute("data-fk") === "row:run_fail");
  assert.ok(solo, "solo runs have their rows");
  assert.match(solo.textContent, /glm-pro/, "the lane line opens with the lane (the wire id; the case is CSS)");
  solo.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_fail"]);
  // AI · state · time: a plainly finished row's line 2 is the status words with when it ended.
  const plain = rows.find((r) => r.getAttribute("data-fk") === "row:run_done1");
  assert.equal(byClass(plain, "rl-st")[0].textContent, "Done", "the status word at line 1's right");
  assert.equal(byClass(plain, "rl-dt")[0].textContent, "1h ago", "the time at line 2's right");
  // A task with several rounds shows 'Round 2' on the first line (the same tag the Now page draws).
  const two = await chain(snapshotOf({ runs: [
    snapRun("run_round1", { title: "Two rounds", terminalAt: ago(2 * HOUR) }),
    snapRun("run_round2", { title: "Two rounds", lineageRootRunId: "run_round1", terminalAt: ago(20 * MIN) }),
  ] }));
  const twoVm = workers.buildWorkers(two, { refMs: GEN_MS, view: workers.emptyView() });
  const twoRoot = pageOf(twoVm).root;
  const roundRow = find(twoRoot, (n) => n.getAttribute("data-fk") === "row:run_round2")[0];
  assert.ok(roundRow, "the newest round stands for the task");
  assert.equal(byClass(roundRow, "round-tag")[0].textContent, "Round 2");
  assert.equal(byClass(roundRow, "row-title")[0].textContent, "Two rounds");
  assert.equal(roundRow.getAttribute("aria-pressed"), "false", "the open-run mark stays a pressed state");
});

test("H2b (240e, 240f) a review group's History row: two or more reviewers name the review itself, one reviewer names that seat's lane", async () => {
  const runs = [
    snapRun("run_ph_opus", { title: "Plan review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    snapRun("run_ph_sol", { title: "Plan review", taskType: "plan_review", laneId: "sol", agentId: "sol", startedAt: ago(3 * HOUR), terminalAt: ago(90 * MIN) }),
  ];
  const bodies = await chain(snapshotOf({
    runs,
    consults: [snapConsult({ consultId: "consult_plan", reviewedRunId: null, seats: [snapSeat("run_ph_opus", "PASS"), snapSeat("run_ph_sol", "PASS")] })],
  }));
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const { root } = pageOf(vm);
  const row = find(root, (n) => n.getAttribute("data-fk") === "row:run_ph_opus")[0];
  assert.ok(row, "the review group's row answers to its first reviewer's run");
  // 240f (Owner's regression): a multi-seat review names the review itself — one representative's lane would read
  // as that seat's own business.
  assert.equal(byClass(row, "lane-name").length, 0, "no single representative's lane on a multi-seat review row");
  assert.equal(byClass(row, "rl2")[0].children[0].textContent, "Review · 2 reviewers", "line 2 opens with the review's own words");
  assert.equal(byClass(row, "rl-st")[0].textContent, "Done", "the state at line 1's right");
  // One reviewer: the row names that seat's lane, as before (240e) — a lane-name node, first letter upper case.
  const single = await chain(snapshotOf({
    runs: [snapRun("run_ph_one", { title: "Solo review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) })],
    consults: [snapConsult({ consultId: "consult_one", reviewedRunId: null, seats: [snapSeat("run_ph_one", "PASS")] })],
  }));
  const singleRoot = pageOf(workers.buildWorkers(single, { refMs: GEN_MS, view: workers.emptyView() })).root;
  const singleRow = find(singleRoot, (n) => n.getAttribute("data-fk") === "row:run_ph_one")[0];
  const lanes = byClass(singleRow, "lane-name");
  assert.equal(lanes.length, 1, "the lane name is one lane-name node (told apart by colour, no square — Owner 240e)");
  assert.equal(lanes[0].textContent, "opus", "the wire id (the upper case is CSS)");
  assert.match(singleRow.textContent, /1\/1 answered/, "the answers in the details");
  assert.equal(byClass(singleRow, "rl-st")[0].textContent, "Done");
});

test("H3 no fixed-width element can push the page wider than the viewport (the narrow overflow stays structurally impossible)", () => {
  assert.match(cssRule(".wk-search"), /width:\s*100%/, "the search box takes its column, not a fixed width");
  assert.match(cssRule(".chips"), /flex-wrap:\s*wrap/, "the chip line wraps instead of overflowing");
  for (const [name, rule] of Object.entries({ trigger: cssRule(".wk-ddt"), menu: cssRule(".wk-ddm"), row: cssRule(".row"), title: cssRule(".row-title") })) {
    assert.doesNotMatch(rule, /width:\s*\d{3,}px/, `${name}: no fixed pixel width`);
  }
  assert.match(cssRule(".wk-ddbar"), /flex-wrap:\s*wrap/, "the four triggers wrap on a narrow screen");
  assert.match(cssRule(".wk-ddm"), /position:\s*absolute/, "a menu floats over the list: it can never widen the page or push the rows");
  assert.match(cssRule(".wk-ddm"), /max-height:\s*260px/, "and a long list scrolls inside itself");
  assert.match(cssRule(".wk-ddbar .wk-ddm"), /width:\s*220px/, "the four filter menus are one width, whatever they list");
  assert.match(cssSource, /@media \(width < 900px\) \{ \.wk-ddbar \.wk-dd \{ position: static; \} \}/, "narrow, every menu opens at the line's left edge: none runs off the screen");
  assert.match(cssRule(".wk-ddbar .wk-dd:nth-child(4) .wk-ddm"), /left:\s*max\(0px, anchor\(--lane-filter right\) - 220px\)/, "the lane menu ends at its trigger's right edge and never starts left of the line");
  for (const plain of [/font-weight:\s*400 !important/, /letter-spacing:\s*0;/, /text-transform:\s*none/, /color:\s*inherit/]) assert.match(cssRule(".wk-ddm .lane-name"), plain, "a lane in the menu reads like the other menus' lines");
  assert.match(cssRule(".wk-dd"), /position:\s*relative/, "the usage card's window menu shares .wk-dd and still hangs from its own trigger");
  assert.equal([...cssSource.matchAll(/(?:^|[{},]\s*)\.wk-dd(?:\.pd)? \{[^}]*static/gm)].length, 0, "no rule takes that anchor away");
  assert.match(cssRule(".wk-top"), /flex-wrap:\s*wrap/, "the control row wraps: narrow screens give each control its own line");
  // The row cells that could overflow give way: the title and the lane shrink, the status word is never cut.
  assert.match(cssRule(".row-title"), /min-width:\s*0/);
  assert.match(cssRule(".rl-st"), /white-space:\s*nowrap/);
  assert.match(cssRule(".rl-dt"), /white-space:\s*nowrap/);
});

test("H4 the waiting filter: 等拍板 finds the runs whose delivery waits for the Lead; 进行中 includes dispatching runs", async () => {
  const decide = await histVmOf({ ...workers.emptyView(), status: "decide" });
  const decideIds = [];
  for (const entry of [...decide.running.entries, ...decide.finished.entries]) {
    for (const card of entry.kind === "group" ? entry.cards : [entry.card]) decideIds.push(card.runId);
  }
  assert.ok(decideIds.includes("run_rev"), "a settled delivery awaiting the Lead");
  assert.ok(decideIds.includes("run_pay"), "a failed verification awaiting the Lead");
  assert.ok(!decideIds.includes("run_done1"), "a plainly finished run is not waiting");
  assert.ok(!decideIds.includes("run_fail"), "a plain failure is not waiting");
  assert.ok(!decideIds.includes("run_r1"), "a running run is not waiting");
  // 进行中: the dispatching run counts as going.
  const going = await histVmOf({ ...workers.emptyView(), status: "running" });
  const goingIds = [];
  for (const entry of [...going.running.entries, ...going.starting.cards.map((card) => ({ kind: "card", card })), ...going.finished.entries]) {
    for (const card of entry.kind === "group" ? entry.cards : [entry.card]) goingIds.push(card.runId);
  }
  assert.ok(goingIds.includes("run_st"), "a starting run is still going");
  assert.ok(goingIds.includes("run_r1"));
  assert.ok(!goingIds.includes("run_done1"), "finished is not going");
  // The old links keep landing: a fragment status the chips do not show still filters.
  const old = workers.parseWorkersHash("#hist?status=starting");
  assert.equal(old.status, "starting", "old #hist?status=starting links keep their meaning");
});

// =====================================================================
// P) the usage card — at the TOP of the History page (the window the fragment names)
// =====================================================================

/** The list's fixture: two dispatched runs, one completed, one failed (the rows below the card). */
const dayBodies = () => chain(snapshotOf({ runs: [
  snapRun("run_ok", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  snapRun("run_bad", { state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), failure: { category: "provider_error", code: "backend_error" } }),
] }));

/**
 * The /api/period answer the card draws: the contract's own shape. The counts [2 · 0 · 1 · 0 · 1] and
 * the tokens (24.20 亿, 95% of it cached) are made-up figures — public-code numbers, like the lanes'.
 */
const periodBody = (over = {}) => ({
  status: "ready",
  generatedAt: GEN,
  days: 1,
  counts: { dispatched: 2, planReview: 0, planDone: 1, deliveryReview: 0, errors: 1 },
  usage: { runs: 190, unrecorded: 18, fresh: 131700000, cached: 2288000000 },
  subscriptions: [],
  ...over,
});
/** `count` lanes of made-up usage, the first the biggest; two subscriptions beside them. */
const laneUsage = (count) => Array.from({ length: count }, (_, i) => ({ lane: `lane${i + 1}`, fresh: 90 - i * 10, cached: 5 }));
const subUsage = [
  { brand: "glm", lanes: ["glm-flash"], since: "2026-12-11T14:34:00.000Z", usedPercent: 58, fresh: 37500000, cached: 350400000, unrecorded: 30 },
  { brand: null, lanes: ["deepseek-flash"], since: null, usedPercent: null, fresh: 0, cached: 0, unrecorded: 317 },
  { brand: "codex", lanes: ["sol"], since: null, usedPercent: null, fresh: 0, cached: 0, unrecorded: 0 },
];
/** The card's own state the app holds: the window, whether the route answered, the fold, the picked view. */
const TK = (over = {}) => ({ days: "1", present: true, open: false, by: "lane", ...over });

/** The History page's vm the app builds (workersPage carries the window's period answer), and its drawn page. */
const histDayVmOf = async (view = null, bodies = null, period = periodBody()) => workers.workersPage(await mainOf("hist", bodies ?? await dayBodies()), view ?? workers.emptyView(), false, period);
const histDayOf = async (lang = "en", view = null, period = periodBody(), tk = TK(), openKey = null) => pageOf(await histDayVmOf(view, null, period), lang, undefined, openKey, tk);
const cardOf = (root) => byClass(root, "pz-day")[0];
const usageOf = (root) => byClass(root, "tk")[0];

/** The card's own `@container (max-width: 859px)` block: the narrow drawing (the map's selected-task query uses the same width, later in the sheet). */
const narrowBlock = () => {
  for (const match of cssSource.matchAll(/@container \(max-width: 859px\) \{([\s\S]*?)\n\}/g)) {
    if (match[1].includes(".day-chips")) return match[1];
  }
  return "";
};
const narrowRule = (selector) => {
  const escaped = selector.replace(/[.[\]()|*+?^$\\/>]/g, "\\$&");
  return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(narrowBlock())?.[1] ?? "";
};

test("P1 the card is the History page's own top: under the page title, above the search and the filters — the window dropdown where the title's text sat, the clock beside it, one cell per count, the errors last", async () => {
  const { root } = await histDayOf("en");
  const frame = byClass(root, "wk-page")[0];
  assert.equal(frame.children[0].tag, "h1", "the page title");
  assert.ok(frame.children[1].className.split(" ").includes("wk-day"), "the card's slot right under it");
  assert.ok(frame.children[2].className.split(" ").includes("wk-top"), "the search and the filters follow the card");
  const card = cardOf(frame.children[1]);
  assert.ok(card && card.className.split(" ").includes("day-chips"), "the prototype's chip card");
  // The title's cell: the window dropdown (the filter triggers' own wrapper), the clock, the errors copy.
  const label = card.children[0];
  const dropdown = byClass(label, "pd")[0];
  assert.ok(dropdown, "the window dropdown sits in the title's cell");
  const trigger = byTag(dropdown, "button")[0];
  assert.equal(byTag(trigger, "span")[0].textContent, "Past 24h", "the window's own word");
  assert.match(byTag(label, "small")[0].textContent, /^as of \d\d:\d\d$/, "the clock beside the title");
  // The counts: four cells + the errors, each a number and its word, straight from the answer.
  const cells = card.children.slice(1);
  assert.equal(cells.length, 5, "the four counts, then the errors");
  assert.deepEqual(cells.map((cell) => byTag(cell, "b")[0].textContent), ["2", "0", "1", "0", "1"]);
  assert.deepEqual(cells.map((cell) => byTag(cell, "span")[0].textContent), ["Dispatched", "Plan reviews", "Work done", "Work reviews", "Errors"], "派发 › 方案会审 › 方案执行 › 交付会审 › 出错");
  assert.deepEqual(cells.map((cell) => cell.className), ["", "", "", "", "day-err-cell"], "the errors' cell is marked only for the narrow row (no failure class)");
  assert.deepEqual(cells.slice(0, -1).every((cell) => cell.children.length === 2), true, "a number and a word, nothing else");
  // The window is the page fragment's own choice, so the menu's items answer to it (the menu itself P8 draws).
  assert.equal(trigger.getAttribute("aria-haspopup"), "menu");
  assert.equal(trigger.getAttribute("aria-expanded"), "false", "closed: the menu is the app's open key, not the card's");
  assert.equal(card.getAttribute("aria-label"), "Past 24h", "the section reads as the window it is");
  // CSS: content width and left (wide); the title is the gold TEXT; no gold band, no failure colour.
  assert.match(cssRule(".day-chips"), /display:\s*inline-flex/);
  assert.match(cssRule(".day-chips"), /align-self:\s*flex-start/, "left, as wide as its content");
  assert.match(cssRule(".day-chips .lbl"), /color:\s*var\(--accent\)/);
  assert.doesNotMatch(cssRule(".day-chips .lbl"), /background/, "no gold band");
  assert.doesNotMatch(cssSource, /\.day-chips \.bad\b/, "no rule paints the errors in the failure colour");
  assert.doesNotMatch(cssSource, /\.day-chips[^{]*\.zero\b/, "a zero gets no treatment of its own");
  // Chinese.
  const zh = await histDayOf("zh");
  const zhCard = cardOf(zh.root);
  assert.equal(byTag(byClass(zhCard.children[0], "pd")[0], "span")[0].textContent, "过去 24 小时");
  assert.match(byTag(zhCard.children[0], "small")[0].textContent, /^截至 \d\d:\d\d$/);
  assert.deepEqual(zhCard.children.slice(1).map((cell) => byTag(cell, "span")[0].textContent), ["派发", "方案会审", "方案执行", "交付会审", "出错"]);
});

test("P2 the card carries the WINDOW's own counts, never the filtered list: a project filter, a search or a lane filter that hide rows leave the card alone; the title names the window the fragment chose", async () => {
  const bodies = await dayBodies();
  const period7 = periodBody({ days: 7, counts: { dispatched: 83, planReview: 9, planDone: 51, deliveryReview: 23, errors: 4 }, usage: { runs: 1099, unrecorded: 454, fresh: 131700000, cached: 2288000000 } });
  const all = await histDayOf("en", null, period7, TK({ days: "7" }));
  const text = (root) => cardOf(root).textContent;
  assert.deepEqual(cardOf(all.root).children.slice(1).map((cell) => byTag(cell, "b")[0].textContent), ["83", "9", "51", "23", "4"], "the answer's own counts");
  assert.equal(byTag(cardOf(all.root), "button")[0].textContent, "Past 7 days", "the title is the window's own word");
  // A project filter and a search that hide every row.
  const filtered = await histDayOf("en", { ...workers.emptyView("other-site"), q: "no-such-run" }, period7, TK({ days: "7" }));
  assert.equal(byClass(filtered.root, "row").length, 0, "fixture: the filter hides every row");
  assert.equal(text(filtered.root), text(all.root), "the same counts under the filter");
  // A lane filter too.
  const lane = await histDayOf("en", { ...workers.emptyView(), lane: "opus" }, period7, TK({ days: "7" }));
  assert.equal(text(lane.root), text(all.root));
  // The lower-bound word is gone with the page's own counting: the window is the server's sum, not the listed rows'.
  for (const table of [i18n.STRINGS.en, i18n.STRINGS.zh]) {
    assert.equal(table["pz.atLeast"], undefined, "no 'at least' any more");
    assert.equal(table["pz.day"], undefined, "no fixed 'past 24 hours' title either");
  }
});

// ----- the card's colours, by the sheet's own cascade (moved from the Map's test with the card) -----

/**
 * The colour the stylesheet gives an element of the drawn card, in one of the card's two drawings (wide / narrow):
 * every `color:` declaration is read with its selector, matched against the element's tag/class chain by the
 * cascade (class count, then elements, then source order), and inherited down where nothing sets it. A rule inside
 * the narrow `@container` block only counts in the narrow drawing; var() tokens are compared as written.
 */
const cardColour = (() => {
  const rules = [];
  // Comments become spaces, so a rule's offset still matches the sheet's own text.
  const text = cssSource.replace(/\/\*[\s\S]*?\*\//g, (comment) => " ".repeat(comment.length));
  // The narrow drawing's block is the one holding the card's stacked-counts rule (the map's 859 query is another).
  const stacked = text.indexOf(".day-chips > div:not(.lbl)");
  const narrowStart = stacked < 0 ? -1 : text.lastIndexOf("@container (max-width: 859px)", stacked);
  const narrowEnd = narrowStart < 0 ? -1 : text.indexOf("\n}", narrowStart);
  for (const match of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const color = /(?:^|;)\s*color\s*:\s*([^;]+)/.exec(match[2])?.[1]?.trim();
    if (color === undefined) continue;
    const narrowOnly = narrowStart >= 0 && match.index > narrowStart && match.index < narrowEnd;
    for (const selector of match[1].split(",").map((part) => part.trim())) {
      // Skip what these chains never need: ids, attributes, pseudo-classes, the child/sibling combinators, `*`.
      if (selector.length === 0 || /[>+~:[\]*]/.test(selector)) continue;
      const parts = selector.split(/\s+/);
      const specificity = parts.reduce(([classes, tags], part) => [classes + (part.match(/\./g)?.length ?? 0), tags + (part.startsWith(".") ? 0 : 1)], [0, 0]);
      rules.push({ parts, color, specificity, narrowOnly, order: rules.length });
    }
  }
  const compoundMatches = (part, element) => {
    const tag = /^[a-z][a-z0-9-]*/.exec(part)?.[0] ?? null;
    if (tag !== null && element.tag !== tag) return false;
    return (part.match(/\.[A-Za-z0-9_-]+/g) ?? []).every((name) => element.classes.includes(name.slice(1)));
  };
  const matches = (parts, chain) => {
    // The rule's last part styles the element itself (not some ancestor); the rest walk up the chain.
    if (!compoundMatches(parts[parts.length - 1], chain[chain.length - 1])) return false;
    let at = chain.length - 2;
    for (let index = parts.length - 2; index >= 0; index -= 1) {
      while (at >= 0 && !compoundMatches(parts[index], chain[at])) at -= 1;
      if (at < 0) return false;
      at -= 1;
    }
    return true;
  };
  return (node, drawing = "wide") => {
    const up = [];
    for (let current = node; current !== null && current.parent !== null; current = current.parent) {
      up.unshift({ tag: current.tag, classes: current.className.split(" ").filter((name) => name.length > 0) });
    }
    const chain = [{ tag: "body", classes: [] }, ...up];
    const inForce = rules.filter((rule) => !rule.narrowOnly || drawing === "narrow");
    let colour = "inherit";
    for (let end = 0; end < chain.length; end += 1) {
      const prefix = chain.slice(0, end + 1);
      const best = inForce.filter((rule) => matches(rule.parts, prefix))
        .sort((a, b) => b.specificity[0] - a.specificity[0] || b.specificity[1] - a.specificity[1] || b.order - a.order)[0];
      if (best !== undefined) colour = best.color;
    }
    return colour;
  };
})();

test("P3 (242b round 4) the errors count is painted like the dispatch count — the number in the foreground, the word in --mute — in the wide row AND in the narrow title copy; the failure colour is gone", async () => {
  const { root } = await histDayOf("en");
  const card = cardOf(root);
  const cells = card.children;
  const number = (cell) => byTag(cell, "b")[0];
  const word = (cell) => byTag(cell, "span")[0];
  const dispatch = cells[1];
  const rowErrors = cells.at(-1);
  const titleErrors = byClass(cells[0], "day-err")[0];
  const colour = (node, drawing) => cardColour(node, drawing);
  for (const drawing of ["wide", "narrow"]) {
    assert.equal(colour(number(dispatch), drawing), "var(--fg)");
    assert.equal(colour(word(dispatch), drawing), "var(--mute)");
  }
  // Wide: the row's last cell is the one drawn — the same two colours.
  assert.equal(colour(number(rowErrors), "wide"), colour(number(dispatch), "wide"), "the wide errors number wears the dispatch number's colour");
  assert.equal(colour(word(rowErrors), "wide"), colour(word(dispatch), "wide"), "and the wide errors word the dispatch word's");
  // Narrow: the copy in the title's cell is the one drawn — the same two colours again.
  assert.ok(titleErrors, "the narrow copy exists");
  assert.equal(colour(number(titleErrors), "narrow"), colour(number(dispatch), "narrow"), "the title's copy: the number again in the foreground");
  assert.equal(colour(word(titleErrors), "narrow"), colour(word(dispatch), "narrow"), "the title's copy: the word again quiet");
  // It is inside the gold label, but borrows neither the label's colour nor its face; its type is the cells' own.
  assert.equal(colour(number(titleErrors), "narrow"), "var(--fg)");
  assert.match(narrowRule(".day-chips .day-err"), /text-transform:\s*none/);
  assert.match(narrowRule(".day-chips .day-err"), /letter-spacing:\s*0/);
  assert.doesNotMatch(`${cssRule(".day-chips .day-err")} ${narrowRule(".day-chips .day-err")}`, /font-size|font:/, "the errors count keeps the counts' own type");
  for (const [node, drawing] of [[number(rowErrors), "wide"], [word(rowErrors), "wide"], [number(titleErrors), "narrow"], [word(titleErrors), "narrow"]]) assert.doesNotMatch(colour(node, drawing), /--bad/);
  // A zero is painted by the same rules.
  const calm = await histDayOf("en", null, periodBody({ counts: { dispatched: 1, planReview: 0, planDone: 1, deliveryReview: 0, errors: 0 } }));
  const calmCard = cardOf(calm.root);
  assert.equal(colour(byTag(calmCard.children.at(-1), "b")[0], "wide"), "var(--fg)");
  assert.equal(colour(byTag(byClass(calmCard.children[0], "day-err")[0], "b")[0], "narrow"), "var(--fg)");
});

/** The card's grid rows in the narrow drawing: the title spans the four columns, then the counts fill one row. */
function narrowRows(card) {
  const columns = Number(/repeat\((\d+),/.exec(/\.day-chips \{([^}]*)\}/.exec(narrowBlock())?.[1] ?? "")?.[1] ?? NaN);
  assert.ok(Number.isFinite(columns), "the narrow grid's column count is readable");
  const rows = [];
  let row = [];
  let used = 0;
  for (const child of card.children) {
    if (child.className.split(" ").includes("day-err-cell")) continue; // display:none in the narrow block
    const span = child.className.split(" ").includes("lbl") ? columns : 1; // grid-column: 1 / -1
    if (used + span > columns) { rows.push(row); row = []; used = 0; }
    row.push(child);
    used += span;
    if (used === columns) { rows.push(row); row = []; used = 0; }
  }
  if (row.length > 0) rows.push(row);
  return rows;
}

test("P4 (242b round 4, round 5) narrow: the errors count stands at the right of the title's row (same line, margin-left: auto) and the four other counts split the row under it — each with its number above its word, centred, and no word wrapping; in Chinese the card is exactly two rows, wide the errors stays the last of the five", async () => {
  const narrow = narrowBlock();
  const grid = narrowRule(".day-chips");
  assert.match(grid, /display:\s*grid/);
  assert.match(grid, /grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\)/, "four equal columns under the title");
  assert.match(grid, /align-self:\s*stretch/, "the card fills the row");
  assert.match(narrow, /\.day-chips > \* \{[^}]*min-width:\s*0;[^}]*white-space:\s*nowrap/, "a word never wraps in its quarter");
  const stacked = narrowRule(".day-chips > div:not(.lbl)");
  assert.match(stacked, /flex-direction:\s*column/, "the four counts stack the number above its word");
  assert.match(stacked, /align-items:\s*center/, "each cell centred");
  assert.match(narrowRule(".day-chips .lbl"), /grid-column:\s*1 \/ -1/, "the title's cell takes the whole first row");
  assert.match(narrowRule(".day-chips .lbl"), /display:\s*flex/, "the title's cell is a row of its own");
  assert.match(narrowRule(".day-chips .day-err"), /display:\s*flex/);
  assert.match(narrowRule(".day-chips .day-err"), /margin-left:\s*auto/, "pushed to the right of the title's row");
  assert.match(narrow, /\.day-chips > \.day-err-cell \{ display: none; \}/, "the row's own copy gives way");
  // Chinese: the words of the Owner's table, two rows.
  const zh = await histDayOf("zh");
  const card = cardOf(zh.root);
  const labelCell = card.children[0];
  const errCopy = byClass(labelCell, "day-err")[0];
  assert.ok(errCopy && labelCell.children.at(-1) === errCopy, "the errors copy is the title cell's last part — on the title's line");
  assert.deepEqual([byTag(errCopy, "b")[0].textContent, byTag(errCopy, "span")[0].textContent], ["1", "出错"]);
  assert.equal(byTag(labelCell, "b").length, 1, "one number in the title's cell: the errors count");
  const counts = card.children.slice(1, -1);
  assert.equal(counts.length, 4, "four counts left for the row under it");
  assert.deepEqual(counts.map((cell) => byTag(cell, "span")[0].textContent), ["派发", "方案会审", "方案执行", "交付会审"]);
  const rows = narrowRows(card);
  assert.equal(rows.length, 2, "the Chinese card is exactly two rows");
  assert.deepEqual(rows[0], [labelCell], "the title (with the errors at its right) on the first row");
  assert.deepEqual(rows[1], counts, "the four counts sharing the second row");
  // Wide is unchanged: five cells in a row, the errors last, the title's copy out of the way.
  const wide = cardOf((await histDayOf("en")).root);
  assert.equal(wide.children.length, 6, "title + five cells");
  assert.equal(wide.children.at(-1).className, "day-err-cell", "the errors is still the last of the five");
  assert.ok(!wide.children.slice(1, -1).some((cell) => byTag(cell, "span")[0].textContent === "Errors"), "the errors is not among the four before it");
});

test("P5 (242b round 4) the errors count is drawn once and read once: the title's copy is display:none wide, the row's last cell display:none narrow — so exactly one copy is in the accessibility tree in each drawing", async () => {
  const { root } = await histDayOf("zh");
  const card = cardOf(root);
  const titleCopy = byClass(card.children[0], "day-err")[0];
  const rowCopy = card.children.at(-1);
  assert.ok(titleCopy && rowCopy.className.split(" ").includes("day-err-cell"));
  const pair = (node) => [byTag(node, "b")[0].textContent, byTag(node, "span")[0].textContent];
  assert.deepEqual(pair(titleCopy), pair(rowCopy), "the two copies carry the same count");
  assert.deepEqual(pair(titleCopy), ["1", "出错"]);
  // The displays as the sheet declares them: display:none is what takes a copy out of the accessibility tree.
  const rowBaseDisplay = /display:\s*([^;]+)/.exec(cssRule(".day-chips > *"))?.[1]?.trim() ?? "block";
  const displayOf = (mode, copy) => {
    const rule = copy === "title"
      ? (mode === "wide" ? cssRule(".day-chips .day-err") : narrowRule(".day-chips .day-err"))
      : (mode === "wide" ? "" : narrowRule(".day-chips > .day-err-cell"));
    return /display:\s*([^;]+)/.exec(rule)?.[1]?.trim() ?? rowBaseDisplay;
  };
  assert.deepEqual([displayOf("wide", "title"), displayOf("wide", "row")], ["none", "flex"], "wide: only the row's last cell is drawn");
  assert.deepEqual([displayOf("narrow", "title"), displayOf("narrow", "row")], ["flex", "none"], "narrow: only the title's copy is drawn");
  for (const mode of ["wide", "narrow"]) {
    const shown = ["title", "row"].filter((copy) => displayOf(mode, copy) !== "none");
    assert.equal(shown.length, 1, `${mode}: one copy in the accessibility tree, read once`);
  }
});

// ----- the card's own width beside the History list (242b round 4) -----

/** An estimated text width: CJK (and the middot) one em, a space 0.3 em, anything else 0.62 em. No text layout here. */
const estimatedText = (text, px) => [...text].reduce((sum, char) => sum + (/[\u4e00-\u9fff·]/.test(char) ? 1 : /\s/.test(char) ? 0.3 : 0.62) * px, 0);

/**
 * The card's width as its content takes it up: wide, the title's cell plus the five count cells; narrow, a grid
 * whose four equal columns and whose spanning title row settle at the wider of the two. The side padding is the
 * sheet's (12px wide, 8px narrow), the hairlines and the card's own 1.5px border are counted. The fake DOM has no
 * text layout, so the words are measured with `estimatedText` — a model, not a browser; the wide comparison below
 * has hundreds of pixels of room, and the narrow stretch does not depend on it.
 */
function dayCardContentWidth(card, drawing) {
  const narrow = drawing === "narrow";
  const cellWidth = (cell) => {
    const padding = narrow ? 8 : 12;
    if (cell.className.split(" ").includes("lbl")) {
      const title = cell.children[0].textContent.trim();
      const small = byTag(cell, "small")[0].textContent;
      const err = narrow ? byClass(cell, "day-err")[0] : null;
      const errWidth = err === null ? 0 : 12 + estimatedText(byTag(err, "b")[0].textContent, 15) + 6 + estimatedText(byTag(err, "span")[0].textContent, 12);
      return padding * 2 + estimatedText(title, 11) + 10 + estimatedText(small, 11) + errWidth;
    }
    const numberWidth = estimatedText(byTag(cell, "b")[0].textContent, 15);
    const wordWidth = estimatedText(byTag(cell, "span")[0].textContent, 12);
    // Narrow the counts stack (round 5): the wider of the number and its word sets the cell, not their sum.
    return padding * 2 + (narrow ? Math.max(numberWidth, wordWidth) : numberWidth + 6 + wordWidth);
  };
  if (!narrow) {
    const cells = card.children.map(cellWidth);
    return cells.reduce((sum, width) => sum + width, 0) + (cells.length - 1) + 3;
  }
  const counts = card.children.slice(1, -1); // the last cell is display:none in the narrow drawing
  const columns = counts.map(cellWidth).reduce((sum, width) => sum + width, 0) + (counts.length - 1);
  return Math.max(columns, cellWidth(card.children[0])) + 3;
}

/**
 * The card's box and the History list's box at one page content width. Both are blocks of the page, so the list
 * takes the whole width; the card is a stretchable item of its `.wk-day` column — stretched in the narrow drawing
 * (below 860, the sheet's `align-self: stretch`), as wide as its content (left) in the wide one. The rects are read
 * back through getBoundingClientRect.
 */
const NARROW_MAX = 859; // 242b round 6: the card's narrow drawing is the map's own 860 boundary (≤859 / ≥860)
function histDayBoxes(root, width) {
  const card = cardOf(root);
  const list = byClass(root, "wk-list")[0];
  const row = { left: 0, right: width, width };
  const stretches = (rule) => /align-self:\s*stretch/.test(rule) || /(?:^|;)\s*width:\s*100%/.test(rule);
  const narrow = width <= NARROW_MAX;
  const stretched = narrow ? stretches(narrowRule(".day-chips")) : stretches(cssRule(".day-chips"));
  const content = Math.min(dayCardContentWidth(card, narrow ? "narrow" : "wide"), width);
  card.rect = stretched ? { ...row } : { left: 0, right: content, width: content };
  list.rect = { ...row };
  return { card, list };
}

test("P6 (242b round 4, round 6) the card's own width beside the History list: narrow (320 … 859) it fills the row and its left and right edges are the list's (within 1px); wide (860, 1280) it is as wide as its content, narrower than the list", async () => {
  const en = await histDayOf("en");
  const zh = await histDayOf("zh");
  for (const width of [320, 360, 400, 420, 520, 600, 859]) {
    for (const [lang, root] of [["zh", zh.root], ["en", en.root]]) {
      const { card, list } = histDayBoxes(root, width);
      const cardRect = card.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      assert.ok(Math.abs(cardRect.left - listRect.left) <= 1, `${lang} ${width}px: the left edges meet (${cardRect.left} vs ${listRect.left})`);
      assert.ok(Math.abs(cardRect.right - listRect.right) <= 1, `${lang} ${width}px: the right edges meet (${cardRect.right} vs ${listRect.right})`);
    }
  }
  assert.match(cssRule(".day-chips"), /align-self:\s*flex-start/, "wide: as wide as its content, left");
  assert.match(narrowRule(".day-chips"), /align-self:\s*stretch/, "narrow: the whole row");
  // The model can tell the two apart: the card's content alone would sit inside the row.
  assert.ok(dayCardContentWidth(cardOf(zh.root), "narrow") < 860, "narrow: the content alone would sit inside the row");
  // Wide (860, 1280): the card is content-width and narrower than the list, in both languages.
  for (const width of [860, 1280]) {
    for (const [lang, root] of [["zh", zh.root], ["en", en.root]]) {
      const { card, list } = histDayBoxes(root, width);
      const cardRect = card.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      assert.ok(cardRect.width < listRect.width, `${lang} ${width}px: the card (${cardRect.width}) is narrower than the list (${listRect.width})`);
    }
  }
});

// ----- the narrow counts at the widths the Owner measured (242b round 5) -----

/**
 * The narrow drawing's four counts at one container width, from the sheet's declarations (the fake DOM has no
 * layout engine): the card's 1.5px border, the four equal grid columns, each cell's side padding and hairline, and
 * the cell's own layout — the number above the word (a column) or beside it (a row) — decide how much width the
 * word gets. A word wider than that wraps when `white-space` allows it (two lines, two client rects) and spills
 * when it does not; the test asks for one line that fits.
 */
function narrowDayLayout(card, width) {
  const content = width - 2 * 1.5;
  const columns = Number(/repeat\((\d+),/.exec(narrowRule(".day-chips"))?.[1] ?? NaN);
  assert.ok(Number.isFinite(columns), "the narrow grid's column count");
  const cellRule = narrowRule(".day-chips > *");
  const pad = Number(/padding-left:\s*(\d+)px/.exec(cellRule)?.[1] ?? NaN);
  assert.ok(Number.isFinite(pad), "the narrow cell's side padding");
  const nowrap = /white-space:\s*nowrap/.test(cellRule);
  const stacked = /flex-direction:\s*column/.test(narrowRule(".day-chips > div:not(.lbl)"));
  const gap = Number(/(?:^|;)\s*gap:\s*(\d+)px/.exec(cellRule)?.[1] ?? 6);
  const cellWidth = content / columns;
  const cells = [...card.children].slice(1, -1).map((node, index) => {
    const numberNode = byTag(node, "b")[0];
    const wordNode = byTag(node, "span")[0];
    const numberWidth = estimatedText(numberNode.textContent, 15);
    const wordWidth = estimatedText(wordNode.textContent, 12);
    const inner = cellWidth - 2 * pad - (index === 0 ? 0 : 1); // the hairline before every count but the first
    const available = stacked ? inner : inner - numberWidth - gap;
    const lines = nowrap ? 1 : Math.max(1, Math.ceil(wordWidth / Math.max(available, 1)));
    wordNode.rect = { left: 0, right: wordWidth, width: wordWidth, top: 0, bottom: lines * 18, height: lines * 18 };
    wordNode.rects = Array.from({ length: lines }, (_, line) => ({ left: 0, right: Math.min(wordWidth, available), width: Math.min(wordWidth, available), top: line * 18, bottom: line * 18 + 18, height: 18 }));
    return { node, text: wordNode.textContent, cellWidth, available, wordWidth, lines, overflow: lines === 1 && wordWidth > available, word: wordNode };
  });
  // The title's row: the title, its clock and the errors count on the one line.
  const label = card.children[0];
  const small = byTag(label, "small")[0].textContent;
  const err = byClass(label, "day-err")[0];
  const titleWidth = estimatedText(label.children[0].textContent.trim(), 11) + 10 + estimatedText(small, 11)
    + 12 + estimatedText(byTag(err, "b")[0].textContent, 15) + 6 + estimatedText(byTag(err, "span")[0].textContent, 12);
  return { cellWidth, cells, nowrap, stacked, titleFits: titleWidth <= content - 2 * pad, titleWidth };
}

test("P7 (242b rounds 5–6) narrow at 320/360/420/520/600/859: the four counts share one row, every word is one line inside its quarter, nothing overflows the page, and the card's edges are the list's", async () => {
  const { root } = await histDayOf("zh");
  const card = cardOf(root);
  for (const width of [320, 360, 420, 520, 600, 859]) {
    histDayBoxes(root, width); // the card's and the list's boxes (both the page's row)
    const { cells, titleFits } = narrowDayLayout(card, width);
    // Four counts, one row: the narrow grid's four equal columns; the title spans the row above.
    const rows = narrowRows(card);
    assert.deepEqual(rows.map((row) => row.length), [1, 4], `${width}px: title row + four counts`);
    assert.deepEqual(rows[1].map((node) => byTag(node, "span")[0].textContent), ["派发", "方案会审", "方案执行", "交付会审"]);
    for (const cell of cells) {
      // One line per word: the height, the client rects and the room it was given all agree.
      assert.equal(cell.word.getClientRects().length, 1, `${width}px: ${cell.text} on one line`);
      assert.equal(cell.word.getBoundingClientRect().height, 18, `${width}px: ${cell.text} one 18px line`);
      assert.ok(!cell.overflow, `${width}px: ${cell.text} fits its quarter (${cell.wordWidth.toFixed(1)} <= ${cell.available.toFixed(1)})`);
    }
    assert.ok(titleFits, `${width}px: the title's row fits the card`);
    // The page cannot scroll sideways: the card is exactly the list's row (edges within 1px) and every piece of its
    // content fits inside it, so nothing sticks out past the page.
    const cardRect = card.getBoundingClientRect();
    const listRect = byClass(root, "wk-list")[0].getBoundingClientRect();
    assert.ok(Math.abs(cardRect.left - listRect.left) <= 1, `${width}px: left edges (${cardRect.left} vs ${listRect.left})`);
    assert.ok(Math.abs(cardRect.right - listRect.right) <= 1, `${width}px: right edges (${cardRect.right} vs ${listRect.right})`);
  }
  // Structural guard for the same rule: the list column clips horizontal overflow and can shrink, so even a word
  // that did not fit could never widen the page.
  assert.match(cssSource, /\.listcol, \.detailcol \{[^}]*min-width:\s*0/s, "the list column may shrink");
  assert.match(cssSource, /\.listcol, \.detailcol \{[^}]*overflow-x:\s*hidden/s, "and it clips horizontal overflow");
});

test("P8 (242b round 6) from 860px of container the wide drawing is back: the five counts on ONE row (the card as wide as its content and narrower than the list) — in both languages; the boundary is the map's own 860", async () => {
  const en = await histDayOf("en");
  const zh = await histDayOf("zh");
  for (const [lang, root] of [["zh", zh.root], ["en", en.root]]) {
    const card = cardOf(root);
    for (const width of [860, 1280]) {
      const { card: boxed, list } = histDayBoxes(root, width);
      assert.equal(boxed, card);
      const content = dayCardContentWidth(card, "wide");
      // Everything the card draws (the title's cell and the five counts) fits one flex line of that width.
      assert.ok(content <= width, `${lang} ${width}px: the five counts stay on one row (${content.toFixed(1)} <= ${width})`);
      const cardRect = card.getBoundingClientRect();
      assert.ok(cardRect.width < list.getBoundingClientRect().width, `${lang} ${width}px: content-wide, narrower than the list (${cardRect.width} vs ${list.getBoundingClientRect().width})`);
      // The wide row is the title's cell and the five counts, the errors the last of them; nothing is stacked.
      assert.deepEqual(card.children.slice(1).map((cell) => byTag(cell, "span")[0].textContent),
        lang === "zh" ? ["派发", "方案会审", "方案执行", "交付会审", "出错"] : ["Dispatched", "Plan reviews", "Work done", "Work reviews", "Errors"]);
      assert.equal(card.children.at(-1).className, "day-err-cell", "the errors stays the last of the five");
      assert.match(cssRule(".day-chips"), /display:\s*inline-flex/, "a row of chips, not the narrow grid");
      assert.doesNotMatch(cssRule(".day-chips > div:not(.lbl)"), /flex-direction:\s*column/, "the counts are not stacked in the wide drawing");
    }
  }
  // The same boundary as the platform map's wide drawing (the Lead's rule): narrow up to 859, wide from 860.
  assert.match(cssSource, /@container \(min-width: 860px\)/, "the map's wide drawing");
  assert.match(cssSource, /@container \(max-width: 859px\)/, "the card's narrow drawing: the same 860 boundary");
  assert.doesNotMatch(cssSource, /@container \(max-width: 520px\)/, "the old 520 boundary is gone");
});

test("P9 the window dropdown: the filter triggers' own menu, Esc and a click outside close it (the app's one open key), the items mark the chosen window, a pick writes it", async () => {
  const { root, actions } = await histDayOf("en", null, periodBody(), TK({ days: "7" }), "days");
  const dropdown = byClass(cardOf(root).children[0], "pd")[0];
  assert.ok(byClass(dropdown, "wk-ddm")[0], "the menu is open while the app's key says so");
  const trigger = byTag(dropdown, "button")[0];
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(trigger.getAttribute("data-fk"), "dd:days", "the app's open key, so Esc / outside clicks close it");
  const items = byClass(dropdown, "wk-ddm")[0].children;
  assert.deepEqual(items.map((item) => item.getAttribute("data-fk")), ["ddi:days:1", "ddi:days:7", "ddi:days:30"], "the three windows, in order");
  assert.deepEqual(items.map((item) => item.getAttribute("aria-checked")), ["false", "true", "false"], "the fragment's window is marked");
  assert.deepEqual(items.map((item) => item.textContent), ["Past 24h", "Past 7 days", "Past 30 days"]);
  // A pick writes the window through the ONE action, exactly like a filter pick.
  items[2].click();
  assert.deepEqual(actions.calls.filter(([name]) => name === "setPeriod"), [["setPeriod", "30"]]);
  // The arrow keys walk the items (the shared menu behaviour).
  fakeDocument.activeElement = null;
  byClass(dropdown, "wk-ddm")[0].fire("keydown", { key: "ArrowDown", preventDefault: () => {} });
  assert.equal(fakeDocument.activeElement, items[0], "arrow down from the menu goes to its first item");
  // Closed: the trigger alone, no menu.
  const shut = await histDayOf("en", null, periodBody(), TK(), null);
  assert.equal(byClass(cardOf(shut.root).children[0], "wk-ddm").length, 0);
  assert.equal(byTag(cardOf(shut.root).children[0], "button")[0].getAttribute("aria-expanded"), "false");
});

test("P10 switching windows never shows one window's numbers under another's title: before the answer arrives the card keeps its place with dashes — the old window's numbers are nowhere", async () => {
  // days=7 chosen, the days-1 answer the only one on hand: the page passes NO period body for the 7.
  const { root } = await histDayOf("en", null, null, TK({ days: "7" }));
  const card = cardOf(root);
  assert.ok(card, "the card stays drawn (the route has answered before)");
  assert.equal(byTag(card.children[0], "button")[0].textContent, "Past 7 days", "the new title at once");
  assert.deepEqual(card.children.slice(1).map((cell) => byTag(cell, "b")[0].textContent), ["—", "—", "—", "—", "—"], "dashes, never the old window's numbers");
  assert.deepEqual(card.children.slice(1).map((cell) => byTag(cell, "span")[0].textContent), ["Dispatched", "Plan reviews", "Work done", "Work reviews", "Errors"], "the words stay");
  assert.equal(byTag(card.children[0], "small").length, 0, "no clock: this window has no answer to be as of");
  assert.equal(byClass(usageOf(root), "tk-head")[0].textContent.includes("—"), true, "the token line waits the same way");
  // And when the answer lands, the numbers are the new window's own.
  const arrived = await histDayOf("en", null, periodBody({ days: 7, counts: { dispatched: 83, planReview: 9, planDone: 51, deliveryReview: 23, errors: 4 } }), TK({ days: "7" }));
  assert.deepEqual(cardOf(arrived.root).children.slice(1).map((cell) => byTag(cell, "b")[0].textContent), ["83", "9", "51", "23", "4"]);
});

test("P11 the route absent (or never answered): no card at all — the list, the search and the filters draw as usual", async () => {
  const { root } = await histDayOf("en", null, periodBody(), TK({ present: false }));
  assert.equal(cardOf(root), undefined, "no counts card");
  assert.equal(usageOf(root), undefined, "no token line");
  assert.equal(byClass(root, "wk-search").length, 1, "the search box as usual");
  assert.equal(byClass(root, "wk-dd").length, 4, "the four filter triggers as usual (the window menu is not one of them now)");
  assert.equal(byClass(root, "row").length, 2, "the rows as usual");
});

test("P12 the token line, folded by default: the word, the window's total with its cache share and the arrow; nothing counted reads 'no records', never a bare 0; the fold is the page's own", async () => {
  const { root, actions } = await histDayOf("en");
  const head = byClass(usageOf(root), "tk-head")[0];
  assert.ok(head, "the folded line under the counts");
  assert.equal(head.getAttribute("aria-expanded"), "false");
  assert.equal(head.getAttribute("data-fk"), "tk:head");
  assert.equal(byClass(head, "k")[0].textContent, "token usage");
  assert.deepEqual([byTag(head, "b")[0].textContent, byTag(head, "b")[0].getAttribute("aria-label")], ["2.42B", "2.42 billion"], "the compact figure on screen, the complete word for the reader");
  assert.equal(byTag(head, "small")[0].textContent, "94.6% cached");
  assert.equal(byClass(usageOf(root), "tk-body").length, 0, "folded: no body");
  head.click();
  assert.deepEqual(actions.calls.filter(([name]) => name === "toggleCardFold"), [["toggleCardFold", "tk"]], "the page's own fold mechanism");
  // Open: the body joins it (the fold the app kept is what the card draws).
  const open = await histDayOf("en", null, periodBody({ usage: { ...periodBody().usage, lanes: laneUsage(2), projects: [] } }), TK({ open: true }));
  assert.equal(byClass(open.root, "tk-body").length, 1);
  assert.equal(byClass(usageOf(open.root), "tk-head")[0].getAttribute("aria-expanded"), "true");
  // Chinese: the same line, its own words and its own rounding.
  const zh = await histDayOf("zh");
  const zhHead = byClass(usageOf(zh.root), "tk-head")[0];
  assert.deepEqual([byTag(zhHead, "b")[0].textContent, byTag(zhHead, "b")[0].getAttribute("aria-label")], ["24.20 亿", "24.20 亿"]);
  assert.equal(byTag(zhHead, "small")[0].textContent, "其中缓存 94.6%");
  // Nothing counted: "no records", and no cache share to speak of.
  const none = await histDayOf("en", null, periodBody({ usage: { runs: 5, unrecorded: 5, fresh: 0, cached: 0 } }));
  const noneHead = byClass(usageOf(none.root), "tk-head")[0];
  assert.equal(byTag(noneHead, "b")[0].textContent, "no records");
  assert.equal(byTag(noneHead, "small").length, 0);
  // This window's answer still on the wire: a dash, not another window's total.
  const waiting = await histDayOf("en", null, null, TK({ days: "7" }));
  assert.equal(byTag(byClass(usageOf(waiting.root), "tk-head")[0], "b")[0].textContent, "—");
});

test("P13 the opened card's three views: lanes (the logos' own nodes), projects (name, or the slug, or the unassigned word), subscriptions (the brand's own title and its small word); a radio group, one always on", async () => {
  const period = periodBody({ usage: { ...periodBody().usage, lanes: laneUsage(3), projects: [
    { slug: "shop-api-1a2b3c4d", name: "shop-api", fresh: 10, cached: 5 },
    { slug: "beta", name: null, fresh: 3, cached: 0 },
    { slug: null, name: null, fresh: 1, cached: 0 },
  ] }, subscriptions: subUsage });
  const base = { period, tk: TK({ open: true }) };
  // The lane view (the default): the brand-logo lane nodes, the totals, the two-segment bars against the biggest row.
  const lane = await histDayOf("en", null, base.period, base.tk);
  const laneRows = byClass(lane.root, "tk-r");
  assert.deepEqual(laneRows.map((row) => byClass(row, "lane-name")[0].textContent), ["lane1", "lane2", "lane3"]);
  const barWidths = (row) => {
    const bar = byClass(row, "tk-bar")[0];
    return [bar.children[0].style.width, bar.children[1].style.width];
  };
  assert.ok(Math.abs(parseFloat(barWidths(laneRows[0])[0]) - (90 / 95) * 100) < 0.01, "the fresh share against the biggest row");
  assert.ok(Math.abs(parseFloat(barWidths(laneRows[0])[1]) - (5 / 95) * 100) < 0.01, "the cached share beside it");
  assert.equal(barWidths(laneRows[1])[0], `${(80 / 95) * 100}%`, "every row measured against the same biggest");
  // The segments are a radio group; the lanes view is on.
  const segments = byClass(lane.root, "tk-seg")[0].children.filter((child) => child.tag === "button");
  assert.deepEqual(segments.map((seg) => [seg.getAttribute("data-fk"), seg.getAttribute("aria-pressed")]), [["tk:lane", "true"], ["tk:proj", "false"], ["tk:sub", "false"], ["tk:tps", "false"]]);
  segments[1].click();
  assert.deepEqual(lane.actions.calls.filter(([name]) => name === "toggleTkBy"), [["toggleTkBy", "proj"]]);
  // The project view: the name, the slug when no name, the unassigned word when neither.
  const proj = await histDayOf("en", null, base.period, TK({ open: true, by: "proj" }));
  assert.deepEqual(byClass(proj.root, "tk-r").map((row) => byClass(row, "n")[0].textContent), ["shop-api", "beta", "Unassigned"]);
  assert.ok(byClass(proj.root, "tk-r").every((row) => byClass(row, "n")[0].className.split(" ").includes("pj")), "projects are plain text, not lane nodes");
  // The subscription view: /api/quota's own order; the brand's name speaks, the brand-less one its first lane.
  const sub = await histDayOf("en", null, base.period, TK({ open: true, by: "sub" }));
  const subRows = byClass(sub.root, "tk-r");
  assert.deepEqual(subRows.map((row) => byClass(row, "lane-name")[0].textContent), ["GLM", "deepseek-flash"], "the silent subscription is not listed");
  assert.deepEqual(subRows.map((row) => byTag(row, "small")[0].textContent), ["quota 58% used", "past 7 days"], "the weekly window's share, or the word for having none");
  assert.equal(byTag(subRows[1], "b")[0].textContent, "no records", "nothing counted, something unrecorded");
  assert.ok(parseFloat(barWidths(subRows[0])[0]) < 12, "a subscription's bar against its own biggest");
  // Chinese: the same three views, their own words.
  const zhSub = await histDayOf("zh", null, base.period, TK({ open: true, by: "sub" }));
  assert.deepEqual(byClass(zhSub.root, "tk-r").map((row) => byTag(row, "small")[0].textContent), ["额度用掉 58%", "过去 7 天"]);
  assert.equal(byTag(byClass(zhSub.root, "tk-r")[1], "b")[0].textContent, "没有记录");
  const zhProj = await histDayOf("zh", null, base.period, TK({ open: true, by: "proj" }));
  assert.equal(byClass(zhProj.root, "tk-r").at(-1).textContent.includes("未归属"), true);
});

test("P14 more than eight rows: the first seven stand, then one row carries the rest's sum (其他 N 条 / 其他 N 个); the note counts the runs left out, and only then; the legend names the two segments", async () => {
  const period = periodBody({ usage: { ...periodBody().usage, lanes: laneUsage(9), projects: [] } });
  const lane = await histDayOf("en", null, period, TK({ open: true }));
  const rows = byClass(lane.root, "tk-r");
  assert.equal(rows.length, 8, "seven rows + the rest");
  assert.deepEqual(rows.slice(0, 7).map((row) => byClass(row, "lane-name")[0].textContent), ["lane1", "lane2", "lane3", "lane4", "lane5", "lane6", "lane7"]);
  const rest = rows.at(-1);
  assert.equal(rest.textContent.includes("2 others"), true, "the rest's own count");
  assert.equal(byTag(rest, "b")[0].textContent, "40", "the rest's sum (30 fresh + 10 cached)");
  assert.ok(Math.abs(parseFloat(byClass(rest, "tk-bar")[0].children[0].style.width) - (30 / 95) * 100) < 0.01, "the rest's bar measured against the same biggest");
  // The lane view's note: how many runs were left out, and only when some were.
  const note = (root) => byClass(root, "tk-foot")[0].children.find((child) => child.tag === "p");
  assert.match(note(lane.root).textContent, /^18 of 190 runs had no usage record and were left out\.$/);
  const allCounted = await histDayOf("en", null, periodBody({ usage: { ...periodBody().usage, unrecorded: 0, lanes: laneUsage(2) } }), TK({ open: true }));
  assert.equal(note(allCounted.root), undefined, "nothing left out: no note");
  // The projects' rest row has its own counter word.
  const proj = await histDayOf("en", null, periodBody({ usage: { ...periodBody().usage, projects: laneUsage(9).map((row, i) => ({ slug: `p${i + 1}`, name: null, fresh: row.fresh, cached: row.cached })) } }), TK({ open: true, by: "proj" }));
  assert.equal(byClass(proj.root, "tk-r").length, 8);
  assert.equal(byClass(proj.root, "tk-r").at(-1).textContent.includes("2 others"), true);
  // Many small lanes can outweigh the biggest one together: the bars are measured against the rest, none runs out of its track.
  const flat = Array.from({ length: 20 }, (_, i) => ({ lane: `l${i}`, fresh: 1, cached: 9 }));
  const even = await histDayOf("en", null, periodBody({ usage: { ...periodBody().usage, lanes: flat } }), TK({ open: true }));
  assert.deepEqual(byClass(even.root, "tk-bar").map((bar) => parseFloat(bar.children[1].style.width)).filter((w) => w > 90), []);
  // One list, one unit — the biggest row's; a count too small for it says so instead of reading 0.
  const mixed = periodBody({ usage: { ...periodBody().usage, lanes: [4.85e8, 4424e4, 3e5].map((fresh, i) => ({ lane: `l${i}`, fresh, cached: 0 })) } });
  const figures = (view) => byClass(view.root, "tk-r").map((row) => byTag(row, "b")[0].textContent);
  assert.deepEqual(figures(await histDayOf("zh", null, mixed, TK({ open: true }))), ["4.85 亿", "0.44 亿", "<0.01 亿"]);
  assert.deepEqual(figures(await histDayOf("en", null, mixed, TK({ open: true }))), ["485.0M", "44.2M", "0.3M"]);
  const tail = periodBody({ usage: { ...periodBody().usage, lanes: [...Array(9)].map((_, i) => ({ lane: `l${i}`, fresh: i < 7 ? 2e8 : 1e6, cached: 0 })) } });
  assert.equal(figures(await histDayOf("zh", null, tail, TK({ open: true }))).at(-1), "0.02 亿", "the others' row too");
  const subs = periodBody({ subscriptions: [2e8, 1e6].map((fresh, i) => ({ brand: null, lanes: [`s${i}`], since: null, usedPercent: null, fresh, cached: 0, unrecorded: 0 })) });
  assert.deepEqual(figures(await histDayOf("zh", null, subs, TK({ open: true, by: "sub" }))), ["2.00 亿", "0.01 亿"], "and the subscriptions");
  // No quota read yet: say so, not a note about numbers that are not there.
  const unread = await histDayOf("en", null, periodBody({ subscriptions: [] }), TK({ open: true, by: "sub" }));
  assert.equal(note(unread.root).textContent, "Not read yet");
  // One digit is drawn as two, so the column of percentages lines up.
  const few = await histDayOf("en", null, periodBody({ subscriptions: [{ brand: "claude", lanes: ["opus"], since: null, usedPercent: 5, fresh: 9, cached: 0, unrecorded: 0 }] }), TK({ open: true, by: "sub" }));
  assert.equal(byTag(byClass(few.root, "tk-r")[0], "small")[0].textContent, "quota 05% used");
  // Read, but nothing ran since the resets: that is not "not read".
  const quiet = await histDayOf("en", null, periodBody({ subscriptions: [{ brand: "claude", lanes: ["opus"], since: null, usedPercent: 18, fresh: 0, cached: 0, unrecorded: 0 }] }), TK({ open: true, by: "sub" }));
  assert.equal(note(quiet.root).textContent, "no records");
  // A run whose lane nobody can name keeps its row: the rows add up to the total.
  const lost = await histDayOf("en", null, periodBody({ usage: { ...periodBody().usage, lanes: [{ lane: null, fresh: 5, cached: 5 }] } }), TK({ open: true }));
  assert.equal(byClass(byClass(lost.root, "tk-r")[0], "n")[0].textContent, "Unassigned");
  // The server's last publication, gone stale, is still drawn (the lists draw it too).
  const stale = await histDayOf("en", null, { ...periodBody(), status: "stale" }, TK({}));
  assert.equal(byClass(stale.root, "pz-day").length, 1);
  // The subscriptions' note always speaks (it says what the numbers do not count).
  const sub = await histDayOf("en", null, periodBody({ subscriptions: subUsage }), TK({ open: true, by: "sub" }));
  assert.match(note(sub.root).textContent, /^Counted from each subscription's last weekly reset/);
  const zhSub = await histDayOf("zh", null, periodBody({ subscriptions: subUsage }), TK({ open: true, by: "sub" }));
  assert.match(note(zhSub.root).textContent, /^从各自上次每周重置算起/);
  // The legend, every view: the fresh share in the accent, the cached grey beside it.
  const legend = (root) => byClass(root, "tk-foot")[0].children.filter((child) => child.tag === "span").map((span) => [span.className, span.textContent]);
  assert.deepEqual(legend(lane.root), [["a", "New"], ["b", "Cached"]]);
  assert.deepEqual(legend(zhSub.root), [["a", "新读写"], ["b", "缓存"]]);
});

// =====================================================================
// W) the wording sweep
// =====================================================================

test("A-empty (273) the map no longer says 'No runs going in the other N projects': a run-less project with nothing unresolved draws nothing, and when nothing moves the empty words are the only line", async () => {
  const runs = [snapLive("run_solo", { title: "The only going run" })];
  const snapshot = snapshotOf({ runs, projects: [snapProject("shop-api"), snapProject("_sandbox"), snapProject("batch21")] });
  const vm = await mapVmOf(await chain(snapshot));
  assert.equal(vm.projects.length, 1, "only projects with listed runs get a block");
  assert.equal("restCount" in vm, false, "the old count of 'the other projects' is gone from the view model");
  assert.equal(vm.projectCount, 3, "the total still counts every project (the empty words use it)");
  const root = region();
  const actions = recorder();
  renderMain(root, vm, "en", UI0(), actions);
  assert.equal(byClass(root, "pz-proj").length, 1);
  assert.equal(byClass(root, "pz-rest").length, 0, "the retired foot line is not drawn");
  assert.equal(byClass(root, "pz-rests").length + byClass(root, "pz-rest-proj").length, 0, "no unresolved failure: no fold line either");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "pz-rest").length, 0);
  // The now-empty project (only an ended run, no failure): the empty words, nothing under them but the legend.
  const idle = await mapVmOf(await chain(snapshotOf({ runs: [snapRun("run_done", { terminalAt: ago(HOUR) })], projects: [snapProject("shop-api")] })));
  const idleRoot = region();
  renderMain(idleRoot, idle, "en", UI0(), recorder());
  assert.equal(byClass(idleRoot, "pz-proj").length, 0);
  assert.equal(byClass(idleRoot, "empty")[0].textContent, "Nothing is moving right now.");
  assert.equal(byClass(idleRoot, "pz-rest").length + byClass(idleRoot, "pz-rests").length + byClass(idleRoot, "pz-rest-proj").length, 0);
  const zh = region();
  renderMain(zh, vm, "zh", UI0(), recorder());
  assert.doesNotMatch(zh.textContent, /其余 \d+ 个项目眼下没有任务在跑|看历史/);
});

test("A-await the map's track and the History rows speak the SAME waiting words as the Now page: a delivery awaiting the Lead is never 'Done'", async () => {
  const bodies = await getShop();
  // The map's track (its label is the state in words).
  const mapVm = workers.mapPage(await mainOf("map", bodies));
  const mapRoot = region();
  renderMain(mapRoot, mapVm, "en", UI0({ pzOpen: { "shop-api": true } }), recorder());
  const mapRow = find(mapRoot, (n) => n.getAttribute("data-fk") === "pz:run_rev")[0];
  assert.ok(mapRow, "the running review task's track");
  assert.match(mapRow.getAttribute("aria-label"), /In progress/, "a running review seat is a going track (never 'Done')");
  assert.doesNotMatch(mapRow.getAttribute("aria-label"), /Done/, "never 'Done' while a member still runs");
  // The History row.
  const histVm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const histRoot = region();
  renderWorkersPage(histRoot, histVm, "en", recorder());
  const histRow = find(histRoot, (n) => n.getAttribute("data-fk") === "row:run_rev")[0];
  assert.match(histRow.textContent, /waiting for the Lead/);
  const zhRow = find((() => { const r = region(); renderWorkersPage(r, histVm, "zh", recorder()); return r; })(), (n) => n.getAttribute("data-fk") === "row:run_rev")[0];
  assert.match(zhRow.textContent, /等主控处理/);
});

test("A-gutter the list column's content sits one gutter in, on narrow exactly like on wide: one rule carries it", () => {
  const global = cssSource.split("@media")[0];
  assert.match(global, /\.page \{[^}]*padding-left: var\(--pad\)/s, "the page's gutter is set once, outside the media blocks");
  assert.match(global, /\.page \{[^}]*padding-right: var\(--pad\)/s);
  assert.doesNotMatch(mediaBlock("(min-width: 900px)"), /\.page \{[^}]*padding-left/, "the wide block does not re-declare it (one place)");
  // The History's top: the day card's slot starts the 12px under the top bar that every page leaves, and the control
  // row keeps its 12px below the card; the platform map starts there too, with no margin of its own.
  const wkDay = cssRule(".wk-day").match(/margin-top:\s*(\d+)px/);
  assert.ok(wkDay, "the History's day-card slot declares a top margin");
  assert.equal(wkDay[1], "12", "the card starts 12px under the top bar, like the page gap");
  const wkTop = cssRule(".wk-top").match(/margin:\s*(\d+)px/);
  assert.ok(wkTop, "the History's control row declares a top margin");
  assert.equal(wkTop[1], "12", "the controls start 12px under the card");
  assert.doesNotMatch(cssRule(".pano"), /margin/, "the platform map takes the page gap and adds none");
  assert.match(cssSource, /\.page-gap\s*\{[^}]*height:\s*12px/s, "the same 12px of air the other pages carry");
});

test("A-ago relative times take ONE unit: minutes under an hour, hours under a day, days beyond — the card dials keep their own words", () => {
  assert.equal(i18n.formatAgo("en", 40 * 60000), "40m ago");
  assert.equal(i18n.formatAgo("en", 90 * 60000), "1h ago");
  assert.equal(i18n.formatAgo("en", 5 * 3600000), "5h ago");
  assert.equal(i18n.formatAgo("en", 30 * 3600000), "1d ago");
  assert.equal(i18n.formatAgo("zh", 40 * 60000), "40 分钟前");
  assert.equal(i18n.formatAgo("zh", 5 * 3600000), "5 小时前");
  assert.equal(i18n.formatAgo("zh", 30 * 3600000), "1 天前");
  assert.equal(i18n.formatAgo("en", 30_000), "just now");
});

test("A-foot the detail's footer no longer shows the machine reference or a second copy button; copying stays the head's one entry", async () => {
  const row = finishedRow("run_foot");
  const body = await bodyOf({ run: row, events: deliveredEvents("run_foot"), runs: [row] });
  const vm = panelOf(body);
  const root = region();
  const actions = recorder();
  renderSidebar(root, vm, "en", SUI(), [], {}, actions);
  assert.equal(byClass(root, "ref").length, 0, "the machine string is not shown");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "sb-copy").length, 0, "no second copy button");
  const lead = find(root, (n) => n.getAttribute("data-fk") === "sb-copy-lead")[0];
  assert.ok(lead, "the head's Copy for the Lead is the one entry");
  lead.click();
  assert.deepEqual(actions.calls.pop(), ["copyWorkerRef", vm], "it still copies (the reference rides in the copied text)");
});

test("A-deliver the Deliverable's own words: the decision square keeps its distance; WAO's own observations say so; a seat count reads 1/1 seats answered", async () => {
  assert.match(cssRule(".sb-decision .sym"), /margin-right:\s*6px/, "the decision square is not glued to its words");
  assert.equal(i18n.STRINGS.en["sb.d.source.system_observed"], "checked by Agent Union");
  assert.equal(i18n.STRINGS.zh["sb.d.source.system_observed"], "Agent Union 核对过");
  assert.equal(i18n.STRINGS.en["ov.seats"], "{in}/{total} answered");
  assert.equal(i18n.STRINGS.zh["ov.seats"], "{in}/{total} 人已答");
});

test("A-projfilter the project filter matches by slug, against the real row shape: a project's rows show, other projects' do not, and the old #workers link lands the same", async () => {
  const slug = "windows-agent-orchestrator-poc-8629bc9a";
  const runs = [
    snapLive("run_win1", { project: { slug, name: "windows-agent-orchestrator-poc" }, title: "Repo work one" }),
    snapLive("run_win2", { project: { slug, name: "windows-agent-orchestrator-poc" }, title: "Repo work two" }),
    snapLive("run_other", { project: { slug: "other-site", name: "other-site" }, title: "Other work" }),
  ];
  const snapshot = snapshotOf({ runs, projects: [snapProject(slug, "windows-agent-orchestrator-poc"), snapProject("other-site")] });
  const bodies = await chain(snapshot);
  // The old link's spelling and the new one parse to the same project state.
  assert.equal(workers.parseWorkersHash("#workers?project=" + slug).project, slug);
  assert.equal(workers.parseWorkersHash("#hist?project=" + slug).project, slug);
  // The History page shows the project's rows and nothing else.
  const vm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView(slug) });
  assert.equal(vm.empty, null, "the project's runs are on the list (never 'none')");
  assert.equal(vm.matched, 2);
  const { root } = pageOf(vm);
  const ids = find(root, (n) => typeof n.getAttribute("data-fk") === "string" && n.getAttribute("data-fk").startsWith("row:")).map((n) => n.getAttribute("data-fk"));
  assert.deepEqual(ids.sort(), ["row:run_win1", "row:run_win2"]);
  // A shape the server never sends but the client survives: a bare-string project rides too.
  const stringShaped = { overview: bodies.overview, workers: { truncated: false, workers: runs.map((r) => ({ ...r, project: r.project.slug })) }, attention: bodies.attention };
  const def = workers.buildWorkers(stringShaped, { refMs: GEN_MS, view: workers.emptyView(slug) });
  assert.equal(def.matched, 2, "a string project field matches by slug as well");
  const defNone = workers.buildWorkers(stringShaped, { refMs: GEN_MS, view: workers.emptyView("other-site") });
  assert.equal(defNone.matched, 1, "and the other project's own row is the one it keeps");
});

test("A-voice one run, one voice: the same square class, the same aria words and the same status words on the Now page and the History list", async () => {
  const HOUR = 3600000;
  const runs = [
    // 1. a decide item: the split review over run_rev (its seats answer it).
    snapRun("run_rev", { title: "Order export", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: "a".repeat(40), settledAt: ago(HOUR), settledSeq: 7 }) }),
    snapRun("run_s1", { title: "Seat one", laneId: "sol", agentId: "sol", taskType: "delivery_review", terminalAt: ago(40 * MIN), terminalSeq: 12 }),
    snapRun("run_s2", { title: "Seat two", laneId: "astra", agentId: "astra", taskType: "delivery_review", terminalAt: ago(30 * MIN), terminalSeq: 14 }),
    snapLive("run_s3", { title: "Seat three", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(6 * MIN), lastEffectAt: ago(5 * MIN) }),
    // 2. the delivery is not taken, and no decide item hangs on it (settled under the 60-minute reminder line).
    snapRun("run_ntk", { title: "Not taken", deliveryRequested: true, terminalAt: ago(70 * MIN), delivery: snapDelivery({ commit: "b".repeat(40), settledAt: ago(30 * MIN), settledSeq: 8 }) }),
    // 3. an anomaly: a plain failure.
    snapRun("run_failx", { title: "Broke", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
    // 4. silent.
    snapLive("run_sil", { title: "Quiet", liveness: "silent", quietSince: ago(40 * MIN), lastEffectAt: ago(40 * MIN) }),
    // 5. branch taken back (inside the two-hour "Just finished" window, so the Now page draws it too).
    snapRun("run_bpf", { title: "Branch taken", deliveryRequested: true, terminalAt: ago(90 * MIN), delivery: snapDelivery({ commit: "c".repeat(40), settledAt: ago(80 * MIN), settledSeq: 10, branchPresent: false }) }),
    // 6. branch not visible.
    snapRun("run_bpn", { title: "Branch hidden", deliveryRequested: true, terminalAt: ago(100 * MIN), delivery: snapDelivery({ commit: "d".repeat(40), settledAt: ago(90 * MIN), settledSeq: 11, branchPresent: null }) }),
  ];
  const snapshot = snapshotOf({ runs, consults: [snapConsult({ seats: [snapSeat("run_s1", "PASS"), snapSeat("run_s2", "FIX_FIRST"), snapSeat("run_s3", null)] })] });
  const bodies = await chain(snapshot);
  const histVm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const nowVm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });

  const rowOf = (root, fk) => find(root, (n) => n.getAttribute("data-fk") === fk)[0];
  const renderHist = () => { const r = region(); renderWorkersPage(r, histVm, "en", recorder()); return r; };
  const renderNow = () => { const r = region(); renderMain(r, nowVm, "en", UI0({ folds: cardsOpen({ "sec:wait": true, "sec:done": true }) }), recorder()); return r; };
  const hist = renderHist();
  const now = renderNow();

  const squareOf = (row) => byClass(row, "sym")[0];
  const expect = {
    run_rev: { tone: "warn", word: /waiting for the Lead/, why: "a decide item hangs on it (the reviewers disagree)" },
    run_ntk: { tone: "ok", word: /not accepted yet/, why: "no decide item: the good colour, and the words say the delivery is waiting" },
    run_failx: { tone: "bad", word: /Failed/, why: "a failure is red; only a decide item makes it the attention colour" },
    run_sil: { tone: "warn", word: /No activity/, why: "no activity is the warning everywhere: the anomaly word, the same on all pages" },
    run_bpf: { tone: "ok", word: /Done · 1h ago/, why: "a taken-back branch is a settled run: plain Done" },
    run_bpn: { tone: "idle", word: /delivery not visible/, why: "no branch: the delivery cannot be seen — said, not invented" },
  };
  for (const [runId, want] of Object.entries(expect)) {
    const h = rowOf(hist, "row:" + runId);
    assert.ok(h, runId + ": drawn on the History list");
    const hs = squareOf(h).className.split(" ").find((c) => c.startsWith("sym-"));
    assert.equal(hs, "sym-" + want.tone, runId + ": the tone is the one the rules give — " + want.why);
    assert.match(rowWords(h), want.word, runId + ": the History row says it (" + want.why + ")");
    // The Now page draws every run of this fixture: a finished one as a "just finished" row, the going one as a
    // card, one that waits for the Lead as its waiting card. The node MUST be there — a missing one is a failure,
    // never a skipped comparison.
    const going = runId === "run_sil" || runId === "run_rev"; // running first: run_rev's seat is still out
    const waitingItem = nowVm.wait.items.find((item) => item.entry?.runIds.includes(runId));
    const nowRow = rowOf(now, going ? "card:" + runId : waitingItem !== undefined ? "need:" + waitingItem.id : "row:" + runId);
    assert.ok(nowRow, runId + ": the Now page draws " + (going ? "its card" : waitingItem !== undefined ? "its waiting card" : "its just-finished row"));
    const ns = squareOf(nowRow).className.split(" ").find((c) => c.startsWith("sym-"));
    assert.equal(ns, hs, runId + ": the Now page agrees with the others on the colour");
    assert.equal(squareOf(nowRow).getAttribute("aria-label"), squareOf(h).getAttribute("aria-label"), runId + ": and on the aria words");
    // A going run's card names its state by the square (aria) and its stage by the word on the title row; a
    // waiting row speaks with the item that asks (its own status word, batch 237b); a finished row says its voice.
    if (going) assert.match(squareOf(nowRow).getAttribute("aria-label"), want.word, runId + ": the card's square says it");
    else if (waitingItem !== undefined) {
      const itemWord = waitingItem.kind === "consult_split" ? /Reviewers disagree/ : /Failed/;
      assert.match(nowRow.textContent, itemWord, runId + ": the waiting row speaks with its item");
    } else assert.match(rowWords(nowRow), want.word, runId + ": and says it");
  }
  // The reviewers of the split review are not rows of their own: the review hangs on the reviewed task.
  assert.equal(rowOf(hist, "row:run_s2"), undefined, "a reviewer is no History row");
  // The waiting count agrees with the directory's own decide count (the top bar's number moved to the overview body alone).
  const waitingRows = find(hist, (n) => n.getAttribute("aria-pressed") !== "true" && n.className.split(" ").includes("row")).filter((n) => byClass(n, "sym")[0]?.className.includes("sym-warn") && /waiting for the Lead/.test(n.textContent));
  const decideCount = bodies.overview.counts.decide.open + bodies.overview.counts.decide.unknown;
  assert.equal(waitingRows.length, decideCount, "the orange waiting rows on the list are exactly the overview's decide count (" + decideCount + ")");

  assert.deepEqual(Object.keys(model.buildTopbar(netOf(bodies, "map"), "hist", GEN_MS)).sort(), ["freshness", "page"], "the top bar itself carries no counts any more");
});

test("A-mark the map's open task carries the selected mark (any run of the task opens it), like the history rows and the now cards", async () => {
  const bodies = await getShop();
  const mapVm = workers.mapPage(await mainOf("map", bodies));
  const root = region();
  renderMain(root, { ...mapVm }, "en", UI0({ run: "run_s1", pzOpen: { "shop-api": true } }), recorder());
  const marked = find(root, (n) => n.className.split(" ").includes("sel")).map((n) => n.getAttribute("data-fk"));
  assert.deepEqual(marked, ["pz:run_rev"], "a reviewer's run is open: the task it reviewed is the marked track");
  const none = region();
  renderMain(none, { ...mapVm }, "en", UI0({ run: null, pzOpen: { "shop-api": true } }), recorder());
  assert.equal(find(none, (n) => n.className.split(" ").includes("sel")).length, 0);
});

// =====================================================================
// S) one run, one status (batch 235c): the square's colour, its aria words and the status words are the
//    same on the Now page, the map, the History list and the open run's panel. Waiting for the Lead means
//    ONE thing: a decide item of the attention names the run in its runIds (seatRunIds attach nothing).
// =====================================================================

const toneClass = (square) => square.className.split(" ").find((c) => c.startsWith("sym-"));
const looksOf = (square, words) => ({ tone: toneClass(square), aria: square.getAttribute("aria-label"), words });
const atFk = (root, ...fks) => fks.flatMap((fk) => find(root, (n) => n.getAttribute("data-fk") === fk))[0];

/** The open run's panel top: the status square (colour + aria) and the status words beside it. */
function panelLooks(body, lang) {
  const root = region("aside");
  renderSidebar(root, panelOf(body), lang, SUI(), [], {}, recorder());
  const stat = byClass(byClass(root, "panel")[0], "stat")[0];
  return looksOf(byClass(stat, "sym")[0], stat.children[1].textContent);
}

/** What the two list pages draw for one task (named by its representative run): the History row, the Now card / just-finished row / waiting card. */
async function listLooks(bodies, runId, lang) {
  const hist = region();
  renderWorkersPage(hist, workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView(), startingOpen: true }), lang, recorder());
  const now = region();
  const nowVm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });
  renderMain(now, nowVm, lang, { ...UI0(), legacyOpen: { wait: true }, folds: cardsOpen({ "sec:wait": true, "sec:done": true }) }, recorder());
  const waiting = [...nowVm.wait.items, ...nowVm.wait.legacy].find((item) => item.entry?.runIds.includes(runId));
  const node = { hist: atFk(hist, `row:${runId}`), now: atFk(now, `card:${nowVm.active.entries.find((entry) => entry.runIds.includes(runId))?.key}`, `row:${runId}`, ...(waiting === undefined ? [] : [`need:${waiting.id}`])) };
  const out = {};
  for (const [page, row] of Object.entries(node)) {
    assert.ok(row, `${runId}: drawn on the ${page} page`);
    out[page] = looksOf(byClass(row, "sym")[0], rowWords(row));
  }
  return out;
}

/** Any node of the Now page, by its focus key: the Need-you card (`need:…`), the anomaly row (`anom:…`), a card, a just-finished row. */
function nowLooks(bodies, fk, lang) {
  const now = region();
  renderMain(now, workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }), lang, UI0({ folds: cardsOpen({ "sec:wait": true, "sec:done": true }) }), recorder());
  const node = atFk(now, fk);
  assert.ok(node, `the Now page draws ${fk}`);
  return looksOf(byClass(node, "sym")[0], rowWords(node));
}

test("S1 list and panel say the same about a finished delivery: nobody took it and no decide item hangs on it → the good colour 'Done · not accepted yet'; branch not visible → the empty square 'Done · delivery not visible'; branch taken back → plain Done", async () => {
  const mk = (id, branchPresent) => snapRun(id, {
    title: `Title ${id}`, deliveryRequested: true, startedAt: ago(50 * MIN), terminalAt: ago(40 * MIN), lastEffectAt: ago(41 * MIN), lastVitalAt: ago(40 * MIN),
    delivery: snapDelivery({ settledAt: ago(30 * MIN), settledSeq: 9, branchPresent }),
  });
  const rows = { run_nt: mk("run_nt", true), run_hid: mk("run_hid", null), run_gone: mk("run_gone", false) };
  const bodies = await chain(snapshotOf({ runs: Object.values(rows) }));
  assert.deepEqual(bodies.attention.decide, [], "fixture: no decide item (settled 30 minutes ago: inside the attention window)");
  // The EXPECTED words, literally: not only "all pages agree" (they could agree on a wrong word).
  const want = {
    run_nt: { tone: "sym-ok", en: "Done · not accepted yet", zh: "完成 · 主控还没收下", aria: { en: "not accepted yet", zh: "主控还没收下" } },
    run_hid: { tone: "sym-idle", en: "Done · delivery not visible", zh: "完成 · 交付看不到", aria: { en: "delivery not visible", zh: "交付看不到" } },
    run_gone: { tone: "sym-ok", en: "Done", zh: "完成", aria: { en: "Done", zh: "完成" } },
  };
  for (const lang of ["en", "zh"]) {
    for (const [runId, w] of Object.entries(want)) {
      const body = await bodyOf({ run: rows[runId], events: deliveredEvents(runId, { t0: GEN_MS - 50 * MIN }), runs: Object.values(rows) });
      assert.deepEqual([body.delivery.awaitingDecision, body.delivery.branchPresent], [true, rows[runId].delivery.branchPresent], `${runId}: fixture — the delivery fact alone says 'settled, not decided'; the branch says where it can be had`);
      const panel = panelLooks(body, lang);
      assert.equal(panel.tone, w.tone, `${runId} ${lang}: the panel's colour`);
      assert.equal(panel.aria, w.aria[lang], `${runId} ${lang}: the panel's aria words`);
      assert.equal(panel.words, w[lang], `${runId} ${lang}: the panel's words`);
      const lists = await listLooks(bodies, runId, lang);
      for (const [page, looks] of Object.entries(lists)) {
        assert.equal(looks.tone, panel.tone, `${runId} ${lang}: ${page} and the panel share the colour`);
        assert.equal(looks.aria, w.aria[lang], `${runId} ${lang}: ${page}: the aria words, literally`);
        assert.equal(looks.aria, panel.aria, `${runId} ${lang}: ${page} and the panel share the aria words`);
        assert.ok(looks.words.includes(panel.words), `${runId} ${lang}: the ${page} row says '${panel.words}' (got ${JSON.stringify(looks.words)})`);
      }
    }
  }
});

test("S2 a seat is never 'waiting for the Lead' because its review item names it in seatRunIds: its own panel reads the item's runIds only; the reviewed task is the one that waits", async () => {
  const reviewed = snapRun("run_rv", { title: "Reviewed", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ settledAt: ago(HOUR), settledSeq: 7 }) });
  const seat = snapRun("run_sx", { title: "Seat X", laneId: "sol", agentId: "sol", taskType: "delivery_review", terminalAt: ago(40 * MIN), terminalSeq: 12 });
  const consults = [snapConsult({ reviewedRunId: "run_rv", seats: [snapSeat("run_sx", "FIX_FIRST")] })];
  const snapshot = snapshotOf({ runs: [reviewed, seat], consults });
  const bodies = await chain(snapshot);
  const item = bodies.attention.decide.find((entry) => entry.kind === "consult_split");
  assert.deepEqual([item.runIds, item.seatRunIds], [["run_rv"], ["run_sx"]], "fixture: the item names the reviewed run in runIds and the seat only in seatRunIds");
  const seatEvents = () => { const b = builder("run_sx"); head(b); working(b, T0 + 3000); terminal(b, T0 + 5000); return b.events; };
  const seatBody = await bodyOf({ run: seat, events: seatEvents(), runs: [reviewed, seat], consults });
  const reviewedBody = await bodyOf({ run: reviewed, events: deliveredEvents("run_rv", { t0: GEN_MS - 3 * HOUR }), runs: [reviewed, seat], consults });
  for (const lang of ["en", "zh"]) {
    const onPanel = panelLooks(seatBody, lang);
    assert.equal(onPanel.tone, "sym-ok", `${lang}: the seat's own panel is a plain finished run`);
    assert.doesNotMatch(onPanel.words, /waiting for the Lead|等主控处理|等拍板/, `${lang}: it does not say the seat waits`);
    // The seat is no row of its own: the History list draws the reviewed task, whose reviewers are its small buttons.
    const histRoot = region();
    renderWorkersPage(histRoot, workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() }), lang, recorder());
    assert.equal(atFk(histRoot, "row:run_sx"), undefined, `${lang}: no row for the seat`);
    // The reviewed run IS named in runIds: it waits, and list and panel say so in the same words.
    const lists = await listLooks(bodies, "run_rv", lang);
    const panel = panelLooks(reviewedBody, lang);
    assert.equal(panel.tone, "sym-warn");
    for (const [page, looks] of Object.entries(lists)) {
      assert.equal(looks.tone, "sym-warn", `${lang}: ${page}: the reviewed run waits`);
      assert.equal(looks.aria, panel.aria, `${lang}: ${page} and the panel share the aria words`);
      // The Now waiting row speaks with the item that asks (the split review), the History row with the run's voice.
      if (page === "now") assert.ok(looks.words.includes(lang === "en" ? "Reviewers disagree" : "审查意见不一"), `${lang}: ${page}: the waiting row's own word`);
      else assert.ok(looks.words.includes(panel.words), `${lang}: ${page} says '${panel.words}'`);
    }
  }
});

test("S3 a going run with a decide item (the AI's quota ran out) is 'waiting for the Lead' on the card's square, every list and the panel — the card's title row still names its stage (working)", async () => {
  const run = snapLive("run_q", { title: "Quota hit", capacity: { code: "quota_exhausted", observedAt: ago(20 * MIN), observedSeq: 5 } });
  const bodies = await chain(snapshotOf({ runs: [run] }));
  assert.ok(bodies.attention.decide.some((item) => item.kind === "quota_exhausted" && item.runIds.includes("run_q")), "fixture: the server derives a quota_exhausted decide item naming the run");
  const events = () => { const b = builder("run_q"); head(b); working(b, GEN_MS - 10 * MIN); return b.events; };
  for (const [lang, words, stage] of [["en", "waiting for the Lead", "working"], ["zh", "等主控处理", "干活中"]]) {
    const panel = panelLooks(await bodyOf({ run, events: events(), runs: [run] }), lang);
    assert.equal(panel.tone, "sym-warn", `${lang}: the panel is the attention colour`);
    assert.equal(panel.words, words, `${lang}: and says the waiting words`);
    const lists = await listLooks(bodies, "run_q", lang);
    for (const [page, looks] of Object.entries(lists)) {
      assert.equal(looks.tone, "sym-warn", `${lang}: ${page}`);
      assert.equal(looks.aria, panel.aria, `${lang}: ${page} and the panel share the aria words`);
      assert.equal(looks.aria, words, `${lang}: ${page}: the square says '${words}'`);
      // The lists say it in words; the Now card keeps its title row for the stage and lets the square speak.
      if (page === "now") assert.ok(looks.words.includes(stage), `${lang}: now: the card names its stage '${stage}' (got ${JSON.stringify(looks.words)})`);
      else assert.ok(looks.words.includes(words), `${lang}: ${page} says '${words}' (got ${JSON.stringify(looks.words)})`);
    }
  }
});

test("S4 a process-only run (40 minutes without real progress, no effect ever seen) says 'Process running, no new activity' on the Now card, the History row and the panel — never 'no activity yet' beside a warning square", async () => {
  const run = snapLive("run_po", { title: "Quiet one", liveness: "process_only", quietSince: ago(40 * MIN), lastEffectAt: null });
  const bodies = await chain(snapshotOf({ runs: [run] }));
  assert.ok(bodies.attention.anomalies.some((item) => item.kind === "process_only" && item.runIds.includes("run_po")), "fixture: the server derives the process_only anomaly");
  const events = () => { const b = builder("run_po"); head(b); working(b, GEN_MS - 10 * MIN); return b.events; };
  for (const [lang, words] of [["en", /Process running, no new activity/], ["zh", /程序在跑，没有新动态/]]) {
    const panel = panelLooks(await bodyOf({ run, events: events(), runs: [run] }), lang);
    assert.equal(panel.tone, "sym-warn");
    assert.match(panel.words, words, `${lang}: the panel`);
    const lists = await listLooks(bodies, "run_po", lang);
    for (const [page, looks] of Object.entries(lists)) {
      assert.equal(looks.tone, "sym-warn", `${lang}: ${page}`);
      assert.equal(looks.aria, panel.aria, `${lang}: ${page} and the panel share the aria words`);
      assert.match(looks.aria, words, `${lang}: ${page}: the aria words`);
      assert.match(looks.words, words, `${lang}: ${page}: the words beside the square`);
      assert.doesNotMatch(looks.words, /no activity yet|还没有动静|active \d|有动静/, `${lang}: ${page}: no activity sentence beside a process-only square`);
    }
  }
});

test("S5 a live review group: the square's colour, its aria words and the words beside it come from one place — '1 seat failed' while the other seat is still out; once it answers, the Now waiting card speaks with the item that asks (the failed seat) while the History row still names the whole group", async () => {
  const failedSeat = snapRun("run_ga", { title: "Seat A", laneId: "sol", agentId: "sol", taskType: "delivery_review", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 14, failure: { category: "provider_error", code: "backend_error" } });
  const liveSeat = snapLive("run_gb", { title: "Seat B", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(6 * MIN), lastEffectAt: ago(5 * MIN) });
  const doneSeat = snapRun("run_gb", { title: "Seat B", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", terminalAt: ago(5 * MIN), terminalSeq: 20 });
  const failedRecord = snapSeat("run_ga", null, { runState: "failed", replied: false });
  const states = {
    live: snapshotOf({ runs: [failedSeat, liveSeat], consults: [snapConsult({ reviewedRunId: "run_none", seats: [failedRecord, snapSeat("run_gb", null)] })] }),
    answered: snapshotOf({ runs: [failedSeat, doneSeat], consults: [snapConsult({ reviewedRunId: "run_none", seats: [failedRecord, snapSeat("run_gb", "PASS")] })] }),
  };
  for (const [stage, snapshot] of Object.entries(states)) {
    const bodies = await chain(snapshot);
    for (const [lang, failedWords, failedItemWords] of [["en", "1 reviewer didn't finish", "Unresolved"], ["zh", "1 位审查人没完成", "未收尾"]]) {
      const lists = await listLooks(bodies, "run_gb", lang);
      for (const [page, looks] of Object.entries(lists)) assert.equal(looks.tone, "sym-bad", `${stage} ${lang}: ${page}: the failure colour`);
      if (stage === "live") {
        // Still going: no item asks yet; every surface names the whole group.
        const [first, ...rest] = Object.entries(lists);
        for (const [page, looks] of rest) assert.equal(looks.aria, first[1].aria, `${stage} ${lang}: ${page} and ${first[0]} share the aria words`);
        for (const [page, looks] of Object.entries(lists)) assert.equal(looks.aria, failedWords, `${stage} ${lang}: ${page}: the aria words are the failed seat`);
        assert.match(lists.now.words, lang === "en" ? /\d\/2 answered/ : /\d\/2 人已答/, `${stage} ${lang}: now: the card's status word is the count`);
      } else {
        // Ended: the Now waiting card's square, status word and wait come from the item that speaks (the failed seat);
        // the History row is the task's row and still says the whole group's word. Both are the failure colour.
        // 第 270 批：方形格的 word（aria）是"未收尾"——这条失败没人关；行里的状态词照旧是 item 自己的说法。
        assert.equal(lists.now.aria, failedItemWords, `${stage} ${lang}: now: the speaking item's square says still unresolved`);
        assert.ok(lists.now.words.includes(lang === "en" ? "Failed" : "失败"), `${stage} ${lang}: now: the waiting card's status word (got ${JSON.stringify(lists.now.words)})`);
        assert.equal(lists.hist.aria, failedWords, `${stage} ${lang}: hist: the group's own word`);
        assert.ok(lists.hist.words.includes(failedWords), `${stage} ${lang}: hist: the words beside the square (got ${JSON.stringify(lists.hist.words)})`);
      }
    }
  }
});

test("S6 the Now page's waiting card for a failure is the run's status too: a run that failed 15 minutes ago (no delivery, the server's failed item) is the FAILURE colour, its square says 'Unresolved' (the one open list) while the panel says the run's own 'Failed'", async () => {
  const run = snapRun("run_af", { title: "Broke early", state: "failed", startedAt: ago(40 * MIN), terminalAt: ago(15 * MIN), terminalSeq: 30, lastEffectAt: ago(16 * MIN), failure: { category: "provider_error", code: "backend_error" } });
  const bodies = await chain(snapshotOf({ runs: [run] }));
  assert.ok(bodies.attention.anomalies.some((item) => item.kind === "failed" && item.runIds.includes("run_af")), "fixture: the server derives the failed item");
  const events = () => { const b = builder("run_af"); head(b); working(b, T0 + 3000); terminal(b, T0 + 5000, "failed"); return b.events; };
  for (const [lang, panelWord, unresolvedWord, failedWord] of [["en", "Failed", "Unresolved", "Failed"], ["zh", "失败", "未收尾", "失败"]]) {
    const panel = panelLooks(await bodyOf({ run, events: events(), runs: [run] }), lang);
    assert.deepEqual([panel.tone, panel.aria, panel.words], ["sym-bad", panelWord, panelWord], `${lang}: the panel (the run's own outcome)`);
    const lists = { ...(await listLooks(bodies, "run_af", lang)), waiting: nowLooks(bodies, "need:failed:run_af", lang) };
    for (const [page, looks] of Object.entries(lists)) {
      assert.equal(looks.tone, "sym-bad", `${lang}: ${page}: the failure colour — only a decide item makes a failed run the attention colour`);
      assert.equal(looks.aria, unresolvedWord, `${lang}: ${page}: the square's word (still unresolved)`);
      assert.ok(looks.words.includes(failedWord), `${lang}: ${page}: the status words (got ${JSON.stringify(looks.words)})`);
    }
  }
});

test("S7 the waiting card's square is the run's status too: a delivery that waited 3 hours is 'waiting for the Lead' on the card, the just-finished row, the map, the History row and the panel — never 'Needs you'", async () => {
  const run = finishedRow("run_nc", { title: "Waited long", delivery: snapDelivery({ settledAt: iso(GEN_MS - 3 * HOUR - 7000), settledSeq: 9 }) });
  const bodies = await chain(snapshotOf({ runs: [run] }));
  assert.ok(bodies.attention.decide.some((item) => item.kind === "awaiting_decision" && item.runIds.includes("run_nc")), "fixture: the server derives the awaiting_decision item");
  for (const [lang, word] of [["en", "waiting for the Lead"], ["zh", "等主控处理"]]) {
    const panel = panelLooks(await bodyOf({ run, events: deliveredEvents("run_nc", { t0: GEN_MS - 3 * HOUR }), runs: [run] }), lang);
    assert.deepEqual([panel.tone, panel.aria, panel.words], ["sym-warn", word, word], `${lang}: the panel`);
    const lists = { ...(await listLooks(bodies, "run_nc", lang)), card: nowLooks(bodies, "need:awaiting_decision:run_nc", lang) };
    for (const [page, looks] of Object.entries(lists)) {
      assert.equal(looks.tone, "sym-warn", `${lang}: ${page}`);
      assert.equal(looks.aria, word, `${lang}: ${page}: the aria words`);
    }
  }
});

test("S8 a plainly running run (progress a minute ago, nothing attached) says the same status word everywhere — 'Running' first — and the lists add what it did lately after it; the panel carries 'last active' in its sub line", async () => {
  const run = snapLive("run_ok", { title: "Steady", lastEffectAt: ago(MIN) });
  const bodies = await chain(snapshotOf({ runs: [run] }));
  assert.deepEqual([bodies.attention.decide, bodies.attention.anomalies], [[], []], "fixture: nothing hangs on it");
  const events = () => { const b = builder("run_ok"); head(b); working(b, GEN_MS - 10 * MIN); return b.events; };
  for (const [lang, word, lately] of [["en", "Running", "active 1m ago"], ["zh", "运行中", "1 分钟前有动静"]]) {
    const body = await bodyOf({ run, events: events(), runs: [run] });
    const panel = panelLooks(body, lang);
    assert.deepEqual([panel.tone, panel.aria, panel.words], ["sym-run", word, word], `${lang}: the panel's status word`);
    const root = region("aside");
    renderSidebar(root, panelOf(body), lang, SUI(), [], {}, recorder());
    assert.match(byClass(root, "panel-sub")[0].textContent, lang === "en" ? /last active 1m ago/ : /最近动静 1 分钟前/, `${lang}: the supplement rides in the panel's sub line`);
    for (const [page, looks] of Object.entries(await listLooks(bodies, "run_ok", lang))) {
      assert.equal(looks.tone, "sym-run", `${lang}: ${page}`);
      assert.equal(looks.aria, word, `${lang}: ${page}: the aria words`);
      // The lists say the status word first, then what it did lately; the Now card's title row names its stage instead.
      if (page === "now") assert.ok(looks.words.includes(lang === "en" ? "working" : "干活中"), `${lang}: now: the stage word (got ${JSON.stringify(looks.words)})`);
      else assert.ok(looks.words.includes(`${word} · ${lately}`), `${lang}: ${page}: the status word first, then what it did lately (got ${JSON.stringify(looks.words)})`);
    }
  }
});

test("S9 a review group filtered down to one seat keeps the whole group's square: with the failed seat hidden by the lane filter, the group is still 'N seat failed' in the failure colour, its denominator the whole group's", async () => {
  const failedSeat = snapRun("run_ha", { title: "Seat A", laneId: "sol", agentId: "sol", taskType: "delivery_review", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 14, failure: { category: "provider_error", code: "backend_error" } });
  const liveSeat = snapLive("run_hb", { title: "Seat B", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(6 * MIN), lastEffectAt: ago(5 * MIN) });
  const bodies = await chain(snapshotOf({ runs: [failedSeat, liveSeat], consults: [snapConsult({ reviewedRunId: "run_none", seats: [snapSeat("run_ha", null, { runState: "failed", replied: false }), snapSeat("run_hb", null)] })] }));
  const rowOf = (view) => {
    const root = region();
    renderWorkersPage(root, workers.buildWorkers(bodies, { refMs: GEN_MS, view }), "en", recorder());
    const row = atFk(root, "row:run_hb");
    assert.ok(row, "the group is drawn (its first visible seat stands for it)");
    return looksOf(byClass(row, "sym")[0], row.textContent);
  };
  const whole = rowOf(workers.emptyView());
  const kimi = rowOf({ ...workers.emptyView(), lane: "kimi" });
  assert.deepEqual([whole.tone, whole.aria], ["sym-bad", "1 reviewer didn't finish"]);
  assert.deepEqual([kimi.tone, kimi.aria], [whole.tone, whole.aria], "the lane filter hides a seat, not the group's failure");
  assert.match(kimi.words, /0\/2 answered · 1 reviewer didn't finish/, "and its words count the whole group");
});

test("A-quota every decide kind has its own human sentence (never the raw key), and the quota kind does not say 'done working'", () => {
  const decideKinds = OWNER_ATTENTION_DECIDE_KINDS;
  assert.ok(decideKinds.includes("quota_exhausted"), "fixture: the quota kind is a decide kind");
  for (const lang of i18n.LANGS) {
    for (const kind of decideKinds) {
      const sentence = i18n.STRINGS[lang]["need.quote." + kind];
      assert.ok(typeof sentence === "string" && sentence.length > 0 && !sentence.includes("need.quote."), lang + ".need.quote." + kind);
    }
  }
  // The quota card's line is the quota's own line: no "done working", no verification words.
  assert.equal(i18n.STRINGS.en["say.quota"], "The lane's quota ran out; waiting for the Lead to handle it");
  assert.equal(i18n.STRINGS.zh["say.quota"], "额度用完了，等主控处理");
});

test("A-layout no element of any page carries a fixed pixel width that could push a narrow screen sideways", () => {
  for (const selector of [".wk-search", ".wk-ddt", ".wk-ddm", ".row", ".row-2", ".row-title", ".rl-st", ".stages", ".q", ".pz-proj", ".pz-day", ".pz-task", ".pz-rests-h", ".pz-rest-proj", ".copy-lead-btn", ".tabbar", ".card", ".r1"]) {
    const rule = cssRule(selector);
    assert.ok(rule !== "", selector + " has a rule");
    assert.doesNotMatch(rule, /[^-]width:\s*\d{3,}px/, selector + ": no fixed pixel width");
  }
  // The detail's full-screen flag is driven by the open run, straight from the app's own wiring.
  const app = readV2("app.js");
  assert.match(app, /data-detail/, "the app sets html[data-detail]");
  assert.match(app, /state\.ps\.run === null \? "closed" : "open"/, "the flag comes from the fragment's run (a detail on screen only while a run is open)");
});

test("subscription footnote & TPS empty strings: hidden lanes excluded from subtotal (no all-hidden clause), 7-day fallback, no feature-shipped excuse", () => {
  const enSub = i18n.STRINGS.en["tk.note.sub"];
  const zhSub = i18n.STRINGS.zh["tk.note.sub"];
  assert.match(enSub, /weekly reset/);
  assert.match(enSub, /past 7 days/i);
  assert.match(enSub, /hidden lanes/i);
  assert.match(zhSub, /每周重置/);
  assert.match(zhSub, /过去 7 天/);
  assert.match(zhSub, /隐藏车道不计入 token 小计/);
  assert.ok(!enSub.includes("row dropped") && !enSub.includes("all are hidden"), "EN 去掉全藏移除订阅行半句");
  assert.ok(!zhSub.includes("全藏"), "ZH 去掉全藏移除订阅行半句");
  assert.equal(i18n.STRINGS.zh["tk.tps.empty"], "当前时段没有可用的速度记录。");
  assert.equal(i18n.STRINGS.en["tk.tps.empty"], "No speed records available for this period.");
});

test("W1 the words: no Attention / anomalies / liveness / unsettled / settle on screen; English stays English, Chinese stays Chinese", () => {
  const banned = /unsettled|settle|attention|anomal|liveness/i;
  for (const lang of i18n.LANGS) {
    for (const [key, value] of Object.entries(i18n.STRINGS[lang])) {
      assert.doesNotMatch(value, banned, `${lang}.${key}`);
    }
  }
  // English text is English: no Chinese characters in the English strings.
  for (const [key, value] of Object.entries(i18n.STRINGS.en)) {
    assert.doesNotMatch(value, /[\u4e00-\u9fff]/, `en.${key}`);
  }
  // Chinese text is Chinese: no English UI words. Placeholders ({ago}) and data words (the verdicts,
  // the product names) are the allowed exceptions, listed here — a new English word needs a line here.
  const allowed = new Set(["EN", "Agent", "Union", "WAO", "wao", "dashboard", "restart", "Git", "FIX_FIRST", "Ctrl", "Worker", "worker", "runs", "lineage", "close", "token"]); // Worker/worker: the Owner's own title/working copy for the lanes page; the copy prompt quotes the close command (273); token: the usage line's own word, the Owner's prototype writes it verbatim
  for (const [key, value] of Object.entries(i18n.STRINGS.zh)) {
    const stripped = value.replace(/\{[a-z]+\}/g, " ");
    for (const word of stripped.matchAll(/[A-Za-z][A-Za-z0-9_]+/g)) {
      assert.ok(allowed.has(word[0]), `zh.${key} carries the English word "${word[0]}"`);
    }
  }
});

// =====================================================================
// Y) 第 238 批 — 已落地、没记收下：历史页照常列出、状态写"已落地 · 没记收下"，中性色；
//    不进"现在"页的任何一节。
// =====================================================================

test("Y4 (238) a landed delivery nobody recorded: the History row says so in the neutral colour, and the Now page lists it in no section", async () => {
  const HOUR = 3_600_000;
  const runs = [
    // Already on the default branch, nodody recorded the decision: the server states landed=true.
    snapRun("run_landed", {
      title: "Landed work", deliveryRequested: true, terminalAt: ago(2 * HOUR),
      delivery: snapDelivery({ commit: "a".repeat(40), settledAt: ago(90 * MIN), settledSeq: 7, branches: { landed: true, landedBranch: "main", mergedBranch: null } }),
    }),
    // A plain finished run: the page still has its usual "just finished" row.
    snapRun("run_plain", { title: "Plain work", terminalAt: ago(HOUR) }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  // The server's fact crosses the wire on the row (a boolean or null — never read as "not landed").
  const rowOfBodies = bodies.workers.workers.find((row) => row.runId === "run_landed");
  assert.equal(rowOfBodies.delivery.landed, true);
  assert.equal(bodies.workers.workers.find((row) => row.runId === "run_plain").delivery, null);
  assert.deepEqual(bodies.attention.decide, [], "landed is not a decision anybody waits on");

  const histVm = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  const entry = histVm.finished.entries.find((candidate) => candidate.runIds.includes("run_landed"));
  assert.ok(entry, "the History list still lists it (照常列出)");
  assert.equal(entry.landed, true, "the task carries the server's landed fact");
  const { root } = pageOf(histVm);
  const row = find(root, (n) => n.getAttribute("data-fk") === "row:run_landed")[0];
  assert.ok(row, "its row is drawn");
  assert.equal(toneClass(byClass(row, "sym")[0]), "sym-idle", "中性色，不是橙色");
  assert.match(row.textContent, /Landed · not recorded/, "the status word says why");
  assert.equal(i18n.t("zh", "wk.delivery.landed"), "已落地 · 没记收下", "the Chinese words are the Owner's own");
  const zh = region();
  renderWorkersPage(zh, histVm, "zh", recorder());
  assert.match(find(zh, (n) => n.getAttribute("data-fk") === "row:run_landed")[0].textContent, /已落地 · 没记收下/);

  // The Now page draws it in NO section (not waiting, not being handled, not just finished).
  const nowVm = workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });
  const titles = (entries) => entries.map((item) => (item.kind === "group" ? item.title : item.card.title));
  assert.ok(!titles(nowVm.recent.entries).includes("Landed work"), "not in Just finished");
  assert.equal(nowVm.wait.total, 0);
  assert.equal(nowVm.handling.total, 0);
  const nowRoot = region();
  renderMain(nowRoot, nowVm, "en", UI0({ folds: { "sec:wait": true, "sec:done": true } }), recorder());
  assert.equal(find(nowRoot, (n) => String(n.getAttribute("data-fk") ?? "").endsWith("run_landed")).length, 0, "nothing to click on the Now page");
  // The map draws it nowhere either.
  const pano = workers.buildPano(bodies, { refMs: GEN_MS });
  assert.equal(pano.projects.flatMap((project) => project.tasks).some((task) => task.runId === "run_landed"), false);
});

// ===== 第 242a / 270 批：未收尾的失败留在历史页 =====

test("Z1 (242a/270) an unresolved failure stays in History — the old one and the 24-hour one: the row says Unresolved in the failure colour, and the status filter finds BOTH (the band's count and the filter agree)", async () => {
  const HOUR_MS = 3600000;
  const expiredFail = snapRun("run_expired_fail", {
    state: "failed", terminal: true, startedAt: ago(30 * HOUR_MS), terminalAt: ago(26 * HOUR_MS),
    deliveryRequested: false, failure: { category: "provider_capacity", code: "overloaded" },
  });
  const freshFail = snapRun("run_fresh_fail", {
    state: "failed", terminal: true, startedAt: ago(2 * HOUR_MS), terminalAt: ago(HOUR_MS),
    deliveryRequested: false, failure: { category: "provider_error", code: "backend_error" },
  });
  const bodies = await chain(snapshotOf({ runs: [expiredFail, freshFail] }));
  assert.deepEqual(bodies.attention.expired.map((item) => [item.id, item.kind, item.state]), [
    ["failed:run_expired_fail", "failed", "open"],
  ], "过期栏仍只列超出 24 小时窗口的那件（24 小时内的在等主控处理栏里）");
  assert.deepEqual(bodies.attention.anomalies.map((item) => item.id), ["failed:run_fresh_fail"], "等主控处理照旧只列 24 小时内的");
  assert.ok(bodies.workers.workers.some((row) => row.runId === "run_expired_fail"), "未收尾的运行仍在 /api/workers 默认范围里");
  // 第 270 批：同一份清单给出全部未收尾的失败（含 24 小时内的），按"一件事"一件。
  assert.deepEqual(bodies.attention.openFailures.map((item) => [item.runIds, item.next]), [
    [["run_expired_fail"], "handle"],
    [["run_fresh_fail"], "handle"],
  ], "清单含 24 小时内的那些");
  assert.deepEqual(bodies.overview.projects.map((project) => project.unresolvedCount), [2], "全景的件数来自同一份清单");

  const all = workers.buildWorkers(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS, view: workers.emptyView() },
  );
  for (const runId of ["run_expired_fail", "run_fresh_fail"]) {
    const entry = all.finished.entries.find((item) => item.card !== null && item.card.runId === runId);
    assert.ok(entry !== undefined, `${runId}: 历史列表里有一行`);
    const card = entry.card;
    assert.deepEqual([card.tone, card.mark], ["bad", "wk.status.expired"], `${runId}: 失败色 + 未收尾的标记`);
    assert.deepEqual(card.voice, ["wk.out.failed", "wk.status.expired"]);
    assert.equal([i18n.t("en", card.voice[0]), i18n.t("en", card.voice[1])].join(" · "), "Failed · Unresolved", `${runId}: 历史行的字面标记（状态词 + 细节词，两段各自来自数据）`);
  }
  // 中英两套措辞（同一份 state 词表）。
  assert.equal(i18n.t("en", "wk.status.expired"), "Unresolved");
  assert.equal(i18n.t("zh", "wk.status.expired"), "未收尾");

  // 筛选按同一面旗：status=expired（"未收尾"）找全部未收尾的失败——与全景的件数一致。
  const filteredExpired = workers.buildWorkers(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS, view: { ...workers.emptyView(), status: "expired" } },
  );
  assert.deepEqual(filteredExpired.sequence, ["run_fresh_fail", "run_expired_fail"],
    "未收尾筛选列出 24 小时内的与更老的（件数与全景一致）");
  const filteredFailed = workers.buildWorkers(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS, view: { ...workers.emptyView(), status: "failed" } },
  );
  assert.deepEqual(filteredFailed.sequence, ["run_fresh_fail", "run_expired_fail"], "failed 照旧找所有失败");
});
// ===== 第 270a 批 B9：历史页的计数数行（一件事一行），与全景件数一致 =====

test("B9 (270a) the History count counts TASKS (one row per task) and the total uses the same basis — the 'N of M shown' of the unresolved filter equals the map's 'N unresolved'", async () => {
  const failure = { category: "provider_error", code: "backend_error" };
  const runs = [
    // 同一谱系连败两轮：历史页一行、清单一件。
    snapRun("run_ln1", { state: "failed", terminal: true, startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR), lineageRootRunId: "run_ln", failure }),
    snapRun("run_ln2", { state: "failed", terminal: true, startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR), lineageRootRunId: "run_ln", failure }),
    // 24 小时内的那件失败。
    snapRun("run_fresh_fail", { state: "failed", terminal: true, startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), failure }),
    // 一件普通的完成。
    snapRun("run_done", { startedAt: ago(3 * HOUR), terminalAt: ago(HOUR) }),
  ];
  const bodies = await chain(snapshotOf({ runs }));
  assert.equal(bodies.overview.projects[0].unresolvedCount, 2, "夹具前提：两件（连败两轮算一件 + 新失败一件）");
  assert.equal(bodies.attention.openFailures.length, 2, "同一份清单两件");
  const all = workers.buildWorkers(bodies, { refMs: GEN_MS, view: workers.emptyView() });
  assert.equal(all.total, 3, "总数数的是任务行：连败的两轮是一行");
  assert.ok(all.total < bodies.workers.workers.length, "不是运行数");
  const filtered = workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), status: "expired" } });
  assert.equal(filtered.total, all.total, "总数与筛选无关、同一口径");
  assert.equal(filtered.matched, bodies.overview.projects[0].unresolvedCount, "筛选条数 == 全景件数");
  const { root } = pageOf(filtered);
  const note = byClass(root, "wk-matched")[0];
  assert.equal(note.textContent, "2 of 3 shown", "页面上的字也数行");
  const zh = pageOf(workers.buildWorkers(bodies, { refMs: GEN_MS, view: { ...workers.emptyView(), status: "expired" } }), "zh");
  assert.equal(byClass(zh.root, "wk-matched")[0].textContent, "显示 2 / 3 个");
});

// =====================================================================
// 第 273 批：一键复制一个项目的全部未收尾件（地图的项目行 + 历史页的计数行）
// =====================================================================

test("R5 (273) the map's project row and History's count line copy the SAME text: the server's whole unresolved list of that project, unmoved by the search and the other filters; a refused clipboard shows the whole text, selected", async () => {
  const failure = { category: "provider_error", code: "backend_error" };
  const idle = { project: { slug: "idle-api", name: "idle-api" } };
  const runs = [
    snapLive("run_live", { title: "Doing the thing" }),
    // One task failed twice (two rounds) + one other failure, all older than 24 hours: no live task, only the
    // server's open-failure list (the map's "only unresolved failures" project).
    snapRun("run_ln1", { ...idle, title: "Old broken job", state: "failed", startedAt: ago(40 * HOUR), terminalAt: ago(30 * HOUR), lineageRootRunId: "run_ln", failure }),
    snapRun("run_ln2", { ...idle, title: "Old broken job, round 2", state: "failed", startedAt: ago(32 * HOUR), terminalAt: ago(26 * HOUR), lineageRootRunId: "run_ln", parentRunId: "run_ln1", failure }),
    snapRun("run_fresh_fail", { ...idle, title: "Fresh broken job", state: "failed", startedAt: ago(28 * HOUR), terminalAt: ago(25 * HOUR), failure }),
  ];
  const bodies = await chain(snapshotOf({ runs, projects: [snapProject("shop-api"), snapProject("idle-api")] }));
  assert.equal(bodies.overview.projects.find((project) => project.slug === "idle-api").unresolvedCount, 2, "fixture: two things unresolved");
  assert.equal(bodies.attention.openFailures.filter((item) => item.projectSlug === "idle-api").length, 2, "fixture: the server's list has them");

  // The map: the project with nothing moving but failures carries the server's whole list.
  const mapVm = await mapVmOf(bodies);
  const rest = mapVm.rests.find((project) => project.key === "idle-api");
  assert.equal(rest.unresolved, 2, "the number on the row is the server's");
  assert.equal(rest.failures.length, rest.unresolved, "the copied list holds exactly the row's number");
  const mapQuote = { name: rest.name, items: rest.failures };

  // History, filtered to that project + unresolved (the server's project-narrowed rows, as the page polls them).
  const view = { ...workers.emptyView(), project: "idle-api", status: "expired" };
  const histVm = workers.buildWorkers({ overview: bodies.overview, workers: await bodies.get("/api/workers?project=idle-api"), attention: bodies.attention }, { refMs: GEN_MS, view });
  assert.deepEqual(histVm.copyList, mapQuote, "one project, one list: the two surfaces hold the same data");
  const enText = views.openFailuresQuote(histVm.copyList, "en");
  const zhText = views.openFailuresQuote(histVm.copyList, "zh");
  assert.notEqual(enText, zhText, "the text follows the interface's language");
  assert.ok(enText.startsWith("Project idle-api has 2 unresolved failed tasks in WAO."), "the server's count is in the sentence");
  const lines = enText.split("\n\n")[1].split("\n").slice(1);
  assert.equal(lines.length, 2, "one line per failure (not per run)");
  assert.match(lines[0], /^1\. run_ln1, run_ln2 · Old broken job, round 2$/, "every run of the failed task, then its newest title");
  assert.equal(lines[1], "2. run_fresh_fail · Fresh broken job");
  assert.ok(zhText.includes("项目 idle-api 在 WAO 里有 2 件失败的任务还没收尾。"));

  // The search, the lane / type / health filters: the list does not move (it is the whole project, by definition).
  for (const extra of [{ q: "zzz nothing" }, { lane: "sol" }, { type: "image" }, { health: "silent" }, { q: "zzz", lane: "sol", type: "image", health: "silent" }]) {
    const filtered = workers.buildWorkers({ overview: bodies.overview, workers: await bodies.get("/api/workers?project=idle-api"), attention: bodies.attention }, { refMs: GEN_MS, view: { ...view, ...extra } });
    assert.deepEqual(filtered.copyList, histVm.copyList, `unchanged by ${JSON.stringify(extra)}`);
    assert.equal(views.openFailuresQuote(filtered.copyList, "en"), enText);
  }
  // No single project (or not the unresolved filter): no recipient, no button.
  for (const other of [{ ...workers.emptyView(), status: "expired" }, { ...workers.emptyView(), project: "idle-api" }]) {
    assert.equal(workers.buildWorkers({ overview: bodies.overview, workers: bodies.workers, attention: bodies.attention }, { refMs: GEN_MS, view: other }).copyList, null);
  }

  // The drawn History page: the button rides on the count line; a click hands the app that one list.
  const { root, actions } = pageOf(histVm);
  const button = find(root, (node) => node.getAttribute("data-fk") === "copy-lead:hist:idle-api")[0];
  assert.ok(button, "the count line carries the copy button");
  assert.equal(byClass(button, "copy-word")[0].textContent, "Copy for the Lead");
  button.click();
  assert.deepEqual(actions.calls.pop(), ["copyOpenFailures", "hist:idle-api", mapQuote], "the same action and the same quote as the map");
  // The map's drawn button hands over the same quote.
  const mapRoot = region();
  const mapActions = recorder();
  renderMain(mapRoot, mapVm, "en", UI0(), mapActions);
  find(mapRoot, (node) => node.getAttribute("data-fk") === "copy-lead:idle-api")[0].click();
  assert.deepEqual(mapActions.calls.pop(), ["copyOpenFailures", "idle-api", mapQuote]);

  // A successful copy says so; a refused one draws the WHOLE text under the line and selects it.
  const copied = region();
  renderWorkersPage(copied, histVm, "en", recorder(), null, { key: "hist:idle-api", result: "ok" });
  assert.equal(byClass(copied, "copy-word")[0].textContent, "Copy for the Lead", "the word stays; the icon turns into a check on gold");
  assert.ok(byClass(copied, "copy-lead-btn")[0].className.split(" ").includes("copied"));
  assert.equal(byClass(copied, "copy-lead-btn")[0].getAttribute("aria-label"), "Copied");
  assert.equal(byClass(copied, "copy-fail").length, 0);
  const refused = region();
  renderWorkersPage(refused, histVm, "en", recorder(), null, { key: "hist:idle-api", result: "fail" });
  const fallback = byClass(refused, "copy-fail")[0];
  assert.ok(fallback, "never a silent failure");
  assert.match(fallback.textContent, /Ctrl\+C/);
  const ref = byClass(fallback, "copy-ref")[0];
  assert.equal(ref.textContent, enText, "the full text, not a summary");
  assert.equal(ref.getAttribute("data-ref"), "copy-lead:hist:idle-api");
  const inZh = region();
  renderWorkersPage(inZh, histVm, "zh", recorder(), null, { key: "hist:idle-api", result: "fail" });
  assert.equal(byClass(inZh, "copy-ref")[0].textContent, zhText, "written from the list and language of now, never a kept text");
  fakeSelection.removeAllRanges();
  assert.equal(selectRefText(refused, "copy-lead:hist:idle-api"), true);
  assert.equal(fakeSelection.anchorNode, ref, "the text is selected (Ctrl+C is all that is left)");
  assert.equal(fakeSelection.isCollapsed, false);
});

test("第 313 批: TPS tab (grouping decode -> step, sort desc, per-group bar scaling, basis tags, TTFT, trailing —, empty state, horizontal scroll CSS) & TD-472 (.menu anchored inside .topbar)", async () => {
  // Multi-basis speed rows intentionally supplied out of order (old turn basis dropped as missing speed),
  // plus lanes with runs but no speed data (including beyond top-7 usage rows and null lane).
  const usageLanes = [
    { lane: "lane-idle-high", fresh: 90, cached: 10 },
    { lane: "lane-decode-fast", fresh: 50, cached: 0 },
    { lane: "lane-decode-half", fresh: 40, cached: 0 },
    { lane: "lane-step-top", fresh: 30, cached: 0 },
    { lane: "lane-step-low", fresh: 20, cached: 0 },
    { lane: "lane-turn-only", fresh: 15, cached: 0 },
    { lane: "lane-u7", fresh: 10, cached: 0 },
    { lane: "lane-u8", fresh: 8, cached: 0 },
    { lane: "lane-idle-tail", fresh: 5, cached: 0 },
    { lane: null, fresh: 2, cached: 0 },
  ];
  const speed = [
    { lane: "lane-turn-only", basis: "turn", tokensPerSec: 12.6, requests: 9 },
    { lane: "lane-step-low", basis: "step", tokensPerSec: 15, requests: 4 },
    { lane: "lane-decode-half", basis: "decode", tokensPerSec: 41.2, requests: 12 },
    { lane: "lane-step-top", basis: "step", tokensPerSec: 30, requests: 18 },
    { lane: "lane-decode-fast", basis: "decode", tokensPerSec: 82.4, ttftP50Ms: 1400, requests: 37 },
    { lane: "lane-u7", basis: "decode", tokensPerSec: 20, requests: 2 },
    { lane: "lane-u8", basis: "decode", tokensPerSec: 10, requests: 1 },
  ];
  const period = periodBody({
    days: 7,
    usage: { runs: 100, unrecorded: 0, fresh: 260, cached: 10, lanes: usageLanes, projects: [] },
    speed,
  });

  // Tab order and label in both languages
  const zh = await histDayOf("zh", null, period, TK({ days: "7", open: true, by: "tps" }));
  const zhSegs = byClass(zh.root, "tk-seg")[0].children.filter((child) => child.tag === "button");
  assert.deepEqual(zhSegs.map((b) => [b.getAttribute("data-fk"), b.textContent, b.getAttribute("aria-pressed")]), [
    ["tk:lane", "按车道", "false"],
    ["tk:proj", "按项目", "false"],
    ["tk:sub", "按订阅 · 本周额度", "false"],
    ["tk:tps", "速度", "true"],
  ]);
  const en = await histDayOf("en", null, period, TK({ days: "7", open: true, by: "tps" }));
  const enSegs = byClass(en.root, "tk-seg")[0].children.filter((child) => child.tag === "button");
  assert.equal(enSegs[3].textContent, "TPS");
  assert.equal(byClass(en.root, "tk-foot").length, 0, "TPS view omits fresh/cached bar swatches");

  // Grouping (decode -> step -> missing-speed lanes), descending order within each basis; old turn row falls back to missing
  const zhRows = byClass(zh.root, "tk-r");
  const zhNames = zhRows.map((row) => byClass(row, "lane-name")[0]?.textContent ?? byClass(row, "n")[0].textContent);
  assert.deepEqual(zhNames, [
    "lane-decode-fast",
    "lane-decode-half",
    "lane-u7",
    "lane-u8",
    "lane-step-top",
    "lane-step-low",
    "lane-idle-high",
    "lane-turn-only",
    "lane-idle-tail",
    "未归属",
  ], "decode desc -> step desc -> missing lanes (including >7th & unassigned last)");

  // Per-row details & group descriptions (zh + en): basis tags removed, dividers + descriptions sit before each group
  const zhRight = (row) => byTag(row, "strong")[0].textContent;
  assert.equal(zhRight(zhRows[0]), "82 tok/s · 首字 1.4s · n=37");
  assert.equal(zhRight(zhRows[1]), "41 tok/s · n=12", "omits TTFT segment when absent");
  assert.equal(byClass(zh.root, "tk-basis").length, 0, "per-row basis tags removed after group descriptions");
  assert.equal(byClass(zhRows[4], "tk-tps-meta")[0].textContent, " · n=18");
  assert.equal(zhRight(zhRows[6]), "—", "missing-speed lane shows —");
  assert.equal(byClass(zhRows[6], "tk-bar").length, 0);
  assert.equal(zhRight(zhRows[7]), "—", "old turn-only lane has no speed row");
  assert.equal(zhRight(zhRows[9]), "—", "unassigned missing-speed lane at end");

  const zhBodyChildren = byClass(zh.root, "tk-body")[0].children;
  const zhDescNodes = byClass(zh.root, "tk-tps-desc");
  assert.deepEqual(
    zhDescNodes.map((n) => [n.textContent, n.className]),
    [
      ["纯生成：只算模型吐字的时间", "tk-tps-desc"],
      ["步均：每一步的输出 ÷ 这一步的时长", "tk-tps-desc tk-tps-desc-split"],
    ],
  );
  assert.equal(zhBodyChildren.indexOf(zhDescNodes[0]) + 1, zhBodyChildren.indexOf(zhRows[0]), "decode desc immediately precedes first decode row");
  assert.equal(zhBodyChildren.indexOf(zhDescNodes[1]) + 1, zhBodyChildren.indexOf(zhRows[4]), "step desc immediately precedes first step row");

  const enRows = byClass(en.root, "tk-r");
  assert.equal(byTag(enRows[0], "strong")[0].textContent, "82 tok/s · TTFT 1.4s · n=37");
  assert.equal(byClass(en.root, "tk-basis").length, 0);
  assert.deepEqual(
    byClass(en.root, "tk-tps-desc").map((n) => [n.textContent, n.className]),
    [
      ["Decode: model token generation time only", "tk-tps-desc"],
      ["Per step: each step's output ÷ step duration", "tk-tps-desc tk-tps-desc-split"],
    ],
  );
  assert.equal(byClass(enRows[9], "n")[0].textContent, "Unassigned");

  // First present group gets no split divider even when decode is absent
  const stepTurnOnly = await histDayOf("zh", null, periodBody({
    days: 7,
    usage: { runs: 10, unrecorded: 0, fresh: 50, cached: 0, lanes: [{ lane: "lane-s", fresh: 30, cached: 0 }, { lane: "lane-t", fresh: 20, cached: 0 }], projects: [] },
    speed: [
      { lane: "lane-s", basis: "step", tokensPerSec: 30, requests: 2 },
      { lane: "lane-t", basis: "turn", tokensPerSec: 12, requests: 2 },
    ],
  }), TK({ days: "7", open: true, by: "tps" }));
  assert.deepEqual(
    byClass(stepTurnOnly.root, "tk-tps-desc").map((n) => n.className),
    ["tk-tps-desc"],
  );

  // Independent bar normalization within each basis group (step max 30 is 100%, decode 41.2 is ~50% of 82.4)
  const barWidth = (row) => parseFloat(byClass(row, "tk-bar")[0].children[0].style.width);
  assert.equal(barWidth(zhRows[0]), 100);
  assert.ok(Math.abs(barWidth(zhRows[1]) - (41.2 / 82.4) * 100) < 0.01);
  assert.equal(barWidth(zhRows[4]), 100, "step group scales against step max, NOT decode max");
  assert.equal(barWidth(zhRows[5]), 50, "15 / 30 in step group");

  // Empty speed data state (even when runs exist in the period)
  const emptyPeriod = periodBody({ usage: { runs: 10, unrecorded: 10, fresh: 20, cached: 0, lanes: [{ lane: "lane-old", fresh: 20, cached: 0 }], projects: [] }, speed: [] });
  const zhEmpty = await histDayOf("zh", null, emptyPeriod, TK({ open: true, by: "tps" }));
  assert.equal(byClass(zhEmpty.root, "tk-r").length, 0);
  assert.equal(byClass(zhEmpty.root, "tk-tps-empty")[0].textContent, "当前时段没有可用的速度记录。");
  const enEmpty = await histDayOf("en", null, emptyPeriod, TK({ open: true, by: "tps" }));
  assert.match(byClass(enEmpty.root, "tk-tps-empty")[0].textContent, /No speed records/);

  // Out-of-range rates (< 0.05 or > 100000) are treated as no-data / corrupt: omitted from TPS rows and bar scaling
  assert.equal(i18n.formatTps(0), null);
  assert.equal(i18n.formatTps(0.049), null);
  assert.equal(i18n.formatTps(0.05), "0.1 tok/s");
  assert.equal(i18n.formatTps(100_000), "100000 tok/s");
  assert.equal(i18n.formatTps(100_001), null);
  const badRatePeriod = periodBody({
    usage: { runs: 10, unrecorded: 0, fresh: 100, cached: 0, lanes: [{ lane: "lane-ok", fresh: 60, cached: 0 }, { lane: "lane-low", fresh: 20, cached: 0 }, { lane: "lane-huge", fresh: 20, cached: 0 }], projects: [] },
    speed: [
      { lane: "lane-ok", basis: "decode", tokensPerSec: 80, requests: 10 },
      { lane: "lane-low", basis: "decode", tokensPerSec: 0.02, requests: 1 },
      { lane: "lane-huge", basis: "decode", tokensPerSec: 150_000, requests: 1 },
    ],
  });
  const badRateHist = await histDayOf("zh", null, badRatePeriod, TK({ open: true, by: "tps" }));
  const badRight = byClass(badRateHist.root, "tk-r").map((r) => [byClass(r, "lane-name")[0].textContent, byTag(r, "strong")[0].textContent]);
  assert.deepEqual(badRight, [["lane-ok", "80 tok/s · n=10"], ["lane-huge", "—"], ["lane-low", "—"]], "out-of-range rows dropped from bars & shown as missing");

  // CSS rules: mobile horizontal scroll on .tk-seg (no wrap, focus-outline headroom, same 12px font size) + TD-472 (.menu anchored inside .topbar)
  const segRule = /\.tk-seg\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "";
  assert.match(segRule, /flex-wrap:\s*nowrap/);
  assert.match(segRule, /overflow-x:\s*auto/);
  assert.match(segRule, /padding:\s*4px/, "focus outline vertical headroom inside scrollbox");
  assert.match(segRule, /margin:\s*-4px/);
  const segBtnRule = /\.tk-seg button\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "";
  assert.match(segBtnRule, /white-space:\s*nowrap/);
  assert.match(segBtnRule, /flex:\s*0 0 auto/);
  assert.match(segBtnRule, /font:\s*400 12px\/18px var\(--font\)/);
  assert.doesNotMatch(cssSource, /@media[^}]*\.tk-seg\s+button[^{]*\{[^}]*font-size/, "no font-size shrink on narrow widths");

  const topbarRule = /\.topbar\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "";
  assert.match(topbarRule, /position:\s*sticky/);
  const menuRule = /\.menu\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "";
  assert.match(menuRule, /position:\s*absolute/, "TD-472: menu anchored relative to .topbar, not viewport fixed");
  assert.doesNotMatch(menuRule, /position:\s*fixed/);
  assert.match(menuRule, /right:\s*max\(var\(--pad\)/);
});

test("第 325 批: 看板 token 卡片按车道/按项目行内缓存命中率（含混合已知子集口径）、hover 提示、— 回退、其余行与按订阅不显示", async () => {
  const lanes = [
    { lane: "lane-cache-hi", fresh: 24_798_000, cached: 801_802_000 }, // 97%
    { lane: "lane-mix", fresh: 150_000_000, cached: 50_000_000, cacheKnownCached: 50_000_000, cacheKnownTotal: 100_000_000 }, // known 50%
    { lane: "lane-zero-cache", fresh: 100_000_000, cached: 0 }, // reported 0 -> 0%
    { lane: "lane-no-cache", fresh: 80_000_000, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0 }, // all unreported -> —
    { lane: "lane-5", fresh: 20_000_000, cached: 20_000_000 },
    { lane: "lane-6", fresh: 10_000_000, cached: 20_000_000 },
    { lane: "lane-7", fresh: 10_000_000, cached: 10_000_000 },
    { lane: "lane-8", fresh: 5_000_000, cached: 5_000_000 }, // known 5/10
    { lane: "lane-9", fresh: 10_000_000, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0 }, // unknown -> rest mixed: 5M/10M = 50%
  ];
  const projects = [
    { slug: "proj-known", name: "Alpha", fresh: 34_000_000, cached: 966_000_000 }, // 96.6%
    { slug: "proj-mix", name: "Gamma", fresh: 80_000_000, cached: 20_000_000, cacheKnownCached: 20_000_000, cacheKnownTotal: 50_000_000 }, // known 40%
    { slug: "proj-unk", name: "Beta", fresh: 25_000_000, cached: 0, cacheKnown: false },
  ];
  const period = periodBody({
    days: 7,
    usage: {
      runs: 10,
      unrecorded: 0,
      fresh: 409_798_000,
      cached: 906_802_000,
      cacheKnownCached: 906_802_000,
      cacheKnownTotal: 1_133_502_500, // 80%
      lanes,
      projects,
    },
    subscriptions: subUsage,
  });

  // 1) 按车道（zh + en）：全已知 / 混合已知子集 / 已报0 / 全未上报 — / 其余混合行 + desktop hover title
  const zhLane = await histDayOf("zh", null, period, TK({ open: true, by: "lane" }));
  const zhHeadPct = byTag(byClass(zhLane.root, "tk-head")[0], "small")[0];
  assert.equal(zhHeadPct.textContent, "其中缓存 80%", "顶栏按已知子集算缓存率，不被未上报拉低");
  assert.equal(zhHeadPct.getAttribute("title"), "命中率只统计上报了缓存的运行", "顶栏混有未上报运行时给出混合悬停说明");
  // 纯已知运行：顶栏不带混合说明 title
  const pureKnownHist = await histDayOf("zh", null, periodBody({}), TK({ open: false }));
  assert.equal(byTag(byClass(pureKnownHist.root, "tk-head")[0], "small")[0].getAttribute("title"), null, "全部已知时顶栏不加混合说明");
  const zhLaneRows = byClass(zhLane.root, "tk-r");
  assert.equal(zhLaneRows.length, 8, "7 条 + 其余 2 条");
  assert.equal(byTag(zhLaneRows[0], "strong")[0].textContent, "8.27 亿缓存 97%");
  assert.equal(byTag(zhLaneRows[0], "strong")[0].getAttribute("title"), "新读写 2,480 万 · 缓存 8.02 亿 · 命中率 97%");
  assert.equal(byTag(zhLaneRows[1], "strong")[0].textContent, "2.00 亿缓存 50%", "混合行按已知子集算百分比（50/100），非 25% 也非 —");
  assert.equal(
    byTag(zhLaneRows[1], "strong")[0].getAttribute("title"),
    "新读写 1.50 亿 · 缓存 5,000 万 · 命中率 50% · 命中率只统计上报了缓存的运行",
    "混合行 hover 说明注明仅统计上报了缓存的运行，且用语与图例一致（新读写）",
  );
  assert.equal(byClass(zhLaneRows[2], "tk-cache")[0].textContent, "缓存 0%", "已上报 0 缓存显示 0%");
  assert.equal(byClass(zhLaneRows[3], "tk-cache")[0].textContent, "—", "全部未上报缓存显示 — 而非 0%");
  assert.equal(byTag(zhLaneRows[3], "strong")[0].getAttribute("title"), "新读写 8,000 万 · 缓存 未上报 · 命中率 —");
  assert.equal(byClass(zhLaneRows[7], "tk-cache")[0].textContent, "缓存 50%", "其余 N 项混合行同样按已知子集算命中率");
  assert.match(byTag(zhLaneRows[7], "strong")[0].getAttribute("title"), /命中率只统计上报了缓存的运行$/);

  const enLane = await histDayOf("en", null, period, TK({ open: true, by: "lane" }));
  const enHeadPct = byTag(byClass(enLane.root, "tk-head")[0], "small")[0];
  assert.equal(enHeadPct.textContent, "80% cached");
  assert.equal(enHeadPct.getAttribute("title"), "Hit rate counts only runs with cache data");
  const enLaneRows = byClass(enLane.root, "tk-r");
  assert.equal(byTag(enLaneRows[0], "strong")[0].textContent, "826.6M97% cached");
  assert.equal(byTag(enLaneRows[0], "strong")[0].getAttribute("title"), "New 24.8M · Cached 801.8M · Cache hit 97%");
  assert.equal(byTag(enLaneRows[1], "strong")[0].textContent, "200.0M50% cached");
  assert.equal(
    byTag(enLaneRows[1], "strong")[0].getAttribute("title"),
    "New 150.0M · Cached 50.0M · Cache hit 50% · Hit rate counts only runs with cache data",
  );
  assert.equal(byClass(enLaneRows[3], "tk-cache")[0].textContent, "—");
  assert.equal(byTag(enLaneRows[3], "strong")[0].getAttribute("title"), "New 80.0M · Cached not reported · Cache hit —");
  assert.equal(byClass(enLaneRows[7], "tk-cache")[0].textContent, "50% cached");

  // 2) 按项目（含 1 位小数命中率、混合项目与 —）
  const zhProj = await histDayOf("zh", null, period, TK({ open: true, by: "proj" }));
  const zhProjRows = byClass(zhProj.root, "tk-r");
  assert.equal(byClass(zhProjRows[0], "tk-cache")[0].textContent, "缓存 96.6%");
  assert.equal(byClass(zhProjRows[1], "tk-cache")[0].textContent, "缓存 40%");
  assert.match(byTag(zhProjRows[1], "strong")[0].getAttribute("title"), /命中率只统计上报了缓存的运行$/);
  assert.equal(byClass(zhProjRows[2], "tk-cache")[0].textContent, "—");
  const enProj = await histDayOf("en", null, period, TK({ open: true, by: "proj" }));
  const enProjRows = byClass(enProj.root, "tk-r");
  assert.equal(byClass(enProjRows[0], "tk-cache")[0].textContent, "96.6% cached");
  assert.equal(byClass(enProjRows[1], "tk-cache")[0].textContent, "40% cached");
  assert.equal(byClass(enProjRows[2], "tk-cache")[0].textContent, "—");

  // 3) 其余行与顶栏全部未上报缓存时回退为 — / 隐去卡片头百分比
  const unkPeriod = periodBody({
    usage: {
      runs: 9, unrecorded: 0, fresh: 100, cached: 0, cacheKnownCached: 0, cacheKnownTotal: 0,
      lanes: Array.from({ length: 9 }, (_, i) => ({
        lane: `u${i}`, fresh: 20 - i, cached: 0, ...(i >= 7 ? { cacheKnownCached: 0, cacheKnownTotal: 0 } : {}),
      })),
      projects: [],
    },
  });
  const unkHist = await histDayOf("zh", null, unkPeriod, TK({ open: true, by: "lane" }));
  assert.equal(byTag(byClass(unkHist.root, "tk-head")[0], "small").length, 0, "全部未上报缓存时卡片头不显示 0%");
  assert.equal(byClass(byClass(unkHist.root, "tk-r").at(-1), "tk-cache")[0].textContent, "—", "其余行全部未上报缓存 → —");

  // 4) 按订阅页不显示行内缓存率
  const zhSub = await histDayOf("zh", null, period, TK({ open: true, by: "sub" }));
  assert.equal(byClass(zhSub.root, "tk-cache").length, 0, "按订阅页不加行内缓存率");

  // 5) 行内命中率与订阅页同一排版：各行共用网格，总数右对齐成一列，小字紧随其后
  const smallRule = /\.tk-r strong small\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "";
  assert.match(/\.tk-rows\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "", /grid-template-columns:\s*minmax\(0, 1fr\) auto auto/);
  assert.match(/\.tk-rows > \.tk-r > strong\s*\{([^}]*)\}/.exec(cssSource)?.[1] ?? "", /grid-template-columns:\s*subgrid/);
  assert.equal(byClass(zhLane.root, "tk-rows").length, 1, "按车道各行共用一张网格");
  assert.equal(byTag(byTag(zhLaneRows[0], "strong")[0], "small")[0].className, "tk-cache", "行内命中率用与订阅页相同的 small 列");
  assert.doesNotMatch(smallRule, /display:\s*none/);
});
