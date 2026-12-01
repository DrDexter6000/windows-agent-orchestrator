// test/mcp-surface/b165-mcpRunCorrectStopThenContinue.test.js
//
// 第 165 批（TD-394）: the MCP run_correct surface.
//   - input/output schema + annotations: stopThenContinue/observedSeq, the four
//     additive receipt fields, the destructive/non-idempotent annotations, the
//     prompt writing guidance;
//   - the two gates that run_continue also applies (nested-dispatch guard,
//     certification-list gate) are enforced on the stop-then-continue path
//     BEFORE anything is stopped;
//   - the old continuable/correctable dispatch inputs are gone.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWaoMcpServer } from "../../src/mcp/server.js";
import { JsonlTranscript, readTranscript, findState } from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";

const AGENT = "coder_hq";
const RUN = "run_b165_mcp_parent";

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-b165-mcp-repo-"));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
}
function makeRegistry(dir, repo) {
  const p = join(dir, "agents.json");
  writeFileSync(p, JSON.stringify({ agents: { [AGENT]: { backend: "claude-code", cwd: repo } } }), "utf8");
  return p;
}
async function buildInMemoryClient(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-test-client", version: "0.0.1" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}
const textOf = (res) => res.content?.find((b) => b.type === "text")?.text ?? "";

// A live, NON-correctable parent run (no run.background_submitted.correctable).
async function seedLiveParent(runDir, repo) {
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, RUN), { runId: RUN, agentId: AGENT });
  await t.append("run.background_submitted", { background: true, cwd: repo, deliveryRequested: false });
  await t.transitionState(null, "pending", "background_spawned");
  await t.append("run.started", { backend: "claude-code", cwd: repo });
  await t.append("session.created", { backend: "claude-code", backendSessionId: "provider-session-1", hostPid: 999999 });
  await t.transitionState("pending", "submitted", "spawned");
}

