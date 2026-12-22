// test/isolation-infra/ownerDashboardV2Pano.test.js
//
// 第 237 批·画出来的这一半：全景的站台图、"一件事一行"的卡片、整张卡可点、旧版里留下的几处（折叠里的失败项）。
// 模型（分组、五格口径、站的推法、项目排序与收起）在 ownerDashboardV2Tasks.test.js；这里看节点和样式表。
//
//   N  no card   (242b round 4) "过去 24 小时"搬到历史页顶部：全景页不再有这张卡，从五站开始
//   S  stations  站名行与回路线：五格整宽等分；线中间写标题（屏幕阅读器可读），箭头仍静默
//   M  measure   按样式表量 getBoundingClientRect：五格、箭头尖、项目卡各格的中线都在各自格的中央（≤1px）
//   J  projects  项目卡：编号 / 名 / 件数 / 折叠箭头；收起只剩一行方块；点标题条切换并记住
//   T  tracks    每件事一条轨道：站、停靠点、失败的红虚线、小标、时间字、脉冲只用 CSS
//   W  wide      宽屏：占满中间和右边两列；按容器宽度切带字节点；点一件事退回窄画法
//   R  row       242b round 8：多轮"处理中"由最新一轮说话；375 宽标题留最小宽度、状态省略号 + title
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
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";
import { DIAGNOSIS_CATEGORIES } from "../../src/diagnosis.js";
import { GEN_MS, DAY, HOUR, MIN, COMMIT, NONE, ago, cardsOpen, chain, closedLineageSnapshot, snapConsult, snapDelivery, snapLive, snapProject, snapRun, snapSeat, snapshotOf, taskSnapshot } from "./ownerDashboardV2PanoWorld.js";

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
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0; this.style = {}; this.rect = null;
  }
  // Measured only where the M test lays the drawing out (the fake DOM has no layout engine).
  getBoundingClientRect() {
    assert.ok(this.rect !== null, `measured before it was laid out: ${this.className || this.tag}`);
    return this.rect;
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
const fakeDocument = { activeElement: null, createElement: (tag) => new FakeNode(tag), createElementNS: (ns, tag) => new FakeNode(tag), createTextNode: (text) => new FakeText(text), body: new FakeNode("body") };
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
const UI = (over = {}) => ({ legacyOpen: { wait: false }, copy: null, startingOpen: false, run: null, pzOpen: {}, pick: null, brands: {}, ...over, folds: cardsOpen(over.folds) });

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

// =====================================================================
// N) NO PAST-24-HOURS CARD ON THE MAP (242b round 4: it moved to History)
// =====================================================================

test("N1 (242b round 4) the Map page no longer carries the past-24-hours card: the drawing opens on the station head, above the five stations", async () => {
  const { root } = await drawMap("en");
  assert.equal(byClass(root, "pz-day").length, 0, "the card lives at the top of History now");
  assert.equal(byClass(root, "day-chips").length, 0, "no chip card here either");
  const pano = byClass(root, "pano")[0];
  assert.equal(pano.children[0].className.split(" ")[0], "pz-head", "the Map opens on the five stations");
  assert.equal(byClass(pano.children[0], "pz-cap").length, 1, "with the loop line title");
});

// =====================================================================
// S) THE STATIONS
// =====================================================================

test("S1 the station row: five names with their counts (tasks), the Lead's column tinted; over them the loop line, its arrow landing on the first station — the five columns split the drawing's full width", async () => {
  const { root } = await drawMap("en");
  const head = byClass(root, "pz-head")[0];
  const stations = byClass(head, "pz-sg");
  assert.deepEqual(stations.map((cell) => byTag(cell, "b")[0].textContent), ["Dispatch", "Work", "Deliver", "Verify", "Lead's turn"]);
  assert.deepEqual(stations.map((cell) => byTag(cell, "em")[0].textContent), ["0", "4", "0", "0", "3"], "counted in tasks");
  assert.deepEqual(stations.map((cell) => byTag(cell, "em")[0].className), ["zero", "", "zero", "zero", ""]);
  assert.deepEqual(stations.map((cell) => cell.className.split(" ").includes("lead")), [false, false, false, false, true], "the last column is the Lead's");
  const loop = byClass(head, "pz-loop")[0];
  assert.ok(loop && byClass(loop, "ah").length === 1, "the arrow lands on the first station (CSS draws the line)");
  assert.equal(loop.getAttribute("aria-hidden"), "true", "the line and its arrow are decoration");
  assert.ok(!/session|主控会话|在 \d 个项目/.test(root.textContent), "nothing about live Lead sessions");
  // CSS: the head sticks narrow; the line runs above the columns' centres, from the last one back to the first.
  assert.match(cssRule(".pz-head"), /position:\s*sticky/);
  assert.match(cssRule(".pz-loop::before"), /left:\s*10%[^}]*right:\s*10%/);
  assert.doesNotMatch(cssRule(".pz-loop"), /margin-left/, "the line spans the whole drawing");
  assert.doesNotMatch(cssRule(".pz-st"), /margin-left/, "the five columns split the whole width");
  assert.doesNotMatch(cssRule(".pz-dens"), /margin-left/, "the folded card's columns too");
  assert.doesNotMatch(cssRule(".pz-rows"), /margin-left/, "and the open card's");
  assert.match(cssRule(".pz-sg.lead"), /background:\s*var\(--zone\)/);
});

test("S2 (242b) the loop line carries its title: the words cut a gap in the line in the day card's gold small caps; a screen reader reads them while the line and its arrow stay silent; both languages fit at 400px", async () => {
  for (const [lang, text] of [["en", "Right now · where each task is"], ["zh", "此刻 · 每件事走到哪一站"]]) {
    const { root } = await drawMap(lang);
    const head = byClass(root, "pz-head")[0];
    const loop = byClass(head, "pz-loop")[0];
    const caption = byClass(head, "pz-cap")[0];
    assert.ok(caption, `${lang}: the words on the line`);
    assert.equal(caption.textContent, text);
    // The words are visible text, not decoration: nothing above them is hidden from a screen reader.
    for (let node = caption; node; node = node.parentNode) assert.notEqual(node.getAttribute?.("aria-hidden"), "true", `${lang}: the title is read aloud`);
    assert.equal(loop.getAttribute("aria-hidden"), "true", `${lang}: the line stays silent`);
    assert.ok(loop.contains(byClass(loop, "ah")[0]), `${lang}: the arrow is part of the silent drawing`);
    assert.ok(!loop.contains(caption), `${lang}: the words live beside the silent drawing, not inside it`);
  }
  const cap = cssRule(".pz-cap");
  assert.match(cap, /position:\s*absolute/);
  assert.match(cap, /left:\s*50%/);
  assert.match(cap, /transform:\s*translate\(-50%,\s*-50%\)/);
  assert.match(cap, /padding:\s*0 10px/);
  assert.match(cap, /background:\s*var\(--bg\)/, "its background cuts the gap in the line");
  assert.match(cap, /font:\s*600 11px\/16px var\(--font\)/);
  assert.match(cap, /letter-spacing:\s*0\.08em/);
  assert.match(cap, /color:\s*var\(--accent\)/, "the same gold as the day card's title");
  assert.match(cap, /text-transform:\s*uppercase/, "small caps, both languages (Chinese has no case)");
  assert.match(cap, /white-space:\s*nowrap/);
  assert.match(cap, /max-width:\s*70%/);
  // The words sit ON the line: the same top as the line the head draws (the line moved down to make room), and the
  // head itself is the anchored box they are placed in.
  assert.match(cssRule(".pz-head"), /position:\s*(?:sticky|relative)/, "the head anchors the words");
  assert.equal(declOf(cssRule(".pz-cap"), "top"), declOf(cssRule(".pz-loop::before"), "top"));
  assert.match(cssRule(".pz-loop"), /height:\s*26px/);
  // At 400px of drawing width the longest string fits in what the cap may take: 70% less its 10px sides.
  // (An estimate — CJK one em a glyph, Latin 0.68em a character, both plus the rule's .08em tracking; the real
  // type is the browser's to set, and this suite has no browser.)
  const room = 0.7 * 400 - 20;
  const estimate = (text) => [...text].reduce((sum, char) => sum + (/[\u4e00-\u9fff·]/.test(char) ? 1 : 0.68) * 11 + 0.08 * 11, 0);
  for (const text of ["Right now · where each task is", "此刻 · 每件事走到哪一站"]) {
    assert.ok(estimate(text) <= room, `${text}: ${estimate(text).toFixed(1)}px of the ${room}px the cap may use`);
  }
});

// ----- how the drawing's columns are measured (242b) -----

