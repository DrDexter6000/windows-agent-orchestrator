// src/owner-dashboard/v2/views.js
//
// Draws the v2 view models (model.js) into the page. This is the only module with
// DOM code besides app.js.
//
// TEXT SAFETY: nodes are built with createElement + textContent / createTextNode
// and listeners are attached with addEventListener. Nothing here parses markup,
// and nothing here reaches into worker text: whatever the server sent is shown
// as plain text, verbatim.
//
// Re-drawing: each region (top bar, page body) remembers a signature of what it
// drew (view model + language + UI state). When a poll brings nothing new the
// DOM is left alone, so a text selection, a scroll position or a focused button
// survives. When it does change, the focused button is found again by its
// data-fk key and focused again.

import { PAGES } from "./model.js";
import { formatAgo, formatDialText, formatDuration, formatWhen, t, tn } from "./i18n.js";

// ===== DOM helpers =====

/**
 * Build one element. props: class, text, on ({event: handler}); null / undefined /
 * false props are skipped; everything else is set as an attribute.
 */
export function h(tag, props, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name === "class") node.className = value;
    else if (name === "text") node.textContent = value;
    else if (name === "on") {
      for (const [event, handler] of Object.entries(value)) node.addEventListener(event, handler);
    } else node.setAttribute(name, value === true ? "" : String(value));
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === "string" ? document.createTextNode(child) : child);
  }
  return node;
}

/**
 * A status square: an 8px block colored by `tone` (run | warn | bad | ok | idle | unknown), with the
 * state named in words as its accessible label — meaning never rests on color alone.
 */
// The squares' classes are a constant table, so the literal-class guard sees every name the views write.
export const SYM_CLASS = Object.freeze({ run: "sym-run", warn: "sym-warn", bad: "sym-bad", ok: "sym-ok", idle: "sym-idle", unknown: "sym-unknown" });
export const symbol = (tone, label) => h("span", { class: tone === null ? "sym" : `sym ${SYM_CLASS[tone] ?? "sym-unknown"}`, role: "img", "aria-label": label ?? "" });
/**
 * The same square when the words beside it already say what it means (a marker, a flag, a card's
 * line, a section count): silent to the screen reader, which would otherwise read the same words twice.
 */
export const silentSquare = (tone) => h("span", { class: tone === null ? "sym" : `sym ${SYM_CLASS[tone] ?? "sym-unknown"}`, "aria-hidden": "true" });
export const chevron = (open) => h("span", { class: open ? "chev chev-open" : "chev", "aria-hidden": "true" });

/** Add one class name to a node (the fake DOMs of the tests have plain className strings, as do real nodes). */
function addClass(node, name) {
  const classes = new Set(String(node.className ?? "").split(/\s+/).filter(Boolean));
  classes.add(name);
  node.className = [...classes].join(" ");
}

/**
 * The 300 ms "content appeared" fade: applied once, to the children a region drew when it stopped showing
 * its first-load skeleton. A quiet poll does not call it (mount leaves the DOM alone).
 */
export function addContentIn(root) {
  for (const child of root.children ?? []) {
    if (child !== null && typeof child === "object" && child.nodeType === 1) addClass(child, "content-in");
  }
}

const signatures = new WeakMap();

/**
 * Forget a region's last signature. The caller replaced the region's children outside mount() (the
 * Activity tab has its own stable frame); the next mount() must redraw instead of trusting the old value.
 */
export function invalidateRegion(root) {
  signatures.delete(root);
}

function focusedKey(root) {
  const active = document.activeElement;
  if (active === null || active === undefined || !root.contains(active)) return null;
  return active.getAttribute("data-fk");
}

function restoreFocus(root, key) {
  if (key === null) return;
  for (const node of root.querySelectorAll("[data-fk]")) {
    if (node.getAttribute("data-fk") === key) {
      node.focus({ preventScroll: true });
      return;
    }
  }
}

/**
 * The id of the reference text (the code element carrying data-ref) the Owner has selected
 * inside `root` — what the Copy ref fallback leaves selected — else null.
 */
function selectedRefId(root) {
  const selection = typeof window !== "undefined" && typeof window.getSelection === "function" ? window.getSelection() : null;
  if (selection === null || selection === undefined || selection.rangeCount === 0 || selection.isCollapsed) return null;
  if (!root.contains(selection.anchorNode)) return null;
  for (let node = selection.anchorNode; node !== null && node !== undefined && node !== root; node = node.parentNode) {
    const id = typeof node.getAttribute === "function" ? node.getAttribute("data-ref") : null;
    if (id !== null) return id;
  }
  return null;
}

/**
 * Replace the region's content unless it already shows exactly this. Returns true
 * when it redrew. `build` may return nested arrays and empty slots (null / false):
 * they are flattened away here, so the DOM only ever receives real nodes. A redraw keeps
 * the focused button (by its data-fk key) and a selected reference text (by its data-ref id).
 */
export function mount(root, signature, build) {
  if (signatures.get(root) === signature) return false;
  const key = focusedKey(root);
  const selectedRef = selectedRefId(root);
  root.replaceChildren(...build().flat(Infinity).filter((node) => node !== null && node !== undefined && node !== false));
  signatures.set(root, signature);
  restoreFocus(root, key);
  if (selectedRef !== null) selectRefText(root, selectedRef);
  return true;
}

// ===== top bar (thin — brand, freshness, the ⋯ menu) =====

