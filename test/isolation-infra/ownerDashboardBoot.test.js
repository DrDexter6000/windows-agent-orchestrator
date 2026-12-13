// test/isolation-infra/ownerDashboardBoot.test.js
//
// 第 145b 批（修正一 #14）：用假 DOM 驱动真实的 boot()。
// 第 272 批：看板没有口令。空存储、裸地址（从没打开过这个浏览器）直接出数据；旧 #key= / #code= /
// #token= 书签落到默认页，地址栏里不留口令；浏览器里残留的旧口令存储项启动时删掉；数据接口若仍返回
// 401（Host / Sec-Fetch-Site 守卫，例如经别的主机名访问），页面按普通连接问题提示，不提口令。
// boot() 是模块加载即执行的入口：import 前装好 globals，import 后驱动。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { LANG_STORAGE_KEY } from "../../src/owner-dashboard/v2/i18n.js";

const TEST_PORT = 18095;
const TEST_HOST = `127.0.0.1:${TEST_PORT}`;
/**
 * app.js 的轮询定时器不会自己停：真实浏览器里随标签页消亡，测试进程不会。
 * 只清理调用栈属于 v2 页面（app.js）的定时器——不碰 node:test 自己的超时计时器，
 * 这样整个文件跑完子进程能退出（修正一 #14：否则 test:one 会挂到超时）。
 */
function trackPageTimers(t) {
  const realSetTimeout = globalThis.setTimeout;
  const ids = new Set();
  globalThis.setTimeout = function tracked(fn, ms, ...rest) {
    const id = realSetTimeout.call(globalThis, fn, ms, ...rest);
    let fromPage = false;
    try {
      fromPage = /owner-dashboard[\\/]v2[\\/]app\.js/.test(String(new Error().stack));
    } catch {
      fromPage = false;
    }
    if (fromPage) ids.add(id);
    return id;
  };
  // The page's one-second dial ticker is an interval: it must not outlive the fake DOM it ticks (a slow machine
  // reaches its first tick after the test deleted the globals — an uncaught ReferenceError in a later test).
  const realSetInterval = globalThis.setInterval;
  const intervals = new Set();
  globalThis.setInterval = function tracked(fn, ms, ...rest) {
    const id = realSetInterval.call(globalThis, fn, ms, ...rest);
    let fromPage = false;
    try {
      fromPage = /owner-dashboard[\\/]v2[\\/]app\.js/.test(String(new Error().stack));
    } catch {
      fromPage = false;
    }
    if (fromPage) intervals.add(id);
    return id;
  };
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.setInterval = realSetInterval;
    for (const id of ids) clearTimeout(id);
    for (const id of intervals) clearInterval(id);
    ids.clear();
    intervals.clear();
  });
}

class FakeNode {
  constructor(tag = "div") {
    this.tag = tag; this.className = ""; this.children = []; this.parent = null;
    this.attrs = new Map(); this.listeners = new Map(); this.ownText = null;
    this.scrollTop = 0; this.scrollHeight = 100; this.clientHeight = 50; this.style = {};
  }
  hasAttribute(name) { return this.attrs.has(String(name)); }
  fire(name, payload = {}) { for (const fn of this.listeners.get(name) ?? []) fn({ type: name, target: this, ...payload }); }
  append(...nodes) { for (const n of nodes) { if (n && n.parent) n.parent = null; n.parent = this; this.children.push(n); } }
  appendChild(node) { this.append(node); return node; }
  replaceChildren(...nodes) { for (const old of this.children) old.parent = null; this.children = []; this.ownText = null; this.append(...nodes); }
  insertBefore(node, ref) { const at = ref === null || ref === undefined ? this.children.length : this.children.indexOf(ref); this.children.splice(at < 0 ? this.children.length : at, 0, node); node.parent = this; return node; }
  closest() { return null; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this); this.parent = null; }
  setAttribute(name, value) { this.attrs.set(String(name), String(value)); }
  removeAttribute(name) { this.attrs.delete(String(name)); }
  getAttribute(name) { return this.attrs.has(String(name)) ? this.attrs.get(String(name)) : null; }
  addEventListener(name, fn) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), fn]); }
  removeEventListener() {}
  contains(node) { for (let cur = node; cur; cur = cur.parent) if (cur === this) return true; return false; }
  getBoundingClientRect() { return { top: 0, bottom: 50, left: 0, right: 100 }; }
  focus() {}
  /** The `[attr]` selectors the page's code uses; every other selector is a loud failure, never a silent empty list. */
  querySelectorAll(selector) {
    const attr = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    assert.ok(attr, `the fake DOM supports only [attr] selectors, got ${selector}`);
    return elementsUnder(this).filter((node) => node.attrs.has(attr));
  }
  // What the page wrote with textContent reads back (as in a browser: the text, then anything appended after it).
  get textContent() { return `${this.ownText ?? ""}${this.children.map((c) => c.textContent ?? "").join("")}`; }
  set textContent(v) { for (const old of this.children) old.parent = null; this.children = []; this.ownText = String(v); }
}
class FakeText { constructor(text) { this.text = String(text); this.parent = null; } get textContent() { return this.text; } }

