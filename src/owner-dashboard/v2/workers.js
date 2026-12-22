// src/owner-dashboard/v2/workers.js
//
// The Workers page, as pure functions: no DOM, no globals, no network. Importable from Node (the
// tests feed it the server's real output). Language never enters here: the view models are
// language-free data, the views pick the words (i18n.js).
//
// Input is the three bodies of ONE publication — /api/overview (project and lane names),
// /api/workers (the rows of the default range) and /api/attention (what each row's attentionIds
// stand for) — plus, for the Now page, the last /api/quota answer and the page's own view state (filters + the open run, kept in the URL fragment).
// Nothing here rewrites worker text and nothing is made up: a fact the row does not carry (a file
// count, a review verdict, how long a delivery has waited) is simply not shown on a card; the side
// panel has it.

import {
  TASK_TYPES, STATUS_VALUES, HEALTH_VALUES, SEARCH_MAX, cleanQuery, handlingOf, msOf, shortCommit, trackFromRow,
  buildAttention, isValidProject, projectNamesOf, parseHash, formatHash, emptyPageState,
  NO_ATTACHMENT, attachmentsOf, deliveryFactsOfRow, groupStatusOf, phaseOf, pickTps, refOf, runStatusOf, LEGACY_AFTER_MS, TRACK_STAGES, tpsValueOf,
} from "./model.js";
import { BRANDS } from "./brands.js";

// The filter value sets are the page fragment's grammar (model.js); re-exported here for the list code.
export { STATUS_VALUES, HEALTH_VALUES, SEARCH_MAX, cleanQuery };

const FILTER_KEYS = Object.freeze(["project", "lane", "type", "status", "health"]);
/** The order the filter row is drawn and written in. */
export const FILTER_ORDER = FILTER_KEYS;

const TERMINAL = new Set(["completed", "failed", "aborted", "timed_out"]);

/** The type chips: every type the interface knows (All is the unset chip). */
export const TYPE_CHIPS = Object.freeze([...TASK_TYPES]);
/** The status chips: going (running or dispatching), waiting for the Lead, done, failed, stopped, and
 *  (batch 242a / 270) unresolved — the run's failure is still unresolved (the server's one open list
 *  decides which; kept in History). */
export const STATUS_CHIPS = Object.freeze(["running", "decide", "completed", "failed", "stopped", "expired"]);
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

/**
 * The row's task type — the card's and the filters' ONE value (240f, narrow review 5). A run confirmed as a review
 * SEAT (its consult record names the group) takes its kind from that record: a delivery review reviewed a run, a
 * plan review did not. An old snapshot may carry no review taskType on the seat run — the server then derives one
 * from the role (e.g. "code") — and the card and the History / Workers type filter must still agree with it.
 */
function typeOfRow(row) {
  if (isObject(row?.consult) && typeof row.consult.groupId === "string") {
    return text(row.reviewOf) === null ? "plan_review" : "delivery_review";
  }
  return TASK_TYPES.includes(row?.taskType) ? row.taskType : "untyped";
}

