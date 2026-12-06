import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkScorecard,
  CHECK_NAME,
  SCORECARD_CHECK_NAMES,
  assertScorecardCheckNames,
} from "../../src/scorecard.js";
import { scorecardCommandFailureIsCredible } from "../../scripts/reliability/scorecardEvidence.mjs";
// TD-153 防线②：runManager 的 evidence_audit 名闭集（构造文件之二）。
import { EVIDENCE_AUDIT_CHECK_NAMES } from "../../src/runManager.js";

/**
 * scorecard 读 transcript 事件数组（含 run.event 类型的证据事件）。
 * run.event 形态：{ type:"run.event", kind:"command", command, exitCode? } 等。
 * run.completed 形态：{ type:"run.completed" }
 */

function ev(kind, extra = {}) {
  return { type: "run.event", kind, ...extra };
}

test("M6-5: 无 rules → passed:true（opt-in 语义，不拦）", async () => {
  const events = [{ type: "run.completed" }];
  const result = await checkScorecard({ events, cwd: ".", rules: {} });
  assert.equal(result.passed, true);
  assert.ok(Array.isArray(result.checks));
});

test("M6-5: 无 doneEvent (无 run.completed) → hasDoneEvent 失败", async () => {
  const events = [ev("command", { command: "echo hi", exitCode: 0 })];
  const result = await checkScorecard({ events, cwd: ".", rules: {} });
  assert.equal(result.passed, false);
  const doneCheck = result.checks.find((c) => c.name === "hasDoneEvent");
  assert.ok(doneCheck);
  assert.equal(doneCheck.passed, false);
});

test("M6-5: requireCommands 命令跑了且 exitCode=0 → 通过", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test", exitCode: 0 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"] },
  });
  assert.equal(result.passed, true);
  const cmdCheck = result.checks.find((c) => c.name === "commandsPassed");
  assert.ok(cmdCheck.passed);
});

test("M6-5: Claude Bash command 无 exitCode 但关联 tool_result 成功 → 通过", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "node --version", toolCallId: "call_1" }),
    ev("tool_result", { tool: "call_1", output: "v24.13.1", isError: false }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["node --version"], requireEvidence: true },
    inferCommandExitCode: true, // 决定 0072：claude-code 声明能产出退出码证据，RunManager 据此传 true
  });
  assert.equal(result.passed, true);
  const cmdCheck = result.checks.find((c) => c.name === "commandsPassed");
  assert.ok(cmdCheck.passed);
});

test("M6-5: Claude Bash command 关联 tool_result 失败 → requireCommands 失败", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "node --version", toolCallId: "call_1" }),
    ev("tool_result", { tool: "call_1", output: "not found", isError: true }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["node --version"] },
    inferCommandExitCode: true,
  });
  assert.equal(result.passed, false);
  const cmdCheck = result.checks.find((c) => c.name === "commandsPassed");
  assert.equal(cmdCheck.passed, false);
  assert.match(cmdCheck.detail, /exitCode=1/);
});

test("M6-5: requireCommands 命令没跑 → 失败，detail 标注缺哪个", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "echo hi", exitCode: 0 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"] },
  });
  assert.equal(result.passed, false);
  const cmdCheck = result.checks.find((c) => c.name === "commandsPassed");
  assert.equal(cmdCheck.passed, false);
  assert.match(cmdCheck.detail, /npm test/);
});

test("M6-5: requireCommands 命令跑了但 exitCode=1 → 失败", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test", exitCode: 1 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"] },
  });
  assert.equal(result.passed, false);
  const cmdCheck = result.checks.find((c) => c.name === "commandsPassed");
  assert.equal(cmdCheck.passed, false);
  assert.match(cmdCheck.detail, /exitCode/);
});

test("M6-5: requireCommands 包含匹配（npm test 匹配 'npm test --verbose'）", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test --verbose", exitCode: 0 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"] },
  });
  assert.equal(result.passed, true);
});

