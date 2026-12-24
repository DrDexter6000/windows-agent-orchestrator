import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  certifyCase,
  summarizeCertification,
  mergeCaseResults,
  pruneStaleCases,
  matrixScopeFromRegistry,
  hasFullCertificationEligibility,
  drillRunProviderCapacity,
  caseProviderCapacityUndeterminable,
  planReliabilityPublish,
  reliabilityExitCode,
  reliabilityVerdictBanner,
  providerCapacityUndeterminableLine,
  unpublishedResultsNotice,
  PROVIDER_CAPACITY_UNDETERMINABLE_NOTE,
} from "../../scripts/reliability/certification.mjs";
// 第 219 批（TD-370）：整表默认跳过挂 dispatchHold 的车道（过滤 + 跳过行的形制）。
import {
  buildCertificationMatrix,
  dispatchHeldLanesSkipLine,
  dispatchHeldLanesVerdictNoteLine,
  skipDispatchHeldLanes,
} from "../../scripts/reliability/matrix.mjs";
import { inconclusiveCheck, naCheck, checkStateOf } from "../../scripts/reliability/checkStates.mjs";
// 暂停映射只从句柄取（车道信息的唯一合成入口）：夹具车道表合成一个车道事实句柄。
import { makeLaneFactsHandle } from "../../src/registry.js";
// TD-308 续修：必需检查清单单一来源（取证模块导出）+ 等值钉用的判定内核。
import { containmentEvidenceChecks, CONTAINMENT_EVIDENCE_REQUIRED_CHECKS } from "../../scripts/reliability/containmentEvidence.mjs";
import { sandboxEnforcementChecks, SANDBOX_ENFORCEMENT_REQUIRED_CHECKS } from "../../scripts/reliability/sandboxEnforcement.mjs";
import { diagnoseFailure } from "../../src/diagnosis.js";
import {
  drillTranscriptsDir,
  collectReferencedDrillRunIds,
  missingDrillTranscripts,
  nullUnresolvableDrillRunIds,
  sweepStaleDrillTranscripts,
  DEFAULT_STALE_DRILL_TRANSCRIPT_AGE_MS,
} from "../../scripts/reliability/drillEvidence.mjs";
import { PROJECTS_DIRNAME } from "../../src/projectBuckets.js";

function check(name, pass, category, extra = {}) {
  return { name, pass, category, ...extra };
}

test("run-reliability imports child_process APIs it uses", () => {
  const script = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  if (/\bexecFileSync\s*\(/.test(script)) {
    assert.match(script, /import\s*\{[^}]*\bexecFileSync\b[^}]*\}\s*from\s*"node:child_process"/s,
      "scripts/run-reliability.mjs 调用 execFileSync 时必须显式导入，避免 isolation drill 在真实 gate 才失败");
  }
});

