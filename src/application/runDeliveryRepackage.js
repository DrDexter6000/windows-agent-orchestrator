// src/application/runDeliveryRepackage.js
//
// M12-1S2: model-free delivery repackage for a retained disallowed_path
// packaging failure.
//
// When a delivery run terminally failed with packaging code `disallowed_path`,
// the Lead may pass { runId, allowedPaths } and WAO re-packages by REUSING the
// original run's persisted worktree / base / verification config:
//   - No model is called. No worker is resumed. No path is inferred. No
//     verification command is modified. Nothing is auto accepted/rejected.
//   - The Lead's allowedPaths is the ONLY scope authority: it must include the
//     ORIGINAL allowedPaths and cover EVERY actual changed path.
//   - The ORIGINAL verificationCommands/unavailableReason are reused
//     value-for-value; there is no caller override.
//
// Phased, reentrant, crash-recovery- and concurrency-safe state machine:
//   Phase 0  read transcript + prove preconditions (workspace-bound, terminal
//            failed, exactly one bound disallowed_path failure, original
//            delivery requested, no existing decision, one usable run.started).
//   Phase 1  recompute the FULL candidate inventory; reject on read-fail /
//            truncate / empty; prove the new scope is a superset of the original
//            and covers every actual changed path.
//   Phase 2  resolve the delivery commit (package-or-recover) — OUTSIDE the
//            transcript lock (contract #5). Deterministic: same inputs ⇒ same
//            commit.
//   Phase 3  lock-scoped CAS append of delivery_created + recovery provenance
//            (run.delivery_repackaged). Yields to an existing created event — so
//            a retry/competitor never creates a second commit or overwrites.
//   Phase 4  verify the delivery — OUTSIDE the transcript lock (reuses the
//            ORIGINAL verification config).
//   Phase 5  lock-scoped CAS append of the verification outcome. Yields to an
//            existing outcome — a retry continues from the created stage without
//            re-packaging and without a second outcome.
//
// TD-226 (zero-observability failure): every EXPECTED policy rejection below
// is a TYPED closed-set code thrown via RepackageRejectionError (the M12-9
// run_delivery_decide discipline — the machine protocol is the type + code,
// never parsed message text). The MCP transport maps a typed rejection to a
// normal structured outcome carrying rejectionReason. After a readable
// transcript exists, each typed rejection ALSO appends exactly one bounded
// audit fact (`run.delivery_repackage_rejected`, payload { rejectionReason }
// — no paths, no credentials) so the attempt is observable in the transcript;
// the audit append is secondary and can never mask the typed rejection. Only
// genuinely unexpected failures (Git packaging, verifier crash, append/lock
// infra, non-ENOENT read errors) stay plain throws and add no rejection audit.
// Earlier phases may already have changed Git or appended durable facts.
//
// Architectural contract:
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Depends on transcript.js, delivery.js, deliveryVerification.js,
//     candidateInventory.js, and the workspace-ownership proof modules.

import { join } from "node:path";

import {
  readTranscript,
  findState,
  findLastEventSeq,
  JsonlTranscript,
  validateDeliveryFacts,
  findValidRepackageProvenance,
  classifyRecoveryCandidate,
  TERMINAL_STATES,
  RECOVERY_CANDIDATE_KINDS,
  PROCESS_MISSING_RECOVERY_REASON,
  PROCESS_MISSING_CONFIRMED_TYPE,
  RepackageCasPolicyError,
  REPACKAGE_CAS_POLICY_CODES } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import {
  assertCommittedDeliveryRef,
  isValidRunId,
  isCanonicalCommitId,
  isPathAllowed,
  resolveDeliveryCommit,
  validateAllowedPaths,
  validateNewAllowedPaths,
  DeliveryError,
  VERIFICATION_TIMEOUT_MS_MIN,
  VERIFICATION_TIMEOUT_MS_MAX,
} from "../delivery.js";
import { verifyDelivery, createCallerGate } from "../deliveryVerification.js";
import {
  computeCandidateInventory,
  INVENTORY_PATHS_LIMIT,
} from "./candidateInventory.js";
import { MAX_PATH_LENGTH } from "./deliveryReview.js";
import { verifyRunWorkspaceOwnership } from "./runWorkspaceOwnership.js";
import { proveWorkspaceRoot } from "./workspaceBinding.js";
import { proveProcessMissing } from "./processRecovery.js";
// B91（TD-337/TD-345）：验证期间持 owner 心跳租约的缺省实现（写进调用方传入的
// runDir；测试可经 ownerLeaseHolder 注入缝换桩或指向临时目录）。
import { createOwnerLeaseHolder } from "./ownerLeaseWrite.js";

// ===== TD-226: closed-set repackage rejection codes (single authority) =====
//
// The frozen SSOT for EXPECTED policy rejections. A code is thrown ONLY via
// RepackageRejectionError — never parsed from a human message. The classifier
// below accepts nothing but the dedicated type + a member of this set; a plain
// Error (even with byte-identical gate wording) and an unknown code both fail
// closed to the caller's fixed safe error.

export const REPACKAGE_REJECTION_CODES = Object.freeze([
  // Lead-side input failed the service shape gates (runId/runDir/allowedPaths entry/limit).
  "malformed_input",
  // runs/<runId>.jsonl does not exist — no candidate to repackage (no audit event is written for it).
  "run_not_found",
  // The run does not belong to the authorized workspace root (or no root was supplied).
  "workspace_not_authorized",
  // Outside the eligibility closed set: terminal not failed, durable recovery facts unclassifiable, original delivery never requested, or a Lead decision already exists.
  "candidate_ineligible",
  // The persisted run.started delivery contract is unusable (not exactly one bound run.started; missing worktreePath/baseCommit/allowedPaths/verification declaration; malformed verificationTimeoutMs).
  "candidate_contract_malformed",
  // The worktree is missing/unprovable, its index reset to the proven baseline failed (决定 0130: worker-staged entries are reset before packaging — only a failed reset or a staged addition the worktree ignores lands here), or its HEAD has left the original base WITHOUT being a provable WAO delivery commit for this run (recover proof: wao/<runId> branch, single parent == base, exact message/identity, clean tree). A provable drifted HEAD is RECOVERED (source:"recovered"), not rejected (TD-233).
  "worktree_unusable",
  // The candidate inventory read failed — the candidate cannot be enumerated.
  "inventory_unavailable",
  // Some inventory list was truncated — the scope-coverage proof cannot be trusted.
  "inventory_incomplete",
  // The candidate has zero actual changed paths — nothing to package.
  "inventory_empty",
  // The new allowedPaths narrow the original contract or fail to cover every actual changed path / the existing delivery's changedFiles.
  "scope_violation",
  // The existing durable delivery chain is orphaned/ambiguous/unbound (created/outcome/provenance counts or binding contradict).
  "durable_chain_inconsistent",
  // process_missing settlement lost the first-terminal-wins race to a terminal that is not independently recovery-eligible.
  "concurrent_terminal_ineligible",
  // The process_missing liveness proof failed — the detached runner may still be alive; retry later or stop it explicitly.
  "liveness_proof_failed",
]);