/** One declaration of a rule body (`null` when the rule does not set it). */
const declOf = (rule, prop) => new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`).exec(rule)?.[1]?.trim() ?? null;
const pxDecl = (rule, prop, fallback = 0) => {
  const value = declOf(rule, prop);
  if (value === null) return fallback;
  const px = /^(-?\d+(?:\.\d+)?)px$/.exec(value);
  assert.ok(px, `${prop}: a pixel value, got ${value}`);
  return Number(px[1]);
};
const pctDecl = (rule, prop) => {
  const value = declOf(rule, prop);
  const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(value ?? "");
  assert.ok(pct, `${prop}: a percentage, got ${value}`);
  return Number(pct[1]) / 100;
};
/** The drawing's old gutter (16px, 20px from 860px of drawing width): the left margin the grids carried. */
const gutOf = (width) => {
  const wide = /@container \(min-width: 860px\) \{[\s\S]*?\.pano \{ --gut: (\d+)px/.exec(CSS)?.[1];
  return width >= 860 && wide !== undefined ? Number(wide) : pxDecl(cssRule(".pano"), "--gut", 16);
};
/** A length declaration in px, or the drawing's gutter (the margins the grids carried before 242b). */
const lengthOf = (rule, prop, width, fallback = 0) => {
  const value = declOf(rule, prop);
  if (value === null) return fallback;
  if (value === "var(--gut)") return gutOf(width);
  const px = /^(-?\d+(?:\.\d+)?)px$/.exec(value);
  assert.ok(px, `${prop}: a pixel length or var(--gut), got ${value}`);
  return Number(px[1]);
};
const centreOf = (node) => {
  const rect = node.getBoundingClientRect();
  return (rect.left + rect.right) / 2;
};
const isOpen = (card) => card.className.split(" ").includes("open");

/**
 * Give the drawing's boxes the rects the stylesheet declares, at one drawing width: the grids' left margins,
 * the loop's 10%…90% line, the arrow's offset, the card's border and its fifth columns. The fake DOM has no
 * layout engine, so this pass stands in for one; the test reads the boxes back through getBoundingClientRect.
 * A gutter left on any grid moves these numbers with it — which is exactly the regression being measured.
 */
function layOutPano(root, width) {
  const loop = byClass(root, "pz-loop")[0];
  const loopMargin = lengthOf(cssRule(".pz-loop"), "margin-left", width);
  const loopBox = { left: loopMargin, width: width - loopMargin };
  loop.rect = { left: loopBox.left, right: loopBox.left + loopBox.width, width: loopBox.width };
  const lineRule = cssRule(".pz-loop::before");
  const line = {
    left: loopBox.left + pctDecl(lineRule, "left") * loopBox.width,
    right: loopBox.left + loopBox.width - pctDecl(lineRule, "right") * loopBox.width,
  };
  const arrowRule = cssRule(".pz-loop .ah");
  const arrow = byClass(loop, "ah")[0];
  const arrowWidth = 2 * Number(/border:\s*([\d.]+)px solid transparent/.exec(arrowRule)?.[1] ?? NaN);
  assert.ok(Number.isFinite(arrowWidth), "the arrow's border is readable");
  const arrowLeft = loopBox.left + pctDecl(arrowRule, "left") * loopBox.width + lengthOf(arrowRule, "margin-left", width);
  arrow.rect = { left: arrowLeft, right: arrowLeft + arrowWidth, width: arrowWidth };
  // The five station columns, each a fifth of the drawing's full width; the name is a block as wide as its column.
  const stations = byClass(root, "pz-st")[0];
  const stMargin = lengthOf(cssRule(".pz-st"), "margin-left", width);
  const cell = (width - stMargin) / 5;
  byClass(stations, "pz-sg").forEach((column, index) => {
    const left = stMargin + index * cell;
    column.rect = { left, right: left + cell, width: cell };
    byTag(column, "b")[0].rect = { ...column.rect };
  });
  // The project cards: their columns lie inside the card's border.
  const border = Number(/^(-?[\d.]+)px/.exec(declOf(cssRule(".pz-proj"), "border") ?? "")?.[1] ?? NaN);
  assert.ok(Number.isFinite(border), "the card's border is readable");
  const densMargin = lengthOf(cssRule(".pz-dens"), "margin-left", width);
  const rowsMargin = lengthOf(cssRule(".pz-rows"), "margin-left", width);
  const content = width - 2 * border;
  for (const card of byClass(root, "pz-proj")) {
    if (!isOpen(card)) {
      const dcell = (content - densMargin) / 5;
      byTag(byClass(card, "pz-dens")[0], "span").forEach((column, index) => {
        const left = border + densMargin + index * dcell;
        column.rect = { left, right: left + dcell, width: dcell };
        for (const square of byTag(column, "i")) square.rect = { left: left + (dcell - 10) / 2, right: left + (dcell + 10) / 2, width: 10 };
      });
    } else {
      const rowWidth = content - rowsMargin;
      // 242b round 9: the track spans the task's CONTENT box — the row's own left/right padding (which a narrow
      // row carries; the wide block zeroes it) is where the squares would be measured from.
      const rowPadding = width >= 860 ? [] : declOf(cssRule(".pz-task"), "padding")?.split(/\s+/) ?? [];
      const padLeft = Number(/(-?[\d.]+)px/.exec(rowPadding[3] ?? "")?.[1] ?? 0);
      const padRight = Number(/(-?[\d.]+)px/.exec(rowPadding[1] ?? "")?.[1] ?? 0);
      const trackWidth = rowWidth - padLeft - padRight;
      const trackLeft = border + rowsMargin + padLeft;
      for (const task of byClass(byClass(card, "pz-rows")[0], "pz-task")) {
        task.rect = { left: border + rowsMargin, width: rowWidth };
        for (const stop of byClass(task, "pz-stop")) {
          const at = Number(stop.getAttribute("data-i"));
          const centre = trackLeft + (0.1 + (at - 1) * 0.2) * trackWidth;
          stop.rect = { left: centre - 5, right: centre + 5, width: 10 };
        }
        const mark = byClass(task, "pz-mark")[0];
        if (mark !== undefined) {
          const station = Number(task.getAttribute("data-s"));
          const centre = trackLeft + (0.1 + (station - 1) * 0.2) * trackWidth;
          mark.rect = { left: centre - 8, right: centre + 8, width: 16 };
        }
      }
    }
  }
  return { line, border };
}

test("M1 (242b) the drawing's five columns split the FULL width: at 1240px and at 400px, every station's name, the loop's down-arrow tip and each project card's column (its folded squares, its open track's stops) sit at that column's centre — within 1px, with no left gutter shifting them", async () => {
  // One card open (its tracks) and one folded (its line of squares): both halves of a card are measured.
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true } }));
  const cards = byClass(root, "pz-proj");
  assert.ok(cards.some((card) => isOpen(card)) && cards.some((card) => !isOpen(card)), "fixture: one card open, one folded");
  for (const width of [1240, 400]) {
    const { line, border } = layOutPano(root, width);
    const fifth = (index) => (index + 0.5) * width / 5;
    // 1. The five station names, each at the centre of its own full-width fifth.
    const columns = byClass(root, "pz-sg");
    assert.equal(columns.length, 5);
    columns.forEach((column, index) => {
      const off = Math.abs(centreOf(byTag(column, "b")[0]) - fifth(index));
      assert.ok(off <= 1, `${width}px: station ${index + 1}'s name is ${off.toFixed(2)}px off its column's centre`);
    });
    // 2. The loop's line runs from the first column's centre to the last one's; the down arrow's tip lands on the first.
    assert.ok(Math.abs(line.left - fifth(0)) <= 1, `${width}px: the line starts ${(line.left - fifth(0)).toFixed(2)}px off the first column's centre`);
    assert.ok(Math.abs(line.right - fifth(4)) <= 1, `${width}px: the line ends ${(line.right - fifth(4)).toFixed(2)}px off the last column's centre`);
    const tip = centreOf(byClass(byClass(root, "pz-loop")[0], "ah")[0]);
    assert.ok(Math.abs(tip - fifth(0)) <= 1, `${width}px: the arrow's tip is ${(tip - fifth(0)).toFixed(2)}px off the first column's centre`);
    // 3. Each card's columns: its own fifth of the card's full width (the 1.5px border is the card's, not a gutter).
    const cardFifth = (index) => border + (index + 0.5) * (width - 2 * border) / 5;
    for (const card of cards) {
      if (!isOpen(card)) {
        const cells = byTag(byClass(card, "pz-dens")[0], "span");
        assert.equal(cells.length, 5);
        cells.forEach((cell, index) => {
          const off = Math.abs(centreOf(cell) - cardFifth(index));
          assert.ok(off <= 1, `${width}px: a folded card's cell ${index + 1} is ${off.toFixed(2)}px off its column's centre`);
          for (const square of byTag(cell, "i")) assert.ok(Math.abs(centreOf(square) - centreOf(cell)) <= 1, "a square sits at its cell's centre");
        });
      } else {
        const stops = byClass(card, "pz-stop");
        assert.ok(stops.length > 0, "the open card's tracks");
        for (const stop of stops) {
          const at = Number(stop.getAttribute("data-i"));
          const off = Math.abs(centreOf(stop) - cardFifth(at - 1));
          assert.ok(off <= 1, `${width}px: a stop at station ${at} is ${off.toFixed(2)}px off its column's centre`);
        }
      }
    }
  }
});

test("M2 (242b round 9) narrow, at 375px and at 320px, every stop and every task square stands under its header's centre (within 2px): the track spans the whole task row — the row's 8px right inset moved onto the node, so the words still end where they did", async () => {
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true } }));
  for (const width of [375, 320]) {
    layOutPano(root, width);
    const heads = byClass(root, "pz-sg").map((column) => centreOf(byTag(column, "b")[0]));
    assert.equal(heads.length, 5);
    let checked = 0;
    for (const task of byClass(root, "pz-task")) {
      for (const stop of byClass(task, "pz-stop")) {
        if (stop.className.split(" ").includes("cur")) continue; // the current station is the mark, not a stop
        const at = Number(stop.getAttribute("data-i"));
        const off = centreOf(stop) - heads[at - 1];
        assert.ok(Math.abs(off) <= 2, `${width}px: a stop at station ${at} is ${off.toFixed(1)}px off its header's centre`);
        checked += 1;
      }
      const mark = byClass(task, "pz-mark")[0];
      const station = Number(task.getAttribute("data-s"));
      const off = centreOf(mark) - heads[station - 1];
      assert.ok(Math.abs(off) <= 2, `${width}px: the square at station ${station} is ${off.toFixed(1)}px off its header's centre`);
    }
    assert.ok(checked > 5, "fixture: stops at several stations");
  }
  // The sheet: the narrow row carries no side padding; the node carries the 8px right inset (the words' edge did not
  // move), so the track is as wide as the row. Wide, the row has no padding at all and the node keeps its own.
  const rowPadding = declOf(cssRule(".pz-task"), "padding")?.split(/\s+/) ?? [];
  assert.equal(Number(/(-?[\d.]+)px/.exec(rowPadding[1] ?? "")?.[1] ?? 0), 0, "narrow: no right inset on the row");
  assert.equal(Number(/(-?[\d.]+)px/.exec(rowPadding[3] ?? "")?.[1] ?? 0), 0, "narrow: no left inset on the row");
  assert.match(cssRule(".pz-node"), /padding-right:\s*8px/, "the 8px inset sits on the node");
  assert.match(cssRule(".pz-node"), /padding-left:\s*6px/);
  const wide = /@container \(min-width: 860px\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
  assert.match(wide, /\.pz-task \{[^}]*padding:\s*0;/, "wide: the row keeps its zero padding");
  assert.match(wide, /\.pz-node \{[^}]*padding:\s*6px 8px/, "wide: the node keeps its own padding");
});