test("M6-5: requireFiles file_written 有且文件存在 → 通过", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-"));
  try {
    await writeFile(join(dir, "result.js"), "export default 1;");
    const events = [
      { type: "run.completed" },
      ev("file_written", { path: "result.js" }),
    ];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["result.js"] },
    });
    assert.equal(result.passed, true);
    const fileCheck = result.checks.find((c) => c.name === "filesExist");
    assert.ok(fileCheck.passed);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-5: requireFiles file_written 有但文件不存在 → 失败", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-"));
  try {
    const events = [
      { type: "run.completed" },
      ev("file_written", { path: "result.js" }),
    ];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["result.js"] },
    });
    assert.equal(result.passed, false);
    const fileCheck = result.checks.find((c) => c.name === "filesExist");
    assert.equal(fileCheck.passed, false);
    assert.match(fileCheck.detail, /result.js/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-5: requireFiles 无 file_written 事件 → 失败", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-"));
  try {
    const events = [{ type: "run.completed" }];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["result.js"] },
    });
    assert.equal(result.passed, false);
    const fileCheck = result.checks.find((c) => c.name === "filesExist");
    assert.equal(fileCheck.passed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filesExist: 无 file_written 事件但文件在磁盘存在 → 通过（方案A，codex command 写文件）", async () => {
  // 真实场景（codex，2026-06-25）：codex 有时用 command_execution（shell）写文件，
  // 不 emit file_written 事件。文件真实写了（磁盘存在），但 file_written 证据缺失。
  // 原逻辑：无 file_written → 直接判 missing → 失败（即使磁盘有文件）。
  // 方案A：无 file_written 时，fallback 查磁盘——文件在 cwd 存在就算通过（任务真完成了）。
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-disk-"));
  try {
    await writeFile(join(dir, "result.js"), "module.exports=1;");
    const events = [{ type: "run.completed" }]; // 无 file_written 事件
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["result.js"] },
    });
    const fileCheck = result.checks.find((c) => c.name === "filesExist");
    assert.equal(fileCheck.passed, true, "磁盘存在应作为充分条件（codex command 写文件场景）");
    assert.equal(result.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("filesExist: 无 file_written 且文件磁盘不存在 → 仍失败（方案A 不放松无文件情况）", async () => {
  // 方案A 不破坏：既无证据又无磁盘文件 → 仍失败（文件真没写）。
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-disk2-"));
  try {
    const events = [{ type: "run.completed" }];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["nonexistent.js"] },
    });
    const fileCheck = result.checks.find((c) => c.name === "filesExist");
    assert.equal(fileCheck.passed, false, "无证据且无磁盘文件应失败");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-5: requireEvidence true + 有 command → 通过", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "echo hi", exitCode: 0 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireEvidence: true },
  });
  assert.equal(result.passed, true);
});

test("M6-5: requireEvidence true + 无任何证据 → 失败", async () => {
  const events = [{ type: "run.completed" }];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireEvidence: true },
  });
  assert.equal(result.passed, false);
  const evCheck = result.checks.find((c) => c.name === "hasEvidence");
  assert.equal(evCheck.passed, false);
});

test("小尾巴2: requireEvidence + 只有 assistant message（无 command/file/tool）→ 不算 evidence（回归锁定）", async () => {
  // TD-97 边界：message 算活动（activityEventCount）但不算 evidence（evidenceEventCount）。
  // requireEvidence 只认 command/file_written/tool_use/tool_result，不认 message。
  // 防以后漂移：如果有人把 message 也算进 hasAnyEvidence，此测试会红。
  const events = [
    { type: "run.completed" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "I read the files." }] },
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireEvidence: true },
  });
  assert.equal(result.passed, false, "只有 message 不算 evidence，requireEvidence 应失败");
  const evCheck = result.checks.find((c) => c.name === "hasEvidence");
  assert.equal(evCheck.passed, false, "hasEvidence 应 false——message 不是 evidence");
});

