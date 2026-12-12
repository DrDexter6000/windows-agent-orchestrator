// test/run-lifecycle/dispatchLabelLaneRules.test.js
//
// 第 156 批（TD-384）CLI `wao run` 的出口钉：
//   - stderr：规则一行指针（条数 + 全文去向，[wao] 前缀，与 laneFacts 同一时点、
//     规则行在车道行之前；208 批起不再逐条打印规则原文）；构造降级 → 恰一行
//     "不可用"；fail-degrade 不阻塞派发；
//   - --background 的 JSON：label（[车道] 任务名/退回 runId）+ laneRules + note
//     末尾的命名短提示（后台任务可命名 <label>）；
//   - 前台文本：label: 一行；前台 --format json：laneRules 在结果里（label 不进
//     前台 JSON——归 --background 与 MCP 回执）。
// 夹具纪律：laneRulesFn/laneFactsLineFn/loadLanesConfigFn 全注入——不读真实画像
// 与车道表；注册表与 backend 全注入，零真实派发。
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";

import { readRegistry } from "../../src/registry.js";
import { runCommand } from "../../src/commands/run.js";
import { deriveOwnerTitle } from "../../src/application/ownerReadModel.js";
import { createSecretRedactor } from "../../src/secretRedaction.js";
import { HOLIDAYS_NOTE, RULES_HINT } from "../../src/application/laneRules.js";

const LANES = {
  ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
  lanes: [{ id: "fixture-lane", backend: "claude-code", model: { id: "fixture-m" }, reasoning: {}, aliases: {} }],
};

const FIXTURE_RULES = ["夹具规则甲：非高峰优先低价车道", "夹具规则乙：越级要写理由"];
const FAKE_RULES = {
  ruleCount: FIXTURE_RULES.length,
  rulesHint: RULES_HINT,
  now: { beijing: "周四 15:00", holidaysRecognized: false, peaks: [] },
};
const DEGRADED_RULES = { ruleCount: null, rulesReason: "ownerRules 读不出或不合法", now: null };