test("M3 (242b round 11) narrow, at 375px and 320px, each project's LAST row's spine stops on its track line (within 2px) — measured from the row's bottom, not a fixed height — and the other rows' spines run the whole row", async () => {
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true, "docs-site": true } }));
  const lineHeightOf = (rule) => {
    const m = /\/\s*([\d.]+)px/.exec(declOf(rule, "font") ?? "");
    return m === null ? NaN : Number(m[1]);
  };
  // The row's own stack, from the sheet's numbers: its paddings, the node's two lines and their gap, then the track
  // and its margin. The track's centre is what the spine has to stop on.
  const rowPad = declOf(cssRule(".pz-task"), "padding")?.split(/\s+/).map((value) => Number(/(-?[\d.]+)px/.exec(value)?.[1] ?? NaN)) ?? [];
  const nodeGap = Number(/(-?[\d.]+)px/.exec(declOf(cssRule(".pz-node"), "gap")?.split(/\s+/)[0] ?? "")?.[1] ?? NaN);
  const titleLine = lineHeightOf(cssRule(".pz-node .ttl"));
  const secondLine = Math.max(lineHeightOf(cssRule(".pz-lane")), lineHeightOf(cssRule(".pz-tags i")), lineHeightOf(cssRule(".pz-when")));
  const trackHeight = pxOf(cssRule(".pz-track"), "height");
  const trackMargin = pxOf(cssRule(".pz-track"), "margin-top");
  const numbers = [rowPad[0], rowPad[2], nodeGap, titleLine, secondLine, trackHeight, trackMargin];
  assert.ok(numbers.every(Number.isFinite), "the row's numbers are readable from the sheet");
  const nodeHeight = titleLine + nodeGap + secondLine;
  const rowHeight = rowPad[0] + nodeHeight + trackMargin + trackHeight + rowPad[2];
  const trackCentre = rowPad[0] + nodeHeight + trackMargin + trackHeight / 2;
  /** The last-child rule's bottom offset — where the spine ends, measured up from the row's bottom. */
  const spineEnd = Number(/(-?[\d.]+)px/.exec(declOf(cssRule(".pz-task:last-child::before"), "bottom") ?? "")?.[1] ?? NaN);
  assert.ok(Number.isFinite(spineEnd), "the last row's spine is anchored to the row's bottom");
  for (const width of [375, 320]) {
    layOutPano(root, width);
    for (const card of byClass(root, "pz-proj")) {
      const tasks = byClass(byClass(card, "pz-rows")[0], "pz-task");
      tasks.forEach((task, index) => {
        const isLast = index === tasks.length - 1;
        const end = isLast ? rowHeight - spineEnd : rowHeight;
        if (isLast) {
          assert.ok(Math.abs(end - trackCentre) <= 2, `${width}px: project ${byTag(card, "b")[0].textContent}'s last row spine ends ${(end - trackCentre).toFixed(1)}px from its track's centre`);
        } else {
          assert.ok(Math.abs(end - rowHeight) <= 0.5, `${width}px: project ${byTag(card, "b")[0].textContent}'s row ${index + 1} spine runs the whole row`);
        }
      });
    }
  }
  // Non-last rows still span the whole row: the plain rule has no bottom offset and no height of its own.
  assert.match(cssRule(".pz-task::before"), /bottom:\s*0/);
  assert.equal(declOf(cssRule(".pz-task::before"), "height"), null, "the other rows' spines are not measured at all");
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
  // 第 274 批：标题条就是一个折叠按钮——编号、名字、几件在动、箭头；未收尾件数不在这里（见 R2）。
  const fold = band;
  assert.equal(fold.tag, "button");
  assert.deepEqual(fold.children.map((child) => child.className.split(" ")[0]), ["no", "", "cnt", "chev"]);
  assert.equal(byClass(fold, "no")[0].textContent, "02", "the numbering follows the drawn order");
  assert.equal(byClass(fold, "cnt")[0].textContent, "5 in motion · 1 went wrong",
    "batch 299: the failed task is counted as gone wrong, not as in motion");
  fold.click();
  assert.deepEqual(actions.calls.pop(), ["togglePano", "shop-api", false], "a click on the folded band opens that project");
  assert.equal(band.textContent.includes("unresolved"), false, "the band says nothing about old failures");
  assert.equal(byClass(root, "pz-rest-proj").length, 1, "its one unresolved failure is a row under the cards");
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

test("J1b (299) the project band counts what is moving and what went wrong apart — a zero half is not shown, both halves read ' · '; all-bad, all-good and mixed in both languages", async () => {
  const failed = (runId) => snapRun(runId, {
    state: "failed", startedAt: ago(50 * MIN), terminalAt: ago(30 * MIN),
    failure: { category: "provider_error", code: "backend_error" },
  });
  const live = (runId) => snapLive(runId, { startedAt: ago(10 * MIN), lastEffectAt: ago(MIN) });
  const bandCount = async (lang, runs) => {
    const { root } = await drawMap(lang, UI(), await mapVm(await chain(snapshotOf({ runs }))));
    const band = byClass(root, "pz-ph")[0];
    assert.ok(band, `${lang}: the project band is drawn`);
    return byClass(band, "cnt")[0].textContent;
  };
  for (const [lang, worst, moving, mixed] of [
    ["en", "2 went wrong", "2 in motion", "1 in motion · 1 went wrong"],
    ["zh", "2 件出了状况", "2 件在动", "1 件在动 · 1 件出了状况"],
  ]) {
    assert.equal(await bandCount(lang, [failed("run_b299_bad1"), failed("run_b299_bad2")]), worst,
      `${lang}: every task failed — the band must not say "in motion"`);
    assert.equal(await bandCount(lang, [live("run_b299_live1"), live("run_b299_live2")]), moving,
      `${lang}: nothing failed — only the moving half`);
    assert.equal(await bandCount(lang, [live("run_b299_live1"), failed("run_b299_bad1")]), mixed,
      `${lang}: mixed — the two halves, moving first, separated by " · "`);
  }
});

test("J2 (273) the old 'No runs going in the other N projects · History ›' foot is gone: run-less projects with nothing unresolved draw nothing, the empty words stay, and the legend is untouched", async () => {
  const bodies = await chain(snapshotOf({ runs: [snapRun("run_x", { startedAt: ago(HOUR), terminalAt: ago(30 * MIN) })], projects: [snapProject("shop-api"), snapProject("idle-a")] }));
  const { root } = await drawMap("en", UI(), await mapVm(bodies));
  assert.equal(byClass(root, "pz-proj").length, 0);
  assert.equal(byClass(root, "empty")[0].textContent, "Nothing is moving right now.");
  // 第 273 批：那一行整个退休——没有节点、没有 i18n 词、没有样式规则（项目只在有未收尾失败时才出现）。
  assert.equal(byClass(root, "pz-rest").length, 0);
  assert.equal(byClass(root, "pz-rests").length, 0, "nothing unresolved: no fold line either");
  assert.equal(byFk(root, "pz-rest"), undefined);
  for (const key of ["pz.rest.one", "pz.rest.other", "pz.restGo"]) assert.equal(i18n.t("en", key), key, `${key} is retired`);
  assert.doesNotMatch(CSS, /\.pz-rest(-txt|-go)?\s*\{/);
  const legend = byClass(root, "pz-legend")[0];
  assert.deepEqual(byTag(legend, "span").map((span) => span.textContent), ["In progress", "Waiting for the Lead", "Delivered, not taken yet", "No activity", "Went wrong", "Station not reached"]);
  const zh = await drawMap("zh");
  assert.deepEqual(byTag(byClass(zh.root, "pz-legend")[0], "span").map((span) => span.textContent), ["正在办", "等主控处理", "交付了，还没收下", "没动静", "出了状况", "还没到的站"]);
  // One project left over, nothing unresolved: still nothing to draw.
  const oneBody = await chain(snapshotOf({
    runs: [snapLive("run_only")],
    projects: [snapProject("shop-api"), snapProject("idle-a")],
  }));
  const one = await drawMap("en", UI(), await mapVm(oneBody));
  assert.equal(byClass(one.root, "pz-proj").length, 1, "one project has a going run");
  assert.equal(byClass(one.root, "pz-rest").length + byClass(one.root, "pz-rests").length + byClass(one.root, "pz-rest-proj").length, 0, "the idle project is not mentioned anywhere");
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
  assert.deepEqual(byClass(going, "pz-lane").map((n) => n.textContent), ["glm-pro"], "its lane, under the title");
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
  assert.equal(byClass(broke, "pz-when")[0].textContent, "Failed · Something went wrong",
    "batch 243: a code outside the closed set is never the reason (it travels in the title)");
  // batch 243: the raw code is not the reason either — the title carries it.
  assert.equal(byClass(broke, "pz-when")[0].getAttribute("title"), "backend_error");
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
  assert.equal(byClass(byFk(zh.root, "pz:run_bad"), "pz-when")[0].textContent, "失败 · 出错",
    "batch 243: the fallback says only that something went wrong");
  assert.deepEqual(byTag(byClass(byFk(zh.root, "pz:run_l2"), "pz-tags")[0], "i").map((tag) => tag.textContent), ["第 2 轮"]);
  assert.deepEqual(byTag(byClass(byFk(zh.root, "pz:run_ex"), "pz-tags")[0], "i").map((tag) => tag.textContent), ["3 位审查人", "审查意见不一"]);
});

// =====================================================================
// F) A FAILURE'S REASON IN PLAIN WORDS (batch 243; round 2: the real data path)
// =====================================================================

test("F1 (b243) the map writes a failed run's reason in the interface's own words, never the raw code — a packaging failure without a code reads by its category, a coded diagnosis by its category, and a value outside the closed set only says something went wrong (raw value in the title)", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_f_pack", { title: "Packaging broke", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(30 * MIN), failure: { category: "delivery_packaging_failed", code: null } }),
    snapRun("run_f_known", { title: "Login broke", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(35 * MIN), failure: { category: "provider_auth", code: "unauthorized" } }),
    snapRun("run_f_odd", { title: "Odd broke", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(40 * MIN), failure: { category: "provider_error", code: "backend_error" } }),
  ] }));
  const vm = await mapVm(bodies);
  const open = UI({ pzOpen: { "shop-api": true } });
  const whenOf = (root, runId) => byClass(byFk(root, `pz:${runId}`), "pz-when")[0];
  const en = await drawMap("en", open, vm);
  // A delivery packaging failure whose row cannot show a code: the category's words (never the code itself).
  assert.equal(whenOf(en.root, "run_f_pack").textContent, "Failed · Delivery packaging failed");
  // A diagnosis category that DOES carry a label code still reads by the category — the code is not the reason.
  assert.equal(whenOf(en.root, "run_f_known").textContent, "Failed · Model service login denied");
  // Outside the closed set: the plain fallback, and the raw value only in the title (on hover).
  assert.equal(whenOf(en.root, "run_f_odd").textContent, "Failed · Something went wrong");
  assert.equal(whenOf(en.root, "run_f_odd").getAttribute("title"), "backend_error");
  const zh = await drawMap("zh", open, vm);
  assert.equal(whenOf(zh.root, "run_f_pack").textContent, "失败 · 交付打包失败");
  assert.equal(whenOf(zh.root, "run_f_known").textContent, "失败 · 模型服务认证被拒");
  assert.equal(whenOf(zh.root, "run_f_odd").textContent, "失败 · 出错");
  assert.equal(whenOf(zh.root, "run_f_odd").getAttribute("title"), "backend_error");
  // The empty-diff words themselves: the run that reached this page from a real transcript is proven end-to-end in
  // ownerDashboardV2Workers (V11c), so here the lookup is checked directly (the page input above stays what the read
  // model really emits — a category with no code).
  assert.equal(i18n.failureWords("en", { category: "delivery_packaging_failed", code: "empty_diff" }).text,
    "No changes to deliver");
  assert.equal(i18n.failureWords("zh", { category: "delivery_packaging_failed", code: "empty_diff" }).text,
    "这一轮没有改动可交付");
  // The lookup itself: every diagnosis category (the closed set in src/diagnosis.js) has its own words in both
  // languages — a category can never fall through to the "unrecognized" fallback unnoticed. `none` on a failed run
  // has no reason to tell (the caller's own "failed" word stands; "no failure" would contradict it).
  const fallback = { en: i18n.t("en", "wk.fail.unrecognized"), zh: i18n.t("zh", "wk.fail.unrecognized") };
  for (const category of DIAGNOSIS_CATEGORIES) {
    for (const lang of ["en", "zh"]) {
      const words = i18n.failureWords(lang, { category, code: null });
      if (category === "none") {
        assert.equal(words, null, `${category}/${lang}: 失败运行上的 none 没有可说的原因`);
        continue;
      }
      assert.ok(words !== null && words.text.length > 0, `${category}/${lang}`);
      assert.notEqual(words.text, fallback[lang], `${category}/${lang}: 闭集成员不得落进兜底`);
      assert.equal(words.title, null, `${category}/${lang}: 闭集内不带 title`);
    }
  }
  // The worktree-isolation category says only that the check did not pass — it never claims a write went outside.
  assert.equal(i18n.failureWords("en", { category: "workdir_escape", code: null }).text, "Isolation check failed");
  assert.equal(i18n.failureWords("zh", { category: "workdir_escape", code: null }).text, "没通过工作树隔离检查");
  assert.equal(i18n.failureWords("en", { category: "provider_policy", code: "content_flagged" }).text,
    "Model service refused the content");
  assert.equal(i18n.failureWords("zh", { category: "provider_policy", code: "content_flagged" }).text,
    "模型方拒绝了内容");
  // Capacity covers the upstream "overloaded" case too.
  assert.equal(i18n.failureWords("en", { category: "provider_capacity", code: "overloaded" }).text,
    "Model service rate-limited, out of quota or overloaded");
  // `delivery_error` is not a member of the packaging closed set (src/deliveryFailureCodes.js): such a code can
  // never reach the board, so the table gives it no words of its own — it is not the reason, only a label.
  assert.equal(i18n.failureWords("en", { category: "delivery_packaging_failed", code: "delivery_error" }).text,
    "Delivery packaging failed");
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
  assert.match(container, /\.pz-lane \{[^}]*grid-column:\s*2 \/ 4/, "the lane has the second row to itself");
  assert.match(container, /\.pz-tags \{[^}]*grid-row:\s*3/, "the small labels sit on the third row");
  assert.match(container, /\.pz-when \{[^}]*grid-row:\s*3/, "and the time with them");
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
  const { root, actions } = await drawNow("en", UI({ folds: { "sec:wait": true, "sec:done": true } }));
  const secs = byClass(root, "sec");
  assert.deepEqual(secs.map((s) => [byTag(s, "em")[0].textContent, byTag(s, "b")[0].textContent, byClass(s, "sec-n")[0]?.textContent ?? null]),
    [["01", "Local lanes", null], ["02", "Working", "4"], ["03", "Waiting for the Lead", "2"], ["04", "Just finished", String(vm.recent.entries.length)]], "tasks, not runs; the quota cells come first");
  // Two rounds, one card.
  const loginTitle = byFk(root, "card:run_l1"); // the task's own key: a new round keeps the focus on it
  loginTitle.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_l2"], "it opens the newest round");
  const login = loginTitle.parent;
  assert.equal(byClass(login, "round-tag")[0].textContent, "Round 2");
  assert.equal(byClass(login, "card-title")[0].textContent, "Fix login timeout");
  assert.equal(byFk(root, "card:run_l2"), undefined, "one card for both rounds");
  // A plan review: its reviewers are the card's own buttons; the card says how many answered.
  const plan = byClass(root, "card").find((card) => byClass(card, "seat").length > 0);
  // A plan review with two or more reviewers: the band counts them ("3 reviewers"), the hat says which kind.
  assert.equal(byClass(byClass(plan, "r0")[0], "lane")[0].textContent, "3 reviewers");
  assert.equal(byClass(byClass(plan, "r0")[0], "lane-hat")[0].textContent, "Plan review");
  assert.equal(byClass(plan, "stt")[0].textContent, "2/3 answered");
  const seats = byClass(plan, "seat");
  assert.ok(seats.every((seat) => seat.tag === "button"));
  seats[0].click();
  assert.equal(actions.calls.pop()[0], "openRun");
  // The waiting task: one compact row; the disagreement is its status word, the reviewers are counted in words;
  // the delivery wait is the same task.
  const wait = byClass(root, "row").find((row) => byClass(row, "row-title")[0].textContent === "Order export");
  assert.ok(wait);
  assert.equal(byClass(wait, "rl-st")[0].textContent, "Reviewers disagree");
  assert.equal(byClass(wait, "seat").length, 0, "no reviewer chips on the waiting row");
  assert.equal(byClass(wait, "rl2")[0].children[0].textContent, "glm-pro", "line 2 opens with the lane (the wire id; the case is CSS)");
  assert.match(byClass(wait, "rl-dt")[0].textContent, /^3\/3 answered · waiting /);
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
  const { root } = await drawNow("en", UI({ folds: { "sec:wait": true } }), vm);
  const row = byClass(root, "row").find((node) => byClass(node, "row-title")[0].textContent === "Same job");
  assert.ok(row, "one waiting row for the task");
  assert.equal(byClass(row, "round-tag")[0].textContent, "Round 3");
  assert.match(byClass(row, "sym")[0].className, /sym-warn/, "the square is orange");
  assert.ok(byClass(row, "rl-st")[0].className.split(" ").includes("warn"), "and the status word with it");
  assert.equal(byClass(row, "dur")[0].getAttribute("data-dial"), String(GEN_MS - 3 * HOUR), "and the time");
});