// ---------------------------------------------------------------------------
// TD-145：--read-only 声明的纯文本咨询 run 必然零证据事件，hasEvidence 不应一律
// 判 false（系统性 scorecard.warn 噪声）。transcript 带 run.read_only_declared
// durable fact 时零证据豁免。回归红线：未声明 + 零证据仍失败，已由上方
// "M6-5: requireEvidence true + 无任何证据 → 失败" 钉死，不在此重复。
// ---------------------------------------------------------------------------

test("TD-145: --read-only 声明 + 零证据 → hasEvidence 豁免通过（说明性文案、无 detail）", async () => {
  // transcript 落盘形状（transcript.js appendReadOnlyDeclared）：envelope 即事实，
  // payload 为空——scorecard 只看 type 字段存在与否。
  const events = [
    { type: "run.read_only_declared" },
    { type: "run.completed" },
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireEvidence: true },
  });
  const evCheck = result.checks.find((c) => c.name === "hasEvidence");
  assert.equal(evCheck.passed, true, "read-only 声明 + 零证据应豁免，不判 false");
  assert.match(evCheck.evidence, /read-only declared/, "evidence 应含说明性豁免文案");
  assert.equal(evCheck.detail, undefined, "豁免是自然通过路径，不应带 detail");
  assert.equal(result.passed, true);
});

test("TD-145: --read-only 声明 + 有证据 → 走原有自然通过路径（计数文案不变）", async () => {
  const events = [
    { type: "run.read_only_declared" },
    { type: "run.completed" },
    ev("command", { command: "echo hi", exitCode: 0 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireEvidence: true },
  });
  const evCheck = result.checks.find((c) => c.name === "hasEvidence");
  assert.equal(evCheck.passed, true);
  assert.equal(evCheck.evidence, "1 evidence event(s) found", "有证据时保持原计数文案");
  assert.equal(evCheck.detail, undefined);
  assert.equal(result.passed, true);
});

test("M6-5: 每条 check 含 name/passed/evidence 三字段", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test", exitCode: 0 }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"], requireEvidence: true },
  });
  for (const c of result.checks) {
    assert.ok(typeof c.name === "string", "name must be string");
    assert.ok(typeof c.passed === "boolean", "passed must be boolean");
    assert.ok(typeof c.evidence === "string", "evidence must be string");
  }
});

