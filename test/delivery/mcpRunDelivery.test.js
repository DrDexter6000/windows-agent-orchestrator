// test/mcpRunDelivery.test.js
//
// M9-6B: MCP run_delivery (read-only query) + run_delivery_decide (durable decision).
//
// Proves that an MCP host can query delivery status and record a Lead decision
// via two distinct tools with correct annotations and safe projections.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

import { createWaoMcpServer } from "../../src/mcp/server.js";
// 第 310 批：run_delivery 成功回执末尾的"等 Lead 收口"提醒（真实工厂 + 注入候选）。
import { createLeadReminder } from "../../src/application/leadReminder.js";
// TD-168: run_delivery 输出键集合 SSOT（安全字段边界合同——缺键/多键都该红）。
import { RUN_DELIVERY_OUTPUT_KEYS } from "../fixtures/mcpWireKeySets.js";

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

/** Minimal git repo so the MCP workspace binding has a real root. */
async function makeGitRepo(dir) {
  const { execFileSync } = await import("node:child_process");
  const { mkdirSync } = await import("node:fs");
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "a.js"), "const a = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "i"], { cwd: dir });
}

async function buildInMemoryClient(server) {
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-test", version: "0.0.1" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return client;
}

// A fake delivery result with sensitive fields the MCP must NOT leak.
function sensitiveDeliveryResult() {
  return {
    runId: "run_x",
    terminalState: "completed",
    deliveryRef: {
      deliveryCommit: "d".repeat(40),
      baseCommit: "b".repeat(40),
      worktreePath: "C:\\Users\\owner\\secret\\worktree",
      branch: "wao/run_x",
      // Sorted canonical repo-relative paths (real DeliveryRef.changedFiles is sorted).
      changedFiles: ["config/credentials.json", "src/secret.js"],
      verification: { status: "passed", commands: ["npm test"], results: [{ ok: true }], failureCode: null },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    },
    verification: { status: "passed" },
    acceptance: { status: "pending" },
  };
}

// Shared per-call target for run_delivery_decide tests (the injected service
// ignores ownership; only a proven canonical Git root matters).
const TARGET = (() => {
  const d = mkdtempSync(join(tmpdir(), "wao-m96b-target-"));
  execFileSync("git", ["init"], { cwd: d, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "t@t.com"], { cwd: d, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "T"], { cwd: d, stdio: "pipe" });
  writeFileSync(join(d, "README.md"), "# t", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: d, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: d, stdio: "pipe" });
  return d;
})();

// ===== Tests =====

test("M9-6B-01: tools/list includes run_delivery + run_delivery_decide", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-01-"));
  try {
    const rp = join(dir, "agents.json");
    writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");
    const server = createWaoMcpServer({ registryPath: rp, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const tools = await client.listTools();
      const names = tools.tools.map((t) => t.name).sort();
      assert.ok(names.includes("run_delivery"), "run_delivery present");
      assert.ok(names.includes("run_delivery_decide"), "run_delivery_decide present");

      const rd = tools.tools.find((t) => t.name === "run_delivery");
      assert.equal(rd.annotations.readOnlyHint, true);
      assert.equal(rd.annotations.destructiveHint, false);
      assert.equal(rd.annotations.idempotentHint, true);
      assert.equal(rd.annotations.openWorldHint, false);

      const rdd = tools.tools.find((t) => t.name === "run_delivery_decide");
      assert.equal(rdd.annotations.readOnlyHint, false);
      assert.equal(rdd.annotations.destructiveHint, true);
      assert.equal(rdd.annotations.idempotentHint, true);
      assert.equal(rdd.annotations.openWorldHint, false);

      // run_delivery_decide input: runId + decision + reason
      assert.deepEqual(Object.keys(rdd.inputSchema.properties).sort(), ["decision", "expectedWorkspaceRoot", "reason", "runId"]);
      assert.equal(rdd.inputSchema.additionalProperties, false);
    } finally {
      await client.close();
      await server.close();
    }
  } finally { cleanupDir(dir); }
});

test("M9-6B-02: run_delivery returns safe fields incl. bounded changedPaths, no DeliveryRef leak", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => sensitiveDeliveryResult(),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    // M11-1A: changedPaths + changedPathsTruncated are now part of the safe output set.
    // M11-8C: deliveryAvailable (success discriminator) + deliveryFailure (null on success).
    // M12-1S1/M12-4A: candidate inventory and its closed-set kind are nullable on success.
    // M12-6 3B2a: ADDITIVE originalVerificationStatus/effectiveVerificationStatus/
    // reverify — the old verificationStatus semantics are preserved exactly, and
    // a service view with no reverify chain yields effective === original and
    // reverify { status:"none", reason:null }.
    // M12-8B: availableDrilldowns added (bounded progressive-disclosure metadata).
    // M12-12: semanticNotes added (REQUIRED self-describing notes; see wao://semantics).
    // M12-13: isolationFailure added (nullable; present only when the terminal run
    // carries a safe run-bound workdir_escape isolation violation — null here).
    // 0098: adoption added（主分支 WAO-Adopted-From 三态；注入的假服务不带该
    // 字段时投影为 unchecked/unbound 缺省——本例即缺省形态）。
    const allowed = new Set(["runId", "deliveryAvailable", "deliveryRequested", "terminalState", "baseCommit", "deliveryCommit", "changedFileCount", "changedPaths", "changedPathsTruncated", "verificationStatus", "verificationFailureCode", "verificationFailureSummary", "originalVerificationStatus", "effectiveVerificationStatus", "reverify", "acceptanceStatus", "decisionType", "deliveryFailure", "workerQuestion", "candidateInventory", "candidateKind", "availableDrilldowns", "semanticNotes", "isolationFailure", "adoption"]);
    for (const k of Object.keys(parsed)) assert.ok(allowed.has(k), `unexpected key: ${k}`);
    assert.equal(parsed.deliveryAvailable, true, "success variant has deliveryAvailable:true");
    assert.equal(parsed.deliveryRequested, true, "success variant confirms delivery intent");
    assert.equal(parsed.deliveryFailure, null, "no deliveryFailure on success");
    assert.equal(parsed.candidateInventory, null, "no candidateInventory on success (M12-1S1)");
    assert.equal(parsed.candidateKind, null, "no candidateKind on success (M12-4A)");
    assert.equal(parsed.originalVerificationStatus, "passed", "explicit original = old verificationStatus");
    assert.equal(parsed.effectiveVerificationStatus, "passed", "no reverify chain → effective === original");
    assert.deepEqual(parsed.reverify, { status: "none", reason: null }, "no reverify chain → none");

    assert.equal(parsed.changedFileCount, 2, "count derived from array length");
    assert.equal(parsed.verificationStatus, "passed");
    assert.equal(parsed.verificationFailureCode, null);
    assert.equal(parsed.acceptanceStatus, "pending");
    assert.equal(parsed.decisionType, null);

    // M11-1A: changedPaths now exposes the safe repo-relative paths (bounded, validated).
    // The old "no changed file names" contract is replaced by "only safe repo-relative paths".
    assert.ok(Array.isArray(parsed.changedPaths), "changedPaths must be an array");
    assert.equal(parsed.changedPaths.length, 2);
    assert.deepEqual(parsed.changedPaths, ["config/credentials.json", "src/secret.js"].sort(),
      "changedPaths must be sorted, repo-relative, forward-slash");
    assert.equal(parsed.changedPathsTruncated, false, "2 <= 64 cap, not truncated");

    // Still must NOT leak raw DeliveryRef internals / absolute paths / commands / results.
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("worktreePath"), "no worktreePath (absolute worktree path)");
    assert.ok(!dumped.includes("C:\\\\Users"), "no absolute Windows path");
    assert.ok(!dumped.includes("wao/run_x"), "no branch");
    assert.ok(!dumped.includes("npm test"), "no verification commands");
    assert.ok(!dumped.includes("results"), "no verification results");
    assert.ok(!dumped.includes("integration"), "no integration target");
    assert.ok(!dumped.includes("reviewerType"), "no acceptance reviewerType");

    if (res.structuredContent) assert.deepEqual(res.structuredContent, parsed);
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-03: run_delivery extra args rejected, service count 0", async () => {
  let calls = 0;
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => { calls += 1; return sensitiveDeliveryResult(); },
  });
  const client = await buildInMemoryClient(server);
  try {
    for (const bad of [{ runId: "r", runDir: "/x" }, { runId: "r", raw: true }, { runId: "r", evil: 1 }]) {
      let rejected = false;
      try { await client.callTool({ name: "run_delivery", arguments: bad }); }
      catch { rejected = true; }
      if (!rejected) { rejected = true; } // isError or throw both count
      assert.ok(rejected);
    }
    assert.equal(calls, 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-05 (第 120 批续修 A5/B1): 未绑定会话 → 不派生；绑定 → 后代以同一绑定根核验", async () => {
  const seen = [];
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    // 无 workspaceRoot：未绑定会话（没有归属授权）。
    getRunDeliveryFn: async (input) => { seen.push(input); return sensitiveDeliveryResult(); },
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    assert.equal(res.isError, undefined);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].skipSupersession, true, "未绑定 → 不做派生（核验不了归属）");
    assert.equal(seen[0].descendantWorkspaceRoot, undefined);
  } finally {
    await client.close();
    await server.close();
  }
  // 绑定会话：同一个绑定根既核验被查询运行，也核验被采纳的后代。
  const boundDir = mkdtempSync(join(tmpdir(), "m96b-05-bound-"));
  try {
    await makeGitRepo(boundDir);
    const seenBound = [];
    const boundServer = createWaoMcpServer({
      registryPath: "/r.json", runDir: boundDir, workspaceRoot: boundDir,
      getRunDeliveryFn: async (input) => { seenBound.push(input); return sensitiveDeliveryResult(); },
    });
    const boundClient = await buildInMemoryClient(boundServer);
    try {
      const res = await boundClient.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
      assert.equal(res.isError, undefined);
      assert.equal(seenBound.length, 1);
      assert.equal(seenBound[0].skipSupersession, undefined, "绑定 → 允许派生");
      // 绑定根经 proveWorkspaceRoot 规范化（正斜杠）——比较规范化形态。
      assert.equal(String(seenBound[0].descendantWorkspaceRoot).replace(/\\/g, "/"),
        resolve(boundDir).replace(/\\/g, "/"), "后代 D 用同一授权根核验");
    } finally {
      await boundClient.close();
      await boundServer.close();
    }
  } finally { cleanupDir(boundDir); }
});

