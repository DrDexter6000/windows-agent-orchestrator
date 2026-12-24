// src/application/leadWorkspaceClone.js
//
// TD-310（第 204 批）：`sessionReuse: "lead_workspace"` 的**只读**复用轮改用与复用槽
// 同寿的私有克隆——同一代的每一轮都跑在同一个目录里，续接时 provider 会话的 cwd 不变。
//
// 为什么：复用槽让第二轮续接第一轮的 provider 会话，但 RunManager 原先给每一轮新建一棵
// 链接工作树 `.wao-worktrees/<本轮 runId>`（工作目录每轮都变）。deepseek-acp 在续接时
// 直接以 "session cwd does not match" 拒绝（run_20261203140507078q1het0），claude-code
// 的 --resume 换 cwd 找不到会话，席位在链接树里的 git 写操作还会落到共享仓。决定 0102
// 已让非复用只读轮用私有克隆；决定 0140 已让会审续接席用与谱系同寿的私有克隆；本模块让
// lead_workspace 只读复用轮走同一条路。
//
// 位置与寿命：每一代会话（槽里的 epoch）对应一个私有克隆
//   `<runDir>/.lead-workspace/clones/lw-<keyHash 前 16 位>-e<epoch>`，分支 `wao/<同名>`
//（布局常量与目录名形状在 isolation.js 定义：RunManager 采用克隆时也要核对）。路径只由
// runDir、槽键、代数推导（从不读槽里的路径）；克隆在 WAO 运行目录下，被审仓里不多出
// 任何东西。跑完不删：同一代各轮共用它，续接时 cwd 才不变。
//
// 每轮开始前（在复用槽锁内，与 resolveReuseTurn / 回收互斥）：
//   1. 同代克隆上还有没终态或停止未核验的运行（completed 先落盘、停止确认在后）→
//      返回 clone_busy（派发方撤回认领、零派发）；先于任何槽写入或目录动作。
//   2. 判定这一代的克隆：
//      - 槽里有这一代检出的上次 SHA 且目录在 → 证明身份（各段真目录无链接、git 顶层、
//        分支、origin 恰一条是源仓、HEAD 等于记的上次 SHA），再按目标 SHA 精确 fetch +
//        checkout -B（与 0140 对齐法一致）；
//      - 槽里有记录但目录不在 → 在同一路径按目标 SHA 建（续接安全：会话 cwd 就是这个
//        推导路径）；
//      - 槽里没有这一代的记录 → 身份不可证：绝不更新/删除那个目录，换新一代。续接轮没有
//        记录同样换代（老代的会话 cwd 无法证明是推导路径）。
//   3. 换代：先按顺序找第一个**不存在**的代数路径（最多往后 8 代，已存在的目录不碰）→
//      建克隆 → **写槽**（新代 + 当前代记录追加进待回收列表 priors）。写槽失败时删掉刚
//      建的新克隆、返回失败；旧克隆此时还没被动过。同代对齐后写槽失败则把克隆 checkout 回
//      槽里记的旧 SHA（见下）。
//   4. 写槽成功之后才处置 priors（有界、只追加不覆盖）：身份证明通过、没有活着的运行
//      占用、工作区干净、索引里没有隐藏标记（skip-worktree / assume-unchanged）、且没有
//      源仓对象库找不到的独有提交 → 删，删成或确认不在才把记录移除；任何一条不成立就
//      留着（记录也留着，下一轮重试，另有 worktree reclaim 的 leadWorkspaceClones 面兜底）。
//
// 槽锁名只取槽键前 16 位（sessionReuse.reuseSlotLockName）：有槽的派发/准备与无槽孤儿的
// 回收落在同一把锁上。
//
// 身份证明/对齐/建立/克隆根校验都是 privateClone.js 的共享原语（会审谱系克隆用同一套）；
// 占用判定复用 consultLineage.js 的 collectRunPathUsages / consultCloneOccupancy（同时看
// run.started.worktreePath 与 cwd，真实路径比较）——本模块不另写一套。
//
// 回收面（`wao worktree reclaim` 的 leadWorkspaceClones）：直接扫上面那个克隆目录，不看
// 槽；最后一次使用结束 > 24h、用过的运行都已终态且停止已核验、无占用、干净、索引无隐藏
// 标记、无独有提交才进回收项，其余保留并给闭集原因；apply 按目录名里的 16 位槽键加同一
// 把槽锁、锁内重新枚举槽并核对认领/记录/HEAD 与计划时一致再删。删一个空闲克隆是安全的：
// 当前代记录仍在槽里，下一轮会因"记录在、目录不在"在原路径重建，会话照常续接（不在这里
// 清当前代的 clone 记录）。
//
// Architectural contract:
//   - 不 import src/commands/*、src/mcp/*、MCP SDK、zod；不按 backend 名分支。
//   - 只动只读复用轮的树；带交付、非复用只读、run_lineage、consult_lineage 都不经过这里。