test("M6-5: requireFiles 子目录路径 + 文件存在", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-"));
  try {
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "mod.js"), "x");
    const events = [
      { type: "run.completed" },
      ev("file_written", { path: "src/mod.js" }),
    ];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["src/mod.js"] },
    });
    assert.equal(result.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-5: 全部规则满足 → passed:true，所有 check passed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-"));
  try {
    await writeFile(join(dir, "out.js"), "1");
    const events = [
      { type: "run.completed" },
      ev("command", { command: "npm test", exitCode: 0 }),
      ev("file_written", { path: "out.js" }),
    ];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: {
        requireCommands: ["npm test"],
        requireFiles: ["out.js"],
        requireEvidence: true,
      },
    });
    assert.equal(result.passed, true);
    assert.ok(result.checks.every((c) => c.passed));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-5: requireFiles 绝对路径（claude Write 工具）匹配相对路径 required", async () => {
  // 真实 smoke 抓到的 bug：claude Write 传绝对路径 D:\proj\out.js，
  // requireFiles 写相对路径 "out.js"——必须能匹配（尾部匹配）。
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-"));
  try {
    await writeFile(join(dir, "out.js"), "1");
    const absPath = join(dir, "out.js").replace(/\//g, "\\"); // 模拟 Windows 反斜杠
    const events = [
      { type: "run.completed" },
      ev("file_written", { path: absPath }),
    ];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireFiles: ["out.js"] },
    });
    assert.equal(result.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// requireAssistantText（codex 实测建议，纵深防御）
//
// completed 但 assistantTextCount=0 的伪完成：hasDoneEvent 放行，但实际无答案。
// requireAssistantText 检查至少一条 assistant message 含非空 text part。
// ---------------------------------------------------------------------------

test("M6+ requireAssistantText: 有 assistant text 答案 → passed", async () => {
  const events = [
    { type: "run.completed" },
    { type: "run.message", role: "user", parts: [{ type: "text", text: "task" }] },
    { type: "run.message", role: "assistant", parts: [
      { type: "step-start" },
      { type: "text", text: "Here is the answer." },
    ] },
  ];
  const result = await checkScorecard({
    events, cwd: "/tmp",
    rules: { requireAssistantText: true },
  });
  assert.equal(result.passed, true);
  const check = result.checks.find((c) => c.name === "hasAssistantText");
  assert.ok(check && check.passed);
});

test("M6+ requireAssistantText: 只有 tool part 无 text（伪完成）→ not passed", async () => {
  const events = [
    { type: "run.completed" },
    { type: "run.message", role: "assistant", parts: [
      { type: "step-start" },
      { type: "tool", tool: "read", state: { status: "completed" } },
      { type: "step-finish", reason: "stop" },
    ] },
  ];
  const result = await checkScorecard({
    events, cwd: "/tmp",
    rules: { requireAssistantText: true },
  });
  assert.equal(result.passed, false, "无 assistant text 的 completed 应被 requireAssistantText 拦截");
  const check = result.checks.find((c) => c.name === "hasAssistantText");
  assert.ok(check && !check.passed);
});

test("M6+ requireAssistantText: 无 assistant message → not passed", async () => {
  const events = [
    { type: "run.completed" },
    { type: "run.message", role: "user", parts: [{ type: "text", text: "task" }] },
  ];
  const result = await checkScorecard({
    events, cwd: "/tmp",
    rules: { requireAssistantText: true },
  });
  assert.equal(result.passed, false);
});

test("TD-32: 多条同命令不同 exitCode 时 commandsPassed 取首个匹配（顺序依赖锁定）", async () => {
  // 高并发工具调用可能产生多条同命令的 command 事件（重试、多次调用）。
  // checkCommandsPassed 用 .find() 取首个匹配。本测试锁定该行为：
  // 首个 exitCode=0 → 通过；首个 exitCode!=0 → 失败（即使后续有 exit=0 的同名命令）。
  // 文档化此顺序依赖，防未来重构误改语义。
  const eventsPass = [
    { type: "run.completed" },
    ev("command", { command: "npm test", exitCode: 0 }),
    ev("command", { command: "npm test", exitCode: 1 }), // 重跑失败，但首个匹配是 0
  ];
  const r1 = await checkScorecard({
    events: eventsPass, cwd: ".",
    rules: { requireCommands: ["npm test"] },
  });
  assert.equal(r1.passed, true, "首个匹配 exitCode=0 应通过（即使后续有 exit=1 同名命令）");

  const eventsFail = [
    { type: "run.completed" },
    ev("command", { command: "npm test", exitCode: 1 }), // 首个匹配失败
    ev("command", { command: "npm test", exitCode: 0 }), // 重跑成功，但 find 取首个
  ];
  const r2 = await checkScorecard({
    events: eventsFail, cwd: ".",
    rules: { requireCommands: ["npm test"] },
  });
  assert.equal(r2.passed, false, "首个匹配 exitCode=1 应失败（find 取首个，不看后续）");
});

test("TD-32: tool_result 乱序到达时 exitCode 推断仍正确（按 toolCallId 关联）", async () => {
  // 无 exitCode 的 command 靠 tool_result 推断（withInferredCommandExitCode 按 toolCallId 关联）。
  // 并发场景 tool_result 可能在 command 之后乱序到达——本测试验证关联不依赖事件顺序。
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test", toolCallId: "tool_1" }), // 无 exitCode
    ev("tool_result", { tool: "tool_1", isError: false }), // 推断为 exit=0
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"] },
    inferCommandExitCode: true, // 决定 0072：推断要调用方声明可信才启用
  });
  assert.equal(result.passed, true, "tool_result isError=false 应推断 exit=0 → 通过");
});

