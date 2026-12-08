// test/isolation-infra/ownerDashboardBoot.test.js
//
// 第 145b 批（修正一 #14）：用假 DOM 驱动真实的 boot()。
// 第 241 批：启动码与 sessionStorage 退役，链接口令换成"片段里 #key= → 同步清片段 → 一次数据
// 请求验证 → 成功才写 localStorage"。
//   - #key= 片段：清片段是【最早的同步步骤】（验证请求还在途时刷新，下一次加载读不到它）；
//   - 失效的 #key= 不覆盖存着的有效口令（并回落到存着的那一个）；旧 #code=/#token= 只清片段、显示提示；
//   - 已打开的页面粘进带 #key= 的链接：就地换口令（不重载），验证成功后才覆盖存储；
//   - 任一数据请求 401：只有"本次带的还是存着的那个值"才清（旧标签页迟到的 401 不删新值）。
// boot() 是模块加载即执行的入口：import 前装好 globals，import 后驱动。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import * as api from "../../src/owner-dashboard/v2/api.js";
import { LANG_STORAGE_KEY } from "../../src/owner-dashboard/v2/i18n.js";

// ===== 第 241 批：长期链接口令（服务每次鉴权都读这个文件）=====
const KEY_DIR = mkdtempSync(join(tmpdir(), "wao-dash-boot-key-"));
const KEY_FILE = join(KEY_DIR, "link.key");
const KEY = "ab".repeat(32);
const TEST_PORT = 18095;
const TEST_HOST = `127.0.0.1:${TEST_PORT}`;
writeFileSync(KEY_FILE, KEY);
after(() => rmSync(KEY_DIR, { recursive: true, force: true }));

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

test("boot (real): #key= clears the fragment in the SAME synchronous step, then verifies it — and only then stores it", async (t) => {
  trackPageTimers(t);
  // 验证请求由用例手动放行。等假 fetch 真的进入 /api/overview 再断言——不靠"模块加载多快"这种固定睡眠。
  // 在请求刚发出的那一刻记下片段与存储的状态，再用记下的值断言——把清理挪到请求之后会被测红。
  let releaseVerify = null;
  const verifyGate = new Promise((resolve) => { releaseVerify = resolve; });
  const atVerify = { checked: false, stored: undefined, hash: undefined, replaceStates: [] };
  // 服务端认可这个口令（真服务端 + 假浏览器）。
  const server = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, port: TEST_PORT, linkKeyFile: KEY_FILE, nowFn: () => 1_000_000,
    createReadModelFn: () => ({ refresh: async () => {}, snapshot: () => ({ generatedAt: "", projects: [], runs: [], consults: [] }) }),
  });
  await server.refreshNow();
  const browser = makeBrowser({
    hash: "#key=" + KEY,
    fetchImpl: async (url, init) => {
      if (url === "/api/overview") {
        atVerify.checked = true;
        atVerify.stored = browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY);
        atVerify.hash = browser.hash;
        atVerify.replaceStates = [...browser.replaceStates];
        await verifyGate;
        const answer = await driveServer(server.handler, String(url), init?.headers);
        return { status: answer.statusCode, ok: answer.statusCode >= 200 && answer.statusCode < 300, json: async () => JSON.parse(answer.body) };
      }
      return JSON_OK({ status: "loading" });
    },
  });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, "ee".repeat(32)); // 上一代的口令
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  t.after(() => server.close());
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  bootEpoch += 1;
  const importStarted = import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch);
  try {
    await until(() => browser.fetches.some((fetch) => fetch.url === "/api/overview"), "the verifying request to reach /api/overview");
    assert.equal(atVerify.checked, true, "the verifying request was seen");
    assert.ok(!String(atVerify.hash).includes("#key="), "at that moment the fragment was already cleared");
    assert.ok(atVerify.replaceStates.some((url) => !String(url).includes("#key=")), "the clear happened before the request (same synchronous step)");
    assert.equal(atVerify.stored, "ee".repeat(32), "the OLD stored key is still there while the new one is unproven");
  } finally {
    releaseVerify();
    await importStarted.catch(() => {});
  }
  const settle = () => new Promise((r) => setTimeout(r, 25));
  await settle();
  await settle();
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "after the server accepted it, the key was stored (overwriting the old value)");
});

