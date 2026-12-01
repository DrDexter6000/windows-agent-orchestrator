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
// leaf. Its 5 static consumers are all legal edges (zero upward violations):
//   - registry.js            (closed-set validation of `sessionReuse` policy)
//   - runManager.js          (capability gate + pass routing to backend.spawn)
//   - runContinue.js         (lineage turn resolution + rollback claim release)
//   - runDispatch.js         (resolve a reuse turn, thread routing to argv,
//                             busy-check before transcript/fork)
//   - backgroundRunner.js    (parse the threaded routing)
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
import { readFile, mkdir, writeFile, rename, open, unlink, rmdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { TERMINAL_STATES, readTranscript, findState, findLatestBound } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";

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

// Conservative runId component validator (mirrors delivery.isValidRunId without
// importing delivery.js — keeps this module's dependency contract intact).
// Rejects path separators, shell metacharacters, leading dot/dash.
const RUN_ID_RE = /^[A-Za-z0-9_-]+$/;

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
const LOCK_STALE_MS = 30000;
const LOCK_POLL_MS = 5;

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

function canonicalReuseInput({ leadSession, workspace, agentId, laneFingerprint, roleSha256, epoch }) {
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
  if (epoch !== undefined && epoch >= 1) out.epoch = epoch;
  return out;
}

/** 键材料的可选身份组件行（在场才追加——缺席时与升级前材料逐字节一致）。 */
function identityMaterialLines(c) {
  let lines = "";
  if (c.laneFingerprint !== undefined) lines += `\nlaneFp=${c.laneFingerprint}`;
  if (c.roleSha256 !== undefined) lines += `\nroleSha=${c.roleSha256}`;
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
 * @param {{leadSession:string, workspace:string, agentId:string, epoch?:number}} input
 * @returns {string} a well-formed RFC 4122 v4 UUID
 */
export function deriveOpaqueUuid({ leadSession, workspace, agentId, laneFingerprint, roleSha256, epoch }) {
  const c = canonicalReuseInput({ leadSession, workspace, agentId, laneFingerprint, roleSha256, epoch });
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
 * @param {{leadSession:string, workspace:string, agentId:string}} input
 * @returns {string} 64-char hex
 */
export function deriveReuseKeyHash({ leadSession, workspace, agentId, laneFingerprint, roleSha256 }) {
  // 0052：keyHash 绝不携带 epoch——epoch 属于 uuid 派生（换会话），路由槽必须
  // 跨代数稳定（否则失败弃档后槽位漂移，busy 门与代数记忆全部失效）。
  const opaque = deriveOpaqueUuid({ leadSession, workspace, agentId, laneFingerprint, roleSha256 });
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
// 让"写临时文件 / rename / 写锁内容"失败的清理路径可以在测试里确定性地触发。
const NODE_IO = Object.freeze({ readFile, mkdir, writeFile, rename, open, unlink, rmdir, stat });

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
  return parsed;
}

/**
 * Default filesystem routing store: one JSON file per reuse key under
 * `<runDir>/.session-reuse/`. Each entry is a bounded routing fact:
 * `{ runId, updatedAt }`. The opaque uuid / Lead id / workspace are never
 * persisted here — they are recomputed deterministically each turn.
 *
 * @param {string} runDir
 * @returns {{dir:string, lockDir:string, readEntry:Function, writeEntry:Function}}
 */
function defaultReuseStore(runDir) {
  const dir = join(runDir, ".session-reuse");
  const lockDir = join(dir, ".locks");
  return {
    dir,
    lockDir,
    async readEntry(keyHash) {
      return readRoutingEntryFile(join(dir, `${keyHash}.json`));
    },
    async writeEntry(keyHash, entry) {
      await mkdir(dir, { recursive: true });
      await writeAtomicEntry(join(dir, `${keyHash}.json`), entry);
    },
  };
}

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
 * Acquire a cross-process, per-key file lock. Mirrors the transcript append
 * lock pattern (open wx, retry on EEXIST, stale removal). The lock spans the
 * read-decide-write of resolveReuseTurn so two concurrent dispatches for the
 * same reuse identity cannot both decide "first" and fork concurrently.
 *
 * 决定 0133：失败路径不留残留——只清理【自己】建的东西：
 *   - 自己建的锁文件（写锁内容失败时关句柄并删除）；
 *   - 自己建的锁目录链（mkdir recursive 返回"第一个新建的目录"，别人先建的不动；
 *     rmdir 非空即失败、保持原样）。成功路径保持原样（锁目录不删）；失败、或调用方
 *     用 noWrite(result) 声明"没写任何条目"（如槽忙）时才回收自己建的目录。
 *   锁目录被别人回收的竞争窗口：open 遇 ENOENT 就重建目录再试。
 */
async function withKeyLock(store, keyHash, fn, { noWrite } = {}) {
  const io = store.io ?? NODE_IO;
  // 只可能由本次调用新建的目录就两个：锁目录和它的上一层（槽目录 store.dir）。先记下
  // 进来时各自是否已存在；失败时只回收"进来时不存在"的那几个，且 rmdir 非空即失败、
  // 绝不往更上层走。
  const existedBefore = async (p) => {
    try { await io.stat(p); return true; } catch { return false; }
  };
  const slotDirExisted = typeof store.dir === "string" ? await existedBefore(store.dir) : true;
  const lockDirExisted = await existedBefore(store.lockDir);
  await io.mkdir(store.lockDir, { recursive: true });
  const cleanupCreatedDirs = async () => {
    if (!lockDirExisted) await io.rmdir(store.lockDir).catch(() => {});
    if (!slotDirExisted) await io.rmdir(store.dir).catch(() => {});
  };
  const lockPath = join(store.lockDir, `${keyHash}.lock`);
  const start = Date.now();
  let handle;
  try {
    while (true) {
      try {
        handle = await io.open(lockPath, "wx");
      } catch (error) {
        // ENOENT = 锁目录刚被别的持有者回收：重建后重试。EEXIST = 锁被占：等。
        // 其余是真失败（权限、磁盘……）。
        if (error?.code === "ENOENT") {
          if (Date.now() - start > LOCK_TIMEOUT_MS) {
            throw new Error(`${LOCK_TIMEOUT_TEXT} (key ${keyHash.slice(0, 8)})`);
          }
          await io.mkdir(store.lockDir, { recursive: true });
          continue;
        }
        if (error?.code !== "EEXIST") throw error;
        // Best-effort stale removal.
        try {
          const raw = await io.readFile(lockPath, "utf8");
          const data = JSON.parse(raw);
          if (Date.now() - Number(data.ts) > LOCK_STALE_MS) {
            await io.unlink(lockPath).catch(() => {});
          }
        } catch {
          // If unreadable, let the timeout path decide.
        }
        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new Error(`${LOCK_TIMEOUT_TEXT} (key ${keyHash.slice(0, 8)})`);
        }
        await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
        continue;
      }
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      } catch (error) {
        // 锁文件是我们刚建的：写内容失败就关句柄、删文件，不留一把没人持有的锁。
        await handle.close().catch(() => {});
        await io.unlink(lockPath).catch(() => {});
        handle = undefined;
        throw error;
      }
      break;
    }
  } catch (error) {
    await cleanupCreatedDirs();
    throw error;
  }
  let result;
  let failed = true;
  try {
    result = await fn();
    failed = false;
    return result;
  } finally {
    await handle.close().catch(() => {});
    await io.unlink(lockPath).catch(() => {});
    if (failed || (typeof noWrite === "function" && noWrite(result))) await cleanupCreatedDirs();
  }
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

/**
 * Decide a reuse turn for (Lead session, workspace, agent): first / resume /
 * busy. Provider-neutral; reads only the transcript SSOT for prior state.
 *
 * Decision matrix (transcript is the source of truth; 0052 失败即弃修订):
 *   - no prior routing entry                                    ⇒ first
 *   - routing entry PRESENT but damaged (unparseable/malformed) ⇒ REFUSE (§3.6)
 *   - prior run non-terminal (in-flight)                        ⇒ busy
 *     (fresh does NOT bypass busy — Contract 6 forbids concurrently
 *     driving one reuse identity, escape hatch included)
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
 *   conversation (first + epoch+1) instead of resuming; never bypasses busy.
 * @param {object} [input.reuseStore] — injectable for tests
 * @param {number} [input.now=Date.now()] — injectable clock for tests
 * @returns {Promise<{kind:"first", routing:{mode, opaqueUuid, turn:"first"}} | {kind:"resume", routing:{mode, opaqueUuid, turn:"resume", priorRunId:string}} | {kind:"busy", activeRunId:string}>}
 */
export async function resolveReuseTurn({ runDir, runId, leadSession, workspace, agentId, laneFingerprint, roleSha256, fresh = false, reuseStore, now }) {
  const store = reuseStore ?? defaultReuseStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  const baseIdentity = { leadSession, workspace, agentId, laneFingerprint, roleSha256 };
  const keyHash = deriveReuseKeyHash(baseIdentity);
  const uuidFor = (epoch) => deriveOpaqueUuid(epoch >= 1 ? { ...baseIdentity, epoch } : baseIdentity);
  const entryFor = (epoch) => (epoch >= 1 ? { runId, updatedAt: clock, epoch } : { runId, updatedAt: clock });

  return withKeyLock(store, keyHash, async () => {
    const entry = await store.readEntry(keyHash);

    // Re-check-2 finding R1' [高] (2026-09-21): the temporal validation used to
    // live ONLY inside the `entry.runId !== runId` branch, so an entry whose
    // runId equals the incoming runId skipped every check (including the
    // future-timestamp refusal) and fell straight through to turn:first. Validate
    // the entry UNCONDITIONALLY, once, right after the read — no branch can skip
    // it, whether the store is the real one or an injected test double.
    if (entry) assertRoutingEntryUsable(entry, clock);
    let epoch = Number.isInteger(entry?.epoch) ? entry.epoch : 0;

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
          return { kind: "busy", activeRunId: entry.runId };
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
              routing: { mode: "lead_workspace", opaqueUuid: uuidFor(epoch), turn: "resume", priorRunId: entry.runId },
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
          return { kind: "busy", activeRunId: entry.runId };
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
    return { kind: "first", routing: { mode: "lead_workspace", opaqueUuid: uuidFor(epoch), turn: "first" } };
  });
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
  const lockDir = join(dir, ".locks");
  return {
    dir,
    lockDir,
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
  const clock = typeof now === "number" ? now : Date.now();
  const keyHash = deriveLineageReuseKeyHash({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const opaqueUuid = deriveLineageOpaqueUuid({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const routing = { mode: "run_lineage", opaqueUuid };

  // 决定 0133：槽存储失败（文件系统错误 / 条目损坏 / 等锁超时）包成
  // LineageSlotStorageError 抛出（message 不变）——自动续修只静默吞这一类；
  // 忙不是错误（kind:"busy"），编程/校验错误原样上抛。
  try {
    return await withKeyLock(store, keyHash, async () => {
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
    }, { noWrite: (result) => result.kind === "busy" });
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
  }, { noWrite: (released) => released === false });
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
 * @returns {Promise<{kind:"resume", routing:{mode:"run_lineage", opaqueUuid:string, turn:"resume"}} | {kind:"busy", activeRunId:string}>}
 */
export async function resolveLineageContinuationTurn({ runDir, runId, parentRunId, rootRunId, workspace, agentId, laneFingerprint, roleSha256, reuseStore, now, validatePriorRunId = null }) {
  const store = reuseStore ?? defaultLineageStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  const keyHash = deriveLineageReuseKeyHash({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const opaqueUuid = deriveLineageOpaqueUuid({ workspace, agentId, rootRunId, laneFingerprint, roleSha256 });
  const routing = { mode: "run_lineage", opaqueUuid };

  return withKeyLock(store, keyHash, async () => {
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
    const finalPriorRunId = (entry && typeof entry.runId === "string" && entry.runId.length > 0)
      ? entry.runId
      : parentRunId;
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
  });
}

/**
 * 第 165 批（TD-394）：只读预检版本——与 resolveLineageContinuationTurn 同一套
 * busy / 前任判定，但**不写槽、不加锁**。给 run_correct 的"先停再续"用：停下
 * 之前先证明续得成；预检与真实认领之间的竞争由真实认领按既有 busy 语义拒绝。
 *
 * `terminalTransitionRunId`：本次预检里视为"马上到终态"的 runId（要停的父运行）。
 * 槽的现任 owner 恰是它时，即使转录还是非终态也按可让位处理；最终前任照常做
 * 与真实续跑相同的可续性校验（只读）。
 *
 * @returns {Promise<{kind:"resume", routing:{mode:"run_lineage", opaqueUuid:string, turn:"resume", priorRunId:string}}
 *   | {kind:"busy", activeRunId:string}>}
 */
export async function inspectLineageContinuationTurn({
  runDir, parentRunId, rootRunId, workspace, agentId, laneFingerprint, roleSha256,
  reuseStore, now, validatePriorRunId = null, terminalTransitionRunId = null,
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
  const finalPriorRunId = (entry && typeof entry.runId === "string" && entry.runId.length > 0)
    ? entry.runId
    : parentRunId;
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
  });
}
