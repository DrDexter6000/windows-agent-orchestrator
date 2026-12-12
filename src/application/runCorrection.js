// src/application/runCorrection.js
//
// M12-16 / 第 165 批（TD-394）: the ONE Lead-authorized in-flight correction
// entry (run_correct).
//
// Two paths, one closed-set outcome:
//   1. The run has a live in-flight correction channel (the dispatch first event
//      `run.background_submitted.correctable === true`, itself derived from the
//      backend's supportsInFlightCorrection capability). Queue exactly one
//      run.correction_requested — the durable cross-process queue the detached
//      runner reads + claims + delivers over the live provider stdin.
//   2. The run has NO in-flight channel. The Lead may ask for
//      stopThenContinue:true + observedSeq: WAO FIRST proves the continuation is
//      eligible (read-only preflight — nothing stopped yet), THEN stops the run
//      with the Lead's observed position, THEN starts the continuation child
//      through the SAME continueRun service run_continue uses. If the stop is
//      refused or unverified it stops there; if the continuation is refused
//      after the stop the receipt says so (stopped_not_continued).
//
// WAO is a deterministic transport only:
//   - "queued" proves only that the request was durably appended; "delivered"
//     proves only that the runner wrote the bytes to provider stdin. NEITHER
//     proves the model executed the turn (queued ≠ delivered ≠ executed).
//   - This service NEVER infers a correction, never judges semantics. It appends
//     a request or refuses with a closed-set reason; the stop-then-continue path
//     only executes the Lead's explicit request through existing services.
//   - It NEVER echoes the prompt/session/path/PID/provider in its result.
//
// Eligibility is decided READ-ONLY with closed-set refusals BEFORE any append:
//   malformed_input, unknown_run, workspace_mismatch, not_correctable,
//   not_ready, terminal_run, duplicate, already_delivered.
// The atomic no-duplicate / non-terminal append is delegated to the transcript
// CAS primitive (tryAppendCorrectionRequested), which re-checks both IN LOCK to
// close the terminal TOCTOU window between this service's read and the append.
//
// Architectural contract (mirrors runContinue.js / runDispatch.js):
//   - No argv parsing, no console.log, no process.exit.
//   - Does not import src/commands/*, src/mcp/*, MCP SDK, or zod.
//   - Depends on transcript.js (CAS primitives + projection), delivery.js
//     (isValidRunId), runWorkspaceOwnership.js (ownership proof), runStop.js,
//     and runContinue.js (the ONE shared read-only preflight + mutation).

import { resolve } from "node:path";

import {
  JsonlTranscript,
  readTranscript,
  findState,
  findFirstBound,
  extractCanonicalAgentId,
  TERMINAL_STATES,
  projectCorrections,
  CORRECTION_OUTCOMES,
  CORRECTION_REJECTION_REASONS,
  // TD-234 验收修（opus C5）：CAS 形状拒绝专用类型（其余异常一律意外上抛）。
  CorrectionShapeError, transcriptPathFor } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { isValidRunId } from "../delivery.js";
import { verifyRunWorkspaceOwnership } from "./runWorkspaceOwnership.js";
import { stopRun } from "./runStop.js";
import { continueRun, preflightContinue } from "./runContinue.js";

// Re-exported so the MCP schema enum derives from the ONE transcript SSOT (no
// second hand-maintained list at the boundary).
export { CORRECTION_OUTCOMES, CORRECTION_REJECTION_REASONS };

// correctionId shape (mirror of the transcript CAS bound, surfaced here so the
// MCP schema can declare the exact same alphabet + length).
export const CORRECTION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
export const CORRECTION_ID_MAX_LEN = 64;
export const CORRECTION_PROMPT_MAX_LEN = 15000;

// 第 165 批（TD-394）：先停再续的固定停止理由（决定 0069 的 justification
// reason；与 correctionId 一起构成 Lead 可读的停止事实）。
export function stopThenContinueReason(correctionId) {
  return `Lead 选择先停再续纠偏（correctionId ${correctionId}）`;
}