import { execFileSync } from "node:child_process";
import { readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

import { gitChildEnv } from "../delivery.js";
import {
  LEAD_WORKSPACE_CLONE_NAME_RE,
  LEAD_WORKSPACE_CLONES_SUBDIR,
  LEAD_WORKSPACE_STORE_DIR,
  createReadOnlyClone,
  indexInventoryUnreliable,
  isLeadWorkspaceCloneName,
  leadWorkspaceCloneRootPath,
  pathPresent,
  probeReadOnlyClone,
  removeReadOnlyClone,
  splitIndexInventory,
} from "../isolation.js";
import { readTranscript } from "../transcript.js";
// 第 256 批续修 2：独立槽的判定不另写"读转录、比终态"的一套——解析走常规转录读取的同一入口
//（resolveTranscriptPathDetailed：路径/桶扫描/大小写/多副本内容冲突都由它统一判），事实投影
// 走会审/回收面同一份 consultRunFactsFromEvents。
import { resolveTranscriptPathDetailed } from "../projectBuckets.js";
import { collectRunPathUsages, consultCloneOccupancy, consultRunFactsFromEvents, pathInsideClone } from "./consultLineage.js";
import { ExclusiveLockTimeoutError } from "./exclusiveLock.js";
import {
  alignPrivateClone,
  ensureCloneRootDirectory,
  ensurePrivateClone,
  isCanonicalCloneSha,
  isRealDirectory,
  provePrivateClone,
} from "./privateClone.js";
import {
  appendPendingCloneRecord,
  createReuseStore,
  withReuseSlotLock,
} from "./sessionReuse.js";

// 布局常量与目录名形状的单一出处是 isolation.js（RunManager 也要用），这里保留原导出
// 供既有调用方与测试使用。
export { LEAD_WORKSPACE_STORE_DIR, isLeadWorkspaceCloneName };

/** 只读复用轮的键材料执行树标记（sessionReuse 的 tree 维；非只读复用轮不传）。 */
export const LEAD_WORKSPACE_CLONE_TREE = "lead_workspace_clone";

/** 回收门槛：最后一次使用结束超过 24 小时。 */
export const LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** 换代时往后找空代数路径的上限（已存在的目录不碰）。 */
export const LEAD_WORKSPACE_CLONE_EPOCH_LOOKAHEAD = 8;

/**
 * 换代原因（闭集，写进 run.session_reuse.cloneGenerationSwitch.reason）。
 * 全部是"这一轮不续接、换新会话"的具名原因，不是"续接失败"：
 *   clone_record_missing   —— 槽里没有这一代检出的 SHA（老代 / 从没在这一代建过克隆）
 *   clone_identity_unproven —— 目录在但证明不认识它（链接、层级、分支、origin、HEAD 漂移）
 *   clone_missing           —— 证明通过但目录在检查与更新之间消失
 *   clone_dirty             —— 工作区不干净（含未跟踪），不 reset
 *   clone_fetch_failed / clone_object_missing —— 精确 fetch 失败 / 源仓没有目标提交
 *   clone_checkout_failed / clone_head_mismatch —— checkout -B 失败 / 复核 HEAD 不符
 */
export const LEAD_WORKSPACE_CLONE_SWITCH_REASONS = Object.freeze([
  "clone_record_missing",
  "clone_identity_unproven",
  "clone_missing",
  "clone_dirty",
  "clone_fetch_failed",
  "clone_object_missing",
  "clone_checkout_failed",
  "clone_head_mismatch",
]);

/**
 * 回收计划/apply 的保留原因（闭集）。全部是"这一棵现在不能删"，不是失败：
 *   clones_root_link        —— 克隆根（或 .lead-workspace）是链接/不是真目录
 *   ambiguous_slot          —— 目录名里的槽键前缀对上不止一条槽（不判归属）
 *   slot_listing_incomplete —— 槽目录/某个槽读不出，无法确认没有活着的认领
 *   in_use                  —— 有运行用过它且未终态或停止未核验
 *   transcripts_unlistable / transcript_unreadable —— 读不出运行存储，无法判定占用
 *   last_use_unknown        —— 没有可证明的"最后一次使用结束"时刻
 *   recently_used           —— 最后一次使用结束不到 24 小时
 *   clone_not_owned         —— 归属证明不过（层级/分支/origin/链接）
 *   clone_missing           —— 计划/执行之间目录消失（没有要删的东西）
 *   source_unavailable      —— 源仓或源仓 HEAD 读不出（判不了独有提交）
 *   clone_unreadable        —— 判脏/判独有提交的 git 读不出
 *   clone_dirty             —— 工作区不干净（含未跟踪）
 *   clone_index_flags       —— 索引里有 skip-worktree / assume-unchanged 等隐藏标记，或清点
 *                              不可靠（gitlink 等）：`git status` 看不到的改动可能还在
 *   unique_commits          —— 克隆里有源仓对象库找不到的提交
 *   clone_head_drift        —— HEAD 不在推导出来的分支上（被人动过）
 *   nested_worktree         —— 克隆里登记了别的工作树
 */
export const LEAD_WORKSPACE_CLONE_KEEP_REASONS = Object.freeze([
  "clones_root_link",
  "ambiguous_slot",
  "slot_listing_incomplete",
  "in_use",
  "transcripts_unlistable",
  "transcript_unreadable",
  "last_use_unknown",
  "recently_used",
  "clone_not_owned",
  "clone_missing",
  "source_unavailable",
  "clone_unreadable",
  "clone_dirty",
  "clone_index_flags",
  "unique_commits",
  "clone_head_drift",
  "nested_worktree",
]);

/** apply 的跳过原因完整闭集（保留原因 + 执行面的具名状态）。 */
export const LEAD_WORKSPACE_CLONE_SKIP_REASONS = Object.freeze([
  ...LEAD_WORKSPACE_CLONE_KEEP_REASONS,
  "bad_item",
  "already_gone",
  "ownership_changed",
  "slot_unusable",
  "slot_lock_failed",
  "apply_failed",
]);

const fail = (reason, detail) => ({ ok: false, reason, ...(detail ? { detail } : {}) });
const skip = (reason, detail) => ({ outcome: "skipped", reason, ...(detail ? { detail } : {}) });

/** 克隆的稳定路径与分支：只由 runDir + 槽键 + 代数推导（从不读槽）。 */
export function leadWorkspaceClonePath({ runDir, keyHash, epoch }) {
  const name = `lw-${keyHash.slice(0, 16)}-e${epoch}`;
  return {
    name,
    branch: `wao/${name}`,
    path: join(leadWorkspaceCloneRootPath(runDir), name),
  };
}

/**
 * 建克隆前：逐段 lstat 校验 `<runDir>/.lead-workspace` 与其下 `clones`——不在就逐级建，
 * 在就必须是真目录（不是符号链接/联接点）。与会审克隆根同一规则（privateClone.js）。
 * @returns {{ok:true, root:string}|{ok:false, reason:"clone_root_link"|"clone_root_unusable"}}
 */
export function ensureLeadWorkspaceCloneRoot(runDir) {
  const ensured = ensureCloneRootDirectory(runDir, [LEAD_WORKSPACE_STORE_DIR, LEAD_WORKSPACE_CLONES_SUBDIR]);
  if (!ensured.ok) {
    return { ok: false, reason: ensured.reason === "unusable" ? "clone_root_unusable" : "clone_root_link" };
  }
  return { ok: true, root: ensured.path };
}

/** 源工作区在盘上的 Git 顶层（realpath 归一；用它当 origin 与 fetch 的来源）。 */
function resolveSourceTop(execFn, sourceRoot) {
  const top = String(execFn("git", ["rev-parse", "--show-toplevel"], {
    cwd: resolve(sourceRoot), env: gitChildEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  })).trim();
  if (top.length === 0) throw new Error("empty git toplevel");
  return realpathSync(top);
}

/** 源工作区当前 HEAD 的完整 SHA（克隆检出的目标；不是冻结基点——续接轮跟当前 HEAD）。 */
function resolveSourceHead(execFn, sourceTop) {
  const head = String(execFn("git", ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"], {
    cwd: sourceTop, env: gitChildEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
  })).trim();
  if (!isCanonicalCloneSha(head)) throw new Error("source HEAD is not a canonical commit id");
  return head;
}

/** 克隆根的推导分段（证明时逐段查链接）：<runDir> 的真实路径 + .lead-workspace。 */
function cloneRootsFor(runDir) {
  const realRunDir = realpathSync(resolve(runDir));
  const storeDir = join(realRunDir, LEAD_WORKSPACE_STORE_DIR);
  return { ancestorDirs: [storeDir], cloneRoot: join(storeDir, LEAD_WORKSPACE_CLONES_SUBDIR) };
}

/** 克隆的 origin（恰好一条；回收面靠它找源仓判独有提交）。 */
function readCloneOrigin(clonePath, execFn) {
  try {
    const out = String(execFn("git", ["config", "--get-all", "remote.origin.url"], {
      cwd: clonePath, env: gitChildEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    }));
    const origins = out.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
    return origins.length === 1 ? { ok: true, origin: origins[0] } : { ok: false };
  } catch {
    return { ok: false };
  }
}

const PROBE_KEEP_REASONS = Object.freeze({
  head_drift: "clone_head_drift",
  nested_worktree: "nested_worktree",
  probe_failed: "clone_unreadable",
});

/**
 * 删前"不丢内容"检查（决定 0102 的删前判据）：工作区干净（含未跟踪清点不了就不算干净）、
 * 索引里没有隐藏标记（sol 新 #1：skip-worktree / assume-unchanged 会把已跟踪文件的改动
 * 藏起来，`git status` 看不到——与会审谱系克隆的回收判脏同一套 TD-374 清点），且克隆里
 * 没有源仓对象库找不到的独有提交（复用 isolation.probeReadOnlyClone）。任何一步读不出都
 * 按保留处理。
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
function probeCloneDeletable({ clonePath, branch, baseHead, sourceTop, execFn }) {
  let status;
  try {
    status = String(execFn("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all"], {
      cwd: clonePath, env: gitChildEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    }));
  } catch {
    return { ok: false, reason: "clone_unreadable" };
  }
  if (status.trim().length > 0) return { ok: false, reason: "clone_dirty" };
  // 索引清点（TD-374 判据；与会审谱系克隆同一套 indexInventoryUnreliable）：隐藏标记或
  // 清点不可靠一律保留——看不出全貌时不能断言"删掉不丢内容"。
  let inventory;
  try {
    inventory = splitIndexInventory(String(execFn("git", ["ls-files", "-v", "-s"], {
      cwd: clonePath, env: gitChildEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    })));
  } catch {
    return { ok: false, reason: "clone_unreadable" };
  }
  if (indexInventoryUnreliable(inventory.verbose, inventory.stage)) {
    return { ok: false, reason: "clone_index_flags" };
  }
  let probe;
  try {
    probe = probeReadOnlyClone(clonePath, { branch, baseCommit: baseHead, sourceCwd: sourceTop }, { execFn });
  } catch {
    return { ok: false, reason: "clone_unreadable" };
  }
  if (!probe || probe.outcome !== "clean") {
    if (probe?.uniqueCommits > 0) return { ok: false, reason: "unique_commits" };
    return { ok: false, reason: PROBE_KEEP_REASONS[probe?.reason] ?? "clone_unreadable" };
  }
  return { ok: true };
}

/**
 * 同代对齐后写槽失败的回滚：把克隆 checkout 回槽里记的旧 SHA（分支不变）。成功 = 槽
 *（写失败仍是旧值）与磁盘一致；失败则下一轮证明 HEAD 不符、按换代处理（安全方向）。
 */
