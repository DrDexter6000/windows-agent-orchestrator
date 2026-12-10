// src/application/runContinue.js
//
// M12-7: Lead-authorized correction continuation application service.
//
// A Lead reviews a terminal worker delivery, finds a narrow defect, and
// explicitly authorizes ONE correction turn against that parent run. continueRun
// spawns a NEW WAO run/transcript that RESUMES the parent's provider-native
// conversation IN THE PARENT'S RETAINED WORKTREE — no fresh worktree, no fresh
// session, no scope inference, no automatic retry/fallback/accept/reject.
//
// Eligibility is decided READ-ONLY with closed-set refusals BEFORE any mutation:
// no lineage slot is claimed, no worktree is transitioned, no transcript is
// written, no runner is forked until every causal check passes. WAO never
// infers correction, scope, verification, retry, or acceptance — the Lead owns
// all of those. Review/accept/reject of the child delivery stays with the Lead.
//
// Lineage scope: the resumed provider session is keyed by (canonical workspace
// + canonical agentId + ROOT runId + the lane content fingerprint and role
// contract sha256 pinned when the root was dispatched) — reused across one
// lineage only, NOT project-wide coder reuse (that is the lead_workspace
// policy) and NOT keyed by the Lead session, so a restarted host re-derives the
// same provider conversation. The opaque provider UUID never leaves the
// routing envelope.
//
// Architectural contract (mirrors runDispatch.js):
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Depends on transcript.js, delivery.js, sessionReuse.js,
//     runWorkspaceOwnership.js, registry.js, credentialReadiness.js, envPolicy.js,
//     secretRedaction.js (receipt projection), and runnerLaunch.js (detached
//     runner 的唯一启动口；spawnFn 注入缝经它传递).

import { join, resolve, dirname } from "node:path";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  JsonlTranscript,
  readTranscript,
  findState,
  findLatestBound,
  extractCanonicalAgentId,
  TERMINAL_STATES,
  STATE_CHANGE_REASON, transcriptPathFor, inheritableOwnerTaskType } from "../transcript.js";
import { identifyProjectFromCwd, productionProjectIo } from "../projectIdentity.js";
import { resolveRunDirForWrite, projectFactForWrite, resolveTranscriptPath } from "../projectBuckets.js";
import {
  isValidRunId,
  isCanonicalCommitId,
  prepareDeliveryRequest,
  prepareContinuationWorktree,
  proveContinuationWorktree,
  rollbackContinuationWorktree,
  listWorktreeChangedPaths,
  isPathAllowed,
} from "../delivery.js";
import {
  inspectLineageContinuationTurn,
  releaseLineageContinuationTurn,
  resolveLineageContinuationTurn,
  resolvePriorProviderSessionId,
  resolvePriorProviderSessionIdFromEvents,
} from "./sessionReuse.js";
// M12-22: cumulative-scope truth reuses the existing path-validation SSOT and the
// repository's existing inventory cap — no second path-identity algorithm and no
// second cap. validateProjectedPath is the same MCP-boundary validator the
// candidate inventory uses; INVENTORY_PATHS_LIMIT is the same hard ceiling.
import { validateProjectedPath } from "./deliveryReview.js";
import { INVENTORY_PATHS_LIMIT } from "./candidateInventory.js";
import { verifyRunWorkspaceOwnership } from "./runWorkspaceOwnership.js";
import { readRegistry, modelPolicyEqual, EMPTY_LANES_DOC } from "../registry.js";
import { loadLanesConfig, resolveDispatchTarget, listRoleLibrary } from "../dispatchResolution.js";
import { assessWorkerReadiness, createEnvResolver } from "./credentialReadiness.js";
import { inheritedEnvNames } from "../envPolicy.js";
import { CredentialMissingError } from "./runDispatch.js";
import { loadRoleContract, roleContractSha256 } from "./roleContract.js";
import { deriveStartedIdentity, laneFingerprint as laneFingerprintOf } from "./identityProjection.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { PROMPT_HANDOFF_TIMEOUT_MS, PROMPT_HANDOFF_TIMEOUT_TEXT, promptStdinArgs } from "../runnerPrompt.js";
import { openRunnerStderrFd, runnerStderrPath } from "./runnerStderr.js";
// 第 137a 批：续修回执投影（MCP 与 CLI 共用）里对累计范围路径做 exact-secret 脱敏。
import { createSecretRedactor } from "../secretRedaction.js";
// 第 165 批（TD-394）：先停再续的提示词前缀只写父转录里查实的事实——失败类别
// 取与 run_diagnose 同一个判定（闭集 category），不另造分类。
import { diagnoseFailure } from "../diagnosis.js";

// TD-347（第 93 批）：runner 的唯一启动口（WMI 启动桥 / 本进程 spawn，见
// runnerLaunch.js 头注）。同层 application import。
import { launchRunner, runnerLaunchFailureText } from "./runnerLaunch.js";

// Reuse the dispatch application service's startup-failure error type so the MCP
// boundary collapses a missing credential to the same fixed actionable text.

const DEFAULT_RUNNER_PATH = join(
  dirname(dirname(fileURLToPath(import.meta.url))),
  "backgroundRunner.js",
);
const DEFAULT_POLL_INTERVAL = 1000;
const ARGV_MAX_TOTAL = 24000;

// TD188-R1 (2026-09-27): internal sentinel for the IN-LOCK prior-session
// validation refusal (the lineage slot's final prior holds no provider session
// this backend can resume). Never crosses the application/MCP boundary —
// continueRun maps it to the existing no_provider_session closed-set reason.
// Scoping matters: resolveLineageContinuationTurn's OTHER failure modes
// (damaged routing entry, lock timeout) keep propagating untouched.
class PriorProviderSessionUnresumableError extends Error {
  constructor() {
    super("sessionReuse: the lineage's resumable prior holds no provider session this backend can resume");
    this.name = "PriorProviderSessionUnresumableError";
  }
}

// 第 165 批（final）：谱系槽解析出的实际前任被崩溃重放过。请求里的父运行可能
// 不是实际前任（例如 A 续派出 B 后，又指定从 A 续；槽里的 finally prior 是 B）。
// 预检与真实续派共用这个哨兵，调用方映射成 parent_resumed。
class PriorResumedError extends Error {
  constructor() {
    super("sessionReuse: the lineage's actual prior was replayed after a crash");
    this.name = "PriorResumedError";
  }
}

/**
 * 第 165 批（TD-394）：续跑最终前任的可续性判定（共享读器 + backend 自己的钩子）。
 * 预检与真实认领都用这同一个闭包——两处对"最终前任能不能续"始终同判。任何拒绝
 * 都收敛成内部哨兵，由调用方映射成既有的 no_provider_session。
 */
function makeValidatePriorRunId({ runDir, backend }) {
  return async (finalPriorRunId) => {
    // 第 165 批（final）：实际前任（会话将从它恢复）只要被崩溃重放过，就不能
    // 续派——即使请求里的父运行不是它（例如从 A 续、槽里的最终前任是 B）。
    let priorEvents;
    try {
      priorEvents = await readTranscript(resolveTranscriptPath(resolve(runDir), finalPriorRunId));
    } catch {
      throw new PriorProviderSessionUnresumableError();
    }
    if (Array.isArray(priorEvents)
      && priorEvents.some((e) => e && e.type === "run.rerun" && e.runId === finalPriorRunId)) {
      throw new PriorResumedError();
    }
    try {
      const recovered = await resolvePriorProviderSessionId({
        runDir,
        priorRunId: finalPriorRunId,
      });
      if (typeof backend.canResumeWithRecoveredSessionId === "function"
        && backend.canResumeWithRecoveredSessionId(recovered) !== true) {
        throw new Error("recovered provider session id is not resumable by this backend");
      }
    } catch (error) {
      // Collapse EVERY validation failure mode (reader refusal, hook refusal,
      // throwing hook) to the sentinel — the closed-set refusal reason carries
      // the semantics; the fixed-text details stay in the reader's own messages
      // for the lanes that surface them.
      throw new PriorProviderSessionUnresumableError();
    }
  };
}

// M12-7: the closed set of Lead-facing continuation rejection reasons. Every
// read-only eligibility refusal returns one of these — WAO never infers a
// continuation, scope, retry, or acceptance. The MCP schema enum derives from
// this ONE list (no second hand-maintained list at the boundary). Order matches
// the eligibility check order in continueRun (most general → most specific).
export const CONTINUE_REJECTION_REASONS = Object.freeze([
  "malformed_input", // parentRunId / prompt / required-binding shape
  "invalid_delivery", // child delivery contract failed prepareDeliveryRequest
  "parent_not_found", // no parent transcript / no agentId envelope
  "parent_not_terminal", // parent is not in a terminal state
  "parent_resumed", // 第 165 批：父运行被崩溃重放过（run.rerun），会话归属无法确定
  "parent_stop_unverified", // 第 165 批：aborted 父没有停止核实为 true 的事实
  "parent_accepted", // 第 242a 批：保留闭集成员（零 wire 变更），但不再产生——已收下的交付可以再续一轮（TD-422）
  "lineage_closed", // TD-254（决定 0058）：根转录 run.lineage_closed 在场——Lead 已显式放弃该线系
  "not_continuable", // parent has no run_lineage session_reuse root (legacy)
  "no_provider_session", // parent never established a provider conversation to resume
  "workspace_mismatch", // parent ownership != authorized workspace
  "no_delivery", // parent run.started lacks canonical base + retained worktree
  "worker_configuration_changed", // current backend/model/provider differs from the parent session
  "role_contract_drift", // 0045 R4 洞①：父钉住的角色正文与当前文件不一致/不可加载——同谱系静默换帽拒绝
  "legacy_dispatch_continuable_unsupported", // 0045 W4d：父 envelope agentId=重键前席位名——跨版本谱系拒绝
  "unsupported_backend", // backend does not declare supportsSessionReuse
  "missing_worktree", // retained worktree path no longer exists on disk
  "worktree_drift", // retained worktree base/branch/detached state drifted
  "continuation_scope_incomplete", // retained parent changes fall outside the child allowedPaths (cumulative)
  "busy", // a non-terminal lineage owner already holds the resume slot
]);

