// test/isolation-infra/ownerDashboardV2Pano.test.js
//
// 第 237 批·画出来的这一半：全景的站台图、"一件事一行"的卡片、整张卡可点、旧版里留下的几处（折叠里的失败项）。
// 模型（分组、五格口径、站的推法、项目排序与收起）在 ownerDashboardV2Tasks.test.js；这里看节点和样式表。
//
//   Y  day       "过去 24 小时"卡：金底标题条、五格的顺序、出错用坏色、0 淡色、截断标"至少"
//   S  stations  站名行与回路线（只画线、不写字）、各站件数、最后一列的底色
//   J  projects  项目卡：编号 / 名 / 件数 / 折叠箭头；收起只剩一行方块；点标题条切换并记住
//   T  tracks    每件事一条轨道：站、停靠点、失败的红虚线、小标、时间字、脉冲只用 CSS
//   W  wide      宽屏：占满中间和右边两列；按容器宽度切带字节点；点一件事退回窄画法
//   C  cards     现在页：续修两轮一张卡带"第 2 轮"、审查人小块、整张卡可点（不嵌套按钮）
//   L  legacy    7 天以上的折叠里有一条"出了状况"的事项，点开不抛错
//
// 夹具：真实服务端链（ownerDashboardV2PanoWorld.js）。DOM 是内存假 DOM；只有 <button> 带点击处理。

process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import * as model from "../../src/owner-dashboard/v2/model.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as views from "../../src/owner-dashboard/v2/views.js";
import { GEN_MS, DAY, HOUR, MIN, COMMIT, ago, chain, snapConsult, snapDelivery, snapLive, snapRun, snapSeat, snapshotOf, taskSnapshot } from "./ownerDashboardV2PanoWorld.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CSS = readFileSync(join(HERE, "..", "..", "src", "owner-dashboard", "v2", "styles.css"), "utf8");
const cssRule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/>]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(CSS)?.[1] ?? "";

// ===== a tiny in-memory DOM =====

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
  get textContent() { return this.ownText !== null ? this.ownText : this.children.map((child) => child.textContent).join(""); }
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
const fakeDocument = { activeElement: null, createElement: (tag) => new FakeNode(tag), createTextNode: (text) => new FakeText(text), body: new FakeNode("body") };
before(() => {
  globalThis.document = fakeDocument;
  globalThis.window = { getSelection: () => ({ rangeCount: 0, isCollapsed: true, anchorNode: null }) };
});
after(() => { delete globalThis.document; delete globalThis.window; });

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const byFk = (root, fk) => find(root, (n) => n.getAttribute("data-fk") === fk)[0];
const region = () => { const node = new FakeNode("div"); fakeDocument.activeElement = null; return node; };
const recorder = () => {
  const calls = [];
  return new Proxy({ calls }, { get: (target, name) => (name in target ? target[name] : (...args) => { calls.push([name, ...args]); }) });
};
const UI = (over = {}) => ({ folds: {}, legacyOpen: { wait: false }, copy: null, startingOpen: false, run: null, pzOpen: {}, ...over });

let worldOnce = null;
const getWorld = () => (worldOnce ??= chain(taskSnapshot()));
const mainOf = (bodies, page) => ({ page, project: null, projectName: null, refMs: GEN_MS, bodies: { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention } });
const mapVm = async (bodies = null) => workers.mapPage(mainOf(bodies ?? await getWorld(), "map"));
const nowVm = async (bodies = null) => workers.nowPage(mainOf(bodies ?? await getWorld(), "now"), null);
const drawMap = async (lang = "en", ui = UI(), vm = null) => {
  const root = region();
  const actions = recorder();
  views.renderMain(root, vm ?? await mapVm(), lang, ui, actions);
  return { root, actions };
};
const drawNow = async (lang = "en", ui = UI(), vm = null) => {
  const root = region();
  const actions = recorder();
  views.renderMain(root, vm ?? await nowVm(), lang, ui, actions);
  return { root, actions };
};
const words = (node) => node.textContent.replace(/\s+/g, " ").trim();

// =====================================================================
// Y) THE PAST 24 HOURS
// =====================================================================

test("Y1 the card: a gold band ('Past 24 hours · as of hh:mm'), then five counts in the fixed order; errors above zero in the failure colour, a zero quiet", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_ok", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
    snapRun("run_bad", { state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR), failure: { category: "provider_error", code: "backend_error" } }),
  ] }));
  const { root } = await drawMap("en", UI(), await mapVm(bodies));
  const card = byClass(root, "pz-day")[0];
  assert.ok(card, "the card");
  const band = byClass(card, "r0")[0];
  assert.equal(byTag(band, "span")[0].textContent, "Past 24 hours");
  assert.match(byTag(band, "small")[0].textContent, /^as of \d\d:\d\d$/);
  assert.match(cssRule(".pz-day .r0"), /background:\s*var\(--accent\)[^}]*color:\s*var\(--on-accent\)/, "the gold band, like the other cards'");
  const tiles = byTag(byClass(card, "tiles")[0], "div");
  assert.deepEqual(tiles.map((tile) => byTag(tile, "b")[0].textContent), ["Dispatched", "Plan reviews", "Plans carried out", "Delivery reviews", "Errors"], "派发 › 方案会审 › 方案执行 › 交付会审 › 出错");
  assert.deepEqual(tiles.map((tile) => byTag(tile, "em")[0].textContent), ["2", "0", "1", "0", "1"]);
  assert.deepEqual(tiles.map((tile) => byTag(tile, "em")[0].className), ["", "zero", "", "zero", "bad"], "zero: quiet; errors above zero: the failure colour");
  assert.match(cssRule(".pz-day em.bad"), /color:\s*var\(--bad\)/);
  assert.match(cssRule(".pz-day em.zero"), /color:\s*var\(--mute\)/, "quiet is --mute: --faint is never a text colour");
  // Errors at zero are quiet too.
  const calm = await drawMap("en", UI(), await mapVm(await chain(snapshotOf({ runs: [snapRun("run_fine", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) })] }))));
  assert.equal(byTag(byClass(calm.root, "tiles")[0], "em").at(-1).className, "zero");
  // Chinese: the same card, the words of the Owner's table.
  const zh = await drawMap("zh", UI(), await mapVm(bodies));
  assert.equal(byTag(byClass(zh.root, "pz-day")[0], "span")[0].textContent, "过去 24 小时");
  assert.match(byTag(byClass(zh.root, "pz-day")[0], "small")[0].textContent, /^截至 \d\d:\d\d$/);
  assert.deepEqual(byTag(byClass(zh.root, "tiles")[0], "b").map((n) => n.textContent), ["派发", "方案会审", "方案执行", "交付会审", "出错"]);
});

