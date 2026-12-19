// src/mcp/tools/run_delivery.js
//
// TD-410（第 229 批）：run_delivery（只读交付查询）的输入/输出 schema、安全投影与 payload 组装。从 src/mcp/server.js 原样拆出（纯搬迁，
// 行为不变）；server.js 经 import 使用，导出面不变。

import { z } from "zod";
import {
  DELIVERY_READINESS_STATES,
  DELIVERY_WAIT_MS_MIN,
  DELIVERY_WAIT_MS_MAX,
  DELIVERY_VERIFICATION_STATUSES,
  DELIVERY_VERIFICATION_FAILURE_CODES,
  DELIVERY_ACCEPTANCE_STATUSES,
  DELIVERY_DECISION_TYPES,
  getRunDelivery,
  getRunDeliveryReadiness,
} from "../../application/runDelivery.js";
import {
  ADOPTION_STATUSES,
  ADOPTION_UNCHECKED_REASONS,
  ADOPTION_COMMITS_CAP,
} from "../../application/adoptionQuery.js";
import { REVERIFY_REASONS } from "../../application/runDeliveryReverify.js";
import {
  projectDeliveryChangedPaths,
  CHANGED_PATHS_LIMIT,
  validateProjectedPath,
} from "../../application/deliveryReview.js";
import { INVENTORY_PATHS_LIMIT, computeCandidateInventory } from "../../application/candidateInventory.js";
import { describePendingVerificationGate } from "../../application/verificationGateView.js";
import { buildNextStep } from "../../application/runNextStep.js";
import { isValidRunId } from "../../delivery.js";
import { LEAD_ADVISORY_WIRE_MAX_LEN } from "../../application/runQuietAdvisory.js";
import { selectDrilldowns } from "../../application/runDrilldowns.js";
import { selectSemanticNotes } from "../../application/runSemanticsNotes.js";
import {
  PACKAGING_FAILURE_CODES,
  UNKNOWN_PACKAGING_CODE,
} from "../../deliveryFailureCodes.js";
import { ISOLATION_VIOLATION_REASONS } from "../../diagnosis.js";
import { RUN_STATES } from "../../transcript.js";
import { WORKER_QUESTION_KINDS } from "../../application/roleContract.js";
import { createSecretRedactor } from "../../secretRedaction.js";
import {
  boundWorkspaceMismatchText,
  COMMIT_HASH_SCHEMA,
  RECOVERY_CANDIDATE_KIND_SCHEMA,
  AVAILABLE_DRILLDOWNS,
  SEMANTIC_NOTES,
  ISOLATION_FAILURE_SCHEMA,
  WORKSPACE_NOT_BOUND_TEXT,
  appendLeadReminderLine,
} from "./shared.js";

// ===== run_delivery (read-only query) constants =====

export const DELIVERY_QUERY_ERROR_TEXT = "run_delivery failed";
// 0097 五′：归属拒绝专属固定文案（wait 路径的归属核验在 getRunDeliveryReadiness
// 内 fail-closed；即时路径的候选盘点失败已收敛为 null，不经此分支）。
export const DELIVERY_QUERY_WORKSPACE_MISMATCH_TEXT = boundWorkspaceMismatchText("run_delivery");
// M12-9 Package C: these Sets/Enums derive from the SHARED closed sets in
// runDelivery.js (DELIVERY_VERIFICATION_STATUSES etc.) so the run_delivery
// projection and the run_await_result outcome schema cannot drift.
const SAFE_VERIFICATION_STATUSES = new Set(DELIVERY_VERIFICATION_STATUSES);
const SAFE_FAILURE_CODES = new Set(DELIVERY_VERIFICATION_FAILURE_CODES);
const SAFE_ACCEPTANCE_STATUSES = new Set(DELIVERY_ACCEPTANCE_STATUSES);
const SAFE_DECISION_TYPES = new Set(DELIVERY_DECISION_TYPES);
const TERMINAL_STATE_ENUM = z.enum(RUN_STATES);
const VERIFICATION_STATUS_ENUM = z.enum([...DELIVERY_VERIFICATION_STATUSES]);
const ACCEPTANCE_STATUS_ENUM = z.enum([...DELIVERY_ACCEPTANCE_STATUSES]);
// M12-6 (FR-05/FR-06): setup-phase failures are a closed, actionable set,
// distinct from assertion codes — they never masquerade as command_failed.
const FAILURE_CODE_ENUM = z.enum([...DELIVERY_VERIFICATION_FAILURE_CODES]);
const DECISION_TYPE_ENUM = z.enum([...DELIVERY_DECISION_TYPES]);

// M11-12B: Windows exit codes are nonnegative 32-bit values (NOT POSIX 0..255).
// Real Windows codes such as 9009 (command-not-found) must be preserved verbatim;
// negative, fractional, non-number, and > 0xffffffff values are rejected/nulled
// rather than masked. Node on Windows reports the OS code directly via the spawn
// `close` event, so this is the real causal domain (finding A).
const VERIFICATION_MAX_EXIT_CODE = 0xffffffff;

// M11-12B: strict 9-key verification-failure summary schema (TD-159 added stderrTailInTranscript). Non-null ONLY when
// verificationStatus === "failed". Safe scalars only — never command text,
// stdout/stderr content, signal, paths, env, credentials, or dynamic errors.
// `code` reuses FAILURE_CODE_ENUM (the same safe closed set as
// verificationFailureCode), so summary.code and verificationFailureCode cannot
// diverge (finding C). `.strict()` rejects any extra key (finding D).
const VERIFICATION_FAILURE_SUMMARY = z.object({
  code: FAILURE_CODE_ENUM,
  failedCommandIndex: z.number().int().nonnegative().nullable(),
  declaredCommandCount: z.number().int().nonnegative().nullable(),
  executedCommandCount: z.number().int().nonnegative().nullable(),
  exitCode: z.number().int().min(0).max(VERIFICATION_MAX_EXIT_CODE).nullable(),
  timedOut: z.boolean().nullable(),
  stdoutBytes: z.number().int().nonnegative().nullable(),
  stderrBytes: z.number().int().nonnegative().nullable(),
  // TD-159: advisory pointer — the FAILED command's result frame carried a
  // non-empty stdoutTail/stderrTail, i.e. diagnostic detail EXISTS in the
  // transcript (never the content itself). null when undeterminable.
  stderrTailInTranscript: z.boolean().nullable(),
}).strict();