test("M9-6B-04: run_delivery service error → fixed 'run_delivery failed'", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => { throw new Error("C:\\secret\\path leak"); },
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "r" } });
    assert.equal(res.isError, true);
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("secret"), "no path leak");
    assert.ok(!dumped.includes("C:\\\\"), "no Windows path");
    const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
    assert.ok(/run_delivery failed/.test(text));
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-05: run_delivery_decide calls service once with server-owned runDir", async () => {
  let calls = 0;
  let captured = null;
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/server/runs",
    decideRunDeliveryFn: async (input) => {
      calls += 1;
      captured = input;
      return { accepted: true, event: { type: "run.delivery_accepted", deliveryCommit: "d".repeat(40), delivery: { acceptance: { status: "accepted" } } } };
    },
  });
  const client = await buildInMemoryClient(server);
  try {
    await client.callTool({
      name: "run_delivery_decide",
      arguments: { runId: "run_x", decision: "accepted", reason: "LGTM", expectedWorkspaceRoot: TARGET },
    });
    assert.equal(calls, 1);
    assert.equal(captured.runDir, "/server/runs");
    assert.equal(captured.decision, "accepted");
    assert.equal(captured.reason, "LGTM");
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-06: run_delivery_decide winner output safe, no reason/deliveryRef leak", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    decideRunDeliveryFn: async () => ({
      accepted: true,
      event: {
        type: "run.delivery_accepted",
        deliveryCommit: "d".repeat(40),
        delivery: { acceptance: { status: "accepted" }, worktreePath: "C:\\secret", changedFiles: ["x.js"] },
        reason: "secret-reason-must-not-leak",
      },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({
      name: "run_delivery_decide",
      arguments: { runId: "run_x", decision: "accepted", reason: "LGTM", expectedWorkspaceRoot: TARGET },
    });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    // M12-6 3B2a: additive nullable rejectionReason (closed set) on every outcome.
    const allowed = new Set(["runId", "decisionAccepted", "deliveryCommit", "acceptanceStatus", "existingStatus", "rejectionReason"]);
    for (const k of Object.keys(parsed)) assert.ok(allowed.has(k), `unexpected key: ${k}`);
    assert.equal(parsed.decisionAccepted, true);
    assert.equal(parsed.acceptanceStatus, "accepted");
    assert.equal(parsed.existingStatus, null);
    assert.equal(parsed.rejectionReason, null, "winner carries no rejection");

    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("secret-reason"), "no reason leak");
    assert.ok(!dumped.includes("worktreePath"), "no worktreePath");
    assert.ok(!dumped.includes("changedFiles"), "no changedFiles");
    assert.ok(!dumped.includes("x.js"), "no file names");
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-07: run_delivery_decide loser output", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    decideRunDeliveryFn: async () => ({
      accepted: false,
      existing: { type: "run.delivery_accepted", status: "accepted", deliveryCommit: "d".repeat(40) },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({
      name: "run_delivery_decide",
      arguments: { runId: "run_x", decision: "rejected", reason: "too late", expectedWorkspaceRoot: TARGET },
    });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.equal(parsed.decisionAccepted, false);
    assert.equal(parsed.acceptanceStatus, "accepted");
    assert.equal(parsed.existingStatus, "accepted");
    // M12-6 3B2a: a lost decision is a NORMAL structured outcome (first-wins),
    // not an MCP error — with the closed-set rejectionReason.
    assert.equal(res.isError, undefined, "loser is a normal structured outcome");
    assert.equal(parsed.rejectionReason, "already_decided");
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-08: run_delivery_decide extra/control-plane args rejected", async () => {
  let calls = 0;
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    decideRunDeliveryFn: async () => { calls += 1; return { accepted: true, event: {} }; },
  });
  const client = await buildInMemoryClient(server);
  try {
    for (const bad of [
      { runId: "r", decision: "accepted", reason: "x", runDir: "/evil" },
      { runId: "r", decision: "accepted", reason: "x", force: true },
      { runId: "r", decision: "accepted", reason: "x", merge: true },
      { runId: "r", decision: "accepted", reason: "x", push: true },
      { runId: "r", decision: "accepted", reason: "x", raw: true },
      { runId: "r", decision: "accepted", reason: "x", evil: 1 },
    ]) {
      let rejected = false;
      let result = null;
      try { result = await client.callTool({ name: "run_delivery_decide", arguments: bad }); }
      catch { rejected = true; }
      if (!rejected) { assert.equal(result.isError, true, `rejected: ${JSON.stringify(Object.keys(bad))}`); rejected = true; }
      assert.ok(rejected, `rejected: ${JSON.stringify(Object.keys(bad))}`);
    }
    assert.equal(calls, 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-09: run_delivery_decide blank reason and >2000 rejected", async () => {
  let calls = 0;
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    decideRunDeliveryFn: async () => { calls += 1; return { accepted: true, event: {} }; },
  });
  const client = await buildInMemoryClient(server);
  try {
    // Blank reason
    let rejected = false;
    let result = null;
    try { result = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "r", decision: "accepted", reason: "   " } }); }
    catch { rejected = true; }
    if (!rejected) { assert.equal(result.isError, true, "blank reason isError"); rejected = true; }
    assert.ok(rejected, "blank reason rejected");

    // >2000 chars
    rejected = false;
    result = null;
    try { result = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "r", decision: "accepted", reason: "x".repeat(2001) } }); }
    catch { rejected = true; }
    if (!rejected) { assert.equal(result.isError, true, ">2000 isError"); rejected = true; }
    assert.ok(rejected, ">2000 reason rejected");

    assert.equal(calls, 0, "service never called for invalid reason");
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-10: run_delivery_decide service error → fixed 'run_delivery_decide failed'", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    decideRunDeliveryFn: async () => { throw new Error("C:\\secret\\path and AKIA-TOKEN leak"); },
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({
      name: "run_delivery_decide",
      arguments: { runId: "r", decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET },
    });
    assert.equal(res.isError, true);
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("secret"), "no path leak");
    assert.ok(!dumped.includes("AKIA"), "no token leak");
    const text = res.content?.map((b) => b.text ?? "").join(" ") ?? "";
    assert.ok(/run_delivery_decide failed/.test(text));
  } finally {
    await client.close();
    await server.close();
  }
});

test("M9-6B-11: tool descriptions have no recommendation/merge/push claims", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-11-"));
  try {
    const rp = join(dir, "agents.json");
    writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");
    const server = createWaoMcpServer({ registryPath: rp, runDir: dir });
    const client = await buildInMemoryClient(server);
    try {
      const tools = await client.listTools();
      for (const name of ["run_delivery", "run_delivery_decide"]) {
        const t = tools.tools.find((x) => x.name === name);
        const d = JSON.stringify((t.description ?? "").toLowerCase());
        for (const bad of ["recommend", "should ", "merge", "push", "integrate", "auto-accept", "auto accept"]) {
          assert.ok(!d.includes(bad), `${name} description must not contain '${bad}'`);
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  } finally { cleanupDir(dir); }
});

// ---------------------------------------------------------------------------
// M9-6B-12: malformed query scalar values → fixed error (CTO P1).
// ---------------------------------------------------------------------------

test("M9-6B-12: malformed query scalar values collapse to fixed error", async () => {
  const mkRef = (over = {}) => ({ baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40), changedFiles: [], ...over });
  const vectors = [
    ["runId mismatch", { runId: "evil", terminalState: "completed", deliveryRef: mkRef(), verification: { status: "passed" }, acceptance: { status: "pending" } }],
    ["terminalState=secret", { runId: "run_x", terminalState: "C:\\secret", deliveryRef: mkRef(), verification: { status: "passed" }, acceptance: { status: "pending" } }],
    ["bad baseCommit", { runId: "run_x", terminalState: "completed", deliveryRef: mkRef({ baseCommit: "not-hash" }), verification: { status: "passed" }, acceptance: { status: "pending" } }],
    ["null deliveryCommit", { runId: "run_x", terminalState: "completed", deliveryRef: mkRef({ deliveryCommit: null }), verification: { status: "passed" }, acceptance: { status: "pending" } }],
    ["bad verificationStatus", { runId: "run_x", terminalState: "completed", deliveryRef: mkRef(), verification: { status: "AKIA-LEAK" }, acceptance: { status: "pending" } }],
    ["bad acceptanceStatus", { runId: "run_x", terminalState: "completed", deliveryRef: mkRef(), verification: { status: "passed" }, acceptance: { status: "/etc/passwd" } }],
    ["changedFiles not array", { runId: "run_x", terminalState: "completed", deliveryRef: mkRef({ changedFiles: "evil" }), verification: { status: "passed" }, acceptance: { status: "pending" } }],
  ];
  for (const [label, result] of vectors) {
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs", getRunDeliveryFn: async () => result });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
      assert.equal(res.isError, true, `${label}: must be error`);
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes("C:\\\\"), `${label}: no path`);
      assert.ok(!dumped.includes("AKIA"), `${label}: no secret`);
      assert.ok(!dumped.includes("/etc/passwd"), `${label}: no path`);
      assert.ok(!dumped.includes("not-hash"), `${label}: no bad commit`);
    } finally { await client.close(); await server.close(); }
  }
});

// ---------------------------------------------------------------------------
// M11-1A: safe changed-path projection in run_delivery.
// ---------------------------------------------------------------------------

test("M11-1A-01: run_delivery output field set is exactly the approved safe projection", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
        changedFiles: ["src/a.js", "test/a.test.js"],
        verification: { status: "passed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "passed" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    // M11-8C: added deliveryAvailable (success discriminator) + deliveryFailure (null here).
    // M11-12B: added nullable verificationFailureSummary (null here — status is passed).
    // M12-1S1/M12-4A: added nullable candidateInventory + candidateKind.
    // M12-6 3B2a: added nullable originalVerificationStatus / effectiveVerificationStatus
    // and the strict reverify chain projection — STRICT field set updated, not weakened.
    // M12-8B: added availableDrilldowns (bounded progressive-disclosure metadata).
    // M12-12: added semanticNotes (REQUIRED self-describing notes; see wao://semantics).
    // M12-13: added isolationFailure (nullable; only populated for an isolation-escaped
    // terminal run, else null — success variant stays null).
    // TD-168: 键集合改读共享 SSOT（原手抄数组逐键相同，断言语义不变）。
    const expectedKeys = new Set(RUN_DELIVERY_OUTPUT_KEYS);
    assert.deepEqual(new Set(Object.keys(parsed)), expectedKeys,
      `field set mismatch; got ${Object.keys(parsed).sort()}`);
    assert.equal(parsed.deliveryAvailable, true, "success variant");
    assert.equal(parsed.deliveryRequested, true, "delivery intent is explicit");
    // No reverify chain on this run: verificationStatus semantics preserved —
    // all three verification fields equal the ORIGINAL status, chain is "none".
    assert.equal(parsed.verificationStatus, "passed", "verificationStatus = original status");
    assert.equal(parsed.originalVerificationStatus, "passed");
    assert.equal(parsed.effectiveVerificationStatus, "passed");
    assert.deepEqual(parsed.reverify, { status: "none", reason: null });
  } finally { await client.close(); await server.close(); }
});

