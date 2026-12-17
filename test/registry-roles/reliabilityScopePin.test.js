// test/registry-roles/reliabilityScopePin.test.js
//
// 0046 步⑨ 幽灵行+重键沉底修复的防再生钉。
// 缺口形态一（幽灵行）：runner 的 summarizeCertification 不传 scope → 退役审计
// case（kimi_opencode_test 等）混进 workers 聚合（2026-10-06 实证；当时干净台账
// 全靠 resummarize 迁移脚本重生成维持）。
// 缺口形态二（重键沉底）：scope 只按 agentId 字符串匹配 → 重键/改名后旧 agentId
// 的 case 被误排出（kimi-k3→kimi 实证：kimi 免重认证，case 仍挂旧键，worker 行
// 消失）。修复=指纹 scope（case 自带身份事实的指纹 ∈ 当前矩阵车道指纹集）。
// 源扫描钉（staticRunsGuard 同族手法）+ 行为单测双保险。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { summarizeCertification, matrixScopeFromRegistry } from "../../scripts/reliability/certification.mjs";
import { buildCertificationMatrix } from "../../scripts/reliability/matrix.mjs";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";

const src = readFileSync(resolve(import.meta.dirname, "../../scripts/run-reliability.mjs"), "utf8");

test("0046 ⑨ 源钉：runner 的 summarizeCertification 必须携带注册表派生的全量 scope", () => {
  assert.match(
    src,
    /summarizeCertification\(closedCases, MATRIX_SCOPE\)/,
    "调用必须携带 scope（无参调用=幽灵行缺口回归）",
  );
  assert.match(
    src,
    /MATRIX_SCOPE = matrixScopeFromRegistry\(registry\)/,
    "scope 必须经 matrixScopeFromRegistry 从 registry 派生",
  );
  // 负钉：--agent 过滤后的 MATRIX 不得进 scope（增量跑缩表陷阱）。
  const scopeDecl = src.slice(
    src.indexOf("MATRIX_SCOPE = matrixScopeFromRegistry"),
    src.indexOf(";", src.indexOf("MATRIX_SCOPE = matrixScopeFromRegistry")),
  );
  assert.ok(!/\bMATRIX\b/.test(scopeDecl), "scope 禁止引用 ONLY_AGENT 过滤后的 MATRIX");
});

test("0046 ⑨ 行为：指纹 scope——旧 agentId+在册指纹=保住认证；旧模型=审计保留不聚合", () => {
  const registry = {
    agents: {
      kimi: { backend: "kimi-web", model: { id: "kimi-code/k3-256k" } },
      sol: { backend: "codex", model: { id: "gpt-6.1-sol" }, reasoning: { effort: "high" } },
    },
    certification: { matrix: [
      { agentId: "kimi", profile: "delta", drills: ["sentinel"] },
      { agentId: "sol", profile: "strict", drills: ["sentinel", "scorecard"] },
    ] },
  };
  const scope = matrixScopeFromRegistry(registry);
  assert.equal(scope.matrixAgentIds.size, 2);
  assert.equal(scope.matrixLaneKeys.size, 2);

  const green = (agentId) => ({
    agentId, backend: "codex", providerID: null, modelId: "gpt-6.1-sol", providerKey: null,
    requiredCategories: ["core"], profile: "strict", drills: ["sentinel", "scorecard"],
    checks: [{ name: "completed", pass: true, category: "core", detail: "x", capability: "complete" }],
    certification: { status: "certified", recommendedUse: "strict-dispatch", reason: null, reasonCode: null, failedChecks: [], capabilities: {} },
  });
  const cases = [
    // ① 重键 case：agentId=旧键 kimi-k3，指纹=当前 kimi 车道 → 必须保住聚合。
    { agentId: "kimi-k3", backend: "kimi-web", providerID: null, modelId: "kimi-code/k3-256k", providerKey: null,
      requiredCategories: ["core"], profile: "delta", drills: ["sentinel"],
      checks: [{ name: "completed", pass: true, category: "core", detail: "x", capability: "complete" }],
      certification: { status: "conditional", recommendedUse: "supervised-dispatch", reason: "x", reasonCode: null, failedChecks: [], capabilities: {} } },
    // ② 在册 agentId 直配快路径。
    green("sol"),
    // ③ 幽灵：agentId 不在矩阵，模型也不在（退役真身）→ 只留 cases 审计。
    { agentId: "ghost_probe", backend: "claude-code", providerID: null, modelId: "glm-5.3[1m]", providerKey: null,
      requiredCategories: ["core"], profile: "delta", drills: ["sentinel"],
      checks: [{ name: "completed", pass: true, category: "core", detail: "x", capability: "complete" }],
      certification: { status: "conditional", recommendedUse: "supervised-dispatch", reason: "x", reasonCode: null, failedChecks: [], capabilities: {} } },
  ];
  const summary = summarizeCertification(cases, scope);
  const workerIds = new Set(Object.values(summary.workers).map((w) => w.agentId));
  assert.ok(workerIds.has("kimi-k3"), "重键 case（旧 agentId+在册指纹）必须保住 workers 聚合（显示名=provenance 旧键合法）");
  assert.ok(workerIds.has("sol"), "在册 agentId 直配");
  assert.ok(!workerIds.has("ghost_probe"), "退役真身不得进 workers（只留 cases 审计）");
  assert.equal(summary.counts.rejected, 0);
  assert.equal(Object.keys(summary.workers).length, 2);
});

