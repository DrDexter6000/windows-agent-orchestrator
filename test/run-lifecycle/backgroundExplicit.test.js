// test/run-lifecycle/backgroundExplicit.test.js
//
// 0045 W2b：显式车道+角色派发的后台穿线。
//   BG-1 dispatchRun 把 --lane/--role 放进 runner argv（spawnFn 注入捕获）。
//   BG-2 runBackground 侧经 dispatchResolution 重解析：explicit 生效（角色库帽 +
//      注记落 run.started）；失败=具名 fail-closed（run.error + failed 终态，
//      不留 pending、不 spawn）。
//   BG-3 无 lane/role 的后台派发字节不变（argv 无新旗标）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
// 第 344 批续修：角色钉的 sha 与写入端同一来源（loadRoleContract 展开后的正文）。
import { loadRoleContract, roleContractSha256 } from "../../src/application/roleContract.js";
import { registryFromDoc } from "../../src/registry.js";

// 第 266 批：dispatchRun 收**入口合成的注册表句柄**（服务不再读盘）。测试入口=本
// 包装器：把盘上路径用同一个合成器换成句柄（车道表取本安装表，与改前缺省读法同一份）。
const dispatchRunWithHandle = (service, input) => service(
  input.registryPath && !input.registry
    ? { ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) }
    : input,
);

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const sha = (s) => createHash("sha256").update(s, "utf8").digest("hex");
// 在库车道表 opus 的接线轴：注册表夹具照它写，不写当前型号字面值（升级型号时跟着走）。
const OPUS_LANE = loadLanesConfig().lanes.find((l) => l.id === "opus");

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name T", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "pipe" });
  execSync("git commit -m i", { cwd: dir, stdio: "pipe" });
}
function cleanupDir(dir) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

test("BG-1: dispatchRun 把 --lane/--role 穿进 runner argv（--model 对先例）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-bg1-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      auditor_claude: { backend: "claude-code", model: { id: "claude-opus-5-5" }, reasoning: { effort: "xhigh" }, cwd: dir },
    } }), "utf8");
    const { dispatchRun } = await import("../../src/application/runDispatch.js");
    let captured = null;
    const fakeSpawn = (...spawnArgs) => {
      captured = spawnArgs;
      return { pid: 4321, unref() {}, on() {} };
    };
    await dispatchRunWithHandle(dispatchRun, {
      agentId: "auditor_claude", prompt: "t",
      registryPath, runDir: join(dir, "runs"), runId: "run_0045_bg1",
      resolvedLane: "claude-opus", resolvedRole: "tester",
      spawnFn: fakeSpawn, runnerPath: join(dir, "fake-runner.mjs"),
    });
    assert.ok(captured, "spawn 被调用（注入捕获）");
    const argv = captured[1];
    const flat = Array.isArray(argv) ? argv : [];
    const laneIdx = flat.indexOf("--lane");
    const roleIdx = flat.indexOf("--role");
    assert.ok(laneIdx >= 0 && flat[laneIdx + 1] === "claude-opus", "--lane 对在场");
    assert.ok(roleIdx >= 0 && flat[roleIdx + 1] === "tester", "--role 对在场");
  } finally { cleanupDir(dir); }
});

test("BG-3: 无 lane/role 的 dispatchRun argv 无新旗标（字节兼容）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-bg3-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({ agents: {
      auditor_claude: { backend: "claude-code", model: { id: "claude-opus-5-5" }, cwd: dir },
    } }), "utf8");
    const { dispatchRun } = await import("../../src/application/runDispatch.js");
    let captured = null;
    await dispatchRunWithHandle(dispatchRun, {
      agentId: "auditor_claude", prompt: "t",
      registryPath, runDir: join(dir, "runs"), runId: "run_0045_bg3",
      spawnFn: (...a) => { captured = a; return { pid: 1, unref() {}, on() {} }; },
      runnerPath: join(dir, "fake-runner.mjs"),
    });
    const flat = captured[1];
    assert.ok(!flat.includes("--lane") && !flat.includes("--role"), "无新旗标（字节兼容）");
  } finally { cleanupDir(dir); }
});

test("BG-4（0114）：别名后台派发同样带 lane/role 执行，run.started 仍记 resolvedFrom=alias", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-bg4-"));
  const researcherMd = readFileSync(join(REPO_ROOT, "config", "roles", "researcher.md"), "utf8");
  try {
    makeGitRepo(dir);
    const runDir = join(dir, "runs");
    const registry = { agents: {
      "opus": { backend: OPUS_LANE.backend, model: OPUS_LANE.model, reasoning: OPUS_LANE.reasoning, cwd: dir },
    } };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    const { runBackground } = await import("../../src/backgroundRunner.js");
    let spawnHappened = false;
    const result = await runBackground({
      agentId: "opus", prompt: "t", runDir, runId: "run_0045_bg4",
      registry, lane: "opus", role: "researcher", resolvedFrom: "alias",
      backendFor: () => ({
        supportsRoleContract: true, sessionOutlivesProcess: false,
        async spawn() {
          spawnHappened = true;
          return {
            backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
            async *events() { yield { kind: "done", reason: "completed" }; },
            abort: async () => {},
          };
        },
        defaultBinary() { return "node"; }, credentialEnvNames: () => [], validateAgentPolicy() {},
      }),
    });
    assert.equal(result.completed, true, String(result.error ?? ""));
    assert.equal(spawnHappened, true, "别名后台派发真实 spawn（角色/车道都在场）");
    const started = (() => {
      for (const line of readFileSync(join(runDir, "run_0045_bg4.jsonl"), "utf8").split("\n")) {
        try { const o = JSON.parse(line); if (o.type === "run.started") return o; } catch { /* skip */ }
      }
      return null;
    })();
    assert.equal(started.resolvedFrom, "alias", "身份来源仍是 alias（不退化成 explicit）");
    assert.equal(started.laneId, "opus");
    assert.equal(started.roleId, "researcher");
    assert.equal(started.sessionReuseDecision, undefined, "alias 没有 fresh 注记");
    assert.equal(started.rolePin.systemPrompt, "config/roles/researcher.md");
    assert.equal(started.rolePin.sha256, roleContractSha256(loadRoleContract("config/roles/researcher.md")), "钉住 sha=加载器展开后正文的指纹（运行时算出）");
  } finally {
    cleanupDir(dir);
  }
});