/** The freshness words of the thin bar: Live while fresh, Polling while nothing is loaded, Offline when stale. */
function freshnessLabel(freshness, lang) {
  if (freshness.kind === "polling") return t(lang, "top.live");
  if (freshness.kind === "loading") return t(lang, "top.polling");
  if (freshness.kind === "stale") {
    return freshness.sinceMs === null ? t(lang, "top.offNoTime") : t(lang, "top.off", { time: formatWhen(freshness.sinceMs) });
  }
  return "";
}

function langButton(code, label, lang, actions) {
  return h("button", {
    type: "button",
    class: "menu-item lang-btn",
    "aria-pressed": lang === code ? "true" : "false",
    "data-fk": `lang:${code}`,
    on: { click: () => actions.setLang(code) },
    text: label,
  });
}

/** The theme switch: its words say what the click does (switch to light while dark, and back). */
function themeButton(theme, lang, actions) {
  return h("button", {
    type: "button",
    class: "menu-item theme-btn",
    "data-fk": "theme",
    on: { click: () => actions.setTheme(theme === "dark" ? "light" : "dark") },
    text: t(lang, theme === "dark" ? "theme.toLight" : "theme.toDark"),
  });
}

function topbarNodes(vm, lang, actions, theme, menuOpen) {
  const menu = menuOpen === true
    ? h(
      "div",
      { class: "menu" },
      h("span", { class: "menu-lab", text: t(lang, "lang.label") }),
      langButton("en", "EN", lang, actions),
      langButton("zh", "中", lang, actions),
      h("span", { class: "menu-lab", text: t(lang, "menu.theme") }),
      themeButton(theme, lang, actions),
    )
    : null;
  return [
    h(
      "div",
      { class: "top" },
      h("span", { class: "brand" }, h("span", { text: "WAO" }), h("small", { class: "brand-sub", text: t(lang, "top.brandSub") })),
      h("span", { class: `fresh fresh-${vm.freshness.kind}`, role: "status", text: freshnessLabel(vm.freshness, lang) }),
      h("button", {
        type: "button",
        class: "icon-btn menu-btn",
        "aria-label": t(lang, "top.menu"),
        "aria-expanded": menuOpen === true ? "true" : "false",
        "data-fk": "menu",
        on: { click: () => actions.toggleMenu(!(menuOpen === true)) },
        text: "⋯",
      }),
    ),
    menu,
  ];
}

/**
 * Draw the thin top bar. `theme` and `menuOpen` take part in the signature, so a switch or the
 * ⋯ toggling redraws. The language and theme switches live in the menu.
 */
export function renderTopbar(root, vm, lang, actions, theme = "dark", menuOpen = false) {
  return mount(root, JSON.stringify([vm, lang, theme, menuOpen === true]), () => topbarNodes(vm, lang, actions, theme, menuOpen));
}

// ===== the tab bar / rail (batch 235a) =====

function tabbarNodes(page, lang, actions) {
  return [
    PAGES.map((name) => h("button", {
      type: "button",
      class: "tab",
      "aria-current": page === name ? "page" : null,
      "data-tab": name,
      "data-fk": `tab:${name}`,
      on: { click: () => actions.navigate(name) },
    }, h("em", { text: String(PAGES.indexOf(name) + 1).padStart(2, "0") }), h("span", { text: t(lang, `nav.${name}`) }))),
  ];
}

/** Draw the bottom tab bar (narrow) or the left rail (wide); the sliding block is positioned by CSS alone. */
export function renderTabbar(root, page, lang, actions) {
  return mount(root, JSON.stringify([page, lang]), () => tabbarNodes(page, lang, actions));
}

// ===== shared pieces =====

/** The page's name for screen readers, then the 12px of air under the top bar (no visible page title). */
const pageTitle = (lang, page) => [h("h1", { class: "sr-only", text: t(lang, `nav.${page}`) }), h("div", { class: "page-gap", "aria-hidden": "true" })];

// ===== the Now page =====

/**
 * The sentence a "copy for the Lead" button copies — on a waiting card and in the detail alike: one plain
 * ask, then the run reference. The words follow the language; the reference is identical in both.
 * `kind` is the attention item's kind (null: nothing waits on the run, it is a plain "look at").
 */
export function askQuote({ kind, name, ref }, lang) {
  const key = kind !== null && kind !== undefined && Object.hasOwn(QUOTE_KEYS, kind) ? QUOTE_KEYS[kind] : "need.quote.look";
  return `${t(lang, key, { name })} ${ref}`;
}

/** The sentence a waiting card's copy button copies: the item's own ask with its reference at the end. */
export function needQuote(item, lang) {
  return askQuote({ kind: item.kind, name: item.headline ?? kindLabel(item.kind, lang), ref: item.ref }, lang);
}

/** The human sentence only — what the copy box SHOWS; the reference rides in the copied text. */
export function needSentence(item, lang) {
  const quote = needQuote(item, lang);
  return quote.slice(0, quote.length - item.ref.length - 1);
}

/** The words of the sentence per kind (a constant table, so the guard sees every key the views write). */
const QUOTE_KEYS = Object.freeze({
  consult_split: "need.quote.consult_split",
  verification_failed: "need.quote.verification_failed",
  verification_unavailable: "need.quote.verification_unavailable",
  delivery_ambiguous: "need.quote.delivery_ambiguous",
  awaiting_decision: "need.quote.awaiting_decision",
  quota_exhausted: "need.quote.quota_exhausted",
  failed: "need.quote.failed",
  silent: "need.quote.silent",
  process_only: "need.quote.process_only",
  rate_limited: "need.quote.rate_limited",
});

