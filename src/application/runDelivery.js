// src/application/runDelivery.js
//
// M9-6A: Shared application services for delivery query and Lead decision.
//
// getRunDelivery: read-only reconstruction of the current delivery state.
// decideRunDelivery: durable Lead decision via tryAppendDecision (first-decision-wins).
//
// Architectural contract:
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Depends on transcript.js (readTranscript/findState/JsonlTranscript/findLastEventSeq)
//     and delivery.js (isValidRunId).
//   - Delivery facts are validated by the shared validateDeliveryFacts authority
//     (src/transcript.js, TD-179); this module only projects the view,
//     so CLI and MCP share one projection path.

import { join, resolve } from "node:path";

import {
  readTranscript,
  findState,
  findLastEventSeq,
  validateDeliveryFacts,
  projectReverifyChain,
  findValidRepackageProvenance,
  classifyRecoveryCandidate,
  JsonlTranscript,
  TERMINAL_STATES,
  RUN_STATES,
  DELIVERY_DECISION_POLICY_CODES,
  DeliveryDecisionPolicyError, transcriptPathFor,
  isWorkerQuestionTerminal,
  projectWorkerQuestion,
} from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { isValidRunId, isCanonicalCommitId } from "../delivery.js";
import { PACKAGING_FAILURE_CODES, safeProjectPackagingCode } from "../deliveryFailureCodes.js";
import { verifyRunWorkspaceOwnership, verifyRunWorkspaceOwnershipTyped, assertRunWorkspaceOwnership } from "./runWorkspaceOwnership.js";
// TD-137②：等待窗到期交叉提示的单一构造处（runWait 同族 SSOT；无环——
// runWait 及其传递依赖不回读本模块）。
import { buildWaitWindowHint } from "./runWait.js";
// 决定 0095：收口判定（本模块不能反向被 runSettlement import，所以两侧共用
// 的交付请求意向谓词与隔离违例投影的家在 runSettlement.js；这里再导出，既有
// 消费者不改）。getRunDeliveryReadiness 的等待去留改由收口判定决定。
import {
  determineRunSettlement,
  hasReverifyFact,
  deliveryWasRequested as _deliveryWasRequested,
  projectIsolationViolation,
  projectIsolationViolationCode,
  SAFE_ISOLATION_VIOLATION_CODES,
} from "./runSettlement.js";
import { proveWorkspaceRoot } from "./workspaceBinding.js";
import { proveProcessMissing } from "./processRecovery.js";
// 决定 0112：收口且未采纳的可续交付——服务在 settled 提前返回时附带一个内部
// 布尔（continuableHint），MCP 适配层据此给 delivery_continuable 的 nextStep。
// 判定在家 runContinue.js（与 continueRun 第 5 步共用谱系事实函数）；本模块
// 不 import 它会丢掉这份共享，import 它不成环（其传递依赖不含本模块）。
import { deliveryContinuableHint } from "./runContinue.js";
// 第 120 批：交付读面的"被取代"派生（只读；与 lead_preflight / 回收共用同一份
// 派生函数）。非续修谱系成员不派生（没有谱系就没有已证明的后代）。
import { createLineageSupersession } from "./lineageSupersession.js";
// 决定 0098：交付读面的 adoption 查询（主分支上声明采纳本运行的提交）。
import { queryRunAdoption } from "./adoptionQuery.js";

// M11-8C: packaging failure codes come from the shared safe-projection
// allowlist (deliveryFailureCodes.js). The application projection and the MCP
// schema both consume PACKAGING_FAILURE_CODES — there is no second projection
// list (the producer delivery.js is a separate concern; see that module).

// ===== M11-10: Delivery readiness handshake =====
//
// Extends run_delivery with an OPTIONAL bounded, read-only wait. When waitMs is
// omitted, run_delivery keeps its exact point-in-time output. When provided, the
// service projects a strict closed-set readiness value and waits (non-busy,
// workspace/runId-bound, zero transcript append) until readiness settles or the
// bounded deadline expires. A pending-at-deadline outcome is a truthful fact,
// NOT an error. The wait never stop/retry/accept/rejects — the Lead decides.

// The strict readiness closed set. Consumers (CLI/MCP/tests) must treat this as
// exhaustive; any other value is a bug.
export const DELIVERY_READINESS_STATES = Object.freeze([
  "waiting_for_packaging", // delivery requested, no durable delivery_created yet
  "waiting_for_verification", // durable delivery_created, no final verification outcome yet
  "reviewable", // durable delivery_created + exactly one bound final verification outcome
  "packaging_failed", // durable run.delivery_failed bound to this runId (no committed delivery)
  "isolation_failed", // M12-13: terminal delivery-requested run with exactly one
  // safe run-bound run.isolation_violation { code: "workdir_escape" } and no
  // higher-priority delivery fact. A SEPARATE settlement from packaging_failed:
  // no candidateInventory / repackage / salvage / retry / stop / decision.
  "worker_question", // 第 331a 批：worker 按合同停手等待 Lead 决定；树原样保留，
  // 无交付/打包/验证事实；workerQuestion 携带闭集 { kind }。
  "not_requested", // no delivery intent declared, no delivery events
  "ambiguous", // conflicting or terminal-incomplete durable chain — fail closed
]);

// 决定 0095：SAFE_ISOLATION_VIOLATION_CODES 与隔离违例投影（M12-13/M12-14）
// 的家已移至 runSettlement.js（避免与收口判定的依赖成环）；这里再导出，
// runAwaitResult / MCP 面 src/mcp/tools/run_await_result.js 等既有消费者不改。
export { projectIsolationViolation, projectIsolationViolationCode, SAFE_ISOLATION_VIOLATION_CODES };

// M12-13/M12-14: projectIsolationViolation / projectIsolationViolationCode 的
// 实现家在 runSettlement.js（决定 0095 移入；本文件再导出，见上方 export）。

// 决定 0095：等待去留 = 两个等待态（waiting_for_packaging / waiting_for_verification，
// 不论终态——legacy 语义）∪ "readiness 是 reviewable、run 已终态、但收口判定仍
// unsettled"（验证中拒收 / reverify pending——这两种形状此前立即返回，是本决定要
// 修的）。非终态 run 上的 reviewable（验证已完备，只是 run 还没停）立即返回
//（m11-10 SVC-06 钉）；not_requested / packaging_failed / isolation_failed /
// ambiguous 不论终态都立即返回。
const SETTLEMENT_WAITING_READINESS = new Set([
  "waiting_for_packaging",
  "waiting_for_verification",
]);

const DELIVERY_VERIFICATION_OUTCOME_TYPES = new Set([
  "run.delivery_verification_passed",
  "run.delivery_verification_failed",
  "run.delivery_verification_unavailable",
]);

// Shared waitMs bounds. The MCP zod schema is built FROM these constants (see
// src/mcp/tools/run_delivery.js) so the schema and the service business boundary cannot
// drift — there is one waitMs range, locked here.
export const DELIVERY_WAIT_MS_MIN = 1000;
export const DELIVERY_WAIT_MS_MAX = 300000;
const DELIVERY_WAIT_POLL_INTERVAL_MS = 1000;

// M12-9 Package C: the closed sets for delivery verification / acceptance /
// decision projection. These are the SHARED authority consumed by BOTH the
// run_delivery MCP projection (src/mcp/tools/run_delivery.js) AND the run_await_result
// terminal-outcome projector (src/application/runAwaitResult.js) so the two
// cannot drift on what a verification/acceptance status or a verification
// failure code is. Each is frozen; the MCP zod enums are built FROM these
// arrays. Mirrors the producer-side closed sets without re-deriving them.

// A committed DeliveryRef's verification outcome status (original/effective).
export const DELIVERY_VERIFICATION_STATUSES = Object.freeze([
  "pending",
  "passed",
  "failed",
  "unavailable",
]);

// A verification failure code — meaningful ONLY when verificationStatus is
// "failed". Includes setup-phase failures (distinct from assertion codes) and
// the safe projection for an unknown/malformed value.
export const DELIVERY_VERIFICATION_FAILURE_CODES = Object.freeze([
  "command_failed",
  "command_timeout",
  "artifact_mutated",
  "artifact_mismatch",
  "execution_error",
  "setup_failed",
  "setup_timeout",
  "setup_environment_error",
  "unknown",
]);

// A committed DeliveryRef's acceptance outcome.
export const DELIVERY_ACCEPTANCE_STATUSES = Object.freeze([
  "pending",
  "accepted",
  "rejected",
]);

// The durable decision event types that settle acceptance.
export const DELIVERY_DECISION_TYPES = Object.freeze([
  "run.delivery_accepted",
  "run.delivery_rejected",
]);

