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
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync, existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { execFileSync } from "node:child_process";

import { aggregateLeadPreflight, UNRESOLVED_RUNNER_GONE_CANDIDATES_CAP } from "../../src/application/leadPreflight.js";
// 第 270 批：未收尾失败清单（preflight 的 5b 节与失败会审明细都读它；测试注入夹具或真实取数器）。
import { createProjectOpenFailures } from "../../src/application/openFailures.js";
import { createOwnerReadModel } from "../../src/application/ownerReadModel.js";
// 第 270a 批：会审明细（只列 handle 席位）的直接用例。
import { collectConsultFailureOpenItems } from "../../src/application/consultFailures.js";
import { LEAD_PREFLIGHT_OUTPUT } from "../../src/mcp/tools/lead_preflight.js";
// 字节上限夹具经同一投影合成满额画像（与生产同一条投影路径）。
import { projectLaneProfiles } from "../../src/application/laneProfile.js";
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
// 席位转录的时刻相对"现在"：明细行的 24 小时窗口按席位失败时刻算（第 270 批）。
const seatEvents = (runId, { failed = false, answered = false, offsetSec = 0, atMs = Date.now() - 2 * 3600_000, lineageClosed = false } = {}) => {
  const at = (s) => new Date(atMs - 3_000 + (s + offsetSec) * 1000).toISOString();
  let seq = 2;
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
    seq = 5;
  } else {
    if (answered) {
      events.push({ type: "run.event", kind: "message", role: "assistant", runId, agentId: "sol", seq: 3, ts: at(2), parts: [{ type: "text", text: "Q1: PASS\n证据充分。" }] });
    }
    seq = events.length + 1;
    events.push({ type: "run.state_change", from: "running", to: "completed", reason: "done", runId, agentId: "sol", seq, ts: at(3) });
  }
  if (lineageClosed) {
    events.push({ type: "run.lineage_closed", runId, rootRunId: runId, reason: "dropped", agentId: "sol", seq: seq + 1, ts: at(4) });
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

/** 未收尾清单的夹具：每席是一件（`next` 默认 handle）。 */
const openFailuresOfRuns = (runIds, over = {}) => ({
  projectSlug: "fixture",
  items: runIds.map((runId) => ({
    projectSlug: "fixture",
    taskKey: `consult:${runId}`,
    runIds: [runId],
    latestRunId: runId,
    sinceMs: Date.now() - 2 * 3600_000,
    next: "handle",
  })),
  complete: true,
  ...over,
});

test("第 242a / 270 批：未收尾清单点名失败席位 → lead_preflight 给出全部失败席位、可照抄的重发与每席一条关闭命令；清单没说就不再列", async () => {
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
    let openFailures = openFailuresOfRuns(["run_seat_failed"]);
    const invoke = () => aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
      // 测试进程本身就在 .wao-worktrees 里：显式声明"Lead 主检出语境"，让会审段照常收集。
      workerContextFn: () => null,
      openFailuresFn: async () => openFailures,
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
    openFailures = openFailuresOfRuns(["run_seat_failed", "run_seat_failed_b", "run_seat_failed_c", "run_seat_failed_d"]);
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

    // 清单说这一席已经了结（跟进的同名席位成功作答）→ 同一场不再列：preflight 只读清单的结论。
    openFailures = openFailuresOfRuns(["run_seat_failed_b", "run_seat_failed_c", "run_seat_failed_d"]);
    const second = await invoke();
    const seatA = second.observations.filter((line) => line.includes("consult_20261207095000000failed"));
    assert.equal(seatA.length, 0, "清单里没有那一席 → 这一场不再列");
    assert.ok(second.observations.some((line) => line.includes("consult_20261207095000000four")),
      "同一批里还在清单里的席位照旧列");

    // 席位失败在 24 小时之前：不给明细行（清单的汇总行负责说年龄）。
    writeSeatRun(runDir, "run_seat_stale", { failed: true, atMs: now - 30 * 3600_000 });
    writeConsultRecord(ws, "consult_20261205000000000stale", {
      createdAt: new Date(now - 30 * 3600_000).toISOString(),
      seats: [{ agentId: "seat_a", runId: "run_seat_stale", runState: "failed" }],
    });
    openFailures = openFailuresOfRuns(["run_seat_stale"]);
    const third = await invoke();
    assert.equal(third.observations.filter((line) => line.includes("consult_20261205000000000stale")).length, 0,
      "席位失败超过 24 小时 → 不逐场列明细（清单一行仍会点名它）");
    assert.ok(third.observations.some((line) => line.startsWith("open item: 1 unresolved failed task(s)")),
      "清单一行照出（时间不能了结失败）");
  } finally {
    cleanupDir(dir);
  }
});

// ===== 第 270 批：preflight 的失败会审明细只读同一份未收尾清单 =====
// 端到端：真实读模型（只列这一个项目桶）+ 真实派生（deriveOwnerAttention）+ openFailuresOf
// 得到的清单直接喂给 preflight——两处读同一份结论，preflight 不再自己读转录推一遍。

const noGitReadModel = (input) => createOwnerReadModel({
  ...input,
  io: { ...input.io, execGit: () => { throw new Error("no git in this test"); } },
});

