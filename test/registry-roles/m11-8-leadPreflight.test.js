// test/m11-8-leadPreflight.test.js
//
// M11-8A: Lead single-call preflight (lead_preflight) — advisory aggregator.
// 批 119（v0.10.0）：输入 expectedWorkspaceRoot 只作用于本次调用（call_target），
// 会话级选择与其状态机（workspaceSelection/selected/failed_*）已随工具真删除。
//
// Covers the required behaviors + the advisory-independence tests:
//   - single call carries the per-call workspace target + readiness + active runs
//   - safe projection (no creds/prompts/PIDs; the proven root IS reported)
//   - per-call target repeatable (no shared state to drift)
//   - failed proof → fixed invalid-target error, no project content, no state written
//   - each section settles independently (runs_list failure ≠ swallow workspace)
//   - advisory warning does not block an independent run_dispatch
//   - Lead can get a different conclusion from a direct tool
//   - no PASS/FAIL verdict; complete is mechanical readability only

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { execFileSync } from "node:child_process";

import { aggregateLeadPreflight, UNRESOLVED_RUNNER_GONE_CANDIDATES_CAP } from "../../src/application/leadPreflight.js";
import { deriveConsultFailures } from "../../src/application/consultFailures.js";
import { LEAD_PREFLIGHT_OUTPUT } from "../../src/mcp/tools/lead_preflight.js";
import { REGISTRY_ISSUES_CAP, REGISTRY_ISSUE_CODES } from "../../src/application/registryInventory.js";
import { isValidCanonicalAgentId } from "../../src/canonicalAgentId.js";

// ===== Helpers =====

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

function makeGitRepo(dir) {
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function makeRegistry(dir, agents) {
  const p = join(dir, "agents.json");
  writeFileSync(p, JSON.stringify({ agents }, null, 2), "utf8");
  return p;
}

async function buildClient(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "t", version: "0" }, { capabilities: {} });
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return client;
}

const noopReader = async () => undefined;

// ===== RED-1: lead_preflight now exists + discoverable =====

test("M11-8-G1: lead_preflight is registered and discoverable", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-g1-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "lead_preflight"), "lead_preflight discoverable");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// ===== 1. valid expectedWorkspaceRoot → source=call_target，只作用于本次调用 =====

test("M11-8-1: valid expectedWorkspaceRoot → workspace.source=call_target", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-1-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-1-ws-"));
  try {
    makeGitRepo(ws);
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.workspace.bound, true);
      assert.equal(parsed.workspace.source, "call_target");
      assert.ok(parsed.workspace.gitHead);
      // 批 119（A3）：规范化绝对根随绑定事实投影。
      assert.equal(parsed.workspace.workspaceRoot.replace(/\\/g, "/"), ws.replace(/\\/g, "/"));
      assert.equal(parsed.complete, true);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

// ===== 2. per-call target is repeatable (no shared state to drift) =====

test("M11-8-2: passing the same root twice yields the same call_target facts", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-2-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-2-ws-"));
  try {
    makeGitRepo(ws);
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const r1 = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      const r2 = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      const p1 = JSON.parse(r1.content.find((b) => b.type === "text").text);
      const p2 = JSON.parse(r2.content.find((b) => b.type === "text").text);
      assert.equal(p1.workspace.source, "call_target");
      assert.equal(p2.workspace.source, "call_target");
      assert.equal(p1.workspace.gitHead, p2.workspace.gitHead);
      assert.ok(!r1.isError && !r2.isError);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

// ===== 3. bad expectedWorkspaceRoot → fixed error, no project content（批 119 A3）=====

test("M11-8-3: bad expectedWorkspaceRoot → isError fixed text, NO project content", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-3-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-3-ws-"));
  const notGit = mkdtempSync(join(tmpdir(), "wao-m118-3-nogit-"));
  try {
    makeGitRepo(ws);
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      // A bad per-call target is an isError with the fixed invalid-target text —
      // it does NOT fall back to roots/server config and shows no project content.
      const res = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: notGit } });
      assert.equal(res.isError, true);
      const text = res.content.find((b) => b.type === "text").text;
      assert.match(text, /workspace target invalid: expectedWorkspaceRoot must be an absolute path to a canonical/);
      assert.equal(res.structuredContent, undefined, "no structured payload with project content");
      assert.ok(!text.includes("workers"), "no worker inventory in the refusal");
      // A follow-up call without the target still resolves normally (no shared
      // state was written or broken by the failed proof).
      const after = await client.callTool({ name: "lead_preflight", arguments: {} });
      assert.equal(after.isError, undefined);
      const parsedAfter = JSON.parse(after.content.find((b) => b.type === "text").text);
      assert.equal(parsedAfter.workspace.bound, false, "no binding was mutated by the failed proof");
      assert.equal(parsedAfter.workspace.unboundReason, "no_workspace_authority");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); cleanupDir(ws); cleanupDir(notGit); }
});

// ===== 4. worker inventory preserves certified/conditional + credentialAvailability =====

test("M11-8-4: workers preserve certification + credentialAvailability", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-4-"));
  try {
    delete process.env.TEST_M118_GOOD;
    process.env.TEST_M118_GOOD = "test-key-good";
    const reg = makeRegistry(dir, {
      good: { backend: "deepseek-acp", cwd: dir, credentialEnv: "TEST_M118_GOOD" },
      bad: { backend: "deepseek-acp", cwd: dir, credentialEnv: "TEST_M118_BAD" },
      plain: { backend: "codex", cwd: dir },
    });
    const summaryDir = join(dir, "runs"); mkdirSync(summaryDir, { recursive: true });
    writeFileSync(join(summaryDir, "reliability-summary.json"), JSON.stringify({
      workers: { good: { status: "certified" }, bad: { status: "conditional" } },
    }), "utf8");
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "a".repeat(40), dirty: false },
      registryPath: reg, runDir: summaryDir, userEnvReader: noopReader,
    });
    const good = result.workers.find((w) => w.id === "good");
    const bad = result.workers.find((w) => w.id === "bad");
    const plain = result.workers.find((w) => w.id === "plain");
    assert.equal(good.certification, "certified");
    assert.equal(good.credentialAvailability, "available");
    assert.equal(bad.certification, "conditional");
    assert.equal(bad.credentialAvailability, "missing");
    assert.equal(plain.credentialAvailability, "not_required");
  } finally {
    delete process.env.TEST_M118_GOOD;
    cleanupDir(dir);
  }
});

// ===== 5. active runs recoverable; empty list OK =====

test("M11-8-5: active runs recoverable; empty list is fine", async () => {
  let listCalls = 0;
  const fakeListRuns = async () => { listCalls += 1; return { runs: [], matchedCount: 0 }; };
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/repo", gitHead: "b".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    listRunsFn: fakeListRuns,
  });
  assert.equal(listCalls, 1);
  assert.deepEqual(result.activeRuns, []);
  assert.equal(result.checkStatus.activeRuns, "observed");
});

// ===== 6. no path/cred/prompt/PID/session leak =====

test("M11-8-6: output leaks no paths, credential values, prompts, PIDs, sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-6-"));
  try {
    process.env.TEST_M118_SECRET = "test-key-leakcheck";
    const reg = makeRegistry(dir, { w: { backend: "deepseek-acp", cwd: dir, credentialEnv: "TEST_M118_SECRET" } });
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "c".repeat(40), dirty: false },
      registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader,
    });
    // 批 119：workspace.workspaceRoot 有意返回规范根；决定 0129：workers[].cwd
    // 与原 registry_list 同形、有意在面（注册表配置事实）。除这两处外，其余
    // 输出里不得出现工作区绝对路径（两种分隔符都查）。
    assert.equal(result.workspace.workspaceRoot, dir, "the canonical root is reported in workspace.workspaceRoot");
    const rest = {
      ...result,
      workspace: { ...result.workspace, workspaceRoot: null },
      workers: (result.workers ?? []).map((w) => ({ ...w, cwd: null })),
    };
    const dumped = JSON.stringify(rest);
    assert.ok(!dumped.includes("test-key-leakcheck"), "no credential value leak");
    assert.ok(!dumped.includes(dir.replace(/\\/g, "/")), "no workspace absolute path leak (forward slashes)");
    assert.ok(!dumped.includes(JSON.stringify(dir).slice(1, -1)), "no workspace absolute path leak (escaped backslashes)");
  } finally {
    delete process.env.TEST_M118_SECRET;
    cleanupDir(dir);
  }
});

// ===== 7. no config writes =====

test("M11-8-7: lead_preflight writes no .codex/global/project config", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-7-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-7-ws-"));
  try {
    makeGitRepo(ws);
    const before = new Set(readdirSync(ws));
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      await client.callTool({ name: "lead_preflight", arguments: {} });
    } finally { await client.close(); await server.close(); }
    const after = new Set(readdirSync(ws));
    assert.deepEqual([...after].filter((f) => !before.has(f)), [], "no files created in target repo");
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

// ===== 8. no run/transcript/worktree/branch =====

test("M11-8-8: lead_preflight creates no run/transcript/worktree", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-8-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-8-ws-"));
  try {
    makeGitRepo(ws);
    const runDir = join(dir, "runs"); mkdirSync(runDir, { recursive: true });
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    const server = createWaoMcpServer({ registryPath: reg, runDir, userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
    } finally { await client.close(); await server.close(); }
    const jsonl = existsSync(runDir) ? readdirSync(runDir).filter((f) => f.endsWith(".jsonl")) : [];
    assert.equal(jsonl.length, 0, "no transcript/run files created");
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

// ===== 9. strict input rejects extra fields =====

test("M11-8-9: strict input rejects unknown fields", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-9-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: { evil: "x" } });
      assert.ok(res.isError, "extra field rejected");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// ===== Advisory independence: runs_list failure does not swallow workspace/registry =====

test("M11-8-ADV1: runs_list failure → workspace + workers still returned", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-adv1-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "codex", cwd: dir } });
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "d".repeat(40), dirty: false },
      registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader,
      listRunsFn: async () => { throw new Error("simulated runs_list failure"); },
    });
    assert.equal(result.workspace.bound, true, "workspace still returned");
    assert.ok(result.workers.length > 0, "workers still returned");
    assert.equal(result.checkStatus.activeRuns, "unknown", "activeRuns unknown");
    assert.ok(result.warnings.some((w) => /runs_list|active-run/i.test(w)), "warning recorded");
    assert.ok(result.manualChecks.length > 0, "manualChecks point at original tools");
  } finally { cleanupDir(dir); }
});

