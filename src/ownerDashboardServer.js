// src/ownerDashboardServer.js
//
// M12-8C Package C: ownerDashboardServer — a read-only HTTP boundary for the local
// trusted Owner client to observe worker runs in real time WITHOUT increasing Lead
// context cost. It is facts-only: it NEVER stops / retries / continues / repackages /
// decides, and performs NO semantic judgment. Every endpoint projects a bounded,
// read-only view of the Owner read model (which reuses the SINGLE application SSOTs).
//
// Trust boundary (enforced fail-closed, in order):
//   - LAN 批前只绑 127.0.0.1；LAN 批起 createOwnerDashboardServer({ lan: true }) 双开：
//     本机 127.0.0.1 免密 + 局域网 0.0.0.0 带口令锁（缺省 lan: false，库级调用与既有
//     单测保持只绑本机的 fail-closed 形态）。
//   - Port 0 (ephemeral) or an integer in 1024..65535 — anything else rejected
//     BEFORE listen.
//   - EVERY request — data, static page, /health — must pass the ONE request-level
//     guard (guardRequest):
//       · lan:false：Host 必须恰好是 127.0.0.1:<port>（DNS-rebinding 带来的攻击者域名
//         在这里被拒 401）；请求带 socket 时还要求 remoteAddress 回环。
//       · lan:true 拆两条路径：Host 127.0.0.1:<port> → socket 两端回环才算本机免密；
//         其余 Host → 必须有合法 socket 与非空 remoteAddress，且是 "<局域网 IPv4>:
//         <port>"（端口精确字符串相等，拒前导零）并命中本机网卡集合（5 秒 TTL 快照）
//         或显式 lanHost——真实局域网主机由此连入，域名与其他写法一律 401。
//   - EVERY /api/* data route additionally requires: when the browser sent
//     Sec-Fetch-Site it must be same-origin. lan:true 下，非真本机的 API 请求还要带
//     有效的 wao_dash_sid 会话 Cookie（POST /api/auth 用口令或一次性票据换）；
//     /health 与 /api/lan 只对真本机可见。口令、票据、会话全部只存于 serve 进程内存，
//     不落盘、不进环境变量/命令行/URL——看板重启即全部失效。
//   - GET only（lan:true 下唯一例外：POST /api/auth）— every other method → 405.
//     No CORS opt-in: OPTIONS is NOT preflight-handled and never sets
//     Access-Control-Allow-*.
//   - No client-supplied runDir / host. Server-owned paths are bound at
//     construction from the trusted process config, never from a query.
//   - Strict query bounds + closed-set parameters (project / days / runId / filter /
//     afterSeq / beforeSeq / limit / page / part) — any unknown key, repeated
//     key or out-of-range value → fixed 400, never a reflection of client input.
//   - The factory accepts ONLY the known config keys (CONFIG_KEYS); an unknown
//     key throws BEFORE any side effect, so a removed legacy key (workspaceRoot,
//     knownAgentIds, getOwnerRunsFn, getOwnerActivityFn, summaryCache, token,
//     linkKeyFile) cannot silently return.
//   - Any injected service error → fixed 500 {error:"internal"} — NEVER raw
//     exception text, path, token, prompt, command, PID, provider session, or
//     credential.
//   - Every route is a single-snapshot read — this server appends NO transcript
//     and mutates NO worktree.
//
// Batch 140c (decision 0131 §7): /api/overview, /api/workers and /api/attention
// read ONE in-memory publication built from the Owner read model.
//   - One refresh task drives the read model: once the server is listening, a
//     cold refresh, then a setTimeout chain at refreshIntervalMs (rounds never
//     overlap).
//   - Every successful round publishes { generatedAt, snapshot, attention } from
//     the SAME now; all three endpoints read that one publication, so their
//     counts agree. Status is the closed set loading | ready | stale |
//     unavailable: before the first round finishes it is "loading" (200, no data
//     — never "0 runs"); a failed round keeps the previous publication and flips
//     to "stale" (with the first failure time); never published and the latest
//     round failed → "unavailable" (with the first failure time). The error text
//     never crosses the boundary. Any failure (sync throw, rejection, bad clock,
//     snapshot/derivation throw) is a failed round and the chain still re-arms.
//     The clock is validated at the START of every round: a finite value outside
//     the Date range (or a non-finite one) fails the round before the read model
//     is snapshotted or anything is published. Within one failure streak
//     staleSince is set by the FIRST failed round only; if that round's clock is
//     unreadable it stays null until recovery — later rounds never back-fill it.
//   - close() is final and idempotent: repeated calls return the SAME promise
//     (already settled or still in flight). A late "listening" never starts the
//     chain, and after close() nothing is published or re-armed (refreshNow()
//     returns without touching the read model). close() still waits for an
//     in-flight round and for a pending listen() to settle, so a failed listen
//     (e.g. EADDRINUSE) never leaves close() hanging and a successful one is
//     always shut. listen() after close() rejects without opening a socket.
//   - DTOs are whitelists: rows, items, counts and lanes carry only the fields
//     the pages need — the snapshot is never passed through whole. Items carry
//     projectSlugs (an item may belong to more than one project); ?project=X
//     returns the items whose projectSlugs contain X, and Workers attentionIds
//     use the same filter.
//
// Batch 141a (decision 0131 §3): two more read-only routes for the Workers side
// panel of the new front end. Same request guard / GET-only / no-CORS / no-store / fixed
// error / closed-query rules as the read-model routes.
//   - GET /api/worker?runId=            one worker's detail DTO (ownerWorkerDetail):
//     identity, health, run axis, delivery axis, consult axis, deliverable, brief.
//     Authorization is the read model's resolveRun (the run belongs to this run
//     directory and its content is unambiguous) re-checked at REQUEST time against
//     the files on disk (readRunEvents: every copy is inside the real run directory
//     — a junction/symlink out of it is refused — and all copies are identical);
//     anything else answers the fixed 404 and echoes nothing. Before the first
//     publication it answers the status (loading), like the read-model routes.
//     The DTO is a whitelist
//     assembled field by field — never a whole application object — and carries
//     no repository path, worktree path or unredacted secret.
//   - GET /api/artifact?runId=&commit=&fileIndex=   one image of the run's CURRENT
//     delivery, read from the Git object database only (never the working tree,
//     never a client path). `commit` must equal the run's current delivery commit
//     and `fileIndex` must index its changedFiles, so a changed candidate can never
//     make the same index point at another file. The transcript only CLAIMS the
//     delivery: the commit, its parent and the actual changed-file list are proven
//     against the repository first (createDeliveryProver), then the blob is read.
//     Only png / jpeg / webp by file structure (not just the prefix), bounded size;
//     everything else (incl. SVG) is the fixed 404.
//     `?runId=&output=<name>` instead reads one image of the run's run.outputs list
//     (src/run/runOutputs.js) from the run directory's outputs/<runId>/, same checks
//     (non-image outputs are listed in detail and never served via this route).
//
// Batch 141c (decision 0131 §3, plan A3): two more read-only routes for the Activity
// tab of the Workers side panel. Same request guard / GET-only / no-CORS / no-store / fixed
// error / closed-query rules, same authorization (loadWorkerSource: the read model's
// resolveRun + the request-time re-read of the transcript), same fixed 404 for a run
// that is not usable. Both are Owner-only projections (ownerWorkerActivity), separate
// from the Lead-side run_activity cursor / path / output contract, which is untouched.
//   - GET /api/worker/activity?runId=&afterSeq=&beforeSeq=&limit=&filter=
//     The latest `limit` (default and max 200) timeline events, or the page before
//     `beforeSeq`; `afterSeq` is a lower bound (only events with a greater seq) and can
//     be used alone or with `beforeSeq` (the latest page inside that interval). filter is
//     the closed set all | messages | commands | errors.
//     Before the first publication it answers the status (loading), like /api/worker.
//   - GET /api/worker/event?runId=&seq=&part=&page=
//     One page of the full text of `runId#seq` (part is the closed set command |
//     output | message | error; page is 1-based, optional, default 1). seq absent,
//     part not applicable to that event, page out of range, or nothing published
//     yet: the fixed 404 (like /api/artifact).
//   Every number is canonical decimal digits (no sign, no leading zeros, bounded
//   length); a missing required key, an extra key or a repeated key is the fixed 400.
//
// Batch 143a (decision 0131 A3): the /v2 Workers page and side panel read this server through the routes
// above; what changed here is small and closed.
//   - A /api/workers row's delivery summary now carries the current delivery commit (the snapshot's
//     bound fact, a canonical id or null; the page shortens it and searches by it) and its file count
//     (a number from the same bound delivery reference); the row carries its continuation round
//     ({ number, complete }, the same count the detail's delivery axis shows); a review seat's
//     consult summary carries the seat's own verdict q1 (closed set, only once it has answered).
//     Still no path, settle time, reverify chain or parent / root run id.
//   - The /v2 static files (and only they) answer with the base CSP plus ONE source: img-src also allows
//     blob:, because the panel shows a delivered image from a blob URL it made with fetch. Every
//     other response (the redirect, JSON, images) keeps the base policy.
//
// Batch 143b (decision 0131 A3): two small, closed additions on the same read-only boundary.
//   - A /api/workers consult summary also carries `finished`: whether the WHOLE review group has ended
//     (every seat's run in a terminal state), so a lane filter that hides a still-starting seat cannot
//     move the group to Finished on the page. It is a boolean computed from the snapshot, never from the
//     rows that survived a filter.
//   - /api/worker's detail DTO carries `refSeq`: the event number of the run's own bound snapshot fact
//     the Copy ref should name (the failed run's terminal event, or the later capacity observation; the
//     decision / settle event of a delivery; the last real progress; else the terminal event). It stays
//     available after the attention item itself has left the 24-hour window; with no such fact it is
//     null and the page falls back to the bare run number. No new text, no path.
//
// Batch 144 (decision 0131 section 4): the Activity tab's event stream.
//   - GET /api/worker/stream?runId=&afterSeq=&cursor=&filter=   server-sent events over a long
//     response: text/event-stream, the safe headers with no-store. runId is required; afterSeq
//     (0 .. OWNER_SEQ_MAX), filter (the activity closed set) and cursor (an opaque transport
//     cursor of a fixed shape and length) are optional; anything else, a repeated key or a bad
//     shape is the fixed 400. Same request guard / GET-only / no-CORS rules as every /api route.
//     Authorization is the same as /api/worker/activity: the run is in the published snapshot as
//     "ok", and the transcript is located through the read model's request-time copy check
//     (locateRunTranscript) — anything else answers the fixed 404. Before the first publication
//     it answers the fixed 404 (like /api/worker/event). The frames and their content come from
//     src/application/ownerWorkerStream.js (projectWorkerActivity pages); this file only writes
//     the head and the fixed errors. A 503 says the service already holds its maximum number of
//     streams (the page falls back to polling). The authorization does not stop at the head: an
//     open stream asks again every read-model refresh (OWNER_STREAM_AUTH_MS) — the run still in the
//     published snapshot as "ok" (the check handed to the stream below) and its copies still
//     proving out — and a stream that fails it is told to reset and closed.
//   - close() first cuts every open stream (each one closes its watcher and timers), and only
//     then shuts the socket: the streams are long-lived responses that would otherwise hold
//     server.close() open.
//
// Batch 145a (decision 0131 §3): the legacy Owner UI is retired and /v2 is the one page.
//   - STATIC_ASSETS holds ONLY the /v2 files; src/owner-dashboard/{index.html,app.js,styles.css}
//     and the routes "/styles.css" / "/app.js" are gone.
//   - "/" and "/index.html" answer 302 with Location: /v2/, the same safe headers, an empty
//     body.
//   - The legacy-only data routes GET /api/runs and GET /api/activity (and their query
//     parsers, injectable services and run-summary cache) are deleted; the old paths are the
//     fixed 404 like any unknown route.
//   - V2_CSP is still the ONE relaxation (img-src blob:) for /v2 files only; every other
//     response keeps the base policy.
//
// The Lanes page's quota: GET /api/quota[?refresh=1] (application/quotaBoard.js has the shape and the rules).
// It answers with what is on hand and may start one read of the providers' quotas in the background —
// at most once in 10 minutes (30 s for refresh=1), and only because a page asked. Without an injected
// quotaBoard the answer is empty and nothing is read.
//
// The History page's period card: GET /api/period?days=1|7|30 (days is the only key, absent = 1) —
// the same publication as the other read-model routes, aggregated server-side by
// application/ownerPeriod.js (whole-station counts, token usage by lane/project, per subscription).
// It only PEEKS at the quota board (never starts a quota read).
//
// Imports (the import-contract test in ownerDashboardServer.test.js pins it):
// node:http / node:crypto / node:url / node:fs / node:path, the Owner read model
// (createOwnerReadModel + OWNER_LIVENESS_VALUES), the Owner
// attention derivation (ownerAttention), the one unresolved-failure list (openFailures),
// the Owner worker detail (ownerWorkerDetail), activity
// projection (ownerWorkerActivity), the Activity event stream (ownerWorkerStream), artifact reader
// (ownerArtifact), the History period aggregation (ownerPeriod.PERIOD_DAYS + ownerPeriod), the quota board's all-empty answer (quotaBoard.EMPTY_QUOTA_BOARD),
// the project slug shape (projectBuckets.SAFE_BUCKET_SLUG_RE), the runId
// validator (delivery.isValidRunId), the LAN address selection (platform/lanAddress:
// isValidLanIpv4 + selectLanAddresses) and the LAN credential store
// (application/dashboardLanAuth: createLanAuth + LAN_BODY_MAX_BYTES + LAN_COOKIE_NAME).
// No second copy of any closed set lives here.

