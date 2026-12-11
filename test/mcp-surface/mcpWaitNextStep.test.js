// test/mcp-surface/mcpWaitNextStep.test.js
//
// 决定 0095（第 49 批）第 7.6 节：MCP 等待族 nextStep 的 wire 事实与
// 新上下限/缺省（一律从常量取数）。真实 MCP server + in-memory transport。
// 批 119：MCP run_wait 工具已真删除——原 NS-M1/M2 的 run_wait wire 测试随工具
// 退役（CLI runs wait 的 nextStep 由 runsWait.test.js 覆盖）；等待族的 MCP 面
// 事实全部落在 run_await_result（NS-M1 重写为其输入上下限/缺省）。
// 覆盖：
//   - run_await_result：输入 0..270000、缺省 45000（常量），无 nextStep。
//   - run_consult：缺省 45000（描述与 schema 一致）。
//   - run_delivery：带 waitMs 且到期未收口 → nextStep；不带 waitMs → 无。
//   - run_dispatch / run_continue：accepted:true → 静态 nextStep；拒绝给闭集下一步
//     （第 265 批续修 1：同一份共享来源，见 continuation_refused）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

import { createWaoMcpServer } from "../../src/mcp/server.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  RUN_AWAIT_RESULT_MIN_MS,
  RUN_AWAIT_RESULT_MAX_MS,
  RUN_AWAIT_RESULT_DEFAULT_MS,
} from "../../src/application/runAwaitResult.js";
import { buildContinuationRefusedNextStep } from "../../src/application/runNextStep.js";
import { RUN_CONTINUE_OUTPUT } from "../../src/mcp/tools/run_continue.js";

// ===== Helpers =====

function cleanupDir(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

function makeGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  writeFileSync(join(dir, "R.md"), "x\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: dir });
}

function makeRegistry(dir) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    agents: { coder_low: { backend: "claude-code", cwd: dir } },
  }), "utf8");
  return registryPath;
}

async function buildClient(server) {
  const [c1, s1] = InMemoryTransport.createLinkedPair();
  await server.connect(s1);
  const client = new Client({ name: "test", version: "0" }, { version: "0" });
  await client.connect(c1);
  return client;
}

function jl(obj) { return JSON.stringify(obj) + "\n"; }

