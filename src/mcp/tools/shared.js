// src/mcp/tools/shared.js
//
// TD-410（第 229 批）：跨工具共用的 schema、固定文案与纯投影（agentId 两种 wire 形状、
// 派发输入基座 DELIVERY_INPUT/RUN_DISPATCH_INPUT、workspace 绑定与 call target、
// drilldown/语义注记元数据、attention、隔离失败投影、六工具共用的 workspace
// mismatch 文案等）从 src/mcp/server.js 原样拆出（纯搬迁，行为不变）；
// server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  CONFIGURATION_STATUSES,
  AUTHENTICATION_STATUSES,
  ENTITLEMENT_STATUSES,
  LIVE_CHECK_STATUSES,
} from "../../application/registryInventory.js";
import { CERTIFICATION_REASON_CODES } from "../../application/certificationReasons.js";
import {
  MODEL_OVERRIDE_MAX,
  MODEL_OVERRIDE_WIRE_PATTERN,
  REASONING_EFFORTS,
} from "../../application/runDispatch.js";
import { WORKSPACE_MISMATCH_REASONS_TEXT } from "../../application/runWorkspaceOwnership.js";
import { DISPATCH_HOLD_MAX_CHARS } from "../../dispatchResolution.js";
import { join } from "node:path";
import {
  RUN_ATTENTION_SIGNAL_REASONS,
  RUN_ATTENTION_TEXT_CAP,
  RUN_ATTENTION_PATH_CAP,
  RUN_ATTENTION_SIGNAL_PATHS_CAP,
  ATTENTION_ID_PATTERN,
} from "../../application/runAttention.js";
import {
  DRILLDOWN_MAX_ENTRIES,
  DRILLDOWN_FIELD_MAX_LEN,
  DRILLDOWN_VIEWS,
  DRILLDOWN_COSTS,
  DRILLDOWN_TOOLS,
} from "../../application/runDrilldowns.js";
import {
  SEMANTIC_NOTE_MAX_ENTRIES,
  SEMANTIC_NOTE_FIELD_MAX_LEN,
  SEMANTIC_NOTE_MAX_DOES_NOT_MEAN,
  SEMANTIC_NOTE_ID_MAX_LEN,
  SEMANTIC_NOTE_ID_PATTERN,
} from "../../application/runSemanticsNotes.js";
import { proveWorkspace } from "../../application/workspaceBinding.js";
import { EXPECTED_GIT_HEAD_RE } from "../../application/workspaceExpectation.js";
import {
  OWNER_RULES_CAP,
  PROJECTION_ROWS_CAP,
  QUOTA_POOL_MAX_CHARS,
} from "../../application/leadPreflight.js";
import {
  RULES_HINT,
  RULES_RECEIPT_CAPACITY_REASON,
  RULES_UNAVAILABLE_REASON,
  BEIJING_LABEL_MAX_CHARS,
  PEAK_LANE_ID_MAX_CHARS,
} from "../../application/laneRules.js";
import { renderErrorText } from "../../safeText.js";
import {
  McpError,
  ErrorCode,
} from "@modelcontextprotocol/sdk/types.js";
import {
  VERIFICATION_TIMEOUT_MS_MIN,
  VERIFICATION_TIMEOUT_MS_MAX,
} from "../../delivery.js";
import { ISOLATION_VIOLATION_REASONS } from "../../diagnosis.js";
import { RECOVERY_CANDIDATE_KINDS } from "../../transcript.js";
import {
  UNKNOWN_AGENT_ID,
  CANONICAL_AGENT_ID_MAX,
  REAL_AGENT_ID_WIRE_PATTERN,
} from "../../canonicalAgentId.js";

// M11-8B final closeout: TWO distinct agentId schemas, both sourced from the
// SAME SSOT (no hand-maintained second regex anywhere). The split is expressed
// at the JSON-SCHEMA layer — it must NOT rely on zod .refine(), which JSON
// Schema serialization drops (that was the prior gap: both schemas serialized
// to the identical pattern, so the wire could not distinguish them).
//
//   REAL_AGENT_ID_SCHEMA — used by run_dispatch output. Uses REAL_AGENT_ID_
//     WIRE_PATTERN, whose negative lookahead `(?!unknown$)` structurally
//     rejects the literal "unknown" at the wire layer. A dispatch result is a
//     binding from the control plane: it MUST be a real canonical id.
//
//   READ_AGENT_ID_SCHEMA — used by run_status / run_await_result / run_collect
//     output.
//     A union of the REAL pattern and the literal sentinel. It serializes to
//     anyOf, so the wire visibly expresses "real id OR unknown". Read tools
//     return the sentinel when a transcript is corrupt/stale.
export const REAL_AGENT_ID_SCHEMA = z.string()
  .regex(new RegExp(REAL_AGENT_ID_WIRE_PATTERN))
  .min(1)
  .max(CANONICAL_AGENT_ID_MAX);

