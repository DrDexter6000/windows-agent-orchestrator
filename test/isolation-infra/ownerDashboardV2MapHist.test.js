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
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, "..", "..", "src", "owner-dashboard", "v2");
const readV2 = (name) => readFileSync(join(V2, name), "utf8");
const cssSource = readV2("styles.css");
const cssRule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(cssSource)?.[1] ?? "";
/** The body of one top-level @media block (its inner rules end indented; the block closes at column 0). */
const mediaBlock = (query) => new RegExp(`@media ${query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([\\s\\S]*?)\\r?\\n\\}\\r?\\n`).exec(cssSource)?.[1] ?? "";

// ===== the real server, driven without a socket =====

// ===== 第 241 批：长期链接口令（服务每次鉴权都读这个文件）=====
const LINK_KEY_DIR = mkdtempSync(join(tmpdir(), "wao-dash-v2-key-"));
const LINK_KEY_FILE = join(LINK_KEY_DIR, "link.key");
const LINK_KEY = "ab".repeat(32);
const TEST_PORT = 18093;
const TEST_HOST = `127.0.0.1:${TEST_PORT}`;
writeFileSync(LINK_KEY_FILE, LINK_KEY);
after(() => rmSync(LINK_KEY_DIR, { recursive: true, force: true }));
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
  linkKeyFile: LINK_KEY_FILE,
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
    const r = await drive(s.handler, { url, headers: { authorization: `Bearer ${s.token}` } });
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