/**
 * TD-226: the dedicated error type for repackage policy rejections.
 * `code` is the machine protocol (a member of REPACKAGE_REJECTION_CODES);
 * `message` is human diagnostics ONLY and is never parsed by consumers.
 */
export class RepackageRejectionError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "RepackageRejectionError";
    this.code = code;
  }
}

/**
 * Classify a thrown policy error into the closed-set rejection code, or null
 * when the error is not a recognized policy rejection (unexpected/internal —
 * the caller keeps it a fixed safe error).
 * @param {unknown} err
 * @returns {string|null} one of REPACKAGE_REJECTION_CODES, or null
 */
export function classifyRepackageRejection(err) {
  if (!(err instanceof RepackageRejectionError)) return null;
  if (!REPACKAGE_REJECTION_CODES.includes(err.code)) return null;
  return err.code;
}

// TD-231: deliberately local to the resolve call site, not a global
// DeliveryError classifier. Packaging/rollback faults must remain unexpected.
const REPACKAGE_DELIVERY_POLICY_CODES = Object.freeze({
  artifact_mismatch: "worktree_unusable",
  disallowed_path: "scope_violation",
  pre_staged_changes: "worktree_unusable",
  empty_diff: "inventory_empty",
});

const REPACKAGE_VERIFICATION_OUTCOME_TYPES = new Set([
  "run.delivery_verification_passed",
  "run.delivery_verification_failed",
  "run.delivery_verification_unavailable",
]);

export const REPACKAGE_ALLOWED_PATHS_LIMIT = INVENTORY_PATHS_LIMIT;
// 第 137a 批：单条 allowedPath 的长度上限。服务在共用 allowedPaths 校验之后按
// 这个数复验（MAX_PATH_LENGTH）；MCP schema 与 CLI `--allowed-path` 都从这里取，
// 三处同源。
export const REPACKAGE_ALLOWED_PATH_MAX_LEN = MAX_PATH_LENGTH;

/**
 * Normalize + validate a Lead-supplied allowedPaths array to a sorted, deduped,
 * forward-slash repo-relative list. Throws on any malformed entry — never
 * silently rewrites. Reuses the SAME complete validator the dispatch entry uses
 * (`validateNewAllowedPaths`, src/delivery.js): directory entries and one
 * trailing slash are accepted and normalized, control characters and globs
 * (`*`/`?`) are refused; the persisted contract stays slash-free.
 * 复验 run.started 里【持久化的】旧合同时（persisted）只用 normalize 那一半：
 * 旧 glob 合同当时被接受，照旧可读（与 resume 同一条纪律），控制字符仍一律拒绝。
 * 单条长度上限仍按 MCP/CLI 边界同一个 MAX_PATH_LENGTH 在服务层复验（与派发的
 * schema 上限同数），不另写一份形状校验。
 * @param {string[]} allowedPaths
 * @param {{persisted?: boolean}} [options]
 * @returns {string[]}
 */
function _normalizeAllowedPaths(allowedPaths, { persisted = false } = {}) {
  if (!Array.isArray(allowedPaths) || allowedPaths.length === 0) {
    throw new RepackageRejectionError("malformed_input", "runDeliveryRepackage: allowedPaths must be a non-empty array");
  }
  if (allowedPaths.length > REPACKAGE_ALLOWED_PATHS_LIMIT) {
    throw new RepackageRejectionError("malformed_input", `runDeliveryRepackage: allowedPaths exceeds ${REPACKAGE_ALLOWED_PATHS_LIMIT}`);
  }
  let validated;
  try {
    validated = persisted ? validateAllowedPaths(allowedPaths) : validateNewAllowedPaths(allowedPaths);
  } catch (err) {
    throw new RepackageRejectionError("malformed_input", `runDeliveryRepackage: allowedPaths entry rejected (${err?.message ?? "invalid path"})`);
  }
  const tooLong = validated.find((p) => p.length > MAX_PATH_LENGTH);
  if (tooLong !== undefined) {
    throw new RepackageRejectionError("malformed_input", `runDeliveryRepackage: allowedPaths entry rejected (length ${tooLong.length} exceeds ${MAX_PATH_LENGTH})`);
  }
  return validated;
}

/**
 * 会审修（2026-10-08，opus P2-1 / astra C3-REFUTE）：对 run.started 里【持久化的】
 * original allowedPaths 做同一校验，但失败语义是候选合同损坏（candidate_
 * contract_malformed），不是 Lead 入参错误（malformed_input）——后者按文档
 * 契约不落审计，而持久化合同损坏发生在 phases 内、必须落审计。
 */
function _normalizeOriginalAllowedPaths(allowedPaths) {
  try {
    return _normalizeAllowedPaths(allowedPaths, { persisted: true });
  } catch (err) {
    if (err instanceof RepackageRejectionError && err.code === "malformed_input") {
      throw new RepackageRejectionError("candidate_contract_malformed", `runDeliveryRepackage: persisted allowedPaths rejected (${err.message})`);
    }
    throw err;
  }
}

/**
 * M12-13: validate the ORIGINAL per-command execution timeout persisted on
 * run.started.delivery.verificationTimeoutMs. Absent (undefined) → returns
 * undefined (zero drift: the verifier's consumer default applies). Present but
 * malformed — null / non-number / non-integer / outside the SHARED bounds —
 * throws BEFORE any inventory read, Git packaging, transcript append, or
 * verification: a corrupt persisted value is never silently defaulted and never
 * widened (fail closed).
 *
 * Reuses the SAME shared bounds as prepareDeliveryRequest (the wire SSOT) and
 * the reverify resolver (REVERIFY_TIMEOUT_MS_*, aliases of these constants), so
 * the repackage cannot drift on what a valid per-command budget is.
 * @param {unknown} value — delivery.verificationTimeoutMs
 * @returns {number|undefined} validated integer ms, or undefined when absent
 */
