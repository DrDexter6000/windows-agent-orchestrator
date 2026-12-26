// src/owner-dashboard/v2/app.js
//
// Entry point of the v2 Owner dashboard (served at /v2). Wires the pieces and owns
// the page state; every decision lives in model.js / workers.js / detail.js / activity.js, every
// word in i18n.js, every DOM node in views.js / workersview.js / sidebarview.js / activityview.js,
// the network in api.js, the blob URLs of delivered images in artifacts.js.
//
// Boot order (batch 272): there is NO stored credential — any local browser (a fresh profile, no storage)
// opens the loopback dashboard page and the page reads the data directly. The boot sequence
// removes the retired link key from localStorage, then reads the page fragment
// (an old #key= bookmark is an unknown fragment: canonicalizing lands it on Now and cleans the address bar;
// #now | #map | #hist — old links land on their new page, batch 235a — with run=<runId> opening the
// detail on every page, and on History the filters), then language and the "last visit" cut-off from
// the browser's local storage, then polling. A 401 from the server (e.g. the page was reached through
// another host name) is shown like any other connection problem, never as a missing passphrase.
//
// LAN 批（第 2 批）：局域网侧的会话是服务器下发的 HttpOnly Cookie，页面代码碰不到它——
//   - 启动第一步先消费 #code=<一次性票据>：replaceState 抹掉地址栏里的票据（不留历史），
//     POST /api/auth 换会话；换不上就画口令解锁页、暂停轮询；
//   - 非本机地址（!isLoopbackHost）的轮询 / 详情 / 活动流收到 401 → 停轮询、停流、画解锁页；
//     本机地址的 401 照旧是普通连接问题（既有行为）；
//   - 本机打开且 /api/lan 答过一次（enabled 真假都算——--local-only 也照样给入口），
//     顶栏 ⋯ 前多一枚"连接"按钮、⋯ 菜单多一项"访问地址与扫码"：原生 <dialog> 模态
//     （closedby="any" 轻 dismissed、Esc / 返回手势原生接管），左列白底黑码 SVG（单一
//     来源编码器 ./qr.js 由服务端从 src/platform/qr.js 原样供给）、多网卡切换、右列
//     本机/局域网地址与口令各带一键复制；--local-only 时左列是说明卡 + 重启命令。
//     asset 不能 import shared 层，所以编码器在这里动态 import；加载失败（Node 假环境
//     / 旧服务端）只少 SVG，弹窗照常。
//
// The shell: a thin top bar (brand, freshness, the ⋯ menu with the language and theme switches),
// the list column, the detail column (the whole screen on narrow, the right column on wide) —
// each its own scroll box with a thin floating thumb, the page itself never scrolls — and the tab
// bar / rail whose selected cell (always the one solid accent block) carries the state (aria-current).
// Each column remembers where the Owner was: back from a run restores the list's scroll, a page
// switch starts at the top, a page's filters come back when the Owner returns to it.
//
// Read-only: the page only reads the /api routes (the list routes and the quota every 5 seconds, the open
// run's detail with them, a delivered image when its tab is open, and the Activity tab's event
// stream while that tab is open — its rows arrive as they happen, with the page after the cursor
// polled again whenever the stream is not up) and shows them. There is no control that changes
// anything on the server. The dials recount once a minute against the client clock (Owner 240e: no seconds
// on screen); every other duration counts to the publication's own generatedAt.

import {
  INITIAL_NET, POLL_MS, applyCycle, buildMain, buildTopbar, emptyPageState, endpointsFor, isPeriodDays, parseHash, formatHash, parseStoredVisit, visitWindow,
} from "./model.js";
import { LANG_STORAGE_KEY, THEME_STORAGE_KEY, formatDurationClock, isLang, isTheme, resolveLang, resolveTheme, t } from "./i18n.js";
import { readStored, writeStored } from "./store.js";
import {
  activityPath, artifactPath, eventPath, lanPath, periodPath, postAuth, quotaPath, readStream, request, requestImage, streamPath, workerPath,
} from "./api.js";
import { activeTab, buildSidebar, createDetailFeed, imagesWanted } from "./detail.js";
import { activityRef, buildActivityView, createActivityFeed } from "./activity.js";
import { createImageStore } from "./artifacts.js";
import { buildPeriod, closesSidebar, evidenceSeqFor, mapPage, neighborRun, nowPage, parseQuota, sidebarKeyAction, workersPage } from "./workers.js";
import { addContentIn, askQuote, focusCard, openFailuresQuote, placeThumbs, renderLockScreen, renderMain, renderQrModal, renderTabbar, renderTopbar, selectRefText, thinThumb } from "./views.js";
import { focusDropdown, renderWorkersPage } from "./workersview.js";
import { followZone, keepTabBarPlace, renderSidebar } from "./sidebarview.js";

const VISIT_STORAGE_KEY = "wao_v2_last_visit";
/** The retired per-browser link-key item (batch 241): cleared on every boot, never written again. */
const LEGACY_LINK_KEY_STORAGE_KEY = "wao_v2_link_key";
/** After a cycle whose answers came from two publications: ask again soon. */
const SKIPPED_RETRY_MS = 1000;
/** How many older pages an unscrollable panel may auto-fetch in a row (the explicit button is unbounded). */
const AUTO_OLDER_MAX = 8;
/** How long a copy button shows that it copied before it goes back. */
const COPIED_MS = 1600;
/** What a page remembers of its state when the Owner leaves it: the project and (History) the filters, the search and the usage window. */
const PAGE_MEMO_KEYS = Object.freeze(["project", "lane", "type", "status", "health", "q", "days"]);
/** The usage card's four views (the radio group under the token line). */
const TK_BY = Object.freeze(["lane", "proj", "sub", "tps"]);

const freshUi = () => ({ legacyOpen: { wait: false }, startingOpen: false, folds: {}, moreOpen: { wait: false }, dd: null, pick: null, tkBy: "lane" });
/** The detail column's own state: the tab picked (null: the default of the run's state), folds (files, brief entries), the open image, the copy results. */
const freshSui = () => ({ tab: null, filesOpen: false, imageOpen: null, briefOpen: {}, copy: null, eventCopy: null });
/** The LAN side's own state（二维码批 + 访问与扫码批）：解锁页 + 扫码弹窗 + 一键复制的反馈。
 *  locked 时轮询与活动流都停。localUrl 是本机地址的兜底拼法（/api/lan 没给端口时用页面来源）。 */
