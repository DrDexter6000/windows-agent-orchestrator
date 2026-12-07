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
import { formatAgo, formatClock, formatDialText, formatDuration, t, tn } from "./i18n.js";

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

// ===== top bar (batch 235a: thin — brand, freshness, the ⋯ menu) =====

/** The freshness words of the thin bar: Live while fresh, Polling while nothing is loaded, Offline when stale. */
function freshnessLabel(freshness, lang) {
  if (freshness.kind === "polling") return t(lang, "top.live");
  if (freshness.kind === "loading") return t(lang, "top.polling");
  if (freshness.kind === "stale") {
    return freshness.sinceMs === null ? t(lang, "top.offNoTime") : t(lang, "top.off", { time: formatClock(freshness.sinceMs) });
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

/** The theme switch: pressed while dark, labeled with the current theme. */
function themeButton(theme, lang, actions) {
  return h("button", {
    type: "button",
    class: "menu-item theme-btn",
    "aria-pressed": theme === "dark" ? "true" : "false",
    "data-fk": "theme",
    on: { click: () => actions.setTheme(theme === "dark" ? "light" : "dark") },
    text: t(lang, theme === "dark" ? "theme.dark" : "theme.light"),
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

// ===== the Need-you bar (the one solid accent block; batch 235a) =====

function alertBarNodes(vm, lang, actions, anim = null) {
  const counts = vm.counts;
  if (counts === null || counts === undefined) return [];
  const need = Number.isFinite(counts.needsYou) ? counts.needsYou : 0;
  const trouble = Number.isFinite(counts.alerts) ? counts.alerts : 0;
  if (need <= 0 && trouble <= 0) return [];
  const parts = [
    need > 0 ? t(lang, "alert.decide", { n: need }) : null,
    trouble > 0 ? t(lang, "alert.trouble", { n: trouble }) : null,
  ].filter((part) => part !== null);
  return [h(
    "button",
    {
      type: "button",
      class: "alert",
      "data-fk": "alert",
      on: { click: () => actions.navigate("now", null, "need") },
    },
    h("span", { class: "alert-k", text: t(lang, "at.needsYou") }),
    h("span", { class: `alert-n mono${anim === null ? "" : ` ${anim}`}`, text: String(need + trouble) }),
    h("span", { class: "alert-x", text: parts.join(" · ") }),
    h("span", { class: "alert-go", "aria-hidden": "true", text: "›" }),
  )];
}

/** The count of the last draw, per bar: the first number lands (200 ms), a +1 bumps (300 ms). */
const lastAlertCount = new WeakMap();

/** Draw the Need-you bar; empty when there is nothing to act on (the app hides the region then). */
export function renderAlertBar(root, vm, lang, actions) {
  const counts = vm.counts;
  const need = counts !== null && counts !== undefined && Number.isFinite(counts.needsYou) ? counts.needsYou : 0;
  const trouble = counts !== null && counts !== undefined && Number.isFinite(counts.alerts) ? counts.alerts : 0;
  const total = need + trouble;
  const previous = lastAlertCount.get(root);
  const anim = total <= 0 ? null : previous === undefined || previous <= 0 ? "badge-first" : total > previous ? "badge-bump" : null;
  const redrew = mount(root, JSON.stringify([vm.counts, lang, anim]), () => alertBarNodes(vm, lang, actions, anim));
  if (redrew) lastAlertCount.set(root, total);
  return redrew;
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
      on: { click: () => actions.navigate(name, null, null) },
    }, h("em", { text: String(PAGES.indexOf(name) + 1).padStart(2, "0") }), h("span", { text: t(lang, `nav.${name}`) }))),
  ];
}

/** Draw the bottom tab bar (narrow) or the left rail (wide); the sliding block is positioned by CSS alone. */
export function renderTabbar(root, page, lang, actions) {
  return mount(root, JSON.stringify([page, lang]), () => tabbarNodes(page, lang, actions));
}

// ===== shared pieces =====

const pageTitle = (lang, page) => h("h1", { class: "sr-only", text: t(lang, `nav.${page}`) });

// ===== the Now page (batch 235a) =====

/**
 * The sentence a Need-you card's copy button copies: one plain-language ask with the item's own
 * reference at the end — the same reference the attention detail shows, identical in both languages.
 */
export function needQuote(item, lang) {
  return `${needSentence(item, lang)} ${item.ref}`;
}

/** The human sentence only — what the copy box SHOWS; the reference rides in the copied text. */
export function needSentence(item, lang) {
  const name = item.headline ?? kindLabel(item.kind, lang);
  return t(lang, KIND_KEYS.has(item.kind) && item.kind !== "other" ? `need.quote.${item.kind}` : "need.quote.awaiting_decision", { name });
}

/** A dial span: the words once, the epoch in data-dial — the app's ticker keeps the text current. */
export function dialNode(kind, sinceMs, lang) {
  if (typeof sinceMs !== "number" || !Number.isFinite(sinceMs)) return null;
  const elapsed = Math.max(0, Date.now() - sinceMs);
  return h("span", {
    class: "dur mono",
    "data-dial": String(sinceMs),
    "data-dialkind": kind,
  }, t(lang, kind === "wait" ? "dial.wait" : "dial.run", { d: formatDialText(lang, elapsed) }));
}

/** The stage track's right-hand label: the current stage, or how the run died. */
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
 * unobserved dashed. `big` shows every stage name; the mini shows only the right-hand label.
 */
export function stageTrack(track, lang, big = false) {
  const label = trackLabel(track, lang);
  const stateWord = label !== null ? label.word : t(lang, `st.${track.cells[track.cells.length - 1].id}`);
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
  return h(
    "div",
    { class: `stages${big ? " big" : " mini"}`, "aria-label": t(lang, "track.label", { state: stateWord }) },
    cells,
    !big ? h("span", { class: `stlab${label.tone === "warn" ? " stlab-w" : label.tone === "bad" ? " stlab-b" : ""}`, text: label.word }) : null,
  );
}

/** A review's seats: outlined chips, the lane in caps + the verdict in its own tone. */
const SEAT_WORD = { PASS: "seat.pass", PASS_WITH_NOTES: "seat.notes", FIX_FIRST: "seat.fix" };
const SEAT_TONE = { PASS: "seat-pass", PASS_WITH_NOTES: "seat-notes", FIX_FIRST: "seat-fix" };

export function seatsNode(chips, lang) {
  return h("div", { class: "seats" }, chips.map((chip) => {
    const known = chip.q1 !== null && Object.hasOwn(SEAT_WORD, chip.q1);
    return h("span", { class: `seat${known ? ` ${SEAT_TONE[chip.q1]}` : " seat-wait"}` },
      h("span", { class: "lab", text: chip.lane ?? chip.runId }),
      h("span", { text: known ? t(lang, SEAT_WORD[chip.q1]) : t(lang, "seat.wait") }));
  }));
}

/** One numbered section header: 01 需要你 3 (spec §5). The Need-you one is the landing mark. */
function secNode(no, name, count, landing = null) {
  return h(
    "h2",
    { class: "sec", ...(landing === null ? {} : { "data-section-title": landing, tabindex: "-1" }) },
    h("em", { text: no }),
    h("b", { text: name }),
    count === null ? null : h("span", { class: "sec-n mono", text: String(count) }),
  );
}

/** A card's "细节" fold: 项目 / 车道 / 开始 / 交付提交 / 引用 — only the facts that exist. */
function cardFold(foldKey, open, lang, rows, actions) {
  return h(
    "div",
    { class: `acc${open ? " acc-open" : ""}` },
    h("button", {
      type: "button",
      class: "acc-h",
      "aria-expanded": open ? "true" : "false",
      "data-fk": `acc:${foldKey}`,
      on: { click: () => actions.toggleCardFold(foldKey) },
    }, h("span", { text: t(lang, "card.detail") }), h("span", { class: "chev", "aria-hidden": "true" })),
    h("div", { class: "acc-b" }, h("div", {}, h("dl", { class: "kv" }, rows))),
  );
}

const kvRow = (label, ...value) => [h("dt", { text: label }), h("dd", {}, ...value)];

/** A Need-you item as a card: three lines, the copy box, and the details fold. */
function needCard(item, lang, ui, actions) {
  const foldKey = `need:${item.id}`;
  const open = ui.folds?.[foldKey] === true;
  const quote = needQuote(item, lang);
  const sinceMs = item.sinceMs;
  const track = item.track;
  const lines = [];
  const lane = item.workers[0]?.lane ?? item.laneKey;
  if (item.kind === "consult_split") {
    lines.push(h("span", { class: "meta" }, h("span", { class: "ln", text: lane ?? "" }), lane ? h("span", { class: "sep", text: " · " }) : null, h("span", { class: "say", text: t(lang, "say.split") })));
    lines.push(item.seatChips.length > 0 ? seatsNode(item.seatChips, lang) : null);
  } else {
    const verifyMark = track?.cells.find((cell) => cell.id === "verify")?.mark ?? "unknown";
    const verifyWord = verifyMark === "done" ? t(lang, "wk.verify.passed") : verifyMark === "bad" ? t(lang, "wk.verify.failed") : verifyMark === "current" ? t(lang, "wk.verify.pending") : t(lang, "at.unknown");
    // The quota kind is not a delivery: its own line, never "done working".
    const say = item.kind === "quota_exhausted" ? t(lang, "say.quota") : t(lang, "say.wait", { state: verifyWord });
    lines.push(h("span", { class: "meta" }, h("span", { class: "ln", text: lane ?? "" }), lane ? h("span", { class: "sep", text: " · " }) : null, h("span", { class: "say", text: say })));
    lines.push(track === null ? null : stageTrack(track, lang));
  }
  const copy = ui.copy !== null && ui.copy?.id === item.id ? ui.copy.result : null;
  const kv = [];
  if (item.projects.length > 0) kv.push(...kvRow(t(lang, "at.d.project"), item.projects.map((project) => project.name).join(", ")));
  if (lane !== null && lane !== undefined) kv.push(...kvRow(t(lang, "wk.filter.lane"), h("span", { class: "mono", text: lane })));
  if (sinceMs !== null) kv.push(...kvRow(t(lang, "card.started"), formatClock(sinceMs)));
  if (item.commit !== undefined && item.commit !== null) kv.push(...kvRow(t(lang, "card.commit"), h("span", { class: "mono", text: item.commit })));
  kv.push(...kvRow(t(lang, "at.d.ref"), h("code", { class: "ref mono", "data-ref": item.id, text: item.ref })));
  return h(
    "article",
    { class: `card${ui.run === (item.workers[0]?.runId ?? null) ? " card-open" : ""}` },
    h(
      "button",
      { type: "button", class: "card-main", "data-fk": `need:${item.id}`, on: { click: () => { const runId = item.workers[0]?.runId; if (typeof runId === "string") actions.openRun(runId); } } },
      h("span", { class: "card-r1" }, symbol("warn", t(lang, "at.needsYou")), h("span", { class: "card-title", title: item.headline ?? item.id, text: item.headline ?? kindLabel(item.kind, lang) }), dialNode("wait", sinceMs, lang)),
      h("span", { class: "card-r2" }, lines),
    ),
    h(
      "div",
      { class: "copybox" },
      h("div", { class: "q" }, h("span", { class: "copy-say", text: needSentence(item, lang) }), h("small", { class: "copy-hint", text: t(lang, "need.copyHint") })),
      h("button", { type: "button", class: "btn", "data-fk": `copy:${item.id}`, on: { click: () => actions.copyRef(item, quote) }, text: t(lang, copy === "ok" ? "at.copied" : "at.copy") }),
      copy === "fail" ? h("span", { class: "copy-status", role: "status", text: t(lang, "at.copyFailed") }) : null,
    ),
    cardFold(foldKey, open, lang, kv, actions),
  );
}

/** A run card of the Now page: square + title + dial, the lane's one sentence, the track (or seats). */
function runCardNode(entry, lang, ui, actions) {
  const card = entry.kind === "card" ? entry.card : null;
  const runId = card !== null ? card.runId : entry.cards[0].runId;
  const foldKey = `card:${runId}`;
  const open = ui.folds?.[foldKey] === true;
  const isGroup = entry.kind === "group";
  const title = card !== null ? card.title : entry.title;
  const tone = isGroup ? groupToneOf(entry) : card.tone;
  const markWord = isGroup ? (entry.finished !== true ? "wk.status.running" : entry.decideAttached ? "wk.decision.awaiting" : entry.anomalyKind !== null ? "kind." + entry.anomalyKind : entry.seatFailedCount > 0 ? "wk.out.failed" : "wk.out.completed") : card.mark;
  const square = symbol(tone, t(lang, markWord));
  // Line 2: the lane and one plain sentence — activity while it works, the delivery's verdict while it waits.
  let say;
  if (isGroup) say = h("span", { class: "say", text: groupVoiceOf(entry, lang) });
  else if (card.outcome === null) {
    // A decide item on a going run says the waiting words (never "刚刚有动静" beside an orange square).
    if (card.decideAttached) say = h("span", { class: "say tone-warn", text: t(lang, "wk.decision.awaiting") });
    else if (card.health === "silent") say = h("span", { class: "say tone-warn", text: card.quietMs === null ? t(lang, "health.silent") : t(lang, "say.quiet", { d: formatDuration(lang, card.quietMs) }) });
    else if (card.progressAgoMs === null) say = h("span", { class: "say", text: t(lang, "say.none") });
    else say = h("span", { class: "say", text: t(lang, "say.active", { ago: formatAgo(lang, card.progressAgoMs) }) });
  } else {
    say = h("span", { class: "say", text: [card.lane !== null ? card.lane : null, t(lang, `wk.out.${card.outcome === "completed" ? "completed" : card.outcome === "stopped" ? "stopped" : "failed"}`), card.endedAgoMs === null ? null : formatAgo(lang, card.endedAgoMs)].filter((part) => part !== null).join(" · ") });
  }
  const lane = card !== null ? card.lane : entry.kind === "group" && entry.cards.length > 0 ? entry.cards[0].lane : null;
  const line2 = h("span", { class: "meta" }, lane === null || lane === undefined || isGroup ? null : h("span", { class: "ln", text: lane }), say);
  const body = isGroup ? seatsNode(entry.cards.map((seat) => ({ runId: seat.runId, lane: seat.lane, q1: seat.q1 })), lang) : entry.track === null ? null : stageTrack(entry.track, lang);
  const kv = [];
  if (card?.projectName !== null && card?.projectName !== undefined) kv.push(...kvRow(t(lang, "at.d.project"), card.projectName));
  if (lane !== null && lane !== undefined) kv.push(...kvRow(t(lang, "wk.filter.lane"), h("span", { class: "mono", text: lane })));
  const startedMs = entry.sinceMs;
  if (startedMs !== null && startedMs !== undefined) kv.push(...kvRow(t(lang, "card.started"), formatClock(startedMs)));
  if (card?.delivery?.commit !== null && card?.delivery?.commit !== undefined && card?.delivery?.commit !== false) kv.push(...kvRow(t(lang, "card.commit"), h("span", { class: "mono", text: card.delivery.commit })));
  kv.push(...kvRow(t(lang, "at.d.ref"), h("span", { class: "mono", text: runId })));
  return h(
    "article",
    { class: `card${ui.run === runId ? " card-open" : ""}` },
    h(
      "button",
      { type: "button", class: "card-main", "data-fk": `card:${runId}`, on: { click: () => actions.openRun(runId) } },
      h("span", { class: "card-r1" }, square, h("span", { class: "card-title", title, text: title }), dialNode("run", entry.sinceMs, lang)),
      h("span", { class: "card-r2" }, line2, body),
    ),
    cardFold(foldKey, open, lang, kv, actions),
  );
}

/** A starting run: the same card at dispatch (its track's first cell is the current one). */
function startingCardNode(card, lang, ui, actions) {
  const entry = { kind: "card", card, sinceMs: card.startedMs, track: card.track };
  return runCardNode(entry, lang, ui, actions);
}

/** An anomaly as a compact row: square + title + one reason + how long ago. Run-backed rows open it. */
function anomalyRowNode(item, lang, actions) {
  const runId = item.workers[0]?.runId ?? null;
  const failed = item.kind === "failed";
  const square = failed ? symbol("bad", t(lang, "kind.failed")) : symbol("warn", t(lang, "at.alerts"));
  const body = [
    square,
    h("span", { class: "row-title", text: item.headline ?? kindLabel(item.kind, lang) }),
    h("span", { class: "row-sub", text: [kindLabel(item.kind, lang), item.durationMs === null ? null : formatAgo(lang, item.durationMs)].filter((part) => part !== null).join(" · ") }),
  ];
  if (runId === null) return h("div", { class: "row" }, body);
  return h("button", { type: "button", class: "row", "data-fk": `anom:${item.id}`, on: { click: () => actions.openRun(runId) } }, body);
}

/** A finished run as a compact row (the unsettled delivery first — the list's own order). */
function recentRowNode(entry, lang, actions) {
  const card = entry.kind === "card" ? entry.card : null;
  const runId = card !== null ? card.runId : entry.cards[0].runId;
  const title = card !== null ? card.title : entry.title;
  const tone = card !== null ? card.tone : groupToneOf(entry);
  const mark = card !== null ? card.mark : "wk.out.completed";
  const word = card !== null ? endedWordsOf(card, lang) : groupVoiceOf(entry, lang);
  const lane = card?.lane ?? entry.cards[0].lane;
  const sub = [lane, word].filter((part) => part !== null && part !== undefined && part !== "").join(" · ");
  return h(
    "button",
    { type: "button", class: "row", "data-fk": `row:${runId}`, on: { click: () => actions.openRun(runId) } },
    symbol(tone, t(lang, mark)),
    h("span", { class: "row-title", text: title }),
    h("span", { class: "row-sub", text: sub }),
  );
}

/** One lane of the lanes strip: name, its running squares, one note. */
function laneChipNode(lane, lang) {
  const occ = lane.running > 0
    ? Array.from({ length: lane.running }, () => h("i", { "aria-hidden": "true" }))
    : [h("i", { class: "idle", "aria-hidden": "true" })];
  const note = lane.limit !== null
    ? { text: t(lang, lane.limit === "quota_exhausted" ? "lane.quota" : "lane.throttled", { time: formatClock(lane.observedAtMs) }), warn: true }
    : { text: t(lang, "lane.busy", { n: lane.running }), warn: false };
  return h("div", { class: `lanechip${note.warn ? " lanechip-limit" : ""}` },
    h("b", { text: lane.laneKey }),
    h("span", { class: "occ", "aria-hidden": "true" }, occ),
    h("small", { class: note.warn ? "tone-warn" : null, text: note.text }));
}

/** The legacy fold of a Need-you half (the list's own rule: older than 7 days). */
function legacyFold(kind, section, lang, ui, actions) {
  if (section.legacy.length === 0) return null;
  const open = ui.legacyOpen?.[kind] === true;
  const label = t(lang, "at.legacy", { n: section.legacy.length });
  return h(
    "div",
    { class: "legacy" },
    h("button", { type: "button", class: "disclosure", "aria-expanded": open ? "true" : "false", "data-fk": `legacy:${kind}`, on: { click: () => actions.toggleLegacy(kind) } }, chevron(open), h("span", { text: label })),
    open ? h("div", { class: "legacy-rows" }, kind === "decide" ? section.legacy.map((item) => needCard(item, lang, ui, actions)) : section.legacy.map((item) => anomalyRowNode(item, lang, actions))) : null,
  );
}

function nowNodes(vm, lang, ui, actions) {
  const parts = [pageTitle(lang, "now")];
  if (vm.staleMsg !== null && vm.staleMsg !== undefined) parts.push(h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }));
  let no = 0;
  const nextNo = () => String(++no).padStart(2, "0");
  // 01 需要你: the decide items as cards, the anomalies as compact rows, the older ones folded.
  if (vm.need.decide.total > 0 || vm.need.anomalies.total > 0) {
    const needCount = vm.need.decide.total + vm.need.anomalies.total;
    parts.push(secNode(nextNo(), t(lang, "at.needsYou"), needCount, "need"));
    parts.push(h("div", { class: "cards" }, vm.need.decide.items.map((item) => needCard(item, lang, ui, actions))));
    parts.push(legacyFold("decide", vm.need.decide, lang, ui, actions));
    if (vm.need.anomalies.items.length > 0) parts.push(h("div", { class: "rows" }, vm.need.anomalies.items.map((item) => anomalyRowNode(item, lang, actions))));
    parts.push(legacyFold("anomalies", vm.need.anomalies, lang, ui, actions));
  }
  // 02 正在干: the unfinished runs (a review's seats one card).
  if (vm.active.entries.length > 0 || vm.starting.count > 0) {
    parts.push(secNode(nextNo(), t(lang, "wk.running"), vm.active.entries.length + vm.starting.count));
    parts.push(h("div", { class: "cards" }, [
      ...vm.active.entries.map((entry) => runCardNode(entry, lang, ui, actions)),
      ...vm.starting.cards.map((card) => startingCardNode(card, lang, ui, actions)),
    ]));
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
        { type: "button", class: "row-more", "data-fk": "recent-more", on: { click: () => actions.navigate("hist", null, null) } },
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
  if (parts.length === 1) parts.push(h("p", { class: "empty", text: t(lang, "wk.empty.none") }));
  return parts;
}