// M11-10: run_delivery gains an OPTIONAL bounded read-only wait. The waitMs
// bounds are the shared application-layer constants (locked in runDelivery.js)
// so the MCP schema and the service business boundary cannot drift. Omitted
// waitMs ⇒ the exact point-in-time output (no readiness/waitReturnedEarly).
export const RUN_DELIVERY_INPUT = z.object({
  runId: z.string().min(1),
  waitMs: z.number().int().min(DELIVERY_WAIT_MS_MIN).max(DELIVERY_WAIT_MS_MAX).optional(),
  expectedWorkspaceRoot: z.string().min(1).max(1024).optional(),
}).strict();

// M11-10: readiness closed set, derived from the application SSOT.
export const READINESS_ENUM = z.enum([...DELIVERY_READINESS_STATES]);

// 第 331a 批：worker 停手提问的有界闭集 kind（SSOT = roleContract WORKER_QUESTION_KINDS）。
const WORKER_QUESTION_SCHEMA = z.object({
  kind: z.enum([...WORKER_QUESTION_KINDS]),
}).strict();

export function safeProjectWorkerQuestion(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("bad workerQuestion");
  if (Object.keys(value).some((k) => k !== "kind")) throw new Error("bad workerQuestion shape");
  if (typeof value.kind !== "string" || !WORKER_QUESTION_KINDS.includes(value.kind)) {
    throw new Error("bad workerQuestion kind");
  }
  return { kind: value.kind };
}

// M11-8C closeout: the packaging failure-code enum is DERIVED from the single
// SSOT (deliveryFailureCodes.js) + the "unknown" projection sentinel. There is
// no second hand-maintained list here.
const PACKAGING_FAILURE_CODE_ENUM = z.enum([...PACKAGING_FAILURE_CODES, UNKNOWN_PACKAGING_CODE]);

// M11-8C: run_delivery output is a single strict object carrying a
// `deliveryAvailable` discriminator. The MCP SDK's zod→JSON-Schema conversion
// does not reliably serialize z.discriminatedUnion or z.object().superRefine()
// (the latter throws inside the SDK's output validator), so the two variants
// are expressed as one strict object with nullable success/failure fields.
// Mutual exclusivity is NOT claimed to be "auto-guaranteed" by the schema;
// it is enforced by the handler, which constructs exactly one variant and
// parses it. The real-MCP behavior test (CLOSEOUT-C3) proves success and
// failure responses never mix shape.

// Additive nullable inventory for a recognized retained recovery candidate.
// Bounded on the wire (maxItems/maxLength), strict keys, safe repo-relative
// paths — never absolute paths, worktree locations, or Git internals.
const CANDIDATE_INVENTORY_PATH_SCHEMA = z.array(z.string().min(1).max(512)).max(INVENTORY_PATHS_LIMIT);
const CANDIDATE_INVENTORY_SCHEMA = z.object({
  originalAllowedPaths: CANDIDATE_INVENTORY_PATH_SCHEMA,
  originalAllowedCount: z.number().int().nonnegative(),
  originalAllowedTruncated: z.boolean(),
  actualChangedPaths: CANDIDATE_INVENTORY_PATH_SCHEMA,
  actualChangedCount: z.number().int().nonnegative(),
  actualChangedTruncated: z.boolean(),
  disallowedPaths: CANDIDATE_INVENTORY_PATH_SCHEMA,
  disallowedCount: z.number().int().nonnegative(),
  disallowedTruncated: z.boolean(),
}).strict();

/**
 * M12-1S1: validate an untrusted service-level candidate inventory for the
 * wire. ANY malformed/unsafe value collapses the WHOLE inventory to null —
 * never an error, never partial truth. Enforces: bounded sorted-unique path
 * lists through the strict validateProjectedPath SSOT, exact-secret
 * redaction, and count/truncation consistency (truncated iff count >
 * paths.length, count >= paths.length).
 *
 * @param {unknown} raw
 * @returns {object|null}
 */
function safeProjectCandidateInventory(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const redactor = createSecretRedactor();
  const projectList = (paths, count, truncated) => {
    if (!Array.isArray(paths) || paths.length > INVENTORY_PATHS_LIMIT) return null;
    if (!Number.isInteger(count) || count < 0) return null;
    if (typeof truncated !== "boolean") return null;
    // Consistency: truncation flag must exactly reflect full cardinality vs
    // the bounded list; the full count can never be below the list length.
    if (count < paths.length || truncated !== (count > paths.length)) return null;
    const seen = new Set();
    let prev = null;
    const projected = [];
    for (const p of paths) {
      try {
        validateProjectedPath(p);
      } catch {
        return null;
      }
      if (seen.has(p) || (prev !== null && p < prev)) return null; // sorted unique
      seen.add(p);
      prev = p;
      // Same exact-secret redaction rule as changedPaths: any redaction
      // collapses the whole path to the fixed marker (no partial fragment).
      const redacted = redactor.redactString(p);
      projected.push(redacted === p ? p : "[REDACTED]");
    }
    return projected;
  };
  const originalAllowedPaths = projectList(
    raw.originalAllowedPaths, raw.originalAllowedCount, raw.originalAllowedTruncated,
  );
  const actualChangedPaths = projectList(raw.actualChangedPaths, raw.actualChangedCount, raw.actualChangedTruncated);
  const disallowedPaths = projectList(raw.disallowedPaths, raw.disallowedCount, raw.disallowedTruncated);
  if (originalAllowedPaths === null || actualChangedPaths === null || disallowedPaths === null) return null;
  return {
    originalAllowedPaths,
    originalAllowedCount: raw.originalAllowedCount,
    originalAllowedTruncated: raw.originalAllowedTruncated,
    actualChangedPaths,
    actualChangedCount: raw.actualChangedCount,
    actualChangedTruncated: raw.actualChangedTruncated,
    disallowedPaths,
    disallowedCount: raw.disallowedCount,
    disallowedTruncated: raw.disallowedTruncated,
  };
}