import http from "node:http";
import { randomBytes } from "node:crypto";
import { URL, fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { isValidRunId } from "./delivery.js";
import { createOwnerReadModel, OWNER_LIVENESS_VALUES, OWNER_SPEED_BASES } from "./application/ownerReadModel.js";
import { deriveOwnerAttention, ownerLanes, selectOwnerWorkers } from "./application/ownerAttention.js";
// 第 270 批：未收尾失败清单——每轮发布算一次，/api/overview 的每项目件数与
// /api/attention 的筛选都读它（看板与 lead_preflight 同一份推导）。
import { openFailuresOf } from "./application/openFailures.js";
import {
  createDeliveryProver,
  isCanonicalCommitId,
  isValidRepoRelativePath,
  readCommitImage,
  isRunOutputName,
  readRunOutputImage,
  readRunOutputs,
} from "./application/ownerArtifact.js";
import { awaitingDecision, continuationRound, currentDelivery, projectWorkerDetail } from "./application/ownerWorkerDetail.js";
// 历史页的时段统计（/api/period 的数据面）：快照 + days + 订阅 → counts/usage/subscriptions。
import { PERIOD_DAYS, ownerPeriod } from "./application/ownerPeriod.js";
import {
  OWNER_ACTIVITY_FILTERS,
  OWNER_ACTIVITY_LIMIT_MAX,
  OWNER_EVENT_PARTS,
  OWNER_SEQ_MAX,
  createFullTextCache,
  projectWorkerActivity,
  projectWorkerEvent,
} from "./application/ownerWorkerActivity.js";
import { OWNER_STREAM_CURSOR_RE, createWorkerStreams } from "./application/ownerWorkerStream.js";
import { readVerificationGateFact, readVerificationWaiterFact } from "./application/verificationGateView.js";
// 车道页的额度面：没配注册表时 /api/quota 的固定空应答（形状的唯一出处）。
import { EMPTY_QUOTA_BOARD } from "./application/quotaBoard.js";
import { SAFE_BUCKET_SLUG_RE } from "./projectBuckets.js";
// LAN 批（第 1A 批）：多网卡选址在 shared 平台层；口令/票据/会话在 application 层。
// 凭据（口令、票据、会话）全部只在进程内存里（createLanAuth），绝不落盘、不进
// 环境变量、不进 URL、不进任何记录或日志。
import { isValidLanIpv4, selectLanAddresses } from "./platform/lanAddress.js";
import {
  LAN_BODY_MAX_BYTES,
  LAN_COOKIE_NAME,
  createLanAuth,
} from "./application/dashboardLanAuth.js";

const LOOPBACK_HOST = "127.0.0.1";
const LAN_BIND_HOST = "0.0.0.0";
const PORT_MIN = 1024;
const PORT_MAX = 65535;
// Batch 140c: how often the Owner read model is refreshed (default), and the
// row cap of /api/workers (the response says truncated:true when exceeded).
const DEFAULT_REFRESH_INTERVAL_MS = 5000;
const WORKERS_ROWS_MAX = 500;
// LAN 批：网卡读数的缓存冷却期——Host 白名单未命中时至少隔这么久才再读一次系统
// 接口表（防高频 syscall DoS），命中时直接用缓存。
const LAN_ADDR_COOLDOWN_MS = 5000;
// LAN 批：局域网 SSE 的会话周期复核周期（会话过期/重启后旧会话 → 断流）。
const LAN_STREAM_RECHECK_MS = 5000;

// The complete configuration surface (145a + 145b + 272 + the quota board + LAN):
// the legacy-only knobs are gone. An unknown key must fail closed — a test or caller
// that still passes workspaceRoot / knownAgentIds / getOwnerRunsFn / getOwnerActivityFn /
// summaryCache / token / linkKeyFile cannot be silently ignored.
const CONFIG_KEYS = Object.freeze(new Set([
  "runDir", "env", "host", "port", "randomBytesFn", "nowFn", "loadAssetFn",
  "createReadModelFn", "createWorkerStreamsFn", "refreshIntervalMs", "quotaBoard",
  "lan", "lanHost", "networkInterfacesFn",
]));

/**
 * 145b：签发一个 N 字节的十六进制随机串（nonce 一类身份值；不承载凭据语义）。
 * fail-closed 纪律：不是 Buffer 或不足 N 字节抛错；注入源一次给多过 N 字节
 * （测试的 32 字节定源）取前 N 字节。
 */
function issueHex(randomBytesFn, bytes) {
  const rand = typeof randomBytesFn === "function" ? randomBytesFn : randomBytes;
  let raw;
  try {
    raw = rand(bytes);
  } catch {
    throw new Error("invalid random source");
  }
  if (!Buffer.isBuffer(raw) && !(raw instanceof Uint8Array)) throw new Error("invalid random source");
  const buffer = Buffer.from(raw);
  if (buffer.length < bytes) throw new Error("invalid random source");
  const out = buffer.subarray(0, bytes).toString("hex");
  if (out.length !== bytes * 2 || !/^[0-9a-f]+$/.test(out)) throw new Error("invalid random source");
  return out;
}

// Fixed safe response bodies. Never raw text, never user input, never path.
// `unavailable` (batch 144) is the 503 of the event stream: the service already holds its
// maximum number of streams.
const ERR = Object.freeze({
  unauthorized: { error: "unauthorized" },
  method_not_allowed: { error: "method_not_allowed" },
  not_found: { error: "not_found" },
  bad_request: { error: "bad_request" },
  unavailable: { error: "unavailable" },
  internal: { error: "internal" },
});

// Mandatory safe headers for EVERY response. No CORS opt-in (no ACAO / ACRM /
// ACAH). Strict same-origin CSP — the dashboard ships ONLY same-origin static
// assets (no inline scripts/styles, no remote assets, no fetch beyond /api/*).
// The single least-privilege exception is img-src data:, which permits the one
// inline data-image favicon so the browser never auto-requests /favicon.ico and
// never logs a CSP console error; no 'unsafe-inline'/'unsafe-eval' is granted.
const SAFE_HEADERS = Object.freeze({
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'self'; img-src 'self' data:; base-uri 'none'; object-src 'none'; frame-ancestors 'none'",
});

// Batch 144: the head of an event stream — the same safe headers, with the content type of
// server-sent events (never cached).
const STREAM_HEADERS = Object.freeze({ ...SAFE_HEADERS, "content-type": "text/event-stream" });

// Batch 143a (decision 0131 A3): the /v2 files — and only they — carry ONE more image source:
// img-src also allows blob:, because the side panel reads a delivered image with fetch, turns it
// into a blob URL for an <img> and revokes the URL when it is done. Nothing else
// is relaxed: same default-src, same base-uri / object-src / frame-ancestors, no script or style
// relaxation. Every JSON / image / redirect response keeps the policy above.
const V2_CSP = SAFE_HEADERS["content-security-policy"].replace("img-src 'self' data:", "img-src 'self' data: blob:");

// ===== Package D: the Owner read-only dashboard UI =====
//
// The server serves a CLOSED list of fixed static assets (the /v2 UI — 145a
// retired the legacy files).
// There is no second HTTP framework and no client-supplied path is ever read
// from disk: the request pathname is matched against a FIXED route→asset table
// whose bodies are preloaded ONCE at server creation. A request for any other
// path (including every traversal form, a case variant, an extra path level or
// an unlisted file name — the pathname is never used as a filesystem path)
// simply matches no key and falls through to the fixed 404.
//
// Batch 142 (decision 0131 A3): the Owner dashboard is served from "/v2" and
// "/v2/" (src/owner-dashboard/v2/index.html) plus one fixed route per module:
// src/owner-dashboard/v2/app.js, api.js, i18n.js, model.js, store.js, views.js,
// styles.css, activity.js, activityview.js, workers.js, detail.js, artifacts.js,
// workersview.js, sidebarview.js and markdown.js. "/v2/index.html" is NOT a route.
// 145a: "/" and "/index.html" are redirects to "/v2/" (LEGACY_REDIRECTS) and
// the legacy index.html / app.js / styles.css are no longer loaded or served.
// A /v2 file is served only when the RAW request path is clean (equal to the parsed
// pathname: no "." / ".." segments, no repeated slashes, no backslashes); see the handler.
//
// The assets are loaded relative to this module (src/owner-dashboard/), by the
// name written in `file` ("v2/app.js" is joined under that directory). The ONE
// exception is "v2/qr.js": its bytes live in src/platform/qr.js (the shared
// zero-dependency QR encoder — the same file the CLI renders with), so the
// default reader resolves it there. An injected loadAssetFn still sees the
// plain "v2/qr.js" name.
// Loading is EAGER and FAIL-CLOSED at createOwnerDashboardServer time: if any
// fixed asset is missing/unreadable the factory throws BEFORE any socket is
// issued or socket opened — a dashboard that cannot serve its own UI never
// starts. Tests may inject `loadAssetFn(name)` to avoid the disk.
const STATIC_DIR = fileURLToPath(new URL("./owner-dashboard/", import.meta.url));
const QR_ASSET_FILE = "v2/qr.js";
const QR_ASSET_PATH = fileURLToPath(new URL("./platform/qr.js", import.meta.url));
const HTML = "text/html; charset=utf-8";
const CSS = "text/css; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const STATIC_ASSETS = Object.freeze([
  { route: "/v2", file: "v2/index.html", type: HTML },
  { route: "/v2/", file: "v2/index.html", type: HTML },
  { route: "/v2/styles.css", file: "v2/styles.css", type: CSS },
  { route: "/v2/activity.js", file: "v2/activity.js", type: JS },
  { route: "/v2/activityview.js", file: "v2/activityview.js", type: JS },
  { route: "/v2/app.js", file: "v2/app.js", type: JS },
  { route: "/v2/api.js", file: "v2/api.js", type: JS },
  { route: "/v2/artifacts.js", file: "v2/artifacts.js", type: JS },
  { route: "/v2/brands.js", file: "v2/brands.js", type: JS },
  { route: "/v2/detail.js", file: "v2/detail.js", type: JS },
  { route: "/v2/i18n.js", file: "v2/i18n.js", type: JS },
  { route: "/v2/markdown.js", file: "v2/markdown.js", type: JS },
  { route: "/v2/model.js", file: "v2/model.js", type: JS },
  // 二维码批：/v2/qr.js 的字节来自 src/platform/qr.js（见 loadStaticAssets 的唯一例外）——
  // 页面的 SVG 码点与 CLI 的终端码共用同一份零依赖编码器（asset 不能 import shared 层，
  // 服务端在读文件这一步完成拼接；注入 loadAssetFn 的测试照旧按 "v2/qr.js" 取）。
  { route: "/v2/qr.js", file: "v2/qr.js", type: JS },
  { route: "/v2/sidebarview.js", file: "v2/sidebarview.js", type: JS },
  { route: "/v2/store.js", file: "v2/store.js", type: JS },
  { route: "/v2/views.js", file: "v2/views.js", type: JS },
  { route: "/v2/workers.js", file: "v2/workers.js", type: JS },
  { route: "/v2/workersview.js", file: "v2/workersview.js", type: JS },
]);

// Batch 145a: the retired legacy entry. Both paths answer 302 to the one page.
// The body is empty and no credential is ever written.
const LEGACY_REDIRECTS = Object.freeze(new Map([["/", "/v2/"], ["/index.html", "/v2/"]]));
// The addresses a person types. Reached as localhost they redirect to the 127.0.0.1 page (see the handler).
const PAGE_ENTRIES = Object.freeze(new Set([...LEGACY_REDIRECTS.keys(), "/v2", "/v2/"]));

