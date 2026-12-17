// src/owner-dashboard/v2/activityview.js
//
// Draws the Activity tab (activity.js's view model) into the side panel. DOM code, same text-safety rule
// as every v2 view: plain text nodes only. Rows, seq numbers, paths, commands and outputs are drawn as
// the server sent them (already redacted, folded and bounded there); nothing here parses markup.
//
// The feed's rows are chronological; this tab shows them NEWEST FIRST. A command or tool call and the
// output rows that follow it are shown as one block (command above, outputs below) and the BLOCKS are
// what is reversed — grouping is adjacency only, no inference about what a row means.
//
// The tab lives in stable slots: the sticky bar (the filter row: buttons and what is worth saying about the feed),
// the floating "N new" button, the list and the "older" note are separate nodes. The bar
// sticks under the tab bar while the panel scrolls. The list is updated row by row by its key — a new row is inserted at its display place, a row
// whose content changed is replaced, everything else keeps its DOM node, so a poll that only changes the
// count (or adds one event at the top) never destroys a text selection or the scroll position.
//
// A row is two lines: the head (time, then the event number, then the type code at the right edge) and
// the body below it. A state change is the same two lines on a rule across the whole row; a gap / an
// unloaded hole is a line of its own. Only rows that are new since the previous draw carry the 120 ms
// fade (`act-in`). A worker's message (MSG) is drawn as Markdown (markdown.js, nodes only).
//
// Following the newest rows is the default; further down new rows wait, and the floating "↑ N" button is the
// way back to the top (242b round 7 removed the old 动 / 静 mark: the count says the state, and on an ended run
// there is nothing that could move at all).

import { chevron, h, mount } from "./views.js";
import { formatClock, formatEventTime, t, tn } from "./i18n.js";
import { renderMarkdown } from "./markdown.js";
import { msOf } from "./model.js";
import { ACTIVITY_FILTERS, activityRangeLabel, activityRef, activitySeqLabel } from "./activity.js";

const RT_WORDS = new Set(["initialized", "streaming", "provider_retry", "process_active", "files_changed", "serve_active"]);
// The stream status's tone classes are a constant table (the literal-class guard reads it).
const ACT_STATUS_CLASS = Object.freeze({ stale: "act-status-stale" });
const rtWord = (status, lang) => t(lang, RT_WORDS.has(status) ? `sb.a.rt.${status}` : "sb.a.rt.unknown");

/** The stable pieces of one Activity host: created once, updated independently afterwards. */
const frames = new WeakMap();
/** The signature of a row's rendered content, and the list's rows, so unchanged rows are kept. */
const rowSignatures = new WeakMap();

const timeText = (iso) => formatEventTime(msOf(iso));

const classOf = (node, name) => typeof node.className === "string" && node.className.split(" ").includes(name);
const removeClass = (node, name) => {
  if (!classOf(node, name)) return;
  node.className = node.className.split(" ").filter((cls) => cls !== "" && cls !== name).join(" ");
};

/** The seq range a row covers, for the anchor fallback and the "is this really new?" fade rule. */
const validRange = (seq) => Number.isInteger(seq) && seq > 0;
const rangeOf = (row) => {
  if (row.row === "event") return validRange(row.seq) ? { from: row.seq, to: row.seq } : null;
  return validRange(row.fromSeq) && validRange(row.toSeq) ? { from: row.fromSeq, to: row.toSeq } : null;
};
const rangeAttrs = (row) => {
  const range = rangeOf(row);
  return range === null ? {} : { "data-range-from": range.from, "data-range-to": range.to };
};

/** Does a row's range overlap anything that was already on screen before this draw? */
const overlapsPrevious = (row, ranges) => {
  const range = rangeOf(row);
  if (range === null) return false;
  return ranges.some((old) => old.from <= range.to && range.from <= old.to);
};

/** How tall the newest row of the list is right now (0 when there is none, or the node cannot tell). */
export function newestRowHeight(host) {
  const height = frames.get(host)?.list.children[0]?.offsetHeight;
  return Number.isFinite(height) ? height : 0;
}

