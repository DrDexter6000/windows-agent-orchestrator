// test/isolation-infra/ownerDashboardV2.test.js
//
// Batch 142 (decision 0131 A3): the new Owner dashboard front end at /v2 — top bar,
// three-page navigation, EN/中 string table, Overview and Attention. Batch 143a adds the Workers page and
// the worker side panel: their own tests are in ownerDashboardV2Workers.test.js; the guards here
// (closed endpoint set, one fetch, no markup parsing, CSP, static table) cover every v2 module.
//
// Sections:
//   S  server   /v2 routes: status, MIME, headers, closed route table, 404 forms,
//               the retired legacy entry (302 → /v2/), data routes need no credential at all (272)
//   P  pure     string table, formatting, page fragment, cycle commit, last-visit
//               window, Overview / Attention view models (no DOM)
//   V  views    the DOM builders, run against a tiny in-memory DOM
//   G  guards   closed endpoint set, one network call, no markup parsing, no
//               inline handlers, closed static table, contrast, fonts (the motion guard
//               moved to ownerDashboardV2Activity.test.js in batch 143b)
//
// Deterministic and dependency-free: no network, no browser, no runtime.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { WINDOW_ICONS } from "../../src/owner-dashboard/v2/brands.js";
import * as i18n from "../../src/owner-dashboard/v2/i18n.js";
import * as model from "../../src/owner-dashboard/v2/model.js";
import * as api from "../../src/owner-dashboard/v2/api.js";
import * as workers from "../../src/owner-dashboard/v2/workers.js";
import * as store from "../../src/owner-dashboard/v2/store.js";
import { cardsOpen } from "./ownerDashboardV2PanoWorld.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const SRC = join(ROOT, "src", "owner-dashboard");
const V2 = join(SRC, "v2");
const read = (...parts) => readFileSync(join(SRC, ...parts), "utf8");
const readV2 = (name) => read("v2", name);
// 二维码批：/v2/qr.js 是唯一的虚拟资产——磁盘上没有这个文件，字节来自
// src/platform/qr.js（服务端 loadStaticAssets 的唯一例外）。字节的对照读它。
const readPlatform = (name) => readFileSync(join(ROOT, "src", "platform", name), "utf8");
const servedBytesOf = (name) => (name === "qr.js" ? readPlatform("qr.js") : readV2(name));

const V2_JS = [
  "activity.js", "activityview.js", "app.js", "api.js", "artifacts.js", "brands.js", "detail.js", "i18n.js", "markdown.js", "model.js", "qr.js", "sidebarview.js", "store.js", "views.js", "workers.js", "workersview.js",
];
const V2_FILES = ["index.html", "styles.css", ...V2_JS];
// 磁盘上真实存在的 v2 文件（不含虚拟的 qr.js）：目录清点用。
const V2_DISK_FILES = V2_FILES.filter((name) => name !== "qr.js");
const JS_TYPE = "text/javascript; charset=utf-8";
const CSS_TYPE = "text/css; charset=utf-8";
const HTML_TYPE = "text/html; charset=utf-8";

// ===== fake request/response drive (the same shape the other dashboard tests use) =====

const TEST_PORT = 18093;
const TEST_HOST = `127.0.0.1:${TEST_PORT}`;
function drive(handler, { method = "GET", url = "/", headers = {} } = {}) {
  const req = { method, url, headers: { host: TEST_HOST, ...headers } };
  const state = { statusCode: 200, headers: {}, body: "", ended: false };
  const res = {
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    writeHead(status) { state.statusCode = status; },
    write(c) { state.body += typeof c === "string" ? c : Buffer.from(c).toString("utf8"); },
    end(c) { if (c !== undefined) this.write(c); state.ended = true; },
    getHeader(k) { return state.headers[String(k).toLowerCase()]; },
  };
  return Promise.resolve(handler(req, res)).then(() => ({
    status: state.statusCode, headers: state.headers, body: state.body,
  }));
}

function makeServer(extra = {}) {
  return createOwnerDashboardServer({
    runDir: "/server/owned/runs",
  port: TEST_PORT,
    env: {},
    nowFn: () => 1_000_000,
    ...extra,
  });
}

function assertSafeHeaders(r, contentType) {
  assert.equal(r.headers["cache-control"], "no-store", "no-store");
  assert.equal(r.headers["x-content-type-options"], "nosniff", "nosniff");
  assert.equal(r.headers["referrer-policy"], "no-referrer", "no-referrer");
  assert.ok(r.headers["content-security-policy"], "CSP set");
  assert.ok(!("access-control-allow-origin" in r.headers), "no CORS opt-in");
  if (contentType) assert.equal(r.headers["content-type"], contentType);
}

// =====================================================================
// S) SERVER
// =====================================================================

test("S1 /v2 and /v2/ serve v2/index.html as text/html with the base safe headers", async () => {
  const s = makeServer();
  const file = readV2("index.html");
  for (const url of ["/v2", "/v2/", "/v2?x=1", "/v2/?x=1"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 200, url);
    assertSafeHeaders(r, HTML_TYPE);
    assert.equal(r.body, file, `${url} serves the real v2/index.html bytes`);
    assert.equal(Number(r.headers["content-length"]), Buffer.byteLength(file));
  }
  // 145a: "/" no longer serves a page — it points at this one (S6).
  assert.equal((await drive(s.handler, { url: "/" })).status, 302);
});

test("S2 every v2 module and the stylesheet has one fixed route: status, MIME, exact bytes (qr.js: the shared platform bytes)", async () => {
  const s = makeServer();
  for (const name of V2_FILES.filter((f) => f !== "index.html")) {
    const r = await drive(s.handler, { url: `/v2/${name}` });
    assert.equal(r.status, 200, name);
    assertSafeHeaders(r, name.endsWith(".css") ? CSS_TYPE : JS_TYPE);
    assert.equal(r.body, servedBytesOf(name), `${name}: real bytes`);
    assert.equal(Number(r.headers["content-length"]), Buffer.byteLength(servedBytesOf(name)));
  }
});

test("S3 the static table is a closed set: source routes, loaded names and the v2 directory listing agree", () => {
  const server = readFileSync(join(ROOT, "src", "ownerDashboardServer.js"), "utf8");
  const table = server.slice(server.indexOf("const STATIC_ASSETS"), server.indexOf("// Preload the fixed assets"));
  const routes = [...table.matchAll(/route: "([^"]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(routes, [
    "/v2", "/v2/", "/v2/activity.js", "/v2/activityview.js", "/v2/api.js", "/v2/app.js", "/v2/artifacts.js", "/v2/brands.js", "/v2/detail.js", "/v2/i18n.js", "/v2/markdown.js", "/v2/model.js", "/v2/qr.js", "/v2/sidebarview.js",
    "/v2/store.js", "/v2/styles.css", "/v2/views.js", "/v2/workers.js", "/v2/workersview.js",
  ].sort(), "exactly the v2 routes (/v2/qr.js is the virtual one); /v2/index.html is not a route and no legacy asset is served");
  // The loader is asked for exactly these file names (once each, however many routes share one).
  const asked = [];
  makeServer({ loadAssetFn: (name) => { asked.push(name); return Buffer.from(`/* ${name} */`); } });
  assert.deepEqual([...asked].sort(), V2_FILES.map((f) => `v2/${f}`).sort());
  // Nothing in the v2 directory is left unserved, and nothing served is missing on disk
  // (二维码批: the one exception is the virtual /v2/qr.js, whose bytes live in src/platform/).
  assert.deepEqual(readdirSync(V2).sort(), [...V2_DISK_FILES].sort(), "the v2 directory holds exactly the served files (qr.js is virtual)");
});

test("S4 traversal, case variants, an extra path level and unlisted names are 404", async () => {
  const s = makeServer();
  const cases = [
    "/v2/index.html", "/v2/index.html/",
    "/V2", "/V2/", "/v2/APP.JS", "/v2/App.js", "/v2/Model.js", "/v2/STYLES.CSS", "/v2/Styles.css",
    "/v2/app.js/", "/v2/app.js.map", "/v2/app.js.bak", "/v2/_app.js",
    "/v2/x/app.js", "/v2/v2/app.js", "/v2//app.js", "/v2/js/app.js", "/v2/assets/model.js",
    "/v2/other.js", "/v2/README.md", "/v2/package.json", "/v2/favicon.ico",
    "/v2/%2e%2e/%2e%2e/etc/passwd",   // collapses to /etc/passwd
    "/v2/..%2fapp.js", "/v2/%2e%2e%2fapp.js", "/v2%2fapp.js", "/v2%2Fapp.js",
    "/v2/app%2ejs", "/v2/%61pp.js",  // percent-encoded letters are different keys
    "/v22", "/v2x", "/v3", "/v2.html",
  ];
  for (const url of cases) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 404, `${url} → 404`);
    assert.deepEqual(JSON.parse(r.body), { error: "not_found" }, url);
    assertSafeHeaders(r, "application/json; charset=utf-8");
  }
});

test("S5 forms the URL parser collapses onto an asset (dot segments, encoded dots, backslashes) are 404 for /v2 — the retired legacy paths reach no file", async () => {
  const s = makeServer();
  const collapsing = [
    "/v2/app.js/..",        // -> /v2/        (the v2 page)
    "/v2/../app.js",        // -> /app.js     (the LEGACY script, reached through /v2)
    "/v2/./app.js", "/v2/a/../app.js", "/v2/../v2/app.js", "/./v2/app.js", "/app.js/../v2/app.js", "/v2/app.js/./..",
    "/v2/.", "/v2/..", "/v2/../", "/v2/../index.html",
    "/v2/%2e/app.js", "/v2/%2E%2E/app.js", "/v2/%2e%2e/app.js", "/v2/a/%2e%2e/app.js",
    "/v2\\app.js", "/v2/\\app.js", "/v2/..\\app.js",
    // A backslash right after /v2 turns into a slash when the URL is parsed: the path can then climb out of /v2
    // onto the LEGACY assets ("/v2\..\app.js" parses to "/app.js"). Encoded backslashes are the same boundary.
    "/v2\\..\\app.js", "/v2\\..\\index.html", "/v2\\..\\", "/v2\\app.js\\..", "/v2\\", "/v2%5C..%5Capp.js", "/v2%5c..%5capp.js", "/v2/..%5Capp.js", "/v2%5C",
    "/v2/%2e%2e/%2e%2e/etc/passwd", "/v2/../../package.json",
    // 145a 修正一：原始路径以多个斜杠开头时，URL 解析器会把 //v2 当成 authority；这些形态同样
    // 不得落到 /v2 之外的 redirect / health / 文件。
    "//v2/../app.js", "//v2/../v2/app.js", "//v2/app.js", "///v2/app.js", "//v2//app.js", "//v2/../index.html", "//v2/../health",
  ];
  for (const url of collapsing) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 404, `${url} → 404`);
    assert.deepEqual(JSON.parse(r.body), { error: "not_found" }, url);
    assertSafeHeaders(r, "application/json; charset=utf-8");
  }
  // A clean path still works, with or without a query (the query is not part of the path).
  for (const url of ["/v2", "/v2/", "/v2/app.js", "/v2/styles.css", "/v2/app.js?x=1", "/v2?a=b#frag"]) {
    assert.equal((await drive(s.handler, { url })).status, 200, url);
  }
  // The retired legacy paths reach no file: a collapse onto the old "/" is the redirect (S6), and the old
  // assets are not served at all.
  const collapsedHome = await drive(s.handler, { url: "/app.js/.." });
  assert.equal(collapsedHome.status, 302);
  assert.equal(collapsedHome.headers.location, "/v2/");
  assert.equal((await drive(s.handler, { url: "/./app.js" })).status, 404);
  assert.equal((await drive(s.handler, { url: "/index.html/.." })).status, 302);
});
test("S6 (145a) the legacy UI is retired: / and /index.html answer 302 to /v2/ (empty body, safe headers, no token); its assets and data routes are gone", async () => {
  const s = makeServer();
  for (const url of ["/", "/index.html", "/?x=1", "/index.html?x=1"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 302, url);
    assert.equal(r.headers.location, "/v2/", `${url}: Location is exactly the new entry`);
    assert.equal(r.body, "", `${url}: no body (the browser keeps the fragment across the redirect)`);
    assert.equal(Number(r.headers["content-length"]), 0, `${url}: content-length 0`);
    assertSafeHeaders(r);
    assert.ok(!("access-control-allow-origin" in r.headers), `${url}: no CORS opt-in`);
  }
  // The retired UI files are no longer served, and the old data routes are the fixed 404 (no auth probe).
  for (const url of ["/app.js", "/styles.css", "/api/runs", "/api/activity", "/api/runs?limit=1", "/api/activity?runId=run_x"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 404, url);
    assert.deepEqual(JSON.parse(r.body), { error: "not_found" }, url);
    assertSafeHeaders(r);
  }
  // The one entry that serves the page is /v2/.
  assert.equal((await drive(s.handler, { url: "/v2/" })).status, 200);
});

test("S7 (272) no credential: a fresh browser opens the page and reads EVERY data route; the Host / Sec-Fetch-Site guard still refuses", async () => {
  const s = makeServer();
  for (const url of ["/v2", "/v2/", ...V2_JS.map((f) => `/v2/${f}`), "/v2/styles.css"]) {
    assert.equal((await drive(s.handler, { url })).status, 200, `${url} without auth`);
  }
  // GET-only routes that answer before publication: loading (200), never an auth wall.
  for (const url of ["/api/overview", "/api/workers", "/api/attention", "/api/worker?runId=run_1", "/api/worker/activity?runId=run_1"]) {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 200, `${url} without any credential`);
    assert.deepEqual(JSON.parse(r.body), { status: "loading" });
  }
  // Routes that need published data answer their own fixed 404 (never 401).
  for (const url of ["/api/worker/event?runId=run_1&seq=1&part=output", "/api/artifact?runId=run_1&commit=" + "c".repeat(40) + "&fileIndex=0", "/api/worker/stream?runId=run_1"]) {
    assert.equal((await drive(s.handler, { url })).status, 404, `${url} is neither an auth wall nor a 200`);
  }
  // The request-level guard is what remains: wrong Host, and a data route's non-same-origin Fetch Metadata.
  const badHost = await drive(s.handler, { url: "/api/overview", headers: { host: "attacker.example:1" } });
  assert.deepEqual([badHost.status, JSON.parse(badHost.body)], [401, { error: "unauthorized" }]);
  for (const site of ["cross-site", "same-site", "none"]) {
    const r = await drive(s.handler, { url: "/api/overview", headers: { "sec-fetch-site": site } });
    assert.equal(r.status, 401, `Sec-Fetch-Site: ${site} refused on a data route`);
  }
  assert.equal((await drive(s.handler, { url: "/v2/", headers: { "sec-fetch-site": "none" } })).status, 200, "the page entry accepts a bookmark navigation");
});

test("S8 the v2 page has the base CSP plus ONE thing (img-src blob:): no inline script/style, no eval, no wildcard, no external source", async () => {
  const s = makeServer();
  const v2 = (await drive(s.handler, { url: "/v2" })).headers["content-security-policy"];
  // 145a: there is no legacy page any more; every other response (the redirect, /health, JSON) keeps the base policy.
  const base = (await drive(s.handler, { url: "/health" })).headers["content-security-policy"];
  assert.equal(v2, base.replace("img-src 'self' data:", "img-src 'self' data: blob:"), "the base policy with blob: added to img-src, byte for byte otherwise");
  assert.equal((await drive(s.handler, { url: "/" })).headers["content-security-policy"], base, "the redirect carries the base policy");
  assert.match(v2, /img-src 'self' data: blob:/);
  assert.ok(!base.includes("blob:"), "the data responses are not relaxed");
  assert.match(v2, /default-src 'self'/);
  assert.match(v2, /object-src 'none'/);
  assert.match(v2, /base-uri 'none'/);
  assert.match(v2, /frame-ancestors 'none'/);
  assert.ok(!/unsafe-inline|unsafe-eval|\*|https?:/.test(v2), "nothing relaxed, nothing external");
  assert.ok(!/font-src|connect-src|script-src|style-src/.test(v2), "fonts, script and style fall back to 'self'");
});

test("S9 non-GET on a v2 asset is 405", async () => {
  const s = makeServer();
  for (const method of ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"]) {
    const r = await drive(s.handler, { method, url: "/v2" });
    assert.equal(r.status, 405, method);
    assert.equal(r.headers.allow, "GET");
  }
});

test("S10 LOAD: the injected loader gets the v2 names; a missing v2 file fails closed before listen", async () => {
  const asked = [];
  const s = makeServer({ loadAssetFn: (name) => { asked.push(name); return `/* injected:${name} */`; } });
  assert.equal((await drive(s.handler, { url: "/v2/model.js" })).body, "/* injected:v2/model.js */");
  assert.equal((await drive(s.handler, { url: "/v2" })).body, "/* injected:v2/index.html */");
  assert.equal((await drive(s.handler, { url: "/v2/" })).body, "/* injected:v2/index.html */");
  // 145a: the legacy asset names are no longer loaded at all.
  assert.deepEqual(asked.filter((n) => !n.startsWith("v2/")), [], "the loader is asked for v2 names only");
  assert.throws(
    () => makeServer({
      loadAssetFn: (name) => {
        if (name === "v2/views.js") throw new Error("missing");
        return Buffer.from("x");
      },
    }),
    /missing/,
  );
});

test("S11 real HTTP, raw request paths: /v2/../app.js and /v2/app.js/.. are 404 on the wire; clean paths are 200, the retired forms reach no file", async () => {
  const model = { async refresh() {}, snapshot: (args) => ({ generatedAt: new Date(args.now).toISOString(), projects: [], runs: [], consults: [] }) };
  const s = makeServer({ createReadModelFn: () => model });
  const { port } = await s.listen();
  try {
    // http.request sends the path exactly as given (a browser would normalize it first; curl --path-as-is does not).
    const get = (rawPath) => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path: rawPath, method: "GET" }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, type: res.headers["content-type"], location: res.headers.location, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.on("error", reject);
      req.end();
    });
    assert.equal((await get("/v2")).status, 200);
    assert.equal((await get("/v2/app.js")).type, JS_TYPE);
    for (const raw of [
      "/v2/../app.js", "/v2/app.js/..", "/v2/./app.js", "/v2//app.js", "/v2/%2e%2e/app.js", "/v2/..", "/v2/../package.json",
      "/v2\\..\\app.js", "/v2\\..\\index.html", "/v2\\app.js", "/v2%5C..%5Capp.js", "/v2%5c..%5capp.js",
      // 145a 修正一：双斜杠开头的原始路径（new URL 会把 //v2 当 authority）固定 404，不落到 redirect/health。
      "//v2/../app.js", "//v2/../v2/app.js", "//v2/app.js", "///v2/app.js", "//v2//app.js", "//v2/../index.html", "//v2/../health",
    ]) {
      const r = await get(raw);
      assert.equal(r.status, 404, raw);
      assert.deepEqual(JSON.parse(r.body), { error: "not_found" });
    }
    assert.equal((await get("/app.js/..")).status, 302, "a collapsed retired path reaches the redirect, not a file");
    assert.equal((await get("/app.js")).status, 404, "the retired script is not served");
    assert.equal((await get("/styles.css")).status, 404, "the retired stylesheet is not served");
    const root = await get("/");
    assert.equal(root.status, 302);
    assert.equal(root.location, "/v2/");
    assert.equal(root.body, "");
  } finally {
    await s.close();
  }
});
// =====================================================================
// P) PURE LOGIC
// =====================================================================

const placeholdersOf = (text) => [...text.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((m) => m[1]).sort();

test("P1 string table: EN and 中 have exactly the same keys, non-empty values, same placeholders", () => {
  const en = Object.keys(i18n.STRINGS.en).sort();
  const zh = Object.keys(i18n.STRINGS.zh).sort();
  assert.deepEqual(zh, en, "key sets are identical");
  for (const key of en) {
    for (const lang of i18n.LANGS) {
      const value = i18n.STRINGS[lang][key];
      assert.equal(typeof value, "string", `${lang}.${key}`);
      assert.ok(value.length > 0, `${lang}.${key} is not empty`);
    }
    assert.deepEqual(placeholdersOf(i18n.STRINGS.zh[key]), placeholdersOf(i18n.STRINGS.en[key]), `${key}: same placeholders in both languages`);
  }
  assert.deepEqual([...i18n.LANGS], ["en", "zh"]);
  assert.equal(i18n.DEFAULT_LANG, "en");
});

test("P2 data never goes through the table: no placeholder for run numbers, hashes, event codes, titles or refs", () => {
  const allowed = new Set(["n", "d", "m", "h", "ago", "counts", "time", "lane", "name", "in", "total", "state", "kind", "t", "p", "runs"]); // p / runs: the usage card's shares and tallies (numbers, not data names)
  for (const lang of i18n.LANGS) {
    for (const [key, value] of Object.entries(i18n.STRINGS[lang])) {
      for (const name of placeholdersOf(value)) assert.ok(allowed.has(name), `${lang}.${key} uses {${name}}`);
      assert.doesNotMatch(value, /\brun_\d|\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b|#\d{4}/, `${lang}.${key} carries no run number / hash / event code`);
    }
  }
  // The UI words for language names are literal, not keys.
  assert.ok(!("lang.en" in i18n.STRINGS.en) && !("lang.zh" in i18n.STRINGS.en));
});

test("P3 A6: the interface says Starting / 启动中, never queued", () => {
  assert.equal(i18n.t("en", "ov.starting", { n: 2 }), "2 starting");
  assert.equal(i18n.t("zh", "ov.starting", { n: 2 }), "2 个启动中");
  // A run state is never "queued" (queued ≠ spawned ≠ started). The ONE exception (255) is not a run
  // state: it says the delivery's verification waits behind the machine test gate — an observed fact.
  const QUEUE_WORD_ALLOWED = new Set(["wk.delivery.verifyQueued"]);
  const wordsOf = (lang) => Object.fromEntries(Object.entries(i18n.STRINGS[lang]).filter(([key]) => !QUEUE_WORD_ALLOWED.has(key)));
  assert.ok(!/queue/i.test(JSON.stringify(wordsOf("en"))), "no 'queue' in English outside the gate fact");
  assert.ok(!JSON.stringify(wordsOf("zh")).includes("排队"), "no 排队 in Chinese outside the gate fact");
  assert.equal(i18n.t("zh", "wk.delivery.verifyQueued"), "验证排队中");
});

test("P4 t(): language fallback, key fallback, placeholders; tn(): one / other", () => {
  assert.equal(i18n.t("en", "nav.now"), "Lanes");
  assert.equal(i18n.t("zh", "nav.now"), "车道");
  assert.equal(i18n.t("fr", "nav.now"), "Lanes", "unknown language -> English");
  assert.equal(i18n.t(undefined, "nav.now"), "Lanes");
  assert.equal(i18n.t("zh", "no.such.key"), "no.such.key", "missing everywhere -> the key");
  assert.equal(i18n.t("en", "top.off", { time: "10:41" }), "Offline · last 10:41");
  assert.equal(i18n.t("en", "top.off", {}), "Offline · last {time}", "an unfilled placeholder stays visible");
  assert.equal(i18n.t("en", "count.failed", { n: 0 }), "0 failed", "0 is a value, not 'missing'");
  assert.equal(i18n.tn("en", "ov.alert", 1), "1 alert");
  assert.equal(i18n.tn("en", "ov.alert", 2), "2 alerts");
  assert.equal(i18n.tn("en", "ov.alert", 0), "0 alerts");
  assert.equal(i18n.tn("en", "card.review", 1), "Review · 1 reviewer");
  assert.equal(i18n.tn("en", "card.review", 3), "Review · 3 reviewers");
  assert.equal(i18n.tn("zh", "card.review", 3), "会审 · 3 人");
  // The one duration clock (Owner 240e): 时:分, zero padded, never seconds; unreadable empty.
  assert.equal(i18n.formatDurationClock("zh", 12 * 60_000 + 4_000), "00:12");
  assert.equal(i18n.formatDurationClock("en", 65 * 60_000), "01:05", "1 小时 5 分 reads 01:05");
  assert.equal(i18n.formatDurationClock("zh", "x"), "");
  // The English fallback for a key missing from Chinese rests on every zh key existing in en.
  for (const key of Object.keys(i18n.STRINGS.zh)) assert.ok(key in i18n.STRINGS.en, key);
});

test("P5 formatDuration / formatAgo: minutes, hours, days in both languages; unreadable is a dash", () => {
  const M = 60000;
  const cases = [
    [0, "<1m", "不到 1 分钟"], [59_999, "<1m", "不到 1 分钟"], [M, "1m", "1 分钟"], [38 * M, "38m", "38 分钟"],
    [59 * M, "59m", "59 分钟"], [60 * M, "1h", "1 小时"], [65 * M, "1h 5m", "1 小时 5 分钟"], [23 * 60 * M + 59 * M, "23h 59m", "23 小时 59 分钟"],
    [24 * 60 * M, "1d", "1 天"], [24 * 60 * M + 5 * 60 * M, "1d 5h", "1 天 5 小时"], [-5, "<1m", "不到 1 分钟"],
  ];
  for (const [ms, en, zh] of cases) {
    assert.equal(i18n.formatDuration("en", ms), en, `en ${ms}`);
    assert.equal(i18n.formatDuration("zh", ms), zh, `zh ${ms}`);
  }
  for (const bad of [null, undefined, NaN, Infinity, "5"]) assert.equal(i18n.formatDuration("en", bad), "—");
  assert.equal(i18n.formatAgo("en", 3 * 60 * M), "3h ago");
  assert.equal(i18n.formatAgo("zh", 3 * 60 * M), "3 小时前");
  assert.equal(i18n.formatAgo("en", 10_000), "just now");
  assert.equal(i18n.formatAgo("zh", 10_000), "刚刚");
  assert.equal(i18n.formatAgo("en", null), "—");
});

test("P6 formatClock: local HH:MM, zero padded, identical in both languages", () => {
  assert.equal(i18n.formatClock(new Date(2026, 10, 26, 9, 5).getTime()), "09:05");
  assert.equal(i18n.formatClock(new Date(2026, 10, 26, 23, 59).getTime()), "23:59");
  assert.equal(i18n.formatClock(new Date(2026, 10, 26, 0, 0).getTime()), "00:00");
  for (const bad of [null, undefined, NaN, "x", 8.64e15 + 1]) assert.equal(i18n.formatClock(bad), "--:--");
});

test("P7 language and storage: readStored/writeStored swallow every storage failure; default is English", () => {
  const good = new Map();
  const storage = { getItem: (k) => (good.has(k) ? good.get(k) : null), setItem: (k, v) => { good.set(k, v); } };
  assert.equal(store.readStored(() => storage, "k"), null);
  assert.equal(store.writeStored(() => storage, "k", "zh"), true);
  assert.equal(store.readStored(() => storage, "k"), "zh");
  const throwingGetter = () => { throw new Error("SecurityError"); };
  const throwingStorage = { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("quota"); } };
  assert.equal(store.readStored(throwingGetter, "k"), null, "the getter itself may throw");
  assert.equal(store.writeStored(throwingGetter, "k", "v"), false);
  assert.equal(store.readStored(() => throwingStorage, "k"), null);
  assert.equal(store.writeStored(() => throwingStorage, "k", "v"), false);
  assert.equal(store.readStored(() => ({ getItem: () => 42 }), "k"), null, "a non-string value reads as none");
  // What the app does with them:
  assert.equal(i18n.resolveLang(store.readStored(throwingGetter, i18n.LANG_STORAGE_KEY)), "en", "unreadable -> default English");
  assert.equal(i18n.resolveLang("zh"), "zh");
  assert.equal(i18n.resolveLang("de"), "en");
  assert.equal(i18n.isLang("zh"), true);
  assert.equal(i18n.isLang("ZH"), false);
});

test("P9 request(): closed route set, no credential on the wire, outcomes without any server text", async (t) => {
  const calls = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const reply = (status, body) => async (url, init) => {
    calls.push({ url, init });
    return { status, ok: status >= 200 && status < 300, json: async () => { if (body === undefined) throw new Error("bad json"); return body; } };
  };
  globalThis.fetch = reply(200, { status: "ready" });
  assert.deepEqual(await api.request("/api/overview"), { ok: true, body: { status: "ready" } });
  const { url, init } = calls[0];
  assert.equal(url, "/api/overview", "the route is the whole request");
  assert.equal(init.method, "GET");
  assert.equal("authorization" in init.headers, false, "no credential rides the request any more");
  assert.equal(init.cache, "no-store");
  // 二维码批：same-origin 让浏览器自己带 HttpOnly 会话 Cookie（局域网侧）；页面代码
  // 依然碰不到任何凭据。
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.referrerPolicy, "no-referrer");
  assert.ok(init.signal, "a timeout signal");
  globalThis.fetch = reply(401, { error: "unauthorized", secret: "x" });
  assert.deepEqual(await api.request("/api/workers"), { ok: false, reason: "unauthorized" });
  globalThis.fetch = reply(500, { error: "internal" });
  assert.deepEqual(await api.request("/api/attention"), { ok: false, reason: "server" });
  globalThis.fetch = reply(200, undefined);
  assert.deepEqual(await api.request("/api/attention"), { ok: false, reason: "server" }, "an unreadable body");
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch: http://x/?token=leak"); };
  assert.deepEqual(await api.request("/api/overview"), { ok: false, reason: "network" });
  const before = calls.length;
  for (const path of ["/api/runs", "/api/activity", "/api/worker", "/api/artifact", "/api/overview?x=1", "/", "https://example.com/api/overview", "/api/worker/stream?runId=run_1", "/api/session"]) {
    await assert.rejects(() => api.request(path), /not one of the dashboard routes/, path);
  }
  assert.equal(calls.length, before, "a refused path never reaches the network");
  assert.deepEqual([...api.API_PATHS], ["/api/overview", "/api/workers", "/api/attention", "/api/period", "/api/worker", "/api/artifact", "/api/worker/activity", "/api/worker/event", "/api/worker/stream", "/api/quota", "/api/lan"]);
  // 241: the retired exchange route is not even in the set.
  assert.equal(api.API_PATHS.includes("/api/session"), false, "the exchange route is gone");
  // Batch 143b: the two Activity routes are now part of the set and go through the same request function.
  globalThis.fetch = reply(200, { status: "ready" });
  assert.deepEqual(await api.request(api.activityPath({ runId: "run_1", filter: "messages" })), { ok: true, body: { status: "ready" } });
  assert.deepEqual(await api.request(api.eventPath({ runId: "run_1", seq: 2, part: "message" })), { ok: true, body: { status: "ready" } });
  assert.match(calls.at(-1).url, /^\/api\/worker\/event\?runId=run_1&seq=2&part=message$/);
  // 二维码批：/api/lan 走同一个请求函数（无 query 键）；lanPath 是它唯一的出处。
  assert.equal(api.lanPath(), "/api/lan");
  assert.ok(api.isDataPath("/api/lan"), "/api/lan is a closed data route");
  assert.deepEqual(await api.request(api.lanPath()), { ok: true, body: { status: "ready" } });
  assert.equal(calls.at(-1).url, "/api/lan");
});

test("P9b postAuth(): the one POST — same-origin, closed outcomes for 200/401/429/network/server, no server text", async (t) => {
  const calls = [];
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  const reply = (status, body, headers = {}) => async (url, init) => {
    calls.push({ url, init });
    return {
      status, ok: status >= 200 && status < 300,
      json: async () => { if (body === undefined) throw new Error("bad json"); return body; },
      headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    };
  };
  // 200：会话 Cookie 已由浏览器收下（HttpOnly，页面碰不到），结果就是 ok。
  globalThis.fetch = reply(200, { ok: true });
  assert.deepEqual(await api.postAuth({ passcode: "abcd-2345" }), { ok: true });
  assert.equal(calls.at(-1).url, "/api/auth");
  assert.equal(calls.at(-1).init.method, "POST");
  assert.equal(calls.at(-1).init.credentials, "same-origin");
  assert.equal(calls.at(-1).init.cache, "no-store");
  assert.equal(calls.at(-1).init.referrerPolicy, "no-referrer");
  assert.equal(calls.at(-1).init.headers.accept, "application/json");
  assert.equal(calls.at(-1).init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls.at(-1).init.body), { passcode: "abcd-2345" });
  assert.ok(calls.at(-1).init.signal, "a bounded wait");
  // 401：口令不对 / 票据用掉——固定 unauthorized，不回显服务端文本。
  globalThis.fetch = reply(401, { error: "unauthorized", secret: "x" });
  assert.deepEqual(await api.postAuth({ passcode: "nope" }), { ok: false, reason: "unauthorized" });
  // 429：限流——rateLimited + Retry-After 秒数；头读不到时如实 null。
  globalThis.fetch = reply(429, { error: "too_many_requests" }, { "retry-after": "30" });
  assert.deepEqual(await api.postAuth({ passcode: "abcd-2345" }), { ok: false, reason: "rateLimited", retryAfter: 30 });
  globalThis.fetch = reply(429, { error: "too_many_requests" });
  assert.deepEqual(await api.postAuth({ ticket: "ab".repeat(16) }), { ok: false, reason: "rateLimited", retryAfter: null });
  // 票据路径的其余闭集结果。
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  assert.deepEqual(await api.postAuth({ ticket: "ab".repeat(16) }), { ok: false, reason: "network" });
  globalThis.fetch = reply(500, { error: "internal" });
  assert.deepEqual(await api.postAuth({ ticket: "ab".repeat(16) }), { ok: false, reason: "server" });
  globalThis.fetch = reply(400, { error: "bad_request" });
  assert.deepEqual(await api.postAuth({ nope: 1 }), { ok: false, reason: "server" });
});

