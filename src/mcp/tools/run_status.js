// src/mcp/tools/run_status.js
//
// TD-410（第 229 批）：run_status 的输入/输出 schema、固定文案与 payload 字段规范化辅助 isStringField。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { EXECUTION_STAGES } from "../../application/runStageProjection.js";
import { SCORECARD_CHECK_NAMES } from "../../scorecard.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";
import {
  READ_AGENT_ID_SCHEMA,
  RUN_ATTENTION_SUMMARY,
  AVAILABLE_DRILLDOWNS,
  boundWorkspaceMismatchText,
} from "./shared.js";

/**
 * Defensive field check for run_status payload normalization: a field counts as
 * a usable string only if it is a non-empty finite string. null/undefined/NaN/
 * empty all fail, collapsing incomplete event/activity pairs to null.
 * @param {unknown} v
 * @returns {boolean}
 */
export function isStringField(v) {
  return typeof v === "string" && v.length > 0;
}

// Fixed safe text for run_status failure. Never concatenates dynamic content.
export const STATUS_ERROR_TEXT = "run_status failed";

// run_status input: only runId, plus the optional per-call target (batch 119 A4):
// when expectedWorkspaceRoot is supplied it is proved and the run's ownership is
// verified fail-closed; when omitted the read stays the legacy direct-by-runId
// path, byte-for-byte unchanged. runDir is server-owned; a model cannot override it.
export const RUN_STATUS_INPUT = z.object({
  runId: z.string().min(1),
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
}).strict();

// run_status output: safe machine fields, plus the optional activitySummary.
// Allowed in summary text: redacted/truncated commands, relative paths and
// assistant message text (same redaction path as run_activity). Still forbidden:
// raw transcript, tool input/output bodies, absolute paths, credentials.
export const RUN_STATUS_OUTPUT = z.object({
  runId: z.string(),
  agentId: READ_AGENT_ID_SCHEMA,
  state: z.string(),
  terminal: z.boolean(),
  // M12-17: submitted-stage execution semantics — closed-set phases derived
  // from the runStageProjection.js SSOT (z.enum(EXECUTION_STAGES)), so the
  // wire can NEVER carry a phase the projector cannot produce. sinceTs is the
  // raw ts of the stage-establishing event, secondsSince the deterministic
  // rounded age; both null when unknowable.
  executionStage: z.object({
    phase: z.enum(EXECUTION_STAGES),
    sinceTs: z.string().nullable(),
    secondsSince: z.number().nullable(),
  }).strict(),
  lastEvent: z.object({
    type: z.string(),
    ts: z.string(),
    meaning: z.enum(["runtime_quiet_verified", "runtime_quiet_unverified"]).nullable(),
  }).nullable(),
  lastActivity: z.object({
    kind: z.string(),
    ts: z.string(),
    secondsSince: z.number().nullable(),
  }).nullable(),
  // TD-150 批B: OPTIONAL scorecard visibility — the latest bound scorecard.checked
  // projected to { passed, failedChecks }. failedChecks carries CHECK NAMES only
  // (the projection reads c.name and nothing else), never evidence/detail free
  // text. ABSENT (never null) when the run has no scorecard.checked event, so
  // every pre-existing output shape stays byte-identical.
  // TD-153 (2026-09-18, schema narrowing): failedChecks is the FULL closed-set
  // enum + a ceiling derived from the catalog — same shape as the precheck's
  // issueCodes closed set. NOT a shape-only bounded string: n=6 is
  // a small closed set, the repo norm for those is a full enum (semanticNotes is
  // the documented catalog-scale exception). Every member is ≤16 chars
  // ("hasAssistantText" is the longest), so enum membership bounds item length
  // by construction — no separate per-item cap. A non-member name or an
  // oversized list is rejected by the .parse() in the handler and collapses to
  // STATUS_ERROR_TEXT — never truncated, never filtered-then-returned-as-
  // "complete".
  scorecardSummary: z.object({
    passed: z.boolean(),
    failedChecks: z.array(z.enum([...SCORECARD_CHECK_NAMES])).max(SCORECARD_CHECK_NAMES.length),
  }).strict().optional(),
  // 决定 0068（Owner 2026-10-12）：OPTIONAL advisory——未到终态且转录里 ≥30 分钟
  // 没有新的动作或正文时在场，其余缺席（既有形状逐字节不变）。固定英文模板 +
  // 整数 + 闭集标签（runQuietAdvisory.js），不含转录文本。只陈述事实与出口：
  // 去留由 Lead 决定，WAO 不据此做任何动作。
  leadAdvisory: z.string().max(LEAD_ADVISORY_WIRE_MAX_LEN).optional(),
  // 第 164 批：非终态且快照可信时的活动摘要；其余缺席（既有键集合不变）。
  activitySummary: RUN_ATTENTION_SUMMARY.optional(),
  // M12-8B: REQUIRED bounded progressive-disclosure metadata (see
  // AVAILABLE_DRILLDOWNS). Only the standalone observation outputs expose it;
  // the delivery BASE shape deliberately does not carry the field.
  availableDrilldowns: AVAILABLE_DRILLDOWNS,
}).strict();

export const RUN_STATUS_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_STATUS_DESCRIPTION =
  "Point-in-time status of a run: state, terminal flag, last event / last worker activity " +
  "timestamp and age; non-terminal runs also carry a bounded activitySummary (redacted, " +
  "truncated commands and relative paths; signals cover read-only writes and non-git-ignored " +
  "outside paths; never raw transcript, tool input/output, absolute paths or credentials). " +
  "Read-only. Optional expectedWorkspaceRoot " +
  "(absolute Git worktree top-level): when given, the run must belong to it or the call is " +
  "refused; when omitted the read is direct by runId.";

// 批 119（A4）：run_status / run_diagnose 带调用目标根时的归属拒绝专属文案
//（同款构造器；不带该参数时两工具按 runId 直读，无此分支）。
export const STATUS_WORKSPACE_MISMATCH_TEXT = boundWorkspaceMismatchText("run_status");