/** A delivery review of an already accepted delivery: two seats failed after the decision (so the failures still stand), one answered PASS. */
function failedSeatsSnapshot() {
  const seat = (runId, lane, over = {}) => snapRun(runId, {
    title: `Seat ${runId}`, laneId: lane, agentId: lane, taskType: "delivery_review",
    startedAt: ago(2 * HOUR), terminalAt: ago(100 * MIN), ...over,
  });
  return snapshotOf({
    runs: [
      snapRun("run_fr", { title: "Order export", deliveryRequested: true, startedAt: ago(4 * HOUR), terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("f"), acceptance: { status: "accepted", decidedAt: ago(110 * MIN), decidedSeq: 2 }, settledAt: ago(2 * HOUR) }) }),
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
  const { root } = await drawNow("en", UI({ folds: { "sec:wait": true } }), vm);
  const row = byClass(root, "row").find((node) => byClass(node, "row-title")[0].textContent === "Order export");
  assert.ok(row, "the failed review is a waiting row");
  assert.equal(byClass(row, "rl-st")[0].textContent, "Failed");
  assert.equal(byClass(row, "seat").length, 0, "no chips on the row");
  assert.match(byClass(row, "rl-dt")[0].textContent, /1\/3 answered · 2 reviewers didn't finish/, "the ended seats with no verdict are counted, not drawn");
  const zh = await drawNow("zh", UI({ folds: { "sec:wait": true } }), vm);
  const zhRow = byClass(zh.root, "row").find((node) => byClass(node, "row-title")[0].textContent === "Order export");
  assert.match(byClass(zhRow, "rl-dt")[0].textContent, /1\/3 人已答 · 2 位审查人没完成/);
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
  assert.deepEqual(seats.map((seat) => seat.textContent), ["fableDid not finish", "kimiDid not finish", "solno answer yet"], "an ended seat without a verdict did not finish; a running one has not answered yet; the lane keeps its wire id");
  assert.ok(seats[0].className.split(" ").includes("seat-unfinished") && seats[1].className.split(" ").includes("seat-unfinished"), "the failure colour, not the dashed 'waiting' look");
  assert.ok(seats[2].className.split(" ").includes("seat-wait"));
  assert.match(cssRule(".seat-unfinished"), /color:\s*var\(--bad\)/);
  assert.match(cssRule(".seat-unfinished"), /border-color:\s*var\(--bad\)/);
  const zhGroup = (await drawNow("zh", UI(), await nowVm(group))).root;
  const zhCard = byClass(zhGroup, "card").find((node) => byClass(node, "seat").length > 0);
  assert.deepEqual(byClass(zhCard, "seat").map((seat) => seat.textContent), ["fable没完成", "kimi没完成", "sol还没答"]);
});

test("C2 an open card: its band folds it, its title row opens the run, every reviewer is a button of its own; folded, the whole card is the one button that opens it; no button inside a button, and only buttons are clickable", async () => {
  // CSS: folded, the fold button covers the card (the card is the positioned box); open, only the band.
  assert.match(CSS, /(?:^|\n)\.card\s*\{\s*position:\s*relative;/, "the card is the positioned box");
  assert.match(cssRule(".card-fold::after"), /content:\s*""[^}]*position:\s*absolute[^}]*inset:\s*0/);
  assert.match(cssRule('.card-fold[aria-expanded="true"]::after'), /bottom:\s*auto;\s*height:\s*30px/);
  // DOM: the title row alone opens the run; the track, the reviewers and the fold are its siblings.
  const { root } = await drawNow("en", UI({ legacyOpen: { wait: true }, folds: { "sec:wait": true, "sec:done": true } }));
  const cards = byClass(root, "card");
  assert.ok(cards.length >= 4);
  for (const card of cards) {
    const mains = card.children.filter((child) => child.tag === "button" && child.className.split(" ").includes("card-main"));
    assert.equal(mains.length, 1);
    for (const main of mains) assert.equal(byTag(main, "button").length, 0, "no button inside the main button");
    for (const seat of byClass(card, "seat")) assert.ok(!mains.some((main) => main.contains(seat)), "a reviewer is not inside the main button");
    assert.deepEqual(mains[0].children.map((child) => child.className), ["r1"], "the title row, nothing else");
    const fold = byClass(card, "card-fold")[0];
    assert.deepEqual([byClass(fold, "r1").length, byClass(fold, "sr-only")[0].textContent], [0, byClass(mains[0], "card-title")[0].textContent], "the fold still names its task");
  }
  const folded = (await drawNow("en", { ...UI(), folds: {} })).root;
  for (const card of byClass(folded, "card")) assert.deepEqual(byTag(card, "button").map((node) => node.className), ["card-fold"], "folded: one button");
  // The waiting rows are one button each, with nothing nested inside them.
  for (const row of byClass(root, "row")) assert.equal(byTag(row, "button").length, 0);
  for (const node of find(root, (n) => n.listeners.has("click"))) assert.equal(node.tag, "button", "only a <button> has a click handler");
});

// =====================================================================
// R) 242b ROUND 8 — THE TASK LINE: THE NEWEST ROUND SPEAKS, THE TITLE KEEPS ITS MINIMUM
// =====================================================================

/**
 * One task, seven rounds (the Owner's 242b): every round's delivery is still undecided, so every round has its own
 * item. Rounds 1–6 are "being handled" because round 7 is newer and still hangs; round 7's own delivery was taken
 * into the local branch dev/b242 (merged_elsewhere). Before round 8 the OLDEST handled item spoke — "a newer round
 * exists" — although round 7 is the newest round of the task.
 */
function sevenRounds() {
  const runs = [];
  for (let i = 1; i <= 7; i += 1) {
    // Round 7 settles more than the 60 minutes an undecided delivery must wait before its item is raised.
    const back = (9 - i) * HOUR;
    runs.push(snapRun(`run_r${i}`, {
      title: "第 242b 批：看板",
      ...(i === 1 ? {} : { parentRunId: `run_r${i - 1}`, lineageRootRunId: "run_r1" }),
      startedAt: ago(back + 20 * MIN),
      terminalAt: ago(back + 10 * MIN),
      deliveryRequested: true,
      delivery: snapDelivery({
        commit: COMMIT(String(i)),
        settledAt: ago(back + 5 * MIN),
        settledSeq: i,
        ...(i === 7 ? { branches: { landed: false, landedBranch: null, mergedBranch: "dev/b242" } } : {}),
      }),
    }));
  }
  return snapshotOf({ runs });
}

