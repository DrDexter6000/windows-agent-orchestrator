// test/ownerDashboardServer.test.js
//
// The ownerDashboardServer loopback HTTP boundary (M12-8C; batch 145a retired the
// legacy UI and its two data routes; batch 241 replaced the one-time start code and the
// in-memory session tokens with ONE long-term link key per run directory).
//
// The server is tested via its request HANDLER directly with a fake req/res (no
// real socket, no fs beyond the key fixture, no git) so every boundary rule is asserted
// deterministically:
//   - the link key is the ONLY bearer: read from the file on EVERY request (a rotation is
//     effective at once), missing/corrupt file authorizes nothing, and the key never rides
//     a response,
//   - strict Host on EVERY route (a DNS-rebinding request is refused even with the right
//     key), Sec-Fetch-Site: same-origin (or absent) on every data route, while the /v2 page
//     entry accepts a bookmark navigation (Sec-Fetch-Site: none) — both with the right Host,
//   - GET /api/session is the fixed 404 (no exchange route at all),
//   - bind 127.0.0.1 only + port 0|1024..65535, any other host/port rejected BEFORE listen,
//   - GET only (other methods → 405), unknown route → fixed 404,
//   - 145a: the retired "/" and "/index.html" answer 302 → /v2/ (empty body, safe headers);
//     the retired UI files and /api/runs + /api/activity are gone,
//   - mandatory safe headers (no-store/nosniff/no-referrer/CSP) and NO CORS opt-in.
//
// Batch 140c: the three read-model routes /api/overview, /api/workers and
// /api/attention are positive cases here; their full contract — auth, closed
// query set, loading → ready → stale, DTO whitelists, the refresh chain, close()
// — lives in ownerDashboardApi.test.js. The import contract below pins the
// server's exact import set.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";

// ===== the link key fixture (a real file: the server re-reads it on every request) =====
const KEY_DIR = mkdtempSync(join(tmpdir(), "wao-dash-server-key-"));
const KEY_FILE = join(KEY_DIR, "link.key");
const KEY = "ab".repeat(32);
const KEY_B = "cd".repeat(32);
writeFileSync(KEY_FILE, KEY);
after(() => rmSync(KEY_DIR, { recursive: true, force: true }));

const PORT = 18090;
const HOST = `127.0.0.1:${PORT}`;

// ===== Fake req/res + drive helper (pure, in-memory) =====

function drive(handler, { method = "GET", url = "/", headers = {} } = {}) {
  const req = { method, url, headers: { host: HOST, ...headers } };
  const state = { statusCode: 200, headers: {}, body: "", ended: false };
  const res = {
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    writeHead(status) { state.statusCode = status; },
    write(c) { state.body += typeof c === "string" ? c : Buffer.from(c).toString("utf8"); },
    end(c) { if (c !== undefined) this.write(c); state.ended = true; },
    getHeader(k) { return state.headers[String(k).toLowerCase()]; },
  };
  const p = handler(req, res);
  return Promise.resolve(p).then(() => ({
    status: state.statusCode, headers: state.headers, body: state.body, ended: state.ended,
  }));
}
const jsonOf = (r) => JSON.parse(r.body);

// Build a server with deterministic config. The bearer is the link key file's content
// (the server never issues one); tests read the current key back via .token.
function makeServer({ host, port, randomBytesFn, createReadModelFn, linkKeyFile } = {}) {
  return createOwnerDashboardServer({
    runDir: "/server/owned/runs",
    env: {},
    port: port === undefined ? PORT : port,
    linkKeyFile: linkKeyFile === undefined ? KEY_FILE : linkKeyFile,
    ...(host !== undefined ? { host } : {}),
    ...(randomBytesFn !== undefined ? { randomBytesFn } : {}),
    ...(createReadModelFn !== undefined ? { createReadModelFn } : {}),
    nowFn: () => 1_000_000,
  });
}

// Assert the common safe headers are present and CORS is NOT opted into.
function assertSafeHeaders(r, contentType = "application/json; charset=utf-8") {
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  assert.ok(r.headers["content-security-policy"], "CSP set");
  assert.ok(!("access-control-allow-origin" in r.headers), "no CORS opt-in (no ACAO)");
  if (contentType !== null) assert.equal(r.headers["content-type"], contentType);
}

