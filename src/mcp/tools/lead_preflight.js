// src/mcp/tools/lead_preflight.js
//
// TD-410（第 229 批）：lead_preflight（只读聚合预检）的输入/输出 schema、certificationEvidence 行投影与文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。
// 第 230 批（TD-410）：AGENT_ENTRY（与只为它服务的 PROVIDER_READINESS）自
// tools/shared.js 原样搬入（唯一消费者本文件），注册块自 server.js 原样搬入
// registerLeadPreflight(ctx)。

import { z } from "zod";
import {
  CONFIGURATION_STATUSES,
  AUTHENTICATION_STATUSES,
  ENTITLEMENT_STATUSES,
  LIVE_CHECK_STATUSES,
  REGISTRY_ISSUE_CODES,
  REGISTRY_ISSUES_CAP,
  CERT_EVIDENCE_APPLICABILITY,
  CERT_LEDGER_SOURCE_STATES,
  getRegistryInventoryWithIssues,
  getCertificationEvidenceInventory,
  normalizeInventoryResult,
} from "../../application/registryInventory.js";
import {
  ACTIVITY_STATUSES,
  ACTIVITY_BASES,
  listRuns,
} from "../../application/runList.js";
import { DISPATCH_HOLD_MAX_CHARS } from "../../dispatchResolution.js";
import {
  ACTIVE_RUNS_CAP,
  RECENT_RUNS_LIMIT_MAX,
  WORKSPACE_UNBOUND_REASONS,
  COST_TIER_MAX,
  COST_TIER_SCALE_MAX_CHARS,
  LANE_DETAIL_POINTER,
  OWNER_RULES_CAP,
  OWNER_RULE_MAX_CHARS,
  PROJECTION_ROWS_CAP,
  QUOTA_POOL_MAX_CHARS,
  QUOTA_POOL_NOTE,
  RATING_BASES,
  RATING_DIMENSIONS,
  RATINGS_STATES,
  REVIEW_REASON_MAX_CHARS,
  REVIEW_REASONS_CAP,
  SCALE_MAX_CHARS,
  USE_MAX_CHARS,
  aggregateLeadPreflight,
} from "../../application/leadPreflight.js";
import { RUN_STATES } from "../../transcript.js";
import { proveCallWorkspaceRoot } from "./shared.js";
// 344 批：lanePlan（派工路线）出参的闭集与上限——用途闭集、notes 条数与单条字数
// 都从 registry.js 的 SSOT 常量派生（与 wao lanes 的 lanePlan 同一来源，不复制清单）。
import { ROUTE_PURPOSES, ROUTE_NOTES_MAX, ROUTE_NOTE_MAX_CHARS } from "../../registry.js";
import { createRunSummaryCache } from "../../application/runSummaryCache.js";
import { readServerBuildFacts } from "../../application/serverBuildFacts.js";
import { CERTIFICATION_REASON_CODES } from "../../application/certificationReasons.js";
// 本次请求的注册表读取结果（一次 preflight 恰合成一次）：名册、认证明细、车道
// 画像三条路径共用它——不再各读一遍注册表/车道表/画像；读取失败也把**整个结果
// 对象**传给聚合器（laneFacts 是带个人设定的降级句柄），聚合器不再自己补读。
import { readRegistry, readRegistryAttempt } from "../../registry.js";

// M12-6 FR-02: strict provider readiness truth projection. Enums derive from
// the registryInventory.js SSOT (z.enum(CONFIGURATION_STATUSES) etc.), so the
// wire can NEVER carry authenticated/entitled/checked — this inventory path
// performs no provider probe. Fields state only what was observed: the registry
// entry is configured; authentication/entitlement are unknown; no live check
// was done. 208 批：规范值（unknown/unknown/not_checked）的条目由聚合器省略该
// 字段（顶层 credentialAvailability 已承载凭据事实）；字段保留为可选，只有
// 非常规/残缺形状才原样带——闭集校验照旧。
const PROVIDER_READINESS = z.object({
  configurationStatus: z.enum(CONFIGURATION_STATUSES),
  authenticationStatus: z.enum(AUTHENTICATION_STATUSES),
  entitlementStatus: z.enum(ENTITLEMENT_STATUSES),
  liveCheckStatus: z.enum(LIVE_CHECK_STATUSES),
  credentialAvailability: z.enum(["available", "missing", "not_required"]),
}).strict();

// The structured worker entry shape — 决定 0129 起由 lead_preflight.workers[]
// 独占承载（原 registry_list 的输出条目同一份 schema，不再各写一份）。
// certification is nullable because an agent may have no reliability-summary
// entry.
// M11-7: credentialAvailability (available|missing|not_required) is DISTINCT
// from certification and ONLY reflects whether registry-declared REQUIRED
// credentials are present — not full runtime health. missingCredentialEnvNames
// lists the env var NAMES only (never values).
export const AGENT_ENTRY = z.object({
  id: z.string(),
  backend: z.string(),
  model: z.string(),
  // M11-9: reasoning effort from structured field; null when absent (runtime default).
  reasoningEffort: z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]).nullable(),
  certification: z.string().nullable(),
  // TD-111: closed-set machine code for WHY the worker is not certified (SSOT
  // CERTIFICATION_REASON_CODES; blocked > core > strict > ops/obs > missing
  // branch precedence). null when certified / no summary / legacy summary
  // without the field — never fabricated, never free text. The enum derives
  // from the SSOT import (no second list). 瘦身改 nullish：.default(null) 会把投影省略掉的键补回来。
  certificationReasonCode: z.enum([...CERTIFICATION_REASON_CODES]).nullish(),
  // TD-111: bounded ISO-8601 UTC timestamp of the worker's most recent
  // all-green case (certification freshness). null when never green / legacy.
  certificationLastHealthyAt: z.string().nullable().default(null),
  cwd: z.string().optional(),
  // M11-11C: configured expert-session-reuse mode（没配=常态，省略键）。
  // Projects which experts retain a provider-native conversation across turns
  // for the current Lead session + the call's target project. Closed set today: "lead_workspace".
  sessionReuse: z.enum(["lead_workspace"]).nullish(),
  credentialAvailability: z.enum(["available", "missing", "not_required"]),
  missingCredentialEnvNames: z.array(z.string()).max(32).optional(),
  // M12-6 FR-02: strict provider readiness truth. 208 批：预检不做实时探测时，
  // 三个状态都是规范值（unknown/unknown/not_checked）的条目省略该字段——
  // credentialAvailability 在顶层已有，预检已有一条 observation 说明未做实时
  // 检查；服务给了非常规/残缺形状时才原样带（闭集校验照旧）。
  providerReadiness: PROVIDER_READINESS.optional(),
  // TD-283: the lane's Owner pause note (dispatchHold in the private registry's
  // lanePolicy), joined by lane id in the shared inventory service. null（没设
  // 暂停，常态）时投影省略该键——nullish。Bounded to the DISPATCH_HOLD_MAX_CHARS
  // validation limit; advisory only — informs, never blocks.
  dispatchHold: z.string().max(DISPATCH_HOLD_MAX_CHARS).nullish(),
  // lanePolicy 的成本档与用途一句话（worker 上下文不带）——advisory 参考不是门。
  costTier: z.number().positive().max(COST_TIER_MAX).nullish(),
  use: z.string().max(USE_MAX_CHARS).optional(),
});