const taskOfMap = (vm, runId) => vm.projects.flatMap((project) => project.tasks).find((task) => task.runIds.includes(runId));

test("R1 (242b round 8) a task with several 'being handled' items speaks through its NEWEST round: six older rounds name a newer run, round 7's own commit went into dev/b242 — the map and the Now page both say 'taken into dev/b242'", async () => {
  const bodies = await chain(sevenRounds());
  const items = bodies.attention.decide.filter((item) => item.kind === "awaiting_decision");
  assert.equal(items.length, 7, "fixture: one undecided delivery per round");
  assert.deepEqual(items.filter((item) => item.runIds[0] !== "run_r7").map((item) => item.handling?.kind), Array(6).fill("newer_run"), "the server: rounds 1–6 are handled by a newer round");
  assert.deepEqual(items.find((item) => item.runIds[0] === "run_r7")?.handling, { kind: "merged_elsewhere", evidence: "dev/b242" }, "the server: round 7's commit is in dev/b242");
  // The map: ONE task, its representative the newest round, its status the newest round's OWN fact.
  const map = await mapVm(bodies);
  const task = taskOfMap(map, "run_r7");
  assert.ok(task, "the seven rounds are one task");
  assert.equal(task.runId, "run_r7", "the representative round is the newest");
  assert.equal(task.mode, "handling");
  assert.deepEqual(task.when, { kind: "handling", handling: { kind: "merged_elsewhere", evidence: "dev/b242" } }, "the newest round's fact speaks, not round 1's newer_run");
  const zh = await drawMap("zh", UI({ pzOpen: { "shop-api": true } }), map);
  assert.equal(byClass(byFk(zh.root, "pz:run_r7"), "pz-when")[0].textContent, "主控在处理：已收进 dev/b242", "文案是「已收进 <分支>」");
  const en = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), map);
  assert.equal(byClass(byFk(en.root, "pz:run_r7"), "pz-when")[0].textContent, "Being handled: in dev/b242");
  // The Now page reads the same representative.
  const now = await nowVm(bodies);
  assert.deepEqual(now.wait.items, [], "nothing truly waits");
  assert.equal(now.handling.total, 1, "one task, one Being-handled row");
  const spoken = now.handling.items[0];
  assert.equal(spoken.entry?.card.runId, "run_r7", "the row's representative is the newest round too");
  assert.deepEqual(spoken.handling, { kind: "merged_elsewhere", evidence: "dev/b242" }, "and its words are the newest round's fact");
});

test("R2 (242b round 8) a task with ONE waiting item and several 'being handled' ones still speaks through the waiting item (the old rounds' handling never hides the newest round's wait)", async () => {
  const bodies = await chain(snapshotOf({
    runs: [
      snapRun("run_f0", { title: "Same job", startedAt: ago(8 * HOUR), terminalAt: ago(7 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("0"), settledAt: ago(7 * HOUR), verification: { status: "failed", reverify: NONE } }) }),
      snapRun("run_f1", { title: "Same job", lineageRootRunId: "run_f0", parentRunId: "run_f0", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("1"), settledAt: ago(5 * HOUR), verification: { status: "failed", reverify: NONE } }) }),
      snapRun("run_f2", { title: "Same job", lineageRootRunId: "run_f0", parentRunId: "run_f1", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("2"), settledAt: ago(3 * HOUR) }) }),
    ],
  }));
  const allItems = [...bodies.attention.decide, ...bodies.attention.anomalies];
  const older = allItems.filter((item) => item.runIds[0] !== "run_f2");
  assert.deepEqual([...new Set(older.map((item) => `${item.runIds[0]}:${item.handling?.kind}`))], ["run_f0:newer_run", "run_f1:newer_run"], "fixture: the older rounds' items are handled by a newer round");
  assert.ok(older.length >= 2, "fixture: several being-handled items hang on the task");
  assert.deepEqual(allItems.filter((item) => item.runIds[0] === "run_f2").map((item) => item.handling), [null], "fixture: the newest round truly waits");
  const now = await nowVm(bodies);
  assert.deepEqual(now.handling.items, [], "the older rounds' handling does not hide the newer round's wait");
  assert.deepEqual(now.wait.items.map((item) => [item.waitKind, item.entry?.card.runId]), [["waiting", "run_f2"]], "the waiting item speaks for the task");
  const map = await mapVm(bodies);
  const task = taskOfMap(map, "run_f2");
  assert.equal(task.mode, "wait", "the map draws the task as waiting, not as being handled");
  assert.equal(task.when.kind, "wait");
});

/**
 * 第 248 批的现场：kimi 车道 10 月有两条额度用尽失败（其中一条在别的项目），之后同车道跑成过一次，
 * 今天又失败一次。10 月那几条只在历史里，不能因为额度事项的 runIds 被画成"在动"。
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

test("Q1 (248) the map keeps only THIS round of a quota failure: October's runs do not come back as 'in motion'", async () => {
  const bodies = await chain(quotaRoundSnapshot());
  const quota = [...bodies.attention.decide, ...bodies.attention.anomalies].filter((item) => item.kind === "quota_exhausted");
  assert.equal(quota.length, 2, "fixture: the decide item and its Alerts mirror");
  assert.deepEqual(quota.map((item) => item.runIds), [["run_today"], ["run_today"]], "the server names today's failure only");
  const map = await mapVm(bodies);
  const tasks = map.projects.flatMap((project) => project.tasks);
  assert.equal(map.taskCount, 1, "one thing is in motion: today's failure");
  const today = tasks.find((task) => task.runIds.includes("run_today"));
  assert.ok(today !== undefined, "the task failing today is drawn");
  assert.equal(today.mode, "wait", "it waits for the Lead (the quota decide item)");
  assert.equal(today.station, 5);
  for (const oldId of ["run_oct_1", "run_oct_2", "run_ok_oct"]) {
    assert.ok(tasks.every((task) => !task.runIds.includes(oldId)), `${oldId} is not in motion`);
  }
  // The drawing itself: no task row for the old runs, today's row there.
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true, "docs-site": true } }), map);
  for (const oldId of ["run_oct_1", "run_oct_2", "run_ok_oct"]) assert.equal(byFk(root, `pz:${oldId}`), undefined, oldId);
  assert.ok(byFk(root, "pz:run_today") !== undefined, "today's row is drawn");
});

// ----- the narrow task line at the Owner's phone widths (242b round 8) -----

/** A text width estimate: CJK (and the middot) one em, a space 0.3 em, anything else 0.62 em. No text layout here. */
const textWidth = (text, px) => [...text].reduce((sum, char) => sum + (/[\u4e00-\u9fff·]/.test(char) ? 1 : /\s/.test(char) ? 0.3 : 0.62) * px, 0);
/** The px length of one declaration (NaN when the rule does not set it). */
const pxOf = (rule, prop) => {
  const value = declOf(rule, prop);
  const px = /^(-?[\d.]+)px$/.exec(value ?? "");
  return px === null ? NaN : Number(px[1]);
};
const fontPx = (rule) => {
  const value = declOf(rule, "font");
  const px = /(?:^|\s)([\d.]+)px(?:\/|$)/.exec(value ?? "");
  return px === null ? NaN : Number(px[1]);
};

/**
 * The narrow task line at one viewport width, from the sheet's own numbers (the fake DOM has no layout engine): the
 * page's 16px gutters, the project card's 1.5px border, the row's 8px right padding and the node's 6px left padding
 * leave `line`. Row 1 is the title alone, as wide as the line; row 2 is the round tags (their own width) and the
 * status, which gets what is left. Text widths are estimates.
 */
function narrowTaskLine(row, viewport) {
  const pad = Number(/--pad:\s*(\d+)px/.exec(CSS)?.[1] ?? NaN);
  const border = Number(/^([\d.]+)px/.exec(declOf(cssRule(".pz-proj"), "border") ?? "")?.[1] ?? NaN);
  const rowPadding = declOf(cssRule(".pz-task"), "padding")?.split(/\s+/) ?? [];
  const rowRight = Number(/(-?[\d.]+)px/.exec(rowPadding[1] ?? "")?.[1] ?? 0);
  const nodePad = pxOf(cssRule(".pz-node"), "padding-left");
  const nodeRight = pxOf(cssRule(".pz-node"), "padding-right");
  const gap = Number(/(-?[\d.]+)px/.exec(declOf(cssRule(".pz-node"), "gap")?.split(/\s+/).at(-1) ?? "")?.[1] ?? NaN);
  assert.ok([pad, border, rowRight, nodePad, nodeRight, gap].every(Number.isFinite), "the line's numbers are readable from the sheet");
  const line = viewport - 2 * pad - 2 * border - rowRight - nodePad - nodeRight;
  const title = byClass(row, "ttl")[0];
  const tags = byClass(row, "pz-tags")[0];
  const when = byClass(row, "pz-when")[0];
  const tagRule = cssRule(".pz-tags i");
  const tagPad = Number(/(?:^|\s)([\d.]+)px(?:\s|$)/.exec(declOf(tagRule, "padding")?.split(/\s+/)[1] ?? "")?.[1] ?? NaN);
  const tagBorder = Number(/^-?([\d.]+)px/.exec(declOf(tagRule, "border") ?? "")?.[1] ?? NaN);
  const tagsWidth = tags === undefined || tags.children.length === 0
    ? 0
    : byTag(tags, "i").reduce((sum, tag) => sum + textWidth(tag.textContent, fontPx(tagRule)) + 2 * tagPad + 2 * tagBorder, 0)
      + (tags.children.length - 1) * 4;
  const titleWidth = line; // row 1: the title owns the row
  const statusMax = line - tagsWidth - gap; // row 2: what the tags leave the status
  return {
    line,
    titleWidth,
    tagsWidth,
    statusMax,
    titleText: textWidth(title.textContent, fontPx(cssRule(".pz-node .ttl"))),
    statusText: textWidth(when.textContent, fontPx(cssRule(".pz-when"))),
  };
}

