// src/owner-dashboard/v2/model.js
//
// Everything the v2 dashboard decides, as pure functions: no DOM, no globals, no
// network. Importable from Node (the tests do exactly that). The DOM code in
// views.js and app.js only draws what these return.
//
// The server already redacted and bounded every text; nothing here rewrites worker
// text. Times are epoch-ms numbers (null when the server value is unreadable), and
// "now" for every duration is the publication's own generatedAt, so the numbers on
// screen belong to one moment even while the data is stale.
//
// Language never enters here: the view models are language-free data, the views
// pick the words (i18n.js). That is also why a language switch cannot change a
// filter, a selection or an expansion.

import { workersPath } from "./api.js";

export const POLL_MS = 5000;
/** The three pages of the shell (batch 235a): Now / Map / History. */
export const PAGES = Object.freeze(["now", "map", "hist"]);
export const DEFAULT_PAGE = "now";
/** Old links land here: #overview → #map, #workers… → #hist, #attention… → #now. */
const LEGACY_PAGES = Object.freeze({ overview: "map", workers: "hist", attention: "now" });

/** The canonical page of a name: the three pages, with the old names as plain aliases of their landing pages. */
export function canonicalPage(page) {
  return PAGES.includes(page) ? page : (LEGACY_PAGES[page] ?? DEFAULT_PAGE);
}
export const DAY_MS = 86_400_000;
/** Attention items older than this fold into one "older" group per section. */
export const LEGACY_AFTER_MS = 7 * DAY_MS;
/** "Since your last visit" counts at most this far back (the server lists only this much). */
export const VISIT_WINDOW_MS = DAY_MS;
/** An item row lists at most this many workers; the rest is a "+N more" count. */
export const WORKER_LIST_MAX = 5;
/** A publication older than this (by its own generatedAt) reads as stale, even while the server keeps answering.
 * Long, because one round on a busy or just-started machine can take over a minute; failures are reported separately. */
export const STALE_AFTER_MS = 3 * 60_000;
/** A commit is shown as its first this-many hex digits. */
export const COMMIT_SHORT_LENGTH = 8;

/** Generation speed display bounds (tok/s): values below TPS_MIN_VALID or above TPS_MAX_VALID are treated as absent/corrupt. */
export const TPS_MIN_VALID = 0.05;
export const TPS_MAX_VALID = 100_000;
export const TPS_BASES = Object.freeze(["decode", "step"]);

/** Valid generation rate (finite number in [0.05, 100000]), or null. */
export const tpsValueOf = (value) => (typeof value === "number" && Number.isFinite(value) && value >= TPS_MIN_VALID && value <= TPS_MAX_VALID ? value : null);

/** Pick one `{ rate, basis }` in decode -> step priority (or legacy scalar); `{ rate: null, basis: null }` when absent/out-of-range. */
/** True when the upstream has reported no speed at all: absent, null, or an object whose every basis is empty
 * (the read model sends { decode: null, step: null } for a running run with no sample yet). A reported value,
 * even an out-of-range one, is a report. */
export function tpsUnreported(raw) {
  if (raw === null || raw === undefined) return true;
  if (typeof raw !== "object" || Array.isArray(raw)) return false;
  return TPS_BASES.every((basis) => raw[basis] === null || raw[basis] === undefined);
}

export function pickTps(raw) {
  const scalar = tpsValueOf(raw);
  if (scalar !== null) return { rate: scalar, basis: null };
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    for (const basis of TPS_BASES) {
      const value = tpsValueOf(raw[basis]);
      if (value !== null) return { rate: value, basis };
    }
  }
  return { rate: null, basis: null };
}

export const TASK_TYPES = Object.freeze(["research", "code", "test", "plan_review", "delivery_review", "image", "untyped"]);
const RUNNING_STATES = new Set(["pending", "submitted", "running"]);
const STATUSES = new Set(["loading", "ready", "stale", "unavailable"]);
/** A review seat's verdict: the closed set the server sends. */
const Q1_VALUES = new Set(["PASS", "PASS_WITH_NOTES", "FIX_FIRST"]);
/** Alerts, most severe first (quota exhausted blocks dispatch). A kind outside the list ranks last. */
export const ALERT_SEVERITY = Object.freeze(["quota_exhausted", "failed", "silent", "process_only", "rate_limited"]);
export const ATTENTION_SECTIONS = Object.freeze(["decide", "anomalies"]);
const LANE_KINDS = new Set(["quota_exhausted", "rate_limited"]);

const PROJECT_SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const PROJECT_SLUG_MAX = 128;

// ===== small helpers =====

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
const text = (value) => (typeof value === "string" && value.length > 0 ? value : null);