/**
 * A timer span: the words (with their prefix) once, the epoch in data-dial — the app's ticker keeps the text
 * current. kind: run (已运行) | wait (已等) | oldest (最久已等); `extra` is one more class (the card's time cell).
 */
export function dialNode(kind, sinceMs, lang, extra = "") {
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return null;
  const elapsed = Math.max(0, Date.now() - sinceMs);
  return h("span", {
    class: extra === "" ? "dur mono" : `${extra} dur mono`,
    "data-dial": String(sinceMs),
    "data-dialkind": kind,
  }, t(lang, `dial.${kind}`, { d: formatDialText(lang, elapsed) }));
}

/** The stage track's own word: the current stage, or how the run died (also the track's aria-label). */
function trackLabel(track, lang) {
  if (track.current !== null) return { word: t(lang, `st.now.${track.current}`), tone: track.current === "decide" ? "warn" : "" };
  if (track.dead === "failed") return { word: t(lang, "st.dead.failed"), tone: "bad" };
  if (track.dead === "stopped") return { word: t(lang, "st.dead.stopped"), tone: "" };
  // Decided / otherwise finished: name the deepest stage the facts reached.
  const reached = [...track.cells].reverse().find((cell) => cell.mark === "done");
  return { word: t(lang, `st.${reached?.id ?? "work"}`), tone: "" };
}

const MARK_CLASS = Object.freeze({ done: "sym-mark-done", current: "sym-mark-current", future: "sym-mark-future", unknown: "sym-mark-unknown", bad: "sym-mark-bad", ended: "sym-mark-ended" });

/** The words of a track cell (its aria-label names the stage and its mark). */
const TRACK_MARK_WORD = { done: "sb.mark.done", current: "sb.mark.current", future: "sb.mark.future", unknown: "sb.mark.unknown", bad: "sb.mark.bad", ended: "sb.mark.ended" };

/**
 * The five-cell stage track (spec §5): 12px squares joined by 2px lines, the past solid accent, the
 * current an accent outline with the soft frame, a problem solid bad, a stop solid faint, the
 * unobserved dashed. `big` shows every stage name larger (the detail); the card's own track names the
 * stages too, and its state word stands on the card's title row, not here.
 */
export function stageTrack(track, lang, big = false) {
  const stateWord = trackLabel(track, lang).word;
  const cells = [];
  track.cells.forEach((cell, index) => {
    if (index > 0) cells.push(h("span", { class: `link${["done", "bad", "ended"].includes(track.cells[index].mark) ? " link-done" : ""}`, "aria-hidden": "true" }));
    const word = t(lang, `st.${cell.id}`);
    cells.push(h(
      "span",
      { class: `st st-${cell.mark}`, "data-st": cell.id },
      h("span", { class: `sym ${MARK_CLASS[cell.mark] ?? MARK_CLASS.unknown}`, role: "img", "aria-label": `${word} · ${t(lang, TRACK_MARK_WORD[cell.mark])}` }),
      h("span", { class: "st-name", text: word }),
    ));
  });
  return h("div", { class: `stages${big ? " big" : " mini"}`, "aria-label": t(lang, "track.label", { state: stateWord }) }, cells);
}

/** A review's reviewers: outlined buttons, the AI's name in caps + the verdict in plain words, each its own tone. */
const SEAT_WORD = { PASS: "seat.pass", PASS_WITH_NOTES: "seat.notes", FIX_FIRST: "seat.fix" };
const SEAT_TONE = { PASS: "seat-pass", PASS_WITH_NOTES: "seat-notes", FIX_FIRST: "seat-fix" };

/**
 * A reviewer's verdict in plain words (PASS → 通过, …). No verdict is "还没答" — unless the reviewer is known to
 * have replied (`replied` true): then it answered without a verdict field, and the word says so.
 */
export function seatWordOf(q1, lang, replied = null) {
  if (q1 !== null && q1 !== undefined && Object.hasOwn(SEAT_WORD, q1)) return t(lang, SEAT_WORD[q1]);
  return t(lang, replied === true ? "sb.d.noVerdict" : "seat.wait");
}

/**
 * Every reviewer is a button of its own: a click opens THAT reviewer's run (the card around them still opens
 * the first one). A chip without a run to open is plain text.
 */
export function seatsNode(chips, lang, actions) {
  return h("div", { class: "seats" }, chips.map((chip) => {
    const known = chip.q1 !== null && chip.q1 !== undefined && Object.hasOwn(SEAT_WORD, chip.q1);
    const tone = `seat${known ? ` ${SEAT_TONE[chip.q1]}` : " seat-wait"}`;
    const body = [h("span", { class: "lab", text: chip.lane ?? chip.runId ?? "" }), h("span", { text: seatWordOf(chip.q1, lang) })];
    if (typeof chip.runId !== "string") return h("span", { class: tone }, body);
    return h("button", { type: "button", class: tone, "data-fk": `seat:${chip.runId}`, on: { click: () => actions.openRun(chip.runId) } }, body);
  }));
}

/** One numbered section header: 01 正在干 3, with an optional right-hand note (the oldest wait). */
function secNode(no, name, count, side = null) {
  return h(
    "h2",
    { class: "sec" },
    h("em", { text: no }),
    h("b", { text: name }),
    count === null ? null : h("span", { class: "sec-n mono", text: String(count) }),
    side,
  );
}

