// test/isolation-infra/ownerDashboardV2Activity.test.js
//
// Batch 143b (decision 0131 A3): the /v2 side panel's Activity tab and the /v2 motion.
//
// Fixture discipline (the batch's rule): every interface-shaped value the front end reads is the
// SERVER's real output, never a hand-written object posing as one. The Activity rows are the output of
// projectWorkerActivity, the full-text pages the output of projectWorkerEvent, and the Attention view
// model is built from the real /api/attention and /api/workers answers of the server chain (a snapshot
// goes through deriveOwnerAttention and the DTO whitelists).
//
// Sections:
//   A  activity  four columns and every type code's default display; filters; older pages; gaps; old
//                archives; follow / pause; the incremental poll; the terminal stop; A -> B -> A;
//                Open full; the event-code copy
//   M  motion    the design's curve and durations; reduced motion; only new Attention rows reveal; only
//                new Activity rows fade; no reflow-triggering property moves
//
// Deterministic and dependency-free: no network, no browser, no runtime, no Git.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { projectWorkerActivity, projectWorkerEvent } from "../../src/application/ownerWorkerActivity.js";
import { projectWorkerDetail } from "../../src/application/ownerWorkerDetail.js";
import { encodeStreamFrame } from "../../src/application/ownerWorkerStream.js";
import * as model from "../../src/owner-dashboard/v2/model.js";
import * as api from "../../src/owner-dashboard/v2/api.js";
import * as activity from "../../src/owner-dashboard/v2/activity.js";
import { formatClock, formatClockSeconds, STRINGS } from "../../src/owner-dashboard/v2/i18n.js";
import * as i18nAll from "../../src/owner-dashboard/v2/i18n.js";
import * as markdown from "../../src/owner-dashboard/v2/markdown.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const V2 = join(HERE, "..", "..", "src", "owner-dashboard", "v2");
const readV2 = (name) => readFileSync(join(V2, name), "utf8");

const T0 = Date.parse("2026-11-25T09:00:00.000Z");
const GEN = "2026-11-26T10:42:18.000Z";
const GEN_MS = Date.parse(GEN);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(GEN_MS - ms).toISOString();
const iso = (ms) => new Date(ms).toISOString();
const WORKTREE = "/fixture/repo/.wao-worktrees/run_x";
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };

// ===== fixture transcripts (inputs of the server) =====

/** A transcript builder: seq is the real event number unless `over.seq` says otherwise. */
function transcript(runId, { worktree = WORKTREE } = {}) {
  const events = [];
  let seq = 0;
  let clock = T0;
  const b = {
    events,
    runId,
    clock(ms) { clock = ms; return b; },
    skip(n) { seq += n; return b; },
    add(type, payload = {}, over = {}) {
      if (over.noSeq !== true) {
        if (over.seq !== undefined) seq = over.seq;
        else seq += 1;
      }
      const event = { ...payload, ts: iso(clock), type, runId, agentId: "glm-pro" };
      if (over.noSeq !== true) event.seq = over.seq === undefined ? seq : over.seq;
      events.push(event);
      return b;
    },
  };
  b.add("run.started", { cwd: "/fixture/repo", worktreePath: worktree, backend: "claude-code" });
  return b;
}

const say = (b, at, text) => b.clock(at).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text }] });

/** The full four-column fixture: one row of every type code, a folded run, a real gap and an error. */
function everyType(runId = "run_x") {
  const b = transcript(runId);
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "Line one\nLine two\nLine three\nLine four\nLine five\nLine six\nLine seven");
  b.clock(T0 + 2000).add("run.event", { kind: "command", command: "npm test -- orders", toolCallId: "call-1", exitCode: 1 });
  b.clock(T0 + 3000).add("run.event", {
    kind: "tool_result", tool: "call-1", output: Array.from({ length: 50 }, (_, i) => `out ${i + 1}`).join("\n"),
  });
  b.clock(T0 + 4000).add("run.event", { kind: "tool_use", tool: "Read", input: { file_path: `${WORKTREE}/src/a.js` } });
  b.clock(T0 + 5000).add("run.event", { kind: "file_written", path: `${WORKTREE}/src/orders/migrate.js` });
  b.clock(T0 + 6000).add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  b.clock(T0 + 7000).add("run.event", { kind: "runtime_activity", status: "process_active" });
  b.add("run.event", { kind: "runtime_activity", status: "process_active" });
  b.clock(T0 + 8000).add("run.error", { phase: "wait", error: "upstream 429, retrying in 60s" });
  b.skip(2); // #11, #12 really missing
  b.clock(T0 + 9000).add("run.error", { phase: "deliver", error: "second failure", detail: { code: "boom" } });
  return b.events;
}

function liveTranscript(runId = "run_live") {
  const b = transcript(runId);
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "first line");
  b.clock(T0 + 2000).add("run.state_change", { from: "pending", to: "running", reason: "first_event" });
  return b;
}

function finishedTranscript(runId = "run_done") {
  const b = transcript(runId);
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "all done");
  b.clock(T0 + 2000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  return b.events;
}

const pageOf = (runId, events, query = {}) => projectWorkerActivity({ runId, events, env: {}, ...query });

/** One feed wired to the real projections. `events` may be replaced by the test between polls. */
function feedOf(runId, events, { onChange = () => {}, fullEvents = null } = {}) {
  const pages = [];
  const fulls = [];
  const feed = activity.createActivityFeed({
    fetchPage: async (query) => {
      pages.push(query);
      const body = pageOf(runId, events, query);
      return { ok: true, body };
    },
    fetchFull: async (query) => {
      fulls.push(query);
      const body = projectWorkerEvent({ runId, events: fullEvents ?? events, env: {}, ...query });
      return body === null ? { ok: false, reason: "notFound" } : { ok: true, body };
    },
    onChange,
    now: () => GEN_MS,
  });
  return { feed, pages, fulls };
}

async function openedFeed(runId, events, options = {}) {
  const made = feedOf(runId, events, options);
  made.feed.open(runId);
  await settle();
  return made;
}

// ===== a tiny in-memory DOM (text nodes and the few methods the views use) =====

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}

class FakeNode {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = new Map(); this.listeners = new Map();
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1; this.value = "";
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.moves = 0;
  }
  get parentNode() { return this.parent; }
  get textContent() { return this.ownText !== null ? this.ownText : this.children.map((child) => child.textContent).join(""); }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      assert.ok(node instanceof FakeNode || node instanceof FakeText, `only nodes can be appended, got ${String(node)}`);
      node.parent = this;
      this.children.push(node);
    }
  }
  insertBefore(node, before) {
    assert.ok(node instanceof FakeNode || node instanceof FakeText, `only nodes can be inserted, got ${String(node)}`);
    this.moves += 1;
    if (node.parent !== null) {
      const old = node.parent.children.indexOf(node);
      if (old >= 0) node.parent.children.splice(old, 1);
    }
    const index = before === null || before === undefined ? this.children.length : this.children.indexOf(before);
    assert.ok(index >= 0, "insertBefore: the reference child is not here");
    node.parent = this;
    this.children.splice(index, 0, node);
  }
  removeChild(node) {
    const index = this.children.indexOf(node);
    if (index >= 0) {
      this.children.splice(index, 1);
      node.parent = null;
    }
    return node;
  }
  get offsetTop() {
    if (this.parent === null) return 0;
    return Math.max(0, this.parent.children.indexOf(this)) * 20;
  }
  getBoundingClientRect() {
    // Viewport coordinates: layout offset minus the sidebar's scroll, like a real fixed panel.
    let scroll = 0;
    for (let node = this.parent; node !== null && node !== undefined; node = node.parent) {
      if (node.getAttribute !== undefined && node.getAttribute("id") === "sidebar") { scroll = node.scrollTop; break; }
    }
    const top = this.offsetTop - scroll;
    return { top, bottom: top + 20, height: 20, left: 0, right: 0 };
  }
  replaceChildren(...nodes) {
    if (fakeDocument.activeElement !== null && this.contains(fakeDocument.activeElement)) fakeDocument.activeElement = null;
    // A real selection whose anchor lives in a node that disappears collapses; model that so a test
    // cannot pass while the list was silently rebuilt.
    const hadSelection = fakeSelection.anchorNode !== null && (this.contains(fakeSelection.anchorNode) || this.contains(fakeSelection.focusNode));
    const kept = (node) => node !== null && node !== undefined
      && nodes.some((next) => next === node || (next instanceof FakeNode && next.contains(node)));
    for (const old of this.children) old.parent = null;
    this.children = [];
    this.ownText = null;
    this.append(...nodes);
    if (hadSelection && (!kept(fakeSelection.anchorNode) || !kept(fakeSelection.focusNode))) fakeSelection.removeAllRanges();
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  hasAttribute(name) { return this.attrs.has(name); }
  addEventListener(event, fn) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]); }
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click" }); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  closest(selector) {
    const tests = selector.split(",").map((s) => s.trim()).map((s) => (n) => (s.startsWith("#") ? n.attrs.get("id") === s.slice(1) : s.startsWith(".") ? n.className.split(" ").includes(s.slice(1)) : s.startsWith("[") ? n.attrs.has(s.slice(1, -1)) : n.tag === s));
    for (let n = this; n; n = n.parent) if (tests.some((t) => t(n))) return n;
    return null;
  }
  focus() { if (this.attrs.has("disabled")) return; fakeDocument.activeElement = this; }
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
  rangeCount: 0, isCollapsed: true, anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0, ranges: [],
  removeAllRanges() {
    this.ranges = []; this.rangeCount = 0; this.isCollapsed = true;
    this.anchorNode = null; this.anchorOffset = 0; this.focusNode = null; this.focusOffset = 0;
  },
  addRange(range) { this.ranges.push(range); this.rangeCount = 1; this.isCollapsed = false; this.anchorNode = range.node; this.focusNode = range.node; },
};
const fakeDocument = {
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
  createRange: () => ({ node: null, selectNodeContents(node) { this.node = node; } }),
};
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => fakeSelection };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderActivity: paintActivity } = await import("../../src/owner-dashboard/v2/activityview.js");
const views = await import("../../src/owner-dashboard/v2/views.js");
const { renderMain, renderTopbar, selectRefText, h: nodeOf } = views;

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const region = (tag = "div") => { const node = new FakeNode(tag); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...Object.fromEntries(["copyEventCode", "resumeActivity", "setActivityFilter", "toggleActivityRow", "openActivityFull", "activityFullPage", "closeActivityFull", "reloadActivity", "loadOlderActivity"].map((name) => [name, rec(name)])),
  };
};
const SUI = (over = {}) => ({ tab: "activity", filesOpen: false, imageOpen: null, copy: null, eventCopy: null, ...over });
const renderActivity = (vm, lang = "en", actions = recorder(), sui = SUI(), root = region()) => {
  paintActivity(root, vm, lang, sui, actions);
  return { root, actions };
};
const rowsOf = (root) => byClass(root, "act-row");
const rowByKey = (root, key) => rowsOf(root).find((node) => node.getAttribute("data-act-key") === key);

// ===== the real server chain (for the Attention motion test) =====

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
  nowFn: () => GEN_MS,
  ...extra,
});

const snapProject = (slug) => ({ slug, name: slug, repo: "available", branchesObservedAt: GEN, consultRecords: "available" });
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
const snapshotOf = ({ runs = [], consults = [] } = {}) => ({ generatedAt: GEN, projects: [snapProject("shop-api")], runs, consults });

async function chain(snapshot) {
  const readModel = { async refresh() {}, snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }) };
  const s = makeServer({ createReadModelFn: () => readModel });
  assert.equal(await s.refreshNow(), "ready");
  const get = async (url) => {
    const r = await drive(s.handler, { url, headers: {} });
    assert.equal(r.status, 200, url);
    return JSON.parse(r.body);
  };
  return { overview: await get("/api/overview"), workers: await get("/api/workers"), attention: await get("/api/attention") };
}

// =====================================================================
// A) THE ACTIVITY TAB
// =====================================================================

test("A1 two-line rows and every type code's default display, from the server's real rows: head line = time / seq / code, content on its own full-width lines; messages 6 lines, commands one line with an exit code, outputs folded with a line count, tools one line, writes a path and unknown counts, states a rule, RT folded, errors open", async () => {
  const events = everyType();
  const { feed } = await openedFeed("run_x", events);
  const vm = activity.buildActivityView(feed.get());
  assert.equal(vm.phase, "ready");
  assert.deepEqual(vm.rows.map((row) => (row.row === "gap" ? "gap" : row.code)), ["MSG", "CMD", "OUT", "TOOL", "WRITE", "STATE", "RT", "ERR", "gap", "ERR"]);
  assert.deepEqual(vm.rows.map((row) => row.row), ["event", "event", "event", "event", "event", "event", "fold", "event", "gap", "event"]);

  const [msg, cmd, out, tool, write, state, fold, err, gap] = vm.rows;
  assert.equal(msg.seq, 2);
  assert.equal(msg.expanded, false, "a message starts folded to its first six lines");
  assert.deepEqual(msg.body.head, ["Line one", "Line two", "Line three", "Line four", "Line five", "Line six"]);
  assert.equal(msg.body.totalLines, 7);
  assert.equal(msg.part, "message", "the full text is addressable by runId#seq");
  assert.equal(cmd.summary, "npm test -- orders");
  assert.equal(cmd.exitCode, 1, "the result's exit code supplements the command line");
  assert.equal(cmd.part, "command");
  assert.equal(out.expanded, false, "an output starts as one line");
  assert.equal(out.body.totalLines, 50);
  assert.equal(out.outputOf, "command");
  assert.equal(out.part, "output");
  assert.equal(tool.summary, "Read …/a.js");
  assert.equal(tool.part, null, "a tool call has no full-text part of its own");
  assert.equal(write.path, "src/orders/migrate.js", "a path inside the bound worktree is shown relative");
  assert.deepEqual([write.added, write.deleted], [null, null], "no backend bound line counts: unknown, never invented");
  assert.deepEqual([state.from, state.to], ["running", "completed"]);
  assert.deepEqual([fold.fromSeq, fold.toSeq, fold.count, fold.status], [8, 9, 2, "process_active"]);
  assert.equal(err.expanded, true, "an error is always open by default");
  assert.equal(err.text, "upstream 429, retrying in 60s");
  assert.deepEqual([gap.fromSeq, gap.toSeq, gap.count], [11, 12, 2], "the server's real gap");

  // The drawn tab: two lines per row — the head line (time · seq · code), then the content on its
  // own full-width lines. The state change is the same two lines on a rule, the gap a line of its own.
  const { root } = renderActivity(vm);
  const rows = rowsOf(root);
  assert.equal(rows.length, vm.rows.length - 1, "the gap is a line of its own");
  const metaOf = (key) => byClass(rowByKey(root, key), "act-meta").map((n) => n.textContent);
  const bodyOf = (key) => byClass(rowByKey(root, key), "act-body").map((n) => n.textContent);
  for (const row of rows) assert.equal(byClass(row, "act-meta").length, 1, row.getAttribute("data-act-key"));
  assert.match(metaOf("event:2")[0], /#0002/);
  assert.ok(metaOf("event:2")[0].includes(formatClockSeconds(T0 + 1000)), "the time rides on the meta line");
  assert.match(metaOf("event:2")[0], /MSG/);
  assert.match(metaOf("event:3")[0], /#0003/);
  assert.match(metaOf("event:3")[0], /CMD/);
  assert.match(bodyOf("event:3")[0], /npm test -- orders · exit 1/);
  const outToggle = byClass(rowByKey(root, "event:4"), "act-fold-btn")[0];
  assert.equal(outToggle.textContent, "50 lines", "the output is folded to its line count");
  assert.equal(byClass(outToggle, "chev").length, 1, "with the disclosure's own arrow");
  assert.match(bodyOf("event:6")[0], /src\/orders\/migrate\.js · line counts unknown/);
  assert.ok(rowByKey(root, "event:7").className.includes("act-state"), "a state change is the same two lines on a rule");
  assert.match(bodyOf("fold:ok:8")[0], /2 events · Process running/);
  assert.equal(byClass(rowByKey(root, "fold:ok:8"), "chev").length, 1, "the folded run carries the CSS chevron, not a glyph character");
  assert.match(bodyOf("event:10")[0], /upstream 429, retrying in 60s/, "the error text is on screen without opening anything");
  assert.equal(find(rowByKey(root, "event:10"), (node) => node.getAttribute("data-fk") === "act-open:event:10").length, 0, "an error has no collapse control");
  assert.match(byClass(root, "act-gap")[0].textContent, /#0011–0012 missing/);
  // Message lines (a message is Markdown now): exactly the server's head, its line breaks kept, in one paragraph.
  assert.equal(byTag(rowByKey(root, "event:2"), "p")[0].textContent, "Line one\nLine two\nLine three\nLine four\nLine five\nLine six");
  // Keyboard only: every control is a real button with its own focus key.
  const buttons = byTag(root, "button");
  assert.ok(buttons.length > 4);
  for (const node of buttons) {
    assert.equal(node.getAttribute("type"), "button");
    assert.ok(node.getAttribute("data-fk"), "a focus key, so a redraw can put the focus back");
  }
  const keys = buttons.map((node) => node.getAttribute("data-fk"));
  assert.equal(new Set(keys).size, keys.length, "focus keys are unique in the tab");
  // The same rows in Chinese differ only in interface words.
  const zh = renderActivity(vm, "zh").root;
  assert.match(byClass(zh, "act-gap")[0].textContent, /#0011–0012 缺失/);
  assert.match(byClass(rowByKey(zh, "fold:ok:8"), "act-body")[0].textContent, /2 条 · 程序在跑/);
});

test("A-filter-zh the chips read 全部 / 说 / 操作 / 出错 in Chinese and All / Messages / Actions / Errors in English (the internal values stay all / messages / commands / errors)", () => {
  const filters = ["all", "messages", "commands", "errors"];
  assert.deepEqual(filters.map((f) => STRINGS.zh[`sb.a.filter.${f}`]), ["全部", "说", "操作", "出错"]);
  assert.deepEqual(filters.map((f) => STRINGS.en[`sb.a.filter.${f}`]), ["All", "Messages", "Actions", "Errors"]);
});

test("A-filter the filters are a row of chips — 全部 / 说 / 操作 / 出错 — the picked one solid; rows are two lines (meta above, content full width)", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const vm = activity.buildActivityView(feed.get());
  const { root } = renderActivity(vm);
  const picks = byClass(root, "act-filter-btn").map((n) => [n.textContent, n.getAttribute("aria-pressed")]);
  assert.deepEqual(picks.map((pair) => pair[0]), ["All", "Messages", "Actions", "Errors"]);
  // The picked filter is the solid chip; the others stay outlined.
  assert.equal(byClass(root, "act-filter-btn").filter((n) => n.getAttribute("aria-pressed") === "true").length, 1);
  // No separators between the chips: the gap is spacing, not dots (Owner 235b).
  assert.equal(byClass(root, "act-dot").length, 0, "the chips keep their distance by spacing, not dots");
  // Rows are two lines: a head line (time · seq · code) above a full-width body.
  const row = rowByKey(root, "event:2");
  assert.ok(row, "the first event's row is drawn");
  assert.equal(byClass(row, "act-meta").length, 1, "the meta line");
  assert.equal(byClass(row, "act-body").length, 1, "the content line");
  assert.ok(byClass(row, "act-meta")[0].textContent.includes("#0002"), "the seq lives on the meta line");
  // The stylesheet makes the picked chip solid and keeps rows two-line.
  const css = readV2("styles.css");
  const chipAt = css.indexOf('.act-filter-btn[aria-pressed="true"] {');
  assert.ok(chipAt >= 0 && css.slice(chipAt, chipAt + 160).includes("background: var(--accent)"), "the picked chip is solid");
  const rowAt = css.indexOf(".act-row {");
  assert.ok(rowAt >= 0 && css.slice(rowAt, rowAt + 160).includes("display: block"), "a row is a block: meta above, body below");
});


test("A2 filters are the server's own: All / Messages / Actions / Errors, each page re-read from the latest cursor and the hidden count shown", async () => {
  const events = everyType();
  events.push({ type: "run.event", runId: "run_x", agentId: "glm-pro", seq: 14, ts: iso(T0 + 9500), kind: "tool_result", tool: "other", isError: true, output: "bad tool output" });
  const { feed, pages } = await openedFeed("run_x", events);
  assert.deepEqual(activity.ACTIVITY_FILTERS, ["all", "messages", "commands", "errors"]);

  assert.equal(feed.setFilter("messages"), true);
  await settle();
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.filter, "messages");
  assert.deepEqual(vm.rows.map((row) => (row.row === "gap" ? "gap" : row.code)), ["MSG", "RT", "gap"], "messages = written text AND the runtime activity (a reply still being produced) — and the real gap line, which is never filtered out");
  assert.equal(pages.at(-1).filter, "messages", "the route gets the filter, not a client-side slice");
  assert.ok(vm.hiddenFiltered > 0);
  const { root } = renderActivity(vm);
  assert.equal(byClass(root, "act-hidden")[0].textContent, `${vm.hiddenFiltered} events hidden by this filter.`);
  assert.deepEqual(byClass(root, "act-filter-btn").map((n) => [n.textContent, n.getAttribute("aria-pressed")]), [["All", "false"], ["Messages", "true"], ["Actions", "false"], ["Errors", "false"]]);

  feed.setFilter("commands");
  await settle();
  vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => (row.row === "gap" ? "gap" : row.code)), ["CMD", "OUT", "TOOL", "WRITE", "gap", "OUT"], "commands = every action (command, tool call, written file) and all their outputs, as the route defines them");
  assert.equal(byClass(renderActivity(vm).root, "act-hidden")[0].textContent, `${vm.hiddenFiltered} events hidden by this filter.`, "the hidden-by-filter note is drawn under the renamed chip too");
  feed.setFilter("errors");
  await settle();
  vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => (row.row === "gap" ? "gap" : row.code)), ["ERR", "gap", "ERR", "OUT"], "errors = run errors and outputs marked as errors");
  assert.ok(vm.rows.some((row) => row.outputOf === "tool" && row.isError === true), "a failed tool result is an error output");

  // Each filter change starts from the newest page again (no beforeSeq, the same limit).
  for (const query of pages) assert.deepEqual([query.limit, "beforeSeq" in query], [200, false]);
  const apiPaths = [api.activityPath({ runId: "run_x", filter: "messages" }), api.eventPath({ runId: "run_x", seq: 2, part: "message", page: 1 })];
  assert.deepEqual(apiPaths, ["/api/worker/activity?runId=run_x&filter=messages", "/api/worker/event?runId=run_x&seq=2&part=message&page=1"]);
  for (const path of apiPaths) assert.equal(api.isDataPath(path), true, path);
});

test("A3 older pages join the feed before what is shown and are drawn at the list's end, with no duplicate and no hole: the page's own beforeSeq is used and the old rows are kept as they were", async () => {
  const b = transcript("run_many");
  b.clock(T0 + 1000);
  for (let i = 0; i < 230; i += 1) {
    b.clock(T0 + 1000 + i * 10);
    say(b, T0 + 1000 + i * 10, `message ${i + 1}`);
  }
  const { feed, pages } = await openedFeed("run_many", b.events);
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.length, 200, "the first page is the latest 200 units");
  assert.deepEqual([vm.rows[0].seq, vm.rows.at(-1).seq], [32, 231]);
  assert.equal(vm.older.available, true);
  const firstRow = feed.get().rows[0];
  const firstKey = firstRow.key;

  assert.equal(feed.loadOlder(), true);
  await settle();
  vm = activity.buildActivityView(feed.get());
  assert.equal(pages.at(-1).beforeSeq, 32, "the older page is cut at the first event number shown, as the route answered");
  assert.equal(vm.rows.length, 230, "nothing is fetched twice and nothing is lost");
  const seqs = vm.rows.map((row) => row.seq);
  assert.deepEqual(seqs, Array.from({ length: 230 }, (_, i) => i + 2), "every event exactly once, in order");
  assert.equal(new Set(vm.rows.map((row) => row.key)).size, 230);
  const at = feed.get().rows.findIndex((row) => row.key === firstKey);
  assert.equal(at, 30, "the previously first row now sits below the 30 older events (the feed stays chronological)");
  assert.equal(feed.get().rows[at], firstRow, "and it is the same view-model object: the rows on screen were not rebuilt");
  assert.equal(vm.older.available, false, "the transcript's first event is reached");

  // Newest first on screen: the drawn list starts with the newest event and the older page is its end.
  const { root } = renderActivity(vm);
  const drawn = rowsOf(root).map((row) => row.getAttribute("data-act-key"));
  assert.equal(drawn[0], "event:231", "the newest event is the first drawn row");
  assert.deepEqual(drawn.slice(-2), ["event:3", "event:2"], "the older page is drawn at the list's end, oldest last");
});

test("A4 a real gap is drawn as the server reports it and it interrupts a fold; old archives keep their missing / reused event numbers as marks", async () => {
  const b = transcript("run_gap");
  b.clock(T0 + 1000);
  b.add("run.event", { kind: "runtime_activity", status: "streaming" });
  b.add("run.event", { kind: "runtime_activity", status: "streaming" });
  b.skip(3); // #4, #5, #6 missing
  b.clock(T0 + 2000).add("run.event", { kind: "runtime_activity", status: "process_active" });
  b.clock(T0 + 3000).add("run.event", { kind: "runtime_activity", status: "process_active" });
  const { feed } = await openedFeed("run_gap", b.events);
  const vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.filter((row) => row.row === "gap").map((row) => [row.fromSeq, row.toSeq, row.count]), [[4, 6, 3]]);
  assert.equal(vm.rows.filter((row) => row.row === "fold").length, 2, "the gap splits the runtime activity into two folded rows");
  const { root } = renderActivity(vm);
  assert.match(byClass(root, "act-gap")[0].textContent, /#0004–0006 missing/);

  // An old archive: one event without a number, two events with the same number.
  const old = transcript("run_old_archive");
  old.clock(T0 + 1000);
  old.clock(T0 + 1000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "no number" }] }, { noSeq: true });
  old.clock(T0 + 2000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "reused A" }] }, { seq: 2 });
  old.clock(T0 + 3000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "reused B" }] }, { seq: 2 });
  const oldFeed = await openedFeed("run_old_archive", old.events);
  const oldVm = activity.buildActivityView(oldFeed.feed.get());
  const states = oldVm.rows.map((row) => [row.summary, row.seqState]);
  assert.deepEqual(states, [["no number", "missing"], ["reused A", "conflict"], ["reused B", "conflict"]]);
  const oldRoot = renderActivity(oldVm).root;
  const missingRow = byClass(oldRoot, "act-row").find((node) => node.textContent.includes("no number"));
  assert.equal(byClass(missingRow, "act-seq")[0].textContent, "#?", "a missing event number is not invented");
  // The marks travel with their rows: drawn newest first, the missing number's tag comes last.
  assert.deepEqual(byClass(oldRoot, "tag").map((n) => n.textContent), ["event number reused", "event number reused", "no event number"]);
  assert.equal(byTag(oldRoot, "button").filter((n) => n.getAttribute("data-fk").startsWith("act-seq:")).length, 0, "only an addressable (ok seq) code is a copy button");
});

test("A5 following and pausing: at the top new events follow; scrolling away from the top, selecting text and expanding a row pause it; N new events wait, resume on click, and the state never uses 'stop' wording", async () => {
  const b = liveTranscript();
  let events = b.events;
  const made = await openedFeed("run_live", events);
  const { feed } = made;
  assert.equal(feed.get().following, true);
  assert.equal(feed.pause("scroll"), true, "scrolling up pauses");
  assert.equal(feed.get().pausedBy, "scroll");
  assert.equal(feed.get().newCount, 0);
  const firstCount = activity.buildActivityView(feed.get()).rows.length;

  say(b, T0 + 3000, "second line");
  events = b.events;
  await feed.poll();
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.length, firstCount, "while paused the stream does not move");
  assert.equal(vm.newCount, 1, "the new event waits as a count");

  say(b, T0 + 4000, "third line");
  events = b.events;
  await feed.poll();
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.newCount, 2);
  assert.equal(vm.rows.length, firstCount);

  const { root, actions } = renderActivity(vm);
  const button = byClass(root, "act-new-btn")[0];
  assert.equal(button.textContent, "↑ 2 new events");
  button.click();
  assert.deepEqual(actions.calls.pop(), ["resumeActivity"]);
  assert.equal(feed.follow(), true);
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.following, true);
  assert.equal(vm.newCount, 0);
  assert.equal(vm.rows.length, firstCount + 2, "resuming applies everything that waited");
  assert.equal(feed.takeScrollRequest(), true, "and asks the view to scroll to the top (newest first)");
  assert.ok(!/stop/i.test(readV2("activityview.js")), "the pause wording is not the stop-worker wording");
  // 242b round 7: the 动 / 静 mark is gone with its words — the pause state is the "↑ N" button alone.
  assert.doesNotMatch(readV2("i18n.js"), /"sb\.a\.mode\./);
  assert.doesNotMatch(readV2("activityview.js"), /act-mode|modeMark/);

  // Every trigger, each starting from a following feed.
  const fresh = async () => { const made2 = await openedFeed("run_live", events); return made2.feed; };
  let f = await fresh();
  assert.equal(f.scrolled(true), true);
  assert.equal(f.get().pausedBy, "scroll");
  f = await fresh();
  assert.equal(f.pause("selection"), true, "a text selection pauses");
  assert.equal(f.get().pausedBy, "selection");
  f = await fresh();
  const firstKey = f.get().rows[0].key;
  assert.equal(f.toggleRow(firstKey), true, "expanding a row pauses");
  assert.equal(f.get().pausedBy, "expand");
  assert.equal(f.isOpen(firstKey), true);
  assert.equal(f.toggleRow(firstKey), true, "collapsing it again does not resume by itself");
  assert.equal(f.get().following, false);
  assert.equal(f.follow(), true);
});

