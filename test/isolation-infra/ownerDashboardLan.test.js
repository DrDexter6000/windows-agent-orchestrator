// test/isolation-infra/ownerDashboardLan.test.js
//
// LAN 批（第 1A 批）：看板局域网双开的后端安全边界（真实 TCP socket + 真端口探针）。
//
//   - 真本机免密：回环 socket + Host 127.0.0.1:<port> → /health、/api/* 照旧免密；
//     localhost 入口 302；lan:true 下非本机口径一率 401；
//   - socket 级真本机核验（假 req 直驱 handler）：缺 socket / 缺地址 / 非回环地址
//     一律按非本机 fail-closed 401；IPv4-mapped IPv6（::ffff: 前缀）归一化后放行；
//   - 局域网 Host 白名单：<IPv4>:<port> 且命中网卡集合（注入 fake 网卡表）才放行；
//     域名（DNS rebinding）、错端口、不在集合上的地址 → 401；静态页放行、API 拒 401；
//   - POST /api/auth：闭集 JSON、≤256 字节、Content-Type、Sec-Fetch-Site、限流
//     （60 秒 5 次 → 429 + Retry-After，成功清零）、Cookie 属性（HttpOnly +
//     SameSite=Strict + Path=/ + Max-Age=43200，无 Secure / 无 Domain——局域网是明文 HTTP）；
//   - 一次性票据：验过即删（重放 401）、10 分钟 TTL、/api/lan 每次签发新票；
//   - 重启 = 全部凭据失效：旧 Cookie / 旧口令到新实例上一律不再有效（纯内存纪律）；
//   - 局域网 SSE：无 Cookie 401；有效 Cookie 建立；会话过期后周期复核掐断；
//   - 跨平台 0.0.0.0 端口归属探针：真监听 0.0.0.0 时按 bindHost 查得到本进程，
//     非法 bindHost 一律 null。
//
// 全部服务器用 port 0（随机端口）与注入的 fake 网卡表（不读真实网卡、不打真实局域网）；
// 结束前一律 close()。速率用例各用独立实例（限流键是 socket 的回环地址，同实例会串味）。

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createServer } from "node:net";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";
import { listenerPidsOfPort } from "../../src/application/dashboardWinFacts.js";
import {
  createLanAuth,
  LAN_TICKETS_MAX,
  LAN_SESSIONS_MAX,
  LAN_RATE_IPS_MAX,
  LAN_RATE_MAX_FAILURES,
  LAN_TICKET_TTL_MS,
  LAN_SESSION_TTL_MS,
  LAN_RATE_WINDOW_MS,
} from "../../src/application/dashboardLanAuth.js";

const LAN_IP = "192.168.50.23"; // fake 网卡表里的"局域网地址"（不依赖测试机的真实网卡）
const FAKE_IFACES = { "Wi-Fi": [{ family: "IPv4", internal: false, address: LAN_IP }] };
const LAN_HOST_AT = (port) => `${LAN_IP}:${port}`;
const LOCAL_HOST_AT = (port) => `127.0.0.1:${port}`;

const stubReadModel = () => ({
  refresh: async () => {},
  snapshot: () => ({ generatedAt: "2026-01-01T00:00:00.000Z", projects: [], runs: [], consults: [] }),
});
/** 带 run_x（ok）的读模型：run 行形状与 ownerDashboardV2Now 的 snapRun 同一口径（attention 推导要读这些字段）。 */
const withRunModel = () => ({
  refresh: async () => {},
  snapshot: () => ({
    generatedAt: "2026-01-01T00:00:00.000Z",
    projects: [],
    consults: [],
    runs: [{
      runId: "run_x", project: { slug: "shop-api", name: "shop-api" }, availability: "ok",
      state: "running", terminal: false, liveness: "progress", stage: "active",
      agentId: "glm-pro", laneId: "glm-pro", roleId: "coder", readOnly: false,
      deliveryRequested: false, title: "title of run_x", titleBasis: "first_line",
      taskType: "code", typeBasis: "persisted", startedAt: 1_699_900_000_000, terminalAt: null,
      terminalSeq: null, stageSince: 1_699_900_000_000, lastEffectAt: 1_699_990_000_000,
      quietSince: 1_699_900_000_000, quietSinceSeq: null, lastVitalAt: 1_699_990_000_000,
      lastHeartbeatAt: null, lastProcessActiveAt: null, retryOf: null, parentRunId: null,
      delivery: null, failure: null, workerQuestion: null, capacity: null,
      lineageRootRunId: "run_x", lineageRootConflict: false,
      supersessionUndeterminable: false, legalDecision: null, supersededByRunId: null,
    }],
  }),
});
const stubStreams = () => ({ full: () => false, open: async () => ({ ok: true }), closeAll: () => {} });

/** 可拨钟的确定性随机源：确定、逐口不同（口令/票据/会话/nonce 都可断言差异）。 */
function deterministicRandom() {
  let counter = 0;
  return (n) => {
    const buf = Buffer.alloc(n);
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(counter % 0x100000000, 0);
    // 从低位端拷贝：n < 4（口令的逐字节抽取）拿到的也是随代数变化的那一位。
    prefix.copy(buf, 0, 4 - Math.min(4, n), 4);
    for (let i = 4; i < n; i += 1) buf[i] = (counter * 7 + i * 13) % 256;
    counter += 1;
    return buf;
  };
}