const fakeDocument = { activeElement: null, createElement: (tag) => new FakeNode(tag), createTextNode: (text) => new FakeText(text) };
const fakeSelection = { rangeCount: 0, isCollapsed: true, anchorNode: null };
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => fakeSelection };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderMain, needQuote: viewsNeedQuote } = await import("../../src/owner-dashboard/v2/views.js");
const { renderWorkersPage } = await import("../../src/owner-dashboard/v2/workersview.js");
const { renderSidebar } = await import("../../src/owner-dashboard/v2/sidebarview.js");

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const region = (tag = "div") => { const node = new FakeNode(tag); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...Object.fromEntries(["navigate", "setFilter", "setQuery", "setLang", "setTheme", "openRun", "toggleLegacy", "copyRef", "closeRun", "setTab", "toggleFiles", "toggleImage", "copyWorkerRef", "toggleMenu", "toggleCardFold", "toggleStarting", "toggleDropdown", "closeDropdown", "togglePano", "toggleMore"].map((n) => [n, rec(n)])),
  };
};
const SUI = (over = {}) => ({ tab: null, filesOpen: false, imageOpen: null, copy: null, ...over });
const UI0 = (over = {}) => ({ selected: null, legacyOpen: { wait: false }, resolvedOpen: false, copy: null, startingOpen: false, folds: {}, ...over });
const pageOf = (vm, lang = "en", actions = recorder(), openKey = null) => { const root = region(); renderWorkersPage(root, vm, lang, actions, openKey); return { root, actions }; };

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
  const r = await drive(s.handler, { url: "/api/attention", headers: { authorization: `Bearer ${s.token}` } });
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
  renderMain(root, vm, "en", UI0(), recorder());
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
  renderMain(root, vm, "en", UI0(), actions);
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
  renderMain(zh, vm, "zh", UI0(), recorder());
  assert.equal(byClass(zh, "row").length, 5);
  assert.equal(find(zh, (n) => n.getAttribute("data-fk") === "more:hist")[0].textContent, "还有 7 件 · 去历史 ›");
  // Five or fewer: no button at all.
  const five = region();
  renderMain(five, await finishedVmOf(wideFinishedSnapshot(4)), "en", UI0(), recorder());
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
  assert.equal(byClass(head, "cnt")[0].textContent, "6 in motion", "the band counts the live tasks");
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
  assert.equal(byClass(broke, "pz-when")[0].textContent, "Failed · backend_error", "the reason is the interface's own word, joined to the plain one");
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
  assert.match(byClass(zh, "pz-ph")[0].textContent, /6 件在动/, "the band's count reads in Chinese");
  const en = region();
  renderMain(en, vm, "en", UI0(), recorder());
  assert.match(byClass(en, "pz-ph")[0].textContent, /6 in motion/, "and in English");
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
  assert.deepEqual(status.menu.children.map((n) => n.textContent), ["All statuses", "Running", "Waiting for the Lead", "Completed", "Failed", "Stopped", "Expired, never handled"]);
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
  assert.deepEqual(byClass(chosen.root, "wk-ddt").map((n) => n.textContent), ["Coding", "Status", "Project", "Opus"]);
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
    assert.equal(byClass(row, "row-sub").length, 1, "line 2: the words");
  }
  // The CSS puts the title (and its round tag) on the first line, the words on the second.
  const rule = /\.row-2\s*\{([^}]*)\}/.exec(cssSource)[1];
  assert.match(rule, /grid-template-rows:\s*auto auto/);
  assert.match(/\.row-2 \.row-sub\s*\{([^}]*)\}/.exec(cssSource)[1], /grid-row:\s*2/);
  assert.match(/\.row-2 \.round-tag\s*\{([^}]*)\}/.exec(cssSource)[1], /grid-row:\s*1/, "the round tag rides the first line");
  const groupRow = rows.find((r) => r.getAttribute("data-fk") === "row:run_rev", "the reviewed task's row answers to the reviewed run");
  assert.ok(groupRow, "the review hangs on its task: one row");
  assert.ok(!rows.some((r) => r.getAttribute("data-fk") === "row:run_s2"), "a reviewer is not a row of its own");
  assert.match(byClass(groupRow, "row-sub")[0].textContent, /^Glm-pro · /, "line 2 opens with the lane (no AI label)");
  assert.match(groupRow.textContent, /2\/3 reviewers answered/, "its sub says how many reviewers answered");
  groupRow.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_rev"], "opening it opens the task's newest run");
  const solo = rows.find((r) => r.getAttribute("data-fk") === "row:run_fail");
  assert.ok(solo, "solo runs have their rows");
  assert.match(solo.textContent, /Glm-pro/, "the sub opens with the lane");
  solo.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_fail"]);
  // AI · state · time: a plainly finished row's line 2 is the status words with when it ended.
  const plain = rows.find((r) => r.getAttribute("data-fk") === "row:run_done1");
  assert.match(byClass(plain, "row-sub")[0].textContent, /^Glm-pro · Done · 1h ago$/, "the lane, the state and the time on one line");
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
  assert.match(byClass(row, "row-sub")[0].textContent, /^Review · 2 reviewers · 2\/2 reviewers answered · Done$/, "line 2: the review's words, then the state");
  // One reviewer: the row names that seat's lane, as before (240e) — a lane-name node, first letter upper case.
  const single = await chain(snapshotOf({
    runs: [snapRun("run_ph_one", { title: "Solo review", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) })],
    consults: [snapConsult({ consultId: "consult_one", reviewedRunId: null, seats: [snapSeat("run_ph_one", "PASS")] })],
  }));
  const singleRoot = pageOf(workers.buildWorkers(single, { refMs: GEN_MS, view: workers.emptyView() })).root;
  const singleRow = find(singleRoot, (n) => n.getAttribute("data-fk") === "row:run_ph_one")[0];
  const lanes = byClass(singleRow, "lane-name");
  assert.equal(lanes.length, 1, "the lane name is one lane-name node (told apart by colour, no square — Owner 240e)");
  assert.equal(lanes[0].textContent, "Opus", "first letter upper case, not the raw id");
  assert.match(byClass(singleRow, "row-sub")[0].textContent, /^Opus · 1\/1 reviewers answered · Done$/, "line 2: the lane, then the words");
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
  assert.match(cssRule(".wk-top"), /flex-wrap:\s*wrap/, "the control row wraps: narrow screens give each control its own line");
  // The row cells that could overflow give way: the title shrinks, the sub stays short.
  assert.match(cssRule(".row-title"), /min-width:\s*0/);
  assert.match(cssRule(".row-sub"), /max-width:\s*55%/);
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
// W) the wording sweep
// =====================================================================