test("Y2 a cut list says 'at least' on the card (and the page's own note says the tracks may be incomplete)", async () => {
  const bodies = await getWorld();
  const cut = { ...bodies, workers: { ...bodies.workers, truncated: true } };
  const en = await drawMap("en", UI(), await mapVm(cut));
  assert.match(byTag(byClass(en.root, "pz-day")[0], "small")[0].textContent, /^at least · as of \d\d:\d\d$/);
  assert.equal(byClass(en.root, "note").length, 1);
  const zh = await drawMap("zh", UI(), await mapVm(cut));
  assert.match(byTag(byClass(zh.root, "pz-day")[0], "small")[0].textContent, /^至少 · 截至 \d\d:\d\d$/);
  assert.doesNotMatch(byClass((await drawMap("en")).root, "pz-day")[0].textContent, /at least/);
});

// =====================================================================
// S) THE STATIONS
// =====================================================================

test("S1 the station row: five names with their counts (tasks), the Lead's column tinted, and the loop line over them — a line and an arrow, NO words", async () => {
  const { root } = await drawMap("en");
  const head = byClass(root, "pz-head")[0];
  const stations = byClass(head, "pz-sg");
  assert.deepEqual(stations.map((cell) => byTag(cell, "b")[0].textContent), ["Dispatch", "Work", "Deliver", "Verify", "Lead's turn"]);
  assert.deepEqual(stations.map((cell) => byTag(cell, "em")[0].textContent), ["0", "4", "0", "0", "3"], "counted in tasks");
  assert.deepEqual(stations.map((cell) => byTag(cell, "em")[0].className), ["zero", "", "zero", "zero", ""]);
  assert.deepEqual(stations.map((cell) => cell.className.split(" ").includes("lead")), [false, false, false, false, true], "the last column is the Lead's");
  const loop = byClass(head, "pz-loop")[0];
  assert.ok(loop && byClass(loop, "ah").length === 1, "the arrow lands on the first station (CSS draws the line)");
  assert.equal(loop.textContent, "", "no words on the line (the Lead sessions are counted by another batch)");
  assert.equal(loop.getAttribute("aria-hidden"), "true");
  assert.ok(!/session|主控会话|在 \d 个项目/.test(root.textContent), "nothing about live Lead sessions");
  // CSS: the loop starts above the last column's centre and lands on the first; the head sticks narrow.
  assert.match(cssRule(".pz-head"), /position:\s*sticky/);
  assert.match(cssRule(".pz-loop::before"), /left:\s*10%[^}]*right:\s*10%/);
  assert.match(cssRule(".pz-sg.lead"), /background:\s*var\(--zone\)/);
});

// =====================================================================
// J) THE PROJECT CARDS
// =====================================================================

test("J1 (240) a project card: a gold band (number, name, how many are moving, the fold arrow); FOLDED by default — every project, one with trouble too — showing ONE line of squares, each in its own station's column; a click opens it and the Owner's choice is remembered", async () => {
  const world = await getWorld();
  const vm = await mapVm(world);
  const { root, actions } = await drawMap("en");
  const cards = byClass(root, "pz-proj");
  assert.deepEqual(cards.map((card) => byTag(card, "b")[0].textContent), ["docs-site", "shop-api"], "ordered by their newest-created task: docs-site 5m, shop-api 12m (240)");
  // Default: everything folded, the one with something wrong included.
  for (const card of cards) {
    assert.ok(!card.className.split(" ").includes("open"), "no project opens by itself");
    assert.equal(byClass(card, "pz-rows").length, 0, "no tracks while folded");
    assert.equal(byClass(card, "pz-dens").length, 1, "the density line stands in");
    assert.equal(byClass(card, "pz-ph")[0].getAttribute("aria-expanded"), "false");
    assert.equal(byClass(byClass(card, "pz-ph")[0], "chev").length, 1);
  }
  const shop = cards.find((card) => byTag(card, "b")[0].textContent === "shop-api");
  const band = byClass(shop, "pz-ph")[0];
  assert.deepEqual(band.children.map((child) => child.className.split(" ")[0]), ["no", "", "cnt", "chev"]);
  assert.equal(byClass(band, "no")[0].textContent, "02", "the numbering follows the drawn order");
  assert.equal(byClass(band, "cnt")[0].textContent, "6 in motion");
  assert.equal(band.tag, "button");
  band.click();
  assert.deepEqual(actions.calls.pop(), ["togglePano", "shop-api", false], "a click on the folded band opens that project");
  // The density line: five columns, one square per task in its column.
  const dens = byClass(shop, "pz-dens")[0];
  assert.deepEqual(dens.children.map((column) => column.children.length), [0, 3, 0, 0, 3], "a square per task, in its own station's column");
  assert.match(cssRule(".pz-proj:not(.open) .pz-dens"), /display:\s*grid/);
  // The Owner opened it: the tracks are drawn; a folded one keeps its density line.
  const opened = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), vm);
  const one = byClass(opened.root, "pz-proj").find((card) => byTag(card, "b")[0].textContent === "shop-api");
  assert.ok(one.className.split(" ").includes("open"));
  assert.equal(byClass(one, "pz-rows").length, 1);
  assert.equal(byClass(one, "pz-task").length, 6);
  assert.equal(byClass(one, "pz-ph")[0].getAttribute("aria-expanded"), "true");
  const other = byClass(opened.root, "pz-proj").find((card) => byTag(card, "b")[0].textContent === "docs-site");
  assert.equal(byClass(other, "pz-rows").length, 0, "the other one is still folded");
  // No auto-open rule in the view model, and the view reads no width: wide and narrow draw the same fold.
  assert.equal("open" in vm.projects[0], false, "the default is the drawing's, not a per-count / per-trouble rule");
  assert.doesNotMatch(String(views.renderMain), /innerWidth|matchMedia|clientWidth/, "the fold does not depend on the screen's width");
  // The Owner's choice wins either way.
  const chosen = await drawMap("en", UI({ pzOpen: { "docs-site": true, "shop-api": false } }), vm);
  assert.deepEqual(byClass(chosen.root, "pz-proj").map((card) => card.className.split(" ").includes("open")), [true, false]);
});