// Delivery base shape: the legacy run_delivery contract WITHOUT M12-8B
// metadata. The standalone output below extends it with the REQUIRED
// availableDrilldowns; the base split remains so the legacy field set stays
// derivable in one place (决定 0129 起仅 run_delivery 自身消费).
const RUN_DELIVERY_OUTPUT_BASE = z.object({
  runId: z.string().min(1),
  deliveryAvailable: z.boolean(),
  deliveryRequested: z.boolean(),
  terminalState: TERMINAL_STATE_ENUM,
  // Success-only fields (non-null iff deliveryAvailable === true). The handler
  // builds exactly one variant; the mutual exclusivity is enforced by the
  // handler's closed-set construction (not by a zod superRefine, which the MCP
  // SDK's zod→JSON-Schema converter does not reliably serialize).
  baseCommit: COMMIT_HASH_SCHEMA.nullable(),
  deliveryCommit: COMMIT_HASH_SCHEMA.nullable(),
  changedFileCount: z.number().int().nonnegative().nullable(),
  changedPaths: z.array(z.string().min(1).max(512)).max(CHANGED_PATHS_LIMIT).nullable(),
  changedPathsTruncated: z.boolean().nullable(),
  verificationStatus: VERIFICATION_STATUS_ENUM.nullable(),
  verificationFailureCode: FAILURE_CODE_ENUM.nullable(),
  // M11-12B: nullable verification-failure summary. Non-null ONLY when
  // verificationStatus === "failed". Strict 9-key object of safe scalars;
  // shared by the point-in-time query and the waitMs readiness handshake
  // (both build their payload via buildRunDeliveryPayload).
  verificationFailureSummary: VERIFICATION_FAILURE_SUMMARY.nullable(),
  // M12-6 Package 3B2a: ADDITIVE original/effective/reverify projection.
  // originalVerificationStatus is the OLD verificationStatus semantics (the
  // durable original outcome) under a new name; effectiveVerificationStatus is
  // the reverify outcome when exactly one complete audited chain exists, else
  // the original. reverify is the strict closed-set chain status + closed-set
  // reason. A non-complete chain can never change the effective status — the
  // handler enforces that boundary invariant and fails closed otherwise.
  originalVerificationStatus: VERIFICATION_STATUS_ENUM.nullable(),
  effectiveVerificationStatus: VERIFICATION_STATUS_ENUM.nullable(),
  reverify: z.object({
    status: z.enum(["none", "pending", "complete", "malformed"]),
    reason: z.enum(REVERIFY_REASONS).nullable(),
  }).strict().nullable(),
  acceptanceStatus: ACCEPTANCE_STATUS_ENUM.nullable(),
  decisionType: DECISION_TYPE_ENUM.nullable(),
  // Failure-only field (non-null iff deliveryAvailable === false).
  deliveryFailure: z.object({ code: PACKAGING_FAILURE_CODE_ENUM }).nullable(),
  // 第 331a 批：worker 停手提问的闭集 kind（有界 { kind }；其余情形 null）。
  workerQuestion: WORKER_QUESTION_SCHEMA.nullable(),
  // Additive nullable retained-candidate inventory + closed-set kind. Non-null
  // only after the application service proves every ownership/base/fact/read
  // condition; otherwise null (Lead verifies manually — never an auto stop).
  candidateInventory: CANDIDATE_INVENTORY_SCHEMA.nullable(),
  candidateKind: RECOVERY_CANDIDATE_KIND_SCHEMA.nullable(),
  // M11-10: readiness handshake fields, present iff the caller supplied waitMs.
  // readiness is the strict closed-set projection; waitReturnedEarly is true iff
  // the readiness settled (or was never a waiting state) before the deadline.
  readiness: READINESS_ENUM.optional(),
  waitReturnedEarly: z.boolean().optional(),
}).strict();

// M12-13: project the isolation-failure evidence through the strict closed
// shape. Only the exact safe code survives; anything else (missing/malformed/
// injected/unknown) collapses to null — never echoed raw, never an error.
// M12-14: the reason is admitted ONLY as an exact ISOLATION_VIOLATION_REASONS
// member; an absent/malformed/unknown reason projects null (never upgraded).
export function safeProjectIsolationFailure(value) {
  if (!value || typeof value !== "object") return null;
  if (value.code !== "workdir_escape") return null;
  const reason = typeof value.reason === "string" && ISOLATION_VIOLATION_REASONS.includes(value.reason)
    ? value.reason
    : null;
  return { code: "workdir_escape", reason };
}

// Standalone run_delivery output: the legacy base plus the REQUIRED M12-8B
// progressive-disclosure metadata. Only this standalone shape carries the
// field — the review bundle embeds RUN_DELIVERY_OUTPUT_BASE instead.
// TD-267: a pending verification's machine-gate lease snapshot — the same shape
// as the CLI `runs delivery` verificationGate field. Lease facts only (who holds
// it, since when, heartbeat age), never an execution state.
export const VERIFICATION_GATE_VIEW_SCHEMA = z.object({
  lease: z.enum(["held_by_this_run", "held_by_other", "free", "corrupt"]),
  holder: z.object({
    owner: z.string().max(200).optional(),
    runId: z.string().max(200).optional(),
    agentId: z.string().max(200).optional(),
    startedAt: z.union([z.number(), z.string().max(64)]).optional(),
    heartbeatAgeMs: z.number().optional(),
  }).optional(),
});

// 决定 0098：run_delivery 出参的 adoption 对象——"主分支上有提交声明采纳了
// 这个运行"，不是"已落地"。闭集枚举与上限全部从 application/adoptionQuery.js
// 的 SSOT 派生；branch 只给 CLI 文本行用，wire 不携带。
const ADOPTION_OUTPUT = z.object({
  status: z.enum([...ADOPTION_STATUSES]),
  commits: z.array(COMMIT_HASH_SCHEMA).max(ADOPTION_COMMITS_CAP),
  truncated: z.boolean(),
  uncheckedReason: z.enum([...ADOPTION_UNCHECKED_REASONS]).nullable(),
}).strict();