// =====================================================================
// KEY — the long-term link key is the only bearer, re-read on every request
// =====================================================================
test("KEY: /api/overview with no Authorization → 401 unauthorized, key never in body", async () => {
  const s = makeServer();
  const r = await drive(s.handler, { url: "/api/overview" });
  assert.equal(r.status, 401);
  assert.deepEqual(jsonOf(r), { error: "unauthorized" });
  assertSafeHeaders(r);
  assert.ok(!r.body.includes(s.token), "key never in body");
  assert.ok(!JSON.stringify(r.headers).includes(s.token), "key never in headers");
});

test("KEY: malformed Authorization (not 'Bearer ...') → 401", async () => {
  const s = makeServer();
  for (const h of [
    { authorization: s.token }, // missing scheme
    { authorization: "Basic " + s.token }, // wrong scheme
    { authorization: "Bearer" }, // no value
    { authorization: "Bearer  " }, // empty value
    { authorization: "bearer " + s.token }, // lowercase scheme is NOT accepted (strict)
  ]) {
    const r = await drive(s.handler, { url: "/api/overview", headers: h });
    assert.equal(r.status, 401, `401 for ${JSON.stringify(h)}`);
    assert.deepEqual(jsonOf(r), { error: "unauthorized" });
  }
});

test("KEY: a wrong key → 401 (constant-time compare, key never in body); the right key → 200", async () => {
  const s = makeServer();
  const wrong = await drive(s.handler, { url: "/api/overview", headers: { authorization: "Bearer " + "0".repeat(64) } });
  assert.equal(wrong.status, 401);
  assert.deepEqual(jsonOf(wrong), { error: "unauthorized" });
  assert.ok(!wrong.body.includes(s.token));
  const ok = await drive(s.handler, { url: "/api/overview", headers: { authorization: "Bearer " + s.token } });
  assert.equal(ok.status, 200);
  const health = await drive(s.handler, { url: "/health" });
  assert.equal(health.status, 200, "/health needs no bearer");
  // 145b: /health carries the instance nonce (the reuse check compares it).
  assert.deepEqual(jsonOf(health), { status: "ok", nonce: s.nonce });
  assert.match(s.nonce, /^[0-9a-f]{32}$/, "the nonce is 32 lowercase hex");
});