test("A-empty the map folds every run-less project into one quiet line instead of a pile of empty blocks", async () => {
  const runs = [snapLive("run_solo", { title: "The only going run" })];
  const snapshot = snapshotOf({ runs, projects: [snapProject("shop-api"), snapProject("_sandbox"), snapProject("batch21")] });
  const vm = await mapVmOf(await chain(snapshot));
  assert.equal(vm.projects.length, 1, "only projects with listed runs get a block");
  assert.equal(vm.restCount, 2, "the projects with nothing live are counted, not drawn");
  const root = region();
  const actions = recorder();
  renderMain(root, vm, "en", UI0(), actions);
  assert.equal(byClass(root, "pz-proj").length, 1);
  const emptyLine = byClass(root, "pz-rest")[0];
  assert.ok(emptyLine, "the projects with nothing live share one quiet line");
  assert.match(emptyLine.textContent, /\b2\b/);
  emptyLine.click();
  assert.deepEqual(actions.calls.pop(), ["navigate", "hist", true], "and it leads to a clean History");
  const zh = region();
  renderMain(zh, vm, "zh", UI0(), recorder());
  assert.match(byClass(zh, "pz-rest")[0].textContent, /另有 2 个项目这会儿没有在动的事/);
  assert.match(byClass(zh, "pz-rest")[0].textContent, /去历史/);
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
  // The History's controls start the 12px under the top bar that every page leaves (no page title any more); the platform map
  // starts there too, with no margin of its own.
  const wkTop = cssRule(".wk-top").match(/margin:\s*(\d+)px/);
  assert.ok(wkTop, "the History's control row declares a top margin");
  assert.equal(wkTop[1], "12", "the History's control row starts 12px under the top bar, like the page gap");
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
  assert.equal(i18n.STRINGS.en["sb.d.source.system_observed"], "checked by WAO");
  assert.equal(i18n.STRINGS.zh["sb.d.source.system_observed"], "WAO 核对过");
  assert.equal(i18n.STRINGS.en["ov.seats"], "{in}/{total} reviewers answered");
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
    // 2. the delivery is not taken, and no decide item hangs on it (the wait is past the attention window).
    snapRun("run_ntk", { title: "Not taken", deliveryRequested: true, terminalAt: ago(70 * MIN), delivery: snapDelivery({ commit: "b".repeat(40), settledAt: ago(80 * MIN), settledSeq: 8 }) }),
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
  const renderNow = () => { const r = region(); renderMain(r, nowVm, "en", UI0(), recorder()); return r; };
  const hist = renderHist();
  const now = renderNow();

  const squareOf = (row) => byClass(row, "sym")[0];
  const expect = {
    run_rev: { tone: "warn", word: /waiting for the Lead/, why: "a decide item hangs on it (the reviewers disagree)" },
    run_ntk: { tone: "ok", word: /not yet accepted by the Lead/, why: "no decide item: the good colour, and the words say the delivery is waiting" },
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
    assert.match(h.textContent, want.word, runId + ": the History row says it (" + want.why + ")");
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
    } else assert.match(nowRow.textContent, want.word, runId + ": and says it");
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
  renderMain(now, nowVm, lang, { ...UI0(), legacyOpen: { wait: true } }, recorder());
  const waiting = [...nowVm.wait.items, ...nowVm.wait.legacy].find((item) => item.entry?.runIds.includes(runId));
  const node = { hist: atFk(hist, `row:${runId}`), now: atFk(now, `card:${runId}`, `row:${runId}`, ...(waiting === undefined ? [] : [`need:${waiting.id}`])) };
  const out = {};
  for (const [page, row] of Object.entries(node)) {
    assert.ok(row, `${runId}: drawn on the ${page} page`);
    out[page] = looksOf(byClass(row, "sym")[0], row.textContent);
  }
  return out;
}

/** Any node of the Now page, by its focus key: the Need-you card (`need:…`), the anomaly row (`anom:…`), a card, a just-finished row. */
function nowLooks(bodies, fk, lang) {
  const now = region();
  renderMain(now, workers.nowPage({ page: "now", project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } }), lang, UI0(), recorder());
  const node = atFk(now, fk);
  assert.ok(node, `the Now page draws ${fk}`);
  return looksOf(byClass(node, "sym")[0], node.textContent);
}