// 第 165 批：两个出口的 nextStep 文案（只指出出口，不附写法模板）。MCP 面
// 点名工具；CLI 面点名命令。由两个适配层共用，避免各写一份漂移。
export const CORRECT_NEXT_STEP_SITUATIONS = Object.freeze({
  not_correctable: "not_correctable",
  terminal_run: "terminal_run",
  // 第 165 批：显式请求先停再续、但只读预检在停止之前就拒绝——运行未被停。
  refused_before_stop: "refused_before_stop",
  // 第 165 批：停止服务拒绝了停止（非"运行已终态"），运行未被停。
  stop_refused: "stop_refused",
});

/**
 * 构造 run_correct 的 nextStep（仅拒绝出口需要）。
 * @param {"mcp"|"cli"} surface
 * @param {"not_correctable"|"terminal_run"|"refused_before_stop"|"stop_refused"} situation
 * @param {string|null} [detail] — refused_before_stop: 续派拒绝理由；
 *   stop_refused: stop.refusal 闭集码
 */
export function correctNextStep(surface, situation, detail = null) {
  if (situation === "terminal_run") {
    return surface === "cli"
      ? "The run is already terminal. Use wao runs continue to continue it with a correction turn."
      : "The run is already terminal. Use run_continue to continue it with a correction turn.";
  }
  if (situation === "stop_refused") {
    const refusal = typeof detail === "string" && detail.length > 0 ? detail : "unknown";
    return surface === "cli"
      ? `The stop was refused (${refusal}); see stop.refusal. The run was NOT stopped.`
      : `The stop was refused (${refusal}); see stop.refusal. The run was NOT stopped.`;
  }
  if (situation === "refused_before_stop") {
    const reason = typeof detail === "string" && detail.length > 0 ? detail : "unknown";
    if (reason === "parent_resumed") {
      return "This run was replayed after a crash, so its session ownership cannot be determined; the run was NOT stopped. Dispatch a new run instead.";
    }
    return surface === "cli"
      ? `Continuation eligibility was refused (${reason}); the run was NOT stopped. You can wait for it to settle and then use wao runs continue, or stop it yourself with wao stop.`
      : `Continuation eligibility was refused (${reason}); the run was NOT stopped. You can wait for it to reach a terminal state and then use run_continue, or stop it yourself with run_stop.`;
  }
  if (situation === "not_correctable") {
    return surface === "cli"
      ? "This lane or this run has no in-flight correction channel, so this is the way to correct it now: rerun with --stop-then-continue --observed-seq N (N = the observedSeq that wao status prints). The stop is verified and the continuation resumes the same conversation in the same worktree, so the worker's edits and context are kept; eligibility is checked before anything is stopped. Waiting for the run to end instead costs a whole round: it delivers without your correction."
      : "This lane or this run has no in-flight correction channel, so this is the way to correct it now: call again with stopThenContinue: true and observedSeq (run_status activitySummary.observedSeq). The stop is verified and the continuation resumes the same conversation in the same worktree, so the worker's edits and context are kept; eligibility is checked before anything is stopped. Waiting for the run to end instead costs a whole round: it delivers without your correction.";
  }
  return null;
}

// Map an existing correction record (from projectCorrections on the read path,
// or from the CAS primitive's in-lock duplicate return) to a Lead-facing outcome
// for an incoming request carrying `prompt`. Returns null when there is no
// existing record.
//
// A DIFFERENT non-empty prompt body for the same correctionId is ALWAYS a
// duplicate refusal (the original request stands) — whether observed on the read
// path or after losing the in-lock CAS race. It NEVER surfaces pending/delivered
// for a differing prompt body (the duplicate conflict is closed-set and
// truthful). Same prompt (idempotent retry) or a status-only record maps to the
// stored status. The comparison is over the raw strings; redaction is a no-op
// for ordinary prose (a secret in a prompt violates the worker contract), so it
// is exact for legitimate use.
function mapExistingCorrection(info, prompt) {
  if (!info) return null;
  if (typeof info.prompt === "string" && info.prompt.length > 0 && info.prompt !== prompt) {
    return { outcome: "rejected", reason: "duplicate" };
  }
  if (info.status === "delivered") return { outcome: "delivered", reason: null };
  if (info.status === "rejected" || info.status === "delivery_failed") {
    return { outcome: "rejected", reason: info.reason };
  }
  return { outcome: "pending", reason: null }; // pending | claimed
}