test("J2 the foot: 'N more projects have nothing moving right now · History ›' opens a clean History; the legend names the four looks and the station not reached", async () => {
  const bodies = await chain(snapshotOf({ runs: [snapRun("run_x", { startedAt: ago(HOUR), terminalAt: ago(30 * MIN) })], projects: [{ slug: "shop-api", name: "shop-api", repo: "available", branchesObservedAt: null, consultRecords: "available" }, { slug: "idle-a", name: "idle-a", repo: "available", branchesObservedAt: null, consultRecords: "available" }] }));
  const { root, actions } = await drawMap("en", UI(), await mapVm(bodies));
  assert.equal(byClass(root, "pz-proj").length, 0);
  assert.equal(byClass(root, "empty")[0].textContent, "Nothing is moving right now.");
  const rest = byClass(root, "pz-rest")[0];
  assert.deepEqual(rest.children.map((child) => child.textContent), ["2 more projects have nothing moving right now", "History ›"]);
  rest.click();
  assert.deepEqual(actions.calls.pop(), ["navigate", "hist", true]);
  const legend = byClass(root, "pz-legend")[0];
  assert.deepEqual(byTag(legend, "span").map((span) => span.textContent), ["In progress", "Waiting for the Lead", "Delivered, not taken yet", "No activity", "Went wrong", "Station not reached"]);
  const zh = await drawMap("zh");
  assert.deepEqual(byTag(byClass(zh.root, "pz-legend")[0], "span").map((span) => span.textContent), ["正在办", "等主控处理", "交付了，还没收下", "没动静", "出了状况", "还没到的站"]);
  assert.deepEqual(byClass((await drawMap("zh", UI(), await mapVm(bodies))).root, "pz-rest")[0].children.map((child) => child.textContent), ["另有 2 个项目这会儿没有在动的事", "去历史 ›"]);
});

// =====================================================================
// T) THE TRACKS
// =====================================================================

test("T1 a track: its words on one line (square, title, small labels, time), the track under them with a stop per station — the ones passed solid, the failed one red with a dashed red line to the Lead's turn; the station and the place are data attributes (the page's policy refuses inline styles)", async () => {
  const { root, actions } = await drawMap("en", UI({ pzOpen: { "shop-api": true, "docs-site": true } }));
  const task = (id) => byFk(root, `pz:${id}`);
  // A going run: at the work station, the stops before it solid, the accent look.
  const going = task("run_l2");
  assert.deepEqual([going.getAttribute("data-s"), going.getAttribute("data-to"), going.getAttribute("data-f")], ["2", "2", null]);
  assert.ok(going.className.split(" ").includes("st-run"));
  assert.deepEqual(byClass(going, "pz-stop").map((stop) => stop.className.split(" ").slice(1).join(" ")), ["done", "cur", "", "", ""], "dispatch passed, work is the square itself, the rest not reached");
  assert.deepEqual(byClass(going, "pz-stop").map((stop) => stop.getAttribute("data-i")), ["1", "2", "3", "4", "5"]);
  assert.equal(byClass(going, "pz-mark").length, 1);
  assert.deepEqual(byClass(byClass(going, "pz-tags")[0], "pz-tags").length, 0);
  assert.deepEqual(byTag(byClass(going, "pz-tags")[0], "i").map((tag) => tag.textContent), ["Round 2"]);
  assert.equal(byClass(going, "ttl")[0].textContent, "Fix login timeout");
  assert.match(byClass(going, "pz-when")[0].textContent, /^running /);
  assert.equal(byClass(going, "pz-when")[0].getAttribute("data-dial"), String(GEN_MS - 12 * MIN), "a dial: the app's minute tick keeps it (no seconds on screen, Owner 240e)");
  going.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_l2"]);
  // A failed run: red, at the Lead's turn, the break on its station, the dashed line from there.
  const broke = task("run_bad");
  assert.deepEqual([broke.getAttribute("data-s"), broke.getAttribute("data-to"), broke.getAttribute("data-f")], ["5", "2", "2"]);
  assert.ok(broke.className.split(" ").includes("st-bad"));
  assert.deepEqual(byClass(broke, "pz-stop").map((stop) => stop.className.split(" ").slice(1).join(" ")), ["done", "fail", "", "", "cur"], "passed, broke here, ..., the Lead's turn is where it stands");
  assert.equal(byClass(broke, "broke").length, 1, "the dashed red line");
  assert.equal(byClass(broke, "pz-when")[0].textContent, "Failed · backend_error");
  assert.match(cssRule(".pz-ln.broke"), /border-top:\s*2px dashed var\(--bad\)/);
  assert.match(cssRule(".pz-stop.fail"), /background:\s*var\(--bad\)/);
  // A delivery waiting for the Lead, its reviewers disagreeing: the attention look, the Lead's turn, the labels.
  const split = task("run_ex");
  assert.ok(split.className.split(" ").includes("st-wait"));
  assert.equal(split.getAttribute("data-s"), "5");
  assert.deepEqual(byTag(byClass(split, "pz-tags")[0], "i").map((tag) => tag.textContent), ["3 reviewers", "Reviewers disagree"]);
  assert.match(byClass(split, "pz-when")[0].textContent, /^waiting /);
  // No activity: the hollow attention square and its words.
  const quiet = task("run_quiet");
  assert.ok(quiet.className.split(" ").includes("st-quiet"));
  assert.equal(byClass(quiet, "pz-when")[0].textContent, "no activity 00:40", "240f: the one clock, no seconds");
  // A plan review: one track at the work station, its count of answers in the words.
  const plan = task("run_pc3");
  assert.equal(plan.getAttribute("data-s"), "2");
  assert.equal(byClass(plan, "pz-when")[0].textContent, "in review · 2/3");
  // Every drawn thing says its state in words for a screen reader, and nothing is decoration but the marks.
  for (const node of byClass(root, "pz-task")) {
    assert.equal(node.tag, "button");
    assert.equal(node.getAttribute("aria-label").split(" · ").length, 3, "title · station · look");
    assert.equal(byClass(node, "pz-track")[0].getAttribute("aria-hidden"), "true");
  }
  // Chinese.
  const zh = await drawMap("zh", UI({ pzOpen: { "shop-api": true, "docs-site": true } }));
  assert.match(byClass(byFk(zh.root, "pz:run_l2"), "pz-when")[0].textContent, /^已运行 /);
  assert.equal(byClass(byFk(zh.root, "pz:run_bad"), "pz-when")[0].textContent, "失败 · backend_error");
  assert.deepEqual(byTag(byClass(byFk(zh.root, "pz:run_l2"), "pz-tags")[0], "i").map((tag) => tag.textContent), ["第 2 轮"]);
  assert.deepEqual(byTag(byClass(byFk(zh.root, "pz:run_ex"), "pz-tags")[0], "i").map((tag) => tag.textContent), ["3 位审查人", "审查意见不一"]);
});

