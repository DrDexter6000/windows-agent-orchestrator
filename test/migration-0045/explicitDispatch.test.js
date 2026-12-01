// test/migration-0045/explicitDispatch.test.js
//
// 0045 §1.4 W2a 集成测试：explicit 车道+角色派发在 RunManager.start 生效
// （角色经 P1 钉住机制、身份注记落 run.started）、alias 注解不执行、
// legacy 无注解字节兼容、runContinue 对 explicit 父具名拒绝、CLI 解析层
// （--explain / 错误全集文案 / 混用拒绝）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { listTranscriptsDeep } from "../../src/projectBuckets.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ROLES_DIR = join(REPO_ROOT, "config", "roles");

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name T", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m i", { cwd: dir, stdio: "pipe" });
}
function cleanupDir(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");

async function makeManager(dir, registryPath, spawnCapture) {
  const { RunManager } = await import("../../src/runManager.js");
  const fakeBackend = {
    supportsRoleContract: true, sessionOutlivesProcess: false,
    async spawn(agent, task) {
      spawnCapture.task = task; spawnCapture.agentId = agent.id ?? null;
      return {
        backend: "zcode", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
      };
    },
    defaultBinary() { return "node"; }, credentialEnvNames: () => [],
  };
  return new RunManager({
    config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
    readRegistry: async () => { const { readRegistry } = await import("../../src/registry.js"); return readRegistry(registryPath); },
    transcriptDir: join(dir, "runs"), backendFor: () => fakeBackend, userEnvReader: async () => ({}),
  });
}
function readStarted(dir, runDirName = "runs") {
  // D2-②b：深层枚举（新 run 转录在 projects/<slug>/ 桶内）。
  const runDir = join(dir, runDirName);
  for (const entry of listTranscriptsDeep(runDir)) {
    for (const line of readFileSync(entry.path, "utf8").split("\n")) {
      try { const o = JSON.parse(line); if (o.type === "run.started") return o; } catch { /* skip */ }
    }
  }
  return null;
}

test("EXPL-1: explicit 派发——角色=角色库文件（非接线席位默认帽），注记五件套落档", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-expl1-"));
  // TD-314：直接用角色库真实角色（接线席位默认帽 coder、目标帽 researcher），
  // 不再往 config/roles/ 写临时文件——那会与并发跑的 dispatchResolution 的
  // 角色库清单断言冲突，且测试中途崩溃会把临时角色留在真实角色库。
  const researcherMd = readFileSync(join(ROLES_DIR, "researcher.md"), "utf8");
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      _0045_w2_lane_seat: { backend: "claude-code", cwd: dir, systemPrompt: "config/roles/coder.md" },
    } }), "utf8");
    const capture = {};
    const manager = await makeManager(dir, registryPath, capture);
    const run = await manager.start("_0045_w2_lane_seat", {
      prompt: "task", runDir: join(dir, "runs"), registry: registryPath,
      resolvedTarget: {
        kind: "resolved", source: "explicit", agentId: "_0045_w2_lane_seat",
        laneId: "test-lane", roleId: "researcher",
        lanesSha256: "ab".repeat(32),
      },
    });
    try { await run.waitForCompletion({ pollInterval: 1 }); } catch { /* tolerate */ }

    const started = readStarted(dir);
    assert.ok(started, "run.started 存在");
    assert.equal(started.resolvedFrom, "explicit");
    assert.equal(started.laneId, "test-lane");
    assert.equal(started.roleId, "researcher");
    assert.equal(started.wiringAgent, undefined, "W4d：过渡接线字段退役（envelope agentId=车道键）");
    assert.equal(started.lanesSha256, "ab".repeat(32));
    assert.equal(started.sessionReuseDecision, "fresh_identity_transition", "R3 裁定⑥：有界 fresh 原因");
    // 角色钉住指向角色库目标帽（P1 机制承载 W2 的角色生效）；sha256 现算真实文件
    assert.deepEqual(started.rolePin, {
      systemPrompt: "config/roles/researcher.md",
      sha256: sha(researcherMd),
    });
    assert.match(capture.task.roleContract, /# Role: Researcher/, "worker 收到目标帽正文");
    assert.ok(!capture.task.roleContract.includes("# Role: Coder"), "接线席位默认帽未被注入");
  } finally {
    cleanupDir(dir);
  }
});