const REAL_AGENT_ID_BRANCH = z.string()
  .regex(new RegExp(REAL_AGENT_ID_WIRE_PATTERN))
  .min(1)
  .max(CANONICAL_AGENT_ID_MAX);

export const READ_AGENT_ID_SCHEMA = z.union([
  REAL_AGENT_ID_BRANCH,
  z.literal(UNKNOWN_AGENT_ID),
]);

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
  // from the SSOT import (no second list). .default(null): an injected/legacy
  // service entry without the field collapses to null (same accept-legacy
  // philosophy as normalizeInventoryResult) instead of failing the whole tool.
  certificationReasonCode: z.enum([...CERTIFICATION_REASON_CODES]).nullable().default(null),
  // TD-111: bounded ISO-8601 UTC timestamp of the worker's most recent
  // all-green case (certification freshness). null when never green / legacy.
  certificationLastHealthyAt: z.string().nullable().default(null),
  cwd: z.string(),
  // M11-11C: configured expert-session-reuse mode, nullable. Projects which
  // experts retain a provider-native conversation across turns for the current
  // Lead session + the call's target project. Closed set (today: "lead_workspace").
  sessionReuse: z.enum(["lead_workspace"]).nullable(),
  credentialAvailability: z.enum(["available", "missing", "not_required"]),
  missingCredentialEnvNames: z.array(z.string()).max(32),
  // M12-6 FR-02: strict provider readiness truth. 208 批：预检不做实时探测时，
  // 三个状态都是规范值（unknown/unknown/not_checked）的条目省略该字段——
  // credentialAvailability 在顶层已有，预检已有一条 observation 说明未做实时
  // 检查；服务给了非常规/残缺形状时才原样带（闭集校验照旧）。
  providerReadiness: PROVIDER_READINESS.optional(),
  // TD-283: the lane's Owner pause note (dispatchHold in config/lanes.json),
  // joined by lane id in the shared inventory service. null when the lane has
  // no hold or the lane table is unavailable. Bounded to the lanes.json
  // validation limit; advisory only — informs, never blocks.
  dispatchHold: z.string().max(DISPATCH_HOLD_MAX_CHARS).nullable().default(null),
});

// b158a 修复一：车道表不可用的具名拒绝文案（run_dispatch / run_continue /
// run_consult / run_stop 共用）——写原因码并指向 config/lanes.json，不回显表里
// 的值。识别 lane_merge_unavailable / lanes_merge_unavailable 两种拼写前缀。
export const LANES_MERGE_UNAVAILABLE_TEXT =
  "refused (lanes_merge_unavailable): the lane table config/lanes.json is missing, unreadable, "
  + "or invalid (structure or four-axes shape). Lane-keyed entries take their four axes "
  + "(backend / model.id / model.providerID / reasoning.effort) ONLY from the lane table — "
  + "WAO never falls back to stale private-registry values. Fix config/lanes.json and retry.";

// 旧格式注册表（车道键仍在 agents 里）在 MCP 派发/续修/会审/认证门上
// 给具名拒绝——原因码 + 迁移命令（不折成通用失败、不显示"没有认证记录"），绝不
// 回显注册表内容。迁移命令指向本安装默认文件；外来文件由 CLI/脚本的 `--registry`
// 处理（MCP 只服务默认注册表）。
export function registryMigrationRequiredTextOf(error) {
  // 文案按文件形状区分（旧格式→迁移命令；新格式撞名→改名），由
  // 合成器的单一错误构造函数给出；这里不再写死默认文件路径/迁移指引。
  return typeof error?.message === "string" && error.message.includes("registry_migration_required")
    ? error.message
    : null;
}

export function lanesMergeUnavailableTextOf(error) {
  if (typeof error?.message !== "string") return null;
  if (error.message.includes("lanes_merge_unavailable")) return LANES_MERGE_UNAVAILABLE_TEXT;
  return registryMigrationRequiredTextOf(error);
}

// run_dispatch input: agentId + prompt required; optional delivery block.
// Server-owned config (runDir, runId, cwd, isolate, requireCertified, timeouts)
// is never accepted — delivery.force-isolate is enforced by the service.
//
// M12-9 Package B: the inline verification requirement is NO LONGER enforced
// inside DELIVERY_INPUT itself. When an executionProfileId is selected the
// delivery carries NO inline verification (the profile supplies it), so the
// delivery block here is allowed to omit verification entirely. The XOR between
// "inline verification" and "a selected profile", and the "inline verification
// required when no profile" rule, are enforced ONE level up at RUN_DISPATCH_INPUT
// (and again by the shared resolver + prepareDeliveryRequest in the service).
// The max number of verification (setup OR assertion) commands a delivery may
// declare. Single SSOT: bounds DELIVERY_INPUT here AND the profile command-count
// projections in RUN_DISPATCH_CONTRACT_CHECK_OUTPUT, so the precheck cannot drift
// from what a delivery accepts.
export const DELIVERY_VERIFICATION_COMMANDS_MAX = 32;