test("第 270 批：项目桶 → 清单 → preflight 明细同一条链；谱系关线后同一场不再列", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-open-failures-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const bucket = join(runDir, "projects", "shop-aaaaaaa1");
  const now = Date.now();
  const consultId = "consult_20261207090000000old01";
  const seatTranscript = (opts) => `${seatEvents("run_old_seat", opts).map((e) => JSON.stringify(e)).join("\n")}\n`;
  try {
    mkdirSync(bucket, { recursive: true });
    writeFileSync(join(bucket, ".project.json"), JSON.stringify({ key: ws, slug: "shop-aaaaaaa1", displayName: "shop" }), "utf8");
    writeFileSync(join(runDir, "projects", ".index.json"), JSON.stringify({ version: 1, entries: { [ws]: "shop-aaaaaaa1" } }), "utf8");
    // 旧席位 2 小时前失败；跟进轮的同名席位 3 小时前就答完（早于失败）→ 不算成功跟进，旧失败仍开着。
    writeFileSync(join(bucket, "run_old_seat.jsonl"), seatTranscript({ failed: true, atMs: now - 2 * 3600_000 }), "utf8");
    writeFileSync(join(bucket, "run_early_answer.jsonl"), `${seatEvents("run_early_answer", { answered: true, atMs: now - 3 * 3600_000 }).map((e) => JSON.stringify(e)).join("\n")}\n`, "utf8");
    writeConsultRecord(ws, consultId, {
      createdAt: new Date(now - 4 * 3600_000).toISOString(),
      seats: [{ agentId: "seat_a", runId: "run_old_seat", runState: "failed" }],
    });
    writeConsultRecord(ws, "consult_20261207091000000early", {
      createdAt: new Date(now - 4 * 3600_000).toISOString(),
      follows: consultId,
      seats: [{ agentId: "seat_a", runId: "run_early_answer", runState: "completed" }],
    });
    const failures = createProjectOpenFailures({
      runDir,
      identifyProjectFn: () => ({ kind: "project", key: ws, displayName: "shop" }),
      createReadModelFn: noGitReadModel,
    });
    const invoke = () => aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
      workerContextFn: () => null,
      openFailuresFn: () => failures.list(ws),
    });
    const first = await invoke();
    assert.ok(first.observations.some((line) => line.includes(consultId)),
      `失败席位在清单里 → 明细照列: ${JSON.stringify(first.observations.filter((l) => l.startsWith("open item:")))}`);
    assert.ok(first.observations.some((line) => line.startsWith("open item: 1 unresolved failed task(s)")), "清单一行也在");

    // 席位自己的谱系根补 run.lineage_closed → 两处同一结论：不再列（时间没有替主控做决定，关线这个事实才算）。
    writeFileSync(join(bucket, "run_old_seat.jsonl"), seatTranscript({ failed: true, atMs: now - 2 * 3600_000, lineageClosed: true }), "utf8");
    const second = await invoke();
    assert.equal(second.observations.filter((line) => line.includes(consultId)).length, 0, "谱系关线后同一场不再列");
    assert.ok(!second.observations.some((line) => line.startsWith("open item: 1 unresolved failed task(s)")), "清单一行也没了");
    assert.equal(second.complete, true);
  } finally {
    cleanupDir(dir);
  }
});

// ===== 第 270 批：preflight 的未收尾一行（5b 节）=====

test("第 270 批：清单落一行（总件数 / 最老几天 / 可处理那件的 runId 与两条路）；零件不出行；取数失败只省该行并说明", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-open-failures-line-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const base = {
    workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir,
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
    workerContextFn: () => null,
  };
  try {
    mkdirSync(ws, { recursive: true });
    const items = [{
      projectSlug: "shop",
      taskKey: "run_old",
      runIds: ["run_old"],
      latestRunId: "run_old",
      sinceMs: now - 3 * 86_400_000,
      next: "handle",
    }];
    const withItems = await aggregateLeadPreflight({ ...base, openFailuresFn: async () => ({ projectSlug: "shop", items, complete: true }) });
    const line = withItems.observations.find((o) => o.startsWith("open item: 1 unresolved failed task(s)"));
    assert.ok(line !== undefined, `清单一行在场: ${JSON.stringify(withItems.observations.filter((o) => o.startsWith("open item:")))}`);
    assert.match(line, /oldest 3 day\(s\) old/);
    assert.ok(line.includes("wao runs diagnose run_old"), "点名可处理那件的 latestRunId");
    assert.ok(line.includes("wao runs lineage-close --run-id run_old --reason-file <reason file>"), "关线一条也是完整命令");
    assert.ok(line.length <= 512);

    const empty = await aggregateLeadPreflight({ ...base, openFailuresFn: async () => ({ projectSlug: "shop", items: [], complete: true }) });
    assert.ok(!empty.observations.some((o) => /unresolved failed/.test(o)), "零件不出行");
    assert.equal(empty.complete, true);

    // 第 270a 批：空清单但读不全 → 照样出一行（读不出不能当成没有）。
    const incomplete = await aggregateLeadPreflight({ ...base, openFailuresFn: async () => ({ projectSlug: "shop", items: [], complete: false }) });
    const incompleteLine = incomplete.observations.find((o) => o.startsWith("open item: unresolved failures could not be fully read"));
    assert.ok(incompleteLine !== undefined, JSON.stringify(incomplete.observations));
    assert.match(incompleteLine, /may be incomplete/);
    assert.equal(incomplete.complete, true);

    const unreadable = await aggregateLeadPreflight({ ...base, openFailuresFn: async () => { throw new Error("boom"); } });
    assert.ok(!unreadable.observations.some((o) => /unresolved failed task\(s\)/.test(o)), "取数失败省略该行");
    assert.ok(unreadable.observations.some((o) => o === "unresolved failures could not be read — the list may be incomplete; retry or open the dashboard's History"),
      "照现有惯例在观察里说明");
    assert.equal(unreadable.complete, true);

    // worker 上下文 / 未绑定：不取数（WAO 不向 worker 投影 Lead 收口事项）。
    let called = false;
    const worker = await aggregateLeadPreflight({
      ...base,
      workerContextFn: () => ({ kind: "worker" }),
      openFailuresFn: async () => { called = true; return { projectSlug: "shop", items, complete: true }; },
    });
    assert.equal(called, false, "worker 上下文不取未收尾清单");
    assert.ok(!worker.observations.some((o) => /unresolved failed task\(s\)/.test(o)));
    const unbound = await aggregateLeadPreflight({
      ...base,
      workspaceBinding: { bound: false, source: null, unboundReason: "no_workspace_authority" },
      openFailuresFn: async () => { called = true; return { projectSlug: "shop", items, complete: true }; },
    });
    assert.equal(called, false, "未绑定不取数");
    assert.ok(!unbound.observations.some((o) => /unresolved failed task\(s\)/.test(o)));
  } finally {
    cleanupDir(dir);
  }
});