test("T2 the open task is the marked track (any run of it opens it); only live tasks are tracks", async () => {
  const { root } = await drawMap("en", UI({ run: "run_l1", pzOpen: { "shop-api": true, "docs-site": true } }));
  assert.deepEqual(byClass(root, "sel").map((n) => n.getAttribute("data-fk")), ["pz:run_l2"], "round 1 is open: the task's track is the marked one");
  assert.equal(byClass(root, "pz-task").length, 7);
  assert.ok(!byFk(root, "pz:run_done") && !byFk(root, "pz:run_acc"), "finished and taken: History's");
});

test("T3 the drawing needs no inline style and no script: places are CSS attribute rules for 1..5, squares pulse in CSS with the one curve, reduced motion switches the pulse off", () => {
  for (let i = 1; i <= 5; i += 1) {
    for (const [selector, variable] of [["pz-task", "s"], ["pz-task", "to"], ["pz-task", "f"], ["pz-stop", "i"]]) {
      const attribute = variable === "i" ? "i" : variable;
      assert.match(CSS, new RegExp(`\\.${selector}\\[data-${attribute}="${i}"\\]\\s*\\{\\s*--${variable}:\\s*${i};`), `${selector}[data-${attribute}="${i}"]`);
    }
  }
  const source = readFileSync(join(HERE, "..", "..", "src", "owner-dashboard", "v2", "views.js"), "utf8");
  assert.doesNotMatch(source.split("// ----- the platform map")[1].split("function mapNodes")[0], /\.style\b|setAttribute\(\s*["']style|style:/, "the map writes no style");
  assert.match(CSS, /\.st-run \.pz-mark::after, \.st-run \.pz-node \.sq::after \{[^}]*animation:\s*sym-pulse 1570ms var\(--ease\) infinite/);
  assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{[^}]*animation:\s*none !important/s);
  assert.doesNotMatch(CSS.slice(CSS.indexOf("237 — the platform map")), /(?<![-\w])color:\s*var\(--faint\)/, "no text in --faint");
});

test("T4 the Lead's station is the Now page's own judgment: orange only where a decide item hangs, a fresh delivery neutral with its own time word, a delivery the Lead took not drawn — and the counts follow the drawing", async () => {
  const world = await getWorld();
  const map = await mapVm(world);
  const now = await nowVm(world);
  const drawnTask = (runId) => map.projects.flatMap((project) => project.tasks).find((task) => task.runId === runId);
  const waitOf = (runId) => now.wait.items.find((item) => item.entry?.runIds.includes(runId));
  // The three delivered things of the fixture:
  // 1. delivered and a decide item hangs on it: orange, counted with the Now page's own waiting items.
  assert.equal(drawnTask("run_ex").mode, "wait");
  assert.equal(drawnTask("run_ex").station, 5);
  assert.equal(waitOf("run_ex").face.tone, "warn", "the Now page's item is the attention colour");
  // 2. delivered, no decide item, the Lead has not taken it: neutral, still at the Lead's station, its own words.
  assert.equal(drawnTask("run_fresh").mode, "fresh");
  assert.equal(drawnTask("run_fresh").station, 5);
  assert.equal(drawnTask("run_fresh").when.kind, "delivered");
  assert.equal(waitOf("run_fresh"), undefined, "no decide item: the Now waiting list does not hold it");
  const freshRow = now.recent.entries.find((entry) => entry.card?.runId === "run_fresh");
  assert.ok(freshRow.card.voice.includes("wk.delivery.notTaken"), "the Now page says the Lead has not taken it");
  // 3. delivered and taken: the server already handled it, it is not drawn.
  assert.equal(drawnTask("run_acc"), undefined);
  assert.ok(now.recent.entries.some((entry) => entry.card?.runId === "run_acc"), "the Now page still lists it as just finished");
  // The station row counts what is drawn there; orange is the decide items' alone, the same batch as Now's.
  const station5 = map.projects.flatMap((project) => project.tasks).filter((task) => task.station === 5);
  assert.equal(map.stations[4].n, station5.length, "the Lead's count = the tasks drawn at the Lead's station");
  assert.equal(station5.filter((task) => task.mode === "wait").length, now.wait.items.filter((item) => item.face.tone === "warn").length, "orange count = the Now page's orange items");
  assert.equal(station5.filter((task) => task.mode === "bad").length, now.wait.items.filter((item) => item.face.tone === "bad").length, "red count = the Now page's red failures");
  // Drawn: the fresh delivery is neutral (never the attention colour) and says when it was delivered, not "waiting".
  assert.match(cssRule(".st-fresh"), /--c:\s*var\(--fg\)/, "the neutral look is the normal foreground, not gold and not orange");
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true, "docs-site": true } }), map);
  const fresh = byFk(root, "pz:run_fresh");
  assert.ok(fresh.className.split(" ").includes("st-fresh"));
  assert.match(byClass(fresh, "pz-when")[0].textContent, /^delivered · /);
  assert.doesNotMatch(byClass(fresh, "pz-when")[0].textContent, /^waiting|^已等/);
  assert.equal(byTag(byClass(root, "pz-sg").at(4), "em")[0].textContent, String(station5.length), "the station row's count follows the drawing");
  // The detail's top track stops where the map draws the task: a delivered, not-taken run is at the Lead's turn.
  assert.equal(model.trackFromRow(world.workers.workers.find((row) => row.runId === "run_fresh"), false).current, "decide");
});

