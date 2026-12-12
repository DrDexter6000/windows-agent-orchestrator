// test/isolation-infra/onboarding.test.js
//
// 第 160 批（第二段）：onboarding 改读车道表、写新格式（laneOverrides + agents）。
// 模板退役后本文件只覆盖仍在产品里的行为：
//   - 候选来自 config/lanes.json（不再读模板）；
//   - --apply 无私有注册表 → 写新格式（只含 laneOverrides + 空 agents）；
//   - 已有新格式 → 加/保留该车道，其他覆盖与自包含条目原样不动；
//   - 已有旧格式 → 拒绝并给迁移命令（零写入）；
//   - 不写占位值：zcode 缺 binary、kimi 缺本地回环端点 → 拒绝并点名键；
//   - --endorse-worker 按 caseId = 车道 id 写 manualOverride；
//   - 纯函数/渲染面（候选、建议矩阵、验收文案、显示宽）不回归。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import {
  buildCandidateList,
  buildMcpSnippet,
  buildAcceptance,
  buildRecommendations,
  emptyRecommendations,
  planLaneOnboarding,
  runOnboarding,
  MAX_CANDIDATES,
  displayWidth,
  defaultOnboardingWriter,
} from "../../src/application/onboarding.js";
import { renderHuman, renderHostGuideBlock } from "../../src/commands/onboarding.js";
import { probeMachineWiring } from "../../src/backends/factory.js";
import { isTrustedLoopbackServeUrl } from "../../src/backends/kimiWeb.js";
import { ZCODE_STANDARD_BINARY_PATHS } from "../../src/backends/zcode.js";
import { LOAD_BEARING_ENV_BY_BACKEND, resolveLoadBearingEnvFull } from "../../src/application/loadBearingEnv.js";

const ROOT = process.cwd();

const LANES = Object.freeze({
  ok: true,
  path: "<fixture lanes>",
  sha256: "a".repeat(64),
  issues: [],
  rolesHint: [],
  lanes: [
    { id: "glm-flash", backend: "zcode", model: { id: "bigmodel-api/GLM-5.3-Flash" }, wiring: { sessionReuse: "lead_workspace" }, certification: { profile: "delta" } },
    { id: "sol", backend: "codex", model: { id: "gpt-6.2-sol" }, reasoning: { effort: "medium" }, wiring: { cwd: "." }, certification: { profile: "strict" } },
    { id: "astra", backend: "codex", model: { id: "gpt-6.2-astra" }, reasoning: { effort: "high" }, wiring: {}, certification: { profile: "strict" } },
    { id: "kimi", backend: "kimi-web", model: { id: "kimi-code/k3.1-pro" }, wiring: { tokenEnv: "KIMI_WEB_TOKEN" }, certification: { profile: "delta" } },
    { id: "deepseek-pro", backend: "deepseek-acp", model: { id: "deepseek-v4-pro", providerID: "deepseek-official" }, reasoning: { effort: "high" }, wiring: { credentialEnv: "DEEPSEEK_API_KEY" }, certification: { profile: "delta" } },
  ],
});

function tempDir(name) {
  return mkdtempSync(join(tmpdir(), `wao-onboarding-${name}-`));
}


/** 与 onboarding 同构的探测：isFileFn + 承重声明/解析器注入通用能力。 */
function probeLane(agent, { isFile = () => false, processEnv = {}, userEnv = {} } = {}) {
  const decls = LOAD_BEARING_ENV_BY_BACKEND.get(agent.backend) ?? [];
  return probeMachineWiring(agent, {
    isFileFn: (p) => isFile(p),
    processEnv,
    loadBearingEnvDecls: decls,
    resolveLoadBearingEnvFull,
    userEnvValues: new Map(Object.entries(userEnv)),
  });
}

// ── 纯函数：候选 / 建议矩阵 / 快照文本 ───────────────────────────────────────

test("buildCandidateList: 只枚举 id/backend/model，无注释键、有帽", () => {
  const list = buildCandidateList({ agents: { a: { backend: "x", model: { id: "m" }, _comment: "c" } } });
  assert.deepEqual(list, [{ id: "a", backend: "x", model: "m" }]);
  const many = Object.fromEntries(Array.from({ length: MAX_CANDIDATES + 5 }, (_, i) => [`a${i}`, {}]));
  assert.equal(buildCandidateList({ agents: many }).length, MAX_CANDIDATES, "枚举有帽");
  assert.deepEqual(buildCandidateList({ agents: [] }), [], "agents 不是对象 → 空表");
});

test("buildRecommendations: 车道 wiring 推导 CLI/凭据面；探测失败降级 unknown（不抛）；同名字探测只跑一次", async () => {
  const probes = { cli: 0, key: 0 };
  const probeEnv = {
    hasCli: async (name) => { probes.cli += 1; return name === "codex" ? true : "unknown"; },
    hasKeyEnv: async (name) => { probes.key += 1; return name === "DEEPSEEK_API_KEY" ? "process_env" : "missing"; },
  };
  const { rows, advisory } = await buildRecommendations(
    [{ id: "sol", backend: "codex", model: "gpt-6.2-sol" }],
    { agents: { sol: { backend: "codex", model: { id: "gpt-6.2-sol" } } } },
    probeEnv,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].readyState, "login_based", "CLI 在场、无凭据声明 → login_based");
  assert.equal(advisory, "推荐按你当前环境探测结果给出，最终选择权在你（不自动选择、不写配置）");
  const failing = await buildRecommendations(
    [{ id: "sol", backend: "codex", model: "gpt-6.2-sol" }],
    { agents: { sol: { backend: "codex" } } },
    { hasCli: async () => { throw new Error("probe down"); }, hasKeyEnv: async () => "unknown" },
  );
  assert.equal(failing.rows[0].readyState, "unknown", "探测抛错 → unknown，绝不抛");
  await buildRecommendations(
    [{ id: "p", backend: "deepseek-acp", model: "m" }, { id: "q", backend: "deepseek-acp", model: "m" }],
    { agents: { p: { backend: "deepseek-acp", credentialEnv: "DEEPSEEK_API_KEY" }, q: { backend: "deepseek-acp", credentialEnv: "DEEPSEEK_API_KEY" } } },
    probeEnv,
  );
  assert.equal(probes.cli, 2, "两条声明的 backend（codex 两次行）各探一次——不同 id 的 cli 名在 memo 里是同一键");
});