// Preload the fixed assets into an immutable route→{body,type} map. The
// bodies are Buffers (exact bytes served verbatim; content-length is the byte
// length). A fixed map keyed by the EXACT pathname makes traversal impossible:
// "/../x", "/%2e", "/foo" match no key → 404, and no client input reaches fs.
function loadStaticAssets(loadAssetFn) {
  const read = typeof loadAssetFn === "function"
    ? loadAssetFn
    : (name) => readFileSync(name === QR_ASSET_FILE ? QR_ASSET_PATH : join(STATIC_DIR, name));
  const map = new Map();
  for (const a of STATIC_ASSETS) {
    // Skip re-reading a file already loaded under another route (e.g. "/v2" and
    // "/v2/" share v2/index.html) — same bytes, one read.
    let body = null;
    for (const existing of map.values()) {
      if (existing.file === a.file) { body = existing.body; break; }
    }
    if (body === null) body = Buffer.from(read(a.file));
    if (!Buffer.isBuffer(body)) body = Buffer.from(body);
    map.set(a.route, { file: a.file, type: a.type, body });
  }
  return map;
}

// Strict query parse failures throw this sentinel; the handler maps it to 400.
class BadRequest extends Error {}

function sendJson(res, status, payload, extra) {
  const body = JSON.stringify(payload);
  for (const [k, v] of Object.entries(SAFE_HEADERS)) res.setHeader(k, v);
  res.setHeader("content-length", Buffer.byteLength(body));
  if (extra) for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.writeHead(status);
  res.end(body);
}

// Serve a preloaded fixed asset. Same strict safe headers as JSON (no-store /
// nosniff / no-referrer / strict CSP); only the content-type is overridden to
// the asset's real media type (required under nosniff). The body is the exact
// preloaded Buffer — no disk read, no client path, no reflection.
function sendAsset(res, asset) {
  for (const [k, v] of Object.entries(SAFE_HEADERS)) res.setHeader(k, v);
  if (asset.file.startsWith("v2/")) res.setHeader("content-security-policy", V2_CSP);
  res.setHeader("content-type", asset.type);
  res.setHeader("content-length", asset.body.length);
  res.writeHead(200);
  res.end(asset.body);
}

// Batch 145a: the retired legacy entry → the one page. Same safe headers, an
// empty body, never a credential.
function sendRedirect(res, location) {
  for (const [k, v] of Object.entries(SAFE_HEADERS)) res.setHeader(k, v);
  res.setHeader("location", location);
  res.setHeader("content-length", 0);
  res.writeHead(302);
  res.end();
}

/**
 * 272 + LAN 批：对每条路由最先运行的请求级守卫。返回 true 表示请求可以继续。
 *
 * lan: false（缺省，fail-closed 的既有口径）：
 *   1. Host 必须恰好是 127.0.0.1:<本服务应答的端口>（DNS 重绑定请求带攻击者的
 *      域名，在这里被拒 401）；
 *   2. 请求带 socket 与 remoteAddress 时仍要求回环（真 socket 的核验；旧测试的
 *      无 socket 假 req 保持既有行为）；
 *   3. 数据路由上 Sec-Fetch-Site 存在时必须 same-origin。
 *
 * lan: true（局域网双开）拆成两条明确的路径：
 *   1. 本机路径：Host === "127.0.0.1:<port>" → 必须 socket 级真本机核验
 *      （remoteAddress 与 localAddress 归一化后都是回环；缺 socket/缺地址一律 401，
 *      防止非回环客户端伪造 Host: 127.0.0.1:<port> 骗到本机免密、/health 或 /api/lan）；
 *   2. 局域网路径（其余 Host）：必须存在合法 req.socket 与非空 remoteAddress（缺了仍
 *      fail-closed 401——这是唯一"这条连接确实来自某台主机"的凭证），Host 必须是
 *      "<局域网 IPv4>:<port>"——端口段精确字符串等于 String(port)（拒绝 08080 一类
 *      前导零写法），IPv4 命中本机当前网卡集合（5 秒 TTL 快照）或显式配置的 lanHost；
 *      一切域名（hostname）与其他写法 → 401。局域网路径不要求 socket 回环（它本来就
 *      不是回环——这正是真实局域网手机/主机连入的唯一通道）。
 *   数据路由上 Sec-Fetch-Site 存在时必须 same-origin。局域网 API 的 Cookie 会话门在
 *   路由层（本机免密、非本机要票），见 guardLanApi。
 */
function guardRequest(ctx, req, res, dataRoute) {
  const port = ctx.effectivePort();
  if (ctx.lan !== true) {
    if (port === null || req.headers.host !== `127.0.0.1:${port}`) {
      sendJson(res, 401, ERR.unauthorized);
      return false;
    }
    if (socketLoopbackVerdict(req, false) === false) {
      sendJson(res, 401, ERR.unauthorized);
      return false;
    }
  } else {
    if (port === null) {
      sendJson(res, 401, ERR.unauthorized);
      return false;
    }
    const host = req.headers.host;
    if (host === `127.0.0.1:${port}`) {
      // 本机路径：只有 socket 两端都是回环才免密（非回环伪造本机 Host 在这里被拒）。
      if (socketLoopbackVerdict(req, true) !== true) {
        sendJson(res, 401, ERR.unauthorized);
        return false;
      }
    } else {
      // 局域网路径：先要"这条连接真的来自某台主机"，再看 Host 白名单。
      if (!hasRemoteSocket(req)) {
        sendJson(res, 401, ERR.unauthorized); // 缺 socket/缺地址：fail-closed
        return false;
      }
      const match = LAN_HOST_RE.exec(typeof host === "string" ? host : "");
      if (match === null || match[2] !== String(port) || !ctx.lanSetHas(match[1])) {
        sendJson(res, 401, ERR.unauthorized); // 域名、前导零端口、错端口、不在网卡集合上的地址
        return false;
      }
    }
  }
  if (dataRoute) {
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") {
      sendJson(res, 401, ERR.unauthorized);
      return false;
    }
  }
  return true;
}

// 局域网 Host 白名单的形状：<IPv4>:<port>——一切域名在这里就拒掉。
const LAN_HOST_RE = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d+)$/;

/** "这条连接确实来自某台主机"的最低凭证：合法 socket + 非空 remoteAddress。 */
function hasRemoteSocket(req) {
  const socket = req.socket;
  if (socket === null || typeof socket !== "object") return false;
  return typeof socket.remoteAddress === "string" && socket.remoteAddress.length > 0;
}

/** "IPv4-mapped IPv6" 归一化：去 ::ffff: 前缀；不是字符串给 null。 */
const normalizeRemoteIp = (value) => (typeof value === "string" ? value.replace(/^::ffff:/i, "") : null);
const isLoopbackIp = (ip) => ip === "127.0.0.1" || ip === "::1";

/**
 * socket 级回环核验：
 *   - 无 socket / 缺地址 → null（"核验不了"；lan:true 按非本机处理，lan:false 放行
 *     既有行为——旧测试的假 req 没有 socket）；
 *   - remoteAddress 不是回环 → false；
 *   - requireLocal 为真（lan:true）时 localAddress 也必须是回环 → 其余 true。
 */
function socketLoopbackVerdict(req, requireLocal) {
  const socket = req.socket;
  if (socket === null || typeof socket !== "object") return null;
  const remote = normalizeRemoteIp(socket.remoteAddress);
  if (remote === null || !isLoopbackIp(remote)) return false;
  if (requireLocal) {
    const local = normalizeRemoteIp(socket.localAddress);
    if (local === null || !isLoopbackIp(local)) return false;
  }
  return true;
}

/** 真本机请求（lan:true）：socket 两端回环且 Host 是 127.0.0.1:<port>。 */
function isLocalRequest(ctx, req) {
  const port = ctx.effectivePort();
  if (port === null) return false;
  if (req.headers.host !== `127.0.0.1:${port}`) return false;
  if (ctx.lan !== true) return true; // lan:false 的 Host 守卫已在 guardRequest 完成
  return socketLoopbackVerdict(req, true) === true;
}

/**
 * 从 Cookie 头里取 wao_dash_sid 的值（形状校验交给 validateSession）。扫描全部段，
 * 同名 Cookie 出现多次一律 null（fail-closed——拒绝任何含糊的解析顺序依赖）。
 */
function lanCookieTokenOf(req) {
  const header = req.headers.cookie;
  if (typeof header !== "string") return null;
  let found = null;
  let hits = 0;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() !== LAN_COOKIE_NAME) continue;
    hits += 1;
    found = part.slice(eq + 1).trim();
  }
  return hits === 1 ? found : null;
}

/**
 * 局域网 API 门（全部只读数据/图片/SSE 路由共用）：真本机照旧免密；非本机必须带
 * 有效 wao_dash_sid 会话 Cookie，否则固定 401（绝不泄露口令或票据的存在性）。
 * Sec-Fetch-Site 已由 guardRequest 核验。
 */
function guardLanApi(ctx, req, res, isLocal) {
  if (ctx.lan !== true || isLocal) return true;
  return ctx.lanAuth.validateSession(lanCookieTokenOf(req)) ? true : (sendJson(res, 401, ERR.unauthorized), false);
}

/**
 * LAN 批：读 /api/auth 的请求体（有界 + 有时限制）。累计字节一超过 limit 就**立刻**
 * cleanup 并 resolve null（绝不等慢速/chunked 流的 end——那会让恶意客户端用慢速流把
 * handler 挂住）；读取全程另有 5 秒硬超时（unref 定时器），aborted/close/error 同样
 * 立即收口。超限后的响应带 connection: close（见 serveLanAuth），未读完的正文由
 * Node 在响应结束后断开连接，不再消费。
 */
function readBoundedBody(req, limit, timeoutMs = 5000) {
  return new Promise((resolveBody) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("aborted", onAbort);
      req.off("close", onAbort);
      req.off("error", onAbort);
      if (timer !== null) clearTimeout(timer);
    };
    const settle = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveBody(value);
    };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > limit) {
        settle(null); // 超限：立刻收口，不再等流
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => settle(size > limit ? null : Buffer.concat(chunks));
    const onAbort = () => settle(null);
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("aborted", onAbort);
    req.on("close", onAbort);
    req.on("error", onAbort);
    timer = setTimeout(() => settle(null), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
  });
}

/**
 * LAN 批：POST /api/auth（仅 lan: true 且原始路径恰为 /api/auth 时存在）。
 * Content-Type 必须是 application/json（允许带 ; charset=utf-8）；闭集 JSON
 * {"passcode": "…"} 或 {"ticket": "…"}（二选一）；口令错、票据过期/重放、限流都统一
 * 401（不区分原因）；成功 200 {ok:true} + Set-Cookie 会话。按归一化客户端 IP 限流。
 * Content-Type 不合法或正文超限/超时给固定 400 并附 connection: close（未读完的
 * 正文不再消费，响应结束后由 Node 断开连接——绝不挂起）。
 */
const LAN_AUTH_CONTENT_TYPE_RE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;

async function serveLanAuth(ctx, req, res) {
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string" || !LAN_AUTH_CONTENT_TYPE_RE.test(contentType.trim())) {
    return sendJson(res, 400, ERR.bad_request, { connection: "close" });
  }
  const raw = await readBoundedBody(req, LAN_BODY_MAX_BYTES);
  if (raw === null) return sendJson(res, 400, ERR.bad_request, { connection: "close" });
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return sendJson(res, 400, ERR.bad_request);
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return sendJson(res, 400, ERR.bad_request);
  const keys = Object.keys(parsed);
  if (keys.length !== 1) return sendJson(res, 400, ERR.bad_request);
  const [field] = keys;
  if (field !== "passcode" && field !== "ticket") return sendJson(res, 400, ERR.bad_request);
  const value = parsed[field];
  if (typeof value !== "string") return sendJson(res, 400, ERR.bad_request);
  const ip = normalizeRemoteIp(req.socket?.remoteAddress);
  if (ip === null) return sendJson(res, 401, ERR.unauthorized);
  if (ctx.lanAuth.isLimited(ip)) {
    const retry = ctx.lanAuth.retryAfterSeconds(ip);
    return sendJson(res, 429, { error: "too_many_requests" }, { "retry-after": String(retry) });
  }
  const ok = field === "passcode" ? ctx.lanAuth.validatePasscode(value) : ctx.lanAuth.consumeTicket(value);
  if (!ok) {
    ctx.lanAuth.registerFailure(ip);
    return sendJson(res, 401, ERR.unauthorized);
  }
  ctx.lanAuth.clearFailures(ip);
  let session;
  try {
    session = ctx.lanAuth.issueSession();
  } catch {
    return sendJson(res, 500, ERR.internal); // 随机源坏了：固定 500，绝不下发弱凭据
  }
  return sendJson(res, 200, { ok: true }, { "set-cookie": ctx.lanAuth.sessionCookie(session.token) });
}