test("T4b a long title stays whole in the accessible name while the drawing clips it to one line", async () => {
  const title = "G-D3a: the brief's collection line comes from the read diagnosis";
  const bodies = await chain(snapshotOf({ runs: [snapLive("run_long", { title })] }));
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), await mapVm(bodies));
  const task = byFk(root, "pz:run_long");
  assert.equal(byClass(task, "ttl")[0].textContent, title, "the whole title is in the node");
  assert.ok(task.getAttribute("aria-label").includes(title), "and the whole title is the accessible name");
});

test("T4c (240f) the reviewers' head count and 'Reviewers disagree' come from the SAME review session — an older split session's item never lands on the newest session's count", async () => {
  const bodies = await chain(snapshotOf({
    runs: [
      snapRun("run_twice", { title: "Reviewed twice", deliveryRequested: true, startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(3 * HOUR), settledSeq: 3 }) }),
      snapRun("run_old_s1", { title: "Old seat one", taskType: "delivery_review", laneId: "sol", agentId: "sol", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), terminalSeq: 5 }),
      snapRun("run_old_s2", { title: "Old seat two", taskType: "delivery_review", laneId: "astra", agentId: "astra", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), terminalSeq: 6 }),
      snapRun("run_new_s1", { title: "New seat", taskType: "delivery_review", laneId: "kimi", agentId: "kimi", startedAt: ago(2 * HOUR), terminalAt: ago(90 * MIN), terminalSeq: 7 }),
    ],
    consults: [
      snapConsult({ consultId: "review_old", reviewedRunId: "run_twice", createdAt: ago(4 * HOUR), seats: [snapSeat("run_old_s1", "PASS"), snapSeat("run_old_s2", "FIX_FIRST")] }),
      snapConsult({ consultId: "review_new", reviewedRunId: "run_twice", createdAt: ago(2 * HOUR), seats: [snapSeat("run_new_s1", "PASS")] }),
    ],
  }));
  assert.ok(bodies.attention.decide.some((item) => item.kind === "consult_split"), "fixture: the OLDER session disagreed");
  const vm = await mapVm(bodies);
  const task = vm.projects.flatMap((project) => project.tasks).find((item) => item.runIds.includes("run_twice"));
  assert.ok(task, "the task is on the map");
  assert.deepEqual(task.reviewers, { total: 1, in: 1, split: false }, "the newest session's own head count and verdicts");
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), vm);
  const drawn = byFk(root, `pz:${task.runId}`);
  assert.deepEqual(byTag(byClass(drawn, "pz-tags")[0], "i").map((tag) => tag.textContent), ["1 reviewer"], "no 'Reviewers disagree' from the older session");
  const zh = await drawMap("zh", UI({ pzOpen: { "shop-api": true } }), vm);
  assert.deepEqual(byTag(byClass(byFk(zh.root, `pz:${task.runId}`), "pz-tags")[0], "i").map((tag) => tag.textContent), ["1 位审查人"]);
});

// =====================================================================
// W) WIDE
// =====================================================================