/** Every element below a node, in document order. */
function elementsUnder(root) {
  const out = [];
  const visit = (node) => {
    for (const child of node.children ?? []) {
      if (child instanceof FakeNode) { out.push(child); visit(child); }
    }
  };
  visit(root);
  return out;
}
const byClass = (root, cls) => elementsUnder(root).filter((n) => n.className.split(" ").includes(cls));
const atFk = (root, fk) => elementsUnder(root).find((n) => n.getAttribute("data-fk") === fk);

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    _map: map,
  };
}

/** 一次可控的浏览器世界：hash、历史、存储、fetch（按 URL 回调）。 */
function makeBrowser({ hash = "", fetchImpl, shell = false } = {}) {
  const browser = {
    hash,
    pathname: "/v2/",
    search: "",
    reloaded: 0,
    replaceStates: [],
    sessionStorage: makeStorage(),
    localStorage: makeStorage(),
    fetches: [],
    listeners: new Map(),
    elements: { topbar: new FakeNode("div"), main: new FakeNode("div"), sidebar: new FakeNode("div"), tabbar: new FakeNode("nav") },
  };
  // The real page has a list column (the scroll box of the list pages) and a body the thin thumbs float on.
  if (shell) browser.elements.listcol = new FakeNode("main");
  browser.documentElement = new FakeNode("html");
  const fakeDocument = {
    activeElement: null,
    documentElement: browser.documentElement,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag),
    createTextNode: (text) => new FakeText(text),
    getElementById: (id) => browser.elements[id] ?? null,
    addEventListener() {},
    body: new FakeNode("body"),
  };
  const windowObj = {
    get location() {
      return {
        get hash() { return browser.hash; },
        set hash(value) { browser.hash = value; windowObj.dispatch("hashchange", {}); },
        get pathname() { return browser.pathname; },
        get search() { return browser.search; },
        assign() {},
        replace() {},
        reload() { browser.reloaded += 1; },
      };
    },
    history: {
      replaceState(a, b, url) {
        browser.replaceStates.push(url);
        const cut = String(url).indexOf("#");
        browser.hash = cut < 0 ? "" : String(url).slice(cut);
      },
    },
    sessionStorage: browser.sessionStorage,
    localStorage: browser.localStorage,
    addEventListener(name, fn) { browser.listeners.set(name, [...(browser.listeners.get(name) ?? []), fn]); },
    removeEventListener() {},
    dispatch(name, event) { for (const fn of [...(browser.listeners.get(name) ?? [])]) fn(event); },
  };
  browser.document = fakeDocument;
  browser.window = windowObj;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    browser.fetches.push({ url: String(url), init });
    return fetchImpl(String(url), init);
  };
  browser.restore = () => { globalThis.fetch = realFetch; };
  return browser;
}

/** 装好 globals 后【新鲜地】import app.js（其顶层就跑 boot()；带查询串绕过模块缓存，
 * 每个用例各跑一次自己的 boot），等它落定。 */
let bootEpoch = 0;
async function bootIn(browser) {
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  bootEpoch += 1;
  await import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch).catch(() => {});
  const settle = () => new Promise((r) => setTimeout(r, 25));
  await settle();
  await settle();
}

const JSON_OK = (body) => ({ status: 200, ok: true, json: async () => body });