function seedTranscript(runDir, runId, { terminal = false, workspaceCwd, lastEventTs } = {}) {
  mkdirSync(runDir, { recursive: true });
  const a = "coder_low";
  const lines = [
    jl({ type: "run.submitted", agentId: a, ts: "2026-08-03T00:00:00.000Z", runId }),
    jl({ type: "run.started", backend: "claude-code", ts: "2026-08-03T00:00:01.000Z", runId, agentId: a }),
    jl({ type: "run.background_submitted", background: true, cwd: workspaceCwd, runId, agentId: a }),
    jl({ type: "run.state_change", to: "pending", reason: "created", ts: "2026-08-03T00:00:02.000Z", runId, agentId: a }),
    jl({ type: "run.state_change", to: "running", reason: "first_event", ts: "2026-08-03T00:00:03.000Z", runId, agentId: a }),
    // 体征：最近一条 worker run.event 的时间可注入（决定 0095 的 nextStep 分支依据）。
    jl({
      type: "run.event", kind: "message", role: "assistant",
      parts: [{ type: "text", text: "working" }], ts: lastEventTs ?? "2026-08-03T00:01:00.000Z", runId, agentId: a,
    }),
  ];
  if (terminal) {
    lines.push(jl({ type: "run.completed", ts: "2026-08-03T00:10:00.000Z", runId, agentId: a }));
    lines.push(jl({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-08-03T00:10:01.000Z", runId, agentId: a }));
  }
  writeFileSync(join(runDir, `${runId}.jsonl`), lines.join(""), "utf8");
}

async function buildServerClient({ dir, registryPath, overrides = {} }) {
  const server = createWaoMcpServer({
    registryPath,
    runDir: join(dir, "runs"),
    workspaceRoot: dir,
    ...overrides,
  });
  const client = await buildClient(server);
  return { server, client };
}

// =====================================================================
// run_await_result — constants-locked bounds/defaults（批 119 起 MCP 面唯一等待工具）
// =====================================================================

test("NS-M1: run_await_result input bounds/default from constants (0..270000, default 45000)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m1-"));
  try {
    makeGitRepo(dir);
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const tools = await client.listTools();
      const t = tools.tools.find((x) => x.name === "run_await_result");
      const w = t.inputSchema.properties.waitMs;
      assert.equal(w.minimum, RUN_AWAIT_RESULT_MIN_MS, "下限取自常量（0 = point-in-time）");
      assert.equal(w.maximum, RUN_AWAIT_RESULT_MAX_MS, "上限取自常量（270000——长等待靠重复调用，不是加长单次）");
      assert.equal(w.default, RUN_AWAIT_RESULT_DEFAULT_MS, "缺省取自常量（45000）");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

// =====================================================================
// run_await_result / run_consult / run_delivery_review_bundle — defaults
// =====================================================================

test("NS-M3: run_await_result default 45000 from constants; nextStep is optional and attention-only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m3-"));
  try {
    makeGitRepo(dir);
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const tools = await client.listTools();
      const t = tools.tools.find((x) => x.name === "run_await_result");
      assert.equal(t.inputSchema.properties.waitMs.default, RUN_AWAIT_RESULT_DEFAULT_MS, "缺省 45000（常量）");
      // 第 164 批：nextStep 只在 attention 返回时在场；schema 是可选项。
      assert.ok("nextStep" in (t.outputSchema.properties ?? {}), "nextStep is an optional wire field");
      assert.ok(!(t.outputSchema.required ?? []).includes("nextStep"), "nextStep is not required");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M4: run_consult default 45000（描述与 handler 注入一致）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m4-"));
  try {
    makeGitRepo(dir);
    let observedBudget = null;
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: {
        runConsultFn: async (input) => {
          observedBudget = input.budgetMs;
          return {
            view: "receipt",
            consultId: "consult_20261029220000000abcdef",
            seats: [],
          };
        },
      },
    });
    try {
      const res = await client.callTool({
        name: "run_consult",
        arguments: { brief: "Q1: yes or no?", seats: ["coder_low"], expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined);
      assert.equal(observedBudget, 45000, "省略 waitMs → 45000（决定 0095）");
      const tools = await client.listTools();
      assert.match(tools.tools.find((x) => x.name === "run_consult").description, /default 45000/);
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

// 决定 0129：run_delivery_review_bundle 已删——其缺省 45000 的"描述提取值 ==
// handler 实际值"钉（M12-3B-12）随工具消亡；缺省 45000 的工具面钉仍由
// NS-M1/NS-M3（run_await_result）与 NS-M4（run_consult）承载。

test("NS-M6: run_delivery 带 waitMs 到期未收口 → nextStep；不带 waitMs 即时查询 → 无", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m6-"));
  try {
    makeGitRepo(dir);
    const pendingReadiness = (runId) => ({
      runId,
      readiness: "waiting_for_verification",
      waitReturnedEarly: false,
      terminalState: "completed",
      deliveryAvailable: true,
      deliveryRequested: true,
      deliveryRef: {
        runId, baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
        changedFiles: ["src/a.js"], verification: { status: "pending" },
      },
      deliveryFailure: null,
      verification: { status: "pending" },
      acceptance: { status: "pending" },
    });
    const pointInTime = (runId) => ({
      runId,
      terminalState: "completed",
      deliveryAvailable: false,
      deliveryRequested: true,
      deliveryFailure: null,
    });
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: {
        getRunDeliveryReadinessFn: async (input) => pendingReadiness(input.runId),
        getRunDeliveryFn: async (input) => pointInTime(input.runId),
      },
    });
    try {
      const waited = await client.callTool({
        name: "run_delivery",
        arguments: { runId: "run_ns_m6", waitMs: 1000 },
      });
      assert.equal(waited.isError, undefined);
      assert.match(waited.structuredContent.nextStep, /Delivery is not settled yet/);
      assert.match(waited.structuredContent.nextStep, /Call run_delivery again with waitMs/);

      const immediate = await client.callTool({
        name: "run_delivery",
        arguments: { runId: "run_ns_m6" },
      });
      assert.equal(immediate.isError, undefined);
      assert.equal("nextStep" in immediate.structuredContent, false, "即时查询不给 nextStep");
    } finally {
      await client.close(); await server.close();
    }
    // 带 waitMs 但提前返回（收口或不可判定）→ 不给 nextStep。
    const { server: s2, client: c2 } = await buildServerClient({
      dir, registryPath: makeRegistry(dir),
      overrides: {
        getRunDeliveryReadinessFn: async (input) => ({ ...pendingReadiness(input.runId), readiness: "ambiguous", waitReturnedEarly: true }),
        getRunDeliveryFn: async (input) => pointInTime(input.runId),
      },
    });
    try {
      const early = await c2.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m6", waitMs: 1000 } });
      assert.equal(early.isError, undefined);
      assert.equal("nextStep" in early.structuredContent, false, "waitReturnedEarly:true 不给 nextStep");
    } finally {
      await c2.close(); await s2.close();
    }
  } finally { cleanupDir(dir); }
});

// =====================================================================
// run_delivery — 决定 0112：收口且未采纳的可续交付 → delivery_continuable
// =====================================================================

// 决定 0112：收口交付 + 可续谱系事实的转录（真实 service 消费，不注入假服务——
// 负例要证明的是判定本身，不是适配层的 === true 门）。默认谱系根=本 run（first）；
// lineageTurn:"resume" 时根指向另一个 run（rootRunId 必填，根转录单独落盘）。
// 第 120 批：continuationParent 给定时首事件落 runId 绑定的续修事实
// （continuation:true + parentRunId + rootRunId），谱系改 turn:resume——生产上
// run_continue 写出的子运行形状。
function seedSettledContinuableDelivery(runDir, runId, {
  workspaceCwd, lineage = true, decision = null, explicit = false, closed = false,
  verificationPending = false, lineageTurn = "first", rootRunId = null, continuationParent = null,
} = {}) {
  mkdirSync(runDir, { recursive: true });
  const a = "coder_low";
  const TS = "2026-11-04T00:00:00.000Z";
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId,
    baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
    branch: `wao/${runId}`, worktreePath: "D:/fake/wt", changedFiles: ["src/a.js"],
    verification: { status: "pending", commands: [], verifiedCommit: "d".repeat(40), results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
  const passedRef = {
    ...ref,
    verification: { status: "passed", commands: [], verifiedCommit: "d".repeat(40), results: [] },
  };
  const lineageTurnActual = continuationParent ? "resume" : lineageTurn;
  const lines = [
    jl({
      type: "run.background_submitted", background: true, cwd: workspaceCwd, deliveryRequested: true, ts: TS, runId, agentId: a,
      ...(continuationParent ? { continuation: true, parentRunId: continuationParent, rootRunId } : {}),
    }),
    jl({ type: "run.state_change", to: "pending", reason: "created", ts: TS, runId, agentId: a }),
    jl({ type: "run.state_change", to: "running", reason: "first_event", ts: TS, runId, agentId: a }),
    jl({
      type: "run.started", backend: "claude-code", cwd: workspaceCwd, ts: TS, runId, agentId: a,
      ...(explicit ? { resolvedFrom: "explicit" } : {}),
      delivery: { mode: "git_commit_v1", baseCommit: "b".repeat(40), allowedPaths: ["src"], verificationCommands: ["npm test"] },
    }),
    ...(lineage ? [jl({
      type: "run.session_reuse", mode: "run_lineage", turn: lineageTurnActual,
      rootRunId: lineageTurnActual === "first" ? runId : rootRunId, ts: TS, runId, agentId: a,
    })] : []),
    jl({ type: "run.delivery_created", runId, agentId: a, ts: TS, delivery: ref }),
    // 无终态验证结果（verificationPending）= "验证中拒收"形状；否则验证 passed。
    ...(verificationPending ? [] : [jl({ type: "run.delivery_verification_passed", runId, agentId: a, ts: TS, delivery: passedRef })]),
    // 终态先于决定（TD-179：pending 拒收要求决定之前已有 bound completed 状态）。
    jl({ type: "run.completed", ts: TS, runId, agentId: a }),
    jl({ type: "run.state_change", from: "running", to: "completed", reason: "done", ts: TS, runId, agentId: a }),
    ...(decision ? [jl({
      // 决定事实：claimed verification 与最近结果一致（passed 时），pending 拒收
      // 则声明 pending（TD-179 形状，W-01c 同款）。
      type: `run.delivery_${decision}`, runId, agentId: a, ts: TS,
      delivery: {
        ...(verificationPending ? ref : passedRef),
        acceptance: { status: decision, reviewerType: "lead_agent" },
      },
      deliveryCommit: ref.deliveryCommit, reason: "lead decision",
    })] : []),
    ...(closed ? [jl({ type: "run.lineage_closed", runId, agentId: a, ts: TS, rootRunId: runId, reason: "lead closed", reasonSha256: "0".repeat(64) })] : []),
  ];
  writeFileSync(join(runDir, `${runId}.jsonl`), lines.join(""), "utf8");
}

// 续跑谱系的根转录（resume 子运行的闭态检查读它）：最小转录 + 可选 bound
// run.lineage_closed（决定 0058 的闭合事实）。
function seedLineageRoot(runDir, rootRunId, { closed = false } = {}) {
  mkdirSync(runDir, { recursive: true });
  const a = "coder_low";
  const TS = "2026-11-04T00:00:00.000Z";
  const lines = [
    jl({ type: "run.started", backend: "claude-code", ts: TS, runId: rootRunId, agentId: a }),
    ...(closed ? [jl({ type: "run.lineage_closed", runId: rootRunId, agentId: a, ts: TS, rootRunId, reason: "lead closed", reasonSha256: "0".repeat(64) })] : []),
  ];
  writeFileSync(join(runDir, `${rootRunId}.jsonl`), lines.join(""), "utf8");
}

test("NS-M9: run_delivery waitMs 收口提前返回——可续未决定 → 可续提示（真实 service）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m9-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    seedSettledContinuableDelivery(runDir, "run_ns_m9_ok", { workspaceCwd: dir });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m9_ok", waitMs: 1000 } });
      assert.equal(res.isError, undefined, JSON.stringify(res.content?.[0]?.text ?? ""));
      const parsed = res.structuredContent;
      assert.equal(parsed.readiness, "reviewable");
      assert.equal(parsed.waitReturnedEarly, true, "已收口 → 提前返回");
      assert.equal(parsed.acceptanceStatus, "pending");
      assert.equal(parsed.nextStep,
        "Delivery settled. Its lineage was dispatched continuable and it is not accepted: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything. Verification passed is not acceptance.");
      assert.ok(!parsed.nextStep.includes("run_ns_m9_ok"), "MCP 面不含 runId");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M10: 可续已拒收 → 拒收版模板（真实 service）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m10-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    seedSettledContinuableDelivery(runDir, "run_ns_m10_rej", { workspaceCwd: dir, decision: "rejected" });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m10_rej", waitMs: 1000 } });
      assert.equal(res.isError, undefined);
      const parsed = res.structuredContent;
      assert.equal(parsed.acceptanceStatus, "rejected");
      assert.equal(parsed.nextStep,
        "Delivery settled; the Lead decision is recorded: rejected. Its lineage was dispatched continuable: for a narrow fix, run_continue can resume the same worker conversation with its context loaded; it checks eligibility before changing anything. Verification passed is not acceptance.");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M11: 判定为 false 的收口交付不给 nextStep——无谱系 / 已采纳 / 根已闭合；explicit 派发改给（决定 0114）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m11-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    seedSettledContinuableDelivery(runDir, "run_ns_m11_plain", { workspaceCwd: dir, lineage: false });
    seedSettledContinuableDelivery(runDir, "run_ns_m11_acc", { workspaceCwd: dir, decision: "accepted" });
    seedSettledContinuableDelivery(runDir, "run_ns_m11_exp", { workspaceCwd: dir, explicit: true });
    seedSettledContinuableDelivery(runDir, "run_ns_m11_closed", { workspaceCwd: dir, closed: true });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      for (const runId of ["run_ns_m11_plain", "run_ns_m11_acc", "run_ns_m11_closed"]) {
        const res = await client.callTool({ name: "run_delivery", arguments: { runId, waitMs: 1000 } });
        assert.equal(res.isError, undefined, `${runId}: ${JSON.stringify(res.content?.[0]?.text ?? "")}`);
        const parsed = res.structuredContent;
        assert.equal(parsed.waitReturnedEarly, true, `${runId} 已收口 → 提前返回`);
        assert.equal("nextStep" in parsed, false, `${runId} 不给 nextStep`);
      }
      // 决定 0114：explicit 车道+角色父档可续，收口提示不再是"不给"。
      const exp = await client.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m11_exp", waitMs: 1000 } });
      assert.equal(exp.structuredContent.waitReturnedEarly, true);
      assert.equal(exp.structuredContent.acceptanceStatus, "pending");
      assert.match(exp.structuredContent.nextStep, /dispatched continuable/);
      assert.match(exp.structuredContent.nextStep, /run_continue/);
      // 已采纳的形态确认（证明确实走到了 settled 面，而非路径没通）。
      const acc = await client.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m11_acc", waitMs: 1000 } });
      assert.equal(acc.structuredContent.acceptanceStatus, "accepted");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M12: 同一份可续未决定转录，即时查询（不带 waitMs）不给 nextStep", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m12-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    seedSettledContinuableDelivery(runDir, "run_ns_m12", { workspaceCwd: dir });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m12" } });
      assert.equal(res.isError, undefined);
      assert.equal("nextStep" in res.structuredContent, false, "即时查询照旧不给（0095 不变）");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M13: 验证 pending 时拒收（未收口）→ 到期照旧 delivery_unsettled，不给可续提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m13-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    seedSettledContinuableDelivery(runDir, "run_ns_m13_pendrej", { workspaceCwd: dir, decision: "rejected", verificationPending: true });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_ns_m13_pendrej", waitMs: 1000 } });
      assert.equal(res.isError, undefined);
      const parsed = res.structuredContent;
      assert.equal(parsed.waitReturnedEarly, false, "验证仍 pending → 等到期（未收口）");
      assert.equal(parsed.acceptanceStatus, "rejected");
      assert.match(parsed.nextStep, /Delivery is not settled yet/);
      assert.match(parsed.nextStep, /Call run_delivery again with waitMs/);
      assert.ok(!parsed.nextStep.includes("continuable"), "未收口不给可续提示");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M14: 续跑子运行（turn:resume，根是另一运行）——根转录开着 → 给提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m14-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    const ROOT = "run_ns_m14_root";
    const CHILD = "run_ns_m14_child";
    seedLineageRoot(runDir, ROOT, { closed: false });
    seedSettledContinuableDelivery(runDir, CHILD, {
      workspaceCwd: dir, lineageTurn: "resume", rootRunId: ROOT,
    });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: CHILD, waitMs: 1000 } });
      assert.equal(res.isError, undefined, JSON.stringify(res.content?.[0]?.text ?? ""));
      const parsed = res.structuredContent;
      assert.equal(parsed.waitReturnedEarly, true);
      assert.match(parsed.nextStep, /^Delivery settled\. Its lineage was dispatched continuable and it is not accepted: /);
      assert.match(parsed.nextStep, /run_continue can resume the same worker conversation/);
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M15: 续跑子运行——根转录已闭合（bound run.lineage_closed）→ 不给提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m15-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    const ROOT = "run_ns_m15_root";
    const CHILD = "run_ns_m15_child";
    seedLineageRoot(runDir, ROOT, { closed: true });
    seedSettledContinuableDelivery(runDir, CHILD, {
      workspaceCwd: dir, lineageTurn: "resume", rootRunId: ROOT,
    });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: CHILD, waitMs: 1000 } });
      assert.equal(res.isError, undefined, JSON.stringify(res.content?.[0]?.text ?? ""));
      const parsed = res.structuredContent;
      assert.equal(parsed.waitReturnedEarly, true, "子运行自身已收口 → 提前返回");
      assert.equal("nextStep" in parsed, false, "根已闭合 → 不给可续提示");
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