/** 一个 lan:true 的真监听服务（随机端口、注入 fake 网卡与读模型；可选拨钟与随机源）。 */
function makeLanServer({ nowFn, randomBytesFn, streams, readModel } = {}) {
  const server = createOwnerDashboardServer({
    runDir: "/server/owned/runs",
    env: {},
    lan: true,
    port: 0,
    networkInterfacesFn: () => FAKE_IFACES,
    createReadModelFn: readModel ?? stubReadModel,
    createWorkerStreamsFn: streams ?? stubStreams,
    ...(nowFn !== undefined ? { nowFn } : {}),
    ...(randomBytesFn !== undefined ? { randomBytesFn } : {}),
  });
  return server;
}

/** 真实 TCP 请求：显式 Host 头（fetch 会无视自定义 Host，必须用 node:http）。
 * SSE 一类不结束的响应用 { headOnly: true }：等首个数据块就返回。全请求带硬超时。 */
function rawRequest(port, path, { host, method = "GET", headers = {}, body = null, headOnly = false, timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method, headers: { ...(host !== undefined ? { host } : {}), ...headers } },
      (res) => {
        let data = "";
        const finish = () => resolve({
          status: res.statusCode,
          headers: res.headers,
          allow: res.headers.allow,
          setCookie: (res.headers["set-cookie"] ?? []).join("\n"),
          body: data,
          json: (() => { try { return JSON.parse(data); } catch { return null; } })(),
        });
        res.setTimeout(timeoutMs, finish);
        res.on("data", (chunk) => {
          data += chunk;
          if (headOnly) finish();
        });
        res.on("end", finish);
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error("client timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (error) => resolve({ status: 0, error: String(error) }));
    if (body !== null) req.write(body);
    req.end();
  });
}

/** 有上限的条件等待（毫秒级真实时间；只等真实定时器）。 */
async function waitFor(predicate, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

/** 无 socket 的假 req 直驱 handler：lan:true 下必须按"非本机"fail-closed。 */
async function drive(handler, { url = "/", host, socket } = {}) {
  const req = {
    method: "GET",
    url,
    headers: { host },
    ...(socket !== undefined ? { socket } : {}),
  };
  const state = { statusCode: 200, headers: {}, body: "", ended: false };
  const res = {
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    writeHead(status) { state.statusCode = status; },
    end(c) { if (c !== undefined) state.body += c; state.ended = true; },
  };
  await handler(req, res);
  return state;
}

// =====================================================================
// 真本机免密（真实回环 socket）
// =====================================================================

test("LAN local: loopback socket + Host 127.0.0.1:<port> keeps the pass-free local path; the localhost entry still redirects", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const local = await rawRequest(port, "/health", { host: LOCAL_HOST_AT(port) });
  assert.equal(local.status, 200);
  assert.deepEqual(local.json, { status: "ok", nonce: s.nonce }, "/health answers the instance nonce");
  const overview = await rawRequest(port, "/api/overview", { host: LOCAL_HOST_AT(port) });
  assert.equal(overview.status, 200, "the local machine reads without any credential");
  const page = await rawRequest(port, "/v2/", { host: LOCAL_HOST_AT(port), headers: { "sec-fetch-site": "none" } });
  assert.equal(page.status, 200);
  const redirect = await rawRequest(port, "/", { host: LOCAL_HOST_AT(port) });
  assert.deepEqual([redirect.status, redirect.headers.location], [302, "/v2/"]);
  const typed = await rawRequest(port, "/v2/", { host: `localhost:${port}`, headers: { "sec-fetch-site": "none" } });
  assert.deepEqual([typed.status, typed.headers.location], [302, `http://127.0.0.1:${port}/v2/`], "the localhost entry goes to the one real address");
  const notEntry = await rawRequest(port, "/api/overview", { host: `localhost:${port}` });
  assert.equal(notEntry.status, 401, "localhost as a Host on a data route is not a page entry: 401");
});

// =====================================================================
// socket 级真本机核验（假 req 直驱：缺 socket / 缺地址 / 非回环一律 fail-closed）
// =====================================================================

test("LAN socket truth: a correct 127.0.0.1 Host with NO socket (or a non-loopback address) is non-local fail-closed; ::ffff:-mapped loopback passes", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const handler = s.handler;
  // 假 req 没有 socket：lan:true 下缺 socket = 非本机（伪造 Host 的请求根本到不了数据）。
  const noSocket = await drive(handler, { url: "/api/overview", host: LOCAL_HOST_AT(port) });
  assert.equal(noSocket.statusCode, 401, "missing socket fail-closed");
  const noRemote = await drive(handler, { url: "/api/overview", host: LOCAL_HOST_AT(port), socket: {} });
  assert.equal(noRemote.statusCode, 401, "missing addresses fail-closed");
  const remoteForeign = await drive(handler, {
    url: "/api/overview", host: LOCAL_HOST_AT(port),
    socket: { remoteAddress: "192.168.50.9", localAddress: "127.0.0.1" },
  });
  assert.equal(remoteForeign.statusCode, 401, "a non-loopback remoteAddress is non-local");
  const localForeign = await drive(handler, {
    url: "/api/overview", host: LOCAL_HOST_AT(port),
    socket: { remoteAddress: "127.0.0.1", localAddress: LAN_IP },
  });
  assert.equal(localForeign.statusCode, 401, "a non-loopback localAddress is non-local too");
  const mapped = await drive(handler, {
    url: "/api/overview", host: LOCAL_HOST_AT(port),
    socket: { remoteAddress: "::ffff:127.0.0.1", localAddress: "::ffff:127.0.0.1" },
  });
  assert.notEqual(mapped.statusCode, 401, "IPv4-mapped IPv6 loopback is normalized and passes");
  // 真本机的 /health 也一样：缺 socket 的 /health 在 lan:true 下 401（本机免密路径的守卫同口径）。
  const healthNoSocket = await drive(handler, { url: "/health", host: LOCAL_HOST_AT(port) });
  assert.equal(healthNoSocket.statusCode, 401);
});