export const DELIVERY_INPUT = z.object({
  // 第 135 批（决定 0130）：git_commit_v1 是唯一交付模式，schema 可省、缺省即它；
  // 显式给了别的值照旧在 wire 拒绝（prepareDeliveryRequest 同款闭集拒绝兜底）。
  mode: z.literal("git_commit_v1").optional(),
  allowedPaths: z.array(z.string().min(1).max(512)).min(1).max(64),
  verificationCommands: z.array(z.string().trim().min(1).max(512)).min(1).max(DELIVERY_VERIFICATION_COMMANDS_MAX).optional(),
  verificationUnavailableReason: z.string().trim().min(1).max(512).optional(),
  // M12-6 (FR-05): optional Lead-authored environment setup commands that run
  // sequentially BEFORE the assertion commands. Same shape rule as assertions;
  // may accompany either verificationCommands or verificationUnavailableReason.
  verificationSetupCommands: z.array(z.string().trim().min(1).max(512)).min(1).max(DELIVERY_VERIFICATION_COMMANDS_MAX).optional(),
  // M12-13: optional per-command execution timeout/budget (integer ms). Bounds
  // are the SHARED constants from delivery.js — the schema and the business
  // boundary cannot drift. Absent → default applies; a present out-of-bounds
  // value is rejected at the wire (zero dispatcher/run side effects).
  verificationTimeoutMs: z.number().int().min(VERIFICATION_TIMEOUT_MS_MIN).max(VERIFICATION_TIMEOUT_MS_MAX).optional(),
}).strict().refine(
  (d) => !d.verificationCommands || !d.verificationUnavailableReason,
  "cannot provide both verificationCommands and verificationUnavailableReason",
);

// M12-9 Package B: a profile id is a bounded free-form string here on purpose.
// KNOWN/UNKNOWN/conflict/non-delivery is decided by the shared resolver (the
// single source of truth), so an unknown id still reaches the in-place
// contract precheck and is refused as the contract-level code profile_unknown
// — NOT a hard schema rejection. The profile-vs-inline mutual
// exclusivity and the "delivery must declare verification when no profile is
// selected" rules are enforced in the run_dispatch HANDLER (via the shared
// resolver) BEFORE the dispatcher is called — they cannot live here as a
// top-level .refine(), because that breaks this schema's JSON-schema property
// serialization in tools/list (M9-2B-01). The handler enforces them with the
// fixed dispatch error, so the dispatcher call count stays 0 on any bad combo.

/**
 * TD-319：register 包装层——每个工具 handler 的错误文本输出口（导出仅为测试
 * 直接测包装逻辑；生产入口是 createWaoMcpServer 里的 register）。
 *   - handler 正常返回且 isError === true：content 里每个 type:"text" 项的
 *     text（字符串或行数组）经 renderErrorText 变成转义后的字符串；其余项与
 *     非错误结果原样返回（成功输出走 JSON.stringify，本就安全，不加这层）。
 *   - handler 抛错：SDK 1.29.0 会把 error.message 原样放进错误文本（dist/esm/
 *     server/mcp.js createToolError）；这里自己接住，返回与 SDK 同形的
 *     { content:[{type:"text",text}], isError:true }，text 经转义。唯一例外
 *     照 SDK：McpError 且 code === UrlElicitationRequired 时原样上抛。
 */
export async function withToolErrorTextEscape(handler, args, extra) {
  try {
    const result = await handler(args, extra);
    if (!result || result.isError !== true || !Array.isArray(result.content)) return result;
    return {
      ...result,
      content: result.content.map((item) => (
        item && item.type === "text"
          ? { ...item, text: renderErrorText(item.text) }
          : item
      )),
    };
  } catch (error) {
    if (error instanceof McpError && error.code === ErrorCode.UrlElicitationRequired) throw error;
    return { content: [{ type: "text", text: renderErrorText(error) }], isError: true };
  }
}

