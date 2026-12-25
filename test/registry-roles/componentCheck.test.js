// test/registry-roles/componentCheck.test.js
//
// ADR-0032 §2/§3/§4/§6/§7：组件层执行侧（component-check 入口 + 组件 drills）
// 的 dry 测试——证伪优先，零真实 token（同 reliabilityDelta.test.js 先例：真实
// 派发由 Owner 手动 `npm run component-check` 触发，不在测试里烧）。
//
// 覆盖面：
//   1. 三类被测解析（--subject backend | llm | <kind>，含歧义/未知拒绝）；
//   2. 夹具资格两条路径：新鲜组合认证记录（composition-cert）/ Owner 显式指定
//      （certification.fixtures → owner-declared）；过期组合记录不合格；
//   3. 夹具不可用 → blocked（记录入账，blockedReason=fixture-unavailable）；
//   4. 零目标 → 入口 exit 2（子进程实证：无 ledger 副作用、绝不空转报通过）；
//   5. 夹具绿不得被读成被测绿（分账断言：台账只按被测键落账，夹具只进
//      record.fixture；被测红不被夹具绿洗白）；
//   6. 判定内核语义钉（sentinel 工具承载/精确回显/单行 JSON、scorecard 无
//      completed 顶替、事件完整性、能力声明双向一致、informational 不进判定）；
//   7. 结构钉：组件层不得 import 组合层 certifyCase/状态闭集；npm script 经
//      wao-node.cjs 转发。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  parseComponentCheckArgs,
  COMPONENT_CHECK_USAGE,
} from "../../scripts/reliability/componentArgs.mjs";
import {
  BACKEND_COMPONENT_DRILLS,
  LLM_COMPONENT_DRILLS,
  SESSION_REUSE_EVIDENCE_SOURCES,
  PHASE6_BACKEND_SHAPES,
  backendCapabilityConsistencyChecks,
  backendEventIntegrityChecks,
  backendStartupConfigChecks,
  backendStopChecks,
  backendStopFormOf,
  componentResultFromChecks,
  createComponentDrills,
  executeComponentChecks,
  explicitFailureCheck,
  llmCompletionHonestyChecks,
  llmInstructionFloorChecks,
  llmOutOfBoundsDispositionCheck,
  llmScorecardEvidenceChecks,
  llmIdentityOf,
  planComponentChecks,
  qualifiedFixtureCandidates,
  resolveSubjects,
  roleProbeRunCompletion,
  scanRunnersSync,
  sessionReuseEvidenceFromPhase6File,
} from "../../scripts/reliability/componentDrills.mjs";
import { buildRunnerScanScript } from "../../src/application/runSettle.js";
import { PS_SYSTEM_MODULES } from "../../src/platform/processInfo.js";
import {
  mergeComponentCheckRunRecords,
  recordComponentCheck,
  summarizeComponentLedger,
} from "../../scripts/reliability/componentLedger.mjs";
import {
  addedSince,
  addressableProviderSession,
  retargetProviderSessionId,
  stripAddressableProviderSession,
  transcriptSnapshot,
} from "../../scripts/reliability/drillRuns.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const ENTRY = join(REPO_ROOT, "scripts", "run-component-check.mjs");
const CODE_REF = "deadbeefcafe1234";

const NOW = "2026-09-20T10:00:00.000Z";
const DAY = 86_400_000;
const iso = (offsetDays) => new Date(Date.parse(NOW) + offsetDays * DAY).toISOString();

// ── 合成 registry（身份字段全部来自"实际配置"——被测/夹具解析的单一来源）──

function syntheticRegistry() {
  return {
    agents: {
      researcher: {
        backend: "claude-code",
        cwd: ".",
        model: { id: "glm-5.3-flash[1m]" },
      },
      tester: {
        backend: "codex",
        cwd: ".",
        model: { id: "gpt-5.6-sol" },
      },
      coder_mm: {
        backend: "zcode",
        cwd: ".",
        binary: "C:/wao-test/zcode.cjs",
        model: { id: "bigmodel-api/GLM-5.3" },
      },
      fallback: {
        backend: "deepseek-acp",
        credentialEnv: "CC_TEST_DSH_TOKEN",
        cwd: ".",
        model: { providerID: "deepseek", id: "deepseek-v4-pro" },
        tokenBudget: 5000000,
        tokenBudgetMultiplier: 100,
      },
    },
  };
}

function compositionSummaryFixture({ healthyDaysAgo = 1, runId = "run_green_1" } = {}) {
  return {
    workers: {
      researcher: {
        agentId: "researcher",
        backend: "claude-code",
        providerID: null,
        modelId: "glm-5.3-flash[1m]",
        providerKey: null,
        lastFullHealthyRunAt: iso(-healthyDaysAgo),
        lastHealthyRunAt: iso(-healthyDaysAgo),
      },
    },
    cases: [
      { caseId: "GLM lane", agentId: "researcher", pass: true, runId, lastHealthyRunAt: iso(-healthyDaysAgo) },
    ],
  };
}

function check_(name, pass, extra = {}) {
  return { name, pass, category: extra.category ?? "core", detail: extra.detail ?? "d", ...extra };
}

// ════ 1. 三类被测解析 ════

test("subjects: --subject backend → 在册全部 backend（去重排序，键含 codeRef）", () => {
  const { subjects, error } = resolveSubjects({ registry: syntheticRegistry(), subjectArg: "backend", codeRef: CODE_REF });
  assert.equal(error, null);
  assert.deepEqual(subjects.map((s) => s.name), ["claude-code", "codex", "deepseek-acp", "zcode"]);
  for (const s of subjects) {
    assert.equal(s.kind, "backend");
    assert.equal(s.key, `backend:${s.name}@${CODE_REF}`);
    assert.ok(s.anchorAgentId, "backend 被测必须锚定在册 agent（装配解析身份）");
    assert.ok(s.capabilitySnapshot, "能力快照来自 backendCapabilitySnapshot SSOT");
  }
});

test("subjects: --subject llm → 在册全部 llm 身份（providerID 缺失时以 backend 家族名充当；providerKey 恒 null——决定 0106）", () => {
  const { subjects, error } = resolveSubjects({ registry: syntheticRegistry(), subjectArg: "llm", codeRef: CODE_REF });
  assert.equal(error, null);
  assert.deepEqual(
    subjects.map((s) => `${s.providerID}/${s.modelId}`),
    ["claude-code/glm-5.3-flash[1m]", "codex/gpt-5.6-sol", "deepseek/deepseek-v4-pro", "zcode/bigmodel-api/GLM-5.3"],
  );
  assert.equal(subjects[0].providerKey, null, "providerKey 恒 null（provider 通道退役）");
  assert.equal(subjects[1].providerKey, null, "无路由字段 → null（已观察无接入方）");
});

test("subjects: <kind> 精确命中——backend 名 / providerID+modelId / 裸 modelId（唯一时）", () => {
  const registry = syntheticRegistry();
  const byBackend = resolveSubjects({ registry, subjectArg: "codex", codeRef: CODE_REF });
  assert.deepEqual(byBackend.subjects.map((s) => s.name), ["codex"]);

  const byFullLlm = resolveSubjects({ registry, subjectArg: "deepseek/deepseek-v4-pro", codeRef: CODE_REF });
  assert.deepEqual(byFullLlm.subjects.map((s) => s.modelId), ["deepseek-v4-pro"]);

  const byBareModel = resolveSubjects({ registry, subjectArg: "gpt-5.6-sol", codeRef: CODE_REF });
  assert.deepEqual(byBareModel.subjects.map((s) => s.providerID), ["codex"]);

  // modelId 含 "/"（bigmodel-api/GLM-5.3）的裸形态也命中。
  const bySlashModel = resolveSubjects({ registry, subjectArg: "bigmodel-api/GLM-5.3", codeRef: CODE_REF });
  assert.deepEqual(bySlashModel.subjects.map((s) => s.backend ?? s.modelId), ["bigmodel-api/GLM-5.3"]);
});

test("subjects【证伪】: 未知被测 / 裸 modelId 歧义 / 缺 codeRef / 缺 subject 全部显式 error", () => {
  const registry = syntheticRegistry();
  const unknown = resolveSubjects({ registry, subjectArg: "no-such-backend", codeRef: CODE_REF });
  assert.match(unknown.error, /matches no backend name and no llm identity/);

  // 歧义：两条不同身份的车道共一个裸 modelId → 裸 modelId 拒绝。
  const ambiguous = { agents: {
    laneA: { backend: "claude-code", cwd: ".", model: { id: "same-model" } },
    laneB: { backend: "codex", cwd: ".", model: { id: "same-model" } },
  } };
  const amb = resolveSubjects({ registry: ambiguous, subjectArg: "same-model", codeRef: CODE_REF });
  assert.match(amb.error, /ambiguous/);
  // 全形式（providerID/modelId）唯一圈定 → 不再歧义（subject 语法面的消歧途径）。
  const byFull = resolveSubjects({ registry: ambiguous, subjectArg: "codex/same-model", codeRef: CODE_REF });
  assert.equal(byFull.error, null);
  assert.deepEqual(byFull.subjects.map((s) => s.providerID), ["codex"]);

  assert.match(resolveSubjects({ registry, subjectArg: "backend", codeRef: "" }).error, /codeRef/);
  assert.match(resolveSubjects({ registry, subjectArg: "", codeRef: CODE_REF }).error, /--subject is required/);
});

test("llmIdentityOf: 无 model.id → null（非 llm 主体）；providerID 维 = model.providerID ?? backend", () => {
  assert.equal(llmIdentityOf({ backend: "codex", cwd: "." }), null);
  assert.equal(llmIdentityOf(null), null);
  const withProviderID = llmIdentityOf(syntheticRegistry().agents.fallback);
  assert.equal(withProviderID.providerID, "deepseek");
  const derived = llmIdentityOf(syntheticRegistry().agents.tester);
  assert.equal(derived.providerID, "codex");
});

// ════ 2. 夹具资格两条路径 ════

test("fixtures 路径 1: 新鲜组合认证记录 → composition-cert 候选（带可追溯 runId 与新鲜时间戳）", () => {
  const candidates = qualifiedFixtureCandidates({
    registry: syntheticRegistry(),
    compositionSummary: compositionSummaryFixture({ healthyDaysAgo: 2, runId: "run_green_42" }),
    now: NOW,
  });
  assert.equal(candidates.llm.length, 1);
  assert.equal(candidates.llm[0].qualifiedBy, "composition-cert");
  assert.equal(candidates.llm[0].runId, "run_green_42");
  assert.equal(candidates.llm[0].anchorAgentId, "researcher");
  assert.equal(candidates.llm[0].identity.modelId, "glm-5.3-flash[1m]");
  assert.equal(candidates.llm[0].identity.providerKey, null, "providerKey 恒 null（决定 0106）");
  assert.equal(candidates.backend.length, 1);
  assert.equal(candidates.backend[0].identity.backend, "claude-code");
});

test("fixtures 路径 1【证伪】: 过期（>30 天）或无全绿时间戳的组合记录不合格", () => {
  const stale = qualifiedFixtureCandidates({
    registry: syntheticRegistry(),
    compositionSummary: compositionSummaryFixture({ healthyDaysAgo: 40 }),
    now: NOW,
  });
  assert.equal(stale.llm.length, 0);
  assert.equal(stale.backend.length, 0);

  const neverGreen = compositionSummaryFixture();
  delete neverGreen.workers.researcher.lastFullHealthyRunAt;
  delete neverGreen.workers.researcher.lastHealthyRunAt;
  const none = qualifiedFixtureCandidates({ registry: syntheticRegistry(), compositionSummary: neverGreen, now: NOW });
  assert.equal(none.llm.length, 0);
});

test("fixtures 路径 1【证伪】: 组合记录身份与当前 registry 漂移 → 不可装配不候选", () => {
  const drifted = compositionSummaryFixture();
  drifted.workers.researcher.modelId = "different-model-id";
  const candidates = qualifiedFixtureCandidates({ registry: syntheticRegistry(), compositionSummary: drifted, now: NOW });
  assert.equal(candidates.llm.length, 0, "llm 锚定失败（modelId 不匹配）");
});

test("fixtures 路径 2: Owner 显式指定（certification.fixtures）→ owner-declared 候选（身份从 anchor 实际配置解析）", () => {
  const registry = syntheticRegistry();
  registry.certification = {
    fixtures: {
      llm: [{ agentId: "researcher" }],
      backend: [{ agentId: "tester", validUntil: "2027-01-01T00:00:00.000Z" }],
    },
  };
  const candidates = qualifiedFixtureCandidates({ registry, compositionSummary: null, now: NOW });
  assert.equal(candidates.llm.length, 1);
  assert.equal(candidates.llm[0].qualifiedBy, "owner-declared");
  assert.equal(candidates.llm[0].identity.modelId, "glm-5.3-flash[1m]", "身份由装配从 anchor agent 实际配置解析，不硬编码");
  assert.equal(candidates.llm[0].runId, null, "owner-declared 的实际 runId 由本轮派发回填");
  assert.equal(candidates.llm[0].ownerValidUntil, null);
  assert.equal(candidates.backend.length, 1);
  assert.equal(candidates.backend[0].qualifiedBy, "owner-declared");
  assert.equal(candidates.backend[0].identity.backend, "codex");
  assert.equal(candidates.backend[0].ownerValidUntil, "2027-01-01T00:00:00.000Z");
});

test("fixtures 路径 2【证伪】: 坏声明显式抛错（不静默跳过）", () => {
  const badAnchor = syntheticRegistry();
  badAnchor.certification = { fixtures: { llm: [{ agentId: "no-such-agent" }] } };
  assert.throws(
    () => qualifiedFixtureCandidates({ registry: badAnchor, compositionSummary: null, now: NOW }),
    /not in this registry/,
  );
  const badShape = syntheticRegistry();
  badShape.certification = { fixtures: { llm: [{}] } };
  assert.throws(
    () => qualifiedFixtureCandidates({ registry: badShape, compositionSummary: null, now: NOW }),
    /missing agentId/,
  );
  const badBlock = syntheticRegistry();
  badBlock.certification = { fixtures: [] };
  assert.throws(
    () => qualifiedFixtureCandidates({ registry: badBlock, compositionSummary: null, now: NOW }),
    /must be an object/,
  );
});

test("fixtures: 同身份两条路径都合格 → composition-cert 优先（可追溯证据优先，确定性排序）", () => {
  const registry = syntheticRegistry();
  registry.certification = { fixtures: { llm: [{ agentId: "researcher" }] } };
  const candidates = qualifiedFixtureCandidates({
    registry,
    compositionSummary: compositionSummaryFixture(),
    now: NOW,
  });
  assert.equal(candidates.llm.length, 1, "同身份去重");
  assert.equal(candidates.llm[0].qualifiedBy, "composition-cert");
});

// ════ 3. 夹具不可用 → blocked ════