test("W1 wide: the list column takes the middle AND the right column while the map is on and nothing is open; the drawing becomes labelled nodes from 860px of its own width; opening a task gives the right column back", () => {
  assert.match(cssRule(".pano"), /container-type:\s*inline-size/, "the drawing measures itself");
  const wide = /@media \(min-width: 900px\) \{\s*html\[data-page="map"\]:not\(\[data-detail="open"\]\) \.listcol \{ grid-column: 2 \/ 4; border-right: 0; \}[\s\S]*?\n\}/.exec(CSS)?.[0] ?? "";
  assert.ok(wide, "the wide rule for the map page");
  assert.match(wide, /\.detailcol,\s*html\[data-page="map"\]:not\(\[data-detail="open"\]\) \.detailcol\[hidden\] \{ display: none; \}/);
  assert.match(wide, /\.pano \{ max-width: 1240px; \}/);
  const container = /@container \(min-width: 860px\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
  assert.ok(container, "the container query");
  assert.match(container, /\.pz-node \{[^}]*position:\s*absolute[^}]*width:\s*calc\(20% - 14px\)/s, "a node as wide as its column, standing in it");
  assert.match(container, /\.pz-mark \{ display: none; \}/, "the small square gives way to the node");
  // A long title is ONE line with an ellipsis, never two lines running into the labels and the time; the
  // labels and the time keep their own row. The whole title stays in the button's accessible name (the DOM test).
  assert.match(container, /\.pz-node \.ttl \{[^}]*white-space:\s*nowrap/s, "the title never wraps inside the node");
  assert.match(container, /\.pz-node \.ttl \{[^}]*text-overflow:\s*ellipsis/s, "the rest is an ellipsis");
  assert.doesNotMatch(container, /-webkit-line-clamp/, "no two-line clamp: it would overlap the labels' row");
  assert.match(container, /\.pz-tags \{[^}]*grid-row:\s*2/, "the small labels sit on the second row");
  assert.match(container, /\.pz-when \{[^}]*grid-row:\s*2/, "and the time with them");
  // Narrow drawing: the selected track has its outline only while drawn narrow.
  assert.match(CSS, /@container \(max-width: 859px\) \{\s*\.pz-task\.sel \{ outline: 2px solid var\(--accent\); outline-offset: -2px; \}/);
  // The app tells the stylesheet which page is on (html[data-page]) and whether a run is open (html[data-detail]).
  const app = readFileSync(join(HERE, "..", "..", "src", "owner-dashboard", "v2", "app.js"), "utf8");
  assert.match(app, /setAttribute\("data-page", state\.ps\.page\)/);
  assert.match(app, /setAttribute\("data-detail", state\.ps\.run === null \? "closed" : "open"\)/);
});

// =====================================================================
// C) THE CARDS OF THE NOW PAGE: ONE THING, ONE CARD
// =====================================================================

test("C1 Now, by task: the two rounds are one card with 'Round 2', a plan review is one card with its reviewers as buttons, the delivered task whose reviewers disagree is one waiting card with its three reviewers; the counts are tasks", async () => {
  const vm = await nowVm();
  const { root, actions } = await drawNow("en");
  const secs = byClass(root, "sec");
  assert.deepEqual(secs.map((s) => [byTag(s, "em")[0].textContent, byTag(s, "b")[0].textContent, byClass(s, "sec-n")[0]?.textContent ?? null]),
    [["01", "Worker lanes", null], ["02", "Running", "4"], ["03", "Waiting for the Lead", "2"], ["04", "Just finished", null]], "tasks, not runs; the Worker lanes come first");
  // Two rounds, one card.
  const login = byFk(root, "card:run_l2").parent;
  assert.equal(byClass(login, "round-tag")[0].textContent, "Round 2");
  assert.equal(byClass(login, "card-title")[0].textContent, "Fix login timeout");
  assert.equal(byFk(root, "card:run_l1"), undefined, "round 1 has no card");
  // A plan review: its reviewers are the card's own buttons; the card says how many answered.
  const plan = byClass(root, "card").find((card) => byClass(card, "seat").length > 0);
  // A plan review with two or more reviewers: the band counts them ("3 reviewers"), the hat says which kind.
  assert.equal(byClass(byClass(plan, "r0")[0], "lane")[0].textContent, "3 reviewers");
  assert.equal(byClass(byClass(plan, "r0")[0], "lane-hat")[0].textContent, "Plan review");
  assert.equal(byClass(plan, "stt")[0].textContent, "2/3 reviewers answered");
  const seats = byClass(plan, "seat");
  assert.ok(seats.every((seat) => seat.tag === "button"));
  seats[0].click();
  assert.equal(actions.calls.pop()[0], "openRun");
  // The waiting task: one compact row; the disagreement is its status word, the reviewers are counted in words;
  // the delivery wait is the same task.
  const wait = byClass(root, "row").find((row) => byClass(row, "row-title")[0].textContent === "Order export");
  assert.ok(wait);
  assert.equal(byClass(wait, "stt")[0].textContent, "Reviewers disagree");
  assert.equal(byClass(wait, "seat").length, 0, "no reviewer chips on the waiting row");
  assert.match(byClass(wait, "row-sub")[0].textContent, /^Glm-pro · Reviewers disagree · waiting /);
  assert.match(byClass(wait, "row-sub")[0].textContent, /3\/3 reviewers answered/);
  assert.equal(byClass(wait, "dur")[0].getAttribute("data-dial"), String(GEN_MS - 2 * HOUR), "the speaking item's own wait: the split review was raised 2 hours ago");
  assert.equal(vm.wait.total, 2);
  // The silent run is a going card in the attention colour, not a waiting one.
  assert.ok(byFk(root, "card:run_quiet"));
  assert.ok(!byClass(root, "row").some((row) => byClass(row, "row-title")[0].textContent === "Slow job"));
});

/**
 * Three rounds of one task; the decide item hangs on round 1, the newest round (3) is already accepted.
 * Every round started BEFORE round 1's delivery settled (3h ago): no round is newer than the item's own
 * evidence time, so the item genuinely waits (batch 238 would otherwise call it "being handled").
 */
function roundsSnapshot() {
  return snapshotOf({ runs: [
    snapRun("run_x1", { title: "Same job", startedAt: ago(6 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("1"), settledAt: ago(3 * HOUR), settledSeq: 5 }) }),
    snapRun("run_x2", { title: "Same job", parentRunId: "run_x1", lineageRootRunId: "run_x1", startedAt: ago(5 * HOUR), terminalAt: ago(2 * HOUR) }),
    snapRun("run_x3", { title: "Same job", parentRunId: "run_x2", lineageRootRunId: "run_x1", startedAt: ago(4 * HOUR), terminalAt: ago(HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("3"), acceptance: { status: "accepted", decidedAt: ago(30 * MIN), decidedSeq: 6 }, settledAt: ago(HOUR) }) }),
  ] });
}

