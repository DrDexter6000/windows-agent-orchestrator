// test/isolation-infra/ownerDashboardV2Brief.test.js
//
// Batch 239: the Brief tab of the worker detail lists the task's whole lineage, and a tab / Activity
// filter click no longer throws the detail column back to the top.
//
// The view model and the body come from the real server projection (projectWorkerDetail) over
// fixture transcripts; the view is drawn with the real sidebarview into a tiny in-memory DOM.
//
// Sections:
//   F  the Brief tab: latest expanded, the earlier rounds folded, a header click toggles; a single
//      entry is drawn exactly as before (no header); the omitted-oldest note; both languages.
//   S  the scroll place: the column stays at the tab bar's pinned place across a tab click and an
//      Activity filter click; higher up it does not move at all.

import { test, after } from "node:test";
import assert from "node:assert/strict";

import { projectWorkerDetail } from "../../src/application/ownerWorkerDetail.js";
import { formatWhen } from "../../src/owner-dashboard/v2/i18n.js";

// ===== a tiny in-memory DOM (the few methods the views use) =====

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}

class FakeNode {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = new Map(); this.listeners = new Map();
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1; this.value = "";
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.style = {};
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
  closest() { return null; }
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
  createTextNode: (text) => new FakeText(text),
  body: new FakeNode("body"),
};
globalThis.document = fakeDocument;
globalThis.window = { getSelection: () => ({ rangeCount: 0, isCollapsed: true }) };
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderSidebar, keepTabBarPlace } = await import("../../src/owner-dashboard/v2/sidebarview.js");
const { buildSidebar } = await import("../../src/owner-dashboard/v2/detail.js");

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const region = (tag = "div") => { const node = new FakeNode(tag); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    ...Object.fromEntries(["setFilter", "setQuery", "toggleStarting", "openRun", "openWorker", "closeRun", "setTab", "toggleFiles", "toggleImage", "toggleBrief", "copyWorkerRef", "resize", "scroll"].map((n) => [n, rec(n)])),
  };
};
const SUI = (over = {}) => ({ tab: null, filesOpen: false, imageOpen: null, copy: null, briefOpen: {}, ...over });

// ===== the server projection over fixture transcripts =====