// Project the service-side adoption fact through the strict closed shape.
// Absent (older service / injected fake) defaults to unchecked/unbound — the
// advisory direction, never an error. Malformed values throw → the handler's
// fixed safe error; a found/not_found result must carry a null reason and an
// unchecked result must carry a closed-set reason with no commits.
export function safeProjectAdoption(value) {
  if (value === null || value === undefined) {
    return { status: "unchecked", commits: [], truncated: false, uncheckedReason: "unbound" };
  }
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("bad adoption");
  const status = value.status;
  if (!ADOPTION_STATUSES.includes(status)) throw new Error("bad adoption status");
  if (!Array.isArray(value.commits)) throw new Error("bad adoption commits");
  if (value.commits.length > ADOPTION_COMMITS_CAP) throw new Error("bad adoption commits cap");
  const commits = value.commits.map((c) => {
    COMMIT_HASH_SCHEMA.parse(c);
    return c;
  });
  if (typeof value.truncated !== "boolean") throw new Error("bad adoption truncated");
  const reason = value.uncheckedReason ?? null;
  if (reason !== null && !ADOPTION_UNCHECKED_REASONS.includes(reason)) {
    throw new Error("bad adoption uncheckedReason");
  }
  if (status === "unchecked") {
    if (reason === null || commits.length > 0 || value.truncated !== false) {
      throw new Error("bad adoption unchecked shape");
    }
    return { status, commits: [], truncated: false, uncheckedReason: reason };
  }
  if (reason !== null) throw new Error("bad adoption reason on found/not_found");
  return { status, commits, truncated: value.truncated, uncheckedReason: null };
}

export const RUN_DELIVERY_OUTPUT = RUN_DELIVERY_OUTPUT_BASE.extend({
  // M12-8B: REQUIRED bounded progressive-disclosure metadata (see
  // AVAILABLE_DRILLDOWNS).
  availableDrilldowns: AVAILABLE_DRILLDOWNS,
  // M12-12: REQUIRED self-describing notes (see SEMANTIC_NOTES). Only this
  // standalone shape carries them; the review bundle embeds the BASE instead.
  semanticNotes: SEMANTIC_NOTES,
  // M12-13: structured isolation failure (e.g. { code: "workdir_escape" }) —
  // a SEPARATE settlement from deliveryFailure (a packaging failure). No
  // candidateInventory/repackage/salvage/retry/stop/decision surface.
  isolationFailure: ISOLATION_FAILURE_SCHEMA.nullable(),
  // TD-267: present only while verification is pending and undecided.
  verificationGate: VERIFICATION_GATE_VIEW_SCHEMA.optional(),
  // 决定 0098：adoption 三态（"主分支上有提交声明采纳了这个运行"）。仅独立
  // 出参携带；review bundle 内嵌 BASE，不带（BASE 字节不变）。
  adoption: ADOPTION_OUTPUT,
  // 决定 0095：仅在带 waitMs 的路径、且等待到期仍未收口时给（再调 run_delivery
  // 并传 waitMs）；不带 waitMs 是即时查询，不给。BASE 不携带（bundle 嵌 BASE）。
  nextStep: z.string().max(LEAD_ADVISORY_WIRE_MAX_LEN).optional(),
});

export const RUN_DELIVERY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const RUN_DELIVERY_DESCRIPTION =
  // 必须保留：waitMs 合同 / verification≠acceptance / advisory 边界 / 恢复入口
  // （M9-6B-16、M12-10-G、X-02 钉；M9-6B-11 禁用词）。
  "Read-only delivery query: terminal state, commits, bounded repo-relative changed paths " +
  "(truncation flag), verification/acceptance status. waitMs " +
  `${DELIVERY_WAIT_MS_MIN}..${DELIVERY_WAIT_MS_MAX} ms (waitMs=0 is invalid; omit = ` +
  "point-in-time) — one bounded readiness wait, pending-at-deadline truthful, never an " +
  "error. Host transport loss/cancellation does not stop the detached run — re-read " +
  "point-in-time to observe. verificationStatus=passed is NOT acceptance — never " +
  "stop/retry/accept/reject. candidateKind is advisory: process_missing = runner " +
  "provably gone and recoverable — only an explicit run_delivery_repackage settles it. " +
  "Self-explaining semanticNotes; wao://semantics/{id}.";

/**
 * M11-12B: project a safe, factual verification-failure summary from the raw
 * DeliveryRef verification object. Returns null unless verificationStatus ===
 * "failed". Exact nine safe scalar fields (TD-159 added stderrTailInTranscript); never command text, stdout/stderr
 * content, signal, paths, env, credentials, or dynamic errors.
 *
 * Windows exit codes (finding A): preserve nonnegative 32-bit (0..0xffffffff),
 * including real Windows values like 9009 (command-not-found). Negative,
 * fractional, non-number, and > 0xffffffff are nulled — never clamped/masked.
 *
 * Result identity (finding B): the five per-command fields (exitCode/timedOut/
 * stdoutBytes/stderrBytes) project ONLY from results[failedCommandIndex] when
 * it is a plain object whose `index` is an integer exactly equal to
 * failedCommandIndex. On mismatch/missing/malformed result, counts/index/code
 * stay safe but the five per-command fields are null.
 *
 * `projectedFailureCode` is the SAME code computed for the top-level
 * verificationFailureCode (finding C) — already through the safe closed set —
 * so summary.code and verificationFailureCode cannot diverge. Malformed input
 * (null/non-object ref, missing/non-object verification, non-array commands/
 * results) fails safe: counts/code/index stay when valid, everything else nulls.
 *
 * Exported for direct unit testing of the causal A/B/C rules.
 */
