// test/m12-7-runDispatchContinuable.test.js
//
// M12-7 / 第 165 批（TD-394）：带交付的后台派发建立续谱根。
//
// 续谱根由决定 0133 的自动规则建立（不再有 `continuable` 开关）：dispatch 以
// `run_lineage` / `turn:first` 建立谱系首轮，日后 `run_continue` 才能续同一
// provider 会话。These tests pin:
//   - the first-turn routing envelope on the runner argv (run_lineage / turn:first
//     / the deterministic opaque uuid) + the bounded run.session_reuse audit fact;
//   - 自动关闭（后端不支持、非交付）＝普通派发（NO lineage routing、NO
//     session_reuse event），派发照常；
//   - 在途纠偏通道由后端能力推导（kimi-web 有、zcode 没有）；
//   - a busy lineage slot turns the lineage off without failing the dispatch.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { dispatchRun as dispatchRunService } from "../../src/application/runDispatch.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

// 第 266 批：执行链接**注册表句柄**（入口合成一次往下传；服务不再读盘）。测试入口=
// 本包装器：把"盘上路径"用同一个合成器换成句柄，调用形状与断言不变（车道表取本安装
// 表——与改前"缺省读本安装 config/lanes.json"同一份）。
const dispatchRun = (input) => dispatchRunService(
  input.registryPath && !input.registry
    ? { ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) }
    : input,
);
import { readTranscript, findLatest, findState } from "../../src/transcript.js";
import { deriveLineageOpaqueUuid } from "../../src/application/sessionReuse.js";

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-m127-dct-repo-"));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
}
function makeRegistry(dir, agents) {
  const p = join(dir, "agents.json");
  writeFileSync(p, JSON.stringify({ agents }), "utf8");
  return p;
}
function makeFakeSpawn() {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {} }; };
  return { fakeSpawn, calls };
}
function argVal(calls, flag) {
  const a = calls[0].args;
  const i = a.indexOf(flag);
  return i >= 0 ? a[i + 1] : undefined;
}
const DELIVERY = { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] };

test("M12-7-DCT-01: a capable delivery dispatch establishes the lineage first turn automatically (argv envelope + audit fact)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-dct01-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_hq",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-dct",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.ok(r.runId && r.runId.startsWith("run_"), "runId generated");

    // Runner argv carries the lineage first-turn routing envelope.
    const routing = JSON.parse(argVal(calls, "--session-reuse-json"));
    assert.equal(routing.mode, "run_lineage");
    assert.equal(routing.turn, "first");
    assert.match(routing.opaqueUuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    // The opaque uuid is the deterministic lineage key (canonical workspace +
    // agent + ROOT runId + the lane fingerprint and role sha frozen by THIS
    // dispatch) — verifiable from the frozen reuse material alone; no Lead
    // session is part of it.
    const material = JSON.parse(argVal(calls, "--reuse-material-json"));
    assert.equal(
      routing.opaqueUuid,
      deriveLineageOpaqueUuid({
        workspace: repo, agentId: "coder_hq", rootRunId: r.runId, ...material,
      }),
      "opaque uuid is the deterministic lineage key",
    );
    // Delivery-only lineage root: argv ships the delivery + isolates.
    assert.ok(calls[0].args.includes("--isolate"));
    assert.ok(argVal(calls, "--delivery-json"));

    // Bounded audit fact: run_lineage / turn:first / rootRunId (WAO runId only —
    // never the opaque uuid, Lead id, or workspace).
    const events = await readTranscript(resolveTranscriptPath(dir, r.runId));
    const reuseEvt = findLatest(events, "run.session_reuse");
    assert.equal(reuseEvt.mode, "run_lineage");
    assert.equal(reuseEvt.turn, "first");
    assert.equal(reuseEvt.rootRunId, r.runId);
    assert.equal(findState(events), "pending");
    // The opaque uuid must NOT be persisted in the transcript (routing-only).
    assert.ok(!JSON.stringify(events).includes(routing.opaqueUuid), "opaque uuid never persisted in transcript");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-DCT-02b 自动: continuable omitted + capable backend + bound cwd = lineage root (decision 0133 auto default)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-dct02b-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_hq",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      // continuable intentionally omitted (auto).
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.equal(r.continuable, true);
    assert.equal(JSON.parse(argVal(calls, "--session-reuse-json")).mode, "run_lineage");
    const events = await readTranscript(resolveTranscriptPath(dir, r.runId));
    assert.equal(findLatest(events, "run.session_reuse").rootRunId, r.runId);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-DCT-02: an incapable backend = ordinary delivery dispatch (auto off; no lineage routing, no session_reuse event)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-dct02-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_hq",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      backendFor: () => ({ supportsSessionReuse: false }),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.equal(r.continuable, false);
    assert.equal(r.continuableOff, "backend_unsupported");
    // No lineage routing on the runner argv (ordinary delivery dispatch).
    assert.equal(argVal(calls, "--session-reuse-json"), undefined, "no session-reuse routing for ordinary dispatch");
    // No run.session_reuse audit fact.
    const events = await readTranscript(resolveTranscriptPath(dir, r.runId));
    assert.equal(findLatest(events, "run.session_reuse"), undefined);
    // Delivery dispatch still isolates + ships the delivery.
    assert.ok(calls[0].args.includes("--isolate"));
    assert.ok(argVal(calls, "--delivery-json"));
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-DCT-03: a non-delivery dispatch never roots a lineage, even with a capable backend (delivery-only, no error)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-dct03-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_hq",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      runDir: dir,
      cwd: repo,
      // NO delivery — a lineage is delivery-only, so the auto rule does not apply.
      leadSession: "lead-session-dct",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "ordinary non-delivery dispatch still succeeds");
    assert.equal(r.continuable, false);
    assert.equal("continuableOff" in r, false, "非交付派发不带 continuableOff");
    assert.equal(argVal(calls, "--session-reuse-json"), undefined);
    assert.equal(calls.length, 1, "runner forked normally");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("M12-7-DCT-04: an unsupported backend turns the lineage off without failing the delivery dispatch", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-dct04-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_hq",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_hq: { backend: "claude-code", cwd: repo } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-dct",
      backendFor: () => ({}),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true);
    assert.equal(r.continuable, false);
    assert.equal(r.continuableOff, "backend_unsupported");
    assert.equal(calls.length, 1, "delivery dispatch forked normally");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "no lineage slot claimed");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