test("TD-32: tool_result isError=true 推断为失败 → commandsPassed 拦截", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test", toolCallId: "tool_2" }),
    ev("tool_result", { tool: "tool_2", isError: true }),
  ];
  const result = await checkScorecard({
    events, cwd: ".",
    rules: { requireCommands: ["npm test"] },
    inferCommandExitCode: true,
  });
  assert.equal(result.passed, false, "tool_result isError=true 应推断 exit=1 → 拦截");
  assert.ok(result.checks.find((c) => c.name === "commandsPassed").detail.includes("exitCode=1"), "失败来自推断出的 exit=1，不是未知");
});

// ============================================================
// 决定 0072：退出码推断按调用方声明门控（默认关）
// ============================================================

test("0072①: 推断默认关——没有退出码的命令不会因为 tool_result 成功被当成 exit 0", async () => {
  const events = [
    { type: "run.completed" },
    ev("command", { command: "npm test", toolCallId: "tool_1" }),
    ev("tool_result", { tool: "tool_1", isError: false }),
  ];
  const rules = { requireCommands: ["npm test"] };
  const gated = await checkScorecard({ events, cwd: ".", rules });
  assert.equal(gated.passed, false, "默认不推断：退出码未知 → 不通过");
  const check = gated.checks.find((c) => c.name === "commandsPassed");
  assert.ok(check.detail.includes("exitCode=undefined"), "保留机器可读的未知形状");
  assert.ok(check.detail.includes("requireAcceptance"), "给 Lead 出口");
  assert.ok(check.detail.includes("reportsCommandExitCode"), "说明原因是 backend 不产出退出码证据");
  assert.equal(
    scorecardCommandFailureIsCredible(check), false,
    "认证层把这种失败读作证据不可得，不读作观察到的非零退出",
  );
  const explicitOff = await checkScorecard({ events, cwd: ".", rules, inferCommandExitCode: false });
  assert.equal(explicitOff.passed, false);
  const trusted = await checkScorecard({ events, cwd: ".", rules, inferCommandExitCode: true });
  assert.equal(trusted.passed, true, "调用方声明可信时照旧推断");
});

test("0072②: 自带数值退出码的命令不受门控影响；真失败不带'证据不可得'的说明", async () => {
  const rules = { requireCommands: ["npm test"] };
  const ok = await checkScorecard({
    events: [{ type: "run.completed" }, ev("command", { command: "npm test", exitCode: 0 })],
    cwd: ".", rules,
  });
  assert.equal(ok.passed, true);
  const bad = await checkScorecard({
    events: [{ type: "run.completed" }, ev("command", { command: "npm test", exitCode: 1 })],
    cwd: ".", rules,
  });
  assert.equal(bad.passed, false);
  const check = bad.checks.find((c) => c.name === "commandsPassed");
  assert.ok(check.detail.includes("exitCode=1"));
  assert.ok(!check.detail.includes("requireAcceptance"), "观察到的非零退出就是失败，不附证据不可得的说明");
  assert.equal(scorecardCommandFailureIsCredible(check), true);
  // 推断开着、但这条命令关联不到结果：仍是未知，不附"backend 不产出"的说明（那不是原因）。
  const orphan = await checkScorecard({
    events: [{ type: "run.completed" }, ev("command", { command: "npm test", toolCallId: "tool_9" })],
    cwd: ".", rules, inferCommandExitCode: true,
  });
  assert.equal(orphan.passed, false);
  assert.ok(!orphan.checks.find((c) => c.name === "commandsPassed").detail.includes("requireAcceptance"));
  // 混合（会审 kimi）：同一条规则里一条真失败、一条退出码未知——解释句限定到未知的
  // 那条，真失败照旧被认证层读作观察到的非零退出。
  const mixed = await checkScorecard({
    events: [
      { type: "run.completed" },
      ev("command", { command: "npm test", exitCode: 1 }),
      ev("command", { command: "npm run lint", toolCallId: "tool_2" }),
      ev("tool_result", { tool: "tool_2", isError: false }),
    ],
    cwd: ".", rules: { requireCommands: ["npm test", "npm run lint"] },
  });
  const mixedCheck = mixed.checks.find((c) => c.name === "commandsPassed");
  assert.ok(mixedCheck.detail.includes("npm test (exitCode=1)"));
  assert.ok(mixedCheck.detail.includes("where exitCode=undefined: the command ran"));
  assert.equal(scorecardCommandFailureIsCredible(mixedCheck), true);
});