test("第 331a 批续修：未答复提问在 preflight 观察里单独成行、读/答措辞；同树未裁决交付时两行都在", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-worker-question-line-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const base = {
    workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir,
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
    workerContextFn: () => null,
  };
  try {
    mkdirSync(ws, { recursive: true });
    const questionItem = {
      projectSlug: "shop", taskKey: "run_q", runIds: ["run_q"], latestRunId: "run_q",
      sinceMs: now - 2 * 86_400_000, kind: "question", next: "question",
    };
    const decideItem = {
      projectSlug: "shop", taskKey: "run_q", runIds: ["run_d"], latestRunId: "run_d",
      sinceMs: now - 86_400_000, next: "decide",
    };
    const withBoth = await aggregateLeadPreflight({
      ...base,
      openFailuresFn: async () => ({ projectSlug: "shop", items: [questionItem, decideItem], complete: true }),
    });
    const lines = withBoth.observations.filter((o) => o.startsWith("open item: "));
    const qLine = lines.find((line) => line.includes("unanswered worker question"));
    assert.ok(qLine !== undefined, JSON.stringify(lines));
    assert.ok(qLine.includes("the worker asked; read it with run_collect, answer with run_continue"), qLine);
    assert.ok(qLine.includes("run_q"), qLine);
    assert.ok(!/diagnose|redispatch|lineage-close/i.test(qLine), `题行不提示诊断/重发/关线：${qLine}`);
    assert.ok(lines.some((line) => line.includes("not decided yet")), `同树未裁决交付行仍在：${JSON.stringify(lines)}`);
    assert.ok(lines.some((line) => line.includes("run_d")), "交付 decide 行点名 run_d");
    assert.equal(withBoth.complete, true);
  } finally {
    cleanupDir(dir);
  }
});

test("第 331b 批：未收尾清单行只点名最老一条提问——只把那个 id 传给 open items，第二条提问仍能自己成行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-worker-question-two-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  const base = {
    workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
    registryPath: "/r.json", runDir,
    getRegistryInventoryFn: async () => [],
    listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
    workerContextFn: () => null,
  };
  try {
    mkdirSync(ws, { recursive: true });
    const q1 = {
      projectSlug: "shop", taskKey: "run_q1", runIds: ["run_q1"], latestRunId: "run_q1",
      sinceMs: now - 2 * 86_400_000, kind: "question", next: "question",
    };
    const q2 = {
      projectSlug: "shop", taskKey: "run_q2", runIds: ["run_q2"], latestRunId: "run_q2",
      sinceMs: now - 86_400_000, kind: "question", next: "question",
    };
    let seenListed = null;
    const out = await aggregateLeadPreflight({
      ...base,
      openFailuresFn: async () => ({ projectSlug: "shop", items: [q1, q2], complete: false }),
      openItemsFn: async (input) => {
        seenListed = input.listedQuestionRunIds;
        // 模拟真实 collector 的跳过规则：已点名的 id 不再列，没点名的第二条自己成行。
        return input.listedQuestionRunIds?.has("run_q2") === true
          ? []
          : ["open item: 1 unanswered worker question(s); next: the worker asked; read it with run_collect, answer with run_continue (run_q2)"];
      },
    });
    assert.ok(seenListed instanceof Set);
    assert.deepEqual([...seenListed], ["run_q1"], "只传这一行真正点名的 run_q1，不传未点名的 run_q2");
    const questionLines = out.observations.filter((line) => line.startsWith("open item: ") && line.includes("unanswered worker question"));
    assert.ok(questionLines.some((line) => line.includes("run_q1") && line.includes("may be incomplete")), JSON.stringify(questionLines));
    assert.ok(questionLines.some((line) => line.includes("(run_q2)")), `第二条提问仍有自己的一行：${JSON.stringify(questionLines)}`);
  } finally {
    cleanupDir(dir);
  }
});

// ===== 242a 第 3 轮（opus 必改 2）：会审失败段不得把整份 preflight 拖垮 =====

const manyFields = () => Object.fromEntries([...Array(9)].map((_, i) => [`Q${i + 1}`, ["PASS", "PASS_WITH_NOTES", "FIX_FIRST"]]));
const preflightInvoke = (ws, runDir, openFailures = null) => aggregateLeadPreflight({
  workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
  registryPath: "/r.json", runDir,
  getRegistryInventoryFn: async () => [],
  listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
  workerContextFn: () => null,
  ...(openFailures === null ? {} : { openFailuresFn: async () => openFailures }),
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
    const result = await preflightInvoke(ws, runDir, openFailuresOfRuns(["run_fail_a", "run_fail_b"]));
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
    const result = await preflightInvoke(ws, runDir, openFailuresOfRuns(["run_fail_c", "run_fail_d"]));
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
    const result = await preflightInvoke(ws, runDir, openFailuresOfRuns(Array.from({ length: 12 }, (_, i) => {
      const suffix = String(i).padStart(2, "0");
      return [`run_budget_${suffix}_a`, `run_budget_${suffix}_b`];
    }).flat()));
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
    const result = await preflightInvoke(ws, runDir, openFailuresOfRuns(["run_fail_e", "run_fail_f"]));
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
    const result = await preflightInvoke(ws, runDir, openFailuresOfRuns(["run_order_a", "run_order_b"]));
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
    const result = await preflightInvoke(ws, runDir, openFailuresOfRuns(["run_many_a", "run_many_b"]));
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
// ===== 第 270a 批：5b 先取清单、清单交给 5c/5d，明细只给 handle 席位 =====

test("第 270a 批：清单先于分支账（5b 在 5c 之前），清单 runId 与同一个时钟传给 5c/5d", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-b270a-wiring-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const clock = 1_700_000_000_000;
  const items = [
    { projectSlug: "shop", taskKey: "run_handle", runIds: ["run_handle"], latestRunId: "run_handle", sinceMs: clock - 3 * 3600_000, next: "handle" },
    { projectSlug: "shop", taskKey: "run_wait", runIds: ["run_wait"], latestRunId: "run_wait", sinceMs: clock - 2 * 3600_000, next: "wait" },
    { projectSlug: "shop", taskKey: "run_decide", runIds: ["run_decide"], latestRunId: "run_decide", sinceMs: clock - 3600_000, next: "decide" },
  ];
  const seen = {};
  try {
    mkdirSync(ws, { recursive: true });
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
      workerContextFn: () => null,
      nowMsFn: () => clock,
      openFailuresFn: async () => ({ projectSlug: "shop", items, complete: true }),
      openItemsFn: async (args) => {
        seen.openItemArgs = args;
        return ["open item: 9 decided / superseded / lineage-closed / no-delivery wao/run_* branch(es) left for reclaim (x)"];
      },
      consultFailuresFn: async (args) => {
        seen.consultArgs = args;
        return [];
      },
    });
    const failureAt = result.observations.findIndex((line) => line.includes("unresolved failed task(s)"));
    const branchAt = result.observations.findIndex((line) => line.includes("left for reclaim"));
    assert.ok(failureAt >= 0, JSON.stringify(result.observations));
    assert.ok(branchAt >= 0, JSON.stringify(result.observations));
    assert.ok(failureAt < branchAt, "5b 清单先取（排在本账之前）");
    assert.deepEqual([...seen.openItemArgs.openFailureRunIds].sort(), ["run_decide", "run_handle", "run_wait"],
      "5c 拿到清单里的全部 runId");
    assert.equal(seen.consultArgs.now, clock, "5d 与汇总行同一个时钟");
    assert.deepEqual(seen.consultArgs.openFailures, items, "5d 读到同一份清单（含 wait / decide，由它自己只选 handle）");
    assert.equal(result.complete, true);

    // 清单读不出：5c 收到 null（失败分支一律不计），5d 不出明细。
    let secondArgs = null;
    const unreadableInput = {
      workspaceBinding: { bound: true, source: "call_target", root: ws, gitHead: "a".repeat(40), dirty: false },
      registryPath: "/r.json", runDir,
      getRegistryInventoryFn: async () => [],
      listRunsFn: async () => ({ runs: [], matchedCount: 0 }),
      workerContextFn: () => null,
      nowMsFn: () => clock,
      openFailuresFn: async () => { throw new Error("boom"); },
      openItemsFn: async (args) => { secondArgs = args; return []; },
      consultFailuresFn: async () => { throw new Error("should not run"); },
    };
    const unreadable = await aggregateLeadPreflight(unreadableInput);
    assert.equal(secondArgs.openFailureRunIds, null, "清单读不出 → null（不冒充空清单）");
    await aggregateLeadPreflight({ ...unreadableInput, openFailuresFn: async () => ({ projectSlug: "shop", items, complete: false }), consultFailuresFn: async () => [] });
    assert.equal(secondArgs.openFailureRunIds, null, "清单读不全 → 同样 null（漏掉的失败不能被当成已了结）");
    assert.ok(unreadable.observations.some((line) => line === "unresolved failures could not be read — the list may be incomplete; retry or open the dashboard's History"));
  } finally {
    cleanupDir(dir);
  }
});

