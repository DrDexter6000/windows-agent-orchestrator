// test/mcpRunStatus.test.js
//
// M9-3B: MCP run_status tool — TDD tests.
//
// Proves that an MCP host can query the point-in-time status of a run via
// run_status, which calls the M9-3A getRunStatus() service and returns ONLY a
// safe machine subset (no raw event payloads, commands, paths, messages, errors).
// Covers: tool list, schema/annotations, exactly-once service call, server-owned
// runDir, safe output shape, strict input rejection, error redaction, terminal
// states, read-only no-side-effects, real stdio dispatch->status->failed flow.

import { test } from "node:test";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";

import { createWaoMcpServer } from "../../src/mcp/server.js";
// 第 310 批：run_status 成功回执末尾的"等 Lead 收口"提醒（真实工厂 + 注入候选）。
import { createLeadReminder } from "../../src/application/leadReminder.js";
// TD-153: 检查名闭集 SSOT —— wire fail-closed 兄弟用例的成员逐一透传数据源。
import { SCORECARD_CHECK_NAMES } from "../../src/scorecard.js";
// TD-168: run_status 输出键集合 SSOT（安全字段边界合同——缺键/多键都该红）。
import {
  RUN_STATUS_OUTPUT_KEYS,
  RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY,
} from "../fixtures/mcpWireKeySets.js";

// ===== Helpers =====

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const SHIM = join(REPO_ROOT, "scripts", "wao-node.cjs");
const STDIO_ENTRY = join(REPO_ROOT, "src", "mcp", "stdio.js");

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

function makeSummary(runDir, workers) {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "reliability-summary.json"), JSON.stringify({ workers }), "utf8");
  return runDir;
}