test("EXPL-2（W4d）：alias=执行——角色=别名表 roleId 经库加载；身份头结构化", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-expl2-"));
  const testerMd = readFileSync(join(ROLES_DIR, "tester.md"), "utf8");
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      "test-lane": { backend: "claude-code", cwd: dir }, // W4d：车道键条目、无 systemPrompt
    } }), "utf8");
    const capture = {};
    const manager = await makeManager(dir, registryPath, capture);
    const run = await manager.start("test-lane", {
      prompt: "task", runDir: join(dir, "runs"), registry: registryPath,
      resolvedTarget: {
        kind: "resolved", source: "alias", agentId: "test-lane",
        laneId: "test-lane", roleId: "tester",
        lanesSha256: "cd".repeat(32),
      },
    });
    try { await run.waitForCompletion({ pollInterval: 1 }); } catch { /* tolerate */ }
    const started = readStarted(dir);
    assert.equal(started.resolvedFrom, "alias");
    assert.equal(started.laneId, "test-lane");
    assert.equal(started.roleId, "tester");
    assert.equal(started.wiringAgent, undefined, "W4d：过渡字段全面退役");
    assert.equal(started.sessionReuseDecision, undefined, "alias 无 fresh 注记");
    assert.deepEqual(started.rolePin, { systemPrompt: "config/roles/tester.md", sha256: sha(testerMd) },
      "alias 角色钉=别名表角色经库加载（W4d 别名执行化）");
    assert.match(capture.task.roleContract, /# Role: Tester/);
    assert.match(capture.task.roleContract, /lane=test-lane role=tester/, "alias 也用结构化身份头（W4d）");
  } finally {
    cleanupDir(dir);
  }
});

test("EXPL-3: 无 resolvedTarget → run.started 无新字段（字节兼容）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-expl3-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      _0045_w2_seat: { backend: "claude-code", cwd: dir },
    } }), "utf8");
    const capture = {};
    const manager = await makeManager(dir, registryPath, capture);
    const run = await manager.start("_0045_w2_seat", { prompt: "t", runDir: join(dir, "runs"), registry: registryPath });
    try { await run.waitForCompletion({ pollInterval: 1 }); } catch { /* tolerate */ }
    const started = readStarted(dir);
    for (const k of ["laneId", "roleId", "resolvedFrom", "lanesSha256", "sessionReuseDecision", "rolePin"]) {
      assert.equal(started[k], undefined, `${k} 缺席（字节兼容）`);
    }
  } finally { cleanupDir(dir); }
});

test("CONT-1: explicit 父 run 不再被 H3 门拒绝——推进到下一资格门（no_delivery）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cont1-"));
  try {
    makeGitRepo(dir);
    const runId = "run_0045_cont1";
    const runDir = join(dir, "runs");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    const lines = [
      { type: "run.started", backend: "claude-code", cwd: dir, resolvedFrom: "explicit", laneId: "test-lane", roleId: "researcher", ts: "2026-10-05T00:00:00.000Z", runId, agentId: "_0045_w2_seat", seq: 1 },
      { type: "session.created", backend: "claude-code", backendSessionId: "s1", ts: "2026-10-05T00:00:00.200Z", runId, agentId: "_0045_w2_seat", seq: 2 },
      { type: "prompt.sent", prompt: "d", ts: "2026-10-05T00:00:00.300Z", runId, agentId: "_0045_w2_seat", seq: 3 },
      { type: "run.state_change", from: "pending", to: "submitted", reason: "spawned", ts: "2026-10-05T00:00:00.400Z", runId, agentId: "_0045_w2_seat", seq: 4 },
      { type: "run.state_change", from: "submitted", to: "completed", reason: "done", ts: "2026-10-05T00:00:01.000Z", runId, agentId: "_0045_w2_seat", seq: 5 },
      { type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: runId, ts: "2026-10-05T00:00:01.050Z", runId, agentId: "_0045_w2_seat", seq: 6 },
      { type: "run.completed", ts: "2026-10-05T00:00:01.100Z", runId, agentId: "_0045_w2_seat", seq: 7 },
    ].map((l) => JSON.stringify(l)).join("\n");
    writeFileSync(join(runDir, `${runId}.jsonl`), lines + "\n", "utf8");
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      _0045_w2_seat: { backend: "claude-code", cwd: dir },
    } }), "utf8");
    const { continueRun } = await import("../../src/application/runContinue.js");
    const result = await continueRun({
      parentRunId: runId, prompt: "next",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] },
      runDir, registryPath, authorizedWorkspaceRoot: dir, leadSession: "lead-session-1",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, false);
    // 决定 0114：explicit 车道+角色父档可续（子运行按 root 钉住的车道/角色重建）；
    // 旧的具名拒绝已删除，本父档缺 delivery 上下文 → 既有下一道资格门如实拒绝。
    assert.equal(result.rejectionReason, "no_delivery");
  } finally { cleanupDir(dir); }
});