test("boot (real): a stale #key= never overwrites the stored one — the page falls back to what already works", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#key=" + "ee".repeat(32), // 一条失效的旧书签
    fetchImpl: async (url, init) => {
      const answer = await driveServer(server.handler, String(url), init?.headers);
      return { status: answer.statusCode, ok: answer.statusCode >= 200 && answer.statusCode < 300, json: async () => JSON.parse(answer.body) };
    },
  });
  const server = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, port: TEST_PORT, linkKeyFile: KEY_FILE, nowFn: () => 1_000_000,
    createReadModelFn: () => ({ refresh: async () => {}, snapshot: () => ({ generatedAt: "", projects: [], runs: [], consults: [] }) }),
  });
  await server.refreshNow();
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  t.after(() => server.close());
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY); // 存着的好口令
  await bootIn(browser);
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "the stale bookmark did not overwrite the working key");
  assert.ok(!String(browser.hash).includes("#key="), "the stale fragment was still cleared");
  await until(() => browser.fetches.filter((fetch) => fetch.url === "/api/overview").length >= 2, "the poll falls back to the stored key");
  const overviews = browser.fetches.filter((fetch) => fetch.url === "/api/overview");
  assert.equal(overviews.at(-1).init.headers.authorization, `Bearer ${KEY}`, "the page reads data with the stored (working) key");
});

test("boot (real): a retired #code= / #token= link is cleared with NO exchange; with a stored key it is used SILENTLY (口径 1)", async (t) => {
  trackPageTimers(t);
  for (const hash of ["#code=" + KEY, "#token=" + KEY]) {
    // 第一帧数据先挂住：页面在数据到达之前的渲染才说明"有没有把链接当成没钥匙"。
    let releaseData = null;
    const dataGate = new Promise((resolveGate) => { releaseData = resolveGate; });
    const browser = makeBrowser({
      hash,
      fetchImpl: async (url, init) => {
        if (url === "/api/overview" && init?.headers?.authorization === `Bearer ${KEY}`) await dataGate;
        return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
      },
    });
    t.after(browser.restore);
    t.after(() => { delete globalThis.document; delete globalThis.window; });
    browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY); // 这个浏览器里存着口令
    await bootIn(browser);
    assert.equal(browser.fetches.some((f) => f.url.includes("/api/session")), false, `${hash}: no exchange is attempted`);
    assert.ok(!String(browser.hash).includes("code=") && !String(browser.hash).includes("token="), `${hash}: the retired fragment was cleared`);
    assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, `${hash}: the stored key is untouched`);
    assert.doesNotMatch(browser.elements.main.textContent, /This page must be opened from the dashboard link/, `${hash}: NO prompt is drawn (before any data arrived)`);
    assert.ok(browser.fetches.some((f) => f.url === "/api/overview" && f.init?.headers?.authorization === `Bearer ${KEY}`), `${hash}: the page reads data with the stored key`);
    releaseData();
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
  }
});

test("boot (real): a retired #code= / #token= link with NO stored key shows the fixed prompt", async (t) => {
  trackPageTimers(t);
  for (const hash of ["#code=" + KEY, "#token=" + KEY]) {
    const browser = makeBrowser({ hash, fetchImpl: async () => JSON_OK({ status: "ready" }) });
    t.after(browser.restore);
    t.after(() => { delete globalThis.document; delete globalThis.window; });
    await bootIn(browser);
    assert.equal(browser.fetches.some((f) => f.url.includes("/api/session")), false, `${hash}: no exchange is attempted`);
    assert.ok(!String(browser.hash).includes("code=") && !String(browser.hash).includes("token="), `${hash}: the retired fragment was cleared`);
    assert.ok(!browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), `${hash}: nothing was stored`);
    assert.match(browser.elements.main.textContent, /This page must be opened from the dashboard link/, `${hash}: the prompt is drawn (default language is English)`);
  }
});

