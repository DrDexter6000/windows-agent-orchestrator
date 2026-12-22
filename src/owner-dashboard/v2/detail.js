// src/owner-dashboard/v2/detail.js
//
// The worker side panel, as pure functions: no DOM, no globals, no network (the fetch is injected).
// Importable from Node: the tests feed it the real /api/worker body (projectWorkerDetail's output).
// Language never enters here; the views pick the words.
//
// Two parts:
//   createDetailFeed   which worker is open and what its detail request says, with the guard that makes
//                      A -> B -> A safe: every selection change starts a new epoch and an answer that
//                      belongs to an older epoch is dropped, even when it is for the same run.
//   buildSidebar       the view model of the open worker: header, health, the five-cell stage track
//                      (with the starting notes, the continuation chain and the review seat's facts),
//                      the Deliverable and Brief tabs.
//
// Nothing is made up. A fact the body does not carry is not shown; no deliverable is "none observed",
// never filled in from what the assistant said; a source (system observed / worker reported) comes
// from the body, never from this code.

import { TASK_TYPES, askOfRun, attachmentOf, deliveryFactsOfAxis, evidenceCode, msOf, pickTps, runStatusOf, shortCommit, trackFromBody } from "./model.js";
import { askOfTask } from "./workers.js";

/** A file list longer than this is folded behind a disclosure. */
export const FILES_FOLD_AFTER = 8;
/** A run still in its starting stage this long is flagged (plan A6: the hand-over may have failed). */
export const STARTING_SLOW_MS = 30_000;

const TERMINAL = new Set(["completed", "failed", "aborted", "timed_out"]);
const isObject = (value) => value !== null && typeof value === "object";
const text = (value) => (typeof value === "string" && value.length > 0 ? value : null);
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

// ===== the feed =====

const IDLE = Object.freeze({ runId: null, epoch: 0, phase: "idle", body: null, problem: null });

/**
 * The detail request state of the one open worker.
 *   phase    idle (nothing open) | loading | ready | notFound | unavailable (server has no data yet) | error
 *   body     the last good /api/worker body of THIS run (kept when a later refresh fails; problem says why)
 *   epoch    +1 on every open / close
 * fetchDetail(runId) -> Promise<{ok: true, body} | {ok: false, reason}> (api.request). An answer is applied only
 * when it belongs to the epoch it was asked in: switching A -> B -> A never shows A's old answer.
 *
 * @param {{fetchDetail: (runId: string) => Promise<object>, onChange: () => void}} io
 */
export function createDetailFeed({ fetchDetail, onChange }) {
  let state = IDLE;
  let epoch = 0;
  let inFlightEpoch = null;

  function apply(runId, result) {
    if (result.ok === true && isObject(result.body)) {
      const body = result.body;
      if (body.status === "loading") return { ...state, phase: "loading", problem: null };
      if (body.status === "unavailable") return { ...state, phase: "unavailable", problem: null };
      if ((body.status === "ready" || body.status === "stale") && body.runId === runId && isObject(body.identity)) {
        return { ...state, phase: "ready", body, problem: null };
      }
      return failure("server");
    }
    if (result.ok === false && result.reason === "notFound") return { ...state, phase: "notFound", body: null, problem: null };
    return failure(result.ok === false ? result.reason : "server");
  }

  /** A failed refresh keeps the last good body of this run; without one it is an error. */
  function failure(reason) {
    return state.body === null ? { ...state, phase: "error", problem: reason } : { ...state, problem: reason };
  }

  function request() {
    if (state.runId === null || inFlightEpoch === epoch) return;
    const mine = epoch;
    const runId = state.runId;
    inFlightEpoch = mine;
    Promise.resolve()
      .then(() => fetchDetail(runId))
      .then((result) => result, () => ({ ok: false, reason: "network" }))
      .then((result) => {
        if (inFlightEpoch === mine) inFlightEpoch = null;
        if (mine !== epoch) return; // the selection moved on: this answer belongs to the past
        state = { ...apply(runId, result), epoch: mine };
        onChange();
      });
  }

  return {
    /** Open a worker (a no-op when it is already the open one). */
    open(runId) {
      if (state.runId === runId) return;
      epoch += 1;
      state = { runId, epoch, phase: "loading", body: null, problem: null };
      onChange();
      request();
    },
    close() {
      if (state.runId === null) return;
      epoch += 1;
      state = { ...IDLE, epoch };
      onChange();
    },
    /** One refresh of the open worker (a poll tick); skipped while a request of this epoch is in flight. */
    refresh: request,
    get: () => state,
  };
}

