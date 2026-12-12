// src/owner-dashboard/v2/app.js
//
// Entry point of the v2 Owner dashboard (served at /v2). Wires the pieces and owns
// the page state; every decision lives in model.js / workers.js / detail.js / activity.js, every
// word in i18n.js, every DOM node in views.js / workersview.js / sidebarview.js / activityview.js,
// the link key and the network in api.js, the blob URLs of delivered images in artifacts.js.
//
// Boot order (batch 241 rev): the link fragment handshake FIRST — ONE flow for the initial open and for
// every later paste; the hashchange listener is installed before the first await, the key component is
// cleared synchronously as the earliest step and the remaining page state is applied, then ONE data
// request proves the key and only an accepted key is written into the browser's local storage. Each
// handshake is sequenced AND remembers the shared value it started with: an answer (200 or 401) is
// committed only when it is still the latest handshake and no OTHER VALID key was stored meanwhile —
// another tab's newer key wins, while a store cleared/invalidated by this tab's own 401 does not
// (the new link is still good and must be accepted). A failing bare #key= link keeps the current page
// AND its whole fragment (filters included) so a refresh lands on the same page; a link with an
// explicit page state applies it at once. Retired #code= / #token= links keep the round-2 behaviour
// (fragment cleared, no page restore). The handshake's own 401 never goes through the shared 401
// callback; a pasted invalid link leaves a working stored key alone. A retired link is cleared
// without any exchange — a stored key is used silently, and only "no key at all" shows the prompt.
// Then the page fragment (#now | #map | #hist — old links land on their new page, batch 235a — with
// run=<runId> opening the detail on every page, and on History the filters), then language and the
// "last visit" cut-off from the browser's local storage, then polling.
//
// The key lives in the browser's local storage: that is what makes ONE link work in any browser, any
// tab and any bookmark. Every request reads the shared key at send time (never a cached copy), so a new
// key stored by another tab is picked up by the next request; a 401 clears the store only when the
// value that request carried is still the stored one, and network/timeout/5xx failures never clear it.
//
// The shell: a thin top bar (brand, freshness, the ⋯ menu with the language and theme switches),
// the list column, the detail column (the whole screen on narrow, the right column on wide) —
// each its own scroll box with a thin floating thumb, the page itself never scrolls — and the tab
// bar / rail whose selected cell (always the one solid accent block) carries the state (aria-current).
// Each column remembers where the Owner was: back from a run restores the list's scroll, a page
// switch starts at the top, a page's filters come back when the Owner returns to it.
//
// Read-only: the page only reads the /api routes (the three list routes every 5 seconds, the open
// run's detail with them, a delivered image when its tab is open, and the Activity tab's event
// stream while that tab is open — its rows arrive as they happen, with the page after the cursor
// polled again whenever the stream is not up) and shows them. There is no control that changes
// anything on the server. The dials recount once a minute against the client clock (Owner 240e: no seconds
// on screen); every other duration counts to the publication's own generatedAt.

import {
  INITIAL_NET, POLL_MS, applyCycle, buildMain, buildTopbar, emptyPageState, endpointsFor, parseHash, formatHash, parseStoredVisit, visitWindow,
} from "./model.js";
import { LANG_STORAGE_KEY, THEME_STORAGE_KEY, formatDurationClock, isLang, isTheme, resolveLang, resolveTheme, t } from "./i18n.js";
import { readStored, writeStored } from "./store.js";
import {
  LINK_KEY_STORAGE_KEY, activityPath, artifactPath, bindUnauthorized, eventPath, isValidKey, readStream, request, requestImage,
  resolveStoredKey, splitKeyFromHash, streamPath, workerPath,
} from "./api.js";
import { activeTab, buildSidebar, createDetailFeed, imagesWanted } from "./detail.js";
import { activityRef, buildActivityView, createActivityFeed } from "./activity.js";
import { createImageStore } from "./artifacts.js";
import { closesSidebar, evidenceSeqFor, mapPage, neighborRun, nowPage, sidebarKeyAction, workersPage } from "./workers.js";
import { addContentIn, askQuote, focusCard, placeThumbs, renderMain, renderTabbar, renderTopbar, selectRefText, thinThumb } from "./views.js";
import { focusDropdown, renderWorkersPage } from "./workersview.js";
import { followZone, keepTabBarPlace, renderSidebar } from "./sidebarview.js";

