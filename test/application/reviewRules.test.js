// test/application/reviewRules.test.js
//
// 第 344 批：审查口径与采纳提醒的唯一一份（src/application/roleContract.js 的审查规则段）。
//   · 两段原文逐字钉（测试独立钉一份，不引用源码常量）；
//   · 占位行展开（{{REVIEW_FINDING_RULES}} → 口径原文；没有占位行逐字节不变）；
//   · 单人审计（角色=auditor 的运行）结果出口的采纳提醒——纯判定 + 两个共享服务
//     （collectRunMessages / runAwaitResult）随结果带出：auditor 带、coder 不带。
// 第 344 批续修：出口行为测试——按出口断言提醒在场/缺席（collect 四出口、runs wait
// 单目标/多目标×文本/JSON、非收口终态、MCP run_collect / run_await_result），以及
// 等价路径判定（./ 前缀、反斜杠、绝对路径命中；别的目录同名文件不命中）。
// 全部真实文件面 mkdtemp/tmpdir + 假等待（零真实等待、零派发、零真实模型）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import {
  REVIEW_FINDING_RULES,
  REVIEW_ADOPTION_ADVISORY,
  REVIEW_FINDING_RULES_PLACEHOLDER,
  expandReviewFindingRules,
  reviewAdoptionAdvisoryForEvents,
} from "../../src/application/roleContract.js";
import { loadRoleContract } from "../../src/application/roleContract.js";
import { collectRunMessages } from "../../src/application/runCollect.js";
import { runAwaitResult } from "../../src/application/runAwaitResult.js";
import { runsCommand } from "../../src/commands/runs.js";
import { collectCommand } from "../../src/commands/observe.js";
import { createWaoMcpServer } from "../../src/mcp/server.js";

// Owner 给定的两段原文（一字不改）——测试里独立钉一份。
const RULES_TEXT = "以全局为重，每条意见标明级别：【阻塞】真实运行会出错，或碰正确性、数据安全、既定约定的红线；【建议修】值得改，但不挡合入；【边缘】极端时机或概率很小的情形，写明触发条件与可能性。总结论只因【阻塞】项判不通过；只有【建议修】与【边缘】时，判附意见通过。一次列全：这一轮能找到的问题按级别排好一起给，并说明没查、没跑的部分。每条【阻塞】与【建议修】写一句修复方向：改哪里、怎么改、为什么（不写代码）；已知坑和不推荐的做法一并写明（没有就不写）；根子在结构上时点明，并给结构层面的改法，不只堵症状。";
const ADOPT_TEXT = "请 Lead 采纳意见时结合项目的实际状态和进度，考虑投入产出比，独立思考、客观判断，不要刻意迎合，也不要刻意否认会审和审计的意见。";

test("R344-1: 两段原文与 Owner 原文逐字一致（唯一一份）", () => {
  assert.equal(REVIEW_FINDING_RULES, RULES_TEXT);
  assert.equal(REVIEW_ADOPTION_ADVISORY, ADOPT_TEXT);
});

test("R344-2: 占位行展开成口径原文；没有占位行逐字节不变；出现几次换几次", () => {
  assert.equal(expandReviewFindingRules(`前文\n- ${REVIEW_FINDING_RULES_PLACEHOLDER}\n后文`), `前文\n- ${RULES_TEXT}\n后文`);
  assert.equal(expandReviewFindingRules("没有占位行的角色合同"), "没有占位行的角色合同");
  assert.equal(expandReviewFindingRules(`${REVIEW_FINDING_RULES_PLACEHOLDER}${REVIEW_FINDING_RULES_PLACEHOLDER}`), RULES_TEXT + RULES_TEXT);
  assert.equal(expandReviewFindingRules(""), "");
});

test("R344-3: loadRoleContract 对带占位行的角色展开、不带的角色原样返回", () => {
  for (const name of ["auditor.md", "researcher.md"]) {
    const loaded = loadRoleContract(`config/roles/${name}`);
    assert.ok(loaded.includes(RULES_TEXT), `${name} 加载正文带口径原文`);
    assert.ok(!loaded.includes(REVIEW_FINDING_RULES_PLACEHOLDER), `${name} 占位行已展开`);
  }
  for (const name of ["coder.md", "tester.md"]) {
    const loaded = loadRoleContract(`config/roles/${name}`);
    assert.ok(!loaded.includes(RULES_TEXT) && !loaded.includes(REVIEW_FINDING_RULES_PLACEHOLDER), `${name} 不带口径原文（另一回事的 PASS/FAIL 不动）`);
  }
});