// =====================================================================
// 第 120 批：被取代（已有被采纳的后代）→ delivery_superseded nextStep
// =====================================================================

test("NS-M16: 收口交付已有被采纳的后代 → 即时查询与 waitMs 都给被取代的 nextStep；不改 schema", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m16-"));
  const runDir = join(dir, "runs");
  try {
    makeGitRepo(dir);
    const ROOT = "run_ns_m16_root";
    const CHILD = "run_ns_m16_child";
    seedSettledContinuableDelivery(runDir, ROOT, { workspaceCwd: dir });
    seedSettledContinuableDelivery(runDir, CHILD, {
      workspaceCwd: dir, decision: "accepted", continuationParent: ROOT, rootRunId: ROOT,
    });
    const { server, client } = await buildServerClient({ dir, registryPath: makeRegistry(dir) });
    try {
      const expected = `Settled. A descendant of this run was already accepted (${CHILD}); no Lead decision is needed here.`;
      // 即时查询与带 waitMs 的查询都给（收口提前返回路径）。
      for (const args of [{ runId: ROOT }, { runId: ROOT, waitMs: 1000 }]) {
        const res = await client.callTool({ name: "run_delivery", arguments: args });
        assert.equal(res.isError, undefined, JSON.stringify(res.content?.[0]?.text ?? ""));
        assert.equal(res.structuredContent.nextStep, expected, JSON.stringify(args));
        assert.ok(!res.structuredContent.nextStep.includes("run_continue"), "不给续修提示");
        assert.ok(!/awaits the Lead's review/.test(res.structuredContent.nextStep), "不再说等 Lead 裁决");
      }
      // 已采纳的子运行自己没有派生文案（自身裁决优先；即时查询本来就不给 nextStep）。
      const child = await client.callTool({ name: "run_delivery", arguments: { runId: CHILD } });
      assert.equal(child.isError, undefined);
      assert.equal("nextStep" in child.structuredContent, false);
      // schema 未变：nextStep 仍是既有可选字段（输出键集由 RUN_DELIVERY_OUTPUT 锁定）。
      const tools = await client.listTools();
      const t = tools.tools.find((x) => x.name === "run_delivery");
      assert.ok(Object.prototype.hasOwnProperty.call(t.outputSchema.properties, "nextStep"));
    } finally {
      await client.close(); await server.close();
    }
  } finally { cleanupDir(dir); }
});