// ===== Advisory independence: registry failure does not swallow workspace =====

test("M11-8-ADV2: registry failure → workspace still returned; workers=null (not [])", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/repo", gitHead: "e".repeat(40), dirty: false },
    registryPath: "/missing.json", runDir: "/runs", userEnvReader: noopReader,
  });
  assert.equal(result.workspace.bound, true, "workspace still returned");
  assert.equal(result.checkStatus.workers, "unknown", "workers unknown");
  assert.equal(result.workers, null, "unknown workers is null (NOT [] — distinct from known-empty)");
  assert.ok(result.warnings.some((w) => /registry_list|inventory/i.test(w)));
});

// M12-25B finding 2: a malformed/null injected inventory result that does NOT
// throw must still fail CLOSED to workers=unknown/null — never observed-empty
// (workers:[] with checkStatus.workers="observed"). ADV2 covers a THROWING
// resolver; this covers the non-throwing null/malformed RETURN, where current
// code does `invResult?.agents ?? []` → [] and observes an empty worker list.
// Unknown must stay null/unknown, distinct from a genuinely empty-but-readable
// registry (PRE-5 observes workers:[] legitimately for a clean empty registry).
test("M12-25-PRE-7: null/malformed injected inventory → workers unknown/null (NOT observed-empty)", async () => {
  for (const bad of [null, undefined, { noAgentsKey: true }, 42, "a-string"]) {
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: "/repo", gitHead: "f".repeat(40), dirty: false },
      registryPath: "/r.json", runDir: "/runs", userEnvReader: noopReader,
      getRegistryInventoryFn: async () => bad,
      listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
    });
    assert.equal(result.checkStatus.workers, "unknown",
      `malformed injected inventory (${JSON.stringify(bad)}) → workers unknown, not observed`);
    assert.equal(result.workers, null,
      "unknown workers is null (NOT [] — distinct from known-empty / observed-empty)");
  }
});

// ===== Advisory: warning does not block independent run_dispatch =====

test("M11-8-ADV3: advisory warning does not block independent run_dispatch", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-adv3-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-adv3-ws-"));
  try {
    makeGitRepo(ws);
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    let dispatchCalls = 0;
    const server = createWaoMcpServer({
      registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader,
      dispatchRunFn: async () => { dispatchCalls += 1; return { runId: "r1", accepted: true, state: "pending" }; },
    });
    const client = await buildClient(server);
    try {
      // preflight with a warning (e.g. missing worker) — advisory only.
      const pf = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      const parsed = JSON.parse(pf.content.find((b) => b.type === "text").text);
      // Even if there are warnings, run_dispatch must still be callable independently.
      await client.callTool({ name: "run_dispatch", arguments: { agentId: "w", prompt: "do", expectedWorkspaceRoot: ws } });
      assert.equal(dispatchCalls, 1, "run_dispatch still callable despite preflight warnings");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

// ===== Advisory: no PASS/FAIL verdict; complete is mechanical readability =====

test("M11-8-ADV4: no PASS/FAIL verdict; complete is mechanical readability", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
  });
  const dumped = JSON.stringify(result);
  assert.ok(!/\bPASS\b|\bFAIL\b/i.test(dumped), "no PASS/FAIL verdict");
  assert.equal(typeof result.complete, "boolean");
  assert.ok(result.checkStatus, "checkStatus present (observed/warning/unknown per section)");
});

// ===== Advisory: Lead can get different conclusion from direct tool =====

test("M11-8-ADV5: manualChecks point at the CLI for independent re-verify (0129)", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/repo", gitHead: "f".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
  });
  // 决定 0129：registry_list/runs_list 已删——独立复核通道改为 CLI 命令。
  assert.ok(result.manualChecks.some((m) => /wao runs list/.test(m)), "manualChecks points at wao runs list (binding + runs)");
  assert.ok(result.manualChecks.some((m) => /wao registry list/.test(m)), "manualChecks points at wao registry list");
});

// ===== Truthfulness/boundedness RED→GREEN (CTO micro-closeout) =====

// T-1: bound A, request select illegal B → must NOT be complete; explicit failed_using_prior.
// T-2: resolver threw (binding null) → workspace=null + unknown (not faked bound:false).
test("M11-8-T2: resolver threw → workspace=null, checkStatus.workspace=unknown", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: null,
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
  });
  assert.equal(result.workspace, null, "unknown workspace is null (NOT {bound:false})");
  assert.equal(result.checkStatus.workspace, "unknown");
});

// T-3: registry throws → workers=null; listRuns throws → activeRuns=null (distinct from known-empty).
test("M11-8-T3: registry/runs throw → null (not empty array)", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "b".repeat(40), dirty: false },
    registryPath: "/missing.json", runDir: "/runs",
    listRunsFn: async () => { throw new Error("boom"); },
  });
  assert.equal(result.workers, null, "unreadable workers = null (not [])");
  assert.equal(result.activeRuns, null, "unreadable activeRuns = null (not [])");
  assert.equal(result.checkStatus.workers, "unknown");
  assert.equal(result.checkStatus.activeRuns, "unknown");
});

// T-4: >10 active runs → capped at 10, activeRunCount + truncated reported.
test("M11-8-T4: many active runs → capped at 10, count + truncated", async () => {
  const many = Array.from({ length: 25 }, (_, i) => ({ runId: `run_${i}`, agentId: "w", state: "running", terminal: false, updatedAt: null }));
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "c".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({ runs: many, matchedCount: 25 }),
  });
  assert.ok(result.activeRuns.length <= 10, "active runs capped at 10");
  assert.equal(result.activeRunCount, 25, "true count reported");
  assert.equal(result.activeRunsTruncated, true, "truncation flag set");
});

// FB-A: registry single read — failed snapshot must NOT trigger a second read.
test("M11-8-FBA: registry failure → exactly ONE read, workers=null (no fallback re-read)", async () => {
  let readCount = 0;
  const failingResolver = async () => { readCount += 1; throw new Error("snapshot failed"); };
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: failingResolver,
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  });
  assert.equal(readCount, 1, "registry read exactly once (no fallback)");
  assert.equal(result.workers, null, "failed read → null, not []");
  assert.equal(result.checkStatus.workers, "unknown");
});

// FB-C: schema enforces maxItems via shared SSOT (prove caps are consistent).
test("M11-8-FBC: ACTIVE_RUNS_CAP is exported and finite (workers has no artificial cap)", async () => {
  const { ACTIVE_RUNS_CAP, WORKERS_CAP } = await import("../../src/application/leadPreflight.js");
  assert.equal(typeof ACTIVE_RUNS_CAP, "number");
  assert.ok(ACTIVE_RUNS_CAP > 0 && ACTIVE_RUNS_CAP <= 50, "reasonable cap");
  // 决定 0129（会审修正）：workers 不设比原 registry_list 更紧的上限——原工具
  // 返回全部有效席位，registry 本身也没有条目数上限。
  assert.equal(WORKERS_CAP, undefined, "no WORKERS_CAP export (no artificial worker cap)");
});

// FB-C2: workers are NOT truncated (same boundary as the former registry_list).
test("M11-8-FBC2: workers are returned in full — no artificial truncation", async () => {
  const TOTAL = 100;
  const many = Array.from({ length: TOTAL }, (_, i) => ({
    id: `w${i}`, backend: "claude-code", model: "m", certification: null,
    credentialAvailability: "not_required", cwd: "/A", missingCredentialEnvNames: [],
  }));
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "d".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => many,
  });
  assert.equal(result.workers.length, TOTAL, "every valid worker is returned");
  assert.equal(result.warnings.some((w) => /truncated/i.test(w)), false, "no truncation warning");
});

// ===== Final evidence: real MCP handler behavior (not just application-layer) =====

// FE-1: real MCP lead_preflight with registry failure → exactly 1 read, workers=null.
test("M11-8-FE1: MCP handler reads registry exactly ONCE on failure (real transport)", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-fe1-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m118-fe1-ws-"));
  try {
    makeGitRepo(ws);
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: ws } });
    let readCount = 0;
    const server = createWaoMcpServer({
      registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader,
      getRegistryInventoryFn: async () => { readCount += 1; throw new Error("snapshot failed"); },
    });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(readCount, 1, "registry read exactly once via real MCP handler");
      assert.equal(parsed.workers, null, "failed read → null via MCP");
      assert.equal(parsed.checkStatus.workers, "unknown");
      assert.equal(parsed.complete, false);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

test("M11-8-FE4: lead_preflight outputSchema maxItems matches SSOT caps (workers uncapped)", async () => {
  const { ACTIVE_RUNS_CAP } = await import("../../src/application/leadPreflight.js");
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-fe4-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const { tools } = await client.listTools();
      const t = tools.find((x) => x.name === "lead_preflight");
      assert.ok(t.outputSchema, "output schema declared");
      const schema = t.outputSchema;
      // .nullable() serializes as anyOf; the array branch is anyOf[0].
      // 决定 0129（会审修正）：workers 与原 registry_list 同边界——schema 不设 max。
      const workersSchema = schema.properties?.workers;
      const workersArr = workersSchema?.anyOf ? workersSchema.anyOf[0] : workersSchema;
      assert.equal(workersArr?.maxItems, undefined, "workers array has no artificial maxItems");
      const activeRunsSchema = schema.properties?.activeRuns;
      const activeRunsArr = activeRunsSchema?.anyOf ? activeRunsSchema.anyOf[0] : activeRunsSchema;
      assert.equal(activeRunsArr?.maxItems, ACTIVE_RUNS_CAP, `activeRuns.maxItems === ACTIVE_RUNS_CAP (${ACTIVE_RUNS_CAP})`);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// 决定 0129（第 134 批会审修正）：workers 与原 registry_list 同边界——MCP 面
// 真实调用返回全部有效席位（此例 70 > 旧 WORKERS_CAP=64），无截断 warning。
test("M11-8-FE5: real MCP lead_preflight returns EVERY valid worker (no 64 cap over the wire)", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-fe5-"));
  try {
    makeGitRepo(dir);
    const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [
      `w${i}`, { backend: "claude-code", cwd: dir },
    ]));
    const reg = makeRegistry(dir, many);
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: dir } });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.workers.length, 70, "every valid worker is returned over the wire");
      assert.equal(parsed.warnings.some((w) => /truncated/i.test(w)), false, "no truncation warning");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// 决定 0129（第 134 批会审修）：listRuns 的工作区复证失败必须被 preflight