// ── CLI 层（--explain / 错误全集文案 / 混用拒绝）─────────────────────────────

async function runCli(args, registryPath) {
  const { runCommand } = await import("../../src/commands/run.js");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await runCommand(args, { registry: registryPath, runDir: join(tmpdir(), "wao-unused-runs") });
    return { threw: null, logs };
  } catch (e) {
    return { threw: e.message, logs };
  } finally {
    console.log = origLog;
  }
}

test("CLI-1: --explain 裸车道键解析打印 resolved JSON、零副作用（0046 步⑥：别名表已清空）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli1-"));
  try {
    const registryPath = join(dir, "agents.json");
    // 第 160 批：车道条目由 laneOverrides 启用（四轴来自车道表）。
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: {
      "opus": { cwd: dir },
    } }), "utf8");
    const { threw, logs } = await runCli(["opus", "--explain"], registryPath);
    assert.equal(threw, null);
    const out = JSON.parse(logs.join("\n"));
    assert.equal(out.status, "resolved");
    assert.equal(out.source, "legacy-agent", "裸车道键=legacy 直查形（别名层已空，角色经 --role 显式选择）");
    assert.equal(out.laneId, null);
    assert.equal(out.roleId, null);
    assert.equal(out.agentId, "opus");
    assert.equal(out.lanesSha256, null, "legacy 直查不带车道表哈希（注记面不变）");
  } finally { cleanupDir(dir); }
});

test("CLI-2: 未知 lane → 抛错含闭集码+完整合法 lane 全集+修正例", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli2-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      auditor_claude: { backend: "claude-code", model: { id: "claude-opus-5-5" }, reasoning: { effort: "xhigh" }, systemPrompt: "config/roles/auditor.md", cwd: dir },
    } }), "utf8");
    const { threw } = await runCli(["--lane", "claude-opus1", "--role", "auditor", "--prompt", "t"], registryPath);
    assert.ok(threw.includes("unknown_lane"), "闭集码在场");
    assert.ok(threw.includes("合法 lane: "), "合法全集行在场");
    assert.ok(threw.includes("opus"), "全集含正确车道");
    assert.ok(threw.includes("修正示例"), "修正例在场");
  } finally { cleanupDir(dir); }
});

test("CLI-3: agentId 与 lane/role 混用 → dispatch_selector_invalid", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli3-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      auditor_claude: { backend: "claude-code", model: { id: "claude-opus-5-5" }, reasoning: { effort: "xhigh" }, systemPrompt: "config/roles/auditor.md", cwd: dir },
    } }), "utf8");
    const { threw } = await runCli(["auditor_claude", "--lane", "claude-opus", "--role", "auditor", "--prompt", "t"], registryPath);
    assert.ok(threw.includes("dispatch_selector_invalid"), "混用被拒");
    assert.ok(threw.includes("合法形态"), "二选一形态说明在场");
  } finally { cleanupDir(dir); }
});

// 决定 0114：CLI background 的 delivery spec 顶层 continuable 与 MCP 顶层
// continuable 同义；explicit/alias 根都经共享 dispatchRun 建立 run_lineage 首轮。
async function runCliWithConfig(args, config) {
  const { runCommand } = await import("../../src/commands/run.js");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await runCommand(args, config);
    return { threw: null, logs };
  } catch (e) {
    return { threw: e.message, logs };
  } finally {
    console.log = origLog;
  }
}