test("boot (handshake 6): a late first verification is DISCARDED — it never writes the old key back over a newer paste", async (t) => {
  trackPageTimers(t);
  const A = "aa".repeat(32);
  const B = "bb".repeat(32);
  let releaseFirst = null;
  const firstGate = new Promise((resolveFirst) => { releaseFirst = resolveFirst; });
  const browser = makeBrowser({
    hash: `#now?key=${A}`,
    fetchImpl: async (url, init) => {
      if (init?.headers?.authorization === `Bearer ${A}` && url === "/api/overview") {
        await firstGate; // 首次验证被挂起
      }
      return JSON_OK({ status: "loading" });
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  bootEpoch += 1;
  const started = import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch);
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${A}`), "the first verification left the page");
  // 首次验证还在路上时粘贴第二条链接（只改片段）：hashchange 走同一条握手流程。
  browser.window.location.hash = `#now?key=${B}`;
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${B}`), "the second verification left the page");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), B, "the newer link stored its key");
  releaseFirst();
  await started;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), B, "the late first response did NOT write the old key back");
  assert.ok(!String(browser.hash).includes("key="), "both fragments were cleared");
});

test("boot (handshake 6/3): a late 200 must NOT write the old key back over a NEWER key saved by another tab", async (t) => {
  trackPageTimers(t);
  const OLD = "a1".repeat(32);
  const FRESH = "b2".repeat(32);
  let releaseOld = null;
  const oldGate = new Promise((resolveGate) => { releaseOld = resolveGate; });
  const browser = makeBrowser({
    hash: `#now?key=${OLD}`,
    fetchImpl: async (url, init) => {
      if (url === "/api/overview" && init?.headers?.authorization === `Bearer ${OLD}`) await oldGate;
      return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, OLD);
  globalThis.document = browser.document;
  globalThis.window = browser.window;
  bootEpoch += 1;
  const started = import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch);
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${OLD}`), "the verification left the page");
  // 另一个标签页存下了新口令（发验证请求之后、响应回来之前）。
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, FRESH);
  browser.window.dispatch("storage", { key: api.LINK_KEY_STORAGE_KEY });
  releaseOld();
  await started;
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), FRESH, "the late 200 did NOT overwrite the newer key");
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${FRESH}`), "the next request uses the newer key");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), FRESH, "and it is still there (no 401 clear)");
});

