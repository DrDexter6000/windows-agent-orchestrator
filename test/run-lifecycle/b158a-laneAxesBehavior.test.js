// test/run-lifecycle/b158a-laneAxesBehavior.test.js
//
// 第 158a 批行为级机器钉（全部经**既有 API**，不用新导出——保证对批次前实现
// 先红：本文件曾在 git archive HEAD 的干净检出里逐条红过，见交付报告）：
//   1. 显式车道派发：私有残留四轴与车道表不一致 → 解析照常（不再
//      lane_not_enabled 拒绝；接线缺席的拒绝保留）。
//   2. 别名派发：私有残留不一致 → 别名解析不降级 legacy-agent。
//   3. 后台启动端到端：私有条目去四轴 + lanesMergeDoc → run.started 记车道表
//      四轴（合并后启动；私有缺 backend 也不再是死路）。
//   4. 旧谱系续修端到端：run.started.model 与当前 model 键序不同、值相同 →
//      续修照常（旧的 JSON.stringify 整串比较在此误报
//      worker_configuration_changed）。
//   5. RunManager.resume：当前生效四轴与 run.started 记录不一致 → 具名拒绝
//      resume_refused（不用新配置跑后半程）；一致时照常恢复。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import { resolveDispatchTarget } from "../../src/dispatchResolution.js";
import { runCommand } from "../../src/commands/run.js";
import { runConsult } from "../../src/application/consultService.js";
import { dispatchRun } from "../../src/application/runDispatch.js";
import { readRegistry, registryFromDoc } from "../../src/registry.js";
import { buildCertificationMatrix } from "../../scripts/reliability/matrix.mjs";
import { runBackground } from "../../src/backgroundRunner.js";
import { continueRun } from "../../src/application/runContinue.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { readTranscript } from "../../src/transcript.js";
import { runMain } from "../../src/backgroundRunner.js";
import { Readable } from "node:stream";

const ev = (obj) => JSON.stringify(obj) + "\n";
const cleanupDir = (dir) => rmSync(dir, { recursive: true, force: true });
// 第 266 批：执行链接**入口合成的注册表句柄**（服务不再读盘）。测试入口=这里：
// 把盘上路径用同一个合成器换成句柄。TD-482：车道表必须显式传夹具（LANES /
// SPAWN_LANES / …）——不再缺省读真实 config/lanes.json（改夹具型号不再连累测试字面量）。
const handleAt = (registryPath, lanesDoc) => registryFromDoc(
  JSON.parse(readFileSync(registryPath, "utf8")), lanesDoc,
);

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}

function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-b158a-repo-"));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
}

// lanesDoc 夹具（loadLanesConfig 产物同形状；结构合法、四轴齐备）。
const lanesDocOf = (lanes) => ({
  ok: true, path: "<fixture>", sha256: "f".repeat(64), lanes, issues: [], rolesHint: [],
});
const ROLE_LIBRARY = ["coder", "reviewer"];
const LANES = lanesDocOf([
  {
    id: "opus", backend: "claude-code", model: { id: "claude-opus-5-6" },
    reasoning: { effort: "high" },
    aliases: { reviewer: { role: "reviewer" } },
  },
]);
const LANES_SWITCHED = lanesDocOf([
  {
    id: "opus", backend: "codex", model: { id: "gpt-6.2-astra" },
    reasoning: { effort: "medium" },
    aliases: { reviewer: { role: "reviewer" } },
  },
]);

// ── 1/2：解析器只认接线在场，不再比轴 ────────────────────────────────────────

// 第 266 批：解析器接**注册表句柄**（车道表随句柄来）。测试句柄与生产句柄同一取用面
// （lanesDoc + listAgents）——注入形状变了，解析语义与断言不变。
const handleOf = (lanesDoc, registryAgents) => ({
  lanesDoc,
  listAgents: () => Object.entries(registryAgents).map(([id, entry]) => ({ id, ...entry })),
});

