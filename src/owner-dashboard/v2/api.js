// src/owner-dashboard/v2/api.js
//
// The one place the v2 dashboard talks to the server.
//
// NO CREDENTIAL IN CODE (batch 272, Owner 12-12): the dashboard has no link key and builds no
// auth header. LAN 批（第 1A/2 批）：局域网侧的会话是服务器下发的 HttpOnly Cookie——请求
// 一律 credentials: "same-origin"，让浏览器自己带它；页面代码既读不到也写不了它。本机
// 免密路径照旧无 Cookie。The server may still answer 401 (Host / Sec-Fetch-Site guard, or a
// LAN session that is missing / expired): the caller shows the passcode lock (app.js) — never
// a missing passphrase prompt for a link key.
//
// DATA PLANE: the page may read exactly these read-only routes; the request
// functions refuse any other path (and any query that is not the route's own closed,
// shape-checked key set), and this module holds the only direct network calls in the v2
// code — the shared GET (one fetch) and POST /api/auth (the LAN passcode / one-shot
// ticket exchange, the single non-GET the server accepts). Every request is never
// cached, no referrer.
//   /api/overview /api/workers[?project=] /api/attention   the list pages
//   /api/period[?days=1|7|30]                              the History usage card's window
//   /api/worker?runId=                                     one worker's detail (JSON)
//   /api/artifact?runId=&commit=&fileIndex=                one delivered image (a blob)
//   /api/worker/activity?runId=&afterSeq=&beforeSeq=&limit=&filter=  one page of the event timeline
//   /api/worker/event?runId=&seq=&part=&page=              one page of an event's full text
//   /api/worker/stream?runId=&afterSeq=&cursor=&filter=    the event timeline as server-sent events
//   /api/lan                                               the local machine's LAN facts (loopback only)
//   POST /api/auth {passcode|ticket}                       exchange a credential for the session Cookie
//
// THE STREAM (batch 144, decision 0131 section 4). It goes through the same single fetch call.
// The stream is read
// here, frame by frame, and handed to the caller; what a frame means is decided in activity.js.
//   - A frame is { id, event, data }: id is the transport cursor of the stream (opaque here —
//     the page only hands it back on a reconnect), event is rows | update | reset | end, data the
//     parsed JSON (null when it is not JSON: the caller drops such a frame).
//   - The request timeout only covers the wait for the response head. After that the stream is
//     given STREAM_IDLE_TIMEOUT_MS per gap: the server sends a comment heartbeat every 15 s, so
//     three missed heartbeats mean the connection is dead.
//   - readStream never throws for a network problem and never reflects the server's text:
//     { ok: true, done: true } when the server closes the stream, else { ok: false, reason } with
//     reason one of "unauthorized" | "notFound" | "network" | "server" | "timeout" | "aborted".

export const API_PATHS = Object.freeze([
  "/api/overview", "/api/workers", "/api/attention", "/api/period", "/api/worker", "/api/artifact",
  "/api/worker/activity", "/api/worker/event", "/api/worker/stream", "/api/quota", "/api/lan",
]);
export const REQUEST_TIMEOUT_MS = 10_000;
/** How long the stream may stay silent (no bytes at all) before it counts as a failed attempt. */
export const STREAM_IDLE_TIMEOUT_MS = 45_000;
/** The frame names the stream may send (the server's closed set). */
export const STREAM_EVENTS = Object.freeze(["rows", "update", "reset", "end"]);

/** The stream route: the one data route whose answer is not a single JSON body. */
const STREAM_PATH = "/api/worker/stream";

// ===== the closed route table =====

const SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;
const RUN_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/;
const COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FILE_INDEX_RE = /^(?:0|[1-9][0-9]{0,6})$/;
// A run.outputs image: the WAO-made file name (NN-<sha256 head>.<ext>).
const OUTPUT_NAME_RE = /^[0-9]{2}-[0-9a-f]{8}\.(?:png|jpg|webp)$/;
const SEQ_RE = /^[1-9][0-9]{0,8}$/;
const BEFORE_SEQ_RE = /^(?:0|[1-9][0-9]{0,8})$/;
const LIMIT_RE = /^(?:[1-9][0-9]?|1[0-9][0-9]|200)$/;
const PAGE_RE = /^(?:[1-9][0-9]{0,5})$/;
const ACTIVITY_FILTER_RE = /^(?:all|messages|commands|errors)$/;
const EVENT_PART_RE = /^(?:command|output|message|error)$/;
/**
 * The transport cursor of the stream, as the server writes it: a fixed shape of six dot-separated
 * fields (version, stream generation, file tag, byte offset, event position, hash chain), all in
 * base 36 or hex. Opaque to the page: it is only handed back on a reconnect. The shape here is the
 * route's closed set (the relation guard in ownerDashboardV2Stream.test.js feeds this check with
 * what the server encodes, including the longest cursor).
 */
const STREAM_CURSOR_RE = /^1\.[0-9a-f]{16}\.[0-9a-f]{16}\.[0-9a-z]{1,11}\.[0-9a-z]{1,6}\.[0-9a-f]{16}$/;

/** Per route: the closed query keys, each with its shape and whether it is required. */
const QUERY_SHAPES = Object.freeze({
  "/api/overview": {},
  // The usage card's window; without the key the server answers the past 24 hours.
  "/api/period": { days: { re: /^(?:1|7|30)$/, required: false } },
  // The quota snapshot: the answer is whatever the server has on hand; refresh=1 asks it to go read now.
  "/api/quota": { refresh: { re: /^1$/, required: false } },
  // 二维码批：本机的局域网连接事实（地址/候选网卡/口令/一枚新的一次性票据）——无 query 键。
  "/api/lan": {},
  "/api/workers": { project: { re: SLUG_RE, required: false } },
  "/api/attention": { project: { re: SLUG_RE, required: false } },
  "/api/worker": { runId: { re: RUN_ID_RE, required: true } },
  // One delivered image is named either by (commit, fileIndex) or by an `output` file name (the server decides).
  "/api/artifact": {
    runId: { re: RUN_ID_RE, required: true },
    commit: { re: COMMIT_RE, required: false },
    fileIndex: { re: FILE_INDEX_RE, required: false },
    output: { re: OUTPUT_NAME_RE, required: false },
  },
  "/api/worker/activity": {
    runId: { re: RUN_ID_RE, required: true },
    afterSeq: { re: BEFORE_SEQ_RE, required: false },
    beforeSeq: { re: BEFORE_SEQ_RE, required: false },
    limit: { re: LIMIT_RE, required: false },
    filter: { re: ACTIVITY_FILTER_RE, required: false },
  },
  "/api/worker/event": {
    runId: { re: RUN_ID_RE, required: true },
    seq: { re: SEQ_RE, required: true },
    part: { re: EVENT_PART_RE, required: true },
    page: { re: PAGE_RE, required: false },
  },
  "/api/worker/stream": {
    runId: { re: RUN_ID_RE, required: true },
    afterSeq: { re: BEFORE_SEQ_RE, required: false },
    cursor: { re: STREAM_CURSOR_RE, required: false },
    filter: { re: ACTIVITY_FILTER_RE, required: false },
  },
});

/** Routes whose query is exactly one of a few key sets (instead of required/optional per key). */
const KEY_SETS = Object.freeze({
  "/api/artifact": [["runId", "commit", "fileIndex"], ["runId", "output"]],
});

/** True when `path` is one of the routes with only its own closed, shape-checked query. */
export function isDataPath(path) {
  if (typeof path !== "string") return false;
  const cut = path.indexOf("?");
  const base = cut < 0 ? path : path.slice(0, cut);
  const shapes = Object.hasOwn(QUERY_SHAPES, base) ? QUERY_SHAPES[base] : null;
  if (shapes === null) return false;
  const query = cut < 0 ? "" : path.slice(cut + 1);
  if (cut >= 0 && query === "") return false;
  const seen = new Set();
  const params = new URLSearchParams(query);
  // A query that does not survive a round trip (stray characters, bad escapes) is not ours.
  if (params.toString() !== query) return false;
  for (const [key, value] of params) {
    if (seen.has(key) || !Object.hasOwn(shapes, key) || !shapes[key].re.test(value)) return false;
    seen.add(key);
  }
  if (Object.hasOwn(KEY_SETS, base)) {
    return KEY_SETS[base].some((set) => set.length === seen.size && set.every((key) => seen.has(key)));
  }
  return Object.entries(shapes).every(([key, shape]) => !shape.required || seen.has(key));
}