/**
 * Project the delivery readiness of a run from its transcript events.
 *
 * Strict closed set (DELIVERY_READINESS_STATES). RunId-bound: only events whose
 * envelope runId equals the requested runId count, so a cross-run event in a
 * concatenated/corrupt transcript cannot masquerade as this run's delivery.
 *
 * `reviewable` reuses validateDeliveryFacts (the SAME durable-facts SSOT that
 * tryAppendDecision and run_delivery_review use) as the final authority: it is
 * returned ONLY when validateDeliveryFacts agrees the delivery is unambiguous
 * (exactly one created + one matching final verification outcome) AND the full
 * durable identity chain (event envelopes + DeliveryRefs) binds to the runId.
 * failed/unavailable outcomes are reviewable; the Lead still owns acceptance.
 *
 * Conflicting durable facts (multiple created/verification, commit mismatch,
 * cross-run ref, created+failed) collapse to `ambiguous` — never echo dynamic
 * values; the caller sees only the closed-set label.
 *
 * @param {object[]} events
 * @param {string} runId
 * @returns {string} one of DELIVERY_READINESS_STATES
 */
export function projectDeliveryReadiness(events, runId) {
  if (!Array.isArray(events)) return "ambiguous";
  const facts = validateDeliveryFacts(events, {
    expectedRunId: runId,
    allowVerificationPending: true,
  });
  if (facts.code === "delivery_malformed") return "ambiguous";
  if (facts.valid) {
    return facts.verificationStatus !== "pending" || facts.decisionEvent
      ? "reviewable"
      : "waiting_for_verification";
  }
  // Legacy created refs without an explicit pending status remain readable,
  // but do not gain decision eligibility. The authority already checked them,
  // except for reverify facts: with no original outcome any reverify fact is a
  // broken chain (decision 0095), which the authority already rejects for an
  // explicit-pending ref.
  if (facts.createdRef) return hasReverifyFact(events) ? "ambiguous" : "waiting_for_verification";
  const failed = events.filter((event) => event?.type === "run.delivery_failed"
    && event.runId === runId);
  if (failed.length > 1) return "ambiguous";
  if (failed.length === 1) return "packaging_failed";
  if (isWorkerQuestionTerminal(events, runId)) return "worker_question";

  // No committed delivery and no packaging failure. Distinguish "delivery was
  // requested but not yet packaged" from "delivery was never requested" using
  // the shared runId-bound intent projection.
  if (!_deliveryWasRequested(events, runId)) return "not_requested";

  // M12-13: a TERMINAL delivery-requested run with exactly one safe run-bound
  // workdir_escape violation (and no higher-priority delivery fact — the
  // created/verification/failed branches above already won) settles as
  // isolation_failed. Malformed/multiple violations fail closed to ambiguous;
  // a non-terminal run keeps waiting for its first packaging outcome.
  const boundState = findState(events.filter((e) => e && e.runId === runId));
  if (TERMINAL_STATES.includes(boundState)) {
    const isolationCode = projectIsolationViolationCode(events, runId);
    if (isolationCode === "ambiguous") return "ambiguous";
    if (isolationCode === "workdir_escape") return "isolation_failed";
    // No isolation evidence — a terminal run cannot truthfully be "waiting" for
    // its first packaging outcome. With no created/failed fact, the durable
    // chain is incomplete. Fail closed to the existing ambiguous state so
    // bounded readiness queries return immediately instead of burning their
    // full wait window.
    return "ambiguous";
  }

  return "waiting_for_packaging";
}

/**
 * Find the latest run.delivery_failed event bound to the given runId.
 * Binding: the event's runId MUST equal the requested runId (defends against a
 * cross-run event in a concatenated/corrupt transcript). Returns null if none.
 * @param {Array} events
 * @param {string} runId
 * @returns {object|null}
 */
function _findBoundDeliveryFailed(events, runId) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e.type === "run.delivery_failed" && e.runId === runId) return e;
  }
  return null;
}

// 决定 0095：_deliveryWasRequested（runId 绑定的交付意向谓词）的家在
// runSettlement.js（deliveryWasRequested）；上方以该名导入为私有别名，
// 以下既有调用处不变。

// ===== Private: shared delivery-view gatherer =====
//
// M11-10: the single fact-gathering path used by BOTH getRunDelivery
// (point-in-time) and getRunDeliveryReadiness (bounded wait).
//
// TD-179: the delivery-present branch is validated by the ONE shared pure
// facts authority — validateDeliveryFacts in its runId-bound pending-aware
// mode, the SAME validator the in-lock decision writer (tryAppendDecision)
// uses. There is no second reconstruction/decision algorithm here: a
// delivery_malformed verdict fails every read surface closed to the ambiguous
// marker, and a valid facts result provides the created/outcome/decision refs
// the view projects.
//
// Returns one of:
//   - success: { runId, terminalState, deliveryAvailable: true, deliveryRef, verification, acceptance }
//   - failure: { runId, terminalState, deliveryAvailable: false, deliveryFailure: { code } }
//   - no-delivery view: { runId, terminalState, deliveryAvailable: false,
//       deliveryRequested, deliveryFailure: null }
//     (no committed delivery AND no bound packaging failure)
//   - ambiguous marker: { runId, terminalState, deliveryAvailable: false, ambiguous: true }
//     (a durable conflict: malformed bound event / cross-run injection. Never
//     echoes a raw ref/commit/path; the caller fail-closes to ambiguous.)
// M12-9 Package C: exported as the pure events-based delivery view SSOT so the
// run_await_result terminal-outcome projector can reuse it WITHOUT a second
// transcript/Git read via getRunDelivery and WITHOUT a run_collect call. Pure:
// reads ONLY the in-memory `events` snapshot (no filesystem, no Git, no async).
export function gatherDeliveryView(events, runId, terminalState) {
  // TD-179: one authority call validates the whole core chain (created /
  // original outcome / decision) for THIS runId — foreign-envelope core events
  // are ignored, all bound events are counted before payload checks, and any
  // conflict fails closed to the ambiguous marker below.
  const facts = validateDeliveryFacts(events, {
    expectedRunId: runId,
    allowVerificationPending: true,
  });
  if (facts.code === "delivery_malformed") {
    return {
      runId,
      terminalState,
      deliveryAvailable: false,
      deliveryRequested: _deliveryWasRequested(events, runId),
      ambiguous: true,
    };
  }

  // TD-179: a bound created event that the pending-aware authority did NOT
  // admit (a legacy ref with an ABSENT verification status, or one claiming a
  // final status with no outcome) still reads as a delivery on the view — the
  // legacy absent status projects "pending" exactly as before (zero drift);
  // it only lacks the new pending-REJECTION eligibility, which the write-side
  // gate owns. Any bound decision on such a chain already failed closed above.
  if (facts.valid || facts.createdRef) {
    const decisionEvent = facts.valid ? facts.decisionEvent : null;
    const createdRef = facts.createdRef;
    // The ORIGINAL verification fact: the outcome event's ref when an outcome
    // exists, otherwise the created ref (which the authority proved either
    // explicitly pending or legacy-absent — both read as pending below).
    const outcomeRef = facts.verificationEventRunId !== null ? facts.latestRef : null;
    const decisionRef = decisionEvent?.delivery ?? null;
    let verificationSource;
    let deliveryRef;
    if (decisionRef && decisionRef.verification?.status === "pending") {
      // TD-179 pending rejection: the durable decision owns ACCEPTANCE; a late
      // real outcome (validated by the authority against the same fixed
      // identity) owns the VERIFICATION truth. The composed view displays that
      // original outcome while acceptance stays rejected — the rejection is
      // never undone and the pending snapshot never masks a late outcome.
      verificationSource = outcomeRef ?? decisionRef;
      deliveryRef = outcomeRef ? { ...outcomeRef, acceptance: decisionRef.acceptance } : decisionRef;
    } else {
      verificationSource = outcomeRef ?? createdRef;
      deliveryRef = decisionRef ?? outcomeRef ?? createdRef;
    }
    // TD-179: when an outcome EXISTS its closed-set event TYPE is the status
    // authority (facts.verificationStatus is type-derived; an appended outcome
    // whose snapshot ref still says "pending" defers to the type). With no
    // outcome the created/decision ref's embedded status is the historical
    // read — absent → pending (legacy zero drift).
    const verificationStatus = facts.verificationEventRunId !== null
      ? facts.verificationStatus
      : (verificationSource.verification?.status ?? "pending");
    const acceptanceStatus = decisionEvent
      ? (decisionEvent.type === "run.delivery_accepted" ? "accepted" : "rejected")
      : (deliveryRef.acceptance?.status ?? "pending");
    // M12-6 Package 3B: ADDITIVE original/effective/reverify projection. The
    // `verification` field stays the ORIGINAL truth (the durable verification
    // outcome on the run) so existing callers see zero drift. The effective
    // verification status equals the reverify outcome ONLY when exactly one bound
    // requested + one bound outcome exist (status "complete"); otherwise it
    // equals the original. projectReverifyChain never reads Git and never
    // echoes a raw ref/commit/path — only the closed-set status/reason.
    const reverify = createdRef
      ? projectReverifyChain(events, runId, createdRef)
      : { status: "none", reason: null, effectiveStatus: null };
    const effectiveStatus = reverify.status === "complete" && reverify.effectiveStatus
      ? reverify.effectiveStatus
      : verificationStatus;
    return {
      runId,
      terminalState,
      deliveryAvailable: true,
      deliveryRequested: true,
      deliveryRef,
      verification: {
        status: verificationStatus,
        ...(verificationSource.verification?.failureCode ? { failureCode: verificationSource.verification.failureCode } : {}),
      },
      effectiveVerification: { status: effectiveStatus },
      reverify: {
        status: reverify.status,
        ...(reverify.reason ? { reason: reverify.reason } : {}),
      },
      acceptance: {
        status: acceptanceStatus,
        ...(decisionEvent ? { decisionEvent: { type: decisionEvent.type, reason: decisionEvent.reason } } : {}),
      },
    };
  }

  // M11-8C Package B: no committed DeliveryRef, but a durable run.delivery_failed
  // bound to this runId → SAFE STRUCTURED FAILURE variant. The failure code is
  // projected through a closed set; unknown/malformed/injected values map to
  // "unknown" and are never echoed.
  const failedEvent = _findBoundDeliveryFailed(events, runId);
  if (failedEvent) {
    const code = safeProjectPackagingCode(failedEvent.deliveryCode);
    return {
      runId,
      terminalState,
      deliveryAvailable: false,
      deliveryRequested: true,
      deliveryFailure: { code },
    };
  }

  // 第 331a 批：worker 停手提问（无交付提交、无打包失败、无验证事件）。
  if (isWorkerQuestionTerminal(events, runId)) {
    return {
      runId,
      terminalState,
      deliveryAvailable: false,
      deliveryRequested: true,
      deliveryFailure: null,
      workerQuestion: projectWorkerQuestion(events, runId),
    };
  }

  // M12-13: a TERMINAL delivery-requested run with exactly one safe run-bound
  // workdir_escape violation surfaces isolationFailure — a SEPARATE settlement
  // from a packaging failure (deliveryFailure stays null; NO candidateInventory /
  // repackage / salvage / retry / stop / decision surface). Malformed/multiple
  // violations fail closed to the ambiguous marker.
  // M12-14: isolationFailure carries the additive closed-set { code, reason };
  // a historical reason-absent or malformed reason projects reason:null —
  // never upgraded, never echoed raw.
  if (_deliveryWasRequested(events, runId) && TERMINAL_STATES.includes(terminalState)) {
    const isolation = projectIsolationViolation(events, runId);
    if (isolation === "ambiguous") {
      return {
        runId,
        terminalState,
        deliveryAvailable: false,
        deliveryRequested: true,
        ambiguous: true,
      };
    }
    if (isolation?.code === "workdir_escape") {
      return {
        runId,
        terminalState,
        deliveryAvailable: false,
        deliveryRequested: true,
        deliveryFailure: null,
        isolationFailure: { code: "workdir_escape", reason: isolation.reason },
      };
    }
  }

  // No committed delivery and no packaging failure. This is normal for an
  // ordinary non-delivery run and a truthful pending state for a delivery run
  // that has not packaged yet; neither is an application error.
  return {
    runId,
    terminalState,
    deliveryAvailable: false,
    deliveryRequested: _deliveryWasRequested(events, runId),
    deliveryFailure: null,
  };
}

