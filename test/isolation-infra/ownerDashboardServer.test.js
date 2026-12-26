// test/ownerDashboardServer.test.js
//
// The ownerDashboardServer loopback HTTP boundary (M12-8C; batch 145a retired the
// legacy UI and its two data routes; batch 272 removed the long-term link key — there is NO
// credential at all: any local browser opens the page and reads the data).
//
// The server is tested via its request HANDLER directly with a fake req/res (no
// real socket, no git) so every boundary rule is asserted
// deterministically:
//   - strict Host on EVERY route (a DNS-rebinding request is refused),
//   - Sec-Fetch-Site: same-origin (or absent) on every data route; the /v2 page entry
//     accepts a bookmark navigation (Sec-Fetch-Site: none) — both with the right Host,
//   - bind 127.0.0.1 only + port 0|1024..65535, any other host/port rejected BEFORE listen,
//   - GET only (other methods → 405), unknown route → fixed 404,
//   - 145a: the retired "/" and "/index.html" answer 302 → /v2/ (empty body, safe headers);
//     the retired UI files and /api/runs + /api/activity are gone,
//   - mandatory safe headers (no-store/nosniff/no-referrer/CSP) and NO CORS opt-in.
//
// Batch 140c: the three read-model routes /api/overview, /api/workers and
// /api/attention are positive cases here; their full contract — closed
// query set, loading → ready → stale, DTO whitelists, the refresh chain, close()
// — lives in ownerDashboardApi.test.js. The import contract below pins the
// server's exact import set.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { defaultControlIo } from "../../src/application/dashboardControl.js";

const PORT = 18090;
const HOST = `127.0.0.1:${PORT}`;
const HERE = join(fileURLToPath(new URL(".", import.meta.url)));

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