test("A6 the 5 s poll is an incremental cursor: it re-reads the latest page with the SAME filter and appends only what is new — never a second copy, never a re-fetched older page", async () => {
  const b = liveTranscript();
  let events = b.events;
  const { feed, pages } = await openedFeed("run_live", events);
  const before = activity.buildActivityView(feed.get()).rows.map((row) => row.key);
  say(b, T0 + 3000, "second line");
  events = b.events;
  assert.equal(await feed.poll(), true);
  const after = activity.buildActivityView(feed.get());
  assert.deepEqual(after.rows.map((row) => row.key), [...before, "event:4"], "exactly one new row, after the ones already shown");
  assert.equal(after.newCount, 0, "following applies it at once");
  assert.equal(pages.at(-1).filter, "all", "the same cursor");
  assert.equal(pages.at(-1).limit, 200);
  assert.equal("beforeSeq" in pages.at(-1), false, "the newest page, not an older one");
  assert.equal(await feed.poll(), true, "a quiet poll still succeeds");
  assert.deepEqual(activity.buildActivityView(feed.get()).rows.map((row) => row.key), after.rows.map((row) => row.key), "and changes nothing");
  const quiet = activity.buildActivityView(feed.get());
  await feed.poll();
  assert.deepEqual(activity.buildActivityView(feed.get()), quiet, "a poll with no new event produces the identical view model, so the panel is not redrawn");
});

test("A7 a terminal run: the last page is taken once, polling stops, and the footer says how many events the run has", async () => {
  const events = finishedTranscript();
  const { feed, pages } = await openedFeed("run_done", events);
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.terminal, true);
  assert.equal(vm.total, pageOf("run_done", events).total);
  assert.equal(vm.freshness.kind, "ended");
  const { root } = renderActivity(vm);
  assert.equal(byClass(root, "act-status")[0].textContent, `Ended · ${vm.total} events`);
  const asked = pages.length;
  assert.equal(await feed.poll(), false, "no more requests for a run that has ended");
  assert.equal(pages.length, asked);
  assert.match(readV2("i18n.js"), /"sb\.a\.ended": "已结束，共 \{n\} 条"/);
});

test("A26 (145a migration) the page that ends the run repairs an in-place exit code: the command row shown without one gains its exit code from the terminal page's update, with no duplicate row and no further request", async () => {
  const b = transcript("run_end_exit");
  b.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-9" });
  const before = [...b.events];
  b.clock(T0 + 2000).add("run.event", { kind: "tool_result", tool: "call-9", output: "1 failing test", isError: true });
  b.clock(T0 + 3000).add("run.completed", {});
  const after = [...b.events];

  let served = before;
  const pages = [];
  const feed = activity.createActivityFeed({
    fetchPage: async (query) => {
      pages.push(query);
      return { ok: true, body: pageOf("run_end_exit", served, query) };
    },
    fetchFull: async () => ({ ok: false, reason: "notFound" }),
    now: () => GEN_MS,
  });
  feed.open("run_end_exit");
  await settle();
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.find((row) => row.code === "CMD").exitCode, null, "the command was read before its result existed");
  assert.equal(vm.terminal, false);

  served = after; // the result and the terminal event land together
  await feed.poll();
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.terminal, true, "the run has ended");
  const command = vm.rows.find((row) => row.code === "CMD");
  assert.deepEqual([command.exitCode, command.exitSource], [1, "inferred"], "the same command row caught up from the terminal page's update");
  assert.equal(vm.rows.filter((row) => row.code === "CMD").length, 1, "no second copy of the command");
  assert.equal(vm.freshness.kind, "ended");
  const asked = pages.length;
  assert.equal(await feed.poll(), false, "a run that has ended is not asked again");
  assert.equal(pages.length, asked);
});

test("A27 newest first on screen while the feed stays chronological: a command or tool call and the outputs right after it stay one block (command above, output below), and the blocks are what is reversed", async () => {
  const b = transcript("run_order");
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "opening line"); // MSG #2
  b.clock(T0 + 2000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-1", exitCode: 0 }); // CMD #3
  b.clock(T0 + 3000).add("run.event", { kind: "tool_result", tool: "call-1", output: "ok" }); // OUT #4
  say(b, T0 + 4000, "middle line"); // MSG #5
  b.clock(T0 + 5000).add("run.event", { kind: "tool_use", tool: "Read", input: { file_path: "src/a.js" } }); // TOOL #6
  b.clock(T0 + 6000).add("run.event", { kind: "tool_result", tool: "call-read", output: "file body" }); // OUT #7
  say(b, T0 + 7000, "closing line"); // MSG #8
  const { feed } = await openedFeed("run_order", b.events);
  const vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => row.seq), [2, 3, 4, 5, 6, 7, 8], "the feed's rows stay chronological — the reversal is the view's");
  const { root } = renderActivity(vm);
  assert.deepEqual(
    rowsOf(root).map((row) => row.getAttribute("data-act-key")),
    ["event:8", "event:6", "event:7", "event:5", "event:3", "event:4", "event:2"],
    "newest block first; a command and a tool call keep the outputs that follow them right below, and the block sorts as one",
  );
  assert.match(byClass(rowByKey(root, "event:4"), "act-fold-btn")[0].textContent, /1 line/, "the output is still drawn under its command");
});


test("A8 A -> B -> A: every open starts a new epoch; an answer for the old A (or for B) is dropped even when it arrives after the Owner is back on A", async () => {
  const aEvents = everyType("run_a");
  const bEvents = everyType("run_b");
  const gates = [];
  const feed = activity.createActivityFeed({
    fetchPage: (query) => new Promise((resolve) => gates.push({ query, resolve })),
    fetchFull: async () => ({ ok: false, reason: "notFound" }),
    onChange: () => {},
  });
  feed.open("run_a");
  await Promise.resolve();
  assert.equal(gates.length, 1);
  feed.open("run_b");
  await Promise.resolve();
  assert.equal(gates.length, 2);
  feed.open("run_a");
  await Promise.resolve();
  assert.equal(gates.length, 3);
  assert.deepEqual(gates.map((gate) => gate.query.runId), ["run_a", "run_b", "run_a"], "a third selection asks A again");

  gates[0].resolve({ ok: true, body: pageOf("run_a", aEvents) }); // the FIRST A answers last-but-one
  await settle();
  assert.equal(activity.buildActivityView(feed.get()).rows.length, 0, "the old A answer is dropped");

  gates[1].resolve({ ok: true, body: pageOf("run_b", bEvents) }); // B answers while A is the open one
  await settle();
  assert.equal(feed.get().runId, "run_a");
  assert.equal(activity.buildActivityView(feed.get()).rows.length, 0, "B's answer never lands on A");

  gates[2].resolve({ ok: true, body: pageOf("run_a", aEvents) });
  await settle();
  const vm = activity.buildActivityView(feed.get());
  assert.equal(vm.runId, "run_a");
  assert.ok(vm.rows.length > 0, "the fresh A answer is shown");
  assert.equal(vm.rows.find((row) => row.code === "MSG").summary, "Line one", "the fresh A page, not the old or B's");
});

test("A9 Open full: a row's whole text is fetched by runId#seq in pages through /api/worker/event, and the pager stops at the route's own page count", async () => {
  const b = transcript("run_big");
  b.clock(T0 + 1000).add("run.event", {
    kind: "tool_result", tool: "big", output: Array.from({ length: 600 }, (_, i) => `line ${i + 1} ${"x".repeat(60)}`).join("\n"),
  });
  const { feed, fulls } = await openedFeed("run_big", b.events);
  let vm = activity.buildActivityView(feed.get());
  const out = vm.rows.find((row) => row.code === "OUT");
  assert.equal(out.truncated, true);
  assert.equal(out.part, "output");

  assert.equal(feed.openFull(out.key), true);
  assert.equal(feed.get().following, false, "opening a row pauses following");
  await settle();
  vm = activity.buildActivityView(feed.get());
  const full = vm.rows.find((row) => row.key === out.key).full;
  assert.equal(full.state, "ready");
  assert.equal(full.page, 1);
  assert.ok(full.totalPages > 1, `600 long lines span several pages (${full.totalPages})`);
  assert.deepEqual(fulls[0], { runId: "run_big", seq: out.seq, part: "output", page: 1 });
  const page1 = projectWorkerEvent({ runId: "run_big", events: b.events, env: {}, seq: out.seq, part: "output", page: 1 });
  assert.equal(full.text, page1.text, "the page is exactly the server's page 1");

  assert.equal(feed.fullPage(out.key, 1), true);
  await settle();
  vm = activity.buildActivityView(feed.get());
  const page2 = vm.rows.find((row) => row.key === out.key).full;
  assert.equal(page2.page, 2);
  assert.deepEqual(fulls.at(-1), { runId: "run_big", seq: out.seq, part: "output", page: 2 });
  assert.equal(page2.text, projectWorkerEvent({ runId: "run_big", events: b.events, env: {}, seq: out.seq, part: "output", page: 2 }).text);

  // The last page: forward is refused, and the previous page works again.
  while (feed.get().full.get(out.key).page < page2.totalPages) {
    assert.equal(feed.fullPage(out.key, 1), true);
    await settle();
  }
  assert.equal(feed.fullPage(out.key, 1), false, "past the last page: no request");
  assert.equal(feed.fullPage(out.key, -1), true);
  await settle();
  assert.equal(feed.closeFull(out.key), true);
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.find((row) => row.key === out.key).full, null);

  // The drawn pager: one button per direction, the page count, and a way back to the excerpt.
  const reopened = feed.openFull(out.key);
  assert.equal(reopened, true);
  await settle();
  const { root, actions } = renderActivity(activity.buildActivityView(feed.get()));
  const pager = byClass(root, "act-pager")[0];
  assert.ok(pager, "the pager appears for a multi-page text");
  assert.match(byClass(pager, "act-page")[0].textContent, /^\d+ \/ \d+$/);
  byClass(pager, "act-page-btn")[2].click();
  assert.deepEqual(actions.calls.pop(), ["closeActivityFull", out.key]);
});

test("A10 the event code copies runId#seq and carries the same text for the clipboard fallback", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const vm = activity.buildActivityView(feed.get());
  const { root, actions } = renderActivity(vm);
  const msg = vm.rows.find((row) => row.code === "MSG");
  const button = byClass(root, "act-seq-btn").find((node) => node.getAttribute("data-fk") === `act-seq:${msg.key}`);
  assert.ok(button, "an ok event number is a button");
  assert.equal(button.textContent, "#0002");
  assert.equal(activity.activityRef("run_x", msg.seq), "run_x#0002");
  button.click();
  assert.deepEqual(actions.calls.pop(), ["copyEventCode", "run_x", 2, msg.key]);
  // The clipboard refused: the full reference is shown and selected (the batch 142 fallback).
  const failed = renderActivity(vm, "en", recorder(), SUI({ eventCopy: { key: msg.key, result: "fail", ref: "run_x#0002" } }));
  const code = byClass(failed.root, "ref")[0];
  assert.equal(code.textContent, "run_x#0002");
  fakeSelection.removeAllRanges();
  assert.equal(selectRefText(failed.root, `event-copy:${msg.key}`), true);
  assert.equal(fakeSelection.anchorNode, code);
  // A successful copy says so instead.
  const copied = renderActivity(vm, "en", recorder(), SUI({ eventCopy: { key: msg.key, result: "ok", ref: "run_x#0002" } }));
  assert.equal(byClass(copied.root, "copy-status")[0].textContent, "Copied");
  // A reused / missing number is not addressable, so it is no button (A4 draws the marks).
  assert.equal(activity.activitySeqLabel(null), null);
  assert.equal(activity.activitySeqLabel(7), "#0007");
  // Worker text is still text: markup in a message or a command is drawn literally, never parsed.
  const evil = "<img src=x onerror=alert(1)> & <script>alert(2)</script>";
  const b = transcript("run_evil");
  b.clock(T0 + 1000);
  say(b, T0 + 1000, evil);
  b.clock(T0 + 2000).add("run.event", { kind: "command", command: evil, toolCallId: "evil-1", exitCode: 0 });
  const evilFeed = await openedFeed("run_evil", b.events);
  const evilRoot = renderActivity(activity.buildActivityView(evilFeed.feed.get())).root;
  assert.equal(byTag(evilRoot, "img").length, 0);
  assert.equal(byTag(evilRoot, "script").length, 0);
  assert.ok(evilRoot.textContent.includes(evil), "the characters are shown, not interpreted");
});

test("A12 the stream status: Refreshing every 5s while the 5 s poll is healthy, Stale since HH:MM after a failed poll, and never Live for a feed that has no stream (Live is the stream's, S1); a command's exit code appears when its result arrives", async () => {
  // Status labels: the Activity stream has its own status line (Live is batch 144's, not this one).
  const events = liveTranscript().events;
  let fail = false;
  const pages = [];
  const feed = activity.createActivityFeed({
    fetchPage: async (query) => {
      pages.push(query);
      return fail ? { ok: false, reason: "network" } : { ok: true, body: pageOf("run_live", events, query) };
    },
    fetchFull: async () => ({ ok: false, reason: "notFound" }),
    onChange: () => {},
    now: () => GEN_MS,
  });
  feed.open("run_live");
  await settle();
  let vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.freshness, { kind: "polling", sinceMs: null });
  let { root } = renderActivity(vm);
  assert.equal(byClass(root, "act-status")[0].textContent, "Refreshing every 5s");
  assert.ok(!root.textContent.includes("Live"), "a feed without a stream never claims Live");
  fail = true;
  await feed.poll();
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.freshness.kind, "stale");
  assert.equal(vm.freshness.sinceMs, GEN_MS, "stale since the first failed poll");
  ({ root } = renderActivity(vm, "en", recorder(), SUI(), region()));
  assert.equal(byClass(root, "act-status")[0].textContent, `Stale since ${formatClock(GEN_MS)}`);
  fail = false;
  await feed.poll();
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "polling", "a good answer clears the stale mark");

  // A command listed before its result shows no exit code; the result arrives, the same row gains it.
  const b = transcript("run_cmd");
  b.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-9" });
  const made = await openedFeed("run_cmd", b.events);
  let command = activity.buildActivityView(made.feed.get()).rows.find((row) => row.code === "CMD");
  assert.equal(command.exitCode, null, "no result yet: no exit code is invented");
  b.clock(T0 + 2000).add("run.event", { kind: "tool_result", tool: "call-9", isError: true, output: "1 failing test" });
  await made.feed.poll();
  command = activity.buildActivityView(made.feed.get()).rows.find((row) => row.code === "CMD");
  assert.deepEqual([command.exitCode, command.exitSource], [1, "inferred"], "the result completes the same command row");
});



test("A13 paused catch-up: while paused the stream holds, but the cursor still fetches EVERY new event — 260 new events are all counted, and resume shows all of them without a hole or a duplicate", async () => {
  const b = transcript("run_catchup");
  b.clock(T0 + 1000);
  for (let i = 0; i < 20; i += 1) say(b, T0 + 1000 + i, `first ${i + 1}`);
  const made = await openedFeed("run_catchup", b.events);
  const { feed, pages } = made;
  const before = activity.buildActivityView(feed.get());
  assert.equal(before.rows.length, 20);
  const lastBefore = feed.get().lastSeq;
  assert.equal(feed.pause("scroll"), true);
  for (let i = 0; i < 260; i += 1) say(b, T0 + 5000 + i, `late ${i + 1}`);
  assert.equal(await feed.poll(), true);
  const paused = activity.buildActivityView(feed.get());
  assert.equal(paused.rows.length, 20, "the visible stream does not move while paused");
  assert.equal(paused.newCount, 260, "every new event is counted, not just one page");
  assert.ok(feed.get().lastSeq > lastBefore, "the cursor advanced to the newest received event");
  assert.ok(pages.some((query) => Number.isInteger(query.beforeSeq)), "the catch-up paged back with beforeSeq to join the old prefix");
  assert.ok(pages.filter((query) => Number.isInteger(query.beforeSeq)).every((query) => query.afterSeq === lastBefore), "every older page keeps the same afterSeq lower bound");

  assert.equal(feed.follow(), true);
  const resumed = activity.buildActivityView(feed.get());
  assert.equal(resumed.rows.length, 280, "all 20 + 260 rows are there after resume");
  assert.deepEqual(resumed.rows.map((row) => row.seq), Array.from({ length: 280 }, (_, i) => i + 2), "no duplicate, no hole");
  assert.equal(new Set(resumed.rows.map((row) => row.key)).size, 280);
  assert.equal(resumed.newCount, 0);
});

test("A14 a burst between two polls: 250 new events in one tick are all caught up (one newest page plus the older pages back to the cursor), never silently cut at 200", async () => {
  const b = transcript("run_burst");
  b.clock(T0 + 1000);
  for (let i = 0; i < 20; i += 1) say(b, T0 + 1000 + i, `first ${i + 1}`);
  const made = await openedFeed("run_burst", b.events);
  const { feed, pages } = made;
  const lastBefore = feed.get().lastSeq;
  for (let i = 0; i < 250; i += 1) say(b, T0 + 5000 + i, `burst ${i + 1}`);
  await feed.poll();
  assert.ok(pages.some((query) => query.afterSeq === lastBefore && Number.isInteger(query.beforeSeq)), "the burst was caught up with afterSeq + beforeSeq, not a fresh newest page");
  const vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.length, 270, "20 + 250");
  assert.deepEqual(vm.rows.map((row) => row.seq), Array.from({ length: 270 }, (_, i) => i + 2));
  assert.equal(vm.rows.some((row) => row.row === "unloaded"), false);
});

test("A15 a catch-up longer than the page cap stops with an explicit not-loaded line (its range and a reload), and reload starts a fresh newest page", async () => {
  const b = transcript("run_hole");
  b.clock(T0 + 1000);
  for (let i = 0; i < 20; i += 1) say(b, T0 + 1000 + i, `first ${i + 1}`);
  const made = await openedFeed("run_hole", b.events);
  const lastBefore = made.feed.get().lastSeq;
  for (let i = 0; i < 2000; i += 1) say(b, T0 + 5000 + i, `bulk ${i + 1}`);
  await made.feed.poll();
  const vm = activity.buildActivityView(made.feed.get());
  const hole = vm.rows.find((row) => row.row === "unloaded");
  assert.ok(hole, "the cap produces a not-loaded marker instead of a silent jump");
  assert.equal(hole.fromSeq, lastBefore + 1);
  assert.ok(hole.toSeq > hole.fromSeq, "the marker names the missing range");
  assert.ok(vm.rows.filter((row) => row.row === "event").length >= 200, "the newest pages that were fetched are still shown");

  const { root, actions } = renderActivity(vm);
  const line = byClass(root, "act-unloaded")[0];
  assert.ok(line);
  assert.match(line.textContent, new RegExp(`#${String(hole.fromSeq).padStart(4, "0")}–${String(hole.toSeq).padStart(4, "0")}`));
  assert.match(line.textContent, /not loaded/);
  const reload = byClass(line, "act-reload-btn")[0];
  reload.click();
  assert.deepEqual(actions.calls.pop(), ["reloadActivity"]);

  assert.equal(made.feed.reload(), true);
  await settle();
  const fresh = activity.buildActivityView(made.feed.get());
  assert.equal(fresh.rows.length, 200, "reload comes back with the newest page only");
  assert.equal(fresh.rows.some((row) => row.row === "unloaded"), false);
  assert.ok(fresh.rows.every((row) => row.row === "event"));
  assert.equal(fresh.lastSeq, lastBefore + 2000);
});

test("A15b while paused, a catch-up stopped at the page cap says ↑ 1600+ (not an exact number) and says some events in between were not loaded", async () => {
  const b = transcript("run_hicap");
  b.clock(T0 + 1000);
  for (let i = 0; i < 20; i += 1) say(b, T0 + 1000 + i, `first ${i + 1}`);
  const { feed } = await openedFeed("run_hicap", b.events);
  assert.equal(feed.pause("scroll"), true);
  for (let i = 0; i < 2000; i += 1) say(b, T0 + 5000 + i, `bulk ${i + 1}`);
  await feed.poll();
  const vm = activity.buildActivityView(feed.get());
  assert.equal(vm.newCount, 1600, "eight pages of 200 visible events");
  assert.equal(vm.newCountExact, false);
  const { root } = renderActivity(vm);
  assert.equal(byClass(root, "act-new-btn")[0].textContent, "↑ 1600+ new events");
  assert.equal(byClass(root, "act-new-note")[0].textContent, "some events in between were not loaded");
  assert.equal(feed.follow(), true);
  const resumed = activity.buildActivityView(feed.get());
  assert.ok(resumed.rows.some((row) => row.row === "unloaded"));
});


test("A22 hidden count is for the whole loaded range: an unchanged poll keeps it, a newly hidden event adds to it", async () => {
  const b = transcript("run_hiddencount");
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "only message");
  b.add("run.event", { kind: "tool_use", tool: "Read", input: { file_path: `${WORKTREE}/src/a.js` } });
  const { feed } = await openedFeed("run_hiddencount", b.events);
  assert.equal(feed.setFilter("messages"), true);
  await settle();
  const hidden = () => activity.buildActivityView(feed.get()).hiddenFiltered;
  assert.equal(hidden(), 1, "the tool call is hidden by the Messages filter");
  await feed.poll();
  assert.equal(hidden(), 1, "an unchanged poll must not clear the hidden count");
  await feed.poll();
  assert.equal(hidden(), 1);
  b.clock(T0 + 2000).add("run.event", { kind: "tool_use", tool: "Grep", input: { pattern: "x" } });
  await feed.poll();
  assert.equal(hidden(), 2, "a newly loaded hidden event adds to the loaded range");
  await feed.poll();
  assert.equal(hidden(), 2);
});

test("A23 the + belongs only to the pause that hit the cap: after resume and a new pause with one fully caught-up event, the count is exactly ↑ 1", async () => {
  const b = transcript("run_plus");
  b.clock(T0 + 1000);
  for (let i = 0; i < 20; i += 1) say(b, T0 + 1000 + i, `first ${i + 1}`);
  const { feed } = await openedFeed("run_plus", b.events);
  assert.equal(feed.pause("scroll"), true);
  for (let i = 0; i < 1601; i += 1) say(b, T0 + 5000 + i, `bulk ${i + 1}`);
  await feed.poll();
  assert.equal(feed.get().newCount, 1600);
  assert.equal(feed.get().newCountExact, false, "this pause hit the cap");
  assert.equal(feed.follow(), true);
  assert.ok(feed.get().rows.some((row) => row.row === "unloaded"), "the old gap stays visible as a marker");
  assert.equal(feed.pause("scroll"), true);
  say(b, T0 + 9000, "one after resume");
  await feed.poll();
  assert.equal(feed.get().newCount, 1);
  assert.equal(feed.get().newCountExact, true, "the old marker is not this pause's gap");
  const { root } = renderActivity(activity.buildActivityView(feed.get()));
  assert.equal(byClass(root, "act-new-btn")[0].textContent, "↑ 1 new events");
  assert.equal(byClass(root, "act-new-note").length, 0);
});

test("A24 a mixed stream that grows an unnumbered tail switches the whole feed to replace mode: empty polls keep the fold count flat instead of adding the same 1,000 rows again", async () => {
  const b = transcript("run_mixedtail");
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "to #2");
  const { feed } = await openedFeed("run_mixedtail", b.events);
  say(b, T0 + 2000, "numbered #3");
  for (let i = 0; i < 1001; i += 1) b.add("run.event", { kind: "runtime_activity", status: "process_active" }, { noSeq: true });
  await feed.poll();
  assert.equal(feed.get().replaceWhole, true, "an unnumbered timeline row puts this session on whole-page replace");
  assert.equal(feed.get().lastSeq, null);
  await feed.poll();
  const first = activity.buildActivityView(feed.get());
  await feed.poll();
  const second = activity.buildActivityView(feed.get());
  const folds = (vm) => vm.rows.filter((row) => row.code === "RT").map((row) => row.count);
  assert.deepEqual(folds(second), folds(first), "the same page is not merged into itself on every poll");
  assert.ok(folds(second).length > 0 && folds(second)[0] > 0);
  assert.equal(second.rows.some((row) => row.row === "unloaded"), false, "replace mode does not pretend there is a cursor gap");
});


test("A16 a folded run keeps the server's count across a page seam with a hidden event in between: 300 RT + a hidden prompt.sent + one RT is 201, not 202", async () => {
  const b = transcript("run_fold");
  b.clock(T0 + 1000);
  for (let i = 0; i < 300; i += 1) b.add("run.event", { kind: "runtime_activity", status: "process_active" });
  const made = await openedFeed("run_fold", b.events);
  const { feed } = made;
  let vm = activity.buildActivityView(feed.get());
  const initial = vm.rows.find((row) => row.code === "RT");
  assert.ok(initial, "the long run is folded");
  const count = initial.count;
  assert.ok(count > 0);
  assert.equal(feed.pause("scroll"), true);

  // #302 is a control-plane fact (not on the timeline, filtered out); #303 is the next RT event.
  b.clock(T0 + 2000).add("prompt.sent", { prompt: "# hidden\nnot shown" });
  b.add("run.event", { kind: "runtime_activity", status: "process_active" });
  await feed.poll();
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.newCount, 1, "one new visible event");
  assert.equal(vm.newCountExact, true);
  const pendingFolds = feed.get().pendingRows.filter((row) => row.code === "RT");
  assert.equal(pendingFolds.length, 1, "the page seam is one row in the held-back tail, not two");
  assert.equal(pendingFolds[0].count, count + 1, "the hidden event is not counted as runtime activity");
  assert.equal(feed.follow(), true);
  const resumed = activity.buildActivityView(feed.get());
  const folds = resumed.rows.filter((row) => row.code === "RT");
  assert.equal(folds.length, 1);
  assert.equal(folds[0].count, count + 1);
});

test("A16b a transcript without event numbers replaces the newest page each poll: the folded count stays 3 instead of growing to 6 / 9", async () => {
  const events = Array.from({ length: 3 }, (_, i) => ({
    type: "run.event", runId: "run_unseq", agentId: "glm-pro",
    ts: iso(T0 + 1000 + i), kind: "runtime_activity", status: "process_active",
  }));
  const { feed } = await openedFeed("run_unseq", events);
  const count = () => activity.buildActivityView(feed.get()).rows.find((row) => row.code === "RT").count;
  assert.equal(count(), 3);
  await feed.poll();
  assert.equal(count(), 3, "first empty poll does not merge the same page again");
  await feed.poll();
  assert.equal(count(), 3, "second empty poll too");
});


test("A18 Open full on a long command replaces the summary with the fetched text: page 1 is shown, the pager reaches page 2, and a single-page text still has a way back", async () => {
  const long = `npm test -- ${"x".repeat(70_000)}`;
  const b = transcript("run_bigcmd");
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: long, toolCallId: "big-1", exitCode: 0 });
  const made = await openedFeed("run_bigcmd", b.events);
  let vm = activity.buildActivityView(made.feed.get());
  const cmd = vm.rows.find((row) => row.code === "CMD");
  assert.equal(cmd.truncated, true, "the command summary is clipped");
  assert.equal(cmd.part, "command");
  assert.equal(made.feed.openFull(cmd.key), true);
  await settle();
  vm = activity.buildActivityView(made.feed.get());
  const fullRow = vm.rows.find((row) => row.key === cmd.key);
  assert.equal(fullRow.full.state, "ready");
  assert.ok(fullRow.full.totalPages > 1, "the text spans more than one page");
  const page1 = projectWorkerEvent({ runId: "run_bigcmd", events: b.events, env: {}, seq: cmd.seq, part: "command", page: 1 });
  assert.equal(fullRow.full.text, page1.text);

  let { root, actions } = renderActivity(vm);
  const block = byClass(root, "act-full-block")[0];
  assert.ok(block, "the full text is drawn");
  assert.equal(byClass(root, "act-summary").length, 0, "the summary was replaced, not shown beside it");
  assert.equal(byClass(block, "act-full-text")[0].textContent, page1.text);
  assert.match(byClass(block, "act-page")[0].textContent, /^1 \/ \d+$/);

  assert.equal(made.feed.fullPage(cmd.key, 1), true);
  await settle();
  vm = activity.buildActivityView(made.feed.get());
  const page2 = projectWorkerEvent({ runId: "run_bigcmd", events: b.events, env: {}, seq: cmd.seq, part: "command", page: 2 });
  assert.equal(vm.rows.find((row) => row.key === cmd.key).full.text, page2.text);
  ({ root, actions } = renderActivity(vm, "en", recorder(), SUI(), region()));
  assert.match(byClass(root, "act-page")[0].textContent, /^2 \/ \d+$/);

  // A single-page text has the close button too (the pager is not conditional on page count).
  const short = transcript("run_shortcmd");
  short.clock(T0 + 1000).add("run.event", { kind: "command", command: `echo ${"y".repeat(2000)}`, toolCallId: "short-1", exitCode: 0 });
  const shortFeed = await openedFeed("run_shortcmd", short.events);
  const shortRow = activity.buildActivityView(shortFeed.feed.get()).rows.find((row) => row.code === "CMD");
  assert.equal(shortFeed.feed.openFull(shortRow.key), true);
  await settle();
  const single = activity.buildActivityView(shortFeed.feed.get()).rows.find((row) => row.key === shortRow.key);
  assert.equal(single.full.totalPages, 1);
  const singleRender = renderActivity(activity.buildActivityView(shortFeed.feed.get()));
  const close = find(singleRender.root, (node) => node.getAttribute("data-fk") === `act-close-full:${shortRow.key}`)[0];
  assert.ok(close, "a single-page full text can be closed");
  close.click();
  assert.deepEqual(singleRender.actions.calls.pop(), ["closeActivityFull", shortRow.key]);
});