test("P10 page fragment: three pages, default Now, old links land, project only on Now/History, run= everywhere", () => {
  const empty = (page) => ({ page, project: null, run: null, lane: null, type: null, status: null, health: null, q: "", days: null });
  assert.deepEqual(model.parseHash("#now"), empty("now"));
  assert.deepEqual(model.parseHash("#map"), empty("map"));
  assert.deepEqual(model.parseHash("#hist"), empty("hist"));
  assert.deepEqual(model.parseHash("#hist?project=shop-api").project, "shop-api");
  assert.deepEqual(model.parseHash("#now?project=docs.site_2").project, "docs.site_2");
  // Old links land on their new page; the filters and the open run survive.
  assert.equal(model.parseHash("#overview").page, "map");
  assert.equal(model.parseHash("#workers?project=shop-api&run=run_1").page, "hist");
  assert.equal(model.parseHash("#workers?project=shop-api&run=run_1").run, "run_1");
  assert.equal(model.parseHash("#attention?project=shop-api").page, "now");
  assert.deepEqual(model.parseHash("#attention?section=decide"), model.parseHash("#now"), "the old landing section is dropped, the page stays");
  for (const open of ["", "#", undefined, null, "#nope", "#Now", "#HIST", "#token=abc", "#key=abc", "#now?lane=x"]) {
    assert.equal(model.parseHash(open).page, "now", String(open));
  }
  for (const bad of ["#hist?project=", "#hist?project=-x", "#hist?project=a/b", "#hist?project=a b", `#hist?project=${"a".repeat(129)}`]) {
    assert.equal(model.parseHash(bad).project, null, bad);
  }
  // The usage card's window: History only, 7 / 30 kept, the default 24h reads back as nothing, and a
  // window the card does not know is not state. It is not a filter: no other page carries it.
  assert.equal(model.parseHash("#hist?days=7").days, "7");
  assert.equal(model.parseHash("#hist?days=30").days, "30");
  assert.equal(model.parseHash("#hist?days=1").days, null, "the default 24 hours is never state");
  assert.equal(model.parseHash("#hist?days=9").days, null);
  assert.equal(model.parseHash("#now?days=7").days, null);
  assert.equal(model.parseHash("#map?days=7").days, null);
  assert.equal(model.formatHash({ page: "now" }), "#now");
  assert.equal(model.formatHash({ page: "hist", project: "shop-api" }), "#hist?project=shop-api");
  assert.equal(model.formatHash({ page: "hist", days: "7" }), "#hist?days=7", "the window is the page's own choice, written only off the default");
  assert.equal(model.formatHash({ page: "hist", days: "1" }), "#hist", "the default writes nothing");
  assert.equal(model.formatHash({ page: "hist", days: "9" }), "#hist", "a window the card does not know is dropped");
  assert.equal(model.formatHash({ page: "now", days: "7" }), "#now", "no other page carries the window");
  assert.equal(model.formatHash(model.parseHash("#hist?days=7&status=expired")), "#hist?status=expired&days=7", "round trip");
  // 第 270 批：地图上的"N 件未收尾"点开的就是这个地址（历史页 + 该项目 + 现有 status=expired 筛选）。
  assert.equal(model.formatHash({ page: "hist", project: "shop-api", status: "expired" }), "#hist?project=shop-api&status=expired");
  assert.deepEqual(model.parseHash("#hist?project=shop-api&status=expired").status, "expired", "筛选值仍叫 expired（只是说法改成未收尾）");
  assert.equal(model.formatHash({ page: "map", project: "shop-api" }), "#map", "the Map carries no filter");
  assert.equal(model.formatHash({ page: "hist", project: "bad slug" }), "#hist", "an invalid slug is dropped");
  assert.equal(model.formatHash({ page: "nope" }), "#now");
  assert.equal(model.formatHash({ page: "hist", q: "  spaced  " }), "#hist?q=spaced", "writing trims the search");
  for (const page of model.PAGES) {
    for (const project of [null, "shop-api"]) {
      const hash = model.formatHash({ page, project });
      assert.equal(model.formatHash(model.parseHash(hash)), hash, `round trip ${hash}`);
    }
  }
  assert.deepEqual([...model.PAGES], ["now", "map", "hist"]);
  assert.deepEqual([...model.endpointsFor("map")], ["/api/overview", "/api/attention", "/api/workers"], "the map's square words come from the attention items");
  assert.deepEqual([...model.endpointsFor("hist")], ["/api/overview", "/api/workers", "/api/attention"], "History reads the rows and the items they point at");
  assert.deepEqual([...model.endpointsFor("hist", "shop-api")], ["/api/overview", "/api/workers?project=shop-api", "/api/attention"], "the server narrows the rows to the project (its row cap then applies to that project alone)");
  assert.deepEqual([...model.endpointsFor("now", "shop-api")], ["/api/overview", "/api/attention", "/api/workers"], "Now reads the items and the rows beside them");
  assert.deepEqual([...model.endpointsFor("junk")], ["/api/overview", "/api/attention", "/api/workers"]);
  assert.equal(model.POLL_MS, 5000, "lists poll every 5 seconds (A4)");
});

test("P11 the top bar carries no counts: the Need-you bar is gone, so is the number it counted — the bar is the page and its freshness", () => {
  assert.equal(model.topbarCounts, undefined, "the counts function is deleted with the bar");
  const bar = model.buildTopbar(model.INITIAL_NET, "now", GEN_MS);
  assert.deepEqual(Object.keys(bar).sort(), ["freshness", "page"]);
});

// ----- fixtures: a read-model snapshot, derived and served by the REAL server -----
//
// Everything that is about interface data goes through the real chain: a snapshot in the shape of
// ownerReadModel.snapshot -> the server's deriveOwnerAttention + DTO whitelists -> the three JSON
// bodies -> the v2 model. Hand-written bodies are used only for malformed / edge input a real
// server never sends (and are named as such).

const GEN = "2026-11-26T10:42:18.000Z";
const GEN_MS = Date.parse(GEN);
const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(GEN_MS - ms).toISOString();
const COMMIT = (ch) => ch.repeat(40);

const OK = (body) => ({ ok: true, body });
const OVERVIEW = "/api/overview";
const WORKERS = "/api/workers";
const ATTENTION = "/api/attention";
const PAGE_PATHS = { now: [OVERVIEW, ATTENTION, WORKERS], map: [OVERVIEW, ATTENTION, WORKERS], hist: [OVERVIEW, WORKERS, ATTENTION], overview: [OVERVIEW, ATTENTION, WORKERS], workers: [OVERVIEW, WORKERS, ATTENTION], attention: [OVERVIEW, ATTENTION, WORKERS] };

const NONE = { status: "none", reason: null };
const snapProject = (slug, name = slug) => ({ slug, name, repo: "available", branchesObservedAt: GEN, consultRecords: "available" });

/** A readable run row (ownerReadModel.projectRun's shape); defaults to a finished root run of shop-api. */
function snapRun(runId, over = {}) {
  return {
    runId,
    project: { slug: "shop-api", name: "shop-api" },
    availability: "ok",
    state: "completed",
    terminal: true,
    liveness: "terminal",
    stage: "terminal",
    agentId: "glm-pro",
    laneId: "glm-pro",
    roleId: "coder",
    readOnly: false,
    deliveryRequested: false,
    title: `title of ${runId}`,
    titleBasis: "first_line",
    taskType: "code",
    typeBasis: "persisted",
    startedAt: ago(5 * HOUR),
    terminalAt: ago(4 * HOUR),
    terminalSeq: null,
    stageSince: ago(5 * HOUR),
    lastEffectAt: ago(4 * HOUR),
    quietSince: ago(5 * HOUR),
    quietSinceSeq: null,
    lastVitalAt: ago(4 * HOUR),
    lastProcessActiveAt: null,
    retryOf: null,
    parentRunId: null,
    delivery: null,
    failure: null,
    capacity: null,
    lineageRootRunId: runId,
    lineageRootConflict: false,
    supersessionUndeterminable: false,
    legalDecision: null,
    supersededByRunId: null,
    ...over,
  };
}
/** A run still going. */
const snapLive = (runId, over = {}) => snapRun(runId, {
  state: "running", terminal: false, liveness: "progress", stage: "active", terminalAt: null, startedAt: ago(10 * MIN), lastEffectAt: ago(MIN), ...over,
});
/** A delivery (projectDelivery's shape); defaults to settled 30m ago, verification passed, awaiting a decision, branch present. */
const snapDelivery = (over = {}) => ({
  settlement: { status: "settled", reason: "delivery_settled" },
  commit: COMMIT("c"),
  verification: { status: "passed", reverify: NONE },
  acceptance: { status: "pending", decidedAt: null, decidedSeq: null },
  settledAt: ago(30 * MIN),
  settledSeq: null,
  ambiguous: false,
  packagingFailure: null,
  isolationFailure: null,
  branchPresent: true,
  ...over,
});
const snapSeat = (runId, q1, over = {}) => ({ agentId: `seat_${runId}`, runId, runState: q1 === null ? "running" : "completed", q1, replied: q1 !== null, ...over });
const snapConsult = (over = {}) => ({
  consultId: "consult_order", projectSlug: "shop-api", createdAt: ago(25 * MIN), reviewedRunId: "run_rev", q1Declared: true, declaredFields: null, seats: [], ...over,
});
const snapshotOf = ({ runs = [], consults = [], projects = [snapProject("shop-api")] } = {}) => ({ generatedAt: GEN, projects, runs, consults });

/**
 * Run a snapshot through the real server: refresh once at `now`, then GET the three read routes.
 * Returns the three bodies exactly as the browser would receive them.
 */
async function chain(snapshot, now = GEN_MS) {
  const model = { async refresh() {}, snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }) };
  const s = makeServer({ createReadModelFn: () => model, nowFn: () => now });
  assert.equal(await s.refreshNow(), "ready");
  const get = async (url) => {
    const r = await drive(s.handler, { url });
    assert.equal(r.status, 200, url);
    return JSON.parse(r.body);
  };
  return { overview: await get(OVERVIEW), workers: await get(WORKERS), attention: await get(ATTENTION), server: s };
}

/** The page state after the page's own polling cycle(s), from bodies of one publication. */
function netOf(bodies, pages = ["overview", "attention", "workers"], prev = model.INITIAL_NET, nowMs = GEN_MS, project = null) {
  const byPath = { [OVERVIEW]: bodies.overview, [WORKERS]: bodies.workers, [ATTENTION]: bodies.attention };
  let net = prev;
  for (const page of pages) {
    // The Workers page asks for its rows narrowed to the project filter: the path is the key of the body.
    const paths = page === "workers" || page === "hist" ? model.endpointsFor("workers", project) : PAGE_PATHS[page];
    net = model.applyCycle(net, { page, paths, results: paths.map((path) => OK(byPath[path.split("?")[0]])) }, nowMs);
  }
  return net;
}

const visitFirst = () => model.visitWindow({ storedMs: null, nowMs: GEN_MS });
const visitAgo = (ms) => model.visitWindow({ storedMs: GEN_MS - ms, nowMs: GEN_MS });
const mainOf = (net, page, extra = {}) => model.buildMain({ net, page, project: null, visit: visitFirst(), nowMs: GEN_MS, ...extra });

/**
 * The shop: shop-api (running work of several types, one silent, a split delivery review with three
 * seats, a failed verification, a waiting delivery that is 9 days old, kimi throttled, a failure),
 * docs-site (a coding and two starting image workers), mobile-app (idle for 5h).
 */
function shopSnapshot() {
  const runs = [
    snapLive("run_r1", { laneId: "glm-pro", agentId: "glm-pro", title: "Migrate orders table", startedAt: ago(38 * MIN), liveness: "silent", quietSince: ago(40 * MIN), quietSinceSeq: 138, lastEffectAt: ago(40 * MIN) }),
    snapLive("run_r2", { laneId: "opus", agentId: "opus", title: "Refactor payment module", startedAt: ago(20 * MIN) }),
    snapLive("run_r3", { title: "Add pagination", startedAt: ago(5 * MIN) }),
    snapLive("run_r4", { taskType: "delivery_review", laneId: "kimi", agentId: "kimi", title: "Delivery review: order export", startedAt: ago(6 * MIN) }),
    snapLive("run_r5", { taskType: "research", laneId: "deepseek-flash", agentId: "deepseek-flash", title: "Pagination research", startedAt: ago(12 * MIN) }),
    snapLive("run_r6", { taskType: "research", laneId: "deepseek-flash", agentId: "deepseek-flash", title: "Warm up", startedAt: ago(20_000), stage: "starting", lastEffectAt: null }),
    // finished work (the Since-your-last-visit counts)
    snapRun("run_f1", { title: "Done one", terminalAt: ago(HOUR) }),
    snapRun("run_f2", { title: "Done two", terminalAt: ago(2 * HOUR) }),
    snapRun("run_f3", { title: "Broke", state: "failed", terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
    // the reviewed delivery of the split review, seats 1 and 2 (done), seat 3 is run_r4 (still running)
    snapRun("run_rev", { title: "Order export", deliveryRequested: true, terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), settledAt: ago(30 * MIN) }) }),
    snapRun("run_s1", { title: "Seat one", laneId: "sol", agentId: "sol", taskType: "delivery_review", terminalAt: ago(40 * MIN), terminalSeq: 12 }),
    snapRun("run_s2", { title: "Seat two", laneId: "astra", agentId: "astra", taskType: "delivery_review", terminalAt: ago(30 * MIN), terminalSeq: 14 }),
    // a failed verification
    snapRun("run_pay", { title: "Refactor payment module", deliveryRequested: true, terminalAt: ago(HOUR), delivery: snapDelivery({ commit: COMMIT("b"), verification: { status: "failed", reverify: NONE }, settledAt: ago(12 * MIN), settledSeq: 52 }) }),
    // a delivery waiting for 9 days
    snapRun("run_old", { title: "Old delivery", deliveryRequested: true, terminalAt: ago(9 * DAY), delivery: snapDelivery({ commit: COMMIT("e"), settledAt: ago(9 * DAY), settledSeq: 7 }) }),
    // kimi throttled (a failed run with a rate-limit observation)
    snapRun("run_rl", { title: "Throttled", laneId: "kimi", agentId: "kimi", state: "failed", terminalAt: ago(35 * MIN), failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(35 * MIN), observedSeq: 33 } }),
    // docs-site
    snapLive("run_d1", { project: { slug: "docs-site", name: "docs-site" }, laneId: "fable", agentId: "fable", title: "Rewrite README", startedAt: ago(9 * MIN) }),
    snapLive("run_d2", { project: { slug: "docs-site", name: "docs-site" }, taskType: "image", laneId: "sol", agentId: "sol", title: "Hero image", startedAt: ago(2 * MIN), stage: "starting", lastEffectAt: null }),
    snapLive("run_d3", { project: { slug: "docs-site", name: "docs-site" }, taskType: "image", laneId: "sol", agentId: "sol", title: "Alt text", startedAt: ago(30_000), stage: "starting", lastEffectAt: null }),
    // mobile-app: idle, last finished 5h ago
    snapRun("run_m1", { project: { slug: "mobile-app", name: "mobile-app" }, title: "Old", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }),
  ];
  return snapshotOf({
    runs,
    consults: [snapConsult({ seats: [snapSeat("run_s1", "PASS"), snapSeat("run_s2", "FIX_FIRST"), snapSeat("run_r4", null)] })],
    projects: [snapProject("shop-api"), snapProject("docs-site"), snapProject("mobile-app")],
  });
}

const shopChain = () => chain(shopSnapshot());

// ----- state: one polling cycle per page, retained per page, freshness derived from the clock -----

test("P12 applyCycle: a consistent cycle stores that page's data; freshness reads Polling", async () => {
  const bodies = await shopChain();
  const net = netOf(bodies, ["overview"], model.INITIAL_NET, GEN_MS + 5000);
  assert.deepEqual(Object.keys(net.pages), ["map"], "stored under the canonical page name");
  assert.equal(net.pages.map.generatedAt, GEN);
  assert.deepEqual(Object.keys(net.pages.map.bodies).sort(), [ATTENTION, OVERVIEW, WORKERS]);
  assert.equal(net.failingSinceMs, null);
  assert.equal(net.serverStale, null);
  assert.equal(net.problem, null);
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 5000), { kind: "polling", sinceMs: null });
  assert.deepEqual(Object.keys(model.INITIAL_NET.pages), [], "the initial state is not mutated");
});

test("P13 applyCycle: a failed cycle keeps every page's data and goes stale from the FIRST failure; recovery clears it", async () => {
  const bodies = await shopChain();
  const good = netOf(bodies, ["overview", "attention"], model.INITIAL_NET, GEN_MS);
  const fail = (reason, page = "overview") => ({ page, paths: PAGE_PATHS[page], results: PAGE_PATHS[page].map(() => ({ ok: false, reason })) });
  const first = model.applyCycle(good, fail("network"), GEN_MS + 1000);
  assert.deepEqual(first.pages, good.pages, "every page's numbers and content are kept");
  assert.equal(first.failingSinceMs, GEN_MS + 1000);
  assert.equal(first.problem, "network");
  assert.deepEqual(model.freshnessOf(first, GEN_MS + 1000), { kind: "stale", cause: "offline", sinceMs: GEN_MS + 1000 });
  const second = model.applyCycle(first, fail("server"), GEN_MS + 6000);
  assert.equal(second.failingSinceMs, GEN_MS + 1000, "the streak starts at the first failure");
  assert.equal(second.problem, "server");
  assert.deepEqual(model.freshnessOf(second, GEN_MS + 6000), { kind: "stale", cause: "offline", sinceMs: GEN_MS + 1000 });
  const recovered = model.applyCycle(second, { page: "overview", paths: PAGE_PATHS.overview, results: PAGE_PATHS.overview.map((path) => OK(path === "/api/attention" ? bodies.attention : path === "/api/workers" ? bodies.workers : bodies.overview)) }, GEN_MS + 11000);
  assert.equal(recovered.failingSinceMs, null);
  assert.equal(recovered.problem, null);
  assert.deepEqual(model.freshnessOf(recovered, GEN_MS + 11000), { kind: "polling", sinceMs: null });
  // Several failures in one cycle: unauthorized outranks network outranks server.
  const mixed = model.applyCycle(good, { page: "overview", paths: PAGE_PATHS.overview, results: [{ ok: false, reason: "server" }, { ok: false, reason: "unauthorized" }] }, GEN_MS + 7);
  assert.equal(mixed.problem, "unauthorized");
  // Nothing loaded yet: nothing can be stale; the label stays "loading" and the problem is remembered.
  const cold = model.applyCycle(model.INITIAL_NET, fail("network"), GEN_MS + 9);
  assert.deepEqual(cold.pages, {});
  assert.equal(cold.problem, "network");
  assert.deepEqual(model.freshnessOf(cold, GEN_MS + 9), { kind: "loading", sinceMs: null });
  assert.deepEqual(model.freshnessOf({ ...model.INITIAL_NET, problem: "unauthorized" }, GEN_MS), { kind: "loading", sinceMs: null }, "a 401 is a connection problem: still loading, never the retired idle state");
});

test("P14 applyCycle: the server's own stale status keeps the data, stale since staleSince (else the data's own time)", async () => {
  const bodies = await shopChain();
  const stale = (staleSince) => ({ ...bodies.overview, status: "stale", staleSince });
  const at = new Date(GEN_MS - 2000).toISOString();
  const net = model.applyCycle(model.INITIAL_NET, { page: "workers", paths: PAGE_PATHS.workers, results: [OK(stale(at))] }, GEN_MS + 100);
  assert.deepEqual(net.serverStale, { sinceMs: GEN_MS - 2000 });
  assert.ok(net.pages.hist, "the last publication is still shown");
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 100), { kind: "stale", cause: "lagging", sinceMs: GEN_MS - 2000 }, "the server answered: it lags, it is not disconnected");
  const noTime = model.applyCycle(model.INITIAL_NET, { page: "workers", paths: PAGE_PATHS.workers, results: [OK(stale(null))] }, GEN_MS + 100);
  assert.deepEqual(model.freshnessOf(noTime, GEN_MS + 100), { kind: "stale", cause: "lagging", sinceMs: GEN_MS });
  // The server recovers (ready again): the mark goes away.
  const ready = model.applyCycle(net, { page: "workers", paths: PAGE_PATHS.workers, results: [OK(bodies.overview)] }, GEN_MS + 200);
  assert.equal(ready.serverStale, null);
});

test("P15 applyCycle: loading / unavailable carry no data; answers from two publications are not committed", async () => {
  const bodies = await shopChain();
  const loading = model.applyCycle(model.INITIAL_NET, { page: "workers", paths: PAGE_PATHS.workers, results: [OK({ status: "loading" })] }, GEN_MS);
  assert.deepEqual(loading.pages, {});
  assert.equal(loading.problem, null);
  assert.equal(model.freshnessOf(loading, GEN_MS).kind, "loading");
  const unavailable = model.applyCycle(model.INITIAL_NET, { page: "workers", paths: PAGE_PATHS.workers, results: [OK({ status: "unavailable", staleSince: GEN })] }, GEN_MS);
  assert.deepEqual(unavailable.pages, {});
  assert.equal(unavailable.problem, "unavailable");
  assert.deepEqual(unavailable.serverStale, { sinceMs: GEN_MS });
  // Two publications within one cycle: the previous state comes back as the SAME object.
  const prev = netOf(bodies, ["overview"]);
  const newer = new Date(GEN_MS + 5000).toISOString();
  const cycle = { page: "overview", paths: PAGE_PATHS.overview, results: [OK(bodies.overview), OK(bodies.attention), OK({ ...bodies.workers, generatedAt: newer })] };
  assert.equal(model.applyCycle(prev, cycle, GEN_MS + 9), prev, "no half-old, half-new screen");
  assert.equal(model.applyCycle(model.INITIAL_NET, cycle, GEN_MS + 9), model.INITIAL_NET);
});

test("P16 applyCycle (malformed bodies a real server never sends): an unusable body is a failure, not data", async () => {
  const bodies = await shopChain();
  const good = netOf(bodies, ["overview"]);
  const bad = [
    OK(null), OK("x"), OK({}), OK({ status: "weird" }),
    OK({ status: "ready", generatedAt: GEN }),                                          // overview without counts / projects / lanes
    OK({ status: "ready", generatedAt: GEN, counts: {}, projects: {}, lanes: [] }),
  ];
  for (const result of bad) {
    const next = model.applyCycle(good, { page: "workers", paths: PAGE_PATHS.workers, results: [result] }, GEN_MS + 100);
    assert.deepEqual(next.pages, good.pages, JSON.stringify(result));
    assert.equal(next.problem, "server");
    assert.equal(next.failingSinceMs, GEN_MS + 100);
  }
  const workers = (body) => model.applyCycle(model.INITIAL_NET, { page: "overview", paths: [WORKERS], results: [OK(body)] }, 1);
  assert.equal(workers({ status: "ready", generatedAt: GEN, workers: {} }).problem, "server");
  const attention = model.applyCycle(model.INITIAL_NET, { page: "attention", paths: [ATTENTION], results: [OK({ status: "ready", generatedAt: GEN, decide: [], anomalies: [] })] }, 1);
  assert.equal(attention.problem, "server");
});

test("P36 freshness by age: a snapshot that stops being renewed reads Stale 3 minutes after it was published — even when the server keeps answering", async () => {
  assert.equal(model.STALE_AFTER_MS, 3 * MIN);
  const bodies = await shopChain();
  const net = netOf(bodies, ["overview"], model.INITIAL_NET, GEN_MS);
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 3 * MIN), { kind: "polling", sinceMs: null }, "exactly the limit is still fresh");
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 3 * MIN + 1), { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN }, "since the moment it crossed the limit");
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 5 * MIN), { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN }, "later: still since the first moment");
  // The same "ready" publication answered again and again (the server's refresh chain is stuck): every
  // poll commits an identical cycle, and the age still runs.
  let again = net;
  for (let i = 1; i <= 60; i += 1) again = netOf(bodies, ["overview"], again, GEN_MS + i * 5000);
  assert.deepEqual(model.freshnessOf(again, GEN_MS + 60 * 5000), { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN });
  // Answers that keep coming from two different publications (nothing is ever committed): the state is
  // the identical object each time, and the age still makes it stale — 60 cycles of that never look healthy.
  let mismatching = net;
  for (let i = 1; i <= 60; i += 1) {
    const newer = new Date(GEN_MS + i * 5000).toISOString();
    mismatching = model.applyCycle(mismatching, { page: "overview", paths: PAGE_PATHS.overview, results: [OK(bodies.overview), OK(bodies.attention), OK({ ...bodies.workers, generatedAt: newer })] }, GEN_MS + i * 5000);
  }
  assert.equal(mismatching, net);
  assert.deepEqual(model.freshnessOf(mismatching, GEN_MS + 60 * 5000), { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN });
  // A fresh publication clears it.
  const renewedAt = new Date(GEN_MS + 6 * MIN).toISOString();
  const renewed = { ...bodies, overview: { ...bodies.overview, generatedAt: renewedAt }, attention: { ...bodies.attention, generatedAt: renewedAt }, workers: { ...bodies.workers, generatedAt: renewedAt } };
  const next = netOf(renewed, ["overview"], again, GEN_MS + 6 * MIN);
  assert.deepEqual(model.freshnessOf(next, GEN_MS + 6 * MIN + 1000), { kind: "polling", sinceMs: null });
  // Failing requests and an old snapshot together: the EARLIEST moment is the "since".
  const failing = model.applyCycle(net, { page: "overview", paths: PAGE_PATHS.overview, results: [{ ok: false, reason: "network" }, { ok: false, reason: "network" }] }, GEN_MS + 20_000);
  assert.deepEqual(model.freshnessOf(failing, GEN_MS + 4 * MIN), { kind: "stale", cause: "offline", sinceMs: GEN_MS + 20_000 });
  // An unreadable publication time cannot be judged fresh — and it is not a disconnect (the server answered).
  const odd = netOf({ ...bodies, overview: { ...bodies.overview, generatedAt: "not a time" }, attention: { ...bodies.attention, generatedAt: "not a time" }, workers: { ...bodies.workers, generatedAt: "not a time" } }, ["overview"]);
  assert.deepEqual(model.freshnessOf(odd, GEN_MS), { kind: "stale", cause: "lagging", sinceMs: null });
});

test("P39 the stale CAUSE (batch 245): offline only while a request fails; lagging whenever the server keeps answering", async () => {
  const bodies = await shopChain();
  const net = netOf(bodies, ["overview"], model.INITIAL_NET, GEN_MS);
  const failAll = (state, nowMs) => model.applyCycle(state, { page: "overview", paths: PAGE_PATHS.overview, results: PAGE_PATHS.overview.map(() => ({ ok: false, reason: "network" })) }, nowMs);
  // 1) The request fails: the page really is disconnected — offline, since the first failure (unchanged).
  const offline = failAll(net, GEN_MS + 1000);
  assert.deepEqual(model.freshnessOf(offline, GEN_MS + 2000), { kind: "stale", cause: "offline", sinceMs: GEN_MS + 1000 });
  // 2) The server ANSWERS "stale": it is up, its refresh lags — not offline.
  const staleAt = new Date(GEN_MS - 2000).toISOString();
  const serverStale = model.applyCycle(model.INITIAL_NET, { page: "workers", paths: [WORKERS], results: [OK({ ...bodies.workers, status: "stale", staleSince: staleAt })] }, GEN_MS + 100);
  assert.deepEqual(model.freshnessOf(serverStale, GEN_MS + 200), { kind: "stale", cause: "lagging", sinceMs: GEN_MS - 2000 });
  // 3) A normal answer whose data is over 3 minutes old (a slow refresh, every round answers): lagging.
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 3 * MIN + 1000), { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN });
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 3 * MIN), { kind: "polling", sinceMs: null }, "exactly the limit is fresh, and a fresh state carries no cause");
  // 4) Failing AND old at once: offline wins; the "since" is still the earliest moment (the crossing).
  const both = failAll(net, GEN_MS + 4 * MIN);
  assert.deepEqual(model.freshnessOf(both, GEN_MS + 4 * MIN + 1), { kind: "stale", cause: "offline", sinceMs: GEN_MS + 3 * MIN }, "offline wins; since unchanged");
  // The shown page is older than another page's publication: the server answers, so lagging (not offline).
  const shownNow = netOf(bodies, ["attention"], model.INITIAL_NET, GEN_MS);
  const newerAt = new Date(GEN_MS + 10_000).toISOString();
  const newerBodies = { overview: { ...bodies.overview, generatedAt: newerAt }, workers: { ...bodies.workers, generatedAt: newerAt }, attention: { ...bodies.attention, generatedAt: newerAt } };
  const newer = netOf(newerBodies, ["workers"], shownNow, GEN_MS + 10_000);
  assert.deepEqual(model.buildTopbar(newer, "attention", GEN_MS + 10_500).freshness, { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 10_000 });
  // The bar reads the cause too; the loading / idle / polling states never carry one.
  assert.equal("cause" in model.freshnessOf(net, GEN_MS + 1000), false);
  assert.equal("cause" in model.freshnessOf(model.INITIAL_NET, GEN_MS), false);
});

test("P40 (batch 245 round 2) a cycle the server ANSWERED but could not commit ends the disconnect: lagging, never offline", async () => {
  const bodies = await shopChain();
  const net = netOf(bodies, ["overview"], model.INITIAL_NET, GEN_MS);
  const failAll = (state, nowMs) => model.applyCycle(state, { page: "overview", paths: PAGE_PATHS.overview, results: PAGE_PATHS.overview.map(() => ({ ok: false, reason: "network" })) }, nowMs);
  const down = failAll(net, GEN_MS + 1000);
  // While the requests fail, an old snapshot is still "offline" (the failure is the earliest mark).
  assert.deepEqual(model.freshnessOf(down, GEN_MS + 4 * MIN), { kind: "stale", cause: "offline", sinceMs: GEN_MS + 1000 });
  // The first round after the recovery answers on every route, but from two publications: nothing is committed.
  const newer = new Date(GEN_MS + 2000).toISOString();
  const mixed = { page: "overview", paths: PAGE_PATHS.overview, results: [OK(bodies.overview), OK(bodies.attention), OK({ ...bodies.workers, generatedAt: newer })] };
  const answered = model.applyCycle(down, mixed, GEN_MS + 4 * MIN);
  assert.deepEqual(answered.pages, down.pages, "nothing is committed: the same data still shows");
  assert.equal(answered.failingSinceMs, null, "the server answered, so the failure streak is over");
  assert.equal(answered.problem, null, "and the 'cannot reach the server' reason is gone with it");
  assert.deepEqual(model.buildTopbar(answered, "overview", GEN_MS + 4 * MIN + 1000).freshness, { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN }, "the data is old — the page is not disconnected");
  // A body without a readable publication time is the same case (a real server never sends one).
  const noTimeBody = { page: "overview", paths: PAGE_PATHS.overview, results: [OK({ ...bodies.overview, generatedAt: 42 }), OK(bodies.attention), OK(bodies.workers)] };
  const unreadable = model.applyCycle(down, noTimeBody, GEN_MS + 5 * MIN);
  assert.deepEqual(unreadable.pages, down.pages);
  assert.equal(unreadable.failingSinceMs, null);
  assert.equal(unreadable.problem, null);
  assert.deepEqual(model.freshnessOf(unreadable, GEN_MS + 5 * MIN + 1000), { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 3 * MIN });
  // Only the failed-request reasons go: a link / server-status reason stays.
  assert.equal(model.applyCycle({ ...down, problem: "unauthorized" }, mixed, GEN_MS + 6 * MIN).problem, null);
  assert.equal(model.applyCycle({ ...down, problem: "unavailable" }, mixed, GEN_MS + 6 * MIN).problem, "unavailable");
  // Nothing to clear: the identical object comes back, as before.
  assert.equal(model.applyCycle(net, mixed, GEN_MS + 6 * MIN), net);
});

test("P37 each page keeps its last complete data: Attention → Workers → Attention, then the server goes away — both still show, marked stale", async () => {
  const bodies = await shopChain();
  // The Owner visited Attention, then Workers (a different route set), and the page is on Attention again.
  let net = netOf(bodies, ["attention", "workers"]);
  assert.deepEqual(Object.keys(net.pages).sort(), ["hist", "now"]);
  // The next poll fails.
  net = model.applyCycle(net, { page: "attention", paths: PAGE_PATHS.attention, results: PAGE_PATHS.attention.map(() => ({ ok: false, reason: "network" })) }, GEN_MS + 5000);
  const now = workers.nowPage(mainOf(net, "attention"), null);
  assert.equal(now.page, "now", "the Now page still shows what it showed before");
  assert.ok(now.need.decide.total > 0);
  assert.equal(mainOf(net, "workers").page, "hist", "so does the page visited in between");
  assert.deepEqual(model.buildTopbar(net, "attention", GEN_MS + 5000).freshness, { kind: "stale", cause: "offline", sinceMs: GEN_MS + 5000 });
  assert.deepEqual(Object.keys(model.buildTopbar(net, "attention", GEN_MS + 5000)).sort(), ["freshness", "page"], "the bar is the page and its freshness — the counts left with the Need-you bar");
  // A page never loaded has nothing to show: the problem.
  assert.deepEqual(mainOf(net, "overview"), { page: "message", kind: "network" });
  // Recovery clears the mark (and refills the page just polled).
  const back = model.applyCycle(net, { page: "map", paths: PAGE_PATHS.map, results: PAGE_PATHS.map.map((path) => OK(path.split("?")[0] === "/api/workers" ? bodies.workers : path === "/api/attention" ? bodies.attention : bodies.overview)) }, GEN_MS + 10_000);
  assert.deepEqual(model.freshnessOf(back, GEN_MS + 10_000), { kind: "polling", sinceMs: null });
  assert.equal(mainOf(back, "overview").page, "map");
  assert.equal(mainOf(back, "attention").page, "now", "the others are still there");
});