test("b158a 解析：explicit 车道私有残留四轴不一致 → 照常解析（不再 lane_not_enabled）", () => {
  const registryAgents = {
    opus: { backend: "claude-code", cwd: "D:/w", model: { id: "claude-OLD" }, reasoning: { effort: "low" } },
  };
  const r = resolveDispatchTarget({
    handle: handleOf(LANES, registryAgents), lane: "opus", role: "coder", roleLibrary: ROLE_LIBRARY,
  });
  assert.equal(r.kind, "resolved");
  assert.equal(r.source, "explicit");
  assert.equal(r.agentId, "opus");
});

test("b158a 解析：别名席位私有残留四轴不一致 → 别名解析不降级 legacy-agent", () => {
  const registryAgents = {
    opus: { backend: "claude-code", cwd: "D:/w", model: { id: "claude-OLD" } },
  };
  const r = resolveDispatchTarget({
    handle: handleOf(LANES, registryAgents), agentId: "reviewer", roleLibrary: ROLE_LIBRARY,
  });
  assert.equal(r.kind, "resolved");
  assert.equal(r.source, "alias", "私有残留不一致不再触发 H2 降级");
  assert.equal(r.agentId, "opus");
  assert.equal(r.roleId, "reviewer");
});

test("b158a 解析：注册表没有接线条目 → lane_not_enabled 拒绝保留", () => {
  const r = resolveDispatchTarget({
    handle: handleOf(LANES, {}), lane: "opus", role: "coder", roleLibrary: ROLE_LIBRARY,
  });
  assert.equal(r.kind, "error");
  assert.equal(r.code, "lane_not_enabled");
});

// ── 3：后台启动端到端（对象注册表 + lanesMergeDoc 注入缝） ──────────────────