test("BG-2: runBackground 重解析 explicit——角色库帽生效+注记落档；解析失败=具名 fail-closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-bg2-"));
  // TD-314：只读地用角色库真实角色 researcher（解析层固定从 config/roles/<id>.md
  // 取帽），不再往真实角色库写临时角色——那会与并发跑的 dispatchResolution 的
  // 角色库清单断言冲突。期望的 sha 在运行时从真实文件内容算出。
  const researcherMd = readFileSync(join(REPO_ROOT, "config", "roles", "researcher.md"), "utf8");
  try {
    makeGitRepo(dir);
    const runDir = join(dir, "runs");
    // W4d：注册表键=车道键——explicit 解析直取接线条目。0046 步②：claude-opus→opus。
    const registry = { agents: {
      "opus": { backend: OPUS_LANE.backend, model: OPUS_LANE.model, reasoning: OPUS_LANE.reasoning, cwd: dir },
    } };
    const { mkdirSync } = await import("node:fs");
    mkdirSync(runDir, { recursive: true });
    const { runBackground } = await import("../../src/backgroundRunner.js");
    let spawnHappened = false;
    const result = await runBackground({
      agentId: "opus", prompt: "t", runDir, runId: "run_0045_bg2_ok",
      registry, lane: "opus", role: "researcher",
      backendFor: () => ({
        supportsRoleContract: true, sessionOutlivesProcess: false,
        async spawn() {
          spawnHappened = true;
          return {
            backend: "claude-code", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
            async *events() { yield { kind: "done", reason: "completed" }; },
            abort: async () => {},
          };
        },
        defaultBinary() { return "node"; }, credentialEnvNames: () => [], validateAgentPolicy() {},
      }),
    });
    assert.ok(spawnHappened, "explicit 后台派发真实 spawn");
    const started = (() => {
      for (const line of readFileSync(join(runDir, "run_0045_bg2_ok.jsonl"), "utf8").split("\n")) {
        try { const o = JSON.parse(line); if (o.type === "run.started") return o; } catch { /* skip */ }
      }
      return null;
    })();
    assert.equal(started.resolvedFrom, "explicit");
    assert.equal(started.roleId, "researcher");
    assert.equal(started.rolePin.systemPrompt, "config/roles/researcher.md", "角色库帽经钉住机制生效");
    assert.equal(started.rolePin.sha256, roleContractSha256(loadRoleContract("config/roles/researcher.md")), "钉住 sha=加载器展开后正文的指纹（运行时算出）");
    assert.notEqual(roleContractSha256(loadRoleContract("config/roles/researcher.md")), sha(researcherMd), "展开后 sha ≠ 原始文件字节 sha（researcher.md 带占位行）");

    // 解析失败（未知 lane）：具名 fail-closed——run.error + failed 终态，零 spawn。
    // 忠实预写 dispatchRun 的管道事实（background_submitted + pending），真后台
    // 流里这两条先于 runner 存在，fail-closed 的 pending→failed 依赖它。
    const { JsonlTranscript, STATE_CHANGE_REASON: SCR } = await import("../../src/transcript.js");
    const pre = new JsonlTranscript(join(runDir, "run_0045_bg2_bad.jsonl"), { runId: "run_0045_bg2_bad", agentId: "auditor_claude" });
    await pre.append("run.background_submitted", { background: true });
    await pre.transitionState(null, "pending", SCR.background_spawned);
    let failSpawnHappened = false;
    const failResult = await runBackground({
      agentId: "claude-opus", prompt: "t", runDir, runId: "run_0045_bg2_bad",
      registry, lane: "no-such-lane", role: "researcher",
      backendFor: () => ({
        supportsRoleContract: true, sessionOutlivesProcess: false,
        async spawn() { failSpawnHappened = true; return null; },
        defaultBinary() { return "node"; }, credentialEnvNames: () => [], validateAgentPolicy() {},
      }),
    });
    assert.equal(failResult.failed, true, "返回 failed 结果");
    assert.match(failResult.error, /unknown_lane/, "具名闭集码");
    assert.equal(failSpawnHappened, false, "零 spawn");
    const badLines = readFileSync(join(runDir, "run_0045_bg2_bad.jsonl"), "utf8").split("\n")
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    assert.ok(badLines.some((o) => o.type === "run.error" && o.phase === "dispatch_resolution"), "run.error 落档");
    assert.ok(badLines.some((o) => o.type === "run.state_change" && o.to === "failed" && o.reason === "dispatch_resolution_failed"),
      "failed 终态 + 闭集原因");
  } finally {
    cleanupDir(dir);
  }
});
