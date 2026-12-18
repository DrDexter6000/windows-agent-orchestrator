// src/application/sessionReuse.js
//
// M11-11C: provider-neutral expert session reuse SSOT.
//
// When the same MCP Lead session asks the same configured reusable expert
// another non-delivery question in the same bound Git workspace, WAO reuses
// the provider-native conversation (e.g. a Claude Code session) for context/
// cache, while creating a NEW WAO run/transcript for independent supervision.
//
// This module owns the provider-NEUTRAL reuse contract — no runtime-name
// branching lives here. Layering bucket: this module is core(2) via the
// CORE_MEMBERS member exception in test/isolation-infra/layering.test.js
// (TD-122) — it consumes ../transcript.js (core) and is a service, not a
// leaf. Its static consumers are all legal edges (zero upward violations):
//   - registry.js            (closed-set validation of `sessionReuse` policy)
//   - runManager.js          (capability gate + pass routing to backend.spawn)
//   - runContinue.js         (lineage turn resolution + rollback claim release)
//   - runDispatch.js         (resolve a reuse turn, thread routing to argv,
//                             busy-check before transcript/fork)
//   - backgroundRunner.js    (parse the threaded routing)
//   - continuationParentEdge.js (第 328 批：共用续修父边/谱系成员纯判定)
// claudeCode.js consumes the routing envelope indirectly via backend.spawn
// args (translate to --session-id / --resume) — not an import edge.
//
// Architectural contract:
//   - Does not import src/commands/*, src/mcp/*, the MCP SDK, or zod.
//   - Depends on node:crypto, node:fs/promises, node:path, ../transcript.js
//     (readTranscript/findState/findLatestBound — the transcript SSOT; R14 the
//     session.created read is runId-BOUND to the prior run, R15 likewise the
//     three findState prior-state projections), and
//     ../canonicalAgentId.js. The transcript is the source of truth for the
//     authoritative state of a prior matching run.
//
// Security contract (contracts 2, 5, 8):
//   - The reuse identity is (Lead session id + canonical bound workspace +
//     canonical agentId). The Lead id is SERVER-OWNED — generated/injected by
//     the MCP server, never supplied by the model, never returned via MCP.
//   - deriveOpaqueUuid turns that triple into a stable, OPAQUE UUID v4 that is
//     the only value handed to a provider (e.g. claude --session-id/--resume).
//     The raw Lead id, workspace path, and agentId never appear in the opaque
//     uuid, in MCP output, or in the bounded routing audit event.
//   - Only bounded routing facts are persisted: the routing index stores
//     {runId, updatedAt} keyed by a sha256 of the opaque uuid; the transcript
//     audit event stores only {mode, turn}. The RESUME routing envelope adds
//     the prior WAO runId (internal identifier, never a credential) so the
//     provider session id can be recovered from the transcript SSOT at runner
//     time (resolvePriorProviderSessionId) — the provider session id itself
//     never enters argv.

import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile, rename, unlink, rmdir, stat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { TERMINAL_STATES, readTranscript, findState, findLatestBound } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { ExclusiveLockTimeoutError, acquireExclusiveLock, exclusiveLockName } from "../exclusiveLock.js";
import { priorSessionCumulativeOutputTokens } from "../metrics.js";

/**
 * Closed set of AGENT-DECLARED reuse policies. Today: a single policy that
 * reuses the provider-native conversation scoped to (Lead session, bound
 * workspace, agent). Adding a policy is a deliberate contract change — values
 * outside this set are rejected by the registry normalizer.
 *
 * NOTE: run_lineage is NOT an agent-declared policy. It is a routing-only mode
 * derived from an explicit Lead `continuable` delivery (M12-7); agents never
 * declare it. It therefore lives in SESSION_ROUTING_MODES (the envelope set),
 * not here.
 */
export const SESSION_REUSE_MODES = Object.freeze(["lead_workspace"]);
export const SESSION_REUSE_TURNS = Object.freeze(["first", "resume"]);

/**
 * Closed set of modes permitted in the internal routing envelope
 * {mode, opaqueUuid, turn[, priorRunId]} that reaches a backend. This is the
 * union of the agent-declared policy (lead_workspace) and the lineage routing
 * mode (run_lineage) introduced by M12-7. Both compile to the same provider
 * flags (--session-id / --resume) via the capability gate; the mode only
 * selects the opaque-uuid keyspace.
 */
export const SESSION_ROUTING_MODES = Object.freeze(["lead_workspace", "run_lineage", "consult_lineage"]);

/** 第 300 批续修 2：终态后清理收尾窗（与会审槽的陈旧认领窗同一个 5 分钟数）。 */
export const CONTINUATION_CLEANUP_QUIET_MS = 5 * 60 * 1000;

/**
 * 第 300 批续修 2：收尾是否已完成——绑定本运行的 run.cleanup_done / run.cleanup_error，
 * 且写在终态（run.state_change.to ∈ 终态）之后。真实运行终态后 0–9 秒写 cleanup_done；
 * 停止事实可能来自运行中一次失败停止请求，不代表整会话清理做完。会审与 runContinue 共用。
 */
export function cleanupCompletedAfterTerminal(events, runId) {
  const bound = [];
  let terminalAt = -1;
  (Array.isArray(events) ? events : []).forEach((e, index) => {
    if (!e || e.runId !== runId) return;
    bound.push(index);
    if (e.type === "run.state_change" && TERMINAL_STATES.includes(e.to)) terminalAt = index;
  });
  if (terminalAt < 0) return false;
  return bound.some((index) => index > terminalAt
    && (events[index].type === "run.cleanup_done" || events[index].type === "run.cleanup_error"));
}

/**
 * 第 300 批续修 2：续接的停止/清理门（交付、只读谱系与会审共用）。运行先写终态再
 * 清理，Kimi 的清理按整个会话进行，清理中续接会连新轮一起中止。收尾已完成 = 绑定本
 * 运行的 cleanup_done / cleanup_error 写在终态之后：aborted 仍要求停止已核验，其余放行；
 * 没有且仍新 = 还在收尾 → busy；早已安静 → aborted 看停止核验（未核验才拒），其余放行。
 * @returns {"resume"|"busy"|"stop_unverified"}
 */
export function resumeCleanupGate({ state, cleanupDone, stopVerified, lastTs }, now) {
  if (cleanupDone) return state === "aborted" && stopVerified !== true ? "stop_unverified" : "resume";
  if (Number.isFinite(lastTs) && Number.isFinite(now) && now - lastTs < CONTINUATION_CLEANUP_QUIET_MS) return "busy";
  return state === "aborted" && stopVerified !== true ? "stop_unverified" : "resume";
}

// Conservative runId component validator (mirrors delivery.isValidRunId without
// importing delivery.js — keeps this module's dependency contract intact).
// Rejects path separators, shell metacharacters, leading dot/dash.
const RUN_ID_RE = /^[A-Za-z0-9_-]+$/;

// 路由槽目录名（缺省；lead_workspace 只读复用轮的克隆登记也在这里）。
export const SESSION_REUSE_STORE_DIR = ".session-reuse";

// 克隆记录里的完整提交 SHA（40/64 位小写十六进制）。与 consultLineage 的
// isConsultTargetSha 同一个形状；这里不 import 它（本模块是 provider-neutral SSOT）。
const HEAD_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// TD-310：待回收克隆记录的有界条数。换代时只追加、不覆盖；超过上限最旧的记录丢掉
//（目录保留，交给 worktree reclaim 的 leadWorkspaceClones 面直接扫目录处置）。
export const REUSE_SLOT_MAX_PENDING_CLONES = 16;

/**
 * 追加一条待回收克隆记录（纯函数：只追加、不覆盖；超过上限保留最新的 N 条）。
 * 同一代只留一条（换代不会重复写同一 epoch；防御性去重）。
 * @param {{epoch:number, head:string}[]|undefined} priors
 * @param {{epoch:number, head:string}} record
 * @returns {{epoch:number, head:string}[]}
 */
export function appendPendingCloneRecord(priors, record) {
  const base = Array.isArray(priors)
    ? priors.filter((g) => g && Number.isInteger(g.epoch) && g.epoch !== record.epoch)
    : [];
  return [...base, { epoch: record.epoch, head: record.head }].slice(-REUSE_SLOT_MAX_PENDING_CLONES);
}

const OPAQUE_SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSessionReuseMode(value) {
  return typeof value === "string" && SESSION_REUSE_MODES.includes(value);
}

/**
 * Validate the internal routing envelope before it can reach a backend.
 * Requested reuse must never silently degrade into a fresh conversation.
 *
 * The envelope is a closed, turn-conditional shape (ADR-0031 §3.6 association
 * contract, R2):
 *   - turn "first"  : exactly {mode, opaqueUuid, turn} — no prior exists.
 *   - turn "resume" : exactly {mode, opaqueUuid, turn, priorRunId} — the PRIOR
 *     WAO runId (internal identifier, not a credential; RUN_ID_RE-constrained)
 *     whose transcript holds the provider session to resume. The provider
 *     session id itself NEVER travels in the envelope/argv; it is recovered at
 *     runner time from the transcript SSOT via resolvePriorProviderSessionId.
 * mode must be a member of SESSION_ROUTING_MODES (lead_workspace policy OR
 * run_lineage continuation routing OR consult_lineage council-seat routing,
 * whose key derivation lives in consultLineage.js). Any extra/missing key, unknown mode, bad
 * turn, non-uuid, or a resume without a valid priorRunId throws the fixed-shape
 * error.
 *
 * @param {unknown} value
 * @returns {{mode:string, turn:"first"|"resume", opaqueUuid:string, priorRunId?:string}}
 */
export function validateSessionReuseRouting(value) {
  const keys = value && typeof value === "object" && !Array.isArray(value)
    ? Object.keys(value).sort()
    : [];
  const baseValid = keys.length >= 3
    && keys[0] === "mode"
    && keys[1] === "opaqueUuid"
    && SESSION_ROUTING_MODES.includes(value?.mode)
    && SESSION_REUSE_TURNS.includes(value?.turn)
    && typeof value?.opaqueUuid === "string"
    && OPAQUE_SESSION_UUID.test(value.opaqueUuid);
  // §3.6: resume carries the prior WAO runId (the association handle); first
  // forbids it. The shape stays closed per turn — never "any extra key".
  const priorValid = value?.turn === "resume"
    ? keys.length === 4
      && keys[2] === "priorRunId"
      && keys[3] === "turn"
      && typeof value.priorRunId === "string"
      && RUN_ID_RE.test(value.priorRunId)
      && !/^[.-]/.test(value.priorRunId)
    : keys.length === 3
      && keys[2] === "turn";
  if (!baseValid || !priorValid) {
    throw new Error("sessionReuse: invalid internal routing envelope");
  }
  return value;
}

// A routing entry is considered "stale" (assumed crashed) if it has not
// heartbeaten for this long. Bounds the BUSY window when a prior runner died
// without ever reaching a terminal state (e.g. host killed mid-run): the slot
// self-heals and the next turn starts a fresh provider conversation.
const STALE_MS = 5 * 60 * 1000;

// Cross-process mutual-exclusion timeout for the per-key routing lock.
const LOCK_TIMEOUT_MS = 5000;
// 命名管道独占锁的用途前缀（TD-398）。两种槽各一把：复用路由与谱系路由。
// 改这些字符串等于换一把锁：新旧服务并存时同一槽位的跨进程互斥会失效，所以不要改。
export const SESSION_REUSE_SLOT_LOCK_PURPOSE = "session-reuse-slot";
const LINEAGE_REUSE_SLOT_LOCK_PURPOSE = "lineage-reuse-slot";
// 复用槽锁只取槽键前 16 位十六进制（= 按代克隆目录名里的那一段）：派发/准备克隆用完整
// 槽键、无槽孤儿的回收只有目录名里的 16 位前缀，两者必须落在同一把锁上才能互斥。
// 这不会制造"新旧服务共用槽位却互斥失效"的缺口：Lead 会话身份是每个 MCP 服务实例一个
// 随机 UUID（src/mcp/tools/run_dispatch.js 的 resolveLeadSession 接线 randomUUID，仅测试注入固定值），不同服务实例不共用
// 槽键；同一键的不同写法（完整键 / 16 位前缀）本就该是同一把锁。
const SESSION_REUSE_SLOT_LOCK_KEY_CHARS = 16;

/**
 * 槽锁名（TD-398）：运行目录真实路径 + 槽键；用途区分复用路由与谱系路由。
 * `session-reuse-slot` 只取键的前 16 位十六进制（见上面的说明）；谱系路由仍用完整键，
 * 行为不变。
 * @param {"session-reuse-slot"|"lineage-reuse-slot"} purpose
 * @param {string} runDir
 * @param {string} keyHash
 * @returns {string} 命名管道锁名
 */
