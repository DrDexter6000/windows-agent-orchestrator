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
  appendLeadReminderLine,
  boundWorkspaceMismatchText,
  proveCallWorkspaceRoot,
} from "./shared.js";
import { getRunStatus } from "../../application/runStatus.js";
import { safeProjectAgentId } from "../../canonicalAgentId.js";
import { selectDrilldowns } from "../../application/runDrilldowns.js";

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
  // 生成类运行收口后的产出文件数（run.outputs；清单用 run_collect 取）；其余缺席。
  outputCount: z.number().int().nonnegative().optional(),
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

// ===== registerRunStatus(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunStatus(ctx) {
  const {
    register,
    runDir,
    runnerGoneProofCache,
    runnerGoneDeps,
    getRunStatusFn,
    leadReminder,
  } = ctx;
  const statusService = getRunStatusFn ?? getRunStatus;
  register(
    "run_status",
    {
      description: RUN_STATUS_DESCRIPTION,
      inputSchema: RUN_STATUS_INPUT,
      outputSchema: RUN_STATUS_OUTPUT,
      annotations: RUN_STATUS_ANNOTATIONS,
    },
    async ({ runId, expectedWorkspaceRoot }) => {
      // The entire service call + safe-payload construction + output-schema
      // validation are inside ONE try/catch. Any malformed service result or
      // schema mismatch must collapse to the fixed safe text — never leak the
      // SDK's detailed Output validation error (which can include field names,
      // expected types, or internal structure).
      try {
        // 批 119（A4）：带 expectedWorkspaceRoot 时先证明，服务在读转录后
        // fail-closed 核验归属；不带时按 runId 直读，逐字节不变。
        let authorizedWorkspaceRoot;
        if (expectedWorkspaceRoot !== undefined) {
          const target = proveCallWorkspaceRoot(expectedWorkspaceRoot);
          if (target.error) {
            return { isError: true, content: [{ type: "text", text: target.error }] };
          }
          authorizedWorkspaceRoot = target.proof.root;
        }
        // TD-341：runner 缺席证明 deps + 节流缓存注入（适配层接线）。前置筛选
        // 不过的运行零证明、字节不变。
        const status = await statusService({
          runId,
          runDir,
          ...(authorizedWorkspaceRoot !== undefined ? { authorizedWorkspaceRoot } : {}),
          runnerGoneDeps,
          runnerGoneCache: runnerGoneProofCache,
        });
        // Normalize timestamps defensively: a legacy/malformed transcript event
        // may have lastEventType present but lastEventTs null/NaN/non-string.
        // Incomplete pairs collapse to null rather than producing a payload that
        // would fail output-schema validation downstream.
        const lastEvent = isStringField(status.lastEventType) && isStringField(status.lastEventTs)
          ? {
              type: status.lastEventType,
              ts: status.lastEventTs,
              meaning: status.lastEventMeaning ?? null,
            }
          : null;
        const lastActivity = isStringField(status.lastActivityTs) && isStringField(status.lastActivityEventKind)
          ? {
              kind: status.lastActivityEventKind,
              ts: status.lastActivityTs,
              secondsSince: typeof status.secondsSinceActivity === "number" && Number.isFinite(status.secondsSinceActivity)
                ? status.secondsSinceActivity
                : null,
            }
          : null;
        // M12-17: normalize the stage defensively — a service value whose phase
        // is outside the closed set (or a missing/malformed stage object)
        // degrades to "unknown" with null age; it can never leak an unvalidated
        // string onto the wire or crash the strict output schema.
        const rawStage = status.executionStage;
        const executionStage =
          rawStage && typeof rawStage === "object" && EXECUTION_STAGES.includes(rawStage.phase)
            ? {
                phase: rawStage.phase,
                sinceTs: isStringField(rawStage.sinceTs) ? rawStage.sinceTs : null,
                secondsSince: typeof rawStage.secondsSince === "number" && Number.isFinite(rawStage.secondsSince)
                  ? rawStage.secondsSince
                  : null,
              }
            : { phase: "unknown", sinceTs: null, secondsSince: null };
        // TD-150 批B: normalize the scorecard summary defensively — a malformed
        // service value degrades to ABSENT (never null, never partial). The name
        // list keeps only usable strings; evidence/detail free text can never
        // ride along because no other field of the check is read.
        // TD-153 (2026-09-18) semantic tightening: bad SHAPES (non-array
        // failedChecks / non-string entries) still normalize per M4 above; a
        // WELL-FORMED string that is NOT a closed-set member (and a list
        // exceeding the catalog size) is NO LONGER silently passed through —
        // the strict output schema's enum + derived max below reject the parse
        // and the whole call collapses to STATUS_ERROR_TEXT. Drift defense
        // (TD-161 lesion family): no filtering-then-"complete", no truncation.
        const rawScorecard = status.scorecardSummary;
        const scorecardSummary =
          rawScorecard && typeof rawScorecard === "object" && !Array.isArray(rawScorecard)
            ? {
                passed: rawScorecard.passed === true,
                failedChecks: Array.isArray(rawScorecard.failedChecks)
                  ? rawScorecard.failedChecks.filter((n) => isStringField(n))
                  : [],
              }
            : undefined;
        const payload = {
          runId: status.runId,
          // M11-8B closeout: project agentId through the SSOT (closed-set).
          // A service value that is not a valid canonical id → "unknown".
          agentId: safeProjectAgentId(status.agentId),
          state: status.state,
          terminal: status.terminal,
          executionStage,
          lastEvent,
          lastActivity,
          ...(scorecardSummary ? { scorecardSummary } : {}),
          ...(isStringField(status.leadAdvisoryWire) ? { leadAdvisory: status.leadAdvisoryWire } : {}),
          ...(status.activitySummary ? { activitySummary: status.activitySummary } : {}),
          ...(Number.isInteger(status.outputCount) ? { outputCount: status.outputCount } : {}),
        };
        // M12-8B: bounded progressive-disclosure metadata — a pure function of
        // the already-projected machine facts (no extra reads, no semantics).
        // TD-150 批B: the scorecard fact joins the fact matrix — a visible
        // scorecard failure (warn-gate completed run) steers the drilldowns.
        payload.availableDrilldowns = selectDrilldowns("run_status", {
          state: payload.state,
          terminal: payload.terminal,
          scorecardFailed: payload.scorecardSummary?.passed === false,
          category: status.workerQuestion === true ? "worker_question" : null,
        });
        // M11-8B closeout: return the PARSED safe object. The strict output
        // schema is the trust boundary; a malformed service result (extra keys,
        // invalid agentId, bad types) collapses to the fixed safe text.
        const parsed = RUN_STATUS_OUTPUT.parse(payload);
        // 第 310 批：成功回执末尾附一次"等 Lead 收口"提醒。项目根只用本条 handler
        // 已经证明过的调用目标（带 expectedWorkspaceRoot 时）；按 runId 直读没有根，不附。
        const content = [{ type: "text", text: JSON.stringify(parsed) }];
        appendLeadReminderLine(content, { leadReminder, root: authorizedWorkspaceRoot });
        return {
          content,
          structuredContent: parsed,
        };
      } catch (e) {
        // 批 119（A4）：带 expectedWorkspaceRoot 时的归属拒绝专属固定文案
        //（服务 fail-closed 核验；不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: STATUS_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        // Redaction: fixed safe text. Covers service throw, malformed result,
        // and any payload/schema mismatch. Never surface err.message/path/secret
        // or SDK validation detail.
        return {
          isError: true,
          content: [{ type: "text", text: STATUS_ERROR_TEXT }],
        };
      }
    },
  );
}