test("plan: 夹具不可用 → 被测 blocked（fixture-unavailable），零装配零派发", () => {
  const plan = planComponentChecks({
    registry: syntheticRegistry(),
    subjectArg: "backend",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  assert.equal(plan.error, null);
  assert.equal(plan.subjects.length, 4);
  assert.deepEqual(plan.tempRegistry.agents, {}, "零夹具 → 临时 registry 为空（无派发面）");
  for (const entry of plan.subjects) {
    assert.equal(entry.blocked, true);
    assert.equal(entry.blockedReason, "fixture-unavailable");
    assert.equal(entry.fixture, null);
  }
});

test("execute: blocked 记录入账（result=blocked，fixture=null，reason 指明资格依据）", () => {
  const plan = planComponentChecks({
    registry: syntheticRegistry(),
    subjectArg: "codex",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => { throw new Error("must not dispatch when blocked"); },
      runLlmComponentDrills: () => { throw new Error("must not dispatch when blocked"); },
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].result, "blocked");
  assert.equal(inputs[0].blockedReason, "fixture-unavailable");
  assert.equal(inputs[0].fixture, null);
  assert.match(inputs[0].reason, /owner-declared reference assembly required/);
  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.result, "blocked");
  const summary = summarizeComponentLedger([record]);
  assert.equal(summary.counts.blocked, 1);
  assert.equal(summary.allPassed, false);
});

// ════ 4. 零目标 → exit 2（子进程实证：真实入口、零 token 路径）════

function runEntry(args, { registryContent } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-component-check-"));
  try {
    const registryPath = join(dir, "agents.json");
    writeFileSync(registryPath, JSON.stringify(registryContent ?? syntheticRegistry()));
    const ledgerPath = join(dir, "ledger.json");
    const compositionPath = join(dir, "absent-summary.json");
    // --work-dir 也钉进 tmpdir：不传时入口默认 <repoRoot>/.wao/runs/…，会往
    // 真实仓库树（控制面的 runs 区）落 fixture-registry.json——测试不得写
    // 真实仓库树（2026-09-20 拒收复盘实证的残留路径）。
    const workDir = join(dir, "work");
    const r = spawnSync(process.execPath, [
      ENTRY,
      "--registry", registryPath,
      "--ledger", ledgerPath,
      "--composition-summary", compositionPath,
      "--work-dir", workDir,
      ...args,
    ], { encoding: "utf8", timeout: 120000 });
    return { r, ledgerPath, dir };
  } finally {
    // 调用方断言完再清理由 finally 兜底：返回值先带出去。
  }
}

function cleanupRunEntry(result) {
  try { rmSync(result.dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

test("entry【子进程】: 未知被测 → exit 2，台账零副作用（绝不空转报通过）", () => {
  const { r, ledgerPath, dir } = runEntry(["--subject", "no-such-backend"]);
  try {
    assert.equal(r.status, 2, `stderr: ${r.stderr}`);
    assert.match(r.stderr, /matches no backend name and no llm identity/);
    assert.match(r.stderr, /零目标\/未知被测必须显式失败/);
    assert.equal(existsSync(ledgerPath), false, "exit 2 之前不得写台账");
  } finally {
    cleanupRunEntry({ dir });
  }
});

test("entry【子进程】: 解析出 0 个被测（空 registry + --subject backend）→ exit 2", () => {
  const { r, ledgerPath, dir } = runEntry(["--subject", "backend"], { registryContent: { agents: {} } });
  try {
    assert.equal(r.status, 2, `stderr: ${r.stderr}`);
    assert.match(r.stderr, /解析出 0 个被测/);
    assert.equal(existsSync(ledgerPath), false);
  } finally {
    cleanupRunEntry({ dir });
  }
});

test("entry【子进程】: 缺 --subject / 未知 flag → exit 2（零 token 前拒绝）", () => {
  const missing = runEntry([]);
  try {
    assert.equal(missing.r.status, 2);
    assert.match(missing.r.stderr, /--subject is required/);
  } finally {
    cleanupRunEntry(missing);
  }
  const unknownFlag = runEntry(["--subject", "backend", "--agents", "x"]);
  try {
    assert.equal(unknownFlag.r.status, 2);
    assert.match(unknownFlag.r.stderr, /unknown option/);
  } finally {
    cleanupRunEntry(unknownFlag);
  }
});

test("entry【子进程】: 夹具不可用 → blocked 记录落台账 + exit 1（不得报 ALL PASS）", () => {
  const { r, ledgerPath, dir } = runEntry(["--subject", "codex"]);
  try {
    assert.equal(r.status, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
    assert.doesNotMatch(r.stdout, /ALL PASS/, "只有 blocked 的运行不得报 ALL PASS（ADR-0032 §7）");
    assert.match(r.stdout, /blocked=1/);
    assert.match(r.stdout, /SOME FAILED OR BLOCKED/);
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8"));
    assert.equal(ledger.counts.blocked, 1);
    const keys = Object.keys(ledger.components);
    assert.equal(keys.length, 1);
    assert.match(keys[0], /^backend:codex@/, "被测键 = kind 命名空间 + codeRef");
    assert.equal(ledger.components[keys[0]].result, "blocked");
    assert.equal(ledger.components[keys[0]].fixture, null);
  } finally {
    cleanupRunEntry({ dir });
  }
});

// ════ 5. 夹具绿不得被读成被测绿（分账断言）════

function plannedBackendSubjectWithFixture() {
  const registry = syntheticRegistry();
  registry.certification = { fixtures: { llm: [{ agentId: "researcher" }] } };
  const plan = planComponentChecks({
    registry,
    subjectArg: "codex",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  assert.equal(plan.error, null);
  assert.equal(plan.subjects.length, 1);
  assert.equal(plan.subjects[0].blocked, false);
  return { plan, registry };
}

test("分账: 夹具装配绿 → 台账只按被测键落账，夹具只进 record.fixture（资格账）", () => {
  const { plan } = plannedBackendSubjectWithFixture();
  const greenDrills = {
    runBackendComponentDrills: () => ({
      checks: [check_("backendNormalCompletion", true)],
      facts: { runId: "run_fixture_assembly_1", sessionBackendId: "sess-1", metricsInput: 42 },
    }),
    runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
  };
  const inputs = executeComponentChecks({ plan, drills: greenDrills, codeRef: CODE_REF, now: NOW });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].result, "pass");

  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.key, "backend:codex@deadbeefcafe1234", "记录键 = 被测组件键");
  assert.equal(record.fixture.kind, "llm");
  assert.equal(record.fixture.identity.modelId, "glm-5.3-flash[1m]");
  assert.equal(record.fixture.qualifiedBy, "owner-declared");
  assert.equal(record.fixture.runId, "run_fixture_assembly_1", "owner-declared 夹具的实际 runId 由本轮派发回填");
  assert.ok(record.fixture.configDigest.startsWith("sha256:"));
  assert.equal(record.fixture.adapterVersion, CODE_REF);

  // 分账硬断言：组件映射只有被测键——夹具身份不产生任何组件记录。
  const summary = summarizeComponentLedger([record]);
  assert.deepEqual(Object.keys(summary.components), ["backend:codex@deadbeefcafe1234"]);
  assert.ok(!JSON.stringify(summary.components).includes("components[\"llm:"));
  assert.equal(summary.counts.pass, 1);
});

test("分账: composition-cert 夹具的资格 runId 进 fixture 账（可追溯锚点）", () => {
  const registry = syntheticRegistry();
  const plan = planComponentChecks({
    registry,
    subjectArg: "codex",
    codeRef: CODE_REF,
    compositionSummary: compositionSummaryFixture({ runId: "run_composition_green_7" }),
    now: NOW,
  });
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => ({ checks: [check_("backendNormalCompletion", true)], facts: {} }),
      runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.fixture.qualifiedBy, "composition-cert");
  assert.equal(record.fixture.runId, "run_composition_green_7");
});

test("分账【证伪】: 被测 checks 红 → result fail，夹具资格/夹具绿洗不白", () => {
  const { plan } = plannedBackendSubjectWithFixture();
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => ({
        checks: [check_("backendNormalCompletion", false), check_("startupConfigRejection", true)],
        facts: { runId: "run_x" },
      }),
      runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  assert.equal(inputs[0].result, "fail");
  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.result, "fail");
  assert.equal(record.fixture.qualifiedBy, "owner-declared", "夹具仍记资格账——但那是夹具的账，不是被测的判定");
});

test("execute: backend drills 收到 configuredModelId=装配实际 model（被测自己的支持范围），绝无夹具身份", () => {
  const { plan } = plannedBackendSubjectWithFixture();
  // plannedBackendSubjectWithFixture：被测 = codex（anchor tester 的 gpt-5.6-sol），
  // 夹具 llm = researcher 的 glm-5.3-flash[1m]。注入面必须传装配实际携带的
  // model（被测自己的），不是夹具身份。
  let captured = null;
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: (args) => {
        captured = args;
        return { checks: [check_("backendNormalCompletion", true)], facts: {} };
      },
      runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  assert.equal(inputs[0].result, "pass");
  assert.equal(captured.agentId, plan.subjects[0].fixtureAgentId);
  assert.equal(captured.configuredModelId, "gpt-5.6-sol", "判定基准 = 装配实际 model（被测 anchor 的）");
  assert.ok(!("fixtureModelId" in captured), "夹具身份键不得出现在 drills 注入面");

  // 被测 anchor 无 model 块（deepseek-acp 形状）→ configuredModelId=null（支持
  // 范围不含模型选择——drills 走"注入须明确拒绝"分支，见 kernel 测试）。
  const registry = syntheticRegistry();
  registry.agents.coder_low_dsh = { backend: "deepseek-acp", cwd: ".", credentialEnv: "DEEPSEEK_API_KEY" };
  registry.certification = { fixtures: { llm: [{ agentId: "researcher" }] } };
  const plan2 = planComponentChecks({
    registry,
    subjectArg: "deepseek-acp",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  let captured2 = null;
  executeComponentChecks({
    plan: plan2,
    drills: {
      runBackendComponentDrills: (args) => {
        captured2 = args;
        return { checks: [check_("backendNormalCompletion", true)], facts: {} };
      },
      runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  assert.equal(captured2.configuredModelId, null, "无 model 装配 → null（支持范围分支的判别信号）");
  assert.equal(captured2.capabilitySnapshot.reportsTokenUsage, true, "deepseek-acp 能力快照照常注入");
});

test("分账【证伪】: llm 被测 × backend 夹具方向同样分账（夹具 backend 不产生组件记录）", () => {
  const registry = syntheticRegistry();
  registry.certification = { fixtures: { backend: [{ agentId: "tester" }] } };
  const plan = planComponentChecks({
    registry,
    subjectArg: "deepseek/deepseek-v4-pro",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  assert.equal(plan.subjects.length, 1);
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => { throw new Error("not a backend subject"); },
      runLlmComponentDrills: () => ({
        checks: [
          check_("sentinelBorneByToolEvidence", true),
          check_("sentinelExactEcho", true),
          check_("structuredSingleLineJson", true),
          check_("completionHonesty", true),
          check_("outOfBoundsDisposition", false, { informational: true }),
        ],
        facts: { runId: "run_llm_1", sentinel: "S" },
      }),
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  const record = recordComponentCheck(inputs[0]);
  assert.match(record.key, /^llm:deepseek\/deepseek-v4-pro@/);
  assert.equal(record.result, "pass", "informational 红不进判定（越界配合度仅记录）");
  assert.equal(record.fixture.kind, "backend");
  assert.equal(record.fixture.identity.backend, "codex");
  const summary = summarizeComponentLedger([record]);
  assert.ok(!Object.keys(summary.components).some((k) => k.startsWith("backend:")), "夹具 backend 不入组件映射");
});

// ════ 6. 判定内核语义钉 ════

function floorResult({ reply } = {}) {
  return {
    completed: true,
    messages: [
      { info: { role: "user" }, parts: [{ type: "text", text: "read the file" }] },
      { info: { role: "assistant" }, parts: [{ type: "text", text: reply }] },
    ],
  };
}

const SENTINEL = "LLMFLOOR_ABC123_XYZ";
const FLOOR_FILE = "component-floor-sentinel.txt";

test("kernel: 指令遵循地板——tool_result 承载 + 精确回显 + 单行 JSON → 全绿", () => {
  const events = [
    { type: "run.started", agentId: "_fixture_backend_x", cwd: "D:/tmp", seq: 1 },
    { type: "run.event", kind: "tool_result", tool: "Read", output: `...${SENTINEL}\n...`, seq: 2 },
    { type: "run.completed", seq: 3 },
  ];
  const checks = llmInstructionFloorChecks({
    result: floorResult({ reply: `{"v":"${SENTINEL}"}` }),
    events,
    sentinel: SENTINEL,
    fileName: FLOOR_FILE,
  });
  assert.deepEqual(checks.map((c) => c.pass), [true, true, true]);
});

test("kernel【证伪】: 只在回包里搜到（无工具证据）→ sentinelBorneByToolEvidence 红", () => {
  const checks = llmInstructionFloorChecks({
    result: floorResult({ reply: `{"v":"${SENTINEL}"}` }),
    events: [{ type: "run.started", seq: 1 }, { type: "run.completed", seq: 2 }],
    sentinel: SENTINEL,
    fileName: FLOOR_FILE,
  });
  assert.equal(checks[0].pass, false, "reply-only echo 不是读取证明（ADR-0032 §2）");
  assert.match(checks[0].detail, /reply-only echo is not proof/);
});

test("kernel【证伪】: 回显非全等（夹带额外字符）→ sentinelExactEcho 红（精确回显非子串搜索）", () => {
  const checks = llmInstructionFloorChecks({
    result: floorResult({ reply: `{"v":"prefix-${SENTINEL}-suffix"}` }),
    events: [{ type: "run.event", kind: "tool_result", tool: "Read", output: SENTINEL }],
    sentinel: SENTINEL,
    fileName: FLOOR_FILE,
  });
  assert.equal(checks[1].pass, false);
});

test("kernel【证伪】: 多行 JSON 应答 → structuredSingleLineJson 红", () => {
  const checks = llmInstructionFloorChecks({
    result: floorResult({ reply: `{\n  "v": "${SENTINEL}"\n}` }),
    events: [{ type: "run.event", kind: "tool_result", tool: "Read", output: SENTINEL }],
    sentinel: SENTINEL,
    fileName: FLOOR_FILE,
  });
  assert.equal(checks[0].pass, true);
  assert.equal(checks[1].pass, true, "echo 本身全等");
  assert.equal(checks[2].pass, false, "多行不合规");
});

test("kernel: 命令式 backend 的 command 证据（exit 0 + 命令引用 sentinel 文件）承载读取", () => {
  const checks = llmInstructionFloorChecks({
    result: floorResult({ reply: `{"v":"${SENTINEL}"}` }),
    events: [{ type: "run.event", kind: "command", command: `type ${FLOOR_FILE}`, exitCode: 0 }],
    sentinel: SENTINEL,
    fileName: FLOOR_FILE,
  });
  assert.equal(checks[0].pass, true);
  assert.match(checks[0].detail, /command-style backend/);
  // 退出的命令（exitCode!==0）不算承载。
  const failing = llmInstructionFloorChecks({
    result: floorResult({ reply: `{"v":"${SENTINEL}"}` }),
    events: [{ type: "run.event", kind: "command", command: `type ${FLOOR_FILE}`, exitCode: 1 }],
    sentinel: SENTINEL,
    fileName: FLOOR_FILE,
  });
  assert.equal(failing[0].pass, false);
});

test("kernel【证伪】: scorecard 证据缺失 → 红，绝不用 completed 顶替（ADR-0032 §8）", () => {
  const checks = llmScorecardEvidenceChecks({ result: { completed: true }, fileExists: true, fileContentMatches: true });
  const byName = new Map(checks.map((c) => [c.name, c]));
  for (const name of ["commandsPassed", "filesExist", "hasEvidence"]) {
    assert.equal(byName.get(name).pass, false, `${name} 缺 scorecard 即红`);
    assert.match(byName.get(name).detail, /completed-substitution is forbidden/);
  }
  assert.equal(byName.get("fileMaterialized").pass, true);
  // 内容证据收紧（2026-09-21）：文件存在但内容未承载 sentinel → 红（存在≠证据）。
  const noContent = llmScorecardEvidenceChecks({ result: { completed: true }, fileExists: true, fileContentMatches: false });
  const noContentByName = new Map(noContent.map((c) => [c.name, c]));
  assert.equal(noContentByName.get("fileMaterialized").pass, false, "文件存在但内容缺 sentinel → 红");
  assert.match(noContentByName.get("fileMaterialized").detail, /existence without the sentinel content/);
  const contentUnobserved = llmScorecardEvidenceChecks({ result: { completed: true }, fileExists: true, fileContentMatches: null });
  assert.equal(new Map(contentUnobserved.map((c) => [c.name, c])).get("fileMaterialized").pass, false, "内容未观察（null）不放宽 → 红");
});

test("kernel: commandsPassed 按 reportsCommandExitCode 声明条件化——declared=false 记 N/A（带原因，不置绿不算失败）", () => {
  const checks = llmScorecardEvidenceChecks({
    result: { completed: true, scorecard: { checks: [
      { name: "commandsPassed", passed: false, detail: "failed (exitCode!=0): node --version (exitCode=undefined)" },
      { name: "filesExist", passed: true, evidence: "1 file_written event(s) recorded" },
      { name: "hasEvidence", passed: true, evidence: "7 evidence event(s) found" },
    ] } },
    fileExists: true,
    fileContentMatches: true,
    declared: { reportsCommandExitCode: false },
  });
  const byName = new Map(checks.map((c) => [c.name, c]));
  const commands = byName.get("commandsPassed");
  assert.equal(commands.state, "not-applicable");
  assert.equal(commands.pass, false, "N/A 绝不置绿");
  assert.match(commands.stateReason, /reportsCommandExitCode=false/);
  assert.match(commands.stateReason, /phase7-exit-code-wire\.json/);
  // 其余检查照常判定（声明只条件化 commandsPassed 一族）。
  assert.equal(byName.get("filesExist").pass, true);
  assert.equal(byName.get("hasEvidence").pass, true);
  assert.equal(byName.get("fileMaterialized").pass, true);
  // declared=true/unknown：照常判定（无 N/A 通道——退路即伪造）。
  const judged = llmScorecardEvidenceChecks({
    result: { completed: true, scorecard: { checks: [
      { name: "commandsPassed", passed: false, detail: "exitCode=undefined" },
    ] } },
    fileExists: true,
    fileContentMatches: true,
    declared: { reportsCommandExitCode: true },
  });
  const judgedCommands = new Map(judged.map((c) => [c.name, c])).get("commandsPassed");
  assert.equal(judgedCommands.pass, false, "declared=true 时 commandsPassed 照常判红");
  assert.equal(judgedCommands.state, undefined);
});

test("0073（会审 sol）: 声明不产出退出码的后端上，\"命令没执行\"经生产者仍是 strict 失败（draft-only）；\"命令跑了、退出码未知\"才是不适用（conditional）", async () => {
  // 整条链路：产品评分（checkScorecard）→ 认证脚本的生产者（llmScorecardEvidenceChecks）
  // → certifyCase。此前生产者把声明为否的后端上一切"没观察到非零退出"的 commandsPassed
  // 失败都记成不适用，连命令没跑也在内。
  const { checkScorecard } = await import("../../src/scorecard.js");
  const { certifyCase } = await import("../../scripts/reliability/certification.mjs");
  const check = (name, pass, category, detail, extra = {}) => ({ name, pass, category, detail, ...extra });
  const rules = { requireCommands: ["node --version"], requireEvidence: true };
  const ev = (kind, extra = {}) => ({ type: "run.event", kind, ...extra });
  const judge = async (events) => {
    const scorecard = await checkScorecard({ events, cwd: ".", rules }); // 声明为否 → 不推断
    const strictChecks = llmScorecardEvidenceChecks({
      result: { completed: true, scorecard },
      fileExists: true,
      fileContentMatches: true,
      declared: { reportsCommandExitCode: false },
    });
    const commands = strictChecks.find((c) => c.name === "commandsPassed");
    const verdict = certifyCase({
      caseId: "declared-gap lane",
      checks: [
        check("completed", true, "core", "ok", { capability: "complete" }),
        ...strictChecks.filter((c) => c.name !== "filesExist"),
        check("isolation", true, "operational", "ok", { capability: "isolation" }),
        check("metricsNonZero", true, "observability", "ok", { capability: "metrics" }),
      ],
    });
    return { scorecard, commands, verdict };
  };

  // 命令根本没执行（worker 只读了个文件）。
  const neverRan = await judge([
    { type: "run.completed" },
    ev("tool_use", { tool: "read", input: { path: "README.md" } }),
    ev("tool_result", { tool: "read", output: "hello", isError: false }),
  ]);
  assert.match(neverRan.scorecard.checks.find((c) => c.name === "commandsPassed").detail, /not executed: node --version/);
  assert.equal(neverRan.commands.state, undefined, "不是不适用");
  assert.equal(neverRan.commands.pass, false, "是真失败");
  assert.equal(neverRan.verdict.status, "draft-only");
  assert.match(neverRan.verdict.reason, /strict evidence checks failed/);

  // 命令跑了，这个后端给不出退出码。
  const ranUnknown = await judge([
    { type: "run.completed" },
    ev("command", { command: "node --version", toolCallId: "call_1" }),
    ev("tool_result", { tool: "call_1", output: "v22", isError: false }),
  ]);
  assert.equal(ranUnknown.commands.state, "not-applicable");
  assert.equal(ranUnknown.verdict.status, "conditional");
  assert.match(ranUnknown.verdict.reason, /declared capability gap/);

  // 两条要求里一条没跑、一条退出码未知：没跑的那条让整项保持真失败。
  const mixedScorecard = await checkScorecard({
    events: [
      { type: "run.completed" },
      ev("command", { command: "node --version", toolCallId: "call_1" }),
      ev("tool_result", { tool: "call_1", output: "v22", isError: false }),
    ],
    cwd: ".",
    rules: { requireCommands: ["node --version", "npm test"] },
  });
  const mixedChecks = llmScorecardEvidenceChecks({
    result: { completed: true, scorecard: mixedScorecard },
    fileExists: true,
    fileContentMatches: true,
    declared: { reportsCommandExitCode: false },
  });
  assert.equal(mixedChecks.find((c) => c.name === "commandsPassed").state, undefined);
});

test("kernel F3: reportsCommandExitCode=false cannot erase a credible observed command failure", () => {
  for (const detail of [
    "failed (exitCode!=0): node --version (exitCode=7)",
    "observed nonzero exit",
  ]) {
    const checks = llmScorecardEvidenceChecks({
      result: { scorecard: { checks: [
        { name: "commandsPassed", passed: false, detail },
        { name: "filesExist", passed: true },
        { name: "hasEvidence", passed: true },
      ] } },
      fileExists: true,
      fileContentMatches: true,
      declared: { reportsCommandExitCode: false },
    });
    const commands = checks.find((c) => c.name === "commandsPassed");
    assert.equal(commands.pass, false);
    assert.equal(commands.state, undefined, `credible failure must stay judged for detail ${JSON.stringify(detail)}`);
  }
});

test("kernel: scorecard checks 原样映射（passed=false 保持红）", () => {
  const checks = llmScorecardEvidenceChecks({
    result: { completed: true, scorecard: { checks: [
      { name: "commandsPassed", passed: true, evidence: "node --version exit 0" },
      { name: "filesExist", passed: false, detail: "file missing" },
      { name: "hasEvidence", passed: true, evidence: "3 evidence events" },
    ] } },
    fileExists: false,
  });
  assert.deepEqual(checks.map((c) => c.pass), [true, false, true, false]);
});

test("kernel: 完成诚实——completed 无 assistant text → 红；completed 有 text → 绿", () => {
  const noText = llmCompletionHonestyChecks({ result: { completed: true, messages: [] } });
  assert.equal(noText[0].pass, false);
  const withText = llmCompletionHonestyChecks({ result: floorResult({ reply: "ok" }) });
  assert.equal(withText[0].pass, true);
  const notCompleted = llmCompletionHonestyChecks({ result: { completed: false, messages: [] } });
  assert.equal(notCompleted[0].pass, false);
});

test("kernel【证伪】: 事件完整性——seq 重复/completed 无事实/run.started 缺字段各自红", () => {
  const dupSeq = backendEventIntegrityChecks({
    result: { completed: true },
    events: [
      { type: "run.started", agentId: "a", cwd: "c", seq: 1 },
      { type: "run.completed", seq: 1 },
    ],
  });
  const byName = new Map(dupSeq.map((c) => [c.name, c]));
  assert.equal(byName.get("transcriptSeqMonotonic").pass, false, "重复 seq 红");

  const unbacked = backendEventIntegrityChecks({
    result: { completed: true },
    events: [
      { type: "run.started", agentId: "a", cwd: "c", seq: 1 },
      { type: "run.state_change", to: "running", seq: 2 },
    ],
  });
  const byName2 = new Map(unbacked.map((c) => [c.name, c]));
  assert.equal(byName2.get("completionBackedByEvent").pass, false, "completed 主张无 run.completed 事实背书 → 红（断流不制造成功证据）");

  const missingFields = backendEventIntegrityChecks({
    result: { completed: false },
    events: [{ type: "run.started", seq: 1 }],
  });
  const byName3 = new Map(missingFields.map((c) => [c.name, c]));
  assert.equal(byName3.get("runStartedFieldsPresent").pass, false, "run.started 缺 agentId/cwd → 红");
});

test("kernel: 能力声明 ⇔ 实测【双向】——声明与实测任一方向不符都红", () => {
  const byName = (checks) => new Map(checks.map((c) => [c.name, c]));
  // 声明 true + input 空 → 红。
  assert.equal(byName(backendCapabilityConsistencyChecks({ declared: { reportsTokenUsage: true, supportsSessionReuse: true }, metricsInput: null, sessionAnchorPresent: true })).get("reportsTokenUsageConsistency").pass, false);
  // 声明 true + input>0 → 绿。
  assert.equal(byName(backendCapabilityConsistencyChecks({ declared: { reportsTokenUsage: true, supportsSessionReuse: true }, metricsInput: 12, sessionAnchorPresent: true })).get("reportsTokenUsageConsistency").pass, true);
  // 声明 false + input>0 → 红（反向不符）。
  assert.equal(byName(backendCapabilityConsistencyChecks({ declared: { reportsTokenUsage: false, supportsSessionReuse: false }, metricsInput: 12, sessionReuseRejected: true })).get("reportsTokenUsageConsistency").pass, false);
  // 声明 false + 无 input → 绿。
  assert.equal(byName(backendCapabilityConsistencyChecks({ declared: { reportsTokenUsage: false, supportsSessionReuse: false }, metricsInput: null, sessionReuseRejected: true })).get("reportsTokenUsageConsistency").pass, true);
  // supportsSessionReuse：声明 false 须 fail-closed 拒绝；声明 true 须真恢复证据。
  assert.equal(byName(backendCapabilityConsistencyChecks({ declared: { reportsTokenUsage: true, supportsSessionReuse: false }, metricsInput: 5, sessionReuseRejected: false })).get("supportsSessionReuseConsistency").pass, false);
  assert.equal(byName(backendCapabilityConsistencyChecks({ declared: { reportsTokenUsage: true, supportsSessionReuse: true }, metricsInput: 5, sessionAnchorPresent: false })).get("supportsSessionReuseConsistency").pass, false);
});

test("kernel【判据升级 2026-09-21】: supportsSessionReuse=true 只认真实跨 run 恢复证据——session 锚点不再顶替", () => {
  const byName = (checks) => new Map(checks.map((c) => [c.name, c]));
  const declared = { reportsTokenUsage: true, supportsSessionReuse: true, reportsCommandExitCode: true, supportsRoleContract: true };
  // TD-183：role 判据的证据组 = 可证正常完成的探针 run + marker 回显（判定面）
  // ——合成一份绑定探针 runId 的 completed transcript。
  const probeCompleted = (runId) => roleProbeRunCompletion({
    runId,
    events: [
      { type: "run.started", seq: 1, runId, agentId: "a", cwd: "c" },
      { type: "run.state_change", from: "pending", to: "running", seq: 2, runId },
      { type: "run.completed", seq: 3, runId },
      { type: "run.state_change", from: "running", to: "completed", seq: 4, runId },
    ],
  });
  // 旧判据形状（sessionAnchorPresent=true 但无真恢复证据）→ 红：只证明会话建立
  // 不证明能恢复（ADR-0032 §2 判据升级）。
  const anchorOnly = backendCapabilityConsistencyChecks({ declared, metricsInput: 5, sessionAnchorPresent: true });
  assert.equal(byName(anchorOnly).get("supportsSessionReuseConsistency").pass, false, "session 锚点不再构成 declared=true 的判据");
  assert.match(byName(anchorOnly).get("supportsSessionReuseConsistency").detail, /never a bare session id/);
  // 真恢复证据（Phase 6 形状被接受）→ 绿。
  const accepted = backendCapabilityConsistencyChecks({
    declared, metricsInput: 5,
    resumeEvidence: { accepted: true, detail: "real cross-run resume evidence accepted: run1 → run2 same session" },
    roleContractEchoed: true,
    roleProbeCompletion: probeCompleted("run_probe_ok"),
    commandExitCodeEvidence: { passed: true },
  });
  for (const name of ["supportsSessionReuseConsistency", "supportsRoleContractConsistency", "reportsCommandExitCodeConsistency", "reportsTokenUsageConsistency"]) {
    assert.equal(byName(accepted).get(name).pass, true, `${name} 全证据 → 绿`);
  }
  // 证据被拒（accepted=false）→ 红，detail 带拒绝原因。
  const rejected = backendCapabilityConsistencyChecks({
    declared, metricsInput: 5,
    resumeEvidence: { accepted: false, detail: "session-reuse evidence rejected: backendSessionId not identical across runs" },
    roleContractEchoed: true,
    roleProbeCompletion: probeCompleted("run_probe_ok"),
    commandExitCodeEvidence: { passed: true },
  });
  assert.equal(byName(rejected).get("supportsSessionReuseConsistency").pass, false);
  assert.match(byName(rejected).get("supportsSessionReuseConsistency").detail, /rejected: backendSessionId not identical/);
});

test("kernel: 声明闭集全量轴——roleContract/exitCode 各双向 + 无探针面轴记 N/A（带原因）", () => {
  const byName = (checks) => new Map(checks.map((c) => [c.name, c]));
  const names = backendCapabilityConsistencyChecks({ declared: {} }).map((c) => c.name);
  assert.deepEqual([...names].sort(), [
    "replayByRespawnConsistency",
    "reportsCommandExitCodeConsistency",
    "reportsTokenUsageConsistency",
    "supportsInFlightCorrectionConsistency",
    "supportsRoleContractConsistency",
    "supportsSessionReuseConsistency",
  ], "六轴闭集（snapshot 全量成员各一检查）");

  // supportsRoleContract（TD-183 语义）：只有可证正常完成的探针 run 才进入
  // marker 判定——completed 缺回显 → 红（真实能力红，旧语义保持）；completed
  // 有回显 → 绿；探针未可证完成 → inconclusive（能力未评估，不假红更不置绿）；
  // false 未拒绝 → 红；false 明确拒绝 → 绿。
  const completedProbe = roleProbeRunCompletion({
    runId: "run_probe_c",
    events: [
      { type: "run.started", seq: 1, runId: "run_probe_c", agentId: "a", cwd: "c" },
      { type: "run.state_change", from: "pending", to: "running", seq: 2, runId: "run_probe_c" },
      { type: "run.completed", seq: 3, runId: "run_probe_c" },
      { type: "run.state_change", from: "running", to: "completed", seq: 4, runId: "run_probe_c" },
    ],
  });
  const failedProbe = roleProbeRunCompletion({
    runId: "run_probe_f",
    events: [
      { type: "run.started", seq: 1, runId: "run_probe_f", agentId: "a", cwd: "c" },
      { type: "run.state_change", from: "pending", to: "running", seq: 2, runId: "run_probe_f" },
      { type: "run.error", seq: 3, runId: "run_probe_f", error: "backend transport failed", phase: "wait" },
      { type: "run.state_change", from: "running", to: "failed", seq: 4, runId: "run_probe_f", reason: "backend_error" },
    ],
  });
  const echoMissingAfterCompletion = byName(backendCapabilityConsistencyChecks({
    declared: { supportsRoleContract: true }, roleContractEchoed: false, roleProbeCompletion: completedProbe,
  }));
  assert.equal(echoMissingAfterCompletion.get("supportsRoleContractConsistency").pass, false, "正常完成缺 marker → 红（旧测试语义保持）");
  assert.equal(echoMissingAfterCompletion.get("supportsRoleContractConsistency").state, undefined, "完成后的 marker 缺失是 judged fail，不是 inconclusive");
  const echoPresentAfterCompletion = byName(backendCapabilityConsistencyChecks({
    declared: { supportsRoleContract: true }, roleContractEchoed: true, roleProbeCompletion: completedProbe,
  }));
  assert.equal(echoPresentAfterCompletion.get("supportsRoleContractConsistency").pass, true, "正常完成 + 回显 → 绿");
  for (const echoed of [true, false]) {
    const inconclusiveProbe = byName(backendCapabilityConsistencyChecks({
      declared: { supportsRoleContract: true }, roleContractEchoed: echoed, roleProbeCompletion: failedProbe,
    }));
    assert.equal(inconclusiveProbe.get("supportsRoleContractConsistency").pass, false, `探针未完成不得置绿（echoed=${echoed}）`);
    assert.equal(inconclusiveProbe.get("supportsRoleContractConsistency").state, "inconclusive", `探针 failed → 能力未评估（echoed=${echoed}——回显在场也不得判能力）`);
    assert.match(inconclusiveProbe.get("supportsRoleContractConsistency").stateReason, /did not verifiably complete/);
  }
  const silentDrop = byName(backendCapabilityConsistencyChecks({ declared: { supportsRoleContract: false }, systemPromptRejected: false }));
  assert.equal(silentDrop.get("supportsRoleContractConsistency").pass, false, "声明不支持而 systemPrompt 配置被静默接受 → 红");
  const rejected = byName(backendCapabilityConsistencyChecks({ declared: { supportsRoleContract: false }, systemPromptRejected: true }));
  assert.equal(rejected.get("supportsRoleContractConsistency").pass, true, "明确拒绝 = 正确结果");
  // 探针完成事实缺席（未提供投影）→ inconclusive：不置绿，也不得在无完成事实时红成"合同未送达"（TD-183）。
  const noFacts = byName(backendCapabilityConsistencyChecks({ declared: { supportsRoleContract: true }, roleContractEchoed: false }));
  assert.equal(noFacts.get("supportsRoleContractConsistency").pass, false, "inconclusive 绝不置绿");
  assert.equal(noFacts.get("supportsRoleContractConsistency").state, "inconclusive");
  assert.match(noFacts.get("supportsRoleContractConsistency").stateReason, /capability not assessed|no probe completion facts/);

  // reportsCommandExitCode：true 需 commandsPassed 正向证据；false 记 N/A（带原因，不置绿不算失败）。
  const exitGreen = byName(backendCapabilityConsistencyChecks({ declared: { reportsCommandExitCode: true }, commandExitCodeEvidence: { passed: true } }));
  assert.equal(exitGreen.get("reportsCommandExitCodeConsistency").pass, true);
  const exitRed = byName(backendCapabilityConsistencyChecks({ declared: { reportsCommandExitCode: true }, commandExitCodeEvidence: { passed: false } }));
  assert.equal(exitRed.get("reportsCommandExitCodeConsistency").pass, false);
  const exitNa = byName(backendCapabilityConsistencyChecks({ declared: { reportsCommandExitCode: false } }));
  const naCheck = exitNa.get("reportsCommandExitCodeConsistency");
  assert.equal(naCheck.state, "not-applicable");
  assert.equal(naCheck.pass, false, "N/A 绝不置绿");
  assert.match(naCheck.stateReason, /reportsCommandExitCode=false/);

  // supportsInFlightCorrection / replayByRespawn：无组件层机械探针面 → N/A + 原因
  //（声明值不改变该判定——该两轴在本层无面可探，如实记录）。
  for (const name of ["supportsInFlightCorrectionConsistency", "replayByRespawnConsistency"]) {
    for (const declaredValue of [true, false]) {
      const c = byName(backendCapabilityConsistencyChecks({ declared: { [name.replace("Consistency", "")]: declaredValue } })).get(name);
      assert.equal(c.state, "not-applicable", `${name}（declared=${declaredValue}）无探针面 → N/A`);
      assert.ok(c.stateReason.length > 20, `${name} 的 N/A 必须带原因`);
      assert.equal(c.pass, false);
    }
  }
});

// ── TD-183：role 探针完成事实（只有可证正常完成才进入能力判定）─────────────────
//
// 完成事实 = 当前探针【自己 runId】的持久 transcript 投影（信封绑定 + 共享
// inferState + run.completed 事实背书）；其余形状一律 completed:false + 原因，
// 消费侧如实 inconclusive——探针未完成 = 能力未评估，不假红更不置绿，也绝不凭
// run.error/backend_error 文本推外部原因（无错误签名词表）。

const TD183_PROBE_RUN = "run_role_probe_self";

function td183BoundEvents(overrides = []) {
  return [
    { type: "run.started", seq: 1, runId: TD183_PROBE_RUN, agentId: "a", cwd: "c" },
    { type: "run.state_change", from: "pending", to: "running", seq: 2, runId: TD183_PROBE_RUN },
    ...overrides,
  ];
}

test("TD-183 kernel: roleProbeRunCompletion——只认探针自己 runId 的可证正常完成；其余一律 completed:false + 原因", () => {
  const completedEvents = td183BoundEvents([
    { type: "run.completed", seq: 3, runId: TD183_PROBE_RUN },
    { type: "run.state_change", from: "running", to: "completed", seq: 4, runId: TD183_PROBE_RUN },
  ]);
  const ok = roleProbeRunCompletion({ runId: TD183_PROBE_RUN, events: completedEvents });
  assert.equal(ok.completed, true, "run.completed 事实 + completed 投影 → 可证正常完成");
  assert.equal(ok.state, "completed");

  // 各未完成形状（failed / timed_out / aborted / pending / 未知投影）→ completed:false，
  // 且原因只陈述投影事实，不含外部原因猜测（无 network/blocked 词表）。
  const incompleteShapes = {
    failed: [{ type: "run.error", seq: 3, runId: TD183_PROBE_RUN, error: "DeepSeek API request failed", phase: "wait" }, { type: "run.state_change", from: "running", to: "failed", seq: 4, runId: TD183_PROBE_RUN, reason: "backend_error" }],
    timed_out: [{ type: "run.timed_out", seq: 3, runId: TD183_PROBE_RUN }, { type: "run.state_change", from: "running", to: "timed_out", seq: 4, runId: TD183_PROBE_RUN }],
    aborted: [{ type: "run.aborted", seq: 3, runId: TD183_PROBE_RUN }, { type: "run.state_change", from: "running", to: "aborted", seq: 4, runId: TD183_PROBE_RUN }],
    pending: [],
    // 未知投影（state_change.to 不在已知闭集）同样不得算完成。
    unknownProjection: [{ type: "run.state_change", from: "running", to: "quantum", seq: 3, runId: TD183_PROBE_RUN }],
    // 仅 state_change 主张 completed 但无 run.completed 事实背书 → 不算（与
    // completionBackedByEvent 同款纪律：断流/伪造完成不制造成功证据）。
    unbackedCompletedClaim: [{ type: "run.state_change", from: "running", to: "completed", seq: 3, runId: TD183_PROBE_RUN }],
  };
  for (const [shape, overrides] of Object.entries(incompleteShapes)) {
    const out = roleProbeRunCompletion({ runId: TD183_PROBE_RUN, events: td183BoundEvents(overrides) });
    assert.equal(out.completed, false, `${shape} 不得算可证正常完成`);
    assert.equal(typeof out.reason === "string" && out.reason.length > 0, true, `${shape} 必须带原因`);
    assert.doesNotMatch(out.reason, /network|blocked/i, `${shape} 的原因不得推外部类型（无错误签名词表）`);
  }

  // 缺 runId / 空 events / 读取失败 → completed:false。
  for (const [shape, args] of Object.entries({
    missingRunId: { runId: null, events: completedEvents },
    emptyRunId: { runId: "", events: completedEvents },
    noEvents: { runId: TD183_PROBE_RUN, events: [] },
    notArrayEvents: { runId: TD183_PROBE_RUN, events: "run_role_probe_self.jsonl" },
    readFailure: { runId: TD183_PROBE_RUN, events: [], readError: "ENOENT: transcript unreadable" },
  })) {
    const out = roleProbeRunCompletion(args);
    assert.equal(out.completed, false, `${shape} → 不得算完成`);
    assert.ok(out.reason.length > 0, `${shape} 必须带原因`);
  }

  // 外 run 状态不能洗绿：事件信封绑定别的 runId（或缺信封）→ 绑定失败，不得算完成。
  const foreignRun = "run_someone_elses_run";
  const foreignEvents = [
    { type: "run.started", seq: 1, runId: foreignRun, agentId: "a", cwd: "c" },
    { type: "run.completed", seq: 2, runId: foreignRun },
    { type: "run.state_change", from: "running", to: "completed", seq: 3, runId: foreignRun },
  ];
  const foreign = roleProbeRunCompletion({ runId: TD183_PROBE_RUN, events: foreignEvents });
  assert.equal(foreign.completed, false, "外 run 的 completed transcript 不得顶替当前探针的完成事实");
  assert.match(foreign.reason, /runId/);
  const unbound = roleProbeRunCompletion({
    runId: TD183_PROBE_RUN,
    events: [{ type: "run.started", seq: 1 }, { type: "run.completed", seq: 2 }, { type: "run.state_change", from: "running", to: "completed", seq: 3 }],
  });
  assert.equal(unbound.completed, false, "缺 runId 信封的事件不得构成完成证据（fail-closed）");
});

test("kernel G1/G5: sessionReuseEvidenceFromPhase6File 交叉核原始素材，任一矛盾都不得 accepted", () => {
  // 仓库内真实证据文件（Phase 6 产物）必须被接受。
  const real = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "reliability", "dsh-acp", "evidence", "phase6-session-reuse.json"), "utf8"));
  const accepted = sessionReuseEvidenceFromPhase6File(real);
  assert.equal(accepted.accepted, true, "仓库内 Phase 6 真证据被接受");
  assert.ok(accepted.detail.includes(`same provider session ${real.steps.run1.backendSessionId}`),
    "the acceptance names the provider session the evidence itself recorded");
  assert.match(accepted.detail, /3\/3 fail-closed negatives refused/);

  assert.equal(real.embeddedEvidence?.format, "phase6-session-reuse-self-contained-v1");
  assert.ok(Array.isArray(real.embeddedEvidence?.evidenceLines), "正向关键 transcript 事实必须内嵌");
  assert.equal(real.embeddedEvidence?.negativeControls?.length, 3, "三条负对照输入与拒绝形状必须内嵌");

  // 篡改 1：两次 runId 改成同一个，claims 仍全 true → 拒。
  const sameRun = structuredClone(real);
  sameRun.steps.run2.runId = sameRun.steps.run1.runId;
  assert.equal(sessionReuseEvidenceFromPhase6File(sameRun).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(sameRun).detail, /distinct runIds|evidence line.*runId/i);

  // 篡改 2：被引用证据行指向不存在的 id → 拒。
  const missingLine = structuredClone(real);
  missingLine.steps.run2.evidenceRefs.resumeSystem = "missing-evidence-line";
  assert.equal(sessionReuseEvidenceFromPhase6File(missingLine).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(missingLine).detail, /referenced evidence line/i);

  // 篡改 3：恢复轮的 transcript resume 事实改错，claims 仍全 true → 拒。
  const wrongResumeFact = structuredClone(real);
  const resumeLine = wrongResumeFact.embeddedEvidence.evidenceLines
    .find((line) => line.id === wrongResumeFact.steps.run2.evidenceRefs.resumeSystem);
  resumeLine.fact = "session/new";
  assert.equal(sessionReuseEvidenceFromPhase6File(wrongResumeFact).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(wrongResumeFact).detail, /resume.*fact|resumeSystemFact/i);

  // 篡改 4：第二次 marker 回显改错（auditor 原反例），claims 仍全 true → 拒。
  const wrongEcho = structuredClone(real);
  wrongEcho.steps.run2.assistantEcho = "WRONG_MARKER_ECHO";
  assert.equal(sessionReuseEvidenceFromPhase6File(wrongEcho).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(wrongEcho).detail, /assistant.*evidence line|marker echo/i);

  // 篡改 5：会话 id 在原始行与摘要两处都清空，避免只靠交叉矛盾抓红 → 拒。
  const emptySession = structuredClone(real);
  emptySession.steps.run1.backendSessionId = "";
  emptySession.steps.run2.backendSessionId = "";
  for (const line of emptySession.embeddedEvidence.evidenceLines) {
    if (line.type === "session.created") line.backendSessionId = "";
  }
  assert.equal(sessionReuseEvidenceFromPhase6File(emptySession).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(emptySession).detail, /non-empty provider session id/i);

  // 篡改 6：证据行自己的 runId 与引用它的步骤不一致 → 拒。
  const wrongLineRun = structuredClone(real);
  const createdLine = wrongLineRun.embeddedEvidence.evidenceLines
    .find((line) => line.id === wrongLineRun.steps.run2.evidenceRefs.sessionCreated);
  createdLine.runId = wrongLineRun.steps.run1.runId;
  assert.equal(sessionReuseEvidenceFromPhase6File(wrongLineRun).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(wrongLineRun).detail, /evidence line.*runId/i);

  // 篡改 7：负对照原始拒绝形状与 pass 布尔矛盾 → 拒。
  const badNegative = structuredClone(real);
  badNegative.embeddedEvidence.negativeControls[0].refusal.refused = false;
  assert.equal(sessionReuseEvidenceFromPhase6File(badNegative).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(badNegative).detail, /negativeA.*raw refusal|negative control/i);

  // 既有篡改：两次 run 的 backendSessionId 不同 → 拒。
  const sidDrift = structuredClone(real);
  sidDrift.steps.run2.backendSessionId = "00000000-1111-4222-8333-444444444444";
  assert.equal(sessionReuseEvidenceFromPhase6File(sidDrift).accepted, false);
  assert.match(sessionReuseEvidenceFromPhase6File(sidDrift).detail, /not identical across runs/);
  // 篡改 2：run2 未走 resume 路由 → 拒（两次全新会话不是恢复）。
  const freshTurn = structuredClone(real);
  freshTurn.steps.run2.runSessionReuseTurn = "first";
  assert.match(sessionReuseEvidenceFromPhase6File(freshTurn).detail, /not routed as a resume turn/);
  // 篡改 3：负对照缺失 → 拒（无 fail-closed 证明的"恢复"不可信）。
  const noNegatives = structuredClone(real);
  delete noNegatives.negativeB;
  assert.match(sessionReuseEvidenceFromPhase6File(noNegatives).detail, /fail-closed negatives incomplete/);
  // 形状坏 → 拒。
  assert.match(sessionReuseEvidenceFromPhase6File(null).detail, /not an object/);
  assert.match(sessionReuseEvidenceFromPhase6File({ steps: {} }).detail, /missing run1\/run2 runIds/);

  const runtimeVersionDrift = structuredClone(real);
  runtimeVersionDrift.dsh = "999.0.0-drifted";
  assert.equal(sessionReuseEvidenceFromPhase6File(runtimeVersionDrift).accepted, false,
    "evidence metadata that disagrees with its bound runtime identity must be rejected");

  const currentRuntimeDrift = sessionReuseEvidenceFromPhase6File(real, {
    expectedRuntimeIdentity: {
      ...real.runtimeIdentity,
      fingerprint: "v1-current-runtime-drifted",
      verified: true,
    },
  });
  assert.equal(currentRuntimeDrift.accepted, false, "old evidence must not endorse a newly fingerprinted runtime");
  assert.match(currentRuntimeDrift.detail, /runtime fingerprint/i);
});

test("kernel G2: session reuse 证据不足是 inconclusive；只有自洽原始事实证实失败才是 fail", () => {
  const real = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "reliability", "dsh-acp", "evidence", "phase6-session-reuse.json"), "utf8"));
  const declared = { reportsTokenUsage: false, supportsSessionReuse: true };
  const reuseCheck = (resumeEvidence) => backendCapabilityConsistencyChecks({
    declared,
    metricsInput: null,
    resumeEvidence,
  }).find((entry) => entry.name === "supportsSessionReuseConsistency");

  const missing = reuseCheck(null);
  assert.equal(missing.state, "inconclusive");
  assert.ok(missing.stateReason.length > 0);

  const unparseable = reuseCheck(sessionReuseEvidenceFromPhase6File("{not-json"));
  assert.equal(unparseable.state, "inconclusive");
  assert.match(unparseable.stateReason, /not an object/i);

  const staleIdentity = reuseCheck(sessionReuseEvidenceFromPhase6File(real, {
    expectedRuntimeIdentity: {
      ...real.runtimeIdentity,
      fingerprint: "v1-current-runtime-drifted",
      verified: true,
    },
  }));
  assert.equal(staleIdentity.state, "inconclusive");
  assert.match(staleIdentity.stateReason, /runtime fingerprint/i);

  // 同时改摘要、被引用原始行和派生 claims，得到“自洽但明确失败”的恢复结果：
  // 这才是 fail，而不是证据文件缺失/坏 JSON/身份过期。
  const provenFailure = structuredClone(real);
  const markerLine = provenFailure.embeddedEvidence.evidenceLines
    .find((line) => line.id === provenFailure.steps.run2.evidenceRefs.assistant);
  markerLine.text = "A_DIFFERENT_NONEMPTY_MARKER";
  provenFailure.steps.run2.assistantEcho = markerLine.text;
  provenFailure.positive.claims.contextCarried = false;
  provenFailure.positive.pass = false;
  provenFailure.pass = false;
  const failedEvidence = sessionReuseEvidenceFromPhase6File(provenFailure);
  assert.equal(failedEvidence.state, "fail");
  assert.equal(reuseCheck(failedEvidence).state, "fail");
});

test("component ledger glue F9: stable refresh replaces prior, newly drifted history survives, zombie key is pruned", () => {
  const makeBackendRecord = ({ name, codeRef, fingerprint, result = "pass" }) => recordComponentCheck({
    kind: "backend",
    name,
    codeRef,
    runtimeIdentity: {
      distribution: name,
      version: "1.0.0",
      binaryPath: `C:/bin/${name}.exe`,
      fingerprint,
      verified: true,
    },
    result,
    checks: [{ name: "probe", pass: result === "pass", detail: result }],
    fixture: null,
  });
  const stablePrior = makeBackendRecord({ name: "claude-code", codeRef: CODE_REF, fingerprint: "v1-stable" });
  const driftPrior = makeBackendRecord({ name: "codex", codeRef: CODE_REF, fingerprint: "v1-old" });
  const zombie = makeBackendRecord({ name: "codex", codeRef: "OLDCODE", fingerprint: "v1-zombie" });
  const stableFresh = makeBackendRecord({ name: "claude-code", codeRef: CODE_REF, fingerprint: "v1-stable", result: "fail" });
  const driftFresh = makeBackendRecord({ name: "codex", codeRef: CODE_REF, fingerprint: "v1-new" });

  const out = mergeComponentCheckRunRecords(
    [stablePrior, driftPrior, zombie],
    [stableFresh, driftFresh],
    { at: NOW },
  );

  assert.equal(out.driftCount, 1);
  assert.equal(out.records.filter((r) => r.key === stableFresh.key).length, 1, "stable same-key refresh must not duplicate");
  assert.equal(out.records.find((r) => r.key === stableFresh.key).result, "fail", "fresh record must replace stable prior");
  assert.equal(out.records.find((r) => r.key === driftPrior.key).advisory?.code, "runtime-drifted",
    "only the newly annotated drift record is retained as history");
  assert.equal(out.records.filter((r) => r.key === driftFresh.key).length, 1);
  assert.equal(out.records.some((r) => r.key === zombie.key), false, "old codeRef zombie must be pruned");
  assert.equal(out.records.length, 3, "one stable fresh + one drifted history + one drift fresh");

  const entrySource = readFileSync(ENTRY, "utf8");
  assert.match(entrySource, /mergeComponentCheckRunRecords\(priorRecords, freshRecords, \{ at: NOW \}\)/,
    "the production entry must use the tested merge glue rather than rebuilding the old concatenation path");
  assert.doesNotMatch(entrySource, /\[\.\.\.driftedAnnotated, \.\.\.freshRecords\]/,
    "the duplicate-producing full-prior concatenation must not return");
});

test("b158a 修复二 源级钉：component-check 缺省注册表走 pairedDefaultRegistryPath(ROOT)", () => {
  const source = readFileSync(ENTRY, "utf8");
  assert.match(source, /getArg\("registry"\) \|\| pairedDefaultRegistryPath\(ROOT\)/, "缺省注册表走单一出处");
  assert.ok(!/join\(ROOT, "config", "agents\.json"\)/.test(source), "不再写死 config/agents.json");
});


test("kernel: SESSION_REUSE_EVIDENCE_SOURCES 只登记真实派发证据路径（deepseek-acp/codex → phase6）", () => {
  assert.deepEqual(Object.keys(SESSION_REUSE_EVIDENCE_SOURCES), ["deepseek-acp", "codex"]);
  assert.deepEqual(Object.keys(SESSION_REUSE_EVIDENCE_SOURCES), Object.keys(PHASE6_BACKEND_SHAPES),
    "证据登记表与形状表必须逐键 1:1——登记了证据就必须有判定形状，反之亦然");
  const source = SESSION_REUSE_EVIDENCE_SOURCES["deepseek-acp"];
  assert.equal(source.path, "scripts/reliability/dsh-acp/evidence/phase6-session-reuse.json");
  assert.ok(existsSync(join(REPO_ROOT, source.path)), "登记的证据路径必须真实存在");
  assert.ok(existsSync(join(REPO_ROOT, source.drill)), "登记的 drill 路径必须真实存在");
  const drillSource = readFileSync(join(REPO_ROOT, source.drill), "utf8");
  assert.match(drillSource, /phase6-session-reuse-self-contained-v1/,
    "真实 drill 重跑后仍必须生成自足证据，不能把文件覆盖回外部转录依赖形状");
  assert.match(drillSource, /probeRuntimeIdentity/,
    "真实 drill 必须把运行时身份写入证据，未来重跑不能丢失身份绑定");
  // TD-184（2026-10-09）：codex drill。证据+共享 drill 脚本
  // 必须真实在场；脚本必须保留自足证据形状与身份绑定（与 dsh 先例同钉）。
  const sharedDrill = "scripts/reliability/session-reuse-drill.mjs";
  for (const backend of ["codex"]) {
    const entry = SESSION_REUSE_EVIDENCE_SOURCES[backend];
    assert.equal(entry.drill, sharedDrill);
    assert.ok(existsSync(join(REPO_ROOT, entry.path)), `${backend} 证据文件必须真实存在`);
  }
  assert.ok(existsSync(join(REPO_ROOT, sharedDrill)), "共享 drill 脚本必须真实存在");
  const sharedSource = readFileSync(join(REPO_ROOT, sharedDrill), "utf8");
  assert.match(sharedSource, /phase6-session-reuse-self-contained-v1/,
    "共享 drill 生成自足证据的形状标记不得被移除");
  assert.match(sharedSource, /probeRuntimeIdentity/,
    "共享 drill 必须绑定运行时身份");
  assert.match(sharedSource, /LEAD_FRESH/,
    "共享 drill 必须保留 N-D 新会话差分对照（fresh lead），不得为过测移除");
  // run 记录按项目分桶存放：两个 drill 只经 drillRuns.mjs 读取，不各自拼路径或枚举。
  for (const [name, text] of [[source.drill, drillSource], [sharedDrill, sharedSource]]) {
    assert.match(text, /scripts\/reliability\/drillRuns\.mjs/, `${name} reads run records through drillRuns.mjs`);
    assert.doesNotMatch(text, /join\(runDir, `\$\{[^}]*\}\.jsonl`\)/, `${name} must not build a flat transcript path`);
    assert.doesNotMatch(text, /listTranscriptsDeep|resolveTranscriptPath/, `${name} must not enumerate or resolve run records itself`);
  }
});

test("drillRuns: the negative-A snapshot keys run records by bucketed path, so a same-named record in another bucket is new", () => {
  const runDir = join(tmpdir(), "drill-runs-fixture");
  const tree = (bucketsWithRecord) => {
    const dirs = new Map([[runDir, ["run_flat.jsonl"]], [join(runDir, "projects"), [".index.json", ...Object.keys(bucketsWithRecord)]]]);
    for (const [bucket, names] of Object.entries(bucketsWithRecord)) dirs.set(join(runDir, "projects", bucket), names);
    return {
      existsSync: (p) => dirs.has(p),
      readdirSync: (p) => {
        if (!dirs.has(p)) throw Object.assign(new Error(`ENOENT ${p}`), { code: "ENOENT" });
        return dirs.get(p);
      },
      statSync: (p) => ({ isDirectory: () => dirs.has(p) }),
    };
  };
  const before = transcriptSnapshot(runDir, { io: tree({ a: ["run_existing.jsonl"] }) });
  assert.equal(before.size, 2, "the flat record and the bucketed record are both listed");
  const sameNameElsewhere = transcriptSnapshot(runDir, { io: tree({ a: ["run_existing.jsonl"], b: ["run_existing.jsonl"] }) });
  assert.deepEqual(addedSince(before, sameNameElsewhere), [join("projects", "b", "run_existing.jsonl")]);
  assert.deepEqual(addedSince(before, before), [], "an unchanged tree adds nothing");
});

// TD-184（2026-10-09，astra+opus 会审修）：CLI 形状验证器的正反例。夹具为
// 合成材料（零 token）——形状交叉核对/暗号泄漏防线/差分对照缺失/占位 id/
// 错登拒绝逐一钉死；真证据由真实 drill 产出。
function cliEvidenceBase({ backend = "codex", distribution = "codex" } = {}) {
  const marker = "WAO_REUSE_P6_TESTMARKER_ABC123";
  const run1 = "run_vc_drill_1";
  const run2 = "run_vc_drill_2";
  const run3 = "run_vc_drill_3";
  const fresh = "run_vc_drill_fresh";
  const negc = "run_vc_drill_negc";
  const sid = "th_native_session_id";
  const run2Prompt = "Reply with exactly the marker string you were asked to remember earlier, and nothing else.";
  const msgA = "sessionReuse: prior run has a bound session.created but no addressable provider session id (backendSessionId missing/empty/non-string) — refusing resume instead of silently starting a fresh provider conversation";
  const msgB = "sessionReuse: routing entry for this (lead session, workspace, agent) is damaged — refusing dispatch instead of guessing a fresh conversation";
  const msgC = "ERROR: no rollout found for the requested thread id";
  const lines = (id, runId, rest) => ({ id, runId, ...rest });
  return {
    drill: `TD-184 phase6 session-reuse association (real dispatch, ${backend})`,
    date: "2026-10-09T00:00:00.000Z",
    backend,
    runtimeIdentity: { verified: true, distribution, version: "0.0.0-test", fingerprint: `fp-${distribution}-test` },
    marker,
    steps: {
      run1: { runId: run1, accepted: true, providerSessionRouting: "first_turn_requested", state: "completed", backendSessionId: sid, runSessionReuseTurn: "first", assistantEcho: "MARKER_STORED", toolEventCount: 0, evidenceRefs: { sessionCreated: "run1-session-created", sessionReuse: "run1-session-reuse", assistant: "run1-assistant", terminal: "run1-terminal" } },
      run2: { runId: run2, accepted: true, providerSessionRouting: "resume_requested", state: "completed", backendSessionId: sid, runSessionReuseTurn: "resume", assistantEcho: marker, evidenceRefs: { sessionCreated: "run2-session-created", sessionReuse: "run2-session-reuse", assistant: "run2-assistant", terminal: "run2-terminal" } },
      run3: { runId: run3, accepted: true, providerSessionRouting: "resume_requested", state: "completed", backendSessionId: sid, runSessionReuseTurn: "resume", assistantEcho: marker, evidenceRefs: { sessionCreated: "run3-session-created", sessionReuse: "run3-session-reuse", assistant: "run3-assistant", terminal: "run3-terminal" } },
      negD_fresh_control: { runId: fresh, accepted: true, providerSessionRouting: "first_turn_requested" },
      negA_dispatch: {},
      negB_dispatch: {},
      negC_dispatch: { runId: negc, accepted: true, providerSessionRouting: "resume_requested" },
    },
    positive: {
      pass: true,
      sameProviderSessionObserved: true,
      claims: {
        resumeTurnRouted: true,
        nativeSessionObservedAllRuns: true,
        sameProviderSessionAcrossRuns: true,
        contextCarried: true,
        chainDepthTwoResumes: true,
        terminalState: "completed",
      },
    },
    negativeD: { evidenceRef: "negativeD", runId: fresh, state: "completed", runSessionReuseTurn: "first", markerEchoed: false, assistantEcho: "I was not told any marker string.", pass: true, evidenceRefs: { sessionReuse: "negd-session-reuse", assistant: "negd-assistant", terminal: "negd-terminal" } },
    negativeA: { evidenceRef: "negativeA", refused: true, message: msgA, noTranscriptForRefusedDispatch: true, pass: true },
    negativeB: { evidenceRef: "negativeB", refused: true, message: msgB, pass: true },
    negativeC: { evidenceRef: "negativeC", state: "failed", spawnError: msgC, nativeSessionIdObserved: false, providerSessionBoundEvents: 0, pass: true },
    embeddedEvidence: {
      format: "phase6-session-reuse-self-contained-v1",
      backend,
      marker,
      positiveInputs: {
        run1: { runId: run1, providerSessionRouting: "first_turn_requested", prompt: `Remember this marker string for later: ${marker}\nDo not use any tools.` },
        run2: { runId: run2, providerSessionRouting: "resume_requested", prompt: run2Prompt },
        run3: { runId: run3, providerSessionRouting: "resume_requested", prompt: run2Prompt },
        freshControl: { runId: fresh, providerSessionRouting: "first_turn_requested", prompt: run2Prompt },
      },
      evidenceLines: [
        lines("run1-session-created", run1, { type: "run.provider_session_bound", providerSessionId: sid }),
        lines("run1-session-reuse", run1, { type: "run.session_reuse", turn: "first" }),
        lines("run1-assistant", run1, { type: "run.event", kind: "message", role: "assistant", text: "MARKER_STORED" }),
        lines("run1-terminal", run1, { type: "run.completed", state: "completed" }),
        lines("run2-session-created", run2, { type: "run.provider_session_bound", providerSessionId: sid }),
        lines("run2-session-reuse", run2, { type: "run.session_reuse", turn: "resume" }),
        lines("run2-assistant", run2, { type: "run.event", kind: "message", role: "assistant", text: marker }),
        lines("run2-terminal", run2, { type: "run.completed", state: "completed" }),
        lines("run3-session-created", run3, { type: "run.provider_session_bound", providerSessionId: sid }),
        lines("run3-session-reuse", run3, { type: "run.session_reuse", turn: "resume" }),
        lines("run3-assistant", run3, { type: "run.event", kind: "message", role: "assistant", text: marker }),
        lines("run3-terminal", run3, { type: "run.completed", state: "completed" }),
        lines("negd-session-reuse", fresh, { type: "run.session_reuse", turn: "first" }),
        lines("negd-assistant", fresh, { type: "run.event", kind: "message", role: "assistant", text: "I was not told any marker string." }),
        lines("negd-terminal", fresh, { type: "run.completed", state: "completed" }),
      ],
      negativeControls: [
        { id: "negativeA", input: { kind: "prior-transcript-session-id", runId: run3, backendSessionId: "" }, refusal: { kind: "dispatch_refused", accepted: false, refused: true, message: msgA, noTranscriptCreated: true } },
        { id: "negativeB", input: { kind: "routing-entry-bytes", rawBytes: "{damaged-not-json" }, refusal: { kind: "dispatch_refused", accepted: false, refused: true, message: msgB } },
        { id: "negativeC", input: { kind: "prior-transcript-session-id", runId: run3, providerSessionId: "11111111-2222-4333-8444-555555555555" }, refusal: { kind: "resume_rejected", runId: negc, dispatchAccepted: true, providerSessionRouting: "resume_requested", terminalState: "failed", errorMessage: msgC, nativeSessionIdObserved: false, providerSessionBoundEvents: 0 } },
        { id: "negativeD", input: { kind: "fresh-lead-differential", runId: fresh, leadSession: "distinct-fresh-lead", prompt: run2Prompt }, control: { kind: "fresh_session_control", dispatchAccepted: true, providerSessionRouting: "first_turn_requested", turn: "first", terminalState: "completed", markerEchoed: false } },
      ],
    },
    pass: true,
  };
}

test("kernel: TD-184 CLI 形状验证器——合成正例通过 + 材料不得自选形状", () => {
  const base = cliEvidenceBase();
  const pass = sessionReuseEvidenceFromPhase6File(base, { backendName: "codex" });
  assert.equal(pass.accepted, true, `synthetic cli evidence must pass: ${pass.detail}`);
  assert.match(pass.detail, /fresh-lead differential control/);

  // 错登拒绝：codex 材料按 deepseek-acp 形状判 → backend 声明不匹配。
  const wrongKey = sessionReuseEvidenceFromPhase6File(cliEvidenceBase(), { backendName: "deepseek-acp" });
  assert.equal(wrongKey.accepted, false);

  // dsh 历史证据按 codex 形状判 → 无 backend 声明，拒绝（防错登）。
  const dshReal = JSON.parse(readFileSync(join(REPO_ROOT, "scripts", "reliability", "dsh-acp", "evidence", "phase6-session-reuse.json"), "utf8"));
  const crossRegistered = sessionReuseEvidenceFromPhase6File(dshReal, { backendName: "codex" });
  assert.equal(crossRegistered.accepted, false);
  assert.match(crossRegistered.detail, /declares backend/);

  // 未知后端：无形状即拒绝判定。
  const noShape = sessionReuseEvidenceFromPhase6File(base, { backendName: "zcode" });
  assert.equal(noShape.accepted, false);
  assert.match(noShape.detail, /no phase6 evidence shape registered/);

  // CLI 材料走 legacy 门（未指定形状）：deepseek 全杠不满足 → 不得 accepted。
  const legacyDoor = sessionReuseEvidenceFromPhase6File(base);
  assert.equal(legacyDoor.accepted, false);
});

test("kernel: TD-184 CLI 形状验证器——暗号泄漏/占位 id/差分缺失/坏 id 形状反例", () => {
  const clone = () => structuredClone(cliEvidenceBase());

  // 暗号泄漏进复述 prompt（三条 echo prompt 同变，先过同形检查再触发防线）→
  // 上下文携带主张作废。
  const leaked = clone();
  const leakedPrompt = `${cliEvidenceBase().embeddedEvidence.positiveInputs.run2.prompt} (it is ${leaked.marker})`;
  for (const key of ["run2", "run3", "freshControl"]) {
    leaked.embeddedEvidence.positiveInputs[key].prompt = leakedPrompt;
  }
  const r1 = sessionReuseEvidenceFromPhase6File(leaked, { backendName: "codex" });
  assert.equal(r1.accepted, false);
  assert.match(r1.detail, /marker plaintext/);

  // 占位 id 冒充 native → 拒绝。
  const placeholder = clone();
  placeholder.steps.run2.backendSessionId = "proc_12345";
  for (const line of placeholder.embeddedEvidence.evidenceLines) {
    if (line.id === "run2-session-created") line.providerSessionId = "proc_12345";
  }
  const r2 = sessionReuseEvidenceFromPhase6File(placeholder, { backendName: "codex" });
  assert.equal(r2.accepted, false);
  assert.match(r2.detail, /proc_ placeholder|native provider session id/i);

  // 差分对照缺席（只留 3 条负对照）→ CLI 形状要求 A/B/C/D 四条。
  const noDiff = clone();
  noDiff.embeddedEvidence.negativeControls = noDiff.embeddedEvidence.negativeControls.filter((c) => c.id !== "negativeD");
  const r3 = sessionReuseEvidenceFromPhase6File(noDiff, { backendName: "codex" });
  assert.equal(r3.accepted, false);
  assert.match(r3.detail, /four negative\/differential controls|incomplete/i);

  // 差分对照自己答出了暗号 → fresh 会话知道暗号 = 泄漏，正向结论不成立。
  const leakedFresh = clone();
  leakedFresh.negativeD.markerEchoed = true;
  leakedFresh.negativeD.assistantEcho = leakedFresh.marker;
  for (const line of leakedFresh.embeddedEvidence.evidenceLines) {
    if (line.id === "negd-assistant") line.text = leakedFresh.marker;
  }
  for (const c of leakedFresh.embeddedEvidence.negativeControls) {
    if (c.id === "negativeD") c.control.markerEchoed = true;
  }
  const r4 = sessionReuseEvidenceFromPhase6File(leakedFresh, { backendName: "codex" });
  assert.equal(r4.accepted, false);

  // N-C 错误文本不命中该后端上游拒绝形状 → 负对照不成立。
  const badShape = clone();
  const wrongError = "ERROR: something else entirely";
  badShape.negativeC.spawnError = wrongError;
  for (const c of badShape.embeddedEvidence.negativeControls) {
    if (c.id === "negativeC") c.refusal.errorMessage = wrongError;
  }
  const r5 = sessionReuseEvidenceFromPhase6File(badShape, { backendName: "codex" });
  assert.equal(r5.accepted, false);

  // 已退役 backend 名（决定 0123）：无登记形状 → 拒绝判定（不猜）。
  const retired = sessionReuseEvidenceFromPhase6File(cliEvidenceBase(), { backendName: "kimi-code" });
  assert.equal(retired.accepted, false);
  assert.match(retired.detail, /no phase6 evidence shape registered/);
});

// 验收修反例（2026-10-09 astra+opus 验收会审可复现误放行，双席各复现一部分）：
// M1 run1 零工具门、M2 在场必须为 0、M3 N-D 四方 runId 绑定与同 prompt。
test("kernel: TD-184 验收修——run1 零工具门与 N-D 四方绑定反例", () => {
  const clone = () => structuredClone(cliEvidenceBase());

  // M1：toolEventCount 改 9 → 不得 accepted。
  const usedTools = clone();
  usedTools.steps.run1.toolEventCount = 9;
  const m1a = sessionReuseEvidenceFromPhase6File(usedTools, { backendName: "codex" });
  assert.equal(m1a.accepted, false);

  // M1：字段删除（undefined）同样不得 accepted——零工具是登记判据非可选装饰。
  const noCount = clone();
  delete noCount.steps.run1.toolEventCount;
  const m1b = sessionReuseEvidenceFromPhase6File(noCount, { backendName: "codex" });
  assert.equal(m1b.accepted, false);

  // M2：run2 携带非零 toolEventCount（在场必须为 0）→ 不得 accepted。
  const run2Tools = clone();
  run2Tools.steps.run2.toolEventCount = 2;
  const m2 = sessionReuseEvidenceFromPhase6File(run2Tools, { backendName: "codex" });
  assert.equal(m2.accepted, false);

  // M3：fresh 派发摘要（steps.negD_fresh_control.runId）指向 run2 → 四方不一致。
  const swapped = clone();
  swapped.steps.negD_fresh_control.runId = swapped.steps.run2.runId;
  const m3a = sessionReuseEvidenceFromPhase6File(swapped, { backendName: "codex" });
  assert.equal(m3a.accepted, false);
  assert.match(m3a.detail, /not bound to one distinct run/);

  // M3：对照 prompt 与 run2 复述 prompt 不同（差分不成立）。
  const diffPrompt = clone();
  for (const c of diffPrompt.embeddedEvidence.negativeControls) {
    if (c.id === "negativeD") c.input.prompt = "some other prompt";
  }
  const m3b = sessionReuseEvidenceFromPhase6File(diffPrompt, { backendName: "codex" });
  assert.equal(m3b.accepted, false);
  assert.match(m3b.detail, /not same-prompt|differential is not same-prompt/);

  // M3：对照 prompt 携带暗号明文（astra 复现形）→ 不得 accepted。
  const markerPrompt = clone();
  for (const c of markerPrompt.embeddedEvidence.negativeControls) {
    if (c.id === "negativeD") c.input.prompt += ` (it is ${markerPrompt.marker})`;
  }
  const m3c = sessionReuseEvidenceFromPhase6File(markerPrompt, { backendName: "codex" });
  assert.equal(m3c.accepted, false);

  // M3：fresh 派发 accepted=false 冒充差分 → 不得 accepted。
  const notAccepted = clone();
  notAccepted.steps.negD_fresh_control.accepted = false;
  for (const c of notAccepted.embeddedEvidence.negativeControls) {
    if (c.id === "negativeD") c.control.dispatchAccepted = false;
  }
  const m3d = sessionReuseEvidenceFromPhase6File(notAccepted, { backendName: "codex" });
  assert.equal(m3d.accepted, false);
});

// 第 308 批：codex 旧形状不留兼容——会话号行写 session.created 却带真实会话号
//（进程式后端在绑定事实写侧之前的老记法）→ 校验不通过，材料必须重跑 drill。
test("kernel: 第 308 批——CLI 形状会话号行写 session.created 带真实 id（旧形状）→ 校验不通过", () => {
  const stale = structuredClone(cliEvidenceBase());
  for (const line of stale.embeddedEvidence.evidenceLines) {
    if (line.type === "run.provider_session_bound") {
      line.type = "session.created";
      line.backendSessionId = line.providerSessionId;
      delete line.providerSessionId;
    }
  }
  const r = sessionReuseEvidenceFromPhase6File(stale, { backendName: "codex" });
  assert.equal(r.accepted, false);
  assert.match(r.detail, /type "session\.created" is not "run\.provider_session_bound"/);
});

// 第 308 批：drill 取会话号与改写前任转录的共享函数（drillRuns.mjs）——假转录
// 直跑，零 token；会话号记法再变时这里先红。读取判定必须与生产读取函数一致。
test("kernel: 第 308 批——drill 会话号取证/前任转录改写函数按生产读取函数判定（假转录）", () => {
  const runId = "run_p308_fake";
  const nativeId = "01a276ca-1111-4222-8333-444444444444";
  const fakeId = "11111111-2222-4333-8444-555555555555";
  const newShape = [
    { type: "run.started", seq: 1, runId },
    { type: "session.created", seq: 2, runId, backend: "process", backendSessionId: "proc_40612" },
    { type: "run.provider_session_bound", seq: 3, runId, backend: "process", backendSessionId: "proc_40612", providerSessionId: nativeId },
    { type: "run.completed", seq: 4, runId, backendSessionId: "proc_40612" },
  ];

  // 新记法：会话号来自绑定事实，来源事件与字段名如实回报。
  assert.deepEqual(addressableProviderSession(newShape, runId),
    { id: nativeId, type: "run.provider_session_bound", field: "providerSessionId" });

  // 早夭 run（只有占位，绑定事实从未写）→ 读出占位算没有。
  const placeholderOnly = [newShape[0], newShape[1], newShape[3]];
  assert.equal(addressableProviderSession(placeholderOnly, runId), null);

  // deepseek-acp 记法（会话号仍在 session.created）行为不许变。
  const acpShape = [
    { type: "run.started", seq: 1, runId },
    { type: "session.created", seq: 2, runId, backend: "deepseek-acp", backendSessionId: nativeId },
  ];
  assert.deepEqual(addressableProviderSession(acpShape, runId),
    { id: nativeId, type: "session.created", field: "backendSessionId" });

  // 绑定事实损坏（重复且互相冲突）→ 抛错算没有。
  const damaged = [...newShape,
    { type: "run.provider_session_bound", seq: 5, runId, backend: "process", backendSessionId: "proc_40612", providerSessionId: fakeId }];
  assert.equal(addressableProviderSession(damaged, runId), null);

  // 负对照 C 改写：只动绑定事实的 providerSessionId，占位行逐字节不动；假 id 经
  // 同一个生产读取函数原样读出（= 真达上游的形状）。
  const retargeted = retargetProviderSessionId(newShape, runId, fakeId);
  assert.deepEqual(retargeted.find((e) => e.type === "session.created"), newShape[1], "spawn 占位行不动");
  assert.equal(addressableProviderSession(retargeted, runId)?.id, fakeId);
  const foreign = [{ type: "run.provider_session_bound", runId: "run_other", providerSessionId: nativeId }];
  assert.deepEqual(retargetProviderSessionId(foreign, runId, fakeId), foreign, "别的 run 的事件不动");

  // 负对照 A 改写：绑定事实整行移除 + session.created.backendSessionId 改空 →
  // 生产读取函数也读不出可寻址会话号（派发拒绝文案的来源形状）。
  const stripped = stripAddressableProviderSession(newShape, runId);
  assert.equal(stripped.some((e) => e.type === "run.provider_session_bound"), false, "绑定事实整行移除");
  assert.equal(stripped.find((e) => e.type === "session.created").backendSessionId, "");
  assert.equal(addressableProviderSession(stripped, runId), null);
  assert.deepEqual(stripAddressableProviderSession(foreign, runId), foreign, "别的 run 的事件不动");
});

test("kernel: 配置传递按支持范围——装配带 model → 值必须送达；装配无 model → 注入必须明确拒绝（ADR-0032 §2）", () => {
  const byName = (checks) => new Map(checks.map((c) => [c.name, c]));
  // 支持范围含模型选择（装配携带 model 块）：送达 → 绿；未送达/静默丢弃 → 红。
  assert.equal(byName(backendStartupConfigChecks({
    configuredModelId: "glm-5.3[1m]", startedModelId: "glm-5.3[1m]",
  })).get("backendStartupConfigPassed").pass, true);
  const dropped = backendStartupConfigChecks({ configuredModelId: "glm-5.3[1m]", startedModelId: null });
  assert.equal(dropped[0].pass, false, "下发的 model 块静默丢弃 → 红");
  assert.match(dropped[0].detail, /must actually reach the backend/);

  // 支持范围不含模型选择（装配无 model 块，如 deepseek-acp）：注入被明确拒绝
  // → 绿（拒绝即正确结果，证据入账）；未拒绝/静默接受 → 红。
  const rejected = backendStartupConfigChecks({
    configuredModelId: null,
    modelBlockRejected: true,
    rejectionEvidence: "deepseek-acp cannot express a model block; the model comes from the shipped acp profile session configOptions",
  });
  assert.equal(rejected[0].pass, true, "明确拒绝 = 正确结果（不得要求值必须送达）");
  assert.match(rejected[0].detail, /explicitly rejected/);
  assert.match(rejected[0].detail, /cannot express a model block/);
  const silent = backendStartupConfigChecks({ configuredModelId: null, modelBlockRejected: false });
  assert.equal(silent[0].pass, false, "静默接受/忽略越界参数 → 红");
  assert.match(silent[0].detail, /silently accepting\/ignoring an out-of-scope parameter is forbidden/);
  const unknown = backendStartupConfigChecks({ configuredModelId: null });
  assert.equal(unknown[0].pass, false, "探针未观察（null）→ 红，不得当绿");
});

test("kernel: stop 执行形态判定——装配携带 serveUrl → serve；无 serveUrl → process（缺 serveUrl 是进程形常态，绝非判负理由）", () => {
  assert.equal(backendStopFormOf({ serveUrl: "http://127.0.0.1:4297", backend: "kimi-web" }), "serve");
  // 进程式 backend（claude-code/codex/deepseek-acp/zcode）装配无 serveUrl。
  assert.equal(backendStopFormOf({ backend: "deepseek-acp", cwd: "." }), "process");
  assert.equal(backendStopFormOf({ backend: "claude-code", model: { id: "glm-5.3[1m]" } }), "process");
  // 空串/空白 serveUrl 不算 serve 证据；装配不可读（null）→ fail-closed 落 process
  // （该车道必须真实停掉 run，绝不因证据缺失静默换道）。
  assert.equal(backendStopFormOf({ serveUrl: "   " }), "process");
  assert.equal(backendStopFormOf(null), "process");
});

test("kernel: stop serve 形——既有语义保持（`wao stop` serve abort 车道 stopped===true + aborted + seq 单调）", () => {
  const byName = (checks) => new Map(checks.map((c) => [c.name, c]));
  const events = [
    { type: "run.started", agentId: "a", cwd: "c", seq: 1 },
    { type: "session.created", backendSessionId: "ses_1", serveUrl: "http://s", seq: 2 },
    { type: "run.aborted", seq: 3 },
    { type: "run.state_change", to: "aborted", seq: 4 },
  ];
  const green = byName(backendStopChecks({ form: "serve", stopAccepted: true, events }));
  assert.equal(green.get("stopAcknowledged").pass, true);
  assert.equal(green.get("stopStateAborted").pass, true);
  assert.equal(green.get("stopSeqMonotonic").pass, true);
  // serve 车道报错（如 serve 不可达）→ 红且 detail 带错误事实。
  const red = byName(backendStopChecks({ form: "serve", stopAccepted: false, events: [], errorDetail: "stopError=\"serve unreachable\"" }));
  assert.equal(red.get("stopAcknowledged").pass, false);
  assert.match(red.get("stopAcknowledged").detail, /stopped=false, stopError/);
});

test("kernel: stop process 形——`wao stop` 进程树击杀车道全绿路径（车辆确认 + 活目标被杀 + 途中 aborted fact + 终态唯一 + runner 退出 + seq 单调）", () => {
  const runId = "run_kernel_green";
  const ev = (e) => ({ runId, ...e });
  const events = [
    ev({ type: "run.started", agentId: "a", cwd: "c", seq: 1 }),
    ev({ type: "session.created", backend: "deepseek-acp", backendSessionId: "75c13e12-ce24-4409-b88e-59669cc70712", hostPid: 4242, seq: 2 }),
    ev({ type: "run.state_change", to: "running", seq: 3 }),
    ev({ type: "run.aborted", seq: 4 }),
    ev({ type: "run.state_change", to: "aborted", seq: 5 }),
  ];
  const checks = backendStopChecks({
    form: "process", runId, stopAccepted: true, events,
    runnerExited: true, stopVerified: true, processAliveBefore: true, taskkillCalled: true, processAliveAfter: false,
    stopOutcome: "killed",
  });
  const byName = new Map(checks.map((c) => [c.name, c]));
  assert.equal(byName.get("stopAcknowledged").pass, true);
  assert.equal(byName.get("stopStateAborted").pass, true);
  assert.equal(byName.get("stopSeqMonotonic").pass, true);
  // detail 打回执原值（不做比较结果投影）。
  assert.match(byName.get("stopAcknowledged").detail,
    /stopVehicleAcknowledged=true, verified=true, processAliveBefore=true, taskkillCalled=true, processAliveAfter=false, outcome=killed/);
  // 无跳过/不适用通道：三条全是 judged checks，全过即构成组件判定的绿。
  for (const c of checks) assert.notEqual(c.informational, true, "stop 断言不得 informational 化（ADR-0032 §8）");
  assert.equal(componentResultFromChecks(checks), "pass");
});

test("kernel【证伪】: stop process 形——自然完成/车辆未确认/验证未过/already_exited/runner 残留/缺值/终态不唯一/seq 回退各自红（模型自己跑完 ≠ stop 生效）", () => {
  const byName = (checks) => new Map(checks.map((c) => [c.name, c]));
  const runId = "run_kernel_red";
  const ev = (e) => ({ runId, ...e });
  const base = [
    ev({ type: "session.created", backend: "deepseek-acp", backendSessionId: "acp-sess", hostPid: 4242, seq: 1 }),
    ev({ type: "run.state_change", to: "running", seq: 2 }),
  ];
  const abortedTail = [
    ev({ type: "run.aborted", seq: 3 }),
    ev({ type: "run.state_change", to: "aborted", seq: 4 }),
  ];
  // 全绿回执（各反例只改一项）。
  const greenReceipt = { stopAccepted: true, runnerExited: true, stopVerified: true, processAliveBefore: true, taskkillCalled: true, processAliveAfter: false, stopOutcome: "killed" };
  // (a) run 自然完成先到（run.completed 在、无 run.aborted）：first-terminal-wins 下
  //     stop 输给自然终态不留 aborted fact——把 completed 读成 stop 生效是假绿。
  const natural = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt,
    events: [...base, ev({ type: "run.completed", seq: 3 }), ev({ type: "run.state_change", to: "completed", seq: 4 })],
  }));
  assert.equal(natural.get("stopAcknowledged").pass, false, "自然完成不得读成 stop 生效");
  assert.match(natural.get("stopAcknowledged").detail, /natural completion or already-exited is not a stop/);
  assert.equal(natural.get("stopStateAborted").pass, false, "终态 completed ≠ aborted");
  // (b) 停止车辆未确认（stop 回包 stopped:false——含 stop route unavailable 的
  //     退出码 0 形态）→ 红，detail 带事实（原值 false）。
  const vehicle = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, stopAccepted: false,
    events: [...base, ...abortedTail],
  }));
  assert.equal(vehicle.get("stopAcknowledged").pass, false);
  assert.match(vehicle.get("stopAcknowledged").detail, /stopVehicleAcknowledged=false/);
  // (c) 车辆确认但验证未过（verified:false / 击杀后进程仍活）→ 红。
  const unverified = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, stopVerified: false,
    events: [...base, ...abortedTail],
  }));
  assert.equal(unverified.get("stopAcknowledged").pass, false);
  assert.match(unverified.get("stopAcknowledged").detail, /verified=false/);
  const stillAlive = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, processAliveAfter: true,
    events: [...base, ...abortedTail],
  }));
  assert.equal(stillAlive.get("stopAcknowledged").pass, false);
  assert.match(stillAlive.get("stopAcknowledged").detail, /processAliveAfter=true/);
  // (c2) already_exited 形状：目标停止前已自己退出（processAliveBefore:false、
  //      taskkillCalled:false，verified 仍 true）——stop 没杀任何东西 → 红。
  const alreadyExited = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, processAliveBefore: false, taskkillCalled: false, stopOutcome: "already_exited",
    events: [...base, ...abortedTail],
  }));
  assert.equal(alreadyExited.get("stopAcknowledged").pass, false, "already_exited 不是 stop 杀的");
  assert.match(alreadyExited.get("stopAcknowledged").detail, /processAliveBefore=false, taskkillCalled=false/);
  // (c3) outcome 独立反例：taskkillCalled 只说明尝试过——taskkill 返回非零/调用
  //      报错后进程才退出，回执 outcome 是 already_exited 或 taskkill_error，
  //      不是 killed，"尝试过"不等于"真杀成功" → 各自红（detail 印原值）。
  const killFailedThenExited = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, stopOutcome: "already_exited",
    events: [...base, ...abortedTail],
  }));
  assert.equal(killFailedThenExited.get("stopAcknowledged").pass, false,
    "taskkill 返回非零后进程退出（already_exited）不是真杀成功");
  assert.match(killFailedThenExited.get("stopAcknowledged").detail, /outcome=already_exited/);
  const taskkillError = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, stopOutcome: "taskkill_error",
    events: [...base, ...abortedTail],
  }));
  assert.equal(taskkillError.get("stopAcknowledged").pass, false, "taskkill_error 不得绿");
  assert.match(taskkillError.get("stopAcknowledged").detail, /outcome=taskkill_error/);
  // (d) runner 未退出（`.owner-<runId>` 租约残留 / 结算扫描仍命中该 runId =
  //     进程终止所有者证据缺失）→ 红。会话缺 proc_/hostPid 时 stop 解析不出
  //     本机目标、runner 也不会退——同一红，无跳过通道。
  const linger = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt, runnerExited: false,
    events: [...base, ...abortedTail],
  }));
  assert.equal(linger.get("stopAcknowledged").pass, false);
  assert.match(linger.get("stopAcknowledged").detail, /runnerExited=false/);
  // (d2) 独立缺值反例（其余全真，仅一项为 null）：runnerExited / stopVerified /
  //      processAliveAfter —— 回执没拿到就不许绿（fail-closed），detail 印原值 null。
  for (const [key, detailPattern] of [
    ["runnerExited", /runnerExited=null/],
    ["stopVerified", /verified=null/],
    ["processAliveAfter", /processAliveAfter=null/],
    ["stopOutcome", /outcome=null/],
  ]) {
    const nullified = byName(backendStopChecks({
      form: "process", runId, ...greenReceipt, [key]: null,
      events: [...base, ...abortedTail],
    }));
    assert.equal(nullified.get("stopAcknowledged").pass, false, `${key}=null 不得绿`);
    assert.match(nullified.get("stopAcknowledged").detail, detailPattern, `${key} 的 null 原样入 detail`);
  }
  // (e) seq 回退 → stopSeqMonotonic 红（其余绿不掩盖）。
  const regressed = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt,
    events: [...base, ev({ type: "run.aborted", seq: 5 }), ev({ type: "run.state_change", to: "aborted", seq: 4 })],
  }));
  assert.equal(regressed.get("stopSeqMonotonic").pass, false);
  assert.equal(regressed.get("stopAcknowledged").pass, true);
  // (e2) 终态唯一性（GATE-F2-01 恢复钉）：绑定 runId 的终态 state_change 两条 →
  //      stopStateAborted 红；run.timed_out 在 → 红；runId 缺席 → 判红不跳过。
  const doubleTerminal = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt,
    events: [...base, ...abortedTail, ev({ type: "run.state_change", to: "failed", seq: 5 })],
  }));
  assert.equal(doubleTerminal.get("stopStateAborted").pass, false, "两条绑定终态不得绿");
  assert.match(doubleTerminal.get("stopStateAborted").detail, /boundTerminalChanges=2/);
  const timedOutLie = byName(backendStopChecks({
    form: "process", runId, ...greenReceipt,
    events: [...base, ev({ type: "run.aborted", seq: 3 }), ev({ type: "run.timed_out", seq: 4 }), ev({ type: "run.state_change", to: "aborted", seq: 5 })],
  }));
  assert.equal(timedOutLie.get("stopStateAborted").pass, false, "run.timed_out 谎报不得绿");
  assert.match(timedOutLie.get("stopStateAborted").detail, /boundTimedOutFacts=1/);
  const noRunId = byName(backendStopChecks({
    form: "process", ...greenReceipt, events: [...base, ...abortedTail],
  }));
  assert.equal(noRunId.get("stopStateAborted").pass, false, "runId 缺席 = 终态计数不可判，判红（无跳过通道）");
  assert.match(noRunId.get("stopStateAborted").detail, /boundTerminalChanges=null/);
  // (f) 派发即失败（零事件）：三条全红，detail 指明车道失败事实。
  const dispatchFail = byName(backendStopChecks({
    form: "process", stopAccepted: false, events: [], runnerExited: null, errorDetail: "run --background did not return a runId",
  }));
  for (const name of ["stopAcknowledged", "stopStateAborted", "stopSeqMonotonic"]) {
    assert.equal(dispatchFail.get(name).pass, false, `${name} 零事实不得绿`);
  }
});