test("P42 the stale words sit above the kept content on every kept page (map / now / hist / workers)", async () => {
  const bodies = await shopChain();
  let net = netOf(bodies, ["map", "attention", "workers", "hist"]);
  net = model.applyCycle(net, { page: "map", paths: PAGE_PATHS.map, results: PAGE_PATHS.map.map(() => ({ ok: false, reason: "network" })) }, GEN_MS + 5000);
  for (const page of ["map", "now", "hist"]) {
    const raw = mainOf(net, page);
    assert.equal(raw.staleMsg, "state.network", page + " carries the stale key");
    // now and hist draw through workers.js's page builders (the app's own path).
    if (page === "now") {
      const root = region();
      renderMain(root, workers.nowPage(raw, null), "en", UI0(), noopActions());
      assert.ok(byClass(root, "message").length >= 1, "now says the stale words above its kept content");
    } else if (page === "hist") {
      const root = region();
      renderWorkersPage(root, workers.workersPage(raw, workers.emptyView()), "en", noopActions());
      assert.ok(byClass(root, "message").length >= 1, "hist says the stale words above its kept content");
    } else {
      const root = region();
      renderMain(root, workers.mapPage(raw), "en", UI0(), noopActions());
      assert.ok(byClass(root, "message").length >= 1, "map says the stale words above its kept content");
    }
  }
  const workersVm = workers.workersPage(mainOf(net, "workers"), workers.emptyView());
  assert.equal(workersVm.staleMsg, "state.network", "the workers page carries the key too");
  const wroot = region();
  renderWorkersPage(wroot, workersVm, "en", noopActions());
  assert.ok(byClass(wroot, "message").length >= 1, "the workers page says the stale words above its kept cards");
});

test("P38 top bar and body are one publication: a cached page shows ITS OWN data and is Stale while a newer snapshot exists elsewhere", async () => {
  // The Owner looked at Attention (publication A, 3 needs-you). Then Workers got a NEWER publication B (2 needs-you).
  const A = await shopChain();
  const snapB = shopSnapshot();
  snapB.runs = snapB.runs.filter((run) => run.runId !== "run_pay");            // one needs-you item fewer
  const B = await chain(snapB, GEN_MS + 10_000);
  let net = netOf(A, ["attention"], model.INITIAL_NET, GEN_MS);
  net = netOf(B, ["workers"], net, GEN_MS + 10_000);
  assert.equal(model.latestGeneration(net).generatedAt, new Date(GEN_MS + 10_000).toISOString());
  // Back on Attention: the body is publication A's (3 items) …
  const body = workers.nowPage(mainOf(net, "attention"), null);
  assert.equal(body.need.decide.total, 3);
  // … and so is the top bar: it says Stale (A is older than B) from the moment B existed — not "Polling".
  const bar = model.buildTopbar(net, "attention", GEN_MS + 10_500);
  assert.deepEqual(bar.freshness, { kind: "stale", cause: "lagging", sinceMs: GEN_MS + 10_000 }, "the server answered: the words say Not updating, not Offline");
  assert.deepEqual(Object.keys(bar).sort(), ["freshness", "page"], "page and freshness only: no counts any more");
  // The page whose data IS the newest is fresh.
  const workersBar = model.buildTopbar(net, "workers", GEN_MS + 10_500);
  assert.deepEqual(workersBar.freshness, { kind: "polling", sinceMs: null });
  // Once Attention's own cycle for B arrives, everything agrees and the mark is gone.
  const back = netOf(B, ["attention"], net, GEN_MS + 11_000);
  assert.deepEqual(model.buildTopbar(back, "attention", GEN_MS + 11_000).freshness, { kind: "polling", sinceMs: null });
  assert.equal(workers.nowPage(mainOf(back, "attention"), null).need.decide.total, 2);
  // A page with nothing cached has no body to disagree with: the bar uses the newest publication.
  const cold = netOf(B, ["workers"], model.INITIAL_NET, GEN_MS + 10_000);
  assert.deepEqual(model.buildTopbar(cold, "attention", GEN_MS + 10_500).freshness, { kind: "polling", sinceMs: null });
  assert.deepEqual(model.buildTopbar(model.INITIAL_NET, "overview", GEN_MS).freshness, { kind: "loading", sinceMs: null });
  // A failure on top of an outdated page: the EARLIEST moment is the "since".
  const failing = model.applyCycle(net, { page: "attention", paths: PAGE_PATHS.attention, results: PAGE_PATHS.attention.map(() => ({ ok: false, reason: "network" })) }, GEN_MS + 10_700);
  assert.deepEqual(model.buildTopbar(failing, "attention", GEN_MS + 10_800).freshness, { kind: "stale", cause: "offline", sinceMs: GEN_MS + 10_000 });
  // freshnessOf without a page keeps judging the newest publication (the old behavior is still available).
  assert.deepEqual(model.freshnessOf(net, GEN_MS + 10_500), { kind: "polling", sinceMs: null });
  assert.equal(model.buildTopbar.length, 3);
});
test("P17 last visit: the cut-off is the visit read when the page opened (fixed per load); an unusable record is the first visit", () => {
  const now = Date.parse("2026-11-26T12:00:00Z");
  const three = now - 3 * HOUR;
  assert.deepEqual(model.visitWindow({ storedMs: three, nowMs: now }), { kind: "visit", cutoffMs: three });
  assert.deepEqual(model.visitWindow({ storedMs: now - 24 * HOUR, nowMs: now }), { kind: "visit", cutoffMs: now - 24 * HOUR });
  assert.deepEqual(model.visitWindow({ storedMs: now - 3 * 24 * HOUR, nowMs: now }), { kind: "visit", cutoffMs: now - 3 * 24 * HOUR }, "an old visit is still the visit; the 24h limit is applied per publication");
  const first = { kind: "first", cutoffMs: now - 24 * HOUR };
  for (const stored of [null, undefined, NaN, 0, -5, now + 1, "x", Infinity]) {
    assert.deepEqual(model.visitWindow({ storedMs: stored, nowMs: now }), first, `unusable ${String(stored)} -> first visit`);
  }
  assert.deepEqual(model.visitWindow({ storedMs: now, nowMs: now }), { kind: "visit", cutoffMs: now });
  assert.equal(model.parseStoredVisit("1764151200000"), 1764151200000);
  for (const bad of [null, undefined, "", "abc", "-5", "1.5", "0", "12345678901234567", " 5", "5 ", 5]) {
    assert.equal(model.parseStoredVisit(bad), null, String(bad));
  }
});
// ----- Overview -----

test("P18 Overview headline (real counts): Starting is taken out of running; zero Starting is left out", async () => {
  const { overview, workers } = await shopChain();
  assert.equal(overview.counts.running, 9);
  assert.equal(overview.counts.starting, 3);
  const vm = model.buildOverview({ overview, workers }, { refMs: GEN_MS, visit: visitFirst() });
  assert.deepEqual(vm.headline, { projects: 3, running: 6, starting: 3 });
  const calm = await chain(snapshotOf({ runs: [snapLive("run_x")] }));
  assert.deepEqual(model.buildOverview(calm, { refMs: GEN_MS, visit: visitFirst() }).headline, { projects: 1, running: 1, starting: 0 });
});

test("P19 Overview blocks (real chain): order, markers, type rows, lanes, longest, the unhealthy named, seats in", async () => {
  const { overview, workers } = await shopChain();
  const vm = model.buildOverview({ overview, workers }, { refMs: GEN_MS, visit: visitFirst() });
  assert.deepEqual(vm.blocks.map((b) => b.slug), ["shop-api", "docs-site", "mobile-app"]);
  const shop = vm.blocks[0];
  assert.equal(shop.decide, 3, "split review, failed verification, the 9-day-old waiting delivery");
  assert.equal(shop.anomalies, 4, "silent, throttled lane, two failures");
  assert.equal(shop.idle, false);
  assert.deepEqual(shop.typeRows.map((r) => r.type), ["code", "research", "delivery_review"], "unhealthy row first, then the longest running");
  const code = shop.typeRows[0];
  assert.equal(code.count, 3);
  assert.deepEqual(code.lanes, ["glm-pro", "opus"]);
  assert.equal(code.longestMs, 38 * MIN);
  assert.deepEqual(code.unhealthy, [{ runId: "run_r1", health: "silent", ageMs: 40 * MIN }]);
  assert.equal(code.seats, null, "no review group, no seats");
  assert.equal(shop.typeRows[1].unhealthy.length, 0, "healthy rows are only counted");
  assert.equal(shop.typeRows[1].starting, 1, "a starting worker is counted, not named unhealthy");
  assert.deepEqual(shop.typeRows[2].seats, { in: 2, total: 3 }, "the review row: 2 of 3 seats in (from the review group, not from the rows listed)");
  assert.deepEqual(vm.blocks[1].typeRows.map((r) => r.type), ["code", "image"]);
  assert.equal(vm.blocks[1].typeRows[1].starting, 2);
  const idle = vm.blocks[2];
  assert.equal(idle.idle, true);
  assert.deepEqual(idle.typeRows, []);
  assert.equal(idle.lastFinishedAgoMs, 5 * HOUR, "idle · last run finished 5h ago");
});

test("P19b the served quotaState word rides parseQuota → the cell (tight/exhausted light it; anything else, or a word the page doesn't know, stays neutral)", async () => {
  const body = { refreshing: false, readAt: ago(HOUR), subscriptions: [
    { brand: "claude", lanes: ["a"], status: "ok", quotaState: "tight", windows: [], balances: [] },
    { brand: "codex", lanes: ["b"], status: "ok", quotaState: "exhausted", windows: [], balances: [] },
    { brand: "glm", lanes: ["c"], status: "ok", quotaState: "surplus", windows: [], balances: [] },
    { brand: "kimi", lanes: ["d"], status: "ok", quotaState: "not-a-word", windows: [], balances: [] },
    { brand: "deepseek", lanes: ["e"], status: "ok", windows: [], balances: [] },
  ], laneBrands: {} };
  const vm = workers.buildQuota({ quota: { body, refreshing: false }, overview: null });
  assert.deepEqual(vm.cells.map((cell) => [cell.title, cell.quotaState]), [
    ["Claude", "tight"], ["Codex", "exhausted"], ["GLM", "surplus"], ["Kimi", null], ["DeepSeek", null],
  ], "closed-set words pass through; unknown words and missing fields normalize to null");
  // 沿用 V12 的视图规则在这里只钉数据面：wantsLook 的渲染断言在 V12。
});

test("P20 buildQuota (real chain): a lane's throttle mark rides the cell that owns it; a marked lane with no subscription is a bare cell", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_q", { laneId: "kimi", agentId: "kimi", state: "failed", failure: { category: "provider_capacity", code: "quota_exhausted" }, capacity: { code: "quota_exhausted", observedAt: ago(HOUR) }, terminalAt: ago(HOUR) }),
    snapLive("run_s", { laneId: "sol", agentId: "sol", startedAt: ago(MIN), lastEffectAt: ago(10_000) }),
  ] }));
  const quotaBody = { refreshing: false, readAt: ago(2 * HOUR), subscriptions: [
    { brand: "kimi", lanes: ["kimi"], status: "ok", observedAt: ago(2 * HOUR), windows: [{ windowMins: 300, leftPercent: 50, resetsAt: null, regen: false }], balances: [] },
  ], laneBrands: { kimi: "kimi" } };
  const vm = workers.buildQuota({ quota: { body: quotaBody, refreshing: false }, overview: bodies.overview });
  assert.deepEqual(vm.cells.map((cell) => [cell.key, cell.title, cell.running, cell.marks.length]), [
    ["sub:kimi", "Kimi", 0, 1], // the kimi mark rides its own subscription's cell
    ["lane:sol", "sol", 1, 0], // running, no subscription: a bare cell, last
  ]);
  assert.deepEqual(vm.cells[0].marks, [{ lane: "kimi", kind: "quota_exhausted", observedAtMs: GEN_MS - HOUR }]);
  // A good read (this subscription's OWN fresh observation) after that: the old "used up" is gone; a
  // failed read leaves it standing.
  const marksAfter = (status) => workers.buildQuota({ quota: { body: { ...quotaBody, subscriptions: [{ ...quotaBody.subscriptions[0], status, observedAt: GEN }] } }, overview: bodies.overview }).cells[0].marks.length;
  assert.deepEqual([marksAfter("ok"), marksAfter("read_failed")], [0, 1]);
  // The judgement is per subscription: a global readAt dragged back by another stale subscription
  // no longer keeps this cell's mark standing (its own read is newer than the mark).
  const dragged = workers.buildQuota({ quota: { body: { ...quotaBody, readAt: ago(3 * HOUR), subscriptions: [{ ...quotaBody.subscriptions[0], observedAt: GEN }] } }, overview: bodies.overview });
  assert.equal(dragged.cells[0].marks.length, 0, "a stale OTHER cell cannot hold this cell's mark");
  // No own reading time on the wire: nothing can prove the mark stale — it stays (conservative).
  const unprovable = workers.buildQuota({ quota: { body: { ...quotaBody, subscriptions: [{ ...quotaBody.subscriptions[0], observedAt: undefined }] } }, overview: bodies.overview });
  assert.equal(unprovable.cells[0].marks.length, 1, "no subscription reading time: the mark stays");
  // No quota answer at all: the cells come from the overview alone — the marked lane keeps its own bare
  // cell (the mark must stay visible), the running lane theirs.
  const bare = workers.buildQuota({ quota: null, overview: bodies.overview });
  assert.deepEqual(bare.cells.map((cell) => [cell.key, cell.marks.length]), [["lane:kimi", 1], ["lane:sol", 0]]);
  // Hidden lanes (hideOnDashboard) get no bare cell — running or marked: only the unhidden marked lane stays.
  const hidden = workers.buildQuota({
    quota: { body: { refreshing: false, readAt: ago(2 * HOUR), subscriptions: [], laneBrands: {}, hiddenLanes: ["sol"] }, refreshing: false },
    overview: bodies.overview,
  });
  assert.deepEqual(hidden.cells.map((cell) => [cell.key, cell.marks.length]), [["lane:kimi", 1]], "hidden running lane gets no bare cell");
  const allHidden = workers.buildQuota({
    quota: { body: { refreshing: false, readAt: ago(2 * HOUR), subscriptions: [], laneBrands: {}, hiddenLanes: ["sol", "kimi"] }, refreshing: false },
    overview: bodies.overview,
  });
  assert.deepEqual(allHidden.cells, [], "hidden marked lane gets no bare cell either");
});

test("P21 Overview block order (real chain): needs-you first, then alerts, then latest progress; idle one-liners last — an idle project with items is ordered by its items", async () => {
  const proj = (slug) => ({ slug, name: slug });
  const live = (slug, effectAgo, over = {}) => snapLive(`run_${slug}`, { project: proj(slug), lastEffectAt: ago(effectAgo), ...over });
  const waiting = (slug) => snapRun(`run_wait_${slug}`, { project: proj(slug), deliveryRequested: true, terminalAt: ago(4 * HOUR), delivery: snapDelivery({ settledAt: ago(3 * HOUR) }) });
  const snap = snapshotOf({
    projects: ["a", "b", "c", "d", "e", "f", "g"].map((slug) => snapProject(slug)),
    runs: [
      live("a", 5 * MIN),
      live("b", MIN),
      live("c", 20 * MIN, { liveness: "silent", quietSince: ago(40 * MIN) }), // running + an alert
      live("d", 10 * MIN), waiting("d"),                                       // running + needs you
      waiting("e"),                                                            // idle + needs you
      snapRun("run_f", { project: proj("f"), terminalAt: ago(HOUR) }),         // idle, finished 1h ago
    ],
  });
  const vm = model.buildOverview(await chain(snap), { refMs: GEN_MS, visit: visitFirst() });
  // d (running, needs you) > e (idle, needs you — NOT sunk) > c (alert) > b (latest progress) > a; idle without items: f (1h) > g.
  assert.deepEqual(vm.blocks.map((b) => b.slug), ["d", "e", "c", "b", "a", "f", "g"]);
  assert.deepEqual(vm.blocks.map((b) => b.idle), [false, true, false, false, false, true, true]);
  assert.equal(vm.blocks[1].decide, 1, "the idle project keeps its marker");
  assert.equal(vm.blocks[6].lastFinishedAgoMs, null, "an idle project with no listed run says so (no invented time)");
});

test("P21b same tier (real chain): projects with the same marks go by the most recent real progress, newest first — an idle project is NOT sunk behind a running one; sinking is only for projects with neither mark", async () => {
  const proj = (slug) => ({ slug, name: slug });
  const waiting = (slug) => snapRun(`run_wait_${slug}`, { project: proj(slug), deliveryRequested: true, terminalAt: ago(4 * HOUR), delivery: snapDelivery({ settledAt: ago(3 * HOUR) }) });
  const finished = (slug, agoMs) => snapRun(`run_fin_${slug}`, { project: proj(slug), terminalAt: ago(agoMs) });
  const running = (slug, effectAgo, over = {}) => snapLive(`run_${slug}`, { project: proj(slug), lastEffectAt: ago(effectAgo), ...over });
  const order = async (runs, slugs) => {
    const vm = model.buildOverview(await chain(snapshotOf({ projects: slugs.map((slug) => snapProject(slug)), runs })), { refMs: GEN_MS, visit: visitFirst() });
    return vm.blocks.map((b) => b.slug);
  };
  // Red only. x: running, last action 10s ago. y: idle, finished 1s ago. y is the newer: y first.
  assert.deepEqual(await order([running("x", 10_000), waiting("x"), waiting("y"), finished("y", 1000)], ["x", "y"]), ["y", "x"]);
  // The other way round: the running project's action is newer than the idle one's finish: x first.
  assert.deepEqual(await order([running("x", 1000), waiting("x"), waiting("y"), finished("y", 10_000)], ["x", "y"]), ["x", "y"]);
  // Amber only (a silent run / a failed run), same rule.
  const silentRunning = running("p", 40 * MIN, { liveness: "silent", quietSince: ago(40 * MIN) });
  const failedIdle = snapRun("run_fail_q", { project: proj("q"), state: "failed", terminalAt: ago(30 * MIN), failure: { category: "provider_error", code: "backend_error" } });
  assert.deepEqual(await order([silentRunning, failedIdle], ["p", "q"]), ["q", "p"]);
  // Red > amber still decides first, whatever the progress: r (red, idle, old) before p (amber, running, new).
  assert.deepEqual(await order([running("p", 1000, { liveness: "silent", quietSince: ago(40 * MIN) }), waiting("r"), finished("r", 20 * HOUR)], ["p", "r"]), ["r", "p"]);
  // Neither mark: running before idle, even when the idle one finished more recently.
  assert.deepEqual(await order([running("a", 20 * MIN), finished("b", 1000)], ["a", "b"]), ["a", "b"]);
  // Both tiers together: marked projects by progress, then unmarked running, then unmarked idle by finish time.
  assert.deepEqual(
    await order([running("m", 5 * MIN), waiting("m"), waiting("n"), finished("n", MIN), running("o", 2 * MIN), finished("p", HOUR), finished("q", 30 * MIN)], ["m", "n", "o", "p", "q"]),
    ["n", "m", "o", "q", "p"],
  );
});
test("P22 Overview type rows with equal health: longest running first, then the fixed type order; unknown types are Untyped", async () => {
  const snap = snapshotOf({ runs: [
    snapLive("run_1", { taskType: "test", startedAt: ago(10 * MIN) }),
    snapLive("run_2", { taskType: "plan_review", startedAt: ago(10 * MIN) }),
    snapLive("run_3", { taskType: "research", startedAt: ago(30 * MIN) }),
    snapLive("run_4", { taskType: "untyped", startedAt: ago(MIN), laneId: null, agentId: null }),
  ] });
  const vm = model.buildOverview(await chain(snap), { refMs: GEN_MS, visit: visitFirst() });
  assert.deepEqual(vm.blocks[0].typeRows.map((r) => r.type), ["research", "test", "plan_review", "untyped"]);
  // A type value the closed set does not know (hand-made body: the real server only sends the set).
  const odd = model.buildOverview({
    overview: { status: "ready", generatedAt: GEN, counts: { running: 1, starting: 0 }, projects: [{ slug: "shop-api", name: "shop-api", counts: { running: 1 } }], lanes: [] },
    workers: { status: "ready", generatedAt: GEN, truncated: false, workers: [{ runId: "run_m", project: { slug: "shop-api" }, state: "running", taskType: "mystery", laneKey: null, startedAt: null }] },
  }, { refMs: GEN_MS, visit: visitFirst() });
  assert.deepEqual(odd.blocks[0].typeRows.map((r) => [r.type, r.lanes, r.longestMs]), [["untyped", [], null]], "a missing lane is left out, not invented");
});

test("P23 Overview unhealthy workers: process-only too; several are listed quietest first; no quiet time is a dash", async () => {
  const snap = snapshotOf({ runs: [
    snapLive("run_p", { liveness: "process_only", quietSince: ago(3 * MIN) }),
    snapLive("run_s", { liveness: "silent", quietSince: ago(9 * MIN) }),
    snapLive("run_u", { liveness: "silent", quietSince: null }),
    snapLive("run_k", { liveness: "unknown" }),
  ] });
  const vm = model.buildOverview(await chain(snap), { refMs: GEN_MS, visit: visitFirst() });
  assert.deepEqual(vm.blocks[0].typeRows[0].unhealthy.map((u) => [u.runId, u.health, u.ageMs]), [
    ["run_s", "silent", 9 * MIN], ["run_p", "process_only", 3 * MIN], ["run_u", "silent", null],
  ]);
  // A row with an unhealthy worker goes above a healthier row that has been running longer.
  const mixed = snapshotOf({ runs: [
    snapLive("run_h", { taskType: "research", startedAt: ago(30 * MIN) }),
    snapLive("run_q", { taskType: "test", startedAt: ago(5 * MIN), liveness: "silent", quietSince: ago(MIN) }),
  ] });
  assert.deepEqual(model.buildOverview(await chain(mixed), { refMs: GEN_MS, visit: visitFirst() }).blocks[0].typeRows.map((r) => r.type), ["test", "research"]);
});

test("P24 Overview 'since your last visit' (real chain): counts from the cut-off; never before now - 24h; old kept deliveries are not counted", async () => {
  const bodies = await shopChain();
  const since = (visit) => model.buildOverview(bodies, { refMs: GEN_MS, visit }).since;
  // Visited 3h ago: the six finished deliveries / runs of the last 3h and the two failures; run_old (a 9-day-old
  // delivery the list keeps because it is still waiting) and run_m1 (5h ago) are not in the window.
  assert.deepEqual(since(visitAgo(3 * HOUR)), { kind: "visit", truncated: false, agoMs: 3 * HOUR, lowerBound: false, finished: 6, failed: 2, stopped: 0 });
  // First visit: the last 24h (run_m1 joins; run_old still does not).
  assert.deepEqual(since(visitFirst()), { kind: "first", truncated: false, agoMs: null, lowerBound: false, finished: 7, failed: 2, stopped: 0 });
  // Visited 3 days ago: counting starts 24h ago, not 3 days ago — the 9-day-old delivery is out, and the
  // text says only the last 24h are counted.
  const old = since(visitAgo(3 * DAY));
  assert.equal(old.truncated, true);
  assert.equal(old.agoMs, 3 * DAY);
  assert.deepEqual([old.finished, old.failed], [7, 2]);
  // A delivery that finished two days ago and is still waiting, with a visit three days ago: not counted.
  const waiting = await chain(snapshotOf({ runs: [snapRun("run_two", { deliveryRequested: true, terminalAt: ago(2 * DAY), delivery: snapDelivery({ settledAt: ago(2 * DAY) }) })] }));
  assert.equal(waiting.workers.workers.length, 1, "the list keeps it (an unresolved delivery)");
  assert.deepEqual(model.buildOverview(waiting, { refMs: GEN_MS, visit: visitAgo(3 * DAY) }).since.finished, 0);
  // Exactly at a finish time counts; failed / timed out / stopped are kept apart (hand-made rows: the states).
  const rows = (states) => ({
    overview: { status: "ready", generatedAt: GEN, counts: {}, projects: [], lanes: [] },
    workers: { status: "ready", generatedAt: GEN, truncated: false, workers: states.map(([state, agoMs], i) => ({ runId: `run_${i}`, state, terminalAt: ago(agoMs) })) },
  });
  const states = [["completed", 10 * MIN], ["completed", 2 * HOUR], ["failed", HOUR], ["timed_out", 30 * MIN], ["aborted", 20 * MIN], ["running", 0]];
  assert.deepEqual(model.buildOverview(rows(states), { refMs: GEN_MS, visit: visitAgo(2 * HOUR) }).since, { kind: "visit", truncated: false, agoMs: 2 * HOUR, lowerBound: false, finished: 2, failed: 2, stopped: 1 });
});

test("P24b the 24h counting window moves with every publication (real chain): a delivery kept in the list slides out of the count as the hours pass, while the visit stays the one read at load", async () => {
  // A delivery that finished 23h50m before the first publication and is still waiting for a decision: the list keeps it.
  const kept = (terminalAgo) => snapRun("run_kept", { title: "Kept delivery", deliveryRequested: true, terminalAt: ago(terminalAgo), delivery: snapDelivery({ settledAt: ago(terminalAgo) }) });
  const snap = snapshotOf({ runs: [kept(23 * HOUR + 50 * MIN)] });
  const at = (offsetMs, visit) => model.buildOverview(chainBodies.get(offsetMs), { refMs: GEN_MS + offsetMs, visit }).since;
  const chainBodies = new Map();
  for (const offset of [0, 5 * MIN, 9 * MIN + 59_000, 10 * MIN, HOUR, 90 * MIN]) chainBodies.set(offset, await chain(snap, GEN_MS + offset));
  const load = visitFirst();                                       // read once, when the page opened (at GEN)
  assert.equal(chainBodies.get(HOUR).workers.workers.length, 1, "the list still keeps it an hour later");
  assert.equal(at(0, load).finished, 1, "when the page opened it was inside the window");
  assert.equal(at(5 * MIN, load).finished, 1);
  assert.equal(at(9 * MIN + 59_000, load).finished, 1, "10 seconds before it turns 24h old");
  assert.equal(at(10 * MIN, load).finished, 1, "exactly 24h old is still counted");
  assert.equal(at(HOUR, load).finished, 0, "an hour on, it is 24h50m old: not counted any more (it used to stay forever)");
  assert.equal(at(HOUR, load).kind, "first");
  assert.equal(at(HOUR, load).truncated, false, "a first visit has no 'visit ago' text to qualify");
  // A real earlier visit, 23h before the page opened: fine at load, then the window (24h) cuts into it.
  const visit = visitAgo(23 * HOUR);
  assert.deepEqual([at(0, visit).truncated, at(0, visit).agoMs], [false, 23 * HOUR]);
  assert.equal(model.buildOverview(chainBodies.get(HOUR), { refMs: GEN_MS + HOUR, visit }).since.truncated, false, "an hour on the visit is exactly 24h old: still inside the window");
  const old = model.buildOverview(chainBodies.get(90 * MIN), { refMs: GEN_MS + 90 * MIN, visit }).since;
  assert.equal(old.truncated, true, "90 minutes on the visit is 24h30m old: only the last 24h are counted, and the text says so");
  assert.equal(old.agoMs, 24.5 * HOUR, "the ago text follows the snapshot, not the load time");
  assert.equal(old.finished, 0);
  // A visit read at load stays the cut-off: a late publication never moves it, the count lower bound is max(visit, publication - 24h).
  const recent = visitAgo(2 * HOUR);
  const finishedBefore = await chain(snapshotOf({ runs: [kept(3 * HOUR)] }), GEN_MS + 3 * HOUR);
  assert.equal(model.buildOverview(finishedBefore, { refMs: GEN_MS + 3 * HOUR, visit: recent }).since.finished, 0, "finished before the visit: not 'since your last visit'");
  assert.equal(model.buildOverview(await chain(snapshotOf({ runs: [kept(90 * MIN)] })), { refMs: GEN_MS, visit: recent }).since.finished, 1, "…but finished after it: counted");
});
test("P25 Overview: a capped Workers list makes the counts a lower bound; an idle project does not claim 'no run'", async () => {
  const bodies = await shopChain();
  const capped = { ...bodies, workers: { ...bodies.workers, truncated: true } };
  const vm = model.buildOverview(capped, { refMs: GEN_MS, visit: visitAgo(3 * HOUR) });
  assert.equal(vm.truncated, true);
  assert.equal(vm.since.lowerBound, true);
  assert.equal(model.buildOverview(bodies, { refMs: GEN_MS, visit: visitAgo(3 * HOUR) }).since.lowerBound, false);
  // A project the server counts as running but whose rows were cut away.
  const none = model.buildOverview({ overview: bodies.overview, workers: { ...bodies.workers, workers: [], truncated: true } }, { refMs: GEN_MS, visit: visitFirst() });
  const shop = none.blocks.find((b) => b.slug === "shop-api");
  assert.equal(shop.runningCount, 6);
  assert.deepEqual(shop.typeRows, [], "counted by the server, rows not returned: the view says '6 running'");
  assert.equal(none.blocks.find((b) => b.slug === "mobile-app").lastFinishedAgoMs, null);
});

test("P26 Overview (edge input): names fall back to the slug; rows without a project slug are left out", () => {
  const vm = model.buildOverview({
    overview: { status: "ready", generatedAt: GEN, counts: { running: 1 }, projects: [{ slug: "slug-only", name: null, counts: { running: 1 } }, { slug: 5 }], lanes: [] },
    workers: { status: "ready", generatedAt: GEN, truncated: false, workers: [{ runId: "run_x", project: { slug: "slug-only" }, state: "running" }, { runId: "run_y", project: null, state: "running" }] },
  }, { refMs: GEN_MS, visit: visitFirst() });
  assert.equal(vm.blocks.length, 1);
  assert.equal(vm.blocks[0].name, "slug-only");
  assert.equal(vm.blocks[0].typeRows[0].count, 1);
});

// ----- Attention -----

const ids = (list) => list.map((i) => i.id);
const attentionOf = (bodies, project = null, names = new Map([["shop-api", "shop-api"]])) =>
  model.buildAttention({ attention: bodies.attention, workers: bodies.workers, projectNames: names }, { refMs: GEN_MS, project });
const itemById = (vm, id) => [...vm.decide.items, ...vm.decide.legacy, ...vm.anomalies.items, ...vm.anomalies.legacy, ...vm.resolved].find((i) => i.id === id);

/** A split review with `seatCount` seats (all gave a verdict, one FIX_FIRST) on its own reviewed run. */
function splitReview(prefix, seatCount, over = {}) {
  const seats = Array.from({ length: seatCount }, (_, i) => snapSeat(`run_${prefix}${i + 1}`, i === 0 ? "FIX_FIRST" : "PASS"));
  return {
    runs: [
      snapRun(`run_${prefix}rev`, { title: `Reviewed ${prefix}`, deliveryRequested: true, delivery: snapDelivery() }),
      ...seats.map((seat, i) => snapRun(seat.runId, { title: `Seat ${i + 1}`, terminalAt: ago((10 + i) * MIN), terminalSeq: 10 + i, deliveryRequested: false })),
    ],
    consult: snapConsult({ consultId: `consult_${prefix}`, reviewedRunId: `run_${prefix}rev`, seats, ...over }),
  };
}

test("P27 Needs you order (real chain): involved workers first, then longest lasting, then id — a 3-seat split goes before an item involving 2 runs", async () => {
  const split = splitReview("x", 3, { createdAt: ago(5 * MIN) });       // reviewed run + 3 seats = 4 workers, the NEWEST item
  const waiting = (id, since) => snapRun(`run_${id}`, { title: `Waiting ${id}`, deliveryRequested: true, delivery: snapDelivery({ settledAt: ago(since) }) });
  // Two runs involved: a quota item observed by two failed runs on one lane.
  const quota = (runId, at) => snapRun(runId, { laneId: "kimi", agentId: "kimi", state: "failed", terminalAt: ago(at), failure: { category: "provider_capacity", code: "quota_exhausted" }, capacity: { code: "quota_exhausted", observedAt: ago(at) } });
  const snap = snapshotOf({
    runs: [...split.runs, waiting("a", 3 * HOUR), waiting("b", 5 * HOUR), waiting("c", 5 * HOUR), quota("run_q1", HOUR), quota("run_q2", 2 * HOUR)],
    consults: [split.consult],
  });
  const vm = attentionOf(await chain(snap));
  const involved = Object.fromEntries(vm.decide.items.map((i) => [i.id, i.involved]));
  assert.equal(involved["consult_split:shop-api:consult_x"], 4, "the reviewed run plus its three seats");
  assert.equal(involved["capacity:kimi"], 2);
  // 4 > 2 > 1; among the one-worker items the longest waiting first, ties by id.
  assert.deepEqual(ids(vm.decide.items), [
    "consult_split:shop-api:consult_x", "capacity:kimi", "awaiting_decision:run_b", "awaiting_decision:run_c", "awaiting_decision:run_a",
  ]);
  assert.equal(vm.decide.total, 5);
});

test("P28 Alerts order (real chain): no follow-up running first, then severity (quota first), then longest lasting", async () => {
  const failed = (id, at, over = {}) => snapRun(`run_${id}`, { state: "failed", terminalAt: ago(at), failure: { category: "provider_error", code: "backend_error" }, ...over });
  const snap = snapshotOf({ runs: [
    failed("a", 3 * HOUR, { lineageRootRunId: "run_a" }),
    snapLive("run_a2", { lineageRootRunId: "run_a", startedAt: ago(2 * HOUR) }),                       // a follow-up RUNNING after run_a failed
    failed("d", 20 * MIN),
    snapLive("run_c", { liveness: "silent", quietSince: ago(40 * MIN) }),
    snapLive("run_f", { liveness: "silent", quietSince: ago(90 * MIN) }),
    snapLive("run_e", { liveness: "process_only", quietSince: ago(HOUR) }),
    snapRun("run_b", { laneId: "opus", agentId: "opus", state: "failed", terminalAt: ago(2 * HOUR), failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(2 * HOUR) } }),
    snapRun("run_q", { laneId: "kimi", agentId: "kimi", state: "failed", terminalAt: ago(30 * MIN), failure: { category: "provider_capacity", code: "quota_exhausted" }, capacity: { code: "quota_exhausted", observedAt: ago(30 * MIN) } }),
  ] });
  const vm = attentionOf(await chain(snap));
  const order = ids(vm.anomalies.items);
  const confirmed = order.indexOf("failed:run_a");
  assert.equal(confirmed, order.length - 1, "the failure whose follow-up is confirmed running sorts last");
  assert.equal(itemById(vm, "failed:run_a").followUp, "exists");
  assert.deepEqual(itemById(vm, "failed:run_a").followUpRuns, [{ runId: "run_a2", state: "running" }]);
  assert.equal(itemById(vm, "failed:run_a").followUpRunning, true);
  assert.equal(itemById(vm, "failed:run_d").followUp, "none", "a complete census and no linked run: there is none");
  assert.equal(itemById(vm, "failed:run_d").followUpRunning, false);
  // Among the rest: severity quota_exhausted › failed › silent › process_only › rate_limited; within one kind longest first.
  const rest = order.slice(0, -1).map((id) => id.split(":")[0]);
  const rank = ["capacity_alert", "failed", "silent", "process_only", "rate_limited"];
  assert.deepEqual([...rest].sort((a, b) => rank.indexOf(a) - rank.indexOf(b)), rest, `severity order: ${rest.join(" > ")}`);
  assert.ok(order.indexOf("silent:run_f") < order.indexOf("silent:run_c"), "the longer silent one first");
  assert.deepEqual(model.ALERT_SEVERITY, ["quota_exhausted", "failed", "silent", "process_only", "rate_limited"]);
});

