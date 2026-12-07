// src/owner-dashboard/v2/workersview.js
//
// Draws the History page (workers.js's view model) into the page. DOM code: nodes are built with
// createElement + textContent / createTextNode through views.js's h(); nothing here parses markup
// or reaches into worker text — titles, lanes and run numbers are drawn as plain text, verbatim.
//
// The page (batch 235b, after the Owner's prototype): a search box, ONE slim line of four dropdown
// triggers (type, result, project, AI — batch 236c), and ONE compact column of rows (square + title +
// lane · words), a click opening the run's detail. No wide cards, no nested boxes.
//
// A trigger shows its word, or the chosen value in the accent colour. A click floats a thin menu under
// it ("All …" first, then every value, the current one marked) OVER the list — nothing below moves. The
// open / closed state is the app's (the key of the open menu, passed in); the menu is open while its
// wrapper carries data-open and its trigger aria-expanded. A pick, a click outside, Esc close it
// (app.js); the arrow keys walk the items (here).
//
// The regions redraw separately, so typing in the search box never rebuilds the box itself (a
// rebuilt input would lose its caret and break an input method mid-word):
//   .wk-top     the filter controls / labels     — redrawn when they change
//   .wk-search  the search box                   — built once; only its value and words are synced
//   .wk-list    the column of rows               — redrawn when it changes

import { claim, chevron, faceWord, h, mount, symbol, taskVoiceOf } from "./views.js";
import { formatDuration, t, tn } from "./i18n.js";
import { TYPE_CHIPS, STATUS_CHIPS, hasFilters } from "./workers.js";

const WORKERS_MARKER = "workers-page";

// ===== filters =====

/** The word of a filter value: a data name (project name, lane) as sent, else the interface word. */
function valueWord(chip, lang) {
  if (chip.name !== null) return chip.name;
  return t(lang, chip.key === "health" ? `health.${chip.value}` : chip.key === "type" ? `type.${chip.value}` : `wk.status.${chip.value}`);
}

function chipNode(chip, lang, actions) {
  const label = t(lang, `wk.filter.${chip.key}`);
  return h(
    "span",
    { class: "chip" },
    h("span", { text: t(lang, chip.key === "project" ? "filter.project" : `wk.chip.${chip.key}`, { name: valueWord(chip, lang) }) }),
    h("button", {
      type: "button",
      class: "chip-x",
      "aria-label": `${t(lang, "wk.clear")} (${label})`,
      "data-fk": `chip-clear:${chip.key}`,
      on: { click: () => actions.setFilter(chip.key, null) },
      text: "✕",
    }),
  );
}

/** The triggers' order on the line. */
const DROPDOWNS = Object.freeze(["type", "status", "project", "lane"]);

/** The values one dropdown offers, each with its word; a chosen value the data no longer lists stays on the menu. */
function entriesOf(key, vm, lang) {
  const listed = key === "type"
    ? TYPE_CHIPS.map((value) => ({ value, word: t(lang, `type.${value}`) }))
    : key === "status"
      ? STATUS_CHIPS.map((value) => ({ value, word: t(lang, `wk.status.${value}`) }))
      : vm.options[key].map((option) => ({ value: option.value, word: option.name ?? option.value }));
  const chosen = vm.view[key];
  return chosen === null || listed.some((entry) => entry.value === chosen) ? listed : [...listed, { value: chosen, word: chosen }];
}