test("boot (handshake 3): a pasted INVALID link with a usable stored key keeps the page — no clear, no prompt, data keeps coming", async (t) => {
  trackPageTimers(t);
  const BAD = "c3".repeat(32);
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async (url, init) => {
      const auth = init?.headers?.authorization;
      if (auth === `Bearer ${BAD}`) return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
      return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  const before = browser.fetches.filter((f) => f.init?.headers?.authorization === `Bearer ${KEY}`).length;
  browser.window.location.hash = `#now?key=${BAD}`;
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${BAD}`), "the invalid link was verified");
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "the stored key is untouched");
  assert.doesNotMatch(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "no prompt: the page keeps working");
  // 页面照常用存储口令取数（切页会触发一轮请求）。
  browser.window.location.hash = "#hist";
  await until(() => browser.fetches.filter((f) => f.init?.headers?.authorization === `Bearer ${KEY}`).length > before, "the stored key keeps polling");
});

test("boot (handshake 6): a network failure while verifying does NOT clear a stored key (only a real 401 may)", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#key=" + KEY,
    fetchImpl: async () => { throw new TypeError("Failed to fetch"); },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "a network failure is not an auth failure");
  assert.match(browser.elements.main.textContent, /Cannot reach the dashboard server/, "the disconnect is shown");
  assert.doesNotMatch(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "not the link prompt");
});

test("boot (round 4 / opus 必改 1): the tab's own old-key 401 clears the store, but a VALID pasted link still wins — the 200 must not be thrown away", async (t) => {
  trackPageTimers(t);
  const NEW = "d4".repeat(32);
  let acceptOld = true;
  let releaseNew = null;
  const newGate = new Promise((resolveGate) => { releaseNew = resolveGate; });
  const browser = makeBrowser({
    hash: "#map",
    fetchImpl: async (url, init) => {
      const auth = init?.headers?.authorization;
      if (auth === `Bearer ${NEW}`) {
        await newGate; // 新链接的 200 晚于旧口令的 401
        return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
      }
      if (auth === `Bearer ${KEY}` && acceptOld) return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
      return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "map", "the tab sits on Map with the old key");
  acceptOld = false; // 服务端只认 NEW 了
  browser.window.location.hash = `#key=${NEW}`;
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${NEW}`), "the new link is being verified");
  // 这期间这个标签页自己的轮询带着旧口令收到 401（切一次页就会立刻发起一轮）：全局回调把存储清空。
  browser.window.location.hash = "#hist";
  await until(() => browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY) === "", "the old key was cleared by the 401");
  releaseNew();
  await until(() => browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY) === NEW, "the verified new key is written even though the store had been cleared");
  assert.doesNotMatch(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "no prompt: the new link wins");
  await until(() => browser.fetches.filter((f) => f.url === "/api/overview" && f.init?.headers?.authorization === `Bearer ${NEW}`).length >= 2, "polling continues with the new key");
});

test("boot (round 4 / sol 可选 3): a FAILING bare #key= link keeps the current page (no jump to Now); an explicit page fragment is still applied", async (t) => {
  trackPageTimers(t);
  const BAD = "e5".repeat(32);
  const browser = makeBrowser({
    hash: "#hist",
    fetchImpl: async (url, init) => {
      if (init?.headers?.authorization === `Bearer ${BAD}`) return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
      return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist");
  browser.window.location.hash = `#key=${BAD}`;
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${BAD}`), "the bare link was verified");
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist", "the page stays where it was");
  assert.equal(String(browser.hash), "#hist", "…and the URL keeps the current page (the key component is gone)");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "the working key is untouched");
  assert.doesNotMatch(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "no prompt");
  // 带明确页名的片段照旧：失效也应用它自己的页面状态。
  browser.window.location.hash = `#map?key=${BAD}`;
  await until(() => browser.document.documentElement.getAttribute("data-page") === "map", "an explicit page fragment is applied even when the key is bad");
});

test("boot (round 5 / sol 必改): a rejected bare link keeps the page AND the address bar (filters included) — refresh lands on the same page", async (t) => {
  trackPageTimers(t);
  const STAMP = "2026-01-01T00:00:00.000Z";
  const ready = () => JSON_OK({
    status: "ready", generatedAt: STAMP, counts: {}, projects: [], lanes: [], workers: [],
    decide: [], anomalies: [], resolved: [],
  });
  let acceptOld = true;
  const browser = makeBrowser({
    hash: "#hist?q=old",
    fetchImpl: async (url, init) => {
      if (init?.headers?.authorization === `Bearer ${KEY}` && acceptOld) return ready();
      return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist");
  acceptOld = false; // 服务端换过口令：同一个旧口令现在被拒
  browser.window.location.hash = `#key=${KEY}`; // 粘贴含同一个旧口令的裸链接
  await until(() => browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY) === "", "the rejected key was cleared");
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.match(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "the prompt is shown");
  assert.equal(String(browser.hash), "#hist?q=old", "the address bar keeps the current page AND its filters");
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist", "the drawing did not jump to Now");

  // "刷新"：地址栏片段完整编码了页面状态；带着可用口令重新打开 → 仍在历史页，筛选条件还在。
  const again = makeBrowser({ hash: browser.hash, fetchImpl: async () => ready() });
  t.after(again.restore);
  again.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  globalThis.document = again.document;
  globalThis.window = again.window;
  bootEpoch += 1;
  await import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpoch);
  await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  assert.equal(again.document.documentElement.getAttribute("data-page"), "hist", "a refresh lands on History");
  assert.equal(byClass(again.elements.main, "wk-search")[0]?.value, "old", "…with the search filter still there");
});

test("boot (round 5 / sol 必改): a malformed bare #key=short also keeps the page AND the address bar", async (t) => {
  trackPageTimers(t);
  const STAMP = "2026-01-01T00:00:00.000Z";
  const browser = makeBrowser({
    hash: "#hist?q=old",
    fetchImpl: async () => JSON_OK({
      status: "ready", generatedAt: STAMP, counts: {}, projects: [], lanes: [], workers: [],
      decide: [], anomalies: [], resolved: [],
    }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  browser.window.location.hash = "#key=short";
  await new Promise((resolveWait) => setTimeout(resolveWait, 40));
  assert.equal(String(browser.hash), "#hist?q=old", "the address bar keeps the current page AND its filters");
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist");
  assert.equal(byClass(browser.elements.main, "wk-search")[0]?.value, "old", "the filter is still there");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "the working key is untouched");
  assert.doesNotMatch(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "no prompt");
});

test("boot (round 5 / sol 可选 1): retired #token= / #code= links do NOT use the keep-page branch (round-2 behaviour)", async (t) => {
  trackPageTimers(t);
  for (const hash of ["#token=" + KEY, "#code=" + KEY]) {
    const browser = makeBrowser({ hash: "#hist?q=old", fetchImpl: async () => JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] }) });
    t.after(browser.restore);
    t.after(() => { delete globalThis.document; delete globalThis.window; });
    browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
    await bootIn(browser);
    browser.window.location.hash = hash;
    await new Promise((resolveWait) => setTimeout(resolveWait, 40));
    assert.equal(String(browser.hash), "", `${hash}: the retired fragment is cleared and NOT restored`);
    assert.equal(browser.document.documentElement.getAttribute("data-page"), "hist", `${hash}: the drawing stays where it was`);
    assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, `${hash}: the stored key is untouched`);
  }
});