// 投影为 null/unknown（绝不零条 + complete:true）。这里走真实 listRuns 的
// 失败标记路径（仅注入一个必抛的 verifier 工厂）。
test("M11-8-FE6: real listRuns authority failure → activeRuns/recentRuns null (never an empty list)", async () => {
  const { aggregateLeadPreflight } = await import("../../src/application/leadPreflight.js");
  const { listRuns } = await import("../../src/application/runList.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-fe6-"));
  try {
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "a".repeat(40), dirty: false },
      registryPath: join(dir, "agents.json"),
      runDir: dir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: (args) => listRuns({
        ...args,
        createWorkspaceVerifierFn: () => { throw new Error("unprovable authority"); },
      }),
      recentRuns: { limit: 5 },
    });
    assert.equal(result.activeRuns, null, "active-run section is unknown, not empty");
    assert.equal(result.checkStatus.activeRuns, "unknown");
    assert.equal(result.recentRuns, null, "requested but unreadable → null (never an empty list)");
    assert.ok(result.warnings.filter((w) => /could not be read/.test(w)).length >= 2,
      "both sections report the read failure honestly");
  } finally { cleanupDir(dir); }
});

// ===== M12-15: stale active-run truth projection =====
//
// lead_preflight consumes the single shared listRuns projection (activeOnly:true)
// and counts ONLY proven-active runs in activeRunCount. Non-terminal runs that
// lack a fresh owner heartbeat are NOT counted active and are NOT inferred
// failed/dead/stopped — they are exposed as unresolvedRunCount plus an advisory
// observation, so an empty activeRuns list is never mistaken for a clean
// workspace. These tests drive the aggregator's listRunsFn directly; the
// matching listRuns behavior is pinned in runsList*.test.js.

const PRE_NOW = 1_700_000_000_000;

function preEvents(runId, cwd) {
  const ts = "2026-07-01T00:00:00Z";
  return [
    { type: "run.started", runId, agentId: "w", ts, seq: 1 },
    { type: "run.background_submitted", runId, agentId: "w", cwd, background: true, ts, seq: 2 },
    { type: "run.state_change", runId, agentId: "w", from: "pending", to: "running", reason: "go", ts, seq: 3 },
  ];
}

function preVerifier(authorizedRoot) {
  return (events) => {
    const cwd = events.find((e) => e.type === "run.background_submitted")?.cwd;
    if (cwd !== authorizedRoot) throw new Error("workspace mismatch");
    return { authorized: true, ownershipCwd: cwd };
  };
}

// PRE-01: activeRunCount counts only proven active; unresolvedRunCount exposed separately.
test("M12-15-PRE-01: activeRunCount counts only proven active; unresolvedRunCount exposed", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({
      runs: [{
        runId: "run_active", agentId: "w", state: "running", terminal: false, updatedAt: null,
        activityStatus: "active", activityBasis: "fresh_owner_heartbeat",
      }],
      matchedCount: 1,
      unresolvedCount: 4, // the four stale June transcripts
    }),
  });
  assert.equal(result.activeRunCount, 1, "only proven-active runs count");
  assert.equal(result.unresolvedRunCount, 4, "unresolved runs exposed separately (not counted active)");
  assert.equal(result.activeRuns.length, 1);
  assert.equal(result.checkStatus.activeRuns, "observed");
});

// PRE-02: unresolved runs produce an advisory observation (omitted + do not prove failure/stop).
test("M12-15-PRE-02: unresolved runs → advisory observation (omitted from activeRuns; not failure/stop)", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "b".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 4 }),
  });
  assert.equal(result.activeRunCount, 0, "no proven-active run");
  assert.equal(result.unresolvedRunCount, 4);
  assert.ok(result.observations.some((o) => /unresolved/i.test(o)), "observation mentions unresolved");
  assert.ok(
    result.observations.some((o) => /omitted from activeRuns/i.test(o) && /do not prove failure or stop/i.test(o)),
    "observation states unresolved runs were omitted and do not prove failure or stop",
  );
});

// PRE-03: no unresolved advisory when unresolvedRunCount is 0.
test("M12-15-PRE-03: no unresolved advisory observation when unresolvedRunCount is 0", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "c".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
  });
  assert.equal(result.unresolvedRunCount, 0);
  assert.ok(!result.observations.some((o) => /unresolved/i.test(o)), "no unresolved advisory when zero");
});

// PRE-04: listRuns failure → activeRuns=null + unresolvedRunCount=null (unknown, not faked 0).
test("M12-15-PRE-04: listRuns failure → activeRuns=null + unresolvedRunCount=null (unknown, not faked 0)", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "d".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => { throw new Error("simulated runs_list failure"); },
  });
  assert.equal(result.activeRuns, null);
  assert.equal(result.activeRunCount, null);
  assert.equal(result.unresolvedRunCount, null, "unknown is null, NOT faked 0");
  assert.equal(result.checkStatus.activeRuns, "unknown");
});

// ===== M12-19: recovery truth in the lead_preflight workspace projection =====

// PRE-A: bound workspace → unboundReason projects null (never a string when bound).
test("M12-19-PRE-A: bound workspace → unboundReason=null", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
  });
  assert.equal(result.workspace.bound, true);
  assert.equal(result.workspace.unboundReason, null);
});

// PRE-B: every closed-set unboundReason projects verbatim (truthful passthrough).
test("M12-19-PRE-B: each closed-set unboundReason projects verbatim", async () => {
  for (const reason of ["server_config_git_proof_failed", "no_workspace_authority"]) {
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: false, unboundReason: reason },
      registryPath: "/r.json", runDir: "/runs",
      getRegistryInventoryFn: async () => [],
    });
    assert.equal(result.workspace.bound, false);
    assert.equal(result.workspace.unboundReason, reason, `verbatim: ${reason}`);
    assert.equal(result.workspace.source, null);
    assert.equal(result.workspace.gitHead, null);
    assert.equal(result.workspace.dirty, null);
  }
});

// PRE-C: caller-supplied {bound:false} WITHOUT unboundReason (legacy shape) →
// null, never a fabricated value.
test("M12-19-PRE-C: absent unboundReason → null (never fabricated)", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => [],
  });
  assert.equal(result.workspace.bound, false);
  assert.equal(result.workspace.unboundReason, null);
});

// PRE-F: a dependency-injected or malformed reason OUTSIDE the closed set
// fails closed at the application boundary to null — never returned verbatim,
// never rendered as dynamic text (unknown, not fabricated).
test("M12-19-PRE-F: unknown unboundReason fails closed to null at the application boundary", async () => {
  for (const unknown of ["not_in_closed_set", 42, { code: "x" }, ""]) {
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: false, unboundReason: unknown },
      registryPath: "/r.json", runDir: "/runs",
      getRegistryInventoryFn: async () => [],
    });
    assert.equal(result.workspace.bound, false, `still known-unbound for ${JSON.stringify(unknown)}`);
    assert.equal(result.workspace.unboundReason, null, `fails closed to null for ${JSON.stringify(unknown)}`);
  }
});

// PRE-E: real MCP — fresh unbound server → workspace.unboundReason=no_workspace_authority.
test("M12-19-PRE-E: real MCP — fresh unbound → unboundReason=no_workspace_authority", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m1219-pree-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.workspace.bound, false);
      assert.equal(parsed.workspace.unboundReason, "no_workspace_authority");
      assert.ok(!res.isError, "recovery fact is a payload field, never an error");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// PRE-05: end-to-end composition with the REAL listRuns — stale June runs are
// unresolved, only the fresh-heartbeat run counts as active.
test("M12-15-PRE-05: real listRuns composition — activeRunCount excludes stale June runs", async () => {
  const { listRuns } = await import("../../src/application/runList.js");
  const ROOT = "C:\\Target\\Repo";
  const active = "run_20260601120000001juneA";
  const stale = "run_20260601120000002juneB";
  const runDir = mkdtempSync(join(tmpdir(), "wao-m1215-pre05-"));
  try {
    writeFileSync(join(runDir, `${active}.jsonl`), "", "utf8");
    writeFileSync(join(runDir, `${stale}.jsonl`), "", "utf8");
    const eventsByFile = new Map([
      [`${active}.jsonl`, preEvents(active, ROOT)],
      [`${stale}.jsonl`, preEvents(stale, ROOT)],
    ]);
    const livenessMap = {
      [active]: { fresh: true, heartbeatAt: PRE_NOW - 500 },
      [stale]: { fresh: false, heartbeatAt: PRE_NOW - 99999 },
    };
    const livenessFn = (runDir, runId, now) => livenessMap[runId] ?? { fresh: false, heartbeatAt: null };
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: ROOT, gitHead: "e".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: (args) => listRuns({
        ...args,
        nowMs: PRE_NOW,
        checkLivenessFn: livenessFn,
        readTranscriptFn: async (p) => eventsByFile.get(basename(p)),
        createWorkspaceVerifierFn: () => preVerifier(ROOT),
      }),
    });
    assert.equal(result.activeRunCount, 1, "only the fresh-heartbeat run is active");
    assert.equal(result.unresolvedRunCount, 1, "the stale June run is unresolved");
    assert.equal(result.activeRuns.length, 1);
    assert.equal(result.activeRuns[0].runId, active);
    assert.ok(result.observations.some((o) => /unresolved/i.test(o)), "advisory observation present");
  } finally { cleanupDir(runDir); }
});

// =====================================================================
// M12-25 (Outcome 1): lead_preflight surfaces a PARTIAL worker inventory.
//
// When the registry is readable but has a malformed/unsupported entry,
// lead_preflight must NOT hide the healthy workers. It returns the VALID
// workers with checkStatus.workers="warning" (→ complete=false) plus the SAME
// bounded safe per-entry issue facts as registry_list (single shared read).
// A true empty valid registry stays observed/complete. Zero valid entries WITH
// issues is warning/complete=false — it is NOT an observed-clean empty registry.
// =====================================================================

test("M12-25-PRE-1: partial inventory → workers=warning, complete=false, valid workers + issues shown (single read)", async () => {
  let readCount = 0;
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => {
      readCount += 1;
      return {
        agents: [{ id: "good", backend: "claude-code", model: "m", reasoningEffort: null, certification: null, credentialAvailability: "not_required", cwd: "/A", missingCredentialEnvNames: [] }],
        issues: [{ code: "invalid_configuration", agentId: "broken" }],
        issuesTruncated: false,
      };
    },
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  });
  assert.equal(readCount, 1, "registry read exactly once");
  assert.equal(result.checkStatus.workers, "warning", "issues present → warning");
  assert.equal(result.complete, false, "issues present → not complete");
  assert.equal(result.workers.length, 1, "valid worker shown");
  assert.equal(result.workers[0].id, "good");
  assert.ok(Array.isArray(result.registryIssues), "registryIssues exposed");
  assert.equal(result.registryIssues.length, 1);
  assert.equal(result.registryIssues[0].agentId, "broken");
  assert.equal(result.registryIssuesTruncated, false);
});