export const RUN_DISPATCH_INPUT = z.object({
  // 0045 §1.4 第 5 步：派发目标二选一闭集——{agentId} 或 {lane, role}（regex 非
  // enum：每机车道配置不进 wire，R3 auditor_claude 裁定）。选择器校验在 handler
  // （dispatchResolution 单一真相）；旧 {agentId} 调用字节不变。
  agentId: z.string().min(1).optional(),
  lane: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/).optional(),
  role: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,31}$/).optional(),
  prompt: z.string().min(1),
  delivery: DELIVERY_INPUT.optional(),
  // M12-6 (FR-03): optional workspace/head freeze. The Lead may pin dispatch to
  // the workspace's current head/dirty/root so a stale or wrong workspace is
  // rejected before any provider/transcript/worktree work. expectedGitHead is a
  // lowercase 7..64-hex literal (F3, 2026-10-08: short forms accepted — the
  // shared expectation SSOT matches them by PREFIX against the proven head, a
  // deliberately weakened assertion vs the full 40/64-hex exact form; regex
  // serializes to JSON Schema and rides this inputSchema);
  // expectedDirty is a boolean. expectedWorkspaceRoot is the dispatch
  // TARGET — optional HERE because run_dispatch_contract_check shares this
  // base object (its default binding is legal); run_dispatch itself registers
  // the DERIVED strict variant below with this field REQUIRED on the wire
  // (第 135 批) — proved via proveWorkspace; the session/MCP-root/
  // server-config binding is NOT consulted for the dispatch target. Absence
  // or an unprovable value refuses with a fixed text before any side effect.
  expectedGitHead: z.string().regex(EXPECTED_GIT_HEAD_RE).optional(),
  expectedDirty: z.boolean().optional(),
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
  // 第 165 批（TD-394）：correctable / continuable 不再是派发输入——所有后台运行
  // 的在途纠偏通道由后端能力推导；带交付的后台派发按决定 0133 的自动规则决定
  // 谱系根，回执的 continuable / continuableOff 如实回显。旧调用带这两个字段时
  // 由派发服务外的输入层（CLI 规格文件）明确拒绝；wire 不再声明它们。
  // Round 4 Bundle B: optional Lead read-only DECLARATION (advisory
  // observation, never a gate). true forces worktree isolation (TD-251 W1a:
  // non-reuse=ephemeral deferred release, reuse=persistent — decision 0057)
  // (a worktree-creation failure refuses the dispatch fail-closed), persists
  // exactly one run.read_only_declared durable fact, and makes run_activity
  // attach the advisory readOnlyObservation (tool-reported file_written
  // evidence — observed writes never stop or fail the run; final judgment
  // stays with the Lead). Mutually exclusive with the delivery block (the
  // handler refuses the combination with a fixed text + closed-set reason
  // code — NOT a top-level .refine(), which breaks tools/list JSON-schema
  // serialization per M9-2B-01). Default absent/false = byte-compatible.
  readOnly: z.boolean().optional(),
  // 0052 P0-3: optional Lead session-reset escape hatch for provider-session
  // reuse (lead_workspace). true forces a FRESH provider conversation (first
  // turn + generation bump) instead of resuming — the Lead's discretionary
  // poison-pill reset. Never bypasses busy (one active run per reuse identity
  // is Contract 6); no-op for delivery dispatches (always fresh by contract)
  // and continuable lineages (generation is lineage-scoped). Wire-surface
  // addition is deliberate (0052): the reuse turn decision changed shape, so
  // the Lead must be able to force a reset without waiting for a failed run.
  fresh: z.boolean().optional(),
  // M12-9 Package B: optional Lead-selected execution profile id. When set, the
  // delivery's verification (setup + assertion commands) comes from the frozen
  // trusted catalog (src/application/executionProfiles.js) instead of the inline
  // block. The profile supplies ONLY verification commands — it never selects a
  // worker, changes the prompt, infers/expands allowedPaths, sets continuable,
  // or sets expected workspace/head/dirty. Known/unknown/conflict is decided by
  // the shared resolver; this field is a bounded free-form string so an unknown
  // id reaches the in-place precheck as contract-level code profile_unknown.
  executionProfileId: z.string().trim().min(1).max(64).optional(),
  // R10-A (Owner 2026-08-17): optional per-dispatch model override — the MCP
  // counterpart of the CLI --model flag ("use codex-driven gpt-5.6-sol-xhigh
  // for THIS review dispatch"). One dispatch only; never persisted to the
  // registry; replaces only the registry model's `.id` (contextWindow /
  // providerID / variant survive — the service synthesizes, never swaps). The
  // pattern + max are the SAME SSOT constants the core validator uses
  // (runManager.js, re-exported through runDispatch.js), so the wire contract
  // and the service re-check cannot drift. A regex — not a .refine() — so the
  // constraint serializes into the tools/list JSON schema (M9-2B-01).
  // Mutually exclusive with provider-session reuse (reusable experts and
  // continuable lineages — refused by the service with the typed
  // ModelOverrideConflictError collapsed to its fixed text below); requireCertified
  // is server-owned false here, so the certified-conflict door is unreachable
  // over MCP by construction. The contract precheck intentionally
  // IGNORES the field (it advises on the delivery contract only).
  model: z.string().min(1).max(MODEL_OVERRIDE_MAX).regex(new RegExp(MODEL_OVERRIDE_WIRE_PATTERN)).optional(),
  // R11-1 (Owner 2026-08-17): optional per-dispatch reasoning effort override
  // — the MCP counterpart of the CLI --reasoning flag (composable with
  // `model`; the Owner scenario "gpt-5.6-sol + xhigh"). One dispatch only;
  // never persisted to the registry; replaces only the registry reasoning's
  // `.effort` (siblings survive — the service synthesizes, never swaps). The
  // enum is the SAME closed set the core validator uses (REASONING_EFFORTS,
  // registry.js → runManager.js → runDispatch.js re-export), serialized as a
  // zod enum — closed-set on the wire, stricter than a regex. The in-place
  // contract precheck intentionally IGNORES the field (it advises on the
  // delivery contract only — the same note as `model` above).
  // Mutually exclusive with provider-session reuse (refused by the service
  // with the typed ReasoningOverrideConflictError collapsed to its fixed text
  // below); requireCertified is server-owned false here, so the
  // certified-conflict door is unreachable over MCP by construction.
  reasoning: z.enum([...REASONING_EFFORTS]).optional(),
}).strict();