test("R3 (242b round 8) at 375px the narrow task line is TWO rows: the title alone on the first (the whole line, ≥280px), the round tags and the right-aligned status on the second — the status's whole words in its title; the wide node is untouched", async () => {
  const bodies = await chain(sevenRounds());
  const map = await mapVm(bodies);
  const { root } = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), map);
  const row = byFk(root, "pz:run_r7");
  const when = byClass(row, "pz-when")[0];
  assert.equal(when.textContent, "Being handled: in dev/b242");
  assert.equal(when.getAttribute("title"), when.textContent, "the whole status is in the element's title");
  const line = narrowTaskLine(row, 375);
  assert.equal(line.titleWidth, line.line, "the title owns the whole first row");
  assert.ok(line.titleWidth >= 280, `375px: the title's row is ${line.titleWidth.toFixed(1)}px (≥280)`);
  assert.ok(line.titleText <= line.titleWidth, "the title's words fit its row");
  assert.ok(line.statusMax >= line.statusText, "375px: the status is complete (the tags leave it enough)");
  // The CSS: the two-row grid is the narrow drawing's (the base rules), the wide block keeps its own node grid.
  assert.match(cssRule(".pz-node"), /display:\s*grid/);
  assert.match(cssRule(".pz-node"), /grid-template-columns:\s*minmax\(0, auto\)\s+auto\s+1fr/);
  assert.match(cssRule(".pz-node .ttl"), /grid-column:\s*1\s*\/\s*4/, "the title spans the row");
  assert.match(cssRule(".pz-node .ttl"), /grid-row:\s*1/);
  assert.match(cssRule(".pz-lane"), /grid-column:\s*1; grid-row:\s*2/, "the lane starts the second row, under the title");
  assert.match(cssRule(".pz-lane"), /text-overflow:\s*ellipsis/);
  assert.match(cssRule(".pz-tags"), /grid-column:\s*2/);
  assert.match(cssRule(".pz-tags"), /grid-row:\s*2/);
  const status = cssRule(".pz-when");
  assert.match(status, /grid-column:\s*3/);
  assert.match(status, /grid-row:\s*2/);
  assert.match(status, /justify-self:\s*end/, "right-aligned on the second row");
  assert.match(status, /min-width:\s*0/, "free to shrink when the words do not fit");
  assert.match(status, /text-overflow:\s*ellipsis/, "cut with an ellipsis when they do not");
  assert.match(status, /max-width:\s*100%/);
  // At 320 the line is the same two rows, just narrower: the title still owns its row, and the status keeps the
  // room the tags leave it (its own cut is the fallback the sheet declares for words longer than this one).
  const narrow = narrowTaskLine(row, 320);
  assert.equal(narrow.titleWidth, narrow.line, "320px: the title still owns the whole row");
  assert.ok(narrow.titleWidth <= line.titleWidth, "320px: the same row, narrower");
  assert.ok(narrow.statusMax > 0, "320px: the status still has room");
  assert.ok(pxOf(cssRule(".pz-task"), "min-height") >= 66, "the row grew by about 20px for the second row");
  // Wide: the node's own grid (a node standing in its column, the status on its own bottom row) is unchanged.
  const wide = /@container \(min-width: 860px\) \{([\s\S]*?)\n\}/.exec(CSS)?.[1] ?? "";
  assert.match(wide, /\.pz-node \{[^}]*grid-template-columns:\s*auto\s+1fr\s+auto/, "wide: three columns");
  assert.match(wide, /\.pz-when \{[^}]*grid-column:\s*3/, "wide: the status in its own third column");
  assert.match(wide, /\.pz-when \{[^}]*overflow:\s*visible/, "wide: not cut");
  assert.match(wide, /\.pz-task \{[^}]*min-height:\s*88px/, "wide: its own height");
  assert.match(cssRule(".pz-node .ttl"), /white-space:\s*nowrap/, "the title never wraps: one line with an ellipsis");
});

// =====================================================================
// S) 242b ROUND 10 — A NEWER ROUND WITH NO ITEM OF ITS OWN MUST NOT BE CALLED "A NEWER ROUND"
// =====================================================================

/**
 * One task, two rounds: round 1's delivery has waited 3 hours (its "waiting for the Lead" reminder exists), round 2
 * was delivered 30 minutes ago — too fresh for that 2-hour reminder, so round 2 has NO item of its own. The only item
 * says `newer_run` with round 2 as its evidence: the newest round of the task is that very round.
 */
function freshNewestRound() {
  return snapshotOf({ runs: [
    snapRun("run_s1", { title: "Same job", startedAt: ago(6 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("1"), settledAt: ago(3 * HOUR), settledSeq: 5 }) }),
    snapRun("run_s2", { title: "Same job", lineageRootRunId: "run_s1", parentRunId: "run_s1", startedAt: ago(2 * HOUR), terminalAt: ago(40 * MIN), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("2"), settledAt: ago(30 * MIN), settledSeq: 9 }) }),
  ] });
}

test("S1 (242b round 10) the newest round has no item of its own and an older round's item calls it 'a newer round': that old item does not speak for the task — the map and the Now page show the representative's own delivery, never 'a newer round exists'", async () => {
  const bodies = await chain(freshNewestRound());
  const items = [...bodies.attention.decide, ...bodies.attention.anomalies];
  assert.deepEqual(items.map((item) => [item.runIds[0], item.kind, item.handling]), [["run_s1", "awaiting_decision", { kind: "newer_run", evidence: "run_s2" }]], "fixture: the only item hangs on round 1 and names round 2 as newer");
  assert.equal(items.some((item) => item.runIds[0] === "run_s2"), false, "fixture: round 2 has no item of its own (delivered 30 min ago, the reminder needs 60 minutes)");
  const map = await mapVm(bodies);
  const task = taskOfMap(map, "run_s2");
  assert.equal(task.runId, "run_s2", "the representative round is the newest");
  assert.notEqual(task.when.kind, "handling", "the old item does not speak: the row is not 'being handled'");
  assert.equal(task.when.kind, "delivered", "it shows the representative's own delivery instead");
  assert.equal(task.when.agoMs, 40 * MIN, "and when it was delivered");
  const zh = await drawMap("zh", UI({ pzOpen: { "shop-api": true } }), map);
  const zhWords = byClass(byFk(zh.root, "pz:run_s2"), "pz-when")[0].textContent;
  assert.match(zhWords, /^交付了 · /, "中文：交付了 · N 分钟前");
  assert.doesNotMatch(zhWords, /已有新一轮|在处理/);
  const en = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), map);
  const enWords = byClass(byFk(en.root, "pz:run_s2"), "pz-when")[0].textContent;
  assert.match(enWords, /^delivered · /);
  assert.doesNotMatch(enWords, /newer round|Being handled/);
  // The Now page reads the same: no waiting row, no Being-handled row — the task is its own delivery again.
  const now = await nowVm(bodies);
  assert.deepEqual([now.wait.items, now.handling.items], [[], []], "nothing speaks for the task");
  assert.ok(now.recent.entries.some((entry) => entry.runIds.includes("run_s2")), "it stands in Just finished, with its own status");
  const nowRoot = (await drawNow("zh", UI({ folds: { "sec:done": true } }), now)).root;
  const row = byClass(nowRoot, "row").find((node) => byClass(node, "row-title")[0].textContent === "Same job");
  assert.ok(row, "the task has its Just-finished row");
  assert.match(row.textContent, /主控还没收下/, "and the row says the Lead has not taken the delivery (line 2's details)");
});

test("S2 (242b round 10) the newest round still running: an older round's item naming it as 'a newer round' does not speak either — the row keeps the running state and its clock", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_l1", { title: "Same job", startedAt: ago(6 * HOUR), terminalAt: ago(4 * HOUR), deliveryRequested: true, delivery: snapDelivery({ commit: COMMIT("1"), settledAt: ago(3 * HOUR), settledSeq: 5 }) }),
    snapLive("run_l2", { title: "Same job", lineageRootRunId: "run_l1", parentRunId: "run_l1", startedAt: ago(10 * MIN), lastEffectAt: ago(MIN) }),
  ] }));
  const items = [...bodies.attention.decide, ...bodies.attention.anomalies];
  assert.deepEqual(items.map((item) => [item.runIds[0], item.handling]), [["run_l1", { kind: "newer_run", evidence: "run_l2" }]], "fixture: the old round's item names the running round");
  const map = await mapVm(bodies);
  const task = taskOfMap(map, "run_l2");
  assert.equal(task.runId, "run_l2", "the running round is the representative");
  assert.equal(task.mode, "run");
  assert.equal(task.when.kind, "run", "the running state, with its clock");
  assert.equal(task.when.sinceMs, GEN_MS - 10 * MIN);
  const en = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), map);
  const when = byClass(byFk(en.root, "pz:run_l2"), "pz-when")[0];
  assert.match(when.textContent, /^running /);
  assert.equal(when.getAttribute("data-dial"), String(GEN_MS - 10 * MIN), "the dial keeps counting from the running round's start");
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
  const closed = await drawNow("en", UI({ folds: { "sec:wait": true } }), vm);
  assert.equal(byClass(closed.root, "legacy").length, 1, "the leftover fold lives inside the opened section fold");
  assert.equal(byClass(byClass(closed.root, "legacy")[0], "row").length, 0, "folded");
  // The fold is the LAST thing of the waiting section: right after the waiting rows, before 04's fold.
  const kids = closed.root.children.map((child) => child.className.split(" ")[0]);
  assert.equal(kids[kids.indexOf("legacy") - 1], "rows");
  assert.equal(kids[kids.indexOf("legacy") + 1], "q-fold");
  const open = await drawNow("zh", UI({ legacyOpen: { wait: true }, folds: { "sec:wait": true } }), vm);
  const folded = byClass(byClass(open.root, "legacy")[0], "row");
  assert.equal(folded.length, 1);
  assert.equal(byClass(folded[0], "row-title")[0].textContent, "Eight days ago");
  assert.equal(byClass(folded[0], "sym")[0].className.includes("sym-bad"), true, "a failure is red, in the fold too");
  assert.equal(byClass(byClass(open.root, "sec")[2], "sec-n")[0].textContent, "3", "the fold counts");
  // The silent one, 9 days old, is a going card and not in the list at all.
  assert.equal(vm.wait.items.some((item) => item.kind === "silent") || vm.wait.legacy.some((item) => item.kind === "silent"), false);
  void views;
});

test("W1b (Owner 240b, moved 242b) the expanded project's spine is gold, and it is now drawn INSIDE the drawing's first column — there is no left gutter left for it to sit in", () => {
  const spine = cssRule(".pz-task::before");
  assert.match(spine, /border-left:\s*2px solid var\(--accent\)/, "the line that ties a project's tracks is the accent");
  assert.doesNotMatch(spine, /var\(--line2?\)/, "never the grey separator colours");
  assert.match(spine, /left:\s*0/, "at the drawing's left edge — inside the first fifth (0..20%), not in a gutter");
  assert.match(spine, /top:\s*0/);
  assert.match(spine, /bottom:\s*0/);
  // 242b round 11: the last row's spine is measured from the row's bottom (bottom: 17px = the 7px padding + half the
  // 20px track), so it stops on the track line however tall the row grew; the wide drawing keeps its own.
  const lastSpine = cssRule(".pz-task:last-child::before");
  assert.match(lastSpine, /bottom:\s*17px/, "it stops where the row's track line runs");
  assert.equal(declOf(lastSpine, "height"), "auto", "no fixed height to fall short with");
  const wideLast = /@container \(min-width: 860px\) \{[\s\S]*?\.pz-task:last-child::before \{([^}]*)\}/.exec(CSS)?.[1] ?? "";
  assert.match(wideLast, /height:\s*calc\(50% \+ 1px\)/, "wide: its own half-row rule");
  assert.match(wideLast, /bottom:\s*auto/, "wide: measured from the top there");
  assert.doesNotMatch(CSS, /\.pz-dens\s+\.pz-task::before/, "the folded line has no spine at all");
  // The gutter the old margins had to leave room for is gone from the whole drawing.
  assert.doesNotMatch(CSS.slice(CSS.indexOf("237 — the platform map")), /--gut/, "no gutter variable is left in the map's rules");
});

