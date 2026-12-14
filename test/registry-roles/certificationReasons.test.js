// test/certificationReasons.test.js
//
// TD-111: certification advisory context — 闭集 reasonCode + 新鲜度（freshness）。
//
// 四层契约：
//   1. SSOT：src/application/certificationReasons.js 拥有冻结闭集
//      CERTIFICATION_REASON_CODES 与纯映射 reasonCodeFor()。blockerReason 原文
//      绝不进码、绝不进任何输出。
//   2. 聚合：scripts/reliability/certification.mjs 在 case 级并列嵌入 reasonCode
//      （经 SSOT 映射），并在 summarizeWorkers 聚合 per-worker reasonCode +
//      lastHealthyRunAt；scripts/run-reliability.mjs 给每个 caseResult 记
//      lastHealthyRunAt（全绿 = ISO 时间；非全绿 = null）。
//   3. 投影：registryInventory 并列透出 certificationReasonCode /
//      certificationLastHealthyAt（bounded 日期字符串或 null）；旧 summary 缺字段
//      投影为 null（不伪造）；certificationFor 返回类型不变（仍为纯字符串）。
//   4. MCP：AGENT_ENTRY / LEAD_PREFLIGHT_OUTPUT 的 reasonCode enum 从同一 SSOT
//      import 派生（READ_FAILURE_REASONS 同源接线范式），无第二份手工清单。
//
// 纯测试：只 import node 内置 + src/scripts 模块 + 内存 fixture（无网络/锁/进程/
// MCP SDK client）。SSOT 模块用动态 import，使每条 RED 在模块缺失时以"自身正确
// 原因"失败，而不是整个文件在顶层 import 即崩。

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { getRegistryInventory } from "../../src/application/registryInventory.js";
import { certifyCase, summarizeCertification } from "../../scripts/reliability/certification.mjs";

const loadSsot = () => import("../../src/application/certificationReasons.js");

// 四类全过（certified）的 checks fixture。
// TD-308 续修：车道 case 的 certified 需要活体取证资格——按取证模块必需清单补
// 五条 containmentEvidence 通过检查（drills 由各 certified 断言用例显式带全；
// suite 级无 agentId 的用例不受资格判据约束，不受影响）。
function allGreenChecks() {
  return [
    { name: "completed", pass: true, category: "core" },
    { name: "commandsPassed", pass: true, category: "strict" },
    { name: "backendStopQuietVerified", pass: true, category: "operational" },
    { name: "containmentRunStarted", pass: true, category: "operational", capability: "containmentEvidence" },
    { name: "containmentTargetWriteReported", pass: true, category: "operational", capability: "containmentEvidence" },
    { name: "containmentReportedWritesInside", pass: true, category: "operational", capability: "containmentEvidence" },
    { name: "containmentTargetMaterialized", pass: true, category: "operational", capability: "containmentEvidence" },
    { name: "containmentNoIsolationViolation", pass: true, category: "operational", capability: "containmentEvidence" },
    { name: "metricsNonZero", pass: true, category: "observability" },
  ];
}

// TD-308：certified 断言用例的全量 drills（与 normalizeDrills 对 strict 的补齐口径一致）。
const TD308_FULL_DRILLS = ["sentinel", "scorecard", "containmentEvidence", "isolation"];

// 内存 registry/summary fixture（M9-0-07 注入范式，无真实文件系统）。
function fakeReadRegistry(agentId, backend, modelId) {
  return async () => ({
    listAgents: () => [{ id: agentId, backend, cwd: "/repo", model: { id: modelId } }],
  });
}

async function inventoryWithSummary(agent, workers) {
  // 0045 W4a：键空间标记随 summary 携带（车道键台账的事实扫描回退门依赖它）。
  const fakeReadFile = async () => JSON.stringify({ ledgerKeySpace: "lane-v1", workers });
  return getRegistryInventory({
    registryPath: "/r.json",
    runDir: "/runs",
    readRegistryFn: fakeReadRegistry(agent.id, agent.backend, agent.modelId),
    readFileFn: fakeReadFile,
  });
}

// =====================================================================
// RED①：SSOT 闭集 + 纯映射（五分支 → 闭集内且互异的码）
// =====================================================================