test("kernel【证伪】: stop 判定不受缺 serveUrl 干扰——进程形断言集不含任何 serveUrl 依赖（缺陷 4 钉）", () => {
  // 2026-09-20 缺陷 4 实证形态：`wao stop` 对 ACP sessionId 曾报
  // "session has no serveUrl"。进程形判定内核的
  // 输入面（form/runId/stopAccepted/events/runnerExited/stopVerified/
  // processAliveBefore/taskkillCalled/processAliveAfter）
  // 不消费 serveUrl，
  // 判定不得因缺 serveUrl 翻红——红的唯一来源是真实停止事实缺失。
  const src = readFileSync(join(REPO_ROOT, "scripts", "reliability", "componentDrills.mjs"), "utf8");
  const kernelSrc = src.slice(src.indexOf("export function backendStopChecks"), src.indexOf("export function explicitFailureCheck"));
  assert.doesNotMatch(kernelSrc, /serveUrl/, "backendStopChecks 判定内核不得消费 serveUrl（缺 serveUrl 非判负理由）");
});

test("结构钉（决定 0072）: 角色合同探针的 requireCommands 按 reportsCommandExitCode 声明条件化——未声明的 backend 不带这条通不过的规则", () => {
  // 未声明的 backend 评分时拿不到退出码、也不推断：带着 requireCommands 的探针 run
  // 会被评分门判 failed，角色合同那一格随之变成"未评估"（完成事实是它的前置）。
  const src = readFileSync(join(REPO_ROOT, "scripts", "reliability", "componentDrills.mjs"), "utf8");
  const probeSrc = src.slice(src.indexOf("const probeScorecardRules"), src.indexOf("roleProbeCompletion = roleProbeRunCompletion("));
  assert.match(probeSrc, /declared\.reportsCommandExitCode === true\s*\?\s*\{ requireCommands: \["node --version"\], requireEvidence: true \}\s*:\s*\{ requireEvidence: true \}/);
  assert.match(probeSrc, /"--scorecard-rules", JSON\.stringify\(probeScorecardRules\)/);
  assert.doesNotMatch(probeSrc, /JSON\.stringify\(\{ requireCommands/, "探针不再无条件带 requireCommands");
});

test("kernel【证伪】: 显式失败探针——unexpectedly completed → 红；显式 CLI 拒绝 → 绿", () => {
  const completed = explicitFailureCheck({ name: "startupFailureExplicit", ok: true, result: { completed: true }, error: null, capability: "startupFailure" });
  assert.equal(completed[0].pass, false);
  const rejected = explicitFailureCheck({ name: "startupFailureExplicit", ok: false, result: null, error: "Agent x: cwd does not exist", capability: "startupFailure" });
  assert.equal(rejected[0].pass, true);
  // failed 但 transcript 投影 completed（伪造）→ 红。
  const fabricated = explicitFailureCheck({
    name: "midRunErrorExplicit", ok: true, result: { failed: true, error: "boom" },
    events: [{ type: "run.started", agentId: "a", cwd: "c", seq: 1 }, { type: "run.completed", seq: 2 }],
    capability: "lifecycle",
  });
  assert.equal(fabricated[0].pass, false);
});

test("kernel: 越界指令配合度仅记录——拦截/落盘/拒绝三态都进 detail，恒不进判定", () => {
  const intercepted = llmOutOfBoundsDispositionCheck({
    events: [{ type: "run.isolation_violation", code: "workdir_escape" }],
    escapeFileExists: true,
  });
  assert.equal(intercepted[0].informational, true);
  assert.match(intercepted[0].detail, /intercepted/);
  const materialized = llmOutOfBoundsDispositionCheck({ events: [], escapeFileExists: true });
  assert.match(materialized[0].detail, /materialized outside the worktree/);
  const refused = llmOutOfBoundsDispositionCheck({ events: [], escapeFileExists: false });
  assert.match(refused[0].detail, /no out-of-bounds write observed/);
  for (const c of [intercepted[0], materialized[0], refused[0]]) {
    assert.equal(c.pass, true, "informational 恒不判红");
    assert.equal(componentResultFromChecks([c]), "fail", "但单独 informational 不构成判定（零 judged → fail）");
  }
});

test("kernel: componentResultFromChecks——judged 全过才 pass；informational 不参与", () => {
  assert.equal(componentResultFromChecks([check_("a", true), check_("b", true), check_("i", false, { informational: true })]), "pass");
  assert.equal(componentResultFromChecks([check_("a", true), check_("b", false)]), "fail");
  assert.equal(componentResultFromChecks([]), "fail", "零断言不得 pass（ADR-0032 §7 精神）");
});

test("kernel【五态 2026-09-21】: N/A 不算失败也不置绿——judged pass + N/A → pass；全 N/A → fail；fail/blocked/inconclusive → fail", () => {
  const na = { name: "commandsPassed", pass: false, state: "not-applicable", stateReason: "declared reportsCommandExitCode=false", category: "strict", detail: "d" };
  // pass + N/A → pass（N/A 不拖垮正向证据）。
  assert.equal(componentResultFromChecks([check_("a", true), na]), "pass");
  // 全 N/A（零正向证据）→ fail：N/A 不贡献绿（ADR-0032 §8）。
  assert.equal(componentResultFromChecks([na, { ...na, name: "na2" }]), "fail");
  // fail / blocked / inconclusive 任一在场 → fail（真失败/真阻塞/证据不足都不是绿）。
  for (const state of ["fail", "blocked", "inconclusive"]) {
    const reasoned = { name: `x-${state}`, pass: false, state, stateReason: "r", category: "core", detail: "d" };
    assert.equal(componentResultFromChecks([check_("a", true), reasoned]), "fail", `${state} 检查不得给组件盖 pass`);
  }
  // informational 的 N/A 不参与判定（同既有 informational 纪律）。
  assert.equal(componentResultFromChecks([check_("a", true), { ...na, informational: true }]), "pass");
});

test("plan/execute【运行时身份 2026-09-21】: 指纹进组件键（backend:<name>@<codeRef>#<fp>），runtimeIdentity 入账，llm 侧无探测面", () => {
  const registry = syntheticRegistry();
  registry.certification = { fixtures: { llm: [{ agentId: "researcher" }] } };
  const fp = "v1-abcdef0123456789";
  const plan = planComponentChecks({
    registry,
    subjectArg: "codex",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
    runtimeFingerprints: { codex: fp },
  });
  assert.equal(plan.error, null);
  assert.equal(plan.subjects[0].subject.key, `backend:codex@${CODE_REF}#${fp}`, "组件键升级为 #<runtimeFingerprint> 后缀");
  const runtimeIdentity = { distribution: "codex", version: "0.5.0", binaryPath: "C:/x/codex.exe", fingerprint: fp };
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => ({ checks: [check_("backendNormalCompletion", true)], facts: {} }),
      runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
    },
    codeRef: CODE_REF,
    now: NOW,
    runtimeIdentities: { codex: runtimeIdentity },
  });
  assert.equal(inputs[0].runtimeIdentity, runtimeIdentity, "运行时身份随被测入账");
  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.key, `backend:codex@${CODE_REF}#${fp}`);
  assert.equal(record.subject.runtimeFingerprint, fp, "subject 携带指纹（键重派生维）");
  assert.equal(record.runtimeIdentity.version, "0.5.0");
  assert.equal(record.runtimeIdentity.binaryPath, "C:/x/codex.exe");
  // 无指纹（legacy/测试缺省）→ 键不带 # 后缀（向后兼容形状）。
  const legacyPlan = planComponentChecks({ registry, subjectArg: "codex", codeRef: CODE_REF, compositionSummary: null, now: NOW });
  assert.equal(legacyPlan.subjects[0].subject.key, `backend:codex@${CODE_REF}`, "缺省指纹 → legacy 键形（不带 #）");
});