function _validateVerificationTimeoutMs(value) {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number"
    || !Number.isInteger(value)
    || value < VERIFICATION_TIMEOUT_MS_MIN
    || value > VERIFICATION_TIMEOUT_MS_MAX
  ) {
    throw new RepackageRejectionError(
      "candidate_contract_malformed",
      `runDeliveryRepackage: persisted verificationTimeoutMs must be an integer in [${VERIFICATION_TIMEOUT_MS_MIN}, ${VERIFICATION_TIMEOUT_MS_MAX}]`,
    );
  }
  return value;
}

/** Newest bound event matching predicate, or null. */
function _findBoundEvent(events, runId, predicate) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e && e.runId === runId && predicate(e)) return e;
  }
  return null;
}

function _deliveryWasRequested(events, runId) {
  return events.some(
    (e) => e && e.runId === runId && (
      (e.type === "run.background_submitted" && e.deliveryRequested === true)
      || (e.type === "run.started" && e.delivery && typeof e.delivery.mode === "string" && e.delivery.mode.length > 0)
    ),
  );
}

/**
 * M12-19: prove the FULL process_missing precondition set BEFORE any durable
 * mutation. Throws on any failure — the transcript and worktree are untouched on
 * a throw (the caller has not yet transitioned state or packaged Git).
 *
 * Proves, in order: workspace ownership; runtime liveness (the detached
 * runner/provider process is provably gone); the original run.started contract;
 * that the Lead's new scope includes the ORIGINAL allowedPaths (no narrowing);
 * and a FULL non-empty untruncated candidate inventory whose every actual
 * changed path is covered by the Lead's new scope. The runtime liveness probes
 * default to the real ownerLease/PID probe; tests inject deterministic fakes.
 *
 * @param {object} opts
 * @private
 */
function _proveProcessMissingEligibility({
  events,
  runId,
  runDir,
  authorizedWorkspaceRoot,
  newAllowedPaths,
  computeInventoryFn,
  nowFn,
  isAliveFn,
  ownerLeaseReader,
}) {
  if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) {
    throw new RepackageRejectionError("workspace_not_authorized", "runDeliveryRepackage: authorizedWorkspaceRoot is required");
  }
  try {
    verifyRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
  } catch (err) {
    throw new RepackageRejectionError("workspace_not_authorized", `runDeliveryRepackage: ${err?.message ?? "workspace ownership proof failed"}`);
  }

  const livenessDeps = {
    runDir,
    now: typeof nowFn === "function" ? nowFn() : Date.now(),
    ...(typeof isAliveFn === "function" ? { isAliveFn } : {}),
    ...(typeof ownerLeaseReader === "function" ? { ownerLeaseReader } : {}),
  };
  if (proveProcessMissing(events, runId, livenessDeps).eligible !== true) {
    throw new RepackageRejectionError("liveness_proof_failed", "runDeliveryRepackage: process_missing liveness proof failed");
  }

  const started = events.filter((e) => e && e.type === "run.started" && e.runId === runId);
  if (started.length !== 1) {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: expected exactly one bound run.started");
  }
  const bound = started[0];
  const delivery = bound.delivery;
  if (
    !delivery || typeof delivery !== "object"
    || !isCanonicalCommitId(delivery.baseCommit)
    || !Array.isArray(delivery.allowedPaths) || delivery.allowedPaths.length === 0
    || typeof bound.worktreePath !== "string" || bound.worktreePath.length === 0
  ) {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: run.started delivery contract is malformed");
  }
  const originalAllowedPaths = _normalizeOriginalAllowedPaths(delivery.allowedPaths);
  // The Lead may widen but never narrow the original contract.
  for (const orig of originalAllowedPaths) {
    if (!isPathAllowed(orig, newAllowedPaths)) {
      throw new RepackageRejectionError("scope_violation", "runDeliveryRepackage: new allowedPaths must include the original allowedPaths");
    }
  }

  // FULL non-empty untruncated inventory + coverage of every actual changed path.
  const inventory = computeInventoryFn(bound.worktreePath, delivery.baseCommit, originalAllowedPaths);
  if (!inventory) {
    throw new RepackageRejectionError("inventory_unavailable", "runDeliveryRepackage: candidate inventory unavailable (read failed)");
  }
  if (
    inventory.actualChangedTruncated
    || inventory.originalAllowedTruncated
    || inventory.disallowedTruncated
  ) {
    throw new RepackageRejectionError("inventory_incomplete", "runDeliveryRepackage: process_missing candidate inventory is incomplete");
  }
  if (inventory.actualChangedCount === 0 || inventory.actualChangedPaths.length === 0) {
    throw new RepackageRejectionError("inventory_empty", "runDeliveryRepackage: candidate inventory is empty");
  }
  const uncovered = inventory.actualChangedPaths.filter((p) => !isPathAllowed(p, newAllowedPaths));
  if (uncovered.length > 0) {
    throw new RepackageRejectionError("scope_violation", "runDeliveryRepackage: new allowedPaths do not cover actual changed paths");
  }
}

/**
 * M12-19: settle a NONTERMINAL process_missing orphan with first-terminal-wins.
 *
 * Pre-conditions to enter this path: no existing delivery_created, and the run's
 * authoritative state is NONTERMINAL (terminal runs and idempotent retries are
 * handled by Phase 0). Proves the full precondition set (fail closed BEFORE any
 * mutation), then atomically transitions the orphan to failed carrying the
 * closed-set process_missing reason AND a safe confirmation fact (one
 * appendFile batch, under the cross-process append lock). Re-reads the
 * authoritative events afterward.
 *
 * Race semantics:
 *   - This caller wins the terminal → returns the authoritative (now terminal
 *     process_missing) events.
 *   - A concurrent caller won the terminal → the transition is rejected and only
 *     an audit event is written. This caller proceeds ONLY when the
 *     authoritative terminal facts are independently eligible under an existing
 *     recovery kind (disallowed_scope/backend_failed/process_missing); otherwise
 *     it rejects WITHOUT Git packaging.
 *
 * @param {object} opts
 * @returns {Promise<object[]>} the authoritative events to feed Phase 0
 * @private
 */