test("M12-25-PRE-2: empty valid registry (no issues) → workers=observed, complete", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "b".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => ({ agents: [], issues: [], issuesTruncated: false }),
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  });
  assert.equal(result.checkStatus.workers, "observed", "observed-clean empty");
  assert.equal(result.complete, true, "observed-clean empty → complete (contrast with issues present)");
  assert.deepEqual(result.registryIssues, []);
  assert.equal(result.registryIssuesTruncated, false);
});

test("M12-25-PRE-3: zero valid entries WITH issues → warning, complete=false (NOT observed-clean empty)", async () => {
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "c".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => ({
      agents: [],
      issues: [{ code: "invalid_configuration", agentId: "broken" }],
      issuesTruncated: false,
    }),
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  });
  assert.equal(result.checkStatus.workers, "warning", "issues present → warning, NOT observed");
  assert.equal(result.complete, false, "NOT complete — distinct from an observed-clean empty registry");
  assert.deepEqual(result.workers, [], "no valid workers");
  assert.equal(result.registryIssues.length, 1, "issue facts surfaced");
});

test("M12-25-PRE-4: real MCP lead_preflight with a real malformed registry → warning + complete=false + valid worker", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-pre4-"));
  const ws = mkdtempSync(join(tmpdir(), "wao-m1225-pre4-ws-"));
  try {
    makeGitRepo(ws);
    const reg = makeRegistry(dir, {
      good: { backend: "claude-code", cwd: ws, model: { id: "glm-5.2" } },
      broken: { cwd: ws }, // missing backend → invalid_configuration
    });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: { expectedWorkspaceRoot: ws } });
      assert.equal(res.isError, undefined, "partial inventory is a normal result");
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.checkStatus.workers, "warning", "warning because one entry is malformed");
      assert.equal(parsed.complete, false, "not complete because the workers section is a warning");
      assert.equal(parsed.workers.length, 1, "the valid worker is NOT hidden");
      assert.equal(parsed.workers[0].id, "good");
      assert.ok(Array.isArray(parsed.registryIssues) && parsed.registryIssues.length === 1, "same safe issue facts as registry_list");
      assert.equal(parsed.registryIssues[0].agentId, "broken");
      assert.equal(parsed.registryIssuesTruncated, false);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); cleanupDir(ws); }
});

test("M12-25-PRE-5: lead_preflight outputSchema declares registryIssues + registryIssuesTruncated + closed codes", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-pre5-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({ registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader });
    const client = await buildClient(server);
    try {
      const { tools } = await client.listTools();
      const t = tools.find((x) => x.name === "lead_preflight");
      const schemaText = JSON.stringify(t.outputSchema);
      assert.ok(/registryIssues/.test(schemaText), "outputSchema declares registryIssues");
      assert.ok(/registryIssuesTruncated/.test(schemaText), "outputSchema declares registryIssuesTruncated");
      assert.ok(/invalid_id/.test(schemaText), "closed code invalid_id in schema");
      assert.ok(/invalid_configuration/.test(schemaText), "closed code invalid_configuration in schema");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// M12-25-PRE-6: a malicious/injected resolver passes >REGISTRY_ISSUES_CAP issues
// WITH issuesTruncated:false plus leak-bait fields. The shared SSOT projector must
// bound it to the cap, set issuesTruncated=true, strip every injected field, keep
// only the closed code set + canonical agentId-or-null — and STILL return the
// valid worker (bounded partial result, NOT a whole-registry error).
test("M12-25-PRE-6: injected >cap issues with issuesTruncated:false → bounded partial (cap + truncate + sanitize), valid worker preserved", async () => {
  const over = REGISTRY_ISSUES_CAP + 5;
  const injectedIssues = Array.from({ length: over }, (_, i) => ({
    // Closed-set code for even indices; an out-of-set injection for odd ones.
    code: i % 2 === 0 ? "invalid_configuration" : "EVIL_OUT_OF_SET_CODE",
    // Canonical id for some; a non-canonical injection for others (must null out).
    agentId: i % 3 === 0 ? "coder_low" : "NOT CANONICAL!!",
    // Leak bait — must NEVER survive the projection.
    rawError: `/secret/path/${i} apiKey=sk-leak-${i}`,
    path: `/etc/${i}`,
    config: { secret: i },
  }));
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/A", gitHead: "d".repeat(40), dirty: false },
    registryPath: "/r.json", runDir: "/runs",
    getRegistryInventoryFn: async () => ({
      agents: [{ id: "good", backend: "claude-code", model: "m", reasoningEffort: null, certification: null, credentialAvailability: "not_required", cwd: "/A", missingCredentialEnvNames: [] }],
      issues: injectedIssues,
      issuesTruncated: false,
    }),
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  });
  // Bounded partial result, NOT a whole-registry error.
  assert.equal(result.checkStatus.workers, "warning", "issues present → warning");
  assert.equal(result.complete, false, "not complete");
  assert.equal(result.workers.length, 1, "the one VALID worker is preserved (not erased)");
  assert.equal(result.workers[0].id, "good");
  // Cap enforced even though the source lied with issuesTruncated:false.
  assert.equal(result.registryIssues.length, REGISTRY_ISSUES_CAP, "capped at REGISTRY_ISSUES_CAP");
  assert.equal(result.registryIssuesTruncated, true, "over-cap input reports truncation despite source false");
  // Every surviving issue is the safe shape only: closed code + canonical id-or-null.
  for (const issue of result.registryIssues) {
    assert.ok(REGISTRY_ISSUE_CODES.includes(issue.code), `code in closed set: ${issue.code}`);
    assert.ok(issue.agentId === null || isValidCanonicalAgentId(issue.agentId), "agentId canonical or null");
    assert.deepEqual(Object.keys(issue).sort(), ["agentId", "code"], "no injected field survives");
  }
  assert.ok(!JSON.stringify(result).includes("EVIL_OUT_OF_SET_CODE"), "out-of-set code never leaks");
  assert.ok(!JSON.stringify(result).includes("rawError"), "raw error text never leaks");
  assert.ok(!JSON.stringify(result).includes("sk-leak"), "credential bait never leaks");
});

// ═══════════════════════════════════════════════════════════════════════════
// TD-341（第 89 批 C2）：unresolved 候选 → runner 缺席证明 → open item 行。
// 证明一律注入桩（runnerGoneProbeFn），不跑真实进程扫描。
// ═══════════════════════════════════════════════════════════════════════════

const RG_WS = { bound: true, source: "call_target", root: "/repo", gitHead: "d".repeat(40), dirty: false };

// rgPreflightInput 的 listRunsFn 收到的调用参数（续修 7：断言候选上限用）。
const seenListRunsArgs = [];

/** 全过的证明 deps（settle 读器全桩；心跳读器桩不新鲜）。 */
function rgProofDeps({ eligible = true, refusal = "owner_fresh" } = {}) {
  return {
    heartbeatReader: () => ({ fresh: false }),
    ownerLeaseReader: () => ({ present: false }),
    identifyFn: async () => ({ verdict: "gone", basis: "pid_exited" }),
    runnerScanFn: async () => (eligible ? { alive: false } : { alive: true }),
    _refusalForTest: refusal,
  };
}

function rgPreflightInput({ candidates, probeFn, listResult } = {}) {
  return {
    workspaceBinding: RG_WS,
    registryPath: "/r.json",
    runDir: "/runs",
    getRegistryInventoryFn: async () => [],
    // 记下 listRunsFn 收到的调用参数，供断言候选上限（与 unresolvedCount 同一次
    // 扫描的口径——续修 7 补上此前只写在注释里的断言）。
    listRunsFn: async (args) => {
      seenListRunsArgs.push(args);
      return {
        runs: [], matchedCount: 0,
        unresolvedCount: (candidates ?? []).length,
        ...(candidates ? { unresolvedCandidates: candidates } : {}),
        ...(listResult ?? {}),
      };
    },
    ...(probeFn !== undefined ? { runnerGoneProbeFn: probeFn } : {}),
    // 非 null 对象即开证明段；读器全桩（缺省探针也不会起真实进程扫描）。
    runnerGoneDeps: rgProofDeps(),
    // 确定性：本节与 0113 open items 同判法，worker 上下文抑制——显式注入非 worker。
    workerContextFn: () => null,
    // 第 147 批：候选探针的夹具根 "/repo" 不是真仓库；0113 的待收口收集器现在会把
    // "分支账读不出"作为一行事实报出来（不再静默省略）。本节只测 runner 缺席证明，
    // 把 open items 收集器注入为空，两条来源互不干扰。
    openItemsFn: async () => [],
  };
}

test("TD-341-C2: 候选经证明成立 → 一条 open item 行（固定模板 + runId 清单 + 结算命令形状）", async () => {
  const probeCalls = [];
  const result = await aggregateLeadPreflight(rgPreflightInput({
    candidates: [
      { runId: "run_gone_a", updatedAt: "2026-11-08T09:00:00.000Z" },
      { runId: "run_alive_b", updatedAt: "2026-11-08T08:00:00.000Z" },
    ],
    probeFn: async ({ runId }) => {
      probeCalls.push(runId);
      return { gone: runId === "run_gone_a" };
    },
  }));
  // 续修 7：listRunsFn 收到候选上限（UNRESOLVED_RUNNER_GONE_CANDIDATES_CAP 同源）。
  assert.equal(seenListRunsArgs.at(-1)?.unresolvedCandidatesCap, UNRESOLVED_RUNNER_GONE_CANDIDATES_CAP,
    "listRuns 收到 unresolvedCandidatesCap（同一次扫描有界保留候选）");
  assert.deepEqual(probeCalls, ["run_gone_a", "run_alive_b"], "逐个串行探测");
  const lines = result.observations.filter((o) => o.startsWith("open item: "));
  assert.equal(lines.length, 1, "恰好一条 open item 行");
  assert.equal(lines[0],
    "open item: 1 run(s) proven to have no WAO process that can still drive them (owner heartbeat gone, no runner process on this machine): run_gone_a. "
    + "Settling is the Lead's decision - first dry-run wao runs settle --run-id <id> --reason-file <file>, then add --apply.",
    "固定英文模板 + runId 清单 + 结算命令形状");
  assert.ok(lines[0].length <= 512, "≤512 字符（observations wire 上限）");
  // facts only：不动 checkStatus/complete。
  assert.equal(result.checkStatus.activeRuns, "observed");
  assert.equal(result.complete, true);
});