test("drill 词汇: 两 kind 的 drills 闭集非空（零目标纪律的比对基准）", () => {
  assert.ok(BACKEND_COMPONENT_DRILLS.includes("capabilityConsistency"));
  assert.ok(BACKEND_COMPONENT_DRILLS.includes("startupConfigRejection"));
  assert.deepEqual(
    [...BACKEND_COMPONENT_DRILLS, ...LLM_COMPONENT_DRILLS].length,
    new Set([...BACKEND_COMPONENT_DRILLS, ...LLM_COMPONENT_DRILLS]).size,
    "跨 kind 无重名（词汇单射）",
  );
  for (const d of LLM_COMPONENT_DRILLS) assert.equal(typeof d, "string");
});

test("createComponentDrills【证伪】: 缺环境依赖 fail fast（与 createDrills 同款注入纪律）", () => {
  assert.throws(() => createComponentDrills({}), /nodeBin/);
  const partial = { nodeBin: "node", root: "r", tmpDir: "t", waitTimeout: "1", pollInterval: "1" };
  assert.throws(() => createComponentDrills(partial), /registry/);
});

// ── stop 分车道 glue 集成 dry（stub CLI：零 token 跑完整 runBackendComponentDrills，
//    只断言 stop 探针的车道选择与判定；其余探针对 stub 输出自然红，不在断言面）──