// ── 2026-10-04 drift-fix legs (consult_20261004192559512mefa3k) ──────────────
// The gates above were only ever tested with FAKE backendFor injections — the
// REAL server-threaded resolver drifted (five-backend hand mirror missing
// kimi-web/zcode/deepseek-acp) and refused real seats whose backends DO
// declare the capability. These legs drive the gates with the REAL factory
// resolver so capability-declaration drift between factory and backends is
// exercised, and pin the typed error names (2026-10-04) the MCP boundary
// collapses to fixed reason-code texts.

import { backendFor as factoryBackendFor } from "../../src/backends/factory.js";

test("2026-10-04: kimi-web (REAL factory resolver) roots the lineage automatically — the drift refused exactly this", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-drift-kw-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_mm",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_mm: { backend: "kimi-web", cwd: repo, serveUrl: "http://127.0.0.1:1", tokenEnv: "WAO_TEST_TOKEN_KW", model: { id: "kimi-code/k3" } } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-drift",
      backendFor: factoryBackendFor,
        skipCredentialCheck: true,
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "kimi-web declares supportsSessionReuse=true — the gate must pass (the drift refused exactly this)");
    const events = await readTranscript(resolveTranscriptPath(dir, r.runId));
    const reuse = findLatest(events, "run.session_reuse");
    assert.ok(reuse, "lineage first-turn audit fact written");
    assert.equal(reuse.mode, "run_lineage");
    assert.equal(reuse.turn, "first");
    assert.ok(calls.length > 0, "runner forked");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("2026-10-04: a backend without session reuse → auto off (backend_unsupported), ordinary delivery dispatch, zero lineage side effects", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-drift-noreuse-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_low",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: repo } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-drift",
      backendFor: () => ({}),
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "能力不足只关闭谱系，不让普通派发失败");
    assert.equal(r.continuable, false);
    assert.equal(r.continuableOff, "backend_unsupported");
    assert.equal(calls.length, 1, "ordinary dispatch forked");
    const { existsSync } = await import("node:fs");
    assert.equal(existsSync(join(dir, ".lineage-reuse")), false, "no lineage slot claimed");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("2026-10-04 / 第 165 批: kimi-web's in-flight correction channel is derived from its capability (argv + first event)", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-drift-cor-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "coder_mm",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { coder_mm: { backend: "kimi-web", cwd: repo, serveUrl: "http://127.0.0.1:1", tokenEnv: "WAO_TEST_TOKEN_KW", model: { id: "kimi-code/k3" } } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-drift",
      backendFor: factoryBackendFor,
        skipCredentialCheck: true,
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "kimi-web declares supportsInFlightCorrection=true — the channel is derived");
    assert.ok(calls[0].args.includes("--correctable"), "runner told to open the in-flight channel");
    const events = await readTranscript(resolveTranscriptPath(dir, r.runId));
    assert.equal(findLatest(events, "run.background_submitted").correctable, true, "durable channel fact written before fork");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("2026-10-04 / 第 165 批: zcode (no in-flight correction) dispatches normally with no correction channel", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-drift-zc-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "zseat",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { zseat: { backend: "zcode", cwd: repo, binary: resolve("/inert/zcode.cjs"), model: { id: "bigmodel-api/GLM-5.3" } } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-drift",
      backendFor: factoryBackendFor,
      skipCredentialCheck: true,
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "zcode declares supportsInFlightCorrection=false — the run simply has no channel");
    assert.equal(r.continuable, true, "zcode still declares supportsSessionReuse — the lineage root is unaffected");
    assert.equal(calls[0].args.includes("--correctable"), false);
    const events = await readTranscript(resolveTranscriptPath(dir, r.runId));
    assert.equal(findLatest(events, "run.background_submitted").correctable, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("2026-10-04: zcode (REAL factory resolver) roots the lineage automatically — the drift's second silent victim", async () => {
  const repo = makeRepo();
  const dir = mkdtempSync(join(tmpdir(), "wao-m127-drift-zx-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const r = await dispatchRun({
      agentId: "zseat",
      prompt: "do the work",
      registryPath: makeRegistry(dir, { zseat: { backend: "zcode", cwd: repo, binary: resolve("/inert/zcode.cjs"), model: { id: "bigmodel-api/GLM-5.3" } } }),
      runDir: dir,
      cwd: repo,
      delivery: DELIVERY,
      leadSession: "lead-session-drift",
      backendFor: factoryBackendFor,
        skipCredentialCheck: true,
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, "zcode declares supportsSessionReuse=true — the gate must pass");
    assert.equal(r.continuable, true);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});
