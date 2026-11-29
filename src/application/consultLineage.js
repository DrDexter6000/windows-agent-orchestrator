// src/application/consultLineage.js
//
// 第 163 批（TD-371）：会审席位默认续接自己上一轮的 provider 会话。
//
// 背景：会审此前每席用一次性 leadSession 派发，`follows` 只沿用轮次号，provider
// 会话每轮全新——KV cache 全部落空。本模块给会审席位一条**独立的**谱系复用路由
// (`consult_lineage`)：每席按自己的谱系身份认领一个槽，续接轮以同一 provider 会话
// 派发（走各 backend 既有的续接通道），首轮则在谱系稳定的私有克隆里建立会话。
//
// 与既有两条复用通道的关系：
//   - `lead_workspace`（sessionReuse.js）：键含 Lead 会话、槽位与普通派发共用，只对
//     声明了该策略的角色生效。会审**不用它**——键空间、槽存储、锁都独立。
//   - `run_lineage`（run_continue）：交付续修专用，只读父运行在 not_continuable 就被
//     拒。会审席不是 delivery，**不用它**。
//
// 谱系键（本文件是唯一定义处）= 谱系首轮 consultId + 规范化源工作区 + 席位 agentId
// + 实际车道内容指纹 + 角色正文 sha。键经 sha256 派生不透明 UUID v4（唯一交给
// provider 的标识）；槽位文件名是 UUID 的 sha256，原始路径/agentId 不落盘。
//
// 认领规则（续接必须点名父轮；父轮 = follows 那场会审记录里同名席位的 runId）：
//   - 父轮非终态（还在跑）                       → busy，零进程
//   - 父轮已终态但槽的最后一轮已不是它（续过）   → parent_superseded，零进程
//   - 归属证据冲突 / 父转录此刻读不出             → resume_uncertain，零进程
//   - 父轮 failed/aborted/timed_out、无 provider 绑定、后端不支持/令牌模式不满足
//     → 新开会话（首轮派发），具名 resumeOff 原因
//   - 显式 fresh:true                            → 新支（branch+1，全新 provider 会话）
//   - 没有 follows / 该席不在被跟记录里           → 首轮（新槽 / 新支）
//
// 克隆：首轮在 `<源仓>/.wao-worktrees/consult-<key16>-b<branch>` 建
// `git clone --shared --no-checkout` 私有克隆（沿用 isolation.createReadOnlyClone），
// 跑完不删；续接轮开工前核验归属、干净、按 SHA 精确 fetch、切到 WAO 管理分支并对准
// SHA、复核实际 HEAD。任一步失败：保留原目录，换新支（新路径）按首轮派发，回执写原因。
//
// 回收：`wao worktree reclaim` 计划把谱系克隆单列（`lineageClones`）：最后使用超过
// 24 小时且没有在跑的席位才进回收项；apply 在同一把槽锁下重新核对最后使用时间、
// 认领状态与归属，先把槽标为退役再删目录（失败可重试）。
//
// Architectural contract:
//   - 不 import src/commands/*、src/mcp/*、MCP SDK、zod。
//   - provider-neutral：不按 backend 名分支，只读能力声明（supportsSessionReuse /
//     sessionReuseUnavailableReason / canResumeWithRecoveredSessionId）。
//   - 键材料/路由信封绝不带原始工作区路径、agentId 或 provider session id；会话 id
//     到 runner 时刻由既有 resolvePriorProviderSessionId 从转录 SSOT 取回。

