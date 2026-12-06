// src/run/resumeCleanup.js
//
// TD-410（第 231 批）：resume 的原子认领冲突面（RESUME_CLAIM_CONFLICT_REASONS /
// ResumeClaimConflictError）与新进程放弃清理（TD-377：_abandonResumeSpawn 及其
// 证停探针）。从 src/runManager.js 原样拆出（纯搬迁，行为不变）；
// runManager.js 经 import 使用，导出面不变。

import { dirname, join, resolve } from "node:path";
import { raiseAlert } from "../alerts.js";
// resume 清理新进程时的保守本机 pid 存活探测（与 stop/settle 同一个 liveness
// SSOT；shared 层，core 下向 import 合法）。
import { isPidAlive } from "../application/ownerLiveness.js";
// 证停面静态接线——动态 import 失败会在核验前抛错、盖掉调用方的原错误；
// 两处探针模块都是 shared/backends 下向依赖，静态 import 合法。
import { verifyProcessExit } from "../application/processStopVerify.js";
import { verifyStopQuiet } from "../backends/serveStopVerify.js";

// TD-377：resume 的原子认领在被拒时的具名冲突错误。reason 是冻结闭集：
//   - observed_seq_changed：读与认领之间转录长过（别的写入者先落事件）；
//   - terminal：认领时发现已有终态（first_terminal_wins）；
//   - rerun_rejected：spawn 成功、写 run.rerun 时发现终态已被别人认领
//     （典型是 stop 照旧 pid 认领了 aborted）。
// 三者都不是"resume 失败"：调用方据此区分"没起进程"与"起了又收掉"，且都不写
// run.error（拒绝审计由 transitionState 照常落盘）。
export const RESUME_CLAIM_CONFLICT_REASONS = Object.freeze([
  "observed_seq_changed",
  "terminal",
  "rerun_rejected",
]);

export class ResumeClaimConflictError extends Error {
  /**
   * @param {"observed_seq_changed"|"terminal"|"rerun_rejected"} reason
   * @param {{runId?: string}} [detail]
   */
  constructor(reason, detail = {}) {
    if (!RESUME_CLAIM_CONFLICT_REASONS.includes(reason)) {
      throw new Error(`ResumeClaimConflictError: unknown reason ${JSON.stringify(reason)}`);
    }
    super(`resume claim conflict (${reason})`);
    this.name = "ResumeClaimConflictError";
    this.reason = reason;
    if (typeof detail.runId === "string" && detail.runId.length > 0) this.runId = detail.runId;
  }
}

// TD-377: pid of a freshly spawned resume handle — proc_<pid> placeholder id
// first (process backends), then hostPid (provider-native id + local process).
// Anything else (serve session) has no local pid: abort can be sent but exit
// cannot be verified.
function _resumeSpawnPid(newResult) {
  const sessionId = newResult?.backendSessionId;
  if (typeof sessionId === "string") {
    const match = /^proc_(\d+)$/.exec(sessionId);
    if (match) {
      const pid = Number(match[1]);
      if (Number.isInteger(pid) && pid > 0) return pid;
    }
  }
  if (Number.isInteger(newResult?.hostPid) && newResult.hostPid > 0) return newResult.hostPid;
  return null;
}