// =====================================================================
// 局域网 Host 白名单（真实 socket + 注入 fake 网卡表）
// =====================================================================

test("LAN whitelist: <lan-ip>:<port> passes for static pages and redirects; every API route needs the session cookie; domains, wrong ports and unknown IPs are 401", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const page = await rawRequest(port, "/v2/", { host: lanHost, headers: { "sec-fetch-site": "none" } });
  assert.equal(page.status, 200, "the static page is served over the LAN host");
  const asset = await rawRequest(port, "/v2/app.js", { host: lanHost });
  assert.equal(asset.status, 200, "static assets are served over the LAN host");
  const legacy = await rawRequest(port, "/", { host: lanHost });
  assert.deepEqual([legacy.status, legacy.headers.location], [302, "/v2/"], "the legacy entry redirects over the LAN host too");
  const api = await rawRequest(port, "/api/overview", { host: lanHost, headers: { "sec-fetch-site": "same-origin" } });
  assert.equal(api.status, 401, "a LAN data route without a session is the fixed 401");
  assert.deepEqual(api.json, { error: "unauthorized" });
  for (const [label, host] of [
    ["a domain (DNS rebinding)", `attacker.example:${port}`],
    ["the LAN ip on another port", `${LAN_IP}:1`],
    ["an ip that is not on any interface", `10.99.99.99:${port}`],
    ["a bare hostname", `dashboard.local:${port}`],
  ]) {
    const refused = await rawRequest(port, "/v2/", { host, headers: { "sec-fetch-site": "none" } });
    assert.equal(refused.status, 401, `${label} → 401`);
  }
  const health = await rawRequest(port, "/health", { host: lanHost });
  assert.equal(health.status, 401, "/health is local-only under LAN mode");
  const lanInfo = await rawRequest(port, "/api/lan", { host: lanHost });
  assert.equal(lanInfo.status, 401, "/api/lan never answers a non-local request (no passcode, no ticket)");
});

test("LAN whitelist: the virtual /v2/qr.js asset is served over the LAN host with the shared encoder bytes (二维码批)", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const asset = await rawRequest(port, "/v2/qr.js", { host: lanHost });
  assert.equal(asset.status, 200, "/v2/qr.js is a static asset like any other");
  assert.equal(asset.headers["content-type"], "text/javascript; charset=utf-8");
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const platform = readFileSync(fileURLToPath(new URL("../../src/platform/qr.js", import.meta.url)), "utf8");
  assert.equal(asset.body, platform, "the LAN host gets the same single-source encoder bytes");
});

// =====================================================================
// /api/lan 的两种形状 + 票据（真实 socket）
// =====================================================================

test("/api/lan: the local answer carries {enabled,bindHost,lanHost,port,candidates,passcode,ticket,expiresAt}; a fresh ticket every call; lan:false answers the disabled shape", async (t) => {
  const CLOCK = 1_700_000_000_000;
  const s = makeLanServer({ nowFn: () => CLOCK });
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const first = await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) });
  assert.equal(first.status, 200);
  const info = first.json;
  assert.deepEqual(Object.keys(info).sort(), ["bindHost", "candidates", "enabled", "expiresAt", "lanHost", "passcode", "port", "ticket"]);
  assert.deepEqual(
    { enabled: info.enabled, bindHost: info.bindHost, lanHost: info.lanHost, port: info.port },
    { enabled: true, bindHost: "0.0.0.0", lanHost: LAN_IP, port },
  );
  assert.deepEqual(info.candidates, [{ address: LAN_IP, iface: "Wi-Fi", kind: "physical" }], "candidates carry {address, iface, kind}");
  assert.match(info.passcode, /^[23456789abcdefghjkmnpqrstuvwxyz]{4}-[23456789abcdefghjkmnpqrstuvwxyz]{4}$/, "the passcode is the xxxx-xxxx Crockford form");
  assert.match(info.ticket, /^[0-9a-f]{32}$/, "the ticket is a 128-bit hex token");
  assert.equal(info.expiresAt, CLOCK + 600_000, "10-minute TTL");
  const second = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  assert.notEqual(second.ticket, info.ticket, "every /api/lan call issues a FRESH one-shot ticket");

  const localOnly = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, port: 0,
    createReadModelFn: stubReadModel, createWorkerStreamsFn: stubStreams,
  });
  t.after(() => localOnly.close());
  await localOnly.listen();
  const lport = localOnly.address().port;
  const disabled = await rawRequest(lport, "/api/lan", { host: `127.0.0.1:${lport}` });
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.json, { enabled: false, bindHost: "127.0.0.1", lanHost: null, port: lport, candidates: [] },
    "lan:false stays the loopback-only shape (and never has a passcode to leak)");
});

// =====================================================================
// POST /api/auth 的完整合同（真实 socket；每个关注点独立实例防限流串味）
// =====================================================================