test("b158a 后台 e2e：私有条目去四轴 + lanesMergeDoc → run.started 记车道表四轴", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b158a-bg-"));
  const runDir = join(dir, "runs");
  try {
    const spawned = [];
    const fakeBackend = {
      validateAgentPolicy() {},
      async spawn(agent) {
        spawned.push(agent);
        return {
          backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 1,
          async *events() { yield { kind: "done", reason: "completed" }; },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const result = await runBackground({
      agentId: "opus",
      prompt: "do it",
      registry: { laneOverrides: { opus: { cwd: dir } } }, // 只写本机差异：四轴来自车道表
      runDir,
      lanesMergeDoc: LANES,
      backendFor: () => fakeBackend,
      waitTimeout: 3000,
      pollInterval: 10,
    });
    assert.equal(result.completed, true, `run completes (error: ${result.error})`);
    assert.equal(spawned[0].backend, "claude-code", "spawn 收到合并后的 backend");
    assert.equal(spawned[0].model.id, "claude-opus-5-6", "spawn 收到车道表 model.id");
    assert.equal(spawned[0].reasoning.effort, "high", "spawn 收到车道表 effort");
    const events = await readTranscript(join(runDir, `${result.runId}.jsonl`));
    const started = events.find((e) => e.type === "run.started");
    assert.equal(started.backend, "claude-code");
    assert.deepEqual(started.model, { id: "claude-opus-5-6" });
    assert.deepEqual(started.reasoning, { effort: "high" });
  } finally {
    cleanupDir(dir);
  }
});

// ── 4：旧谱系续修端到端（model 键序无关） ───────────────────────────────────

test("b158a 续修 e2e：run.started.model 与当前 model 值同键序不同 → 照常续修", async () => {
  const repo = makeRepo();
  const runId = "run_parent_ko";
  const wt = join(repo, ".wao-worktrees", runId);
  git(`worktree add -b wao/${runId} "${wt}"`, repo);
  const base = git("rev-parse HEAD", repo);
  writeFileSync(join(wt, "keep.txt"), "keep-changed\n", "utf8");
  git("add -A", wt);
  git('-c user.name="WAO Delivery" -c user.email="wao-delivery@local" commit -m "wao-delivery: ' + runId + '"', wt);
  const deliveryCommit = git("rev-parse HEAD", wt);
  const dir = mkdtempSync(join(tmpdir(), "wao-b158a-rc-"));
  const registryPath = join(dir, "agents.json");
  try {
    // 父转录：run.started.model = {id, providerID:null}；生效 model 来自车道表
    // {id}——providerID null ≡ 缺键。旧的整串 JSON.stringify 比较判漂移拒续；
    // 按字段比较（modelPolicyEqual）应当放行。
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: { opus: { cwd: repo } },
    }), "utf8");
    mkdirSync(dir, { recursive: true });
    const lines = [
      ev({ type: "run.background_submitted", runId, agentId: "opus", background: true, cwd: repo, deliveryRequested: true, ts: "2026-11-27T00:00:00.000Z", seq: 1 }),
      ev({ type: "run.state_change", runId, agentId: "opus", from: null, to: "pending", reason: "background_spawned", ts: "2026-11-27T00:00:00.001Z", seq: 2 }),
      ev({
        type: "run.started", runId, agentId: "opus", backend: "claude-code", cwd: repo,
        worktreePath: wt, worktreeBranch: `wao/${runId}`,
        model: { id: "claude-opus-5-6", providerID: null },
        reasoning: { effort: "high" },
        delivery: { mode: "git_commit_v1", baseCommit: base, allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
        providerKey: null,
        ts: "2026-11-27T00:00:00.002Z", seq: 3,
      }),
      ev({ type: "run.session_reuse", runId, agentId: "opus", mode: "run_lineage", turn: "first", rootRunId: runId, ts: "2026-11-27T00:00:00.003Z", seq: 4 }),
      ev({ type: "session.created", runId, agentId: "opus", backend: "claude-code", backendSessionId: "provider-session-1", serveUrl: null, ts: "2026-11-27T00:00:00.004Z", seq: 5 }),
      ev({ type: "run.delivery_created", runId, agentId: "opus", deliveryCommit, delivery: { schemaVersion: 1, kind: "git_commit", runId, baseCommit: base, deliveryCommit, branch: `wao/${runId}`, worktreePath: wt, allowedPaths: ["keep.txt"], changedFiles: ["keep.txt"], verification: { commands: ["node --test"] }, acceptance: { status: "pending", reviewerType: "lead_agent" }, integration: { status: "pending", targetCommit: null } }, ts: "2026-11-27T00:00:00.005Z", seq: 6 }),
      ev({ type: "prompt.sent", runId, agentId: "opus", prompt: "first turn", ts: "2026-11-27T00:00:00.006Z", seq: 7 }),
      ev({ type: "run.state_change", runId, agentId: "opus", from: "pending", to: "completed", reason: "done", ts: "2026-11-27T00:00:00.007Z", seq: 8 }),
    ];
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(join(dir, "runs", `${runId}.jsonl`), lines.join(""), "utf8");

    const calls = [];
    const fakeSpawn = (cmd, args, opts) => {
      const call = { cmd, args, opts, stdinText: null };
      calls.push(call);
      return {
        unref() {},
        stdin: { once() {}, end(text, cb) { call.stdinText = String(text ?? ""); cb?.(); } },
      };
    };
    const r = await continueRun({
      parentRunId: runId, prompt: "continue it",
      delivery: { mode: "git_commit_v1", allowedPaths: ["keep.txt"], verificationCommands: ["node --test"] },
      runDir: join(dir, "runs"), registryPath,
      registry: handleAt(registryPath, LANES),
      authorizedWorkspaceRoot: repo, leadSession: "lead-1",
      backendFor: () => ({ supportsSessionReuse: true }),
      spawnFn: fakeSpawn,
    });
    assert.equal(r.accepted, true, `续修应被受理（实际拒绝：${r.rejectionReason}）`);
    assert.equal(calls.length, 1, "子 runner 恰 fork 一次");
  } finally {
    cleanupDir(dir);
    cleanupDir(repo);
  }
});

// ── 5：RunManager.resume 的四轴复核 ────────────────────────────────────────