async function _settleProcessMissingOrphan({
  events,
  runId,
  runDir,
  authorizedWorkspaceRoot,
  newAllowedPaths,
  computeInventoryFn,
  readTranscriptFn,
  transcriptFactory,
  filePath,
  nowFn,
  isAliveFn,
  ownerLeaseReader,
}) {
  const existingCreated = _findBoundEvent(events, runId, (e) => e.type === "run.delivery_created");
  if (existingCreated) return events;

  const boundState = findState(events.filter((e) => e && e.runId === runId));
  if (TERMINAL_STATES.includes(boundState)) return events;

  // M12-19 correction: a pre-existing bound confirmation fact in a NONTERMINAL
  // run is an inconsistent durable record — the safe confirmation is only ever
  // written ATOMICALLY with the terminal transition, so a nonterminal run
  // carrying one is already recovered (or its record is corrupt). Fail closed
  // BEFORE any mutation: never re-confirm or re-transition an already-recovered
  // orphan, never package on an ambiguous durable record.
  if (events.some((e) => e && e.runId === runId && e.type === PROCESS_MISSING_CONFIRMED_TYPE)) {
    throw new RepackageRejectionError("durable_chain_inconsistent", "runDeliveryRepackage: run.process_missing_confirmed already exists for this run");
  }

  // Prove the full precondition set BEFORE mutation. A throw leaves the
  // transcript and worktree byte-identical (no state change, no Git op).
  _proveProcessMissingEligibility({
    events,
    runId,
    runDir,
    authorizedWorkspaceRoot,
    newAllowedPaths,
    computeInventoryFn,
    nowFn,
    isAliveFn,
    ownerLeaseReader,
  });

  const context = {
    runId,
    agentId: events[0]?.agentId ?? "unknown",
    initialSeq: findLastEventSeq(events),
  };
  const transcript = transcriptFactory
    ? await transcriptFactory(filePath, context)
    : new JsonlTranscript(filePath, context);
  // TD-377: the nonterminal settlement carries the expectedLastSeq recorded
  // when this proof began — an event appended between proof and write (e.g. a
  // resume claim) rejects the transition instead of settling over it.
  const termResult = await transcript.transitionState(
    boundState,
    "failed",
    PROCESS_MISSING_RECOVERY_REASON,
    {
      expectedLastSeq: context.initialSeq,
      factEvents: [{ type: PROCESS_MISSING_CONFIRMED_TYPE, payload: {} }],
    },
  );

  const authoritativeEvents = await readTranscriptFn(filePath);
  if (termResult.accepted) {
    return authoritativeEvents;
  }
  // A concurrent writer won. Admit ONLY an independently eligible recovery kind;
  // anything else (completed/aborted/timed_out/unknown) rejects without touching
  // Git. TD-377 续修二：文案按**重读后的真实情况**区分——锁内先撞 expectedLastSeq
  // 时，真实的并发终态也表现为 observed_seq_changed，不能据此说"没有终态"。
  const authoritativeKind = classifyRecoveryCandidate(authoritativeEvents, runId);
  if (!RECOVERY_CANDIDATE_KINDS.includes(authoritativeKind)) {
    const authoritativeState = findState(authoritativeEvents.filter((e) => e && e.runId === runId));
    const detail = TERMINAL_STATES.includes(authoritativeState)
      ? "a concurrent terminal state is not recovery-eligible"
      : "the transcript changed after the proof began — re-read it and decide again";
    throw new RepackageRejectionError("concurrent_terminal_ineligible", `runDeliveryRepackage: ${detail}`);
  }
  return authoritativeEvents;
}

/**
 * Prove the repackage preconditions from the transcript. Fail-closed: any
 * violation throws BEFORE any Git read or transcript append. Returns the
 * reconstructed ORIGINAL delivery context (worktreePath / baseCommit /
 * originalAllowedPaths / verification declaration) that the repackage reuses.
 *
 * @param {object[]} events
 * @param {string} runId
 * @param {string} authorizedWorkspaceRoot
 * @returns {{worktreePath, baseCommit, originalAllowedPaths, verificationCommands?: string[], verificationUnavailableReason?: string, verificationSetupCommands?: string[]}}
 */