// ===== Private: M12-1S1 candidate inventory (read-only, fail-closed) =====
//
// When the durable bound packaging failure is exactly `disallowed_path`, the
// failure view gains an additive nullable `candidateInventory`: the candidate's
// ACTUAL changed paths vs the persisted ORIGINAL base/allowedPaths contract.
// Advisory only — never expands scope, repackages, stops/retries, or decides.
//
// Every gate below runs BEFORE the inventory reader is invoked; ANY failure
// collapses to null (never partial truth, never an unbound read):
//   1. an inventory reader was injected (the service never defaults the kernel);
//   2. a non-empty authorizedWorkspaceRoot authority was supplied;
//   3. workspace ownership proof (verifyRunWorkspaceOwnership SSOT);
//   4. exactly ONE bound run.started (envelope runId === requested runId) with a
//      usable delivery context (canonical baseCommit, non-empty allowedPaths)
//      and a worktreePath;
//   5. linked-worktree-at-base proof: the persisted worktreePath is a real Git
//      worktree top-level whose HEAD is EXACTLY the persisted original
//      baseCommit (proveWorkspaceRoot SSOT) — HEAD drift voids the proof.
// Only then is the reader invoked; a throwing reader also collapses to null.

/**
 * @param {object[]} events
 * @param {string} runId
 * @param {string} [authorizedWorkspaceRoot]
 * @param {Function} [computeInventoryFn]
 * @returns {object|null} the inventory, or null on any proof/read failure
 * @private
 */
function _computeSafeCandidateInventory(events, runId, authorizedWorkspaceRoot, computeInventoryFn) {
  try {
    if (typeof computeInventoryFn !== "function") return null;
    if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) return null;
    verifyRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
    const started = events.filter((e) => e && e.type === "run.started" && e.runId === runId);
    if (started.length !== 1) return null;
    const bound = started[0];
    const delivery = bound.delivery;
    if (!delivery || typeof delivery !== "object") return null;
    if (!isCanonicalCommitId(delivery.baseCommit)) return null;
    if (!Array.isArray(delivery.allowedPaths) || delivery.allowedPaths.length === 0) return null;
    if (typeof bound.worktreePath !== "string" || bound.worktreePath.length === 0) return null;
    // Linked-worktree-at-base proof (reuses the proveWorkspaceRoot SSOT: the path
    // must be a real Git worktree TOP-LEVEL — never a subdirectory — and all
    // Git failures throw). HEAD must be EXACTLY the persisted original base.
    // dirty 不参与此证明，读 root+HEAD 即可（TD-138：省一次 git status）。
    const proof = proveWorkspaceRoot(bound.worktreePath);
    if (proof.gitHead !== delivery.baseCommit) return null;
    const inventory = computeInventoryFn(bound.worktreePath, delivery.baseCommit, delivery.allowedPaths);
    return inventory ?? null;
  } catch {
    return null;
  }
}

/**
 * Terminal-failed recovery candidate inventory, keyed on the durable
 * classifyRecoveryCandidate kind ("backend_failed" | "process_missing" — the
 * latter since `runs settle` can settle an orphan terminal before an explicit
 * repackage). Same settled-delivery-fact exclusions + exact-base workspace +
 * complete non-empty untruncated inventory proof as the disallowed_path path.
 * @param {object[]} events
 * @param {string} runId
 * @param {string} [authorizedWorkspaceRoot]
 * @param {Function} [computeInventoryFn]
 * @param {"backend_failed"|"process_missing"} [expectedKind]
 * @returns {object|null}
 * @private
 */
function _computeSafeTerminalRecoveryCandidateInventory(
  events,
  runId,
  authorizedWorkspaceRoot,
  computeInventoryFn,
  expectedKind = "backend_failed",
) {
  if (classifyRecoveryCandidate(events, runId) !== expectedKind) return null;
  const boundEvents = events.filter((event) => event.runId === runId);
  if (boundEvents.some((event) => (
    event.type === "run.delivery_repackaged"
    || event.type === "run.delivery_created"
    || event.type === "run.delivery_verification_passed"
    || event.type === "run.delivery_verification_failed"
    || event.type === "run.delivery_verification_unavailable"
    || event.type === "run.delivery_accepted"
    || event.type === "run.delivery_rejected"
  ))) {
    return null;
  }
  const inventory = _computeSafeCandidateInventory(
    events,
    runId,
    authorizedWorkspaceRoot,
    computeInventoryFn,
  );
  if (!inventory) return null;
  if (
    inventory.originalAllowedTruncated
    || inventory.actualChangedTruncated
    || inventory.disallowedTruncated
    || inventory.actualChangedCount === 0
    || inventory.actualChangedPaths.length === 0
  ) {
    return null;
  }
  return inventory;
}