// ===== references =====

/** The reference an Owner pastes to the Lead: the run number, with the event number when one is known. */
export const workerRef = (runId, seq = null) => evidenceCode({ runId, seq }) ?? String(runId);

// ===== the stage track and its side facts (batch 235a: one five-cell track replaces the two axes) =====

/** Starting's own facts: how long (only when the server bound the stage), and whether that is slow. */
function runNotesOf(run) {
  const state = text(run?.state);
  const terminal = TERMINAL.has(state);
  const stage = text(run?.stage);
  const stageAgeMs = count(run?.stageAgeMs);
  const starting = !terminal && stage === "starting";
  return {
    // A run that is pending / submitted with no bound stage is "stage unknown" (plan A6): no start is made up.
    startingAgeMs: starting ? stageAgeMs : null,
    startingSlow: starting && stageAgeMs !== null && stageAgeMs > STARTING_SLOW_MS,
    stageUnknown: !terminal && stage !== "starting" && stage !== "active",
  };
}

const VERIFY_WORDS = new Set(["passed", "failed", "unavailable", "pending"]);

/** The Lead's decision in the deliverable's words, with how long it has been waiting. */
function decisionOf(delivery, refMs) {
  if (!isObject(delivery)) return null;
  const result = text(delivery.decision?.result);
  const settledMs = msOf(delivery.settledAt);
  return {
    result: result === "accepted" ? "adopted" : result === "rejected" ? "rejected" : result === "superseded" ? "superseded" : delivery.awaitingDecision === true ? "awaiting" : null,
    supersededBy: text(delivery.decision?.supersededByRunId),
    awaitingForMs: delivery.awaitingDecision === true && settledMs !== null ? Math.max(0, refMs - settledMs) : null,
  };
}

/** The continuation chain (a later round, or one that names the run it continues). */
function roundOf(delivery) {
  if (!isObject(delivery)) return null;
  const round = isObject(delivery.round) ? delivery.round : {};
  const number = Number.isInteger(round.number) && round.number >= 1 ? round.number : 1;
  const continues = text(round.continuesRunId);
  return number > 1 || continues !== null
    ? { number, complete: round.complete !== false, continues, continuesDecision: text(round.continuesDecision) }
    : null;
}

/**
 * Every round of the open run's task, from the list's rows (rows with the same taskKey that are not reviewers): the
 * chain the panel draws, one node per round, the open one marked. `word` is the i18n key of what is said about a round
 * that is not the open one. Nothing when the task has one listed round, or the open run is not one of them (a reviewer).
 */