// Fixed safe text returned when the underlying service fails. Intentionally
// constant — never concatenate dynamic content here (no err.message, no path,
// no env). This is the redaction contract: the model learns only that the
// read failed, never why in operational detail. 决定 0129：原 registry_list
// 工具已删；本文案现用于 lead_preflight 请求 detail 时证据服务的 fail-closed。
export const SERVICE_ERROR_TEXT = "lead_preflight failed";

// 决定 0129：原 registry_list 的可选 detail 选择器并入 lead_preflight 输入。
// 单值闭集枚举（今日仅 "certificationEvidence"）；默认调用不传 detail ——
// 简表投影一字不变。请求详情时额外返回可选 certificationEvidence（按席位
// 五列），与 CLI `registry list --cert-evidence` 共用同一
// getCertificationEvidenceInventory 服务（同一判断，无第二套语义）。
// advisory-only：组件通过不推出组合绿；"undeterminable" 绝不算绿；绝不派生
// "总体可用=true"。不改派发门（--require-certified / matchedCertRecord /
// requireCertified=false 原语义）。
const PREFLIGHT_DETAIL_VALUES = Object.freeze(["certificationEvidence"]);

// M12-25 (Outcome 1): bounded safe per-entry issue for the PARTIAL inventory.
// A readable registry with one malformed/unsupported entry returns the VALID
// agents PLUS these issues instead of aborting the whole list. The shape is
// closed and safe: code is the SSOT enum (no dynamic error text); agentId is
// projected only when canonical (null otherwise — a malicious/sensitive raw id
// is never echoed). No raw error text / config / path / credential value.
const REGISTRY_ISSUE = z.object({
  code: z.enum(REGISTRY_ISSUE_CODES),
  agentId: z.string().nullable(),
}).strict();

// ===== ADR-0032 修订（2026-09-22）：certificationEvidence 行投影（纯函数） =====
//
// 五列与 CLI `registry list --cert-evidence` 同源同义（同一服务
// getCertificationEvidenceInventory）：
//   declared            列1 声明（当前 registry 生效画像，与派发同源）
//   componentObserved   列2 组件观测（component-checks.json 只读事实，非判定）
//   combined            列3 组合结果（reliability-summary worker 记录有界投影）
//   applicability       列4 证据适用性三态闭集（matched/mismatched/undeterminable）
//   limitations +       列5 限制与来源：非门控限制项（含 drill 转录回查性断裂）
//   summaryLedgerState      + 两本台账各自的来源状态闭集（ok/missing/
//   componentLedgerState    unparseable/read-error，分别可辨、绝不折叠）
//
// 体积与保真的取舍（ADR-0032 修订"不得为控体积丢弃限制与来源"）：观察性三列
// （声明/组件观测/组合结果）投影为有界单行文本（内容与 CLI 行渲染同源的服务
// 字段）；三态与两账来源状态是**枚举字段**（机器可辨、闭集校验、越界即整次
// 调用 fail-closed 到固定错误文本）。缺记录/画像缺失以显式标记呈现
// （record=none / profile=unrecorded(legacy)），绝不因字段缺席而被读成绿。
// 全行**没有**任何合并布尔（无 usable/available/overall/dispatchable）——
// 适用性永远与组合结果并列，不合成单一绿。
const CERT_EVIDENCE_ROW = z.object({
  id: z.string(),
  declared: z.string().max(768),
  componentObserved: z.string().max(4096),
  combined: z.string().max(512),
  applicability: z.enum([...CERT_EVIDENCE_APPLICABILITY]),
  limitations: z.array(z.string().max(1024)).max(24),
  // 两本台账的来源状态（列5"来源"半边）：组合层 reliability-summary.json 与
  // 组件层 component-checks.json 各自独立判定、并列呈现（一账 ok 一账 read-error
  // 同时可见）；闭集外的值（含缺失）整次调用 fail-closed，不静默折叠。
  summaryLedgerState: z.enum([...CERT_LEDGER_SOURCE_STATES]),
  componentLedgerState: z.enum([...CERT_LEDGER_SOURCE_STATES]),
}).strict();

// ===== ADR-0032 修订（2026-09-22）：certificationEvidence 行投影（纯函数） =====
//
// 输入 = getCertificationEvidenceInventory 的服务行（与 CLI
// `registry list --cert-evidence` 同一服务、同一判断）；输出 = 上述
// CERT_EVIDENCE_ROW 的 wire 形状。观察性三列压成有界单行文本；三态与两账
// 来源状态原样透传给闭集枚举字段（schema 层 fail-closed）。显式缺席标记：
// record=none（无该席位组合记录）/ profile=unrecorded(legacy)（记录不表达
// 执行画像）——缺席是事实，不得被读成绿。