function _proveRepackagePreconditions(events, runId, authorizedWorkspaceRoot, hasCreated) {
  // Workspace ownership — the run must belong to the authorized workspace.
  if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) {
    throw new RepackageRejectionError("workspace_not_authorized", "runDeliveryRepackage: authorizedWorkspaceRoot is required");
  }
  try {
    verifyRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
  } catch (err) {
    throw new RepackageRejectionError("workspace_not_authorized", `runDeliveryRepackage: ${err?.message ?? "workspace ownership proof failed"}`);
  }

  // Terminal state must be failed (the retained failure).
  const terminalState = findState(events.filter((e) => e && e.runId === runId));
  if (terminalState !== "failed") {
    throw new RepackageRejectionError("candidate_ineligible", `runDeliveryRepackage: run terminal state is ${terminalState}, must be failed`);
  }

  const recoveryKind = classifyRecoveryCandidate(events, runId);
  if (!recoveryKind) {
    throw new RepackageRejectionError("candidate_ineligible", "runDeliveryRepackage: durable recovery facts are not eligible");
  }

  // No existing decision — once the Lead decided, repackage is not allowed.
  const decision = events.find(
    (e) => e && (e.type === "run.delivery_accepted" || e.type === "run.delivery_rejected") && e.runId === runId,
  );
  if (decision) {
    throw new RepackageRejectionError("candidate_ineligible", "runDeliveryRepackage: a decision already exists for this run");
  }

  // Original delivery must have been requested.
  if (!_deliveryWasRequested(events, runId)) {
    throw new RepackageRejectionError("candidate_ineligible", "runDeliveryRepackage: original delivery was not requested");
  }

  // Exactly one bound run.started with a usable delivery context + worktreePath.
  const started = events.filter((e) => e && e.type === "run.started" && e.runId === runId);
  if (started.length !== 1) {
    throw new RepackageRejectionError("candidate_contract_malformed", `runDeliveryRepackage: expected exactly one bound run.started, got ${started.length}`);
  }
  const bound = started[0];
  const delivery = bound.delivery;
  if (!delivery || typeof delivery !== "object") {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: run.started has no delivery context");
  }
  if (!isCanonicalCommitId(delivery.baseCommit)) {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: run.started delivery.baseCommit is not canonical");
  }
  if (!Array.isArray(delivery.allowedPaths) || delivery.allowedPaths.length === 0) {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: run.started has no original allowedPaths");
  }
  if (typeof bound.worktreePath !== "string" || bound.worktreePath.length === 0) {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: run.started has no worktreePath");
  }
  // ORIGINAL verification declaration must be present (commands or reason).
  const hasCommands = Array.isArray(delivery.verificationCommands) && delivery.verificationCommands.length > 0
    && delivery.verificationCommands.every((c) => typeof c === "string" && c.trim().length > 0);
  const hasReason = typeof delivery.verificationUnavailableReason === "string"
    && delivery.verificationUnavailableReason.trim().length > 0;
  if (!hasCommands && !hasReason) {
    throw new RepackageRejectionError("candidate_contract_malformed", "runDeliveryRepackage: run.started has no original verification declaration");
  }
  // M12-6 (FR-05): reuse the ORIGINAL setup commands too, so a repackaged
  // DeliveryRef preserves the Lead-declared environment contract (otherwise
  // setup would be silently dropped on disallowed_path/backend_failed recovery).
  const hasSetup = Array.isArray(delivery.verificationSetupCommands)
    && delivery.verificationSetupCommands.length > 0
    && delivery.verificationSetupCommands.every((c) => typeof c === "string" && c.trim().length > 0);
  // M12-13: validate the ORIGINAL per-command execution budget persisted on
  // run.started BEFORE any inventory read, Git packaging, transcript append, or
  // verification. Absent → undefined (the verifier's consumer default applies);
  // present-but-malformed/out-of-range → fail closed (never defaulted, never
  // widened). Preserved through reconstruction, the repackage-created ref, and
  // the exact verifier call so a Lead-declared long budget does not drift to the
  // 300000 default.
  const verificationTimeoutMs = _validateVerificationTimeoutMs(delivery.verificationTimeoutMs);
  // The persisted worktreePath must be a real Git worktree top-level (defense).
  // TD-233 起 HEAD 不再有 Phase 0 前置门（见下方删门注）；delivery_created 存在
  // 时的幂等重入由已提交 DeliveryRef + provenance 约束。
  let workspaceProof;
  try {
    // 只读 root+HEAD（headAtBase 判据）；dirty 不参与（TD-138：省一次 git status）。
    workspaceProof = proveWorkspaceRoot(bound.worktreePath);
  } catch (err) {
    throw new RepackageRejectionError("worktree_unusable", `runDeliveryRepackage: candidate worktree is not provable (${err?.message ?? "unprovable worktree"})`);
  }
  // TD-233（2026-10-08，双席方案会审裁定删门）：入射即漂移的 HEAD 不再前置拒绝
  // ——恢复资格交 _resolve 的 recoverDeliveryCommit 全验（单父==base、消息/身份/
  // 净树/范围全套）。可证明的 WAO 交付提交（Phase 2 打包后、Phase 3 落盘前崩溃
  // 的形态）按 source:"recovered" 救回；垃圾/外来提交 artifact_mismatch 且
  // headAtBase=false → 桥接 worktree_unusable + 审计。防洗白守卫不受影响（其
  // 判据 headAtBase 仍为 Phase 0 实测）。


  const originalAllowedPaths = _normalizeOriginalAllowedPaths(delivery.allowedPaths);
  return {
    worktreePath: bound.worktreePath,
    baseCommit: delivery.baseCommit,
    originalAllowedPaths,
    recoveryKind,
    // 会审验收修（2026-10-08，opus R1）：Phase 0 实测的 HEAD 是否仍在 base——
    // 防洗白守卫的判据（不用 recoveryKind 代理：disallowed_scope 在 Phase 0 时
    // HEAD==base 的打包回退残留同样会被洗白，opus 以真实 Git 反例复现）。
    headAtBase: workspaceProof.gitHead === delivery.baseCommit,
    ...(hasCommands ? { verificationCommands: [...delivery.verificationCommands] } : {}),
    ...(hasReason ? { verificationUnavailableReason: delivery.verificationUnavailableReason } : {}),
    ...(hasSetup ? { verificationSetupCommands: [...delivery.verificationSetupCommands] } : {}),
    ...(verificationTimeoutMs !== undefined ? { verificationTimeoutMs } : {}),
  };
}

/**
 * The phased repackage state machine (Phase -1..5) over an ALREADY-READ
 * transcript. Every expected-policy gate inside throws the typed
 * RepackageRejectionError (TD-226); unexpected infra failures stay plain
 * throws. @private
 */