test("TD-341-C2: 证明都不成立 / 无候选 / 缺注入 → 无 open item 行；行为逐字节同旧", async () => {
  const allAlive = await aggregateLeadPreflight(rgPreflightInput({
    candidates: [{ runId: "run_alive_x", updatedAt: null }],
    probeFn: async () => ({ gone: false }),
  }));
  assert.equal(allAlive.observations.filter((o) => o.startsWith("open item: ")).length, 0);
  // 无候选（注入的 listRunsFn 不返回该字段——旧形状）。
  const noCandidates = await aggregateLeadPreflight(rgPreflightInput({ candidates: null }));
  assert.equal(noCandidates.observations.filter((o) => o.startsWith("open item: ")).length, 0);
  // 缺 runnerGoneDeps 注入（undefined）→ 整段省略（advisory）；传了对象就进证明段。
  const noDeps = await aggregateLeadPreflight({
    ...rgPreflightInput({ candidates: [{ runId: "run_gone_y", updatedAt: null }] }),
    runnerGoneDeps: undefined,
  });
  assert.equal(noDeps.observations.filter((o) => o.startsWith("open item: ")).length, 0);
});

test("TD-341-C2: worker 上下文抑制（WAO 不向 worker 投影 Lead 收口事项）", async () => {
  const result = await aggregateLeadPreflight({
    ...rgPreflightInput({
      candidates: [{ runId: "run_gone_w", updatedAt: null }],
      probeFn: async () => ({ gone: true }),
    }),
    workerContextFn: () => ({ kind: "worker" }),
  });
  assert.equal(result.observations.filter((o) => o.startsWith("open item: ")).length, 0, "worker 上下文不出 open item 行");
});

// 续修 6（二轮会审）：Section 3b 的串行证明受 RUNNER_GONE_PREFLIGHT_BUDGET_MS
// 总预算约束——桩探针每次推进假时钟 15 秒，预算 20 秒 → 只证明前两个候选；未证明
// 的候选不列入 open item 行，也不另加任何行或字段。
test("TD-341-续修6: 预算用尽即停——假时钟每次 +15s，只证明前两个候选", async () => {
  let clock = 1000;
  const probed = [];
  const result = await aggregateLeadPreflight({
    ...rgPreflightInput({
      candidates: [
        { runId: "run_gone_b1", updatedAt: "2026-11-08T09:00:00.000Z" },
        { runId: "run_alive_b2", updatedAt: "2026-11-08T08:00:00.000Z" },
        { runId: "run_gone_b3", updatedAt: "2026-11-08T07:00:00.000Z" },
        { runId: "run_alive_b4", updatedAt: "2026-11-08T06:00:00.000Z" },
      ],
      probeFn: async ({ runId }) => {
        probed.push(runId);
        clock += 15000; // 每次证明推进假时钟 15 秒
        return { gone: runId.startsWith("run_gone") };
      },
    }),
    runnerGoneNowFn: () => clock,
  });
  assert.deepEqual(probed, ["run_gone_b1", "run_alive_b2"], "预算 20s：第三个候选开始前（已用 30s）用尽，只证明前两个");
  const lines = result.observations.filter((o) => o.startsWith("open item: "));
  assert.equal(lines.length, 1, "仍恰一条 open item 行");
  assert.ok(lines[0].includes("run_gone_b1"), "已证明的列入");
  assert.ok(!lines[0].includes("run_gone_b3"), "预算内未证明的不列入");
  assert.ok(!lines[0].includes("run_alive_b4"));
  // 不另加任何行或字段：checkStatus/complete 不动。
  assert.equal(result.checkStatus.activeRuns, "observed");
  assert.equal(result.complete, true);
});

// ===== 第 242a 批：没了结的失败会审 =====

const API_529 = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
const seatEvents = (runId, { failed = false, answered = false, offsetSec = 0 } = {}) => {
  const at = (s) => new Date(Date.UTC(2026, 11, 7, 9, 50, s + offsetSec)).toISOString();
  const events = [
    { type: "run.submitted", runId, agentId: "sol", seq: 1, ts: at(0) },
    { type: "run.state_change", from: "pending", to: "running", runId, agentId: "sol", seq: 2, ts: at(1) },
  ];
  if (failed) {
    events.push(
      { type: "run.event", kind: "message", role: "assistant", runId, agentId: "sol", seq: 3, ts: at(2), parts: [{ type: "text", text: API_529 }] },
      { type: "run.error", phase: "wait", error: API_529, runId, agentId: "sol", seq: 4, ts: at(3) },
      { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", runId, agentId: "sol", seq: 5, ts: at(3) },
    );
  } else {
    if (answered) {
      events.push({ type: "run.event", kind: "message", role: "assistant", runId, agentId: "sol", seq: 3, ts: at(2), parts: [{ type: "text", text: "Q1: PASS\n证据充分。" }] });
    }
    events.push({ type: "run.state_change", from: "running", to: "completed", reason: "done", runId, agentId: "sol", seq: 4, ts: at(3) });
  }
  return events;
};
const writeSeatRun = (runDir, runId, opts) => {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, `${runId}.jsonl`), `${seatEvents(runId, opts).map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
};
const writeConsultRecord = (ws, consultId, record) => {
  const dir = join(ws, ".wao", "runs", "consults");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${consultId}.json`), JSON.stringify({ consultId, questions: [], budgetMs: 1000, ...record }, null, 2), "utf8");
};

test("第 242a 批第 2 轮：最近 24 小时有失败席位、又没有成功跟进的会审 → lead_preflight 分行给出全部失败席位、可照抄的重发与每席一条关闭命令", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-consult-failures-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  try {
    mkdirSync(ws, { recursive: true });
    writeSeatRun(runDir, "run_seat_failed", { failed: true });
    writeConsultRecord(ws, "consult_20261207095000000failed", {
      createdAt: new Date(now - 2 * 3600_000).toISOString(),
      reviewedRunId: "run_under_review",
      declaredFields: { Q1: ["PASS", "FIX_FIRST"] },
      seats: [{ agentId: "seat_a", runId: "run_seat_failed", runState: "completed" }],
    });
    const invoke = () => aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
      // 测试进程本身就在 .wao-worktrees 里：显式声明"Lead 主检出语境"，让会审段照常收集。
      workerContextFn: () => null,
    });
    const first = await invoke();
    const lines = first.observations.filter((line) => line.includes("consult_20261207095000000failed"));
    assert.ok(lines.length >= 2, "头部 + 重发各一行（关闭行按 runId 单列）");
    assert.match(lines[0], /had 1 failed seat\(s\) with no successful follow-up round/, "说清是哪一场、为什么还在");
    assert.match(lines[0], /seat_a=run_seat_failed\(overloaded\)/, "失败的席位 + 诊断闭集原因码");
    const resend = first.observations.find((line) => line.startsWith("open item: resend only them: "));
    assert.ok(resend !== undefined, "重发命令单独一行");
    assert.match(resend, /wao consult run <brief file> --seats seat_a --follows consult_20261207095000000failed --reviewed-run run_under_review --fields Q1=PASS,FIX_FIRST$/, "任务书路径用占位符；席位 / 被审 run / 字段齐全");
    const close = first.observations.find((line) => line.startsWith("open item: close the seat lineage: ") && line.includes("--run-id run_seat_failed "));
    assert.equal(close, "open item: close the seat lineage: wao runs lineage-close --run-id run_seat_failed --reason-file <file> (dry run shows the plan; add --apply)", "每席一条完整关闭命令");
    for (const line of lines) {
      assert.ok(!line.includes(ws), "观察行不含工作区绝对路径");
      assert.ok(line.length <= 512, `行不超 512 字符：${line.length}`);
    }
    assert.equal(first.complete, true, "会审段是 advisory：不影响 complete");

    // 四席失败：--seats 列全部（不截成 (+N more)），关闭命令每席一条、不截断。
    for (const suffix of ["b", "c", "d"]) writeSeatRun(runDir, `run_seat_failed_${suffix}`, { failed: true });
    writeConsultRecord(ws, "consult_20261207095000000four", {
      createdAt: new Date(now - 2 * 3600_000).toISOString(),
      seats: ["a", "b", "c", "d"].map((suffix) => ({ agentId: `seat_${suffix}`, runId: suffix === "a" ? "run_seat_failed" : `run_seat_failed_${suffix}`, runState: "failed" })),
    });
    const four = await invoke();
    const fourLines = four.observations.filter((line) => line.includes("consult_20261207095000000four"));
    const fourResend = fourLines.find((line) => line.startsWith("open item: resend only them: "));
    assert.match(fourResend, /--seats seat_a,seat_b,seat_c,seat_d /, "全部失败席位都在 --seats 里");
    assert.ok(!fourLines.some((line) => line.includes("more)")), "不写 (+N more)");
    const fourCloses = four.observations.filter((line) => line.startsWith("open item: close the seat lineage: "));
    assert.ok(fourCloses.length >= 4, "每个失败席位一条关闭命令");
    for (const suffix of ["a", "b", "c", "d"]) {
      const runId = suffix === "a" ? "run_seat_failed" : `run_seat_failed_${suffix}`;
      assert.ok(fourCloses.some((line) => line.includes(`--run-id ${runId} `)), `${runId} 的关闭命令在场`);
    }
    for (const line of fourLines) assert.ok(line.length <= 512, `行不超 512 字符：${line.length}`);

    // 跟进的一轮有同名席位成功作答 → 旧失败已了结，不再列。
    writeSeatRun(runDir, "run_seat_retried", { answered: true, offsetSec: 60 });
    writeConsultRecord(ws, "consult_20261207095500000retry", {
      createdAt: new Date(now - 3600_000).toISOString(),
      follows: "consult_20261207095000000failed",
      reviewedRunId: "run_under_review",
      seats: [{ agentId: "seat_a", runId: "run_seat_retried", runState: "completed" }],
    });
    const second = await invoke();
    assert.equal(second.observations.filter((line) => line.includes("consult_20261207095000000failed")).length, 0, "成功跟进后不再列");

    // 过了 24 小时窗口的旧失败：不在这一段（交给看板历史页"过期未处理"）。
    writeConsultRecord(ws, "consult_20261205000000000stale", {
      createdAt: new Date(now - 30 * 3600_000).toISOString(),
      seats: [{ agentId: "seat_a", runId: "run_seat_failed", runState: "failed" }],
    });
    const third = await invoke();
    assert.equal(third.observations.filter((line) => line.includes("consult_20261205000000000stale")).length, 0);
  } finally {
    cleanupDir(dir);
  }
});