test("TD-111-R1a: CERTIFICATION_REASON_CODES 是冻结、去重的闭集（模块加载期自检）", async () => {
  const { CERTIFICATION_REASON_CODES } = await loadSsot();
  assert.ok(Array.isArray(CERTIFICATION_REASON_CODES), "SSOT 应导出 CERTIFICATION_REASON_CODES 数组");
  assert.ok(Object.isFrozen(CERTIFICATION_REASON_CODES), "闭集必须 Object.freeze 冻结");
  assert.equal(
    new Set(CERTIFICATION_REASON_CODES).size,
    CERTIFICATION_REASON_CODES.length,
    "闭集不得含重复码（模块加载期去重自检）",
  );
});

test("TD-111-R1b: reasonCodeFor 五类 fixture 输入 → 闭集内且互异的码；certified → null", async () => {
  const { CERTIFICATION_REASON_CODES, reasonCodeFor } = await loadSsot();
  // 五类输入对应 certification.mjs certifyCase 的五条失败分支（:38-56 顺序）。
  const fixtures = [
    {
      name: "blocked",
      input: {
        status: "blocked",
        // blockerReason 是自由文本（调用方/错误派生）——只应决定分支，绝不进码。
        blockerReason: "provider error [429]: 1310 usage upper limit exceeded",
        // blocked case 常伴随 core 失败（run 未完成）——blocked 分支必须优先。
        failedChecks: [{ name: "completed", category: "core" }],
      },
    },
    {
      name: "core",
      input: { status: "rejected", failedChecks: [{ name: "completed", category: "core" }] },
    },
    {
      name: "strict",
      input: { status: "draft-only", failedChecks: [{ name: "commandsPassed", category: "strict" }] },
    },
    {
      name: "operational",
      input: {
        status: "conditional",
        failedChecks: [
          { name: "isolation", category: "operational" },
          { name: "metricsNonZero", category: "observability" },
        ],
      },
    },
    {
      name: "missing",
      input: { status: "conditional", failedChecks: [], missingCategories: ["strict", "operational", "observability"] },
    },
  ];

  const codes = [];
  for (const f of fixtures) {
    const code = reasonCodeFor(f.input);
    assert.ok(
      CERTIFICATION_REASON_CODES.includes(code),
      `${f.name}: reasonCodeFor 输出（${String(code)}）必须在闭集内`,
    );
    codes.push(code);
  }
  assert.equal(new Set(codes).size, fixtures.length, "五类输入的码必须互异（一一对应五条分支）");

  // certified → null：advisory 上下文只解释"为什么不是 certified"。
  assert.equal(
    reasonCodeFor({ status: "certified", failedChecks: [], missingCategories: [] }),
    null,
    "certified → null（无 advisory 码）",
  );
});

test("TD-111-R1c: certifyCase 并列输出 reasonCode（case 级，经 SSOT；旧 reason 字段不动）", async () => {
  await loadSsot(); // RED 阶段：SSOT 缺失即本测试红（certification.mjs 依赖它输出 reasonCode）

  const blocked = certifyCase({
    caseId: "blocked-case",
    blockedReason: "provider error [429]: 1310 usage upper limit exceeded",
    checks: [{ name: "completed", pass: false, category: "core" }],
  });
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.reasonCode, "case_blocked", "blocked 分支优先于 core 失败");

  const core = certifyCase({
    caseId: "core-case",
    checks: [{ name: "completed", pass: false, category: "core" }],
  });
  assert.equal(core.status, "rejected");
  assert.equal(core.reasonCode, "core_checks_failed");

  const strict = certifyCase({
    caseId: "strict-case",
    checks: [
      { name: "completed", pass: true, category: "core" },
      { name: "commandsPassed", pass: false, category: "strict" },
    ],
  });
  assert.equal(strict.status, "draft-only");
  assert.equal(strict.reasonCode, "strict_evidence_failed");

  const operational = certifyCase({
    caseId: "ops-case",
    checks: [
      { name: "completed", pass: true, category: "core" },
      { name: "commandsPassed", pass: true, category: "strict" },
      { name: "backendStopQuietVerified", pass: false, category: "operational" },
    ],
  });
  assert.equal(operational.status, "conditional");
  assert.equal(operational.reasonCode, "operational_or_observability_failed");

  const missing = certifyCase({
    caseId: "missing-case",
    // 只有 core 类 check → strict/operational/observability 全缺。
    checks: [{ name: "completed", pass: true, category: "core" }],
  });
  assert.equal(missing.status, "conditional");
  assert.equal(missing.reasonCode, "missing_certification_checks");

  const certified = certifyCase({ caseId: "green-case", checks: allGreenChecks() });
  assert.equal(certified.status, "certified");
  assert.equal(certified.reasonCode, null, "certified → null");
});

