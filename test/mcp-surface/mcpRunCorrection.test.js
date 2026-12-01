// test/mcpRunCorrection.test.js
//
// M12-16: queued in-flight correction — MCP transport boundary.
//
// Real SDK client ↔ server (InMemoryTransport) exercising the run_correct tool:
// the schema, the workspace/runId binding, the closed-set outcome projection,
// and the "never echo the prompt" safe-surface invariant. Malformed/oversize
// input is rejected at the schema layer, so the application service is NEVER
// called (call count 0). WAO is a deterministic transport: "queued" proves a
// durable append — NOT model execution (queued ≠ delivered ≠ executed).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import { JsonlTranscript } from "../../src/transcript.js";
import {
  CORRECTION_OUTCOMES,
  CORRECTION_REJECTION_REASONS,
  CORRECTION_PROMPT_MAX_LEN,
} from "../../src/application/runCorrection.js";

const RUN_ID = "run_20260810120000000aaaa";

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name t", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m init", { cwd: dir, stdio: "pipe" });
}

function makeRegistry(dir) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(
    registryPath,
    JSON.stringify({ agents: { coder_hq: { backend: "claude-code", cwd: dir } } }),
    "utf8",
  );
  return registryPath;
}

// Seed a correctable, running run transcript into runDir so correctRun finds it.
function seedCorrectableRun(dir, { runId = RUN_ID, terminal = false, correctable = true, continuedChildRunId = null } = {}) {
  const runsDir = join(dir, "runs");
  mkdirSync(runsDir, { recursive: true });
  const filePath = join(runsDir, `${runId}.jsonl`);
  const t = new JsonlTranscript(filePath, { runId, agentId: "coder_hq" });
  // Build it synchronously in order (the service re-reads from disk).
  return (async () => {
    await t.append("run.background_submitted", {
      background: true,
      cwd: dir,
      ...(correctable ? { correctable: true } : {}),
    });
    await t.transitionState(null, "pending", "background_spawned");
    await t.append("session.created", { backend: "process", backendSessionId: "proc_1" });
    await t.append("run.started", {
      backend: "claude-code",
      cwd: dir,
      worktreePath: dir,
      worktreeBranch: "wao/main",
    });
    await t.transitionState("pending", "submitted", "spawned");
    if (terminal) {
      await t.transitionState("submitted", "completed", "done", {
        factEvents: [{ type: "run.completed", payload: {} }],
      });
    }
    // TD-401：先停再续成功之后落盘的幂等键（同 id 重试原样回报同一个子运行）。
    if (continuedChildRunId !== null) {
      await t.append("run.correction_continued", { correctionId: "fix-1", childRunId: continuedChildRunId });
    }
    return filePath;
  })();
}

async function buildServerClient({ dir, registryPath, overrides = {} }) {
  const { createWaoMcpServer } = await import("../../src/mcp/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const server = createWaoMcpServer({
    registryPath,
    runDir: join(dir, "runs"),
    workspaceRoot: dir,
    ...overrides,
  });
  const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client };
}

// Run a tool call that may be rejected by the SDK schema layer (returns a result
// OR throws). Captures both and normalizes into { threw, res }.
async function safeCall(client, args) {
  try {
    const res = await client.callTool(args);
    return { threw: false, res };
  } catch (e) {
    return { threw: true, res: null, err: e };
  }
}

// =====================================================================
// Schema + binding + closed-set outcome
// =====================================================================