function build(base, entries) {
  const params = new URLSearchParams();
  for (const [key, value] of entries) if (value !== null && value !== undefined) params.set(key, String(value));
  const query = params.toString();
  const path = query === "" ? base : `${base}?${query}`;
  if (!isDataPath(path)) throw new Error("request: path is not one of the dashboard routes");
  return path;
}

/** /api/workers, narrowed to one project (the server filters before its row cap) when given. */
export const workersPath = (project = null) => build("/api/workers", [["project", project]]);
/** One usage window of the History card; the past 24 hours is the route's own default, so "1" sends no key. */
export const periodPath = (days = null) => build("/api/period", [["days", days === "7" || days === "30" ? days : null]]);
/** The quota snapshot; refresh asks the server to go read the providers now (the answer is still immediate). */
export const quotaPath = (refresh = false) => build("/api/quota", [["refresh", refresh === true ? "1" : null]]);
/** 二维码批：本机的局域网连接事实（仅真本机可见；非本机一律 401）。 */
export const lanPath = () => "/api/lan";
/** One worker's detail. */
export const workerPath = (runId) => build("/api/worker", [["runId", runId]]);
/** One delivered image: bound to the delivery commit and the file's index in the changed list, or (run.outputs) named by `output`. */
export const artifactPath = ({ runId, commit = null, fileIndex = null, output = null }) => build("/api/artifact", output === null
  ? [["runId", runId], ["commit", commit], ["fileIndex", fileIndex]]
  : [["runId", runId], ["output", output]]);
/** One page of the event timeline; `afterSeq` is a lower bound, `beforeSeq` pages upwards. */
export const activityPath = ({ runId, afterSeq = null, beforeSeq = null, limit = null, filter = null }) => build("/api/worker/activity", [
  ["runId", runId], ["afterSeq", afterSeq], ["beforeSeq", beforeSeq], ["limit", limit], ["filter", filter],
]);
/** One page of one event's full text (part is command | output | message | error). */
export const eventPath = ({ runId, seq, part, page = null }) => build("/api/worker/event", [
  ["runId", runId], ["seq", seq], ["part", part], ["page", page],
]);
/** The event stream of one run: after the seq cursor, or after the transport cursor of a dropped stream. */
export const streamPath = ({ runId, afterSeq = null, cursor = null, filter = null }) => build(STREAM_PATH, [
  ["runId", runId], ["afterSeq", afterSeq], ["cursor", cursor], ["filter", filter],
]);

// ===== reading server-sent events =====

/**
 * Parses server-sent events out of the text as it arrives, whatever the chunking: push(text)
 * returns the frames that text completed, end() drops a frame that never got its blank line.
 * A frame is { id, event, data }: id is the transport cursor named by the last `id:` line
 * (null before any), event the `event:` line ("message" when absent), data the `data:` lines
 * joined with newlines. Comment lines (a leading colon — the heartbeat) are skipped: they neither
 * end a frame nor join two frames. LF, CRLF and a lone CR all end a line; a CR that is the last
 * character received waits for the next one, so a CRLF split across two chunks is one line break.
 */
export function createSseParser() {
  let pending = ""; // the tail that has not become a line yet
  let id = null;
  let event = null;
  let data = [];
  const frames = [];
  const line = (text) => {
    if (text === "") {
      // A blank line hands over the frame — but only one that has data.
      if (data.length > 0) frames.push({ id, event: event ?? "message", data: data.join("\n") });
      event = null;
      data = [];
      return;
    }
    if (text.startsWith(":")) return;
    const colon = text.indexOf(":");
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id" && value !== "" && !value.includes("\u0000")) id = value;
  };
  return {
    push(text) {
      pending += text;
      for (;;) {
        const at = pending.search(/[\r\n]/);
        if (at < 0 || (pending[at] === "\r" && at === pending.length - 1)) break;
        const width = pending[at] === "\r" && pending[at + 1] === "\n" ? 2 : 1;
        line(pending.slice(0, at));
        pending = pending.slice(at + width);
      }
      return frames.splice(0);
    },
    /** The stream ended: a frame still waiting for its blank line is not delivered. */
    end() {
      pending = "";
      return frames.splice(0);
    },
  };
}