/**
 * M12-19: process_missing candidate inventory for a NONTERMINAL orphan whose
 * detached runner/provider process is provably gone.
 *
 * Unlike disallowed_scope/backend_failed (terminal-failed), process_missing is
 * the only NONTERMINAL recovery kind: the run is still "running" but the owning
 * process has disappeared. This mirrors _computeSafeTerminalRecoveryCandidateInventory's
 * shape but gates on the runtime liveness proof (proveProcessMissing) instead of
 * a terminal durable classification. The same exact-base workspace + complete
 * non-empty untruncated inventory proof applies; a single "unknown" liveness
 * result yields no candidate (it is always safe to not project).
 *
 * The liveness deps default to the real ownerLease/probe when omitted (production
 * point-in-time query); tests inject deterministic fakes. No PID/path is ever
 * placed on the returned inventory — only the bounded candidate paths.
 * @param {object[]} events
 * @param {string} runId
 * @param {string} [authorizedWorkspaceRoot]
 * @param {Function} [computeInventoryFn]
 * @param {{runDir?:string, now?:number, isAliveFn?:Function, ownerLeaseReader?:Function, thresholdMs?:number}} [livenessDeps]
 * @returns {object|null}
 * @private
 */
function _computeSafeProcessMissingCandidateInventory(
  events,
  runId,
  authorizedWorkspaceRoot,
  computeInventoryFn,
  livenessDeps,
) {
  if (!livenessDeps || typeof livenessDeps.runDir !== "string" || livenessDeps.runDir.length === 0) {
    return null;
  }
  if (proveProcessMissing(events, runId, livenessDeps).eligible !== true) return null;
  // A process_missing candidate must not coexist with any settled delivery fact
  // (the classifier's disqualifying durable-fact set already covers this, but
  // the inventory gate mirrors _computeSafeTerminalRecoveryCandidateInventory's shape).
  const boundEvents = events.filter((event) => event && event.runId === runId);
  if (boundEvents.some((event) => (
    event.type === "run.delivery_repackaged"
    || event.type === "run.delivery_created"
    || event.type === "run.delivery_verification_passed"
    || event.type === "run.delivery_verification_failed"
    || event.type === "run.delivery_verification_unavailable"
    || event.type === "run.delivery_accepted"
    || event.type === "run.delivery_rejected"
  ))) {
    return null;
  }
  const inventory = _computeSafeCandidateInventory(
    events,
    runId,
    authorizedWorkspaceRoot,
    computeInventoryFn,
  );
  if (!inventory) return null;
  if (
    inventory.originalAllowedTruncated
    || inventory.actualChangedTruncated
    || inventory.disallowedTruncated
    || inventory.actualChangedCount === 0
    || inventory.actualChangedPaths.length === 0
  ) {
    return null;
  }
  return inventory;
}

/**
 * M12-19: build the process_missing liveness deps from the service injectables.
 * Undefined probes are omitted so proveProcessMissing applies its real defaults
 * (the production point-in-time query); tests pass deterministic fakes.
 *
 * Lead correction (independent review): callers that re-prove liveness across a
 * bounded wait must NOT keep the returned object — `now` is a point-in-time
 * observation. Build a fresh object (re-invoking nowFn()) for every proof so a
 * lease that is fresh at wait entry but crosses the staleness threshold mid-wait
 * is re-evaluated against the live clock when each result is built.
 * @private
 */
function _livenessDeps(runDir, nowFn, isAliveFn, ownerLeaseReader) {
  return {
    runDir,
    now: typeof nowFn === "function" ? nowFn() : Date.now(),
    ...(typeof isAliveFn === "function" ? { isAliveFn } : {}),
    ...(typeof ownerLeaseReader === "function" ? { ownerLeaseReader } : {}),
  };
}

/**
 * 决定 0098：把 adoption 查询包成绝不抛错的形态。adoption 是 advisory 事实
 * （"主分支上有提交声明采纳了这个运行"，不是"已落地"），任何失败都折叠成
 * 闭集 unchecked（内部意外也一样——git_error 方向 fail-safe），绝不让交付
 * 读面本身失败。不核验运行归属（决定第 3 条）。
 * @private
 */
async function _safeAdoption(runId, repoRoot, gitFn, timeoutMs) {
  try {
    return await queryRunAdoption({
      repoRoot,
      runId,
      ...(typeof gitFn === "function" ? { gitFn } : {}),
      timeoutMs,
    });
  } catch {
    return { status: "unchecked", commits: [], truncated: false, uncheckedReason: "git_error", branch: null };
  }
}

/**
 * 第 120 批：交付读面的派生"被取代"（`supersededByRunId`）。
 * 只读、绝不抛错：任何失败折叠成 null（交付读面本身不因派生失败而失败）。
 * 谱系枚举 / 父边 / 合法性判定全部在 lineageSupersession 的唯一实现里；自身
 * 已裁决 / 未打包 / 未收口时那边直接返回（只读根转录判闭态）。
 * @private
 * @param {string} [descendantWorkspaceRoot] — 给了就要求后代 D 通过该根的归属
 *   核验（审查 A5：读面带出后代 runId 的前提）；不给则不核验（CLI 特权通道）
 * @returns {Promise<string|null>}
 */
async function _safeSupersededByRunId(events, runId, runDir, readTranscriptFn, descendantWorkspaceRoot) {
  try {
    if (!Array.isArray(events)) return null;
    const reader = createLineageSupersession({
      runDir,
      ...(readTranscriptFn ? { readTranscriptFn } : {}),
      ...(typeof descendantWorkspaceRoot === "string" && descendantWorkspaceRoot.length > 0
        ? { descendantWorkspaceRoot }
        : {}),
    });
    const derived = await reader.forRun({ runId, events });
    return derived.supersededByRunId ?? null;
  } catch {
    return null;
  }
}

/** 读面只对"交付可用、acceptance 仍 pending"的视图求值（其余恒无字段）。 */
function _mayBeSuperseded(view) {
  return view?.deliveryAvailable === true && view?.acceptance?.status === "pending";
}

/**
 * 第 120 批续修（审查 B1）：把派生结果附加到读面视图。只在确实被取代时加字段
 * （additive-conditional，与 waitWindowHint/continuableHint 同形——非被取代的
 * 读面形状逐字节不变，M11-10-SVC-09 的兼容契约保持）。
 * @private
 */
async function _attachSupersession(view, events, runId, runDir, readTranscriptFn, options) {
  if (options?.skipSupersession === true) return view;
  if (!_mayBeSuperseded(view)) return view;
  const supersededByRunId = await _safeSupersededByRunId(
    events, runId, runDir, readTranscriptFn, options?.descendantWorkspaceRoot,
  );
  if (supersededByRunId) view.supersededByRunId = supersededByRunId;
  return view;
}

// ===== Service: getRunDelivery (read-only point-in-time query) =====

/**
 * Get the read-only delivery status for a run.
 *
 * @param {object} input
 * @param {string} input.runId — must pass isValidRunId
 * @param {string} input.runDir — runs/ directory (host-owned)
 * @param {string} [input.authorizedWorkspaceRoot] — TD-324: 归属核验权威（供给时
 *   即时查询也核验归属，typed code 拒绝——与等待路径同款）；兼作 M12-1S1 只读
 *   candidate inventory 的授权根（缺省 => 不核验、candidateInventory null、不读）
 * @param {Function} [input.computeInventoryFn] — M12-1S1: injectable inventory
 *   reader; the service never defaults the kernel reader
 * @param {Function} [input.readTranscriptFn] — injectable for testing
 * @param {Function} [input.nowFn] — M12-19: injectable clock for the
 *   process_missing owner-lease freshness proof
 * @param {Function} [input.isAliveFn] — M12-19: injectable conservative PID
 *   probe for the process_missing liveness proof
 * @param {Function} [input.ownerLeaseReader] — M12-19: injectable owner-lease
 *   reader for the process_missing liveness proof
 * @param {string} [input.adoptionRepoRoot] — 决定 0098：adoption 查询的仓库根
 *  （CLI 的 --cwd 来源）。不触发任何 workspace ownership 核验；缺省回落到
 *   authorizedWorkspaceRoot（MCP 会话绑定根），两者都没有 → unchecked/unbound。
 * @param {Function} [input.adoptionGitFn] — injectable adoption git executor
 * @param {number} [input.adoptionTimeoutMs] — per-call adoption git timeout
 * @param {string} [input.descendantWorkspaceRoot] — 第 120 批续修（审查 A5）：
 *   派生"被取代"时要求被采纳的后代 D 通过该授权根的归属核验。CLI 传它自己的
 *   项目根（`--cwd` 派生）；MCP 传会话绑定根；不给则不核验。
 * @param {boolean} [input.skipSupersession] — 第 120 批续修（审查 B1）：调用方
 *   不消费派生结果时置 true（MCP 未绑定会话、review bundle 等），不做全库预筛。
 * @returns {Promise<object>} delivery view: {runId, terminalState, deliveryRef, verification, acceptance,
 *   [supersededByRunId]}（最后一项是第 120 批的派生事实：只在被取代时在场，不写事件、不改 acceptance）
 */