// ============================================================
// P4 融合项 #4（决策 0011 落地）：requireAcceptance — 用户验收脚本
// ============================================================
// 决策 0011：验收契约 = 用户验收脚本（acceptance script）。与 requireCommands 的关键语义差：
// requireCommands 验 worker 自己跑了什么命令；requireAcceptance 验 worker 干的是对的——
// 由 lead/user 提供独立 oracle 脚本，exit 0 = passed，exit≠0 = failed，detail 透传 stderr。
// 这是 scorecard 的一个新 check，不是替代（与 requireEvidence/requireCommands 同级）。

test("P4-T4: requireAcceptance 脚本 exit 0 → passed（验收脚本通过）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-acceptance-"));
  try {
    // 验收脚本：模拟 lead/user 提供的 oracle（exit 0 = 验收通过）
    const script = join(dir, "verify.mjs");
    await writeFile(script, "process.exit(0);\n");
    const events = [{ type: "run.completed" }];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireAcceptance: "verify.mjs" },
    });
    const acc = result.checks.find((c) => c.name === "acceptance");
    assert.ok(acc, "应有 acceptance check");
    assert.equal(acc.passed, true, "exit 0 = 验收通过");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("requireAcceptance：验收脚本的环境不带安装根提示 WAO_INSTALL_ROOT", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-acceptance-env-"));
  const saved = process.env.WAO_INSTALL_ROOT;
  process.env.WAO_INSTALL_ROOT = dir;
  try {
    await writeFile(join(dir, "verify.mjs"), "process.exit(process.env.WAO_INSTALL_ROOT === undefined ? 0 : 1);\n");
    const result = await checkScorecard({
      events: [{ type: "run.completed" }], cwd: dir,
      rules: { requireAcceptance: "verify.mjs" },
    });
    assert.equal(result.checks.find((c) => c.name === "acceptance").passed, true, "脚本看不到 WAO_INSTALL_ROOT");
  } finally {
    if (saved === undefined) delete process.env.WAO_INSTALL_ROOT;
    else process.env.WAO_INSTALL_ROOT = saved;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P4-T4: requireAcceptance 脚本 exit≠0 → failed + detail 透传 stderr", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-acceptance-"));
  try {
    const script = join(dir, "verify.mjs");
    await writeFile(script, [
      "process.stderr.write('assertion failed: add(2,3) !== 5\\n');",
      "process.exit(1);",
    ].join("\n"));
    const events = [{ type: "run.completed" }];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireAcceptance: "verify.mjs" },
    });
    const acc = result.checks.find((c) => c.name === "acceptance");
    assert.equal(acc.passed, false, "exit 1 = 验收失败");
    assert.match(acc.detail, /add\(2,3\)/, "detail 透传脚本 stderr");
    assert.equal(result.passed, false, "acceptance 失败 → 整体 passed=false");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P4-T4: requireAcceptance 脚本抛异常 → failed（非 0 exit）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-acceptance-"));
  try {
    const script = join(dir, "verify.mjs");
    await writeFile(script, "throw new Error('boom');\n");
    const events = [{ type: "run.completed" }];
    const result = await checkScorecard({
      events, cwd: dir,
      rules: { requireAcceptance: "verify.mjs" },
    });
    const acc = result.checks.find((c) => c.name === "acceptance");
    assert.equal(acc.passed, false, "脚本抛错 = exit≠0 = 验收失败");
    assert.match(acc.detail, /boom|exit/i, "detail 含错误信息");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P4-T4: 无 requireAcceptance → 不输出 acceptance check（opt-in）", async () => {
  const events = [{ type: "run.completed" }];
  const result = await checkScorecard({ events, cwd: ".", rules: {} });
  assert.equal(result.checks.find((c) => c.name === "acceptance"), undefined, "无规则 = 无 acceptance check");
});