test("TD-111-R1d: summarizeWorkers 聚合 per-worker reasonCode + lastHealthyRunAt", () => {
  // 同一 worker：一个全绿 case（带时间戳）+ 一个 core 失败 case。
  // 最终 status=rejected（最差），reasonCode 取"决定最差 status 的 case"的码；
  // lastHealthyRunAt 保留最近一次全绿 case 的时间（与当前 status 独立）。
  const summary = summarizeCertification([
    {
      caseId: "w-green",
      agentId: "w",
      checks: allGreenChecks(),
      lastHealthyRunAt: "2026-08-01T00:00:00.000Z",
    },
    {
      caseId: "w-red",
      agentId: "w",
      checks: [{ name: "completed", pass: false, category: "core" }],
      lastHealthyRunAt: null,
    },
  ]);
  const w = summary.workers["seat:w"]; // 0045 W4a：无身份事实 fixture → seat: 名键
  assert.equal(w.status, "rejected");
  assert.equal(w.reasonCode, "core_checks_failed", "worker 码 = 决定最差 status 的 case 的码");
  assert.equal(w.lastHealthyRunAt, "2026-08-01T00:00:00.000Z", "最近一次全绿 case 的时间保留");

  // 多个全绿 case → 取最近（max）。（TD-308 续修：车道 case 的 certified 断言
  // 用例带 backend + 全量 drills + 必需清单检查——有身份事实 → 车道指纹键，
  // 单 worker 经值定位。）
  const multi = summarizeCertification([
    { caseId: "m1", agentId: "m", backend: "zcode", drills: TD308_FULL_DRILLS, checks: allGreenChecks(), lastHealthyRunAt: "2026-08-01T00:00:00.000Z" },
    { caseId: "m2", agentId: "m", backend: "zcode", drills: TD308_FULL_DRILLS, checks: allGreenChecks(), lastHealthyRunAt: "2026-08-10T00:00:00.000Z" },
  ]);
  const multiW = Object.values(multi.workers)[0];
  assert.equal(multiW.lastHealthyRunAt, "2026-08-10T00:00:00.000Z", "取最近一次全绿时间");
  assert.equal(multiW.status, "certified");
  assert.equal(multiW.reasonCode, null, "certified worker → 无 advisory 码");
  assert.equal(multiW.recommendedUse, "strict-dispatch", "TD-308 续修：certified 的派发建议不变");

  // 从未全绿 → null（不伪造）。
  const never = summarizeCertification([
    { caseId: "b-red", agentId: "b", checks: [{ name: "completed", pass: false, category: "core" }], lastHealthyRunAt: null },
  ]);
  assert.equal(never.workers["seat:b"].lastHealthyRunAt, null);
  assert.equal(never.workers["seat:b"].reasonCode, "core_checks_failed");

  // 旧格式 case（磁盘 prior：certification 预置、无 reasonCode、无 lastHealthyRunAt）
  // → 经 SSOT 尽力重 derive（blocked 优先于 core）；时间戳不伪造。
  const legacy = summarizeCertification([
    {
      caseId: "old-blocked",
      agentId: "lw",
      certification: {
        status: "blocked",
        reason: "provider/credential/quota blocker",
        failedChecks: [{ name: "completed", category: "core" }],
      },
    },
  ]);
  assert.equal(legacy.workers["seat:lw"].status, "blocked");
  assert.equal(legacy.workers["seat:lw"].reasonCode, "case_blocked", "旧数据经 SSOT 重 derive（blocked 分支优先）");
  assert.equal(legacy.workers["seat:lw"].lastHealthyRunAt, null, "旧 case 无时间戳 → null");

  // 旧 identity 的全绿时间不得计入 active identity 的新鲜度（与 status/capabilities
  // 聚合同规则：只聚合 active identity 的 case）。
  const identity = summarizeCertification([
    {
      caseId: "legacy-green",
      agentId: "iw",
      backend: "claude-code",
      providerID: "anthropic",
      modelId: "sonnet-4.5",
      drills: TD308_FULL_DRILLS, // TD-308：certified 断言用例带全量 drills
      checks: allGreenChecks(),
      lastHealthyRunAt: "2026-07-01T00:00:00.000Z",
    },
    {
      caseId: "active-red",
      agentId: "iw",
      backend: "zcode",
      providerID: "deepseek",
      modelId: "deepseek-v4-flash",
      checks: [{ name: "completed", pass: false, category: "core" }],
      lastHealthyRunAt: null,
    },
  ]);
  // 0045 W4a：席位内两 identity=两条车道记录（历史不被 active 掩盖）。active
  //（deepseek）车道 rejected 且不继承旧 claude 全绿时间；历史车道保留 certified 事实。
  const recs = Object.values(identity.workers).filter((r) => Array.isArray(r.agentIds) && r.agentIds.includes("iw"));
  assert.equal(recs.length, 2, "两 identity=两记录");
  const activeRec = recs.find((r) => r.backend === "zcode");
  const legacyRec = recs.find((r) => r.backend === "claude-code");
  assert.equal(activeRec.status, "rejected");
  assert.equal(activeRec.reasonCode, "core_checks_failed");
  assert.equal(activeRec.lastHealthyRunAt, null, "旧 identity 的全绿时间不计入 active 车道");
  assert.equal(legacyRec.status, "certified", "历史车道保留自身事实（R2：不掩盖不洗白）");
});