test("M11-1A-02: run_delivery returns safe repo-relative paths, no raw diff/content/worktree/branch", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
        worktreePath: "C:\\Users\\owner\\worktree",
        branch: "wao/run_x",
        changedFiles: ["src/a.js", "test/b.test.js"],
        verification: { status: "passed", commands: ["npm test"], results: [{ ok: true }] },
        acceptance: { status: "pending", reviewerType: "lead_agent" },
        integration: { status: "pending", targetCommit: null },
      },
      verification: { status: "passed" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.deepEqual(parsed.changedPaths, ["src/a.js", "test/b.test.js"]);
    assert.equal(parsed.changedFileCount, 2);
    assert.equal(parsed.changedPathsTruncated, false);
    const dumped = JSON.stringify(res);
    for (const forbidden of ["worktreePath", "C:\\\\Users", "wao/run_x", "npm test", "results", "integration", "reviewerType", "targetCommit"]) {
      assert.ok(!dumped.includes(forbidden), `no ${forbidden} leak`);
    }
  } finally { await client.close(); await server.close(); }
});

test("M11-1A-03: run_delivery caps changedPaths at 64, sets truncated=true when count>64", async () => {
  // 65 sorted canonical paths → first 64 returned, count=65, truncated=true.
  const many = Array.from({ length: 65 }, (_, i) => `src/f${String(i).padStart(3, "0")}.js`).sort();
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
        changedFiles: many,
        verification: { status: "passed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "passed" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.equal(parsed.changedPaths.length, 64, "capped at 64");
    assert.equal(parsed.changedFileCount, 65, "real count preserved");
    assert.equal(parsed.changedPathsTruncated, true, "truncated flag set");
    assert.deepEqual(parsed.changedPaths, many.slice(0, 64), "deterministic first 64");
  } finally { await client.close(); await server.close(); }
});

test("M11-1A-04: run_delivery malformed path in changedFiles → fixed 'run_delivery failed', no leak", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
        // Malformed: absolute path + traversal — must fail-closed.
        changedFiles: ["C:\\Users\\owner\\secret.js", "../etc/passwd"],
        verification: { status: "passed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "passed" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    assert.equal(res.isError, true, "malformed path must produce error");
    const dumped = JSON.stringify(res);
    assert.ok(dumped.includes("run_delivery failed"), "fixed safe error text");
    // Malicious values must NOT leak through the fixed error.
    assert.ok(!dumped.includes("C:\\\\Users"), "no absolute path leak");
    assert.ok(!dumped.includes("../etc/passwd"), "no traversal leak");
    assert.ok(!dumped.includes("owner"), "no user dir leak");
  } finally { await client.close(); await server.close(); }
});

test("M11-1A-05: run_delivery malformed service result (non-array changedFiles) → fixed error", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
        changedFiles: "AKIAIOSFODNN7EXAMPLE",
        verification: { status: "passed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "passed" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    assert.equal(res.isError, true, "non-array changedFiles must produce error");
    const dumped = JSON.stringify(res);
    assert.ok(dumped.includes("run_delivery failed"), "fixed safe error text");
    assert.ok(!dumped.includes("AKIA"), "no secret-like value leak");
  } finally { await client.close(); await server.close(); }
});

test("M11-1A-06: run_delivery redacts a changed path that carries a known exact secret value (env-exact redaction)", async () => {
  // RED on prior HEAD: a legitimate repo-relative path that happens to contain
  // a known exact secret value (injected as an env name recognized by
  // createSecretRedactor) was returned verbatim. GREEN: any path changed by the
  // redactor maps to the fixed "[REDACTED]" marker; the raw secret never leaks
  // in content or structuredContent.
  const { createSecretRedactor } = await import("../../src/secretRedaction.js");
  const SECRET = "LEAKTOKEN123456";
  // Build a redactor recognizing WAO_TEST_API_KEY=LEAKTOKEN123456 (same shape the
  // production redactor uses against process.env). We inject this env into the
  // process before the server builds its redactor.
  process.env.WAO_TEST_API_KEY = SECRET;
  try {
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs",
      getRunDeliveryFn: async () => ({
        runId: "run_x",
        terminalState: "completed",
        deliveryRef: {
          deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
          changedFiles: [`src/${SECRET}.js`, "test/ok.test.js"],
          verification: { status: "passed" },
          acceptance: { status: "pending" },
        },
        verification: { status: "passed" },
        acceptance: { status: "pending" },
      }),
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
      // The path carrying the secret must NOT appear verbatim anywhere.
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes(SECRET), `raw secret '${SECRET}' must not leak in content or structuredContent`);
      // The affected path must be mapped to the fixed [REDACTED] marker.
      assert.ok(dumped.includes("[REDACTED]"), "secret-bearing path must map to fixed [REDACTED]");
      // The other (clean) path still appears verbatim.
      assert.ok(dumped.includes("test/ok.test.js"), "clean path still exposed");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    delete process.env.WAO_TEST_API_KEY;
  }
});

test("M11-1A-07: run_delivery exposes at most 64 changed paths regardless of service-side limit", async () => {
  // RED on prior HEAD: projectDeliveryChangedPaths accepted an arbitrary limit
  // and could return >64. GREEN: the MCP path always caps at CHANGED_PATHS_LIMIT;
  // changedFileCount still reflects the real total.
  const { CHANGED_PATHS_LIMIT } = await import("../../src/application/deliveryReview.js");
  const total = 65;
  const many = Array.from({ length: total }, (_, i) => `src/f${String(i).padStart(3, "0")}.js`).sort();
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40),
        changedFiles: many,
        verification: { status: "passed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "passed" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.ok(Array.isArray(parsed.changedPaths) && parsed.changedPaths.length <= CHANGED_PATHS_LIMIT,
      `changedPaths must be <= ${CHANGED_PATHS_LIMIT}; got ${parsed.changedPaths?.length}`);
    assert.equal(parsed.changedPaths.length, CHANGED_PATHS_LIMIT, "exactly capped at 64");
    assert.equal(parsed.changedFileCount, total, "real total preserved");
    assert.equal(parsed.changedPathsTruncated, true, "truncated=true");
  } finally { await client.close(); await server.close(); }
});

test("M11-1A-08: run_delivery outputSchema declares changedPaths maxItems=64 + items maxLength=512", async () => {
  const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs" });
  const client = await buildInMemoryClient(server);
  try {
    const tools = await client.listTools();
    const rd = tools.tools.find((t) => t.name === "run_delivery");
    const cp = rd.outputSchema?.properties?.changedPaths;
    assert.ok(cp, "run_delivery outputSchema must declare changedPaths");
    // M11-8C: changedPaths is now nullable (success/failure variant), so it
    // serializes as anyOf:[array, null]. Resolve the array branch.
    const arrBranch = cp.type === "array" ? cp : (cp.anyOf ?? []).find((b) => b.type === "array");
    assert.ok(arrBranch, "changedPaths declares an array branch");
    assert.equal(arrBranch.maxItems, 64, "changedPaths outputSchema maxItems must be 64");
    assert.equal(arrBranch.items?.maxLength, 512, "changedPaths items maxLength must be 512");
    assert.equal(arrBranch.items?.minLength, 1, "changedPaths items minLength must be 1");
  } finally { await client.close(); await server.close(); }
});

test("M9-6B-13: malformed decide result collapses to fixed error", async () => {
  const vectors = [
    ["loser bad status", { accepted: false, existing: { status: "C:\\secret", deliveryCommit: "d".repeat(40) } }],
    ["loser bad commit", { accepted: false, existing: { status: "accepted", deliveryCommit: "not-hash" } }],
    ["winner bad commit", { accepted: true, event: { deliveryCommit: "evil" } }],
    ["accepted not boolean", { accepted: "yes", event: {} }],
  ];
  for (const [label, result] of vectors) {
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs", decideRunDeliveryFn: async () => result });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_x", decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(res.isError, true, `${label}: must be error`);
      const dumped = JSON.stringify(res);
      assert.ok(!dumped.includes("C:\\\\"), `${label}: no path`);
      assert.ok(!dumped.includes("secret"), `${label}: no secret`);
      assert.ok(!dumped.includes("not-hash"), `${label}: no bad commit`);
      assert.ok(!dumped.includes("evil"), `${label}: no bad value`);
    } finally { await client.close(); await server.close(); }
  }
});

// Real integration tests using actual JsonlTranscript + default service.

async function setupDeliveryRun(dir, runId, verificationStatus, unavailableReason = null) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const runDir = join(dir, "runs");
  makeGitRepo(dir);
  const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId,
    baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
    branch: "wao/x", worktreePath: "/fake", changedFiles: ["a.js"],
    verification: { status: verificationStatus, commands: [], verifiedCommit: "d".repeat(40), results: [],
      ...(verificationStatus === "failed" ? { failureCode: "command_failed" } : {}),
      ...(unavailableReason !== null ? { unavailableReason } : {}) },
    acceptance: { status: "pending" }, integration: { status: "pending", targetCommit: null },
  };
  await transcript.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: dir });
  await transcript.append("run.delivery_created", { delivery: ref });
  await transcript.append(`run.delivery_verification_${verificationStatus}`, { delivery: ref });
  await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
  const rp = join(dir, "agents.json");
  writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");
  return { runDir, rp };
}

test("M9-6B-14: MCP accept through real service appends one event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-14-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_i14", "passed");
    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i14", decision: "accepted", reason: "LGTM", expectedWorkspaceRoot: dir } });
      const p = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, true);
      assert.equal(p.deliveryCommit, "d".repeat(40));
    } finally { await client.close(); await server.close(); }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i14.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1);
  } finally { cleanupDir(dir); }
});

