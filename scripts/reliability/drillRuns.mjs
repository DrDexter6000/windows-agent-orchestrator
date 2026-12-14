// scripts/reliability/drillRuns.mjs
//
// Plumbing shared by the two live session-reuse drills (dsh-acp/wao-reuse-drill.mjs and
// session-reuse-drill.mjs): where the live registry is, how to read the run records
// their dispatches write, and how to read a prior run's provider session id (第 308 批:
// 取证读法走生产读取函数，见 addressableProviderSession)。Run records are bucketed by
// project, so every lookup goes through src/projectBuckets.js.

import { execFileSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { listTranscriptsDeep, resolveTranscriptPath } from "../../src/projectBuckets.js";
import {
  PROVIDER_SESSION_BOUND_EVENT,
  resolvePriorProviderSessionIdFromEvents,
} from "../../src/application/sessionReuse.js";

/** The main checkout's root directory (from either a main checkout or a linked worktree). */
export function mainCheckoutRoot(repoRoot) {
  const commonDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: repoRoot, encoding: "utf8" }).trim();
  return dirname(commonDir);
}

/** The main checkout's config/agents.json. It is gitignored, so a linked worktree has none;
 * the git common dir locates the main checkout from either. */
export function mainCheckoutRegistry(repoRoot) {
  return join(mainCheckoutRoot(repoRoot), "config", "agents.json");
}

/** Path of a run's record under runDir (its project bucket, or the legacy flat file). */
export function transcriptPathOf(runDir, runId, repoRoot) {
  return resolveTranscriptPath(runDir, runId, { cwdHint: repoRoot });
}

/** Every run record under runDir, keyed by its path relative to runDir. The key keeps the
 * bucket, so a same-named record written into another bucket still counts as new. */
export function transcriptSnapshot(runDir, { io } = {}) {
  return new Set(listTranscriptsDeep(runDir, { io }).map((t) => relative(runDir, t.path)));
}

/** Keys present in `after` but not in `before`. */
export function addedSince(before, after) {
  return [...after].filter((key) => !before.has(key));
}

// 会话号取证（第 308 批）：drill 一律经生产代码同一个读取函数
// resolvePriorProviderSessionIdFromEvents 取会话号，不再自建 LAST-bound
// session.created 读法。读出占位（proc_ 前缀的进程身份）或抛错都算没有。

const PROC_PLACEHOLDER_RE = /^proc_/;

/**
 * 前任 run 的可寻址 provider 会话号（drill 取证读法）。判定 = 生产读取函数；
 * 读出占位或抛错（没有/损坏）都返回 null。来源事件如实回报（type + 字段名），
 * 供证据行按原事件形状书写。
 * @returns {{id:string, type:string, field:string}|null}
 */
export function addressableProviderSession(events, runId) {
  let id;
  try {
    id = resolvePriorProviderSessionIdFromEvents(events, runId);
  } catch {
    return null;
  }
  if (typeof id !== "string" || id.length === 0 || PROC_PLACEHOLDER_RE.test(id)) return null;
  const bound = (Array.isArray(events) ? events : []).some((e) => e?.type === PROVIDER_SESSION_BOUND_EVENT);
  return bound
    ? { id, type: PROVIDER_SESSION_BOUND_EVENT, field: "providerSessionId" }
    : { id, type: "session.created", field: "backendSessionId" };
}

/** 负对照 A 的改写：前任转录真的落进"没有可寻址会话号"——绑定事实整行移除，
 * session.created.backendSessionId 改空（两者只做其一都会读到别的失败形状）。 */
export function stripAddressableProviderSession(events, runId) {
  return (Array.isArray(events) ? events : [])
    .map((e) => {
      if (!e || e.runId !== runId) return e;
      if (e.type === PROVIDER_SESSION_BOUND_EVENT) return null;
      if (e.type === "session.created") return { ...e, backendSessionId: "" };
      return e;
    })
    .filter((e) => e !== null);
}

/** 负对照 C 的改写：只改绑定事实的 providerSessionId（spawn 占位行不动）——
 * 假 id 走生产读取函数原样送达上游，让上游自己拒绝。 */
export function retargetProviderSessionId(events, runId, providerSessionId) {
  return (Array.isArray(events) ? events : []).map((e) => (
    e && e.type === PROVIDER_SESSION_BOUND_EVENT && e.runId === runId
      ? { ...e, providerSessionId }
      : e));
}