test("M12-16-MCP-1: run_correct on a running correctable run → outcome queued, closed-set shape, service called once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-1-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    let calls = 0;
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: { correctRunFn: async (args) => { calls += 1; return (await import("../../src/application/runCorrection.js")).correctRun(args); } },
    });
    try {
      const { threw, res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "fix-1", prompt: "please also add a test for the empty-input branch", expectedWorkspaceRoot: dir },
      });
      assert.equal(threw, false, "valid call must not throw");
      assert.equal(calls, 1, "service called exactly once");
      const sc = res.structuredContent;
      assert.equal(sc.runId, RUN_ID);
      assert.equal(sc.correctionId, "fix-1");
      assert.equal(sc.outcome, "queued");
      assert.equal(sc.reason, null, "reason is null on a non-rejected outcome");
      assert.ok(CORRECTION_OUTCOMES.includes(sc.outcome), "outcome is a closed-set member");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-2: run_correct NEVER echoes the prompt through the safe surface", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-2-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const secret = "test-secret-marker-mcpcorr";
      const { threw, res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "c1", prompt: secret, expectedWorkspaceRoot: dir },
      });
      assert.equal(threw, false);
      // structuredContent must not carry the prompt or a prompt key.
      assert.equal(JSON.stringify(res.structuredContent).includes(secret), false, "structuredContent must not echo the prompt");
      assert.equal("prompt" in (res.structuredContent ?? {}), false, "no prompt key in the result");
      // The text content must not echo it either.
      const text = (res.content ?? []).map((c) => c.text || "").join("");
      assert.equal(text.includes(secret), false, "text content must not echo the prompt");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-3: unknown runId → outcome rejected/unknown_run (closed-set refusal, NOT a generic tool error)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-3-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const { threw, res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: "run_20260101000000000zzzz", correctionId: "c1", prompt: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(threw, false, "a refusal is a structured result, not a throw");
      assert.ok(!res.isError, "a refusal is NOT an isError tool failure");
      const sc = res.structuredContent;
      assert.equal(sc.outcome, "rejected");
      assert.equal(sc.reason, "unknown_run");
      assert.ok(CORRECTION_REJECTION_REASONS.includes(sc.reason), "reason is a closed-set member");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-4: terminal run → outcome rejected/terminal_run (closed-set, service reached once)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-4-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir, { terminal: true });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const { threw, res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "c1", prompt: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(threw, false);
      const sc = res.structuredContent;
      assert.equal(sc.outcome, "rejected");
      assert.equal(sc.reason, "terminal_run");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-4b (TD-401): the stop-then-continue retry description matches the code (durable continued replays the same child)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-4b-"));
  try {
    makeGitRepo(dir);
    const CHILD = "run_20260810120000000bbbb";
    await seedCorrectableRun(dir, { terminal: true, continuedChildRunId: CHILD });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      // The run.correction_continued record is durable: retrying the SAME
      // correctionId on the now-terminal parent re-reports `continued` and the
      // same childRunId — it must NOT fall into the terminal_run gate.
      const { threw, res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "fix-1", prompt: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(threw, false);
      const sc = res.structuredContent;
      assert.equal(sc.outcome, "continued");
      assert.equal(sc.reason, null);
      assert.equal(sc.childRunId, CHILD, "the same childRunId is replayed");
      assert.equal(sc.stopThenContinue, "performed");
      assert.deepEqual(sc.stop, { requested: true, verified: true, refusal: null });

      // The tool description must describe exactly that: NOT idempotent stays,
      // the old false "a same-id retry sees a terminal parent (terminal_run)"
      // claim is gone, and the durable-replay rule is stated.
      const tool = (await client.listTools()).tools.find((t) => t.name === "run_correct");
      assert.match(tool.description, /NOT idempotent/, "先停再续不是幂等的意思仍在");
      assert.match(tool.description, /a same-id retry replays the durable receipt/);
      assert.match(tool.description, /same childRunId/);
      assert.doesNotMatch(tool.description, /a same-id retry sees a terminal parent/,
        "the old terminal_run-always claim must not come back");
      // TD-401 续修：queued 只证明请求已持久写入——投递在之后，也可能失败；不能
      // 让说明读成"已经送达 provider"。Git 校验只在说明里能说，必须写明。
      assert.match(tool.description, /queued means only the request is durably written/);
      assert.match(tool.description, /not delivered, NOT model-executed/);
      assert.match(tool.description, /provider delivery happens later and may fail/);
      assert.match(tool.description, /run_activity shows delivered\/delivery_failed/);
      assert.match(tool.description, /absolute Git worktree top-level/);
      assert.doesNotMatch(tool.description, /queued = appended/, "旧措辞会让人以为 queued 已投递");
      assert.doesNotMatch(tool.description, /sent to the live provider stdin/, "投递不在 queued 之前");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-5: no session binding at all → the call's target still authorizes (service called); missing target → fixed refusal, service NOT called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-5-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    let calls = 0;
    const { createWaoMcpServer } = await import("../../src/mcp/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    // No workspaceRoot, and the client declares no roots capability → unbound.
    const server = createWaoMcpServer({
      registryPath: makeRegistry(dir),
      runDir: join(dir, "runs"),
      correctRunFn: async (input) => { calls += 1; return { runId: input.runId, correctionId: input.correctionId, outcome: "queued" }; },
    });
    const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const { threw, res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "c1", prompt: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(threw, false);
      // the target comes from THIS call — an entirely unbound server
      // still executes a correctly-targeted correction (zero binding read).
      assert.equal(calls, 1, "service called once on the call's own target");
      assert.equal(res.isError, undefined, "no error: the call is self-authorized");
      // Follow-up (same server): a call WITHOUT the target is refused before
      // the service — 第 135 批起 wire 校验先行（schema 标必填，SDK InvalidParams
      // 点名参数）；处理器固定文案保留为兜底（wire 上不可达，此处不经过）。
      const noTarget = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "c1", prompt: "x" },
      });
      assert.equal(noTarget.threw, false);
      assert.equal(noTarget.res.isError, true, "missing target refused");
      const noTargetText = (noTarget.res.content ?? []).map((c) => c.text || "").join("");
      assert.match(noTargetText, /expectedWorkspaceRoot/, "refusal names the parameter");
      assert.match(noTargetText, /Required|invalid_type/, "wire-level required rejection");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// Schema rejection — service NEVER reached (call count 0)
// =====================================================================

test("M12-16-MCP-6: oversize prompt is rejected at the schema layer — service call count 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-6-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    let calls = 0;
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: { correctRunFn: async () => { calls += 1; return { outcome: "queued" }; } },
    });
    try {
      const oversize = "a".repeat(CORRECTION_PROMPT_MAX_LEN + 1);
      const { res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "c1", prompt: oversize },
      });
      assert.equal(calls, 0, "oversize prompt must NOT reach the service");
      // Rejected — either a thrown JSON-RPC error (res null) or an isError result.
      const ok = res === null || res?.isError === true;
      assert.ok(ok, "oversize prompt is rejected (no queued/delivered outcome)");
      const sc = res?.structuredContent;
      assert.ok(!sc || sc.outcome === undefined, "no structured outcome produced");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-7: malformed correctionId is rejected at the schema layer — service call count 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-7-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    let calls = 0;
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: { correctRunFn: async () => { calls += 1; return { outcome: "queued" }; } },
    });
    try {
      for (const bad of ["has space", "slash/here", "dot.here", ""]) {
        calls = 0;
        const { res } = await safeCall(client, {
          name: "run_correct",
          arguments: { runId: RUN_ID, correctionId: bad, prompt: "x" },
        });
        assert.equal(calls, 0, `malformed correctionId ${JSON.stringify(bad)} must NOT reach the service`);
        const ok = res === null || res?.isError === true;
        assert.ok(ok, `malformed correctionId ${JSON.stringify(bad)} is rejected`);
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16-MCP-8: missing required field is rejected at the schema layer — service call count 0", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-mcp-corr-8-"));
  try {
    makeGitRepo(dir);
    await seedCorrectableRun(dir);
    let calls = 0;
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: { correctRunFn: async () => { calls += 1; return { outcome: "queued" }; } },
    });
    try {
      // prompt is required; omitting it must be rejected before the service runs.
      const { res } = await safeCall(client, {
        name: "run_correct",
        arguments: { runId: RUN_ID, correctionId: "c1" },
      });
      assert.equal(calls, 0, "missing required field must NOT reach the service");
      const ok = res === null || res?.isError === true;
      assert.ok(ok, "missing required field is rejected");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