// ===== 第 272 批：no credential — boot =====

test("boot (real): a fresh profile with NO storage and a bare address reads the data at once — no prompt, no credential header", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "",
    fetchImpl: async () => JSON_OK({ status: "ready", generatedAt: new Date().toISOString(), counts: {}, projects: [], lanes: [], workers: [], decide: [], anomalies: [], resolved: [] }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  assert.ok(browser.fetches.some((f) => f.url === "/api/overview"), "the page polled /api/overview");
  for (const fetch of browser.fetches) {
    assert.equal(fetch.init.headers.authorization, undefined, `${fetch.url}: no Authorization header`);
  }
  assert.ok(!browser.elements.main.textContent.includes("dashboard link"), "no passphrase prompt anywhere");
  assert.equal(String(browser.hash), "#now", "the bare address lands on the default page");
  await until(() => !/Loading/.test(browser.elements.main.textContent), "the first data to be drawn");
});

test("boot (real): an old #key= bookmark lands on Now, the address bar keeps no credential, and the leftover stored key is removed", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#key=" + "ab".repeat(32),
    fetchImpl: async () => JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [], workers: [], decide: [], anomalies: [], resolved: [] }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem("wao_v2_link_key", "cd".repeat(32)); // 第 241 批残留
  await bootIn(browser);
  assert.equal(String(browser.hash), "#now", "the old link lands on the default page");
  assert.ok(!String(browser.hash).includes("key="), "no key component in the address bar");
  assert.equal(browser.localStorage.getItem("wao_v2_link_key"), null, "the leftover stored key is removed");
  assert.ok(browser.fetches.some((f) => f.url === "/api/overview"), "the page reads data");
});

test("boot (real): the server was restarted (another instance answers) → the page reloads itself once; the same instance never does", async (t) => {
  trackPageTimers(t);
  let instance = "a".repeat(32);
  const browser = makeBrowser({ hash: "#now", fetchImpl: async () => JSON_OK({ status: "ready", instance, counts: {}, projects: [], lanes: [], workers: [], decide: [], anomalies: [], resolved: [] }) });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  const poll = async (hash) => { // a page switch polls at once
    const before = browser.fetches.length;
    browser.window.location.hash = hash;
    await until(() => browser.fetches.length > before, "the next poll");
    await new Promise((r) => setTimeout(r, 25));
  };
  await poll("#map");
  assert.equal(browser.reloaded, 0, "the same instance: nothing to reload");
  instance = undefined; // an older server, or one that has nothing published yet
  await poll("#now");
  assert.equal(browser.reloaded, 0);
  instance = "b".repeat(32);
  await poll("#map");
  assert.equal(browser.reloaded, 1);
  await poll("#now");
  await poll("#map");
  assert.equal(browser.reloaded, 1, "asked for once, even when the reload is slow");
  assert.equal(String(browser.hash), "#map", "the fragment keeps the place");
});

test("boot (real): retired #code= / #token= fragments are stripped too, and a legacy key next to a page state keeps the page state", async (t) => {
  trackPageTimers(t);
  for (const hash of ["#code=" + "ab".repeat(32), "#token=" + "ab".repeat(32)]) {
    const browser = makeBrowser({ hash, fetchImpl: async () => JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] }) });
    t.after(browser.restore);
    t.after(() => { delete globalThis.document; delete globalThis.window; });
    await bootIn(browser);
    assert.equal(String(browser.hash), "#now", `${hash}: the retired fragment is gone`);
    assert.equal(browser.fetches.some((f) => f.url.includes("/api/session")), false, `${hash}: no exchange is attempted`);
  }
  const browser = makeBrowser({ hash: "#hist?project=shop-api&key=" + "ab".repeat(32), fetchImpl: async () => JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] }) });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  assert.equal(String(browser.hash), "#hist?project=shop-api", "the credential is removed, the page state survives");
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist");
});

test("boot (real): a 401 from the data routes is shown like any connection problem — never as a missing passphrase", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }) }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  await new Promise((r) => setTimeout(r, 60));
  assert.match(browser.elements.main.textContent, /did not answer this page/, "the ordinary connection-problem text");
  assert.doesNotMatch(browser.elements.main.textContent, /dashboard link/i, "no passphrase wording");
  assert.equal(browser.localStorage.getItem("wao_v2_link_key"), null, "there is no stored credential to keep or drop");
});