test("P29 older than 7 days (real chain): ONE group per section; exactly 7 days and an unknown age stay in the list", async () => {
  assert.equal(model.LEGACY_AFTER_MS, 7 * DAY);
  const waiting = (id, since) => snapRun(`run_${id}`, { title: id, deliveryRequested: true, delivery: snapDelivery({ settledAt: ago(since) }) });
  const snap = snapshotOf({ runs: [
    waiting("fresh", 3 * HOUR), waiting("edge", 7 * DAY), waiting("old1", 7 * DAY + MIN), waiting("old2", 30 * DAY),
    snapLive("run_zombie", { liveness: "silent", quietSince: ago(15 * DAY) }),
    snapLive("run_recent", { liveness: "silent", quietSince: ago(40 * MIN) }),
  ] });
  const vm = attentionOf(await chain(snap));
  assert.deepEqual(ids(vm.decide.items).sort(), ["awaiting_decision:run_edge", "awaiting_decision:run_fresh"]);
  assert.deepEqual(ids(vm.decide.legacy), ["awaiting_decision:run_old2", "awaiting_decision:run_old1"], "listed when opened, longest first");
  assert.equal(vm.decide.legacy.length, 2, "the group shows its count");
  assert.equal(vm.decide.total, 4, "the section count still includes them (it matches the top bar)");
  assert.deepEqual(ids(vm.anomalies.items), ["silent:run_recent"]);
  assert.deepEqual(ids(vm.anomalies.legacy), ["silent:run_zombie"], "alerts fold the same way, in their own group");
  // An item whose time is unreadable (a hand-made body: the server always has one) is never "old".
  const odd = model.buildAttention({
    attention: { status: "ready", generatedAt: GEN, decide: [{ id: "x:1", kind: "awaiting_decision", state: "unknown", runIds: ["run_1"], projectSlugs: [], since: null, evidence: [] }], anomalies: [], resolved: [] },
    workers: { workers: [] },
  }, { refMs: GEN_MS, project: null });
  assert.deepEqual(odd.decide.items.map((i) => i.id), ["x:1"]);
  assert.equal(odd.decide.items[0].durationMs, null);
});

test("P30 project filter and names (real chain): the filter narrows the lists by slug; people read the NAME; counts stay with the Overview", async () => {
  const slug = "acme-8629bc9a";
  const proj = (s, name) => ({ slug: s, name });
  const wait = (id, project) => snapRun(`run_${id}`, { project, deliveryRequested: true, delivery: snapDelivery({ settledAt: ago(3 * HOUR) }) });
  const split = splitReview("s", 2, { projectSlug: slug, reviewedRunId: "run_srev" });
  const snap = snapshotOf({
    projects: [snapProject(slug, "Acme Agent"), snapProject("docs-site", "docs-site")],
    runs: [
      ...split.runs.map((run) => ({ ...run, project: proj(slug, "Acme Agent") })),
      wait("a", proj(slug, "Acme Agent")), wait("c", proj("docs-site", "docs-site")),
    ],
    consults: [split.consult],
  });
  const bodies = await chain(snap);
  const names = new Map(bodies.overview.projects.map((p) => [p.slug, p.name]));
  assert.deepEqual([...names], [["acme-8629bc9a", "Acme Agent"], ["docs-site", "docs-site"]]);
  const all = attentionOf(bodies, null, names);
  const filtered = attentionOf(bodies, slug, names);
  assert.deepEqual(ids(all.decide.items).sort(), ["awaiting_decision:run_a", "awaiting_decision:run_c", "consult_split:acme-8629bc9a:consult_s"]);
  assert.deepEqual(ids(filtered.decide.items).sort(), ["awaiting_decision:run_a", "consult_split:acme-8629bc9a:consult_s"]);
  // Display carries the NAME, the slug stays the key.
  assert.deepEqual(itemById(filtered, "awaiting_decision:run_a").projects, [{ slug, name: "Acme Agent" }]);
  // A name the Overview does not give falls back to the slug.
  assert.deepEqual(itemById(attentionOf(bodies, null, new Map()), "awaiting_decision:run_a").projects, [{ slug, name: slug }]);
  // The page body says which project it is filtered to, by name.
  const net = netOf(bodies);
  const main = model.buildMain({ net, page: "attention", project: slug, visit: visitFirst(), nowMs: GEN_MS });
  assert.equal(main.project, slug);
  assert.equal(main.projectName, "Acme Agent");
  // The Workers page asks the server for the project's rows: its data is keyed by that very request.
  const slugNet = netOf(bodies, ["workers"], model.INITIAL_NET, GEN_MS, slug);
  const slugMain = model.buildMain({ net: slugNet, page: "workers", project: slug, visit: visitFirst(), nowMs: GEN_MS });
  assert.equal(slugMain.projectName, "Acme Agent");
  assert.deepEqual(slugMain.bodies.workers, bodies.workers, "the project's rows reach the page from the request that fetched them");
  const unknownNet = netOf(bodies, ["workers"], model.INITIAL_NET, GEN_MS, "unknown-slug");
  assert.equal(model.buildMain({ net: unknownNet, page: "workers", project: "unknown-slug", visit: visitFirst(), nowMs: GEN_MS }).projectName, "unknown-slug");
  assert.deepEqual(model.buildMain({ net, page: "workers", project: slug, visit: visitFirst(), nowMs: GEN_MS }), { page: "message", kind: "loading" }, "rows fetched for no project are not this project's rows");
  // The list is narrower than the directory: the filter narrows what is listed, nothing else.
  assert.ok(filtered.decide.total < all.decide.total, "the page list is narrower than the directory's");
  assert.equal(model.buildTopbar.length, 3, "the top bar takes the state, the page and the clock — no filter");
});

test("P31 involved workers (real chain): a split review involves the reviewed run + ALL its seats; the title stays the reviewed run's", async () => {
  const split = splitReview("v", 3);
  // A fourth seat that has not concluded (no verdict, still running): involved too, though not in the evidence.
  const seats = [...split.consult.seats, snapSeat("run_v4", null)];
  const snap = snapshotOf({ runs: [...split.runs, snapLive("run_v4", { title: "Seat four" })], consults: [{ ...split.consult, seats }] });
  const bodies = await chain(snap);
  const raw = bodies.attention.decide.find((i) => i.kind === "consult_split");
  assert.deepEqual(raw.runIds, ["run_vrev"], "the wire keeps runIds as the runs the item hangs on");
  assert.equal(raw.seatRunIds.length, 4);
  const item = itemById(attentionOf(bodies), "consult_split:shop-api:consult_v");
  assert.equal(item.involved, 5);
  assert.deepEqual(item.workers.map((w) => w.runId), ["run_vrev", "run_v1", "run_v2", "run_v3", "run_v4"], "reviewed run first, then seats in order");
  assert.equal(item.moreWorkers, 0);
  assert.equal(item.headline, "Reviewed v", "the title is the reviewed run's");
  assert.deepEqual(item.workers[0], { runId: "run_vrev", title: "Reviewed v", lane: "glm-pro", q1: null });
  // More than the list cap: the rest is a count.
  const big = splitReview("w", 7);
  const bigItem = itemById(attentionOf(await chain(snapshotOf({ runs: big.runs, consults: [big.consult] }))), "consult_split:shop-api:consult_w");
  assert.equal(bigItem.involved, 8);
  assert.equal(bigItem.workers.length, model.WORKER_LIST_MAX);
  assert.equal(bigItem.moreWorkers, 3);
  // A lane item is headed by its lane; a worker the list does not carry shows its run number only (hand-made).
  const lane = itemById(attentionOf(await shopChain()), "rate_limited:kimi");
  assert.equal(lane.headline, "kimi");
  const gone = model.buildAttention({
    attention: { status: "ready", generatedAt: GEN, decide: [{ id: "g", kind: "awaiting_decision", state: "open", runIds: ["run_not_listed"], projectSlugs: ["shop-api"], since: ago(HOUR), evidence: [] }], anomalies: [], resolved: [] },
    workers: { workers: [] },
  }, { refMs: GEN_MS, project: null });
  assert.equal(gone.decide.items[0].headline, null);
  assert.deepEqual(gone.decide.items[0].workers, [{ runId: "run_not_listed", title: null, lane: null, q1: null }]);
});

test("P32 references (real chain): 'item id [event codes]' with the REAL event numbers; without one the bare run number; same string in both languages", async () => {
  assert.equal(model.evidenceCode({ runId: "run_a", seq: 138 }), "run_a#0138");
  assert.equal(model.evidenceCode({ runId: "run_a", seq: 12345 }), "run_a#12345");
  for (const seq of [null, undefined, 0, -1, 1.5, "7", NaN]) assert.equal(model.evidenceCode({ runId: "run_a", seq }), "run_a", `seq ${String(seq)} is not an event number`);
  assert.equal(model.evidenceCode({ runId: "", seq: 1 }), null);
  assert.equal(model.evidenceCode(null), null);
  const vm = attentionOf(await shopChain());
  // Silent: the event quietSince was taken from; failed: the failing terminal event; verification: the settled event;
  // the split review: its seats' terminal events; rate limited: the observed run.error.
  assert.equal(itemById(vm, "silent:run_r1").ref, "silent:run_r1 [run_r1#0138]");
  assert.equal(itemById(vm, "failed:run_f3").ref, "failed:run_f3 [run_f3#0090]");
  assert.equal(itemById(vm, "verification_failed:run_pay").ref, "verification_failed:run_pay [run_pay#0052]");
  assert.equal(itemById(vm, "consult_split:shop-api:consult_order").ref, "consult_split:shop-api:consult_order [run_s1#0012 run_s2#0014]");
  assert.equal(itemById(vm, "rate_limited:kimi").ref, "rate_limited:kimi [run_rl#0033]");
  assert.equal(itemById(vm, "awaiting_decision:run_old").ref, "awaiting_decision:run_old [run_old#0007]");
  // An item whose evidence has no event number (a run row without one): the bare run, flagged on screen.
  const bare = await chain(snapshotOf({ runs: [snapRun("run_nb", { state: "failed", terminalAt: ago(HOUR), failure: { category: "provider_error", code: "backend_error" } })] }));
  const bareItem = itemById(attentionOf(bare), "failed:run_nb");
  assert.equal(bareItem.ref, "failed:run_nb [run_nb]");
  assert.deepEqual(bareItem.evidence, [{ code: "run_nb", atMs: GEN_MS - HOUR, hasSeq: false }]);
  assert.equal(model.refOf({ id: "y" }), "y");
  assert.equal(model.refOf.length, 1, "no language parameter: both languages copy the identical string");
  // Duplicates collapse.
  assert.equal(model.refOf({ id: "z", evidence: [{ runId: "run_a", seq: 3 }, { runId: "run_a", seq: 3 }, { runId: "run_b", seq: null }] }), "z [run_a#0003 run_b]");
});

test("P33 evidence rows (real chain): time, event number, failure reason and follow-up come through", async () => {
  const vm = attentionOf(await shopChain());
  const failed = itemById(vm, "failed:run_f3");
  assert.deepEqual(failed.evidence, [{ code: "run_f3#0090", atMs: GEN_MS - 30 * MIN, hasSeq: true }]);
  assert.deepEqual(failed.failure, { category: "provider_error", code: "backend_error" });
  assert.equal(failed.followUp, "none");
  assert.deepEqual(failed.followUpRuns, []);
  assert.deepEqual(itemById(vm, "silent:run_r1").evidence, [{ code: "run_r1#0138", atMs: GEN_MS - 40 * MIN, hasSeq: true }]);
});

test("P34 resolved (real chain): the resolution and how long ago come through; the quota mirror is listed once", async () => {
  // run_ok finishes on the lane after the quota observation: both quota items resolve, one row in Resolved.
  const quota = snapRun("run_q", { laneId: "kimi", agentId: "kimi", state: "failed", terminalAt: ago(2 * HOUR), failure: { category: "provider_capacity", code: "quota_exhausted" }, capacity: { code: "quota_exhausted", observedAt: ago(2 * HOUR) } });
  const ok = snapRun("run_ok", { laneId: "kimi", agentId: "kimi", terminalAt: ago(30 * MIN), terminalSeq: 77 });
  const vm = attentionOf(await chain(snapshotOf({ runs: [quota, ok] })));
  assert.deepEqual(vm.resolved.map((i) => [i.id, i.resolution, i.resolvedAgoMs]), [["capacity:kimi", "later_success", 30 * MIN]]);
  assert.equal(vm.resolved[0].ref, "capacity:kimi [run_q run_ok#0077]", "the solving run's own event number is in the reference");
  assert.deepEqual(ids(vm.anomalies.items), ["failed:run_q"]);
  // A resolution with no time (hand-made): ago is unknown, order falls back to the id.
  const odd = model.buildAttention({
    attention: { status: "ready", generatedAt: GEN, decide: [], anomalies: [], resolved: [{ id: "r2", kind: "failed", state: "resolved", runIds: [], projectSlugs: [], since: null, resolvedAt: null, resolution: "superseded", evidence: [] }] },
    workers: { workers: [] },
  }, { refMs: GEN_MS, project: null });
  assert.deepEqual(odd.resolved.map((i) => [i.resolution, i.resolvedAgoMs]), [["superseded", null]]);
});

test("P39 delivery version (real chain): delivery items carry the SHORT commit; unknown is null; other kinds have none", async () => {
  const vm = attentionOf(await shopChain());
  assert.equal(model.COMMIT_SHORT_LENGTH, 8);
  assert.equal(itemById(vm, "verification_failed:run_pay").commit, "bbbbbbbb");
  assert.equal(itemById(vm, "consult_split:shop-api:consult_order").commit, "aaaaaaaa", "the reviewed run's commit");
  assert.equal(itemById(vm, "awaiting_decision:run_old").commit, "eeeeeeee");
  for (const id of ["silent:run_r1", "failed:run_f3", "rate_limited:kimi"]) assert.equal(itemById(vm, id).commit, undefined, `${id}: not a delivery item`);
  // The commit the transcript could not bind uniquely: unknown (null), not blank and not a guess.
  const unknown = await chain(snapshotOf({ runs: [snapRun("run_nc", { deliveryRequested: true, delivery: snapDelivery({
    settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, commit: null, verification: null, acceptance: { status: null, decidedAt: null }, settledAt: null, ambiguous: true,
  }) })] }));
  assert.equal(itemById(attentionOf(unknown), "delivery_ambiguous:run_nc").commit, null);
  // Not a commit shape (hand-made): unknown rather than shown.
  const odd = model.buildAttention({
    attention: { status: "ready", generatedAt: GEN, decide: [{ id: "x", kind: "awaiting_decision", state: "open", runIds: [], projectSlugs: [], since: ago(HOUR), commit: "not a commit", evidence: [] }], anomalies: [], resolved: [] },
    workers: { workers: [] },
  }, { refMs: GEN_MS, project: null });
  assert.equal(odd.decide.items[0].commit, null);
});

test("P40 quota exhausted counts in BOTH places, the same everywhere (real chain): project marker, both sections", async () => {
  const quota = (runId, laneId, at) => snapRun(runId, { laneId, agentId: laneId, state: "failed", terminalAt: ago(at), failure: { category: "provider_capacity", code: "quota_exhausted" }, capacity: { code: "quota_exhausted", observedAt: ago(at) } });
  const limited = snapRun("run_rl", { laneId: "opus", agentId: "opus", state: "failed", terminalAt: ago(HOUR), failure: { category: "provider_capacity", code: "rate_limited" }, capacity: { code: "rate_limited", observedAt: ago(HOUR) } });
  const check = async (runs, expected) => {
    const bodies = await chain(snapshotOf({ runs }));
    const net = netOf(bodies);
    const vm = attentionOf(bodies);
    const block = model.buildOverview(bodies, { refMs: GEN_MS, visit: visitFirst() }).blocks[0];
    // One number everywhere: project marker = the rows of the section.
    assert.deepEqual([block.decide, vm.decide.total], [expected.needsYou, expected.needsYou]);
    assert.deepEqual([block.anomalies, vm.anomalies.total], [expected.alerts, expected.alerts]);
    return vm;
  };
  // Only quota exhausted: Needs you 1; Alerts = the failed run + the quota mirror.
  const onlyQuota = await check([quota("run_q", "kimi", HOUR)], { needsYou: 1, alerts: 2 });
  assert.deepEqual(onlyQuota.anomalies.items.map((i) => i.id).sort(), ["capacity_alert:kimi", "failed:run_q"]);
  assert.equal(itemById(onlyQuota, "capacity_alert:kimi").kind, "quota_exhausted");
  assert.notEqual(ids(onlyQuota.decide.items)[0], "capacity_alert:kimi");
  // Quota exhausted AND throttled: Needs you counts the quota only; Alerts adds the throttling.
  const both = await check([quota("run_q", "kimi", HOUR), limited], { needsYou: 1, alerts: 4 });
  assert.deepEqual(both.anomalies.items.map((i) => i.id).filter((id) => !id.startsWith("failed:")).sort(), ["capacity_alert:kimi", "rate_limited:opus"]);
  // The quota cells carry the same marks, once per lane, in the cell that owns it (a kimi subscription owns
  // the exhausted lane; opus has no subscription and rides a bare cell).
  const marksBodies = await chain(snapshotOf({ runs: [quota("run_q", "kimi", HOUR), limited] }));
  const markedCells = workers.buildQuota({
    quota: { body: { refreshing: false, readAt: ago(2 * HOUR), subscriptions: [{ brand: "kimi", lanes: ["kimi"], status: "ok", windows: [], balances: [] }], laneBrands: {} }, refreshing: false },
    overview: marksBodies.overview,
  });
  assert.deepEqual(markedCells.cells.map((cell) => [cell.key, cell.marks.map((mark) => [mark.lane, mark.kind])]), [
    ["sub:kimi", [["kimi", "quota_exhausted"]]],
    ["lane:opus", [["opus", "rate_limited"]]],
  ]);
  // The two rows have different ids: selecting one does not select the other.
  assert.notEqual(itemById(both, "capacity:kimi").id, itemById(both, "capacity_alert:kimi").id);
});

test("P35 buildMain: a page without its own retained data is a message (the problem, else loading)", async () => {
  const bodies = await shopChain();
  assert.deepEqual(mainOf(model.INITIAL_NET, "overview"), { page: "message", kind: "loading" });
  assert.deepEqual(mainOf({ ...model.INITIAL_NET, problem: "network" }, "overview"), { page: "message", kind: "network" });
  assert.deepEqual(mainOf({ ...model.INITIAL_NET, problem: "unauthorized" }, "overview"), { page: "message", kind: "unauthorized" });
  // After the Overview's own cycle: Workers (rows + items) has not been polled yet, so it has no data of its own.
  const net = netOf(bodies, ["overview"]);
  assert.equal(mainOf(net, "overview").page, "map");
  assert.deepEqual(mainOf(net, "workers"), { page: "message", kind: "loading" });
  assert.deepEqual(mainOf(net, "attention"), { page: "message", kind: "loading" });
  const all = netOf(bodies);
  assert.equal(mainOf(all, "workers").page, "hist");
  const filtered = netOf(bodies, ["workers"], model.INITIAL_NET, GEN_MS, "shop-api");
  const workers = mainOf(filtered, "workers", { project: "shop-api" });
  assert.deepEqual([workers.page, workers.project, workers.projectName], ["hist", "shop-api", "shop-api"]);
  assert.deepEqual(Object.keys(workers.bodies).sort(), ["attention", "overview", "workers"], "the page body carries the three bodies of its publication");
  assert.deepEqual(mainOf(all, "workers", { project: "shop-api" }), { page: "message", kind: "loading" }, "data fetched for another filter is not this filter's data");
  const stale = model.applyCycle(all, { page: "map", paths: PAGE_PATHS.map, results: PAGE_PATHS.map.map(() => ({ ok: false, reason: "network" })) }, GEN_MS + 5000);
  assert.equal(mainOf(stale, "map").page, "map", "stale data is still shown");
});

test('P41 the Need-you landing is gone from the fragment: section= is no state on any page, it is not written, and the old attention links still land on Now', () => {
  for (const hash of ['#now?section=need', '#now?project=shop-api&section=need', '#hist?section=need', '#map?section=need', '#now?section=need&section=x']) {
    const page = hash.slice(1, hash.indexOf('?'));
    const without = hash.replace(/[?&]section=[^&]*/g, '').replace('&', '?');
    assert.deepEqual(model.parseHash(hash), model.parseHash(without.startsWith('#') && without.includes('=') ? without : `#${page}`), hash);
    assert.ok(!('section' in model.parseHash(hash)), 'the page state has no section');
  }
  assert.deepEqual(model.parseHash('#attention?section=decide'), model.parseHash('#now'));
  assert.deepEqual(model.parseHash('#attention?section=anomalies'), model.parseHash('#now'));
  assert.equal(model.formatHash({ page: 'now', project: 'shop-api', section: 'need' }), '#now?project=shop-api', 'a section is never written');
  assert.equal(model.formatHash({ page: 'now', section: 'bogus' }), '#now');
  for (const [page, project] of [['now', 'shop-api'], ['now', null], ['hist', 'docs-site'], ['map', null]]) {
    const hash = model.formatHash({ page, project });
    const parsed = model.parseHash(hash);
    assert.equal(model.formatHash(parsed), hash, hash);
  }
});


// =====================================================================
// V) VIEWS — against a tiny in-memory DOM
// =====================================================================

class FakeText {
  constructor(text) { this.nodeType = 3; this.textContent = text; this.parent = null; }
  get parentNode() { return this.parent; }
}