test("C3 the waiting row's square, status word and time come from the item that speaks — not from the representative round (a decide item on round 1, the newest round 3)", async () => {
  const bodies = await chain(roundsSnapshot());
  const vm = await nowVm(bodies);
  const item = vm.wait.items.find((entry) => entry.entry?.runIds.includes("run_x1"));
  assert.ok(item, "the task waits for the Lead");
  assert.equal(item.entry.kind, "card");
  assert.equal(item.entry.card.runId, "run_x3", "the representative is the newest round");
  assert.equal(item.entry.face.tone, "ok", "the representative itself is green: the Lead accepted round 3");
  assert.equal(item.face.tone, "warn", "the item that speaks is the attention colour");
  assert.equal(item.sinceMs, GEN_MS - 3 * HOUR, "the time is the speaking item's own wait");
  const { root } = await drawNow("en", UI(), vm);
  const row = byClass(root, "row").find((node) => byClass(node, "row-title")[0].textContent === "Same job");
  assert.ok(row, "one waiting row for the task");
  assert.equal(byClass(row, "round-tag")[0].textContent, "Round 3");
  assert.match(byClass(row, "sym")[0].className, /sym-warn/, "the square is orange");
  assert.match(byClass(row, "stt")[0].className, /tone-warn/, "and the status word with it");
  assert.equal(byClass(row, "dur")[0].getAttribute("data-dial"), String(GEN_MS - 3 * HOUR), "and the time");
});

/** A delivery review whose CIs all ended with nothing to say: two seats failed, one answered PASS. */
function failedSeatsSnapshot() {
  const seat = (runId, lane, over = {}) => snapRun(runId, {
    title: `Seat ${runId}`, laneId: lane, agentId: lane, taskType: "delivery_review",
    startedAt: ago(2 * HOUR), terminalAt: ago(100 * MIN), ...over,
  });
  return snapshotOf({
    runs: [
      snapRun("run_fr", { title: "Order export", deliveryRequested: true, startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("f"), acceptance: { status: "accepted", decidedAt: ago(HOUR), decidedSeq: 2 }, settledAt: ago(2 * HOUR) }) }),
      seat("run_fs1", "fable", { state: "failed", failure: { category: "provider_error", code: "backend_error" } }),
      seat("run_fs2", "kimi", { state: "failed", failure: { category: "provider_error", code: "backend_error" } }),
      seat("run_fs3", "sol"),
    ],
    consults: [snapConsult({
      consultId: "consult_f", reviewedRunId: "run_fr", createdAt: ago(2 * HOUR),
      seats: [snapSeat("run_fs1", null, { runState: "failed", replied: false }), snapSeat("run_fs2", null, { runState: "failed", replied: false }), snapSeat("run_fs3", "PASS")],
    })],
  });
}

test("C4 a review that ended without answers: its waiting row counts the seats that did not finish in the failure colour's words; on a running review card the chips say 'did not finish' (not 'no answer yet'), in both languages", async () => {
  const bodies = await chain(failedSeatsSnapshot());
  const vm = await nowVm(bodies);
  const { root } = await drawNow("en", UI(), vm);
  const row = byClass(root, "row").find((node) => byClass(node, "row-title")[0].textContent === "Order export");
  assert.ok(row, "the failed review is a waiting row");
  assert.equal(byClass(row, "stt")[0].textContent, "Failed");
  assert.equal(byClass(row, "seat").length, 0, "no chips on the row");
  assert.match(byClass(row, "row-sub")[0].textContent, /1\/3 reviewers answered · 2 reviewers did not finish/, "the ended seats with no verdict are counted, not drawn");
  const zh = await drawNow("zh", UI(), vm);
  const zhRow = byClass(zh.root, "row").find((node) => byClass(node, "row-title")[0].textContent === "Order export");
  assert.match(byClass(zhRow, "row-sub")[0].textContent, /1\/3 人已答 · 2 位审查人没完成/);
  // The chips themselves (a review still going: two seats ended without an answer, one still out).
  const runningSeats = snapshotOf({
    runs: [
      snapRun("run_ps1", { title: "Seat one", laneId: "fable", agentId: "fable", taskType: "delivery_review", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(100 * MIN), failure: { category: "provider_error", code: "backend_error" } }),
      snapRun("run_ps2", { title: "Seat two", laneId: "kimi", agentId: "kimi", taskType: "delivery_review", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(95 * MIN), failure: { category: "provider_error", code: "backend_error" } }),
      snapLive("run_ps3", { title: "Seat three", laneId: "sol", agentId: "sol", taskType: "delivery_review", startedAt: ago(5 * MIN), lastEffectAt: ago(MIN) }),
    ],
    consults: [snapConsult({
      consultId: "consult_p", reviewedRunId: null, createdAt: ago(2 * HOUR),
      seats: [snapSeat("run_ps1", null, { runState: "failed", replied: false }), snapSeat("run_ps2", null, { runState: "failed", replied: false }), snapSeat("run_ps3", null)],
    })],
  });
  const group = await chain(runningSeats);
  const groupRoot = (await drawNow("en", UI(), await nowVm(group))).root;
  const card = byClass(groupRoot, "card").find((node) => byClass(node, "seat").length > 0);
  assert.ok(card, "a running review's card carries its reviewer chips");
  const seats = byClass(card, "seat");
  assert.deepEqual(seats.map((seat) => seat.textContent), ["FableDid not finish", "KimiDid not finish", "Solno answer yet"], "an ended seat without a verdict did not finish; a running one has not answered yet");
  assert.ok(seats[0].className.split(" ").includes("seat-unfinished") && seats[1].className.split(" ").includes("seat-unfinished"), "the failure colour, not the dashed 'waiting' look");
  assert.ok(seats[2].className.split(" ").includes("seat-wait"));
  assert.match(cssRule(".seat-unfinished"), /color:\s*var\(--bad\)/);
  assert.match(cssRule(".seat-unfinished"), /border-color:\s*var\(--bad\)/);
  const zhGroup = (await drawNow("zh", UI(), await nowVm(group))).root;
  const zhCard = byClass(zhGroup, "card").find((node) => byClass(node, "seat").length > 0);
  assert.deepEqual(byClass(zhCard, "seat").map((seat) => seat.textContent), ["Fable没完成", "Kimi没完成", "Sol还没答"]);
});