test("第 270a 批：会审明细只给 next === handle 的席位（wait / decide 不给关闭命令），窗口用传进来的 now", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-b270a-seats-"));
  const ws = join(dir, "ws");
  const runDir = join(ws, "runs");
  const now = Date.now();
  try {
    mkdirSync(ws, { recursive: true });
    for (const runId of ["run_handle", "run_wait", "run_decide"]) writeSeatRun(runDir, runId, { failed: true });
    writeConsultRecord(ws, "consult_270a_mixed", {
      createdAt: new Date(now - 3600_000).toISOString(),
      seats: [
        { agentId: "seat_handle", runId: "run_handle", runState: "failed" },
        { agentId: "seat_wait", runId: "run_wait", runState: "failed" },
        { agentId: "seat_decide", runId: "run_decide", runState: "failed" },
      ],
    });
    const openFailures = [
      { runIds: ["run_handle"], next: "handle" },
      { runIds: ["run_wait"], next: "wait" },
      { runIds: ["run_decide"], next: "decide" },
    ];
    const lines = await collectConsultFailureOpenItems({ authorizedWorkspaceRoot: ws, runDir, openFailures, now });
    const text = lines.join("\n");
    assert.match(text, /seat_handle=run_handle\(overloaded\)/, text);
    assert.ok(!text.includes("run_wait"), `wait 席位不给明细：${text}`);
    assert.ok(!text.includes("run_decide"), `decide 席位不给明细：${text}`);
    assert.ok(!lines.some((line) => line.includes("close the seat lineage: wao runs lineage-close --run-id run_wait")), "wait 不给关闭命令");
    // 时钟：同一条会审在 25 小时后再看就过了窗口（证明用的是传进来的 now，不是另一个 Date.now）。
    const later = await collectConsultFailureOpenItems({ authorizedWorkspaceRoot: ws, runDir, openFailures, now: now + 25 * 3600_000 });
    assert.deepEqual(later, [], "超出 24 小时窗口：不给明细（交给清单汇总行）");
  } finally {
    cleanupDir(dir);
  }
});

// ===== lanes 是回包第一个键；14 车道夹具钉回包字节上限 =====

