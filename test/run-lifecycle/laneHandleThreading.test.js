// test/run-lifecycle/laneHandleThreading.test.js
//
// 第 266 批：**一次请求一个注册表句柄**。执行链（派发 / 续接 / 纠偏先停再续 /
// 会审扇出）的入口在自己的入口合成一次句柄，往下传同一个对象；链上的服务不读盘、
// 不重建。这里用**计数注入**证明"恰合成一次"，并断言下游拿到的就是那一个对象。
//
// 入口都走真实处理函数（MCP 工具 / CLI 命令），只把外圈的东西换成桩：
//   - readRegistryFn（MCP server 注入缝）/ config.readRegistry（CLI 注入缝）= 计数合成器；
//   - dispatcher / continueRunFn / correctRunFn / deps.runConsult = 下游捕获桩。
// 句柄对象本身用真实合成器（readRegistry）造——不是手写瘦对象。
import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWaoMcpServer } from "../../src/mcp/server.js";
import { consultCommand } from "../../src/commands/consult.js";
import { correctRun } from "../../src/application/runCorrection.js";
import { registryFromDoc, readRegistry } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");

// ===== helpers =====

function makeGitRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-b266-handle-repo-"));
  const run = (cmd) => execSync(cmd, { cwd: repo, stdio: "pipe" });
  run("git init");
  run("git config user.email t@t.com");
  run("git config user.name T");
  writeFileSync(join(repo, "README.md"), "# t\n", "utf8");
  run("git add -A");
  run("git commit -m init");
  return repo;
}