function roundsOf(rows, taskKey, currentRunId) {
  if (taskKey === null || !Array.isArray(rows)) return [];
  const mine = rows
    .filter((row) => isObject(row) && text(row.taskKey) === taskKey && !isObject(row.consult))
    .map((row) => ({
      runId: row.runId,
      number: Number.isInteger(row.round?.number) && row.round.number >= 1 ? row.round.number : 1,
      complete: row.round?.complete !== false,
      state: text(row.state),
      question: isObject(row.workerQuestion) ? row.workerQuestion : null,
      decision: row.delivery?.acceptance?.status === "accepted" || row.delivery?.acceptance?.status === "rejected" ? row.delivery.acceptance.status : null,
      startedMs: msOf(row.startedAt),
    }))
    .sort((a, b) => a.number - b.number || (a.startedMs ?? 0) - (b.startedMs ?? 0));
  if (mine.length < 2 || !mine.some((round) => round.runId === currentRunId)) return [];
  const last = mine.length - 1;
  return mine.map((round, index) => {
    const running = !TERMINAL.has(round.state);
    const word = round.decision === "accepted" ? "sb.prev.accepted"
      : round.decision === "rejected" ? "sb.prev.rejected"
        : running ? "wk.stage.active"
          : round.question !== null ? (text(round.question.answeredByRunId) !== null ? "wk.question.answered" : "wk.fail.workerQuestion")
          : round.state === "failed" || round.state === "timed_out" ? "wk.out.failed"
            : round.state === "aborted" ? "wk.out.stopped"
              : index < last ? "sb.prev.superseded" : "sb.prev.pending";
    return { runId: round.runId, number: round.number, complete: round.complete, current: round.runId === currentRunId, word };
  });
}

/** A delivery problem, in one word, from the facts the body carries. */
function deliveryProblemOf(delivery, deliverable) {
  if (!isObject(delivery)) return null;
  if (text(delivery.packagingFailure) !== null) return "packaging_failed";
  if (isObject(delivery.isolationFailure)) return "isolation_failed";
  if (delivery.ambiguous === true) return "ambiguous";
  const conflict = isObject(deliverable) && deliverable.state === "unavailable" && text(deliverable.reason) === "delivery_facts_conflict";
  return conflict ? "ambiguous" : null;
}

/** The review seat's own facts (the whole group's count and whether it is complete). */
function consultFacts(consult) {
  if (!isObject(consult)) return null;
  return {
    seatState: text(consult.thisSeat?.runState),
    replied: typeof consult.thisSeat?.replied === "boolean" ? consult.thisSeat.replied : null,
    seatsIn: count(consult.seatsArrived) ?? 0,
    seatsTotal: count(consult.seatsTotal) ?? 0,
    complete: consult.complete === true,
    reviewedRunId: text(consult.reviewedRunId),
  };
}

// ===== health =====

function healthOf(body, refMs) {
  const run = isObject(body.run) ? body.run : {};
  const health = isObject(body.health) ? body.health : {};
  const state = text(run.state);
  const terminal = TERMINAL.has(state);
  const ago = (iso) => {
    const ms = msOf(iso);
    return ms === null ? null : Math.max(0, refMs - ms);
  };
  const failure = isObject(health.failure) ? health.failure : null;
  // 243: the packaging code comes from the DELIVERY axis — this body's failure.code is the diagnosis code only
  // (ownerWorkerDetail.failureBlock; a packaging failure's diagnosis carries no code), the delivery axis projects it
  // through the closed set (ownerWorkerDetail → run.delivery.packagingFailure). The panel's reason prefers it.
  const delivery = isObject(body.delivery) ? body.delivery : {};
  // The square's colour and words are NOT decided here: the run's one status (vm.status, model.runStatusOf)
  // carries them, the same for the list rows. This is the run's health facts: its times and its failure.
  return {
    terminal,
    // "Last active" is the server's event time (batch 240e: an ended run never reads later than its end; no
    // reader clock, no file mtime, no "now"). Unreadable is null — the sub line then leaves the item out.
    progressAgoMs: ago(health.lastActiveAt),
    heartbeatAgoMs: ago(health.lastHeartbeatAt),
    failure: failure === null
      ? null
      : {
        category: text(failure.category),
        code: text(failure.code),
        packagingFailure: text(delivery.packagingFailure),
        evidence: (Array.isArray(failure.evidence) ? failure.evidence : [])
          .filter(isObject)
          .map((entry) => ({ eventType: text(entry.eventType), fact: text(entry.fact) }))
          .filter((entry) => entry.eventType !== null || entry.fact !== null),
        isolation: isObject(failure.isolation)
          ? {
            reason: text(failure.isolation.reason),
            destination: text(failure.isolation.destination),
            reportedPath: text(failure.isolation.reportedPath),
            resolvedPath: text(failure.isolation.resolvedPath),
            physicalLanding: text(failure.isolation.physicalLanding),
            escapedAt: text(failure.isolation.escapedAt),
          }
          : null,
      },
  };
}