/** The first descendant carrying this focus key (the same search works in a real DOM and a fake one). */
function findByFocusKey(node, key) {
  if (typeof node.getAttribute === "function" && node.getAttribute("data-fk") === key) return node;
  for (const child of node.children ?? []) {
    if (child instanceof Object && child.nodeType === 1) {
      const found = findByFocusKey(child, key);
      if (found !== null) return found;
    }
  }
  return null;
}

// ===== cells =====

function seqCell(row, runId, actions) {
  if (row.row === "fold" || row.row === "gap" || row.row === "unloaded") {
    return h("span", { class: "act-seq mono", text: activityRangeLabel(row.fromSeq, row.toSeq) ?? "#?" });
  }
  if (row.seqState !== "ok" || !Number.isInteger(row.seq)) {
    return h("span", { class: "act-seq mono", text: row.seq === null ? "#?" : activitySeqLabel(row.seq) });
  }
  const ref = activityRef(runId, row.seq);
  return h("button", {
    type: "button",
    class: "act-seq act-seq-btn mono",
    title: ref,
    "data-fk": `act-seq:${row.key}`,
    on: { click: () => actions.copyEventCode(runId, row.seq, row.key) },
    text: activitySeqLabel(row.seq),
  });
}

/** The head line of a row: the time, the event number, its marks, and the type code at the right edge (CSS). */
const headLine = (row, runId, lang, actions, ts) => h(
  "div",
  { class: "act-meta" },
  h("span", { class: "act-time", text: timeText(ts) }),
  seqCell(row, runId, actions),
  tagNodes(row, lang),
  h("span", { class: "act-code", text: row.code }),
);

const tagNodes = (row, lang) => [
  row.seqState === "missing" ? h("span", { class: "tag", text: t(lang, "at.noSeq") }) : null,
  row.seqState === "conflict" ? h("span", { class: "tag tag-warn", text: t(lang, "sb.a.seqConflict") }) : null,
];

/** A message: its first lines (the server's own excerpt) or the full text once it has been asked for. */
function messageBody(row, lang, actions) {
  if (row.full !== null) return fullBlock(row, lang, actions);
  const lines = Array.isArray(row.body?.head) ? row.body.head : [];
  const total = Number.isInteger(row.body?.totalLines) ? row.body.totalLines : lines.length;
  return h(
    "div",
    { class: "act-msg" },
    renderMarkdown(lines.join("\n"), h),
    row.truncated || total > lines.length
      ? h(
        "button",
        { type: "button", class: "act-more", "data-fk": `act-full:${row.key}`, on: { click: () => actions.openActivityFull(row.key) }, text: t(lang, "sb.a.more") },
      )
      : null,
  );
}

/** An output / error output: a line count folded, head + tail + total when open. */
function outputBody(row, lang, actions) {
  if (row.full !== null) return fullBlock(row, lang, actions);
  const body = row.body ?? {};
  const total = Number.isInteger(body.totalLines) ? body.totalLines : 0;
  if (!row.expanded) {
    return h(
      "button",
      { type: "button", class: "act-fold-btn", "aria-expanded": "false", "data-fk": `act-open:${row.key}`, on: { click: () => actions.toggleActivityRow(row.key) } },
      chevron(false),
      h("span", { text: tn(lang, "sb.a.lines", total) }),
    );
  }
  const head = Array.isArray(body.head) ? body.head : [];
  const tail = Array.isArray(body.tail) ? body.tail : [];
  return h(
    "div",
    { class: "act-out" },
    h(
      "button",
      { type: "button", class: "act-fold-btn", "aria-expanded": "true", "data-fk": `act-open:${row.key}`, on: { click: () => actions.toggleActivityRow(row.key) } },
      chevron(true),
      h("span", { text: tn(lang, "sb.a.lines", total) }),
    ),
    head.map((line) => h("div", { class: "act-line", text: line })),
    body.omittedLines === null
      ? h("p", { class: "act-omitted muted", text: t(lang, "sb.a.omittedUnknown") })
      : body.omittedLines > 0
        ? h("p", { class: "act-omitted muted", text: t(lang, "sb.a.omitted", { n: body.omittedLines }) })
        : null,
    tail.length > 0 ? h("div", { class: "act-tail" }, tail.map((line) => h("div", { class: "act-line", text: line }))) : null,
    row.truncated
      ? h("button", { type: "button", class: "act-more", "data-fk": `act-full:${row.key}`, on: { click: () => actions.openActivityFull(row.key) }, text: t(lang, "sb.a.openFull") })
      : null,
  );
}