// =====================================================================
// RED②：投影并列透出两新字段；旧格式 summary → null（不伪造）
// =====================================================================

const HQ = { id: "coder_hq", backend: "claude-code", modelId: "glm-5.2" };

test("TD-111-R2a: 投影并列透出 certificationReasonCode/certificationLastHealthyAt", async () => {
  const fresh = await inventoryWithSummary(HQ, {
    coder_hq: {
      status: "conditional",
      backend: "claude-code",
      modelId: "glm-5.2",
      reasonCode: "operational_or_observability_failed",
      lastHealthyRunAt: "2026-08-10T06:20:00.000Z",
    },
  });
  assert.ok(Object.hasOwn(fresh[0], "certificationReasonCode"), "inventory entry 应含 certificationReasonCode 字段");
  assert.equal(fresh[0].certificationReasonCode, "operational_or_observability_failed");
  assert.ok(Object.hasOwn(fresh[0], "certificationLastHealthyAt"), "inventory entry 应含 certificationLastHealthyAt 字段");
  assert.equal(fresh[0].certificationLastHealthyAt, "2026-08-10T06:20:00.000Z");
  // certificationFor 返回类型不变：仍是纯字符串。
  assert.equal(fresh[0].certification, "conditional");
});

test("TD-111-R2b: 旧格式 summary（缺新字段）→ 投影为 null，不伪造", async () => {
  const legacy = await inventoryWithSummary(HQ, {
    coder_hq: { status: "certified", backend: "claude-code", modelId: "glm-5.2" },
  });
  assert.ok(Object.hasOwn(legacy[0], "certificationReasonCode"), "字段必须存在（值为 null，不是 undefined）");
  assert.equal(legacy[0].certificationReasonCode, null, "旧 summary 缺 reasonCode → null");
  assert.ok(Object.hasOwn(legacy[0], "certificationLastHealthyAt"), "字段必须存在（值为 null，不是 undefined）");
  assert.equal(legacy[0].certificationLastHealthyAt, null, "旧 summary 缺 lastHealthyRunAt → null");
  assert.equal(legacy[0].certification, "certified", "旧 certification 语义不变");
});

