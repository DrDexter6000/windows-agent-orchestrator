// src/application/consultLineage.js
//
// 第 163 批（TD-371）：会审席位默认续接自己上一轮的 provider 会话（路由 consult_lineage）。
//
// 本模块是这条路由的唯一定义处：键派生、独立的槽存储与锁、认领矩阵、谱系克隆的
// 归属证明/更新、回收计划与执行、续接轮提示。每席怎么接线（能力判定 → 认领 →
// 克隆 → 派发）见 consultSeatRoute.js；会审服务只调它。
//
// 谱系键 = 谱系首轮 consultId + 规范化源工作区 + 席位 agentId + 车道内容指纹 + 角色
// 正文 sha。键经 sha256 派生不透明 UUID v4（唯一交给 provider 的标识）；槽文件名是
// UUID 的 sha256。槽里**不存**克隆的路径与分支：它们一律由 runDir + 槽键 + 代数推导
// （consultLineageClonePath），槽只记"这一代建过克隆"和这条谱系的源工作区（回收时核对
// 克隆的 origin 用）。
//
// 认领矩阵（续接必须点名父轮 = follows 那场会审里同名席位的 runId；全部在槽锁内判定）：
//   槽读不出（除不存在/损坏外的 I/O 错）  → resume_uncertain（零进程，不动槽）
//   无 follows / 席位不在被跟记录里        → 首轮（新槽或新一代）
//   fresh:true                             → 新一代（全新 provider 会话）
//   槽的最后一轮不是父轮                   → 槽主在跑/未启动 → busy；槽主已终态 → parent_superseded
//                                            （先于"退役"判定：跟随已被消费的父轮，哪怕那一代已退役）
//   槽归属冲突 / 绑定证据损坏 / 转录读不出 → resume_uncertain（不自动重发）
//   退役代 / 父轮失败/停止未核验/无绑定/缺 SHA 等 → 新一代 + 具名 resumeOff 原因
//   其余                                   → resumed（同代同 uuid，槽改记本轮）
//   busy / parent_superseded / resume_uncertain 零进程、不改槽。
//
// 克隆：放在 WAO 自己的目录 `<runDir>/.consult-lineage/clones/consult-<key16>-b<代数>`
// （与槽记录同处，不在被审仓里：不依赖源仓的 `.wao-worktrees`、不让源仓多出未跟踪目录、
// 回收不受源根形态——主检出还是链接工作树——影响），跑完不删。续接前、在槽锁内逐步：
// 证明归属（runDir 下各段是真目录且无链接、git 顶层就是推导路径、当前分支就是推导出的
// WAO 分支、origin 恰一条且是源仓、HEAD 等于槽里记的上次检出 SHA）→ 干净 → 按 SHA 精确
// fetch → checkout -B WAO 分支 → 复核 HEAD。任一步失败：保留原目录，调用方换新代（新路径）
// 按首轮派发，回执写原因。
//
// 槽锁 = 按键命名的 Windows 命名管道独占锁（exclusiveLock.js）：进程退出即释放，没有锁文件。
// 锁名只取槽键前 16 位——克隆名里就有这 16 位，孤儿克隆（没有槽）与认领用的是同一把锁。
//
// 回收：直接扫上面那个目录（覆盖所有源根）。席位终态、停止已核验、最后一次使用**结束**
// 超过 24 小时的槽内克隆，以及"槽不再引用、且没有活着的运行"的孤儿克隆才进回收项；apply 在
// 同一把槽锁内重新核对、核对克隆身份、脏（或 HEAD 被动过）则先备份、标退役、删目录（成败按
// 整个目标还在不在判定）。判脏用通用回收的那个函数（computeTreeFingerprint + 索引清点），
// 由 worktreeReclaim 经 inspectCloneFn 注入——这里不另写一套。
//
// 威胁模型：要防的是意外、进程崩溃或被杀、并发竞争、席位在只读克隆里的误操作；不防有人故意
// 改造 WAO 状态目录里的对象（那样的人也能直接改转录），不加专门的守卫。
//
// Architectural contract:
//   - 不 import src/commands/*、src/mcp/*、MCP SDK、zod。
//   - provider-neutral：不按 backend 名分支。
//   - 键材料/路由信封绝不带原始工作区路径、agentId 或 provider session id。

import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, readFile, rename, unlink, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { TERMINAL_STATES, readTranscript, findState } from "../transcript.js";
import { resolveTranscriptPath, listTranscriptsDeep } from "../projectBuckets.js";
import { isValidCanonicalAgentId } from "../canonicalAgentId.js";
import { gitChildEnv } from "../delivery.js";
import { createReadOnlyClone, removeReadOnlyClone, findTreeLinkHazard, pathPresent, ensureRealDirectorySegments } from "../isolation.js";
import { withTransientRetryAsync } from "../atomicWriteSync.js";
import { ExclusiveLockTimeoutError, exclusiveLockName, withExclusiveLock } from "./exclusiveLock.js";
import {
  canonicalizeWorkspacePath,
  classifyProviderSessionBinding,
} from "./sessionReuse.js";

/** 路由模式：会审席谱系续接（SESSION_ROUTING_MODES 成员）。 */
export const CONSULT_LINEAGE_MODE = "consult_lineage";

/**
 * 每席本次路由结果（闭集）。first 与 fresh 都新开会话（first = 没有可续接的上一轮，
 * fresh = 显式 fresh 或上一代不可续）；后三者不起进程。
 */
export const CONSULT_LINEAGE_ROUTE_KINDS = Object.freeze([
  "resumed", "first", "fresh", "busy", "parent_superseded", "resume_uncertain",
]);

/** 按新会话模式启动的具名原因（闭集）——"没续接"，不是"续接失败"。 */
export const CONSULT_NEW_SESSION_REASONS = Object.freeze([
  "fresh_requested",            // 显式 fresh:true
  "no_parent_round",            // 没有 follows，或该席不在上一场记录里
  "parent_not_completed",       // 父轮终态不是 completed
  "parent_stop_unverified",     // 父轮终态已到，但停止未核验
  "parent_not_last_round",      // 槽里没有这个父轮的认领证据
  "parent_missing_target_sha",  // 父记录没有冻结 SHA（给不出两版对照）
  "parent_has_no_provider_session", // 父轮 completed 但明确没有 provider 会话绑定
  "backend_unsupported",        // 后端不声明 supportsSessionReuse / 环境条件不满足
  "claude_token_mode_off",      // 令牌模式缺席（续接目录无法跨轮稳定）
  "session_unaddressable",      // 后端判定取回的会话 id 不可用于续接
  "slot_unusable",              // 槽记录损坏，或克隆 HEAD 已不是槽里记的 SHA（被动过）：弃档换代
  "generation_retired",         // 这一代已被回收退役
  "identity_unresolved",        // 车道指纹/角色正文解不出
  "workspace_unresolved",       // 没有可证明的源工作区
  "frozen_head_unavailable",    // 源工作区 HEAD 冻结失败
  "clone_unusable",             // 谱系克隆证明/更新/建立失败（保留原目录，新路径首轮）
]);

/**
 * 没有可报告的 provider 会话关系的原因（闭集）：零派发（busy / parent_superseded /
 * resume_uncertain）、派发没成（dispatch_failed）、续接已请求但后端还没/没能确认。
 */
export const CONSULT_NO_SESSION_REASONS = Object.freeze([
  "busy", "parent_superseded", "resume_uncertain", "dispatch_failed",
  "resume_awaiting_confirmation", // 已派发续接，后端尚未确认接回同一会话
  "resume_rejected",              // 后端拒绝/失败，没有确认
  "resume_unconfirmed",           // 续接未获证明（可能仍在跑；无绑定/绑定损坏/会话不一致/转录读不出）
]);