export async function getRunDelivery({
  runId,
  runDir,
  authorizedWorkspaceRoot,
  computeInventoryFn,
  readTranscriptFn,
  nowFn,
  isAliveFn,
  ownerLeaseReader,
  adoptionRepoRoot,
  adoptionGitFn,
  adoptionTimeoutMs,
  descendantWorkspaceRoot,
  skipSupersession,
}) {
  if (!runId || typeof runId !== "string") throw new Error("getRunDelivery: runId is required");
  if (!runDir || typeof runDir !== "string") throw new Error("getRunDelivery: runDir is required");
  if (!isValidRunId(runId)) throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);

  const _readTranscript = readTranscriptFn ?? readTranscript;
  const filePath = resolveTranscriptPath(runDir, runId);
  const events = await _readTranscript(filePath);

  // TD-324（83 批 W2）：即时查询与等待路径（getRunDeliveryReadiness 初始读同款）
  // 一样核验归属——authorizedWorkspaceRoot 供给时 fail-closed（typed code 供适配
  // 层给归属拒绝专属文案），先于任何投影/盘点/adoption 读取。CLI 调用方不传该参
  // 数（human/ops 无绑定），行为不变。
  if (authorizedWorkspaceRoot !== undefined) {
    verifyRunWorkspaceOwnershipTyped(events, authorizedWorkspaceRoot, runId);
  }

  // R20 (TD-128 M5)：point-in-time 查询的 terminalState 绑定到请求 runId
  // （R15 范式，projectDeliveryReadiness :364 同款——文件内最后一处无绑定
  // findState）。语义 = 不可归属（全无信封 legacy / 零绑定事件）→ "pending"
  // 非终态路径，绝不凭不可归属事件投影终态。同受保护的面（比原登记更宽）：
  // ① gatherDeliveryView :588 的 isolation 投影门（TERMINAL_STATES.includes
  // (terminalState)）——外 run 伪终态不再武装隔离结算；② 候选"恢复出现"效应
  // 两个方向——绑定前外 run completed 尾条曾把真实 failed run 读成 completed、
  // 压制 backend_failed 候选分支（:863 的 failed 门），外 run failed 尾条曾为
  // 非 failed run 凭空打开该门；process_missing 非终态门（:883-884）同受保护
  // ——候选投影自 R20 起只由本 run 自身事件门控（使用手册已写明）。
  const terminalState = findState(events.filter((e) => e && e.runId === runId));
  const view = gatherDeliveryView(events, runId, terminalState);
  // M11-10 closeout: a durable conflict (cross-run injection / malformed bound
  // event) must fail closed for the point-in-time query too — never echo a raw
  // ref/path. Fixed message; no dynamic ref content is leaked.
  if (view.ambiguous) throw new Error("delivery facts ambiguous");
  // Candidate inventory is additive and authority-bound. The original
  // disallowed_path recovery and M12-4A backend-failure recovery share the
  // same exact-base inventory proof; every other state omits the fields.
  // M12-13: an isolation-failure settlement is NOT a recovery candidate — no
  // candidateInventory surfaces on that path.
  if (view.deliveryFailure?.code === "disallowed_path" && !view.isolationFailure) {
    view.candidateInventory = _computeSafeCandidateInventory(
      events, runId, authorizedWorkspaceRoot, computeInventoryFn,
    );
    view.candidateKind = view.candidateInventory ? "disallowed_scope" : null;
  } else if (
    view.deliveryAvailable === false
    && view.deliveryFailure === null
    && !view.isolationFailure
    && view.deliveryRequested === true
    && view.terminalState === "failed"
    && !isWorkerQuestionTerminal(events, runId)
  ) {
    // Terminal failed: backend_failed (backend crashed after a verified stop)
    // or process_missing — the run may have been settled terminal by
    // `runs settle` after its runner died; an explicit run_delivery_repackage
    // still recovers it, so the settled run keeps its candidate projection
    // (same exact-base + complete inventory proof, keyed on the durable
    // classifyRecoveryCandidate kind).
    const backendInventory = _computeSafeTerminalRecoveryCandidateInventory(
      events, runId, authorizedWorkspaceRoot, computeInventoryFn, "backend_failed",
    );
    if (backendInventory) {
      view.candidateInventory = backendInventory;
      view.candidateKind = "backend_failed";
    } else {
      const settledInventory = _computeSafeTerminalRecoveryCandidateInventory(
        events, runId, authorizedWorkspaceRoot, computeInventoryFn, "process_missing",
      );
      if (settledInventory) {
        view.candidateInventory = settledInventory;
        view.candidateKind = "process_missing";
      }
    }
  } else if (
    // M12-19: a NONTERMINAL orphan whose detached runner/provider process is
    // provably gone projects an advisory process_missing candidate — same
    // exact-base workspace + complete non-empty untruncated inventory proof,
    // gated on the runtime liveness SSOT. Read-only: appends nothing, never
    // terminalizes. The Lead must explicitly call run_delivery_repackage to
    // settle it; this projection is never semantic acceptance.
    view.deliveryAvailable === false
    && view.deliveryFailure === null
    && !view.isolationFailure
    && view.deliveryRequested === true
    && RUN_STATES.includes(view.terminalState)
    && !TERMINAL_STATES.includes(view.terminalState)
  ) {
    const candidateInventory = _computeSafeProcessMissingCandidateInventory(
      events, runId, authorizedWorkspaceRoot, computeInventoryFn,
      _livenessDeps(runDir, nowFn, isAliveFn, ownerLeaseReader),
    );
    if (candidateInventory) {
      view.candidateInventory = candidateInventory;
      view.candidateKind = "process_missing";
    } else {
      // M12-19: the orphan entered the advisory branch (delivery requested,
      // nonterminal) but the runtime liveness proof failed (child alive, fresh/
      // corrupt owner, malformed session, …). The advisory collapses to an
      // explicit null — matches the MCP wire contract (candidateKind/
      // candidateInventory are .nullable()). Scoped to THIS branch so ordinary
      // non-delivery runs keep the legacy absent-key shape (zero drift).
      view.candidateInventory = null;
      view.candidateKind = null;
    }
  }
  // 决定 0098：每个返回形态都带 adoption（交付不可用、隔离失败、打包失败、
  // 未请求交付都带）。仓库根取调用方给的 authorizedWorkspaceRoot（MCP 会话
  // 绑定；CLI 经 adoptionRepoRoot 传 --cwd，避免把 CLI cwd 误接成 inventory
  // 的授权根——readiness 路径的 authorizedWorkspaceRoot 会触发归属核验）；
  // 未给 → unchecked/unbound，不跑 git。扫主分支全历史（不按交付的 base 收窄）。
  view.adoption = await _safeAdoption(
    runId,
    adoptionRepoRoot ?? authorizedWorkspaceRoot,
    adoptionGitFn,
    adoptionTimeoutMs,
  );
  // 第 120 批：派生"被取代"（不写事件、不改 acceptance）。只在交付可用且
  // acceptance 仍 pending 时求值；跳过时不做任何全库预筛。
  await _attachSupersession(view, events, runId, resolve(runDir), _readTranscript, {
    descendantWorkspaceRoot,
    skipSupersession,
  });
  return view;
}

// ===== Service: getRunDeliveryReadiness (read-only bounded wait) =====
//
// M11-10: project the closed-set readiness and, when it is a waiting state,
// bounded-poll the transcript until it settles or waitMs expires. Strictly
// read-only: zero transcript append, zero owner file, zero state change. It
// never stop/retry/accept/rejects.
//
// Architectural contract (same as runWait / getRunDelivery):
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Validates waitMs itself (shared business boundary) using the same
//     constants the MCP schema is built from, so a direct service caller that
//     passes an out-of-range waitMs is rejected.

/**
 * Build the readiness result object from the current view. Centralizes the
 * shape so the early-return and deadline-expired paths cannot diverge.
 *
 * M11-10 closeout (auditor blockers 1 & 2): the readiness projection and the
 * runId-bound reconstruction share ONE truth, enforced here:
 *   - If the reconstruction detected a durable conflict (cross-run injection /
 *     malformed bound event), the readiness collapses to `ambiguous` — never
 *     echo the conflicting ref (the ambiguous view already carries no ref).
 *   - Executable invariant: `reviewable ⇒ deliveryAvailable === true`. If the
 *     two authorities ever disagree (e.g. a non-canonical commit slipped past
 *     the label but the reconstruction found no usable delivery), fail closed to
 *     `ambiguous` instead of surfacing an inconsistent reviewable +
 *     deliveryAvailable:false state. The label and the view never carry raw
 *     ref/path/reason on this path.
 * @param {object} [inventoryOpts] — M12-1S1: { authorizedWorkspaceRoot,
 *   computeInventoryFn } for the additive nullable candidateInventory
 * @private */