// ===== 单人审计结果出口的采纳提醒（纯判定与等价路径）=====

const auditorStarted = { type: "run.started", runId: "run_a", seq: 1, roleId: "auditor", rolePin: { systemPrompt: "config/roles/auditor.md", sha256: "ab".repeat(32) } };
const coderStarted = { type: "run.started", runId: "run_c", seq: 1, roleId: "coder", rolePin: { systemPrompt: "config/roles/coder.md", sha256: "cd".repeat(32) } };

test("R344-4: auditor 角色（roleId 或 rolePin 路径）→ 采纳提醒；coder/无角色事实/转录缺席 → 不带", () => {
  assert.equal(reviewAdoptionAdvisoryForEvents([auditorStarted], "run_a"), ADOPT_TEXT, "roleId=auditor → 带");
  assert.equal(reviewAdoptionAdvisoryForEvents([{ type: "run.started", runId: "run_l", seq: 1, rolePin: { systemPrompt: "config/roles/auditor.md", sha256: "ab".repeat(32) } }], "run_l"), ADOPT_TEXT, "legacy 只有 rolePin 路径 → 带");
  assert.equal(reviewAdoptionAdvisoryForEvents([coderStarted], "run_c"), null, "coder → 不带");
  assert.equal(reviewAdoptionAdvisoryForEvents([{ type: "run.started", runId: "run_x", seq: 1 }], "run_x"), null, "无角色事实 → 不带");
  assert.equal(reviewAdoptionAdvisoryForEvents([], "run_a"), null, "空转录 → 不带");
  assert.equal(reviewAdoptionAdvisoryForEvents([auditorStarted], "run_other"), null, "绑到别的 runId → 不带");
  assert.equal(reviewAdoptionAdvisoryForEvents(undefined, "run_a"), null, "非数组 → 不带");
});

test("R344-EX6: 等价路径判定——./前缀、反斜杠、绝对路径都命中；别的目录同名文件不命中", () => {
  const eventsWithPin = (declared) => [{
    type: "run.started", runId: "run_pin", seq: 1,
    rolePin: { systemPrompt: declared, sha256: "ab".repeat(32) },
  }];
  const waoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
  assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin("./config/roles/auditor.md"), "run_pin"), ADOPT_TEXT, "./ 前缀命中");
  assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin(resolve(waoRoot, "config", "roles", "auditor.md")), "run_pin"), ADOPT_TEXT, "绝对路径命中");
  const abs = resolve(waoRoot, "config", "roles", "auditor.md");
  assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin(abs.split("\\").join("/")), "run_pin"), ADOPT_TEXT, "正斜杠绝对路径命中");
  // 反斜杠只在 Windows 上是分隔符，大小写不同也只在那里指同一个文件。
  if (process.platform === "win32") {
    assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin("config\\roles\\auditor.md"), "run_pin"), ADOPT_TEXT, "反斜杠写法命中");
    assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin(resolve(waoRoot, "config", "roles", ".", "auditor.md").replace("auditor.md", ".\\auditor.md")), "run_pin"), ADOPT_TEXT, "带 .\\ 的绝对路径命中");
    assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin(abs.toUpperCase()), "run_pin"), ADOPT_TEXT, "Windows 上大小写不同的绝对路径命中");
  }
  assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin("config/roles/researcher.md"), "run_pin"), null, "别的角色文件不命中");
  assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin("other/auditor.md"), "run_pin"), null, "别的目录同名文件不命中");
  assert.equal(reviewAdoptionAdvisoryForEvents(eventsWithPin("C:/elsewhere/auditor.md"), "run_pin"), null, "别处的绝对路径不命中");
  assert.equal(reviewAdoptionAdvisoryForEvents([{
    type: "run.started", runId: "run_pin", seq: 1, roleId: "auditor",
  }], "run_pin"), ADOPT_TEXT, "roleId 优先命中");
});

// ===== 共享服务随结果带出 =====

function jl(obj) { return JSON.stringify(obj) + "\n"; }

const FINAL_TEXT = "审计结论：PASS_WITH_NOTES——关键声明都有台账支撑。";