/** One dropdown: its trigger, and while it is the open one, the thin menu floating under it. */
function dropdownNode(key, vm, lang, actions, openKey) {
  const chosen = vm.view[key];
  const label = t(lang, `dd.${key}`);
  const entries = entriesOf(key, vm, lang);
  const word = chosen === null ? label : entries.find((entry) => entry.value === chosen)?.word ?? chosen;
  const open = openKey === key;
  let items = [];
  const walk = (event, from) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if ((step === 0 && event.key !== "Home" && event.key !== "End") || items.length === 0) return;
    event.preventDefault();
    const at = items.indexOf(from);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
    items[next].focus();
  };
  const trigger = h(
    "button",
    {
      type: "button",
      class: "wk-ddt",
      "aria-haspopup": "menu",
      "aria-expanded": open ? "true" : "false",
      "aria-label": chosen === null ? label : `${label}: ${word}`,
      "data-fk": `dd:${key}`,
      on: {
        click: () => actions.toggleDropdown(key),
        // From the trigger, arrow down / up go into the open menu (its first / last item).
        keydown: (event) => { if (open) walk(event, null); },
      },
    },
    h("span", { text: word }),
    chevron(open),
  );
  if (!open) return h("div", { class: "wk-dd", "data-set": chosen === null ? null : "true" }, trigger);
  items = [{ value: null, word: t(lang, `dd.all.${key}`) }, ...entries].map((entry) => h("button", {
    type: "button",
    role: "menuitemradio",
    "aria-checked": (chosen ?? null) === entry.value ? "true" : "false",
    "data-fk": `ddi:${key}:${entry.value ?? "all"}`,
    on: { click: () => actions.setFilter(key, entry.value) },
    text: entry.word,
  }));
  const menu = h("div", { class: "wk-ddm", role: "menu", "aria-label": label, on: { keydown: (event) => walk(event, event.target) } }, items);
  return h("div", { class: "wk-dd", "data-open": "true", "data-set": chosen === null ? null : "true" }, trigger, menu);
}

/** The control line: the four dropdowns, then a chip for the one filter with no control of its own (health). */
function filterNodes(vm, lang, actions, openKey) {
  const loose = vm.chips.filter((chip) => chip.key === "health"); // the search's own box carries q
  return [
    h("div", { class: "wk-ddbar" }, DROPDOWNS.map((key) => dropdownNode(key, vm, lang, actions, openKey))),
    loose.length === 0 ? null : h("div", { class: "chips" }, loose.map((chip) => chipNode(chip, lang, actions))),
  ];
}

/** Put the focus back on a dropdown's trigger (after a pick or Esc closed its menu); false when it is not drawn. */
export function focusDropdown(root, key) {
  for (const node of root.querySelectorAll("[data-fk]")) {
    if (node.getAttribute("data-fk") === `dd:${key}`) {
      node.focus();
      return true;
    }
  }
  return false;
}

/** The words of the control line: the controls and the open menu, never the search text (it has its own box). */
const filterSignature = (vm, lang, openKey) => JSON.stringify([vm.view, vm.chips, vm.options, openKey, lang]);

// ===== the rows =====

/** A starting run (the Starting line's own card): one row, the run's own status. */
function startingRow(card, openRunId, lang, actions) {
  const open = openRunId === card.runId;
  return h(
    "button",
    { type: "button", class: open ? "row row-open" : "row", "aria-pressed": open ? "true" : "false", "data-fk": `row:${card.runId}`, on: { click: () => actions.openRun(card.runId) } },
    symbol(card.tone, faceWord(card, lang)),
    h("span", { class: "row-title", title: card.title, text: card.title }),
    h("span", { class: "row-sub", text: [card.lane ?? "", taskVoiceOf({ kind: "card", card, review: null }, lang)].filter((part) => part !== "").join(" · ") }),
  );
}

/**
 * One row per TASK: the square is the task's (its worst part's), the title the newest round's, the words the
 * newest round's plus its reviewers'; "round N" when there were several. A click opens the newest round (a
 * review's first reviewer); the row is the open one while ANY of the task's runs is open — the detail's own links
 * walk to the earlier rounds and the reviewers.
 */
function taskRow(entry, openRunId, lang, actions) {
  const runId = entry.openId;
  const open = openRunId !== null && entry.runIds.includes(openRunId);
  const title = entry.kind === "group" ? entry.title : entry.card.title;
  const lane = entry.kind === "group" ? entry.cards[0].lane : entry.card.lane;
  return h(
    "button",
    { type: "button", class: open ? "row row-open" : "row", "aria-pressed": open ? "true" : "false", "data-fk": `row:${runId}`, on: { click: () => actions.openRun(runId) } },
    symbol(entry.face.tone, faceWord(entry.face, lang)),
    h("span", { class: "row-title", title, text: title }),
    entry.rounds > 1 ? h("span", { class: "round-tag", text: t(lang, "wk.round", { n: entry.rounds }) }) : null,
    h("span", { class: "row-sub", text: [lane ?? "", taskVoiceOf(entry, lang)].filter((part) => part !== "").join(" · ") }),
  );
}