function writeTranscript(dir, runId, lines) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${runId}.jsonl`), lines, "utf8");
}

function ev(obj) {
  return JSON.stringify(obj) + "\n";
}

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function makeGitRepo(dir) {
  execSync('git init', { cwd: dir, stdio: 'pipe' });
  execSync('git config user.email test@test.com', { cwd: dir, stdio: 'pipe' });
  execSync('git config user.name Test', { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'README.md'), '# test\n', 'utf8');
  execSync('git add README.md', { cwd: dir, stdio: 'pipe' });
  execSync('git commit -m init', { cwd: dir, stdio: 'pipe' });
}

// TD-341（续修 5）：runner 缺席证明的拒绝桩——经 createWaoMcpServer 的
// runnerGoneDeps 注入缝传入（缺省是空对象=生产接线，读器用 settle 默认实现）。
// 非终态、
// 静默已满的夹具经它一律"证明不成立"，测试不起任何进程、advisory 走旧安静模板。
// 第 107 批：另注入 bootTimeFn（epoch 0 开机）——夹具 ts 久远而本测试不注入时钟，
// 不钉住的话真机"晚于夹具活动重启过"会把 leadAdvisory 换成重启关系变体模板，
// 下方锚定的模板断言随机翻红。钉 0 = 重启关系永不成立，wire 文本字节稳定。
const REFUSING_RUNNER_GONE_DEPS = {
  identifyFn: async () => ({ verdict: "gone", basis: "pid_exited" }),
  runnerScanFn: async () => ({ alive: true }),
  bootTimeFn: () => 0,
};

async function buildInMemoryClient(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

// A fixture run.event that contains sensitive content the MCP output must NOT leak.
function sensitiveFixture(runId) {
  return [
    ev({ type: "run.state_change", to: "pending", reason: "background_spawned", ts: "2026-07-14T00:00:00.000Z", runId, agentId: "w", seq: 1 }),
    ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-07-14T00:00:01.000Z", runId, agentId: "w", seq: 2 }),
    ev({ type: "run.event", kind: "command", command: `npm test --token sk-live-${"A".repeat(24)}`, ts: "2026-07-14T00:00:02.000Z", runId, agentId: "w", seq: 3 }),
    ev({ type: "run.event", kind: "tool_use", tool: "Bash", input: { command: "TOOL-INPUT-BODY-MUST-NOT-LEAK" }, ts: "2026-07-14T00:00:03.000Z", runId, agentId: "w", seq: 4 }),
    ev({ type: "run.event", kind: "file_written", path: "C:\\Users\\leak\\secret.txt", ts: "2026-07-14T00:00:04.000Z", runId, agentId: "w", seq: 5 }),
  ].join("");
}

// ===== Tests =====

// ---------------------------------------------------------------------
// M9-3B-01: tools/list has registry_list + run_dispatch + run_status.
// ---------------------------------------------------------------------

test("M9-3B-01: tools/list has registry_list + run_dispatch + run_status with correct schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m93b-01-"));
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      assert.ok(names.includes("run_status"), "run_status present");

      const rs = tools.tools.find((t) => t.name === "run_status");
      assert.ok(rs, "run_status present");
      assert.deepEqual(Object.keys(rs.inputSchema.properties ?? {}), ["runId", "expectedWorkspaceRoot"], "input is runId + optional per-call target (batch 119)");
      assert.equal(rs.inputSchema.additionalProperties, false, "input is strict");
      // Read-only annotations.
      assert.equal(rs.annotations.readOnlyHint, true, "readOnlyHint:true");
      assert.equal(rs.annotations.destructiveHint, false, "destructiveHint:false");
      assert.equal(rs.annotations.idempotentHint, true, "idempotentHint:true");
      assert.equal(rs.annotations.openWorldHint, false, "openWorldHint:false");
      assert.ok(rs.outputSchema, "output schema declared");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-3B-02: injected service called once, receives server-owned runDir.
// ---------------------------------------------------------------------

test("M9-3B-02: run_status calls service once with server-owned runDir", async () => {
  let callCount = 0;
  let captured = null;
  const fakeStatus = async (input) => {
    callCount += 1;
    captured = input;
    return {
      runId: input.runId, state: "running", terminal: false,
      last: null, lastActivityTs: null, secondsSinceActivity: null,
      lastActivityKind: null, lastActivitySummary: null,
      lastEventType: null, lastEventTs: null, lastActivityEventKind: null,
    };
  };

  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: fakeStatus,
  });
  const client = await buildInMemoryClient(server);
  try {
    await client.callTool({ name: "run_status", arguments: { runId: "run_abc" } });
    assert.equal(callCount, 1, "service called exactly once");
    assert.equal(captured.runDir, "/server/runs", "server-owned runDir");
    assert.equal(captured.runId, "run_abc");
    // TD-341（第 162a 批）：runnerGoneDeps 的开关改为"传了非 null 对象就进证明段"。
    // 默认接线（不注入 runnerGoneDeps）必须仍传对象——传了 undefined 证明会静默
    // 关掉。这里钉住默认对象确实抵达 status service。
    assert.ok(captured.runnerGoneDeps && typeof captured.runnerGoneDeps === "object",
      "默认接线的 runnerGoneDeps 是非 null 对象（证明段不会静默关掉）");
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// M9-3B-03: output has only safe fields — no secret/path/command/message leak.
// ---------------------------------------------------------------------

test("M9-3B-03: run_status output is safe subset, no raw payload leak", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m93b-03-"));
  try {
    const runId = "run_sensitive_m93b";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId, sensitiveFixture(runId));

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      const textBlock = res.content.find((b) => b.type === "text");
      const parsed = JSON.parse(textBlock.text);

      // Only these top-level keys (M11-8B added agentId; M12-8B added
      // availableDrilldowns — bounded progressive-disclosure metadata;
      // M12-17 added executionStage — submitted-stage closed-set projection).
      // TD-168: 键集合改读共享 SSOT（原手抄数组逐键相同，断言语义不变）。
      // 决定 0068：夹具是一个未终态、时间戳久远的 run——转录静默事实成立，多一个
      // 可选键 leadAdvisory（固定模板，下方的泄漏扫描同样覆盖它）。第 164 批：
      // 非终态且快照可信时另有 activitySummary。
      assert.deepEqual(Object.keys(parsed).sort(),
        [...RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY, "leadAdvisory"].sort(),
        "base keys + activitySummary + leadAdvisory on this non-terminal quiet run");
      assert.match(parsed.leadAdvisory,
        /^No new worker action or text in the transcript for \d+ min \(last activity: file_written, \d+s ago\)\. Whether to keep waiting is the Lead's decision\. Before stopping: read run_activity, then run_stop with observedSeq and a reason\.$/);
      // M11-8B: the durable agentId from the envelope, not worker text.
      assert.equal(parsed.agentId, "w", "agentId is the durable envelope id");

      // lastEvent has only type + ts + the closed-set Lead-readable meaning.
      assert.deepEqual(
        Object.keys(parsed.lastEvent).sort(),
        ["meaning", "ts", "type"],
        "lastEvent has only type/ts/meaning",
      );
      assert.equal(parsed.lastEvent.meaning, null, "ordinary events have no special meaning");

      // lastActivity has only kind + ts + secondsSince.
      assert.deepEqual(Object.keys(parsed.lastActivity).sort(), ["kind", "secondsSince", "ts"], "lastActivity has only kind/ts/secondsSince");

      // 第 164 批的新口径：activitySummary 允许脱敏后截短的命令与相对路径；
      // 仍禁止原始转录、工具输入/输出正文、绝对文件路径与凭据。
      const summary = parsed.activitySummary;
      assert.ok(summary, "activitySummary present on a trusted non-terminal snapshot");
      assert.equal(summary.recent.find((r) => r.kind === "command").text,
        "npm test --token [REDACTED]",
        "command text is allowed ONLY after shape redaction");
      assert.equal(Object.hasOwn(parsed, "lastActivitySummary"), false, "no legacy free-text summary");
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes(`sk-live-${"A".repeat(24)}`), "credential-shaped token never crosses raw");
      assert.ok(dumped.includes("[REDACTED]"), "the credential was redacted, not merely dropped");
      assert.ok(!dumped.includes("TOOL-INPUT-BODY-MUST-NOT-LEAK"), "tool input body never crosses");
      assert.ok(!dumped.includes("C:\\\\Users"), "absolute tool/file path never crosses");
      assert.ok(!dumped.includes("leak\\\\secret.txt"), "absolute tool/file path leaf never crosses");
      assert.ok(!dumped.includes("lastActivitySummary"), "no lastActivitySummary field");

      // structuredContent mirrors content.
      if (res.structuredContent) {
        assert.deepEqual(res.structuredContent, parsed, "structuredContent matches");
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// 第 164 批复核：tool_use 文字先脱敏/折绝对路径，再截短；不得把原始
// https://user:token@… 或 /home/x/… 带进 activitySummary。
test("B164-SUMMARY-LEAK: run_status tool_use text redacts URL credentials and folds POSIX paths", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b164-status-leak-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-b164-status-leak-rd-"));
  try {
    const runId = "run_b164_status_leak";
    writeTranscript(runDir, runId, [
      ev({ type: "run.submitted", runId, agentId: "w", ts: "2026-08-03T00:00:00.000Z", seq: 1 }),
      ev({ type: "run.state_change", to: "running", reason: "started", runId, agentId: "w", ts: "2026-08-03T00:00:01.000Z", seq: 2 }),
      ev({
        type: "run.event", kind: "tool_use", tool: "Read",
        input: { file_path: "https://user:token@host/private/file.txt" },
        runId, agentId: "w", seq: 3, ts: "2026-08-03T00:00:02.000Z",
      }),
      ev({
        type: "run.event", kind: "tool_use", tool: "Read",
        input: { file_path: "/home/x/private/file.txt" },
        runId, agentId: "w", seq: 4, ts: "2026-08-03T00:00:03.000Z",
      }),
    ].join(""));
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      assert.equal(res.isError, undefined);
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      const recent = parsed.activitySummary.recent;
      assert.equal(recent.length, 2);
      const dumped = JSON.stringify(recent);
      assert.ok(!dumped.includes("token"), "URL password never crosses");
      assert.ok(!dumped.includes("/home/x/private"), "POSIX absolute path never crosses");
      assert.ok(dumped.includes("[REDACTED]"), "URL credential was redacted");
      assert.ok(dumped.includes("…/file.txt"), "POSIX path was folded");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(runDir);
    cleanupDir(dir);
  }
});

// M9-3B-04: extra/control-plane args rejected, service count 0.
// ---------------------------------------------------------------------

test("M9-3B-04: control-plane args rejected, service not called", async () => {
  let callCount = 0;
  const fakeStatus = async () => { callCount += 1; return { runId: "x", state: "running", terminal: false }; };

  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: fakeStatus,
  });
  const client = await buildInMemoryClient(server);
  try {
    const badArgsList = [
      { runId: "run_x", runDir: "/attacker/runs" },
      { runId: "run_x", path: "/evil" },
      { runId: "run_x", follow: true },
      { runId: "run_x", limit: 100 },
      { runId: "run_x", evil: true },
      { runId: "run_x", registry: "/evil.json" },
    ];
    for (const bad of badArgsList) {
      let rejected = false;
      let result = null;
      try {
        result = await client.callTool({ name: "run_status", arguments: bad });
      } catch {
        rejected = true;
      }
      if (!rejected) {
        assert.equal(result.isError, true, `control-plane arg ${JSON.stringify(Object.keys(bad))} must be rejected`);
        rejected = true;
      }
      assert.ok(rejected, `every control-plane arg rejected: ${JSON.stringify(Object.keys(bad))}`);
    }
    assert.equal(callCount, 0, "service never called for control-plane args");
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// M9-3B-05: service throw with secret/path → fixed "run_status failed".
// ---------------------------------------------------------------------

test("M9-3B-05: service error returns fixed safe text, no leak", async () => {
  const SECRET = "test-secret-status-m93b05";
  const ABS = "C:\\Users\\leak\\status.jsonl";
  const fakeStatus = async () => { throw new Error(`status crashed at ${ABS} key=${SECRET}`); };

  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: fakeStatus,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    assert.equal(res.isError, true, "error flagged");
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes(SECRET), "no secret leak");
    assert.ok(!dumped.includes(ABS), "no path leak");
    const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
    assert.ok(/run_status failed/.test(text), "fixed safe text");
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// M9-3B-05b: malformed service result (lastEventTs=null with lastEventType
//            present) must return fixed "run_status failed", NOT leak the SDK's
//            detailed Output validation error. The payload construction +
//            output-schema validation must be inside the same try/catch as the
//            service call.
// ---------------------------------------------------------------------

test("M9-3B-05b: malformed lastEvent (type present, ts null) returns fixed error, no SDK validation leak", async () => {
  // Service returns a result where lastEventType exists but lastEventTs is null.
  // The raw payload would build {type:"run.event", ts:null}, which violates the
  // output schema (ts must be string). The handler must normalize this to null
  // OR return the fixed error — never let the SDK emit a validation error.
  const malformedNoTs = async () => ({
    runId: "run_x", state: "running", terminal: false,
    last: { type: "run.event", ts: null },
    lastActivityTs: null, secondsSinceActivity: null,
    lastActivityKind: null, lastActivitySummary: null,
    lastEventType: "run.event", lastEventTs: null,
    lastActivityEventKind: null,
  });

  const server = createWaoMcpServer({
    registryPath: "/server/r.json", runDir: "/server/runs",
    getRunStatusFn: malformedNoTs,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    const dumped = JSON.stringify(res);
    // Must NOT contain SDK validation error detail.
    assert.ok(!/output validation error/i.test(dumped), "no SDK output-validation error leaked");
    assert.ok(!dumped.includes("expected string"), "no zod 'expected string' detail leaked");
    assert.ok(!dumped.includes("invalid_type"), "no zod invalid_type code leaked");

    if (res.isError) {
      // Fixed-error path: text must be the constant.
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/run_status failed/.test(text), "fixed safe text on malformed result");
    } else {
      // Normalized path: lastEvent must be null (not {type, ts:null}).
      assert.equal(res.structuredContent.lastEvent, null, "malformed lastEvent normalized to null");
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// M9-3B-05c: malformed activity timestamp (NaN) must not leak a validation error.
// ---------------------------------------------------------------------

test("M9-3B-05c: malformed activity ts (NaN) returns safe result or fixed error", async () => {
  const malformedNaN = async () => ({
    runId: "run_x", state: "running", terminal: false,
    last: { type: "run.event", ts: "2026-07-14T00:00:00.000Z" },
    lastActivityTs: NaN, secondsSinceActivity: NaN,
    lastActivityKind: null, lastActivitySummary: null,
    lastEventType: "run.event", lastEventTs: "2026-07-14T00:00:00.000Z",
    lastActivityEventKind: "command",
  });

  const server = createWaoMcpServer({
    registryPath: "/server/r.json", runDir: "/server/runs",
    getRunStatusFn: malformedNaN,
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    const dumped = JSON.stringify(res);
    assert.ok(!/output validation error/i.test(dumped), "no SDK validation error leaked");
    assert.ok(!dumped.includes("expected string"), "no zod detail leaked");
    if (res.isError) {
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/run_status failed/.test(text), "fixed safe text");
    } else {
      // Normalized: lastActivity must be null when ts is not a valid string.
      assert.ok(res.structuredContent.lastActivity === null ||
        typeof res.structuredContent.lastActivity?.ts === "string",
        "malformed activity normalized");
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// M9-3B-06: repeated status calls don't modify transcript.
// ---------------------------------------------------------------------

test("M9-3B-06: repeated status calls leave transcript unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m93b-06-"));
  try {
    const runId = "run_repeat_m93b";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId,
      ev({ type: "run.state_change", to: "pending", reason: "init", ts: "2026-07-14T00:00:00.000Z", runId, agentId: "w", seq: 1 }) +
      ev({ type: "run.event", kind: "command", command: "echo hi", ts: "2026-07-14T00:00:01.000Z", runId, agentId: "w", seq: 2 }),
    );
    const transcriptPath = resolveTranscriptPath(runDir, runId);
    const before = readFileSync(transcriptPath, "utf8");

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      await client.callTool({ name: "run_status", arguments: { runId } });
      await client.callTool({ name: "run_status", arguments: { runId } });
      await client.callTool({ name: "run_status", arguments: { runId } });
    } finally {
      await client.close();
      await server.close();
    }

    const after = readFileSync(transcriptPath, "utf8");
    assert.equal(after, before, "transcript bytes unchanged after repeated status calls");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M12-17-M1: run_status carries the executionStage closed-set projection over
//            real transcripts (active on worker activity, terminal on the
//            transition) — additive, no payload leak.
// ---------------------------------------------------------------------

test("M12-17-M1: run_status exposes executionStage (active / terminal) via structuredContent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1217-m1-"));
  try {
    const runDir = join(dir, "runs");
    const activeRun = "run_stage_active_m1217";
    writeTranscript(runDir, activeRun,
      ev({ type: "run.background_submitted", ts: "2026-07-14T00:00:00.000Z", runId: activeRun, agentId: "w", seq: 1 }) +
      ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-07-14T00:00:01.000Z", runId: activeRun, agentId: "w", seq: 2 }) +
      ev({ type: "run.event", kind: "command", command: "npm test", ts: "2026-07-14T00:00:02.000Z", runId: activeRun, agentId: "w", seq: 3 }),
    );
    const doneRun = "run_stage_done_m1217";
    writeTranscript(runDir, doneRun,
      ev({ type: "run.submitted", ts: "2026-07-14T00:00:00.000Z", runId: doneRun, agentId: "w", seq: 1 }) +
      ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-07-14T00:00:01.000Z", runId: doneRun, agentId: "w", seq: 2 }) +
      ev({ type: "run.event", kind: "command", command: "npm test", ts: "2026-07-14T00:00:02.000Z", runId: doneRun, agentId: "w", seq: 3 }) +
      ev({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-07-14T00:00:05.000Z", runId: doneRun, agentId: "w", seq: 4 }),
    );

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const active = await client.callTool({ name: "run_status", arguments: { runId: activeRun } });
      const activeParsed = JSON.parse(active.content.find((b) => b.type === "text").text);
      assert.equal(activeParsed.executionStage.phase, "active");
      assert.equal(activeParsed.executionStage.sinceTs, "2026-07-14T00:00:02.000Z");
      assert.equal(typeof activeParsed.executionStage.secondsSince, "number", "age present for active stage");
      assert.deepEqual(Object.keys(activeParsed.executionStage).sort(), ["phase", "secondsSince", "sinceTs"],
        "executionStage carries exactly phase/sinceTs/secondsSince");

      const done = await client.callTool({ name: "run_status", arguments: { runId: doneRun } });
      const doneParsed = JSON.parse(done.content.find((b) => b.type === "text").text);
      assert.equal(doneParsed.executionStage.phase, "terminal", "completed transition → terminal");
      assert.equal(doneParsed.executionStage.sinceTs, "2026-07-14T00:00:05.000Z");
      assert.equal(Object.hasOwn(doneParsed, "activitySummary"), false,
        "terminal runs carry no activitySummary (the field is non-terminal only)");

      // 第 164 批：非终态活动摘要允许脱敏后的命令原文；终态仍不带摘要。
      assert.equal(activeParsed.activitySummary.recent[0].text, "npm test",
        "command text is allowed in the bounded non-terminal summary");
      assert.equal(Object.hasOwn(activeParsed.activitySummary, "input"), false,
        "no tool input body in the summary");
      assert.equal(JSON.stringify(activeParsed.activitySummary).includes("exitCode"), false,
        "raw exit code never crosses; only ok/failed/unknown");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M12-17-M2: a service result WITHOUT executionStage (older/other DI fakes)
//            degrades to phase "unknown" with null ages — the strict output
//            schema still validates (defensive normalization, no crash).
// ---------------------------------------------------------------------

test("M12-17-M2: missing/malformed executionStage in service result → phase unknown, no schema crash", async () => {
  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: async (input) => ({
      runId: input.runId, state: "running", terminal: false,
      last: null, lastActivityTs: null, secondsSinceActivity: null,
      lastActivityKind: null, lastActivitySummary: null,
      lastEventType: null, lastEventTs: null, lastActivityEventKind: null,
      // NOTE: no executionStage at all (missing) and no malformed stage.
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    // Successful tool results in this SDK omit isError (only error results carry true).
    assert.equal(res.isError, undefined, "missing executionStage must not crash run_status");
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.deepEqual(parsed.executionStage, { phase: "unknown", sinceTs: null, secondsSince: null },
      "missing stage degrades to unknown with null ages");
  } finally {
    await client.close();
    await server.close();
  }
});

test("M12-17-M2b: malformed executionStage values in service result normalize defensively", async () => {
  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: async (input) => ({
      runId: input.runId, state: "running", terminal: false,
      last: null, lastActivityTs: null, secondsSinceActivity: null,
      lastActivityKind: null, lastActivitySummary: null,
      lastEventType: null, lastEventTs: null, lastActivityEventKind: null,
      executionStage: {
        phase: "SUPER_TERMINAL", // outside the closed set
        sinceTs: 12345, // non-string
        secondsSince: "nine", // non-number
      },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    // Successful tool results in this SDK omit isError (only error results carry true).
    assert.equal(res.isError, undefined, "malformed stage must normalize, not crash");
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.deepEqual(parsed.executionStage, { phase: "unknown", sinceTs: null, secondsSince: null },
      "out-of-set phase / bad types degrade to unknown with null ages");
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// TD-150 批B（T1 wire 面）: run_status 携带 scorecardSummary —— 最近一条绑定
// scorecard.checked 的 { passed, failedChecks } 投影；无事件的 run 字段 absent；
// 非泄漏钉：acceptance 失败的 detail 独特 stderr 字符串绝不进任何输出。
// ---------------------------------------------------------------------

test("TD150B-M1: warn run 的 scorecardSummary 上 wire，drilldowns 指向 diagnose", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td150b-m1-"));
  try {
    const runId = "run_warn_td150b";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId,
      ev({ type: "run.submitted", ts: "2026-08-24T00:00:00.000Z", runId, agentId: "w", seq: 1 }) +
      ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-08-24T00:00:01.000Z", runId, agentId: "w", seq: 2 }) +
      ev({
        type: "scorecard.checked", passed: false, runId, agentId: "w", seq: 3,
        ts: "2026-08-24T00:00:02.000Z",
        checks: [
          { name: "hasDoneEvent", passed: true, evidence: "run.completed present" },
          { name: "hasEvidence", passed: false, evidence: "0 evidence event(s) found", detail: "completed_empty: backend produced no model work" },
        ],
      }) +
      ev({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-08-24T00:00:03.000Z", runId, agentId: "w", seq: 4 }),
    );

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      assert.equal(res.isError, undefined);
      const parsed = res.structuredContent;
      assert.deepEqual(parsed.scorecardSummary, { passed: false, failedChecks: ["hasEvidence"] },
        "scorecardSummary = 未过检查的 name 列表");
      // TD-150 批B: 可见的 scorecard 失败（warn-gate completed run）把 diagnose
      // 排到 drilldowns 首位——Lead 不离开 status 面就能追失败事实。
      assert.deepEqual(parsed.availableDrilldowns.map((e) => e.tool),
        ["run_diagnose", "run_activity", "run_collect"]);
      // evidence/detail 自由文本不上 wire。
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes("0 evidence event"), "evidence 文本不透传");
      assert.ok(!dumped.includes("backend produced no model work"), "detail 文本不透传");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("TD150B-M2 非泄漏钉: acceptance 失败 detail 的独特 stderr 字符串不出现在 run_status 任何输出", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td150b-m2-"));
  try {
    const runId = "run_accept_td150b";
    const runDir = join(dir, "runs");
    const UNIQUE_STDERR = "TD150B-WIRE-LEAK-PROBE stderr_fingerprint_7a31b2 accept_query failed at line 77";
    writeTranscript(runDir, runId,
      ev({ type: "run.submitted", ts: "2026-08-24T00:00:00.000Z", runId, agentId: "w", seq: 1 }) +
      ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-08-24T00:00:01.000Z", runId, agentId: "w", seq: 2 }) +
      ev({
        type: "scorecard.checked", passed: false, runId, agentId: "w", seq: 3,
        ts: "2026-08-24T00:00:02.000Z",
        checks: [{
          name: "acceptance",
          passed: false,
          evidence: "exit≠0: scripts/accept.js",
          detail: `exit 1: ${UNIQUE_STDERR}`,
        }],
      }) +
      ev({ type: "run.error", phase: "scorecard", detail: `acceptance: exit 1: ${UNIQUE_STDERR}`, runId, agentId: "w", seq: 4, ts: "2026-08-24T00:00:02.500Z" }) +
      ev({ type: "run.state_change", to: "failed", reason: "scorecard_failed", ts: "2026-08-24T00:00:03.000Z", runId, agentId: "w", seq: 5 }),
    );

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      assert.equal(res.isError, undefined);
      // 整个响应（content text + structuredContent + 元数据）逐一断言：
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes("TD150B-WIRE-LEAK-PROBE"), "独特 stderr 指纹绝不出现");
      assert.ok(!dumped.includes(UNIQUE_STDERR), "detail 自由文本不透传");
      assert.ok(!dumped.includes("exit≠0"), "evidence 文本不透传");
      assert.ok(!dumped.includes("accept.js"), "脚本名（evidence 一部分）不透传");
      const text = res.content.find((b) => b.type === "text").text;
      assert.ok(!text.includes(UNIQUE_STDERR), "text 块不透传 detail");
      assert.deepEqual(res.structuredContent.scorecardSummary, { passed: false, failedChecks: ["acceptance"] },
        "只有检查名可见");
      assert.equal(text, JSON.stringify(res.structuredContent), "content 与 structuredContent 语义一致");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("TD150B-M3: 无 scorecard 事件的 run —— scorecardSummary 字段 absent（键集合不变）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td150b-m3-"));
  try {
    const runId = "run_nosc_td150b";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId, sensitiveFixture(runId));

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal("scorecardSummary" in parsed, false, "absent，不是 null 占位");
      // TD-168: 键集合改读共享 SSOT（原手抄数组逐键相同，断言语义不变）。
      // 夹具未终态且时间戳久远 → 0068 的可选 leadAdvisory 与第 164 批的
      // activitySummary 在场；基础键集合不变。
      assert.deepEqual(Object.keys(parsed).sort(),
        [...RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY, "leadAdvisory"].sort(),
        "既有输出键集合 + 可选 activitySummary / leadAdvisory（纯 additive）");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("TD150B-M4: service 结果缺 scorecardSummary / 形状坏 —— 防御性归一化为 absent，不崩 strict schema", async () => {
  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: async (input) => ({
      runId: input.runId, state: "completed", terminal: true,
      last: null, lastActivityTs: null, secondsSinceActivity: null,
      lastActivityKind: null, lastActivitySummary: null,
      lastEventType: null, lastEventTs: null, lastActivityEventKind: null,
      executionStage: { phase: "terminal", sinceTs: null, secondsSince: null },
      scorecardSummary: { passed: "yes", failedChecks: "hasEvidence", evidence: "should-not-ride" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    assert.equal(res.isError, undefined, "坏形状归一化，不崩 strict schema");
    const parsed = res.structuredContent;
    // passed 非 true → false；failedChecks 非数组 → []；多余键丢弃。
    assert.deepEqual(parsed.scorecardSummary, { passed: false, failedChecks: [] });
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("should-not-ride"), "service 侧多余自由文本不上 wire");
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// TD-153（2026-09-18 残余批）M4 兄弟用例：failedChecks 语义收紧钉。
//
// 坏形状（非数组/非字符串条目）仍按 M4 归一化（上方用例钉住）；本组钉新语义：
//   - 合法字符串但非闭集成员（真实 transcript 路径 = 投影端 throw；注入 service
//     路径 = wire enum 拒绝）→ 整次 run_status 崩为 fixed safe text，非成员名
//     绝不静默透传，也不截断/过滤后伪装完整摘要（TD-161 病灶同族漂移防线）。
//   - 六成员逐一透传（投影 + wire 全链路）。
//   - 7 个合法名（超目录派生上限 6）→ 崩（数组 .max 上界，不截断）。
// ---------------------------------------------------------------------

test("TD153-M4a: 合法字符串但非闭集成员（真实 transcript）→ run_status 崩为 fixed safe text，不透传", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td153-m4a-"));
  try {
    const runId = "run_rogue_td153";
    const runDir = join(dir, "runs");
    const ROGUE = "rogueCheck_td153";
    writeTranscript(runDir, runId,
      ev({ type: "run.submitted", ts: "2026-09-18T00:00:00.000Z", runId, agentId: "w", seq: 1 }) +
      ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-09-18T00:00:01.000Z", runId, agentId: "w", seq: 2 }) +
      ev({
        type: "scorecard.checked", passed: false, runId, agentId: "w", seq: 3,
        ts: "2026-09-18T00:00:02.000Z",
        checks: [{ name: ROGUE, passed: false, evidence: "forged check name" }],
      }) +
      ev({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-09-18T00:00:03.000Z", runId, agentId: "w", seq: 4 }),
    );

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      assert.equal(res.isError, true, "非成员名 → 整次 run_status 崩（fail-closed）");
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/run_status failed/.test(text), "fixed safe text");
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes(ROGUE), "非成员名不进任何输出");
      assert.ok(!dumped.includes("forged check name"), "evidence 自由文本不进任何输出");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("TD153-M4b: 注入 service 带非成员字符串（绕过投影）→ wire enum 拒绝，崩为 fixed safe text", async () => {
  const ROGUE = "wireRogueCheck_td153";
  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: async (input) => ({
      runId: input.runId, state: "completed", terminal: true,
      last: null, lastActivityTs: null, secondsSinceActivity: null,
      lastActivityKind: null, lastActivitySummary: null,
      lastEventType: null, lastEventTs: null, lastActivityEventKind: null,
      executionStage: { phase: "terminal", sinceTs: null, secondsSince: null },
      // 合法字符串数组 + 非成员：形状全好，唯独成员身份坏——归一化保留它，
      // strict schema 的 enum 拒绝 → fixed safe text（不截断、不过滤后放行）。
      scorecardSummary: { passed: false, failedChecks: ["hasEvidence", ROGUE] },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    assert.equal(res.isError, true, "非成员名被 wire enum 拒绝");
    const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
    assert.ok(/run_status failed/.test(text), "fixed safe text");
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes(ROGUE), "非成员名不上 wire");
    assert.ok(!dumped.includes("hasEvidence"), "同数组合法成员也一并 fail-closed（整次崩，非部分透传）");
  } finally {
    await client.close();
    await server.close();
  }
});

test("TD153-M4c: 六成员逐一经真实 transcript 透传（投影 + wire 全链路）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td153-m4c-"));
  try {
    const runDir = join(dir, "runs");
    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      for (let i = 0; i < SCORECARD_CHECK_NAMES.length; i += 1) {
        const member = SCORECARD_CHECK_NAMES[i];
        const runId = `run_member_${i}_td153`;
        writeTranscript(runDir, runId,
          ev({ type: "run.submitted", ts: "2026-09-18T00:00:00.000Z", runId, agentId: "w", seq: 1 }) +
          ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-09-18T00:00:01.000Z", runId, agentId: "w", seq: 2 }) +
          ev({
            type: "scorecard.checked", passed: false, runId, agentId: "w", seq: 3,
            ts: "2026-09-18T00:00:02.000Z",
            checks: [{ name: member, passed: false, evidence: "member passthrough probe" }],
          }),
        );
        const res = await client.callTool({ name: "run_status", arguments: { runId } });
        assert.equal(res.isError, undefined, `成员 ${member} 正常透传不崩`);
        assert.deepEqual(
          res.structuredContent.scorecardSummary,
          { passed: false, failedChecks: [member] },
          `成员 ${member} 逐字透传`,
        );
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("TD153-M4d: 7 个合法名（超目录派生上限）→ 崩为 fixed safe text（不截断后伪装完整）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td153-m4d-"));
  try {
    const runId = "run_overcap_td153";
    const runDir = join(dir, "runs");
    // 6 成员 + 1 重复 = 7 条合法名：投影端闭集校验全通过（逐条都是成员），
    // 数组规模 7 > 目录 6 → wire schema 派生 .max 拒绝 → fixed safe text。
    // 若任何一层改为"截断到 6 再返回"，本测试红（截断=伪装完整，禁止）。
    const overCapChecks = [...SCORECARD_CHECK_NAMES, SCORECARD_CHECK_NAMES[0]]
      .map((name) => ({ name, passed: false, evidence: "over-cap probe" }));
    writeTranscript(runDir, runId,
      ev({ type: "run.submitted", ts: "2026-09-18T00:00:00.000Z", runId, agentId: "w", seq: 1 }) +
      ev({ type: "run.state_change", to: "running", reason: "started", ts: "2026-09-18T00:00:01.000Z", runId, agentId: "w", seq: 2 }) +
      ev({
        type: "scorecard.checked", passed: false, runId, agentId: "w", seq: 3,
        ts: "2026-09-18T00:00:02.000Z",
        checks: overCapChecks,
      }),
    );

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      assert.equal(res.isError, true, "7 合法名超上限 → 崩（fail-closed，不截断）");
      const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
      assert.ok(/run_status failed/.test(text), "fixed safe text");
      assert.equal(JSON.stringify(res).includes("scorecardSummary"), false, "超限摘要整体不上面（无部分结果）");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-3B-07: real stdio dispatch -> run_status poll -> failed terminal.
//           No model, no CLI. Proves the full MCP supervise loop.
// ---------------------------------------------------------------------

test("M9-3B-07: real stdio run_dispatch(pending) then run_status polls to failed terminal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m93b-07-"));
  let client;
  try {
    makeGitRepo(dir);
    const registryPath = makeRegistry(dir, {
      failing_worker: { backend: "claude-code", binary: "nonexistent-m93b-07", cwd: dir },
    });
    const runDir = makeSummary(dir, { failing_worker: { status: "certified" } });

    const { Client } = await import("@modelcontextprotocol/sdk/client");
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
    client = new Client({ name: "wao-m93b-07", version: "0.0.1" }, { capabilities: {} });
    const advisoryState = join(tmpdir(), "wao-mcp-advisory-state");
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [SHIM, STDIO_ENTRY, "--registry", registryPath, "--run-dir", runDir, "--workspace-root", dir],
      // 第 147 批修正一：stdio 入口接真实分支帽提示——子进程走临时状态目录
      // （套件的 TEMP 已隔离；Windows 按 LOCALAPPDATA 定位，别处按 HOME）；
      // LOCALAPPDATA 改写后用 WAO_NODE 钉住本进程的 v22。
      env: {
        ...process.env,
        WAO_SKIP_VERSION_GUARD: "1",
        WAO_NODE: process.execPath,
        LOCALAPPDATA: advisoryState,
        ...(process.platform === "win32" ? {} : { HOME: advisoryState }),
      },
    });
    await client.connect(transport);

    // 1. Dispatch returns pending (the supervised run is accepted, not yet terminal).
    const dispRes = await client.callTool({
      name: "run_dispatch",
      arguments: { agentId: "failing_worker", prompt: "bounded task", expectedWorkspaceRoot: dir },
    });
    const dispPayload = JSON.parse(dispRes.content.find((b) => b.type === "text").text);
    const runId = dispPayload.runId;
    assert.ok(runId, "dispatch returned runId");
    assert.equal(dispPayload.state, "pending", "dispatch response state is pending");

    const transcriptPath = resolveTranscriptPath(runDir, runId);

    // 2. Poll via run_status ONLY until terminal.
    let lastStatus = null;
    for (let i = 0; i < 100; i += 1) {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      lastStatus = JSON.parse(res.content.find((b) => b.type === "text").text);
      if (lastStatus.terminal) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(lastStatus.state, "failed", "reached failed terminal via run_status");
    assert.equal(lastStatus.terminal, true, "terminal flag true");

    // 3. Query again after terminal — still failed/terminal.
    const afterRes = await client.callTool({ name: "run_status", arguments: { runId } });
    const afterStatus = JSON.parse(afterRes.content.find((b) => b.type === "text").text);
    assert.equal(afterStatus.state, "failed", "still failed after terminal");
    assert.equal(afterStatus.terminal, true, "still terminal");

    // 4. Prove run_status is read-only: snapshot transcript bytes at terminal,
    //    call run_status once more, then assert exact byte equality (not just
    //    "has events"). This is the real zero-side-effect proof.
    const bytesBeforeStatus = readFileSync(transcriptPath, "utf8");
    await client.callTool({ name: "run_status", arguments: { runId } });
    const bytesAfterStatus = readFileSync(transcriptPath, "utf8");
    assert.equal(bytesAfterStatus, bytesBeforeStatus, "run_status added zero transcript bytes");

    await client.close();
    client = null;

    // 5. Owner heartbeat cleared after runner exit (no orphan process).
    const ownerFile = join(runDir, `.owner-${runId}`);
    for (let i = 0; i < 40; i += 1) {
      if (!existsSync(ownerFile)) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(!existsSync(ownerFile), "ownership heartbeat cleared");
  } finally {
    if (client) await client.close();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// 决定 0068：leadAdvisory 只在未终态且转录静默 ≥30 分钟时在场。
// ---------------------------------------------------------------------

test("0068-M1: 刚有动作的 run / 已终态的 run —— leadAdvisory 缺席，键集合与此前逐键相同", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0068-m1-"));
  try {
    const runDir = join(dir, "runs");
    const recent = new Date(Date.now() - 60_000).toISOString();
    const fresh = "run_fresh_0068";
    writeTranscript(runDir, fresh, [
      ev({ type: "run.state_change", to: "running", reason: "started", ts: recent, runId: fresh, agentId: "w", seq: 1 }),
      ev({ type: "run.event", kind: "command", command: "npm test", ts: recent, runId: fresh, agentId: "w", seq: 2 }),
    ].join(""));
    const ended = "run_ended_0068";
    writeTranscript(runDir, ended, [
      ev({ type: "run.event", kind: "command", command: "npm test", ts: "2026-07-14T00:00:02.000Z", runId: ended, agentId: "w", seq: 1 }),
      ev({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-07-14T00:00:03.000Z", runId: ended, agentId: "w", seq: 2 }),
    ].join(""));

    const server = createWaoMcpServer({ registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }), runDir, runnerGoneDeps: REFUSING_RUNNER_GONE_DEPS });
    const client = await buildInMemoryClient(server);
    try {
      for (const runId of [fresh, ended]) {
        const res = await client.callTool({ name: "run_status", arguments: { runId } });
        const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
        // 第 164 批：只给非终态加可选 activitySummary；终态键集不变。
        assert.deepEqual(Object.keys(parsed).sort(),
          [...(runId === fresh ? RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY : RUN_STATUS_OUTPUT_KEYS)].sort(),
          runId);
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// 第 107 批：静默 + 重启关系成立时 leadAdvisory 换固定英文变体模板；输出键
// 集合不变（无新增 MCP 字段——重启关系只进 leadAdvisory 文本，不另立字段）。
// ---------------------------------------------------------------------

test("第 107 批 M1b: 静默 + 开机晚于最后活动 → leadAdvisory 是重启变体模板，键集合不变、≤480", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0068-m1b-"));
  try {
    const runDir = join(dir, "runs");
    const runId = "run_reboot_0107";
    const lastTs = new Date(Date.now() - 40 * 60_000).toISOString();
    writeTranscript(runDir, runId, [
      ev({ type: "run.state_change", to: "running", reason: "started", ts: lastTs, runId, agentId: "w", seq: 1 }),
      ev({ type: "run.event", kind: "command", command: "npm test", ts: lastTs, runId, agentId: "w", seq: 2 }),
    ].join(""));
    // 证明拒于 runner_alive（未被证明不在）；开机读数注入为最后活动后 5 分钟
    //（本测试不注入时钟，分钟数随真实钟走，断言用 \d+）。
    const server = createWaoMcpServer({
      registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }),
      runDir,
      runnerGoneDeps: { ...REFUSING_RUNNER_GONE_DEPS, bootTimeFn: () => Date.now() - 35 * 60_000 },
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.deepEqual(Object.keys(parsed).sort(),
        [...RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY, "leadAdvisory"].sort(),
        "基础键 + 第 164 批 activitySummary + 0068 leadAdvisory；重启关系不新增输出字段");
      assert.match(parsed.leadAdvisory,
        /^No new worker action or text in the transcript for \d+ min \(last activity: command, \d+s ago\)\. This machine booted \d+ min ago, after the run's last activity \d+ min ago; a pre-reboot runner cannot have survived it, but a runner started after the boot is not ruled out\. Whether to keep waiting is the Lead's decision\. Before stopping: read run_activity, then run_stop with observedSeq and a reason\.$/);
      assert.ok(parsed.leadAdvisory.length <= 480, `${parsed.leadAdvisory.length}`);
      if (res.structuredContent) {
        assert.deepEqual(res.structuredContent, parsed, "structuredContent mirrors");
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// TD-341（第 89 批 C1）：runner 已不在时 leadAdvisory 换新固定模板上 wire；
// 不加任何输出字段（工具面字节冻结——runnerGone 机器事实只被适配层消费）。
// ---------------------------------------------------------------------

test("TD-341-C1: runnerGone 的新 advisory 上 wire，输出键集合不增（runnerGone 不透传）", async () => {
  const server = createWaoMcpServer({
    registryPath: "/server/r.json",
    runDir: "/server/runs",
    getRunStatusFn: async (input) => ({
      runId: input.runId,
      agentId: "w",
      state: "running",
      terminal: false,
      executionStage: { phase: "active", sinceTs: "2026-11-08T10:00:00.000Z", secondsSince: 1200 },
      last: null,
      lastActivityTs: null,
      secondsSinceActivity: null,
      lastActivityKind: null,
      lastActivitySummary: null,
      lastEventType: null,
      lastEventTs: null,
      lastActivityEventKind: null,
      secondsSinceEffect: 1200,
      leadAdvisory: "观察时没有 WAO 进程能继续驱动这个运行（owner 心跳已不在、本机无 runner 进程、转录静默已满 20 分钟），继续等待不会自行收口。是否结算由 Lead 决定：先干跑 wao runs settle --run-id run_x --reason-file <文件>，确认后再加 --apply。",
      leadAdvisoryWire: "At observation time no WAO process can still drive this run (owner heartbeat gone, no runner process on this machine, transcript quiet for 20 min). Continued waiting will not settle it on its own. Whether to settle is the Lead's decision: first dry-run wao runs settle --run-id <id> --reason-file <file>, then add --apply.",
      // 服务端的机器事实：适配层消费，不上 wire。
      runnerGone: true,
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_status", arguments: { runId: "run_x" } });
    const parsed = res.structuredContent;
    assert.ok(parsed.leadAdvisory.startsWith("At observation time no WAO process can still drive this run"),
      "runnerGone 的英文固定模板上 wire");
    assert.ok(parsed.leadAdvisory.includes("transcript quiet for 20 min"), "整数分钟嵌入模板");
    assert.ok(!parsed.leadAdvisory.includes("never"), "不说\"转录永不再前进\"");
    // 键集合与既有完全一致——runnerGone 机器字段被适配层拦下，不加输出字段。
    assert.deepEqual(Object.keys(parsed).sort(), [...RUN_STATUS_OUTPUT_KEYS, "leadAdvisory"].sort(),
      "runnerGone 不新增任何 wire 字段");
    assert.equal("runnerGone" in parsed, false);
  } finally {
    await client.close();
    await server.close();
  }
});

// ---------------------------------------------------------------------
// 第 149 批：owner 心跳已停（租约在、格式正确、心跳不新鲜）+ 静默 → leadAdvisory 换
// 固定英文模板，指向 settle 干跑、不含 run_stop；输出键集合不变、≤480。心跳新鲜 /
// 租约缺失 → 旧模板逐字节不变；runner 已被证明不在 → 仍是 runnerGone 模板。
// 租约经 runnerGoneDeps.ownerLeaseReader 注入；转录用真实时钟（40 分钟前）。
// ---------------------------------------------------------------------

const B149_OLD_WIRE = /^No new worker action or text in the transcript for \d+ min \(last activity: command, \d+s ago\)\. Whether to keep waiting is the Lead's decision\. Before stopping: read run_activity, then run_stop with observedSeq and a reason\.$/;
const B149_STALE_WIRE = /^No new worker action or text in the transcript for \d+ min \(last activity: command, \d+s ago\)\. The owner heartbeat stopped 12 min ago\. Next, dry-run wao runs settle --run-id <id> --reason-file <file> and read its gates; whether a runner still exists is decided by the dry-run result\. Whether to keep waiting is the Lead's decision\.$/;

async function b149RunStatus({
  runnerGoneDeps, runId,
  lastTs = new Date(Date.now() - 40 * 60_000).toISOString(),
  lastEvent = { kind: "command", command: "npm test" },
  getRunStatusFn,
}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-b149-"));
  try {
    const runDir = join(dir, "runs");
    const base = { runId, agentId: "w" };
    writeTranscript(runDir, runId, [
      ev({ type: "run.background_submitted", ts: lastTs, seq: 1, ...base }),
      ev({ type: "run.state_change", to: "pending", reason: "background_spawned", ts: lastTs, seq: 2, ...base }),
      ev({ type: "run.state_change", to: "running", reason: "started", ts: lastTs, seq: 3, ...base }),
      ev({ type: "run.event", ...lastEvent, ts: lastTs, seq: 4, ...base }),
    ].join(""));
    const server = createWaoMcpServer({
      registryPath: makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } }),
      runDir,
      runnerGoneDeps,
      ...(getRunStatusFn ? { getRunStatusFn } : {}),
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_status", arguments: { runId } });
      assert.notEqual(res.isError, true, `run_status 不应崩成固定错误文本：${JSON.stringify(res.content)}`);
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      if (res.structuredContent) assert.deepEqual(res.structuredContent, parsed, "structuredContent mirrors");
      return parsed;
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
}

test("第 149 批 M1: 心跳过期 + 静默 → leadAdvisory 是心跳已停模板（无 run_stop），键集合不变、≤480", async () => {
  const heartbeatAt = Date.now() - 12 * 60_000 - 5_000;
  const parsed = await b149RunStatus({
    runId: "run_b149_stale",
    runnerGoneDeps: {
      ...REFUSING_RUNNER_GONE_DEPS,
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt, pid: 4242 }),
    },
  });
  assert.deepEqual(Object.keys(parsed).sort(),
    [...RUN_STATUS_OUTPUT_KEYS_WITH_ACTIVITY_SUMMARY, "leadAdvisory"].sort(),
    "基础键 + activitySummary + leadAdvisory；心跳模板不新增输出字段");
  assert.match(parsed.leadAdvisory, B149_STALE_WIRE);
  assert.ok(!parsed.leadAdvisory.includes("run_stop") && !parsed.leadAdvisory.includes("wao stop"), "不再建议 stop");
  assert.ok(parsed.leadAdvisory.length <= 480, `${parsed.leadAdvisory.length}`);
});

test("第 149 批 M2: 心跳新鲜 / 租约缺失 → leadAdvisory 与旧模板逐字节相同", async () => {
  const fresh = await b149RunStatus({
    runId: "run_b149_fresh",
    runnerGoneDeps: {
      ...REFUSING_RUNNER_GONE_DEPS,
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: true, heartbeatAt: Date.now() - 1000, pid: 4242 }),
    },
  });
  assert.match(fresh.leadAdvisory, B149_OLD_WIRE, "心跳新鲜 → 旧模板");
  const missing = await b149RunStatus({
    runId: "run_b149_missing",
    runnerGoneDeps: { ...REFUSING_RUNNER_GONE_DEPS, ownerLeaseReader: () => ({ present: false }) },
  });
  assert.match(missing.leadAdvisory, B149_OLD_WIRE, "租约缺失 → 旧模板");
});

test("第 149 批 M3: runner 已被证明不在 → 仍是 runnerGone 模板（心跳过期不改变优先级）", async () => {
  const heartbeatAt = Date.now() - 12 * 60_000 - 5_000;
  const parsed = await b149RunStatus({
    runId: "run_b149_gone",
    runnerGoneDeps: {
      heartbeatReader: () => ({ fresh: false }),
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt, pid: 4242 }),
      identifyFn: async () => ({ verdict: "gone", basis: "pid_exited" }),
      runnerScanFn: async () => ({ alive: false }),
      bootTimeFn: () => 0,
    },
  });
  assert.match(parsed.leadAdvisory, /^At observation time no WAO process can still drive this run \(owner heartbeat gone, no runner process on this machine, transcript quiet for \d+ min\)\./);
  assert.ok(!parsed.leadAdvisory.includes("The owner heartbeat stopped"), "不叠加心跳已停模板");
  assert.ok(parsed.leadAdvisory.length <= 480);
});

test("第 149 批修正一 M4: 心跳时间戳在未来 / 极端有限值 → leadAdvisory 是固定的时间异常句，不写分钟数、无科学计数法", async () => {
  const ANOMALY_WIRE = /^No new worker action or text in the transcript for \d+ min \(last activity: command, \d+s ago\)\. The owner heartbeat timestamp is in the future or not trustworthy and was treated as not fresh\. Next, dry-run wao runs settle --run-id <id> --reason-file <file> and read its gates; whether a runner still exists is decided by the dry-run result\. Whether to keep waiting is the Lead's decision\.$/;
  for (const [label, heartbeatAt] of [
    ["未来一小时", () => Date.now() + 3_600_000],
    ["极端正有限值", () => 1e300],
    ["极端负有限值", () => -1e300],
  ]) {
    const parsed = await b149RunStatus({
      runId: "run_b149_anomaly",
      runnerGoneDeps: {
        ...REFUSING_RUNNER_GONE_DEPS,
        ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: heartbeatAt(), pid: 4242 }),
      },
    });
    assert.match(parsed.leadAdvisory, ANOMALY_WIRE, label);
    assert.ok(!parsed.leadAdvisory.includes("e+") && !parsed.leadAdvisory.includes("e-"), `${label}: 无科学计数法`);
    assert.ok(!parsed.leadAdvisory.includes("run_stop"), `${label}: 不再建议 stop`);
    assert.ok(parsed.leadAdvisory.length <= 480, `${label}: ${parsed.leadAdvisory.length}`);
  }
});

test("第 149 批修正一 M5: 极端整数（最长闭集活动回显 + 最大年代差）经 RUN_STATUS_OUTPUT.parse 后 leadAdvisory 仍 ≤480", async () => {
  // 1970 年的事件 + 9999 年的时钟：静默分钟、活动秒数、心跳分钟都取到真实路径能到的最大位数；
  // 最后事件取最长的闭集回显 runtime_activity/provider_retry。parse 超 480 会崩成固定错误文本
  //（b149RunStatus 断言 isError 不成立）。
  const FAR_NOW = Date.parse("9999-12-31T00:00:00.000Z");
  const { getRunStatus } = await import("../../src/application/runStatus.js");
  const parsed = await b149RunStatus({
    runId: "run_b149_extreme",
    lastTs: "1970-01-01T00:00:01.000Z",
    lastEvent: { kind: "runtime_activity", status: "provider_retry" },
    getRunStatusFn: (input) => getRunStatus({ ...input, nowFn: () => FAR_NOW }),
    runnerGoneDeps: {
      ...REFUSING_RUNNER_GONE_DEPS,
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: 1000, pid: 4242 }),
    },
  });
  assert.match(parsed.leadAdvisory, /^No new worker action or text in the transcript for \d{9,} min \(last activity: runtime_activity\/provider_retry, \d{9,}s ago\)\. The owner heartbeat stopped \d{9,} min ago\. /);
  assert.ok(!parsed.leadAdvisory.includes("e+") && !parsed.leadAdvisory.includes("e-"), "无科学计数法");
  assert.ok(parsed.leadAdvisory.length <= 480, `${parsed.leadAdvisory.length}`);
});

// =====================================================================
// 第 310 批：成功回执末尾附一次"等 Lead 收口"（注入候选 + 进程内一次性状态）。
// =====================================================================

test("第 310 批：run_status 成功回执末尾附一次提醒；content[0] / structuredContent 不变；错误回执不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-310-status-"));
  const sub = join(dir, "sub");
  try {
    makeGitRepo(dir);
    mkdirSync(sub, { recursive: true });
    const candidate = {
      id: "failed:run_old",
      runId: "run_old",
      kind: "failed",
      since: new Date(Date.now() - 3 * 3_600_000).toISOString(),
    };
    const reminder = createLeadReminder({
      listFn: async () => ({ attention: [candidate] }),
      workerContextFn: () => null,
    });
    const fakeStatus = async (input) => ({
      runId: input.runId, agentId: "w", state: "completed", terminal: true,
      last: null, lastActivityTs: null, secondsSinceActivity: null,
      lastActivityKind: null, lastActivitySummary: null,
      lastEventType: null, lastEventTs: null, lastActivityEventKind: null,
      executionStage: { phase: "terminal", sinceTs: null, secondsSince: null },
    });
    const server = createWaoMcpServer({
      registryPath: "/server/r.json",
      runDir: "/server/runs",
      getRunStatusFn: fakeStatus,
      leadReminder: reminder,
    });
    const client = await buildInMemoryClient(server);
    try {
      const args = { runId: "run_status_310", expectedWorkspaceRoot: dir };
      const cold = await client.callTool({ name: "run_status", arguments: args });
      assert.equal(cold.isError, undefined);
      assert.equal(cold.content.length, 1, "冷缓存：这一次不带提醒（回执绝不等刷新）");
      await new Promise((resolve) => setImmediate(resolve));
      const res = await client.callTool({ name: "run_status", arguments: args });
      assert.equal(res.isError, undefined);
      assert.equal(res.content.length, 2, "成功回执末尾多一个 text 项");
      assert.deepEqual(res.content[0], cold.content[0], "第一项（JSON）不变");
      assert.deepEqual(res.structuredContent, JSON.parse(res.content[0].text), "structuredContent 不变");
      assert.match(res.content[1].text, /run_old 失败未处理/);
      assert.ok(Buffer.byteLength(res.content[1].text, "utf8") <= 600);

      const again = await client.callTool({ name: "run_status", arguments: args });
      assert.equal(again.content.length, 1, "同一件事只提一次");

      // 错误 / 拒绝回执：不附（这里用无法证明的子目录目标）。
      const refused = await client.callTool({ name: "run_status", arguments: { runId: "run_status_310", expectedWorkspaceRoot: sub } });
      assert.equal(refused.isError, true);
      assert.equal(refused.content.length, 1, "错误回执不变");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    cleanupDir(dir);
  }
});