// Build a server with deterministic config. No credential exists (batch 272).
function makeServer({ host, port, randomBytesFn, createReadModelFn } = {}) {
  return createOwnerDashboardServer({
    runDir: "/server/owned/runs",
    env: {},
    port: port === undefined ? PORT : port,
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
// NO CREDENTIAL — every data route answers a local browser directly
// =====================================================================
test("NO KEY (272): /api/overview works with no credential and no storage; /health carries the instance nonce", async () => {
  const s = makeServer();
  const overview = await drive(s.handler, { url: "/api/overview" });
  assert.equal(overview.status, 200);
  assert.deepEqual(jsonOf(overview), { status: "loading" }, "no data before the first refresh, but no auth wall either");
  assertSafeHeaders(overview);
  const health = await drive(s.handler, { url: "/health" });
  assert.equal(health.status, 200, "/health works");
  assert.deepEqual(jsonOf(health), { status: "ok", nonce: s.nonce });
  assert.match(s.nonce, /^[0-9a-f]{32}$/, "the nonce is 32 lowercase hex");
  assert.equal("token" in s, false, "the server exposes no credential any more");
});

test("HOST GUARD (272): a wrong Host is 401 on EVERY route", async () => {
  const s = makeServer();
  const routes = [
    "/api/overview", "/api/workers", "/api/attention", "/api/worker?runId=run_1",
    "/api/artifact?runId=run_1&commit=" + "c".repeat(40) + "&fileIndex=0",
    "/api/worker/activity?runId=run_1", "/api/worker/event?runId=run_1&seq=1&part=output",
    "/api/worker/stream?runId=run_1", "/api/session", "/v2/", "/v2/app.js", "/health", "/", "/unknown",
  ];
  for (const url of routes) {
    for (const host of ["attacker.example:18090", "127.0.0.1:1", "", undefined]) {
      const r = await drive(s.handler, { url, headers: { host } });
      assert.equal(r.status, 401, `${url} with Host ${JSON.stringify(host)} → 401`);
    }
    const ok = await drive(s.handler, { url });
    assert.notEqual(ok.status, 401, `${url}: the right Host is not refused`);
  }
});

test("LOCALHOST (272): a page entry typed as localhost redirects to the one 127.0.0.1 address; everything else under that name stays 401", async () => {
  const s = makeServer();
  const headers = { host: "localhost:18090", "sec-fetch-site": "none" };
  for (const url of ["/", "/index.html", "/v2", "/v2/", "/v2/?x=1"]) {
    const r = await drive(s.handler, { url, headers });
    assert.deepEqual([r.status, r.headers.location], [302, "http://127.0.0.1:18090/v2/"], url);
  }
  for (const url of ["/api/overview", "/v2/app.js", "/health", "/unknown", "/v2/../", "//v2/"]) {
    assert.equal((await drive(s.handler, { url, headers })).status, 401, url);
  }
  for (const host of ["localhost:1", "localhost", "localhost.attacker.example:18090"]) {
    assert.equal((await drive(s.handler, { url: "/v2/", headers: { host } })).status, 401, host);
  }
});

test("FETCH METADATA (272): a data route accepts only same-origin (or NO Sec-Fetch-Site); a page entry also accepts none", async () => {
  const s = makeServer();
  const dataRoutes = [
    "/api/overview", "/api/workers", "/api/attention", "/api/worker?runId=run_1",
    "/api/artifact?runId=run_1&commit=" + "c".repeat(40) + "&fileIndex=0",
    "/api/worker/activity?runId=run_1", "/api/worker/event?runId=run_1&seq=1&part=output",
    "/api/worker/stream?runId=run_1",
  ];
  // Bad parameters and odd spellings that collapse onto a data path meet the guard first as well.
  const collapsed = ["/x/../api/overview", "//x/api/overview", "/api\\overview", "http://attacker.example/api/overview"];
  for (const url of [...collapsed, "/api/overview?bad=1", "/api/worker/stream?bad=1"]) {
    assert.equal((await drive(s.handler, { url, headers: { "sec-fetch-site": "cross-site" } })).status, 401, url);
    assert.equal((await drive(s.handler, { url, headers: { host: "attacker.example:18090" } })).status, 401, url);
  }
  for (const url of [...dataRoutes, "/api/any-later-route"]) {
    for (const site of ["cross-site", "same-site", "none"]) {
      const r = await drive(s.handler, { url, headers: { "sec-fetch-site": site } });
      assert.equal(r.status, 401, `${url} with Sec-Fetch-Site: ${site} → 401`);
      assert.ok(!("access-control-allow-origin" in r.headers), "and no CORS header");
    }
    const same = await drive(s.handler, { url, headers: { "sec-fetch-site": "same-origin" } });
    assert.notEqual(same.status, 401, `${url}: same-origin passes the guard`);
    const absent = await drive(s.handler, { url });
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

// =====================================================================
// HOST / PORT — lan:false rejects every non-loopback host BEFORE listen;
// lan:true binds ONLY the explicit wildcard 0.0.0.0
// =====================================================================
test("HOST: lan:false still binds only 127.0.0.1; any other host rejected before listen", () => {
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

test("HOST (LAN): lan:true defaults to — and ONLY accepts — the explicit IPv4 0.0.0.0; lanHost needs lan, and a valid LAN IPv4", () => {
  // lan:true 的缺省 host 就是 0.0.0.0（不绑未指定地址以外的任何东西）。
  assert.doesNotThrow(() => createOwnerDashboardServer({ runDir: "/x", lan: true, loadAssetFn: (name) => Buffer.from(name) }));
  assert.doesNotThrow(() => createOwnerDashboardServer({ runDir: "/x", lan: true, host: "0.0.0.0", loadAssetFn: (name) => Buffer.from(name) }));
  for (const host of ["127.0.0.1", "::1", "localhost", "192.168.1.1", ""]) {
    assert.throws(
      () => createOwnerDashboardServer({ runDir: "/x", lan: true, host, loadAssetFn: (name) => Buffer.from(name) }),
      /host|0\.0\.0\.0/i,
      `lan:true rejects host ${JSON.stringify(host)}`,
    );
  }
  // lanHost：只在 lan:true 下有意义，形状按合法局域网 IPv4 fail-closed。
  for (const bad of ["not-an-ip", "127.0.0.1", "192.168.001.005", 42]) {
    assert.throws(
      () => createOwnerDashboardServer({ runDir: "/x", lan: true, lanHost: bad, loadAssetFn: (name) => Buffer.from(name) }),
      /lanHost/i,
      `lanHost ${JSON.stringify(bad)} is rejected`,
    );
  }
  assert.throws(
    () => createOwnerDashboardServer({ runDir: "/x", lanHost: "192.168.1.1", loadAssetFn: (name) => Buffer.from(name) }),
    /lanHost/i,
    "lanHost without lan:true is rejected",
  );
  assert.doesNotThrow(() => createOwnerDashboardServer({ runDir: "/x", lan: true, lanHost: "192.168.1.1", loadAssetFn: (name) => Buffer.from(name) }));
  assert.throws(
    () => createOwnerDashboardServer({ runDir: "/x", networkInterfacesFn: "nope", loadAssetFn: (name) => Buffer.from(name) }),
    /networkInterfacesFn/i,
    "a non-function networkInterfacesFn is rejected",
  );
  // lan 不是布尔也 fail-closed。
  assert.throws(
    () => createOwnerDashboardServer({ runDir: "/x", lan: "yes", loadAssetFn: (name) => Buffer.from(name) }),
    /lan/i,
  );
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
  assert.doesNotThrow(() => createOwnerDashboardServer({ runDir: "/x" }));
});

// =====================================================================
// METHOD — GET only; everything else → 405 with Allow: GET
// =====================================================================
test("METHOD: non-GET → 405 with Allow: GET (incl. OPTIONS = no CORS)", async () => {
  const s = makeServer();
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]) {
    const r = await drive(s.handler, { method, url: "/api/overview" });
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
  const routes = ["/api/overview", "/api/workers", "/api/attention"];
  for (const url of routes) {
    const loading = await drive(s.handler, { url });
    assert.equal(loading.status, 200, `${url} → 200 (not 404)`);
    assert.deepEqual(jsonOf(loading), { status: "loading" }, "no data before the first refresh");
    assertSafeHeaders(loading);
  }
  assert.equal(refreshes, 0, "nothing refreshes until listen() / refreshNow()");
  assert.equal(await s.refreshNow(), "ready");
  assert.equal(refreshes, 1);
  const generatedAt = new Date(NOW).toISOString();
  const overview = jsonOf(await drive(s.handler, { url: "/api/overview" }));
  assert.equal(overview.status, "ready");
  assert.deepEqual(overview.counts, {
    running: 0, starting: 0,
    liveness: { terminal: 0, progress: 0, process_only: 0, silent: 0, unknown: 0 },
    verifying: 0, deliveryUnobservable: 0, decide: { open: 0, unknown: 0 }, anomalies: { open: 0, unknown: 0 },
  });
  assert.deepEqual(overview.projects, []);
  assert.deepEqual(overview.lanes, []);
  assert.deepEqual(jsonOf(await drive(s.handler, { url: "/api/workers" })),
    { status: "ready", generatedAt, truncated: false, workers: [] });
  assert.deepEqual(jsonOf(await drive(s.handler, { url: "/api/attention" })),
    { status: "ready", generatedAt, decide: [], anomalies: [], resolved: [], expired: [], openFailures: [] });
});

// =====================================================================
// CLOSED QUERY — no client-supplied paths / unknown keys
// =====================================================================
test("QUERY: NO client-supplied runDir/workspaceRoot — rejected as unknown params", async () => {
  const s = makeServer();
  for (const url of [
    "/api/overview?workspaceRoot=/evil",
    "/api/overview?runDir=/evil",
    "/api/workers?project=alpha&workspaceRoot=/evil",
    "/api/workers?host=0.0.0.0",
  ]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 400, `${url} → 400 (unknown param rejected)`);
    assert.deepEqual(jsonOf(r), { error: "bad_request" });
  }
});

// =====================================================================
// SAFE HEADERS across every outcome (no credential exists any more)
// =====================================================================
test("SAFE HEADERS: present on every outcome; no CORS header anywhere", async () => {
  const s = makeServer();
  const cases = [
    { url: "/health" },
    { url: "/" }, // 302
    { url: "/v2" },
    { url: "/api/overview" }, // 200 loading
    { url: "/v2/", headers: { host: "attacker.example:18090" } }, // 401 (Host)
    { url: "/api/overview", headers: { "sec-fetch-site": "cross-site" } }, // 401 (Sec-Fetch-Site)
    { url: "/v2/", headers: { host: "localhost:18090" } }, // 302 to 127.0.0.1
    { url: "/api/workers?project=bad/slug" }, // 400
    { url: "/nope" }, // 404
    { url: "/api/runs" }, // 404 (retired)
    { method: "POST", url: "/api/overview" }, // 405
  ];
  for (const c of cases) {
    const r = await drive(s.handler, c);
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

test("CONFIG (272): unknown config keys are rejected before any side effect — removed legacy keys cannot silently return", () => {
  // The factory used to ignore unknown keys, so a test could pass workspaceRoot / knownAgentIds / token
  // and still pass. Every key that no longer exists must now fail closed instead of being accepted silently.
  for (const key of ["token", "linkKeyFile", "workspaceRoot", "knownAgentIds", "getOwnerRunsFn", "getOwnerActivityFn", "summaryCache",
    "codesDir", "generation", "sessionTtlMs", "sessionMax"]) {
    assert.throws(
      () => createOwnerDashboardServer({ runDir: "/x", [key]: "whatever" }),
      /unknown owner dashboard config key/i,
      `${key} is rejected`,
    );
  }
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
    quotaBoard: { read: async () => ({ refreshing: false, readAt: null, subscriptions: [], laneBrands: {} }), close: () => {} },
    lan: false,
    lanHost: null,
    networkInterfacesFn: () => ({}),
  }), "all supported keys accepted");
  // The quota board must be a real { read, close } service: anything else fails closed
  // before any side effect (the serve command builds the real one from config.registry).
  for (const bad of ["x", null, 42, {}, { read: "nope" }, { close: () => {} }, { read: () => {} }]) {
    assert.throws(
      () => createOwnerDashboardServer({ runDir: "/x", quotaBoard: bad }),
      /invalid quotaBoard/i,
      `invalid quotaBoard rejected: ${JSON.stringify(bad) ?? String(bad)}`,
    );
  }
});

// =====================================================================
// 二维码批 — /v2/qr.js：静态表里的唯一虚拟资产（字节来自 src/platform/qr.js）
// =====================================================================
test("QR ASSET: /v2/qr.js serves the src/platform/qr.js bytes as text/javascript with the /v2 CSP", async () => {
  const s = makeServer();
  const r = await drive(s.handler, { url: "/v2/qr.js" });
  assert.equal(r.status, 200);
  assertSafeHeaders(r, "text/javascript; charset=utf-8");
  assert.equal(r.headers["content-security-policy"].includes("img-src 'self' data: blob:"), true, "/v2 files carry the one relaxed CSP");
  const platformBytes = readFileSync(join(HERE, "..", "..", "src", "platform", "qr.js"), "utf8");
  assert.equal(r.body, platformBytes, "the served bytes are the shared encoder, byte for byte");
  assert.equal(Number(r.headers["content-length"]), Buffer.byteLength(platformBytes));
  // 原始路径必须干净（与其他 /v2 资产同一道闸）；别的写法一律 404。
  assert.equal((await drive(s.handler, { url: "/v2/QR.js" })).status, 404);
  assert.equal((await drive(s.handler, { url: "/v2/qr.js/x" })).status, 404);
  // 注入 loadAssetFn 的世界照旧按 "v2/qr.js" 取（虚拟名对加载器透明）。
  const asked = [];
  createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, port: PORT, nowFn: () => 1_000_000,
    loadAssetFn: (name) => { asked.push(name); return Buffer.from(`/* ${name} */`); },
  });
  assert.ok(asked.includes("v2/qr.js"), "the injected loader is asked for v2/qr.js");
});

// =====================================================================
// 二维码批 — defaultControlIo().lanInfo 透传一次性票据与到期时刻
// =====================================================================
test("lanInfo passthrough: the /api/lan ticket and expiresAt reach the CLI seam; an old instance without them reads as null", async (t) => {
  const LAN_IP = "192.168.50.23";
  const CLOCK = 1_700_000_000_000;
  const server = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, lan: true, port: 0,
    networkInterfacesFn: () => ({ "Wi-Fi": [{ family: "IPv4", internal: false, address: LAN_IP }] }),
    createReadModelFn: () => ({ refresh: async () => {}, snapshot: () => ({ generatedAt: "2026-01-01T00:00:00.000Z", projects: [], runs: [], consults: [] }) }),
    createWorkerStreamsFn: () => ({ full: () => false, open: async () => ({ ok: true }), closeAll: () => {} }),
    nowFn: () => CLOCK,
  });
  t.after(() => server.close());
  const { port } = await server.listen();
  const io = defaultControlIo();
  const info = await io.lanInfo(port);
  assert.equal(info.enabled, true);
  assert.equal(info.lanHost, LAN_IP);
  assert.match(info.passcode, /^[23456789abcdefghjkmnpqrstuvwxyz]{4}-[23456789abcdefghjkmnpqrstuvwxyz]{4}$/);
  assert.match(info.ticket, /^[0-9a-f]{32}$/, "the one-shot ticket rides the seam");
  assert.equal(info.expiresAt, CLOCK + 600_000, "10 minutes");
  // 旧实例（没有这两个字段）如实读作 null，不编造。
  const plain = await io.lanInfo(port);
  assert.equal(typeof plain.ticket, "string");
  const staleIo = defaultControlIo();
  const fakeResponse = { ok: true, json: async () => ({ enabled: true, lanHost: LAN_IP, passcode: "abcd-2345", candidates: [] }) };
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = async () => fakeResponse;
  const legacy = await staleIo.lanInfo(port);
  assert.deepEqual({ ticket: legacy.ticket, expiresAt: legacy.expiresAt }, { ticket: null, expiresAt: null }, "a legacy instance reads as null/null");
});

// =====================================================================
// ARCHITECTURE — the pinned import set: node builtins + application services;
// no SDK/zod/commands. The list mirrors the module header ("Imports …").
// =====================================================================
test("ownerDashboardServer.js imports exactly the pinned set (node builtins + application services; no SDK/zod/commands)", async () => {
  const src = readFileSync(join(HERE, "..", "..", "src", "ownerDashboardServer.js"), "utf8");
  // Multi-line `import {\n … \n} from "…";` declarations: anchor at line start, let the
  // clause span lines, and require the from-path to close the line.
  const sources = [...src.matchAll(/^import\s+(?:[\s\S]*?)\s+from\s+"([^"]+)";$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(sources, [
    "./application/dashboardLanAuth.js", // LAN: the in-memory passcode/ticket/session store
    "./application/openFailures.js", // 270: the one unresolved-failure list (overview counts + History filter)
    "./application/ownerArtifact.js", // 141a: Git object reads (numstat, image bytes) for /api/worker + /api/artifact
    "./application/ownerAttention.js", // 140c: the attention derivation
    "./application/ownerPeriod.js", // period: the History page's /api/period aggregation
    "./application/ownerReadModel.js", // 140c: the Owner read model
    "./application/ownerWorkerActivity.js", // 141c: the Owner activity projection (/api/worker/activity + /api/worker/event)
    "./application/ownerWorkerDetail.js", // 141a: the single-worker detail DTO
    "./application/ownerWorkerStream.js", // 144: the Activity event stream (/api/worker/stream)
    "./application/quotaBoard.js", // the Lanes page: /api/quota's all-empty answer when no registry is configured
    "./application/verificationGateView.js", // 255: read-only gate fact for the "verification queued" row state
    "./delivery.js", // isValidRunId (145a: the retired composition service used to re-export it)
    "./platform/lanAddress.js", // LAN: multi-NIC selection + the LAN IPv4 shape (shared layer)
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
  assert.ok(!src.includes("dashboardLink.js"), "272: the long-term link key module is gone");
  // LAN 批：凭据只存内存——服务不许再引入任何落盘的口令/票据存储。
  assert.ok(!src.includes("writeFileSync") && !src.includes("appendFile"), "LAN: the server never writes files (credentials are in-memory only)");
});