async function _repackageAllPhases({
  events,
  runId,
  runDir,
  filePath,
  newAllowedPaths,
  authorizedWorkspaceRoot,
  resolveDeliveryCommitFn,
  verifyDeliveryFn,
  computeInventoryFn,
  readTranscriptFn,
  transcriptFactory,
  nowFn,
  isAliveFn,
  ownerLeaseReader,
  ownerLeaseHolder,
}) {
  const _readTranscript = readTranscriptFn ?? readTranscript;
  const _resolve = resolveDeliveryCommitFn ?? resolveDeliveryCommit;
  const _verify = verifyDeliveryFn ?? verifyDelivery;
  const _inventory = computeInventoryFn ?? computeCandidateInventory;

  // Idempotency pre-read: an existing created/outcome lets us skip the expensive
  // package/verify steps. The lock-scoped CAS methods re-check authoritatively.
  const existingCreated = _findBoundEvent(events, runId, (e) => e.type === "run.delivery_created");
  const existingOutcome = _findBoundEvent(events, runId, (e) => REPACKAGE_VERIFICATION_OUTCOME_TYPES.has(e.type));
  const createdEvents = events.filter(
    (e) => e && e.type === "run.delivery_created" && e.runId === runId,
  );
  const outcomeEvents = events.filter(
    (e) => e && REPACKAGE_VERIFICATION_OUTCOME_TYPES.has(e.type) && e.runId === runId,
  );
  const provenanceEvents = events.filter(
    (e) => e && e.type === "run.delivery_repackaged" && e.runId === runId,
  );
  if (createdEvents.length > 1 || outcomeEvents.length > 1) {
    throw new RepackageRejectionError("durable_chain_inconsistent", "runDeliveryRepackage: ambiguous durable delivery chain");
  }
  if (outcomeEvents.length > 0 && createdEvents.length === 0) {
    throw new RepackageRejectionError("durable_chain_inconsistent", "runDeliveryRepackage: orphan verification outcome");
  }
  if (provenanceEvents.length > 1 || (provenanceEvents.length > 0 && createdEvents.length === 0)) {
    throw new RepackageRejectionError("durable_chain_inconsistent", "runDeliveryRepackage: orphan or ambiguous recovery provenance");
  }

  // Phase -1 (M12-19): process_missing orphan settlement. When the run is a
  // NONTERMINAL orphan whose detached runner/provider process is provably gone,
  // prove the FULL precondition set (workspace + liveness + contract + inventory
  // + coverage) BEFORE any mutation, then first-terminal-wins transition to
  // failed with a safe confirmation fact, and re-read authoritative facts. A
  // concurrent terminal winner is admitted only if it is independently eligible
  // under an existing recovery kind. Terminal/existing-created runs pass through
  // unchanged (Phase 0 handles them).
  events = await _settleProcessMissingOrphan({
    events,
    runId,
    runDir,
    authorizedWorkspaceRoot,
    newAllowedPaths,
    computeInventoryFn: _inventory,
    readTranscriptFn: _readTranscript,
    transcriptFactory,
    filePath,
    nowFn,
    isAliveFn,
    ownerLeaseReader,
  });

  // Phase 0: preconditions.
  const original = _proveRepackagePreconditions(
    events,
    runId,
    authorizedWorkspaceRoot,
    existingCreated !== null,
  );

  // The Lead may widen but never narrow the original contract, including on
  // idempotent retries after a delivery has already been created.
  for (const orig of original.originalAllowedPaths) {
    if (!isPathAllowed(orig, newAllowedPaths)) {
      throw new RepackageRejectionError("scope_violation", "runDeliveryRepackage: new allowedPaths must include the original allowedPaths");
    }
  }

  // Phase 1: recompute the FULL candidate inventory (NEW scope is validated below,
  // but the inventory is computed vs the ORIGINAL contract to surface every
  // actual changed path). Reject on read-fail / truncate / empty.
  if (!existingCreated) {
    const inventory = await _inventory(original.worktreePath, original.baseCommit, original.originalAllowedPaths);
    if (!inventory) {
      throw new RepackageRejectionError("inventory_unavailable", "runDeliveryRepackage: candidate inventory unavailable (read failed)");
    }
    if (inventory.actualChangedTruncated) {
      throw new RepackageRejectionError("inventory_incomplete", "runDeliveryRepackage: candidate inventory truncated — verify manually");
    }
    if (
      (original.recoveryKind === "backend_failed" || original.recoveryKind === "process_missing")
      && (
        inventory.originalAllowedTruncated
        || inventory.disallowedTruncated
      )
    ) {
      throw new RepackageRejectionError("inventory_incomplete", "runDeliveryRepackage: candidate inventory is incomplete");
    }
    if (inventory.actualChangedCount === 0 || inventory.actualChangedPaths.length === 0) {
      throw new RepackageRejectionError("inventory_empty", "runDeliveryRepackage: candidate inventory is empty");
    }
    // The Lead's scope must COVER every actual changed path.
    const uncovered = inventory.actualChangedPaths.filter((p) => !isPathAllowed(p, newAllowedPaths));
    if (uncovered.length > 0) {
      throw new RepackageRejectionError(
        "scope_violation",
        `runDeliveryRepackage: new allowedPaths do not cover actual changed paths: ${uncovered.join(", ")}`,
      );
    }
  }

  // Phase 2: resolve the delivery commit — package-or-recover, OUTSIDE the lock.
  // Skipped when a created event already exists (idempotent retry).
  let resolvedRef;
  let source;
  if (existingCreated) {
    resolvedRef = existingCreated.delivery;
    const provenance = findValidRepackageProvenance(events, runId, resolvedRef);
    if (!provenance) {
      throw new RepackageRejectionError("durable_chain_inconsistent", "runDeliveryRepackage: existing recovery provenance is invalid");
    }
    if (resolvedRef.changedFiles.some((p) => !isPathAllowed(p, newAllowedPaths))) {
      throw new RepackageRejectionError("scope_violation", "runDeliveryRepackage: new allowedPaths do not cover the existing delivery");
    }
    // 会审修（2026-10-08，astra C2-REFUTE）：既有 DeliveryRef 的结构校验失败是
    // 持久化链损坏（durable_chain_inconsistent）——此前 DeliveryError 透传被
    // 分类为 null，塌缩零诊断（astra 以持久化 schemaVersion:2 实测复现）。
    try {
      assertCommittedDeliveryRef(resolvedRef);
    } catch (err) {
      if (err instanceof RepackageRejectionError) throw err;
      throw new RepackageRejectionError("durable_chain_inconsistent", `runDeliveryRepackage: existing delivery ref is not structurally valid (${err?.message ?? "invalid ref"})`);
    }
    source = provenance.source;
  } else {
    const deliveryCtx = {
      runId,
      worktreePath: original.worktreePath,
      baseCommit: original.baseCommit,
      isolation: { type: "worktree", strategy: "persistent" },
      allowedPaths: newAllowedPaths,
      ...(original.verificationCommands ? { verificationCommands: original.verificationCommands } : {}),
      ...(original.verificationUnavailableReason
        ? { verificationUnavailableReason: original.verificationUnavailableReason }
        : {}),
      ...(original.verificationSetupCommands
        ? { verificationSetupCommands: original.verificationSetupCommands }
        : {}),
      ...(original.verificationTimeoutMs !== undefined
        ? { verificationTimeoutMs: original.verificationTimeoutMs }
        : {}),
    };
    let resolved;
    try {
      resolved = await _resolve(deliveryCtx);
    } catch (err) {
      // TD-235 精确化（会审 astra 判定，2026-10-08，取代 opus R1 的 headAtBase
      // 单判据）：artifact_mismatch→worktree_unusable 桥只在【错误确来自
      // resolveDeliveryCommit 的 recover 分支】且【Phase 0 实测 headAtBase===false】
      // 时成立——真漂移（外来提交/中断残留）经 recover 全验失败才是政策拒绝。
      // 其余 artifact_mismatch 一律原样抛出：package 分支的打包回退失败（Phase 0
      // 测值可能已陈旧——恰见他方打包中间态、他方回退到 base 后本方打包回退
      // 失败）与无标记错误（注入/旧内核）都按基础设施故障处理，不得洗成可
      // 重试的政策拒绝（失败安全方向）。
      const recoverMismatch = err instanceof DeliveryError
        && err.deliveryCode === "artifact_mismatch"
        && err.resolveBranch === "recover"
        && original.headAtBase === false;
      const code = err instanceof DeliveryError
        && Object.hasOwn(REPACKAGE_DELIVERY_POLICY_CODES, err.deliveryCode)
        ? REPACKAGE_DELIVERY_POLICY_CODES[err.deliveryCode] : null;
      const bridged = code !== null
        && (err.deliveryCode !== "artifact_mismatch" || recoverMismatch);
      if (bridged) throw new RepackageRejectionError(code, err.message);
      throw err;
    }
    resolvedRef = resolved.ref;
    source = resolved.source;
  }

  // Phase 3: lock-scoped CAS append of created + provenance. Yields to an
  // existing created event (retry / competing request) — no second commit.
  const context = {
    runId,
    agentId: events[0]?.agentId ?? "unknown",
    initialSeq: findLastEventSeq(events),
  };
  const transcript = transcriptFactory
    ? await transcriptFactory(filePath, context)
    : new JsonlTranscript(filePath, context);
  const createdResult = await transcript.tryAppendRepackageCreated({
    delivery: resolvedRef,
    approvedAllowedPaths: newAllowedPaths,
    source,
    recoveryKind: original.recoveryKind,
  });
  const authoritativeRef = createdResult.ref;
  const authoritativeSource = createdResult.provenance?.source ?? source;
  const authoritativeRecoveryKind = createdResult.provenance?.recoveryKind
    ?? original.recoveryKind;

  // Phase 4 + 5: verify (outside the lock) and record the outcome (lock-scoped
  // CAS). Skipped when an outcome already exists (idempotent retry).
  if (existingOutcome) {
    const facts = validateDeliveryFacts(events);
    if (!facts.valid || facts.deliveryCommit !== authoritativeRef.deliveryCommit) {
      throw new RepackageRejectionError("durable_chain_inconsistent", "runDeliveryRepackage: existing verification outcome is not bound to the delivery");
    }
    return {
      runId,
      deliveryCommit: authoritativeRef.deliveryCommit,
      verificationStatus: _outcomeFromEventType(existingOutcome.type),
      outcome: _outcomeFromEventType(existingOutcome.type),
      source: authoritativeSource,
      recoveryKind: authoritativeRecoveryKind,
      created: createdResult.created,
      verificationRecorded: false,
    };
  }

  // R23-F/B Round B (TD-130): production repackage verification enters the
  // machine gate — but ONLY on the default verifier. An injected
  // verifyDeliveryFn (every existing test / internal reuse) never contends for
  // the real lease; createCallerGate folds in kill switch + HELD anti-self-lock.
  // B91（TD-337/TD-345）：验证期间持 owner 心跳租约——验证者是调用 repackage 的
  // 这个进程，进闸（排队也算验证时间）前起拍、每 2s 续写；结果落盘后、或任一步
  // 抛错，都在 finally 停拍并释放。进程被换掉后租约随之死亡，等待器据此证明验证者已不在
  //（proveVerifierGone 的重新打包形状），Lead 以相同输入再调一次 repackage 就
  // 重跑验证（本状态机可重入：已有 created 不重新打包）。已有
  // 结果的重试分支在上方已提前返回，不碰租约。
  const leaseHolder = ownerLeaseHolder ?? createOwnerLeaseHolder({ runDir, runId });
  leaseHolder.start();
  let verificationResult;
  try {
    const gate = createCallerGate({
      usesDefaultVerifier: verifyDeliveryFn === undefined,
      identity: { owner: "runDeliveryRepackage", sessionId: null, runId }, // leadSession 仅 MCP handler 层持有
    });
    const verifyResult = await _verify(
      authoritativeRef,
      // M12-13: supply the ORIGINAL declared per-command budget as the authoritative
      // timeout. Absent → no timeoutMs key (verifyDelivery applies its consumer
      // default), preserving zero drift. Idempotent existing-created paths remain
      // bound to authoritativeRef; only the budget opts differ by presence.
      {
        ...(original.verificationTimeoutMs !== undefined
          ? { timeoutMs: original.verificationTimeoutMs }
          : {}),
        ...(gate ? { gate } : {}),
      },
    );
    // 结果落盘也在持租约期间，落盘之后才停拍：反过来的话，停拍与落盘之间会
    // 有一段"没有租约、也没有结果"的空档。
    verificationResult = await transcript.tryAppendRepackageVerification({
      delivery: verifyResult.delivery,
      outcome: verifyResult.outcome,
    });
  } finally {
    leaseHolder.stop();
  }

  return {
    runId,
    deliveryCommit: authoritativeRef.deliveryCommit,
    verificationStatus: verificationResult.outcome,
    outcome: verificationResult.outcome,
    source: authoritativeSource,
    recoveryKind: authoritativeRecoveryKind,
    created: createdResult.created,
    verificationRecorded: verificationResult.recorded,
  };
}