test("boot (handshake 6): another tab's new key is used by THIS tab's next request (no cached key) and the page keeps reading", async (t) => {
  trackPageTimers(t);
  const FRESH = "cc".repeat(32);
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async (url, init) => {
      const auth = init?.headers?.authorization;
      if (auth === `Bearer ${FRESH}`) return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
      return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, KEY);
  await bootIn(browser);
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${KEY}`), "the first poll uses the stored key");
  // 另一个标签页存了新口令：storage 事件 + 本标签页下一次请求就必须用它。
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, FRESH);
  browser.window.dispatch("storage", { key: api.LINK_KEY_STORAGE_KEY });
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${FRESH}`), "the next request reads the shared key");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), FRESH, "and it was not cleared");
});

test("boot (handshake 6 + opus 3): an OLD tab's late 401 keeps working with the newer stored key instead of going dead", async (t) => {
  trackPageTimers(t);
  const STALE = "ee".repeat(32);
  const FRESH = "dd".repeat(32);
  let freshStored = false;
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async (url, init) => {
      const auth = init?.headers?.authorization;
      if (!freshStored) {
        freshStored = true;
        browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, FRESH); // 新标签页刚存下新口令
        return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
      }
      return auth === `Bearer ${FRESH}`
        ? JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] })
        : { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, STALE);
  await bootIn(browser);
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), FRESH, "the old tab's late 401 did not delete the new key");
  await until(() => browser.fetches.some((f) => f.init?.headers?.authorization === `Bearer ${FRESH}`), "the old tab keeps asking with the new key");
  assert.ok(!browser.elements.main.textContent.includes("This dashboard link was not accepted"), "the old tab does not stay on the error");
});

test("boot (handshake 6, sol 可选 2): clearing a pasted link applies the REMAINING page state (#hist?... really draws History)", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async () => JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  assert.equal(browser.document.documentElement.getAttribute("data-page"), "now");
  browser.window.location.hash = `#hist?project=shop-api&key=${KEY}`;
  await until(() => browser.document.documentElement.getAttribute("data-page") === "hist", "the remaining page state is applied");
  assert.equal(String(browser.hash), "#hist?project=shop-api", "the key component is gone and the page state stays");
  await until(() => browser.fetches.some((f) => String(f.url).startsWith("/api/workers?project=shop-api")), "the History page's own request went out");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "the key was stored after the verify");
});