/** A fold ("细节" / "复制给主控 · 细节"): closed by default, the content only the facts that exist. */
function foldNode(foldKey, open, label, content, actions) {
  return h(
    "div",
    { class: `acc${open ? " acc-open" : ""}` },
    h("button", {
      type: "button",
      class: "acc-h",
      "aria-expanded": open ? "true" : "false",
      "data-fk": `acc:${foldKey}`,
      on: { click: () => actions.toggleCardFold(foldKey) },
    }, h("span", { text: label }), h("span", { class: "chev", "aria-hidden": "true" })),
    h("div", { class: "acc-b" }, h("div", {}, content)),
  );
}

const kvRow = (label, ...value) => [h("dt", { text: label }), h("dd", {}, ...value)];

/** The status word at the right of a card's title row, in the tone the run's own status has. */
const STT_CLASS = Object.freeze({ run: "stt tone-accent", warn: "stt tone-warn", bad: "stt tone-bad", "": "stt" });
const sttNode = (word, tone) => h("span", { class: STT_CLASS[tone] ?? "stt", text: word });
const sttToneOf = (tone) => (tone === "run" || tone === "warn" || tone === "bad" ? tone : "");

/** A running card's status word (the prototype's sttOf): its stage, how long it has been quiet, how many reviewers answered. */
function entryStatus(entry, lang) {
  const face = faceOf(entry);
  const tone = sttToneOf(face.tone);
  if (entry.kind === "group") return { word: t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal }), tone };
  const card = entry.card;
  const quiet = card.mark === "health.silent" || card.mark === "kind.silent";
  if (quiet && card.quietMs !== null) return { word: t(lang, "say.quiet", { d: formatDuration(lang, card.quietMs) }), tone };
  if (card.mark === "health.process_only" || card.mark === "kind.process_only") return { word: t(lang, card.mark), tone };
  const current = entry.track?.current ?? null;
  return { word: current === null ? faceWord(face, lang) : t(lang, `st.now.${current}`), tone };
}

/** The details fold of a run: AI / project / start / delivered commit / reference — only the facts that exist. */
function runDetailRows(card, lane, startedMs, runId, lang) {
  const kv = [];
  if (card?.projectName !== null && card?.projectName !== undefined) kv.push(...kvRow(t(lang, "at.d.project"), card.projectName));
  if (lane !== null && lane !== undefined && lane !== "") kv.push(...kvRow(t(lang, "wk.filter.lane"), h("span", { class: "mono", text: lane })));
  if (startedMs !== null && startedMs !== undefined) kv.push(...kvRow(t(lang, "card.started"), formatWhen(startedMs)));
  if (card?.delivery?.commit !== null && card?.delivery?.commit !== undefined && card?.delivery?.commit !== false) kv.push(...kvRow(t(lang, "card.commit"), h("span", { class: "mono", text: card.delivery.commit })));
  kv.push(...kvRow(t(lang, "at.d.ref"), h("span", { class: "mono", text: runId })));
  return h("dl", { class: "kv" }, kv);
}

/**
 * A run card of the Now page, two rows: row 0 the gold band (the AI's name, the timer), row 1 the square,
 * the task name and the status word; then the track (or the reviewers, each a button) and the details fold.
 */
function runCardNode(entry, lang, ui, actions) {
  const card = entry.kind === "card" ? entry.card : null;
  const isGroup = entry.kind === "group";
  const runId = card !== null ? card.runId : entry.cards[0].runId;
  const foldKey = `card:${runId}`;
  const open = ui.folds?.[foldKey] === true;
  const title = card !== null ? card.title : entry.title;
  const face = faceOf(entry);
  const lane = isGroup ? tn(lang, "card.review", entry.seatsTotal) : card.lane ?? "";
  const status = entryStatus(entry, lang);
  const top = [
    h("div", { class: "r0" }, h("span", { class: "lane", title: lane, text: lane }), dialNode("run", entry.sinceMs, lang, "tm")),
    h("div", { class: "r1" }, symbol(face.tone, faceWord(face, lang)), h("span", { class: "card-title", title, text: title }), sttNode(status.word, status.tone)),
  ];
  const detail = runDetailRows(card, isGroup ? null : card.lane, entry.sinceMs, runId, lang);
  return h(
    "article",
    { class: `card${ui.run === runId ? " card-open" : ""}` },
    h(
      "button",
      { type: "button", class: "card-main", "data-fk": `card:${runId}`, on: { click: () => actions.openRun(runId) } },
      top,
      isGroup || entry.track === null ? null : stageTrack(entry.track, lang),
    ),
    isGroup ? seatsNode(entry.cards.map((seat) => ({ runId: seat.runId, lane: seat.lane, q1: seat.q1 })), lang, actions) : null,
    foldNode(foldKey, open, t(lang, "card.detail"), detail, actions),
  );
}

/** A starting run: the same card at dispatch (its track's first cell is the current one). */
function startingCardNode(card, lang, ui, actions) {
  const entry = { kind: "card", card, sinceMs: card.startedMs, track: card.track };
  return runCardNode(entry, lang, ui, actions);
}

/** A finished run as a compact row (the unsettled delivery first — the list's own order). */
function recentRowNode(entry, lang, actions) {
  const card = entry.kind === "card" ? entry.card : null;
  const runId = card !== null ? card.runId : entry.cards[0].runId;
  const title = card !== null ? card.title : entry.title;
  const face = faceOf(entry);
  const word = card !== null ? endedWordsOf(card, lang) : groupVoiceOf(entry, lang);
  const lane = card?.lane ?? entry.cards[0].lane;
  const sub = [lane, word].filter((part) => part !== null && part !== undefined && part !== "").join(" · ");
  return h(
    "button",
    { type: "button", class: "row", "data-fk": `row:${runId}`, on: { click: () => actions.openRun(runId) } },
    symbol(face.tone, faceWord(face, lang)),
    h("span", { class: "row-title", text: title }),
    h("span", { class: "row-sub", text: sub }),
  );
}