function refusedCorrection(base, reason, extra = {}) {
  return {
    ...base,
    outcome: "rejected",
    reason,
    ...extra,
  };
}

// The closed-set stop-refusal code for the receipt's `stop.refusal`. null = the
// stop claimed the terminal state; verification is reported separately.
export const STOP_REFUSAL_CODES = Object.freeze([
  "reason_required",
  "observation_required",
  "observation_unknown",
  "observation_stale",
  "target_changed",
  "terminal",
  "workspace_mismatch",
  "stop_route_unavailable",
  "invalid_pid",
  "not_stopped",
  "stop_unverified",
]);

function stopRefusalOf(result) {
  if (!result || typeof result !== "object") return "not_stopped";
  if (typeof result.preconditionFailed === "string"
    && STOP_REFUSAL_CODES.includes(result.preconditionFailed)) {
    return result.preconditionFailed;
  }
  if (result.authorized === false) return "workspace_mismatch";
  if (result.targetChangedUnderLock === true) return "target_changed";
  if (result.stopRouteUnavailable === true) return "stop_route_unavailable";
  if (result.invalidPid === true) return "invalid_pid";
  if (result.rejected === true) return "terminal";
  if (result.terminalAccepted !== true) return "not_stopped";
  return null;
}

/**
 * Queue one Lead-authorized in-flight correction against a RUNNING run, or run
 * the explicit stop-then-continue path, or return the closed-set outcome for the
 * request.
 *
 * @param {object} input
 * @param {string} input.runId — the running run to correct
 * @param {string} input.correctionId — Lead-supplied stable id (exactly-once key)
 * @param {string} input.prompt — Lead-authored correction prompt (bounded
 *   correction queue; unbounded for the continuation turn, same as run_continue)
 * @param {string} input.runDir — runs/ directory (host-owned)
 * @param {string} input.authorizedWorkspaceRoot — MCP workspace binding (canonical git root)
 * @param {boolean} [input.stopThenContinue=false] — 第 165 批：when the run has no
 *   in-flight channel, stop it first and continue it in one call
 * @param {number} [input.observedSeq] — required with stopThenContinue (same
 *   semantics as run_stop)
 * @param {string} [input.registryPath] — continuation target registry (threaded
 *   to the stop target resolution and the continuation service)
 * @param {object} [input.registry] — 本次请求的注册表句柄（入口合成一次；先停再续
 *   的预检、停止与续派共用同一个，绝不重建）
 * @param {Error} [input.registryError] — 入口那次读取失败的原错误（同一位置重放）
 * @param {Function} [input.userEnvReader]
 * @param {number} [input.globalWaitTimeout]
 * @param {boolean} [input.requireCertified=false]
 * @param {Function} [input.backendFor]
 * @param {Function} [input.readTranscriptFn] — injectable reader (tests)
 * @param {Function} [input.stopRunFn] — injectable stop service (tests)
 * @param {object} [input.continueOptions] — seams/extra options forwarded to the
 *   continuation service (spawnFn, launchRunnerFn, preflightContinueFn,
 *   continueRunFn, ...). NEVER carries delivery: the continuation inherits the
 *   parent's contract.
 * @returns {Promise<{runId:string, correctionId:string, outcome:string, reason:string|null,
 *   stop: object|null, childRunId:string|null, continueRejectionReason:string|null,
 *   stopThenContinue:"not_needed"|"performed"|"refused_before_stop"|null}>}
 *   outcome ∈ CORRECTION_OUTCOMES; reason ∈ CORRECTION_REJECTION_REASONS when
 *   outcome === "rejected", else null. NEVER carries prompt/session/path/PID.
 */