function writeRegistryFile(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

/** 计数合成器：真实 readRegistry + 每次调用记一次、留下最后一个句柄。 */
function countingRegistryReader() {
  const state = { reads: 0, last: null };
  const read = async (registryPath, lanesDoc) => {
    state.reads += 1;
    state.last = await readRegistry(registryPath, lanesDoc);
    return state.last;
  };
  return { state, read };
}

async function mcpClientFor(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-b266-client", version: "0.0.1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function cleanup(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ===== 1. 派发：MCP run_dispatch 入口合成一次，dispatcher 收到同一个句柄 =====

test("一次请求一个句柄·派发：run_dispatch 入口合成恰一次，dispatcher 收到同一句柄", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b266-dispatch-"));
  let server = null;
  let client = null;
  try {
    const repo = makeGitRepo();
    const registryPath = writeRegistryFile(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    const { state, read } = countingRegistryReader();
    const calls = [];
    server = createWaoMcpServer({
      registryPath,
      runDir: join(dir, "runs"),
      workspaceRoot: repo,
      certGateOverride: false,
      readRegistryFn: read,
      dispatchRunFn: async (input) => {
        calls.push(input);
        return {
          accepted: true, runId: "run_b266_dispatch", agentId: "coder_low",
          state: "pending", providerSessionRouting: "not_used", continuable: false,
        };
      },
    });
    client = await mcpClientFor(server);
    const res = await client.callTool({
      name: "run_dispatch",
      arguments: { agentId: "coder_low", prompt: "t", expectedWorkspaceRoot: repo },
    });
    assert.equal(res.isError, undefined, "受理成功");
    assert.equal(state.reads, 1, "入口恰合成一次注册表句柄（下游不重读）");
    assert.equal(calls.length, 1, "dispatcher 恰调用一次");
    assert.equal(calls[0].registry, state.last, "dispatcher 收到的是入口合成的同一个句柄对象");
  } finally {
    if (client) await client.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    cleanup(dir);
  }
});

// ===== 2. 续接：MCP run_continue 入口合成一次，continueRun 收到同一个句柄 =====

function seedParentTranscript(runDir, runId, agentId, cwd) {
  mkdirSync(runDir, { recursive: true });
  const events = [
    { type: "run.background_submitted", runId, agentId, background: true, cwd, deliveryRequested: false, seq: 1, ts: "2026-12-11T00:00:00.000Z" },
    { type: "run.started", runId, agentId, backend: "claude-code", cwd, seq: 2, ts: "2026-12-11T00:00:00.100Z" },
    { type: "run.state_change", runId, agentId, from: null, to: "pending", reason: "background_spawned", seq: 3, ts: "2026-12-11T00:00:00.200Z" },
    { type: "run.state_change", runId, agentId, from: "pending", to: "submitted", reason: "spawned", seq: 4, ts: "2026-12-11T00:00:00.300Z" },
    { type: "run.state_change", runId, agentId, from: "submitted", to: "running", reason: "first_event", seq: 5, ts: "2026-12-11T00:00:00.400Z" },
  ];
  writeFileSync(
    resolveTranscriptPath(runDir, runId),
    events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    "utf8",
  );
}

test("一次请求一个句柄·续接：run_continue 入口合成恰一次，continueRun 收到同一句柄", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b266-continue-"));
  let server = null;
  let client = null;
  try {
    const repo = makeGitRepo();
    const runtimeDir = mkdtempSync(join(tmpdir(), "wao-b266-continue-runs-"));
    try {
      const runDir = join(runtimeDir, "runs");
      const registryPath = writeRegistryFile(dir, { coder_hq: { backend: "claude-code", cwd: repo } });
      seedParentTranscript(runDir, "run_b266_parent", "coder_hq", repo);
      const { state, read } = countingRegistryReader();
      const calls = [];
      server = createWaoMcpServer({
        registryPath,
        runDir,
        workspaceRoot: repo,
        certGateOverride: false,
        readRegistryFn: read,
        continueRunFn: async (input) => {
          calls.push(input);
          return {
            accepted: true, runId: "run_b266_child", agentId: "coder_hq",
            parentRunId: input.parentRunId, continuation: true,
            rootRunId: input.parentRunId, state: "pending", providerSessionRouting: "not_used",
          };
        },
      });
      client = await mcpClientFor(server);
      const res = await client.callTool({
        name: "run_continue",
        arguments: { parentRunId: "run_b266_parent", prompt: "fix", expectedWorkspaceRoot: repo },
      });
      assert.equal(res.isError, undefined, "受理成功");
      assert.equal(state.reads, 1, "入口恰合成一次注册表句柄（续接服务不重读）");
      assert.equal(calls.length, 1, "continueRun 恰调用一次");
      assert.equal(calls[0].registry, state.last, "continueRun 收到的是入口合成的同一个句柄对象");
    } finally {
      cleanup(runtimeDir);
    }
  } finally {
    if (client) await client.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    cleanup(dir);
  }
});

// ===== 3. 纠偏先停再续：入口合成一次；预检/停止/续派共用同一个句柄 =====

test("一次请求一个句柄·纠偏先停再续：run_correct 入口合成恰一次，correctRun 收到同一句柄", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b266-correct-"));
  let server = null;
  let client = null;
  try {
    const repo = makeGitRepo();
    const registryPath = writeRegistryFile(dir, { coder_low: { backend: "claude-code", cwd: repo } });
    const { state, read } = countingRegistryReader();
    let lanesLoads = 0;
    const calls = [];
    server = createWaoMcpServer({
      registryPath,
      runDir: join(dir, "runs"),
      workspaceRoot: repo,
      certGateOverride: false,
      readRegistryFn: read,
      // 第 266 批续修：入口读一次车道表，句柄合成与边界门校验共用同一份。
      loadLanesConfigFn: () => { lanesLoads += 1; return loadLanesConfig(); },
      correctRunFn: async (input) => {
        calls.push(input);
        // 像真正的 correctRun 一样：先停再续时调用边界门（prepareContinueCall）。
        // 这条调用是"单读"修复的保护点——门若自己再读一次车道表，lanesLoads 会变 2。
        assert.equal(typeof input.continueOptions?.prepareCall, "function", "先停再续带边界门");
        const gated = await input.continueOptions.prepareCall();
        assert.equal(gated?.ok, true, `边界门放行（实际：${gated?.text ?? ""}）`);
        return {
          runId: input.runId,
          correctionId: input.correctionId,
          outcome: "queued",
          reason: null,
          stop: null,
          childRunId: null,
          continueRejectionReason: null,
          stopThenContinue: "not_needed",
        };
      },
    });
    client = await mcpClientFor(server);
    const res = await client.callTool({
      name: "run_correct",
      arguments: {
        runId: "run_b266_correct",
        correctionId: "c1",
        prompt: "continue this",
        expectedWorkspaceRoot: repo,
        stopThenContinue: true,
        observedSeq: 1,
      },
    });
    assert.equal(res.isError, undefined, "回执成立");
    assert.equal(lanesLoads, 1, "一次请求恰读一次车道表（句柄合成与边界门校验共用，不重读）");
    assert.equal(state.reads, 1, "入口恰合成一次注册表句柄（纠偏链不重读）");
    assert.equal(calls.length, 1, "correctRun 恰调用一次");
    assert.equal(calls[0].registry, state.last, "correctRun 收到的是入口合成的同一个句柄对象");
  } finally {
    if (client) await client.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    cleanup(dir);
  }
});

test("一次请求一个句柄·纠偏链内部：预检 / 停止 / 续派收到同一个句柄（先停再续共用一个）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b266-correct-chain-"));
  try {
    const repo = makeGitRepo();
    const runDir = join(dir, "runs");
    const runId = "run_b266_correct_chain";
    seedParentTranscript(runDir, runId, "coder_hq", repo);
    const handle = registryFromDoc(
      { agents: { coder_hq: { backend: "claude-code", cwd: repo } } },
      null,
    );
    const seen = { preflight: null, stop: null, continue: null };
    const result = await correctRun({
      runId,
      correctionId: "c1",
      prompt: "continue this",
      runDir,
      authorizedWorkspaceRoot: repo,
      stopThenContinue: true,
      observedSeq: 3,
      registryPath: "unused",
      registry: handle,
      // 停止是 correctRun 的顶层注入缝（预检/续派在 continueOptions 里）。
      stopRunFn: async (input) => {
        seen.stop = input.registry;
        return { stopVerified: true, terminalAccepted: true };
      },
      continueOptions: {
        preflightContinueFn: async (input) => {
          seen.preflight = input.registry;
          return { ok: true, plan: {} };
        },
        continueRunFn: async (input) => {
          seen.continue = input.registry;
          return {
            accepted: true, runId: "run_b266_correct_child", agentId: "coder_hq",
            parentRunId: runId, continuation: true, rootRunId: runId, state: "pending",
          };
        },
      },
    });
    assert.equal(result.outcome, "continued", "先停再续走通");
    assert.equal(seen.preflight, handle, "预检收到同一个句柄");
    assert.equal(seen.stop, handle, "停止收到同一个句柄");
    assert.equal(seen.continue, handle, "续派收到同一个句柄");
  } finally {
    cleanup(dir);
  }
});

