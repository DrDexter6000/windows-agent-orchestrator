// src/owner-dashboard/v2/workersview.js
//
// Draws the History page (workers.js's view model) into the page. DOM code: nodes are built with
// createElement + textContent / createTextNode through views.js's h(); nothing here parses markup
// or reaches into worker text — titles, lanes and run numbers are drawn as plain text, verbatim.
//
// The page (batch 235b, after the Owner's prototype): a search box, ONE slim line of four dropdown
// triggers (type, result, project, lane — batch 236c), and ONE compact column of rows (square + title +
// lane · words), a click opening the run's detail. No wide cards, no nested boxes.
//
// A trigger shows its word, or the chosen value in the accent colour. A click floats a thin menu under
// it ("All …" first, then every value, the current one marked) OVER the list — nothing below moves. The
// open / closed state is the app's (the key of the open menu, passed in); the menu is open while its
// wrapper carries data-open and its trigger aria-expanded. A pick, a click outside, Esc close it
// (app.js); the arrow keys walk the items (here). The usage card's window menu (tk days) shares every
// part of this behaviour.
//
// The regions redraw separately, so typing in the search box never rebuilds the box itself (a
// rebuilt input would lose its caret and break an input method mid-word):
//   .wk-day     the usage card of the fragment's window — redrawn when it or the window changes
//   .wk-top     the filter controls / labels     — redrawn when they change
//   .wk-search  the search box                   — built once; only its value and words are synced
//   .wk-list    the column of rows               — redrawn when it changes

import { claim, chevron, copyLeadButton, copyLeadFallback, h, laneNameNode, mount, taskRowNode, brandMarkNode } from "./views.js";
import { formatClock, formatTokens, formatTps, formatTtft, groupedNumber, t, tn } from "./i18n.js";
import { TYPE_CHIPS, STATUS_CHIPS, PERIOD_CELLS, hasFilters, periodSpeedGroups } from "./workers.js";
import { PERIOD_DAYS } from "./model.js";
import { BRANDS } from "./brands.js";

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

/**
 * The lanes the menu offers: those still in the registry (a name left over from an old task is not a choice; the
 * search still finds it), the lanes of one subscription together, in the lanes page's order. Until the registry's
 * answer is here (`brands` empty), every lane seen.
 */
function laneOptions(options, brands) {
  const known = Object.keys(brands).length === 0 ? options : options.filter((option) => Object.hasOwn(brands, option.value));
  const order = Object.keys(BRANDS);
  const rank = (option) => (typeof brands[option.value] === "string" ? order.indexOf(brands[option.value]) : order.length);
  return [...known].sort((a, b) => rank(a) - rank(b));
}

/** The values one dropdown offers, each with its word; a chosen value the data no longer lists stays on the menu. */
function entriesOf(key, vm, lang, brands) {
  const listed = key === "type"
    ? TYPE_CHIPS.map((value) => ({ value, word: t(lang, `type.${value}`) }))
    : key === "status"
      ? STATUS_CHIPS.map((value) => ({ value, word: t(lang, `wk.status.${value}`) }))
      : (key === "lane" ? laneOptions(vm.options.lane, brands) : vm.options[key]).map((option) => ({ value: option.value, word: option.name ?? option.value }));
  const chosen = vm.view[key];
  return chosen === null || listed.some((entry) => entry.value === chosen) ? listed : [...listed, { value: chosen, word: chosen }];
}

/** The arrow-key walk of an open dropdown's items (Home / End included) — the filter menus' and the window menu's one behaviour. */
const menuWalk = (items) => (event, from) => {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if ((step === 0 && event.key !== "Home" && event.key !== "End") || items.length === 0) return;
  event.preventDefault();
  const at = items.indexOf(from);
  const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 : at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
  items[next].focus();
};