export async function correctRun({
  runId,
  correctionId,
  prompt,
  runDir,
  authorizedWorkspaceRoot,
  stopThenContinue = false,
  observedSeq,
  registryPath,
  registry,
  registryError,
  userEnvReader,
  globalWaitTimeout,
  requireCertified = false,
  backendFor,
  readTranscriptFn,
  stopRunFn,
  continueOptions,
} = {}) {
  const base = {
    runId: typeof runId === "string" ? runId : "",
    correctionId: typeof correctionId === "string" ? correctionId : "",
    // 第 165 批：三个新增字段不适用时为 null（闭集投影，MCP/CLI 同键）。
    stop: null,
    childRunId: null,
    continueRejectionReason: null,
    stopThenContinue: null,
  };
  const reject = (reason, extra = {}) => refusedCorrection(base, reason, extra);

  // 1. Input shape. correctable/continuable are no longer external switches; the
  //    only new input is the explicit stop-then-continue request.
  if (!isValidRunId(runId)) return reject("malformed_input");
  if (typeof correctionId !== "string" || correctionId.length === 0
    || correctionId.length > CORRECTION_ID_MAX_LEN || !CORRECTION_ID_PATTERN.test(correctionId)) {
    return reject("malformed_input");
  }
  if (typeof prompt !== "string" || prompt.length === 0
    || prompt.length > CORRECTION_PROMPT_MAX_LEN) {
    return reject("malformed_input");
  }
  if (typeof runDir !== "string" || runDir.length === 0) return reject("malformed_input");
  if (typeof authorizedWorkspaceRoot !== "string" || authorizedWorkspaceRoot.length === 0) {
    return reject("malformed_input");
  }
  if (typeof stopThenContinue !== "boolean") return reject("malformed_input");
  if (observedSeq !== undefined
    && (!Number.isInteger(observedSeq) || observedSeq < 0)) {
    return reject("malformed_input");
  }
  if (stopThenContinue === true && !Number.isInteger(observedSeq)) {
    return reject("malformed_input");
  }

  const reader = readTranscriptFn ?? readTranscript;
  // D2-②b：解析链具名错映射回既有拒绝闭集（unknown_run）——跨层找不到转录
  // 是"目标 run 不存在"，不是调用方异常；孪生冲突等损坏形态如实上抛。
  let transcriptPath;
  try {
    transcriptPath = resolveTranscriptPath(resolve(runDir), runId, { forAppend: true });
  } catch (e) {
    if (e?.code === "transcript-not-found") return reject("unknown_run");
    throw e;
  }

  // 2. Transcript must exist and carry one canonical agentId envelope.
  let events;
  try {
    events = await reader(transcriptPath);
  } catch {
    return reject("unknown_run");
  }
  if (!Array.isArray(events) || events.length === 0) return reject("unknown_run");
  const agentId = extractCanonicalAgentId(events, runId);
  if (agentId === "unknown") return reject("unknown_run");

  // 3. Workspace ownership (the run must belong to the call's authorized root).
  try {
    verifyRunWorkspaceOwnership(events, authorizedWorkspaceRoot, runId);
  } catch {
    return reject("workspace_mismatch");
  }

  // 4. Existing correctionId → return its durable status (no re-append). This is
  //    a pure read of prior durable facts, evaluated BEFORE the ready/terminal
  //    gates so a Lead can always read a prior outcome.
  const existingOutcome = mapExistingCorrection(projectCorrections(events, runId).get(correctionId), prompt);
  if (existingOutcome) return { ...base, ...existingOutcome };

  // 4b. 第 165 批（TD-394）：先停再续成功后，父转录落一条以 correctionId 为键的
  //     run.correction_continued {correctionId, childRunId}。同 id 重试必须原样回报
  //     continued 与同一个 childRunId——父此时已终态，不能再落到 terminal_run。
  const continuedFact = events.filter((e) => e && e.type === "run.correction_continued"
    && e.runId === runId && e.correctionId === correctionId).at(-1);
  if (continuedFact && typeof continuedFact.childRunId === "string"
    && continuedFact.childRunId.length > 0) {
    return {
      ...base,
      outcome: "continued",
      reason: null,
      stop: { requested: true, verified: true, refusal: null },
      childRunId: continuedFact.childRunId,
      stopThenContinue: "performed",
    };
  }

  // 5. State-based gates. A terminal run is always terminal_run (the exit is
  //    run_continue, which continues a finished delivery).
  const state = findState(events);
  if (TERMINAL_STATES.includes(state)) return reject("terminal_run");

  // 6. The in-flight channel is a STABLE dispatch fact: the run's FIRST bound
  //    run.background_submitted says correctable === true (the dispatch service
  //    derives it from backend.supportsInFlightCorrection). It is written before
  //    the runner forks, so reading it outside the append lock is TOCTOU-safe.
  //    R14 (TD-128b): FIRST bound match — the first-append-authority discipline.
  const submitted = findFirstBound(events, "run.background_submitted", runId);
  const hasInFlightChannel = submitted?.correctable === true;

  if (!hasInFlightChannel) {
    // Branch 2: no channel, no explicit fallback → refuse and point at the one
    // exit (stopThenContinue + observedSeq). No stop, no append.
    if (stopThenContinue !== true) return reject("not_correctable");
    // Branch 3: explicit stop-then-continue. The run must be live to be stopped.
    if (state !== "submitted" && state !== "running") return reject("not_ready");
    return await stopThenContinueCorrection({
      base,
      runId,
      correctionId,
      prompt,
      runDir,
      authorizedWorkspaceRoot,
      observedSeq,
      registryPath,
      registry,
      registryError,
      userEnvReader,
      globalWaitTimeout,
      requireCertified,
      backendFor,
      stopRunFn,
      continueOptions,
      // 成功续派后在父转录落 {correctionId, childRunId}（同 id 重试的幂等键）。
      recordContinued: async (childRunId) => {
        const t = new JsonlTranscript(transcriptPath, { runId, agentId });
        await t.append("run.correction_continued", { correctionId, childRunId });
      },
    });
  }

  // Branch 1: the run has a live provider phase and an in-flight channel → queue.
  //    Only a run in the LIVE-PROVIDER phase (submitted | running) may receive a
  //    NEW correction. pending (pre-spawn / during-spawn) and unknown → not_ready.
  //    The CAS primitive re-checks terminal IN LOCK below.
  if (state !== "submitted" && state !== "running") return reject("not_ready");

  // 7. Atomic append — re-validates no-duplicate + non-terminal under the
  //    cross-process lock and appends exactly one run.correction_requested.
  const transcript = new JsonlTranscript(transcriptPath, { runId, agentId });
  let res;
  try {
    res = await transcript.tryAppendCorrectionRequested({ correctionId, prompt });
  } catch (err) {
    // Defense-in-depth at the CAS boundary (invalid shape the service missed):
    // 只有 CAS 原语自带的形状类普通 Error 归 malformed_input。
    // TD-234 验收修（astra R3，2026-10-08）：锁内读失败等基础设施故障现在
    // 原样上抛（意外错误出口）——无差别 catch 会把 I/O 故障误报成
    // malformed_input（astra 实测复现）。
    // 会审验收修（opus C5 + astra P2-1，2026-10-08）：只认专用类型
    // CorrectionShapeError（CAS 形状拒绝）归 malformed_input；其余一律意外
    // 上抛——含 Node 系统错误（EACCES 等带 .code）、SyntaxError（账本损坏）、
    // 锁超时（无码 plain Error）等基础设施故障，不再按"有无 .code"推断。
    if (err instanceof CorrectionShapeError) return reject("malformed_input");
    throw err;
  }
  if (res.queued) {
    return {
      ...base,
      outcome: "queued",
      reason: null,
      // 第 165 批：有在途通道时给了 stopThenContinue 也不停——如实写 not_needed。
      ...(stopThenContinue === true ? { stopThenContinue: "not_needed" } : {}),
    };
  }
  // Lost the terminal race inside the lock (the run terminated between this
  // service's read and the append).
  if (res.reason === "terminal_run") return reject("terminal_run");
  // A concurrent appender won the correctionId between reads → re-compare its
  // prompt the SAME way as the read path (mapExistingCorrection): a different
  // prompt body is a duplicate conflict, never pending/delivered for THIS
  // differing prompt.
  if (res.reason === "duplicate") {
    const raceOutcome = mapExistingCorrection(res.existing, prompt);
    if (raceOutcome) return { ...base, ...raceOutcome };
  }
  return reject("malformed_input");
}