// Reject unknown keys AND repeated keys (strict, no reflection).
function assertStrictKeys(sp, allowed) {
  const seen = new Set();
  for (const key of sp.keys()) {
    if (!allowed.has(key)) throw new BadRequest();
    if (seen.has(key)) throw new BadRequest();
    seen.add(key);
  }
}

// ===== Batch 140c: Overview / Workers / Attention — DTO whitelists =====
//
// The snapshot is already path-free (ownerReadModel), but the DTOs still pick
// fields explicitly: only own properties under the listed keys are copied, so a
// field that is not on the page's list can never reach the wire — not even by
// accident, and not from a hostile extra key on the in-memory object.
const COUNT_KEYS = Object.freeze(["running", "starting", "verifying", "deliveryUnobservable"]);
const ITEM_KEYS = Object.freeze([
  "id", "kind", "state", "runIds", "projectSlugs", "since", "resolvedAt", "resolution", "evidence",
  "laneKey", "capacityCode", "followUp", "failure",
  // 142 修正一：交付类事项的当前交付提交；会审事项的全部席位运行（牵涉的 worker）。
  "commit", "seatRunIds",
  // 142 修正二：failed 事项的后续运行（只给 runId 与当前 state）。
  "followUpRuns",
  // 238：主控是否已经在处理（null = 真在等），见 ownerAttention 的"主控在处理"。
  "handling",
  // 331b：worker 提问事项的闭集 kind（其余种类没有这个键）。
  "questionKind",
]);
const HANDLING_KEYS = Object.freeze(["kind", "evidence"]);
const FOLLOW_UP_RUN_KEYS = Object.freeze(["runId", "state"]);
const CONSULT_KEYS = Object.freeze(["groupId", "seatsIn", "seatsTotal", "finished", "q1"]);
const EVIDENCE_KEYS = Object.freeze(["runId", "at", "seq"]);
const FAILURE_KEYS = Object.freeze(["category", "code"]);
const CAPACITY_KEYS = Object.freeze(["kind", "state", "observedAt"]);

function pick(source, keys) {
  const out = {};
  if (source === null || typeof source !== "object") return out;
  for (const key of keys) if (Object.hasOwn(source, key)) out[key] = source[key];
  return out;
}

// NOTE: no key-list array may contain a "status" element — the git-optional-locks
// guard (gitOptionalLocksGuard.test.js) reads ANY such array literal as a git
// status argument array. The whitelists that involve a status field are therefore
// written as explicit object fields below (same shape as ownerReadModel.projectDelivery).
const failureDto = (failure) => (failure === null || failure === undefined ? null : pick(failure, FAILURE_KEYS));
/** Running rate map per basis (`{ decode, step }`), or null for finished / unavailable runs. */
function tokensPerSecDto(run) {
  if (run.terminal === true || run.tokensPerSec === null || typeof run.tokensPerSec !== "object") return null;
  const out = {};
  for (const basis of OWNER_SPEED_BASES) {
    const v = run.tokensPerSec[basis];
    out[basis] = typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  }
  return out;
}
/** A `{ status }` projection; a missing fact stays null (never an empty object). */
const statusDto = (fact) => (fact === null || fact === undefined ? null : { status: fact.status });
const settlementDto = (settlement) => (settlement === null || settlement === undefined
  ? null
  : { status: settlement.status, reason: settlement.reason });

/** Counts of one scope (global or one project): the same field set for both. */
function countsDto(counts) {
  const out = pick(counts, COUNT_KEYS);
  out.liveness = pick(counts.liveness, OWNER_LIVENESS_VALUES);
  out.decide = pick(counts.decide, ["open", "unknown"]);
  out.anomalies = pick(counts.anomalies, ["open", "unknown"]);
  return out;
}

function itemDto(item) {
  const out = pick(item, ITEM_KEYS);
  if (out.failure !== undefined) out.failure = failureDto(item.failure);
  if (out.evidence !== undefined) out.evidence = item.evidence.map((entry) => pick(entry, EVIDENCE_KEYS));
  if (out.seatRunIds !== undefined) out.seatRunIds = [...item.seatRunIds];
  if (out.followUpRuns !== undefined) out.followUpRuns = item.followUpRuns.map((entry) => pick(entry, FOLLOW_UP_RUN_KEYS));
  if (out.handling !== undefined) {
    out.handling = item.handling === null || item.handling === undefined ? null : pick(item.handling, HANDLING_KEYS);
  }
  return out;
}

// 第 270 批：未收尾清单的一件（openFailuresOf 的输出形状；sinceMs 是这件最早一次失败的时刻，
// 读不出为 null）。看板只用 runIds（历史页的"未收尾"筛选），其余字段如实透传给页面。
const OPEN_FAILURE_KEYS = Object.freeze(["projectSlug", "taskKey", "runIds", "latestRunId", "sinceMs", "kind", "next"]);

function openFailureDto(item) {
  const out = pick(item, OPEN_FAILURE_KEYS);
  if (out.runIds !== undefined) out.runIds = [...item.runIds];
  return out;
}

/** 第 331b 批：worker 停手提问事实的 DTO 白名单（没有就是 null）。 */
function workerQuestionDto(question) {
  if (question === null || question === undefined || typeof question !== "object") return null;
  const textOf = (value) => (typeof value === "string" && value.length > 0 ? value : null);
  return {
    kind: textOf(question.kind),
    answeredByRunId: textOf(question.answeredByRunId),
    answeredAt: textOf(question.answeredAt),
  };
}

/**
 * One /api/workers row. `round` is the continuation round of the run (continuationRound, the same
 * count the detail's delivery axis shows): a list card marks a continuation by it. A review seat's row
 * carries its review's round instead (selectOwnerWorkers' reviewRound). Numbers only.
 *
 * No parent / root run ids and no paths, with one deliberate exception: `taskKey`, the row's
 * "which task is this" grouping key (a lineage root run id, the reviewed run's key for a delivery-review
 * seat, or `consult:<groupId>` for a plan-consult seat). The page needs it to fold continuation rounds
 * and review seats into one row, so it has to cross the wire; it is an opaque string the page only
 * compares for equality — it never shows or parses it. `reviewOf` is the run id a delivery-review seat
 * reviewed (null otherwise), the same id the detail's consult axis already carries.
 */
function workerRowDto(row, round) {
  const run = row.run;
  const delivery = run.delivery;
  return {
    runId: run.runId,
    project: run.project === null || run.project === undefined ? null : pick(run.project, ["slug", "name"]),
    title: row.title,
    subtitle: row.subtitle,
    taskType: run.taskType,
    laneKey: row.laneKey,
    roleId: run.roleId,
    state: run.state,
    liveness: run.liveness,
    stage: run.stage,
    startedAt: run.startedAt,
    terminalAt: run.terminalAt,
    lastEffectAt: run.lastEffectAt,
    quietSince: run.quietSince,
    // Delivery summary only: the current delivery commit (the snapshot's bound fact, canonical id or
    // null; the page shortens it and searches it) and how many files it changed (a count, never a path),
    // no settle time, no reverify chain. `landed` (batch 238) says the delivery commit is already on the
    // default branch while nobody recorded the decision — the History row's "Landed · not recorded";
    // null = not observable (no repo, no default branch, no commit), never read as "not landed".
    // `awaitingDecision` (batch 262) is the delivery axis's own answer (ownerWorkerDetail.awaitingDecision,
    // the detail page's field): true / false / null, with a closed lineage ending the wait. The page's
    // "not taken yet" reads this one fact and never re-derives it from acceptance + settlement.
    delivery: delivery === null || delivery === undefined ? null : {
      commit: typeof delivery.commit === "string" && isCanonicalCommitId(delivery.commit) ? delivery.commit : null,
      changedCount: Number.isInteger(delivery.changedCount) && delivery.changedCount >= 0 ? delivery.changedCount : null,
      settlement: settlementDto(delivery.settlement),
      verification: statusDto(delivery.verification),
      acceptance: statusDto(delivery.acceptance),
      awaitingDecision: awaitingDecision(run),
      branchPresent: delivery.branchPresent,
      landed: delivery.branches === null || delivery.branches === undefined ? null : delivery.branches.landed === true,
      // 第 255 批：交付验证正卡在同机测试闸后面（读模型的机器观测；没观测到就是 false，
      // 页面只在 true 时说"验证排队中"）。续修 2：verificationPending 是纯转录事实
      // （验证/复验还没有结果、没裁决），证据不足时页面说"验证待结果"。
      verificationQueued: delivery.verificationQueued === true,
      verificationPending: delivery.verificationPending === true,
    },
    round: { number: round.number, complete: round.complete },
    failure: failureDto(run.failure),
    // 第 331b 批：worker 停手提问的终态事实（其余运行 null）：kind 与答复它的续修子运行。
    workerQuestion: workerQuestionDto(run.workerQuestion),
    tokensPerSec: tokensPerSecDto(run),
    attentionIds: [...row.attentionIds],
    // 第 255 批：被后续轮取代 / 判不出是否被取代——只给布尔（行上不带取代者的运行 id）。
    // 两件事详情页早就有；列表要能说同一句话，所以它们得过白名单。
    superseded: run.superseded === true,
    supersessionUndeterminable: run.supersessionUndeterminable === true,
    // 会审席位所在组的摘要（几席已到 / 总席数）与本席已给出的结论 q1（闭集，没答复为 null）；不是会审席位就是 null。
    consult: row.consult === null || row.consult === undefined ? null : pick(row.consult, CONSULT_KEYS),
    taskKey: row.taskKey,
    reviewOf: row.reviewOf,
  };
}

// The read-model routes: the closed set of query keys each accepts
// (empty = no parameters) and the DTO built from one publication. Every payload
// receives { pub, project, status, runsById, nonce }: pub is the publication, project
// the parsed slug filter (null = all projects), status the common { status,
// generatedAt, staleSince? } fields, nonce this server instance's identity.
const READ_MODEL_ROUTES = new Map([
  ["/api/overview", {
    keys: [],
    payload: ({ pub, status, nonce }) => {
      const projectFacts = new Map(pub.snapshot.projects.map((p) => [p.slug, p]));
      // 第 270 批：每个项目的未收尾件数（同一份清单按项目数；全景"N 件未收尾"的数是服务端给的）。
      const unresolvedByProject = new Map();
      for (const item of pub.openFailures) {
        if (item.projectSlug === null || item.kind === "question") continue; // 331b：提问不是失败
        unresolvedByProject.set(item.projectSlug, (unresolvedByProject.get(item.projectSlug) ?? 0) + 1);
      }
      return {
        ...status,
        // Which server instance answers: a page that sees it change reloads itself (a restart may bring new code).
        instance: nonce,
        counts: countsDto(pub.attention.counts),
        // One row per counted project (deriveOwnerAttention seeds every snapshot project).
        projects: pub.attention.counts.projects.map((entry) => {
          const facts = projectFacts.get(entry.slug);
          return {
            slug: entry.slug,
            name: facts?.name ?? null,
            repo: facts?.repo ?? "unknown",
            // repo 与观测时刻要一起读：才分得清"从没观测过"（null）与"上次观测失败"。
            branchesObservedAt: facts?.branchesObservedAt ?? null,
            consultRecords: facts?.consultRecords ?? "unknown",
            counts: countsDto(entry),
            // 第 270 批：这个项目未收尾的失败件数（件事，不是运行数）；0 也在（页面据此不显示）。
            unresolvedCount: unresolvedByProject.get(entry.slug) ?? 0,
          };
        }),
        lanes: ownerLanes(pub.snapshot, pub.attention).map((lane) => ({
          laneKey: lane.laneKey,
          running: lane.running,
          capacity: lane.capacity === null ? null : pick(lane.capacity, CAPACITY_KEYS),
        })),
      };
    },
  }],
  ["/api/workers", {
    keys: ["project"],
    payload: ({ pub, project, status, runsById }) => {
      const rows = selectOwnerWorkers(pub.snapshot, pub.attention, { now: pub.now, project });
      // 第 242a 批第 2 轮（sol 可选 2）：过期未处理的运行在行数上限之前先留住——它们本来
      // 在默认顺序里（按 startedAt 倒序）最老，500 行帽会先把它们截掉，历史页的
      // "过期未处理"筛选就永远找不到。先挑出这些行占位，再用其余行按原顺序补满，最后
      // 恢复原顺序（未超帽时零变化）。
      const expiredRunIds = new Set();
      for (const item of Array.isArray(pub.attention.expired) ? pub.attention.expired : []) {
        if (project !== null && !item.projectSlugs.includes(project)) continue;
        for (const runId of item.runIds) expiredRunIds.add(runId);
      }
      let listed = rows;
      if (rows.length > WORKERS_ROWS_MAX && expiredRunIds.size > 0) {
        const preserved = rows.filter((row) => expiredRunIds.has(row.run.runId))
          .slice(0, WORKERS_ROWS_MAX);
        const keep = new Set(preserved);
        for (const row of rows) {
          if (preserved.length >= WORKERS_ROWS_MAX) break;
          if (keep.has(row)) continue;
          preserved.push(row);
          keep.add(row);
        }
        listed = rows.filter((row) => keep.has(row));
      }
      return {
        ...status,
        truncated: rows.length > WORKERS_ROWS_MAX,
        workers: listed.slice(0, WORKERS_ROWS_MAX).map((row) => workerRowDto(row, row.reviewRound ?? continuationRound(row.run, runsById))),
      };
    },
  }],
  ["/api/attention", {
    keys: ["project"],
    payload: ({ pub, project, status }) => {
      // 事项带 projectSlugs（可跨项目）：/api/attention?project=X 只返回含 X 的事项。
      const inProject = (item) => project === null || item.projectSlugs.includes(project);
      return {
        ...status,
        decide: pub.attention.decide.filter(inProject).map(itemDto),
        anomalies: pub.attention.anomalies.filter(inProject).map(itemDto),
        resolved: pub.attention.resolved.filter(inProject).map(itemDto),
        // 第 242a 批：过了 24 小时窗口、仍未了结的 failed 事项——历史页标"未收尾"，
        // 不进上面两栏（"等主控处理"照旧只列窗口内的）。
        expired: (Array.isArray(pub.attention.expired) ? pub.attention.expired : []).filter(inProject).map(itemDto),
        // 第 270 批：未收尾清单（含 24 小时内的失败；按"一件事"归并）。历史页的
        // status=expired 筛选与全景的项目件数都读这一份，不再各算一遍。
        openFailures: (pub.openFailures ?? [])
          .filter((item) => project === null || item.projectSlug === project)
          .map(openFailureDto),
      };
    },
  }],
  // 历史页的时段统计：同一份发布，全站口径（counts/usage/subscriptions 由 ownerPeriod
  // 一次算好，页面不再从 24 小时的行列表自己数）。days 只认 1/7/30，不给等于 1。
  ["/api/period", {
    keys: ["days"],
    parse: parsePeriodQuery,
    // Peek only: a statistics request must never start a read of the providers' quotas.
    payload: ({ pub, status, days, quotaBoard }) => ({
      ...status,
      ...ownerPeriod({ snapshot: pub.snapshot, now: pub.now, days, subscriptions: quotaBoard?.peek?.().subscriptions }),
    }),
  }],
]);