// ===== 242a 第 2 轮：preflight 与看板共用"旧失败了结没有"的判定 =====

const TIMED_BASE = Date.UTC(2026, 11, 7, 9, 0, 0);
const timedSeatRun = (runDir, runId, { state = "completed", atSec = 0, text = "", lineageClosed = false } = {}) => {
  const ts = (sec) => new Date(TIMED_BASE + sec * 1000).toISOString();
  const events = [
    { type: "run.submitted", runId, agentId: "sol", seq: 1, ts: ts(0) },
    { type: "run.state_change", from: "pending", to: "running", runId, agentId: "sol", seq: 2, ts: ts(1) },
  ];
  let seq = 2;
  if (text.length > 0) {
    seq += 1;
    events.push({ type: "run.event", kind: "message", role: "assistant", runId, agentId: "sol", seq, ts: ts(atSec - 1), parts: [{ type: "text", text }] });
  }
  seq += 1;
  events.push({ type: "run.state_change", from: "running", to: state, reason: "done", runId, agentId: "sol", seq, ts: ts(atSec) });
  if (lineageClosed) {
    seq += 1;
    events.push({ type: "run.lineage_closed", runId, rootRunId: runId, reason: "dropped", agentId: "sol", seq, ts: ts(atSec + 10) });
  }
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, `${runId}.jsonl`), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
};

test("R2-4（242a）: 跟进先答完、原席位后失败 → preflight 仍列旧失败；失败席位根上 lineage-close → 旧失败了结、不再列（与看板一致）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-consult-verdict-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  try {
    mkdirSync(ws, { recursive: true });
    // 旧席位：在 TIMED_BASE+300s 失败。
    timedSeatRun(runDir, "run_old_seat", { state: "failed", atSec: 300, text: API_529 });
    writeConsultRecord(ws, "consult_20261207090000000old01", {
      createdAt: new Date(now - 2 * 3600_000).toISOString(),
      seats: [{ agentId: "seat_a", runId: "run_old_seat", runState: "failed" }],
    });
    // 跟进轮：同名席位在 TIMED_BASE+100s 就答完（早于旧席位失败）。
    timedSeatRun(runDir, "run_early_answer", { state: "completed", atSec: 100, text: "Q1: PASS\n证据充分。" });
    writeConsultRecord(ws, "consult_20261207091000000early", {
      createdAt: new Date(now - 90 * 60_000).toISOString(),
      follows: "consult_20261207090000000old01",
      seats: [{ agentId: "seat_a", runId: "run_early_answer", runState: "completed" }],
    });
    const invoke = () => aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
      workerContextFn: () => null,
    });
    const first = await invoke();
    assert.ok(first.observations.some((line) => line.includes("consult_20261207090000000old01")),
      "跟进在失败之前结束：不算成功跟进，旧失败仍列（看板同一判定也是 open）");

    // 给旧席位的谱系根补 run.lineage_closed → 两处都算了结。
    timedSeatRun(runDir, "run_old_seat", { state: "failed", atSec: 300, text: API_529, lineageClosed: true });
    const second = await invoke();
    assert.equal(second.observations.filter((line) => line.includes("consult_20261207090000000old01")).length, 0,
      "谱系关闭后 preflight 不再列（看板 resolved / lineage_closed）");
  } finally {
    cleanupDir(dir);
  }
});

// ===== 242a 第 3 轮（opus 必改 2）：会审失败段不得把整份 preflight 拖垮 =====

const manyFields = () => Object.fromEntries([...Array(9)].map((_, i) => [`Q${i + 1}`, ["PASS", "PASS_WITH_NOTES", "FIX_FIRST"]]));
const preflightInvoke = (ws, runDir) => aggregateLeadPreflight({
  workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
  registryPath: "/r.json", runDir,
  getRegistryInventoryFn: async () => [],
  listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  workerContextFn: () => null,
});

// ===== 第 269 批：交付审查会审的失败席位，被审交付已有结论（subject_settled）=====

const SUBJECT_BASE = "b".repeat(40);
const SUBJECT_DELIVERED = "d".repeat(40);
const subjectRef = (runId) => ({
  schemaVersion: 1, kind: "git_commit", runId, baseCommit: SUBJECT_BASE, deliveryCommit: SUBJECT_DELIVERED,
  branch: `wao/${runId}`, worktreePath: "D:/fake/wt", changedFiles: ["src/a.js"],
  verification: { status: "passed", commands: [], verifiedCommit: SUBJECT_DELIVERED, results: [] },
  acceptance: { status: "pending", reviewerType: "lead_agent" },
  integration: { status: "pending", targetCommit: null },
});
/**
 * 被审运行：交付验证通过，可在 TIMED_BASE+acceptedAtSec 被收下（合法裁决需要完整交付事实：
 * created / outcome 带同一份 DeliveryRef，accepted 的 DeliveryRef 与其身份一致），
 * 也可在 TIMED_BASE+lineageClosedAtSec 记一条绑定自己的 run.lineage_closed。
 * acceptedTs 给的是裁决事件的原始 ts（测"时刻读不出"用；不覆盖 acceptedAtSec 的常规形态）。
 */
const writeReviewedRun = (runDir, runId, { acceptedAtSec = null, acceptedTs = undefined, lineageClosedAtSec = null } = {}) => {
  const ts = (sec) => new Date(TIMED_BASE + sec * 1000).toISOString();
  const ref = subjectRef(runId);
  const events = [
    { type: "run.submitted", runId, agentId: "coder", seq: 1, ts: ts(0) },
    { type: "run.state_change", from: "pending", to: "running", runId, agentId: "coder", seq: 2, ts: ts(1) },
    { type: "run.state_change", from: "running", to: "completed", runId, agentId: "coder", seq: 3, ts: ts(2) },
    { type: "run.delivery_created", runId, agentId: "coder", seq: 4, ts: ts(3), delivery: ref },
    { type: "run.delivery_verification_passed", runId, agentId: "coder", seq: 5, ts: ts(4), delivery: ref },
  ];
  if (acceptedAtSec !== null || acceptedTs !== undefined) {
    events.push({
      type: "run.delivery_accepted", runId, agentId: "coder", seq: 6,
      ts: acceptedTs === undefined ? ts(acceptedAtSec) : acceptedTs, deliveryCommit: SUBJECT_DELIVERED,
      delivery: { ...ref, acceptance: { status: "accepted", reviewerType: "lead_agent" } }, reason: "ok",
    });
  }
  if (lineageClosedAtSec !== null) {
    events.push({
      type: "run.lineage_closed", runId, rootRunId: runId, reason: "dropped", agentId: "coder",
      seq: events.length + 1, ts: ts(lineageClosedAtSec),
    });
  }
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, `${runId}.jsonl`), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
};
const reviewConsultRecord = (ws, consultId, reviewedRunId, seatRunId, createdAt) => writeConsultRecord(ws, consultId, {
  createdAt: createdAt.toISOString(),
  reviewedRunId,
  seats: [{ agentId: "seat_a", runId: seatRunId, runState: "failed" }],
});
/** TIMED_BASE 之后 sec 秒的 ISO 时刻（与 timedSeatRun 同一时钟）。 */
const at269 = (sec) => new Date(TIMED_BASE + sec * 1000).toISOString();
const writeRunFile = (runDir, runId, events) => {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, `${runId}.jsonl`), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
};
/** 谱系根：自己声明为根、已打包、已收口、未裁决。 */
const lineageRootRunEvents = (runId) => {
  const ref = subjectRef(runId);
  return [
    { type: "run.session_reuse", runId, agentId: "coder", seq: 1, ts: at269(0), mode: "run_lineage", turn: "first", rootRunId: runId },
    { type: "run.state_change", runId, agentId: "coder", seq: 2, ts: at269(1), from: "pending", to: "completed" },
    { type: "run.delivery_created", runId, agentId: "coder", seq: 3, ts: at269(2), delivery: ref },
    { type: "run.delivery_verification_passed", runId, agentId: "coder", seq: 4, ts: at269(3), delivery: ref },
  ];
};
/** 续修后代（已证明父边）：在 acceptedAtSec 被收下。 */
const lineageChildRunEvents = (childRunId, rootRunId, { acceptedAtSec = 400 } = {}) => {
  const ref = subjectRef(childRunId);
  return [
    { type: "run.background_submitted", runId: childRunId, agentId: "coder", seq: 1, ts: at269(50), continuation: true, parentRunId: rootRunId, rootRunId },
    { type: "run.session_reuse", runId: childRunId, agentId: "coder", seq: 2, ts: at269(51), mode: "run_lineage", turn: "resume", rootRunId },
    { type: "run.state_change", runId: childRunId, agentId: "coder", seq: 3, ts: at269(52), from: "pending", to: "completed" },
    { type: "run.delivery_created", runId: childRunId, agentId: "coder", seq: 4, ts: at269(53), delivery: ref },
    { type: "run.delivery_verification_passed", runId: childRunId, agentId: "coder", seq: 5, ts: at269(54), delivery: ref },
    {
      type: "run.delivery_accepted", runId: childRunId, agentId: "coder", seq: 6, ts: at269(acceptedAtSec),
      deliveryCommit: SUBJECT_DELIVERED, delivery: { ...ref, acceptance: { status: "accepted", reviewerType: "lead_agent" } }, reason: "ok",
    },
  ];
};
/** 坏转录：两条 run.delivery_rejected 绑定同一个交付（交付事实判 malformed）。 */
const doubleRejectedRunEvents = (runId) => {
  const ref = subjectRef(runId);
  const rejectedRef = { ...ref, acceptance: { status: "rejected", reviewerType: "lead_agent" } };
  return [
    { type: "run.state_change", runId, agentId: "coder", seq: 1, ts: at269(0), from: "pending", to: "completed" },
    { type: "run.delivery_created", runId, agentId: "coder", seq: 2, ts: at269(1), delivery: ref },
    { type: "run.delivery_verification_passed", runId, agentId: "coder", seq: 3, ts: at269(2), delivery: ref },
    { type: "run.delivery_rejected", runId, agentId: "coder", seq: 4, ts: at269(400), deliveryCommit: SUBJECT_DELIVERED, delivery: rejectedRef, reason: "no" },
    { type: "run.delivery_rejected", runId, agentId: "coder", seq: 5, ts: at269(500), deliveryCommit: SUBJECT_DELIVERED, delivery: rejectedRef, reason: "no again" },
  ];
};
/** 坏转录：根声明冲突，自己又带 run.lineage_closed。 */
const conflictingRootClosedRunEvents = (runId) => [
  { type: "run.background_submitted", runId, agentId: "coder", seq: 1, ts: at269(0), continuation: true, parentRunId: "run_root_one", rootRunId: "run_root_one" },
  { type: "run.session_reuse", runId, agentId: "coder", seq: 2, ts: at269(1), mode: "run_lineage", turn: "resume", rootRunId: "run_root_two" },
  { type: "run.state_change", runId, agentId: "coder", seq: 3, ts: at269(2), from: "pending", to: "completed" },
  { type: "run.lineage_closed", runId, agentId: "coder", seq: 4, ts: at269(400), rootRunId: runId, reason: "dropped" },
];
/** 未裁决的续修谱系（自指根）：过 supersessionCandidateGate，派生要吃预筛。 */
const candidateLineageRunEvents = (runId, index) => {
  const ref = subjectRef(runId);
  const base = 10 + index * 20;
  return [
    { type: "run.background_submitted", runId, agentId: "coder", seq: 1, ts: at269(base), background: true, deliveryRequested: true },
    { type: "run.session_reuse", runId, agentId: "coder", seq: 2, ts: at269(base + 1), mode: "run_lineage", turn: "resume", rootRunId: runId },
    { type: "run.state_change", runId, agentId: "coder", seq: 3, ts: at269(base + 2), from: "running", to: "completed" },
    { type: "run.delivery_created", runId, agentId: "coder", seq: 4, ts: at269(base + 3), delivery: ref },
    { type: "run.delivery_verification_passed", runId, agentId: "coder", seq: 5, ts: at269(base + 4), delivery: ref },
  ];
};