/** Errors are always open (the server's error line and its full text); there is no collapse control. */
function errorBody(row, isolation, lang, actions) {
  if (row.full !== null) return fullBlock(row, lang, actions);
  return h(
    "div",
    { class: "act-err" },
    h("div", { class: "act-line", text: row.summary }),
    row.phase === null ? null : h("p", { class: "act-omitted muted" }, h("span", { text: `${t(lang, "sb.a.phase")} ` }), h("span", { class: "mono", text: row.phase })),
    row.text === undefined || row.text === "" || row.text === row.summary ? null : h("pre", { class: "act-pre mono", text: row.text }),
    row.truncated ? h("button", { type: "button", class: "act-more", "data-fk": `act-full:${row.key}`, on: { click: () => actions.openActivityFull(row.key) }, text: t(lang, "sb.a.openFull") }) : null,
    isolation,
  );
}

/** The isolation fields of an error (the same closed projection the detail's diagnosis uses). */
function isolationNode(fields, lang) {
  if (fields === null || typeof fields !== "object") return null;
  const rows = [];
  for (const [key, label] of [["reason", "sb.iso.reason"], ["destination", "sb.iso.destination"], ["reportedPath", "sb.iso.reported"], ["resolvedPath", "sb.iso.resolved"], ["physicalLanding", "sb.iso.physicalLanding"], ["escapedAt", "sb.iso.escapedAt"]]) {
    if (typeof fields[key] === "string" && fields[key] !== "") {
      rows.push(h("div", { class: "detail-row" }, h("dt", { text: t(lang, label) }), h("dd", { class: "mono", text: fields[key] })));
    }
  }
  return rows.length === 0 ? null : h("dl", { class: "detail-list act-isolation" }, rows);
}

/** The close / paging controls of an opened full text (always present, even for one page or a failure). */
function fullPager(row, lang, actions) {
  const full = row.full;
  const ready = full.state === "ready";
  const busy = full.state === "loading";
  const total = Number.isInteger(full.totalPages) ? full.totalPages : null;
  // While a page is loading the buttons stay focusable (no disabled): replacing the row must be able to
  // put the keyboard focus back on the same data-fk control. The feed ignores a second click while busy.
  const prevDisabled = busy ? null : (ready ? full.page <= 1 : true);
  const nextDisabled = busy ? null : (ready ? (total === null || full.page >= total) : true);
  return h(
    "div",
    { class: "act-pager", "aria-busy": busy ? "true" : null },
    h("button", {
      type: "button",
      class: "act-page-btn",
      disabled: prevDisabled ? true : null,
      "data-fk": `act-prev:${row.key}`,
      on: { click: () => actions.activityFullPage(row.key, -1) },
      text: t(lang, "sb.a.prev"),
    }),
    h("span", { class: "act-page mono", text: Number.isInteger(full.page) && (ready || total !== null) ? t(lang, "sb.a.page", { n: full.page, total: total ?? "?" }) : "" }),
    h("button", {
      type: "button",
      class: "act-page-btn",
      disabled: nextDisabled ? true : null,
      "data-fk": `act-next:${row.key}`,
      on: { click: () => actions.activityFullPage(row.key, 1) },
      text: t(lang, "sb.a.next"),
    }),
    h("button", {
      type: "button",
      class: "act-page-btn",
      "data-fk": `act-close-full:${row.key}`,
      on: { click: () => actions.closeActivityFull(row.key) },
      text: t(lang, "sb.a.closeFull"),
    }),
  );
}