const GEN = "2026-12-07T15:00:00.000Z";
const GEN_MS = Date.parse(GEN);
const T0 = Date.parse("2026-12-07T09:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function builder(runId, { agentId = "glm-pro", at = T0 } = {}) {
  const events = [];
  let seq = 0;
  let clock = at;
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

function head(b, { at = T0, prompt = null, parentRunId = null, rootRunId = null } = {}) {
  b.clock(at).add("run.background_submitted", {
    background: true,
    cwd: "/fixture/repo",
    deliveryRequested: false,
    project: { kind: "project", rulesVersion: "td190-r3", key: "/fixture/repo", bucket: "shop-api" },
    ...(parentRunId === null ? {} : { continuation: true, parentRunId, rootRunId }),
  });
  b.add("run.state_change", { from: null, to: "pending", reason: "background_spawned" });
  b.clock(at + 1000).add("run.started", { backend: "claude-code", cwd: "/fixture/repo", laneId: "glm-pro", roleId: "coder", resolvedFrom: "explicit" });
  if (prompt !== null) b.clock(at + 2000).add("prompt.sent", { prompt });
}

function snapRun(runId, over = {}) {
  return {
    runId, project: { slug: "shop-api", name: "shop-api" }, availability: "ok", state: "completed", terminal: true,
    liveness: "terminal", stage: "terminal", agentId: "glm-pro", laneId: "glm-pro", roleId: "coder",
    deliveryRequested: false, title: `title of ${runId}`, taskType: "code", startedAt: iso(T0), terminalAt: iso(T0 + 5000),
    stageSince: iso(T0), lastEffectAt: iso(T0 + 4000), quietSince: null, quietSinceSeq: null, lastVitalAt: null,
    lastHeartbeatAt: null, lastProcessActiveAt: null, retryOf: null, parentRunId: null, delivery: null, failure: null,
    capacity: null, lineageRootRunId: runId, lineageRootConflict: false, supersessionUndeterminable: false,
    legalDecision: null, supersededByRunId: null, ...over,
  };
}

async function bodyOf({ run, events, runs = [run], readRunEvents = null }) {
  const dto = await projectWorkerDetail({
    run, snapshot: { generatedAt: GEN, projects: [], runs, consults: [] },
    runsById: new Map(runs.map((r) => [r.runId, r])), events, now: GEN_MS, env: {},
    ...(readRunEvents === null ? {} : { readRunEvents }),
  });
  return { status: "ready", generatedAt: GEN, ...dto };
}

const panelOf = (body) => buildSidebar({ feed: { runId: body.runId, epoch: 1, phase: "ready", body, problem: null }, open: { runId: body.runId, note: null }, nowMs: GEN_MS });
const panelRoot = (vm, lang = "en", sui = SUI(), actions = recorder()) => {
  const root = region("aside");
  renderSidebar(root, vm, lang, sui, [], {}, actions);
  return { root, actions };
};

/** A three-round task with one in-flight correction in round 2: four entries. */
async function lineageBody(open = "last") {
  const root = snapRun("run_f_root", { lineageRootRunId: "run_f_root" });
  const c1 = snapRun("run_f_c1", { parentRunId: "run_f_root", lineageRootRunId: "run_f_root" });
  const c2 = snapRun("run_f_c2", { parentRunId: "run_f_c1", lineageRootRunId: "run_f_root" });
  const rootEvents = builder("run_f_root");
  head(rootEvents, { prompt: "# 原任务书\n第一步" });
  const c1Events = builder("run_f_c1");
  head(c1Events, { at: T0 + 60_000, prompt: "# 续修\n第二步", parentRunId: "run_f_root", rootRunId: "run_f_root" });
  c1Events.clock(T0 + 70_000).add("run.correction_requested", { correctionId: "corr_f1", prompt: "# 纠偏\n把第二步改掉" });
  c1Events.clock(T0 + 71_000).add("run.correction_delivered", { correctionId: "corr_f1" });
  c1Events.clock(T0 + 90_000).add("run.correction_continued", { correctionId: "corr_stop", childRunId: "run_f_c2" });
  const c2Events = builder("run_f_c2");
  head(c2Events, { at: T0 + 100_000, prompt: "# 先停再续\n第三步", parentRunId: "run_f_c1", rootRunId: "run_f_root" });
  const events = new Map([["run_f_root", rootEvents.events], ["run_f_c1", c1Events.events], ["run_f_c2", c2Events.events]]);
  const openRun = open === "root" ? root : c2;
  return bodyOf({ run: openRun, events: openRun === root ? rootEvents.events : c2Events.events, runs: [root, c1, c2], readRunEvents: async (runId) => events.get(runId) ?? null });
}

const titleOf = (vm, index, lang = "en") => {
  const entry = vm.brief.entries[index];
  const source = { original: "Original brief", continuation: "Continuation", stop_then_continue: "Stop then continue", correction: "Correction" }[entry.source];
  const sourceZh = { original: "原任务书", continuation: "续修", stop_then_continue: "先停再续", correction: "纠偏" }[entry.source];
  const round = `${lang === "zh" ? "第" : "Round"} ${entry.round}`;
  const time = formatWhen(entry.atMs, vm.refMs);
  const base = lang === "zh" ? `${round} 轮 · ${sourceZh} · ${time}` : `${round} · ${source} · ${time}`;
  // The whole lineage is listed; the round the panel is open on says so (Owner 240b).
  return entry.current ? `${base}${lang === "zh" ? " · 当前打开的这一轮" : " · this round"}` : base;
};

// =====================================================================
// F) THE BRIEF TAB
// =====================================================================

test("F1 (239) the brief lists the whole lineage: the latest is expanded, the earlier rounds are folded, each header names round/source/time, a click toggles it; both languages", async () => {
  const vm = panelOf(await lineageBody());
  assert.deepEqual(vm.brief.entries.map((e) => e.source), ["original", "continuation", "correction", "stop_then_continue"]);
  assert.deepEqual(vm.brief.entries.map((e) => e.round), [1, 2, 2, 3]);
  assert.deepEqual(vm.brief.entries.map((e) => e.current), [false, false, false, true], "the open round is marked; the earlier ones are not");

  const { root, actions } = panelRoot(vm, "en", SUI({ tab: "brief" }));
  const heads = byClass(root, "brief-entry-head");
  assert.equal(heads.length, 4, "one header per entry (more than one entry: the titles are shown)");
  assert.deepEqual(heads.map((n) => n.textContent.replace(/\s+/g, " ").trim()), [0, 1, 2, 3].map((i) => titleOf(vm, i)));
  assert.deepEqual(heads.map((n) => n.getAttribute("aria-expanded")), ["false", "false", "false", "true"], "only the latest is open");
  assert.equal(byClass(root, "md").length, 1, "one body on screen: the latest");
  assert.ok(byClass(root, "md")[0].textContent.includes("第三步"), "the body shown is the newest prompt");
  assert.equal(actions.calls.length, 0, "drawing is not clicking");

  // A click opens an earlier round; the latest stays open (each title owns its own fold).
  heads[0].click();
  assert.deepEqual(actions.calls.pop(), ["toggleBrief", 0, true]);
  const opened = panelRoot(vm, "en", SUI({ tab: "brief", briefOpen: { 0: true } }));
  assert.deepEqual(byClass(opened.root, "brief-entry-head").map((n) => n.getAttribute("aria-expanded")), ["true", "false", "false", "true"]);
  assert.deepEqual(byClass(opened.root, "md").map((n) => n.textContent.includes("第一步") || n.textContent.includes("第三步")), [true, true]);
  // A click on the latest folds it.
  byClass(opened.root, "brief-entry-head")[3].click();
  assert.deepEqual(opened.actions.calls.pop(), ["toggleBrief", 3, false]);
  const folded = panelRoot(vm, "en", SUI({ tab: "brief", briefOpen: { 0: true, 3: false } })).root;
  assert.deepEqual(byClass(folded, "brief-entry-head").map((n) => n.getAttribute("aria-expanded")), ["true", "false", "false", "false"]);
  assert.equal(byClass(folded, "md").length, 1, "only the first round is open now");

  // Chinese: the same data, the plain-language words.
  const zh = panelRoot(vm, "zh", SUI({ tab: "brief" })).root;
  assert.deepEqual(byClass(zh, "brief-entry-head").map((n) => n.textContent.replace(/\s+/g, " ").trim()), [0, 1, 2, 3].map((i) => titleOf(vm, i, "zh")));
  assert.match(byClass(zh, "brief-entry-head")[2].textContent, /纠偏/);
});

test("F1b (240b) opening the FIRST round lists the whole lineage too — its later rounds and their corrections included — and marks the open one", async () => {
  const vm = panelOf(await lineageBody("root"));
  assert.deepEqual(vm.brief.entries.map((e) => [e.source, e.round]), [
    ["original", 1], ["continuation", 2], ["correction", 2], ["stop_then_continue", 3],
  ], "opening round 1 still lists rounds 2 and 3");
  assert.deepEqual(vm.brief.entries.map((e) => e.current), [true, false, false, false], "round 1 is the open one");
  assert.equal(vm.brief.complete, true, "every round was readable");
  const { root } = panelRoot(vm, "en", SUI({ tab: "brief" }));
  assert.equal(byClass(root, "brief-entry-head").length, 4, "four headers, as on the last round");
  assert.match(byClass(root, "brief-entry-head")[0].textContent, /this round$/, "the open round says so");
  const zh = panelRoot(vm, "zh", SUI({ tab: "brief" })).root;
  assert.match(byClass(zh, "brief-entry-head")[0].textContent, /当前打开的这一轮$/);
});

test("F2 (239) one entry is drawn exactly as before: Markdown directly, no header; its cut note stays; a single correction with no stored body says so instead of guessing", async () => {
  const run = snapRun("run_f_one");
  const b = builder("run_f_one");
  head(b, { prompt: "# 唯一一条\n正文里的 **强调**" });
  const body = await bodyOf({ run, events: b.events });
  const { root } = panelRoot(panelOf(body), "en", SUI({ tab: "brief" }));
  assert.equal(byClass(root, "brief-entry-head").length, 0, "one entry: no title strip");
  assert.equal(byClass(root, "md").length, 1);
  assert.equal(byTag(root, "h1")[0].textContent, "唯一一条");
  assert.equal(byTag(root, "b")[0].textContent, "强调");

  // The cut note is the old one, with no fold in front of it.
  const longRun = snapRun("run_f_long");
  const long = builder("run_f_long");
  head(long, { prompt: `# 长任务书\n${"x".repeat(70_000)}` });
  const cutRoot = panelRoot(panelOf(await bodyOf({ run: longRun, events: long.events })), "en", SUI({ tab: "brief" })).root;
  assert.match(cutRoot.textContent, /Showing the first 65536 of \d+ characters\./);

  // A correction body that is not on disk: the one entry still names the round, time and correction id.
  const corrRun = snapRun("run_f_corr");
  const corr = builder("run_f_corr");
  head(corr, { at: T0 + 60_000, prompt: "# 原任务书\n正文" });
  corr.clock(T0 + 70_000).add("run.correction_delivered", { correctionId: "corr_only" });
  const corrBody = await bodyOf({ run: corrRun, events: corr.events });
  assert.deepEqual(corrBody.brief.entries.map((e) => [e.source, e.correctionId, e.present]), [["original", null, true], ["correction", "corr_only", false]]);
  const corrRoot = panelRoot(panelOf(corrBody), "en", SUI({ tab: "brief" })).root;
  assert.equal(byClass(corrRoot, "brief-entry-head").length, 2, "two entries: the header rule is the one for several entries");
  assert.match(byClass(corrRoot, "brief-entry-head")[1].textContent, / · Correction · /);
  assert.match(corrRoot.textContent, /corr_only/, "the correction id is given with the bodyless entry");
  assert.match(corrRoot.textContent, /not stored/i);

  // One bodyless correction ALONE: no header, but the id and the "no text" line are there.
  const soloRun = snapRun("run_f_solo");
  const solo = builder("run_f_solo");
  solo.clock(T0 + 10_000).add("run.correction_delivered", { correctionId: "corr_solo" });
  const soloBody = await bodyOf({ run: soloRun, events: solo.events });
  const soloRoot = panelRoot(panelOf(soloBody), "en", SUI({ tab: "brief" })).root;
  assert.equal(byClass(soloRoot, "brief-entry-head").length, 0);
  assert.match(soloRoot.textContent, /corr_solo/);
  assert.match(soloRoot.textContent, /not stored/i);
});

test("F4 (239) a correction's title tells whether the worker got it: delivered = 纠偏, pending/claimed = 纠偏 · 还没送达, failed/rejected = 纠偏 · 没送达 in the bad colour; a lone correction says it without a header", async () => {
  const run = snapRun("run_f_status");
  const b = builder("run_f_status");
  head(b, { prompt: "# 原任务书" });
  b.clock(T0 + 10_000).add("run.correction_requested", { correctionId: "c_delivered", prompt: "# 已送达" });
  b.clock(T0 + 10_010).add("run.correction_delivered", { correctionId: "c_delivered" });
  b.clock(T0 + 20_000).add("run.correction_requested", { correctionId: "c_pending", prompt: "# 排队中" });
  b.clock(T0 + 30_000).add("run.correction_requested", { correctionId: "c_claimed", prompt: "# 已领取" });
  b.clock(T0 + 30_010).add("run.correction_claimed", { correctionId: "c_claimed" });
  b.clock(T0 + 40_000).add("run.correction_requested", { correctionId: "c_failed", prompt: "# 送失败" });
  b.clock(T0 + 40_010).add("run.correction_delivery_failed", { correctionId: "c_failed", reason: "send_failed" });
  b.clock(T0 + 50_000).add("run.correction_requested", { correctionId: "c_rejected", prompt: "# 被拒" });
  b.clock(T0 + 50_010).add("run.correction_rejected", { correctionId: "c_rejected", reason: "terminal_race" });
  const vm = panelOf(await bodyOf({ run, events: b.events }));
  assert.deepEqual(vm.brief.entries.slice(1).map((entry) => entry.status), ["delivered", "pending", "claimed", "delivery_failed", "rejected"]);

  const { root } = panelRoot(vm, "en", SUI({ tab: "brief" }));
  const heads = byClass(root, "brief-entry-head");
  const titles = heads.map((head) => byClass(head, "brief-entry-ttl")[0]);
  assert.match(titles[1].textContent, / · Correction · /, "delivered: just Correction");
  assert.match(titles[2].textContent, / · Correction · not delivered yet · /, "pending");
  assert.match(titles[3].textContent, / · Correction · not delivered yet · /, "claimed");
  assert.match(titles[4].textContent, / · Correction · not delivered · /, "delivery_failed");
  assert.match(titles[5].textContent, / · Correction · not delivered · /, "rejected");
  assert.deepEqual(titles.map((title) => title.className.split(" ").includes("tone-bad")), [false, false, false, false, true, true], "only failed / rejected carry the bad colour");

  const zh = panelRoot(vm, "zh", SUI({ tab: "brief" })).root;
  const zhTitles = byClass(zh, "brief-entry-head").map((head) => byClass(head, "brief-entry-ttl")[0]);
  assert.match(zhTitles[1].textContent, / · 纠偏 · /);
  assert.match(zhTitles[2].textContent, / · 纠偏 · 还没送达 · /);
  assert.match(zhTitles[4].textContent, / · 纠偏 · 没送达 · /);
  assert.ok(zhTitles[4].className.split(" ").includes("tone-bad"));

  // One correction alone: no header, but the delivery state is still said (with the bad colour when failed).
  const soloRun = snapRun("run_f_status_solo");
  const solo = builder("run_f_status_solo");
  solo.clock(T0 + 10_000).add("run.correction_requested", { correctionId: "c_solo", prompt: "# 单独一条" });
  solo.clock(T0 + 10_010).add("run.correction_delivery_failed", { correctionId: "c_solo", reason: "send_failed" });
  const soloRoot = panelRoot(panelOf(await bodyOf({ run: soloRun, events: solo.events })), "en", SUI({ tab: "brief" })).root;
  assert.equal(byClass(soloRoot, "brief-entry-head").length, 0);
  assert.match(byClass(soloRoot, "brief-entry-status")[0].textContent, /Correction · Not delivered/);
  assert.ok(byClass(soloRoot, "brief-entry-status")[0].className.split(" ").includes("tone-bad"));
});

test("F3 (239) entries left out by the caps are said so, with how many of how many — never silently", async () => {
  const run = snapRun("run_f_cut");
  const b = builder("run_f_cut");
  head(b, { prompt: "# 原任务书" });
  for (let i = 1; i <= 24; i += 1) {
    b.clock(T0 + i * 1000).add("run.correction_requested", { correctionId: `corr_cut${i}`, prompt: `# 第 ${i} 次` });
    b.clock(T0 + i * 1000 + 100).add("run.correction_delivered", { correctionId: `corr_cut${i}` });
  }
  const vm = panelOf(await bodyOf({ run, events: b.events }));
  assert.deepEqual([vm.brief.total, vm.brief.omitted, vm.brief.omittedReason], [25, 5, "count"]);
  const { root } = panelRoot(vm, "en", SUI({ tab: "brief" }));
  assert.match(byClass(root, "brief-omitted")[0].textContent, /5 of 25/);
  const zh = panelRoot(vm, "zh", SUI({ tab: "brief" })).root;
  assert.match(byClass(zh, "brief-omitted")[0].textContent, /5/);
  assert.match(byClass(zh, "brief-omitted")[0].textContent, /25/);
});

// =====================================================================
// S) THE SCROLL PLACE
// =====================================================================

/** The column as the browser lays it out: 60px sticky head, a 160px status panel ending 360px down. */
function shape(root) {
  const [head, top] = root.children;
  Object.defineProperty(head, "offsetHeight", { value: 60, configurable: true });
  Object.defineProperty(top, "offsetTop", { value: 200, configurable: true });
  Object.defineProperty(top, "offsetHeight", { value: 160, configurable: true });
}
const PIN = 300; // 200 + 160 - 60

function scrollRoot(vm) {
  const actions = recorder();
  const root = region("aside");
  renderSidebar(root, vm, "en", SUI({ tab: "activity" }), [], {}, actions);
  shape(root);
  return { root, actions };
}

test("S1 (239) after the tab bar is pinned, a tab click keeps it pinned (Deliverable and back to Activity); before that the scroll does not move; both the same on a narrow and a wide column", async () => {
  const vm = panelOf(await lineageBody());
  const { root, actions } = scrollRoot(vm);
  const clickTab = (tab) => keepTabBarPlace(root, () => renderSidebar(root, vm, "en", SUI({ tab }), [], {}, actions));
  // The tab bar is pinned (or already higher): the column ends at the pinned place.
  root.scrollTop = PIN;
  clickTab("deliverable");
  assert.equal(root.scrollTop, PIN, "Deliverable keeps the pinned place");
  clickTab("activity");
  assert.equal(root.scrollTop, PIN, "and back to Activity the tab bar is still against the top");
  root.scrollTop = PIN + 240;
  clickTab("brief");
  assert.equal(root.scrollTop, PIN, "a reader further down comes back to the pinned place, never to the very top");
  // Not scrolled that far: nothing moves.
  root.scrollTop = PIN - 120;
  clickTab("deliverable");
  assert.equal(root.scrollTop, PIN - 120, "above the pin: unchanged");
  clickTab("activity");
  assert.equal(root.scrollTop, PIN - 120);
  root.scrollTop = 0;
  clickTab("brief");
  assert.equal(root.scrollTop, 0);
  // The helper never reads the viewport width: narrow and wide take the identical branch.
  const source = String(keepTabBarPlace);
  assert.doesNotMatch(source, /innerWidth|matchMedia|clientWidth/);
});

test("S2 (239) an Activity filter click keeps the same place: pinned -> pinned, higher up -> unchanged; the app wires both clicks through it (a direct scrollTop, no scripted motion)", async () => {
  const vm = panelOf(await lineageBody());
  const { root, actions } = scrollRoot(vm);
  const clickFilter = () => keepTabBarPlace(root, () => renderSidebar(root, vm, "en", SUI({ tab: "activity" }), [], {}, actions));
  root.scrollTop = PIN;
  clickFilter();
  assert.equal(root.scrollTop, PIN);
  root.scrollTop = PIN + 400;
  clickFilter();
  assert.equal(root.scrollTop, PIN, "a filter click from below the pin returns to the pinned place");
  root.scrollTop = PIN - 100;
  clickFilter();
  assert.equal(root.scrollTop, PIN - 100, "a filter click above the pin leaves the scroll alone");
  // The wiring: both the tab pick and the Activity filter go through keepTabBarPlace; the move is a
  // direct scrollTop assignment (G7 forbids scrollTo and smooth behaviour).
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const app = readFileSync(join(here, "..", "..", "src", "owner-dashboard", "v2", "app.js"), "utf8");
  assert.match(app, /setTab\(id\)\s*\{[\s\S]{0,300}?keepTabBarPlace\(sidebarEl,/);
  assert.match(app, /setActivityFilter\(filter\)\s*\{[\s\S]{0,400}?keepTabBarPlace\(sidebarEl,/);
  const view = readFileSync(join(here, "..", "..", "src", "owner-dashboard", "v2", "sidebarview.js"), "utf8");
  assert.match(view, /root\.scrollTop = pin/);
  assert.doesNotMatch(view + app, /scrollTo\s*\(|behavior\s*:\s*["']smooth/);
});

test("S3 (240) a filtered Activity list keeps the tab bar against the column's top: the panel holds a minimum height (the column minus the sticky bars), so two messages cannot clamp the scroll back to the very top", async () => {
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const css = readFileSync(join(here, "..", "..", "src", "owner-dashboard", "v2", "styles.css"), "utf8");
  const rule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  const px = (re) => Number(re.exec(css)?.[1]);
  const head = px(/--sb-head-h:\s*(\d+)px/);
  const tabs = px(/--sb-tabs-h:\s*(\d+)px/);
  assert.ok(head > 0 && tabs > 0, "--sb-head-h and --sb-tabs-h are named heights");
  // The one change: a minimum height on the tab body — the column's own height minus the two sticky bars.
  assert.match(rule(".sb-panel"), /min-height:\s*calc\(100dvh - var\(--sb-head-h\) - var\(--sb-tabs-h\)\)/, "the panel is at least the column minus the sticky parts");
  assert.doesNotMatch(rule(".sb-panel"), /border|background|box-shadow/, "only a minimum height: nothing is drawn");
  // The same rule on a wide column (the detail column is 100% of the app shell at every width).
  assert.doesNotMatch(css, /@media[^{]*\{[^}]*\.sb-panel[^}]*min-height/, "no width query takes the minimum height away or changes it");
  // The bug's shape, simulated with the stylesheet's own numbers: an 800px column, the top panel ending 240px
  // down (the pin), and a "say" filter that leaves two message rows.
  const viewport = 800;
  const top = 240;
  const pin = top; // sidebarview.followZone: below (head + top) minus head
  const content = 40 + 2 * 56; // the filter row and two messages — shorter than the column
  const withoutMin = head + top + tabs + content;
  assert.equal(Math.max(0, withoutMin - viewport), 0, "without the minimum height the list cannot be scrolled to the pin at all");
  const panel = Math.max(viewport - head - tabs, content);
  const maxScroll = Math.max(0, head + top + tabs + panel - viewport);
  assert.ok(maxScroll >= pin, "with the minimum height the pinned place is reachable with two messages");
  // The browser clamps scrollTop to the content's height when the list shrinks under the reader.
  const scrollTop = Math.min(pin, maxScroll);
  assert.equal(scrollTop, pin, "the tab bar stays against the top of the column — never back at the page top");
});

// =====================================================================
// R) THE REVIEW SEATS COLUMNS (batch 354)
// =====================================================================

/** A delivery review of three seats on its own reviewed run: a long lane name and a short one, two different
 *  verdicts (one of them fix-first), one seat still running — the table the Owner measured. */
async function seatsBody() {
  const runs = [
    snapRun("run_seat_long", { taskType: "delivery_review", laneId: "deepseek-flash-syn", agentId: "deepseek-flash-syn", title: "Seat one" }),
    snapRun("run_seat_short", { taskType: "delivery_review", laneId: "helium", agentId: "helium", title: "Seat two" }),
    snapRun("run_seat_open", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi", title: "Seat three", state: "running", terminal: false, liveness: "progress", stage: "active", terminalAt: null }),
  ];
  const consult = {
    consultId: "consult_seats",
    projectSlug: "shop-api",
    createdAt: iso(T0 + 60_000),
    reviewedRunId: "run_rev",
    q1Declared: true,
    declaredFields: null,
    seats: [
      { agentId: "deepseek-flash-syn", runId: "run_seat_long", runState: "completed", q1: "PASS_WITH_NOTES", replied: true },
      { agentId: "helium", runId: "run_seat_short", runState: "completed", q1: "FIX_FIRST", replied: true },
      { agentId: "kimi", runId: "run_seat_open", runState: "running", q1: null, replied: false },
    ],
  };
  const b = builder("run_seat_open");
  head(b, { prompt: "# Delivery review\nReview it." });
  const dto = await projectWorkerDetail({
    run: runs[2], snapshot: { generatedAt: GEN, projects: [], runs, consults: [consult] },
    runsById: new Map(runs.map((r) => [r.runId, r])), events: b.events, now: GEN_MS, env: {},
  });
  return { status: "ready", generatedAt: GEN, ...dto };
}

test("R1 (354) the seat list is ONE table: every row has its name, verdict and state as cells of the columns the LIST owns, so a long name and the tags above it never move a verdict or a state; the notes above start where the names start", async () => {
  const vm = panelOf(await seatsBody());
  assert.equal(vm.deliverable.kind, "consult", "the open run is a seat of the review");
  const { root } = panelRoot(vm, "zh", SUI({ tab: "deliverable" }));
  const list = byTag(root, "ul").find((n) => n.className.split(" ").includes("seats"));
  assert.ok(list, "the seat list");
  const rows = byClass(list, "seat-row");
  assert.equal(rows.length, 3, "one row per seat");
  // Every row: the arrow column first, then the three cells as siblings of ONE grid — no wrapper per row that could
  // size itself to its own words.
  const cellsOf = (row) => (byClass(row, "seat-btn").length === 1 ? byClass(row, "seat-btn")[0].children : row.children.slice(1));
  assert.deepEqual(rows.map((row) => row.children[0].className), ["seat-mark", "seat-mark", "seat-mark"], "every row starts with the same arrow column");
  assert.deepEqual(rows.map((row) => [byClass(row.children[0], "chev").length, row.children[0].getAttribute("title")]), [[0, null], [0, null], [1, "这位审查人"]], "only the seat on screen carries the arrow");
  assert.deepEqual(rows.map((row) => byClass(row, "seat-btn").length), [1, 1, 0], "the seat on screen is not a button; the others are");
  assert.deepEqual(rows.map(cellsOf).map((cells) => cells.map((cell) => cell.className)), [
    ["lane-name seat-lane", "seat-q1", "seat-state muted"],
    ["lane-name seat-lane", "seat-q1 tone-bad", "seat-state muted"],
    ["lane-name seat-lane", "seat-q1", "seat-state muted"],
  ], "name, verdict, state — the same three cells in the same order in every row, whatever the name length");
  assert.deepEqual(rows.map(cellsOf).map((cells) => cells.map((cell) => cell.textContent)), [
    ["deepseek-flash-syn", "通过·有意见", "已完成 · 已答复"],
    ["helium", "建议先改", "已完成 · 已答复"],
    ["kimi", "还没答", "运行中 · 还没有答复"],
  ], "a long name, a short one and a seat still running: one table");
  assert.equal(byClass(root, "seat-cells").length + byClass(root, "seat-line").length, 0, "no wrapper per row is left between a row and its cells");

  // The columns belong to the list, not to a row: the list names them, a row and its button borrow them (subgrid).
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = dirname(fileURLToPath(import.meta.url));
  const css = readFileSync(join(here, "..", "..", "src", "owner-dashboard", "v2", "styles.css"), "utf8");
  /** The body of the first rule whose selector starts a line. */
  const rule = (selector) => {
    const start = css.indexOf(`\n${selector} {`);
    assert.notEqual(start, -1, `a rule for ${selector}`);
    const body = css.slice(start + selector.length + 3);
    return body.slice(0, body.indexOf("}"));
  };
  /** The body of one top-level at-rule block. */
  const block = (head) => {
    const start = css.indexOf(head);
    assert.notEqual(start, -1, head);
    const body = css.slice(start + head.length);
    return body.slice(0, body.indexOf("\n}"));
  };
  const listRule = rule("ul.seats");
  assert.ok(listRule.includes("display: grid"), "the list is the grid");
  assert.ok(listRule.includes("grid-template-columns: [mark] var(--seat-mark) [name] max-content [verdict] max-content [state] minmax(max-content, 1fr) [end]"), "four columns: the arrow, then name / verdict / state — as wide as their own content in THIS list, never a guessed pixel width");
  assert.match(listRule, /\[state\]\s*minmax\([^)]*,\s*1fr\)\s*\[end\]/, "the last column takes the width that is left: the table — and the line under every row — fills the column it sits in");
  assert.ok(listRule.includes("container-type: inline-size"), "the wrap is measured against the width of the list itself");
  assert.ok(rule(".seat-row").includes("grid-template-columns: subgrid"), "a row borrows the columns of the list");
  assert.ok(rule(".seat-row").includes("grid-column: 1 / -1"), "and spans all of them");
  assert.ok(rule(".seat-btn").includes("grid-template-columns: subgrid"), "the button around the cells of a row borrows them too");
  assert.ok(rule(".seat-btn").includes("grid-column: name / end"), "from the name column on");
  assert.ok(rule(".seat-mark").includes("grid-column: mark"), "the arrow column is the first column of the list");
  assert.ok(rule(".seat-lane").includes("grid-column: name"), "every name sits in the name column");
  assert.ok(rule(".seat-q1").includes("grid-column: verdict"), "every verdict sits in the verdict column — one line for them all, whatever the name before it");
  assert.ok(rule(".seat-state").includes("grid-column: state"), "and every state in the state column");
  // Every row is as tall as every other and carries the same line under it: the row's own minimum is the only one
  // (a button row adds none of its own), and the row spans the whole table, so its line runs the whole width.
  const rowRule = rule(".seat-row");
  assert.ok(rowRule.includes("min-height: 50px"), "a row's height has one source: its own minimum");
  assert.ok(rowRule.includes("align-content: center"), "and its line sits in the middle of it");
  assert.ok(!rule(".seat-btn").includes("min-height"), "a button row adds no minimum height of its own, so a button row and a plain row are exactly as tall as each other");
  assert.ok(rule(".file-row, .cmd-row, .seat-row, .image-row").includes("border-bottom: 1px solid var(--line)"), "every row has the same line under it");
  // The name column is the longest name of the list, capped: an ellipsis then, and the whole id is the title of the cell.
  assert.ok(rule(".seat-lane").includes("max-width: var(--seat-name-max)"), "a cap on the name column");
  assert.ok(rule(".seat-lane").includes("text-overflow: ellipsis"), "cut with an ellipsis");
  assert.equal(byClass(rows[0], "seat-lane")[0].getAttribute("title"), "deepseek-flash-syn", "the whole name stays in the title of the cell");
  // Narrow (the width of the list itself): the state goes under the name, still in the columns of the list.
  const narrow = block("@container (max-width: 440px) {");
  assert.ok(narrow.includes(".seat-state { grid-column: name / end; grid-row: 2; min-width: 0; }"), "the state wraps to a second line that starts at the name column");

  // The notes of the review above the list: the tags and the link to the reviewed run on ONE line, starting where the names start.
  const notes = byClass(root, "seats-notes");
  assert.equal(notes.length, 1, "one line above the list, not one line per item");
  assert.deepEqual(notes[0].children.map((n) => [n.className, n.textContent]), [
    ["tag tag-warn", "审查意见不一"],
    ["tag tag-bad", "有审查人建议先改"],
    ["link-btn", "看被审的运行"],
  ], "the tags and the link to the reviewed run, in that order");
  assert.ok(rule(".seats-notes").includes("padding-inline-start: calc(var(--seat-mark) + var(--seat-gap))"), "the notes start where the names start");
  assert.ok(rule(".seats-notes").includes("display: flex") && rule(".seats-notes").includes("flex-wrap: wrap"), "on one line while they fit, wrapping when they do not");
  assert.ok(rule(".seats-notes .tag").includes("margin-left: 0"), "the first tag is not pushed in by its own margin");
  assert.ok(css.includes(".seats-notes, ul.seats { --seat-mark: 12px; --seat-gap: 12px; }"), "the notes and the list share the width of the arrow column and the gap after it");
});