test("307/347 键序：回包序列化文本以 {\"lanes\":{\"rows\": 开头（MCP 线与聚合器返回同序）", async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-keyorder-"));
  try {
    const reg = makeRegistry(dir, { w: { backend: "claude-code", cwd: dir } });
    const server = createWaoMcpServer({
      registryPath: reg, runDir: join(dir, "runs"), userEnvReader: noopReader,
      workerContextFn: () => null,
    });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      const text = res.content.find((b) => b.type === "text").text;
      assert.ok(text.startsWith('{"lanes":{"rows":'), "MCP 回包 lanes 在最前、rows 在 lanes 最前");
      // lanes 内部键序：rows → quotaPoolNote → detail。
      const lanesKeys = Object.keys(JSON.parse(text).lanes);
      assert.deepEqual(lanesKeys, ["rows", "quotaPoolNote", "detail"], "rows 第一、固定说明与 detail 指针在后");
      // 聚合失败 fallback 同序（lanes 仍是最前键，值为 null）。
      const failing = await aggregateLeadPreflight({
        workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "a".repeat(40), dirty: false },
        registryPath: reg, runDir: join(dir, "runs"),
        getRegistryInventoryFn: async () => { throw new Error("boom"); },
        listRunsFn: async () => { throw new Error("boom"); },
        workerContextFn: () => null,
        laneProfilesFn: async () => { throw new Error("boom"); },
        serverBuildFactsFn: async () => { throw new Error("boom"); },
        gateStatusFn: async () => { throw new Error("boom"); },
        openItemsFn: async () => { throw new Error("boom"); },
        openFailuresFn: async () => { throw new Error("boom"); },
        consultFailuresFn: async () => { throw new Error("boom"); },
        countProjectBucketsFn: async () => { throw new Error("boom"); },
      });
      assert.equal(Object.keys(failing)[0], "lanes", "聚合器返回对象 lanes 仍是最前键");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// 改前实测值（数字来源）：用 HEAD（瘦身前）代码快照 + 下方同一夹具跑出的
// lead_preflight 回包文本字节——13.2 KB（13557 B）。任务书口径：真实注册表形状
// 改前约 15.1 KB。要复现：git archive HEAD src 到系统临时目录、按本夹具起服务器
// 量 content[0].text 字节即可。
const BEFORE_BYTES = 13557;

test("字节上限：14 车道满额画像夹具的 lead_preflight 回包 ≤ 12800 B（12.5 KB）", async () => {
  // 数字来源（任务书）：真实注册表形状改前约 15.1 KB，目标 ≤12.5 KB
  //（=12800 B）。本夹具按真实表规模造满额画像（14 条车道：注意事项/额度池/高峰/
  // 用途齐全），序列化后的 MCP 回包文本钉上限——只许更小，防止慢慢长回去。
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-bytes-"));
  try {
    const laneIds = Array.from({ length: 14 }, (_, i) => `lane-${String(i).padStart(2, "0")}`);
    // 车道键条目：注册表只写 laneOverrides（agents 里不能有与车道表撞名的键——
    // registry_migration_required）。workers 全部从 laneOverrides 生效条目投影。
    const agents = {};
    const overrides = {};
    const lanePolicy = {};
    const traits = {};
    for (const id of laneIds) {
      overrides[id] = { cwd: "." }; // 与真实注册表同形：cwd 缺省 "."（瘦身后省略）
      lanePolicy[id] = { use: "满额夹具用途一句" };
      traits[id] = {
        cost: "按量计费（单价原文只活在 wao lanes）",
        quotaPool: `夹具池-${laneIds.indexOf(id) % 4}`,
        caveats: ["注意事项一：满额夹具的注意事项原文只活在 wao lanes", "注意事项二：第二条注意事项原文同理"],
        contextWindow: { tokens: 1000000 + laneIds.indexOf(id), source: "official（夹具）" },
        multimodal: { image: true, video: laneIds.indexOf(id) % 7 === 0, source: "official（夹具）" },
        peak: laneIds.indexOf(id) % 2 === 0
          ? { days: "weekdays", hours: ["09:00-12:00", "14:00-18:00"], effect: "满额夹具高峰效果" }
          : undefined,
      };
    }
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: overrides, agents, lanePolicy }), "utf8");
    const lanesDoc = {
      ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [],
      lanes: laneIds.map((id) => ({ id, backend: "claude-code", model: { id: "fixture-model" }, reasoning: {}, aliases: {} })),
    };
    const traitsResult = {
      state: "ok", path: "t.json", sha256: "cd".repeat(32),
      traits, invalidIds: [], issues: [], observations: [],
    };
    const server = createWaoMcpServer({
      registryPath, runDir: join(dir, "runs"), userEnvReader: noopReader,
      workerContextFn: () => null,
      // 车道表注入夹具（同名缝 loadLanesConfigFn）：14 条车道全走车道键条目，
      // 名单 join 出 use——与真实注册表形状同构。
      loadLanesConfigFn: () => lanesDoc,
      laneProfilesFn: async () => projectLaneProfiles({ lanesDoc, traitsResult, nowMs: Date.UTC(2026, 11, 14, 7, 0) }),
    });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      const text = res.content.find((b) => b.type === "text").text;
      const bytes = Buffer.byteLength(text, "utf8");
      assert.ok(!res.isError, "满额夹具回包合法");
      const parsed = JSON.parse(text);
      assert.equal(parsed.lanes.rows.length, 14, "14 条车道行都在");
      assert.equal(parsed.workers.length, 14, "14 个 worker 都在");
      assert.equal("costTier" in parsed.workers[0], false, "已退役的 costTier 不进名单");
      assert.equal(parsed.workers[0].use, "满额夹具用途一句", "名单带用途");
      assert.ok(!text.includes("ownerRules") && !text.includes("costTierScale") && !text.includes("ratings"), "旧选车道材料不进预检回包");
      assert.equal("ratedAgainst" in traits[laneIds[0]], false, "画像夹具只带硬事实");
      assert.ok(bytes <= 12800, `14 车道满额夹具回包 ≤ 12800 B（实际 ${bytes} B；改前同夹具 ${BEFORE_BYTES} B）`);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

for (const [label, workerContextFn, observed] of [
  ["worker 上下文", () => ({ reason: "env-marker", detail: "fixture" }), "lane profiles are not shown in a worker context"],
  ["判定抛错", () => { throw new Error("fixture"); }, "lane profiles could not be read — use wao lanes"],
]) test(`${label}：画像为 null、workers[] 不带用途（其余字段照常），整段回包无用途句`, async () => {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-worker-usage-"));
  try {
    const regPath = join(dir, "agents.json");
    // 车道键条目（夹具车道表注入）+ lanePolicy 带用途：非 worker 上下文会投影，
    // worker 不投影。
    writeFileSync(regPath, JSON.stringify({
      laneOverrides: { w: { cwd: "." } },
      lanePolicy: { w: { use: "满额夹具用途一句" } },
    }), "utf8");
    const lanesDoc = { ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [],
      lanes: [{ id: "w", backend: "claude-code", model: { id: "fixture-model" }, reasoning: {}, aliases: {} }] };
    const server = createWaoMcpServer({
      registryPath: regPath, runDir: join(dir, "runs"), userEnvReader: noopReader,
      loadLanesConfigFn: () => lanesDoc,
      workerContextFn,
    });
    const client = await buildClient(server);
    try {
      const res = await client.callTool({ name: "lead_preflight", arguments: {} });
      assert.ok(!res.isError, "回包合法");
      const text = res.content.find((b) => b.type === "text").text;
      const parsed = JSON.parse(text);
      assert.equal(parsed.lanes, null, "画像为 null（既有口径）");
      assert.ok(parsed.observations.includes(observed), "说明画像为什么不在");
      const w = parsed.workers[0];
      assert.equal(w.id, "w", "名单条目在场");
      assert.equal("costTier" in w, false, "已退役的 costTier 不带");
      assert.equal("use" in w, false, "用途不带");
      assert.equal("dispatchHold" in w, false, "其余瘦身口径不变（没设暂停不带）");
      assert.ok("certification" in w && "credentialAvailability" in w, "其余字段照常");
      assert.ok(!text.includes("满额夹具用途一句"), "整段回包文本里找不到那句用途");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// ===== 344 批：lanePlan（派工路线）——与 wao lanes --json 同源同计算 =====
//
// 聚合器经 application/lanePlan.js 的 preflightLanePlan（命令层走同一个
// computeLanePlan）。额度只借快照：读不出按未知（firm=false），预检照常。测试
// 注入 peekFn/routeStatePath——绝不碰真实快照与路线状态文件。

import { computeLanePlan } from "../../src/application/lanePlan.js";
import { LANE_PLAN_ISSUES_MAX } from "../../src/application/routePlan.js";

const PLAN_LANES_DOC = {
  ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
  lanes: [
    { id: "sol", backend: "codex", model: { id: "gpt-sol" }, reasoning: { effort: "high" }, aliases: {} },
    { id: "astra", backend: "codex", model: { id: "gpt-astra" }, reasoning: { effort: "medium" }, aliases: {} },
  ],
};
const PLAN_NOW = Date.UTC(2026, 11, 22, 8, 0);
const planReading = () => ({
  status: "ok", reasonCode: null,
  limits: [{ limitId: "codex", limitName: "Codex", windows: [
    { windowMins: 10080, usedPercent: 10, resetsAt: PLAN_NOW / 1000 + 86_400 * 3, nextRegen: null },
  ] }],
  resetCredits: null, ordinaryUsageAllowed: null, balances: [],
  observedAt: "2026-12-22T08:00:00.000Z", source: "codex-app-server",
});

/** 路线表夹具：sol/astra 接线 + routes（worker rotate）；同一份给命令与聚合器。 */
function makePlanEnv(dir, routes) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { sol: { cwd: "." }, astra: { cwd: "." } },
    ...(routes !== undefined ? { routes } : {}),
  }), "utf8");
  return registryPath;
}

test("344 lanePlan 在场且同源：聚合器 lanePlan 与同一个 computeLanePlan 的产物逐字段相等", async () => {
  const { registryFromDoc } = await import("../../src/registry.js");
  const { buildLanesView } = await import("../../src/application/lanesView.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-laneplan-"));
  try {
    const registryPath = makePlanEnv(dir, { worker: { order: ["sol", "astra"], mode: "rotate" } });
    const handle = registryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), PLAN_LANES_DOC, {});
    const routeStatePath = join(dir, "route-state.json");
    const result = await aggregateLeadPreflight({
      workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "a".repeat(40), dirty: false },
      registryPath, runDir: join(dir, "runs"),
      userEnvReader: noopReader,
      getRegistryInventoryFn: async () => ({ agents: [], issues: [], issuesTruncated: false }),
      lanesMergeDoc: PLAN_LANES_DOC,
      registryAttempt: { registry: handle, error: null, laneFacts: handle, lanesDoc: PLAN_LANES_DOC },
      laneProfilesFn: async () => null, // lanes 节不是本测的点；lanePlan 独立沉降
      nowMsFn: () => PLAN_NOW,
      listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
      workerContextFn: () => null,
      // 额度借读缝：给已知读数（与命令面 computeLanePlan 的输入对齐）。
      laneQuotaPeekFn: async () => ({
        readings: new Map([["sol", planReading()], ["astra", planReading()]]),
        cacheKeys: new Map([["sol", "k-plan"], ["astra", "k-plan"]]),
      }),
      routeStatePath,
      openItemsFn: async () => [],
      consultFailuresFn: async () => [],
      countProjectBucketsFn: async () => 0,
      gateStatusFn: async () => ({ free: true }),
      openFailuresFn: async () => null,
    });
    assert.ok(result.lanePlan, "聚合器 lanePlan 在场");
    assert.deepEqual(Object.keys(result.lanePlan.purposes.worker).sort(),
      ["candidates", "escalate", "escalateSurplus", "firm", "pick", "reason", "skipped"],
      "public shape lock: lead_preflight lanePlan.purposes.<purpose> 恰七键（不带内部派生字段）");
    assert.equal("adoptedCells" in result.lanePlan, false, "lead_preflight 的 lanePlan 不带内部派生字段");
    assert.equal(result.lanePlan.purposes.worker.pick, "sol", "rotate 无记录 → 第一格 sol");
    assert.equal(result.lanePlan.purposes.worker.firm, true, "读数已知 → firm");
    assert.equal(existsSync(routeStatePath), false, "预检面不写路线状态文件（persist=false）");

    // 同源证明：同一份输入直接调命令层用的公共函数 computeLanePlan，lanePlan
    // 逐字段相等（同一个函数，不另写）。
    const view = buildLanesView({
      handle, lanesDoc: PLAN_LANES_DOC,
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents: {
        sol: { id: "sol", backend: "codex", model: { id: "gpt-sol" }, reasoning: { effort: "high" } },
        astra: { id: "astra", backend: "codex", model: { id: "gpt-astra" }, reasoning: { effort: "medium" } },
      },
      readyRows: [], registryError: null,
    });
    const commandPlan = await computeLanePlan({
      laneHandle: handle, view,
      quotaById: new Map([["sol", planReading()], ["astra", planReading()]]),
      quotaCacheKeys: new Map([["sol", "k-plan"], ["astra", "k-plan"]]),
      quotaObservedAt: "2026-12-22T08:00:00.000Z",
      nowMs: PLAN_NOW, routeStatePath,
    });
    assert.deepEqual(result.lanePlan, commandPlan.plan, "同一个函数、同一份输入 → 逐字段相等");
  } finally { cleanupDir(dir); }
});