// ===== the Map page (batch 235b): projects → runs, after the Owner's prototype =====

/** The one status voice for an ended run everywhere (map / history / now). Decided by the card's own
 * fields: a decide item says the waiting words; a delivery the Lead can still take says "Done · not
 * taken" in the good colour; one that is not visible says so; the rest say how they ended. */
export function endedWordsOf(card, lang) {
  if (card.decideAttached) return t(lang, "wk.decision.awaiting");
  const out = t(lang, `wk.out.${card.outcome === "completed" ? "completed" : card.outcome === "stopped" ? "stopped" : "failed"}`);
  const delivery = card.delivery;
  if (delivery !== null && delivery !== undefined && delivery.decision === "awaiting") return `${out} · ${t(lang, "wk.delivery.notTaken")}`;
  if (delivery !== null && delivery !== undefined && delivery.branch === "hidden") return `${out} · ${t(lang, "wk.delivery.hidden")}`;
  return [out, card.endedAgoMs === null ? null : formatAgo(lang, card.endedAgoMs)].filter((part) => part !== null).join(" · ");
}

/** The one row voice for ANY run (going or ended), read by the map and the history rows alike. */
export function rowVoiceOf(card, lang) {
  if (card.decideAttached) return t(lang, "wk.decision.awaiting");
  if (card.outcome !== null) return endedWordsOf(card, lang);
  if (card.anomalyKind !== null && card.anomalyKind !== undefined) return t(lang, `kind.${card.anomalyKind}`);
  if (card.status === "starting") return t(lang, "wk.status.starting");
  if (card.status === "unknown") return t(lang, "wk.status.unknown");
  if (card.health === "silent") return card.quietMs === null ? t(lang, "health.silent") : t(lang, "say.quiet", { d: formatDuration(lang, card.quietMs) });
  if (card.health === "process_only") return t(lang, "health.process_only");
  if (card.progressAgoMs === null) return t(lang, "say.none");
  return t(lang, "say.active", { ago: formatAgo(lang, card.progressAgoMs) });
}