/**
 * TD-377: abort + VERIFY a freshly spawned resume process that must not stay
 * alive (rerun CAS lost, or any error between spawn and Run construction).
 *
 * The process backend's abort is fire-and-forget taskkill — it does not prove
 * exit. This cleanup therefore reuses the existing bounded stop verification
 * (`application/processStopVerify.verifyProcessExit`, the same path Run's
 * `_runCleanup` uses; serve-shaped handles use that path's same
 * `backends/serveStopVerify.verifyStopQuiet` session-silence probe) and records
 * the durable outcome with the SAME vocabulary as `_runCleanup`:
 *   - proven exited/quiet → `run.stop_verified{outcome:"verified"}`;
 *   - alive / unobservable → `run.stop_unverified{outcome:"alive"|"probe_error"}`
 *     + `raiseAlert("stop_unverified")`;
 *   - no local pid AND no session-silence probe → abort only,
 *     `run.stop_unverified{outcome:"no_local_pid"}`, never claims it is stopped.
 * Both verification probes are statically imported and their failures are
 * caught as `probe_error`, so the caller's original error is never masked.
 * `detail` names why cleanup ran (the conflict reason, or post_spawn_error);
 * `abortFailed` appears when abort itself threw (alert text then says
 * "abort attempted, failed" and names what was/wasn't verified).
 * backend.dispose() always runs last; transcript/alert failures never mask the
 * caller's original error.
 *
 * Worktrees: the read-only/ephemeral tree is deliberately NOT released here —
 * that is `wao worktree reclaim`'s job (a claim-conflict cleanup must not delete
 * evidence or a tree another writer may still reference).
 *
 * @param {{transcript: JsonlTranscript, backend: object, newResult: object|null, detail: string}} input
 */
// TD-377 续修二：清理路径上 serve 核验的总期限。verifyStopQuiet 每轮串行发
// status/session/messages 三个请求，各请求可重试且各有 30s 超时——不设总期限时
// 清理事实/告警/dispose/原冲突最坏要等十几分钟。
export const RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS = 30000;
const RESUME_CLEANUP_SERVE_PROBE_TIMED_OUT = Symbol("resume_cleanup_serve_probe_timed_out");

/**
 * Race a probe promise against a hard deadline. verifyStopQuiet 与 handle 的请求
 * 不接受取消信号/超时参数（形参只有 cwd/rounds/intervalMs），所以只能竞速：
 * 到期立即按"未核验"收口；悬空的请求会在各自的请求超时后自行结束，不再影响
 * 调用方（其拒绝被这个 race 丢掉）。
 */