test("344 lanePlan：额度读不出 → 预检照常、firm=false；路线表没写 → null；worker 上下文 → null", async () => {
  const { registryFromDoc } = await import("../../src/registry.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-laneplan2-"));
  try {
    const registryPath = makePlanEnv(dir, { worker: { order: ["sol", "astra"], mode: "rotate" } });
    const handle = registryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), PLAN_LANES_DOC, {});
    const base = {
      workspaceBinding: { bound: true, source: "call_target", root: dir, gitHead: "a".repeat(40), dirty: false },
      registryPath, runDir: join(dir, "runs"),
      userEnvReader: noopReader,
      getRegistryInventoryFn: async () => ({ agents: [], issues: [], issuesTruncated: false }),
      lanesMergeDoc: PLAN_LANES_DOC,
      registryAttempt: { registry: handle, error: null, laneFacts: handle, lanesDoc: PLAN_LANES_DOC },
      laneProfilesFn: async () => null,
      nowMsFn: () => PLAN_NOW,
      listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
      workerContextFn: () => null,
      routeStatePath: join(dir, "route-state.json"),
      openItemsFn: async () => [],
      consultFailuresFn: async () => [],
      countProjectBucketsFn: async () => 0,
      gateStatusFn: async () => ({ free: true }),
      openFailuresFn: async () => null,
    };
    // 读不出（快照空 → read_failed/snapshot_miss）→ 预检照常给 lanePlan、firm=false。
    const failedReadings = () => new Map([
      ["sol", { status: "read_failed", reasonCode: "snapshot_miss", limits: [], resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: "2026-12-22T08:00:00.000Z", source: "codex-app-server" }],
      ["astra", { status: "read_failed", reasonCode: "snapshot_miss", limits: [], resetCredits: null, ordinaryUsageAllowed: null, balances: [], observedAt: "2026-12-22T08:00:00.000Z", source: "codex-app-server" }],
    ]);
    const failed = await aggregateLeadPreflight({
      ...base,
      laneQuotaPeekFn: async () => ({ readings: failedReadings(), cacheKeys: new Map([["sol", "k"], ["astra", "k"]]) }),
    });
    assert.ok(failed.lanePlan, "额度读不出：预检照常给 lanePlan");
    assert.equal(failed.lanePlan.purposes.worker.firm, false, "额度未知 → firm=false");
    assert.equal(failed.lanePlan.purposes.worker.pick, "sol", "unknown 不算紧张/不可用 → 挑选照常");
    assert.ok(!failed.warnings.some((w) => /lane plan/i.test(w)), "额度读不出不是警告（advisory 降级）");

    // 路线表没写 → lanePlan=null（键在场，不是失败）。
    const noRoutesDir = mkdtempSync(join(tmpdir(), "wao-m118-laneplan3-"));
    try {
      const reg2 = makePlanEnv(noRoutesDir, undefined);
      const handle2 = registryFromDoc(JSON.parse(readFileSync(reg2, "utf8")), PLAN_LANES_DOC, {});
      const noRoutes = await aggregateLeadPreflight({
        ...base,
        registryPath: reg2,
        registryAttempt: { registry: handle2, error: null, laneFacts: handle2, lanesDoc: PLAN_LANES_DOC },
        laneQuotaPeekFn: async () => ({ readings: new Map(), cacheKeys: new Map() }),
        routeStatePath: join(noRoutesDir, "route-state.json"),
      });
      assert.equal(noRoutes.lanePlan, null, "没写路线表 → lanePlan=null（不是失败）");
      assert.ok(!noRoutes.observations.some((o) => /lane plan/i.test(o)), "没写路线表不加观察行");

      // worker 上下文 → lanePlan=null（与 lanes 同一门）。
      const workerCtx = await aggregateLeadPreflight({
        ...base,
        workerContextFn: () => ({ reason: "env-marker", detail: "fixture" }),
        laneQuotaPeekFn: async () => { throw new Error("worker 上下文不该借读额度"); },
      });
      assert.equal(workerCtx.lanePlan, null, "worker 上下文 → lanePlan=null");
      assert.equal(workerCtx.lanes, null, "lanes 同口径");
      assert.ok(workerCtx.observations.includes("lane profiles are not shown in a worker context"), "既有观察行在场");
    } finally { cleanupDir(noRoutesDir); }
  } finally { cleanupDir(dir); }
});