test("A21 hidden events are covered by the page range, not by the displayed rows: 1,600 messages interleaved with hidden command events at the catch-up limit leave no false not-loaded row and count exactly 1,600", async () => {
  const b = transcript("run_hidden");
  b.clock(T0 + 1000);
  say(b, T0 + 1000, "start");
  const made = await openedFeed("run_hidden", b.events);
  const { feed } = made;
  assert.equal(feed.setFilter("messages"), true);
  await settle();
  assert.equal(feed.pause("scroll"), true);
  for (let i = 0; i < 1600; i += 1) {
    b.clock(T0 + 2000 + i * 2).add("run.event", { kind: "command", command: `echo ${i}`, toolCallId: `c${i}` });
    b.clock(T0 + 2001 + i * 2);
    say(b, T0 + 2001 + i * 2, `msg ${i + 1}`);
  }
  await feed.poll();
  const vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.some((row) => row.row === "unloaded"), false, "the hidden RT events are inside the ranges, so there is no hole");
  assert.equal(vm.newCount, 1600, "exactly the visible new messages");
  assert.equal(vm.newCountExact, true);
  assert.equal(feed.follow(), true);
  const shown = activity.buildActivityView(feed.get());
  assert.equal(shown.rows.filter((row) => row.row === "event").length, 1601, "the old message plus 1,600 new ones");
  assert.equal(shown.rows.some((row) => row.row === "unloaded"), false);
});


// =====================================================================
// S) THE EVENT STREAM (batch 144, decision 0131 section 4)
// =====================================================================
//
// The feed reads the stream through an injected fetchStream (the app wires api.js's readStream to
// it; S13 does that through the app, S14 tests readStream itself). The frames are what the server
// sends: the page of projectWorkerActivity after the cursor (ownerDashboardV2Stream.test.js pins
// the server to that), so the rows that arrive here are the server's real ones.

/** A fake event stream: fetchStream answers from here; the test pushes frames into an open stream or ends it. */
function streamHub({ failWith = null } = {}) {
  const calls = [];
  const open = [];
  const hub = {
    calls,
    open,
    failure: failWith,
    fetchStream(query) {
      calls.push(query);
      if (hub.failure !== null) return Promise.resolve({ ok: false, reason: hub.failure });
      return new Promise((resolve) => {
        const attempt = { query, resolve, ended: false };
        open.push(attempt);
        query.signal.addEventListener("abort", () => {
          attempt.ended = true;
          resolve({ ok: false, reason: "aborted" });
        }, { once: true });
      });
    },
    /** One frame from the server into open stream number `at`. */
    frame(at, event, data, id = `k${at}`) { open[at].query.onFrame({ id, event, data }); },
    end(at, result = { ok: true, done: true }) {
      const attempt = open[at];
      if (attempt.ended) return;
      attempt.ended = true;
      attempt.resolve(result);
    },
  };
  return hub;
}

/** A feed over one run whose transcript `eventsOf()` may grow, reading the stream through `hub`. */
function streamFeed(hub, runId, eventsOf) {
  const pages = [];
  const feed = activity.createActivityFeed({
    fetchPage: async (query) => { pages.push(query); return { ok: true, body: pageOf(runId, eventsOf(), query) }; },
    fetchFull: async () => ({ ok: false, reason: "notFound" }),
    fetchStream: hub.fetchStream,
  });
  return { feed, pages };
}
const statusText = (vm, lang = "en") => byClass(renderActivity(vm, lang, recorder(), SUI(), region()).root, "act-status")[0]?.textContent ?? null;

test("S1 the stream goes Live on its first frame: the first page starts it with runId, filter, afterSeq = the last seq received and a cancellable signal; frames take the same merge path; nothing is polled while Live; both languages say Live", async () => {
  const b = liveTranscript();
  let events = b.events;
  const hub = streamHub();
  const { feed, pages } = streamFeed(hub, "run_live", () => events);
  feed.open("run_live");
  await settle();
  assert.equal(hub.calls.length, 1, "the first page starts the stream");
  const query = hub.calls[0];
  const lastSeq = feed.get().lastSeq;
  assert.deepEqual([query.runId, query.filter, query.afterSeq, "cursor" in query, typeof query.onFrame], ["run_live", "all", lastSeq, false, "function"]);
  assert.equal(query.signal.aborted, false, "the feed hands out a signal it can cancel");
  let vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.freshness, { kind: "polling", sinceMs: null }, "not Live before the first frame");

  // The server's first frame: the page after the position it was asked for (no new row here).
  hub.frame(0, "rows", pageOf("run_live", events, { afterSeq: lastSeq }));
  vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.freshness, { kind: "live", sinceMs: null });
  // A feed that is simply live says NOTHING in the detail (the top bar says Live): no status word, no row for it.
  assert.equal(statusText(vm), null);
  assert.equal(statusText(vm, "zh"), null);
  const liveBar = renderActivity(vm).root;
  assert.ok(!liveBar.textContent.includes("Live"), "no 'Live' anywhere in the tab");
  assert.equal(byClass(liveBar, "act-notes").length, 0, "and no notes block either");

  // A new event arrives through the stream: appended by the same merge path, and no poll is made.
  const before = vm.rows.map((row) => row.key);
  say(b, T0 + 3000, "second line");
  events = b.events;
  hub.frame(0, "rows", pageOf("run_live", events, { afterSeq: lastSeq }));
  vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => row.key), [...before, "event:4"], "exactly one new row, after the ones already shown");
  assert.equal(vm.newCount, 0, "following applies it at once");
  assert.equal(feed.get().lastSeq, 4, "the seq cursor moved with the frame");
  const asked = pages.length;
  assert.equal(await feed.poll(), false, "a tick while Live polls nothing");
  assert.equal(pages.length, asked);
  assert.deepEqual(activity.buildActivityView(feed.get()).freshness, { kind: "live", sinceMs: null });
  assert.equal(hub.calls.length, 1, "and does not open a second stream");
});

test("S2 an update frame swaps the row already shown (a command gains its exit code): it adds no row and moves no cursor", async () => {
  const b = transcript("run_cmd");
  b.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-9" });
  b.clock(T0 + 2000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] });
  let events = b.events;
  const hub = streamHub();
  const { feed } = streamFeed(hub, "run_cmd", () => events);
  feed.open("run_cmd");
  await settle();
  hub.frame(0, "rows", pageOf("run_cmd", events, { afterSeq: feed.get().lastSeq }));
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.freshness.kind, "live");
  assert.equal(vm.rows.find((row) => row.code === "CMD").exitCode, null, "no result yet: no exit code is invented");
  const shown = vm.rows.length;
  const cursor = feed.get().lastSeq;

  b.clock(T0 + 3000).add("run.event", { kind: "tool_result", tool: "call-9", output: "1 failing test", isError: true });
  events = b.events;
  const page = projectWorkerActivity({ runId: "run_cmd", events, env: {}, afterSeq: cursor });
  assert.equal(page.updates.length, 1, "the server's page carries the changed command as an update");
  hub.frame(0, "rows", { ...page, updates: [] }, "k1"); // the server's rows frame carries no updates
  hub.frame(0, "update", { runId: "run_cmd", updates: page.updates }, "k1"); // they are their own frame, same cursor
  vm = activity.buildActivityView(feed.get());
  const command = vm.rows.find((row) => row.code === "CMD");
  assert.deepEqual([command.exitCode, command.exitSource], [1, "inferred"], "the same command row, completed in place");
  assert.equal(vm.rows.filter((row) => row.code === "CMD").length, 1, "no second copy of the command");
  assert.equal(vm.rows.length, shown + 1, "only the output row was added");
  assert.equal(feed.get().lastSeq, cursor + 1);
  assert.equal(vm.freshness.kind, "live");
});

test("S3 three stream failures in a row turn the tab back to polling: each poll is followed by one more try, the third failure ends the tries; the 5 s poll keeps asking after its cursor the whole time; coming back to the tab tries again", async () => {
  const b = liveTranscript();
  let events = b.events;
  const hub = streamHub({ failWith: "network" });
  const { feed, pages } = streamFeed(hub, "run_live", () => events);
  feed.open("run_live");
  await settle();
  assert.equal(hub.calls.length, 1, "the first try follows the first page");
  say(b, T0 + 3000, "second line");
  events = b.events;
  assert.equal(await feed.poll(), true);
  assert.equal(hub.calls.length, 2, "the second try follows that poll");
  assert.equal(pages.at(-1).afterSeq, 3, "the poll asks after its own cursor");
  assert.deepEqual(activity.buildActivityView(feed.get()).rows.map((row) => row.key).slice(-1), ["event:4"], "and the event arrived by polling");
  // (A real tick is 5 s after the last: the failed try is long over. A try still on the wire would keep the tick quiet.)
  await settle();
  await feed.poll();
  assert.equal(hub.calls.length, 3, "the third try");
  await settle();
  await feed.poll();
  await settle();
  await feed.poll();
  assert.equal(hub.calls.length, 3, "three in a row: no more tries");
  assert.equal(pages.filter((query) => Number.isInteger(query.afterSeq)).length, 4, "the 5 s poll went on the whole time, once per tick");
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.freshness.kind, "polling");
  assert.equal(statusText(vm), "Refreshing every 5s");

  feed.setVisible(false);
  assert.equal(feed.setVisible(true), true, "coming back to the tab restarts the stream");
  await settle();
  assert.equal(hub.calls.length, 4, "a fresh try, with no cursor");
  assert.equal("cursor" in hub.calls[3], false);

  // Giving up is per worker too: another worker opens, and its stream is tried again.
  const hub2 = streamHub({ failWith: "network" });
  const second = activity.createActivityFeed({
    fetchPage: async (query) => ({ ok: true, body: pageOf(query.runId, liveTranscript(query.runId).events, query) }),
    fetchFull: async () => ({ ok: false, reason: "notFound" }),
    fetchStream: hub2.fetchStream,
  });
  second.open("run_other");
  await settle();
  for (let i = 0; i < 4; i += 1) await second.poll();
  assert.deepEqual([hub2.calls.length, hub2.calls.every((call) => call.runId === "run_other")], [3, true], "run_other: three tries, then polling only");
  second.open("run_live");
  await settle();
  assert.deepEqual([hub2.calls.length, hub2.calls[3].runId, "cursor" in hub2.calls[3]], [4, "run_live", false], "switching the worker tries the stream again, for the new one and with no cursor");
});

test("S4 a read timeout is a failed try like any other; a rejected token (401) is not counted and is not retried until the tab comes back", async () => {
  for (const reason of ["timeout", "server", "notFound"]) {
    const hub = streamHub({ failWith: reason });
    const { feed } = streamFeed(hub, "run_live", () => liveTranscript().events);
    feed.open("run_live");
    await settle();
    for (let i = 0; i < 4; i += 1) await feed.poll();
    assert.equal(hub.calls.length, 3, `${reason} counts: three tries, then polling only`);
  }
  const hub = streamHub({ failWith: "unauthorized" });
  const { feed } = streamFeed(hub, "run_live", () => liveTranscript().events);
  feed.open("run_live");
  await settle();
  for (let i = 0; i < 4; i += 1) await feed.poll();
  assert.equal(hub.calls.length, 1, "401 is not a dropped stream: it is not retried on every tick");
  feed.setVisible(false);
  feed.setVisible(true);
  await settle();
  assert.equal(hub.calls.length, 2, "but the tab coming back tries once more");
});

test("S6 A -> B -> A: switching the worker cancels the old stream; a late frame of the old A, of B, or of another run never lands on the current one", async () => {
  const hub = streamHub();
  const a = liveTranscript("run_a").events;
  // The same run A, one message later: what a late or a current frame of A could carry.
  const aLater = [...a, { type: "run.event", runId: "run_a", agentId: "glm-pro", seq: 4, ts: iso(T0 + 20_000), kind: "message", role: "assistant", parts: [{ type: "text", text: "late A row" }] }];
  const bEvents = liveTranscript("run_b").events;
  const bLater = [...bEvents, { type: "run.event", runId: "run_b", agentId: "glm-pro", seq: 4, ts: iso(T0 + 20_000), kind: "message", role: "assistant", parts: [{ type: "text", text: "late B row" }] }];
  const feed = activity.createActivityFeed({
    fetchPage: async (query) => ({ ok: true, body: pageOf(query.runId, query.runId === "run_a" ? a : bEvents, query) }),
    fetchFull: async () => ({ ok: false, reason: "notFound" }),
    fetchStream: hub.fetchStream,
  });
  feed.open("run_a");
  await settle();
  assert.equal(hub.calls[0].runId, "run_a");
  hub.frame(0, "rows", pageOf("run_a", a, { afterSeq: feed.get().lastSeq }));
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "live");

  feed.open("run_b");
  await settle();
  assert.equal(hub.calls[0].signal.aborted, true, "A's stream was cancelled when B opened");
  assert.equal(hub.calls[1].runId, "run_b");
  hub.frame(1, "rows", pageOf("run_b", bEvents, { afterSeq: feed.get().lastSeq }));

  feed.open("run_a");
  await settle();
  assert.equal(hub.calls[1].signal.aborted, true, "B's stream was cancelled when A opened again");
  assert.equal(hub.calls[2].runId, "run_a", "a third selection opens a third stream");
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "polling", "not Live until the new stream's first frame");
  assert.equal(activity.buildActivityView(feed.get()).rows.find((row) => row.code === "MSG").summary, "first line", "the fresh A page, not B's");

  // Late frames: the FIRST A stream (its own run, but a past attempt), B's stream, and a frame of another run on the current stream.
  const shown = activity.buildActivityView(feed.get()).rows.map((row) => row.key);
  hub.frame(0, "rows", pageOf("run_a", aLater, { afterSeq: 3 })); // the first A stream: its own run, but a past attempt
  hub.frame(1, "rows", pageOf("run_b", bLater, { afterSeq: 3 })); // B's stream
  hub.frame(2, "rows", pageOf("run_b", bLater, { afterSeq: 3 })); // the current A stream, but a frame of another run
  let vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => row.key), shown, "none of them lands on A");
  assert.equal(vm.freshness.kind, "polling");

  hub.frame(2, "rows", pageOf("run_a", aLater, { afterSeq: 3 }));
  vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => row.key).slice(-1), ["event:4"], "the current A stream's own frame does");
  assert.equal(vm.freshness.kind, "live");
});

test("S7 paused: the stream keeps arriving, but nothing is drawn and the count of new events grows; resume applies what waited", async () => {
  const b = liveTranscript();
  let events = b.events;
  const hub = streamHub();
  const { feed } = streamFeed(hub, "run_live", () => events);
  feed.open("run_live");
  await settle();
  const lastSeq = feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_live", events, { afterSeq: lastSeq }));
  const shown = activity.buildActivityView(feed.get()).rows.length;
  assert.equal(feed.pause("selection"), true);
  say(b, T0 + 3000, "held back 1");
  events = b.events;
  hub.frame(0, "rows", pageOf("run_live", events, { afterSeq: lastSeq }));
  say(b, T0 + 4000, "held back 2");
  events = b.events;
  hub.frame(0, "rows", pageOf("run_live", events, { afterSeq: 4 }));
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.length, shown, "while paused the stream does not move");
  assert.equal(vm.newCount, 2, "both events are counted");
  assert.equal(feed.get().lastSeq, 5, "and the cursor still moves on");
  assert.equal(vm.freshness.kind, "live");
  assert.equal(feed.follow(), true);
  vm = activity.buildActivityView(feed.get());
  assert.equal(vm.rows.length, shown + 2, "resume applies everything that waited");
  assert.equal(vm.newCount, 0);
});

test("S8 end: the run's last rows arrive, then the end frame ends the stream for good — the tab stays with how many events the run has and never reconnects", async () => {
  const b = liveTranscript("run_done");
  let events = b.events;
  const hub = streamHub();
  const { feed } = streamFeed(hub, "run_done", () => events);
  feed.open("run_done");
  await settle();
  const lastSeq = feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_done", events, { afterSeq: lastSeq }));
  b.clock(T0 + 3000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "last words" }] });
  b.clock(T0 + 4000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  events = b.events;
  hub.frame(0, "rows", pageOf("run_done", events, { afterSeq: lastSeq }), "k9");
  hub.frame(0, "end", { runId: "run_done", state: "completed", terminal: true, total: events.length }, "k9");
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.terminal, true);
  assert.deepEqual(vm.freshness, { kind: "ended", sinceMs: null });
  assert.equal(vm.total, events.length, "the count is the run's own event total, as the end frame gives it");
  assert.equal(statusText(vm), `Ended · ${events.length} events`);
  assert.equal(statusText(vm, "zh"), `已结束，共 ${events.length} 条`);
  assert.equal(hub.calls[0].signal.aborted, true, "the stream is let go");
  assert.equal(await feed.poll(), false, "no more polling");
  feed.setVisible(false);
  feed.setVisible(true);
  await settle();
  assert.equal(hub.calls.length, 1, "and no reconnect");
});

test("S9 reset: the cursor is no good any more — the feed takes a fresh newest page in its place, then reconnects without a cursor; paused, only the held-back copy is replaced", async () => {
  const b = liveTranscript("run_reset");
  let events = b.events;
  const hub = streamHub();
  const { feed, pages } = streamFeed(hub, "run_reset", () => events);
  feed.open("run_reset");
  await settle();
  const lastSeq = feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_reset", events, { afterSeq: lastSeq }), "k5");
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "live");
  // The transcript is replaced by a different, longer one.
  const fresh = transcript("run_reset");
  fresh.clock(T0 + 1000);
  say(fresh, T0 + 1000, "the replacement file, row one");
  say(fresh, T0 + 2000, "the replacement file, row two");
  events = fresh.events;
  const asked = pages.length;
  hub.frame(0, "reset", { runId: "run_reset", reason: "changed" });
  await settle();
  assert.equal(pages.length, asked + 1, "a new newest page was asked for");
  assert.equal("afterSeq" in pages.at(-1), false, "a snapshot, not a page after a cursor");
  let vm = activity.buildActivityView(feed.get());
  assert.deepEqual(vm.rows.map((row) => row.summary), ["the replacement file, row one", "the replacement file, row two"], "the shown table is the fresh page");
  assert.equal(vm.freshness.kind, "polling");
  await feed.poll();
  assert.equal(hub.calls.length, 2, "the stream is opened again");
  assert.deepEqual(["cursor" in hub.calls[1], hub.calls[1].afterSeq], [false, feed.get().lastSeq], "from the new page, with no cursor");

  // Paused: what is on screen stays; what resume will show is the fresh page.
  const second = streamHub();
  let shown = liveTranscript("run_paused_reset").events;
  const other = streamFeed(second, "run_paused_reset", () => shown);
  other.feed.open("run_paused_reset");
  await settle();
  second.frame(0, "rows", pageOf("run_paused_reset", shown, { afterSeq: other.feed.get().lastSeq }));
  other.feed.pause("scroll");
  const visible = activity.buildActivityView(other.feed.get()).rows.map((row) => row.key);
  shown = everyType("run_paused_reset");
  second.frame(0, "reset", { runId: "run_paused_reset", reason: "cursor" });
  await settle();
  vm = activity.buildActivityView(other.feed.get());
  assert.deepEqual(vm.rows.map((row) => row.key), visible, "paused: the visible rows do not move");
  assert.equal(other.feed.get().pendingRows.length, 10, "the held-back copy is the fresh page");
});

test("S10 leaving the Activity tab cancels the stream and coming back reconnects from the last frame's cursor; a hidden tab opens no stream at all", async () => {
  const hub = streamHub();
  const { feed } = streamFeed(hub, "run_live", () => liveTranscript().events);
  feed.setVisible(false);
  feed.open("run_live");
  await settle();
  assert.equal(hub.calls.length, 0, "a hidden tab opens no stream");
  assert.equal(feed.setVisible(true), true);
  await settle();
  assert.equal(hub.calls.length, 1);
  const lastSeq = feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_live", liveTranscript().events, { afterSeq: lastSeq }), "k7");
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "live");
  assert.equal(feed.setVisible(false), true);
  assert.equal(hub.calls[0].signal.aborted, true, "the stream is cancelled with an AbortController");
  let vm = activity.buildActivityView(feed.get());
  assert.equal(vm.freshness.kind, "polling");
  // A frame of the cancelled stream that was already on the wire: dropped — that try is over, even though
  // the run and the epoch are still the same.
  const shown = vm.rows.map((row) => row.key);
  const later = [...liveTranscript("run_live").events, { type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 4, ts: iso(T0 + 4000), kind: "message", role: "assistant", parts: [{ type: "text", text: "too late" }] }];
  hub.frame(0, "rows", pageOf("run_live", later, { afterSeq: 3 }), "k8");
  vm = activity.buildActivityView(feed.get());
  assert.deepEqual([vm.rows.map((row) => row.key), vm.freshness.kind, feed.get().lastSeq], [shown, "polling", 3], "the cancelled stream's late frame never lands");
  assert.equal(feed.setVisible(false), false, "already hidden");
  assert.equal(feed.setVisible(true), true);
  await settle();
  assert.equal(hub.calls.length, 2);
  assert.deepEqual([hub.calls[1].cursor, hub.calls[1].afterSeq], ["k7", lastSeq], "reconnects from the last frame's cursor");
  assert.equal(hub.calls[1].signal.aborted, false);
});

test("S11 a stream that drops hands its last cursor to the next try", async () => {
  const hub = streamHub();
  const { feed } = streamFeed(hub, "run_live", () => liveTranscript().events);
  feed.open("run_live");
  await settle();
  hub.frame(0, "rows", pageOf("run_live", liveTranscript().events, { afterSeq: feed.get().lastSeq }), "k3");
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "live");
  hub.end(0, { ok: false, reason: "network" });
  await settle();
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "polling", "no longer Live");
  await feed.poll();
  assert.equal(hub.calls.length, 2, "the next try follows the poll");
  assert.equal(hub.calls[1].cursor, "k3", "and carries the cursor of the last frame it received");
});

test("S12 reconcile: every twelfth tick re-reads the newest page and swaps the event rows the table already shows (a command whose exit code never arrived), in polling mode and in Live mode alike; it adds no row and never moves the seq cursor past a row the table does not have yet", async () => {
  assert.equal(activity.ACTIVITY_RECONCILE_EVERY_POLLS, 12, "once a minute at the 5 s tick");
  const withResult = () => {
    const b = transcript("run_rec");
    b.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
    b.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-9" });
    b.clock(T0 + 2000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] });
    const before = [...b.events];
    b.clock(T0 + 3000).add("run.event", { kind: "tool_result", tool: "call-9", output: "1 failing test", isError: true });
    return { before, after: b.events };
  };
  /**
   * A feed whose pages after a cursor bring their rows but never an update (as if the update were dropped by
   * a full page); only a newest page — served from whatever `transcriptOf()` holds at that moment — carries
   * the exit code.
   */
  const wired = (hub, transcriptOf) => {
    const snapshots = [];
    const increments = [];
    const feed = activity.createActivityFeed({
      fetchPage: async (query) => {
        (Number.isInteger(query.afterSeq) ? increments : snapshots).push(query);
        const full = pageOf("run_rec", transcriptOf(), query);
        return { ok: true, body: Number.isInteger(query.afterSeq) ? { ...full, updates: [] } : full };
      },
      fetchFull: async () => ({ ok: false, reason: "notFound" }),
      fetchStream: hub.fetchStream,
    });
    return { feed, snapshots, increments };
  };
  const commandOf = (feed) => activity.buildActivityView(feed.get()).rows.find((row) => row.code === "CMD");
  const codesOf = (feed) => feed.get().rows.map((row) => row.code);
  const events = withResult();

  // Shape 1 — the result row already arrived (its update was dropped): the reconcile swaps the exit code in.
  let servedEarly = events.before;
  const polling = wired(streamHub({ failWith: "network" }), () => servedEarly);
  polling.feed.open("run_rec");
  await settle();
  assert.equal(commandOf(polling.feed).exitCode, null, "the first page was read before the result existed");
  servedEarly = events.after; // the result lands after the first page was read
  await polling.feed.poll(); // the result row arrives, but its update was dropped
  await settle(); // (the failed stream try is over before the next 5 s tick)
  const shown = activity.buildActivityView(polling.feed.get()).rows.length;
  const lastSeq = polling.feed.get().lastSeq;
  assert.deepEqual([shown, commandOf(polling.feed).exitCode], [3, null]);
  for (let tick = 2; tick <= 11; tick += 1) {
    await polling.feed.poll();
    await settle();
  }
  assert.deepEqual([polling.snapshots.length, commandOf(polling.feed).exitCode], [1, null], "eleven ticks: no snapshot yet, the row still lacks its exit code");
  await polling.feed.poll();
  assert.deepEqual([polling.snapshots.length, polling.increments.length, commandOf(polling.feed).exitCode], [2, 11, 1], "the twelfth tick re-read the newest page (instead of a page after the cursor) and the row caught up");
  assert.equal(polling.increments.filter((query) => "beforeSeq" in query).length, 0, "no catch-up paging: the transcript did not grow");
  assert.deepEqual(
    [activity.buildActivityView(polling.feed.get()).rows.length, polling.feed.get().lastSeq],
    [shown, lastSeq],
    "the reconcile adds no row and moves no cursor",
  );

  // Shape 2 (polling) — the transcript grows right before the reconcile tick, so the newest page holds a row the
  // table does not have yet. The reconcile still only swaps what the table shows: that row is not added, and
  // the cursor is not moved past it (it would never arrive then). The next page after the cursor brings it.
  let served = events.before;
  const late = wired(streamHub({ failWith: "network" }), () => served);
  late.feed.open("run_rec");
  await settle();
  for (let tick = 1; tick <= 11; tick += 1) {
    await late.feed.poll();
    await settle();
  }
  assert.deepEqual([codesOf(late.feed), late.feed.get().lastSeq, commandOf(late.feed).exitCode], [["CMD", "MSG"], 4, null]);
  served = events.after; // the result lands between the eleventh tick and the twelfth
  await late.feed.poll(); // the twelfth tick: the reconcile
  assert.deepEqual(
    [late.snapshots.length, codesOf(late.feed), late.feed.get().lastSeq, commandOf(late.feed).exitCode],
    [2, ["CMD", "MSG"], 4, 1],
    "the newest page had the result row and the exit code: only the shown command row was swapped, no row was added and the cursor stayed",
  );
  await late.feed.poll(); // the thirteenth tick: a page after the cursor
  assert.deepEqual([codesOf(late.feed), late.feed.get().lastSeq], [["CMD", "MSG", "OUT"], 5], "the result row arrives the normal way, after a cursor that was left alone");

  // Live mode — the same tick and the same reconcile for both shapes; the other ticks read nothing at all.
  let servedLive = events.before;
  const liveHub = streamHub();
  const live = wired(liveHub, () => servedLive);
  live.feed.open("run_rec");
  await settle();
  servedLive = events.after; // the result lands after the first page was read
  liveHub.frame(0, "rows", { ...projectWorkerActivity({ runId: "run_rec", events: servedLive, env: {}, afterSeq: live.feed.get().lastSeq }), updates: [] });
  assert.equal(commandOf(live.feed).exitCode, null, "the stream brought the result row without its update");
  for (let tick = 1; tick <= 11; tick += 1) await live.feed.poll();
  assert.deepEqual([live.snapshots.length, live.increments.length, commandOf(live.feed).exitCode], [1, 0, null], "while Live the other ticks read nothing at all (the one newest page is the first page)");
  await live.feed.poll();
  assert.deepEqual([live.snapshots.length, live.increments.length, commandOf(live.feed).exitCode], [2, 0, 1]);
  assert.equal(activity.buildActivityView(live.feed.get()).freshness.kind, "live", "still Live");

  let servedLive2 = events.before;
  const liveHub2 = streamHub();
  const live2 = wired(liveHub2, () => servedLive2);
  live2.feed.open("run_rec");
  await settle();
  liveHub2.frame(0, "rows", { ...projectWorkerActivity({ runId: "run_rec", events: servedLive2, env: {}, afterSeq: live2.feed.get().lastSeq }), updates: [] });
  assert.equal(activity.buildActivityView(live2.feed.get()).freshness.kind, "live");
  for (let tick = 1; tick <= 11; tick += 1) await live2.feed.poll();
  servedLive2 = events.after;
  await live2.feed.poll(); // the twelfth tick: the reconcile
  assert.deepEqual(
    [live2.snapshots.length, codesOf(live2.feed), live2.feed.get().lastSeq, commandOf(live2.feed).exitCode],
    [2, ["CMD", "MSG"], 4, 1],
    "Live: the newest page had the result row — nothing added, the cursor stayed, the shown command row caught up",
  );
  // The stream's own page after the cursor then brings the result row.
  liveHub2.frame(0, "rows", { ...projectWorkerActivity({ runId: "run_rec", events: servedLive2, env: {}, afterSeq: 4 }), updates: [] });
  assert.deepEqual(
    [codesOf(live2.feed), live2.feed.get().lastSeq, activity.buildActivityView(live2.feed.get()).freshness.kind],
    [["CMD", "MSG", "OUT"], 5, "live"],
  );
});

// ===== batch 144, fix 1: where the stream and the poll meet =====

/**
 * A feed whose page requests can be held or failed. The answer of a held request is the transcript AS IT WAS
 * WHEN IT WAS ASKED (a real server answers from the file at request time); it is delivered when released.
 */
function gatedFeed(hub, runId, eventsOf) {
  const pages = [];
  const held = [];
  const heldFull = [];
  const gate = { hold: () => false, fail: false, holdFull: false };
  const feed = activity.createActivityFeed({
    fetchPage: (query) => {
      pages.push(query);
      if (gate.fail) {
        gate.fail = false;
        return Promise.resolve({ ok: false, reason: "network" });
      }
      const answer = { ok: true, body: pageOf(runId, eventsOf(), query) };
      if (!gate.hold(query)) return Promise.resolve(answer);
      return new Promise((resolve) => held.push({ query, release: () => resolve(answer) }));
    },
    fetchFull: (query) => {
      const body = projectWorkerEvent({ runId, events: eventsOf(), env: {}, ...query });
      const answer = body === null ? { ok: false, reason: "notFound" } : { ok: true, body };
      if (!gate.holdFull) return Promise.resolve(answer);
      return new Promise((resolve) => heldFull.push({ query, release: () => resolve(answer) }));
    },
    fetchStream: hub.fetchStream,
  });
  return { feed, pages, held, heldFull, gate };
}