// M12-22: continuation cumulative-scope truth.
//
// A child continuation re-packages the CUMULATIVE candidate from the lineage
// base (parent result + this correction), NOT just the correction delta. So the
// child delivery allowedPaths must COVER every retained parent change that is
// still present in the worktree. This read-only helper derives the retained
// candidate's actual changed paths from authoritative Git/worktree facts and
// compares them to the child allowedPaths via the SAME containment SSOT
// (isPathAllowed) the packaging/inspection gate uses — no second boundary
// semantics, no runtime-name branches, no ad-hoc shell parsing.
//
// Mirrors computeCandidateInventory's fail-closed contract: returns null on ANY
// read/validation failure (a throwing reader, a non-array result, or a single
// traversal/absolute/control-char path) — never partial truth. Counts report
// the FULL deduplicated cardinality (not the capped length) so truncation is
// detectable against the repository's existing INVENTORY_PATHS_LIMIT cap.
//
// Pure + strictly read-only: no staging, no reset, no transcript/Git mutation,
// no console.log, no process.exit. Does not import src/commands/*, src/mcp/*,
// the MCP SDK, or zod. Workspace/lineage ownership is the CALLER's job and must
// be settled BEFORE this is invoked; this helper trusts an already-proven
// (worktreePath, baseCommit, childAllowedPaths) triple but validates defensively.
//
// @param {string} worktreePath — the proven retained parent delivery worktree
// @param {string} baseCommit — canonical full hash (lineage base)
// @param {string[]} childAllowedPaths — the child delivery allowedPaths contract
// @param {Function} [listFn] — injectable change-listing reader (tests);
//   defaults to listWorktreeChangedPaths. Must return an array of repo-relative
//   paths or null when either required Git read failed.
// @returns {object|null} {
//   inheritedChangedPaths, inheritedChangedCount, inheritedChangedTruncated,
//   uncoveredInheritedPaths, uncoveredInheritedCount, uncoveredInheritedTruncated,
//   complete,
// } or null on ANY validation/read failure (never partial truth)
export function computeContinuationCumulativeScope(worktreePath, baseCommit, childAllowedPaths, listFn) {
  // Malformed inputs fail closed.
  if (typeof worktreePath !== "string" || worktreePath.length === 0) return null;
  if (!isCanonicalCommitId(baseCommit)) return null;
  if (!Array.isArray(childAllowedPaths) || childAllowedPaths.length === 0) return null;

  // Validate the child contract through the SAME strict projection SSOT so a
  // traversal/absolute/control-char entry can never reach the comparison.
  let allowed;
  try {
    allowed = childAllowedPaths.map((p) => validateProjectedPath(p));
  } catch {
    return null;
  }

  const _list = listFn ?? listWorktreeChangedPaths;
  let raw;
  try {
    raw = _list(worktreePath, baseCommit);
  } catch {
    return null; // a throwing reader is a failed read — never partial truth
  }
  if (!Array.isArray(raw)) return null; // required read failed => null

  // Validate EVERY derived path through the strict projection SSOT; any unsafe
  // path nulls the WHOLE result (no partial truth across the eligibility gate).
  const validated = [];
  try {
    for (const p of raw) validated.push(validateProjectedPath(p));
  } catch {
    return null;
  }

  // Deterministic: deduplicate + sort. Counts report the FULL cardinality of the
  // deduplicated set (not the capped length) so truncation is detectable.
  const allowedCanon = [...new Set(allowed)].sort();
  const inherited = [...new Set(validated)].sort();
  const uncovered = inherited.filter((p) => !isPathAllowed(p, allowedCanon));

  const inheritedPaths = inherited.slice(0, INVENTORY_PATHS_LIMIT);
  const uncoveredPaths = uncovered.slice(0, INVENTORY_PATHS_LIMIT);
  return {
    inheritedChangedPaths: inheritedPaths,
    inheritedChangedCount: inherited.length,
    inheritedChangedTruncated: inherited.length > inheritedPaths.length,
    uncoveredInheritedPaths: uncoveredPaths,
    uncoveredInheritedCount: uncovered.length,
    uncoveredInheritedTruncated: uncovered.length > uncoveredPaths.length,
    complete: uncovered.length === 0,
  };
}

// ===== 续修回执投影（MCP run_continue 与 CLI `runs continue` 共用）=====
//
// 两面都只做 transport/input/output adaptation：服务结果怎么投影成回执、哪些
// 字段能出、畸形怎么收，只写在这里（第 137a 批从 MCP 适配层下沉——CLI 补齐时
// 不复制第二份）。MCP 适配层在它之后再用输出 schema 校验一遍；CLI 直接输出。

/** 受理回执 nextStep 末尾的后缀：delivery 省略、子运行继承父运行合同时的那半句
 *  （决定 0130；不新增 wire 字段）。 */
export const CONTINUE_INHERITED_DELIVERY_NOTE = " Delivery contract inherited from the parent run.";

/** 继承来的合同复验失败时（invalid_delivery 且 delivery 省略）回执带的固定指路文案。 */
export const CONTINUE_INHERITED_DELIVERY_GUIDANCE =
  "the inherited delivery contract failed revalidation; pass an explicit delivery to override it.";

// 第 242a 批第 2 轮（TD-422）：父运行的工作树已被回收（或已不存在）时的固定提示——
// 拒绝原因仍是闭集里的 missing_worktree，这句话只说明"已被回收，请另派"。
export const CONTINUE_WORKTREE_RECLAIMED_GUIDANCE =
  "the parent\x27s worktree is gone (already reclaimed by wao worktree reclaim, or removed) — this lineage cannot be continued; dispatch a new run instead.";

// 畸形服务结果的固定收口文案（不带任何动态内容）。
const CONTINUE_OUTCOME_INVALID_TEXT = "run_continue outcome failed closed projection";

/**
 * Validate an untrusted service-level cumulative-scope refusal for the wire.
 * ANY malformed/unsafe value collapses the WHOLE projection to null — never an
 * error, never partial truth — so the refusal still carries its closed-set reason
 * but the untrustworthy facts are dropped (the Lead verifies manually). Mirrors
 * safeProjectCandidateInventory: bounded sorted-unique path lists through the strict
 * validateProjectedPath SSOT, exact-secret redaction, and count/truncation
 * consistency (truncated iff count > paths.length, count >= paths.length).
 *
 * @param {unknown} raw — the service refusal object
 * @returns {object|null}
 */
export function safeProjectContinuationScope(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const redactor = createSecretRedactor();
  const projectList = (paths, count, truncated) => {
    if (!Array.isArray(paths) || paths.length > INVENTORY_PATHS_LIMIT) return null;
    if (!Number.isInteger(count) || count < 0) return null;
    if (typeof truncated !== "boolean") return null;
    // Consistency: truncation flag must exactly reflect full cardinality vs the
    // bounded list; the full count can never be below the list length.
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
      // Same exact-secret redaction rule as candidateInventory/changedPaths: any
      // redaction collapses the whole path to the fixed marker (no partial fragment).
      const redacted = redactor.redactString(p);
      projected.push(redacted === p ? p : "[REDACTED]");
    }
    return projected;
  };
  const inheritedChangedPaths = projectList(
    raw.inheritedChangedPaths, raw.inheritedChangedCount, raw.inheritedChangedTruncated,
  );
  const uncoveredInheritedPaths = projectList(
    raw.uncoveredInheritedPaths, raw.uncoveredInheritedCount, raw.uncoveredInheritedTruncated,
  );
  if (inheritedChangedPaths === null || uncoveredInheritedPaths === null) return null;
  return {
    inheritedChangedPaths,
    inheritedChangedCount: raw.inheritedChangedCount,
    inheritedChangedTruncated: raw.inheritedChangedTruncated,
    uncoveredInheritedPaths,
    uncoveredInheritedCount: raw.uncoveredInheritedCount,
    uncoveredInheritedTruncated: raw.uncoveredInheritedTruncated,
  };
}

/**
 * 把 continueRun 的结果投影成回执对象（不含 nextStep——那句按面渲染，归适配层）。
 * 只挑已知字段：转录路径、活动 lineage runId、prompt、parentState 等服务附带
 * 事实一律不出。受理带子运行身份与谱系事实；拒绝带闭集 rejectionReason（其余
 * 成功字段为 null）。两个可选键各有唯一的出现条件：
 *   - guidance：仅 invalid_delivery 且 delivery 省略（继承合同复验失败）；
 *   - 六个累计范围字段：仅 continuation_scope_incomplete，经
 *     safeProjectContinuationScope；它 fail closed 成 null 时整组省略。
 * 畸形结果（闭集外的原因码、受理却缺字段或身份不合法）抛固定文案的 Error，
 * 调用方零输出——与 MCP 输出 schema 拒绝后的收口同义。
 *
 * @param {object} result — continueRun 的返回值（不可信）
 * @param {object|undefined} delivery — 本次调用显式给出的 delivery；undefined =
 *   省略（继承父合同）
 * @returns {object} 回执对象（键集与 MCP run_continue 输出除 nextStep 外相同）
 */
export function projectContinueOutcome(result, delivery = undefined) {
  const fail = () => { throw new Error(CONTINUE_OUTCOME_INVALID_TEXT); };
  if (!result || typeof result !== "object" || Array.isArray(result)) fail();
  if (typeof result.accepted !== "boolean" || typeof result.parentRunId !== "string") fail();
  const accepted = result.accepted;
  const rejected = !accepted;
  if (rejected && !CONTINUE_REJECTION_REASONS.includes(result.rejectionReason)) fail();
  if (accepted && (typeof result.runId !== "string" || typeof result.rootRunId !== "string"
    || typeof result.state !== "string" || !isValidCanonicalAgentId(result.agentId))) {
    fail();
  }
  const scope = rejected && result.rejectionReason === "continuation_scope_incomplete"
    ? safeProjectContinuationScope(result)
    : null;
  return {
    accepted,
    parentRunId: result.parentRunId,
    continuation: true,
    runId: accepted ? result.runId : null,
    agentId: accepted ? result.agentId : null,
    rootRunId: accepted ? result.rootRunId : null,
    state: accepted ? result.state : null,
    rejectionReason: accepted ? null : result.rejectionReason,
    ...(rejected && result.rejectionReason === "invalid_delivery" && delivery === undefined
      ? { guidance: CONTINUE_INHERITED_DELIVERY_GUIDANCE }
      : rejected && result.rejectionReason === "missing_worktree"
        ? { guidance: CONTINUE_WORKTREE_RECLAIMED_GUIDANCE }
        : {}),
    ...(scope ? scope : {}),
  };
}

/**
 * 决定 0112：谱系成员判定纯函数——continueRun 第 5 步的资格条件逐条照搬
 *（不增不减），供资格检查与交付收口时的可续提示（deliveryContinuableHint）
 * 共用，两处对"什么是 continuable 谱系成员"永不分叉。
 *
 * 取绑定本 run 的最后一条 `run.session_reuse`（findLatestBound，与 continueRun
 * 的既有读法一致），满足全部条件时返回 `{ rootRunId, turn }`，否则返回 null。
 * Pure：无 I/O，调用方保证 events 是数组。
 *
 * @param {object[]} events — transcript 快照（envelope-bearing）
 * @param {string} runId
 * @returns {{rootRunId: string, turn: string}|null}
 */