export function projectVerificationFailureSummary(ref, verificationStatus, projectedFailureCode) {
  if (verificationStatus !== "failed") return null;
  const v = ref && typeof ref === "object" && ref.verification && typeof ref.verification === "object"
    ? ref.verification
    : {};

  // code: the shared projected failure code (finding C). Always a safe enum
  // member inside the summary; the "unknown" fallback is defensive.
  const code = projectedFailureCode ?? "unknown";

  // failedCommandIndex: nonnegative integer or null.
  const rawFailedIdx = v.failedCommandIndex;
  const failedCommandIndex = Number.isInteger(rawFailedIdx) && rawFailedIdx >= 0
    ? rawFailedIdx
    : null;

  // M12-6 (FR-05/FR-06): phase-aware counts. The `code` already distinguishes
  // setup (setup_failed/setup_timeout/setup_environment_error) from assertion
  // failures, so the counts and per-command fields must describe the FAILED
  // phase: when failedPhase === "setup", read the setup command/result arrays;
  // otherwise read the assertion arrays (existing behavior, zero drift for
  // pre-M12-6 refs that carry no failedPhase).
  const isSetupPhase = v.failedPhase === "setup";
  const declaredList = isSetupPhase ? v.setupCommands : v.commands;
  const resultsList = isSetupPhase ? v.setupResults : v.results;

  // Counts: nonnegative integer array lengths or null (non-array → null).
  const declaredCommandCount = Array.isArray(declaredList) ? declaredList.length : null;
  const executedCommandCount = Array.isArray(resultsList) ? resultsList.length : null;

  // Per-command result fields (finding B): require a plain result object whose
  // index is an integer exactly equal to failedCommandIndex. On any mismatch,
  // keep counts/index/code safe; null the five per-command fields.
  let exitCode = null;
  let timedOut = null;
  let stdoutBytes = null;
  let stderrBytes = null;
  // TD-159: advisory pointer — a non-empty stdoutTail/stderrTail on the FAILED
  // command's result frame means diagnostic detail exists in the transcript.
  // The projection carries only this closed boolean, never the tail content.
  // Undeterminable (no index / no result object) → null.
  let stderrTailInTranscript = null;
  if (failedCommandIndex !== null && Array.isArray(resultsList)) {
    const r = resultsList[failedCommandIndex];
    if (r && typeof r === "object" && Number.isInteger(r.index) && r.index === failedCommandIndex) {
      // Finding A: nonnegative 32-bit only.
      exitCode = Number.isInteger(r.exitCode) && r.exitCode >= 0 && r.exitCode <= VERIFICATION_MAX_EXIT_CODE
        ? r.exitCode
        : null;
      timedOut = r.timedOut === true || r.timedOut === false ? r.timedOut : null;
      stdoutBytes = Number.isInteger(r.stdoutBytes) && r.stdoutBytes >= 0 ? r.stdoutBytes : null;
      stderrBytes = Number.isInteger(r.stderrBytes) && r.stderrBytes >= 0 ? r.stderrBytes : null;
      stderrTailInTranscript = (typeof r.stdoutTail === "string" && r.stdoutTail.length > 0)
        || (typeof r.stderrTail === "string" && r.stderrTail.length > 0);
    }
  }

  return {
    code,
    failedCommandIndex,
    declaredCommandCount,
    executedCommandCount,
    exitCode,
    timedOut,
    stdoutBytes,
    stderrBytes,
    stderrTailInTranscript,
  };
}