/** An opened full text (one page at a time; the route's own page count). It REPLACES the row's summary. */
function fullBlock(row, lang, actions) {
  const full = row.full;
  if (full.state === "loading") {
    return h("div", { class: "act-full-block" }, h("p", { class: "muted", text: t(lang, "sb.a.fullLoading") }), fullPager(row, lang, actions));
  }
  if (full.state === "failed") {
    return h("div", { class: "act-full-block" }, h("p", { class: "tone-warn", text: t(lang, "sb.a.fullFailed") }), fullPager(row, lang, actions));
  }
  return h(
    "div",
    { class: "act-full-block" },
    row.code === "MSG" ? renderMarkdown(full.text, h) : h("pre", { class: "act-pre mono act-full-text", text: full.text }),
    fullPager(row, lang, actions),
  );
}

function thinkingBody(row, lang, actions) {
  const toggleBtn = (expanded) => h(
    "button",
    {
      type: "button",
      class: "act-fold-btn act-think-btn",
      "aria-expanded": expanded ? "true" : "false",
      "data-fk": `act-open:${row.key}`,
      on: { click: () => actions.toggleActivityRow(row.key) },
    },
    chevron(expanded),
    h("span", { class: "act-think-label", text: t(lang, "sb.a.thinking") }),
    !expanded && typeof row.summary === "string" && row.summary !== ""
      ? h("span", { class: "act-think-sum", text: row.summary })
      : null,
  );
  if (!row.expanded) return toggleBtn(false);
  return h(
    "div",
    { class: "act-think" },
    toggleBtn(true),
    h("pre", { class: "act-pre act-think-text", text: row.text ?? row.summary ?? "" }),
    row.truncated ? h("p", { class: "act-omitted muted", text: t(lang, "sb.a.truncated") }) : null,
  );
}

function eventBody(row, lang, actions) {
  if (row.code === "MSG") return messageBody(row, lang, actions);
  if (row.code === "OUT") return outputBody(row, lang, actions);
  if (row.code === "ERR") return errorBody(row, isolationNode(row.isolation, lang), lang, actions);
  if (row.code === "THINK") return thinkingBody(row, lang, actions);
  if (row.code === "WRITE") {
    const stats = Number.isInteger(row.added) && Number.isInteger(row.deleted) ? `+${row.added} −${row.deleted}` : t(lang, "sb.a.writeUnknown");
    return h("div", { class: "act-summary" }, h("span", { class: "act-path mono", text: row.path ?? "" }), h("span", { class: "act-stats mono", text: ` · ${stats}` }));
  }
  if (row.code === "CMD") {
    // Once the full command has been fetched it replaces the one-line summary (not shown beside it).
    if (row.full !== null) return fullBlock(row, lang, actions);
    return h(
      "div",
      { class: "act-summary" },
      h("span", { class: "mono", text: row.summary }),
      Number.isInteger(row.exitCode) ? h("span", { class: "mono act-exit", text: ` · ${t(lang, "sb.d.exit", { n: row.exitCode })}` }) : null,
      row.truncated
        ? h("button", { type: "button", class: "act-more", "data-fk": `act-full:${row.key}`, on: { click: () => actions.openActivityFull(row.key) }, text: t(lang, "sb.a.openFull") })
        : null,
    );
  }
  return h("div", { class: "act-summary" }, h("span", { text: row.code === "TOOL" ? row.summary : "" }));
}

// ===== display order =====

/**
 * The rows in display order. The feed's rows are chronological; a command or tool call and the
 * consecutive output rows right after it are one block (so the reversal cannot put an output above its
 * command; thinking rows in between do not break that block), every other row is a block of its own,
 * and the blocks are reversed — newest first.
 */