function writeContinuableSpec(dir) {
  const specPath = join(dir, "delivery.json");
  writeFileSync(specPath, JSON.stringify({
    mode: "git_commit_v1",
    allowedPaths: ["src"],
    verificationCommands: ["node --test"],
    // 第 165 批：continuable / correctable 已从派发规格删除；旧字段由
    // loadDeliverySpec 明确拒绝（CLI-6）。
  }), "utf8");
  return specPath;
}

function writeLegacyContinuableSpec(dir) {
  const specPath = join(dir, "delivery-legacy.json");
  writeFileSync(specPath, JSON.stringify({
    mode: "git_commit_v1",
    allowedPaths: ["src"],
    verificationCommands: ["node --test"],
    continuable: true,
  }), "utf8");
  return specPath;
}

function makeCliDispatchConfig({ dir, repo, registryPath, lanesDoc }) {
  const captured = [];
  const config = {
    registry: registryPath,
    runDir: join(dir, "runs"),
    waitTimeout: 1000,
    pollInterval: 10,
    dispatchRunFn: async (args) => {
      captured.push(args);
      return {
        accepted: true,
        runId: "run_cli_continuable_fake",
        agentId: args.agentId,
        transcriptPath: join(dir, "runs", "run_cli_continuable_fake.jsonl"),
      };
    },
  };
  if (lanesDoc) config.loadLanesConfigFn = () => lanesDoc;
  return { config, captured, repo };
}

test("CLI-4（0114）：explicit 车道+角色带 continuable 的 CLI background 派发——resolvedRoleId 与 continuable 同源穿线", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli4-"));
  const repo = join(dir, "repo");
  const lanes = loadLanesConfig();
  const opusLane = lanes.lanes.find((l) => l.id === "opus");
  try {
    mkdirSync(repo, { recursive: true });
    makeGitRepo(repo);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { opus: { cwd: repo } } }), "utf8");
    const spec = writeContinuableSpec(dir);
    const { config, captured } = makeCliDispatchConfig({ dir, repo, registryPath });
    const { threw } = await runCliWithConfig([
      "--lane", "opus", "--role", "researcher", "--background", "--isolate",
      "--cwd", repo, "--delivery-spec-file", spec, "--prompt", "do it",
    ], config);
    assert.equal(threw, null, "old H3 refusal is gone");
    assert.equal(captured.length, 1, "shared dispatch service called once");
    const call = captured[0];
    assert.equal("continuable" in call, false, "第 165 批：开关不再穿线（自动判定）");
    assert.equal(call.resolvedLane, "opus");
    assert.equal(call.resolvedRole, "researcher");
    assert.equal(call.resolvedRoleId, "researcher", "root material role sha uses the dispatched role file (not seat default)");
    assert.equal(typeof call.backendFor, "function", "capability resolver threaded (auto lineage + in-flight capability)");
    assert.equal(call.delivery?.continuable, undefined, "delivery request no longer carries the switch");
  } finally {
    cleanupDir(dir);
  }
});

test("CLI-5（0114）：别名派发带 continuable 的 CLI background 派发——runner 收到同一 lane/role，身份来源仍是 alias", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli5-"));
  const repo = join(dir, "repo");
  const lanes = loadLanesConfig();
  const opusLane = lanes.lanes.find((l) => l.id === "opus");
  try {
    mkdirSync(repo, { recursive: true });
    makeGitRepo(repo);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { "alias-lane": { cwd: repo } } }), "utf8");
    const lanesDoc = {
      ok: true,
      sha256: "alias-fixture",
      issues: [],
      rolesHint: ["researcher"],
      lanes: [{
        id: "alias-lane",
        backend: opusLane.backend,
        model: opusLane.model,
        reasoning: opusLane.reasoning,
        aliases: { legacy_alias: { role: "researcher" } },
      }],
    };
    const spec = writeContinuableSpec(dir);
    const { config, captured } = makeCliDispatchConfig({ dir, repo, registryPath, lanesDoc });
    const { threw } = await runCliWithConfig([
      "legacy_alias", "--background", "--isolate",
      "--cwd", repo, "--delivery-spec-file", spec, "--prompt", "do it",
    ], config);
    assert.equal(threw, null);
    assert.equal(captured.length, 1);
    const call = captured[0];
    assert.equal(call.agentId, "alias-lane", "alias resolves to the lane-keyed wiring entry");
    assert.equal(call.resolvedLane, "alias-lane", "runner gets --lane so it can load the same role file");
    assert.equal(call.resolvedRole, "researcher", "runner gets --role (no reuse_material_mismatch)");
    assert.equal(call.resolvedRoleId, "researcher");
    assert.equal(call.resolvedFrom, "alias", "identity source stays alias in run.started, not explicit");
    assert.equal("continuable" in call, false, "第 165 批：开关不再穿线");
  } finally {
    cleanupDir(dir);
  }
});