// M11-10: shared safe-projection for run_delivery. Both the point-in-time query
// and the bounded-wait readiness handshake build their payload from this ONE
// function so the closed-set validation, bounded path projection, exact-secret
// redaction, and error boundaries cannot diverge between the two paths. It
// throws on any malformed service output; each handler's single try/catch folds
// the throw into the fixed `run_delivery failed` error.
//
// `view` shape (from getRunDelivery or getRunDeliveryReadiness):
//   { runId, terminalState, deliveryAvailable, deliveryRef?, deliveryFailure?,
//     verification?, acceptance? }
// For deliveryAvailable:false with no deliveryFailure (not_requested /
// waiting_for_packaging / ambiguous), every success field is null and
// deliveryFailure is null — the readiness label (added by the wait path)
// disambiguates. This helper does NOT include readiness/waitReturnedEarly; the
// wait handler appends them after.
//
// M12-8B: one shared drilldown projection for BOTH delivery payload paths (the
// point-in-time query and the waitMs readiness handshake) so the metadata
// cannot diverge between them. Reads only already-projected payload facts.
export function selectDeliveryDrilldowns(payload) {
  return selectDrilldowns("run_delivery", {
    deliveryAvailable: payload.deliveryAvailable,
    deliveryRequested: payload.deliveryRequested ?? null,
    terminalState: payload.terminalState,
    verificationStatus: payload.verificationStatus ?? null,
    acceptanceStatus: payload.acceptanceStatus ?? null,
    readiness: payload.readiness ?? null,
    deliveryFailureCode: payload.deliveryFailure?.code ?? null,
    // M12-13: thread the ALREADY safe-projected isolation-escape code so the
    // shared selector recognizes a point-in-time isolation failure (no readiness
    // label) — null/absent everywhere else (readiness stays authoritative).
    isolationFailureCode: payload.isolationFailure?.code ?? null,
    // 第 331a 批续修：point-in-time worker 提问——下钻要先指向 run_collect。
    workerQuestionKind: payload.workerQuestion?.kind ?? null,
  });
}
// M12-12: one shared semantic-note projection for BOTH delivery payload paths
// (the point-in-time query and the waitMs readiness handshake) so the notes
// cannot diverge between them. Reads only already-projected payload facts.
export function selectDeliverySemanticNotes(payload) {
  return selectSemanticNotes("run_delivery", {
    deliveryAvailable: payload.deliveryAvailable,
    deliveryRequested: payload.deliveryRequested ?? null,
    verificationStatus: payload.verificationStatus ?? null,
    readiness: payload.readiness ?? null,
    deliveryFailureCode: payload.deliveryFailure?.code ?? null,
    // M12-13: thread the ALREADY safe-projected isolation-escape code so the
    // shared selector recognizes a point-in-time isolation failure (no readiness
    // label) — null/absent everywhere else (readiness stays authoritative).
    isolationFailureCode: payload.isolationFailure?.code ?? null,
    // 第 331a 批：point-in-time 的 worker 提问（无 readiness 标签时据此选 note）。
    workerQuestionKind: payload.workerQuestion?.kind ?? null,
  });
}
export function buildRunDeliveryPayload(runId, view) {
  // Use the request runId — never echo the service result's runId, which could
  // differ and leak arbitrary content.
  if (view.runId !== runId) throw new Error("runId mismatch");
  const terminalState = view.terminalState;
  if (!RUN_STATES.includes(terminalState)) throw new Error("bad terminalState");

  if (view.deliveryAvailable === false) {
    const failure = view.deliveryFailure ?? null;
    const deliveryRequested = typeof view.deliveryRequested === "boolean"
      ? view.deliveryRequested
      : failure !== null;
    let candidateInventory = null;
    let candidateKind = null;
    if (
      failure?.code === "disallowed_path"
      && view.candidateKind === "disallowed_scope"
    ) {
      candidateInventory = safeProjectCandidateInventory(view.candidateInventory);
      candidateKind = candidateInventory ? "disallowed_scope" : null;
    } else if (
      failure === null
      && view.candidateKind === "backend_failed"
    ) {
      candidateInventory = safeProjectCandidateInventory(view.candidateInventory);
      candidateKind = candidateInventory ? "backend_failed" : null;
    } else if (
      // M12-19: advisory process_missing candidate — a NONTERMINAL orphan whose
      // detached runner/provider process is provably gone. Read-only: it is never
      // semantic acceptance; only an explicit run_delivery_repackage settles it.
      failure === null
      && view.candidateKind === "process_missing"
    ) {
      candidateInventory = safeProjectCandidateInventory(view.candidateInventory);
      candidateKind = candidateInventory ? "process_missing" : null;
    }
    return {
      runId,
      deliveryAvailable: false,
      deliveryRequested,
      terminalState,
      baseCommit: null,
      deliveryCommit: null,
      changedFileCount: null,
      changedPaths: null,
      changedPathsTruncated: null,
      verificationStatus: null,
      verificationFailureCode: null,
      verificationFailureSummary: null,
      originalVerificationStatus: null,
      effectiveVerificationStatus: null,
      reverify: null,
      acceptanceStatus: null,
      decisionType: null,
      deliveryFailure: failure ? { code: failure.code ?? "unknown" } : null,
      workerQuestion: safeProjectWorkerQuestion(view.workerQuestion),
      // Additive candidate inventory is projected only for a recognized
      // recovery kind. Any malformed/unsafe service value collapses to null,
      // never an error or partial truth.
      candidateInventory,
      candidateKind,
    };
  }

  const ref = view.deliveryRef ?? {};
  // Every scalar must pass a closed-set check. Malformed values throw
  // → caught by the outer try/catch → fixed safe error.
  const baseCommit = COMMIT_HASH_SCHEMA.parse(ref.baseCommit);
  const deliveryCommit = COMMIT_HASH_SCHEMA.parse(ref.deliveryCommit);
  if (!Array.isArray(ref.changedFiles)) throw new Error("changedFiles not array");
  // M11-1A: project changedFiles into a bounded, safe repo-relative list.
  // projectDeliveryChangedPaths reuses the delivery.js path-validation SSOT,
  // caps at CHANGED_PATHS_LIMIT, and throws on any malformed path.
  const projection = projectDeliveryChangedPaths({ changedFiles: ref.changedFiles });
  // M11-1A closeout: apply the existing exact-value secret redactor to each
  // projected path. If redactString changes a path, the whole path collapses to
  // the fixed "[REDACTED]" marker so no partial secret fragment leaks.
  const deliveryRedactor = createSecretRedactor();
  const changedPaths = projection.changedPaths.map((p) => {
    const redacted = deliveryRedactor.redactString(p);
    return redacted === p ? p : "[REDACTED]";
  });
  const rawVStatus = view.verification?.status ?? "pending";
  if (!SAFE_VERIFICATION_STATUSES.has(rawVStatus)) throw new Error("bad verificationStatus");
  const verificationStatus = rawVStatus;
  // M11-12B (finding C): a failureCode is meaningful ONLY for failed
  // verification. Project the raw value through the safe closed set ONCE and
  // reuse the result for BOTH the top-level verificationFailureCode and
  // summary.code so the two cannot diverge. For failed status, missing/invalid/
  // unknown collapses to the safe "unknown"; non-failed states are null (a
  // failureCode carried on a non-failed ref is malformed/ignored, not echoed).
  const projectedFailureCode = verificationStatus === "failed"
    ? (SAFE_FAILURE_CODES.has(view.verification?.failureCode) ? view.verification.failureCode : "unknown")
    : null;
  const verificationFailureCode = projectedFailureCode;
  // M11-12B: safe factual summary, non-null only when failed. Reads the raw
  // DeliveryRef verification (commands/results/failedCommandIndex) but emits
  // only the eight safe scalars — never command text, stdout/stderr content,
  // signal, or paths.
  const verificationFailureSummary = projectVerificationFailureSummary(
    ref, verificationStatus, projectedFailureCode,
  );
  const rawAcceptance = view.acceptance?.status ?? "pending";
  if (!SAFE_ACCEPTANCE_STATUSES.has(rawAcceptance)) throw new Error("bad acceptanceStatus");
  const acceptanceStatus = rawAcceptance;
  const rawDecisionType = view.acceptance?.decisionEvent?.type ?? null;
  const decisionType = rawDecisionType && SAFE_DECISION_TYPES.has(rawDecisionType) ? rawDecisionType : null;
  // M12-6 Package 3B2a: additive original/effective/reverify projection.
  // originalVerificationStatus keeps the OLD verificationStatus semantics —
  // the durable ORIGINAL outcome. The effective status is the reverify outcome
  // ONLY when a complete audited chain (requested + outcome) exists and the
  // service claims the outcome status; a service view that omits the additive
  // fields defaults to effective === original (wait-path fakes / older
  // services see zero drift).
  //
  // Boundary invariant (fail closed): a NON-complete reverify chain (none /
  // pending / malformed) can NEVER change the effective status — a malformed
  // chain must never look passed. A service claiming otherwise throws →
  // fixed safe error.
  const rawEffective = view.effectiveVerification?.status
    ?? view.effectiveVerificationStatus
    ?? verificationStatus;
  if (!SAFE_VERIFICATION_STATUSES.has(rawEffective)) throw new Error("bad effectiveVerificationStatus");
  const effectiveVerificationStatus = rawEffective;
  const rawReverify = view.reverify ?? null;
  let reverify;
  if (rawReverify === null || rawReverify === undefined) {
    reverify = { status: "none", reason: null };
  } else {
    if (typeof rawReverify !== "object") throw new Error("bad reverify");
    const rvStatus = rawReverify.status;
    if (!["none", "pending", "complete", "malformed"].includes(rvStatus)) throw new Error("bad reverify status");
    const rvReason = rawReverify.reason ?? null;
    if (rvReason !== null && !REVERIFY_REASONS.includes(rvReason)) throw new Error("bad reverify reason");
    reverify = { status: rvStatus, reason: rvReason };
  }
  if (reverify.status !== "complete" && effectiveVerificationStatus !== verificationStatus) {
    throw new Error("reverify chain not complete cannot change effective verification");
  }
  return {
    runId,
    deliveryAvailable: true,
    deliveryRequested: true,
    terminalState,
    baseCommit,
    deliveryCommit,
    changedFileCount: projection.changedFileCount,
    changedPaths,
    changedPathsTruncated: projection.changedPathsTruncated,
    verificationStatus,
    verificationFailureCode,
    verificationFailureSummary,
    originalVerificationStatus: verificationStatus,
    effectiveVerificationStatus,
    reverify,
    acceptanceStatus,
    decisionType,
    deliveryFailure: null,
    workerQuestion: null,
    // M12-1S1: success views never carry the failure-only inventory.
    candidateInventory: null,
    candidateKind: null,
  };
}