test("POST /api/auth: the closed JSON contract — shape, size, content-type, fetch metadata, GET 405", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  const post = (body, headers = {}) => rawRequest(port, "/api/auth", { host: lanHost, method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  assert.deepEqual((await post("not json")).json, { error: "bad_request" }, "non-JSON is the fixed 400");
  assert.deepEqual((await post("x".repeat(300))).json, { error: "bad_request" }, ">256 bytes is the fixed 400");
  assert.deepEqual((await post('{"passcode":"x","ticket":"y"}')).json, { error: "bad_request" }, "two keys at once are the fixed 400");
  assert.deepEqual((await post('{"passcode":"x","extra":1}')).json, { error: "bad_request" }, "an extra key is the fixed 400");
  assert.deepEqual((await post('{"user":"x"}')).json, { error: "bad_request" }, "a foreign key is the fixed 400");
  assert.deepEqual((await post('{"passcode":42}')).json, { error: "bad_request" }, "a non-string value is the fixed 400");
  assert.deepEqual((await post('[]')).json, { error: "bad_request" }, "a non-object body is the fixed 400");
  assert.deepEqual(
    (await post(JSON.stringify({ passcode: "x" }), { "content-type": "text/plain" })).json,
    { error: "bad_request" },
    "a non-JSON content-type is the fixed 400",
  );
  const charsetOk = await post(JSON.stringify({ passcode: info.passcode }), { "content-type": "application/json; charset=utf-8" });
  assert.equal(charsetOk.status, 200, "charset=utf-8 is accepted");
  assert.deepEqual((await rawRequest(port, "/api/auth", { host: lanHost })).json, { error: "method_not_allowed" }, "GET /api/auth is 405");
  const get405 = await rawRequest(port, "/api/auth", { host: lanHost });
  assert.equal(get405.allow, "POST", "GET /api/auth advertises Allow: POST");
  const postElsewhere = await rawRequest(port, "/api/overview", { host: lanHost, method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.deepEqual([postElsewhere.status, postElsewhere.allow], [405, "GET"], "every other path stays GET-only");
  // cross-site 的表单/脚本：Sec-Fetch-Site 存在时必须 same-origin。
  assert.equal((await post(JSON.stringify({ passcode: info.passcode }), { "sec-fetch-site": "cross-site" })).status, 401, "cross-site auth is refused");
  // 缺 Sec-Fetch-Site 的直连客户端（curl 一类）放行——门在口令本身。
  const bare = await post(JSON.stringify({ passcode: info.passcode }));
  assert.equal(bare.status, 200);
});

test("POST /api/auth: passcode matching ignores case/spaces/dashes; the session cookie carries exactly HttpOnly + SameSite=Strict + Path=/ + Max-Age=43200 (never Secure, never Domain)", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  const post = (passcodeValue) => rawRequest(port, "/api/auth", {
    host: lanHost, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode: passcodeValue }),
  });
  assert.equal((await post(info.passcode.toUpperCase())).status, 200, "case-insensitive");
  assert.equal((await post(info.passcode.replaceAll("-", " "))).status, 200, "spaces are stripped");
  assert.equal((await post(info.passcode.replaceAll("-", ""))).status, 200, "the dash is optional");
  const ok = await post(info.passcode);
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.json, { ok: true });
  const cookie = ok.setCookie;
  assert.match(cookie, /^wao_dash_sid=[0-9a-f]{64}; /, "the cookie name and a 256-bit token");
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Strict/i);
  assert.match(cookie, /Path=\/(;|$)/i);
  assert.match(cookie, /Max-Age=43200(;|$)/i);
  assert.doesNotMatch(cookie, /secure/i, "NO Secure attribute (plain-HTTP LAN)");
  assert.doesNotMatch(cookie, /domain=/i, "NO Domain attribute");
  // 会话可用：局域网数据路由带上 Cookie 就是 200。
  const withCookie = await rawRequest(port, "/api/overview", { host: lanHost, headers: { "sec-fetch-site": "same-origin", cookie: cookie.split(";")[0] } });
  assert.equal(withCookie.status, 200, "the session unlocks the LAN data routes");
  const wrong = await post("zzzz-zzzz");
  assert.deepEqual([wrong.status, wrong.json], [401, { error: "unauthorized" }], "a wrong passcode is the unified 401 (no reason leakage)");
});