// =====================================================================
// run_dispatch / run_continue — accepted:true 附静态 nextStep；拒绝不给（第 136 批
// 起 MCP 面的模板末尾多一句带受理 runId 的 CLI 写法）
// =====================================================================

test("NS-M7: run_dispatch accepted:true → nextStep（MCP 写法在前、CLI 半句带受理的 runId）；accepted:false 不给", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m7-"));
  try {
    makeGitRepo(dir);
    const fakeDispatch = async () => ({
      accepted: true, runId: "run_ns_m7_ok", agentId: "coder_low", state: "pending",
      providerSessionRouting: "not_used",
    });
    const fakeDispatchRefused = async () => ({
      accepted: false, runId: "run_ns_m7_no", agentId: "coder_low", state: "failed",
      providerSessionRouting: "not_used",
    });
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir), overrides: { dispatchRunFn: fakeDispatch },
    });
    try {
      const res = await client.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined);
      assert.match(res.structuredContent.nextStep, /keep a wait attached: call run_await_result repeatedly with its default waitMs/);
      assert.ok(!res.structuredContent.nextStep.includes("270000"), "TD-364：不写 waitMs 上限数字");
      // 第 136 批：MCP 写法在前、CLI 半句在后——半句带这次受理的 runId（MCP 面
      // 唯一落 id 的地方），宿主有后台命令行时一条命令等到收口。
      assert.equal(res.structuredContent.nextStep,
        "Background run accepted. Before ending the turn, keep a wait attached: call run_await_result repeatedly with its default waitMs on this run until it settles. If your host has a background shell, you can instead run wao runs wait run_ns_m7_ok --until-settled there; one command waits until settlement."
        // 第 156 批（决定 0134）：末尾挂宿主无关的命名提示，名字就是回执的 label。
        + " （后台任务可命名 [coder_low] x）");
    } finally {
      await client.close(); await server.close();
    }
    const { server: s2, client: c2 } = await buildServerClient({
      dir, registryPath: makeRegistry(dir), overrides: { dispatchRunFn: fakeDispatchRefused },
    });
    try {
      const res = await c2.callTool({
        name: "run_dispatch",
        arguments: { agentId: "coder_low", prompt: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined);
      assert.equal("nextStep" in res.structuredContent, false, "accepted:false 不给 nextStep");
    } finally {
      await c2.close(); await s2.close();
    }
  } finally { cleanupDir(dir); }
});