// days 的取值闭集以 ownerPeriod 的 PERIOD_DAYS 为唯一来源；线上形状只收规范的
// 十进制串（"1"/"7"/"30"），不给 days 等于 1。
const PERIOD_DAYS_RAW = new Set(PERIOD_DAYS.map(String));

/** GET /api/period?days=1|7|30：`days` 是唯一的键；缺省 1，别的写法都 400。 */
function parsePeriodQuery(sp) {
  const raw = sp.get("days");
  if (raw === null) return 1;
  if (!PERIOD_DAYS_RAW.has(raw)) throw new BadRequest();
  return Number(raw);
}

// Serve one read-model route: strict query keys (+ slug shape) → loading → the current publication.
// The request-level guard already ran in the handler, before any route was chosen.
// /api/period additionally carries its own `parse` (the days value) and reads the injected
// quota board through the payload args.
function serveReadModelRoute(ctx, res, sp, route) {
  let project = null;
  let days = 1;
  try {
    assertStrictKeys(sp, new Set(route.keys));
    if (route.parse !== undefined) days = route.parse(sp);
    if (sp.has("project")) {
      const raw = sp.get("project");
      if (!SAFE_BUCKET_SLUG_RE.test(raw)) throw new BadRequest();
      project = raw;
    }
  } catch (e) {
    if (!(e instanceof BadRequest)) return sendJson(res, 500, ERR.internal);
    return sendJson(res, 400, ERR.bad_request);
  }
  const pub = ctx.published();
  // Never published: "loading" (first round still running / not started) or "unavailable"
  // (never published and the latest round failed) — 200, no data, never "0 runs".
  if (pub === null) return sendJson(res, 200, ctx.status());
  try {
    return sendJson(res, 200, route.payload({
      pub, project, status: ctx.status(), runsById: ctx.runsById(pub), nonce: ctx.nonce,
      days, quotaBoard: ctx.quotaBoard,
    }));
  } catch {
    return sendJson(res, 500, ERR.internal);
  }
}

// ===== Batch 141a: /api/worker and /api/artifact =====

// fileIndex: canonical decimal digits only (no sign, no leading zeros, ≤ 7 digits).
const FILE_INDEX_RE = /^(0|[1-9][0-9]{0,6})$/;

function parseWorkerQuery(sp) {
  assertStrictKeys(sp, new Set(["runId"]));
  const runId = sp.get("runId");
  if (!isValidRunId(runId)) throw new BadRequest();
  return { runId };
}

function parseArtifactQuery(sp) {
  // 产出清单里的一张图：`output` 是 WAO 起的文件名，只与 runId 搭配（只服务图片）。
  if (sp.has("output")) {
    assertStrictKeys(sp, new Set(["runId", "output"]));
    const runId = sp.get("runId");
    const output = sp.get("output");
    if (!isValidRunId(runId) || !isRunOutputName(output)) throw new BadRequest();
    return { runId, output };
  }
  assertStrictKeys(sp, new Set(["runId", "commit", "fileIndex"]));
  const runId = sp.get("runId");
  const commit = sp.get("commit");
  const rawIndex = sp.get("fileIndex");
  if (!isValidRunId(runId) || !isCanonicalCommitId(commit) || rawIndex === null || !FILE_INDEX_RE.test(rawIndex)) {
    throw new BadRequest();
  }
  return { runId, commit, fileIndex: Number(rawIndex) };
}

/**
 * The run's snapshot row + its transcript events as read just now — or null when
 * the run is not usable: not in the published snapshot, not "ok", or the read
 * model's resolveRun / read says no (unreadable, conflicting copies, not in this
 * run directory). Nothing about WHY crosses the boundary.
 */
async function loadWorkerSource(ctx, pub, runId, { withIdentity = false } = {}) {
  const model = ctx.readModel;
  const run = ctx.runsById(pub).get(runId);
  // The full-text route also needs the transcript's identity (content hash) for its cache key; a read
  // model without readRunTranscript simply gives no identity (the route then does not cache).
  if (withIdentity && typeof model?.readRunTranscript === "function") {
    if (run === undefined || run.availability !== "ok") return null;
    const transcript = await model.readRunTranscript(runId);
    return transcript === null ? null : { run, events: transcript.events, identity: transcript.identity };
  }
  if (typeof model?.readRunEvents !== "function") return null;
  if (run === undefined || run.availability !== "ok") return null;
  const events = await model.readRunEvents(runId);
  return events === null ? null : { run, events, identity: null };
}

/** The project's repository root, held server-side only (never in a response). */
function repoRootOf(ctx, run) {
  const slug = run.project?.slug;
  return typeof slug === "string" && typeof ctx.readModel?.projectRepoRoot === "function"
    ? ctx.readModel.projectRepoRoot(slug)
    : null;
}

/** Shared prologue of the worker routes: closed query. Returns the query, or null once it has answered. */
function parseOrAnswer(sp, res, parse) {
  try {
    return parse(sp);
  } catch (e) {
    sendJson(res, e instanceof BadRequest ? 400 : 500, e instanceof BadRequest ? ERR.bad_request : ERR.internal);
    return null;
  }
}

async function serveWorker(ctx, res, sp) {
  const query = parseOrAnswer(sp, res, parseWorkerQuery);
  if (query === null) return;
  const pub = ctx.published();
  // Never published: same loading / unavailable answer as the read-model routes.
  if (pub === null) return sendJson(res, 200, ctx.status());
  try {
    const source = await loadWorkerSource(ctx, pub, query.runId);
    if (source === null) return sendJson(res, 404, ERR.not_found);
    const detail = await projectWorkerDetail({
      run: source.run,
      snapshot: pub.snapshot,
      runsById: ctx.runsById(pub),
      events: source.events,
      now: pub.now, // the SAME now the publication was built with
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
      repoRoot: repoRootOf(ctx, source.run),
      proveDelivery: ctx.proveDelivery,
      // 第 239 批：谱系里祖先运行的提示只走同一个读模型入口（resolveRun + 请求当刻副本复核），
      // 不另开读文件的路径；读模型不提供时就不读祖先，brief.complete 如实为 false。
      readRunEvents: typeof ctx.readModel?.readRunEvents === "function" ? (runId) => ctx.readModel.readRunEvents(runId) : null,
    });
    return sendJson(res, 200, { ...ctx.status(), ...detail });
  } catch {
    return sendJson(res, 500, ERR.internal);
  }
}

// ===== Batch 141c: /api/worker/activity and /api/worker/event =====

// Canonical decimal digits only (no sign, no leading zeros, bounded length). The nine-digit bound is
// OWNER_SEQ_MAX (999999999) — the same bound the projection applies to the event numbers in a
// transcript, so a list never hands out an afterSeq / beforeSeq this route would reject.
const SEQ_RE = /^[1-9][0-9]{0,8}$/; // an event number: 1 .. OWNER_SEQ_MAX
const BEFORE_SEQ_RE = /^(0|[1-9][0-9]{0,8})$/; // 0 is allowed: "before everything" is an empty page
const LIMIT_RE = /^[1-9][0-9]{0,2}$/; // then bounded by OWNER_ACTIVITY_LIMIT_MAX
const PAGE_RE = /^[1-9][0-9]{0,5}$/; // 1-based page number

function parseWorkerActivityQuery(sp) {
  assertStrictKeys(sp, new Set(["runId", "afterSeq", "beforeSeq", "limit", "filter"]));
  const runId = sp.get("runId");
  if (!isValidRunId(runId)) throw new BadRequest();
  const query = { runId };
  if (sp.has("afterSeq")) {
    const raw = sp.get("afterSeq");
    if (!BEFORE_SEQ_RE.test(raw) || Number(raw) > OWNER_SEQ_MAX) throw new BadRequest();
    query.afterSeq = Number(raw);
  }
  if (sp.has("beforeSeq")) {
    const raw = sp.get("beforeSeq");
    if (!BEFORE_SEQ_RE.test(raw) || Number(raw) > OWNER_SEQ_MAX) throw new BadRequest();
    query.beforeSeq = Number(raw);
  }
  if (sp.has("limit")) {
    const raw = sp.get("limit");
    if (!LIMIT_RE.test(raw) || Number(raw) > OWNER_ACTIVITY_LIMIT_MAX) throw new BadRequest();
    query.limit = Number(raw);
  }
  if (sp.has("filter")) {
    const raw = sp.get("filter");
    if (!OWNER_ACTIVITY_FILTERS.includes(raw)) throw new BadRequest();
    query.filter = raw;
  }
  return query;
}

function parseWorkerEventQuery(sp) {
  assertStrictKeys(sp, new Set(["runId", "seq", "part", "page"]));
  const runId = sp.get("runId");
  const seq = sp.get("seq");
  const part = sp.get("part");
  if (!isValidRunId(runId) || seq === null || !SEQ_RE.test(seq) || Number(seq) > OWNER_SEQ_MAX || !OWNER_EVENT_PARTS.includes(part)) {
    throw new BadRequest();
  }
  const query = { runId, seq: Number(seq), part };
  if (sp.has("page")) {
    const raw = sp.get("page");
    if (!PAGE_RE.test(raw)) throw new BadRequest();
    query.page = Number(raw);
  }
  return query;
}