export function continuableLineageFact(events, runId) {
  const lineageEvent = findLatestBound(events, "run.session_reuse", runId);
  if (!lineageEvent
    || lineageEvent.runId !== runId
    || lineageEvent.mode !== "run_lineage"
    || (lineageEvent.turn !== "first" && lineageEvent.turn !== "resume")
    || typeof lineageEvent.rootRunId !== "string"
    || !isValidRunId(lineageEvent.rootRunId)
    || (lineageEvent.turn === "first" && lineageEvent.rootRunId !== runId)) {
    return null;
  }
  return { rootRunId: lineageEvent.rootRunId, turn: lineageEvent.turn };
}

/**
 * 决定 0112：交付收口时的"可续修"提示判定（应用层读侧；MCP 层不读转录，
 * 服务在此算好一个内部布尔交给适配层）。只陈述可以从转录查实的事实——
 * "这次运行是带 continuable 派发的谱系成员、交付未采纳、线系未证明已闭合"
 * ——不断言 run_continue 一定受理：角色正文漂移、registry/后端变化、会话
 * 证据不足、工作树没了，都要到 run_continue 自己的资格检查才知道。
 *
 * 三个条件全部成立才返回 true：
 *   1. continuableLineageFact(events, runId) 非 null；
 *   2. 没有绑定本 run 的 run.delivery_accepted（这条提示只给还没收下的一轮；第 242a 批起已收下的交付也可以续接——那由 run_continue 自己的资格检查受理）；
 *   3. 线系未被证明已闭合：根就是本 run 时用 lineageClosedIn(events, runId)；
 *      根是别的 run 时按 resolveTranscriptPath 读根转录再判，读不出当未闭合
 *      （与 continueRun 的 lineage_closed 增强门同口径）。
 *
 * 只读：零转录写入、零状态变更、零 spawn。读故障的处置只有一个例外：根转录
 * 读不出当未闭合（返回 true，与 continueRun 的 lineage_closed 增强门同口径——
 * 闭态检查是增强门，读不出不挡提示）；其余形状不符（无谱系/已采纳/根闭合）
 * 一律 false。
 *
 * @param {object} input
 * @param {object[]} input.events — 同一份快照的事件（判定与收口判定共用快照）
 * @param {string} input.runId
 * @param {string} input.runDir — runs/ 目录（根是别的 run 时读根转录）
 * @param {Function} [input.readTranscriptFn] — 可注入读器（测试）
 * @returns {Promise<boolean>}
 */
export async function deliveryContinuableHint({ events, runId, runDir, readTranscriptFn }) {
  if (!Array.isArray(events)) return false;
  // 第 165 批（final）：被崩溃重放过的运行不提示可续派——实际会话归属无法确定。
  if (events.some((e) => e && e.type === "run.rerun" && e.runId === runId)) return false;
  const fact = continuableLineageFact(events, runId);
  if (!fact) return false;
  if (events.some((e) => e && e.type === "run.delivery_accepted" && e.runId === runId)) {
    return false;
  }
  // 与 continueRun 内同一动态 import 习惯（同文件、同一依赖、一个写法）。
  const { lineageClosedIn } = await import("./lineageClose.js");
  if (fact.rootRunId === runId) {
    return !lineageClosedIn(events, runId);
  }
  try {
    const rootPath = resolveTranscriptPath(resolve(runDir), fact.rootRunId);
    const rootEvents = await (readTranscriptFn ?? readTranscript)(rootPath);
    if (lineageClosedIn(rootEvents, fact.rootRunId)) return false;
  } catch {
    // 根不可读/被 prune → 当未闭合（continueRun 的 lineage_closed 门同口径）。
  }
  return true;
}

async function rollbackPreSpawnContinuation({
  worktreePath,
  originalBranch,
  childRunId,
  baseCommit,
  deliveryCommit,
  transcriptPath,
  resolvedRunDir,
  claim,
}) {
  rollbackContinuationWorktree(worktreePath, {
    originalBranch,
    childRunId,
    baseCommit,
    deliveryCommit,
  });
  await rm(transcriptPath, { force: true }).catch(() => {});
  await rm(`${transcriptPath}.seq.lock`, { force: true }).catch(() => {});
  await releaseLineageContinuationTurn({ runDir: resolvedRunDir, claim });
}

/**
 * Generate a runId in the same format RunManager / dispatchRun use.
 * @returns {string}
 */
function generateRunId() {
  return `run_${new Date().toISOString().replace(/[-:.TZ]/g, "")}${Math.random().toString(36).slice(2, 8)}`;
}

// ===== 第 165 批（TD-394）：续跑第一轮交代上一轮结局的事实前缀 =====
//
// 子运行的 provider 会话接的是上一轮的上下文；上一轮是 Lead 停的、失败还是超时，
// 只有父转录知道。runContinue 起子运行前按父运行的终态在 Lead 的提示词前面加一行
// 事实——同一个事实只从父转录取，工作树那句的判据就是 child 参数里现有的
// --reuse-worktree-json（不另写"复用了没有"的算法）。
export const CONTINUATION_FACT_MAX_LEN = 300;
const CONTINUATION_STOP_REASON_MAX_LEN = 200;