// 第 156 批：laneRules——Owner 规则入口 + "此刻"高峰快照（结构化；单一构造
// buildLaneRules 的产物）。上限全部取自 laneProfile SSOT（经 laneRules 转出），
// 两层不各写一份。208 批：规则全文不再随回执走——只给 ruleCount 与指针
// rulesHint（全文在 lead_preflight 的 lanes.ownerRules 或 wao lanes）；规则不可用
// 时 ruleCount:null + 闭集原因 rulesReason（绝不静默省略）。now=null 是整字段
// 降级（画像/车道表不可用）。peaks 两形：{pool,lanes,peakNow}=同池声明一致合并行、
// {lane,peakNow}=不一致/无池的逐车道行——peakNow 与 lanes 投影行同一格式。
// run_dispatch 与 run_consult 回执带；run_continue 不带（车道随谱系固定）。
const LANE_RULES_PEAK_NOW = z.object({
  state: z.enum(["peak", "off_peak"]),
  until: z.string().min(1).max(32),
  untilLocal: z.string().min(1).max(16),
}).strict();
export const LANE_RULES_OUTPUT = z.object({
  ruleCount: z.number().int().nonnegative().max(OWNER_RULES_CAP).nullable(),
  // 固定指针句（规则全文在 lead_preflight 的 lanes.ownerRules 或 wao lanes）。
  rulesHint: z.string().min(1).max(RULES_HINT.length).optional(),
  // 闭集：构造函数的固定"不可用"串，或会审回执容量的第二固定串（整份回执
  // 放不下此刻高峰快照时，now 置 null 并给具名原因）。
  rulesReason: z.enum([RULES_UNAVAILABLE_REASON, RULES_RECEIPT_CAPACITY_REASON]).optional(),
  now: z.object({
    beijing: z.string().min(1).max(BEIJING_LABEL_MAX_CHARS),
    holidaysRecognized: z.literal(false),
    peaks: z.array(z.union([
      z.object({
        pool: z.string().min(1).max(QUOTA_POOL_MAX_CHARS),
        lanes: z.array(z.string().min(1).max(PEAK_LANE_ID_MAX_CHARS)).min(1),
        peakNow: LANE_RULES_PEAK_NOW,
      }).strict(),
      z.object({
        lane: z.string().min(1).max(PEAK_LANE_ID_MAX_CHARS),
        peakNow: LANE_RULES_PEAK_NOW,
      }).strict(),
    ])).max(PROJECTION_ROWS_CAP),
  }).nullable(),
}).strict();

// ===== M12-8B: shared bounded progressive-disclosure metadata schema =====
//
// `availableDrilldowns` is the ADDITIVE metadata field carried by EXACTLY six
// tools (run_await_result, run_status, run_diagnose, run_collect, run_delivery,
// run_activity). It tells the Lead which safe observation tool can reveal more
// about the returned result — never auto-calls it, never makes a semantic
// decision, never advertises a destructive/mutating tool, and never contains
// transcript/provider/repository text (every string is static, chosen by
// src/application/runDrilldowns.js). Entry shape and bounds are built from the
// application module's exported closed sets + caps — schema parity is enforced
// by construction.
// M12-8B: readOnly is the truthful boolean per advertised tool — false for
// run_collect entries (one messages.collected audit append per call), true for
// the genuinely read-only observation tools. The array is bounded here by
// DRILLDOWN_MAX_ENTRIES; the serialized-size cap is enforced by the application
// selector (src/application/runDrilldowns.js), not by this schema.
const DRILLDOWN_ENTRY = z.object({
  tool: z.enum(DRILLDOWN_TOOLS),
  view: z.enum(DRILLDOWN_VIEWS),
  detail: z.string().min(1).max(DRILLDOWN_FIELD_MAX_LEN),
  purpose: z.string().min(1).max(DRILLDOWN_FIELD_MAX_LEN),
  reveals: z.string().min(1).max(DRILLDOWN_FIELD_MAX_LEN),
  cost: z.enum(DRILLDOWN_COSTS),
  readOnly: z.boolean(),
}).strict();