const runtimeRow = (b) => b.add("run.event", { kind: "runtime_activity", status: "process_active" });
/** run.started (#1, not on the timeline) and two runtime events (#2, #3): one folded row of two. */
function foldTranscript(runId) {
  const b = transcript(runId);
  b.clock(T0 + 1000);
  runtimeRow(b);
  runtimeRow(b);
  return b;
}
const foldsOf = (feed) => feed.get().rows.filter((row) => row.row === "fold").map((row) => [row.fromSeq, row.toSeq, row.count]);

test("S15 the stream request is out and its first frame has not come: the tick reads nothing after the cursor — the same runtime events reach the page by one path only, so a folded row's count is never added twice", async () => {
  // (a) Opus: the request is on the wire, the poll comes first, the first frame second.
  const b = foldTranscript("run_fold");
  let events = b.events;
  const hub = streamHub();
  const { feed, pages } = streamFeed(hub, "run_fold", () => events);
  feed.open("run_fold");
  await settle();
  assert.deepEqual([hub.calls.length, foldsOf(feed)], [1, [[2, 3, 2]]]);
  runtimeRow(b);
  runtimeRow(b);
  events = b.events; // #4 and #5
  const asked = pages.length;
  assert.equal(await feed.poll(), false, "the stream is on its way: the tick has nothing to ask");
  assert.equal(pages.length, asked, "no page after the cursor was fetched");
  hub.frame(0, "rows", pageOf("run_fold", events, { afterSeq: 3 }));
  assert.deepEqual(foldsOf(feed), [[2, 5, 4]], "four runtime events, folded once — not six");
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "live");
});

test("S15b the other order: the tab comes back while a poll is on its way, or while the first page is still loading — no stream opens until it is done, and the rows still arrive by one path only", async () => {
  const c = foldTranscript("run_fold2");
  let eventsC = c.events;
  const hubC = streamHub();
  const gated = gatedFeed(hubC, "run_fold2", () => eventsC);
  gated.feed.setVisible(false);
  gated.feed.open("run_fold2");
  await settle();
  assert.equal(hubC.calls.length, 0, "a hidden tab opens no stream");
  runtimeRow(c);
  runtimeRow(c);
  eventsC = c.events;
  gated.gate.hold = (query) => Number.isInteger(query.afterSeq);
  const polled = gated.feed.poll();
  await settle();
  assert.equal(gated.held.length, 1, "the poll's page is on its way");
  gated.feed.setVisible(true);
  await settle();
  assert.equal(hubC.calls.length, 0, "no stream while a poll is in flight");
  gated.held[0].release();
  await polled;
  await settle();
  assert.deepEqual([hubC.calls.length, foldsOf(gated.feed)], [1, [[2, 5, 4]]], "the poll carried the rows, then the stream opened");
  assert.equal(hubC.calls[0].afterSeq, 5, "from the cursor the poll reached");
  hubC.frame(0, "rows", pageOf("run_fold2", eventsC, { afterSeq: 5 }));
  assert.deepEqual(foldsOf(gated.feed), [[2, 5, 4]]);

  // (c) the first page itself is still loading: no stream until it is in hand.
  const hubD = streamHub();
  const loading = gatedFeed(hubD, "run_fold3", () => foldTranscript("run_fold3").events);
  loading.gate.hold = () => true;
  loading.feed.open("run_fold3");
  await settle();
  loading.feed.setVisible(false);
  loading.feed.setVisible(true);
  await settle();
  assert.equal(hubD.calls.length, 0, "a first load in flight opens no stream");
  loading.held[0].release();
  await settle();
  assert.equal(hubD.calls.length, 1, "the first page is in: now the stream opens");
});

test("S16 safety net: a stream frame whose range does not start after the cursor (range.fromSeq <= lastSeq) is never merged — the stream is let go for the poll, the next try starts from the new cursor, and such frames count as failed tries", async () => {
  const b = foldTranscript("run_overlap");
  let events = b.events;
  const hub = streamHub();
  const { feed, pages } = streamFeed(hub, "run_overlap", () => events);
  feed.open("run_overlap");
  await settle();
  runtimeRow(b);
  runtimeRow(b);
  events = b.events;
  const frame = pageOf("run_overlap", events, { afterSeq: 3 }); // #4–#5
  hub.frame(0, "rows", frame, "k1");
  assert.deepEqual([foldsOf(feed), feed.get().lastSeq], [[[2, 5, 4]], 5]);
  hub.frame(0, "rows", frame, "k2"); // the same page again: it starts at #4, the cursor is already at #5
  assert.deepEqual([foldsOf(feed), feed.get().lastSeq], [[[2, 5, 4]], 5], "not merged: the count stays four");
  assert.equal(hub.calls[0].signal.aborted, true, "the stream was let go");
  assert.equal(activity.buildActivityView(feed.get()).freshness.kind, "polling");
  assert.equal(await feed.poll(), true, "the poll carries on");
  assert.equal(pages.at(-1).afterSeq, 5);
  assert.deepEqual([hub.calls.length, hub.calls[1].afterSeq, hub.calls[1].cursor], [2, 5, "k1"], "and the next try starts from the new cursor, with the last good frame's id");
  // Frames of this kind are failed tries: three in a row and the tab stays with the poll.
  hub.frame(1, "rows", frame, "k3");
  await feed.poll();
  assert.equal(hub.calls.length, 3);
  hub.frame(2, "rows", frame, "k4");
  await feed.poll();
  await feed.poll();
  assert.equal(hub.calls.length, 3, "given up after three");
});

/** The transcript of run_r after it was replaced by a different file. */
function replacedTranscript() {
  const fresh = transcript("run_r");
  fresh.clock(T0 + 1000);
  say(fresh, T0 + 1000, "replacement one");
  say(fresh, T0 + 2000, "replacement two");
  return fresh.events;
}
const summariesOf = (feed) => feed.get().rows.map((row) => row.summary);

test("S17 reset makes the answers asked before it void (a): the reconcile page of the OLD file, read at the twelfth tick, arrives after the snapshot and never lands on the replaced table", async () => {
  const replaced = replacedTranscript;
  const summaries = summariesOf;
  let events = liveTranscript("run_r").events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_r", () => events);
  g.feed.open("run_r");
  await settle();
  hub.frame(0, "rows", pageOf("run_r", events, { afterSeq: g.feed.get().lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  g.gate.hold = (query) => !Number.isInteger(query.afterSeq);
  const reconcile = g.feed.poll();
  await settle();
  assert.equal(g.held.length, 1, "the reconcile page of the old file is on its way");
  events = replaced();
  hub.frame(0, "reset", { runId: "run_r", reason: "changed" });
  await settle();
  assert.equal(g.held.length, 2, "the reset asked its own snapshot");
  g.held[1].release();
  await settle();
  assert.deepEqual(summaries(g.feed), ["replacement one", "replacement two"], "the fresh page replaced the table");
  g.held[0].release(); // the old file's page arrives late
  await reconcile;
  await settle();
  assert.deepEqual([summaries(g.feed), g.feed.get().lastSeq], [["replacement one", "replacement two"], 3], "the late answer of the old file never lands");
});

test("S17b reset makes the answers asked before it void (b): an older page of the OLD file, asked before the reset, arrives after the snapshot and is not put above the new table", async () => {
  const replaced = replacedTranscript;
  const summaries = summariesOf;
  let events;
  const long = transcript("run_r");
  long.clock(T0 + 1000);
  for (let i = 1; i <= 450; i += 1) say(long, T0 + 1000 + i, `old message ${i}`);
  events = long.events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_r", () => events);
  g.feed.open("run_r");
  await settle();
  hub.frame(0, "rows", pageOf("run_r", events, { afterSeq: g.feed.get().lastSeq }));
  assert.equal(g.feed.canLoadOlder(), true);
  g.gate.hold = () => true;
  assert.equal(g.feed.loadOlder(), true);
  await settle();
  events = replaced();
  hub.frame(0, "reset", { runId: "run_r", reason: "changed" });
  await settle();
  assert.equal(g.held.length, 2);
  g.held[1].release();
  await settle();
  g.held[0].release(); // the older page of the OLD file
  await settle();
  assert.deepEqual(summaries(g.feed), ["replacement one", "replacement two"], "the old file's older page is not put above the new table");
  assert.equal(g.feed.canLoadOlder(), false, "and 'older' is the new table's own answer");
  assert.equal(g.feed.loadOlder(), false);
});

test("S17c reset makes the answers asked before it void (c): the snapshot is held — no poll, no new stream, the old stream's late frame is dropped; once it is back the stream opens from it and its first rows stay on the table", async () => {
  const replaced = replacedTranscript;
  const summaries = summariesOf;
  let events = liveTranscript("run_r").events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_r", () => events);
  g.feed.open("run_r");
  await settle();
  hub.frame(0, "rows", pageOf("run_r", events, { afterSeq: g.feed.get().lastSeq }), "k1");
  g.gate.hold = () => true;
  events = replaced();
  hub.frame(0, "reset", { runId: "run_r", reason: "cursor" });
  await settle();
  assert.equal(g.held.length, 1, "the snapshot is on its way");
  const asked = g.pages.length;
  const ticked = g.feed.poll();
  await settle();
  assert.equal(g.pages.length, asked, "no poll: nothing is asked while the snapshot is on its way");
  assert.equal(await ticked, false);
  g.feed.setVisible(false);
  g.feed.setVisible(true);
  await settle();
  assert.equal(hub.calls.length, 1, "no new stream");
  const before = summaries(g.feed);
  const oldLater = [...liveTranscript("run_r").events, { type: "run.event", runId: "run_r", agentId: "glm-pro", seq: 4, ts: iso(T0 + 8000), kind: "message", role: "assistant", parts: [{ type: "text", text: "late row of the old stream" }] }];
  hub.frame(0, "rows", pageOf("run_r", oldLater, { afterSeq: 3 }), "k2"); // the old stream's late frame
  assert.deepEqual(summaries(g.feed), before, "is dropped: it belongs to a stream that was let go");
  g.held[0].release();
  await settle();
  assert.deepEqual(summaries(g.feed), ["replacement one", "replacement two"]);
  assert.deepEqual([hub.calls.length, hub.calls[1].afterSeq, "cursor" in hub.calls[1]], [2, 3, false], "the snapshot is in: the stream opens from it, with no cursor");
  const more = [...events, { type: "run.event", runId: "run_r", agentId: "glm-pro", seq: 4, ts: iso(T0 + 9000), kind: "message", role: "assistant", parts: [{ type: "text", text: "from the new stream" }] }];
  hub.frame(1, "rows", pageOf("run_r", more, { afterSeq: 3 }), "n1");
  assert.deepEqual([summaries(g.feed).at(-1), g.feed.get().lastSeq], ["from the new stream", 4], "the new stream's row is on the table, and nothing older overwrote it");
});

test("S17d reset makes the answers asked before it void (d): the snapshot FAILED — the old cursor is no good either, so the next tick asks for a snapshot again, never for a page after the old file's cursor", async () => {
  const replaced = replacedTranscript;
  const summaries = summariesOf;
  let events = liveTranscript("run_r").events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_r", () => events);
  g.feed.open("run_r");
  await settle();
  hub.frame(0, "rows", pageOf("run_r", events, { afterSeq: g.feed.get().lastSeq }));
  events = replaced();
  g.gate.fail = true;
  hub.frame(0, "reset", { runId: "run_r", reason: "changed" });
  await settle();
  assert.deepEqual([g.feed.get().problem, hub.calls.length], ["network", 1], "failed: stale, and still no stream");
  assert.equal(await g.feed.poll(), true);
  assert.equal("afterSeq" in g.pages.at(-1), false, "the retry is a snapshot — never a page after the old file's cursor");
  assert.deepEqual([summaries(g.feed), g.feed.get().problem, hub.calls.length], [["replacement one", "replacement two"], null, 2], "recovered, and the stream is back");
});

test("S18 paused, an update frame leaves the picture alone: it changes only the copy that resume will show (made from the shown rows when none is held yet); following, it changes the shown table", async () => {
  const b = transcript("run_upd");
  b.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-9" });
  b.clock(T0 + 2000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] });
  let events = b.events;
  const hub = streamHub();
  const { feed } = streamFeed(hub, "run_upd", () => events);
  feed.open("run_upd");
  await settle();
  const cursor = feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_upd", events, { afterSeq: cursor }), "k1");
  const command = () => feed.get().rows.find((row) => row.code === "CMD");
  const held = () => feed.get().pendingRows?.find((row) => row.code === "CMD");
  b.clock(T0 + 3000).add("run.event", { kind: "tool_result", tool: "call-9", output: "1 failing test", isError: true });
  events = b.events;
  const page = projectWorkerActivity({ runId: "run_upd", events, env: {}, afterSeq: cursor });
  assert.equal(page.updates.length, 1);

  // Paused, nothing held yet: the shown row stays as it is.
  assert.equal(feed.pause("selection"), true);
  const shownRows = feed.get().rows;
  hub.frame(0, "update", { runId: "run_upd", updates: page.updates }, "k1");
  assert.equal(feed.get().rows, shownRows, "the visible table is the very same one");
  assert.equal(command().exitCode, null, "the visible command row did not move");
  assert.deepEqual([held().exitCode, feed.get().newCount], [1, 0], "the exit code waits for resume; it is not a new event");
  // Then the page's rows: held back too, counted.
  hub.frame(0, "rows", { ...page, updates: [] }, "k2");
  assert.deepEqual([feed.get().rows === shownRows, feed.get().newCount, command().exitCode], [true, 1, null]);
  assert.equal(feed.follow(), true);
  assert.deepEqual([command().exitCode, command().exitSource, feed.get().rows.filter((row) => row.code === "OUT").length], [1, "inferred", 1], "resume shows the exit code and the new row");

  // Following: the update frame changes the shown table at once.
  const c = transcript("run_upd2");
  c.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  c.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-1" });
  let eventsC = c.events;
  const hub2 = streamHub();
  const second = streamFeed(hub2, "run_upd2", () => eventsC);
  second.feed.open("run_upd2");
  await settle();
  const cursor2 = second.feed.get().lastSeq;
  hub2.frame(0, "rows", pageOf("run_upd2", eventsC, { afterSeq: cursor2 }));
  c.clock(T0 + 3000).add("run.event", { kind: "tool_result", tool: "call-1", output: "ok", isError: false });
  eventsC = c.events;
  hub2.frame(0, "update", { runId: "run_upd2", updates: projectWorkerActivity({ runId: "run_upd2", events: eventsC, env: {}, afterSeq: cursor2 }).updates });
  assert.equal(second.feed.get().rows.find((row) => row.code === "CMD").exitCode, 0, "following: the shown row changed");
  assert.equal(second.feed.get().pendingRows, null);
});

test("S19 a rows frame with terminal:true only says the run is over — the stream still owes its end frame: when it drops first, the page asks once more after its cursor, takes the rows written after the terminal event, and only then stops", async () => {
  const b = liveTranscript("run_done2");
  let events = b.events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_done2", () => events);
  g.feed.open("run_done2");
  await settle();
  const lastSeq = g.feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_done2", events, { afterSeq: lastSeq }));
  b.clock(T0 + 4000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  events = b.events;
  hub.frame(0, "rows", pageOf("run_done2", events, { afterSeq: lastSeq }), "k9");
  assert.equal(activity.buildActivityView(g.feed.get()).terminal, true);
  const cursor = g.feed.get().lastSeq;
  // The line written right behind the terminal event; the stream drops before it can say `end`.
  b.clock(T0 + 5000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "settled after the terminal event" }] });
  events = b.events;
  g.gate.fail = true; // the first catch-up fails: it is tried again on the next tick
  hub.end(0, { ok: false, reason: "network" });
  await settle();
  const after = () => g.pages.filter((query) => Number.isInteger(query.afterSeq));
  assert.equal(after().at(-1)?.afterSeq, cursor, "the page asked after its cursor, at once");
  assert.equal(g.feed.get().rows.some((row) => row.summary === "settled after the terminal event"), false, "that read failed");
  assert.equal(await g.feed.poll(), true, "the next tick asks again");
  assert.equal(g.feed.get().rows.at(-1).summary, "settled after the terminal event", "the row behind the terminal event is on the table");
  assert.equal(g.feed.get().terminal, true);
  const asked = g.pages.length;
  assert.equal(await g.feed.poll(), false, "and then it stops");
  assert.equal(g.pages.length, asked);
  g.feed.setVisible(false);
  g.feed.setVisible(true);
  await settle();
  assert.equal(hub.calls.length, 1, "no reconnect either");

  // The normal ending is unchanged: the end frame closes it, no catch-up is asked.
  const done = liveTranscript("run_done3");
  const hub2 = streamHub();
  const second = gatedFeed(hub2, "run_done3", () => done.events);
  second.feed.open("run_done3");
  await settle();
  const seq = second.feed.get().lastSeq;
  done.clock(T0 + 4000).add("run.completed", {});
  done.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  hub2.frame(0, "rows", pageOf("run_done3", done.events, { afterSeq: seq }), "k5");
  hub2.frame(0, "end", { runId: "run_done3", state: "completed", terminal: true, total: done.events.length }, "k5");
  const calls = second.pages.length;
  assert.equal(await second.feed.poll(), false);
  assert.equal(second.pages.length, calls, "end: nothing more is asked");
});