function _buildReadinessResult(runId, events, terminalState, readiness, waitReturnedEarly, inventoryOpts = {}) {
  const view = gatherDeliveryView(events, runId, terminalState);
  let effectiveReadiness = view.ambiguous ? "ambiguous" : readiness;
  if (effectiveReadiness === "reviewable" && view.deliveryAvailable !== true) {
    effectiveReadiness = "ambiguous";
  }
  const result = {
    runId,
    readiness: effectiveReadiness,
    waitReturnedEarly,
    terminalState,
    deliveryAvailable: view.deliveryAvailable,
    deliveryRequested: view.deliveryRequested,
    deliveryRef: view.deliveryRef ?? null,
    deliveryFailure: view.deliveryFailure ?? null,
    // M12-13: structured isolation failure (e.g. { code: "workdir_escape" }).
    // SEPARATE from deliveryFailure (a packaging failure); never a candidate
    // inventory / repackage / salvage / retry / stop / decision surface.
    isolationFailure: view.isolationFailure ?? null,
    // 第 331a 批：worker 停手提问的闭集 kind（有界 { kind } 或 null）。
    workerQuestion: view.workerQuestion ?? null,
    verification: view.verification ?? null,
    // M12-6 Package 3B2a: forward the additive original/effective/reverify
    // projection from the shared view gatherer — same truth as the
    // point-in-time query, so the wait and point-in-time paths cannot diverge.
    effectiveVerification: view.effectiveVerification ?? null,
    reverify: view.reverify ?? null,
    acceptance: view.acceptance ?? null,
  };
  // Same candidate projection and proof gates as the point-in-time query.
  // M12-13: an isolation-failure settlement is NOT a packaging/backend-failure
  // recovery candidate — no candidateInventory surfaces on that path.
  if (result.deliveryFailure?.code === "disallowed_path" && !result.isolationFailure) {
    result.candidateInventory = _computeSafeCandidateInventory(
      events, runId, inventoryOpts.authorizedWorkspaceRoot, inventoryOpts.computeInventoryFn,
    );
    result.candidateKind = result.candidateInventory ? "disallowed_scope" : null;
  } else if (
    result.deliveryAvailable === false
    && result.deliveryFailure === null
    && !result.isolationFailure
    && result.deliveryRequested === true
    && result.terminalState === "failed"
    && !isWorkerQuestionTerminal(events, runId)
  ) {
    // Same two durable kinds as the point-in-time query's terminal-failed
    // branch: backend_failed, or process_missing settled terminal by
    // `runs settle` (still explicitly repackage-recoverable).
    const backendInventory = _computeSafeTerminalRecoveryCandidateInventory(
      events, runId, inventoryOpts.authorizedWorkspaceRoot, inventoryOpts.computeInventoryFn, "backend_failed",
    );
    if (backendInventory) {
      result.candidateInventory = backendInventory;
      result.candidateKind = "backend_failed";
    } else {
      const settledInventory = _computeSafeTerminalRecoveryCandidateInventory(
        events, runId, inventoryOpts.authorizedWorkspaceRoot, inventoryOpts.computeInventoryFn, "process_missing",
      );
      if (settledInventory) {
        result.candidateInventory = settledInventory;
        result.candidateKind = "process_missing";
      }
    }
  } else if (
    // M12-19: advisory process_missing candidate on the wait path too — same
    // proof gates as the point-in-time query. A nonterminal orphan that stays
    // unsettled through the bounded wait surfaces its advisory candidate at
    // deadline, so a Lead's bounded read sees it without a second model turn.
    //
    // Lead correction (independent review): construct FRESH liveness deps for
    // every _buildReadinessResult invocation. Do NOT reuse a `now` captured at
    // wait entry — the poll early-return, read-failure/ambiguous, and deadline
    // builds must each observe the CURRENT now/owner/PID. A lease fresh at wait
    // start that crosses the staleness threshold mid-wait must be re-evaluated
    // against the live clock when this result is built.
    result.deliveryAvailable === false
    && result.deliveryFailure === null
    && !result.isolationFailure
    && result.deliveryRequested === true
    && RUN_STATES.includes(result.terminalState)
    && !TERMINAL_STATES.includes(result.terminalState)
  ) {
    const candidateInventory = _computeSafeProcessMissingCandidateInventory(
      events, runId, inventoryOpts.authorizedWorkspaceRoot, inventoryOpts.computeInventoryFn,
      inventoryOpts.buildLivenessDeps(),
    );
    if (candidateInventory) {
      result.candidateInventory = candidateInventory;
      result.candidateKind = "process_missing";
    }
  }
  return result;
}

/**
 * Project delivery readiness and optionally wait (bounded, read-only) for it to
 * settle. Workspace/runId-bound: when `authorizedWorkspaceRoot` is supplied the
 * run must belong to that workspace (reuses verifyRunWorkspaceOwnership). The
 * wait is non-busy (it sleeps between re-reads) and writes nothing.
 *
 * @param {object} input
 * @param {string} input.runId — must pass isValidRunId
 * @param {string} input.runDir — runs/ directory (host-owned)
 * @param {number} input.waitMs — integer in [DELIVERY_WAIT_MS_MIN, DELIVERY_WAIT_MS_MAX]
 * @param {string} [input.authorizedWorkspaceRoot] — MCP workspace binding
 * @param {Function} [input.computeInventoryFn] — injectable candidate
 *   inventory reader for an eligible recovery candidate
 * @param {Function} [input.readTranscriptFn] — injectable for testing
 * @param {Function} [input.sleepFn] — injectable sleep (testing)
 * @param {Function} [input.nowFn] — injectable clock (testing)
 * @param {Function} [input.isAliveFn] — M12-19: injectable conservative PID
 *   probe for the process_missing liveness proof
 * @param {Function} [input.ownerLeaseReader] — M12-19: injectable owner-lease
 *   reader for the process_missing liveness proof
 * @param {number} [input.pollIntervalMs] — internal poll interval (testing)
 * @param {Function} [input.onPoll] — optional keepalive hook ({index,fraction});
 *   the MCP adapter wires it to notifications/progress. Read-only: a notification, not a write.
 * @param {string} [input.adoptionRepoRoot] — 决定 0098：adoption 查询的仓库根
 *  （CLI 的 --cwd 来源；不触发 ownership 核验）。缺省回落 authorizedWorkspaceRoot
 *  （MCP 会话绑定根）；都没有 → unchecked/unbound。
 * @param {Function} [input.adoptionGitFn] — injectable adoption git executor
 * @param {number} [input.adoptionTimeoutMs] — per-call adoption git timeout
 * @param {string} [input.descendantWorkspaceRoot] — 第 120 批续修（审查 A5）：
 *   派生"被取代"时被采纳的后代 D 必须通过的授权根（MCP 绑定根 / CLI 项目根）。
 * @param {boolean} [input.skipSupersession] — 第 120 批续修（审查 B1）：调用方
 *   不消费派生结果时置 true（review bundle），不做全库预筛。等待到期仍未收口
 *   时也不推导（同一审查条：到期结果不给 nextStep）。
 * @returns {Promise<object>} { runId, readiness, waitReturnedEarly, terminalState,
 *   deliveryAvailable, deliveryRef, deliveryFailure, verification, acceptance,
 *   supersededByRunId（第 120 批派生事实：仅被取代时在场，收口且未被自己裁定时才可能非空）,
 *   adoption, [waitWindowHint]（仅到期）, [continuableHint]（决定 0112：仅
 *   settled/delivery_settled 提前返回——收口且未采纳时可续谱系成员的内部布尔，
 *   MCP 适配层据此给 delivery_continuable 的 nextStep）,
 *   [resumedHint]（第 165 批 final：同一路径附带的内部布尔——该运行被崩溃重放
 *   过，MCP 适配层据此给 parent_resumed 的 nextStep）；两个内部布尔都不进 CLI
 *   输出 }
 */