class FakeNode {
  constructor(tag) {
    this.tag = tag; this.children = []; this.attrs = new Map(); this.listeners = new Map();
    this.parent = null; this.className = ""; this.ownText = null; this.nodeType = 1;
    // The one CSSOM surface the page writes (the quota bar's fill; the scroll thumbs elsewhere): style properties.
    this.style = {};
  }
  get parentNode() { return this.parent; }
  get textContent() {
    return this.ownText !== null ? this.ownText : this.children.map((c) => c.textContent).join("");
  }
  set textContent(value) { this.ownText = String(value); this.children = []; }
  append(...nodes) {
    for (const node of nodes) {
      // The real DOM turns null / arrays into the text "null" / "[object …]": refuse them here.
      assert.ok(node instanceof FakeNode || node instanceof FakeText, `only nodes can be appended, got ${String(node)}`);
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    // Like a browser: removed nodes are detached, focus inside them falls back to nothing and a
    // selection anchored inside them is gone.
    if (fakeDocument.activeElement !== null && this.contains(fakeDocument.activeElement)) fakeDocument.activeElement = null;
    if (fakeSelection.ranges.length > 0 && this.contains(fakeSelection.anchorNode)) fakeSelection.ranges = [];
    for (const old of this.children) old.parent = null;
    this.children = [];
    this.ownText = null;
    this.append(...nodes);
  }
  setAttribute(name, value) { this.attrs.set(name, String(value)); }
  removeAttribute(name) { this.attrs.delete(name); }
  getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
  addEventListener(event, fn) { this.listeners.set(event, [...(this.listeners.get(event) ?? []), fn]); }
  click() { for (const fn of this.listeners.get("click") ?? []) fn({ type: "click" }); }
  contains(node) { for (let n = node; n; n = n.parent) if (n === this) return true; return false; }
  focus() { fakeDocument.activeElement = this; }
  walk(visit) { for (const child of this.children) { if (child instanceof FakeNode) { visit(child); child.walk(visit); } } }
  querySelectorAll(selector) {
    const attr = /^\[([a-z-]+)\]$/.exec(selector)?.[1];
    assert.ok(attr, `fake DOM supports only [attr] selectors, got ${selector}`);
    const out = [];
    this.walk((node) => { if (node.attrs.has(attr)) out.push(node); });
    return out;
  }
}

const fakeDocument = {
  activeElement: null,
  createElement: (tag) => new FakeNode(tag),
  // The SVG marks (brand logos, window icons) are built with createElementNS: the tag is what matters here.
  createElementNS: (ns, tag) => new FakeNode(tag),
  createTextNode: (text) => new FakeText(text),
  createRange: () => ({ selectNodeContents(node) { this.node = node; } }),
};
/** One window selection: a list of ranges, each anchored on the node that was selected. */
const fakeSelection = {
  ranges: [],
  get rangeCount() { return this.ranges.length; },
  get isCollapsed() { return this.ranges.length === 0; },
  get anchorNode() { return this.ranges[0]?.node ?? null; },
  removeAllRanges() { this.ranges = []; },
  addRange(range) { this.ranges.push(range); },
};
const fakeWindow = { getSelection: () => fakeSelection };
globalThis.document = fakeDocument;
globalThis.window = fakeWindow;
after(() => { delete globalThis.document; delete globalThis.window; });

const { renderTopbar, renderTabbar, renderMain, selectRefText, focusCard, needQuote } = await import("../../src/owner-dashboard/v2/views.js");
const { renderWorkersPage } = await import("../../src/owner-dashboard/v2/workersview.js");

const find = (root, pred) => { const out = []; root.walk((n) => { if (pred(n)) out.push(n); }); return out; };
const byClass = (root, cls) => find(root, (n) => n.className.split(" ").includes(cls));
const byTag = (root, tag) => find(root, (n) => n.tag === tag);
const withText = (root, text) => find(root, (n) => n.textContent === text);
const region = () => { const node = new FakeNode("div"); fakeDocument.activeElement = null; fakeSelection.ranges = []; return node; };
const noopActions = () => {
  const calls = [];
  const rec = (name) => (...args) => { calls.push([name, ...args]); };
  return {
    calls,
    navigate: rec("navigate"), clearFilter: rec("clearFilter"), setLang: rec("setLang"), setTheme: rec("setTheme"), select: rec("select"),
    toggleLegacy: rec("toggleLegacy"), toggleResolved: rec("toggleResolved"), copyRef: rec("copyRef"),
    openRun: rec("openRun"), openWorker: rec("openWorker"), closeRun: rec("closeRun"), toggleCardFold: rec("toggleCardFold"), toggleMenu: rec("toggleMenu"),
    setFilter: rec("setFilter"), setQuery: rec("setQuery"), toggleStarting: rec("toggleStarting"), toggleDropdown: rec("toggleDropdown"), closeDropdown: rec("closeDropdown"),
    setTab: rec("setTab"), toggleFiles: rec("toggleFiles"), toggleImage: rec("toggleImage"), copyWorkerRef: rec("copyWorkerRef"), togglePano: rec("togglePano"), togglePanoRest: rec("togglePanoRest"), copyOpenFailures: rec("copyOpenFailures"),
    toggleQuotaPick: rec("toggleQuotaPick"), refreshQuota: rec("refreshQuota"),
  };
};
const UI0 = (over = {}) => ({ selected: null, legacyOpen: { wait: false }, resolvedOpen: false, copy: null, startingOpen: false, pick: null, brands: {}, ...over, folds: cardsOpen(over.folds) });
/** The History page vm of a net: buildMain's body plus the view state (filters live in the fragment). */
const workersVmOf = (net, view = workers.emptyView()) => workers.workersPage(mainOf(net, "hist", { project: view.project }), view);
/** The Now page vm of a net (the Need-you section replaced the Attention page; batch 235a). */
const nowVmOf = async (project = null, bodies = null) => workers.nowPage(mainOf(netOf(bodies ?? await getShop()), "now", { project }), project);

let shopBodiesOnce = null;
const getShop = () => (shopBodiesOnce ??= shopChain());
async function overviewVm(visit = visitAgo(3 * HOUR)) {
  return workers.mapPage(mainOf(netOf(await getShop()), "map", { visit }));
}
const topbarOf = (net, page = "now", nowMs = GEN_MS) => model.buildTopbar(net, page, nowMs);

test("V1 the thin top bar: Agent Union + the small word, the freshness words, and the ⋯ menu carrying the language switch and the theme switch (which says what it does); the bar itself has neither nav nor counts", async () => {
  const net = netOf(await getShop());
  const root = region();
  const actions = noopActions();
  renderTopbar(root, topbarOf(net, "now"), "en", actions, "dark", false);
  assert.deepEqual(byClass(root, "brand").map((n) => n.children[0].textContent), ["Agent Union"]);
  assert.equal(byClass(root, "brand-sub")[0].textContent, "Dashboard");
  // Freshness with its square; a status, not a control.
  const fresh = byClass(root, "fresh")[0];
  assert.equal(fresh.getAttribute("role"), "status");
  assert.equal(fresh.textContent, "Live");
  // The menu button; the menu itself is not drawn while closed.
  const menuBtn = byClass(root, "menu-btn")[0];
  assert.equal(menuBtn.getAttribute("type"), "button");
  assert.equal(menuBtn.textContent, "⋯");
  assert.equal(byClass(root, "menu").length, 0, "closed: no menu");
  assert.equal(byClass(root, "nav-btn").length, 0, "the nav buttons are the tab bar's now");
  assert.equal(byClass(root, "badge").length, 0, "no counts on the bar");
  menuBtn.click();
  assert.deepEqual(actions.calls.pop(), ["toggleMenu", true]);
  // Open: language EN | 中 and the theme switch, in the menu.
  const open = region();
  renderTopbar(open, topbarOf(net, "now"), "en", actions, "dark", true);
  const menu = byClass(open, "menu")[0];
  const buttons = byTag(menu, "button");
  assert.deepEqual(buttons.map((b) => [b.textContent, b.getAttribute("aria-pressed")]), [["EN", "true"], ["中", "false"], ["Switch to light", null]]);
  for (const b of buttons) assert.equal(b.getAttribute("type"), "button");
  buttons[1].click();
  assert.deepEqual(actions.calls.pop(), ["setLang", "zh"]);
  buttons[2].click();
  assert.deepEqual(actions.calls.pop(), ["setTheme", "light"]);
});

test("V1b the theme switch says what the click does, in both languages and from both states (in the menu)", () => {
  for (const [lang, dark, light] of [["en", "Switch to light", "Switch to dark"], ["zh", "切换到浅色", "切换到深色"]]) {
    const rootDark = region();
    renderTopbar(rootDark, { page: "now", freshness: { kind: "loading", sinceMs: null } }, lang, noopActions(), "dark", true);
    assert.equal(byClass(rootDark, "theme-btn")[0].textContent, dark);
    const rootLight = region();
    renderTopbar(rootLight, { page: "now", freshness: { kind: "loading", sinceMs: null } }, lang, noopActions(), "light", true);
    assert.equal(byClass(rootLight, "theme-btn")[0].textContent, light);
  }
});

test("V2 the Need-you bar is gone: nothing is drawn above the page, whatever is waiting — the waiting items are the page's own section", async () => {
  const net = netOf(await getShop());
  const root = region();
  renderTopbar(root, topbarOf(net, "now"), "en", noopActions(), "dark", false);
  assert.equal(byClass(root, "alert").length, 0);
  assert.ok(!/needs you|awaiting your decision|需要你|拍板/i.test(root.textContent));
  const page = region();
  renderMain(page, await nowVmOf(), "en", UI0({ folds: { "sec:wait": true } }), noopActions());
  assert.ok(find(page, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:")).length > 0, "the items that used to be counted in the bar are rows of the page's own section");
});

test("V3 the freshness words: Live while fresh, Auto-refresh while nothing is loaded; Offline · last [date] HH:MM only while a request fails, Not updating since [date] HH:MM when the server answers but the data lags", () => {
  const text = (freshness, lang = "en") => {
    const root = region();
    renderTopbar(root, { page: "now", freshness }, lang, noopActions(), "dark", false);
    return byClass(root, "fresh")[0].textContent;
  };
  const at = new Date(2026, 10, 26, 10, 41).getTime();
  assert.equal(text({ kind: "polling", sinceMs: null }), "Live");
  assert.equal(text({ kind: "polling", sinceMs: null }, "zh"), "实时");
  assert.equal(text({ kind: "loading", sinceMs: null }), "Auto-refresh");
  assert.equal(text({ kind: "loading", sinceMs: null }, "zh"), "自动刷新");
  // A request is failing: the server really is unreachable — the old words stand.
  assert.equal(text({ kind: "stale", cause: "offline", sinceMs: at }), "Offline · last 11-26 10:41", "an earlier day carries its date");
  assert.equal(text({ kind: "stale", cause: "offline", sinceMs: at }, "zh"), "已断开 · 最后 11-26 10:41");
  assert.equal(text({ kind: "stale", cause: "offline", sinceMs: null }), "Offline");
  // The server answers, its refresh lags: the page says the DATA is old, never that it is disconnected.
  // {time} is WHEN it started being old (generatedAt + STALE_AFTER_MS, or the server's first failed refresh),
  // not when the data was made: "since", never "as of".
  assert.equal(text({ kind: "stale", cause: "lagging", sinceMs: at }), "Not updating since 11-26 10:41");
  assert.equal(text({ kind: "stale", cause: "lagging", sinceMs: at }, "zh"), "数据未更新 · 自 11-26 10:41 起");
  assert.equal(text({ kind: "stale", cause: "lagging", sinceMs: null }), "Not updating");
  assert.equal(text({ kind: "stale", cause: "lagging", sinceMs: null }, "zh"), "数据未更新");
  assert.equal(text({ kind: "loading", sinceMs: null }), "Auto-refresh", "a 401 is shown like loading/connection, not as a missing key");
});

test("V3b a snapshot that stops being renewed says Not updating since the moment it crossed the limit; a failing request says Offline (from the real state)", async () => {
  const net = netOf(await getShop(), ["map"], model.INITIAL_NET, GEN_MS);
  const label = (state, nowMs) => {
    const root = region();
    renderTopbar(root, topbarOf(state, "map", nowMs), "en", noopActions(), "dark", false);
    return byClass(root, "fresh")[0].textContent;
  };
  assert.equal(label(net, GEN_MS + 5000), "Live");
  assert.equal(label(net, GEN_MS + 3 * MIN), "Live");
  assert.equal(label(net, GEN_MS + 3 * MIN + 1000), `Not updating since ${i18n.formatWhen(GEN_MS + 3 * MIN)}`);
  assert.equal(label(net, GEN_MS + 10 * MIN), `Not updating since ${i18n.formatWhen(GEN_MS + 3 * MIN)}`, "the first moment, however long it lasts");
  // The server goes away: the same bar switches to the disconnect words, since the first failure.
  const failing = model.applyCycle(net, { page: "map", paths: PAGE_PATHS.map, results: PAGE_PATHS.map.map(() => ({ ok: false, reason: "network" })) }, GEN_MS + 4 * MIN);
  assert.equal(label(failing, GEN_MS + 4 * MIN + 1000), `Offline · last ${i18n.formatWhen(GEN_MS + 3 * MIN)}`, "the since is unchanged (the crossing), the cause says offline");
  const coldFail = model.applyCycle(net, { page: "map", paths: PAGE_PATHS.map, results: PAGE_PATHS.map.map(() => ({ ok: false, reason: "network" })) }, GEN_MS + 5000);
  assert.equal(label(coldFail, GEN_MS + 6000), `Offline · last ${i18n.formatWhen(GEN_MS + 5000)}`, "a request failing while the data is still young: since the failure");
});
test("V4 the Map (real chain): the five stations (no past-24-hours card: 242b round 4 moved it to History), a project card per project with live things, a track per task that opens the detail; never 'queued'", async () => {
  const root = region();
  const actions = noopActions();
  renderMain(root, await overviewVm(), "en", UI0({ pzOpen: { "shop-api": true, "docs-site": true } }), actions);
  assert.equal(byClass(root, "headline").length, 0, "no headline line (the prototype's map has none)");
  assert.equal(byClass(root, "since").length, 0, "no since-your-visit line here");
  assert.equal(byClass(root, "pz-day").length, 0, "the past-24-hours card is History's now");
  const head = byClass(root, "pz-head")[0];
  assert.deepEqual(byClass(head, "pz-sg").map((cell) => byTag(cell, "b")[0].textContent), ["Dispatch", "Work", "Deliver", "Verify", "Lead's turn"], "the five stations, in order");
  const blocks = byClass(root, "pz-proj");
  assert.deepEqual(blocks.map((block) => byTag(block, "b")[0].textContent), ["shop-api", "docs-site"], "the heads name the projects, the one with something waiting first; a project with nothing live is not drawn");
  const task = find(root, (n) => n.getAttribute("data-fk") === "pz:run_r2")[0];
  assert.ok(task && task.tag === "button", "a track per live task, addressable by run");
  task.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_r2"]);
  assert.ok(!/queued/i.test(root.textContent), "never 'queued'");
});

test("V5 the Map: a delivered task with its reviewers is ONE track; the project band is folded by default (240) and opens / folds by its own click", async () => {
  const vm = await overviewVm();
  const closed = region();
  renderMain(closed, vm, "en", UI0(), noopActions());
  assert.equal(find(closed, (n) => n.getAttribute("data-fk") === "pz:run_rev").length, 0, "folded by default: no track yet");
  assert.equal(byClass(closed, "pz-dens").length >= 1, true, "the line of squares stands in");
  const root = region();
  const actions = noopActions();
  renderMain(root, vm, "en", UI0({ pzOpen: { "shop-api": true, "docs-site": true } }), actions);
  const review = find(root, (n) => n.getAttribute("data-fk") === "pz:run_rev")[0];
  assert.ok(review, "the reviewed run stands for its task: one track, no track per reviewer");
  // 240f (sol's must-fix 3, Lead's ruling): the tag is the shown session's own verdict fact (its seats' Q1).
  assert.deepEqual(byClass(review, "pz-tags")[0].children.map((tag) => tag.textContent), ["3 reviewers", "Reviewers disagree"], "its reviewers; their own disagreement is said while a seat still runs");
  review.click();
  assert.equal(actions.calls.at(-1)[0], "openRun", "the track opens the run");
  const band = find(root, (n) => n.getAttribute("data-fk") === "pzp:shop-api")[0];
  assert.equal(band.getAttribute("aria-expanded"), "true", "the Owner opened it");
  band.click();
  assert.deepEqual(actions.calls.at(-1), ["togglePano", "shop-api", true], "the band says what is drawn now, the app flips it");
});

test("V6 the Map in Chinese (real chain): interface words change, data does not; the same blocks", async () => {
  const vm = await overviewVm();
  const en = region();
  const zh = region();
  renderMain(en, vm, "en", UI0(), noopActions());
  renderMain(zh, vm, "zh", UI0(), noopActions());
  assert.match(byClass(zh, "pz-ph")[0].textContent, /件在动/, "the band's count reads in Chinese");
  assert.match(byClass(zh, "pz-cap")[0].textContent, /此刻 · 每件事走到哪一站/, "the loop's title in Chinese");
  // Verbatim data: project names, task titles.
  const names = (root) => byClass(root, "pz-proj").map((b) => byTag(b, "b")[0].textContent);
  const titles = (root) => find(root, (n) => n.className.split(" ").includes("ttl")).map((n) => n.textContent);
  assert.deepEqual(names(zh), names(en));
  assert.deepEqual(titles(zh), titles(en));
  const shape = (root) => JSON.stringify([byClass(root, "pz-proj").length, byClass(root, "pz-task").length, byTag(root, "button").length]);
  assert.equal(shape(zh), shape(en));
});

test("V7 the Map: a capped list says so in a note; an empty directory says so (the 'at least' card lives in History now, tested in the Map/History file)", async () => {
  const bodies = await getShop();
  const clean = region();
  renderMain(clean, workers.mapPage(mainOf(netOf(bodies, ["map"]), "map", { visit: visitFirst() })), "en", UI0(), noopActions());
  assert.equal(byClass(clean, "note").length, 0, "no notice when the list is complete");
  assert.equal(byClass(clean, "pz-day").length, 0, "no card to say 'at least' on");
  // The runs list was capped: the notice is shown (the tracks may be incomplete).
  const capped = { ...bodies, workers: { ...bodies.workers, truncated: true } };
  const root = region();
  renderMain(root, workers.mapPage(mainOf(netOf(capped, ["map"]), "map", { visit: visitFirst() })), "en", UI0(), noopActions());
  assert.equal(byClass(root, "note").length, 1, "the truncation notice");
  assert.doesNotMatch(root.textContent, /at least/, "the Map never carries the card's lower-bound words");
  const zh = region();
  renderMain(zh, workers.mapPage(mainOf(netOf(capped, ["map"]), "map", { visit: visitFirst() })), "zh", UI0(), noopActions());
  assert.equal(byClass(zh, "note").length, 1, "same notice in Chinese");
  assert.doesNotMatch(zh.textContent, /至少/, "nor in Chinese");
  // Empty directory.
  const nothing = await chain(snapshotOf({ projects: [], runs: [] }));
  const root2 = region();
  renderMain(root2, workers.mapPage(mainOf(netOf(nothing, ["map"]), "map")), "en", UI0(), noopActions());
  assert.equal(byClass(root2, "empty")[0].textContent, "No projects yet.");
  assert.equal(byClass(root2, "pz-proj").length, 0);
});

test("V8 the Now page (real chain): the fixed sections — 01 Local lanes, 02 Working, 03 Waiting for the Lead FOLDED with its count and the oldest wait on the head, 04 Just finished folded with its count; opened, one compact row per waiting task, longest wait first", async () => {
  const root = region();
  const actions = noopActions();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", UI0(), actions);
  const secs = byClass(root, "sec");
  assert.deepEqual(secs.map((s) => [byTag(s, "em")[0].textContent, byTag(s, "b")[0].textContent, byClass(s, "sec-n")[0]?.textContent ?? null]),
    [["01", "Local lanes", null], ["02", "Working", String(vm.active.entries.length + vm.starting.cards.length)], ["03", "Waiting for the Lead", String(vm.wait.total)], ["04", "Just finished", String(vm.recent.entries.length)]]);
  assert.equal(vm.wait.total, 4, "tasks, not runs: the stopped ones (the split review's task is Running while its seat is out), one folded away");
  // No section is a jump target any more.
  assert.equal(find(root, (n) => n.getAttribute("data-section-title") !== null || n.getAttribute("tabindex") !== null).length, 0);
  // 03 and 04 fold: closed by default, the folded 03 head carrying the oldest wait in the warning colour.
  const waitFold = find(root, (n) => n.getAttribute("data-fk") === "fold:sec:wait")[0];
  assert.equal(waitFold.getAttribute("aria-expanded"), "false");
  assert.equal(find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:")).length, 0, "closed: no waiting rows are drawn");
  assert.match(byClass(waitFold, "q-hint")[0].textContent, /^longest wait \d/, "the oldest wait rides the folded head");
  const doneFold = find(root, (n) => n.getAttribute("data-fk") === "fold:sec:done")[0];
  assert.equal(doneFold.getAttribute("aria-expanded"), "false");
  assert.equal(find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("row:")).length, 0, "04 closed too");
  // Opened: the waiting rows in the view model's order (the longest wait first), the status at line 1's right.
  const open = region();
  renderMain(open, vm, "en", UI0({ folds: { "sec:wait": true } }), actions);
  const waitingRows = find(open, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:"));
  assert.deepEqual(waitingRows.map((row) => byClass(row, "row-title")[0].textContent), vm.wait.items.map((item) => item.entry.card.title), "one row per waiting task, in the list's order");
  assert.equal(waitingRows.length, vm.wait.items.length);
  assert.deepEqual(vm.wait.items.map((item) => item.kind).sort(), ["failed", "failed", "verification_failed"], "what has STOPPED waits: the split review's task is Running while its seat is still out");
  const waiting = waitingRows.find((row) => row.getAttribute("data-fk") === `need:${vm.wait.items.find((i) => i.kind === "verification_failed").id}`);
  assert.equal(byClass(waiting, "rl-st").length, 1, "the status word at line 1's right, from the data");
  assert.equal(byClass(waiting, "seat").length + byClass(waiting, "copybox").length + byClass(waiting, "card-fold").length, 0, "no chips, no copy line, no details fold");
  assert.equal(byClass(open, "stages").length >= 1, true, "the opened running cards carry their track");
  assert.equal(find(open, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("anom:")).length, 0, "no compact anomaly rows: they are rows in the one list");
  // The older-than-7-days group is ONE fold at the END of the section's rows (leftovers, not news).
  const legacy = byClass(open, "legacy");
  assert.equal(legacy.length, 1, "one older-than-7-days fold (decide and anomalies together)");
  assert.equal(byClass(legacy[0], "disclosure")[0].textContent, "Older than 7 days (1)");
  assert.equal(byClass(legacy[0], "row").length, 0, "folded by default");
  assert.equal(vm.wait.sinceMs, Math.min(...vm.wait.items.map((item) => item.sinceMs)), "'the longest wait' leaves the folded ones out");
});

test("V8b a failure is a waiting row (its square is red, the row opens its run); a silent run and a lane's alert are NOT — a silent run is a going card in Running, a throttled lane is the lane's own note", async () => {
  const root = region();
  const actions = noopActions();
  const vm = await nowVmOf();
  renderMain(root, vm, "en", UI0({ folds: { "sec:wait": true } }), actions);
  const failed = find(root, (n) => n.getAttribute("data-fk") === "need:failed:run_rl")[0];
  assert.ok(failed && failed.tag === "button", "the waiting row is the button");
  assert.equal(byClass(failed, "row-title")[0].textContent, "Throttled");
  assert.equal(byClass(failed, "rl-st")[0].textContent, "Failed");
  assert.ok(byClass(failed, "rl-st")[0].className.split(" ").includes("bad"), "the failure tone rides the status word");
  failed.click();
  assert.deepEqual(actions.calls.pop(), ["openRun", "run_rl"]);
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "need:rate_limited:kimi").length, 0, "a throttled lane is not a thing waiting for the Lead");
  assert.equal(find(root, (n) => n.getAttribute("data-fk") === "need:silent:run_r1").length, 0, "neither is a run that is still going, only quiet");
  // A silent run's card is in Running: how long it has been quiet is its status word, in the attention colour.
  const silentCard = find(root, (n) => n.getAttribute("data-fk") === "card:run_r1")[0].parent;
  assert.equal(byClass(silentCard, "card-title")[0].textContent, "Migrate orders table");
  assert.equal(byClass(silentCard, "stt")[0].textContent, "no activity 00:40", "240f: the one clock (no seconds)");
  assert.ok(byClass(silentCard, "stt")[0].className.split(" ").includes("tone-warn"));
  // A failed run is the failure colour, not the attention colour.
  assert.ok(byClass(failed, "sym")[0].className.split(" ").includes("sym-bad"), "failed is red");
});

test("V8c a failure whose retry has already started ranks last (the model's own order), still — never 'unknown'", async () => {
  const bodies = await chain(snapshotOf({ runs: [
    snapRun("run_first", { title: "Export orders", state: "failed", terminalAt: ago(3 * HOUR), terminalSeq: 21, failure: { category: "provider_error", code: "backend_error" } }),
    snapRun("run_retry1", { title: "Export orders (retry)", retryOf: "run_first", state: "failed", startedAt: ago(2 * HOUR), terminalAt: ago(100 * MIN), failure: { category: "provider_error", code: "backend_error" } }),
    snapLive("run_retry2", { title: "Export orders (retry 2)", retryOf: "run_first", startedAt: ago(30 * MIN) }),
    snapRun("run_b", { title: "B", state: "failed", terminalAt: ago(2 * HOUR), failure: { category: "provider_error", code: "backend_error" } }),
  ] }));
  const vm = workers.nowPage(mainOf(netOf(bodies), "now"), null);
  const order = vm.need.anomalies.items.map((item) => item.id).filter((id) => id.startsWith("failed:run_") && !id.includes("retry"));
  assert.deepEqual(order, ["failed:run_b", "failed:run_first"], "a retry in progress pushes the item to the end; the longest lasting of the rest first");
  assert.equal(vm.need.anomalies.items.find((item) => item.id === "failed:run_first").followUp, "exists");
  assert.deepEqual(vm.need.anomalies.items.find((item) => item.id === "failed:run_first").followUpRuns.map((run) => run.state), ["failed", "running"]);
});

test("V9 a waiting row: the sentence it stands for ends with the reference, in both languages; the machine reference and the old details fold are not on the page — the detail's head copies that sentence", async () => {
  const vm = await nowVmOf();
  const root = region();
  const actions = noopActions();
  const item = vm.wait.items.find((i) => i.kind === "verification_failed");
  renderMain(root, vm, "en", UI0({ folds: { "sec:wait": true } }), actions);
  const row = find(root, (n) => n.getAttribute("data-fk") === `need:${item.id}`)[0];
  assert.ok(row, "the waiting row");
  assert.equal(row.tag, "button");
  assert.equal(byClass(row, "copybox").length, 0, "no copy box");
  assert.equal(byClass(row, "ref").length + byClass(row, "card-fold").length, 0, "no details fold, no machine reference on the page");
  const quote = needQuote(item, "en");
  assert.ok(quote.endsWith(item.ref), "the phrase ends with the reference");
  assert.ok(quote.startsWith("Look into") || quote.startsWith("Handle"), `${quote}: an ask, not just the code`);
  // 中文: the ask's words change; the reference does not.
  const zhQuote = needQuote(item, "zh");
  assert.ok(zhQuote.endsWith(item.ref));
  assert.notEqual(zhQuote, quote);
  const zhRoot = region();
  renderMain(zhRoot, vm, "zh", UI0({ folds: { "sec:wait": true } }), noopActions());
  assert.ok(find(zhRoot, (n) => n.getAttribute("data-fk") === `need:${item.id}`)[0], "the row is drawn in Chinese too");
});

test("V10 opening a run from the Now page goes through the fragment, from every kind of row", async () => {
  const vm = await nowVmOf();
  const root = region();
  const actions = noopActions();
  renderMain(root, vm, "en", UI0({ folds: { "sec:wait": true, "sec:done": true } }), actions);
  const click = (fk) => {
    find(root, (n) => n.getAttribute("data-fk") === fk)[0].click();
    return actions.calls.pop();
  };
  const runOfFirstCard = vm.active.entries[0].kind === "card" ? vm.active.entries[0].card.runId : vm.active.entries[0].cards[0].runId;
  assert.deepEqual(click(`card:${runOfFirstCard}`), ["openRun", runOfFirstCard], "a running card");
  assert.deepEqual(click(`need:failed:run_rl`), ["openRun", "run_rl"], "a waiting card");
  const recent = vm.recent.entries[0];
  const recentRun = recent.kind === "card" ? recent.card.runId : recent.cards[0].runId;
  assert.deepEqual(click(`row:${recentRun}`), ["openRun", recentRun], "a finished row");
});

test("V11 the older-than-7-days fold opens on request; nothing anywhere draws the two fixed sections only (03 skipped, 04 counted, the numbers never renumber)", async () => {
  const vm = await nowVmOf();
  const root = region();
  const actions = noopActions();
  renderMain(root, vm, "en", { ...UI0(), legacyOpen: { wait: true }, folds: { "sec:wait": true } }, actions);
  const legacy = byClass(root, "legacy")[0];
  assert.equal(byClass(legacy, "disclosure")[0].getAttribute("aria-expanded"), "true");
  const folded = find(legacy, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:"));
  assert.equal(folded.length, vm.wait.legacy.length);
  assert.equal(byClass(legacy, "row-title")[0].textContent, "Old delivery");
  byClass(legacy, "disclosure")[0].click();
  assert.deepEqual(actions.calls.pop(), ["toggleLegacy", "wait"]);
  // Nothing at all: 03 has nothing to fold and is skipped; 04 keeps ITS number — the sections never renumber.
  const calm = await chain(snapshotOf({ runs: [snapRun("run_calm", { terminalAt: ago(30 * MIN) })] }));
  const quietRoot = region();
  renderMain(quietRoot, await nowVmOf(null, calm), "en", UI0(), actions);
  assert.deepEqual(byClass(quietRoot, "sec").map((s) => [byTag(s, "em")[0].textContent, byTag(s, "b")[0].textContent]),
    [["01", "Local lanes"], ["02", "Working"], ["04", "Just finished"]]);
  assert.equal(byClass(quietRoot, "lanes-none")[0].textContent, "No task is running here right now", "02 never draws empty: the line stands in");
  assert.equal(byClass(quietRoot, "q").length, 0, "no quota cells without lanes to show");
});

test("V12 section 01, the quota cells (real chain): a bare cell per running lane without an answer; with a quota body, one cell per subscription — brand title, running count, windows with bars, balances, unreadable, pick", async () => {
  const bodies = await getShop();
  const OPEN = (over = {}) => UI0({ folds: { "sec:quota": true }, ...over });
  const mainAt = (quota) => workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, quota);
  // Without a quota answer the cells come from the overview alone: one bare cell per RUNNING lane.
  const vm0 = mainAt(null);
  const root0 = region();
  renderMain(root0, vm0, "en", UI0(), noopActions());
  assert.ok(vm0.quota.cells.some((cell) => cell.running > 0), "the shop has lanes at work");
  assert.deepEqual(byClass(root0, "q").length, vm0.quota.cells.length, "one cell per quota cell of the model");
  assert.ok(byClass(root0, "q").every((cell) => cell.getAttribute("aria-pressed") === "false"), "every cell is an unpicked button");
  // With a quota body: the subscriptions' own cells.
  const DAY = 86_400_000;
  const quotaVm = mainAt({ body: {
    refreshing: false,
    readAt: new Date(Date.now() - 6 * MIN).toISOString(),
    subscriptions: [
      { brand: "claude", lanes: ["glm-pro", "opus"], status: "ok", quotaState: "tight", windows: [
        { windowMins: 300, leftPercent: 84, resetsAt: new Date(GEN_MS + 130 * MIN).toISOString(), regen: false },
        { windowMins: 10080, leftPercent: 12, resetsAt: new Date(GEN_MS + 3 * DAY).toISOString(), regen: false },
      ], balances: [] },
      { brand: "deepseek", lanes: ["sol"], status: "ok", quotaState: "normal", windows: [], balances: [{ currency: "CNY", total: 4.2 }] },
      { brand: "kimi", lanes: ["kimi"], status: "read_failed", windows: [], balances: [] },
    ],
    laneBrands: { "glm-pro": "glm" },
  }, refreshing: false });
  const root = region();
  const actions = noopActions();
  renderMain(root, quotaVm, "en", OPEN(), actions);
  const cells = byClass(root, "q");
  const titleOf = (cell) => byTag(byClass(cell, "q-h")[0], "b")[0].textContent;
  // The three subscriptions first (in the answer's order); any lane left uncovered by them trails as a bare cell.
  assert.deepEqual(quotaVm.quota.cells.slice(0, 3).map((cell) => [cell.key, cell.title, cell.bare]), [["sub:glm-pro", "Claude", false], ["sub:sol", "DeepSeek", false], ["sub:kimi", "Kimi", false]]);
  assert.deepEqual(cells.map(titleOf), quotaVm.quota.cells.map((cell) => cell.title), "one drawn cell per cell of the model");
  // At work shows twice: the cell's gold edge, and the running lanes' names alone in gold.
  for (const [index, cell] of quotaVm.quota.cells.entries()) {
    assert.equal(cells[index].className.split(" ").includes("q-busy"), cell.running > 0, `${cell.key}: the edge`);
    const lit = byClass(cells[index], "lane-run").map((node) => node.textContent);
    assert.deepEqual(lit, cell.lanes.filter((lane) => cell.runningByLane[lane] > 0), `${cell.key}: the names`);
    assert.equal(byClass(cells[index], "q-l")[0].textContent, cell.lanes.join(" · "), `${cell.key}: every cell names its lanes`);
  }
  assert.ok(byClass(root, "lane-run").length > 0, "fixture: a lane is at work");
  // The windows: icon rows with the reset words, the percent, the bar — all neutral rows: the warning
  // colour moved to the whole cell, driven by the served quotaState.
  const claude = cells[0];
  const windows = byClass(claude, "q-w");
  assert.equal(windows.length, 2);
  assert.match(byClass(claude, "q-w")[0].textContent, /resets in \d/, "soon: a clock away");
  assert.match(windows[1].textContent, /resets \w+ \d\d:\d\d/, "farther: weekday and clock");
  assert.ok(!windows[1].className.split(" ").includes("low"), "no window row lights up on its own any more");
  for (const cell of cells) assert.ok(!cell.className.split(" ").includes("q-low"), "the border never speaks about quota (q-low is gone)");
  assert.ok(windows[0].children[0].children.some((n) => n.tag === "svg"), "the 5-hour window carries its icon");
  // The tick is the TIME left: three of seven days. No reset moment, no tick.
  const tickOf = (row) => byClass(row, "q-tick")[0]?.style.left ?? null;
  assert.equal(Math.round(Number.parseFloat(tickOf(windows[1])) * 100), Math.round((3 / 7) * 10_000));
  assert.equal(tickOf(windows[0]), `${(130 / 300) * 100}%`);
  // Folded (the default): the same cells, who is at work, and none of the numbers.
  const foldedRoot = region();
  renderMain(foldedRoot, quotaVm, "en", UI0(), actions);
  assert.deepEqual(byClass(foldedRoot, "q").map((cell) => [byClass(cell, "q-h")[0].textContent, byClass(cell, "q-l")[0].textContent]), cells.map((cell) => [byClass(cell, "q-h")[0].textContent, byClass(cell, "q-l")[0].textContent]));
  assert.deepEqual(["q-b", "q-foot"].map((name) => byClass(foldedRoot, name).length), [0, 0]);
  // The folded head counts what wants a look: the tight state, the unreadable one — no longer the bare
  // 12% window or the ¥4.2 (the server's state word decides) — nothing once open.
  const hintOf = (node) => byClass(find(node, (n) => n.getAttribute("data-fk") === "fold:sec:quota")[0], "q-hint").map((n) => n.textContent);
  const marked = quotaVm.quota.cells.slice(3).filter((cell) => cell.marks.length > 0).length;
  assert.deepEqual([hintOf(foldedRoot), hintOf(root)], [[`${2 + marked} to check`], []]);
  const calm = region();
  renderMain(calm, { ...quotaVm, quota: { ...quotaVm.quota, cells: [{ ...quotaVm.quota.cells[0], windows: [], marks: [], quotaState: "normal" }] } }, "en", UI0(), actions);
  assert.deepEqual(hintOf(calm), []);
  const wordOf = (node) => byClass(find(node, (n) => n.getAttribute("data-fk") === "fold:sec:quota")[0], "sec-x").map((n) => n.textContent);
  assert.deepEqual([wordOf(foldedRoot), wordOf(calm), wordOf(root)], [[], ["Show more"], ["Show less"]], "Owner 12-18: a hint replaces 'Show more'; without one the word stays; open keeps 'Show less'");
  const quotaFold = find(foldedRoot, (n) => n.getAttribute("data-fk") === "fold:sec:quota")[0];
  assert.equal(quotaFold.getAttribute("aria-expanded"), "false");
  quotaFold.click();
  assert.deepEqual(actions.calls.pop(), ["toggleCardFold", "sec:quota"]);
  // The money row: the word and the amount — neutral rows; a ¥4.2 DeepSeek balance no longer lights
  // anything (the served state word owns the rule now).
  const money = byClass(cells[1], "q-money")[0];
  assert.match(money.textContent, /Balance/);
  assert.equal(byTag(money, "strong")[0].textContent, "¥4.20");
  assert.ok(!money.className.split(" ").includes("low"), "balances stay neutral");
  // Read failed: the cell still draws, and says so.
  assert.equal(byClass(cells[2], "q-none")[0].textContent, "Quota unreadable");
  // The foot: legend, read age, refresh (its own action).
  assert.match(byClass(root, "q-age")[0].textContent, /Read \d+m? ?ago|^Read just now/);
  const refresh = find(root, (n) => n.getAttribute("data-fk") === "q:refresh")[0];
  refresh.click();
  assert.deepEqual(actions.calls.pop(), ["refreshQuota"], "the button refreshes through the app");
  // A pick: the cell is pressed, a second click unpicks.
  claude.click();
  assert.deepEqual(actions.calls.pop(), ["toggleQuotaPick", "sub:glm-pro"]);
  renderMain(root, quotaVm, "en", OPEN({ pick: "sub:glm-pro" }), actions);
  assert.equal(byClass(root, "q")[0].getAttribute("aria-pressed"), "true", "the picked cell is pressed");
  // 中文: the words switch (the cell titles are data).
  const zh = region();
  renderMain(zh, quotaVm, "zh", OPEN(), noopActions());
  assert.match(byClass(zh, "q-age")[0].textContent, /读取$/);
  assert.equal(byClass(byClass(zh, "q")[2], "q-none")[0].textContent, "读不到额度");
  // A window whose length the provider did not say is still drawn: its words and percent, no icon.
  const odd = workers.buildQuota({ quota: { body: { readAt: GEN, subscriptions: [{ brand: "glm", lanes: ["glm-pro"], status: "ok", windows: [{ windowMins: null, leftPercent: 50, resetsAt: null, regen: false }], balances: [] }] } }, overview: null });
  const oddRoot = region();
  renderMain(oddRoot, { ...quotaVm, quota: odd }, "en", OPEN(), noopActions());
  assert.equal(byClass(oddRoot, "q-w")[0].textContent, "timer not started50%");
  assert.equal(byClass(byClass(oddRoot, "q-w")[0], "q-tick").length, 0);
  // While a read is in flight the button says so, and keeps the keyboard focus (never `disabled`).
  const busyVm = { ...quotaVm, quota: { ...quotaVm.quota, refreshing: true } };
  const busy = region();
  renderMain(busy, busyVm, "en", OPEN(), noopActions());
  const busyBtn = find(busy, (n) => n.getAttribute("data-fk") === "q:refresh")[0];
  assert.deepEqual([busyBtn.getAttribute("aria-disabled"), busyBtn.getAttribute("disabled")], ["true", null]);
  assert.equal(busyBtn.textContent, "Reading…");
});
test("V12b the monthly window: the month icon on its row, a reset past 7 days written as a DATE (a weekday no longer says which one), the legend's month item only while a card shows one — EN and 中", async () => {
  // The month icon shares the week's calendar frame; its inside is two rows of three small squares.
  assert.equal(WINDOW_ICONS.month.paths[0].d, WINDOW_ICONS.week.paths[0].d);
  assert.equal(WINDOW_ICONS.month.paths[1].d, WINDOW_ICONS.week.paths[1].d);
  assert.equal(WINDOW_ICONS.month.paths[2].d,
    "M6 13.2h2.6v2.6H6zM10.7 13.2h2.6v2.6h-2.6zM15.4 13.2h2.6v2.6h-2.6zM6 17h2.6v2.2H6zM10.7 17h2.6v2.2h-2.6zM15.4 17h2.6v2.2h-2.6z");
  const bodies = await getShop();
  const OPEN = (over = {}) => UI0({ folds: { "sec:quota": true }, ...over });
  const mainAt = (quota) => workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, quota);
  const DAY = 86_400_000;
  const HOUR = 60 * MIN;
  // refMs is the now body's generatedAt (= GEN_MS). Three windows: an hour short of a week (the weekday words
  // stay), an hour past it (the date words begin), and a month window reset 2027-01-13 01:00 local.
  const sub = (windows) => ({ brand: "kimi", lanes: ["kimi-lane"], status: "ok", quotaState: "normal", windows, balances: [] });
  const weekWindow = (resetMs) => ({ windowMins: 10080, leftPercent: 90, resetsAt: new Date(resetMs).toISOString(), regen: false });
  const quotaVm = mainAt({ body: {
    refreshing: false,
    readAt: new Date(GEN_MS - 6 * MIN).toISOString(),
    subscriptions: [sub([
      weekWindow(GEN_MS + 7 * DAY - HOUR),
      weekWindow(GEN_MS + 7 * DAY + HOUR),
      { windowMins: 44640, leftPercent: 83, resetsAt: "2027-01-13T01:00:00+08:00", regen: false },
    ])],
    laneBrands: {},
  }, refreshing: false });
  // The words follow the local clock: a fixed timezone keeps them assertable verbatim.
  const prevTz = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    const root = region();
    renderMain(root, quotaVm, "en", OPEN(), noopActions());
    const rows = byClass(root, "q-w");
    assert.equal(rows.length, 3);
    const labelsOf = (row) => byTag(row, "svg").map((svg) => svg.getAttribute("aria-label"));
    assert.match(rows[0].textContent, /resets Thu 17:42/, "within 7 days the weekday words stay");
    assert.match(rows[1].textContent, /resets Dec 3 19:42/, "past 7 days the date replaces the weekday");
    assert.match(rows[2].textContent, /resets Jan 13 01:00/, "the month window's reset is a date");
    assert.deepEqual([labelsOf(rows[0]), labelsOf(rows[1]), labelsOf(rows[2])], [["Weekly"], ["Weekly"], ["Monthly"]]);
    const legendLabels = (r) => byClass(r, "q-key").flatMap((key) => byTag(key, "svg").map((svg) => svg.getAttribute("aria-label")));
    assert.deepEqual(legendLabels(root), ["5-hour", "Weekly", "Monthly"], "a card shows a month window: Monthly joins the legend");
    const zhRoot = region();
    renderMain(zhRoot, quotaVm, "zh", OPEN(), noopActions());
    const zhRows = byClass(zhRoot, "q-w");
    assert.match(zhRows[0].textContent, /周四 17:42 重置/);
    assert.match(zhRows[1].textContent, /12月3日 19:42 重置/);
    assert.match(zhRows[2].textContent, /1月13日 01:00 重置/);
    assert.deepEqual(legendLabels(zhRoot), ["5 小时", "每周", "每月"]);
    // No month window on the page: the legend stays exactly as it was (no month item).
    const plainVm = mainAt({ body: {
      refreshing: false,
      readAt: new Date(GEN_MS - 6 * MIN).toISOString(),
      subscriptions: [sub([weekWindow(GEN_MS + 3 * DAY)])],
      laneBrands: {},
    }, refreshing: false });
    const plainRoot = region();
    renderMain(plainRoot, plainVm, "en", OPEN(), noopActions());
    assert.deepEqual(legendLabels(plainRoot), ["5-hour", "Weekly"]);
    assert.ok(!byClass(plainRoot, "q-foot")[0].textContent.includes("Monthly"));
    const plainZh = region();
    renderMain(plainZh, plainVm, "zh", OPEN(), noopActions());
    assert.ok(!byClass(plainZh, "q-foot")[0].textContent.includes("每月"));
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
});
test("V13 Workers page: the project trigger shows the NAME in the accent, its menu clears it, and it survives the language switch (the page itself: ownerDashboardV2Workers.test.js)", async () => {
  const slug = "acme-8629bc9a";
  const bodies = await chain(snapshotOf({ projects: [snapProject(slug, "Acme Agent")], runs: [snapRun("run_c", { project: { slug, name: "Acme Agent" } })] }));
  const net = netOf(bodies, ["workers"], model.INITIAL_NET, GEN_MS, slug);
  const vm = workersVmOf(net, workers.emptyView(slug));
  const root = region();
  const actions = noopActions();
  renderWorkersPage(root, vm, "en", actions);
  assert.equal(byClass(root, "placeholder").length, 0, "no placeholder line any more");
  const triggerOf = (r, key) => byClass(r, "wk-ddt").find((n) => n.getAttribute("data-fk") === "dd:" + key);
  assert.equal(triggerOf(root, "project").textContent, "Acme Agent", "the NAME, not the slug");
  assert.equal(triggerOf(root, "project").parent.getAttribute("data-set"), "true", "a chosen value outlines its trigger");
  assert.equal(byClass(root, "chip").length, 0, "no chip with a cross any more");
  const open = region();
  renderWorkersPage(open, vm, "en", actions, "project");
  const items = byClass(open, "wk-ddm")[0].children;
  assert.deepEqual(items.map((n) => n.textContent), ["All projects", "Acme Agent"]);
  assert.deepEqual(items.map((n) => n.getAttribute("aria-checked")), ["false", "true"], "the current value is marked");
  items[0].click();
  assert.deepEqual(actions.calls.pop(), ["setFilter", "project", null]);
  const zh = region();
  renderWorkersPage(zh, vm, "zh", noopActions());
  assert.equal(triggerOf(zh, "project").textContent, "Acme Agent", "the filter survives the language switch");
  const bare = region();
  renderWorkersPage(bare, workersVmOf(netOf(bodies, ["workers"])), "en", noopActions());
  assert.equal(triggerOf(bare, "project").textContent, "Project");
  assert.equal(triggerOf(bare, "project").parent.getAttribute("data-set"), null);
});

test("V14 messages: loading, the guard's 401 (a plain connection problem, never a passphrase), unreachable — as text, in both languages", () => {
  const msg = (kind, lang) => {
    const root = region();
    renderMain(root, { page: "message", kind }, lang, UI0(), noopActions());
    return byClass(root, "message")[0].textContent;
  };
  assert.equal(msg("loading", "en"), "Loading…");
  assert.match(msg("unauthorized", "en"), /did not answer this page/);
  assert.doesNotMatch(msg("unauthorized", "en"), /dashboard link|passphrase|key/i, "no credential wording any more");
  assert.match(msg("network", "en"), /Cannot reach/);
  assert.match(msg("unavailable", "en"), /No data yet: the dashboard cannot read the run records/);
  assert.match(msg("server", "en"), /unusable/);
  assert.equal(msg("loading", "zh"), "载入中…");
  assert.match(msg("unauthorized", "zh"), /看板服务没有应答这个页面/);
  assert.equal(i18n.STRINGS.en["state.noToken"], undefined, "the retired no-token message is gone");
});

test("V15 a quiet poll leaves the DOM alone; a real change redraws and keeps the focused button", async () => {
  const root = region();
  const actions = noopActions();
  const vm = await nowVmOf();
  const ui = { ...UI0(), folds: { "sec:wait": true } };
  assert.equal(renderMain(root, vm, "en", ui, actions), true, "first draw");
  const before = root.children[0];
  const again = await nowVmOf();
  assert.equal(renderMain(root, again, "en", { ...ui }, actions), false, "same data, same language, same UI: untouched");
  assert.equal(root.children[0], before, "the very same nodes");
  // A change of UI state does redraw.
  assert.equal(renderMain(root, vm, "en", { ...ui, folds: {} }, actions), true, "a fold toggle redraws");
  assert.equal(renderMain(root, vm, "en", { ...ui }, actions), true);
  // Focus a waiting row's button, then change the language: it is redrawn and focused again.
  const key = `need:${vm.wait.items[0].id}`;
  renderMain(root, vm, "en", ui, actions);
  find(root, (n) => n.getAttribute("data-fk") === key)[0].focus();
  assert.equal(fakeDocument.activeElement.getAttribute("data-fk"), key);
  assert.equal(renderMain(root, vm, "zh", ui, actions), true);
  assert.equal(fakeDocument.activeElement.getAttribute("data-fk"), key, "focus found again by key");
  assert.ok(root.contains(fakeDocument.activeElement), "and it is the new node");
});

test("V15b the waiting row carries no machine reference; a poll that changes it redraws the region and leaves nothing selected (the reference rides only in the detail's copied text)", async () => {
  const bodies = await getShop();
  const nowAt = (b, nowMs) => workers.nowPage(mainOf(netOf(b, ["now"], model.INITIAL_NET, nowMs), "now"), null);
  const later = async () => nowAt(await chain(shopSnapshot(), GEN_MS + MIN), GEN_MS + MIN);
  const vm = nowAt(bodies, GEN_MS);
  const item = vm.wait.items.find((i) => i.kind === "failed") ?? vm.wait.items[0];
  const root = region();
  renderMain(root, vm, "en", UI0(), noopActions());
  assert.equal(find(root, (n) => n.attrs.has("data-ref")).length, 0, "no reference element on the page");
  assert.equal(selectRefText(root, item.id), false, "the row is not a copy surface");
  const newer = await later();
  assert.equal(renderMain(root, newer, "en", UI0(), noopActions()), true, "the minute tick redraws the row");
  assert.equal(find(root, (n) => n.attrs.has("data-ref")).length, 0);
});

test("V16 switching language keeps the page, the folds and every expansion", async () => {
  const vm = await nowVmOf("shop-api");
  const ui = { ...UI0(), legacyOpen: { wait: true }, moreOpen: { wait: true }, folds: { "sec:wait": true } };
  const en = region();
  const zh = region();
  renderMain(en, vm, "en", ui, noopActions());
  renderMain(zh, vm, "zh", ui, noopActions());
  const state = (root) => ({
    secs: byClass(root, "sec").length,
    cards: byClass(root, "card").length,
    waiting: find(root, (n) => String(n.getAttribute("data-fk") ?? "").startsWith("need:")).length,
    rows: byClass(root, "row").length,
    legacy: byClass(root, "legacy").length,
    legacyRows: byClass(root, "legacy-rows").length,
    cells: byClass(root, "q").length,
  });
  assert.deepEqual(state(zh), state(en));
  assert.ok(state(en).legacyRows > 0, "the legacy fold is open in both");
});

test("V17 text only: server text with markup characters is drawn as text, verbatim", async () => {
  const evil = "<img src=x onerror=alert(1)>&amp;";
  const bodies = await chain(snapshotOf({ runs: [snapRun("run_evil", { title: evil, deliveryRequested: true, delivery: snapDelivery({ settledAt: ago(3 * HOUR) }) })] }));
  const root = region();
  renderMain(root, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null), "en", UI0({ folds: { "sec:wait": true } }), noopActions());
  assert.ok(root.textContent.includes(evil), "shown exactly as received");
  assert.equal(find(root, (n) => n.tag === "img" || n.tag === "script").length, 0, "no element was created from it");
});