// =====================================================================
// 第 244 批 — 关线之后，旧轮次不能又在全景上"等主控"（第 242b 的现场）
// =====================================================================

test("第 244 批（242b 现场）：一条线关掉以后——旧轮次的待裁决与空 diff 失败都了结，全景不画它，历史页仍列着", async () => {
  const bodies = await chain(closedLineageSnapshot());
  // 服务端：谱系已关，这条线没有任何未了结事项；旧的待裁决与 failed 都按 lineage_closed 了结。
  assert.deepEqual(bodies.attention.decide, []);
  assert.deepEqual(bodies.attention.anomalies, []);
  const resolutions = new Map(bodies.attention.resolved.map((item) => [item.id, item.resolution]));
  for (const id of ["awaiting_decision:run_ln1", "awaiting_decision:run_ln2", "failed:run_ln4"]) {
    assert.equal(resolutions.get(id), "lineage_closed", id);
  }
  // 全景：这件事不再算"在动"，一张轨道都不画（不是橙色"等主控"）。
  const vm = await mapVm(bodies);
  assert.equal(vm.taskCount, 0, "没有在动的事");
  assert.deepEqual(vm.projects, [], "项目卡里没有这条线的轨道");
  // 历史页的同一份 rows 里还有这几轮（交给历史页显示）。
  const historyRunIds = new Set((bodies.workers.workers ?? []).map((row) => row.runId));
  for (const runId of ["run_ln1", "run_ln2", "run_ln3", "run_ln4"]) {
    assert.ok(historyRunIds.has(runId), `${runId} 在历史页`);
  }
});

// =====================================================================
// 第 262 批 — 已关线、交付未裁决的那一轮，全景不能说"交付了、主控还没收下"
// =====================================================================

test("第 262 批：已关线、交付未裁决的任务不画在全景页、不计进'主控处理'；同项目未关线的照常画", async () => {
  const closedAt = ago(HOUR);
  const settledAt = ago(3.5 * HOUR);
  const bodies = await chain(snapshotOf({ runs: [
    // 关线前就开的一轮：交付已收口、待裁决超过 60 分钟——关线把这件事了结。
    snapRun("run_closed_delivery", {
      title: "Closed lineage delivery", deliveryRequested: true,
      startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), lineageClosedAt: closedAt,
      delivery: snapDelivery({ commit: COMMIT("c"), settledAt, settledSeq: 9 }),
    }),
    // 同一个项目里没关线的一轮：照旧挂在主控处理。
    snapRun("run_open_delivery", {
      title: "Open delivery", deliveryRequested: true,
      startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("d"), settledAt, settledSeq: 10 }),
    }),
  ] }));
  // 服务端：关线那条的待裁决事项按 lineage_closed 了结，未关线那条照旧挂着。
  assert.deepEqual(bodies.attention.decide.map((item) => item.id), ["awaiting_decision:run_open_delivery"]);
  assert.deepEqual(
    bodies.attention.resolved.filter((item) => item.runIds.includes("run_closed_delivery")).map((item) => [item.id, item.resolution]),
    [["awaiting_decision:run_closed_delivery", "lineage_closed"]],
  );
  // 全景：关线的不画（历史页仍列着它），未关线的照常画在"主控处理"站。
  const vm = await mapVm(bodies);
  const tasks = vm.projects.flatMap((project) => project.tasks);
  assert.deepEqual(tasks.map((task) => task.runId), ["run_open_delivery"], "只剩未关线的那一件");
  assert.equal(tasks[0].mode, "wait");
  assert.equal(tasks[0].station, 5);
  assert.equal(vm.stations[4].n, 1, "主控处理只数未关线的那一件");
  const drawn = await drawMap("en", UI({ pzOpen: { "shop-api": true } }), vm);
  assert.ok(byFk(drawn.root, "pz:run_open_delivery"), "未关线的那件照常画着");
  assert.equal(byFk(drawn.root, "pz:run_closed_delivery"), undefined, "关线的那件不画");
  // 历史页的数据里仍有这两轮（关线不是删记录）。
  const historyRunIds = new Set((bodies.workers.workers ?? []).map((row) => row.runId));
  for (const runId of ["run_closed_delivery", "run_open_delivery"]) assert.ok(historyRunIds.has(runId), `${runId} 在历史页`);
});

// =====================================================================
// P270 / 273) 各项目的未收尾失败合成一行（第 273、274 批）
// =====================================================================

/** 第 273 批夹具：一个项目（未收尾件数）与一件未收尾失败（服务端清单的形状）。 */
const restProject = (slug, unresolvedCount) => ({ slug, name: slug, repo: "available", branchesObservedAt: new Date(GEN_MS).toISOString(), consultRecords: "available", counts: {}, unresolvedCount });
const openFailure = (projectSlug, runIds, latestRunId = runIds[runIds.length - 1]) => ({ projectSlug, taskKey: latestRunId, runIds, latestRunId, sinceMs: GEN_MS - HOUR, next: "handle" });
/** A /api/workers row: the failed run's title is what a copied line carries (null: the number alone). */
const restRow = (runId, projectSlug, title) => ({
  runId, project: { slug: projectSlug, name: projectSlug }, title, subtitle: null,
  taskType: "code", laneKey: "glm-pro", roleId: "coder", state: "failed", liveness: "terminal", stage: "terminal",
  startedAt: new Date(GEN_MS - 3 * HOUR).toISOString(), terminalAt: new Date(GEN_MS - 2 * HOUR).toISOString(),
  lastEffectAt: new Date(GEN_MS - 2 * HOUR).toISOString(), quietSince: null, delivery: null,
  failure: { category: "provider_error", code: "backend_error" }, attentionIds: [], consult: null,
  round: { number: 1, complete: true }, taskKey: runId, reviewOf: null, superseded: false, supersessionUndeterminable: false,
});
const restLiveRow = (runId, projectSlug, title) => ({
  ...restRow(runId, projectSlug, title),
  state: "running", liveness: "progress", stage: "active", terminalAt: null,
  startedAt: new Date(GEN_MS - 10 * MIN).toISOString(), lastEffectAt: new Date(GEN_MS - MIN).toISOString(),
  failure: null,
});
const restBodies = ({ projects, openFailures, workers = [] }) => ({
  overview: { status: "ready", generatedAt: new Date(GEN_MS).toISOString(), counts: {}, projects, lanes: [] },
  workers: { status: "ready", generatedAt: new Date(GEN_MS).toISOString(), truncated: false, workers },
  attention: { status: "ready", generatedAt: new Date(GEN_MS).toISOString(), decide: [], anomalies: [], resolved: [], expired: [], openFailures },
});

test("R1 (273) several projects that only carry unresolved failures fold under ONE line (collapsed by default, the arrow opens their rows); each row opens History's filter and copies that project's whole list", async () => {
  const bodies = restBodies({
    projects: [restProject("shop-api", 2), restProject("idle-only", 1), restProject("clean", 0)],
    openFailures: [openFailure("shop-api", ["run_bad_1"]), openFailure("shop-api", ["run_bad_2"]), openFailure("idle-only", ["run_bad_3"])],
    workers: [restRow("run_bad_1", "shop-api", "Broke: login\ntimeout"), restRow("run_bad_2", "shop-api", "Second failure"), restRow("run_bad_3", "idle-only", null)],
  });
  const vm = await mapVm(bodies);
  assert.deepEqual(vm.projects, [], "nothing is moving");
  assert.deepEqual(vm.rests.map((entry) => [entry.key, entry.unresolved, entry.failures.length]),
    [["shop-api", 2, 2], ["idle-only", 1, 1]], "the server's numbers, and its whole open-failure list, travel with the rows");
  assert.equal("restCount" in vm, false, "the old 'other projects' count is gone");

  const { root, actions } = await drawMap("en", UI(), vm);
  assert.equal(byClass(root, "pz-proj").length, 0, "no gold project cards for projects with nothing moving");
  assert.equal(byClass(root, "pz-rest-proj").length, 0, "collapsed: no project row is drawn");
  const fold = byFk(root, "pz-rests");
  assert.ok(fold, "the only line under the empty words is the fold line");
  assert.equal(fold.tag, "button");
  assert.equal(fold.getAttribute("aria-expanded"), "false");
  assert.match(fold.textContent, /^3 unresolved in 2 projects/);
  assert.equal(byClass(fold, "chev").length, 1, "the project band's own arrow");
  assert.equal(byClass(root, "empty")[0].textContent, "Nothing is moving right now.");
  fold.click();
  assert.deepEqual(actions.calls.pop(), ["togglePanoRest", false], "the line says what is drawn now; the app flips it");

  // The Owner's choice is the drawing's state (ui.pzRestOpen, kept across pages by the app): open, the rows are drawn.
  const opened = await drawMap("en", UI({ pzRestOpen: true }), vm);
  assert.equal(byFk(opened.root, "pz-rests").getAttribute("aria-expanded"), "true");
  const rows = byClass(opened.root, "pz-rest-proj");
  assert.equal(rows.length, 2, "the fold line's rows, most unresolved first");
  assert.deepEqual(rows.map((row) => byClass(row, "pz-rest-open")[0].children.map((child) => child.textContent)),
    [["shop-api", "2 unresolved"], ["idle-only", "1 unresolved"]], "the row's look: name + the server's count");
  for (const row of rows) {
    const buttons = byTag(row, "button");
    assert.equal(buttons.length, 2, "the name-and-count link and its copy button are SIBLINGS");
    for (const button of buttons) assert.equal(byTag(button, "button").length, 0, "no button inside a button");
    assert.equal(byClass(row, "pz-dens").length, 0, "no station squares");
    assert.equal(byClass(row, "chev").length, 0, "no fold arrow of its own");
    assert.equal(byClass(row, "no").length, 0, "no number: numbering belongs to the projects with tasks");
    assert.equal(byClass(row, "cnt").length, 0, "no '0 in motion'");
  }
  byFk(opened.root, "pzu:idle-only").click();
  assert.deepEqual(opened.actions.calls.pop(), ["openUnresolved", "idle-only"],
    "the name/count area asks for that project's History (hist + project + status=expired)");
  const copy = byFk(opened.root, "copy-lead:shop-api");
  assert.ok(copy, "each row has its own copy button");
  assert.equal(copy.getAttribute("aria-label"), "Copy for the Lead: shop-api");
  assert.equal(byClass(copy, "copy-ico")[0].getAttribute("aria-hidden"), "true", "the icon is silent; the label speaks");
  assert.equal(byClass(copy, "copy-word").length, 0, "an icon alone…");
  assert.equal(byClass(copy, "copy-tip")[0].textContent, "Copy this list for the Lead", "…whose tooltip says what it does");
  copy.click();
  assert.deepEqual(opened.actions.calls.pop(), ["copyOpenFailures", "shop-api", {
    name: "shop-api",
    items: [{ runIds: ["run_bad_1"], title: "Broke: login\ntimeout" }, { runIds: ["run_bad_2"], title: "Second failure" }],
  }], "the whole list of THAT project, with the titles the rows carry");
  // Same state, same drawing (the state is the fold's, not a lucky render).
  assert.equal(byClass((await drawMap("en", UI({ pzRestOpen: true }), vm)).root, "pz-rest-proj").length, 2);
  // 中英两套措辞。
  const zh = await drawMap("zh", UI({ pzRestOpen: true }), vm);
  assert.match(byFk(zh.root, "pz-rests").textContent, /^2 个项目共 3 件未收尾/);
  assert.deepEqual(byClass(zh.root, "pz-rest-proj").map((row) => byClass(row, "pz-rest-open")[0].children[1].textContent), ["2 件未收尾", "1 件未收尾"]);
  assert.equal(byClass(zh.root, "copy-lead-btn")[0].textContent, "复制这份清单，发给主控");
  // 旧版服务端（没有 unresolvedCount / openFailures）：当作 0，不画那一行，也不冒充未收尾。
  const oldVm = await mapVm({
    ...bodies,
    overview: {
      ...bodies.overview,
      projects: [
        { slug: "shop-api", name: "shop-api", repo: "available", branchesObservedAt: null, consultRecords: "available", counts: {} },
        { slug: "bad-count", name: "bad-count", repo: "available", branchesObservedAt: null, consultRecords: "available", counts: {}, unresolvedCount: "3" },
      ],
    },
    attention: { ...bodies.attention, openFailures: undefined },
  });
  assert.deepEqual(oldVm.rests, [], "no count (or a shape that is not a positive integer) → no row is invented");
});