/** 组件观测记录的紧凑渲染（result@codeRef@lastVerifiedAt#fingerprint(advisory)，与 CLI 同形）。
 *  B2（2026-09-22）：保留取证时间——lastVerifiedAt 进 wire 行（审计清单"保留取证
 *  时间"；此前紧凑渲染丢弃）。缺失/形状外 → "?"（缺席是事实，不静默隐去）。 */
function certEvidenceComponentRecordLine(record) {
  const r = record && typeof record === "object" ? record : {};
  return `${r.result ?? "?"}@${r.codeRef ?? "?"}@${r.lastVerifiedAt ?? "?"}`
    + `${r.runtimeFingerprint ? `#${r.runtimeFingerprint}` : ""}`
    + `${r.advisoryCode ? `(${r.advisoryCode})` : ""}`;
}

/** 列2 组件观测：state + llm 键可派生性 + backend/llm 观测列表 + 截断标记。 */
function certEvidenceComponentObservedLine(componentObserved) {
  const c = componentObserved && typeof componentObserved === "object" ? componentObserved : {};
  const list = (xs) => (Array.isArray(xs) ? xs : []).map(certEvidenceComponentRecordLine).join(",");
  const parts = [`state=${c.state ?? "?"}`];
  if (c.llmKeyDerivable === false) parts.push("llmKeyUnderivable(no providerID)");
  parts.push(`backend=[${list(c.backend)}]`, `llm=[${list(c.llm)}]`);
  if (c.truncated === true) parts.push("truncated=true");
  return parts.join(" ");
}

/** 列3 组合结果：state + status/record=none + 画像（或 legacy 标记）+ 全绿时间戳。 */
function certEvidenceCombinedLine(combined) {
  const b = combined && typeof combined === "object" ? combined : {};
  const record = b.record && typeof b.record === "object" ? b.record : null;
  const parts = [`state=${b.state ?? "?"}`];
  if (!record) {
    parts.push("record=none");
    return parts.join(" ");
  }
  parts.push(`status=${record.status ?? "?"}`);
  const profile = record.executionProfile
    && typeof record.executionProfile === "object" ? record.executionProfile : null;
  if (profile) {
    parts.push(
      `effort=${profile.effort ?? "null"}`,
      `codeRef=${profile.codeRef ?? "?"}`,
      `capturedAt=${profile.capturedAt ?? "?"}`,
    );
  } else {
    parts.push("profile=unrecorded(legacy)");
  }
  // B2-audit11 缺口 2：缺席渲染 lastFullHealthy=?（与 lastVerifiedAt/capturedAt 的
  // "缺席显示 ?、不静默隐去"约定一致；与 CLI 文本渲染同形）。record=none 时整个
  // 组合列由 record=none 显式承载缺席（无记录 ≠ 有记录缺字段）。
  parts.push(`lastFullHealthy=${record.lastFullHealthyRunAt ?? "?"}`);
  return parts.join(" ");
}

/**
 * 服务行数组 → wire 行数组。注意：applicability 与两账来源状态**原样透传**
 * （闭集枚举在 schema 层校验，越界/缺失 ⇒ 整次调用 fail-closed 到固定错误
 * 文本）；不派生、不合并、不折叠任何"总体可用"布尔。
 */
export function projectCertEvidenceRows(rows) {
  // 非数组的服务结果 = 形状违约 → 抛给调用侧 fail-closed（绝不折叠成"无证据行"
  // 的空数组成功——那会把"读不了"伪装成"查过了、没有"）。
  if (!Array.isArray(rows)) {
    throw new Error("certification evidence inventory must be an array");
  }
  return rows.map((row) => {
    const r = row && typeof row === "object" ? row : {};
    const declared = r.declared && typeof r.declared === "object" ? r.declared : {};
    const limitations = r.limitationsAndSources
      && Array.isArray(r.limitationsAndSources.limitations) ? r.limitationsAndSources.limitations : [];
    return {
      id: r.id,
      // 列1 声明：与 CLI 行同形的键值文本（缺省值 "-"，effort 缺省 "null"）。
      declared: `backend=${declared.backend ?? "-"} model=${declared.modelId ?? "-"} `
        + `provider=${declared.providerID ?? "-"} providerKey=${declared.providerKey ?? "null"} `
        + `effort=${declared.effort ?? "null"}`,
      componentObserved: certEvidenceComponentObservedLine(r.componentObserved),
      combined: certEvidenceCombinedLine(r.combined),
      applicability: r.applicability,
      limitations,
      summaryLedgerState: r.combined?.state,
      componentLedgerState: r.componentObserved?.state,
    };
  });
}

// ===== lead_preflight (advisory single-call aggregator) constants =====
// M11-8A: lets a Lead gather workspace binding + worker credential availability +
// active runs in ONE call. 决定 0129（第 134 批）：原 registry_list 与 runs_list
// 的能力并入——workers[] 条目与原 AGENT_ENTRY 同形（含 cwd/sessionReuse/
// missingCredentialEnvNames/dispatchHold），可选 detail 返回认证证据行，可选
// recentRuns 返回最近运行清单（原 runs_list.runs[] 同形，同一 listRuns 服务）。
// ADVISORY ONLY — not a gate. Each section settles independently; a
// failure is a warning, never a hard stop. No PASS/FAIL verdict.
// 批 119（A3）：输入 workspaceRoot 改名 expectedWorkspaceRoot。给了就当场证明、
// 只作用于这一次调用（source:"call_target"）、不写任何共享状态；证明失败返回
// 固定文案，绝不回落到 roots/启动配置展示别的项目。省略时按 MCP roots →
// 启动配置解析缺省绑定。

