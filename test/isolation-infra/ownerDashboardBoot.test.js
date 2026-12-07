// test/isolation-infra/ownerDashboardBoot.test.js
//
// 第 145b 批（修正一 #14）：用假 DOM 驱动真实的 boot()。
//   - #code= 片段：清片段与清存储【同一同步步骤】发生（兑换还在途时刷新，下一次
//     加载读不到旧令牌）；
//   - 兑换失败显示 codeExpired，不退回旧令牌；
//   - 带项目筛选的 #workers?project=…&code=… 粘进已打开页面 → hashchange 重载；
//   - 任一数据请求 401（含详情）→ 存储令牌被清（api.js 那唯一一处 fetch 的钩子）。
// boot() 是模块加载即执行的入口：import 前装好 globals，import 后驱动。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test } from "node:test";
import assert from "node:assert/strict";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import * as api from "../../src/owner-dashboard/v2/api.js";
import { LANG_STORAGE_KEY } from "../../src/owner-dashboard/v2/i18n.js";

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

test("boot (real): #code= clears the fragment AND the stored token in the SAME synchronous step, before the exchange settles", async (t) => {
  trackPageTimers(t);
  // 第 240f 批：兑换请求由用例手动放行。等假 fetch 真的进入 /api/session 再断言——不靠"模块加载多快"这种固定睡眠。
  // 第 240f 批续：在请求刚发出的那一刻记下片段与令牌的状态，再用记下的值断言——把清理挪到请求之后会被测红。
  let releaseExchange = null;
  const exchangeGate = new Promise((resolve) => { releaseExchange = resolve; });
  const atExchange = { checked: false, token: undefined, hash: undefined, replaceStates: [] };
  const browser = makeBrowser({
    hash: "#code=" + "ab".repeat(32),
    fetchImpl: async (url) => {
      if (url === "/api/session") {
        atExchange.checked = true;
        atExchange.token = browser.sessionStorage.getItem("wao_v2_token");
        atExchange.hash = browser.hash;
        atExchange.replaceStates = [...browser.replaceStates];
        await exchangeGate;
        return JSON_OK({ token: "cd".repeat(32), expiresAt: 1 });
      }
      return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
    },
  });
  browser.sessionStorage.setItem("wao_v2_token", "ee".repeat(32)); // 上一代的旧令牌
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  bootEpoch += 1;
  const importStarted = import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch);
  // import 触发 boot()：清片段与清存储是它同步段的一部分。等兑换请求离开页面（进入 /api/session），
  // 再断言那两步在请求发出的那一刻已经完成；随后才放行兑换（断言失败也放行并等 boot 落定）。
  try {
    await until(() => browser.fetches.some((fetch) => fetch.url === "/api/session"), "the code exchange to reach /api/session");
    assert.equal(atExchange.checked, true, "the exchange request was seen");
    assert.ok(!atExchange.token, "at the moment the request left, the stored token was already cleared");
    assert.ok(!String(atExchange.hash).includes("#code="), "at that moment the fragment was already cleared");
    assert.ok(atExchange.replaceStates.some((url) => !String(url).includes("#code=")), "the clear happened before the request (same synchronous step)");
  } finally {
    releaseExchange();
    await importStarted.catch(() => {});
  }
  const settle = () => new Promise((r) => setTimeout(r, 25));
  await settle();
  await settle();
});

test("boot (real): a dead code does not fall back to the old token; the exchange was attempted", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#code=" + "ab".repeat(32),
    fetchImpl: async (url) => {
      if (url === "/api/session") return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
      return JSON_OK({ status: "ready" });
    },
  });
  browser.sessionStorage.setItem("wao_v2_token", "ee".repeat(32));
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  assert.ok(!browser.sessionStorage.getItem("wao_v2_token"), "the dead code did not fall back to the old token");
  assert.equal(browser.fetches.some((f) => f.url.includes("/api/session")), true, "the exchange was attempted");
});

test("boot (real): pasting #workers?project=x&code=… into an OPEN page triggers a reload on hashchange", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#overview",
    fetchImpl: async () => JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  assert.equal(browser.reloaded, 0);
  // 带 project 筛选的 code 形态（本批自己生成的 URL）粘进来：splitCodeFromHash 判定 → 重载。
  browser.window.location.hash = `#workers?project=shop-api&code=${"ab".repeat(32)}`;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(browser.reloaded, 1, "the combined project+code fragment reloads the page");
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
  return Promise.resolve(handler({ method: "GET", url, headers: lowered }, res)).then(() => state);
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

/** Boot the real page (app.js) in a fake browser whose every fetch is answered by the real server; the stored token logs it in. */
async function openPage(t, { hash, lang = "zh", shell = false }) {
  const now = Date.now();
  const { snapshot, events } = worldAt(now);
  const readModel = {
    async refresh() {},
    snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }),
    readRunEvents: async (runId) => events[runId] ?? null,
    projectRepoRoot: () => null,
  };
  const server = createOwnerDashboardServer({ runDir: "/server/owned/runs", env: {}, nowFn: () => now, createReadModelFn: () => readModel });
  assert.equal(await server.refreshNow(), "ready");
  const browser = makeBrowser({
    shell,
    hash,
    fetchImpl: async (url, init) => {
      const answer = await driveServer(server.handler, String(url), init?.headers);
      return { status: answer.statusCode, ok: answer.statusCode >= 200 && answer.statusCode < 300, json: async () => JSON.parse(answer.body) };
    },
  });
  browser.sessionStorage.setItem("wao_v2_token", server.token);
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