const freshLan = (localUrl = null) => ({ available: false, open: false, busy: false, error: false, data: null, selectedIp: null, copy: null, localUrl, netMenu: false });
/** /api/lan 的答案 → 弹窗用的连接事实：只收已知字段，缺的落 null/[]（候选带网卡名 iface）。 */
const lanFactsOf = (body) => ({
  enabled: body.enabled === true,
  lanHost: typeof body.lanHost === "string" ? body.lanHost : null,
  port: typeof body.port === "number" ? body.port : null,
  candidates: Array.isArray(body.candidates)
    ? body.candidates
      .filter((entry) => entry !== null && typeof entry === "object" && typeof entry.address === "string")
      .map((entry) => ({ address: entry.address, iface: typeof entry.iface === "string" ? entry.iface : "", kind: typeof entry.kind === "string" ? entry.kind : null }))
    : [],
  passcode: typeof body.passcode === "string" ? body.passcode : "",
  ticket: typeof body.ticket === "string" ? body.ticket : null,
  expiresAt: typeof body.expiresAt === "number" ? body.expiresAt : null,
});
/** 本机与局域网的判断：测试假环境没有 hostname 时按本机处理（既有 v2 单测零破坏）。 */
const isLoopbackHost = () => {
  const h = window.location?.hostname ?? "";
  return h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "";
};
/**
 * 剪贴板拿不到（权限拒绝、API 缺席）时的同步兜底：离屏只读 textarea + execCommand("copy")，
 * 焦点用完还回去。任何一步走不通就报失败，绝不假装复制成功。
 */
function legacyCopy(text) {
  try {
    if (typeof document.createElement !== "function" || typeof document.execCommand !== "function") return false;
    const trap = document.createElement("textarea");
    trap.setAttribute("readonly", "");
    trap.className = "qr-copy-trap";
    trap.value = text;
    const previousFocus = document.activeElement;
    document.body.append(trap);
    trap.select?.();
    const ok = document.execCommand("copy") === true;
    trap.remove?.();
    if (previousFocus !== null && previousFocus !== undefined && typeof previousFocus.focus === "function") previousFocus.focus({ preventScroll: true });
    return ok;
  } catch {
    return false;
  }
}
/** #code=<一次性票据>：票据形状（16–128 位十六进制；其余 fragment 照旧是页面状态）。 */
const CODE_FRAGMENT_RE = /^#code=([0-9a-f]{16,128})$/i;