export const LEAD_PREFLIGHT_INPUT = z.object({
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
  // 决定 0129：原 registry_list 的可选 detail 选择器（同一闭集）。
  detail: z.enum([...PREFLIGHT_DETAIL_VALUES]).optional(),
  // 决定 0129：按需 recentRuns 节（原 runs_list 的承接点），补齐原工具的两种
  // 查询：limit 1..100（原 runs_list 上限；缺省 50）、activeOnly 只列经证明
  // 活动的运行（先筛活动、再截断，与原工具同一 listRuns 语义）。不传该键 =
  // 不扫描、输出无 recentRuns；传了（哪怕 {}）= 请求该节。
  recentRuns: z.object({
    limit: z.number().int().min(1).max(RECENT_RUNS_LIMIT_MAX).optional(),
    activeOnly: z.boolean().optional(),
  }).strict().optional(),
}).strict();

// 0087: lane-profile compact projection — ONE closed sub-schema used BOTH for
// the independent pre-validation in the handler (a malformed projection is
// nulled with an observation, NEVER degrading the whole preflight) and as the
// `lanes` member of LEAD_PREFLIGHT_OUTPUT. The seven dimension keys are optional
// object members (never array indices): a rated dimension carries its cell, an
// unrated one is absent (0089). The profile's own bounds are the laneProfile
// constants (re-exported by the aggregator), so a projection that passed the
// app layer always passes here and the two layers cannot drift apart; id,
// family and label bounds are generous wire limits on values defined elsewhere.
// 0097: rows carry costTier (nullable). 208 批（回执瘦身）：lead_preflight 的每
// 行只留 {stars,basis} 两格键（n/note/score 移出预检——细节出口是 wao lanes），
// caveats/cost 原文换成 caveatCount 整数；顶层 detail 是指向完整画像的固定指针。
// The top level carries costTierScale and ownerRules (null = missing or degraded,
// never fabricated) — ownerRules 全文只在这里给全。
const LANE_RATING_CELL_OUTPUT = z.object({
  stars: z.number().int().min(1).max(5),
  basis: z.enum([...RATING_BASES]),
}).strict();
export const LANES_PROJECTION_OUTPUT = z.object({
  // 0097: Owner-given relative cost scale note + ordered Owner policy rules
  // (earlier wins; full text lives HERE only). null = missing/degraded at the
  // app layer — reported there as an observation, never faked here.
  ownerRules: z.array(z.string().min(1).max(OWNER_RULE_MAX_CHARS)).max(OWNER_RULES_CAP).nullable(),
  costTierScale: z.string().min(1).max(COST_TIER_SCALE_MAX_CHARS).nullable(),
  rows: z.array(z.object({
    id: z.string().max(64),
    family: z.string().max(32),
    costTier: z.number().positive().max(COST_TIER_MAX).nullable(),
    use: z.string().max(USE_MAX_CHARS).optional(),
    // 152 批（车道高峰）：声明了合法 peak 的行带"此刻"（北京时间）状态——WAO
    // 只报世界现状，不算"该派谁"；无 peak 的行不带该键。瘦身：ISO 时刻 until
    // 移出预检行（wao lanes 有显示值），untilLocal 同一天不带星期、跨天带星期。
    peakNow: z.object({
      state: z.enum(["peak", "off_peak"]),
      untilLocal: z.string().min(1).max(16),
    }).strict().optional(),
    ratings: z.object(Object.fromEntries(RATING_DIMENSIONS.map((d) => [
      d,
      LANE_RATING_CELL_OUTPUT.optional(),
    ]))).strict(),
    // 瘦身：默认值不写——ratingsState current、reviewReasons 空表、caveatCount 0
    //（常态）时投影省略该键，非常态照旧原样带。
    ratingsState: z.enum([...RATINGS_STATES]).optional(),
    reviewReasons: z.array(z.string().max(REVIEW_REASON_MAX_CHARS)).max(REVIEW_REASONS_CAP).optional(),
    // 208 批：注意事项条数（0 不带）。
    caveatCount: z.number().int().nonnegative().optional(),
    // 153 批：额度池名（同名车道共用一份额度——一条限流或用尽时同池车道多半
    // 也不行）。null = 画像没给，不造默认值；上限 = laneProfile SSOT 同一常量。
    quotaPool: z.string().min(1).max(QUOTA_POOL_MAX_CHARS).nullable(),
    contextWindowTokens: z.number().int().positive(),
    imageInput: z.boolean(),
    // 0089 §1（2026-10-30 起）：能否原生理解视频（kimi 是唯一 true 车道——
    // 其他车道要先抽帧截图；决定 0098 同批）。
    videoInput: z.boolean(),
    // dispatchHold 不在行内：名单 workers[] 已带（wao lanes 仍显示）。
  }).strict()).max(PROJECTION_ROWS_CAP),
  scale: z.string().min(1).max(SCALE_MAX_CHARS),
  dimensionLabels: z.object({
    research: z.string().max(32),
    code: z.string().max(32),
    review: z.string().max(32),
    design: z.string().max(32),
    longHorizon: z.string().max(32),
    writing: z.string().max(32),
    visual: z.string().max(32),
  }).strict(),
  // 222 批：共用额度的固定说明（同池共用的后果，派发前看得见）——固定句，
  // 单一文本在 laneProfile SSOT（经聚合器转出），上界取常量长度；lanes 为
  // null（worker 上下文等）时随子对象一起缺席。
  quotaPoolNote: z.string().min(1).max(QUOTA_POOL_NOTE.length),
  // 208 批：细节出口指针（"完整画像…见 wao lanes"）——固定句，上界取常量长度。
  detail: z.string().min(1).max(LANE_DETAIL_POINTER.length),
}).strict();