/** The visible order is the list's own sequence (running, the open Starting line's cards, finished). */
function rowNodes(vm, lang, actions) {
  const byId = new Map();
  for (const entry of [...vm.running.entries, ...vm.finished.entries]) byId.set(entry.openId, entry);
  const openRunId = vm.open?.runId ?? null;
  return vm.sequence.map((runId) => {
    const found = byId.get(runId);
    // A Starting card of the open line: its own row.
    return found === undefined ? startingRow(vm.starting.cards.find((card) => card.runId === runId), openRunId, lang, actions) : taskRow(found, openRunId, lang, actions);
  });
}

function startingNode(starting, lang, actions) {
  if (starting.count === 0) return null;
  const expanded = starting.open;
  return h(
    "div",
    { class: "wstarting" },
    h(
      "button",
      { type: "button", class: "disclosure", "aria-expanded": expanded ? "true" : "false", "data-fk": "starting", on: { click: () => actions.toggleStarting() } },
      chevron(expanded),
      h("span", { text: tn(lang, "wk.starting", starting.count) }),
    ),
  );
}

function listNodes(vm, lang, actions) {
  if (vm.empty === "none") return [vm.staleMsg ? h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }) : null, h("p", { class: "empty", text: t(lang, "wk.empty.none") }), vm.truncated ? h("p", { class: "note", text: t(lang, "ov.truncated") }) : null];
  return [
    vm.staleMsg ? h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }) : null,
    vm.truncated ? h("p", { class: "note", text: t(lang, "ov.truncated") }) : null,
    hasFilters(vm.view) ? h("p", { class: "note wk-matched", text: t(lang, "wk.matched", { n: vm.matched, total: vm.total }) }) : null,
    vm.empty === "filtered" ? h("p", { class: "empty", text: t(lang, "wk.empty.filtered") }) : null,
    vm.empty === "filtered" ? null : startingNode(vm.starting, lang, actions),
    vm.empty === "filtered" ? null : h("div", { class: "rows hist-rows" }, rowNodes(vm, lang, actions)),
  ];
}

// ===== the page =====

function ensureFrame(root, lang, actions) {
  const frame = root.children[0];
  if (root.children.length === 1 && frame?.className === "wk-page") return frame;
  const filters = h("div", { class: "wk-filters", role: "group", "data-keep": true });
  const search = h("input", {
    type: "search",
    class: "wk-search",
    maxlength: "64",
    autocomplete: "off",
    spellcheck: "false",
    "data-fk": "search",
    "data-keep": true,
    on: { input: (event) => actions.setQuery(event.target.value) },
  });
  const list = h("div", { class: "wk-list" });
  const fresh = h(
    "div",
    { class: "wk-page" },
    h("h1", { class: "sr-only", text: t(lang, "nav.hist") }),
    h("div", { class: "wk-top" }, search, filters),
    list,
  );
  root.replaceChildren(fresh);
  claim(root, WORKERS_MARKER);
  return fresh;
}

/** The search box keeps its own text while it is being typed in; it follows the state only when it is not. */
function syncSearch(input, q, lang) {
  input.setAttribute("placeholder", t(lang, "wk.search"));
  input.setAttribute("aria-label", t(lang, "wk.search"));
  if (input.value !== q && document.activeElement !== input) input.value = q;
}

/**
 * Draw the History page into `root`. Everything it shows is in the view model: the filters, the
 * search and the open run (they live in the URL fragment) and whether the Starting line is open.
 */
export function renderWorkersPage(root, vm, lang, actions, openKey = null) {
  const frame = ensureFrame(root, lang, actions);
  const [, top, list] = frame.children;
  const [search, filters] = top.children;
  filters.setAttribute("aria-label", t(lang, "wk.filters"));
  mount(filters, filterSignature(vm, lang, openKey), () => filterNodes(vm, lang, actions, openKey));
  syncSearch(search, vm.q, lang);
  mount(list, JSON.stringify([vm, lang]), () => listNodes(vm, lang, actions));
}