test("M9-6B-15: failed verification blocks accept as a STRUCTURED rejection, allows reject", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-15-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_i15", "failed");
    // Accept is refused: a normal structured outcome with the closed-set
    // rejectionReason — NOT an MCP isError (M12-6 3B2a). No decision is recorded.
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i15", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir } });
        assert.equal(res.isError, undefined, "policy rejection is a normal structured outcome");
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.decisionAccepted, false);
        assert.equal(p.rejectionReason, "verification_failed", "closed-set machine-actionable reason");
        assert.equal(p.deliveryCommit, null, "no delivery commit fabricated on rejection");
        assert.equal(p.acceptanceStatus, null);
        assert.equal(p.existingStatus, null);
        const dumped = JSON.stringify(res);
        assert.ok(!dumped.includes("must be passed"), "no raw reason text leaks");
      } finally { await client.close(); await server.close(); }
    }
    // Reject succeeds
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i15", decision: "rejected", reason: "bad", expectedWorkspaceRoot: dir } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.decisionAccepted, true, "reject succeeds");
        assert.equal(p.rejectionReason, null);
      } finally { await client.close(); await server.close(); }
    }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i15.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_rejected").length, 1);
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 0);
  } finally { cleanupDir(dir); }
});

// B92：accept 被 verification_failed 拒时，content 追加第二个 text 项放固定
// 提示（与 CLI 同一句）——第一个 text 项与 structuredContent 逐字不变；别的
// 拒因不带。
test("B92: accept refused with verification_failed — second text item carries the adoption-protocol hint; other reasons carry none", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-b92-decide-hint-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_b92hint", "failed");
    const { ACCEPT_VERIFICATION_FAILED_HINT } = await import("../../src/application/runDelivery.js");
    // accept + verification_failed → 两个 text 项；payload 逐字不变。
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_b92hint", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir } });
        assert.equal(res.isError, undefined, "policy rejection is a normal structured outcome");
        const texts = res.content.filter((b) => b.type === "text");
        assert.equal(texts.length, 2, "accept + verification_failed → 第二个 text 项是提示");
        const p = JSON.parse(texts[0].text);
        assert.equal(p.decisionAccepted, false);
        assert.equal(p.rejectionReason, "verification_failed");
        assert.deepEqual(res.structuredContent, p, "structuredContent 与第一个 text 项逐字一致");
        assert.equal(texts[1].text, ACCEPT_VERIFICATION_FAILED_HINT, "提示与 CLI 同一句");
        assert.match(texts[1].text, /wao manual delivery "验证失败采纳协议"/, "提示给出手册读法");
      } finally { await client.close(); await server.close(); }
    }
    // 续修 3：pending（验证还在跑——created 显式声明 pending、零结果）拒因同是
    // verification_failed，但有效状态不是 failed → 不带提示（Lead 该等验证跑完）。
    {
      const pendingDir = mkdtempSync(join(tmpdir(), "m-b92-pending-"));
      try {
        await makeGitRepo(pendingDir);
        const { runDir: pRunDir, rp: pRp } = await setupPendingDeliveryRun(pendingDir, "run_b92pend");
        const server = createWaoMcpServer({ registryPath: pRp, runDir: pRunDir });
        const client = await buildInMemoryClient(server);
        try {
          const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_b92pend", decision: "accepted", reason: "x", expectedWorkspaceRoot: pendingDir } });
          const texts = res.content.filter((b) => b.type === "text");
          assert.equal(texts.length, 1, "pending 不带提示——只有一个 text 项");
          const p = JSON.parse(texts[0].text);
          assert.equal(p.rejectionReason, "verification_failed", "拒因码不变");
          assert.ok(!JSON.stringify(res).includes(ACCEPT_VERIFICATION_FAILED_HINT), "无提示");
        } finally { await client.close(); await server.close(); }
      } finally { cleanupDir(pendingDir); }
    }
    // 别的拒因（delivery_unavailable：无交付事实）→ 只有一个 text 项、无提示。
    {
      const { JsonlTranscript } = await import("../../src/transcript.js");
      const runDir2 = join(dir, "runs2");
      mkdirSync(runDir2, { recursive: true });
      const t2 = new JsonlTranscript(join(runDir2, "run_b92none.jsonl"), { runId: "run_b92none", agentId: "w" });
      await t2.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: dir });
      await t2.append("run.state_change", { from: "running", to: "completed", reason: "done" });
      const server = createWaoMcpServer({ registryPath: rp, runDir: runDir2 });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_b92none", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir } });
        const texts = res.content.filter((b) => b.type === "text");
        assert.equal(texts.length, 1, "别的拒因只有一个 text 项");
        assert.equal(JSON.parse(texts[0].text).rejectionReason, "delivery_unavailable");
        assert.ok(!JSON.stringify(res).includes(ACCEPT_VERIFICATION_FAILED_HINT), "无提示泄漏");
      } finally { await client.close(); await server.close(); }
    }
  } finally { cleanupDir(dir); }
});

// 决定 0101：真实共享服务（无注入）下的 run_delivery_decide。
test("M9-6B-18 (决定 0101): MCP accept through the real service succeeds for a declared-unverifiable delivery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-18-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_i18", "unavailable", "docs-only change; nothing runnable");
    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i18", decision: "accepted", reason: "manually reviewed; docs-only", expectedWorkspaceRoot: dir } });
      const p = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, true);
      assert.equal(p.acceptanceStatus, "accepted");
      assert.equal(p.rejectionReason, null);
    } finally { await client.close(); await server.close(); }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i18.jsonl"));
    const accepted = events.filter((e) => e.type === "run.delivery_accepted");
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0].delivery.verification.status, "unavailable", "accepted snapshot declares unavailable");
  } finally { cleanupDir(dir); }
});

test("M9-6B-19 (决定 0101): MCP accept refuses a created ref whose declaration does not qualify", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-19-"));
  try {
    // commands 为空但 created 上没有 unavailableReason —— 谓词不成立，
    // 照旧 verification_failed 结构化拒绝，不落任何决定。
    const { runDir, rp } = await setupDeliveryRun(dir, "run_i19", "unavailable");
    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i19", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir } });
      const p = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "verification_failed");
      assert.equal(p.acceptanceStatus, null);
    } finally { await client.close(); await server.close(); }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i19.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected").length, 0);
  } finally { cleanupDir(dir); }
});

test("M9-6B-16: repeated/opposite decisions lose, one total event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-16-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_i16", "passed");
    for (const [decision, reason] of [["accepted", "first"], ["accepted", "second"], ["rejected", "opposite"]]) {
      const server = createWaoMcpServer({ registryPath: rp, runDir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i16", decision, reason, expectedWorkspaceRoot: dir } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        if (reason === "first") assert.equal(p.decisionAccepted, true);
        else { assert.equal(p.decisionAccepted, false); assert.equal(p.existingStatus, "accepted"); }
      } finally { await client.close(); await server.close(); }
    }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i16.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected").length, 1);
  } finally { cleanupDir(dir); }
});

test("M9-6B-17: concurrent MCP decisions → one winner, one loser, one event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-17-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_i17", "passed");
    const s1 = createWaoMcpServer({ registryPath: rp, runDir });
    const s2 = createWaoMcpServer({ registryPath: rp, runDir });
    const c1 = await buildInMemoryClient(s1);
    const c2 = await buildInMemoryClient(s2);
    try {
      const [r1, r2] = await Promise.all([
        c1.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i17", decision: "accepted", reason: "c1", expectedWorkspaceRoot: dir } }),
        c2.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i17", decision: "accepted", reason: "c2", expectedWorkspaceRoot: dir } }),
      ]);
      const p1 = JSON.parse(r1.content.find((b) => b.type === "text").text);
      const p2 = JSON.parse(r2.content.find((b) => b.type === "text").text);
      assert.equal([p1, p2].filter((p) => p.decisionAccepted).length, 1, "one winner");
      assert.equal([p1, p2].filter((p) => !p.decisionAccepted).length, 1, "one loser");
      // M12-6 3B2a: the loser is a normal structured outcome with the closed-set reason.
      for (const p of [p1, p2]) {
        if (p.decisionAccepted) assert.equal(p.rejectionReason, null);
        else assert.equal(p.rejectionReason, "already_decided");
      }
    } finally { await c1.close(); await s1.close(); await c2.close(); await s2.close(); }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i17.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1, "one event");
  } finally { cleanupDir(dir); }
});

// =====================================================================
// M12-6 Package 3B2a: additive original/effective/reverify projection on
// run_delivery + structured policy rejections on run_delivery_decide.
// =====================================================================

test("M12-6-3B2a-01: run_delivery exposes original/effective/reverify additively; old verificationStatus semantics preserved", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40), changedFiles: ["src/a.js"],
        verification: { status: "failed", failureCode: "command_failed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "failed", failureCode: "command_failed" },
      effectiveVerification: { status: "passed" },
      reverify: { status: "complete", reason: "tooling_invalid" },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    assert.equal(res.isError, undefined);
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    // Old semantics: verificationStatus stays the ORIGINAL durable outcome.
    assert.equal(parsed.verificationStatus, "failed", "verificationStatus = original (unchanged)");
    assert.equal(parsed.originalVerificationStatus, "failed", "explicit original alias");
    assert.equal(parsed.effectiveVerificationStatus, "passed", "effective = reverify outcome");
    assert.deepEqual(parsed.reverify, { status: "complete", reason: "tooling_invalid" });
    assert.equal(parsed.verificationFailureCode, "command_failed", "failure code still from the original");
  } finally { await client.close(); await server.close(); }
});

test("M12-6-3B2a-02: malformed reverify chain — visible malformed status, effective stays original (never looks passed)", async () => {
  // Application truth: chain malformed → effective falls back to the ORIGINAL status.
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40), changedFiles: ["src/a.js"],
        verification: { status: "failed", failureCode: "command_failed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "failed", failureCode: "command_failed" },
      effectiveVerification: { status: "failed" },
      reverify: { status: "malformed", reason: null },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
    assert.equal(parsed.verificationStatus, "failed");
    assert.equal(parsed.effectiveVerificationStatus, "failed", "malformed chain cannot change effective status");
    assert.deepEqual(parsed.reverify, { status: "malformed", reason: null }, "malformed is visible, never hidden");
  } finally { await client.close(); await server.close(); }
});

test("M12-6-3B2a-02b: inconsistent service output (malformed chain but effective passed) collapses to fixed error", async () => {
  // Boundary invariant: a NON-complete reverify chain must never yield an
  // effective status different from the original. The transport rejects a
  // service view that violates it — a malformed chain can never look passed.
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "completed",
      deliveryRef: {
        deliveryCommit: "d".repeat(40), baseCommit: "b".repeat(40), changedFiles: ["src/a.js"],
        verification: { status: "failed", failureCode: "command_failed" },
        acceptance: { status: "pending" },
      },
      verification: { status: "failed", failureCode: "command_failed" },
      // Violation: chain malformed but effective claimed "passed".
      effectiveVerification: { status: "passed" },
      reverify: { status: "malformed", reason: null },
      acceptance: { status: "pending" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    assert.equal(res.isError, true, "inconsistent effective/malformed projection must fail closed");
    const dumped = JSON.stringify(res);
    assert.ok(!dumped.includes("passed"), "no fabricated pass leaks");
  } finally { await client.close(); await server.close(); }
});