test("KEY CONTRACT (241): the file decides on EVERY request — a rotation takes effect at once, no restart, no caching", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-dash-rotate-"));
  const file = join(dir, "link.key");
  writeFileSync(file, KEY);
  try {
    const s = makeServer({ linkKeyFile: file });
    assert.equal(s.token, KEY, "the current key is the file's content");
    assert.equal((await drive(s.handler, { url: "/api/overview", headers: { authorization: `Bearer ${KEY}` } })).status, 200);

    // Rotate the file the way `wao dashboard --rotate-link` does (atomic replace).
    writeFileSync(`${file}.next`, KEY_B);
    const { renameSync } = await import("node:fs");
    renameSync(`${file}.next`, file);
    assert.equal((await drive(s.handler, { url: "/api/overview", headers: { authorization: `Bearer ${KEY}` } })).status, 401,
      "the OLD key is refused immediately after the rotation");
    assert.equal((await drive(s.handler, { url: "/api/overview", headers: { authorization: `Bearer ${KEY_B}` } })).status, 200,
      "the NEW key works without restarting anything");
    assert.equal(s.token, KEY_B, "the server reports the current key");

    // A missing or corrupt file authorizes nothing (fail closed).
    rmSync(file);
    assert.equal((await drive(s.handler, { url: "/api/overview", headers: { authorization: `Bearer ${KEY_B}` } })).status, 401,
      "no key file means no request is authorized");
    writeFileSync(file, "not-a-key");
    assert.equal((await drive(s.handler, { url: "/api/overview", headers: { authorization: `Bearer ${KEY_B}` } })).status, 401,
      "a corrupt key file means no request is authorized");
    assert.equal(s.token, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HOST GUARD (241): a wrong Host is 401 on EVERY route, even with the correct key", async () => {
  const s = makeServer();
  const auth = { authorization: `Bearer ${s.token}` };
  const routes = [
    "/api/overview", "/api/workers", "/api/attention", "/api/worker?runId=run_1",
    "/api/artifact?runId=run_1&commit=" + "c".repeat(40) + "&fileIndex=0",
    "/api/worker/activity?runId=run_1", "/api/worker/event?runId=run_1&seq=1&part=output",
    "/api/worker/stream?runId=run_1", "/api/session", "/v2/", "/v2/app.js", "/health", "/", "/unknown",
  ];
  for (const url of routes) {
    for (const host of ["attacker.example:18090", "localhost:18090", `127.0.0.1:1`, "", undefined]) {
      const r = await drive(s.handler, { url, headers: { ...auth, host } });
      assert.equal(r.status, 401, `${url} with Host ${JSON.stringify(host)} → 401`);
    }
    const ok = await drive(s.handler, { url, headers: auth });
    assert.notEqual(ok.status, 401, `${url}: the right Host is not refused`);
  }
});

test("FETCH METADATA (241): a data route accepts only same-origin (or NO Sec-Fetch-Site); a page entry also accepts none", async () => {
  const s = makeServer();
  const auth = { authorization: `Bearer ${s.token}` };
  const dataRoutes = [
    "/api/overview", "/api/workers", "/api/attention", "/api/worker?runId=run_1",
    "/api/artifact?runId=run_1&commit=" + "c".repeat(40) + "&fileIndex=0",
    "/api/worker/activity?runId=run_1", "/api/worker/event?runId=run_1&seq=1&part=output",
    "/api/worker/stream?runId=run_1",
  ];
  for (const url of dataRoutes) {
    for (const site of ["cross-site", "same-site", "none"]) {
      const r = await drive(s.handler, { url, headers: { ...auth, "sec-fetch-site": site } });
      assert.equal(r.status, 401, `${url} with Sec-Fetch-Site: ${site} → 401 even with the right key`);
    }
    const same = await drive(s.handler, { url, headers: { ...auth, "sec-fetch-site": "same-origin" } });
    assert.notEqual(same.status, 401, `${url}: same-origin passes the guard`);
    const absent = await drive(s.handler, { url, headers: auth });
    assert.notEqual(absent.status, 401, `${url}: a client without Fetch Metadata passes the guard`);
  }
  // 页面入口：书签/地址栏导航带 Sec-Fetch-Site: none，必须能打开（Host 仍然正确）。
  for (const url of ["/v2/", "/v2/app.js", "/v2/styles.css", "/"]) {
    const r = await drive(s.handler, { url, headers: { "sec-fetch-site": "none" } });
    assert.notEqual(r.status, 401, `${url}: a bookmark navigation is allowed`);
    assert.notEqual(r.status, 404, `${url}: the page entry exists`);
  }
  // 但页面入口的 Host 仍然要查（rebinding 的 HTML 也不给）。
  const badHost = await drive(s.handler, { url: "/v2/", headers: { "sec-fetch-site": "none", host: "attacker.example:18090" } });
  assert.equal(badHost.status, 401, "a page entry with the wrong Host is refused");
});

test("ROUTE (241): GET /api/session is the fixed 404 — the retired exchange route issues nothing", async () => {
  const s = makeServer();
  for (const headers of [{}, { authorization: `Bearer ${s.token}` }, { authorization: "Bearer " + "0".repeat(64) }, { "sec-fetch-site": "same-origin" }]) {
    const r = await drive(s.handler, { url: "/api/session", headers });
    assert.equal(r.status, 404, `no exchange route (headers: ${JSON.stringify(headers)})`);
    assert.deepEqual(jsonOf(r), { error: "not_found" });
    assert.ok(!r.body.includes(s.token));
  }
  for (const url of ["/api/session?x=1", "/api/session/"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 404, `${url} is just an unknown route`);
  }
});

// =====================================================================
// HOST / PORT — reject non-loopback host + invalid port BEFORE listen
// =====================================================================
test("HOST: only 127.0.0.1 accepted; any other host rejected before listen", () => {
  for (const host of ["0.0.0.0", "::1", "localhost", "192.168.1.1", "", "127.0.0.2"]) {
    assert.throws(
      () => makeServer({ host }),
      /host|loopback|127/i,
      `rejects host ${JSON.stringify(host)} before listen`,
    );
  }
  // Valid default + explicit loopback do not throw.
  assert.doesNotThrow(() => makeServer({}));
  assert.doesNotThrow(() => makeServer({ host: "127.0.0.1" }));
});

test("PORT: 0 or 1024..65535 accepted; anything else rejected before listen", () => {
  for (const port of [80, 443, 1023, 65536, 70000, -1, 1.5, "8080", NaN, Infinity, null]) {
    assert.throws(
      () => makeServer({ port }),
      /port/i,
      `rejects port ${JSON.stringify(port)} before listen`,
    );
  }
  for (const port of [0, 1024, 8080, 65535]) {
    assert.doesNotThrow(() => makeServer({ port }), `accepts port ${port}`);
  }
  // undefined port → default (0), no throw.
  assert.doesNotThrow(() => createOwnerDashboardServer({ runDir: "/x", linkKeyFile: KEY_FILE }));
});

// =====================================================================
// METHOD — GET only; everything else → 405 with Allow: GET
// =====================================================================
test("METHOD: non-GET → 405 with Allow: GET (incl. OPTIONS = no CORS)", async () => {
  const s = makeServer();
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    const r = await drive(s.handler, { method, url: "/api/overview", headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(r.status, 405, `${method} → 405`);
    assert.equal(r.headers.allow, "GET");
    assert.deepEqual(jsonOf(r), { error: "method_not_allowed" });
    assertSafeHeaders(r);
    // OPTIONS must NOT opt into CORS.
    assert.ok(!("access-control-allow-origin" in r.headers));
  }
});

// =====================================================================
// ROUTE — the retired entry redirects; unknown routes are fixed 404s
// =====================================================================
test("ROUTE (145a): / and /index.html → 302 /v2/ with safe headers and no body; the retired files and data routes are 404", async () => {
  const s = makeServer();
  for (const url of ["/", "/index.html"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 302, url);
    assert.equal(r.headers.location, "/v2/");
    assert.equal(r.body, "", "no body");
    assert.equal(Number(r.headers["content-length"]), 0);
    assertSafeHeaders(r);
    assert.ok(!JSON.stringify(r.headers).includes(s.token), "no key in the redirect");
  }
  // The v2 page is the one entry that serves HTML.
  const page = await drive(s.handler, { url: "/v2/" });
  assert.equal(page.status, 200);
  assert.equal(page.headers["content-type"], "text/html; charset=utf-8");
  assert.equal(page.headers["cache-control"], "no-store");
  // The retired assets and data routes are gone (fixed 404, no auth probe).
  for (const url of ["/app.js", "/styles.css", "/api/runs", "/api/activity", "/api/runs/extra"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 404, `${url} → 404`);
    assert.deepEqual(jsonOf(r), { error: "not_found" });
    assertSafeHeaders(r);
  }
  for (const url of ["/unknown", "/api/foo", "/api/"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 404, `${url} → 404`);
    assert.deepEqual(jsonOf(r), { error: "not_found" });
  }
});

// =====================================================================
// ROUTE (140c) — the three read-model routes are served (positive cases)
// =====================================================================
test("ROUTE (140c): /api/overview, /api/workers, /api/attention → 200; loading until refreshNow(), then ready", async () => {
  let refreshes = 0;
  const NOW = 1_000_000;
  const s = makeServer({
    createReadModelFn: () => ({
      refresh: async () => { refreshes += 1; },
      snapshot: ({ now }) => ({ generatedAt: new Date(now).toISOString(), projects: [], runs: [], consults: [] }),
    }),
  });
  const auth = { authorization: `Bearer ${s.token}` };
  const routes = ["/api/overview", "/api/workers", "/api/attention"];
  for (const url of routes) {
    const loading = await drive(s.handler, { url, headers: auth });
    assert.equal(loading.status, 200, `${url} → 200 (not 404)`);
    assert.deepEqual(jsonOf(loading), { status: "loading" }, "no data before the first refresh");
    assertSafeHeaders(loading);
    const unauthorized = await drive(s.handler, { url });
    assert.equal(unauthorized.status, 401, `${url} without bearer → 401`);
  }
  assert.equal(refreshes, 0, "nothing refreshes until listen() / refreshNow()");
  assert.equal(await s.refreshNow(), "ready");
  assert.equal(refreshes, 1);
  const generatedAt = new Date(NOW).toISOString();
  const overview = jsonOf(await drive(s.handler, { url: "/api/overview", headers: auth }));
  assert.equal(overview.status, "ready");
  assert.deepEqual(overview.counts, {
    running: 0, starting: 0,
    liveness: { terminal: 0, progress: 0, process_only: 0, silent: 0, unknown: 0 },
    verifying: 0, deliveryUnobservable: 0, decide: { open: 0, unknown: 0 }, anomalies: { open: 0, unknown: 0 },
  });
  assert.deepEqual(overview.projects, []);
  assert.deepEqual(overview.lanes, []);
  assert.deepEqual(jsonOf(await drive(s.handler, { url: "/api/workers", headers: auth })),
    { status: "ready", generatedAt, truncated: false, workers: [] });
  assert.deepEqual(jsonOf(await drive(s.handler, { url: "/api/attention", headers: auth })),
    { status: "ready", generatedAt, decide: [], anomalies: [], resolved: [], expired: [], openFailures: [] });
});

// =====================================================================
// CLOSED QUERY — no client-supplied paths / unknown keys
// =====================================================================
test("QUERY: NO client-supplied runDir/workspaceRoot — rejected as unknown params", async () => {
  const s = makeServer();
  const auth = { authorization: `Bearer ${s.token}` };
  for (const url of [
    "/api/overview?workspaceRoot=/evil",
    "/api/overview?runDir=/evil",
    "/api/workers?project=alpha&workspaceRoot=/evil",
    "/api/workers?host=0.0.0.0",
  ]) {
    const r = await drive(s.handler, { url, headers: auth });
    assert.equal(r.status, 400, `${url} → 400 (unknown param rejected)`);
    assert.deepEqual(jsonOf(r), { error: "bad_request" });
  }
});

// =====================================================================
// KEY never appears in ANY response body or header (sweep)
// =====================================================================
test("KEY: never present in any response body or header value across all outcomes", async () => {
  const s = makeServer();
  const auth = { authorization: `Bearer ${s.token}` };
  const cases = [
    { url: "/health" },
    { url: "/" }, // 302
    { url: "/v2" },
    { url: "/api/overview", headers: auth }, // 200 loading
    { url: "/api/overview" }, // 401
    { url: "/api/session" }, // 404 (retired)
    { url: "/api/workers?project=bad/slug", headers: auth }, // 400
    { url: "/nope" }, // 404
    { url: "/api/runs", headers: auth }, // 404 (retired)
    { method: "POST", url: "/api/overview", headers: auth }, // 405
  ];
  for (const c of cases) {
    const r = await drive(s.handler, c);
    assert.ok(!r.body.includes(s.token), `key absent from body (${c.method || "GET"} ${c.url})`);
    assert.ok(!JSON.stringify(r.headers).includes(s.token), `key absent from headers (${c.method || "GET"} ${c.url})`);
    assertSafeHeaders(r, null); // the content type differs per outcome (/v2 is HTML); only the safe headers are common
  }
});

test("NONCE AUTHORITY (241): an invalid randomBytesFn is rejected fail-closed before any side effect", () => {
  const bad = [
    () => Buffer.alloc(8),                   // fewer than 16 bytes for the nonce
    () => Buffer.alloc(0),                   // zero bytes
    () => 12345,                             // not bytes (number)
    () => "not-bytes",                       // not bytes (string)
    () => null,                              // not bytes (null)
    () => { throw new Error("no entropy"); },// generator throws
  ];
  for (const fn of bad) {
    assert.throws(
      () => makeServer({ randomBytesFn: fn }),
      /invalid|random source/i,
      `rejects generator: ${fn.toString().slice(0, 48)}`,
    );
  }
  // The nonce rides the same injected entropy (16 bytes → 32 lowercase hex).
  const ab = makeServer({ randomBytesFn: () => Buffer.alloc(16, 0xab) });
  assert.equal(ab.nonce, "ab".repeat(16));
  assert.match(ab.nonce, /^[0-9a-f]{32}$/);
});

test("CONFIG (241): unknown config keys are rejected before any side effect — removed legacy keys cannot silently return", () => {
  // The factory used to ignore unknown keys, so a test could pass workspaceRoot / knownAgentIds / token
  // and still pass. Every key that no longer exists must now fail closed instead of being accepted silently.
  for (const key of ["token", "workspaceRoot", "knownAgentIds", "getOwnerRunsFn", "getOwnerActivityFn", "summaryCache",
    "codesDir", "generation", "sessionTtlMs", "sessionMax"]) {
    assert.throws(
      () => createOwnerDashboardServer({ runDir: "/x", linkKeyFile: KEY_FILE, [key]: "whatever" }),
      /unknown owner dashboard config key/i,
      `${key} is rejected`,
    );
  }
  // The link key file is mandatory: without it the server could never authorize a request.
  assert.throws(() => createOwnerDashboardServer({ runDir: "/x" }), /linkKeyFile/i, "no key file → fail closed");
  assert.throws(() => createOwnerDashboardServer({ runDir: "/x", linkKeyFile: "" }), /linkKeyFile/i);
  // Every supported key is still accepted (the known-key set cannot drift away from this test).
  assert.doesNotThrow(() => createOwnerDashboardServer({
    runDir: "/x",
    env: {},
    host: "127.0.0.1",
    port: 0,
    randomBytesFn: (n) => Buffer.alloc(Math.max(n, 16), 0x01),
    nowFn: () => 1_000_000,
    loadAssetFn: (name) => Buffer.from(name),
    createReadModelFn: () => ({ refresh: async () => {}, snapshot: () => ({ generatedAt: "", projects: [], runs: [], consults: [] }) }),
    createWorkerStreamsFn: () => ({ full: () => false, open: async () => ({ ok: true }), closeAll: () => {} }),
    refreshIntervalMs: 5000,
    linkKeyFile: KEY_FILE,
  }), "all supported keys accepted");
});

// =====================================================================
// ARCHITECTURE — the pinned import set: node builtins + application services;
// no SDK/zod/commands. The list mirrors the module header ("Imports …").
// =====================================================================
test("ownerDashboardServer.js imports exactly the pinned set (node builtins + application services; no SDK/zod/commands)", async () => {
  const { readFileSync: rf } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const src = rf(join(fileURLToPath(new URL(".", import.meta.url)), "../..", "src", "ownerDashboardServer.js"), "utf8");
  // Multi-line `import {\n … \n} from "…";` declarations: anchor at line start, let the
  // clause span lines, and require the from-path to close the line.
  const sources = [...src.matchAll(/^import\s+(?:[\s\S]*?)\s+from\s+"([^"]+)";$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(sources, [
    "./application/dashboardLink.js", // 241: the long-term link key (the only bearer source)
    "./application/openFailures.js", // 270: the one unresolved-failure list (overview counts + History filter)
    "./application/ownerArtifact.js", // 141a: Git object reads (numstat, image bytes) for /api/worker + /api/artifact
    "./application/ownerAttention.js", // 140c: the attention derivation
    "./application/ownerReadModel.js", // 140c: the Owner read model
    "./application/ownerWorkerActivity.js", // 141c: the Owner activity projection (/api/worker/activity + /api/worker/event)
    "./application/ownerWorkerDetail.js", // 141a: the single-worker detail DTO
    "./application/ownerWorkerStream.js", // 144: the Activity event stream (/api/worker/stream)
    "./application/verificationGateView.js", // 255: read-only gate fact for the "verification queued" row state
    "./delivery.js", // isValidRunId (145a: the retired composition service used to re-export it)
    "./projectBuckets.js", // 140c: the project slug shape
    "node:crypto",
    "node:fs",
    "node:http",
    "node:path",
    "node:url",
  ]);
  assert.ok(!src.includes("@modelcontextprotocol/sdk"), "no SDK");
  assert.ok(!src.includes('from "zod"'), "no zod");
  assert.ok(!src.includes('from "./commands/'), "no commands/");
  assert.ok(!src.includes("application/ownerDashboard.js"), "145a: the retired composition service is not imported");
  assert.ok(!src.includes("runSummaryCache"), "145a: the legacy /api/runs summary cache is not imported");
  assert.ok(!src.includes("dashboardSession.js") && !src.includes("dashboardCodes.js"), "241: the session store and the start codes are gone");
});