// ===== the page against the real server =====
//
// What the page fetches is the server's own answer: createOwnerDashboardServer driven without a socket, its
// read model a fixture (rows, transcripts) — so the overview counts have the server's shape
// ({ decide: { open, unknown }, anomalies: { open, unknown }, ... }), the attention items carry the server's
// runIds, the panel body is projectWorkerDetail's output. What the page DREW is read back from the regions it
// draws into (topbar / alert / main / sidebar): a text the page never wrote cannot pass.

const MIN = 60_000;
const HOUR = 60 * MIN;
const COMMIT = (ch) => ch.repeat(40);

function driveServer(handler, url, headers) {
  const state = { statusCode: 200, body: "" };
  const res = {
    setHeader() {},
    writeHead(status) { state.statusCode = status; },
    write(c) { state.body += typeof c === "string" ? c : Buffer.from(c).toString("utf8"); },
    end(c) { if (c !== undefined) this.write(c); },
  };
  const lowered = Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  return Promise.resolve(handler({ method: "GET", url, headers: { host: TEST_HOST, ...lowered } }, res)).then(() => state);
}

/** A transcript of a delivered, verified run (the shape the panel's delivery axis is read from). */
function deliveredEvents(runId, t0) {
  const events = [];
  const add = (ms, type, payload = {}) => { events.push({ ...payload, seq: events.length + 1, ts: new Date(ms).toISOString(), type, runId, agentId: "glm-pro" }); };
  const ref = (verification) => ({
    schemaVersion: 1, kind: "git_commit", runId, baseCommit: COMMIT("0"), deliveryCommit: COMMIT("c"), branch: `wao/${runId}`,
    worktreePath: `/fixture/repo/.wao-worktrees/${runId}`, changedFiles: ["src/a.js"], verification,
    acceptance: { status: "pending", reviewerType: "lead_agent" }, integration: { status: "pending", targetCommit: null },
  });
  add(t0, "run.background_submitted", { background: true, cwd: "/fixture/repo", deliveryRequested: true });
  add(t0, "run.state_change", { from: null, to: "pending", reason: "background_spawned" });
  add(t0 + 1000, "run.started", { backend: "claude-code", cwd: "/fixture/repo", worktreePath: `/fixture/repo/.wao-worktrees/${runId}`, worktreeBranch: `wao/${runId}`, model: { id: "glm-5.3" }, laneId: "glm-pro", roleId: "coder", resolvedFrom: "explicit" });
  add(t0 + 2000, "prompt.sent", { prompt: "# Task\nThe task text." });
  add(t0 + 3000, "session.created", { backend: "claude-code", backendSessionId: "proc_4242", serveUrl: null });
  add(t0 + 3000, "run.submitted", {});
  add(t0 + 3000, "run.state_change", { from: "pending", to: "submitted", reason: "spawned" });
  add(t0 + 3010, "run.state_change", { from: "submitted", to: "running", reason: "first_event" });
  add(t0 + 4000, "run.event", { kind: "message", role: "assistant", parts: [{ type: "text", text: "Done." }] });
  add(t0 + 5000, "run.completed", {});
  add(t0 + 5000, "run.state_change", { from: "running", to: "completed", reason: "completed" });
  add(t0 + 6000, "run.delivery_created", { delivery: ref({ status: "pending", commands: ["npm test"], verifiedCommit: COMMIT("c"), results: [] }) });
  add(t0 + 7000, "run.delivery_verification_passed", { delivery: ref({ status: "passed", commands: ["npm test"], results: [{ index: 0, command: "npm test", exitCode: 0, timedOut: false, durationMs: 10, stdoutBytes: 0, stderrBytes: 0, stdoutTail: "", stderrTail: "" }], verifiedCommit: COMMIT("c") }) });
  return events;
}