test("emptyRecommendations/displayWidth/buildMcpSnippet/buildAcceptance 保留既定形状", () => {
  assert.deepEqual(emptyRecommendations().rows, []);
  assert.equal(displayWidth("ab中"), 4);
  const snippet = buildMcpSnippet({ installRoot: ROOT });
  assert.ok(snippet.mcpServers.wao.args.some((a) => a.endsWith("src/mcp/stdio.js")));
  assert.ok(Array.isArray(buildAcceptance().branches) && buildAcceptance().branches.length >= 4);
});

// ── 写入计划（不写占位值）───────────────────────────────────────────────────

test("planLaneOnboarding: 未知 id → 固定文案（不回显输入）；已有新格式原样保留", () => {
  const bad = planLaneOnboarding({ lanesDoc: LANES, agentId: "ghost<script>", existsFn: () => false });
  assert.equal(bad.ok, false);
  assert.ok(!bad.reason.includes("ghost"), "不回显用户输入");
  assert.match(bad.reason, /not a lane/);

  const existing = {
    laneOverrides: { sol: { cwd: "D:/work" } },
    agents: { my_exp: { backend: "codex", cwd: "." } },
    certification: { matrix: [{ agentId: "my_exp", drills: ["sentinel"] }] },
  };
  const plan = planLaneOnboarding({ lanesDoc: LANES, agentId: "astra", existingDoc: existing, existsFn: () => false });
  assert.equal(plan.ok, true);
  assert.equal(plan.added, true);
  assert.deepEqual(plan.doc.laneOverrides.sol, { cwd: "D:/work" }, "已有覆盖原样保留");
  assert.deepEqual(plan.doc.agents.my_exp, { backend: "codex", cwd: "." }, "自包含条目原样保留");
  assert.deepEqual(plan.doc.laneOverrides.astra, {}, "新车道写入空覆盖（即启用）");
  assert.deepEqual(plan.doc.certification, existing.certification, "矩阵块不动");
});

test("planLaneOnboarding + factory 探测: zcode 缺 binary → 拒绝并点名键（文档位置）；标准位置找到文件才写", () => {
  const lane = LANES.lanes.find((l) => l.id === "glm-flash");
  const composed = { ...lane, cwd: "." };
  const missingProbe = probeLane(composed, { isFile: (p) => p.startsWith("C:/cfg/") });
  const missing = planLaneOnboarding({ lanesDoc: LANES, agentId: "glm-flash", machineProbe: missingProbe });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingKeys, ["binary"]);
  assert.match(missing.reason, /binary/);
  assert.match(missing.reason, /docs\/usage\/lanes\.md/);

  const foundPath = ZCODE_STANDARD_BINARY_PATHS[0];
  // PERSONAL 与 BUILTIN 都在子进程继承集合里（TD-330）：条目 env 给出两者时，
  // 证明"能解析到真实文件就不写 env 覆盖"。
  const foundProbe = probeLane({
    ...composed,
    env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "C:/cfg/builtin.json", ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "C:/cfg/personal.json" },
  }, {
    isFile: (p) => p === foundPath || p.startsWith("C:/cfg/"),
  });
  const found = planLaneOnboarding({ lanesDoc: LANES, agentId: "glm-flash", machineProbe: foundProbe });
  assert.equal(found.ok, true);
  assert.equal(found.doc.laneOverrides["glm-flash"].binary, foundPath);
  assert.equal(found.doc.laneOverrides["glm-flash"].env, undefined, "能解析到真实文件的承重 env 不写覆盖");
  assert.deepEqual(found.machine.unreadyNames ?? [], [], "已就绪");
});