// ===== Deliverable =====

function seatsOf(rows, runId) {
  return (Array.isArray(rows) ? rows : []).filter(isObject).map((row) => ({
    runId: text(row.runId),
    lane: text(row.laneKey) ?? text(row.agentId),
    q1: text(row.q1),
    runState: text(row.runState),
    replied: typeof row.replied === "boolean" ? row.replied : null,
    source: text(row.source),
    current: text(row.runId) !== null && row.runId === runId,
  }));
}

const reviewOf = (review, runId) => ({
  consultId: text(review.consultId),
  afterCurrentDelivery: typeof review.afterCurrentDelivery === "boolean" ? review.afterCurrentDelivery : null,
  q1Declared: review.q1Declared === true,
  verdictsDiffer: typeof review.verdictsDiffer === "boolean" ? review.verdictsDiffer : null,
  anyFixFirst: typeof review.anyFixFirst === "boolean" ? review.anyFixFirst : null,
  rowsTruncated: review.rowsTruncated === true,
  seats: seatsOf(review.rows, runId),
});

function commandsOf(list) {
  return (Array.isArray(list) ? list : []).filter(isObject).map((entry) => ({
    index: count(entry.index),
    command: text(entry.command),
    ran: isObject(entry.result),
    exitCode: Number.isInteger(entry.result?.exitCode) ? entry.result.exitCode : null,
    timedOut: entry.result?.timedOut === true,
    durationMs: count(entry.result?.durationMs),
  }));
}

function filesOf(files) {
  if (!isObject(files)) return null;
  const items = (Array.isArray(files.items) ? files.items : []).filter(isObject).map((item) => ({
    path: text(item.path) ?? "",
    added: count(item.added),
    deleted: count(item.deleted),
    binary: item.binary === true,
  }));
  const known = items.length > 0 && items.every((item) => item.binary || (item.added !== null && item.deleted !== null));
  return {
    source: text(files.source),
    total: count(files.total) ?? items.length,
    truncated: files.truncated === true,
    items,
    collapsed: (count(files.total) ?? items.length) > FILES_FOLD_AFTER,
    // The sums only when every listed file is known (a missing count would make the sum a lie).
    added: known && !files.truncated ? items.reduce((sum, item) => sum + (item.added ?? 0), 0) : null,
    deleted: known && !files.truncated ? items.reduce((sum, item) => sum + (item.deleted ?? 0), 0) : null,
  };
}

function verificationOf(verification) {
  if (!isObject(verification)) return null;
  return {
    source: text(verification.source),
    boundCommit: shortCommit(verification.boundCommit),
    status: VERIFY_WORDS.has(verification.status) ? verification.status : null,
    unavailableReason: text(verification.unavailableReason),
    commands: commandsOf(verification.commands),
    setupCommands: commandsOf(verification.setupCommands),
    failure: isObject(verification.failure)
      ? { code: text(verification.failure.code), phase: text(verification.failure.phase), commandIndex: count(verification.failure.commandIndex) }
      : null,
  };
}