test("NS-M8: run_continue accepted:true → nextStep；拒绝也按同一份来源给出路（第 265 批续修 1）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-ns-m8-"));
  try {
    makeGitRepo(dir);
    const fakeContinue = async (input) => ({
      accepted: true,
      parentRunId: input.parentRunId,
      runId: "run_ns_m8_child", agentId: "coder_low", rootRunId: input.parentRunId, state: "pending",
    });
    const { server, client } = await buildServerClient({
      dir, registryPath: makeRegistry(dir), overrides: { continueRunFn: fakeContinue },
    });
    try {
      const res = await client.callTool({
        name: "run_continue",
        arguments: { parentRunId: "run_ns_m8_parent", prompt: "fix it", delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] }, expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined, `continue must succeed: ${JSON.stringify(res.content?.[0]?.text ?? "")}`);
      assert.match(res.structuredContent.nextStep, /keep a wait attached: call run_await_result repeatedly with its default waitMs/);
      // 第 136 批：末尾的 CLI 半句带子运行自己的 runId（不是 parentRunId），只出现一次。
      assert.match(res.structuredContent.nextStep, new RegExp(
        // 第 156 批（决定 0134）：CLI 半句之后只多一句命名提示（label 来自续修任务书标题）。
        `wao runs wait run_ns_m8_child --until-settled there; one command waits until settlement\\. （后台任务可命名 \\[coder_low\\] fix it）$`));
      assert.equal(res.structuredContent.nextStep.split("run_ns_m8_child").length - 1, 1, "runId 只出现在那条 CLI 命令里");
      assert.ok(!res.structuredContent.nextStep.includes("run_ns_m8_parent"), "不带 parentRunId");
    } finally {
      await client.close(); await server.close();
    }
    const fakeRefused = async (input) => ({
      accepted: false, parentRunId: input.parentRunId, rejectionReason: "parent_not_terminal",
    });
    const { server: s2, client: c2 } = await buildServerClient({
      dir, registryPath: makeRegistry(dir), overrides: { continueRunFn: fakeRefused },
    });
    try {
      const res = await c2.callTool({
        name: "run_continue",
        arguments: { parentRunId: "run_ns_m8_parent", prompt: "fix it", delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] }, expectedWorkspaceRoot: dir },
      });
      assert.equal(res.isError, undefined, `refusal is a structured result: ${JSON.stringify(res.content?.[0]?.text ?? "")}`);
      assert.equal(res.structuredContent.accepted, false);
      // 第 265 批续修 1：拒绝也给出路；期望值从共享函数算，不抄文案。
      const expected = buildContinuationRefusedNextStep({
        surface: "mcp", rejectionReason: "parent_not_terminal", parentRunKind: null,
      });
      assert.equal(typeof expected, "string");
      assert.equal(res.structuredContent.nextStep, expected, "与共享来源同句");
      assert.ok(res.structuredContent.nextStep.length <= 480);
      // 输出 schema 仍合法（handler 已 parse；这里再显式过一次）。
      assert.doesNotThrow(() => RUN_CONTINUE_OUTPUT.parse(res.structuredContent));
    } finally {
      await c2.close(); await s2.close();
    }
  } finally { cleanupDir(dir); }
});