/** The fixture shop at `now`: a delivery waiting past the decide window, one nobody took yet (no decide item), a failure, a run going. */
function worldAt(now) {
  const ago = (ms) => new Date(now - ms).toISOString();
  const run = (runId, over = {}) => ({
    runId, project: { slug: "shop-api", name: "shop-api" }, availability: "ok", state: "completed", terminal: true, liveness: "terminal", stage: "terminal",
    agentId: "glm-pro", laneId: "glm-pro", roleId: "coder", readOnly: false, deliveryRequested: false, title: `title of ${runId}`, titleBasis: "first_line",
    taskType: "code", typeBasis: "persisted", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), terminalSeq: null, stageSince: ago(5 * HOUR),
    lastEffectAt: ago(4 * HOUR), quietSince: ago(5 * HOUR), quietSinceSeq: null, lastVitalAt: ago(4 * HOUR), lastHeartbeatAt: null, lastProcessActiveAt: null,
    retryOf: null, parentRunId: null, delivery: null, failure: null, capacity: null, lineageRootRunId: runId, lineageRootConflict: false,
    supersessionUndeterminable: false, legalDecision: null, supersededByRunId: null, ...over,
  });
  const delivery = (settledMs) => ({
    settlement: { status: "settled", reason: "delivery_settled" }, commit: COMMIT("c"), changedCount: 1,
    verification: { status: "passed", reverify: { status: "none", reason: null } }, acceptance: { status: "pending", decidedAt: null, decidedSeq: null },
    settledAt: ago(settledMs), settledSeq: 7, ambiguous: false, packagingFailure: null, isolationFailure: null, branchPresent: true,
  });
  const runs = [
    run("run_boot_wait", { title: "Waiting for the Lead", deliveryRequested: true, startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), delivery: delivery(3 * HOUR) }),
    run("run_boot_nt", { title: "Not taken yet", deliveryRequested: true, startedAt: ago(50 * MIN), terminalAt: ago(40 * MIN), delivery: delivery(30 * MIN) }),
    run("run_boot_fail", { title: "Broken", state: "failed", terminalAt: ago(15 * MIN), terminalSeq: 9, failure: { category: "provider_error", code: "backend_error" } }),
    run("run_boot_go", { title: "Still going", state: "running", terminal: false, liveness: "progress", stage: "active", terminalAt: null, startedAt: ago(10 * MIN), lastEffectAt: ago(MIN) }),
  ];
  return {
    snapshot: { generatedAt: new Date(now).toISOString(), projects: [{ slug: "shop-api", name: "shop-api", repo: "available", branchesObservedAt: new Date(now).toISOString(), consultRecords: "available" }], runs, consults: [] },
    events: { run_boot_wait: deliveredEvents("run_boot_wait", now - 4 * HOUR), run_boot_nt: deliveredEvents("run_boot_nt", now - 50 * MIN) },
  };
}

/** Boot the real page (app.js) in a fake browser whose every fetch is answered by the real server. */
async function openPage(t, { hash, lang = "zh", shell = false }) {
  const now = Date.now();
  const { snapshot, events } = worldAt(now);
  const readModel = {
    async refresh() {},
    snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }),
    readRunEvents: async (runId) => events[runId] ?? null,
    projectRepoRoot: () => null,
  };
  const server = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, nowFn: () => now, port: TEST_PORT, createReadModelFn: () => readModel,
  });
  assert.equal(await server.refreshNow(), "ready");
  const browser = makeBrowser({
    shell,
    hash,
    fetchImpl: async (url, init) => {
      const answer = await driveServer(server.handler, String(url), init?.headers);
      return { status: answer.statusCode, ok: answer.statusCode >= 200 && answer.statusCode < 300, json: async () => JSON.parse(answer.body) };
    },
  });
  browser.localStorage.setItem(LANG_STORAGE_KEY, lang);
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  bootEpoch += 1;
  await import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch); // a boot that throws fails the test (no swallowing)
  return { browser, server };
}