/** The Deliverable tab: one of none | research | consult | code | image (a git delivery, bound or unavailable). */
function deliverableOf(body, decision) {
  const d = isObject(body.deliverable) ? body.deliverable : { kind: "none", state: "none" };
  const runId = body.runId;
  if (d.kind === "consult") {
    return {
      kind: "consult",
      consultId: text(d.consultId),
      reviewedRunId: text(d.reviewedRunId),
      q1Declared: d.q1Declared === true,
      verdictsDiffer: typeof d.verdictsDiffer === "boolean" ? d.verdictsDiffer : null,
      anyFixFirst: typeof d.anyFixFirst === "boolean" ? d.anyFixFirst : null,
      rowsTruncated: d.rowsTruncated === true,
      seats: seatsOf(d.rows, runId),
    };
  }
  if (d.kind === "research" && d.state === "bound" && isObject(d.answer)) {
    return {
      kind: "research",
      answer: {
        source: text(d.answer.source),
        text: typeof d.answer.text === "string" ? d.answer.text : "",
        truncated: d.answer.truncated === true,
        keptChars: count(d.answer.keptChars) ?? 0,
        totalChars: count(d.answer.totalChars) ?? 0,
      },
    };
  }
  if ((d.kind === "code" || d.kind === "image") && (d.state === "bound" || d.state === "unavailable")) {
    // The delivery facts that contradict each other come with no commit at all (state unavailable, reason
    // delivery_facts_conflict): that is a delivery that cannot be trusted, NOT "no deliverable". The reason
    // is always kept; the commit, the files and the verification are there only when the server gave them.
    const hash = isObject(d.commit) ? text(d.commit.hash) : null;
    return {
      kind: d.kind,
      state: d.state,
      reason: text(d.reason),
      commit: isObject(d.commit) ? { hash, short: shortCommit(hash), source: text(d.commit.source) } : null,
      files: filesOf(d.files),
      verification: verificationOf(d.verification),
      reviews: (Array.isArray(d.reviews) ? d.reviews : []).filter(isObject).map((review) => reviewOf(review, runId)),
      images: d.kind === "image"
        ? (Array.isArray(d.images) ? d.images : []).filter(isObject).map((image) => ({
          index: count(image.index),
          path: text(image.path) ?? "",
          // A run.outputs image carries the WAO-made file name the artifact route reads it by.
          ...(typeof image.output === "string" ? { output: image.output } : {}),
        }))
        : [],
      media: d.kind === "image"
        ? (Array.isArray(d.media) ? d.media : []).filter(isObject).map((item) => ({
          name: text(item.name) ?? "",
          kind: text(item.kind),
          mime: text(item.mime),
          bytes: count(item.bytes),
        }))
        : [],
      decision,
    };
  }
  return { kind: "none" };
}

/**
 * The images the open Deliverable needs on screen: an image delivery that is bound, on its Deliverable tab.
 * Each is { id, runId, commit, fileIndex }: bound to the delivery commit AND the file's index, so a changed
 * candidate can never make the same index point at another file. Anything else needs no image.
 */
export function imagesWanted(sidebar, tab) {
  if (sidebar === null || sidebar.kind !== "detail" || tab !== "deliverable") return [];
  const d = sidebar.deliverable;
  if (d.kind !== "image") return [];
  // The run.outputs list: each image is read by its file name (independent of Git commit state).
  const outputs = d.images.filter((image) => image.index !== null && image.output !== undefined);
  if (outputs.length > 0 && (d.state === "bound" || d.state === "unavailable")) {
    return outputs.map((image) => ({ id: `${sidebar.runId}|out|${image.output}`, runId: sidebar.runId, output: image.output, fileIndex: image.index }));
  }
  if (d.state !== "bound") return [];
  if (d.commit === null || d.commit.hash === null) return [];
  return d.images
    .filter((image) => image.index !== null)
    .map((image) => ({ id: `${sidebar.runId}|${d.commit.hash}|${image.index}`, runId: sidebar.runId, commit: d.commit.hash, fileIndex: image.index }));
}

// ===== the Brief tab =====

const BRIEF_SOURCES = new Set(["original", "continuation", "stop_then_continue", "correction"]);

/**
 * The Brief tab's entries: the whole lineage the server sent, oldest first. Each entry is one prompt —
 * the original brief, a continuation round, or an in-flight correction — with its source, round and time.
 * A correction whose body was never stored stays an entry with no text (`present: false`): nothing is guessed.
 */