/**
 * 第 165 批（TD-394）分支 3：先停再续。
 *
 * 顺序刻意不可交换：
 *   1. 只读预检（与 continueRun 同一份 preflightContinue，treatParentTerminal）
 *      —— 不过就拒绝，**不停**运行，回执带续派自己的拒绝理由；
 *   2. stopRun（observedSeq 照传，固定理由）；
 *   3. 原 continueRun 完整复验并起子运行。
 * 任何一步拒绝都如实回报；已停未续的 outcome 是 stopped_not_continued。
 */
async function stopThenContinueCorrection({
  base,
  runId,
  correctionId,
  prompt,
  runDir,
  authorizedWorkspaceRoot,
  observedSeq,
  registryPath,
  registry,
  registryError,
  userEnvReader,
  globalWaitTimeout,
  requireCertified,
  backendFor,
  stopRunFn,
  recordContinued,
  continueOptions,
}) {
  const options = continueOptions && typeof continueOptions === "object" ? continueOptions : {};
  const {
    preflightContinueFn = preflightContinue,
    continueRunFn = continueRun,
    // 第 165 批：边界门回调（MCP 面=与 run_continue 同一份门；CLI 面=防向下
    // 派发门）。只在真正走先停再续时调用——不改变有在途通道时的排队语义。
    prepareCall,
    ...continueSeams
  } = options;
  let gated = { ok: true };
  if (typeof prepareCall === "function") {
    gated = await prepareCall();
    if (!gated || gated.ok !== true) {
      // 边界门拒绝：固定安全文案交给适配层原样返回（没有停止、没有续派）。
      return refusedCorrection(base, "not_correctable", {
        boundaryText: typeof gated?.text === "string" ? gated.text : null,
      });
    }
  }
  const continueWorkspaceRoot = typeof gated.workspaceCwd === "string" && gated.workspaceCwd.length > 0
    ? gated.workspaceCwd
    : authorizedWorkspaceRoot;
  // 先停再续三步（预检 → 停止 → 续派）共用同一个注册表句柄：边界门合成的那份
  // 优先（MCP 面与 run_continue 同一门），否则用调用方给的那份（CLI 面命令入口
  // 合成）。两者都不在 = 服务自身没有句柄可传，续派在它原来的读取位置重放失败。
  const chainAttempt = gated.registry !== undefined || gated.registryError !== undefined
    ? { registry: gated.registry ?? null, error: gated.registryError ?? null }
    : { registry: registry ?? null, error: registryError ?? null };
  const continueInput = {
    ...continueSeams,
    parentRunId: runId,
    // 交付省略即继承父运行已生效的合同（决定 0130）；这里的 prompt 就是本次
    // 的纠偏正文。
    prompt,
    runDir,
    registryPath,
    authorizedWorkspaceRoot: continueWorkspaceRoot,
    registry: chainAttempt.registry,
    registryError: chainAttempt.error,
    userEnvReader,
    globalWaitTimeout,
    requireCertified,
    backendFor,
  };

  // 1. Read-only eligibility preflight — nothing is stopped yet. Credential
  //    failures and other environmental errors propagate here (still no stop).
  const preflight = await preflightContinueFn({ ...continueInput, treatParentTerminal: true });
  if (preflight.ok !== true) {
    return refusedCorrection(base, "not_correctable", {
      continueRejectionReason: preflight.refusal?.rejectionReason ?? null,
      // 第 165 批：预检在停止之前拒绝——运行没有被停。回执必须说清楚，不能再让
      // nextStep 把 Lead 指向同一个 stopThenContinue 出口。
      stopThenContinue: "refused_before_stop",
    });
  }

  // 2. Stop the run with the Lead's observed position and a fixed reason. The
  //    stop service re-checks the observation window and target identity.
  const stopResult = await (stopRunFn ?? stopRun)({
    runId,
    runDir,
    authorizedWorkspaceRoot,
    registryPath,
    // 同一个句柄（停止目标解析不重读注册表）。
    registry: chainAttempt.registry,
    justification: {
      reason: stopThenContinueReason(correctionId),
      observedSeq,
    },
  });
  const stopRefusal = stopRefusalOf(stopResult);
  const stopVerified = stopResult?.stopVerified === true;
  const stopReceipt = { requested: true, verified: stopVerified, refusal: stopRefusal };

  if (stopRefusal !== null) {
    // 第 165 批：停止被拒且原因是运行已终态 → 这不是"先停再续"，是"运行早已
    // 结束"：按 terminal_run 回报，nextStep 指向 run_continue，stopThenContinue
    // 不写 performed。
    if (stopRefusal === "terminal") {
      return refusedCorrection(base, "terminal_run", {
        stop: { ...stopReceipt, verified: false, refusal: "terminal" },
        stopThenContinue: null,
      });
    }
    // 其他停止被拒：到此为止，如实回报；没有续派可谈。
    return refusedCorrection(base, "not_correctable", {
      stop: stopReceipt,
      stopThenContinue: "performed",
    });
  }
  if (!stopVerified) {
    // 已认领终态但未核实（进程可能还在）：不续派，如实回报"已停、未续"。
    return {
      ...base,
      outcome: "stopped_not_continued",
      reason: null,
      stop: { ...stopReceipt, refusal: "stop_unverified" },
      stopThenContinue: "performed",
    };
  }

  // 3. Continue through the SAME service run_continue uses (full revalidation).
  //    A refusal here means "stopped, not continued" — reported truthfully.
  let continuation;
  try {
    continuation = await continueRunFn({ ...continueInput, awaitParentCleanup: true });
  } catch {
    // 停止之后的环境失败：如实说"已停、未续"，不让回执丢失停止事实。Lead 可
    // 用 run_continue 重试（续派自己的闭集拒绝理由在继续可证明时才有值）。
    return {
      ...base,
      outcome: "stopped_not_continued",
      reason: null,
      stop: stopReceipt,
      stopThenContinue: "performed",
    };
  }
  if (continuation?.accepted !== true) {
    return {
      ...base,
      outcome: "stopped_not_continued",
      // correction 的 reason 闭集不承载 continue 的原因——续派原因只进
      // continueRejectionReason（它自己的闭集）。
      reason: null,
      stop: stopReceipt,
      continueRejectionReason: typeof continuation?.rejectionReason === "string"
        && continuation.rejectionReason.length > 0
        ? continuation.rejectionReason
        : null,
      stopThenContinue: "performed",
    };
  }
  if (typeof recordContinued === "function") {
    try {
      await recordContinued(continuation.runId);
    } catch {
      // 子运行已经起来了；重试幂等事实落盘失败不能让成功回执变成失败。
    }
  }
  return {
    ...base,
    outcome: "continued",
    reason: null,
    stop: stopReceipt,
    childRunId: continuation.runId,
    stopThenContinue: "performed",
  };
}

// STOP_REFUSAL_CODES is exported inline above for the MCP/CLI projection guards
// (the stop receipt is a closed-set projection: unknown refusal codes never reach
// the wire).