function displayOrder(rows) {
  const blocks = [];
  const opensBlock = (row) => row.row === "event" && (row.code === "CMD" || row.code === "TOOL");
  const isThink = (row) => row.row === "event" && row.code === "THINK";
  for (const row of rows) {
    if (!opensBlock(row) && row.row === "event" && row.code === "OUT") {
      let target = blocks.length - 1;
      while (target >= 0 && blocks[target].length === 1 && isThink(blocks[target][0])) target -= 1;
      if (target >= 0 && opensBlock(blocks[target][0])) {
        for (const extra of blocks.splice(target + 1)) blocks[target].push(...extra);
        blocks[target].push(row);
        continue;
      }
    }
    blocks.push([row]);
  }
  return blocks.reverse().flat();
}

// ===== rows =====

function rowSignature(row, lang) {
  return JSON.stringify([row, lang, new Date().toDateString()]); // the day: a time shows its date once it is not today
}

function eventRow(row, runId, lang, actions, fresh) {
  return h(
    "li",
    { class: `act-row${fresh ? " act-in" : ""}`, "data-act-key": row.key, ...rangeAttrs(row) },
    headLine(row, runId, lang, actions, row.ts),
    h("div", { class: "act-body" }, eventBody(row, lang, actions)),
  );
}

function stateRow(row, runId, lang, actions, fresh) {
  const label = row.from === null ? row.to : `${row.from} → ${row.to}`;
  return h(
    "li",
    { class: `act-row act-state${fresh ? " act-in" : ""}`, "data-act-key": row.key, ...rangeAttrs(row) },
    headLine(row, runId, lang, actions, row.ts),
    h("div", { class: "act-body" }, h("span", { text: label }), row.reason === null ? null : h("span", { class: "muted", text: ` · ${row.reason}` })),
  );
}

function foldRow(row, lang, fresh) {
  return h(
    "li",
    { class: `act-row act-fold${fresh ? " act-in" : ""}`, "data-act-key": row.key, ...rangeAttrs(row) },
    h(
      "div",
      { class: "act-meta" },
      h("span", { class: "act-time", text: timeText(row.fromTs) }),
      h("span", { class: "act-seq mono", text: activityRangeLabel(row.fromSeq, row.toSeq) ?? "#?" }),
      tagNodes(row, lang),
      h("span", { class: "act-code", text: row.code }),
    ),
    h("div", { class: "act-body" }, h("span", { class: "act-fold-sum mono" }, chevron(false), h("span", { text: tn(lang, "sb.a.rtEvents", row.count) })), h("span", { class: "muted", text: ` · ${rtWord(row.status, lang)}` })),
  );
}

function gapRow(row, lang, fresh) {
  return h(
    "li",
    { class: `act-gap${fresh ? " act-in" : ""}`, "data-act-key": row.key, ...rangeAttrs(row) },
    h("span", { class: "act-gap-text mono" }, h("span", { text: activityRangeLabel(row.fromSeq, row.toSeq) ?? "" }), h("span", { text: ` ${t(lang, "sb.a.missing")}` })),
  );
}

/** A hole the catch-up did not reach: it says which range is missing and offers a fresh reload. */
function unloadedRow(row, lang, actions, fresh) {
  return h(
    "li",
    { class: `act-unloaded${fresh ? " act-in" : ""}`, "data-act-key": row.key, ...rangeAttrs(row) },
    h(
      "span",
      { class: "act-unloaded-text mono" },
      h("span", { text: t(lang, "sb.a.unloadedPrefix") }),
      h("span", { text: activityRangeLabel(row.fromSeq, row.toSeq) ?? "" }),
      h("span", { text: ` ${t(lang, "sb.a.unloaded")}` }),
    ),
    h("button", {
      type: "button",
      class: "act-reload-btn",
      "data-fk": `act-reload:${row.key}`,
      on: { click: () => actions.reloadActivity() },
      text: t(lang, "sb.a.reload"),
    }),
  );
}

function rowNode(row, runId, lang, actions, fresh) {
  if (row.row === "gap") return gapRow(row, lang, fresh);
  if (row.row === "unloaded") return unloadedRow(row, lang, actions, fresh);
  if (row.row === "fold") return foldRow(row, lang, fresh);
  if (row.code === "STATE") return stateRow(row, runId, lang, actions, fresh);
  return eventRow(row, runId, lang, actions, fresh);
}