// ----- the waiting list ("等主控处理"): what the old Need-you section held, as cards -----

/** The status word of a waiting item (the prototype's sttOf for decide / split / failed). */
const WAIT_STT = Object.freeze({
  consult_split: "stt.split", awaiting_decision: "stt.delivered", verification_failed: "stt.delivered",
  verification_unavailable: "stt.delivered", delivery_ambiguous: "stt.delivered", failed: "stt.failed",
});

function waitStatus(item, lang) {
  const tone = sttToneOf(item.face.tone);
  if (Object.hasOwn(WAIT_STT, item.kind)) return { word: t(lang, WAIT_STT[item.kind]), tone };
  if (item.kind === "silent" && item.durationMs !== null) return { word: t(lang, "say.quiet", { d: formatDuration(lang, item.durationMs) }), tone };
  return { word: kindLabel(item.kind, lang), tone };
}

/** The one sentence under a waiting card's two rows: what it is waiting for. */
function waitWhy(item, lang) {
  if (item.kind === "consult_split") return t(lang, "say.split");
  if (item.kind === "quota_exhausted") return t(lang, "say.quota");
  if (item.kind === "awaiting_decision" || item.kind === "verification_failed") {
    const verifyMark = item.track?.cells.find((cell) => cell.id === "verify")?.mark ?? "unknown";
    const state = verifyMark === "done" ? t(lang, "wk.verify.passed") : verifyMark === "bad" ? t(lang, "wk.verify.failed") : verifyMark === "current" ? t(lang, "wk.verify.pending") : t(lang, "at.unknown");
    return t(lang, "say.wait", { state });
  }
  return t(lang, "say.anomaly", { kind: kindLabel(item.kind, lang) });
}

/** A waiting item as a card: two rows and a reason; the copy line and the details are ONE fold, closed. */
function waitCardNode(item, lang, ui, actions) {
  const foldKey = `need:${item.id}`;
  const open = ui.folds?.[foldKey] === true;
  const quote = needQuote(item, lang);
  const runId = item.workers[0]?.runId ?? null;
  const lane = item.kind === "consult_split" ? tn(lang, "card.review", item.seatChips.length) : item.workers[0]?.lane ?? item.laneKey ?? "";
  const title = item.headline ?? kindLabel(item.kind, lang);
  const status = waitStatus(item, lang);
  const copy = ui.copy !== null && ui.copy?.id === item.id ? ui.copy.result : null;
  const face = item.face;
  const rows = [
    h("div", { class: "r0" }, h("span", { class: "lane", title: lane, text: lane }), dialNode("wait", item.sinceMs, lang, "tm")),
    h("div", { class: "r1" }, symbol(face.tone, faceWord(face, lang)), h("span", { class: "card-title", title, text: title }), sttNode(status.word, status.tone)),
    h("div", { class: "why", text: waitWhy(item, lang) }),
  ];
  const kv = [];
  if (item.projects.length > 0) kv.push(...kvRow(t(lang, "at.d.project"), item.projects.map((project) => project.name).join(", ")));
  if (lane !== "") kv.push(...kvRow(t(lang, "wk.filter.lane"), h("span", { class: "mono", text: lane })));
  if (item.sinceMs !== null) kv.push(...kvRow(t(lang, "card.started"), formatWhen(item.sinceMs)));
  if (item.commit !== undefined && item.commit !== null) kv.push(...kvRow(t(lang, "card.commit"), h("span", { class: "mono", text: item.commit })));
  kv.push(...kvRow(t(lang, "at.d.ref"), h("code", { class: "ref mono", "data-ref": item.id, text: item.ref })));
  const copybox = h(
    "div",
    { class: "copybox" },
    h("div", { class: "q" }, h("span", { class: "copy-say", text: needSentence(item, lang) }), h("small", { class: "copy-hint", text: t(lang, "need.copyHint") })),
    h("button", { type: "button", class: "btn", "data-fk": `copy:${item.id}`, on: { click: () => actions.copyRef(item, quote) }, text: t(lang, copy === "ok" ? "at.copied" : "at.copy") }),
    copy === "fail" ? h("span", { class: "copy-status", role: "status", text: t(lang, "at.copyFailed") }) : null,
  );
  return h(
    "article",
    { class: `wcard${runId !== null && ui.run === runId ? " card-open" : ""}` },
    runId === null
      ? h("div", { class: "main" }, rows)
      : h("button", { type: "button", class: "main", "data-fk": `need:${item.id}`, on: { click: () => actions.openRun(runId) } }, rows),
    foldNode(foldKey, open, t(lang, "card.copyDetail"), [copybox, h("dl", { class: "kv" }, kv)], actions),
  );
}

/** One lane of the lanes strip: name, its running squares, one note (N running / idle / why it is limited). */
function laneChipNode(lane, lang) {
  const occ = Array.from({ length: lane.running }, () => h("i", { "aria-hidden": "true" }));
  const note = lane.limit !== null
    ? { text: t(lang, lane.limit === "quota_exhausted" ? "lane.quota" : "lane.throttled", { time: formatWhen(lane.observedAtMs) }), warn: true }
    : lane.running > 0
      ? { text: t(lang, "lane.busy", { n: lane.running }), warn: false }
      : { text: t(lang, "lane.idle"), warn: false };
  return h("div", { class: `lanechip${note.warn ? " lanechip-limit" : ""}` },
    h("b", { text: lane.laneKey }),
    h("span", { class: "occ", "aria-hidden": "true" }, occ),
    h("small", { class: note.warn ? "tone-warn" : null, text: note.text }));
}