// ── 344 续修二：MCP 入口的 lanePlan——非空过 LANE_PLAN_OUTPUT 校验；校验失败置
// null + 一条观察（子校验独立沉降，绝不连累其余各节）。 ──────────────────────────

test("344 续修二/三 MCP 入口：路线表夹具的非空 lanePlan 过 LANE_PLAN_OUTPUT 校验（工具入口，路径缝注入临时夹具）", async () => {
  const { registerLeadPreflight, LANE_PLAN_OUTPUT } = await import("../../src/mcp/tools/lead_preflight.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-laneplan-mcp-"));
  try {
    // zcode 车道（非 bigmodel 模型）→ 额度借读的 contextOf 给 null：无数据源
    // （no_source → untracked，结论照算）、无缓存键，不碰快照文件；路线表照算。
    // routeStatePath/quotaSnapshotPath 注入临时夹具（344 续修三）——绝不读本机
    // 真实路线状态/快照文件（本机有状态文件时 pick 会漂）。
    const regPath = join(dir, "agents.json");
    writeFileSync(regPath, JSON.stringify({
      laneOverrides: {
        sol: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: "." },
        astra: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: "." },
      },
      routes: { worker: { order: ["sol", "astra"], mode: "rotate" } },
    }), "utf8");
    const lanesDoc = {
      ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
      lanes: [
        { id: "sol", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} },
        { id: "astra", backend: "zcode", model: { id: "p1/m2" }, reasoning: { effort: "max" }, aliases: {} },
      ],
    };
    const handlers = {};
    registerLeadPreflight({
      register: (name, spec, handler) => { handlers[name] = handler; },
      registryPath: regPath,
      runDir: join(dir, "runs"),
      resolveWorkspaceBinding: async () => ({ bound: true, source: "server_config", root: dir, gitHead: "a".repeat(40), dirty: false }),
      resolveUserEnv: noopReader,
      serverLanesDoc: () => lanesDoc,
      laneProfilesFn: async () => null,
      workerContextFn: () => null,
      getRegistryInventoryFn: async () => ({ agents: [], issues: [], issuesTruncated: false }),
      listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
      routeStatePath: join(dir, "route-state.json"),
      quotaSnapshotPath: join(dir, "snapshot.json"),
    });
    const res = await handlers.lead_preflight({});
    assert.ok(!res.isError, "回包合法");
    const parsed = res.structuredContent;
    assert.ok(parsed.lanePlan, "MCP 工具入口的 lanePlan 在场（路线表写了）");
    assert.deepEqual(Object.keys(parsed.lanePlan.purposes.worker).sort(),
      ["candidates", "escalate", "escalateSurplus", "firm", "pick", "reason", "skipped"],
      "MCP lead_preflight 的 purposes.<purpose> 恰七键");
    const check = LANE_PLAN_OUTPUT.safeParse(parsed.lanePlan);
    assert.equal(check.success, true, `非空 lanePlan 过 LANE_PLAN_OUTPUT 校验（实际：${JSON.stringify(check.error?.issues?.slice(0, 3))}）`);
    assert.equal(parsed.lanePlan.purposes.worker.pick, "sol", "rotate 无记录 → 第一格");
    assert.equal(parsed.lanePlan.purposes.worker.firm, true, "contextOf null → no_source → untracked：结论照算，firm=true（续修三口径）");
    assert.equal(existsSync(join(dir, "route-state.json")), false, "路线状态走注入路径（本机真实文件未读，临时夹具未写）");
  } finally { cleanupDir(dir); }
});