async function withServer({ certGateOverride, runImpl } = {}, fn) {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-mcp-"));
  const runDir = join(dir, "runs");
  const repo = makeRepo();
  try {
    mkdirSync(runDir, { recursive: true });
    const registryPath = makeRegistry(dir, repo);
    await seedLiveParent(runDir, repo);
    const server = createWaoMcpServer({
      registryPath,
      runDir,
      workspaceRoot: repo,
      ...(certGateOverride !== undefined ? { certGateOverride } : {}),
      ...(runImpl ? { correctRunFn: runImpl } : {}),
    });
    const client = await buildInMemoryClient(server);
    try {
      const callCorrect = async (args) => client.callTool({
        name: "run_correct",
        arguments: { runId: RUN, correctionId: "fix-1", prompt: "add the missing test", expectedWorkspaceRoot: repo, ...args },
      });
      return await fn({ callCorrect, client, dir, runDir, repo });
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

test("B165-MCP-1: schema + annotations — stopThenContinue/observedSeq in, four receipt fields out, destructive and NOT idempotent", async () => {
  await withServer({}, async ({ client }) => {
    const tool = (await client.listTools()).tools.find((t) => t.name === "run_correct");
    const input = tool.inputSchema.properties;
    assert.equal(input.stopThenContinue.type, "boolean");
    assert.equal(input.observedSeq.type, "integer");
    assert.equal("continuable" in input, false);
    assert.equal("correctable" in input, false);
    assert.match(tool.inputSchema.properties.prompt.description, /Only write what this turn should correct or add/);
    assert.match(tool.inputSchema.properties.prompt.description, /keeps the original task and context/);
    for (const key of ["stop", "childRunId", "continueRejectionReason", "stopThenContinue"]) {
      assert.ok(key in tool.outputSchema.properties, `output carries ${key}`);
    }
    const outcomes = tool.outputSchema.properties.outcome.enum;
    assert.ok(outcomes.includes("continued"));
    assert.ok(outcomes.includes("stopped_not_continued"));
    assert.equal(tool.annotations.destructiveHint, true);
    assert.equal(tool.annotations.idempotentHint, false);
    assert.match(tool.description, /NOT idempotent/);
  });
});

test("B165-MCP-2: cross-field validation — stopThenContinue:true without observedSeq is refused before the service", async () => {
  let calls = 0;
  await withServer({
    runImpl: async () => { calls += 1; return { runId: RUN, correctionId: "fix-1", outcome: "queued", reason: null }; },
  }, async ({ callCorrect }) => {
    const res = await callCorrect({ stopThenContinue: true });
    assert.equal(res.isError, true);
    assert.equal(calls, 0, "处理器在调用服务之前拒绝");
  });
});

test("B165-MCP-3: the nested-dispatch gate applies to stop-then-continue before anything is stopped", async () => {
  const savedWorker = process.env.WAO_IN_WORKER;
  const savedBypass = process.env.WAO_ALLOW_NESTED_DISPATCH;
  process.env.WAO_IN_WORKER = "1";
  delete process.env.WAO_ALLOW_NESTED_DISPATCH;
  try {
    await withServer({}, async ({ callCorrect, runDir }) => {
      const res = await callCorrect({ stopThenContinue: true, observedSeq: 0 });
      assert.equal(res.isError, true);
      assert.match(textOf(res), /nested dispatch refused/);
      const events = await readTranscript(resolveTranscriptPath(runDir, RUN));
      assert.equal(events.some((e) => e.type === "run.stop_requested"), false, "零停止事实");
      assert.equal(findState(events), "submitted", "运行未被停");
    });
  } finally {
    if (savedWorker === undefined) delete process.env.WAO_IN_WORKER; else process.env.WAO_IN_WORKER = savedWorker;
    if (savedBypass === undefined) delete process.env.WAO_ALLOW_NESTED_DISPATCH; else process.env.WAO_ALLOW_NESTED_DISPATCH = savedBypass;
  }
});

test("B165-MCP-4: the certification-list gate applies to stop-then-continue before anything is stopped", async () => {
  await withServer({ certGateOverride: true }, async ({ callCorrect, runDir }) => {
    const res = await callCorrect({ stopThenContinue: true, observedSeq: 0 });
    assert.equal(res.isError, true);
    assert.match(textOf(res), /certification-list gate/);
    const events = await readTranscript(resolveTranscriptPath(runDir, RUN));
    assert.equal(events.some((e) => e.type === "run.stop_requested"), false, "零停止事实");
    assert.equal(findState(events), "submitted", "运行未被停");
  });
});

test("B165-MCP-5: not_correctable carries a nextStep naming stopThenContinue + observedSeq; terminal_run points at run_continue", async () => {
  await withServer({}, async ({ callCorrect, runDir }) => {
    const res = await callCorrect({});
    assert.equal(res.isError, undefined);
    const parsed = JSON.parse(textOf(res));
    assert.equal(parsed.outcome, "rejected");
    assert.equal(parsed.reason, "not_correctable");
    assert.equal(parsed.stop, null);
    assert.equal(parsed.childRunId, null);
    assert.equal(parsed.continueRejectionReason, null);
    assert.equal(parsed.stopThenContinue, null);
    assert.match(parsed.nextStep, /stopThenContinue: true/);
    assert.match(parsed.nextStep, /observedSeq/);

    // Explicit stop-then-continue whose read-only preflight refuses: the run is
    // NOT stopped and the receipt says so (no contradictory nextStep).
    const refused = JSON.parse(textOf(await callCorrect({ stopThenContinue: true, observedSeq: 0 })));
    assert.equal(refused.outcome, "rejected");
    assert.equal(refused.reason, "not_correctable");
    assert.equal(refused.stopThenContinue, "refused_before_stop");
    assert.equal(refused.continueRejectionReason, "not_continuable");
    assert.equal(refused.stop, null);
    assert.match(refused.nextStep, /Continuation eligibility was refused \(not_continuable\)/);
    assert.match(refused.nextStep, /NOT stopped/);
    assert.match(refused.nextStep, /run_continue/);
    assert.match(refused.nextStep, /run_stop/);
    assert.equal(findState(await readTranscript(resolveTranscriptPath(runDir, RUN))), "submitted", "运行没有被停");

    // Terminalize the run, then ask again.
    const path = resolveTranscriptPath(runDir, RUN);
    const events = await readTranscript(path);
    const t = new JsonlTranscript(path, { runId: RUN, agentId: AGENT, initialSeq: events.at(-1)?.seq });
    await t.transitionState("submitted", "completed", "done");
    const terminal = await callCorrect({});
    const parsedTerminal = JSON.parse(textOf(terminal));
    assert.equal(parsedTerminal.reason, "terminal_run");
    assert.match(parsedTerminal.nextStep, /run_continue/);
  });
});

test("B165-MCP-6: stop refusals map to the right nextStep (stop_refused vs terminal_run), and stop.refusal is a closed enum", async () => {
  const refused = {
    runId: RUN, correctionId: "fix-1", outcome: "rejected", reason: "not_correctable",
    stop: { requested: true, verified: false, refusal: "observation_stale" },
    childRunId: null, continueRejectionReason: null, stopThenContinue: "performed",
  };
  await withServer({ runImpl: async () => refused }, async ({ callCorrect }) => {
    const parsed = JSON.parse(textOf(await callCorrect({ stopThenContinue: true, observedSeq: 0 })));
    assert.equal(parsed.stopThenContinue, "performed");
    assert.equal(parsed.stop.refusal, "observation_stale");
    assert.match(parsed.nextStep, /The stop was refused \(observation_stale\); see stop\.refusal/);
    assert.match(parsed.nextStep, /NOT stopped/);
    assert.doesNotMatch(parsed.nextStep, /no in-flight correction channel/);
  });
  const terminal = {
    runId: RUN, correctionId: "fix-1", outcome: "rejected", reason: "terminal_run",
    stop: { requested: true, verified: false, refusal: "terminal" },
    childRunId: null, continueRejectionReason: null, stopThenContinue: null,
  };
  await withServer({ runImpl: async () => terminal }, async ({ callCorrect }) => {
    const parsed = JSON.parse(textOf(await callCorrect({ stopThenContinue: true, observedSeq: 0 })));
    assert.equal(parsed.reason, "terminal_run");
    assert.equal(parsed.stopThenContinue, null);
    assert.match(parsed.nextStep, /run_continue/);
  });
});

test("B165-MCP-7: a crash-replayed parent is refused before stopping, with a nextStep to dispatch a new run", async () => {
  const replayed = {
    runId: RUN, correctionId: "fix-1", outcome: "rejected", reason: "not_correctable",
    stop: null, childRunId: null, continueRejectionReason: "parent_resumed",
    stopThenContinue: "refused_before_stop",
  };
  await withServer({ runImpl: async () => replayed }, async ({ callCorrect, runDir }) => {
    const parsed = JSON.parse(textOf(await callCorrect({ stopThenContinue: true, observedSeq: 0 })));
    assert.equal(parsed.stopThenContinue, "refused_before_stop");
    assert.equal(parsed.continueRejectionReason, "parent_resumed");
    assert.equal(parsed.stop, null);
    assert.match(parsed.nextStep, /replayed after a crash.*Dispatch a new run/);
    assert.equal(findState(await readTranscript(resolveTranscriptPath(runDir, RUN))), "submitted", "运行没有被停");
  });
});