/** The waiting items older than 7 days: one fold at the head of the list (they are the longest waits). */
function legacyFold(items, lang, ui, actions) {
  if (items.length === 0) return null;
  const open = ui.legacyOpen?.wait === true;
  return h(
    "div",
    { class: "legacy" },
    h("button", { type: "button", class: "disclosure", "aria-expanded": open ? "true" : "false", "data-fk": "legacy:wait", on: { click: () => actions.toggleLegacy("wait") } }, chevron(open), h("span", { text: t(lang, "at.legacy", { n: items.length }) })),
    open ? h("div", { class: "legacy-rows" }, items.map((item) => waitCardNode(item, lang, ui, actions))) : null,
  );
}

function nowNodes(vm, lang, ui, actions) {
  const parts = [pageTitle(lang, "now")];
  if (vm.staleMsg !== null && vm.staleMsg !== undefined) parts.push(h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }));
  let no = 0;
  const nextNo = () => String(++no).padStart(2, "0");
  // 01 正在干: the unfinished runs (a review's reviewers one card).
  if (vm.active.entries.length > 0 || vm.starting.count > 0) {
    parts.push(secNode(nextNo(), t(lang, "wk.running"), vm.active.entries.length + vm.starting.count));
    parts.push(h("div", { class: "cards" }, [
      ...vm.active.entries.map((entry) => runCardNode(entry, lang, ui, actions)),
      ...vm.starting.cards.map((card) => startingCardNode(card, lang, ui, actions)),
    ]));
  }
  // 02 等主控处理: what the old Need-you section held — the longest wait first, the oldest on the section line.
  if (vm.wait.total > 0) {
    parts.push(secNode(nextNo(), t(lang, "now.wait"), vm.wait.total, dialNode("oldest", vm.wait.sinceMs, lang, "side")));
    parts.push(legacyFold(vm.wait.legacy, lang, ui, actions));
    parts.push(h("div", { class: "cards" }, vm.wait.items.map((item) => waitCardNode(item, lang, ui, actions))));
  }
  // 03 刚结束: compact rows — the list's own order, the first eight, the rest on the History page.
  const RECENT_MAX = 8;
  if (vm.recent.entries.length > 0) {
    parts.push(secNode(nextNo(), t(lang, "wk.finished"), null));
    parts.push(h("div", { class: "rows" }, vm.recent.entries.slice(0, RECENT_MAX).map((entry) => recentRowNode(entry, lang, actions))));
    const rest = vm.recent.entries.length - RECENT_MAX;
    if (rest > 0) {
      parts.push(h(
        "button",
        { type: "button", class: "row-more", "data-fk": "recent-more", on: { click: () => actions.navigate("hist", true) } },
        h("span", { text: t(lang, "recent.more", { n: rest }) }),
        h("span", { class: "row-more-go", "aria-hidden": "true", text: "›" }),
      ));
    }
  }
  // 04 车道.
  if (vm.lanes.length > 0) {
    parts.push(secNode(nextNo(), t(lang, "ov.lanes"), null));
    parts.push(h("div", { class: "lanes" }, vm.lanes.map((lane) => laneChipNode(lane, lang))));
  }
  if (no === 0) parts.push(h("p", { class: "empty", text: t(lang, "wk.empty.none") }));
  return parts;
}

// ===== the Map page (batch 235b): projects → runs, after the Owner's prototype =====

/** A status' words (i18n keys, model.runStatusOf.voice) in one language, joined with " · ". */
const voiceWords = (voice, lang) => voice.map((key) => t(lang, key)).join(" · ");

/**
 * The square's word for the screen reader: a run's status mark, or — for a merged review — the word
 * plural over its seats ("2 seats failed"). Both come from model.js (runStatusOf / groupStatusOf).
 */
export const faceWord = (face, lang) => (face.n === undefined ? t(lang, face.mark) : tn(lang, face.mark, face.n));

/** The square (tone + word) of a list entry: a solo card carries its own, a merged review its group status. */
export const faceOf = (entry) => (entry.kind === "group" ? entry.face : entry.card);

/** The one status voice for an ended run everywhere (map / history / now): the status' own words, plus how long ago when it ended plainly. */
export function endedWordsOf(card, lang) {
  const words = voiceWords(card.voice, lang);
  return card.ago && card.endedAgoMs !== null ? `${words} · ${formatAgo(lang, card.endedAgoMs)}` : words;
}

/**
 * The one row voice for ANY run (going or ended), read by the Now card, the map and the history rows alike:
 * the words of the run's status first — always, the same ones the open panel's top says — then, as a supplement,
 * what the run did lately (a running one: when it was last active; a quiet one: for how long). The panel keeps
 * the same rule: the status words on top, "last active" in its sub line.
 */
export function rowVoiceOf(card, lang) {
  if (card.outcome !== null) return endedWordsOf(card, lang);
  const words = voiceWords(card.voice, lang);
  const lately = latelyOf(card, lang);
  return lately === null ? words : `${words} · ${lately}`;
}