/** The review group's words: the seats' count, then — only when every seat is in — the group's outcome. */
export function groupVoiceOf(entry, lang) {
  const seats = t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal });
  const parts = [seats];
  // 席位级别的事实一行说完：失败的席位数、要你处理的席位数，各自成词——整组从不替席位说"等拍板"。
  if (entry.seatFailedCount > 0) parts.push(tn(lang, "wk.seatFailed", entry.seatFailedCount));
  if (entry.seatDecideCount > 0) parts.push(tn(lang, "wk.seatNeeds", entry.seatDecideCount));
  if (entry.finished === true && entry.seatFailedCount === 0 && entry.seatDecideCount === 0) parts.push(t(lang, "wk.out.completed"));
  return parts.join(" · ");
}

/** The review group's square: going until every seat is in (a failed seat speaks in the words), then the outcome. */
export function groupToneOf(entry) {
  if (entry.finished !== true) return entry.seatFailedCount > 0 ? "bad" : "run";
  if (entry.decideAttached || entry.anomalyKind !== null) return "warn";
  if (entry.seatFailedCount > 0) return "bad";
  return "ok";
}

/** The one sentence a map row says beside the lane: going runs their activity, ended ones their outcome. */
function mapWords(entry, lang) {
  if (entry.kind === "group") return groupVoiceOf(entry, lang);
  const card = entry.card;
  if (card.status === "starting" && !card.decideAttached && card.anomalyKind === null) return t(lang, "wk.status.starting");
  return rowVoiceOf(card, lang);
}