/** One dropdown: its trigger, and while it is the open one, the thin menu floating under it. */
function dropdownNode(key, vm, lang, actions, openKey, brands) {
  const chosen = vm.view[key];
  const label = t(lang, `dd.${key}`);
  const entries = entriesOf(key, vm, lang, brands);
  const word = chosen === null ? label : entries.find((entry) => entry.value === chosen)?.word ?? chosen;
  const open = openKey === key;
  const items = open
    ? [{ value: null, word: t(lang, `dd.all.${key}`) }, ...entries].map((entry) => h("button", {
      type: "button",
      role: "menuitemradio",
      "aria-checked": (chosen ?? null) === entry.value ? "true" : "false",
      "data-fk": `ddi:${key}:${entry.value ?? "all"}`,
      on: { click: () => actions.setFilter(key, entry.value) },
    }, key === "lane" && entry.value !== null ? laneNameNode(entry.value, brands) : null, entry.value === null || key !== "lane" ? h("span", { text: entry.word }) : null))
    : [];
  const walk = menuWalk(items);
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
    // A chosen lane shows as the brand's logo + the id; the interface word is only for the unset trigger.
    key === "lane" && chosen !== null ? laneNameNode(chosen, brands) : h("span", { text: word }),
    chevron(open),
  );
  if (!open) return h("div", { class: "wk-dd", "data-set": chosen === null ? null : "true" }, trigger);
  const menu = h("div", { class: "wk-ddm", role: "menu", "aria-label": label, on: { keydown: (event) => walk(event, event.target) } }, items);
  return h("div", { class: "wk-dd", "data-open": "true", "data-set": chosen === null ? null : "true" }, trigger, menu);
}