test("boot (real): pasting a #key= link into an OPEN page adopts it in place (no reload) once the server accepts it", async (t) => {
  trackPageTimers(t);
  let accepted = false;
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async (url, init) => {
      if (url !== "/api/overview") return JSON_OK({ status: "ready", counts: {}, projects: [], lanes: [] });
      const authorized = init?.headers?.authorization === `Bearer ${KEY}`;
      if (accepted && authorized) return JSON_OK({ status: "loading" });
      return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  await bootIn(browser);
  assert.equal(browser.reloaded, 0);
  accepted = true;
  // 同一个页面换一个口令：只改片段的链接，不重载。
  browser.window.location.hash = `#hist?project=shop-api&key=${KEY}`;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(browser.reloaded, 0, "the link is adopted in place (241: no reload)");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), KEY, "the new key was stored after the server accepted it");
  assert.ok(!String(browser.hash).includes("key="), "the fragment component is cleared");
  assert.equal(String(browser.hash), "#hist?project=shop-api", "…and the page state sharing the fragment survives");
  assert.ok(browser.fetches.some((f) => f.url === "/api/overview" && f.init?.headers?.authorization === `Bearer ${KEY}`), "the page polls with the new key");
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
  const server = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, nowFn: () => now, port: TEST_PORT, linkKeyFile: KEY_FILE, createReadModelFn: () => readModel,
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
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, server.token); // 这个浏览器配置里已经存过有效口令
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

test("boot (real): a 401 on a request that carried the STORED key clears it and shows the prompt", async (t) => {
  trackPageTimers(t);
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }) }),
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, "ee".repeat(32));
  await bootIn(browser);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(browser.fetches.length >= 1, "data requests left through the single fetch");
  assert.ok(!browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), "the 401 answers cleared the stored key");
  assert.match(browser.elements.main.textContent, /This page must be opened from the dashboard link/, "the fixed prompt is drawn (default language is English)");
});

test("boot (real): an OLD tab's late 401 (it carried the old key) never deletes the key a NEW tab just stored", async (t) => {
  trackPageTimers(t);
  const STALE = "ee".repeat(32);
  const FRESH = "cd".repeat(32);
  let freshStored = false;
  const browser = makeBrowser({
    hash: "#now",
    fetchImpl: async (url, init) => {
      const carrying = init?.headers?.authorization;
      if (!freshStored) {
        // 旧标签页：它的请求带着旧口令；就在回答之前，新标签页把新口令存好了。
        freshStored = true;
        browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, FRESH);
        return { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
      }
      // 之后的请求（如果还有）按新口令回答。
      return carrying === `Bearer ${FRESH}`
        ? JSON_OK({ status: "loading" })
        : { status: 401, ok: false, json: async () => ({ error: "unauthorized" }) };
    },
  });
  t.after(browser.restore);
  t.after(() => { delete globalThis.document; delete globalThis.window; });
  browser.localStorage.setItem(api.LINK_KEY_STORAGE_KEY, STALE);
  await bootIn(browser);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(browser.fetches.length >= 1, "the old tab's request left");
  assert.equal(browser.localStorage.getItem(api.LINK_KEY_STORAGE_KEY), FRESH, "the new tab's value survived the old tab's late 401");
});

test("api (241): a 401 hands the presented value to the page — the page decides whether to clear", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }) });
  t.after(() => { globalThis.fetch = realFetch; });
  const seen = [];
  api.bindUnauthorized((presented) => seen.push(presented));
  t.after(() => api.bindUnauthorized(null));
  const key = "ee".repeat(32);
  const commit = "f".repeat(40);
  // 这些出口全都从 api.js 那唯一一处 fetch 走；401 的处理只写在那里。
  const results = [
    await api.request(api.workerPath("run_1"), key),
    await api.request(api.activityPath({ runId: "run_1" }), key),
    await api.request(api.eventPath({ runId: "run_1", seq: 1, part: "output" }), key),
    await api.requestImage(api.artifactPath({ runId: "run_1", commit, fileIndex: 0 }), key),
    await api.readStream(api.streamPath({ runId: "run_1" }), key, { onFrame() {} }),
  ];
  for (const result of results) assert.deepEqual(result, { ok: false, reason: "unauthorized" }, "every route reports the fixed 401 outcome");
  assert.deepEqual(seen, Array(results.length).fill(key), "every 401 hands the exact value the request carried");
});