test("POST /api/auth: the one-shot ticket is consumed on success, a replay is 401, and the 10-minute TTL holds", async (t) => {
  let clock = 1_700_000_000_000;
  const s = makeLanServer({ nowFn: () => clock });
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const authPost = (payload) => rawRequest(port, "/api/auth", {
    host: lanHost, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const { ticket } = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  assert.equal((await authPost({ ticket })).status, 200, "a fresh ticket opens a session");
  assert.equal((await authPost({ ticket })).status, 401, "the SAME ticket never opens a second session (replay refused)");
  assert.equal((await authPost({ ticket: "a".repeat(32) })).status, 401, "an unknown token is 401");
  assert.equal((await authPost({ ticket: "short" })).status, 401, "a bad token shape is 401 (never a lookup exception)");
  const { ticket: live } = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  clock += 600_001; // 刚过 10 分钟 TTL
  assert.equal((await authPost({ ticket: live })).status, 401, "an expired ticket is 401");
  // TTL 边界内仍然有效：签发于 clock-1 的票据在 +600_000-1 时点仍可用。
  clock = 2_000_000_000_000;
  const { ticket: edge } = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  clock += 600_000 - 1;
  assert.equal((await authPost({ ticket: edge })).status, 200, "a ticket at the last ms of its TTL still works");
});

test("POST /api/auth: per-IP rate limit — the 5th failure locks the window with Retry-After, everything (even the right passcode) is 429, success clears", async (t) => {
  let clock = 1_700_000_000_000;
  const s = makeLanServer({ nowFn: () => clock });
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  const post = (payload) => rawRequest(port, "/api/auth", {
    host: lanHost, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  assert.equal((await post({ passcode: "aaaa-aaaa" })).status, 401);
  assert.equal((await post({ passcode: "bbbb-bbbb" })).status, 401);
  assert.equal((await post({ passcode: "cccc-cccc" })).status, 401);
  assert.equal((await post({ passcode: "dddd-dddd" })).status, 401);
  assert.equal((await post({ passcode: "eeee-eeee" })).status, 401, "the 5th failure lands");
  const limited = await post({ passcode: "ffff-ffff" });
  assert.equal(limited.status, 429, "the 6th attempt is limited");
  assert.deepEqual(limited.json, { error: "too_many_requests" });
  assert.match(limited.headers["retry-after"] ?? "", /^\d+$/, "Retry-After is a seconds number");
  const rightWhileLimited = await post({ passcode: info.passcode });
  assert.equal(rightWhileLimited.status, 429, "even the right passcode waits out the window");
  clock += 60_001; // 窗口已过
  const recovered = await post({ passcode: info.passcode });
  assert.equal(recovered.status, 200, "after the window the right passcode opens a session again");
});

// =====================================================================
// 重启 = 全部凭据失效（纯内存纪律；新实例 = 新进程内存）
// =====================================================================

test("RESTART: a session cookie (and the old passcode's sessions) from the previous process memory never works on the new instance", async (t) => {
  const random = deterministicRandom(); // 两个实例共用一条确定性随机流：代数推进，口令必然不同
  const s = makeLanServer({ randomBytesFn: random });
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  const auth = await rawRequest(port, "/api/auth", {
    host: lanHost, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode: info.passcode }),
  });
  assert.equal(auth.status, 200);
  const cookie = auth.setCookie.split("\n")[0].split(";")[0];
  await s.close();

  // “重启”：一个全新实例（新内存、随机流的下一段）。旧 Cookie 必须失效。
  const fresh = makeLanServer({ randomBytesFn: random });
  t.after(() => fresh.close());
  await fresh.listen();
  const fport = fresh.address().port;
  const flanHost = LAN_HOST_AT(fport);
  const stale = await rawRequest(fport, "/api/overview", { host: flanHost, headers: { "sec-fetch-site": "same-origin", cookie } });
  assert.equal(stale.status, 401, "the previous instance's session is gone (in-memory credentials only)");
  const freshInfo = JSON.parse((await rawRequest(fport, "/api/lan", { host: LOCAL_HOST_AT(fport) })).body);
  assert.notEqual(freshInfo.passcode, info.passcode, "a restart refreshes the passcode (deterministic counter source makes this exact)");
  assert.equal((await rawRequest(fport, "/api/auth", {
    host: flanHost, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ticket: info.ticket }),
  })).status, 401, "the previous instance's ticket is gone too");
});

// =====================================================================
// 局域网 SSE：建流时核对 Cookie；会话过期后周期复核掐断
// =====================================================================

test("LAN SSE: a data-route gate refuses a cookie-less stream, a valid cookie opens it, and the periodic re-check cuts it when the session expires", async (t) => {
  let clock = 1_700_000_000_000;
  let opened = null;
  // 真 SSE 的替身：写出 200 头与一帧注释，不结束（连接保持打开，复核掐断时客户端才断）。
  const streams = {
    full: () => false,
    open: async (input) => {
      opened = input;
      input.res.writeHead(200, { "content-type": "text/event-stream" });
      input.res.write(":hello\n\n");
      return { ok: true };
    },
    closeAll: () => {},
  };
  const withRun = withRunModel();
  const published = makeLanServer({ nowFn: () => clock, streams: () => streams, readModel: () => withRun });
  t.after(() => published.close());
  await published.listen();
  const pport = published.address().port;
  const planHost = LAN_HOST_AT(pport);
  assert.equal(await published.refreshNow(), "ready", "the stub publication round ran");

  const noCookie = await rawRequest(pport, "/api/worker/stream?runId=run_x", { host: planHost });
  assert.equal(noCookie.status, 401, "a LAN stream without a session is the fixed 401");
  const info = JSON.parse((await rawRequest(pport, "/api/lan", { host: LOCAL_HOST_AT(pport) })).body);
  const auth = await rawRequest(pport, "/api/auth", {
    host: planHost, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode: info.passcode }),
  });
  const cookie = auth.setCookie.split("\n")[0].split(";")[0];
  const ok = await rawRequest(pport, "/api/worker/stream?runId=run_x", { host: planHost, headers: { cookie }, headOnly: true });
  assert.equal(ok.status, 200, "a valid session opens the stream");
  assert.notEqual(opened, null, "the hub really opened");
  // 会话过期：拨过 12 小时 TTL，周期复核（真实 5 秒间隔）应当把这条流掐断。
  clock += 43_200_001;
  const destroyed = await waitFor(() => opened?.res?.destroyed === true, 8000);
  assert.equal(destroyed, true, "the periodic re-check cut the expired session's stream");
});

// =====================================================================
// 跨平台 0.0.0.0 端口归属探针（真实监听 + 真实系统查询）
// =====================================================================

