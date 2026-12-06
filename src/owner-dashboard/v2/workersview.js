// src/owner-dashboard/v2/workersview.js
//
// Draws the History page (workers.js's view model) into the page. DOM code: nodes are built with
// createElement + textContent / createTextNode through views.js's h(); nothing here parses markup
// or reaches into worker text — titles, lanes and run numbers are drawn as plain text, verbatim.
//
// The page (batch 235b, after the Owner's prototype): a search box, two chip rows (type, status —
// the picked chip solid), two dropdowns (project, lane — width-following, wrapping to their own
// line when narrow), and ONE compact column of rows (square + title + lane · words), a click
// opening the run's detail. No wide cards, no nested boxes.
//
// The regions redraw separately, so typing in the search box never rebuilds the box itself (a
// rebuilt input would lose its caret and break an input method mid-word):
//   .wk-top     the filter controls / labels     — redrawn when they change
//   .wk-search  the search box                   — built once; only its value and words are synced
//   .wk-list    the column of rows               — redrawn when it changes

import { claim, chevron, endedWordsOf, h, mount, symbol } from "./views.js";
import { formatAgo, formatDuration, t, tn } from "./i18n.js";
import { TYPE_CHIPS, STATUS_CHIPS, hasFilters } from "./workers.js";

const WORKERS_MARKER = "workers-page";

// ===== filters =====

/** The word of a filter value: a data name (project name, lane) as sent, else the interface word. */
function valueWord(chip, lang) {
  if (chip.name !== null) return chip.name;
  return t(lang, chip.key === "health" ? `health.${chip.value}` : chip.key === "type" ? `type.${chip.value}` : `wk.status.${chip.value}`);
}