test("R2 (273) ONE such project is not folded: its own row is drawn (with the copy button) after the projects with tasks; the fold line exists only for several", async () => {
  const bodies = restBodies({
    projects: [restProject("shop-api", 0), restProject("idle-only", 1)],
    openFailures: [openFailure("idle-only", ["run_bad_1"])],
    workers: [restLiveRow("run_live", "shop-api", "Doing the thing"), restRow("run_bad_1", "idle-only", "Only failure")],
  });
  const vm = await mapVm(bodies);
  assert.deepEqual([vm.projects.map((entry) => entry.key), vm.rests.map((entry) => entry.key)], [["shop-api"], ["idle-only"]]);
  const { root, actions } = await drawMap("en", UI(), vm);
  assert.equal(byClass(root, "pz-proj").length, 1, "the project with tasks keeps its gold card");
  assert.equal(byClass(byClass(root, "pz-proj")[0], "pz-ph")[0].children[0].textContent, "01");
  assert.equal(byFk(root, "pz-rests"), undefined, "one project: nothing to fold");
  const rows = byClass(root, "pz-rest-proj");
  assert.equal(rows.length, 1, "its own row, drawn directly");
  assert.deepEqual(byClass(rows[0], "pz-rest-open")[0].children.map((child) => child.textContent), ["idle-only", "1 unresolved"]);
  byFk(root, "pzu:idle-only").click();
  assert.deepEqual(actions.calls.pop(), ["openUnresolved", "idle-only"]);
  byFk(root, "copy-lead:idle-only").click();
  assert.deepEqual(actions.calls.pop(), ["copyOpenFailures", "idle-only", { name: "idle-only", items: [{ runIds: ["run_bad_1"], title: "Only failure" }] }]);
  // No projects moving at all: the empty words stand above the row (never silence).
  const onlyRest = await drawMap("en", UI(), await mapVm(restBodies({ projects: [restProject("idle-only", 1)], openFailures: [openFailure("idle-only", ["run_bad_1"])] })));
  assert.equal(byClass(onlyRest.root, "empty")[0].textContent, "Nothing is moving right now.");
  assert.equal(byClass(onlyRest.root, "pz-rest-proj").length, 1);
  // A project with tasks folds its old failures into the same line (274): the card comes first, the line after it.
  const mixed = await mapVm(restBodies({
    projects: [restProject("shop-api", 3), restProject("idle-a", 2), restProject("idle-b", 1)],
    openFailures: [...["run_s1", "run_s2", "run_s3"].map((runId) => openFailure("shop-api", [runId])), openFailure("idle-a", ["run_a1"]), openFailure("idle-a", ["run_a2"]), openFailure("idle-b", ["run_b1"])],
    workers: [restLiveRow("run_live", "shop-api", "Doing the thing")],
  }));
  const mixedDraw = await drawMap("en", UI(), mixed);
  const blocks = byClass(mixedDraw.root, "pano")[0].children.map((child) => child.className.split(" ")[0]);
  assert.ok(blocks.indexOf("pz-proj") < blocks.indexOf("pz-rests"), `the fold line comes after the projects with tasks (${blocks.join(" > ")})`);
  assert.ok(blocks.indexOf("pz-rests") < blocks.indexOf("pz-legend"), "and before the legend");
  assert.equal(byClass(byClass(mixedDraw.root, "pz-proj")[0], "pz-ph")[0].children[0].textContent, "01");
  assert.match(byFk(mixedDraw.root, "pz-rests").textContent, /^6 unresolved in 3 projects/);
  assert.deepEqual(mixed.rests.map((entry) => [entry.key, entry.failures.length]), [["shop-api", 3], ["idle-a", 2], ["idle-b", 1]]);
  assert.doesNotMatch(byClass(mixedDraw.root, "pz-proj")[0].textContent, /unresolved/);
});

test("R3 (273) the copied text: one line per failure (all its run numbers, the title on one line), the server's count, both languages; an empty list has no button", async () => {
  const items = [
    { runIds: ["run_a"], title: "Fix login\ntimeout" },
    { runIds: ["run_b1", "run_b2"], title: `hid${String.fromCodePoint(0x202e, 0x200b, 0xe0041)}den` },
    { runIds: ["run_c"], title: null },
  ];
  const en = views.openFailuresQuote({ name: "shop-api", items }, "en");
  const zh = views.openFailuresQuote({ name: "shop-api", items }, "zh");
  assert.match(en, /^Project shop-api has 3 unresolved failed tasks in WAO\./);
  assert.match(zh, /^项目 shop-api 在 WAO 里有 3 件失败的任务还没收尾。/);
  for (const text of [en, zh]) {
    assert.match(text, /wao runs lineage-close/, "it names the way out, and what must stay open");
    assert.match(text, /waiting for a decision|等裁决的先别关/);
  }
  assert.deepEqual(en.split("\n\n")[1].split("\n"), [
    "The titles are only labels:", "1. run_a · Fix login timeout", "2. run_b1, run_b2 · hid den", "3. run_c",
  ], "newlines and invisible characters are flattened; no title: the run numbers alone");
  assert.match(views.openFailuresQuote({ name: "idle", items: [{ runIds: ["run_1"], title: "t" }] }, "en"), /has 1 unresolved failed task in WAO\./);
  // The last failure was closed while the filter stays on: nothing to copy, so no button and no old text.
  const none = { name: "idle", items: [] };
  assert.equal(views.copyLeadButton("idle", none, "en", {}, null), null);
  assert.equal(views.copyLeadFallback("idle", none, "en", { key: "idle", result: "fail" }), null);
});

test("R4 (273) the fold line and the copy button: one row, the arrow at the right; the button never shrinks below the other buttons' click area; in a map row it is an icon with a tooltip", () => {
  const fold = cssRule(".pz-rests-h");
  assert.match(fold, /display:\s*flex/);
  assert.match(fold, /justify-content:\s*space-between/, "the words left, the arrow right");
  assert.match(fold, /min-height:\s*38px/);
  const row = cssRule(".pz-rest-proj");
  assert.match(row, /display:\s*flex/);
  assert.match(cssRule(".pz-rest-open b"), /text-overflow:\s*ellipsis/, "the name gives way first");
  assert.match(cssRule(".pz-rest-open .unres"), /white-space:\s*nowrap/, "the count never breaks");
  const button = cssRule(".copy-lead-btn");
  assert.match(button, /display:\s*inline-flex/);
  assert.match(button, /min-height:\s*36px/, "as tall as the other buttons");
  assert.match(button, /min-width:\s*36px/, "and as wide as a touch target with the icon alone");
  assert.match(button, /flex:\s*none/, "the row's name gives way, never the button");
  // 276/313: the tooltip uses theme CSS variables (surface bg, high-contrast border, --pop-shadow, fg ink, 12px);
  // focus-visible opens it unconditionally while :hover lives inside @media (hover: hover) without :active stickiness.
  const tipRule = cssRule(".copy-tip");
  assert.match(tipRule, /visibility:\s*hidden/);
  assert.match(tipRule, /background:\s*var\(--surf\)/);
  assert.doesNotMatch(tipRule, /background:\s*var\(--fg\)/, "no bright white/inverted solid block");
  assert.match(tipRule, /border:\s*1px solid var\(--accent\)/);
  assert.match(tipRule, /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
  assert.match(tipRule, /color:\s*var\(--fg\)/);
  assert.match(tipRule, /font:\s*400 12px\/16px var\(--font\)/);
  assert.match(CSS, /\.copy-lead-btn:not\(\.copied\):focus-visible \.copy-tip \{ visibility: visible; \}/);
  assert.match(CSS, /@media \(hover: hover\) \{[^}]*\.copy-lead-btn:not\(\.copied\):hover \.copy-tip \{ visibility: visible; \}/);
  assert.doesNotMatch(CSS, /\.copy-lead-btn:not\(\.copied\):active \.copy-tip/, "no sticky tooltip on touch :active");
  assert.match(CSS, /\.pz-rest-proj \.copy-lead-btn\.copied \{ background: var\(--accent\);[^}]*color: var\(--on-accent\)/);
  assert.match(cssRule(".copy-fail"), /min-width:\s*0/);
  assert.match(cssRule(".copy-fail"), /overflow-wrap:\s*break-word/);
  assert.match(cssRule(".copy-ref"), /white-space:\s*pre-wrap/, "the refused copy's text keeps its lines and wraps");
  assert.match(cssRule(".copy-ref"), /overflow-wrap:\s*anywhere/, "narrow detail/mobile views wrap without clipping");
  assert.match(cssRule(".copy-ref"), /user-select:\s*text/, "and can be selected for Ctrl+C");
  assert.equal(cssRule(".pz-rest"), "", "the retired foot line's rule is gone");
});


test("P270-2 the band keeps its words on one line (368 px): the project name gives way first", async () => {
  assert.match(cssRule(".pz-ph"), /display:\s*flex/);
  const name = cssRule(".pz-ph b");
  assert.match(name, /min-width:\s*0/);
  assert.match(name, /overflow:\s*hidden/);
  assert.match(name, /text-overflow:\s*ellipsis/, "the project name is the first thing cut");
  assert.match(name, /white-space:\s*nowrap/);
  assert.match(cssRule(".pz-ph .cnt"), /white-space:\s*nowrap/, "the count never breaks");
  assert.equal(cssRule(".pz-unres"), "", "the band's second button is gone");
});