// TD-337/TD-345（B91）：有界等待的缺省窗。宿主对单次工具调用的上限约 60s——
// 旧缺省 300s 比它长，宿主先报超时而打包/验证其实已在进行。窗必须落在宿主上限
// 之内；WAO_DELIVERY_WAIT_MS 覆写不变。导出仅为测试钉缺省值（缺省路径的 45s
// 行为没法在测试里真等）。
export const DELIVERY_BOUNDED_WAIT_DEFAULT_MS = 45_000;

// ===== registerRunDelivery(ctx)：第 230 批（TD-410）自 src/mcp/server.js 原样搬入的
// 注册块（纯搬迁，行为不变）；ctx 携带 createWaoMcpServer 的局部接线，server.js
// 按原注册顺序调用本函数。 =====
export function registerRunDelivery(ctx) {
  const {
    register,
    runDir,
    resolveReadWorkspaceBinding,
    getRunDeliveryFn,
    getRunDeliveryReadinessFn,
    createVerificationGateFn,
    computeCandidateInventoryFn,
    leadReminder,
  } = ctx;
  const deliveryQueryService = getRunDeliveryFn ?? getRunDelivery;
  const deliveryReadinessService = getRunDeliveryReadinessFn ?? getRunDeliveryReadiness;
  const candidateInventoryReader = computeCandidateInventoryFn ?? computeCandidateInventory;
  /**
   * Build the SDK-native readiness keepalive hook used by run_delivery's
   * bounded wait. No progress token means no notifications.
   * Notification transport failure is owned by the application wait service,
   * which treats the side channel as best-effort and preserves observation.
   */
  function makeDeliveryProgressPoll(extra) {
    const progressToken = extra?._meta?.progressToken;
    const hasKeepalive = progressToken !== undefined && progressToken !== null
      && typeof extra?.sendNotification === "function";
    if (!hasKeepalive) return undefined;
    return async ({ fraction }) => {
      const progress = Math.max(1, Math.floor(fraction * 100));
      await extra.sendNotification({
        method: "notifications/progress",
        params: { progressToken, progress, total: 100 },
      });
    };
  }

  // TD-267：验证 pending 时并入验证闸租约快照（与 CLI runs delivery 同一份推导）；
  // 查不到或形状不合就省略，不让附加信息拖垮查询。
  async function attachVerificationGate(payload, view, runId) {
    const gate = await describePendingVerificationGate(view, runId, { createGate: createVerificationGateFn });
    const parsed = gate ? VERIFICATION_GATE_VIEW_SCHEMA.safeParse(gate) : null;
    if (parsed?.success) payload.verificationGate = parsed.data;
  }
  register(
    "run_delivery",
    {
      description: RUN_DELIVERY_DESCRIPTION,
      inputSchema: RUN_DELIVERY_INPUT,
      outputSchema: RUN_DELIVERY_OUTPUT,
      annotations: RUN_DELIVERY_ANNOTATIONS,
    },
    async (input, extra) => {
      try {
        const runId = input?.runId;
        const waitMs = input?.waitMs;

        // M11-10: bounded read-only readiness handshake. The long poll re-reads
        // the transcript repeatedly, so it is workspace-bound (same proof as
        // run_await_result) and reuses the SDK-native notifications/progress
        // keepalive so a resetTimeoutOnProgress client spans the wait across the
        // MCP 60s default request timeout. The service never writes, never
        // stop/retry/accept/rejects; a pending-at-deadline outcome is a truthful
        // fact returned in the structured payload, never an error.
        if (waitMs !== undefined) {
          const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
          if (resolvedBinding.error) {
            return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
          }
          const binding = resolvedBinding.binding;
          if (!binding.bound) {
            return { isError: true, content: [{ type: "text", text: WORKSPACE_NOT_BOUND_TEXT }] };
          }
          const onPoll = makeDeliveryProgressPoll(extra);

          const result = await deliveryReadinessService({
            runId,
            runDir,
            waitMs,
            authorizedWorkspaceRoot: binding.root,
            // 第 120 批续修（审查 A5）：派生"被取代"时后代 D 必须通过同一个
            // 会话绑定根的归属核验。
            descendantWorkspaceRoot: binding.root,
            // M12-1S1: the wait path is already workspace-bound; thread the
            // inventory reader so a settled disallowed_path failure carries
            // the same additive nullable candidateInventory.
            computeInventoryFn: candidateInventoryReader,
            ...(onPoll ? { onPoll } : {}),
          });
          // Validate the readiness label through the closed-set enum — a value
          // outside the SSOT collapses to the fixed error.
          READINESS_ENUM.parse(result.readiness);
          if (typeof result.waitReturnedEarly !== "boolean") throw new Error("bad waitReturnedEarly");
          const payload = {
            ...buildRunDeliveryPayload(runId, result),
            readiness: result.readiness,
            waitReturnedEarly: result.waitReturnedEarly,
          };
          // M12-13: isolation-failure evidence is projected AFTER the shared
          // builder (the review bundle strict-parses the builder output against
          // the BASE and must stay byte-identical) — standalone only.
          payload.isolationFailure = safeProjectIsolationFailure(result.isolationFailure);
          // 决定 0098：adoption 由共享 service 附带（等待路径 git 只在返回前查
          // 一次，不进轮询）；安全投影后进独立出参。
          payload.adoption = safeProjectAdoption(result.adoption);
          // M12-8B: bounded progressive-disclosure metadata (wait path — same
          // projection as the point-in-time path via selectDeliveryDrilldowns).
          payload.availableDrilldowns = selectDeliveryDrilldowns(payload);
          // M12-12: self-describing notes (same shared projection as the
          // point-in-time path via selectDeliverySemanticNotes).
          payload.semanticNotes = selectDeliverySemanticNotes(payload);
          await attachVerificationGate(payload, result, runId);
          // 决定 0095：带 waitMs 的等待到期仍未收口（waitReturnedEarly:false 是
          // 唯一的"还在等"返回形状——settled/undeterminable 都提前返回）时给
          // nextStep；不带 waitMs 的即时查询不给。
          if (result.waitReturnedEarly === false) {
            payload.nextStep = buildNextStep({ surface: "mcp", situation: "delivery_unsettled" });
          } else if (result.readiness === "worker_question") {
            payload.nextStep = buildNextStep({ surface: "mcp", situation: "worker_question" });
          } else if (result.supersededByRunId && isValidRunId(result.supersededByRunId)) {
            // 第 120 批：收口的交付已有被采纳的后代（派生事实）——无需再裁决，
            // 也不再给 run_continue 提示（谱系只裁决最终候选）。第 120 批续修
            // （审查 A5）：渲染前对后代 runId 再做一次合法性校验。
            payload.nextStep = buildNextStep({
              surface: "mcp",
              situation: "delivery_superseded",
              supersededByRunId: result.supersededByRunId,
            });
          } else if (result.resumedHint === true) {
            // 第 165 批（final）：被崩溃重放过的运行不能续派——不给
            // delivery_continuable（那会建议 run_continue），改说重放事实。
            payload.nextStep = buildNextStep({
              surface: "mcp",
              situation: "parent_resumed",
            });
          } else if (result.continuableHint === true) {
            // 决定 0112：因收口提前返回、且服务在同一份快照上判定了"带
            // continuable 派发的谱系成员、未采纳、线系未闭合"时给可续提示
            //（服务侧内部布尔，不进 BASE 出参）。acceptanceStatus 的"pending"
            //（未决定）转成 null 再传；已采纳时判定恒 false，走不进这里。
            payload.nextStep = buildNextStep({
              surface: "mcp",
              situation: "delivery_continuable",
              acceptanceStatus: payload.acceptanceStatus === "rejected" ? "rejected" : null,
            });
          }
          const parsed = RUN_DELIVERY_OUTPUT.parse(payload);
          // 第 310 批：成功回执末尾附一次"等 Lead 收口"提醒；根=等待路径已证明的绑定根。
          // 服务内部 readFailed（初始读成功后某次重读失败，已 fail-closed 成 ambiguous）不算
          // "成功读到但收口不明"：读失败不附、也不消耗提醒。
          const content = [{ type: "text", text: JSON.stringify(parsed) }];
          if (result.readFailed !== true) appendLeadReminderLine(content, { leadReminder, root: binding.root });
          return {
            content,
            structuredContent: parsed,
          };
        }

        // Point-in-time query (unchanged shape — no readiness/waitReturnedEarly).
        // The payload is built from the SAME projection as the wait path.
        //
        // M12-1S1: the candidate inventory reads the candidate worktree, so it
        // is authority-gated by the workspace binding. An unbound/failed
        // binding does NOT error the query — the service simply returns
        // candidateInventory null (never an unbound worktree/Git read).
        const resolvedBinding = await resolveReadWorkspaceBinding(input?.expectedWorkspaceRoot);
        if (resolvedBinding.error) {
          return { isError: true, content: [{ type: "text", text: resolvedBinding.error }] };
        }
        const binding = resolvedBinding.binding;
        const inventoryAuthority = binding.bound
          ? { authorizedWorkspaceRoot: binding.root, computeInventoryFn: candidateInventoryReader }
          : {};
        // 第 120 批续修（审查 A5/B1）：后代 runId 只在会话绑定根核验过被查询
        // 运行的读面上带出——绑定根同时作为 D 的归属核验根；未绑定（无归属
        // 授权）时不做派生，零全库预筛。
        const supersessionScope = binding.bound
          ? { descendantWorkspaceRoot: binding.root }
          : { skipSupersession: true };
        const delivery = await deliveryQueryService({ runId, runDir, ...inventoryAuthority, ...supersessionScope });
        const payload = buildRunDeliveryPayload(runId, delivery);
        // M12-13: isolation-failure evidence is projected AFTER the shared
        // builder (the review bundle strict-parses the builder output against
        // the BASE and must stay byte-identical) — standalone only.
        payload.isolationFailure = safeProjectIsolationFailure(delivery.isolationFailure);
        // 决定 0098：adoption 由共享 service 附带（仓库根=调用目标或会话绑定根；
        // 未绑定 → service 报 unchecked/unbound，不跑 git）；安全投影后进独立出参。
        payload.adoption = safeProjectAdoption(delivery.adoption);
        // M12-8B: bounded progressive-disclosure metadata (point-in-time path).
        payload.availableDrilldowns = selectDeliveryDrilldowns(payload);
        // M12-12: self-describing notes (point-in-time path).
        payload.semanticNotes = selectDeliverySemanticNotes(payload);
        await attachVerificationGate(payload, delivery, runId);
        // 第 120 批：即时查询也给出"已有被采纳的后代，无需再裁决"（派生事实，
        // 复用已有的可选 nextStep 字段——不改输出 schema）。等待路径在收口
        // 提前返回时给同一句。第 120 批续修（审查 A5）：渲染前校验后代 runId。
        if (payload.workerQuestion !== null) {
          payload.nextStep = buildNextStep({ surface: "mcp", situation: "worker_question" });
        } else if (delivery.supersededByRunId && isValidRunId(delivery.supersededByRunId)) {
          payload.nextStep = buildNextStep({
            surface: "mcp",
            situation: "delivery_superseded",
            supersededByRunId: delivery.supersededByRunId,
          });
        }
        const parsed = RUN_DELIVERY_OUTPUT.parse(payload);
        // 第 310 批：成功回执末尾附一次"等 Lead 收口"提醒；即时查询只在本次调用确实
        // 证明了绑定根时才有根（未绑定照旧查询，不附）。
        const content = [{ type: "text", text: JSON.stringify(parsed) }];
        appendLeadReminderLine(content, { leadReminder, root: binding.bound === true ? binding.root : null });
        return {
          content,
          structuredContent: parsed,
        };
      } catch (e) {
        // 0097 五′：归属拒绝专属固定文案（wait 路径在初始读与每次轮询读前
        // fail-closed 核验归属；固定文案，不回显路径或 runId）。
        if (e?.code === "workspace_not_authorized") {
          return {
            isError: true,
            content: [{ type: "text", text: DELIVERY_QUERY_WORKSPACE_MISMATCH_TEXT }],
          };
        }
        return {
          isError: true,
          content: [{ type: "text", text: DELIVERY_QUERY_ERROR_TEXT }],
        };
      }
    },
  );
}