test("C2 the whole card opens its run: the main button's hit area is stretched over the card in CSS; the reviewers and the details fold are buttons of their own above it; no button inside a button, and only buttons are clickable", async () => {
  // CSS: the pseudo-element covers the card (the card is the positioned box); the parts that must stay separate sit above.
  assert.match(CSS, /(?:^|\n)\.card\s*\{\s*position:\s*relative;/, "the card is the positioned box");
  assert.match(cssRule(".card-main::after"), /content:\s*""[^}]*position:\s*absolute[^}]*inset:\s*0/);
  assert.match(cssRule(".card .seat, .card .acc"), /position:\s*relative[^}]*z-index:\s*1/);
  // DOM: seats and the fold are SIBLINGS of the main button, never inside it.
  const { root } = await drawNow("en", UI({ legacyOpen: { wait: true } }));
  const cards = byClass(root, "card");
  assert.ok(cards.length >= 4);
  for (const card of cards) {
    const mains = card.children.filter((child) => child.tag === "button" && child.className.split(" ").includes("card-main"));
    assert.ok(mains.length <= 1);
    for (const main of mains) assert.equal(byTag(main, "button").length, 0, "no button inside the main button");
    for (const seat of byClass(card, "seat")) assert.ok(!mains.some((main) => main.contains(seat)), "a reviewer is not inside the main button");
    for (const fold of byClass(card, "acc")) assert.ok(!mains.some((main) => main.contains(fold)));
  }
  // The waiting rows are one button each, with nothing nested inside them.
  for (const row of byClass(root, "row")) assert.equal(byTag(row, "button").length, 0);
  for (const node of find(root, (n) => n.listeners.has("click"))) assert.equal(node.tag, "button", "only a <button> has a click handler");
});

// =====================================================================
// L) THE FOLD OF THE OLD, AND A DRAWING THAT MUST NOT FAIL
// =====================================================================

test("L1 a waiting task older than 7 days is in the fold at the END of the list, not in 'the longest wait'; opened, every row in it is drawn — the item with an 'unhealthy' kind used to take the whole page down", async () => {
  const bodies = await getWorld();
  const oldRow = { ...bodies.workers.workers.find((row) => row.runId === "run_bad"), runId: "run_old", taskKey: "run_old", title: "Eight days ago", startedAt: ago(8 * DAY + HOUR), terminalAt: ago(8 * DAY), attentionIds: [] };
  const oldFailed = { id: "failed:run_old", kind: "failed", state: "open", runIds: ["run_old"], projectSlugs: ["shop-api"], since: ago(8 * DAY), evidence: [], failure: { category: "provider_error", code: "backend_error" }, followUp: "none", followUpRuns: [] };
  const oldSilent = { id: "silent:run_quiet", kind: "silent", state: "open", runIds: ["run_quiet"], projectSlugs: ["shop-api"], since: ago(9 * DAY), evidence: [] };
  const withOld = {
    ...bodies,
    workers: { ...bodies.workers, workers: [...bodies.workers.workers, oldRow] },
    attention: { ...bodies.attention, anomalies: [...bodies.attention.anomalies.filter((item) => item.kind !== "silent"), oldFailed, oldSilent] },
  };
  const vm = await nowVm(withOld);
  assert.equal(vm.wait.legacy.length, 1);
  const closed = await drawNow("en", UI(), vm);
  assert.equal(byClass(closed.root, "legacy").length, 1);
  assert.equal(byClass(byClass(closed.root, "legacy")[0], "row").length, 0, "folded");
  // The fold is the LAST thing of the waiting section: right after the waiting rows, before "Just finished".
  const kids = closed.root.children.map((child) => child.className.split(" ")[0]);
  assert.equal(kids[kids.indexOf("legacy") - 1], "rows");
  assert.equal(kids[kids.indexOf("legacy") + 1], "sec");
  const open = await drawNow("zh", UI({ legacyOpen: { wait: true } }), vm);
  const folded = byClass(byClass(open.root, "legacy")[0], "row");
  assert.equal(folded.length, 1);
  assert.equal(byClass(folded[0], "row-title")[0].textContent, "Eight days ago");
  assert.equal(byClass(folded[0], "sym")[0].className.includes("sym-bad"), true, "a failure is red, in the fold too");
  assert.equal(byClass(byClass(open.root, "sec")[2], "sec-n")[0].textContent, "3", "the fold counts");
  // The silent one, 9 days old, is a going card and not in the list at all.
  assert.equal(vm.wait.items.some((item) => item.kind === "silent") || vm.wait.legacy.some((item) => item.kind === "silent"), false);
  void views;
});

test("W1b (Owner 240b) the expanded project's spine is gold: the vertical line left of its tracks uses --accent (not --line / --line2), same width/position/length", () => {
  const spine = cssRule(".pz-task::before");
  assert.match(spine, /border-left:\s*2px solid var\(--accent\)/, "the line that ties a project's tracks is the accent");
  assert.doesNotMatch(spine, /var\(--line2?\)/, "never the grey separator colours");
  assert.match(spine, /left:\s*calc\(var\(--gut\) \/ -2 - 1px\)/, "position unchanged");
  assert.match(spine, /top:\s*0/);
  assert.match(spine, /bottom:\s*0/);
  assert.match(cssRule(".pz-task:last-child::before"), /height:\s*40px/, "it still stops at the last track");
  assert.doesNotMatch(CSS, /\.pz-dens\s+\.pz-task::before/, "the folded line has no spine at all");
});