function briefOf(brief) {
  if (!isObject(brief) || !Array.isArray(brief.entries)) {
    return { present: false, entries: [], total: 0, omitted: 0, omittedReason: null, complete: true };
  }
  const entries = brief.entries.filter(isObject).map((entry, index) => ({
    key: index,
    source: BRIEF_SOURCES.has(entry.source) ? entry.source : null,
    round: count(entry.round) ?? 1,
    complete: entry.roundComplete !== false,
    // The round the panel is open on: the whole lineage is listed, this entry says which one it is.
    current: entry.current === true,
    at: text(entry.at),
    atMs: msOf(entry.at),
    correctionId: text(entry.correctionId),
    // The durable delivery state of a correction (pending | claimed | delivered | delivery_failed |
    // rejected); a prompt entry carries none. The words are the view's, the state is the server's.
    status: text(entry.correctionStatus),
    present: entry.present === true && typeof entry.text === "string" && entry.text.length > 0,
    text: typeof entry.text === "string" ? entry.text : "",
    truncated: entry.truncated === true,
    keptChars: count(entry.keptChars) ?? 0,
    totalChars: count(entry.totalChars) ?? 0,
  }));
  const omitted = count(brief.omitted) ?? 0;
  const omittedReason = brief.omittedReason === "count" || brief.omittedReason === "bytes" ? brief.omittedReason : null;
  return {
    present: entries.length > 0,
    entries,
    total: count(brief.total) ?? entries.length + omitted,
    omitted,
    omittedReason,
    complete: brief.complete !== false,
  };
}

// ===== the panel =====

// The three tabs in the Owner's order (242b): the task's brief, what it is doing, what it delivered. The
// panel opens on the run's state's tab (defaultTab below), never on the order's first one.
const TABS = Object.freeze(["brief", "activity", "deliverable"]);

/**
 * The side panel view model.
 *
 * @param {{feed: object, open: {runId: string, note: string|null, project?: string|null, seq?: number|null}|null, nowMs: number}} input
 *   feed is detailFeed.get(); open is the Workers page's `open` (the run in the fragment, where it stands
 *   against the default range / filters, the project filter in force and the latest event number the evidence
 *   names for it); nowMs is the client clock (only the fallback of the publication time)
 * @returns {object|null} null when no worker is open
 */