/** ISO string -> epoch ms; anything unreadable -> null. */
export function msOf(value) {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

const openAndUnknown = (counts) => num(counts?.open) + num(counts?.unknown);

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

// ===== page fragment =====

export function isValidProject(value) {
  return typeof value === "string" && value.length <= PROJECT_SLUG_MAX && PROJECT_SLUG_RE.test(value);
}

// The History page's filter values (the closed sets the list matches against). They live here
// because they are part of the page fragment's grammar; the list code (workers.js) re-exports them.
export const STATUS_VALUES = Object.freeze(["starting", "running", "decide", "completed", "failed", "stopped", "expired"]);
export const HEALTH_VALUES = Object.freeze(["progress", "process_only", "silent", "unknown"]);
const LANE_RE = /^[A-Za-z0-9._-]{1,128}$/;
const RUN_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;
export const SEARCH_MAX = 64;

/** A search text: trimmed, no control characters, at most SEARCH_MAX characters; anything else is no search. */
export function cleanQuery(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > SEARCH_MAX || CONTROL_RE.test(trimmed) ? "" : trimmed;
}

/** The state of one page, as the fragment carries it: the page, its filter and its open run.
 *  History also carries `days` — the usage card's window (the fragment's own key; not a filter:
 *  it never narrows the list and no clear-filter touches it). */
export const emptyPageState = (page = DEFAULT_PAGE) => ({ page, project: null, run: null, lane: null, type: null, status: null, health: null, q: "", days: null });

/**
 * The usage card's window lengths, as the fragment and the /api/period route write them.
 * "1" (the past 24 hours) is the default: never written, read back as null.
 */
export const PERIOD_DAYS = Object.freeze(["1", "7", "30"]);
export const isPeriodDays = (value) => value === "1" || value === "7" || value === "30";

const FILTER_SHAPES = {
  lane: (value) => LANE_RE.test(value),
  type: (value) => TASK_TYPES.includes(value),
  status: (value) => STATUS_VALUES.includes(value),
  health: (value) => HEALTH_VALUES.includes(value),
};

/**
 * The fragment of the shell (batch 235a):
 *   "#now", "#map", "#hist" with `run=<runId>` on every page (the open run's detail),
 *   `project=<slug>` on Now and History, and — on History only — the list filters
 *   lane / type / status / health / q. The query starts at the first "?" or "&" ("#hist&project=x"
 *   reads like "#hist?project=x"); a repeated key is decided once (the first counts); a key or a
 *   value outside the grammar is not state (an old section= link just lands on its page).
 * Old links land: "#overview" → the Map, "#workers…" → History with its filters, "#attention…"
 * → Now.
 */
export function parseHash(hash) {
  let raw = typeof hash === "string" ? hash : "";
  if (raw.startsWith("#")) raw = raw.slice(1);
  const cut = raw.search(/[?&]/);
  const name = cut < 0 ? raw : raw.slice(0, cut);
  const state = emptyPageState();
  state.page = canonicalPage(name);
  if (cut < 0) return state;
  const seen = new Set();
  for (const [key, value] of new URLSearchParams(raw.slice(cut + 1))) {
    if (seen.has(key)) continue;
    seen.add(key);
    if (key === "run") { if (RUN_ID_RE.test(value)) state.run = value; }
    else if (key === "project") { if (state.page !== "map" && isValidProject(value)) state.project = value; }
    else if (state.page === "hist" && Object.hasOwn(FILTER_SHAPES, key)) { if (FILTER_SHAPES[key](value)) state[key] = value; }
    else if (state.page === "hist" && key === "q") state.q = cleanQuery(value);
    else if (state.page === "hist" && key === "days") { if (isPeriodDays(value) && value !== "1") state.days = value; }
  }
  return state;
}

/** The canonical fragment of a page state: the keys in a fixed order, only those that are set. */
export function formatHash(state) {
  const next = typeof state === "string" ? parseHash(state) : state;
  const page = PAGES.includes(next?.page) ? next.page : DEFAULT_PAGE;
  const parts = [];
  if (page !== "map" && isValidProject(next?.project)) parts.push(`project=${encodeURIComponent(next.project)}`);
  if (page === "hist") {
    for (const key of Object.keys(FILTER_SHAPES)) {
      const value = next?.[key];
      if (typeof value === "string" && FILTER_SHAPES[key](value)) parts.push(`${key}=${encodeURIComponent(value)}`);
    }
    const q = cleanQuery(next?.q);
    if (q !== "") parts.push(`q=${encodeURIComponent(q)}`);
    // The usage window is the page's own choice (not a filter): written only off the default.
    if (isPeriodDays(next?.days) && next.days !== "1") parts.push(`days=${next.days}`);
  }
  if (typeof next?.run === "string" && RUN_ID_RE.test(next.run)) parts.push(`run=${encodeURIComponent(next.run)}`);
  return parts.length === 0 ? `#${page}` : `#${page}?${parts.join("&")}`;
}
// ===== what each page reads =====

const PATHS_BY_PAGE = Object.freeze({
  now: Object.freeze(["/api/overview", "/api/attention", "/api/workers"]),
  map: Object.freeze(["/api/overview", "/api/attention", "/api/workers"]),
  hist: null, // the History page narrows its rows to the project on the wire (the path is the body's key)
});

/**
 * The read routes a page polls. Every page includes /api/overview: the project names, the lanes and the
 * freshness come from it. Now adds the attention items and the rows (the cards and compact rows
 * are drawn from them); History reads the rows (narrowed to one project by the server when the
 * project filter is set, so the row cap applies to that project alone) and the attention items
 * its rows point at. The path IS the key of the retained body: data fetched for another project
 * is never mistaken for this one's.
 */
export function endpointsFor(rawPage, project = null) {
  const page = canonicalPage(rawPage);
  if (page === "hist") return ["/api/overview", workersPath(isValidProject(project) ? project : null), "/api/attention"];
  return PATHS_BY_PAGE[PAGES.includes(page) ? page : DEFAULT_PAGE];
}

// ===== one polling cycle -> what the page may show =====

/**
 * The page state:
 *   pages          page -> { generatedAt, bodies }: the last COMPLETE, consistent cycle of that
 *                  page. Kept when the page is left and when the server goes away, so a page seen
 *                  before still shows (marked stale) after a disconnect.
 *   failingSinceMs the first failed cycle of the current failure streak (null: not failing)
 *   serverStale    { sinceMs } while the server itself says "stale" / "unavailable", else null
 *   problem        the last problem seen: unauthorized | network | server | unavailable,
 *                  or null (a 401 is the server's guard, reported like any connection problem)
 * Freshness is NOT stored: freshnessOf derives it from this and the clock.
 */
export const INITIAL_NET = Object.freeze({
  pages: Object.freeze({}),
  failingSinceMs: null,
  serverStale: null,
  problem: null,
});

/** A body is usable only when its shape is what the page reads (the server contract). */
function shapeOk(path, body) {
  if (body === null || typeof body !== "object" || !STATUSES.has(body.status)) return false;
  if (body.status === "loading" || body.status === "unavailable") return true;
  const route = path.split("?")[0];
  if (route === "/api/overview") {
    return body.counts !== null && typeof body.counts === "object" && Array.isArray(body.projects) && Array.isArray(body.lanes);
  }
  if (route === "/api/workers") return Array.isArray(body.workers);
  if (route === "/api/attention") return Array.isArray(body.decide) && Array.isArray(body.anomalies) && Array.isArray(body.resolved);
  return false;
}

const FAILURE_ORDER = ["unauthorized", "network", "server"];

/** A failed cycle: keep every page's last data; the failure streak starts at its FIRST failure. */
function failedCycle(prev, reason, nowMs) {
  return { ...prev, failingSinceMs: prev.failingSinceMs ?? nowMs, problem: reason };
}

/**
 * A cycle the server ANSWERED but whose answers cannot be committed (two publications, or no readable
 * publication time): every page keeps its last data, and the disconnect is over — the requests all came
 * back. Only a failed-request reason is cleared; a link / server-status reason stays. With nothing to
 * clear, the SAME object comes back (the caller sees it and retries soon).
 */
function answeredCycle(prev) {
  const disconnected = prev.problem !== null && FAILURE_ORDER.includes(prev.problem);
  if (prev.failingSinceMs === null && !disconnected) return prev;
  return { ...prev, failingSinceMs: null, problem: disconnected ? null : prev.problem };
}

/**
 * Fold one polling cycle of `page` into the state.
 *
 * A cycle is the answers of every route the page reads, taken together: the page's data is
 * replaced only when ALL of them came back with data from the SAME publication (equal
 * generatedAt), so the numbers of one screen always agree. Otherwise:
 *   - any request failed (or sent an unusable body): keep every page's last data and start
 *     (or continue) the failure streak;
 *   - the server is "loading" / "unavailable": nothing new to show (the streak ends: the
 *     server answered);
 *   - the answers came from two different publications (or carried no readable publication time):
 *     nothing is committed and the last data stays, but the failure streak ends — the server answered;
 *     with no streak to clear the caller gets `prev` itself back and retries soon. Staleness is still
 *     judged by the age of the data (freshnessOf), so a loop of mismatches cannot look healthy forever.
 *
 * @param {object} prev — the state (see INITIAL_NET)
 * @param {{page: string, paths: string[], results: Array<{ok: boolean, body?: object, reason?: string}>}} cycle
 * @param {number} nowMs — the client clock at the end of the cycle
 */
export function applyCycle(prev, { page: rawPage, paths, results }, nowMs) {
  const page = canonicalPage(rawPage);
  const failures = results.filter((result) => !result.ok);
  if (failures.length > 0) {
    const reason = FAILURE_ORDER.find((candidate) => failures.some((f) => f.reason === candidate)) ?? "server";
    return failedCycle(prev, reason, nowMs);
  }
  const bodies = results.map((result) => result.body);
  for (let i = 0; i < bodies.length; i += 1) {
    if (!shapeOk(paths[i], bodies[i])) return failedCycle(prev, "server", nowMs);
  }
  const unavailable = bodies.find((body) => body.status === "unavailable");
  if (unavailable !== undefined) {
    const sinceMs = msOf(unavailable.staleSince) ?? prev.serverStale?.sinceMs ?? nowMs;
    return { ...prev, failingSinceMs: null, serverStale: { sinceMs }, problem: "unavailable" };
  }
  if (bodies.some((body) => body.status === "loading")) return { ...prev, failingSinceMs: null, problem: null };
  const generatedAt = bodies[0].generatedAt;
  if (typeof generatedAt !== "string" || bodies.some((body) => body.generatedAt !== generatedAt)) return answeredCycle(prev);
  const stale = bodies.find((body) => body.status === "stale");
  return {
    pages: { ...prev.pages, [page]: { generatedAt, bodies: Object.fromEntries(paths.map((path, i) => [path, bodies[i]])) } },
    failingSinceMs: null,
    serverStale: stale === undefined ? null : { sinceMs: msOf(stale.staleSince) ?? msOf(generatedAt) },
    problem: null,
  };
}

/** The newest retained publication across all pages (what the freshness words fall back to), or null. */
export function latestGeneration(net) {
  let best = null;
  let bestMs = -Infinity;
  for (const generation of Object.values(net.pages)) {
    const ms = msOf(generation.generatedAt) ?? -Infinity;
    if (best === null || ms > bestMs) {
      best = generation;
      bestMs = ms;
    }
  }
  return best;
}

/**
 * What the freshness label says, derived from the state and the clock. With a `page` it judges the data
 * that page SHOWS (its own retained publication), not the newest one anywhere:
 *   loading  nothing shown yet
 *   stale    the first moment it went stale (sinceMs; null when it cannot be told)
 *            and WHY it went stale (cause): "offline" while a request is failing — the page really is
 *            disconnected — else "lagging": the server answered, its data is just old (its own stale /
 *            unavailable status, a publication older than STALE_AFTER_MS, a page older than another
 *            page's publication, or an unreadable publication time). Both at once: offline wins.
 *   polling  fresh
 * Stale when ANY of: requests are failing (since the first failure); the server says stale /
 * unavailable (since its staleSince); the newest publication is older than STALE_AFTER_MS by its
 * own generatedAt (since generatedAt + STALE_AFTER_MS — the same snapshot coming back again and
 * again is stale too); the publication time is unreadable. With several, the earliest moment wins.
 */
export function freshnessOf(net, nowMs, rawPage = null) {
  const page = rawPage === null ? null : canonicalPage(rawPage);
  const latest = latestGeneration(net);
  if (latest === null) return { kind: "loading", sinceMs: null };
  const shown = page === null ? null : net.pages[page] ?? null;
  const generation = shown ?? latest;
  const marks = [];
  let stale = false;
  if (net.failingSinceMs !== null) {
    stale = true;
    marks.push(net.failingSinceMs);
  }
  if (net.serverStale !== null) {
    stale = true;
    if (net.serverStale.sinceMs !== null) marks.push(net.serverStale.sinceMs);
  }
  const generatedMs = msOf(generation.generatedAt);
  if (generatedMs === null) stale = true;
  else if (nowMs - generatedMs > STALE_AFTER_MS) {
    stale = true;
    marks.push(generatedMs + STALE_AFTER_MS);
  }
  // The shown page is older than a publication another page already received: what is on screen is outdated
  // from the moment that newer publication existed, until this page gets its own cycle.
  const latestMs = msOf(latest.generatedAt);
  if (shown !== null && generatedMs !== null && latestMs !== null && generatedMs < latestMs) {
    stale = true;
    marks.push(latestMs);
  }
  return stale
    ? { kind: "stale", cause: net.failingSinceMs !== null ? "offline" : "lagging", sinceMs: marks.length === 0 ? null : Math.min(...marks) }
    : { kind: "polling", sinceMs: null };
}

// ===== "since your last visit" =====

/** The stored last-visit value ("1764150000000") -> epoch ms, or null when it is not one. */
export function parseStoredVisit(raw) {
  if (typeof raw !== "string" || !/^[0-9]{1,16}$/.test(raw)) return null;
  const ms = Number(raw);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * The cut-off for "since your last visit": the visit read when the page opened, fixed for the whole
 * page load (polling never moves it). A readable earlier visit (not in the future) is the cut-off;
 * otherwise the last 24 hours before the page opened (kind "first").
 * The 24-hour limit is NOT applied here: the server lists only the last 24 hours of finished work
 * (plus unresolved deliveries of any age), so what can be counted is limited per PUBLICATION —
 * buildOverview takes the later of this cut-off and `generatedAt - 24h` on every round.
 */
export function visitWindow({ storedMs, nowMs }) {
  if (typeof storedMs === "number" && Number.isFinite(storedMs) && storedMs > 0 && storedMs <= nowMs) {
    return { kind: "visit", cutoffMs: storedMs };
  }
  return { kind: "first", cutoffMs: nowMs - VISIT_WINDOW_MS };
}
// ===== Overview =====

const isRunningRow = (row) => RUNNING_STATES.has(row?.state);

/** A worker-question run is not a failure: its terminal is failed/reason worker_question. */
function isWorkerQuestionRow(row) {
  const question = row?.workerQuestion;
  if (question !== null && question !== undefined && typeof question === "object") return true;
  return row?.failure?.category === "worker_question";
}

/** Finished / failed / stopped from `fromMs` on, from the Workers rows. */
function countSince(rows, fromMs) {
  const out = { finished: 0, failed: 0, stopped: 0 };
  for (const row of rows) {
    const at = msOf(row?.terminalAt);
    if (at === null || at < fromMs) continue;
    if (row.state === "completed") out.finished += 1;
    else if ((row.state === "failed" || row.state === "timed_out") && !isWorkerQuestionRow(row)) out.failed += 1;
    else if (row.state === "aborted") out.stopped += 1;
  }
  return out;
}

/** One row per task type of a project's running workers. */
function typeRowsOf(runningRows, refMs) {
  const groups = new Map();
  for (const row of runningRows) {
    const type = TASK_TYPES.includes(row.taskType) ? row.taskType : "untyped";
    let group = groups.get(type);
    if (group === undefined) {
      group = { type, count: 0, lanes: new Set(), longestMs: null, starting: 0, unhealthy: [], consults: new Map() };
      groups.set(type, group);
    }
    group.count += 1;
    // Seats: each review group once (its summary comes from the server, not from the rows listed).
    const consult = row.consult;
    if (consult !== null && typeof consult === "object" && typeof consult.groupId === "string"
      && Number.isFinite(consult.seatsIn) && Number.isFinite(consult.seatsTotal)) {
      group.consults.set(consult.groupId, { in: consult.seatsIn, total: consult.seatsTotal });
    }
    const lane = text(row.laneKey);
    if (lane !== null) group.lanes.add(lane);
    const startedMs = msOf(row.startedAt);
    if (startedMs !== null) {
      const age = Math.max(0, refMs - startedMs);
      if (group.longestMs === null || age > group.longestMs) group.longestMs = age;
    }
    if (row.stage === "starting") group.starting += 1;
    if (row.liveness === "silent" || row.liveness === "process_only") {
      const quietMs = msOf(row.quietSince);
      group.unhealthy.push({
        runId: row.runId,
        health: row.liveness,
        ageMs: quietMs === null ? null : Math.max(0, refMs - quietMs),
      });
    }
  }
  const out = [...groups.values()].map((group) => ({
    type: group.type,
    count: group.count,
    lanes: [...group.lanes].sort(byText),
    longestMs: group.longestMs,
    starting: group.starting,
    // "N of M seats in" over the review groups this row is waiting on; null without any group record.
    seats: group.consults.size === 0
      ? null
      : [...group.consults.values()].reduce((sum, c) => ({ in: sum.in + c.in, total: sum.total + c.total }), { in: 0, total: 0 }),
    unhealthy: group.unhealthy.sort((a, b) => descNullLast(a.ageMs, b.ageMs) || byText(a.runId, b.runId)),
  }));
  // Rows with an unhealthy worker first, then the longest running, then the fixed type order.
  return out.sort((a, b) => (Number(b.unhealthy.length > 0) - Number(a.unhealthy.length > 0))
    || descNullLast(a.longestMs, b.longestMs)
    || (TASK_TYPES.indexOf(a.type) - TASK_TYPES.indexOf(b.type)));
}

function blockOf(project, rows, refMs) {
  const counts = project.counts ?? {};
  const running = rows.filter(isRunningRow);
  const idle = num(counts.running) === 0;
  let activityMs = null;
  if (idle) {
    for (const row of rows) {
      const at = msOf(row?.terminalAt);
      if (at !== null && (activityMs === null || at > activityMs)) activityMs = at;
    }
  } else {
    for (const row of running) {
      const at = msOf(row.lastEffectAt) ?? msOf(row.startedAt);
      if (at !== null && (activityMs === null || at > activityMs)) activityMs = at;
    }
  }
  return {
    slug: project.slug,
    name: text(project.name) ?? project.slug,
    decide: openAndUnknown(counts.decide),
    anomalies: openAndUnknown(counts.anomalies),
    idle,
    runningCount: num(counts.running),
    typeRows: idle ? [] : typeRowsOf(running, refMs),
    // Idle only: how long ago the latest of its listed runs finished (null: none listed).
    lastFinishedAgoMs: idle && activityMs !== null ? Math.max(0, refMs - activityMs) : null,
    activityMs,
  };
}

/**
 * PRD §2: projects with something waiting for the Lead first, then those with alerts, then by the most
 * recent real progress, newest first. Projects with the same marks are never separated by being idle:
 * an idle project with items is ordered by its progress like a running one. Only projects with NEITHER
 * mark sink — the idle ones as one line at the bottom.
 */
export function compareBlocks(a, b) {
  // After the first two terms a and b have the same marks, so one of them being marked means both are.
  const marked = a.decide > 0 || a.anomalies > 0;
  return (Number(b.decide > 0) - Number(a.decide > 0))
    || (Number(b.anomalies > 0) - Number(a.anomalies > 0))
    || (marked ? 0 : Number(a.idle) - Number(b.idle))
    || descNullLast(a.activityMs, b.activityMs)
    || byText(a.slug, b.slug);
}

/**
 * The Overview view model. `overview` and `workers` are the two response bodies of
 * one publication; `refMs` is its generatedAt in ms; `visit` is visitWindow(...).
 */
export function buildOverview({ overview, workers }, { refMs, visit }) {
  const counts = overview.counts ?? {};
  const projects = Array.isArray(overview.projects) ? overview.projects : [];
  const rows = Array.isArray(workers?.workers) ? workers.workers : [];
  const truncated = workers?.truncated === true;

  const bySlug = new Map();
  for (const row of rows) {
    const slug = row?.project?.slug;
    if (typeof slug !== "string") continue;
    if (!bySlug.has(slug)) bySlug.set(slug, []);
    bySlug.get(slug).push(row);
  }

  const starting = num(counts.starting);
  const windowStartMs = refMs - VISIT_WINDOW_MS;

  const blocks = projects
    .filter((project) => typeof project?.slug === "string")
    .map((project) => blockOf(project, bySlug.get(project.slug) ?? [], refMs))
    .sort(compareBlocks);

  return {
    headline: { projects: blocks.length, running: Math.max(0, num(counts.running) - starting), starting },
    // Counting starts at the later of the visit read at load and THIS publication's generatedAt - 24h, so the
    // window slides with every round: a delivery the list keeps past 24 hours leaves the count when it turns 24h
    // old. A visit that has fallen out of that window is flagged (the text says only the last 24h are counted);
    // "ago" follows the publication. The Workers list is capped: when it was cut, the counts are a lower bound.
    since: {
      kind: visit.kind,
      truncated: visit.kind === "visit" && visit.cutoffMs < windowStartMs,
      agoMs: visit.kind === "visit" ? Math.max(0, refMs - visit.cutoffMs) : null,
      lowerBound: truncated,
      ...countSince(rows, Math.max(visit.cutoffMs, windowStartMs)),
    },
    truncated,
    blocks,
  };
}

// ===== Attention =====

/**
 * The code of one piece of evidence: "<runId>#<seq, 4+ digits>"; the bare runId when no event
 * number is known (seq absent or not a positive integer — never a made-up one).
 */
export function evidenceCode(entry) {
  const runId = text(entry?.runId);
  if (runId === null) return null;
  return Number.isInteger(entry.seq) && entry.seq > 0 ? `${runId}#${String(entry.seq).padStart(4, "0")}` : runId;
}

/**
 * The reference an Owner pastes to the Lead: the item id plus its evidence codes.
 * Language never enters, so both languages copy the identical string.
 */
export function refOf(item) {
  const codes = [...new Set((Array.isArray(item?.evidence) ? item.evidence : []).map(evidenceCode).filter((code) => code !== null))];
  return codes.length > 0 ? `${item.id} [${codes.join(" ")}]` : String(item.id);
}

/**
 * The two facts of one attention item that decide WHERE it stands (batch 238): a task the Lead is
 * already on (`handling`), a delivery nobody recorded although its commit is already on the default
 * branch (`landed`), or plain waiting. The server states both; the page only reads them.
 */
export const HANDLING_KINDS = Object.freeze(["newer_run", "merged_elsewhere"]);

/** The handling fact of one attention item (null: nobody is on it — it waits for the Lead). */
export function handlingOf(raw) {
  const handling = raw?.handling;
  if (handling === null || handling === undefined || typeof handling !== "object") return null;
  if (!HANDLING_KINDS.includes(handling.kind)) return null;
  return { kind: handling.kind, evidence: text(handling.evidence) };
}

/** Is this item one the Lead is already on? (such an item never paints a run orange) */
export const isHandledItem = (raw) => handlingOf(raw) !== null;

/**
 * The workers an item involves: the runs it hangs on (runIds — for a split review the reviewed run)
 * plus, for a split review, ALL of its seat runs (seatRunIds). De-duplicated, runIds first.
 */
export const involvedOf = (item) => new Set([
  ...(Array.isArray(item.runIds) ? item.runIds : []),
  ...(Array.isArray(item.seatRunIds) ? item.seatRunIds : []),
].filter((id) => typeof id === "string"));

/** Waiting for the Lead (decide items): more involved workers first, then the longer lasting (earlier since), then id. */
export function compareDecide(a, b) {
  return (b.involved - a.involved) || ascNullLast(a.sinceMs, b.sinceMs) || byText(a.id, b.id);
}

const severityRank = (kind) => {
  const index = ALERT_SEVERITY.indexOf(kind);
  return index < 0 ? ALERT_SEVERITY.length : index;
};

/**
 * Alerts: those whose follow-up is not RUNNING first (no follow-up, an unknown one, or one that
 * already failed / stopped: none of those is a disposition in progress), then severity, then the
 * longer lasting, then id.
 */
export function compareAnomalies(a, b) {
  return (Number(a.followUpRunning) - Number(b.followUpRunning))
    || (severityRank(a.kind) - severityRank(b.kind))
    || ascNullLast(a.sinceMs, b.sinceMs)
    || byText(a.id, b.id);
}

function itemOf(raw, section, rowsById, projectNames, refMs) {
  const runIds = [...involvedOf(raw)];
  const workers = runIds.slice(0, WORKER_LIST_MAX).map((runId) => {
    const row = rowsById.get(runId);
    const q1 = row?.consult !== null && typeof row?.consult === "object" && Q1_VALUES.has(row.consult.q1) ? row.consult.q1 : null;
    return { runId, title: text(row?.title) ?? text(row?.subtitle), lane: text(row?.laneKey), q1 };
  });
  const sinceMs = msOf(raw.since);
  const resolvedAtMs = msOf(raw.resolvedAt);
  const laneItem = LANE_KINDS.has(raw.kind);
  const followUpRuns = (Array.isArray(raw.followUpRuns) ? raw.followUpRuns : [])
    .filter((entry) => entry !== null && typeof entry === "object" && text(entry.runId) !== null)
    .map((entry) => ({ runId: entry.runId, state: text(entry.state) }));
  return {
    id: String(raw.id),
    section,
    kind: String(raw.kind),
    state: raw.state === "unknown" ? "unknown" : raw.state === "resolved" ? "resolved" : "open",
    headline: laneItem ? text(raw.laneKey) : workers[0]?.title ?? null,
    // Projects by NAME for display; the slug stays the filter key.
    projects: (Array.isArray(raw.projectSlugs) ? raw.projectSlugs : [])
      .filter((slug) => typeof slug === "string")
      .map((slug) => ({ slug, name: projectNames.get(slug) ?? slug })),
    // Delivery items only: the short commit; null = unknown; undefined (key absent) = not a delivery item.
    commit: raw.commit === undefined ? undefined : shortCommit(raw.commit),
    involved: runIds.length,
    runIds: Array.isArray(raw.runIds) ? raw.runIds.filter((id) => typeof id === "string") : [],
    seatRunIds: Array.isArray(raw.seatRunIds) ? raw.seatRunIds.filter((id) => typeof id === "string") : [],
    workers,
    moreWorkers: Math.max(0, runIds.length - workers.length),
    sinceMs,
    durationMs: sinceMs === null ? null : Math.max(0, refMs - sinceMs),
    resolution: text(raw.resolution),
    resolvedAgoMs: resolvedAtMs === null ? null : Math.max(0, refMs - resolvedAtMs),
    resolvedAtMs,
    laneKey: text(raw.laneKey),
    capacityCode: text(raw.capacityCode),
    questionKind: text(raw.questionKind),
    // failed items: exists | none | unknown, plus the follow-up runs with their current state.
    followUp: raw.followUp === "exists" || raw.followUp === "none" || raw.followUp === "unknown" ? raw.followUp : null,
    followUpRuns,
    followUpRunning: followUpRuns.some((entry) => RUNNING_STATES.has(entry.state)),
    // 238: the Lead is already on it (a newer round, or the commit sits in another local branch).
    handling: handlingOf(raw),
    failure: raw.failure !== null && typeof raw.failure === "object"
      ? { category: text(raw.failure.category), code: text(raw.failure.code) }
      : null,
    evidence: (Array.isArray(raw.evidence) ? raw.evidence : [])
      .map((entry) => ({ code: evidenceCode(entry), atMs: msOf(entry?.at), hasSeq: Number.isInteger(entry?.seq) && entry.seq > 0 }))
      .filter((entry) => entry.code !== null),
    ref: refOf(raw),
  };
}

/**
 * What a "copy for the Lead" asks about one run: the attention item that hangs on it — its kind, the name its
 * card shows and its own reference, the same three facts the item's card copies — or null when nothing hangs
 * on the run. A decide item wins over an anomaly, like everywhere else (attachmentsOf).
 */
export function askOfRun(attention, runId, title) {
  for (const section of ATTENTION_SECTIONS) {
    for (const raw of Array.isArray(attention?.[section]) ? attention[section] : []) {
      if (raw === null || typeof raw !== "object" || !Array.isArray(raw.runIds) || !raw.runIds.includes(runId)) continue;
      if (isHandledItem(raw)) continue; // 238: being handled is not an ask
      return { kind: String(raw.kind), name: LANE_KINDS.has(raw.kind) ? text(raw.laneKey) ?? title : title, ref: refOf(raw) };
    }
  }
  return null;
}

/** The first COMMIT_SHORT_LENGTH hex digits of a commit id; anything else is unknown (null). */
export const shortCommit = (value) => (typeof value === "string" && /^[0-9a-f]{40,64}$/.test(value) ? value.slice(0, COMMIT_SHORT_LENGTH) : null);

/** Split a sorted section into the recent items and the ones older than seven days. */
function foldLegacy(items) {
  const legacy = [];
  const recent = [];
  for (const item of items) (item.durationMs !== null && item.durationMs > LEGACY_AFTER_MS ? legacy : recent).push(item);
  return { items: recent, legacy, total: items.length };
}

/**
 * The Attention view model. `project` (or null) filters what is listed; it never
 * touches the Overview's own counts. `projectNames` maps slug -> name.
 */
export function buildAttention({ attention, workers, projectNames = new Map() }, { refMs, project }) {
  const rows = Array.isArray(workers?.workers) ? workers.workers : [];
  const rowsById = new Map(rows.map((row) => [row?.runId, row]));
  const inProject = (raw) => project === null || (Array.isArray(raw.projectSlugs) && raw.projectSlugs.includes(project));
  const objects = (list) => list.filter((entry) => entry !== null && typeof entry === "object");
  const listOf = (rawList, section, compare) => foldLegacy(
    objects(rawList).filter(inProject).map((raw) => itemOf(raw, section, rowsById, projectNames, refMs)).sort(compare),
  );
  const resolved = objects(attention.resolved)
    .filter(inProject)
    .map((raw) => itemOf(raw, "resolved", rowsById, projectNames, refMs))
    .sort((a, b) => descNullLast(a.resolvedAtMs, b.resolvedAtMs) || byText(a.id, b.id));
  return {
    decide: listOf(attention.decide, "decide", compareDecide),
    anomalies: listOf(attention.anomalies, "anomalies", compareAnomalies),
    resolved,
  };
}

// ===== the five-cell stage track (batch 235a) =====
//
// 派活 → 干活 → 交付 → 验证 → 主控处理, inferred from the fields the interface already carries —
// and only from them: a cell the facts do not reach is "not observed" (the dashed square), never
// guessed. Marks: done | current | future | unknown | bad | ended (the same set the detail's
// squares have always had).

export const TRACK_STAGES = Object.freeze(["dispatch", "work", "deliver", "verify", "decide"]);
const TRACK_TERMINAL = new Set(["completed", "failed", "aborted", "timed_out"]);
const TRACK_VERIFY_WORDS = new Set(["passed", "failed", "unavailable", "pending"]);

/** The track of one run, from facts already on the wire. `delivery` carries the normalized facts. */
export function inferTrack({ state, ran, delivery = null, asked = false }) {
  const d = delivery ?? {};
  const terminal = TRACK_TERMINAL.has(state);
  const running = !terminal && (state === "running" || d.stageActive === true);
  const hasCommit = d.hasCommit === true;
  const verifyStatus = TRACK_VERIFY_WORDS.has(d.verify) ? d.verify : null;
  const decided = d.decision === "accepted" || d.decision === "rejected" || d.decision === "superseded";
  // 240f (narrow review): a verification with no result yet keeps the track at 验证 — a verification_pending
  // decide item exists to ask the Lead, but it is a reminder, not a stage: it must not move the run to the Lead's
  // turn. Once the verification has a result the usual rules take over.
  const verifying = verifyStatus === "pending";
  const waiting = !decided && d.awaiting === true && !verifying;
  // The Lead's turn is also where a settled delivery nobody has taken yet stands — the same fact the row's
  // own status says ("done · delivery not taken yet"), and the station the platform map draws it at.
  const notTaken = !decided && d.notTaken === true && !verifying;
  const marks = {};

  // 主控处理 (the Lead's turn): decided how it ended (adopted done; rejected / superseded ended on purpose); waiting —
  // a decide item, or a delivery nobody has taken — is now.
  marks.decide = decided ? (d.decision === "accepted" ? "done" : "ended") : waiting || notTaken ? "current" : "future";
  // 验证: the verification's own result; without one, reaching the decision still does not make one up. A run
  // that is still running keeps 干活 as its one current cell — the verification is not reached yet.
  if (verifyStatus === "passed") marks.verify = "done";
  else if (verifyStatus === "failed" || verifyStatus === "unavailable") marks.verify = "bad";
  else if (verifyStatus === "pending") marks.verify = running ? "future" : "current";
  else marks.verify = decided || waiting ? "unknown" : "future";
  // 交付: a problem failed it, the commit made it, anything past it without a commit is unobserved.
  let deliver;
  if (d.problem != null && d.problem !== false) deliver = "bad";
  else if (hasCommit) deliver = "done";
  else if (verifyStatus !== null || decided || waiting) deliver = "unknown";
  else if (terminal && d.hasDelivery === true && !asked) deliver = "current";
  else deliver = "future";
  marks.deliver = deliver;
  // 干活: now while running; a failed / timed-out run died somewhere below; stopped on purpose ends it.
  let work;
  if (running) work = "current";
  else if (state === "completed") work = "done";
  else if (state === "aborted") work = hasCommit ? "done" : ran ? "ended" : "unknown";
  else if (!terminal) work = "future";
  else work = null;
  // The death cell of a failed / timed-out run: the leftmost negative fact, else while working.
  let death = null;
  // 331b: it stopped to ask the Lead — it ended at work on purpose; nothing was delivered or verified.
  if (asked) work = "ended";
  else if (state === "failed" || state === "timed_out") {
    if (marks.verify === "bad") death = "verify";
    else if (deliver === "bad" || hasCommit) {
      death = "deliver";
      if (deliver !== "bad") marks.deliver = "bad";
    } else death = "work";
    work = death === "work" ? "bad" : ran === true ? "done" : "unknown";
  }
  // A stopped run with a delivery: it stopped at the delivery stage.
  if (state === "aborted" && hasCommit && deliver !== "bad") marks.deliver = "ended";
  marks.work = work;
  // 派活: done once the run got going; while it has not, it is here.
  marks.dispatch = terminal || running ? "done" : "current";
  // A run that died: the cells past its death are not guessed (facts already earned stay). The Lead's turn is
  // not a guess: a decide item or a delivery nobody took still stands there.
  if (death !== null || state === "aborted") {
    const stopAt = TRACK_STAGES.indexOf(death ?? (hasCommit ? "deliver" : "work"));
    for (let i = stopAt + 1; i < TRACK_STAGES.length; i += 1) {
      const id = TRACK_STAGES[i];
      if (marks[id] === "done" || marks[id] === "ended" || (id === "decide" && (waiting || notTaken))) continue;
      marks[id] = "unknown";
    }
  }
  // A finished run has no "not yet": what its facts do not cover was simply not observed.
  if (terminal && !running) {
    for (const id of TRACK_STAGES) if (marks[id] === "future") marks[id] = "unknown";
  }
  const cells = TRACK_STAGES.map((id) => ({ id, mark: marks[id] }));
  const current = cells.find((cell) => cell.mark === "current")?.id ?? null;
  const dead = asked ? "stopped" : state === "failed" || state === "timed_out" ? "failed" : state === "aborted" ? "stopped" : null;
  return { cells, current, dead };
}

/**
 * The track facts of a /api/workers row (the card's input). The Lead's-turn cell is the run's status
 * (runStatusOf): it stands there while a decide item hangs on the run, or while the run's delivery is
 * settled and nobody has taken it (the delivery the map draws at the Lead's station in the neutral colour).
 */
export function trackFromRow(row, decideAttached = false) {
  const delivery = row?.delivery !== null && typeof row?.delivery === "object" ? row.delivery : null;
  const acceptance = delivery?.acceptance?.status;
  const reason = delivery?.settlement?.reason;
  const facts = deliveryFactsOfRow(delivery);
  return inferTrack({
    state: typeof row?.state === "string" ? row.state : "",
    asked: isWorkerQuestionRow(row),
    ran: row?.state === "completed" || msOf(row?.lastEffectAt) !== null,
    delivery: {
      hasDelivery: delivery !== null,
      hasCommit: shortCommit(delivery?.commit) !== null,
      verify: delivery?.verification?.status,
      decision: acceptance === "accepted" || acceptance === "rejected" ? acceptance : null,
      awaiting: decideAttached,
      notTaken: facts !== null && facts.awaiting === true && facts.branchPresent === true && facts.landed !== true,
      problem: reason === "packaging_failed" || reason === "isolation_failed" ? reason : null,
    },
  });
}

/** The track facts of a /api/worker body (the detail's input). */
export function trackFromBody(body, decideAttached = false) {
  const run = body?.run !== null && typeof body?.run === "object" ? body.run : {};
  const delivery = body?.delivery !== null && typeof body?.delivery === "object" ? body.delivery : {};
  // A git delivery is one the deliverable names so (the axis alone also rides on consult seats).
  const kind = body?.deliverable !== null && typeof body?.deliverable === "object" && typeof body.deliverable.kind === "string" ? body.deliverable.kind : "none";
  const gitDelivery = kind === "code" || kind === "image";
  const decisionResult = typeof delivery.decision?.result === "string" ? delivery.decision.result : null;
  const unavailable = delivery.state === "unavailable";
  const problem = typeof delivery.packagingFailure === "string" && delivery.packagingFailure !== ""
    ? "packaging_failed"
    : delivery.isolationFailure !== null && typeof delivery.isolationFailure === "object"
      ? "isolation_failed"
      : delivery.ambiguous === true || (unavailable && delivery.reason === "delivery_facts_conflict")
        ? "ambiguous"
        : null;
  const facts = deliveryFactsOfAxis(body?.delivery);
  return inferTrack({
    state: typeof run.state === "string" ? run.state : "",
    asked: isWorkerQuestionRow(run),
    ran: run.state === "completed" || msOf(body?.health?.lastEffectAt) !== null,
    delivery: {
      stageActive: run.stage === "active",
      hasDelivery: gitDelivery ? true : false,
      // The axis carries the commit as the id itself; the deliverable wraps it in { hash }.
      hasCommit: gitDelivery && (typeof delivery.commit === "string" ? delivery.commit !== "" : typeof delivery.commit?.hash === "string" && delivery.commit.hash !== ""),
      verify: gitDelivery ? delivery.verification?.status : null,
      decision: decisionResult,
      // 等主控处理来自页面已有的事实：decide 事项挂在这个运行上，或交付已收口、待裁决、分支还在
      // （服务端的 awaitingDecision 与 branchPresent）——后者是"交付了还没收下"，列表写"完成 · 交付还没收"，
      // 平台图在"主控处理"站用中性色画它，所以阶段轨也停在那一站。
      awaiting: decideAttached,
      notTaken: facts !== null && facts.awaiting === true && facts.branchPresent === true,
      problem: gitDelivery || unavailable ? problem : null,
    },
  });
}

// ===== one run, one status (batch 235c) =====
//
// The colour of a run's square, the word it carries for the screen reader and the status words beside
// it come out of ONE function (runStatusOf; groupStatusOf for a merged review). The Now card, the Now
// "just finished" row, the map row and its seat lines, the History row, the open run's panel, the
// History "waiting" filter and the stage track's Lead's-turn cell read its result and decide nothing of their own.
//
// Waiting for the Lead means ONE thing: a decide item of the server's attention hangs on the run — the
// item's runIds name it (ownerAttention.selectOwnerWorkers attaches by exactly that; a row's
// attentionIds say the same). seatRunIds only name who took part in a split review: they attach
// nothing. An item the Lead is already on (attachmentsOf skips it: a handling fact, batch 238) attaches
// nothing either. A settled delivery nobody has taken, with no decide item, is the good colour and says so
// ("Done · delivery not taken yet") unless its commit is already on the default branch ("Landed · not
// recorded", the neutral colour); only a branch that is still there (branchPresent === true) can be
// waited on at all — false is taken back (plain Done), null cannot be seen (an empty square, said).

export const NO_ATTACHMENT = Object.freeze({ decide: false, anomalyKind: null, any: false, expired: false });

/**
 * runId -> { decide, anomalyKind, any, expired }: the open items of the attention body that hang on
 * each run (by runIds). Batch 238: an item the Lead is already on (an `handling` fact) hangs nothing —
 * no square of that run is orange because of it, and its own status keeps saying what the run itself
 * is. The `expired` flag (batch 242a; batch 270 ALL unresolved failures) means the run's failure is
 * still unresolved: it is listed in History and marked "Unresolved"; it never becomes an alert or a wait.
 * The open-failure list (attention.openFailures) is the server's one answer to "still unresolved" — the
 * History status filter marks exactly those runs, the 24-hour ones included.
 */
export function attachmentsOf(attention) {
  const byRun = new Map();
  for (const [section, list] of [["decide", attention?.decide], ["anomalies", attention?.anomalies], ["expired", attention?.expired]]) {
    for (const item of Array.isArray(list) ? list : []) {
      if (item === null || typeof item !== "object" || !Array.isArray(item.runIds)) continue;
      if (isHandledItem(item)) continue;
      for (const runId of item.runIds) {
        if (typeof runId !== "string") continue;
        const entry = byRun.get(runId) ?? { decide: false, anomalyKind: null, any: true, expired: false };
        if (section === "decide") entry.decide = true;
        else if (section === "expired") entry.expired = true;
        else if (entry.anomalyKind === null) entry.anomalyKind = String(item.kind);
        byRun.set(runId, entry);
      }
    }
  }
  for (const item of Array.isArray(attention?.openFailures) ? attention.openFailures : []) {
    if (item?.kind === "question") continue; // 331b: a worker question is not an unresolved failure
    for (const runId of Array.isArray(item?.runIds) ? item.runIds : []) {
      if (typeof runId !== "string") continue;
      const entry = byRun.get(runId) ?? { decide: false, anomalyKind: null, any: true, expired: false };
      entry.expired = true;
      byRun.set(runId, entry);
    }
  }
  return byRun;
}

/** What hangs on one run (nothing: the frozen empty attachment). */
export const attachmentOf = (attention, runId) => attachmentsOf(attention).get(runId) ?? NO_ATTACHMENT;

/** How a run stands, from its state and stage alone: completed | failed | stopped | starting | running | unknown. */
export function phaseOf(state, stage) {
  if (state === "completed") return "completed";
  if (state === "failed" || state === "timed_out") return "failed";
  if (state === "aborted") return "stopped";
  if (stage === "starting") return "starting";
  if (state === "running" || stage === "active") return "running";
  return "unknown";
}

/** The delivery facts the status reads, from a /api/workers row's delivery (null: no delivery). */
export function deliveryFactsOfRow(delivery) {
  if (delivery === null || typeof delivery !== "object") return null;
  // landed (batch 238): the commit is already on the default branch while nobody recorded the decision.
  // 255: verificationQueued — the delivery's verification waits behind the machine test gate.
  return {
    // "Awaiting the Lead's decision" is the server's delivery-axis answer (ownerWorkerDetail.awaitingDecision,
    // batch 262: a closed lineage ends it), never re-derived here from the acceptance + settlement facts.
    awaiting: delivery.awaitingDecision === true,
    branchPresent: delivery.branchPresent,
    landed: delivery.landed === true,
    verificationQueued: delivery.verificationQueued === true,
    // 255r2: the transcript fact — the delivery's verification (or reverify) has no result yet.
    verificationPending: delivery.verificationPending === true,
  };
}

/** The same facts from a /api/worker body's delivery axis (null: no delivery). */
export function deliveryFactsOfAxis(axis) {
  if (axis === null || typeof axis !== "object") return null;
  return {
    awaiting: axis.awaitingDecision === true,
    branchPresent: axis.branchPresent,
    verificationQueued: axis.verificationQueued === true,
    verificationPending: axis.verificationPending === true,
  };
}

/**
 * The status of one run.
 *
 * @param {{state: string|null, stage: string|null, liveness: string|null, decideAttached?: boolean,
 *   anomalyKind?: string|null, expiredAttached?: boolean,
 *   superseded?: boolean, relationUnknown?: boolean,
 *   delivery?: {awaiting: boolean, branchPresent: boolean|null, verificationQueued?: boolean}|null}} facts
 *   expiredAttached (batch 242a / 270): the run's failure is still unresolved — the History row
 *   says "Unresolved" (the failure colour; no wait timer, nobody is on it).
 *   superseded / relationUnknown (batch 255): the run's delivery was replaced by a later round, or
 *   whether it was cannot be told — the same sentence the list and the panel say. `delivery.verificationQueued`
 *   (255): the delivery's verification waits behind the machine test gate (with evidence). `delivery.
 *   verificationPending` (255r2): the verification/reverification result is still missing — without queue
 *   evidence the status says "awaiting verification", never the queued word.
 * @returns {{phase: string, tone: string, mark: string, voice: string[], ago: boolean, waiting: boolean}}
 *   tone    the square's colour (run | warn | bad | ok | idle | unknown)
 *   mark    the i18n key of the square's word (its aria label)
 *   voice   i18n keys of the state's words, joined with " · " where a surface names the state (the panel, a
 *           list row: views.rowWordsOf)
 *   ago     an ended row may add how long ago it ended (a plain outcome only)
 *   waiting a decide item hangs on the run — THE meaning of "waiting for the Lead"
 */
export function runStatusOf({
  state, stage, liveness, decideAttached = false, anomalyKind = null, expiredAttached = false,
  superseded = false, relationUnknown = false, delivery = null, workerQuestion = null,
}) {
  const phase = phaseOf(state, stage);
  const ended = phase === "completed" || phase === "failed" || phase === "stopped";
  // 331b: a worker-question run shows what it is — asked the Lead (orange, while the decide item hangs
  // on it) or question answered (settled, no failure colour). Not a failure in either state.
  const question = workerQuestion !== null && typeof workerQuestion === "object" ? workerQuestion : null;
  const questionAnswered = question !== null && text(question.answeredByRunId) !== null;
  const questionAsked = question !== null && !questionAnswered && decideAttached === true;
  // Nobody answered and nothing waits any more (its line was closed): it stopped to ask, it did not fail.
  const questionClosed = question !== null && !questionAnswered && !questionAsked;
  const outcome = `wk.out.${phase}`;
  // 238: the delivery commit is already on the default branch and nobody recorded the decision — the
  // neutral "Landed · not recorded" instead of "delivered, not taken". "not taken" still needs its branch.
  const landed = ended && delivery?.awaiting === true && delivery.landed === true;
  const notTaken = !landed && ended && delivery?.awaiting === true && delivery.branchPresent === true;
  const hidden = !landed && ended && delivery?.awaiting === true && delivery.branchPresent === null;
  // 242a / 270: an unresolved failure keeps the failure colour and says so; it is not "waiting".
  const expired = ended && expiredAttached === true && !decideAttached;
  // 255: the delivery's relation to later rounds is settled by a successor (or cannot be told), and the
  // delivery's verification is queued behind the machine test gate. Both are the delivery's own facts and
  // say so instead of a bare outcome — the list and the panel read this one function. 255 fix round: a
  // pending Lead item keeps its colour and entry, and the SAME sentence still carries the delivery fact.
  const deliveryFactEligible = ended && !expired && (decideAttached || anomalyKind === null);
  const supersededFact = deliveryFactEligible && superseded === true;
  const relationFact = deliveryFactEligible && !supersededFact && relationUnknown === true;
  const verifyQueued = deliveryFactEligible && !supersededFact && !relationFact && delivery?.verificationQueued === true;
  // 255r2: no queue evidence — the delivery's own transcript fact says the result is still missing.
  const verifyPending = deliveryFactEligible && !supersededFact && !relationFact
    && !verifyQueued && delivery?.verificationPending === true;
  let tone;
  let mark;
  if (questionAsked) [tone, mark] = ["warn", "wk.question.asked"];
  else if (questionAnswered) [tone, mark] = ["ok", "wk.question.answered"];
  else if (questionClosed) [tone, mark] = ["idle", "wk.fail.workerQuestion"];
  else if (decideAttached) [tone, mark] = ["warn", "wk.decision.awaiting"];
  else if (expired) [tone, mark] = ["bad", "wk.status.expired"];
  else if (anomalyKind !== null) [tone, mark] = ["warn", `kind.${anomalyKind}`];
  else if (supersededFact) [tone, mark] = ["idle", "wk.delivery.superseded"];
  else if (relationFact) [tone, mark] = ["unknown", "wk.delivery.relationUnknown"];
  else if (landed) [tone, mark] = ["idle", "wk.delivery.landed"];
  else if (notTaken) [tone, mark] = ["ok", "wk.delivery.notTaken"];
  else if (hidden) [tone, mark] = ["idle", "wk.delivery.hidden"];
  else if (verifyQueued) [tone, mark] = ["ok", "wk.delivery.verifyQueued"];
  else if (verifyPending) [tone, mark] = ["ok", "wk.delivery.verifyPending"];
  else if (ended) [tone, mark] = [phase === "failed" ? "bad" : phase === "stopped" ? "idle" : "ok", outcome];
  else if (phase === "starting") [tone, mark] = ["idle", "wk.status.starting"];
  else if (phase === "unknown") [tone, mark] = ["unknown", "wk.status.unknown"];
  else if (liveness === "silent") [tone, mark] = ["warn", "health.silent"];
  else if (liveness === "process_only") [tone, mark] = ["warn", "health.process_only"];
  // Nothing observed yet is the dashed unknown square, never the running accent.
  else if (liveness === "unknown") [tone, mark] = ["unknown", "health.unknown"];
  else [tone, mark] = ["run", "wk.status.running"];
  // A failed run is the failure colour, whatever else is said about it: only a decide item (the Lead has to
  // rule) makes it the attention colour. The one place this is decided.
  if (phase === "failed" && !decideAttached && question === null) tone = "bad";
  let voice = [mark];
  let ago = false;
  if (questionAnswered || questionClosed) {
    voice = [mark];
    ago = true;
  } else if (ended && decideAttached) {
    // 255 fix round: the Lead's-turn word and colour stay; the delivery's own fact stays in the same
    // sentence next to it ("waiting for the Lead · delivery relation unclear"). 255r2 adds the
    // awaiting-a-result fact (no queue evidence).
    const factKey = supersededFact ? "wk.delivery.superseded"
      : relationFact ? "wk.delivery.relationUnknown"
        : verifyQueued ? "wk.delivery.verifyQueued"
          : verifyPending ? "wk.delivery.verifyPending" : null;
    voice = factKey === null ? [mark] : [mark, factKey];
  } else if (ended) {
    if (supersededFact) voice = [outcome, "wk.delivery.superseded"];
    else if (relationFact) voice = [outcome, "wk.delivery.relationUnknown"];
    else if (landed) voice = [outcome, "wk.delivery.landed"];
    else if (notTaken) voice = [outcome, "wk.delivery.notTaken"];
    else if (hidden) voice = [outcome, "wk.delivery.hidden"];
    else if (verifyQueued) voice = [outcome, "wk.delivery.verifyQueued"];
    else if (verifyPending) voice = [outcome, "wk.delivery.verifyPending"];
    else {
      voice = expired ? [outcome, "wk.status.expired"] : [outcome];
      ago = true;
    }
  }
  return { phase, tone, mark, voice, ago, waiting: decideAttached };
}

/**
 * The status of a merged review (its seats are one entry). Going until every seat is in: a failed
 * seat turns it the failure colour (and says "N seats failed"); then the seats' own facts — never the
 * words "awaiting your call" for the whole group.
 *
 * @returns {{tone: string, mark: string, n?: number}} n: the count the word is plural over (i18n tn)
 */
export function groupStatusOf({ finished, seatFailedCount, seatDecideCount, anomalyKind }) {
  if (finished !== true) return seatFailedCount > 0 ? { tone: "bad", mark: "wk.seatFailed", n: seatFailedCount } : { tone: "run", mark: "wk.status.running" };
  if (seatDecideCount > 0) return { tone: "warn", mark: "wk.seatNeeds", n: seatDecideCount };
  if (seatFailedCount > 0) return { tone: "bad", mark: "wk.seatFailed", n: seatFailedCount };
  if (anomalyKind !== null) return { tone: "warn", mark: `kind.${anomalyKind}` };
  return { tone: "ok", mark: "wk.out.completed" };
}

// ===== the two regions the app draws =====

/** slug -> project name, from the Overview body (the name is what people read; the slug is the key). */
export function projectNamesOf(overview) {
  const names = new Map();
  for (const project of Array.isArray(overview?.projects) ? overview.projects : []) {
    if (typeof project?.slug === "string") names.set(project.slug, text(project.name) ?? project.slug);
  }
  return names;
}

/**
 * The top bar: the page and the freshness. The bar and the body come from ONE publication: freshness
 * judges the data the page shows (its own retained cycle) against `nowMs` — a cached page older than a
 * newer publication elsewhere reads Stale until it has its own new cycle.
 */
export function buildTopbar(net, rawPage, nowMs) {
  const page = canonicalPage(rawPage);
  return {
    page,
    freshness: freshnessOf(net, nowMs, page),
  };
}

/**
 * The page body, from the page's own retained cycle. Without it (never loaded, or only some of its
 * routes) it is a message: the problem when there is one, otherwise "loading".
 * The Now and History pages' own view models need the view state / project filter that lives in the
 * fragment, so buildMain hands their bodies over and app.js calls workers.nowPage / workers.workersPage.
 */
export function buildMain({ net, page: rawPage, project, visit, nowMs }) {
  const page = canonicalPage(rawPage);
  const paths = endpointsFor(page, project);
  const generation = net.pages[page] ?? null;
  if (generation === null || !paths.every((path) => generation.bodies[path] !== undefined)) {
    return { page: "message", kind: net.problem ?? "loading" };
  }
  const refMs = msOf(generation.generatedAt) ?? nowMs;
  const bodies = generation.bodies;
  const stale = freshnessOf(net, nowMs, page);
  const staleMsg = stale.kind === "stale" ? (net.problem !== null ? `state.${net.problem}` : "fresh.staleNoTime") : null;
  // The rows are keyed by the request that fetched them: /api/workers?project=… when the page is filtered.
  const workersBody = bodies[paths.find((path) => path.startsWith("/api/workers")) ?? "/api/workers"];
  const pageBodies = { overview: bodies["/api/overview"], workers: workersBody, attention: bodies["/api/attention"] };
  const projectNames = projectNamesOf(bodies["/api/overview"]);
  const projectName = project === null ? null : projectNames.get(project) ?? project;
  if (page === "map") {
    return { page, project: null, projectName: null, staleMsg, refMs, bodies: pageBodies, ...buildOverview({ overview: bodies["/api/overview"], workers: workersBody }, { refMs, visit }) };
  }
  // now and hist: the page's own builder is workers.js's, with the fragment's state.
  return {
    page,
    project,
    projectName,
    refMs,
    staleMsg,
    bodies: pageBodies,
  };
}