test("CLI-6（第 165 批）：旧规格里的 continuable 字段明确拒绝（迁移提示），前台/后台都零派发", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-cli6-"));
  const repo = join(dir, "repo");
  const lanes = loadLanesConfig();
  const opusLane = lanes.lanes.find((l) => l.id === "opus");
  try {
    mkdirSync(repo, { recursive: true });
    makeGitRepo(repo);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { opus: { cwd: repo } } }), "utf8");
    const spec = writeLegacyContinuableSpec(dir);
    const { config, captured } = makeCliDispatchConfig({ dir, repo, registryPath });
    const { threw } = await runCliWithConfig([
      "--lane", "opus", "--role", "researcher", "--isolate",
      "--cwd", repo, "--delivery-spec-file", spec, "--prompt", "do it",
    ], config);
    assert.match(threw ?? "", /removed/);
    assert.match(threw ?? "", /Remove the field/);
    assert.equal(captured.length, 0, "no dispatch service call for a legacy spec");
  } finally {
    cleanupDir(dir);
  }
});

// ── W3b 身份头（R4 裁定：explicit 结构化身份、无接线括注、resume 从钉住值重建）──

test("HDR-1: explicit 派发身份头=lane/role 模板，无接线席位名（alias 同款结构化；legacy 头保持原钉）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-hdr1-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
"w3b-seat": { backend: "claude-code", cwd: dir, systemPrompt: "config/roles/coder.md" },
    } }), "utf8");
    const capture = {};
    const manager = await makeManager(dir, registryPath, capture);
    const run = await manager.start("w3b-seat", {
      prompt: "t", runDir: join(dir, "runs"), registry: registryPath,
      resolvedTarget: {
        kind: "resolved", source: "explicit", agentId: "w3b-seat",
        laneId: "test-lane", roleId: "tester",
        lanesSha256: "ab".repeat(32),
      },
    });
    try { await run.waitForCompletion({ pollInterval: 1 }); } catch { /* tolerate */ }
    assert.match(capture.task.roleContract, /Your canonical WAO identity is lane=test-lane role=tester\./, "结构化身份头");
    assert.ok(!capture.task.roleContract.includes("Your canonical WAO agentId is"), "无旧模板头");
    assert.ok(!/wiring|agentId is w3b-seat/.test(capture.task.roleContract), "接线席位名不入头");
  } finally {
    cleanupDir(dir);
  }
});

test("HDR-2: explicit resume 身份头从钉住值重建（车道已改名仍按派发事实）；片段非法=具名拒", async () => {
  const { composeRoleContractWithIdentity } = await import("../../src/application/roleContract.js");
  // 纯函数层：模板钉（alias/legacy 字节不变 + explicit 模板 + 非法片段防御）
  const legacy = composeRoleContractWithIdentity({ roleContract: "BODY", agentId: "coder_low" });
  assert.match(legacy, /Your canonical WAO agentId is coder_low\./);
  assert.ok(!legacy.includes("lane="), "legacy 头零变化");
  const explicit = composeRoleContractWithIdentity({ roleContract: "BODY", agentId: "x", identity: { laneId: "glm-flash", roleId: "researcher" } });
  assert.match(explicit, /Your canonical WAO identity is lane=glm-flash role=researcher\./);
  assert.ok(!explicit.includes("agentId is"), "explicit 不含 agentId 头");
  const invalid = composeRoleContractWithIdentity({ roleContract: "BODY", agentId: "x", identity: { laneId: "../evil", roleId: "r" } });
  assert.equal(invalid, "BODY", "非法片段=头省略（防御位；路径层已具名拒）");
});