/** One seat line under an expanded review row: its own square, title and verdict. */
function mapSeatRow(card, lang, actions) {
  const word = card.q1 !== null ? t(lang, card.q1 === "FIX_FIRST" ? "seat.fix" : card.q1 === "PASS" ? "seat.pass" : "seat.notes") : t(lang, "seat.wait");
  return h(
    "button",
    { type: "button", class: "rn rn-seat", "data-fk": `rn:${card.runId}`, on: { click: () => actions.openRun(card.runId) } },
    symbol(card.tone, t(lang, card.mark)),
    h("span", { class: "ttl", title: card.title, text: card.title }),
    h("span", { class: "sub", text: [card.lane ?? "", word].filter((part) => part !== "").join(" · ") }),
  );
}

/** One run row (or a merged review with its own expander). A click opens the run's detail. */
function mapRowNode(entry, lang, ui, actions) {
  const isGroup = entry.kind === "group";
  const runId = isGroup ? entry.cards[0].runId : entry.card.runId;
  const title = isGroup ? entry.title : entry.card.title;
  const tone = isGroup ? groupToneOf(entry) : entry.card.tone;
  const mark = isGroup ? (entry.finished !== true ? "wk.status.running" : entry.decideAttached ? "wk.decision.awaiting" : entry.anomalyKind !== null ? `kind.${entry.anomalyKind}` : entry.seatFailedCount > 0 ? "wk.out.failed" : "wk.out.completed") : entry.card.mark;
  const face = symbol(tone, t(lang, mark));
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

/**
 * Land on one part of the Attention page (decide = Needs you, anomalies = Alerts): focus its
 * heading, which also scrolls it into view. Returns false when that part is not drawn.
 */
export function focusSection(root, section) {
  for (const node of root.querySelectorAll("[data-section-title]")) {
    if (node.getAttribute("data-section-title") === section) {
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