async function _raceWithDeadline(promise, timeoutMs) {
  let timer = null;
  const deadline = new Promise((resolve) => {
    // 不 unref：这是清理路径自己的有界等待，必须活到竞速结束（resolved 时清掉）。
    timer = setTimeout(() => resolve(RESUME_CLEANUP_SERVE_PROBE_TIMED_OUT), timeoutMs);
  });
  try {
    return await Promise.race([promise, deadline]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function _abandonResumeSpawn({
  transcript,
  backend,
  newResult,
  detail,
  serveProbeDeadlineMs = RESUME_CLEANUP_SERVE_PROBE_DEADLINE_MS,
}) {
  const runId = transcript?.context?.runId ?? "unknown";
  const logPath = join(dirname(transcript.filePath), "ALERTS.log");
  const backendName = typeof newResult?.backend === "string" && newResult.backend.length > 0
    ? newResult.backend
    : "process";
  let abortFailed = false;
  try {
    if (typeof newResult?.abort === "function") await newResult.abort();
    else if (typeof backend?.abort === "function") await backend.abort(undefined, newResult?.backendSessionId);
  } catch {
    abortFailed = true; // abort 失败不跳过核验；事实与告警如实写"尝试失败"
  }
  const abortNote = abortFailed ? "abort attempted, failed" : "abort sent";
  const base = {
    ...(typeof newResult?.backendSessionId === "string" && newResult.backendSessionId.length > 0
      ? { backendSessionId: newResult.backendSessionId }
      : {}),
    // TD-377 续修二：新进程的本机 pid 有就带上（定位"还活着的是哪个进程"）。
    ...(Number.isInteger(newResult?.hostPid) && newResult.hostPid > 0 ? { hostPid: newResult.hostPid } : {}),
    backend: backendName,
    path: "resume_claim_cleanup",
    detail,
    ...(abortFailed ? { abortFailed: true } : {}),
  };
  const appendFact = async (type, payload) => {
    try {
      await transcript.append(type, payload);
    } catch {
      await raiseAlert("stop_unverified",
        `resume claim cleanup (run ${runId}): ${type} unrecordable`,
        { runId, logPath }).catch(() => {});
    }
  };
  try {
    const pid = _resumeSpawnPid(newResult);
    const serveProbe = pid === null && _hasServeSilenceProbe(newResult);

    // outcome 词汇与 Run._runCleanup 的证停面共用（verified / alive / probe_error），
    // 另加 no_local_pid（没有本机 pid、也没有会话静默探针）。见 transcriptEvents.js。
    let outcome = null;
    let meta = {};
    if (pid !== null) {
      let probe = null;
      try {
        probe = await verifyProcessExit({
          isAlive: typeof newResult?.isAlive === "function"
            ? () => newResult.isAlive()
            : () => isPidAlive(pid),
          rounds: 3,
          intervalMs: 1000,
        });
      } catch {
        probe = null; // 核验出错 = 未证明（绝不当作已停），且不掩盖调用方的原错误
      }
      if (probe?.quiet) outcome = "verified";
      else if (probe) outcome = "alive";
      else outcome = "probe_error";
      if (probe) meta = { roundsUsed: probe.roundsUsed };
    } else if (serveProbe) {
      meta = { method: "abort+verify" };
      let probe = null;
      try {
        // 总期限：到期按 probe_error 收口（清理事实/告警/dispose/原冲突不等满
        // 各请求的重试与超时）。悬空请求在各自超时后自行结束。
        probe = await _raceWithDeadline(
          verifyStopQuiet(newResult, newResult.serveUrl, newResult.backendSessionId, {
            cwd: newResult.cwd,
            rounds: 3,
            intervalMs: 2000,
          }),
          serveProbeDeadlineMs,
        );
        if (probe === RESUME_CLEANUP_SERVE_PROBE_TIMED_OUT) probe = null;
      } catch {
        probe = null;
      }
      if (probe?.quiet === true) outcome = "verified";
      else if (probe?.quiet === false) {
        outcome = "alive";
        if (typeof probe.metric === "string" && probe.metric.length > 0) meta.metric = probe.metric;
      } else outcome = "probe_error";
    }

    if (outcome === "verified") {
      await appendFact("run.stop_verified", { ...base, ...meta, outcome });
      return;
    }
    if (outcome === null) {
      // 服务端会话但没有静默探针：只能发 abort，不声称已停。
      await appendFact("run.stop_unverified", { ...base, outcome: "no_local_pid" });
      await raiseAlert("stop_unverified",
        `resume claim cleanup (run ${runId}): ${abortNote}; no local pid or session silence probe to verify (detail=${detail})`,
        { runId, logPath }).catch(() => {});
      return;
    }
    await appendFact("run.stop_unverified", { ...base, ...meta, outcome });
    const why = outcome === "alive"
      ? "process/session may still be running"
      : "exit/silence could not be verified";
    await raiseAlert("stop_unverified",
      `resume claim cleanup (run ${runId}): ${abortNote}; ${why} (detail=${detail}, outcome=${outcome})`,
      { runId, logPath }).catch(() => {});
  } finally {
    try { await backend?.dispose?.(); } catch { /* best-effort: never mask the cause */ }
  }
}

/**
 * TD-377 续修：serve 型 handle 的会话静默探针形状（与 Run._runCleanup 的 serve
 * 分支同一判据：handle 自带 session/messages；verifyStopQuiet 另需 sessionStatus）。
 */
function _hasServeSilenceProbe(newResult) {
  return typeof newResult?.serveUrl === "string" && newResult.serveUrl.length > 0
    && typeof newResult?.backendSessionId === "string" && newResult.backendSessionId.length > 0
    && typeof newResult?.sessionStatus === "function"
    && typeof newResult?.session === "function"
    && typeof newResult?.messages === "function";
}