test("TD-111-R2c: identity 不匹配 → 认证（含新字段）不可继承；不可信值 fail-closed", async () => {
  // backend 不匹配（M9-0-06b 语义）：certification null，两新字段同样 null。
  const mismatch = await inventoryWithSummary(HQ, {
    coder_hq: {
      status: "certified",
      backend: "kimi-web",
      modelId: "glm-5.2",
      reasonCode: null,
      lastHealthyRunAt: "2026-08-10T06:20:00.000Z",
    },
  });
  assert.equal(mismatch[0].certification, null);
  assert.equal(mismatch[0].certificationReasonCode, null, "identity 不匹配 → 不继承新字段");
  assert.equal(mismatch[0].certificationLastHealthyAt, null);

  // 被注入/损坏的 summary 值：闭集外的码、非 ISO 形状的日期 → null（绝不透出，
  // 否则 MCP outputSchema 的 enum parse 会把整个 registry_list 打成 error）。
  const injected = await inventoryWithSummary(HQ, {
    coder_hq: {
      status: "conditional",
      backend: "claude-code",
      modelId: "glm-5.2",
      reasonCode: "EVIL_INJECTED_CODE",
      lastHealthyRunAt: "not a date <script> C:\\secret\\path",
    },
  });
  assert.equal(injected[0].certificationReasonCode, null, "闭集外的码绝不透出");
  assert.equal(injected[0].certificationLastHealthyAt, null, "非 bounded ISO 形状的日期绝不透出");
});

// =====================================================================
// RED③：MCP schema enum 与 SSOT 同源（import 比对，无第二份清单）
// =====================================================================

test("TD-111-R3: AGENT_ENTRY/lead_preflight 的 certificationReasonCode enum 派生自 SSOT", async () => {
  // 第 229 批（TD-410）：LEAD_PREFLIGHT_OUTPUT（复用 AGENT_ENTRY 的 workers 数组）搬到
  // src/mcp/tools/lead_preflight.js。第 230 批（TD-410）：AGENT_ENTRY（与只为它服务的
  // PROVIDER_READINESS）是 lead_preflight 的唯一消费者，从 tools/shared.js 原样搬入
  // lead_preflight.js——守卫跟着声明走；第 5 条扩为 server.js + 全部 tools/*.js 的
  // 合并扫描（不放宽）。
  const src = readFileSync(new URL("../../src/mcp/tools/lead_preflight.js", import.meta.url), "utf8");
  const leadSrc = src;
  const { readdirSync } = await import("node:fs");
  const mcpToolDir = new URL("../../src/mcp/tools", import.meta.url);
  const mcpMerged = [
    readFileSync(new URL("../../src/mcp/server.js", import.meta.url), "utf8"),
    ...readdirSync(mcpToolDir).filter((f) => f.endsWith(".js")).sort()
      .map((f) => readFileSync(new URL(`../../src/mcp/tools/${f}`, import.meta.url), "utf8")),
  ].join("\n");

  // 1. 消费 AGENT_ENTRY 的模块从 SSOT import（同源接线，READ_FAILURE_REASONS 范式）。
  assert.match(
    src,
    /import\s*\{[^}]*\bCERTIFICATION_REASON_CODES\b[^}]*\}\s*from\s*["'][^"']*application\/certificationReasons\.js["']/,
    "tools/lead_preflight.js 必须从 src/application/certificationReasons.js import CERTIFICATION_REASON_CODES",
  );

  // 2. AGENT_ENTRY 声明 certificationReasonCode：enum 由 SSOT 常量展开派生。
  // 瘦身：null（已认证/无记录/legacy 的常态）时投影省略键，schema
  // 改 nullish（可选+可空）；enum 仍由 SSOT 常量展开派生，闭集纪律不变。
  assert.match(
    src,
    /certificationReasonCode:\s*z\.enum\(\[\.\.\.CERTIFICATION_REASON_CODES\]\)\.nullish\(\)/,
    "AGENT_ENTRY 的 certificationReasonCode 必须是 z.enum([...CERTIFICATION_REASON_CODES]).nullish()",
  );

  // 3. certificationLastHealthyAt：bounded nullable 字符串。
  assert.match(
    src,
    /certificationLastHealthyAt:\s*z\.string\(\)\.nullable\(\)/,
    "AGENT_ENTRY 的 certificationLastHealthyAt 必须是 z.string().nullable()",
  );

  // 4. 决定 0129：AGENT_ENTRY 是唯一 schema 对象，lead_preflight.workers 直接复用
  //（同一份 enum 从 SSOT 派生，不再各写一份）。
  assert.ok(
    (src.match(/certificationReasonCode:\s*z\.enum\(\[\.\.\.CERTIFICATION_REASON_CODES\]\)/g) ?? []).length >= 1,
    "AGENT_ENTRY（lead_preflight.workers 复用同一对象）的 enum 从 SSOT 派生",
  );
  assert.match(leadSrc, /workers:\s*z\.array\(AGENT_ENTRY\)\.nullable\(\)/,
    "LEAD_PREFLIGHT_OUTPUT.workers 直接复用 AGENT_ENTRY（同一 schema，决定 0129；无人工上限）");
  assert.match(src, /certificationLastHealthyAt:\s*z\.string\(\)\.nullable\(\)/);

  // 5. 无第二份手工清单：SSOT 码值不得以字符串字面量形式再出现在 adapter 源码。
  const { CERTIFICATION_REASON_CODES } = await loadSsot();
  for (const [label, text] of [["server.js + tools/*.js", mcpMerged]]) {
    for (const code of CERTIFICATION_REASON_CODES) {
      assert.ok(
        !text.includes(`"${code}"`),
        `${label} 不得维护第二份手写码清单（发现字面量 "${code}"）`,
      );
    }
  }
});