// ===== the tab's stable slots =====

function ensureFrame(host) {
  const current = frames.get(host);
  if (current !== undefined && host.children.length === 1 && host.children[0] === current.root) return current;
  const filter = h("div", { class: "act-filter-slot" });
  const pill = h("div", { class: "act-pill-slot" });
  const hidden = h("div", { class: "act-hidden-slot" });
  const problem = h("div", { class: "act-problem-slot" });
  const empty = h("div", { class: "act-empty-slot" });
  const list = h("ol", { class: "act-list", "data-act-list": "" });
  const older = h("div", { class: "act-older-slot" });
  // The sticky bar is ONE node under the tab root (a wrapper as tall as the bar would leave sticky no room to stick
  // in): the filter row, and beside it the slot of the floating "N new" button. The "older" note stays below the
  // list, where the older rows are.
  // The filter row (with what is worth saying about the feed) is the sticky bar under the tab bar:
  // it stays in view however far the list is read, and the floating "N new" button hangs from it.
  const root = h("div", { class: "act" }, h("div", { class: "act-sticky" }, filter, pill), hidden, problem, h("div", { class: "act-scroll" }, empty, list, older));
  host.replaceChildren(root);
  const frame = { root, filter, pill, hidden, problem, empty, list, older, nodes: new Map(), keys: new Set(), ranges: [], runId: null };
  frames.set(host, frame);
  return frame;
}

/**
 * Update only the rows that changed, by key:
 *   - an unchanged row keeps its node (a text selection inside it survives);
 *   - a changed row is replaced, and if the keyboard focus was inside it the same `data-fk` control is
 *     focused again in the new row;
 *   - a new row is inserted (and gets the 120 ms fade only when its seq range is really new — a row
 *     that was merely merged, extended or given a new key does not replay it);
 *   - rows after a replacement are not re-inserted.
 */
function syncRows(frame, vm, lang, actions) {
  if (frame.runId !== vm.runId) {
    frame.nodes = new Map();
    frame.keys = new Set();
    frame.ranges = [];
    frame.runId = vm.runId;
    frame.list.replaceChildren();
  }
  const previousKeys = frame.keys;
  const previousRanges = frame.ranges;
  const nextNodes = new Map();
  let changed = false;
  const desired = displayOrder(vm.rows).map((row) => {
    const signature = rowSignature(row, lang);
    const existing = frame.nodes.get(row.key);
    if (existing !== undefined && rowSignatures.get(existing) === signature) {
      removeClass(existing, "act-in"); // the fade belongs to the draw that added it, not to a later poll
      nextNodes.set(row.key, existing);
      return existing;
    }
    const fresh = !previousKeys.has(row.key) && !overlapsPrevious(row, previousRanges);
    const node = rowNode(row, vm.runId, lang, actions, fresh);
    rowSignatures.set(node, signature);
    nextNodes.set(row.key, node);
    changed = true;
    return node;
  });
  // Capture the keyboard focus before removing a replaced row, then find the same control in the new row.
  const focusToRestore = [];
  const active = typeof document !== "undefined" ? document.activeElement : null;
  if (active !== null && active !== undefined && typeof active.getAttribute === "function") {
    for (const [key, oldNode] of frame.nodes) {
      if (nextNodes.get(key) === oldNode) continue;
      if (typeof oldNode.contains === "function" && oldNode.contains(active)) {
        const focusKey = active.getAttribute("data-fk");
        if (focusKey !== null) focusToRestore.push([key, focusKey]);
      }
    }
  }
  // Remove the nodes that are gone or replaced; the rows after them are not touched.
  for (const [key, oldNode] of frame.nodes) {
    if (nextNodes.get(key) !== oldNode && oldNode.parentNode === frame.list) {
      frame.list.removeChild(oldNode);
      changed = true;
    }
  }
  // Place the desired nodes. A node already at its position is not moved or re-inserted.
  for (let index = 0; index < desired.length; index += 1) {
    const node = desired[index];
    if (frame.list.children[index] === node) continue;
    frame.list.insertBefore(node, frame.list.children[index] ?? null);
    changed = true;
  }
  while (frame.list.children.length > desired.length) {
    frame.list.removeChild(frame.list.children[desired.length]);
    changed = true;
  }
  for (const [key, focusKey] of focusToRestore) {
    const node = nextNodes.get(key);
    const target = node === undefined ? null : findByFocusKey(node, focusKey);
    if (target !== null) target.focus({ preventScroll: true });
  }
  frame.nodes = nextNodes;
  frame.keys = new Set(vm.rows.map((row) => row.key));
  frame.ranges = vm.rows.map(rangeOf).filter((range) => range !== null);
  return changed;
}