/** 一份完整终态转录：角色事实在 run.started 上（roleId / rolePin / cwd 可选）。 */
function seedRun(runDir, runId, { roleId, rolePinPath, cwd, finalText = FINAL_TEXT } = {}) {
  const lines = [
    jl({ type: "run.submitted", agentId: "auditor_x", ts: "2026-12-21T00:00:00.000Z", runId }),
    jl({ type: "session.created", backend: "process", backendSessionId: `proc_${runId}`, runId, agentId: "auditor_x" }),
    jl({
      type: "run.started", backend: "claude-code", ts: "2026-12-21T00:00:01.000Z", runId, agentId: "auditor_x",
      ...(cwd ? { cwd } : {}),
      ...(roleId ? { roleId } : {}),
      ...(rolePinPath ? { rolePin: { systemPrompt: rolePinPath, sha256: "ab".repeat(32) } } : {}),
    }),
    jl({ type: "run.state_change", to: "running", reason: "first_event", ts: "2026-12-21T00:00:02.000Z", runId, agentId: "auditor_x" }),
    jl({ type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: finalText }], ts: "2026-12-21T00:00:03.000Z", runId, agentId: "auditor_x" }),
    jl({ type: "run.completed", ts: "2026-12-21T00:01:00.000Z", runId, agentId: "auditor_x" }),
    jl({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-12-21T00:01:01.000Z", runId, agentId: "auditor_x" }),
  ];
  writeFileSync(join(runDir, `${runId}.jsonl`), lines.join(""), "utf8");
}