/** The control line: the four dropdowns, then a chip for the one filter with no control of its own (health). */
function filterNodes(vm, lang, actions, openKey, brands) {
  const loose = vm.chips.filter((chip) => chip.key === "health"); // the search's own box carries q
  return [
    h("div", { class: "wk-ddbar" }, DROPDOWNS.map((key) => dropdownNode(key, vm, lang, actions, openKey, brands))),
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
const filterSignature = (vm, lang, openKey, brands) => JSON.stringify([vm.view, vm.chips, vm.options, openKey, lang, brands]);

// ===== the usage card (the window the fragment names, /api/period) =====

/**
 * The card's top (the window's counts): the window dropdown in the gold
 * title's place — the filter menus' own interaction, keyed `dd:days` — the as-of clock beside it, the
 * errors tally at the title's right (the narrow drawing's copy; the wide one is the row's last cell),
 * then the four counts. `period` is THIS window's answer; while it is still on the wire the numbers
 * are dashes — never another window's numbers under this title.
 */
function periodHead(tk, period, lang, actions, menuOpen) {
  const word = (days) => t(lang, `tk.days.${days}`);
  const countWords = (n, id) => [h("b", { text: n === null ? "—" : String(n) }), h("span", { text: t(lang, `pz.day.${id}`) })];
  const cells = period === null ? PERIOD_CELLS.map((id) => ({ id, n: null })) : period.cells;
  const errors = cells.find((cell) => cell.id === "errors") ?? null;
  const items = menuOpen ? PERIOD_DAYS.map((days) => h("button", {
    type: "button",
    role: "menuitemradio",
    "aria-checked": tk.days === days ? "true" : "false",
    "data-fk": `ddi:days:${days}`,
    on: { click: () => actions.setPeriod(days) },
  }, h("span", { text: word(days) }))) : [];
  const walk = menuWalk(items);
  const dropdown = h(
    "div",
    { class: "wk-dd pd", "data-open": menuOpen ? "true" : null },
    h(
      "button",
      {
        type: "button",
        class: "pd-t",
        "aria-haspopup": "menu",
        "aria-expanded": menuOpen ? "true" : "false",
        "aria-label": word(tk.days),
        "data-fk": "dd:days",
        on: {
          click: () => actions.toggleDropdown("days"),
          keydown: (event) => { if (menuOpen) walk(event, null); },
        },
      },
      h("span", { text: word(tk.days) }),
      chevron(menuOpen),
    ),
    menuOpen ? h("div", { class: "wk-ddm", role: "menu", "aria-label": t(lang, "tk.menu"), on: { keydown: (event) => walk(event, event.target) } }, items) : null,
  );
  return h(
    "section",
    { class: "pz-day day-chips", "aria-label": word(tk.days) },
    h(
      "div",
      { class: "lbl" },
      dropdown,
      period !== null && period.refMs !== null ? h("small", { text: t(lang, "pz.asOf", { time: formatClock(period.refMs) }) }) : null,
      errors === null ? null : h("span", { class: "day-err" }, countWords(errors.n, "errors")),
    ),
    cells.filter((cell) => cell.id !== "errors").map((cell) => h("div", {}, countWords(cell.n, cell.id))),
    errors === null ? null : h("div", { class: "day-err-cell" }, countWords(errors.n, "errors")),
  );
}

/** A token count's node: the compact figure on screen, the complete word as its accessible name. */
const tokenWords = (lang, n, tag, of = n) => {
  const words = formatTokens(lang, n, of);
  return h(tag, { "aria-label": words.label, text: words.text });
};

/** A usage row's bar: the fresh share in the accent, the cached share beside it — one row's width against the biggest row's total. Widths are CSSOM writes (the CSP refuses style attributes). */
function usageBar(row, max) {
  const bar = h("div", { class: "tk-bar", "aria-hidden": "true" }, h("u"), h("i"));
  bar.children[0].style.width = `${(row.fresh / max) * 100}%`;
  bar.children[1].style.width = `${(row.cached / max) * 100}%`;
  return bar;
}

/** Full hover explanation for a lane/project usage row: fresh input, cached read, and hit rate. */
function usageRowTip(row, lang) {
  const freshText = formatTokens(lang, row.fresh).text;
  if (row.cachedPct === null || row.cachedPct === undefined) {
    return [
      t(lang, "tk.row.tip.fresh", { t: freshText }),
      t(lang, "tk.row.tip.cachedUnknown"),
      t(lang, "tk.row.tip.hitUnknown"),
    ].join(" · ");
  }
  const cachedText = formatTokens(lang, row.cached).text;
  const parts = [
    t(lang, "tk.row.tip.fresh", { t: freshText }),
    t(lang, "tk.row.tip.cached", { t: cachedText }),
    t(lang, "tk.row.tip.hit", { p: row.cachedPct }),
  ];
  if (row.hasUnknownCache === true) parts.push(t(lang, "tk.row.tip.partial"));
  return parts.join(" · ");
}

/** One usage row: its name, total, inline cache rate (with full hover breakdown) over the two-segment bar. */
function usageRowNode(name, row, max, lang, nameClass = "n") {
  const cacheText = row.cachedPct === null || row.cachedPct === undefined
    ? "—"
    : t(lang, "tk.row.cached", { p: row.cachedPct });
  return h(
    "div",
    { class: "tk-r" },
    h("span", { class: nameClass }, name),
    h(
      "strong",
      { title: usageRowTip(row, lang) },
      tokenWords(lang, row.total, "b", max),
      h("small", { class: "tk-cache", text: cacheText }),
    ),
    max > 0 ? usageBar(row, max) : null,
  );
}

/** The subscription row's own small word: how much of this week's quota is gone, or that its window is not weekly. */
const subDetail = (row, lang) => h("small", { text: row.usedPercent !== null ? t(lang, "tk.used", { p: String(row.usedPercent).padStart(2, "0") }) : t(lang, "tk.sub.pastWeek") });

function speedBar(rate, max) {
  const bar = h("div", { class: "tk-bar", "aria-hidden": "true" }, h("u"));
  bar.children[0].style.width = `${max > 0 ? Math.min(100, (rate / max) * 100) : 0}%`;
  return bar;
}

function speedRowNode(row, max, lang, brands) {
  const nameNode = row.lane === null ? h("span", { text: t(lang, "tk.unassigned") }) : laneNameNode(row.lane, brands);
  const meta = [];
  if (row.basis === "decode") {
    const ttft = formatTtft(lang, row.ttftP50Ms);
    if (ttft !== null) meta.push(ttft);
  }
  meta.push(`n=${row.requests}`);
  return h(
    "div",
    { class: "tk-r" },
    h("span", { class: "n tk-n" }, nameNode),
    h("strong", {}, h("b", { text: formatTps(row.tokensPerSec) }), h("span", { class: "tk-tps-meta", text: ` · ${meta.join(" · ")}` })),
    speedBar(row.tokensPerSec, max),
  );
}

function missingSpeedRowNode(lane, lang, brands, split) {
  return h(
    "div",
    { class: split ? "tk-r tk-r-split" : "tk-r" },
    h("span", { class: "n" }, lane === null ? h("span", { text: t(lang, "tk.unassigned") }) : laneNameNode(lane, brands)),
    h("strong", {}, h("span", { class: "tk-tps-meta", text: "—" })),
  );
}

/**
 * The card's opened body: the four views (lanes / projects / subscriptions / TPS — a radio
 * group, the page's own choice, not the fragment's), the rows of the picked one, then the legend and
 * the note. Lanes and projects stop at seven rows plus one carrying the rest's sum; a project nobody
 * can name reads as the unassigned row; a subscription without usage speaks only when something ran
 * unrecorded on it.
 */
function usageBody(tk, period, lang, actions, brands) {
  const usage = period.usage;
  const seg = (key, wordKey) => h(
    "button",
    {
      type: "button",
      "aria-pressed": tk.by === key ? "true" : "false",
      "data-fk": `tk:${key}`,
      on: { click: () => actions.toggleTkBy(key) },
    },
    h("span", { text: t(lang, wordKey) }),
  );
  const rows = [];
  let note = null;
  let emptyNote = null;
  if (tk.by === "tps") {
    const { groups, missingLanes } = periodSpeedGroups(period);
    if (groups.length === 0) {
      emptyNote = h("p", { class: "tk-tps-empty", text: t(lang, "tk.tps.empty") });
    } else {
      for (const [groupIndex, group] of groups.entries()) {
        rows.push(h("p", {
          class: groupIndex > 0 ? "tk-tps-desc tk-tps-desc-split" : "tk-tps-desc",
          text: t(lang, `tk.tps.group.${group.basis}`),
        }));
        for (const row of group.rows) rows.push(speedRowNode(row, group.max, lang, brands));
      }
      missingLanes.forEach((lane, index) => rows.push(missingSpeedRowNode(lane, lang, brands, index === 0)));
    }
  } else if (tk.by === "sub") {
    const max = usage.subscriptions.reduce((big, row) => Math.max(big, row.total), 0);
    for (const row of usage.subscriptions) {
      const name = h("span", { class: "lane-name", title: row.title ?? "" }, brandMarkNode(row.brand), row.title ?? "");
      const total = row.total > 0
        ? tokenWords(lang, row.total, "b", max)
        : h("b", { text: t(lang, "tk.none") });
      rows.push(h("div", { class: "tk-r" }, h("span", { class: "n" }, name), h("strong", {}, total, subDetail(row, lang)), max > 0 && row.total > 0 ? usageBar(row, max) : null));
    }
    note = t(lang, !usage.quotaRead ? "q.read.never" : rows.length === 0 ? "tk.none" : "tk.note.sub");
  } else {
    const view = tk.by === "proj" ? usage.projects : usage.lanes;
    // The rest together can be more than the biggest single row.
    const max = Math.max(view.rows[0]?.total ?? 0, view.rest === null ? 0 : view.rest.fresh + view.rest.cached);
    for (const row of view.rows) {
      const name = tk.by === "proj" ? row.name ?? row.slug ?? t(lang, "tk.unassigned") : row.lane === null ? t(lang, "tk.unassigned") : laneNameNode(row.lane, brands);
      rows.push(usageRowNode(name, row, max, lang, tk.by === "proj" ? "n pj" : "n"));
    }
    if (view.rest !== null) {
      rows.push(usageRowNode(t(lang, tk.by === "proj" ? "tk.moreProjects" : "tk.moreLanes", { n: view.rest.n }), view.rest, max, lang, "n pj"));
    }
    // The note only says how many runs were left out when some were.
    if (usage.unrecorded > 0) note = t(lang, "tk.note.runs", { runs: groupedNumber(usage.runs), n: groupedNumber(usage.unrecorded) });
  }
  return h(
    "div",
    { class: "tk-body" },
    h("div", { class: "tk-seg" }, seg("lane", "tk.by.lane"), seg("proj", "tk.by.proj"), seg("sub", "tk.by.sub"), seg("tps", "tk.by.tps")),
    tk.by === "tps" || rows.length === 0 ? rows : h("div", { class: "tk-rows" }, rows),
    emptyNote,
    tk.by === "tps"
      ? null
      : h(
        "div",
        { class: "tk-foot" },
        // Each bar's two segments are already named by these words.
        h("span", { class: "a", text: t(lang, "tk.legend.fresh") }),
        h("span", { class: "b", text: t(lang, "tk.legend.cached") }),
        note === null ? null : h("p", { text: note }),
      ),
  );
}

/**
 * The token line, folded by default (the page's own fold, `folds.tk`): the word, the window's total
 * with its cache share, the arrow. Dashes while this window's answer is on the wire; "no records"
 * when nothing was counted — never a bare 0. Open, the body joins it.
 */
function usageCard(tk, period, lang, actions, brands) {
  const usage = period?.usage ?? null;
  const total = usage === null ? null : usage.total;
  const head = h(
    "button",
    {
      type: "button",
      class: "tk-head",
      "aria-expanded": tk.open ? "true" : "false",
      "data-fk": "tk:head",
      on: { click: () => actions.toggleCardFold("tk") },
    },
    h("span", { class: "k", text: t(lang, "tk.title") }),
    usage === null && period === null
      ? h("b", { text: "—" })
      : total === 0
        ? h("b", { text: t(lang, "tk.none") })
        : tokenWords(lang, total, "b"),
    usage?.cachedPct !== null && usage !== null
      ? h("small", {
        text: t(lang, "tk.cached", { p: usage.cachedPct }),
        ...(usage.hasUnknownCache === true ? { title: t(lang, "tk.row.tip.partial") } : {}),
      })
      : null,
    chevron(tk.open),
  );
  if (!tk.open || usage === null) return h("section", { class: "tk" }, head);
  return h("section", { class: "tk" }, head, usageBody(tk, period, lang, actions, brands));
}

/** The two cards of the `.wk-day` slot: the window's counts, then the tokens (the head's continuation, its top border gone). Nothing while the route has never answered. */
function periodNodes(tk, period, lang, actions, menuOpen, brands) {
  if (tk.present !== true) return [];
  return [periodHead(tk, period, lang, actions, menuOpen), usageCard(tk, period, lang, actions, brands)];
}

/** What the usage card draws from: the window on the fragment, whether the route has answered at all, the fold and the picked view. */
const periodSignature = (tk, period, lang, menuOpen, brands) => JSON.stringify([tk, period ?? null, lang, menuOpen, brands]);

// ===== the rows =====

/**
 * One row per TASK — the Now page's own two-line component (batch 240): line 1 the title and "round N", line 2
 * lane · state · time · the reviewers' count. The one row of a task opens its newest round (a review's first
 * reviewer); the row is the open one while ANY of the task's runs is open — the detail's own links walk to the
 * earlier rounds and the reviewers.
 */
function taskRow(entry, openRunId, lang, actions, brands) {
  const open = openRunId !== null && entry.runIds.includes(openRunId);
  return taskRowNode(entry, lang, actions, open, brands);
}

/** A starting run (the Starting line's own row): the same component, the task's own status. */
function startingRow(card, openRunId, lang, actions, brands) {
  const entry = { kind: "card", card, rounds: 1, review: null, face: { tone: card.tone, mark: card.mark } };
  return taskRowNode(entry, lang, actions, openRunId === card.runId, brands);
}

/** The visible order is the list's own sequence (one created-newest-first order; the Starting cards join it when open). */
function rowNodes(vm, lang, actions, brands) {
  const byId = new Map();
  for (const entry of [...vm.running.entries, ...vm.finished.entries]) byId.set(entry.openId, entry);
  const openRunId = vm.open?.runId ?? null;
  return vm.sequence.map((runId) => {
    const found = byId.get(runId);
    // A Starting card of the open line: its own row.
    return found === undefined ? startingRow(vm.starting.cards.find((card) => card.runId === runId), openRunId, lang, actions, brands) : taskRow(found, openRunId, lang, actions, brands);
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

/**
 * The count line above the rows ("N of M shown"). Batch 273: with the project + unresolved filters on it also
 * carries the button that copies this project's whole open-failure list, and the full text of a refused copy
 * under it.
 */
function matchedNode(vm, lang, actions, copy) {
  if (!hasFilters(vm.view)) return null;
  const listCopy = vm.copyList ?? null;
  const key = `hist:${vm.view.project}`;
  return h(
    "div",
    { class: "wk-copyline" },
    h(
      "div",
      { class: "wk-matched-row" },
      h("p", { class: "note wk-matched", text: t(lang, "wk.matched", { n: vm.matched, total: vm.total }) }),
      listCopy === null ? null : copyLeadButton(key, listCopy, lang, actions, copy),
    ),
    listCopy === null ? null : copyLeadFallback(key, listCopy, lang, copy),
  );
}

function listNodes(vm, lang, actions, copy, brands) {
  if (vm.empty === "none") return [vm.staleMsg ? h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }) : null, h("p", { class: "empty", text: t(lang, "wk.empty.none") }), vm.truncated ? h("p", { class: "note", text: t(lang, "ov.truncated") }) : null];
  return [
    vm.staleMsg ? h("p", { class: "message", role: "status", text: t(lang, vm.staleMsg) }) : null,
    vm.truncated ? h("p", { class: "note", text: t(lang, "ov.truncated") }) : null,
    matchedNode(vm, lang, actions, copy),
    vm.empty === "filtered" ? h("p", { class: "empty", text: t(lang, "wk.empty.filtered") }) : null,
    vm.empty === "filtered" ? null : startingNode(vm.starting, lang, actions),
    vm.empty === "filtered" ? null : h("div", { class: "rows hist-rows" }, rowNodes(vm, lang, actions, brands)),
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
  // The usage card's own slot: under the page title, above the search and the filters.
  const day = h("div", { class: "wk-day" });
  const fresh = h(
    "div",
    { class: "wk-page" },
    h("h1", { class: "sr-only", text: t(lang, "nav.hist") }),
    day,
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
 * `copy` is the app's last "Copy for the Lead" result (its key, result and full text); null for none.
 * `brands` is the quota answer's lane -> brand map: the lane names take their logos from it.
 * `tk` is the usage card's own state: the fragment's window (days), whether the period route has
 * ever answered, whether the token line is opened, and which view (lane / proj / sub / tps) it shows.
 */
export function renderWorkersPage(root, vm, lang, actions, openKey = null, copy = null, brands = {}, tk = null) {
  const tkState = tk ?? { days: "1", present: false, open: false, by: "lane" };
  const frame = ensureFrame(root, lang, actions);
  const [, day, top, list] = frame.children;
  const [search, filters] = top.children;
  filters.setAttribute("aria-label", t(lang, "wk.filters"));
  mount(day, periodSignature(tkState, vm.period, lang, openKey === "days", brands), () => periodNodes(tkState, vm.period ?? null, lang, actions, openKey === "days", brands));
  mount(filters, filterSignature(vm, lang, openKey, brands), () => filterNodes(vm, lang, actions, openKey, brands));
  syncSearch(search, vm.q, lang);
  mount(list, JSON.stringify([vm, lang, copy, brands]), () => listNodes(vm, lang, actions, copy, brands));
}