// ── 第 160 批：发布范围取**完整生效矩阵**（不受 --agent 缩表） ────────────────

test("160 发布范围：新格式注册表（laneOverrides 启用车道表全部车道）→ scope 覆盖全部，不受 --agent 过滤影响", () => {
  const lanesDoc = loadLanesConfig();
  const laneCount = lanesDoc.lanes.length; // 车道表条数：随 config/lanes.json 自动得出，不另抄一份
  assert.ok(laneCount > 1, "车道表非空，--agent 缩表才有意义");
  const overrides = Object.fromEntries(lanesDoc.lanes.map((lane) => [lane.id, {}]));
  const handle = registryFromDoc({ laneOverrides: overrides, agents: {} }, lanesDoc);
  // --agent sol 只跑一条：MATRIX 缩到 1 行，但 scope 必须仍是完整生效矩阵（车道表全部）。
  const matrix = buildCertificationMatrix({ registry: handle, onlyAgent: "sol" });
  assert.equal(matrix.length, 1, "本轮矩阵只跑 sol");
  const scope = matrixScopeFromRegistry(handle);
  assert.equal(scope.matrixAgentIds.size, laneCount, "scope 覆盖全部启用车道的 agentId");
  assert.equal(scope.matrixLaneKeys.size, laneCount, "scope 覆盖全部车道指纹");
  assert.ok(scope.matrixAgentIds.has("sol") && scope.matrixAgentIds.has("opus"));
  // 全量矩阵行：每条车道一个 case，drills 由车道表 certification.profile 推出，
  // identity 取生效条目。
  const full = buildCertificationMatrix({ registry: handle });
  assert.equal(full.length, laneCount);
  for (const row of full) {
    const entry = Object.fromEntries(handle.effectiveEntries())[row.agentId];
    assert.equal(row.backend, entry.backend, `${row.agentId} 的 backend 取生效条目`);
    assert.equal(row.modelId, entry.model?.id ?? null);
  }
  // 旧实现（从原始注册表取 scope）在新格式下会发布出 0 条 worker——这里钉住不为 0
  //（Set 的 size 才是成员数；Object.keys 对 Set 恒为空）。
  assert.notEqual(scope.matrixLaneKeys.size, 0);
});

test("160 认证计划：--profile 覆盖时按该档位的默认演练集跑（车道行不再有显式 drills）", () => {
  const lanesDoc = loadLanesConfig();
  const overrides = Object.fromEntries(lanesDoc.lanes.map((lane) => [lane.id, {}]));
  const handle = registryFromDoc({ laneOverrides: overrides, agents: {} }, lanesDoc);
  const basic = buildCertificationMatrix({ registry: handle, onlyAgent: "sol", profileOverride: "basic" });
  assert.deepEqual(basic[0].drills, ["sentinel"], "--profile basic → 默认集（sentinel）");
  const delta = buildCertificationMatrix({ registry: handle, onlyAgent: "sol", profileOverride: "delta" });
  assert.deepEqual(delta[0].drills, ["sentinel", "scorecard", "sandboxEnforcement"], "codex 的 delta 词汇（sandboxEnforcement 取代 containmentEvidence）");
  const strict = buildCertificationMatrix({ registry: handle, onlyAgent: "sol", profileOverride: "strict" });
  assert.deepEqual(strict[0].drills, ["sentinel", "scorecard", "sandboxEnforcement", "isolation"]);
  // 车道表的档位（strict）推出的 drills 与模板矩阵行规范化后一致。
  const fromLaneTable = buildCertificationMatrix({ registry: handle, onlyAgent: "sol" });
  assert.equal(fromLaneTable[0].profile, lanesDoc.lanes.find((l) => l.id === "sol").certification.profile);
  assert.deepEqual(fromLaneTable[0].drills, ["sentinel", "scorecard", "sandboxEnforcement", "isolation"]);
});