// ============================================================
// TD-153（2026-09-18 残余批）：检查名 SSOT + 三层漂移防线
//
// 定案：auditor run_202609180757006603nxdsx + coder_mm run_20260918075704956eh790g
// 咨询收敛，Owner 2026-09-18 指令批准（含 wire schema 收窄）。
//   防线① 跨 rules 矩阵 emitted names 并集 == SCORECARD_CHECK_NAMES（等值断言，
//          子集断言漏死名——登记未发射的新名/改名只有等值能抓）。
//   防线② 静态杂散扫描：scorecard.js 与 run/run.js（第 232 批 TD-410 起
//          evidence_audit 构造端随 Run 类在此；runManager.js 一并在扫）的
//          name:"..." 字面量全部 ∈ 两闭集（抓矩阵未覆盖路径的绕过字面量）。
//   防线③ wire fail-closed 在 test/mcp-surface/mcpRunStatus.test.js（M4 兄弟用例）。
// ============================================================

test("TD-153 SSOT: CHECK_NAME 六成员冻结唯一，SCORECARD_CHECK_NAMES 为其值派生且冻结", () => {
  assert.ok(Object.isFrozen(CHECK_NAME), "CHECK_NAME 冻结");
  assert.ok(Object.isFrozen(SCORECARD_CHECK_NAMES), "SCORECARD_CHECK_NAMES 冻结");
  const values = Object.values(CHECK_NAME);
  assert.equal(new Set(values).size, values.length, "六名无重复");
  // 派生关系逐值等（值序 = 键序，冻结形状锁定）。
  assert.deepEqual([...SCORECARD_CHECK_NAMES], values, "派生数组 = CHECK_NAME 值序列");
  // 名册钉死：六成员逐一具名（改名 = 此处红，先过 SSOT 再改消费方）。
  assert.deepEqual(
    [...values].sort(),
    ["acceptance", "commandsPassed", "filesExist", "hasAssistantText", "hasDoneEvent", "hasEvidence"],
    "六名闭集逐字钉死",
  );
});