function makeGitRepo(dir) {
  execSync("git init", { cwd: dir, stdio: "pipe" });
  execSync("git config user.email t@t.com", { cwd: dir, stdio: "pipe" });
  execSync("git config user.name T", { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  execSync("git add README.md && git commit -m i", { cwd: dir, stdio: "pipe" });
}

function writeRegistry(dir, ids) {
  const registryPath = join(dir, "agents.json");
  // 车道键走 laneOverrides（启用=本机差异）；其余键是自包含条目——夹具车道表
  // 的车道 id 出现在 agents 里会被合成器按 registry_migration_required 拒绝。
  const laneIds = new Set(LANES.lanes.map((lane) => lane.id));
  const laneOverrides = {};
  const agents = {};
  for (const id of ids) {
    if (laneIds.has(id)) laneOverrides[id] = { cwd: dir };
    else agents[id] = { backend: "claude-code", cwd: dir };
  }
  // 275 批：夹具注册表带一条 lanePolicy 暂停说明（顺序测试用它；其他用例不受影响
  // ——目标车道相同）。
  writeFileSync(registryPath, JSON.stringify({
    lanePolicy: { "fixture-lane": { dispatchHold: "Owner 夹具暂停说明" } },
    laneOverrides,
    agents,
  }), "utf8");
  return registryPath;
}

function fakeBackendFactory(capture) {
  return {
    supportsRoleContract: true, sessionOutlivesProcess: false,
    // b158a：生效车道表给条目补上 model（夹具车道带 model.id）→ 派发会走
    // validateAgentPolicy 门，假 backend 补声明。
    validateAgentPolicy() {},
    async spawn(agent) {
      capture.spawned += 1;
      return {
        backend: "zcode", backendSessionId: "s1", messageId: "m1", admittedSeq: 5,
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
      };
    },
    defaultBinary() { return "node"; }, credentialEnvNames: () => [],
  };
}

async function withCapturedConsole(fn) {
  const stderr = [];
  const stdout = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (...a) => { stderr.push(a.join(" ")); };
  console.log = (...a) => { stdout.push(a.join(" ")); };
  try {
    await fn();
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
  return { stderr, stdout };
}

function baseConfig(dir, registryPath, over = {}) {
  return {
    registry: registryPath,
    runDir: join(dir, "runs"),
    // 句柄按本次请求的车道表合成（暂停映射是句柄的一部分）：注入面转发同一份表。
    readRegistry: async (_p, lanesDoc) => readRegistry(registryPath, lanesDoc),
    loadLanesConfigFn: () => LANES,
    laneRulesFn: () => FAKE_RULES,
    laneFactsLineFn: () => null,
    ...over,
  };
}

test("156 CLI stderr：规则一行指针带 [wao] 前缀、在车道事实行之前；派发照常", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-err-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const capture = { spawned: 0 };
    const cfg = baseConfig(dir, registryPath, {
      backendFor: () => fakeBackendFactory(capture),
      laneFactsLineFn: () => "所选车道事实（只陈列，不是推荐）：fixture-lane · 夹具",
    });
    const { stderr } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", "# 夹具任务\n正文"], cfg);
    });
    const pointerLine = `[wao] Owner 规则 ${FIXTURE_RULES.length} 条；${RULES_HINT}`;
    assert.ok(stderr.includes(pointerLine), "规则行=一行指针（条数 + 全文去向）");
    for (const rule of FIXTURE_RULES) {
      assert.ok(!stderr.some((l) => l.includes(rule)), "规则原文不再逐条打印");
    }
    assert.ok(stderr.some((l) => l.includes(`此刻（北京时间 周四 15:00；${HOLIDAYS_NOTE}）`)), "此刻行带节假日口径（同一常量）");
    const factsIdx = stderr.findIndex((l) => l.includes("所选车道事实"));
    const rulesIdx = stderr.indexOf(pointerLine);
    assert.ok(rulesIdx >= 0 && factsIdx > rulesIdx, "规则指针在车道事实行之前");
    assert.equal(capture.spawned, 1, "派发照常完成（fail-degrade 不拦截）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 修正一 CLI stderr：顺序与 consult run 一致——规则指针 → 暂停说明行 → 所选车道事实行", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-order-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const capture = { spawned: 0 };
    const cfg = baseConfig(dir, registryPath, {
      backendFor: () => fakeBackendFactory(capture),
      // 275 批：暂停原话在注册表 lanePolicy（writeRegistry 写它），车道表不再携带。
      laneFactsLineFn: () => "所选车道事实（只陈列，不是推荐）：fixture-lane · 夹具",
    });
    const { stderr } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", "# 夹具任务\n正文"], cfg);
    });
    const rulesIdx = stderr.findIndex((l) => l.includes("Owner 规则"));
    const holdIdx = stderr.findIndex((l) => l.includes("dispatchHold="));
    const factsIdx = stderr.findIndex((l) => l.includes("所选车道事实"));
    assert.ok(rulesIdx >= 0, "规则指针在场");
    assert.ok(holdIdx > rulesIdx, `暂停说明行在规则指针之后（rules=${rulesIdx}, hold=${holdIdx}）`);
    assert.ok(factsIdx > holdIdx, `所选车道事实行在暂停说明之后（hold=${holdIdx}, facts=${factsIdx}）`);
    assert.equal(capture.spawned, 1, "派发照常完成");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 CLI stderr：构造降级 → 恰一行不可用行；仍不阻塞派发", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-deg-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const capture = { spawned: 0 };
    const cfg = baseConfig(dir, registryPath, {
      backendFor: () => fakeBackendFactory(capture),
      laneRulesFn: () => DEGRADED_RULES,
    });
    const { stderr } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", "t"], cfg);
    });
    const degradedLines = stderr.filter((l) => l.includes("车道规则不可用"));
    assert.equal(degradedLines.length, 1, "恰一行不可用行");
    assert.ok(degradedLines[0].startsWith("[wao] "), "[wao] 前缀");
    assert.equal(capture.spawned, 1, "派发照常完成");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 修正一 CLI stderr：取 laneRules 那一跳抛错 → 共享降级形，派发照常", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-boom-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const capture = { spawned: 0 };
    const cfg = baseConfig(dir, registryPath, {
      backendFor: () => fakeBackendFactory(capture),
      laneRulesFn: () => { throw new Error("laneRules boom"); },
    });
    const { stderr } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", "# 夹具任务\n正文"], cfg);
    });
    const degradedLines = stderr.filter((l) => l.includes("车道规则不可用"));
    assert.equal(degradedLines.length, 1, "恰一行不可用行（共享降级形，不在出口拼装）");
    assert.ok(degradedLines[0].includes("ownerRules 读不出或不合法"), "同一固定原因串");
    assert.equal(capture.spawned, 1, "派发照常完成");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("第 260 批: CLI 派发面给出 requireCommands × backend 提示（前台/后台同一句），只提示不拒绝", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-260-cli-advisory-"));
  try {
    makeGitRepo(dir);
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      agents: {
        // antigravity-cli 如实声明 reportsCommandExitCode=false：这条规则通不过。
        warn_lane: {
          backend: "antigravity-cli", cwd: dir,
          scorecard: { rules: { requireCommands: ["npm test"] } },
        },
      },
    }), "utf8");

    // 前台：stderr 一行同形 advisory（[wao] 前缀），派发照常完成。
    const capture = { spawned: 0 };
    const cfg = baseConfig(dir, registryPath, { backendFor: () => fakeBackendFactory(capture) });
    const { stderr } = await withCapturedConsole(async () => {
      await runCommand(["warn_lane", "--prompt", "t"], cfg);
    });
    const lines = stderr.filter((l) => l.includes("requireCommands"));
    assert.equal(lines.length, 1, "恰一行提示（只提示、不拒绝）");
    assert.ok(lines[0].startsWith("[wao] advisory: "), "形制同其它派发 advisory");
    assert.match(lines[0], /reportsCommandExitCode/);
    assert.equal(capture.spawned, 1, "派发照常进行");

    // 后台：dispatchRun 结果里的同一句进 stderr；JSON 回执键集不变。
    const bgCfg = baseConfig(dir, registryPath, {
      dispatchRunFn: async () => ({
        accepted: true, runId: "run_260_cli_bg", agentId: "warn_lane", transcriptPath: "/x.jsonl",
        scorecardAdvisory: "warn_lane 配了 scorecard.rules.requireCommands（backends 无退出码证据）",
      }),
    });
    const bg = await withCapturedConsole(async () => {
      await runCommand(["warn_lane", "--background", "--prompt", "t"], bgCfg);
    });
    assert.ok(bg.stderr.some((l) => l.startsWith("[wao] advisory: ") && l.includes("requireCommands")),
      "后台派发的回执同样带这句提示");
    const parsed = JSON.parse(bg.stdout.join("\n"));
    assert.equal("scorecardAdvisory" in parsed, false, "CLI JSON 回执键集不变（提示只走 stderr）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 CLI --background JSON：label + laneRules 进结果；note 末尾带命名短提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-bg-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const dispatchCalls = [];
    const cfg = baseConfig(dir, registryPath, {
      dispatchRunFn: async (input) => {
        dispatchCalls.push(input);
        return { accepted: true, runId: "run_156_bg", agentId: "fixture-lane", transcriptPath: "/x.jsonl" };
      },
    });
    const { stdout, stderr } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--background", "--prompt", "# 夹具任务\n正文"], cfg);
    });
    assert.equal(dispatchCalls.length, 1, "后台派发恰好一次");
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.background, true);
    assert.equal(parsed.label, "[fixture-lane] 夹具任务", "label=[车道] 任务名（标题去 # 记号）");
    assert.deepEqual(parsed.laneRules, FAKE_RULES, "laneRules 进 JSON（与 stderr 同一构造产物）");
    assert.ok(parsed.note.includes("wao runs wait <runId> --until-settled"), "note 仍带等待半句");
    assert.ok(parsed.note.endsWith(" （后台任务可命名 [fixture-lane] 夹具任务）"), `note 末尾命名短提示: ${parsed.note}`);
    assert.ok(!/codex|claude\s+code|cursor|zcode/i.test(parsed.note), "提示不写宿主名");
    // stderr 也带规则指针（启动前，同一时点）。
    assert.ok(stderr.some((l) => l.includes(`Owner 规则 ${FIXTURE_RULES.length} 条；${RULES_HINT}`)), "stderr 规则指针在场");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 CLI --background JSON：无标题退回 runId", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-bg2-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const cfg = baseConfig(dir, registryPath, {
      dispatchRunFn: async () => ({ accepted: true, runId: "run_156_bg_fallback", agentId: "fixture-lane", transcriptPath: "/x.jsonl" }),
    });
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--background", "--prompt", "---"], cfg);
    });
    const parsed = JSON.parse(stdout.join("\n"));
    assert.equal(parsed.label, "[fixture-lane] run_156_bg_fallback", "取不到标题退回 runId");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 CLI 前台：文本格式带 label: 一行；--format json 带 laneRules 不带 label", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-fg-"));
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const capture = { spawned: 0 };
    const cfg = baseConfig(dir, registryPath, { backendFor: () => fakeBackendFactory(capture) });
    const { stdout } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", "# 夹具任务\n正文"], cfg);
    });
    const labelLines = stdout.filter((l) => l.startsWith("label: "));
    assert.equal(labelLines.length, 1, "文本格式恰一行 label");
    assert.equal(labelLines[0], "label: [fixture-lane] 夹具任务");

    const { stdout: jsonOut } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", "# 夹具任务\n正文", "--format", "json"], cfg);
    });
    const parsed = JSON.parse(jsonOut.join("\n"));
    assert.deepEqual(parsed.laneRules, FAKE_RULES, "前台 JSON 带 laneRules");
    assert.equal("label" in parsed, false, "label 不进前台 JSON（归 --background 与 MCP 回执）");
    assert.equal(capture.spawned, 2, "两次前台派发照常完成");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("156 修正一 CLI：label 与 Owner 看板同一条脱敏链（无令牌形状的环境秘密原值也遮住）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-156-cli-redact-"));
  const prev = process.env.WAO_TEST_API_KEY;
  const secret = "plain-secret-15";
  process.env.WAO_TEST_API_KEY = secret;
  try {
    makeGitRepo(dir);
    const registryPath = writeRegistry(dir, ["fixture-lane"]);
    const prompt = `# 修 ${secret} 的部署\n正文`;
    const boardTitle = deriveOwnerTitle(prompt, createSecretRedactor(process.env).redactString);
    assert.ok(boardTitle.includes("[REDACTED:WAO_TEST_API_KEY]"), "前提：看板遮住原值");
    const cfg = baseConfig(dir, registryPath, {
      dispatchRunFn: async () => ({
        accepted: true, runId: "run_156_redact", agentId: "fixture-lane", transcriptPath: "/x.jsonl",
      }),
    });
    const { stdout: bgOut } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--background", "--prompt", prompt], cfg);
    });
    const bg = JSON.parse(bgOut.join("\n"));
    assert.equal(bg.label, `[fixture-lane] ${boardTitle}`, "后台 JSON 的 label 与看板逐字相同");
    assert.ok(!bg.label.includes(secret), "秘密原值不进 label");
    assert.ok(bg.note.includes(boardTitle), "命名提示引用的是同一份遮住后的 label");

    // 前台文本面的 label: 行同一条链。
    const capture = { spawned: 0 };
    const fgCfg = baseConfig(dir, registryPath, { backendFor: () => fakeBackendFactory(capture) });
    const { stdout: fgOut } = await withCapturedConsole(async () => {
      await runCommand(["fixture-lane", "--prompt", prompt], fgCfg);
    });
    const labelLine = fgOut.find((l) => l.startsWith("label: "));
    assert.equal(labelLine, `label: [fixture-lane] ${boardTitle}`, "CLI 文本行与看板逐字相同");
    assert.ok(!labelLine.includes(secret), "CLI 文本行不出现秘密原值");
  } finally {
    if (prev === undefined) delete process.env.WAO_TEST_API_KEY;
    else process.env.WAO_TEST_API_KEY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