/** 回执 resumeOff.reason 的完整闭集（MCP schema 直接引用）。 */
export const CONSULT_RESUME_OFF_REASONS = Object.freeze([
  ...CONSULT_NEW_SESSION_REASONS, ...CONSULT_NO_SESSION_REASONS,
]);

/** 克隆更新失败原因（闭集；保留原目录，换新代）。 */
export const CONSULT_CLONE_UPDATE_REASONS = Object.freeze([
  "not_owned", "missing_clone", "dirty", "fetch_failed", "object_missing",
  "checkout_failed", "head_mismatch",
]);

/** 回收门槛：最后一次使用结束超过 24 小时且没有在跑的席位。 */
export const CONSULT_LINEAGE_REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 计划阶段克隆只读 git 核对（归属证明 + 判脏/索引清点）的并发上限（TD-404 第
 * 二步）：各克隆彼此独立，逐个串行是积压大时的主要耗时。 */
export const CONSULT_CLONE_CHECK_CONCURRENCY = 6;

export const CONSULT_LINEAGE_STORE_DIR = ".consult-lineage";
const CLONES_SUBDIR = "clones";

const CLONE_NAME_RE = /^consult-([0-9a-f]{16})-b(\d+)$/;
const RUN_ID_RE = /^[A-Za-z0-9_-]+$/;
const CONSULT_ID_RE = /^consult_[A-Za-z0-9_-]+$/;
const LANE_FP_RE = /^lane:[0-9a-f]{16}$/;
const ROLE_SHA_RE = /^(?:[0-9a-f]{64}|none)$/;
const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const STALE_CLAIM_MS = 5 * 60 * 1000; // 已认领但转录迟迟不出现：超过它按"不确定"处理

const NODE_IO = Object.freeze({
  readFile, writeFile, mkdir, rename, unlink, readdir,
});

const foldPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

// ===== 键派生（纯函数） =====

function canonicalInput({ rootConsultId, workspace, agentId, laneFingerprint, roleSha256 }) {
  if (typeof rootConsultId !== "string" || !CONSULT_ID_RE.test(rootConsultId)) {
    throw new Error("consultLineage: rootConsultId must be a consult_* id");
  }
  if (typeof workspace !== "string" || workspace.length === 0) {
    throw new Error("consultLineage: workspace (canonical source workspace) is required");
  }
  if (!isValidCanonicalAgentId(agentId)) throw new Error("consultLineage: agentId must be a valid canonical id");
  if (typeof laneFingerprint !== "string" || !LANE_FP_RE.test(laneFingerprint)) {
    throw new Error("consultLineage: laneFingerprint must be a lane:<16-hex> content fingerprint");
  }
  if (typeof roleSha256 !== "string" || !ROLE_SHA_RE.test(roleSha256)) {
    throw new Error("consultLineage: roleSha256 must be 64-hex or the explicit \"none\" marker");
  }
  return { rootConsultId, workspace: canonicalizeWorkspacePath(workspace), agentId, laneFingerprint, roleSha256 };
}

/**
 * 派生不透明 UUID v4。同一谱系席位同一代数跨轮稳定；不同席位/车道/角色/代数互相
 * 隔离。材料不含 provider id。
 */