test("V18 the arrow keys walk to a run's card or row: focusCard puts the focus on it; false when it is not drawn (no section landing exists any more)", async () => {
  const vm = await nowVmOf();
  const root = region();
  renderMain(root, vm, "en", UI0({ folds: { "sec:wait": true, "sec:done": true } }), noopActions());
  const runId = vm.active.entries[0].kind === "card" ? vm.active.entries[0].card.runId : vm.active.entries[0].cards[0].runId;
  assert.equal(focusCard(root, runId), true);
  assert.equal(fakeDocument.activeElement.getAttribute("data-fk"), `card:${runId}`);
  const recent = vm.recent.entries[0];
  const recentRun = recent.kind === "card" ? recent.card.runId : recent.cards[0].runId;
  assert.equal(focusCard(root, recentRun), true, "a finished row too");
  assert.equal(fakeDocument.activeElement.getAttribute("data-fk"), `row:${recentRun}`);
  assert.equal(focusCard(root, "run_not_drawn"), false);
});

// =====================================================================
// G) GUARDS
// =====================================================================

const sourceOf = (name) => servedBytesOf(name); // qr.js 没有磁盘文件：读共享编码器的字节
const allJs = () => V2_JS.map((name) => [name, sourceOf(name)]);
/** Code without // and block comments (the sources hold no "//" inside a string). */
const codeOf = (name) => sourceOf(name).replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