export function reuseSlotLockName(purpose, runDir, keyHash) {
  const key = purpose === SESSION_REUSE_SLOT_LOCK_PURPOSE
    ? String(keyHash).slice(0, SESSION_REUSE_SLOT_LOCK_KEY_CHARS)
    : keyHash;
  return exclusiveLockName(purpose, runDir, key);
}

/**
 * Canonicalize a workspace path to a stable string for reuse-identity hashing.
 *
 * This is a PURE transformation (no filesystem access): normalize separators,
 * collapse repeats, trim trailing slash, and fold the Windows drive-letter to
 * a single case (matching proveWorkspace's platform identity semantics). The
 * bound workspace reaching dispatchRun is already canonicalized by the host
 * authority (proveWorkspace); canonicalizing again here guarantees that two
 * turns describing the same physical workspace identically hash to the same
 * opaque uuid, and that distinct workspaces hash distinctly.
 *
 * @param {string} p
 * @returns {string}
 */
export function canonicalizeWorkspacePath(p) {
  if (typeof p !== "string" || p.length === 0) return p;
  let n = p.replace(/\\/g, "/").replace(/\/+/g, "/");
  if (n.length > 1 && n.endsWith("/")) n = n.slice(0, -1);
  // Windows drive letter (2nd char === ':') → uppercase for a stable canonical form.
  if (n.length >= 2 && n[1] === ":") {
    n = n[0].toUpperCase() + n.slice(1);
  }
  return n;
}

/**
 * Validate + canonicalize the reuse identity inputs.
 * 0045 §1.6/R4（只增不减）：可选 laneFingerprint（车道内容指纹）与 roleSha256
 * （角色正文指纹；无角色席位用显式标记 "none"，不许空串）入键材料——同车道
 * 换角色正文后新键必然 miss（"改正文必 first"验收项）；缺席=旧材料形状（调用
 * 方未升级时键连续性保持）。agentId 保留（去掉会把同四元组同角色不同接线的
 * 两席并成一个 provider 会话——R4 裁定）。
 * @returns {{leadSession:string, workspace:string, agentId:string,
 *            laneFingerprint?:string, roleSha256?:string}}
 * @throws {Error} if any input is missing/invalid (fixed safe shape — never
 *   echoes the raw Lead id or workspace path in a way that could leak).
 */
const LANE_FP_RE = /^lane:[0-9a-f]{16}$/;
const ROLE_SHA_RE = /^(?:[0-9a-f]{64}|none)$/;
// TD-310 执行树形态标记（只进键材料与 uuid 派生）：短小写 token，闭集由调用方给。
const TREE_MARKER_RE = /^[a-z][a-z0-9_]{0,63}$/;

/** Workspace + canonical agentId validation shared by both reuse keyspaces. */
function canonicalWorkspaceAndAgent({ workspace, agentId }) {
  if (typeof workspace !== "string" || workspace.length === 0) {
    throw new Error("sessionReuse: workspace (canonical bound workspace) is required");
  }
  if (!isValidCanonicalAgentId(agentId)) {
    throw new Error("sessionReuse: agentId must be a valid canonical id");
  }
  return { workspace: canonicalizeWorkspacePath(workspace), agentId };
}

function canonicalReuseInput({ leadSession, workspace, agentId, laneFingerprint, roleSha256, epoch, tree, standaloneRunId }) {
  if (typeof leadSession !== "string" || leadSession.length === 0) {
    throw new Error("sessionReuse: leadSession is required (server-owned Lead session identity)");
  }
  const c = canonicalWorkspaceAndAgent({ workspace, agentId });
  // 0052 epoch：会话代数（整数 ≥ 0；缺席=0）。只进 uuid 派生材料（epoch ≥ 1 时），
  // 绝不进路由 keyHash——路由槽是身份锚点，跨代数稳定；换代数=换 provider 会话。
  if (epoch !== undefined) {
    if (!Number.isInteger(epoch) || epoch < 0) {
      throw new Error("sessionReuse: epoch must be a non-negative integer (session generation)");
    }
  }
  const out = {
    leadSession,
    workspace: c.workspace,
    agentId: c.agentId,
  };
  if (laneFingerprint !== undefined) {
    if (typeof laneFingerprint !== "string" || !LANE_FP_RE.test(laneFingerprint)) {
      throw new Error("sessionReuse: laneFingerprint must be a lane:<16-hex> content fingerprint");
    }
    out.laneFingerprint = laneFingerprint;
  }
  if (roleSha256 !== undefined) {
    if (typeof roleSha256 !== "string" || !ROLE_SHA_RE.test(roleSha256)) {
      throw new Error("sessionReuse: roleSha256 must be 64-hex or the explicit \"none\" marker (never an empty string)");
    }
    out.roleSha256 = roleSha256;
  }
  // TD-310：执行树形态标记（只读复用轮 = 按代私有克隆）。只读与非只读派发的
  // provider 会话必须分开：同一 Lead/工作区/车道/角色先只读后非只读时，两者的
  // cwd 形态不同（克隆 vs 源工作区/链接树），拿同一个 uuid 续接会把会话带进
  // 另一个 cwd。标记只进键材料与 uuid 派生；缺席 = 本批之前逐字节相同的材料
  //（非只读复用轮不传，存量槽与 uuid 不迁移）。
  if (tree !== undefined) {
    if (typeof tree !== "string" || !TREE_MARKER_RE.test(tree)) {
      throw new Error("sessionReuse: tree marker must be a short lowercase token");
    }
    out.tree = tree;
  }
  // 第 253 批：独立会话标记——共享槽忙时的 fresh 派发不驱动槽里那条会话，也不读写它，
  // 而是按自己的 runId 派生一套独立的槽键与 uuid（并发两单 fresh 绝不撞同一 provider
  // 会话）。只进键材料与 uuid 派生；缺席 = 本批之前逐字节相同的材料。
  if (standaloneRunId !== undefined) {
    if (typeof standaloneRunId !== "string" || !RUN_ID_RE.test(standaloneRunId) || /^[.-]/.test(standaloneRunId)) {
      throw new Error("sessionReuse: standaloneRunId must be a valid run id component");
    }
    out.standaloneRunId = standaloneRunId;
  }
  if (epoch !== undefined && epoch >= 1) out.epoch = epoch;
  return out;
}

/** 键材料的可选身份组件行（在场才追加——缺席时与升级前材料逐字节一致）。 */
function identityMaterialLines(c) {
  let lines = "";
  if (c.laneFingerprint !== undefined) lines += `\nlaneFp=${c.laneFingerprint}`;
  if (c.roleSha256 !== undefined) lines += `\nroleSha=${c.roleSha256}`;
  if (c.tree !== undefined) lines += `\ntree=${c.tree}`;
  if (c.standaloneRunId !== undefined) lines += `\nstandalone=${c.standaloneRunId}`;
  if (c.epoch !== undefined) lines += `\nepoch=${c.epoch}`;
  return lines;
}

/**
 * Derive a deterministic, OPAQUE UUID v4 from the reuse identity.
 *
 * This is the value handed to the provider as `--session-id <uuid>` (first
 * turn) / `--resume <same uuid>` (later turns). It is stable across turns for
 * the same (Lead session, workspace, agent) triple and isolated across
 * triples. It does NOT reveal the raw Lead id, workspace path, or agentId.
 *
 * 0052 epoch: `epoch` (session generation, integer ≥ 0; default 0) is part of
 * the derivation material ONLY when ≥ 1 — epoch 0 / absent is byte-identical
 * to the pre-0052 uuid, so live sessions survive the upgrade unmigrated.
 * Bumping the epoch derives a NEW uuid: for backends where the uuid IS the
 * provider session id (claude-code --session-id), an abandoned (failed/
 * poisoned) conversation is thereby structurally unrecoverable.
 *
 * @param {{leadSession:string, workspace:string, agentId:string, epoch?:number, tree?:string,
 *          standaloneRunId?:string}} input
 * @returns {string} a well-formed RFC 4122 v4 UUID
 */