async function serveWorkerActivity(ctx, res, sp) {
  const query = parseOrAnswer(sp, res, parseWorkerActivityQuery);
  if (query === null) return;
  const pub = ctx.published();
  // Never published: same loading / unavailable answer as /api/worker.
  if (pub === null) return sendJson(res, 200, ctx.status());
  try {
    const source = await loadWorkerSource(ctx, pub, query.runId);
    if (source === null) return sendJson(res, 404, ERR.not_found);
    const page = projectWorkerActivity({
      runId: query.runId,
      events: source.events,
      ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
      ...(query.beforeSeq !== undefined ? { beforeSeq: query.beforeSeq } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
      ...(query.filter !== undefined ? { filter: query.filter } : {}),
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
    });
    return sendJson(res, 200, { ...ctx.status(), ...page });
  } catch {
    return sendJson(res, 500, ERR.internal);
  }
}

async function serveWorkerEvent(ctx, res, sp) {
  const query = parseOrAnswer(sp, res, parseWorkerEventQuery);
  if (query === null) return;
  const pub = ctx.published();
  if (pub === null) return sendJson(res, 404, ERR.not_found);
  try {
    const source = await loadWorkerSource(ctx, pub, query.runId, { withIdentity: true });
    if (source === null) return sendJson(res, 404, ERR.not_found);
    const full = projectWorkerEvent({
      runId: query.runId,
      events: source.events,
      seq: query.seq,
      part: query.part,
      cache: ctx.fullTextCache, // processed full texts, keyed by the transcript's content hash
      identity: source.identity,
      ...(query.page !== undefined ? { page: query.page } : {}),
      ...(ctx.env !== undefined ? { env: ctx.env } : {}),
    });
    if (full === null) return sendJson(res, 404, ERR.not_found);
    return sendJson(res, 200, { ...ctx.status(), ...full });
  } catch {
    return sendJson(res, 500, ERR.internal);
  }
}

// ===== Batch 144: /api/worker/stream =====

/**
 * GET /api/worker/stream?runId=&afterSeq=&cursor=&filter= — the Activity tab's event stream.
 * runId (required) and afterSeq / filter as on /api/worker/activity (beforeSeq and limit are not
 * here: a frame is always the route's default page); cursor is an opaque transport cursor of a
 * fixed shape (never parsed here). Anything else, a repeated key or a bad shape is the fixed 400.
 */
function parseWorkerStreamQuery(sp) {
  assertStrictKeys(sp, new Set(["runId", "afterSeq", "cursor", "filter"]));
  const runId = sp.get("runId");
  if (!isValidRunId(runId)) throw new BadRequest();
  const query = { runId };
  if (sp.has("afterSeq")) {
    const raw = sp.get("afterSeq");
    if (!BEFORE_SEQ_RE.test(raw) || Number(raw) > OWNER_SEQ_MAX) throw new BadRequest();
    query.afterSeq = Number(raw);
  }
  if (sp.has("cursor")) {
    const raw = sp.get("cursor");
    if (!OWNER_STREAM_CURSOR_RE.test(raw)) throw new BadRequest();
    query.cursor = raw;
  }
  if (sp.has("filter")) {
    const raw = sp.get("filter");
    if (!OWNER_ACTIVITY_FILTERS.includes(raw)) throw new BadRequest();
    query.filter = raw;
  }
  return query;
}

async function serveWorkerStream(ctx, res, sp, isLocal = true, lanSessionToken = null) {
  const query = parseOrAnswer(sp, res, parseWorkerStreamQuery);
  if (query === null) return;
  const pub = ctx.published();
  // Nothing published yet: the fixed 404, like /api/worker/event and /api/artifact.
  if (pub === null) return sendJson(res, 404, ERR.not_found);
  // The run must be usable exactly as for /api/worker/activity: in the published snapshot as "ok",
  // then located through the read model's request-time copy check (inside open()).
  const run = ctx.runsById(pub).get(query.runId);
  if (run === undefined || run.availability !== "ok") return sendJson(res, 404, ERR.not_found);
  if (ctx.streams.full()) return sendJson(res, 503, ERR.unavailable);
  try {
    const opened = await ctx.streams.open({
      runId: query.runId,
      res,
      headers: STREAM_HEADERS,
      ...(query.afterSeq !== undefined ? { afterSeq: query.afterSeq } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.filter !== undefined ? { filter: query.filter } : {}),
    });
    // ok: the 200 head is written and the frames are the stream's own. not_found: the transcript
    // could not be located or read (nothing about why crosses the boundary). gone: the client left
    // while the transcript was being read — there is nobody to answer. Anything else (the hub
    // filled up or closed meanwhile, the service shut down): retry later.
    // LAN 批：流**真的开了**（ok 且响应还活着）才把这条流的会话登记进周期复核——open
    // 失败（not_found/满员/关停中）或响应已经结束/销毁的，不留登记残留（会话过期掐断
    // 的复核只看活流）。真本机的流不进这个登记。
    if (opened.ok) {
      if (ctx.lan === true && !isLocal && res.destroyed !== true && res.writableEnded !== true) {
        ctx.trackLanStream(res, lanSessionToken);
      }
      return;
    }
    if (opened.reason === "gone") return;
    if (opened.reason === "not_found") return sendJson(res, 404, ERR.not_found);
    return sendJson(res, 503, ERR.unavailable);
  } catch {
    // The head is already on the wire when the stream fails after it: open() has cut the
    // connection, and the page reconnects or falls back to polling. Only a failure before the
    // head is the fixed 500.
    if (res.headersSent !== true) return sendJson(res, 500, ERR.internal);
    return undefined;
  }
}

// ===== The Lanes page's quota board =====

/** GET /api/quota[?refresh=1]: `refresh` is the only key and takes only "1". */
function parseQuotaQuery(sp) {
  assertStrictKeys(sp, new Set(["refresh"]));
  if (sp.has("refresh") && sp.get("refresh") !== "1") throw new BadRequest();
  return { refresh: sp.has("refresh") };
}

function serveQuota(ctx, res, sp) {
  let query;
  try {
    query = parseQuotaQuery(sp);
  } catch (e) {
    return sendJson(res, e instanceof BadRequest ? 400 : 500, e instanceof BadRequest ? ERR.bad_request : ERR.internal);
  }
  if (ctx.quotaBoard === null) return sendJson(res, 200, EMPTY_QUOTA_BOARD);
  try {
    return sendJson(res, 200, ctx.quotaBoard.read(query));
  } catch {
    return sendJson(res, 500, ERR.internal);
  }
}

// An image response: the safe headers, with the content type the MAGIC NUMBER
// decided (nosniff keeps the browser from second-guessing it).
function sendImage(res, contentType, bytes) {
  for (const [k, v] of Object.entries(SAFE_HEADERS)) res.setHeader(k, v);
  res.setHeader("content-type", contentType);
  res.setHeader("content-length", bytes.length);
  res.writeHead(200);
  res.end(bytes);
}

async function serveArtifact(ctx, res, sp) {
  const query = parseOrAnswer(sp, res, parseArtifactQuery);
  if (query === null) return;
  const pub = ctx.published();
  if (pub === null) return sendJson(res, 404, ERR.not_found);
  try {
    const source = await loadWorkerSource(ctx, pub, query.runId);
    if (source === null) return sendJson(res, 404, ERR.not_found);
    // 产出清单的图：名字必须是这个运行转录里 run.outputs 登记过的图片项；非图片不经该接口取，
    // 文件校验（普通文件、8 MB 上限、文件头类型、sha256 与登记一致）在 readRunOutputImage。
    if (query.output !== undefined) {
      const entry = readRunOutputs(source.events, query.runId)?.files.find((file) => file.name === query.output);
      if (entry === undefined || entry.kind !== "image") return sendJson(res, 404, ERR.not_found);
      const output = readRunOutputImage(ctx.runDir, query.runId, entry);
      if (!output.ok) return sendJson(res, 404, ERR.not_found);
      return sendImage(res, output.contentType, output.bytes);
    }
    // The commit must be the run's CURRENT delivery commit (from the transcript read just
    // now — the same generation the detail uses) and the index one of its changedFiles: a
    // changed candidate can never make the same index point elsewhere.
    const delivery = currentDelivery(source.events, query.runId);
    if (delivery.state !== "bound" || delivery.commit !== query.commit) return sendJson(res, 404, ERR.not_found);
    const path = delivery.changedFiles[query.fileIndex];
    const repoRoot = repoRootOf(ctx, source.run);
    if (repoRoot === null || typeof path !== "string" || !isValidRepoRelativePath(path)) {
      return sendJson(res, 404, ERR.not_found);
    }
    // The transcript only CLAIMS the delivery: prove the commit object, its parent, the actual
    // changed-file list, the "wao-delivery: <runId>" message and the WAO packaging identity
    // against the repository before any blob is read by index.
    const proof = await ctx.proveDelivery({
      runId: query.runId, repoRoot, baseCommit: delivery.baseCommit, commit: delivery.commit, changedFiles: delivery.changedFiles,
    });
    if (!proof.ok) return sendJson(res, 404, ERR.not_found);
    const image = await readCommitImage({ repoRoot, commit: delivery.commit, path });
    if (!image.ok) return sendJson(res, 404, ERR.not_found);
    return sendImage(res, image.contentType, image.bytes);
  } catch {
    return sendJson(res, 500, ERR.internal);
  }
}

/** The request path exactly as sent (no query, no fragment, nothing normalized). */
const rawPathOf = (req) => String(req.url || "/").split(/[?#]/, 1)[0];

/** "/v2" itself or anything below it (a parsed pathname). */
const isV2Path = (path) => path === "/v2" || path.startsWith("/v2/");

/**
 * A RAW request path that starts at /v2 with one OR MORE leading slashes: "/v2", "/v2/…", "/v2\…",
 * "/v2%5C…" and the double-slash forms ("//v2/…") — the URL parser treats "//v2" as an authority, so
 * the collapsed pathname can otherwise land on another route (a redirect, /health or a fixed asset)
 * while the raw path never matched a "/v2" prefix. An encoded backslash is the same boundary.
 */
const isV2RawPath = (path) => /^\/+v2(?:$|[\/\\]|%5c)/i.test(path);

function createHandler(ctx) {
  return async function handler(req, res) {
    let u;
    try {
      u = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      return sendJson(res, 400, ERR.bad_request);
    }
    const sp = u.searchParams;
    const rawPath = rawPathOf(req);
    const dataRoute = u.pathname.startsWith("/api/");
    // LAN 批：POST /api/auth 是全站唯一的非 GET 路由（仅 lan: true 且**原始路径**恰为
    // /api/auth；lan:false 时全站 GET only，POST 照旧 405 Allow: GET）。归一化后才落到
    // /api/auth 的写法（/v2/../api/auth、//api/auth）不算——认证入口不收非规范路径。
    const authPath = u.pathname === "/api/auth" && rawPath === "/api/auth";
    const authPost = req.method === "POST" && ctx.lan === true && authPath;
    // Method-first（URL 解析之后即可判定；解析失败已是固定 400，不泄露路由）。
    if (req.method !== "GET" && !authPost) {
      return sendJson(res, 405, ERR.method_not_allowed, {
        allow: ctx.lan === true && authPath ? "POST" : "GET",
      });
    }

    // "localhost" is what people type: a page entry opened that way goes to the one real address. The
    // target is fixed and nothing else is served under that name (data stays 401 below). LAN 模式下
    // 这条跳转同样要求 socket 级真本机核验——非本机的 localhost Host 一律落到守卫的 401。
    const port = ctx.effectivePort();
    if (port !== null && req.headers.host === `localhost:${port}` && PAGE_ENTRIES.has(rawPath)) {
      if (ctx.lan !== true || socketLoopbackVerdict(req, true) === true) {
        return sendRedirect(res, `http://127.0.0.1:${port}/v2/`);
      }
    }

    // The ONE request-level guard for EVERY route (static page, /health, data and the retired
    // redirect): lan:false strict loopback Host + socket 回环（有 socket 时）+ 数据路由的
    // Sec-Fetch-Site；lan:true 分本机路径（双回环 + 127.0.0.1 Host）与局域网路径
    // （非空 remoteAddress + 局域网 Host 白名单）两条。
    if (!guardRequest(ctx, req, res, dataRoute)) return undefined;

    // 真本机 = socket 两端回环（lan:true）且 Host 恰好是 127.0.0.1:<port>。/health、
    // /api/lan 与全部 API 的免密门都读这一个判定。
    const isLocal = isLocalRequest(ctx, req);

    // LAN 批：口令/票据换会话（本机调用它也没关系——拿到的是又一枚会话）。
    if (authPost) return serveLanAuth(ctx, req, res);

    // LAN 批：/api/auth 只说 POST。GET（lan:false 时整个路由不存在，落到底部 404）。
    if (ctx.lan === true && authPath) {
      return sendJson(res, 405, ERR.method_not_allowed, { allow: "POST" });
    }

    // Package D: the fixed dashboard assets. A bookmark or an address-bar navigation
    // (Sec-Fetch-Site: none) opens the page; the pathname is matched against a
    // fixed preloaded map; any other path (incl. traversal forms) → 404 below.
    const asset = ctx.assets.get(u.pathname);
    // Batch 142 fix 1 / 145a fix 1: the /v2 files are only served for a RAW request path that is
    // already clean. The URL parser collapses "." / ".." segments, turns backslashes into slashes,
    // drops tabs / newlines and reads a leading "//v2" as an authority, so a collapsed path can land
    // on a fixed asset, the redirect entry or /health ("/v2/../app.js", "/v2/app.js/..",
    // "//v2/../index.html", "//v2/../health"). Whenever the raw path is under /v2 (one or more leading
    // slashes), or the collapsed path is a /v2 asset, the raw path must equal the collapsed one —
    // otherwise the fixed 404. This runs BEFORE /health and the redirect.
    if (isV2RawPath(rawPath) || (asset && isV2Path(u.pathname))) {
      if (rawPath !== u.pathname) return sendJson(res, 404, ERR.not_found);
    }

    if (u.pathname === "/health") {
      // 145b：health 带上实例 nonce——复用检查用它核对“这个端口上就是记录里那个实例”。
      // 无凭据、GET、固定形状；nonce 不是秘密。LAN 模式下仅真本机可见。
      if (ctx.lan === true && !isLocal) return sendJson(res, 401, ERR.unauthorized);
      return sendJson(res, 200, { status: "ok", nonce: ctx.nonce });
    }

    // LAN 批：本机的连接信息（局域网地址、备选网卡、口令、一枚新的一次性票据）。
    // 仅真本机可读；非本机一律 401（绝不泄露口令或票据）。
    if (u.pathname === "/api/lan") {
      if (!isLocal) return sendJson(res, 401, ERR.unauthorized);
      if (ctx.lan !== true) {
        return sendJson(res, 200, { enabled: false, bindHost: LOOPBACK_HOST, lanHost: null, port, candidates: [] });
      }
      let ticket;
      try {
        ticket = ctx.lanAuth.issueTicket();
      } catch {
        return sendJson(res, 500, ERR.internal); // 随机源坏了：固定 500，不发弱票据
      }
      const facts = ctx.lanFacts();
      return sendJson(res, 200, {
        enabled: true,
        bindHost: LAN_BIND_HOST,
        lanHost: facts.primary,
        port,
        candidates: facts.candidates,
        passcode: ctx.lanAuth.passcode,
        ticket: ticket.ticket,
        expiresAt: ticket.expiresAt,
      });
    }

    // Batch 145a: the retired legacy entry redirects to the one page.
    const redirect = LEGACY_REDIRECTS.get(u.pathname);
    if (redirect !== undefined) {
      return sendRedirect(res, redirect);
    }

    if (asset) {
      return sendAsset(res, asset);
    }

    // LAN 批：局域网 API 门（/api/auth 与 /api/lan 上面已各自处理）。
    if (dataRoute && !guardLanApi(ctx, req, res, isLocal)) return undefined;

    // Batch 141c: the Activity tab's timeline page and one event's full text.
    if (u.pathname === "/api/worker/activity") return serveWorkerActivity(ctx, res, sp);
    if (u.pathname === "/api/worker/event") return serveWorkerEvent(ctx, res, sp);
    // Batch 144: the Activity tab's event stream.
    if (u.pathname === "/api/worker/stream") return serveWorkerStream(ctx, res, sp, isLocal, isLocal ? null : lanCookieTokenOf(req));

    // Batch 141a: one worker's detail and one image of its current delivery.
    if (u.pathname === "/api/worker") return serveWorker(ctx, res, sp);
    if (u.pathname === "/api/artifact") return serveArtifact(ctx, res, sp);

    // The Lanes page's quota board (one subscription per shared quota source).
    if (u.pathname === "/api/quota") return serveQuota(ctx, res, sp);

    // Overview / Workers / Attention / Period — all read one publication.
    const readModelRoute = READ_MODEL_ROUTES.get(u.pathname);
    if (readModelRoute !== undefined) {
      return serveReadModelRoute(ctx, res, sp, readModelRoute);
    }

    // Unknown route — fixed 404 (do not reveal which routes exist).
    return sendJson(res, 404, ERR.not_found);
  };
}

/**
 * Construct the Owner dashboard HTTP boundary. Validates host + port
 * BEFORE listen so a misconfiguration throws synchronously rather than binding
 * to an unsafe interface. 缺省（lan: false）仍是只绑 127.0.0.1 的本机观察边界，
 * 既有单测与库级调用保持 fail-closed；lan: true 时只允许绑显式 IPv4 "0.0.0.0"
 * （不要绑未指定地址，避免 Linux 落入 /proc/net/tcp6），局域网请求过 Host 白名单
 * 与 Cookie 会话门，本机请求照旧免密。
 *
 * @param {object} config
 * @param {string} config.runDir — server-owned runs/ directory (trusted)
 * @param {object} [config.env] — server-owned env for the secret redactor. When
 *   OMITTED (production) the service+projector fall through to process.env; when
 *   PROVIDED it overrides exactly (deterministic tests). Never defaulted to {}.
 * @param {string} [config.host] — lan:false 只允许 127.0.0.1（缺省）；lan:true 只
 *   允许 "0.0.0.0"（缺省）
 * @param {boolean} [config.lan=false] — 双开局域网监听与口令锁（缺省 false：纯本机）
 * @param {string|null} [config.lanHost] — 显式局域网地址（--lan-host）；合法的非回环
 *   IPv4；只许配 lan:true。缺省时局域网地址从网卡动态选址
 * @param {Function} [config.networkInterfacesFn] — 注入 os.networkInterfaces 读数
 *   （测试）；缺省读真实网卡表，结果缓存 + 5 秒冷却刷新
 * @param {number} [config.port=0] — 0 (ephemeral) or integer 1024..65535
 * @param {Function} [config.randomBytesFn] — injectable entropy source
 *   `(size:number) => Buffer|Uint8Array` for tests; default crypto.randomBytes.
 *   Used for the instance nonce (16 bytes → 32 lowercase hex) and — 仅 lan:true —
 *   the LAN passcode / tickets / sessions; output is validated fail-closed.
 * @param {Function} [config.nowFn] — clock (ms) for liveness (testing)
 * @param {Function} [config.loadAssetFn] — injectable fixed-asset loader
 *   `(name:string) => Buffer|Uint8Array|string` for tests; default reads the
 *   fixed assets (the "v2/…" files) from src/owner-dashboard/ relative to this module.
 *   Loading is eager + fail-closed: a missing asset throws BEFORE listen.
 * @param {Function} [config.createReadModelFn] — injectable (testing) Owner
 *   read-model factory `() => {refresh, snapshot}`; default
 *   `createOwnerReadModel({ runDir, nowFn })` (same runDir, same clock).
 * @param {Function} [config.createWorkerStreamsFn] — injectable (testing) factory of
 *   the Activity event-stream hub `({ readModel, env, authorize }) => hub`; default
 *   `createWorkerStreams({ readModel, env })`.
 * @param {number} [config.refreshIntervalMs=5000] — interval of the read-model
 *   refresh chain; must be a positive integer (rejected BEFORE listen).
 * @returns {{nonce: string, handler: Function, server: http.Server,
 *   listen: Function, close: Function, address: Function, refreshNow: Function}}
 *   refreshNow() — run ONE refresh round and resolve to the status afterwards
 *   (tests drive rounds with it instead of real timing; it never rejects).
 *   A closed server returns its current status without touching the read model.
 *   The refresh chain itself starts when the http server emits "listening",
 *   i.e. after listen() succeeds; a "listening" that arrives after close() does
 *   not start it.
 *   listen() — one attempt per server; rejects after close() without opening a
 *   socket, and rejects on bind errors (e.g. EADDRINUSE).
 *   close() — idempotent; every call returns the SAME promise. It cuts every open
 *   event stream at once, waits for an in-flight round and for a pending listen()
 *   to settle, resolves immediately after a failed listen(), and shuts the socket
 *   after a successful one.
 */
export function createOwnerDashboardServer(config) {
  if (config === null || typeof config !== "object") {
    throw new TypeError("invalid config: an object is required");
  }
  // Fail closed on removed / misspelled keys BEFORE host, port or any asset side effect.
  const unknownKeys = Object.keys(config).filter((key) => !CONFIG_KEYS.has(key)).sort();
  if (unknownKeys.length > 0) {
    throw new TypeError(`unknown owner dashboard config key(s): ${unknownKeys.join(", ")}`);
  }
  const {
    runDir, env,
    host, port,
    randomBytesFn, nowFn, loadAssetFn,
    createReadModelFn, createWorkerStreamsFn, refreshIntervalMs, quotaBoard,
    lan, lanHost, networkInterfacesFn,
  } = config;

  // LAN 开关：缺省 false（既有库级调用 fail-closed 只绑本机）。开了就只许绑 0.0.0.0。
  if (lan !== undefined && typeof lan !== "boolean") throw new TypeError("invalid lan: must be a boolean");
  const lanMode = lan === true;
  const resolvedHost = host ?? (lanMode ? LAN_BIND_HOST : LOOPBACK_HOST);
  if (lanMode) {
    if (resolvedHost !== LAN_BIND_HOST) {
      throw new Error(`invalid host: LAN mode binds only to ${LAN_BIND_HOST}`);
    }
  } else if (resolvedHost !== LOOPBACK_HOST) {
    throw new Error(`invalid host: owner dashboard binds only to ${LOOPBACK_HOST}`);
  }
  // 显式 lanHost 只在 LAN 模式下有意义；形状按 isValidLanIpv4 fail-closed。
  const explicitLanHost = lanMode && lanHost !== undefined && lanHost !== null ? lanHost : null;
  if (lanHost !== undefined && lanHost !== null && !lanMode) {
    throw new TypeError("invalid lanHost: lanHost requires lan: true");
  }
  if (explicitLanHost !== null && (typeof explicitLanHost !== "string" || !isValidLanIpv4(explicitLanHost))) {
    throw new TypeError("invalid lanHost: a LAN IPv4 address is required");
  }
  if (networkInterfacesFn !== undefined && typeof networkInterfacesFn !== "function") {
    throw new TypeError("invalid networkInterfacesFn: must be a function");
  }

  // Port: undefined → default 0 (ephemeral); else 0 or integer 1024..65535.
  let resolvedPort;
  if (port === undefined) {
    resolvedPort = 0;
  } else {
    if (!Number.isInteger(port) || port < 0 || port > PORT_MAX || (port !== 0 && port < PORT_MIN)) {
      throw new Error(`invalid port: must be 0 or an integer in ${PORT_MIN}..${PORT_MAX}`);
    }
    resolvedPort = port;
  }

  // Batch 140c: read-model wiring knobs are validated here too — BEFORE any
  // asset load (a bad interval throws as "refreshIntervalMs",
  // not as whatever the next step happens to trip over).
  if (createReadModelFn !== undefined && typeof createReadModelFn !== "function") {
    throw new TypeError("invalid createReadModelFn: must be a function");
  }
  if (createWorkerStreamsFn !== undefined && typeof createWorkerStreamsFn !== "function") {
    throw new TypeError("invalid createWorkerStreamsFn: must be a function");
  }
  if (quotaBoard !== undefined
    && (quotaBoard === null || typeof quotaBoard !== "object" || typeof quotaBoard.read !== "function" || typeof quotaBoard.close !== "function")) {
    throw new TypeError("invalid quotaBoard: an object with read() and close() is required");
  }
  const intervalMs = refreshIntervalMs === undefined ? DEFAULT_REFRESH_INTERVAL_MS : refreshIntervalMs;
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0) {
    throw new Error(`invalid refreshIntervalMs: must be a positive integer (default ${DEFAULT_REFRESH_INTERVAL_MS})`);
  }

  // Package D: preload the fixed dashboard assets EAGER and FAIL-CLOSED
  // BEFORE any socket is opened. A dashboard that cannot serve its own UI never starts. The map
  // is immutable for the server lifetime.
  const assets = loadStaticAssets(loadAssetFn);

  const ctxNow = typeof nowFn === "function" ? nowFn : () => Date.now();
  const ctx = {
    env,
    runDir,
    assets,
    now: ctxNow,
    quotaBoard: quotaBoard ?? null,
    // 145b：实例身份 nonce（/health 回显；复用检查核对）。不承载凭据语义。
    nonce: issueHex(randomBytesFn, 16),
    // Batch 141a: proves a run's delivery objects against its repository (commit type,
    // parent = base, actual changed files = changedFiles, message + author/committer identity)
    // and hands back the per-file line
    // counts. The counts are cached per (repo, base, commit) — objects are immutable — but
    // the proof itself runs on every request, so a pruned object is never reported bound.
    proveDelivery: createDeliveryProver(),
    // Batch 141c: the processed full texts of /api/worker/event (bounded by bytes, LRU, keyed by the
    // transcript's content hash — a changed transcript never serves a stale text).
    fullTextCache: createFullTextCache(),
    // LAN 批：监听模式事实（guard/isLocal/Host 白名单与 /api/lan 都读）。
    lan: lanMode,
    bindHost: resolvedHost,
  };

  // LAN 批：口令/票据/会话。只在 lan: true 时构造——lan:false 的既有测试对
  // randomBytesFn 的调用次数断言不受影响（构造本身不发生，随机源零调用）。
  // 全部凭据只活在本进程内存里：进程退出 = 口令刷新 + 旧会话全部失效。
  ctx.lanAuth = lanMode ? createLanAuth({ randomBytesFn, nowFn: ctxNow }) : null;

  // LAN 批：网卡读数快照，统一按 5 秒 TTL 刷新——/api/lan 的 facts、Host 白名单的
  // 命中与未命中全部走这一份。既有“至多 5 秒一次 syscall”的 DoS 防护，又保证换网
  // （切 Wi-Fi）后最多 5 秒旧 IP 出白名单、/api/lan 吐新地址。显式 lanHost 永远在
  // 集合里并固定 primary（自动选址不写死，随快照更新）。
  let lanState = null;
  const readLanFacts = () => {
    const selection = selectLanAddresses({
      networkInterfacesFn,
      ...(explicitLanHost !== null ? { preferredHost: explicitLanHost } : {}),
    });
    const set = new Set(selection.candidates.map((candidate) => candidate.address));
    if (explicitLanHost !== null) set.add(explicitLanHost);
    lanState = {
      at: ctxNow(),
      primary: explicitLanHost ?? selection.primary,
      candidates: selection.candidates,
      set,
    };
    return lanState;
  };
  const lanFactsWithinTtl = () => {
    if (lanState === null) return readLanFacts();
    const elapsed = ctxNow() - lanState.at;
    if (elapsed < 0 || elapsed >= LAN_ADDR_COOLDOWN_MS) return readLanFacts();
    return lanState;
  };
  ctx.lanFacts = lanFactsWithinTtl;
  ctx.lanSetHas = (ip) => (typeof ip === "string" ? lanFactsWithinTtl().set.has(ip) : false);

  // LAN 批：局域网 SSE 的会话周期复核。serveWorkerStream 在通过 Cookie 门后调用，
  // 把"这条流的会话"显式登记（res → token；不回读请求头）。每 5 秒复核一次：
  // 会话过期 → 掐断这条流（服务器 close 本来就先断全部流再关 socket）。
  const lanStreams = new Map();
  let streamReaper = null;
  ctx.trackLanStream = (res, token) => {
    if (ctx.lanAuth === null || res === null || typeof res !== "object" || typeof token !== "string") return;
    lanStreams.set(res, token);
    try {
      res.once("close", () => lanStreams.delete(res));
    } catch {
      lanStreams.delete(res);
    }
    if (streamReaper === null) {
      streamReaper = setInterval(() => {
        for (const [tracked, sessionToken] of lanStreams) {
          if (!ctx.lanAuth.validateSession(sessionToken)) {
            lanStreams.delete(tracked);
            try { tracked.destroy(); } catch { /* 已断 */ }
          }
        }
      }, LAN_STREAM_RECHECK_MS);
      if (typeof streamReaper.unref === "function") streamReaper.unref();
    }
  };

  // runId → snapshot row, built once per publication (the snapshot object is the key).
  const runsByIdCache = new WeakMap();
  ctx.runsById = (pub) => {
    let map = runsByIdCache.get(pub.snapshot);
    if (map === undefined) {
      map = new Map((Array.isArray(pub.snapshot.runs) ? pub.snapshot.runs : []).map((run) => [run.runId, run]));
      runsByIdCache.set(pub.snapshot, map);
    }
    return map;
  };

  const handler = createHandler(ctx);
  const server = http.createServer(handler);
  // 241：Host 核对要“本服务实际应答的端口”：显式端口直接用，随机端口（0）在 listening
  // 之后从 address() 读；还没开始监听时是 null（任何请求都过不了 Host 检查）。
  ctx.effectivePort = () => {
    if (resolvedPort !== 0) return resolvedPort;
    const a = server.address();
    return a && typeof a === "object" && Number.isInteger(a.port) ? a.port : null;
  };

  // ===== Batch 140c: the read model + its refresh chain =====
  //
  // ONE publication { now, generatedAt, snapshot, attention } serves all three
  // read-model routes. A round = readModel.refresh() → one clock read →
  // snapshot({ now }) → deriveOwnerAttention(snapshot, { now }); the snapshot
  // and the attention therefore always come from the SAME now. Rounds never
  // overlap: a second refreshNow() while one is in flight joins it.
  //
  // Failure handling: ANY failure of a round — an unusable clock (non-finite or
  // outside the Date range, validated BEFORE anything is read), a synchronous
  // throw from an injected readModel.refresh(), a rejection, a snapshot() throw,
  // a derivation throw — is a failed round: the clock failure never reaches
  // snapshot() and nothing is published; the previous publication is kept, the
  // status flips to "stale" (or "unavailable" when nothing was ever published),
  // and the chain still arms the next round. Status is the closed set loading |
  // ready | stale | unavailable. staleSince belongs to the failure STREAK: only
  // the first failed round sets it (null when that round's clock is unreadable);
  // later failures in the same streak never back-fill it.
  //
  // close() is final and IDEMPOTENT: the `closed` flag is set first and the
  // close promise is cached, so every later call returns the SAME promise. A
  // late "listening" must NOT start the chain; a timer callback, refreshNow()
  // and the end of an in-flight round all check the flag, so nothing is
  // published or re-armed after close(). close() waits for an in-flight round
  // and for a pending listen() to settle (a failed listen resolves it; a
  // successful one is then shut). listen() after close() rejects without
  // opening a socket.
  // 第 255 批：缺省接线给读模型一份同机验证闸的只读读者——交付验证在测试闸后排队时，
  // 行与详情才说得出"验证排队中"。注入 createReadModelFn 的调用方自带事实（测试不读机器状态）。
  const readModel = (createReadModelFn ?? ((input) => createOwnerReadModel({
    ...input,
    io: {
      ...(input.io ?? {}),
      verificationGate: () => readVerificationGateFact(),
      verificationWaiter: (runId) => readVerificationWaiterFact(runId),
    },
  })))({
    runDir, nowFn: ctx.now, ...(env !== undefined ? { env } : {}),
  });
  ctx.readModel = readModel; // 141a: /api/worker and /api/artifact read through it
  // Batch 144: the Activity event streams of this service (the connection cap and closeAll live there).
  ctx.streams = (createWorkerStreamsFn ?? createWorkerStreams)({
    readModel, ...(env !== undefined ? { env } : {}),
    // 145b 修正一 #13：流的时钟用服务的 nowFn（缺省等价 Date.now；测试可拨钟驱动复核）。
    io: { now: ctx.now },
    // The stream's re-authorization (every refresh while it is open): the run is still in the published
    // snapshot and still "ok", exactly the check serveWorkerStream makes at the head. The copy check is
    // the stream's own (readModel.locateRunTranscript).
    authorize: (runId) => {
      const pub = ctx.published();
      return pub !== null && ctx.runsById(pub).get(runId)?.availability === "ok";
    },
  });

  let published = null;
  let failing = false; // the latest round failed
  let staleSince = null; // first failure of the current failure streak (ISO|null)
  let timer = null;
  let loopOn = false;
  let closed = false;
  let listenPromise = null; // the one listen() promise (idempotent)
  let listenDone = null; // resolves true/false when listen() settles; never rejects
  let closePromise = null; // the one close() promise (idempotent)
  let inflight = null;

  /** The clock, never throwing: a broken injected clock reads as "unknown". */
  function clockNow() {
    try {
      const at = ctx.now();
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  }

  /** A representable epoch ms for this round, or null (never throws). */
  function representableNow() {
    const at = clockNow();
    return at !== null && Math.abs(at) <= 8.64e15 ? at : null;
  }

  /** epoch ms → ISO; anything the Date range cannot represent → null (never throws). */
  function isoOf(ms) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
    return new Date(ms).toISOString();
  }

  function status() {
    if (published !== null) return failing ? "stale" : "ready";
    return failing ? "unavailable" : "loading";
  }

  // Common response fields; staleSince only while stale / unavailable (cleared on recovery).
  ctx.status = () => {
    const out = { status: status() };
    if (published !== null) out.generatedAt = published.generatedAt;
    if (out.status === "stale" || out.status === "unavailable") out.staleSince = staleSince;
    return out;
  };
  ctx.published = () => published;

  /** One round; never rejects. Publication happens only when still open. */
  function runRound() {
    return (async () => {
      try {
        // Validate the clock at the START of the round: an unusable value is a
        // failed round and must never reach snapshot() / the publication.
        const now = representableNow();
        if (now === null) throw new TypeError("owner dashboard: now is not a representable epoch ms");
        await readModel.refresh();
        if (closed) return; // closed while refreshing: publish nothing
        const snapshot = readModel.snapshot({ now });
        const attention = deriveOwnerAttention(snapshot, { now });
        if (closed) return;
        // 第 270 批：未收尾清单每轮算一次——两个接口读同一份（件数、筛选口都一致）。
        const openFailures = openFailuresOf(snapshot, attention);
        published = { now, generatedAt: snapshot.generatedAt, snapshot, attention, openFailures };
        failing = false;
        staleSince = null;
      } catch {
        if (closed) return;
        const firstFailure = !failing;
        failing = true;
        // The failure streak's start is the FIRST failed round; if its clock is
        // unreadable it stays null until recovery (never back-filled later).
        if (firstFailure) staleSince = isoOf(clockNow());
      }
    })();
  }

  function refreshNow() {
    if (closed) return Promise.resolve(status()); // closed: never touch the read model again
    if (inflight === null) {
      const round = runRound();
      inflight = round;
      round.then(() => {
        if (inflight === round) inflight = null;
        armNext(); // a failed round re-arms too; never overlaps
      });
    }
    return inflight.then(() => status());
  }

  function armNext() {
    if (!loopOn || closed) return; // stopped (close) — never re-arm
    if (timer !== null) return; // one pending timer at a time
    timer = setTimeout(() => {
      timer = null;
      if (closed) return; // no publication after close
      refreshNow();
    }, intervalMs);
    // The HTTP server (not this timer) holds the process open while listening.
    if (typeof timer.unref === "function") timer.unref();
  }

  /** Start the chain: a cold round now, then one round per interval. Idempotent. */
  function startRefresh() {
    if (loopOn || closed) return; // a late "listening" after close() must not start it
    loopOn = true;
    refreshNow();
  }

  // Refreshing begins exactly when the server starts listening — nothing reads
  // the run directory before listen() succeeds.
  server.on("listening", startRefresh);

  return {
    nonce: ctx.nonce, // 145b：实例身份（/health 回显；复用检查核对）
    handler,
    server,
    refreshNow,
    listen() {
      if (closed) return Promise.reject(new Error("owner dashboard server is closed"));
      if (listenPromise !== null) return listenPromise; // one listen attempt per server
      listenPromise = new Promise((resolve, reject) => {
        const onError = (err) => { server.off("listening", onListening); reject(err); };
        const onListening = () => {
          server.off("error", onError);
          const a = server.address();
          resolve(a && typeof a === "object"
            ? { host: a.address, port: a.port, family: a.family }
            : a);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        // LAN 模式绑定显式 0.0.0.0（不绑未指定地址，避免 Linux 落入 /proc/net/tcp6）；
        // 缺省仍是 127.0.0.1。
        server.listen(resolvedPort, resolvedHost);
      });
      // Settles either way and never rejects: close() awaits this before deciding
      // whether there is a socket to shut (a failed listen must not hang close).
      listenDone = listenPromise.then(() => true, () => false);
      return listenPromise;
    },
    close() {
      if (closePromise !== null) return closePromise; // idempotent: same promise every call
      closed = true; // first: a late "listening" and any timer callback must see it
      loopOn = false; // an in-flight round must not re-arm the chain
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      // Batch 144: cut every open event stream NOW (each one closes its watcher and timers).
      // They are long-lived responses: left open they would hold server.close() below forever,
      // and their watchers and timers would keep working while the socket is still up.
      ctx.streams.closeAll();
      // LAN 批：停掉会话周期复核并掐断登记中的局域网流（凭据只活在内存里，关停即清）。
      if (streamReaper !== null) {
        clearInterval(streamReaper);
        streamReaper = null;
      }
      for (const tracked of [...lanStreams.keys()]) {
        try { tracked.destroy(); } catch { /* 已断 */ }
      }
      lanStreams.clear();
      // 第 240b 批：停掉读模型的后台祖先作业——关停后不再起新的 merge-base，在途的子进程照常收尾。
      // 读模型没有 close（旧注入缝）时什么也不做；它自己抛错也不能挡住关停。
      try {
        readModel.close?.();
      } catch {
        // close() is final: a broken read model must never keep the dashboard open
      }
      ctx.quotaBoard?.close(); // 不再起新读取；在途的不等（每种读取各有时限）
      closePromise = (async () => {
        if (inflight !== null) await inflight; // never rejects; publishes nothing after close
        // Let a pending listen() settle first: on failure there is no socket and
        // close resolves immediately; on success the socket is then shut.
        if (listenDone !== null) await listenDone;
        if (server.listening) {
          await new Promise((resolve) => server.close(() => resolve()));
        }
      })();
      return closePromise;
    },
    address() {
      const a = server.address();
      return a && typeof a === "object" ? { host: a.address, port: a.port } : null;
    },
  };
}