test("S20 a failed reconcile read while the stream is Live and frames keep arriving only voids that one check — the status bar stays Live; with no stream the same failure still says Stale since", async () => {
  const b = liveTranscript("run_rec2");
  const events = b.events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_rec2", () => events);
  g.feed.open("run_rec2");
  await settle();
  hub.frame(0, "rows", pageOf("run_rec2", events, { afterSeq: g.feed.get().lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  g.gate.fail = true;
  assert.equal(await g.feed.poll(), false, "the twelfth tick: the check failed");
  const vm = activity.buildActivityView(g.feed.get());
  assert.deepEqual([vm.freshness.kind, vm.problem], ["live", null], "still Live: only this check is void");
  await g.feed.poll(); // the next tick is quiet again, and the stream is as it was
  assert.equal(activity.buildActivityView(g.feed.get()).freshness.kind, "live");

  // No stream: the failure is the old one.
  const hub2 = streamHub({ failWith: "network" });
  const polling = gatedFeed(hub2, "run_rec2", () => events);
  polling.feed.open("run_rec2");
  await settle();
  for (let tick = 1; tick <= 11; tick += 1) await polling.feed.poll();
  polling.gate.fail = true;
  await polling.feed.poll();
  assert.equal(activity.buildActivityView(polling.feed.get()).freshness.kind, "stale", "no stream: Stale since, as before");
});

// ===== batch 144, fix 2: the last crossings =====

test("S21 the read after a stream that died before its end frame is always a page after the cursor — even on the twelfth tick, the reconcile never takes its place and the row written behind the terminal event arrives", async () => {
  const b = liveTranscript("run_final");
  let events = b.events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_final", () => events);
  g.feed.open("run_final");
  await settle();
  const lastSeq = g.feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_final", events, { afterSeq: lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll(); // Live: eleven quiet ticks
  b.clock(T0 + 4000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  events = b.events;
  hub.frame(0, "rows", pageOf("run_final", events, { afterSeq: lastSeq }), "k9");
  const cursor = g.feed.get().lastSeq;
  b.clock(T0 + 5000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "written behind the terminal event" }] });
  events = b.events;
  hub.end(0, { ok: false, reason: "network" }); // the stream drops before `end`: the catch-up is the twelfth tick
  await settle();
  assert.equal("afterSeq" in g.pages.at(-1), true, "the catch-up is a page after the cursor, not the reconcile's newest page");
  assert.equal(g.pages.at(-1).afterSeq, cursor);
  assert.equal(g.feed.get().rows.at(-1).summary, "written behind the terminal event");
  assert.equal(await g.feed.poll(), false, "and then it stops");
});

test("S22 a reconcile page asked before the end was learned never undoes it: terminal, the total and the closed stream stay as the end frame left them, and a row's exit code from an update frame is not taken back", async () => {
  // (a) the end
  const b = liveTranscript("run_late");
  let events = b.events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_late", () => events);
  g.feed.open("run_late");
  await settle();
  const lastSeq = g.feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_late", events, { afterSeq: lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  g.gate.hold = (query) => !Number.isInteger(query.afterSeq);
  const tick12 = g.feed.poll(); // the newest page of the RUNNING run, on its way
  await settle();
  assert.equal(g.held.length, 1);
  b.clock(T0 + 4000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  events = b.events;
  hub.frame(0, "rows", pageOf("run_late", events, { afterSeq: lastSeq }), "k9");
  hub.frame(0, "end", { runId: "run_late", state: "completed", terminal: true, total: events.length }, "k9");
  let vm = activity.buildActivityView(g.feed.get());
  assert.deepEqual([vm.terminal, vm.total, vm.freshness.kind], [true, 5, "ended"]);
  const shown = g.feed.get().rows;
  g.held[0].release(); // the older answer arrives
  await tick12;
  await settle();
  vm = activity.buildActivityView(g.feed.get());
  assert.deepEqual([vm.terminal, vm.total, vm.freshness.kind], [true, 5, "ended"], "the end stands");
  assert.equal(g.feed.get().rows, shown, "and so does the table");
  assert.equal(hub.calls.length, 1, "no stream is opened again");

  // (b) a command's exit code that an update frame brought
  const c = transcript("run_cmd2");
  c.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  c.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-7" });
  let eventsC = c.events;
  const hub2 = streamHub();
  const g2 = gatedFeed(hub2, "run_cmd2", () => eventsC);
  g2.feed.open("run_cmd2");
  await settle();
  const cursor = g2.feed.get().lastSeq;
  hub2.frame(0, "rows", pageOf("run_cmd2", eventsC, { afterSeq: cursor }));
  for (let tick = 1; tick <= 11; tick += 1) await g2.feed.poll();
  g2.gate.hold = (query) => !Number.isInteger(query.afterSeq);
  const tick12b = g2.feed.poll(); // the newest page before the result existed
  await settle();
  c.clock(T0 + 3000).add("run.event", { kind: "tool_result", tool: "call-7", output: "1 failing test", isError: true });
  eventsC = c.events;
  const page = projectWorkerActivity({ runId: "run_cmd2", events: eventsC, env: {}, afterSeq: cursor });
  hub2.frame(0, "update", { runId: "run_cmd2", updates: page.updates }, "k1");
  hub2.frame(0, "rows", { ...page, updates: [] }, "k2");
  const exit = () => g2.feed.get().rows.find((row) => row.code === "CMD").exitCode;
  assert.equal(exit(), 1);
  g2.held[0].release();
  await tick12b;
  await settle();
  assert.equal(exit(), 1, "the older page does not take the exit code back");
});

test("S23 a reset while paused: the table in front of the Owner is the old transcript's and stays read-only — no older page (with the new table's boundary, nor with the old one's while the snapshot is on its way) is mixed into it; at resume the new table brings its own boundary", async () => {
  const many = (label) => {
    const b = transcript("run_r2");
    b.clock(T0 + 1000);
    for (let i = 1; i <= 450; i += 1) say(b, T0 + 1000 + i, `${label} message ${i}`);
    return b.events;
  };
  const summaries = (feed) => feed.get().rows.map((row) => row.summary);
  const olderAsked = (g) => g.pages.filter((query) => "beforeSeq" in query).length;
  let events = many("old");
  let hub = streamHub();
  let g = gatedFeed(hub, "run_r2", () => events);
  g.feed.open("run_r2");
  await settle();
  hub.frame(0, "rows", pageOf("run_r2", events, { afterSeq: g.feed.get().lastSeq }));
  assert.equal(g.feed.canLoadOlder(), true);
  g.feed.pause("scroll");
  events = many("new");
  g.gate.hold = () => true;
  hub.frame(0, "reset", { runId: "run_r2", reason: "changed" });
  await settle();
  // the snapshot is on its way: the old table's boundary must not be used
  assert.deepEqual([g.feed.canLoadOlder(), g.feed.loadOlder(), olderAsked(g)], [false, false, 0], "snapshot in flight: no older page");
  g.held[0].release();
  await settle();
  assert.ok(summaries(g.feed).every((text) => text.startsWith("old ")), "paused: what is shown is still the old transcript");
  assert.ok(g.feed.get().pendingRows.every((unit) => unit.summary.startsWith("new ")), "the new table waits aside");
  assert.deepEqual([g.feed.canLoadOlder(), g.feed.loadOlder(), olderAsked(g)], [false, false, 0], "the snapshot is back, the old table is still shown: still no older page");
  assert.equal(activity.buildActivityView(g.feed.get()).older, null, "and the view offers none");
  g.gate.hold = () => false;
  assert.equal(g.feed.follow(), true);
  assert.ok(summaries(g.feed).every((text) => text.startsWith("new ")), "resume: the new table");
  assert.equal(g.feed.canLoadOlder(), true, "now its own boundary is open");
  assert.equal(g.feed.loadOlder(), true);
  await settle();
  assert.ok(summaries(g.feed).length > 200 && summaries(g.feed).every((text) => text.startsWith("new ")), "the older page is the new transcript's: nothing of the old one is mixed in");

  // following: a reset's snapshot in flight blocks the old boundary too
  events = many("old");
  hub = streamHub();
  g = gatedFeed(hub, "run_r2", () => events);
  g.feed.open("run_r2");
  await settle();
  hub.frame(0, "rows", pageOf("run_r2", events, { afterSeq: g.feed.get().lastSeq }));
  events = many("new");
  g.gate.hold = () => true;
  hub.frame(0, "reset", { runId: "run_r2", reason: "changed" });
  await settle();
  assert.deepEqual([g.feed.canLoadOlder(), g.feed.loadOlder(), olderAsked(g)], [false, false, 0], "following, snapshot in flight: no older page either");
  g.held[0].release();
  await settle();
  g.gate.hold = () => false;
  assert.deepEqual([g.feed.canLoadOlder(), summaries(g.feed).every((text) => text.startsWith("new "))], [true, true]);
});

test("S24 a reset voids the full texts: one asked for a row of the old transcript lands on nothing, a full text shown is not carried to the new table's row, and while the old table is shown nothing is asked about its rows", async () => {
  const withOutput = (label) => {
    const b = transcript("run_f2");
    b.clock(T0 + 1000).add("run.event", {
      kind: "tool_result", tool: "big", output: Array.from({ length: 600 }, (_, i) => `${label} line ${i + 1} ${"x".repeat(60)}`).join("\n"),
    });
    return b.events;
  };
  let events = withOutput("OLD");
  const hub = streamHub();
  const g = gatedFeed(hub, "run_f2", () => events);
  g.feed.open("run_f2");
  await settle();
  hub.frame(0, "rows", pageOf("run_f2", events, { afterSeq: g.feed.get().lastSeq }));
  const key = g.feed.get().rows.find((row) => row.code === "OUT").key;
  g.gate.holdFull = true;
  assert.equal(g.feed.openFull(key), true, "asked for the old transcript's row");
  await settle();
  assert.equal(g.heldFull.length, 1);
  events = withOutput("NEW");
  hub.frame(0, "reset", { runId: "run_f2", reason: "changed" });
  await settle();
  // the old table is still shown (paused by the open full text): nothing may be asked about its rows
  assert.equal(g.feed.get().stale, true);
  assert.deepEqual([g.feed.openFull(key), g.feed.fullPage(key, 1), g.heldFull.length], [false, false, 1]);
  assert.equal(g.feed.get().full.size, 0, "the full text asked so far is gone with the old table");
  assert.equal(g.feed.follow(), true);
  assert.equal(g.feed.get().full.size, 0, "the new table starts with no full text open");
  // The new table's row opens: its request is on the wire (same key, same seq) when the OLD transcript's text
  // finally arrives. The old text must not take the new request's place.
  assert.equal(g.feed.openFull(key), true);
  await settle();
  assert.equal(g.heldFull.length, 2);
  g.heldFull[0].release(); // the old transcript's text
  await settle();
  assert.equal(g.feed.get().full.get(key).state, "loading", "still waiting for its own answer: the old text landed on nothing");
  g.heldFull[1].release();
  await settle();
  const shown = activity.buildActivityView(g.feed.get()).rows.find((row) => row.key === key).full;
  assert.ok(shown.state === "ready" && shown.text.includes("NEW line 1") && !shown.text.includes("OLD"), "the text is the new transcript's");
});

test("S25 the poll's occupation belongs to the poll that took it: an older poll that ends after the worker was closed and opened again frees nothing of the newer one, and opens no stream beside it", async () => {
  const b = foldTranscript("run_own");
  const long = [...b.events];
  runtimeRow(b);
  runtimeRow(b);
  const grown = [...b.events]; // #1 ... #5
  let events = grown;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_own", () => events);
  g.feed.setVisible(false);
  events = long; // #1 ... #3
  g.feed.open("run_own");
  await settle();
  events = grown;
  g.gate.hold = (query) => Number.isInteger(query.afterSeq);
  const oldPoll = g.feed.poll();
  await settle();
  assert.equal(g.held.length, 1, "the old poll is on its way");
  // The Owner closes the worker and opens it again; its first page is the short one.
  g.feed.close();
  events = long;
  g.feed.open("run_own");
  await settle();
  events = grown;
  const newPoll = g.feed.poll();
  await settle();
  assert.equal(g.held.length, 2, "the new poll is on its way");
  g.held[0].release(); // the OLD poll ends first
  await oldPoll;
  await settle();
  g.feed.setVisible(true);
  await settle();
  assert.equal(hub.calls.length, 0, "the new poll still holds the occupation: no stream beside it");
  g.held[1].release();
  await newPoll;
  await settle();
  assert.deepEqual([foldsOf(g.feed), hub.calls.length, hub.calls[0]?.afterSeq], [[[2, 5, 4]], 1, 5], "four runtime events, once; the stream opens after the poll, from its cursor");
  hub.frame(0, "rows", pageOf("run_own", events, { afterSeq: 5 }));
  assert.deepEqual(foldsOf(g.feed), [[2, 5, 4]]);
});

// ===== batch 144, fix 3: owed reconcile, one-segment landing, short tables, serial resets, owner-only stream try, the end on a reconcile tick =====

/** One more message row delivered by the stream: the transcript grows and the frame is the page after the cursor. */
function pushFrame(b, g, hub, n, at = 0) {
  b.clock(T0 + 20_000 + n * 1000).add("run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: `streamed ${n}` }] });
  hub.frame(at, "rows", pageOf(b.runId, b.events, { afterSeq: g.feed.get().lastSeq }), `p${n}`);
}

test("S26 a reconcile page that was dropped as older than the table is owed: the next tick asks again — every tick until one lands — and then the twelve-tick rhythm starts over", async () => {
  const b = liveTranscript("run_owed");
  const hub = streamHub();
  const g = gatedFeed(hub, "run_owed", () => b.events);
  g.feed.open("run_owed");
  await settle();
  hub.frame(0, "rows", pageOf("run_owed", b.events, { afterSeq: g.feed.get().lastSeq }));
  const snapshots = () => g.pages.filter((query) => !Number.isInteger(query.afterSeq)).length;
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll(); // eleven quiet ticks
  const base = snapshots();
  g.gate.hold = (query) => !Number.isInteger(query.afterSeq);
  // Three reconcile pages in a row, each overtaken by a frame while it is on its way.
  for (let drop = 0; drop < 3; drop += 1) {
    const tick = g.feed.poll();
    await settle();
    assert.equal(g.held.length, drop + 1, `tick ${drop + 12}: the reconcile is asked again at once, not twelve ticks later`);
    pushFrame(b, g, hub, drop + 1);
    g.held[drop].release();
    await tick;
    await settle();
  }
  assert.equal(snapshots() - base, 3);
  // The fourth time nothing comes in between: it lands.
  const fourth = g.feed.poll();
  await settle();
  assert.equal(g.held.length, 4);
  g.held[3].release();
  await fourth;
  await settle();
  // Back to the rhythm: eleven quiet ticks read nothing, the twelfth asks.
  g.gate.hold = () => false;
  const before = snapshots();
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  assert.equal(snapshots(), before, "no snapshot while the rhythm runs");
  await g.feed.poll();
  assert.equal(snapshots(), before + 1, "the twelfth tick since the last one that landed");
});

test("S27 a reconcile page is checked against the table in the very segment that applies it: a frame that lands in the microtask between the first check and the apply wins — terminal, total and the closed stream stay", async () => {
  const b = liveTranscript("run_micro");
  const hub = streamHub();
  const g = gatedFeed(hub, "run_micro", () => b.events);
  g.feed.open("run_micro");
  await settle();
  const lastSeq = g.feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_micro", b.events, { afterSeq: lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  g.gate.hold = (query) => !Number.isInteger(query.afterSeq);
  const tick12 = g.feed.poll(); // the newest page of the RUNNING run
  await settle();
  assert.equal(g.held.length, 1);
  b.clock(T0 + 4000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  const rows = pageOf("run_micro", b.events, { afterSeq: lastSeq });
  const total = b.events.length;
  g.held[0].release();
  // One microtask later: after the page's first version check, before it is applied.
  queueMicrotask(() => {
    hub.frame(0, "rows", rows, "k9");
    hub.frame(0, "end", { runId: "run_micro", state: "completed", terminal: true, total }, "k9");
  });
  await tick12;
  await settle();
  const vm = activity.buildActivityView(g.feed.get());
  assert.deepEqual([vm.terminal, vm.total, vm.freshness.kind, hub.calls.length], [true, total, "ended", 1], "the end stands and no stream is opened again");
});

test("S28 paused, a reset replaced the transcript with a table of the same length (a page that does not scroll): the status bar offers a click that puts the new table in front of the Owner", async () => {
  const two = (label) => {
    const b = transcript("run_short");
    b.clock(T0 + 1000);
    say(b, T0 + 1000, `${label} one`);
    say(b, T0 + 2000, `${label} two`);
    return b.events;
  };
  let events = two("old");
  const hub = streamHub();
  const g = gatedFeed(hub, "run_short", () => events);
  g.feed.open("run_short");
  await settle();
  hub.frame(0, "rows", pageOf("run_short", events, { afterSeq: g.feed.get().lastSeq }));
  assert.equal(g.feed.pause("selection"), true);
  events = two("new");
  hub.frame(0, "reset", { runId: "run_short", reason: "changed" });
  await settle();
  let vm = activity.buildActivityView(g.feed.get());
  assert.deepEqual([vm.newCount, vm.replaced, vm.rows.map((row) => row.summary)], [0, true, ["old one", "old two"]], "same number of rows: nothing counts as new, the old table is still shown");
  const en = renderActivity(vm, "en");
  const button = byClass(en.root, "act-new-btn")[0];
  assert.equal(button.textContent, "Transcript updated — click to view");
  assert.equal(button.getAttribute("data-fk"), "act-resume");
  assert.equal(byClass(renderActivity(vm, "zh").root, "act-new-btn")[0].textContent, "转录已更新，点击查看");
  button.click();
  assert.deepEqual(en.actions.calls.pop(), ["resumeActivity"], "the click is the resume");
  assert.equal(g.feed.follow(), true);
  vm = activity.buildActivityView(g.feed.get());
  assert.deepEqual([vm.replaced, vm.rows.map((row) => row.summary)], [false, ["new one", "new two"]], "the new table is in front");
  assert.equal(byClass(renderActivity(vm, "en").root, "act-new-btn").length, 0, "and the entry is gone");
  // Not a reset: a paused table with nothing new offers nothing.
  const quiet = streamHub();
  const second = gatedFeed(quiet, "run_short", () => two("old"));
  second.feed.open("run_short");
  await settle();
  second.feed.pause("selection");
  assert.equal(activity.buildActivityView(second.feed.get()).replaced, false);
});

test("S29 every reset voids the one before it: the replacement the first reset brought (its table aside and its paging boundary) never reaches the Owner after the second reset; paging uses only the boundary of the snapshot of the current generation", async () => {
  const many = (label) => {
    const b = transcript("run_abc");
    b.clock(T0 + 1000);
    for (let i = 1; i <= 450; i += 1) say(b, T0 + 1000 + i, `${label} message ${i}`);
    return b.events;
  };
  const summaries = (feed) => feed.get().rows.map((row) => row.summary);
  const only = (feed, label) => summaries(feed).length > 0 && summaries(feed).every((text) => text.startsWith(`${label} `));
  let events = many("alpha");
  const hub = streamHub();
  const g = gatedFeed(hub, "run_abc", () => events);
  g.feed.open("run_abc");
  await settle();
  hub.frame(0, "rows", pageOf("run_abc", events, { afterSeq: g.feed.get().lastSeq }));
  g.feed.pause("scroll");
  events = many("beta");
  hub.frame(0, "reset", { runId: "run_abc", reason: "changed" });
  await settle();
  assert.equal(hub.calls.length, 2, "the first reset's snapshot is back and the stream is open again");
  assert.ok(g.feed.get().replacement !== null && g.feed.get().pendingRows.every((unit) => unit.summary.startsWith("beta ")), "B waits aside");
  // The second reset: C replaces B before the Owner looked at it; C's snapshot is held.
  events = many("gamma");
  g.gate.hold = () => true;
  hub.frame(1, "reset", { runId: "run_abc", reason: "changed" });
  await settle();
  assert.equal(g.held.length, 1);
  assert.equal(g.feed.follow(), true);
  assert.ok(only(g.feed, "alpha"), "resume shows nothing of B — what is on screen is still the old table, read-only");
  assert.deepEqual([g.feed.canLoadOlder(), g.feed.loadOlder(), g.pages.filter((query) => "beforeSeq" in query).length], [false, false, 0], "no older page with B's boundary");
  g.held[0].release();
  await settle();
  g.gate.hold = () => false;
  assert.ok(only(g.feed, "gamma"), "C's snapshot is the table");
  assert.equal(g.feed.canLoadOlder(), true);
  assert.equal(g.feed.loadOlder(), true);
  await settle();
  assert.ok(summaries(g.feed).length > 200 && only(g.feed, "gamma"), "the older page is C's: B and A are nowhere in the table");
});

test("S30 a poll of an older table generation never opens a stream: when it ends after a reset it frees nothing and tries nothing — the new generation's own tick does", async () => {
  const b = liveTranscript("run_gen");
  let events = b.events;
  const hub = streamHub();
  const g = gatedFeed(hub, "run_gen", () => events);
  g.feed.open("run_gen");
  await settle();
  hub.frame(0, "rows", pageOf("run_gen", events, { afterSeq: g.feed.get().lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  g.gate.hold = (query) => !Number.isInteger(query.afterSeq);
  const tick12 = g.feed.poll(); // the reconcile page of the old generation
  await settle();
  assert.equal(g.held.length, 1);
  g.gate.hold = () => false;
  const fresh = transcript("run_gen");
  fresh.clock(T0 + 1000);
  say(fresh, T0 + 1000, "replacement one");
  events = fresh.events;
  hub.frame(0, "reset", { runId: "run_gen", reason: "changed" });
  await settle();
  assert.equal(hub.calls.length, 2, "the snapshot is back: the second stream is open");
  hub.end(1, { ok: false, reason: "network" }); // it drops; its next try belongs to the next tick
  await settle();
  assert.equal(hub.calls.length, 2);
  g.held[0].release(); // the old generation's poll ends now
  await tick12;
  await settle();
  assert.equal(hub.calls.length, 2, "it opened no stream");
  await g.feed.poll(); // the current generation's own tick
  await settle();
  assert.equal(hub.calls.length, 3, "the stream is tried after that one");
});

test("S31 polling: the end shows up on the reconcile tick while the cursor is behind — the rows after the cursor (the command's result, its exit code) are read first, and only then is the run shown as ended; with a stream up it carries them and nothing is asked", async () => {
  const b = transcript("run_poll_end");
  b.clock(T0 + 500).add("session.created", { backend: "claude-code", backendSessionId: "proc_1", serveUrl: null });
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: "npm test", toolCallId: "call-1" });
  const { feed, pages } = await openedFeed("run_poll_end", b.events);
  const command = () => feed.get().rows.find((row) => row.code === "CMD");
  assert.equal(command().exitCode, null);
  for (let i = 1; i <= 220; i += 1) say(b, T0 + 2000 + i, `message ${i}`);
  await feed.poll(); // tick 1: two pages catch the 220 up
  for (let tick = 2; tick <= 11; tick += 1) await feed.poll();
  const cursor = feed.get().lastSeq;
  b.clock(T0 + 9000).add("run.event", { kind: "tool_result", tool: "call-1", output: "1 failing test", isError: true });
  b.clock(T0 + 10_000).add("run.completed", {});
  b.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  const total = b.events.length;
  await feed.poll(); // tick 12: the reconcile reads the newest page and sees the end
  assert.equal(pages.filter((query) => query.afterSeq === cursor && !("beforeSeq" in query)).length >= 1, true, "the rows after the cursor were asked for");
  const vm = activity.buildActivityView(feed.get());
  assert.deepEqual([vm.terminal, vm.total, feed.get().lastSeq, command().exitCode], [true, total, b.events.at(-1).seq, 1], "ended only after the cursor reached the end; the command has its exit code");
  assert.equal(await feed.poll(), false, "and then it stops");

  // With the stream up: the reconcile page that says "ended" only swaps rows in; the stream brings the rest and the end.
  const c = liveTranscript("run_live_end");
  const hub = streamHub();
  const g = gatedFeed(hub, "run_live_end", () => c.events);
  g.feed.open("run_live_end");
  await settle();
  const lastSeq = g.feed.get().lastSeq;
  hub.frame(0, "rows", pageOf("run_live_end", c.events, { afterSeq: lastSeq }));
  for (let tick = 1; tick <= 11; tick += 1) await g.feed.poll();
  c.clock(T0 + 4000).add("run.completed", {});
  c.add("run.state_change", { from: "running", to: "completed", reason: "completed" });
  const asked = g.pages.length;
  await g.feed.poll(); // tick 12: the page already says ended; the cursor is behind it
  assert.equal(g.pages.length, asked + 1, "only the newest page was read — the stream carries the rest");
  assert.equal(activity.buildActivityView(g.feed.get()).terminal, false, "not ended yet: the rows and the end come by the stream");
  hub.frame(0, "rows", pageOf("run_live_end", c.events, { afterSeq: lastSeq }), "k9");
  hub.frame(0, "end", { runId: "run_live_end", state: "completed", terminal: true, total: c.events.length }, "k9");
  const done = activity.buildActivityView(g.feed.get());
  assert.deepEqual([done.terminal, done.total, g.feed.get().lastSeq], [true, c.events.length, c.events.at(-1).seq]);
});
// ===== api.js: the stream route in the closed set, and the one reader of server-sent events =====

/** A server-sent-event response whose body yields the given chunks, one read at a time. */
function sseResponse(chunks, { type = "text/event-stream", status = 200 } = {}) {
  const encoder = new TextEncoder();
  const queue = [...chunks];
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? type : null) },
    body: { getReader: () => ({ read: async () => (queue.length > 0 ? { value: encoder.encode(queue.shift()), done: false } : { value: undefined, done: true }), releaseLock() {} }) },
  };
}

test("S14 api.js: the stream route is in the closed set with its own query shapes, the JSON request refuses it, and readStream reports what happened and hands the frames over in order", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const cursor = "1.0123456789abcdef.fedcba9876543210.1799.3t.0f1e2d3c4b5a6978";
  assert.equal(api.streamPath({ runId: "run_1" }), "/api/worker/stream?runId=run_1");
  assert.equal(api.streamPath({ runId: "run_1", afterSeq: 42, cursor, filter: "commands" }), `/api/worker/stream?runId=run_1&afterSeq=42&cursor=${cursor}&filter=commands`);
  assert.equal(api.streamPath({ runId: "run_1", afterSeq: 0 }), "/api/worker/stream?runId=run_1&afterSeq=0");
  for (const path of [
    "/api/worker/stream?runId=run_1", `/api/worker/stream?runId=run_1&afterSeq=999999999&cursor=${cursor}&filter=errors`,
    `/api/worker/stream?runId=run-1_B&cursor=${cursor}`,
  ]) assert.equal(api.isDataPath(path), true, path);
  for (const path of [
    "/api/worker/stream", "/api/worker/stream?runId=", "/api/worker/stream?runId=run_1&x=1", "/api/worker/stream?runId=run_1&runId=run_2",
    "/api/worker/stream?runId=run_1&beforeSeq=3", "/api/worker/stream?runId=run_1&limit=5", "/api/worker/stream?runId=run_1&afterSeq=-1",
    "/api/worker/stream?runId=run_1&afterSeq=01", `/api/worker/stream?runId=run_1&cursor=${encodeURIComponent("a b")}`,
    `/api/worker/stream?runId=run_1&cursor=${"a".repeat(200)}`, `/api/worker/stream?runId=run_1&cursor=${cursor}&cursor=${cursor}`,
    "/api/worker/stream?runId=run_1&filter=nope", "/api/worker/stream?runId=run_1&filter=ALL", "/api/worker/streams?runId=run_1", "/api/worker/Stream?runId=run_1",
  ]) assert.equal(api.isDataPath(path), false, path);
  for (const bad of [{ runId: "run_1", cursor: "a b" }, { runId: "run_1", filter: "nope" }, { runId: "run_1", afterSeq: -1 }, { runId: "run_1", afterSeq: 1_000_000_000 }, {}]) {
    assert.throws(() => api.streamPath(bad), /not one of the dashboard routes/, JSON.stringify(bad));
  }
  assert.ok([...api.API_PATHS].includes("/api/worker/stream"), "the route is one of the page's closed set");
  await assert.rejects(() => api.request("/api/worker/stream?runId=run_1"), /not one of the dashboard routes/, "the JSON request refuses the stream route");
  await assert.rejects(() => api.requestImage("/api/worker/stream?runId=run_1"), /not one of the dashboard routes/);
  await assert.rejects(() => api.readStream("/api/overview", { onFrame() {} }), /not one of the dashboard routes/);

  // What readStream reports: the server's text never shows up in a reason.
  const seen = [];
  const frames = [];
  const read = async (response) => {
    globalThis.fetch = async (url, init) => { seen.push({ url, init }); return typeof response === "function" ? response(init) : response; };
    return api.readStream(api.streamPath({ runId: "run_1", cursor }), { onFrame: (frame) => frames.push(frame) });
  };
  assert.deepEqual(await read({ status: 401, ok: false, headers: { get: () => "application/json" } }), { ok: false, reason: "unauthorized" });
  assert.deepEqual(await read({ status: 404, ok: false, headers: { get: () => "application/json" } }), { ok: false, reason: "notFound" });
  assert.deepEqual(await read({ status: 503, ok: false, headers: { get: () => "application/json" } }), { ok: false, reason: "server" });
  assert.deepEqual(await read({ status: 500, ok: false }), { ok: false, reason: "server" });
  assert.deepEqual(await read(sseResponse(["data: {}\n\n"], { type: "application/json" })), { ok: false, reason: "server" }, "not an event stream");
  assert.deepEqual(await read({ status: 200, ok: true, headers: { get: () => "text/event-stream" } }), { ok: false, reason: "server" }, "no body to read");
  assert.deepEqual(await read(async () => { throw new TypeError("Failed to fetch: http://x/?token=leak"); }), { ok: false, reason: "network" });
  // A body that dies in the middle of the read is a network failure too, never a throw; the half frame is not handed over.
  frames.length = 0;
  let reads = 0;
  globalThis.fetch = async () => ({
    status: 200, ok: true, headers: { get: () => "text/event-stream" },
    body: { getReader: () => ({ read: async () => { reads += 1; if (reads === 1) return { value: new TextEncoder().encode("event: rows\ndata: {"), done: false }; throw new TypeError("terminated"); }, releaseLock() {} }) },
  });
  assert.deepEqual(await api.readStream(api.streamPath({ runId: "run_1" }), { onFrame: (frame) => frames.push(frame) }), { ok: false, reason: "network" });
  assert.deepEqual(frames, []);
  assert.ok(!seen.some(({ init }) => JSON.stringify(init).includes("leak")), "the error text of a request never reaches a reason");
  assert.ok(seen.every(({ init }) => !("authorization" in init.headers) && init.headers.accept === "text/event-stream" && init.cache === "no-store"), "every try carries no credential and is never cached");
  assert.ok(seen.every(({ init }) => init.signal instanceof AbortSignal), "and can be cancelled");

  // The frames, in order, across arbitrary chunking; the heartbeat comment is not a frame.
  const text = `${encodeStreamFrame("rows", { runId: "run_1", rows: [] }, cursor)}: hb\n\n${encodeStreamFrame("update", { runId: "run_1", updates: [{ seq: 4 }] }, cursor)}${encodeStreamFrame("end", { runId: "run_1", terminal: true }, cursor)}`;
  frames.length = 0;
  seen.length = 0;
  const result = await read(sseResponse([...text].map((char) => char)));
  assert.deepEqual(result, { ok: true, done: true }, "the server closed the stream");
  assert.deepEqual(frames.map((frame) => frame.event), ["rows", "update", "end"], "one character per chunk still gives the frames in order");
  assert.deepEqual(frames[1], { id: cursor, event: "update", data: { runId: "run_1", updates: [{ seq: 4 }] } }, "the cursor of the frame, and its parsed data");
  assert.deepEqual(frames.map((frame) => frame.id), [cursor, cursor, cursor], "each frame names the transport cursor it leaves the stream at");
  // Data that is not JSON is handed over as null; the caller drops it.
  frames.length = 0;
  await read(sseResponse(["event: rows\ndata: <html>\n\n"]));
  assert.deepEqual(frames, [{ id: null, event: "rows", data: null }]);

  // The caller's cancel ends a pending read.
  frames.length = 0;
  const controller = new AbortController();
  globalThis.fetch = async (url, init) => ({
    status: 200, ok: true, headers: { get: () => "text/event-stream" },
    body: { getReader: () => ({ read: () => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })), releaseLock() {} }) },
  });
  const cancelled = api.readStream(api.streamPath({ runId: "run_1" }), { signal: controller.signal, onFrame: (frame) => frames.push(frame) });
  await settle();
  controller.abort();
  assert.deepEqual(await cancelled, { ok: false, reason: "aborted" });

  // A silent stream is a failed try: the head must come within the request timeout, each gap within the idle
  // timeout. (A real fetch and a real body reject when their signal fires; the fakes below do the same.)
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    globalThis.fetch = (url, init) => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
    const slowSignal = new AbortController();
    const slowHead = api.readStream(api.streamPath({ runId: "run_1" }), { signal: slowSignal.signal, onFrame() {} });
    t.mock.timers.tick(api.REQUEST_TIMEOUT_MS - 1);
    await settle();
    let settled = false;
    slowHead.then(() => { settled = true; });
    await settle();
    assert.equal(settled, false, "still waiting one ms before the request timeout");
    t.mock.timers.tick(1);
    assert.deepEqual(await slowHead, { ok: false, reason: "timeout" }, "no response head within the request timeout");
    // Every way out lets go of the caller's signal: nothing stays registered on it.
    assert.equal(getEventListeners(slowSignal.signal, "abort").length, 0, "the caller's signal is released after a failed head");
    const silentSignal = new AbortController();
    globalThis.fetch = async (url, init) => ({
      status: 200, ok: true, headers: { get: () => "text/event-stream" },
      body: { getReader: () => ({ read: () => new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })), releaseLock() {} }) },
    });
    const silent = api.readStream(api.streamPath({ runId: "run_1" }), { signal: silentSignal.signal, onFrame() {} });
    await settle();
    assert.equal(getEventListeners(silentSignal.signal, "abort").length, 1, "while the stream is being read the caller's cancel is wired up");
    t.mock.timers.tick(api.STREAM_IDLE_TIMEOUT_MS - 1);
    await settle();
    settled = false;
    silent.then(() => { settled = true; });
    await settle();
    assert.equal(settled, false, "one ms before the idle timeout it is still reading");
    t.mock.timers.tick(1);
    assert.deepEqual(await silent, { ok: false, reason: "timeout" }, "no bytes for the whole idle timeout");
    assert.equal(getEventListeners(silentSignal.signal, "abort").length, 0, "and released after the idle timeout");
  } finally {
    t.mock.timers.reset();
  }
});

const BASE_GLOBALS = {
  document: globalThis.document,
  window: globalThis.window,
  fetch: globalThis.fetch,
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
};
let appSerial = 0;

function installAppBrowser({ hash, listBodies, detail, activityEvents, holdOlder = false, stream = null }) {
  const calls = [];
  const copied = [];
  const held = [];
  /** The event streams the page opened (only with stream: "open"): the test pushes frames or ends them. */
  const streams = [];
  const topbar = new FakeNode("header");
  topbar.setAttribute("id", "topbar");
  const main = new FakeNode("main");
  main.setAttribute("id", "main");
  const sidebar = new FakeNode("aside");
  sidebar.setAttribute("id", "sidebar");
  sidebar.setAttribute("hidden", "");
  const alertbar = new FakeNode("div"); alertbar.setAttribute("id", "alert"); alertbar.setAttribute("hidden", "");
  const tabbar = new FakeNode("nav"); tabbar.setAttribute("id", "tabbar");
  const elements = { topbar, main, sidebar, alert: alertbar, tabbar };
  const listeners = { window: new Map(), document: new Map() };
  const on = (side) => (type, fn) => side.set(type, [...(side.get(type) ?? []), fn]);
  const fire = (side, type, event) => { for (const fn of side.get(type) ?? []) fn(event); };
  const store = (initial) => {
    const memory = new Map(Object.entries(initial));
    return { getItem: (key) => (memory.has(key) ? memory.get(key) : null), setItem: (key, value) => { memory.set(key, String(value)); } };
  };
  const location = {
    _hash: hash,
    pathname: "/v2",
    search: "",
    get hash() { return this._hash; },
    set hash(value) {
      const next = String(value).startsWith("#") ? String(value) : `#${value}`;
      if (next === this._hash) return;
      this._hash = next;
      queueMicrotask(() => fire(listeners.window, "hashchange", {}));
    },
    reload() {},
  };
  globalThis.document = {
    ...fakeDocument,
    get activeElement() { return fakeDocument.activeElement; },
    getElementById: (id) => elements[id] ?? null,
    addEventListener: on(listeners.document),
    // 二维码批：boot 会往 body 上挂解锁页/扫码弹窗两个覆盖层宿主（本文件的假环境
    // 永远本机免密，它们画不画都不影响这里的断言）。
    body: new FakeNode("body"),
    documentElement: {
      lang: "",
      attrs: new Map(),
      setAttribute(name, value) { this.attrs.set(name, value); },
      getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; },
    },
  };
  globalThis.window = {
    getSelection: () => fakeSelection,
    location,
    history: { replaceState: (_state, _title, url) => { const i = String(url).indexOf("#"); location._hash = i < 0 ? "" : String(url).slice(i); } },
    sessionStorage: store({}),
    localStorage: store({}),
    addEventListener: on(listeners.window),
  };
  Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (text) => { copied.push(text); } } }, configurable: true });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, blob: async () => body });
    const bare = String(url).split("?")[0];
    const params = new URLSearchParams(String(url).split("?")[1] ?? "");
    if (bare === "/api/overview" || bare === "/api/workers" || bare === "/api/attention") return reply(200, listBodies.get(bare));
    if (bare === "/api/worker") return reply(200, detail);
    if (bare === "/api/worker/activity") {
      const body = {
        status: "ready", generatedAt: GEN,
        ...pageOf(params.get("runId"), activityEvents, {
          filter: params.get("filter") ?? "all",
          limit: Number(params.get("limit") ?? 200),
          ...(params.has("beforeSeq") ? { beforeSeq: Number(params.get("beforeSeq")) } : {}),
        }),
      };
      // One test keeps an older-page request in flight to move the viewport before it lands.
      if (holdOlder && params.has("beforeSeq")) return new Promise((resolve) => held.push(() => resolve(reply(200, body))));
      return reply(200, body);
    }
    if (bare === "/api/worker/event") {
      const body = projectWorkerEvent({
        runId: params.get("runId"), events: activityEvents, env: {},
        seq: Number(params.get("seq")), part: params.get("part"), page: Number(params.get("page") ?? 1),
      });
      return body === null ? reply(404, { error: "not_found" }) : reply(200, { status: "ready", generatedAt: GEN, ...body });
    }
    if (bare === "/api/worker/stream" && stream === "open") {
      // A real event-stream body the test can push frames into; cancelling works through the request's signal.
      const entry = { url: String(url), queued: [], waiting: [], ended: false, aborted: false };
      streams.push(entry);
      const abort = () => {
        entry.aborted = true;
        entry.ended = true;
        for (const waiter of entry.waiting.splice(0)) waiter.reject(init.signal.reason);
      };
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, { once: true });
      return {
        status: 200, ok: true,
        headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/event-stream" : null) },
        body: {
          getReader: () => ({
            read: () => {
              if (entry.queued.length > 0) return Promise.resolve({ value: entry.queued.shift(), done: false });
              if (entry.ended) return Promise.resolve({ value: undefined, done: true });
              return new Promise((resolve, reject) => entry.waiting.push({ resolve, reject }));
            },
            releaseLock() {},
          }),
        },
      };
    }
    return reply(404, { error: "not_found" });
  };
  const restore = () => {
    globalThis.document = BASE_GLOBALS.document;
    globalThis.window = BASE_GLOBALS.window;
    globalThis.fetch = BASE_GLOBALS.fetch;
    if (BASE_GLOBALS.navigator) Object.defineProperty(globalThis, "navigator", BASE_GLOBALS.navigator);
    else delete globalThis.navigator;
  };
  return {
    calls, copied, elements, restore, streams,
    /** Server frames into an open stream, in the server's own wire format. */
    pushFrames: (entry, frames) => {
      entry.queued.push(new TextEncoder().encode(frames.map((frame) => encodeStreamFrame(frame.event, frame.data, frame.id ?? null)).join("")));
      for (const waiter of entry.waiting.splice(0)) waiter.resolve({ value: entry.queued.shift(), done: false });
    },
    /** The server closes the stream. */
    endStream: (entry) => {
      entry.ended = true;
      for (const waiter of entry.waiting.splice(0)) waiter.resolve({ value: undefined, done: true });
    },
    releaseOlder: () => { while (held.length > 0) held.shift()(); },
    clickOn: (node) => { node.click(); fire(listeners.document, "click", { target: node }); },
    scroll: () => { for (const fn of sidebar.listeners.get("scroll") ?? []) fn({ type: "scroll" }); },
    selectIn: (node) => {
      fakeSelection.rangeCount = 1;
      fakeSelection.isCollapsed = false;
      fakeSelection.anchorNode = node;
      fakeSelection.anchorOffset = 0;
      fakeSelection.focusNode = node;
      fakeSelection.focusOffset = 0;
      fire(listeners.document, "selectionchange", {});
    },
  };
}

async function bootActivityApp(t, { runId = "run_live", snapshot, listBodies, detail, activityEvents, holdOlder = false, stream = null }) {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: GEN_MS });
  const browser = installAppBrowser({ hash: `#workers?run=${runId}`, listBodies, detail, activityEvents, holdOlder, stream });
  t.after(() => browser.restore());
  appSerial += 1;
  await import(`../../src/owner-dashboard/v2/app.js?activity=${appSerial}`);
  const tick = async (ms = 0) => {
    await settle();
    t.mock.timers.tick(ms);
    for (let i = 0; i < 20; i += 1) await settle();
  };
  await tick();
  return { ...browser, tick };
}