// 344 批：lanePlan（派工路线）——与 `wao lanes --json` 的 lanePlan 同形、同源
// （application/lanePlan.js 的同一个函数；这里只给 wire 形状）。purposes 的键是
// 用途闭集（ROUTE_PURPOSES；路线表写了哪个用途哪个键在场），值 = 每个用途此刻
// 该派谁（pick）+ 候选顺序（candidates，≤3 席供会审按序取席）+ 一行理由（reason，
// 含"为什么没取前面的格"与额度短语）+ skipped（全量不可用/紧张车道与原因）+
// escalate/escalateSurplus（可加用与其中额度富余的）+ firm（额度是否全部已知
// ——额度未知时 false）。lanePlan=null = worker 上下文 / 注册表没写路线表 /
// 读不出（观察行区分，绝不把读不出说成没写）。
const LANE_PLAN_PURPOSE_OUTPUT = z.object({
  pick: z.string().min(1).max(64).nullable(),
  candidates: z.array(z.string().min(1).max(64)).max(8),
  reason: z.string().min(1).max(1024),
  skipped: z.array(z.object({
    lane: z.string().min(1).max(64),
    reason: z.string().min(1).max(256),
  }).strict()).max(32),
  escalate: z.array(z.string().min(1).max(64)).max(16),
  escalateSurplus: z.array(z.string().min(1).max(64)).max(16),
  firm: z.boolean(),
}).strict();
export const LANE_PLAN_OUTPUT = z.object({
  purposes: z.object(Object.fromEntries(ROUTE_PURPOSES.map((p) => [
    p,
    LANE_PLAN_PURPOSE_OUTPUT.optional(),
  ]))).strict(),
  notes: z.array(z.string().min(1).max(ROUTE_NOTE_MAX_CHARS)).max(ROUTE_NOTES_MAX),
  issues: z.array(z.string().min(1).max(512)).max(16),
}).strict();

export const LEAD_PREFLIGHT_OUTPUT = z.object({
  // 键序：lanes 第一、ownerRules 在 lanes 内第一、costTierScale 第二、rows 紧跟
  // ——Owner 的选车道规则与车道行排在回包最前（序列化以 {"lanes":{"ownerRules":
  // 开头，测试钉住）。parse() 按此处键序重建对象，序列化顺序随之。
  // 0087: compact lane-profile projection (per-dimension star ratings with
  // basis). null in a worker context, when unreadable, or when the independent
  // sub-schema validation below failed — advisory reference data only, never
  // part of checkStatus/complete. Bounds = the LANES_PROJECTION_OUTPUT SSOT.
  lanes: LANES_PROJECTION_OUTPUT.nullable(),
  // workspace is null when the binding could not be resolved (unknown), NOT
  // when known-unbound (that is {bound:false}). source is call_target when the
  // call supplied expectedWorkspaceRoot (proved; scopes ONLY this call), else
  // the resolved default binding (mcp_root / server_config).
  workspace: z.object({
    bound: z.boolean(),
    source: z.enum(["call_target", "server_config", "mcp_root"]).nullable(),
    // 批 119（A3）：规范化后的绝对根路径（原绑定状态查询工具的职责收编于此）。
    // 绑定根是 Lead/宿主给出并经证明的 Git 根，不是凭据；未绑定为 null。
    workspaceRoot: z.string().min(1).nullable(),
    gitHead: z.string().regex(/^[0-9a-fA-F]{40}$|^[0-9a-fA-F]{64}$/).nullable(),
    dirty: z.boolean().nullable(),
    // M12-19: closed-set recovery fact, same SSOT enum (批 119 起两成员).
    // null when bound, or when the binding carried no reason (never fabricated).
    unboundReason: z.enum(WORKSPACE_UNBOUND_REASONS).nullable(),
    // 非绝对项目标签（<displayName>-<hash8>，与写侧桶 slug 同派生式）——
    // 绑定根所属项目的标签，链接工作树取主工作树的项目（决定 0099 R8）；
    // null=未绑定或根不可识别。
    projectBucket: z.string().min(1).max(128).nullable(),
  }).strict().nullable(),
  // workers/activeRuns are null when unreadable (unknown), NOT when known-empty.
  // Array bounds share the application-layer SSOT caps so they cannot drift.
  // 决定 0129：条目与原 registry_list 的 AGENT_ENTRY 同一 schema 对象（同一份
  // 定义，不再各写一份）；workers **不另设上限**——原 registry_list 返回全部
  // 有效席位，registry 本身也没有条目数上限（readRegistry 逐条读 agents），
  // 所以这里同样不设 max（会审修正：不设比原工具更紧的边界）。
  workers: z.array(AGENT_ENTRY).nullable(),
  // M12-25: bounded safe per-entry issues from the partial inventory projection.
  // Non-empty ⇒ checkStatus.workers="warning" (→ complete=false), but the VALID
  // workers above are still returned. Empty when observed-clean or unknown.
  // Closed-set shape from the registryInventory SSOT (codes/cap, single list).
  registryIssues: z.array(REGISTRY_ISSUE).max(REGISTRY_ISSUES_CAP),
  registryIssuesTruncated: z.boolean(),
  // 决定 0129：原 registry_list detail:"certificationEvidence" 的承接点——可选
  //（键缺席 ⇔ 未请求详情；请求了详情而证据服务抛错/形状违约 ⇒ 整次调用
  // fail-closed 到固定错误文本，绝不静默省略被读成"无证据行"）。
  certificationEvidence: z.array(CERT_EVIDENCE_ROW).optional(),
  activeRuns: z.array(z.object({
    runId: z.string().max(128),
    agentId: z.string().max(128),
    state: z.string().max(64),
    terminal: z.boolean(),
    updatedAt: z.string().nullable(),
  }).strict()).max(ACTIVE_RUNS_CAP).nullable(),
  activeRunCount: z.number().int().nullable(),
  activeRunsTruncated: z.boolean(),
  // M12-15: count of known non-terminal runs lacking a fresh owner heartbeat,
  // from the SAME scan that produced activeRuns (lead_preflight does not
  // rescan). null when the active-run query was unreadable (unknown, NOT 0).
  unresolvedRunCount: z.number().int().nullable(),
  // 决定 0129：按需 recentRuns 节（原 runs_list 的承接点）——条目与原
  // runs_list.runs[] 同形（含 activityStatus/activityBasis 闭集），另带
  // returnedCount/truncated/unresolvedCount 事实（limit 1..100、缺省 50；
  // activeOnly 先筛活动再截断，与原工具同一 listRuns 语义）。不请求 = 键缺席；
  // 请求而读不出或未绑定 = null（unknown，绝不伪造空清单）；不进 checkStatus/complete。
  recentRuns: z.object({
    runs: z.array(z.object({
      runId: z.string(),
      agentId: z.string(),
      state: z.enum([...RUN_STATES, "unknown"]),
      terminal: z.boolean(),
      updatedAt: z.string().datetime().nullable(),
      activityStatus: z.enum(ACTIVITY_STATUSES),
      activityBasis: z.enum(ACTIVITY_BASES),
    })),
    returnedCount: z.number().int(),
    truncated: z.boolean(),
    unresolvedCount: z.number().int(),
  }).strict().nullable().optional(),
  // 152 批（车道高峰）：北京"此刻"标签，与 lanes 同一次时钟读数（行内 peakNow
  // 与它同源）；lanes 不可用（worker 上下文/画像读不出）时同样 null。
  // holidaysRecognized 恒 false——法定节假日不识别、按工作日算（Owner 2026-11-26 定）。
  now: z.object({
    beijing: z.string().min(1).max(16),
    holidaysRecognized: z.literal(false),
  }).strict().nullable(),
  // 344 批：派工路线（与 wao lanes --json 的 lanePlan 同形同源）。子校验独立沉降：
  // 形状违约 → null + 一条观察，绝不连累预检其余各节（同 lanes 的纪律）。
  lanePlan: LANE_PLAN_OUTPUT.nullable(),
  observations: z.array(z.string().max(512)).max(64),
  warnings: z.array(z.string().max(512)).max(64),
  manualChecks: z.array(z.string().max(512)).max(32),
  checkStatus: z.object({
    workspace: z.enum(["observed", "warning", "unknown"]),
    workers: z.enum(["observed", "warning", "unknown"]),
    activeRuns: z.enum(["observed", "warning", "unknown"]),
  }).strict(),
  complete: z.boolean(),
}).strict();