export function buildSidebar({ feed, open, nowMs, attention = null, rows = null }) {
  if (open === null || open === undefined) return null;
  const seq = Number.isInteger(open.seq) && open.seq > 0 ? open.seq : null;
  const base = { runId: open.runId, note: open.note ?? null, ref: workerRef(open.runId, seq) };
  if (feed.runId !== open.runId || feed.phase !== "ready" || feed.body === null) {
    const message = feed.runId !== open.runId || feed.phase === "idle" ? "loading" : feed.phase;
    return { kind: "message", ...base, message, problem: feed.problem };
  }
  const body = feed.body;
  const refMs = msOf(body.generatedAt) ?? nowMs;
  const identity = isObject(body.identity) ? body.identity : {};
  // What hangs on the run (the items' runIds — the list asks the same question of the same attention), and
  // the run's ONE status: the colour, the square's word and the status words the list rows carry too.
  const attachment = attachmentOf(attention, open.runId);
  const decideAttached = attachment.decide;
  const run = isObject(body.run) ? body.run : {};
  // 第 255 批：交付与后续轮的关系、以及验证在测试闸后排队——与列表同一组事实、同一句说法。
  // 交付物的"裁决结果"仍是唯一权威（superseded 只在那里读），判不出的标记单独给。
  const decision = decisionOf(body.delivery, refMs);
  const status = runStatusOf({
    state: text(run.state),
    stage: text(run.stage),
    liveness: isObject(body.health) ? text(body.health.liveness) : null,
    decideAttached,
    anomalyKind: attachment.anomalyKind,
    superseded: decision?.result === "superseded",
    relationUnknown: isObject(body.delivery) && body.delivery.supersessionUndeterminable === true,
    delivery: deliveryFactsOfAxis(body.delivery),
    workerQuestion: run.workerQuestion ?? null,
  });
  const health = healthOf(body, refMs);
  // The Copy ref follows the detail's own bound event number (the snapshot fact, which survives the
  // attention item's 24-hour window); only with none does it fall back to the event the attention
  // evidence named, then to the bare run number.
  const boundSeq = Number.isInteger(body.refSeq) && body.refSeq > 0 ? body.refSeq : seq;
  // "Not in the current list" is all a missing row proves while a filter is set. Once the detail shows that the
  // worker belongs to ANOTHER project than the project filter, say that: the filter is what hides it.
  const ownProject = text(identity.project?.slug);
  const note = base.note === "unlisted" && text(open.project) !== null && ownProject !== null && ownProject !== open.project ? "projectHidden" : base.note;
  const title = text(identity.title) ?? open.runId;
  // 第 312/313 批：在跑运行取近 5 分钟 tokensPerSec，已结束运行只取整轮全程 overallTokensPerSec（不再显示近 5 分钟）。
  // 口径顺序 decode → step，保留 basis 与 window 供详情 tooltip / aria-label 说明。
  const pickedTps = pickTps(health.terminal ? body.overallTokensPerSec : body.tokensPerSec);
  const tokensPerSec = pickedTps.rate;
  const tokensPerSecBasis = pickedTps.basis;
  const tokensPerSecWindow = pickedTps.rate === null ? null : (health.terminal ? "overall" : "recent");
  return {
    kind: "detail",
    ...base,
    ref: workerRef(open.runId, boundSeq),
    // The "copy for the Lead" ask: the item that speaks for the TASK — the same sentence/kind/reference the Now
    // page's waiting row stands for; else the item on the open run, else a plain "look at" with the run's reference.
    ask: askOfTask(attention, rows, open.runId, title) ?? askOfRun(attention, open.runId, title) ?? { kind: null, name: title, ref: workerRef(open.runId, boundSeq) },
    note,
    title,
    subtitle: text(identity.subtitle),
    type: TASK_TYPES.includes(identity.taskType) ? identity.taskType : "untyped",
    lane: text(identity.laneKey),
    projectName: text(identity.project?.name) ?? text(identity.project?.slug),
    elapsedMs: count(identity.elapsedMs),
    tokensPerSec,
    tokensPerSecBasis,
    tokensPerSecWindow,
    // Running and nothing reported yet: the top panel shows a muted dash (an out-of-range value stays hidden).
    tpsPending: !health.terminal && text(run.state) === "running" && (body.tokensPerSec === null || body.tokensPerSec === undefined),
    refMs,
    health,
    status,
    decideAttached,
    // The five-cell stage track (dispatch / work / deliver / verify / decide), the starting notes,
    // the continuation chain and the review seat's facts — the facts the old axes carried, one track.
    track: trackFromBody(body, decideAttached),
    notes: runNotesOf(body.run),
    round: roundOf(body.delivery),
    // All the rounds of this task that the list shows (the open one marked): a click opens that round.
    rounds: roundsOf(rows, text(identity.taskKey), open.runId),
    problem: deliveryProblemOf(body.delivery, body.deliverable),
    consult: consultFacts(body.consult),
    // Still running opens on Activity, ended on Deliverable (until the Owner picks a tab).
    // 331b: a run that stopped to ask delivered nothing — its question is the last message, so it opens there.
    defaultTab: health.terminal && (run.workerQuestion ?? null) === null ? "deliverable" : "activity",
    deliverable: deliverableOf(body, decision),
    brief: briefOf(body.brief),
    // A failed refresh: the data on screen is the last good one.
    stale: feed.problem !== null,
  };
}

/** The tab shown: the Owner's pick when it is one of the three, else the default. */
export const activeTab = (picked, defaultTab) => (TABS.includes(picked) ? picked : defaultTab);
export { TABS };