import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { mkdir, readFile, rename, open, unlink, rmdir, stat, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { TERMINAL_STATES, readTranscript, findState } from "../transcript.js";
import { resolveTranscriptPath } from "../projectBuckets.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { gitChildEnv } from "../delivery.js";
import { createReadOnlyClone, removeReadOnlyClone } from "../isolation.js";
import { composeReadOnlyExecutionContract } from "./roleContract.js";
import {
  canonicalizeWorkspacePath,
  resolvePriorProviderSessionIdFromEvents,
} from "./sessionReuse.js";

/** 路由模式：会审席谱系续接（SESSION_ROUTING_MODES 成员）。 */
export const CONSULT_LINEAGE_MODE = "consult_lineage";

/**
 * 每席本次路由结果（闭集，回执/记录/测试共用）。`first` 与 `fresh` 都新开会话，
 * 区别只在语义：first = 没有可续接的上一轮（首轮/新席位/父轮不可用），fresh =
 * 显式 fresh 或克隆不可用后主动开新支。后三者**不起进程**。
 */
export const CONSULT_LINEAGE_ROUTE_KINDS = Object.freeze([
  "resumed", "first", "fresh", "busy", "parent_superseded", "resume_uncertain",
]);

/**
 * 新开会话的具名原因（闭集）。每个原因都只说明"为什么没续接"，不表达"续接失败"：
 * 后端明确不支持、会话明确不存在、令牌模式不满足 → 开新会话；busy / superseded /
 * uncertain 由路由结果表达，不在本集合。
 */
export const CONSULT_RESUME_OFF_REASONS = Object.freeze([
  "fresh_requested",            // 显式 fresh:true
  "no_parent_round",            // 没有 follows，或该席不在上一场记录里
  "parent_not_completed",       // 父轮终态不是 completed（失败/中止/超时）
  "parent_stop_unverified",     // 父轮终态已到，但停止未核验（不接一个可能还在跑的会话）
  "parent_not_last_round",      // 槽里没有这个父轮的认领证据
  "parent_missing_target_sha",  // 父记录没有冻结 SHA（无法给出两版对照）
  "parent_has_no_provider_session", // 父轮 completed 但没有 provider 会话绑定
  "backend_unsupported",        // 后端不声明 supportsSessionReuse / 环境条件不满足
  "claude_token_mode_off",      // claude-code 长期令牌模式缺席（续接目录无法跨轮稳定）
  "session_unaddressable",      // 后端判定取回的会话 id 不可用于续接
  "slot_unusable",              // 槽记录损坏（不静默续接，按新支）
  "identity_unresolved",        // 车道指纹/角色正文解不出（无法建立稳定键）
  "workspace_unresolved",       // 没有可用的源工作区（不建克隆、不续接）
  "frozen_head_unavailable",    // 源工作区 HEAD 冻结失败（没有本轮目标提交）
  "clone_unusable",             // 谱系克隆核验/更新失败（保留原目录，新路径首轮）
]);

/** 克隆更新失败原因（闭集；保留原目录，换新支）。 */
export const CONSULT_CLONE_UPDATE_REASONS = Object.freeze([
  "not_owned", "missing_clone", "dirty", "fetch_failed", "object_missing",
  "checkout_failed", "head_mismatch",
]);

/** 回收门槛：最后一次使用超过 24 小时且没有在跑的席位。 */
export const CONSULT_LINEAGE_REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export const CONSULT_LINEAGE_STORE_DIR = ".consult-lineage";

/** 谱系克隆目录名/分支名形状（回收计划只认这个形状，别的一律不碰）。 */
const CONSULT_CLONE_NAME_RE = /^consult-[0-9a-f]{16}-b\d+$/;
const CLONE_NAME_FOR_BRANCH = (keyHash, branch) => `consult-${keyHash.slice(0, 16)}-b${branch}`;
const BRANCH_OF_CLONE = (cloneName) => `wao/${cloneName}`;
const RUN_ID_RE = /^[A-Za-z0-9_-]+$/;
const CONSULT_ID_RE = /^consult_[A-Za-z0-9_-]+$/;
const LANE_FP_RE = /^lane:[0-9a-f]{16}$/;
const ROLE_SHA_RE = /^(?:[0-9a-f]{64}|none)$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const OPAQUE_SESSION_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const STALE_MS = 5 * 60 * 1000; // 与 sessionReuse 相同的"崩溃自愈"窗口
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const LOCK_POLL_MS = 5;

const NODE_IO = Object.freeze({
  readFile, writeFile, mkdir, rename, open, unlink, rmdir, stat, readdir,
});

// ===== 键派生（纯函数） =====

function canonicalConsultLineageInput({ rootConsultId, workspace, agentId, laneFingerprint, roleSha256 }) {
  if (typeof rootConsultId !== "string" || !CONSULT_ID_RE.test(rootConsultId)) {
    throw new Error("consultLineage: rootConsultId must be a consult_* id");
  }
  if (typeof workspace !== "string" || workspace.length === 0) {
    throw new Error("consultLineage: workspace (canonical source workspace) is required");
  }
  if (!isValidCanonicalAgentId(agentId)) {
    throw new Error("consultLineage: agentId must be a valid canonical id");
  }
  if (typeof laneFingerprint !== "string" || !LANE_FP_RE.test(laneFingerprint)) {
    throw new Error("consultLineage: laneFingerprint must be a lane:<16-hex> content fingerprint");
  }
  if (typeof roleSha256 !== "string" || !ROLE_SHA_RE.test(roleSha256)) {
    throw new Error("consultLineage: roleSha256 must be 64-hex or the explicit \"none\" marker");
  }
  return {
    rootConsultId,
    workspace: canonicalizeWorkspacePath(workspace),
    agentId,
    laneFingerprint,
    roleSha256,
  };
}

/**
 * 谱系会话代数（branch）入派生材料：显式 fresh / 克隆不可用换支时 +1，得到全新的
 * provider 会话（对 `--session-id` 即新的 uuid，旧会话结构性不可达）。
 */
function branchMaterial(branch) {
  if (!Number.isInteger(branch) || branch < 1) {
    throw new Error("consultLineage: branch must be a positive integer (session generation)");
  }
  return `branch=${branch}`;
}

/**
 * 派生不透明 UUID v4（唯一交给 provider 的标识）。同一谱系席位同一代数跨轮稳定，
 * 不同席位/车道/角色/代数互相隔离；材料不含原始路径、agentId 明文或 provider id。
 * @returns {string}
 */
export function deriveConsultLineageOpaqueUuid(input) {
  const c = canonicalConsultLineageInput(input);
  const branch = input?.branch ?? 1;
  const material = `mode=${CONSULT_LINEAGE_MODE}\nroot=${c.rootConsultId}\nworkspace=${c.workspace}\nagent=${c.agentId}\n`
    + `laneFp=${c.laneFingerprint}\nroleSha=${c.roleSha256}\n` + branchMaterial(branch);
  const digest = createHash("sha256").update(material, "utf8").digest();
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 槽位文件名：不透明 uuid 的 sha256（原始键材料不落盘）。 */
export function deriveConsultLineageKeyHash(input) {
  const opaque = deriveConsultLineageOpaqueUuid({ ...input, branch: 1 });
  return createHash("sha256").update(opaque, "utf8").digest("hex");
}

/** 谱系克隆的稳定路径（按槽键 + 代数）；`git clone --shared --no-checkout` 的目标。 */
export function consultLineageClonePath({ workspace, keyHash, branch }) {
  const name = CLONE_NAME_FOR_BRANCH(keyHash, branch);
  return { name, branch: BRANCH_OF_CLONE(name), path: join(resolve(workspace), ".wao-worktrees", name) };
}

/** 目录名是否谱系克隆形状（回收计划用它把谱系克隆从通用空壳面里摘出来）。 */
export function isConsultLineageCloneName(name) {
  return typeof name === "string" && CONSULT_CLONE_NAME_RE.test(name);
}

/** 当前轮冻结的提交 SHA（40/64 位小写十六进制；不含其它形状）。 */
export function isConsultTargetSha(value) {
  return typeof value === "string" && SHA_RE.test(value);
}

/**
 * 读源工作区当前的 HEAD 作本轮目标提交（会审开始时冻结一次，整场会审共用）。
 * 非 Git 工作区/读不出 → null（调用方按 frozen_head_unavailable 降级，不猜）。
 * @param {string} workspaceRoot
 * @param {Function} [execFn] 测试缝
 */
export function readWorkspaceHeadSha(workspaceRoot, execFn = execFileSync) {
  try {
    const sha = String(execFn("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: resolve(workspaceRoot),
      env: gitChildEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    })).trim();
    return isConsultTargetSha(sha) ? sha : null;
  } catch {
    return null;
  }
}

// ===== 槽存储（独立目录/锁；不碰 lead_workspace 与 run_lineage） =====

function consultStoreDir(runDir) {
  return join(runDir, CONSULT_LINEAGE_STORE_DIR);
}

function validateEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  if (typeof entry.rootConsultId !== "string" || !CONSULT_ID_RE.test(entry.rootConsultId)) return null;
  if (!Number.isInteger(entry.branch) || entry.branch < 1) return null;
  if (typeof entry.runId !== "string" || entry.runId.length === 0
    || !RUN_ID_RE.test(entry.runId) || /^[.-]/.test(entry.runId)) return null;
  if (!Number.isFinite(entry.updatedAt) || entry.updatedAt < 0) return null;
  if (typeof entry.consultId !== "string" || !CONSULT_ID_RE.test(entry.consultId)) return null;
  if (!Number.isInteger(entry.round) || entry.round < 1) return null;
  if (entry.state !== undefined && entry.state !== "active" && entry.state !== "retired") return null;
  if (entry.clone != null) {
    const c = entry.clone;
    if (typeof c !== "object" || typeof c.path !== "string" || c.path.length === 0
      || typeof c.branch !== "string" || c.branch.length === 0
      || typeof c.runId !== "string" || c.runId.length === 0) return null;
  }
  return entry;
}