async function until(predicate, what, ms = 4000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const textOf = (node) => node.textContent;
const sectionTitle = (sec) => textOf(elementsUnder(sec).find((n) => n.tag === "b"));
/** Open one of the page's own section folds (03 / 04) through its button, the way the Owner does. */
async function openFold(main, key) {
  const fold = elementsUnder(main).find((n) => n.getAttribute("data-fk") === key);
  assert.ok(fold, "the section fold is drawn");
  fold.fire("click");
  await new Promise((r) => setTimeout(r, 25));
}

test("boot (real): the Now page drawn from the real server's bodies — section titles and counts, the waiting rows (longest wait first), the running card, no Need-you bar anywhere, read back from the drawn regions", async (t) => {
  trackPageTimers(t);
  const { browser, server } = await openPage(t, { hash: "#now" });
  const { topbar, main } = browser.elements;
  const needRows = () => byClass(main, "row").filter((row) => String(row.getAttribute("data-fk") ?? "").startsWith("need:"));
  await until(() => byClass(main, "sec").length >= 3, "the Now page to be drawn");
  // 291b: the waiting rows live inside the folded 03; the page opens folded, the fold opens like any other.
  assert.equal(needRows().length, 0, "03 is folded: no waiting rows yet");
  const waitHead = elementsUnder(main).find((n) => n.getAttribute("data-fk") === "fold:sec:wait");
  assert.ok(waitHead, "the folded 03 head is drawn");
  const hint = elementsUnder(waitHead).find((n) => n.className.split(" ").includes("q-hint"));
  assert.ok(hint, "the folded head carries the oldest-wait hint; head children: " + waitHead.children.map((c) => c.className + ":" + c.textContent).join(" | "));
  assert.match(textOf(hint), /^最久已等 \d/, "the folded head names the oldest wait");
  await openFold(main, "fold:sec:wait");
  await until(() => needRows().length >= 2, "the opened fold to draw the waiting rows");
  // The page drew from the server's own bodies: the counts have the server's shape (open / unknown per kind).
  const overview = JSON.parse((await driveServer(server.handler, "/api/overview")).body);
  assert.deepEqual(Object.keys(overview.counts.decide).sort(), ["open", "unknown"], "counts.decide is { open, unknown }");
  assert.deepEqual(Object.keys(overview.counts.anomalies).sort(), ["open", "unknown"], "counts.anomalies is { open, unknown }");
  assert.deepEqual([overview.counts.decide.open, overview.counts.anomalies.open], [1, 1], "fixture: one delivery waits for the Lead, one run failed");
  // Titles: the page's own, then the sections in order with their counts (one going, two waiting); the quota cells come first.
  assert.equal(textOf(byClass(main, "sr-only")[0]), "车道", "the page name stays for screen readers");
  const secs = byClass(main, "sec");
  assert.deepEqual(secs.slice(0, 3).map(sectionTitle), ["订阅余量", "正在干", "等主控处理"], "the section titles, in order");
  assert.deepEqual(secs.slice(1, 3).map((sec) => textOf(byClass(sec, "sec-n")[0])), ["1", "2"], "the counts beside the titles: one going, two waiting for the Lead");
  // The waiting rows: the delivery that has waited longest first, then the failure — the compact component.
  assert.deepEqual(needRows().map((row) => textOf(byClass(row, "row-title")[0])), ["Waiting for the Lead", "Broken"], "longest wait first");
  const delivery = atFk(main, "need:awaiting_decision:run_boot_wait");
  assert.ok(delivery, "the waiting delivery is a row with its own focus key");
  assert.equal(delivery.tag, "button");
  assert.equal(textOf(byClass(delivery, "rl-st")[0]), "交付了");
  assert.match(textOf(byClass(delivery, "rl2")[0]), /已等 \d/, "the waiting time in the row's words");
  assert.equal(byClass(main, "copy-say").length + byClass(main, "copybox").length, 0, "the copy line lives in the detail's head now");
  const failed = atFk(main, "need:failed:run_boot_fail");
  assert.ok(failed, "the failure is a waiting row too");
  assert.equal(textOf(byClass(failed, "rl-st")[0]), "失败");
  assert.match(textOf(failed), /Broken/);
  // The running card: two rows under a gold band.
  const going = atFk(main, "card:run_boot_go");
  assert.match(textOf(going), /Still going/);
  assert.equal(textOf(byClass(going, "stt")[0]), "干活中");
  assert.match(textOf(byClass(going, "tm")[0]), /^已运行 \d/);
  // Nothing of the old bar: no region, no count, no words.
  assert.equal(browser.document.getElementById("alert"), null, "the page has no Need-you region to draw into");
  for (const region of [topbar, main]) assert.doesNotMatch(textOf(region), /需要你|拍板|alert/, "no Need-you words on the page");
  assert.equal(textOf(byClass(topbar, "fresh")[0]), "实时", "fresh data reads Live");
  // Nothing placeholder-shaped reached any region.
  for (const [name, region] of Object.entries(browser.elements)) assert.doesNotMatch(textOf(region), /undefined|NaN|\[object/, `${name}: no placeholder leaks onto the page`);
});

// The page wires the attention body into the panel: the list row and the open run's panel say one thing.
// (A delivery that has waited long is a WAITING card on the Now page — its words are the card's own: "交付了" — and a delivery
// nobody took yet, with no item, is a just-finished row.)
for (const [runId, want] of [
  ["run_boot_wait", { tone: "sym-warn", aria: "等主控处理", words: "等主控处理", node: "need:awaiting_decision:run_boot_wait", listWords: "交付了" }],
  // 291b: the row's status word and its details are separate words now (line 1 right / line 2 right).
  ["run_boot_nt", { tone: "sym-ok", aria: "主控还没收下", words: "完成 · 主控还没收下", node: "row:run_boot_nt", listWords: "主控还没收下" }],
]) {
  test(`boot (real): ${runId} opened from the Now page — its list row and the detail panel agree on colour, aria words and status words`, async (t) => {
    trackPageTimers(t);
    const { browser } = await openPage(t, { hash: `#now?run=${runId}` });
    const { main, sidebar } = browser.elements;
    await until(() => byClass(main, "sec").length >= 3 && byClass(sidebar, "stat").length > 0, "the page and the opened panel to be drawn");
    await openFold(main, "fold:sec:wait");
    await openFold(main, "fold:sec:done");
    await until(() => atFk(main, want.node) !== undefined, "the opened folds to draw the list row");
    const looks = (square, words) => ({ tone: square.className.split(" ").find((c) => c.startsWith("sym-")), aria: square.getAttribute("aria-label"), words });
    const row = atFk(main, want.node);
    const stat = byClass(sidebar, "stat")[0];
    const onList = looks(byClass(row, "sym")[0], textOf(row));
    const onPanel = looks(byClass(stat, "sym")[0], textOf(stat.children[1]));
    assert.equal(onList.tone, want.tone, "the list row's colour");
    assert.equal(onPanel.tone, onList.tone, "the panel has the row's colour");
    assert.equal(onList.aria, want.aria, "the list row's aria words");
    assert.equal(onPanel.aria, onList.aria, "the panel has the row's aria words");
    assert.equal(onPanel.words, want.words, "the panel's status words");
    assert.ok(onList.words.includes(want.listWords), `the row says its words (got ${JSON.stringify(onList.words)})`);
  });
}

test("boot (real): opened with no page in the fragment (the launcher's URL) it lands on Now, and both scroll columns float a thin thumb", async (t) => {
  trackPageTimers(t);
  const { browser } = await openPage(t, { hash: "", shell: true });
  const { main, listcol, sidebar } = browser.elements;
  await until(() => byClass(main, "sec").length >= 3, "the Now page to be drawn");
  assert.equal(browser.hash, "#now", "no fragment is the Now page, written canonically");
  assert.ok(!browser.replaceStates.some((url) => /#(?:hist|workers|map)/.test(String(url))), "no page and no project filter in any written fragment");
  assert.deepEqual(byClass(main, "sec").slice(0, 3).map(sectionTitle), ["订阅余量", "正在干", "等主控处理"]);
  // One thin thumb per scroll column, on the body; nothing shows until a column scrolls.
  const thumbs = byClass(browser.document.body, "sthumb");
  assert.equal(thumbs.length, 2, "one for the list column, one for the detail column");
  assert.ok(thumbs.every((thumb) => !thumb.hasAttribute("data-show")), "hidden until something scrolls");
  listcol.scrollHeight = 2000; listcol.clientHeight = 500; listcol.scrollTop = 100;
  listcol.fire("scroll");
  assert.ok(thumbs[0].hasAttribute("data-show"), "scrolling the list shows the list's thumb");
  assert.ok(!thumbs[1].hasAttribute("data-show"), "and only that one");
  assert.equal(sidebar.scrollTop, 0);
});