test("351 修 MCP 入口：超量诊断有界汇总后预检仍有健康用途的路线（不把整段 lanePlan 挤成 null）", async () => {
  const { registerLeadPreflight, LANE_PLAN_OUTPUT } = await import("../../src/mcp/tools/lead_preflight.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-laneplan-many-"));
  try {
    const ghosts = Array.from({ length: 13 }, (_, i) => `ghost-${i + 1}`);
    const regPath = join(dir, "agents.json");
    writeFileSync(regPath, JSON.stringify({
      laneOverrides: {
        sol: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: "." },
        astra: { binary: "C:/wao-test-zcode/zcode.cjs", cwd: "." },
      },
      routes: {
        worker: { order: [["sol", "astra"], ghosts], mode: "first", fallback: "delivery-review" },
        "plan-review": { order: [["sol"]], mode: "rotate", fallback: "delivery-review" },
        "delivery-review": { order: [["sol"]], mode: "最快" },
        "frontend-design": { order: [["sol"]], mode: "first", fallback: "delivery-review" },
        image: { order: [["sol"]], mode: "first", fallback: "delivery-review" },
      },
    }), "utf8");
    const lanesDoc = {
      ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
      lanes: [
        { id: "sol", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} },
        { id: "astra", backend: "zcode", model: { id: "p1/m2" }, reasoning: { effort: "max" }, aliases: {} },
      ],
    };
    const handlers = {};
    registerLeadPreflight({
      register: (name, spec, handler) => { handlers[name] = handler; },
      registryPath: regPath,
      runDir: join(dir, "runs"),
      resolveWorkspaceBinding: async () => ({ bound: true, source: "server_config", root: dir, gitHead: "a".repeat(40), dirty: false }),
      resolveUserEnv: noopReader,
      serverLanesDoc: () => lanesDoc,
      laneProfilesFn: async () => null,
      workerContextFn: () => null,
      getRegistryInventoryFn: async () => ({ agents: [], issues: [], issuesTruncated: false }),
      listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
      routeStatePath: join(dir, "route-state.json"),
      quotaSnapshotPath: join(dir, "snapshot.json"),
    });
    const res = await handlers.lead_preflight({});
    assert.ok(!res.isError, "回包合法");
    const parsed = res.structuredContent;
    assert.ok(parsed.lanePlan, "超量诊断不让整段 lanePlan 变 null");
    assert.ok(parsed.lanePlan.purposes.worker, "健康用途的路线仍在");
    assert.equal(parsed.lanePlan.purposes.worker.pick, "sol", "健康用途照常给出首选");
    assert.equal(parsed.lanePlan.issues.length, LANE_PLAN_ISSUES_MAX + 1, "前 N 条 + 一条汇总");
    const rest = 13 + 1 + 4 - LANE_PLAN_ISSUES_MAX;
    assert.equal(parsed.lanePlan.issues.at(-1), `另有 ${rest} 条，见 \`wao registry validate\``, "末尾汇总指向 validate");
    assert.equal(LANE_PLAN_OUTPUT.safeParse(parsed.lanePlan).success, true, "汇总后仍过 wire output schema");
    assert.ok(!parsed.observations.includes("lane plan failed output validation — use wao lanes"), "没被校验降级");
  } finally { cleanupDir(dir); }
});

test("344 续修二 MCP 入口：lanePlan 校验失败 → 置 null + 一条观察（registerLeadPreflight 回放）", async () => {
  const { registerLeadPreflight, LANE_PLAN_OUTPUT } = await import("../../src/mcp/tools/lead_preflight.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-m118-laneplan-bad-"));
  try {
    const regPath = join(dir, "agents.json");
    writeFileSync(regPath, JSON.stringify({ laneOverrides: { w: { cwd: "." } } }), "utf8");
    const lanesDoc = {
      ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
      lanes: [{ id: "w", backend: "zcode", model: { id: "p1/m1" }, reasoning: { effort: "max" }, aliases: {} }],
    };
    const handlers = {};
    registerLeadPreflight({
      register: (name, spec, handler) => { handlers[name] = handler; },
      registryPath: regPath,
      runDir: join(dir, "runs"),
      resolveWorkspaceBinding: async () => ({ bound: true, source: "server_config", root: dir, gitHead: "a".repeat(40), dirty: false }),
      resolveUserEnv: noopReader,
      serverLanesDoc: () => lanesDoc,
      laneProfilesFn: async () => null,
      workerContextFn: () => null,
      getRegistryInventoryFn: async () => ({ agents: [], issues: [], issuesTruncated: false }),
      listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
      // 畸形 lanePlan（pick 不是 string）——聚合器原样透传，子校验在工具层兜底。
      lanePlanFn: async () => ({ purposes: { worker: { pick: 42, candidates: [], reason: "x", skipped: [], escalate: [], escalateSurplus: [], firm: true } }, notes: [], issues: [] }),
    });
    const res = await handlers.lead_preflight({});
    assert.ok(!res.isError, "子校验失败不连累整次调用");
    const parsed = res.structuredContent;
    assert.equal(parsed.lanePlan, null, "校验失败 → lanePlan 置 null");
    assert.ok(parsed.observations.includes("lane plan failed output validation — use wao lanes"), "一条观察说明降级");
    // 反证：畸形对象确实过不了校验（钉住子校验不是摆设）。
    assert.equal(LANE_PLAN_OUTPUT.safeParse({ purposes: { worker: { pick: 42 } }, notes: [], issues: [] }).success, false);
  } finally { cleanupDir(dir); }
});
