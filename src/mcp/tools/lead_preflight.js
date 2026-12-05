// src/mcp/tools/lead_preflight.js
//
// TD-410（第 229 批）：lead_preflight（只读聚合预检）的输入/输出 schema、certificationEvidence 行投影与文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  REGISTRY_ISSUE_CODES,
  REGISTRY_ISSUES_CAP,
  CERT_EVIDENCE_APPLICABILITY,
  CERT_LEDGER_SOURCE_STATES,
} from "../../application/registryInventory.js";
import {
  ACTIVITY_STATUSES,
  ACTIVITY_BASES,
} from "../../application/runList.js";
import { DISPATCH_HOLD_MAX_CHARS } from "../../dispatchResolution.js";
import { join } from "node:path";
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
} from "../../application/leadPreflight.js";
import { RUN_STATES } from "../../transcript.js";
import { AGENT_ENTRY } from "./shared.js";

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
  scale: z.string().min(1).max(SCALE_MAX_CHARS),
  // 0097: Owner-given relative cost scale note + ordered Owner policy rules
  // (earlier wins; full text lives HERE only). null = missing/degraded at the
  // app layer — reported there as an observation, never faked here.
  costTierScale: z.string().min(1).max(COST_TIER_SCALE_MAX_CHARS).nullable(),
  ownerRules: z.array(z.string().min(1).max(OWNER_RULE_MAX_CHARS)).max(OWNER_RULES_CAP).nullable(),
  // 222 批：共用额度的固定说明（同池共用的后果，派发前看得见）——固定句，
  // 单一文本在 laneProfile SSOT（经聚合器转出），上界取常量长度；lanes 为
  // null（worker 上下文等）时随子对象一起缺席。
  quotaPoolNote: z.string().min(1).max(QUOTA_POOL_NOTE.length),
  // 208 批：细节出口指针（"完整画像…见 wao lanes"）——固定句，上界取常量长度。
  detail: z.string().min(1).max(LANE_DETAIL_POINTER.length),
  dimensionLabels: z.object({
    research: z.string().max(32),
    code: z.string().max(32),
    review: z.string().max(32),
    design: z.string().max(32),
    longHorizon: z.string().max(32),
    writing: z.string().max(32),
    visual: z.string().max(32),
  }).strict(),
  rows: z.array(z.object({
    id: z.string().max(64),
    family: z.string().max(32),
    costTier: z.number().positive().max(COST_TIER_MAX).nullable(),
    // 152 批（车道高峰）：声明了合法 peak 的行带"此刻"（北京时间）状态与下一
    // 边界——WAO 只报世界现状，不算"该派谁"。untilLocal 同一天不带星期、跨天
    // 带星期（显示规则单一归宿 laneProfile.peakNowAt）；长度是宽裕的 wire 上限
    //（值由该函数生成，非磁盘自由文本）。无 peak 的行不带该键。
    peakNow: z.object({
      state: z.enum(["peak", "off_peak"]),
      until: z.string().min(1).max(32),
      untilLocal: z.string().min(1).max(16),
    }).strict().optional(),
    ratings: z.object(Object.fromEntries(RATING_DIMENSIONS.map((d) => [
      d,
      LANE_RATING_CELL_OUTPUT.optional(),
    ]))).strict(),
    ratingsState: z.enum([...RATINGS_STATES]),
    reviewReasons: z.array(z.string().max(REVIEW_REASON_MAX_CHARS)).max(REVIEW_REASONS_CAP),
    // 208 批：注意事项条数（0 也写）；原文只在 wao lanes。
    caveatCount: z.number().int().nonnegative(),
    // 153 批：额度池名（同名车道共用一份额度——一条限流或用尽时同池车道多半
    // 也不行）。null = 画像没给，不造默认值；上限 = laneProfile SSOT 同一常量。
    quotaPool: z.string().min(1).max(QUOTA_POOL_MAX_CHARS).nullable(),
    dispatchHold: z.string().max(DISPATCH_HOLD_MAX_CHARS).nullable(),
    contextWindowTokens: z.number().int().positive(),
    imageInput: z.boolean(),
    // 0089 §1（2026-10-30 起）：能否原生理解视频（kimi 是唯一 true 车道——
    // 其他车道要先抽帧截图；决定 0098 同批）。
    videoInput: z.boolean(),
  }).strict()).max(PROJECTION_ROWS_CAP),
}).strict();

export const LEAD_PREFLIGHT_OUTPUT = z.object({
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
  // 0087: compact lane-profile projection (per-dimension star ratings with
  // basis). null in a worker context, when unreadable, or when the independent
  // sub-schema validation below failed — advisory reference data only, never
  // part of checkStatus/complete. Bounds = the LANES_PROJECTION_OUTPUT SSOT.
  lanes: LANES_PROJECTION_OUTPUT.nullable(),
  // 152 批（车道高峰）：北京"此刻"标签，与 lanes 同一次时钟读数（行内 peakNow
  // 与它同源）；lanes 不可用（worker 上下文/画像读不出）时同样 null。
  // holidaysRecognized 恒 false——法定节假日不识别、按工作日算（Owner 2026-11-26 定）。
  now: z.object({
    beijing: z.string().min(1).max(16),
    holidaysRecognized: z.literal(false),
  }).strict().nullable(),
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
  // unboundReason 的语义（闭集恢复事实）只在这里的 workspace 一节陈述。
  // 决定 0113：open item 观察行一句话（行本体由 leadOpenItems.js 生成）。
  // 决定 0129：workers 全量条目 + detail/recentRuns 两个可选输入各一句。
  "Advisory single-call preflight: workspace binding, full worker entries (backend, " +
  "model, certification, credentials, dispatchHold), active runs, lane profiles " +
  "(per-dimension star ratings, not routing rules; wao lanes has full profiles). " +
  "Optional detail=certificationEvidence adds per-seat evidence rows (advisory, never " +
  "a gate); optional recentRuns (limit 1..100, default 50; activeOnly keeps proven-active " +
  "runs, filter first then truncate) lists runs — activityStatus " +
  "unresolved (non-terminal, no fresh heartbeat) is never inferred failed/dead/stopped. " +
  "Optional expectedWorkspaceRoot proves that project on the spot and " +
  "scopes ONLY this call (source call_target; no shared session state); when omitted " +
  "the default binding falls back to MCP roots / server config. A failed proof " +
  "returns its fixed refusal text with NO project content. ADVISORY ONLY — not a " +
  "gate: warnings are facts, never an auto-stop; sections settle independently, " +
  "re-verify via manualChecks. `open item:` observation lines list what awaits " +
  "Lead closeout (unsettled deliveries, reclaimable worktrees/branches, feedback " +
  "inbox) with the next command.";