// 1..DRILLDOWN_MAX_ENTRIES: every selector returns at least one entry, so an
// empty list is a contract violation, never a legitimate result.
export const AVAILABLE_DRILLDOWNS = z.array(DRILLDOWN_ENTRY).min(1).max(DRILLDOWN_MAX_ENTRIES);

// M12-12: Self-Describing Results — the REQUIRED `semanticNotes` field carried
// by EXACTLY three standalone MCP success results (run_await_result,
// run_delivery, run_diagnose). Every note self-explains a CURRENT fact as plain
// English with the EXACT three-key shape { id, meaning, doesNotMean }: meaning is
// one deterministic factual sentence, doesNotMean is 0..2 deterministic factual
// non-implications. There is no `scope` and no per-entry semanticsRef; the detail
// URI is mechanical wao://semantics/{id}. Every string is static (chosen by
// src/application/runSemanticsNotes.js) — never transcript/provider/path/prompt/
// command/session text. The array is bounded here by SEMANTIC_NOTE_MAX_ENTRIES;
// the serialized-size cap (2048 bytes) is enforced by the application selector.
//
// `id` is a bounded SHAPE here — the frozen namespace pattern + a max length
// derived from the SSOT (SEMANTIC_NOTE_ID_PATTERN / SEMANTIC_NOTE_ID_MAX_LEN) —
// NOT the full catalog enum. Serializing a 33+-element zod enum once per output
// schema dominated the tools/list wire; the bounded shape keeps the wire small.
// The application SSOT (validateSemanticNote → ID_SET) remains the EXACT
// catalog-membership authority, and every selector only ever emits catalog ids,
// so a non-catalog-but-pattern-matching id can never reach a handler result. zod
// `.regex()` (not refine/superRefine) serializes to a JSON-Schema `pattern`.
const SEMANTIC_NOTE_ENTRY = z.object({
  id: z.string().min(1).max(SEMANTIC_NOTE_ID_MAX_LEN).regex(SEMANTIC_NOTE_ID_PATTERN),
  meaning: z.string().min(1).max(SEMANTIC_NOTE_FIELD_MAX_LEN),
  doesNotMean: z.array(z.string().min(1).max(SEMANTIC_NOTE_FIELD_MAX_LEN))
    .min(0).max(SEMANTIC_NOTE_MAX_DOES_NOT_MEAN),
}).strict();

// 1..SEMANTIC_NOTE_MAX_ENTRIES: every selector returns at least one note, so an
// empty list is a contract violation, never a legitimate result.
export const SEMANTIC_NOTES = z.array(SEMANTIC_NOTE_ENTRY).min(1).max(SEMANTIC_NOTE_MAX_ENTRIES);

// ===== 第 164 批（TD-139）：活动摘要与 attention =====
//
// `activitySummary` 是同一份可信快照上的少量事实：允许脱敏并截短的命令、相对
// 路径与 assistant 文本；仍禁止原始转录、工具输入/输出正文、绝对路径与凭据。
// 所有上限/闭集来自 src/application/runAttention.js —— schema 与投影不漂移。
const RUN_ATTENTION_RECENT_ENTRY = z.object({
  kind: z.string().min(1).max(64),
  text: z.string().max(RUN_ATTENTION_TEXT_CAP),
  exit: z.enum(["ok", "failed", "unknown"]).optional(),
}).strict();

const RUN_ATTENTION_COUNTS = z.object({
  commands: z.number().int().nonnegative(),
  toolErrorResults: z.number().int().nonnegative(),
  providerRetries: z.number().int().nonnegative(),
  filesWritten: z.number().int().nonnegative(),
}).strict();

export const RUN_ATTENTION_SIGNAL = z.object({
  reason: z.enum([...RUN_ATTENTION_SIGNAL_REASONS]),
  attentionId: z.string().regex(ATTENTION_ID_PATTERN),
  anchorSeq: z.number().int().nonnegative(),
  lastSeq: z.number().int().nonnegative(),
  count: z.number().int().nonnegative(),
  // Write-class-only facts: count is the full path total; paths is the bounded
  // display list (relative + redacted).
  paths: z.array(z.string().max(RUN_ATTENTION_PATH_CAP)).max(RUN_ATTENTION_SIGNAL_PATHS_CAP).optional(),
}).strict();