test("port probe: a real 0.0.0.0 listener is owned by this pid under bindHost 0.0.0.0 (and NOT under the loopback wildcard query); a loopback listener answers 127.0.0.1; an invalid bindHost is null", async (t) => {
  const wildcard = createServer();
  await new Promise((resolve) => wildcard.listen(0, "0.0.0.0", resolve));
  const loopback = createServer();
  await new Promise((resolve) => loopback.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => wildcard.close(resolve)));
  t.after(() => new Promise((resolve) => loopback.close(resolve)));
  const wport = wildcard.address().port;
  const lport = loopback.address().port;

  const asWildcard = await listenerPidsOfPort(wport, { bindHost: "0.0.0.0" });
  assert.notEqual(asWildcard, null, "the wildcard probe itself succeeded on this platform");
  assert.ok(asWildcard.includes(process.pid), `the 0.0.0.0 listener is found with bindHost 0.0.0.0 (got ${asWildcard})`);
  assert.equal((await listenerPidsOfPort(wport, { bindHost: "127.0.0.1" })).includes(process.pid), false,
    "the wildcard listener is NOT the loopback binding");
  const asLoopback = await listenerPidsOfPort(lport, { bindHost: "127.0.0.1" });
  assert.ok(asLoopback.includes(process.pid), "the loopback listener is found with bindHost 127.0.0.1");
  // 回环监听在“通配”口径下的跨平台口径已统一：正常退出且解析到了有效段而零命中 →
  // []（确定无人在此口径监听）；仅报错/输出为空才 null。三个平台都一样。
  const loopbackAsWildcard = await listenerPidsOfPort(lport, { bindHost: "0.0.0.0" });
  assert.deepEqual(loopbackAsWildcard, [], "the loopback listener is NOT a wildcard owner on any platform");
  // 非法 bindHost：一律 null；缺省与显式 127.0.0.1 走同一条命令（注入缝核对，不真起子进程）。
  assert.equal(await listenerPidsOfPort(1, { bindHost: "192.168.1.1" }), null);
  const seen = [];
  const execFileFn = (cmd, args, opts, done) => { seen.push(args.join(" ")); done(null, "wao-port:\n"); };
  await listenerPidsOfPort(8081, { platform: "win32", execFileFn });
  await listenerPidsOfPort(8081, { platform: "win32", execFileFn, bindHost: undefined });
  assert.equal(seen[0], seen[1], "the default bindHost is the same binding as an explicit 127.0.0.1");
  assert.match(seen[0], /-LocalAddress 127\.0\.0\.1/, "…and that binding is 127.0.0.1");
  await listenerPidsOfPort(8081, { platform: "win32", execFileFn, bindHost: "0.0.0.0" });
  assert.match(seen[2], /-LocalAddress 0\.0\.0\.0/, "the wildcard binding travels to the probe");
});

// =====================================================================
// 审计返工回归：真实非回环局域网连接（假 socket 直驱 handler）的完整流程
// =====================================================================

/** 无 socket 语义的假 res（含 destroyed/writableEnded/once——SSE 用）。 */
const makeFakeRes = () => {
  const state = { status: 200, headers: {}, body: "", ended: false, destroyed: false, writableEnded: false, listeners: {} };
  return {
    state,
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    writeHead(st, h) { state.status = st; for (const [k, v] of Object.entries(h ?? {})) state.headers[String(k).toLowerCase()] = v; },
    write(c) { state.body += String(c); },
    end(c) { if (c !== undefined) state.body += String(c); state.ended = true; state.writableEnded = true; },
    destroy() { state.destroyed = true; },
    get destroyed() { return state.destroyed; },
    once(ev, cb) { (state.listeners[ev] ??= []).push(cb); },
  };
};

/** 假 req（data/end/aborted/close/error 事件可手工喂；POST 走它）。 */
const makeFakeReq = ({ url, host, socket, method = "GET", headers = {}, body = null }) => {
  const listeners = {};
  const req = {
    method, url, headers: { host, ...headers }, socket,
    on(ev, cb) { (listeners[ev] ??= []).push(cb); },
    off(ev, cb) { listeners[ev] = (listeners[ev] ?? []).filter((f) => f !== cb); },
    resume() {},
    __feed() {
      if (body !== null) for (const cb of listeners.data ?? []) cb(Buffer.from(body));
      for (const cb of listeners.end ?? []) cb();
    },
  };
  return req;
};

const driveHandler = async (server, req) => {
  const res = makeFakeRes();
  const p = server.handler(req, res);
  req.__feed();
  await p;
  return res.state;
};

test("LAN client flow: a REAL non-loopback socket gets the full whitelist path — page 200, API 401 → auth 200 (no Secure) → API+SEE 200; spoofed local Hosts and a leading-zero port are all 401", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const lanHost = LAN_HOST_AT(port);
  const nonLoop = { remoteAddress: "192.168.50.9", localAddress: "192.168.50.23" };
  const get = (url, host, headers = {}) => driveHandler(s, makeFakeReq({ url, host, socket: nonLoop, headers }));

  assert.equal((await get("/v2/", lanHost)).status, 200, "the static page is served to a real LAN client");
  assert.equal((await get("/api/overview", lanHost, { "sec-fetch-site": "same-origin" })).status, 401, "API without a session is 401");
  // 用真 socket 取口令（本机路径），再以非回环 socket 过认证。
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  const auth = await driveHandler(s, makeFakeReq({
    url: "/api/auth", host: lanHost, method: "POST", socket: nonLoop,
    headers: { "content-type": "application/json" }, body: JSON.stringify({ passcode: info.passcode.toUpperCase() }),
  }));
  assert.equal(auth.status, 200, "the passcode opens a session for a real LAN client");
  assert.doesNotMatch(auth.headers["set-cookie"] ?? "", /secure/i, "NO Secure attribute");
  const cookie = (auth.headers["set-cookie"] ?? "").split(";")[0];
  assert.equal((await get("/api/overview", lanHost, { "sec-fetch-site": "same-origin", cookie })).status, 200, "the session unlocks the data routes");
  const sse = await driveHandler(s, makeFakeReq({ url: `/api/worker/stream?runId=run_x`, host: lanHost, socket: nonLoop, headers: { cookie } }));
  assert.equal(sse.status, 404, "the SSE gate passes the cookie (the 404 here is the route's own 'run not published', NOT the 401 gate)");
  assert.notEqual((await get("/api/overview", `127.0.0.1:${port}`, { "sec-fetch-site": "same-origin", cookie })).status, 200,
    "a spoofed 127.0.0.1 Host from a non-loopback socket never gets the local pass-free path");
  assert.equal((await get("/v2/", `127.0.0.1:${port}`)).status, 401, "spoofed Host 127.0.0.1:<port> → 401");
  assert.equal((await get("/v2/", `localhost:${port}`)).status, 401, "spoofed Host localhost:<port> → 401");
  assert.equal((await get("/v2/", `${LAN_IP}:0${port}`)).status, 401, "a leading-zero port spelling is NOT the effective port → 401");
  assert.equal((await get("/api/overview", lanHost, { "sec-fetch-site": "same-origin", cookie: `${cookie}; wao_dash_sid=${"f".repeat(64)}` })).status, 401,
    "a duplicated wao_dash_sid cookie is fail-closed 401");
  for (const bad of ["//api/auth", "/v2/../api/auth"]) {
    const refused = await driveHandler(s, makeFakeReq({
      url: bad, host: lanHost, method: "POST", socket: nonLoop,
      headers: { "content-type": "application/json" }, body: JSON.stringify({ passcode: info.passcode }),
    }));
    assert.notEqual(refused.status, 200, `${bad} never reaches the auth entry`);
    assert.equal(refused.headers["set-cookie"], undefined, `${bad} never hands out a cookie`);
  }
});