test("A11 the app wiring: the Activity tab polls every 5 s while the run is live; scrolling down, selecting and expanding pause it with N new events; the selection, expansion and scroll survive polls; the code copies runId#seq; a terminal detail report does not move the tab and the stream ends on Activity", async (t) => {
  const run = snapRun("run_live", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript().events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const activityEvents = liveTranscript().events;
  // seq 4: a short tool output, folded to its line count; seq 5 keeps a row after it for the
  // "unchanged rows are not re-inserted" assertion.
  activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 4, ts: iso(T0 + 2500), kind: "tool_result", tool: "cmd", output: Array.from({ length: 10 }, (_, i) => `out ${i + 1}`).join("\n") });
  activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 5, ts: iso(T0 + 2600), kind: "message", role: "assistant", parts: [{ type: "text", text: "before polls" }] });
  const b = await bootActivityApp(t, { snapshot, listBodies, detail, activityEvents });
  const sidebar = b.elements.sidebar;

  assert.equal(sidebar.getAttribute("hidden"), null, "a running worker opens its panel");
  assert.deepEqual(byClass(sidebar, "act-filter-btn").map((n) => n.textContent), ["All", "Messages", "Actions", "Errors"]);
  assert.ok(rowsOf(sidebar).length > 0, "the Activity tab is the default for a running worker and its first page is drawn");
  assert.ok(b.calls.some((call) => String(call.url).startsWith("/api/worker/activity?runId=run_live")), "the first page went through the closed builder");

  // The 5 s poll picks up one appended event and keeps following.
  activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 6, ts: iso(T0 + 3000), kind: "message", role: "assistant", parts: [{ type: "text", text: "second line" }] });
  await b.tick(5000);
  assert.match(sidebar.textContent, /second line/, "the new event is appended");
  assert.equal(byClass(sidebar, "act-new-btn").length, 0, "following applies it straight away");

  // Scrolling down away from the top pauses; a new event waits as a count; the pause state is not a stop.
  sidebar.scrollTop = 40;
  sidebar.scrollHeight = 1000;
  sidebar.clientHeight = 100;
  b.scroll();
  await settle();
  assert.equal(byClass(sidebar, "act-mode").length, 0, "no 动 / 静 mark any more (242b round 7)");
  activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 7, ts: iso(T0 + 4000), kind: "message", role: "assistant", parts: [{ type: "text", text: "third line" }] });
  await b.tick(5000);
  const waiting = byClass(sidebar, "act-new-btn")[0];
  assert.equal(waiting.textContent, "↑ 1 new events");
  assert.ok(!sidebar.textContent.includes("third line"), "what the Owner is reading does not move");

  // The button resumes and puts the stream back at the top (newest first).
  b.clickOn(waiting);
  await b.tick();
  assert.match(sidebar.textContent, /third line/);
  assert.equal(byClass(sidebar, "act-new-btn").length, 0);
  assert.equal(sidebar.scrollTop, 0, "back at the top, where the newest rows are");

  // Selecting a line pauses it too — and the next poll must not replace the selected node.
  const list = byClass(sidebar, "act-list")[0];
  const selectedLine = byTag(list, "p")[0]; // a message is Markdown: its words are in a paragraph
  b.selectIn(selectedLine);
  await settle();
  assert.equal(byClass(sidebar, "act-mode-still").length, 0, "the mark is gone; the pause shows as the waiting count below");
  activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 8, ts: iso(T0 + 4500), kind: "message", role: "assistant", parts: [{ type: "text", text: "selection survives" }] });
  await b.tick(5000);
  assert.equal(fakeSelection.rangeCount, 1);
  assert.equal(fakeSelection.isCollapsed, false);
  assert.equal(fakeSelection.anchorNode, selectedLine, "the anchor is still the selected node");
  assert.equal(fakeSelection.focusNode, selectedLine, "and so is the focus end");
  assert.deepEqual([fakeSelection.anchorOffset, fakeSelection.focusOffset], [0, 0]);
  assert.ok(sidebar.contains(fakeSelection.anchorNode), "the selection is still in the document (the list was not replaced)");
  assert.ok(sidebar.contains(fakeSelection.focusNode));
  assert.match(byClass(sidebar, "act-new-btn")[0].textContent, /↑ 1 new events/);

  // Expanding an output keeps its state and the scroll position across a poll too; the keyboard focus
  // follows the same control into the rebuilt row, and the rows after it are not re-inserted.
  const outRow = rowByKey(sidebar, "event:4");
  const outToggle = find(outRow, (node) => node.getAttribute("data-fk") === "act-open:event:4")[0];
  assert.ok(outToggle, "the folded output is there");
  const laterRow = list.children[list.children.indexOf(outRow) + 1];
  outToggle.focus();
  const movesBefore = list.moves;
  sidebar.scrollTop = 30;
  b.clickOn(outToggle);
  await b.tick();
  assert.equal(byClass(sidebar, "act-out").length, 1, "the output is open");
  assert.equal(sidebar.scrollTop, 30, "expanding did not move the view");
  assert.equal(list.moves - movesBefore, 1, "only the replaced row was inserted; the unchanged rows after it were not re-inserted");
  assert.equal(fakeDocument.activeElement?.getAttribute("data-fk"), "act-open:event:4", "focus went to the same control in the new row");
  assert.notEqual(fakeDocument.activeElement, outToggle, "the old node was replaced");
  assert.equal(list.children[list.children.indexOf(rowByKey(sidebar, "event:4")) + 1], laterRow, "the unchanged row after it was not re-inserted");
  activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq: 9, ts: iso(T0 + 4600), kind: "message", role: "assistant", parts: [{ type: "text", text: "while expanded" }] });
  await b.tick(5000);
  assert.equal(byClass(sidebar, "act-out").length, 1, "the expanded row is still open after the poll");
  assert.equal(sidebar.scrollTop, 30, "and the view did not move");
  assert.match(byClass(sidebar, "act-new-btn")[0].textContent, /↑ 2 new events/);

  // The event code copies runId#seq.
  const seqButton = byClass(sidebar, "act-seq-btn")[0];
  b.clickOn(seqButton);
  await b.tick();
  assert.match(b.copied.at(-1), /^run_live#\d{4}$/);

  // The DETAIL reports the terminal state first; the Activity stream has not ended yet. The tab was
  // decided when the worker opened, so it stays on Activity (it must not jump to Deliverable).
  detail.run.state = "completed";
  await b.tick(5000);
  assert.equal(find(sidebar, (n) => n.className === "seg-btn" && n.getAttribute("aria-pressed") === "true")[0].textContent, "02 Activity");
  assert.doesNotMatch(byClass(sidebar, "act-status")[0].textContent, /^Ended/);

  // Then the stream's last batch arrives: it is taken and the status says the run has ended.
  activityEvents.push({ type: "run.completed", runId: "run_live", agentId: "glm-pro", seq: 10, ts: iso(T0 + 5000) });
  activityEvents.push({ type: "run.state_change", runId: "run_live", agentId: "glm-pro", seq: 11, ts: iso(T0 + 5001), from: "running", to: "completed", reason: "completed" });
  await b.tick(5000);
  assert.match(byClass(sidebar, "act-status")[0].textContent, /^Ended · \d+ events$/);
  assert.equal(find(sidebar, (n) => n.className === "seg-btn" && n.getAttribute("aria-pressed") === "true")[0].textContent, "02 Activity", "the ended run finishes on Activity");
  const asked = b.calls.filter((call) => String(call.url).startsWith("/api/worker/activity")).length;
  await b.tick(5000);
  assert.equal(b.calls.filter((call) => String(call.url).startsWith("/api/worker/activity")).length, asked, "a terminal run stops the Activity poll");
});


test("A17 reaching the bottom loads an older page and the older rows join at the list's end: the rows on screen keep their nodes, the viewport is not compensated", async (t) => {
  const run = snapRun("run_anchor", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_anchor").events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const history = transcript("run_anchor");
  history.clock(T0 + 1000);
  for (let i = 0; i < 230; i += 1) say(history, T0 + 1000 + i, `old ${i + 1}`);
  const b = await bootActivityApp(t, { runId: "run_anchor", snapshot, listBodies, detail, activityEvents: history.events, holdOlder: true });
  const sidebar = b.elements.sidebar;
  const list = byClass(sidebar, "act-list")[0];
  assert.equal(rowsOf(sidebar).length, 200, "the newest page is on screen");
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:231", "newest first: the latest event is the first drawn row");
  sidebar.scrollTop = 900;
  sidebar.scrollHeight = 1000;
  sidebar.clientHeight = 100;
  b.scroll();
  await settle();
  assert.ok(b.calls.some((call) => String(call.url).includes("beforeSeq=")), "the older page request started (near the bottom) and is held");
  const visibleRow = list.children[2];
  const anchorKey = visibleRow.getAttribute("data-act-key");
  b.releaseOlder();
  await b.tick();
  assert.equal(rowsOf(sidebar).length, 230, "the older page is in the list");
  const still = find(sidebar, (node) => node.getAttribute("data-act-key") === anchorKey)[0];
  assert.equal(still, visibleRow, "the row on screen was not rebuilt");
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:231", "the newest rows keep their places at the top");
  assert.equal(list.children[200].getAttribute("data-act-key"), "event:31", "the older page joins right after the newest page's end");
  assert.equal(list.children[229].getAttribute("data-act-key"), "event:2", "the transcript's first event is the last drawn row");
  assert.equal(sidebar.scrollTop, 900, "no scroll compensation: appending at the end does not move the viewport");
});

test("A28 paused at the bottom of the scroll: new rows stay out of the list while the count grows; resume puts the newest row at the top and the panel at scrollTop 0", async (t) => {
  const run = snapRun("run_pause", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_pause").events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const activityEvents = liveTranscript("run_pause").events;
  const b = await bootActivityApp(t, { runId: "run_pause", snapshot, listBodies, detail, activityEvents });
  const sidebar = b.elements.sidebar;
  const list = byClass(sidebar, "act-list")[0];

  // Following at the top: a new event is drawn at once, as the FIRST row of the list.
  activityEvents.push({ type: "run.event", runId: "run_pause", agentId: "glm-pro", seq: 4, ts: iso(T0 + 3000), kind: "message", role: "assistant", parts: [{ type: "text", text: "live row" }] });
  await b.tick(5000);
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:4", "following: the new row enters at the top");
  assert.equal(byClass(sidebar, "act-new-btn").length, 0, "and needs no button");
  assert.equal(sidebar.scrollTop, 0);

  // Scrolling down away from the top pauses: the next events wait outside the list, the count grows.
  sidebar.scrollTop = 200;
  sidebar.scrollHeight = 1000;
  sidebar.clientHeight = 100;
  b.scroll();
  await settle();
  assert.equal(byClass(sidebar, "act-mode").length, 0, "paused: no mark any more (242b round 7); the count below says it");
  activityEvents.push({ type: "run.event", runId: "run_pause", agentId: "glm-pro", seq: 5, ts: iso(T0 + 4000), kind: "message", role: "assistant", parts: [{ type: "text", text: "held one" }] });
  activityEvents.push({ type: "run.event", runId: "run_pause", agentId: "glm-pro", seq: 6, ts: iso(T0 + 4100), kind: "message", role: "assistant", parts: [{ type: "text", text: "held two" }] });
  await b.tick(5000);
  assert.equal(byClass(sidebar, "act-new-btn")[0].textContent, "↑ 2 new events");
  assert.ok(!sidebar.textContent.includes("held one"), "the held rows are not in the list");
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:4", "the list did not move");

  // Resume from the button: the held rows enter at the top (newest first) and the panel is at the top.
  b.clickOn(byClass(sidebar, "act-new-btn")[0]);
  await b.tick();
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:6", "the newest held row is the first drawn row");
  assert.equal(list.children[1].getAttribute("data-act-key"), "event:5", "the older held row right below it");
  assert.equal(byClass(sidebar, "act-new-btn").length, 0);
  assert.equal(sidebar.scrollTop, 0, "resume puts the panel at scrollTop 0 (direct assignment, newest in view)");
});

test("A29 the filter row (with its notes, and no 动 / 静 mark since 242b round 7) is the ONE sticky bar, on a layer tall enough to stick in: the sticky node is a direct child of the tab root, ahead of the list", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const root = region();
  paintActivity(root, activity.buildActivityView(feed.get()), "en", SUI(), recorder());
  const tab = root.children[0];
  assert.equal(byClass(root, "act")[0], tab, "one tab root under the host");
  const sticky = byClass(root, "act-sticky")[0];
  assert.equal(sticky.parentNode, tab, "the sticky block's parent is the tab root, not a wrapper as tall as the block itself");
  assert.deepEqual(sticky.children.map((node) => node.className.split(" ")[0]), ["act-filter-slot", "act-pill-slot"], "the bar is the filter row (buttons and notes) and the slot of the floating 'N new' button — no row of its own for the stream status");
  assert.equal(byClass(root, "act-stream").length, 0, "the old stream-status row is gone");
  const scroll = byClass(root, "act-scroll")[0];
  const list = byClass(root, "act-list")[0];
  assert.ok(scroll.contains(list), "the list lives in the scrolling region");
  assert.ok(tab.children.indexOf(sticky) < tab.children.indexOf(scroll), "the block sits before the list");
  const CSS = readV2("styles.css");
  assert.match(CSS, /\.act-sticky\s*\{[^}]*position:\s*sticky/, "the block carries the sticky rule");
  assert.match(CSS, /\.act-sticky\s*\{[^}]*background:\s*var\(--bg\)/, "and its own face, so rows scroll under it unseen");
  assert.match(CSS, /\.act-pill-slot\s*\{[^}]*display:\s*contents/, "the button's slot takes no box of its own");
  assert.doesNotMatch(CSS, /act-stream-slot/, "no extra layer is left around the bar");
});

test("A29b no glyph characters in the stream, and no 动 / 静 mark any more (242b round 7): the pause state is the '↑ N' button's alone; the folded row carries the card's chevron", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const root = region();
  const vm = activity.buildActivityView(feed.get());
  paintActivity(root, vm, "en", SUI(), recorder());
  assert.ok(!/[●❚▸]/.test(root.textContent), "no glyph characters anywhere in the stream");
  assert.equal(byClass(root, "act-mode").length, 0, "following: no mark is drawn");
  assert.doesNotMatch(readV2("activityview.js"), /modeMark|act-mode/);
  assert.equal(byClass(root, "act-follow").length, 0, "the old follow line (square + words) is gone");
  const fold = byClass(root, "act-fold")[0];
  assert.ok(fold, "a folded run is on screen");
  assert.equal(byClass(fold, "chev").length, 1, "the folded row carries the CSS chevron, like a card disclosure");
  feed.pause("scroll");
  const paused = activity.buildActivityView(feed.get());
  assert.equal(paused.following, false, "paused in the view model (the follow behaviour is unchanged)");
  const root2 = region();
  paintActivity(root2, paused, "en", SUI(), recorder());
  assert.equal(byClass(root2, "act-mode").length, 0, "paused: still no mark; the waiting count is the state");
});

test("A29c an explicit Load-older button sits at the list's end: the way down that does not depend on the panel scrolling at all", async () => {
  const history = transcript("run_btn");
  history.clock(T0 + 1000);
  for (let i = 0; i < 230; i += 1) say(history, T0 + 1000 + i, `old ${i + 1}`);
  const { feed } = await openedFeed("run_btn", history.events);
  const actions = recorder();
  const root = region();
  paintActivity(root, activity.buildActivityView(feed.get()), "en", SUI(), actions);
  const btn = find(root, (n) => n.getAttribute("data-fk") === "act-older")[0];
  assert.ok(btn, "the button is drawn while an older page exists");
  assert.equal(btn.textContent, "Load older events");
  btn.click();
  assert.deepEqual(actions.calls.pop(), ["loadOlderActivity"]);
  assert.equal(feed.loadOlder(), true);
  for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const root2 = region();
  paintActivity(root2, activity.buildActivityView(feed.get()), "en", SUI(), actions);
  assert.equal(find(root2, (n) => n.getAttribute("data-fk") === "act-older").length, 0, "paging exhausted: the button goes");
});