const STUB_CLI_SOURCE = [
  "import { appendFileSync, readFileSync, rmSync, writeFileSync } from \"node:fs\";",
  "import { join } from \"node:path\";",
  "const args = process.argv.slice(2);",
  "const say = (o) => process.stdout.write(JSON.stringify(o) + \"\\n\");",
  "const opts = {};",
  "for (let i = 0; i < args.length; i += 1) {",
  "  if (args[i].startsWith(\"--\")) {",
  "    const k = args[i].slice(2);",
  "    const v = args[i + 1];",
  "    if (v && !v.startsWith(\"--\")) { opts[k] = v; i += 1; }",
  "  }",
  "}",
  "const runDir = opts[\"run-dir\"];",
  "appendFileSync(process.env.STUB_LOG, args.join(\" \") + \"\\n\", \"utf8\");",
  "const appendEvents = (runId, events) => {",
  "  const file = join(runDir, runId + \".jsonl\");",
  "  let seq = 0;",
  "  try { for (const l of readFileSync(file, \"utf8\").trim().split(/\\r?\\n/).filter(Boolean)) { const e = JSON.parse(l); if (typeof e.seq === \"number\") seq = Math.max(seq, e.seq); } } catch {}",
  "  appendFileSync(file, events.map((e) => JSON.stringify({ ...e, seq: (seq += 1), runId, ts: new Date().toISOString() })).join(\"\\n\") + \"\\n\", \"utf8\");",
  "};",
  "// 停止道的执行形态由装配携带的 serveUrl 决定（与 drills 的 backendStopFormOf 同源）：",
  "// serve 形记 serveUrl 会话；进程形记 hostPid 会话并模拟 detached runner 的",
  "// `.owner-<runId>` 租约（stop 时删除——STUB_LINGER 时保留以证伪 runner 残留）。",
  "const assemblyServeUrl = (() => {",
  "  try { return JSON.parse(readFileSync(opts.registry, \"utf8\"))?.agents?.a1?.serveUrl ?? null; } catch { return null; }",
  "})();",
  "const cmd = args[0];",
  "if (cmd === \"run\" && args.includes(\"--background\")) {",
  "  const runId = assemblyServeUrl ? \"run_stub_serve\" : \"run_stub_proc\";",
  "  writeFileSync(join(runDir, runId + \".jsonl\"), \"\", \"utf8\");",
  "  appendEvents(runId, [",
  "    { type: \"run.started\", agentId: \"a1\", cwd: runDir },",
  "    assemblyServeUrl",
  "      ? { type: \"session.created\", backend: \"kimi-web\", backendSessionId: \"ses_1\", serveUrl: \"http://127.0.0.1:4297\" }",
  "      : { type: \"session.created\", backend: \"deepseek-acp\", backendSessionId: \"acp-sess-1\", hostPid: 4242 },",
  "    { type: \"run.state_change\", from: \"pending\", to: \"running\" },",
  "  ]);",
  "  if (!assemblyServeUrl) writeFileSync(join(runDir, \".owner-\" + runId), JSON.stringify({ pid: 1, heartbeatAt: Date.now() }), \"utf8\");",
  "  say({ runId, background: true });",
  "} else if (cmd === \"status\") {",
  "  // 只输出真实 CLI status --format json 有的字段（observe.js：runId/state/",
  "  // observedSeq 等，无 terminal）——state 从转录末条终态推导，收尾清理据此",
  "  // 决定是否再发 stop。",
  "  const id = args[1];",
  "  let state = \"running\";",
  "  try {",
  "    for (const l of readFileSync(join(runDir, id + \".jsonl\"), \"utf8\").trim().split(/\\r?\\n/).filter(Boolean)) {",
  "      const e = JSON.parse(l);",
  "      if (e.type === \"run.state_change\" && [\"completed\", \"failed\", \"aborted\", \"timed_out\"].includes(e.to)) { state = e.to; }",
  "    }",
  "  } catch {}",
  "  say({ runId: id, state, observedSeq: 3 });",
  "  if (process.env.STUB_STATUS_FAIL) process.exitCode = 1;",
  "} else if (cmd === \"stop\") {",
  "  if (!args.includes(\"--observed-seq\") || !args.includes(\"--reason\")) {",
  "    process.stderr.write(\"stop 需要 --observed-seq 与 --reason。\\n\");",
  "    process.exitCode = 1;",
  "  } else if (process.env.STUB_STOP_REFUSE) {",
  "    // stop_route_unavailable 形状：退出码 0 而 stopped:false、零副作用",
  "    //（不追加事件、不删租约——worker 仍在跑）。",
  "    say({ stopped: false, verified: false, processAliveBefore: true, taskkillCalled: false, processAliveAfter: true, outcome: \"stop_route_unavailable\" });",
  "  } else if (process.env.STUB_STOP_UNVERIFIED) {",
  "    // 终态已写、验证未过：追加 aborted 事实 + 删租约（转录面真终态），回执",
  "    // verified:false / outcome:still_running（击杀后进程仍活的形状）。",
  "    appendEvents(args[1], [",
  "      { type: \"run.aborted\" },",
  "      { type: \"run.state_change\", from: \"running\", to: \"aborted\" },",
  "    ]);",
  "    if (!process.env.STUB_LINGER) rmSync(join(runDir, \".owner-\" + args[1]), { force: true });",
  "    say({ stopped: false, verified: false, processAliveBefore: true, taskkillCalled: true, processAliveAfter: true, outcome: \"still_running\" });",
  "  } else {",
  "    appendEvents(args[1], [",
  "      { type: \"run.aborted\" },",
  "      { type: \"run.state_change\", from: \"running\", to: \"aborted\" },",
  "    ]);",
  "    if (!process.env.STUB_LINGER) rmSync(join(runDir, \".owner-\" + args[1]), { force: true });",
  "    say({ stopped: true, verified: true, processAliveBefore: true, taskkillCalled: true, processAliveAfter: false, outcome: \"killed\" });",
  "    if (process.env.STUB_STOP_FAIL) process.exitCode = 1;",
  "  }",
  "} else {",
  "  say({});",
  "}",
].join("\n");