/** The abort reason of a read that timed out (told apart from the caller's own cancel). */
const READ_TIMEOUT = new Error("stream read timeout");

// ===== the one network call =====

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);

/** The caller's cancel signal combined with the request timeout (one request, one bounded wait). */
function timedSignal(signal, ms = REQUEST_TIMEOUT_MS) {
  const timeout = AbortSignal.timeout(ms);
  return signal !== null && typeof AbortSignal.any === "function" ? AbortSignal.any([timeout, signal]) : timeout;
}

/**
 * The ONE network call of the v2 code. Every request goes through here: GET reads and the
 * LAN auth exchange alike. Same-origin credentials carry the server's HttpOnly session
 * Cookie when there is one (LAN 批)；never cached, no referrer. Never throws on a network
 * problem and never reflects the server's text: { ok: true, response } or { ok: false, reason }
 * with reason one of "unauthorized" | "notFound" | "network" | "server". `withResponse` (the
 * auth exchange only) keeps the failure's status + response so a 429's Retry-After can be
 * read; the read-route shapes never carry it.
 */
async function call(method, path, accept, body, signal, withResponse = false) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: { accept, ...(body !== null ? { "content-type": "application/json" } : {}) },
      cache: "no-store",
      credentials: "same-origin",
      referrerPolicy: "no-referrer",
      ...(body !== null ? { body } : {}),
      signal,
    });
  } catch {
    return { ok: false, reason: "network" };
  }
  // 272: a 401 is the Host / Sec-Fetch-Site guard, or (LAN 批) a session the page has to earn
  // with the passcode — app.js shows the lock screen; no credential is ever built here.
  if (response.status === 401) return { ok: false, reason: "unauthorized" };
  if (response.status === 404) return { ok: false, reason: "notFound" };
  if (!response.ok) {
    return withResponse ? { ok: false, reason: "server", status: response.status, response } : { ok: false, reason: "server" };
  }
  return { ok: true, response };
}

/** GET one route (the shared call above). */
async function get(path, accept, signal = null) {
  return call("GET", path, accept, null, signal);
}

/**
 * 二维码批：POST /api/auth — the LAN unlock. `payload` is { passcode } (the typed passcode)
 * or { ticket } (the one-shot scan token). 200 → the session Cookie is set: { ok: true }.
 * 429 → { ok: false, reason: "rateLimited", retryAfter } (seconds from Retry-After, null when
 * unreadable). 401 → { ok: false, reason: "unauthorized" } (wrong passcode / spent ticket).
 * A network problem → "network"; anything else → "server". Never throws.
 */
export async function postAuth(payload) {
  let body = null;
  try {
    body = JSON.stringify(payload);
  } catch {
    return { ok: false, reason: "network" };
  }
  const got = await call("POST", "/api/auth", "application/json", body, timedSignal(null), true);
  if (got.ok) return { ok: true };
  if (got.reason === "server" && got.status === 429) {
    const raw = typeof got.response?.headers?.get === "function" ? String(got.response.headers.get("retry-after")) : "";
    const retryAfter = /^\d+$/.test(raw) ? Number(raw) : null;
    return { ok: false, reason: "rateLimited", retryAfter };
  }
  if (got.reason === "unauthorized" || got.reason === "network") return { ok: false, reason: got.reason };
  return { ok: false, reason: "server" };
}

/**
 * GET one of the JSON read routes. The result is { ok: true, body } or { ok: false, reason } with reason
 * one of "unauthorized" | "notFound" | "network" | "server". A route outside the closed set, the
 * image route and the stream route are refused before anything leaves the page.
 */
export async function request(path, signal = null) {
  if (!isDataPath(path) || path.startsWith("/api/artifact") || path.startsWith(STREAM_PATH)) throw new Error("request: path is not one of the dashboard routes");
  const got = await get(path, "application/json", timedSignal(signal));
  if (!got.ok) return got;
  try {
    return { ok: true, body: await got.response.json() };
  } catch {
    return { ok: false, reason: "server" };
  }
}