/** 读一个槽：ENOENT = 没有；其余读/解析/形状错误 = 损坏（返回 {damaged:true}）。 */
async function readSlotFile(filePath, io) {
  let raw;
  try {
    raw = await io.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    return { damaged: true };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { damaged: true };
  }
  const entry = validateEntry(parsed);
  return entry ?? { damaged: true };
}

async function writeSlot(store, keyHash, entry) {
  await store.io.mkdir(store.dir, { recursive: true });
  const target = join(store.dir, `${keyHash}.json`);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    await store.io.writeFile(tmp, JSON.stringify(entry), "utf8");
    await store.io.rename(tmp, target);
  } catch (error) {
    await store.io.unlink(tmp).catch(() => {});
    throw error;
  }
}

/**
 * 谱系槽存储（可注入 io 供测试；运行时缺省真实文件系统）。
 * 槽目录 `<runDir>/.consult-lineage/`，锁目录其下 `.locks/`。
 */
export function createConsultLineageStore(runDir, ioOverrides) {
  const io = { ...NODE_IO, ...(ioOverrides ?? {}) };
  const dir = consultStoreDir(runDir);
  return {
    dir,
    lockDir: join(dir, ".locks"),
    io,
    async readEntry(keyHash) {
      return readSlotFile(join(dir, `${keyHash}.json`), io);
    },
    async writeEntry(keyHash, entry) {
      await writeSlot(this, keyHash, entry);
    },
    async deleteEntry(keyHash) {
      await io.unlink(join(dir, `${keyHash}.json`)).catch((error) => {
        if (error?.code !== "ENOENT") throw error;
      });
    },
    /** 读出全部槽（回收计划用；读不出的文件按损坏跳过，不猜）。 */
    async listEntries() {
      let names;
      try {
        names = await io.readdir(dir);
      } catch {
        return [];
      }
      const out = [];
      for (const name of names) {
        const m = /^([0-9a-f]{64})\.json$/.exec(name);
        if (!m) continue;
        const entry = await readSlotFile(join(dir, name), io);
        if (entry && entry.damaged !== true) out.push({ keyHash: m[1], entry });
      }
      return out;
    },
  };
}