// ── TD-328（2026-11-01）：别名 run 的 resume 同样从钉住事实重建结构化头 ──
// start 对 explicit 与别名派发都用结构化 lane/role 头（W4d），resume 此前只为
// explicit 重建、别名退回 agentId 头（worker 续跑后自称变了）——现在两种来源都
// 从 run.started 钉住的 laneId/roleId 重建；钉住片段非法=identity_pin_invalid
// 具名拒绝（零 respawn、转录字节不变）。夹具照 rolePinning.test.js 的 resume
// 基线事件；角色用角色库真实 tester.md（TD-314 纪律：不往 config/roles/ 写临时文件）。

function aliasResumeBaseEvents(dir, runId, startedExtra) {
  const agentId = "test-lane";
  return [
    { type: "run.started", backend: "claude-code", cwd: dir, ts: "2026-11-01T00:00:00.000Z", runId, agentId, seq: 1, ...startedExtra },
    { type: "session.created", backend: "claude-code", backendSessionId: "s1", ts: "2026-11-01T00:00:00.200Z", runId, agentId, seq: 2 },
    { type: "prompt.sent", prompt: "do it", ts: "2026-11-01T00:00:00.300Z", runId, agentId, seq: 3 },
    { type: "run.state_change", from: "pending", to: "submitted", reason: "spawned", ts: "2026-11-01T00:00:00.400Z", runId, agentId, seq: 4 },
  ].map((l) => JSON.stringify(l)).join("\n");
}

test("HDR-3（TD-328）：别名 run 的 resume 用结构化身份头（不含 agentId 头）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-hdr3-"));
  const testerMd = readFileSync(join(ROLES_DIR, "tester.md"), "utf8");
  try {
    makeGitRepo(dir);
    const runId = "run_0045_hdr3";
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(join(dir, "runs", `${runId}.jsonl`),
      aliasResumeBaseEvents(dir, runId, {
        resolvedFrom: "alias", laneId: "test-lane", roleId: "tester",
        rolePin: { systemPrompt: "config/roles/tester.md", sha256: sha(testerMd) },
      }) + "\n", "utf8");
    // 别名派发的注册表条目=车道键、无 systemPrompt（W4d；角色事实只来自钉）
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      "test-lane": { backend: "claude-code", cwd: dir },
    } }), "utf8");
    const capture = {};
    const manager = await makeManager(dir, registryPath, capture);
    const resumed = await manager.resume(runId, { runDir: join(dir, "runs"), registry: registryPath });
    try { await resumed.waitForCompletion({ pollInterval: 1 }); } catch { /* tolerate */ }
    assert.match(capture.task.roleContract, /Your canonical WAO identity is lane=test-lane role=tester\./,
      "别名 run 续跑仍按钉住事实生成结构化身份头");
    assert.ok(!capture.task.roleContract.includes("agentId is"), "不退回 agentId 头（自称不再中途改变）");
  } finally {
    cleanupDir(dir);
  }
});

test("HDR-4（TD-328）：别名 run 钉住片段非法 → identity_pin_invalid 具名拒，零 respawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-hdr4-"));
  const testerMd = readFileSync(join(ROLES_DIR, "tester.md"), "utf8");
  try {
    makeGitRepo(dir);
    const runId = "run_0045_hdr4";
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(dir, "runs"), { recursive: true });
    const transcriptPath = join(dir, "runs", `${runId}.jsonl`);
    // 角色正文钉有效（过 role_contract_drift 维）、身份片段 laneId 非法——
    // 显式两种来源共用同一具名拒绝（alias 与 explicit 同款）。
    writeFileSync(transcriptPath,
      aliasResumeBaseEvents(dir, runId, {
        resolvedFrom: "alias", laneId: "../evil", roleId: "tester",
        rolePin: { systemPrompt: "config/roles/tester.md", sha256: sha(testerMd) },
      }) + "\n", "utf8");
    const bytesBefore = readFileSync(transcriptPath, "utf8");
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      "test-lane": { backend: "claude-code", cwd: dir },
    } }), "utf8");
    const capture = {};
    const manager = await makeManager(dir, registryPath, capture);
    await assert.rejects(
      () => manager.resume(runId, { runDir: join(dir, "runs"), registry: registryPath }),
      (e) => {
        assert.match(e.message, /identity_pin_invalid/, "具名闭集原因码");
        assert.match(e.message, /refusing to resume/, "固定拒绝文案");
        return true;
      },
      "别名 run 身份钉不可验证必须具名 fail-closed",
    );
    assert.equal(capture.task, undefined, "零 respawn（spawn 未发生）");
    assert.equal(readFileSync(transcriptPath, "utf8"), bytesBefore, "转录字节不变");
  } finally {
    cleanupDir(dir);
  }
});