export async function getRunDeliveryReadiness({
  runId,
  runDir,
  waitMs,
  authorizedWorkspaceRoot,
  computeInventoryFn,
  readTranscriptFn,
  sleepFn,
  nowFn,
  isAliveFn,
  ownerLeaseReader,
  pollIntervalMs,
  onPoll,
  adoptionRepoRoot,
  adoptionGitFn,
  adoptionTimeoutMs,
  descendantWorkspaceRoot,
  skipSupersession,
}) {
  if (!runId || typeof runId !== "string") throw new Error("getRunDeliveryReadiness: runId is required");
  if (!runDir || typeof runDir !== "string") throw new Error("getRunDeliveryReadiness: runDir is required");
  if (!isValidRunId(runId)) throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  // Shared business boundary: validate waitMs independently of any caller schema.
  if (!Number.isInteger(waitMs) || waitMs < DELIVERY_WAIT_MS_MIN || waitMs > DELIVERY_WAIT_MS_MAX) {
    throw new Error(
      `waitMs must be an integer in [${DELIVERY_WAIT_MS_MIN}, ${DELIVERY_WAIT_MS_MAX}], got: ${JSON.stringify(waitMs)}`,
    );
  }

  const _readTranscript = readTranscriptFn ?? readTranscript;
  const _sleep = sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const _now = nowFn ?? (() => Date.now());
  const pollInterval = pollIntervalMs ?? DELIVERY_WAIT_POLL_INTERVAL_MS;

  const filePath = resolveTranscriptPath(resolve(runDir), runId);

  let events = await _readTranscript(filePath);
  if (authorizedWorkspaceRoot !== undefined) {
    verifyRunWorkspaceOwnershipTyped(events, authorizedWorkspaceRoot, runId);
  }
  // R20 (TD-128 M5)：readiness 握手的初始读 terminalState 同款绑定（与上方
  // point-in-time 查询、projectDeliveryReadiness :364 同一 runId、同一 R15
  // 范式）——外 run 伪终态尾条不再驱动初始 terminalState/候选门；不可归属 →
  // "pending" 非终态路径。
  let terminalState = findState(events.filter((e) => e && e.runId === runId));
  let readiness = projectDeliveryReadiness(events, runId);
  // 决定 0095：等待去留由收口判定决定，不再只看 readiness 是否为等待态——
  // "验证中拒收"与"reverify pending"两种形状的 readiness 是 reviewable、但尚未
  // 收口，必须真正等待；settled 与 undeterminable（malformed/ambiguous 等不可
  // 由等待改善的持久事实）立即返回。
  let settlement = determineRunSettlement(events, runId);
  // Candidate-inventory authority/reader, threaded into every readiness
  // result build and consumed only by an eligible recovery candidate.
  //
  // M12-19 Lead correction (independent review): do NOT capture nowFn()/Date.now
  // at wait entry. The process_missing liveness proof depends on owner-lease
  // freshness, which is a function of the current clock — and the clock advances
  // during the bounded wait. Stash a buildLivenessDeps() thunk instead of a
  // pre-built object: every _buildReadinessResult invocation (the non-waiting
  // early-return, each poll early-return, the read-failure/ambiguous build, and
  // the deadline build) calls it to construct a FRESH { runDir, now, probes }
  // against the live clock, so a lease that is fresh at wait start but crosses
  // the staleness threshold mid-wait is re-evaluated when the result is built.
  // Point-in-time getRunDelivery is unaffected: it builds a single observation.
  const inventoryOpts = {
    authorizedWorkspaceRoot,
    computeInventoryFn,
    buildLivenessDeps: () => _livenessDeps(resolve(runDir), nowFn, isAliveFn, ownerLeaseReader),
  };
  // 决定 0098 第 5 条：adoption 的 git 查询只在返回前算一次，绝不进轮询——
  // 每条返回路径都经 finishWithAdoption 收尾（等待 N 轮也只查一次 git）。
  const adoptionRoot = adoptionRepoRoot ?? authorizedWorkspaceRoot;
  /**
   * @param {object} result
   * @param {boolean} [allowSupersession] — 审查 B1：等待到期仍未收口时不推导
   *   （到期结果不给 nextStep；且有了"自身已收口"条件本来也推不出）。
   */
  const finishWithAdoption = async (result, allowSupersession = true) => {
    result.adoption = await _safeAdoption(
      runId,
      adoptionRoot,
      adoptionGitFn,
      adoptionTimeoutMs,
    );
    // 第 120 批：与即时查询同一派生（收口提前返回路径）。只在确实被取代时加
    // 字段；绝不抛错、绝不写事件。
    if (allowSupersession) {
      await _attachSupersession(result, events, runId, resolve(runDir), _readTranscript, {
        descendantWorkspaceRoot,
        skipSupersession,
      });
    }
    return result;
  };
  // 决定 0112：settled 且 reason=delivery_settled 的提前返回附带内部布尔
  // continuableHint 与 resumedHint（与收口判定同一份快照；不进
  // buildRunDeliveryPayload 的 BASE 出参，也不进到期/读失败路径——到期未收口照旧
  // 只有 waitWindowHint）。调用方按 === true 消费；读失败一律 fail-closed 为
  // false；两个都只给适配层（MCP 选 nextStep）用，CLI 输出面自己剔除。
  const finishSettledWithAdoption = async (result) => {
    if (settlement?.status === "settled" && settlement.reason === "delivery_settled") {
      // 第 165 批（final）：重放过的运行不能续派——适配层的交付 nextStep 改说
      // 这一句，不再建议 run_continue 接回会话。
      result.resumedHint = events.some((e) => e && e.type === "run.rerun" && e.runId === runId);
      result.continuableHint = await deliveryContinuableHint({
        events,
        runId,
        runDir: resolve(runDir),
        readTranscriptFn: _readTranscript,
      });
    }
    return finishWithAdoption(result);
  };

  // 决定 0095：等待去留——两个等待态照旧等待；终态 run 上 readiness 为
  // reviewable 但收口判定仍 unsettled（验证中拒收 / reverify pending）也等待；
  // 其余一切（settled、ambiguous/malformed、not_requested / packaging_failed、
  // 非终态的 reviewable）立即返回——等待改变不了它们。
  if (!SETTLEMENT_WAITING_READINESS.has(readiness)
    && !(readiness === "reviewable" && settlement.status === "unsettled" && settlement.reason !== "not_terminal")) {
    return finishSettledWithAdoption(_buildReadinessResult(runId, events, terminalState, readiness, true, inventoryOpts));
  }

  // Bounded wait loop (non-busy: sleep between re-reads). Capture the start
  // time ONCE so the deadline and the keepalive fraction share one baseline.
  const startNow = _now();
  const deadline = startNow + waitMs;
  let pollIndex = 0;
  // Set when a re-read fails after the initial read succeeded. The post-loop
  // path uses this to fail closed to `ambiguous` instead of returning the stale
  // waiting snapshot as an ordinary deadline expiry.
  let readFailed = false;

  while (_now() < deadline) {
    const remaining = deadline - _now();
    if (remaining <= 0) break;
    // Non-busy: sleep for the poll interval (or the remaining time, whichever
    // is shorter) before re-reading. This yields the event loop between polls.
    await _sleep(Math.min(pollInterval, remaining));

    try {
      events = await _readTranscript(filePath);
    } catch {
      // Initial read succeeded but a later re-read failed. Do NOT disguise the
      // stale waiting snapshot as an ordinary deadline expiry (that would
      // return readiness:<last waiting>, waitReturnedEarly:false). Fail closed
      // to the EXISTING ambiguous closed-set value and return early below. No
      // new state, no error echo, no auto stop/retry/decision — the Lead decides.
      readFailed = true;
      break;
    }
    // M12-14 poll-snapshot closeout: EVERY successful poll re-read re-proves
    // workspace ownership BEFORE findState / projectDeliveryReadiness / result
    // building derive anything from the new snapshot (same gating and same
    // fail-closed authorization throw as the initial read — it is NOT a read
    // failure). The initial read's authorization must not carry over: a
    // transcript replaced between polls with facts from outside the authorized
    // workspace must never drive readiness/delivery results. The throw
    // propagates, so the caller sees the SAME fixed error the initial read
    // would raise.
    if (authorizedWorkspaceRoot !== undefined) {
      verifyRunWorkspaceOwnershipTyped(events, authorizedWorkspaceRoot, runId);
    }
    // R20 (TD-128 M5)：等待循环内每次 poll 快照的 terminalState 同款绑定过滤
    // （与初始读同一 runId、同一 R15 范式）——poll 内外 run 伪终态尾条不再
    // 翻转 terminal-during-wait 提前返回的终态事实/候选门。
    terminalState = findState(events.filter((e) => e && e.runId === runId));
    readiness = projectDeliveryReadiness(events, runId);
    settlement = determineRunSettlement(events, runId);
    // 决定 0095：轮内同款判定——等待态照旧；终态 reviewable-but-unsettled 继续
    // 等；其余（含中途出现的 ambiguous / settled / 非终态 reviewable）立即返回。
    if (!SETTLEMENT_WAITING_READINESS.has(readiness)
      && !(readiness === "reviewable" && settlement.status === "unsettled" && settlement.reason !== "not_terminal")) {
      return finishSettledWithAdoption(_buildReadinessResult(runId, events, terminalState, readiness, true, inventoryOpts));
    }

    // Keepalive: notify the caller that the poll is still alive. The fraction
    // is clamped to [0,1); the MCP adapter turns this into notifications/progress.
    if (typeof onPoll === "function") {
      pollIndex += 1;
      const elapsed = _now() - startNow;
      const fraction = waitMs > 0 ? Math.min(Math.max(elapsed / waitMs, 0), 0.999) : 0;
      try { await onPoll({ index: pollIndex, fraction }); } catch { /* keepalive failure must not break the wait */ }
    }
  }

  // A re-read failed after the initial read succeeded. The `events` snapshot is
  // now stale and cannot be trusted as a settled waiting fact. Fail closed to
  // the EXISTING closed-set `ambiguous` value and return early (before the
  // deadline-expiry path). This is not a new state, not an echoed error, and it
  // never stop/retry/accept/rejects.
  // 第 310 批：readFailed 是**服务内部**布尔（不进 BASE/wire，CLI 输出面自己剔除，
  // 与 continuableHint/resumedHint 同款）——适配层据此区分"读失败"与"成功读到但
  // 收口不明"，前者不把提醒行附到回执上。
  if (readFailed) {
    return finishWithAdoption({ ..._buildReadinessResult(runId, events, terminalState, "ambiguous", true, inventoryOpts), readFailed: true });
  }

  // Deadline expired while still pending. Return the truthful fact — this is
  // NOT an error: pending is a valid, honest readiness outcome. The caller
  // (Lead) decides what to do; the service never auto-stop/retry/accept/reject.
  // TD-137②：到期（waitReturnedEarly:false）附带同族上限交叉提示；提前返回
  // （settled / read-failed ambiguous）不带。MCP 适配层以显式键集合构造 wire
  // payload，该字段不进入合同形状。
  // 第 120 批续修（审查 B1）：到期仍未收口时不做"被取代"派生（调用方不用它，
  // 且等待窗口里再付一次全库预筛会撞宿主 60 秒上限）。
  const result = _buildReadinessResult(runId, events, terminalState, readiness, false, inventoryOpts);
  result.waitWindowHint = buildWaitWindowHint(DELIVERY_WAIT_MS_MAX);
  return finishWithAdoption(result, false);
}