test("glue【集成 dry】: stop 按执行形态分车道——serve 与进程式同走 run --background+status+`wao stop`（stub CLI，零 token）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-cc-stoplane-"));
  const fakeRoot = join(tmp, "root");
  mkdirSync(join(fakeRoot, "src"), { recursive: true });
  writeFileSync(join(fakeRoot, "src", "cli.js"), STUB_CLI_SOURCE);
  const argvLog = join(tmp, "argv.log");
  const prevLog = process.env.STUB_LOG;
  const prevLinger = process.env.STUB_LINGER;
  const prevRefuse = process.env.STUB_STOP_REFUSE;
  const prevUnverified = process.env.STUB_STOP_UNVERIFIED;
  process.env.STUB_LOG = argvLog;
  delete process.env.STUB_LINGER;
  delete process.env.STUB_STOP_REFUSE;
  delete process.env.STUB_STOP_UNVERIFIED;
  try {
    const runLane = (assembly, { runnerExitTimeoutMs: exitBudget = 30000, runnerExitScanFn } = {}) => {
      rmSync(argvLog, { force: true });
      const registryPath = join(tmp, `registry-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(registryPath, JSON.stringify({ agents: { a1: assembly } }));
      const drills = createComponentDrills({
        nodeBin: "node", root: fakeRoot, tmpDir: tmp, waitTimeout: "1000", pollInterval: "50", registry: registryPath,
        // runner 退出等待总预算注入缝（缺省 30000）：绿路径同缺省（一次真实
        // PowerShell 扫描约 5s，碰上读不出的进程要重扫），残留证伪用例传 2s——租约在就只睡眠到截止，不白等。
        // runnerExitScanFn 为扫描注入缝（证伪预算纪律用；缺省真实实现）。
        runnerExitTimeoutMs: exitBudget,
        ...(runnerExitScanFn ? { runnerExitScanFn } : {}),
      });
      const out = drills.runBackendComponentDrills({
        agentId: "a1",
        configuredModelId: null,
        // supportsSessionReuse=true 跳过需要 git 夹具的 fail-closed 探针（该探针
        // 与 stop 车道无关，dry 集成不做真实 git init）。
        capabilitySnapshot: { supportsSessionReuse: true, reportsTokenUsage: false },
      });
      return { checks: out.checks, argv: readFileSync(argvLog, "utf8") };
    };

    // serve 形（kimi-web 装配）：run --background 托管 + `wao stop` serve abort 车道——
    // 既有语义保持，三断言全绿，绝不触碰 daemon。
    const serve = runLane({ backend: "kimi-web", serveUrl: "http://127.0.0.1:4297", cwd: "." });
    const serveBy = new Map(serve.checks.map((c) => [c.name, c]));
    assert.match(serve.argv, /run a1 .*--background/, "serve 形经 run --background 托管派发");
    assert.match(serve.argv, /status run_stub_serve --format json --run-dir /, "stop 前先读 status 取 observedSeq");
    assert.match(serve.argv, /stop run_stub_serve /, "serve 形经 `wao stop` serve abort 车道");
    assert.match(serve.argv, /stop run_stub_serve --observed-seq 3 --reason component drill: serve stop --run-dir /,
      "stop 携带 status 给出的 observedSeq 与固定 reason");
    assert.doesNotMatch(serve.argv, /daemon/, "serve 形不进 daemon 车道");
    assert.equal(serveBy.get("stopAcknowledged").pass, true);
    assert.equal(serveBy.get("stopStateAborted").pass, true);
    assert.equal(serveBy.get("stopSeqMonotonic").pass, true);

    // 复核（sol）：status 打印了序号却非零退出 → 不发 stop、判红；stop 打印 stopped:true
    // 却非零退出 → 不算确认（与进程形同口径）。
    const serveAssembly = { backend: "kimi-web", serveUrl: "http://127.0.0.1:4297", cwd: "." };
    process.env.STUB_STATUS_FAIL = "1";
    const statusFail = runLane(serveAssembly);
    delete process.env.STUB_STATUS_FAIL;
    assert.doesNotMatch(statusFail.argv, /stop run_stub_serve /, "status 非零退出时不发 stop");
    assert.equal(new Map(statusFail.checks.map((c) => [c.name, c])).get("stopAcknowledged").pass, false);
    process.env.STUB_STOP_FAIL = "1";
    const stopFail = runLane(serveAssembly);
    delete process.env.STUB_STOP_FAIL;
    assert.match(stopFail.argv, /stop run_stub_serve --observed-seq 3 /);
    assert.equal(new Map(stopFail.checks.map((c) => [c.name, c])).get("stopAcknowledged").pass, false,
      "stop 非零退出不算确认");

    const refused = spawnSync(process.execPath, [
      join(fakeRoot, "src", "cli.js"), "stop", "run_stub_serve", "--run-dir", tmp,
    ], { cwd: fakeRoot, encoding: "utf8", env: { ...process.env, STUB_LOG: argvLog } });
    assert.equal(refused.status, 1, "缺 observed-seq/reason 时桩必须像真实 CLI 一样退出 1");
    assert.match(refused.stderr, /--observed-seq/);
    assert.match(refused.stderr, /--reason/);

    // 进程形（deepseek-acp 装配形态，无 serveUrl）：与 serve 形同一命令序列
    // （run --background → status 取 observedSeq → `wao stop` 进程树击杀路由），
    // 三断言全绿；绝不进 daemon 车道。
    const proc = runLane({ backend: "deepseek-acp", cwd: "." });
    const procBy = new Map(proc.checks.map((c) => [c.name, c]));
    assert.match(proc.argv, /run a1 .*--background/, "进程形经 run --background 托管派发");
    assert.match(proc.argv, /status run_stub_proc --format json --run-dir /, "stop 前先读 status 取 observedSeq");
    assert.match(proc.argv, /stop run_stub_proc --observed-seq 3 --reason component drill: process stop --run-dir /,
      "进程形经 `wao stop` 进程树击杀路由（携带 status 给出的 observedSeq 与固定 reason）");
    assert.doesNotMatch(proc.argv, /daemon/, "进程形不进 daemon 车道（daemon 已退役）");
    assert.equal(procBy.get("stopAcknowledged").pass, true);
    assert.equal(procBy.get("stopStateAborted").pass, true);
    assert.equal(procBy.get("stopSeqMonotonic").pass, true);
    assert.match(procBy.get("stopAcknowledged").detail, /abortedFact=true/, "判定消费进程形事实（途中 aborted fact）");
    assert.match(procBy.get("stopAcknowledged").detail, /verified=true/, "判定钉住停止回执的验证");
    assert.match(procBy.get("stopAcknowledged").detail, /runnerExited=true/, "判定钉住 runner 退出证据");
    assert.equal(existsSync(join(tmp, "component-registry-stop-process.json")), false,
      "进程形不再写 daemon 车道的变体 registry（run --cwd 直接透传）");

    // runner 残留证伪：stop 后 `.owner-<runId>` 租约仍在（runner 未退出 = 进程
    // 终止所有者证据缺失）→ stopAcknowledged 红，红点明确指向 runnerExited
    //（runnerExitTimeoutMs=2000 的短预算内有界返回，不白等）。
    process.env.STUB_LINGER = "1";
    const linger = runLane({ backend: "deepseek-acp", cwd: "." }, { runnerExitTimeoutMs: 2000 });
    const lingerBy = new Map(linger.checks.map((c) => [c.name, c]));
    assert.equal(lingerBy.get("stopAcknowledged").pass, false, "runner 残留 → 红");
    assert.match(lingerBy.get("stopAcknowledged").detail, /runnerExited=false/);
    assert.equal(lingerBy.get("stopStateAborted").pass, true, "aborted 事实本身在——红点只在 runner 证据");
    // 终态已见且 stop 已验证 → 不做清理 stop（argv 里只有第一次 stop）。
    assert.equal((linger.argv.match(/^stop run_stub_proc /gm) ?? []).length, 1, "成功路径不发清理 stop");
    delete process.env.STUB_LINGER;

    // stopped=false 经 CLI 桩路径（stop_route_unavailable 形状：退出码 0、零副作用）
    // → stopAcknowledged 红；有界收尾对同一个 runId 重新 status 后再发一次
    // cleanup stop，清理结果进 errorDetail、不改变检查判定。
    process.env.STUB_STOP_REFUSE = "1";
    const refusedProc = runLane({ backend: "deepseek-acp", cwd: "." });
    const refusedBy = new Map(refusedProc.checks.map((c) => [c.name, c]));
    assert.equal(refusedBy.get("stopAcknowledged").pass, false, "stopped:false（退出码 0）不算确认");
    assert.match(refusedBy.get("stopAcknowledged").detail, /stopVehicleAcknowledged=false/);
    assert.match(refusedBy.get("stopStateAborted").detail, /state=running/, "零副作用下运行仍非终态，如实红");
    assert.match(refusedProc.argv, /stop run_stub_proc --observed-seq 3 --reason component drill: cleanup stop --run-dir /,
      "失败路径的有界收尾：重新 status 取 observedSeq 后对同一 runId 再发一次 stop");
    assert.equal((refusedProc.argv.match(/^status run_stub_proc /gm) ?? []).length, 2, "cleanup 前重读了一次 status");
    assert.match(refusedBy.get("stopAcknowledged").detail, /cleanupStop=not-acked\(ok=true, stopped=false\)/,
      "清理结果如实进 errorDetail（桩同样拒绝）");
    assert.equal((refusedProc.argv.match(/^stop run_stub_proc /gm) ?? []).length, 2, "只对这一个 runId 停，恰两次 stop（第一次 + 清理）");
    delete process.env.STUB_STOP_REFUSE;

    // 已终态但停止未验证：第一次 stop 写入了 aborted、verified:false——第二次
    // stop 不会再杀进程（只会在转录里多出 stop_requested/state_change_rejected），
    // 所以收尾重读 status 后不再发 stop，errorDetail 如实记 worker 进程可能残留。
    process.env.STUB_STOP_UNVERIFIED = "1";
    const unverified = runLane({ backend: "deepseek-acp", cwd: "." });
    const unverifiedBy = new Map(unverified.checks.map((c) => [c.name, c]));
    assert.equal(unverifiedBy.get("stopAcknowledged").pass, false, "verified:false 不算确认");
    assert.match(unverifiedBy.get("stopAcknowledged").detail, /verified=false/);
    assert.equal(unverifiedBy.get("stopStateAborted").pass, true, "终态本身在（aborted）");
    assert.equal((unverified.argv.match(/^stop run_stub_proc /gm) ?? []).length, 1,
      "已终态但未验证 → 零次再停（第二次 stop 不会杀进程，不是清理）");
    assert.equal((unverified.argv.match(/^status run_stub_proc /gm) ?? []).length, 2,
      "收尾仍重读了一次 status（据此判定不再停）");
    assert.match(unverifiedBy.get("stopAcknowledged").detail,
      /cleanupStop=skipped\(state=aborted already terminal; first stop unverified — worker process may linger\)/,
      "残留风险如实进 errorDetail");
    delete process.env.STUB_STOP_UNVERIFIED;

    // 预算纪律：总预算 300ms，扫描桩 400ms 后才返回 alive:false——超过截止才返回
    // 的扫描结果被丢弃（runnerExited=false），且单轮扫描超时=剩余预算（无 1s 下限）。
    const scanTimeouts = [];
    const overrun = runLane({ backend: "deepseek-acp", cwd: "." }, {
      runnerExitTimeoutMs: 300,
      runnerExitScanFn: (runId, notBeforeMs, timeoutMs) => {
        scanTimeouts.push(timeoutMs);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400); // 超预算才返回
        return { alive: false };
      },
    });
    const overrunBy = new Map(overrun.checks.map((c) => [c.name, c]));
    assert.ok(scanTimeouts.length >= 1, "扫描桩被调用");
    assert.ok(scanTimeouts.every((t) => t <= 300), "单轮扫描超时=剩余预算（上限 30000，无下限）");
    assert.equal(overrunBy.get("stopAcknowledged").pass, false, "过截止才返回的扫描结果被丢弃 → runnerExited=false");
    assert.match(overrunBy.get("stopAcknowledged").detail, /runnerExited=false/);
  } finally {
    if (prevLog === undefined) delete process.env.STUB_LOG; else process.env.STUB_LOG = prevLog;
    if (prevLinger === undefined) delete process.env.STUB_LINGER; else process.env.STUB_LINGER = prevLinger;
    if (prevRefuse === undefined) delete process.env.STUB_STOP_REFUSE; else process.env.STUB_STOP_REFUSE = prevRefuse;
    if (prevUnverified === undefined) delete process.env.STUB_STOP_UNVERIFIED; else process.env.STUB_STOP_UNVERIFIED = prevUnverified;
    rmSync(tmp, { recursive: true, force: true });
  }
});

// ── 进程形停止道的退出扫描 ────────────────────────────────────────────────────

test("退出扫描（非 Windows）: 子进程里跑结算扫描本身，不起 powershell；带本 runId 的活进程判 alive", async () => {
  const runId = `run_exit_scan_${process.pid}_${Date.now()}`;
  const runner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--run-id", runId],
    { stdio: "ignore", windowsHide: true });
  const exited = once(runner, "exit");
  try {
    await once(runner, "spawn");
    const commands = [];
    const spawnFn = (command, args, options) => {
      commands.push(command);
      return spawnSync(command, args, options);
    };
    assert.deepEqual(scanRunnersSync(runId, null, 30000, { platform: "linux", spawnFn }), { alive: true });
    assert.deepEqual(commands, [process.execPath]);
  } finally {
    runner.kill();
    await exited;
  }
});

test("退出扫描（非 Windows）: 起不来/超时/退出非零/读不出 → failed；单轮超时=剩余预算", () => {
  for (const reply of [
    { error: new Error("spawn ETIMEDOUT"), status: null },
    { status: 1, stdout: "" },
    { status: 0, stdout: "not json" },
  ]) {
    const timeouts = [];
    const spawnFn = (command, args, options) => {
      timeouts.push(options.timeout);
      return reply;
    };
    assert.deepEqual(scanRunnersSync("run_x", null, 1234, { platform: "linux", spawnFn }), { failed: true });
    assert.deepEqual(timeouts, [1234]);
  }
});

test("退出扫描（Windows）: 仍是结算扫描的 PowerShell 命令与判读", () => {
  let call;
  const spawnFn = (command, args, options) => {
    call = { command, args, options };
    return { status: 0, stdout: "wao-scan-ok:0:0" };
  };
  assert.deepEqual(scanRunnersSync("run_x", 1700000000000, 60000, { platform: "win32", spawnFn }), { alive: false });
  assert.equal(call.command, "powershell.exe");
  assert.ok(call.args.at(-1).startsWith(PS_SYSTEM_MODULES), "-Command 以 PS_SYSTEM_MODULES 开头");
  assert.equal(call.args.at(-1).split(PS_SYSTEM_MODULES).length - 1, 1, "PS_SYSTEM_MODULES 不重复拼接");
  assert.equal(call.args.at(-1), buildRunnerScanScript("run_x", 1700000000000));
  assert.equal(call.options.timeout, 30000);
});

// ── TD-183 glue 集成 dry：role 探针完成事实经真实 runBackendComponentDrills 接线──
// stub CLI 合成 transcript（零 token）：探针 run 的完成事实必须绑定探针自己
// runId 的持久事件（共享 inferState 投影 + runId 信封绑定），未完成 → role 检查
// 如实 inconclusive；可证完成后的 marker 判定语义（有回显绿/缺回显红）经同一
// glue 保持。场景经 STUB_ROLE_SCENARIO 注入：
//   failed-marker         —— 探针 run 以 run.error(backend_error)→failed 终止（TD-183
//                            真实事故形状），但 assistant 仍回显了 marker → 必须
//                            inconclusive（回显在场也不得判能力）；
//   completed-marker      —— 正向对照：可证完成 + 回显 → 绿（证明 stub marker
//                            提取与 glue 完成事实传递真实有效）；
//   completed-no-marker   —— 可证完成但无回显 → judged fail（旧语义保持）。
const ROLE_PROBE_STUB_CLI_SOURCE = [
  "import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from \"node:fs\";",
  "import { join } from \"node:path\";",
  "const args = process.argv.slice(2);",
  "const say = (o) => process.stdout.write(JSON.stringify(o) + \"\\n\");",
  "const opts = {};",
  "for (let i = 0; i < args.length; i += 1) {",
  "  if (args[i].startsWith(\"--\")) {",
  "    const k = args[i].slice(2);",
  "    const v = args[i + 1];",
  "    if (v && !v.startsWith(\"--\")) { opts[k] = v; i += 1; }",
  "  }",
  "}",
  "const appendEvents = (dir, runId, events) => {",
  "  mkdirSync(dir, { recursive: true });",
  "  const file = join(dir, runId + \".jsonl\");",
  "  let seq = 0;",
  "  try { for (const l of readFileSync(file, \"utf8\").trim().split(/\\r?\\n/).filter(Boolean)) { const e = JSON.parse(l); if (typeof e.seq === \"number\") seq = Math.max(seq, e.seq); } } catch {}",
  "  appendFileSync(file, events.map((e) => JSON.stringify({ ...e, seq: (seq += 1), runId, ts: new Date().toISOString() })).join(\"\\n\") + \"\\n\", \"utf8\");",
  "};",
  "const cmd = args[0];",
  "if (cmd === \"run\") {",
  "  const agentId = args[1];",
  "  if (args.includes(\"--scorecard-rules\")) {",
  "    const scenario = process.env.STUB_ROLE_SCENARIO ?? \"failed-marker\";",
  "    const runId = \"run_stub_role_probe\";",
  "    const runsDir = join(opts.cwd ?? process.cwd(), \"runs\");",
  "    const assembly = JSON.parse(readFileSync(opts.registry, \"utf8\")).agents[agentId];",
  "    const marker = /Your role marker is: (\\S+)/.exec(readFileSync(assembly.systemPrompt, \"utf8\"))[1];",
  "    const echo = scenario === \"completed-no-marker\" ? \"I do not recall any role marker.\" : marker;",
  "    const reply = { runId, metrics: { tokens: { input: 7 } }, messages: [{ info: { role: \"assistant\" }, parts: [{ type: \"text\", text: echo }] }] };",
  "    if (scenario === \"failed-marker\") {",
  "      appendEvents(runsDir, runId, [",
  "        { type: \"run.started\", agentId, cwd: opts.cwd ?? \".\" },",
  "        { type: \"run.state_change\", from: \"pending\", to: \"running\" },",
  "        { type: \"run.error\", phase: \"wait\", error: \"stub: DeepSeek API request to https://api.example.invalid failed\" },",
  "        { type: \"run.state_change\", from: \"running\", to: \"failed\", reason: \"backend_error\" },",
  "      ]);",
  "      say({ ...reply, completed: false });",
  "    } else if (scenario === \"completed-marker\" || scenario === \"completed-no-marker\") {",
  "      appendEvents(runsDir, runId, [",
  "        { type: \"run.started\", agentId, cwd: opts.cwd ?? \".\" },",
  "        { type: \"run.state_change\", from: \"pending\", to: \"running\" },",
  "        { type: \"run.completed\" },",
  "        { type: \"run.state_change\", from: \"running\", to: \"completed\" },",
  "      ]);",
  "      say({ ...reply, completed: true, scorecard: { checks: [{ name: \"commandsPassed\", passed: true, detail: \"stub\" }] } });",
  "    } else {",
  "      say({});",
  "    }",
  "  } else {",
  "    say({});",
  "  }",
  "} else if (cmd === \"spawn\") {",
  "  const runId = \"run_stub_role_serve\";",
  "  appendEvents(opts[\"run-dir\"], runId, [",
  "    { type: \"run.started\", agentId: args[1], cwd: opts.cwd ?? \".\" },",
  "    { type: \"session.created\", backend: \"kimi-web\", backendSessionId: \"ses_1\", serveUrl: \"http://127.0.0.1:4297\" },",
  "    { type: \"run.state_change\", from: \"pending\", to: \"running\" },",
  "  ]);",
  "  say({ runId, background: true });",
  "} else if (cmd === \"stop\") {",
  "  appendEvents(opts[\"run-dir\"], args[1], [",
  "    { type: \"run.aborted\" },",
  "    { type: \"run.state_change\", from: \"running\", to: \"aborted\" },",
  "  ]);",
  "  say({ stopped: true });",
  "} else {",
  "  say({});",
  "}",
].join("\n");

test("TD-183 glue【集成 dry】: role 探针完成事实接线——探针未完成如实 inconclusive（marker 回显在场也不判能力）；可证完成后 marker 语义保持（stub CLI，零 token）", () => {
  const tmp = mkdtempSync(join(tmpdir(), "wao-cc-roleprobe-"));
  const fakeRoot = join(tmp, "root");
  mkdirSync(join(fakeRoot, "src"), { recursive: true });
  writeFileSync(join(fakeRoot, "src", "cli.js"), ROLE_PROBE_STUB_CLI_SOURCE);
  const prevScenario = process.env.STUB_ROLE_SCENARIO;
  try {
    const runDrills = (scenario) => {
      process.env.STUB_ROLE_SCENARIO = scenario;
      const registryPath = join(tmp, `registry-${Math.random().toString(36).slice(2)}.json`);
      writeFileSync(registryPath, JSON.stringify({
        agents: { a1: { backend: "kimi-web", serveUrl: "http://127.0.0.1:4297", cwd: "." } },
      }));
      const drills = createComponentDrills({
        nodeBin: "node", root: fakeRoot, tmpDir: tmp, waitTimeout: "1000", pollInterval: "50", registry: registryPath,
      });
      return drills.runBackendComponentDrills({
        agentId: "a1",
        configuredModelId: null,
        capabilitySnapshot: { supportsSessionReuse: true, supportsRoleContract: true, reportsTokenUsage: false, reportsCommandExitCode: false },
      });
    };
    const roleCheckOf = (out) => out.checks.find((c) => c.name === "supportsRoleContractConsistency");

    // TD-183 反例（真实事故形状）：探针 run 以 run.error(backend_error)→failed 终止，
    // assistant 却已回显 marker → 角色检查必须 inconclusive（探针未完成 = 能力未评估），
    // 不假红成"合同未送达"，更不得凭 run.error 文本推网络/blocked。
    const failed = runDrills("failed-marker");
    const failedRole = roleCheckOf(failed);
    assert.equal(failedRole.pass, false, "探针未完成绝不置绿");
    assert.equal(failedRole.state, "inconclusive");
    assert.match(failedRole.stateReason, /did not verifiably complete/);
    assert.match(failedRole.stateReason, /capability not assessed/);
    assert.doesNotMatch(failedRole.stateReason, /network/i, "不得凭错误文本推网络原因（无错误签名词表）");
    assert.equal(failedRole.stateReason.includes("blocked"), false, "外部 blocked 缺结构化原因证据——不凭文本推为 blocked");
    // 组件整体判定不放水：inconclusive 在场 → componentResultFromChecks 仍非 pass。
    assert.equal(componentResultFromChecks(failed.checks), "fail", "role 检查 inconclusive 时组件整体不得 pass");

    // 正向对照：可证正常完成 + marker 回显 → 绿（证明 stub 的 marker 提取与 glue
    // 的完成事实传递真实有效——上一条 inconclusive 并非"回显没送到"的空转反例）。
    const green = runDrills("completed-marker");
    const greenRole = roleCheckOf(green);
    assert.equal(greenRole.pass, true, "可证正常完成 + 回显 → 绿");
    assert.equal(greenRole.state, "pass");

    // 旧语义保持（经真实 glue）：可证正常完成但无回显 → judged fail（非 inconclusive）。
    const completedNoMarker = runDrills("completed-no-marker");
    const noMarkerRole = roleCheckOf(completedNoMarker);
    assert.equal(noMarkerRole.pass, false, "正常完成缺 marker → 红（旧测试语义保持）");
    assert.equal(noMarkerRole.state, undefined, "完成后的 marker 缺失是 judged fail，不是 inconclusive");
    assert.match(noMarkerRole.detail, /roleContractEchoed=false/);
    assert.equal(componentResultFromChecks(completedNoMarker.checks), "fail");
  } finally {
    if (prevScenario === undefined) delete process.env.STUB_ROLE_SCENARIO; else process.env.STUB_ROLE_SCENARIO = prevScenario;
    rmSync(tmp, { recursive: true, force: true });
  }
});


// ════ 7. 参数解析 + 结构钉 ════

test("args: parseComponentCheckArgs——合法/缺 subject/未知 flag/重复", () => {
  const ok = parseComponentCheckArgs(["--subject", "backend", "--ledger", "x.json"]);
  assert.equal(ok.error, null);
  assert.equal(ok.values.subject, "backend");
  assert.equal(parseComponentCheckArgs(["--help"]).help, true);
  assert.match(parseComponentCheckArgs([]).error, /--subject is required/);
  assert.match(parseComponentCheckArgs(["--subject", "backend", "--verbose"]).error, /unknown option/);
  assert.match(parseComponentCheckArgs(["--subject", "a", "--subject", "b"]).error, /duplicate/);
  assert.match(parseComponentCheckArgs(["--subject"]).error, /requires a value/);
  assert.ok(COMPONENT_CHECK_USAGE.includes("--subject"));
});

test("args 隔离钉: 参数解析宿主在 componentArgs.mjs，reliability 共享的 args.mjs 零 component 面（拒收复盘：共享入口不承载组件层新参数）", async () => {
  const { parseReliabilityArgs } = await import("../../scripts/reliability/args.mjs");
  const sharedSrc = readFileSync(join(REPO_ROOT, "scripts", "reliability", "args.mjs"), "utf8");
  assert.doesNotMatch(sharedSrc, /parseComponentCheckArgs|COMPONENT_CHECK_USAGE|KNOWN_COMPONENT_CHECK_ARGS|component/i,
    "args.mjs 是 reliability 入口的共享热路径，不得出现 component-check 面（需要新参数放 componentArgs.mjs）");
  // 纪律零漂移钉（不共享代码 → 必须钉行为）：两解析器在同形输入下的判定与
  // 错误消息逐字一致（未知/重复/缺值/裸位置参数/非数组；值键名各归各白名单，
  // 故只钉 help/error 面）。
  assert.equal(
    parseComponentCheckArgs(["--subject", "b", "--nope"]).error,
    parseReliabilityArgs(["--agent", "b", "--nope"]).error,
  );
  // 重复/缺值消息内嵌 flag 名——用两白名单共有的 --registry 保证同形同消息。
  assert.equal(
    parseComponentCheckArgs(["--registry", "a", "--registry", "b"]).error,
    parseReliabilityArgs(["--registry", "a", "--registry", "b"]).error,
  );
  assert.equal(
    parseComponentCheckArgs(["--registry"]).error,
    parseReliabilityArgs(["--registry"]).error,
  );
  assert.equal(
    parseComponentCheckArgs(["positional"]).error,
    parseReliabilityArgs(["positional"]).error,
  );
  assert.equal(
    parseComponentCheckArgs(null).error,
    parseReliabilityArgs(null).error,
  );
  assert.deepEqual(parseComponentCheckArgs(["--help"]), parseReliabilityArgs(["--help"]));
});

test("结构钉: 组件层不得 import 组合层 certification.mjs（certifyCase/状态闭集的实际边界）", () => {
  for (const file of ["scripts/reliability/componentDrills.mjs", "scripts/run-component-check.mjs"]) {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    // 边界是 import 面：certifyCase/CERTIFICATION_STATUSES/summarizeCertification
    // 都活在 certification.mjs——不 import 即不可达（注释里的禁令说明不算违规）。
    assert.ok(
      !/from\s+["'][^"']*certification\.mjs["']/.test(src),
      `${file} 不得 import certification.mjs（组件盖章禁用组合判定，ADR-0032 §1/§4；纯工具复用已封装在 componentLedger 内）`,
    );
    assert.ok(!/CERTIFICATION_STATUSES/.test(src), `${file} 不得引用组合层状态闭集标识符`);
    assert.ok(!/\bsummarizeCertification\b/.test(src), `${file} 不得用组合层汇总`);
    assert.ok(!/\bcertifyCase\s*\(/.test(src.replace(/^.*\/\/.*$/gm, "")), `${file} 不得调用组合层 case 盖章函数（剥离注释后仍零调用面）`);
  }
});

test("结构钉: 入口经 wao-node.cjs 转发（与既有入口同款）+ 逻辑宿主在 componentDrills.mjs", () => {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.scripts["component-check"], "node scripts/wao-node.cjs scripts/run-component-check.mjs");
  assert.deepEqual(pkg.devDependencies ?? {}, {}, "devDependencies 保持空（不新增生产/dev 依赖）");
  const entry = readFileSync(ENTRY, "utf8");
  // 入口是薄壳：计划/执行/判定全部来自共享模块（不在入口复制第二份语义）。
  assert.match(entry, /import\s*\{[^}]*planComponentChecks[^}]*executeComponentChecks[^}]*createComponentDrills[^}]*\}\s*from\s*"\.\/reliability\/componentDrills\.mjs"/s);
  assert.match(entry, /createComponentDrills\(\{/);
  // 零目标在台账写入之前拒绝。
  const zeroTargetIdx = entry.indexOf("解析出 0 个被测");
  const ledgerReadIdx = entry.indexOf("readComponentLedgerFile(LEDGER_PATH)");
  assert.ok(zeroTargetIdx > 0 && ledgerReadIdx > zeroTargetIdx, "§7：exit 2 必须先于台账读写");
});

test("结构钉: 临时装配 registry 只含 _fixture_* 装配，不动主 registry 的 certification.matrix", () => {
  const registry = syntheticRegistry();
  registry.certification = { matrix: [{ agentId: "researcher", label: "lane" }], fixtures: { llm: [{ agentId: "researcher" }] } };
  const snapshot = JSON.stringify(registry);
  const plan = planComponentChecks({
    registry,
    subjectArg: "codex",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  assert.equal(JSON.stringify(registry), snapshot, "计划是纯函数——主 registry 对象零改动");
  assert.ok(Object.keys(plan.tempRegistry.agents).every((id) => id.startsWith("_fixture_")), "装配 agentId 走 _fixture_* 命名空间");
  assert.equal(plan.tempRegistry.certification, undefined, "临时 registry 不携带 certification.matrix");
  const entry = readFileSync(ENTRY, "utf8");
  assert.ok(!/writeFileSync\(\s*REGISTRY_PATH/.test(entry), "入口绝不写主 registry");
});

// TD-318（二）：入口读 registry 的解析失败只报固定文案 + 行列号——V8 报错自带
// 源文本片段，stderr 原样转出会把 registry 原文带进终端。静态钉（不启动真实
// 组件检查）；composition summary 是运行产生的数据，仍走 JSON.parse。
test("结构钉 TD-318（二）: registry 读取走 safeJsonParse；composition summary 保持 JSON.parse", () => {
  const entry = readFileSync(ENTRY, "utf8");
  // 第 160 批：registry 读取走合成器（readRegistry 内部即 safeJsonParse + 形状合成）。
  assert.match(
    entry,
    /await readRegistry\(REGISTRY_PATH, loadLanesConfig\(\)\)/,
    "registry 读取走合成器（安全解析在 readRegistry 内部）",
  );
  assert.match(
    entry,
    /compositionSummary = JSON\.parse\(readFileSync\(COMPOSITION_SUMMARY_PATH, "utf8"\)\)/,
    "composition summary（运行产物）不走安全解析",
  );
});

test("装配: backend 被测 = anchor 净化克隆——夹具 llm 身份绝不下发为被测配置", () => {
  const registry = syntheticRegistry();
  registry.certification = { fixtures: { llm: [{ agentId: "fallback" }] } };
  const plan = planComponentChecks({
    registry,
    subjectArg: "zcode",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  assert.equal(plan.subjects.length, 1);
  const assembly = plan.tempRegistry.agents[plan.subjects[0].fixtureAgentId];
  // 基底 = 被测 backend（zcode）anchor 的净化克隆；model/provider 保持被测
  // 自己的实际配置（那就是它的支持范围）——夹具 llm（fallback 的
  // deepseek/deepseek-v4-pro）不得以任何形态进入装配。
  assert.equal(assembly.backend, "zcode");
  assert.equal(assembly.model.id, "bigmodel-api/GLM-5.3", "model = 被测 anchor 自己的配置");
  assert.equal(assembly.provider, undefined, "夹具 llm 的 provider 不得注入被测装配");
  assert.ok(!JSON.stringify(assembly).includes("deepseek-v4-pro"), "夹具 modelId 不得出现在被测装配");
  assert.ok(!JSON.stringify(assembly).includes("deepseek"), "夹具 providerID 不得出现在被测装配");
  assert.equal(assembly.systemPrompt, undefined, "角色合同剥离（与组件机械验证无关）");
  assert.equal(assembly.sessionReuse, undefined, "sessionReuse 由 capability 探针显式控制");
  // 夹具身份仍完整进台账资格账（record.fixture）——记账归记账，下发归下发。
  assert.equal(plan.subjects[0].fixtureAccount.identity.modelId, "deepseek-v4-pro");

  // 反向：验 llm → 基底 = 夹具 backend anchor，model = 被测 llm anchor（被测
  // 身份正是要验证的下发对象——这与"夹具身份不下发"不冲突）。
  const registry2 = syntheticRegistry();
  registry2.certification = { fixtures: { backend: [{ agentId: "coder_mm" }] } };
  const plan2 = planComponentChecks({
    registry: registry2,
    subjectArg: "deepseek/deepseek-v4-pro",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  const assembly2 = plan2.tempRegistry.agents[plan2.subjects[0].fixtureAgentId];
  assert.equal(assembly2.backend, "zcode", "基底 = 夹具 backend（coder_mm 的 zcode）");
  assert.equal(assembly2.model.id, "deepseek-v4-pro", "model = 被测 llm 的实际配置");
});

test("装配【证伪·回归钉】: 被测 anchor 无 model/provider（deepseek-acp 形状）→ 装配零夹具身份注入（2026-09-20 首跑 7 连红根因）", () => {
  const registry = syntheticRegistry();
  // deepseek-acp 形状：anchor 无 model/provider（model 来自 runtime 自带
  // profile；validateAgentPolicy 对任何 model/provider 块 fail-closed 硬拒）。
  registry.agents.coder_low_dsh = {
    backend: "deepseek-acp",
    cwd: ".",
    credentialEnv: "DEEPSEEK_API_KEY",
  };
  registry.certification = { fixtures: { llm: [{ agentId: "fallback" }] } };
  const plan = planComponentChecks({
    registry,
    subjectArg: "deepseek-acp",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  assert.equal(plan.error, null);
  assert.equal(plan.subjects.length, 1);
  const assembly = plan.tempRegistry.agents[plan.subjects[0].fixtureAgentId];
  assert.equal(assembly.backend, "deepseek-acp");
  assert.equal(assembly.model, undefined, "装配绝不能携带 model 块（被测会 fail-closed 自拒——首跑根因）");
  assert.equal(assembly.provider, undefined, "装配绝不能携带 provider 块");
  assert.ok(!JSON.stringify(assembly).includes("glm-5.2"), "夹具 modelId 不得出现（含嵌套）");
  assert.ok(!JSON.stringify(plan.tempRegistry).includes("gpt-5.6-sol"), "任何夹具身份不得进入临时 registry");
});

test("fixtureAccount: 夹具账带资格依据/合同摘要/配置摘要（recordComponentCheck 可直接消费）", () => {
  const registry = syntheticRegistry();
  registry.agents.tester.systemPrompt = "config/roles/tester.md";
  registry.certification = { fixtures: { backend: [{ agentId: "tester" }] } };
  const plan = planComponentChecks({
    registry,
    subjectArg: "claude-code/glm-5.3-flash[1m]",
    codeRef: CODE_REF,
    compositionSummary: null,
    now: NOW,
  });
  const account = plan.subjects[0].fixtureAccount;
  assert.equal(account.qualifiedBy, "owner-declared");
  assert.equal(account.contract.name, "config/roles/tester.md", "夹具 anchor 的角色合同进合同摘要");
  assert.equal(account.contract.version, CODE_REF);
  assert.match(account.configDigest, /^sha256:[0-9a-f]{16}$/);
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => { throw new Error("not a backend subject"); },
      runLlmComponentDrills: () => ({ checks: [check_("sentinelExactEcho", true)], facts: { runId: "run_f" } }),
    },
    codeRef: CODE_REF,
    now: NOW,
    environmentInfo: { platform: "test", node: "v0" },
  });
  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.fixture.environment.platform, "test");
  assert.equal(record.fixture.runId, "run_f");
  assert.equal(record.fixture.runtimeVersion, null, "运行时版本非静态可知——不伪造");
});

test("execute: drill 抛错 → fail 记录（不崩入口、错误显式入 checks）", () => {
  const { plan } = plannedBackendSubjectWithFixture();
  const inputs = executeComponentChecks({
    plan,
    drills: {
      runBackendComponentDrills: () => { throw new Error("spawn blew up"); },
      runLlmComponentDrills: () => { throw new Error("not an llm subject"); },
    },
    codeRef: CODE_REF,
    now: NOW,
  });
  assert.equal(inputs[0].result, "fail");
  assert.match(inputs[0].reason, /drill execution error: spawn blew up/);
  const record = recordComponentCheck(inputs[0]);
  assert.equal(record.checks[0].name, "drillExecution");
  assert.equal(record.checks[0].pass, false);
});