async function boot() {
  const topbarEl = document.getElementById("topbar");
  const listcolEl = document.getElementById("listcol");
  const mainEl = document.getElementById("main");
  const sidebarEl = document.getElementById("sidebar");
  const tabbarEl = document.getElementById("tabbar");
  const local = () => window.localStorage;

  try { local().removeItem(LEGACY_LINK_KEY_STORAGE_KEY); } catch { /* storage unusable: nothing stored */ }

  // 0. 二维码批：装载二维码编码器（服务端把它挂在 /v2/qr.js，字节与 CLI 终端码同源）。
  //    装不上（Node 假环境、旧服务端）只少 SVG 码点，弹窗照常；绝不挡住页面本身。
  let qrTools = null;
  try {
    qrTools = await import("./qr.js");
  } catch {
    qrTools = null;
  }

  // 0b. 二维码批：#code=<ticket> 一步先行——在页面状态规范化之前把一次性票据消费掉：
  //     立刻抹掉地址栏里的票据（replaceState，不留历史/书签），POST /api/auth 换会话。
  //     换上了就正常进页面；换不上进锁定态（画解锁页、暂停轮询）。
  const codeMatch = CODE_FRAGMENT_RE.exec(window.location.hash ?? "");
  let ticketAuth = null;
  if (codeMatch !== null) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search + "#now");
    const res = await postAuth({ ticket: codeMatch[1] });
    ticketAuth = res.ok === true
      ? { locked: false, submitting: false, error: null, value: "" }
      : { locked: true, submitting: false, error: res.reason === "rateLimited" ? "rateLimited" : "ticketExpired", value: "" };
  }

  // 1. The page fragment, canonicalized so a refresh lands on the same page (an old link lands
  //    on its new page in the same step: #overview → #map, #workers… → #hist, #attention… → #now;
  //    an unknown or legacy fragment lands on the default Now page).
  const fromState = parseHash(window.location.hash);
  const canonical = formatHash(fromState);
  if (window.location.hash !== canonical) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search + canonical);
  }

  // 2. The "since your last visit" cut-off: fixed for this page load; this visit becomes the next one's.
  const loadedAtMs = Date.now();
  const visit = visitWindow({ storedMs: parseStoredVisit(readStored(local, VISIT_STORAGE_KEY)), nowMs: loadedAtMs });
  writeStored(local, VISIT_STORAGE_KEY, String(loadedAtMs));

  // 覆盖层宿主：解锁页一个 div，扫码弹窗一个常驻的原生 <dialog>，都挂在 body 末尾
  // （页面自身的滚动结构不动）。对话框跨重绘保持挂载：网卡切换、复制反馈只重画内部
  // .qr-shell，top layer 里的模态本身不重建；closedby="any" 让点击外部/返回手势也能关。
  const lockHostEl = document.createElement("div");
  lockHostEl.className = "lock-host";
  const qrEl = document.createElement("dialog");
  qrEl.className = "qr-dialog";
  qrEl.setAttribute("closedby", "any");
  qrEl.setAttribute("aria-labelledby", "qr-title");
  document.body.append(lockHostEl, qrEl);
  // 原生关法（Esc / 返回手势 / closedby 的点外关闭）都走 close 事件：回同步页面状态，
  // 不需要再猜是谁关的。程序化 qrClose 已先把 state.lan.open 改成 false，这里就只是幂等兜底。
  qrEl.addEventListener("close", () => {
    qrEl.returnValue = "";
    if (state.lan.open !== true && state.lan.netMenu !== true) return;
    state.lan = { ...state.lan, open: false, busy: false, netMenu: false };
    render();
  });
  // 下拉菜单开着时按 Esc 只收下拉，不误关整个模态框（原生 dialog 走 cancel 事件）。
  qrEl.addEventListener("cancel", (event) => {
    if (state.lan.netMenu !== true) return;
    event.preventDefault();
    state.lan = { ...state.lan, netMenu: false };
    render();
  });
  // 弹窗内部点到网络下拉之外，收起网络下拉。
  qrEl.addEventListener("click", (event) => {
    if (state.lan.netMenu !== true) return;
    const target = event.target;
    if (typeof target?.closest === "function" && target.closest(".qr-net-dd") !== null) return;
    state.lan = { ...state.lan, netMenu: false };
    render();
  });
  // Safari 还不认 closedby="any" 时的兜底：按下与抬起都落在对话框外才算"点外关闭"
  // （从对话框里拖选文字、抬手在背景上，不算关）。支持的浏览器完全走原生。
  if (typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
    let downOutside = false;
    const outsideQr = (event) => {
      if (typeof qrEl.getBoundingClientRect !== "function") return false;
      const rect = qrEl.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
    };
    document.addEventListener("pointerdown", (event) => {
      downOutside = state.lan.open === true && outsideQr(event);
    });
    document.addEventListener("pointerup", (event) => {
      const startedOutside = downOutside;
      downOutside = false;
      if (startedOutside && state.lan.open === true && outsideQr(event)) actions.qrClose();
    });
  }

  // 本机地址的兜底：/api/lan 没给端口时，弹窗用页面自己的来源拼一个（非本机页面用不到）。
  const loopbackUrl = typeof window.location?.origin === "string" && window.location.origin !== "" ? `${window.location.origin}/v2/` : null;

  const state = {
    lang: resolveLang(readStored(local, LANG_STORAGE_KEY)),
    // The visual theme: dark unless the Owner switched (an unreadable record falls back to dark).
    theme: resolveTheme(readStored(local, THEME_STORAGE_KEY)),
    // The page state (parseHash): the page, its filters, its open run.
    ps: fromState,
    // The ⋯ menu of the top bar.
    menu: false,
    // 二维码批：口令锁（null = 没锁过也没锁过票）；扫码弹窗与局域网事实。
    auth: ticketAuth,
    lan: freshLan(loopbackUrl),
    // Where the list column was scrolled to when a run was opened over it (narrow screens hide the list while a
    // run is open, and a hidden column forgets its scroll); null when nothing is waiting to be restored.
    listRestore: null,
    // The card to put the focus on once it is drawn (the arrow keys moved to it); applied once.
    focusRun: null,
    // The visible cards in order, from the last draw (what the arrow keys walk through).
    sequence: [],
    net: INITIAL_NET,
    ui: freshUi(),
    sui: freshSui(),
    // Which projects of the platform map the Owner opened or folded by hand (slug -> open): it outlives a page switch.
    pzOpen: {},
    // Batch 273: whether the Owner opened the map's one line of unresolved failures;
    // like pzOpen it outlives a page switch and, unlike the theme, is forgotten on a refresh.
    pzRestOpen: false,
    // The unscrollable panel's auto-fetch budget for older pages (reset when the panel scrolls or the tab is re-entered).
    autoOlder: 0,
    // Armed when the Owner leaves the Activity TAB (a tab switch): coming back re-judges follow from
    // the scroll position. The detail degrading to a message does NOT arm it — coming back from a
    // brief "loading" keeps the follow state the tab left with.
    activityLeftByTab: false,
    // The last /api/quota answer: its body (null until one arrives — a route the server does not have
    // leaves it null forever) and whether a read is in flight. Its failure never touches the freshness
    // judgement: the quota cells draw from the last body, everything else draws as usual.
    quota: { body: null, refreshing: false },
    // The History usage card's answers, per window: the days the fragment names -> the /api/period
    // body that named it (kept only while the body parses into a card). A window without an answer
    // yet draws dashes, never another window's numbers; a route the server does not have leaves the
    // card undrawn, and its failures stay out of the freshness judgement like the quota's.
    period: { bodies: {} },
  };

  // ----- the open run: its detail, the images of its Deliverable, and the Activity stream -----
  // 二维码批：非本机地址上的 401 是"会话过期/没解锁"——读数的每个入口都过一道
  // unauthorized 哨兵（见 lanChallenge），本机地址的 401 照旧是普通连接问题。
  const noteUnauthorized = (result) => {
    if (result !== null && typeof result === "object" && result.ok === false && result.reason === "unauthorized") lanChallenge();
    return result;
  };
  const detail = createDetailFeed({
    fetchDetail: async (runId) => noteUnauthorized(await request(workerPath(runId))),
    onChange: () => render(),
  });
  // One controller per Activity epoch (a selection or filter change): the previous epoch's requests are
  // aborted, and the feed drops any answer that still arrives for it (A -> B -> A never shows A's past).
  let activityController = new AbortController();
  const activitySignal = () => activityController.signal;
  const activity = createActivityFeed({
    fetchPage: async (query) => noteUnauthorized(await request(activityPath(query), activitySignal())),
    fetchFull: async (query) => noteUnauthorized(await request(eventPath(query), activitySignal())),
    // The event stream goes through the same reader; the feed owns the signal that ends it.
    fetchStream: async (query) => noteUnauthorized(await readStream(streamPath(query), { signal: query.signal, onFrame: query.onFrame })),
    onEpoch: () => {
      activityController.abort();
      activityController = new AbortController();
    },
    onChange: () => render(),
  });
  const images = createImageStore({
    load: (spec) => requestImage(artifactPath({ runId: spec.runId, commit: spec.commit, fileIndex: spec.fileIndex, output: spec.output })),
    createUrl: (blob) => URL.createObjectURL(blob),
    revokeUrl: (url) => URL.revokeObjectURL(url),
    onChange: () => render(),
  });

  /** The detail column follows the fragment: open on any page whose state carries run=<id>. */
  function syncDetail() {
    const wanted = state.ps.run;
    if (wanted === detail.get().runId) return;
    state.sui = freshSui();
    activity.close();
    if (wanted === null) {
      detail.close();
      return;
    }
    detail.open(wanted);
    // Every run opens at the top of its own column, whatever the last one was scrolled to.
    sidebarEl.scrollTop = 0;
  }

  /** Is the list column hidden right now (a narrow screen with a run open)? Then it forgets its scroll. */
  const listHidden = () => typeof window.getComputedStyle === "function" && window.getComputedStyle(listcolEl).display === "none";

  /** Each page's own state, kept while the Owner is elsewhere (its project, and on History the filters). */
  const pageMemo = new Map();
  const remember = (ps) => pageMemo.set(ps.page, Object.fromEntries(PAGE_MEMO_KEYS.map((key) => [key, ps[key]])));

  /** Show the copied state for a moment, then put every copy button back. */
  let copiedTimer = null;
  function copiedForAWhile() {
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      state.ui = { ...state.ui, copy: state.ui.copy?.result === "ok" ? null : state.ui.copy };
      state.sui = { ...state.sui, copy: state.sui.copy === "ok" ? null : state.sui.copy, eventCopy: state.sui.eventCopy?.result === "ok" ? null : state.sui.eventCopy };
      // 访问与扫码批：弹窗的复制反馈（含失败词）到点一起收——失败的兜底是值文本仍被选中。
      state.lan = { ...state.lan, copy: null };
      render();
    }, COPIED_MS);
  }

  /** True while the Activity tab is the one on screen (set by render; the poll reads it). */
  const activityShowing = () => state.activityShowing === true;

  /**
   * The Activity list's beginning is where 动 and 静 are judged — not the top of the whole column: while the status
   * panel above it is scrolled away the Owner is already reading the newest events. 动 from the tab bar sitting at
   * the top of the column (the newest event right under it) and from anywhere higher; it stays 动 while the newest
   * event is still showing, and turns 静 once the reader has scrolled past it.
   */
  function followingAt(scrollTop) {
    const zone = followZone(sidebarEl);
    return scrollTop <= zone.pin + 2 || scrollTop < zone.pin + zone.row;
  }

  /** Back to the newest: the tab bar against the top of the column (never down from above it) — a direct assignment, no scripted motion. */
  function scrollActivityToTop() {
    sidebarEl.scrollTop = Math.min(sidebarEl.scrollTop, followZone(sidebarEl).pin);
  }

  /** Is `node` inside the Activity list (the only place a selection pauses following)? */
  function insideActivity(node) {
    for (let current = node; current !== null && current !== undefined; current = current.parentNode) {
      if (typeof current.className === "string" && current.className.split(" ").includes("act-list")) return true;
      if (current === sidebarEl) return false;
    }
    return false;
  }

  /** A poll that starts while an old selection's answer is still on the wire: the epoch wins. */
  function pollActivity() {
    return activityShowing() ? activity.poll().catch(() => false) : Promise.resolve(false);
  }

  /** The open run's detail state: runId, the range / filter note (History only) and the evidence seq. */
  function openOf(main) {
    if (state.ps.run === null) return null;
    if (state.ps.page === "hist" && main.page === "hist" && main.open !== null && main.open !== undefined) return main.open;
    // Another page: no range / filter note (those are History facts). The evidence seq comes from
    // the attention body when this page reads one.
    const attention = main.page === "now" ? main.bodies.attention : null;
    return { runId: state.ps.run, note: null, project: state.ps.project, seq: attention === null ? null : evidenceSeqFor(attention, state.ps.run) };
  }

  /** The window the fragment names for the usage card ("1" is the default and is never written). */
  const periodDays = () => (isPeriodDays(state.ps.days) && state.ps.days !== "1" ? state.ps.days : "1");

  /** The usage card's own state: the window, whether the route has answered at all, the fold, the picked view. */
  const tkState = () => ({
    days: periodDays(),
    present: Object.keys(state.period.bodies).length > 0,
    open: state.ui.folds?.tk === true,
    by: TK_BY.includes(state.ui.tkBy) ? state.ui.tkBy : "lane",
  });

  /** The minute dial tick (Owner 240e: no seconds on screen): the [data-dial] spans recount against the client
   *  clock. Nothing else moves. */
  function tickDials() {
    if (typeof document.querySelectorAll !== "function") return;
    for (const node of document.querySelectorAll("[data-dial]")) {
      const since = Number(node.getAttribute("data-dial"));
      if (!Number.isFinite(since)) continue;
      const kind = node.getAttribute("data-dialkind");
      node.textContent = t(state.lang, kind === "wait" ? "dial.wait" : kind === "oldest" ? "dial.oldest" : "dial.run", { d: formatDurationClock(state.lang, Math.max(0, Date.now() - since)) });
    }
  }

  /**
   * Draw the page. A drawing that throws must never freeze the page on its old picture: it is caught and recorded
   * (html[data-render-error] carries the message) and the next round — a poll, a click — draws again; a good
   * drawing clears the record. (A region only remembers what it drew once it has drawn it.)
   */
  function render() {
    try {
      draw();
      if (state.renderError === true) {
        state.renderError = false;
        document.documentElement.removeAttribute("data-render-error");
      }
    } catch (error) {
      state.renderError = true;
      document.documentElement.setAttribute("data-render-error", String(error?.message ?? error).slice(0, 160));
    }
  }

  function draw() {
    document.documentElement.lang = state.lang === "zh" ? "zh-CN" : "en";
    document.documentElement.setAttribute("data-theme", state.theme);
    document.documentElement.setAttribute("data-page", state.ps.page);
    const nowMs = Date.now();
    const topbar = buildTopbar(state.net, state.ps.page, nowMs);
    renderTopbar(topbarEl, topbar, state.lang, actions, state.theme, state.menu, { lanAvailable: state.lan.available === true });
    if (tabbarEl !== null) renderTabbar(tabbarEl, state.ps.page, state.lang, actions);
    const body = buildMain({ net: state.net, page: state.ps.page, project: state.ps.project, visit, nowMs });
    const loadingNow = body.page === "message" && body.kind === "loading";
    const wasLoading = state.mainLoading === true;
    // The lane -> brand map of the last quota answer: every lane name on every page takes its logo from here.
    const brands = parseQuota(state.quota.body)?.laneBrands ?? {};
    let open = null;
    if (body.page === "hist") {
      const vm = workersPage(body, state.ps, state.ui.startingOpen, state.period.bodies[periodDays()] ?? null);
      state.sequence = vm.sequence;
      renderWorkersPage(mainEl, vm, state.lang, actions, state.ui.dd, state.ui.copy, brands, tkState());
      open = vm.open;
    } else {
      state.sequence = [];
      if (body.page === "now") {
        renderMain(mainEl, nowPage(body, state.ps.project, state.quota), state.lang, { ...state.ui, run: state.ps.run, brands }, actions);
      } else if (body.page === "map") {
        renderMain(mainEl, mapPage(body), state.lang, { ...state.ui, run: state.ps.run, brands, pzOpen: state.pzOpen, pzRestOpen: state.pzRestOpen }, actions);
      } else {
        renderMain(mainEl, body, state.lang, { ...state.ui, brands }, actions);
      }
      open = openOf(body);
    }
    if (wasLoading && body.page !== "message") addContentIn(mainEl);
    state.mainLoading = loadingNow;
    if (state.focusRun !== null && focusCard(mainEl, state.focusRun)) state.focusRun = null;
    // The detail column shows itself when a run is open (html[data-detail]); narrow, it takes the screen.
    document.documentElement.setAttribute("data-detail", state.ps.run === null ? "closed" : "open");
    const attentionBody = state.net.pages[state.ps.page]?.bodies["/api/attention"] ?? null;
    // The rows of the list the open run belongs to: its task's other rounds are found among them.
    const pageBodies = state.net.pages[state.ps.page]?.bodies ?? {};
    const rows = pageBodies[Object.keys(pageBodies).find((path) => path.startsWith("/api/workers"))]?.workers ?? null;
    const sidebar = buildSidebar({ feed: detail.get(), open, nowMs, attention: attentionBody, rows });
    if (sidebar === null) sidebarEl.setAttribute("data-hint", t(state.lang, "sb.empty"));
    else sidebarEl.removeAttribute("data-hint");
    // The default tab is decided ONCE, when this run first opens: a run that ends while its Activity
    // tab is open stays there for the last batch and the "ended" line (it does not jump to Deliverable).
    if (sidebar !== null && sidebar.kind === "detail" && state.sui.tab === null) {
      state.sui = { ...state.sui, tab: sidebar.defaultTab };
    }
    const tab = sidebar !== null && sidebar.kind === "detail" ? activeTab(state.sui.tab, sidebar.defaultTab) : null;
    const wanted = imagesWanted(sidebar, tab);
    images.want(wanted);
    // The Activity tab draws (and polls) only while it is the open tab of a ready detail.
    const showing = sidebar !== null && sidebar.kind === "detail" && tab === "activity";
    // Arm the re-judge ONLY when the Owner left the tab themselves (a tab switch). The detail
    // degrading to a message (loading / unavailable) and coming back is not a tab switch: the tab
    // keeps the follow state it left with.
    if (!showing && sidebar !== null && sidebar.kind === "detail") state.activityLeftByTab = true;
    state.activityShowing = showing;
    const activityView = showing ? buildActivityView(activity.get()) : null;
    const sidebarWasLoading = state.sidebarLoading === true;
    state.sidebarLoading = sidebar !== null && sidebar.kind === "message" && sidebar.message === "loading";
    renderSidebar(sidebarEl, sidebar, state.lang, state.sui, wanted, images.view(), actions, activityView, brands);
    // The re-judge reads the scroll AFTER the tab's content is attached (the redraw above may have
    // replaced it, and a shrunken list clamps the scroll): the column's scroll position is the truth now.
    if (showing && state.activityLeftByTab && activity.get().runId === sidebar.runId && activity.get().phase === "ready") {
      state.activityLeftByTab = false;
      state.autoOlder = 0;
      // The mark follows the scroll position at once, not one poll later.
      const moved = followingAt(sidebarEl.scrollTop) ? activity.follow() : activity.pause("scroll");
      if (moved) renderSidebar(sidebarEl, sidebar, state.lang, state.sui, wanted, images.view(), actions, buildActivityView(activity.get()), brands);
    }
    // The tab's event stream is held only while the tab is on screen: leaving the tab cancels it
    // right after this draw (a hidden tab shows no status, so nothing stale is ever drawn), and
    // coming back tries the stream again.
    activity.setVisible(state.activityShowing === true);
    if (sidebarWasLoading && sidebar !== null && sidebar.kind === "detail") addContentIn(sidebarEl);
    if (state.activityShowing) {
      // The tab just became visible (or the run just opened): load its first page.
      if (activity.get().runId !== sidebar.runId) {
        state.autoOlder = 0;
        activity.open(sidebar.runId);
      }
      if (activity.takeScrollRequest()) scrollActivityToTop();
      // A list that never fills the column can never be scrolled to its bottom, where older pages load.
      // Fill it up: one page per draw, a bounded run of them, counting only requests that really
      // started (the "Load older events" button at the list's end is there besides).
      if (sidebarEl.clientHeight > 0 && sidebarEl.scrollHeight <= sidebarEl.clientHeight) {
        if (activity.canLoadOlder() && state.autoOlder < AUTO_OLDER_MAX && activity.loadOlder()) state.autoOlder += 1;
      } else {
        state.autoOlder = 0;
      }
    } else {
      activity.takeScrollRequest();
    }
    // The scroll thumbs follow the content (a page switch, a swapped list, the detail opening or closing).
    placeThumbs();
    // LAN 批（第 2 批）：解锁页与扫码弹窗各画在自己的宿主里（覆盖层；不参与页面滚动结构）。
    renderLockScreen(lockHostEl, state.lang, state.auth, actions);
    renderQrModal(qrEl, state.lang, state.lan, actions, qrTools);
    syncQrDialog();
  }

  /**
   * 访问与扫码批：弹窗的开合同步到原生 <dialog>。真浏览器走 showModal/close（top layer、
   * 焦点圈定、Esc 与 closedby 全归原生）；测试假环境没有这些方法，落回 open 属性——
   * 视图与断言看到的是同一个 open 事实。
   */
  function syncQrDialog() {
    if (state.lan.open === true) {
      if (typeof qrEl.showModal === "function") {
        if (qrEl.open !== true) qrEl.showModal();
      } else if (qrEl.getAttribute("open") === null) {
        qrEl.setAttribute("open", "");
      }
      return;
    }
    if (typeof qrEl.close === "function") {
      if (qrEl.open === true) qrEl.close();
    } else if (qrEl.getAttribute("open") !== null) {
      qrEl.removeAttribute("open");
    }
  }

  // ----- polling: one round at a time, every POLL_MS -----
  let timer = null;
  let polling = false;
  let serverInstance = null; // the server instance this page was loaded from
  let pollAgain = false;

  /** 二维码批：现在是否锁着（解锁页盖着整页、轮询与活动流全停）。 */
  const lockedNow = () => state.auth !== null && state.auth.locked === true;

  /**
   * 二维码批：非本机地址上的 401（会话过期 / 没解锁）→ 停轮询定时器、关活动流、
   * 画口令解锁页。本机地址的 401 不走这里（保持既有连接错误展示）。
   */
  function lanChallenge() {
    if (isLoopbackHost()) return;
    if (lockedNow()) return;
    clearTimeout(timer);
    timer = null;
    activity.close();
    state.auth = { locked: true, submitting: false, error: state.auth?.error ?? null, value: state.auth?.value ?? "" };
    render();
  }

  function schedule(delayMs) {
    if (lockedNow()) return; // 锁着：不再排下一轮（解锁后 pollSoon 重启）
    clearTimeout(timer);
    timer = setTimeout(poll, delayMs);
  }

  function pollSoon() {
    if (lockedNow()) return;
    if (polling) pollAgain = true;
    else schedule(0);
  }

  async function poll() {
    if (polling || lockedNow()) return;
    polling = true;
    let delayMs = POLL_MS;
    try {
      const page = state.ps.page;
      const paths = endpointsFor(page, state.ps.project);
      // The open run's detail is refreshed with the lists (its own request, its own answer); the
      // Activity tab's own poll starts on the same tick (its answer renders itself) and stops itself
      // once the run has ended — the list cycle never waits for it. While the tab's event stream is up
      // that poll reads nothing (once a minute it re-reads the newest page).
      detail.refresh();
      pollActivity();
      // /api/quota rides along on every page (its laneBrands name the logos of the whole site); the
      // server decides by itself whether to really read the providers. Its failure stays out of the
      // cycle: the lists keep their own freshness judgement, the cells keep their last body. The
      // usage card's window rides along on History the same way: one request per cycle, for the
      // window the fragment names, kept only while the answer parses into a card.
      const requestedDays = periodDays();
      const requests = [...paths.map((path) => request(path)), request(quotaPath())];
      if (page === "hist") requests.push(request(periodPath(requestedDays)));
      const results = await Promise.all(requests);
      // 二维码批：非本机的 401 在这里也接住（列表接口的答案不走 feed 包装器）。
      if (results.some((result) => result.ok === false && result.reason === "unauthorized")) lanChallenge();
      if (page === "hist") {
        const periodResult = results.pop();
        if (periodResult.ok && buildPeriod(periodResult.body) !== null) {
          state.period = { ...state.period, bodies: { ...state.period.bodies, [periodResult.body.days]: periodResult.body } };
        }
      }
      const quotaResult = results.pop();
      if (quotaResult.ok) state.quota = { ...state.quota, body: quotaResult.body };
      // The server was restarted, perhaps on new code: this page's own files may be old. The fragment keeps the place.
      const instance = results.map((result) => result.body?.instance).find((value) => typeof value === "string");
      const restarted = serverInstance !== null && instance !== undefined && instance !== serverInstance;
      serverInstance = instance ?? serverInstance;
      if (restarted) return window.location.reload();
      const before = state.net;
      state.net = applyCycle(before, { page, paths, results }, Date.now());
      if (state.net === before && results.every((result) => result.ok)) delayMs = SKIPPED_RETRY_MS;
      render();
    } finally {
      polling = false;
      if (pollAgain) {
        pollAgain = false;
        delayMs = 0;
      }
      schedule(delayMs);
    }
  }

  // ----- what the controls do -----
  /** Write the page state to the fragment: a new history entry, or (typing) the current one. */
  function writeState(next, replace = false) {
    const hash = formatHash(next);
    if (!replace) {
      window.location.hash = hash;
      return;
    }
    window.history.replaceState(null, "", window.location.pathname + window.location.search + hash);
    applyLocation();
  }
  // The fragment is the truth: two writes in a row (two arrow keys) must not both start from the state the
  // first one has not been drawn into yet.
  const baseState = () => parseHash(window.location.hash);

  const actions = {
    /**
     * Go to a page. It comes back as the Owner left it (its project, its History filters and search) — unless
     * `fresh`, which starts it clean (the "more on History" link of the Now page).
     */
    navigate(page, fresh = false) {
      remember(baseState());
      const memo = fresh ? {} : pageMemo.get(page) ?? {};
      window.location.hash = formatHash({ ...emptyPageState(page), ...memo, page, run: null });
    },
    clearFilter() {
      writeState({ ...baseState(), project: null });
    },
    setLang(code) {
      if (!isLang(code) || code === state.lang) return;
      state.lang = code;
      state.menu = false;
      writeStored(local, LANG_STORAGE_KEY, code);
      render();
    },
    setTheme(next) {
      if (!isTheme(next) || next === state.theme) return;
      state.theme = next;
      state.menu = false;
      writeStored(local, THEME_STORAGE_KEY, next);
      render();
    },
    toggleMenu(open) {
      state.menu = open === true;
      render();
    },
    toggleLegacy(kind) {
      state.ui = { ...state.ui, legacyOpen: { ...state.ui.legacyOpen, [kind]: !state.ui.legacyOpen[kind] } };
      render();
    },
    /** A project of the platform map folds or opens (what is drawn flips); the choice is remembered per project. */
    togglePano(slug, drawnOpen) {
      state.pzOpen = { ...state.pzOpen, [slug]: !drawnOpen };
      render();
    },
    /** Batch 273: the map's one line of unresolved failures (its own remembered state). */
    togglePanoRest(drawnOpen) {
      state.pzRestOpen = !drawnOpen;
      render();
    },
    /** "N unresolved" on the map — this project's unresolved failures in History (the expired filter). */
    openUnresolved(slug) {
      writeState({ ...emptyPageState("hist"), page: "hist", project: slug, status: "expired" });
    },
    /**
     * Batch 273: copy the whole unresolved list of one project (the map's rows and History's count line share
     * this ONE text and this ONE action). A refused clipboard draws the full text under the button and selects
     * it — never a silent failure.
     */
    async copyOpenFailures(key, quote) {
      let result = "ok";
      try {
        await navigator.clipboard.writeText(openFailuresQuote(quote, state.lang));
      } catch {
        result = "fail";
      }
      state.ui = { ...state.ui, copy: { key, result } };
      render();
      if (result === "ok") copiedForAWhile();
      else selectRefText(mainEl, `copy-lead:${key}`);
    },
    toggleCardFold(foldKey) {
      state.ui = { ...state.ui, folds: { ...state.ui.folds, [foldKey]: !(state.ui.folds?.[foldKey] === true) } };
      render();
    },
    /** Every running card at once (the section head). */
    setFolds(foldKeys, open) {
      state.ui = { ...state.ui, folds: { ...state.ui.folds, ...Object.fromEntries(foldKeys.map((key) => [key, open])) } };
      render();
    },
    /** "Waiting for the Lead" / "Being handled" show their first five tasks; this opens / folds the rest (kept while the page stays). */
    toggleMore(section) {
      state.ui = { ...state.ui, moreOpen: { ...state.ui.moreOpen, [section]: !(state.ui.moreOpen?.[section] === true) } };
      render();
    },
    // ----- the lanes page's quota cells -----
    /** A subscription cell picked shows only its tasks; a second click unpicks it. */
    toggleQuotaPick(key) {
      state.ui = { ...state.ui, pick: state.ui.pick === key ? null : key };
      render();
    },
    /** The refresh button: one ?refresh=1 read. The answer lands at once (it is whatever the server has
     *  on hand); the next regular poll picks the fresh read up. The in-flight flag keeps the button worded. */
    async refreshQuota() {
      if (state.quota.refreshing) return;
      state.quota = { ...state.quota, refreshing: true };
      render();
      const result = await request(quotaPath(true)).catch(() => ({ ok: false }));
      state.quota = { refreshing: false, body: result.ok ? result.body : state.quota.body };
      render();
    },
    // ----- the History page and the detail column -----
    setFilter(key, value) {
      const open = state.ui.dd;
      state.ui = { ...state.ui, dd: null };
      writeState({ ...baseState(), [key]: value });
      // A pick closes its menu at once (the fragment may not change when the same value is picked again).
      if (open !== null) {
        render();
        focusDropdown(mainEl, open);
      }
    },
    /** A filter trigger opens its menu (the one open menu closes); a second click closes it. */
    toggleDropdown(key) {
      state.ui = { ...state.ui, dd: state.ui.dd === key ? null : key };
      render();
    },
    /**
     * The usage card's window: written to the fragment like a filter (the default 24 hours writes
     * nothing), but it is not one — no list filter ever touches it. The menu closes at once and the
     * trigger keeps the focus, exactly as a filter pick does.
     */
    setPeriod(days) {
      const open = state.ui.dd;
      state.ui = { ...state.ui, dd: null };
      writeState({ ...baseState(), days: isPeriodDays(days) && days !== "1" ? days : null });
      if (open !== null) {
        render();
        focusDropdown(mainEl, open);
      }
    },
    /** The usage card's view under the token line: lanes / projects / subscriptions / TPS — a radio group, one always on. */
    toggleTkBy(by) {
      if (!TK_BY.includes(by)) return;
      state.ui = { ...state.ui, tkBy: by };
      render();
    },
    closeDropdown() {
      const open = state.ui.dd;
      if (open === null) return;
      state.ui = { ...state.ui, dd: null };
      render();
      focusDropdown(mainEl, open);
    },
    setQuery(value) {
      writeState({ ...baseState(), q: value }, true);
    },
    toggleStarting() {
      state.ui = { ...state.ui, startingOpen: !state.ui.startingOpen };
      render();
    },
    openRun(runId) {
      writeState({ ...baseState(), run: runId });
    },
    openWorker(runId) {
      // The detail column's own way to another run (a seat, a reviewed run, a continuation).
      writeState({ ...baseState(), run: runId });
    },
    closeRun() {
      writeState({ ...baseState(), run: null });
    },
    setTab(id) {
      // The tab bar stays where the Owner had it: pinned (or further down) -> the pinned place;
      // still higher up -> the scroll does not move (guard G7: a direct scrollTop, no smooth motion).
      keepTabBarPlace(sidebarEl, () => {
        state.sui = { ...state.sui, tab: id };
        render();
      });
    },
    toggleFiles() {
      state.sui = { ...state.sui, filesOpen: !state.sui.filesOpen };
      render();
    },
    /** One Brief entry folds or opens; the latest entry's own default is decided by the view. */
    toggleBrief(key, open) {
      state.sui = { ...state.sui, briefOpen: { ...(state.sui.briefOpen ?? {}), [key]: open === true } };
      render();
    },
    toggleImage(id) {
      state.sui = { ...state.sui, imageOpen: state.sui.imageOpen === id ? null : id };
      render();
    },
    async copyWorkerRef(sidebar) {
      // The same one-sentence ask the run's waiting card copies (a plain sentence, then the reference).
      let copied = false;
      try {
        await navigator.clipboard.writeText(askQuote(sidebar.ask, state.lang));
        copied = true;
      } catch {
        copied = false;
      }
      state.sui = { ...state.sui, copy: copied ? "ok" : "fail" };
      render();
      if (copied) copiedForAWhile();
      if (!copied) selectRefText(sidebarEl, `worker:${sidebar.runId}`);
    },
    // ----- Activity tab -----
    setActivityFilter(filter) {
      state.autoOlder = 0; // another filter is another list: it may need its own fill-up
      // A filter is another list, not another place: keep the tab bar where it was (same rule as setTab).
      keepTabBarPlace(sidebarEl, () => {
        if (activity.setFilter(filter)) render();
      });
    },
    toggleActivityRow(key) {
      if (activity.toggleRow(key)) render();
    },
    openActivityFull(key) {
      if (activity.openFull(key)) render();
    },
    activityFullPage(key, delta) {
      if (activity.fullPage(key, delta)) render();
    },
    closeActivityFull(key) {
      if (activity.closeFull(key)) render();
    },
    /** The "not loaded" marker's way out: drop the shown stream and load the newest page again. */
    reloadActivity() {
      if (activity.reload()) render();
    },
    /** The list-end button: fetch the page above the oldest one shown. */
    loadOlderActivity() {
      if (activity.loadOlder()) render();
    },
    /** 静 (and the "N new" hint): back to the newest — the held rows join and the panel is at the top. */
    resumeActivity() {
      if (activity.follow()) {
        scrollActivityToTop();
        render();
      }
    },
    /** The event code copies "runId#seq"; when the clipboard refuses, the full reference is selected. */
    async copyEventCode(runId, seq, key) {
      const ref = activityRef(runId, seq);
      if (ref === null) return;
      let copied = false;
      try {
        await navigator.clipboard.writeText(ref);
        copied = true;
      } catch {
        copied = false;
      }
      state.sui = { ...state.sui, eventCopy: { key, result: copied ? "ok" : "fail", ref } };
      render();
      if (copied) copiedForAWhile();
      if (!copied) selectRefText(sidebarEl, `event-copy:${key}`);
    },
    // ----- LAN 批（第 2 批）：口令解锁与手机扫码弹窗 -----
    /** 解锁页的输入框（受控值存 state，重绘后原样写回；输入本身不触发整页重绘）。 */
    lockInput(value) {
      if (state.auth === null) return;
      state.auth = { ...state.auth, value };
    },
    /** 解锁页提交：提交中禁用按钮防重复；成功解锁并立刻拉一轮数据，失败按原因展示。 */
    async lockSubmit() {
      const auth = state.auth;
      if (auth === null || auth.locked !== true || auth.submitting === true) return;
      const passcode = typeof auth.value === "string" ? auth.value.trim() : "";
      if (passcode === "") return;
      state.auth = { ...auth, submitting: true, error: null };
      render();
      const res = await postAuth({ passcode }).catch(() => ({ ok: false, reason: "network" }));
      if (res.ok === true) {
        state.auth = { locked: false, submitting: false, error: null, value: "" };
        render();
        pollSoon();
        return;
      }
      const error = res.reason === "rateLimited" || res.reason === "network" || res.reason === "server" ? res.reason : "passcode";
      state.auth = { locked: true, submitting: false, error, value: state.auth?.value ?? "" };
      render();
    },
    /** 顶栏一键入口：关菜单、开弹窗并立刻取最新连接事实（新票据 + 候选网卡）。 */
    async openQrModal() {
      state.menu = false;
      state.lan = { ...state.lan, open: true, busy: true, error: false, netMenu: false };
      render();
      await qrFetch();
    },
    /** 展开/收起"切换网络"自定义下拉。 */
    qrToggleNetMenu(open) {
      const next = typeof open === "boolean" ? open : state.lan.netMenu !== true;
      if (state.lan.netMenu === next) return;
      state.lan = { ...state.lan, netMenu: next };
      render();
    },
    /** 多网卡切换：换选中的候选地址（二维码、明文网址与左上角状态徽章跟着换），并收起下拉。 */
    qrPickIp(address) {
      if (typeof address !== "string") return;
      if (address === state.lan.selectedIp && state.lan.netMenu !== true) return;
      state.lan = { ...state.lan, selectedIp: address, netMenu: false };
      render();
    },
    /** "刷新二维码"：重调 /api/lan 签发一枚新的一次性票据。 */
    async qrRefresh() {
      if (state.lan.busy === true) return;
      state.lan = { ...state.lan, busy: true, error: false, netMenu: false };
      render();
      await qrFetch();
    },
    qrClose() {
      if (state.lan.open !== true) return;
      state.lan = { ...state.lan, open: false, busy: false, netMenu: false };
      render();
    },
    /**
     * 访问与扫码批：一键复制。剪贴板优先；拒绝或缺席退回离屏兜底；再不行记 fail 并
     * 选中值文本（看得见、选得走，绝不静默）。反馈记 { field, result, seq }——seq 让
     * 相同词的连续播报（sr-only 的 status 区）有变化可读；到点由 copiedForAWhile 清。
     * 复制是幂等的：反馈期间按钮不禁用，焦点不掉，可原样再点。
     */
    async qrCopy(field, text) {
      if (typeof field !== "string" || field === "" || typeof text !== "string" || text === "") return;
      const clipboard = typeof navigator === "undefined" ? null : navigator?.clipboard ?? null;
      let result = "fail";
      try {
        if (clipboard === null || typeof clipboard.writeText !== "function") throw new Error("no clipboard");
        await clipboard.writeText(text);
        result = "ok";
      } catch {
        result = legacyCopy(text) ? "ok" : "fail";
      }
      state.lan = { ...state.lan, copy: { field, result, seq: (state.lan.copy?.seq ?? 0) + 1 } };
      render();
      copiedForAWhile();
      if (result !== "ok") selectRefText(qrEl, `qr-val:${field}`);
    },
  };

  /**
   * 二维码批：/api/lan 读一次（仅本机成功）；局域网双开时记下连接事实（候选带网卡名）
   * 与选中的候选地址（保持当前选择，不在候选里就落到主地址 / 第一个候选），失败只标记
   * error——绝不影响页面新鲜度判定，也不产生报错提示。
   */
  async function qrFetch() {
    const result = await request(lanPath()).catch(() => ({ ok: false }));
    const body = result.ok === true && result.body !== null && typeof result.body === "object" ? result.body : null;
    const facts = body !== null ? lanFactsOf(body) : null;
    const usable = facts !== null && facts.enabled === true;
    const addresses = usable ? facts.candidates.map((entry) => entry.address) : [];
    const previous = state.lan.selectedIp;
    const selectedIp = usable
      ? (addresses.includes(previous) ? previous : (typeof facts.lanHost === "string" && addresses.includes(facts.lanHost) ? facts.lanHost : addresses[0] ?? null))
      : facts !== null ? null : state.lan.selectedIp;
    state.lan = {
      ...state.lan,
      busy: false,
      error: result.ok !== true,
      data: facts ?? state.lan.data,
      selectedIp,
    };
    render();
  }

  /** The fragment changed (a link, back / forward, a control that wrote it): take it over and draw. */
  function applyLocation() {
    const next = parseHash(window.location.hash);
    const keys = ["page", "project", "run", "lane", "type", "status", "health", "q", "days"];
    const changed = keys.some((key) => next[key] !== state.ps[key]);
    if (changed) {
      const pageChanged = next.page !== state.ps.page;
      const projectChanged = next.project !== state.ps.project;
      const daysChanged = next.days !== state.ps.days;
      const opening = state.ps.run === null && next.run !== null;
      const closing = state.ps.run !== null && next.run === null;
      // Where the list is scrolled to, read before the run opens over it (a narrow screen hides the list then).
      const listAt = listcolEl === null ? 0 : listcolEl.scrollTop;
      if (pageChanged) remember(state.ps);
      // Another page or another project filter starts a fresh selection; only landing elsewhere on
      // the same page keeps what is open.
      if (pageChanged || projectChanged) state.ui = freshUi();
      state.ps = next;
      if (state.ui.dd !== null) state.ui = { ...state.ui, dd: null }; // a new location closes an open filter menu
      state.menu = false;
      syncDetail();
      render();
      if (listcolEl !== null) {
        if (pageChanged || projectChanged) {
          // A new page (or another project's list) starts at the top.
          state.listRestore = null;
          listcolEl.scrollTop = 0;
        } else if (opening) {
          state.listRestore = listHidden() ? listAt : null;
        } else if (closing && state.listRestore !== null) {
          // Back from a run the list was hidden behind: it is where the Owner left it.
          listcolEl.scrollTop = state.listRestore;
          state.listRestore = null;
        }
      }
      // Another window asks for its own /api/period answer at once; the old one keeps the card drawn
      // with dashes until it arrives.
      if (pageChanged || projectChanged || daysChanged) pollSoon();
    }
  }

  // The fragment is the location: back / forward, a control that wrote it, or a pasted link all take
  // the same path. (There is no credential component to intercept any more — batch 272.)
  window.addEventListener("hashchange", () => applyLocation());

  // The open column: Esc closes it (every page), the arrow keys walk the History list (the sequence
  // it drew), a click on the empty History page closes it.
  document.addEventListener("keydown", (event) => {
    if (state.lan.open === true) {
      // 访问与扫码批：弹窗开着时别的按键不下穿到列表；Esc 只关弹窗。原生 <dialog>
      // 自己处理 Esc（cancel → close 事件回同步，这里连 preventDefault 都不能碰——
      // 拦下 keydown 的默认行为，对话框反而不关了）；假环境（无 showModal）退回手动关。
      if (typeof qrEl.showModal !== "function" && event.key === "Escape") {
        event.preventDefault();
        if (state.lan.netMenu === true) actions.qrToggleNetMenu(false);
        else actions.qrClose();
      }
      return;
    }
    if (state.ui.dd !== null) {
      // A menu is open: Esc closes just the menu, and the arrow keys walk its items (workersview), not the list.
      if (event.key === "Escape") {
        event.preventDefault();
        actions.closeDropdown();
      }
      if (event.key === "Escape" || event.key === "ArrowUp" || event.key === "ArrowDown") return;
    }
    if (state.ps.run === null) return;
    const target = event.target;
    const action = sidebarKeyAction({
      key: event.key,
      tag: target?.tagName ?? "",
      editable: target?.isContentEditable === true,
      alt: event.altKey,
      ctrl: event.ctrlKey,
      meta: event.metaKey,
      shift: event.shiftKey,
    });
    if (action === null) return;
    event.preventDefault();
    if (action === "close") {
      actions.closeRun();
      return;
    }
    if (state.sequence.length === 0) return;
    const next = neighborRun(state.sequence, parseHash(window.location.hash).run, action === "next" ? 1 : -1);
    if (next === null) return;
    state.focusRun = next;
    actions.openRun(next);
  });

  // The ⋯ menu closes on a click anywhere outside it (every page).
  document.addEventListener("click", (event) => {
    if (!state.menu) return;
    const target = event.target;
    const hit = typeof target?.closest === "function" ? target.closest(".menu, .menu-btn") : null;
    if (hit === null) {
      state.menu = false;
      render();
    }
  });

  // An open filter menu closes on a click anywhere outside it (the click on a trigger is the trigger's own);
  // that click only closes the menu — it does not also close the open run's panel.
  let menuClosedBy = null;
  document.addEventListener("click", (event) => {
    if (state.ui.dd === null) return;
    const target = event.target;
    if (typeof target?.closest === "function" && target.closest(".wk-dd") !== null) return;
    menuClosedBy = event;
    state.ui = { ...state.ui, dd: null };
    render();
  });

  document.addEventListener("click", (event) => {
    if (menuClosedBy === event) return;
    if (state.ps.page !== "hist" || state.ps.run === null) return;
    const target = event.target;
    const inside = (selector) => typeof target?.closest === "function" && target.closest(selector) !== null;
    if (closesSidebar({ inSidebar: inside("#sidebar"), inTopbar: inside("#topbar"), keep: inside("button, select, input, [data-keep]") })) actions.closeRun();
  });

  // The Activity stream: at the top it follows (the newest rows are there); scrolling away from the top
  // pauses it and asks for the next older page when the bottom is reached (the column is the scroll
  // container; older rows join at the list's end, so nothing on screen moves).
  sidebarEl.addEventListener("scroll", () => {
    if (!state.activityShowing) return;
    if (followingAt(sidebarEl.scrollTop)) {
      if (activity.follow()) render();
      return;
    }
    if (activity.pause("scroll")) render();
    const atBottom = sidebarEl.scrollTop + sidebarEl.clientHeight >= sidebarEl.scrollHeight - 2;
    if (atBottom && activity.canLoadOlder()) activity.loadOlder();
  });

  // A selected line in the Activity list pauses following too (the Owner is copying something).
  document.addEventListener("selectionchange", () => {
    if (!state.activityShowing) return;
    const selection = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (selection === null || selection === undefined || selection.rangeCount === 0 || selection.isCollapsed) return;
    if (!insideActivity(selection.anchorNode)) return;
    if (activity.pause("selection")) render();
  });

  // A blob URL lives only while its image is on screen; leaving the page ends them all.
  window.addEventListener("pagehide", () => images.release());

  // The two scroll columns each float a thin thumb (the native scrollbar is hidden everywhere).
  if (listcolEl !== null) {
    thinThumb(listcolEl);
    thinThumb(sidebarEl);
  }

  syncDetail();
  render();
  pollSoon();

  // 访问与扫码批：本机才探一次 /api/lan（失败与答案都不影响新鲜度判定、不产生报错提示）。
  // 服务端只要答过一个对象——enabled 真假都算，--local-only 也给入口（弹窗里是说明卡 +
  // 重启命令，不再把功能藏起来）——就亮出顶栏一键与菜单项，并顺手缓存首次连接事实
  // （local-only 的端口画本机地址用）。非本机地址不探（401 是意料之中），也永远不出入口。
  void (async () => {
    if (isLoopbackHost() !== true) return;
    const result = await request(lanPath()).catch(() => ({ ok: false }));
    const body = result.ok === true && result.body !== null && typeof result.body === "object" ? result.body : null;
    if (body === null || state.lan.available === true) return;
    state.lan = { ...state.lan, available: true, data: state.lan.data ?? lanFactsOf(body) };
    render();
  })();

  // The dials recount once a minute (Owner 240e: no seconds on screen, so no per-second redraw); the interval
  // never holds the process open (a browser tab dies with the page, and a test process must be able to exit).
  if (typeof setInterval === "function") {
    const ticker = setInterval(tickDials, 60_000);
    if (ticker !== null && typeof ticker === "object" && typeof ticker.unref === "function") ticker.unref();
  }
}

boot();