export const RUN_ATTENTION_SUMMARY = z.object({
  observedSeq: z.number().int().nonnegative(),
  elapsedSeconds: z.number().int().nonnegative(),
  quietSeconds: z.number().int().nonnegative().nullable(),
  counts: RUN_ATTENTION_COUNTS,
  filesWrittenPaths: z.array(z.string().max(RUN_ATTENTION_PATH_CAP)).max(RUN_ATTENTION_SIGNAL_PATHS_CAP).optional(),
  recent: z.array(RUN_ATTENTION_RECENT_ENTRY).max(3),
  signals: z.array(RUN_ATTENTION_SIGNAL),
  truncated: z.boolean(),
}).strict();

// F5 (2026-10-08 friction batch): 坏 cursor 专属拒绝文案。解码/校验路径抛出的
// CursorRejectedError（instanceof 分类，沿 run_activity M12-19 纪律——不透子类型：
// 过期/跨 run/被改不区分）折叠为 isError + 这条固定文案：静态恢复指引（第 1 页
// 重取、勿手工修改），不透原始 cursor、不透错误详情、零 structuredContent。
// 共享句由携带 cursor 的观察工具（run_collect / run_delivery_review /
// run_activity）的专属文案复用——单一常量，无多份漂移。
export const CURSOR_REJECTED_GUIDANCE =
  "cursor is invalid or expired — re-fetch from page 1 (call again without a cursor); " +
  "never hand-modify a cursor token";
// 0097 五′（2026-10-30 Lead 实遇：读一个属于另一工作树项目的运行时，run_activity
// 把归属拒绝折成了笼统的 "run_activity failed"）。按调用带目标根（或省略时的
// 解析绑定）的只读观察工具照 run_collect 的写法给同款固定文案——Lead 必须能分清
// "归属拒绝"与"一般失败"。单一构造器生成，各工具一份常量，不回显路径或 runId。
// run_status / run_diagnose 不带 expectedWorkspaceRoot 时不做归属核验（按 runId
// 直读，行为不变），带上后同样走此文案。
// 原因按 runWorkspaceOwnership.js 的六类拒绝逐类写（TD-324 起清单本体由该 SSOT
// 导出的 WORKSPACE_MISMATCH_REASONS_TEXT 单一持有，本构造器只拼前后缀）：不匹配
// （另一项目、子目录、非 Git 路径）、证明不了（相对或已消失的路径）、没有、重复、
// 缺 cwd、冲突（提交与开跑记下的 cwd 不一致）。换项目只对"属于另一个项目"有用，
// 所以写成条件句。
export const boundWorkspaceMismatchText = (tool) =>
  `${tool} refused: this run cannot be shown to belong to this call's workspace (expectedWorkspaceRoot when given, else the resolved binding) — ${WORKSPACE_MISMATCH_REASONS_TEXT}. `
  + "Read-only; nothing was written. If the run belongs to another project, "
  + "pass that project's root as expectedWorkspaceRoot and retry.";
// TD-224 (2026-10-08): compact too_large degradation guidance — the D1-D3
// discipline from the CLI --final marker (src/commands/observe.js), lifted to
// the MCP surface: static text (never interpolates run/worker content), names
// the runnable escape hatch WITHOUT the failing option (drop mode=compact),
// and teaches the mechanical chunk-reassembly rule. Attached by the handler
// ONLY when compactStatus === "too_large"; available/empty/full outputs carry
// no compactFallback field.
export const COLLECT_COMPACT_TOO_LARGE_GUIDANCE =
  "compact too_large: the last assistant message exceeds the 4000-char compact bound; " +
  "re-run run_collect without mode=compact (or with mode=full) and follow nextCursor across pages — " +
  "mechanical reassembly: concatenate an entry with continuation:true onto the previous entry; " +
  "an entry without continuation starts a new message";