function optionWord(key, option, lang) {
  if (option.name !== null) return option.name;
  return t(lang, key === "health" ? `health.${option.value}` : key === "type" ? `type.${option.value}` : `wk.status.${option.value}`);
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

function selectNode(key, options, lang, actions) {
  const label = t(lang, `wk.filter.${key}`);
  return h(
    "select",
    {
      class: "wk-select",
      "aria-label": label,
      "data-fk": `sel:${key}`,
      on: { change: (event) => actions.setFilter(key, event.target.value === "" ? null : event.target.value) },
    },
    h("option", { value: "", text: label }),
    options.map((option) => h("option", { value: option.value, text: optionWord(key, option, lang) })),
  );
}

/**
 * One chip row (type or status): "All" plus every value, the picked one solid. An unset filter is
 * the All chip; there is no separate control for it anywhere else.
 */
function chipRow(key, values, view, lang, actions) {
  const chosen = view[key];
  return h(
    "div",
    { class: "chips", role: "group", "aria-label": t(lang, `wk.filter.${key}`) },
    [null, ...values].map((value) => h("button", {
      type: "button",
      class: "fchip",
      "aria-pressed": (chosen ?? null) === value ? "true" : "false",
      "data-hk": `${key}:${value ?? "all"}`,
      "data-fk": `${key}:${value ?? "all"}`,
      on: { click: () => actions.setFilter(key, value) },
      text: value === null ? t(lang, "wk.all") : t(lang, key === "type" ? `type.${value}` : `wk.status.${value}`),
    })),
  );
}

/** The control row: the two chip rows, the two dropdowns, and a chip for every filter with no control of its own. */
function filterNodes(vm, lang, actions) {
  const chipFor = (key) => vm.chips.find((chip) => chip.key === key) ?? null;
  const loose = vm.chips.filter((chip) => chip.key === "health"); // the search's own box carries q
  return [
    chipRow("type", TYPE_CHIPS, vm.view, lang, actions),
    chipRow("status", STATUS_CHIPS, vm.view, lang, actions),
    h(
      "div",
      { class: "chips" },
      [
        // A set project / lane is a removable chip (its name on it); unset, the dropdown stands in.
        chipFor("project") !== null ? chipNode(chipFor("project"), lang, actions) : vm.options.project.length > 0 ? selectNode("project", vm.options.project, lang, actions) : null,
        chipFor("lane") !== null ? chipNode(chipFor("lane"), lang, actions) : vm.options.lane.length > 0 ? selectNode("lane", vm.options.lane, lang, actions) : null,
        ...loose.map((chip) => chipNode(chip, lang, actions)),
      ],
    ),
  ];
}

/** The words of the control row: the chips and the controls, never the search text (it has its own box). */
const filterSignature = (vm, lang) => JSON.stringify([vm.view, vm.chips, vm.options, lang]);

// ===== the rows =====

/** The one sentence a row says under its title (the map rows say the same things). */
function rowWords(card, lang) {
  if (card.outcome === null) {
    if (card.status === "unknown") return t(lang, "wk.status.unknown");
    if (card.status === "starting") return t(lang, "wk.status.starting");
    if (card.health === "silent") return card.quietMs === null ? t(lang, "health.silent") : t(lang, "say.quiet", { d: formatDuration(lang, card.quietMs) });
    return card.progressAgoMs === null ? t(lang, "say.none") : t(lang, "say.active", { ago: formatAgo(lang, card.progressAgoMs) });
  }
  return endedWordsOf(card, lang);
}

function soloRow(card, openRunId, lang, actions) {
  return h(
    "button",
    { type: "button", class: openRunId === card.runId ? "row row-open" : "row", "aria-pressed": openRunId === card.runId ? "true" : "false", "data-fk": `row:${card.runId}`, on: { click: () => actions.openRun(card.runId) } },
    symbol(card.tone, t(lang, card.mark)),
    h("span", { class: "row-title", title: card.title, text: card.title }),
    h("span", { class: "row-sub", text: [card.lane ?? "", rowWords(card, lang)].filter((part) => part !== "").join(" · ") }),
  );
}

function groupRow(entry, openRunId, lang, actions) {
  const live = entry.finished !== true;
  const square = live
    ? symbol("run", t(lang, "wk.status.running"))
    : symbol(entry.unsettled ? "warn" : "ok", t(lang, entry.unsettled ? "wk.decision.awaiting" : "wk.out.completed"));
  const word = live
    ? t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal })
    : [t(lang, entry.unsettled ? "wk.decision.awaiting" : "wk.out.completed"), t(lang, "ov.seats", { in: entry.seatsIn, total: entry.seatsTotal })].join(" · ");
  const rep = entry.cards[0].runId;
  return h(
    "button",
    { type: "button", class: openRunId === rep ? "row row-open" : "row", "aria-pressed": openRunId === rep ? "true" : "false", "data-fk": `row:${rep}`, on: { click: () => actions.openRun(rep) } },
    square,
    h("span", { class: "row-title", title: entry.title, text: entry.title }),
    h("span", { class: "row-sub", text: [entry.cards[0].lane ?? "", word].filter((part) => part !== "").join(" · ") }),
  );
}

/** The visible order is the list's own sequence (running, the open Starting line's cards, finished). */
function rowNodes(vm, lang, actions) {
  const byId = new Map();
  for (const entry of [...vm.running.entries, ...vm.finished.entries]) {
    byId.set(entry.kind === "group" ? entry.cards[0].runId : entry.card.runId, entry);
  }
  const openRunId = vm.open?.runId ?? null;
  return vm.sequence.map((runId) => {
    const found = byId.get(runId);
    if (found === undefined) {
      // A Starting card of the open line: solo by construction (a seat stays in its group).
      const card = vm.starting.cards.find((c) => c.runId === runId);
      return soloRow(card, openRunId, lang, actions);
    }
    return found.kind === "group" ? groupRow(found, openRunId, lang, actions) : soloRow(found.card, openRunId, lang, actions);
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
    h("div", { class: "wk-top" }, filters, search),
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
export function renderWorkersPage(root, vm, lang, actions) {
  const frame = ensureFrame(root, lang, actions);
  const [, top, list] = frame.children;
  const [filters, search] = top.children;
  filters.setAttribute("aria-label", t(lang, "wk.filters"));
  mount(filters, filterSignature(vm, lang), () => filterNodes(vm, lang, actions));
  syncSearch(search, vm.q, lang);
  mount(list, JSON.stringify([vm, lang]), () => listNodes(vm, lang, actions));
}