// Decision 0131 A3 (batch 143b): the closed endpoint set grew by the Activity tab's two routes. They are
// read-only pages of the same worker transcript and go through the same single request function.
// Batch 144 (decision 0131 section 4) adds the Activity tab's event stream: read through that same single
// fetch call too (its reading and the feed's use of the frames are in ownerDashboardV2Activity.test.js).
test("G1 the page may read ONLY /api/overview, /api/workers, /api/attention, /api/worker, /api/artifact, /api/worker/activity, /api/worker/event, /api/worker/stream, /api/quota, /api/lan (+ POST /api/auth)", () => {
  const found = new Set();
  for (const [, text] of allJs()) for (const m of text.matchAll(/\/api\/([A-Za-z0-9_-]+)(\/[A-Za-z0-9_-]+)?/g)) found.add(m[1] + (m[2] ?? ""));
  assert.deepEqual([...found].sort(), ["artifact", "attention", "auth", "lan", "overview", "period", "quota", "worker", "worker/activity", "worker/event", "worker/stream", "workers"], "no other endpoint anywhere in the v2 code (241: /api/session is gone; 二维码批: /api/lan + POST /api/auth)");
  // No query string is spelled out in code: the only queries are the ones api.js builds for its own closed key sets.
  assert.ok(!/\/api\/[A-Za-z]+\?/.test(allJs().map(([name]) => codeOf(name)).join("\n")), "no query string literal on a data route");
  assert.doesNotMatch(readV2("index.html"), /\/api\//);
  assert.deepEqual([...api.API_PATHS].sort(), ["/api/artifact", "/api/attention", "/api/lan", "/api/overview", "/api/period", "/api/quota", "/api/worker", "/api/worker/activity", "/api/worker/event", "/api/worker/stream", "/api/workers"]);
  // The pages ask for no route outside the set.
  for (const page of model.PAGES) for (const path of [...model.endpointsFor(page), ...model.endpointsFor(page, "shop-api")]) assert.ok(api.isDataPath(path), `${page}: ${path}`);
});

test("G2 exactly ONE direct network call in the v2 code, and it is in api.js", () => {
  const calls = allJs().flatMap(([name, text]) => [...text.matchAll(/(?<![A-Za-z0-9_$.])fetch\s*\(/g)].map(() => name));
  assert.deepEqual(calls, ["api.js"]);
  for (const [name, text] of allJs()) {
    assert.doesNotMatch(text, /XMLHttpRequest|EventSource|WebSocket|sendBeacon|importScripts|navigator\.serviceWorker/, `${name}: no other transport`);
  }
  assert.equal(allJs().filter(([, t]) => /\bAuthorization\b|authorization:/i.test(t)).length, 0, "no credential header is built anywhere (272)");
});

test("G3 no markup parsing, no eval, no inline handlers anywhere in v2", () => {
  const banned = /innerHTML|outerHTML|insertAdjacentHTML|document\.write|createContextualFragment|DOMParser|\beval\s*\(|new\s+Function\b|setTimeout\s*\(\s*["'`]|setInterval\s*\(\s*["'`]|srcdoc|\.src\s*=/;
  for (const [name, text] of allJs()) {
    assert.doesNotMatch(text, banned, `${name}: no markup-parsing or code-from-string API`);
    assert.doesNotMatch(text, /\.on[a-z]+\s*=[^=]/, `${name}: no handler property assignment`);
    assert.doesNotMatch(text, /setAttribute\(\s*["']on/i, `${name}: no inline handler attribute`);
    assert.doesNotMatch(text, /javascript:/i, `${name}: no javascript: URL`);
  }
  const html = readV2("index.html");
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, "no inline handler attribute in the page");
  assert.doesNotMatch(html, /<style|\sstyle\s*=/i, "no inline style");
  assert.doesNotMatch(html, /javascript:/i);
  const scripts = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
  assert.deepEqual(scripts, ['<script type="module" src="/v2/app.js">'], "one external module script, none inline");
  assert.doesNotMatch(html, /<script\b[^>]*>[^<]+<\/script>/i, "no inline script body");
  // The only DOM-building text API is textContent / createTextNode.
  assert.match(sourceOf("views.js"), /textContent = value/);
  assert.match(sourceOf("views.js"), /createTextNode/);
});

test("G4 same-origin only: every reference in the page is under /v2/ (or the data: favicon); no external URL anywhere", () => {
  const html = readV2("index.html");
  const refs = [...html.matchAll(/\b(?:href|src)="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(refs.sort(), ["/v2/app.js", "/v2/styles.css", refs.find((r) => r.startsWith("data:image/png")) ].sort());
  // Batch 143b: the stylesheet's motion credit names the motion-prompt library once, in a comment (the
  // design requires the attribution). It is the ONLY external URL a /v2 file may contain. The SVG
  // namespace (views.js builds the logos with createElementNS) is a namespace identifier, not a URL
  // anything is fetched from — stripped like the credit.
  const MOTION_CREDIT = "https://showheyohtaki.github.io/motion-prompt/";
  const SVG_NS = "http://www.w3.org/2000/svg";
  // 二维码批：views.js 里的 `http://${…}` 是扫码弹窗展示/编码的局域网地址本身——
  // 主机段是 /api/lan 给出的本机网卡事实（数据，不是代码里的外部地址），照 credit
  // 同一待遇，从这次纯文本扫描里剥掉。
  const LAN_URL_HEAD = "http://${";
  for (const name of V2_FILES) {
    const source = servedBytesOf(name).split(MOTION_CREDIT).join("").split(SVG_NS).join("").split(LAN_URL_HEAD).join("");
    assert.doesNotMatch(source, /https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}/i, `${name}: no external URL`);
  }
  assert.equal(readV2("styles.css").split(MOTION_CREDIT).length - 1, 1, "the credit URL appears once (a comment) in the stylesheet");
  assert.doesNotMatch(readV2("styles.css"), /@import|@font-face|url\(/i, "the stylesheet loads nothing");
  // Every STATIC import resolves to a v2 file that the server serves.
  const served = new Set(V2_JS);
  for (const [name, text] of allJs()) {
    for (const m of text.matchAll(/from\s+"([^"]+)"/g)) {
      assert.match(m[1], /^\.\/[a-z0-9]+\.js$/, `${name}: import ${m[1]} is a sibling v2 module`);
      assert.ok(served.has(m[1].slice(2)), `${name}: ${m[1]} is a served file`);
    }
    // 二维码批：唯一的动态 import 是 app.js 装载 ./qr.js——服务端把 src/platform/qr.js
    // 原样挂在这个固定路由上（CLI 终端码与页面 SVG 共用同一份编码器）。装不上时
    // app.js 原地降级（只少 SVG 码），其余文件仍然一个动态 import 都不许有。
    const dynamics = [...text.matchAll(/import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
    if (name === "app.js") assert.deepEqual(dynamics, ["./qr.js"], "app.js's one dynamic import is the shared qr module");
    else assert.deepEqual(dynamics, [], `${name}: no dynamic import`);
  }
});

test("G5 (272) no credential reaches the page, the network or a log; a legacy fragment / stored key is dropped on boot", () => {
  for (const [name, text] of allJs()) {
    assert.doesNotMatch(text, /console\./, `${name}: no logging`);
    assert.doesNotMatch(text, /localStorage\.|sessionStorage\./, `${name}: storage only through store.js getters`);
    if (name !== "store.js") assert.doesNotMatch(text, /\.getItem\(|\.setItem\(/, `${name}: direct storage access`);
  }
  const app = sourceOf("app.js");
  assert.match(app, /window\.localStorage/, "the getter is shared with language / theme / last visit");
  assert.doesNotMatch(app, /window\.sessionStorage/, "241: the sessionStorage token store is gone");
  assert.doesNotMatch(codeOf("app.js"), /location\.(search|href)\s*=|location\.assign|location\.replace/, "no navigation");
  // No module builds an Authorization header or reads a key any more.
  for (const name of V2_JS) assert.doesNotMatch(codeOf(name), /authorization|Authorization|Bearer/, `${name}: no credential header`);
  assert.doesNotMatch(codeOf("api.js"), /LINK_KEY|isValidKey|splitKeyFromHash|resolveStoredKey|bindUnauthorized/, "api.js carries no key discipline");
  const appCode = codeOf("app.js");
  assert.equal(appCode.split("location.reload()").length - 1, 1, "one reload only: the server was restarted");
  assert.doesNotMatch(appCode, /splitKeyFromHash|handleLinkFragment|handshakeSeq|notifyUnauthorized|noToken/, "the handshake is gone");
  // The retired credential leftovers are dropped in the first synchronous step.
  assert.match(appCode, /removeItem\(LEGACY_LINK_KEY_STORAGE_KEY\)/, "the old stored key item is removed");
  assert.match(appCode, /addEventListener\("hashchange", \(\) => applyLocation\(\)\)/, "a pasted link is just a page location");
});

test("G6 DOM-free modules never touch the DOM or browser globals", () => {
  for (const name of ["activity.js", "model.js", "i18n.js", "store.js", "workers.js", "detail.js", "artifacts.js", "markdown.js"]) {
    assert.doesNotMatch(codeOf(name), /\b(document|window|navigator|localStorage|sessionStorage|location|history|fetch|setTimeout)\b/, name);
  }
  assert.doesNotMatch(codeOf("api.js"), /\b(document|window|navigator|localStorage|sessionStorage|location)\b/, "api.js talks through injected getters");
});

// Batch 143b moves the motion guard to ownerDashboardV2Activity.test.js (curve, durations, reduced motion,
// reflow-free properties). What stays here is that /v2 has no SCRIPTED motion: every move is CSS.
test("G7 no scripted motion in v2: no element.animate, no requestAnimationFrame, no smooth scroll; the CSS guard lives in ownerDashboardV2Activity.test.js", () => {
  for (const [name, text] of allJs()) {
    assert.doesNotMatch(text, /\.animate\s*\(|requestAnimationFrame|behavior\s*:\s*["']smooth|scrollIntoView|scrollTo\s*\(|classList/, `${name}: no scripted motion`);
  }
  assert.match(readV2("styles.css"), /@media \(prefers-reduced-motion: reduce\)/, "the stylesheet turns its motion off for reduced motion (the full guard is the Activity test's)");
});

test("G8 the static table and the old guard: v2 files are all reachable only through fixed routes", async () => {
  const s = makeServer();
  const served = [];
  for (const name of V2_FILES) {
    const url = name === "index.html" ? "/v2" : `/v2/${name}`;
    const r = await drive(s.handler, { url });
    served.push(r.status === 200 && r.body === servedBytesOf(name));
  }
  assert.ok(served.every(Boolean), "every v2 file is served, byte for byte (qr.js: the shared platform bytes)");
  // No v2 route exists for any other file name that could be on disk.
  for (const name of readdirSync(V2)) assert.ok(V2_DISK_FILES.includes(name), `unexpected file in v2/: ${name}`);
});

// ----- visual spec (style E: industrial skeleton x champagne gold; dark default, light on switch) -----

/** One `selector { … }` rule body, or "" when absent. */
const cssRule = (selector) => new RegExp(`(?:^|\\n)${selector.replace(/[.[\]()|*+?^$\\/]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(readV2("styles.css"))?.[1] ?? "";
/** The variable declarations of one theme block (`:root` = light, `:root[data-theme="dark"]` = dark). */
const themeBlock = (css, dark) => {
  const block = (dark ? /:root\[data-theme="dark"\]\s*\{([^}]*)\}/ : /(?:^|\n):root\s*\{([^}]*)\}/).exec(css);
  assert.ok(block, dark ? "the dark theme block exists" : "the light theme block exists");
  return block[1];
};
const varsOf = (block) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

// Spec §2.1, both sets verbatim.
const PALETTE = {
  light: {
    bg: "#f3f0e8", surf: "#faf8f2", fg: "#1d1c18", mute: "#6f6a5d", faint: "#9c9686",
    line: "#e2ddd0", line2: "#c9c2b0",
    accent: "#806229", "accent-soft": "rgba(128,98,41,.14)", "accent-line": "rgba(128,98,41,.45)", "on-accent": "#faf8f2",
    ok: "#58744c", warn: "#a65519", bad: "#a5503f",
  },
  dark: {
    bg: "#0d0e0c", surf: "#121310", fg: "#ece6d6", mute: "#9a9483", faint: "#625e53",
    line: "#1d1d19", line2: "#3a382f",
    accent: "#c8a96a", "accent-soft": "rgba(200,169,106,.16)", "accent-line": "rgba(200,169,106,.45)", "on-accent": "#0d0e0c",
    ok: "#9db592", warn: "#e0894a", bad: "#c8776a",
  },
};

// Contrast math and the stylesheet scans live BEFORE the tests that use them: a test run on its own
// (--test-name-pattern) must not meet a const that is not initialised yet.
function luminance(hex) {
  const channel = (i) => {
    const v = parseInt(hex.slice(1 + 2 * i, 3 + 2 * i), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}
const contrast = (a, b) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
/** The selector of the rule a position sits in: the text before the nearest unclosed "{" (comments blanked first, same length). */
function selectorAt(css, index) {
  const blank = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  let depth = 0;
  let open = -1;
  for (let i = index - 1; i >= 0 && open < 0; i -= 1) {
    if (blank[i] === "}") depth += 1;
    else if (blank[i] === "{") {
      if (depth === 0) open = i;
      else depth -= 1;
    }
  }
  if (open < 0) return "";
  let start = open;
  while (start > 0 && !"{};".includes(blank[start - 1])) start -= 1;
  return blank.slice(start, open).trim();
}
/**
 * EVERY `color:` declaration of the stylesheet (the baseline scan: each one, not the first of a rule;
 * background-color / border-color / accent-color are other properties) that takes --faint. The one
 * exemption is the rule whose selector is EXACTLY `.chain-ar` — the round chain's decorative arrow,
 * aria-hidden; its meaning rides in the words beside it (235b review). A look-alike selector is not it.
 */
const faintTextOffenders = (css) => [...css.matchAll(/(?<![-\w])color:\s*([^;]+);/g)]
  .filter((m) => m[1].includes("var(--faint)"))
  .map((m) => ({ selector: selectorAt(css, m.index), declaration: m[0] }))
  .filter((o) => o.selector !== ".chain-ar");
/** A focus ring switched off anywhere: the baseline pattern (none / 0, any spacing), and a ring drawn in a transparent colour. */
const OUTLINE_OFF = /(?<![-\w])outline(?:-color|-style)?:\s*(?:0\b|[^;}]*\b(?:none|transparent)\b)/;
/**
 * Every `selector { body }` leaf rule of the stylesheet, in order (comments blanked; an @media wrapper is not a rule).
 * `scoped` marks a rule inside an @-block (@media print, a width query…): it does not apply on every screen.
 */
const cssRules = (css) => {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, " ");
  return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => {
    const before = text.slice(0, m.index);
    const depth = (before.match(/\{/g) ?? []).length - (before.match(/\}/g) ?? []).length;
    return { selector: m[1].trim(), body: m[2], scoped: depth > 0 };
  });
};
const ACCENT_RING = { outline: "2px solid var(--accent)", "outline-offset": "2px" };
/**
 * The focus ring wherever the stylesheet touches it. A later rule wins the cascade, so EVERY rule that names a
 * :focus-visible is read (the baseline read the standalone button:focus-visible rule): it may only give the
 * accent ring — outline 2px solid var(--accent), offset 2px, no other outline property — and the LAST rule that
 * names button:focus-visible on its own or in a list is the one that applies to a button, so it must give both.
 */
function focusRingProblems(css) {
  const problems = [];
  // :focus too — a keyboard-focused button matches it, so a later :focus rule covers the ring (235 recheck-5).
  const rules = cssRules(css).filter((rule) => rule.selector.split(",").some((s) => /:focus(?:-visible)?(?![-\w])/.test(s)));
  const outlines = (body) => [...body.matchAll(/(?<![-\w])(outline[a-z-]*)\s*:\s*([^;]+?)\s*(?:;|$)/g)].map((m) => [m[1], m[2]]);
  const declared = (body) => Object.fromEntries(outlines(body));
  for (const { selector, body } of rules) {
    // Every declaration in order: an earlier `!important` one wins over a later plain one (235 recheck-5).
    for (const [name, value] of outlines(body)) {
      if (ACCENT_RING[name] !== value) problems.push(`${selector} { ${name}: ${value} } is not the accent ring`);
    }
  }
  // The ring every screen gets: only a top-level rule counts (one inside @media print or a width query does not).
  const forButton = rules.filter((rule) => !rule.scoped && rule.selector.split(",").some((s) => s.trim() === "button:focus-visible"));
  const winner = forButton.at(-1);
  if (winner === undefined) problems.push("no top-level rule names button:focus-visible");
  else for (const [name, value] of Object.entries(ACCENT_RING)) if (declared(winner.body)[name] !== value) problems.push(`the last button:focus-visible rule (${winner.selector}) does not set ${name}: ${value}`);
  return problems;
}

test("G12 WCAG AA in BOTH themes: every text pair >= 4.5:1; --faint never colors text; the focus ring is the accent", () => {
  const css = readV2("styles.css");
  for (const theme of ["light", "dark"]) {
    const vars = varsOf(themeBlock(css, theme === "dark"));
    const c = (name) => {
      const hex = vars[name];
      assert.match(hex, /^#[0-9A-Fa-f]{6}$/, `${theme}.${name}`);
      return hex;
    };
    const pairs = [
      ["fg on bg", c("fg"), c("bg")], ["fg on surf", c("fg"), c("surf")],
      ["mute on bg", c("mute"), c("bg")], ["mute on surf", c("mute"), c("surf")],
      ["accent on bg", c("accent"), c("bg")], ["accent on surf", c("accent"), c("surf")],
      ["warn on bg", c("warn"), c("bg")], ["warn on surf", c("warn"), c("surf")],
      ["bad on bg", c("bad"), c("bg")], ["bad on surf", c("bad"), c("surf")],
      ["ok on bg", c("ok"), c("bg")], ["ok on surf", c("ok"), c("surf")],
      ["on-accent on accent", c("on-accent"), c("accent")],
    ];
    for (const [what, fg, bg] of pairs) assert.ok(contrast(fg, bg) >= 4.5, `${theme}: ${what}: ${contrast(fg, bg).toFixed(2)}:1`);
    assert.ok(contrast(c("accent"), c("bg")) >= 3 && contrast(c("accent"), c("surf")) >= 3, `${theme}: focus ring`);
  }
  // --faint misses 3:1 in both themes: lines, empty squares and placeholders only, never text.
  // Every color declaration is scanned (the baseline's scan); the one exemption is the exact .chain-ar rule.
  for (const offender of faintTextOffenders(css)) assert.fail(`text must not take --faint: ${offender.selector} { ${offender.declaration} }`);
  // Keyboard: a visible accent focus ring on every button, 2px, offset outward — and no later rule takes it away.
  assert.deepEqual(focusRingProblems(css), [], "the focus ring is the accent ring in every :focus-visible rule, the last one for buttons included");
  assert.doesNotMatch(css, OUTLINE_OFF);
});

test("G12b the contrast helpers themselves: luminance/contrast are exercised (they are not dead code)", () => {
  const white = "#ffffff", black = "#000000";
  assert.equal(contrast(white, white), 1);
  assert.ok(contrast(white, black) > 20, "black on white is far past AA");
});

test("G12c the G12 scans have teeth: every color declaration is read (a second one too), only the exact .chain-ar selector is exempt, and a removed focus ring is caught", () => {
  // The probe styles the evidence run used: each of them must be caught, in the order written.
  const probe = [
    ".chain-ar { color: var(--faint); }",
    ".chain-ar-extra { color: var(--faint); }",
    ".probe { color: var(--fg); color: var(--faint); outline:  none; }",
    "@media (width < 900px) {",
    "  .nested .chain-ar { color: var(--faint); }",
    "}",
    ".ok { background-color: var(--faint); border-color: var(--faint); color: var(--mute); }",
  ].join("\n");
  assert.deepEqual(faintTextOffenders(probe).map((o) => o.selector), [".chain-ar-extra", ".probe", ".nested .chain-ar"]);
  assert.deepEqual(faintTextOffenders(".chain-ar { color: var(--faint); }"), [], "the exact .chain-ar rule alone is the one exemption");
  assert.ok(OUTLINE_OFF.test(probe), "outline:  none (any spacing) is caught");
  assert.ok(OUTLINE_OFF.test(".x { outline: 0; }") && !OUTLINE_OFF.test(".x { outline: 2px solid var(--accent); outline-offset: 0; }"));
  // The focus ring: the real rule is fine; a later rule that covers it (transparent, 0 offset, none) is caught — also one that
  // names the button inside a list or a longer selector.
  const ring = "button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }";
  assert.deepEqual(focusRingProblems(ring), []);
  assert.ok(OUTLINE_OFF.test("button:focus-visible { outline: 1px solid transparent; outline-offset: 0; }"), "a transparent ring is a removed ring");
  for (const cover of [
    "button:focus-visible { outline: 1px solid transparent; outline-offset: 0; }",
    "button:focus-visible { outline: none; }",
    ".row:focus-visible { outline: 0; }",
    "button:focus-visible { outline-color: transparent; }",
    "button:focus-visible, .x:focus-visible { outline: 2px solid var(--accent); outline-offset: 0; }",
  ]) assert.notDeepEqual(focusRingProblems(`${ring}\n${cover}`), [], `a later cover is caught: ${cover}`);
  assert.notDeepEqual(focusRingProblems("button:focus-visible { background: none; }"), [], "a stylesheet whose button rule gives no ring is caught");
  assert.notDeepEqual(focusRingProblems(".x { color: red; }"), [], "no rule at all is caught");
  // The 235 recheck-4 break: the whole ring rule moved into @media print — screens lose it.
  assert.notDeepEqual(focusRingProblems(`@media print {\n${ring}\n}`), [], "a ring that only exists inside an @-block is caught");
  // The 235 recheck-5 breaks: a :focus cover in a width query, and an earlier !important outline in the same rule.
  assert.notDeepEqual(focusRingProblems(`${ring}\n@media (max-width: 900px) { button:focus { outline: 1px solid var(--bg); outline-offset: 0; } }`), [], "a :focus cover is caught");
  assert.notDeepEqual(focusRingProblems(`${ring}\n@media (max-width: 900px) { button:focus-visible { outline: 1px solid var(--bg) !important; outline: 2px solid var(--accent); outline-offset: 2px; } }`), [], "an earlier !important outline is caught");
  // Known limit (threat model: accidental regressions, not crafted CSS): a `}` inside a CSS string upsets the
  // nesting count, so `.p::before { content: "}"; }` ahead of an @media print ring is not caught.
});

test("G9 the palette is two theme blocks with the designed values; color literals live only in them", () => {
  const css = readV2("styles.css");
  for (const theme of ["light", "dark"]) {
    const vars = varsOf(themeBlock(css, theme === "dark"));
    for (const [name, value] of Object.entries(PALETTE[theme])) {
      assert.equal(vars[name], value, `--${name} (${theme})`);
    }
  }
  assert.equal(varsOf(themeBlock(css, true)).accent, PALETTE.dark.accent, "dark is its own set, not a rerun of light");
  // Dark is the default: the page carries data-theme="dark" and the stylesheet keys the dark block on it.
  assert.match(readV2("index.html"), /data-theme="dark"/);
  assert.match(css, /:root\[data-theme="dark"\]/);
  // Colors are written once, inside the two variable blocks (the rest of the stylesheet refers to them).
  // Comments are stripped first: the motion attribution names issue numbers (#068 …), which are not colors.
  const outsideVars = css
    .replace(/:root\s*\{[^}]*\}/, "")
    .replace(/:root\[data-theme="dark"\]\s*\{[^}]*\}/, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(outsideVars, /#[0-9A-Fa-f]{3,8}\b/, "no hex literal outside the two blocks");
  assert.doesNotMatch(outsideVars, /\b(?:rgb|rgba|hsl|hsla)\(/i, "no rgb(a)/hsl(a) literal outside the two blocks");
});

test("G10 geometry: radius 0 everywhere, 1.5px component borders, 1px separators, the 24px grid on the page base, no shadows or decorative gradients", () => {
  const css = readV2("styles.css");
  // 圆角一律为 0: no non-zero radius declaration survives.
  for (const m of css.matchAll(/border-radius:\s*([^;]+);/g)) assert.equal(m[1].trim(), "0", `border-radius must be 0, got ${m[0]}`);
  // The controls state it outright (spec §4).
  assert.match(cssRule("button, input, select"), /border-radius:\s*0/);
  // Cards, buttons, inputs: 1.5px borders; separators: 1px.
  assert.match(cssRule(".btn"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".chip"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".wk-search"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".pz-proj"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".pz-day"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".card"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".rows"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".panel"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".q"), /border:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".row"), /border-top:\s*1px solid var\(--line\)/);
  assert.match(cssRule(".pz-head"), /border-bottom:\s*1\.5px solid var\(--line2\)/);
  assert.match(cssRule(".act-row"), /border-bottom:\s*1px solid var\(--line\)/);
  // The page base carries the 24px grid; card faces are solid and cover it.
  const body = cssRule("body");
  assert.match(body, /background-color:\s*var\(--bg\)/);
  assert.match(body, /background-image:\s*linear-gradient\((?:var\(--line\)[^)]*\)|90deg,\s*var\(--line\)[^)]*\)),\s*linear-gradient\(90deg,\s*var\(--line\)[^)]*\)/);
  assert.match(body, /background-size:\s*24px 24px/);
  for (const selector of [".card", ".rows", ".panel", ".q", ".pz-proj", ".pz-day", ".ref", ".seg", ".icon-btn"]) {
    assert.match(cssRule(selector), /background:\s*var\(--surf\)|background-color:\s*var\(--surf\)/, `${selector} is a solid face`);
  }
  // The exceptions: the floating filter menu (236c), the floating "N new events" button (237) and the copy tooltip (313) —
  // one shadow tier, the same token, drawn with --pop-shadow.
  assert.doesNotMatch(css.replace(/\.wk-ddm \{[^}]*\}/, "").replace(/\.act-new-btn \{[^}]*\}/, "").replace(/\.copy-tip \{[^}]*\}/, ""), /box-shadow|text-shadow|drop-shadow/);
  assert.match(cssRule(".wk-ddm"), /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
  assert.match(cssRule(".act-new-btn"), /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
  assert.match(cssRule(".copy-tip"), /box-shadow:\s*0 8px 24px var\(--pop-shadow\)/);
  assert.equal(css.match(/box-shadow/g).length, 3, "and those three are the only box-shadows in the sheet");
  // The only gradients are the grid lines and the skeleton's sweep band (both drawn with variables).
  const gradients = [...css.matchAll(/linear-gradient\(([^;)]*)/g)].map((m) => m[1]);
  assert.ok(gradients.every((g) => g.includes("var(--")), `every gradient draws with variables (${gradients.length})`);
  // Type scale of spec §3.
  assert.match(cssRule(".brand"), /font:\s*600 20px\/\d+px var\(--font\)/);
  assert.match(cssRule(".brand"), /letter-spacing:\s*-0\.02em/);
  assert.match(cssRule(".pz-ph b"), /font:\s*700 14\.5px\/20px var\(--font\)/);
  assert.match(cssRule(".card-title"), /font:\s*600 15\.5px\/24px var\(--font\)/);
  assert.match(cssRule(".pz-node .ttl"), /min-width:\s*0/, "the track's title gives way (the platform map's lines are the cards' heir)");
  assert.match(cssRule("body"), /font:\s*400 14px\/21px var\(--font\)/);
  assert.match(cssRule(".mono"), /font-size:\s*13px/);
  assert.match(cssRule(".mono"), /line-height:\s*20px/);
  // Small labels (section titles): uppercase with tracking.
  for (const selector of [".sb-h", ".seg-btn"]) {
    assert.match(cssRule(selector), /text-transform:\s*uppercase/, `${selector} is a label`);
    assert.match(cssRule(selector), /letter-spacing:\s*0\.1(?:[0-9]+)?em/, `${selector} carries tracking`);
  }
  // Lane names read upper case and bold (batch 291b, the prototype) — by CSS only, the text keeps the
  // wire id; the square before the name is gone (a square means a status).
  assert.match(cssRule(".lane-name"), /text-transform:\s*uppercase/);
  assert.match(cssRule(".lane-name"), /font-weight:\s*700/);
  assert.doesNotMatch(css, /\.lane-name::before/, "a lane name carries no square any more");
  assert.match(cssRule(".lane-name"), /color:\s*var\(--accent\)/, "the page's lane name is gold");
  assert.match(cssRule(".card .r0 .lane-name"), /color:\s*var\(--on-accent\)/, "the gold band's lane name is dark");
});

test("G13 the shell's own geometry: the rail is 88px wide, the bottom bar 52px tall, the list column about 440px, the selected tab the one solid accent block; Chinese stays left-aligned in the same layout", () => {
  const css = readV2("styles.css");
  assert.match(css, /--rail-w:\s*88px/);
  assert.match(css, /--tabbar-h:\s*52px/);
  assert.match(css, /\@media \(min-width:\s*900px\)[\s\S]*#app\s*\{[^}]*grid-template-columns:\s*var\(--rail-w\)\s+minmax\(400px,\s*min\(52%,\s*760px\)\)\s+minmax\(360px,\s*1fr\)/s);
  assert.match(css, /@media \(min-width:\s*900px\)/);
  // The selected tab is the one solid accent block, always; no bar competes with it.
  assert.match(cssRule(".tab[aria-current=\"page\"]"), /background:\s*var\(--accent\)/);
  assert.match(cssRule(".tab[aria-current=\"page\"]"), /color:\s*var\(--on-accent\)/);
  assert.doesNotMatch(css, /\.alert\b|data-quiet/);
  // The sliding selections are positioned by attribute selectors, never by a measured style.
  // The rail's selection is the cell itself (aria-current); no measured sliding block exists.
  assert.doesNotMatch(css, /\.tabbar \.hl/);
  assert.match(css, /\.tab\[aria-current="page"\]\s*\{/);
  for (const tab of ["activity", "deliverable", "brief"]) {
    assert.match(css, new RegExp(`\\.seg\\[data-tab="${tab}"\\] \\.hl`));
  }
  assert.match(css, /\.wk-dd\[data-set="true"\] \.wk-ddt\s*\{[^}]*border-color:\s*var\(--accent-line\)/s, "a History trigger with a value carries the accent outline in CSS");
  assert.doesNotMatch(css, /text-align:\s*justify/, "no justified text");
  assert.doesNotMatch(css, /:lang\(|\[lang/, "one layout for both languages: no per-language rules");
});

test("G14 keyboard-first: only <button>s are clickable, whatever the page; no fake buttons; no tabindex anywhere (the section landing is gone)", async () => {
  const clickable = (root) => find(root, (n) => n.listeners.has("click")).map((n) => n.tag);
  const now = await nowVmOf();
  const drawn = [];
  const top = region();
  renderTopbar(top, topbarOf(netOf(await getShop())), "en", noopActions(), "dark", true);
  drawn.push(top);
  const tabbar = region();
  renderTabbar(tabbar, "now", "en", noopActions());
  drawn.push(tabbar);
  const pages = [
    [await overviewVm(), UI0()], [now, UI0()], [await nowVmOf("shop-api"), UI0()], [now, { ...UI0(), legacyOpen: { wait: true } }],
  ];
  for (const [vm, ui] of pages) {
    const root = region();
    renderMain(root, vm, "zh", ui, noopActions());
    drawn.push(root);
  }
  // The History page (its own renderer: the search box lives outside the redrawn parts).
  for (const view of [workers.emptyView(), workers.emptyView("shop-api"), { ...workers.emptyView(), status: "starting" }]) {
    const root = region();
    renderWorkersPage(root, workers.workersPage(mainOf(netOf(await getShop(), ["hist"], model.INITIAL_NET, GEN_MS, view.project), "hist", { project: view.project }), view, true), "zh", noopActions());
    drawn.push(root);
  }
  const tags = drawn.flatMap(clickable);
  assert.ok(tags.length > 20, `plenty of controls drawn (${tags.length})`);
  assert.ok(tags.every((tag) => tag === "button"), `click handlers only on buttons, got ${[...new Set(tags)]}`);
  // Every button is type=button with focus kept findable (data-fk), so a redraw can restore focus.
  for (const root of drawn) {
    for (const b of byTag(root, "button")) {
      assert.equal(b.getAttribute("type"), "button");
      assert.ok(b.getAttribute("data-fk"), "focus key");
    }
    const keys = byTag(root, "button").map((b) => b.getAttribute("data-fk"));
    assert.equal(new Set(keys).size, keys.length, "focus keys are unique within a region");
    assert.equal(find(root, (n) => n.attrs.has("tabindex")).length, 0, "no element is a tab stop of its own or focusable by code");
  }
  const views = sourceOf("views.js");
  assert.doesNotMatch(views, /role:\s*"(button|link|tab|menuitem)"/, "no fake buttons");
  assert.deepEqual([...codeOf("views.js").matchAll(/tabindex[^,}]*/g)].map((m) => m[0].trim()), [], "no tabindex in the code");
  assert.doesNotMatch(readV2("index.html"), /tabindex/i, "no tabindex in the page");
  assert.match(readV2("index.html"), /<html lang="en" data-theme="dark">/, "English document, dark theme until the Owner switches");
});
test("G15 app.js: the clipboard failure falls back to selecting the text; the detail's Copy for the Lead carries the same ask (sentence, then the reference); no write to the server exists", () => {
  const app = sourceOf("app.js");
  assert.match(app, /try\s*\{\s*await navigator\.clipboard\.writeText\(askQuote\(sidebar\.ask, state\.lang\)\);[\s\S]*?\}\s*catch\s*\{[\s\S]*?copied = false/);
  assert.match(app, /if \(!copied\) selectRefText\(sidebarEl, `worker:\$\{sidebar\.runId\}`\)/);
  assert.match(app, /sidebar\.ask/);
  assert.doesNotMatch(app, /method:\s*["'](POST|PUT|PATCH|DELETE)/i);
  assert.doesNotMatch(sourceOf("api.js"), /method:\s*["'](?!GET)/);
  // Polling every 5 seconds with one round at a time.
  assert.match(app, /POLL_MS/);
  assert.match(app, /async function poll\(\) \{\s*if \(polling \|\| lockedNow\(\)\) return;/, "a cycle starts on its own (there is no credential to check)");
});

test("G15b (273) the map's fold line and the copy buttons are wired: the fold state lives in the app (kept across pages, forgotten on a refresh), and ONE action copies a list with the text fallback", () => {
  const app = codeOf("app.js");
  // The fold line's own state, beside pzOpen; the map render hands it over; a refresh forgets it (no storage).
  assert.match(app, /pzRestOpen: false/);
  assert.match(app, /togglePanoRest\(drawnOpen\) \{\s*state\.pzRestOpen = !drawnOpen;\s*render\(\);\s*\}/);
  assert.match(app, /pzRestOpen: state\.pzRestOpen/);
  const freshUi = /const freshUi = \(\) => \(\{([\s\S]*?)\}\);/u.exec(app)?.[1] ?? "";
  assert.ok(freshUi.length > 0, "sanity: the fresh ui literal is found");
  assert.doesNotMatch(freshUi, /pzRestOpen/, "not part of the ui a page switch resets: the fold survives the switch");
  assert.doesNotMatch(app, /(?:writeStored|readStored)[^;\n]*pzRestOpen|pzRestOpen[^;\n]*(?:writeStored|readStored)/, "not persisted: a refresh comes back folded");
  // The ONE copy action: the ONE quote, the clipboard, then "Copied" or the whole text selected under the button.
  assert.match(app, /async copyOpenFailures\(key, quote\) \{[\s\S]*?writeText\(openFailuresQuote\(quote, state\.lang\)\);[\s\S]*?copy: \{ key, result \} \};[\s\S]*?copiedForAWhile\(\);\s*else selectRefText\(mainEl, `copy-lead:\$\{key\}`\);/);
  // History is drawn with the same result (its button shows the check, or the refused text stands under it).
  assert.match(app, /renderWorkersPage\(mainEl, vm, state\.lang, actions, state\.ui\.dd, state\.ui\.copy, brands, tkState\(\)\)/);
  // The text comes from the ONE pure function; both surfaces call the ONE action.
  assert.match(codeOf("views.js"), /export function openFailuresQuote\(/);
  assert.match(codeOf("views.js"), /actions\.copyOpenFailures\(key, quote\)/);
  assert.match(codeOf("workersview.js"), /copyLeadButton\(key, listCopy, lang, actions, copy\)/);
});

test("G16 (145a) the legacy UI is gone from the tree: src/owner-dashboard holds only v2/, so the v2 guard reads the only client there is", () => {
  for (const name of ["index.html", "styles.css", "app.js"]) {
    assert.equal(existsSync(join(SRC, name)), false, `the retired legacy ${name} is removed`);
  }
  assert.deepEqual(readdirSync(SRC).sort(), ["v2"], "only the v2 directory remains under src/owner-dashboard/");
  assert.ok(existsSync(join(V2, "app.js")), "the v2 client is the one UI");
  assert.doesNotMatch(readV2("app.js"), /\/api\/(runs|activity)\b/, "the v2 client never speaks the retired routes");
});

test("G17 the page switch is wired end to end: a tab writes the whole state (the page's remembered filters back), a page or filter change starts a fresh selection, and no landing code is left", () => {
  const app = codeOf("app.js");
  assert.match(app, /formatHash\(\{ \.\.\.emptyPageState\(page\), \.\.\.memo, page, run: null \}\)/, "a page switch writes the whole state");
  assert.match(app, /remember\(baseState\(\)\)/, "the page being left is remembered");
  assert.match(app, /\["page", "project", "run", "lane", "type", "status", "health", "q", "days"\][\s\S]{0,120}\.some/, "landing elsewhere counts as a change");
  assert.match(app, /if \(pageChanged \|\| projectChanged\) state\.ui = freshUi\(\)/, "a page or filter change starts a fresh selection");
  assert.match(app, /openUnresolved\(slug\)\s*\{[^}]*emptyPageState\("hist"\)[^}]*project:\s*slug[^}]*status:\s*"expired"/, "the map's unresolved count opens History on that project's filter");
  assert.doesNotMatch(app, /landing|focusSection|data-section-title/, "no Need-you landing is left in the app");
  assert.doesNotMatch(codeOf("views.js"), /focusSection|data-section-title|navigate\("now", null/, "nor in the views");
});

test("G18 the section counts keep the monospaced face (only size and line height follow the heading); project NAMES, not slugs, are displayed", () => {
  const css = readV2("styles.css");
  const rule = /\.sec-n\s*\{([^}]*)\}/.exec(css);
  assert.ok(rule, "the rule exists");
  assert.doesNotMatch(rule[1], /font:\s*inherit/, "no shorthand that would reset the family");
  assert.doesNotMatch(rule[1], /font-family/, "the family stays the one .mono sets");
  assert.match(rule[1], /font-size:\s*inherit/);
  assert.match(rule[1], /line-height:\s*inherit/);
  assert.match(css, /\.mono\s*\{[^}]*font-family:\s*var\(--mono\)/);
  // Views read names from the view model; no view prints a raw project slug.
  const views = codeOf("views.js");
  assert.doesNotMatch(views, /project\.slug|\.projectSlugs|projects\.join/, "a slug is a key, never display text (except the Overview block's own name fallback in the model)");
  assert.match(views, /h\("b", \{ text: project\.name \}\)/, "the map's project band names the project");
  assert.match(codeOf("workersview.js"), /t\(lang, chip\.key === "project" \? "filter\.project" : `wk\.chip\.\$\{chip\.key\}`/, "the filter chip names the project by NAME");
});

test("G19 freshness is derived from the clock at every redraw (never frozen in the state)", async () => {
  const app = codeOf("app.js");
  assert.match(app, /buildTopbar\(state\.net, state\.ps\.page, nowMs\)/);
  assert.ok(!("freshness" in model.INITIAL_NET), "the state holds no freshness field: freshnessOf derives it");
  const net = netOf(await getShop(), ["map"]);
  assert.deepEqual(Object.keys(net).sort(), ["failingSinceMs", "pages", "problem", "serverStale"]);
  const m = codeOf("model.js");
  assert.match(m, /export const STALE_AFTER_MS = 3 \* 60_000/);
  assert.match(m, /nowMs - generatedMs > STALE_AFTER_MS/);
  // A switch to another page fetches that page at once (a cached page older than the newest publication is Stale until then);
  // another usage window asks for its own /api/period answer at once, the same way.
  assert.match(app, /if \(pageChanged \|\| projectChanged \|\| daysChanged\) pollSoon\(\);/);
  assert.match(app, /if \(polling\) pollAgain = true;/, "a switch during a round is not lost: the next round starts right after it");
});
// ----- theme switch (style E: dark default, light only after the Owner switches) -----

test("G20 the theme: dark is the default and every failure's fallback; the choice is stored under wao_v2_theme and reaches <html> only in app.js", () => {
  // A closed set of two, dark first; anything unreadable is dark.
  assert.deepEqual([...i18n.THEMES], ["dark", "light"]);
  assert.equal(i18n.DEFAULT_THEME, "dark");
  assert.equal(i18n.THEME_STORAGE_KEY, "wao_v2_theme");
  assert.equal(i18n.isTheme("dark"), true);
  assert.equal(i18n.isTheme("light"), true);
  assert.equal(i18n.isTheme("DARK"), false, "case-sensitive, like the language");
  assert.equal(i18n.resolveTheme("light"), "light");
  for (const junk of [null, undefined, "", "system", "Dark", "dark "]) assert.equal(i18n.resolveTheme(junk), "dark", String(junk));
  // The words live in the string table (both languages).
  assert.equal(i18n.t("en", "theme.toLight"), "Switch to light");
  assert.equal(i18n.t("en", "theme.toDark"), "Switch to dark");
  assert.equal(i18n.t("zh", "theme.toLight"), "切换到浅色");
  assert.equal(i18n.t("zh", "theme.toDark"), "切换到深色");
  // The page ships dark and carries no fixed color-scheme meta (the stylesheet follows the theme).
  const html = readV2("index.html");
  assert.match(html, /<html lang="en" data-theme="dark">/);
  assert.doesNotMatch(html, /color-scheme/);
  const css = readV2("styles.css");
  assert.match(css, /(?:^|\n)html\s*\{[^}]*color-scheme:\s*light/);
  assert.match(css, /html\[data-theme="dark"\]\s*\{[^}]*color-scheme:\s*dark/);
  // The app reads and writes the key only through store.js (its try/catch is the failure fallback) and
  // applies it to documentElement; resolveTheme decides, so a corrupt record falls back to dark.
  const app = codeOf("app.js");
  assert.match(app, /resolveTheme\(readStored\(local, THEME_STORAGE_KEY\)\)/);
  assert.match(app, /writeStored\(local, THEME_STORAGE_KEY, next\)/);
  assert.match(app, /document\.documentElement\.setAttribute\("data-theme", state\.theme\)/);
  assert.match(app, /renderTopbar\([^;]*state\.theme[^;]*\);/, "the bar is drawn for the current theme (the call carries state.theme)");
  // The DOM-free modules stay DOM-free (i18n gained the theme helpers; G6 re-runs over all of them).
  for (const name of ["activity.js", "model.js", "i18n.js", "store.js", "workers.js", "detail.js", "artifacts.js", "markdown.js"]) {
    assert.doesNotMatch(codeOf(name), /\b(document|window|navigator|localStorage|sessionStorage|location|history|fetch|setTimeout)\b/, name);
  }
});

test("V19 every status square is an 8px block with a readable text alternative; the old glyph characters are gone", async () => {
  const TONES = new Set(["sym-run", "sym-warn", "sym-bad", "sym-ok", "sym-idle", "sym-unknown", "sym-mark-done", "sym-mark-current", "sym-mark-future", "sym-mark-unknown", "sym-mark-bad", "sym-mark-ended"]);
  const checkSquares = (root, where) => {
    const squares = byClass(root, "sym");
    assert.ok(squares.length > 0, `${where}: squares are drawn`);
    for (const sq of squares) {
      const tones = sq.className.split(" ").filter((c) => c.startsWith("sym-"));
      assert.equal(tones.length, 1, `${where}: exactly one state tone (${sq.className})`);
      assert.ok(TONES.has(tones[0]), `${where}: ${tones[0]} is a state tone`);
      const label = sq.getAttribute("aria-label");
      // A square next to words that already say what it means (a marker, a flag, a section count) is
      // silent: the screen reader would read the same words twice. A lone square must speak.
      if (sq.getAttribute("aria-hidden") === "true") assert.equal(label, null, `${where}: a silent square carries no label (its words stand beside it)`);
      else assert.ok(typeof label === "string" && label.length > 0, `${where}: the square says what it means (${label})`);
    }
  };
  // Top bar: the freshness square is CSS ::before, not a node — the bar draws no squares at all.
  const top = region();
  renderTopbar(top, topbarOf(netOf(await getShop())), "en", noopActions(), "dark", false);
  assert.equal(byClass(top, "sym").length, 0, "the bar's freshness is a drawn square in CSS, not a node");
  // Map: the platform map's squares are drawn in CSS (a track's own square), and every track carries its state in words.
  const overview = region();
  renderMain(overview, await overviewVm(), "en", UI0(), noopActions());
  assert.equal(byClass(overview, "sym").length, 0, "no status-square nodes on the map: its squares are CSS marks");
  for (const task of byClass(overview, "pz-task")) assert.ok(task.getAttribute("aria-label").split(" · ").length >= 3, "title · station · state in words");
  const silent = (node) => { for (let up = node; up; up = up.parent) if (up.getAttribute?.("aria-hidden") === "true" || up.className?.includes("pz-tags")) return true; return false; };
  for (const mark of find(overview, (n) => n.tag === "i")) assert.ok(silent(mark), "a mark that is not a tag is silent (the words are on its track)");
  // Now: the Need-you cards, the anomaly rows, the stage tracks, the seats.
  const now = region();
  renderMain(now, await nowVmOf(), "en", UI0(), noopActions());
  checkSquares(now, "now");
  // No glyph character anywhere on the drawn pages (separators are words). The detail column and the
  // Activity tab are checked with the real app in ownerDashboardV2Workers/Activity.test.js.
  for (const root of [overview, now]) {
    assert.ok(!/[●▲✓■○❚▸?]/.test(root.textContent), "the old symbols are gone; the words and colors carry the meaning");
  }
});

test("G21 every tone-* / tag-* / sym-* / badge-* class name the v2 views write out has a rule in the stylesheet (word-boundary matched; comments stripped; the dynamic names live in constant tables)", () => {
  const css = readV2("styles.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const missing = [];
  for (const name of V2_JS) {
    // Strip comments first: prose may name a class without the view writing it.
    const code = codeOf(name);
    for (const m of code.matchAll(/\b(?:tone|tag|sym|badge)-[a-z][a-zA-Z0-9-]*/g)) {
      const literal = m[0];
      // Word boundary: sym-mark-don must NOT count as sym-mark-done.
      const hasRule = new RegExp(`\\.${literal.replace(/[-]/g, "\\-")}(?![a-zA-Z0-9-])`).test(css);
      if (!hasRule) missing.push(`${name}: ${literal}`);
    }
    // The dynamic class names are constant tables, so this guard sees them: no template that
    // interpolates into one of these prefixes may remain outside a table literal.
    for (const m of code.matchAll(/(?:tone|tag|sym|badge)-\$\{/g)) missing.push(`${name}: dynamic class template ${m[0]}…`);
  }
  assert.deepEqual(missing, [], "a class a view writes must have a rule, spelled out where the guard can see it");
});
// ── 续修第三轮：额度紧张画在额度条上（Owner 选定的画法）；边框一律不表达额度 ──

test("V15 behind window (tight, subscription): the orange gap sits between fill and tick, the tick stays on top, the row carries the ahead figure (en/zh, hours)", async () => {
  const bodies = await getShop();
  // reset in 150min of a 300min window → 50% of TIME left; 30% of quota left →
  // gap 30%..50%; (50−30)/100 × 5h = 1h ahead.
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "claude", lanes: ["sol"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 300, leftPercent: 30, resetsAt: new Date(GEN_MS + 150 * MIN).toISOString(), regen: false, behind: true },
    ], balances: [] },
  ], laneBrands: {} };
  const vm = workers.buildQuota({ quota: { body, refreshing: false }, overview: null });
  const en = region();
  renderMain(en, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  const row = byClass(en, "q-w")[0];
  assert.ok(row.className.split(" ").includes("behind"), "the row is marked behind");
  const bar = byClass(row, "q-bar")[0];
  const fill = byTag(bar, "u")[0];
  const gap = byClass(bar, "gap")[0];
  const tick = byClass(bar, "q-tick")[0];
  assert.equal(fill.style.width, "30%", "the fill is the quota left");
  assert.equal(gap.style.left, "30%", "the gap starts where the fill ends");
  assert.equal(gap.style.width, "20%", "the gap spans fill-end to tick");
  assert.equal(tick.style.left, "50%", "the time tick sits at the gap's end");
  assert.deepEqual(bar.children.map((n) => n.tag), ["u", "u", "i"], "DOM order keeps the tick painted on top of the gap");
  assert.equal(byClass(en, "lag")[0].textContent, "1h ahead");
  const zh = region();
  renderMain(zh, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "zh", UI0({ folds: { "sec:quota": true } }), noopActions());
  assert.equal(byClass(zh, "lag")[0].textContent, "超前 1h");
  assert.equal(byClass(zh, "lag")[0].getAttribute("title"), "用得比匀速快：已多用约 1 小时的量");
});

test("V15 past 24h the ahead figure switches to days with one decimal", async () => {
  const bodies = await getShop();
  // reset in 100 days of a 7-day window → timeLeft clamps to 100%; (100−10)/100 × 168h = 151.2h → 6.3d.
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "claude", lanes: ["sol"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 10080, leftPercent: 10, resetsAt: new Date(GEN_MS + 100 * 24 * 60 * MIN).toISOString(), regen: false, behind: true },
    ], balances: [] },
  ], laneBrands: {} };
  const root = region();
  renderMain(root, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  assert.equal(byClass(root, "lag")[0].textContent, "6.3d ahead");
  assert.equal(byClass(root, "lag")[0].getAttribute("title"), "Used faster than an even pace: about 6.3d over");
  // Both sides of the 24h line on a weekly window at full time.
  const zhLag = (left) => {
    const side = region();
    const windows = [{ ...body.subscriptions[0].windows[0], leftPercent: left }];
    renderMain(side, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body: { ...body, subscriptions: [{ ...body.subscriptions[0], windows }] }, refreshing: false }), "zh", UI0({ folds: { "sec:quota": true } }), noopActions());
    return byClass(side, "lag")[0].textContent;
  };
  assert.equal(zhLag(86), "超前 24h", "14% = 23.5h");
  assert.equal(zhLag(82), "超前 1.3d", "18% = 30.2h");
});

test("V15 rolling-refill tight: the whole fill goes orange (no gap, no figure); a window at 100% turns its percent orange; no q-low anywhere", async () => {
  const bodies = await getShop();
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "kimi", lanes: ["kimi"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 10080, leftPercent: 30, resetsAt: null, regen: true },
    ], balances: [] },
    { brand: "codex", lanes: ["codex"], status: "ok", quotaState: "exhausted", windows: [
      { windowMins: 300, leftPercent: 0, resetsAt: new Date(GEN_MS + 60 * MIN).toISOString(), regen: false, used: true },
    ], balances: [] },
  ], laneBrands: {} };
  const vm = workers.buildQuota({ quota: { body, refreshing: false }, overview: null });
  const root = region();
  renderMain(root, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  const rows = byClass(root, "q-w");
  assert.equal(rows.length, 2);
  const [rolling, used] = rows;
  assert.ok(rolling.className.split(" ").includes("rolling-tight"), "the rolling window row is marked");
  assert.ok(!rolling.className.split(" ").includes("behind"), "rolling tight has no gap marking");
  assert.equal(byClass(rolling, "gap").length, 0, "no orange gap on a rolling window");
  assert.equal(byClass(rolling, "lag").length, 0, "no ahead figure on a rolling window");
  assert.ok(used.className.split(" ").includes("used"), "a window at 100% marks its percent");
  assert.equal(byClass(used, "gap").length, 0);
  for (const cell of byClass(root, "q")) assert.ok(!cell.className.split(" ").includes("q-low"), "q-low is gone from every cell in every state");
});

test("V15 balance stop line: the word turns Stopped and the amount goes orange; exhausted counts in the folded look counter", async () => {
  const bodies = await getShop();
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "deepseek", lanes: ["sol"], status: "ok", quotaState: "exhausted", windows: [], balances: [{ currency: "CNY", total: 3.2, stopped: true }] },
    { brand: "claude", lanes: ["opus"], status: "ok", quotaState: "normal", windows: [
      { windowMins: 10080, leftPercent: 80, resetsAt: new Date(GEN_MS + 5 * 24 * 60 * MIN).toISOString(), regen: false },
    ], balances: [] },
  ], laneBrands: {} };
  // Folded: the hint counts what wants a look — the exhausted balance cell (the normal one does not).
  const folded = region();
  renderMain(folded, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0(), noopActions());
  const hint = byClass(find(folded, (n) => n.getAttribute("data-fk") === "fold:sec:quota")[0], "q-hint").map((n) => n.textContent);
  const vm = workers.buildQuota({ quota: { body, refreshing: false }, overview: bodies.overview });
  const marked = vm.cells.filter((cell) => cell.bare && cell.marks.length > 0).length;
  assert.deepEqual(hint, [`${1 + marked} to check`], "exhausted counts in the look counter even without windows or marks (plus the shop's bare marked cells)");
  // Open: the balance row reads "Stopped" and is orange; the healthy cell stays a plain Balance row.
  const root = region();
  renderMain(root, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  const money = byClass(root, "q-money")[0];
  assert.ok(money.className.split(" ").includes("stop"), "the balance row is marked as a stop");
  assert.equal(byTag(money, "span")[0].textContent, "Stopped");
  assert.equal(byTag(money, "strong")[0].textContent, "¥3.20");
  const zh = region();
  renderMain(zh, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "zh", UI0({ folds: { "sec:quota": true } }), noopActions());
  const zhMoney = byClass(zh, "q-money")[0];
  assert.equal(byTag(zhMoney, "span")[0].textContent, "停用");
  // A healthy subscription keeps the plain word: the normal cell has no balances at all.
  assert.equal(byClass(root, "q-money").length, 1, "only the exhausted cell draws a balance row");
  // A window at 100% carries the signal on its own row — the balance word stays "Balance".
  const bothBody = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "deepseek", lanes: ["sol2"], status: "ok", quotaState: "exhausted", windows: [
      { windowMins: 300, leftPercent: 0, resetsAt: new Date(GEN_MS + 60 * MIN).toISOString(), regen: false, used: true },
    ], balances: [{ currency: "CNY", total: 1 }] },
  ], laneBrands: {} };
  const both = region();
  renderMain(both, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body: bothBody, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  assert.equal(byTag(byClass(both, "q-money")[0], "span")[0].textContent, "Balance", "with a window at 100%, the balance word stays");
  assert.ok(byClass(both, "q-w")[0].className.split(" ").includes("used"), "the 100% window row carries the warning");
});

test("V15 defense: behind marks that the page cannot draw honestly produce no gap and no figure", async () => {
  const bodies = await getShop();
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    // regen window（无时间竖线）→ timeLeft null。
    { brand: "a", lanes: ["a"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 300, leftPercent: 30, resetsAt: null, regen: true, behind: true }], balances: [] },
    // 无重置时刻 → timeLeft null。
    { brand: "b", lanes: ["b"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 300, leftPercent: 30, resetsAt: null, regen: false, behind: true }], balances: [] },
    // 窗口长度缺失 → 无数字，且页面不画缺口（说明要求三缺一都不画）。
    { brand: "c", lanes: ["c"], status: "ok", quotaState: "tight", windows: [
      { windowMins: null, leftPercent: 30, resetsAt: new Date(GEN_MS + 60 * MIN).toISOString(), regen: false, behind: true }], balances: [] },
    // 额度条已在竖线右边（时间比额度还少）→ 不画缺口。
    { brand: "d", lanes: ["d"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 300, leftPercent: 60, resetsAt: new Date(GEN_MS + 90 * MIN).toISOString(), regen: false, behind: true }], balances: [] },
  ], laneBrands: {} };
  const root = region();
  renderMain(root, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  assert.deepEqual(byClass(root, "gap").map((n) => n.style.left), [], "四个防御场景都不画缺口");
  assert.equal(byClass(root, "lag").length, 0, "也不写超前数字");
  const rows = byClass(root, "q-w");
  assert.ok(rows.every((row) => row.className.split(" ").includes("low")), "缺口画不出来：百分比变橙，紧张仍看得见");
  assert.equal(rows.length, 4, "行照常画（只有缺口与数字受防御）");
});

test("V15 low (tight, other-class window): the served low mark turns the percent orange and nothing else", async () => {
  const bodies = await getShop();
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "claude", lanes: ["sol"], status: "ok", quotaState: "tight", windows: [
      { windowMins: 10080, leftPercent: 5, resetsAt: null, regen: false, low: true }], balances: [] },
  ], laneBrands: {} };
  const root = region();
  renderMain(root, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  const row = byClass(root, "q-w")[0];
  assert.ok(row.className.split(" ").includes("low"), "the served low mark marks the row");
  assert.ok(!row.className.split(" ").includes("behind"), "no gap marking on an other-class window");
  assert.equal(byClass(row, "gap").length, 0, "no gap");
  assert.equal(byClass(row, "lag").length, 0, "no ahead figure");
  assert.ok(byClass(row, "q-bar")[0].className.split(" ").includes("q-bar"), "the bar stays (no whole-fill orange rule on low — the percent carries the signal)");
});

test("V15 surplus: the served surplus mark rides the judged window; the small quiet-green Surplus/富余 word sits at the bar's right (no ahead figure)", async () => {
  const bodies = await getShop();
  const body = { refreshing: false, readAt: GEN, subscriptions: [
    { brand: "claude", lanes: ["sol"], status: "ok", quotaState: "surplus", windows: [
      { windowMins: 300, leftPercent: 80, resetsAt: new Date(GEN_MS + 2 * HOUR).toISOString(), regen: false },
      // Normal server answers never send behind for a surplus window; if they did, the surplus word still wins.
      { windowMins: 10080, leftPercent: 98, resetsAt: new Date(GEN_MS + 2.5 * DAY).toISOString(), regen: false, behind: true, surplus: true },
    ], balances: [] },
    { brand: "kimi", lanes: ["kimi"], status: "ok", quotaState: "surplus", windows: [
      { windowMins: 10080, leftPercent: 90, resetsAt: null, regen: true, surplus: true },
    ], balances: [] },
    // The page reads the served mark only: a surplus state without the window mark draws no word (no self-picking).
    { brand: "codex", lanes: ["codex"], status: "ok", quotaState: "surplus", windows: [
      { windowMins: 10080, leftPercent: 98, resetsAt: new Date(GEN_MS + 2.5 * DAY).toISOString(), regen: false },
    ], balances: [] },
  ], laneBrands: {} };
  const vm = workers.buildQuota({ quota: { body, refreshing: false }, overview: null });
  assert.equal(vm.cells[0].windows[1].surplus, true, "parseQuota carries the served surplus mark");
  assert.equal(vm.cells[2].windows[0].surplus, false, "an unmarked window stays false");
  const en = region();
  renderMain(en, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "en", UI0({ folds: { "sec:quota": true } }), noopActions());
  const rows = byClass(en, "q-w");
  assert.equal(rows.length, 4);
  assert.equal(byClass(rows[0], "surplus").length, 0, "a non-judged window stays neutral");
  assert.equal(byClass(rows[1], "surplus")[0].textContent, "Surplus", "the marked weekly window carries the word at the bar's right");
  assert.equal(byClass(rows[2], "surplus")[0].textContent, "Surplus", "a marked rolling surplus window carries it too");
  assert.equal(byClass(rows[3], "surplus").length, 0, "a surplus state without the window mark draws no word");
  assert.ok(!rows[1].className.split(" ").includes("behind"), "surplus never draws the tight gap/behind mark");
  assert.equal(byClass(en, "lag").length, 0, "no ahead figure anywhere for surplus");
  assert.equal(byClass(en, "surplus").length, 2, "only the marked window of each subscription is labelled");
  const zh = region();
  renderMain(zh, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body, refreshing: false }), "zh", UI0({ folds: { "sec:quota": true } }), noopActions());
  assert.deepEqual(byClass(zh, "surplus").map((n) => n.textContent), ["富余", "富余"]);
  // 98% left with 2.5 of 7 days to go: 62.3% of the week to spare.
  assert.deepEqual(byClass(zh, "surplus").map((n) => n.getAttribute("title")), ["用得比匀速慢：还多出约 4.4 天的量", "额度快满了，建议尽快使用"]);
  assert.deepEqual(byClass(en, "surplus").map((n) => n.getAttribute("title")), ["Used slower than an even pace: about 4.4d to spare", "Quota is nearly full: best use it soon"]);
  // Past its reset and not re-read yet: the word stays, the figure would be the whole window, so none.
  const staleBody = { ...body, subscriptions: [{ ...body.subscriptions[0], windows: [{ ...body.subscriptions[0].windows[1], resetsAt: new Date(GEN_MS - MIN).toISOString() }] }] };
  const stale = region();
  renderMain(stale, workers.nowPage(mainOf(netOf(bodies, ["now"]), "now"), null, { body: staleBody, refreshing: false }), "zh", UI0({ folds: { "sec:quota": true } }), noopActions());
  assert.deepEqual(byClass(stale, "surplus").map((n) => [n.textContent, n.getAttribute("title") ?? null]), [["富余", null]]);
  // The colour is a theme variable in both palettes, and the label reads it — never a literal per rule.
  const css = readV2("styles.css");
  const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  const dark = /:root\[data-theme="dark"\]\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(root, /--surplus:\s*#[0-9a-f]{6}/i, "light theme defines --surplus");
  assert.match(dark, /--surplus:\s*#[0-9a-f]{6}/i, "dark theme defines --surplus");
  assert.match(cssRule(".surplus"), /color:\s*var\(--surplus\)/, "the label takes its colour from the variable");
});

// =====================================================================
// LAN 批（第 2 批）— 口令解锁页、扫码自动登录与手机扫码弹窗
//   W1 views：解锁页卡片与扫码弹窗的直接绘制（真编码器传入——同一份平台字节导出）；
//   W2 boot：真实 boot() 在假浏览器里跑 #code= 消费、401 锁定/解锁、扫码菜单。
// =====================================================================

const { renderLockScreen, renderQrModal } = await import("../../src/owner-dashboard/v2/views.js");
const qrTools = await import("../../src/platform/qr.js");

const qrActions = () => {
  const calls = [];
  return {
    calls,
    lockInput: (value) => calls.push(["lockInput", value]),
    lockSubmit: () => calls.push(["lockSubmit"]),
    openQrModal: () => calls.push(["openQrModal"]),
    qrPickIp: (a) => calls.push(["qrPickIp", a]),
    qrToggleNetMenu: (open) => calls.push(["qrToggleNetMenu", open]),
    qrRefresh: () => calls.push(["qrRefresh"]),
    qrClose: () => calls.push(["qrClose"]),
    qrCopy: (field, text) => calls.push(["qrCopy", field, text]),
  };
};
const qrStateOf = (over = {}) => ({
  open: true, busy: false, error: false, copy: null, localUrl: null, netMenu: false,
  data: {
    enabled: true, lanHost: "192.168.1.10", port: 7741,
    candidates: [
      { address: "192.168.1.10", iface: "Wi-Fi", kind: "physical" },
      { address: "172.19.48.1", iface: "vEthernet (WSL)", kind: "virtual" },
      { address: "100.67.78.109", iface: "Tailscale", kind: "tunnel" },
    ],
    passcode: "abcd-2345", ticket: "01".repeat(16), expiresAt: 1_700_000_060_000,
  },
  selectedIp: "192.168.1.10",
  ...over,
});
const byFk = (root, key) => find(root, (n) => n.getAttribute("data-fk") === key);

test("W1a renderLockScreen: the locked card, the typed passcode survives redraws, the error words, submitting disables, unlock clears", () => {
  const root = region();
  const actions = qrActions();
  renderLockScreen(root, "en", { locked: true, submitting: false, error: null, value: "" }, actions);
  const input = byFk(root, "lock-input")[0];
  const button = byFk(root, "lock-btn")[0];
  assert.ok(byClass(root, "lock-card").length === 1, "the card is drawn");
  assert.equal(input.getAttribute("autocomplete"), "one-time-code");
  assert.equal(button.textContent, "Unlock");
  assert.equal(button.disabled, false);
  // 打字跨重绘保留：值不在签名里，重绘后原样写回输入框。
  input.value = "ab";
  actions.lockInput("ab");
  renderLockScreen(root, "en", { locked: true, submitting: false, error: "passcode", value: "ab" }, actions);
  assert.equal(byFk(root, "lock-input")[0].value, "ab", "the typed value survives the redraw");
  assert.equal(byFk(root, "lock-error")[0].textContent, "Wrong passcode; try again.");
  // 提交中：按钮禁用 + 词变了；错误词的闭集。
  renderLockScreen(root, "en", { locked: true, submitting: true, error: null, value: "ab" }, actions);
  assert.equal(byFk(root, "lock-btn")[0].disabled, true);
  assert.equal(byFk(root, "lock-btn")[0].textContent, "Checking…");
  for (const [reason, word] of [["rateLimited", "Too many attempts"], ["network", "Cannot reach"], ["server", "unusable answer"], ["ticketExpired", "scan has expired"]]) {
    const r = region();
    renderLockScreen(r, "en", { locked: true, submitting: false, error: reason, value: "" }, actions);
    assert.match(byFk(r, "lock-error")[0].textContent, new RegExp(word), reason);
  }
  // 中文世界无英文词（抽查）；解锁后宿主清空。
  const zh = region();
  renderLockScreen(zh, "zh", { locked: true, submitting: false, error: "passcode", value: "" }, actions);
  assert.match(byFk(zh, "lock-error")[0].textContent, /口令不对/);
  renderLockScreen(root, "en", { locked: false, submitting: false, error: null, value: "" }, actions);
  assert.equal(root.children.length, 0, "unlocked: the host is cleared");
});

test("W1b renderQrModal: native <dialog closedby=any>, the white-on-black SVG, NIC labels with iface, Local URL + one-click copy, the no-LAN fallback and closing", () => {
  const actions = qrActions();
  const svgOf = (root) => byTag(root, "svg")[0] ?? null;
  const pathOf = (root) => byTag(root, "path")[0] ?? null;
  // 0. 普通容器（单元测试的世界）：打开时包一层原生 <dialog class="qr-dialog" open closedby="any">——
  //    不手写 role/aria-modal（原生模态自带），可访问名由 aria-labelledby 指到 h1#qr-title。
  const a = region();
  renderQrModal(a, "en", qrStateOf(), actions, qrTools);
  const dlg = byTag(a, "dialog")[0];
  assert.ok(dlg !== undefined, "the modal is a native <dialog>");
  assert.equal(dlg.getAttribute("closedby"), "any");
  assert.equal(dlg.getAttribute("aria-labelledby"), "qr-title");
  assert.equal(dlg.getAttribute("role"), null, "native modal: no hand-written role");
  assert.equal(dlg.getAttribute("aria-modal"), null);
  assert.equal(byClass(a, "qr-shell").length, 1, "one shell inside the dialog");
  assert.equal(byClass(a, "qr-title")[0].textContent, "Access & Mobile QR");
  assert.equal(byClass(a, "qr-title")[0].getAttribute("id"), "qr-title");
  assert.equal(byClass(a, "badge-lan")[0].textContent, "Local + LAN");
  // 1. 选中第一块网卡：白底黑码 SVG + 本机/局域网地址（不带票据）+ 口令。
  const svg = svgOf(a);
  assert.ok(svg !== null, "the QR svg is drawn");
  assert.equal(svg.getAttribute("viewBox"), "0 0 45 45", "the scan URL (66 bytes) is a 37×37 matrix + the 4-module quiet zone");
  const rect = byTag(a, "rect")[0];
  assert.equal(rect.getAttribute("fill"), "#ffffff", "an explicit white background");
  const path = pathOf(a);
  assert.equal(path.getAttribute("fill"), "#000000", "explicit black modules");
  assert.ok(path.getAttribute("d").length > 1000, "one closed square per dark module");
  assert.equal(byFk(a, "qr-val:local")[0].textContent, "http://127.0.0.1:7741/v2/", "the local URL comes from the LAN port");
  assert.equal(byFk(a, "qr-val:lan")[0].textContent, "http://192.168.1.10:7741/v2/", "the LAN line carries no #code");
  assert.equal(byClass(a, "qr-passcode")[0].textContent, "abcd-2345");
  // 2. 自定义网络下拉：触发条带暗金徽标（LAN/Remote/Virtual）；展开按 内网 → 外网 → 虚拟 排序，
  //    每项带徽标与备注；切换后左上角状态徽章实时联动（Local + LAN / Local + Remote / Local + Virtual）。
  const trigger = byFk(a, "qr-net-trigger")[0];
  assert.ok(trigger !== undefined, "custom network dropdown trigger exists");
  assert.equal(byClass(trigger, "qr-net-tag")[0].textContent, "LAN");
  assert.equal(byClass(trigger, "qr-net-text")[0].textContent, "Wi-Fi · 192.168.1.10");
  trigger.click();
  assert.deepEqual(actions.calls.at(-1), ["qrToggleNetMenu", true]);
  const opened = region();
  renderQrModal(opened, "zh", qrStateOf({ netMenu: true }), actions, qrTools);
  assert.equal(byFk(opened, "qr-badge")[0].textContent, "本机 + 内网", "top-left badge reflects physical NIC");
  const opts = byClass(opened, "qr-net-opt");
  assert.deepEqual(opts.map((o) => byClass(o, "qr-net-tag")[0].textContent), ["内网", "外网", "虚拟"], "ordered physical -> tunnel -> virtual with gold badges");
  assert.deepEqual(opts.map((o) => byClass(o, "qr-net-opt-name")[0].textContent), ["Wi-Fi · 192.168.1.10", "Tailscale · 100.67.78.109", "vEthernet (WSL) · 172.19.48.1"]);
  assert.match(byClass(opts[2], "qr-net-opt-note")[0].textContent, /虚拟机/);
  opts[1].click();
  assert.deepEqual(actions.calls.at(-1), ["qrPickIp", "100.67.78.109"]);
  // 切到外网（Tailscale）与虚拟（WSL）：左上角暗金状态框同步变化，虚拟还附带醒目提示。
  const remoteView = region();
  renderQrModal(remoteView, "zh", qrStateOf({ selectedIp: "100.67.78.109" }), actions, qrTools);
  assert.equal(byFk(remoteView, "qr-badge")[0].textContent, "本机 + 外网", "top-left badge syncs to Remote");
  const virtualView = region();
  renderQrModal(virtualView, "zh", qrStateOf({ selectedIp: "172.19.48.1" }), actions, qrTools);
  assert.equal(byFk(virtualView, "qr-badge")[0].textContent, "本机 + 虚拟", "top-left badge syncs to Virtual");
  assert.equal(byClass(virtualView, "qr-hint-warn").length, 1, "virtual NIC shows a clear warning note");
  // 3. 一键复制：局域网复制自带一次性免密票据（#code=...），展示文字保持干净无票据；aria-label 说出复制的是哪一项。
  byFk(a, "qr-copy:local")[0].click();
  assert.deepEqual(actions.calls.at(-1), ["qrCopy", "local", "http://127.0.0.1:7741/v2/"]);
  byFk(a, "qr-copy:lan")[0].click();
  assert.deepEqual(actions.calls.at(-1), ["qrCopy", "lan", `http://192.168.1.10:7741/v2/#code=${"01".repeat(16)}`]);
  assert.equal(byFk(a, "qr-copy:lan")[0].textContent, "Copy quick link");
  byFk(a, "qr-copy:passcode")[0].click();
  assert.deepEqual(actions.calls.at(-1), ["qrCopy", "passcode", "abcd-2345"]);
  assert.equal(byFk(a, "qr-copy:local")[0].getAttribute("aria-label"), "Copy local address");
  assert.equal(byFk(a, "qr-copy:lan")[0].getAttribute("aria-label"), "Copy LAN quick link");
  // 4. 复制反馈：成功换词 + 播报区；同一词的连续播报补一个不换行空格（VoiceOver 肯再读）；
  //    失败换词，且值文本带 data-ref（app 的失败兜底把它选中）。
  const ok1 = region();
  renderQrModal(ok1, "en", qrStateOf({ copy: { field: "local", result: "ok", seq: 1 } }), actions, qrTools);
  assert.equal(byClass(ok1, "qr-copy")[0].textContent, "Copied");
  assert.equal(byClass(ok1, "sr-only")[0].textContent, "Copied");
  const ok2 = region();
  renderQrModal(ok2, "en", qrStateOf({ copy: { field: "local", result: "ok", seq: 2 } }), actions, qrTools);
  assert.equal(byClass(ok2, "sr-only")[0].textContent, "Copied\u00A0", "a repeated identical announcement differs");
  const fail = region();
  renderQrModal(fail, "en", qrStateOf({ copy: { field: "passcode", result: "fail", seq: 3 } }), actions, qrTools);
  assert.equal(byFk(fail, "qr-copy:passcode")[0].textContent, "Copy failed");
  assert.equal(byFk(fail, "qr-val:passcode")[0].getAttribute("data-ref"), "qr-val:passcode");
  // 5. 换网卡：SVG 换成另一块网卡的码。
  const b = region();
  renderQrModal(b, "en", qrStateOf({ selectedIp: "100.67.78.109" }), actions, qrTools);
  assert.notEqual(pathOf(b).getAttribute("d"), path.getAttribute("d"), "another NIC encodes another code");
  assert.equal(byFk(b, "qr-val:lan")[0].textContent, "http://100.67.78.109:7741/v2/");
  assert.equal(byFk(b, "qr-badge")[0].textContent, "Local + Remote");
  // 6. 刷新：busy 中按钮禁用，码框里换成"正在取"的一句话（高度不跳）；新票据 → 新码。
  byFk(b, "qr-refresh")[0].click();
  assert.deepEqual(actions.calls.at(-1), ["qrRefresh"]);
  const refreshing = region();
  renderQrModal(refreshing, "en", qrStateOf({ busy: true }), actions, qrTools);
  assert.equal(svgOf(refreshing), null, "no code while a fresh ticket is being fetched");
  assert.match(byClass(refreshing, "qr-frame")[0].textContent, /Fetching a new ticket/);
  assert.equal(byFk(refreshing, "qr-refresh")[0].getAttribute("disabled"), "", "the refresh button is disabled while busy");
  const c = region();
  renderQrModal(c, "en", qrStateOf({ data: { ...qrStateOf().data, ticket: "02".repeat(16) } }), actions, qrTools);
  assert.notEqual(pathOf(c).getAttribute("d"), path.getAttribute("d"), "a fresh ticket is a fresh code");
  // 7. lanHost null（当前没有可用局域网地址）：无码、明说，口令与本机地址照常可用。
  const d = region();
  renderQrModal(d, "en", qrStateOf({ selectedIp: null, data: { ...qrStateOf().data, lanHost: null } }), actions, qrTools);
  assert.equal(svgOf(d), null);
  assert.match(byClass(d, "qr-none")[0].textContent, /No LAN address/);
  assert.equal(byClass(d, "qr-passcode")[0].textContent, "abcd-2345", "the passcode still shows");
  assert.equal(byFk(d, "qr-copy:lan").length, 0, "no copy button when LAN address is absent");
  assert.equal(byFk(d, "qr-val:local")[0].textContent, "http://127.0.0.1:7741/v2/", "the local URL stays usable");
  // 8. 编码器缺席（Node 假世界的 boot）：照常画弹窗，只少 SVG。
  const e = region();
  renderQrModal(e, "en", qrStateOf(), actions, null);
  assert.equal(svgOf(e), null);
  assert.equal(byFk(e, "qr-val:lan")[0].textContent, "http://192.168.1.10:7741/v2/");
  // 9. --local-only（enabled: false）：说明卡 + 开启命令一键复制；本机地址照常；无局域网行、无刷新。
  const lo = region();
  renderQrModal(lo, "en", qrStateOf({ selectedIp: null, data: { enabled: false, lanHost: null, port: 7741, candidates: [], passcode: "", ticket: null, expiresAt: null } }), actions, qrTools);
  assert.equal(byClass(lo, "qr-local-card").length, 1, "the local-only card explains the off state");
  assert.equal(byClass(lo, "qr-cmd")[0].textContent, "wao dashboard restart");
  byFk(lo, "qr-copy:restart")[0].click();
  assert.deepEqual(actions.calls.at(-1), ["qrCopy", "restart", "wao dashboard restart"]);
  assert.equal(byFk(lo, "qr-val:local")[0].textContent, "http://127.0.0.1:7741/v2/", "the local URL still shows");
  assert.equal(byFk(lo, "qr-val:lan").length, 0, "no LAN row in local-only mode");
  assert.equal(byClass(lo, "badge-local")[0].textContent, "Local only");
  assert.equal(byFk(lo, "qr-refresh").length, 0, "nothing to refresh while sharing is off");
  // 10. 关闭按钮的 aria-label；宿主本身就是 <dialog> 时 shell 直接进对话框（无包裹层）；
  //     关闭态清空宿主（常驻对话框元素留在 body 里，只清内容）。
  assert.equal(byFk(c, "qr-close")[0].getAttribute("aria-label"), "Close");
  const droot = new FakeNode("dialog");
  droot.className = "qr-dialog";
  fakeDocument.activeElement = null;
  fakeSelection.ranges = [];
  renderQrModal(droot, "en", qrStateOf(), actions, qrTools);
  assert.equal(byClass(droot, "qr-shell").length, 1, "the shell sits directly in the persistent dialog");
  assert.equal(byTag(droot, "dialog").length, 0, "no wrapper dialog inside the dialog");
  renderQrModal(c, "en", { open: false, busy: false, error: false, data: null, selectedIp: null }, actions, qrTools);
  assert.equal(c.children.length, 0);
  renderQrModal(droot, "en", { open: false, busy: false, error: false, data: null, selectedIp: null }, actions, qrTools);
  assert.equal(droot.children.length, 0, "the persistent dialog is emptied, the element itself stays");
});

// ----- W2: the real boot() in a fake browser -----

/** 最小浏览器世界：location（可设 hostname）、storage、history.replaceState、fetch 按回调。 */
let bootEpochV2 = 0;
function makeBrowser({ hash = "", hostname = "127.0.0.1", fetchImpl } = {}) {
  const storage = () => {
    const map = new Map();
    return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); }, _map: map };
  };
  const browser = {
    hash, hostname, pathname: "/v2/", search: "",
    replaceStates: [], reloaded: 0,
    fetches: [],
    localStorage: storage(), sessionStorage: storage(),
    elements: { topbar: new FakeNode("header"), listcol: new FakeNode("main"), main: new FakeNode("div"), sidebar: new FakeNode("div"), tabbar: new FakeNode("nav") },
    docListeners: new Map(),
    pending: new Set(),
  };
  browser.body = new FakeNode("body");
  browser.documentElement = new FakeNode("html");
  // thinThumb / placeThumbs 读两列的几何（与 boot 测试的假 DOM 同一口径）。
  for (const box of [browser.elements.listcol, browser.elements.sidebar]) box.getBoundingClientRect = () => ({ top: 0, bottom: 50, left: 0, right: 100 });
  const doc = {
    activeElement: null,
    documentElement: browser.documentElement,
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag),
    createTextNode: (text) => new FakeText(text),
    // 访问与扫码批：复制失败的兜底走 selectRefText（要 createRange 造选区）。
    createRange: () => ({ selectNodeContents(node) { this.node = node; } }),
    getElementById: (id) => browser.elements[id] ?? null,
    addEventListener: (name, fn) => { browser.docListeners.set(name, [...(browser.docListeners.get(name) ?? []), fn]); },
    body: browser.body,
  };
  const win = {
    localStorage: browser.localStorage,
    sessionStorage: browser.sessionStorage,
    // 访问与扫码批：复制失败的兜底走 selectRefText（读 window.getSelection）。
    getSelection: () => fakeSelection,
    location: {
      get hash() { return browser.hash; },
      set hash(value) { browser.hash = String(value); },
      get pathname() { return browser.pathname; },
      get search() { return browser.search; },
      get hostname() { return browser.hostname; },
      reload() { browser.reloaded += 1; },
    },
    history: {
      replaceState(a, b, url) {
        browser.replaceStates.push(String(url));
        const cut = String(url).indexOf("#");
        browser.hash = cut < 0 ? "" : String(url).slice(cut);
      },
    },
    addEventListener: (name, fn) => { browser.docListeners.set(`win:${name}`, [...(browser.docListeners.get(`win:${name}`) ?? []), fn]); },
  };
  const realDocument = globalThis.document;
  const realWindow = globalThis.window;
  const realFetch = globalThis.fetch;
  globalThis.document = doc;
  globalThis.window = win;
  globalThis.fetch = async (url, init) => {
    browser.fetches.push({ url: String(url), init });
    return fetchImpl(String(url), init);
  };
  browser.restore = () => {
    globalThis.document = realDocument;
    globalThis.window = realWindow;
    globalThis.fetch = realFetch;
    for (const id of browser.pending) { clearTimeout(id); clearInterval(id); }
  };
  return browser;
}

/** 装好定时器护栏后新鲜地 import app.js（顶层即跑 boot()），等几轮 settle。 */
async function bootIn(browser, t) {
  const realSetTimeout = globalThis.setTimeout;
  const realSetInterval = globalThis.setInterval;
  globalThis.setTimeout = (fn, ms, ...rest) => { const id = realSetTimeout(fn, ms, ...rest); browser.pending.add(id); return id; };
  globalThis.setInterval = (fn, ms, ...rest) => { const id = realSetInterval(fn, ms, ...rest); browser.pending.add(id); return id; };
  t.after(browser.restore);
  bootEpochV2 += 1;
  await import("../../src/owner-dashboard/v2/app.js?boot=" + bootEpochV2);
  for (let i = 0; i < 4; i += 1) await new Promise((resolve) => realSetTimeout(resolve, 25));
}

const READY = (extra = {}) => ({ status: "ready", generatedAt: "2026-01-01T00:00:00.000Z", instance: "ab".repeat(16), counts: {}, projects: [], lanes: [], workers: [], decide: [], anomalies: [], resolved: [], ...extra });
const okJson = (body) => ({ status: 200, ok: true, json: async () => body, headers: { get: () => null } });
const byFkIn = (browser, key) => [...browser.body.querySelectorAll("[data-fk]"), ...browser.elements.topbar.querySelectorAll("[data-fk]")].filter((n) => n.getAttribute("data-fk") === key);
const lockCardOf = (browser) => byFkIn(browser, "lock-input").length > 0;

test("W2a boot: #code=<ticket> is consumed first — the address bar is cleaned, POST /api/auth exchanges it, the page lands unlocked", async (t) => {
  const posts = [];
  const browser = makeBrowser({
    hash: "#code=" + "ab".repeat(16),
    fetchImpl: async (url, init) => {
      if (url === "/api/auth") {
        posts.push({ body: JSON.parse(init.body), method: init.method });
        return okJson({ ok: true });
      }
      return okJson(READY());
    },
  });
  await bootIn(browser, t);
  assert.equal(String(browser.hash), "#now", "the retired fragment lands on the default page");
  assert.ok(browser.replaceStates.some((u) => String(u).endsWith("#now")), "the address bar was cleaned by replaceState");
  assert.deepEqual(posts, [{ method: "POST", body: { ticket: "ab".repeat(16) } }], "the one-shot ticket was exchanged");
  assert.equal(browser.fetches.some((f) => f.url.includes("/api/session")), false, "no retired exchange route");
  assert.equal(lockCardOf(browser), false, "no lock screen: the scan unlocked the page");
  assert.ok(browser.fetches.some((f) => f.url === "/api/overview"), "the page polls the data");
  assert.equal(browser.fetches.some((f) => f.url === "/api/lan"), true, "a loopback page probes the LAN facts once");
});

test("W2b boot: a spent ticket locks the page with the expired words; no polling; the passcode unlocks and the cycle starts", async (t) => {
  const posts = [];
  let unlocked = false;
  const browser = makeBrowser({
    hash: "#code=" + "ab".repeat(16),
    fetchImpl: async (url, init) => {
      if (url === "/api/auth") {
        const body = JSON.parse(init.body);
        posts.push(body);
        return unlocked === true && body.passcode === "abcd-2345" ? okJson({ ok: true }) : { status: 401, ok: false, json: async () => ({ error: "unauthorized" }), headers: { get: () => null } };
      }
      if (unlocked !== true) throw new Error("a locked page must not poll");
      return okJson(READY());
    },
  });
  await bootIn(browser, t);
  assert.deepEqual(posts, [{ ticket: "ab".repeat(16) }], "the ticket was tried once");
  assert.equal(lockCardOf(browser), true, "the lock screen is drawn");
  assert.equal(byFkIn(browser, "lock-error")[0].textContent, "That scan has expired; enter the passcode.");
  assert.ok(browser.fetches.every((f) => f.url === "/api/auth" || f.url === "/api/lan"), "a locked page polls nothing (only the boot's one LAN probe rides along)");
  // 解锁：输入口令 → 提交 → 解锁页清空 → 数据轮询启动。
  unlocked = true; // 服务端这侧：正确的口令现在放行
  const input = byFkIn(browser, "lock-input")[0];
  input.value = "abcd-2345";
  for (const fn of input.listeners.get("input") ?? []) fn({ target: input });
  for (const fn of byFkIn(browser, "lock-btn")[0].listeners.get("click") ?? []) fn({ type: "click" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(posts.at(-1), { passcode: "abcd-2345" });
  assert.equal(lockCardOf(browser), false, "the lock is gone");
  assert.ok(browser.fetches.some((f) => f.url === "/api/overview"), "the cycle starts after the unlock");
});

test("W2c boot: a LAN host's 401 locks the page and stops the cycle; a loopback 401 stays an ordinary connection problem", async (t) => {
  // 非本机：401 → 锁定页，且轮询定时器不再排下一轮。
  const lan = makeBrowser({
    hostname: "192.168.50.9",
    fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }), headers: { get: () => null } }),
  });
  await bootIn(lan, t);
  assert.equal(lockCardOf(lan), true, "the LAN host's 401 is the lock screen");
  const count = lan.fetches.length;
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(lan.fetches.length, count, "the cycle is stopped (no further polls)");
  assert.equal(byFkIn(lan, "qr-top").length, 0, "a non-loopback page gets no top-bar Access entry");
  assert.equal(byFkIn(lan, "qr").length, 0, "…and no menu item either");
  assert.equal(lan.fetches.some((f) => f.url === "/api/lan"), false, "a non-loopback page never probes /api/lan");
  // 本机：401 → 既有连接问题文案，不上锁。
  const local = makeBrowser({
    hostname: "127.0.0.1",
    fetchImpl: async () => ({ status: 401, ok: false, json: async () => ({ error: "unauthorized" }), headers: { get: () => null } }),
  });
  await bootIn(local, t);
  assert.equal(lockCardOf(local), false, "a loopback 401 is not a lock");
  assert.match(local.elements.main.textContent, /did not answer this page/, "the ordinary connection-problem text");
});

test("W2d boot: loopback + LAN enabled gets one top-bar Access button (no duplicate menu entry); the <dialog> modal shows the Local URL, switches NICs via <select>, copies with feedback, refreshes and closes on Escape", async (t) => {
  const lanReads = [];
  let ticketNo = 0;
  const browser = makeBrowser({
    fetchImpl: async (url) => {
      if (url === "/api/lan") {
        lanReads.push(url);
        ticketNo += 1;
        return okJson({ enabled: true, bindHost: "0.0.0.0", lanHost: "192.168.1.10", port: 9001, candidates: [{ address: "192.168.1.10", iface: "Wi-Fi", kind: "physical" }, { address: "100.67.78.109", iface: "Tailscale", kind: "tunnel" }], passcode: "abcd-2345", ticket: String(ticketNo).padStart(2, "0") + "ab".repeat(15), expiresAt: 1_700_000_060_000 });
      }
      return okJson(READY());
    },
  });
  await bootIn(browser, t);
  // 顶栏：⋯ 前唯一一枚"连接"按钮；⋯ 菜单里不再重复放入口。
  const topBtn = byFkIn(browser, "qr-top")[0];
  assert.ok(topBtn !== undefined, "the one-click Access button is on the top bar");
  assert.ok(String(topBtn.className).split(" ").includes("top-access-btn"));
  assert.ok(String(topBtn.textContent).includes("Access"), "the button names itself in words too");
  byFkIn(browser, "menu")[0].click();
  assert.equal(byFkIn(browser, "qr").length, 0, "no duplicate Access item inside the ⋯ menu");
  topBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 60));
  // 弹窗：常驻 body 的原生 <dialog>（假环境走 open 属性），shell 在里面，本机地址在右列。
  const dlg = find(browser.body, (n) => n.tag === "dialog")[0];
  assert.ok(dlg !== undefined, "the persistent <dialog> lives in the body");
  assert.equal(dlg.getAttribute("open"), "", "the dialog is open (fake DOM: the open attribute)");
  assert.equal(dlg.getAttribute("closedby"), "any");
  assert.equal(byClass(browser.body, "qr-shell").length, 1, "the shell sits inside the dialog");
  assert.equal(byFkIn(browser, "qr-val:local")[0].textContent, "http://127.0.0.1:9001/v2/", "the local URL (the port from /api/lan)");
  assert.equal(byFkIn(browser, "qr-val:lan")[0].textContent, "http://192.168.1.10:9001/v2/", "the plain LAN address (no #code)");
  assert.equal(byClass(browser.body, "qr-passcode")[0].textContent, "abcd-2345");
  // 展开自定义网络下拉 → 选 Tailscale → 网址与左上角状态框同步切换，下拉收起。
  assert.equal(byFkIn(browser, "qr-badge")[0].textContent, "Local + LAN");
  byFkIn(browser, "qr-net-trigger")[0].click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(byClass(browser.body, "qr-net-opt").length, 2, "two NIC options in dropdown");
  byFkIn(browser, "qr-net:100.67.78.109")[0].click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(byFkIn(browser, "qr-val:lan")[0].textContent, "http://100.67.78.109:9001/v2/");
  assert.equal(byFkIn(browser, "qr-badge")[0].textContent, "Local + Remote", "top-left badge synced to Remote");
  assert.equal(byClass(browser.body, "qr-net-menu").length, 0, "picking closed the dropdown");
  // 一键复制（假环境没有剪贴板，离屏兜底也不可用）：失败要说出口，绝不静默。
  byFkIn(browser, "qr-copy:local")[0].click();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(String(byFkIn(browser, "qr-copy:local")[0].textContent).includes("Copy failed"), "the refused copy says so");
  // 刷新：再读一次 /api/lan（新票据），刷新按钮回到可用态。
  const reads = lanReads.length;
  byFkIn(browser, "qr-refresh")[0].click();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(lanReads.length, reads + 1, "a refresh reads the LAN facts again (a fresh ticket)");
  assert.equal(byFkIn(browser, "qr-refresh")[0].getAttribute("disabled"), null, "the refresh button is live again");
  // Escape 关闭弹窗（假环境走手动关；真浏览器里归原生 <dialog>）；编码器缺席只少 SVG，文字照常。
  assert.equal(find(browser.body, (n) => n.tag === "svg").length, 0, "no SVG without the loaded qr module (graceful)");
  for (const fn of browser.docListeners.get("keydown") ?? []) fn({ key: "Escape", preventDefault: () => {} });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(find(browser.body, (n) => n.tag === "dialog" && n.getAttribute("open") !== null).length, 0, "Escape closed the modal");
  assert.equal(byClass(browser.body, "qr-shell").length, 0, "and the shell is cleared with it");
});

test("W2e boot: loopback + LAN disabled (--local-only) keeps the single top-bar Access button; the modal explains itself and shows the local URL with the restart command", async (t) => {
  const browser = makeBrowser({
    fetchImpl: async (url) => (url === "/api/lan"
      ? okJson({ enabled: false, bindHost: "127.0.0.1", lanHost: null, port: 9001, candidates: [] })
      : okJson(READY())),
  });
  await bootIn(browser, t);
  // available 的门控只看"服务答过话"：--local-only 也有唯一顶栏一键入口（菜单里不重复）。
  const topBtn = byFkIn(browser, "qr-top")[0];
  assert.ok(topBtn !== undefined, "the one-click Access button exists in local-only mode too");
  byFkIn(browser, "menu")[0].click();
  assert.equal(byFkIn(browser, "qr").length, 0, "no duplicate item inside ⋯ menu");
  topBtn.click();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(byClass(browser.body, "qr-local-card").length, 1, "the modal explains the off state instead of hiding");
  assert.equal(byClass(browser.body, "qr-cmd")[0].textContent, "wao dashboard restart");
  assert.equal(byFkIn(browser, "qr-val:local")[0].textContent, "http://127.0.0.1:9001/v2/", "the local URL shows (the port from the cached facts)");
  assert.equal(byClass(browser.body, "badge-local")[0].textContent, "Local only");
  assert.equal(byFkIn(browser, "qr-val:lan").length, 0, "no LAN row while sharing is off");
  assert.equal(byFkIn(browser, "qr-refresh").length, 0, "and nothing to refresh");
});