/** 停止理由：精确密钥与形状脱敏 → 去控制字符 → 压成一行 → 截到 200 字。 */
function sanitizeContinuationStopReason(raw) {
  const text = typeof raw === "string" ? raw : "";
  let redacted = text;
  try {
    redacted = createSecretRedactor().redactString(text);
  } catch {
    // 脱敏器构造失败（环境异常）：退回原文本，仍受控制字符/长度约束。
  }
  const oneLine = redacted
    .replace(/[\x00-\x1f\x7f-\x9f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return (oneLine.length > 0 ? oneLine : "未记录").slice(0, CONTINUATION_STOP_REASON_MAX_LEN);
}

/**
 * 生成续跑提示词前面那行事实。只认父转录里查得到的终态与停止事实：
 *   - aborted：`run.stop_requested.statedReason` + 是否有 `run.stop_verified`；
 *   - failed：`diagnoseFailure` 的闭集 category；
 *   - timed_out（legacy）：同一句式；
 *   - completed / 其它：不加。
 * `reuseWorktree` 为 true 时补"本轮沿用上一轮保留的工作树"；判据在调用方用
 * runner 参数里现有的 `--reuse-worktree-json` 决定。
 *
 * @returns {string|null} 单行事实（≤300 字），不适用时 null
 */
/**
 * 第 165 批（TD-394）：aborted 父里"赢得终态的 Lead 停止"。
 * 终止 state_change.reason === stop_requested，且它之前落了一条本 run 的
 * run.stop_requested（seq 最近的那条；被拒的停止请求不参与）。
 * 返回 {terminalAbort, stopRequested} 或 null。
 */
function winningLeadStop(events, parentRunId) {
  let terminalAbort = null;
  for (const e of events) {
    if (!e || e.runId !== parentRunId || e.type !== "run.state_change" || e.to !== "aborted") continue;
    if (terminalAbort === null || (Number.isInteger(e.seq) ? e.seq : -Infinity)
      >= (Number.isInteger(terminalAbort.seq) ? terminalAbort.seq : -Infinity)) {
      terminalAbort = e;
    }
  }
  if (!terminalAbort || terminalAbort.reason !== "stop_requested") return null;
  const terminalSeq = Number.isInteger(terminalAbort.seq) ? terminalAbort.seq : Infinity;
  let stopRequested = null;
  for (const e of events) {
    if (!e || e.runId !== parentRunId || e.type !== "run.stop_requested") continue;
    const seq = Number.isInteger(e.seq) ? e.seq : -Infinity;
    if (seq >= terminalSeq) continue; // rejected after the winning terminal
    if (stopRequested === null || seq >= (Number.isInteger(stopRequested.seq) ? stopRequested.seq : -Infinity)) {
      stopRequested = e;
    }
  }
  return { terminalAbort, stopRequested };
}

/**
 * 第 165 批（recheck）：aborted 的"来源"。
 *   Lead 发起并赢得终态的停止：见 winningLeadStop。
 *   其他来源（external_signal / user / SIGINT 等）：terminal state_change.reason。
 */
function abortedSource(events, parentRunId) {
  const leadStop = winningLeadStop(events, parentRunId);
  if (leadStop) {
    return { kind: "lead_stop", source: "stop_requested", stopRequested: leadStop.stopRequested };
  }
  // 找最新一条 to=aborted 的 state_change（seq 最大者）拿来源。
  let terminalAbort = null;
  for (const e of events) {
    if (!e || e.runId !== parentRunId || e.type !== "run.state_change" || e.to !== "aborted") continue;
    if (terminalAbort === null || (Number.isInteger(e.seq) ? e.seq : -Infinity)
      >= (Number.isInteger(terminalAbort.seq) ? terminalAbort.seq : -Infinity)) {
      terminalAbort = e;
    }
  }
  if (!terminalAbort) return { kind: "other", source: "unknown", stopRequested: null };
  const raw = terminalAbort.reason;
  return {
    kind: "other",
    source: typeof raw === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(raw) ? raw : "unknown",
    stopRequested: null,
  };
}

export function continuationOutcomeFactLine({ parentEvents, parentRunId, parentState, reuseWorktree }) {
  if (!Array.isArray(parentEvents)) return null;
  const reuseClause = reuseWorktree === true ? "本轮沿用上一轮保留的工作树。" : "";
  let line = null;
  if (parentState === "timed_out") {
    line = `上一轮以超时结束；${reuseClause}`;
  } else if (parentState === "failed") {
    let category = "unknown";
    try {
      category = diagnoseFailure(parentEvents, parentRunId)?.category ?? "unknown";
    } catch {
      // 诊断失败只影响这一句的类别——用闭集里的 unknown，不让续跑因此失败。
    }
    line = `上一轮以失败结束（${category}）；${reuseClause}`;
  } else if (parentState === "aborted") {
    const source = abortedSource(parentEvents, parentRunId);
    if (source.kind === "lead_stop") {
      // 只写赢得终态的那次 Lead 停止的理由；被拒的停止请求不参与。
      const reason = sanitizeContinuationStopReason(source.stopRequested?.statedReason);
      const verified = parentStopVerified(parentEvents, parentRunId) === true;
      line = `上一轮被 Lead 停止（理由：${reason}）；停止${verified ? "已核实" : "未核实"}；${reuseClause}`;
    } else {
      line = `上一轮被中止（${source.source}）；${reuseClause}`;
    }
  }
  if (line === null) return null;
  return line.length > CONTINUATION_FACT_MAX_LEN ? line.slice(0, CONTINUATION_FACT_MAX_LEN) : line;
}

/** 把事实行放在 Lead 提示词前面（一行事实 + 空行 + 原文）；没有事实行时原样返回。 */
export function composeContinuationPrompt(prompt, factLine) {
  return typeof factLine === "string" && factLine.length > 0 ? `${factLine}\n\n${prompt}` : prompt;
}

/**
 * Convert a validated (internal-shape) delivery request to the public shape the
 * detached runner + RunManager.start consume. Same conversion SSOT as runDispatch
 * — do not let a second conversion algorithm exist.
 */
function toPublicDelivery(validated) {
  return {
    mode: validated.mode,
    allowedPaths: validated.allowedPaths,
    ...(validated.verification.commands.length > 0
      ? { verificationCommands: validated.verification.commands }
      : { verificationUnavailableReason: validated.verification.unavailableReason }),
    ...(validated.verification.setupCommands?.length > 0
      ? { verificationSetupCommands: validated.verification.setupCommands }
      : {}),
    // M12-13: forward the per-command execution timeout when declared (absent →
    // zero drift on the continuation payload).
    ...(validated.verification.verificationTimeoutMs !== undefined
      ? { verificationTimeoutMs: validated.verification.verificationTimeoutMs }
      : {}),
  };
}

// A lineage's identity is pinned by its ROOT run's own run.started facts: the
// lane content fingerprint (from the recorded lane axes — never the current
// registry) and the role-contract sha256 recorded in rolePin ("none" when the
// root had no role). This is the SAME material the root dispatch derived its
// turn:first opaque uuid from, so every continuation re-derives that exact
// provider conversation (no Lead session in the material).
const LINEAGE_ROLE_SHA_RE = /^(?:[0-9a-f]{64}|none)$/;

function lineageIdentityFromStarted(started) {
  const identity = deriveStartedIdentity(started);
  if (identity === null) return null;
  const pin = started?.rolePin;
  let roleSha256 = "none";
  if (pin !== undefined && pin !== null) {
    if (typeof pin !== "object" || typeof pin.sha256 !== "string" || !LINEAGE_ROLE_SHA_RE.test(pin.sha256)) {
      return null;
    }
    roleSha256 = pin.sha256;
  }
  return { laneFingerprint: laneFingerprintOf(identity), roleSha256 };
}

/**
 * 第 165 批（TD-394/recheck）：aborted 父的停止核实状态。只认"赢得终态的那次
 * Lead 停止请求"之后落的 run.stop_verified / run.stop_unverified（能对上
 * backendSessionId 就用它关联，缺失时按顺序），按 seq 取最新一条：
 *   true  = 最新事实是 run.stop_verified（本次停止已核实）
 *   false = 最新事实是 run.stop_unverified（核实为未停/无法核实）
 *   null  = 本次停止没有核实事实（含只有另一个进程留下的旧事实）
 * 被拒的停止请求不会写这两类事实；更早的停止/重放清理事实不参与本次判定。
 */
function parentStopVerified(events, parentRunId) {
  const leadStop = winningLeadStop(events, parentRunId);
  // 任何来源的 aborted 都要看核实；Lead stop 还要把核实关联到赢得终态的那次请求。
  let terminalAbort = null;
  for (const e of events) {
    if (!e || e.runId !== parentRunId || e.type !== "run.state_change" || e.to !== "aborted") continue;
    if (terminalAbort === null || (Number.isInteger(e.seq) ? e.seq : -Infinity)
      >= (Number.isInteger(terminalAbort.seq) ? terminalAbort.seq : -Infinity)) {
      terminalAbort = e;
    }
  }
  if (!terminalAbort) return null;
  const terminalSeq = Number.isInteger(terminalAbort.seq) ? terminalAbort.seq : -Infinity;
  // 只认赢得终态的那次停止请求之后落的核实事实。更早的 run.stop_verified 可能
  // 是另一个进程留下的（如 resume_claim_cleanup），不算本次停止已核实。
  const requestSessionId = typeof leadStop?.stopRequested?.backendSessionId === "string"
    && leadStop.stopRequested.backendSessionId.length > 0
    ? leadStop.stopRequested.backendSessionId : null;
  let latest = null;
  for (const e of events) {
    if (!e || e.runId !== parentRunId) continue;
    if (e.type !== "run.stop_verified" && e.type !== "run.stop_unverified") continue;
    const seq = Number.isInteger(e.seq) ? e.seq : -Infinity;
    if (seq <= terminalSeq) continue;
    // 关联字段能对上就用它；缺失时退回顺序判（停止服务写的核实事实紧随终态）。
    if (requestSessionId !== null && typeof e.backendSessionId === "string"
      && e.backendSessionId.length > 0 && e.backendSessionId !== requestSessionId) {
      continue;
    }
    if (latest === null || seq >= (Number.isInteger(latest.seq) ? latest.seq : -Infinity)) {
      latest = e;
    }
  }
  if (latest === null) return null;
  return latest.type === "run.stop_verified";
}

// 第 254 批续修 1：只有会审扇出会把这两个任务类型写进 run.started.taskType
//（src/application/consultService.js 的席位派发；续修与 CLI retry 会继承它，
// 因此在判定里要排除——见 consultSeatFact）。闭集成员属 src/transcript.js 的
// OWNER_TASK_TYPES。
const CONSULT_SEAT_TASK_TYPES = Object.freeze(["plan_review", "delivery_review"]);

/**
 * 第 254 批：会审席位事实判定纯函数——父转录里能证明这一席属于某场会审时返回
 * `{ consultSeat: true }`，否则 null。它不是 run 谱系，所以续派仍按 not_continuable
 * 拒绝（不扩闭集）——这个内部事实只让适配层补一句下一步（重开这一席走 consult
 * 的 follows）。
 *
 * 判据（都是本席自己转录里的事实，两路取其一）：
 *   1. 绑定的 `run.session_reuse` 记着 `mode: "consult_lineage"`（会审席谱系路由；
 *      见 docs/02-architecture.md §4.10）；
 *   2. 没有复用事件时（后端不支持会话复用，或没开令牌模式）：本席 `run.started` 的
 *      `taskType` 是 `plan_review` / `delivery_review`——只有会审扇出写这两个值。
 *      继承它的普通运行要排除：CLI retry（`run.started.retryOf` 在场）与续修子运行
 *      （`run.background_submitted.continuation`）。它们不是这一场会审的席位。
 *
 * 转录里没有这些事实（更旧的转录、以及降级成普通只读派发且没有任务类型的席位）
 * 就不声称属于会审：会审 id 也不在转录里，文案用占位并说明去哪取。
 *
 * @param {object[]} events — transcript 快照（envelope-bearing）
 * @param {string} runId
 * @returns {{consultSeat: true}|null}
 */
function consultSeatFact(events, runId) {
  const lineageEvent = findLatestBound(events, "run.session_reuse", runId);
  if (lineageEvent && lineageEvent.runId === runId && lineageEvent.mode === "consult_lineage") {
    return { consultSeat: true };
  }
  const started = events.find((e) => e && e.type === "run.started" && e.runId === runId);
  if (!started || !CONSULT_SEAT_TASK_TYPES.includes(started.taskType)) return null;
  if (typeof started.retryOf === "string" && started.retryOf.length > 0) return null;
  const submitted = events.find((e) => e && e.type === "run.background_submitted" && e.runId === runId);
  if (submitted?.continuation === true) return null;
  return { consultSeat: true };
}

/**
 * Resolve a Lead-authorized correction continuation of a terminal parent run.
 *
 * @param {object} input
 * @param {string} input.parentRunId — the terminal run being continued
 * @param {string} input.prompt — Lead-authored correction prompt (bounded)
 * @param {object} [input.delivery] — child delivery contract (git_commit_v1
 *   shape). OPTIONAL (第 135 批，决定 0130): omitted → the child inherits the
 *   parent run's OWN effective delivery contract (the persisted run.started
 *   delivery facts — for a continuation parent that is exactly the contract
 *   its own run started with). This never widens scope: what is inherited is
 *   the contract the Lead already approved for this lineage. An EXPLICIT
 *   delivery keeps the historical behavior byte-for-byte (including the
 *   continuation_scope_incomplete listing). The cumulative-scope check (11b)
 *   still runs on the effective contract either way.
 * @param {string} input.runDir — runs/ directory (host-owned)
 * @param {string} input.registryPath — path to agents.json
 * @param {string} input.authorizedWorkspaceRoot — MCP workspace binding (canonical git root)
 * @param {Function} [input.spawnFn] — injectable spawn (tests)
 * @param {Function} [input.launchRunnerFn] — injectable runner-launch module (tests; default launchRunner)
 * @param {number} [input.promptHandoffTimeoutMs] — injectable prompt-handoff bound (tests)
 * @param {Function} [input.backendFor] — injectable (agent) => backend instance (tests)
 * @param {Function} [input.prepareContinuationWorktreeFn] — injectable transition (tests)
 * @param {Function} [input.listChangedPathsFn] — injectable cumulative-scope change reader (tests)
 * @param {string} [input.runnerPath]
 * @param {string} [input.execPath]
 * @param {object} [input.userEnvReader]
 * @param {boolean} [input.requireCertified=false]
 * @param {number} [input.globalWaitTimeout]
 * @param {number} [input.pollInterval]
 * @param {boolean} [input.skipCredentialCheck=false]
 * @param {boolean} [input.treatParentTerminal=false] — 第 165 批：只读预检专用。
 *   为 true 时把父运行视为马上到终态（run_correct 的"先停再续"在停之前预检）；
 *   只放宽终态这一条，其余资格照旧。正常 resume/continue 不传。
 * @returns {Promise<object>} dispatch identity + {parentRunId, continuation:true,
 *   rootRunId} on success; or {accepted:false, rejectionReason, ...} on a
 *   closed-set eligibility refusal. Throws CredentialMissingError on a missing
 *   required credential (environmental, not an eligibility refusal).
 */
export async function preflightContinue({
  parentRunId,
  prompt,
  delivery,
  runDir,
  registryPath,
  authorizedWorkspaceRoot,
  spawnFn,
  // 第 93 批续修 1：启动模块注入缝（测试用；缺省 launchRunner）。
  launchRunnerFn,
  promptHandoffTimeoutMs,
  backendFor,
  prepareContinuationWorktreeFn = prepareContinuationWorktree,
  listChangedPathsFn,
  runnerPath,
  execPath,
  userEnvReader,
  requireCertified = false,
  globalWaitTimeout,
  pollInterval,
  skipCredentialCheck = false,
  // TD-341（第 89 批 A）：runner stderr 文件打开器注入缝（缺省 openRunnerStderrFd；
  // 测试注入"打开失败"形状）。返回值作为 spawn stdio[2] 的 fd。
  openRunnerStderrFn,
  // 续修读取的车道表（缺席=本安装 config/lanes.json；null 只留给对象
  // 注入测试缝的"无车道表"）。drift 比对用的 agent 是合成后的生效条目；表不可用
  // 即抛 lanes_merge_unavailable（不回退私有旧值）。
  lanesMergeDoc,
  // 第 165 批：run_correct 的只读预检——父运行还没停，视为马上到终态。
  treatParentTerminal = false,
}) {
  // 第 165 批：预检的拒绝也用既有回执形状——外面包一层 {ok:false}，让
  // continueRun 能区分"预检通过的计划"与"闭集拒绝"。
  const refuse = (rejectionReason, extra = {}) => ({
    ok: false,
    refusal: {
      accepted: false,
      parentRunId,
      continuation: true,
      rejectionReason,
      ...extra,
    },
  });

  // ---- Eligibility: read-only, closed-set refusals BEFORE any mutation ----

  // 1. Required inputs + parentRunId/prompt shape.
  if (typeof parentRunId !== "string" || !isValidRunId(parentRunId)) return refuse("malformed_input");
  if (typeof prompt !== "string" || prompt.length === 0) return refuse("malformed_input");
  if (typeof runDir !== "string" || runDir.length === 0) return refuse("malformed_input");
  if (typeof registryPath !== "string" || registryPath.length === 0) return refuse("malformed_input");
  if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) return refuse("malformed_input");

  // 2. Child delivery contract (the Lead's scope authority for the correction).
  //    第 135 批：an EXPLICIT contract validates HERE, before the parent read —
  //    refusal order unchanged. An OMITTED contract is inherited from the
  //    parent's persisted run.started delivery facts AFTER the parent transcript
  //    proves out (step 7b) — the inheritance target only exists once the
  //    parent does.
  let validatedDelivery = null;
  if (delivery !== undefined) {
    try {
      validatedDelivery = prepareDeliveryRequest(delivery);
    } catch {
      return refuse("invalid_delivery");
    }
  }

  // 3. Parent transcript must exist and every envelope must bind the requested
  //    runId + one canonical agentId. A single cross-run/corrupt event invalidates
  //    identity rather than donating another run's worker/session lineage.
  const resolvedRunDir = resolve(runDir);
  // D2-②b：父转录读侧解析链（桶/平铺/全桶扫描——父 run 可能是旧平铺档）。
  const parentTranscriptPath = resolveTranscriptPath(resolvedRunDir, parentRunId);
  let parentEvents;
  try {
    parentEvents = await readTranscript(parentTranscriptPath);
  } catch {
    return refuse("parent_not_found");
  }
  if (!Array.isArray(parentEvents) || parentEvents.length === 0) {
    return refuse("parent_not_found");
  }
  const agentId = extractCanonicalAgentId(parentEvents, parentRunId);
  if (agentId === "unknown") return refuse("parent_not_found");

  // 第 165 批（结构收口）：被崩溃重放过的运行（转录里有 run.rerun）一律拒绝续派。
  // resume 起了新进程，旧线程/新线程的归属无法从现有事实唯一确定；需要就新派运行。
  // 放在终态门之前：不管父运行现在是什么状态，重放过就不能续。
  if (parentEvents.some((e) => e && e.type === "run.rerun" && e.runId === parentRunId)) {
    return refuse("parent_resumed");
  }

  // 4. Parent must be terminal (a correction continues a FINISHED delivery).
  //    第 165 批：只读预检（treatParentTerminal）把父运行视为马上到终态——停之前
  //    先证明续得成；真正续跑（stop 之后）仍按终态复验这一条。
  const parentState = findState(parentEvents);
  if (!parentState || (!TERMINAL_STATES.includes(parentState) && treatParentTerminal !== true)) {
    return refuse("parent_not_terminal", { parentState: parentState ?? null });
  }

  // 第 165 批（TD-394）：aborted 父必须已经有"停止核实为 true"的事实。停止服务
  // 先写 aborted、再做核实；在核实落盘之前续派会让新旧两个进程同时占同一棵
  // worktree。没有核实事实、或最新核实为 false，一律拒绝（stop-then-continue
  // 路径也一样：停止返回 verified 后才会走到续派复验）。
  if (parentState === "aborted" && parentStopVerified(parentEvents, parentRunId) !== true) {
    return refuse("parent_stop_unverified", { parentState });
  }

  // 第 242a 批（TD-422）：已收下的交付可以再续一轮——父轮裁决不可改写（accepted
  // 事实原样保留），但"再续一轮"是新的授权：子轮从**已收下的那个交付提交**起
  // （不是谱系基线），并单独裁决自己的交付。原来这里用 parent_accepted 拒绝；
  // 拒绝理由仍留在闭集里（零 wire 变更），只是不再产生。
  //
  // 0045 R4 洞①关门（P1 只关了 resume 臂）：父 run 钉住的角色正文 sha 与当前
  // 角色文件不一致 → 拒绝续接——否则子 run 会在同一 provider 谱系会话上静默
  // 换帽。父事实一眼可知，故置于 lineage/delivery 门之前（防
  // not_continuable/no_delivery 掩盖真实原因）。钉缺席（P1 前的 legacy 父）跳过
  // 本维（record-side-undefined-skip）。
  {
    const parentStarted = parentEvents.find((e) => e && e.type === "run.started" && e.runId === parentRunId);
    const parentRolePin = parentStarted?.rolePin;
    if (parentRolePin && typeof parentRolePin.sha256 === "string"
      && typeof parentRolePin.systemPrompt === "string") {
    let currentRoleSha = null;
    try {
      currentRoleSha = roleContractSha256(loadRoleContract(parentRolePin.systemPrompt));
    } catch {
      return refuse("role_contract_drift", {
        detail: `the role contract pinned by the parent (${parentRolePin.systemPrompt}) is no longer loadable; a continuation must not silently drop the role`,
      });
    }
    if (currentRoleSha !== parentRolePin.sha256) {
      return refuse("role_contract_drift", {
        detail: `the role contract pinned by the parent (${parentRolePin.systemPrompt}) has changed since dispatch; a continuation would run the SAME provider lineage under a different role — start a new run instead`,
      });
    }
    }
  }

  // 5. Parent must be a continuable lineage run (run.session_reuse run_lineage).
  //    A plain delivery (no lineage event) is legacy and NOT continuable — WAO
  //    never infers a continuation where the Lead did not opt in.
  //    R14 (TD-129d): the read goes through the shared findLatestBound reader —
  //    the last run.session_reuse BOUND to this parent, matching the inline
  //    runId filtering this function already applies at its sibling reads
  //    (delivery_accepted / session.created / run.started / delivery_created).
  //    Anchor honesty (R14 re-verification): step 3's
  //    extractCanonicalAgentId(parentEvents, parentRunId) already fail-closes
  //    ANY foreign or envelope-less line as parent_not_found BEFORE this gate,
  //    so the swap is provably behavior-identical today (every reachable event
  //    carries runId === parentRunId) — it is function-internal discipline
  //    consistency plus defense-in-depth for a future relaxation of the
  //    identity gate, not a live fix. The runId clause inside the shared
  //    function is therefore tautological after the bound read; kept as
  //    belt-and-braces. 决定 0112：条件本体在 continuableLineageFact（与交付
  //    收口时的可续提示共用，逐条照搬），此处只消费其结果。
  const lineageFact = continuableLineageFact(parentEvents, parentRunId);
  if (!lineageFact) {
    // 第 254 批：会审席位父运行——拒绝原因不变（not_continuable，不加新闭集值），
    // 但把"这一席属于某场会审"这个转录事实交出去，适配层据此渲染一句下一步。
    const seatFact = consultSeatFact(parentEvents, parentRunId);
    return seatFact !== null ? refuse("not_continuable", seatFact) : refuse("not_continuable");
  }
  const rootRunId = lineageFact.rootRunId;

  // The lineage identity material comes ONLY from the ROOT run's pinned facts.
  // The root transcript is also where TD-254's closure fact lives, so read it
  // once. A root whose run.started cannot be read/projected is not a provable
  // lineage root (refuse; never fall back to the current config or Lead session).
  let rootEvents = parentEvents;
  if (rootRunId !== parentRunId) {
    try {
      rootEvents = await readTranscript(resolveTranscriptPath(resolvedRunDir, rootRunId));
    } catch {
      return refuse("not_continuable");
    }
  }
  const rootStarted = rootEvents.find((e) => e && e.type === "run.started" && e.runId === rootRunId);
  const lineageIdentity = rootStarted ? lineageIdentityFromStarted(rootStarted) : null;
  if (!lineageIdentity) {
    return refuse("not_continuable");
  }
  let lineageLaneRole = null;
  if (rootStarted.resolvedFrom === "explicit" || rootStarted.resolvedFrom === "alias") {
    if (!isValidCanonicalAgentId(rootStarted.laneId) || !isValidCanonicalAgentId(rootStarted.roleId)) {
      return refuse("not_continuable");
    }
    lineageLaneRole = { laneId: rootStarted.laneId, roleId: rootStarted.roleId };
  }
  const rootRolePin = rootStarted.rolePin && typeof rootStarted.rolePin === "object"
    ? rootStarted.rolePin
    : null;
  // A root != parent lineage root pin is re-checked against the current role
  // file exactly like the parent pin above (0045 R4); a parent/root pin
  // mismatch is a silent hat switch on the resumed provider session.
  if (rootRunId !== parentRunId) {
    const parentStartedForPin = parentEvents.find((e) => e && e.type === "run.started" && e.runId === parentRunId);
    const parentRolePin = parentStartedForPin?.rolePin && typeof parentStartedForPin.rolePin === "object"
      ? parentStartedForPin.rolePin
      : null;
    if (parentRolePin && rootRolePin
      && (parentRolePin.systemPrompt !== rootRolePin.systemPrompt || parentRolePin.sha256 !== rootRolePin.sha256)) {
      return refuse("role_contract_drift", {
        detail: "the parent run's pinned role differs from the lineage root's pinned role; a continuation would resume the SAME provider lineage under a different role — start a new run instead",
      });
    }
    if (rootRolePin) {
      if (typeof rootRolePin.systemPrompt !== "string" || typeof rootRolePin.sha256 !== "string") {
        return refuse("role_contract_drift", {
          detail: "the lineage root's pinned role is malformed; a continuation must not silently drop the role",
        });
      }
      let currentRootRoleSha = null;
      try {
        currentRootRoleSha = roleContractSha256(loadRoleContract(rootRolePin.systemPrompt));
      } catch {
        return refuse("role_contract_drift", {
          detail: `the role contract pinned by the lineage root (${rootRolePin.systemPrompt}) is no longer loadable; a continuation must not silently drop the role`,
        });
      }
      if (currentRootRoleSha !== rootRolePin.sha256) {
        return refuse("role_contract_drift", {
          detail: `the role contract pinned by the lineage root (${rootRolePin.systemPrompt}) has changed since dispatch; a continuation would run the SAME provider lineage under a different role — start a new run instead`,
        });
      }
    }
  }

  // TD-254（决定 0058）：线系闭合拒绝——根转录 bound run.lineage_closed 在场。
  // 锁侧封口归 lineage-close 的根锁+槽新鲜度门；此处 check→claim 微窗残余显式
  // 记录（0058）。
  try {
    const { lineageClosedIn } = await import("./lineageClose.js");
    if (lineageClosedIn(rootEvents, rootRunId)) return refuse("lineage_closed");
  } catch {
    // 读取故障不阻断（闭态检查是增强门，非授权门——授权门在 decide/闭合侧）。
  }

  if (!parentEvents.some((e) => e.type === "session.created" && e.runId === parentRunId)) {
    return refuse("no_provider_session");
  }

  // 6. Parent workspace ownership must match the authorized binding.
  try {
    verifyRunWorkspaceOwnership(parentEvents, authorizedWorkspaceRoot, parentRunId);
  } catch {
    return refuse("workspace_mismatch");
  }

  // 7. Parent delivery context (run.started): canonical base + retained worktree.
  const started = parentEvents.find((e) => e && e.type === "run.started" && e.runId === parentRunId);
  if (!started || !started.delivery || typeof started.delivery !== "object") {
    return refuse("no_delivery");
  }
  if (!isCanonicalCommitId(started.delivery.baseCommit)) return refuse("no_delivery");
  if (typeof started.worktreePath !== "string" || started.worktreePath.length === 0) {
    return refuse("no_delivery");
  }
  const worktreePath = started.worktreePath;

  // 7b. 第 135 批（决定 0130）+ 续修 5：delivery 省略时继承父运行**已生效**的
  //     交付合同——只取父转录 run.started 已落盘的合同事实（mode/allowedPaths/
  //     verification 全份），不从别处推断；父运行若是续修，run.started 记的就
  //     是它自己启动时生效的那份。继承的是 Lead 先前已批准的范围，不扩大
  //     scope；11b 的累计范围核对照旧执行。
  //     续修 5：继承合同按子运行启动的同一套规则校验（非 persisted——通配
  //     allowedPaths 照旧拒绝），且持久化的 mode 必须逐字是 "git_commit_v1"
  //     （SSOT 会把 undefined 当缺省，这里先拒；显式 null/别的值同样损坏）。
  //     持久化合同里每个出现的字段都原样交给 SSOT，不补值、不丢字段：两种
  //     verification 声明恰好出现一种，出现的字段类型不对即拒（SSOT 对两者
  //     同存是"commands 赢"，这里先拒）。校验不过拒绝 invalid_delivery（闭集
  //     既有成员），MCP 回执对该拒绝带 guidance：显式传 delivery 可覆盖。
  if (validatedDelivery === null) {
    const d = started.delivery;
    const present = (key) => d[key] !== undefined;
    if (d.mode !== "git_commit_v1"
      || present("verificationCommands") === present("verificationUnavailableReason")
      || (present("verificationCommands") && !Array.isArray(d.verificationCommands))
      || (present("verificationUnavailableReason") && typeof d.verificationUnavailableReason !== "string")
      || (present("verificationSetupCommands") && !Array.isArray(d.verificationSetupCommands))) {
      return refuse("invalid_delivery");
    }
    try {
      validatedDelivery = prepareDeliveryRequest({
        mode: d.mode,
        allowedPaths: d.allowedPaths,
        ...(present("verificationCommands")
          ? { verificationCommands: [...d.verificationCommands] }
          : { verificationUnavailableReason: d.verificationUnavailableReason }),
        ...(present("verificationSetupCommands")
          ? { verificationSetupCommands: [...d.verificationSetupCommands] }
          : {}),
        ...(present("verificationTimeoutMs")
          ? { verificationTimeoutMs: d.verificationTimeoutMs }
          : {}),
      });
    } catch {
      return refuse("invalid_delivery");
    }
  }
  const publicDelivery = toPublicDelivery(validatedDelivery);

  // 8. Parent delivery commit (committed) or null (backend-failed / uncommitted).
  let deliveryCommit = null;
  for (let i = parentEvents.length - 1; i >= 0; i -= 1) {
    const e = parentEvents[i];
    if (e && e.type === "run.delivery_created" && e.runId === parentRunId
      && e.delivery && isCanonicalCommitId(e.delivery.deliveryCommit)) {
      deliveryCommit = e.delivery.deliveryCommit;
      break;
    }
  }

  // 8b. 第 242a 批（TD-422）：子轮的基线。
  //   未收下（待裁决 / 被拒 / 后端失败）的父：照旧从谱系基线起（父的候选改动以
  //   unstaged 形式留在工作树里，子交付重新打包累计候选——M12-22 口径不变）。
  //   已收下（run.delivery_accepted）的父：子轮从**那个已收下的交付提交**起，
  //   工作树干净地停在它上面（父的改动已经在提交里，不再作为候选重打包）；子轮
  //   自己的交付提交以它为父，单独裁决。父转录的 run.delivery_created /
  //   run.delivery_accepted 一律不碰（accepted 不可改写；已裁决的父不会被派生
  //   成"被取代"，见 lineageSupersession 的"自身有裁决事件不推导"）。
  const acceptedDelivery = parentEvents.some(
    (e) => e && e.type === "run.delivery_accepted" && e.runId === parentRunId,
  );
  const acceptedBaseCommit = acceptedDelivery && deliveryCommit !== null ? deliveryCommit : null;
  const baseCommit = acceptedBaseCommit ?? started.delivery.baseCommit;
  // 工作树过渡/证明用的 deliveryCommit：已收下时基线就是交付提交本身，证明按
  // "HEAD 停在基线"那一支走（不再是"提交的父 = 基线"）；回滚也回到它。
  const worktreeDeliveryCommit = acceptedBaseCommit === null ? deliveryCommit : null;

  // 9. Backend must support provider session reuse (capability gate, mirror
  //    RunManager.start). No runtime-name branching — the injected backendFor
  //    decides from the declared capability.
  // b158a：生效视图（lanesMergeDoc 启用时四轴按车道表合并——私有去四轴后
  // 续修的 drift 比对仍取到完整身份）。
  const requestLanesDoc = lanesMergeDoc === undefined ? loadLanesConfig() : lanesMergeDoc;
  const registry = await readRegistry(resolve(registryPath), requestLanesDoc);
  // 0045 W4d（R5 §1.3）：重键前父档案的 envelope agentId=席位名（注册表已车道键化）——
  // getAgent 的 Unknown 信号转具名拒绝（固定文案指路重派，不裸抛；mock 注册表同
  // resume 侧一致以 getAgent 为准）。
  let agent;
  try {
    agent = registry.getAgent(agentId);
  } catch (e) {
    if (String(e?.message ?? "").includes("Unknown agent")) {
      return refuse("legacy_dispatch_continuable_unsupported", {
        detail: `the parent run's envelope agentId ("${agentId}") predates the lane-keyed registry; cross-era continuation is refused — dispatch a new run instead`,
      });
    }
    throw e;
  }
  // R23-C §4 → 决定 0106：providerKey 维的漂移比对。当前侧恒为 null（provider
  // 通道退役）；父侧事实是 run.started.providerKey（R23-C 起持久化）。Legacy
  // tolerance: parents started before the field existed (undefined on the
  // recorded event) skip this dimension — same record-side-undefined-skip
  // discipline as matchedCertRecord. An explicit null matches the always-null
  // current side; a parent recorded against a pre-0106 provider wiring
  // (non-null string) must NOT be silently adopted — fresh run instead.
  if (started.backend !== agent.backend
    || !modelPolicyEqual(started.model, agent.model)
    || (started.providerKey !== undefined
      && started.providerKey !== null)) {
    return refuse("worker_configuration_changed");
  }
  // The child is rebuilt from the lineage ROOT's pinned role source — never the
  // current registry default. A different current source (seat systemPrompt
  // added/removed/repointed) is a silent hat switch on the resumed provider
  // session: refuse with the existing drift reason.
  const pinnedRoleSource = typeof rootRolePin?.systemPrompt === "string" ? rootRolePin.systemPrompt : null;
  const rebuiltRoleSource = lineageLaneRole
    ? `config/roles/${lineageLaneRole.roleId}.md`
    : (agent.systemPrompt || null);
  if (rebuiltRoleSource !== pinnedRoleSource) {
    return refuse("role_contract_drift", {
      detail: "the role source this continuation would rebuild differs from the role pinned by the lineage root; a continuation must not silently switch roles",
    });
  }
  // An explicit/alias lineage rebuilds its child through the SAME explicit
  // resolution the runner applies (--lane/--role). Prove it BEFORE any mutation:
  // a rewired lanes.json / registry (or a lane that no longer resolves to the
  // same wiring seat) is `worker_configuration_changed`, not a doomed child.
  if (lineageLaneRole) {
    const registryAgents = Object.fromEntries(
      (typeof registry.listAgents === "function" ? registry.listAgents() : []).map((a) => [a.id, a]),
    );
    const resolution = resolveDispatchTarget({
      lane: lineageLaneRole.laneId,
      role: lineageLaneRole.roleId,
      // b158a 修复一：谱系重解析用本次请求的同一份表（合并启用时即传入的
      // lanesMergeDoc；停用时沿用既有读法），不再单独读一次。
      lanesDoc: requestLanesDoc ?? EMPTY_LANES_DOC,
      registryAgents,
      roleLibrary: listRoleLibrary(),
    });
    if (resolution.kind === "error"
      || resolution.source !== "explicit"
      || resolution.agentId !== agentId
      || resolution.laneId !== lineageLaneRole.laneId
      || resolution.roleId !== lineageLaneRole.roleId) {
      return refuse("worker_configuration_changed");
    }
  }
  const backend = typeof backendFor === "function" ? backendFor(agent) : null;
  if (!backend || backend.supportsSessionReuse !== true) {
    return refuse("unsupported_backend");
  }
  // 第 165 批（TD-394）：续派子运行同样按已构造后端的能力推导 correctable——
  // 凡声明 supportsInFlightCorrection 的续派子运行都建立自己的在途纠偏通道
  // （runner 参数 --correctable + 子运行首事件事实，见下方 mutation 段）。
  const correctable = backend.supportsInFlightCorrection === true;

  // 9b. TD188 (2026-09-27): COMPLETE resumability preflight — the SAME shared
  //     reader + backend-owned availability judgment the spawn authority
  //     (RunManager.start) applies at resume time, so the two authorities can
  //     never disagree about what the parent transcript licenses. A Codex
  //     parent that only ever recorded the process placeholder identity
  //     (proc_<pid>) is refused HERE with the existing no_provider_session
  //     reason — BEFORE the lineage claim, any worktree transition, the child
  //     transcript, and the fork (the pre-fix flow forked a runner that handed
  //     proc_43244 to `kimi -r`: upstream "Session not found", zero tool
  //     execution). A parent that late-bound its runtime-native id
  //     (run.provider_session_bound) resolves to that id; a damaged/duplicated/
  //     conflicting binding fact refuses rather than falling back to the
  //     placeholder. claude-code parents (resume compiles routing.opaqueUuid,
  //     hook overridden to true) stay continuable on the legal opaque path;
  //     ACP native session.created stays valid (no hook → legacy semantics).
  //     Historical proc-only parents are deliberately NOT continuable this
  //     round; a fresh real run records the binding fact going forward.
  let priorProviderSessionId = null;
  try {
    priorProviderSessionId = resolvePriorProviderSessionIdFromEvents(parentEvents, parentRunId);
  } catch {
    return refuse("no_provider_session");
  }
  if (typeof backend.canResumeWithRecoveredSessionId === "function") {
    let hookOk = true;
    try {
      hookOk = backend.canResumeWithRecoveredSessionId(priorProviderSessionId) === true;
    } catch {
      hookOk = false;
    }
    if (!hookOk) return refuse("no_provider_session");
  }

  // 10. Credential preflight (environmental — throws, like dispatchRun).
  let finalCredentials = {};
  if (!skipCredentialCheck) {
    const readiness = await assessWorkerReadiness({
      agent,
      resolver: createEnvResolver(userEnvReader),
      names: inheritedEnvNames(agent),
    });
    if (readiness.credentialAvailability === "missing") {
      throw new CredentialMissingError(readiness.missingCredentialEnvNames);
    }
    finalCredentials = Object.fromEntries(
      Object.entries(readiness.resolvedEnv ?? {})
        .filter(([, value]) => typeof value === "string" && value.length > 0),
    );
  }

  // 11. Read-only retained-worktree proof (drift / missing) BEFORE the lineage
  //     claim — so a drifted or gone worktree refuses with no stale slot left.
  let worktreeProof;
  try {
    worktreeProof = proveContinuationWorktree(worktreePath, { baseCommit, deliveryCommit: worktreeDeliveryCommit });
  } catch {
    return refuse(existsSync(worktreePath) ? "worktree_drift" : "missing_worktree");
  }

  // 11b. M12-22: continuation cumulative-scope truth — STILL read-only, BEFORE
  //      any lineage claim / worktree transition / transcript / spawn. A child
  //      continuation re-packages the CUMULATIVE candidate from the lineage base
  //      (parent result + correction), so the child allowedPaths must cover every
  //      retained parent change. Derive the retained candidate's actual changed
  //      paths from authoritative Git/worktree facts and compare them to the
  //      child allowedPaths via the existing containment SSOT. Uncovered inherited
  //      paths => continuation_scope_incomplete, naming the bounded repo-relative
  //      facts so the Lead can explicitly approve a cumulative scope and retry.
  //      WAO never auto-expands scope, auto-restores files, retries, accepts, or
  //      infers semantic intent — a path authorized here may later be restored to
  //      base and disappear from the final delivery; final packaging stays
  //      governed by the existing containment gate (unchanged).
  const cumulativeScope = computeContinuationCumulativeScope(
    worktreePath,
    baseCommit,
    validatedDelivery.allowedPaths,
    listChangedPathsFn,
  );
  if (cumulativeScope === null) {
    // The authoritative facts could not be derived cleanly after a proven
    // worktree (Git read failure or an unprojectable path). Fail closed: do NOT
    // spawn with an unverified scope. This is an environmental/internal anomaly,
    // not a Lead-eligible condition — it propagates as the existing fixed
    // "run_continue failed" boundary (no path, prompt, or Git error leaked).
    throw new Error("continuation cumulative-scope facts could not be derived");
  }
  if (!cumulativeScope.complete) {
    return refuse("continuation_scope_incomplete", {
      inheritedChangedPaths: cumulativeScope.inheritedChangedPaths,
      inheritedChangedCount: cumulativeScope.inheritedChangedCount,
      inheritedChangedTruncated: cumulativeScope.inheritedChangedTruncated,
      uncoveredInheritedPaths: cumulativeScope.uncoveredInheritedPaths,
      uncoveredInheritedCount: cumulativeScope.uncoveredInheritedCount,
      uncoveredInheritedTruncated: cumulativeScope.uncoveredInheritedTruncated,
    });
  }

  const childRunId = generateRunId();
  if (!isValidRunId(childRunId)) return refuse("malformed_input");

  // 12. Construct every static spawn input BEFORE lineage/worktree/transcript
  //     mutation. A bad argv is a request failure, not a half-created child run.
  const _runnerPath = runnerPath ?? DEFAULT_RUNNER_PATH;
  const effectivePollInterval = pollInterval ?? DEFAULT_POLL_INTERVAL;
  const childBranch = `wao/${childRunId}`;

  // 第 165 批（TD-394）：续派子运行第一轮交代上一轮的结局——只从父转录取事实。
  // "本轮沿用上一轮保留的工作树"的判据就是下面参数里现有的 --reuse-worktree-json
  // （本函数恒带它），不另写工作树复用判定。
  const reusesParentWorktree = true;
  const continuationFact = continuationOutcomeFactLine({
    parentEvents, parentRunId, parentState, reuseWorktree: reusesParentWorktree,
  });
  const continuationPrompt = composeContinuationPrompt(prompt, continuationFact);

  const sessionReuseRouting = {
    mode: "run_lineage",
    // resolveLineageContinuationTurn derives the authoritative opaque UUID; this
    // placeholder is replaced after the claim. Static argv size is independent
    // of UUID value because every valid routing UUID has a fixed length.
    opaqueUuid: "00000000-0000-4000-8000-000000000000",
    turn: "resume",
    // §3.6/R2: resume envelopes carry the prior WAO runId (the direct parent —
    // same fixed-length runId format, so the placeholder is size-stable too).
    priorRunId: parentRunId,
  };
  const runnerArgs = [
    _runnerPath,
    agentId,
    // 提示词经标准输入交给 runner（见下方 spawn），不进命令行；argv 只带它的摘要。
    ...promptStdinArgs(continuationPrompt),
    "--run-dir", resolvedRunDir,
    "--run-id", childRunId,
    "--registry", resolve(registryPath),
    // b158a 修复一：续修的配对判定显式交给子 runner（同一份表的哈希——runner
    // 读到不同版本即 lanes_changed_since_dispatch，不用新表起跑）。
    "--lanes-merge",
    requestLanesDoc === null ? "off" : `sha256:${requestLanesDoc.sha256}`,
    "--poll-interval", String(effectivePollInterval),
    "--cwd", authorizedWorkspaceRoot,
    "--isolate",
    "--delivery-json", JSON.stringify(publicDelivery),
    "--reuse-worktree-json", JSON.stringify({ path: worktreePath, branch: childBranch }),
    "--session-reuse-json", JSON.stringify(sessionReuseRouting),
    // 决定 0114 修订：续修把根派发时冻结的同一组身份材料交给 runner 复核
    // （与 run_dispatch 的 --reuse-material-json 同一核对）。资格检查之后、
    // backend spawn 之前若角色正文或车道接线又变了，runner 以既有
    // reuse_material_mismatch 具名失败收口——不得带旧会话换新帽。
    "--reuse-material-json", JSON.stringify(lineageIdentity),
  ];
  // The child is rebuilt from the ROOT's pinned lane+role through the SAME
  // explicit resolution the runner applies (never the seat default role).
  if (lineageLaneRole) {
    runnerArgs.push("--lane", lineageLaneRole.laneId);
    runnerArgs.push("--role", lineageLaneRole.roleId);
  }
  // 决定 0131 §5：子运行继承父运行的任务类型（父转录 run.started：固化的 taskType，
  // 本批以前的生图运行只有 tags.type=image），以 --task-type 交给 runner 落进子运行的
  // run.started。父值缺席或不在闭集内（含读侧结论 "untyped"）就不传——类型只是分类
  // 标签，坏值不拦续修，也不继承。
  const inheritedTaskType = inheritableOwnerTaskType(started);
  if (inheritedTaskType !== null) {
    runnerArgs.push("--task-type", inheritedTaskType);
  }
  if (globalWaitTimeout !== undefined && globalWaitTimeout !== null) {
    runnerArgs.push("--global-wait-timeout", String(globalWaitTimeout));
  }
  if (requireCertified) runnerArgs.push("--require-certified");
  // 第 165 批（TD-394）：续派子运行同样按能力推导 correctable（见上）。
  if (correctable) runnerArgs.push("--correctable");

  // 第 165 批：谱系槽与最终前任的只读预检——不写槽、不加锁；treatParentTerminal
  // 时把要停的父运行视为马上可让位。预检之后的竞争由下面真实认领按 busy 拒绝。
  let inspectedTurn;
  try {
    inspectedTurn = await inspectLineageContinuationTurn({
      runDir: resolvedRunDir,
      parentRunId,
      rootRunId,
      workspace: authorizedWorkspaceRoot,
      agentId,
      ...lineageIdentity,
      validatePriorRunId: makeValidatePriorRunId({ runDir: resolvedRunDir, backend }),
      terminalTransitionRunId: treatParentTerminal === true ? parentRunId : null,
    });
  } catch (error) {
    if (error instanceof PriorResumedError) {
      return refuse("parent_resumed");
    }
    if (error instanceof PriorProviderSessionUnresumableError) {
      return refuse("no_provider_session");
    }
    throw error;
  }
  if (inspectedTurn.kind === "busy") {
    return refuse("busy", { activeRunId: inspectedTurn.activeRunId });
  }

  const totalArgvLen = runnerArgs.reduce((sum, arg) => sum + String(arg).length + 1, 0);
  if (totalArgvLen > ARGV_MAX_TOTAL) {
    throw new Error(`runner argv too long (${totalArgvLen} > ${ARGV_MAX_TOTAL}); reduce delivery size`);
  }

  return {
    ok: true,
    plan: {
      parentEvents,
      agentId,
      parentState,
      rootRunId,
      started,
      workspaceRoot: authorizedWorkspaceRoot,
      worktreePath,
      baseCommit,
      // 工作树过渡/回滚用的交付提交：已收下的父在这里是 null（基线就是那个交付提交）。
      deliveryCommit: worktreeDeliveryCommit,
      publicDelivery,
      requestLanesDoc,
      lineageLaneRole,
      lineageIdentity,
      backend,
      finalCredentials,
      worktreeProof,
      childRunId,
      correctable,
      continuationPrompt,
      reusesParentWorktree,
      runnerArgs,
      resolvedRunDir,
    },
  };
}

/**
 * 第 165 批（TD-394）：continueRun 的完整入口 = 共享只读预检 + 变更段。预检
 * 覆盖全部变更前检查；"先停再续"在停之前调 preflightContinue，停完再调这里
 * （预检复验 + 认领 + 转工作树 + 写子转录 + fork）。
 */
export async function continueRun(input) {
  const preflight = await preflightContinue(input);
  if (preflight.ok !== true) return preflight.refusal;
  return performContinue({ ...input, plan: preflight.plan });
}

async function performContinue({
  parentRunId,
  spawnFn,
  // 第 93 批续修 1：启动模块注入缝（测试用；缺省 launchRunner）。
  launchRunnerFn,
  promptHandoffTimeoutMs,
  execPath,
  // TD-341（第 89 批 A）：runner stderr 文件打开器注入缝。
  openRunnerStderrFn,
  prepareContinuationWorktreeFn = prepareContinuationWorktree,
  plan,
}) {
  const {
    agentId,
    rootRunId,
    started,
    workspaceRoot,
    worktreePath,
    baseCommit,
    deliveryCommit,
    publicDelivery,
    requestLanesDoc,
    lineageLaneRole,
    lineageIdentity,
    backend,
    finalCredentials,
    worktreeProof,
    childRunId,
    correctable,
    continuationPrompt,
    runnerArgs: plannedArgs,
    resolvedRunDir,
  } = plan;
  const refuse = (rejectionReason, extra = {}) => ({
    accepted: false,
    parentRunId,
    continuation: true,
    rejectionReason,
    ...extra,
  });
  const _execPath = execPath ?? process.execPath;
  const _launchRunner = launchRunnerFn ?? launchRunner;
  const _openRunnerStderrFd = openRunnerStderrFn ?? openRunnerStderrFd;
  const childBranch = `wao/${childRunId}`;
  const runnerArgs = [...plannedArgs];

  // ---- Mutation phase: lineage claim → worktree transition → transcript → fork ----

  // 13. Lineage continuation turn (turn:resume, SAME opaque uuid as the root).
  //     The per-key concurrency gate: a non-terminal lineage owner is busy, so
  //     two concurrent continuations of the same parent cannot both proceed.
  //     TD188-R1: the resume's ACTUAL prior is decided INSIDE this lock — the
  //     lineage slot's previous owner (entry.runId) when one exists, else the
  //     requested parent. validatePriorRunId runs the SAME shared reader +
  //     backend-hook judgment (and maps to the SAME no_provider_session reason)
  //     on that FINAL prior BEFORE the claim is written: a slot owner whose
  //     transcript holds no resumable provider session refuses with ZERO side
  //     effects — entry bytes untouched, no worktree transition, no child
  //     transcript, no fork. The pre-fix flow claimed the slot, transitioned
  //     the worktree, created the child transcript and forked, and only failed
  //     later at RunManager.start (which reads the slot owner, not the
  //     requested parent). The returned routing carries this same verified
  //     prior, so what start re-reads is exactly what was validated here.
  let contTurn;
  try {
    contTurn = await resolveLineageContinuationTurn({
      runDir: resolvedRunDir,
      runId: childRunId,
      parentRunId,
      rootRunId,
      workspace: workspaceRoot,
      agentId,
      ...lineageIdentity,
      validatePriorRunId: makeValidatePriorRunId({ runDir: resolvedRunDir, backend }),
    });
  } catch (error) {
    if (error instanceof PriorResumedError) {
      return refuse("parent_resumed");
    }
    if (error instanceof PriorProviderSessionUnresumableError) {
      return refuse("no_provider_session");
    }
    throw error;
  }
  if (contTurn.kind === "busy") {
    return refuse("busy", { activeRunId: contTurn.activeRunId });
  }
  runnerArgs[runnerArgs.indexOf("--session-reuse-json") + 1] = JSON.stringify(contTurn.routing);
  const claim = contTurn.claim;
  // D2-②b decide-once：continuation 子转录桶在此决定一次（identity 源=授权
  // 工作区根，与下方首事件事实同源），经 --transcript-dir 显式传 runner。
  const continueIdentity = identifyProjectFromCwd(plan.workspaceRoot, productionProjectIo());
  const continueWrite = resolveRunDirForWrite(resolvedRunDir, continueIdentity);
  runnerArgs.push("--transcript-dir", continueWrite.transcriptDir);
  // 第 165 批：转录目录参数落定后的终检——预检用的是目录长度上界，真实值仍要
  // 复核（超限时释放刚认领的槽，不留下"有槽、没子运行"）。
  {
    const finalArgvLen = runnerArgs.reduce((sum, arg) => sum + String(arg).length + 1, 0);
    if (finalArgvLen > ARGV_MAX_TOTAL) {
      await releaseLineageContinuationTurn({ runDir: resolvedRunDir, claim });
      throw new Error(`runner argv too long after transcript-dir (${finalArgvLen} > ${ARGV_MAX_TOTAL}); reduce delivery size`);
    }
  }
  const transcriptPath = transcriptPathFor(continueWrite.transcriptDir, childRunId);

  // 14. Worktree transition: re-pin the retained worktree to base on the CHILD
  //     branch, preserving the parent delivery/candidate bytes as unstaged
  //     working changes. Re-proves authoritatively (TOCTOU since step 11); a
  //     drift here refuses (the lineage slot self-heals as stale).
  try {
    prepareContinuationWorktreeFn(worktreePath, {
      parentRunId,
      childRunId,
      baseCommit,
      deliveryCommit,
    });
  } catch {
    await releaseLineageContinuationTurn({ runDir: resolvedRunDir, claim });
    return refuse("worktree_drift");
  }

  // 15. Child transcript durable facts, in order: continuation-marked
  //     background_submitted → pending → run.session_reuse (run_lineage resume).
  const transcript = new JsonlTranscript(transcriptPath, { runId: childRunId, agentId });
  try {
    await transcript.append("run.background_submitted", {
      background: true,
      cwd: workspaceRoot,
      scorecardConfigured: false,
      deliveryRequested: true,
      continuation: true,
      parentRunId,
      rootRunId,
      // 第 165 批（TD-394）：子运行自己的在途纠偏通道事实（按后端能力推导）——
      // run_correct 与本运行 resume 都从首事件读它。
      ...(correctable ? { correctable: true } : {}),
      // 终审 F1（sol）：续接子 run 的首事件同款落档桶归属事实——与
      // dispatch/runManager 同一构造器（口径不分叉）。
      project: projectFactForWrite(continueIdentity, continueWrite),
    });

    const pendingResult = await transcript.transitionState(null, "pending", STATE_CHANGE_REASON.background_spawned);
    if (!pendingResult.accepted) {
      throw new Error("continuation child runId collision");
    }

    await transcript.append("run.session_reuse", {
      mode: contTurn.routing.mode,
      turn: contTurn.routing.turn,
      rootRunId,
    });

    const runnerEnv = { ...process.env, ...finalCredentials };
    // TD-347（第 93 批）：spawn 的形状与提示词/stderr 交接收进启动模块
    // runnerLaunch（Windows 缺省经 WMI 启动桥，spawnFn 注入 / 开关 / 非 Windows
    // 走本进程直起）。TD-341 的 stderr 证据文件语义不变。
    const launch = await _launchRunner({
      execPath: _execPath,
      args: runnerArgs,
      env: runnerEnv,
      cwd: process.cwd(),
      prompt: continuationPrompt,
      stderrPath: runnerStderrPath(resolvedRunDir, childRunId),
      runId: childRunId,
      timeoutMs: promptHandoffTimeoutMs ?? PROMPT_HANDOFF_TIMEOUT_MS,
      spawnFn,
      openStderrFn: () => _openRunnerStderrFd(resolvedRunDir, childRunId),
    });
    if (launch.outcome !== "started") {
      // 结束未确认（runner_kill_unconfirmed，续修 1）：runner 可能还活着，**不回滚**
      // （不重置工作树、不删子转录、不放续修位）——下方 catch 见 reasonCode 原样
      // 放行；转录留在 pending，交给 wao runs settle 判定。抛出文字点名子运行。
      // 其余失败码抛出走下方派发前回滚——走到回滚的失败要么确定没起、要么结束
      // 已被启动模块确认（kill_unconfirmed 之外不存在"边回滚边活着"的路径）。
      // 提示词交接超时沿用既有文案；spawn 抛错保留原始错误对象（M12-7-RC-16
      // 的拒绝语义不变）。
      if (launch.reason === "runner_kill_unconfirmed") {
        const unconfirmed = new Error(
          `${runnerLaunchFailureText(launch.reason)}（child run ${childRunId}）`,
        );
        unconfirmed.reasonCode = launch.reason;
        throw unconfirmed;
      }
      if (launch.reason === "handoff_timeout" || launch.reason === "prompt_handoff_timeout") {
        throw new Error(PROMPT_HANDOFF_TIMEOUT_TEXT);
      }
      if (launch.reason === "spawn_error" && launch.detail instanceof Error) {
        throw launch.detail;
      }
      throw new Error(runnerLaunchFailureText(launch.reason));
    }
  } catch (error) {
    // 结束未确认：runner 可能还活着，回滚（重置工作树/删子转录/放续修位）会造成
    // "活 runner 在被回滚的工作树上继续干活 + Lead 再续修一次 = 第二个 runner"。
    // 原样抛出不回滚（续修 1）。
    if (error && error.reasonCode === "runner_kill_unconfirmed") {
      throw error;
    }
    await rollbackPreSpawnContinuation({
      worktreePath,
      originalBranch: worktreeProof.branch,
      childRunId,
      baseCommit,
      deliveryCommit,
      transcriptPath,
      resolvedRunDir,
      claim,
    });
    throw error;
  }

  return {
    accepted: true,
    runId: childRunId,
    agentId,
    parentRunId,
    continuation: true,
    rootRunId,
    state: "pending",
    transcriptPath,
  };
}