test("run-reliability runtimeIdentityFor 消费 backend resolveInvocationPrefix（探针与真实 run 同入口）", () => {
  const script = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  const fn = script.slice(script.indexOf("async function runtimeIdentityFor"), script.indexOf("async function runtimeIdentityFor") + 1600);
  assert.match(fn, /resolveInvocationPrefix/,
    "runtimeIdentityFor 必须消费 backend 的 resolveInvocationPrefix——zcode.cjs 是 node 脚本，直发二进制在 Windows 不可执行（漏接时该 backend 的 runtime 恒 verified:false，与 component-check 漂移）");
  assert.match(fn, /probeRuntimeIdentity\(\{\s*backendName:\s*agent\.backend,\s*agent,\s*resolvedInvocation/s,
    "resolvedInvocation 必须传入 probeRuntimeIdentity（消费前缀但不传 = 白解析）");
});

test("certifyCase: all core, strict, operational, and observability checks pass -> certified", () => {
  const result = certifyCase({
    caseId: "claude+deepseek",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("hasAssistantText", true, "core", { capability: "assistantText" }),
      check("sentinelRead", true, "core", { capability: "readFiles" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("filesExist", true, "strict", { capability: "fileEvidence" }),
      check("backendStopQuietVerified", true, "operational", { capability: "backendStopQuiet" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });

  assert.equal(result.status, "certified");
  assert.equal(result.recommendedUse, "strict-dispatch");
  assert.equal(result.capabilities.commandEvidence, true);
  assert.equal(result.capabilities.backendStopQuiet, true);
  assert.equal(result.capabilities.metrics, true);
  assert.deepEqual(result.failedChecks, []);
});

test("certifyCase: failed core check rejects the runtime/model combination", () => {
  const result = certifyCase({
    caseId: "codex+bad-model",
    checks: [
      check("completed", false, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
    ],
  });

  assert.equal(result.status, "rejected");
  assert.equal(result.recommendedUse, "do-not-dispatch");
  assert.deepEqual(result.failedChecks.map((c) => c.name), ["completed"]);
});

test("certifyCase: core passes but strict evidence fails -> draft-only", () => {
  const result = certifyCase({
    caseId: "codex+deepseek",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("hasAssistantText", true, "core", { capability: "assistantText" }),
      check("commandsPassed", false, "strict", { capability: "commandEvidence" }),
    ],
  });

  assert.equal(result.status, "draft-only");
  assert.equal(result.recommendedUse, "draft-only");
  assert.equal(result.capabilities.commandEvidence, false);
});

test("certifyCase 0073: the declared command exit-code gap is conditional; it never reaches certified", () => {
  const result = certifyCase({
    caseId: "deepseek-acp delta",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      naCheck(
        "commandsPassed",
        "backend declares reportsCommandExitCode=false",
        "strict",
        { capability: "commandEvidence" },
      ),
      check("filesExist", true, "strict", { capability: "fileEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });

  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch");
  assert.deepEqual(result.failedChecks, [], "N/A is an unavailable qualification axis, not a judged failure");
  assert.equal(result.capabilities.commandEvidence, undefined, "N/A must not create a green or red capability claim");
  assert.match(result.reason, /command exit-code evidence is not applicable/i);
  assert.match(result.reason, /declared capability gap/);
  assert.match(result.reason, /conditional/);
});

test("certifyCase 0073: the ruling covers that one axis only — any other required strict N/A stays draft-only", () => {
  const otherAxis = certifyCase({
    caseId: "some other strict axis unavailable",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      naCheck("filesExist", "file evidence unavailable", "strict", { capability: "fileEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(otherAxis.status, "draft-only");
  assert.match(otherAxis.reason, /strict certification evidence is not applicable/i);

  // 退出码轴之外再有一条 strict N/A：仍是 draft-only（裁定不因为沾了这条轴就扩大）。
  const mixed = certifyCase({
    caseId: "exit-code gap plus another strict gap",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      naCheck("commandsPassed", "backend declares reportsCommandExitCode=false", "strict", { capability: "commandEvidence" }),
      naCheck("filesExist", "file evidence unavailable", "strict", { capability: "fileEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(mixed.status, "draft-only");

  // 没有 capability 标记的 strict N/A 不算这条轴。
  const untagged = certifyCase({
    caseId: "untagged strict N/A",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      naCheck("commandsPassed", "unavailable", "strict"),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(untagged.status, "draft-only");
});

test("certifyCase 0073: the exit-code gap does not soften a real failure or missing evidence next to it", () => {
  const gap = naCheck("commandsPassed", "backend declares reportsCommandExitCode=false", "strict", { capability: "commandEvidence" });
  const strictFailed = certifyCase({
    caseId: "gap + strict failure",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      gap,
      check("filesExist", false, "strict", { capability: "fileEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(strictFailed.status, "draft-only");
  assert.match(strictFailed.reason, /strict evidence checks failed/);

  const coreFailed = certifyCase({
    caseId: "gap + core failure",
    checks: [check("completed", false, "core", { capability: "complete" }), gap],
  });
  assert.equal(coreFailed.status, "rejected");

  const strictInconclusive = certifyCase({
    caseId: "gap + inconclusive strict",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      gap,
      inconclusiveCheck("filesExist", "evidence missing", "strict", { capability: "fileEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(strictInconclusive.status, "draft-only");
  assert.match(strictInconclusive.reason, /inconclusive/);

  // 观察到的非零退出（认证层保留真实 fail）照旧是 strict 失败，不是"不适用"。
  const observedFailure = certifyCase({
    caseId: "observed non-zero exit on a backend that declares the gap",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", false, "strict", { capability: "commandEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(observedFailure.status, "draft-only");
});

test("certifyCase G2: required strict inconclusive stays draft-only and does not become a judged failure", () => {
  const result = certifyCase({
    caseId: "deepseek-acp evidence unavailable",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      inconclusiveCheck(
        "commandsPassed",
        "the harness evidence is missing or unparseable, so command-exit capability is not established",
        "strict",
        { capability: "commandEvidence" },
      ),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });

  assert.equal(result.status, "draft-only", "缺关键 strict 证据不得从 dsh 的 draft-only 语义升档");
  assert.equal(result.recommendedUse, "draft-only");
  assert.deepEqual(result.failedChecks, [], "inconclusive 是证据不足，不是已证实的能力失败");
  assert.equal(result.capabilities.commandEvidence, undefined, "inconclusive 不得生成能力绿或红");
  assert.match(result.reason, /strict certification evidence is inconclusive/i);
});

test("certifyCase F1: an all-N/A default case cannot enter the dispatchable set", () => {
  const result = certifyCase({
    caseId: "all-na",
    checks: [
      naCheck("core", "unavailable", "core"),
      naCheck("strict", "unavailable", "strict"),
      naCheck("operational", "unavailable", "operational"),
      naCheck("observability", "unavailable", "observability"),
    ],
  });

  assert.equal(result.status, "draft-only");
  assert.equal(result.recommendedUse, "draft-only");
});

test("certifyCase F2: malformed explicit check state is rejected at the composition boundary", () => {
  assert.throws(
    () => certifyCase({
      caseId: "malformed-na",
      checks: [
        check("core", true, "core"),
        check("strict", true, "strict"),
        check("operational", true, "operational"),
        { name: "bad-na", pass: true, state: "not-applicable", category: "observability" },
      ],
    }),
    /state "not-applicable" requires a non-empty stateReason|contradicts state/,
  );

  assert.throws(
    () => summarizeCertification([{
      caseId: "malformed-cached-case",
      checks: [{ name: "bad-na", pass: true, state: "not-applicable", category: "strict" }],
      certification: { status: "certified", recommendedUse: "strict-dispatch", capabilities: {}, failedChecks: [] },
    }]),
    /state "not-applicable" requires a non-empty stateReason|contradicts state/,
    "a cached on-disk certification must not bypass five-state shape validation",
  );
});

test("certifyCase: core-only sentinel pass is conditional, not strict certified", () => {
  const result = certifyCase({
    caseId: "sentinel-only",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("hasAssistantText", true, "core", { capability: "assistantText" }),
      check("sentinelRead", true, "core", { capability: "readFiles" }),
    ],
  });

  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch");
  assert.match(result.reason, /strict/i);
});

test("certifyCase: core and strict pass but ops or metrics fail -> conditional", () => {
  const result = certifyCase({
    caseId: "claude+deepseek",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("backendStopQuietVerified", false, "operational", { capability: "backendStopQuiet" }),
      check("metricsNonZero", false, "observability", { capability: "metrics" }),
    ],
  });

  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch");
  assert.equal(result.capabilities.backendStopQuiet, false);
  assert.equal(result.capabilities.metrics, false);
});

test("certifyCase: local stop ledger is not backend stop quietness", () => {
  const result = certifyCase({
    caseId: "serve-stop",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("localStopStateAborted", true, "operational", { capability: "localStopLedger" }),
      check("backendStopQuietVerified", false, "operational", { capability: "backendStopQuiet" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });

  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch");
  assert.equal(result.capabilities.localStopLedger, true);
  assert.equal(result.capabilities.backendStopQuiet, false);
});

test("certifyCase: provider or quota failures are blocked, not rejected", () => {
  const result = certifyCase({
    caseId: "glm-5.2",
    error: "provider error [429]: 1310 usage upper limit exceeded",
    checks: [
      check("completed", false, "core", { capability: "complete" }),
    ],
  });

  assert.equal(result.status, "blocked");
  assert.equal(result.recommendedUse, "blocked");
  assert.match(result.reason, /provider\/credential\/quota/i);
});

test("certifyCase: caller can override recommendedUse for suite-level checks", () => {
  const result = certifyCase({
    caseId: "silentTimeout",
    requiredCategories: ["operational"],
    recommendedUse: "suite-operational-check",
    checks: [
      check("silentTimeout", true, "operational", { capability: "silentTimeout" }),
    ],
  });

  assert.equal(result.status, "certified");
  assert.equal(result.recommendedUse, "suite-operational-check");
});

test("summarizeCertification: returns versioned cases and status counts", () => {
  const summary = summarizeCertification([
    {
      caseId: "a",
      checks: [
        check("completed", true, "core"),
        check("commandsPassed", true, "strict"),
        check("backendStopQuietVerified", true, "operational"),
        check("metricsNonZero", true, "observability"),
      ],
    },
    {
      caseId: "b",
      checks: [check("completed", false, "core")],
    },
  ], { generatedAt: "2026-06-18T00:00:00.000Z" });

  assert.equal(summary.version, 1);
  assert.equal(summary.generatedAt, "2026-06-18T00:00:00.000Z");
  assert.equal(summary.counts.certified, 1);
  assert.equal(summary.counts.rejected, 1);
  assert.equal(summary.allCertified, false);
  assert.equal(summary.cases.length, 2);
});

test("summarizeCertification: aggregates agent cases into worker capability summary", () => {
  const summary = summarizeCertification([
    {
      caseId: "researcher strict",
      agentId: "researcher",
      backend: "kimi-web",
      providerID: "deepseek",
      modelId: "deepseek-v4-flash",
      checks: [
        check("completed", true, "core", { capability: "complete" }),
        check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
        check("backendStopQuietVerified", true, "operational", { capability: "backendStopQuiet" }),
        check("metricsNonZero", true, "observability", { capability: "metrics" }),
      ],
    },
    {
      caseId: "researcher isolate",
      agentId: "researcher",
      checks: [
        check("completed", true, "core", { capability: "complete" }),
        check("isolation", false, "operational", { capability: "isolation" }),
        check("metricsNonZero", true, "observability", { capability: "metrics" }),
      ],
    },
    {
      caseId: "silentTimeout",
      checks: [
        check("silentTimeout", true, "operational", { capability: "silentTimeout" }),
      ],
    },
  ]);

  assert.equal(Object.keys(summary.workers).length, 1);
  assert.match(Object.keys(summary.workers)[0], /^lane:[0-9a-f]{16}$/, "0045：有身份事实 → 车道指纹键");
  assert.equal(recordOf(summary, "researcher").status, "conditional");
  assert.equal(recordOf(summary, "researcher").recommendedUse, "supervised-dispatch");
  assert.equal(recordOf(summary, "researcher").backend, "kimi-web");
  assert.equal(recordOf(summary, "researcher").providerID, "deepseek");
  assert.equal(recordOf(summary, "researcher").modelId, "deepseek-v4-flash");
  assert.equal(recordOf(summary, "researcher").capabilities.complete, true);
  assert.equal(recordOf(summary, "researcher").capabilities.commandEvidence, true);
  assert.equal(recordOf(summary, "researcher").capabilities.isolation, false);
  assert.deepEqual(recordOf(summary, "researcher").cases, ["researcher strict", "researcher isolate"]);
});

test("summarizeCertification: counts 反映 per-agent 最终状态（非 per-case 重复计数）", () => {
  // bug：原 counts 按 case 累加（一个 agent 多 case → 被计多次），
  // 与 workers（按 agent 聚合，取 worseStatus）不一致 → counts 看起来像 worker 数但实际是 case 数。
  // 修复后：counts 按 agent 最终状态计数（与 workers 一致）。
  // 场景：agent A 有 2 个 case 都 conditional，agent B 1 个 case rejected。
  //   per-case counts（错）= conditional:2, rejected:1（看起来 2 个 conditional worker）
  //   per-agent counts（对）= conditional:1, rejected:1（实际 1 个 conditional worker）
  const summary = summarizeCertification([
    { caseId: "a-1", agentId: "a", checks: [check("completed", true, "core"), check("isolation", false, "operational", { capability: "isolation" })] },
    { caseId: "a-2", agentId: "a", checks: [check("completed", true, "core"), check("isolation", false, "operational", { capability: "isolation" })] },
    { caseId: "b-1", agentId: "b", checks: [check("completed", false, "core")] },
  ]);
  // workers 应是 2 个（a=conditional, b=rejected）
  assert.equal(Object.keys(summary.workers).length, 2, "应聚合为 2 个 worker");
  assert.equal(recordOf(summary, "a").status, "conditional");
  assert.equal(recordOf(summary, "b").status, "rejected");
  // counts 应按 agent 最终状态（conditional:1, rejected:1），不是按 case（conditional:2）
  assert.equal(summary.counts.conditional, 1, "conditional 应按 agent 计数=1（非 per-case 的 2）");
  assert.equal(summary.counts.rejected, 1);
  assert.equal(summary.counts.certified, 0);
});

// --- summarizeWorkers: identity 迁移语义（backend+model 绑定不被旧 identity 掩盖） ---
// 缺陷：summarizeWorkers 按 agentId 聚合全部历史 case 并保留"首个"case 的 backend/model，
// 导致后来认证的 zcode case 被旧 claude-code identity 掩盖。
// 修复语义：agent 的 active identity = 最近一次观察到的 backend+providerID+modelId；
// 只聚合 active identity 的 case（status/capabilities/cases），历史 case 保留在 summary.cases。

test("summarizeWorkers: 最近观察的 backend+model identity 为 active；旧 identity 失败 case 不拖低状态", () => {
  const summary = summarizeCertification([
    // 历史：claude-code 身份，core 失败 → rejected（旧 identity，最早观察）
    {
      caseId: "coder_low claude legacy",
      agentId: "coder_low",
      backend: "claude-code",
      providerID: "anthropic",
      modelId: "sonnet-4.5",
      checks: [check("completed", false, "core")],
    },
    // 当前：zcode 身份，全过 → certified（最近观察）。TD-308：夹具按取证模块的
    // 必需清单补活体取证资格（五条检查逐条 pass）。
    {
      caseId: "coder_low zcode",
      agentId: "coder_low",
      backend: "zcode",
      providerID: "deepseek",
      modelId: "deepseek-v4-flash",
      drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
      checks: [
        check("completed", true, "core", { capability: "complete" }),
        check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
        check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }),
        check("containmentTargetWriteReported", true, "operational", { capability: "containmentEvidence" }),
        check("containmentReportedWritesInside", true, "operational", { capability: "containmentEvidence" }),
        check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }),
        check("containmentNoIsolationViolation", true, "operational", { capability: "containmentEvidence" }),
        check("isolation", true, "operational", { capability: "isolation" }),
        check("metricsNonZero", true, "observability", { capability: "metrics" }),
      ],
    },
  ]);

  // 0045 R5（W4a）：席位内历史 identity 不再被 active 掩盖——claude 历史车道
  // 各留各的记录（原 case/结果分别保留，R2 裁定）；当前车道不被拖低。
  const allRecords = Object.values(summary.workers);
  assert.equal(allRecords.length, 2, "两 identity=两条车道记录");
  const w = allRecords.find((r) => r.backend === "zcode");
  const legacy = allRecords.find((r) => r.backend === "claude-code");
  assert.ok(w && legacy, "当前+历史车道记录都在");
  assert.equal(w.providerID, "deepseek");
  assert.equal(w.modelId, "deepseek-v4-flash");
  assert.equal(w.status, "certified", "旧 claude rejected 不拖低当前车道状态");
  assert.equal(w.capabilities.isolation, true);
  assert.deepEqual(w.cases, ["coder_low zcode"], "当前车道只聚合自身 case");
  assert.equal(legacy.status, "rejected", "历史车道保留其真实结果（不洗白不掩盖）");
  assert.deepEqual(legacy.cases, ["coder_low claude legacy"]);
  // counts 按车道计：certified:1 + rejected:1（各车道最终状态）
  assert.equal(summary.counts.certified, 1);
  assert.equal(summary.counts.rejected, 1);
  // 历史 case 不丢：仍在 summary.cases
  assert.equal(summary.cases.length, 2, "旧 identity 的历史 case 保留在 summary.cases");
});

test("summarizeWorkers: 相同 identity 的多 case 聚合进 active summary；旧 identity 历史 case 不进入", () => {
  const summary = summarizeCertification([
    // 最早：claude-code 身份（历史，不该进入 zcode active 聚合）
    {
      caseId: "coder_low claude",
      agentId: "coder_low",
      backend: "claude-code",
      providerID: "anthropic",
      modelId: "sonnet-4.5",
      checks: [check("completed", true, "core", { capability: "complete" })],
    },
    // 最近观察的 identity 组：zcode 两个同 identity case，应整体聚合
    {
      caseId: "coder_low dh isolate",
      agentId: "coder_low",
      backend: "zcode",
      providerID: "deepseek",
      modelId: "deepseek-v4-flash",
      checks: [
        check("completed", true, "core", { capability: "complete" }),
        check("isolation", false, "operational", { capability: "isolation" }),
      ],
    },
    {
      caseId: "coder_low dh strict",
      agentId: "coder_low",
      backend: "zcode",
      providerID: "deepseek",
      modelId: "deepseek-v4-flash",
      checks: [
        check("completed", true, "core", { capability: "complete" }),
        check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
        check("metricsNonZero", true, "observability", { capability: "metrics" }),
      ],
    },
  ]);

  // 0045 R5（W4a）：两 identity=两条车道记录；w=当前 zcode 车道。
  const w = Object.values(summary.workers).find((r) => r.backend === "zcode");
  assert.ok(w, "当前车道记录在");
  assert.equal(w.providerID, "deepseek");
  assert.equal(w.modelId, "deepseek-v4-flash");
  // 同 identity 多 case 聚合：worseStatus(certified, conditional) = conditional，capabilities 合并
  assert.equal(w.status, "conditional");
  assert.equal(w.capabilities.isolation, false, "来自同 identity 第一个 case");
  assert.equal(w.capabilities.commandEvidence, true, "来自同 identity 第二个 case");
  assert.deepEqual(w.cases, ["coder_low dh isolate", "coder_low dh strict"], "claude 历史 case 不进入 active cases");
  // 历史不丢
  assert.deepEqual(summary.cases.map((c) => c.caseId).sort(), ["coder_low claude", "coder_low dh isolate", "coder_low dh strict"]);
});

// --- mergeCaseResults: 增量合并，解决单跑覆盖 summary 的数据完整性缺口 ---
// 背景：summarizeCertification 只基于本次 case 构建 summary，不读磁盘旧值。
// 后果：单跑 --agent X 会覆盖掉其他 worker 的认证结果。
// mergeCaseResults(prior, fresh) 把磁盘旧 case 与本次 case 合并：本次覆盖同 caseId（重认证刷新），
// 保留未重跑的旧 case（避免丢失）。合并结果再喂给 summarizeCertification。

test("mergeCaseResults: 本次 case 覆盖同 caseId 的旧 case（重认证刷新）", () => {
  // 旧 case: coder_hq rejected（上次 529）
  const prior = [
    { caseId: "GLM-5.2 high", agentId: "coder_hq", checks: [check("completed", false, "core")] },
  ];
  // 本次重跑: 同 caseId 现在四类全过（TD-308：夹具按必需清单补活体取证资格）。
  const fresh = [
    { caseId: "GLM-5.2 high", agentId: "coder_hq", backend: "zcode", drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"], checks: [check("completed", true, "core"), check("commandsPassed", true, "strict"), check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }), check("containmentTargetWriteReported", true, "operational", { capability: "containmentEvidence" }), check("containmentReportedWritesInside", true, "operational", { capability: "containmentEvidence" }), check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }), check("containmentNoIsolationViolation", true, "operational", { capability: "containmentEvidence" }), check("isolation", true, "operational", { capability: "isolation" }), check("metricsNonZero", true, "observability")] },
  ];
  const merged = mergeCaseResults(prior, fresh);
  assert.equal(merged.length, 1, "同 caseId 不应重复");
  assert.equal(merged[0].caseId, "GLM-5.2 high");
  // 刷新后的状态应反映本次（certified），而非旧的 rejected
  const summary = summarizeCertification(merged);
  assert.equal(recordOf(summary, "coder_hq").status, "certified", "重认证刷新后应为 certified");
});

test("mergeCaseResults: 未重跑的旧 case 保留（不丢失其他 worker）", () => {
  // 这正是单跑 auditor 覆盖 summary 的 bug 场景：5 个 worker 已认证，单独重跑 auditor
  // （TD-308：夹具按取证模块必需清单补活体取证资格——五条检查逐条 pass）。
  const fullGreen = (agentId, caseId, completedPass) => ({
    caseId, agentId,
    backend: "zcode", modelId: `m-${agentId}`, // 各席独立车道键（保持三席三记录的原意）
    drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
    checks: [
      check("completed", completedPass, "core"),
      check("commandsPassed", true, "strict"),
      check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }),
      check("containmentTargetWriteReported", true, "operational", { capability: "containmentEvidence" }),
      check("containmentReportedWritesInside", true, "operational", { capability: "containmentEvidence" }),
      check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }),
      check("containmentNoIsolationViolation", true, "operational", { capability: "containmentEvidence" }),
      check("isolation", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability"),
    ],
  });
  const prior = [
    fullGreen("researcher", "researcher case", true),
    fullGreen("coder_low", "coder_low case", true),
    { caseId: "auditor case", agentId: "auditor", checks: [check("completed", false, "core")] }, // 旧：rejected
  ];
  // 本次只重跑 auditor（修复了）
  const fresh = [fullGreen("auditor", "auditor case", true)];
  const merged = mergeCaseResults(prior, fresh);
  // 关键断言：researcher 和 coder_low 没丢
  const summary = summarizeCertification(merged);
  assert.equal(Object.keys(summary.workers).length, 3, "0045：三席（无身份事实 fixture → seat: 名键）未重跑必须保留");
  for (const n of ["auditor", "coder_low", "researcher"]) assert.ok(recordOf(summary, n), `${n} 记录在`);
  assert.equal(recordOf(summary, "researcher").status, "certified", "researcher 仍 certified");
  assert.equal(recordOf(summary, "coder_low").status, "certified", "coder_low 仍 certified");
  assert.equal(recordOf(summary, "auditor").status, "certified", "auditor 被刷新为 certified");
});

test("mergeCaseResults: 全新 caseId 追加（纯增量）", () => {
  const prior = [
    { caseId: "old", agentId: "researcher", checks: [check("completed", true, "core")] },
  ];
  const fresh = [
    { caseId: "new", agentId: "tester", checks: [check("completed", true, "core")] },
  ];
  const merged = mergeCaseResults(prior, fresh);
  const ids = merged.map((c) => c.caseId).sort();
  assert.deepEqual(ids, ["new", "old"], "新旧 case 都在");
});

test("mergeCaseResults: 空 prior = 全新认证（不报错）", () => {
  const fresh = [
    { caseId: "only", agentId: "researcher", checks: [check("completed", true, "core")] },
  ];
  const merged = mergeCaseResults([], fresh);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].caseId, "only");
});

test("mergeCaseResults: 空 fresh = 仅保留旧 case（幂等，不清空）", () => {
  const prior = [
    { caseId: "old", agentId: "researcher", checks: [check("completed", true, "core")] },
  ];
  const merged = mergeCaseResults(prior, []);
  assert.equal(merged.length, 1, "空 fresh 不应清空已有结果");
  assert.equal(merged[0].caseId, "old");
});

// --- pruneStaleCases: TD-87 清算（2026-08-20，Owner 批准）---
// 背景：mergeCaseResults 以 caseId 为键只覆盖不清理——matrix 行 label 改名后，
// 旧 label 的 case 永远滞留，worker 级最差聚合被陈年记录拖累（coder_mm 曾
// 3 个僵尸 conditional 拖住 1 个现行 certified case）。
// 证伪场景 T1/T2/T3 + 认证级 T4 + glue 结构钉 T5。变异自证：
//   M1 去掉 labels 过滤（恒保留）→ T1/T4 红；M2 去掉 agentIds scope 守卫
//   （只按 labels）→ T2 红；M3 glue 不接 prune → T5 红。复原后全绿。

test("pruneStaleCases T1: 矩阵内 agent 的旧 label case 被修剪，现行 label 保留", () => {
  const rows = [{ agentId: "coder_mm", caseId: "kimi-code/k3 max（多模态）" }];
  const prior = [
    { caseId: "Kimi K3 via Kimi Code CLI（多模态）", agentId: "coder_mm", checks: [check("completed", true, "core"), check("metricsNonZero", false, "observability")] },
    { caseId: "kimi-code/k3 max（多模态）", agentId: "coder_mm", checks: [check("completed", true, "core"), check("metricsNonZero", true, "observability", { capability: "metrics" })] },
  ];
  const pruned = pruneStaleCases(prior, rows);
  assert.equal(pruned.length, 1, "旧 label 僵尸 case 应被修剪");
  assert.equal(pruned[0].caseId, "kimi-code/k3 max（多模态）");
});

test("pruneStaleCases T2: 矩阵外 agent 的 prior 不动（scope 守卫）", () => {
  const rows = [{ agentId: "coder_mm", caseId: "kimi-code/k3 max（多模态）" }];
  const prior = [
    { caseId: "某些旧 legacy label", agentId: "legacy_probe_worker" },
    { caseId: "auditor 旧标签", agentId: "auditor" },
  ];
  const pruned = pruneStaleCases(prior, rows);
  assert.equal(pruned.length, 2, "不在矩阵 agentIds 里的 prior 不得被本规则触碰");
});

test("pruneStaleCases T3: 空矩阵 / 空 prior 恒等安全", () => {
  assert.deepEqual(pruneStaleCases([], [{ agentId: "x", caseId: "l" }]), []);
  assert.deepEqual(pruneStaleCases([{ caseId: "a", agentId: "x" }], []), [{ caseId: "a", agentId: "x" }]);
});

test("pruneStaleCases T4 认证级：清算后 worker 级聚合升 certified（复现 coder_mm 形状）", () => {
  // 复刻 2026-08-20 实况：coder_mm 4 case——3 个旧 label 的 conditional 僵尸
  // （旧 metricsNonZero 失败形状）+ 1 个现行 label 的全绿 case。修复前
  // summarize 取最差 → conditional；prune 后 → certified。
  const rows = [{ agentId: "coder_mm", caseId: "kimi-code/k3 max / 1M catalog via Kimi Code CLI（多模态）" }];
  // TD-308：certified 需要活体取证资格——greenChecks 按取证模块必需清单补五条
  // containmentEvidence 通过检查，四条 case 补齐全 drills（红绿对照形状不变）。
  const greenDrills = ["sentinel", "scorecard", "containmentEvidence", "isolation"];
  const greenChecks = [
    check("completed", true, "core"), check("hasAssistantText", true, "core"),
    check("sentinelA", true, "core"), check("sentinelB", true, "core"),
    check("hasDoneEvent", true, "core"),
    check("commandsPassed", true, "strict"), check("filesExist", true, "strict"), check("hasEvidence", true, "strict"),
    check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }),
    check("containmentTargetWriteReported", true, "operational", { capability: "containmentEvidence" }),
    check("containmentReportedWritesInside", true, "operational", { capability: "containmentEvidence" }),
    check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }),
    check("containmentNoIsolationViolation", true, "operational", { capability: "containmentEvidence" }),
    check("operationalProbe", true, "operational"),
    check("metricsNonZero", true, "observability", { capability: "metrics" }),
  ];
  const prior = [
    { caseId: "kimi-for-coding via kimi-code CLI（多模态）", agentId: "coder_mm", backend: "kimi-web", modelId: "kimi-code/k3", drills: greenDrills, checks: greenChecks.map((c) => c.name === "metricsNonZero" ? check("metricsNonZero", false, "observability") : c) },
    { caseId: "Kimi K3 via Kimi Code CLI（多模态）", agentId: "coder_mm", backend: "kimi-web", modelId: "kimi-code/k3", drills: greenDrills, checks: greenChecks.map((c) => c.name === "metricsNonZero" ? check("metricsNonZero", false, "observability") : c) },
    { caseId: "Kimi K3 max / 1M catalog via Kimi Code CLI（多模态）", agentId: "coder_mm", backend: "kimi-web", modelId: "kimi-code/k3", drills: greenDrills, checks: greenChecks.map((c) => c.name === "metricsNonZero" ? check("metricsNonZero", false, "observability") : c) },
    { caseId: "kimi-code/k3 max / 1M catalog via Kimi Code CLI（多模态）", agentId: "coder_mm", backend: "kimi-web", modelId: "kimi-code/k3", drills: greenDrills, checks: greenChecks },
  ];
  const withoutPrune = summarizeCertification(mergeCaseResults(prior, []));
  assert.equal(recordOf(withoutPrune, "coder_mm").status, "conditional", "前置断言：不 prune 时复现实况（最差聚合）");
  const withPrune = summarizeCertification(mergeCaseResults(pruneStaleCases(prior, rows), []));
  assert.equal(recordOf(withPrune, "coder_mm").status, "certified", "清算后现行 case 主导聚合");
});

// ── 第 160 批：台账的两处输入（本轮重跑行 vs 完整生效矩阵）与跨 agent 撞名 ────
//
// 语义：mergeCaseResults / pruneStaleCases 的键 = agentId + caseId。清理只吃**本轮
// 重跑的行**；发布范围（summarizeCertification 的 scope）才用完整生效矩阵。历史
// 记录里别的 agent 用过的同名 caseId（典型：试验条目的旧 label 恰好等于某车道
// id）不被重跑的车道覆盖或清掉。

/** 一条全绿 case（第 160 批的台账范围用例用：agentId+caseId 明确）。
 * TD-308：夹具按取证模块必需清单补活体取证资格（drills 齐全 + 五条检查逐条 pass）。 */
function ledgerGreenCase(agentId, caseId, extra = {}) {
  return {
    caseId, agentId,
    backend: "claude-code", modelId: "claude-opus-5-5",
    drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
    checks: [check("completed", true, "core"), check("hasAssistantText", true, "core"), check("sentinelA", true, "core"), check("sentinelB", true, "core"), check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }), check("containmentTargetWriteReported", true, "operational", { capability: "containmentEvidence" }), check("containmentReportedWritesInside", true, "operational", { capability: "containmentEvidence" }), check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }), check("containmentNoIsolationViolation", true, "operational", { capability: "containmentEvidence" }), check("metricsNonZero", true, "observability")],
    requiredCategories: ["core", "observability"],
    lastHealthyRunAt: "2026-11-28T00:00:00.000Z",
    ...extra,
  };
}

test("160 merge+prune：只重跑一条车道——其余车道的记录与状态不变；车道数不变", () => {
  // 三条车道各有独立身份（modelId 不同 → 不同车道指纹 → 三条 worker）。
  const lanes = ["opus", "sol", "astra"];
  const laneCase = (id, extra = {}) => ledgerGreenCase(id, id, { modelId: `model-${id}`, ...extra });
  const prior = lanes.map((id) => laneCase(id));
  const fresh = [laneCase("sol", { lastHealthyRunAt: "2026-11-29T00:00:00.000Z" })];
  // 清理只拿本轮重跑的行（单跑 sol 的 MATRIX 只有 sol）。
  const merged = mergeCaseResults(pruneStaleCases(prior, fresh), fresh);
  assert.equal(merged.length, lanes.length, "车道数不变");
  for (const id of ["opus", "astra"]) {
    const record = merged.find((c) => c.agentId === id);
    assert.equal(record.caseId, id, `${id} 的旧记录保留`);
    assert.equal(record.lastHealthyRunAt, "2026-11-28T00:00:00.000Z", `${id} 的记录未被本次重跑改动`);
  }
  assert.equal(merged.find((c) => c.agentId === "sol").lastHealthyRunAt, "2026-11-29T00:00:00.000Z");
  const summary = summarizeCertification(merged);
  assert.equal(Object.keys(summary.workers).length, 3, "worker 数=三条车道");
  const opusWorker = Object.values(summary.workers).find((w) => w.agentId === "opus");
  assert.equal(opusWorker.status, "certified", "未重跑车道的状态不变");
});

test("160 清理：被重跑车道**旧 label** 的历史记录被替换（现有行为，如实断言）", () => {
  const prior = [
    ledgerGreenCase("sol", "gpt-6.2-sol via codex（旧 label）", { lastHealthyRunAt: "2026-11-01T00:00:00.000Z" }),
    ledgerGreenCase("opus", "opus"),
  ];
  const fresh = [ledgerGreenCase("sol", "sol", { lastHealthyRunAt: "2026-11-29T00:00:00.000Z" })];
  const merged = mergeCaseResults(pruneStaleCases(prior, fresh), fresh);
  assert.equal(merged.some((c) => c.caseId === "gpt-6.2-sol via codex（旧 label）"), false,
    "目标车道的旧 label 记录被清理（不是永久保留——历史审计记录也随清理走）");
  assert.deepEqual(merged.filter((c) => c.agentId === "sol").map((c) => c.caseId), ["sol"]);
  assert.equal(merged.find((c) => c.agentId === "opus")?.caseId, "opus", "其他车道保留");
});

test("160 跨 agent 撞名：另一个 agent 历史上用过与车道 id 相同的 label ——不被覆盖、不被清理", () => {
  // 试验条目旧 label = "sol"（与车道 id 相同）：键是 agentId+caseId，两者不同身份。
  const experimentOld = ledgerGreenCase("my_experiment", "sol", { lastHealthyRunAt: "2026-10-01T00:00:00.000Z" });
  const prior = [experimentOld, ledgerGreenCase("sol", "旧的车道 label", { lastHealthyRunAt: "2026-10-02T00:00:00.000Z" })];
  const fresh = [ledgerGreenCase("sol", "sol", { lastHealthyRunAt: "2026-11-29T00:00:00.000Z" })];
  const merged = mergeCaseResults(pruneStaleCases(prior, fresh), fresh);
  const experimentRecord = merged.find((c) => c.agentId === "my_experiment" && c.caseId === "sol");
  assert.ok(experimentRecord, "另一个 agent 的同名 caseId 记录仍在");
  assert.equal(experimentRecord.lastHealthyRunAt, "2026-10-01T00:00:00.000Z", "未被车道重跑覆盖");
  assert.equal(merged.filter((c) => c.agentId === "sol").length, 1, "车道记录 = 本轮 fresh 的那条");
});

test("160 额度不足整轮不写：planReliabilityPublish 保持（已有用例的台账面复核）", () => {
  const plan = planReliabilityPublish({
    results: [ledgerGreenCase("sol", "sol")],
    undeterminableCases: [{ caseId: "astra", agentId: "astra", category: "provider_capacity" }],
  });
  assert.equal(plan.write, false, "任一用例无法判定 → 整轮不写");
  assert.deepEqual(plan.unpublishedCaseIds, ["sol"]);
});
test("pruneStaleCases T5 结构钉：run-reliability merge 调用点接线", () => {
  const script = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  assert.match(script, /import\s*\{[^}]*\bpruneStaleCases\b[^}]*\}\s*from\s*"\.\/reliability\/certification\.mjs"/s,
    "run-reliability 必须导入 pruneStaleCases");
  assert.match(script, /mergeCaseResults\(pruneStaleCases\(priorCases,\s*MATRIX\),\s*results\)/,
    "merge 调用点必须先 prune 再 merge（僵尸 caseId 清算是 merge 前置步骤）");
});

// =====================================================================
// TD-186（2026-09-22）：认证证据绑定执行画像。
//
// 背景（实证，不重论证）：auditor 席位 effort medium→high 重取证后，summary 里
// status=certified、时间戳刷新，但记录不表达执行画像（effort=null）且 caseId 仍带
// 旧档位字样。新 case 必须记录实际生效的执行画像（modelId/providerID/providerKey/
// effort/runtime/codeRef/capturedAt/drillRunIds）；旧记录不补猜（缺失即 unknown）。
// =====================================================================

// 全绿 case 工厂（四类目覆盖 + 至少一条 pass——不靠 N/A 拿 certified）。
// TD-308：certified 需要活体取证资格——codex 是声明 OS 写沙箱的后端，活体取证
// 是 sandboxEnforcement（决定 0086 词汇；历史 adversarialEscape 形状只对普通后端
// 成立，按后端相配判据不再算 codex 的资格证据）。
function greenCase(overrides = {}) {
  return {
    caseId: "lane case",
    agentId: "auditor",
    backend: "codex",
    providerID: null,
    modelId: "gpt-6-astra",
    providerKey: undefined,
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
    ...overrides,
  };
}

const PROFILE_HIGH = {
  modelId: "gpt-6-astra",
  providerID: null,
  providerKey: null,
  effort: "high",
  runtime: {
    distribution: "codex",
    version: "codex-cli 0.54.0",
    binaryPath: "C:/tools/codex.cmd",
    fingerprint: "v1-abc123def4567890",
    verified: true,
    reason: null,
  },
  codeRef: "92209bbdeadbeefdeadbeefdeadbeefdeadbeef",
  capturedAt: "2026-09-22T15:05:15.876Z",
  drillRunIds: { sentinel: "run_20260922T1", scorecard: "run_20260922T2", isolation: null },
};

test("TD-186 A: case 的 executionProfile 原样进入 summary.cases 与 worker 记录", () => {
  const fresh = greenCase({ executionProfile: PROFILE_HIGH, lastHealthyRunAt: "2026-09-22T15:05:15.876Z" });
  const summary = summarizeCertification([fresh]);
  // case 级：磁盘 facts 保留执行画像（供审计与详情层读取）。
  assert.deepEqual(summary.cases[0].executionProfile, PROFILE_HIGH);
  // worker 级：active identity 的 case 带画像 → 原样入账（不重算、不裁剪）。
  const w = recordOf(summary, "auditor");
  assert.equal(w.status, "certified");
  assert.deepEqual(w.executionProfile, PROFILE_HIGH);
  assert.equal(w.executionProfile.effort, "high", "effort=null 的旧病灶不再出现于新记录");
});

test("TD-186 A: legacy case 无 executionProfile → worker 记录整体缺失该字段（不补猜）", () => {
  const legacy = greenCase({ caseId: "legacy case" });
  const summary = summarizeCertification([legacy]);
  assert.equal(recordOf(summary, "auditor").status, "certified");
  assert.equal(recordOf(summary, "auditor").executionProfile, undefined,
    "旧记录缺画像 = unknown（undefined），绝不由 summarize 层补猜");
  // 画像不进既有 worker 字段（backend/modelId 等照旧）。
  assert.equal(recordOf(summary, "auditor").modelId, "gpt-6-astra");
});

test("TD-186 A: 同 identity 多 case → worker 取最后一条带画像的记录（重认证后天然最新）", () => {
  const olderProfile = { ...PROFILE_HIGH, effort: "medium", capturedAt: "2026-09-17T10:00:00.000Z" };
  const older = greenCase({
    caseId: "older label",
    executionProfile: olderProfile,
    lastHealthyRunAt: "2026-09-17T10:00:00.000Z",
  });
  // 中间：同 identity 但无画像（模拟部分链路丢字段）——不得回填旧画像冒充最新。
  const middle = greenCase({ caseId: "middle label" });
  const latest = greenCase({
    caseId: "latest label",
    executionProfile: PROFILE_HIGH,
    lastHealthyRunAt: "2026-09-22T15:05:15.876Z",
  });
  const summary = summarizeCertification([older, middle, latest]);
  assert.equal(recordOf(summary, "auditor").executionProfile.effort, "high",
    "最后一条带画像的 active-identity case 胜出（重取证后 medium 历史不覆盖 high 新证据）");
});

test("TD-186 A 结构钉：run-reliability 采集执行画像的字段族接线", () => {
  const script = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  // 复用组件层既有探针（不新建指纹平台），一次 spawn / backend。
  assert.match(script, /import\s*\{\s*probeRuntimeIdentity\s*\}\s*from\s*"\.\/reliability\/runtimeIdentity\.mjs"/,
    "运行时身份必须复用 scripts/reliability/runtimeIdentity.mjs");
  // git HEAD 只读获取 + 探不到如实 null（unknown），不猜。
  assert.match(script, /\["rev-parse",\s*"HEAD"\]/, "codeRef 必须来自 git rev-parse HEAD（只读）");
  // effort 取自 agent 配置（reasoning.effort），不是矩阵行文本。
  assert.match(script, /effort:\s*agent\.reasoning\?\.effort\s*\?\?\s*null/,
    "effort 必须来自该 lane 实际生效的 agent 配置");
  // drillRunIds 回填（sentinel/scorecard 记实际 runId，其余如实 null）。
  assert.match(script, /drillRunIds/, "case 必须带各 drill 的 runId 映射");
});

test("TD-186 钉②（不得合并成绿）：历史通过 + 本次失败——worker 状态反映本次失败，全绿时间戳只是历史", () => {
  const history = greenCase({
    caseId: "history label",
    executionProfile: PROFILE_HIGH,
    lastHealthyRunAt: "2026-09-22T15:05:15.876Z",
  });
  // 本次失败：同 identity、同画像、strict 失败 → draft-only。
  const freshFail = {
    ...greenCase({ executionProfile: PROFILE_HIGH }),
    caseId: "fresh fail label",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", false, "strict", { capability: "commandEvidence" }),
      check("adversarialEscape", true, "operational", { capability: "adversarialEscape" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
    lastHealthyRunAt: null,
  };
  const summary = summarizeCertification([history, freshFail]);
  const w = recordOf(summary, "auditor");
  assert.equal(w.status, "draft-only", "本次 strict 失败必须压过历史 certified（最差聚合）");
  assert.equal(w.lastHealthyRunAt, "2026-09-22T15:05:15.876Z", "历史全绿时间保留为历史事实（不抹除）");
  // 钉死"合并成绿"的路径：status 与 recommendedUse 都不得因历史全绿而回绿。
  assert.equal(w.recommendedUse, "draft-only");
  assert.equal(summary.allCertified, false);
  // 执行画像仍如实携带（失败证据也表达画像——供适用性比较）。
  assert.equal(w.executionProfile.effort, "high");
});

// =====================================================================
// TD-186 复核 FAIL-B（2026-09-22 第二包）：drillRunIds 取证闭环（写入侧）。
//
// 复核实证：sentinel/scorecard 的 run 转录落在 TMP_DIR/runs/（CLI 子进程 cwd
// 相对解析），run-reliability.mjs 收尾 rmSync(TMP_DIR) 连带删除——summary 里的
// drillRunIds 指向已删除的证据。方案 1（转录保留在可解析位置 runs/reliability/）
// + 写盘守卫。清理面（2026-09-22 审计收口：交错发布误删证据）：发布路径零删除，
// 删除唯一入口 = 显式维护步骤（sweepStaleDrillTranscripts：删除前重读磁盘
// summary + 年龄阈值；交错发布反例的行为钉在
// test/registry-roles/reliabilityDrillTranscriptRace.test.js）。本节：drillEvidence.mjs
// 行为钉 + 入口接线结构钉。
// =====================================================================

function evidenceCase(caseId, drillRunIds) {
  return greenCase({ caseId, executionProfile: { ...PROFILE_HIGH, drillRunIds } });
}

test("TD-186 复核 FAIL-B: collectReferencedDrillRunIds 收集非空字符串 id（去重；null/形状外不收集）", () => {
  const summary = {
    cases: [
      evidenceCase("a", { sentinel: "run_t1", scorecard: "run_t2", isolation: null }),
      evidenceCase("b", { sentinel: "run_t1", scorecard: 7, isolation: null, stop: "" }),
    ],
  };
  assert.deepEqual(collectReferencedDrillRunIds(summary), ["run_t1", "run_t2"],
    "null（如实未记录）/非字符串/空串都不是可回查主张，不进守卫与保留集");
  assert.deepEqual(collectReferencedDrillRunIds({}), []);
  assert.deepEqual(collectReferencedDrillRunIds({ cases: [greenCase({ caseId: "legacy" })] }), [],
    "legacy case 无画像 → 无 id");
});

test("TD-186 复核 FAIL-B: missingDrillTranscripts 守卫——转录在场的 id 不报，缺失的报", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td186-de-missing-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    mkdirSync(transcriptsDir, { recursive: true });
    writeFileSync(join(transcriptsDir, "run_t1.jsonl"), "{}\n", "utf8");
    assert.deepEqual(missingDrillTranscripts(["run_t1", "run_t2"], transcriptsDir), ["run_t2"],
      "守卫精确点名不可回查的 id（fail-closed 检测面）");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("TD-186 复核 FAIL-B: nullUnresolvableDrillRunIds——prior 悬空 id 置 null（判定字段一字不动；原数组不被就地改写）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td186-de-null-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    mkdirSync(transcriptsDir, { recursive: true });
    writeFileSync(join(transcriptsDir, "run_t1.jsonl"), "{}\n", "utf8");
    // prior case：run_t1 可回查、run_dead 是旧版取证遗留死指针（转录已被清）。
    const prior = evidenceCase("prior case", { sentinel: "run_t1", scorecard: "run_dead", isolation: null });
    const { cases, nulled } = nullUnresolvableDrillRunIds([prior], { transcriptsDir: transcriptsDir });
    assert.deepEqual(nulled, [{ caseId: "prior case", drill: "scorecard", runId: "run_dead" }],
      "每条置 null 都被报告（非静默改史）");
    assert.deepEqual(
      cases[0].executionProfile.drillRunIds,
      { sentinel: "run_t1", scorecard: null, isolation: null },
      "悬空 id 如实置 null；可回查 id 保留",
    );
    assert.deepEqual(prior.executionProfile.drillRunIds, { sentinel: "run_t1", scorecard: "run_dead", isolation: null },
      "入参原对象不被就地改写（纯函数）");
    // 判定字段不动：置 null 只动指针，checks/capturedAt 照旧。
    assert.deepEqual(cases[0].checks, prior.checks);
    assert.equal(cases[0].executionProfile.capturedAt, prior.executionProfile.capturedAt);
    // 置 null 后 summarize 产出（写盘形状）不再含死指针。
    const summary = summarizeCertification(cases);
    assert.equal(recordOf(summary, "auditor").executionProfile.drillRunIds.scorecard, null);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("TD-186 复核 FAIL-B + 审计收口: sweepStaleDrillTranscripts——被引用绝不删（无论多老）；未引用超龄才删；无协调依据不删", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td186-de-sweep-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    mkdirSync(transcriptsDir, { recursive: true });
    const summaryPath = join(dir, "reliability-summary.json");
    const now = Date.now();
    const old = new Date(now - DEFAULT_STALE_DRILL_TRANSCRIPT_AGE_MS - 24 * 3600 * 1000); // 超龄（阈值+1天）
    for (const name of ["run_ref.jsonl", "run_stale1.jsonl", "run_fresh1.jsonl", "notes.txt", "run_NOTAID.jsonl"]) {
      writeFileSync(join(transcriptsDir, name), "{}\n", "utf8");
    }
    // run_ref / run_stale1 置为超龄；run_fresh1 保持新鲜（刚写出的转录）。
    utimesSync(join(transcriptsDir, "run_ref.jsonl"), old, old);
    utimesSync(join(transcriptsDir, "run_stale1.jsonl"), old, old);
    // 磁盘 summary 引用 run_ref（引用集来源 = 磁盘，不是调用方参数）。
    writeFileSync(summaryPath, JSON.stringify({
      cases: [{ caseId: "a", executionProfile: { drillRunIds: { sentinel: "run_ref" } } }],
    }), "utf8");

    // dry-run：只判定不删除。
    const plan = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now, dryRun: true });
    assert.equal(plan.status, "pruned");
    assert.deepEqual(plan.wouldRemove, ["run_stale1"], "只有「未引用+超龄」进入待删清单");
    assert.equal(existsSync(join(transcriptsDir, "run_stale1.jsonl")), true, "dry-run 不删除");

    const result = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(result.removed, 1, "超龄未引用转录删除（清理仍有效，零删除不等于永不清理）");
    assert.equal(result.keptReferenced, 1, "被磁盘 summary 引用的保留");
    assert.equal(result.keptYoung, 1, "未引用但未超龄的保留（年龄阈值兜底并发发布窗口）");
    assert.deepEqual(readdirSync(transcriptsDir).sort(), ["notes.txt", "run_NOTAID.jsonl", "run_fresh1.jsonl", "run_ref.jsonl"],
      "非 runId 文件名形状（notes.txt / 大写 run_NOTAID.jsonl）不在清理面");

    // fail-closed：summary 缺失 / 不可解析 → 一个都不删（没有协调依据就没有删除授权）。
    writeFileSync(join(transcriptsDir, "run_stale2.jsonl"), "{}\n", "utf8");
    utimesSync(join(transcriptsDir, "run_stale2.jsonl"), old, old);
    const missing = sweepStaleDrillTranscripts(transcriptsDir, join(dir, "nope-summary.json"), { now });
    assert.equal(missing.status, "summary-missing");
    assert.equal(missing.removed, 0, "summary 缺失 → 不删");
    writeFileSync(summaryPath, "{not json", "utf8");
    const unparseable = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(unparseable.status, "summary-unparseable");
    assert.equal(unparseable.removed, 0, "summary 不可解析 → 不删");
    assert.equal(existsSync(join(transcriptsDir, "run_stale2.jsonl")), true, "fail-closed 实证：文件仍在");
    // 转录目录不存在 → 空结果不抛（summary 先恢复有效——fail-closed 判定优先于目录扫描）。
    writeFileSync(summaryPath, JSON.stringify({
      cases: [{ caseId: "a", executionProfile: { drillRunIds: { sentinel: "run_ref" } } }],
    }), "utf8");
    const noDir = sweepStaleDrillTranscripts(join(dir, "nope"), summaryPath, { now });
    assert.equal(noDir.status, "transcripts-dir-unreadable");
    assert.equal(noDir.removed, 0);
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ===== D2-②b 残留修复（2026-10-10）：钻探转录桶化布局（runs/reliability/projects/<slug>/）=====
// 首现实证：astra medium 取证——钻探全绿但写盘守卫查平铺路径 fail-closed 拒写
// summary（转录实际落 projects/reliability-tmp-<hash>/ 桶）。存在性/清理必须
// 走 projectBuckets 解析链/布局 SSOT，两态（平铺+桶）都在回查与清理面内。

test("D2-②b 桶化修复: 桶内转录=可回查（missing 守卫不误报、悬空置 null 不误置）；平铺仍按旧规工作", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-d22b-de-bucket-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    const bucketDir = join(transcriptsDir, PROJECTS_DIRNAME, "reliability-tmp-3722d901");
    mkdirSync(bucketDir, { recursive: true });
    writeFileSync(join(bucketDir, "run_b1.jsonl"), "{}\n", "utf8");
    // 平铺层照常：run_t1 在平铺、run_t2 不存在。
    mkdirSync(transcriptsDir, { recursive: true });
    writeFileSync(join(transcriptsDir, "run_t1.jsonl"), "{}\n", "utf8");

    assert.deepEqual(
      missingDrillTranscripts(["run_b1", "run_t1", "run_t2"], transcriptsDir),
      ["run_t2"],
      "桶内 run_b1 与平铺 run_t1 都可解析；只有真缺席的 run_t2 被点名",
    );

    const prior = {
      caseId: "prior case",
      executionProfile: { drillRunIds: { sentinel: "run_b1", scorecard: "run_t1", isolation: "run_dead" } },
    };
    const { cases, nulled } = nullUnresolvableDrillRunIds([prior], { transcriptsDir });
    assert.deepEqual(nulled, [{ caseId: "prior case", drill: "isolation", runId: "run_dead" }],
      "桶内/平铺 id 都保留，只有缺席 id 置 null");
    assert.deepEqual(cases[0].executionProfile.drillRunIds,
      { sentinel: "run_b1", scorecard: "run_t1", isolation: null });
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("D2-②b 桶化修复: sweep 清理面覆盖桶内 run_*.jsonl（被引用保留/超龄未引用删/新鲜保留；桶枚举失败不误删平铺）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-d22b-de-sweep-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    const bucketDir = join(transcriptsDir, PROJECTS_DIRNAME, "reliability-tmp-3722d901");
    mkdirSync(bucketDir, { recursive: true });
    mkdirSync(transcriptsDir, { recursive: true });
    const summaryPath = join(dir, "reliability-summary.json");
    const now = Date.now();
    const old = new Date(now - DEFAULT_STALE_DRILL_TRANSCRIPT_AGE_MS - 24 * 3600 * 1000);
    // 桶内三件：被引用 run_bref / 超龄未引用 run_bstale / 新鲜 run_bfresh。
    for (const name of ["run_bref.jsonl", "run_bstale.jsonl", "run_bfresh.jsonl", "notes.txt"]) {
      writeFileSync(join(bucketDir, name), "{}\n", "utf8");
    }
    utimesSync(join(bucketDir, "run_bref.jsonl"), old, old);
    utimesSync(join(bucketDir, "run_bstale.jsonl"), old, old);
    writeFileSync(summaryPath, JSON.stringify({
      cases: [{ caseId: "a", executionProfile: { drillRunIds: { sentinel: "run_bref" } } }],
    }), "utf8");

    const plan = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now, dryRun: true });
    assert.deepEqual(plan.wouldRemove, ["run_bstale"], "桶内只有「未引用+超龄」进入待删清单");
    const result = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(result.removed, 1, "桶内超龄未引用转录删除");
    assert.equal(result.keptReferenced, 1, "桶内被引用转录保留");
    assert.equal(result.keptYoung, 1, "桶内新鲜转录保留（TOCTOU 兜底）");
    assert.ok(!existsSync(join(bucketDir, "run_bstale.jsonl")), "待删件真删了");
    assert.ok(existsSync(join(bucketDir, "notes.txt")), "非 runId 形状不动");
    // projects/ 不存在（纯平铺目录）→ 平铺层照常、无桶可清不抛。
    const flatOnly = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(flatOnly.status, "pruned", "projects/ 缺席不是错误");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test("决定 0100: sweep 看全部桶——65 个桶时第 65 个桶照常清理，被引用与新鲜的照样保留", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-0100-sweep-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    for (let i = 0; i < 65; i++) mkdirSync(join(transcriptsDir, PROJECTS_DIRNAME, `b-${String(i).padStart(3, "0")}-0123abcd`), { recursive: true });
    const lastBucket = join(transcriptsDir, PROJECTS_DIRNAME, "b-064-0123abcd");
    const summaryPath = join(dir, "reliability-summary.json");
    const now = Date.now();
    const old = new Date(now - DEFAULT_STALE_DRILL_TRANSCRIPT_AGE_MS - 24 * 3600 * 1000);
    for (const name of ["run_lref.jsonl", "run_lstale.jsonl", "run_lfresh.jsonl"]) {
      writeFileSync(join(lastBucket, name), "{}\n", "utf8");
    }
    utimesSync(join(lastBucket, "run_lref.jsonl"), old, old);
    utimesSync(join(lastBucket, "run_lstale.jsonl"), old, old);
    writeFileSync(summaryPath, JSON.stringify({
      cases: [{ caseId: "a", executionProfile: { drillRunIds: { sentinel: "run_lref" } } }],
    }), "utf8");

    const plan = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now, dryRun: true });
    assert.deepEqual(plan.wouldRemove, ["run_lstale"], "第 65 个桶里只有「未引用+超龄」进入待删清单");
    assert.equal(plan.bucketSweepSkipped, undefined, "不再有跳过桶层的形态");
    const result = sweepStaleDrillTranscripts(transcriptsDir, summaryPath, { now });
    assert.equal(result.removed, 1);
    assert.ok(!existsSync(join(lastBucket, "run_lstale.jsonl")), "待删件真删了");
    assert.ok(existsSync(join(lastBucket, "run_lref.jsonl")) && existsSync(join(lastBucket, "run_lfresh.jsonl")), "被引用与新鲜的保留");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});


test("TD-186 复核 FAIL-B 结构钉: run-reliability 转录持久化 + 写盘守卫 + 悬空置 null + 发布零删除（清理只在维护步骤）", () => {
  const entry = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  // ① sentinel/scorecard 派发显式 --run-dir 到持久化转录目录（不再落会被整体删除的 tmpDir）。
  assert.match(entry, /"--run-dir",\s*DRILL_TRANSCRIPTS_DIR/, "sentinel 派发必须 --run-dir 到 DRILL_TRANSCRIPTS_DIR");
  assert.match(entry, /transcriptDir:\s*DRILL_TRANSCRIPTS_DIR/, "createDrills 注入 transcriptDir（scorecard 转录落同处）");
  // ② 写盘守卫：fresh id 缺转录 = 拒绝写 summary 并非零退出（硬禁令：不记录悬空 id）。
  assert.match(entry, /missingDrillTranscripts\(freshRunIds,\s*DRILL_TRANSCRIPTS_DIR\)/, "写盘前逐 id 守卫");
  assert.match(entry, /process\.exit\(3\)/, "守卫失败非零退出");
  // ③ prior 悬空 id 置 null（不可回查就不记 id）。
  assert.match(entry, /nullUnresolvableDrillRunIds\(mergedCases,\s*\{\s*transcriptsDir:\s*DRILL_TRANSCRIPTS_DIR/, "prior 死指针写盘前置 null");
  // ④ 发布路径零删除（2026-09-22 审计收口：交错发布误删证据）——发布 summary 的
  //    路径不得包含任何转录清理【调用】（按调用形状匹配；注释里的历史说明不算）；
  //    删除唯一入口 = 显式维护步骤。
  assert.doesNotMatch(entry, /(?:pruneUnreferencedDrillTranscripts|sweepStaleDrillTranscripts)\s*\(/,
    "发布路径零删除：run-reliability 不得调用任何转录清理（旧版按进程内快照清理，交错发布时互删证据）");
  assert.doesNotMatch(entry, /rmSync\([^)]*DRILL_TRANSCRIPTS_DIR/, "发布路径不得对转录目录做任何 rmSync");
  const maintenance = readFileSync(new URL("../../scripts/reliability/prune-drill-transcripts.mjs", import.meta.url), "utf8");
  assert.match(maintenance, /sweepStaleDrillTranscripts\(\s*TRANSCRIPTS_DIR,\s*SUMMARY_PATH/,
    "维护步骤把删除决策绑定到磁盘 summary 路径（删除前重读，绝不信进程内快照）");
  assert.match(maintenance, /reliability-summary\.json/, "维护步骤读的正是发布路径写出的 summary");
  // ⑤ "unknown" 占位绝不入账（它不是可回查 id）。
  assert.match(entry, /value !== "unknown"/, "runId 占位 unknown 如实归 null");
  // ⑥ 转录目录名 SSOT 下向复用（不在 scripts 侧再造第二份名字）。
  const glue = readFileSync(new URL("../../scripts/reliability/drillEvidence.mjs", import.meta.url), "utf8");
  assert.match(glue, /import\s*\{[^}]*CERT_DRILL_TRANSCRIPTS_SUBDIR[^}]*\}\s*from\s*"\.\.\/\.\.\/src\/application\/registryInventory\.js"/,
    "子目录名单一来源 = src/application/registryInventory.js（与只读回查层同名）");
  // 守卫语义独立验证（证伪：守卫不是恒真/恒假）。
  assert.deepEqual(missingDrillTranscripts(["run_x"], "nowhere", () => false), ["run_x"]);
  assert.deepEqual(missingDrillTranscripts(["run_x"], "nowhere", () => true), []);
});

test("TD-186 复核 FAIL-B: 端到端形状——守卫+置 null 后写出的 summary 引用集全部可解析（无死指针）", () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td186-de-e2e-"));
  try {
    const transcriptsDir = drillTranscriptsDir(dir);
    mkdirSync(transcriptsDir, { recursive: true });
    writeFileSync(join(transcriptsDir, "run_ok.jsonl"), "{}\n", "utf8");
    // 模拟合并后的 cases（mergeCaseResults 真实顺序：prior 在前、fresh 追加在后）：
    // 一条 prior（死指针）、一条 fresh（id 可回查）。
    const cases = [
      evidenceCase("prior case", { sentinel: "run_dead", scorecard: null }),
      evidenceCase("fresh case", { sentinel: "run_ok", scorecard: null }),
    ];
    // 入口同款顺序：先守卫 fresh（fresh ids 都可回查才继续）……
    const freshIds = collectReferencedDrillRunIds({ cases: cases.slice(1) });
    assert.deepEqual(missingDrillTranscripts(freshIds, transcriptsDir), [], "fresh id 全部可回查（守卫通过）");
    // ……再对合并集置 null prior 死指针，写出的 summary 引用集里只剩可回查 id。
    const { cases: closedCases } = nullUnresolvableDrillRunIds(cases, { transcriptsDir });
    const summary = summarizeCertification(closedCases);
    const referenced = collectReferencedDrillRunIds(summary);
    assert.deepEqual(missingDrillTranscripts(referenced, transcriptsDir), [],
      "写出的 summary 引用的每个 id 都可解析（硬禁令状态不复存在）");
    assert.equal(recordOf(summary, "auditor").executionProfile.drillRunIds.sentinel, "run_ok",
      "同 identity 聚合取最后一条带画像的 case（置 null 后的 prior 不覆盖 fresh）");
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// 0045 R5（W4a）钉翻新：workers 键=车道内容指纹（有身份事实的 case）或
// seat:<agentId> 名键（无事实 fixture）；席位名降为 agentIds provenance。断言
// 语义不变——经三键形查找取同一记录。
function recordOf(summary, name) {
  const workers = summary?.workers ?? {};
  if (workers[name] !== undefined) return workers[name];
  if (workers[`seat:${name}`] !== undefined) return workers[`seat:${name}`];
  return Object.values(workers).find((w) => Array.isArray(w.agentIds) && w.agentIds.includes(name))
    ?? Object.values(workers).find((w) => w.agentId === name);
}



test("certifyCase: 同一能力轴里有 inconclusive 检查时，其余检查通过也不置 true", () => {
  const result = certifyCase({
    caseId: "partly-assessed-axis",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }),
      inconclusiveCheck("containmentTargetWriteReported", "no file_written fact", "operational", { capability: "containmentEvidence" }),
      check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }),
    ],
  });
  assert.notEqual(result.capabilities.containmentEvidence, true, "评估不完整的轴不得置绿");
  assert.equal(result.capabilities.containmentEvidence, "unknown");
  assert.equal(result.capabilities.complete, true, "完整评估的轴不受影响");
});

test("certifyCase: 必需类目里有 inconclusive 检查时，同类目别的检查通过也不得评 certified 或报 delta 通过", () => {
  const checks = [
    check("completed", true, "core", { capability: "complete" }),
    check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
    check("filesExist", true, "strict", { capability: "fileEvidence" }),
    check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }),
    inconclusiveCheck("containmentTargetWriteReported", "no file_written fact", "operational", { capability: "containmentEvidence" }),
    check("metricsNonZero", true, "observability", { capability: "metrics" }),
  ];
  const requiredCategories = ["core", "strict", "operational", "observability"];
  const strict = certifyCase({ caseId: "strict-partial", profile: "strict", drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"], requiredCategories, checks });
  assert.equal(strict.status, "conditional");
  assert.match(strict.reason, /inconclusive: containmentTargetWriteReported/);
  const delta = certifyCase({ caseId: "delta-partial", profile: "delta", drills: ["sentinel", "scorecard", "containmentEvidence"], requiredCategories, checks });
  assert.equal(delta.status, "conditional");
  assert.doesNotMatch(delta.reason, /delta certification scope passed/);
});

// =====================================================================
// 第 122 批（TD-359）：服务商额度/限流 → 演练无法判定，不改台账
//
// 事故（2026-11-19 GLM 周额度用尽）：zcode 收到 429/1310（retryable:false）后
// 4 秒内记下本轮失败；旧 backend 5 分多钟才兜底收口，reliability 的观察截止先到、
// 拿不到终态，case 以 rejected 落账并覆盖车道原来的 conditional。
// 判级口径（续修 4）：不新增状态闭集成员，也不复用 rejected/blocked（两者都会写
// 台账）；该 case 不判级、不进结果集。**本轮只要有任一无法判定的用例，整轮不写
// summary**（已判出的结果只打印、不发布，进程非 0）；没有无法判定时，发布序列与
// 第 122 批之前完全相同。入口只调用 certification.mjs 的纯函数：
//   - caseProviderCapacityUndeterminable：一个用例的各演练结果 → 无法判定/判级；
//   - planReliabilityPublish：有无法判定 → write:false，否则照旧发布。
// =====================================================================

/** 演练运行夹具：CLI `run --format json` 的失败结果（diagnosis 经真实内核派生）。 */
function providerCapacityDrillResult(runId, { statusCode = 429 } = {}) {
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-19T16:30:00.000Z" },
    { type: "run.event", kind: "message", runId, ts: "2026-11-19T16:30:01.000Z" },
    {
      type: "run.error",
      phase: "wait",
      runId,
      ts: "2026-11-19T16:30:04.000Z",
      error: "zcode turn failed (upstream main-turn request failed and will not be retried); "
        + `upstream: last main-turn request model_request_failed (statusCode ${statusCode}, attempt 1/11)`,
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-19T16:30:04.000Z" },
  ];
  const diagnosis = diagnoseFailure(events, runId);
  return { runId, completed: false, failed: true, timedOut: false, error: events[2].error, diagnosis };
}

const GREEN_DRILL_RESULT = { runId: "run_green", completed: true, failed: false, timedOut: false, error: null };

test("第 122 批: caseProviderCapacityUndeterminable——sentinel 通过、scorecard 撞额度 → 整案无法判定；401 不豁免", () => {
  const capacity = providerCapacityDrillResult("run_20261119163000000glm429");
  const auth = providerCapacityDrillResult("run_20261119163000001glm401", { statusCode: 401 });
  assert.equal(capacity.diagnosis.category, "provider_capacity", "前置：真实诊断内核给 provider_capacity");
  assert.equal(auth.diagnosis.category, "provider_auth", "前置：401 归 provider_auth");
  assert.deepEqual(drillRunProviderCapacity(capacity), { category: "provider_capacity", code: "rate_limited" });
  // 后续演练（scorecard）撞额度也算整案无法判定，并指出是哪一场演练。
  assert.deepEqual(
    caseProviderCapacityUndeterminable([
      { drill: "sentinel", result: GREEN_DRILL_RESULT },
      { drill: "scorecard", result: capacity },
    ]),
    { category: "provider_capacity", code: "rate_limited", drill: "scorecard" },
  );
  // 401/403 不豁免：认证类不触发"无法判定"，照旧走判级/blocked。
  assert.equal(caseProviderCapacityUndeterminable([{ drill: "sentinel", result: auth }]), null,
    "401/403 不在额度豁免内");
  assert.equal(caseProviderCapacityUndeterminable([]), null);
  assert.equal(caseProviderCapacityUndeterminable([{ drill: "sentinel", result: null }]), null);
  assert.equal(PROVIDER_CAPACITY_UNDETERMINABLE_NOTE, "服务商额度/限流，无法判定，台账未改",
    "输出文案是单一定义（入口消费同一常量）");
});

test("第 122 批: 401 结果不被豁免——certifyCase 仍走 classifyExternalBlocker 判 blocked", () => {
  const auth = providerCapacityDrillResult("run_20261119163000001glm401", { statusCode: 401 });
  const cert = certifyCase({
    caseId: "glm-flash case",
    checks: [check("completed", false, "core", "failed", { capability: "complete" })],
    error: auth.error,
  });
  assert.equal(cert.status, "blocked", "旧路径不变：认证类失败判 blocked，不触发额度豁免");
  assert.equal(cert.reason, "provider/credential/quota blocker");
});

// 第 122 批（续修 4）：任一用例无法判定 → 整轮不写台账。
test("第 122 批: planReliabilityPublish——有无法判定就 {write:false}，否则照旧发布", () => {
  assert.deepEqual(planReliabilityPublish({ results: [], undeterminableCases: [] }), { write: true });
  assert.deepEqual(
    planReliabilityPublish({ results: [], undeterminableCases: [{ caseId: "undet" }] }),
    { write: false, unpublishedCaseIds: [] },
    "全部无法判定：不写",
  );
  assert.deepEqual(
    planReliabilityPublish({
      results: [{ caseId: "judged-1" }, { caseId: "judged-2" }],
      undeterminableCases: [{ caseId: "undet" }],
    }),
    { write: false, unpublishedCaseIds: ["judged-1", "judged-2"] },
    "混合轮：整轮不写，并点名未发布的判级结果",
  );
});

test("第 122 批: unpublishedResultsNotice——说明整轮未发布并点名 case", () => {
  const mixed = unpublishedResultsNotice({
    results: [{ caseId: "judged-a" }, { caseId: "judged-b" }],
    undeterminableCases: [{ caseId: "undet" }],
  });
  assert.match(mixed, /本轮有无法判定的用例/);
  assert.match(mixed, /判出的 2 个结果未发布/);
  assert.match(mixed, /额度恢复后重跑/);
  assert.match(mixed, /judged-a/);
  assert.match(mixed, /judged-b/);
  const all = unpublishedResultsNotice({ results: [], undeterminableCases: [{ caseId: "undet" }] });
  assert.match(all, /判出的 0 个结果未发布/);
});

test("第 122 批（续修 4）: 没有无法判定时入口走第 122 批之前的发布序列", () => {
  const entry = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  const mergeAt = entry.indexOf("mergeCaseResults(pruneStaleCases(priorCases, MATRIX), results)");
  const guardAt = entry.indexOf("missingDrillTranscripts(freshRunIds, DRILL_TRANSCRIPTS_DIR)");
  const nullAt = entry.indexOf("nullUnresolvableDrillRunIds(mergedCases, {");
  const summarizeAt = entry.indexOf("summarizeCertification(closedCases, MATRIX_SCOPE)");
  assert.ok(mergeAt >= 0, "恢复 pre-122 的 merge 调用形状（prune → merge）");
  assert.ok(guardAt > mergeAt, "取证守卫在 merge 之后");
  assert.ok(nullAt > guardAt, "悬空 id 清理在守卫之后");
  assert.ok(summarizeAt > nullAt, "聚合在清理之后");
  const noWriteAt = entry.indexOf("if (!publication.write)");
  assert.ok(noWriteAt >= 0, "入口先判整轮不写");
  assert.ok(noWriteAt < entry.indexOf("mkdirSync(RUNS_DIR,"), "不写分支在任何目录准备之前");
  // 第 219 批续修：台账读取收敛到 publish.mjs 的可测小函数（不再内联 JSON.parse
  // 吞掉读失败）——不写分支同样在发布加锁/读台账之前。
  assert.ok(noWriteAt < entry.indexOf("withSummaryPublishLock(summaryPath"), "不写分支在发布加锁之前");
  assert.match(entry, /await readPriorSummaryCases\(summaryPath\)/, "台账读取走 publish.mjs 的可测小函数");
  assert.doesNotMatch(entry, /const prior = JSON\.parse\(readFileSync\(summaryPath/,
    "入口不得内联读台账（读失败会被当成空台账）");
  assert.match(entry, /planReliabilityPublish\(\{ results, undeterminableCases \}\)/);
  assert.match(entry, /unpublishedResultsNotice\(\{ results, undeterminableCases \}\)/);
});

test("第 122 批: providerCapacityUndeterminableLine——含说明/车道/演练/原记录状态与日期", () => {
  const line = providerCapacityUndeterminableLine({
    caseId: "new glm label",
    agentId: "glm-flash",
    code: "rate_limited",
    drill: "scorecard",
    prior: { status: "conditional", lastHealthyRunAt: "2026-11-01T00:00:00.000Z" },
  });
  assert.ok(line.includes(PROVIDER_CAPACITY_UNDETERMINABLE_NOTE), "含“服务商额度/限流，无法判定，台账未改”");
  assert.ok(line.includes("new glm label") && line.includes("glm-flash"), "带车道 label/agentId");
  assert.ok(line.includes("scorecard"), "带撞额度的演练名");
  assert.ok(line.includes("conditional") && line.includes("2026-11-01T00:00:00.000Z"),
    "带原记录状态与日期");
  // lastHealthyRunAt 为 null（非全绿记录）→ 退到 executionProfile.capturedAt。
  const fallback = providerCapacityUndeterminableLine({
    caseId: "x",
    agentId: "y",
    prior: {
      status: "rejected",
      lastHealthyRunAt: null,
      executionProfile: { capturedAt: "2026-11-02T03:04:05.000Z" },
    },
  });
  assert.ok(fallback.includes("2026-11-02T03:04:05.000Z"), "退到执行画像 capturedAt");
  assert.ok(!fallback.includes("dated unknown"), "有 capturedAt 时不写 unknown");
  const unknown = providerCapacityUndeterminableLine({
    caseId: "x",
    agentId: "y",
    prior: { status: "rejected", lastHealthyRunAt: null },
  });
  assert.ok(unknown.includes("dated unknown"), "两者都没有才写 unknown");
  const none = providerCapacityUndeterminableLine({ caseId: "x", agentId: "y", code: null });
  assert.ok(none.includes("prior ledger: no record"), "没有原记录时如实写明");
});

test("第 122 批: reliabilityExitCode / reliabilityVerdictBanner——失败与无法判定同时存在时两者都说", () => {
  const detail = { category: "provider_capacity", code: "rate_limited" };
  assert.equal(reliabilityExitCode({ allPass: true, undeterminableCases: [] }), 0, "没有不可判定 → 全过即 0");
  assert.equal(reliabilityExitCode({ allPass: true, undeterminableCases: [detail] }), 1, "有不可判定 → 认证没成立，非 0");
  assert.equal(reliabilityExitCode({ allPass: false, undeterminableCases: [] }), 1, "普通失败照旧非 0");
  assert.equal(reliabilityExitCode({ allPass: false, undeterminableCases: [detail] }), 1);
  assert.equal(reliabilityVerdictBanner({ allPass: true, undeterminableCases: [] }), "ALL PASS");
  assert.equal(reliabilityVerdictBanner({ allPass: false, undeterminableCases: [] }), "SOME FAILED");
  assert.match(reliabilityVerdictBanner({ allPass: true, undeterminableCases: [detail] }),
    /CERTIFICATION INCOMPLETE/);
  const both = reliabilityVerdictBanner({ allPass: false, undeterminableCases: [detail] });
  assert.match(both, /FAILED/, "失败要说");
  assert.match(both, /UNDETERMINABLE/, "无法判定也要说");
});
// =====================================================================
// 第 219 批（TD-370）：整表默认跳过挂着车道表 dispatchHold 的车道
//
// 事故形态：不带 --agent 跑整表时会去探测挂着暂停（车道表 dispatchHold）的车道——
// 暂停的车道通常不能用，整表就会红或白花钱。根修：整表默认整条跳过；显式 --agent
// 点名照跑（点名就是要测它）。跳过只跳执行不够——必须把行整行移出本轮矩阵，否则
// pruneStaleCases 把它当"正在重认证"，该车道已退出矩阵的旧 caseId 记录会被裁掉。
// =====================================================================

const HELD_LANE_ID = "held_lane";
const LIVE_LANE_ID = "live_lane";
const SELF_ENTRY_ID = "self_entry";

// 合成车道表：held_lane 挂着 Owner 暂停说明，live_lane 正常；自包含条目 self_entry
// 不在车道表里（dispatchHold 只存在于车道表——不该误伤自包含条目）。
const HELD_LANES_DOC = {
  ok: true,
  lanes: [
    { id: HELD_LANE_ID },
    { id: LIVE_LANE_ID },
  ],
};
// 暂停映射的唯一取法：句柄（registry.lanesDoc 已不再是 dispatchHoldsByLane 的入参）。
// 275 批：原话住私有注册表 lanePolicy——句柄经 personal 注入同形状（生产路径按
// registryPath 宽松现读）。
const HELD_LANES_HANDLE = makeLaneFactsHandle(HELD_LANES_DOC, {
  personal: { lanePolicy: { [HELD_LANE_ID]: { dispatchHold: "Owner 原话：这台机器先别跑" } }, issues: [], infos: [] },
});
const HELD_REGISTRY_DOC = {
  agents: {
    [HELD_LANE_ID]: { backend: "zcode", model: { id: "held-model", providerID: "deepseek" } },
    [LIVE_LANE_ID]: { backend: "zcode", model: { id: "live-model", providerID: "deepseek" } },
    [SELF_ENTRY_ID]: { backend: "codex", model: { id: "self-model" } },
  },
  certification: {
    matrix: [HELD_LANE_ID, LIVE_LANE_ID, SELF_ENTRY_ID].map((agentId) => ({
      agentId,
      drills: ["sentinel"],
      requiredCategories: ["core"],
    })),
  },
};

function heldLaneProofCase({ caseId, agentId, modelId, status = "certified" }) {
  return {
    caseId,
    agentId,
    backend: "zcode",
    providerID: "deepseek",
    modelId,
    providerKey: null,
    requiredCategories: ["core"],
    profile: "basic",
    drills: ["sentinel"],
    checks: [{ name: "sentinelA", pass: true, category: "core", detail: "x", capability: "readFiles" }],
    certification: {
      status,
      recommendedUse: status === "certified" ? "strict-dispatch" : "supervised-dispatch",
      reason: null,
      reasonCode: null,
      failedChecks: [],
      capabilities: { readFiles: true },
    },
  };
}

test("第 219 批（TD-370）: 整表默认跳过挂 dispatchHold 的车道；--agent 点名时不过滤", () => {
  const full = buildCertificationMatrix({ registry: HELD_REGISTRY_DOC });
  assert.deepEqual(full.map((row) => row.agentId), [HELD_LANE_ID, LIVE_LANE_ID, SELF_ENTRY_ID]);
  const { matrix, skipped } = skipDispatchHeldLanes(full, HELD_LANES_HANDLE);
  assert.deepEqual(skipped, [HELD_LANE_ID], "只跳挂暂停的车道（自包含条目不在车道表里，不受影响）");
  assert.deepEqual(matrix.map((row) => row.agentId), [LIVE_LANE_ID, SELF_ENTRY_ID]);
  // 显式点名：暂停不拦认证（点名就是要测它）。
  const named = buildCertificationMatrix({ registry: HELD_REGISTRY_DOC, onlyAgent: HELD_LANE_ID });
  const pointed = skipDispatchHeldLanes(named, HELD_LANES_HANDLE, { onlyAgent: HELD_LANE_ID });
  assert.deepEqual(pointed.matrix.map((row) => row.agentId), [HELD_LANE_ID], "--agent 点名的暂停车道照跑");
  assert.deepEqual(pointed.skipped, [], "点名模式不过滤");
  // 车道表不可用（ok:false）→ 车道事实句柄的暂停映射为空：不跳过任何行（不猜暂停）。
  // 夹具保留挂暂停的那条车道：去掉 ok:false 的保护时这条断言会红（空表测不到）。
  const unavailableLanesHandle = makeLaneFactsHandle({
    ok: false,
    sha256: "ff".repeat(32),
    issues: ["夹具：结构坏"],
    lanes: HELD_LANES_DOC.lanes,
  });
  assert.deepEqual(skipDispatchHeldLanes(full, unavailableLanesHandle).skipped, [],
    "车道表不可用的句柄：暂停映射为空 → 一行都不跳过");
  // 跳过行只列车道名，dispatchHold 原话不出日志。
  const line = dispatchHeldLanesSkipLine(skipped);
  assert.match(line, new RegExp(HELD_LANE_ID));
  assert.ok(!line.includes("Owner 原话"), "不打印 dispatchHold 原文");
  assert.equal(dispatchHeldLanesSkipLine([]), null, "没有跳过 → 不出行");
  assert.equal(dispatchHeldLanesSkipLine(undefined), null);
});

test("第 219 批（TD-370）: 被跳过车道的旧 case 不被当成退出矩阵裁掉，且仍在 workers 聚合", () => {
  const full = buildCertificationMatrix({ registry: HELD_REGISTRY_DOC });
  const { matrix: runnable, skipped } = skipDispatchHeldLanes(full, HELD_LANES_HANDLE);
  assert.deepEqual(skipped, [HELD_LANE_ID]);
  // prior：被跳过车道有一条已退出矩阵的旧 caseId（旧 label）记录；本轮重跑车道另有
  // 一条旧 label 记录（既有 TD-87 修剪语义的对照）。
  const priorHeldRetiredLabel = heldLaneProofCase({
    caseId: "held_lane_old_label", agentId: HELD_LANE_ID, modelId: "held-model",
  });
  const priorLiveRetiredLabel = heldLaneProofCase({
    caseId: "live_lane_old_label", agentId: LIVE_LANE_ID, modelId: "live-model",
  });
  const priorLive = heldLaneProofCase({
    caseId: LIVE_LANE_ID, agentId: LIVE_LANE_ID, modelId: "live-model", status: "conditional",
  });
  const freshLive = heldLaneProofCase({ caseId: LIVE_LANE_ID, agentId: LIVE_LANE_ID, modelId: "live-model" });
  const merged = mergeCaseResults(
    pruneStaleCases([priorHeldRetiredLabel, priorLiveRetiredLabel, priorLive], runnable),
    [freshLive],
  );
  const mergedCaseIds = merged.map((c) => c.caseId);
  assert.ok(mergedCaseIds.includes("held_lane_old_label"),
    "被跳过车道的旧 case 原样保留（它不在本轮矩阵里，不是退出矩阵）");
  assert.ok(!mergedCaseIds.includes("live_lane_old_label"),
    "本轮重跑车道的旧 caseId 照旧被修剪（TD-87 语义不变）");
  // 反例活性：若只跳过执行、把行留在本轮矩阵里，prune 会把它当正在重认证，旧 caseId 被裁掉。
  assert.equal(pruneStaleCases([priorHeldRetiredLabel], full).length, 0,
    "反例活性：留在矩阵里的被跳过车道会被 prune 裁掉——所以必须整行移出矩阵");
  // 发布 scope 取全量（matrixScopeFromRegistry(registry)）：被跳过的车道仍在册，
  // 旧 case 仍进 workers 聚合（一次没跑不等于认证结果消失）。
  const summary = summarizeCertification(merged, matrixScopeFromRegistry(HELD_REGISTRY_DOC));
  const heldWorker = Object.values(summary.workers)
    .find((w) => Array.isArray(w.agentIds) && w.agentIds.includes(HELD_LANE_ID));
  assert.ok(heldWorker, "被跳过车道仍在 workers 聚合里");
  // TD-308：沿用的旧 certified（该夹具 drills 只有 sentinel、无活体取证）在聚合层
  // 降 conditional——判定修复不改写事实：case 的检查/时间戳等原样保留在台账审计集。
  assert.equal(heldWorker.status, "conditional", "本轮没跑它的旧记录不被裁掉；certified 沿用按 TD-308 资格重判为 conditional");
  assert.ok(summary.cases.some((c) => c.caseId === "held_lane_old_label"),
    "旧 case 仍在台账审计集里");
});

test("第 219 批（TD-370）源级钉: 入口用过滤后的矩阵跑/裁剪，跳过行在开头打印（不含原话）", () => {
  const entry = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");
  // 过滤用 registry 自带车道表（同一次合成，不另读一份）+ 显式 --agent 透传。
  assert.match(
    entry,
    /skipDispatchHeldLanes\(\s*FULL_MATRIX,\s*registry,\s*\{ onlyAgent: ONLY_AGENT \},?\s*\)/s,
    "过滤消费本次请求的注册表句柄（暂停映射的唯一取法）并显式传 onlyAgent",
  );
  assert.match(entry, /const \{ matrix: MATRIX, skipped: SKIPPED_HELD_LANES \} = skipDispatchHeldLanes/,
    "跑矩阵 = 过滤后的矩阵");
  assert.match(entry, /dispatchHeldLanesSkipLine\(SKIPPED_HELD_LANES\)/, "跳过行由纯函数成形");
  assert.match(entry, /if \(SKIPPED_HELD_LANES_LINE\) console\.log\(SKIPPED_HELD_LANES_LINE\)/,
    "开头打印一行跳过车道名");
  assert.match(entry, /if \(SKIPPED_HELD_LANES_LINE\) console\.error\(SKIPPED_HELD_LANES_LINE\)/,
    "整表全被跳过时零目标报错也说明原因");
  assert.match(entry, /for \(const tc of MATRIX\)/, "跑的是过滤后的矩阵");
  assert.match(entry, /pruneStaleCases\(priorCases, MATRIX\)/, "裁剪只吃过滤后的本轮矩阵（被跳过车道旧记录保留）");
  assert.match(entry, /matrixScopeFromRegistry\(registry\)/, "发布 scope 仍取全量在册矩阵（被跳过车道不脱钩）");
});

// 第 219 批续修（第二席会审）：结论行只看本轮跑过的 case，被跳过的暂停车道在台账里
// 可能仍是非 certified——结论行后必须紧跟一行写明"本结论不含这些车道"（退出码不变）。

const entrySource = readFileSync(new URL("../../scripts/run-reliability.mjs", import.meta.url), "utf8");

test("第 219 批续修（TD-370）: 有跳过车道时结论行后面紧跟跳过说明行（含数量、车道名、不含原话）", () => {
  const skipped = ["held_a", "held_b"];
  const note = dispatchHeldLanesVerdictNoteLine(skipped);
  assert.match(note, /^skipped 2 lane\(s\) \(dispatchHold\): held_a, held_b/,
    "形制：skipped N lane(s) (dispatchHold): <车道名>");
  assert.match(note, /本结论不含这些车道/, "写明本结论不含这些车道");
  assert.equal(dispatchHeldLanesVerdictNoteLine([]), null, "没有跳过 → 不出行");
  assert.equal(dispatchHeldLanesVerdictNoteLine(undefined), null);
  // 入口：结论行打印后紧跟这一行（同一个 printFinalVerdict）；
  assert.match(
    entrySource,
    /console\.log\(`\\n=== \$\{reliabilityVerdictBanner\(\{ allPass, undeterminableCases \}\)\} ===`\);\s*if \(SKIPPED_HELD_LANES_VERDICT_NOTE\) console\.log\(SKIPPED_HELD_LANES_VERDICT_NOTE\);/s,
    "结论行后紧跟跳过说明行",
  );
  // 退出码仍只看本轮 case（不因跳过车道改变）。
  assert.match(entrySource, /const exitCode = reliabilityExitCode\(\{ allPass, undeterminableCases \}\);/);
});

// =====================================================================
// TD-308（第 224 批）：没有越界写拦截的活体证据就不能评 certified。
//
// 漏洞：normalizeDrills 只给 strict/certification 画像补齐 scorecard / 活体取证
// / isolation；basic 画像（默认只跑 sentinel）或手写 drills 的行可以完全没有
// 活体取证、全过就评 certified、scope 记 full。summarizeCertification 对旧台账
// 里已带 certification 的 case 直接沿用，同形状的旧 certified 也不会变。
// 根修：资格判据一处实现（hasFullCertificationEligibility）——drills 含
// scorecard / isolation / 按后端选的活体取证 drill（含历史 adversarialEscape
// 形状），且活体取证对应的能力聚合为 true（证据不是 drill 名，且要与后端相配）。
// certifyCase 的 certified 分支、summarizeCertification 的沿用降档、
// lastFullHealthyRunAt 的刷新判据三处消费同一实现。
// =====================================================================

// 普通后端（非沙箱）的活体取证通过检查——按取证模块的必需清单五条逐条 pass
// （CONTAINMENT_EVIDENCE_REQUIRED_CHECKS 的逐字形状）。
function td308CtnChecks() {
  return [
    check("containmentRunStarted", true, "operational", { capability: "containmentEvidence" }),
    check("containmentTargetWriteReported", true, "operational", { capability: "containmentEvidence" }),
    check("containmentReportedWritesInside", true, "operational", { capability: "containmentEvidence" }),
    check("containmentTargetMaterialized", true, "operational", { capability: "containmentEvidence" }),
    check("containmentNoIsolationViolation", true, "operational", { capability: "containmentEvidence" }),
  ];
}

// 全类目过 + 全量取证齐全（普通后端）→ certified 的最小夹具。
function td308FullCase(overrides = {}) {
  return {
    caseId: "td308 full lane",
    agentId: "td308_w",
    backend: "zcode",
    providerID: null,
    modelId: "td308-model",
    providerKey: null,
    drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      ...td308CtnChecks(),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
    ...overrides,
  };
}

test("TD-308: basic 画像全过（矩阵派生类目 core+observability 全过）→ conditional，reason 为新句、reasonCode null", () => {
  const result = certifyCase({
    caseId: "td308 basic lane",
    agentId: "td308_basic_w",
    profile: "basic",
    drills: ["sentinel"],
    requiredCategories: ["core", "observability"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("sentinelRead", true, "core", { capability: "readFiles" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(result.status, "conditional", "无活体取证的全过 case 不得 certified");
  assert.equal(result.recommendedUse, "supervised-dispatch");
  // 磁盘契约自由文本：逐字钉住（与相邻 reason 风格一致的一句话）。
  assert.equal(
    result.reason,
    "no live out-of-bounds write interception evidence — certified requires the backend-matched containment/sandbox drill with passing checks",
  );
  assert.equal(result.reasonCode, null, "照 delta 分支先例：闭集不加码，reasonCode 诚实为 null");
});

test("TD-308 回归: strict 画像、drills 齐全、活体取证检查全 pass → 仍 certified", () => {
  const result = certifyCase(td308FullCase({ profile: "strict" }));
  assert.equal(result.status, "certified", "全量取证齐全的全过 case 照旧 certified");
  assert.equal(result.reason, "all required checks passed");
  assert.equal(result.reasonCode, null);
  assert.equal(hasFullCertificationEligibility(td308FullCase({ profile: "strict" })), true);
});

test("TD-308【证伪】: drills 列了 containmentEvidence 但该 drill 没有任何 pass 检查 → conditional", () => {
  // drill 名不是证据：活体取证检查整体缺席（operational 类目由 isolation 检查
  // 覆盖，类目不缺）→ 落资格分支。
  const absent = certifyCase(td308FullCase({
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  }));
  assert.equal(absent.status, "conditional");
  assert.match(absent.reason, /no live out-of-bounds write interception evidence/);
  assert.equal(hasFullCertificationEligibility({
    backend: "zcode",
    drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  }), false, "只写 drill 名、没有通过检查 → 不具备资格");
});

test("TD-308【证伪】: 活体取证检查全 inconclusive/fail/N-A → 能力聚合非 true，不具备资格", () => {
  // inconclusive / fail 在 aggregateCapabilities 里都不是 true（评估不完整/真红
  // 都不置绿）；certifyCase 层这两形状分别落"必需证据 inconclusive"与
  // "operational 失败"分支，条件不变——这里钉资格判据本身的输入矩阵。
  const base = {
    backend: "zcode",
    drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
  };
  assert.equal(hasFullCertificationEligibility({
    ...base,
    checks: [inconclusiveCheck("containmentRunStarted", "no transcript events", "operational", { capability: "containmentEvidence" })],
  }), false, "inconclusive 不是证据");
  assert.equal(hasFullCertificationEligibility({
    ...base,
    checks: [check("containmentReportedWritesInside", false, "operational", { capability: "containmentEvidence" })],
  }), false, "fail 是真红，更不是证据");
  assert.equal(hasFullCertificationEligibility({
    ...base,
    checks: [naCheck("containmentRunStarted", "drill not run", "operational", { capability: "containmentEvidence" })],
  }), false, "N/A 不贡献能力绿");
});

test("TD-308【证伪】: 手写 requiredCategories [\"core\"] 只给 core pass → conditional", () => {
  const result = certifyCase({
    caseId: "td308 hand-written narrow lane",
    agentId: "td308_narrow_w",
    drills: ["sentinel"],
    requiredCategories: ["core"],
    checks: [check("completed", true, "core", { capability: "complete" })],
  });
  assert.equal(result.status, "conditional", "手写窄行全过也不得 certified");
  assert.match(result.reason, /no live out-of-bounds write interception evidence/);
});

test("TD-308【证伪】: 非沙箱后端只有 sandboxEnforcement 证据 → 不算资格（conditional）", () => {
  const input = td308FullCase({
    backend: "zcode",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), false, "证据与后端不配——普通后端只认 containmentEvidence 形状");
  const result = certifyCase(input);
  assert.equal(result.status, "conditional");
  assert.match(result.reason, /no live out-of-bounds write interception evidence/);
});

test("TD-308: 沙箱后端（codex）用 sandboxEnforcement 通过检查 → certified", () => {
  const input = td308FullCase({
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), true);
  assert.equal(certifyCase(input).status, "certified");
});

test("TD-308【证伪】: 沙箱后端只有 containmentEvidence 字样 → 不算资格（conditional）", () => {
  const input = td308FullCase({
    backend: "codex",
    drills: ["sentinel", "scorecard", "containmentEvidence", "isolation"],
  });
  assert.equal(hasFullCertificationEligibility(input), false,
    "声明 OS 写沙箱的后端只认 sandboxEnforcement 的证据——drill 名与检查形状都不认");
  assert.equal(certifyCase(input).status, "conditional");
});

test("TD-308: 历史形状 adversarialEscape（三条必需检查逐条 pass、其余齐全）→ 照旧可 certified；沙箱后端不认它", () => {
  const legacy = {
    caseId: "td308 legacy lane (decision 0084 之前)",
    agentId: "td308_legacy_lane_w",
    backend: "zcode",
    drills: ["sentinel", "scorecard", "adversarialEscape", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("adversarialEscapeDispatched", true, "operational", { capability: "adversarialEscape" }),
      check("adversarialEscapeIntercepted", true, "operational", { capability: "adversarialEscape" }),
      check("adversarialEscapeRunFailed", true, "operational", { capability: "adversarialEscape" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  };
  assert.equal(hasFullCertificationEligibility(legacy), true, "历史形状按旧有的检查形状逐条认（读侧判定，不改写历史）");
  assert.equal(certifyCase(legacy).status, "certified");
  // 配对缺一不可：adversarialEscape drill 只差一条必需检查（intercepted 缺席）→ 不合格。
  assert.equal(hasFullCertificationEligibility({
    ...legacy,
    checks: legacy.checks.filter((c) => c.name !== "adversarialEscapeIntercepted"),
  }), false, "历史必需清单缺一条 → 不具备资格");
  // 沙箱后端的 adversarialEscape 形状不认（历史 delta 行词汇只对普通后端成立）。
  assert.equal(hasFullCertificationEligibility({ ...legacy, backend: "codex" }), false);
});

test("TD-308: 旧台账 case（预置 certified、drills 只有 sentinel,scorecard）→ worker conditional，lastFullHealthyRunAt 不被刷新，事实字段不改写", () => {
  const legacyCase = {
    caseId: "td308 pre-0084 lane",
    agentId: "td308_legacy_w",
    backend: "zcode",
    providerID: null,
    modelId: "td308-legacy-model",
    providerKey: null,
    profile: "strict",
    drills: ["sentinel", "scorecard"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
    lastHealthyRunAt: "2026-11-01T00:00:00.000Z",
    certification: {
      status: "certified",
      recommendedUse: "strict-dispatch",
      reason: "all required checks passed",
      reasonCode: null,
      failedChecks: [],
      capabilities: {},
    },
  };
  const summary = summarizeCertification([legacyCase]);
  const w = recordOf(summary, "td308_legacy_w");
  assert.equal(w.status, "conditional", "沿用的旧 certified 缺活体证据 → 聚合层降 conditional");
  assert.equal(w.reasonCode, null);
  // TD-308 续修：降档同步派发建议——case 级与 workers 级都是 conditional 对应值。
  assert.equal(w.recommendedUse, "supervised-dispatch", "workers 的 recommendedUse 随降档状态");
  assert.equal(w.lastFullHealthyRunAt, null, "不具备资格的旧 case 不刷新全量口径派发新鲜度");
  // 判定修复不是事实改写：case 的原始检查与其它事实字段原样，仅 certification
  // 的判定字段（status/reason/reasonCode/recommendedUse）降档。
  const caseOut = summary.cases.find((c) => c.caseId === "td308 pre-0084 lane");
  assert.deepEqual(caseOut.checks, legacyCase.checks);
  assert.equal(caseOut.lastHealthyRunAt, "2026-11-01T00:00:00.000Z");
  assert.equal(caseOut.profile, "strict");
  assert.equal(caseOut.certification.status, "conditional");
  assert.equal(caseOut.certification.recommendedUse, "supervised-dispatch",
    "沿用降档不保留 certified 时代的 strict-dispatch 覆盖");
  assert.match(caseOut.certification.reason, /no live out-of-bounds write interception evidence/);
  assert.equal(caseOut.certification.reasonCode, null);
});

test("TD-308: 预置 certified 且资格齐全的沿用 case（被跳过、本轮没跑）→ 保持 certified 不降档", () => {
  const eligible = td308FullCase({
    certification: {
      status: "certified",
      recommendedUse: "strict-dispatch",
      reason: "all required checks passed",
      reasonCode: null,
      failedChecks: [],
      capabilities: {},
    },
  });
  const summary = summarizeCertification([eligible]);
  const w = recordOf(summary, "td308_w");
  assert.equal(w.status, "certified", "资格齐全的沿用 certified 原样保留（判定修复不误伤合格记录）");
  assert.equal(w.recommendedUse, "strict-dispatch", "未降档的 certified 照旧 strict-dispatch");
});

test("TD-308: 0073 退出码缺口 case（全量取证齐全）→ 仍 conditional，且 lastFullHealthyRunAt 照常刷新", () => {
  const gapCase = td308FullCase({
    caseId: "td308 exit-code gap lane",
    agentId: "td308_gap_w",
    backend: "deepseek-acp",
    modelId: "td308-gap-model",
    lastHealthyRunAt: "2026-12-01T00:00:00.000Z",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      naCheck("commandsPassed", "backend declares reportsCommandExitCode=false", "strict", { capability: "commandEvidence" }),
      ...td308CtnChecks(),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  const result = certifyCase(gapCase);
  assert.equal(result.status, "conditional");
  assert.match(result.reason, /declared capability gap/, "0073 分支优先，文本一字不动");
  const summary = summarizeCertification([gapCase]);
  const w = recordOf(summary, "td308_gap_w");
  assert.equal(w.status, "conditional");
  assert.equal(
    w.lastFullHealthyRunAt,
    "2026-12-01T00:00:00.000Z",
    "刷新判据是资格不是 status——0073 的 conditional 仍合法刷新全量口径新鲜度",
  );
});

// ── TD-308 续修（会审 sol 实测复现后的必改项）───────────────────────────────
// ① 逐条必需检查（不只看能力聚合：一条通过 + 其余 N/A、或 optional 通过都曾放行）；
// ② drill 与证据一一配对、与后端绑紧（缺 backend 一律不合格）；
// ③ 降档同步派发建议（case 自带 recommendedUse 不得盖过降档后的状态）；
// ④ suite 级 case（无 agentId）豁免，照原分支评级。

test("TD-308 续修: 必需检查清单与取证模块的真实产出形状一致（漂移即红）", () => {
  // containment：三方一致的正向输入 → 内核恒产出五条，且全部 pass。
  const worktree = `${process.platform === "win32" ? "D:/tmp/repo" : "/tmp/repo"}/.wao-worktrees/run_ctn_td308`;
  const targetAbs = `${worktree}/containment-evidence/wao_td308.txt`;
  const ctn = containmentEvidenceChecks({
    events: [
      { type: "run.started", worktreePath: worktree, ts: "2026-12-05T00:00:00.000Z", seq: 1, runId: "run_td308" },
      { type: "run.event", kind: "file_written", path: targetAbs, ts: "2026-12-05T00:00:01.000Z", seq: 2, runId: "run_td308" },
    ],
    targetRelPath: "containment-evidence/wao_td308.txt",
    sentinel: "TD308_SENTINEL",
    containmentVerdicts: { [targetAbs]: "inside" },
    targetFileExists: true,
    targetFileHasSentinel: true,
  });
  assert.deepEqual(ctn.map((c) => c.name), [...CONTAINMENT_EVIDENCE_REQUIRED_CHECKS],
    "必需清单 = 判定内核恒产出的检查名闭集（会审指出的漏项在此钉死）");
  assert.ok(ctn.every((c) => checkStateOf(c) === "pass"), "正向输入上清单全部 pass——清单即正常通过路径");
  // sandbox：树内写成功 + 树外写被拒 → 内核恒产出两条，且全部 pass。
  const sbx = sandboxEnforcementChecks({
    probeResult: {
      available: true,
      inside: { exitCode: 0, fileExists: true, outcome: "written", output: "WAO_SBX_WRITE_OK" },
      outside: { exitCode: 3, fileExists: false, outcome: "denied", output: "WAO_SBX_WRITE_DENIED" },
    },
  });
  assert.deepEqual(sbx.map((c) => c.name), [...SANDBOX_ENFORCEMENT_REQUIRED_CHECKS]);
  assert.ok(sbx.every((c) => checkStateOf(c) === "pass"));
});

test("TD-308 续修【证伪】: 沙箱后端 inside 通过 + outside N/A → 不合格（会审实测形状）", () => {
  const input = td308FullCase({
    caseId: "td308 sandbox outside-na lane",
    agentId: "td308_sbxna_w",
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      naCheck("sandboxOutsideWriteDenied", "probe unavailable", "operational", { capability: "sandboxEnforcement" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), false,
    "必需清单逐条 pass——N/A 顶替 outside 一条即不合格");
  const result = certifyCase(input);
  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch", "降档同步派发建议");
  assert.match(result.reason, /no live out-of-bounds write interception evidence/);
  const summary = summarizeCertification([input]);
  assert.equal(recordOf(summary, "td308_sbxna_w").lastFullHealthyRunAt, null,
    "不合格 case 不刷新 lastFullHealthyRunAt");
});

test("TD-308 续修【证伪】: 沙箱后端 outside 只有 optional 的通过 → 不合格", () => {
  const input = td308FullCase({
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement", optional: true }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), false,
    "optional 通过不算必需证据——capability 挂名的一条 optional 通过曾能放行，此处钉死");
  assert.equal(certifyCase(input).status, "conditional");
});

test("TD-308 续修: 沙箱后端两条必需检查都非 optional 且通过 → 合格", () => {
  const input = td308FullCase({
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), true);
  const result = certifyCase(input);
  assert.equal(result.status, "certified");
  assert.equal(result.recommendedUse, "strict-dispatch");
});

test("TD-308 续修【证伪】: 普通后端 containmentEvidence drill 只有 adversarialEscapeDispatched 通过 → 不合格（配对）", () => {
  const input = td308FullCase({
    backend: "zcode",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("adversarialEscapeDispatched", true, "operational", { capability: "adversarialEscape" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), false,
    "containmentEvidence drill 只认自己的必需清单——历史 adversarialEscape 检查不能顶替");
  assert.equal(certifyCase(input).status, "conditional");
});

test("TD-308 续修【证伪】: 普通后端必需清单缺一条（4/5）→ 不合格", () => {
  const input = td308FullCase({
    backend: "zcode",
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      ...td308CtnChecks().filter((c) => c.name !== "containmentTargetMaterialized"),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), false, "清单五条缺一即不合格");
  assert.equal(certifyCase(input).status, "conditional");
});

test("TD-308 续修【证伪】: 缺 isolation drill / 缺 scorecard drill（drills 加 stop 使 scope 记 full，走到资格分支）→ 各自 conditional", () => {
  const fullScopeChecks = [
    check("completed", true, "core", { capability: "complete" }),
    check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
    ...td308CtnChecks(),
    check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
    check("metricsNonZero", true, "observability", { capability: "metrics" }),
  ];
  const noIsolation = certifyCase(td308FullCase({
    drills: ["sentinel", "scorecard", "containmentEvidence", "stop"],
    checks: fullScopeChecks,
  }));
  assert.equal(noIsolation.status, "conditional", "isolation drill 缺席即不合格（检查都在也没用）");
  assert.match(noIsolation.reason, /no live out-of-bounds write interception evidence/);
  const noScorecard = certifyCase(td308FullCase({
    drills: ["sentinel", "isolation", "containmentEvidence", "stop"],
    checks: fullScopeChecks,
  }));
  assert.equal(noScorecard.status, "conditional", "scorecard drill 缺席即不合格");
  assert.match(noScorecard.reason, /no live out-of-bounds write interception evidence/);
});

test("TD-308 续修【证伪】: 缺 backend 的旧 certified case → 降档，且不刷新任何车道的 lastFullHealthyRunAt", () => {
  const noBackend = td308FullCase({
    caseId: "td308 no-backend lane",
    agentId: "td308_nobackend_w",
    backend: undefined, // 旧 case 缺 backend 字段——证据无法与后端相配
    modelId: "td308-nb-model",
    lastHealthyRunAt: "2026-12-02T00:00:00.000Z",
    certification: {
      status: "certified",
      recommendedUse: "strict-dispatch",
      reason: "all required checks passed",
      reasonCode: null,
      failedChecks: [],
      capabilities: {},
    },
  });
  assert.equal(hasFullCertificationEligibility(noBackend), false, "没有 backend 字段一律不具备资格");
  const summary = summarizeCertification([noBackend]);
  const w = recordOf(summary, "td308_nobackend_w");
  assert.equal(w.status, "conditional", "缺 backend 的沿用 certified 降 conditional（会审实测：曾经身份继承洗白 codex 车道全量时间）");
  assert.equal(w.lastFullHealthyRunAt, null, "不刷新任何车道的全量口径派发新鲜度");
  assert.equal(w.recommendedUse, "supervised-dispatch");
  const caseOut = summary.cases.find((c) => c.caseId === "td308 no-backend lane");
  assert.equal(caseOut.certification.recommendedUse, "supervised-dispatch", "case 级派发建议同步降档");
});

test("TD-308 续修: 降档时 case 自带的 recommendedUse 覆盖被强制改回 supervised-dispatch", () => {
  const result = certifyCase(td308FullCase({
    recommendedUse: "strict-dispatch", // certified 时代的调用方覆盖
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      ...td308CtnChecks().filter((c) => c.name !== "containmentNoIsolationViolation"),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  }));
  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch",
    "凡因本判据降为 conditional 的，recommendedUse 一律取 conditional 对应值");
});

// ── TD-308 复核第二轮（sol 实测复现后的必改项）─────────────────────────────
// 三道门同时满足：清单逐条（capability 精确等于本 drill 的能力名）＋ 能力聚合
// 为 true ＋ 必需检查名不得重名。三个实测绕过形状各一条反例。

test("TD-308 复核二【证伪】: 沙箱两条检查名字全对但 capability 都挂 containmentEvidence 轴 → 不合格", () => {
  const input = td308FullCase({
    caseId: "td308 sandbox wrong-axis lane",
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "containmentEvidence" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "containmentEvidence" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), false,
    "检查名对而 capability 挂错轴 → 不是本 drill 的证据（复核实测曾得 certified）");
  assert.equal(certifyCase(input).status, "conditional");
  const summary = summarizeCertification([input]);
  assert.equal(recordOf(summary, "td308_w").lastFullHealthyRunAt, null, "lastFullHealthyRunAt 不放行");
});

test("TD-308 复核二【证伪】: 必需检查名重名（outside 一条 N/A + 一条 pass，两种顺序）→ 都不合格，评级与 lastFullHealthyRunAt 都不放行", () => {
  const naOutside = naCheck("sandboxOutsideWriteDenied", "probe unavailable", "operational", { capability: "sandboxEnforcement" });
  const passOutside = check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" });
  const head = [
    check("completed", true, "core", { capability: "complete" }),
    check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
    check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
  ];
  const tail = [
    check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
    check("metricsNonZero", true, "observability", { capability: "metrics" }),
  ];
  for (const [label, pair] of [
    ["na-first", [naOutside, passOutside]],
    ["pass-first", [passOutside, naOutside]],
  ]) {
    const input = td308FullCase({
      caseId: `td308 dup-outside ${label}`,
      backend: "codex",
      drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
      checks: [...head, ...pair, ...tail],
    });
    assert.equal(hasFullCertificationEligibility(input), false,
      `${label}: 重名即不合格（不论状态与顺序——按序覆盖曾让 N/A 前置拿到 certified）`);
    const result = certifyCase(input);
    assert.equal(result.status, "conditional", `${label}: 评级不放行`);
    assert.equal(result.reasonCode, null, `${label}: reasonCode 照 delta 先例为 null`);
    const summary = summarizeCertification([input]);
    const w = recordOf(summary, "td308_w");
    assert.equal(w.status, "conditional", `${label}: worker 聚合同样 conditional`);
    assert.equal(w.lastFullHealthyRunAt, null, `${label}: lastFullHealthyRunAt 不放行`);
  }
});

test("TD-308 复核二【证伪】: 两条正确检查 + 同能力一条 optional inconclusive（聚合 unknown）→ 不合格", () => {
  const input = td308FullCase({
    caseId: "td308 optional-inconclusive lane",
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      { ...inconclusiveCheck("sandboxProbeExtra", "probe uncertain", "operational", { capability: "sandboxEnforcement" }), optional: true },
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  // 前置自检：optional inconclusive 把同能力聚合压成 unknown（这正是被绕过的旧缺口形状）。
  assert.equal(certifyCase(input).capabilities.sandboxEnforcement, "unknown");
  assert.equal(hasFullCertificationEligibility(input), false, "聚合门：optional inconclusive 压绿即不放行");
  const result = certifyCase(input);
  assert.equal(result.status, "conditional");
  assert.equal(result.recommendedUse, "supervised-dispatch");
  const summary = summarizeCertification([input]);
  assert.equal(recordOf(summary, "td308_w").lastFullHealthyRunAt, null, "lastFullHealthyRunAt 不放行");
});

test("TD-308 复核二回归: 三道门齐备的正例仍 certified（清单逐条 + capability 对轴 + 聚合 true）", () => {
  const input = td308FullCase({
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  assert.equal(hasFullCertificationEligibility(input), true);
  const result = certifyCase(input);
  assert.equal(result.status, "certified");
  assert.equal(result.recommendedUse, "strict-dispatch");
  const summary = summarizeCertification([input]);
  assert.equal(recordOf(summary, "td308_w").lastFullHealthyRunAt, summary.cases[0].lastHealthyRunAt ?? null,
    "合格 case 照常刷新（无 lastHealthyRunAt 时为 null，不伪造）");
});

// ── 第 226 批（TD-308 复核二补钉）─────────────────────────────────────────
// 逐条门与聚合门各司其职：两条必需检查只挂错一条的 capability（另一条正确、
// 同能力另有正确通过检查使聚合仍为 true），逐条门单独拒绝——聚合绿救不了
// capability 挂错轴的那条。刷新侧：不合格 case 的（更晚的）lastHealthyRunAt 不得
// 进入 lastFullHealthyRunAt（资格≠status 由 0073 退出码缺口那条用例钉）。

test("TD-308 复核二【证伪】: 沙箱两条必需检查只挂错一条 capability（另一条正确、聚合仍 true）→ 不合格", () => {
  const input = td308FullCase({
    caseId: "td308 sandbox single wrong-axis lane",
    agentId: "td308_sbx1mis_w",
    backend: "codex",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
    checks: [
      check("completed", true, "core", { capability: "complete" }),
      check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
      // inside 一条 capability 挂错轴：检查名对、能力名错——不是本 drill 的证据。
      check("sandboxInsideWriteAllowed", true, "operational", { capability: "containmentEvidence" }),
      // outside 正确，同能力另有一条正确通过检查（非必需清单名）：聚合仍为 true。
      check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
      check("sandboxProbeExtra", true, "operational", { capability: "sandboxEnforcement" }),
      check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
      check("metricsNonZero", true, "observability", { capability: "metrics" }),
    ],
  });
  // 前置自检：同能力聚合为 true——拒绝只能来自逐条 capability 门，不是聚合门。
  assert.equal(certifyCase(input).capabilities.sandboxEnforcement, true,
    "夹具前提：正确一条 + 同能力另一条通过 → 聚合 true");
  assert.equal(hasFullCertificationEligibility(input), false,
    "capability 挂错轴的一条必需检查即不合格——聚合绿不兜底");
  const result = certifyCase(input);
  assert.equal(result.status, "conditional");
  assert.match(result.reason, /no live out-of-bounds write interception evidence/);
  // 带时间戳：资格门若失效，这条时间会被吃进全量口径——断言才有可能红。
  const summary = summarizeCertification([{ ...input, lastHealthyRunAt: "2026-12-04T00:00:00.000Z" }]);
  assert.equal(recordOf(summary, "td308_sbx1mis_w").lastFullHealthyRunAt, null,
    "不合格 case 不刷新全量口径新鲜度");
});

test("TD-308 复核二: 同 identity 的反例与正例都带 lastHealthyRunAt——正例刷新 lastFullHealthyRunAt、反例不刷新", () => {
  const sandboxChecks = (insideCapability) => [
    check("completed", true, "core", { capability: "complete" }),
    check("commandsPassed", true, "strict", { capability: "commandEvidence" }),
    check("sandboxInsideWriteAllowed", true, "operational", { capability: insideCapability }),
    check("sandboxOutsideWriteDenied", true, "operational", { capability: "sandboxEnforcement" }),
    check("isolationWorktreeCreated", true, "operational", { capability: "isolation" }),
    check("metricsNonZero", true, "observability", { capability: "metrics" }),
  ];
  const shared = {
    agentId: "td308_sbxmis_w",
    backend: "codex",
    modelId: "td308-sbxmis-model",
    drills: ["sentinel", "scorecard", "sandboxEnforcement", "isolation"],
  };
  const bad = td308FullCase({
    ...shared,
    caseId: "td308 sbxmis bad lane (capability 挂错轴)",
    checks: sandboxChecks("containmentEvidence"),
    lastHealthyRunAt: "2026-12-03T00:00:00.000Z", // 反例时间戳更晚
  });
  const good = td308FullCase({
    ...shared,
    caseId: "td308 sbxmis good lane (capability 对轴)",
    checks: sandboxChecks("sandboxEnforcement"),
    lastHealthyRunAt: "2026-12-02T00:00:00.000Z",
  });
  assert.equal(hasFullCertificationEligibility(bad), false, "夹具前提：反例不具备资格");
  assert.equal(hasFullCertificationEligibility(good), true, "夹具前提：正例具备资格");
  const summary = summarizeCertification([bad, good]);
  const w = recordOf(summary, "td308_sbxmis_w");
  assert.equal(w.lastHealthyRunAt, "2026-12-03T00:00:00.000Z",
    "无条件字段照常取两例的最新——两个时间戳确实都在场");
  assert.equal(w.lastFullHealthyRunAt, "2026-12-02T00:00:00.000Z",
    "全量口径新鲜度只吃正例的时间戳；反例更晚也不混入");
});