test("第 269 批: 交付审查会审的席位失败、之后被审运行被收下 / 谱系已关闭 → preflight 不再列出；裁决早于失败 / 被审转录读不出 → 照旧列出", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-subject-settled-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const settledId = "consult_20261207090000000settledsubject";
  const lateFailId = "consult_20261207091000000latefail";
  const closedId = "consult_20261207092000000closedsubject";
  const missingId = "consult_20261207093000000missingsubject";
  const noTimeId = "consult_20261207094000000notimesubject";
  try {
    mkdirSync(ws, { recursive: true });
    // 席位在 TIMED_BASE+300s 失败；被审运行在 +400s 被收下（严格晚于失败）→ 这条失败了结。
    timedSeatRun(runDir, "run_seat_a", { state: "failed", atSec: 300, text: API_529 });
    writeReviewedRun(runDir, "run_reviewed", { acceptedAtSec: 400 });
    reviewConsultRecord(ws, settledId, "run_reviewed", "run_seat_a", new Date(now - 2 * 3600_000));
    // 交付收下（+400s）之后才开的审查：席位在 +500s 失败，裁决早于失败 → 这条失败照旧列
    // （同一份被审运行的裁决能被认出来，正是上面那条不再列的原因——两张对照）。
    timedSeatRun(runDir, "run_seat_b", { state: "failed", atSec: 500, text: API_529 });
    reviewConsultRecord(ws, lateFailId, "run_reviewed", "run_seat_b", new Date(now - 90 * 60_000));
    // 被审运行所在谱系在 +400s 关闭（晚于席位失败）→ 也了结（三条里的第三条）。
    timedSeatRun(runDir, "run_seat_c", { state: "failed", atSec: 300, text: API_529 });
    writeReviewedRun(runDir, "run_reviewed_closed", { lineageClosedAtSec: 400 });
    reviewConsultRecord(ws, closedId, "run_reviewed_closed", "run_seat_c", new Date(now - 80 * 60_000));
    // 被审运行的转录读不出 → 说不清，按未了结处理，照旧列出。
    timedSeatRun(runDir, "run_seat_d", { state: "failed", atSec: 300, text: API_529 });
    reviewConsultRecord(ws, missingId, "run_reviewed_missing", "run_seat_d", new Date(now - 70 * 60_000));
    // 被审运行有裁决、但裁决事件的时刻读不出 → 说不清它发生在失败之前还是之后，照旧列出。
    timedSeatRun(runDir, "run_seat_e", { state: "failed", atSec: 300, text: API_529 });
    writeReviewedRun(runDir, "run_reviewed_notime", { acceptedTs: "not-a-time" });
    reviewConsultRecord(ws, noTimeId, "run_reviewed_notime", "run_seat_e", new Date(now - 60 * 60_000));

    const result = await preflightInvoke(ws, runDir);
    const listed = (consultId) => result.observations.some((line) => line.includes(consultId));
    assert.equal(listed(settledId), false, "被审运行已被收下 → 失败席位不再列");
    assert.equal(listed(closedId), false, "被审运行所在谱系已关闭 → 失败席位不再列");
    assert.equal(listed(lateFailId), true, "裁决早于这次失败（交付收下之后才开的审查）→ 照旧列出");
    assert.equal(listed(missingId), true, "被审转录读不出 → 说不清，照旧列出（不冒充已了结）");
    assert.equal(listed(noTimeId), true, "裁决时刻读不出 → 说不清先后，照旧列出（不冒充已了结）");
    assert.match(result.observations.find((line) => line.includes(lateFailId)),
      /seat_a=run_seat_b\(/, "列出的仍是失败席位（带诊断原因码）");
    assert.equal(result.complete, true, "整份 preflight 不受影响");
  } finally {
    cleanupDir(dir);
  }
});

test("第 269 批续修: 被后代取代后不再列出；方案会审、坏转录（重复 rejected / 根声明冲突）照旧列出", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-subject-verdict-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const supersededId = "consult_20261207095000000superseded";
  const planId = "consult_20261207095100000planonly";
  const dupRejectedId = "consult_20261207095200000duprejected";
  const conflictId = "consult_20261207095300000conflictroot";
  const badMomentId = "consult_20261207095400000badmoment";
  try {
    mkdirSync(ws, { recursive: true });
    // 被审运行是谱系根，后代在 +400s 被收下（晚于席位在 +300s 的失败）→ 按取代了结。
    writeRunFile(runDir, "run_lineage_root", lineageRootRunEvents("run_lineage_root"));
    writeRunFile(runDir, "run_lineage_child", lineageChildRunEvents("run_lineage_child", "run_lineage_root"));
    timedSeatRun(runDir, "run_seat_superseded", { state: "failed", atSec: 300, text: API_529 });
    reviewConsultRecord(ws, supersededId, "run_lineage_root", "run_seat_superseded", new Date(now - 2 * 3600_000));
    // 方案会审（没有 reviewedRunId）：单子里的交付有结论也不了结，照旧列出。
    timedSeatRun(runDir, "run_seat_plan", { state: "failed", atSec: 300, text: API_529 });
    writeConsultRecord(ws, planId, {
      createdAt: new Date(now - 90 * 60_000).toISOString(),
      seats: [{ agentId: "seat_a", runId: "run_seat_plan", runState: "failed" }],
    });
    // 坏转录：两条 run.delivery_rejected（交付事实判 malformed）→ 不算"已有结论"，照旧列出。
    timedSeatRun(runDir, "run_seat_dup", { state: "failed", atSec: 300, text: API_529 });
    writeRunFile(runDir, "run_reviewed_duprejected", doubleRejectedRunEvents("run_reviewed_duprejected"));
    reviewConsultRecord(ws, dupRejectedId, "run_reviewed_duprejected", "run_seat_dup", new Date(now - 80 * 60_000));
    // 坏转录：根声明冲突 + 自己带 run.lineage_closed → 不下"已关线"的结论（与看板同口径）。
    timedSeatRun(runDir, "run_seat_conflict", { state: "failed", atSec: 300, text: API_529 });
    writeRunFile(runDir, "run_reviewed_conflict", conflictingRootClosedRunEvents("run_reviewed_conflict"));
    reviewConsultRecord(ws, conflictId, "run_reviewed_conflict", "run_seat_conflict", new Date(now - 70 * 60_000));
    // 一条来源的时刻坏掉，不连累另一条：裁决时刻读不出、关线晚于失败 → 按关线了结。
    timedSeatRun(runDir, "run_seat_badmoment", { state: "failed", atSec: 300, text: API_529 });
    writeReviewedRun(runDir, "run_reviewed_badmoment", { acceptedTs: "not-a-time", lineageClosedAtSec: 500 });
    reviewConsultRecord(ws, badMomentId, "run_reviewed_badmoment", "run_seat_badmoment", new Date(now - 60 * 60_000));

    const result = await preflightInvoke(ws, runDir);
    const listed = (consultId) => result.observations.some((line) => line.includes(consultId));
    assert.equal(listed(supersededId), false, "被后代取代 → 失败席位不再列");
    assert.equal(listed(planId), true, "方案会审（没有 reviewedRunId）照旧列出");
    assert.equal(listed(dupRejectedId), true, "重复 rejected 的坏转录不算已有结论 → 照旧列出");
    assert.equal(listed(conflictId), true, "根声明冲突不下关线结论 → 照旧列出");
    assert.equal(listed(badMomentId), false, "裁决时刻读不出时关线照旧成立 → 不再列");
    assert.equal(result.complete, true, "整份 preflight 不受影响");
  } finally {
    cleanupDir(dir);
  }
});

test("第 269 批续修: 多场会审的被审运行一次预筛——每份转录的字节预筛至多读一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-prefilter-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  try {
    mkdirSync(ws, { recursive: true });
    // 两个"未裁决的续修谱系"被审运行（都过 supersessionCandidateGate），两场会审各有一席失败。
    const consults = [];
    ["run_subject_a1", "run_subject_b1"].forEach((runId, index) => {
      writeRunFile(runDir, runId, candidateLineageRunEvents(runId, index));
      const seatRunId = `run_seat_${index}`;
      timedSeatRun(runDir, seatRunId, { state: "failed", atSec: 300, text: API_529 });
      consults.push({
        consultId: `consult_20261207096${index}000000prefilter`,
        createdAt: new Date(now - 2 * 3600_000 + index * 1000).toISOString(),
        reviewedRunId: runId,
        seats: [{ agentId: "seat_a", runId: seatRunId, runState: "failed" }],
      });
    });
    const byteReads = new Map();
    const failures = await deriveConsultFailures({
      consults,
      runDir,
      now,
      readBytesFn: async (path) => {
        byteReads.set(path, (byteReads.get(path) ?? 0) + 1);
        return readFile(path);
      },
    });
    assert.equal(failures.length, 2, "两场会审的失败席位都还在（被审运行没被取代 / 关线）");
    assert.ok(byteReads.size >= 4, `预筛确实读过 runs 目录里的转录（${byteReads.size} 份）`);
    for (const [path, count] of byteReads) {
      assert.equal(count, 1, `${basename(path)} 的字节预筛读了 ${count} 次（应只读一次）`);
    }
  } finally {
    cleanupDir(dir);
  }
});