// ===== 4. 会审扇出：CLI consult 入口合成一次，runConsult 收到同一个句柄 =====

test("一次请求一个句柄·会审扇出：consult 命令入口合成恰一次，runConsult 收到同一句柄", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b266-consult-"));
  const logs = [];
  const originalLog = console.log;
  const originalError = console.error;
  try {
    const repo = makeGitRepo();
    const registryPath = writeRegistryFile(dir, {
      seat_a: { backend: "claude-code", cwd: repo },
      seat_b: { backend: "claude-code", cwd: repo },
    });
    const { state, read } = countingRegistryReader();
    const captured = { input: null };
    const lanesDoc = { ok: true, path: "<fixture>", sha256: "c".repeat(64), issues: [], rolesHint: [], lanes: [] };
    console.log = (...args) => { logs.push(args.join(" ")); };
    console.error = () => {};
    await consultCommand(
      ["run", "brief.md", "--seats", "seat_a,seat_b", "--format", "json", "--registry", registryPath, "--cwd", repo],
      {
        registry: registryPath,
        runDir: join(dir, "runs"),
        consultsDir: join(dir, "consults"),
        readRegistry: read,
        lanesDocFn: () => lanesDoc,
      },
      {
        runConsult: async (input) => {
          captured.input = input;
          return { consultId: "consult_b266_handle", seats: [], elapsedMs: 0 };
        },
      },
    );
    assert.equal(state.reads, 1, "命令入口恰合成一次注册表句柄（会审服务不重读）");
    assert.ok(captured.input, "会审服务被调用");
    assert.equal(captured.input.registryAttempt?.registry, state.last, "会审服务收到的是入口合成的同一个读取结果（句柄在其内）");
  } finally {
    console.log = originalLog;
    console.error = originalError;
    cleanup(dir);
  }
});

// ===== 5. 会审扇出：每个席位派发拿到的都是同一个句柄（不止服务入口） =====

test("一次请求一个句柄·会审扇出：每个席位派发收到的都是同一个句柄对象", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b266-consult-seats-"));
  try {
    const repo = makeGitRepo();
    const { runConsult } = await import("../../src/application/consultService.js");
    const handle = registryFromDoc({
      agents: {
        seat_a: { backend: "claude-code", cwd: repo },
        seat_b: { backend: "claude-code", cwd: repo },
        seat_c: { backend: "claude-code", cwd: repo },
      },
    }, null);
    const seats = ["seat_a", "seat_b", "seat_c"];
    const dispatched = [];
    const result = await runConsult({
      briefText: "## Q1 可行吗\n",
      seats: seats.map((agentId) => ({ agentId })),
      registryPath: join(dir, "agents.json"),
      runDir: join(dir, "runs"),
      consultsDir: join(dir, "consults"),
      budgetMs: 0,
      budgetFloorMs: 0,
      pollIntervalMs: 1,
      // 入口读取结果（合成模块 readRegistryAttempt 的产物）：服务只收这一个对象。
      registryAttempt: { registry: handle, error: null, laneFacts: handle },
      dispatchFn: async (input) => {
        dispatched.push(input);
        return { accepted: true, runId: `run_${input.agentId}`, agentId: input.agentId, state: "pending" };
      },
      readTranscriptFn: async () => [],
      writeFileFn: async () => {},
      mkdirFn: async () => {},
      renameFn: async () => {},
      rmFn: async () => {},
      readdirFn: async () => [],
      sleepFn: async () => {},
      idFn: () => "consult_b266_seats",
    });
    assert.equal(result?.seats?.length, 3, "三席都成回执");
    assert.equal(dispatched.length, 3, "三席都真正派发");
    for (const input of dispatched) {
      assert.equal(input.registry, handle, `席位 ${input.agentId} 收到同一个句柄对象`);
    }
  } finally {
    cleanup(dir);
  }
});