const COMMIT_HASH_RE = /^[0-9a-fA-F]{40}$|^[0-9a-fA-F]{64}$/;
export const COMMIT_HASH_SCHEMA = z.string().regex(COMMIT_HASH_RE);
export const RECOVERY_CANDIDATE_KIND_SCHEMA = z.enum(RECOVERY_CANDIDATE_KINDS);
// M12-13: strict structured isolation-failure shape. Standalone run_delivery
// ONLY — the review bundle embeds RUN_DELIVERY_OUTPUT_BASE (strict), which must
// stay byte-identical and never acquire this field.
// M12-14: additive nullable `reason` — the closed-set containment-failure
// reason. The wire shape is a BOUNDED pattern (derived from the SSOT's
// event-kind namespaces + max length), NOT a serialized enum — the same
// wire-size discipline as the M12-12 semantic-note id shape. The application
// SSOT (ISOLATION_VIOLATION_REASONS) remains the EXACT membership authority:
// safeProjectIsolationFailure admits only exact members, so an
// absent/malformed/unknown reason always crosses the wire as null.
const ISOLATION_FAILURE_REASON_MAX_LEN = ISOLATION_VIOLATION_REASONS.reduce(
  (max, reason) => Math.max(max, reason.length),
  0,
);
const ISOLATION_FAILURE_REASON_KINDS = Object.freeze([
  ...new Set(ISOLATION_VIOLATION_REASONS.map((reason) => (
    reason.startsWith("write_intent_") ? "write_intent" : "file_written"
  ))),
]);
const ISOLATION_FAILURE_REASON_PATTERN = new RegExp(
  `^(${ISOLATION_FAILURE_REASON_KINDS.join("|")})_[a-z0-9_]+$`,
);
export const ISOLATION_FAILURE_REASON_SCHEMA = z.string()
  .max(ISOLATION_FAILURE_REASON_MAX_LEN)
  .regex(ISOLATION_FAILURE_REASON_PATTERN);

export const ISOLATION_FAILURE_SCHEMA = z.object({
  code: z.literal("workdir_escape"),
  reason: ISOLATION_FAILURE_REASON_SCHEMA.nullable(),
}).strict();

// ===== TD-241 C2b：pending 回执的闭集指引（kimi+opus 裁定会审
// consult_20261009081329035swaqvc；opus 新发现 + Lead 复核）=====
// pending 回执走**成功面**——"去轮询/勿重入"指引原只放 text，而探针实测
// claude 模型在成功面只见 structuredContent（text 被宿主丢弃）→ 指引对
// claude 失明；reverify 工具描述又写 "reentrant — retries converge"，模型
// 极易直接重调触发重复验证。修法=闭集指引数组进 structuredContent（text
// 原文保留，两通道同源枚举不漂移）。可选字段：settled 结果缺席。
export const DELIVERY_PENDING_GUIDANCE = Object.freeze([
  "poll_run_delivery_with_waitMs_for_settled_outcome",
  "do_not_reenter_reentry_reexecutes_verification",
]);

// ===== workspace binding / per-call target constants =====
// 批 119：MCP 绑定状态查询与会话级项目选择两个工具已真删除（Owner 批准的减面）。
// 绑定事实只在带调用目标的工具回执与 lead_preflight.workspace 里投影；
// 每实例共享的会话选择不复存在。

export const WORKSPACE_NOT_BOUND_TEXT = "workspace not bound: pass expectedWorkspaceRoot for this call, configure --workspace-root, or provide exactly one MCP root";

// A call that starts workers or writes transcripts takes its target
// ONLY from the call's own expectedWorkspaceRoot argument — never from the
// MCP roots or server config (those remain the default scope for read-only
// tools). Fixed refusal copy naming what to pass; the
// refusal happens in the HANDLER (not as a schema-required field) because the
// shared schemas must stay omit-tolerant for the tools that ignore the field.
const CALL_TARGET_REQUIRED_TEXT =
  "workspace target required: pass expectedWorkspaceRoot with the absolute path of this " +
  "project's Git worktree top-level. This call's target comes only from that argument — " +
  "the session/workspace binding is not used as a fallback. Retry with expectedWorkspaceRoot set.";
const CALL_TARGET_INVALID_TEXT =
  "workspace target invalid: expectedWorkspaceRoot must be an absolute path to a canonical " +
  "Git worktree top-level (a subdirectory of a repo is rejected). Re-check the project root " +
  "and retry.";

/**
 * Prove a per-call workspace target. Returns
 * { proof: { root, gitHead, dirty } } (proveWorkspace SSOT — canonical Git
 * top-level only), or { error } with a fixed refusal text when the argument is
 * missing or cannot be proven. Never falls back to any binding source and never
 * mutates session state.
 * @param {unknown} expectedWorkspaceRoot
 * @returns {{proof: {root: string, gitHead: string, dirty: boolean}} | {error: string}}
 */
export function proveCallWorkspaceRoot(expectedWorkspaceRoot) {
  if (typeof expectedWorkspaceRoot !== "string" || expectedWorkspaceRoot.length === 0) {
    return { error: CALL_TARGET_REQUIRED_TEXT };
  }
  try {
    return { proof: proveWorkspace(expectedWorkspaceRoot) };
  } catch {
    return { error: CALL_TARGET_INVALID_TEXT };
  }
}
