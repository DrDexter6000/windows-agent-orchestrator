// src/mcp/tools/run_correct.js
//
// TD-410（第 229 批）：run_correct（唯一纠偏入口）的输入/输出 schema 与固定文案。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import { CONTINUE_REJECTION_REASONS } from "../../application/runContinue.js";
import {
  CORRECTION_OUTCOMES,
  CORRECTION_REJECTION_REASONS,
  CORRECTION_ID_PATTERN,
  CORRECTION_ID_MAX_LEN,
  CORRECTION_PROMPT_MAX_LEN,
  STOP_REFUSAL_CODES,
} from "../../application/runCorrection.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";

// ===== run_correct (M12-16 / 第 165 批 TD-394: the ONE correction entry) =====
//
// One tool, three paths:
//   - a run with a live in-flight correction channel (derived from the backend
//     capability at dispatch): queue a follow-up user turn to the RUNNING worker
//     via stdin (one live stream-json process);
//   - a run without that channel: refuse `not_correctable` and point at the one
//     exit — stopThenContinue:true + observedSeq stops the run and continues it
//     in ONE call (stop first only after a read-only eligibility preflight);
//   - a terminal run: refuse `terminal_run` and point at run_continue.
// WAO is a deterministic transport: "queued" proves a durable append,
// "delivered" (visible later via run_activity) proves bytes reached the provider
// stdin — NEITHER proves the model executed the turn (queued ≠ delivered ≠
// executed). The prompt is accepted here, persisted as the bounded queue
// payload, and NEVER returned through this safe query surface.

export const CORRECT_ERROR_TEXT = "run_correct failed";

// run_correct input: the running run to correct + a stable id + the correction
// prompt. correctionId is 1..64 chars over the safe closed alphabet
// [A-Za-z0-9_-] (regex serializes to JSON Schema); prompt is 1..15000 chars
// (bounded queue payload). stopThenContinue/observedSeq are the explicit
// stop-then-continue request (same observedSeq semantics as run_stop;
// cross-field rule enforced in the HANDLER, not as a top-level .refine()).
// runDir/registry/workspace are server-owned (never model-supplied).
export const RUN_CORRECT_INPUT = z.object({
  runId: z.string().min(1),
  correctionId: z.string().min(1).max(CORRECTION_ID_MAX_LEN).regex(CORRECTION_ID_PATTERN),
  // 第 165 批（TD-394）：prompt 只写这一轮要纠正或补充的内容——会话保留原任务
  // 与上下文；先停再续的续派沿用上一轮的交付合同。
  prompt: z.string().min(1).max(CORRECTION_PROMPT_MAX_LEN).describe(
    "Only write what this turn should correct or add; the session keeps the original task "
    + "and context; the stop-then-continue turn inherits the previous turn's delivery contract.",
  ),
  stopThenContinue: z.boolean().optional(),
  observedSeq: z.number().int().nonnegative().optional(),
  // per-call target (proved; the run must belong to it — the default binding
  // is not consulted). 第 135 批：wire 必填（schema 标 required）。
  expectedWorkspaceRoot: z.string().min(1).max(1024),
}).strict();

// The stop receipt the stop-then-continue path adds (null when it was not
// attempted). `refusal` is a bounded closed-set code from the stop service.
const RUN_CORRECT_STOP = z.object({
  requested: z.literal(true),
  verified: z.boolean(),
  refusal: z.enum(STOP_REFUSAL_CODES).nullable(),
}).strict();

// run_correct output: one strict object with a closed-set outcome that spans the
// queued (just-appended), pending (idempotent re-queue of an existing request),
// delivered, rejected variants, and the stop-then-continue outcomes
// (continued = stopped AND continued; stopped_not_continued = stopped but the
// continuation was refused afterwards). Rejection carries a closed-set reason.
// The prompt, session id, workspace path, PID, provider name, and argv are NEVER
// surfaced — only the safe status. `delivered` is reported when a prior call was
// already delivered (or transitively reached delivery); the runner, not this tool,
// performs delivery. The 第 165 批 fields are null when not applicable.
export const RUN_CORRECT_OUTPUT = z.object({
  runId: z.string(),
  correctionId: z.string(),
  outcome: z.enum(CORRECTION_OUTCOMES),
  // null iff outcome !== "rejected".
  reason: z.enum(CORRECTION_REJECTION_REASONS).nullable(),
  stop: RUN_CORRECT_STOP.nullable(),
  childRunId: z.string().nullable(),
  continueRejectionReason: z.enum(CONTINUE_REJECTION_REASONS).nullable(),
  stopThenContinue: z.enum(["not_needed", "performed", "refused_before_stop"]).nullable(),
  // 第 165 批：两个拒绝出口的固定下一步（not_correctable / terminal_run）。
  nextStep: z.string().max(LEAD_ADVISORY_WIRE_MAX_LEN).optional(),
}).strict();

// run_correct is NOT read-only: the in-flight path appends one bounded request;
// the explicit stopThenContinue path STOPS the run and starts a continuation
// child, so it is destructive and NOT idempotent. That path is not replayed from
// scratch on a retry: while run.correction_continued is durable, a same-id retry
// replays the same `continued` receipt (same childRunId); a terminal parent
// without that record gets terminal_run. Workspace-bound, open world.
export const RUN_CORRECT_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const RUN_CORRECT_DESCRIPTION =
  // 必须保留：queued 只证明请求已持久写入（queued ≠ delivered ≠ executed；
  // 投递在之后、可能失败，看 run_activity 的 delivered/delivery_failed）、
  // never auto-* 边界、prompt 永不回显；第 165 批的 stopThenContinue 语义与非
  // 幂等性。TD-401：措辞必须说代码实际做的——先停再续成功且
  // run.correction_continued 已落盘时，同 id 重试原样回报 continued 与同一个
  // childRunId；没有这条记录、父已终态时才是 terminal_run（见
  // src/application/runCorrection.js）。expectedWorkspaceRoot 的 Git 校验只能在
  // 说明里声明（schema 只声明字符串）。
  "Send ONE Lead-authorized correction turn to a run. With a live in-flight channel " +
  "(backend permitting) it appends one follow-up turn durably; queued means only the " +
  "request is durably written — not delivered, NOT model-executed; provider delivery " +
  "happens later and may fail; run_activity shows delivered/delivery_failed. Without " +
  "that channel, pass stopThenContinue:true with observedSeq to stop and continue the " +
  "run in the SAME call (after a read-only continuation preflight); that path is NOT " +
  "idempotent — a same-id retry replays the durable receipt (same childRunId), while a " +
  "terminal run without one gets terminal_run. expectedWorkspaceRoot (absolute Git " +
  "worktree top-level; the run must belong to it). WAO never " +
  "auto-stops/retries/re-scopes/accepts; the prompt is never returned.";