/**
 * TD-226: append the bounded rejection audit fact. Payload is exactly
 * { rejectionReason } — no paths, no credentials, no counts. The append is
 * SECONDARY to the typed rejection itself: when it cannot be durably written
 * (injected failing factory, unwritable runDir), the failure is swallowed so
 * the structured rejection still reaches the Lead. A late CAS rejection may
 * follow Git packaging or a durable delivery_created; neither is rolled back.
 * @private
 */
async function _recordRejectionAudit({ filePath, events, runId, code, transcriptFactory }) {
  try {
    const context = {
      runId,
      agentId: events[0]?.agentId ?? "unknown",
      initialSeq: findLastEventSeq(events),
    };
    const transcript = transcriptFactory
      ? await transcriptFactory(filePath, context)
      : new JsonlTranscript(filePath, context);
    await transcript.append("run.delivery_repackage_rejected", { rejectionReason: code });
  } catch {
    // Secondary audit only — never mask the typed rejection (see JSDoc).
  }
}

/**
 * Repackage a retained disallowed_path failure into an auditable delivery.
 *
 * @param {object} input
 * @param {string} input.runId — must pass isValidRunId
 * @param {string} input.runDir — runs/ directory (host-owned)
 * @param {string[]} input.allowedPaths — the Lead's NEW approved scope (must
 *   include the ORIGINAL allowedPaths and cover every actual changed path)
 * @param {string} input.authorizedWorkspaceRoot — MCP workspace binding
 * @param {Function} [input.resolveDeliveryCommitFn] — injectable (default resolveDeliveryCommit)
 * @param {Function} [input.verifyDeliveryFn] — injectable (default verifyDelivery)
 * @param {Function} [input.computeInventoryFn] — injectable (default computeCandidateInventory)
 * @param {Function} [input.readTranscriptFn] — injectable for testing
 * @param {Function} [input.transcriptFactory] — injectable async (filePath, context) => transcript
 * @param {Function} [input.nowFn] — M12-19: injectable clock for the process_missing liveness proof
 * @param {Function} [input.isAliveFn] — M12-19: injectable conservative PID probe
 * @param {Function} [input.ownerLeaseReader] — M12-19: injectable owner-lease reader
 * @param {object} [input.ownerLeaseHolder] — B91: injectable verification-time
 *   owner-lease holder ({start, stop}); default createOwnerLeaseHolder over the
 *   caller's runDir. Tests stub it or point the real one at a temp directory.
 * @returns {Promise<{runId, deliveryCommit, verificationStatus, outcome, source, created, verificationRecorded}>}
 * @throws {RepackageRejectionError} (TD-226 closed-set code) on any expected
 *   precondition / scope / inventory / proof rejection — after a readable
 *   transcript exists, exactly one bounded `run.delivery_repackage_rejected`
 *   audit event is appended first (never for malformed_input / run_not_found /
 *   workspace_not_authorized — ownership is proved before any audited check,
 *   so a run of a different project, or one whose ownership cannot be proved,
 *   gets no write into its transcript).
 * @throws {Error} on unexpected packaging / verification / append failures
 *   （会审验收修 opus R2：晚期意外失败可能已留下 Git 移动或已落盘的 created/
 *   outcome 耐久事实——不回滚、转录不保证字节不变；仅早期意外失败才字节不变）
 */