function writePlainTranscript(dir, runId, agentId, startedModel) {
  const lines = [
    ev({
      type: "run.started", runId, agentId, backend: "claude-code", cwd: dir,
      ...(startedModel ? { model: startedModel } : {}),
      reasoning: { effort: "high" },
      ts: "2026-11-27T00:00:00.000Z", seq: 1,
    }),
    ev({ type: "session.created", runId, agentId, backend: "claude-code", backendSessionId: "s_old", ts: "2026-11-27T00:00:00.200Z", seq: 2 }),
    ev({ type: "prompt.sent", runId, agentId, prompt: "do it", ts: "2026-11-27T00:00:00.300Z", seq: 3 }),
    ev({ type: "run.state_change", runId, agentId, from: "pending", to: "submitted", reason: "spawned", ts: "2026-11-27T00:00:00.400Z", seq: 4 }),
  ];
  mkdirSync(join(dir, "runs"), { recursive: true });
  writeFileSync(join(dir, "runs", `${runId}.jsonl`), lines.join(""), "utf8");
}

function makeResumeManager(dir, registryPath) {
  const fakeBackend = {
    supportsRoleContract: true, sessionOutlivesProcess: false, replayByRespawn: true,
    validateAgentPolicy() {},
    async spawn() {
      return {
        backend: "claude-code", backendSessionId: "s9", messageId: "m1", admittedSeq: 9,
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
        isAlive: () => false,
      };
    },
    defaultBinary() { return "claude"; }, credentialEnvNames: () => [],
  };
  return new RunManager({
    config: { registry: registryPath, runDir: join(dir, "runs"), defaultIsolation: "none" },
    // 注入缝必须把本次请求的车道表继续传下去。TD-482：调用方显式传的 lanesDoc
    //（如 LANES_SWITCHED）不得被覆盖；缺省才落夹具表 LANES——绝不静默回退读
    // 真实 config/lanes.json。
    readRegistry: async (p, lanesDoc) => (await import("../../src/registry.js")).readRegistry(p, lanesDoc ?? LANES),
    transcriptDir: join(dir, "runs"), backendFor: () => fakeBackend, userEnvReader: async () => ({}),
  });
}

test("b158a resume：生效四轴与 run.started 不一致（backend 换了）→ 具名拒绝 resume_refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b158a-rs1-"));
  const registryPath = join(dir, "agents.json");
  try {
    // run.started 记 claude-code；车道表（生效）已换 codex。
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { opus: { cwd: dir } } }), "utf8");
    writePlainTranscript(dir, "run_resume_drift", "opus", { id: "claude-opus-5-6" });
    const manager = makeResumeManager(dir, registryPath);
    await assert.rejects(
      () => manager.resume("run_resume_drift", {
        runDir: join(dir, "runs"), registry: registryPath,
        registryHandle: registryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), LANES_SWITCHED),
      }),
      (e) => String(e.message).includes("resume_refused") && String(e.message).includes("worker_configuration_changed"),
    );
  } finally {
    cleanupDir(dir);
  }
});

test("b158a resume：生效四轴与 run.started 一致（私有去四轴）→ 照常恢复", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b158a-rs2-"));
  const registryPath = join(dir, "agents.json");
  try {
    // 私有条目只有本机接线；生效四轴来自车道表，与 run.started 记录一致。
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { opus: { cwd: dir } } }), "utf8");
    writePlainTranscript(dir, "run_resume_ok", "opus", { id: "claude-opus-5-6" });
    const manager = makeResumeManager(dir, registryPath);
    const resumed = await manager.resume("run_resume_ok", {
      runDir: join(dir, "runs"), registry: registryPath,
      registryHandle: registryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), LANES),
    });
    assert.ok(resumed, "一致时恢复照常");
  } finally {
    cleanupDir(dir);
  }
});