test("R3-2a（242a 第 3 轮）: 结论字段 Q1–Q9、候选值正常时行会超 512——preflight 仍通过输出校验，超长重发命令退成 consult show 指路句", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-longfields-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const consultId = "consult_20261207120000000manyfields";
  try {
    mkdirSync(ws, { recursive: true });
    writeSeatRun(runDir, "run_fail_a", { failed: true });
    writeSeatRun(runDir, "run_fail_b", { failed: true });
    writeConsultRecord(ws, consultId, {
      createdAt: new Date(now - 3600_000).toISOString(),
      reviewedRunId: "run_under_review",
      declaredFields: manyFields(),
      seats: [
        { agentId: "seat_a", runId: "run_fail_a", runState: "failed" },
        { agentId: "seat_b", runId: "run_fail_b", runState: "failed" },
      ],
    });
    const result = await preflightInvoke(ws, runDir);
    const parsed = LEAD_PREFLIGHT_OUTPUT.shape.observations.safeParse(result.observations);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues?.slice(0, 3) ?? null));
    for (const line of result.observations) assert.ok(line.length <= 512, `行超 512：${line.length}`);
    const lines = result.observations.filter((line) => line.includes(consultId));
    assert.ok(lines.some((line) => line === `open item: resend: run wao consult show ${consultId} for the full command`),
      "单席重发命令自己也超 512 字 → 退成一行指路句");
    assert.ok(result.observations.some((line) => line.startsWith("open item: close the seat lineage: wao runs lineage-close ")),
      "短的关闭命令照旧完整给出");
    assert.ok(result.complete === true, "整份 preflight 没有被会审段拖垮");
  } finally {
    cleanupDir(dir);
  }
});

test("R3-2b（242a 第 3 轮）: 480 字候选值同样退成指路句，preflight 通过输出校验（opus 的第二个复现）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-longvalue-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const consultId = "consult_20261207121000000longvalue";
  try {
    mkdirSync(ws, { recursive: true });
    writeSeatRun(runDir, "run_fail_c", { failed: true });
    writeSeatRun(runDir, "run_fail_d", { failed: true });
    writeConsultRecord(ws, consultId, {
      createdAt: new Date(now - 3600_000).toISOString(),
      declaredFields: { Q1: ["PASS", "X".repeat(480)] },
      seats: [
        { agentId: "seat_c", runId: "run_fail_c", runState: "failed" },
        { agentId: "seat_d", runId: "run_fail_d", runState: "failed" },
      ],
    });
    const result = await preflightInvoke(ws, runDir);
    const parsed = LEAD_PREFLIGHT_OUTPUT.shape.observations.safeParse(result.observations);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues?.slice(0, 3) ?? null));
    assert.ok(result.observations.some((line) => line === `open item: resend: run wao consult show ${consultId} for the full command`));
    assert.ok(result.complete === true);
  } finally {
    cleanupDir(dir);
  }
});

test("R3-2c（242a 第 3 轮）: 12 场会审各失败 2 席 → 这一段有行数预算，超出合成一行，其他检查项的内容还在", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-budget-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  try {
    mkdirSync(ws, { recursive: true });
    for (let i = 0; i < 12; i += 1) {
      const suffix = String(i).padStart(2, "0");
      writeSeatRun(runDir, `run_budget_${suffix}_a`, { failed: true });
      writeSeatRun(runDir, `run_budget_${suffix}_b`, { failed: true });
      writeConsultRecord(ws, `consult_20261207130${suffix}000000budget`, {
        createdAt: new Date(now - 3600_000).toISOString(),
        seats: [
          { agentId: "seat_a", runId: `run_budget_${suffix}_a`, runState: "failed" },
          { agentId: "seat_b", runId: `run_budget_${suffix}_b`, runState: "failed" },
        ],
      });
    }
    const result = await preflightInvoke(ws, runDir);
    const parsed = LEAD_PREFLIGHT_OUTPUT.shape.observations.safeParse(result.observations);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues?.slice(0, 3) ?? null));
    assert.ok(result.observations.length <= 64, "observations 不超 wire 上限");
    assert.ok(result.observations.some((line) => /more failed review\(s\) hidden by the line budget/.test(line)),
      "超出预算的部分合并成一行");
    assert.ok(result.observations.some((line) => !line.startsWith("open item:")), "preflight 其他内容没有被挤掉");
    assert.equal(result.workspace.bound, true);
    assert.equal(result.checkStatus.workspace, "observed");
    assert.equal(result.complete, true, "其他检查项的结算不受会审段影响");
  } finally {
    cleanupDir(dir);
  }
});

// ===== 242a 第 6 轮（opus 可选 2/3）：去重与预算顺序 =====

test("R6-1（242a 第 6 轮）: 同一场会审两席的重发命令都超长 → 只出一行 consult show 指路句，两席的关闭命令照旧各一条", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-dedupe-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const consultId = "consult_20261207122000000dedupe";
  try {
    mkdirSync(ws, { recursive: true });
    writeSeatRun(runDir, "run_fail_e", { failed: true });
    writeSeatRun(runDir, "run_fail_f", { failed: true });
    writeConsultRecord(ws, consultId, {
      createdAt: new Date(now - 3600_000).toISOString(),
      reviewedRunId: "run_under_review",
      declaredFields: manyFields(),
      seats: [
        { agentId: "seat_e", runId: "run_fail_e", runState: "failed" },
        { agentId: "seat_f", runId: "run_fail_f", runState: "failed" },
      ],
    });
    const result = await preflightInvoke(ws, runDir);
    const parsed = LEAD_PREFLIGHT_OUTPUT.shape.observations.safeParse(result.observations);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues?.slice(0, 3) ?? null));
    const resendLines = result.observations.filter((line) => line.includes(consultId) && line.includes("resend"));
    assert.deepEqual(resendLines, [`open item: resend: run wao consult show ${consultId} for the full command`],
      `两席都退成同一句指路：只出一行（实际 ${JSON.stringify(resendLines)}）`);
    assert.equal(result.observations.filter((line) => line.startsWith("open item: close the seat lineage:")).length, 2,
      "两席各自的关闭命令仍各一条");
    assert.ok(result.observations.every((line) => line.length <= 512));
  } finally {
    cleanupDir(dir);
  }
});

test("R6-2（242a 第 6 轮）: 超出 40 行预算时保留最新的会审，汇总行带被藏起来（最旧）的编号", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-budget-order-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const ids = [];
  try {
    mkdirSync(ws, { recursive: true });
    writeSeatRun(runDir, "run_order_a", { failed: true });
    writeSeatRun(runDir, "run_order_b", { failed: true });
    for (let i = 0; i < 12; i += 1) {
      const suffix = String(i).padStart(2, "0");
      const id = `consult_20261207130${suffix}000000order`;
      ids.push(id);
      writeConsultRecord(ws, id, {
        createdAt: new Date(now - 3600_000 + i * 1000).toISOString(),
        seats: [
          { agentId: "seat_a", runId: "run_order_a", runState: "failed" },
          { agentId: "seat_b", runId: "run_order_b", runState: "failed" },
        ],
      });
    }
    const result = await preflightInvoke(ws, runDir);
    const parsed = LEAD_PREFLIGHT_OUTPUT.shape.observations.safeParse(result.observations);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues?.slice(0, 3) ?? null));
    const heads = result.observations
      .filter((line) => line.startsWith("open item: consult ") && line.includes(" failed seat(s) "))
      .map((line) => line.split(" ")[3]);
    // 每场 4 行（头 + 重发 + 两席关闭），预算 40 → 留最新 10 场（编号最大的 10 个）。
    assert.deepEqual(heads, ids.slice(2).reverse(), "留下的按新到旧；最旧两场被预算藏起");
    const summary = result.observations.find((line) => line.includes("hidden by the line budget"));
    assert.ok(summary !== undefined, "有汇总行");
    assert.match(summary, /^open item: 2 more failed review\(s\) hidden by the line budget: /);
    for (const hidden of ids.slice(0, 2)) assert.ok(summary.includes(hidden), `汇总行列出被藏的编号 ${hidden}`);
    assert.equal(result.observations.filter((line) => line.startsWith("open item: close the seat lineage:")).length, 20,
      "留下的 10 场 × 2 席关闭命令齐全，没有半场");
    assert.ok(result.observations.length <= 64);
  } finally {
    cleanupDir(dir);
  }
});

test("R6-3（242a 第 6 轮）: 被藏的编号多到一行放不下 → 只列最新的几个 + \"and N more\"，仍 ≤512 字", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-budget-summary-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const ids = [];
  try {
    mkdirSync(ws, { recursive: true });
    writeSeatRun(runDir, "run_many_a", { failed: true });
    writeSeatRun(runDir, "run_many_b", { failed: true });
    for (let i = 0; i < 23; i += 1) {
      const suffix = String(i).padStart(2, "0");
      const id = `consult_20261207130${suffix}000000manyids`;
      ids.push(id);
      writeConsultRecord(ws, id, {
        createdAt: new Date(now - 3600_000 + i * 1000).toISOString(),
        seats: [
          { agentId: "seat_a", runId: "run_many_a", runState: "failed" },
          { agentId: "seat_b", runId: "run_many_b", runState: "failed" },
        ],
      });
    }
    const result = await preflightInvoke(ws, runDir);
    const parsed = LEAD_PREFLIGHT_OUTPUT.shape.observations.safeParse(result.observations);
    assert.equal(parsed.success, true, JSON.stringify(parsed.error?.issues?.slice(0, 3) ?? null));
    const summary = result.observations.find((line) => line.includes("hidden by the line budget"));
    assert.ok(summary !== undefined, "有汇总行");
    assert.ok(summary.length <= 512, `汇总行超 512：${summary.length}`);
    assert.match(summary, /, and \d+ more/);
    assert.ok(summary.includes(ids[12]), "被藏里最新的那场列出编号");
    assert.ok(!summary.includes(ids[0]), "最旧的编号不再单列");
    assert.ok(result.observations.length <= 64);
    assert.equal(result.complete, true);
  } finally {
    cleanupDir(dir);
  }
});