export const LEAD_PREFLIGHT_ANNOTATIONS = {
  // 批 119（A3）：只读聚合——expectedWorkspaceRoot 只证明并读，不写任何状态。
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const LEAD_PREFLIGHT_DESCRIPTION =
  // 必须保留：advisory + not a gate（M12-10-G 钉）；分节独立沉降、原工具复验。
  // 描述先说 ownerRules 派发前先读与 costTier/use；字节未抬（1027→1024B）。
  "Advisory single-call preflight. lanes comes first: lanes.ownerRules is the Owner's " +
  "lane-selection rules — read before choosing a lane; workers[] carries backend/model/credentials, " +
  "certification (reliability evidence, not a recommendation order), costTier, use; active runs; " +
  "lane profiles (star ratings, not routing rules; wao lanes has full profiles). " +
  "detail=certificationEvidence adds per-seat evidence rows (advisory, never a gate); " +
  "optional recentRuns (limit ≤100, default 50; activeOnly = proven-active only) lists runs " +
  "— activityStatus unresolved (non-terminal, no fresh heartbeat) is never inferred failed/dead/stopped. " +
  "expectedWorkspaceRoot proves that project on the spot, scopes ONLY this call (call_target); " +
  "omitted → MCP roots / server config default. A failed proof returns its fixed refusal, " +
  "no project content. ADVISORY ONLY — not a gate: warnings are facts, never an auto-stop; " +
  "sections settle independently, re-verify via manualChecks. " +
  "`open item:` observation lines list what awaits Lead closeout.";

// ===== registerLeadPreflight(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerLeadPreflight(ctx) {
  const {
    register,
    registryPath,
    runDir,
    resolveWorkspaceBinding,
    resolveUserEnv,
    serverLanesDoc,
    runnerGoneProofCache,
    runnerGoneDeps,
    laneProfilesFn,
    workerContextFn,
    // 344 续修二：lanePlan 段的整段注入缝（server.js 不传——生产走聚合器默认路径；
    // 工具级测试经 registerLeadPreflight 的 ctx 回放，钉子校验的降级行为）。
    lanePlanFn,
    // 344 续修三：路线状态文件与快照文件的路径缝（同 laneProfilesFn 的模式——生产
    // 不传走聚合器缺省；测试注入临时夹具，绝不读本机真实文件）。
    routeStatePath,
    quotaSnapshotPath,
    getRegistryInventoryFn,
    getCertificationEvidenceFn,
    listRunsFn,
    runSummaryCache,
    leadPreflightRunnerGoneProbe,
    readRegistryFn,
    // 第 270 批：未收尾失败清单的常驻取数器（服务端持有，每项目一个读模型实例）。
    openFailuresFn,
  } = ctx;
  // M12-18: one cache instance per server. Handlers receive a facts reader
  // that serves the metadata-validated run facts; listRuns re-applies the
  // current binding, registry, knownAgentIds, heartbeat and filters against them per query.
  const summaryCache = runSummaryCache ?? createRunSummaryCache();
  const cachedRunFactsReader = (filePath) => summaryCache.read(filePath);
  // M12-25: the default inventory service is the PARTIAL projection — it returns
  // valid agents + bounded safe per-entry issues, so one malformed entry never
  // hides the healthy workers. (An injected getRegistryInventoryFn may return
  // either the legacy bare array or the {agents, issues, issuesTruncated} shape;
  // lead_preflight normalizes accordingly.) The strict
  // getRegistryInventory is still exported for CLI `registry list`/`validate`.
  const service = getRegistryInventoryFn ?? getRegistryInventoryWithIssues;
  // ADR-0032 修订（2026-09-22）：按需认证证据详情服务（与 CLI 共用同一判断）。
  const certEvidenceService = getCertificationEvidenceFn ?? getCertificationEvidenceInventory;
  const listRunsService = listRunsFn ?? listRuns;
  // TD-341：lead_preflight 的 runner 缺席证明探针注入缝（测试桩；缺省走共享
  // 证明入口，见 leadPreflight.js Section 3b）。
  const leadPreflightRunnerGoneProbeFn = leadPreflightRunnerGoneProbe;
  register(
    "lead_preflight",
    {
      description: LEAD_PREFLIGHT_DESCRIPTION,
      inputSchema: LEAD_PREFLIGHT_INPUT,
      outputSchema: LEAD_PREFLIGHT_OUTPUT,
      annotations: LEAD_PREFLIGHT_ANNOTATIONS,
    },
    async ({ expectedWorkspaceRoot, detail, recentRuns }) => {
      // M11-8A: advisory single-call preflight. 批 119（A3）：可选
      // expectedWorkspaceRoot 用 proveCallWorkspaceRoot 当场证明、只作用于这一
      // 次调用（source "call_target"）、不写任何共享状态（服务实例已无会话选择
      // 可写）。证明失败返回其固定文案，isError 且无 structuredContent——绝不
      // 回落到 roots/启动配置展示别的项目的运行、待办等内容。省略时按
      // MCP roots → 启动配置解析缺省绑定；解析器本身抛错时传 null，聚合器报
      // workspace=unknown（不伪造 known-unbound）。
      let workspaceBinding = null;
      if (expectedWorkspaceRoot !== undefined) {
        const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
        if (target.error) {
          return { isError: true, content: [{ type: "text", text: target.error }] };
        }
        workspaceBinding = { bound: true, source: "call_target", ...target.proof };
      } else {
        try {
          workspaceBinding = await resolveWorkspaceBinding();
        } catch {
          workspaceBinding = null;
        }
      }
      // 决定 0129：原 registry_list detail 的承接——仅在显式请求时读证据，且
      // 先于聚合器（证据服务抛错/形状违约 ⇒ 整次调用 fail-closed 到固定错误
      // 文本：请求了详情却静默省略，会被读成"查过了、没有证据行"（伪事实）；
      // 即便聚合器随后也失败，这一失败也如实上抛，不吞）。默认调用零额外读。
      // b158a 修复一：一次 preflight 恰读一次车道表（名册/认证证据/残留事实行共用）。
      const preflightLanesDoc = serverLanesDoc();
      // 一次 preflight 恰合成一个注册表读取结果：名册、认证明细与车道画像三条路径
      // 共用它（车道信息的唯一合成入口）。整个结果对象原样往下传——读取失败时
      // registry=null、laneFacts=带个人设定的降级句柄，服务/聚合器不再补读。
      // readRegistryFn 是叶层读取缝（与 readRegistry 同形状）；缺省=真实 readRegistry
      //（不能再包一层 readRegistryAttempt——那是结果对象的合成入口，不是叶层读取）。
      const readRegistryOfRequest = typeof readRegistryFn === "function" ? readRegistryFn : readRegistry;
      const registryAttempt = await readRegistryAttempt(registryPath, preflightLanesDoc, {}, readRegistryOfRequest);
      // 失败重放：服务/证据读取面拿到的是同一次失败，不再打开文件。
      const replayRegistryRead = async () => { throw registryAttempt.error ?? new Error("registry read failed"); };
      let certEvidence = null;
      if (detail === "certificationEvidence") {
        try {
          certEvidence = projectCertEvidenceRows(
            await certEvidenceService({
              registryPath,
              runDir,
              lanesMergeDoc: preflightLanesDoc,
              ...(registryAttempt.registry ? { registry: registryAttempt.registry } : { readRegistryFn: replayRegistryRead }),
            }),
          );
        } catch {
          return {
            isError: true,
            content: [{ type: "text", text: SERVICE_ERROR_TEXT }],
          };
        }
      }
      // M11-8A closeout (P3/truth): read the registry EXACTLY ONCE. Capture the
      // outcome (snapshot or failure) and pass a resolver that replays THAT
      // outcome — never lets the aggregator fall back to a second default read.
      // This prevents first-fail/second-success skew between workers and
      // knownAgentIds. b158a 修复一：一次 preflight 恰读一次车道表——名册/认证
      // 证据/残留事实行共用同一份（停用时事实行不给出）。
      let inventorySnapshot = null;
      let inventoryFailed = false;
      try {
        const rawSnapshot = await service({
          registryPath,
          runDir,
          userEnvReader: resolveUserEnv,
          lanesMergeDoc: preflightLanesDoc,
          // 已合成的句柄直接注入（默认服务复用它，不再读第二遍注册表）；句柄
          // 合成失败时重放同一次失败（服务不重开文件）。
          ...(registryAttempt.registry ? { registry: registryAttempt.registry } : { readRegistryFn: replayRegistryRead }),
        });
        // M12-25B: normalize through the SINGLE shared shape. Accepts the legacy
        // bare-array AND the partial {agents, issues, issuesTruncated} shapes;
        // THROWS on null/malformed → inventoryFailed (the aggregator then reports
        // workers=unknown, NEVER observed-empty). Idempotent, so the replayed
        // normalized snapshot is accepted as-is by the aggregator's normalize.
        inventorySnapshot = normalizeInventoryResult(rawSnapshot);
      } catch {
        inventoryFailed = true;
      }
      // M12-25: knownAgentIds derive from the VALID agents only (malformed
      // entries are not known agents). On failure knownAgentIds is [] (degraded
      // validation — run agentIds show as 'unknown'), which is NOT a workers
      // "observed" claim. The inventoryResolver replays the SAME normalized
      // snapshot — including its issues — so the aggregator threads them through
      // without a second read.
      const knownAgentIds = inventoryFailed ? [] : inventorySnapshot.agents.map((a) => a.id);
      // Replay the single outcome: success → return the normalized snapshot;
      // failure → throw (so the aggregator marks workers=unknown). Never
      // undefined (which would trigger a fallback re-read).
      const inventoryResolver = inventoryFailed
        ? async () => { throw new Error("registry snapshot failed"); }
        : async () => inventorySnapshot;
      let payload;
      try {
        payload = await aggregateLeadPreflight({
          workspaceBinding,
          registryPath,
          runDir,
          userEnvReader: resolveUserEnv,
          lanesMergeDoc: preflightLanesDoc,
          // 入口一次的读取结果整个往下传：名册取 registry、车道画像取 laneFacts
          // （读取失败时 laneFacts 是带个人设定的降级句柄）——聚合器不再补读。
          registryAttempt,
          getRegistryInventoryFn: inventoryResolver,
          // Server-build drift facts (the git subprocess lives in
          // serverBuildFacts.js; the aggregator only consumes the result).
          serverBuildFactsFn: readServerBuildFacts,
          // 0087: lane-profile injection seams (same pattern as
          // getRegistryInventoryFn — production defaults live in the
          // aggregator; tests replay synthetic projections/contexts).
          ...(typeof laneProfilesFn === "function" ? { laneProfilesFn } : {}),
          ...(typeof workerContextFn === "function" ? { workerContextFn } : {}),
          // 344 续修二：lanePlan 段的整段注入缝（与 laneProfilesFn 同一模式；生产
          // 缺省走聚合器的默认路径，测试经这里回放畸形 lanePlan 钉子校验的降级）。
          ...(typeof lanePlanFn === "function" ? { lanePlanFn } : {}),
          // 344 续修三：路线状态/快照文件路径缝（ctx 不传 = 聚合器缺省 = 生产路径）。
          ...(typeof routeStatePath === "string" && routeStatePath.length > 0 ? { routeStatePath } : {}),
          ...(typeof quotaSnapshotPath === "string" && quotaSnapshotPath.length > 0 ? { quotaSnapshotPath } : {}),
          listRunsFn: (workspaceBinding && workspaceBinding.bound)
            ? (args) => listRunsService({ ...args, knownAgentIds, readSummaryFn: cachedRunFactsReader })
            : undefined,
          // 决定 0129：按需 recentRuns 节（原 runs_list 的承接）——不传 = 聚合器
          // 不扫描、输出无该键；传了（哪怕 {}）= 请求，聚合器按 limit/activeOnly
          // 解析（limit 缺省 50、上限 100；activeOnly 先筛活动再截断）。
          ...(recentRuns !== undefined ? { recentRuns } : {}),
          // TD-341：runner 缺席证明（unresolved 候选 → open item 行）的读器、
          // 缓存与测试注入缝（preflight 级 probe 桩；缺省走共享证明入口）。
          runnerGoneDeps,
          runnerGoneCache: runnerGoneProofCache,
          ...(typeof leadPreflightRunnerGoneProbeFn === "function"
            ? { runnerGoneProbeFn: leadPreflightRunnerGoneProbeFn }
            : {}),
          // 第 270 批：未收尾失败清单——服务端持有的按项目取数器（读模型实例常驻，
          // 刷新一次就够；取数失败只省该行 + 一条观察）。
          ...(typeof openFailuresFn === "function" ? { openFailuresFn } : {}),
        });
        // 0087: settle the lanes section INDEPENDENTLY before the full output
        // validation — a projection that fails the sub-schema is nulled with
        // one bounded observation and must NEVER degrade the whole preflight
        // (the other sections are untouched; complete is not a lanes input).
        if (payload && payload.lanes != null) {
          const lanesCheck = LANES_PROJECTION_OUTPUT.safeParse(payload.lanes);
          if (!lanesCheck.success) {
            payload.lanes = null;
            if (Array.isArray(payload.observations) && payload.observations.length < 64) {
              payload.observations.push("lane profiles projection failed output validation — use wao lanes");
            }
          }
        }
        // 344 批：lanePlan 同一纪律——子校验不过置 null + 一条观察，绝不连累其余节。
        if (payload && payload.lanePlan != null) {
          const lanePlanCheck = LANE_PLAN_OUTPUT.safeParse(payload.lanePlan);
          if (!lanePlanCheck.success) {
            payload.lanePlan = null;
            if (Array.isArray(payload.observations) && payload.observations.length < 64) {
              payload.observations.push("lane plan failed output validation — use wao lanes");
            }
          }
        }
        // 决定 0129：请求了详情 ⇒ 证据行必在（读已成功；parse 的闭集校验兜底）。
        if (certEvidence != null) {
          payload.certificationEvidence = certEvidence;
        }
        // Validate AND return the parsed safe object — not the raw payload.
        // parse() with strict schemas strips any internal-only / unknown fields
        // so the Lead never sees fields that bypassed the output contract.
        payload = LEAD_PREFLIGHT_OUTPUT.parse(payload);
      } catch {
        // Even aggregate failure must NOT block independent tools, and must NOT
        // fake unknown as known-empty/false. Return null for unreadable sections
        // (fallback 键序同上：lanes 在前)。
        const fallback = {
          lanes: null,
          workspace: null,
          workers: null,
          // M12-25: no partial-inventory issues derivable on aggregate failure.
          registryIssues: [],
          registryIssuesTruncated: false,
          activeRuns: null,
          activeRunCount: null,
          activeRunsTruncated: false,
          unresolvedRunCount: null,
          // 0087: no lane profiles derivable on aggregate failure.
          // 152 批：now 与 lanes 同源——聚合失败同样 null（不单独读时钟）。
          // 344 批：lanePlan 同口径——聚合失败 null（键在场，绝不缺席伪装成没写）。
          now: null,
          lanePlan: null,
          observations: [],
          warnings: ["lead_preflight could not aggregate — retry this call; sections settle independently"],
          manualChecks: [
            "wao registry list — verify worker certification + credential availability",
            "wao runs list — verify the workspace binding and active runs independently",
          ],
          checkStatus: { workspace: "unknown", workers: "unknown", activeRuns: "unknown" },
          complete: false,
          // 决定 0129（会审修正）：请求了 recentRuns 就如实给 null（读不出），
          // 让 Lead 能区分"没请求"（键缺席）与"请求了但读不出"（null）。
          ...(recentRuns !== undefined ? { recentRuns: null } : {}),
        };
        // 请求了详情且证据已成功读出 ⇒ fallback 也如实带上（伪省略同样不可接受）。
        if (certEvidence != null) {
          fallback.certificationEvidence = certEvidence;
        }
        return {
          content: [{ type: "text", text: JSON.stringify(fallback) }],
          structuredContent: fallback,
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
      };
    },
  );
}