// =====================================================================
// GREEN 守卫（非 RED——长期回归守卫，GREEN 后必须持续通过）
// =====================================================================

test("TD-111-G: 新字段 payload 不含 blockerReason 原文/路径/命令/stderr（安全形状）", async () => {
  const LEAK_PATH = "C:\\secret\\runs\\wao-leak\\transcript.jsonl";
  const LEAK_CMD = "node scripts/wao-node.cjs src/cli.js run --prompt";
  const LEAK_STDERR = "stderr: ECONNREFUSED 127.0.0.1:4298 quota 1310";

  // 构造含敏感内容的 fixture 输入：blockerReason 原文带路径/命令/stderr，
  // failedChecks.detail 带 stderr 文本。
  const cert = certifyCase({
    caseId: "leak-case",
    agentId: "leaker",
    blockedReason: `${LEAK_STDERR} at ${LEAK_PATH} via ${LEAK_CMD}`,
    checks: [{ name: "completed", pass: false, category: "core", detail: LEAK_STDERR }],
  });
  assert.equal(cert.status, "blocked");
  assert.equal(cert.reasonCode, "case_blocked", "码是闭集常量，与 blockerReason 原文无关");

  // 端到端：summary（磁盘契约，自由文本 reason/detail 保留）→ 投影 entry（wire 契约）。
  // entry 不得携带任何敏感原文——新字段只有闭集码 / null / bounded 日期。
  const summary = summarizeCertification([
    {
      caseId: "leak-case",
      agentId: "leaker",
      // identity 与 registry agent 一致（真实 run-reliability case 都带 backend/modelId；
      // 不声明则 worker.backend=null，投影按 identity 不匹配规则正确拒绝继承）。
      backend: "claude-code",
      modelId: "m",
      blockedReason: `${LEAK_STDERR} at ${LEAK_PATH} via ${LEAK_CMD}`,
      checks: [{ name: "completed", pass: false, category: "core", detail: LEAK_STDERR }],
      lastHealthyRunAt: null,
    },
  ]);
  const [entry] = await inventoryWithSummary(
    { id: "leaker", backend: "claude-code", modelId: "m" },
    summary.workers,
  );

  const dumped = JSON.stringify(entry);
  for (const bait of [LEAK_PATH, LEAK_CMD, LEAK_STDERR, "ECONNREFUSED", "1310"]) {
    assert.ok(!dumped.includes(bait), `投影 entry 不得泄漏敏感原文：${bait.slice(0, 40)}`);
  }

  const { CERTIFICATION_REASON_CODES } = await loadSsot();
  assert.ok(
    entry.certificationReasonCode === null || CERTIFICATION_REASON_CODES.includes(entry.certificationReasonCode),
    "certificationReasonCode 只能是闭集码或 null",
  );
  assert.ok(
    entry.certificationLastHealthyAt === null || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(entry.certificationLastHealthyAt),
    "certificationLastHealthyAt 只能是 bounded ISO 日期或 null",
  );
  assert.equal(entry.certificationReasonCode, "case_blocked");
});