export async function runDeliveryRepackage({
  runId,
  runDir,
  allowedPaths,
  authorizedWorkspaceRoot,
  resolveDeliveryCommitFn,
  verifyDeliveryFn,
  computeInventoryFn,
  readTranscriptFn,
  transcriptFactory,
  nowFn,
  isAliveFn,
  ownerLeaseReader,
  ownerLeaseHolder,
}) {
  if (!runId || typeof runId !== "string") {
    throw new RepackageRejectionError("malformed_input", "runDeliveryRepackage: runId is required");
  }
  if (!runDir || typeof runDir !== "string") {
    throw new RepackageRejectionError("malformed_input", "runDeliveryRepackage: runDir is required");
  }
  if (!isValidRunId(runId)) {
    throw new RepackageRejectionError("malformed_input", `Invalid runId: ${JSON.stringify(runId)}`);
  }

  // Validate + normalize the Lead's new scope BEFORE any read (fail closed).
  const newAllowedPaths = _normalizeAllowedPaths(allowedPaths);

  const _readTranscript = readTranscriptFn ?? readTranscript;
  // D2-②b：跨层未命中映射回既有 run_not_found 闭集拒绝（不误建平铺）；孪生
  // 冲突等损坏形态如实上抛。
  let filePath;
  try {
    filePath = resolveTranscriptPath(runDir, runId, { forAppend: true });
  } catch (e) {
    if (e?.code === "transcript-not-found") {
      throw new RepackageRejectionError("run_not_found", "runDeliveryRepackage: run transcript missing in any layer");
    }
    throw e;
  }

  // TD-226: a well-formed runId with no transcript is a closed-set rejection
  // (not an unexpected error) — and records NO audit event, because appending
  // would CREATE a transcript for a run that never existed.
  let events;
  try {
    events = await _readTranscript(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new RepackageRejectionError("run_not_found", "runDeliveryRepackage: no transcript for runId");
    }
    throw err;
  }

  // Ownership before anything that can audit: every typed rejection below
  // appends run.delivery_repackage_rejected to THIS run's transcript, and some
  // of them (the durable-chain and process_missing checks) fire before the
  // phase proofs re-check ownership. Proving it here first refuses a run of
  // another project, or one whose ownership cannot be proved, without a
  // single write into its transcript.
  if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) {
    throw new RepackageRejectionError("workspace_not_authorized", "runDeliveryRepackage: authorizedWorkspaceRoot is required");
  }
  try {
    verifyRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
  } catch (err) {
    throw new RepackageRejectionError("workspace_not_authorized", `runDeliveryRepackage: ${err?.message ?? "workspace ownership proof failed"}`);
  }

  try {
    try {
      return await _repackageAllPhases({
        events,
        runId,
        runDir,
        filePath,
        newAllowedPaths,
        authorizedWorkspaceRoot,
        resolveDeliveryCommitFn,
        verifyDeliveryFn,
        computeInventoryFn,
        readTranscriptFn,
        transcriptFactory,
        nowFn,
        isAliveFn,
        ownerLeaseReader,
        ownerLeaseHolder,
      });
    } catch (err) {
      // Convert only the dedicated CAS type + known code within the audited try.
      if (err instanceof RepackageCasPolicyError && REPACKAGE_CAS_POLICY_CODES.includes(err.code)) {
        throw new RepackageRejectionError(err.code, err.message);
      }
      throw err;
    }
  } catch (err) {
    const code = classifyRepackageRejection(err);
    if (code) {
      // TD-226: make the rejected attempt observable in the transcript. The
      // audit append itself is best-effort (see _recordRejectionAudit). A
      // workspace-ownership rejection is the exception: the requested run
      // belongs to ANOTHER project, so appending here would write into a
      // transcript this call was refused for — same no-audit rule as
      // malformed_input / run_not_found; the fixed rejection still reaches the
      // Lead.
      if (code !== "workspace_not_authorized") {
        await _recordRejectionAudit({ filePath, events, runId, code, transcriptFactory });
      }
    }
    throw err;
  }
}

function _outcomeFromEventType(type) {
  if (type === "run.delivery_verification_passed") return "passed";
  if (type === "run.delivery_verification_failed") return "failed";
  if (type === "run.delivery_verification_unavailable") return "unavailable";
  return "pending";
}