/**
 * GET one delivered image (the /api/artifact route only) as a Blob. Only png / jpeg / webp come back as
 * data; anything else is a "server" failure. The caller turns the blob into an object URL and revokes it.
 */
export async function requestImage(path, signal = null) {
  if (!isDataPath(path) || !path.startsWith("/api/artifact")) throw new Error("request: path is not one of the dashboard routes");
  const got = await get(path, "image/png, image/jpeg, image/webp", timedSignal(signal));
  if (!got.ok) return got;
  try {
    const blob = await got.response.blob();
    return IMAGE_TYPES.has(blob.type) ? { ok: true, blob } : { ok: false, reason: "server" };
  } catch {
    return { ok: false, reason: "server" };
  }
}

/**
 * Read the event stream (the stream route only) through the one network call. Each completed frame
 * is handed to onFrame({ id, event, data }) in arrival order (data is the parsed JSON, null when it is
 * not JSON; a frame of an unknown name is handed over too — the caller decides). Resolves when the
 * stream is over: { ok: true, done: true } when the server closed it, otherwise { ok: false, reason }
 * with reason one of "unauthorized" | "notFound" | "network" | "server" | "timeout" | "aborted"
 * (aborted: the caller's own signal ended it). Never throws for a network problem.
 *
 * @param {string} path
 * @param {{signal?: AbortSignal|null, onFrame: (frame: object) => void}} io
 */
export async function readStream(path, { signal = null, onFrame }) {
  if (!isDataPath(path) || !path.startsWith(STREAM_PATH)) throw new Error("request: path is not one of the dashboard routes");
  const own = new AbortController(); // the read timeout and the caller's cancel both end the fetch through it
  const takeOver = () => own.abort(signal.reason);
  if (signal !== null) {
    if (signal.aborted) takeOver();
    else signal.addEventListener("abort", takeOver, { once: true });
  }
  // Until the response head arrives the request timeout applies; after it, each gap gets the idle timeout.
  const head = setTimeout(() => own.abort(READ_TIMEOUT), REQUEST_TIMEOUT_MS);
  let idle = null;
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(() => own.abort(READ_TIMEOUT), STREAM_IDLE_TIMEOUT_MS);
  };
  /** Why the read ended by our own controller, or null when it did not. */
  const stopped = () => (own.signal.aborted ? (own.signal.reason === READ_TIMEOUT ? "timeout" : "aborted") : null);
  const parser = createSseParser();
  const decoder = new TextDecoder();
  let reader = null;
  let consumerError = null; // the consumer's own exception: it ends the read and is handed back below
  const deliver = (frame) => {
    let data = null;
    try {
      data = JSON.parse(frame.data);
    } catch {
      data = null;
    }
    try {
      onFrame({ id: frame.id, event: frame.event, data });
    } catch (error) {
      consumerError = error;
      own.abort(); // release the connection; the exception is rethrown once the reader is released
    }
  };
  try {
    let got;
    try {
      got = await get(path, "text/event-stream", own.signal);
    } finally {
      clearTimeout(head);
    }
    if (!got.ok) return { ok: false, reason: stopped() ?? got.reason };
    const response = got.response;
    const type = typeof response.headers?.get === "function" ? String(response.headers.get("content-type")) : "";
    reader = typeof response.body?.getReader === "function" ? response.body.getReader() : null;
    if (!type.startsWith("text/event-stream") || reader === null) return { ok: false, reason: "server" };
    bump();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bump();
      for (const frame of parser.push(decoder.decode(value, { stream: true }))) deliver(frame);
    }
    if (consumerError !== null) throw consumerError;
    return { ok: true, done: true };
  } catch (error) {
    if (consumerError !== null) throw consumerError;
    // A read that ended because our controller fired is a timeout or the caller's cancel; anything
    // else (the connection dropped) is a network failure. The text of the error never leaves.
    return { ok: false, reason: stopped() ?? "network" };
  } finally {
    // Every way out lets go of the same things: both timers, the caller's signal, the reader.
    clearTimeout(head);
    clearTimeout(idle);
    if (signal !== null) signal.removeEventListener("abort", takeOver);
    parser.end();
    try {
      reader?.releaseLock();
    } catch {
      // already released
    }
  }
}