test("A32 a panel the list cannot fill still reaches the older pages: fetched on its own, a bounded run of them, the button does the rest", async (t) => {
  const run = snapRun("run_short", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_short").events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const history = transcript("run_short");
  history.clock(T0 + 1000);
  for (let i = 0; i < 1000; i += 1) say(history, T0 + 1000 + i, `ev ${i + 1}`);
  const b = await bootActivityApp(t, { runId: "run_short", snapshot, listBodies, detail, activityEvents: history.events });
  const sidebar = b.elements.sidebar;
  assert.equal(rowsOf(sidebar).length, 200, "the newest page alone is on screen at boot");
  // The panel has no scrollbar at all: the bottom, the only entry to an older page, is unreachable.
  sidebar.clientHeight = 300;
  sidebar.scrollHeight = 100;
  await b.tick(5000);
  await settle();
  const olderCalls = b.calls.filter((c) => String(c.url).includes("beforeSeq="));
  assert.ok(olderCalls.length >= 1, "an unscrollable panel fetched an older page by itself");
  assert.ok(olderCalls.length <= 8, "bounded — a few pages to fill the panel, not a fetch loop");
  const rows = rowsOf(sidebar).length;
  assert.ok(rows > 200, "the fetched rows joined the list");
  const btn = find(sidebar, (n) => n.getAttribute("data-fk") === "act-older")[0];
  assert.ok(btn, "the explicit Load-older button is there");
  b.clickOn(btn);
  await b.tick();
  assert.ok(rowsOf(sidebar).length > rows, "the button loads the next older page past the auto cap");
});

test("A33 (242b round 7) coming back to the Activity tab re-judges following from the panel's scroll position, not from the state the tab left with — the waiting '↑ N' count is the state (no mark any more)", async (t) => {
  const run = snapRun("run_back", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_back").events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const activityEvents = liveTranscript("run_back").events;
  const b = await bootActivityApp(t, { runId: "run_back", snapshot, listBodies, detail, activityEvents });
  const sidebar = b.elements.sidebar;
  const tab = (id) => find(sidebar, (node) => node.className === "seg-btn" && node.getAttribute("data-fk") === `tab:${id}`)[0];
  const pill = () => byClass(sidebar, "act-new-btn")[0] ?? null;
  const push = (seq, text) => activityEvents.push({ type: "run.event", runId: "run_back", agentId: "glm-pro", seq, ts: iso(T0 + seq * 1000), kind: "message", role: "assistant", parts: [{ type: "text", text }] });
  // Scrolled to the middle: paused — a new event waits behind the count, in the view that keeps the node.
  sidebar.scrollTop = 40;
  sidebar.scrollHeight = 1000;
  sidebar.clientHeight = 100;
  b.scroll();
  await b.tick();
  assert.equal(byClass(sidebar, "act-mode").length, 0, "no 动 / 静 mark any more");
  push(9, "waits while paused");
  await b.tick(5000);
  assert.equal(pill()?.textContent, "↑ 1 new events", "paused: the count waits");
  assert.ok(!sidebar.textContent.includes("waits while paused"), "and is not applied");
  // To Brief and back: the panel is still mid-scroll, so paused is the truth — the view is not pulled and a new
  // event still waits.
  b.clickOn(tab("deliverable"));
  await b.tick();
  b.clickOn(tab("activity"));
  await b.tick();
  assert.equal(sidebar.scrollTop, 40, "the view was not pulled to the top");
  push(10, "still waits");
  await b.tick(5000);
  assert.ok(!sidebar.textContent.includes("still waits"), "mid-panel: paused stands");
  assert.ok(pill(), "the count is still the way back");
  // Back at the top: coming back follows again, so a new event is applied at once with no count.
  sidebar.scrollTop = 0;
  b.clickOn(tab("deliverable"));
  await b.tick();
  b.clickOn(tab("activity"));
  await b.tick();
  push(11, "comes right in");
  await b.tick(5000);
  assert.match(sidebar.textContent, /comes right in/, "at the top: following");
  assert.equal(byClass(sidebar, "act-new-btn").length, 0, "and no count to click");
  assert.equal(sidebar.scrollTop, 0);
});

test("A34 the drawn side panel and Activity carry no glyph characters either: squares with one tone each, words beside the silent ones", async (t) => {
  const run = snapRun("run_glyphs", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_glyphs").events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const activityEvents = everyType("run_glyphs");
  const b = await bootActivityApp(t, { runId: "run_glyphs", snapshot, listBodies, detail, activityEvents, stream: "open" });
  const sidebar = b.elements.sidebar;
  assert.ok(!/[●▲✓■○❚▸]/.test(sidebar.textContent), "no old glyph character anywhere in the drawn panel");
  const TONES = new Set([
    "sym-run", "sym-warn", "sym-bad", "sym-ok", "sym-idle", "sym-unknown", "sym-live", "sym-paused",
    "sym-mark-done", "sym-mark-current", "sym-mark-future", "sym-mark-unknown", "sym-mark-bad", "sym-mark-ended",
  ]);
  const squares = byClass(sidebar, "sym");
  assert.ok(squares.length > 0, "squares are drawn (the stage track, the status square, the stream bar)");
  for (const sq of squares) {
    const tones = sq.className.split(" ").filter((c) => c.startsWith("sym-"));
    assert.equal(tones.length, 1, `exactly one tone (${sq.className})`);
    assert.ok(TONES.has(tones[0]), `${tones[0]} is a tone of the stylesheet`);
    const hidden = sq.getAttribute("aria-hidden") === "true";
    const label = sq.getAttribute("aria-label");
    if (hidden) assert.equal(label, null, "a silent square next to its words carries no label");
    else assert.ok(typeof label === "string" && label.length > 0, `a lone square says what it means (${label})`);
  }
});

test("A17b a folded row that is merged with the older page is found again by its old seq range, even though its key changes", async (t) => {
  const run = snapRun("run_foldanchor", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_foldanchor").events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const history = transcript("run_foldanchor");
  history.clock(T0 + 1000);
  for (let i = 0; i < 300; i += 1) history.add("run.event", { kind: "runtime_activity", status: "process_active" });
  const b = await bootActivityApp(t, { runId: "run_foldanchor", snapshot, listBodies, detail, activityEvents: history.events, holdOlder: true });
  const sidebar = b.elements.sidebar;
  const list = byClass(sidebar, "act-list")[0];
  const before = byClass(list, "act-fold")[0];
  assert.ok(before, "the latest page is one folded row");
  const oldKey = before.getAttribute("data-act-key");
  const oldFrom = before.getAttribute("data-range-from");
  sidebar.scrollTop = 900;
  sidebar.scrollHeight = 1000;
  sidebar.clientHeight = 100;
  b.scroll();
  await settle();
  b.releaseOlder();
  await b.tick();
  const folds = byClass(sidebar, "act-fold");
  assert.equal(folds.length, 1, "the page seam is one fold, not two");
  assert.notEqual(folds[0].getAttribute("data-act-key"), oldKey, "the merge changed the key");
  assert.ok(Number(folds[0].getAttribute("data-range-from")) < Number(oldFrom), "the range now covers the older run");
  assert.equal(byClass(sidebar, "act-in").length, 0, "a merged / extended row does not replay the fade");
  assert.equal(sidebar.scrollTop, 900, "no scroll compensation: the merge replaces one row and the viewport stays");
});

test("A25 full-text paging keeps the keyboard focus on the same control while the next page loads", async () => {
  const b = transcript("run_pager");
  b.clock(T0 + 1000).add("run.event", { kind: "command", command: `npm test -- ${"x".repeat(70_000)}`, toolCallId: "pager-1", exitCode: 0 });
  const { feed } = await openedFeed("run_pager", b.events);
  const row = activity.buildActivityView(feed.get()).rows.find((item) => item.code === "CMD");
  assert.equal(feed.openFull(row.key), true);
  await settle();
  const host = region();
  const base = recorder();
  const actions = { ...base };
  const draw = () => renderActivity(activity.buildActivityView(feed.get()), "en", actions, SUI(), host);
  actions.activityFullPage = (key, delta) => {
    base.activityFullPage(key, delta);
    if (feed.fullPage(key, delta)) draw();
  };
  draw();
  const next = () => find(host, (node) => node.getAttribute("data-fk") === `act-next:${row.key}`)[0];
  const first = next();
  assert.ok(first);
  assert.equal(first.getAttribute("disabled"), null);
  first.focus();
  assert.equal(fakeDocument.activeElement, first);
  first.click();
  const loading = next();
  assert.notEqual(loading, first, "the row was rebuilt for the loading state");
  assert.equal(loading.getAttribute("disabled"), null, "the loading-state button stays focusable");
  assert.equal(fakeDocument.activeElement, loading, "focus followed the same data-fk control through loading");
  await settle();
  draw();
  const page2 = next();
  assert.equal(fakeDocument.activeElement, page2, "and after page 2 arrived");
  assert.equal(byClass(host, "act-page")[0].textContent, "2 / 3");
});


test("A20 tab switching in any order always shows the selected tab's body: Brief -> Activity -> Brief and Deliverable -> Activity -> Brief", async (t) => {
  const run = snapRun("run_tabs", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript("run_tabs").events;
  detailEvents.push({ type: "prompt.sent", runId: "run_tabs", agentId: "glm-pro", seq: 50, ts: iso(T0 + 100), prompt: "# Tab brief\nBrief body." });
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const b = await bootActivityApp(t, { runId: "run_tabs", snapshot, listBodies, detail, activityEvents: liveTranscript("run_tabs").events });
  const sidebar = b.elements.sidebar;
  const tab = (id) => find(sidebar, (node) => node.className === "seg-btn" && node.getAttribute("data-fk") === `tab:${id}`)[0];
  const pressed = () => find(sidebar, (node) => node.className === "seg-btn" && node.getAttribute("aria-pressed") === "true")[0].getAttribute("data-fk").slice("tab:".length);
  const briefShown = () => byClass(sidebar, "act-list").length === 0 && sidebar.textContent.includes("Brief body.");

  b.clickOn(tab("brief"));
  await b.tick();
  assert.equal(pressed(), "brief");
  assert.equal(briefShown(), true);

  b.clickOn(tab("activity"));
  await b.tick();
  assert.equal(pressed(), "activity");
  assert.ok(byClass(sidebar, "act-list").length > 0);

  b.clickOn(tab("brief"));
  await b.tick();
  assert.equal(pressed(), "brief");
  assert.equal(briefShown(), true, "Brief -> Activity -> Brief shows the Brief body again");

  b.clickOn(tab("deliverable"));
  await b.tick();
  assert.equal(pressed(), "deliverable");
  assert.equal(byClass(sidebar, "act-list").length, 0);

  b.clickOn(tab("activity"));
  await b.tick();
  assert.ok(byClass(sidebar, "act-list").length > 0);

  b.clickOn(tab("brief"));
  await b.tick();
  assert.equal(pressed(), "brief");
  assert.equal(briefShown(), true, "Deliverable -> Activity -> Brief shows the Brief body again");
});

/** A transport cursor of the server's shape (opaque to the page: it only hands it back on a reconnect). */
const cursorFor = (offset) => `1.0123456789abcdef.fedcba9876543210.${BigInt(offset).toString(36)}.3.0f1e2d3c4b5a6978`;

test("S13 the app wiring: the Activity tab is Live while its stream is up and a pushed frame shows without a tick; leaving the tab cancels the stream and coming back reconnects from the cursor; end keeps the tab on Activity with the run's own count", async (t) => {
  const run = snapRun("run_live", {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript().events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  const activityEvents = liveTranscript().events;
  const b = await bootActivityApp(t, { snapshot, listBodies, detail, activityEvents, stream: "open" });
  const sidebar = b.elements.sidebar;
  // Live says nothing (no status node); only what is worth saying shows.
  const status = () => byClass(sidebar, "act-status")[0]?.textContent ?? null;
  const tab = (id) => find(sidebar, (node) => node.className === "seg-btn" && node.getAttribute("data-fk") === `tab:${id}`)[0];
  const pressed = () => find(sidebar, (node) => node.className === "seg-btn" && node.getAttribute("aria-pressed") === "true")[0].getAttribute("data-fk").slice("tab:".length);
  const push = (entry, seq, text) => {
    activityEvents.push({ type: "run.event", runId: "run_live", agentId: "glm-pro", seq, ts: iso(T0 + seq * 1000), kind: "message", role: "assistant", parts: [{ type: "text", text }] });
    b.pushFrames(entry, [{ id: cursorFor(seq), event: "rows", data: { ...pageOf("run_live", activityEvents, { afterSeq: seq - 1 }), updates: [] } }]);
  };

  assert.equal(b.streams.length, 1, "the Activity tab opened one stream");
  const first = b.streams[0];
  assert.match(first.url, /^\/api\/worker\/stream\?runId=run_live&afterSeq=\d+&filter=all$/, "through the closed builder, after the first page's cursor");
  const call = b.calls.find((c) => c.url === first.url);
  assert.equal("authorization" in call.init.headers, false, "with no credential in the header (272)");
  assert.equal(status(), "Refreshing every 5s", "not Live before the first frame: the bar says it is being polled");
  b.pushFrames(first, [{ id: cursorFor(3), event: "rows", data: pageOf("run_live", activityEvents, { afterSeq: 3 }) }]);
  await settle();
  assert.equal(status(), null, "Live: nothing to say");

  // A new event arrives through the stream: it shows at once, with no 5 s tick.
  push(first, 4, "pushed by the stream");
  await settle();
  assert.match(sidebar.textContent, /pushed by the stream/);
  assert.equal(status(), null);
  const polls = b.calls.filter((c) => String(c.url).startsWith("/api/worker/activity")).length;
  await b.tick(5000);
  assert.equal(b.calls.filter((c) => String(c.url).startsWith("/api/worker/activity")).length, polls, "while Live the 5 s tick does not poll the timeline");

  // Leaving the tab cancels the stream; coming back reconnects from the last frame's cursor.
  b.clickOn(tab("deliverable"));
  await b.tick();
  assert.equal(pressed(), "deliverable");
  assert.equal(first.aborted, true, "the old stream was cancelled");
  b.clickOn(tab("activity"));
  await b.tick();
  assert.equal(pressed(), "activity");
  assert.equal(b.streams.length, 2, "a new stream");
  assert.ok(b.streams[1].url.includes(`&cursor=${cursorFor(4)}&`), `from the cursor of the last frame it received: ${b.streams[1].url}`);
  assert.equal(status(), "Refreshing every 5s", "not Live until the new stream's first frame");

  // The run ends: the last rows, then end. The tab stays on Activity and says how many events the run has.
  const second = b.streams[1];
  push(second, 5, "last words");
  await settle();
  assert.equal(status(), null);
  b.pushFrames(second, [{ id: cursorFor(6), event: "end", data: { runId: "run_live", state: "completed", terminal: true, total: 7 } }]);
  await settle();
  assert.equal(status(), "Ended · 7 events");
  assert.equal(pressed(), "activity", "the ended run finishes on Activity");
  await b.tick(5000);
  await b.tick(5000);
  assert.equal(b.streams.length, 2, "no reconnect after end");
});


test("M5 the Need-you count is gone with its bar: no renderer, no count animation, no badge rule — the only badge-like motion left is the stage track's (M6)", () => {
  assert.equal(typeof renderMain, "function");
  assert.equal(views.renderAlertBar, undefined, "no bar, no count to animate");
  assert.doesNotMatch(CSS, /badge-first|badge-bump|\.alert-n|@keyframes badge/, "the count's keyframes and rules left with the bar");
  assert.match(MOTION, /\.seg \.hl \{ transition: transform 250ms var\(--ease\), background-color 200ms var\(--ease\); \}/);
});

test("M6 the stage track's cells land their mark in 300 ms only when the mark actually changed; a plain redraw never replays it", async () => {
  // The view marks a cell whose mark changed since the previous draw. This is driven by the real panel view
  // model: the first draw is quiet, a state change animates, and a redraw with the same marks does not.
  const { renderSidebar } = await import("../../src/owner-dashboard/v2/sidebarview.js");
  const trackOf = (marks, current) => ({ cells: ["dispatch", "work", "deliver", "verify", "decide"].map((id, i) => ({ id, mark: marks[i] })), current, dead: null });
  const vm = {
    kind: "detail",
    runId: "run_anim",
    note: null,
    ref: "run_anim",
    title: "Animated",
    subtitle: null,
    type: "code",
    lane: "glm-pro",
    projectName: "shop-api",
    elapsedMs: 1000,
    refMs: GEN_MS,
    health: { terminal: false, word: "progress", tone: "run", progressAgoMs: 1000, heartbeatAgoMs: null, failure: null },
    status: model.runStatusOf({ state: "running", stage: "active", liveness: "progress" }),
    track: trackOf(["done", "current", "future", "future", "future"], "work"),
    notes: { startingAgeMs: null, startingSlow: false, stageUnknown: false },
    round: null,
    rounds: [],
    problem: null,
    consult: null,
    defaultTab: "activity",
    deliverable: { kind: "none" },
    brief: { present: false, entries: [], total: 0, omitted: 0, omittedReason: null, complete: true },
    stale: false,
  };
  const root = region("aside");
  assert.equal(renderSidebar(root, vm, "en", SUI({ tab: "brief" }), [], {}, recorder()), true);
  assert.equal(byClass(root, "st-arrive").length, 0, "the panel opening is not a state arrival");
  assert.equal(byClass(root, "stat")[0].children[0].className, "sym sym-run", "the status square is drawn from the vm's tone");
  const next = { ...vm, track: trackOf(["done", "done", "current", "future", "future"], "deliver") };
  assert.equal(renderSidebar(root, next, "en", SUI({ tab: "brief" }), [], {}, recorder()), true);
  assert.deepEqual(byClass(root, "st-arrive").map((node) => node.getAttribute("data-st")), ["work", "deliver"], "the cell that got done and the one that became current");
  assert.equal(renderSidebar(root, next, "en", SUI({ tab: "brief" }), [], {}, recorder()), false, "same data: no redraw, no replay");
  assert.match(MOTION, /\.st-arrive \.sym \{ animation: step-mark 300ms var\(--ease\); \}/);
});

// =====================================================================
// M) MOTION
// =====================================================================

const CSS = readV2("styles.css");
const MOTION_START = CSS.indexOf("/* ===== motion");
const MOTION = CSS.slice(MOTION_START);
const cssRule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(CSS)?.[1] ?? "";
const EASE = "cubic-bezier(0.215, 0.61, 0.355, 1)";

test("M1 the motion: the design's durations on ONE ease-out curve, the required attribution, and a reduced-motion rule that turns it all off", () => {
  assert.ok(MOTION_START > 0, "the motion section exists");
  assert.match(MOTION, /#068/);
  assert.match(MOTION, /#060/, "the segmented control's sliding block");
  assert.match(MOTION, /#069/);
  assert.match(MOTION, /#081/);
  assert.match(MOTION, /#163/, "the running square's pulse joined the set");
  assert.match(MOTION, /MIT License, © 2026 Shohei Ohtaki, https:\/\/showheyohtaki\.github\.io\/motion-prompt\//);
  assert.match(CSS, new RegExp(`--ease: ${EASE.replace(/[.()]/g, "\\$&")}`), "one curve, declared once");
  // Every transition / animation declaration in the motion section uses the curve — the reduced-motion
  // block's `none` is the only exception.
  const reducedAt = MOTION.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(reducedAt > 0, "a reduced-motion rule exists");
  const moving = MOTION.slice(0, reducedAt);
  const declarations = [...moving.matchAll(/(?:transition|animation):\s*([^;]+);/g)].map((m) => m[1].trim());
  assert.ok(declarations.length >= 10, `every scene declares its move (${declarations.length})`);
  for (const value of declarations) assert.match(value, /var\(--ease\)/, value);
  assert.ok(!/animation:\s*none|transition:\s*none/.test(moving), "no 'off' rule before the reduced-motion block");
  const reduced = MOTION.slice(reducedAt);
  assert.match(reduced, /animation:\s*none\s*!important/);
  assert.match(reduced, /transition:\s*none\s*!important/);
  // The table's durations.
  for (const [what, ms] of [["step", 300], ["seg slide", 250], ["skeleton in", 150], ["skeleton sweep", 900], ["content in", 300], ["hover", 300], ["event append", 120], ["pulse period", 1570]]) {
    assert.match(moving, new RegExp(`[\\s:]${ms}ms`), `${what}: ${ms} ms`);
  }
  // Page switches are 0 ms: nothing on the list column transitions.
  assert.doesNotMatch(cssRule(".listcol"), /transition|animation/);
  // The Need-you count (and its #071 badge motion) left with the bar.
  assert.doesNotMatch(CSS, /\.alert-n/, "no count left to keep a fixed width");
});

test("M2 only properties that do not trigger reflow move: transitions never name width/height/top/left/margin/padding, and keyframes only touch transform / opacity / clip-path / color", () => {
  assert.ok(MOTION_START > 0);
  const declarations = [...MOTION.matchAll(/(?:transition|animation):\s*([^;]+);/g)].map((m) => m[1]);
  for (const value of declarations) {
    assert.doesNotMatch(value, /\b(width|height|top|left|right|bottom|margin|padding|inset)\b/, value);
  }
  // Every @keyframes body: only the properties that cannot reflow.
  const allowed = new Set(["transform", "opacity", "clip-path", "color"]);
  for (const match of MOTION.matchAll(/@keyframes\s+[a-z-]+\s*\{([\s\S]*?)\n\}/g)) {
    for (const decl of match[1].matchAll(/(?:^|[;{]\s*)([a-z-]+)\s*:/g)) {
      assert.ok(allowed.has(decl[1]), `keyframes animate ${decl[1]}`);
    }
  }
  // The sliding selections move with a transform; the layout rules keep their geometry.
  const detailcol = cssRule(".detailcol");
  assert.doesNotMatch(detailcol, /transition|animation/, "the layout rule itself keeps its geometry");
  assert.match(MOTION, /\.seg \.hl \{ transition: transform 250ms var\(--ease\), background-color 200ms var\(--ease\); \}/);
  assert.match(MOTION, /\.sym-run::before \{ animation: sym-pulse 1570ms var\(--ease\) infinite; \}/);
  assert.match(MOTION, /\.sym-run::after \{ animation: sym-pulse 1570ms var\(--ease\) -785ms infinite; \}/, "two rings, half a period apart (a phase offset, not a stagger)");
  // 236b: .wcard is the waiting card of the Now page (its stylesheet block sits at the end, after the motion section):
  // the guard is about card MOTION — no rule of any card carries a transition or an animation.
  for (const rule of MOTION.matchAll(/(?:^|\n)([^{}\n]*\.(?:wcard|card)\b[^{}\n]*)\{([^}]*)\}/g)) assert.doesNotMatch(rule[2], /transition|animation/, `${rule[1].trim()}: no card motion`);
  // The shadow in the sheet is the floating things': the filter menu (236c), the "N new events" button (237) and the copy tooltip (313), all drawn with --pop-shadow.
  assert.doesNotMatch(CSS.replace(/\.wk-ddm \{[^}]*\}/, "").replace(/\.act-new-btn \{[^}]*\}/, "").replace(/\.copy-tip \{[^}]*\}/, ""), /box-shadow|text-shadow|drop-shadow/, "the lift is an outline; nothing else gets a shadow");
  assert.match(cssRule(".wk-ddm"), /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
  assert.match(cssRule(".act-new-btn"), /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
  assert.match(cssRule(".copy-tip"), /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
});

test("M4 the sidebar's new events: only the rows new since the last draw carry the 120 ms fade (no stagger), and a following append asks to scroll to the top", async () => {
  const b = liveTranscript();
  const events = b.events;
  const { feed } = await openedFeed("run_live", events);
  const root = region();
  const first = activity.buildActivityView(feed.get());
  renderActivity(first, "en", recorder(), SUI(), root);
  assert.ok(rowsOf(root).length > 0);
  assert.equal(byClass(root, "act-in").length, rowsOf(root).length, "the first draw may fade in as a whole");

  say(b, T0 + 3000, "second line");
  await feed.poll();
  const second = activity.buildActivityView(feed.get());
  renderActivity(second, "en", recorder(), SUI(), root);
  const fresh = byClass(root, "act-in");
  assert.equal(fresh.length, 1, "exactly the appended row fades");
  assert.match(fresh[0].textContent, /second line/);
  assert.ok(!MOTION.includes("animation-delay"), "no stagger: every row starts at once");
  assert.match(MOTION, /\.act-in \{ animation: act-in 120ms var\(--ease\); \}/);
  assert.equal(feed.takeScrollRequest(), true, "a following append asks to scroll to the top (newest first)");

  // A redraw with no new rows: nothing carries the class again.
  renderActivity(second, "en", recorder(), SUI(), root);
  assert.equal(byClass(root, "act-in").length, 0, "only the draw that added the row animates it");
});

// =====================================================================
// N) BATCH 236c — the row head, the follow behaviour (the "↑ N" count, no 动 / 静 mark since 242b round 7), Markdown in worker words
// =====================================================================

const localMs = (y, mo, d, hh = 11, mm = 51, ss = 29) => new Date(y, mo, d, hh, mm, ss).getTime();
const mdOf = (src) => markdown.renderMarkdown(src, nodeOf);
const firstClass = (node) => node.className.split(" ")[0];

test("N1 the head line of a row reads time, event number, then the type at the right edge; the body is its own line below", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const vm = activity.buildActivityView(feed.get());
  const { root } = renderActivity(vm);
  const msg = rowByKey(root, "event:2");
  assert.deepEqual(msg.children.map(firstClass), ["act-meta", "act-body"], "the head line, then the body line");
  const head = byClass(msg, "act-meta")[0];
  assert.deepEqual(head.children.map(firstClass), ["act-time", "act-seq", "act-code"], "time, then event number, then type");
  assert.match(head.children[0].textContent, /^(\d\d-\d\d )?\d\d:\d\d:\d\d$/);
  assert.equal(head.children[1].textContent, "#0002");
  assert.equal(head.children[2].textContent, "MSG");
  // The same order on a state row and on a folded run (its time is its first event's).
  for (const key of ["event:7", "fold:ok:8"]) {
    const meta = byClass(rowByKey(root, key), "act-meta")[0];
    assert.deepEqual(meta.children.map(firstClass), ["act-time", "act-seq", "act-code"], key);
  }
  // A mark on the number (reused number) stays between the number and the type: the type is last on the line.
  const marked = { ...vm, rows: vm.rows.map((row) => (row.key === "event:2" ? { ...row, seqState: "conflict" } : row)) };
  const markedHead = byClass(rowByKey(renderActivity(marked).root, "event:2"), "act-meta")[0];
  assert.deepEqual(markedHead.children.map(firstClass), ["act-time", "act-seq", "tag", "act-code"]);
  // CSS: the type takes the free space to its left, so it ends on the right edge of the same line.
  assert.match(cssRule(".act-meta .act-code"), /margin-left:\s*auto/);
  assert.match(cssRule(".act-meta"), /display:\s*flex/);
});

test("N2 a clock time carries its date once it is not today; the rows use it", async (t) => {
  const now = localMs(2026, 11, 7, 12, 0, 0);
  const fmt = i18nAll.formatEventTime;
  assert.equal(typeof fmt, "function", "the shared formatter exists");
  assert.equal(fmt(localMs(2026, 11, 7), now), "11:51:29", "today: the bare clock");
  assert.equal(fmt(localMs(2026, 11, 6), now), "12-06 11:51:29", "another day: month-day in front");
  assert.equal(fmt(localMs(2026, 11, 6, 23, 59, 59), localMs(2026, 11, 7, 0, 0, 1)), "12-06 23:59:59", "two seconds across midnight is still another day");
  assert.equal(fmt(localMs(2025, 11, 30), now), "2025-12-30 11:51:29", "another year: the year too");
  assert.equal(fmt(Number.NaN, now), "--:--:--");
  // The drawn rows: the clock of today, the date of an older event.
  t.mock.timers.enable({ apis: ["Date"], now });
  const b = transcript("run_days");
  say(b, localMs(2026, 11, 6), "yesterday");
  say(b, localMs(2026, 11, 7), "today");
  const { feed } = await openedFeed("run_days", b.events);
  const { root } = renderActivity(activity.buildActivityView(feed.get()));
  const timeOf = (key) => byClass(rowByKey(root, key), "act-time")[0].textContent;
  assert.equal(timeOf("event:2"), "12-06 11:51:29");
  assert.equal(timeOf("event:3"), "11:51:29");
});

test("N3 (242b round 7) the 动 / 静 mark is gone: no node, no words, no rules — the pause state is the '↑ N' button's alone", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const actions = recorder();
  const { root } = renderActivity(activity.buildActivityView(feed.get()), "zh", actions);
  const row = byClass(root, "act-filter")[0];
  assert.equal(byClass(row, "act-mode").length, 0, "no mark closes the filter row any more");
  assert.deepEqual(row.children.map((node) => node.className.split(" ")[0]), ["act-filter-group", "act-notes"], "filters, then the notes");
  assert.equal(byClass(root, "act-follow").length, 0, "the old 'following' line and its square are gone");
  assert.ok(!/跟随中|已暂停/.test(root.textContent));
  assert.equal(find(row, (node) => node.textContent === "动" || node.textContent === "静").length, 0, "no 动 / 静 word in the row");
  // Paused: still no mark — the waiting count is the state (and the click on it resumes, N4).
  feed.pause("scroll");
  const still = renderActivity(activity.buildActivityView(feed.get()), "zh", recorder()).root;
  assert.equal(byClass(still, "act-mode").length, 0, "paused: no mark either");
  for (const lang of ["en", "zh"]) {
    for (const key of Object.keys(STRINGS[lang])) assert.doesNotMatch(key, /^sb\.a\.mode\./, `${lang}: no 动 / 静 words are left`);
  }
  // CSS: the mark's rules went with it.
  assert.equal(cssRule(".act-mode"), "", "no .act-mode rule");
  assert.equal(cssRule(".act-mode-still"), "", "no .act-mode-still rule");
  assert.doesNotMatch(readV2("styles.css"), /act-mode/);
  assert.doesNotMatch(readV2("activityview.js"), /modeMark|act-mode/);
});

// ----- the filter row's line at the Owner's phone widths (242b round 7) -----

/** An estimated text width: CJK (and the middot) one em, a space 0.3 em, anything else 0.62 em. No text layout here. */
const estimatedText = (text, px) => [...text].reduce((sum, char) => sum + (/[\u4e00-\u9fff·]/.test(char) ? 1 : /\s/.test(char) ? 0.3 : 0.62) * px, 0);

/**
 * The filter row's line(s) at one column width, from the sheet's own numbers: the four chips (their labels, padding,
 * border and gaps) and the count note beside them, against the row's width (the column less the page's 16px gutters).
 * The fake DOM has no text layout, so the words are measured with `estimatedText`; the real browser check of the same
 * row is in the batch's report.
 */
function filterLineLayout(bar, columnWidth) {
  const pad = Number(/--pad:\s*(\d+)px/.exec(CSS)?.[1] ?? 16);
  const rowGap = Number(/\.act-filter \{[^}]*gap:\s*(\d+)px/.exec(CSS)?.[1] ?? 6);
  const btn = cssRule(".act-filter-btn");
  const btnPad = Number(/padding:\s*\d+px\s+(\d+)px/.exec(btn)?.[1] ?? NaN);
  const btnBorder = Number(/border:\s*([\d.]+)px/.exec(btn)?.[1] ?? NaN);
  const btnFont = Number(/font:\s*\d+\s+([\d.]+)px/.exec(btn)?.[1] ?? NaN);
  const groupGap = Number(/\.act-filter-group \{[^}]*gap:\s*(\d+)px/.exec(CSS)?.[1] ?? 6);
  const notesFont = Number(/font:\s*\d+\s+([\d.]+)px/.exec(cssRule(".act-notes"))?.[1] ?? NaN);
  assert.ok([btnPad, btnBorder, btnFont, notesFont, pad].every(Number.isFinite), "the row's numbers are readable from the sheet");
  const buttons = byClass(bar, "act-filter-btn").map((node) => estimatedText(node.textContent, btnFont) + 2 * btnPad + 2 * btnBorder);
  const group = buttons.reduce((sum, width) => sum + width, 0) + (buttons.length - 1) * groupGap;
  const notes = byClass(bar, "act-notes")[0];
  const notesWidth = notes === undefined ? 0 : estimatedText(notes.textContent, notesFont);
  const available = columnWidth - 2 * pad;
  const needed = group + (notesWidth === 0 ? 0 : rowGap + notesWidth);
  return { available, group, notes: notesWidth, needed, groupFits: group <= available, rowFits: needed <= available };
}

test("A-filter-line (242b round 7) the filter row without the mark: one line at 360/375/420; at 320 the four buttons stay on one line and the count may drop to a second line at the right", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const vm = { ...activity.buildActivityView(feed.get()), freshness: { kind: "ended", sinceMs: null }, total: 149 };
  const root = renderActivity(vm, "zh", recorder(), SUI(), region()).root;
  const bar = byClass(root, "act-filter")[0];
  assert.deepEqual(bar.children.map((node) => node.className.split(" ")[0]), ["act-filter-group", "act-notes"], "filters, then the count — no mark");
  assert.equal(byClass(bar, "act-notes")[0].textContent, "已结束，共 149 条", "the Owner's ended run, 149 events");
  assert.equal(byClass(bar, "act-filter-btn").length, 4);
  for (const width of [360, 375, 420]) {
    const line = filterLineLayout(bar, width);
    assert.ok(line.rowFits, `${width}px: the whole row on one line (${line.needed.toFixed(1)} <= ${line.available})`);
  }
  const narrow = filterLineLayout(bar, 320);
  assert.ok(narrow.groupFits, `320px: the four buttons on one line (${narrow.group.toFixed(1)} <= ${narrow.available})`);
  // The count may take the second line there; when it does, the auto margin puts it at the right and the row wraps
  // instead of scrolling sideways.
  assert.ok(!narrow.rowFits, "320px: the count does not fit beside the four buttons");
  assert.match(cssRule(".act-notes"), /margin-left:\s*auto/);
  assert.match(cssRule(".act-filter"), /flex-wrap:\s*wrap/);
});

async function modeApp(t, runId, activityEvents) {
  const run = snapRun(runId, {
    state: "running", terminal: false, liveness: "progress", stage: "active",
    startedAt: ago(10 * MIN), terminalAt: null, lastEffectAt: ago(MIN),
  });
  const snapshot = snapshotOf({ runs: [run] });
  const bodies = await chain(snapshot);
  const listBodies = new Map([["/api/overview", bodies.overview], ["/api/workers", bodies.workers], ["/api/attention", bodies.attention]]);
  const detailEvents = liveTranscript(runId).events;
  const detail = { status: "ready", generatedAt: GEN, ...(await projectWorkerDetail({ run, snapshot, runsById: new Map([[run.runId, run]]), events: detailEvents, now: GEN_MS, env: {} })) };
  return bootActivityApp(t, { runId, snapshot, listBodies, detail, activityEvents });
}
const pushSay = (events, seq, text) => events.push({ type: "run.event", runId: events[0].runId, agentId: "glm-pro", seq, ts: iso(T0 + 1000 * seq), kind: "message", role: "assistant", parts: [{ type: "text", text }] });

test("N4 (242b round 7) the follow behaviour without the mark: the default follows (a new event enters at the top, no button); leaving the top holds the list and the floating '↑ N' count; the count, or scrolling back to the top, resumes", async (t) => {
  const events = liveTranscript("run_mode").events;
  const b = await modeApp(t, "run_mode", events);
  const sidebar = b.elements.sidebar;
  const list = byClass(sidebar, "act-list")[0];
  const pill = () => byClass(sidebar, "act-new-btn")[0] ?? null;
  const away = (top) => { sidebar.scrollTop = top; sidebar.scrollHeight = 1000; sidebar.clientHeight = 100; b.scroll(); };

  // Following is the default: no mark, no button, and the newest event enters at the top by itself.
  assert.equal(byClass(sidebar, "act-mode").length, 0);
  assert.equal(pill(), null, "following: nothing to click");
  pushSay(events, 4, "first live");
  await b.tick(5000);
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:4");

  // Leaving the top pauses — the next event waits behind the count and the list does not move.
  away(40);
  await settle();
  pushSay(events, 5, "held one");
  await b.tick(5000);
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:4", "the list does not move");
  const waiting = pill();
  assert.ok(waiting, "paused: the floating count");
  assert.equal(waiting.textContent, "↑ 1 new events");
  assert.ok(byClass(sidebar, "act-sticky")[0].contains(waiting), "the button hangs from the sticky bar at the top");
  assert.ok(!byClass(byClass(sidebar, "act-sticky")[0], "act-filter")[0].contains(waiting), "but is not a part of its row: the row is not made taller by it");
  assert.ok(!byClass(sidebar, "act-scroll")[0].contains(waiting), "and not among the rows");
  assert.equal(byClass(sidebar, "act-mode").length, 0, "and still no mark");

  // The count brings the held rows in and puts the reader at the top.
  b.clickOn(waiting);
  await b.tick();
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:5");
  assert.equal(sidebar.scrollTop, 0);
  assert.equal(pill(), null, "following again: the count is gone");

  // Scrolling back to the top by hand does the same.
  away(40);
  await settle();
  pushSay(events, 6, "held two");
  await b.tick(5000);
  assert.ok(pill(), "paused: the count");
  sidebar.scrollTop = 0;
  b.scroll();
  await b.tick();
  assert.equal(list.children[0].getAttribute("data-act-key"), "event:6", "what was held joined the list");
  assert.equal(pill(), null);
});

test("N6 (242b round 7) following is judged from the BEGINNING OF THE ACTIVITY LIST: the tab bar against the top of the column is following (and anything higher), one newest event further down pauses; the count brings the reader back to that place, not to the top of the column", async (t) => {
  const events = liveTranscript("run_zone").events;
  const b = await modeApp(t, "run_zone", events);
  const sidebar = b.elements.sidebar;
  const [head, top] = sidebar.children;
  const list = byClass(sidebar, "act-list")[0];
  const pill = () => byClass(sidebar, "act-new-btn")[0] ?? null;
  // The column as a browser lays it out: a 60px sticky head, the status panel 200px down and 160px tall, the tab bar right
  // under it — so the tab bar sits against the top of the column (under the head) at scrollTop 300; the newest event is 50px tall.
  const shape = () => {
    Object.defineProperty(head, "offsetHeight", { value: 60, configurable: true });
    Object.defineProperty(top, "offsetTop", { value: 200, configurable: true });
    Object.defineProperty(top, "offsetHeight", { value: 160, configurable: true });
    Object.defineProperty(list.children[0], "offsetHeight", { value: 50, configurable: true });
  };
  shape();
  const PIN = 300;
  const at = async (y) => {
    sidebar.scrollTop = y;
    sidebar.scrollHeight = 2000;
    sidebar.clientHeight = 500;
    shape(); // the browser knows the rows' heights before the scroll happens
    b.scroll();
    await settle();
    shape();
  };
  // A fresh event while the panel sits at `y`: applied at the top (following) or held behind the count (paused).
  let seq = 4;
  const arrives = async (y, text) => {
    await at(y);
    const mine = seq;
    seq += 1;
    pushSay(events, mine, text);
    await b.tick(5000);
    return { key: `event:${mine}`, applied: list.children[0].getAttribute("data-act-key") === `event:${mine}`, pill: pill() };
  };

  for (const [y, why] of [[0, "the top of the column"], [PIN - 120, "higher than the tab bar's place"], [PIN, "the tab bar against the top of the column, the newest event right under it"], [PIN + 49, "1px of the newest event still showing"]]) {
    const got = await arrives(y, `live at ${y}`);
    assert.ok(got.applied, `${why}: following — the new event enters at the top`);
    assert.equal(got.pill, null, `${why}: nothing waits`);
  }
  // One newest event further down: it has scrolled out of sight — paused.
  const held = await arrives(PIN + 50, "held while reading");
  assert.ok(!held.applied, "scrolled past the newest event: the new one waits");
  assert.equal(held.pill.textContent, "↑ 1 new events");

  // The count brings the reader to the tab bar's place (the newest event right under it) — not to the top of the column.
  b.clickOn(held.pill);
  await b.tick();
  assert.equal(sidebar.scrollTop, PIN, "the tab bar is against the top of the column");
  assert.equal(list.children[0].getAttribute("data-act-key"), held.key, "the held event joined the list at the top");
  assert.equal(pill(), null);

  // Reading by hand back to the tab bar's place: following again, what waited joins.
  await at(PIN + 200);
  const waiting = seq;
  seq += 1;
  pushSay(events, waiting, "held while reading by hand");
  await b.tick(5000);
  assert.equal(pill()?.textContent, "↑ 1 new events");
  await at(PIN);
  await b.tick();
  assert.equal(list.children[0].getAttribute("data-act-key"), `event:${waiting}`, "what was held joined the list");
  assert.equal(pill(), null);
});

test("N6b (242b round 7) coming back to the Activity tab from the brief re-judges following from the scroll position AT ONCE: the next event waits behind the count instead of entering at the top", async (t) => {
  const events = liveTranscript("run_back").events;
  const b = await modeApp(t, "run_back", events);
  const sidebar = b.elements.sidebar;
  const list = byClass(sidebar, "act-list")[0];
  const pill = () => byClass(sidebar, "act-new-btn")[0] ?? null;
  assert.equal(pill(), null, "following to begin with: nothing waits");
  // Leave for the brief, read it far down, come back: the column is scrolled — the return draw already pauses.
  const tabs = byClass(sidebar, "seg-btn");
  b.clickOn(tabs.find((button) => button.getAttribute("data-fk") === "tab:brief"));
  await b.tick();
  sidebar.scrollTop = 400;
  sidebar.scrollHeight = 2000;
  sidebar.clientHeight = 500;
  b.clickOn(byClass(sidebar, "seg-btn").find((button) => button.getAttribute("data-fk") === "tab:activity"));
  // The very drawing the click causes has paused (the follow zone): the next event waits, it does not enter at the top.
  const before = list.children[0].getAttribute("data-act-key");
  pushSay(events, 9, "waits after the return");
  await b.tick(5000);
  assert.ok(!sidebar.textContent.includes("waits after the return"), "paused at once: the event waits");
  assert.equal(list.children[0].getAttribute("data-act-key"), before, "the list did not move");
  assert.equal(pill()?.textContent, "↑ 1 new events");
});

test("N8 (237) the Activity tab's bar is ONE row: live and moving says nothing (no row of its own, no 'Live'); a stale, ended, polled feed says so in the bar; the 'N new events' button floats out of the flow, only while paused with something waiting", async (t) => {
  const events = liveTranscript("run_bar").events;
  const b = await modeApp(t, "run_bar", events);
  const sidebar = b.elements.sidebar;
  const sticky = () => byClass(sidebar, "act-sticky")[0];
  const bar = () => byClass(sticky(), "act-filter")[0];
  // Live (polled here: the harness has no stream) and moving.
  assert.equal(byClass(sidebar, "act-stream").length, 0, "no stream-status row any more");
  assert.deepEqual(sticky().children.map((node) => node.className.split(" ")[0]), ["act-filter-slot", "act-pill-slot"]);
  assert.deepEqual(bar().children.map((node) => node.className.split(" ")[0]), ["act-filter-group", "act-notes"], "filters, then the notes (this harness has no stream: the feed is polled, and says so) — no 动 / 静 mark since 242b round 7");
  assert.equal(byClass(bar(), "act-status")[0].textContent, "Refreshing every 5s");
  assert.equal(byClass(sidebar, "act-new-btn").length, 0, "moving: no button");
  assert.ok(!bar().textContent.includes("Live"));

  // Paused with something waiting: the button exists, in the bar's node but outside its row; the bar's row is not made taller by it.
  sidebar.scrollTop = 500;
  sidebar.scrollHeight = 2000;
  sidebar.clientHeight = 500;
  b.scroll();
  await settle();
  assert.equal(byClass(sidebar, "act-new-btn").length, 0, "paused with nothing waiting: no button");
  pushSay(events, 4, "waiting for the reader");
  await b.tick(5000);
  const pill = byClass(sidebar, "act-new-btn")[0];
  assert.ok(pill, "paused and a new event: the button");
  assert.equal(pill.tag, "button");
  assert.ok(sticky().contains(pill) && !bar().contains(pill), "it hangs from the sticky bar and is not part of the bar's row");
  assert.deepEqual(bar().children.map((node) => node.className.split(" ")[0]).includes("act-new-btn"), false);
  assert.match(cssRule(".act-new-btn"), /position:\s*absolute/, "out of the flow: it takes no room, nothing below it moves");
  assert.match(cssRule(".act-pill-slot"), /display:\s*contents/);
  assert.equal(pill.getAttribute("data-fk"), "act-resume", "reachable by keyboard like any button");
  // Back to following: the button goes, and no mark takes its place.
  b.clickOn(pill);
  await b.tick();
  assert.equal(byClass(sidebar, "act-new-btn").length, 0);
  assert.equal(byClass(sidebar, "act-mode").length, 0, "following: still no mark");
});

test("N8b (237) what the bar says when there is something to say: stale (attention colour, in the bar), ended, polled, loading, link rejected — and never the word Live", async () => {
  const { feed } = await openedFeed("run_x", everyType());
  const base = activity.buildActivityView(feed.get());
  const bar = (vm, lang = "en", sui = SUI()) => byClass(renderActivity(vm, lang, recorder(), sui, region()).root, "act-filter")[0];
  const said = (vm, lang) => byClass(bar(vm, lang), "act-status")[0];
  // Stale: in the bar, in the attention colour.
  const stale = { ...base, freshness: { kind: "stale", sinceMs: GEN_MS } };
  assert.equal(said(stale).textContent, `Stale since ${formatClock(GEN_MS)}`);
  assert.ok(said(stale).className.split(" ").includes("act-status-stale"));
  assert.match(cssRule(".act-status-stale"), /color:\s*var\(--warn\)/);
  assert.equal(said({ ...base, freshness: { kind: "stale", sinceMs: null } }).textContent, "Stale");
  // Ended, polled, loading, rejected.
  assert.equal(said({ ...base, freshness: { kind: "ended", sinceMs: null }, total: 9 }).textContent, "Ended · 9 events");
  assert.equal(said({ ...base, freshness: { kind: "ended", sinceMs: null }, total: 9 }, "zh").textContent, "已结束，共 9 条");
  assert.equal(said({ ...base, freshness: { kind: "polling", sinceMs: null } }).textContent, "Refreshing every 5s");
  assert.equal(said({ ...base, freshness: { kind: "polling", sinceMs: null } }, "zh").textContent, "每 5 秒刷新");
  assert.equal(said({ ...base, freshness: { kind: "loading", sinceMs: null }, problem: null }).textContent, "Loading…");
  assert.equal(said({ ...base, freshness: { kind: "loading", sinceMs: null }, problem: "unauthorized" }).textContent, "The dashboard server did not answer this page. Reload it; if that keeps failing, run wao dashboard restart in a terminal on this computer.");
  // Live: nothing — no status word, no notes block, no 'Live', and no mark (242b round 7), in either language.
  for (const lang of ["en", "zh"]) {
    const live = bar({ ...base, freshness: { kind: "live", sinceMs: null } }, lang);
    assert.equal(byClass(live, "act-status").length, 0);
    assert.equal(byClass(live, "act-notes").length, 0);
    assert.ok(!live.textContent.includes("Live") && !live.textContent.includes("实时"));
    assert.deepEqual(live.children.map((node) => node.className.split(" ")[0]), ["act-filter-group"], "only the four filters in the row");
  }
  // The copy result joins the same bar (no row of its own, and no mark after it).
  const copied = bar({ ...base, freshness: { kind: "live", sinceMs: null } }, "en", SUI({ eventCopy: { key: "event:2", result: "ok", ref: "run_x#0002" } }));
  assert.deepEqual(copied.children.map((node) => node.className.split(" ")[0]), ["act-filter-group", "act-notes"]);
  assert.equal(byClass(copied, "copy-status")[0].textContent, "Copied");
  const refused = bar({ ...base, freshness: { kind: "live", sinceMs: null } }, "en", SUI({ eventCopy: { key: "event:2", result: "fail", ref: "run_x#0002" } }));
  assert.equal(byClass(refused, "ref")[0].getAttribute("data-ref"), "event-copy:event:2", "the full reference is there to be selected");
  // The bar wraps instead of scrolling sideways.
  assert.match(cssRule(".act-filter"), /flex-wrap:\s*wrap/);
  assert.match(cssRule(".act-notes"), /flex-wrap:\s*wrap/);
});

test("N7 (237) the Markdown scan is linear and bounded: 64K '[' and a 60K-pipe table render in well under 200 ms, a table row keeps 32 columns, and the nodes of one render stop at 5000 — the rest is shown as plain text", () => {
  const run = (src) => {
    const started = performance.now();
    const out = mdOf(src);
    return { ms: performance.now() - started, out };
  };
  const all = (node) => {
    const nodes = [];
    node.walk((child) => nodes.push(child));
    return nodes;
  };
  // 64K opening brackets: the old scan walked to the end of the line from every one of them (seconds).
  const brackets = run("[".repeat(65536));
  assert.ok(brackets.ms < 200, `64K '[': ${brackets.ms.toFixed(0)} ms`);
  assert.equal(brackets.out.textContent, "[".repeat(65536), "the brackets are shown as the text they are");
  // Each of them has a "]" far away and no address: the same, with the far "]" in place.
  const farClose = run(`${"[".repeat(65000)}]${"(http://".repeat(500)}`);
  assert.ok(farClose.ms < 200, `64K '[' with a far ']': ${farClose.ms.toFixed(0)} ms`);
  // Every "]" opens an address that never ends: each address scan used to reach the end of the text.
  const open = run(`${"[a](http://".repeat(5000)}`);
  assert.ok(open.ms < 200, `addresses that never close: ${open.ms.toFixed(0)} ms`);
  assert.equal(open.out.textContent.length, "[a](http://".repeat(5000).length);
  // One row of 60 thousand pipes, as a table.
  const wide = run(`${"|".repeat(60000)}\n|---|\n${"|".repeat(60000)}`);
  assert.ok(wide.ms < 200, `a 60K-pipe table: ${wide.ms.toFixed(0)} ms`);
  const headCells = byTag(wide.out, "th");
  assert.equal(headCells.length, 32, "a row keeps 32 columns");
  assert.ok(byTag(wide.out, "td").length <= 32);
  // A wide row loses no words: columns past the 32nd are one last cell of plain text.
  const cols = Array.from({ length: 40 }, (_, i) => `c${i + 1}`);
  const row = run(`| ${cols.join(" | ")} |\n|${"---|".repeat(40)}\n| ${cols.join(" | ")} |`);
  assert.equal(byTag(row.out, "th").length, 32);
  assert.equal(byTag(row.out, "th")[31].textContent, cols.slice(31).join(" | "), "the rest of the row is plain text in the last cell");
  assert.equal(byTag(row.out, "th")[0].textContent, "c1");
  // Nodes stop at 5000; the rest of the text is shown, as plain text.
  const items = Array.from({ length: 20000 }, (_, i) => `- item ${i + 1}`).join("\n");
  const list = run(items);
  assert.ok(list.ms < 500, `20K list items: ${list.ms.toFixed(0)} ms`);
  const elements = all(list.out).filter((node) => node.tag !== undefined);
  assert.ok(elements.length <= 5200, `at most about 5000 nodes (got ${elements.length})`);
  assert.ok(list.out.textContent.includes("item 20000"), "the last item is there, as plain text");
  assert.ok(list.out.textContent.includes("item 1\n") || list.out.textContent.startsWith("item 1"), "and the first ones are drawn as a list");
  // Bold in a long line: the same cap.
  const bolds = run("**b** ".repeat(30000));
  assert.ok(bolds.ms < 500, `30K bold runs: ${bolds.ms.toFixed(0)} ms`);
  assert.ok(all(bolds.out).length <= 5200);
  assert.ok(bolds.out.textContent.startsWith("b b b"), "the first ones are drawn bold");
  assert.ok(bolds.out.textContent.trimEnd().endsWith("**b** **b** **b**"), "the rest is the plain text it was: nothing is lost");
  // What was Markdown stays Markdown below the limits.
  const small = mdOf("see [the docs](https://example.com/x) and **this** and `code`");
  assert.equal(byTag(small, "a")[0].getAttribute("href"), "https://example.com/x");
  assert.equal(byTag(small, "b")[0].textContent, "this");
  assert.equal(byTag(small, "code")[0].textContent, "code");
  assert.equal(byTag(mdOf("[x](javascript:alert(1))"), "a").length, 0, "a link to anything but http(s) is text");
});

test("N5 the 'N new events' hint floats over the list: absolute under the sticky bar, it pushes nothing; it rises 10px while fading in (#151) and the reduced-motion rule turns it off", () => {
  const rule = cssRule(".act-new-btn");
  assert.match(rule, /position:\s*absolute/, "it floats; the rows below do not move for it");
  assert.match(cssRule(".act-sticky"), /position:\s*sticky/, "its anchor sticks to the top while the panel scrolls");
  assert.match(rule, /top:\s*calc\(100% \+ 8px\)/, "right under the sticky bar");
  assert.match(rule, /margin:\s*0 auto/);
  assert.match(rule, /width:\s*fit-content/, "centred in the column, as wide as its words");
  assert.match(rule, /background:\s*var\(--accent\)/, "the accent (gold), never the attention colour");
  assert.match(rule, /color:\s*var\(--on-accent\)/);
  assert.doesNotMatch(rule, /var\(--warn\)/);
  assert.match(rule, /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/, "lifted by the one shadow token of the filter menu");
  assert.match(rule, /white-space:\s*nowrap/);
  assert.match(rule, /max-width:\s*calc\(100% - 2 \* var\(--pad\)\)/, "never wider than the column: no sideways scroll");
  assert.match(rule, /animation:\s*act-pill-in\s+250ms\s+var\(--ease\)/);
  assert.match(CSS, /@keyframes act-pill-in\s*\{[^}]*from\s*\{[^}]*opacity:\s*0[^}]*transform:\s*translateY\(10px\)/);
  const reducedAt = CSS.indexOf("@media (prefers-reduced-motion: reduce)");
  assert.ok(reducedAt > 0 && /animation:\s*none\s*!important/.test(CSS.slice(reducedAt)), "reduced motion turns every animation off");
});

test("N6 Markdown: each structure the dashboard knows becomes its own element, built from text nodes only", () => {
  const src = [
    "# One", "## Two", "### Three", "#### Four stays text", "",
    "plain line a", "plain line b", "",
    "- x", "- y", "", "1. first", "2. second", "",
    "> quoted words", "",
    "```", "keep **this** <b>as is</b>", "  indented", "```", "",
    "| name | n |", "|---|---|", "| a | **2** |", "| b | `c` |", "",
    "A **bold** word, `inline` code and [a link](https://example.com/a?b=1).",
  ].join("\n");
  const root = mdOf(src);
  assert.equal(firstClass(root), "md", "one container");
  const text = (tag) => byTag(root, tag).map((n) => n.textContent);
  assert.deepEqual(text("h1"), ["One"]);
  assert.deepEqual(text("h2"), ["Two"]);
  assert.deepEqual(text("h3"), ["Three"]);
  assert.ok(root.textContent.includes("#### Four stays text"), "four hashes are not a heading: the words stay as written");
  assert.deepEqual(text("ul"), ["xy"]);
  assert.deepEqual(byTag(byTag(root, "ul")[0], "li").map((n) => n.textContent), ["x", "y"]);
  assert.deepEqual(byTag(byTag(root, "ol")[0], "li").map((n) => n.textContent), ["first", "second"]);
  assert.deepEqual(text("blockquote"), ["quoted words"]);
  const pre = byTag(root, "pre")[0];
  assert.equal(pre.textContent, "keep **this** <b>as is</b>\n  indented", "a code block is its text, untouched");
  assert.equal(byTag(pre, "code").length, 1);
  const table = byTag(root, "table")[0];
  assert.deepEqual(byTag(table, "th").map((n) => n.textContent), ["name", "n"]);
  assert.deepEqual(byTag(table, "td").map((n) => n.textContent), ["a", "2", "b", "c"]);
  assert.equal(byTag(byTag(table, "td")[1], "b").length, 1, "bold works inside a cell");
  assert.equal(byTag(byTag(table, "td")[3], "code").length, 1, "and so does inline code");
  assert.equal(firstClass(table.parent), "md-scroll", "a table lives in its own horizontal scroller");
  const para = byTag(root, "p").find((n) => n.textContent.startsWith("A "));
  assert.deepEqual(byTag(para, "b").map((n) => n.textContent), ["bold"]);
  assert.deepEqual(byTag(para, "code").map((n) => n.textContent), ["inline"]);
  const link = byTag(para, "a")[0];
  assert.deepEqual([link.textContent, link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")], ["a link", "https://example.com/a?b=1", "_blank", "noopener noreferrer"]);
  assert.equal(byTag(root, "a").length, 1, "the only link is the one the words wrote");
  assert.equal(byTag(root, "script").length + byTag(root, "img").length, 0);
  // Empty words, one line, and a line that only looks like a heading all terminate and keep their words.
  assert.equal(mdOf("").children.length, 0);
  assert.equal(mdOf("#hashtag").textContent, "#hashtag");
  assert.equal(mdOf("one line").children.length, 1);
});

test("N7 Markdown: what is inside backticks is never formatted; a javascript: link is no link; markup is text; an unclosed or unrecognised shape stays as written", () => {
  const code = mdOf("`**not bold** [x](https://example.com)`");
  assert.deepEqual(byTag(code, "code").map((n) => n.textContent), ["**not bold** [x](https://example.com)"]);
  assert.equal(byTag(code, "b").length, 0, "no bold inside inline code");
  assert.equal(byTag(code, "a").length, 0, "no link inside inline code");
  const mixed = mdOf("**a** `b **c** d` **e**");
  assert.deepEqual(byTag(mixed, "b").map((n) => n.textContent), ["a", "e"]);
  assert.deepEqual(byTag(mixed, "code").map((n) => n.textContent), ["b **c** d"]);

  const bad = "[click me](javascript:alert(1)) and [ftp](ftp://example.com/x) and [rel](/local/path) and [data](data:text/html,x)";
  const links = mdOf(bad);
  assert.equal(byTag(links, "a").length, 0, "only http(s):// makes a link");
  assert.equal(links.textContent, bad, "the words are shown exactly as written");
  const ok = mdOf("[plain](http://example.com/x) and [secure](https://example.com/y)");
  assert.deepEqual(byTag(ok, "a").map((n) => n.getAttribute("href")), ["http://example.com/x", "https://example.com/y"]);
  for (const a of byTag(ok, "a")) assert.deepEqual([a.getAttribute("target"), a.getAttribute("rel")], ["_blank", "noopener noreferrer"]);

  const evil = "<script>alert(1)</script> <img src=x onerror=alert(2)> & <b>x</b>";
  const evilRoot = mdOf(evil);
  assert.equal(evilRoot.textContent, evil, "markup is drawn as the characters it is");
  assert.equal(byTag(evilRoot, "script").length + byTag(evilRoot, "img").length + byTag(evilRoot, "b").length, 0);
  const evilBlock = mdOf(`\`\`\`\n${evil}\n\`\`\``);
  assert.equal(byTag(evilBlock, "pre")[0].textContent, evil);

  // An unclosed fence is code to the end; a table needs its rule line; a lone pipe line is words.
  assert.equal(byTag(mdOf("```\nopen\nstill code"), "pre")[0].textContent, "open\nstill code");
  assert.equal(byTag(mdOf("| a | b |\n| c | d |"), "table").length, 0, "no rule line, no table");
  assert.equal(mdOf("| a | b |\n| c | d |").textContent.replace(/\s+/g, " "), "| a | b | | c | d |");
  assert.equal(byTag(mdOf("1) not a list"), "ol").length, 0);
  // Lines of one paragraph keep their line breaks (a worker's plain lines are not run together).
  assert.equal(byTag(mdOf("line a\nline b"), "p")[0].textContent, "line a\nline b");
  assert.match(cssRule(".md p"), /white-space:\s*pre-line/);
});

test("N7c Markdown: a line of three or more dashes is a rule; a table's rule line, dashes in a code block and two dashes are not", () => {
  const root = mdOf("above\n---\nbelow\n\n-----\n| a | b |\n| --- | --- |\n| 1 | 2 |\n```\n---\n```\n--");
  assert.deepEqual(root.children.map((child) => child.tag), ["p", "hr", "p", "hr", "div", "pre", "p"]);
  assert.equal(byTag(root, "table").length, 1);
  assert.deepEqual([byTag(root, "pre")[0].textContent, root.children[6].textContent], ["---", "--"]);
});

test("N7d Markdown: a line of backticks with text of its own loses nothing; a longer fence holds a shorter one; a long cell is marked", () => {
  assert.ok(mdOf("```npm test``` runs the suite\nnext").textContent.includes("npm test"), "not taken for a fence");
  assert.ok(mdOf("```npm test``` runs the suite\nnext").textContent.includes("runs the suite\nnext"));
  const trailing = mdOf("```\na\n``` after\nb\n```\nend");
  assert.deepEqual(trailing.children.map((child) => [child.tag, child.textContent]), [["pre", "a\n``` after\nb"], ["p", "end"]], "a fence with words after it does not close");
  const nested = mdOf("````md\n```js\nx\n```\n````\nend");
  assert.deepEqual(nested.children.map((child) => [child.tag, child.textContent]), [["pre", "```js\nx\n```"], ["p", "end"]]);
  const cells = byTag(mdOf("| a | b |\n| - | - |\n| ok | 这是一段比较长的中文说明文字，不该被挤成一条 |"), "td");
  assert.deepEqual(cells.map((cell) => cell.className), ["", "md-long"]);
});

test("N7b Markdown: a bold may wrap inline code — the bold is drawn with the code inside it; everything else renders as before", () => {
  // The brief's shape: `**`tools/x.py::f`** — text` used to show raw stars, because the code span was
  // cut out before bold was looked for.
  const wrapped = mdOf("**`tools/x.py::f`** — text");
  const bold = byTag(wrapped, "b");
  assert.equal(bold.length, 1, "one bold");
  assert.deepEqual(byTag(bold[0], "code").map((n) => n.textContent), ["tools/x.py::f"], "the code span is inside the bold");
  assert.equal(wrapped.textContent, "tools/x.py::f — text", "no star is left and the words are kept");
  // Text and code mixed inside one bold, in order, strings only through text nodes.
  const mixed = mdOf("**run `npm test` then `lint`**");
  assert.deepEqual(
    byTag(mixed, "b")[0].children.map((child) => (child.nodeType === 3 ? child.textContent : `<code>${child.textContent}</code>`)),
    ["run ", "<code>npm test</code>", " then ", "<code>lint</code>"],
  );
  // Two bolds in one line, the first wrapping code (the old order cut the first bold open).
  const two = mdOf("**one `1`** and **two**");
  assert.deepEqual(byTag(two, "b").map((n) => n.textContent), ["one 1", "two"]);
  // Where a code span starts first, its stars are its text and the later bold still works (as before).
  const codeFirst = mdOf("`**x**` and **y**");
  assert.deepEqual(byTag(codeFirst, "code").map((n) => n.textContent), ["**x**"]);
  assert.deepEqual(byTag(codeFirst, "b").map((n) => n.textContent), ["y"]);
  // An unclosed bold stays as typed.
  const unclosed = mdOf("**a `b` c");
  assert.equal(byTag(unclosed, "b").length, 0, "no bold without its closing **");
  // A bold in a link's label stays inside the link: the link is found first, as before.
  const link = mdOf("[**bold label**](https://example.com/x)");
  assert.equal(byTag(link, "a")[0].getAttribute("href"), "https://example.com/x");
  assert.deepEqual(byTag(link, "a")[0].children.map((child) => child.tag).filter((tag) => tag === "b"), ["b"]);
  assert.equal(byTag(link, "b")[0].textContent, "bold label");
  // Code in a label is drawn inside the link; a "]" or an address end inside a code span closes nothing.
  const coded = mdOf("[`a]b`](https://example.com/y) and [x `](https://example.com/z)` y");
  assert.deepEqual(byTag(coded, "a").map((n) => n.getAttribute("href")), ["https://example.com/y"]);
  assert.deepEqual(byTag(coded, "code").map((n) => n.textContent), ["a]b", "](https://example.com/z)"]);
  // Hostile lines of a few hundred KB: quick, never thrown on, within the node budget, and no word is lost.
  for (const [name, part, times] of [["bold with code", "**`x`** ", 30000], ["code spans", "`a` ", 100000], ["links cut short", "[a](", 100000], ["stars and ticks", "**`", 100000]]) {
    const source = part.repeat(times);
    const started = performance.now();
    const root = mdOf(source);
    assert.ok(performance.now() - started < 500, `${name}: fast`);
    assert.ok(["b", "code", "a"].reduce((sum, tag) => sum + byTag(root, tag).length, 0) <= markdown.MAX_NODES, `${name}: bounded`);
    assert.ok(root.textContent.endsWith(source.slice(-30)), `${name}: past the budget the rest is the text it was`);
  }
});

test("N8 Markdown scrolls inside its own boxes: tables and code blocks never widen the page", () => {
  assert.match(cssRule(".md-scroll"), /overflow-x:\s*auto/);
  assert.match(cssRule(".md-scroll"), /max-width:\s*100%/);
  assert.match(cssRule(".md pre"), /overflow-x:\s*auto/);
  assert.match(cssRule(".md pre"), /max-width:\s*100%/);
  assert.match(cssRule(".md"), /overflow-wrap:\s*anywhere/);
  assert.match(cssRule(".md"), /min-width:\s*0/);
  assert.match(cssRule(".md th, .md td"), /border:\s*1px solid var\(--line2\)/);
  assert.match(cssRule(".md blockquote"), /border-left:\s*2px solid var\(--accent-line\)/);
  assert.match(cssRule(".md h2"), /color:\s*var\(--accent\)/);
});

test("N9 a worker's message is drawn as Markdown: headings, lists, code and bold are elements; the excerpt's 'more' stays; other rows stay plain", async () => {
  const b = transcript("run_md");
  say(b, T0 + 1000, "# Plan\n- step **one**\n- step `two`\nsee [docs](https://example.com/d)\n```\nnpm test\n```\ntail 8\ntail 9");
  b.clock(T0 + 2000).add("run.event", { kind: "command", command: "echo **x**", toolCallId: "c1", exitCode: 0 });
  const { feed } = await openedFeed("run_md", b.events);
  const vm = activity.buildActivityView(feed.get());
  const { root } = renderActivity(vm);
  const row = rowByKey(root, "event:2");
  const md = byClass(row, "md")[0];
  assert.ok(md, "the message body is a Markdown block");
  assert.equal(byClass(row, "act-body")[0].children[0].children[0], md, "inside the message's own box");
  assert.deepEqual(byTag(md, "h1").map((n) => n.textContent), ["Plan"]);
  assert.deepEqual(byTag(byTag(md, "ul")[0], "li").map((n) => n.textContent), ["step one", "step two"]);
  assert.equal(byTag(md, "b").length, 1);
  assert.equal(byTag(md, "a").length, 1, "an external link is the one place an <a> may appear");
  assert.equal(byTag(md, "pre")[0].textContent, "npm test");
  assert.ok(byClass(row, "act-more").length === 1, "the excerpt still offers the rest");
  assert.equal(byClass(row, "act-line").length, 0, "no plain line blocks for a message any more");
  // A command's words are never Markdown.
  const cmd = rowByKey(root, "event:3");
  assert.equal(byClass(cmd, "md").length, 0);
  assert.match(cmd.textContent, /echo \*\*x\*\*/);

  // The opened full text of a message is Markdown too, with the pager still under it.
  assert.equal(feed.openFull("event:2"), true);
  await settle();
  const full = renderActivity(activity.buildActivityView(feed.get())).root;
  const block = byClass(rowByKey(full, "event:2"), "act-full-block")[0];
  assert.ok(byClass(block, "md").length === 1 && byTag(block, "h1").length === 1, "the full text is drawn as Markdown");
  assert.equal(byClass(block, "act-pager").length, 1);
  assert.equal(byTag(block, "pre").length, 1, "the only <pre> is the Markdown code block");
});

test("第 313 批: 思考正文默认折叠成一行（思考 + 首行摘要），点击展开全文，truncated 标已截断，<script> 等一律按纯文本显示", async () => {
  const b = transcript("run_think_ui");
  b.clock(T0 + 1000).add("run.event", { kind: "thinking" }); // 无正文：不进时间线
  b.clock(T0 + 2000).add("run.event", {
    kind: "thinking",
    text: "First insight <script>alert(1)</script>\nSecond detail line <b>bold</b>",
    truncated: true,
  });
  b.clock(T0 + 3000).add("run.event", {
    kind: "thinking",
    text: "Short standalone thought",
  });
  const { feed } = await openedFeed("run_think_ui", b.events);

  const vmCollapsed = activity.buildActivityView(feed.get());
  assert.equal(vmCollapsed.rows.filter((r) => r.code === "THINK").length, 2, "only thinking events with text appear");

  const zhCollapsed = renderActivity(vmCollapsed, "zh");
  const rows = rowsOf(zhCollapsed.root);
  const firstRow = rows.find((node) => node.textContent.includes("First insight"));
  assert.ok(firstRow, "thinking row rendered");
  assert.equal(byClass(firstRow, "act-code")[0].textContent, "THINK");
  const btn = byClass(firstRow, "act-think-btn")[0];
  assert.equal(btn.getAttribute("aria-expanded"), "false");
  assert.equal(byClass(btn, "act-think-label")[0].textContent, "思考");
  assert.equal(byClass(btn, "act-think-sum")[0].textContent, "First insight <script>alert(1)</script>");
  assert.equal(byClass(firstRow, "act-think-text").length, 0, "collapsed does not render full text yet");
  assert.equal(byTag(firstRow, "script").length, 0, "<script> never parsed as element");

  // Click to expand: toggles row, reveals full plain-text <pre>, and marks truncated
  btn.click();
  assert.deepEqual(zhCollapsed.actions.calls.pop(), ["toggleActivityRow", firstRow.getAttribute("data-act-key")]);
  assert.equal(feed.toggleRow(firstRow.getAttribute("data-act-key")), true);
  const vmExpanded = activity.buildActivityView(feed.get());
  const zhExpanded = renderActivity(vmExpanded, "zh");
  const openFirst = rowByKey(zhExpanded.root, firstRow.getAttribute("data-act-key"));
  assert.equal(byClass(openFirst, "act-think-btn")[0].getAttribute("aria-expanded"), "true");
  const pre = byClass(openFirst, "act-think-text")[0];
  assert.equal(pre.textContent, "First insight <script>alert(1)</script>\nSecond detail line <b>bold</b>");
  assert.equal(byTag(openFirst, "script").length, 0, "expanded text stays plain text");
  assert.equal(byTag(openFirst, "b").length, 0, "<b> inside thinking is never parsed as HTML");
  assert.equal(byClass(openFirst, "act-omitted")[0].textContent, "已截断");

  // Non-truncated thinking row in English
  const secondRow = rows.find((node) => node.textContent.includes("Short standalone thought"));
  feed.toggleRow(secondRow.getAttribute("data-act-key"));
  const enExpanded = renderActivity(activity.buildActivityView(feed.get()), "en");
  const openSecond = rowByKey(enExpanded.root, secondRow.getAttribute("data-act-key"));
  assert.equal(byClass(openSecond, "act-think-label")[0].textContent, "Thinking");
  assert.equal(byClass(openSecond, "act-think-text")[0].textContent, "Short standalone thought");
  assert.equal(byClass(openSecond, "act-omitted").length, 0, "not truncated -> no marker");
});

test("第 313 批: 思考夹在工具调用与输出之间（TOOL, THINK, OUT 及连续多条 THINK）时保持原顺序而不颠倒", async () => {
  const b = transcript("run_tool_think_out");
  b.clock(T0 + 1000).add("run.event", { kind: "tool_use", toolCallId: "t1", tool: "Read", input: { file: "a.js" } });
  b.clock(T0 + 2000).add("run.event", { kind: "thinking", text: "First thinking step" });
  b.clock(T0 + 2500).add("run.event", { kind: "thinking", text: "Second thinking step" });
  b.clock(T0 + 3000).add("run.event", { kind: "tool_result", toolCallId: "t1", tool: "Read", output: "line 1\n" });
  b.clock(T0 + 4000).add("run.event", { kind: "message", parts: [{ type: "text", text: "after" }] });
  const { feed } = await openedFeed("run_tool_think_out", b.events);
  const { root } = renderActivity(activity.buildActivityView(feed.get()), "zh");
  assert.deepEqual(
    rowsOf(root).map((node) => {
      const code = byClass(node, "act-code")[0].textContent;
      return code === "THINK" ? `THINK:${byClass(node, "act-think-sum")[0].textContent}` : code;
    }),
    ["MSG", "TOOL", "THINK:First thinking step", "THINK:Second thinking step", "OUT"],
    "最新块 MSG 在前；TOOL → THINK1 → THINK2 → OUT 保持按顺序并入而不颠倒",
  );
});
