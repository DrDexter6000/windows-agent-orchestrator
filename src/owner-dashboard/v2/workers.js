// src/owner-dashboard/v2/workers.js
//
// The Workers page, as pure functions: no DOM, no globals, no network. Importable from Node (the
// tests feed it the server's real output). Language never enters here: the view models are
// language-free data, the views pick the words (i18n.js).
//
// Input is the three bodies of ONE publication — /api/overview (project and lane names),
// /api/workers (the rows of the default range) and /api/attention (what each row's attentionIds
// stand for) — plus the page's own view state (filters + the open run, kept in the URL fragment).
// Nothing here rewrites worker text and nothing is made up: a fact the row does not carry (a file
// count, a review verdict, how long a delivery has waited) is simply not shown on a card; the side
// panel has it.

import {
  TASK_TYPES, STATUS_VALUES, HEALTH_VALUES, SEARCH_MAX, cleanQuery, lanesOf, msOf, shortCommit, trackFromRow,
  buildAttention, isValidProject, projectNamesOf, parseHash, formatHash, emptyPageState,
  NO_ATTACHMENT, attachmentsOf, deliveryFactsOfRow, groupStatusOf, phaseOf, runStatusOf,
} from "./model.js";

// The filter value sets are the page fragment's grammar (model.js); re-exported here for the list code.
export { STATUS_VALUES, HEALTH_VALUES, SEARCH_MAX, cleanQuery };

const FILTER_KEYS = Object.freeze(["project", "lane", "type", "status", "health"]);
/** The order the filter row is drawn and written in. */
export const FILTER_ORDER = FILTER_KEYS;

const TERMINAL = new Set(["completed", "failed", "aborted", "timed_out"]);

/** The type chips: every type the interface knows (All is the unset chip). */
export const TYPE_CHIPS = Object.freeze([...TASK_TYPES]);
/** The status chips: going (running or dispatching), waiting for the Lead, done, failed, stopped. */
export const STATUS_CHIPS = Object.freeze(["running", "decide", "completed", "failed", "stopped"]);
/** A review seat's verdict: the closed set the server sends. */
const Q1_VALUES = Object.freeze(["PASS", "PASS_WITH_NOTES", "FIX_FIRST"]);
/** Open attention kinds that mean "the delivery / review is not settled yet". */

const text = (value) => (typeof value === "string" && value.length > 0 ? value : null);
const isObject = (value) => value !== null && typeof value === "object";