test("S1 list and panel say the same about a finished delivery: nobody took it and no decide item hangs on it → the good colour 'Done · not yet accepted by the Lead'; branch not visible → the empty square 'Done · delivery not visible'; branch taken back → plain Done", async () => {
  const mk = (id, branchPresent) => snapRun(id, {
    title: `Title ${id}`, deliveryRequested: true, startedAt: ago(50 * MIN), terminalAt: ago(40 * MIN), lastEffectAt: ago(41 * MIN), lastVitalAt: ago(40 * MIN),
    delivery: snapDelivery({ settledAt: ago(30 * MIN), settledSeq: 9, branchPresent }),
  });
  const rows = { run_nt: mk("run_nt", true), run_hid: mk("run_hid", null), run_gone: mk("run_gone", false) };
  const bodies = await chain(snapshotOf({ runs: Object.values(rows) }));
  assert.deepEqual(bodies.attention.decide, [], "fixture: no decide item (settled 30 minutes ago: inside the attention window)");
  // The EXPECTED words, literally: not only "all pages agree" (they could agree on a wrong word).
  const want = {
    run_nt: { tone: "sym-ok", en: "Done · not yet accepted by the Lead", zh: "完成 · 主控还没收下", aria: { en: "not yet accepted by the Lead", zh: "主控还没收下" } },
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
    for (const [lang, failedWords, failedItemWords] of [["en", "1 reviewer could not finish", "Failed"], ["zh", "1 位审查人没完成", "失败"]]) {
      const lists = await listLooks(bodies, "run_gb", lang);
      for (const [page, looks] of Object.entries(lists)) assert.equal(looks.tone, "sym-bad", `${stage} ${lang}: ${page}: the failure colour`);
      if (stage === "live") {
        // Still going: no item asks yet; every surface names the whole group.
        const [first, ...rest] = Object.entries(lists);
        for (const [page, looks] of rest) assert.equal(looks.aria, first[1].aria, `${stage} ${lang}: ${page} and ${first[0]} share the aria words`);
        for (const [page, looks] of Object.entries(lists)) assert.equal(looks.aria, failedWords, `${stage} ${lang}: ${page}: the aria words are the failed seat`);
        assert.match(lists.now.words, lang === "en" ? /\d\/2 reviewers answered/ : /\d\/2 人已答/, `${stage} ${lang}: now: the card's status word is the count`);
      } else {
        // Ended: the Now waiting card's square, status word and wait come from the item that speaks (the failed seat);
        // the History row is the task's row and still says the whole group's word. Both are the failure colour.
        assert.equal(lists.now.aria, failedItemWords, `${stage} ${lang}: now: the speaking item's word`);
        assert.ok(lists.now.words.includes(failedItemWords), `${stage} ${lang}: now: the waiting card says the failure (got ${JSON.stringify(lists.now.words)})`);
        assert.equal(lists.hist.aria, failedWords, `${stage} ${lang}: hist: the group's own word`);
        assert.ok(lists.hist.words.includes(failedWords), `${stage} ${lang}: hist: the words beside the square (got ${JSON.stringify(lists.hist.words)})`);
      }
    }
  }
});