// ===== Service: decideRunDelivery (durable decision) =====

/**
 * Record a Lead decision via the transcript primitive's atomic first-decision-wins.
 *
 * Does NOT reimplement terminal/verification/duplicate/commit-match rules —
 * those live inside tryAppendDecision's lock-scoped validation.
 *
 * @param {object} input
 * @param {string} input.runId
 * @param {string} input.runDir
 * @param {string} input.decision — "accepted" | "rejected"
 * @param {string} input.reason — trimmed non-empty
 * @param {string} [input.authorizedWorkspaceRoot] — per-call proved target root
 *        (MCP run_delivery_decide). When supplied, the run's ownership must
 *        match it — verified fail-closed (code workspace_not_authorized) before
 *        the locked append. CLI callers omit it (Owner/Lead privileged channel,
 *        same as runStop/collect).
 * @param {Function} [input.readTranscriptFn] — for lock-external context init only
 * @param {Function} [input.transcriptFactory] — injectable for testing (async (filePath, context) => transcript)
 * 线系卫生（第 242a 批第 2 轮 / TD-422）：accepted **不再**当场释放上游会话或回收工作树
 * ——收下后要能继续续接同一 worker；释放与回收统一推迟到 `wao worktree reclaim`
 * （applyWorktreeReclaim 对真正回收的运行释放会话）。
 * @returns {Promise<{accepted:true, event} | {accepted:false, existing}>}
 */
export async function decideRunDelivery({ runId, runDir, decision, reason, authorizedWorkspaceRoot, readTranscriptFn, transcriptFactory }) {
  if (!runId || typeof runId !== "string") throw new Error("decideRunDelivery: runId is required");
  if (!runDir || typeof runDir !== "string") throw new Error("decideRunDelivery: runDir is required");
  if (!isValidRunId(runId)) throw new Error(`Invalid runId: ${JSON.stringify(runId)}`);
  if (decision !== "accepted" && decision !== "rejected") {
    throw new Error(`decision must be "accepted" or "rejected", got: ${JSON.stringify(decision)}`);
  }
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (trimmedReason.length === 0) throw new Error("reason must be non-empty after trimming");

  const filePath = resolveTranscriptPath(runDir, runId);
  const _readTranscript = readTranscriptFn ?? readTranscript;

  // Lock-external read: initialize transcript context/seq only.
  // Authorization happens IN-LOCK inside tryAppendDecision.
  const events = await _readTranscript(filePath);

  // the MCP boundary passes the per-call proved target root; the
  // run's ownership must match it (ownership SSOT — mismatched/missing/
  // malformed ownership fails closed with code workspace_not_authorized, which
  // the MCP adapter reports as a fixed refusal) BEFORE any decision append or
  // session release. CLI callers omit the parameter.
  if (authorizedWorkspaceRoot !== undefined) {
    assertRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
  }

  const context = {
    runId,
    agentId: events[0]?.agentId ?? "unknown",
    initialSeq: findLastEventSeq(events),
  };

  let transcript;
  if (transcriptFactory) {
    transcript = await transcriptFactory(filePath, context);
  } else {
    transcript = new JsonlTranscript(filePath, context);
  }

  // 第 242a 批第 2 轮（TD-422）：accepted 只落裁决事实——不在这里放树、不删上游会话。
  // 两件线系卫生都推迟到 `wao worktree reclaim`（收下后仍能续接同一 worker；回收之后
  // 续接才以 missing_worktree 拒绝）。
  return transcript.tryAppendDecision({ decision, reason: trimmedReason });
}

// ===== M12-6 Package 3B2a + M12-9: decision-rejection classification (single authority) =====
//
// The MCP transport maps EXPECTED policy rejections to structured outcomes with
// a CLOSED-SET rejectionReason instead of MCP isError. This module is the ONE
// application-level authority for that classification — the transport never
// regex-matches error text itself. It covers every durable gate the decision
// primitives can raise:
//   - tryAppendDecision gate errors (verification / terminal / reject-gate)
//   - validateDeliveryFacts durable-facts errors (unavailable / malformed)
// "already_decided" is not a throw: the primitive returns {accepted:false,
// existing}, and the transport emits it on that result path.
//
// M12-9: the machine protocol is a TYPED code, never a parsed message. The
// decision authority (transcript.js) throws the dedicated
// DeliveryDecisionPolicyError carrying a code from its frozen
// DELIVERY_DECISION_POLICY_CODES SSOT. This module DERIVES its rejection codes
// from that SSOT (appending the non-error already_decided outcome code) and
// classifies ONLY the dedicated type whose code is in the SSOT set. A plain
// Error — even with byte-identical old gate wording — is never classified
// (stays a fixed safe MCP error); an unknown code fails closed the same way.
// The classifier never returns raw message text.

export const DELIVERY_DECISION_REJECTION_CODES = Object.freeze([
  ...DELIVERY_DECISION_POLICY_CODES,
  "already_decided",
]);

/**
 * B92：accept 被 verification_failed 拒时，CLI（既有输出后追加一行）与 MCP
 * （content 里追加第二个 text 项）共用**同一句**固定提示——验证没过，WAO 不能
 * 把交付记为 accepted；已带自己的修正合入了它的内容的，按验证失败采纳协议
 * 登记。固定文本（手册页读法见 docs/usage/delivery.md 的同名节）；别的拒因
 * 与 reject 决策都不带。
 */
export const ACCEPT_VERIFICATION_FAILED_HINT =
  "Verification did not pass, so WAO cannot record this delivery as accepted. "
  + "If you already merged its content with corrections of your own, register that under the "
  + "verification-failed adoption protocol instead: wao manual delivery \"验证失败采纳协议\"";

/**
 * Classify a thrown policy error into the closed-set rejection code, or null
 * when the error is not a recognized policy rejection (unexpected/internal —
 * the caller keeps it a fixed safe error).
 * @param {unknown} err
 * @returns {string|null} one of DELIVERY_DECISION_REJECTION_CODES, or null
 */
export function classifyDeliveryDecisionRejection(err) {
  if (!(err instanceof DeliveryDecisionPolicyError)) return null;
  if (!DELIVERY_DECISION_POLICY_CODES.includes(err.code)) return null;
  return err.code;
}