test("TD-153 防线①: 跨 rules 矩阵 emitted names 并集与 SCORECARD_CHECK_NAMES 等值", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-sc-td153-"));
  try {
    await writeFile(join(dir, "out.js"), "1");
    await writeFile(join(dir, "accept.mjs"), "process.exit(0);\n");
    const events = [
      { type: "run.completed" },
      ev("command", { command: "npm test", exitCode: 0 }),
      ev("file_written", { path: "out.js" }),
      { type: "run.message", role: "assistant", parts: [{ type: "text", text: "answer" }] },
    ];
    // 矩阵：空规则 / 单规则逐一 / 全开——覆盖每条 check 的发射路径。
    const matrix = [
      {},
      { requireCommands: ["npm test"] },
      { requireFiles: ["out.js"] },
      { requireEvidence: true },
      { requireAssistantText: true },
      { requireAcceptance: "accept.mjs" },
      {
        requireCommands: ["npm test"],
        requireFiles: ["out.js"],
        requireEvidence: true,
        requireAssistantText: true,
        requireAcceptance: "accept.mjs",
      },
    ];
    const union = new Set();
    for (const rules of matrix) {
      const r = await checkScorecard({ events, cwd: dir, rules });
      for (const c of r.checks) union.add(c.name);
    }
    // 等值断言（非子集）：发射未登记 → 并集多出（构造端不变式其实已先行 throw）；
    // 登记未发射（死名）/改名 → 并集缺旧名或多新名。并集与闭集必须逐字相等。
    assert.deepEqual(
      [...union].sort(),
      [...SCORECARD_CHECK_NAMES].sort(),
      "矩阵 emitted 并集 == 闭集（等值，死名/新名/改名全抓）",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-153 构造端不变式: 非成员/undefined/重复名 throw，合法集（含空集）通过", () => {
  assert.doesNotThrow(() => assertScorecardCheckNames([]), "空集合法（无规则 run 只有零或多检查，空由调用形态决定）");
  assert.doesNotThrow(() => assertScorecardCheckNames([
    { name: CHECK_NAME.HAS_DONE_EVENT, passed: true },
    { name: CHECK_NAME.HAS_EVIDENCE, passed: false },
  ]), "互异成员集合法");
  // CHECK_NAME.X 笔误 → undefined：构造端当场炸（而非经投影字符串过滤静默消失）。
  assert.throws(
    () => assertScorecardCheckNames([{ name: undefined, passed: true }]),
    /not in closed set/,
    "undefined name throw",
  );
  assert.throws(
    () => assertScorecardCheckNames([{ name: "rogueCheck", passed: true }]),
    /not in closed set/,
    "非成员字符串 throw",
  );
  assert.throws(
    () => assertScorecardCheckNames([
      { name: CHECK_NAME.ACCEPTANCE, passed: true },
      { name: CHECK_NAME.ACCEPTANCE, passed: false },
    ]),
    /duplicate/,
    "重复成员 throw",
  );
});

test("TD-153 防线②: 静态杂散扫描 — 两构造文件的 name 字面量全在两闭集内", () => {
  const scorecardSrc = readFileSync(resolve(import.meta.dirname, "../../src/scorecard.js"), "utf8");
  // 第 232 批（TD-410）：evidence_audit 构造端（_auditEvidenceOnFailure）随 Run 类
  // 搬到 src/run/run.js——扫描面跟着代码走：run.js 与 runManager.js 一起扫
  // （runManager.js 现零裸字面量，继续在扫面内兜住残余字面量）。
  const runSrc = [
    readFileSync(resolve(import.meta.dirname, "../../src/run/run.js"), "utf8"),
    readFileSync(resolve(import.meta.dirname, "../../src/runManager.js"), "utf8"),
  ].join("\n");
  // 审计 F1 收严：覆盖三种引号形态+任意空白（单引号/模板字面量/宽松空格曾漏检）。
  // 残余（诚实声明）：完全动态拼接的名字无静态形态可扫——那层归构造端不变式+
  // 评审（双席咨询既定边界：三层之外不假装有第四层）。
  const literalRe = /name\s*:\s*(["'`])([^"'`]*)\1/g;
  // scorecard.js：SSOT 化后应零裸字面量——六名一律经 CHECK_NAME.X 引用（笔误防线
  // 在引用+不变式，不在字面量）。出现任何 name:"..." 字面量即违背 SSOT 纪律。
  const scLiterals = [...scorecardSrc.matchAll(literalRe)].map((m) => m[2]).filter((s) => s.length > 0);
  assert.deepEqual(scLiterals, [], "scorecard.js 零裸 name 字面量（一律 CHECK_NAME.X 引用）");
  // run/run.js：evidence_audit 构造字面量必须 ∈ SCORECARD ∪ EVIDENCE_AUDIT
  // 两闭集之并——矩阵未覆盖路径的绕过新名在此当场红（无关 name 字段被扫到时，
  // 守卫迫使作者显式归类，这是设计而非误报）。
  // 空串放行：name: "" 是对象默认占位形状（非发射检查名——发射端不变式对空串同样 throw）。
  const rmLiterals = [...runSrc.matchAll(literalRe)].map((m) => m[2]).filter((s) => s.length > 0);
  const legal = new Set([...SCORECARD_CHECK_NAMES, ...EVIDENCE_AUDIT_CHECK_NAMES]);
  assert.ok(rmLiterals.length >= EVIDENCE_AUDIT_CHECK_NAMES.length, "三处 evidence_audit 字面量在扫");
  for (const lit of rmLiterals) {
    assert.ok(legal.has(lit), `run.js name 字面量 "${lit}" ∈ 两闭集之并`);
  }
});