test("S6 the Now page's waiting card for a failure is the run's status too: a run that failed 15 minutes ago (no delivery, the server's failed item) is the FAILURE colour 'Failed' on the waiting card, the History row and the panel", async () => {
  const run = snapRun("run_af", { title: "Broke early", state: "failed", startedAt: ago(40 * MIN), terminalAt: ago(15 * MIN), terminalSeq: 30, lastEffectAt: ago(16 * MIN), failure: { category: "provider_error", code: "backend_error" } });
  const bodies = await chain(snapshotOf({ runs: [run] }));
  assert.ok(bodies.attention.anomalies.some((item) => item.kind === "failed" && item.runIds.includes("run_af")), "fixture: the server derives the failed item");
  const events = () => { const b = builder("run_af"); head(b); working(b, T0 + 3000); terminal(b, T0 + 5000, "failed"); return b.events; };
  for (const [lang, word] of [["en", "Failed"], ["zh", "失败"]]) {
    const panel = panelLooks(await bodyOf({ run, events: events(), runs: [run] }), lang);
    assert.deepEqual([panel.tone, panel.aria, panel.words], ["sym-bad", word, word], `${lang}: the panel`);
    const lists = { ...(await listLooks(bodies, "run_af", lang)), waiting: nowLooks(bodies, "need:failed:run_af", lang) };
    for (const [page, looks] of Object.entries(lists)) {
      assert.equal(looks.tone, "sym-bad", `${lang}: ${page}: the failure colour — only a decide item makes a failed run the attention colour`);
      assert.equal(looks.aria, word, `${lang}: ${page}: the aria words`);
      assert.ok(looks.words.includes(word), `${lang}: ${page}: the status words (got ${JSON.stringify(looks.words)})`);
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
  assert.deepEqual([whole.tone, whole.aria], ["sym-bad", "1 reviewer could not finish"]);
  assert.deepEqual([kimi.tone, kimi.aria], [whole.tone, whole.aria], "the lane filter hides a seat, not the group's failure");
  assert.match(kimi.words, /0\/2 reviewers answered · 1 reviewer could not finish/, "and its words count the whole group");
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
  for (const selector of [".wk-search", ".wk-ddt", ".wk-ddm", ".row", ".row-2", ".row-title", ".row-sub", ".stages", ".lanes", ".pz-proj", ".pz-day", ".pz-task", ".pz-rest", ".tabbar", ".card", ".r1"]) {
    const rule = cssRule(selector);
    assert.ok(rule !== "", selector + " has a rule");
    assert.doesNotMatch(rule, /[^-]width:\s*\d{3,}px/, selector + ": no fixed pixel width");
  }
  // The detail's full-screen flag is driven by the open run, straight from the app's own wiring.
  const app = readV2("app.js");
  assert.match(app, /data-detail/, "the app sets html[data-detail]");
  assert.match(app, /state\.ps\.run === null \? "closed" : "open"/, "the flag comes from the fragment's run (a detail on screen only while a run is open)");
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
  const allowed = new Set(["EN", "WAO", "wao", "dashboard", "Git", "FIX_FIRST", "Ctrl", "Worker"]); // Worker: the Owner's own title for the lanes section (240b)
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
  renderMain(nowRoot, nowVm, "en", UI0(), recorder());
  assert.equal(find(nowRoot, (n) => String(n.getAttribute("data-fk") ?? "").endsWith("run_landed")).length, 0, "nothing to click on the Now page");
  // The map draws it nowhere either.
  const pano = workers.buildPano(bodies, { refMs: GEN_MS });
  assert.equal(pano.projects.flatMap((project) => project.tasks).some((task) => task.runId === "run_landed"), false);
});

// ===== 第 242a 批：过期未处理的失败留在历史页 =====

test("Z1 (242a) an unresolved failure older than 24h stays in History: the row says Expired, never handled in the failure colour, and the status filter finds it", async () => {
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
  ]);
  assert.deepEqual(bodies.attention.anomalies.map((item) => item.id), ["failed:run_fresh_fail"], "等主控处理照旧只列 24 小时内的");
  assert.ok(bodies.workers.workers.some((row) => row.runId === "run_expired_fail"), "过期未处理的运行仍在 /api/workers 默认范围里");

  const all = workers.buildWorkers(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS, view: workers.emptyView() },
  );
  const entry = all.finished.entries.find((item) => item.card !== null && item.card.runId === "run_expired_fail");
  assert.ok(entry !== undefined, "历史列表里有一行");
  const card = entry.card;
  assert.deepEqual([card.tone, card.mark], ["bad", "wk.status.expired"], "失败色 + 过期未处理的标记");
  assert.deepEqual(card.voice, ["wk.out.failed", "wk.status.expired"]);
  // 中英两套措辞（同一份 state 词表）。
  assert.match(i18n.t("en", card.mark), /Expired, never handled/);
  assert.equal(i18n.t("zh", card.mark), "过期未处理");
  const words = views.taskVoiceOf(entry, "en");
  assert.match(words, /Failed · Expired, never handled/, "历史行的字面标记");

  // 筛选按这个标记（与现有 status 筛选同一做法）：expired 只找它，failed 只找 24 小时内的那次失败。
  const filteredExpired = workers.buildWorkers(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS, view: { ...workers.emptyView(), status: "expired" } },
  );
  assert.deepEqual(filteredExpired.sequence, ["run_expired_fail"]);
  const filteredFailed = workers.buildWorkers(
    { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention },
    { refMs: GEN_MS, view: { ...workers.emptyView(), status: "failed" } },
  );
  assert.deepEqual(filteredFailed.sequence, ["run_fresh_fail", "run_expired_fail"], "failed 照旧找所有失败；expired 再加一层「没人处理过」");
});