test("M12-6-3B2a-03: failure / not-requested variants carry null additive verification fields", async () => {
  for (const [label, view] of [
    ["packaging failure", {
      runId: "run_x", terminalState: "failed", deliveryAvailable: false, deliveryRequested: true,
      deliveryFailure: { code: "base_commit_mismatch" },
    }],
    ["not requested", {
      runId: "run_x", terminalState: "completed", deliveryAvailable: false, deliveryRequested: false,
      deliveryFailure: null,
    }],
  ]) {
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs", getRunDeliveryFn: async () => view });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
      const parsed = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(parsed.originalVerificationStatus, null, `${label}: no original status`);
      assert.equal(parsed.effectiveVerificationStatus, null, `${label}: no effective status`);
      assert.equal(parsed.reverify, null, `${label}: no reverify chain`);
      assert.equal(parsed.verificationStatus, null, `${label}: old field also null`);
    } finally { await client.close(); await server.close(); }
  }
});

// ===== Real-service decision tests: reverify chains + structured rejections =====

/**
 * Build a real transcript: original verification FAILED with an eligible code,
 * then a VALID reverify chain (requested + outcome) via the transcript CAS
 * primitives. Returns the run dir + registry path.
 */
async function setupReverifiedDeliveryRun(dir, runId, reverifyOutcome) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const runDir = join(dir, "runs");
  const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId,
    baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
    branch: "wao/x", worktreePath: "/fake", changedFiles: ["a.js"],
    verification: { status: "failed", commands: ["echo ok"], verifiedCommit: "d".repeat(40), results: [], failureCode: "command_failed" },
    acceptance: { status: "pending" }, integration: { status: "pending", targetCommit: null },
  };
  await transcript.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: TARGET });
  await transcript.append("run.delivery_created", { delivery: ref });
  await transcript.append("run.delivery_verification_failed", { delivery: ref });
  await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
  // The Lead-declared reverify chain (valid, via the CAS primitives).
  await transcript.tryAppendReverifyRequested({ delivery: ref, reason: "tooling_invalid", setupCommands: ["fix-env"] });
  const outcomeRef = reverifyOutcome === "passed"
    ? { ...ref, verification: { ...ref.verification, status: "passed" } }
    : { ...ref, verification: { ...ref.verification, status: "failed" } };
  await transcript.tryAppendReverifyOutcome({ delivery: outcomeRef, outcome: reverifyOutcome });
  const rp = join(dir, "agents.json");
  writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");
  return { runDir, rp };
}

test("M12-6-3B2a-04: failed original + valid PASSED reverify → run_delivery truthful fields + explicit accept succeeds (first durable decision)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "3b2a-04-"));
  try {
    const { runDir, rp } = await setupReverifiedDeliveryRun(dir, "run_3b2a_04", "passed");
    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      // run_delivery: original failed, effective passed, chain complete.
      const rd = await client.callTool({ name: "run_delivery", arguments: { runId: "run_3b2a_04" } });
      assert.equal(rd.isError, undefined);
      const rdP = JSON.parse(rd.content.find((b) => b.type === "text").text);
      assert.equal(rdP.verificationStatus, "failed");
      assert.equal(rdP.originalVerificationStatus, "failed");
      assert.equal(rdP.effectiveVerificationStatus, "passed");
      assert.deepEqual(rdP.reverify, { status: "complete", reason: "tooling_invalid" });

      // Explicit accept after the passed reverify — must succeed.
      const dc = await client.callTool({
        name: "run_delivery_decide",
        arguments: { runId: "run_3b2a_04", decision: "accepted", reason: "reverify passed", expectedWorkspaceRoot: TARGET },
      });
      assert.equal(dc.isError, undefined);
      const dcP = JSON.parse(dc.content.find((b) => b.type === "text").text);
      assert.equal(dcP.decisionAccepted, true);
      assert.equal(dcP.acceptanceStatus, "accepted");
      assert.equal(dcP.existingStatus, null);
      assert.equal(dcP.rejectionReason, null);

      // The FIRST durable decision wins: a second, opposite decision is a
      // structured already_decided outcome, never an error.
      const dc2 = await client.callTool({
        name: "run_delivery_decide",
        arguments: { runId: "run_3b2a_04", decision: "rejected", reason: "oops", expectedWorkspaceRoot: TARGET },
      });
      const dc2P = JSON.parse(dc2.content.find((b) => b.type === "text").text);
      assert.equal(dc2.isError, undefined, "first-wins loser is a normal outcome");
      assert.equal(dc2P.decisionAccepted, false);
      assert.equal(dc2P.existingStatus, "accepted");
      assert.equal(dc2P.rejectionReason, "already_decided");
    } finally { await client.close(); await server.close(); }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_3b2a_04.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted").length, 1, "one durable decision");
    assert.equal(events.filter((e) => e.type === "run.delivery_rejected").length, 0);
  } finally { cleanupDir(dir); }
});

test("M12-6-3B2a-05: failed reverify outcome → accept returns STRUCTURED verification_failed rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "3b2a-05-"));
  try {
    const { runDir, rp } = await setupReverifiedDeliveryRun(dir, "run_3b2a_05", "failed");
    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const dc = await client.callTool({
        name: "run_delivery_decide",
        arguments: { runId: "run_3b2a_05", decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET },
      });
      assert.equal(dc.isError, undefined, "policy rejection is a structured outcome");
      const p = JSON.parse(dc.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "verification_failed");
      assert.equal(p.deliveryCommit, null);
      const dumped = JSON.stringify(dc);
      assert.ok(!dumped.includes("must be passed"), "no raw gate text leaks");
    } finally { await client.close(); await server.close(); }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_3b2a_05.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected").length, 0,
      "rejected decision records nothing");
  } finally { cleanupDir(dir); }
});

test("M12-6-3B2a-06: malformed reverify chain in a real transcript → never passed, structured verification_failed rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "3b2a-06-"));
  try {
    const { JsonlTranscript, readTranscript } = await import("../../src/transcript.js");
    const runDir = join(dir, "runs");
    const runId = "run_3b2a_06";
    const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
      branch: "wao/x", worktreePath: "/fake", changedFiles: ["a.js"],
      verification: { status: "failed", commands: ["echo ok"], verifiedCommit: "d".repeat(40), results: [], failureCode: "command_failed" },
      acceptance: { status: "pending" }, integration: { status: "pending", targetCommit: null },
    };
    await transcript.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: TARGET });
    await transcript.append("run.delivery_created", { delivery: ref });
    await transcript.append("run.delivery_verification_failed", { delivery: ref });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
    // A MALFORMED reverify request: unknown reason — a durable conflict.
    await transcript.append("run.delivery_reverification_requested", {
      delivery: ref,
      deliveryCommit: ref.deliveryCommit,
      reason: "INVALID-REASON",
    });
    const rp = join(dir, "agents.json");
    writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");

    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      // run_delivery: the malformed chain is VISIBLE and never looks passed.
      const rd = await client.callTool({ name: "run_delivery", arguments: { runId } });
      const rdP = JSON.parse(rd.content.find((b) => b.type === "text").text);
      assert.equal(rdP.verificationStatus, "failed");
      assert.equal(rdP.originalVerificationStatus, "failed");
      assert.equal(rdP.effectiveVerificationStatus, "failed", "malformed chain cannot look passed");
      assert.deepEqual(rdP.reverify, { status: "malformed", reason: null });

      // Accept stays blocked as a structured verification_failed rejection.
      const dc = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(dc.isError, undefined);
      const p = JSON.parse(dc.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "verification_failed");
      assert.ok(!JSON.stringify(dc).includes("INVALID-REASON"), "no raw reason leak");
    } finally { await client.close(); await server.close(); }
    const events = await readTranscript(join(runDir, `${runId}.jsonl`));
    assert.equal(events.filter((e) => e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected").length, 0);
  } finally { cleanupDir(dir); }
});