test("POST /api/auth: a chunked body that crosses 256B WITHOUT closing the write end still answers 400 immediately (no slow-loris hang)", async (t) => {
  const s = makeLanServer();
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const started = Date.now();
  const response = await new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: "/api/auth", method: "POST", headers: { host: LAN_HOST_AT(port), "content-type": "application/json" } },
      (res) => {
        let data = "";
        res.on("data", (c) => { data += c; });
        res.on("end", () => resolve({ status: res.statusCode, body: data }));
      },
    );
    req.setTimeout(8000, () => req.destroy(Object.assign(new Error("client timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (e) => resolve({ status: 0, error: String(e) }));
    req.write("x".repeat(257)); // 超限即拒；写端不关闭——服务器绝不等 end
  });
  assert.equal(response.status, 400, `the over-limit body is refused at once (got ${JSON.stringify(response)})`);
  assert.ok(Date.now() - started < 5000, "no hanging wait for the write end");
});

test("NIC churn: the whitelist snapshot refreshes by the 5s TTL — after the interfaces change and the clock passes 5s, the old IP is 401, the new IP passes and /api/lan answers the new lanHost", async (t) => {
  let clock = 1_700_000_000_000;
  const ifaces = { "Wi-Fi": [{ family: "IPv4", internal: false, address: "192.168.50.23" }] };
  const s = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, lan: true, port: 0,
    networkInterfacesFn: () => ifaces,
    createReadModelFn: stubReadModel, createWorkerStreamsFn: stubStreams,
    nowFn: () => clock,
  });
  t.after(() => s.close());
  await s.listen();
  const port = s.address().port;
  const local = LOCAL_HOST_AT(port);
  assert.equal((await rawRequest(port, "/v2/", { host: "192.168.50.23:" + port })).status, 200, "the first NIC is whitelisted");
  // 换网：旧 IP 消失、新 IP 上线；拨过 5 秒 TTL。
  ifaces["Wi-Fi"] = [{ family: "IPv4", internal: false, address: "10.21.7.44" }];
  assert.equal((await rawRequest(port, "/v2/", { host: "192.168.50.23:" + port })).status, 200, "within the TTL the old answer stands");
  clock += 5_001;
  assert.equal((await rawRequest(port, "/v2/", { host: "192.168.50.23:" + port })).status, 401, "after the TTL the stale IP is out of the whitelist");
  assert.equal((await rawRequest(port, "/v2/", { host: "10.21.7.44:" + port })).status, 200, "the new IP is whitelisted");
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: local })).body);
  assert.equal(info.lanHost, "10.21.7.44", "/api/lan answers the NEW address");
});

test("LAN SSE: a tracked stream is cut by server.close() (no reaper wait needed)", async (t) => {
  let clock = 1_700_000_000_000;
  let opened = null;
  const streams = {
    full: () => false,
    open: async (input) => {
      opened = input;
      input.res.writeHead(200, { "content-type": "text/event-stream" });
      input.res.write(":hello\n\n");
      return { ok: true };
    },
    closeAll: () => {},
  };
  const withRun = withRunModel();
  const s = makeLanServer({ nowFn: () => clock, streams: () => streams, readModel: () => withRun });
  await s.listen();
  const port = s.address().port;
  assert.equal(await s.refreshNow(), "ready", "publish run_x so the stream route can open");
  const info = JSON.parse((await rawRequest(port, "/api/lan", { host: LOCAL_HOST_AT(port) })).body);
  const auth = await rawRequest(port, "/api/auth", {
    host: LAN_HOST_AT(port), method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ passcode: info.passcode }),
  });
  const cookie = auth.setCookie.split("\n")[0].split(";")[0];
  const fakeRes = makeFakeRes();
  const req = makeFakeReq({ url: "/api/worker/stream?runId=run_x", host: LAN_HOST_AT(port), socket: { remoteAddress: "192.168.50.9", localAddress: "192.168.50.23" }, headers: { cookie } });
  const done = s.handler(req, fakeRes);
  req.__feed();
  await done;
  assert.notEqual(opened, null, "the stream opened");
  assert.equal(fakeRes.state.destroyed, false, "still alive before close");
  await s.close();
  assert.equal(fakeRes.state.destroyed, true, "server.close() cut the tracked LAN stream");
});