test("R344-5: collectRunMessages——auditor 角色的结果带 roleAdvisory，coder 角色不带", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-r344-collect-"));
  try {
    seedRun(runDir, "run_aud", { roleId: "auditor", rolePinPath: "config/roles/auditor.md" });
    seedRun(runDir, "run_cod", { roleId: "coder", rolePinPath: "config/roles/coder.md" });
    const auditor = await collectRunMessages({ runId: "run_aud", runDir, deferAppend: true, appendCollectedFn: async () => {} });
    assert.equal(auditor.roleAdvisory, ADOPT_TEXT, "auditor：结果带采纳提醒原文");
    const coder = await collectRunMessages({ runId: "run_cod", runDir, deferAppend: true, appendCollectedFn: async () => {} });
    assert.ok(!("roleAdvisory" in coder), "coder：结果不带提醒键");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("R344-6: runAwaitResult——auditor 角色终态快照带 roleAdvisory，coder 角色为 null", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-r344-await-"));
  try {
    seedRun(runDir, "run_aud_t", { roleId: "auditor", rolePinPath: "config/roles/auditor.md" });
    seedRun(runDir, "run_cod_t", { roleId: "coder", rolePinPath: "config/roles/coder.md" });
    const auditor = await runAwaitResult({ runId: "run_aud_t", runDir, waitMs: 0 });
    assert.equal(auditor.terminal, true, "测试前提：终态");
    assert.equal(auditor.roleAdvisory, ADOPT_TEXT, "auditor：终态结果带采纳提醒");
    const coder = await runAwaitResult({ runId: "run_cod_t", runDir, waitMs: 0 });
    assert.equal(coder.roleAdvisory, null, "coder：终态结果 roleAdvisory=null");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// =====================================================================
// 出口行为测试（第 344 批续修）：按出口断言提醒在场/缺席，不查源码字符串。
//   - wao collect：raw 默认、--format json、--final 文本（stdout=原文、提醒走
//     stderr）、--final --out（文件=原文、提醒在命令输出）——auditor 带、coder 不带；
//   - runs wait：单目标文本/JSON、多目标文本/JSON、verifier_gone 终态——共享
//     终态渲染出口用等待器已拿到的 outcome.events 判定（不另读转录）；
//   - MCP run_collect / run_await_result：structuredContent 不变，提醒在单独的
//     文本块里，非 auditor 没有这个文本块。
// =====================================================================

function makeGitTarget(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "t@t.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

async function captureBoth(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => { out.push(a.map(String).join(" ")); };
  console.error = (...a) => { err.push(a.map(String).join(" ")); };
  try { await fn(); } finally {
    console.log = origLog;
    console.error = origErr;
  }
  return { out: out.join("\n"), err: err.join("\n"), outLines: out, errLines: err };
}

test("R344-EX1: collect 四种出口——auditor 带 roleAdvisory/提醒，coder 不带", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-r344-collect-cli-"));
  const outDir = mkdtempSync(join(tmpdir(), "wao-r344-collect-out-"));
  try {
    seedRun(runDir, "run_aud_cli", { roleId: "auditor", rolePinPath: "config/roles/auditor.md" });
    seedRun(runDir, "run_cod_cli", { roleId: "coder", rolePinPath: "config/roles/coder.md" });
    const config = { runDir };

    // raw 默认（JSON）：auditor 带 roleAdvisory；coder 无此键。
    const rawAud = await captureBoth(() => collectCommand(["run_aud_cli", "--run-dir", runDir], config));
    assert.equal(JSON.parse(rawAud.out).roleAdvisory, ADOPT_TEXT, "raw：auditor 带 roleAdvisory");
    const rawCod = await captureBoth(() => collectCommand(["run_cod_cli", "--run-dir", runDir], config));
    assert.ok(!("roleAdvisory" in JSON.parse(rawCod.out)), "raw：coder 无此键");

    // --format json（投影信封）：同上。
    const jsonAud = JSON.parse((await captureBoth(() => collectCommand(["run_aud_cli", "--format", "json", "--run-dir", runDir], config))).out);
    assert.equal(jsonAud.roleAdvisory, ADOPT_TEXT, "json 信封：auditor 带");
    const jsonCod = JSON.parse((await captureBoth(() => collectCommand(["run_cod_cli", "--format", "json", "--run-dir", runDir], config))).out);
    assert.ok(!("roleAdvisory" in jsonCod), "json 信封：coder 无此键");

    // --final 文本：stdout 逐字节等于原文；提醒在 stderr；coder 无提醒。
    const finalAud = await captureBoth(() => collectCommand(["run_aud_cli", "--final", "--run-dir", runDir], config));
    assert.equal(finalAud.out, FINAL_TEXT, "--final：stdout 逐字节等于原文");
    assert.ok(finalAud.err.includes(ADOPT_TEXT), "--final：提醒在 stderr");
    const finalCod = await captureBoth(() => collectCommand(["run_cod_cli", "--final", "--run-dir", runDir], config));
    assert.equal(finalCod.out, FINAL_TEXT, "--final：coder stdout 也是原文");
    assert.ok(!finalCod.err.includes(ADOPT_TEXT), "--final：coder 无提醒");

    // --final --out：文件=原文；提醒在命令输出（先提醒一行，再写出行），coder 无提醒行。
    const outFile = join(outDir, "auditor-answer.md");
    const outAud = await captureBoth(() => collectCommand(["run_aud_cli", "--final", "--out", outFile, "--run-dir", runDir], config));
    assert.equal(readFileSync(outFile, "utf8"), FINAL_TEXT, "--out：文件里只有原文");
    assert.equal(outAud.outLines.length, 2, "--out：提醒行 + 写出行");
    assert.equal(outAud.outLines[0], ADOPT_TEXT, "--out：提醒在命令输出");
    assert.ok(outAud.outLines[1].includes("chars written to"), "--out：写出行在后");
    const outFileCod = join(outDir, "coder-answer.md");
    const outCod = await captureBoth(() => collectCommand(["run_cod_cli", "--final", "--out", outFileCod, "--run-dir", runDir], config));
    assert.equal(readFileSync(outFileCod, "utf8"), FINAL_TEXT);
    assert.equal(outCod.outLines.length, 1, "--out：coder 只有写出行");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

// ===== runs wait（--until-settled 共享终态渲染出口）=====

function realResolver(runDir) {
  return (rd, rid) => {
    let exists = false;
    try { readFileSync(join(runDir, `${rid}.jsonl`)); exists = true; } catch { exists = false; }
    return { path: join(runDir, `${rid}.jsonl`), found: exists, conflict: false };
  };
}

const quietGateDeps = { createGate: () => ({ status: async () => ({ free: true }) }) };

function waitStarted(runId, { roleId, rolePinPath } = {}) {
  return {
    type: "run.started", runId, agentId: "auditor_x", backend: "claude-code", cwd: "D:/fake/ws",
    ...(roleId ? { roleId } : {}),
    ...(rolePinPath ? { rolePin: { systemPrompt: rolePinPath, sha256: "ab".repeat(32) } } : {}),
  };
}

function seedSettledRun(runDir, runId, role = {}) {
  writeFileSync(join(runDir, `${runId}.jsonl`), [
    JSON.stringify(waitStarted(runId, role)),
    JSON.stringify({ type: "run.state_change", runId, agentId: "auditor_x", from: "running", to: "completed", reason: "done" }),
  ].join("\n") + "\n", "utf8");
}

async function runsWaitCli({ dir, args, deps = {} }) {
  const prev = process.exitCode;
  try {
    process.exitCode = undefined;
    const result = await captureBoth(() => runsCommand(
      ["wait", ...args, "--run-dir", dir],
      { runDir: dir },
      { pollIntervalMs: 0, resolveDetailedFn: realResolver(dir), ...quietGateDeps, ...deps },
    ));
    return { ...result, exitCode: process.exitCode };
  } finally {
    process.exitCode = prev;
  }
}

test("R344-EX2: runs wait 单目标——文本与 JSON 都带提醒（auditor），coder 不带", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r344-wait-"));
  try {
    seedSettledRun(dir, "run_aud_w", { roleId: "auditor", rolePinPath: "config/roles/auditor.md" });
    seedSettledRun(dir, "run_cod_w", { roleId: "coder", rolePinPath: "config/roles/coder.md" });

    const audText = await runsWaitCli({ dir, args: ["run_aud_w", "--until-settled"] });
    assert.equal(audText.exitCode, undefined, "收口退出 0");
    assert.equal(audText.outLines.at(-1), ADOPT_TEXT, "文本：末行是采纳提醒");
    const codText = await runsWaitCli({ dir, args: ["run_cod_w", "--until-settled"] });
    assert.ok(!codText.outLines.includes(ADOPT_TEXT), "文本：coder 无提醒行");

    const audJson = JSON.parse((await runsWaitCli({ dir, args: ["run_aud_w", "--until-settled", "--format", "json"] })).out);
    assert.equal(audJson.roleAdvisory, ADOPT_TEXT, "JSON：auditor 带 roleAdvisory");
    const codJson = JSON.parse((await runsWaitCli({ dir, args: ["run_cod_w", "--until-settled", "--format", "json"] })).out);
    assert.ok(!("roleAdvisory" in codJson), "JSON：coder 无此键");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R344-EX3: runs wait 多目标——JSON 每项各带自己的 roleAdvisory（只有 auditor 项带）；文本各块同理", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r344-waitmulti-"));
  try {
    seedSettledRun(dir, "run_m_aud", { roleId: "auditor", rolePinPath: "config/roles/auditor.md" });
    seedSettledRun(dir, "run_m_cod", { roleId: "coder", rolePinPath: "config/roles/coder.md" });

    const multiJson = JSON.parse((await runsWaitCli({ dir, args: ["run_m_aud", "run_m_cod", "--until-settled", "--format", "json"] })).out);
    assert.equal(multiJson.multi, true, "多目标 JSON 形状");
    assert.equal(multiJson.results.length, 2);
    const audItem = multiJson.results.find((r) => r.runId === "run_m_aud");
    const codItem = multiJson.results.find((r) => r.runId === "run_m_cod");
    assert.equal(audItem.roleAdvisory, ADOPT_TEXT, "auditor 项带自己的提醒");
    assert.ok(!("roleAdvisory" in codItem), "coder 项不带");

    const multiText = await runsWaitCli({ dir, args: ["run_m_aud", "run_m_cod", "--until-settled"] });
    const audBlockEnd = multiText.outLines.indexOf("Run: run_m_aud (completed)");
    const codBlockEnd = multiText.outLines.indexOf("Run: run_m_cod (completed)");
    assert.notEqual(audBlockEnd, -1);
    assert.notEqual(codBlockEnd, -1);
    assert.equal(multiText.outLines[codBlockEnd - 1], ADOPT_TEXT, "auditor 块末行是提醒");
    assert.ok(!multiText.outLines.slice(codBlockEnd).includes(ADOPT_TEXT), "coder 块无提醒");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("R344-EX4: runs wait 非收口终态（verifier_gone）也带提醒——用等待器同一份 outcome.events", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-r344-waitvg-"));
  try {
    const runId = "run_vg_aud";
    const ref = {
      schemaVersion: 1, kind: "git_commit", runId,
      baseCommit: "b".repeat(40), deliveryCommit: "d".repeat(40), branch: `wao/${runId}`,
      worktreePath: "D:/fake/wt", changedFiles: ["src/a.js"],
      verification: { status: "pending", commands: [], verifiedCommit: "d".repeat(40), results: [] },
      acceptance: { status: "pending", reviewerType: "lead_agent" },
      integration: { status: "pending", targetCommit: null },
    };
    writeFileSync(join(dir, `${runId}.jsonl`), [
      JSON.stringify({ ...waitStarted(runId, { roleId: "auditor", rolePinPath: "config/roles/auditor.md" }), ts: "2026-09-01T00:00:00.000Z" }),
      JSON.stringify({ type: "run.background_submitted", runId, agentId: "auditor_x", background: true, ts: "2026-09-01T00:00:00.000Z" }),
      JSON.stringify({ type: "run.delivery_created", runId, agentId: "auditor_x", delivery: ref, ts: "2026-09-01T00:00:00.000Z" }),
      JSON.stringify({ type: "run.state_change", runId, agentId: "auditor_x", from: "running", to: "completed", reason: "done", ts: "2026-09-01T00:00:00.000Z" }),
    ].join("\n") + "\n", "utf8");
    const r = await runsWaitCli({
      dir,
      args: [runId, "--until-settled", "--format", "json"],
      deps: {
        verifierProofDeps: {
          ownerLeaseReader: () => ({ present: false }),
          identifyFn: async () => ({ verdict: "gone", basis: "pid_exited" }),
          runnerScanFn: async () => ({ alive: false }),
        },
      },
    });
    assert.equal(r.exitCode, 3, "verifier_gone 退出 3");
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.reason, "verifier_gone");
    assert.equal(parsed.roleAdvisory, ADOPT_TEXT, "非收口终态也带提醒");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== MCP run_collect / run_await_result =====

async function buildMcpClient({ dir, runDir, registryPath }) {
  const server = createWaoMcpServer({ registryPath, runDir, workspaceRoot: dir });
  const { Client } = await import("@modelcontextprotocol/sdk/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "wao-r344-mcp", version: "0.0.1" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { server, client };
}

test("R344-EX5: MCP run_collect / run_await_result——提醒在单独文本块，structuredContent 不变；非 auditor 无该块", async () => {
  const dir = makeGitTarget("wao-r344-mcp-");
  const runDir = join(dir, "runs");
  mkdirSync(runDir, { recursive: true });
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents: { w: { backend: "claude-code", cwd: dir } } }), "utf8");
  try {
    seedRun(runDir, "run_mcp_aud", { roleId: "auditor", rolePinPath: "config/roles/auditor.md", cwd: dir });
    seedRun(runDir, "run_mcp_cod", { roleId: "coder", rolePinPath: "config/roles/coder.md", cwd: dir });
    const { server, client } = await buildMcpClient({ dir, runDir, registryPath });
    try {
      const audCollect = await client.callTool({
        name: "run_collect", arguments: { runId: "run_mcp_aud", expectedWorkspaceRoot: dir },
      });
      assert.notEqual(audCollect.isError, true);
      assert.equal(audCollect.content.length, 2, "auditor：JSON 文本块 + 提醒文本块");
      assert.equal(audCollect.content[1].text, ADOPT_TEXT, "第二个文本块是采纳提醒");
      assert.ok(!("roleAdvisory" in audCollect.structuredContent), "structuredContent 不变（无提醒键）");
      const codCollect = await client.callTool({
        name: "run_collect", arguments: { runId: "run_mcp_cod", expectedWorkspaceRoot: dir },
      });
      assert.notEqual(codCollect.isError, true);
      assert.equal(codCollect.content.length, 1, "coder：只有 JSON 文本块");

      const audAwait = await client.callTool({
        name: "run_await_result", arguments: { runId: "run_mcp_aud", waitMs: 0, expectedWorkspaceRoot: dir },
      });
      assert.notEqual(audAwait.isError, true);
      assert.equal(audAwait.structuredContent.terminal, true, "auditor：终态");
      assert.equal(audAwait.content.at(-1).text, ADOPT_TEXT, "提醒在单独的文本块");
      assert.ok(!("roleAdvisory" in audAwait.structuredContent), "structuredContent 不变");
      const codAwait = await client.callTool({
        name: "run_await_result", arguments: { runId: "run_mcp_cod", waitMs: 0, expectedWorkspaceRoot: dir },
      });
      assert.notEqual(codAwait.isError, true);
      assert.notEqual(codAwait.content.at(-1).text, ADOPT_TEXT, "coder：末块不是提醒");
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