test("M12-6-3B2a-07: terminal_not_eligible — passed verification on a non-completed terminal → structured rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "3b2a-07-"));
  try {
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const runDir = join(dir, "runs");
    const runId = "run_3b2a_07";
    const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
      branch: "wao/x", worktreePath: "/fake", changedFiles: ["a.js"],
      verification: { status: "passed", commands: [], verifiedCommit: "d".repeat(40), results: [] },
      acceptance: { status: "pending" }, integration: { status: "pending", targetCommit: null },
    };
    await transcript.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: TARGET });
    await transcript.append("run.delivery_created", { delivery: ref });
    await transcript.append("run.delivery_verification_passed", { delivery: ref });
    // NO terminal state_change — the run is still running.
    const rp = join(dir, "agents.json");
    writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");

    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const dc = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(dc.isError, undefined, "policy rejection is a structured outcome");
      const p = JSON.parse(dc.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "terminal_not_eligible");
      assert.equal(p.deliveryCommit, null);
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M12-6-3B2a-08: delivery_malformed — conflicting durable facts → structured rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "3b2a-08-"));
  try {
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const runDir = join(dir, "runs");
    const runId = "run_3b2a_08";
    const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
      branch: "wao/x", worktreePath: "/fake", changedFiles: ["a.js"],
      verification: { status: "passed", commands: [], verifiedCommit: "d".repeat(40), results: [] },
      acceptance: { status: "pending" }, integration: { status: "pending", targetCommit: null },
    };
    await transcript.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: TARGET });
    await transcript.append("run.delivery_created", { delivery: ref });
    // TWO verification outcomes — conflicting durable facts.
    await transcript.append("run.delivery_verification_passed", { delivery: ref });
    await transcript.append("run.delivery_verification_failed", { delivery: ref });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
    const rp = join(dir, "agents.json");
    writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");

    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const dc = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(dc.isError, undefined, "policy rejection is a structured outcome");
      const p = JSON.parse(dc.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "delivery_malformed");
      const dumped = JSON.stringify(dc);
      assert.ok(!dumped.includes("exactly one required"), "no raw validator text leaks");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M12-6-3B2a-09: delivery_unavailable — no committed delivery → structured rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "3b2a-09-"));
  try {
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const runDir = join(dir, "runs");
    const runId = "run_3b2a_09";
    const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
    await transcript.append("run.started", { backend: "claude-code", cwd: TARGET });
    await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
    const rp = join(dir, "agents.json");
    writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");

    const server = createWaoMcpServer({ registryPath: rp, runDir });
    const client = await buildInMemoryClient(server);
    try {
      const dc = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(dc.isError, undefined, "policy rejection is a structured outcome");
      const p = JSON.parse(dc.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "delivery_unavailable");
      const dumped = JSON.stringify(dc);
      assert.ok(!dumped.includes("run.delivery_created"), "no raw event names leak");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("M12-9-MCP-01: transport classification is TYPE-gated — plain Errors and unknown codes stay fixed MCP errors", async () => {
  const { DeliveryDecisionPolicyError } = await import("../../src/transcript.js");
  const runId = "run_m12_9";
  // 1. A plain Error carrying the EXACT old gate sentence must NOT classify:
  //    the machine protocol is the typed code, never message text.
  {
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs",
      decideRunDeliveryFn: async () => {
        throw new Error("Cannot accept: delivery verification is failed, must be passed");
      },
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(res.isError, true, "plain Error with an old sentence stays the fixed MCP error");
      assert.ok(!JSON.stringify(res).includes("rejectionReason"), "no structured rejection for a plain Error");
      assert.ok(!JSON.stringify(res).includes("must be passed"), "no raw gate text leaks");
    } finally { await client.close(); await server.close(); }
  }
  // 2. The DEDICATED type with an ARBITRARY message → structured rejection with
  //    the code; the human wording is irrelevant to classification.
  {
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs",
      decideRunDeliveryFn: async () => {
        throw new DeliveryDecisionPolicyError("verification_failed", "completely different human wording");
      },
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(res.isError, undefined, "typed policy rejection is a structured outcome");
      const p = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.rejectionReason, "verification_failed", "code survives arbitrary message wording");
      assert.equal(p.deliveryCommit, null);
      assert.ok(!JSON.stringify(res).includes("completely different human wording"), "no raw message leak");
    } finally { await client.close(); await server.close(); }
  }
  // 3. Unknown code on the dedicated type fails closed → fixed MCP error.
  {
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs",
      decideRunDeliveryFn: async () => {
        throw new DeliveryDecisionPolicyError("not_a_real_code", "x");
      },
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(res.isError, true, "unknown code fails closed");
    } finally { await client.close(); await server.close(); }
  }
  // 4. already_decided stays a NORMAL OUTCOME (accepted:false/existing) — it is
  //    never expressed through the exception type.
  {
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs",
      decideRunDeliveryFn: async () => ({
        accepted: false,
        existing: { type: "run.delivery_accepted", status: "accepted", deliveryCommit: "d".repeat(40) },
      }),
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId, decision: "accepted", reason: "x", expectedWorkspaceRoot: TARGET } });
      assert.equal(res.isError, undefined, "already_decided is a normal structured outcome");
      const p = JSON.parse(res.content.find((b) => b.type === "text").text);
      assert.equal(p.decisionAccepted, false);
      assert.equal(p.existingStatus, "accepted");
      assert.equal(p.rejectionReason, "already_decided");
    } finally { await client.close(); await server.close(); }
  }
});

// ===== M12-19: recovery-truth description contract =====

// M9-6B-16: run_delivery's description states the waitMs contract truthfully:
// valid range 1000..300000, waitMs=0 invalid, point-in-time alternative, and the
// detached-run truth (Host transport loss/cancellation does not stop the run).
test("M9-6B-16: run_delivery description states waitMs range, 0 invalid, point-in-time, detached-run truth", async () => {
  const server = createWaoMcpServer({ registryPath: "/r.json", runDir: "/runs" });
  const client = await buildInMemoryClient(server);
  try {
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "run_delivery");
    assert.ok(t, "run_delivery present");
    const desc = t.description ?? "";
    assert.match(desc, /1000\.\.300000/, "waitMs range 1000..300000 stated");
    assert.match(desc, /waitMs=0 is invalid/, "waitMs=0 explicitly invalid");
    assert.match(desc, /point-in-time/, "point-in-time alternative named");
    assert.match(desc, /Host transport loss\/cancellation does not stop the detached run/, "detached-run truth");
    assert.match(desc, /re-read point-in-time/, "recovery: re-read point-in-time");
  } finally { await client.close(); await server.close(); }
});

// ===== TD-179: bounded pending rejection through the real MCP decision service =====

/** A completed run with a committed delivery that EXPLICITLY declares pending verification and has NO outcome. */
async function setupPendingDeliveryRun(dir, runId) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const runDir = join(dir, "runs");
  const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "test" });
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId,
    baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40),
    branch: "wao/x", worktreePath: "/fake", changedFiles: ["a.js"],
    verification: { status: "pending", commands: [] },
    acceptance: { status: "pending" }, integration: { status: "pending", targetCommit: null },
  };
  await transcript.append("run.started", { delivery: { mode: "git_commit_v1" }, worktreePath: "/fake", cwd: dir });
  await transcript.append("run.delivery_created", { delivery: ref });
  await transcript.append("run.state_change", { from: "running", to: "completed", reason: "done" });
  const rp = join(dir, "agents.json");
  writeFileSync(rp, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");
  return { runDir, rp, ref, transcript };
}

test("M9-6B-18 (TD-179): pending reject settles; a later accept is already_decided BEFORE gates; run_delivery shows the rejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m96b-18-"));
  try {
    await makeGitRepo(dir);
    const { runDir, rp, ref } = await setupPendingDeliveryRun(dir, "run_i18");

    // Accept still requires effective passed → structured verification_failed.
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir, workspaceRoot: dir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i18", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.decisionAccepted, false);
        assert.equal(p.rejectionReason, "verification_failed", "accept on pending verification is a structured rejection");
      } finally { await client.close(); await server.close(); }
    }
    // The bounded pending rejection settles through the real service.
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir, workspaceRoot: dir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i18", decision: "rejected", reason: "verification never settled", expectedWorkspaceRoot: dir } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.decisionAccepted, true, "TD-179 reject settles");
        assert.equal(p.rejectionReason, null);
        assert.equal(p.acceptanceStatus, "rejected");
        assert.equal(p.deliveryCommit, "d".repeat(40));
      } finally { await client.close(); await server.close(); }
    }
    // First-decision-wins BEFORE the new-action gates: a later accept LOSES
    // with already_decided (existing rejected), never a verification_failed.
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir, workspaceRoot: dir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery_decide", arguments: { runId: "run_i18", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.decisionAccepted, false);
        assert.equal(p.rejectionReason, "already_decided", "existing decision returned before gates");
        assert.equal(p.existingStatus, "rejected");
      } finally { await client.close(); await server.close(); }
    }
    const { readTranscript } = await import("../../src/transcript.js");
    const events = await readTranscript(join(runDir, "run_i18.jsonl"));
    assert.equal(events.filter((e) => e.type === "run.delivery_rejected").length, 1, "one rejected event");

    // run_delivery (wait path, real service) shows verification pending + rejected.
    {
      const server = createWaoMcpServer({ registryPath: rp, runDir, workspaceRoot: dir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_i18", waitMs: 1000 } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.readiness, "reviewable", "pending rejection settles readiness as reviewable");
        assert.equal(p.verificationStatus, "pending", "verification stays pending");
        assert.equal(p.acceptanceStatus, "rejected");
      } finally { await client.close(); await server.close(); }
    }

    // A late real outcome remains visible without undoing the rejection.
    {
      const { JsonlTranscript } = await import("../../src/transcript.js");
      const transcript = new JsonlTranscript(join(runDir, "run_i18.jsonl"), { runId: "run_i18", agentId: "test" });
      await transcript.append("run.delivery_verification_failed", {
        delivery: {
          ...ref,
          verification: { status: "failed", failureCode: "command_failed", commands: [], verifiedCommit: "d".repeat(40), results: [] },
        },
      });
      const server = createWaoMcpServer({ registryPath: rp, runDir, workspaceRoot: dir });
      const client = await buildInMemoryClient(server);
      try {
        const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_i18" } });
        const p = JSON.parse(res.content.find((b) => b.type === "text").text);
        assert.equal(p.verificationStatus, "failed", "late outcome is the verification truth");
        assert.equal(p.acceptanceStatus, "rejected", "rejection not undone");
      } finally { await client.close(); await server.close(); }
    }
  } finally { cleanupDir(dir); }
});

// 0097 五′：wait 路径的归属拒绝专属固定文案——带 waitMs 的 run_delivery 对属于
// 另一项目的运行返回 "run_delivery refused: …cannot be shown to belong to the
// bound workspace…"，不再折叠成笼统 "run_delivery failed"（run_collect 同款纪律；
// 即时路径的候选盘点失败已收敛为 null，不经此分支）。
test("0097 五′: run_delivery waitMs cross-workspace → ownership-refusal fixed text", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "wao-d97a-"));
  const dirB = mkdtempSync(join(tmpdir(), "wao-d97b-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-d97-rd-"));
  try {
    await makeGitRepo(dirA);
    await makeGitRepo(dirB);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    const runId = "run_xws_delivery";
    const jl = (obj) => JSON.stringify(obj) + "\n";
    writeFileSync(join(runDir, `${runId}.jsonl`), [
      jl({ type: "run.submitted", agentId: "coder_low", ts: "2026-08-02T00:00:00.000Z", runId }),
      jl({ type: "run.started", backend: "claude-code", ts: "2026-08-02T00:00:01.000Z", runId, agentId: "coder_low" }),
      jl({ type: "run.background_submitted", background: true, cwd: dirA, runId, agentId: "coder_low" }),
      jl({ type: "run.state_change", to: "running", reason: "first_event", ts: "2026-08-02T00:00:02.000Z", runId }),
    ].join(""), "utf8");
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir, workspaceRoot: dirB });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId, waitMs: 1000 } });
      const dumped = JSON.stringify(res);
      assert.match(dumped, /run_delivery refused: this run cannot be shown to belong to this call's workspace/,
        "归属拒绝专属固定文案");
      assert.ok(!dumped.includes("run_delivery failed"), "不再折叠成笼统失败文案");
      assert.ok(!dumped.includes(runId), "不回显 runId");
      // 文本里查原生反斜杠与正斜杠两种写法，序列化结果里查 JSON 转义写法。
      const text = res.content.map((c) => c.text ?? "").join("\n");
      for (const p of [dirA, dirB]) {
        assert.ok(!text.includes(p) && !text.includes(p.replace(/\\/g, "/"))
          && !dumped.includes(JSON.stringify(p).slice(1, -1)), "不回显工作区路径");
      }
    } finally { await client.close(); await server.close(); }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ===== 第 270b 批：裁决回执里的未收尾失败提醒 =====