test("planLaneOnboarding: kimi 缺可信本地端点 → 拒绝（不替用户编端口）；严格回环判定", async () => {
  const lane = LANES.lanes.find((l) => l.id === "kimi");
  const missingProbe = probeLane({ ...lane, cwd: "." });
  assert.deepEqual(missingProbe.missingKeys, ["serveUrl"]);
  const missing = planLaneOnboarding({ lanesDoc: LANES, agentId: "kimi", machineProbe: missingProbe });
  assert.equal(missing.ok, false);
  assert.deepEqual(missing.missingKeys, ["serveUrl"]);
  assert.match(missing.reason, /serveUrl/);
  // 伪装域名不是回环：
  for (const bad of ["http://localhost.attacker.example", "http://127.0.0.1.nip.io", "http://127.0.0.1.evil", "ftp://localhost", "http://user:pw@127.0.0.1", "not-a-url"]) {
    assert.equal(isTrustedLoopbackServeUrl(bad), false, bad + " 不是可信回环");
  }
  for (const good of ["http://127.0.0.1:58628", "https://localhost:58628", "http://[::1]:58628", "http://LOCALHOST:1"]) {
    assert.equal(isTrustedLoopbackServeUrl(good), true, good + " 是可信回环");
  }
  const invalidProbe = probeLane({ ...lane, cwd: ".", serveUrl: "http://127.0.0.1.nip.io" }, {});
  assert.deepEqual(invalidProbe.invalidKeys, ["serveUrl"]);
  const invalid = planLaneOnboarding({ lanesDoc: LANES, agentId: "kimi", machineProbe: invalidProbe });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.invalidKeys, ["serveUrl"]);
  const okProbe = probeLane({ ...lane, cwd: ".", serveUrl: "http://127.0.0.1:58628" }, {});
  const ok = planLaneOnboarding({ lanesDoc: LANES, agentId: "kimi", machineProbe: okProbe });
  assert.equal(ok.ok, true);
});

test("factory 本机值探测：按子进程实际继承集合判断承重环境变量（条目 env 可用；BUILTIN/PERSONAL 同族继承）", () => {
  const lane = LANES.lanes.find((l) => l.id === "glm-flash");
  const composed = { ...lane, cwd: ".", binary: "C:/zcode/zcode.cjs" };
  // 条目 env 里能解析到真实文件 → 就绪；不写 env 覆盖。
  const fromAgentEnv = probeLane(
    { ...composed, env: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "C:/cfg/b.json", ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "C:/cfg/p.json" } },
    { isFile: () => true },
  );
  assert.deepEqual(fromAgentEnv.unreadyNames, []);
  assert.deepEqual(fromAgentEnv.values, {}, "承重 env 不写覆盖");
  // BUILTIN 在进程环境里 = 子进程会继承 → 就绪；PERSONAL 不在进程环境里 → 未就绪。
  const builtinInProc = probeLane(composed, {
    isFile: () => true,
    processEnv: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "C:/cfg/b.json" },
  });
  assert.deepEqual(builtinInProc.unreadyNames, ["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]);
  const personalInProc = probeLane(composed, {
    isFile: () => true,
    processEnv: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "C:/cfg/p.json" },
  });
  assert.deepEqual(personalInProc.unreadyNames, ["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"],
    "PERSONAL 也在 buildChildEnv 的继承集合里 → 进程环境算");
  // User 作用域同理：两者都在继承集合里——BUILTIN 只给 User 值时 PERSONAL 仍缺，反之亦然。
  const builtinUser = probeLane(composed, {
    isFile: () => true,
    userEnv: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "C:/cfg/user-b.json" },
  });
  assert.deepEqual(builtinUser.unreadyNames, ["ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"]);
  const personalUser = probeLane(composed, {
    isFile: () => true,
    userEnv: { ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: "C:/cfg/user-p.json" },
  });
  assert.deepEqual(personalUser.unreadyNames, ["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"],
    "PERSONAL 从 User 作用域也能解析");
  // 路径是目录（isFile=false）→ 未就绪，即使值在场。
  const dirPath = probeLane(composed, {
    isFile: () => false,
    processEnv: { ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: "C:/cfg/b.json" },
  });
  assert.equal(dirPath.unreadyNames.length, 2, "文件检查只认真实文件（目录不算）");
});

// ── runOnboarding（真实临时目录）────────────────────────────────────────────