function latelyOf(card, lang) {
  if (card.tone === "run") return card.progressAgoMs === null ? t(lang, "say.none") : t(lang, "say.active", { ago: formatAgo(lang, card.progressAgoMs) });
  if ((card.mark === "health.silent" || card.mark === "kind.silent") && card.quietMs !== null) return t(lang, "say.quiet", { d: formatDuration(lang, card.quietMs) });
  return null;
}

/** The review group's words: the seats' count, then — only when every seat is in — the group's outcome. */
export function groupVoiceOf(entry, lang) {
  const seats = t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal });
  const parts = [seats];
  // 席位级别的事实一行说完：失败的审查人数、等主控处理的审查人数，各自成词——整组从不替审查人说"等主控处理"。
  if (entry.seatFailedCount > 0) parts.push(tn(lang, "wk.seatFailed", entry.seatFailedCount));
  if (entry.seatDecideCount > 0) parts.push(tn(lang, "wk.seatNeeds", entry.seatDecideCount));
  if (entry.finished === true && entry.seatFailedCount === 0 && entry.seatDecideCount === 0) parts.push(t(lang, "wk.out.completed"));
  return parts.join(" · ");
}

/** The one sentence a map row says beside the lane: going runs their activity, ended ones their outcome. */
const mapWords = (entry, lang) => (entry.kind === "group" ? groupVoiceOf(entry, lang) : rowVoiceOf(entry.card, lang));

/** One seat line under an expanded review row: its own square, title and verdict. */
function mapSeatRow(card, lang, actions) {
  const word = seatWordOf(card.q1, lang);
  return h(
    "button",
    { type: "button", class: "rn rn-seat", "data-fk": `rn:${card.runId}`, on: { click: () => actions.openRun(card.runId) } },
    symbol(card.tone, faceWord(card, lang)),
    h("span", { class: "ttl", title: card.title, text: card.title }),
    h("span", { class: "sub", text: [card.lane ?? "", word].filter((part) => part !== "").join(" · ") }),
  );
}

/** One run row (or a merged review with its own expander). A click opens the run's detail. */
function mapRowNode(entry, lang, ui, actions) {
  const isGroup = entry.kind === "group";
  const runId = isGroup ? entry.cards[0].runId : entry.card.runId;
  const title = isGroup ? entry.title : entry.card.title;
  const status = faceOf(entry);
  const face = symbol(status.tone, faceWord(status, lang));
  const lane = isGroup ? entry.cards[0].lane : entry.card.lane;
  const body = h("span", { class: "ttl", title, text: title });
  const sub = h("span", { class: "sub", text: [lane ?? "", mapWords(entry, lang)].filter((part) => part !== "").join(" · ") });
  const open = ui.run === runId;
  if (!isGroup) {
    return h("button", { type: "button", class: open ? "rn rn-open" : "rn", "aria-pressed": open ? "true" : "false", "data-fk": `rn:${runId}`, on: { click: () => actions.openRun(runId) } }, face, body, sub);
  }
  const seatsOpen = ui.folds?.[`map:${entry.groupId}`] === true;
  return h(
    "div",
    { class: "rn-group" },
    h(
      "div",
      { class: "rn" },
      h("button", { type: "button", class: open ? "rn-main rn-open" : "rn-main", "aria-pressed": open ? "true" : "false", "data-fk": `rn:${runId}`, on: { click: () => actions.openRun(runId) } }, face, body, sub),
      h("button", {
        type: "button",
        class: "rn-x",
        "aria-expanded": seatsOpen ? "true" : "false",
        "aria-label": t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal }),
        "data-fk": `rn-x:${entry.groupId}`,
        on: { click: () => actions.toggleCardFold(`map:${entry.groupId}`) },
      }, chevron(seatsOpen)),
    ),
    seatsOpen ? h("div", { class: "rn-seats" }, entry.cards.map((seat) => mapSeatRow(seat, lang, actions))) : null,
  );
}

/** One project block: the head (name · N runs), the progress squares, then the run rows. */
function mapProjectNode(project, lang, ui, actions) {
  return h(
    "section",
    { class: "proj" },
    h("div", { class: "ph" }, h("b", { text: project.name }), h("span", { class: "lab", text: tn(lang, "map.runs", project.runCount) })),
    project.prog.length > 0 ? h("div", { class: "prog" }, project.prog.map((square) => silentSquare(square.tone))) : null,
    project.entries.length > 0 ? h("div", { class: "runs" }, project.entries.map((entry) => mapRowNode(entry, lang, ui, actions))) : null,
    project.entries.length === 0 ? h("p", { class: "idle-note", text: t(lang, "map.none") }) : null,
  );
}

function mapNodes(vm, lang, ui, actions) {
  return [
    pageTitle(lang, "map"),
    vm.staleMsg !== null && vm.staleMsg !== undefined ? h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }) : null,
    vm.truncated ? h("p", { class: "note", text: t(lang, "ov.truncated") }) : null,
    vm.projects.length === 0 ? h("p", { class: "empty", text: t(lang, "ov.empty") }) : null,
    vm.projects.map((project) => mapProjectNode(project, lang, ui, actions)),
    vm.emptyProjects > 0 ? h("p", { class: "map-empty", text: t(lang, "map.emptyProjects", { n: vm.emptyProjects }) }) : null,
  ];
}

const KIND_KEYS = new Set([
  "consult_split", "verification_failed", "verification_unavailable", "delivery_ambiguous", "awaiting_decision",
  "quota_exhausted", "failed", "silent", "process_only", "rate_limited",
]);