function rollbackCloneHead({ clonePath, branch, head, execFn }) {
  try {
    execFn("git", ["checkout", "-q", "-B", branch, head], {
      cwd: clonePath, env: gitChildEnv(), stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 处置一代克隆：目录不在 = absent；身份证明通过（含 HEAD 等于槽里记的上次 SHA）、没有
 * 活着的运行占用、工作区干净且没有源仓找不到的独有提交 → 删除（以目录确实不在为准）；
 * 任何一步不成立都留着，不抛错。
 * @returns {Promise<"deleted"|"kept"|"absent">}
 */
async function tryRemoveGeneration({
  runDir, keyHash, epoch, expectedHead, sourceTop,
  execFn, removeFn, occupancyFn, readTranscriptFn, occupancyOptions = {},
}) {
  if (!isCanonicalCloneSha(expectedHead)) return "kept"; // 没有记录 = 身份不可证，不删
  const derived = leadWorkspaceClonePath({ runDir, keyHash, epoch });
  if (!pathPresent(derived.path)) return "absent";
  let roots;
  try {
    roots = cloneRootsFor(runDir);
  } catch {
    return "kept";
  }
  let proven;
  try {
    proven = await provePrivateClone({
      ...roots,
      cloneName: derived.name,
      branch: derived.branch,
      expectedSource: sourceTop,
      expectedHead,
      execFn,
    });
  } catch {
    return "kept";
  }
  if (!proven.ok) return "kept";
  let occupancy;
  try {
    occupancy = await occupancyFn(runDir, proven.path, readTranscriptFn, occupancyOptions);
  } catch {
    occupancy = { occupied: true };
  }
  if (!occupancy || occupancy.occupied !== false) return "kept";
  const deletable = probeCloneDeletable({
    clonePath: proven.path, branch: derived.branch, baseHead: expectedHead, sourceTop, execFn,
  });
  if (!deletable.ok) return "kept";
  try {
    removeFn(proven.path);
  } catch {
    // 以"目标是否还在"为准（removeReadOnlyClone 自己也不抛）。
  }
  return pathPresent(proven.path) ? "kept" : "deleted";
}

const SWITCH_REASON_BY_UPDATE_FAILURE = Object.freeze({
  missing_clone: "clone_missing",
  not_owned: "clone_identity_unproven",
  dirty: "clone_dirty",
  fetch_failed: "clone_fetch_failed",
  object_missing: "clone_object_missing",
  checkout_failed: "clone_checkout_failed",
  head_mismatch: "clone_head_mismatch",
});

/**
 * 每轮开始前准备 lead_workspace 只读复用轮的私有克隆（调用方：dispatchRun，在
 * resolveReuseTurn 认领之后、写转录/派生 runner 参数之前）。整个决策与 git 操作在
 * 同一把复用槽锁内（锁名与 resolveReuseTurn 相同）。
 *
 * 输入里的 epoch/turn 必须来自本轮 resolveReuseTurn 的结果；函数在锁内核对槽仍属
 * 本轮 runId 与同代，不符即 slot_lost（不覆盖别人的认领）。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {string} input.runId 本轮 runId（槽里的现任认领）
 * @param {string} input.sourceRoot 派发工作区（源工作区；内部取 Git 顶层）
 * @param {string} input.keyHash 复用路由槽键（deriveReuseKeyHash 的结果）
 * @param {number} input.epoch 本轮会话代数（resolveReuseTurn 结果）
 * @param {"first"|"resume"} input.turn 本轮路由（resolveReuseTurn 结果）
 * @param {string|null} [input.targetSha] 执行树的检出提交（缺省 = 源工作区当前 HEAD）。
 *   MCP 派发会冻结调用目标的 HEAD（frozenGitHead）——给了它就用它当检出目标：那是这次
 *   派发已证明的"当前 HEAD"，用它避免冻结与准备好克隆之间的竞态；候选克隆的 HEAD 仍由
 *   派发方复核（snapshotGitHead）。
 * @param {object} [input.reuseStore] 槽存储注入缝（测试用；缺省真实 .session-reuse）
 * @param {number} [input.now] 注入时钟
 * @param {Function} [input.execFn] git 测试缝（缺省 execFileSync）
 * @param {Function} [input.createFn] 建克隆的测试缝（缺省 createReadOnlyClone）
 * @param {Function} [input.removeFn] 删克隆的测试缝（缺省 removeReadOnlyClone）
 * @param {Function} [input.occupancyFn] 占用判定（缺省 consultCloneOccupancy）
 * @param {Function} [input.readTranscriptFn] 转录读取缝（占用判定用）
 * @param {object} [input.io] 占用判定里 listTranscriptsDeep 的文件系统注入缝（测试模拟
 *   转录枚举失败 → 占用未知 → 忙/保留）
 * @returns {Promise<
 *   {ok:true, path:string, branch:string, targetSha:string, epoch:number, turn:"first"|"resume",
 *    sourceRoot:string, generationSwitch:null|{reason:string, fromEpoch:number, toEpoch:number, priorClone:"deleted"|"kept"|"absent",
 *      pendingClones:number},
 *    pendingClones:number}
 *   | {ok:false, reason:"key_invalid"|"run_id_invalid"|"epoch_invalid"|"turn_invalid"|"target_invalid"
 *       |"clone_root_link"|"clone_root_unusable"|"source_unavailable"|"slot_unusable"|"slot_lost"
 *       |"slot_lock_failed"|"clone_busy"|"clone_unusable"|"slot_write_failed", activeRunId?:string}>}
 */
export async function prepareLeadWorkspaceClone({
  runDir, runId, sourceRoot, keyHash, epoch, turn, targetSha = null,
  reuseStore, now, execFn = execFileSync, createFn = createReadOnlyClone,
  removeFn = removeReadOnlyClone, occupancyFn = consultCloneOccupancy, readTranscriptFn = readTranscript,
  io,
}) {
  if (typeof keyHash !== "string" || !/^[0-9a-f]{64}$/.test(keyHash)) return fail("key_invalid");
  if (!Number.isInteger(epoch) || epoch < 0) return fail("epoch_invalid");
  if (turn !== "first" && turn !== "resume") return fail("turn_invalid");
  if (typeof runId !== "string" || runId.length === 0) return fail("run_id_invalid");
  if (targetSha !== null && targetSha !== undefined && !isCanonicalCloneSha(targetSha)) return fail("target_invalid");
  const root = ensureLeadWorkspaceCloneRoot(runDir);
  if (!root.ok) return fail(root.reason);

  let sourceTop;
  let target;
  try {
    sourceTop = resolveSourceTop(execFn, sourceRoot);
    target = targetSha ?? resolveSourceHead(execFn, sourceTop);
  } catch {
    return fail("source_unavailable");
  }

  const store = reuseStore ?? createReuseStore(runDir);
  const clock = typeof now === "number" ? now : Date.now();
  const occupancyOptions = io ? { io } : {};
  const remove = (gen) => tryRemoveGeneration({
    runDir, keyHash, epoch: gen.epoch, expectedHead: gen.head, sourceTop,
    execFn, removeFn, occupancyFn, readTranscriptFn, occupancyOptions,
  });

  try {
    return await withReuseSlotLock(runDir, keyHash, async () => {
      let current;
      try {
        current = await store.readEntry(keyHash);
      } catch {
        return fail("slot_unusable");
      }
      if (!current || typeof current.runId !== "string" || current.runId !== runId) return fail("slot_lost");
      const currentEpoch = Number.isInteger(current.epoch) ? current.epoch : 0;
      if (currentEpoch !== epoch) return fail("slot_lost");

      const roots = cloneRootsFor(runDir);
      const recordedHead = current.clone && isCanonicalCloneSha(current.clone.head) ? current.clone.head : null;
      const derived = leadWorkspaceClonePath({ runDir, keyHash, epoch });
      const clonePresent = pathPresent(derived.path);
      const existingPriors = (Array.isArray(current.priors) ? current.priors : [])
        .filter((gen) => gen && Number.isInteger(gen.epoch) && isCanonicalCloneSha(gen.head));

      // (sol #2) completed 先落盘、停止确认在后：这段窗口里同代克隆还可能被上一轮的进程
      // 用着。对齐/重建之前先用占用判定查这一代的克隆；被占用（含停止未核验）→ 忙。
      // 放在任何槽写入与目录动作之前：派发方撤回认领后零副作用。
      if (recordedHead !== null || turn === "resume") {
        let occupancy;
        try {
          occupancy = await occupancyFn(runDir, derived.path, readTranscriptFn, occupancyOptions);
        } catch {
          occupancy = { occupied: true };
        }
        if (!occupancy || occupancy.occupied !== false) {
          return {
            ok: false,
            reason: "clone_busy",
            ...(typeof occupancy?.runId === "string" && occupancy.runId.length > 0
              ? { activeRunId: occupancy.runId } : {}),
          };
        }
      }

      // 这一代的状态：没有记录 = 身份不可证，换新一代（续接轮还要保证会话 cwd 可证）。
      // 注意顺序（sol 新 #2）：这里只做"对齐/建克隆/选新代"的判定，**不**先处置 priors——
      // 新代写进槽成功之前不能动旧代目录（写槽失败时撤回认领恢复的旧槽必须仍指向一个
      // 存在的目录）。旧代的处置统一放到写槽成功之后的清理段。
      let switchReason = null;
      let aligned = null;
      if (recordedHead === null) {
        if (clonePresent || turn === "resume") switchReason = "clone_record_missing";
      } else if (clonePresent) {
        const result = await alignPrivateClone({
          ...roots, cloneName: derived.name, branch: derived.branch, sourceRoot: sourceTop, targetSha: target,
          expectedHead: recordedHead, execFn,
        });
        if (result.ok) aligned = result;
        else switchReason = SWITCH_REASON_BY_UPDATE_FAILURE[result.reason] ?? "clone_identity_unproven";
      }

      let slotEntry;
      let created = null;
      let pending;
      let resultPath;
      let resultBranch;
      let resultEpoch = epoch;
      let resultTurn = turn;
      let generationSwitch = null;
      if (switchReason === null) {
        let clone = aligned;
        if (!clone) {
          created = await ensurePrivateClone({
            ...roots, cloneName: derived.name, branch: derived.branch, sourceRoot: sourceTop, targetSha: target, createFn, execFn,
          });
          if (!created.ok) return fail("clone_unusable", created.reason);
          clone = created;
        }
        pending = existingPriors;
        slotEntry = { runId, updatedAt: clock };
        if (epoch >= 1) slotEntry.epoch = epoch;
        slotEntry.clone = { head: target };
        if (pending.length > 0) slotEntry.priors = pending;
        resultPath = clone.path;
        resultBranch = clone.branch;
      } else {
        // (sol #4 上一轮) 换代：先找第一个不存在的代数路径（已存在的目录不碰）。
        let picked = null;
        for (let cand = epoch + 1; cand <= epoch + LEAD_WORKSPACE_CLONE_EPOCH_LOOKAHEAD; cand += 1) {
          const candidate = leadWorkspaceClonePath({ runDir, keyHash, epoch: cand });
          if (!pathPresent(candidate.path)) { picked = { ...candidate, epoch: cand }; break; }
        }
        if (picked === null) return fail("clone_unusable", "no_free_generation");
        created = await ensurePrivateClone({
          ...roots,
          cloneName: picked.name,
          branch: picked.branch,
          sourceRoot: sourceTop,
          targetSha: target,
          createFn,
          execFn,
        });
        if (!created.ok) return fail("clone_unusable", switchReason);
        // 旧代（这一代）的 clone 头追加进待回收列表；当前代没有 clone 记录时，已有列表
        // 原样带过去（不能因为当前代没记录就把整张列表丢掉）。
        pending = recordedHead !== null
          ? appendPendingCloneRecord(existingPriors, { epoch, head: recordedHead })
          : existingPriors;
        slotEntry = { runId, updatedAt: clock };
        if (picked.epoch >= 1) slotEntry.epoch = picked.epoch;
        slotEntry.clone = { head: target };
        if (pending.length > 0) slotEntry.priors = pending;
        resultPath = created.path;
        resultBranch = created.branch;
        resultEpoch = picked.epoch;
        resultTurn = "first";
        generationSwitch = { reason: switchReason, fromEpoch: epoch, toEpoch: picked.epoch };
      }

      // (sol 新 #2) 先落槽、后动旧目录。写槽失败时：
      //   - 本轮新建的克隆没有记录 → 清掉（不留无记录的空代目录）；
      //   - 同代对齐已改过 HEAD → checkout 回槽里记的旧 SHA，让撤回认领恢复的槽与磁盘
      //     保持一致（下一轮照旧同代续接，不被迫换代）。回滚失败时槽仍是旧值、克隆在新
      //     SHA：下一轮证明 HEAD 不符，按换代处理（安全方向）。
      //
      // 第 256 批：独立槽（共享槽忙时 fresh 派发按自己 runId 认领的槽）的标记随认领记录
      // 一起保留——prepare 重写条目时丢掉它，那个槽文件就失去"是独立槽"的唯一证据，
      // 回收面从此不敢删（槽文件只增不减的根因）。
      if (current.standalone === true) slotEntry.standalone = true;
      try {
        await store.writeEntry(keyHash, slotEntry);
      } catch {
        if (created) {
          try { removeFn(created.path); } catch { /* 以是否还在为准 */ }
        } else if (aligned && recordedHead !== null) {
          rollbackCloneHead({ clonePath: aligned.path, branch: derived.branch, head: recordedHead, execFn });
        }
        return fail("slot_write_failed", switchReason ?? undefined);
      }

      // 槽已落盘，现在才处置待回收列表（含刚换下来的旧代）。删成或确认不在的记录移除，
      // 其余原样留着（下一轮重试；回收面兜底）。当前代自己的克隆不在列表里——防御性跳过
      // 同代记录，免得在错位/手改过的槽上先删掉正要用的这一代。
      const keptPriors = [];
      for (const gen of pending) {
        if (Number.isInteger(gen?.epoch) && gen.epoch === resultEpoch) continue;
        const outcome = await remove({ epoch: gen.epoch, head: gen.head });
        if (outcome === "kept") keptPriors.push({ epoch: gen.epoch, head: gen.head });
      }
      if (keptPriors.length !== pending.length) {
        try {
          const after = await store.readEntry(keyHash);
          if (after && after.runId === runId) {
            const patched = { ...after };
            if (keptPriors.length > 0) patched.priors = keptPriors;
            else delete patched.priors;
            await store.writeEntry(keyHash, patched);
          }
        } catch {
          // 记录清理尽力而为：下一轮看到目录不在会把它移除（回收面也会核）。
        }
      }

      let oldOutcome = "absent";
      if (generationSwitch !== null) {
        if (recordedHead !== null) {
          oldOutcome = keptPriors.some((g) => g.epoch === epoch && g.head === recordedHead) ? "kept" : "deleted";
        } else {
          oldOutcome = clonePresent ? "kept" : "absent";
        }
      }
      const base = {
        ok: true,
        path: resultPath,
        branch: resultBranch,
        targetSha: target,
        epoch: resultEpoch,
        turn: resultTurn,
        pendingClones: keptPriors.length,
        // TD-441：建克隆实际用的源仓根（Git 顶层）。派发方把它原样交给 backend 做沙箱
        // git 授权核对——派发 cwd 是仓库子目录时，这里仍是根。
        sourceRoot: sourceTop,
      };
      if (generationSwitch === null) return { ...base, generationSwitch: null };
      return {
        ...base,
        generationSwitch: { ...generationSwitch, priorClone: oldOutcome, pendingClones: keptPriors.length },
      };
    }, { reuseStore: store });
  } catch {
    return fail("slot_lock_failed");
  }
}

// ===== 回收面（`wao worktree reclaim` 的 leadWorkspaceClones） =====

const basePlanItem = (extra) => ({
  action: "keep",
  keyHash: null,
  cloneName: null,
  clonePath: null,
  branch: null,
  epoch: null,
  runId: null,
  lastUsedAt: null,
  recordedHead: null,
  cloneHead: null,
  pendingRecord: false,
  reason: null,
  ...extra,
});

/** 克隆当前 HEAD（读不出 = null）。 */
function readCloneHead(clonePath, execFn) {
  try {
    const head = String(execFn("git", ["rev-parse", "HEAD"], {
      cwd: clonePath, env: gitChildEnv(), encoding: "utf8", stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    })).trim();
    return isCanonicalCloneSha(head) ? head : null;
  } catch {
    return null;
  }
}

/** 槽里这一代的检出 SHA（当前代 = clone.head；更早各代 = priors 里的记录）。 */
function recordedHeadFor(entry, epoch) {
  if (!entry || typeof entry !== "object") return null;
  const entryEpoch = Number.isInteger(entry.epoch) ? entry.epoch : 0;
  if (entryEpoch === epoch) {
    return entry.clone && isCanonicalCloneSha(entry.clone.head) ? entry.clone.head : null;
  }
  const gen = (Array.isArray(entry.priors) ? entry.priors : []).find((g) => g.epoch === epoch);
  return gen && isCanonicalCloneSha(gen.head) ? gen.head : null;
}

/**
 * 这条使用事实是否用过这棵克隆（worktreePath 或 cwd 任一落在克隆里）。路径判断不了时，
 * 没收口的按在用，已收口的不算（不拿它当最后使用时间）。
 */
const usageUses = (usage, clonePath) => {
  const inside = usage.paths.map((p) => pathInsideClone(p, clonePath));
  return inside.includes(true) || (inside.includes(null) && !(usage.terminal && usage.stopVerified));
};

/**
 * 一个克隆的"最后一次使用结束 + 占用"事实：用过它的运行都终态且停止已核验才算结束；
 * 时间取各条事实最后事件时刻与槽 updatedAt（最近一次认领）的较大者——认领之后还没写
 * 转录的窗口里 updatedAt 就是唯一的活动证据。
 */
function usageVerdict({ usages, clonePath, slotUpdatedAt, clock }) {
  const uses = usages.filter((u) => usageUses(u, clonePath));
  for (const usage of uses) {
    if (!usage.terminal || !usage.stopVerified) return { ok: false, reason: "in_use" };
  }
  let lastUsedAt = null;
  let lastRunId = null;
  for (const usage of uses) {
    if (!Number.isFinite(usage.lastTs)) continue;
    if (lastUsedAt === null || usage.lastTs > lastUsedAt) {
      lastUsedAt = usage.lastTs;
      lastRunId = usage.runId;
    }
  }
  if (Number.isFinite(slotUpdatedAt)) {
    lastUsedAt = lastUsedAt === null ? slotUpdatedAt : Math.max(lastUsedAt, slotUpdatedAt);
  }
  if (lastUsedAt === null) return { ok: false, reason: "last_use_unknown" };
  if (clock - lastUsedAt < LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS) {
    return { ok: false, reason: "recently_used", lastUsedAt, lastRunId };
  }
  return { ok: true, lastUsedAt, lastRunId };
}

/**
 * lead_workspace 只读复用克隆的回收计划：直接扫 `<runDir>/.lead-workspace/clones/`（不看
 * 槽——宿主重启后 Lead 会话身份变了，老槽再没人用，靠换代永远清不到它们）。每棵：
 *   归属证明（层级/分支/origin 恰一条）→ 用过它的运行都终态且停止已核验 → 最后一次使用
 *   结束 > 24h → 工作区干净 → 没有源仓对象库找不到的独有提交。全过才进回收项，否则保留
 *   并给闭集原因（槽里的记录只用于 updatedAt 与完整 keyHash，不是保留依据）。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {Function} [input.now=Date.now]
 * @param {Function} [input.readTranscriptFn=readTranscript]
 * @param {Function} [input.execFn=execFileSync] git 测试缝
 * @param {object} [input.store] 槽存储注入缝
 * @returns {Promise<{items:object[], keep:number, reclaim:number}>}
 */
export async function planLeadWorkspaceCloneReclaim({
  runDir, now = Date.now, readTranscriptFn = readTranscript, execFn = execFileSync, store, io,
}) {
  const root = leadWorkspaceCloneRootPath(runDir);
  if (!pathPresent(root)) return { items: [], keep: 0, reclaim: 0 };
  const storeDir = join(resolve(runDir), LEAD_WORKSPACE_STORE_DIR);
  if (!isRealDirectory(storeDir) || !isRealDirectory(root)) {
    return { items: [basePlanItem({ clonePath: root, reason: "clones_root_link" })], keep: 1, reclaim: 0 };
  }
  let names = [];
  try {
    names = readdirSync(root).filter(isLeadWorkspaceCloneName).sort();
  } catch {
    names = [];
  }
  if (names.length === 0) return { items: [], keep: 0, reclaim: 0 };

  const clock = now();
  let slots = [];
  try {
    slots = (await (store ?? createReuseStore(runDir)).listEntries()).entries;
  } catch {
    slots = [];
  }
  let roots = null;
  try {
    roots = cloneRootsFor(runDir);
  } catch {
    roots = null;
  }
  const collected = await collectRunPathUsages(runDir, readTranscriptFn, io ? { io } : {});

  const items = [];
  for (const name of names) {
    const [, key16, epochText] = LEAD_WORKSPACE_CLONE_NAME_RE.exec(name);
    const epoch = Number(epochText);
    const clonePath = join(root, name);
    const branch = `wao/${name}`;
    const base = {
      keyHash: null, cloneName: name, clonePath, branch, epoch,
    };
    if (!roots) { items.push(basePlanItem({ ...base, reason: "clones_root_link" })); continue; }
    if (!collected.ok) { items.push(basePlanItem({ ...base, reason: collected.why })); continue; }

    const hits = slots.filter((s) => s.keyHash.startsWith(key16));
    if (hits.length > 1) { items.push(basePlanItem({ ...base, reason: "ambiguous_slot" })); continue; }
    const slot = hits[0] ?? null;
    const slotEpoch = slot && Number.isInteger(slot.entry.epoch) ? slot.entry.epoch : 0;
    let recordedHead = null;
    let pendingRecord = false;
    if (slot) {
      if (slotEpoch === epoch) {
        if (slot.entry.clone && isCanonicalCloneSha(slot.entry.clone.head)) recordedHead = slot.entry.clone.head;
      } else {
        const gen = (Array.isArray(slot.entry.priors) ? slot.entry.priors : []).find((g) => g.epoch === epoch);
        if (gen) { recordedHead = gen.head; pendingRecord = true; }
      }
    }

    const verdict = usageVerdict({
      usages: collected.usages,
      clonePath,
      slotUpdatedAt: slot ? slot.entry.updatedAt : null,
      clock,
    });
    if (!verdict.ok) {
      items.push(basePlanItem({
        ...base, keyHash: slot?.keyHash ?? null, recordedHead, pendingRecord,
        lastUsedAt: verdict.lastUsedAt ?? null, runId: verdict.lastRunId ?? null, reason: verdict.reason,
      }));
      continue;
    }

    // 归属证明（证明不过的东西不删；expectedSource 缺省 = 只要求恰一条 origin）。
    const proven = await provePrivateClone({
      ...roots, cloneName: name, branch, expectedSource: null, expectedHead: null, execFn,
    });
    const common = {
      ...base,
      keyHash: slot?.keyHash ?? null,
      recordedHead,
      pendingRecord,
      lastUsedAt: verdict.lastUsedAt,
      runId: verdict.lastRunId ?? null,
    };
    if (!proven.ok) {
      items.push(basePlanItem({ ...common, reason: proven.reason === "missing_clone" ? "clone_missing" : "clone_not_owned" }));
      continue;
    }
    const judge = judgeCloneContent({ clonePath: proven.path, branch, execFn, baseHead: recordedHead });
    if (!judge.ok) {
      items.push(basePlanItem({ ...common, reason: judge.reason }));
      continue;
    }
    // 记下克隆此刻实际的 HEAD：apply 核对"批准之后没再变"用它，而不是槽里记的 SHA——
    // 同代对齐后、写槽前退出会让两者在出计划前就不同（内容已判安全），用槽记录比会永远跳过。
    const cloneHead = readCloneHead(proven.path, execFn);
    if (cloneHead === null) {
      items.push(basePlanItem({ ...common, reason: "clone_unreadable" }));
      continue;
    }
    items.push(basePlanItem({ ...common, cloneHead, action: "reclaim", reason: "idle" }));
  }
  return {
    items,
    keep: items.filter((i) => i.action === "keep").length,
    reclaim: items.filter((i) => i.action === "reclaim").length,
  };
}

/**
 * 判"这棵克隆现在删掉不丢内容"：干净 + 没有源仓找不到的独有提交。
 * 源仓与基点从克隆自己的 origin / 槽记录推：有记录的代用记录 SHA（0102 的删前基点），
 * 没有记录（老代/孤儿）用源仓当前 HEAD——两条都是源仓里一定存在的提交，克隆里多出来的
 * 提交都会被 rev-list 找出来再去源仓对象库核对。
 * @returns {{ok:true}|{ok:false, reason:string}}
 */
function judgeCloneContent({ clonePath, branch, execFn, baseHead }) {
  const origin = readCloneOrigin(clonePath, execFn);
  if (!origin.ok) return { ok: false, reason: "source_unavailable" };
  let sourceTop;
  try {
    sourceTop = realpathSync(origin.origin);
  } catch {
    return { ok: false, reason: "source_unavailable" };
  }
  let base = baseHead;
  if (!isCanonicalCloneSha(base)) {
    try {
      base = resolveSourceHead(execFn, sourceTop);
    } catch {
      return { ok: false, reason: "source_unavailable" };
    }
  }
  return probeCloneDeletable({ clonePath, branch, baseHead: base, sourceTop, execFn });
}

/**
 * apply 一条 lead_workspace 克隆回收项：只按目录名里的 16 位槽键前缀加锁（与派发 /
 * prepareLeadWorkspaceClone 是同一把锁——无槽孤儿的回收与同键派发因此互斥），锁内**重新
 * 枚举槽**并与计划时的认领/记录/克隆 HEAD 对比（不一致 → `ownership_changed` 跳过），再
 * 重核（占用、最后使用 > 24h、干净、索引无隐藏标记、无独有提交、归属）才删。删成或确认
 * 不在才算 deleted。当前代的 `clone` 记录**不清**——下一轮会因"记录在、目录不在"在原路径
 * 重建、会话照常续接；只在删掉的是待回收列表里的一代时把那条记录移除（当前代按锁内实读
 * 的槽判断，不取计划里的字段）。
 *
 * @param {object} input
 * @param {{cloneName:string, action?:string, keyHash?:string|null, recordedHead?:string|null}} input.item
 * @param {object} [input.io] 转录枚举注入缝（占用/最后使用判定的 listTranscriptsDeep）
 * @returns {Promise<{outcome:"deleted"|"skipped"|"delete_failed", reason?:string, detail?:string}>}
 */
export async function applyLeadWorkspaceCloneReclaim({
  runDir, item, now = Date.now, readTranscriptFn = readTranscript, execFn = execFileSync,
  removeFn = removeReadOnlyClone, occupancyFn = consultCloneOccupancy, store, io,
}) {
  const name = typeof item?.cloneName === "string" ? item.cloneName : "";
  const m = LEAD_WORKSPACE_CLONE_NAME_RE.exec(name);
  if (!m) return skip("bad_item");
  const epoch = Number(m[2]);
  const root = leadWorkspaceCloneRootPath(runDir);
  const clonePath = join(root, name);
  if (!pathPresent(clonePath)) return skip("already_gone");
  const reuseStore = store ?? createReuseStore(runDir);
  const clock = now();
  const occupancyOptions = io ? { io } : {};
  const plannedKeyHash = typeof item.keyHash === "string" && /^[0-9a-f]{64}$/.test(item.keyHash)
    ? item.keyHash : null;
  const plannedHead = isCanonicalCloneSha(item.recordedHead) ? item.recordedHead : null;
  const plannedCloneHead = isCanonicalCloneSha(item.cloneHead) ? item.cloneHead : null;

  try {
    // 锁名 = 目录名里的 16 位前缀（sessionReuse 的槽锁只取键前 16 位）：有槽的派发/克隆
    // 准备用完整槽键、无槽孤儿的回收只有这 16 位，三处落在同一把锁上。
    return await withReuseSlotLock(runDir, m[1], async () => {
      // 锁内重新枚举槽（不信任计划时的快照；枚举报错 = 认领状态未知，保守跳过）。
      let listed;
      try {
        listed = await reuseStore.listEntries();
      } catch {
        return skip("slot_listing_incomplete");
      }
      if (listed.complete !== true) return skip("slot_listing_incomplete");
      const hits = listed.entries.filter((s) => s.keyHash.startsWith(m[1]));
      if (hits.length > 1) return skip("ambiguous_slot");
      const slot = hits[0] ?? null;
      const entry = slot?.entry ?? null;
      const keyHash = slot?.keyHash ?? null;
      // 与计划时对比：认领/代记录/克隆 HEAD 任一变了就跳过（可能已有新一轮在用这棵树）。
      const currentHead = recordedHeadFor(entry, epoch);
      if (keyHash !== plannedKeyHash || currentHead !== plannedHead) return skip("ownership_changed");
      // 克隆实际 HEAD 与出计划时记下的比（旧计划没有 cloneHead 时退回槽记录）：
      // 批准之后又被对齐过 = 有新一轮动过它。
      const expectedCloneHead = plannedCloneHead ?? currentHead;
      if (expectedCloneHead !== null && readCloneHead(clonePath, execFn) !== expectedCloneHead) {
        return skip("ownership_changed");
      }
      if (!pathPresent(clonePath)) return skip("already_gone");
      let occupancy;
      try {
        occupancy = await occupancyFn(runDir, clonePath, readTranscriptFn, occupancyOptions);
      } catch {
        occupancy = { occupied: true };
      }
      if (!occupancy || occupancy.occupied !== false) return skip("in_use");
      const collected = await collectRunPathUsages(runDir, readTranscriptFn, occupancyOptions);
      if (!collected.ok) return skip(collected.why);
      const verdict = usageVerdict({
        usages: collected.usages,
        clonePath,
        slotUpdatedAt: entry ? entry.updatedAt : null,
        clock,
      });
      if (!verdict.ok) return skip(verdict.reason);
      let roots;
      try {
        roots = cloneRootsFor(runDir);
      } catch {
        return skip("clones_root_link");
      }
      const proven = await provePrivateClone({
        ...roots, cloneName: name, branch: `wao/${name}`, expectedSource: null, expectedHead: null, execFn,
      });
      if (!proven.ok) return proven.reason === "missing_clone" ? skip("already_gone") : skip("clone_not_owned");
      const judge = judgeCloneContent({
        clonePath: proven.path, branch: `wao/${name}`, execFn, baseHead: currentHead,
      });
      if (!judge.ok) return skip(judge.reason);
      try {
        removeFn(proven.path);
      } catch {
        // 以"目标是否还在"为准。
      }
      if (pathPresent(proven.path)) return { outcome: "delete_failed" };
      if (entry) {
        const entryEpoch = Number.isInteger(entry.epoch) ? entry.epoch : 0;
        const isCurrentClone = entryEpoch === epoch
          && entry.clone && isCanonicalCloneSha(entry.clone.head);
        if (!isCurrentClone) {
          try {
            const remaining = (Array.isArray(entry.priors) ? entry.priors : []).filter((g) => g.epoch !== epoch);
            const patched = { ...entry };
            if (remaining.length > 0) patched.priors = remaining;
            else delete patched.priors;
            await reuseStore.writeEntry(keyHash, patched);
          } catch {
            // 目录已删净，只是槽里的旧代记录没清掉：如实报告，不当成删失败。
            return { outcome: "deleted", reason: "slot_clear_failed" };
          }
        }
      }
      return { outcome: "deleted" };
    }, { reuseStore });
  } catch (error) {
    return skip(error instanceof ExclusiveLockTimeoutError ? "slot_lock_failed" : "apply_failed");
  }
}

// ===== 第 256 批：独立复用槽文件的回收面（`wao worktree reclaim` 的 standaloneSlots）=====
//
// 共享槽忙时带 fresh 的派发会在 `.session-reuse/` 下认领一个键里带自己 runId 的独立槽
// （sessionReuse 的 claimStandaloneTurn），这个文件以前只增不减。槽键是身份哈希，从记录本身
// 推不出它是不是独立槽——所以独立槽在条目里留 standalone 标记；回收面**只**处置带标记的
// 条目，没有标记的一律当共享槽，绝不删。
//
// 回收条件（续修 1 起）：
//   1. 槽只能跟着它的克隆走——克隆目录还在、且这一轮克隆面没有把它判成回收，就保留槽
//      （克隆因脏/独有提交/身份不明被留下时，槽必须一起留下）；克隆不存在、或这一轮已经
//      删掉，才轮到下面两步。克隆在不在按 Windows 不分大小写判（只改大小写仍是同一棵）。
//   2. 槽主运行的事实**一律取常规转录读取的结论**（续修 2：解析走
//      resolveTranscriptPathDetailed 的路径/桶扫描/多副本内容冲突判定，事实投影走
//      consultRunFactsFromEvents）——常规读取判冲突、读不全、或转录缺开头事件
//      （绑定的 run.started）都算判不清，保留并写明原因；不另写逐份比较。
//   3. 运行终态、停止已核验，且最后一次使用结束（运行最后事件时刻与槽 updatedAt 的较大者）
//      超过 24 小时。
// 转录找不到、克隆面读不出同样一律保留。apply 在认领同一把槽锁内重读条目、比对计划时的
// 认领（runId + updatedAt），再按磁盘现状重核同一组条件，然后才删那个文件。

/** 独立槽文件的保留原因（闭集）。全部是"这个槽现在不能删"，不是失败。 */
export const STANDALONE_SLOT_KEEP_REASONS = Object.freeze([
  "slot_listing_incomplete", // 槽目录/某个槽读不出，认领面看不全：不判
  "clone_unreadable", // 克隆目录读不出：判不出它的克隆还在不在
  "clone_kept", // 它的克隆还在（这一轮没被回收/被保留）
  "transcripts_unlistable", // 运行存储枚举报错（常规读取看不全）
  "transcript_unreadable", // 常规读取判读不全（某份副本哈希读不出/读失败）
  "twin_conflict", // 常规读取判多副本内容冲突（终态/cwd/停止核验等任何差异）
  "transcript_incomplete", // 转录缺开头事件（绑定的 run.started）
  "last_use_unknown", // 转录找不到 / 没有可证明的最后使用时刻
  "non_terminal", // 运行还没终态
  "stop_unverified", // 终态已落盘、停止未核验
  "recently_used", // 最后一次使用结束不到 24 小时
]);

/** apply 的跳过原因完整闭集（保留原因 + 执行面的具名状态）。 */
export const STANDALONE_SLOT_SKIP_REASONS = Object.freeze([
  ...STANDALONE_SLOT_KEEP_REASONS,
  "bad_item",
  "already_gone",
  "not_standalone", // 条目没有独立槽标记（共享槽）：绝不碰
  "ownership_changed", // 计划之后槽被重新认领/换了槽主
  "slot_unusable", // 条目此刻读不出
  "slot_lock_failed",
  "apply_failed",
]);

/** 该槽键可能对应的克隆代目录名（克隆名 = `lw-<槽键前 16 位>-e<代数>`）。
 *  **不分大小写**比较（Windows 上只改大小写仍是同一棵克隆；按字面拼写会漏看它）；读不出 = null（判不清）。 */
function cloneNamesForSlot(runDir, keyHash) {
  const root = leadWorkspaceCloneRootPath(runDir);
  if (!pathPresent(root)) return [];
  try {
    const prefix = `lw-${keyHash.slice(0, 16)}-`.toLowerCase();
    return readdirSync(root).filter((name) => name.toLowerCase().startsWith(prefix)).sort();
  } catch {
    return null;
  }
}

/**
 * 槽主运行的事实：一律取常规转录读取的结论，不另写逐份比较。
 *   - 解析走 `resolveTranscriptPathDetailed`（派发/状态查询同一入口）：多副本内容不同 = 冲突，
 *     副本哈希读不出 = 读不全，桶 stat 读不出（`incomplete`）= 枚举面看不全，
 *     路径与桶扫描、Windows 大小写也由它统一处理；
 *   - 事实投影走 `consultRunFactsFromEvents`（会审/回收面同一份 state、停止核验、最后事件）；
 *   - 缺开头事件（绑定的 `run.started`）= 转录不完整，同样判不清。
 * @returns {Promise<{ok:true, lastTs:number|null}|{ok:false, reason:string}>}
 */
async function standaloneRunVerdict({ runDir, runId, readTranscriptFn, io }) {
  let resolved;
  try {
    resolved = resolveTranscriptPathDetailed(resolve(runDir), runId, io ? { io } : {});
  } catch {
    return { ok: false, reason: "transcripts_unlistable" };
  }
  if (resolved.conflict) return { ok: false, reason: "twin_conflict" };
  if (resolved.unreadable) return { ok: false, reason: "transcript_unreadable" };
  // 有桶 stat 读不出：看到的转录集合不是全集——命中可能只是一份旧副本（如旧平铺档），
  // 仍在跑的那份可能在读不出的桶里。读不全就不判运行结束，保留槽。
  if (resolved.incomplete) return { ok: false, reason: "transcripts_unlistable" };
  if (!resolved.found) return { ok: false, reason: "last_use_unknown" };
  let events;
  try {
    events = await readTranscriptFn(resolved.path);
  } catch {
    return { ok: false, reason: "transcript_unreadable" };
  }
  if (!Array.isArray(events)) return { ok: false, reason: "transcript_unreadable" };
  if (!events.some((e) => e && e.type === "run.started" && e.runId === runId)) {
    return { ok: false, reason: "transcript_incomplete" };
  }
  const facts = consultRunFactsFromEvents(events, runId);
  if (facts.status !== "ok") return { ok: false, reason: "last_use_unknown" };
  if (!facts.terminal) return { ok: false, reason: "non_terminal" };
  if (!facts.stopVerified) return { ok: false, reason: "stop_unverified" };
  return { ok: true, lastTs: Number.isFinite(facts.lastTs) ? facts.lastTs : null };
}

/** 最后使用时刻 = 运行最后事件与槽认领时刻的较大者；再过 24h 空闲门。 */
function lastUseVerdict({ entry, runLastTs, clock }) {
  let lastUsedAt = Number.isFinite(runLastTs) ? runLastTs : null;
  if (Number.isFinite(entry.updatedAt)) {
    lastUsedAt = lastUsedAt === null ? entry.updatedAt : Math.max(lastUsedAt, entry.updatedAt);
  }
  if (lastUsedAt === null) return { ok: false, reason: "last_use_unknown" };
  if (clock - lastUsedAt < LEAD_WORKSPACE_CLONE_REUSE_MAX_AGE_MS) {
    return { ok: false, reason: "recently_used", lastUsedAt };
  }
  return { ok: true, lastUsedAt };
}

/**
 * 独立复用槽文件的回收计划：枚举 `<runDir>/.session-reuse/`，只挑条目带 `standalone: true`
 * 的（共享槽不进计划——计划里的回收项就是 apply 的删除清单）。
 *
 * @param {object} input
 * @param {string} input.runDir
 * @param {Function} [input.now=Date.now]
 * @param {Function} [input.readTranscriptFn=readTranscript]
 * @param {object} [input.store] 槽存储注入缝
 * @param {object[]} [input.cloneItems] 克隆面这一轮的计划项（`leadWorkspaceClones`）：槽只有在
 *   它的克隆这一轮被判回收、或克隆早已不在时才可回收。缺省 = 有克隆就判不清（保留）
 * @param {object} [input.io] 常规转录解析的读缝（测试模拟桶枚举报错；缺省 node:fs）
 * @returns {Promise<{items:object[], keep:number, reclaim:number}>}
 */
export async function planStandaloneSlotReclaim({
  runDir, now = Date.now, readTranscriptFn = readTranscript, store, cloneItems = null, io,
}) {
  const reuseStore = store ?? createReuseStore(runDir);
  let listed;
  try {
    listed = await reuseStore.listEntries();
  } catch {
    listed = { entries: [], complete: false };
  }
  const slots = listed.entries
    .filter((slot) => slot.entry?.standalone === true)
    .sort((a, b) => (a.keyHash < b.keyHash ? -1 : a.keyHash > b.keyHash ? 1 : 0));
  if (slots.length === 0) return { items: [], keep: 0, reclaim: 0 };
  const clock = now();
  const baseOf = (slot) => ({
    keyHash: slot.keyHash,
    runId: slot.entry.runId,
    updatedAt: slot.entry.updatedAt,
    lastUsedAt: null,
  });
  // 认领面看不全（槽目录/某个槽读不出）：判不清它中间有没有被重新认领，一律保留。
  if (listed.complete !== true) {
    const items = slots.map((slot) => ({ action: "keep", ...baseOf(slot), reason: "slot_listing_incomplete" }));
    return { items, keep: items.length, reclaim: 0 };
  }
  // 克隆面这一轮的判定（按克隆名查，不分大小写）。缺省或查不到 = 不知道它能不能删 → 有克隆就保留。
  const cloneActions = new Map();
  if (Array.isArray(cloneItems)) {
    for (const cloneItem of cloneItems) {
      if (typeof cloneItem?.cloneName !== "string") continue;
      const key = cloneItem.cloneName.toLowerCase();
      if (!cloneActions.has(key)) cloneActions.set(key, cloneItem.action ?? null);
    }
  }
  const items = [];
  for (const slot of slots) {
    const base = baseOf(slot);
    const keep = (reason, extra) => items.push({ action: "keep", ...base, reason, ...extra });
    // 1) 槽跟着它的克隆走。
    const clones = cloneNamesForSlot(runDir, slot.keyHash);
    if (clones === null) { keep("clone_unreadable"); continue; }
    if (clones.some((name) => !Array.isArray(cloneItems) || cloneActions.get(name.toLowerCase()) !== "reclaim")) {
      keep("clone_kept");
      continue;
    }
    // 2) 槽主的运行事实（常规转录读取的结论：冲突/读不全/缺开头事件一律判不清）。
    const run = await standaloneRunVerdict({
      runDir, runId: slot.entry.runId, readTranscriptFn, io,
    });
    if (!run.ok) { keep(run.reason); continue; }
    // 3) 空闲门。
    const last = lastUseVerdict({ entry: slot.entry, runLastTs: run.lastTs, clock });
    if (!last.ok) { keep(last.reason, { lastUsedAt: last.lastUsedAt ?? null }); continue; }
    items.push({ action: "reclaim", ...base, reason: "idle", lastUsedAt: last.lastUsedAt });
  }
  return {
    items,
    keep: items.filter((i) => i.action === "keep").length,
    reclaim: items.filter((i) => i.action === "reclaim").length,
  };
}

/**
 * apply 一条独立槽回收项：按槽键加认领同一把锁，锁内重读条目、核对仍是同一份认领
 * （独立槽标记 + 槽主 + 认领时刻），再按磁盘现状重核：它的克隆还在（这一轮没删掉）就保留，
 * 克隆不在了才看运行事实与 24h 空闲门，最后删那个槽文件。只删独立槽：标记缺席 = 共享槽，
 * 一律跳过。
 *
 * @param {object} input
 * @param {{keyHash:string, runId:string, updatedAt?:number}} input.item
 * @param {object} [input.io] 常规转录解析的读缝（缺省 node:fs）
 * @returns {Promise<{outcome:"deleted"|"skipped"|"delete_failed", reason?:string}>}
 */
export async function applyStandaloneSlotReclaim({
  runDir, item, now = Date.now, readTranscriptFn = readTranscript, store, io,
}) {
  const keyHash = typeof item?.keyHash === "string" && /^[0-9a-f]{64}$/.test(item.keyHash)
    ? item.keyHash : null;
  const plannedRunId = typeof item?.runId === "string" && item.runId.length > 0 ? item.runId : null;
  if (keyHash === null || plannedRunId === null) return skip("bad_item");
  const plannedUpdatedAt = Number.isFinite(item.updatedAt) ? item.updatedAt : null;
  const reuseStore = store ?? createReuseStore(runDir);
  const clock = now();
  const slotPath = typeof reuseStore.dir === "string" ? join(reuseStore.dir, `${keyHash}.json`) : null;

  try {
    return await withReuseSlotLock(runDir, keyHash, async () => {
      let entry;
      try {
        entry = await reuseStore.readEntry(keyHash);
      } catch {
        return skip("slot_unusable");
      }
      if (entry === null) return skip("already_gone");
      if (entry.standalone !== true) return skip("not_standalone");
      if (entry.runId !== plannedRunId) return skip("ownership_changed");
      if (plannedUpdatedAt !== null && entry.updatedAt !== plannedUpdatedAt) return skip("ownership_changed");
      // 槽跟着它的克隆走：克隆还在盘上（这一轮没删成/被判保留）就保留槽；读不出克隆面也不判。
      const clones = cloneNamesForSlot(runDir, keyHash);
      if (clones === null) return skip("clone_unreadable");
      if (clones.length > 0) return skip("clone_kept");
      const run = await standaloneRunVerdict({ runDir, runId: entry.runId, readTranscriptFn, io });
      if (!run.ok) return skip(run.reason);
      const last = lastUseVerdict({ entry, runLastTs: run.lastTs, clock });
      if (!last.ok) return skip(last.reason);
      try {
        await reuseStore.deleteEntry(keyHash);
      } catch {
        return { outcome: "delete_failed" };
      }
      if (slotPath !== null && pathPresent(slotPath)) return { outcome: "delete_failed" };
      return { outcome: "deleted" };
    }, { reuseStore });
  } catch (error) {
    return skip(error instanceof ExclusiveLockTimeoutError ? "slot_lock_failed" : "apply_failed");
  }
}