//
// 裁决落盘后（decisionAccepted:true，收下与拒绝都算）追加第二个 text 项：总件数、
// 最老几天、下一件可处理的诊断命令。第一个 text 项与 structuredContent 逐字不变；
// 清单为空 / 超时 / 抛错 / 判不出项目都不加；already_decided 与政策拒绝不带。
// 超时用可注入的等待时长（openFailuresReminderWaitMs），不在测试里真等 3 秒。

const DECIDE_COMMIT = "d".repeat(40);
const DAY_MS = 86_400_000;

const reminderItem = (over = {}) => ({
  projectSlug: "shop",
  taskKey: "run_old",
  runIds: ["run_old"],
  latestRunId: "run_old",
  // 3 天多 1 小时：任何调用时刻都读成 3 天（不卡在整天的边界上）。
  sinceMs: Date.now() - 3 * DAY_MS - 3_600_000,
  next: "handle",
  ...over,
});

const acceptedDecideResult = () => ({ accepted: true, event: { deliveryCommit: DECIDE_COMMIT } });

/** 一次裁决调用（独立 server/client，调用后关闭）。 */
async function decideCall(serverInput, { decision = "accepted", runId = "run_rd" } = {}) {
  const server = createWaoMcpServer({
    registryPath: "/r.json",
    runDir: "/runs",
    decideRunDeliveryFn: async () => acceptedDecideResult(),
    ...serverInput,
  });
  const client = await buildInMemoryClient(server);
  try {
    return await client.callTool({
      name: "run_delivery_decide",
      arguments: { runId, decision, reason: "x", expectedWorkspaceRoot: TARGET },
    });
  } finally {
    await client.close();
    await server.close();
  }
}

const textItems = (res) => res.content.filter((b) => b.type === "text");

test("B270-1: 收下 / 拒绝都带第二行提醒；structuredContent 与第一个 text 项逐字不变", async () => {
  const items = [reminderItem()];
  for (const decision of ["accepted", "rejected"]) {
    const res = await decideCall({ openFailuresFn: async () => ({ projectSlug: "shop", items, complete: true }) }, { decision });
    const texts = textItems(res);
    assert.equal(texts.length, 2, `${decision}: 裁决落盘后有第二行提醒`);
    const payload = JSON.parse(texts[0].text);
    assert.deepEqual(payload, {
      runId: "run_rd",
      decisionAccepted: true,
      deliveryCommit: DECIDE_COMMIT,
      acceptanceStatus: decision,
      existingStatus: null,
      rejectionReason: null,
    }, `${decision}: 第一个 text 项逐字是既有回执形状`);
    assert.deepEqual(res.structuredContent, payload, "structuredContent 与第一个 text 项逐字一致");
    assert.match(texts[1].text, /^open item: 1 unresolved failed task\(s\); oldest 3 day\(s\) old; next: `wao runs diagnose run_old`$/);
  }
  // 清单读不全（complete=false）：照 preflight 那行的写法补半句「可能不全」。
  const incomplete = await decideCall({ openFailuresFn: async () => ({ projectSlug: "shop", items, complete: false }) });
  assert.equal(textItems(incomplete).length, 2, "读不全仍有提醒");
  assert.ok(textItems(incomplete)[1].text.endsWith("; this list may be incomplete (some transcripts could not be read)"),
    textItems(incomplete)[1].text);
  assert.ok(!textItems(incomplete)[1].text.includes("null"), "complete 布尔不泄进文本");
});

test("B270-2: 清单为空 / 取数抛错 / 判不出项目都不加行——回执与现在逐字相同", async () => {
  const variants = [
    ["空清单", async () => ({ projectSlug: "shop", items: [], complete: true })],
    ["清单可能不全但为空", async () => ({ projectSlug: "shop", items: [], complete: false })],
    ["取数抛错", async () => { throw new Error("boom"); }],
    ["判不出项目", async () => null],
    ["取数同步抛错", () => { throw new Error("sync boom"); }],
  ];
  for (const [label, openFailuresFn] of variants) {
    const res = await decideCall({ openFailuresFn });
    assert.equal(textItems(res).length, 1, `${label}: 只有一个 text 项`);
    assert.equal(JSON.parse(textItems(res)[0].text).decisionAccepted, true, label);
    assert.deepEqual(res.structuredContent, JSON.parse(textItems(res)[0].text), `${label}: structuredContent 不变`);
  }
});