/** 与 sessionReuse 同形状的 per-key 跨进程锁（open wx + 陈旧锁清理 + 超时）。 */
async function withSlotLock(store, keyHash, fn, { noWrite } = {}) {
  const io = store.io ?? NODE_IO;
  const existedBefore = async (p) => {
    try { await io.stat(p); return true; } catch { return false; }
  };
  const slotDirExisted = await existedBefore(store.dir);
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
    for (;;) {
      try {
        handle = await io.open(lockPath, "wx");
      } catch (error) {
        if (error?.code === "ENOENT") {
          if (Date.now() - start > LOCK_TIMEOUT_MS) {
            throw new Error(`consultLineage: timed out waiting for lineage lock (key ${keyHash.slice(0, 8)})`);
          }
          await io.mkdir(store.lockDir, { recursive: true });
          continue;
        }
        if (error?.code !== "EEXIST") throw error;
        try {
          const raw = await io.readFile(lockPath, "utf8");
          const data = JSON.parse(raw);
          if (Date.now() - Number(data.ts) > LOCK_STALE_MS) {
            await io.unlink(lockPath).catch(() => {});
          }
        } catch { /* 读不出就交给超时 */ }
        if (Date.now() - start > LOCK_TIMEOUT_MS) {
          throw new Error(`consultLineage: timed out waiting for lineage lock (key ${keyHash.slice(0, 8)})`);
        }
        await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
        continue;
      }
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf8");
      } catch (error) {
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

// ===== 父轮事实（转录 SSOT） =====

/**
 * 读父轮转录事实。转录缺失/不可读 → {present:false, reason:"transcript_unreadable"}；
 * 否则投影终态、是否 fulfilled 终态、停止是否已核验、provider 会话是否可寻址。
 */
async function readParentFacts(runDir, parentRunId, readTranscriptFn) {
  let events;
  try {
    events = await readTranscriptFn(resolveTranscriptPath(resolve(runDir), parentRunId));
  } catch {
    return { present: false, reason: "transcript_unreadable" };
  }
  if (!Array.isArray(events) || events.length === 0) {
    return { present: false, reason: "transcript_empty" };
  }
  const bound = events.filter((e) => e && e.runId === parentRunId);
  // findState 是 last-wins；与 sessionReuse 相同的绑定过滤纪律。
  const state = findState(bound);
  const stopVerified = bound.some((e) => e.type === "run.stop_verified");
  let providerSessionId = null;
  try {
    providerSessionId = resolvePriorProviderSessionIdFromEvents(events, parentRunId);
  } catch {
    providerSessionId = null; // 缺失/损坏 = 明确不可续接（开新会话），不是"不确定"
  }
  return {
    present: true,
    state: typeof state === "string" ? state : null,
    terminal: TERMINAL_STATES.includes(state),
    completed: state === "completed",
    stopVerified,
    providerSessionId,
  };
}

// ===== 认领（核心决策矩阵） =====

function firstTurnRouting(input, branch) {
  return {
    mode: CONSULT_LINEAGE_MODE,
    opaqueUuid: deriveConsultLineageOpaqueUuid({ ...input, branch }),
    turn: "first",
  };
}

function resumeRouting(input, branch, priorRunId) {
  return {
    mode: CONSULT_LINEAGE_MODE,
    opaqueUuid: deriveConsultLineageOpaqueUuid({ ...input, branch }),
    turn: "resume",
    priorRunId,
  };
}

/**
 * 决定一个会审席位本轮的 provider 会话路由，并在锁内认领槽位。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.workspace 已证明的源工作区根（会审目标）
 * @param {string} input.rootConsultId 谱系首轮 consultId
 * @param {string} input.seatAgentId 席位 agentId
 * @param {string} input.laneFingerprint 实际车道内容指纹
 * @param {string} input.roleSha256 角色正文 sha256（无角色="none"）
 * @param {string} input.consultId 本场 consultId
 * @param {number} input.round 本场轮次
 * @param {string} input.runId 本席即将派发的 runId（调用方生成）
 * @param {string} [input.parentRunId] follows 记录里同名席位的 runId
 * @param {string} [input.parentConsultId] 被跟那场的 consultId
 * @param {number} [input.parentRound] 被跟那场的轮次
 * @param {string} [input.parentTargetSha] 被跟那场冻结的 SHA
 * @param {boolean} [input.fresh=false]
 * @param {{supportsSessionReuse:boolean, unavailableReason:string|null, canResume:Function|null}} input.backend
 * @param {object} [input.store]
 * @param {number} [input.now]
 * @param {Function} [input.readTranscriptFn]
 * @returns {Promise<object>} 路由结果（见 CONSULT_LINEAGE_ROUTE_KINDS）
 */
export async function resolveConsultSeatTurn({
  runDir, workspace, rootConsultId, seatAgentId, laneFingerprint, roleSha256,
  consultId, round, runId, parentRunId = null, parentConsultId = null, parentRound = null,
  parentTargetSha = null, fresh = false, backend = {}, store, now, readTranscriptFn = readTranscript,
}) {
  const base = canonicalConsultLineageInput({
    rootConsultId, workspace, agentId: seatAgentId, laneFingerprint, roleSha256,
  });
  const slot = store ?? createConsultLineageStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  const keyHash = deriveConsultLineageKeyHash(base);
  const parent = parentRunId
    ? { runId: parentRunId, consultId: parentConsultId ?? null, round: parentRound ?? null }
    : null;

  const claimSlot = async (entry, branch) => {
    const nextEntry = {
      rootConsultId,
      branch,
      runId,
      consultId,
      round,
      updatedAt: clock,
      state: "active",
      clone: entry && entry.branch === branch && entry.clone ? entry.clone : null,
    };
    await slot.writeEntry(keyHash, nextEntry);
    return nextEntry;
  };

  return withSlotLock(slot, keyHash, async () => {
    const read = await slot.readEntry(keyHash);
    const damaged = read != null && read.damaged === true;
    const entry = damaged ? null : read;
    const claimToken = (branch) => ({ keyHash, runId, branch, previousEntry: entry });

    // 1. 显式 fresh：无视父轮开新支（全新 provider 会话）。
    if (fresh) {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "fresh_requested");
      return {
        kind: entry ? "fresh" : "first",
        route: entry ? "fresh" : "first",
        branch,
        keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "fresh_requested" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }

    // 2. 没有点名父轮：首轮 / 新席位 / follows 里没有同名席位。
    if (parentRunId === null) {
      const branch = (entry?.branch ?? 0) + 1;
      const reason = damaged || (entry && entry.runId !== runId) ? "slot_unusable" : "no_parent_round";
      const next = await claimSlot(entry, branch, reason);
      return {
        kind: entry ? "fresh" : "first",
        route: entry ? "fresh" : "first",
        branch,
        keyHash,
        routing: firstTurnRouting(base, branch),
        // 槽损坏时如实说槽不可用；否则这就是正常的首轮（无父轮可点）。
        resumeOff: { reason: damaged ? "slot_unusable" : "no_parent_round" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }

    // 3. 点名了父轮：先核父轮事实。
    if (damaged) {
      // 槽记录损坏：不静默续接（归属证据不可信），新开一支并如实记原因。
      const branch = 1;
      const next = await claimSlot(null, branch);
      return {
        kind: "fresh", route: "fresh", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "slot_unusable" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    const parentFacts = await readParentFacts(runDir, parentRunId, readTranscriptFn);
    if (!parentFacts.present) {
      return { kind: "resume_uncertain", reason: "parent_transcript_unreadable", parent };
    }
    if (!parentFacts.terminal) {
      // 父轮还在跑：不并发驱动同一会话，零进程。
      return { kind: "busy", activeRunId: parentRunId, parent };
    }
    if (parentFacts.state !== "completed") {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "parent_not_completed");
      return {
        kind: entry ? "fresh" : "first",
        route: entry ? "fresh" : "first",
        branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "parent_not_completed" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    if (!parentFacts.stopVerified) {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "parent_stop_unverified");
      return {
        kind: entry ? "fresh" : "first",
        route: entry ? "fresh" : "first",
        branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "parent_stop_unverified" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    // 槽归属：父轮必须是该槽的最后一轮。
    if (entry === null) {
      const branch = 1;
      const next = await claimSlot(null, branch, "parent_not_last_round");
      return {
        kind: "first", route: "first", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "parent_not_last_round" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    if (entry.rootConsultId !== rootConsultId) {
      // 同一键指向另一个谱系的槽：归属证据冲突，不自动重发。
      return { kind: "resume_uncertain", reason: "slot_ownership_conflict", parent };
    }
    if (entry.runId !== parentRunId) {
      // 槽的最后一轮已经是别的轮次：父轮已被续过 / 或另一场并发认领。
      const ownerFacts = await readParentFacts(runDir, entry.runId, readTranscriptFn);
      if (!ownerFacts.present) {
        return { kind: "resume_uncertain", reason: "slot_owner_transcript_unreadable", parent };
      }
      if (!ownerFacts.terminal) {
        return { kind: "busy", activeRunId: entry.runId, parent };
      }
      if (entry.consultId === parentConsultId) {
        // 同一场会审里另一个席位重复引用同一父轮（或重放）：归属证据冲突。
        return { kind: "resume_uncertain", reason: "parent_referenced_twice", parent };
      }
      return { kind: "parent_superseded", activeRunId: entry.runId, parent };
    }
    if (!parentFacts.providerSessionId) {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "parent_has_no_provider_session");
      return {
        kind: "fresh", route: "fresh", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "parent_has_no_provider_session" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    // 父轮缺冻结 SHA：给不出两版对照，开新会话（不冒充续接）。
    if (!isConsultTargetSha(parentTargetSha)) {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "parent_missing_target_sha");
      return {
        kind: "fresh", route: "fresh", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "parent_missing_target_sha" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    // 后端能力/环境条件。
    if (backend?.supportsSessionReuse !== true) {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "backend_unsupported");
      return {
        kind: "fresh", route: "fresh", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "backend_unsupported" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    if (typeof backend?.unavailableReason === "string" && backend.unavailableReason.length > 0) {
      const reason = backend.unavailableReason === "token_required"
        ? "claude_token_mode_off"
        : "backend_unsupported";
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, reason);
      return {
        kind: "fresh", route: "fresh", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }
    if (typeof backend?.canResume === "function" && backend.canResume(parentFacts.providerSessionId) !== true) {
      const branch = (entry?.branch ?? 0) + 1;
      const next = await claimSlot(entry, branch, "session_unaddressable");
      return {
        kind: "fresh", route: "fresh", branch, keyHash,
        routing: firstTurnRouting(base, branch),
        resumeOff: { reason: "session_unaddressable" },
        claim: { ...claimToken(branch), nextEntry: next },
      };
    }

    // 4. 续接：同一代数、同一 uuid，槽位改记本轮 runId。
    const branch = Math.max(1, Number.isInteger(entry.branch) ? entry.branch : 1);
    const next = {
      rootConsultId, branch, runId, consultId, round, updatedAt: clock,
      state: "active",
      clone: entry.clone ?? null,
    };
    await slot.writeEntry(keyHash, next);
    return {
      kind: "resumed",
      route: "resumed",
      branch,
      keyHash,
      routing: resumeRouting(base, branch, parentRunId),
      parent,
      // 续接轮的克隆必须已被上一轮记录（核验归属用）。
      clone: entry.clone ?? null,
      claim: { ...claimToken(branch), nextEntry: next },
    };
  }, { noWrite: (r) => r.kind === "busy" || r.kind === "parent_superseded" || r.kind === "resume_uncertain" });
}

/**
 * 续接前克隆不可用时换新支：锁内核对槽仍是本轮的认领，代数 +1，槽改记新支
 * （克隆记录清空，等 attach 新克隆）。返回新的 first 路由。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {{keyHash:string, runId:string}} input.claim
 * @param {{rootConsultId:string, workspace:string, seatAgentId:string,
 *          laneFingerprint:string, roleSha256:string}} input.base 与认领同一个键材料
 * @param {string} [input.reason]
 * @param {object} [input.store]
 * @param {number} [input.now]
 * @returns {Promise<{branch:number, routing:object} | null>} null = 槽已不属本轮（不覆盖别人）
 */
export async function switchConsultSeatToFresh({
  runDir, claim, base, reason = "clone_unusable", store, now,
}) {
  assertConsultSeatClaim(claim);
  const keyInput = canonicalConsultLineageInput(base);
  if (!CONSULT_RESUME_OFF_REASONS.includes(reason)) {
    throw new Error(`consultLineage: resumeOff reason outside the closed set: ${JSON.stringify(reason)}`);
  }
  const keyHash = deriveConsultLineageKeyHash(keyInput);
  if (keyHash !== claim.keyHash) {
    throw new Error("consultLineage: claim key does not match the supplied key material");
  }
  const slot = store ?? createConsultLineageStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  return withSlotLock(slot, claim.keyHash, async () => {
    const current = await slot.readEntry(claim.keyHash);
    if (!current || current.damaged === true || current.runId !== claim.runId) return null;
    const branch = current.branch + 1;
    await slot.writeEntry(claim.keyHash, {
      ...current, branch, updatedAt: clock, state: "active", clone: null,
    });
    return { branch, routing: firstTurnRouting(keyInput, branch) };
  });
}

/**
 * 把已核验/已建好的克隆记进槽（锁内核对槽仍属本轮 runId；别人的认领不碰）。
 * @returns {Promise<boolean>}
 */
export async function attachConsultSeatClone({ runDir, claim, clone, store }) {
  assertConsultSeatClaim(claim);
  if (!clone || typeof clone.path !== "string" || typeof clone.branch !== "string"
    || typeof clone.runId !== "string") {
    throw new Error("consultLineage: clone descriptor requires {path, branch, runId}");
  }
  const slot = store ?? createConsultLineageStore(runDir);
  return withSlotLock(slot, claim.keyHash, async () => {
    const current = await slot.readEntry(claim.keyHash);
    if (!current || current.damaged === true || current.runId !== claim.runId) return false;
    await slot.writeEntry(claim.keyHash, {
      ...current,
      clone: { path: clone.path, branch: clone.branch, runId: clone.runId },
    });
    return true;
  });
}

/** 派发未成立：把槽恢复成认领前的条目（没有就删）。绝不覆盖更新的认领。 */
export async function releaseConsultSeatClaim({ runDir, claim, store }) {
  assertConsultSeatClaim(claim);
  const slot = store ?? createConsultLineageStore(runDir);
  return withSlotLock(slot, claim.keyHash, async () => {
    const current = await slot.readEntry(claim.keyHash);
    if (!current || current.damaged === true || current.runId !== claim.runId) return false;
    if (claim.previousEntry && typeof claim.previousEntry.runId === "string") {
      await slot.writeEntry(claim.keyHash, claim.previousEntry);
    } else {
      await slot.deleteEntry(claim.keyHash);
    }
    return true;
  });
}

// ===== 克隆的建立与更新 =====

function runGit(args, cwd, execFn) {
  return String(execFn("git", args, {
    cwd,
    env: gitChildEnv(),
    encoding: "utf8",
    stdio: "pipe",
    windowsHide: true,
  }));
}

function cloneGitDirPresent(clonePath) {
  try {
    return lstatSync(join(clonePath, ".git")).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 首轮：在谱系稳定路径建私有克隆并检出目标 SHA。已存在且是本谱系分支的克隆
 * 直接复用（幂等重试）；不同形状的残留目录不删，换新支由调用方决定。
 *
 * @returns {Promise<{ok:true, path:string, branch:string, baseCommit:string} | {ok:false, reason:string}>}
 */
export async function ensureConsultLineageClone({
  workspace, keyHash, branch, targetSha, createFn = createReadOnlyClone, execFn = execFileSync,
}) {
  if (!isConsultTargetSha(targetSha)) return { ok: false, reason: "head_mismatch" };
  const clone = consultLineageClonePath({ workspace, keyHash, branch });
  if (cloneGitDirPresent(clone.path)) {
    // 幂等重试：残留克隆必须是本谱系分支且已对准目标 SHA；否则就地切一次，
    // 切不成就换新支（调用方决定，目录保留）。
    try {
      const head = runGit(["rev-parse", "HEAD"], clone.path, execFn).trim();
      if (head !== targetSha) {
        runGit(["checkout", "-q", "-B", clone.branch, targetSha], clone.path, execFn);
      }
      const after = runGit(["rev-parse", "HEAD"], clone.path, execFn).trim();
      if (after !== targetSha) return { ok: false, reason: "head_mismatch" };
      return { ok: true, path: clone.path, branch: clone.branch, baseCommit: targetSha, reused: true };
    } catch {
      return { ok: false, reason: "missing_clone" };
    }
  }
  try {
    const created = await createFn(workspace, clone.name, { commitish: targetSha });
    return { ok: true, path: created.path, branch: created.branch, baseCommit: created.baseCommit };
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
}

/**
 * 续接轮：核验克隆归属并把它更新到本轮目标 SHA。
 *
 * 顺序（任何一步失败即返回具名原因，克隆目录原样保留）：
 *   1. 槽里记录的路径/runId/分支必须是这个克隆（not_owned）
 *   2. 克隆目录仍在且是真克隆（missing_clone）
 *   3. `git status --porcelain` 为空（dirty）
 *   4. 从**已核验的源路径**按 SHA 精确 fetch（不用 origin/main：源仓 detached 时
 *      取不到新提交）；源仓对象缺失 → object_missing
 *   5. 切到 WAO 管理分支并对准 SHA（不留在 detached HEAD 上）
 *   6. 复核实际 HEAD === 目标 SHA（head_mismatch）
 *
 * @param {object} input
 * @param {string} input.workspace 源工作区（已证明）
 * @param {string} input.clonePath
 * @param {string} input.cloneBranch
 * @param {string} input.targetSha
 * @param {{path:string, branch:string, runId:string}|null} input.slotClone 槽里记的克隆
 * @param {{present:boolean, terminal:boolean, completed:boolean, stopVerified:boolean}} input.parent
 * @param {Function} [input.execFn] 测试缝（缺省 execFileSync）
 * @returns {Promise<{ok:true, path:string, branch:string, baseCommit:string} | {ok:false, reason:string}>}
 */
export async function updateConsultLineageClone({
  workspace, clonePath, cloneBranch, targetSha, slotClone, parent, execFn = execFileSync,
}) {
  if (!slotClone || typeof slotClone !== "object"
    || slotClone.path !== clonePath
    || typeof slotClone.runId !== "string" || slotClone.runId.length === 0
    || slotClone.branch !== cloneBranch) {
    return { ok: false, reason: "not_owned" };
  }
  if (!isConsultTargetSha(targetSha)) return { ok: false, reason: "head_mismatch" };
  if (!parent || parent.present !== true || parent.terminal !== true
    || parent.completed !== true || parent.stopVerified !== true) {
    return { ok: false, reason: "not_owned" };
  }
  if (!cloneGitDirPresent(clonePath)) return { ok: false, reason: "missing_clone" };
  let status;
  try {
    status = runGit(["--no-optional-locks", "status", "--porcelain"], clonePath, execFn);
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
  if (status.trim().length > 0) return { ok: false, reason: "dirty" };
  // 按 SHA 精确 fetch：`git fetch <source> <sha>` 的第一请求就是目标提交本身。
  try {
    runGit(["fetch", "--no-tags", "--quiet", "--", workspace, targetSha], clonePath, execFn);
  } catch {
    // fetch 失败分两种：源仓已经没有这个对象（源仓清过对象）→ object_missing；
    // 否则（协议不允许按 SHA want 等）→ 试一次源仓 HEAD 的可达拉取，再核对象。
    let sourceHasObject = true;
    try {
      runGit(["cat-file", "-e", `${targetSha}^{commit}`], workspace, execFn);
    } catch {
      sourceHasObject = false;
    }
    if (!sourceHasObject) return { ok: false, reason: "object_missing" };
    try {
      runGit(["fetch", "--no-tags", "--quiet", "--", workspace, "HEAD"], clonePath, execFn);
      runGit(["cat-file", "-e", `${targetSha}^{commit}`], clonePath, execFn);
    } catch {
      return { ok: false, reason: "fetch_failed" };
    }
  }
  try {
    runGit(["checkout", "-q", "-B", cloneBranch, targetSha], clonePath, execFn);
  } catch {
    return { ok: false, reason: "checkout_failed" };
  }
  let head;
  try {
    head = runGit(["rev-parse", "HEAD"], clonePath, execFn).trim();
  } catch {
    return { ok: false, reason: "head_mismatch" };
  }
  if (head !== targetSha) return { ok: false, reason: "head_mismatch" };
  return { ok: true, path: clonePath, branch: cloneBranch, baseCommit: targetSha };
}

// ===== 续接轮提示结构（为了缓存只追加一条新消息） =====

/**
 * 续接轮提示（单一消息）。按顺序恰好三块：
 *   1. 控制面生成的只读合同重述（**必须**带——现行条款允许不带只读合同的重述结束
 *      只读模式，会审续接轮不能出现这种情况）；
 *   2. 上一轮 SHA 与本轮 SHA + 重新读取两版之间改过/删过/支撑上轮结论的文件，
 *      引用以本轮 SHA 为准；
 *   3. 本轮简报与视角（body 由调用方按同一构造给出）。
 * 不重发旧简报与旧答复；模型/推理档位/工具配置由派发面保持与首轮一致。
 *
 * @param {object} input
 * @param {string} input.previousSha
 * @param {string} input.currentSha
 * @param {string} input.body 本轮简报（含视角与固定会审合同后缀）
 * @param {Function} [input.readOnlyContractFn] 测试缝
 * @returns {string}
 */
export function buildConsultResumePrompt({
  previousSha, currentSha, body, readOnlyContractFn = composeReadOnlyExecutionContract,
}) {
  if (!isConsultTargetSha(previousSha) || !isConsultTargetSha(currentSha)) {
    throw new Error("consultLineage: resume prompt requires two canonical commit SHAs");
  }
  if (typeof body !== "string" || body.length === 0) {
    throw new Error("consultLineage: resume prompt body is required");
  }
  const contract = readOnlyContractFn();
  return [
    contract,
    "---",
    "【续接轮】",
    `上一轮审查的提交：${previousSha}`,
    `本轮审查的提交：${currentSha}`,
    `请先重新读取这两个提交之间改过、删过或支撑你上一轮结论的文件；本轮的一切引用以 ${currentSha} 为准。`,
    "上一轮任务书与你的上一轮答复不再重发。",
    "",
    body,
  ].join("\n");
}

// ===== 回收计划/执行（`wao worktree reclaim` 的 lineageClones 面） =====

/** 一个席位转录是否仍非终态（在跑）。读不出 = 不确定 → 视为在跑（保守）。 */
async function seatStillRunning(runId, runDir, readTranscriptFn) {
  if (typeof runId !== "string" || runId.length === 0) return true;
  let events;
  try {
    events = await readTranscriptFn(resolveTranscriptPath(resolve(runDir), runId));
  } catch {
    return true;
  }
  const state = findState(events.filter((e) => e && e.runId === runId));
  return !TERMINAL_STATES.includes(state);
}

/**
 * 谱系克隆的回收计划（独立于通用树分类；计划与执行共用同一判定）。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.workspace 源工作区（克隆所在仓）
 * @param {number} [input.now]
 * @param {Function} [input.readTranscriptFn]
 * @returns {Promise<{items: Array<object>, keep: number, reclaim: number}>}
 */
export async function planConsultLineageReclaim({
  runDir, workspace, now = Date.now, readTranscriptFn = readTranscript,
}) {
  const slot = createConsultLineageStore(runDir);
  const entries = await slot.listEntries();
  const items = [];
  let keep = 0;
  let reclaim = 0;
  const clock = now();
  for (const { keyHash, entry } of entries.sort((a, b) => a.keyHash.localeCompare(b.keyHash))) {
    const clonePath = entry.clone?.path ?? null;
    // 只处置落在本仓 .wao-worktrees 下、名字确为谱系克隆形状的目录。
    if (typeof clonePath !== "string" || !isValidConsultClonePath(clonePath, workspace)) {
      continue;
    }
    const cloneName = clonePath.slice(join(resolve(workspace), ".wao-worktrees").length + 1);
    const age = clock - entry.updatedAt;
    const running = await seatStillRunning(entry.runId, runDir, readTranscriptFn);
    const retired = entry.state === "retired";
    if (!retired && (running || !Number.isFinite(age) || age < CONSULT_LINEAGE_REUSE_MAX_AGE_MS)) {
      keep += 1;
      items.push({
        action: "keep",
        keyHash,
        clonePath,
        cloneName,
        cloneBranch: entry.clone?.branch ?? null,
        cloneRunId: entry.clone?.runId ?? null,
        rootConsultId: entry.rootConsultId,
        runId: entry.runId,
        lastUsedAt: entry.updatedAt,
        reason: running ? "seat_running" : "recently_used",
      });
      continue;
    }
    reclaim += 1;
    items.push({
      action: "reclaim",
      keyHash,
      clonePath,
      cloneName,
      cloneBranch: entry.clone?.branch ?? null,
      cloneRunId: entry.clone?.runId ?? null,
      rootConsultId: entry.rootConsultId,
      runId: entry.runId,
      lastUsedAt: entry.updatedAt,
      reason: retired ? "retired" : "idle",
    });
  }
  return { items, keep, reclaim };
}

/**
 * apply 一条谱系克隆回收项：先在同一把槽锁下重新核对最后使用时间、认领状态与
 * 归属，把槽标为 retired 落盘，再删目录。删除失败保持 retired（下次计划重试）。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {object} input.item planConsultLineageReclaim 的 reclaim 项
 * @param {number} [input.now]
 * @param {Function} [input.readTranscriptFn]
 * @param {Function} [input.removeFn] 测试缝（缺省 removeReadOnlyClone）
 * @returns {Promise<{outcome:"deleted"|"skipped"|"delete_failed", reason?:string}>}
 */
export async function applyConsultLineageReclaim({
  runDir, item, now = Date.now, readTranscriptFn = readTranscript,
  removeFn = removeReadOnlyClone,
}) {
  if (!item || typeof item.keyHash !== "string" || typeof item.clonePath !== "string") {
    return { outcome: "skipped", reason: "bad_item" };
  }
  const slot = createConsultLineageStore(runDir);
  const clock = now();
  let retired = null;
  try {
    retired = await withSlotLock(slot, item.keyHash, async () => {
      const entry = await slot.readEntry(item.keyHash);
      if (!entry || entry.damaged === true) return { skip: "slot_gone" };
      if (entry.clone?.path !== item.clonePath) return { skip: "ownership_changed" };
      const age = clock - entry.updatedAt;
      if (entry.state !== "retired"
        && (!Number.isFinite(age) || age < CONSULT_LINEAGE_REUSE_MAX_AGE_MS)) {
        return { skip: "recently_used" };
      }
      if (await seatStillRunning(entry.runId, runDir, readTranscriptFn)) {
        return { skip: "seat_running" };
      }
      await slot.writeEntry(item.keyHash, {
        ...entry, state: "retired", updatedAt: clock, clone: entry.clone ?? null,
      });
      return { retiredEntry: { ...entry, state: "retired", updatedAt: clock } };
    });
  } catch {
    return { outcome: "skipped", reason: "slot_lock_failed" };
  }
  if (retired?.skip) return { outcome: "skipped", reason: retired.skip };
  try {
    removeFn(item.clonePath);
  } catch {
    return { outcome: "delete_failed" };
  }
  // removeReadOnlyClone 不抛错也不返回结果：以目录是否仍在为准（同 removeWorktree
  // 的"不抛错≠已删除"纪律），仍在 → delete_failed（槽保持 retired，可重试）。
  if (cloneGitDirPresent(item.clonePath)) return { outcome: "delete_failed" };
  return { outcome: "deleted" };
}

// ===== 会审席 runId（与 RunManager 同形；槽必须先知道本轮 runId） =====

/**
 * 生成会审席 runId（形状与 RunManager/runDispatch 相同）。调用方把它交给
 * dispatchRun 的 runId 参数，先认领槽再派发。
 * @param {number} [now]
 * @param {Function} [suffixFn] 测试缝
 */
export function generateConsultSeatRunId(now = Date.now, suffixFn) {
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, "");
  const suffix = typeof suffixFn === "function" ? suffixFn() : randomBytes(4).toString("hex").slice(0, 6);
  return `run_${stamp}${suffix}`;
}

/** 槽位 token 校验（跨模块调用时的固定错误）。 */
export function assertConsultSeatClaim(claim) {
  if (!claim || typeof claim !== "object"
    || typeof claim.keyHash !== "string" || claim.keyHash.length !== 64
    || typeof claim.runId !== "string" || claim.runId.length === 0) {
    throw new Error("consultLineage: invalid seat claim token");
  }
  return claim;
}

/** 目录/分支形状校验（回收项；损坏的计划项拒绝执行）。 */
export function isValidConsultClonePath(clonePath, workspace) {
  if (typeof clonePath !== "string" || typeof workspace !== "string") return false;
  if (!isConsultLineageCloneName(basename(clonePath))) return false;
  const root = join(resolve(workspace), ".wao-worktrees");
  // Windows 盘符/大小写与分隔符写法不同仍是同一目录（与 proveWorkspace 相同的
  // 平台大小写折叠纪律）；克隆必须是 .wao-worktrees 的直接子目录。
  const fold = (x) => (process.platform === "win32" ? x.toLowerCase() : x);
  return fold(dirname(clonePath)) === fold(root);
}