test("runOnboarding: 无选择 → needs-selection（候选来自车道表，零写入）", async () => {
  const dir = tempDir("select");
  try {
    const target = join(dir, "agents.json");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      probeEnv: { hasCli: async () => "unknown", hasKeyEnv: async () => "unknown" },
    });
    assert.equal(result.outcome, "needs-selection");
    assert.deepEqual(result.candidates.map((c) => c.id), ["glm-flash", "sol", "astra", "kimi", "deepseek-pro"]);
    assert.equal(existsSync(target), false, "零写入");
    assert.ok(result.recommendations.rows.length === 5, "矩阵一车一行");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runOnboarding --apply: 无私有注册表 → 写新格式（只含 laneOverrides + 空 agents）", async () => {
  const dir = tempDir("apply-new");
  try {
    const target = join(dir, "agents.json");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      apply: true, agentId: "sol",
      probeEnv: { hasCli: async () => true, hasKeyEnv: async () => "missing" },
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    assert.equal(result.writes.registry, true);
    const written = JSON.parse(readFileSync(target, "utf8"));
    assert.deepEqual(Object.keys(written).sort(), ["agents", "laneOverrides"]);
    assert.deepEqual(written.laneOverrides, { sol: {} }, "启用车道只写空覆盖（车道 wiring 已含 cwd；{}=启用）");
    assert.deepEqual(written.agents, {});
    // 备份：首次写入没有原文件 → 不产生备份。
    assert.equal(existsSync(`${target}.wao-migrate.lock`), false, "锁已释放");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runOnboarding --apply: 已有新格式 → 追加车道并保留其他覆盖/自包含条目/注释", async () => {
  const dir = tempDir("apply-existing");
  try {
    const target = join(dir, "agents.json");
    const before = {
      _comment: "keep me",
      laneOverrides: { sol: { cwd: "D:/work" } },
      agents: { my_exp: { backend: "codex", cwd: "." } },
      certification: { matrix: [{ agentId: "my_exp", drills: ["sentinel"] }] },
    };
    writeFileSync(target, JSON.stringify(before, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      apply: true, agentId: "astra",
      probeEnv: { hasCli: async () => "unknown", hasKeyEnv: async () => "unknown" },
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    const after = JSON.parse(readFileSync(target, "utf8"));
    assert.equal(after._comment, "keep me");
    assert.deepEqual(after.laneOverrides.sol, { cwd: "D:/work" });
    assert.deepEqual(after.laneOverrides.astra, {});
    assert.deepEqual(after.agents.my_exp, before.agents.my_exp);
    assert.deepEqual(after.certification, before.certification);
    // 已有备份（同目录、不同名、完整逐字节）：
    const backups = readdirSync(dir);
    assert.ok(backups.some((f) => f.startsWith("agents.json.bak-")), "写前逐字节备份");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 275 批：私有注册表顶层的个人设定两键（ownerRules / lanePolicy）在 onboarding
// 改写（--apply 追加车道）后必须原样保留——它们是 Owner 的个人设定，改写不丢。
test("runOnboarding --apply: ownerRules/lanePolicy 两键原样保留（275 批）", async () => {
  const dir = tempDir("apply-personal-keys");
  try {
    const target = join(dir, "agents.json");
    const ownerRules = ["规则一：非高峰优先", "规则二：越级写理由"];
    const lanePolicy = {
      sol: { costTier: 0.5, dispatchHold: "调试中，暂勿派发" },
      kimi: { costTier: 4 },
    };
    writeFileSync(target, JSON.stringify({
      ownerRules,
      lanePolicy,
      laneOverrides: { sol: { cwd: "D:/work" } },
      agents: {},
    }, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      apply: true, agentId: "astra",
      probeEnv: { hasCli: async () => "unknown", hasKeyEnv: async () => "unknown" },
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    const after = JSON.parse(readFileSync(target, "utf8"));
    assert.deepEqual(after.ownerRules, ownerRules, "ownerRules 原样保留");
    assert.deepEqual(after.lanePolicy, lanePolicy, "lanePolicy 原样保留");
    assert.deepEqual(after.laneOverrides.astra, {}, "追加的车道照常写入");
    // 已启用车道再跑 --apply（不改写文件）同样不碰两键：原文件逐字节不动。
    const beforeBytes = readFileSync(target, "utf8");
    const again = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      apply: true, agentId: "astra",
      probeEnv: { hasCli: async () => "unknown", hasKeyEnv: async () => "unknown" },
    });
    assert.equal(again.outcome, "already-enabled", again.reason ?? "");
    assert.equal(readFileSync(target, "utf8"), beforeBytes, "已启用路径不触碰文件");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runOnboarding --apply: 已有旧格式 → 拒绝并给迁移命令（原文件逐字节不动）", async () => {
  const dir = tempDir("legacy");
  try {
    const target = join(dir, "agents.json");
    const legacy = JSON.stringify({ agents: { sol: { backend: "codex", cwd: "." } } }, null, 2) + "\n";
    writeFileSync(target, legacy, "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      apply: true, agentId: "sol",
      probeEnv: { hasCli: async () => "unknown", hasKeyEnv: async () => "unknown" },
    });
    assert.equal(result.outcome, "refused");
    assert.match(result.reason, /registry_migration_required/);
    assert.match(result.reason, /registry-lane-overrides\.mjs/);
    assert.equal(readFileSync(target, "utf8"), legacy, "原文件一字不动");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runOnboarding --endorse-worker: manualOverride 记在 caseId=车道 id 的 case 与席位键上", async () => {
  const dir = tempDir("endorse");
  try {
    const summary = join(dir, "summary.json");
    writeFileSync(summary, JSON.stringify({
      ledgerKeySpace: "lane-v1",
      cases: [
        { agentId: "sol", caseId: "sol", certification: { status: "conditional" } },
        { agentId: "sol", caseId: "old-label", certification: { status: "conditional" } },
        { agentId: "astra", caseId: "astra", certification: { status: "conditional" } },
      ],
      workers: {},
    }, null, 2), "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: summary, endorseWorker: "sol", agentId: "sol",
      probeEnv: { hasCli: async () => "unknown", hasKeyEnv: async () => "unknown" },
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    assert.equal(result.writes.endorsement, true);
    const after = JSON.parse(readFileSync(summary, "utf8"));
    const target = after.cases.find((c) => c.agentId === "sol" && c.caseId === "sol");
    assert.equal(target.manualOverride, "cleared");
    const untouched = after.cases.find((c) => c.caseId === "old-label");
    assert.equal(untouched.manualOverride, undefined, "同 agent 的其他 caseId 不被改");
    assert.equal(after.workers.sol.manualOverride, "cleared", "席位键通道保留（认证门读取）");
    assert.equal(after.cases.find((c) => c.agentId === "astra").manualOverride, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// 275 续修二收口：暂停说明住私有注册表——注册表读不出时"谁被暂停"未知，
// 人读输出如实点名（--json 的 panelSourceUnreadable 已带同一事实，不加新字段）。
test("runOnboarding 预览：注册表读不出 → panelSourceUnreadable + 暂停未知一句（人读与 --json 同源）", async () => {
  const dir = tempDir("panel-hold-unknown");
  try {
    const target = join(dir, "agents.json");
    writeFileSync(target, "{ 这不是 JSON", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
    });
    assert.equal(result.panelSourceUnreadable, true, "--json 面：panelSourceUnreadable=true（暂停未知）");
    const text = renderHuman(result);
    assert.match(text, /注册表读不出，暂停说明未知——名单里可能有暂停的车道/, "人读面点名暂停未知");
    assert.match(text, /私有 registry 读取失败/, "原有来源标注仍在");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("runOnboarding: 车道表不可用 → error（不是空候选成功面）", async () => {
  const dir = tempDir("lanes-bad");
  try {
    const result = await runOnboarding({
      lanesDoc: { ok: false, path: "<x>", sha256: null, lanes: [], issues: ["bad"] },
      installRoot: ROOT,
      targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: join(dir, "summary.json"),
    });
    assert.equal(result.outcome, "error");
    assert.match(result.reason, /lanes\.json/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 渲染面：人类输出与 --json 同源（验收文案、车道矩阵）──────────────────────

/** 下一步指向只在车道启用后印；接线片段与验收长文人读面一律不印（--json 带全）。 */
function assertNextSteps(text, expected) {
  assert.equal(/§4c[\s\S]*mcp bind --host <宿主> --cwd <目标项目>/.test(text), expected, text);
  for (const re of [/MCP chain:/, /"mcpServers"/, /registration examples/]) assert.ok(!re.test(text), String(re));
}

test("renderHuman: needs-selection 与 selected 分支打印车道矩阵/分级块（模板措辞不再出现）", async () => {
  const dir = tempDir("render");
  try {
    const needs = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: join(dir, "summary.json"),
    });
    const text = renderHuman(needs);
    for (const lane of LANES.lanes) {
      assert.equal(text.split("\n").filter((l) => l.trim().startsWith(`${lane.id} `)).length, 1, `${lane.id} 只列一次`);
    }
    assert.match(text, /车道矩阵与当前环境适配/);
    assert.match(text, /会审就绪（车道表/);
    assert.ok(!/agents\.example\.json/.test(text), "模板措辞不再出现");
    assertNextSteps(text, false);

    const preview = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: join(dir, "summary.json"), agentId: "astra",
    });
    assert.equal(preview.outcome, "previewed");
    const previewText = renderHuman(preview);
    assert.match(previewText, /Preview only/);
    assert.match(previewText, /会审就绪（车道表/);
    assertNextSteps(previewText, false);

    const refused = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: join(dir, "summary.json"), agentId: "ghost_lane",
    });
    assert.equal(refused.outcome, "refused");
    assert.match(renderHuman(refused), /^Reason: /m, "被拒时仍给原因");
    assertNextSteps(renderHuman(refused), false);
    assert.ok(refused.mcpSnippet && refused.acceptance, "--json 不受人读瘦身影响");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("CLI: 未知车道 → REFUSED exit 1；无选择 → NEEDS-SELECTION exit 0", () => {
  const refused = spawnSync(process.execPath, ["src/cli.js", "wao", "onboarding", "--agent", "ghost_lane"],
    { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  assert.equal(refused.status, 1, refused.stderr);
  assert.ok(!refused.stdout.includes("ghost_lane"), "不回显输入");
  const preview = spawnSync(process.execPath, ["src/cli.js", "wao", "onboarding"],
    { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /NEEDS-SELECTION/);
});

test("runOnboarding 预览：承重环境变量解析不到 → 显示未就绪并点名变量（只名字，不写占位）", async () => {
  const dir = tempDir("unready");
  try {
    const target = join(dir, "agents.json");
    const foundPath = ZCODE_STANDARD_BINARY_PATHS[0];
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), agentId: "glm-flash",
      // 只让标准安装位置的 binary 存在；承重配置文件都不存在。
      fs: {
        existsSync: () => false,
        isFile: (p) => p === foundPath || p.startsWith("C:/cfg/"),
        readFile: async () => { throw new Error("absent"); },
      },
      writeOptions: { userEnvReader: async () => undefined },
    });
    assert.equal(result.outcome, "previewed", result.reason ?? "");
    assert.deepEqual(result.machineWiring.unreadyNames.sort(), ["ZCODE_BUILTIN_PROVIDER_CONFIG_FILE", "ZCODE_PERSONAL_PROVIDER_CONFIG_FILE"].sort());
    assert.deepEqual(result.plan.writtenKeys, ["binary"], "不写 env 占位、只写核实过的 binary（plan 只给键名）");
    assert.deepEqual(result.plan.laneIds, ["glm-flash"]);
    const text = renderHuman(result);
    assert.match(text, /本机值未就绪/);
    assert.ok(text.includes("ZCODE_BUILTIN_PROVIDER_CONFIG_FILE"), "点名缺的变量");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("onboarding 输出不带私有值：预览/--apply/未知 id 三条路径都不含其它条目的合成哨兵", () => {
  const dir = tempDir("sentinel");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: {},
      agents: { other_exp: { backend: "codex", cwd: "D:/SENTINEL_CWD", env: { SENTINEL_ENV_VALUE: "SENTINEL_ENV_VALUE" }, args: ["--SENTINEL_ARG"] } },
    }, null, 2) + "\n", "utf8");
    const run = (args) => spawnSync(process.execPath, ["src/cli.js", "wao", "onboarding", "--json", "--registry", registryPath, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
    for (const args of [["--agent", "sol"], ["--agent", "astra", "--apply"], ["--agent", "ghost_lane"]]) {
      const r = run(args);
      const combined = (r.stdout ?? "") + (r.stderr ?? "");
      for (const sentinel of ["SENTINEL_CWD", "SENTINEL_ENV_VALUE", "SENTINEL_ARG"]) {
        assert.ok(!combined.includes(sentinel), "输出泄露私有值: " + sentinel + " args=" + args.join(" "));
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 终审 I2：buildAcceptance 真值合同（三个 MCP 步骤 + PASS 判据 + 四个恢复分支 + accepted≠PASS）", () => {
  const a = buildAcceptance();
  assert.deepEqual(a.chain.map((s) => s.step), ["lead_preflight", "run_dispatch", "run_await_result"]);
  assert.ok(a.pass.facts.length >= 3, "PASS 需同时成立的事实");
  assert.deepEqual(a.branches.map((b) => b.key), ["host-not-invoked", "transport-unknown", "workspace/preflight", "provider/runtime"]);
  assert.match(a.pass.facts.join(" ").toLowerCase(), /completed|assistant/);
  assert.equal(a.pass.acceptedIsNotPass, true, "accepted≠PASS 的区分在 acceptance 合同里");
});

test("160 终审 I2：--host 指引覆盖已知宿主；未知宿主 id 带换行时转义（不伪造输出行）", async () => {
  const known = await runOnboarding({
    lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: join(tmpdir(), "wao-no-write-agents.json"),
    reliabilitySummaryPath: join(tmpdir(), "wao-no-write-summary.json"),
  });
  const block = renderHostGuideBlock("claude-code", known);
  assert.match(block, /claude/);
  assert.match(renderHostGuideBlock("codex", known), /codex mcp add wao --/, "用户级注册命令在宿主指引里");
  const evil = renderHostGuideBlock("evil\nhost", known);
  // 块本身用换行分行；要断言的是**id 注入的换行**没有原样出现（不伪造一行）。
  assert.ok(!evil.includes("evil\nhost"), "宿主 id 里的换行被转义/收敛，不伪造输出行");
  assert.match(evil, /evil/);
});

test("160 终审 I2：认证台账损坏或不是对象 → 原样不动；写失败给安全原因", async () => {
  const dir = tempDir("endorse-bad");
  try {
    const summary = join(dir, "summary.json");
    const bad = "{ not json";
    writeFileSync(summary, bad, "utf8");
    const target = join(dir, "agents.json");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: summary, endorseWorker: "sol", agentId: "sol",
    });
    assert.equal(result.outcome, "error");
    assert.match(result.reason, /unreadable/);
    assert.equal(readFileSync(summary, "utf8"), bad, "坏台账原样不动");
    assert.equal(existsSync(target), false, "台账失败不写注册表");
    // 不是对象：同样原样不动。
    writeFileSync(summary, JSON.stringify(["not", "an", "object"]), "utf8");
    const before = readFileSync(summary, "utf8");
    const second = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: summary, endorseWorker: "sol", agentId: "sol",
    });
    assert.equal(second.outcome, "error");
    assert.equal(readFileSync(summary, "utf8"), before);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 终审 D4：已启用的车道带 --apply → 已启用、未改动（不打印 Preview only）", async () => {
  const dir = tempDir("already");
  try {
    const target = join(dir, "agents.json");
    const first = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
    });
    assert.equal(first.outcome, "applied", first.reason ?? "");
    const second = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
    });
    assert.equal(second.outcome, "already-enabled", second.reason ?? "");
    const text = renderHuman(second);
    assert.match(text, /已启用，未改动/);
    assertNextSteps(renderHuman(first), true);
    assertNextSteps(text, true);
    assert.ok(!/Preview only/.test(text), "不能打印 Preview only");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S1：读入时注册表不存在、写盘前被创建 → 拒绝，新文件原样保留", async () => {
  const dir = tempDir("appeared");
  try {
    const target = join(dir, "agents.json");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
      writer: (args) => {
        writeFileSync(args.registryPath, "EXTERNALLY_CREATED\n", "utf8");
        return defaultOnboardingWriter(args);
      },
    });
    assert.equal(result.outcome, "error");
    assert.equal(readFileSync(target, "utf8"), "EXTERNALLY_CREATED\n", "新文件原样保留");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 L9：读完、写盘前注册表被编辑 → 拒绝，那次编辑还在（onboarding 级，不是原语）", async () => {
  const dir = tempDir("edited");
  try {
    const target = join(dir, "agents.json");
    const before = JSON.stringify({ laneOverrides: { astra: {} }, agents: {}, certification: { matrix: [] } }, null, 2) + "\n";
    writeFileSync(target, before, "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
      writer: (args) => {
        writeFileSync(args.registryPath, "EXTERNAL_EDIT\n", "utf8");
        return defaultOnboardingWriter(args);
      },
    });
    assert.equal(result.outcome, "error");
    assert.equal(readFileSync(target, "utf8"), "EXTERNAL_EDIT\n");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 L9：agents: [] 与 laneOverrides: [] 都拒绝且文件不变", async () => {
  const dir = tempDir("arrays");
  try {
    for (const doc of [{ agents: [], laneOverrides: { astra: {} } }, { laneOverrides: [], agents: {} }]) {
      const target = join(dir, "agents-" + Math.random().toString(36).slice(2) + ".json");
      const before = JSON.stringify(doc) + "\n";
      writeFileSync(target, before, "utf8");
      const result = await runOnboarding({
        lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
        reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
      });
      assert.ok(result.outcome === "refused" || result.outcome === "error", result.outcome);
      assert.equal(readFileSync(target, "utf8"), before, "文件不变");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S10：--apply 写回后 laneOverrides[glm-flash] 恰为 { binary: foundPath }", async () => {
  const dir = tempDir("apply-readback");
  try {
    const target = join(dir, "agents.json");
    const foundPath = ZCODE_STANDARD_BINARY_PATHS[0];
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "glm-flash",
      fs: {
        existsSync: () => false,
        isFile: (p) => p === foundPath || p.startsWith("C:/cfg/"),
        readFile: async () => { throw new Error("absent"); },
      },
      writeOptions: { userEnvReader: async () => "C:/cfg/both.json" },
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    const written = JSON.parse(readFileSync(target, "utf8"));
    assert.deepEqual(written.laneOverrides["glm-flash"], { binary: foundPath });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S10：脱敏用例断言退出码、JSON 可解析、预览不写盘；哨兵不出现", () => {
  const dir = tempDir("sentinel2");
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify({
      laneOverrides: { astra: {} },
      agents: { other_exp: { backend: "codex", cwd: "D:/SENTINEL_CWD", _comment_auth: "SENTINEL_AUTH", waitTimeout: "SENTINEL_TIMEOUT" } },
    }, null, 2) + "\n", "utf8");
    const before = readFileSync(registryPath, "utf8");
    const run = (args) => spawnSync(process.execPath, ["src/cli.js", "wao", "onboarding", "--json", "--registry", registryPath, ...args], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
    const preview = run(["--agent", "sol"]);
    assert.equal(preview.status, 0, preview.stderr);
    const parsed = JSON.parse(preview.stdout);
    assert.ok(parsed && typeof parsed === "object");
    assert.equal(readFileSync(registryPath, "utf8"), before, "预览不写盘");
    const apply = run(["--agent", "sol", "--apply"]);
    // 另一条目的非法值会被写前校验拒绝（这是设计）：两个退出码都可接受，但 JSON
    // 必须可解析，且写盘与否与退出码一致。
    assert.ok(apply.status === 0 || apply.status === 1, String(apply.status));
    assert.ok(JSON.parse(apply.stdout));
    if (apply.status === 1) assert.equal(readFileSync(registryPath, "utf8"), before, "拒绝时零写入");
    const refused = run(["--agent", "glm-flash", "--apply"]);
    assert.notEqual(refused.status, 0, "缺 binary 的拒写分支非零");
    for (const out of [preview, apply, refused]) {
      const combined = out.stdout + out.stderr;
      for (const sentinel of ["SENTINEL_CWD", "SENTINEL_AUTH", "SENTINEL_TIMEOUT"]) {
        assert.ok(!combined.includes(sentinel), "输出泄露: " + sentinel);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S10：台账写失败 → 台账原样、给出安全原因", async () => {
  const dir = tempDir("ledgerfail");
  try {
    const summary = join(dir, "summary.json");
    const before = JSON.stringify({ ledgerKeySpace: "lane-v1", cases: [], workers: {} }, null, 2);
    writeFileSync(summary, before, "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: join(dir, "agents.json"),
      reliabilitySummaryPath: summary, endorseWorker: "sol", agentId: "sol",
      fs: {
        existsSync: () => true,
        readFile: async () => before,
        writeFile: async () => { throw new Error("disk full"); },
        rename: async () => { throw new Error("disk full"); },
        unlink: async () => {},
        mkdir: async () => {},
      },
    });
    assert.equal(result.outcome, "error");
    assert.match(result.reason, /could not write the reliability summary/);
    assert.equal(readFileSync(summary, "utf8"), before, "台账原样");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 S6：已启用车道 --apply --endorse-worker → 跳过注册表写入但照常写背书", async () => {
  const dir = tempDir("endorse-enabled");
  try {
    const target = join(dir, "agents.json");
    const summary = join(dir, "summary.json");
    writeFileSync(target, JSON.stringify({ laneOverrides: { sol: {} }, agents: {}, certification: { matrix: [] } }, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: summary, apply: true, endorseWorker: "sol", agentId: "sol",
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    assert.equal(result.writes.registry, false);
    assert.equal(result.writes.endorsement, true);
    const after = JSON.parse(readFileSync(summary, "utf8"));
    assert.equal(after.workers.sol.manualOverride, "cleared");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 L9/D：矩阵已启用标记、非回环 kimi 显示端点不可用、暂停车道不算候选", async () => {
  const dir = tempDir("matrix");
  try {
    const target = join(dir, "agents.json");
    writeFileSync(target, JSON.stringify({ laneOverrides: { sol: {}, kimi: { serveUrl: "http://127.0.0.1.nip.io" } }, agents: {} }, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      writeOptions: { userEnvReader: async () => undefined },
      dispatchHolds: { kimi: "Owner 暂停说明" },
    });
    const rows = result.recommendations.rows;
    const sol = rows.find((r) => r.id === "sol");
    const kimi = rows.find((r) => r.id === "kimi");
    assert.equal(sol.enabled, true);
    assert.equal(kimi.readyState, "missing_key");
    assert.ok((kimi.invalidKeys ?? []).includes("serveUrl"));
    const text = renderHuman(result);
    assert.match(text, /·已启用/);
    assert.match(text, /端点不可用/);
    assert.ok((result.panelReadiness.held ?? []).some((h) => h.id === "kimi"), "暂停车道进入 held");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 L9：带空格的安装/注册表路径 --apply 正常写盘", async () => {
  const base = tempDir("space");
  const dir = join(base, "dir with space");
  try {
    writeFileSync(join(base, "keep"), "x", "utf8");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir);
    const target = join(dir, "agents.json");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
    });
    assert.equal(result.outcome, "applied", result.reason ?? "");
    assert.ok(existsSync(target));
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test("160 S9：覆盖里写死的 binary 不存在（或不是文件）→ 预览拒写并点名 binary", async () => {
  const dir = tempDir("badbinary");
  try {
    const target = join(dir, "agents.json");
    writeFileSync(target, JSON.stringify({ laneOverrides: { "glm-flash": { binary: "C:/nope/zcode.cjs" } }, agents: {} }, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), agentId: "glm-flash",
      fs: { existsSync: () => false, isFile: () => false, readFile: async () => JSON.stringify({ laneOverrides: { "glm-flash": { binary: "C:/nope/zcode.cjs" } }, agents: {} }) },
      writeOptions: { userEnvReader: async () => "C:/cfg/both.json" },
    });
    assert.equal(result.outcome, "refused");
    assert.ok((result.machineWiring.unreadyNames ?? []).length >= 0);
    assert.match(result.reason, /binary/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 fix2：新格式自包含条目撞车道 id 时早期拒绝给改名（不是旧格式迁移）；旧格式给带 --registry 的迁移命令", () => {
  const dir = tempDir("guidance");
  try {
    const newFormat = join(dir, "new.json");
    writeFileSync(newFormat, JSON.stringify({ laneOverrides: {}, agents: { sonnet: { backend: "codex", cwd: "." } } }, null, 2) + "\n", "utf8");
    // 用真实 CLI，reason 来自服务层早期分支。
    const run = (registryPath, agent) => spawnSync(process.execPath, ["src/cli.js", "wao", "onboarding", "--agent", agent, "--apply", "--registry", registryPath, "--json"], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
    const newRun = run(newFormat, "opus");
    const newJson = JSON.parse(newRun.stdout);
    assert.match(newJson.reason, /改名/);
    assert.ok(!/运行一次性迁移/.test(newJson.reason), "新格式不推荐迁移");
    const legacy = join(dir, "legacy.json");
    writeFileSync(legacy, JSON.stringify({ agents: { opus: { backend: "claude-code", cwd: "." } }, certification: { matrix: [] } }, null, 2) + "\n", "utf8");
    const legacyRun = run(legacy, "sol");
    const legacyJson = JSON.parse(legacyRun.stdout);
    assert.match(legacyJson.reason, /--registry/);
    assert.ok(legacyJson.reason.includes("legacy.json"), "迁移命令带实际路径");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 fix3：拒写原因只给条目 id + registry validate 指引（不猜字段、不带值）", async () => {
  const dir = tempDir("reason");
  try {
    const target = join(dir, "agents.json");
    writeFileSync(target, JSON.stringify({ laneOverrides: { astra: {} }, agents: { mine: { backend: "codex", cwd: ".", waitTimeout: "TIMEOUT_SENTINEL" } } }, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
    });
    assert.equal(result.outcome, "refused");
    assert.match(result.reason, /mine/);
    assert.match(result.reason, /registry validate/);
    assert.ok(!result.reason.includes("TIMEOUT_SENTINEL"));
    assert.ok(!/entry\b/.test(result.reason), "不再用 entry 猜测字段");

    // 多于三个坏条目：只列前三个并给总数，指引仍在且只出现一次。
    const bad = { backend: "codex", cwd: ".", waitTimeout: "TIMEOUT_SENTINEL" };
    writeFileSync(target, JSON.stringify({ laneOverrides: { astra: {} }, agents: { m1: bad, m2: bad, m3: bad, m4: bad } }, null, 2) + "\n", "utf8");
    const many = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"), apply: true, agentId: "sol",
    });
    assert.equal(many.outcome, "refused");
    assert.match(many.reason, /等 4 项/);
    assert.equal(many.reason.split("registry validate --registry").length - 1, 1, "指引只出现一次");
    assert.ok(!many.reason.includes("TIMEOUT_SENTINEL"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 fix7：覆盖里 binary 不存在 → 矩阵行标签点名 binary 不可用", async () => {
  const dir = tempDir("binlabel");
  try {
    const target = join(dir, "agents.json");
    writeFileSync(target, JSON.stringify({ laneOverrides: { "glm-flash": { binary: "C:/nope/zcode.cjs" } }, agents: {} }, null, 2) + "\n", "utf8");
    const result = await runOnboarding({
      lanesDoc: LANES, installRoot: ROOT, targetRegistryPath: target,
      reliabilitySummaryPath: join(dir, "summary.json"),
      fs: { existsSync: () => true, isFile: () => false, readFile: async () => readFileSync(target, "utf8") },
      writeOptions: { userEnvReader: async () => "C:/cfg/both.json" },
    });
    const row = result.recommendations.rows.find((r) => r.id === "glm-flash");
    assert.ok((row.invalidKeys ?? []).includes("binary"));
    assert.match(renderHuman(result), /binary 不可用/);
    assert.ok(!renderHuman(result).includes("C:/nope"), "不打印值");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("160 fix6：wao lanes 未启用行只有一个句末标点（不出现 ）。；）", async () => {
  // 直接跑 CLI 更稳：没有私有注册表时未启用行的接线文案。
  const r = spawnSync(process.execPath, ["src/cli.js", "wao", "lanes"], { cwd: ROOT, encoding: "utf8", timeout: 60000 });
  const text = (r.stdout ?? "") + (r.stderr ?? "");
  assert.ok(!text.includes("）。；"), "句末标点重复");
});