test("B270-3: already_decided 与政策拒绝不带提醒（清单里有件也不加）", async () => {
  const items = [reminderItem()];
  const loser = await decideCall({
    openFailuresFn: async () => ({ projectSlug: "shop", items, complete: true }),
    decideRunDeliveryFn: async () => ({ accepted: false, existing: { status: "accepted", deliveryCommit: DECIDE_COMMIT } }),
  });
  assert.equal(textItems(loser).length, 1, "already_decided: 只有一个 text 项");
  assert.equal(JSON.parse(textItems(loser)[0].text).rejectionReason, "already_decided");

  // 真实服务的政策拒绝（verification_failed）：结构化回执照旧，不带提醒。
  const dir = mkdtempSync(join(tmpdir(), "m-b270-reject-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_b270rej", "failed");
    const server = createWaoMcpServer({
      registryPath: rp,
      runDir,
      openFailuresFn: async () => ({ projectSlug: "shop", items, complete: true }),
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({
        name: "run_delivery_decide",
        arguments: { runId: "run_b270rej", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir },
      });
      const texts = textItems(res);
      assert.equal(texts.length, 2, "政策拒绝（accept + 验证失败）只带既有的 B92 提示，不多加提醒");
      assert.equal(JSON.parse(texts[0].text).rejectionReason, "verification_failed");
      const { ACCEPT_VERIFICATION_FAILED_HINT } = await import("../../src/application/runDelivery.js");
      assert.equal(texts[1].text, ACCEPT_VERIFICATION_FAILED_HINT, "第二个 text 项仍是既有提示");
      assert.ok(!JSON.stringify(res).includes("unresolved failed task(s)"), "政策拒绝不带未收尾提醒");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

test("B270-4: 取数超时只省提醒，取数在后台继续跑完（下次是热的）", async () => {
  let finished = false;
  let calls = 0;
  const res = await decideCall({
    openFailuresReminderWaitMs: 10,
    openFailuresFn: async () => {
      calls += 1;
      await new Promise((resolve) => { setTimeout(resolve, 120); });
      finished = true;
      return { projectSlug: "shop", items: [reminderItem()], complete: true };
    },
  });
  assert.equal(textItems(res).length, 1, "超时不加行");
  assert.equal(JSON.parse(textItems(res)[0].text).decisionAccepted, true, "裁决照旧落下");
  assert.equal(finished, false, "回执没有等取数跑完");
  await new Promise((resolve) => { setTimeout(resolve, 250); });
  assert.equal(finished, true, "取数在后台跑完（同一个实例下次就是热的）");
  assert.equal(calls, 1);
});

test("B270-5: 超时之后的取数拒绝不产生未处理拒绝", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const res = await decideCall({
      openFailuresReminderWaitMs: 5,
      openFailuresFn: async () => {
        await new Promise((resolve) => { setTimeout(resolve, 60); });
        throw new Error("late fetch rejection");
      },
    });
    assert.equal(textItems(res).length, 1, "超时/拒绝都不加行");
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    assert.deepEqual(unhandled, [], "后台取数的拒绝被吞掉");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("B270-6: 超时用注入的等待时长，不拖住进程退出", async () => {
  let timer = null;
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...args) => {
    const handle = realSetTimeout(fn, ms, ...args);
    // 记录提醒等待计时器：只有它是 unref 过的（不拖住进程退出）。
    if (ms === 7 && typeof handle.unref === "function") timer = handle;
    return handle;
  };
  try {
    const res = await decideCall({
      openFailuresReminderWaitMs: 7,
      openFailuresFn: () => new Promise(() => {}),
    });
    assert.equal(textItems(res).length, 1, "永不返回的取数：超时后不加行");
    assert.ok(timer !== null, "提醒的等待计时器由可注入时长建立");
    assert.equal(timer.hasRef(), false, "计时器 unref（不拖住进程退出）");
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("B270-7: 裁决在前、取数在后；already_decided 与政策拒绝一次都没取数", async () => {
  // 裁决桩记下已落盘；取数桩断言它已经发生。
  for (const decision of ["accepted", "rejected"]) {
    let recorded = false;
    let fetches = 0;
    const res = await decideCall({
      decideRunDeliveryFn: async () => { recorded = true; return acceptedDecideResult(); },
      openFailuresFn: async () => {
        fetches += 1;
        assert.equal(recorded, true, `${decision}: 取数时裁决已经落盘`);
        return { projectSlug: "shop", items: [reminderItem()], complete: true };
      },
    }, { decision });
    assert.equal(fetches, 1, `${decision}: 取数恰一次`);
    assert.equal(textItems(res).length, 2);
  }
  // already_decided：裁决没有落盘，取数一次都不发生。
  let loserFetches = 0;
  const loser = await decideCall({
    decideRunDeliveryFn: async () => ({ accepted: false, existing: { status: "accepted", deliveryCommit: DECIDE_COMMIT } }),
    openFailuresFn: async () => { loserFetches += 1; return { projectSlug: "shop", items: [reminderItem()], complete: true }; },
  });
  assert.equal(loserFetches, 0, "already_decided 不取数");
  assert.equal(JSON.parse(textItems(loser)[0].text).rejectionReason, "already_decided");
  // 政策拒绝（真实服务）：同样一次都不取。
  const dir = mkdtempSync(join(tmpdir(), "m-b270-order-"));
  try {
    const { runDir, rp } = await setupDeliveryRun(dir, "run_b270order", "failed");
    let policyFetches = 0;
    const server = createWaoMcpServer({
      registryPath: rp,
      runDir,
      openFailuresFn: async () => { policyFetches += 1; return { projectSlug: "shop", items: [reminderItem()], complete: true }; },
    });
    const client = await buildInMemoryClient(server);
    try {
      await client.callTool({
        name: "run_delivery_decide",
        arguments: { runId: "run_b270order", decision: "accepted", reason: "x", expectedWorkspaceRoot: dir },
      });
      assert.equal(policyFetches, 0, "被拒的裁决不取数");
    } finally { await client.close(); await server.close(); }
  } finally { cleanupDir(dir); }
});

// TD-324（83 批 W2）：即时查询（不带 waitMs）与等待路径同样核验归属——属于另
// 一项目的运行返回同一归属拒绝专属文案（DELIVERY_QUERY_WORKSPACE_MISMATCH_TEXT），
// 不再"不核验直接出结果"，也不折叠成笼统 "run_delivery failed"。
test("TD-324: run_delivery point-in-time cross-workspace → ownership-refusal fixed text", async () => {
  const dirA = mkdtempSync(join(tmpdir(), "td324-dq-a-"));
  const dirB = mkdtempSync(join(tmpdir(), "td324-dq-b-"));
  const runDir = mkdtempSync(join(tmpdir(), "td324-dq-rd-"));
  try {
    await makeGitRepo(dirA);
    await makeGitRepo(dirB);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    const runId = "run_td324_delivery";
    const jl = (obj) => JSON.stringify(obj) + "\n";
    writeFileSync(join(runDir, `${runId}.jsonl`), [
      jl({ type: "run.submitted", agentId: "coder_low", ts: "2026-11-08T00:00:00.000Z", runId }),
      jl({ type: "run.started", backend: "claude-code", ts: "2026-11-08T00:00:01.000Z", runId, agentId: "coder_low" }),
      jl({ type: "run.background_submitted", background: true, cwd: dirA, runId, agentId: "coder_low" }),
      jl({ type: "run.state_change", to: "running", reason: "first_event", ts: "2026-11-08T00:00:02.000Z", runId }),
    ].join(""), "utf8");
    const server = createWaoMcpServer({ registryPath: "/r.json", runDir, workspaceRoot: dirB });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId } });
      const dumped = JSON.stringify(res);
      assert.match(dumped, /run_delivery refused: this run cannot be shown to belong to this call's workspace/,
        "即时查询的归属拒绝专属固定文案（与等待路径同款）");
      assert.ok(!dumped.includes("run_delivery failed"), "不再折叠成笼统失败文案");
      assert.ok(!res.structuredContent, "no structuredContent on error");
      const text = res.content.map((c) => c.text ?? "").join("\n");
      for (const p of [dirA, dirB]) {
        assert.ok(!text.includes(p) && !text.includes(p.split("\\").join("/"))
          && !dumped.includes(JSON.stringify(p).slice(1, -1)), "不回显工作区路径");
      }
    } finally { await client.close(); await server.close(); }
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    rmSync(runDir, { recursive: true, force: true });
  }
});

// =====================================================================
// 第 310 批：run_delivery 成功回执末尾附一次"等 Lead 收口"（注入候选 + 进程内
// 一次性状态；content[0] / structuredContent / 工具面都不动）。
// =====================================================================

test("第 310 批：run_delivery 成功回执末尾附一次提醒；content[0] / structuredContent 不变；错误回执不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-310-delivery-"));
  try {
    await makeGitRepo(dir);
    const candidate = {
      id: "delivery:run_old",
      runId: "run_old",
      kind: "delivery_ambiguous",
      since: new Date(Date.now() - 5 * 3_600_000).toISOString(),
    };
    const reminder = createLeadReminder({
      listFn: async () => ({ attention: [candidate] }),
      workerContextFn: () => null,
    });
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: dir, workspaceRoot: dir,
      getRunDeliveryFn: async () => sensitiveDeliveryResult(),
      leadReminder: reminder,
    });
    const client = await buildInMemoryClient(server);
    try {
      const args = { runId: "run_x" };
      const cold = await client.callTool({ name: "run_delivery", arguments: args });
      assert.equal(cold.isError, undefined, `查询成功：${cold.content?.[0]?.text ?? ""}`);
      assert.equal(cold.content.length, 1, "冷缓存：这一次不带提醒（回执绝不等刷新）");
      await new Promise((resolve) => setImmediate(resolve));
      const res = await client.callTool({ name: "run_delivery", arguments: args });
      assert.equal(res.isError, undefined);
      assert.equal(res.content.length, 2, "成功回执末尾多一个 text 项");
      assert.deepEqual(res.content[0], cold.content[0], "第一项（JSON）不变");
      assert.deepEqual(res.structuredContent, JSON.parse(res.content[0].text), "structuredContent 不变");
      assert.match(res.content[1].text, /run_old 交付收口判不清/);
      assert.ok(Buffer.byteLength(res.content[1].text, "utf8") <= 600);

      const again = await client.callTool({ name: "run_delivery", arguments: args });
      assert.equal(again.content.length, 1, "同一件事只提一次");
    } finally { await client.close(); await server.close(); }

    // 错误回执：不附（复用已热的提醒实例，证明错误分支根本没取这一行）。
    const failingServer = createWaoMcpServer({
      registryPath: "/r.json", runDir: dir, workspaceRoot: dir,
      getRunDeliveryFn: async () => { throw new Error("boom C:\\secret\\path"); },
      leadReminder: reminder,
    });
    const failingClient = await buildInMemoryClient(failingServer);
    try {
      const failed = await failingClient.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
      assert.equal(failed.isError, true);
      assert.equal(failed.content.length, 1, "错误回执不变");
      assert.equal(failed.content[0].text, "run_delivery failed");
    } finally { await failingClient.close(); await failingServer.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("第 331a 批：run_delivery point-in-time workerQuestion / nextStep / 语义注记", async () => {
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs",
    getRunDeliveryFn: async () => ({
      runId: "run_x",
      terminalState: "failed",
      deliveryAvailable: false,
      deliveryRequested: true,
      deliveryFailure: null,
      workerQuestion: { kind: "lead_decision_required" },
    }),
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
    assert.equal(res.isError, undefined, res.content?.[0]?.text ?? "");
    const parsed = res.structuredContent;
    assert.deepEqual(parsed.workerQuestion, { kind: "lead_decision_required" });
    assert.equal(parsed.deliveryRequested, true);
    assert.equal(parsed.deliveryFailure, null);
    assert.match(parsed.nextStep, /run_collect/);
    assert.match(parsed.nextStep, /run_continue/);
    assert.match(parsed.nextStep, /not --since-parent/);
    assert.ok(parsed.semanticNotes.some((n) => n.id === "delivery.worker_question"));
    assert.ok(!JSON.stringify(parsed).includes("question text"), "不带问题原文");
    const keysWithoutNext = Object.keys(parsed).filter((k) => k !== "nextStep");
    assert.deepEqual(new Set(keysWithoutNext), new Set(RUN_DELIVERY_OUTPUT_KEYS));
  } finally { await client.close(); await server.close(); }
});

test("第 331a 批：run_delivery waitMs 命中 worker_question 立即返回 readiness / workerQuestion / nextStep", async () => {
  let calls = 0;
  const server = createWaoMcpServer({
    registryPath: "/r.json", runDir: "/runs", workspaceRoot: TARGET,
    getRunDeliveryReadinessFn: async () => {
      calls += 1;
      return {
        runId: "run_x", terminalState: "failed", readiness: "worker_question", waitReturnedEarly: true,
        deliveryAvailable: false, deliveryRequested: true, deliveryRef: null,
        deliveryFailure: null, workerQuestion: { kind: "scope_expansion_required" },
        verification: null, acceptance: null,
      };
    },
  });
  const client = await buildInMemoryClient(server);
  try {
    const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x", waitMs: 2000 } });
    assert.equal(res.isError, undefined, res.content?.[0]?.text ?? "");
    const parsed = res.structuredContent;
    assert.equal(calls, 1, "一次 readiness 调用即返回（收口）");
    assert.equal(parsed.readiness, "worker_question");
    assert.equal(parsed.waitReturnedEarly, true);
    assert.deepEqual(parsed.workerQuestion, { kind: "scope_expansion_required" });
    assert.match(parsed.nextStep, /run_collect/);
    assert.match(parsed.nextStep, /run_continue/);
    assert.ok(parsed.semanticNotes.some((n) => n.id === "delivery.worker_question"));
  } finally { await client.close(); await server.close(); }
});

test("第 331a 批：workerQuestion 非法 kind/形状 → 固定错误，不泄露原始值", async () => {
  for (const bad of [
    { kind: "something_else" },
    { kind: "lead_decision_required", question: "secret question text" },
    "lead_decision_required",
  ]) {
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: "/runs",
      getRunDeliveryFn: async () => ({
        runId: "run_x", terminalState: "failed", deliveryAvailable: false, deliveryRequested: true,
        deliveryFailure: null, workerQuestion: bad,
      }),
    });
    const client = await buildInMemoryClient(server);
    try {
      const res = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x" } });
      assert.equal(res.isError, true, `bad=${JSON.stringify(bad)}`);
      assert.equal(res.content[0].text, "run_delivery failed");
      assert.ok(!JSON.stringify(res).includes("secret question"), "不泄露原始载荷");
    } finally { await client.close(); await server.close(); }
  }
});

test("第 310 批：run_delivery 读失败（服务内部 readFailed）不附提醒、也不消耗提醒", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-310-delivery-readfail-"));
  try {
    await makeGitRepo(dir);
    const candidate = {
      id: "delivery:run_old",
      runId: "run_old",
      kind: "delivery_ambiguous",
      since: new Date(Date.now() - 5 * 3_600_000).toISOString(),
    };
    const reminder = createLeadReminder({
      listFn: async () => ({ attention: [candidate], complete: true }),
      workerContextFn: () => null,
    });
    // 先烘热缓存（不记账）：读失败这一轮不能把它消耗掉。
    const warmRoot = realpathSync(dir);
    assert.equal(reminder.take(warmRoot), null, "冷缓存");
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(reminder.take(warmRoot), "前提：缓存已就绪、行还没记账");
    let readFailed = true;
    const readiness = () => ({
      runId: "run_x",
      readiness: "ambiguous",
      waitReturnedEarly: true,
      terminalState: "completed",
      deliveryAvailable: true,
      deliveryRef: sensitiveDeliveryResult().deliveryRef,
      deliveryFailure: null,
      verification: { status: "passed" },
      acceptance: { status: "pending" },
      ...(readFailed ? { readFailed: true } : {}),
    });
    const server = createWaoMcpServer({
      registryPath: "/r.json", runDir: dir, workspaceRoot: dir,
      getRunDeliveryReadinessFn: async () => readiness(),
      leadReminder: reminder,
    });
    const client = await buildInMemoryClient(server);
    try {
      const readFailure = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x", waitMs: 1000 } });
      assert.equal(readFailure.isError, undefined, readFailure.content?.[0]?.text ?? "");
      assert.equal(readFailure.content.length, 1, "读失败不附提醒");
      readFailed = false;
      const ambiguous = await client.callTool({ name: "run_delivery", arguments: { runId: "run_x", waitMs: 1000 } });
      assert.equal(ambiguous.isError, undefined);
      assert.equal(ambiguous.content.length, 2, "成功读到但收口不明：照常附（提醒没被读失败消耗）");
      assert.match(ambiguous.content[1].text, /run_old 交付收口判不清/);
    } finally { await client.close(); await server.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