// ── TD-319：有意分行的 CLI 报错经 linesError 构造（message 与 join 逐字一致）──

test("TD-319: 派发选择器拒绝带 lines——message 与 join 逐字一致、冻结、各行结构不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td319-expl-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      probe_seat: { backend: "claude-code", cwd: dir },
    } }), "utf8");
    let thrown = null;
    const origLog = console.log;
    console.log = () => {};
    try {
      const { runCommand } = await import("../../src/commands/run.js");
      // 不带 --registry（车道表照常启用，同 CLI-2 夹具）：多行拒绝的完整形态。
      await runCommand(["--lane", "no_such_lane_td319", "--role", "auditor", "--prompt", "t"], { registry: registryPath });
    } catch (e) {
      thrown = e;
    } finally {
      console.log = origLog;
    }
    assert.ok(thrown, "未知 lane 被拒");
    assert.ok(Array.isArray(thrown.lines), "带自有 lines 属性");
    assert.ok(Object.isFrozen(thrown.lines), "lines 冻结");
    assert.equal(thrown.message, thrown.lines.join("\n"), ".message 与 join 逐字一致（照旧读 .message 的消费方不变）");
    assert.equal(thrown.lines[0].split("\n").length, 1, "首行是单行 message");
    assert.match(thrown.lines[0], /unknown_lane/);
    assert.ok(thrown.lines.some((l) => l.startsWith("合法 lane: ")), "合法 lane 行在场");
    assert.ok(thrown.lines.some((l) => l.startsWith("合法 role: ")), "合法 role 行在场");
    assert.ok(thrown.lines.some((l) => l.startsWith("修正示例: ")), "修正示例行在场");
  } finally { cleanupDir(dir); }
});

test("TD-319: consult 未知子命令与 runs wait 未知旗标——linesError 多行（用法页行不被折行转义）", async () => {
  const origLog = console.log;
  console.log = () => {};
  try {
    const { consultCommand, CONSULT_USAGE, CONSULT_USAGE_LINES } = await import("../../src/commands/consult.js");
    assert.equal(CONSULT_USAGE, CONSULT_USAGE_LINES.join("\n"), "用法页 join 形与行数组同源");
    let consultErr = null;
    try {
      await consultCommand(["frobnicate"], {});
    } catch (e) { consultErr = e; }
    assert.ok(consultErr, "未知子命令被拒");
    assert.ok(Array.isArray(consultErr.lines) && Object.isFrozen(consultErr.lines));
    assert.equal(consultErr.message, consultErr.lines.join("\n"), "message 与 join 逐字一致");
    assert.equal(consultErr.lines.length, 1 + CONSULT_USAGE_LINES.length, "报错一行 + 用法页各行（用法页多行保留）");
    assert.match(consultErr.lines[0], /consult: unknown subcommand "frobnicate"/);
    assert.ok(consultErr.lines.every((l) => !l.includes("\n")), "每行都是真单行（渲染时不会被二次转义折行）");

    const { runsCommand } = await import("../../src/commands/runs.js");
    let waitErr = null;
    try {
      await runsCommand(["wait", "run_td319_probe", "--bogus-flag", "1"], { runDir: join(tmpdir(), "wao-unused-runs") });
    } catch (e) { waitErr = e; }
    assert.ok(waitErr, "未知旗标被拒");
    assert.ok(Array.isArray(waitErr.lines) && Object.isFrozen(waitErr.lines));
    assert.equal(waitErr.message, waitErr.lines.join("\n"));
    assert.equal(waitErr.lines.length, 2, "报错一行 + 用法一行");
    assert.match(waitErr.lines[0], /unknown flag for runs wait: --bogus-flag/);
    assert.match(waitErr.lines[1], /用法：wao runs wait <runId>/);
  } finally {
    console.log = origLog;
  }
});