export function deriveOpaqueUuid({ leadSession, workspace, agentId, laneFingerprint, roleSha256, epoch, tree, standaloneRunId }) {
  const c = canonicalReuseInput({ leadSession, workspace, agentId, laneFingerprint, roleSha256, epoch, tree, standaloneRunId });
  // Delimiter-tagged material prevents cross-field collision ambiguity.
  const material = `lead=${c.leadSession}\nworkspace=${c.workspace}\nagent=${c.agentId}` + identityMaterialLines(c);
  const digest = createHash("sha256").update(material, "utf8").digest();
  // Format the first 16 bytes as an RFC 4122 v4 UUID (set version + variant).
  digest[6] = (digest[6] & 0x0f) | 0x40; // version 4
  digest[8] = (digest[8] & 0x3f) | 0x80; // variant 10
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive the routing-index key — sha256 of the opaque uuid. Used as the
 * routing-store filename so the provider session id never appears in a
 * discoverable filesystem path.
 *
 * @param {{leadSession:string, workspace:string, agentId:string, laneFingerprint?:string,
 *          roleSha256?:string, tree?:string, standaloneRunId?:string}} input
 * @returns {string} 64-char hex
 */
export function deriveReuseKeyHash({ leadSession, workspace, agentId, laneFingerprint, roleSha256, tree, standaloneRunId }) {
  // 0052：keyHash 绝不携带 epoch——epoch 属于 uuid 派生（换会话），路由槽必须
  // 跨代数稳定（否则失败弃档后槽位漂移，busy 门与代数记忆全部失效）。
  // 第 253 批：standaloneRunId 属于身份材料（独立会话有自己的槽键），透传。
  const opaque = deriveOpaqueUuid({ leadSession, workspace, agentId, laneFingerprint, roleSha256, tree, standaloneRunId });
  return createHash("sha256").update(opaque, "utf8").digest("hex");
}

/**
 * ADR-0031 §3.6 (fail-closed association): a routing entry that EXISTS but
 * cannot be parsed into the bounded {runId, updatedAt} shape is DAMAGED, not
 * absent. Reading it as absent would silently route a fresh first turn — the
 * exact silent-new-session behavior §3.6 forbids. Distinguish ENOENT (no entry
 * ever written — the sanctioned "no prior routing entry ⇒ first" bootstrap of
 * the M11-11C contract) from any other read/parse/shape failure (refuse).
 */
const ROUTING_ENTRY_DAMAGED_TEXT = "sessionReuse: routing entry for this reuse identity is damaged (present but unparseable or malformed) — refusing instead of silently starting a fresh provider conversation";

// §3.6/R3: the prior run's transcript records that a provider session EXISTS
// (a bound session.created), but the recorded id is not addressable. Refuse —
// never a silent fresh conversation, never a resume against an unusable id.
const PRIOR_SESSION_UNADDRESSABLE_TEXT = "sessionReuse: prior run has a bound session.created but no addressable provider session id (backendSessionId missing/empty/non-string) — refusing resume instead of silently starting a fresh provider conversation";

// ===== TD188 (2026-09-27): delivery provider-session binding fact =====
//
// A DELIVERY + sessionReuse run keeps its spawn-time session.created EXACTLY as
// ProcessBackend wrote it (backendSessionId "proc_<pid>") — M12-19 process-missing
// recovery requires that unique process identity (classifyProcessMissingCandidate:
// exactly one bound session.created whose backendSessionId parses as proc_<pid>).
// When the runtime advertises its native provider id on the wire (codex
// thread.started), the runner appends ONE separate
// bounded binding fact that associates the native id with that original spawn
// identity. The reader below prefers the binding fact and validates it strictly;
// a bad/duplicated/conflicting fact is DAMAGE (refuse) — it must never fall back
// to the older session.created value and mask the failure with a placeholder.
export const PROVIDER_SESSION_BOUND_EVENT = "run.provider_session_bound";

// The transport placeholder shape ProcessBackend writes at spawn time. A PURE
// WAO transport fact (a local child-process identity), never a provider-native
// session id. The same frozen shape is parsed by src/application/processRecovery.js
// (_parseProcPid) and src/backends/processBackend.js (isProcessPlaceholderSessionId)
// — keep the three in sync; the shape is frozen by the M12-19 recovery tests.
const PROCESS_PLACEHOLDER_SESSION_ID_RE = /^proc_\d+$/;

const PROVIDER_SESSION_BOUND_DAMAGED_TEXT =
  "sessionReuse: prior run has a provider session binding fact that is damaged "
  + "(duplicated, malformed, or inconsistent with the recorded session identity) "
  + "— refusing resume instead of silently starting a fresh provider conversation";

// 决定 0133：槽存储用到的文件系统操作收成一个可注入的 io（缺省 node:fs/promises）——
// 让"写临时文件 / rename"失败的清理路径可以在测试里确定性地触发。槽锁不走 io：
// 它是命名管道独占锁（TD-398），没有锁文件可注入。
const NODE_IO = Object.freeze({ readFile, mkdir, writeFile, rename, unlink, rmdir, stat, readdir });

async function readRoutingEntryFile(filePath, io = NODE_IO) {
  let raw;
  try {
    raw = await io.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  // §3.6 item 5 (audit finding A3 [高], 2026-09-21): a PRESENT-but-malformed
  // entry is damage, never "a crashed prior run". The pre-audit reader accepted
  // any non-empty runId string, and resolveReuseTurn coerced a bad updatedAt to
  // 0 — so {"runId":"bad/id"} and {"runId":"run_missing","updatedAt":"broken"}
  // both fell through to turn:first and silently started a FRESH provider
  // conversation, contradicting the §3.6 refusal contract. Both shapes are now
  // refused here (single SSOT; the injected test stores are unaffected).
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)
    || typeof parsed.runId !== "string" || parsed.runId.length === 0
    || !RUN_ID_RE.test(parsed.runId) || /^[.-]/.test(parsed.runId)) {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  // updatedAt is part of the bounded routing fact ({runId, updatedAt}); every
  // writer in this module writes a finite NON-NEGATIVE epoch-ms number, so
  // anything else is damage rather than an implied "very old" (re-check
  // finding R1 [高], 2026-09-21: a negative value used to read as long-stale).
  if (!Number.isFinite(parsed.updatedAt) || parsed.updatedAt < 0) {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  // 0052 epoch（可选第三字段）：在场必须是有限非负整数——路由槽事实的形状纪律
  // 同 runId/updatedAt（present-but-invalid = damage，绝不静默读成 0）。
  if (parsed.epoch !== undefined
    && (!Number.isInteger(parsed.epoch) || parsed.epoch < 0)) {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  // TD-310 lead_workspace 只读复用轮的克隆记录（可选第四/五字段）：
  //   clone  = 这一代最后一轮检出的完整 SHA（{head}）；
  //   priors = 换代前各代的待回收记录 [{epoch, head}]（有上限、只追加不覆盖——旧克隆
  //            的回收要拿它做身份/独有提交的证明，删成或确认不在才由 prepare 移除）。
  // 在场就必须是上面这个有界形状；坏形状 = damage（present-but-invalid 同纪律）。
  // 第 256 批：standalone = 独立槽标记（共享槽忙时 fresh 派发按自己的 runId 认领的槽）。
  // 槽键是身份哈希，从记录本身推不出它是不是独立槽——回收面要靠这个标记才敢删文件；
  // 在场必须是 true，其余（false/字符串/null）= damage，绝不静默读成共享槽。
  if (parsed.standalone !== undefined && parsed.standalone !== true) {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  if (parsed.clone !== undefined
    && (!parsed.clone || typeof parsed.clone !== "object" || Array.isArray(parsed.clone)
      || typeof parsed.clone.head !== "string" || !HEAD_SHA_RE.test(parsed.clone.head))) {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
  if (parsed.priors !== undefined) {
    if (!Array.isArray(parsed.priors) || parsed.priors.length > REUSE_SLOT_MAX_PENDING_CLONES) {
      throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
    }
    for (const gen of parsed.priors) {
      if (!gen || typeof gen !== "object" || Array.isArray(gen)
        || !Number.isInteger(gen.epoch) || gen.epoch < 0
        || typeof gen.head !== "string" || !HEAD_SHA_RE.test(gen.head)) {
        throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
      }
    }
  }
  return parsed;
}

/**
 * Default filesystem routing store: one JSON file per reuse key under
 * `<runDir>/.session-reuse/`. Each entry is a bounded routing fact:
 * `{ runId, updatedAt }`（lead_workspace 只读复用轮另带可选的 epoch 与克隆记录；
 * 共享槽忙时 fresh 派发认领的独立槽另带 `standalone: true`，见 readRoutingEntryFile）。
 * The opaque uuid / Lead id / workspace are never
 * persisted here — they are recomputed deterministically each turn.
 * 槽锁不在本目录（TD-398：按键命名的命名管道独占锁，见 withKeyLock）。
 *
 * 决定 0133 的注入写法（io / 失败清理路径）照旧：io 缺省 node:fs/promises。
 * TD-310：导出并加 deleteEntry，供 lead_workspace 只读复用轮的克隆登记 / 换代 /
 * 认领撤回（releaseReuseTurn）在同一把槽锁内读写。
 *
 * @param {string} runDir
 * @param {object} [ioOverrides]
 * @returns {{dir:string, io:object, readEntry:Function, writeEntry:Function, deleteEntry:Function}}
 */
export function createReuseStore(runDir, ioOverrides) {
  const io = { ...NODE_IO, ...(ioOverrides ?? {}) };
  const dir = join(runDir, SESSION_REUSE_STORE_DIR);
  return {
    dir,
    io,
    async readEntry(keyHash) {
      return readRoutingEntryFile(join(dir, `${keyHash}.json`), io);
    },
    async writeEntry(keyHash, entry) {
      await io.mkdir(dir, { recursive: true });
      await writeAtomicEntry(join(dir, `${keyHash}.json`), entry, io);
    },
    async deleteEntry(keyHash) {
      try {
        await io.unlink(join(dir, `${keyHash}.json`));
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    },
    /**
     * 全部槽（TD-310：只读复用克隆的回收面要靠槽文件找完整 keyHash）。
     * complete=false = 槽目录读不出（非"不存在"），或有槽读不出/损坏——此时不能据此
     * 断定某个克隆没有槽（回收面按保守处理）。
     */
    async listEntries() {
      let names;
      try {
        names = await io.readdir(dir);
      } catch (error) {
        return { entries: [], complete: error?.code === "ENOENT" };
      }
      const entries = [];
      let complete = true;
      for (const name of names) {
        const m = /^([0-9a-f]{64})\.json$/.exec(name);
        if (!m) continue;
        let entry;
        try {
          entry = await readRoutingEntryFile(join(dir, name), io);
        } catch {
          complete = false;
          continue;
        }
        if (entry === null) continue; // 读的瞬间已被删掉：等于没有
        entries.push({ keyHash: m[1], entry });
      }
      return { entries, complete };
    },
  };
}
const defaultReuseStore = (runDir) => createReuseStore(runDir);

// A routing entry's updatedAt is written as Date.now() by this module. A value
// that is further in the future than this tolerance cannot be explained by
// same-machine clock reading order — it is damage (tampered/corrupt entry), not
// "an old crashed entry".
const ROUTING_ENTRY_FUTURE_TOLERANCE_MS = 1000;

/**
 * Validate a routing entry's bounded fact ({runId, updatedAt}) at DECISION time.
 * The reader already rejects a malformed SHAPE; this rejects a nonsensical TIME
 * (non-finite, negative, or in the future beyond tolerance). Called
 * unconditionally so no branch — including the "this slot is already mine"
 * branch — can bypass it. Throws the fixed damage text.
 *
 * @param {{runId:string, updatedAt:number}} entry
 * @param {number} clock
 */
function assertRoutingEntryUsable(entry, clock) {
  const ts = entry.updatedAt;
  if (!Number.isFinite(ts) || ts < 0 || ts > clock + ROUTING_ENTRY_FUTURE_TOLERANCE_MS) {
    throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
  }
}

/**
 * §3.6 item 2 — atomic routing-entry write (audit finding A3 [中], 2026-09-21).
 * A plain whole-file writeFile is NOT atomic: an interrupted write could leave a
 * truncated entry where a good one used to be. Write a sibling temp file and
 * rename() over the target instead — rename replaces atomically on the same
 * volume (Windows: MoveFileEx + MOVEFILE_REPLACE_EXISTING), so the target always
 * holds either the previous complete entry or the new complete entry.
 */
async function writeAtomicEntry(target, entry, io = NODE_IO) {
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    await io.writeFile(tmp, JSON.stringify(entry), "utf8");
    await io.rename(tmp, target);
  } catch (error) {
    // 决定 0133：写到一半或 rename 失败，只清自己的临时文件（目标条目不动）。
    await io.unlink(tmp).catch(() => {});
    throw error;
  }
}

const LOCK_TIMEOUT_TEXT = "sessionReuse: timed out waiting for routing lock";

/**
 * 按槽键取跨进程独占锁（TD-398：命名管道，见 src/exclusiveLock.js），锁内跑 fn。
 * 锁覆盖 resolveReuseTurn 的 read-decide-write，所以同一个复用身份的两个并发派发不可能都
 * 判成 "first" 再各自 fork。持有进程活着别人进不来（等满 LOCK_TIMEOUT_MS 按既有文案报错），
 * 进程退出/被杀由系统自动释放——不再有"按 ts 年龄接管锁文件"。
 *
 * 决定 0133：失败路径不留残留——只清理【自己】建的东西。管道锁不建锁文件、也不建锁目录
 * （TD-398），所以这里只剩槽目录：进来时不存在、这次由 store.writeEntry 建出来的空槽目录，
 * 在失败、或调用方用 noWrite(result) 声明"没写任何条目"（如槽忙）时回收；rmdir 非空即失败，
 * 绝不往更上层走。
 */
async function withKeyLock(store, keyHash, fn, { runDir, purpose, noWrite } = {}) {
  const io = store.io ?? NODE_IO;
  const existedBefore = async (p) => {
    try { await io.stat(p); return true; } catch { return false; }
  };
  const slotDirExisted = typeof store.dir === "string" ? await existedBefore(store.dir) : true;
  const cleanupCreatedDirs = async () => {
    if (typeof store.dir === "string" && !slotDirExisted) await io.rmdir(store.dir).catch(() => {});
  };
  // 锁名要对运行目录做 realpath：全新的运行目录先建出来（旧实现也是取锁时把槽目录链
  // mkdir 出来的）。建不出来按基础设施失败上抛（调用方零派发）。
  await mkdir(runDir, { recursive: true });
  let release;
  try {
    release = await acquireExclusiveLock(reuseSlotLockName(purpose, runDir, keyHash), {
      timeoutMs: LOCK_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof ExclusiveLockTimeoutError) {
      // 等待预算与报错文案保持不变（isRoutingStorageFailure 按这个前缀判断）。
      throw new Error(`${LOCK_TIMEOUT_TEXT} (key ${keyHash.slice(0, 8)})`, { cause: error });
    }
    throw error;
  }
  let result;
  let failed = true;
  try {
    result = await fn();
    failed = false;
    return result;
  } finally {
    // 顺序（复核修正）：先做失败清理、再放锁。反过来的话，同键的下一个持有者可能在
    // "已放锁、还没删目录"的窗口里 mkdir 槽目录，我们随后把它删掉，对方写临时文件得
    // ENOENT。清理在锁内完成，别的持有者拿不到这把锁，也就不会撞上被删的目录。
    if (failed || (typeof noWrite === "function" && noWrite(result))) await cleanupCreatedDirs();
    await release().catch(() => {});
  }
}

/**
 * 同一把复用槽锁（TD-310）：lead_workspace 只读复用轮的克隆登记 / 换代 / 旧代回收
 * 与 resolveReuseTurn 的 read-decide-write、releaseReuseTurn 的撤回互斥。锁名与
 * 用途字符串跟 resolveReuseTurn 完全相同（同一个键 = 同一把锁），进程退出即释放。
 * 拿不到锁（超时）或锁名算不出来就 reject——调用方零派发。
 *
 * @param {string} runDir
 * @param {string} keyHash
 * @param {Function} fn 锁内回调
 * @param {{reuseStore?:object, noWrite?:Function}} [opts]
 */
export async function withReuseSlotLock(runDir, keyHash, fn, { reuseStore, noWrite } = {}) {
  const store = reuseStore ?? createReuseStore(runDir);
  return withKeyLock(store, keyHash, fn, {
    runDir, purpose: SESSION_REUSE_SLOT_LOCK_PURPOSE, ...(typeof noWrite === "function" ? { noWrite } : {}),
  });
}

/**
 * 撤回 resolveReuseTurn 刚写下的认领（TD-310：只读复用轮的克隆建不出来时派发拒绝，
 * 不能把槽留在"已被本轮认领"的状态——那会让同一身份的下一次派发在 5 分钟里看到
 * 一个不存在的 run 而判 busy）。按内容核对：只有槽当前的 runId 仍是自己才动，恢复
 * 认领前的条目（没有就删）；别人的条目一律不碰。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {{keyHash:string, runId:string, previousEntry:object|null}} input.claim
 * @param {object} [input.reuseStore]
 * @returns {Promise<boolean>} true = 槽仍是自己、已撤回
 */
export async function releaseReuseTurn({ runDir, claim, reuseStore }) {
  if (!claim || typeof claim !== "object"
    || typeof claim.keyHash !== "string" || claim.keyHash.length !== 64
    || typeof claim.runId !== "string" || claim.runId.length === 0) {
    throw new Error("sessionReuse: invalid reuse turn claim token");
  }
  const store = reuseStore ?? createReuseStore(runDir);
  return withKeyLock(store, claim.keyHash, async () => {
    const current = await store.readEntry(claim.keyHash);
    if (!current || current.runId !== claim.runId) return false;
    if (claim.previousEntry && typeof claim.previousEntry.runId === "string") {
      await store.writeEntry(claim.keyHash, claim.previousEntry);
    } else {
      await store.deleteEntry(claim.keyHash);
    }
    return true;
  }, { runDir, purpose: SESSION_REUSE_SLOT_LOCK_PURPOSE, noWrite: (released) => released === false });
}

/**
 * 槽存储失败（文件系统错误、条目损坏、等锁超时）——与编程/校验错误区分开：派发服务的
 * 自动续修只吞这一类（静默关闭），其余照常抛出。message 与原错误一致。
 */
export class LineageSlotStorageError extends Error {
  constructor(cause) {
    super(cause?.message ?? "lineage slot storage failure", { cause });
    this.name = "LineageSlotStorageError";
    if (typeof cause?.code === "string") this.code = cause.code;
  }
}

function isRoutingStorageFailure(error) {
  if (!error || typeof error !== "object") return false;
  if (typeof error.syscall === "string") return true; // Node 文件系统错误
  const message = typeof error.message === "string" ? error.message : "";
  return message === ROUTING_ENTRY_DAMAGED_TEXT || message.startsWith(LOCK_TIMEOUT_TEXT);
}

// 第 253 批内部标记（不跨本模块边界）：共享槽忙 + fresh ⇒ 改认领独立槽。
const STANDALONE_PENDING = "standalone_pending";

/**
 * Decide a reuse turn for (Lead session, workspace, agent): first / resume /
 * busy. Provider-neutral; reads only the transcript SSOT for prior state.
 *
 * Decision matrix (transcript is the source of truth; 0052 失败即弃修订):
 *   - no prior routing entry                                    ⇒ first
 *   - routing entry PRESENT but damaged (unparseable/malformed) ⇒ REFUSE (§3.6)
 *   - prior run non-terminal (in-flight)                        ⇒ busy
 *     (Contract 6 forbids concurrently driving one provider session;
 *     第 253 批: WITHOUT fresh this stays a refusal. WITH fresh the
 *     dispatch is served — see the standalone branch below)
 *   - prior run terminal === "completed" + bound session.created
 *     with a non-empty string backendSessionId                  ⇒ resume
 *     (0052: completed-ONLY. failed/aborted/timed_out/unknown
 *     terminal states NEVER resume — a poisoned conversation is
 *     abandoned, not continued)
 *   - prior run terminal !== "completed"                        ⇒ first +
 *     epoch+1 (0052 失败即弃: the routing slot is reclaimed as a fresh
 *     first turn under a NEW generation uuid, so even backends where
 *     the uuid IS the provider session id start a clean conversation)
 *   - prior run terminal + bound session.created whose
 *     backendSessionId is missing/empty/non-string             ⇒ REFUSE (§3.6)
 *   - prior run terminal (completed) but NO session.created
 *     (crashed pre-conversation)                                ⇒ first, epoch kept
 *   - prior transcript missing + entry recent                   ⇒ busy (in-flight)
 *   - prior transcript missing + entry stale                    ⇒ first +
 *     epoch+1 (0052: state unknowable = possibly poisoned — same
 *     abandon discipline as a known-bad terminal state)
 *   - fresh:true (0052 escape hatch) + terminal prior / stale    ⇒ first +
 *     epoch+1 (Lead-declared session reset); fresh with no entry  ⇒ first
 *   - fresh:true + prior run in flight (either busy cell above)  ⇒ first of an
 *     INDEPENDENT session: 第 253 批 — fresh never drives the in-flight
 *     conversation, so a busy slot is no reason to refuse it. The shared slot
 *     is NOT read for routing and NOT written: the run claims its own slot
 *     keyed by `standaloneRunId = runId` (epoch 0), so two parallel fresh
 *     dispatches get two distinct uuids and can never drive one provider
 *     session concurrently. The in-flight run's slot entry stays byte-identical
 *     and the next non-fresh dispatch still resumes it after it settles.
 *
 * On first/resume, the routing slot is CLAIMED under the lock for the new
 * `runId` (updatedAt = now, epoch preserved/bumped per the matrix above), so a
 * concurrent dispatch for the same identity observes the new run as in-flight
 * and returns busy instead of forking a second provider turn concurrently.
 * The epoch lives ONLY here and in the uuid derivation — never in the
 * transcript audit event ({mode, turn} unchanged); forensics stay
 * priorRunId-chain based.
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.runId — the prospective NEW runId for this turn
 * @param {string} input.leadSession
 * @param {string} input.workspace
 * @param {string} input.agentId
 * @param {boolean} [input.fresh=false] — 0052 escape hatch: force a fresh
 *   conversation (first + epoch+1) instead of resuming; 第 253 批: an in-flight
 *   prior no longer refuses it (independent slot + uuid, shared slot untouched).
 * @param {object} [input.reuseStore] — injectable for tests
 * @param {number} [input.now=Date.now()] — injectable clock for tests
 * @returns {Promise<{kind:"first", epoch:number, routing:{mode, opaqueUuid, turn:"first"}, claim:object}
 *   | {kind:"resume", epoch:number, routing:{mode, opaqueUuid, turn:"resume", priorRunId:string}, claim:object}
 *   | {kind:"busy", activeRunId:string}>}
 *   epoch = 本轮的会话代数（0 = 旧形状）；claim = 认领凭据（releaseReuseTurn 的撤回输入，
 *   内部标识，绝不跨 application 边界）；claim.keyHash = 本轮认领的槽键（readOnly 复用轮的
 *   按代克隆必须用同一把键，绝不重算）；claim.identity = 本轮派生 uuid 用的完整身份材料
 *   （第 253 批续修：换代重算 uuid 时沿用同一份身份，独立槽的 standaloneRunId 不会丢）。
 */
export async function resolveReuseTurn({ runDir, runId, leadSession, workspace, agentId, laneFingerprint, roleSha256, tree, fresh = false, reuseStore, now }) {
  const store = reuseStore ?? defaultReuseStore(runDir);
  // 第 253 批续修：时钟在锁内取（见下面 withKeyLock 回调的第一句）；注入的固定 `now`
  // 原样沿用，测试的确定性不受影响。
  const clockNow = () => (typeof now === "number" ? now : Date.now());
  // TD-310：tree = 执行树形态标记。只读复用轮传 lead_workspace_clone（与按代私有克隆
  // 绑定）；非只读复用轮不传 —— 键材料与 uuid 逐字节保持本批之前的样子。
  const baseIdentity = { leadSession, workspace, agentId, laneFingerprint, roleSha256 };
  if (tree !== undefined) baseIdentity.tree = tree;
  const keyHash = deriveReuseKeyHash(baseIdentity);
  const uuidFor = (epoch) => deriveOpaqueUuid(epoch >= 1 ? { ...baseIdentity, epoch } : baseIdentity);

  const decision = await withKeyLock(store, keyHash, async () => {
    // 第 253 批续修：时钟必须在拿到这把槽锁之后取。进锁前取的时间会把"等锁期间别的单刚
    // 写下的 updatedAt"看成未来时间（present-but-invalid = damage），把正常槽误判为损坏
    // 而拒绝一次本可续接/并行的派发。
    const clock = clockNow();
    const entry = await store.readEntry(keyHash);

    // Re-check-2 finding R1' [高] (2026-09-21): the temporal validation used to
    // live ONLY inside the `entry.runId !== runId` branch, so an entry whose
    // runId equals the incoming runId skipped every check (including the
    // future-timestamp refusal) and fell straight through to turn:first. Validate
    // the entry UNCONDITIONALLY, once, right after the read — no branch can skip
    // it, whether the store is the real one or an injected test double.
    if (entry) assertRoutingEntryUsable(entry, clock);
    let epoch = Number.isInteger(entry?.epoch) ? entry.epoch : 0;
    // TD-310：只读复用轮的谱系克隆记录跨轮携带。同代（epoch 不变，例如
    // completed 但没有 session.created 的"崩在会话之前"降级）保留 clone 记录与待回收
    // 列表；换代号（失败弃档 / fresh / 逾期）把旧代的 clone 头**追加**进待回收列表
    //（只追加、不覆盖，最多 REUSE_SLOT_MAX_PENDING_CLONES 条）——旧克隆的回收要拿它做
    // 归属证明，不能丢。认领撤回（releaseReuseTurn）恢复的是认领前的整条条目，所以这里
    // 只改"本轮认领写什么"。
    const previousEpoch = epoch;
    const previousClone = entry?.clone && typeof entry.clone.head === "string" ? { head: entry.clone.head } : null;
    const carryPriors = Array.isArray(entry?.priors) ? entry.priors : [];
    const entryFor = (nextEpoch) => {
      const next = { runId, updatedAt: clock };
      if (nextEpoch >= 1) next.epoch = nextEpoch;
      // TD-310（sol 新 #4）：换代只追加、不丢列表。当前代有 clone 记录时把它的头追加进
      // 待回收列表；没有 clone（认领后没建成克隆就退出、老代从没建过克隆）时，已有列表
      // **原样带过去**——不能因为当前代没记录就把整个待回收列表丢掉。同代认领同样原样携带。
      if (nextEpoch === previousEpoch) {
        if (previousClone) next.clone = previousClone;
        if (carryPriors.length > 0) next.priors = carryPriors;
      } else {
        const pending = previousClone
          ? appendPendingCloneRecord(carryPriors, { epoch: previousEpoch, head: previousClone.head })
          : carryPriors;
        if (pending.length > 0) next.priors = pending;
      }
      return next;
    };
    const claim = { keyHash, runId, previousEntry: entry ?? null, identity: baseIdentity };

    // A prior/other run claims this slot.
    if (entry && entry.runId && entry.runId !== runId) {
      const priorPath = resolveTranscriptPath(runDir, entry.runId);
      let events = [];
      let exists = true;
      try {
        events = await readTranscript(priorPath);
      } catch {
        exists = false;
        events = [];
      }

      if (exists && events.length > 0) {
        // R15 (TD-128 findState family): the prior-state projection is BOUND to
        // the prior run — the same filter discipline as runDelivery.js's
        // findState(events.filter(...)). findState is last-wins over the raw
        // array, so an append-only foreign/envelope-less tail line used to WIN
        // this gate (coder_mm adversarial probe): an in-flight prior (bound
        // session.created + running) plus a foreign run.state_change{to:
        // "completed"} tail flipped busy → resume — the same provider session
        // driven concurrently, a live Contract 6 violation; a forged running
        // tail over a terminal prior blocked dispatch instead. The state is now
        // computed ONLY from the prior run's own events; foreign lines are
        // invisible, not fatal — the gate degrades instead of failing the
        // routing closed. A FULLY pre-envelope prior transcript (zero bound
        // events) projects "pending" → busy here: a prior whose state cannot
        // be attributed is treated as in-flight and never concurrently
        // driven (envelope-era transcripts always carry bound state_changes;
        // pre-envelope priors measure ≈0 on this install, TD-129b).
        const state = findState(events.filter((e) => e && e.runId === entry.runId));
        if (state && !TERMINAL_STATES.includes(state)) {
          // Contract 6: never concurrently drive the same provider session.
          // 第 253 批：不带 fresh ⇒ 拒绝；带 fresh ⇒ 独立会话（共享槽不读不写）。
          return busyOrStandalone(fresh, entry.runId);
        }
        let poisoned = false;
        // 0052 失败即弃：resume 的唯一入场券是 prior 终态严格 === "completed"。
        // failed/aborted/timed_out（以及状态不可投影的 null）一律弃档——epoch+1
        // 换新代数 uuid，槽位覆写为 first。一次幻觉/死循环会话从此不会被原样
        // 接着用；对"uuid 即 provider 会话 id"的通道（claude-code --session-id），
        // 换 uuid = 坏会话结构性不可达。
        if (!fresh && state === "completed") {
        // Terminal. Resumable only after a valid session.created BOUND to this
        // prior run (contract 6). R14 (TD-128a): the read goes through the
        // shared findLatestBound reader — the unbound findLatest let a
        // tail-appended foreign/envelope-less session.created flip the routing
        // decision (a crashed-pre-conversation prior run read as resumable).
        // This function has NO upstream identity gate (no
        // extractCanonicalAgentId here — findState + this read are all that
        // runs), so unlike the runCorrection/runContinue lanes the binding is a
        // LIVE behavior change, not just discipline consistency.
        //
        // §3.6 association (ADR-0031, R3): the bound session.created must carry
        // an ADDRESSABLE provider session — a non-empty string backendSessionId.
        // Present-but-unusable (missing/empty/non-string) means the association
        // surface is damaged while a provider session was recorded to exist:
        // fail-closed REFUSAL, never a silent fresh conversation and never a
        // resume against an unattributable id.
        //
        // Legacy choice (explicit, R14; scope narrowed by R15): a prior whose
        // bound events project terminal but that has NO bound session.created
        // AT ALL — crashed pre-conversation, or a session.created line that is
        // itself foreign/envelope-less (R14-SR-1/SR-3 probes) — DEGRADES to the
        // existing "terminal without session.created" branch: the slot is
        // claimed as a fresh FIRST turn, never a refusal. (A FULLY pre-envelope
        // prior transcript also landed here as first before R15; R15's bound
        // state gate above now stops it earlier as busy — see the R15 note.)
        // Rationale: the safety-critical direction is never RESUMING a session
        // that cannot be attributed to the prior run; a fresh first turn
        // resumes nothing untrusted (the opaque uuid is derived from the
        // identity triple, not from the transcript). Pre-envelope prior
        // transcripts measure ≈0 on this install (TD-129b), so the practical
        // cost of the lost resume is nil. This is a degrade, not fail-closed,
        // because the dispatch decision it feeds is turn selection — blocking
        // the Lead's dispatch over unattributable history would be
        // disproportionate. (An EXISTING-but-unusable session.created does NOT
        // land here — that is the §3.6 refusal above, not this degrade.)
          const priorSession = findLatestBound(events, "session.created", entry.runId);
          if (priorSession) {
            const priorBackendSessionId = priorSession.backendSessionId;
            if (typeof priorBackendSessionId !== "string" || priorBackendSessionId.length === 0) {
              throw new Error(PRIOR_SESSION_UNADDRESSABLE_TEXT);
            }
            await store.writeEntry(keyHash, entryFor(epoch));
            // §3.6/R2: the resume envelope carries the PRIOR WAO runId — the
            // association handle. The provider session id itself is recovered at
            // runner time from the prior transcript (resolvePriorProviderSessionId),
            // never from the envelope/argv.
            return {
              kind: "resume",
              epoch,
              routing: { mode: "lead_workspace", opaqueUuid: uuidFor(epoch), turn: "resume", priorRunId: entry.runId },
              claim,
            };
          }
          // Terminal(completed) without session.created — crashed before the
          // backend conversation started. No provider session exists to resume
          // → fall through to claim the slot as a fresh first turn (epoch kept:
          // nothing was ever said to the provider under this generation).
        } else if (state !== "completed") {
          // 失败/中止/超时/不可投影 —— 弃档换新代数。
          epoch += 1;
          poisoned = true;
        }
        // fresh 且未被上面弃档逻辑换代（如 fresh×completed）→ 逃生口统一点换代；
        // fresh×非完成已换代，不重复 +1（代数只需单调，不跳号）。
        if (fresh && !poisoned) epoch += 1;
      } else {
        // Transcript missing. Recent entry → assume in-flight (busy); stale →
        // assume crashed (first), reusing the slot.
        //
        // Re-check finding R1 [高] (2026-09-21): a NEGATIVE age (the entry's
        // updatedAt is in the future) is not "an old crashed entry" — it is a
        // nonsensical/clock-skewed/tampered timestamp. Falling through to
        // turn:first there silently abandoned a possibly-live association, the
        // same class of defect as the shapes fixed in TD-175. It is damage.
        const age = clock - entry.updatedAt;
        if (!Number.isFinite(age) || age < 0) {
          throw new Error(ROUTING_ENTRY_DAMAGED_TEXT);
        }
        if (age < STALE_MS) {
          // 第 253 批：同上——不带 fresh 才拒。
          return busyOrStandalone(fresh, entry.runId);
        }
        // stale + missing → first (0052: 状态不可知 = 可能已中毒，换代数).
        epoch += 1;
      }
    } else if (fresh && entry) {
      // fresh 且槽位已属本 runId（重试同 id）或无前任差异面：统一点换代数，
      // 确保逃生口在任何"存在 entry"形态下都真正换到新会话。
      epoch += 1;
    }

    // Claim the slot for this new first turn.
    await store.writeEntry(keyHash, entryFor(epoch));
    return { kind: "first", epoch, routing: { mode: "lead_workspace", opaqueUuid: uuidFor(epoch), turn: "first" }, claim };
  }, {
    runDir,
    purpose: SESSION_REUSE_SLOT_LOCK_PURPOSE,
    // 共享槽忙 + fresh 的决定不写共享槽：这次锁内什么都没写，槽目录若是本次建的空目录就回收。
    noWrite: (decision) => decision?.kind === STANDALONE_PENDING,
  });
  if (decision?.kind === STANDALONE_PENDING) {
    return claimStandaloneTurn({ store, runDir, baseIdentity, runId, clockNow });
  }
  return decision;
}

/** 共享槽忙时的两种结局：不带 fresh 照旧 busy；带 fresh 改认领独立槽（内部标记）。 */
function busyOrStandalone(fresh, activeRunId) {
  return fresh ? { kind: STANDALONE_PENDING } : { kind: "busy", activeRunId };
}

/**
 * 第 253 批：认领这一单**自己的**复用槽（键带 `standaloneRunId = runId`）并给出首轮路由。
 *
 * 为什么不是"复用共享槽 + 换代数"：那会覆写正在跑那单的记录（下一单就续不上它了）。独立
 * 槽按 runId 派生，所以两单并行的 fresh 各有各的槽、克隆与 uuid——绝不会拿同一个 provider
 * 会话 id 并发驱动。共享槽从头到尾不读不写；那一单收口后，下一次不带 fresh 的派发照旧按
 * 共享槽续接它。槽键从不被第二次派生（runId 唯一），所以这条记录之后只服务于它派生出的
 * 按代克隆与这个槽文件自己的回收面（worktree reclaim 的 leadWorkspaceClones / standaloneSlots；
 * 第 256 批：条目带 `standalone: true` 就是回收面敢删它的唯一证据）。
 *
 * @param {{clockNow:() => number}} input clockNow — 时钟在锁内取（第 253 批续修，同
 *   resolveReuseTurn：锁前取的时间会把等锁期间写入的 updatedAt 看成未来）。
 * @returns {Promise<{kind:"first", epoch:number, routing:{mode, opaqueUuid, turn:"first"}, claim:object}>}
 */
async function claimStandaloneTurn({ store, runDir, baseIdentity, runId, clockNow }) {
  const identity = { ...baseIdentity, standaloneRunId: runId };
  const keyHash = deriveReuseKeyHash(identity);
  return withKeyLock(store, keyHash, async () => {
    const clock = clockNow();
    const entry = await store.readEntry(keyHash);
    if (entry) assertRoutingEntryUsable(entry, clock);
    // 键里有 runId，别人不可能合法地占着它；真出现就按 busy 拒绝（绝不并发驱动）。
    if (entry && entry.runId !== runId) return { kind: "busy", activeRunId: entry.runId };
    const epoch = Number.isInteger(entry?.epoch) ? entry.epoch : 0;
    const next = { runId, updatedAt: clock };
    if (epoch >= 1) next.epoch = epoch;
    // 第 256 批：独立槽在条目里留标记——槽键是身份哈希，回收面只凭它区分独立槽与共享槽
    //（没有标记的一律当共享槽，绝不删）。
    next.standalone = true;
    // 同一 runId 的重试/接管：克隆记录与待回收列表原样带过去（不再二次判定，槽是我的）。
    if (entry?.clone) next.clone = entry.clone;
    if (Array.isArray(entry?.priors) && entry.priors.length > 0) next.priors = entry.priors;
    await store.writeEntry(keyHash, next);
    return {
      kind: "first",
      epoch,
      routing: {
        mode: "lead_workspace",
        opaqueUuid: deriveOpaqueUuid(epoch >= 1 ? { ...identity, epoch } : identity),
        turn: "first",
      },
      claim: { keyHash, runId, previousEntry: entry ?? null, identity },
    };
  }, { runDir, purpose: SESSION_REUSE_SLOT_LOCK_PURPOSE });
}

/**
 * TD188 (2026-09-27): PURE event-level prior-session reader — the shared
 * judgment behind resolvePriorProviderSessionId (spawn authority) and
 * continueRun's pre-mutation resumability preflight (both consume the SAME
 * reader, so the two authorities can never disagree about what the prior
 * transcript licenses).
 *
 * Decision order:
 *   1. ANY `run.provider_session_bound`-typed line present → the fact family is
 *      validated FIRST (envelope/uniqueness/structure); a bad fact NEVER
 *      degrades to the legacy lane:
 *        - every such line must be strictly BOUND to priorRunId (envelope runId
 *          equality — a foreign or envelope-less binding line is DAMAGE: there
 *          is no pre-envelope producer of this event type, so an unattributable
 *          instance in this file cannot be innocent);
 *        - exactly ONE such line (duplicates — identical or conflicting — are
 *          DAMAGE);
 *        - its providerSessionId is a non-empty string, NOT the placeholder
 *          process shape (proc_<pid>), and NOT equal to the original spawn
 *          identity;
 *        - the original spawn identity is STRICTLY UNIQUE: exactly ONE bound
 *          session.created, whose non-empty-string {backend, backendSessionId}
 *          both match the binding fact (undefined === undefined does not pass).
 *      A fact that fails ANY of these refuses with the fixed damaged text; the
 *      reader NEVER falls back to the older session.created value in that case
 *      (the fallback would hand a proc_<pid> placeholder to the provider — the
 *      exact TD-188 production incident, now masked as "success").
 *   2. NO binding-typed line at all → the EXISTING §3.6 read, byte-compatible:
 *      the LAST-bound session.created.backendSessionId (claude-code's legal
 *      opaque lane records a proc identity there and resumes via
 *      routing.opaqueUuid; ACP records a native id there directly — both keep
 *      working). Whether that legacy value is USABLE for resume is the
 *      backend-owned availability judgment (canResumeWithRecoveredSessionId on
 *      the backend instance), never a global prefix rule in this provider-
 *      neutral module.
 *
 * @param {object[]} events — the prior run's transcript events (raw read)
 * @param {string} priorRunId
 * @returns {string} the addressable provider session id
 * @throws {Error} fixed-text refusal on every failure mode (§3.6 item 5)
 */
export function resolvePriorProviderSessionIdFromEvents(events, priorRunId) {
  if (!Array.isArray(events)) throw new Error(PRIOR_SESSION_UNADDRESSABLE_TEXT);
  // TD188-R3: inspect the binding-TYPED facts FIRST, before any runId filter.
  // A run.provider_session_bound line that is not strictly bound to priorRunId
  // (foreign envelope or envelope-less) is DAMAGE in this file, not "absent":
  // reading it as absent would fall back to the legacy session.created value
  // and mask the corruption — the file's own run can never have written that
  // line (the event type exists only since TD188 and only via the
  // envelope-stamping transcript append, so there is no legacy/pre-envelope
  // producer whose tolerance should apply). Foreign lines of OTHER types keep
  // their established lane discipline (invisible, not fatal).
  const bindingTyped = events.filter((e) => e && e.type === PROVIDER_SESSION_BOUND_EVENT);
  if (bindingTyped.length === 0) {
    // Legacy lane (unchanged §3.6 read): LAST-bound session.created.
    const created = findLatestBound(events, "session.created", priorRunId);
    const sessionId = created?.backendSessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      throw new Error(PRIOR_SESSION_UNADDRESSABLE_TEXT);
    }
    return sessionId;
  }
  if (bindingTyped.some((e) => e.runId !== priorRunId) || bindingTyped.length > 1) {
    throw new Error(PROVIDER_SESSION_BOUND_DAMAGED_TEXT);
  }
  const binding = bindingTyped[0];
  const nativeId = binding.providerSessionId;
  if (typeof nativeId !== "string" || nativeId.length === 0
    || nativeId === binding.backendSessionId
    || PROCESS_PLACEHOLDER_SESSION_ID_RE.test(nativeId)) {
    throw new Error(PROVIDER_SESSION_BOUND_DAMAGED_TEXT);
  }
  // TD188-R2: the ORIGINAL spawn identity must be STRICTLY UNIQUE — a second
  // bound session.created makes "the identity this fact was recorded against"
  // ambiguous, and a LAST-bound read could let a tail-appended duplicate vouch
  // for the binding. Both sides must also carry a NON-EMPTY STRING backend that
  // matches (undefined === undefined no longer passes).
  const boundCreated = events.filter(
    (e) => e && e.type === "session.created" && e.runId === priorRunId,
  );
  if (boundCreated.length !== 1) throw new Error(PROVIDER_SESSION_BOUND_DAMAGED_TEXT);
  const created = boundCreated[0];
  if (typeof binding.backend !== "string" || binding.backend.length === 0
    || typeof created.backend !== "string" || created.backend.length === 0
    || created.backend !== binding.backend
    || typeof created.backendSessionId !== "string" || created.backendSessionId.length === 0
    || created.backendSessionId !== binding.backendSessionId) {
    throw new Error(PROVIDER_SESSION_BOUND_DAMAGED_TEXT);
  }
  return nativeId;
}

/**
 * 第 163 批：把 resolvePriorProviderSessionIdFromEvents 的三种结局分开报，供会审谱系
 * 区分"明确没有绑定"（开新会话）与"绑定损坏/冲突"（不确定，不自动重发）：
 *   {kind:"bound", id, placeholder} —— 读到会话 id；placeholder=true 表示它只是进程
 *                          占位（proc_<pid>），能否拿它续接由 backend 钩子判定
 *   {kind:"absent"}      —— 明确缺失（无绑定 session.created / id 空 / 非字符串）
 *   {kind:"damaged"}     —— 绑定事实损坏、重复、与原 spawn 身份冲突；只有旧式
 *                          session.created 时，两个以上互不相同的非占位 id 也算冲突
 *                          （不按"最后一条"取值）
 * 只读，不抛错。
 */
export function classifyProviderSessionBinding(events, runId) {
  try {
    if (Array.isArray(events) && !events.some((e) => e && e.type === PROVIDER_SESSION_BOUND_EVENT)) {
      const ids = new Set(events
        .filter((e) => e && e.type === "session.created" && e.runId === runId
          && typeof e.backendSessionId === "string" && e.backendSessionId.length > 0
          && !PROCESS_PLACEHOLDER_SESSION_ID_RE.test(e.backendSessionId))
        .map((e) => e.backendSessionId));
      if (ids.size > 1) return { kind: "damaged" };
    }
    const id = resolvePriorProviderSessionIdFromEvents(events, runId);
    return { kind: "bound", id, placeholder: PROCESS_PLACEHOLDER_SESSION_ID_RE.test(id) };
  } catch (error) {
    return { kind: error?.message === PROVIDER_SESSION_BOUND_DAMAGED_TEXT ? "damaged" : "absent" };
  }
}

/**
 * Recover the PRIOR run's provider session id from the transcript SSOT at
 * runner time (ADR-0031 §3.6 association, R2). The resume envelope carries only
 * the prior WAO runId; this bound reader turns that handle back into the
 * addressable provider session id (TD188: the run.provider_session_bound fact
 * when present and valid, else the LAST-bound session.created.backendSessionId
 * — the same lane discipline resolveReuseTurn's decision read uses). Called by
 * the spawn authority (RunManager.start) BEFORE transcript/worktree/spawn, and
 * the resolved id crosses to the backend in the in-process task object — it
 * never travels in argv.
 *
 * Fail-closed on EVERY failure mode (§3.6 item 5): prior transcript missing or
 * unparseable, no session.created bound to the prior run, a backendSessionId
 * that is missing/empty/non-string, or a damaged binding fact — each refuses
 * with a fixed text; none silently starts a fresh conversation. (Whether an
 * upstream `session/resume` then rejects the recovered id is the backend's
 * fail-closed lane — never fall back to session/new.)
 *
 * @param {object} input
 * @param {string} input.runDir — transcript directory (spawn authority's runDir)
 * @param {string} input.priorRunId — the resume envelope's prior WAO runId
 * @returns {Promise<string>} the addressable provider session id
 */
export async function resolvePriorProviderSessionId({ runDir, priorRunId }) {
  if (typeof runDir !== "string" || runDir.length === 0
    || typeof priorRunId !== "string"
    || !RUN_ID_RE.test(priorRunId) || /^[.-]/.test(priorRunId)) {
    throw new Error(PRIOR_SESSION_UNADDRESSABLE_TEXT);
  }
  let events;
  try {
    events = await readTranscript(resolveTranscriptPath(runDir, priorRunId));
  } catch {
    throw new Error("sessionReuse: prior transcript for resume is missing or unparseable — refusing instead of silently starting a fresh provider conversation");
  }
  return resolvePriorProviderSessionIdFromEvents(events, priorRunId);
}

/** 第 312 批：resume 轮一次读回 provider session id 与会话累计 output 基线（同一份前轮转录）。 */
export async function resolvePriorResumeFacts({ runDir, priorRunId }) {
  if (typeof runDir !== "string" || runDir.length === 0
    || typeof priorRunId !== "string"
    || !RUN_ID_RE.test(priorRunId) || /^[.-]/.test(priorRunId)) {
    throw new Error(PRIOR_SESSION_UNADDRESSABLE_TEXT);
  }
  let events;
  try {
    events = await readTranscript(resolveTranscriptPath(runDir, priorRunId));
  } catch {
    throw new Error("sessionReuse: prior transcript for resume is missing or unparseable — refusing instead of silently starting a fresh provider conversation");
  }
  const providerSessionId = resolvePriorProviderSessionIdFromEvents(events, priorRunId);
  return {
    providerSessionId,
    priorOutputTokens: priorSessionCumulativeOutputTokens({
      priorEvents: events,
      priorRunId,
      providerSessionId,
    }),
  };
}

// ===== M12-7: lineage-scoped provider session reuse =====
//
// A Lead-authorized correction continuation reuses the provider-native
// conversation scoped to ONE explicit run lineage (root runId), never to all
// coder work in a project. The opaque provider UUID and the routing key are
// derived from the lineage's OWN pinned facts: canonical workspace + canonical
// agentId + rootRunId + the lane content fingerprint and role-contract sha256
// fixed when the root was dispatched. No Lead session is part of the material,
// so a host restart re-derives the SAME provider conversation. Stable across
// the whole lineage (first turn + every continuation), isolated across
// lineages. The same per-key lock/busy discipline as lead_workspace is reused,
// keyed by a sha256 of the lineage opaque uuid.

/**
 * Validate + canonicalize the lineage reuse identity inputs. The two identity
 * components are REQUIRED here (unlike lead_workspace, a lineage always pins
 * them at root dispatch): laneFingerprint from the root's recorded lane axes
 * and roleSha256 from the root's rolePin ("none" when the root had no role).
 * @returns {{workspace:string, agentId:string, rootRunId:string,
 *            laneFingerprint:string, roleSha256:string}}
 * @throws {Error} on any missing/invalid input (fixed safe shape).
 */
function canonicalLineageReuseInput({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 }) {
  if (typeof rootRunId !== "string" || !RUN_ID_RE.test(rootRunId) || /^[.-]/.test(rootRunId)) {
    throw new Error("sessionReuse: rootRunId must be a valid run id component");
  }
  if (typeof laneFingerprint !== "string" || !LANE_FP_RE.test(laneFingerprint)) {
    throw new Error("sessionReuse: lineage laneFingerprint must be a lane:<16-hex> content fingerprint");
  }
  if (typeof roleSha256 !== "string" || !ROLE_SHA_RE.test(roleSha256)) {
    throw new Error("sessionReuse: lineage roleSha256 must be 64-hex or the explicit \"none\" marker (never an empty string)");
  }
  const c = canonicalWorkspaceAndAgent({ workspace, agentId });
  return { workspace: c.workspace, agentId: c.agentId, rootRunId, laneFingerprint, roleSha256 };
}

/**
 * Derive a deterministic, OPAQUE UUID v4 for a run lineage.
 *
 * Same inputs across the lineage → same uuid → the provider conversation is
 * resumed (`--resume <uuid>`). Distinct root runId → distinct uuid → isolated
 * conversation. The `mode=run_lineage` tag guarantees the keyspace never
 * collides with a lead_workspace uuid. The material carries ONLY the lineage's
 * own pinned facts — no Lead session — so a host restart re-derives the same
 * provider conversation.
 *
 * @param {{workspace:string, agentId:string, rootRunId:string,
 *          laneFingerprint:string, roleSha256:string}} input
 * @returns {string} a well-formed RFC 4122 v4 UUID
 */
export function deriveLineageOpaqueUuid(input) {
  const c = canonicalLineageReuseInput(input);
  const material = `mode=run_lineage\nworkspace=${c.workspace}\nagent=${c.agentId}\nroot=${c.rootRunId}` + identityMaterialLines(c);
  const digest = createHash("sha256").update(material, "utf8").digest();
  digest[6] = (digest[6] & 0x0f) | 0x40; // version 4
  digest[8] = (digest[8] & 0x3f) | 0x80; // variant 10
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Derive the lineage routing-index key — sha256 of the lineage opaque uuid.
 * Used as the lineage-store filename so the provider session id never appears
 * in a discoverable filesystem path.
 * @returns {string} 64-char hex
 */
export function deriveLineageReuseKeyHash(input) {
  const opaque = deriveLineageOpaqueUuid(input);
  return createHash("sha256").update(opaque, "utf8").digest("hex");
}

/**
 * Default filesystem lineage routing store: one JSON file per lineage key under
 * `<runDir>/.lineage-reuse/`. Each entry is a bounded routing fact
 * `{ runId, updatedAt }`. The opaque uuid / Lead id / workspace / rootRunId are
 * never persisted here — they are recomputed deterministically each turn.
 * Same §3.6 damage discipline as defaultReuseStore (ENOENT = absent; anything
 * else = damaged = refuse).
 */
// 决定 0133：导出（含可注入 io）只为让槽存储的失败清理路径可测；运行时调用方只用
// resolveLineageFirstTurn / releaseLineageFirstTurn，缺省走真实文件系统。
export function createLineageStore(runDir, ioOverrides) {
  const io = { ...NODE_IO, ...(ioOverrides ?? {}) };
  const dir = join(runDir, ".lineage-reuse");
  return {
    dir,
    io,
    async readEntry(keyHash) {
      return readRoutingEntryFile(join(dir, `${keyHash}.json`), io);
    },
    async writeEntry(keyHash, entry) {
      await io.mkdir(dir, { recursive: true });
      await writeAtomicEntry(join(dir, `${keyHash}.json`), entry, io);
    },
    async deleteEntry(keyHash) {
      await io.unlink(join(dir, `${keyHash}.json`)).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    },
  };
}
const defaultLineageStore = (runDir) => createLineageStore(runDir);

/**
 * Decide the lineage turn for an INITIAL continuable delivery: always claims
 * the lineage slot as turn:first under the per-key lock. The root runId is the
 * new run's own id. A non-terminal prior owner (impossible for a fresh root,
 * possible under adversarial reuse) is reported busy.
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.runId — the new root runId (=== rootRunId for the first turn)
 * @param {string} input.workspace
 * @param {string} input.agentId
 * @param {string} input.rootRunId
 * @param {string} input.laneFingerprint — root-dispatch lane content fingerprint
 * @param {string} input.roleSha256 — root-dispatch role-contract sha256 (or "none")
 * @param {object} [input.reuseStore]
 * @param {number} [input.now]
 * @returns {Promise<{kind:"first", routing:{mode:"run_lineage", opaqueUuid:string, turn:"first"}} | {kind:"busy", activeRunId:string}>}
 */
export async function resolveLineageFirstTurn({ runDir, runId, workspace, agentId, rootRunId, laneFingerprint, roleSha256, reuseStore, now }) {
  const store = reuseStore ?? defaultLineageStore(runDir);
  // 第 256 批：时钟在锁内取（同 resolveReuseTurn 的 253 续修）。进锁前取的时间会把"等锁
  // 期间别的单刚写下的 updatedAt"看成未来时间（present-but-invalid = damage）：首轮被包成
  // LineageSlotStorageError 后由派发静默吞掉（continuable 悄悄降级成不可续）。
  const clockNow = () => (typeof now === "number" ? now : Date.now());
  const keyHash = deriveLineageReuseKeyHash({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const opaqueUuid = deriveLineageOpaqueUuid({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const routing = { mode: "run_lineage", opaqueUuid };

  // 决定 0133：槽存储失败（文件系统错误 / 条目损坏 / 等锁超时）包成
  // LineageSlotStorageError 抛出（message 不变）——自动续修只静默吞这一类；
  // 忙不是错误（kind:"busy"），编程/校验错误原样上抛。
  try {
    return await withKeyLock(store, keyHash, async () => {
      const clock = clockNow();
      const entry = await store.readEntry(keyHash);
      // Re-check-3 finding (coder_mm substitute, 2026-09-21) [高]: the same
      // unconditional temporal validation as resolveReuseTurn — the lineage
      // resolvers previously had NO future/negative check at all, so a tampered
      // `.lineage-reuse` entry reclaimed the slot (lineage-first) or resumed a
      // prior owner (lineage-continuation) with the slot overwritten.
      if (entry) assertRoutingEntryUsable(entry, clock);
      if (entry && entry.runId && entry.runId !== runId) {
        // A prior owner exists for this lineage key. If non-terminal, refuse.
        const priorPath = resolveTranscriptPath(runDir, entry.runId);
        let events = [];
        let exists = true;
        try { events = await readTranscript(priorPath); } catch { exists = false; events = []; }
        if (exists && events.length > 0) {
          // R15 (TD-128 findState family): BOUND to the prior slot owner
          // (entry.runId — the transcript read is that run's file), the same
          // filter discipline as resolveReuseTurn above. findState is last-wins
          // over the raw array, so a foreign run.state_change tail used to flip
          // this first-claim gate (coder_mm probe P6b): a non-terminal prior
          // owner plus a foreign completed tail read terminal → the lineage slot
          // was claimed first while the real owner was still in flight (two
          // drivers on one provider session, Contract 6); a forged running tail
          // over a terminal owner blocked the claim instead. State now comes
          // ONLY from the prior owner's own events; a fully pre-envelope owner
          // transcript projects "pending" → busy (unattributable = in-flight).
          const state = findState(events.filter((e) => e && e.runId === entry.runId));
          if (state && !TERMINAL_STATES.includes(state)) {
            return { kind: "busy", activeRunId: entry.runId };
          }
        } else {
          // No `|| 0` coercion: assertRoutingEntryUsable above already proved the
          // timestamp is finite and not in the future, so a negative age cannot
          // reach here (it would have thrown as damage).
          const age = clock - entry.updatedAt;
          if (age < STALE_MS) {
            return { kind: "busy", activeRunId: entry.runId };
          }
        }
      }
      await store.writeEntry(keyHash, { runId, updatedAt: clock });
      return {
        kind: "first",
        routing: { ...routing, turn: "first" },
        // Internal rollback token (never crosses the application/MCP boundary):
        // releaseLineageFirstTurn restores the slot only while it is still ours.
        claim: { keyHash, runId, previousEntry: entry ?? null },
      };
    }, { runDir, purpose: LINEAGE_REUSE_SLOT_LOCK_PURPOSE, noWrite: (result) => result.kind === "busy" });
  } catch (error) {
    if (isRoutingStorageFailure(error)) throw new LineageSlotStorageError(error);
    throw error;
  }
}

/**
 * 决定 0133：撤回 resolveLineageFirstTurn 刚写的槽（自动续修在槽写入之后发现开不成时
 * 用——真实参数检查超限、同 runId 的转录仲裁被拒）。持锁、按内容核对：只有槽当前
 * 的 runId 仍是自己（claim.runId）才动，且恢复写入前的原条目（没有就删）；别人的
 * 条目（含并发续修后写入的）一律不碰。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {{keyHash:string, runId:string, previousEntry:object|null}} input.claim
 * @param {object} [input.reuseStore]
 * @returns {Promise<boolean>} true when the slot was still ours and was released
 */
export async function releaseLineageFirstTurn({ runDir, claim, reuseStore }) {
  if (!claim || typeof claim !== "object"
    || typeof claim.keyHash !== "string"
    || typeof claim.runId !== "string") {
    throw new Error("sessionReuse: invalid first-turn claim token");
  }
  const store = reuseStore ?? defaultLineageStore(runDir);
  return withKeyLock(store, claim.keyHash, async () => {
    const current = await store.readEntry(claim.keyHash);
    if (!current || current.runId !== claim.runId) return false;
    if (claim.previousEntry && typeof claim.previousEntry.runId === "string") {
      await store.writeEntry(claim.keyHash, claim.previousEntry);
    } else if (typeof store.deleteEntry === "function") {
      await store.deleteEntry(claim.keyHash);
    } else {
      return false;
    }
    return true;
  }, { runDir, purpose: LINEAGE_REUSE_SLOT_LOCK_PURPOSE, noWrite: (released) => released === false });
}

// ===== 第 328 批：spawn 阶段失败且从未消耗 provider 会话的续修子运行 =====
//
// 真实事故：根 R 正常完成（有 session.created + delivery commit），续修子 C1
// 在 backend.spawn 抛错（zcode session/resume 超时）：C1 转录里有首条续修事实、
// run.session_reuse、run.started、prompt.sent、run.error{phase:"spawn"} 与
// pending→failed{reason:"spawn_error"}，但没有 session.created /
// run.provider_session_bound。provider 对话本身还在 R 上；只是 WAO 的账记丢了
// R。这里统一判定"这个运行从未消耗过 provider 会话"，并在它要被当作续接前任时
// 沿它自己 run.session_reuse 记录的 priorRunId 回溯到真正的会话前任；所有选
// "要恢复哪个运行的会话"的地方都调这一个 helper，保证预检、只读 inspect 与真实
// 认领永不分叉。

const RESUMABLE_PRIOR_MAX_HOPS = 16;

function isValidRunIdComponent(value) {
  return typeof value === "string" && RUN_ID_RE.test(value) && !/^[.-]/.test(value);
}

/**
 * 第 328 批：续修父边候选（runId 绑定的 run.background_submitted、
 * continuation:true）。与 src/application/continuationParentEdge.js 的证明
 * 共用这一份实现（避免 application/core 之间成环）。
 * @param {object[]} events
 * @param {string} runId
 * @returns {object[]}
 */
export function continuationFactCandidates(events, runId) {
  const candidates = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.runId !== runId) continue;
    if (e.type !== "run.background_submitted" || e.continuation !== true) continue;
    candidates.push(e);
  }
  return candidates;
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
    || !isValidRunIdComponent(lineageEvent.rootRunId)
    || (lineageEvent.turn === "first" && lineageEvent.rootRunId !== runId)) {
    return null;
  }
  return { rootRunId: lineageEvent.rootRunId, turn: lineageEvent.turn };
}

/**
 * 第 328 批：一个运行是否"死在 spawn 阶段且从未消耗 provider 会话"：
 *   - 终态是 failed，且那是 pending→failed 的 spawn_error 状态变更（绑定本 run）；
 *   - 有绑定本 run 的 run.error{phase:"spawn"}；
 *   - 没有绑定本 run 的 session.created，也没有绑定本 run 的
 *     run.provider_session_bound。
 * 只要会话事实在场（后续失败也好、spawn_error 也好）就不跳过——只有从未建过/绑过
 * 会话的运行才被跳，因此解析出的前任会话永远是谱系里最新的一条。
 */
export function isSpawnFailedWithoutProviderSession(events, runId) {
  if (!Array.isArray(events) || events.length === 0) return false;
  let terminalStateChange = null;
  let hasSpawnError = false;
  let hasProviderSessionFact = false;
  for (const e of events) {
    if (!e || e.runId !== runId) continue;
    if (e.type === "run.state_change") {
      terminalStateChange = e;
    } else if (e.type === "run.error" && e.phase === "spawn") {
      hasSpawnError = true;
    } else if (e.type === "session.created" || e.type === PROVIDER_SESSION_BOUND_EVENT) {
      hasProviderSessionFact = true;
    }
  }
  return terminalStateChange !== null
    && terminalStateChange.from === "pending"
    && terminalStateChange.to === "failed"
    && terminalStateChange.reason === "spawn_error"
    && hasSpawnError
    && !hasProviderSessionFact;
}

/**
 * 第 328 批续修：解析续修子运行在认领槽位时记下的真实会话前任（同一条
 * run.session_reuse 事件的 `priorRunId`，仅 turn:"resume" 有；绑定本 run、
 * 合法 runId、不是自己、rootRunId 合法）。旧转录没有该字段 → null（不回溯）。
 */
function resumePriorFact(events, runId) {
  const lineageEvent = findLatestBound(events, "run.session_reuse", runId);
  if (!lineageEvent
    || lineageEvent.runId !== runId
    || lineageEvent.mode !== "run_lineage"
    || lineageEvent.turn !== "resume"
    || typeof lineageEvent.rootRunId !== "string"
    || !isValidRunIdComponent(lineageEvent.rootRunId)
    || typeof lineageEvent.priorRunId !== "string"
    || !isValidRunIdComponent(lineageEvent.priorRunId)
    || lineageEvent.priorRunId === runId) {
    return null;
  }
  return { priorRunId: lineageEvent.priorRunId, rootRunId: lineageEvent.rootRunId };
}

/**
 * 第 328 批：证明一条续修父边——与 continuationParentEdge.js 的已证明父边同形，
 * 任何缺失/重复/不一致都返回 null（调用方停止回溯、保持今日的 no_provider_session）。
 *   - 绑定本 run 的 continuation 事实恰一条，且必须是转录第一条事件；
 *   - parentRunId / rootRunId 是合法 runId，且不是自己；
 *   - 本 run 自己的 run.session_reuse 谱系根等于事实根。
 */
function provenContinuationParentFact(events, runId) {
  if (!Array.isArray(events)) return null;
  const candidates = continuationFactCandidates(events, runId);
  if (candidates.length !== 1) return null;
  const factEvent = candidates[0];
  if (events[0] !== factEvent) return null;
  if (!isValidRunIdComponent(factEvent.parentRunId)
    || !isValidRunIdComponent(factEvent.rootRunId)
    || factEvent.parentRunId === runId) {
    return null;
  }
  const childLineage = continuableLineageFact(events, runId);
  if (!childLineage || childLineage.rootRunId !== factEvent.rootRunId) return null;
  return { parentRunId: factEvent.parentRunId, rootRunId: factEvent.rootRunId };
}

/**
 * 第 328 批：解析"续接要恢复哪个运行的会话"。若候选前任是死在 spawn 阶段、从未
 * 消耗 provider 会话的续修子运行，就沿它自己 run.session_reuse 记下的真实会话
 * 前任 `priorRunId`（不是 run.background_submitted.parentRunId——续修槽位的前任
 * 可能与派发父不同）回溯，重复直到前任不是这种运行（或证明不成立/超出固定跳数
 * 上限：此时停在当前运行，由既有会话读取器给出今天的 no_provider_session 拒绝）。
 * 旧转录没有 `priorRunId` 字段时不回溯。只读、无副作用。
 *
 * Known, accepted limit: if a backend delivered the prompt to the provider and
 * then threw inside `spawn`, the ancestor's conversation holds an extra user
 * message; resuming it is still the same conversation. Do not try to detect it.
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.runId — the candidate prior run id
 * @param {object[]} [input.events] — snapshot of input.runId's transcript; read
 *   from disk when omitted
 * @param {Function} [input.readTranscriptFn] — path reader (default readTranscript)
 * @returns {Promise<{runId: string, events: object[]|null}>}
 */
export async function resolveResumablePriorRun({
  runDir, runId, events, readTranscriptFn = readTranscript,
}) {
  if (!isValidRunIdComponent(runId)
    || typeof runDir !== "string" || runDir.length === 0) {
    return { runId, events: Array.isArray(events) ? events : null };
  }
  let currentRunId = runId;
  let currentEvents = Array.isArray(events) ? events : null;
  if (currentEvents === null) {
    try {
      const loaded = await readTranscriptFn(resolveTranscriptPath(runDir, currentRunId));
      currentEvents = Array.isArray(loaded) ? loaded : null;
    } catch {
      currentEvents = null;
    }
  }
  for (let hop = 0; hop < RESUMABLE_PRIOR_MAX_HOPS; hop += 1) {
    if (!isSpawnFailedWithoutProviderSession(currentEvents, currentRunId)) break;
    // 续修父边事实仍须自洽（首条续修事实/谱系根），但回溯目标是记录的会话前任。
    const fact = provenContinuationParentFact(currentEvents, currentRunId);
    if (!fact) break;
    const priorFact = resumePriorFact(currentEvents, currentRunId);
    if (!priorFact || priorFact.rootRunId !== fact.rootRunId) break;
    let priorEvents = null;
    try {
      const loaded = await readTranscriptFn(resolveTranscriptPath(runDir, priorFact.priorRunId));
      priorEvents = Array.isArray(loaded) ? loaded : null;
    } catch {
      priorEvents = null;
    }
    const priorLineage = continuableLineageFact(priorEvents ?? [], priorFact.priorRunId);
    if (!priorLineage || priorLineage.rootRunId !== priorFact.rootRunId) break;
    currentRunId = priorFact.priorRunId;
    currentEvents = priorEvents;
  }
  return { runId: currentRunId, events: currentEvents };
}

/**
 * Decide the lineage turn for a CORRECTION CONTINUATION of a terminal parent.
 *
 * The parent (or a prior continuation in the same lineage) must not be
 * non-terminal: a lineage/provider session cannot be driven concurrently. When
 * the slot is free (prior owner terminal or absent), it is claimed for the new
 * child runId and turn:resume is returned with the SAME opaque uuid as the
 * first turn — so the provider conversation resumes, not restarts.
 *
 * This is the per-key concurrency gate for run_continue: two concurrent
 * continuations of the same parent serialize here; the loser observes the
 * winner's non-terminal child and is refused busy before any worktree/spawn.
 *
 * TD188-R1 (2026-09-27): the resume's ACTUAL prior is decided INSIDE this lock
 * — the lineage slot's previous owner (entry.runId) when one exists, else the
 * requested parentRunId. When `validatePriorRunId` is supplied, it is awaited
 * on that FINAL prior BEFORE the claim is written (shared prior-session reader
 * + backend-owned availability hook, injected by the caller): a refusal
 * propagates with the slot's original entry bytes untouched and zero
 * child-side effects (no claim → no worktree transition → no child transcript
 * → no fork). The returned routing carries this SAME verified prior, so the
 * spawn authority re-reads exactly what was validated here.
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.runId — the prospective NEW child runId
 * @param {string} input.parentRunId — the direct parent (terminal)
 * @param {string} input.rootRunId — the lineage root (stable across turns)
 * @param {string} input.workspace
 * @param {string} input.agentId
 * @param {string} input.laneFingerprint — root-dispatch lane content fingerprint
 * @param {string} input.roleSha256 — root-dispatch role-contract sha256 (or "none")
 * @param {object} [input.reuseStore]
 * @param {number} [input.now]
 * @param {Function} [input.validatePriorRunId] — async (finalPriorRunId) => void;
 *   awaited INSIDE the lock on the FINAL prior before the claim is written.
 *   Throws to refuse (propagates; nothing has been written).
 * @param {Function} [input.validateRequestedPriorRunId] — async
 *   (requestedPriorRunId) => void; awaited INSIDE the lock on the REQUESTED prior
 *   (slot owner / requested parent) BEFORE walking back past a spawn-failed run.
 * @returns {Promise<{kind:"resume", routing:{mode:"run_lineage", opaqueUuid:string, turn:"resume"}} | {kind:"busy", activeRunId:string}>}
 */
export async function resolveLineageContinuationTurn({ runDir, runId, parentRunId, rootRunId, workspace, agentId, laneFingerprint, roleSha256, reuseStore, now, validatePriorRunId = null, validateRequestedPriorRunId = null }) {
  const store = reuseStore ?? defaultLineageStore(runDir);
  // 第 256 批：时钟在锁内取（同 resolveLineageFirstTurn）。
  const clockNow = () => (typeof now === "number" ? now : Date.now());
  const keyHash = deriveLineageReuseKeyHash({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const opaqueUuid = deriveLineageOpaqueUuid({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const routing = { mode: "run_lineage", opaqueUuid };

  return withKeyLock(store, keyHash, async () => {
    const clock = clockNow();
    const entry = await store.readEntry(keyHash);
    // Re-check-3 finding (coder_mm substitute, 2026-09-21) [高]: see the twin
    // note in resolveLineageFirstTurn — unconditional temporal validation.
    if (entry) assertRoutingEntryUsable(entry, clock);
    if (entry && entry.runId && entry.runId !== runId) {
      const priorPath = resolveTranscriptPath(runDir, entry.runId);
      let events = [];
      let exists = true;
      try { events = await readTranscript(priorPath); } catch { exists = false; events = []; }
      if (exists && events.length > 0) {
        // R15 (TD-128 findState family): BOUND to the prior slot owner
        // (entry.runId — the parent or a prior continuation that claimed the
        // lineage key), the same filter discipline as resolveReuseTurn above.
        // findState is last-wins over the raw array, so a foreign
        // run.state_change tail used to flip this continuation busy gate
        // (coder_mm probe P6): an in-flight prior owner plus a foreign
        // completed tail read terminal → the lineage provider session was
        // reclaimed and resumed while the owner was still running (Contract
        // 6); a forged running tail over a terminal owner refused the
        // continuation instead. State now comes ONLY from the prior owner's
        // own events; a fully pre-envelope owner transcript projects "pending"
        // → busy (unattributable = in-flight).
        const state = findState(events.filter((e) => e && e.runId === entry.runId));
        if (state && !TERMINAL_STATES.includes(state)) {
          // Non-terminal owner: a concurrent continuation or an in-flight
          // sibling. Refuse before any worktree mutation or spawn.
          return { kind: "busy", activeRunId: entry.runId };
        }
        // Terminal owner (the parent reached terminal). Reclaim for the child.
      } else {
        const age = clock - entry.updatedAt;
        if (age < STALE_MS) {
          return { kind: "busy", activeRunId: entry.runId };
        }
      }
    }
    // TD188-R1: the FINAL prior whose transcript the resume will read — the
    // lineage slot's previous owner when one exists, else the requested
    // parent. Resolved ONCE; validated INSIDE this lock (when the caller
    // supplies the shared reader + backend-hook judgment) BEFORE the claim is
    // written, and reused verbatim in the returned routing below. A validation
    // refusal propagates before writeEntry: the slot's original entry bytes
    // stay untouched and zero child-side effects exist (no rollback theater).
    const requestedPriorRunId = (entry && typeof entry.runId === "string" && entry.runId.length > 0)
      ? entry.runId
      : parentRunId;
    // 第 328 批续修：被跳过的请求前任（槽 owner / 请求父）的收尾门也要先过，
    // 不能因为回溯到祖先就绕开它还在清理的状态。
    if (typeof validateRequestedPriorRunId === "function") {
      await validateRequestedPriorRunId(requestedPriorRunId);
    }
    // 第 328 批：spawn 阶段失败、从未消耗 provider 会话的前任（如 C1）沿它自己
    // 记录的 priorRunId 回溯到真正持有会话的祖先；校验与 routing.priorRunId 都用
    // 解析后的运行。
    const finalPriorRunId = (await resolveResumablePriorRun({
      runDir,
      runId: requestedPriorRunId,
    })).runId;
    if (typeof validatePriorRunId === "function") {
      await validatePriorRunId(finalPriorRunId);
    }
    await store.writeEntry(keyHash, { runId, updatedAt: clock });
    return {
      kind: "resume",
      // §3.6/R2: resume envelopes carry the prior WAO runId (the lineage slot's
      // previous owner — the run whose transcript holds the provider session;
      // parentRunId when the slot had no prior entry). claude-code compiles the
      // opaque uuid only; a transcript-bound backend recovers the provider
      // session id from this handle at runner time. TD188-R1: this is the SAME
      // finalPriorRunId validated above — never a second, unverified pick.
      routing: {
        ...routing,
        turn: "resume",
        priorRunId: finalPriorRunId,
      },
      // Internal rollback token. It never crosses the application/MCP boundary.
      claim: { keyHash, runId, parentRunId, previousEntry: entry ?? null },
    };
  }, { runDir, purpose: LINEAGE_REUSE_SLOT_LOCK_PURPOSE });
}

/**
 * 第 165 批（TD-394）：只读预检版本——与 resolveLineageContinuationTurn 同一套
 * busy / 前任判定，但**不写槽、不加锁**。给 run_correct 的"先停再续"用：停下
 * 之前先证明续得成；预检与真实认领之间的竞争由真实认领按既有 busy 语义拒绝。
 *
 * `terminalTransitionRunId`：本次预检里视为"马上到终态"的 runId（要停的父运行）。
 * 槽的现任 owner 恰是它时，即使转录还是非终态也按可让位处理；最终前任照常做
 * 与真实续跑相同的可续性校验（只读）。`validateRequestedPriorRunId` 与真实认领
 * 同义：回溯前先校验槽 owner / 请求父。
 *
 * @returns {Promise<{kind:"resume", routing:{mode:"run_lineage", opaqueUuid:string, turn:"resume", priorRunId:string}}
 *   | {kind:"busy", activeRunId:string}>}
 */
export async function inspectLineageContinuationTurn({
  runDir, parentRunId, rootRunId, workspace, agentId, laneFingerprint, roleSha256,
  reuseStore, now, validatePriorRunId = null, validateRequestedPriorRunId = null,
  terminalTransitionRunId = null,
}) {
  const store = reuseStore ?? defaultLineageStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  const keyHash = deriveLineageReuseKeyHash({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const opaqueUuid = deriveLineageOpaqueUuid({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const entry = await store.readEntry(keyHash);
  if (entry) assertRoutingEntryUsable(entry, clock);
  if (entry && entry.runId && entry.runId !== parentRunId
    && entry.runId !== terminalTransitionRunId) {
    const priorPath = resolveTranscriptPath(runDir, entry.runId);
    let events = [];
    let exists = true;
    try { events = await readTranscript(priorPath); } catch { exists = false; events = []; }
    if (exists && events.length > 0) {
      const state = findState(events.filter((e) => e && e.runId === entry.runId));
      if (state && !TERMINAL_STATES.includes(state)) {
        return { kind: "busy", activeRunId: entry.runId };
      }
    } else {
      const age = clock - entry.updatedAt;
      if (age < STALE_MS) return { kind: "busy", activeRunId: entry.runId };
    }
  }
  const requestedPriorRunId = (entry && typeof entry.runId === "string" && entry.runId.length > 0)
    ? entry.runId
    : parentRunId;
  // 第 328 批续修：与 resolveLineageContinuationTurn 同判——先过请求前任的收尾门，
  // 再沿记录的前任回溯；解析成功后再校验最终运行。
  if (typeof validateRequestedPriorRunId === "function") {
    await validateRequestedPriorRunId(requestedPriorRunId);
  }
  const finalPriorRunId = (await resolveResumablePriorRun({
    runDir,
    runId: requestedPriorRunId,
  })).runId;
  if (typeof validatePriorRunId === "function") {
    await validatePriorRunId(finalPriorRunId);
  }
  return {
    kind: "resume",
    routing: { mode: "run_lineage", opaqueUuid, turn: "resume", priorRunId: finalPriorRunId },
  };
}

/**
 * Release a continuation claim after a pre-spawn failure. The compare-and-
 * restore happens under the same per-lineage lock, so this cleanup can never
 * overwrite a newer continuation owner. When no prior entry existed, restore a
 * terminal parent marker (injectable stores need not implement deleteEntry).
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {{keyHash:string,runId:string,parentRunId:string,previousEntry:object|null}} input.claim
 * @param {object} [input.reuseStore]
 * @returns {Promise<boolean>} true when this claim was still current and released
 */
export async function releaseLineageContinuationTurn({ runDir, claim, reuseStore }) {
  if (!claim || typeof claim !== "object"
    || typeof claim.keyHash !== "string"
    || typeof claim.runId !== "string"
    || typeof claim.parentRunId !== "string") {
    throw new Error("sessionReuse: invalid continuation claim token");
  }
  const store = reuseStore ?? defaultLineageStore(runDir);
  return withKeyLock(store, claim.keyHash, async () => {
    const current = await store.readEntry(claim.keyHash);
    if (!current || current.runId !== claim.runId) return false;
    if (claim.previousEntry && typeof claim.previousEntry.runId === "string") {
      await store.writeEntry(claim.keyHash, claim.previousEntry);
    } else if (typeof store.deleteEntry === "function") {
      await store.deleteEntry(claim.keyHash);
    } else {
      await store.writeEntry(claim.keyHash, { runId: claim.parentRunId, updatedAt: 0 });
    }
    return true;
  }, { runDir, purpose: LINEAGE_REUSE_SLOT_LOCK_PURPOSE });
}