test("160 resume：自包含条目（不在车道表的自定义 id）照常恢复（entries 自带四轴）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b158a-rs3-"));
  const registryPath = join(dir, "agents.json");
  try {
    // 第 160 批：冲突只在"agents 键与车道 id 撞名"。自定义 id 的条目自包含，
    // 永不与车道表合并——它的四轴就是生效值。
    writeFileSync(registryPath, JSON.stringify({
      agents: { solo_probe: { backend: "claude-code", cwd: dir, model: { id: "claude-opus-5-6" }, reasoning: { effort: "high" } } },
    }), "utf8");
    writePlainTranscript(dir, "run_resume_plain", "solo_probe", { id: "claude-opus-5-6" });
    const manager = makeResumeManager(dir, registryPath);
    const resumed = await manager.resume("run_resume_plain", { runDir: join(dir, "runs"), registry: registryPath });
    assert.ok(resumed, "自包含条目的四轴照常生效");
  } finally {
    cleanupDir(dir);
  }
});

// ── 第 160 批：spawn 层一致性（假 backend 截取最终 spawn 的 binary/args/env 键名） ──
//
// 证明 CLI 派发、MCP 派发、会审席位、续修、恢复、认证矩阵读到的是**同一份
// 生效条目**：临时注册表只写本机差异（laneOverrides），四轴与默认接线来自注入的车道
// 表。env 值在内存里比较（两个不同取值→逐值判等），断言失败只报键名与成败。

const SPAWN_LANE = {
  id: "opus",
  backend: "claude-code",
  model: { id: "claude-opus-5-6" },
  reasoning: { effort: "high" },
  wiring: { args: ["--dangerously-skip-permissions"], env: { WAO_LANE_ENV: "from-lane-table" } },
  certification: { profile: "delta" },
  aliases: {},
};
const SPAWN_LANES = lanesDocOf([SPAWN_LANE]);

function makeSpawnProbe() {
  const seen = [];
  const backend = {
    supportsRoleContract: true,
    sessionOutlivesProcess: false,
    replayByRespawn: true,
    supportsSessionReuse: true,
    validateAgentPolicy() {},
    defaultBinary() { return "claude"; },
    credentialEnvNames: () => [],
    async spawn(agent) {
      // 最终 spawn 的输入：binary/args/env 键名（值不打印）。
      seen.push({
        backend: agent.backend,
        modelId: agent.model?.id ?? null,
        effort: agent.reasoning?.effort ?? null,
        binary: agent.binary ?? null,
        args: [...(agent.args ?? [])],
        envKeys: Object.keys(agent.env ?? {}).sort(),
        envValuesEqual: {
          WAO_LANE_ENV_from_lane_table: agent.env?.WAO_LANE_ENV === "from-lane-table",
          WAO_LANE_ENV_from_override: agent.env?.WAO_LANE_ENV === "from-machine-override",
        },
      });
      return {
        backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 1,
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return { backend, seen };
}

function writeSpawnRegistry(dir, overrides) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ laneOverrides: overrides, agents: {} }), "utf8");
  return registryPath;
}