/**
 * What is worth saying about the feed, in words: it went stale, it ended, it is only being polled, it is loading, the
 * link is not valid. A feed that is simply live says nothing (the top bar already says Live).
 */
function statusText(vm, lang) {
  if (vm.freshness.kind === "live") return null;
  if (vm.freshness.kind === "ended") return t(lang, "sb.a.ended", { n: vm.total });
  if (vm.freshness.kind === "stale") return vm.freshness.sinceMs === null ? t(lang, "fresh.staleNoTime") : t(lang, "fresh.stale", { time: formatClock(vm.freshness.sinceMs) });
  if (vm.freshness.kind === "polling") return t(lang, "fresh.polling");
  return t(lang, vm.problem === "unauthorized" ? "state.unauthorized" : "fresh.loading");
}

/** The notes between the filters and the edge of the row: the feed's status (when it has something to say) and the copy result. */
function notesNode(vm, lang, sui) {
  const copy = sui.eventCopy ?? null;
  const status = statusText(vm, lang);
  const notes = [
    status === null ? null : h("span", { class: ["act-status mono", ACT_STATUS_CLASS[vm.freshness.kind] ?? null].filter(Boolean).join(" "), role: "status", text: status }),
    // Some events between were not loaded: said beside the filters while the reader is held at a place.
    vm.newCountExact === false && !vm.following ? h("span", { class: "muted act-new-note", text: t(lang, "sb.a.newEventsHole") }) : null,
    copy === null
      ? null
      : copy.result === "ok"
        ? h("span", { class: "copy-status", role: "status", text: t(lang, "at.copied") })
        // The clipboard refused: the full reference is shown (and selected by the app) so Ctrl+C works.
        : h(
          "span",
          { class: "copy-status" },
          h("span", { text: `${t(lang, "at.copyFailed")} ` }),
          h("code", { class: "ref mono", "data-ref": `event-copy:${copy.key}`, text: copy.ref }),
        ),
  ].filter((node) => node !== null);
  return notes.length === 0 ? null : h("div", { class: "act-notes" }, notes);
}

/** The ONE row of the sticky bar: the filters and what is worth saying about the feed. */
function filterRow(vm, lang, sui, actions) {
  const buttons = [];
  for (const filter of ACTIVITY_FILTERS) {
    buttons.push(h("button", {
      type: "button",
      class: "act-filter-btn",
      "aria-pressed": vm.filter === filter ? "true" : "false",
      "data-fk": `act-filter:${filter}`,
      on: { click: () => actions.setActivityFilter(filter) },
      text: t(lang, `sb.a.filter.${filter}`),
    }));
  }
  return h("div", { class: "act-filter" }, h("div", { class: "act-filter-group", role: "group", "aria-label": t(lang, "sb.a.filters") }, buttons), notesNode(vm, lang, sui));
}

/**
 * The floating "↑ N new events" button: only while paused and something is waiting (or the transcript was replaced). It is
 * out of the flow (CSS: absolute under the sticky bar), so it never takes room and nothing below it moves.
 */