export function deriveConsultLineageOpaqueUuid(input) {
  const c = canonicalInput(input);
  const branch = input?.branch ?? 1;
  if (!Number.isInteger(branch) || branch < 1) throw new Error("consultLineage: branch must be a positive integer");
  const material = `mode=${CONSULT_LINEAGE_MODE}\nroot=${c.rootConsultId}\nworkspace=${c.workspace}\nagent=${c.agentId}\n`
    + `laneFp=${c.laneFingerprint}\nroleSha=${c.roleSha256}\nbranch=${branch}`;
  const digest = createHash("sha256").update(material, "utf8").digest();
  digest[6] = (digest[6] & 0x0f) | 0x40;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** 槽位文件名：第 1 代 uuid 的 sha256（跨代数稳定）。 */
export function deriveConsultLineageKeyHash(input) {
  return createHash("sha256").update(deriveConsultLineageOpaqueUuid({ ...input, branch: 1 }), "utf8").digest("hex");
}

/** 谱系克隆的稳定路径与分支：只由 runDir + 槽键 + 代数推导。 */
export function consultLineageClonePath({ runDir, keyHash, branch }) {
  const name = `consult-${keyHash.slice(0, 16)}-b${branch}`;
  return {
    name,
    branch: `wao/${name}`,
    path: join(resolve(runDir), CONSULT_LINEAGE_STORE_DIR, CLONES_SUBDIR, name),
  };
}

/** 目录名是否谱系克隆形状。 */
export function isConsultLineageCloneName(name) {
  return typeof name === "string" && CLONE_NAME_RE.test(name);
}

/** 当前轮冻结的提交 SHA（40/64 位小写十六进制）。 */
export function isConsultTargetSha(value) {
  return typeof value === "string" && SHA_RE.test(value);
}

// ===== 槽存储（独立目录/锁；不碰 lead_workspace 与 run_lineage） =====
//
// 槽条目：{rootConsultId, workspace, branch, runId, consultId, round, updatedAt, state, clone, prior}
//   runId/updatedAt = 最后一次**认领**（陈旧认领判定用）；clone = {runId, head}|null（这一代
//   建过克隆；路径由推导得出；head = 最近一次检出的目标 SHA，续接更新前与回收删除前克隆的
//   HEAD 必须等于它，不等就是克隆被动过）；prior = 更早各代 [{branch, runId, state, clone}]，
//   保留它们是为了回收——换代后旧代的克隆仍要能被回收计划找到。

const validClone = (c) => c === null
  || (c && typeof c === "object" && typeof c.runId === "string" && isConsultTargetSha(c.head));

function validGen(g) {
  return g && typeof g === "object" && Number.isInteger(g.branch) && g.branch >= 1
    && typeof g.runId === "string" && RUN_ID_RE.test(g.runId)
    && (g.state === "active" || g.state === "retired")
    && validClone(g.clone);
}

function validateEntry(e) {
  if (!e || typeof e !== "object" || Array.isArray(e)) return null;
  if (typeof e.rootConsultId !== "string" || !CONSULT_ID_RE.test(e.rootConsultId)) return null;
  if (typeof e.workspace !== "string" || e.workspace.length === 0) return null;
  if (!Number.isInteger(e.branch) || e.branch < 1) return null;
  if (typeof e.runId !== "string" || !RUN_ID_RE.test(e.runId) || /^[.-]/.test(e.runId)) return null;
  if (!Number.isFinite(e.updatedAt) || e.updatedAt < 0) return null;
  if (typeof e.consultId !== "string" || !CONSULT_ID_RE.test(e.consultId)) return null;
  if (!Number.isInteger(e.round) || e.round < 1) return null;
  if (e.state !== "active" && e.state !== "retired") return null;
  if (!validClone(e.clone)) return null;
  if (!Array.isArray(e.prior) || !e.prior.every(validGen)) return null;
  return e;
}

/** 读一个槽：ENOENT = null；JSON/结构坏 = {damaged}；其他 I/O 错（EACCES/EBUSY…）= {ioError}。 */
async function readSlotFile(filePath, io) {
  let raw;
  try {
    raw = await io.readFile(filePath, "utf8");
  } catch (error) {
    return error?.code === "ENOENT" ? null : { ioError: true };
  }
  try {
    return validateEntry(JSON.parse(raw)) ?? { damaged: true };
  } catch {
    return { damaged: true };
  }
}

/**
 * 谱系槽存储（可注入 io 与重试参数供测试）。槽目录 `<runDir>/.consult-lineage/`（锁不在这里：见
 * exclusiveLock.js）。写（临时文件改名）与删（unlink）只对 EPERM/EBUSY 在限定预算内重试——杀毒/
 * 索引服务短暂占住文件时 Windows 会这样失败；规则与 atomicWriteSync.js 同一份（withTransientRetryAsync），
 * 其他错误码立即抛出，失败时删掉临时文件。
 */
export function createConsultLineageStore(runDir, ioOverrides, retryDeps) {
  const io = { ...NODE_IO, ...(ioOverrides ?? {}) };
  const dir = join(runDir, CONSULT_LINEAGE_STORE_DIR);
  return {
    dir,
    io,
    readEntry: (keyHash) => readSlotFile(join(dir, `${keyHash}.json`), io),
    async writeEntry(keyHash, entry) {
      await io.mkdir(dir, { recursive: true });
      const target = join(dir, `${keyHash}.json`);
      const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
      try {
        await io.writeFile(tmp, JSON.stringify(entry), "utf8");
        await withTransientRetryAsync(() => io.rename(tmp, target), retryDeps);
      } catch (error) {
        await io.unlink(tmp).catch(() => {});
        throw error;
      }
    },
    async deleteEntry(keyHash) {
      try {
        await withTransientRetryAsync(() => io.unlink(join(dir, `${keyHash}.json`)), retryDeps);
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    },
    /**
     * 全部槽。complete=false = 目录读不出（非"不存在"），或有槽读不出/损坏——此时不能据此断言
     * "没有任何槽引用某个克隆"（孤儿判定要看这个）。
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
        const entry = await readSlotFile(join(dir, name), io);
        if (entry === null) continue; // 读的瞬间已被删掉：等于没有
        if (entry.damaged === true || entry.ioError === true) complete = false;
        else entries.push({ keyHash: m[1], entry });
      }
      return { entries, complete };
    },
  };
}

/**
 * 槽锁的锁名：运行目录（槽目录的上一级；槽目录第一次认领时才建，所以不用它）的真实路径 + 槽键前 16
 * 位（克隆名里就有这 16 位——孤儿克隆与认领是同一把锁）。运行目录的不同写法（联接点别名、盘符大小写、
 * 斜杠方向）得到同一把锁；运行目录读不出真实路径就抛错（见 exclusiveLockName）。
 */
export function consultSlotLockName(store, lockKey) {
  return exclusiveLockName("consult-lineage-slot", dirname(store.dir), String(lockKey).slice(0, 16));
}

/**
 * 槽锁：按键命名的 Windows 命名管道独占锁（见 exclusiveLock.js）；认领、撤回、克隆建立/更新/
 * 登记、回收都经它。进程退出即释放；拿不到（超时）或锁名算不出来都 reject，调用方零派发。
 */
export async function withConsultSlotLock(store, lockKey, fn, opts) {
  return withExclusiveLock(consultSlotLockName(store, lockKey), fn, opts);
}

// ===== 转录事实 =====

/** 一条转录里本 run 的事实（纯函数，供读取与占用扫描共用）。 */
export function consultRunFactsFromEvents(events, runId) {
  const bound = events.filter((e) => e && e.runId === runId);
  if (bound.length === 0) return { status: "absent" };
  const state = findState(bound);
  let stopVerified = false;
  for (const e of bound) {
    if (e.type === "run.stop_verified") stopVerified = true;
    else if (e.type === "run.stop_unverified") stopVerified = false;
  }
  let lastTs = null;
  for (const e of bound) {
    const t = Date.parse(e.ts ?? "");
    if (Number.isFinite(t) && (lastTs === null || t > lastTs)) lastTs = t;
  }
  return {
    status: "ok",
    events,
    state: typeof state === "string" ? state : null,
    terminal: TERMINAL_STATES.includes(state),
    completed: state === "completed",
    stopVerified,
    started: bound.some((e) => e.type === "session.created"),
    lastTs,
    binding: classifyProviderSessionBinding(events, runId),
  };
}

/**
 * 读一个 run 的转录事实。读失败（非不存在）= unreadable；不存在/空 = absent；否则见
 * consultRunFactsFromEvents（终态、停止是否已核验——绑定的 stop_verified 之后没有更晚的
 * stop_unverified、最后一条事件时间、是否已建 provider 会话、会话绑定分类）。
 */
export async function readConsultRunFacts(runDir, runId, readTranscriptFn = readTranscript) {
  let events;
  try {
    events = await readTranscriptFn(resolveTranscriptPath(resolve(runDir), runId));
  } catch (error) {
    return error?.code === "ENOENT" ? { status: "absent" } : { status: "unreadable" };
  }
  if (!Array.isArray(events) || events.length === 0) return { status: "absent" };
  return consultRunFactsFromEvents(events, runId);
}

// ===== 认领（核心决策矩阵） =====

const routing = (input, branch, turn, priorRunId) => ({
  mode: CONSULT_LINEAGE_MODE,
  opaqueUuid: deriveConsultLineageOpaqueUuid({ ...input, branch }),
  turn,
  ...(turn === "resume" ? { priorRunId } : {}),
});

const genOf = (e) => ({ branch: e.branch, runId: e.runId, state: e.state, clone: e.clone });

/**
 * 决定一个会审席位本轮的 provider 会话路由，并在槽锁内认领。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.workspace 已证明的源工作区根
 * @param {string} input.rootConsultId 谱系首轮 consultId
 * @param {string} input.seatAgentId
 * @param {string} input.laneFingerprint
 * @param {string} input.roleSha256 角色正文 sha256（无角色 "none"）
 * @param {string} input.consultId 本场 consultId
 * @param {number} input.round
 * @param {string} input.runId 本席即将派发的 runId（先认领后派发）
 * @param {{runId:string, consultId:string|null, round:number|null}|null} [input.parent] follows 记录里同名席位
 * @param {string|null} [input.parentTargetSha] 被跟那场冻结的 SHA
 * @param {boolean} [input.fresh]
 * @param {{canResume?:Function|null}} [input.backend]
 * @returns {Promise<object>} 见 CONSULT_LINEAGE_ROUTE_KINDS；起进程的三种带 routing 与 claim
 */
export async function resolveConsultSeatTurn({
  runDir, workspace, rootConsultId, seatAgentId, laneFingerprint, roleSha256,
  consultId, round, runId, parent = null, parentTargetSha = null, fresh = false,
  backend = {}, store, now, readTranscriptFn = readTranscript,
}) {
  const base = canonicalInput({ rootConsultId, workspace, agentId: seatAgentId, laneFingerprint, roleSha256 });
  const slot = store ?? createConsultLineageStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  const keyHash = deriveConsultLineageKeyHash(base);

  return withConsultSlotLock(slot, keyHash, async () => {
    const read = await slot.readEntry(keyHash);
    const stub = (kind, reason) => ({ kind, reason, parent });
    // 其他 I/O 错：槽里到底有什么不知道，不能当"没有"处理——零派发。
    if (read?.ioError === true) return stub("resume_uncertain", "slot_io_error");
    const damaged = read?.damaged === true;
    const entry = damaged ? null : read;
    const record = (next) => slot.writeEntry(keyHash, next);
    const claim = (previous, nextEntry) => ({ keyHash, runId, previousEntry: previous, nextEntry });

    // 新一代：全新 provider 会话。旧代进 prior（回收仍找得到它的克隆）。
    // 槽损坏时旧代数不可知：代数取当前时间秒，保证与任何旧代的 uuid 不撞。
    const newGeneration = async (reason) => {
      const branch = damaged ? Math.max(2, Math.floor(clock / 1000)) : (entry?.branch ?? 0) + 1;
      const next = {
        rootConsultId, workspace: base.workspace, branch, runId, consultId, round, updatedAt: clock,
        state: "active", clone: null, prior: entry ? [...entry.prior, genOf(entry)] : [],
      };
      await record(next);
      return {
        kind: entry || damaged ? "fresh" : "first", branch, keyHash,
        routing: routing(base, branch, "first"),
        resumeOff: { reason },
        claim: claim(entry, next),
      };
    };

    if (fresh) return newGeneration("fresh_requested");
    if (parent === null) return newGeneration(damaged ? "slot_unusable" : "no_parent_round");
    if (damaged) return newGeneration("slot_unusable");
    if (entry === null) return newGeneration("parent_not_last_round");
    if (entry.rootConsultId !== rootConsultId) return stub("resume_uncertain", "slot_ownership_conflict");

    // 先判当前认领与父轮的关系（再看退役、再看父轮自己的状态）：父轮已被别人消费时，不论
    // 那一代是否已退役、父轮是否失败，都不能绕过"别人已认领"。
    const claimAge = clock - entry.updatedAt;
    const unstarted = (facts) => (facts.status === "absent"
      ? (claimAge < STALE_CLAIM_MS ? { kind: "busy", activeRunId: entry.runId, parent }
        : stub("resume_uncertain", "claim_unstarted_stale"))
      : null);
    if (entry.runId !== parent.runId) {
      const owner = await readConsultRunFacts(runDir, entry.runId, readTranscriptFn);
      if (owner.status === "unreadable") return stub("resume_uncertain", "slot_owner_transcript_unreadable");
      const wait = unstarted(owner);
      if (wait) return wait;
      if (!owner.terminal) return { kind: "busy", activeRunId: entry.runId, parent };
      return { kind: "parent_superseded", activeRunId: entry.runId, parent };
    }
    if (entry.state === "retired") return newGeneration("generation_retired");
    const pf = await readConsultRunFacts(runDir, parent.runId, readTranscriptFn);
    if (pf.status === "unreadable") return stub("resume_uncertain", "parent_transcript_unreadable");
    const wait = unstarted(pf);
    if (wait) return wait;
    if (!pf.terminal) return { kind: "busy", activeRunId: parent.runId, parent };
    if (!pf.completed) return newGeneration("parent_not_completed");
    if (!pf.stopVerified) return newGeneration("parent_stop_unverified");
    if (pf.binding.kind === "damaged") return stub("resume_uncertain", "binding_damaged");
    if (pf.binding.kind === "absent") return newGeneration("parent_has_no_provider_session");
    if (!isConsultTargetSha(parentTargetSha)) return newGeneration("parent_missing_target_sha");
    if (typeof backend?.canResume === "function" && backend.canResume(pf.binding.id) !== true) {
      return newGeneration("session_unaddressable");
    }

    const next = { ...entry, runId, consultId, round, updatedAt: clock, state: "active" };
    await record(next);
    return {
      kind: "resumed",
      branch: entry.branch,
      keyHash,
      routing: routing(base, entry.branch, "resume", parent.runId),
      parent,
      parentFacts: {
        present: true, terminal: pf.terminal, completed: pf.completed, stopVerified: pf.stopVerified,
        providerSessionId: pf.binding.id,
      },
      slotHasClone: entry.clone !== null,
      slotCloneHead: entry.clone?.head ?? null,
      claim: claim(entry, next),
    };
  });
}

/** 认领 token 校验（跨模块调用时的固定错误）。 */
export function assertConsultSeatClaim(claim) {
  if (!claim || typeof claim !== "object"
    || typeof claim.keyHash !== "string" || claim.keyHash.length !== 64
    || typeof claim.runId !== "string" || claim.runId.length === 0) {
    throw new Error("consultLineage: invalid seat claim token");
  }
  return claim;
}

/**
 * 续接前克隆不可用时换新代：锁内核对槽仍是本轮的认领，代数 +1；认领前的那一代连同
 * 它的克隆进 prior（保留回收记录）。返回 null = 槽已不属本轮（不覆盖别人）。
 */
export async function switchConsultSeatToFresh({ runDir, claim, base, store, now }) {
  assertConsultSeatClaim(claim);
  const keyInput = canonicalInput(base);
  if (deriveConsultLineageKeyHash(keyInput) !== claim.keyHash) {
    throw new Error("consultLineage: claim key does not match the supplied key material");
  }
  const slot = store ?? createConsultLineageStore(runDir);
  return withConsultSlotLock(slot, claim.keyHash, async () => {
    const current = await slot.readEntry(claim.keyHash);
    if (!current || current.damaged === true || current.ioError === true || current.runId !== claim.runId) return null;
    const previous = claim.previousEntry && !claim.previousEntry.damaged ? claim.previousEntry : current;
    const branch = current.branch + 1;
    const next = {
      ...current, branch, updatedAt: typeof now === "number" ? now : Date.now(), state: "active",
      clone: null, prior: [...current.prior, genOf(previous)],
    };
    await slot.writeEntry(claim.keyHash, next);
    return { branch, routing: routing(keyInput, branch, "first"), claim: { ...claim, nextEntry: next } };
  });
}

/**
 * 把"这一代建过克隆、检出在 head"记进槽（锁内核对槽仍属本轮 runId）。false = 槽已不属本轮。
 * head = 本轮目标 SHA：下次续接更新前、回收删除前，克隆的 HEAD 必须还是它。
 */
export async function attachConsultSeatClone({ runDir, claim, store, head }) {
  assertConsultSeatClaim(claim);
  if (!isConsultTargetSha(head)) throw new Error("consultLineage: attachConsultSeatClone requires the checked-out target SHA");
  const slot = store ?? createConsultLineageStore(runDir);
  return withConsultSlotLock(slot, claim.keyHash, async () => {
    const current = await slot.readEntry(claim.keyHash);
    if (!current || current.damaged === true || current.ioError === true || current.runId !== claim.runId) return false;
    await slot.writeEntry(claim.keyHash, { ...current, clone: { runId: claim.runId, head } });
    return true;
  });
}

/** 派发未成立：把槽恢复成认领前的条目（没有就删）。绝不覆盖更新的认领。 */
export async function releaseConsultSeatClaim({ runDir, claim, store }) {
  assertConsultSeatClaim(claim);
  const slot = store ?? createConsultLineageStore(runDir);
  return withConsultSlotLock(slot, claim.keyHash, async () => {
    const current = await slot.readEntry(claim.keyHash);
    if (!current || current.damaged === true || current.ioError === true || current.runId !== claim.runId) return false;
    if (claim.previousEntry && !claim.previousEntry.damaged) await slot.writeEntry(claim.keyHash, claim.previousEntry);
    else await slot.deleteEntry(claim.keyHash);
    return true;
  });
}

// ===== 克隆：根目录校验、归属证明、建立、更新 =====

const git = (args, cwd, execFn) => String(execFn("git", args, {
  cwd, env: gitChildEnv(), encoding: "utf8", stdio: "pipe", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
}));

const execFileAsync = promisify(execFile);

/**
 * 计划阶段的异步 git 执行缝（TD-404 第二步）：参数、env 与 windowsHide 与同步
 * `git` 同一写法，只把同步执行换成异步 execFile；归属证明因此能多克隆并发。
 * 缺省（apply / 更新路径）仍注入 execFileSync——那边的 git 调用不动。
 */
async function gitExecAsync(cmd, args, opts) {
  const { stdout } = await execFileAsync(cmd, args, opts);
  return String(stdout);
}

/** 计划阶段归属证明的异步读法（与 `git` 同一组 options）。 */
async function gitOutAsync(args, cwd, execFn) {
  return String(await execFn("git", args, {
    cwd, env: gitChildEnv(), encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  }));
}

/** 有界并发 map：结果按输入顺序收（完成顺序无关），limit ≤ 1 时退化为逐个串行。 */
async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(limit), items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

const isRealDir = (p) => {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};
const isLink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * 建克隆前：逐段 lstat 校验 `<runDir>/.consult-lineage` 与其下 `clones`——不在就逐级建（先
 * lstat 再 mkdir，绝不顺着链接建到别处），在就必须是真目录（不是符号链接/联接点）。
 * 逐段检查与建目录共用 isolation.js 的 ensureRealDirectorySegments（TD-397 同一规则）。
 * @returns {{ok:true, root:string}|{ok:false, reason:"clone_root_link"|"clone_root_unusable"}}
 */
export function ensureConsultCloneRoot(runDir) {
  const root = resolve(runDir);
  try { mkdirSync(root, { recursive: true }); } catch { return { ok: false, reason: "clone_root_unusable" }; }
  const ensured = ensureRealDirectorySegments(root, [CONSULT_LINEAGE_STORE_DIR, CLONES_SUBDIR]);
  if (!ensured.ok) {
    return { ok: false, reason: ensured.reason === "mkdir_failed" ? "clone_root_unusable" : "clone_root_link" };
  }
  return { ok: true, root: ensured.path };
}

function originMatches(origin, expectedSource) {
  if (typeof expectedSource !== "string" || expectedSource.length === 0) return origin.length > 0;
  if (canonicalizeWorkspacePath(origin) === canonicalizeWorkspacePath(expectedSource)) return true;
  try {
    return foldPath(realpathSync(origin)) === foldPath(realpathSync(expectedSource));
  } catch {
    return false;
  }
}

/**
 * 证明这个目录就是谱系克隆 `cloneName`：路径由 runDir + 名字推导；`.consult-lineage`、
 * `clones`、克隆目录、其 `.git` 都是真目录（不是符号链接/联接点）；realpath 与推导路径一
 * 致；git 顶层就是它自己；当前分支就是推导出的 WAO 分支；origin 恰一条且是源仓
 * （expectedSource 缺省 = 只要求恰一条，孤儿克隆在不知道源仓时用）；给了 expectedHead 时 HEAD
 * 必须等于它（槽里记的上次检出 SHA；不等 = 克隆被动过）。通过才允许更新或删除。
 *
 * @returns {Promise<{ok:true, path:string, branch:string, name:string}|{ok:false, reason:"missing_clone"|"not_owned",
 *   why?:"link"|"not_dir"|"realpath"|"toplevel"|"branch"|"origin"|"head_drift"|"git"|"name"}>}
 */
export async function proveConsultClone({ runDir, cloneName, expectedSource = null, expectedHead = null, execFn = execFileSync }) {
  if (!isConsultLineageCloneName(cloneName)) return { ok: false, reason: "not_owned", why: "name" };
  let realRunDir;
  try {
    realRunDir = realpathSync(resolve(runDir));
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
  const storeDir = join(realRunDir, CONSULT_LINEAGE_STORE_DIR);
  const cloneRoot = join(storeDir, CLONES_SUBDIR);
  const path = join(cloneRoot, cloneName);
  const branch = `wao/${cloneName}`;
  if (!pathPresent(path)) return { ok: false, reason: "missing_clone" };
  const segments = [storeDir, cloneRoot, path, join(path, ".git")];
  if (segments.some(isLink)) return { ok: false, reason: "not_owned", why: "link" };
  if (!segments.every(isRealDir)) return { ok: false, reason: "not_owned", why: "not_dir" };
  try {
    if (foldPath(realpathSync(path)) !== foldPath(path)) return { ok: false, reason: "not_owned", why: "realpath" };
    // TD-404：顶层路径与当前分支合并成一次 rev-parse（原为 rev-parse --show-toplevel +
    // symbolic-ref -q HEAD 两个进程；有 expectedHead 时原来还要再跑一次 rev-parse HEAD）。
    // --symbolic-full-name 只改变它**之后**的 rev 参数输出形态（粘连），所以取提交的 HEAD
    // 必须排在它前面；输出按参数顺序逐行打印，行序恒为：顶层路径、（有 expectedHead 时）
    // 提交、引用名。顶层层级/分支/HEAD 三个复核仍然是同一次调用读到的同一棵仓。
    // 分离 HEAD 时引用名输出 "HEAD"（不是 refs/heads/*）→ 下面照旧判 branch；git 失败
    // （非仓库、损坏）或行数不是这个形状都按 git 失败处理（保守）。
    const revArgs = ["--no-optional-locks", "rev-parse", "--show-toplevel"];
    if (expectedHead !== null) revArgs.push("HEAD");
    revArgs.push("--symbolic-full-name", "HEAD");
    const lines = (await gitOutAsync(revArgs, path, execFn)).split(/\r?\n/).map((l) => l.trim());
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    if (lines.length !== (expectedHead === null ? 2 : 3)) {
      return { ok: false, reason: "not_owned", why: "git" };
    }
    if (foldPath(realpathSync(lines[0])) !== foldPath(path)) {
      return { ok: false, reason: "not_owned", why: "toplevel" };
    }
    if (lines[expectedHead === null ? 1 : 2] !== `refs/heads/${branch}`) {
      return { ok: false, reason: "not_owned", why: "branch" };
    }
    const origins = (await gitOutAsync(["config", "--get-all", "remote.origin.url"], path, execFn))
      .split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    if (origins.length !== 1 || !originMatches(origins[0], expectedSource)) {
      return { ok: false, reason: "not_owned", why: "origin" };
    }
    if (expectedHead !== null && lines[1] !== expectedHead) {
      return { ok: false, reason: "not_owned", why: "head_drift" };
    }
  } catch {
    return { ok: false, reason: "not_owned", why: "git" };
  }
  return { ok: true, path, branch, name: cloneName };
}

/** HEAD 对准 targetSha 且在 WAO 分支上（读失败 = false）。 */
function cloneAtTarget(path, branch, targetSha, execFn) {
  try {
    return git(["rev-parse", "HEAD"], path, execFn).trim() === targetSha
      && git(["symbolic-ref", "-q", "HEAD"], path, execFn).trim() === `refs/heads/${branch}`;
  } catch {
    return false;
  }
}

/**
 * 首轮/新代：在推导路径建私有克隆并检出目标 SHA（克隆在 WAO 自己的目录里，不碰源仓的
 * 任何 Git 元数据）。目录已在（重试）：走下面的更新步骤对准。调用方在槽锁内调用。
 *
 * @returns {Promise<{ok:true, path:string, branch:string}|{ok:false, reason:string}>}
 */
export async function ensureConsultLineageClone({
  runDir, sourceRoot, keyHash, branch, targetSha, createFn = createReadOnlyClone, execFn = execFileSync,
}) {
  if (!isConsultTargetSha(targetSha)) return { ok: false, reason: "head_mismatch" };
  const derived = consultLineageClonePath({ runDir, keyHash, branch });
  if (pathPresent(derived.path)) return alignConsultClone({ runDir, sourceRoot, cloneName: derived.name, targetSha, execFn });
  try {
    await createFn(sourceRoot, derived.name, { commitish: targetSha, destPath: derived.path, branchName: derived.branch });
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
  const proven = await proveConsultClone({ runDir, cloneName: derived.name, expectedSource: sourceRoot, execFn });
  if (!proven.ok) return proven;
  return cloneAtTarget(proven.path, proven.branch, targetSha, execFn)
    ? { ok: true, path: proven.path, branch: proven.branch }
    : { ok: false, reason: "head_mismatch" };
}

/**
 * 续接轮的克隆更新（调用方在槽锁内调用）。顺序，任何一步失败即返回具名原因，克隆目录原样
 * 保留：
 *   1. 证明归属（runDir 下各段无链接、git 顶层是它、分支是 WAO 分支、origin 恰一条且是源仓、
 *      HEAD 等于槽里记的上次检出 SHA——不等 = 克隆被动过，不 reset，由调用方换代）
 *                                                         not_owned / missing_clone
 *   2. 工作区干净（含未跟踪）                               dirty
 *   3. 按 SHA 精确 fetch（失败不再拉 HEAD）                 object_missing / fetch_failed
 *   4. checkout -B WAO 分支到 SHA（不留 detached HEAD）     checkout_failed
 *   5. 复核实际 HEAD 与分支                                 head_mismatch
 */
export async function alignConsultClone({ runDir, sourceRoot, cloneName, targetSha, expectedHead = null, execFn = execFileSync }) {
  if (!isConsultTargetSha(targetSha)) return { ok: false, reason: "head_mismatch" };
  const proven = await proveConsultClone({ runDir, cloneName, expectedSource: sourceRoot, expectedHead, execFn });
  if (!proven.ok) return proven;
  const { path } = proven;
  try {
    if (git(["--no-optional-locks", "status", "--porcelain"], path, execFn).trim().length > 0) {
      return { ok: false, reason: "dirty" };
    }
  } catch {
    return { ok: false, reason: "missing_clone" };
  }
  try {
    git(["fetch", "--no-tags", "--quiet", "--", realpathSync(sourceRoot), targetSha], path, execFn);
  } catch {
    try {
      git(["cat-file", "-e", `${targetSha}^{commit}`], realpathSync(sourceRoot), execFn);
    } catch {
      return { ok: false, reason: "object_missing" };
    }
    return { ok: false, reason: "fetch_failed" };
  }
  try {
    git(["checkout", "-q", "-B", proven.branch, targetSha], path, execFn);
  } catch {
    return { ok: false, reason: "checkout_failed" };
  }
  return cloneAtTarget(path, proven.branch, targetSha, execFn)
    ? { ok: true, path, branch: proven.branch }
    : { ok: false, reason: "head_mismatch" };
}

// ===== 续接轮提示 =====

/**
 * 续接轮的本轮提示（只追加这一条新消息的任务部分）：两版 SHA + 重读要求 + 本轮简报。
 * 控制面只读合同随角色合同通道在每个后端的每一轮重述（claude-code/codex 在
 * ProcessBackend.turnPrompt 的 [WAO control plane] 头后，其余后端各自的角色合同
 * 通道）——这里不再前置第二份，最终消息里只读正文恰好一次。不重发旧简报与旧答复。
 */
export function buildConsultResumePrompt({ previousSha, currentSha, body }) {
  if (!isConsultTargetSha(previousSha) || !isConsultTargetSha(currentSha)) {
    throw new Error("consultLineage: resume prompt requires two canonical commit SHAs");
  }
  if (typeof body !== "string" || body.length === 0) {
    throw new Error("consultLineage: resume prompt body is required");
  }
  return [
    "【续接轮】",
    `上一轮审查的提交：${previousSha}`,
    `本轮审查的提交：${currentSha}`,
    `请先重新读取这两个提交之间改过、删过或支撑你上一轮结论的文件；本轮的一切引用以 ${currentSha} 为准。`,
    "上一轮任务书与你的上一轮答复不再重发。",
    "",
    body,
  ].join("\n");
}

// ===== 回收（`wao worktree reclaim` 的 lineageClones 面） =====

/** 一代的"最后一次使用结束"事实：终态 + 停止已核验才算结束；时间取最后一条事件。 */
async function generationIdle(runDir, runId, clock, readTranscriptFn) {
  const f = await readConsultRunFacts(runDir, runId, readTranscriptFn);
  if (f.status !== "ok") return { idle: false, reason: "seat_unknown" };
  if (!f.terminal || !f.stopVerified) return { idle: false, reason: "seat_running", lastTs: f.lastTs };
  if (f.lastTs === null) return { idle: false, reason: "seat_unknown" };
  if (clock - f.lastTs < CONSULT_LINEAGE_REUSE_MAX_AGE_MS) return { idle: false, reason: "recently_used", lastTs: f.lastTs };
  return { idle: true, lastTs: f.lastTs };
}

/**
 * 克隆检视：判脏与索引清点由调用方注入（worktreeReclaim 的 computeTreeFingerprint +
 * indexInventoryUnreliable，也就是通用回收判脏用的那一套——这里不另写）。
 * inspectCloneFn(clonePath) → {ok:true, head, dirty:{staged, unstaged, untracked, ignored}} | {ok:false, reason}。
 * 需要先备份内容 = 有已跟踪改动/未跟踪文件，或克隆 HEAD 不等于槽里记的上次检出 SHA（克隆被动过）。
 */
async function inspectClone(inspectCloneFn, clonePath, recordedHead) {
  if (typeof inspectCloneFn !== "function") return { ok: false, reason: "dirty_unreadable" };
  let r;
  try { r = await inspectCloneFn(clonePath); } catch { r = null; }
  if (!r || r.ok !== true) return { ok: false, reason: r?.reason ?? "dirty_unreadable" };
  const dirty = r.dirty ?? {};
  const headDrift = typeof recordedHead === "string" && r.head !== recordedHead;
  return { ok: true, dirty, headDrift, needsBackup: Boolean(dirty.staged || dirty.unstaged || dirty.untracked) || headDrift };
}

/**
 * 孤儿克隆（槽不再引用）有没有活着的运行在用：扫运行存储里全部转录，任何
 * `run.started.worktreePath` 指向它、且没终态或没证明停止的运行 = 占用；读不出 = 按占用。
 * @returns {Promise<{occupied:boolean, why?:string}>}
 */
export async function consultCloneOccupancy(runDir, clonePath, readTranscriptFn = readTranscript) {
  let listed;
  try {
    listed = listTranscriptsDeep(resolve(runDir));
  } catch {
    return { occupied: true, why: "transcripts_unlistable" };
  }
  const target = canonicalizeWorkspacePath(clonePath);
  for (const t of listed) {
    let events;
    try {
      events = await readTranscriptFn(t.path);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return { occupied: true, why: "transcript_unreadable" };
    }
    const started = Array.isArray(events)
      ? events.find((e) => e && e.type === "run.started" && typeof e.worktreePath === "string") : null;
    if (!started || canonicalizeWorkspacePath(started.worktreePath) !== target) continue;
    const facts = consultRunFactsFromEvents(events, started.runId);
    if (facts.status !== "ok" || !facts.terminal || !facts.stopVerified) return { occupied: true, why: "run_alive" };
  }
  return { occupied: false };
}

/**
 * 谱系克隆的回收计划：直接扫 `<runDir>/.consult-lineage/clones/`（覆盖所有源根，不依赖
 * 任何源仓）。槽里引用的克隆：逐个对上槽里对应的一代，身份证明不过或不在回收条件内的保留；
 * 槽不再引用的孤儿：没有活着的运行才进回收项；**槽没列全**（目录读不出、有槽读不出/损坏）
 * 时不能据此判定孤儿，该克隆保留。`.consult-lineage` 或 `clones` 本身是链接 → 整面保留。
 *
 * TD-404 第二步：各克隆的只读 git 核对（归属证明、判脏/索引清点）彼此独立，按
 * checkConcurrency 有界并发；转录读取（孤儿占用扫描、代空闲判定）仍按名字顺序
 * 逐个走——共享读缓存才有意义，并发全库扫描只会把同一批转录重复解析多次。
 * 条目一律按名字顺序收，字段与逐个串行时逐字节相同。
 *
 * @param {object} input
 * @param {Function} [input.execFn] 归属证明的 git 执行缝（缺省异步 execFile；
 *   传同步执行器即退回逐个串行，测试拿它对照串行/并发结果）。
 * @param {number} [input.checkConcurrency] 克隆 git 核对的并发上限（缺省
 *   CONSULT_CLONE_CHECK_CONCURRENCY）。
 * @returns {Promise<{items:object[], keep:number, reclaim:number}>}
 */
export async function planConsultLineageReclaim({
  runDir, now = Date.now, readTranscriptFn = readTranscript, execFn = gitExecAsync,
  occupancyFn = consultCloneOccupancy, inspectCloneFn = null, store,
  checkConcurrency = CONSULT_CLONE_CHECK_CONCURRENCY,
}) {
  const limit = Math.max(1, Math.floor(Number.isFinite(checkConcurrency) ? checkConcurrency : CONSULT_CLONE_CHECK_CONCURRENCY));
  const clock = now();
  const base = (extra) => ({
    action: "keep", keyHash: null, branch: null, cloneName: null, clonePath: null, runId: null,
    rootConsultId: null, workspace: null, lastUsedAt: null, orphan: false, dirty: false, ...extra,
  });
  const storeDir = join(resolve(runDir), CONSULT_LINEAGE_STORE_DIR);
  const cloneRoot = join(storeDir, CLONES_SUBDIR);
  if (!pathPresent(cloneRoot)) return { items: [], keep: 0, reclaim: 0 };
  if (!isRealDir(storeDir) || !isRealDir(cloneRoot)) {
    return { items: [base({ clonePath: cloneRoot, reason: "clones_root_link" })], keep: 1, reclaim: 0 };
  }
  let names = [];
  try { names = readdirSync(cloneRoot).filter(isConsultLineageCloneName).sort(); } catch { names = []; }
  const { entries: slots, complete } = await (store ?? createConsultLineageStore(runDir)).listEntries();

  // 每条克隆先按原顺序定位槽（纯读，不碰 git）。
  const scopes = names.map((name) => {
    const [, key16, branchText] = CLONE_NAME_RE.exec(name);
    const branch = Number(branchText);
    const clonePath = join(cloneRoot, name);
    let hit = null;
    for (const { keyHash, entry } of slots) {
      if (!keyHash.startsWith(key16)) continue;
      const gen = entry.branch === branch ? genOf(entry) : entry.prior.find((g) => g.branch === branch);
      if (gen) { hit = { keyHash, entry, gen }; break; }
    }
    return {
      name,
      branch,
      clonePath,
      hit,
      slotHint: slots.find((s) => s.keyHash.startsWith(key16))?.entry.workspace ?? null,
    };
  });
  const decisions = new Array(scopes.length).fill(null);
  const setDecision = (index, item) => { decisions[index] = item; };
  const keepItem = (index, reason, extra = {}) => {
    const s = scopes[index];
    setDecision(index, base({ cloneName: s.name, clonePath: s.clonePath, branch: s.branch, reason, ...extra }));
  };

  // 阶段 A（有界并发，git）：归属证明。槽没列全的孤儿本来就直接保留，不证明。
  const proofRequests = [];
  scopes.forEach((s, index) => {
    if (s.hit) proofRequests.push({ index, expectedSource: s.hit.entry.workspace });
    else if (complete) proofRequests.push({ index, expectedSource: s.slotHint });
  });
  const proofs = new Map();
  await mapConcurrent(proofRequests, limit, async ({ index, expectedSource }) => {
    const s = scopes[index];
    proofs.set(index, await proveConsultClone({ runDir, cloneName: s.name, expectedSource, execFn }));
  });

  // 阶段 B（按名字顺序）：占用扫描与代空闲判定都读转录，保持逐个走（读缓存按
  // 路径热）；只有需要判脏的克隆进下一阶段。
  const inspectRequests = [];
  for (let index = 0; index < scopes.length; index += 1) {
    const s = scopes[index];
    if (!s.hit) {
      if (!complete) { keepItem(index, "slot_listing_incomplete", { orphan: true }); continue; }
      if (!proofs.get(index)?.ok) { keepItem(index, "clone_not_owned", { orphan: true }); continue; }
      if ((await occupancyFn(runDir, s.clonePath, readTranscriptFn)).occupied) {
        keepItem(index, "orphan_in_use", { orphan: true });
        continue;
      }
      inspectRequests.push({ index, clonePath: s.clonePath, recordedHead: null, orphan: true, lastUsedAt: null, common: null });
      continue;
    }
    const { keyHash, entry, gen } = s.hit;
    const common = {
      keyHash, branch: s.branch, cloneName: s.name, clonePath: s.clonePath,
      rootConsultId: entry.rootConsultId, workspace: entry.workspace, runId: gen.runId,
    };
    if (!proofs.get(index)?.ok) { setDecision(index, base({ ...common, reason: "clone_not_owned" })); continue; }
    let lastUsedAt = null;
    if (gen.state !== "retired") {
      const idle = await generationIdle(runDir, gen.runId, clock, readTranscriptFn);
      lastUsedAt = idle.lastTs ?? null;
      if (!idle.idle) { setDecision(index, base({ ...common, lastUsedAt, reason: idle.reason })); continue; }
    }
    inspectRequests.push({ index, clonePath: s.clonePath, recordedHead: gen.clone?.head ?? null, orphan: false, lastUsedAt, common });
  }

  // 阶段 C（有界并发，git）：判脏/索引清点；结果按请求（= 名字）顺序收。
  await mapConcurrent(inspectRequests, limit, async (req) => {
    req.insp = await inspectClone(inspectCloneFn, req.clonePath, req.recordedHead);
  });

  // 阶段 D（按名字顺序）：发出条目（与逐个串行时的字段、字段顺序一致）。
  for (const req of inspectRequests) {
    const insp = req.insp;
    if (!insp.ok) {
      if (req.orphan) keepItem(req.index, insp.reason, { orphan: true });
      else setDecision(req.index, base({ ...req.common, lastUsedAt: req.lastUsedAt, reason: insp.reason }));
      continue;
    }
    if (req.orphan) {
      setDecision(req.index, base({
        action: "reclaim", cloneName: scopes[req.index].name, clonePath: req.clonePath,
        branch: scopes[req.index].branch, orphan: true, dirty: insp.needsBackup, reason: "unreferenced",
      }));
      continue;
    }
    setDecision(req.index, base({
      ...req.common, action: "reclaim", lastUsedAt: req.lastUsedAt, dirty: insp.needsBackup,
      reason: scopes[req.index].hit.gen.state === "retired" ? "retired" : "idle",
    }));
  }

  const items = decisions.filter((item) => item !== null);
  return {
    items,
    keep: items.filter((i) => i.action === "keep").length,
    reclaim: items.filter((i) => i.action === "reclaim").length,
  };
}

/**
 * apply 一条谱系克隆回收项。按克隆所属槽的锁（锁名只取槽键前 16 位，克隆名里就有——孤儿
 * 克隆与认领是同一把锁）加锁，锁内：重新核对（这一代仍在槽里；孤儿则槽仍没列全或仍无人引用
 * 且无人占用；24 小时与停止核验仍成立）→ 证明克隆身份（路径无链接、git 顶层/分支/origin 恰
 * 一条）→ 树里有目录链接则拒删 → 克隆脏（含未跟踪），或 HEAD 不等于槽里记的上次检出 SHA，则先
 * 经 beforeDelete 备份内容，备份不成就保留 → 槽标退役 → 删目录 → 以整个目标是否还在判定成败
 * （只有 ENOENT 才算消失）。删除失败保持 retired（认领拒绝退役代；下次计划重试，无需再等
 * 24 小时）。路径与分支只由 runDir + 名字推导，不信计划里的路径字段。
 *
 * @param {object} input
 * @param {{keyHash:string|null, cloneName:string, branch?:number, orphan?:boolean}} input.item
 * @param {Function} input.inspectCloneFn 判脏/索引清点（见 inspectClone）；没给 = 判不了，保留
 * @param {Function} [input.beforeDelete] ({clonePath, dirty:{staged,unstaged,untracked,ignored,headDrift}, recordedHead})
 *   => Promise<{ok:true}|{skip:string, detail?:string}>
 * @returns {Promise<{outcome:"deleted"|"skipped"|"delete_failed", reason?:string, detail?:string}>}
 */
export async function applyConsultLineageReclaim({
  runDir, item, now = Date.now, readTranscriptFn = readTranscript,
  removeFn = removeReadOnlyClone, execFn = execFileSync, beforeDelete = null,
  occupancyFn = consultCloneOccupancy, inspectCloneFn = null, store,
}) {
  const m = typeof item?.cloneName === "string" ? CLONE_NAME_RE.exec(item.cloneName) : null;
  const orphan = item?.orphan === true;
  const keyOk = orphan
    ? item.keyHash === null || item.keyHash === undefined
    : /^[0-9a-f]{64}$/.test(String(item?.keyHash ?? "")) && item.keyHash.startsWith(m?.[1] ?? "-");
  if (!m || !keyOk || (!orphan && item.branch !== Number(m[2]))) return { outcome: "skipped", reason: "bad_item" };
  const name = item.cloneName;
  const branch = Number(m[2]);
  const slot = store ?? createConsultLineageStore(runDir);
  const clock = now();
  const patchGen = (entry, patch) => (entry.branch === branch
    ? { ...entry, ...patch }
    : { ...entry, prior: entry.prior.map((g) => (g.branch === branch ? { ...g, ...patch } : g)) });
  const skip = (reason, detail) => ({ outcome: "skipped", reason, ...(detail ? { detail } : {}) });
  try {
    return await withConsultSlotLock(slot, orphan ? m[1] : item.keyHash, async () => {
      let entry = null;
      let gen = null;
      let hint = null;
      if (orphan) {
        // 孤儿：锁内重新读槽。没列全（目录读不出/有槽读不出）就不能说"没人引用"；列全了也不能有
        // 槽引用它，并且没有活着的运行在用。
        const listed = await slot.listEntries();
        if (!listed.complete) return skip("slot_listing_incomplete");
        for (const s of listed.entries) {
          if (!s.keyHash.startsWith(m[1])) continue;
          hint ??= s.entry.workspace;
          if (s.entry.branch === branch || s.entry.prior.some((g) => g.branch === branch)) return skip("now_referenced");
        }
        const occ = await occupancyFn(runDir, join(resolve(runDir), CONSULT_LINEAGE_STORE_DIR, CLONES_SUBDIR, name), readTranscriptFn);
        if (occ.occupied) return skip("orphan_in_use", occ.why);
      } else {
        entry = await slot.readEntry(item.keyHash);
        if (entry?.ioError) return skip("slot_io_error");
        if (!entry || entry.damaged === true) return skip("slot_gone");
        gen = entry.branch === branch ? genOf(entry) : entry.prior.find((g) => g.branch === branch);
        if (!gen) return skip("ownership_changed");
        hint = entry.workspace;
      }
      const proven = await proveConsultClone({ runDir, cloneName: name, expectedSource: hint, execFn });
      if (!proven.ok) {
        if (proven.reason !== "missing_clone") return skip("clone_not_owned", proven.why);
        // 目录已经没了：没有要删的东西，只把槽里的记录收掉（不依赖源仓是否还在）。
        if (!orphan) {
          try {
            await slot.writeEntry(item.keyHash, patchGen(entry, { state: "retired", clone: null }));
          } catch {
            return skip("slot_write_failed");
          }
        }
        return skip("already_gone");
      }
      if (!orphan && gen.state !== "retired") {
        const idle = await generationIdle(runDir, gen.runId, clock, readTranscriptFn);
        if (!idle.idle) return skip(idle.reason);
      }
      if (findTreeLinkHazard(proven.path)) return skip("tree_contains_link");
      const insp = await inspectClone(inspectCloneFn, proven.path, gen?.clone?.head ?? null);
      if (!insp.ok) return skip(insp.reason);
      if (insp.needsBackup) {
        if (typeof beforeDelete !== "function") return skip("dirty_not_backed_up");
        const saved = await beforeDelete({
          clonePath: proven.path, dirty: { ...insp.dirty, headDrift: insp.headDrift }, recordedHead: gen?.clone?.head ?? null,
        });
        if (!saved || saved.ok !== true) return skip(saved?.skip ?? "dirty_backup_failed", saved?.detail);
      }
      if (!orphan) {
        try {
          await slot.writeEntry(item.keyHash, patchGen(entry, { state: "retired" }));
        } catch {
          return skip("slot_write_failed");
        }
      }
      try { removeFn(proven.path); } catch { /* 以目标是否还在为准 */ }
      if (pathPresent(proven.path)) return { outcome: "delete_failed" }; // 只有 ENOENT 才算消失
      if (orphan) return { outcome: "deleted" };
      try {
        const after = await slot.readEntry(item.keyHash);
        if (after?.damaged === true || after?.ioError === true) throw new Error("slot unreadable");
        if (after) await slot.writeEntry(item.keyHash, patchGen(after, { state: "retired", clone: null }));
      } catch {
        // 目录已删净，只是槽里的记录没清掉：如实报告，不当成加锁失败。
        return { outcome: "deleted", reason: "slot_clear_failed" };
      }
      return { outcome: "deleted" };
    });
  } catch (error) {
    return skip(error instanceof ExclusiveLockTimeoutError ? "slot_lock_failed" : "apply_failed");
  }
}

// ===== 会审席 runId（槽必须先知道本轮 runId） =====

/** 生成会审席 runId（形状与 RunManager/runDispatch 相同）。now = 毫秒时间戳，缺省取当前时间。 */
export function generateConsultSeatRunId(now = Date.now(), suffixFn) {
  const stamp = new Date(now).toISOString().replace(/[-:.TZ]/g, "");
  const suffix = typeof suffixFn === "function" ? suffixFn() : randomBytes(4).toString("hex").slice(0, 6);
  return `run_${stamp}${suffix}`;
}