const VISIT_STORAGE_KEY = "wao_v2_last_visit";
/** After a cycle whose answers came from two publications: ask again soon. */
const SKIPPED_RETRY_MS = 1000;
/** How many older pages an unscrollable panel may auto-fetch in a row (the explicit button is unbounded). */
const AUTO_OLDER_MAX = 8;
/** How long a copy button says "Copied" before it goes back to its own word. */
const COPIED_MS = 1600;
/** What a page remembers of its state when the Owner leaves it: the project and (History) the filters and the search. */
const PAGE_MEMO_KEYS = Object.freeze(["project", "lane", "type", "status", "health", "q"]);

const freshUi = () => ({ legacyOpen: { wait: false }, startingOpen: false, folds: {}, moreOpen: { wait: false }, dd: null });
/** The detail column's own state: the tab picked (null: the default of the run's state), folds (files, brief entries), the open image, the copy results. */
const freshSui = () => ({ tab: null, filesOpen: false, imageOpen: null, briefOpen: {}, copy: null, eventCopy: null });

async function boot() {
  const topbarEl = document.getElementById("topbar");
  const listcolEl = document.getElementById("listcol");
  const mainEl = document.getElementById("main");
  const sidebarEl = document.getElementById("sidebar");
  const tabbarEl = document.getElementById("tabbar");
  const local = () => window.localStorage;
  /** The key this browser profile has RIGHT NOW — read at send time, never cached in a closure. */
  const currentKey = () => resolveStoredKey({ getStorage: local });
  /** One data route with whatever key the profile has at this moment (no copy is ever remembered). */
  const authed = (path, signal = null) => {
    const key = currentKey();
    return key === null ? Promise.resolve({ ok: false, reason: "unauthorized" }) : request(path, key, signal);
  };

  // The handshake state (batch 241 rev): ONE flow for the initial open and every later paste, an
  // increasing sequence so a late answer from an older handshake is discarded whole, and no cached key.
  let booted = false;
  let handshakeSeq = 0;
  let initialProblem = null; // the boot handshake hit a connection problem: shown once the page exists
  const noKeyProblem = () => {
    if (!booted) return;
    state.net = { ...INITIAL_NET, problem: "noToken" };
    render();
  };

  /**
   * The link fragment. It is cleared SYNCHRONOUSLY (the earliest step, before any await) and the
   * remaining page state is applied (a link with an EXPLICIT page state applies it at once; a bare
   * #key= link leaves the page where it is until the key is proven). Then:
   *   - a retired #code= / #token= link is NOT exchanged: a stored key is used silently (requests read
   *     it at send time), and only "no key at all" shows the prompt;
   *   - a #key= link is proven with ONE data request. The handshake remembers its sequence number AND
   *     the shared stored value it started with; when the answer comes back it is committed ONLY when
   *     it is still the latest handshake AND no OTHER valid key was stored meanwhile (another tab's
   *     newer key wins; a store cleared by this tab's own 401 does not). Otherwise the answer is
   *     discarded whole — 200 or 401. A failing bare #key= link leaves the current page alone; an
   *     explicit page fragment was applied already. The handshake's own 401 never goes through the
   *     shared 401 callback.
   * @returns {Promise<boolean>} true when the fragment carried a link component
   */
  async function handleLinkFragment() {
    const info = splitKeyFromHash(window.location.hash);
    if (info === null) return false;
    const seq = ++handshakeSeq;
    const storedAtStart = readStored(local, LINK_KEY_STORAGE_KEY);
    const bareKeyLink = info.remaining === "";
    // 失败时"保留当前页"只用于 #key= 链接：退役的 #code= / #token= 照第 2 轮口径（清掉片段即可）。
    const keepPageOnFailure = !info.legacy && bareKeyLink;
    window.history.replaceState(null, "", window.location.pathname + window.location.search + info.remaining);
    if (booted && !bareKeyLink) applyLocation(); // 留下的页面状态（#hist?…）立刻生效
    if (info.legacy) {
      if (currentKey() === null) noKeyProblem();
      return true;
    }
    if (info.key === null) {
      if (currentKey() === null) noKeyProblem();
      restorePage(keepPageOnFailure);
      return true;
    }
    // notifyUnauthorized:false —— 握手的 401 由下面这段在核对之后自己处理。
    const verified = await request("/api/overview", info.key, null, { notifyUnauthorized: false });
    if (seq !== handshakeSeq) return true; // superseded by a newer handshake: discard the late answer whole
    const storedNow = readStored(local, LINK_KEY_STORAGE_KEY);
    // 只有"别的标签页存了另一个有效口令"才丢弃；存储被本页 401 清空/变坏不算（新链接仍然有效）。
    if (isValidKey(storedNow) && storedNow !== storedAtStart) return true;
    if (verified.ok) {
      writeStored(local, LINK_KEY_STORAGE_KEY, info.key);
      if (!booted) return true; // the boot sequence decides the initial state from the store
      if (bareKeyLink) applyLocation(); // 裸链接成功后才落到默认页（"现在"）
      state.net = INITIAL_NET;
      render();
      pollSoon();
      return true;
    }
    if (verified.reason === "unauthorized") {
      // 只有真的 401、并且存着的仍是这次带的值，才清（并显示提示）。
      if (storedAtStart === info.key) {
        writeStored(local, LINK_KEY_STORAGE_KEY, "");
        noKeyProblem();
        restorePage(keepPageOnFailure);
        return true;
      }
      // 粘贴的链接失效、但存储里还有别的可用口令：保持现状，继续用存储口令请求，不清屏、不出提示。
      if (currentKey() === null) noKeyProblem();
      restorePage(keepPageOnFailure);
      return true;
    }
    // 断线（网络/超时/5xx/404）：不删存储、不说链接无效——保持现状，照常显示断线。
    restorePage(keepPageOnFailure);
    if (!booted) {
      initialProblem = verified.reason;
      return true;
    }
    state.net = { ...state.net, problem: verified.reason };
    render();
    return true;
  }

  /**
   * 失败的裸 #key= 链接不改页面：把地址栏恢复成当前页面的完整片段（含 #hist?q=… 这样的筛选），
   * 刷新后仍落在同一页、筛选还在。退役格式（#code= / #token=）不走这里。
   */
  function restorePage(keep) {
    if (!booted || keep !== true) return;
    const canonical = formatHash(state.ps);
    if (window.location.hash !== canonical) {
      window.history.replaceState(null, "", window.location.pathname + window.location.search + canonical);
    }
  }

  // The listener is installed BEFORE the first await, so a link pasted while the initial
  // verification is in flight goes through the very same handshake (and supersedes it).
  window.addEventListener("hashchange", () => {
    handleLinkFragment().then(
      (handled) => { if (!handled && booted) applyLocation(); },
      () => {},
    );
  });

  // 1. The initial link fragment, first of all. A later 401 (api.js's single fetch branch) clears the
  // stored key only when the value that request carried is still the stored one — a late 401 from an
  // old tab can neither delete a newer key nor leave the tab dead: it just re-reads the shared store.
  await handleLinkFragment();

  // 2. The page fragment, canonicalized so a refresh lands on the same page (an old link lands
  //    on its new page in the same step: #overview → #map, #workers… → #hist, #attention… → #now).
  const fromState = parseHash(window.location.hash);
  const canonical = formatHash(fromState);
  if (window.location.hash !== canonical) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search + canonical);
  }

  // 3. The "since your last visit" cut-off: fixed for this page load; this visit becomes the next one's.
  const loadedAtMs = Date.now();
  const visit = visitWindow({ storedMs: parseStoredVisit(readStored(local, VISIT_STORAGE_KEY)), nowMs: loadedAtMs });
  writeStored(local, VISIT_STORAGE_KEY, String(loadedAtMs));

  const state = {
    lang: resolveLang(readStored(local, LANG_STORAGE_KEY)),
    // The visual theme: dark unless the Owner switched (an unreadable record falls back to dark).
    theme: resolveTheme(readStored(local, THEME_STORAGE_KEY)),
    // The page state (parseHash): the page, its filters, its open run.
    ps: fromState,
    // The ⋯ menu of the top bar.
    menu: false,
    // Where the list column was scrolled to when a run was opened over it (narrow screens hide the list while a
    // run is open, and a hidden column forgets its scroll); null when nothing is waiting to be restored.
    listRestore: null,
    // The card to put the focus on once it is drawn (the arrow keys moved to it); applied once.
    focusRun: null,
    // The visible cards in order, from the last draw (what the arrow keys walk through).
    sequence: [],
    net: initialProblem !== null
      ? { ...INITIAL_NET, problem: initialProblem }
      : (currentKey() === null ? { ...INITIAL_NET, problem: "noToken" } : INITIAL_NET),
    ui: freshUi(),
    sui: freshSui(),
    // Which projects of the platform map the Owner opened or folded by hand (slug -> open): it outlives a page switch.
    pzOpen: {},
    // The unscrollable panel's auto-fetch budget for older pages (reset when the panel scrolls or the tab is re-entered).
    autoOlder: 0,
    // Armed when the Owner leaves the Activity TAB (a tab switch): coming back re-judges follow from
    // the scroll position. The detail degrading to a message does NOT arm it — coming back from a
    // brief "loading" keeps the follow state the tab left with.
    activityLeftByTab: false,
  };
  booted = true;

  // 6: a 401 clears the stored key only when the value the failing request carried is STILL the stored
  // one. Otherwise a newer key exists (another tab): keep it, and retry with it right away — the next
  // request reads the shared store, so the old tab keeps working instead of dying on its stale key.
  bindUnauthorized((presented) => {
    const stored = readStored(local, LINK_KEY_STORAGE_KEY);
    if (stored === presented) {
      writeStored(local, LINK_KEY_STORAGE_KEY, "");
      state.net = { ...INITIAL_NET, problem: "noToken" };
      render();
      return;
    }
    if (currentKey() !== null) pollSoon();
    else noKeyProblem();
  });

  // 6/opus 3: another tab stored a new key — redraw and poll with it (nothing is cached, so the next
  // request already carries it). Storage events for other keys (language, theme, last visit) are ignored.
  window.addEventListener("storage", (event) => {
    if (event !== null && typeof event === "object" && typeof event.key === "string" && event.key !== LINK_KEY_STORAGE_KEY) return;
    if (currentKey() === null) {
      noKeyProblem();
      return;
    }
    if (state.net.problem !== null) state.net = { ...state.net, problem: null };
    render();
    pollSoon();
  });

  // ----- the open run: its detail, the images of its Deliverable, and the Activity stream -----
  const detail = createDetailFeed({
    fetchDetail: (runId) => authed(workerPath(runId)),
    onChange: () => render(),
  });
  // One controller per Activity epoch (a selection or filter change): the previous epoch's requests are
  // aborted, and the feed drops any answer that still arrives for it (A -> B -> A never shows A's past).
  let activityController = new AbortController();
  const activitySignal = () => activityController.signal;
  const activity = createActivityFeed({
    fetchPage: (query) => authed(activityPath(query), activitySignal()),
    fetchFull: (query) => authed(eventPath(query), activitySignal()),
    // The event stream goes through the same reader with the bearer; the feed owns the signal that ends it.
    fetchStream: (query) => {
      const key = currentKey();
      return key === null
        ? Promise.resolve({ ok: false, reason: "unauthorized" })
        : readStream(streamPath(query), key, { signal: query.signal, onFrame: query.onFrame });
    },
    onEpoch: () => {
      activityController.abort();
      activityController = new AbortController();
    },
    onChange: () => render(),
  });
  const images = createImageStore({
    load: (spec) => {
      const key = currentKey();
      return key === null
        ? Promise.resolve({ ok: false, reason: "unauthorized" })
        : requestImage(artifactPath({ runId: spec.runId, commit: spec.commit, fileIndex: spec.fileIndex }), key);
    },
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

  /** Show "Copied" for a moment, then put every copy button back to its own word. */
  let copiedTimer = null;
  function copiedForAWhile() {
    clearTimeout(copiedTimer);
    copiedTimer = setTimeout(() => {
      state.ui = { ...state.ui, copy: state.ui.copy?.result === "ok" ? null : state.ui.copy };
      state.sui = { ...state.sui, copy: state.sui.copy === "ok" ? null : state.sui.copy, eventCopy: state.sui.eventCopy?.result === "ok" ? null : state.sui.eventCopy };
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
    renderTopbar(topbarEl, topbar, state.lang, actions, state.theme, state.menu);
    if (tabbarEl !== null) renderTabbar(tabbarEl, state.ps.page, state.lang, actions);
    const body = buildMain({ net: state.net, page: state.ps.page, project: state.ps.project, visit, nowMs });
    const loadingNow = body.page === "message" && body.kind === "loading";
    const wasLoading = state.mainLoading === true;
    let open = null;
    if (body.page === "hist") {
      const vm = workersPage(body, state.ps, state.ui.startingOpen);
      state.sequence = vm.sequence;
      renderWorkersPage(mainEl, vm, state.lang, actions, state.ui.dd);
      open = vm.open;
    } else {
      state.sequence = [];
      if (body.page === "now") {
        renderMain(mainEl, nowPage(body, state.ps.project), state.lang, { ...state.ui, run: state.ps.run }, actions);
      } else if (body.page === "map") {
        renderMain(mainEl, mapPage(body), state.lang, { ...state.ui, run: state.ps.run, pzOpen: state.pzOpen }, actions);
      } else {
        renderMain(mainEl, body, state.lang, state.ui, actions);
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
    renderSidebar(sidebarEl, sidebar, state.lang, state.sui, wanted, images.view(), actions, activityView);
    // The re-judge reads the scroll AFTER the tab's content is attached (the redraw above may have
    // replaced it, and a shrunken list clamps the scroll): the column's scroll position is the truth now.
    if (showing && state.activityLeftByTab && activity.get().runId === sidebar.runId && activity.get().phase === "ready") {
      state.activityLeftByTab = false;
      state.autoOlder = 0;
      // The mark follows the scroll position at once, not one poll later.
      const moved = followingAt(sidebarEl.scrollTop) ? activity.follow() : activity.pause("scroll");
      if (moved) renderSidebar(sidebarEl, sidebar, state.lang, state.sui, wanted, images.view(), actions, buildActivityView(activity.get()));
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
  }

  // ----- polling: one round at a time, every POLL_MS -----
  let timer = null;
  let polling = false;
  let pollAgain = false;

  function schedule(delayMs) {
    clearTimeout(timer);
    timer = setTimeout(poll, delayMs);
  }

  function pollSoon() {
    if (currentKey() === null) return;
    if (polling) pollAgain = true;
    else schedule(0);
  }

  async function poll() {
    if (currentKey() === null || polling) return;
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
      // 6: every request reads the shared key at send time (another tab may have replaced it since the
      // last cycle). A null key mid-cycle means a 401 cleared it: drop the retained data and show the
      // "open this page from the dashboard link" prompt — never draw data that can no longer be read.
      const results = await Promise.all(paths.map((path) => authed(path)));
      if (currentKey() === null) {
        state.net = { ...INITIAL_NET, problem: "noToken" };
        render();
        return;
      }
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
    /** Batch 270: the band's "N unresolved" — this project's unresolved failures in History (the expired filter). */
    openUnresolved(slug) {
      writeState({ ...emptyPageState("hist"), page: "hist", project: slug, status: "expired" });
    },
    toggleCardFold(foldKey) {
      state.ui = { ...state.ui, folds: { ...state.ui.folds, [foldKey]: !(state.ui.folds?.[foldKey] === true) } };
      render();
    },
    /** "Waiting for the Lead" / "Being handled" show their first five tasks; this opens / folds the rest (kept while the page stays). */
    toggleMore(section) {
      state.ui = { ...state.ui, moreOpen: { ...state.ui.moreOpen, [section]: !(state.ui.moreOpen?.[section] === true) } };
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
  };

  /** The fragment changed (a link, back / forward, a control that wrote it): take it over and draw. */
  function applyLocation() {
    const next = parseHash(window.location.hash);
    const keys = ["page", "project", "run", "lane", "type", "status", "health", "q"];
    const changed = keys.some((key) => next[key] !== state.ps[key]);
    if (changed) {
      const pageChanged = next.page !== state.ps.page;
      const projectChanged = next.project !== state.ps.project;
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
      if (pageChanged || projectChanged) pollSoon();
    }
  }

  // The open column: Esc closes it (every page), the arrow keys walk the History list (the sequence
  // it drew), a click on the empty History page closes it.
  document.addEventListener("keydown", (event) => {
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

  // The dials recount once a minute (Owner 240e: no seconds on screen, so no per-second redraw); the interval
  // never holds the process open (a browser tab dies with the page, and a test process must be able to exit).
  if (typeof setInterval === "function") {
    const ticker = setInterval(tickDials, 60_000);
    if (ticker !== null && typeof ticker === "object" && typeof ticker.unref === "function") ticker.unref();
  }
}

boot();