function newEventsButton(vm, lang, actions) {
  // Paused when a reset replaced the transcript: the new table waits aside — even with as many rows as the old one
  // and a page that never scrolls, the way in is a click here: the one resume control since 242b round 7.
  const showWaiting = !vm.following && (vm.replaced === true || vm.newCount > 0 || vm.newCountExact === false);
  if (!showWaiting) return null;
  return h("button", {
    type: "button",
    class: "act-new-btn",
    "data-fk": "act-resume",
    on: { click: () => actions.resumeActivity() },
    text: vm.replaced === true
      ? t(lang, "sb.a.replaced")
      : t(lang, vm.newCountExact === false ? "sb.a.newEventsPlus" : "sb.a.newEvents", { n: vm.newCount }),
  });
}

function olderNote(vm, lang) {
  if (vm.older === null || vm.older.available === true || vm.older.reason === null) return null;
  const key = vm.older.reason === "unnumbered" ? "sb.a.olderUnnumbered" : vm.older.reason === "capped" ? "sb.a.olderCapped" : null;
  return key === null ? null : h("p", { class: "muted act-older", text: t(lang, key) });
}

/**
 * The way to the older rows that does not depend on the panel scrolling at all: a button at the
 * list's end, drawn whenever the server says an older page exists. (Reaching the bottom by scrolling
 * is the other entry; a list that never fills the panel can never get there.)
 */
function olderButton(vm, lang, actions) {
  if (vm.older === null || vm.older.available !== true) return null;
  return h("button", {
    type: "button",
    class: "act-reload-btn",
    "data-fk": "act-older",
    on: { click: () => actions.loadOlderActivity() },
    text: t(lang, "sb.a.loadOlder"),
  });
}

function problemNode(vm, lang) {
  if (vm.phase !== "error") return null;
  return h("p", { class: "message", role: "status", text: t(lang, vm.problem === "notFound" ? "sb.notFound" : vm.problem === "unauthorized" ? "state.unauthorized" : vm.problem === "network" ? "state.network" : "state.server") });
}

/**
 * Draw / update the Activity tab inside `host`. The bar, the floating button, the notes, the list are separate slots:
 * only the slot whose content changed is redrawn, and the list keeps every unchanged row's DOM node.
 *
 * @returns {boolean} true when something visible changed
 */
export function renderActivity(host, vm, lang, sui, actions) {
  const frame = ensureFrame(host);
  let changed = false;
  // The bar's signature is what it says (not the live counters): a new event never rebuilds the filter buttons.
  changed = mount(
    frame.filter,
    JSON.stringify(["bar", vm.filter, vm.following, statusText(vm, lang), vm.freshness.kind, vm.newCountExact === false, sui.eventCopy ?? null, lang]),
    () => [filterRow(vm, lang, sui, actions)],
  ) || changed;
  changed = mount(frame.pill, JSON.stringify(["pill", vm.following, vm.newCount, vm.newCountExact, vm.replaced, lang]), () => [newEventsButton(vm, lang, actions)]) || changed;
  const hidden = vm.filter !== "all" && vm.hiddenFiltered > 0
    ? h("p", { class: "muted act-hidden", text: t(lang, "sb.a.filtered", { n: vm.hiddenFiltered }) })
    : null;
  changed = mount(frame.hidden, JSON.stringify(["hidden", vm.filter, vm.hiddenFiltered, lang]), () => (hidden === null ? [] : [hidden])) || changed;
  const problem = problemNode(vm, lang);
  changed = mount(frame.problem, JSON.stringify(["problem", vm.phase, vm.problem, lang]), () => (problem === null ? [] : [problem])) || changed;
  const empty = vm.phase === "ready" && vm.rows.length === 0 ? h("p", { class: "empty", text: t(lang, "sb.a.empty") }) : null;
  changed = mount(frame.empty, JSON.stringify(["empty", vm.phase, vm.rows.length, lang]), () => (empty === null ? [] : [empty])) || changed;
  changed = syncRows(frame, vm, lang, actions) || changed;
  const older = olderNote(vm, lang);
  const loadOlder = olderButton(vm, lang, actions);
  changed = mount(frame.older, JSON.stringify(["older", vm.older, lang]), () => [older, loadOlder]) || changed;
  return changed;
}