test("boot (real): the Now page drawn from the real server's bodies — section titles and counts, the waiting rows (longest wait first), the running card, no Need-you bar anywhere, read back from the drawn regions", async (t) => {
  trackPageTimers(t);
  const { browser, server } = await openPage(t, { hash: "#now" });
  const { topbar, main } = browser.elements;
  const needRows = () => byClass(main, "row").filter((row) => String(row.getAttribute("data-fk") ?? "").startsWith("need:"));
  await until(() => byClass(main, "sec").length >= 3 && needRows().length >= 2, "the Now page to be drawn");
  // The page drew from the server's own bodies: the counts have the server's shape (open / unknown per kind).
  const overview = JSON.parse((await driveServer(server.handler, "/api/overview", { authorization: `Bearer ${server.token}` })).body);
  assert.deepEqual(Object.keys(overview.counts.decide).sort(), ["open", "unknown"], "counts.decide is { open, unknown }");
  assert.deepEqual(Object.keys(overview.counts.anomalies).sort(), ["open", "unknown"], "counts.anomalies is { open, unknown }");
  assert.deepEqual([overview.counts.decide.open, overview.counts.anomalies.open], [1, 1], "fixture: one delivery waits for the Lead, one run failed");
  // Titles: the page's own, then the sections in order with their counts (one going, two waiting); the Worker lanes come first.
  assert.equal(textOf(byClass(main, "sr-only")[0]), "现在", "the page name stays for screen readers");
  const secs = byClass(main, "sec");
  assert.deepEqual(secs.slice(0, 3).map(sectionTitle), ["Worker 车道", "正在干", "等主控处理"], "the section titles, in order");
  assert.deepEqual(secs.slice(1, 3).map((sec) => textOf(byClass(sec, "sec-n")[0])), ["1", "2"], "the counts beside the titles: one going, two waiting for the Lead");
  assert.match(textOf(byClass(secs[2], "side")[0]), /^最久已等 \d/, "the oldest wait on the section line");
  // The waiting rows: the delivery that has waited longest first, then the failure — the compact component.
  assert.deepEqual(needRows().map((row) => textOf(byClass(row, "row-title")[0])), ["Waiting for the Lead", "Broken"], "longest wait first");
  const delivery = atFk(main, "need:awaiting_decision:run_boot_wait");
  assert.ok(delivery, "the waiting delivery is a row with its own focus key");
  assert.equal(delivery.tag, "button");
  assert.equal(textOf(byClass(delivery, "stt")[0]), "交付了");
  assert.match(textOf(byClass(delivery, "row-sub")[0]), /已等 \d/, "the waiting time in the row's words");
  assert.equal(byClass(main, "copy-say").length + byClass(main, "copybox").length, 0, "the copy line lives in the detail's head now");
  const failed = atFk(main, "need:failed:run_boot_fail");
  assert.ok(failed, "the failure is a waiting row too");
  assert.equal(textOf(byClass(failed, "stt")[0]), "失败");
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
  ["run_boot_nt", { tone: "sym-ok", aria: "主控还没收下", words: "完成 · 主控还没收下", node: "row:run_boot_nt", listWords: "完成 · 主控还没收下" }],
]) {
  test(`boot (real): ${runId} opened from the Now page — its list row and the detail panel agree on colour, aria words and status words`, async (t) => {
    trackPageTimers(t);
    const { browser } = await openPage(t, { hash: `#now?run=${runId}` });
    const { main, sidebar } = browser.elements;
    await until(() => atFk(main, want.node) !== undefined && byClass(sidebar, "stat").length > 0, "the list row and the opened panel to be drawn");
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

test("boot (real): opened with no page in the fragment (what the launcher's URL leaves after the start code) it lands on Now, and both scroll columns float a thin thumb", async (t) => {
  trackPageTimers(t);
  const { browser } = await openPage(t, { hash: "", shell: true });
  const { main, listcol, sidebar } = browser.elements;
  await until(() => byClass(main, "sec").length >= 3, "the Now page to be drawn");
  assert.equal(browser.hash, "#now", "no fragment is the Now page, written canonically");
  assert.ok(!browser.replaceStates.some((url) => /#(?:hist|workers|map)/.test(String(url))), "no page and no project filter in any written fragment");
  assert.deepEqual(byClass(main, "sec").slice(0, 3).map(sectionTitle), ["Worker 车道", "正在干", "等主控处理"]);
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

test("boot (real): a 401 from any data request clears the stored token (api.js single-fetch hook)", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#token=" + "ee".repeat(32),
    fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }) }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(browser.fetches.length >= 1, "data requests left through the single fetch");
  assert.ok(!browser.sessionStorage.getItem("wao_v2_token"), "the 401 answers cleared the stored token");
});

test("api (145b-fix): a 401 from the detail / Activity / full text / image / stream handshake all clear the stored token", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }) });
  t.after(() => { globalThis.fetch = realFetch; });
  const cleared = [];
  api.bindTokenClear(() => cleared.push("cleared"));
  t.after(() => api.bindTokenClear(null));
  const token = "ee".repeat(32);
  const commit = "f".repeat(40);
  // 这些出口全都从 api.js 那唯一一处 fetch 走；401 的清理只写在那里。
  const results = [
    await api.request(api.workerPath("run_1"), token),
    await api.request(api.activityPath({ runId: "run_1" }), token),
    await api.request(api.eventPath({ runId: "run_1", seq: 1, part: "output" }), token),
    await api.requestImage(api.artifactPath({ runId: "run_1", commit, fileIndex: 0 }), token),
    await api.readStream(api.streamPath({ runId: "run_1" }), token, { onFrame() {} }),
  ];
  for (const result of results) assert.deepEqual(result, { ok: false, reason: "unauthorized" }, "every route reports the fixed 401 outcome");
  assert.equal(cleared.length, results.length, `every 401 cleared the stored token (cleared ${cleared.length} of ${results.length})`);
});