/** `attached`: model.attachmentsOf of the page's attention (null: not known, so "waiting" matches nothing). */
function matches(row, view, attached = null) {
  if (view.project !== null) {
    const slug = rowProjectSlug(row);
    if (slug !== null && slug !== view.project) return false; // no project on the row: the server already narrowed the list — keep it
  }
  if (view.lane !== null && row.laneKey !== view.lane) return false;
  if (view.type !== null && typeOfRow(row) !== view.type) return false;
  if (view.status !== null) {
    const status = statusOf(row);
    if (view.status === "running") {
      if (status !== "running" && status !== "starting") return false;
    } else if (view.status === "decide") {
      // The same question every square asks (runStatusOf.waiting): a decide item hangs on the run.
      if (attached === null || attached.get(row.runId)?.decide !== true) return false;
    } else if (view.status === "expired") {
      // 242a / 270: the run carries an unresolved failure (the server's open-failure list; the
      // 24-hour ones included).
      if (attached === null || attached.get(row.runId)?.expired !== true) return false;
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
  const facts = deliveryFactsOfRow(delivery);
  const waiting = facts.awaiting;
  // 238: a landed delivery is not "awaiting" any more (its status says "Landed · not recorded"); it is
  // still undecided, so it is no decision either.
  const landed = waiting && facts.landed;
  let decision = null;
  if (acceptance === "accepted") decision = "adopted";
  else if (acceptance === "rejected") decision = "rejected";
  // Only a delivery whose branch is still there can wait for the Lead (the attention rule's own
  // premise). branchPresent false: taken back. null: not visible — said, never invented.
  else if (waiting && !landed && delivery.branchPresent === true) decision = "awaiting";
  const reason = delivery.settlement?.reason;
  const branch = typeof delivery.branchPresent === "boolean" ? (delivery.branchPresent ? "present" : "taken") : delivery.branchPresent === null ? "hidden" : null;
  return {
    commit: shortCommit(delivery.commit),
    changedCount: Number.isInteger(delivery.changedCount) && delivery.changedCount >= 0 ? delivery.changedCount : null,
    verification: text(delivery.verification?.status),
    decision,
    landed,
    branch: waiting ? branch : null,
    problem: reason === "packaging_failed" || reason === "isolation_failed" ? reason : null,
  };
}

const attachmentIn = (attached, runId) => attached.get(runId) ?? NO_ATTACHMENT;

/** The row's consult group (null: not a reviewer). */
const consultOfRow = (row) => (isObject(row.consult) && typeof row.consult.groupId === "string" ? row.consult : null);

/**
 * Which task the row belongs to: the server's own key, compared for equality only (never shown, never parsed).
 * A body without it (an older server) still groups reviewers by their review and leaves every other run alone.
 */
const taskKeyOf = (row) => text(row.taskKey) ?? (consultOfRow(row) !== null ? `consult:${row.consult.groupId}` : row.runId);

/**
 * The ONE status of a /api/workers row (model.runStatusOf) with what hangs on it. A row the page does not
 * list (`{}`) is a run about which only the attachment is known: the item's own word, in the attention colour.
 */
const rowStatusOf = (row, attachment) => runStatusOf({
  state: row.state, stage: row.stage, liveness: row.liveness,
  decideAttached: attachment.decide, anomalyKind: attachment.anomalyKind,
  // 242a / 270: a failure nobody closed still says so in History (the server's open-failure list).
  expiredAttached: attachment.expired === true,
  // 255: the row's own relation facts (a later round took the delivery over, or that cannot be told).
  superseded: row.superseded === true,
  relationUnknown: row.supersessionUndeterminable === true,
  delivery: deliveryFactsOfRow(row.delivery),
  // 331b: a worker-question run says so (asked the Lead / question answered), never plain Failed.
  workerQuestion: row.workerQuestion ?? null,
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
  // 238: this delivery is already landed while nobody recorded the decision — the Now page does not
  // list that task in any section (History says "Landed · not recorded"), so the task carries the fact.
  const landed = delivery !== null && delivery.landed === true;
  return {
    runId: row.runId,
    taskKey: taskKeyOf(row),
    reviewOf: text(row.reviewOf),
    title: text(row.title) ?? text(row.subtitle) ?? row.runId,
    subtitle: text(row.title) === null ? null : text(row.subtitle),
    projectName: text(row.project?.name) ?? text(row.project?.slug),
    decideAttached,
    anomalyKind: attachment.anomalyKind,
    landed,
    type: typeOfRow(row),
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
    // Running: how long it has run, live 5-minute tok/s (null when finished), and how long ago it last did real work.
    runningMs: startedMs === null || finished ? null : Math.max(0, refMs - startedMs),
    tokensPerSec: finished ? null : pickTps(row.tokensPerSec).rate,
    // Running and the upstream has reported no speed at all yet (Claude lanes report it when a turn ends).
    tpsPending: !finished && text(row.state) === "running" && (row.tokensPerSec === null || row.tokensPerSec === undefined),
    progressAgoMs: effectMs === null ? null : Math.max(0, refMs - effectMs),
    // Finished: how it ended, how long ago, and the delivery it left. 243: the failure's BOTH facts (code and
    // category) travel — the views pick the words (i18n.failureWords), the card never picks one for them. The
    // packaging code reaches the row through the read model's failure.code (one source; see ownerReadModel's
    // failureFacts) — the list DTO carries no delivery.packagingFailure.
    outcome: finished ? status : null,
    failure: finished && isObject(row.failure)
      ? { category: text(row.failure.category), code: text(row.failure.code) }
      : null,
    endedAgoMs: terminalMs === null ? null : Math.max(0, refMs - terminalMs),
    delivery,
    // 240f (sol's must-fix 1–3): the runner's own five cells, computed once here so the shared representative
    // derivation reads no rows and both pages read the same track.
    track: trackFromRow(row, decideAttached),
    // Sort keys.
    progressMs: effectMs ?? startedMs,
    terminalMs,
  };
}

// ===== the two groups =====

/**
 * When a TASK was created (Owner 240): the earliest start among its rounds — a review-only task's earliest
 * seat. Its later rounds, its reviewers and its corrections never change it, so a task's place in a list is
 * fixed once it exists. null when no start can be read.
 */
const createdMsOf = (cards) => earliest(cards.map((card) => card.startedMs));

/**
 * The ONE order of every task list (the Now page's sections, the History list, the platform map's tracks):
 * the newest-created first; two created at the same moment by their taskKey, so a redraw never reorders them.
 */
const compareCreated = (a, b) => descNullLast(a.createdMs, b.createdMs) || byText(a.key, b.key);

const compareSeats = (a, b) => byText(a.lane ?? "", b.lane ?? "") || byText(a.runId, b.runId);

/** The newest round first: the latest start, a start nobody can read last, then the later run id. */
const newestFirst = (a, b) => descNullLast(a.startedMs, b.startedMs) || byText(b.runId, a.runId);

/** How bad a status colour is: the colour of a task is its worst part's (a failed reviewer shows on a done run). */
const SEVERITY = Object.freeze({ bad: 5, warn: 4, run: 3, unknown: 2, idle: 1, ok: 0 });

const latest = (values) => {
  const known = values.filter((ms) => ms !== null && ms !== undefined);
  return known.length === 0 ? null : Math.max(...known);
};
const earliest = (values) => {
  const known = values.filter((ms) => ms !== null && ms !== undefined);
  return known.length === 0 ? null : Math.min(...known);
};

/**
 * One review (the seats of one consult group) as the page reads it. Whether the group has ended is the SERVER's
 * fact (consult.finished over ALL seats): filtering a still-starting seat out of the page must not make the
 * remaining, ended seats look finished. Only when the server does not state it (an older body) does the
 * "no visible live seat" rule apply. The seat counts and the group's colour are the WHOLE group's facts too:
 * `whole` gives every listed seat of it, whether or not the page's filters show it.
 */
function reviewOfSeats(seats, whole) {
  const cards = [...seats].sort(compareSeats);
  const groupId = cards[0].consult.groupId;
  const all = whole(groupId);
  const declared = cards.map((card) => card.consult?.finished).find((value) => typeof value === "boolean");
  const verdicts = all.map((card) => card.q1).filter((q1) => q1 !== null);
  const review = {
    groupId,
    cards,
    // Every listed seat of the session, whether the page's filters show it or not: the task's members.
    members: all,
    seatsIn: cards[0].consult.seatsIn,
    seatsTotal: Math.max(cards[0].consult.seatsTotal, all.length),
    finished: declared === undefined ? cards.every((card) => card.outcome !== null) : declared,
    // 240f: the session's OWN verdicts disagree — the one source of the "reviewers disagree" tag, the same rule
    // ownerAttention's consult_split uses (two different verdicts, or any FIX_FIRST).
    verdictsDiffer: new Set(verdicts).size >= 2 || verdicts.includes("FIX_FIRST"),
    seatFailedCount: all.filter((card) => card.outcome === "failed").length,
    seatDecideCount: all.filter((card) => card.decideAttached).length,
    anomalyKind: all.map((card) => card.anomalyKind).find((kind) => kind !== null) ?? null,
    reviewOf: cards.map((card) => card.reviewOf).find((id) => id !== null) ?? null,
    // Batch 335: this session's own round (the seats' row round — the server gives a seat its review's
    // round). One session, one round: the first seat that carries the mark. A review-only task shows it
    // as the task's round tag ("Round 2"); a task with work rounds never counts it.
    round: cards.map((card) => card.round).find((value) => value !== null) ?? null,
    startedMs: latest(cards.map((card) => card.startedMs)),
  };
  review.face = groupStatusOf(review);
  return review;
}

/**
 * Batch 240f (sol's must-fix 1–3): ONE derivation of a task's presentation facts out of ALL its members — every
 * work round and every seat of every review session (the API may list only seats), in any order. The Now page's
 * card / rows and the platform map's task read this one result; neither page derives a representative itself.
 *
 *  - representative: the latest-started live member (the same moment by runId, descending); else the newest work
 *    round; else the newest seat of the session the task shows (review-only tasks);
 *  - lane / sinceMs: the representative's own;
 *  - track: a running review seat → the task's own track with 验证 in progress and 主控处理 off; a work round →
 *    that round's own cells; nothing running → the newest work round's cells (null for a review-only task);
 *  - status (language-free): a live seat → "reviewing"; a work round → its own stage / quiet word; an ended seat
 *    of a review-only task → the shown session's answer count; none → the face;
 *  - review: the ONE session the task shows (latest seat start, groupId breaking a tie) with its head count;
 *    `split` is that session's own verdicts-differ fact (its seats' Q1), never borrowed from an attention item.
 */
function taskFactsOf(members) {
  const all = [...members].sort(newestFirst);
  const work = all.filter((card) => card.consult === null);
  const sessions = new Map();
  for (const card of all) {
    if (card.consult === null) continue;
    const groupId = card.consult.groupId;
    let session = sessions.get(groupId);
    if (session === undefined) {
      session = {
        groupId,
        reviewOf: card.reviewOf,
        seatsIn: card.consult.seatsIn,
        seatsTotal: card.consult.seatsTotal,
        declaredFinished: card.consult.finished,
        members: [],
      };
      sessions.set(groupId, session);
    }
    session.members.push(card);
    if (card.reviewOf !== null) session.reviewOf = card.reviewOf;
  }
  const shown = [...sessions.values()].map((session) => {
    const verdicts = session.members.map((card) => card.q1).filter((q1) => q1 !== null);
    return {
      groupId: session.groupId,
      reviewOf: session.reviewOf,
      seatsIn: session.seatsIn,
      seatsTotal: Math.max(session.seatsTotal, session.members.length),
      finished: typeof session.declaredFinished === "boolean"
        ? session.declaredFinished
        : session.members.every((card) => card.outcome !== null),
      members: session.members,
      verdictsDiffer: new Set(verdicts).size >= 2 || verdicts.includes("FIX_FIRST"),
      startedMs: latest(session.members.map((card) => card.startedMs)),
    };
  }).sort((a, b) => descNullLast(a.startedMs, b.startedMs) || byText(b.groupId, a.groupId));
  const review = shown[0] ?? null;
  const card = work[0] ?? null;
  const live = all.find((member) => member.outcome === null) ?? null;
  const representative = live ?? card ?? (review === null ? null : review.members[0] ?? null);
  // A running review seat draws the task's own track stopped at 验证 (the map's "in review" station); a work
  // round draws its own cells; with nothing running the newest work round's inference stands (review-only tasks
  // have no work track unless a live seat makes the review's own five cells meaningful).
  const baseTrack = card === null ? null : card.track ?? null;
  let track = null;
  if (representative !== null) {
    if (representative.consult !== null) {
      track = representative.outcome === null ? trackWhileReviewRuns(baseTrack ?? reviewOnlyTrack(representative)) : baseTrack;
    } else {
      track = representative.track ?? null;
    }
  }
  return {
    members: all,
    card,
    live,
    representative,
    lane: representative === null ? null : representative.lane,
    sinceMs: representative === null ? null : representative.startedMs ?? null,
    track,
    status: statusOfRepresentative(representative, track, card, review),
    review,
    split: review !== null && review.verdictsDiffer === true,
    // 240f (Owner's regression): how ROWS and the map's task line name the task — see rowLabelOf; one source.
    rowLabel: rowLabelOf(card, representative, review),
  };
}

/**
 * Batch 240f (Owner's regression): the label a task's ROW (waiting / being handled / just finished / History) and
 * the map's task line stand for. A task with only reviews and NO work round, whose shown session has two or more
 * reviewers, names the REVIEW itself ("Review · N reviewers") — one representative seat's lane would read as that
 * seat's own business and lose "this is a two-reviewer review"; with one reviewer it names that seat's lane (the
 * 240e lane rule). Every other task names the representative's lane. Language never enters here: the views pick
 * the words from this descriptor.
 */
function rowLabelOf(card, representative, review) {
  const lane = representative === null ? null : representative.lane;
  if (card === null && review !== null && (review.seatsTotal >= 2 || lane === null || lane === "")) {
    return { kind: "review", seatsTotal: review.seatsTotal };
  }
  if (lane === null || lane === undefined || lane === "") return { kind: "none" };
  return { kind: "lane", lane };
}

/** A delivery review implies its delivery: a task listed only by its seats still draws the map's five cells. */
function reviewOnlyTrack(card) {
  if (card === null || card.type !== "delivery_review") return null;
  return {
    cells: TRACK_STAGES.map((id, index) => ({ id, mark: index < 3 ? "done" : index === 3 ? "current" : "future" })),
    current: "verify",
    dead: null,
  };
}

/** The representative's status, language-free — the views pick the words (240f: one derivation, both pages). */
function statusOfRepresentative(representative, track, card, review) {
  if (representative === null) return { kind: "face" };
  if (representative.consult !== null) {
    // A seat speaks. With a work round present the card is a work task whose review is running ("in review");
    // a review-only task keeps its answer count (a plan review, and a delivery-review-only card alike).
    return representative.outcome === null && card !== null ? { kind: "reviewing" } : { kind: "seats" };
  }
  if (representative.outcome !== null) {
    return review !== null && review.finished === false ? { kind: "seats" } : { kind: "face" };
  }
  if (representative.mark === "health.silent" || representative.mark === "kind.silent") {
    return representative.quietMs === null
      ? { kind: "mark", mark: representative.mark }
      : { kind: "quiet", quietMs: representative.quietMs };
  }
  if (representative.mark === "health.process_only" || representative.mark === "kind.process_only") {
    return { kind: "mark", mark: representative.mark };
  }
  const stage = track === null ? null : track.current;
  return stage === null ? { kind: "mark", mark: representative.mark } : { kind: "stage", stage };
}

/**
 * One entry per TASK (batch 237): a task is the rows that share a taskKey — the rounds of one piece of work
 * (a continuation is the same task) and the reviewers of its delivery review, or one plan review's reviewers
 * on their own.
 *   kind "card"   the task has a work run: the NEWEST round stands for it (`card`), `rounds` counts them, and
 *                 the latest review hangs on it (`review`: the reviewers, null when there is none);
 *   kind "group"  only reviewers are shown (a plan review, a review whose reviewed run is out of the list, or
 *                 a work task whose rounds the filters all hide): the review is the task (`cards` are its seats).
 * The task is finished when none of its parts is still going. Its square is its worst part's.
 *
 * Batch 240b: the task's IDENTITY and CREATION are computed over ALL listed rows, before any filter — the
 * filters only decide whether the task shows and which rounds / reviewers it shows with. So a filter can
 * never split one task into two rows, nor move it by hiding its first round.
 *
 * `isShown(card)` says whether the page's filters show that row (default: every row). `seatsOf(groupId)` is
 * every listed seat of a review, `roundsOf(taskKey)` the number of listed work runs of a task — both over ALL
 * rows, whether or not the page's filters show them.
 */
function entriesOf(cards, seatsOf, roundsOf, isShown = () => true) {
  const byTask = new Map();
  for (const card of cards) {
    const list = byTask.get(card.taskKey);
    if (list === undefined) byTask.set(card.taskKey, [card]);
    else list.push(card);
  }
  const entries = [];
  for (const [taskKey, members] of byTask) {
    const workAll = members.filter((card) => card.consult === null).sort(newestFirst);
    const groups = new Map();
    for (const card of members) {
      if (card.consult === null) continue;
      const seats = groups.get(card.consult.groupId);
      if (seats === undefined) groups.set(card.consult.groupId, [card]);
      else seats.push(card);
    }
    // The review a task shows is its newest one; the older ones are in the detail.
    const reviewsAll = [...groups.values()].map((seats) => reviewOfSeats(seats, seatsOf)).sort((a, b) => descNullLast(a.startedMs, b.startedMs) || byText(b.groupId, a.groupId));
    // The filters decide what is DRAWN, never what the task is.
    const work = workAll.filter(isShown);
    const reviews = reviewsAll
      .map((review) => ({ ...review, cards: review.cards.filter((card) => isShown(card)) }))
      .filter((review) => review.cards.length > 0);
    if (work.length === 0 && reviews.length === 0) continue;
    // 240f: whether the task is running is the WHOLE task's fact — every work round and every seat of every
    // review session, not just the newest review the card happens to show (an older session may still be out).
    const goingAll = workAll.some((card) => card.outcome === null)
      || reviewsAll.some((review) => !review.finished);
    const runIds = members.map((card) => card.runId);
    // 240f: the representative and everything derived from it once, over the WHOLE task (filters only decide
    // what is drawn below); both pages read this same object.
    const facts = taskFactsOf(members);
    if (work.length === 0) {
      // No visible work round: the newest visible review speaks for the task. Its creation is still the
      // task's own (first work round, or earliest seat of a review-only task), computed before filtering.
      // Batch 335: a review-only task's round is the shown review's own round ("Round 2"); a task with
      // work rounds keeps counting work rounds only — a reviewer's round never changes its number.
      entries.push(groupEntry(taskKey, reviews[0], {
        key: taskKey,
        createdMs: workAll.length > 0 ? createdMsOf(workAll) : createdMsOf(reviewsAll.flatMap((review) => review.cards)),
        rounds: workAll.length > 0 ? Math.max(workAll.length, roundsOf(taskKey)) : (reviews[0].round?.number ?? 1),
        runIds,
        // The task is finished only when NO part of it is still going (batch 240f: all members, not the shown one).
        finished: !goingAll,
        workDone: !goingAll,
        facts,
      }));
      continue;
    }
    entries.push(taskEntry(taskKey, work, reviews[0] ?? null, roundsOf, { workAll, reviewsAll, runIds, facts }));
  }
  return entries;
}

function groupEntry(taskKey, review, over = {}) {
  const cards = review.cards;
  const facts = over.facts;
  const progress = facts.members.filter((card) => card.outcome === null).map((card) => card.progressMs).filter((ms) => ms !== null);
  const entry = {
    kind: "group",
    key: review.groupId,
    openId: cards[0].runId,
    taskKey,
    groupId: review.groupId,
    seatsIn: review.seatsIn,
    seatsTotal: review.seatsTotal,
    cards,
    runIds: cards.map((card) => card.runId),
    // Batch 335: a review-only task's round is its shown review's round (1 when the session is the
    // first one) — the roundTag draws "Round 2" from it.
    rounds: review.round?.number ?? 1,
    review: null,
    finished: review.finished,
    workDone: review.finished,
    // 240f: the one representative (live member / newest work round / newest seat), its lane, timer, cells and
    // status — derived once for the whole task, read by both pages.
    facts,
    members: facts.members,
    live: facts.live,
    sinceMs: facts.sinceMs,
    track: facts.track,
    // 240: a review-only task was created with its earliest seat (its seats' later activity never moves it).
    createdMs: createdMsOf(cards),
    associated: cards.some((card) => card.associated),
    unsettled: cards.some((card) => card.unsettled),
    progressMs: progress.length === 0 ? null : Math.min(...progress),
    terminalMs: latest(cards.map((card) => card.terminalMs)),
    type: cards[0].type,
    title: cards[0].title,
    seatFailedCount: review.seatFailedCount,
    seatDecideCount: review.seatDecideCount,
    decideAttached: review.seatDecideCount > 0,
    anomalyKind: review.anomalyKind,
    // 238: a review of seats has no delivery of its own — never a landed one.
    landed: false,
    face: review.face,
  };
  return { ...entry, ...over };
}

function taskEntry(taskKey, work, review, roundsOf, { workAll = work, reviewsAll = null, runIds = null, facts } = {}) {
  const rep = work[0];
  const seats = review === null ? [] : review.cards;
  const parts = [...work, ...seats];
  const going = facts.live !== null || (reviewsAll ?? [review]).some((session) => session !== null && !session.finished);
  const progress = facts.members.filter((card) => card.outcome === null).map((card) => card.progressMs).filter((ms) => ms !== null);
  const base = { tone: rep.tone, mark: rep.mark };
  // Delivered with the reviewers still out: the task is going, and the square says how the review stands. Otherwise
  // the task's colour is its worst part's.
  const reviewing = review !== null && !review.finished && rep.outcome !== null && !rep.decideAttached;
  const worst = reviewing || (review !== null && SEVERITY[review.face.tone] > SEVERITY[base.tone]) ? review.face : base;
  return {
    kind: "card",
    key: taskKey,
    openId: rep.runId,
    taskKey,
    card: rep,
    // 240f: the one representative and its facts (lane / timer / cells / status / shown review) — both pages
    // read this same object, never a page-local derivation.
    facts,
    members: facts.members,
    live: facts.live,
    sinceMs: facts.sinceMs,
    track: facts.track,
    // The newest round's own number counts too: round 1 may be out of the list (it ended long ago).
    rounds: Math.max(workAll.length, roundsOf(taskKey), rep.round?.number ?? 1),
    review,
    // Every run of the task (hidden rounds / reviewers included), so attention items still find their task.
    runIds: runIds ?? parts.map((card) => card.runId),
    finished: !going,
    // 240: the task was created with its FIRST round — a continuation, a reviewer or a correction never moves it.
    // 240b: computed over ALL work rounds, so a filter that hides the first one cannot move the task.
    createdMs: createdMsOf(workAll),
    // The work itself has stopped (every round ended): what hangs on the task can wait for the Lead even while a reviewer is still out.
    // 240f: every work round counts, not only the shown ones.
    workDone: workAll.every((card) => card.outcome !== null),
    associated: parts.some((card) => card.associated),
    unsettled: parts.some((card) => card.unsettled),
    progressMs: progress.length === 0 ? rep.progressMs : Math.min(...progress),
    terminalMs: latest(parts.map((card) => card.terminalMs)),
    decideAttached: rep.decideAttached,
    anomalyKind: rep.anomalyKind,
    // 238: any part of the task landed while undecided (normally the newest round's delivery).
    landed: parts.some((card) => card.landed === true),
    seatFailedCount: (rep.outcome === "failed" ? 1 : 0) + (review === null ? 0 : review.seatFailedCount),
    seatDecideCount: (rep.decideAttached ? 1 : 0) + (review === null ? 0 : review.seatDecideCount),
    face: worst,
  };
}

/** The run a click on the entry opens: the representative round, or a review's first seat. */
const openIdOf = (entry) => entry.openId;

// ===== the page =====

function optionsOf(overview, rows, view) {
  // The projects last used come first; one with no task on the page follows, by name.
  const lastUsed = new Map();
  for (const row of rows) {
    const slug = rowProjectSlug(row);
    const startedMs = msOf(row.startedAt);
    if (slug !== null && startedMs !== null && startedMs > (lastUsed.get(slug) ?? -Infinity)) lastUsed.set(slug, startedMs);
  }
  const projects = (Array.isArray(overview?.projects) ? overview.projects : [])
    .filter((project) => typeof project?.slug === "string")
    .map((project) => ({ value: project.slug, name: text(project.name) ?? project.slug }))
    .sort((a, b) => descNullLast(lastUsed.get(a.value) ?? null, lastUsed.get(b.value) ?? null) || byText(a.name, b.name) || byText(a.value, b.value));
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
 * Batch 273: with the project + unresolved filters on (`copyList`), the page also carries the project's whole
 * open-failure list for its "Copy for the Lead" button.
 *
 * @param {{overview: object, workers: object, attention: object}} bodies — the three bodies of one publication
 * @param {{refMs: number, view: object, startingOpen?: boolean}} context — the publication time (every duration
 *   counts to it), the view state (parseWorkersHash) and whether the Owner opened the Starting line by hand
 *   (asking for status "starting" opens it too)
 */
export function buildWorkers({ overview, workers, attention }, { refMs, view, startingOpen = false }) {
  const rows = listedRows(workers);
  const truncated = workers?.truncated === true;
  const attached = attachmentsOf(attention);
  const options = optionsOf(overview, rows, view);
  const nameOf = (key, value) => options[key]?.find((option) => option.value === value)?.name ?? null;
  // 第 273 批：历史页筛到"一个项目 + 未收尾"时，计数行带一个"复制给主控"——这一项目全部未收尾的件
  // （服务端清单；搜索与其他筛选都不碰它）。没筛到单个项目就没有收件人，不给按钮。
  const copyList = view.project !== null && view.status === "expired"
    ? { name: nameOf("project", view.project) ?? view.project, items: openFailureItems(attention, rows, view.project) }
    : null;

  const shown = rows.filter((row) => matches(row, view, attached));
  const shownIds = new Set(shown.map((row) => row.runId));
  const rowOf = (runId) => rows.find((row) => row.runId === runId);
  const cardsOfRow = new Map(rows.map((row) => [row.runId, cardOf(row, refMs, attached)]));
  // Only a Starting run that is the first and only run of its task folds into the Starting line: a reviewer stays
  // in its review (the task lives in Running while any part has not ended, Starting or not), and a continuation
  // round stays with the rounds before it.
  const rowsOfTask = new Map();
  for (const row of rows) rowsOfTask.set(taskKeyOf(row), (rowsOfTask.get(taskKeyOf(row)) ?? 0) + 1);
  const folds = (row) => statusOf(row) === "starting" && consultOfRow(row) === null && rowsOfTask.get(taskKeyOf(row)) === 1;
  const startingCards = shown.filter(folds).map((row) => cardsOfRow.get(row.runId));
  // Entries are built over ALL other listed cards at once, so the rounds of one task and the seats of one review
  // are one entry even when some have ended and some have not. Batch 240b: the task's identity and creation come
  // from all rows; `shownIds` only hides the parts the filters leave out (never splits or re-orders a task).
  const seatsOf = (groupId) => rows.filter((row) => consultOfRow(row)?.groupId === groupId).map((row) => cardsOfRow.get(row.runId));
  const roundsOf = (taskKey) => rows.filter((row) => taskKeyOf(row) === taskKey && consultOfRow(row) === null).length;
  const entries = entriesOf(
    rows.filter((row) => !folds(row)).map((row) => cardsOfRow.get(row.runId)),
    seatsOf,
    roundsOf,
    (card) => shownIds.has(card.runId),
  );
  // Owner 240: every task list is ordered by when the TASK was created, newest first — a task's place stops
  // moving when its run does something.
  const running = entries.filter((entry) => !entry.finished).sort(compareCreated);
  const finished = entries.filter((entry) => entry.finished).sort(compareCreated);
  // The Starting runs are tasks too: the newest-created first, the same moment by run id.
  startingCards.sort((a, b) => descNullLast(a.startedMs, b.startedMs) || byText(a.runId, b.runId));

  const starting = { count: startingCards.length, cards: startingCards, open: startingOpen || view.status === "starting" };
  // THE visible order: what the page draws, top to bottom, and so what the arrow keys walk. One key per VISIBLE
  // row (a merged review is one row: its first seat's id stands for it), so the arrow-key walk and the drawn rows
  // stay the same list. Owner 240: the whole column is one created-newest-first order — a task does not jump to
  // another place when it ends (its group changed, its creation did not).
  const sequence = [
    ...running.map((entry) => ({ id: openIdOf(entry), createdMs: entry.createdMs, key: entry.key })),
    ...(starting.open ? startingCards.map((card) => ({ id: card.runId, createdMs: card.startedMs, key: card.taskKey })) : []),
    ...finished.map((entry) => ({ id: openIdOf(entry), createdMs: entry.createdMs, key: entry.key })),
  ].sort(compareCreated).map((item) => item.id);

  // The open run: where it stands relative to the filters and the default range.
  //   listed but hidden by the filters        -> "filtered"
  //   not listed, and a filter is set          -> "unlisted" (the project filter alone makes the server cut the
  //                                               rows: absence says nothing about the default range; the panel
  //                                               upgrades it to "projectHidden" once the detail shows another project)
  //   not listed, no filter, list not cut      -> "outOfRange" (the only case that proves it is outside the default range)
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

  // 第 270a 批：历史页一行本来就是**一件事**——"N of M shown" 也按行数（同一口径数总数），
  // 不再按运行数（一个谱系连败几轮、一场会审几席都只占一行）。
  const foldRows = rows.filter(folds);
  const totalTasks = new Set(rows.filter((row) => !folds(row)).map(taskKeyOf)).size + foldRows.length;
  const matchedTasks = entries.length + startingCards.length;

  return {
    view,
    chips,
    options,
    q: cleanQuery(view.q),
    truncated,
    total: totalTasks,
    matched: matchedTasks,
    copyList,
    running: { count: running.length, entries: running },
    starting,
    finished: { count: finished.length, entries: finished },
    sequence,
    empty: totalTasks === 0 ? "none" : matchedTasks === 0 ? "filtered" : null,
    // project: the project filter in force (the panel compares it with the worker's own project); seq: the
    // latest event number the attention evidence names for this run (the Copy ref carries it), or null.
    open: view.run === null ? null : { runId: view.run, note, project: view.project, seq: evidenceSeqFor(attention, view.run) },
  };
}

// ===== the usage window (/api/period), and the Map page: the platform map (batch 237) =====

/** The five counts of the usage card, in their drawn order (the words are i18n's pz.day.*). */
export const PERIOD_CELLS = Object.freeze(["dispatched", "planReview", "planDone", "deliveryReview", "errors"]);

/** A non-negative integer off the wire; anything else is not a count. */
const countOf = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

/** One-decimal cache percentage from known-cache totals; null when knownTotal <= 0. */
const cachedPctOf = (knownCached, knownTotal) => (
  knownTotal > 0 ? Math.round((knownCached / knownTotal) * 1000) / 10 : null
);

/** Known-cache subset pair on a wire usage row/summary: falls back cleanly for legacy `cacheKnown:false`. */
const cachePairOf = (raw, fresh, cached) => {
  const total = fresh + cached;
  const hasPairFields = Object.hasOwn(raw, "cacheKnownCached") || Object.hasOwn(raw, "cacheKnownTotal");
  const pairCached = countOf(raw.cacheKnownCached);
  const pairTotal = countOf(raw.cacheKnownTotal);
  if (hasPairFields) {
    if (pairCached !== null && pairTotal !== null && pairTotal <= total && pairCached <= pairTotal) {
      return { knownCached: pairCached, knownTotal: pairTotal, hasUnknownCache: true };
    }
    return { knownCached: 0, knownTotal: 0, hasUnknownCache: true };
  }
  if (raw.cacheKnown === false) {
    return { knownCached: 0, knownTotal: 0, hasUnknownCache: true };
  }
  return { knownCached: cached, knownTotal: total, hasUnknownCache: false };
};

const withCacheSummary = (base, raw, fresh, cached) => {
  const pair = cachePairOf(raw, fresh, cached);
  return { ...base, fresh, cached, total: fresh + cached, ...pair, cachedPct: cachedPctOf(pair.knownCached, pair.knownTotal) };
};

/** A lane's usage row: the wire's own key, nothing made up. Lists only what was counted (fresh + cached > 0). */
const laneUsageRows = (list) => (Array.isArray(list) ? list : []).flatMap((raw) => {
  if (raw === null || typeof raw !== "object") return [];
  const lane = typeof raw.lane === "string" && raw.lane !== "" ? raw.lane : null; // null: the unassigned row
  const fresh = countOf(raw.fresh);
  const cached = countOf(raw.cached);
  if (fresh === null || cached === null || fresh + cached <= 0) return [];
  return [withCacheSummary({ key: lane ?? "", lane }, raw, fresh, cached)];
});

/**
 * A project's usage row: name falls back to the slug in the view; both unreadable draws as the
 * unassigned row (the interface's own word), so the row survives with a null name and sorts by "".
 */
const projectUsageRows = (list) => (Array.isArray(list) ? list : []).flatMap((raw) => {
  if (raw === null || typeof raw !== "object") return [];
  const slug = typeof raw.slug === "string" && raw.slug !== "" ? raw.slug : null;
  const name = typeof raw.name === "string" && raw.name !== "" ? raw.name : null;
  const fresh = countOf(raw.fresh);
  const cached = countOf(raw.cached);
  if (fresh === null || cached === null || fresh + cached <= 0) return [];
  return [withCacheSummary({ key: slug ?? "", slug, name }, raw, fresh, cached)];
});

/** The biggest total first; a tie reads by the row's key (the wire id, the slug — "" for the unassigned). */
const byUsage = (a, b) => b.total - a.total || byText(a.key, b.key);

/** A subscription's usage row: /api/quota's own order. `title` is the brand's name, else the first lane. */
const subscriptionUsageRows = (list) => (Array.isArray(list) ? list : []).flatMap((raw) => {
  if (raw === null || typeof raw !== "object") return [];
  const lanes = (Array.isArray(raw.lanes) ? raw.lanes : []).filter((lane) => typeof lane === "string" && lane !== "");
  const brand = typeof raw.brand === "string" && Object.hasOwn(BRANDS, raw.brand) ? raw.brand : null;
  if (brand === null && lanes.length === 0) return [];
  const fresh = countOf(raw.fresh);
  const cached = countOf(raw.cached);
  const unrecorded = countOf(raw.unrecorded);
  if (fresh === null || cached === null || unrecorded === null) return [];
  const usedPercent = countOf(raw.usedPercent);
  const row = {
    brand,
    lanes,
    title: brand !== null ? BRANDS[brand].name : lanes[0],
    fresh,
    cached,
    total: fresh + cached,
    unrecorded,
    usedPercent: usedPercent !== null && usedPercent <= 100 ? usedPercent : null,
  };
  // No usage of its own: the row speaks only when something ran unrecorded on it.
  return row.total > 0 || row.unrecorded > 0 ? [row] : [];
});

/** The drawn rows of a usage list: at most eight — the first seven, then one row carrying the rest's sum. */
const USAGE_TOP_ROWS = 7;
const topUsageRows = (rows) => {
  if (rows.length <= USAGE_TOP_ROWS + 1) return { rows, rest: null };
  const tail = rows.slice(USAGE_TOP_ROWS);
  const fresh = tail.reduce((sum, row) => sum + row.fresh, 0);
  const cached = tail.reduce((sum, row) => sum + row.cached, 0);
  const knownCached = tail.reduce((sum, row) => sum + row.knownCached, 0);
  const knownTotal = tail.reduce((sum, row) => sum + row.knownTotal, 0);
  const hasUnknownCache = tail.some((row) => row.hasUnknownCache === true);
  const cachedPct = cachedPctOf(knownCached, knownTotal);
  return {
    rows: rows.slice(0, USAGE_TOP_ROWS),
    rest: {
      n: tail.length,
      fresh,
      cached,
      total: fresh + cached,
      knownCached,
      knownTotal,
      hasUnknownCache,
      cachedPct,
    },
  };
};

/** Batch 312: speed lanes/bases closed set (mirrors runEvent.MODEL_REQUEST_BASES). */
const PERIOD_SPEED_BASES = Object.freeze(["decode", "step"]);

/** Batch 312: the lane × basis speed rows, malformed entries dropped (never repaired). */
const speedRows = (list) => (Array.isArray(list) ? list : []).flatMap((raw) => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
  if (!PERIOD_SPEED_BASES.includes(raw.basis)) return [];
  const lane = raw.lane === null ? null : (typeof raw.lane === "string" && raw.lane !== "" ? raw.lane : undefined);
  if (lane === undefined) return [];
  const tokensPerSec = typeof raw.tokensPerSec === "number" && Number.isFinite(raw.tokensPerSec) && raw.tokensPerSec >= 0
    ? raw.tokensPerSec : null;
  if (tokensPerSec === null) return [];
  const requests = countOf(raw.requests);
  if (requests === null || requests === 0) return [];
  const ttftP50Ms = raw.basis === "decode" && typeof raw.ttftP50Ms === "number"
    && Number.isFinite(raw.ttftP50Ms) && raw.ttftP50Ms >= 0 ? raw.ttftP50Ms : null;
  return [{
    key: `${lane ?? ""}|${raw.basis}`,
    lane,
    basis: raw.basis,
    tokensPerSec,
    ...(raw.basis === "decode" && ttftP50Ms !== null ? { ttftP50Ms } : {}),
    requests,
  }];
});

/**
 * The /api/period answer, normalized — the History usage card's whole view model (the words are the
 * views'). A body without a publication (ready or stale, like the lists), or that does not carry the five counts and the four
 * usage numbers as plain non-negative integers, is not a card: null (the card is not drawn). The
 * lists drop their malformed entries, never repair them. `usage` counts runs by their END time (fresh = new reads, writes
 * and output; cached = cache reads; a continued round counts its own share only); `speed` is the
 * per-lane × basis generation speed (`tokensPerSec` = total output ÷ total generation time, not an
 * average of averages; `ttftP50Ms` only for decode); `subscriptions` answers in /api/quota's own order.
 */
export function buildPeriod(body) {
  if (body === null || typeof body !== "object" || (body.status !== "ready" && body.status !== "stale")) return null;
  const days = body.days === 1 || body.days === 7 || body.days === 30 ? body.days : null;
  const counts = body.counts !== null && typeof body.counts === "object"
    ? PERIOD_CELLS.map((id) => countOf(body.counts[id]))
    : null;
  if (days === null || counts === null || counts.some((n) => n === null)) return null;
  const usageIn = body.usage !== null && typeof body.usage === "object" ? body.usage : {};
  const [runs, unrecorded, fresh, cached] = [countOf(usageIn.runs), countOf(usageIn.unrecorded), countOf(usageIn.fresh), countOf(usageIn.cached)];
  if (runs === null || unrecorded === null || fresh === null || cached === null) return null;
  const allLaneRows = laneUsageRows(usageIn.lanes).sort(byUsage);
  const speed = speedRows(body.speed);
  const speedLaneSet = new Set(speed.filter((row) => tpsValueOf(row.tokensPerSec) !== null).map((row) => row.lane));
  const missingNamed = [];
  let hasMissingUnassigned = false;
  for (const row of allLaneRows) {
    if (speedLaneSet.has(row.lane)) continue;
    if (row.lane === null) hasMissingUnassigned = true;
    else missingNamed.push(row.lane);
  }
  const speedMissingLanes = hasMissingUnassigned ? [...missingNamed, null] : missingNamed;
  const usagePair = cachePairOf(usageIn, fresh, cached);
  return {
    days,
    refMs: msOf(body.generatedAt),
    cells: PERIOD_CELLS.map((id, index) => ({ id, n: counts[index] })),
    usage: {
      runs,
      unrecorded,
      total: fresh + cached,
      cachedPct: cachedPctOf(usagePair.knownCached, usagePair.knownTotal),
      hasUnknownCache: usagePair.hasUnknownCache,
      lanes: topUsageRows(allLaneRows),
      projects: topUsageRows(projectUsageRows(usageIn.projects).sort(byUsage)),
      subscriptions: subscriptionUsageRows(body.subscriptions),
      quotaRead: Array.isArray(body.subscriptions) && body.subscriptions.length > 0,
    },
    speed,
    speedMissingLanes,
  };
}

/** Group and sort period speed rows by basis (decode -> step, descending within each group) and append lanes without speed data. */
export function periodSpeedGroups(period) {
  const rows = (Array.isArray(period?.speed) ? period.speed : []).filter((row) => tpsValueOf(row.tokensPerSec) !== null);
  const groups = PERIOD_SPEED_BASES.flatMap((basis) => {
    const items = rows
      .filter((row) => row.basis === basis)
      .sort((a, b) => b.tokensPerSec - a.tokensPerSec || ((a.lane === null) !== (b.lane === null) ? (a.lane === null ? 1 : -1) : byText(a.lane ?? "", b.lane ?? "")));
    if (items.length === 0) return [];
    const max = items.reduce((big, row) => Math.max(big, row.tokensPerSec), 0);
    return [{ basis, max, rows: items }];
  });
  const missingLanes = groups.length > 0 && Array.isArray(period?.speedMissingLanes) ? period.speedMissingLanes : [];
  return { groups, missingLanes };
}

/** The publication's worker rows, malformed entries dropped — the same set for every page. */
const listedRows = (workers) => (Array.isArray(workers?.workers) ? workers.workers : []).filter((row) => isObject(row) && typeof row.runId === "string");

/** The five stations of a task, left to right (the stage track's own cells). */
export const STATIONS = TRACK_STAGES;

/** Where a failed task broke: the leftmost cell of its track marked as a problem (working when the facts say nothing). */
function brokeAt(track) {
  const at = track === null ? -1 : track.cells.findIndex((cell) => cell.mark === "bad");
  return at >= 0 ? at + 1 : 2;
}

/** How long a going task without activity has been quiet — or the word of why it is marked. */
function quietWhen(card) {
  const silent = card.mark === "health.silent" || card.mark === "kind.silent";
  return silent && card.quietMs !== null ? { kind: "quiet", quietMs: card.quietMs } : { kind: "word", mark: card.mark };
}

/**
 * One live task as the platform map draws it: the station its square stands at (1–5), its look (`mode`: run | wait |
 * fresh | quiet | bad), where it broke when it failed, the time words (`when`) and the small labels. null: nothing
 * live about it (a finished task nobody has to look at again).
 *
 * `primary` is the item that speaks for the task in the Now page's waiting list (primaryOf) — null when no decide
 * item / unhandled failure hangs on it. The map reads the SAME item: its face decides whether the Lead's station is
 * orange (a decide item) or red (a failure), and its own since is the wait. A delivered task with no item is drawn
 * there in the neutral colour only while the Now page says the Lead has not taken it; a delivery the server already
 * handled is not drawn at all. Batch 238: an item the Lead is ALREADY on (primary.waitKind === "handling") is
 * drawn at that station in the neutral colour with its own words, and a landed delivery (waitKind === "landed")
 * is not drawn at all.
 */
function panoTask(entry, primary, refMs) {
  // Batch 240f (Owner's ruling, 3rd narrow review): the map draws ONLY entry.facts — the same representative and
  // the same track the Now page's card reads. The STATION is that track's current cell and nothing else, so both
  // pages stand at the same place by construction. A Lead item (decide / handling / failure / pending verification)
  // decides the COLOUR and the WORDS only; it never moves the square.
  const facts = entry.facts;
  const card = facts.card;
  const rep = facts.representative;
  const track = facts.track;
  const waitKind = primary === null ? null : primary.waitKind ?? waitKindOf(primary);
  if (waitKind === "landed") return null; // 238: landed — Nothing to ask, nothing drawn.
  const trackStation = track === null || track.current === null ? null : STATIONS.indexOf(track.current) + 1;
  let mode;
  let station;
  let failedAt = 0;
  let when;
  if (trackStation !== null) {
    station = trackStation;
    if (primary !== null && waitKind === "handling") {
      // The Lead is on it: the neutral colour and the item's own reason — at the track's own station.
      mode = "handling";
      when = { kind: "handling", handling: primary.handling };
    } else if (primary !== null && primary.kind === "verification_pending"
      && card !== null && Array.isArray(primary.runIds) && primary.runIds.includes(card.runId) && track.current === "verify") {
      // The reminder is THIS displayed round's own verification ("verifying"); the square stays where its track is.
      mode = "run";
      when = { kind: "stage", stage: "verify" };
    } else if (primary !== null) {
      // An item of ANOTHER round of the same task: only its own kind's colour and its own wait/handling reason —
      // never a description of the displayed round's state (240f, narrow review 5).
      if (primary.face.tone === "bad") {
        mode = "bad";
        failedAt = card === null ? 0 : brokeAt(track);
        when = { kind: "failed", why: card === null ? null : card.failure };
      } else {
        mode = "wait";
        when = { kind: "wait", sinceMs: primary.sinceMs ?? entry.terminalMs };
      }
    } else if (rep.consult !== null) {
      // A review seat speaks: the track is at 验证 (delivery review), the words are the review's own count.
      mode = "run";
      when = { kind: "review", in: facts.review === null ? 0 : facts.review.seatsIn, total: facts.review === null ? 0 : facts.review.seatsTotal };
    } else if (card !== null && card.mark === "wk.delivery.notTaken" && rep.runId === card.runId) {
      // Delivered, no decide item, the representative itself is that delivery, and the Now page says the Lead has
      // not taken it: the Lead's station in the neutral colour. The words name when it was delivered.
      mode = "fresh";
      when = { kind: "delivered", agoMs: card.terminalMs === null ? null : Math.max(0, refMs - card.terminalMs) };
    } else if (rep.outcome !== null) {
      // A stopped run whose track still has a current cell (e.g. a verification with no result yet).
      mode = "run";
      when = { kind: "stage", stage: track.current };
    } else if (rep.tone === "warn") {
      mode = "quiet";
      when = quietWhen(rep);
    } else {
      mode = "run";
      when = station === 1 ? { kind: "fresh" } : { kind: "run", sinceMs: facts.sinceMs };
    }
  } else if (entry.workDone && primary !== null && waitKind === "handling") {
    // No current cell: the Lead's station is where a hanging item stands (the endpoint writing).
    mode = "handling";
    station = 5;
    when = { kind: "handling", handling: primary.handling };
  } else if (entry.workDone && primary !== null) {
    // The Lead's turn, exactly as the Now page's waiting list says it: the speaking item's face and its own wait.
    station = 5;
    if (primary.face.tone === "bad") {
      mode = "bad";
      failedAt = card === null ? 0 : brokeAt(track);
      when = { kind: "failed", why: card === null ? null : card.failure };
    } else {
      mode = "wait";
      when = { kind: "wait", sinceMs: primary.sinceMs ?? entry.terminalMs };
    }
  } else if (entry.finished) {
    if (card !== null && card.mark === "wk.delivery.notTaken") {
      mode = "fresh";
      station = 5;
      when = { kind: "delivered", agoMs: card.terminalMs === null ? null : Math.max(0, refMs - card.terminalMs) };
    } else return null;
  } else if (rep.consult !== null) {
    // A review with no work round of its own (plan review) has no track: the review's station.
    mode = "run";
    station = facts.review !== null && facts.review.reviewOf === null ? 2 : 4;
    when = { kind: "review", in: facts.review === null ? 0 : facts.review.seatsIn, total: facts.review === null ? 0 : facts.review.seatsTotal };
  } else if (rep.outcome !== null) {
    // All work stopped, but a review session the server still calls unfinished has no listed live seat.
    mode = "run";
    station = 4;
    when = { kind: "review", in: facts.review?.seatsIn ?? 0, total: facts.review?.seatsTotal ?? 0 };
  } else {
    return null;
  }
  // The head count and the disagreement tag are the shown session's own facts (240f) — never another session's item.
  const reviewers = facts.review === null
    ? null
    : { total: facts.review.seatsTotal, in: facts.review.seatsIn, split: facts.split };
  return {
    key: entry.key,
    runId: openIdOf(entry),
    runIds: entry.runIds,
    title: card !== null ? card.title : entry.title,
    lane: facts.lane,
    // 240f: the same representative and timer the Now card reads — exposed so a test can prove the pages agree.
    representative: rep === null ? null : rep.runId,
    sinceMs: facts.sinceMs,
    // The row label the Now page's rows use too (240f): ONE derivation, both pages.
    label: facts.rowLabel,
    mode,
    station,
    failedAt,
    // 331b: an open question — the track is walked up to the work only; nothing was delivered or verified.
    askedAt: primary !== null && primary.kind === "worker_question" && mode === "wait" ? 2 : 0,
    when,
    rounds: entry.rounds,
    reviewers,
    // 240: the task's creation time and key travel with it — the map orders its tracks by them.
    createdMs: entry.createdMs,
    key: entry.key,
    projectSlug: rep.projectSlug,
    projectName: rep.projectName,
  };
}

/**
 * The platform map (照原型的站台图): five stations — dispatch, work, deliver, verify, the Lead's turn — and, per
 * project, one track for every LIVE task (going, waiting for the Lead, delivered and not taken yet). Finished
 * work nobody has to look at again is History's. Every project card is FOLDED by default — whatever its count and
 * whatever is wrong in it (Owner 240: the old "more than 12 tasks / more than 5 projects" rule and its exception
 * are gone); the Owner's own open / closed choice is the page's (app.js's pzOpen), never this view model's.
 * The tracks of a project and the projects themselves are ordered by creation, newest first (Owner 240): a
 * project's place is its newest-created task, so nothing jumps when a run does something.
 *
 * Batch 274: `rests` — every project with unresolved failures (the server's count, one per task), whether or not
 * something is moving in it, most unresolved first, each carrying the server's open-failure list (`failures`) for
 * its copy button. The page folds them into one line under the cards; a project's own band never speaks of them.
 */
export function buildPano({ overview, workers, attention }, { refMs }) {
  const rows = listedRows(workers);
  const names = projectNamesOf(overview);
  const unresolvedOf = projectUnresolvedCounts(overview);
  const attached = attachmentsOf(attention);
  const rowsById = new Map(rows.map((row) => [row.runId, row]));
  const need = decorateNeed(buildAttention({ attention, workers, projectNames: names }, { refMs, project: null }), rowsById, attached);
  const vm = buildWorkers({ overview, workers, attention }, { refMs, view: emptyView() });
  // A run that is only dispatching is a task of its own, one card.
  const starting = vm.starting.cards.map((card) => entriesOf([card], () => [], () => 1)[0]);
  const entries = [...vm.running.entries, ...starting, ...vm.finished.entries];
  const buckets = waitingByTask(need, entries);
  const byProject = new Map();
  for (const entry of entries) {
    const bucket = buckets.get(entry.key);
    // The SAME speaking item the Now page's waiting list puts on the card (nil: nothing hangs on the task).
    const primary = bucket === undefined ? null : primaryOf(bucket, refMs);
    const task = panoTask(entry, primary, refMs);
    if (task === null || task.projectSlug === null) continue;
    const list = byProject.get(task.projectSlug);
    if (list === undefined) byProject.set(task.projectSlug, [task]);
    else list.push(task);
  }
  // Owner 240: one order for the tracks — the newest-created task first, the same moment by taskKey. A station,
  // a colour or the latest activity never reorders them.
  const projects = [...byProject].map(([slug, tasks]) => ({
    key: slug,
    name: names.get(slug) ?? tasks[0].projectName ?? slug,
    tasks: tasks.sort(compareCreated),
    attention: tasks.some((task) => task.mode === "bad" || task.mode === "wait"),
    // The project's own place: its newest-created task (Owner 240 — no "something is wrong first" rule any more).
    createdMs: latest(tasks.map((task) => task.createdMs)),
  })).sort(compareCreated);
  const rests = [...names]
    .filter(([slug]) => unresolvedOf.has(slug))
    .map(([slug, name]) => ({ key: slug, name, unresolved: unresolvedOf.get(slug), failures: openFailureItems(attention, rows, slug) }))
    .sort((a, b) => b.unresolved - a.unresolved || byText(a.key, b.key));
  const taskCount = projects.reduce((sum, project) => sum + project.tasks.length, 0);
  const known = (Array.isArray(overview?.projects) ? overview.projects : []).filter((project) => typeof project?.slug === "string").length;
  const truncated = workers?.truncated === true;
  return {
    stations: STATIONS.map((id, index) => ({ id, n: projects.reduce((sum, project) => sum + project.tasks.filter((task) => task.station === index + 1).length, 0) })),
    projects,
    rests,
    taskCount,
    projectCount: known,
    truncated,
  };
}

/** slug → the server's unresolved-failure count for that project (0 when absent / not a count). */
function projectUnresolvedCounts(overview) {
  const out = new Map();
  for (const project of Array.isArray(overview?.projects) ? overview.projects : []) {
    if (typeof project?.slug !== "string") continue;
    const count = project.unresolvedCount;
    if (Number.isInteger(count) && count > 0) out.set(project.slug, count);
  }
  return out;
}

/**
 * Batch 273: the server's open-failure list for ONE project, as the copy line needs it — the failure's
 * run ids (oldest first, every round) and the newest title the listed rows carry for any of them (null:
 * the line keeps the run numbers alone). The list itself is the server's (attention.openFailures); nothing
 * here decides whether a failure is unresolved.
 */
function openFailureItems(attention, rows, projectSlug) {
  const titles = new Map();
  for (const row of rows) {
    const title = text(row.title);
    if (title !== null) titles.set(row.runId, title);
  }
  const items = [];
  for (const item of Array.isArray(attention?.openFailures) ? attention.openFailures : []) {
    if (!isObject(item) || item.projectSlug !== projectSlug) continue;
    if (item.kind === "question") continue; // 331b: a worker question is not in the failure copy list
    const runIds = (Array.isArray(item.runIds) ? item.runIds : []).filter((runId) => typeof runId === "string" && runId.length > 0);
    if (runIds.length === 0) continue;
    const latest = [item.latestRunId, ...runIds.slice().reverse()].map((runId) => titles.get(runId)).find((title) => title !== undefined);
    items.push({ runIds, title: latest ?? null });
  }
  return items;
}

/** The page vm of buildMain's map result plus the platform map. */
export function mapPage(main) {
  const { bodies, refMs, ...rest } = main;
  return { ...rest, ...buildPano(bodies, { refMs }) };
}

/**
 * The event number to put in a reference to `runId`: the latest (greatest) event number among the evidence
 * the attention items name for THAT run — a failed run's terminal event, a silent run's last real action, a
 * delivery's settle event. Evidence without a number (an old transcript) counts for nothing; no evidence at
 * all is null and the reference stays the bare run number. Nothing is made up.
 */
export function evidenceSeqFor(attention, runId) {
  let best = null;
  // 第 242a 批：过期未处理的 failed 事项也带自己的证据事件号——历史页的 Copy ref 照旧
  // 指向那次失败的终态事件（不是因为没有窗口内事项就退回裸 runId）。
  for (const section of ["decide", "anomalies", "resolved", "expired"]) {
    for (const item of Array.isArray(attention?.[section]) ? attention[section] : []) {
      for (const entry of isObject(item) && Array.isArray(item.evidence) ? item.evidence : []) {
        if (isObject(entry) && entry.runId === runId && Number.isInteger(entry.seq) && entry.seq > 0 && (best === null || entry.seq > best)) best = entry.seq;
      }
    }
  }
  return best;
}

/**
 * The ask a run's detail copies: the waiting item that speaks for its TASK — the same item the Now page's
 * waiting row stands for (WAIT_KIND_ORDER) — not merely the first item naming the open run. `rows` are the
 * publication's /api/workers rows (the task's rounds and reviewers); without them only the open run's own
 * items count. null when nothing waits on the task. The returned name may be null (the view then says the
 * kind's own word, exactly as the waiting row does).
 */
export function askOfTask(attention, rows, runId, title = null) {
  const listed = Array.isArray(rows) ? rows.filter((row) => isObject(row) && typeof row.runId === "string") : [];
  const mine = listed.find((row) => row.runId === runId);
  const taskKey = mine === undefined ? null : taskKeyOf(mine);
  const involved = new Set([runId]);
  for (const row of listed) if (taskKey !== null && taskKeyOf(row) === taskKey) involved.add(row.runId);
  const rank = (raw) => {
    const at = WAIT_KIND_ORDER.indexOf(String(raw.kind));
    return at < 0 ? WAIT_KIND_ORDER.length : at;
  };
  const candidates = [];
  for (const section of ["decide", "anomalies"]) {
    for (const raw of Array.isArray(attention?.[section]) ? attention[section] : []) {
      if (!isObject(raw)) continue;
      // The waiting list's own filter: every decide item, and only a FAILURE from the anomalies.
      if (section === "anomalies" && raw.kind !== "failed") continue;
      // 238: an item the Lead is already on is not an ask.
      if (handlingOf(raw) !== null) continue;
      const ids = [...(Array.isArray(raw.runIds) ? raw.runIds : []), ...(Array.isArray(raw.seatRunIds) ? raw.seatRunIds : [])];
      if (ids.some((id) => involved.has(id))) candidates.push(raw);
    }
  }
  candidates.sort((a, b) => rank(a) - rank(b) || ascNullLast(msOf(a.since), msOf(b.since)) || byText(String(a.id), String(b.id)));
  const raw = candidates[0];
  if (raw === undefined) return null;
  const laneItem = raw.kind === "quota_exhausted" || raw.kind === "rate_limited";
  const ids = [...(Array.isArray(raw.runIds) ? raw.runIds : []), ...(Array.isArray(raw.seatRunIds) ? raw.seatRunIds : [])];
  const row = ids.map((id) => listed.find((entry) => entry.runId === id)).find((entry) => entry !== undefined);
  const name = laneItem ? text(raw.laneKey) : text(row?.title) ?? text(row?.subtitle) ?? text(title);
  return { kind: String(raw.kind), name, ref: refOf(raw) };
}

/**
 * The page vm of buildMain's Workers result plus the view state, and the usage card of the window the
 * fragment names (`periodBody`: the page's own /api/period answer for that window; null while it has
 * not arrived — the card then draws its dashes, or not at all when the route never answered). The
 * window is the page's whole business, never the filtered list's: a project filter or a search leaves
 * it alone.
 */
export function workersPage(main, view, startingOpen = false, periodBody = null) {
  const { bodies, refMs, ...rest } = main;
  return {
    ...rest,
    ...buildWorkers(bodies, { refMs, view, startingOpen }),
    period: buildPeriod(periodBody),
  };
}

// ===== the Now page (batch 235a; one task one card, batch 237) =====

/**
 * What waits for the Lead is a thing that has STOPPED: every decide item (delivered and not taken, the reviewers
 * disagree, verification failed, the lane's quota ran out …) and a failed run. A silent, process-only or throttled
 * run is still going: its own card in Running says so, in the attention colour, and that is its only place.
 */
const isWaitingItem = (item) => item.section === "decide" || item.kind === "failed";

/** Which item speaks for a task that has several: the reviewers' disagreement first, the plain failure last. */
const WAIT_KIND_ORDER = Object.freeze(["consult_split", "quota_exhausted", "verification_failed", "verification_unavailable", "verification_pending", "delivery_ambiguous", "awaiting_decision", "worker_question", "failed"]);

/**
 * The waiting items, bucketed by the task they hang on (an item names its runs; a split review names the
 * reviewed run, then its reviewers). An item whose task is still running is not waiting — the task is in
 * Running, and its items wait until it has stopped (batch 240b: running first; a review seat still out keeps
 * the whole task in Running, delivery or not). An item no listed run answers to (a lane's quota, say) is a
 * bucket of its own, with no task.
 */
function waitingByTask(need, entries) {
  const entryByRun = new Map();
  for (const entry of entries) for (const runId of entry.runIds) entryByRun.set(runId, entry);
  const items = [...need.decide.items, ...need.decide.legacy, ...need.anomalies.items, ...need.anomalies.legacy].filter(isWaitingItem);
  const buckets = new Map();
  for (const item of items) {
    const entry = [...item.runIds, ...item.seatRunIds].map((runId) => entryByRun.get(runId)).find((found) => found !== undefined) ?? null;
    // Running first (Owner 240b): a task with ANY member still running (a work round or a review seat) is drawn
    // in Running only; its open items wait until the task has stopped.
    if (entry !== null && !entry.finished) continue;
    const key = entry === null ? `item:${item.id}` : entry.key;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { entry, items: [item] });
    else bucket.items.push(item);
  }
  return buckets;
}

/**
 * One waiting card per task: the primary item speaks. Its own face is the card's square and status word, and its
 * own since is the wait (a decide item hanging on an older round is the one that asks, not the representative
 * round's colour or the task's other items' waits). The entry stays for the title, the rounds and the reviewers;
 * only when an item has no face of its own (no listed run) does the entry's status colour stand in.
 *
 * Batch 238: every primary also carries `waitKind`, the ONE classification both the Now page and the map read
 * (model.handlingOf): "waiting" (nobody touched it), "handling" (the Lead is already on it), "landed" (the
 * commit is on the default branch and nobody recorded the decision).
 */
export const waitKindOf = (item) => (item.landed === true ? "landed" : handlingOf(item) !== null ? "handling" : "waiting");

function primaryOf(bucket, refMs) {
  const rank = (item) => {
    const at = WAIT_KIND_ORDER.indexOf(item.kind);
    return at < 0 ? WAIT_KIND_ORDER.length : at;
  };
  // A task's own sections are decided by the item that speaks for it. "Waiting for the Lead" comes
  // before "Being handled": an OLD round's handling must never hide a NEW round that truly waits
  // (240b). Only when nothing waits does a handled item speak; a landed one (in no section) last.
  const waitRank = (item) => {
    const kind = waitKindOf(item);
    return kind === "waiting" ? 0 : kind === "handling" ? 1 : 2;
  };
  // 242b rounds 8 and 10: among several "being handled" items the task's NEWEST round speaks — first the item
  // hanging on the representative round (the entry's card), else the latest handled one. And an item whose
  // "a newer round exists" names the representative itself (or an older round of the same task) does not speak at
  // all: the newest round has no item of its own yet (its delivery is too fresh for the 2-hour reminder), and an
  // old round's claim would tell the Owner that a newer round exists behind the row that IS that round. When every
  // item is silenced that way the task simply has no item — both pages draw the representative's own status.
  // "Waiting for the Lead" still comes first and keeps its own order (the longest wait first).
  const representative = bucket.entry?.card ?? null;
  const round = representative === null ? null : representative.runId;
  const membersByRun = new Map((bucket.entry?.members ?? []).map((member) => [member.runId, member]));
  const namesTheRow = (item) => {
    const handling = item.handling;
    if (handling === null || handling === undefined || handling.kind !== "newer_run") return false;
    const evidence = handling.evidence;
    if (typeof evidence !== "string" || evidence === "") return false;
    if (round !== null && evidence === round) return true;
    const member = membersByRun.get(evidence);
    // Only a work round of this task can be "an older round" of the representative; a seat is not a round.
    if (member === undefined || member.consult !== null) return false;
    const started = member.startedMs ?? null;
    const repStarted = representative === null ? null : representative.startedMs ?? null;
    return started !== null && repStarted !== null && started <= repStarted;
  };
  const candidates = bucket.items.filter((item) => !namesTheRow(item));
  if (candidates.length === 0) return null;
  const onRound = (item) => (round !== null && item.runIds.includes(round) ? 1 : 0);
  const compare = (a, b) => {
    const byWait = waitRank(a) - waitRank(b);
    if (byWait !== 0) return byWait;
    if (waitRank(a) === 1) return onRound(b) - onRound(a) || descNullLast(a.sinceMs, b.sinceMs) || byText(a.id, b.id);
    return rank(a) - rank(b) || ascNullLast(a.sinceMs, b.sinceMs) || byText(a.id, b.id);
  };
  const items = [...candidates].sort(compare);
  const primary = items[0];
  const since = primary.sinceMs;
  primary.durationMs = since === null ? null : Math.max(0, refMs - since);
  primary.entry = bucket.entry;
  primary.waitKind = waitKindOf(primary);
  if (primary.face === undefined && bucket.entry !== null) primary.face = { ...bucket.entry.face };
  return primary;
}

/**
 * What one waiting item needs for its card, read straight from the rows the item names: the primary run's
 * stage track (the verification word of its sentence). Nothing is invented: without a listed row there is no
 * track and the item itself is all there is — its own section's attachment, so the square is still the attention
 * colour with the item's own word.
 */
function decorateNeedItem(item, rowsById, attached) {
  const primary = item.workers[0] ?? null;
  const row = primary === null ? undefined : rowsById.get(primary.runId);
  item.track = row === undefined ? null : trackFromRow(row, attachmentIn(attached, row.runId).decide);
  const own = primary === null ? NO_ATTACHMENT : attachmentIn(attached, primary.runId);
  const attachment = own.any ? own : { decide: item.section === "decide", anomalyKind: item.section === "anomalies" ? item.kind : null, any: true };
  // 238: an item the Lead is already on never paints the attention colour — its square is the neutral one.
  item.face = item.handling !== null && item.handling !== undefined
    ? { tone: "idle", mark: "wk.handling" }
    : rowStatusOf(row ?? {}, attachment);
  item.entry = null;
  return item;
}

/** Every item of the attention gets its face (the Now cards and the platform map read the same one). */
function decorateNeed(need, rowsById, attached) {
  for (const list of [need.decide.items, need.decide.legacy, need.anomalies.items, need.anomalies.legacy]) {
    for (const item of list) decorateNeedItem(item, rowsById, attached);
  }
  return need;
}

/** The waiting list's order: the longest wait first (the earliest start), an unknown start last, then the id. */
const compareWaiting = (a, b) => ascNullLast(a.sinceMs, b.sinceMs) || byText(a.id, b.id);

/**
 * "Being handled" is a task list like the others (Owner 240): the newest-created task first, its taskKey breaking a
 * tie; an item with no listed task has no creation time and goes last, by its own id.
 */
const compareHandled = (a, b) => descNullLast(a.entry?.createdMs ?? null, b.entry?.createdMs ?? null)
  || byText(a.entry?.key ?? a.id, b.entry?.key ?? b.id);

/**
 * Batch 240f: while a REVIEW seat speaks for the task, the five cells stand where the platform map draws the
 * task — 验证 in progress (the map's "in review" station, the 4th), and it is the ONLY cell in progress (sol's
 * must-fix 1: a running work round behind the review must not also light 干活); 主控处理 waits for the Lead.
 * Only the cells change; the track's dead fact is the run's own.
 */
function trackWhileReviewRuns(track) {
  if (track === null) return null;
  const cells = track.cells.map((cell) => {
    if (cell.id === "verify") return { ...cell, mark: "current" };
    // The Lead's turn is off while a review seat speaks — a decided work round behind it does not light it
    // (an "ended on purpose" mark stays: it was never lit and still says how that work was closed).
    if (cell.id === "decide") return { ...cell, mark: cell.mark === "ended" ? "ended" : "future" };
    if (cell.mark !== "current") return cell;
    // A work cell that is still running cannot be drawn as done; it is not observed behind the review either.
    return { ...cell, mark: "unknown" };
  });
  return { cells, current: "verify", dead: track.dead };
}

/**
 * How long a finished task stays in "Just finished" (Owner 240): two hours, counted from the end of the round
 * that stands for the task. Anything older is History's.
 */
export const RECENT_WINDOW_MS = 2 * 60 * 60 * 1000;

/** The end of the round that stands for a finished task (its own; a review-only task: its latest seat). */
const representativeEndMs = (entry) => (entry.kind === "card" ? entry.card.terminalMs : entry.terminalMs);

// ===== the subscription quota cells (the lanes page's section 01) =====

const knownBrand = (brand) => typeof brand === "string" && Object.hasOwn(BRANDS, brand);

/**
 * The subscription's quota state, served by the server (application/quotaState.js owns the words:
 * surplus/normal/tight/exhausted/unknown/untracked). The page never imports src/application — it
 * only knows the words: tight and exhausted light the cell, every other word (or a missing field
 * from an older server) stays neutral.
 */
const QUOTA_STATES = new Set(["surplus", "normal", "tight", "exhausted", "unknown", "untracked"]);
const quotaStateOf = (value) => (typeof value === "string" && QUOTA_STATES.has(value) ? value : null);

/** A window's left percent, clamped into 0..100; null when the answer carries no usable number. */
const leftPercentOf = (value) => (Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : null);

/**
 * The /api/quota answer, normalized. A malformed entry is dropped, never repaired: a subscription
 * without lanes AND without a brand says nothing and is left out; windows and balances exist only
 * for a status "ok" (any other status draws "unreadable"). null when the body itself is unusable
 * (the route missing, a failed answer the page keeps showing its last good body for).
 */
export function parseQuota(body) {
  if (body === null || typeof body !== "object") return null;
  const subscriptions = [];
  for (const raw of Array.isArray(body.subscriptions) ? body.subscriptions : []) {
    if (raw === null || typeof raw !== "object") continue;
    const lanes = (Array.isArray(raw.lanes) ? raw.lanes : []).filter((lane) => typeof lane === "string" && lane !== "");
    const brand = knownBrand(raw.brand) ? raw.brand : null;
    if (lanes.length === 0 && brand === null) continue;
    const ok = raw.status === "ok";
    const quotaState = quotaStateOf(raw.quotaState);
    const windows = ok
      ? (Array.isArray(raw.windows) ? raw.windows : []).flatMap((win) => {
        if (win === null || typeof win !== "object") return [];
        const left = leftPercentOf(win.leftPercent);
        return left === null ? [] : [{ mins: Number.isFinite(win.windowMins) && win.windowMins > 0 ? win.windowMins : null, left, resetMs: msOf(win.resetsAt), regen: win.regen === true, behind: win.behind === true, low: win.low === true, used: win.used === true, surplus: win.surplus === true }];
      })
      : [];
    const balances = ok
      ? (Array.isArray(raw.balances) ? raw.balances : []).flatMap((balance) => {
        if (balance === null || typeof balance !== "object" || !Number.isFinite(balance.total)) return [];
        return typeof balance.currency === "string" && balance.currency !== "" ? [{ currency: balance.currency, total: balance.total, stopped: balance.stopped === true }] : [];
      })
      : [];
    subscriptions.push({ brand, lanes, ok, quotaState, windows, balances, title: brand !== null ? BRANDS[brand].name : lanes[0], observedAtMs: msOf(raw.observedAt) });
  }
  const laneBrands = {};
  for (const [lane, brand] of Object.entries(body.laneBrands !== null && typeof body.laneBrands === "object" ? body.laneBrands : {})) {
    if (lane !== "") laneBrands[lane] = knownBrand(brand) ? brand : null; // null: a registered lane with no known logo
  }
  const hiddenLanes = [...new Set((Array.isArray(body.hiddenLanes) ? body.hiddenLanes : [])
    .filter((lane) => typeof lane === "string" && lane !== ""))].sort();
  return { subscriptions, laneBrands, hiddenLanes, readAtMs: msOf(body.readAt), refreshing: body.refreshing === true };
}

/**
 * The quota cells of the lanes page: one per subscription (the running count is the sum of the
 * overview's lanes[].running over the subscription's lanes; a lane's throttle / quota mark travels
 * with the cell that owns it), then — last — a bare cell per lane that is running or marked but in
 * NO subscription and not hidden (no quota source: only its name, its count and its mark).
 */
export function buildQuota({ quota, overview }) {
  const parsed = parseQuota(quota?.body ?? null);
  const hidden = new Set(parsed?.hiddenLanes ?? []);
  const runningByLane = new Map();
  const markByLane = new Map();
  for (const lane of Array.isArray(overview?.lanes) ? overview.lanes : []) {
    if (lane === null || typeof lane !== "object" || typeof lane.laneKey !== "string") continue;
    runningByLane.set(lane.laneKey, Number.isInteger(lane.running) && lane.running > 0 ? lane.running : 0);
    if (lane.capacity !== null && typeof lane.capacity === "object"
      && (lane.capacity.kind === "quota_exhausted" || lane.capacity.kind === "rate_limited")) {
      markByLane.set(lane.laneKey, { kind: lane.capacity.kind, observedAtMs: msOf(lane.capacity.observedAt) });
    }
  }
  const covered = new Set();
  const cells = (parsed?.subscriptions ?? []).map((sub) => {
    for (const lane of sub.lanes) covered.add(lane);
    const runningBySub = Object.fromEntries(sub.lanes.map((lane) => [lane, runningByLane.get(lane) ?? 0]));
    return {
      key: `sub:${sub.lanes[0] ?? sub.brand}`,
      brand: sub.brand,
      title: sub.title,
      bare: false,
      lanes: sub.lanes,
      runningByLane: runningBySub,
      running: sub.lanes.reduce((sum, lane) => sum + runningBySub[lane], 0),
      ok: sub.ok,
      // The server's own quota-state word for this subscription; tight/exhausted light the cell
      // (the page's old 20%-left and ¥5-DeepSeek lines are gone — the server owns the rule now).
      quotaState: sub.quotaState ?? null,
      windows: sub.windows,
      balances: sub.balances,
      // "Quota used up" seen before THIS subscription's own good read is history: what the read says
      // now stands. The judgement is per subscription (the global readAt is the earliest across all
      // of them — one stale cell must not keep another cell's mark standing).
      marks: sub.lanes.flatMap((lane) => {
        const mark = markByLane.get(lane);
        const outdated = mark?.kind === "quota_exhausted" && sub.ok && sub.observedAtMs !== null && mark.observedAtMs !== null && mark.observedAtMs < sub.observedAtMs;
        return mark === undefined || outdated ? [] : [{ lane, ...mark }];
      }),
    };
  });
  for (const [lane, running] of runningByLane) {
    if (covered.has(lane) || hidden.has(lane) || (running === 0 && !markByLane.has(lane))) continue;
    cells.push({
      key: `lane:${lane}`,
      brand: parsed?.laneBrands?.[lane] ?? null,
      title: lane,
      bare: true,
      lanes: [lane],
      runningByLane: { [lane]: running },
      running,
      ok: true,
      quotaState: null, // no subscription behind it — no served state word, never lit
      windows: [],
      balances: [],
      marks: markByLane.has(lane) ? [{ lane, ...markByLane.get(lane) }] : [],
    });
  }
  return {
    cells,
    readAtMs: parsed?.readAtMs ?? null,
    refreshing: quota?.refreshing === true || parsed?.refreshing === true,
  };
}

/** The lanes a picked cell stands for (null: nothing is picked — the page shows every task). */
export function pickedLanesOf(quota, pick) {
  if (typeof pick !== "string") return null;
  const cell = (quota?.cells ?? []).find((cell) => cell.key === pick);
  return cell === undefined ? null : new Set(cell.lanes);
}

/**
 * The Now page's view model, from the three bodies of one publication plus the quota body. A TASK is one
 * card or row everywhere (batch 237): the rounds of a piece of work and its reviewers are one. Sections,
 * each task in exactly one: the subscription quota cells (01), Running (any part of it is still going — a
 * silent run too, in the attention colour), then Waiting for the Lead (it has stopped and an item waits on
 * it: the longest wait first, the ones older than 7 days folded at the end and left out of "the longest
 * wait"), then Being handled (batch 238: the Lead is already on it — a newer round exists or the commit was
 * taken into another branch; neutral, no wait time, no "longest wait"), then Just finished (the
 * newest-created task first, only what ended within RECENT_WINDOW_MS; a landed delivery is in no section at
 * all). Counts are tasks. A solo entry carries its stage track (inferred by model.trackFromRow); a review
 * entry carries its reviewers.
 */
const POST_WORK_WAIT_KINDS = new Set(["consult_split", "verification_pending", "awaiting_decision", "worker_question"]);

/** 只数"worker 已交差、正在验证或等验收"的交付；失败待处理（含旧失败）、已落地或已接手均不算。 */
function isPostWorkDelivery(entry, primary) {
  if (entry.landed === true) return false;
  const waitKind = primary === null ? null : primary.waitKind ?? waitKindOf(primary);
  if (waitKind === "landed" || waitKind === "handling") return false;
  const card = entry.facts?.card ?? null;
  const track = entry.facts?.track ?? null;
  if (card === null || card.projectSlug === null || card.outcome !== "completed" || card.delivery?.problem != null) return false;
  if (track === null || track.cells.some((cell) => cell.mark === "bad")) return false;
  if (primary !== null && (primary.face?.tone === "bad" || !POST_WORK_WAIT_KINDS.has(primary.kind))) return false;
  return track.current === "verify" || track.current === "decide";
}

export function buildNow({ overview, workers, attention, quota = null, projectNames = new Map() }, { refMs, project = null }) {
  const need = buildAttention({ attention, workers, projectNames }, { refMs, project });
  const rowsById = new Map((Array.isArray(workers?.workers) ? workers.workers : [])
    .filter((row) => isObject(row) && typeof row.runId === "string")
    .map((row) => [row.runId, row]));
  const attached = attachmentsOf(attention);
  // Every item gets its face — the ones that end up folded away too: a card draws whatever the list hands it.
  decorateNeed(need, rowsById, attached);
  const vm = buildWorkers({ overview, workers, attention }, { refMs, view: emptyView() });
  // 240f (sol's must-fix 1–3): the card's representative, timer, cells, status and shown review all come from
  // the one derivation made in entriesOf (entry.facts); this page only draws them. A Starting run is its own
  // task: the same derivation over the single member (kept beside the cards — the facts hold the members and
  // are not attached onto a card, which would make the view model circular).
  const startingFacts = vm.starting.cards.map((card) => {
    const facts = taskFactsOf([card]);
    card.sinceMs = facts.sinceMs;
    card.track = facts.track;
    return facts;
  });
  const waiting = [...waitingByTask(need, [...vm.running.entries, ...vm.finished.entries]).values()]
    .map((bucket) => primaryOf(bucket, refMs))
    // 242b round 10: a task whose every item was silenced (an old round calling the representative "newer") has no
    // item at all — it is drawn by its own representative, in Running / Just finished, never as a waiting row.
    .filter((item) => item !== null);
  // 238: three kinds, ONE judgement (primary.waitKind) — waiting (the section below), being handled (its own
  // section, neutral, no wait time), landed (in no section at all; History and lead_preflight carry it).
  const waitingNow = waiting.filter((item) => item.waitKind === "waiting");
  // "Waiting for the Lead" keeps its own order: the longest wait first (that moment never moves, and the most
  // urgent must not be folded away). "Being handled" is ordered like every other task list (Owner 240).
  const handling = waiting.filter((item) => item.waitKind === "handling").sort(compareHandled);
  for (const item of handling) item.durationMs = null; // being handled is not a wait: no dial, never "old"
  const isOld = (item) => item.durationMs !== null && item.durationMs > LEGACY_AFTER_MS;
  const items = waitingNow.filter((item) => !isOld(item)).sort(compareWaiting);
  const legacy = waitingNow.filter(isOld).sort(compareWaiting);
  // A task in any of the three kinds leaves Running / Just finished: it is drawn once, in its own section.
  const waitingEntries = new Set(waiting.map((item) => item.entry).filter((entry) => entry !== null));
  const activeEntries = vm.running.entries.filter((entry) => !waitingEntries.has(entry));
  let postWork = 0;
  // 只在 active 与 starting 都为空时才计算 02 Working 空栏提示的 N，不每次重跑 buildPano。
  if (activeEntries.length === 0 && vm.starting.count === 0) {
    let dirWaiting = waiting;
    if (project !== null) {
      const dirNeed = decorateNeed(buildAttention({ attention, workers, projectNames }, { refMs, project: null }), rowsById, attached);
      dirWaiting = [...waitingByTask(dirNeed, vm.finished.entries).values()]
        .map((bucket) => primaryOf(bucket, refMs))
        .filter((item) => item !== null);
    }
    const primaryByKey = new Map();
    for (const item of dirWaiting) {
      if (item.entry !== null) primaryByKey.set(item.entry.key, item);
    }
    for (const entry of vm.finished.entries) {
      if (isPostWorkDelivery(entry, primaryByKey.get(entry.key) ?? null)) postWork += 1;
    }
  }
  const starts = items.map((item) => item.sinceMs).filter((ms) => ms !== null);
  return {
    need,
    wait: { items, legacy, total: waitingNow.length, sinceMs: starts.length === 0 ? null : Math.min(...starts) },
    handling: { items: handling, total: handling.length },
    // The unfinished tasks: the list's running entries first (associated items first, longest without
    // progress), then the Starting ones (the list's own order) — they have not ended either.
    active: { entries: activeEntries },
    starting: { count: vm.starting.count, cards: vm.starting.cards, facts: startingFacts },
    postWork,
    // Landed deliveries are in no section of this page (238), even without an attention item; "Just finished"
    // holds only what ended within the last two hours (240) — an end time nobody can read is not inside it.
    recent: {
      entries: vm.finished.entries.filter((entry) => {
        if (waitingEntries.has(entry) || entry.landed === true) return false;
        const endedMs = representativeEndMs(entry);
        return endedMs !== null && refMs - endedMs <= RECENT_WINDOW_MS;
      }),
    },
    quota: buildQuota({ quota, overview }),
  };
}

/**
 * The page vm of buildMain's Now result. `project` narrows the waiting list (the fragment's
 * filter); the runs stay whole-directory, like the Attention page they replace. `quota` is the
 * app's last /api/quota answer ({ body, refreshing }) — its absence leaves the cells to the
 * overview's own lanes and the read words to "not read yet".
 */
export function nowPage(main, project = null, quota = null) {
  const { bodies, refMs, ...rest } = main;
  return {
    // The publication's own time travels with the page: the quota windows' reset countdowns count to it
    // (one moment per screen, like every duration on the board).
    refMs,
    ...rest,
    ...buildNow(
      { overview: bodies.overview, workers: bodies.workers, attention: bodies.attention, quota, projectNames: projectNamesOf(bodies.overview) },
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