test("160 spawn 层：CLI 前台 / 恢复 读到同一份生效条目（binary/args/env 键名一致）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-160-spawn-"));
  try {
    const runDir = join(dir, "runs");
    const registryPath = writeSpawnRegistry(dir, { opus: { cwd: dir, binary: "C:/z/claude.js" } });
    const fake = makeSpawnProbe();
    const config = {
      registry: registryPath, runDir,
      loadLanesConfigFn: () => SPAWN_LANES,
      backendFor: () => fake.backend,
      resolveTargetCwd: () => dir,
    };
    // CLI 前台派发（RunManager.start 是 CLI/MCP/runner 的共享 spawn 权威）。
    await runCommand(["opus", "--prompt", "t", "--cwd", dir], config);
    assert.equal(fake.seen.length, 1, "CLI 派发进入 spawn 一次");
    const first = fake.seen[0];
    assert.equal(first.backend, "claude-code");
    assert.equal(first.modelId, "claude-opus-5-6");
    assert.equal(first.binary, "C:/z/claude.js", "binary 来自本机覆盖（机器相关）");
    assert.deepEqual(first.args, ["--dangerously-skip-permissions"], "args 来自车道表默认接线");
    assert.deepEqual(first.envKeys, ["WAO_LANE_ENV"], "env 键名=车道表默认接线");
    assert.equal(first.envValuesEqual.WAO_LANE_ENV_from_lane_table, true, "env 值来自车道表（逐个值判等，不打印值）");

    // RunManager.resume（恢复）走同一份合成条目。
    const runId = "run_160_resume_spawn";
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, `${runId}.jsonl`), [
      ev({ type: "run.started", runId, agentId: "opus", backend: "claude-code", cwd: dir, model: { id: "claude-opus-5-6" }, reasoning: { effort: "high" }, ts: "2026-11-29T00:00:00.000Z", seq: 1 }),
      ev({ type: "session.created", runId, agentId: "opus", backend: "claude-code", backendSessionId: "s_old", ts: "2026-11-29T00:00:00.100Z", seq: 2 }),
      ev({ type: "prompt.sent", runId, agentId: "opus", prompt: "t", ts: "2026-11-29T00:00:00.200Z", seq: 3 }),
      ev({ type: "run.state_change", runId, agentId: "opus", from: null, to: "running", reason: "bg", ts: "2026-11-29T00:00:00.300Z", seq: 4 }),
    ].join(""), "utf8");
    const manager = new RunManager({
      config: { registry: registryPath, runDir, defaultIsolation: "none" },
      // TD-482：夹具读夹具表，不回退真实 config/lanes.json（本用例显式传句柄，
      // 此桩只是兜底不静默接真实表）。
      readRegistry: async (p, lanesDoc) => readRegistry(p, lanesDoc ?? SPAWN_LANES),
      transcriptDir: runDir,
      backendFor: () => fake.backend,
      userEnvReader: async () => ({}),
    });
    const resumed = await manager.resume(runId, {
      runDir, registry: registryPath,
      registryHandle: registryFromDoc(JSON.parse(readFileSync(registryPath, "utf8")), SPAWN_LANES),
    });
    await resumed.waitForCompletion({ waitTimeout: 3000 });
    assert.equal(fake.seen.length, 2, "恢复也进入 spawn");
    assert.deepEqual(
      { backend: fake.seen[1].backend, modelId: fake.seen[1].modelId, args: fake.seen[1].args, envKeys: fake.seen[1].envKeys, binary: fake.seen[1].binary },
      { backend: "claude-code", modelId: "claude-opus-5-6", args: ["--dangerously-skip-permissions"], envKeys: ["WAO_LANE_ENV"], binary: "C:/z/claude.js" },
      "恢复读到同一份生效条目（binary/args/env 键名一致）",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("160 spawn 层：后台派发 / 续修 / 会审 / 认证矩阵 交出的都是同一张车道表（哈希一致）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-160-spawn2-"));
  const expectedSha = `sha256:${SPAWN_LANES.sha256}`;
  try {
    const repo = makeRepo();
    const runDir = join(dir, "runs");
    const registryPath = writeSpawnRegistry(dir, { opus: { cwd: repo, binary: "C:/z/claude.js" } });
    // 1) 后台派发：runner argv 里的 --lanes-merge 哈希 = 本安装车道表。
    const calls = [];
    const fakeSpawn = (cmd, args) => { calls.push({ cmd, args }); return { unref() {} }; };
    const dispatched = await dispatchRun({
      agentId: "opus", prompt: "t", registryPath, runDir, runId: "run_160_dispatch",
      cwd: repo, registry: handleAt(registryPath, SPAWN_LANES), spawnFn: fakeSpawn, skipCredentialCheck: true,
    });
    assert.equal(dispatched.accepted, true);
    const specIdx = calls[0].args.indexOf("--lanes-merge");
    assert.ok(specIdx >= 0, "runner 收到 --lanes-merge");
    assert.equal(calls[0].args[specIdx + 1], expectedSha, "后台派发与本次请求同一张表（哈希相同）");
    // 2) 会审席位：服务的注册表读取与入口共用同一张表。
    let consultInput = null;
    await runConsult({
      briefText: "## Q1\n",
      seats: [{ agentId: "opus" }],
      registryPath, runDir, consultsDir: join(dir, "consults"), cwd: repo,
      budgetMs: 0, budgetFloorMs: 0, pollIntervalMs: 1,
      // 第 266 批：会审只收入口的读取结果（句柄 + 车道事实）——下面用席位实际收到
      // 的句柄核对。
      registryAttempt: {
        registry: handleAt(registryPath, SPAWN_LANES),
        error: null,
        laneFacts: handleAt(registryPath, SPAWN_LANES),
      },
      dispatchFn: async (input) => {
        consultInput = input;
        return { accepted: true, runId: "run_consult_fake", agentId: input.agentId, state: "pending" };
      },
      readTranscriptFn: async () => [],
      writeFileFn: async () => {},
      mkdirFn: async () => {},
      readdirFn: async () => [],
      renameFn: async () => {},
      rmFn: async () => {},
      sleepFn: async () => {},
      idFn: () => "consult_160",
    });
    assert.ok(consultInput, "会审席位扇出经共享服务");
    assert.equal(`sha256:${consultInput.registry.lanesDoc.sha256}`, expectedSha, "会审席位与入口同一张表");
    {
      // 用席位**实际收到**的句柄核对最终条目（不从固定夹具重读，避免与被测对象脱钩）。
      const agent = consultInput.registry.getAgent("opus");
      assert.equal(agent.binary, "C:/z/claude.js", "会审最终条目收到本机 binary");
      assert.deepEqual([...agent.args], [...SPAWN_LANE.wiring.args], "会审最终条目收到车道表 args");
      assert.equal(agent.env?.WAO_LANE_ENV, "from-lane-table", "会审最终条目收到车道表 env（内存判等）");
    }
    // 3) 续修：子 runner argv 的 --lanes-merge 哈希相同。
    const continueCalls = [];
    const runId = "run_160_continue_parent";
    mkdirSync(join(dir, "runs"), { recursive: true });
    writeFileSync(join(dir, "runs", `${runId}.jsonl`), [
      ev({ type: "run.started", runId, agentId: "opus", backend: "claude-code", cwd: repo, worktreePath: join(repo, ".wao-worktrees", runId), worktreeBranch: `wao/${runId}`, model: { id: "claude-opus-5-6" }, reasoning: { effort: "high" }, delivery: { mode: "git_commit_v1", baseCommit: git("rev-parse HEAD", repo), allowedPaths: ["README.md"], verificationCommands: ["node --test"] }, ts: "2026-11-29T00:00:00.000Z", seq: 1 }),
      ev({ type: "run.session_reuse", runId, agentId: "opus", mode: "run_lineage", turn: "first", rootRunId: runId, ts: "2026-11-29T00:00:00.100Z", seq: 2 }),
      ev({ type: "session.created", runId, agentId: "opus", backend: "claude-code", backendSessionId: "s1", serveUrl: null, ts: "2026-11-29T00:00:00.200Z", seq: 3 }),
      ev({ type: "run.state_change", runId, agentId: "opus", from: null, to: "completed", reason: "done", ts: "2026-11-29T00:00:00.300Z", seq: 4 }),
    ].join(""), "utf8");
    // 建出真实工作树（续修要求工作树在场；不能靠拒绝原因蒙混过关）。
    const worktreePath = join(repo, ".wao-worktrees", runId);
    execSync(`git worktree add -b wao/${runId} "${worktreePath}" HEAD`, { cwd: repo, stdio: "ignore" });
    const continued = await continueRun({
      parentRunId: runId, prompt: "continue", delivery: { mode: "git_commit_v1", allowedPaths: ["README.md"], verificationCommands: ["node --test"] },
      runDir: join(dir, "runs"), registryPath, authorizedWorkspaceRoot: repo,
      registry: handleAt(registryPath, SPAWN_LANES),
      spawnFn: (cmd, args) => { continueCalls.push({ cmd, args }); return { unref() {}, stdin: { once() {}, end(t, cb) { cb?.(); } } }; },
      backendFor: () => ({ supportsSessionReuse: true }),
      skipCredentialCheck: true,
    });
    // 第 160 批会审项：续修必须真的受理（夹具建出真实工作树），并钉住"最终调用
    // 后端"收到的接线值——不是只看传参。
    assert.equal(continued.accepted, true, "真实工作树下续修必须受理（reason=" + String(continued.rejectionReason) + "）");
    const spec = continueCalls[0].args.indexOf("--lanes-merge");
    assert.equal(continueCalls[0].args[spec + 1], expectedSha, "续修子 runner 与同一张表（哈希相同）");
    // 回放子 runner：fake backend 捕获最终 spawn 的 binary/args/env（值在内存比较）。
    {
      const probe = makeSpawnProbe();
      const stdoutChunks = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => { stdoutChunks.push(String(chunk)); return true; };
      try {
        await runMain(continueCalls[0].args.slice(1), {
          stdin: Readable.from(["continue"]),
          stdout: { write: (chunk) => { stdoutChunks.push(String(chunk)); return true; } },
          backendFor: () => probe.backend,
          loadLanesConfigFn: () => SPAWN_LANES,
        });
      } finally {
        process.stdout.write = originalWrite;
      }
      assert.equal(probe.seen.length, 1, "子 runner 启动且只启动一次后端");
      assert.equal(probe.seen[0].backend, "claude-code");
      assert.equal(probe.seen[0].binary, "C:/z/claude.js", "最终 backend 收到本机覆盖的 binary");
      assert.deepEqual(probe.seen[0].args, [...SPAWN_LANE.wiring.args], "最终 backend 收到车道表 args");
      assert.equal(probe.seen[0].envValuesEqual.WAO_LANE_ENV_from_lane_table, true,
        "最终 backend 收到车道表 env（值在内存判等，不打印）");
    }
    // 4) 认证矩阵：行身份取生效条目（同一份合成结果）。
    const handle = await readRegistry(registryPath, SPAWN_LANES);
    const [row] = buildCertificationMatrix({ registry: handle, onlyAgent: "opus" });
    assert.equal(row.backend, "claude-code");
    assert.equal(row.modelId, "claude-opus-5-6");
    assert.equal(row.profile, "delta", "档位来自车道表");
    assert.deepEqual(row.drills, ["sentinel", "scorecard", "containmentEvidence"], "delta 默认集（claude-code 无写沙箱声明）");
    {
      const agent = handle.getAgent("opus");
      assert.equal(agent.binary, "C:/z/claude.js", "认证矩阵同源的生效条目 binary");
      assert.deepEqual([...agent.args], [...SPAWN_LANE.wiring.args], "认证矩阵同源的生效条目 args");
      assert.equal(agent.env?.WAO_LANE_ENV, "from-lane-table", "认证矩阵同源的生效条目 env（内存判等）");
    }
    rmSync(repo, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── TD-482：夹具表权威——合成句柄只认显式传入的夹具车道表 ─────────────────────

test("TD-482: 句柄合成只认显式夹具表（模型值取夹具，与真实 config/lanes.json 无关）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b158a-td482-"));
  const registryPath = join(dir, "agents.json");
  try {
    writeFileSync(registryPath, JSON.stringify({ laneOverrides: { opus: { cwd: dir } } }), "utf8");
    // 夹具模型 id 是本测试独有的字符串：若实现仍静默读真实 config/lanes.json，
    // 生效四轴就不会是这个值（TD-482 的欠条就是"改夹具型号不再连累测试字面量"）。
    const fixtureModel = "fixture-only-td482-model";
    const handle = handleAt(registryPath, lanesDocOf([
      { id: "opus", backend: "claude-code", model: { id: fixtureModel }, reasoning: { effort: "high" }, aliases: {} },
    ]));
    assert.equal(handle.getAgent("opus").model.id, fixtureModel, "生效四轴来自显式夹具表");
  } finally {
    cleanupDir(dir);
  }
});