const kindLabel = (kind, lang) => t(lang, KIND_KEYS.has(kind) ? `kind.${kind}` : "kind.other");

// ===== page body =====

function messageNodes(vm, lang) {
  return [
    // The first load shows same-shaped placeholder blocks (150 ms in, a 160 px band sweeping every 900 ms)
    // under the status text; the data itself replaces them and fades in over 300 ms (addContentIn).
    vm.kind === "loading" ? skeletonNodes() : null,
    h("p", { class: "message", role: "status", text: t(lang, `state.${vm.kind}`) }),
  ];
}

/** Same-shaped grey blocks for the first load; the sweeping band is CSS only. */
export function skeletonNodes() {
  return h(
    "div",
    { class: "sk-set", "aria-hidden": "true" },
    h("div", { class: "sk sk-title" }),
    h("div", { class: "sk sk-line" }),
    h("div", { class: "sk sk-line sk-short" }),
    h("div", { class: "sk sk-block" }),
    h("div", { class: "sk sk-line" }),
    h("div", { class: "sk sk-line sk-short" }),
  );
}

export function renderMain(root, vm, lang, ui, actions) {
  if (vm.page === "now") {
    return mount(root, JSON.stringify([vm, lang, ui]), () => nowNodes(vm, lang, ui, actions));
  }
  return mount(root, JSON.stringify([vm, lang, ui]), () => {
    if (vm.page === "map") return mapNodes(vm, lang, ui, actions);
    return messageNodes(vm, lang);
  });
}

/**
 * Mark `root` as holding something other than a drawn page (the Workers page builds its own children), so
 * the next renderMain of a page it had drawn before cannot mistake the stale DOM for its own.
 */
export function claim(root, marker) {
  signatures.set(root, marker);
}

/** Put the focus on a worker card (the browser scrolls it into view); false when it is not drawn. */
export function focusCard(root, runId) {
  for (const node of root.querySelectorAll("[data-fk]")) {
    const key = node.getAttribute("data-fk");
    if (key === `card:${runId}` || key === `row:${runId}`) {
      node.focus();
      return true;
    }
  }
  return false;
}

/** Select the copied-reference text of an item (the fallback when the clipboard refuses). */
export function selectRefText(root, itemId) {
  for (const node of root.querySelectorAll("[data-ref]")) {
    if (node.getAttribute("data-ref") !== itemId) continue;
    const selection = window.getSelection();
    const range = document.createRange();
    range.selectNodeContents(node);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  }
  return false;
}

// ===== the floating scroll thumb =====

const THUMB_HIDE_MS = 1000;
/** Within this many pixels of a scroll box's right edge the thumb wakes up (wider, draggable). */
const THUMB_EDGE_PX = 14;

/**
 * A thin floating scroll thumb for one scroll box — the native scrollbar is hidden everywhere and takes no
 * room. The thumb sits on the page body at the box's right edge: shown (data-show) while the box scrolls and
 * faded 1 s after the last scroll; within 14px of the right edge it widens (data-hot: the CSS scales it from its
 * right edge, so it grows toward the page and nothing reflows) and can be dragged (data-drag). State is data-* attributes, the fade and the width are CSS transitions, the place is written
 * straight from the scroll event, and a drag sets scrollTop directly: no scripted motion.
 */
export function thinThumb(box) {
  const thumb = h("div", { class: "sthumb", "aria-hidden": "true" });
  document.body.append(thumb);
  let hideTimer = null;
  let drag = null;
  let length = 0;
  const flag = (name, on) => {
    if (on) thumb.setAttribute(name, "");
    else thumb.removeAttribute(name);
  };
  const place = () => {
    const rect = box.getBoundingClientRect();
    const total = box.scrollHeight;
    const visible = box.clientHeight;
    if (total <= visible + 2 || rect.width === 0) {
      thumb.style.display = "none";
      return false;
    }
    thumb.style.display = "";
    length = Math.max(28, (visible * visible) / total);
    thumb.style.height = `${length}px`;
    thumb.style.top = `${rect.top + (visible - length) * (box.scrollTop / (total - visible))}px`;
    thumb.style.left = `${rect.right - 5}px`;
    return true;
  };
  const flash = () => {
    if (!place()) return;
    flag("data-show", true);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (drag === null && !thumb.hasAttribute("data-hot")) flag("data-show", false);
    }, THUMB_HIDE_MS);
  };
  box.addEventListener("scroll", flash, { passive: true });
  box.addEventListener("mousemove", (event) => {
    const near = box.getBoundingClientRect().right - event.clientX < THUMB_EDGE_PX;
    flag("data-hot", near);
    if (near) flash();
  });
  const calm = () => {
    if (drag === null) flag("data-hot", false);
  };
  box.addEventListener("mouseleave", calm);
  thumb.addEventListener("mouseleave", calm);
  thumb.addEventListener("pointerdown", (event) => {
    drag = { y: event.clientY, top: box.scrollTop };
    flag("data-drag", true);
    if (typeof thumb.setPointerCapture === "function") thumb.setPointerCapture(event.pointerId);
  });
  thumb.addEventListener("pointermove", (event) => {
    if (drag === null) return;
    const ratio = (box.scrollHeight - box.clientHeight) / (box.clientHeight - length);
    box.scrollTop = drag.top + (event.clientY - drag.y) * ratio;
  });
  thumb.addEventListener("pointerup", () => {
    drag = null;
    flag("data-drag", false);
    flag("data-hot", false);
    flash();
  });
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") window.addEventListener("resize", place);
  return thumb;
}