// =====================================================================
// createLanAuth 容量纪律与随机源纪律（单元级直驱）
// =====================================================================

test("createLanAuth caps: 32 tickets / 64 sessions / 1024 limited IPs evict the OLDEST; sweep() prunes expired state", (t) => {
  let clock = 1_700_000_000_000;
  const auth = createLanAuth({ nowFn: () => clock });
  // 票据：签发 40 张 → 最早的 8 张被挤掉，最新的都还能消费。
  const tickets = Array.from({ length: LAN_TICKETS_MAX + 8 }, () => auth.issueTicket().ticket);
  assert.equal(auth.consumeTicket(tickets[0]), false, "the oldest ticket was evicted by the 32 cap");
  assert.equal(auth.consumeTicket(tickets[LAN_TICKETS_MAX + 7]), true, "the newest ticket survives");
  assert.equal(auth.consumeTicket(tickets[LAN_TICKETS_MAX + 7]), false, "and it is one-shot as always");
  // 会话：签发 100 个 → 最早的 36 个失效，最新的有效。
  const sessions = Array.from({ length: LAN_SESSIONS_MAX + 36 }, () => auth.issueSession().token);
  assert.equal(auth.validateSession(sessions[0]), false, "the oldest session was evicted by the 64 cap");
  assert.equal(auth.validateSession(sessions[LAN_SESSIONS_MAX + 35]), true, "the newest session survives");
  // 限流表：给第一个 IP 记满 5 次失败（限流中），再灌满 1024+ 个 IP（每个也记满 5 次）
  // → 表钉在上限，最旧的 IP 出表（解除限流）、最新记满 5 次的 IP 仍在窗口内。
  const ipOf = (i) => `10.${Math.floor(i / 256)}.${i % 256}.7`;
  for (let f = 0; f < LAN_RATE_MAX_FAILURES; f += 1) auth.registerFailure(ipOf(0));
  assert.equal(auth.isLimited(ipOf(0)), true, "5 failures lock the window");
  for (let i = 1; i <= LAN_RATE_IPS_MAX + 8; i += 1) {
    for (let f = 0; f < LAN_RATE_MAX_FAILURES; f += 1) auth.registerFailure(ipOf(i));
  }
  assert.equal(auth.isLimited(ipOf(0)), false, "the oldest IP was evicted by the 1024 cap (and with it the lock)");
  assert.equal(auth.isLimited(ipOf(LAN_RATE_IPS_MAX + 8)), true, "a recent IP with 5 failures is still limited");
  // sweep：过期票据/会话/限流窗口全部清掉。
  clock += LAN_TICKET_TTL_MS + LAN_SESSION_TTL_MS + LAN_RATE_WINDOW_MS + 1;
  auth.sweep();
  assert.deepEqual(auth.stats(), { tickets: 0, sessions: 0, limitedIps: 0 }, "sweep() prunes everything expired");
});

test("createLanAuth: a bad random source (constant 0xff) fails closed at the rejection-sampling cap — invalid random source, never a loop", () => {
  assert.throws(
    () => createLanAuth({ randomBytesFn: (n) => Buffer.alloc(n, 0xff) }),
    /invalid random source/,
    "0xff & 31 === 31 is rejected forever → the 256-draw cap throws",
  );
});

// =====================================================================
// defaultControlIo().lanInfo 对接真实 lan:true 服务（集成）
// =====================================================================

test("lanInfo integration: the REAL defaultControlIo().lanInfo(port) reads a REAL lan:true server — with a NIC and with an empty NIC (lanHost null)", async (t) => {
  const { defaultControlIo } = await import("../../src/application/dashboardControl.js");
  const io = defaultControlIo();
  // 有网卡：lanHost 是选址结果，passcode 是 8 位易读码。
  const withNic = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, lan: true, port: 0,
    networkInterfacesFn: () => ({ "Wi-Fi": [{ family: "IPv4", internal: false, address: "192.168.50.23" }] }),
    createReadModelFn: stubReadModel, createWorkerStreamsFn: stubStreams,
  });
  t.after(() => withNic.close());
  await withNic.listen();
  const withInfo = await io.lanInfo(withNic.address().port);
  assert.notEqual(withInfo, null);
  assert.deepEqual({ enabled: withInfo.enabled, lanHost: withInfo.lanHost }, { enabled: true, lanHost: "192.168.50.23" });
  assert.match(withInfo.passcode, /^[23456789abcdefghjkmnpqrstuvwxyz]{4}-[23456789abcdefghjkmnpqrstuvwxyz]{4}$/);
  assert.deepEqual(withInfo.candidates, [{ address: "192.168.50.23", iface: "Wi-Fi", kind: "physical" }]);
  // 空网卡：enabled 仍为 true，lanHost null，口令照发。
  const emptyNic = createOwnerDashboardServer({
    runDir: "/server/owned/runs", env: {}, lan: true, port: 0,
    networkInterfacesFn: () => ({}),
    createReadModelFn: stubReadModel, createWorkerStreamsFn: stubStreams,
  });
  t.after(() => emptyNic.close());
  await emptyNic.listen();
  const emptyInfo = await io.lanInfo(emptyNic.address().port);
  assert.notEqual(emptyInfo, null, "an empty NIC is still a served LAN instance");
  assert.deepEqual({ enabled: emptyInfo.enabled, lanHost: emptyInfo.lanHost }, { enabled: true, lanHost: null });
  assert.match(emptyInfo.passcode, /^[23456789abcdefghjkmnpqrstuvwxyz]{4}-[23456789abcdefghjkmnpqrstuvwxyz]{4}$/);
});