/** Ascending compare of two nullable numbers, null last. */
function ascNullLast(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/** Descending compare of two nullable numbers, null last. */
function descNullLast(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ===== the view state and its place in the fragment =====

/** No filter, no search, nothing open (the project filter is the one a Map link brings). */
export const emptyView = (project = null) => ({ project, lane: null, type: null, status: null, health: null, q: "", run: null });

const SHAPES = {
  project: isValidProject,
  lane: (value) => /^[A-Za-z0-9._-]{1,128}$/.test(value),
  type: (value) => TASK_TYPES.includes(value),
  status: (value) => STATUS_VALUES.includes(value),
  health: (value) => HEALTH_VALUES.includes(value),
  run: (value) => /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/.test(value),
};

/**
 * The History list's state out of a fragment: model.parseHash reads the whole page state (old
 * "#workers…" links included); only when the hash names the History page are its filters the
 * list's state.
 */
export function parseWorkersHash(hash) {
  const state = parseHash(hash);
  if (state.page !== "hist") return emptyView();
  return { project: state.project, lane: state.lane, type: state.type, status: state.status, health: state.health, q: state.q, run: state.run };
}

/** The canonical fragment of a History state (the page state's History-only writing). */
export function formatWorkersHash(view) {
  return formatHash({ ...emptyPageState("hist"), ...view, page: "hist" });
}

/** True when any filter or search is set (the open run is not a filter). */
export const hasFilters = (view) => FILTER_KEYS.some((key) => view[key] !== null) || cleanQuery(view.q) !== "";

// ===== rows =====

/**
 * The status of a row, from what the server bound (model.phaseOf). Starting is the server's own stage
 * ("starting"); Running needs the state "running" (or the stage "active"). A run that is pending / submitted
 * — or of a state the transcript cannot tell — with NO bound stage is none of them: "unknown" (plan A6: no
 * stage is made up, and no start is invented). No filter option matches "unknown"; it stays in the Running group.
 */
const statusOf = (row) => phaseOf(row.state, row.stage);

/** A running-group row is one that has not ended; a state the transcript cannot tell stays there, unclaimed. */
const isFinished = (row) => TERMINAL.has(row.state);

/** The row's project slug, from either shape the server sends ({slug, name} or the bare slug). */
const rowProjectSlug = (row) => (typeof row.project === "string" ? row.project : text(row.project?.slug));

/** `attached`: model.attachmentsOf of the page's attention (null: not known, so "waiting" matches nothing). */
function matches(row, view, attached = null) {
  if (view.project !== null) {
    const slug = rowProjectSlug(row);
    if (slug !== null && slug !== view.project) return false; // no project on the row: the server already narrowed the list — keep it
  }
  if (view.lane !== null && row.laneKey !== view.lane) return false;
  if (view.type !== null && (TASK_TYPES.includes(row.taskType) ? row.taskType : "untyped") !== view.type) return false;
  if (view.status !== null) {
    const status = statusOf(row);
    if (view.status === "running") {
      if (status !== "running" && status !== "starting") return false;
    } else if (view.status === "decide") {
      // The same question every square asks (runStatusOf.waiting): a decide item hangs on the run.
      if (attached === null || attached.get(row.runId)?.decide !== true) return false;
    } else if (status !== view.status) return false;
  }
  if (view.health !== null && row.liveness !== view.health) return false;
  const q = cleanQuery(view.q).toLowerCase();
  if (q !== "") {
    const commit = typeof row.delivery?.commit === "string" ? row.delivery.commit : "";
    const title = typeof row.title === "string" ? row.title.toLowerCase() : "";
    const lane = typeof row.laneKey === "string" ? row.laneKey.toLowerCase() : "";
    if (!String(row.runId).toLowerCase().includes(q) && !title.includes(q) && !lane.includes(q) && !(commit !== "" && commit.startsWith(q))) return false;
  }
  return true;
}

/** The delivery summary of a finished card (only facts the row carries). */
function deliveryOf(row) {
  const delivery = row.delivery;
  if (!isObject(delivery)) return null;
  const acceptance = delivery.acceptance?.status ?? null;
  // Settled and not decided: the facts the status reads (model.deliveryFactsOfRow), so the words and
  // this summary cannot disagree about what is waiting.
  const waiting = deliveryFactsOfRow(delivery).awaiting;
  let decision = null;
  if (acceptance === "accepted") decision = "adopted";
  else if (acceptance === "rejected") decision = "rejected";
  // Only a delivery whose branch is still there can wait for the Lead (the attention rule's own
  // premise). branchPresent false: taken back. null: not visible — said, never invented.
  else if (waiting && delivery.branchPresent === true) decision = "awaiting";
  const reason = delivery.settlement?.reason;
  const branch = typeof delivery.branchPresent === "boolean" ? (delivery.branchPresent ? "present" : "taken") : delivery.branchPresent === null ? "hidden" : null;
  return {
    commit: shortCommit(delivery.commit),
    changedCount: Number.isInteger(delivery.changedCount) && delivery.changedCount >= 0 ? delivery.changedCount : null,
    verification: text(delivery.verification?.status),
    decision,
    branch: waiting ? branch : null,
    problem: reason === "packaging_failed" || reason === "isolation_failed" ? reason : null,
  };
}

const attachmentIn = (attached, runId) => attached.get(runId) ?? NO_ATTACHMENT;

/**
 * The ONE status of a /api/workers row (model.runStatusOf) with what hangs on it. A row the page does not
 * list (`{}`) is a run about which only the attachment is known: the item's own word, in the attention colour.
 */
const rowStatusOf = (row, attachment) => runStatusOf({
  state: row.state, stage: row.stage, liveness: row.liveness,
  decideAttached: attachment.decide, anomalyKind: attachment.anomalyKind, delivery: deliveryFactsOfRow(row.delivery),
});

/** `attached`: model.attachmentsOf of the page's attention (the decide / anomaly items hanging on each run). */
function cardOf(row, refMs, attached) {
  const attachment = attachmentIn(attached, row.runId);
  const finished = isFinished(row);
  const delivery = finished ? deliveryOf(row) : null;
  const unsettled = attachment.decide || delivery?.decision === "awaiting";
  const startedMs = msOf(row.startedAt);
  const effectMs = msOf(row.lastEffectAt);
  const terminalMs = msOf(row.terminalAt);
  const status = statusOf(row);
  // The card's square (an 8px block; the view draws it) and the state word its color stands for —
  // the word travels with the card (card.mark) so the meaning never rests on color alone. Colour, word
  // and the status words are the run's ONE status (model.runStatusOf): the same function the panel,
  // the filter and the stage track read.
  const face = rowStatusOf(row, attachment);
  const { tone, mark } = face;
  const decideAttached = face.waiting;
  const round =isObject(row.round) && Number.isInteger(row.round.number) && row.round.number > 1
    ? { number: row.round.number, complete: row.round.complete !== false }
    : null;
  const quietMs = msOf(row.quietSince);
  return {
    runId: row.runId,
    title: text(row.title) ?? text(row.subtitle) ?? row.runId,
    subtitle: text(row.title) === null ? null : text(row.subtitle),
    projectName: text(row.project?.name) ?? text(row.project?.slug),
    decideAttached,
    anomalyKind: attachment.anomalyKind,
    type: TASK_TYPES.includes(row.taskType) ? row.taskType : "untyped",
    lane: text(row.laneKey),
    projectSlug: rowProjectSlug(row),
    status,
    state: text(row.state),
    stage: text(row.stage),
    health: text(row.liveness),
    tone,
    mark,
    // The status words (i18n keys) and whether an ended row may add how long ago it ended — also the status's.
    voice: face.voice,
    ago: face.ago,
    // The dial's anchor points (epoch ms): when it started, and how long it has been quiet.
    startedMs: startedMs,
    quietMs: quietMs === null ? null : Math.max(0, refMs - quietMs),
    associated: attachment.any,
    unsettled,
    round,
    // The group facts are the server's: the whole group's seat count / how many arrived / whether it has
    // ended (every seat's run terminal, whether or not that seat survived the page's filters).
    consult: isObject(row.consult) && typeof row.consult.groupId === "string"
      ? {
        groupId: row.consult.groupId,
        seatsIn: Number(row.consult.seatsIn) || 0,
        seatsTotal: Number(row.consult.seatsTotal) || 0,
        finished: typeof row.consult.finished === "boolean" ? row.consult.finished : null,
      }
      : null,
    // A review seat that has answered: its own verdict (closed set), shown on the finished card.
    q1: isObject(row.consult) && Q1_VALUES.includes(row.consult.q1) ? row.consult.q1 : null,
    // Running: how long it has run and how long ago it last did real work (null: none seen yet).
    runningMs: startedMs === null || finished ? null : Math.max(0, refMs - startedMs),
    progressAgoMs: effectMs === null ? null : Math.max(0, refMs - effectMs),
    // Finished: how it ended, how long ago, and the delivery it left.
    outcome: finished ? status : null,
    failure: finished && isObject(row.failure) ? text(row.failure.code) ?? text(row.failure.category) : null,
    endedAgoMs: terminalMs === null ? null : Math.max(0, refMs - terminalMs),
    delivery,
    // Sort keys.
    progressMs: effectMs ?? startedMs,
    terminalMs,
  };
}

// ===== the two groups =====

/** Running: rows with an associated item first, then the longest without real progress, then run id. */
const compareRunning = (a, b) => (Number(b.associated) - Number(a.associated))
  || ascNullLast(a.progressMs, b.progressMs)
  || byText(a.key, b.key);

/** Finished: the unsettled first, then the most recently ended, then run id. */
const compareFinished = (a, b) => (Number(b.unsettled) - Number(a.unsettled))
  || descNullLast(a.terminalMs, b.terminalMs)
  || byText(a.key, b.key);

const compareSeats = (a, b) => byText(a.lane ?? "", b.lane ?? "") || byText(a.runId, b.runId);

/**
 * One entry per solo card and per review group. Seats of one review (same consult groupId) sit together in
 * ONE entry that lives in Running while any seat has not ended, else in Finished; its sort keys are those
 * of its members (any associated / unsettled one; the quietest running seat; the latest end).
 *
 * Whether the group has ended is the SERVER's fact (consult.finished over ALL seats): filtering a
 * still-starting seat out of the page must not move the remaining, ended seats to Finished. Only when the
 * server does not state it (an older body) does the old "no visible live seat" rule apply.
 *
 * The group's square and the seat counts in its words are the WHOLE group's facts too: `seatsOf(groupId)` gives
 * every listed seat of it, whether or not the page's filters show it — the square stands for the group, so a
 * lane filter that hides the failed seat does not turn the group's failure into "Running".
 */
function entriesOf(cards, seatsOf) {
  const groups = new Map();
  const entries = [];
  for (const card of cards) {
    if (card.consult === null) {
      entries.push({ kind: "card", key: card.runId, finished: card.outcome !== null, card });
      continue;
    }
    let group = groups.get(card.consult.groupId);
    if (group === undefined) {
      group = { kind: "group", key: card.consult.groupId, groupId: card.consult.groupId, seatsIn: card.consult.seatsIn, seatsTotal: card.consult.seatsTotal, cards: [] };
      groups.set(group.key, group);
      entries.push(group);
    }
    group.cards.push(card);
  }
  for (const entry of entries) {
    if (entry.kind === "card") {
      Object.assign(entry, {
        associated: entry.card.associated, unsettled: entry.card.unsettled, progressMs: entry.card.progressMs, terminalMs: entry.card.terminalMs,
        decideAttached: entry.card.decideAttached, anomalyKind: entry.card.anomalyKind, seatFailedCount: entry.card.outcome === "failed" ? 1 : 0, seatDecideCount: entry.card.decideAttached ? 1 : 0,
        face: { tone: entry.card.tone, mark: entry.card.mark },
      });
      continue;
    }
    entry.cards.sort(compareSeats);
    const live = entry.cards.filter((card) => card.outcome === null);
    // The server's whole-group fact first; the visible seats only decide when it is absent.
    const declared = entry.cards.map((card) => card.consult?.finished).find((value) => typeof value === "boolean");
    entry.finished = declared === undefined ? live.length === 0 : declared;
    entry.associated = entry.cards.some((card) => card.associated);
    entry.unsettled = entry.cards.some((card) => card.unsettled);
    const progress = (live.length > 0 ? live : entry.cards).map((card) => card.progressMs).filter((ms) => ms !== null);
    entry.progressMs = progress.length === 0 ? null : Math.min(...progress);
    const ended = entry.cards.map((card) => card.terminalMs).filter((ms) => ms !== null);
    entry.terminalMs = ended.length === 0 ? null : Math.max(...ended);
    entry.type = entry.cards[0].type;
    entry.title = entry.cards[0].title;
    const whole = seatsOf(entry.groupId);
    entry.seatsTotal = Math.max(entry.seatsTotal, whole.length);
    entry.seatFailedCount = whole.filter((card) => card.outcome === "failed").length;
    entry.seatDecideCount = whole.filter((card) => card.decideAttached).length;
    entry.decideAttached = entry.seatDecideCount > 0;
    entry.anomalyKind = whole.map((card) => card.anomalyKind).find((kind) => kind !== null) ?? null;
    // The merged review's square: colour and word from the one group status (model.groupStatusOf).
    entry.face = groupStatusOf(entry);
  }
  return entries;
}

const cardsOf = (entries) => entries.flatMap((entry) => (entry.kind === "card" ? [entry.card] : entry.cards));

// ===== the page =====

function optionsOf(overview, rows, view) {
  const projects = (Array.isArray(overview?.projects) ? overview.projects : [])
    .filter((project) => typeof project?.slug === "string")
    .map((project) => ({ value: project.slug, name: text(project.name) ?? project.slug }))
    .sort((a, b) => byText(a.name, b.name) || byText(a.value, b.value));
  const lanes = new Set();
  for (const lane of Array.isArray(overview?.lanes) ? overview.lanes : []) if (typeof lane?.laneKey === "string") lanes.add(lane.laneKey);
  for (const row of rows) if (typeof row.laneKey === "string") lanes.add(row.laneKey);
  if (view.lane !== null) lanes.add(view.lane);
  return {
    project: projects,
    lane: [...lanes].sort(byText).map((value) => ({ value, name: value })),
    type: TASK_TYPES.map((value) => ({ value, name: null })),
    status: STATUS_VALUES.map((value) => ({ value, name: null })),
    health: HEALTH_VALUES.map((value) => ({ value, name: null })),
  };
}

/**
 * The Workers page view model.
 *
 * @param {{overview: object, workers: object, attention: object}} bodies — the three bodies of one publication
 * @param {{refMs: number, view: object, startingOpen?: boolean}} context — the publication time (every duration
 *   counts to it), the view state (parseWorkersHash) and whether the Owner opened the Starting line by hand
 *   (asking for status "starting" opens it too)
 */
export function buildWorkers({ overview, workers, attention }, { refMs, view, startingOpen = false }) {
  const rows = (Array.isArray(workers?.workers) ? workers.workers : []).filter((row) => isObject(row) && typeof row.runId === "string");
  const truncated = workers?.truncated === true;
  const attached = attachmentsOf(attention);
  const options = optionsOf(overview, rows, view);
  const nameOf = (key, value) => options[key]?.find((option) => option.value === value)?.name ?? null;

  const shown = rows.filter((row) => matches(row, view, attached));
  // Only a Starting run that belongs to no review folds into the Starting line; a seat stays in its group
  // (the group lives in Running while any seat has not ended, Starting or not).
  const folds = (row) => statusOf(row) === "starting" && !(isObject(row.consult) && typeof row.consult.groupId === "string");
  const startingCards = shown.filter(folds).map((row) => cardOf(row, refMs, attached));
  // Entries are built over ALL other listed cards at once, so the seats of one review are one entry even when
  // some have ended and some have not.
  const seatsOf = (groupId) => rows.filter((row) => isObject(row.consult) && row.consult.groupId === groupId).map((row) => cardOf(row, refMs, attached));
  const entries = entriesOf(shown.filter((row) => !folds(row)).map((row) => cardOf(row, refMs, attached)), seatsOf);
  const running = entries.filter((entry) => !entry.finished).sort(compareRunning);
  const finished = entries.filter((entry) => entry.finished).sort(compareFinished);
  startingCards.sort((a, b) => ascNullLast(a.progressMs, b.progressMs) || byText(a.runId, b.runId));

  const starting = { count: startingCards.length, cards: startingCards, open: startingOpen || view.status === "starting" };
  // THE visible order: what the page draws, top to bottom, and so what the arrow keys walk. The page draws
  // exactly these three parts in this order (Running, the Starting line's cards when it is open, Finished).
  // One key per VISIBLE row (a merged review is one row: its first seat's id stands for it), so the
  // arrow-key walk and the drawn rows stay the same list.
  const sequence = [
    ...running.map((entry) => (entry.kind === "group" ? entry.cards[0].runId : entry.card.runId)),
    ...(starting.open ? startingCards.map((card) => card.runId) : []),
    ...finished.map((entry) => (entry.kind === "group" ? entry.cards[0].runId : entry.card.runId)),
  ];

  // The open run: where it stands relative to the filters and the default range.
  //   listed but hidden by the filters        -> "filtered"
  //   not listed, and a filter is set          -> "unlisted" (the project filter alone makes the server cut the
  //                                               rows: absence says nothing about the default range; the panel
  //                                               upgrades it to "projectHidden" once the detail shows another project)
  //   not listed, no filter, list not cut      -> "outOfRange" (the only case that proves it is outside the default range)
  const rowOf = (runId) => rows.find((row) => row.runId === runId);
  let note = null;
  if (view.run !== null) {
    const row = rowOf(view.run);
    if (row !== undefined) note = matches(row, view, attached) ? null : "filtered";
    else if (hasFilters(view)) note = "unlisted";
    else note = truncated ? null : "outOfRange";
  }

  const chips = [
    ...FILTER_KEYS.filter((key) => view[key] !== null).map((key) => ({ key, value: view[key], name: nameOf(key, view[key]) ?? (key === "project" ? view[key] : null) })),
    ...(cleanQuery(view.q) !== "" ? [{ key: "q", value: cleanQuery(view.q), name: cleanQuery(view.q) }] : []),
  ];

  return {
    view,
    chips,
    options,
    q: cleanQuery(view.q),
    truncated,
    total: rows.length,
    matched: shown.length,
    running: { count: cardsOf(running).length, entries: running },
    starting,
    finished: { count: cardsOf(finished).length, entries: finished },
    sequence,
    empty: rows.length === 0 ? "none" : shown.length === 0 ? "filtered" : null,
    // project: the project filter in force (the panel compares it with the worker's own project); seq: the
    // latest event number the attention evidence names for this run (the Copy ref carries it), or null.
    open: view.run === null ? null : { runId: view.run, note, project: view.project, seq: evidenceSeqFor(attention, view.run) },
  };
}

// ===== the Map page (projects → runs) =====

/**
 * The runs of the map, grouped by project over the SAME list the History page draws: entries per
 * review-merged group and solo card, ordered going first (the list's own compare), then the
 * dispatching ones, then the finished ones (unsettled first). A project's progress row is one
 * square per listed run. Ordering of the PROJECTS is the overview's own (compareBlocks): ones with
 * something for you first, then those with runs going, the rest by their latest activity.
 */
export function buildMap({ overview, workers, attention }, { refMs, blocks = [] }) {
  const vm = buildWorkers({ overview, workers, attention }, { refMs, view: emptyView() });
  const runningEntries = [...vm.running.entries].sort(compareRunning);
  const finishedEntries = [...vm.finished.entries].sort(compareFinished);
  const startingEntries = vm.starting.cards.map((card) => ({ kind: "card", card, finished: false }));
  const entries = [...runningEntries, ...startingEntries, ...finishedEntries];
  const bySlug = new Map(blocks.map((block) => [block.slug, { slug: block.slug, name: block.name, runCount: 0, prog: [], entries: [] }]));
  for (const entry of entries) {
    const slug = (entry.kind === "card" ? entry.card.projectSlug : entry.cards[0].projectSlug) ?? "";
    const project = bySlug.get(slug);
    if (project === undefined) continue;
    const cards = entry.kind === "card" ? [entry.card] : entry.cards;
    project.entries.push(entry);
    project.runCount += cards.length;
    for (const card of cards) project.prog.push({ tone: card.tone, mark: card.mark });
  }
  const all = [...bySlug.values()];
  const withRuns = all.filter((project) => project.runCount > 0);
  // Projects with no listed run share one quiet line under the blocks; they are not drawn as blocks.
  return { projects: withRuns, emptyProjects: all.length - withRuns.length };
}

/** The page vm of buildMain's map result plus the runs per project. */
export function mapPage(main) {
  const { bodies, refMs, ...rest } = main;
  return { ...rest, ...buildMap(bodies, { refMs, blocks: rest.blocks ?? [] }) };
}

/**
 * The event number to put in a reference to `runId`: the latest (greatest) event number among the evidence
 * the attention items name for THAT run — a failed run's terminal event, a silent run's last real action, a
 * delivery's settle event. Evidence without a number (an old transcript) counts for nothing; no evidence at
 * all is null and the reference stays the bare run number. Nothing is made up.
 */
export function evidenceSeqFor(attention, runId) {
  let best = null;
  for (const section of ["decide", "anomalies", "resolved"]) {
    for (const item of Array.isArray(attention?.[section]) ? attention[section] : []) {
      for (const entry of isObject(item) && Array.isArray(item.evidence) ? item.evidence : []) {
        if (isObject(entry) && entry.runId === runId && Number.isInteger(entry.seq) && entry.seq > 0 && (best === null || entry.seq > best)) best = entry.seq;
      }
    }
  }
  return best;
}

/**
 * The page vm of buildMain's Workers result plus the view state. The publication time stays out of the
 * result: what is drawn is the durations, so a poll that changes nothing visible redraws nothing.
 */
export function workersPage(main, view, startingOpen = false) {
  const { bodies, refMs, ...rest } = main;
  return { ...rest, ...buildWorkers(bodies, { refMs, view, startingOpen }) };
}

// ===== the Now page (batch 235a) =====

/**
 * What one waiting item needs for its card, read straight from the rows the item names:
 * the primary run's stage track, and — for a split review — its seats' lanes and verdicts.
 * Nothing is invented: without a listed row there is no track, and a chip without a verdict says so.
 */
function decorateNeedItem(item, rowsById, attached) {
  const primary = item.workers[0] ?? null;
  const row = primary === null ? undefined : rowsById.get(primary.runId);
  item.track = row === undefined ? null : trackFromRow(row, attachmentIn(attached, row.runId).decide);
  // The card's / row's square is the primary run's status — the very one its list rows and panel draw. Where
  // nothing hangs on the run in the attention (it cannot be told), the item itself is all there is: its own
  // section's attachment, so the square is still the attention colour with the item's own word.
  const own = primary === null ? NO_ATTACHMENT : attachmentIn(attached, primary.runId);
  const attachment = own.any ? own : { decide: item.section === "decide", anomalyKind: item.section === "anomalies" ? item.kind : null, any: true };
  item.face = rowStatusOf(row ?? {}, attachment);
  // A split review's seats: every involved run except the reviewed one, in the item's order.
  item.seatChips = item.kind === "consult_split"
    ? item.workers.slice(1).map((worker) => ({ runId: worker.runId, lane: worker.lane, q1: worker.q1 }))
    : [];
  return item;
}

/** The waiting list's order: the longest wait first (the earliest start), an unknown start last, then the id. */
const compareWaiting = (a, b) => ascNullLast(a.sinceMs, b.sinceMs) || byText(a.id, b.id);

const dialAnchorOf = (entry) => {
  if (entry.kind === "card") return entry.card.startedMs ?? null;
  const starts = entry.cards.map((card) => card.startedMs).filter((ms) => ms !== null && ms !== undefined);
  return starts.length === 0 ? null : Math.min(...starts);
};

/**
 * The Now page's view model, from the three bodies of one publication. Every ordering and grouping
 * rule is the list's own (buildAttention / buildWorkers): the unfinished runs (a review's seats one
 * card), then everything that waits for the Lead — the decide items and the anomalies in ONE list,
 * the longest wait first, the ones older than 7 days folded apart — then the finished runs (unsettled
 * first), then the lanes grid. A solo entry carries its stage track (inferred by model.trackFromRow);
 * a review entry carries its seats and no track.
 */
export function buildNow({ overview, workers, attention, projectNames = new Map() }, { refMs, project = null }) {
  const need = buildAttention({ attention, workers, projectNames }, { refMs, project });
  const rowsById = new Map((Array.isArray(workers?.workers) ? workers.workers : [])
    .filter((row) => isObject(row) && typeof row.runId === "string")
    .map((row) => [row.runId, row]));
  const attached = attachmentsOf(attention);
  for (const item of need.decide.items) decorateNeedItem(item, rowsById, attached);
  for (const item of need.decide.legacy) decorateNeedItem(item, rowsById, attached);
  for (const item of need.anomalies.items) decorateNeedItem(item, rowsById, attached);
  const vm = buildWorkers({ overview, workers, attention }, { refMs, view: emptyView() });
  // The track's last cell (the Lead's turn) is the card's own status: it stands there while a decide item hangs on the run.
  const trackOfCard = (card) => (rowsById.has(card.runId) ? trackFromRow(rowsById.get(card.runId), card.decideAttached) : null);
  const withTrack = (entry) => {
    entry.sinceMs = dialAnchorOf(entry);
    entry.track = entry.kind === "card" ? trackOfCard(entry.card) : null;
    return entry;
  };
  for (const entry of vm.running.entries) withTrack(entry);
  for (const entry of vm.finished.entries) withTrack(entry);
  for (const card of vm.starting.cards) card.track = trackOfCard(card);
  // What waits for the Lead: the old Need-you items (decide + anomalies), one list, the longest wait first.
  const waitItems = [...need.decide.items, ...need.anomalies.items].sort(compareWaiting);
  const waitLegacy = [...need.decide.legacy, ...need.anomalies.legacy].sort(compareWaiting);
  const starts = [...waitItems, ...waitLegacy].map((item) => item.sinceMs).filter((ms) => ms !== null);
  return {
    need,
    wait: { items: waitItems, legacy: waitLegacy, total: waitItems.length + waitLegacy.length, sinceMs: starts.length === 0 ? null : Math.min(...starts) },
    // The unfinished runs: the list's running entries first (associated items first, longest without
    // progress), then the Starting ones (the list's own order) — they have not ended either.
    active: { entries: vm.running.entries },
    starting: { count: vm.starting.count, cards: vm.starting.cards },
    recent: { entries: vm.finished.entries },
    lanes: lanesOf(overview),
  };
}

/**
 * The page vm of buildMain's Now result. `project` narrows the waiting list (the fragment's
 * filter); the runs and the lanes stay whole-directory, like the Attention page they replace.
 */
export function nowPage(main, project = null) {
  const { bodies, refMs, ...rest } = main;
  return {
    ...rest,
    ...buildNow(
      { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention, projectNames: projectNamesOf(bodies.overview) },
      { refMs, project },
    ),
  };
}

// ===== moving between workers =====

/** The runId next to `current` in the visible order (`delta` +1 / -1); not in the list: down starts at the top, up at the bottom. */
export function neighborRun(sequence, current, delta) {
  if (!Array.isArray(sequence) || sequence.length === 0) return null;
  const at = sequence.indexOf(current);
  if (at < 0) return delta > 0 ? sequence[0] : sequence[sequence.length - 1];
  const next = at + delta;
  return next < 0 || next >= sequence.length ? null : sequence[next];
}

const TEXT_ENTRY_TAGS = new Set(["input", "select", "textarea"]);

/**
 * What a key does to an open side panel: "close" (Escape), "prev" / "next" (arrow up / down), or null.
 * Nothing happens while a text field or a select has the key, or with a modifier held.
 */
export function sidebarKeyAction({ key, tag = "", editable = false, alt = false, ctrl = false, meta = false, shift = false }) {
  if (alt || ctrl || meta || shift) return null;
  if (TEXT_ENTRY_TAGS.has(String(tag).toLowerCase()) || editable) return key === "Escape" ? "close" : null;
  if (key === "Escape") return "close";
  if (key === "ArrowUp") return "prev";
  if (key === "ArrowDown") return "next";
  return null;
}

/**
 * Does a click close the open side panel? Only a click on the empty page: not inside the panel, not in the
 * top bar (the language switch keeps it open), and not on a worker card or the filter bar (they have their own
 * meaning).
 */
export const closesSidebar = ({ inSidebar = false, inTopbar = false, keep = false }) => !inSidebar && !inTopbar && !keep;
