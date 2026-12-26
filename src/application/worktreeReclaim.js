// src/application/worktreeReclaim.js
//
// `wao worktree reclaim`——存量 worktree 与 wao/* 分支按计划清退（谁判定见
// docs/02-architecture.md §4.3「人工清退」）。
// 两段式：plan（只读普查+分类+写计划，打印计划 sha256）与 apply（只执行
// sha256 绑定的已批准计划）。分类闭集与求值顺序是本模块的权威，命中即停：
//
//   1 undeterminable    任一需要的事实读不出来（转录损坏/twin 转录/引用文本
//                       读不出/清单遍历失败/git 失败/路径解析失败/线系枚举拒绝/
//                       登记指向的目录已不存在（registered_missing）/登记身份
//                       无法唯一判定（registration_ambiguous：不同父树下重名、
//                       同路径多处登记、可读转录声明的工作树与登记树不一致）；
//                       有树但三处找不到转录也归此类——多半是 runDir 不对，找
//                       不到不等于不在跑）
//   2 out_of_scope      源工作树本身 / 路径不是允许范围根（主检出的
//                       .wao-worktrees，或经核验关联工作树自己的同名根）下的
//                       一级 <合法 runId> 子目录 / 符号链接或 junction / 不属
//                       于这个仓库的 worktree
//   3 running           非终态 / 最后一条计入近期活动的绑定事件 15 分钟内（闭集
//                       见 RECENT_ACTIVITY_IGNORED_EVENT_TYPES）/ 新鲜 owner 心跳
//   4 reuse_open        只对真有复用关系的运行（自身绑过 rootRunId 或线系里有
//                       别的成员）求值：线系成员非终态 / 槽目录新鲜认领 /
//                       线系既未关闭也未 accepted
//   5 pending_lead      交付已打包未裁决 / 未裁决且树有未提交、暂存、未跟踪或
//                       被忽略的内容（只读与普通运行没有决定，一律算未裁决）。
//                       第 120 批：已有合法采纳后代的祖先（lineageSupersession
//                       的派生事实）不再被"已打包未裁决"挡住——只撤掉这一个
//                       阻塞，树脏/共享树有保留成员等其余保护照旧；apply 删树
//                       与删分支前都按磁盘现状重新推导，证不出就跳过
//                       （supersession_unproven_now）
//   6 include_required  只对未并入主分支的分支求值：tip 短 SHA 被被清退仓库的
//                       docs/、.wao/decisions/、README.md 或 --ref-root 指定目录
//                       下的 .md 引用 / 三处找不到转录且未并入（已并入的分支不做
//                       引用检查——删掉后提交仍在主分支上，引用不受影响）。只有
//                       分支、没有树的项走本类；有树的缺转录项在第 1 类就保留。
//                       --include 点名豁免，点名者按第 8 类处理并记"--include 点名"
//   7 tree_protection   头指针漂移（detached/换了分支/tip 不等）/ 嵌套保护 /
//                       空壳非空 / 目录链接危险（tree_contains_junction；仅本树内
//                       被忽略目录链接可先摘链接再删树，见 TD-493）
//   7b running(收口)    交付请求了但收口仍 unsettled——验证/补验证未出结果（sol
//                       会审 1；前台交付的验证无 owner 心跳，pending 时拒收后
//                       验证还在跑）。放在 7 之后：其余保留类命中的照旧，只有
//                       其余门都放行的形状才落到本门（undecided+pending 仍报
//                       第 5 类 delivery_packaged_undecided）
//   8 reclaim           已裁决或线系已关（树脏不阻塞，按放弃处理并标注）/
//                       未裁决且树完全干净 / 空壳目录（不在 git 登记里且为空）
//
// 占用门：其余门都放行的树/空壳，还要问有没有别的未终态运行以它（或其子目录）为
// 工作目录（判法见 worktreeOccupancy 的 createReclaimOccupancyGate）。占用 →
// running/occupied_by_other_run（明细 = 占用者 runId）；判断不了 → undeterminable/
// occupancy_unprovable。计划整个运行库只收集一次；apply 删每棵树前重新收集再问。
//
// 安全模型：分支凡删必先进 bundle（完整历史；是否零独有只是信息字段，不是
// 不保全的理由——两条待删分支可能互相覆盖同一个别处没有的提交）。指纹四件套
// （HEAD / 工作区 diff sha256 / 暂存 diff sha256 / 未跟踪+被忽略清单 sha256）
// 只用于判断"批准之后有没有变化"，不是内容备份。树里未提交的内容另在 apply 删树
// 前备份（TD-374）：有受控改动或未忽略新文件的树，先把 `git diff HEAD --binary` 与
// 这些新文件的副本存进本次记录的 dirty/ 再删，存不下（失败/超单树字节上限）就不
// 删这棵树；被忽略的文件（node_modules、dist 之类）只存状态清单、不备份内容。
// 所有只读 git 调用带 --no-optional-locks——裸 `git status` 会刷新索引，等于写盘。
//
// 路径语义：登记路径（git 记录的 raw path）用于目录名推 runId、git 操作与
// 符号链接/junction 检测（lstat raw）；realpath 用于身份比较（源工作树、
// 是否在范围根下、嵌套、apply 的"真实路径没变"复核——计划记计划期
// realpath，apply 重算比对）。
//
// 范围根：主检出的 .wao-worktrees 恒为允许根；每个关联工作树再按四条资格
// 入列——在 porcelain 登记、与主检出同一 common git dir、自己的
// .wao-worktrees 目录在盘、登记路径逐级无符号链接/junction。嵌套项（父树
// 是关联工作树）在计划里记范围证明（scopeRoot=父树真实路径、
// scopeGitCommonDir、treeRealPath=目标真实路径），apply 删前逐项重证：父
// 树仍在册、仍同仓、真实路径未变、目标仍是 <父树>/.wao-worktrees/<runId>、
// 父树根到中间级逐级非链接；证明字段缺席（旧形状计划）或任一不成立即跳过，
// 树与分支都保留——旧计划不会因为换了新代码就自动扩域。
//
// 复用面：线系成员枚举（enumerateLineageMembers + lineageMemberFiles，归档
// 转录并进文件集、归档枚举 skipped 不丢弃）、槽目录占用（lineageSlotClaimBusy）、
// owner 心跳（ownerLiveness）、定向 worktree 管理条目清理
//（isolation.removeWorktreeAdminEntry）全部走既有单一实现，本模块不另写。
//
// 性能（TD-404 第二步）：计划阶段把每份转录的精简事实（声明绑定、线系归属、
// 终态/活动时刻/裁决/打包/闭态等）按"路径 + size + mtimeMs"缓存在运行目录的
// .reclaim-facts-cache.json 里，未变的文件不再解析（转录只追加，结束的运行不再
// 变）；完整事件只在少数运行真正需要时按需读盘（线系枚举与被取代派生）。计划
// 阶段对树、分支、会审谱系克隆的只读 git 核对彼此独立，按 GIT_READ_CONCURRENCY
// 有界并发（异步 execFile），结果按键/输入顺序收——条目与顺序不变。缓存只是加速：
// 删掉它计划结果不变。建好 byRun（runId → 事实）、byRoot（rootRunId → 候选文件集）、
// byDeclaredReal（声明工作树 realpath → runId 集）三个索引与 per-file 事实，计划面
// 全部 runId 与 apply 面的普查级事实共用；线系枚举按 byRoot 预筛后仍走
// enumerateLineageMembers 单一实现。apply 删每棵树前的复核按磁盘现状**增量刷新**
//（refreshTranscriptFacts）：现枚举逐文件 stat，新出现或 size/mtime 变了的文件现读
// 重算，未变的沿用索引事实（转录只追加——size/mtime 不变即内容不变）；成员名单与
// 线系候选集都用刷新后的聚合，不用 apply 开头那份。普查与分类用索引，删除前复核
// 读最新（apply 不读计划缓存）。

import { execFile, execFileSync, spawn } from "node:child_process";
import {
  constants as fsConstants, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { gitChildEnv, isValidRunId } from "../delivery.js";
import {
  isConsultLineageCloneName,
  planConsultLineageReclaim,
  applyConsultLineageReclaim,
} from "./consultLineage.js";
// 第 204 批（TD-310）：lead_workspace 只读复用克隆的回收面（与 lineageClones 平行）。
import {
  applyLeadWorkspaceCloneReclaim,
  applyStandaloneSlotReclaim,
  isLeadWorkspaceCloneName,
  planLeadWorkspaceCloneReclaim,
  planStandaloneSlotReclaim,
} from "./leadWorkspaceClone.js";
import { createPrivateIndexCopy } from "../gitPrivateIndex.js";
// 第 242a 批第 2 轮（TD-422）：收下时不再当场释放上游会话——释放挪到回收这里（真正
// 被回收的运行才释放；能力门与事件合同仍在 upstreamSessionRelease.js）。
import { releaseUpstreamSessionForRun, sessionIdFromEvents } from "./upstreamSessionRelease.js";
import { extractCanonicalAgentId, findLastEventSeq, JsonlTranscript, readTranscript, TERMINAL_STATES, isWorkerQuestionTerminal, startedContinuationTargets } from "../transcript.js";
import { checkOwnerLiveness } from "./ownerLiveness.js";
// sol 会审 1：交付收口判定与读取面（runWait / runDelivery / leadOpenItems）同一
// 份实现，只导入不改——计划分类 7b 与执行门 stillActiveFromDisk 共用。
import { determineRunSettlement } from "./runSettlement.js";
import {
  enumerateLineageMembers, isTreeHeadDrifted, lineageClosedIn, lineageMemberFiles, lineageRootFromEvents,
  lineageSlotClaimBusy,
} from "./lineageClose.js";
// 第 120 批：派生"被取代"（与 lead_preflight / 交付读面同一份实现）。计划面
// 复用它撤掉 delivery_packaged_undecided 这一个阻塞；执行面删树/删分支前重新
// 推导一次（证不出就跳过并如实记原因）。
import { createLineageSupersession, legalDeliveryDecision } from "./lineageSupersession.js";
// 第 150 批修正一：删树走 isolation.removeWorktree（rmSync，不跟进 junction；不再直接调
// `git worktree remove --force`——它在 Windows 上会跟进 junction 删掉树外文件）；删前对
// 树里的链接与索引标志的检查也复用 isolation 的实现，不另写一份。
import {
  collectTreeLinkHazards, findTreeLinkHazard, indexInventoryUnreliable, leadWorkspaceCloneRootPath,
  removeWorktree, removeWorktreeAdminEntry, splitIndexInventory, TREE_CONTAINS_JUNCTION,
  unlinkDirectoryLinkOnly,
} from "../isolation.js";
import { fileNameKey, sameDirectory } from "../platform/sameDirectory.js";
import { createReclaimOccupancyGate, reclaimOccupancyHold } from "../run/worktreeOccupancy.js";

/** 类别闭集（计划 items[].category 与计数键）。 */
export const RECLAIM_CATEGORIES = Object.freeze([
  "undeterminable", "out_of_scope", "running", "reuse_open", "pending_lead",
  "include_required", "tree_protection", "tree_shared", "reclaim",
]);

/** 保留理由闭集（action=keep 的 items[].reason）。 */
export const RECLAIM_KEEP_REASONS = Object.freeze([
  "transcript_unreadable", "twin_transcripts", "transcript_missing", "git_fact_failed", "lineage_refused",
  "registered_missing", "registration_ambiguous", "undeterminable",
  "source_worktree", "outside_worktrees_dir", "symlink_or_junction", "foreign_worktree", "private_clone",
  "non_terminal", "recent_event", "fresh_owner_heartbeat", "delivery_unsettled",
  "lineage_member_active", "slot_claim_fresh", "lineage_not_closed",
  "worker_question_unanswered",
  "delivery_packaged_undecided", "undecided_dirty_tree",
  "referenced_short_sha", "transcript_missing_unmerged", "reference_scan_failed",
  "head_drift", "has_kept_descendant", "tree_contains_junction",
  "shared_tree_kept", "husk_not_empty",
  "occupied_by_other_run", "occupancy_unprovable",
]);

/** apply 整体拒绝码闭集。拒绝 = 不再执行任何删除；其中 bundle_* 三码发生时
 * 保全目录与 bundle 文件可能已写盘（无害残留：目录名带时刻、不覆盖既有记
 * 录），其余码零删除、零写盘。preserve_dir_unsafe（第 150 批）：保全目录的归档祖先是
 * 链接、或真实路径不在受信的归档根下——备份会落到别处，零写盘拒绝。 */
export const RECLAIM_REFUSAL_CODES = Object.freeze([
  "plan_unreadable", "sha_mismatch", "repo_identity_mismatch",
  "preserve_dir_inside_target", "preserve_dir_unsafe", "run_dir_inside_target", "run_dir_mismatch",
  "bundle_create_failed", "bundle_verify_failed", "bundle_heads_mismatch",
]);

/** 最后一条绑定事件的新鲜阈（第 3 类）。 */
export const RECENT_BOUND_EVENT_MS = 15 * 60_000;

/** 脏树内容备份的单树字节上限（TD-374）：<runId>.diff 与全部未忽略新文件副本合计。
 * 超限的树不删（apply 记 skipped/dirty_backup_too_large，分支也不删）。 */
export const DIRTY_BACKUP_MAX_BYTES = 256 * 1024 * 1024;

/** 计划阶段只读 git 核对（各工作树 / 各分支 / 各会审谱系克隆）的并发上限（TD-404
 * 第二步）：这些核对彼此独立，串行跑是积压大时的主要耗时；上限同时约住本模块与
 * consultLineage 的克隆核对。 */
export const GIT_READ_CONCURRENCY = 6;

/** 转录事实缓存的格式版本：改精简事实的字段语义必须 +1（版本不符整份重建）。 */
const RECLAIM_FACTS_CACHE_VERSION = 2;

/** 转录事实缓存文件名（运行目录下）。只是加速：删掉它计划结果不变。 */
export const RECLAIM_FACTS_CACHE_FILE = ".reclaim-facts-cache.json";

/** 不计入近期活动（计划第 3 类与执行门共用的 recent_event 谓词）的绑定事件
 * 类型闭集（第 133 批）：只收 Lead 自己的记账事件——自身不启动也不续跑任何
 * 进程、也不表示补救正在进行，落在尾部时不重置 15 分钟窗口（先例：runSettle
 * 的 QUIET_WINDOW_IGNORED_EVENT_TYPES）。逐项理由：
 *   run.delivery_accepted / run.delivery_rejected——run_delivery_decide 的
 *     裁决记录，纯记账，不动任何进程；
 *   run.worktree_released / run.worktree_already_gone——采纳后 Lead 放树流程
 *     （upstreamSessionRelease）的良性结果：树已删/本就不在，不证明还有进程
 *     在写树；
 *   run.upstream_session_deleted / run.upstream_session_already_gone——同一
 *     流程的上游会话清理良性结果，纯记账；
 *   run.lineage_closed——runs lineage-close 的关闭记录；
 *   messages.collected——run_collect / runs collect 的读取记账；
 *   acceptance.recorded——wao accept 对非交付 run 的验收记账；
 *   run.lead_commit_check_outcome——runs verify-commit 核验结束后的结果记账
 *     （sol 会审 2；配对的 run.lead_commit_check_started 会启动真实核验命令，
 *     刻意照旧计入）。
 * 刻意**不收**（照旧计入窗口）：run.delivery_repackage_rejected——对回收它
 * 表示 Lead 正在补救（可能马上重试重新打包），与 runSettle 把它当纯审计事件
 * 的用途不同；树/会话释放的异常结果（run.worktree_release_failed、
 * run.worktree_release_skipped、run.upstream_session_delete_failed、
 * run.upstream_session_delete_skipped）——still_present 可能是仍有进程占着树，
 * not_tip 可能树正被别的运行使用，保守计入；验证/补验证/重新打包的开始与
 * 结果事件；任何 worker 事件。 */
export const RECENT_ACTIVITY_IGNORED_EVENT_TYPES = Object.freeze([
  "run.delivery_accepted",
  "run.delivery_rejected",
  "run.worktree_released",
  "run.worktree_already_gone",
  "run.upstream_session_deleted",
  "run.upstream_session_already_gone",
  "run.lineage_closed",
  "messages.collected",
  "acceptance.recorded",
  "run.lead_commit_check_outcome",
]);

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

/** 流式哈希整个文件（bundle 可能大到整读会撑爆堆——恒定内存，值与整读一致）。 */
function sha256FileHex(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", rejectHash);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function gitText(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  }).toString();
}

function gitReadOnly(args, cwd) {
  return gitText(["--no-optional-locks", ...args], cwd);
}

function gitOk(args, cwd) {
  try {
    gitText(args, cwd);
    return true;
  } catch {
    return false;
  }
}

const execFileAsync = promisify(execFile);

/** 计划阶段只读 git 的异步执行器（TD-404 第二步）：与 gitText 同一组参数、env 与
 * windowsHide，只把 execFileSync 换成异步 execFile（并发核对的底座）。 */
async function gitTextAsync(args, cwd) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  return String(stdout);
}

function gitReadOnlyAsync(args, cwd) {
  return gitTextAsync(["--no-optional-locks", ...args], cwd);
}

async function gitOkAsync(args, cwd) {
  try {
    await gitTextAsync(args, cwd);
    return true;
  } catch {
    return false;
  }
}

/** 有界并发 map：结果按输入顺序收（内部完成顺序无关），limit ≤ 1 时退化为逐个串行。 */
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

/** 计划阶段的异步 git 读缝：只给 computeTreeFingerprint / inspectLineageClone 用；
 * 缺省（apply 与既有调用方）仍走同步 gitText / gitReadOnly，apply 的 git 调用不动。 */
const ASYNC_GIT = Object.freeze({ readOnly: gitReadOnlyAsync, text: gitTextAsync });

/** --git-common-dir 在子目录里输出相对路径（../../.git 形态）：先 resolve 到
 * 调用 cwd 再 realpath，才能得到可比的绝对身份。 */
function commonDirOf(cwd) {
  return realpathSync(resolve(cwd, gitReadOnly(["rev-parse", "--git-common-dir"], cwd).trim()));
}

/** commonDirOf 的异步形态（计划阶段用；apply 仍走上面那份同步实现）。 */
async function commonDirOfAsync(cwd) {
  return realpathSync(resolve(cwd, (await gitReadOnlyAsync(["rev-parse", "--git-common-dir"], cwd)).trim()));
}

/** 决定 0102：私有克隆的盘面形状——目录下 .git 是目录（登记树的 .git 是文件），
 * 且 .git/objects/info/alternates 的至少一行（realpath 后）等于本仓 common dir
 * 的 objects（`git clone --shared` 的借用登记）。读不出/不匹配 → false，由调用
 * 方照旧外来处理。 */
function privateCloneAlternatesHit(treePath, gitCommonDir) {
  try {
    if (!lstatSync(join(treePath, ".git")).isDirectory()) return false;
    const repoObjects = realpathSync(join(gitCommonDir, "objects"));
    const alternates = readFileSync(join(treePath, ".git", "objects", "info", "alternates"), "utf8");
    for (const line of alternates.split(/\r?\n/)) {
      const t = line.trim();
      if (t.length === 0 || t.startsWith("#")) continue;
      if (samePath(realpathSync(resolve(treePath, t)), repoObjects)) return true;
    }
  } catch { /* 无 .git/alternates 或读不出：不认 */ }
  return false;
}

/** 流式哈希 git 输出（大 diff --binary 不整块落内存）。callerEnv：子进程的完整
 * env（如带私有索引副本 GIT_INDEX_FILE 的 process.env 副本；缺省 process.env），
 * 经 gitChildEnv 强制注入后传给子进程。 */
function hashGitOutput(args, cwd, callerEnv) {
  return new Promise((resolveHash, reject) => {
    const child = spawn("git", args, {
      cwd,
      env: gitChildEnv(callerEnv),
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const hash = createHash("sha256");
    child.stdout.on("data", (chunk) => hash.update(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolveHash(hash.digest("hex"));
      else reject(new Error(`git ${args.join(" ")} exited ${code}`));
    });
  });
}

function isBelow(child, ancestor) {
  if (typeof child !== "string" || typeof ancestor !== "string" || child.length <= ancestor.length) return false;
  const a = ancestor.endsWith(sep) ? ancestor : ancestor + sep;
  return child.startsWith(a);
}

function samePath(a, b) {
  return typeof a === "string" && typeof b === "string" && fileNameKey(a) === fileNameKey(b);
}

/**
 * 把树内链接危险分成两类（TD-493）：
 *   - 不安全（任一命中即整树保留）：dangling:*、unreadable:*，或目录链接不满足
 *     以下全部四条——① lstat 二次核实仍是链接本身；② realpath 目标严格在本树真实
 *     路径之内（排除树外与指向树根的自环）且目标是目录，目标也不在 skip 的嵌套在册
 *     worktree 内；③ 链接相对路径被 git 忽略且非受控（git check-ignore 不加
 *     --no-index，再叠加 ls-files 按 fileNameKey 折叠大小写的受控路径/祖先前缀
 *     冲突核对——防 Windows core.ignoreCase=true 下大小写不一致漏判受控路径）；
 *     ④ 前面条件全部可读可证。
 *   - 可安全先摘的本树内被忽略目录链接：safeInTreeIgnoredLinks（排序后的相对路径数组）。
 * 全程只读（lstat / realpath / check-ignore），不写盘、不摘链接。
 */
export function classifyReclaimTreeLinks(treePath, { treeReal = null, skip = [], isIgnored = null } = {}) {
  let rootReal = treeReal;
  if (rootReal == null) {
    try { rootReal = realpathSync(treePath); } catch { rootReal = null; }
  }
  if (rootReal == null) {
    return { safeInTreeIgnoredLinks: [], unsafeHazard: { path: ".", why: "tree_realpath_failed" } };
  }
  const rootKey = fileNameKey(rootReal);
  const skipRealKeys = [];
  for (const s of skip) {
    try {
      skipRealKeys.push(fileNameKey(realpathSync(join(treePath, s))));
    } catch { /* 嵌套路径解析不出时由词法 skip 承担 */ }
  }
  const ignoredOf = isIgnored ?? ((rel) => gitOk(["--no-optional-locks", "check-ignore", "-q", "--", rel], treePath));
  const hazards = collectTreeLinkHazards(treePath, { skip });
  const dirLinks = hazards.filter((h) => h.why === "directory_link");
  let trackedKeys = null;
  if (dirLinks.length > 0) {
    let lsFilesOut;
    try {
      lsFilesOut = gitReadOnly(["ls-files", "-z"], treePath);
    } catch {
      return { safeInTreeIgnoredLinks: [], unsafeHazard: { path: dirLinks[0].path, why: "ls_files_failed" } };
    }
    trackedKeys = new Set();
    for (const entry of lsFilesOut.split("\0")) {
      if (!entry) continue;
      const parts = entry.split("/");
      for (let i = 1; i <= parts.length; i += 1) {
        trackedKeys.add(fileNameKey(parts.slice(0, i).join("/")));
      }
    }
  }
  for (const h of hazards) {
    if (h.why !== "directory_link") return { safeInTreeIgnoredLinks: [], unsafeHazard: h };
    const linkAbs = join(treePath, h.path);
    const unsafe = (why) => ({ safeInTreeIgnoredLinks: [], unsafeHazard: { path: h.path, why } });
    let st;
    try { st = lstatSync(linkAbs); } catch (error) { return unsafe(`lstat_failed:${error?.code ?? "error"}`); }
    if (!st.isSymbolicLink()) return unsafe("lstat_not_link");
    let targetReal;
    try { targetReal = realpathSync(linkAbs); } catch { return unsafe("link_target_unresolvable"); }
    const targetKey = fileNameKey(targetReal);
    if (!isBelow(targetKey, rootKey)) return unsafe("link_target_outside_tree");
    if (skipRealKeys.some((k) => targetKey === k || isBelow(targetKey, k))) {
      return unsafe("link_target_nested_worktree");
    }
    try {
      if (!statSync(targetReal).isDirectory()) return unsafe("link_target_not_directory");
    } catch {
      return unsafe("link_target_unresolvable");
    }
    let ignored = false;
    try { ignored = ignoredOf(h.path) === true; } catch { ignored = false; }
    if (!ignored) return unsafe("link_not_ignored");
    if (trackedKeys.has(fileNameKey(h.path))) return unsafe("link_conflicts_tracked_index");
  }
  const safeInTreeIgnoredLinks = hazards
    .filter((h) => h.why === "directory_link")
    .map((h) => h.path)
    .sort();
  return { safeInTreeIgnoredLinks, unsafeHazard: null };
}

/** 解析 `git worktree list --porcelain`（含 detached 行）。 */
export function parseWorktreePorcelain(out) {
  const entries = [];
  let current = null;
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length).trim(), detached: false };
    } else if (current && line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length).trim();
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).trim();
    } else if (current && line.trim() === "detached") {
      current.detached = true;
    } else if (line.trim() === "") {
      if (current) { entries.push(current); current = null; }
    }
  }
  if (current) entries.push(current);
  return entries;
}

/** git status -z 记录解析：[{x, y, path}]（?? /!! 单状态；目录条目以 / 结尾）。 */
function parseStatusZ(out) {
  const records = [];
  for (const raw of out.split("\0")) {
    if (raw.length < 4) continue;
    let p = raw.slice(3);
    if (p.endsWith("/")) p = p.slice(0, -1);
    records.push({ x: raw[0], y: raw[1], path: p });
  }
  return records;
}

function dirtyFlagsFromStatus(records) {
  return {
    staged: records.some((r) => r.x !== " " && r.x !== "?" && r.x !== "!"),
    unstaged: records.some((r) => r.y !== " " && r.y !== "?" && r.y !== "!"),
    untracked: records.some((r) => r.x === "?" && r.y === "?"),
    ignored: records.some((r) => r.x === "!" && r.y === "!"),
  };
}

/**
 * 未跟踪+被忽略清单：逐文件记相对路径、所属类别、字节数、mtimeMs，按路径排序后取
 * sha256。git status --ignored 对整目录只报一行，目录在这里递归展开；遍历用
 * lstat，不跟随符号链接与 junction（链接本身记一行，不深入目标）。记字节数
 * 和 mtime 而不逐文件哈希，是为了不在大的忽略目录（如 node_modules）上花
 * 太久——这是有意取舍：指纹只回答"变没变"，不回答"变成了什么"。
 *
 * 类别（第 150 批修正二）= status 记录的两位状态码：未跟踪 `??`、被忽略 `!!`，受控文件的
 * 改动是它们的 XY 码；目录展开出来的文件继承所在记录的类。没有这一列时，两个文件在计划之
 * 后互换忽略身份（只改 .git/info/exclude），路径、字节数、mtime 和四个脏标志都不变，清单
 * 哈希也不变——apply 会备份新变成未忽略的那个，把原本该备份的那个随树删掉。计划与 apply
 * 用的是同一个函数，格式随它走，不需要兼容旧格式（旧计划到 apply 只会判 content_changed）。
 *
 * 读不出就失败（抛错，由调用方归 undeterminable / 跳过）：清单不完整会让
 * "变没变"的比对静默失真，不能跳过读不出的条目。
 *
 * nestedExcluded：在册嵌套 worktree 的相对路径集（"/" 分隔）。嵌套树有自己的
 * 计划条目与指纹，不并入外树清单——否则内树先删、外树重算清单就变了，外树
 * 被误判 content_changed，嵌套要两轮 apply 才清得完。
 *
 * io：读缝（测试注入 readdir/lstat 失败用；生产缺省 node:fs）。
 */
export function untrackedIgnoredManifest(treePath, records, nestedExcluded = [], io = { readdirSync, lstatSync }) {
  const lines = [];
  const excludedLower = new Set(nestedExcluded.map((p) => fileNameKey(p)));
  const isExcluded = (rel) => {
    const lower = fileNameKey(rel);
    if (excludedLower.has(lower)) return true;
    // 防御：record 落在嵌套树内部时按祖先前缀排除。
    let prefix = lower;
    for (let i = lower.indexOf("/"); i > 0; i = lower.indexOf("/", i + 1)) {
      prefix = lower.slice(0, i);
      if (excludedLower.has(prefix)) return true;
    }
    return false;
  };
  const recordLine = (rel, cls, st) => lines.push(`${rel}\t${cls}\t${st.size}\t${st.mtimeMs}\n`);
  const walk = (relDir, cls) => {
    let names;
    try {
      names = io.readdirSync(join(treePath, relDir), { withFileTypes: true });
    } catch (error) {
      throw new Error(`untrackedIgnoredManifest: readdir failed under ${relDir}: ${error?.code ?? error?.message}`);
    }
    for (const ent of names) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      if (isExcluded(rel)) continue;
      let st;
      try {
        st = io.lstatSync(join(treePath, rel));
      } catch (error) {
        throw new Error(`untrackedIgnoredManifest: lstat failed for ${rel}: ${error?.code ?? error?.message}`);
      }
      if (st.isSymbolicLink() || st.isFile()) recordLine(rel, cls, st);
      else if (st.isDirectory()) walk(rel, cls);
    }
  };
  for (const r of records) {
    if (isExcluded(r.path)) continue;
    const cls = `${r.x}${r.y}`;
    let st;
    try {
      st = io.lstatSync(join(treePath, r.path));
    } catch (error) {
      throw new Error(`untrackedIgnoredManifest: lstat failed for ${r.path}: ${error?.code ?? error?.message}`);
    }
    if (st.isSymbolicLink() || st.isFile()) recordLine(r.path, cls, st);
    else if (st.isDirectory()) walk(r.path, cls);
  }
  lines.sort();
  return Buffer.from(lines.join(""), "utf8");
}

/**
 * 树的内容指纹四件套 + 脏位。任一 git 调用或清单遍历失败 → 抛错（计划侧归
 * undeterminable，apply 侧归跳过）。
 * @param {string} treePath
 * @param {{nestedExcluded?: string[], git?: {readOnly: Function, text: Function}}} [opts]
 *   nestedExcluded：在册嵌套 worktree 的相对路径集；git：读缝（计划阶段注入异步
 *   执行器让多树核对并发；缺省同步，apply 与既有调用方的 git 调用不变）。
 */
export async function computeTreeFingerprint(treePath, { nestedExcluded = [], git = null } = {}) {
  const gitRead = git?.readOnly ?? gitReadOnly;
  const gitRun = git?.text ?? gitText;
  // TD-404：HEAD 与索引路径来自同一目录的同一次 rev-parse（原为两次调用；输出按参数顺序
  // 逐行打印：提交、索引路径）。形状不是两行就抛错——与原来任一次读失败同样归"读不出"，
  // 绝不猜着解析。
  const revParse = (await gitRead(["rev-parse", "HEAD", "--git-path", "index"], treePath))
    .split(/\r?\n/).map((l) => l.trim());
  while (revParse.length > 0 && revParse[revParse.length - 1] === "") revParse.pop();
  if (revParse.length !== 2 || revParse.some((l) => l.length === 0)) {
    throw new Error("computeTreeFingerprint: unexpected rev-parse output");
  }
  const [head, indexPath] = revParse;
  // 工作树 diff（diff ... HEAD）会经 diff.autoRefreshIndex 刷新并写回索引
  //（--no-optional-locks 也拦不住）：改在私有索引副本上跑，真实索引字节不动。
  // --cached 的 diff 不看工作树、不刷新，照旧直跑。
  const indexAbs = resolve(treePath, indexPath);
  const priv = createPrivateIndexCopy(indexAbs);
  let worktreeDiffSha256;
  try {
    worktreeDiffSha256 = await hashGitOutput([
      "--no-optional-locks", "diff", "--binary", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD",
    ], treePath, priv === null ? undefined : { ...process.env, ...priv.env });
  } finally {
    priv?.dispose();
  }
  const indexDiffSha256 = await hashGitOutput([
    "--no-optional-locks", "diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv", "--no-color",
  ], treePath);
  const records = parseStatusZ(await gitRun([
    "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching",
  ], treePath));
  return {
    head,
    worktreeDiffSha256,
    indexDiffSha256,
    untrackedIgnoredManifestSha256: sha256Hex(untrackedIgnoredManifest(treePath, records, nestedExcluded)),
    dirty: dirtyFlagsFromStatus(records),
  };
}


/**
 * 会审谱系克隆的判脏：与通用回收同一套 TD-374 判据——索引标志清点（skip-worktree、
 * assume-unchanged 等会把改动藏起来，清点不了就不判）+ computeTreeFingerprint 的 HEAD 与脏位。
 * 注入给 consultLineage 的回收计划/apply（那边不另写判脏）。
 * @param {string} clonePath
 * @param {{readOnly: Function, text: Function}|null} [git] 读缝：计划阶段注入异步执行器
 *   （多克隆判脏并发）；缺省同步（apply 走这一份，git 调用不变）。
 * @returns {Promise<{ok:true, head:string, dirty:object}|{ok:false, reason:"inventory_unreadable"|"dirty_unreadable"}>}
 */
export async function inspectLineageClone(clonePath, git = null) {
  const gitRead = git?.readOnly ?? gitReadOnly;
  try {
    // TD-404：-v 与 -s 合并成一次 `ls-files -v -s`（同一份输出拆回原两项输入），
    // 判定仍走 indexInventoryUnreliable——不是第二套规则。
    const inventory = splitIndexInventory(await gitRead(["ls-files", "-v", "-s"], clonePath));
    if (indexInventoryUnreliable(inventory.verbose, inventory.stage)) {
      return { ok: false, reason: "inventory_unreadable" };
    }
  } catch {
    return { ok: false, reason: "inventory_unreadable" };
  }
  try {
    const fp = await computeTreeFingerprint(clonePath, { git });
    return { ok: true, head: fp.head, dirty: fp.dirty };
  } catch {
    return { ok: false, reason: "dirty_unreadable" };
  }
}

/** 转录事实缓存的路径（运行目录下）。 */
function reclaimFactsCachePath(runDirAbs) {
  return join(runDirAbs, RECLAIM_FACTS_CACHE_FILE);
}

/**
 * 精简事实的形状校验（缓存读入时整份校验）：字段缺席、类型不对、枚举值不在闭集
 * 都算"内容不像样"，整份丢弃重建。刻意只认计划阶段真正消费的那些字段。
 */
function isCachedFileFacts(facts) {
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) return false;
  if (!(facts.declaredPath === null || typeof facts.declaredPath === "string")) return false;
  if (!Array.isArray(facts.roots) || facts.roots.some((r) => typeof r !== "string")) return false;
  if (!(facts.state === null || typeof facts.state === "string")) return false;
  if (!(facts.lastTs === null || typeof facts.lastTs === "string")) return false;
  if (!(facts.decision === null || facts.decision === "accepted" || facts.decision === "rejected")) return false;
  if (typeof facts.packaged !== "boolean") return false;
  if (!(facts.worktreeForm === null || typeof facts.worktreeForm === "string")) return false;
  if (!(facts.lineageRoot === null || typeof facts.lineageRoot === "string")) return false;
  if (typeof facts.lineageClosed !== "boolean") return false;
  if (typeof facts.workerQuestion !== "boolean") return false;
  if (!(facts.startedContinuationParent === null || typeof facts.startedContinuationParent === "string")) return false;
  if (!(facts.startedContinuationPriorRunId === null || typeof facts.startedContinuationPriorRunId === "string")) return false;
  return typeof facts.empty === "boolean";
}

/** 已由启动过的续修子运行回答的父 runId 集合（来自 per-file 事实索引）。 */
function answeredQuestionParentsFromFileFacts(fileFacts) {
  const out = new Set();
  for (const facts of fileFacts?.values?.() ?? []) {
    if (facts?.ok !== true) continue;
    // 已启动续修子运行回答过的提问运行：直接父运行与它绑定 resume 的 priorRunId
    // （C 启动失败后从 C 续出 G：G.parentRunId=C，G.priorRunId=Q）。
    if (typeof facts.startedContinuationParent === "string") {
      out.add(facts.startedContinuationParent);
    }
    if (typeof facts.startedContinuationPriorRunId === "string") {
      out.add(facts.startedContinuationPriorRunId);
    }
  }
  return out;
}

/**
 * 读运行目录下的转录事实缓存。读不出 / 版本不符 / 内容不像样 → null（整份重建，
 * 缓存只是加速，绝不让坏缓存影响计划）。
 */
function loadReclaimFactsCache(runDirAbs) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(reclaimFactsCachePath(runDirAbs), "utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.version !== RECLAIM_FACTS_CACHE_VERSION) return null;
  const files = parsed.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return null;
  for (const [path, entry] of Object.entries(files)) {
    if (typeof path !== "string" || path.length === 0) return null;
    if (!entry || typeof entry !== "object") return null;
    if (!Number.isFinite(entry.size) || !Number.isFinite(entry.mtimeMs)) return null;
    if (!isCachedFileFacts(entry.facts)) return null;
  }
  return { version: RECLAIM_FACTS_CACHE_VERSION, files };
}

/** 写缓存：临时文件 + rename（原子替换；写不进去就算了，不影响计划）。 */
function writeReclaimFactsCache(runDirAbs, entries) {
  const target = reclaimFactsCachePath(runDirAbs);
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({
      version: RECLAIM_FACTS_CACHE_VERSION,
      files: Object.fromEntries(entries),
    }), "utf8");
    renameSync(tmp, target);
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* 加速面：失败不影响计划 */ }
  }
}

/**
 * 转录事实索引：三处枚举（runs/ 平铺 + projects/* 桶 + runs-archive/<yyyy-mm>/
 * 归档面，与 lineageClose 的成员枚举同一文件集）的全部转录只读**一次**，派生：
 *   byRun         runId → { files, twin, declared/declaredReal(孪生须全票一致) }
 *   byRoot        rootRunId → 候选文件集（自身 + 绑定该 root 的成员文件；喂给
 *                 enumerateLineageMembers 预筛，成员判据与全量一致）
 *   byDeclaredReal 声明工作树 realpath（Windows 上小写）→ runId 集（apply 按树找全部成员）
 *   fileStamps    path → {size, mtimeMs}（apply 删树前增量刷新的比对基准）
 *   fileFacts     path → per-file 事实（声明绑定、线系归属、终态/活动时刻/裁决/
 *                 打包/闭态等精简事实；刷新时未变的文件直接沿用）
 *   readFn        path → Promise<{ok, events}>——**按需**读完整事件（线系枚举与
 *                 被取代派生要完整事件；只对这些少数文件读盘；memo 按 LRU 有界，
 *                 maxReadMemo 条、默认 64——批量普查不预装，读后即放）
 * 毒化面 poison（全局拒绝全部线系枚举）：任一转录不可读、或归档枚举 skipped
 *（含归档根读不出）——文件内容未知时无法判定它属于哪条线系，只能全局保守，
 * 与 lineageClose 全量候选集下的行为一致。孪生状态冲突**不进全局毒化**：两份
 * 转录都可读，冲突 runId 归属哪条线系是已知的（byRoot 照常收录），只有包含该
 * 孪生的线系会被 enumerateLineageMembers 自己拒绝（twin_state_mismatch），无
 * 关线系照常枚举——同样与 lineageClose 一致。
 *
 * TD-404 第二步（factsCache: true，只给计划阶段）：按"路径 + size + mtimeMs"读
 * 精简事实缓存，未变的文件不再解析（转录只追加，结束的运行不再变；size/mtime
 * 不变即内容不变——与 apply 增量刷新同一前提）；变了的文件现读、重算、回写。
 * 缓存不存完整事件、也从不改变任何判定：删掉缓存只会让计划多做几遍解析。
 * apply 不带这个选项——执行前复核始终现读磁盘。
 */
export async function buildTranscriptFacts(runDirAbs, { factsCache = false, maxReadMemo = 64 } = {}) {
  // 第 120 批续修（N1/R1）：先严格枚举。桶/存储根读不出时严格枚举抛出——退回
  // 非严格清单（计划其余逻辑保持 b120 之前的样子），并记下"枚举不完整"：
  // 派生读器据此不出任何"被取代"依据（看不全清单时不能断言谱系里没有环），
  // 计划据此不出任何删除项（P1）。归档扫描报 skipped（月份目录读不出、链接
  // 不跟随等）同样是枚举不完整——看不见归档里的转录，就分不清"没有转录"与
  // "读不到转录"。
  let enumerated;
  let enumerationIncomplete = false;
  try {
    enumerated = lineageMemberFiles(runDirAbs, { strict: true });
  } catch {
    enumerationIncomplete = true;
    enumerated = lineageMemberFiles(runDirAbs);
  }
  const { files, skipped: archiveSkipped } = enumerated;
  if (archiveSkipped.length > 0) enumerationIncomplete = true;
  const cached = factsCache && !enumerationIncomplete ? loadReclaimFactsCache(runDirAbs) : null;
  let cacheDirty = factsCache && cached === null;
  const cacheEntries = new Map();
  // 完整事件的 memo 按 LRU 有界（默认 64 条；批量普查不预装——几千份转录的
  // 事件数组全钉在堆上就是 OOM 的来路）。cap<=0 完全不 memo。
  const readMemo = new Map();
  const inFlight = new Map(); // 在途读（同一路径并发请求只解析一次）
  const memoizeRead = (path, value) => {
    if (!(maxReadMemo > 0)) return;
    if (readMemo.has(path)) readMemo.delete(path);
    else if (readMemo.size >= maxReadMemo) readMemo.delete(readMemo.keys().next().value);
    readMemo.set(path, value);
  };
  const readFn = (path) => {
    if (readMemo.has(path)) {
      const hit = readMemo.get(path);
      readMemo.delete(path);
      readMemo.set(path, hit); // 命中刷新 LRU 新近度
      return Promise.resolve(hit);
    }
    if (!inFlight.has(path)) {
      const task = (async () => {
        try {
          const value = { ok: true, events: await readTranscript(path) };
          memoizeRead(path, value);
          return value;
        } catch {
          const value = { ok: false };
          memoizeRead(path, value);
          return value;
        } finally {
          inFlight.delete(path);
        }
      })();
      inFlight.set(path, task);
    }
    return inFlight.get(path);
  };
  const byRun = new Map();
  for (const f of files) {
    const runId = f.name.replace(/\.jsonl$/, "");
    if (!byRun.has(runId)) byRun.set(runId, { runId, files: [] });
    byRun.get(runId).files.push(f);
  }
  const unreadable = new Set();
  const twinMismatch = [];
  const fileStamps = new Map();
  const fileFacts = new Map();
  for (const f of files) {
    const runId = f.name.replace(/\.jsonl$/, "");
    fileFacts.set(f.path, { ok: false, runId, declaredPath: null, declaredReal: null, roots: null });
    let st = null;
    try {
      st = statSync(f.path);
      fileStamps.set(f.path, { size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* stat 失败：该文件按不可读处理 */ }
    if (st === null) continue;
    const hit = cached?.files?.[f.path];
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) {
      fileFacts.set(f.path, fileFactsFromCached(f, runId, hit.facts));
      cacheEntries.set(f.path, hit);
      continue;
    }
    let events;
    try {
      events = await readTranscript(f.path);
    } catch {
      continue; // 读不出：不缓存（下次仍要现读，毒化面照旧）
    }
    // 事件不进 memo（有界面只归 readFn；批量普查派生完事实即放——全量预装会把
    // 几 GB 的事件数组钉在堆上直到扫描结束）。
    const facts = deriveFileFacts(f, events);
    fileFacts.set(f.path, facts);
    if (factsCache) {
      cacheEntries.set(f.path, { size: st.size, mtimeMs: st.mtimeMs, facts: cachedFileFacts(facts) });
      cacheDirty = true;
    }
  }
  for (const entry of byRun.values()) {
    const perFile = entry.files.map((f) => fileFacts.get(f.path));
    if (perFile.some((r) => r?.ok !== true)) {
      unreadable.add(entry.runId);
      continue;
    }
    entry.twin = entry.files.length > 1;
    const declaredPerFile = perFile.map((r) => r.declaredPath);
    // 孪生声明的绑定须全票一致；单文件照读。失效声明路径不绑定。
    entry.declared = entry.twin
      ? (declaredPerFile.every((d) => typeof d === "string") && new Set(declaredPerFile).size === 1
        ? declaredPerFile[0]
        : null)
      : declaredPerFile[0];
    if (entry.declared != null) {
      entry.declaredReal = perFile[0].declaredReal ?? null;
    }
    if (entry.twin) {
      const states = perFile.map((r) => r.state);
      if (states.some((s) => s !== states[0])) twinMismatch.push(entry.runId);
    }
  }
  const { byDeclaredReal, byRoot } = aggregateFileFacts(files, fileFacts);
  let poison = null;
  if (unreadable.size > 0) {
    poison = { reason: "transcript_unreadable", detail: [...unreadable][0] };
  } else if (archiveSkipped.length > 0) {
    poison = {
      reason: "archive_enumeration_skipped",
      detail: archiveSkipped[0]?.dir ?? archiveSkipped[0]?.file ?? "",
    };
  }
  if (cached !== null) {
    // 库里少了一些文件（被删/归档移走）：顺手重写，别让旧条目一直留着。
    if (Object.keys(cached.files).length !== cacheEntries.size) cacheDirty = true;
  }
  if (factsCache && !enumerationIncomplete && cacheDirty) {
    writeReclaimFactsCache(runDirAbs, cacheEntries);
  }
  // twinMismatch 不进全局毒化（见函数注释）；线系内拒绝由 enumerateLineageMembers
  // 按 byRoot 候选集自己完成。
  return {
    files,
    byRun,
    byRoot,
    byDeclaredReal,
    unreadable,
    twinMismatch,
    poison,
    readFn,
    fileStamps,
    fileFacts,
    enumerationIncomplete,
  };
}

/** per-file 事实派生：声明绑定（run.started.worktreePath）、线系归属（自身 ∪
 * bound session_reuse / background_submitted 的 rootRunId）、以及计划分类要用的
 * 精简事实（终态、最后计入活动时刻、合法裁决、打包、闭态、私有克隆形态、空文件）。
 * 全是事件数组的纯投影——缓存存的就是这一份，命中时不重解析事件。 */
function deriveFileFacts(f, events) {
  const runId = f.name.replace(/\.jsonl$/, "");
  const started = events.find((e) => e && e.type === "run.started" && e.runId === runId);
  const path = typeof started?.worktreePath === "string" ? started.worktreePath : null;
  let declaredReal = null;
  if (path != null) {
    try {
      declaredReal = realpathSync(resolve(path));
    } catch { /* 声明路径已失效：不绑定 */ }
  }
  const roots = new Set([runId]);
  let lineageRoot = null;
  for (const e of events) {
    if (!e || e.runId !== runId) continue;
    if (e.type === "run.session_reuse" || e.type === "run.background_submitted") {
      if (typeof e.rootRunId === "string") {
        roots.add(e.rootRunId);
        if (lineageRoot === null) lineageRoot = e.rootRunId; // 与 lineageRootFromEvents 同一取法：首条
      }
    }
  }
  const packaged = hasPackagedDelivery(events, runId);
  const continuationTargets = startedContinuationTargets(events, runId);
  return {
    ok: true,
    runId,
    declaredPath: path,
    declaredReal,
    roots: [...roots],
    state: lastBoundState(events, runId),
    lastTs: lastCountedActivityTs(events, runId),
    decision: deliveryDecision(events, runId),
    packaged,
    worktreeForm: typeof started?.worktreeForm === "string" ? started.worktreeForm : null,
    lineageRoot,
    lineageClosed: lineageClosedIn(events, runId),
    workerQuestion: isWorkerQuestionTerminal(events, runId),
    startedContinuationParent: continuationTargets?.parentRunId ?? null,
    startedContinuationPriorRunId: continuationTargets?.priorRunId ?? null,
    empty: events.length === 0,
  };
}

/** 缓存条目里存的精简事实（不存完整事件）。 */
function cachedFileFacts(facts) {
  return {
    declaredPath: facts.declaredPath,
    roots: facts.roots,
    state: facts.state,
    lastTs: facts.lastTs,
    decision: facts.decision,
    packaged: facts.packaged,
    worktreeForm: facts.worktreeForm,
    lineageRoot: facts.lineageRoot,
    lineageClosed: facts.lineageClosed,
    workerQuestion: facts.workerQuestion,
    startedContinuationParent: facts.startedContinuationParent,
    startedContinuationPriorRunId: facts.startedContinuationPriorRunId,
    empty: facts.empty,
  };
}

/** 缓存命中 → 本轮 per-file 事实：声明路径的 realpath 必须现算（目录可能刚被删），
 * 其余字段来自缓存（同 size/mtime 的内容解析结果）。 */
function fileFactsFromCached(f, runId, cached) {
  let declaredReal = null;
  if (cached.declaredPath != null) {
    try {
      declaredReal = realpathSync(resolve(cached.declaredPath));
    } catch { /* 声明路径已失效：不绑定 */ }
  }
  return { ...cached, ok: true, runId, declaredReal };
}

/** per-file 事实 → 聚合索引（byDeclaredReal / byRoot）。索引构造与 apply 删树
 * 前的增量刷新共用本折叠，保证两边语义同一：不可读 run 只保留自身归属；声明
 * 绑定须孪生全票一致；线系归属按 run 的全部文件取并集（孪生候选集超集，成
 * 员判据只依赖每个文件自身的事件）。 */
function aggregateFileFacts(files, fileFacts) {
  const byRunFiles = new Map();
  for (const f of files) {
    const runId = fileFacts.get(f.path)?.runId ?? f.name.replace(/\.jsonl$/, "");
    if (!byRunFiles.has(runId)) byRunFiles.set(runId, []);
    byRunFiles.get(runId).push(f);
  }
  const byDeclaredReal = new Map();
  const byRoot = new Map();
  for (const [runId, fs] of byRunFiles) {
    if (fs.some((f) => fileFacts.get(f.path)?.ok !== true)) {
      // 绑定关系读不出来，只保留自身归属；毒化面由调用方另行全局拒绝。
      if (!byRoot.has(runId)) byRoot.set(runId, []);
      byRoot.get(runId).push(...fs);
      continue;
    }
    const declaredPaths = fs.map((f) => fileFacts.get(f.path).declaredPath);
    const unanimous = declaredPaths.every((d) => typeof d === "string")
      && new Set(declaredPaths).size === 1;
    if (unanimous) {
      const real = fileFacts.get(fs[0].path).declaredReal;
      if (real != null) {
        const key = fileNameKey(real);
        if (!byDeclaredReal.has(key)) byDeclaredReal.set(key, []);
        byDeclaredReal.get(key).push(runId);
      }
    }
    const roots = new Set([runId]);
    for (const f of fs) {
      for (const r of fileFacts.get(f.path).roots) roots.add(r);
    }
    for (const root of roots) {
      if (!byRoot.has(root)) byRoot.set(root, []);
      byRoot.get(root).push(...fs);
    }
  }
  return { byDeclaredReal, byRoot };
}

/**
 * apply 删每棵树前的增量刷新（磁盘现状）：现枚举三处文件集，逐文件 stat；
 * 新出现的文件与 size/mtimeMs 变了的文件现读、重算 per-file 事实，未变的沿
 * 用索引事实（转录只追加——size/mtime 不变即内容不变；不做每棵树的全量重
 * 读）。据此重折叠 byDeclaredReal / byRoot：删树前的成员名单与线系枚举候
 * 选集都用它，不用 apply 开头那份（索引建好之后新绑上来的运行/成员只有这里
 * 看得到）。读不出的新文件（或内容变了却读不出的文件）→ 调用方按"无法判
 * 定"跳过这棵树。stat 失败同样如此（返回 statFailed）。
 */
export async function refreshTranscriptFacts(transcripts, runDirAbs) {
  // 第 120 批续修（L2）：执行期刷新用严格枚举——桶/存储根读不出时抛出（调用方
  // 已按"无法判定"跳过），不能静默漏掉读不出的桶。
  const fresh = lineageMemberFiles(runDirAbs, { strict: true });
  for (const f of fresh.files) {
    let st;
    try {
      st = statSync(f.path);
    } catch {
      return { ...fresh, statFailed: f.path, unreadableNow: [], byDeclaredReal: new Map(), byRoot: new Map() };
    }
    const prev = transcripts.fileStamps.get(f.path);
    if (prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs
      && transcripts.fileFacts.get(f.path)?.ok === true) {
      continue; // 未变：沿用索引事实
    }
    let events;
    try {
      events = await readTranscript(f.path);
    } catch {
      return {
        ...fresh,
        statFailed: null,
        unreadableNow: [f.path],
        byDeclaredReal: new Map(),
        byRoot: new Map(),
      };
    }
    transcripts.fileFacts.set(f.path, deriveFileFacts(f, events));
    transcripts.fileStamps.set(f.path, { size: st.size, mtimeMs: st.mtimeMs }); // 后续树的刷新以本次为基准
  }
  const { byDeclaredReal, byRoot } = aggregateFileFacts(fresh.files, transcripts.fileFacts);
  return { ...fresh, statFailed: null, unreadableNow: [], byDeclaredReal, byRoot };
}

function lastBoundState(events, runId) {
  let state = null;
  for (const e of events) {
    if (e && e.type === "run.state_change" && e.runId === runId && typeof e.to === "string") state = e.to;
  }
  return state;
}

/** 运行是否"尚未终态"（计划分类第 3 类与执行期普通分支门共用同一谓词）。 */
function isNonTerminalState(state) {
  return typeof state === "string" && !TERMINAL_STATES.includes(state);
}

/** 最后一条**计入近期活动**的绑定事件时刻（ISO 字符串；无可计事件 → null）。
 * 计划分类第 3 类与执行门 stillActiveFromDisk 共用这一个取法（第 133 批）：
 * 从尾往前找第一条绑定且不在 RECENT_ACTIVITY_IGNORED_EVENT_TYPES 里的事件
 * ——Lead 的记账事件不重置 15 分钟窗口。孪生副本由调用方各自取值再取最大。 */
function lastCountedActivityTs(events, runId) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const e = events[i];
    if (e && e.runId === runId && typeof e.ts === "string"
      && !RECENT_ACTIVITY_IGNORED_EVENT_TYPES.includes(e.type)) {
      return e.ts;
    }
  }
  return null;
}

function deliveryDecision(events, runId) {
  // 第 120 批续修（G3）：与派生模块的 legalDeliveryDecision 是同一份判定（采纳
  // 必须 validateDeliveryFacts 合法；拒收沿用事件类型口径），计划分类与执行
  // 放行共用，不另写。
  return legalDeliveryDecision(events, runId);
}

function hasPackagedDelivery(events, runId) {
  return events.some((e) => e && e.type === "run.delivery_created" && e.runId === runId);
}

/** 主工作树当前检出的分支（refs/heads/* 短名）；detached、branch 缺失或非
 * refs/heads/* → null。repoIdentity 与交付读面的 adoption 查询（决定 0098，
 * application/adoptionQuery.js）共用——"主分支"的判定只有这一份。 */
export function mainWorktreeBranch(main) {
  if (!main || typeof main !== "object") return null;
  const branch = main.branch;
  if (typeof branch !== "string" || !branch.startsWith("refs/heads/")) return null;
  return branch.slice("refs/heads/".length);
}

/** 仓库身份事实（git 为准）。失败 → 抛错（plan 整体失败）。 */
async function repoIdentity(repoCwd) {
  const gitCommonDir = await commonDirOfAsync(repoCwd);
  const worktrees = parseWorktreePorcelain(await gitReadOnlyAsync(["worktree", "list", "--porcelain"], repoCwd));
  const main = worktrees[0];
  if (!main) throw new Error(`worktree reclaim: no worktrees listed for ${repoCwd}`);
  const mainWorktreePath = realpathSync(main.path);
  const mainBranch = mainWorktreeBranch(main);
  return { gitCommonDir, mainWorktreePath, mainBranch, mainHead: main.head ?? null, worktrees };
}

/** 从盘根到 path 逐级 lstat：任一级是符号链接/junction（或读不出）即 false。
 * 范围父树的资格判定用——登记路径穿链接的父树不做范围根。 */
function pathFreeOfSymlinks(p) {
  const levels = [];
  let cur = resolve(p);
  for (;;) {
    levels.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const level of levels.reverse()) {
    let st;
    try {
      st = lstatSync(level);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) return false;
  }
  return true;
}

/**
 * 范围根闭集：主检出的 .wao-worktrees（恒在列，存在与否只影响枚举）+ 每个
 * 满足全部资格的关联工作树 W 的 <W>/.wao-worktrees：在 porcelain 登记、与
 * 主检出同一 common git dir、目录在盘且非链接、登记路径逐级无链接。根的
 * real 用未再解析的 join 形态——范围形状按树真实路径的父目录精确比对，根
 * 自身是链接时其下树的 realpath 会解析到别处而不命中（保守保留）。
 */
async function allowedWorktreeRoots(repo, limit = GIT_READ_CONCURRENCY) {
  const roots = [{
    real: join(repo.mainWorktreePath, ".wao-worktrees"),
    parentReal: repo.mainWorktreePath,
    gitCommonDir: repo.gitCommonDir,
    linked: false,
  }];
  const candidates = [];
  for (const wt of repo.worktrees.slice(1)) {
    const raw = resolve(wt.path);
    let real;
    try {
      real = realpathSync(raw);
    } catch {
      continue; // 目录缺失：当不了范围父树（该登记自身归 registered_missing）
    }
    if (samePath(real, repo.mainWorktreePath)) continue;
    if (!pathFreeOfSymlinks(raw)) continue;
    candidates.push({ raw, real });
  }
  // TD-138：先做不起进程的目录检查——绝大多数关联工作树没有自己的
  // .wao-worktrees（只有其中嵌套过 WAO 运行的才有），省掉它们的 git 归属
  // 证明。两个核对彼此独立，先后不影响结果集与登记顺序。
  const nested = [];
  for (const c of candidates) {
    const rootRaw = join(c.real, ".wao-worktrees");
    let st;
    try {
      st = lstatSync(rootRaw);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    nested.push({ c, rootRaw });
  }
  // 每个关联工作树的 common dir 核对彼此独立 → 有界并发（结果按登记顺序收）。
  const commons = await mapConcurrent(nested, limit, async ({ c }) => {
    try {
      return await commonDirOfAsync(c.raw);
    } catch {
      return null;
    }
  });
  nested.forEach(({ c, rootRaw }, i) => {
    const common = commons[i];
    if (common === null || !samePath(common, repo.gitCommonDir)) return;
    roots.push({ real: rootRaw, parentReal: c.real, gitCommonDir: repo.gitCommonDir, linked: true });
  });
  return roots;
}

/** 公开仓库引用面（docs/、.wao/decisions/、README.md）的单文件上限：超过按策略
 * 跳过（不是失败）——这是既有行为，保持不变。 */
const PUBLIC_SCAN_MAX_FILE_BYTES = 2 * 1024 * 1024;

/** --ref-root（私有记录）的单文件上限：超过按"引用面读不出、无法断言"处理
 * （failed），不静默跳过——跳过就是少扫，未合并分支会失去引用保护。
 * ref-root **不设总量上限**：逐文件读、逐文件抽短 SHA，私有记录从 1.8 MB 长到
 * 任意大都不影响判定（第 209 批 sol 会审必改）。 */
export const REF_ROOT_MAX_FILE_BYTES = 8 * 1024 * 1024;

/**
 * 被清退仓库的 docs/、.wao/decisions/、README.md（以及 --ref-root 指定的目录里
 * 的 .md 文件）中出现过的 7 位短 SHA 集合。
 * 只对未并入主分支的分支消费（已并入的分支删掉后提交仍从 main 可达）：
 *   - 公开面：目标缺席（ENOENT）是正常形态（没有 docs/ 或 README 的仓库），不算
 *     失败；在场却读不出才算。单文件超过 2 MB 按策略跳过（不是失败）。
 *   - ref-root：任何读不全都算失败（`failed=true`）——包括扫描途中目录/文件消失
 *     的 ENOENT、权限等其它读错误、以及超过单文件上限。显式给的引用面扫不全，
 *     就不能断言"未被引用"，未并入分支归 undeterminable
 *     （reference_scan_failed），与权限错误同一路径，绝不静默少扫。
 * 任一失败即整份按"引用面读不出"处理；计划里记下 ref-root 清单，计划 sha 因而
 * 绑定它。io：读缝（测试注入读失败用；生产缺省 node:fs）。
 */
function referencedShortShas(repoRoot, io = { lstatSync, readFileSync, readdirSync }, refRoots = []) {
  const shas = new Set();
  let failed = false;
  const scanFile = (p, {
    missingIsFailure = false,
    maxBytes = PUBLIC_SCAN_MAX_FILE_BYTES,
    oversizeFails = false,
  } = {}) => {
    let text = null;
    try {
      const st = io.lstatSync(p);
      if (!st.isFile()) {
        // Dirent 说是文件、lstat 说不是（扫描途中被换掉）：ref-root 面无法断言。
        if (missingIsFailure) failed = true;
        return;
      }
      if (st.size > maxBytes) {
        // 超过上限：公开面按策略跳过（既有行为）；ref-root 面按无法断言处理。
        if (oversizeFails) failed = true;
        return;
      }
      text = io.readFileSync(p, "utf8");
    } catch (error) {
      if (missingIsFailure || error?.code !== "ENOENT") failed = true;
      return;
    }
    for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
      // 只收恰好 7 位的形态——冻结文本引用的就是短 SHA；更长的全 SHA 字段
      // （如 deliveryCommit）不构成短引用证据。
      if (m[0].length === 7) shas.add(m[0]);
    }
  };
  const walk = (dir, {
    markdownOnly = false,
    missingIsFailure = false,
    maxBytes = PUBLIC_SCAN_MAX_FILE_BYTES,
    oversizeFails = false,
  } = {}) => {
    let names;
    try {
      names = io.readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (missingIsFailure || error?.code !== "ENOENT") failed = true;
      return;
    }
    for (const ent of names) {
      const p = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(p, { markdownOnly, missingIsFailure, maxBytes, oversizeFails });
      } else if (ent.isFile()) {
        if (markdownOnly && !/\.md$/i.test(ent.name)) continue;
        scanFile(p, { missingIsFailure, maxBytes, oversizeFails });
      }
    }
  };
  walk(join(repoRoot, "docs"));
  walk(join(repoRoot, ".wao", "decisions"));
  scanFile(join(repoRoot, "README.md"));
  // --ref-root：目录下的 .md 也算引用面（文档只提到目录不算加载，但短 SHA 就是
  // 写在这些 .md 里的）。路径由调用方解析成绝对路径。这一面扫不全即失败。
  for (const root of refRoots) {
    walk(root, {
      markdownOnly: true,
      missingIsFailure: true,
      maxBytes: REF_ROOT_MAX_FILE_BYTES,
      oversizeFails: true,
    });
  }
  return { shas, failed };
}

function isDirEmpty(path) {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false; // 读不了按非空保守处理
  }
}

/**
 * 普查+分类+写计划（只读，除写出计划文件与运行目录下的转录事实缓存）。
 * @param {object} p
 * @param {string} p.repoCwd 被清退仓库（任意目录，git 解析到仓库级事实）
 * @param {string} p.runDir 转录目录（三处枚举的根）
 * @param {string[]} [p.includeRunIds] --include 点名的 runId（豁免第 6 类）
 * @param {string} [p.outPath] 计划写出路径
 * @param {Function} [p.now] 时钟缝
 * @param {object} [p.referenceScanIo] 引用扫描读缝（测试注入读失败；缺省 node:fs）
 * @param {string[]} [p.refRoots] 额外引用面（--ref-root，绝对路径；目录下的 .md
 *   也纳入短 SHA 收集）。记进计划的 refRoots 字段——计划 sha 因而绑定这份清单，
 *   apply 的 sha 校验保证两边看到的是同一组 ref-root。
 * @param {number} [p.gitConcurrency] 只读 git 核对的并发上限（测试缝；缺省
 *   GIT_READ_CONCURRENCY）。只影响并发度，不影响任何判定的顺序或结果。
 * @returns {Promise<{plan: object, planSha256: string, outPath: string}>}
 */
export async function planWorktreeReclaim({
  repoCwd, runDir, includeRunIds = [], outPath, now = Date.now, referenceScanIo, refRoots = [],
  gitConcurrency = GIT_READ_CONCURRENCY,
}) {
  const limit = Math.max(1, Math.floor(Number.isFinite(gitConcurrency) ? gitConcurrency : GIT_READ_CONCURRENCY));
  const repo = await repoIdentity(repoCwd);
  const allowedRoots = await allowedWorktreeRoots(repo, limit);
  const scopeRootOf = (real) => allowedRoots.find((r) => samePath(dirname(real), r.real)) ?? null;
  const runDirAbs = resolve(runDir);
  const included = new Set(includeRunIds);
  const refRootList = [...new Set(refRoots.map((root) => resolve(root)))];
  const refScan = referencedShortShas(repo.mainWorktreePath, referenceScanIo, refRootList);

  const transcripts = await buildTranscriptFacts(runDirAbs, { factsCache: true });
  const answeredQuestionParents = answeredQuestionParentsFromFileFacts(transcripts.fileFacts);
  // 第 120 批续修（审查 B3）：派生"被取代"的读器复用转录事实索引——成员候选
  // 直接取索引的 byRoot（零额外 I/O，不做全库字节预筛），转录内容也走同一份
  // 共享 memo（缓存命中的文件只在需要完整事件时现读）。
  const supersession = createLineageSupersession({
    runDir: runDirAbs,
    readTranscriptFn: async (path) => {
      const r = await transcripts.readFn(path);
      if (r.ok !== true) throw new Error("transcript unreadable");
      return r.events;
    },
    files: transcripts.files,
    // 第 120 批续修（N1）：计划侧的清单可能因枚举失败而不完整——此时不出任何
    // "被取代"依据（看不全清单就不能断言谱系里没有环）。归档 skipped 走既有的
    // lineage_refused 毒化面，不在这里。
    filesIncomplete: transcripts.enumerationIncomplete === true,
    memberFilesForRoot: (rootRunId) => transcripts.byRoot.get(rootRunId) ?? [],
  });
  const supersessionCache = new Map(); // runId → {lineageClosed, supersededByRunId}
  async function supersessionOf(runId) {
    if (!supersessionCache.has(runId)) {
      let derived = { lineageClosed: false, supersededByRunId: null };
      try {
        const events = await fullEventsOf(runId);
        if (Array.isArray(events)) {
          const r = await supersession.forRun({ runId, events });
          derived = {
            lineageClosed: r.lineageClosed === true,
            supersededByRunId: typeof r.supersededByRunId === "string" ? r.supersededByRunId : null,
          };
        }
      } catch { /* 派生读不出：不推导（保持待裁决） */ }
      supersessionCache.set(runId, derived);
    }
    return supersessionCache.get(runId);
  }
  const runInfoCache = new Map();
  /** 线系闭态（分类门与树成员门共用）：读根转录的 bound 闭态事实。 */
  function lineageClosedOf(runId) {
    const info = runInfo(runId);
    const root = info.lineageRoot ?? runId;
    const rootInfo = runInfo(root);
    return rootInfo.facts ? rootInfo.lineageClosed === true : false;
  }
  /** 第 331a 批：未答复的 worker 提问（无已启动续修子运行、谱系未关闭）→ 留树。 */
  function workerQuestionUnanswered(runId) {
    const info = runInfo(runId);
    return info.workerQuestion === true
      && !lineageClosedOf(runId)
      && !answeredQuestionParents.has(runId);
  }
  /**
   * 第 120 批续修（G1/K1/K2）：树的成员放行门。树的每个成员（属主、共享成员、
   * 只靠路径声明的成员）只要转录可读且有打包事实，都必须满足"合法裁决 / 谱系
   * 已关闭 / 派生被取代"之一，否则整棵树按 delivery_packaged_undecided 保留。
   * 无转录或不带打包事实的成员走既有分类口径（无转录分支照旧可删）。
   * 孪生成员（内容不同的副本，最后状态相同也算）：任一副本带打包事实就保留
   * 整树——歧义成员不能既不当候选、又被当成不存在（K1）。
   * @returns {Promise<{ok: true, superseded: string[]} | {ok: false, blockedBy: string}>}
   */
  async function treeMemberGate(memberIds) {
    const superseded = [];
    for (const memberId of memberIds) {
      const info = runInfo(memberId);
      if (info.twin) {
        const files = transcripts.byRun.get(memberId)?.files ?? [];
        if (files.some((f) => transcripts.fileFacts.get(f.path)?.packaged === true)) {
          return { ok: false, blockedBy: memberId };
        }
        continue;
      }
      if (!info.facts) continue;
      if (workerQuestionUnanswered(memberId)) {
        return { ok: false, blockedBy: memberId, reason: "worker_question_unanswered" };
      }
      if (info.packaged !== true) continue;
      if (info.decision !== null) continue;
      if (lineageClosedOf(memberId)) continue;
      const derived = await supersessionOf(memberId);
      if (typeof derived.supersededByRunId === "string") {
        superseded.push(memberId);
        continue;
      }
      return { ok: false, blockedBy: memberId };
    }
    return { ok: true, superseded: superseded.sort() };
  }
  /**
   * 读一个 runId 的绑定事件事实（事实索引上的缓存视图；twin → 二义性位）。
   * `events` 不再随索引预载：只有线系枚举与被取代派生要完整事件，按需读盘
   * （`fullEventsOf`），命中缓存的文件不会为了分类再被整份解析一次。
   */
  function runInfo(runId) {
    if (runInfoCache.has(runId)) return runInfoCache.get(runId);
    const entry = transcripts.byRun.get(runId);
    const info = {
      missing: !entry,
      twin: false,
      unreadable: false,
      facts: null,
      events: null,
      state: null,
      lastTs: null,
      decision: null,
      packaged: false,
      worktreeForm: null,
      lineageRoot: null,
      lineageClosed: false,
      workerQuestion: false,
      empty: false,
      declared: null,
      declaredReal: null,
    };
    if (!entry) {
      runInfoCache.set(runId, info);
      return info;
    }
    if (transcripts.unreadable.has(runId)) {
      info.unreadable = true;
      runInfoCache.set(runId, info);
      return info;
    }
    info.twin = entry.twin;
    info.declared = entry.declared ?? null;
    info.declaredReal = entry.declaredReal ?? null;
    if (!entry.twin) {
      const facts = transcripts.fileFacts.get(entry.files[0].path);
      if (facts?.ok === true) {
        info.facts = facts;
        info.state = facts.state;
        info.lastTs = facts.lastTs;
        info.decision = facts.decision;
        info.packaged = facts.packaged === true;
        info.worktreeForm = facts.worktreeForm;
        info.lineageRoot = facts.lineageRoot;
        info.lineageClosed = facts.lineageClosed === true;
        info.workerQuestion = facts.workerQuestion === true;
        info.empty = facts.empty === true;
      }
    }
    runInfoCache.set(runId, info);
    return info;
  }
  /** 按需读一个运行的全部事件（读一次后留在 info 上；读不出返回 null）。 */
  async function fullEventsOf(runId) {
    const info = runInfo(runId);
    if (!info.facts) return null;
    if (Array.isArray(info.events)) return info.events;
    const files = transcripts.byRun.get(runId)?.files ?? [];
    const reads = [];
    for (const f of files) {
      const r = await transcripts.readFn(f.path);
      if (r.ok !== true) return null;
      reads.push(r.events);
    }
    if (reads.length === 0) return null;
    info.events = reads[0];
    return info.events;
  }

  /** 分支并入缓存（分类门与信息字段共用同一 git 事实）。 */
  const compareBase = repo.mainBranch ? `refs/heads/${repo.mainBranch}` : repo.mainHead;
  const mergedCache = new Map();
  function branchMergedIntoMain(branchRef) {
    if (!mergedCache.has(branchRef)) {
      mergedCache.set(branchRef, gitOk([
        "--no-optional-locks", "merge-base", "--is-ancestor", branchRef, compareBase,
      ], repo.mainWorktreePath));
    }
    return mergedCache.get(branchRef);
  }

  const branches = [];
  for (const line of (await gitReadOnlyAsync([
    "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/wao/",
  ], repo.mainWorktreePath)).split(/\r?\n/)) {
    const m = line.match(/^(\S+)\s+([0-9a-f]{40})$/);
    if (m) branches.push({ branch: m[1], tip: m[2] });
  }
  const branchByRunId = new Map(branches.map((b) => [b.branch.replace(/^wao\//, ""), b]));

  // 第 163 批（TD-371）：会审谱系克隆的回收计划。克隆放在 WAO 自己的目录
  // （<runDir>/.consult-lineage/clones/），不在任何源仓的 .wao-worktrees 下，所以这里直接扫
  // 那个目录——覆盖所有源根（主检出还是链接工作树都一样），与本次计划的源仓无关；最后使用
  // 结束 > 3 天且席位终态、停止已核验才进回收项，apply 在同一把槽锁内重核并删除。
  // 克隆的只读 git 核对（归属证明 + 判脏/索引清点）在 consultLineage 里按同一上限并发。
  const lineagePlan = await planConsultLineageReclaim({
    runDir: runDirAbs,
    now,
    inspectCloneFn: (clonePath) => inspectLineageClone(clonePath, ASYNC_GIT),
    checkConcurrency: limit,
  });

  // 第 204 批（TD-310）：lead_workspace 只读复用克隆的回收计划。与会审谱系克隆同理——
  // 克隆在 WAO 运行目录的 `.lead-workspace/clones/` 下、不在任何源仓里，直接扫目录（不看
  // 槽：宿主重启后 Lead 会话身份变了，老槽再没人用，靠换代永远清不到）。条件：用过它的
  // 运行都已终态且停止已核验、最后一次使用结束 > 24h、无占用、干净、无独有提交。
  const leadWorkspacePlan = await planLeadWorkspaceCloneReclaim({ runDir: runDirAbs, now });
  // 第 256 批：独立复用槽文件面。槽跟着它的克隆走——把克隆面这一轮的判定交给它，只有
  // 克隆这一轮被判回收（或克隆早已不在）时槽才可回收。
  const standaloneSlotPlan = await planStandaloneSlotReclaim({
    runDir: runDirAbs, now, cloneItems: leadWorkspacePlan.items,
  });

  // 普查：登记 worktree（登记路径的目录名即 runId 面）∪ 每个允许根下的空壳
  // 目录与未登记链接 ∪ wao/* 分支。raw 路径经 resolve 归一为原生分隔符——git
  // porcelain 在 Windows 输出正斜杠，与 node join 的反斜杠混比会让前缀判定静
  // 默失效。登记指向的目录可能已不存在（批准后有人删了树目录、登记被 --expire
  // 留下等形态）：realpath 失败不崩，该登记单独归类 registered_missing 保留，
  // 不参与真实路径分组与嵌套保护。
  const worktreeEntries = repo.worktrees.map((wt) => {
    const raw = resolve(wt.path);
    let real = null;
    try {
      real = realpathSync(raw);
    } catch { /* 目录缺失：missingDir 标记 */ }
    return { raw, real, missingDir: real === null };
  });
  const registeredReals = worktreeEntries.map((e) => e.real).filter((r) => r != null);
  // 登记身份按真实路径，不按目录名：范围根有多个后，不同父树下的同名目录会
  // 混淆。普查 runId 的树候选（登记/空壳/链接）按目录名小写收集，多于一个就
  // 无法唯一判定是哪棵（重名、同路径多处登记、同名空壳与登记并存），整条保
  // 留（undeterminable/registration_ambiguous），绝不取第一项。
  const candidatesByRunId = new Map();
  const addTreeCandidate = (runId, cand) => {
    const key = runId.toLowerCase();
    if (!candidatesByRunId.has(key)) candidatesByRunId.set(key, []);
    candidatesByRunId.get(key).push(cand);
  };
  for (const e of worktreeEntries) addTreeCandidate(basename(e.raw), { kind: "registered", entry: e });
  const husks = [];
  const looseSymlinks = [];
  for (const root of allowedRoots) {
    let names;
    try {
      names = readdirSync(root.real, { withFileTypes: true });
    } catch {
      continue; // 根读不出（含不存在）：该根下枚举不到目标，不崩计划
    }
    for (const ent of names) {
      const p = join(root.real, ent.name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isFile()) continue;
      if (st.isSymbolicLink()) {
        // 未登记的符号链接/junction 目录条目：保留（不跟随）。realpath 命中某
        // 个在册登记真实路径的是同一棵树的别名，不另立候选。
        let real = null;
        try {
          real = realpathSync(p);
        } catch { /* 目标失效的链接：照常立候选（保留） */ }
        if (real && registeredReals.some((r) => samePath(r, real))) continue;
        looseSymlinks.push({ name: ent.name, path: p, real });
        continue;
      }
      if (!st.isDirectory()) continue;
      let real;
      try {
        real = realpathSync(p);
      } catch {
        continue;
      }
      if (registeredReals.some((r) => samePath(r, real))) continue;
      husks.push({ name: ent.name, path: p, real });
    }
  }
  for (const h of husks) addTreeCandidate(h.name, { kind: "husk", husk: h });
  for (const s of looseSymlinks) addTreeCandidate(s.name, { kind: "loose", loose: s });

  // ── 计划阶段只读 git 核对：树 / 分支有界并发（TD-404 第二步）──
  // 这些核对彼此独立：按原来的遍历顺序建任务表，以同一上限并发跑，结果按键收集
  //（键与完成顺序无关）；计划条目仍按 runId 排序、字段照旧，输出逐字节不变。
  // 只预取"分类真会走到核对面"的主体（主检出、缺失目录、符号链接、范围外路径
  // 在更早的门就保留），不改变任何判定的求值顺序与依据。
  const branchTipLive = new Map(); // refs/heads/<branch> → {ok, tip}
  const treeFactsCache = new Map(); // 树路径 → {treeBranch, treeHead, fingerprint} | null
  {
    const prefetchTasks = [];
    for (const b of branches) {
      const ref = `refs/heads/${b.branch}`;
      prefetchTasks.push(async () => {
        try {
          const tip = (await gitReadOnlyAsync(["rev-parse", ref], repo.mainWorktreePath)).trim();
          branchTipLive.set(ref, { ok: true, tip });
        } catch {
          branchTipLive.set(ref, { ok: false });
        }
        mergedCache.set(ref, await gitOkAsync([
          "--no-optional-locks", "merge-base", "--is-ancestor", ref, compareBase,
        ], repo.mainWorktreePath));
      });
    }
    for (const e of worktreeEntries) {
      if (e.real == null || samePath(e.real, repo.mainWorktreePath)) continue;
      if (!scopeRootOf(e.real) || !isValidRunId(basename(e.real))) continue;
      let isLink = false;
      try {
        isLink = lstatSync(e.raw).isSymbolicLink();
      } catch { /* 读不出：照常预取，失败即 null */ }
      if (isLink) continue;
      prefetchTasks.push(async () => {
        // 在册嵌套 worktree 不计入本树清单（它们有自己的条目与指纹），否则
        // 内树先删后外树清单变化，嵌套要两轮 apply 才清得完。
        const nestedExcluded = worktreeEntries
          .filter((x) => x.raw !== e.raw && isBelow(x.raw, e.raw))
          .map((x) => relative(e.raw, x.raw).split(sep).join("/"));
        try {
          const treeBranch = (await gitReadOnlyAsync(["rev-parse", "--abbrev-ref", "HEAD"], e.raw)).trim();
          // TD-138：HEAD 只读一次——treeHead 取指纹里同一次 rev-parse 的 head
          //（两次读取之间本代码不写 HEAD；单独的 rev-parse HEAD 删除）。
          const fingerprint = await computeTreeFingerprint(e.raw, { nestedExcluded, git: ASYNC_GIT });
          treeFactsCache.set(e.raw, { treeBranch, treeHead: fingerprint.head, fingerprint });
        } catch {
          treeFactsCache.set(e.raw, null); // 读不出：每个求值方各自归 undeterminable
        }
      });
    }
    await mapConcurrent(prefetchTasks, limit, (task) => task());
  }

  const targetRunIds = new Set();
  for (const e of worktreeEntries) targetRunIds.add(basename(e.raw));
  for (const h of husks) targetRunIds.add(h.name);
  for (const s of looseSymlinks) targetRunIds.add(s.name);
  for (const b of branches) targetRunIds.add(b.branch.replace(/^wao\//, ""));

  // 转录库整体为空却普查到树/空壳目标 → 整体拒绝生成计划：几乎必是 --run-dir
  // 指错了（正确的库里不可能一条转录都没有）。只有分支、没有树的目标不触发
  //（其分类只依赖 git 事实）。
  const nonMainTreeTargets = Math.max(worktreeEntries.length - 1, 0) + husks.length;
  if (nonMainTreeTargets > 0 && transcripts.files.length === 0) {
    throw new Error(
      `worktree reclaim: 转录库为空（${runDirAbs} 下三处枚举到 0 条转录），但普查到 ${nonMainTreeTargets} 个树/空壳目标——多半 --run-dir 不对；确认运行目录后重试`,
    );
  }
  // 库非空但普查目标零命中：不拒绝（缺转录项已归 undeterminable 保留），给出
  // 提示行让操作者核对运行目录。
  let warning = null;
  if (transcripts.files.length > 0 && targetRunIds.size > 0
    && ![...targetRunIds].some((id) => (transcripts.byRun.get(id)?.files?.length ?? 0) > 0)) {
    warning = `普查目标在转录库中零命中——若意外，请核对 --run-dir（当前 ${runDirAbs}）`;
  }

  // 线系枚举缓存（按根；byRoot 预筛文件集，归档面已并入）。毒化面（任一转
  // 录不可读/归档枚举 skipped 含归档根读不出）下成员集不再可信，全部拒绝
  // ——与全量扫描时代"任一文件读不出 → 全部 refuse"的保守面一致。孪生状
  // 态冲突不进毒化面：只拒绝包含该孪生的线系（enumerateLineageMembers 自己
  // 的 twin_state_mismatch），无关线系照常枚举——与 buildTranscriptFacts 的
  // 函数注释同一事实。
  const lineageCache = new Map();
  async function lineageOf(runId) {
    if (transcripts.poison) return { root: runId, enumerated: { members: [], refuse: `${transcripts.poison.reason}:${transcripts.poison.detail}` } };
    const info = runInfo(runId);
    const root = info.lineageRoot ?? runId;
    if (!lineageCache.has(root)) {
      lineageCache.set(root, await enumerateLineageMembers(root, transcripts.byRoot.get(root) ?? [], transcripts.readFn));
    }
    return { root, enumerated: lineageCache.get(root) };
  }

  // ── 逐 runId 分类（顺序即安全顺序，命中即停）──
  // 分类主体从普查目标出发，经线系成员闭包扩展：共享树的成员可能不是普查
  // 目标（无自有树/分支/空壳），但它的保留性（在跑/未裁决/脏）决定整棵树
  // 的去重结果，必须分类。
  const classifications = new Map(); // runId → { category, reason, detail?, keep? }
  const facts = new Map(); // runId → { branch, treePath, treeRealPath, isHusk, isLooseSymlink, treeBranch, treeHead, fingerprint }
  const pendingIds = [...targetRunIds];
  const enqueued = new Set(targetRunIds);
  const classifyRun = async (runId) => {
    const cands = candidatesByRunId.get(runId.toLowerCase()) ?? [];
    const f = {
      branch: branchByRunId.get(runId) ?? null,
      treePath: null,
      treeRealPath: null,
      isHusk: false,
      isLooseSymlink: false,
    };
    facts.set(runId, f);
    const keep = (category, reason, detail) => {
      classifications.set(runId, { category, reason, ...(detail ? { detail } : {}) });
    };

    // 1 undeterminable——最先求值（优先于一切回收类）。
    const info = runInfo(runId);
    f.info = info;

    // 身份无法唯一判定（不同父树下重名 / 同路径多处登记 / 同名空壳·链接与
    // 登记并存）：取任何一方都会让其余同名树静默隐形，整条保留。
    if (cands.length > 1) {
      // 歧义候选都是保留项：记下它们的路径交给下面的嵌套保护，否则含有它们的
      // 可回收外层树会把它们连带删掉。
      f.protectPaths = cands
        .map((c) => c.entry?.real ?? c.husk?.real ?? c.loose?.path ?? c.entry?.raw ?? null)
        .filter(Boolean);
      keep("undeterminable", "registration_ambiguous",
        cands.map((c) => c.entry?.raw ?? c.husk?.path ?? c.loose?.path ?? "").join("；"));
      return;
    }
    const registered = cands[0]?.kind === "registered" ? cands[0].entry : null;
    const husk = cands[0]?.kind === "husk" ? cands[0].husk : null;
    const loose = cands[0]?.kind === "loose" ? cands[0].loose : null;
    f.treePath = registered?.raw ?? husk?.path ?? loose?.path ?? null;
    f.treeRealPath = registered?.real ?? husk?.real ?? null;
    f.isHusk = !registered && !!husk;
    f.isLooseSymlink = !registered && !!loose;

    // 登记指向的目录已不存在：无法指纹、无法判活性（转录说了不算——树可能
    // 是刚被删的）。单独归类保留；分支可否回收交给通用清扫清掉 stale 登记后
    // 的下一轮计划。
    if (registered?.missingDir) { keep("undeterminable", "registered_missing"); return; }

    // 无自有登记树的成员：经转录 run.started.worktreePath 绑定共享树（须与
    // 某个在册 worktree 的 realpath 吻合；失效声明不绑定；孪生声明须全票
    // 一致——事实索引已归一）。**绑定先于一切保留判定**：孪生/不可读/缺转录
    // 的成员也要参与整树分组，否则分组看不到这个保留成员，共享同一路径的树
    // 仍会生成删除动作。树的去重与头门都按树的属主（目录名）求值，成员只
    // 通过共享分组受影响。
    if (!f.treePath && info.declaredReal) {
      const match = worktreeEntries.find((e) => samePath(e.real, info.declaredReal));
      if (match) {
        f.treePath = match.raw;
        f.treeRealPath = match.real;
      }
    }

    if (info.twin) { keep("undeterminable", "twin_transcripts"); return; }
    if (info.unreadable) { keep("undeterminable", "transcript_unreadable"); return; }

    // 线系根与闭态：任何有事件的 run 都求值（第 5/8 类的"线系已关"不限于
    // 复用线系形态）。
    if (info.facts) {
      f.lineageClosed = lineageClosedOf(runId);
    }

    // 2 out_of_scope。
    if (f.isLooseSymlink) { keep("out_of_scope", "symlink_or_junction"); return; }
    if (f.treePath && f.treeRealPath && samePath(f.treeRealPath, repo.mainWorktreePath)) { keep("out_of_scope", "source_worktree"); return; }
    // 范围形状：真实路径须恰好是某个允许根（主检出的 .wao-worktrees，或经核
    // 验关联工作树自己的同名根）下的一级子目录，且目录名是合法 runId。关联
    // 工作树本身、它下面的其它目录、范围根外路径、根下多级嵌套一律保留。
    if (f.treePath) {
      const shapeRoot = f.treeRealPath != null ? scopeRootOf(f.treeRealPath) : null;
      if (!shapeRoot || !isValidRunId(basename(f.treeRealPath))) {
        keep("out_of_scope", "outside_worktrees_dir"); return;
      }
    }
    if (f.treePath && !f.isLooseSymlink) {
      let st;
      try {
        st = lstatSync(f.treePath);
      } catch {
        keep("undeterminable", "git_fact_failed", "tree_lstat"); return;
      }
      if (st.isSymbolicLink()) { keep("out_of_scope", "symlink_or_junction"); return; }
    }
    // 决定 0102：WAO 私有克隆在 foreign_worktree 之前识别——克隆有自己的 .git
    // 目录（源仓的 git worktree list 没有它）、alternates 指向本仓对象库、目录
    // 名是合法 runId、可读转录以 worktreeForm:"private_clone" 把本 runId 绑定
    // 到此目录。首版一律保留（自动回收记入台账，另批做）；认不出来源的克隆
    // 照旧按外来处理，不会被误删。
    if (f.treePath && f.treeRealPath && info.facts && isValidRunId(basename(f.treeRealPath))) {
      if (info.worktreeForm === "private_clone"
        && info.declaredReal != null && samePath(info.declaredReal, f.treeRealPath)
        && privateCloneAlternatesHit(f.treePath, repo.gitCommonDir)) {
        keep("tree_protection", "private_clone");
        return;
      }
    }
    if (f.isHusk) {
      // 空壳目录里如果还有别的仓库的 git 元数据（common dir 指向别处），不碰。
      try {
        const foreignCommon = await commonDirOfAsync(f.treePath);
        if (!samePath(foreignCommon, repo.gitCommonDir)) { keep("out_of_scope", "foreign_worktree"); return; }
      } catch { /* 无 git 元数据的空壳：正常路径 */ }
    }
    // 转录声明绑定（三方绑定的转录腿）：可读转录声明的工作树真实路径须与这条
    // 运行绑定的树一致——声明指向别处时，这棵树不是该运行的树。缺转录/不可
    // 读/孪生已在第 1 类保留；无声明字段的运行不受此限（由其余门裁决）。分
    // 支腿（检出 wao/<runId>）由第 7 类头指针漂移门承担，对主根与嵌套位置同
    // 一套。
    if (f.treePath && info.declared != null
      && !(f.treeRealPath != null && info.declaredReal != null && samePath(f.treeRealPath, info.declaredReal))) {
      keep("undeterminable", "registration_ambiguous"); return;
    }

    // 有树但三处都找不到转录 → 无法判定并保留（缺转录≠不在跑：一个刚开跑、
    // 树还干净、tip==main 的运行会直接落进回收类，在跑的 worker 会被拆掉工作
    // 目录；转录库读错时整个普查都是这个形态）。只有分支、没有树的项不在此列
    //（并入与否是 git 事实，照第 6 类处置）。
    if (info.missing && f.treePath) { keep("undeterminable", "transcript_missing"); return; }

    // git 事实读不出来 → undeterminable。
    if (f.branch) {
      const ref = `refs/heads/${f.branch.branch}`;
      let live = branchTipLive.get(ref);
      if (!live) {
        // 兜底（预取只覆盖普查时的 wao/* 分支）：现读一次。
        try {
          live = { ok: true, tip: (await gitReadOnlyAsync(["rev-parse", ref], repo.mainWorktreePath)).trim() };
        } catch {
          live = { ok: false };
        }
        branchTipLive.set(ref, live);
      }
      if (!live.ok) {
        keep("undeterminable", "git_fact_failed", "branch_tip_unreadable"); return;
      }
      if (live.tip.toLowerCase() !== f.branch.tip.toLowerCase()) {
        keep("undeterminable", "git_fact_failed", "branch_tip_moved_during_plan"); return;
      }
    }
    if (f.treePath && !f.isHusk && !f.isLooseSymlink) {
      // 树级 git 事实（HEAD/分支/指纹）按树路径缓存：共享树的成员会重复求值
      // 同一棵树，每成员 5 个 git 子进程在大线系上是平方级放大；同一棵树在同
      // 一份计划里共享同一份事实快照。普查后已预取；未预取的树现算一次。
      if (!treeFactsCache.has(f.treePath)) {
        try {
          // 在册嵌套 worktree 不计入本树清单（它们有自己的条目与指纹），否则
          // 内树先删后外树清单变化，嵌套要两轮 apply 才清得完。
          const nestedExcluded = worktreeEntries
            .filter((e) => e.raw !== f.treePath && isBelow(e.raw, f.treePath))
            .map((e) => relative(f.treePath, e.raw).split(sep).join("/"));
          const treeBranch = (await gitReadOnlyAsync(["rev-parse", "--abbrev-ref", "HEAD"], f.treePath)).trim();
          // TD-138：HEAD 只读一次——treeHead 取指纹里同一次 rev-parse 的 head。
          const fingerprint = await computeTreeFingerprint(f.treePath, { nestedExcluded, git: ASYNC_GIT });
          treeFactsCache.set(f.treePath, { treeBranch, treeHead: fingerprint.head, fingerprint });
        } catch {
          treeFactsCache.set(f.treePath, null); // 读不出：每个求值方各自归 undeterminable
        }
      }
      const tf = treeFactsCache.get(f.treePath);
      if (!tf) { keep("undeterminable", "git_fact_failed", "tree_head_or_fingerprint_unreadable"); return; }
      f.treeBranch = tf.treeBranch;
      f.treeHead = tf.treeHead;
      f.fingerprint = tf.fingerprint;
    }

    // 3 running。
    if (isNonTerminalState(info.state)) { keep("running", "non_terminal"); return; }
    if (info.lastTs) {
      const ts = Date.parse(info.lastTs);
      if (Number.isFinite(ts) && now() - ts < RECENT_BOUND_EVENT_MS) { keep("running", "recent_event"); return; }
    }
    if (checkOwnerLiveness(runDirAbs, runId, now()).fresh) { keep("running", "fresh_owner_heartbeat"); return; }

    // 4 reuse_open（只对真有复用关系的运行求值——自身绑过 rootRunId，或线系
    // 里有别的成员；孤立运行的"线系"是平凡的，落到 5/8 处置。判定全部复用
    // lineageClose 的实现）。线系成员同时入列——共享树成员的保留性要在树
    // 去重时可见。
    if (info.facts) {
      // 第 331a 批：worker 停手提问未答复（无已启动续修子运行、谱系未关闭）→ 留树。
      if (workerQuestionUnanswered(runId)) {
        keep("pending_lead", "worker_question_unanswered");
        return;
      }
      const { root, enumerated } = await lineageOf(runId);
      if (enumerated.refuse) { keep("undeterminable", "lineage_refused", enumerated.refuse); return; }
      for (const m of enumerated.members) {
        if (!enqueued.has(m.runId)) {
          enqueued.add(m.runId);
          pendingIds.push(m.runId);
        }
      }
      const hasReuseLineage = info.lineageRoot !== null
        || enumerated.members.some((m) => m.runId !== root);
      if (hasReuseLineage) {
        f.lineageRoot = root;
        f.lineageMembers = enumerated.members;
        // 4b 线系成员的空转录（J3）：空文件不是"在跑"，如实归无法判定并点名
        //（否则会被下一行的"成员非终态"误报成 lineage_member_active）。
        const emptyMember = enumerated.members.find((m) => {
          const mi = runInfo(m.runId);
          return mi.facts != null && mi.empty === true;
        });
        if (emptyMember) { keep("undeterminable", "transcript_empty_now", emptyMember.runId); return; }
        if (enumerated.members.some((m) => !TERMINAL_STATES.includes(m.state ?? ""))) {
          keep("reuse_open", "lineage_member_active"); return;
        }
        const memberIds = new Set(enumerated.members.map((m) => m.runId));
        if ((await lineageSlotClaimBusy(runDirAbs, memberIds, { nowMs: now })).busy) {
          keep("reuse_open", "slot_claim_fresh"); return;
        }
        let lineageAccepted = false;
        for (const m of enumerated.members) {
          const mi = runInfo(m.runId);
          if (mi.decision === "accepted") { lineageAccepted = true; break; }
        }
        if (!f.lineageClosed && !lineageAccepted) { keep("reuse_open", "lineage_not_closed"); return; }
      }
    }

    // 4b 线系成员的空转录在 reuse_open 块内判定（先于"成员非终态"，见 J3）。

    // 5 pending_lead（无决定的运行一律算未裁决）。
    // 第 120 批：已有被采纳后代的祖先（派生事实）不再被"已打包未裁决"挡住——
    // 只撤掉这一个阻塞；树脏（undecided_dirty_tree）等其余保护照旧。
    const decided = info.decision === "accepted" || info.decision === "rejected";
    if (!decided && !f.lineageClosed && info.facts) {
      const derived = await supersessionOf(runId);
      f.supersededByRunId = derived.supersededByRunId;
    }
    if (!decided && !f.lineageClosed) {
      if (info.packaged && !f.supersededByRunId) { keep("pending_lead", "delivery_packaged_undecided"); return; }
      const dirty = f.fingerprint?.dirty ?? null;
      const huskNonEmpty = f.isHusk && !isDirEmpty(f.treePath);
      const hasContent = dirty
        ? dirty.staged || dirty.unstaged || dirty.untracked || dirty.ignored
        : huskNonEmpty;
      if (f.treePath && hasContent) { keep("pending_lead", "undecided_dirty_tree"); return; }
    }

    // 5b 树成员门在全部主体分类完后、树分组之后统一判定（见下方注释，K2）。

    // 6 include_required（--include 点名豁免）。只对未并入主分支的分支求值：
    // 已并入的分支删掉后提交仍从主分支可达，引用与转录缺口都不受影响——先判
    // 并入，再看引用扫描（扫描失败对已并入分支不生效，照常回收）。对未并入
    // 分支：引用面读不出（任一 docs/decisions/README 文件读失败）时无法断言
    // "未被引用"，归无法判定并保留；tip 短 SHA 被引用、三处无转录同样要
    // --include 点名。
    if (!included.has(runId) && f.branch) {
      const merged = branchMergedIntoMain(`refs/heads/${f.branch.branch}`);
      if (!merged) {
        if (refScan.failed) { keep("undeterminable", "reference_scan_failed"); return; }
        if (refScan.shas.has(f.branch.tip.slice(0, 7))) {
          keep("include_required", "referenced_short_sha"); return;
        }
        if (info.missing) { keep("include_required", "transcript_missing_unmerged"); return; }
      }
    }

    // 7 tree_protection：头指针漂移。只对树的属主（目录名 = runId）求值——
    // 共享树的成员不在此门（整树去重时按属主的分类裁决，成员经共享分组
    // 保留或连带回收）。判定与 runs lineage-close 同一份（isTreeHeadDrifted，
    // TD-375）：树在该运行自己的分支上且 HEAD 等于这条分支此刻的 tip 才放——此时树
    // 上的每个提交都被分支引用，而分支删前进 bundle，删树不丢提交；detached HEAD、
    // 别的分支、HEAD 不在 tip 上的提交可能没有任何分支引用，bundle 只收分支，
    // 删树即丢，留树。
    // 第 242a 批第 3 轮（opus 必改 1）：续接过的线系共用同一棵树——真实续接把树切到
    // wao/<子轮>，所以对属主也要接受"树停在本线系任一成员的分支上、且在该分支的 tip"。
    // 判定仍是 isTreeHeadDrifted（lineage-close 的同一份实现），只是把该线系成员的分支
    // 一起交给它；成员不在本线系（或读不出 tip）照旧判漂移、留树。
    if (f.treePath && !f.isHusk && !f.isLooseSymlink && basename(f.treePath) === runId) {
      const normalizeBranch = (value) => (typeof value === "string" && value.startsWith("refs/heads/")
        ? value.slice("refs/heads/".length)
        : value);
      const treeBranchName = normalizeBranch(f.treeBranch);
      const branchOwner = typeof treeBranchName === "string" && treeBranchName.startsWith("wao/")
        ? treeBranchName.slice("wao/".length)
        : null;
      let branchTip = f.branch?.tip ?? null;
      let allowedBranches = null;
      if (branchOwner !== null && branchOwner !== runId) {
        const { enumerated } = await lineageOf(runId);
        const members = Array.isArray(enumerated.members) ? enumerated.members : [];
        if (!members.some((m) => m?.runId === branchOwner)) {
          keep("tree_protection", "head_drift");
          return;
        }
        const ref = `refs/heads/${treeBranchName}`;
        let live = branchTipLive.get(ref);
        if (!live) {
          try {
            live = { ok: true, tip: (await gitReadOnlyAsync(["rev-parse", ref], repo.mainWorktreePath)).trim() };
          } catch {
            live = { ok: false };
          }
          branchTipLive.set(ref, live);
        }
        if (!live.ok || typeof live.tip !== "string" || live.tip.length === 0) {
          keep("undeterminable", "git_fact_failed", "tree_branch_tip_unreadable");
          return;
        }
        branchTip = live.tip;
        allowedBranches = members
          .map((m) => m?.runId)
          .filter((id) => typeof id === "string" && id.length > 0)
          .map((id) => `wao/${id}`);
      }
      if (isTreeHeadDrifted({
        runId, treeBranch: f.treeBranch, treeHead: f.treeHead, branchTip,
        ...(allowedBranches !== null ? { allowedBranches } : {}),
      })) { keep("tree_protection", "head_drift"); return; }
    }

    // 7b 交付未收口（sol 会审 1）：交付请求了但收口仍 unsettled——验证或补验
    // 证还没出结果。前台交付的验证跑在前台 CLI 进程里、没有 owner 心跳，可能
    // 还在机器验证闸前排队；pending 时拒收（验证继续）后 run.delivery_rejected
    // 已被 RECENT_ACTIVITY_IGNORED_EVENT_TYPES 豁免，终态/近期/心跳三关都拦不
    // 住。按收口状态判（determineRunSettlement，与读取面同一实现），不靠事件
    // 时间碰运气。放在 7 之后：其余保留类命中的照旧（undecided+pending 仍报第
    // 5 类 delivery_packaged_undecided），只有其余门都放行的形状才落到本门。
    if (info.packaged && info.facts) {
      // 收口判定要完整事件（按需读盘；打包的运行通常已在线系枚举里读过）。
      const events = await fullEventsOf(runId);
      // 读不出（批准期间夹具/文件被并发改动这类竞态）：无法证明已收口，按未收口
      // 保留——方向与"读不出就保守"一致，且不给回收类放行。
      const settlement = Array.isArray(events)
        ? determineRunSettlement(events, runId)
        : { status: "unsettled", reason: "transcript_unreadable_now" };
      if (settlement.status === "unsettled") {
        keep("running", "delivery_unsettled", settlement.reason);
        return;
      }
    }

    // 8 reclaim 候选（嵌套保护与空壳空判据在全部主体分类完后统一判定）。
    classifications.set(runId, { category: "reclaim_candidate" });
  };
  while (pendingIds.length > 0) {
    const batch = pendingIds.splice(0, pendingIds.length).sort();
    for (const runId of batch) await classifyRun(runId);
  }

  // 树按真实路径分组：同一路径只要有一个成员落在保留，整棵树就保留。
  const treeGroups = new Map();
  for (const [runId, f] of facts) {
    if (f.treeRealPath && classifications.get(runId)?.category !== "out_of_scope") {
      const key = fileNameKey(f.treeRealPath);
      if (!treeGroups.has(key)) treeGroups.set(key, []);
      treeGroups.get(key).push(runId);
    }
  }
  for (const [, members] of treeGroups) {
    const anyKeep = members.some((r) => classifications.get(r)?.category !== "reclaim_candidate");
    if (anyKeep) {
      for (const r of members) {
        if (classifications.get(r)?.category === "reclaim_candidate") {
          classifications.set(r, { category: "tree_shared", reason: "shared_tree_kept" });
        }
      }
    }
  }

  /** 整组改判：同一棵树上仍是回收候选的运行全部改为同一保留理由。 */
  const keepTreeGroup = (treeKey, keep) => {
    for (const [runId, f] of facts) {
      if (!f.treeRealPath || fileNameKey(f.treeRealPath) !== treeKey) continue;
      if (classifications.get(runId)?.category !== "reclaim_candidate") continue;
      classifications.set(runId, { ...keep });
    }
  };
  /** 占用门命中时的计划分类。 */
  const occupancyKeep = (hold) => ({
    category: hold.reason === "occupancy_unprovable" ? "undeterminable" : "running",
    ...hold,
  });

  // 树成员门（K2/G1/L3）：放在树分组之后、嵌套保护之前。放在树分组之后是为了让
  // "共享树里有成员自己保留"仍按 tree_shared/shared_tree_kept 归类；放在嵌套保护
  // 之前，被成员门保留的内层树会进 blockedPaths，外层树在计划里就以
  // has_kept_descendant 保留（不会写出等执行时才被拦下的 remove_tree）。
  // L3：保留的是**整组共享成员**——同一路径上的其他运行（比如已采纳、共享该树
  // 的续修子）一并改判，否则它仍是 reclaim_candidate：外层树重新进入
  // reclaimTreeReals（计划写错），它自己的分支还会出 delete_branch（执行时真删）。
  for (const [runId, f] of facts) {
    if (classifications.get(runId)?.category !== "reclaim_candidate") continue;
    if (!f.treeRealPath || f.isHusk || f.isLooseSymlink) continue;
    if (!f.treePath || basename(f.treePath) !== runId) continue; // 只对树属主求值
    const treeKey = fileNameKey(f.treeRealPath);
    const memberIds = new Set([runId]);
    for (const m of transcripts.byDeclaredReal.get(treeKey) ?? []) memberIds.add(m);
    const gate = await treeMemberGate(memberIds);
    if (!gate.ok) {
      keepTreeGroup(treeKey, {
        category: "pending_lead",
        reason: gate.reason ?? "delivery_packaged_undecided",
        detail: `tree member ${gate.blockedBy}`,
      });
      continue;
    }
    f.supersededMembers = gate.superseded;
  }

  // TD-493 链接分类：对进入 reclaim_candidate 的真实工作树（按属主），在嵌套保护
  // 之前把链接危险查清。有任一不安全链接（指向树外/自环、未忽略或受控、悬空、
  // 读不出）→ 整组保留 tree_protection/tree_contains_junction（并作为 blockedPaths
  // 触发外层 has_kept_descendant），计划不生成 remove_tree/delete_branch；只有可
  // 安全先摘的本树内被忽略目录链接 → 保持 reclaim，在 remove_tree 上记录清单并注明。
  for (const [runId, f] of facts) {
    if (classifications.get(runId)?.category !== "reclaim_candidate") continue;
    if (!f.treeRealPath || f.isHusk || f.isLooseSymlink) continue;
    if (!f.treePath || basename(f.treePath) !== runId) continue;
    const nestedExcluded = worktreeEntries
      .filter((e) => e.raw !== f.treePath && isBelow(e.raw, f.treePath))
      .map((e) => relative(f.treePath, e.raw).split(sep).join("/"));
    const linkClass = classifyReclaimTreeLinks(f.treePath, { treeReal: f.treeRealPath, skip: nestedExcluded });
    if (linkClass.unsafeHazard) {
      keepTreeGroup(fileNameKey(f.treeRealPath), {
        category: "tree_protection",
        reason: TREE_CONTAINS_JUNCTION,
        detail: `${linkClass.unsafeHazard.path}（${linkClass.unsafeHazard.why}）`,
      });
      continue;
    }
    if (linkClass.safeInTreeIgnoredLinks.length > 0) {
      f.inTreeIgnoredLinks = linkClass.safeInTreeIgnoredLinks;
    }
  }

  // 嵌套保护：树内部有任何保留/无法判定的路径，或其他不在删除集的在册 worktree。
  const reclaimTreeReals = new Set(
    [...facts.entries()]
      .filter(([r, f]) => classifications.get(r)?.category === "reclaim_candidate" && f.treeRealPath && !f.isHusk && !f.isLooseSymlink)
      .map(([, f]) => fileNameKey(f.treeRealPath)),
  );
  const blockedPaths = [];
  for (const [, f] of facts) {
    if (f.treeRealPath && !reclaimTreeReals.has(fileNameKey(f.treeRealPath))) blockedPaths.push(f.treeRealPath);
    // 没有可用真实路径的保留项（歧义候选、未登记的链接）按路径本身挡住外层树。
    for (const p of f.protectPaths ?? []) blockedPaths.push(p);
    if (f.isLooseSymlink && f.treePath) blockedPaths.push(f.treePath);
  }
  for (const real of registeredReals) {
    if (!reclaimTreeReals.has(fileNameKey(real))) blockedPaths.push(real);
  }
  // 最深的树先判：内层因任何原因保留（含占用）都要挡住外层。占用门只问树属主、
  // 只在嵌套保护也放行后问；各树与空壳共用一次收集（首次发问时才扫）。
  const occupancyHoldOf = createReclaimOccupancyGate(runDirAbs);
  const deepestFirst = [...facts]
    .filter(([, f]) => f.treeRealPath && !f.isHusk && !f.isLooseSymlink)
    .sort(([, a], [, b]) => b.treeRealPath.split(sep).length - a.treeRealPath.split(sep).length);
  for (const [runId, f] of deepestFirst) {
    if (classifications.get(runId)?.category !== "reclaim_candidate") continue;
    if (blockedPaths.some((b) => isBelow(b, f.treeRealPath))) {
      classifications.set(runId, { category: "tree_protection", reason: "has_kept_descendant" });
      continue;
    }
    if (!f.treePath || basename(f.treePath) !== runId) continue;
    const hold = occupancyHoldOf(runId, f.treePath);
    if (!hold) continue;
    blockedPaths.push(f.treeRealPath);
    keepTreeGroup(fileNameKey(f.treeRealPath), occupancyKeep(hold));
  }

  // 空壳目录第 8 类的空判据（非空 → 保留，树级保护类；未裁决的非空空壳已在
  // 第 5 类被 undecided_dirty_tree 拦下，这里只剩已裁决/线系已关的形态），空的
  // 再过占用门。
  for (const h of husks) {
    if (classifications.get(h.name)?.category !== "reclaim_candidate") continue;
    if (!isDirEmpty(h.path)) {
      classifications.set(h.name, { category: "tree_protection", reason: "husk_not_empty" });
      continue;
    }
    const hold = occupancyHoldOf(h.name, h.path);
    if (hold) classifications.set(h.name, occupancyKeep(hold));
  }

  // ── 生成 items ──
  // items[].facts——审阅计划时要看的审批事实（保留与回收条目都带；
  // 同一 runId 的多条目共享同一份）：
  //   lastDecision        "accepted" | "rejected" | "none"——这条运行最后一个
  //                       交付决定。仅在转录可读且无孪生时在场（缺席 = 事实不
  //                       可知，不作"没有决定"解）
  //   terminalState       运行终态字符串（run.state_change 的最后一个 to，如
  //                       "completed"；无状态事件时为 null）。在场条件同上
  //   transcriptLocations ("archive" | "flat" | "projects")[]——转录副本所在
  //                       （按字母序）。恒在场：空数组 = 三处皆无转录
  // 是否已并入 main 与 cherry 数沿用条目的 info.mergedIntoMain /
  // info.cherryPlus，不在此另造一份。
  const approvalFactsOf = new Map();
  const approvalFacts = (runId) => {
    if (approvalFactsOf.has(runId)) return approvalFactsOf.get(runId);
    const info = runInfo(runId);
    const locations = [];
    for (const loc of ["archive", "flat", "projects"]) {
      if ((transcripts.byRun.get(runId)?.files ?? []).some((f) => (
        loc === "archive" ? f.month != null : loc === "projects" ? f.bucket != null : f.bucket == null && f.month == null
      ))) locations.push(loc);
    }
    const facts = { transcriptLocations: locations };
    if (!info.twin && !info.unreadable && !info.missing) {
      facts.lastDecision = info.decision === "accepted" || info.decision === "rejected" ? info.decision : "none";
      facts.terminalState = info.state ?? null;
    }
    approvalFactsOf.set(runId, facts);
    return facts;
  };
  // 第 120 批续修（P1）：计划期枚举不完整（严格枚举失败、退回了非严格清单）时，
  // 整份计划不出任何删除项——漏掉一份转录就可能把"在跑/未裁决"看成"无转录，
  // 已并入"。所有主体一律按无法判定保留，条目照常列出供 Lead 查看；回收从来不
  // 急，存储读不全时什么都不删。派生读器也不会出"被取代"依据（N1）。
  if (transcripts.enumerationIncomplete) {
    for (const runId of facts.keys()) {
      classifications.set(runId, {
        category: "undeterminable",
        reason: "undeterminable",
        detail: "transcript_enumeration_incomplete",
      });
    }
  }

  const items = [];
  const deleteBranchSet = new Set();
  for (const runId of [...facts.keys()].sort()) {
    const f = facts.get(runId);
    const cls = classifications.get(runId) ?? { category: "undeterminable", reason: "git_fact_failed", detail: "no_classification" };
    const notes = included.has(runId) ? ["--include 点名"] : [];
    // 第 120 批：派生事实——被取代的运行在计划条目里写明那个被采纳的后代
    //（不是采纳、不是已合入；只是回收审批要看的事实）。
    const supersededField = typeof f.supersededByRunId === "string"
      ? { supersededByRunId: f.supersededByRunId }
      : {};
    const keepItem = (reason, detail) => ({
      runId,
      category: cls.category,
      action: "keep",
      reason,
      ...(detail ? { detail } : {}),
      ...(f.branch ? { branch: f.branch.branch, branchTip: f.branch.tip } : {}),
      ...(f.treePath ? { treePath: f.treePath } : {}),
      ...supersededField,
    });
    if (cls.category !== "reclaim_candidate") {
      items.push({ ...keepItem(cls.reason, cls.detail), facts: approvalFacts(runId) });
      continue;
    }
    // 嵌套项（父树是关联工作树）的范围证明：apply 逐项重证的依据；主根项不
    // 带——其范围由仓库身份与路径位置自证。treeRealPath 同时充当"目标真实
    // 路径"证明腿。
    const rootInfo = f.treeRealPath != null ? scopeRootOf(f.treeRealPath) : null;
    const scopeProof = rootInfo && rootInfo.linked
      ? { scopeRoot: rootInfo.parentReal, scopeGitCommonDir: rootInfo.gitCommonDir }
      : {};
    if (f.isHusk) {
      items.push({
        runId,
        category: "reclaim",
        action: "rmdir_husk",
        treePath: f.treePath,
        treeRealPath: f.treeRealPath,
        ...scopeProof,
        notes,
        ...supersededField,
        facts: approvalFacts(runId),
      });
      continue;
    }
    // 树条目只由属主（目录名 = runId）发出；经转录绑定共享树的成员由属主
    // 条目连带处置，不重复 remove_tree。
    const ownsTree = !!f.treePath && !f.isLooseSymlink && basename(f.treePath) === runId;
    if (ownsTree) {
      const d = f.fingerprint?.dirty ?? { staged: false, unstaged: false, untracked: false, ignored: false };
      const treeNotes = [...notes];
      if (d.staged || d.unstaged || d.untracked || d.ignored) treeNotes.push("脏树：删除即丢弃未提交内容");
      const inTreeIgnoredLinks = f.inTreeIgnoredLinks ?? [];
      if (inTreeIgnoredLinks.length > 0) {
        treeNotes.push(`含 ${inTreeIgnoredLinks.length} 个本树内被忽略目录链接，执行时先摘链接再删树`);
      }
      // 记下这棵树当时的全部成员 runId（属主 + 声明绑定到该真实路径的全部
      // runId）。apply 复核"计划里的成员"∪"当前声明这棵树的成员"：只看当前
      // 名单会在成员转录消失时漏掉它（树被整棵误删），计划名单是批准时点的
      // 成员快照。
      const memberIds = new Set([runId]);
      for (const m of transcripts.byDeclaredReal.get(fileNameKey(f.treeRealPath ?? "")) ?? []) memberIds.add(m);
      // 第 120 批续修（C1）：这棵树里"只靠派生被取代才可回收"的成员（成员门
      // 在分类阶段算过，K2）；apply 只重证这些成员，其余成员在执行时按通用门
      // （G2）复核。
      const supersededMembers = f.supersededMembers ?? [];
      items.push({
        runId,
        category: "reclaim",
        action: "remove_tree",
        treePath: f.treePath,
        treeRealPath: f.treeRealPath,
        ...scopeProof,
        treeMembers: [...memberIds].sort(),
        ...(supersededMembers.length > 0 ? { supersededMembers } : {}),
        treeBranch: f.treeBranch ?? null,
        branch: f.branch?.branch ?? null,
        branchTip: f.branch?.tip ?? null,
        ...(inTreeIgnoredLinks.length > 0 ? { inTreeIgnoredLinks } : {}),
        fingerprint: {
          head: f.fingerprint?.head ?? null,
          worktreeDiffSha256: f.fingerprint?.worktreeDiffSha256 ?? null,
          indexDiffSha256: f.fingerprint?.indexDiffSha256 ?? null,
          untrackedIgnoredManifestSha256: f.fingerprint?.untrackedIgnoredManifestSha256 ?? null,
        },
        dirty: d,
        notes: treeNotes,
        ...supersededField,
        facts: approvalFacts(runId),
      });
    }
    if (f.branch) {
      deleteBranchSet.add(f.branch.branch);
      items.push({
        runId,
        category: "reclaim",
        action: "delete_branch",
        branch: f.branch.branch,
        branchTip: f.branch.tip,
        notes,
        ...supersededField,
        facts: approvalFacts(runId),
      });
    }
    if (!ownsTree && !f.branch) {
      if (f.treePath) continue; // 绑定共享树的成员：树由属主条目处置，无独立目标
      items.push({ ...keepItem("git_fact_failed", "no_actionable_target"), notes, facts: approvalFacts(runId) });
    }
  }

  // 信息字段（不作安全依据）：并入 / cherry+ 行数 / 相对清退后仍保留引用的独有提交。
  // 逐条核对彼此独立 → 有界并发；结果写回同一条目，字段与顺序不变。
  const excludeArgs = [...deleteBranchSet].map((b) => `--exclude=${b}`);
  await mapConcurrent(items.filter((item) => item.branchTip), limit, async (item) => {
    const ref = `refs/heads/${item.branch}`;
    item.info = { mergedIntoMain: branchMergedIntoMain(ref) };
    try {
      item.info.cherryPlus = (await gitReadOnlyAsync(["cherry", compareBase, ref], repo.mainWorktreePath))
        .split(/\r?\n/).filter((l) => l.startsWith("+")).length;
    } catch {
      item.info.cherryPlus = null;
    }
    try {
      const out = (await gitReadOnlyAsync([
        "rev-list", "--count", ref, "--not", ...excludeArgs, "--branches", ...excludeArgs, "--tags",
      ], repo.mainWorktreePath)).trim();
      item.info.uniqueCommitsVsKept = /^\d+$/.test(out) ? Number(out) : null;
    } catch {
      item.info.uniqueCommitsVsKept = null;
    }
  });

  const byCategory = {};
  for (const cat of RECLAIM_CATEGORIES) byCategory[cat] = 0;
  for (const cls of classifications.values()) {
    const cat = cls.category === "reclaim_candidate" ? "reclaim" : cls.category;
    byCategory[cat] = (byCategory[cat] ?? 0) + 1;
  }

  // 第 163 批：谱系克隆面（与 items 并列，互不混放）。身份证明不过、联接点根一律保留——
  // 不认识的东西不删；槽不再引用且没有活着运行的孤儿克隆进回收项。
  const lineageClones = lineagePlan.items;
  const lineageCounts = {
    keep: lineageClones.filter((i) => i.action === "keep").length,
    reclaim: lineageClones.filter((i) => i.action === "reclaim").length,
  };
  // 第 204 批：lead_workspace 只读复用克隆面（与 lineageClones 并列）。
  const leadWorkspaceClones = leadWorkspacePlan.items;
  const leadWorkspaceCounts = {
    keep: leadWorkspaceClones.filter((i) => i.action === "keep").length,
    reclaim: leadWorkspaceClones.filter((i) => i.action === "reclaim").length,
  };
  // 第 256 批：独立复用槽文件面（与上面两面并列）。只收带独立标记的条目；共享槽不在计划里，
  // 也就不在 apply 的删除清单里。
  const standaloneSlots = standaloneSlotPlan.items;
  const standaloneSlotCounts = {
    keep: standaloneSlots.filter((i) => i.action === "keep").length,
    reclaim: standaloneSlots.filter((i) => i.action === "reclaim").length,
  };

  const plan = {
    version: 1,
    generatedAt: new Date(now()).toISOString(),
    repo: {
      gitCommonDir: repo.gitCommonDir,
      mainWorktreePath: repo.mainWorktreePath,
      mainBranch: repo.mainBranch,
      mainHead: repo.mainHead,
    },
    runDir: runDirAbs,
    include: [...included].sort(),
    // --ref-root 清单：进计划体，sha 绑定它（apply 只认 sha，不重给 ref-root）。
    refRoots: refRootList.sort(),
    counts: {
      worktrees: repo.worktrees.length,
      waoBranches: branches.length,
      byCategory,
      lineageClones: lineageCounts,
      leadWorkspaceClones: leadWorkspaceCounts,
      standaloneSlots: standaloneSlotCounts,
    },
    items,
    lineageClones,
    leadWorkspaceClones,
    standaloneSlots,
  };
  const bytes = Buffer.from(JSON.stringify(plan, null, 2) + "\n", "utf8");
  if (outPath) writeFileSync(outPath, bytes);
  return { plan, planSha256: sha256Hex(bytes), outPath, ...(warning ? { warning } : {}) };
}

/** 当前仓库计数（apply 前后对账）。 */
function currentCounts(sourceRepo) {
  let worktrees = 0;
  let waoBranches = 0;
  try {
    worktrees = parseWorktreePorcelain(gitReadOnly(["worktree", "list", "--porcelain"], sourceRepo)).length;
  } catch { /* 计数失败不阻塞 */ }
  try {
    waoBranches = gitReadOnly(["for-each-ref", "refs/heads/wao/"], sourceRepo)
      .split(/\r?\n/).filter((l) => l.trim().length > 0).length;
  } catch { /* 计数失败不阻塞 */ }
  return { worktrees, waoBranches };
}

/**
 * apply 侧"仍不在跑"复核（删树前，对这棵树的每个成员逐个现读磁盘，不用
 * apply 开头建的事实索引——索引建好之后、删除之前，成员可能新增了事件）。
 * 成员自己的转录文件由调用方刚枚举好传入（filesByRun，来自增量刷新后的现
 * 枚举）；线系枚举的候选文件集来自刷新后的 byRoot（成员判据只依赖每个文件
 * 自身的事件），但每个候选文件的内容也现读（不共享 readMemo）。
 * factsView = { byRoot, poison }（poison 仍是索引时点的全局毒化面，调用方已
 * 检查过，这里兜底）。返回 {active:true,detail} | {active:false} |
 * {undetermined:true,detail}：转录此刻缺失/孪生 → undetermined（找不到转录
 * ≠不在跑，按无法判定跳过）；读不出来 → active（保守）；毒化面 → active。
 */
async function stillActiveFromDisk(runId, filesByRun, factsView, runDirAbs, now) {
  try {
    if (checkOwnerLiveness(runDirAbs, runId, now()).fresh) {
      return { active: true, detail: "fresh_owner_heartbeat" };
    }
  } catch { /* 心跳读不了按无心跳 */ }
  const files = filesByRun.get(runId);
  if (!files || files.length === 0) return { undetermined: true, detail: "transcript_missing_now" };
  const reads = [];
  for (const f of files) {
    try {
      reads.push(await readTranscript(f.path));
    } catch {
      return { active: true, detail: "transcript_unreadable_now" };
    }
  }
  if (reads.length > 1) {
    const states = reads.map((ev) => lastBoundState(ev, runId));
    if (states.some((s) => s !== states[0])) return { undetermined: true, detail: "twin_transcripts_now" };
  }
  const events = reads.flat();
  // 第 120 批续修（G4）：空转录不是"没有终态的在跑运行"，而是无法判定——
  // 报 running_now 会让人以为观测到了活进程。这里如实归 undeterminable_now。
  if (reads.every((ev) => ev.length === 0)) {
    return { undetermined: true, detail: "transcript_empty_now" };
  }
  const state = lastBoundState(events, runId);
  if (state && !TERMINAL_STATES.includes(state)) return { active: true, detail: "non_terminal" };
  // 第 331a 批：worker 停手提问未答复（无已启动续修子运行、谱系未关闭）→
  // 删前复核跳过并记 worker_question_unanswered_now（先于近期活动门，理由不被
  // recent_event 掩盖）。
  if (isWorkerQuestionTerminal(events, runId)) {
    const answered = factsView?.answeredQuestionParents?.has?.(runId) === true;
    let rootClosed = false;
    const root = lineageRootFromEvents(events, runId) ?? runId;
    if (root === runId) {
      rootClosed = reads.some((ev) => ev.some(
        (e) => e && e.runId === runId && e.type === "run.lineage_closed",
      ));
    } else {
      const rootFiles = filesByRun.get(root) ?? [];
      for (const rf of rootFiles) {
        try {
          const revs = await readTranscript(rf.path);
          if (revs.some((e) => e && e.runId === root && e.type === "run.lineage_closed")) {
            rootClosed = true;
            break;
          }
        } catch { /* 根读不出：不能证明已关线 */ }
      }
    }
    if (!answered && !rootClosed) {
      return { active: true, skipReason: "worker_question_unanswered_now" };
    }
  }
  // 孪生副本各自取最后一条计入近期活动的绑定事件时刻，再取各副本的最大值
  // ——拼接后取"最后一条"会让排在数组后面的较旧归档副本盖住平铺副本里刚发
  // 生的事件，15 分钟保护失效。终态判断照旧（终态不同仍按无法判定，上方已
  // 拒）。
  let ts = null;
  for (const ev of reads) {
    const t = lastCountedActivityTs(ev, runId);
    if (t != null && (ts == null || t > ts)) ts = t;
  }
  const parsed = ts ? Date.parse(ts) : NaN;
  if (Number.isFinite(parsed) && now() - parsed < RECENT_BOUND_EVENT_MS) {
    return { active: true, detail: "recent_event" };
  }
  // sol 会审 1：交付未收口（验证/补验证 pending）= 仍有 WAO 流程可能在跑——按
  // 收口状态判，不靠事件时间碰运气（前台验证无 owner 心跳，可能在机器验证闸
  // 前排队）。与计划分类 7b 同一判定。sol 复核 2：按**每份副本各自**判——拼接
  // 后两份内容相同的 pending 转录会拼出两条 delivery_created，收口被读成
  // malformed（undeterminable）而漏放行；任一份 unsettled 或 undeterminable 都
  // 按仍在活动处理（保守）。
  for (const ev of reads) {
    if (!hasPackagedDelivery(ev, runId)) continue;
    const settlement = determineRunSettlement(ev, runId);
    if (settlement.status === "unsettled" || settlement.status === "undeterminable") {
      return { active: true, detail: `delivery_unsettled:${settlement.reason}` };
    }
  }
  if (factsView.poison) return { active: true, detail: `lineage_refused_now:${factsView.poison.reason}` };
  const root = lineageRootFromEvents(events, runId) ?? runId;
  const freshRead = async (path) => {
    try {
      return { ok: true, events: await readTranscript(path) };
    } catch (error) {
      return { ok: false, error };
    }
  };
  const enumerated = await enumerateLineageMembers(root, factsView.byRoot.get(root) ?? [], freshRead);
  if (enumerated.refuse) return { active: true, detail: `lineage_refused_now:${enumerated.refuse}` };
  // 第 120 批续修（J3）：成员的空转录不是"在跑"——如实归无法判定并点名。
  // 只对没有终态的成员现读（有终态的一定非空），代价与成员数同阶。
  const candFiles = factsView.byRoot.get(root) ?? [];
  for (const member of enumerated.members) {
    if (member.state != null && TERMINAL_STATES.includes(member.state)) continue;
    const memberFiles = candFiles.filter((f) => String(f?.name).replace(/\.jsonl$/, "") === member.runId);
    if (memberFiles.length === 0) continue;
    let allEmpty = true;
    for (const f of memberFiles) {
      try {
        const ev = await readTranscript(f.path);
        if (ev.length > 0) { allEmpty = false; break; }
      } catch {
        allEmpty = false;
        break;
      }
    }
    if (allEmpty) return { undetermined: true, detail: `transcript_empty_now:${member.runId}` };
  }
  if (enumerated.members.some((m) => !TERMINAL_STATES.includes(m.state ?? ""))) {
    return { active: true, detail: "lineage_member_active" };
  }
  if ((await lineageSlotClaimBusy(runDirAbs, new Set(enumerated.members.map((m) => m.runId)), { nowMs: now })).busy) {
    return { active: true, detail: "slot_claim_fresh" };
  }
  return { active: false };
}

/**
 * 嵌套项（父树是关联工作树）的范围重证（apply 删树/删空壳前）。逐项重新证
 * 明：父树仍在册、仍与主检出同一 common git dir、父树真实路径未变（登记里
 * 仍有真实路径等于 scopeRoot 的条目）、目标仍是 <父树>/.wao-worktrees/<runId>、
 * 父树根与中间级（.wao-worktrees）逐级非符号链接/junction。任一不成立、读
 * 不出或证明字段缺席（旧形状计划）→ 闭集跳过理由，树与分支都保留。
 */
function reverifyNestedScope(item, ctx, reg) {
  const scopeRoot = item.scopeRoot;
  const scopeCommonDir = item.scopeGitCommonDir;
  if (typeof scopeRoot !== "string" || !scopeRoot
    || typeof scopeCommonDir !== "string" || !scopeCommonDir
    || typeof item.treeRealPath !== "string" || !item.treeRealPath) {
    return { skip: "scope_proof_missing" };
  }
  const rootReal = join(scopeRoot, ".wao-worktrees");
  if (!samePath(dirname(item.treeRealPath), rootReal)
    || !samePath(basename(item.treeRealPath), item.runId)
    || !isValidRunId(item.runId)) {
    return { skip: "scope_proof_invalid" };
  }
  if (!reg.records.some((r) => r.real != null && samePath(r.real, scopeRoot))) {
    return { skip: "scope_parent_gone", detail: scopeRoot };
  }
  let common;
  try {
    common = commonDirOf(scopeRoot);
  } catch {
    return { skip: "scope_common_dir_mismatch", detail: "unreadable" };
  }
  if (!samePath(common, scopeCommonDir) || !samePath(common, ctx.commonDir)) {
    return { skip: "scope_common_dir_mismatch", detail: common };
  }
  for (const level of [scopeRoot, rootReal]) {
    let st;
    try {
      st = lstatSync(level);
    } catch {
      return { skip: "scope_parent_gone", detail: level };
    }
    if (st.isSymbolicLink()) return { skip: "scope_symlink_now", detail: level };
    if (!st.isDirectory()) return { skip: "scope_parent_gone", detail: level };
  }
  return { ok: true };
}

/** 转录读不出时的 detail（K3/L2）：空/不可读/冲突/枚举不完整各写各的原因，
 * 不都叫"缺失"——"确实没有"与"枚举看不到"必须分开。 */
function transcriptDetail(state, runId) {
  const kind = state?.refreshFailed === true || state?.transcriptState === "untrusted" ? "refresh_failed_now"
    : state?.transcriptState === "empty" ? "transcript_empty_now"
      : state?.transcriptState === "conflict" ? "transcript_conflict_now"
        : state?.transcriptState === "unreadable" ? "transcript_unreadable_now"
          : "transcript_missing_now";
  return `${kind}:${runId}`;
}

/**
 * 第 120 批续修（C1/C2/C3 + G2/J2）：apply 删树/删分支/删空壳前的"被取代"重证
 * ——只对计划里记了"靠派生放行"的运行执行（`item.supersededMembers` /
 * `item.supersededByRunId`）。
 *
 * 放行标准（满足其一）：
 *   - 仍被已证明、已采纳的后代取代（派生模块的 A 组全部条件，含"自己已收口"）；
 *   - 现在自己有了**合法裁决**（legalDeliveryDecision，G3）；
 *   - 谱系现在已关闭。
 * 不放行（跳过并记原因）：转录读不出/为空（detail 各写各的原因）、不再有打包
 * 事实或证不出上述任一条（`supersession_unproven_now`）；刷新失败一律跳过
 * （`undeterminable_now` + `refresh_failed_now`），不拿旧索引放行。
 *
 * 用执行级共享的读器（`ctx.supersession`，一次执行一个实例 + 一次批量预筛），
 * 删前对这几份转录现读重证（`refresh` 会重新枚举文件清单，F2/J1）。
 *
 * @param {string[]} runIds
 * @param {{supersession: object}} ctx
 * @returns {Promise<{ok:true}|{skip:string, detail:string}>}
 */
async function reverifySupersessionBasis(runIds, ctx) {
  for (const runId of runIds) {
    let state;
    try {
      // 现读重证（审查 C3）：丢掉内容/派生缓存并重枚举文件清单，保留已准备的根。
      await ctx.supersession.refresh();
    } catch {
      return { skip: "undeterminable_now", detail: `refresh_failed_now:${runId}` };
    }
    try {
      state = await ctx.supersession.forRunId(runId);
    } catch {
      return { skip: "undeterminable_now", detail: `supersession_unproven:${runId}` };
    }
    if (!state || state.transcriptReadable !== true) {
      return { skip: "undeterminable_now", detail: transcriptDetail(state, runId) };
    }
    // 交付事实没了（含祖先转录被截空）：派生依据不再成立。
    if (state.packaged !== true) return { skip: "supersession_unproven_now", detail: runId };
    if (state.legalDecision) continue; // 自己现在有了合法裁决
    if (state.lineageClosed) continue; // 谱系现在已关闭
    if (typeof state.supersededByRunId === "string") continue; // 仍被已采纳后代取代
    return { skip: "supersession_unproven_now", detail: runId };
  }
  return { ok: true };
}

/**
 * 第 120 批续修（G2/K1/K3/J2/L2）：没记"靠派生放行"的成员/条目在执行时的通用门。
 * 转录此刻可读、且有打包事实的，同样必须满足"合法裁决 / 谱系已关闭 / 派生被取代"
 * 之一，否则跳过并记 `delivery_packaged_undecided_now`；无转录（missing）走
 * b120 之前的旧逻辑（已并入 main、或经 `--include` 点名的无转录分支照旧可删）。
 * 空/不可读/内容冲突的副本不是"没有转录"——跳过并记各自的 `undeterminable_now`
 * 理由（K1/K3）；刷新失败或枚举不完整也跳过（J2/L2）——枚举不完整时"确实没有
 * 转录"不可信，不能走旧逻辑放行。
 *
 * @param {string[]} runIds
 * @param {{supersession: object}} ctx
 * @returns {Promise<{ok:true}|{skip:string, detail:string}>}
 */
async function reverifyMemberGate(runIds, ctx) {
  if (runIds.length === 0) return { ok: true };
  try {
    await ctx.supersession.refresh();
  } catch {
    return { skip: "undeterminable_now", detail: `refresh_failed_now:${runIds[0]}` };
  }
  const answeredQuestionParents = answeredQuestionParentsFromFileFacts(ctx.transcripts.fileFacts);
  for (const runId of runIds) {
    let state;
    try {
      state = await ctx.supersession.forRunId(runId);
    } catch {
      return { skip: "undeterminable_now", detail: `transcript_unreadable_now:${runId}` };
    }
    if (!state || state.transcriptReadable !== true) {
      // 只有"确实没有这份转录"（且枚举完整、实例可信）才走旧逻辑。
      if (state?.transcriptState === "missing" && state?.refreshFailed !== true
        && state?.enumerationIncomplete !== true) continue;
      return { skip: "undeterminable_now", detail: transcriptDetail(state, runId) };
    }
    if (isNonTerminalState(state.lastState)) {
      return { skip: "running_now", detail: `${runId}:non_terminal` };
    }    // P2：转录此刻可读而运行尚未终态 → 跳过。计划的"无转录可删"结论建立在这条
    // 运行已经没有活跃转录；批准后才出现的转录可能还在跑，不能按旧逻辑放行。
    // 判定与计划第 3 类（running / non_terminal）共用同一个谓词。

    const entry = ctx.transcripts.byRun.get(runId);
    const fileFact = entry && !entry.twin
      ? ctx.transcripts.fileFacts.get(entry.files[0].path)
      : null;
    if (fileFact?.ok === true && fileFact.workerQuestion === true
      && state.lineageClosed !== true && !answeredQuestionParents.has(runId)) {
      return { skip: "worker_question_unanswered_now", detail: runId };
    }

    if (state.packaged !== true) continue; // 无打包事实：旧逻辑
    if (state.legalDecision) continue;
    if (state.lineageClosed) continue;
    if (typeof state.supersededByRunId === "string") continue;
    return { skip: "delivery_packaged_undecided_now", detail: runId };
  }
  return { ok: true };
}

/** 计划条目里"依赖派生放行"的运行（只重证这些）。 */
function supersessionBasisRunIds(item) {
  if (item.action === "remove_tree") {
    const members = Array.isArray(item.supersededMembers) ? item.supersededMembers : [];
    if (members.length > 0) return members;
    return typeof item.supersededByRunId === "string" ? [item.runId] : [];
  }
  return typeof item.supersededByRunId === "string" ? [item.runId] : [];
}

/** 增量刷新转录事实并折叠成 stillActiveFromDisk 的输入视图（sol 会审 3）：摘
 * 树前复核与"只剩分支"的删除路径共用——刷新失败/读不出的闭集跳过理由与折叠
 * 写法只有这一份，两条路径不各写一份。 */
async function refreshedGateView(ctx) {
  let refreshed;
  try {
    refreshed = await refreshTranscriptFacts(ctx.transcripts, ctx.runDirAbs);
  } catch {
    return { skip: "undeterminable_now", detail: "transcript_enumeration_failed" };
  }
  if (refreshed.statFailed != null) {
    return { skip: "undeterminable_now", detail: `transcript_stat_failed:${refreshed.statFailed}` };
  }
  if (refreshed.skipped.length > 0) {
    return { skip: "undeterminable_now", detail: `lineage_refused_now:archive_enumeration_skipped:${refreshed.skipped[0]?.dir ?? refreshed.skipped[0]?.file ?? ""}` };
  }
  if (refreshed.unreadableNow.length > 0) {
    return { skip: "undeterminable_now", detail: `transcript_unreadable_now:${refreshed.unreadableNow[0]}` };
  }
  if (ctx.transcripts.poison) {
    return { skip: "undeterminable_now", detail: `lineage_refused_now:${ctx.transcripts.poison.reason}:${ctx.transcripts.poison.detail}` };
  }
  const filesByRun = new Map();
  for (const f of refreshed.files) {
    const id = f.name.replace(/\.jsonl$/, "");
    if (!filesByRun.has(id)) filesByRun.set(id, []);
    filesByRun.get(id).push(f);
  }
  return {
    filesByRun,
    factsView: {
      byRoot: refreshed.byRoot,
      poison: ctx.transcripts.poison,
      answeredQuestionParents: answeredQuestionParentsFromFileFacts(ctx.transcripts.fileFacts),
    },
    byDeclaredReal: refreshed.byDeclaredReal,
  };
}

/** 删树前复核：真实路径、HEAD/分支/tip、指纹（嵌套在册树不计入清单）、嵌套
 * 保护、整树每个成员仍在跑与否（计划成员名单 ∪ apply 索引时点名单 ∪ 增量
 * 刷新后的当前声明名单，逐成员从磁盘现读；线系候选集用刷新后的 byRoot）。
 * 变化 → 闭集理由。嵌套项先重证范围（先于对目标的 lstat——中间级的链接要
 * 在目标路径复核之前拦下）。 */
async function reverifyTreeBeforeRemoval(item, ctx) {
  const reg = ctx.liveRegState("tree_recheck");
  if (ctx.nestedShape(item)) {
    if (reg.unreadable) return { skip: "undeterminable_now", detail: "live_registration_unreadable" };
    const scope = reverifyNestedScope(item, ctx, reg);
    if (scope.skip) return scope;
  }
  const p = item.treePath;
  let st;
  try {
    st = lstatSync(p);
  } catch {
    return { skip: "tree_missing" };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { skip: "symlink_now" };
  let real;
  try {
    real = realpathSync(p);
  } catch {
    return { skip: "path_unresolvable" };
  }
  if (item.treeRealPath && !samePath(real, item.treeRealPath)) return { skip: "path_changed" };
  try {
    const branch = gitReadOnly(["rev-parse", "--abbrev-ref", "HEAD"], p).trim();
    const head = gitReadOnly(["rev-parse", "HEAD"], p).trim();
    if (branch !== item.treeBranch) return { skip: "head_changed", detail: branch };
    // 第 242a 批第 3 轮（opus 必改 1）：续接过的线系树停在 wao/<子轮> 上——执行前要证的
    // 是"HEAD 仍等于树所在那条分支此刻的 tip"（lineage-close 的同一口径），不是属主
    // 自己的分支 tip。分支 tip 现读；读不出按漂移处理（证明不了就不删）。树就在属主
    // 自己分支上的（普通形状）走原判定，行字节不变。
    const treeBranch = typeof item.treeBranch === "string" && item.treeBranch.length > 0
      ? item.treeBranch.replace(/^refs\/heads\//, "")
      : null;
    const ownBranch = typeof item.branch === "string" && item.branch.length > 0
      ? item.branch.replace(/^refs\/heads\//, "")
      : null;
    if (treeBranch !== null && treeBranch !== ownBranch) {
      let tip = null;
      try {
        tip = gitReadOnly(["rev-parse", `refs/heads/${treeBranch}`], p).trim();
      } catch {
        tip = null;
      }
      if (typeof tip !== "string" || tip.length === 0) return { skip: "head_changed", detail: "tree_branch_tip_unreadable" };
      if (!samePath(head, tip)) return { skip: "head_changed", detail: head };
    } else if (item.branchTip && !samePath(head, item.branchTip)) {
      return { skip: "head_changed", detail: head };
    }
  } catch {
    return { skip: "head_changed" };
  }
  if (reg.unreadable) return { skip: "undeterminable_now", detail: "live_registration_unreadable" };
  const nestedExcluded = reg.raws
    .filter((raw) => raw !== p && isBelow(raw, p))
    .map((raw) => relative(p, raw).split(sep).join("/"));
  // 第 150 批修正一（TD-374 d）+ TD-493：生成指纹和备份之前，先不跟进链接地走一遍整棵树
  // 做链接分类。指向树外/自环、未忽略或受控、悬空链接或读不出的目录仍立即保留整棵树；
  // 只有"本树内被忽略目录链接"时先放行去跑指纹、脏位、成员活跃/裁决与占用等只读门，
  // 真正的摘链接挪到全部只读门放行之后、备份与删树之前（不信计划清单，届时现扫复核）。
  const linkClass = classifyReclaimTreeLinks(p, { treeReal: item.treeRealPath ?? real, skip: nestedExcluded });
  if (linkClass.unsafeHazard) {
    return { skip: TREE_CONTAINS_JUNCTION, detail: `${linkClass.unsafeHazard.path}（${linkClass.unsafeHazard.why}）` };
  }
  // TD-374 b：索引标志（skip-worktree / assume-unchanged / 非正常缓存位 / gitlink）会把改动藏
  // 起来，status 看着干净其实不是——凡清点不了的一律保留。对每棵要删的树都查，不只脏树。
  // TD-138：-v 与 -s 合并成一次 `ls-files -v -s`（同一份输出经现成拆解器拆回原两项
  // 输入，与谱系克隆判脏同一套）；判定仍走 indexInventoryUnreliable，不是第二套规则。
  try {
    const inventory = splitIndexInventory(gitReadOnly(["ls-files", "-v", "-s"], p));
    if (indexInventoryUnreliable(inventory.verbose, inventory.stage)) {
      return { skip: "inventory_unreadable", detail: "index_flags" };
    }
  } catch {
    return { skip: "inventory_unreadable", detail: "ls_files_failed" };
  }
  let freshDirty;
  try {
    const fp = await computeTreeFingerprint(p, { nestedExcluded });
    if (fp.head !== item.fingerprint.head
      || fp.worktreeDiffSha256 !== item.fingerprint.worktreeDiffSha256
      || fp.indexDiffSha256 !== item.fingerprint.indexDiffSha256
      || fp.untrackedIgnoredManifestSha256 !== item.fingerprint.untrackedIgnoredManifestSha256) {
      return { skip: "content_changed", dirty: fp.dirty };
    }
    // TD-374 c：脏状态也要与计划时一致。只改 .git/info/exclude 时，文件路径、大小、时间戳
    // 和各 diff 都不变，指纹四件套看不出，但原本被忽略的文件已变成未忽略——计划里"只有被
    // 忽略文件、只留清单"的结论不再成立。有变化就跳过；是否备份、备份什么都以这一次的
    // 新鲜状态为准（返回值带回 dirty）。
    if (!sameDirtyFlags(fp.dirty, item.dirty)) return { skip: "content_changed", dirty: fp.dirty };
    freshDirty = fp.dirty;
  } catch {
    return { skip: "content_changed" };
  }
  for (const wt of reg.reals) {
    if (isBelow(wt, item.treeRealPath) && !ctx.reclaimTreeReals.has(fileNameKey(wt))) {
      return { skip: "kept_descendant_now", detail: wt };
    }
  }
  // 转录事实按磁盘现状增量刷新（新出现/size·mtime 变了的文件现读重算，未变
  // 的沿用 apply 开头的索引——转录只追加）。成员名单与线系候选集都用刷新后
  // 的聚合：索引建好之后新声明这棵树/新绑进线系的运行，只有这里看得到。
  const gateView = await refreshedGateView(ctx);
  if (gateView.skip) return gateView;
  const { filesByRun, factsView } = gateView;
  // 共享树按**每个成员**复核：计划名单（item.treeMembers，批准时点快照）∪
  // apply 索引时点的声明名单 ∪ 刷新后的当前声明名单。只看当前名单会在成员
  // 转录消失时漏掉它；只看计划名单会漏掉批准后才绑上来的成员。任一成员在
  // 跑 → 整树跳过；任一成员无法判定（转录缺失/孪生）→ 整树跳过。
  const planMembers = Array.isArray(item.treeMembers) ? item.treeMembers : [];
  const memberIds = new Set([
    item.runId,
    ...planMembers,
    ...(ctx.transcripts.byDeclaredReal.get(fileNameKey(item.treeRealPath)) ?? []),
    ...(gateView.byDeclaredReal.get(fileNameKey(item.treeRealPath)) ?? []),
  ]);
  for (const memberRunId of memberIds) {
    const a = await stillActiveFromDisk(memberRunId, filesByRun, factsView, ctx.runDirAbs, ctx.now);
    if (a.active) {
      if (a.skipReason) return { skip: a.skipReason, detail: memberRunId };
      return { skip: "running_now", detail: `${memberRunId}:${a.detail}` };
    }
    if (a.undetermined) return { skip: "undeterminable_now", detail: `${memberRunId}:${a.detail}` };
  }
  // 第 120 批续修（C1/G2）：计划记了"靠派生放行"的成员走严格重证；其余成员
  // 也执行时复核（转录可读且有打包事实的必须满足三条之一）。无转录成员走
  // b120 之前的旧逻辑。
  const basisRunIds = supersessionBasisRunIds(item);
  if (basisRunIds.length > 0) {
    const basis = await reverifySupersessionBasis(basisRunIds, ctx);
    if (basis.skip) return basis;
  }
  const basisSet = new Set(basisRunIds);
  const otherMembers = [...memberIds].filter((m) => !basisSet.has(m));
  const memberGate = await reverifyMemberGate(otherMembers, ctx);
  if (memberGate.skip) return memberGate;
  // 占用门最后问（其余门都放行才扫）：计划之后才起的运行在这里拦下。
  const hold = await reclaimOccupancyHold(ctx.runDirAbs, item.runId, p);
  if (hold) return { skip: hold.reason, detail: hold.detail };
  return {
    ok: true, dirty: freshDirty,
    safeInTreeIgnoredLinks: linkClass.safeInTreeIgnoredLinks,
    nestedExcluded,
  };
}

/**
 * 保全目录的落点预检（第 150 批 TD-374 e，零写盘）。受信锚 = archiveParent（run-dir 所在
 * 目录）真实路径下的 runs-archive。归档根、月份目录若已存在，不得是链接（lstat），且归档
 * 根的真实路径必须等于锚——否则递归 mkdir 与文件创建会沿着链接走到别处；
 * 锚本身不能在任何待删的树里。尚不存在的层由我们自己建，建完在 claimPreserveDir 里
 * 再用 realpath 复核。
 * @returns {{trustedRoot: string} | {refused: string, detail?: string}}
 */
function checkPreserveLanding(archiveParent, month, targetReals) {
  let parentReal;
  try {
    parentReal = realpathSync(archiveParent);
  } catch {
    return { refused: "preserve_dir_unsafe", detail: "archive_parent_unresolvable" };
  }
  const trustedRoot = join(parentReal, "runs-archive");
  const archiveRoot = join(archiveParent, "runs-archive");
  for (const p of [archiveRoot, join(archiveRoot, month)]) {
    let st;
    try {
      st = lstatSync(p);
    } catch (error) {
      if (error?.code === "ENOENT") break; // 还不存在：之后由我们自己建
      return { refused: "preserve_dir_unsafe", detail: `unreadable:${error?.code ?? "error"}` };
    }
    if (st.isSymbolicLink()) return { refused: "preserve_dir_unsafe", detail: `link:${p}` };
    // 普通文件占了目录名不是逃逸（没有地方可去）：交给后面的 mkdir 按原有路径失败
    //（bundle_create_failed / 记录写失败，既有合同），这里不拦。
    if (!st.isDirectory()) break;
  }
  if (existsSync(archiveRoot)) {
    let real;
    try {
      real = realpathSync(archiveRoot);
    } catch {
      return { refused: "preserve_dir_unsafe", detail: "archive_root_unresolvable" };
    }
    if (!samePath(real, trustedRoot)) return { refused: "preserve_dir_unsafe", detail: "archive_root_real_path_differs" };
  }
  if (targetReals.some((t) => samePath(trustedRoot, t) || isBelow(trustedRoot, t))) {
    return { refused: "preserve_dir_inside_target" };
  }
  return { trustedRoot };
}

const DIRTY_FLAG_KEYS = ["staged", "unstaged", "untracked", "ignored"];

/** 两份脏状态（staged / unstaged / untracked / ignored 四个布尔）是否一致；缺席按全 false。 */
function sameDirtyFlags(a, b) {
  return DIRTY_FLAG_KEYS.every((k) => Boolean(a?.[k]) === Boolean(b?.[k]));
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * 备份路径里的一段是否异常（第 150 批 TD-374 e）：空段、`.`、`..`、带冒号的段（盘符、NTFS
 * 备用数据流写法）、Windows 保留设备名（con、prn、aux、nul、com0-9、lpt0-9，带不带扩展名
 * 都算）。备份文件名由 runId 与树里的相对路径拼出来，遇到这样的段一律拒绝、留树，不去猜
 * 它落到哪里。
 */
export function isAbnormalBackupSegment(segment) {
  const s = String(segment);
  return s === "" || s === "." || s === ".." || s.includes(":") || WINDOWS_RESERVED_NAME.test(s);
}

/** 带错误码的 Error：codeMessage 进 skipped 结果的 detail。 */
function codedError(code) {
  return Object.assign(new Error(`worktree reclaim 备份：${code}`), { code });
}

/**
 * TD-374：删脏树之前备份内容，写进本次回收记录的 dirty/ 目录（dirtyDir）。所有文件都独占创建
 *（wx / COPYFILE_EXCL / 非递归 mkdir）：已存在同名条目就失败留树，绝不覆盖：
 *   <key>.staged.diff          HEAD→索引：`git diff --cached --binary`
 *   <key>.unstaged.diff        索引→工作区：`git diff --binary`
 *   <key>.untracked/<相对路径>  `git ls-files --others --exclude-standard -z` 列出的普通文件副本
 *   <key>.untracked-links.txt  没复制的条目的相对路径（每行一条）：符号链接、junction、目录、
 *                              特殊文件；要穿过链接才走得到的条目记链接本身
 * 被忽略的文件（node_modules、dist 之类）不备份。
 *
 * 为什么分两层：同一个文件先暂存 B、再把工作区改回 A 时，`git diff HEAD` 只给 HEAD→工作区
 * 的净差异（空补丁），暂存区里的 B 随树一起丢。两层按顺序回放：先 `git apply --index`
 * 暂存层，再 `git apply` 工作区层。补丁固定 `--src-prefix=a/ --dst-prefix=b/`（不受
 * diff.noprefix、diff.mnemonicPrefix 影响）与 `--unified=3`（不受 diff.context 影响），
 * 默认的 git apply 就能回放，并带
 * `--no-ext-diff --no-textconv --no-color`（外部 diff / textconv / 颜色会让输出不是补丁）。
 * 状态显示有暂存改动（flags.staged）而暂存层补丁为空 → 无法可靠表示，抛错留树。
 *
 * 链接一律不跟进、不复制：先 lstat，只认普通文件。Windows 上 git 会穿过 junction 列出树外
 * 的文件（git 2.50.1 实测列出 `linkdir/secret.txt`），所以不能只 lstat 条目本身——条目的每一层
 * 父目录也逐级 lstat，其中任何一层不是真目录就记那一层、不复制。（调用方在此之前已经用
 * findTreeLinkHazard 把带 junction 的树整棵保留了，这里是第二道。）
 *
 * 单树总字节（两层补丁 + 全部副本）超 maxBytes → 什么都不写，返回 { tooLarge: true }；其余任何
 * 一步失败直接抛错，调用方据此留树。两条 diff 都在私有索引副本上跑（同 computeTreeFingerprint）：
 * 工作区 diff 会经 autoRefreshIndex 写回索引，这棵树若因超限或失败被保留，真实索引字节不该被
 * 备份动过；副本建不出来而真实索引在盘时抛错，不退回真实索引。
 *
 * 已知不防：备份与删除之间有人又往树里写东西（竞态）；父层 lstat 与复制之间有人把真目录换成
 * junction（竞态）。
 * @param {string} treePath
 * @param {string} dirtyDir 本次记录的 dirty/ 目录（调用方已确认它是真目录、在受信归档根下）
 * @param {string} key 文件名前缀（runId 清洗后）
 * @param {number} maxBytes
 * @param {{staged: boolean}} flags 执行时的新鲜脏状态
 * @param {Function|null} gitExec 测试缝：(args, opts) => Buffer，替代两条 diff 的 git 执行
 * @returns {{tooLarge: true} | {tooLarge: false, stagedPath: string, unstagedPath: string,
 *   untrackedDir: string|null, linksPath: string|null, files: number, links: number, bytes: number}}
 */
function backupDirtyTree(treePath, dirtyDir, key, maxBytes, flags, gitExec = null) {
  if (isAbnormalBackupSegment(key)) throw codedError("bad_path_segment");
  const indexAbs = resolve(treePath, gitReadOnly(["rev-parse", "--git-path", "index"], treePath).trim());
  const priv = createPrivateIndexCopy(indexAbs);
  if (priv === null && existsSync(indexAbs)) throw codedError("private_index_unavailable");
  let staged;
  let unstaged;
  try {
    const diffOut = (extraArgs, budget) => {
      // --unified=3：用户配了 diff.context=0 时 git diff 不输出上下文行，默认的 git apply 不收
      // 这样的补丁（要 --unidiff-zero）；显式固定 3 行，回放说明才对任何配置都成立。
      const args = [
        "--no-optional-locks", "diff", ...extraArgs, "--binary", "--unified=3", "--src-prefix=a/", "--dst-prefix=b/",
        "--no-ext-diff", "--no-textconv", "--no-color",
      ];
      const opts = {
        cwd: treePath,
        env: gitChildEnv(priv === null ? undefined : { ...process.env, ...priv.env }),
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: budget + 1,
      };
      return typeof gitExec === "function" ? gitExec(args, opts) : execFileSync("git", args, opts);
    };
    staged = diffOut(["--cached"], maxBytes);
    if (staged.length > maxBytes) return { tooLarge: true };
    unstaged = diffOut([], maxBytes - staged.length);
  } catch (error) {
    if (error?.code === "ENOBUFS") return { tooLarge: true }; // 补丁自己就超了上限
    throw error;
  } finally {
    priv?.dispose();
  }
  if (staged.length + unstaged.length > maxBytes) return { tooLarge: true };
  if (flags?.staged && staged.length === 0) throw codedError("staged_patch_empty");

  const listing = execFileSync("git", ["--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z"], {
    cwd: treePath,
    env: gitChildEnv(),
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
  // 相对目录 → 它自己或某层祖先里第一个不是真目录的路径（没有则 null）。
  const notPlainDir = new Map([["", null]]);
  const firstNonDir = (relDir) => {
    if (notPlainDir.has(relDir)) return notPlainDir.get(relDir);
    const slash = relDir.lastIndexOf("/");
    let found = firstNonDir(slash < 0 ? "" : relDir.slice(0, slash));
    if (found === null && !lstatSync(join(treePath, relDir)).isDirectory()) found = relDir; // lstat：链接不是目录
    notPlainDir.set(relDir, found);
    return found;
  };
  const copies = [];
  const links = new Set();
  let total = staged.length + unstaged.length;
  for (const entry of listing.split("\0")) {
    if (entry === "") continue;
    const rel = entry.endsWith("/") ? entry.slice(0, -1) : entry; // 嵌套仓库以 / 结尾
    const slash = rel.lastIndexOf("/");
    const blocked = firstNonDir(slash < 0 ? "" : rel.slice(0, slash));
    if (blocked !== null) { links.add(blocked); continue; }
    const st = lstatSync(join(treePath, rel));
    if (st.isFile()) {
      if (rel.split("/").some(isAbnormalBackupSegment)) throw codedError("bad_path_segment");
      copies.push(rel);
      total += st.size;
    } else {
      links.add(rel);
    }
  }
  if (total > maxBytes) return { tooLarge: true };

  const stagedPath = join(dirtyDir, `${key}.staged.diff`);
  const unstagedPath = join(dirtyDir, `${key}.unstaged.diff`);
  writeFileSync(stagedPath, staged, { flag: "wx" });
  writeFileSync(unstagedPath, unstaged, { flag: "wx" });
  let untrackedDir = null;
  if (copies.length > 0) {
    untrackedDir = join(dirtyDir, `${key}.untracked`);
    mkdirSync(untrackedDir); // 非递归：已存在就抛 EEXIST
    for (const rel of copies) {
      const dst = join(untrackedDir, ...rel.split("/"));
      mkdirSync(dirname(dst), { recursive: true }); // untrackedDir 是刚独占建的，下面的层都是我们自己建的
      copyFileSync(join(treePath, rel), dst, fsConstants.COPYFILE_EXCL);
    }
  }
  let linksPath = null;
  if (links.size > 0) {
    linksPath = join(dirtyDir, `${key}.untracked-links.txt`);
    writeFileSync(linksPath, `${[...links].join("\n")}\n`, { flag: "wx" });
  }
  return {
    tooLarge: false, stagedPath, unstagedPath, untrackedDir, linksPath,
    files: copies.length, links: links.size, bytes: total,
  };
}

/**
 * 执行已批准计划。任一整体拒绝码 → 不再执行任何删除（bundle_* 三码发生时
 * 保全目录与 bundle 可能已写盘，见 RECLAIM_REFUSAL_CODES 注释）。删除顺序：
 * bundle 保全 → 摘树（嵌套深度降序，逐棵复核）→ 只删本次摘掉的树的管理条目
 *（不做仓库级 prune）→ 删分支（CAS + 检出门）→ 删空壳 → 记录落保全目录。
 * 无论成功、跳过还是中途异常，记录都落盘（finally）；中途异常如实标记
 * （aborted），CLI 以非零退出码结束。
 * @param {Function} [beforeBranchDelete] 测试缝：分支预检与检出判断之后、CAS
 *   删除之前（生产为 null）。
 * @param {Function} [beforeTreeSnapshot] 测试缝：脏树快照写盘之前（生产为 null）。
 * @param {number} [dirtyBackupMaxBytes] 单树内容备份的字节上限（缺省
 *   DIRTY_BACKUP_MAX_BYTES；测试注入小值证明超限路径）。
 * @param {Function} [backupGitExec] 测试缝：(args, opts) => Buffer，替代内容备份里两条
 *   `git diff` 的执行（真实 git 造不出"status 报暂存、git diff --cached 却为空"这种形状；
 *   生产为 null）。
 * @param {Function} [afterTranscriptIndex] 测试缝：apply 的事实索引建好之后、
 *   摘树之前——用于在索引缓存之后改变磁盘转录，证明删前复核读的是最新内容
 *   （生产为 null）。
 * @param {Function} [removeTreeExec] 测试缝：摘树的替身（item =>
 *   执行删除或抛错；生产为 null，用 isolation.removeWorktree）。
 * @param {Function} [worktreeListFn] 测试缝：实时登记读取的替身
 *   （(phase: "tree_recheck" | "branch_delete") => `git worktree list
 *   --porcelain` 文本；抛错 = git 失败。生产为 null，用真实 git）。
 * @returns {Promise<object>} { refused } 或 { countsBefore, countsAfter, results, ... }
 */
export async function applyWorktreeReclaim({
  planPath, expectSha256, runDir, now = Date.now, beforeBranchDelete = null, beforeTreeSnapshot = null,
  afterTranscriptIndex = null, removeTreeExec = null, worktreeListFn = null,
  // 测试缝：派生读器的文件枚举（注入枚举失败，证明刷新失败不会放行删除）。
  supersessionEnumerateFn = null,
  dirtyBackupMaxBytes = DIRTY_BACKUP_MAX_BYTES,
  backupGitExec = null,
  // 第 242a 批第 2 轮（TD-422）：回收期上游会话释放的接线面——入口合成的注册表
  // 句柄（整批共用）与**入口那次读取失败**的原错误分成两项传：没给 = 注册表没配置
  // （`skipped/registry_not_configured`）；给了但读失败 = 原来的
  // `no_release/capability_or_session_absent`（与 main 同一条记录，不冒充"没配置"）。
  // backendForFn / sessionReleaseForRunFn / transcriptFactoryFn 是测试注入缝。
  registryAttempt = undefined,
  backendForFn = null,
  sessionReleaseForRunFn = null,
  transcriptFactoryFn = null,
}) {
  let planBytes;
  try {
    planBytes = readFileSync(resolve(planPath));
  } catch {
    return { refused: "plan_unreadable" };
  }
  if (sha256Hex(planBytes) !== String(expectSha256).toLowerCase()) {
    return { refused: "sha_mismatch" };
  }
  let plan;
  try {
    plan = JSON.parse(planBytes.toString("utf8"));
  } catch {
    return { refused: "plan_unreadable" };
  }
  if (plan?.version !== 1 || !Array.isArray(plan.items) || !plan.repo?.gitCommonDir
    || !plan.repo?.mainWorktreePath || typeof plan.runDir !== "string") {
    return { refused: "plan_unreadable" };
  }
  const sourceRepo = plan.repo.mainWorktreePath;
  if (!existsSync(sourceRepo)) return { refused: "repo_identity_mismatch" };
  let commonDir;
  try {
    commonDir = commonDirOf(sourceRepo);
  } catch {
    return { refused: "repo_identity_mismatch" };
  }
  if (!samePath(commonDir, plan.repo.gitCommonDir) || !samePath(realpathSync(sourceRepo), plan.repo.mainWorktreePath)) {
    return { refused: "repo_identity_mismatch" };
  }

  // apply 一律用计划里的 runDir（生成与执行必须是同一个转录库）；调用方另传
  // 了不同的目录就整体拒绝——换库复核会把"找不到转录"误判成"不在跑"。
  const planRunDir = resolve(String(plan.runDir ?? ""));
  if (runDir != null && !samePath(resolve(runDir), planRunDir) && !sameDirectory(runDir, planRunDir)) {
    return { refused: "run_dir_mismatch", detail: `${resolve(runDir)} != 计划 ${planRunDir}` };
  }
  const runDirAbs = planRunDir;
  const treeItems = plan.items.filter((i) => i.action === "remove_tree");
  const branchItems = plan.items.filter((i) => i.action === "delete_branch");
  const huskItems = plan.items.filter((i) => i.action === "rmdir_husk");
  // 第 163 批：谱系克隆面（旧计划没有这个键 = 不处置；形状不合的计划项逐条跳过）。
  const lineageItems = Array.isArray(plan.lineageClones)
    ? plan.lineageClones.filter((i) => i && typeof i === "object")
    : [];
  const lineageReclaimItems = lineageItems.filter((i) => i.action === "reclaim");
  const lineageKeepItems = lineageItems.filter((i) => i.action !== "reclaim");
  // 谱系克隆的目标路径只由计划里的 runDir + 克隆名推导（名字过形状门），不取计划里的路径字段。
  const lineageTargetOf = (i) => (isConsultLineageCloneName(i.cloneName)
    ? join(planRunDir, ".consult-lineage", "clones", i.cloneName)
    : null);
  // 第 204 批（TD-310）：lead_workspace 只读复用克隆面（旧计划没有这个键 = 不处置）。
  const leadWorkspaceItems = Array.isArray(plan.leadWorkspaceClones)
    ? plan.leadWorkspaceClones.filter((i) => i && typeof i === "object")
    : [];
  const leadWorkspaceReclaimItems = leadWorkspaceItems.filter((i) => i.action === "reclaim");
  const leadWorkspaceKeepItems = leadWorkspaceItems.filter((i) => i.action !== "reclaim");
  const leadWorkspaceTargetOf = (i) => (isLeadWorkspaceCloneName(i.cloneName)
    ? join(leadWorkspaceCloneRootPath(planRunDir), i.cloneName)
    : null);
  // 第 256 批：独立复用槽文件面（旧计划没有这个键 = 不处置）。槽文件在计划里的 runDir 下，
  // 只按条目里的槽键拼路径——不取计划里的路径字段。
  const standaloneSlotItems = Array.isArray(plan.standaloneSlots)
    ? plan.standaloneSlots.filter((i) => i && typeof i === "object")
    : [];
  const standaloneSlotReclaimItems = standaloneSlotItems.filter((i) => i.action === "reclaim");
  const standaloneSlotKeepItems = standaloneSlotItems.filter((i) => i.action !== "reclaim");
  const targets = [
    ...treeItems.map((i) => i.treePath),
    ...huskItems.map((i) => i.treePath),
    ...lineageReclaimItems.map(lineageTargetOf).filter((p) => p !== null),
    ...leadWorkspaceReclaimItems.map(leadWorkspaceTargetOf).filter((p) => p !== null),
  ];

  const stamp = new Date(now());
  const pad = (n) => String(n).padStart(2, "0");
  const month = `${stamp.getFullYear()}-${pad(stamp.getMonth() + 1)}`;
  const repoName = basename(sourceRepo).replace(/[^A-Za-z0-9._-]/g, "_") || "repo";
  const moment = `${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
  const preserveBase = join(dirname(runDirAbs.replace(/[\\/]+$/, "")), "runs-archive", month, `worktree-reclaim-${repoName}-${moment}`);
  // 越界拒绝（零写盘，先于任何 mkdir；保全目录越界先于 runDir 越界判定）。
  const preserveInsideTarget = (cand) => targets.some((t) => samePath(cand, t) || isBelow(cand, t));
  const firstFree = (() => {
    for (let attempt = 1; attempt <= 99; attempt += 1) {
      const cand = attempt === 1 ? preserveBase : `${preserveBase}-${attempt}`;
      if (!existsSync(cand)) return cand;
    }
    return null;
  })();
  if (!firstFree) throw new Error(`worktree reclaim: 保全目录命名空间耗尽（${preserveBase}）`);
  if (preserveInsideTarget(firstFree)) return { refused: "preserve_dir_inside_target" };
  // targets 是 `git worktree list` 的写法（展开过链接），runDir 是原写法：两种写法都查。
  let runDirReal = runDirAbs;
  try { runDirReal = realpathSync(runDirAbs); } catch { /* 还不在盘上：只有原写法可查 */ }
  if (targets.some((t) => isBelow(runDirAbs, t) || isBelow(runDirReal, t))) return { refused: "run_dir_inside_target" };
  // 保全目录的落点（第 150 批 TD-374 e）：词法上不在目标里还不够——归档祖先是链接时，递归
  // mkdir 与文件创建会沿着它走到别处（实测归档根预先是 junction，补丁与副本物理上落进了
  // 另一个目录）。受信锚 = run-dir 所在目录真实路径下的 runs-archive；零写盘拒绝。
  const targetReals = [...treeItems, ...huskItems].map((i) => i.treeRealPath ?? resolve(String(i.treePath ?? "")));
  const landing = checkPreserveLanding(dirname(runDirAbs.replace(/[\\/]+$/, "")), month, targetReals);
  if (landing.refused) return { refused: landing.refused, ...(landing.detail ? { detail: landing.detail } : {}) };
  const trustedArchiveRoot = landing.trustedRoot;
  // 保全目录名只精确到秒：同一秒内的两次 apply 不得互相覆盖记录。首次写盘时
  // 原子 mkdir 抢位；同秒竞争者已抢到位就换名（-2、-3…）并重跑越界检查。
  let preserveDir = null;
  const claimPreserveDir = () => {
    if (preserveDir) return preserveDir;
    for (let attempt = 1; attempt <= 99; attempt += 1) {
      const cand = attempt === 1 ? preserveBase : `${preserveBase}-${attempt}`;
      if (existsSync(cand)) continue;
      if (preserveInsideTarget(cand)) throw new Error(`worktree reclaim: 保全目录越界（${cand}）`);
      try {
        mkdirSync(dirname(cand), { recursive: true });
        mkdirSync(cand);
        // 落点复核（TD-374 e）：刚建出来的保全目录，真实路径必须在受信归档根之下、不在任何
        // 待删的树里（上面的预检之后、mkdir 之前，祖先仍可能被换成链接）。
        const real = realpathSync(cand);
        if (!isBelow(fileNameKey(real), fileNameKey(trustedArchiveRoot))
          || targetReals.some((t) => samePath(real, t) || isBelow(real, t))) {
          try { rmdirSync(cand); } catch { /* 刚建的空目录，尽力清 */ }
          throw new Error(`worktree reclaim: 保全目录落点不在受信归档根下（${cand} → ${real}）`);
        }
        preserveDir = cand;
        return preserveDir;
      } catch (error) {
        if (error?.code === "EEXIST") continue;
        throw error;
      }
    }
    throw new Error(`worktree reclaim: 保全目录命名空间耗尽（${preserveBase}）`);
  };

  const countsBefore = currentCounts(sourceRepo);
  const results = [];

  // ── 分支预检：ref 已不等计划 tip（被推进或删掉）→ 逐条跳过 ref_moved，
  // 不进 bundle、不毒化整份计划（update-ref -d 的 CAS 是权威门，这里只是
  // 让 bundle 只装仍匹配的分支，使 list-heads 核对对得上计划 tip）。──
  const movedBranches = new Set();
  const bundleBranchItems = [];
  for (const item of branchItems) {
    let live = null;
    try {
      live = gitReadOnly(["rev-parse", `refs/heads/${item.branch}`], sourceRepo).trim();
    } catch { /* ref 已不存在 */ }
    if (!live || live.toLowerCase() !== item.branchTip.toLowerCase()) {
      movedBranches.add(item.branch);
      results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "ref_moved", branch: item.branch });
    } else {
      bundleBranchItems.push(item);
    }
  }

  // ── 保全：全部待删分支进一个 bundle（完整历史），verify + list-heads 双核 ──
  let bundleSha256 = null;
  let bundlePath = null;
  if (bundleBranchItems.length > 0) {
    try {
      bundlePath = join(claimPreserveDir(), "branches.bundle");
      gitText(["bundle", "create", bundlePath, ...bundleBranchItems.map((i) => `refs/heads/${i.branch}`)], sourceRepo);
    } catch {
      return { refused: "bundle_create_failed", countsBefore };
    }
    try {
      gitReadOnly(["bundle", "verify", bundlePath], sourceRepo);
    } catch {
      return { refused: "bundle_verify_failed", countsBefore };
    }
    let heads;
    try {
      heads = gitText(["--no-optional-locks", "bundle", "list-heads", bundlePath], sourceRepo);
    } catch {
      return { refused: "bundle_verify_failed", countsBefore };
    }
    const headMap = new Map();
    for (const line of heads.split(/\r?\n/)) {
      const m = line.match(/^([0-9a-f]{40})\s+(\S+)$/);
      if (m) headMap.set(m[2].replace(/^refs\/heads\//, ""), m[1]);
    }
    for (const i of bundleBranchItems) {
      const inBundle = headMap.get(i.branch);
      if (!inBundle || inBundle.toLowerCase() !== i.branchTip.toLowerCase()) {
        return { refused: "bundle_heads_mismatch", countsBefore, detail: i.branch };
      }
    }
    bundleSha256 = await sha256FileHex(bundlePath);
  }

  // ── 事实索引（apply 全程一份：普查级缓存——线系候选集 byRoot、当前成员
  // byDeclaredReal、全局毒化面。删每棵树前的复核不读它的内容，逐成员现读
  // 磁盘）。──
  const transcripts = await buildTranscriptFacts(runDirAbs);
  // 测试缝：索引建好之后、摘树之前——在缓存之后改变磁盘转录，证明删前复核
  // 读的是最新内容而非索引。生产为 null。
  if (typeof afterTranscriptIndex === "function") await afterTranscriptIndex(transcripts);

  // ── 摘树（嵌套深度降序：最深先）──
  // reclaimTreeReals 是"将被删除"的活集：子树被跳过或删除失败后必须从中拿掉，
  // 否则父树复核会把它当成"本来就要删"的后代而忽略，强删父树把仍在册的子树
  // 一起带走。
  const reclaimTreeReals = new Set(treeItems.map((i) => fileNameKey(i.treeRealPath ?? i.treePath)));
  // 目录缺失的在册登记（realpath 失败）：不是活的检出，不清（本命令不做仓库
  // 级 prune），累计上报让 CLI 以非零退出码提示操作者走通用清扫。
  const staleRegistrations = new Set();
  // phase 标注读取用途（"tree_recheck" 摘树前复核 / "branch_delete" 删分支
  // 前的检出判断）；worktreeListFn 是测试缝，生产用真实 git。
  const liveRegState = (phase) => {
    const out = { unreadable: false, entries: [], raws: [], reals: [], stale: [], records: [] };
    let entries;
    try {
      const text = typeof worktreeListFn === "function"
        ? worktreeListFn(phase)
        : gitReadOnly(["worktree", "list", "--porcelain"], sourceRepo);
      entries = parseWorktreePorcelain(text);
    } catch {
      out.unreadable = true;
      return out;
    }
    out.entries = entries;
    for (const w of entries) {
      const raw = resolve(w.path);
      out.raws.push(raw);
      let real = null;
      try {
        real = realpathSync(raw);
      } catch {
        out.stale.push(raw);
        staleRegistrations.add(raw);
      }
      out.records.push({ raw, real });
      if (real != null) out.reals.push(real);
    }
    return out;
  };
  // 嵌套项判定：目标真实路径的父目录不是主检出的 .wao-worktrees。这类条目
  // 必须带范围证明字段并逐项重证；旧形状计划里的嵌套回收项不存在（旧分类一
  // 律保留），字段缺席即不动。
  const mainRoot = join(plan.repo.mainWorktreePath, ".wao-worktrees");
  const nestedShape = (item) => {
    const real = typeof item.treeRealPath === "string" && item.treeRealPath
      ? item.treeRealPath
      : resolve(String(item.treePath ?? ""));
    return !samePath(dirname(real), mainRoot);
  };
  // 第 120 批续修（审查 C3）：一次执行一个派生读器；只为"依赖派生放行"的
  // 运行收集根并做一次批量字节预筛（不按条目重复全量扫描）。
  const supersession = createLineageSupersession({
    runDir: runDirAbs,
    ...(typeof supersessionEnumerateFn === "function" ? { enumerateFilesFn: supersessionEnumerateFn } : {}),
  });
  const supersessionRelied = new Set(
    plan.items.flatMap((item) => supersessionBasisRunIds(item)),
  );
  if (supersessionRelied.size > 0) {
    const basisRoots = new Set();
    for (const runId of supersessionRelied) {
      try {
        const declared = await supersession.rootOfRun(runId);
        if (declared.conflict !== true && typeof declared.rootRunId === "string") basisRoots.add(declared.rootRunId);
      } catch { /* 读不出：该条目重证时按 transcript_missing_now 跳过 */ }
    }
    if (basisRoots.size > 0) {
      try {
        await supersession.prepare([...basisRoots]);
      } catch { /* 预筛失败：各条目各自兜底为"不推导" */ }
    }
  }
  const ctx = {
    transcripts,
    runDirAbs,
    now,
    reclaimTreeReals,
    liveRegState,
    nestedShape,
    commonDir,
    supersession,
  };
  const orderedTrees = [...treeItems].sort((a, b) => b.treePath.split(sep).length - a.treePath.split(sep).length);
  const failedBranches = new Set();
  const dirtySnapshots = [];
  const dirtyBackups = []; // TD-374：已备份内容的树（逐棵的备份文件位置）
  const removedTrees = [];
  const sessionReleases = []; // 第 242a 批第 2 轮：回收期上游会话释放结果
  const missingTreePaths = new Map(); // runId → treePath（tree_missing 跳过的）
  let aborted = null;
  let recordsWriteFailed = false;
  let liveRegistrationUnreadable = false;
  let countsAfter = null;
  let executionCounts = {};
  // 分类计数沿用计划文件里的 byCategory（分类在计划时就已确定；按 runId 计，
  // 含没有独立条目的共享成员——apply 不得另算一套口径）。执行结果按条目单列
  //（executionCounts），两处标签各自写清数的是什么。
  const byCategory = plan.counts?.byCategory ?? {};
  try {
    for (const item of orderedTrees) {
      const check = await reverifyTreeBeforeRemoval(item, ctx);
      if (check.skip) {
        results.push({ runId: item.runId, action: "remove_tree", outcome: "skipped", reason: check.skip, ...(check.detail ? { detail: check.detail } : {}) });
        if (check.skip === "tree_missing") missingTreePaths.set(item.runId, item.treePath);
        if (item.branch && check.skip !== "tree_missing") failedBranches.add(item.branch);
        reclaimTreeReals.delete(fileNameKey(item.treeRealPath ?? item.treePath));
        continue;
      }
      // 第 150 批（TD-374 c）：脏状态以删前复核这一次算出的新鲜状态为准（与计划时不一致
      // 的树在复核里已跳过 content_changed），不是计划里的旧值。
      const d = check.dirty ?? item.dirty;
      if (d && (d.staged || d.unstaged || d.untracked || d.ignored)) {
        // 记录是销毁的审计面：下面任何一步存不下，这棵树都不删（记为跳过、分支不
        // 删），失败不能吞。三个跳过原因：dirty_snapshot_failed（状态清单写失败）、
        // dirty_backup_failed（内容备份写失败）、dirty_backup_too_large（备份字节超上限）。
        const skipDirtyTree = (reason, detail) => {
          results.push({
            runId: item.runId, action: "remove_tree", outcome: "skipped", reason,
            ...(detail ? { detail } : {}), branch: item.branch ?? null,
          });
          if (item.branch) failedBranches.add(item.branch);
          reclaimTreeReals.delete(fileNameKey(item.treeRealPath ?? item.treePath));
        };
        const runKey = item.runId.replace(/[^A-Za-z0-9._-]/g, "_");
        // 脏树快照（SOP 要求）：记丢了哪些路径，不是内容；内容见下面的备份。
        let dirtyDir = null;
        try {
          const claimed = claimPreserveDir();
          // 测试缝：快照写盘前一刻（保全目录已抢占后）——用于注入快照失败，证明
          // 快照失败会让这棵树跳过而不是继续删除。生产为 null。
          if (typeof beforeTreeSnapshot === "function") await beforeTreeSnapshot(item, claimed);
          dirtyDir = join(claimed, "dirty");
          mkdirSync(dirtyDir, { recursive: true });
          // dirty/ 必须是我们自己的真目录（不是被预先占成的链接）：备份文件都写在它下面。
          const dirtySt = lstatSync(dirtyDir);
          if (dirtySt.isSymbolicLink() || !dirtySt.isDirectory()) throw new Error("dirty/ 不是真目录");
          if (isAbnormalBackupSegment(runKey)) throw new Error("runId 清洗后是异常路径段");
          const raw = execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], {
            cwd: item.treePath,
            env: gitChildEnv(),
            windowsHide: true,
            maxBuffer: 64 * 1024 * 1024,
          });
          const snapPath = join(dirtyDir, `${runKey}.status.txt`);
          writeFileSync(snapPath, raw, { flag: "wx" }); // 独占创建：同名已在就失败留树，不覆盖
          dirtySnapshots.push(snapPath);
        } catch {
          skipDirtyTree("dirty_snapshot_failed");
          continue;
        }
        // TD-374 内容备份：有受控改动（staged/unstaged）或未忽略新文件（untracked）的树
        // 才备份；只有被忽略文件的树只存上面的状态快照，照旧直接删。
        if (d.staged || d.unstaged || d.untracked) {
          let backup;
          try {
            backup = backupDirtyTree(item.treePath, dirtyDir, runKey, dirtyBackupMaxBytes, d, backupGitExec);
          } catch (error) {
            skipDirtyTree("dirty_backup_failed", error?.code ? String(error.code) : undefined);
            continue;
          }
          if (backup.tooLarge) {
            skipDirtyTree("dirty_backup_too_large", `limit ${dirtyBackupMaxBytes} bytes`);
            continue;
          }
          const { tooLarge, ...saved } = backup;
          dirtyBackups.push({ runId: item.runId, ...saved });
        }
      }
      // TD-493 摘链接门：放在全部只读门与脏树快照/内容备份都成功之后、紧临
      // removeWorktree 之前（脏备份跳过或备份失败时链接原样留在树上）。此刻现扫全树
      // 并逐条复核安全条件（绝不盲信计划里的 inTreeIgnoredLinks 清单）。任一不安全
      // 链接、摘除失败或摘后仍有链接危险 → skipped/tree_contains_junction，不删树、
      // 不删分支；半摘失败不重建链接，在 detail 如实记录已摘除的相对路径列表。
      if ((check.safeInTreeIgnoredLinks?.length ?? 0) > 0) {
        const freshLinks = classifyReclaimTreeLinks(item.treePath, {
          treeReal: item.treeRealPath ?? null, skip: check.nestedExcluded ?? [],
        });
        const unlinked = [];
        let linkFailure = freshLinks.unsafeHazard
          ? `${freshLinks.unsafeHazard.path}（${freshLinks.unsafeHazard.why}）`
          : null;
        if (!linkFailure) {
          for (const rel of freshLinks.safeInTreeIgnoredLinks) {
            try {
              unlinkDirectoryLinkOnly(join(item.treePath, rel));
              unlinked.push(rel);
            } catch (error) {
              linkFailure = `${rel}（unlink_failed:${error?.code ?? "error"}）`;
              break;
            }
          }
        }
        if (!linkFailure) {
          const remaining = findTreeLinkHazard(item.treePath, { skip: check.nestedExcluded ?? [] });
          if (remaining) linkFailure = `${remaining.path}（${remaining.why}）`;
        }
        if (linkFailure) {
          const withUnlinked = unlinked.length > 0 ? `${linkFailure}；已摘：${unlinked.join("、")}` : linkFailure;
          results.push({
            runId: item.runId, action: "remove_tree", outcome: "skipped",
            reason: TREE_CONTAINS_JUNCTION, detail: withUnlinked,
          });
          if (item.branch) failedBranches.add(item.branch);
          reclaimTreeReals.delete(fileNameKey(item.treeRealPath ?? item.treePath));
          continue;
        }
      }
      try {
        // 测试缝：摘树的替身（注入"删除失败但目录仍在"，代替独占文件锁）。生产为 null。
        // 第 150 批修正一：生产路径走 isolation.removeWorktree（rmSync，不跟进 junction），不再
        // 直接调 `git worktree remove --force`——Windows 上它会跟进树里的 junction，把目标目录
        // （树外）里的文件一并删掉。归属、上锁、树根是链接的检查都在 removeWorktree 里；
        // 它什么都没删时目录仍在，下面照旧按 failed_still_present 记。
        if (typeof removeTreeExec === "function") await removeTreeExec(item);
        else await removeWorktree(item.treePath);
      } catch { /* 删后复检裁决 */ }
      if (existsSync(item.treePath)) {
        results.push({ runId: item.runId, action: "remove_tree", outcome: "failed_still_present", branch: item.branch ?? null });
        if (item.branch) failedBranches.add(item.branch);
        reclaimTreeReals.delete(fileNameKey(item.treeRealPath ?? item.treePath));
      } else {
        results.push({ runId: item.runId, action: "remove_tree", outcome: "removed", branch: item.branch ?? null });
        removedTrees.push(item);
      }
    }

    // ── 摘树后的登记收尾：只删本次摘掉的树自己的管理条目（removeWorktree 内部已定向清过一
    // 次，这里是幂等核对，也覆盖 removeTreeExec 替身的形态）。不做
    // 仓库级 prune——与别的会话正在进行的 `git worktree add` 存在关不掉的竞
    // 争（isolation.WORKTREE_PRUNE_EXPIRE 的 SSOT 注释），其他 stale 登记留给
    // serve 维护 / runs verify-commit 的通用清扫。──
    for (const item of removedTrees) {
      try {
        removeWorktreeAdminEntry(commonDir, item.treePath);
      } catch { /* 定向清理失败不阻塞：登记残留由通用清扫收 */ }
    }

    // ── 删分支（显式名单；CAS 删除 + 检出门 + bundle 已核）──
    const regState = liveRegState("branch_delete");
    if (regState.unreadable) {
      // 检出面读不出时无法证明"没有 worktree 还检出它"，而 update-ref -d 的
      // 比较删除不提供检出保护——本阶段全部分支跳过（预检已记 ref_moved 的
      // 除外），如实记录，CLI 以非零退出码结束。
      liveRegistrationUnreadable = true;
      for (const item of branchItems) {
        if (movedBranches.has(item.branch)) continue; // 预检已记 skipped/ref_moved
        results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "live_registration_unreadable", branch: item.branch });
      }
    } else {
      const checkedOutBranches = new Set(
        regState.entries.map((w) => (w.branch ?? "").replace(/^refs\/heads\//, "")).filter(Boolean),
      );
      for (const item of branchItems) {
        if (movedBranches.has(item.branch)) continue; // 预检已记 skipped/ref_moved
        if (failedBranches.has(item.branch)) {
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "tree_not_removed", branch: item.branch });
          continue;
        }
        // 树目录在批准后被人删了、登记还在（目录缺失的在册登记）：无法证明没有
        // 活检出在用它，分支保守跳过；登记本命令不清，走通用清扫后下一轮计划
        // 再回收该分支。
        const missingPath = missingTreePaths.get(item.runId);
        if (missingPath && regState.raws.some((raw) => samePath(raw, missingPath))) {
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "registration_stale", branch: item.branch });
          continue;
        }
        if (checkedOutBranches.has(item.branch)) {
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "checked_out", branch: item.branch });
          continue;
        }
        // 第 120 批续修（审查 C1）：只有计划条目写明"靠派生放行"的运行才重证；
        // 其余分支（含无转录的已并入/被点名分支）恢复 b120 之前的逻辑。
        const basisRunIds = supersessionBasisRunIds(item);
        const basis = basisRunIds.length > 0
          ? await reverifySupersessionBasis(basisRunIds, ctx)
          : await reverifyMemberGate([item.runId], ctx);
        if (basis.skip) {
          results.push({
            runId: item.runId, action: "delete_branch", outcome: "skipped",
            reason: basis.skip, detail: basis.detail, branch: item.branch,
          });
          continue;
        }
        // sol 会审 3 + sol 复核 1：每个要删的 ref 在 CAS 删除前都现跑一次"仍在
        // 活动"复核——不按"计划里有没有摘树条目"跳过：摘树复核可能在活动判断
        // 之前就提前返回（tree_missing 等——例如 runs verify-commit 在独立
        // detached 树里核验、原树与登记已被正常移除的形态），同一 run 的分支不
        // 能继承一份没跑完的复核。即使摘树复核刚跑过且放行，重跑也只是一次
        // stat 扫描（增量刷新复用未变文件的索引事实）。计划批准后 Lead 可能刚
        // 落盘一次被拒的重新打包（run.delivery_repackage_rejected）、验证仍未
        // 收口或核验还在跑（run.lead_commit_check_started 在窗口内）。与树路径
        // 同一实现（refreshedGateView + stillActiveFromDisk），不另写一份；放在
        // 成员门之后，两门都在 CAS 删除之前。唯一豁口：无转录分支是既定合法形
        // 态（计划期三处皆无、已并入/点名豁免的可删）——计划期就没有转录的，
        // "此刻也没有"不另拦，交成员门；计划期有而现在没有 → 保守跳过。
        const view = await refreshedGateView(ctx);
        if (view.skip) {
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: view.skip, ...(view.detail ? { detail: view.detail } : {}), branch: item.branch });
          continue;
        }
        const a = await stillActiveFromDisk(item.runId, view.filesByRun, view.factsView, ctx.runDirAbs, ctx.now);
        if (a.active) {
          const skip = a.skipReason ?? "running_now";
          const detail = a.skipReason ? item.runId : `${item.runId}:${a.detail}`;
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: skip, detail, branch: item.branch });
          continue;
        }
        if (a.undetermined
          && !(a.detail === "transcript_missing_now" && (item.facts?.transcriptLocations ?? []).length === 0)) {
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "undeterminable_now", detail: `${item.runId}:${a.detail}`, branch: item.branch });
          continue;
        }
        // 测试缝：预检与检出判断都已过后、CAS 删除前一刻的钩子（证明 update-ref -d
        // 的比较删除门自身起作用，而非只靠预检拦截）。生产为 null。
        if (typeof beforeBranchDelete === "function") await beforeBranchDelete(item);
        try {
          gitText(["update-ref", "-d", `refs/heads/${item.branch}`, item.branchTip], sourceRepo);
        } catch {
          results.push({ runId: item.runId, action: "delete_branch", outcome: "skipped", reason: "ref_moved", branch: item.branch });
          continue;
        }
        // update-ref -d 不清 branch.<名> 配置节；WAO 建的分支不设上游，一般没有
        // 这一节，有的话一并清掉（remove-section 在节缺席时报错——吞掉）。
        try {
          gitText(["config", "--local", "--remove-section", `branch.${item.branch}`], sourceRepo);
        } catch { /* 节缺席或清理失败：不影响删除结果 */ }
        results.push({ runId: item.runId, action: "delete_branch", outcome: "deleted", branch: item.branch });
      }
    }

    // ── 第 242a 批第 2 轮（TD-422）：回收期释放上游会话 ──
    // 收下时不再当场删会话（续接需要它），统一挪到这里：只对本次**真正回收成功**的
    // 运行（树删了或分支删了）释放；能力门 / 事件合同在 releaseUpstreamSessionForRun。
    // best-effort：单个失败只如实记进 sessionReleases，绝不逆转已完成的删除。
    const reclaimedRunIds = [...new Set(results
      .filter((r) => (r.action === "remove_tree" && r.outcome === "removed")
        || (r.action === "delete_branch" && r.outcome === "deleted"))
      .map((r) => r.runId))];
    // 第 242a 批第 3 轮（opus 可选 4）：同一上游会话在同一轮只释放一次——续接的线系
    // 成员往往共用同一个 provider 会话 id；按会话 id 去重，避免对同一条会话打两次删除。
    const releasedSessionIds = new Set();
    for (const runId of reclaimedRunIds) {
      const record = (outcome, reason = null) => sessionReleases.push({
        runId, outcome, ...(reason ? { reason } : {}),
      });
      try {
        const entry = transcripts.byRun.get(runId);
        const files = Array.isArray(entry?.files) ? entry.files : [];
        if (files.length === 0) {
          record("skipped", "transcript_missing");
          continue;
        }
        if (files.length > 1) {
          record("skipped", "twin_transcripts");
          continue;
        }
        const transcriptPath = files[0].path;
        const events = await readTranscript(transcriptPath);
        // 已经释放过（良性结果）就不再打一次上游：分支/树的重试不应重复删会话。
        if (events.some((e) => e && e.runId === runId
          && (e.type === "run.upstream_session_deleted" || e.type === "run.upstream_session_already_gone"))) {
          record("skipped", "already_released");
          continue;
        }
        const sessionId = sessionIdFromEvents(events);
        if (typeof sessionId === "string" && sessionId.length > 0) {
          if (releasedSessionIds.has(sessionId)) {
            record("skipped", "duplicate_session");
            continue;
          }
          releasedSessionIds.add(sessionId);
        }
        const agentId = extractCanonicalAgentId(events, runId);
        if (typeof sessionReleaseForRunFn === "function") {
          // 测试缝：返回 outcome 字符串（deleted / already_gone / skipped_busy / failed）。
          record(await sessionReleaseForRunFn({ runId, agentId, events, transcriptPath }));
          continue;
        }
        if (registryAttempt === undefined || registryAttempt === null) {
          record("skipped", "registry_not_configured");
          continue;
        }
        const transcript = typeof transcriptFactoryFn === "function"
          ? await transcriptFactoryFn(transcriptPath, { runId, agentId, initialSeq: findLastEventSeq(events) })
          : new JsonlTranscript(transcriptPath, { runId, agentId, initialSeq: findLastEventSeq(events) });
        const released = await releaseUpstreamSessionForRun({
          runId,
          agentId,
          events,
          transcript,
          // 读失败时 registry 为 null：释放函数按"读不出"零事件返回（同一分支）。
          registry: registryAttempt.registry ?? null,
          ...(backendForFn ? { backendForFn } : {}),
        });
        record(released.released ? released.outcome : "no_release", released.released ? null : "capability_or_session_absent");
      } catch {
        record("failed");
      }
    }
    // ── 删空壳目录（非递归 rmdir；非空即拒）。嵌套空壳同样先重证范围。──
    for (const item of huskItems) {
      if (nestedShape(item)) {
        let scopeSkip = null;
        const reg = liveRegState("tree_recheck");
        if (reg.unreadable) {
          scopeSkip = { reason: "undeterminable_now", detail: "live_registration_unreadable" };
        } else {
          const scope = reverifyNestedScope(item, ctx, reg);
          if (scope.skip) scopeSkip = { reason: scope.skip, ...(scope.detail ? { detail: scope.detail } : {}) };
        }
        if (scopeSkip) {
          results.push({ runId: item.runId, action: "rmdir_husk", outcome: "skipped", ...scopeSkip });
          continue;
        }
      }
      // 第 120 批续修（审查 C2）：空壳路径同样按磁盘现状重证（只对靠派生
      // 放行的条目；证不出就跳过并记原因）。
      const basisRunIds = supersessionBasisRunIds(item);
      const huskBasis = basisRunIds.length > 0
        ? await reverifySupersessionBasis(basisRunIds, ctx)
        : await reverifyMemberGate([item.runId], ctx);
      if (huskBasis.skip) {
        results.push({
          runId: item.runId, action: "rmdir_husk", outcome: "skipped",
          reason: huskBasis.skip, detail: huskBasis.detail,
        });
        continue;
      }
      // 目录已不在时不问占用：照旧由 rmdir 报原因。
      const hold = existsSync(item.treePath)
        ? await reclaimOccupancyHold(runDirAbs, item.runId, item.treePath)
        : null;
      if (hold) {
        results.push({ runId: item.runId, action: "rmdir_husk", outcome: "skipped", ...hold });
        continue;
      }
      try {
        rmdirSync(item.treePath);
        results.push({ runId: item.runId, action: "rmdir_husk", outcome: "removed" });
      } catch (error) {
        results.push({ runId: item.runId, action: "rmdir_husk", outcome: "skipped", reason: "husk_not_empty_now", detail: error?.code ?? null });
      }
    }

    // ── 第 163 批：会审谱系克隆（先在同一把槽锁下重新核对最后使用时间/认领
    // 状态/归属，把槽标为退役，再删目录；删除失败保持 retired，下次计划重试）。──
    // 克隆里有未保存内容（已跟踪改动 / 未跟踪文件）时，删之前先按 TD-374 的做法备份进本次
    // 记录的 dirty/（同一个 backupDirtyTree、同一个保全目录）；备份不成这棵克隆就不删。
    // 克隆 HEAD 已不是槽里记的上次检出 SHA（有人在克隆里提交过）：工作区干净也算"被动过"，
    // 先把"记录 SHA 之后的提交"存成 <key>.bundle（同一个 dirty/ 目录），再走同一条备份。
    const lineageBackup = async ({ clonePath, dirty, recordedHead = null }) => {
      const key = basename(clonePath).replace(/[^A-Za-z0-9._-]/g, "_");
      let dirtyDir;
      try {
        dirtyDir = join(claimPreserveDir(), "dirty");
        mkdirSync(dirtyDir, { recursive: true });
        const dirtySt = lstatSync(dirtyDir);
        if (dirtySt.isSymbolicLink() || !dirtySt.isDirectory()) throw new Error("dirty/ 不是真目录");
        if (isAbnormalBackupSegment(key)) throw new Error("克隆名清洗后是异常路径段");
        const raw = execFileSync("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], {
          cwd: clonePath, env: gitChildEnv(), windowsHide: true, maxBuffer: 64 * 1024 * 1024,
        });
        const snapPath = join(dirtyDir, `${key}.status.txt`);
        writeFileSync(snapPath, raw, { flag: "wx" });
        dirtySnapshots.push(snapPath);
      } catch {
        return { skip: "dirty_snapshot_failed" };
      }
      if (dirty?.headDrift === true && typeof recordedHead === "string") {
        // 记录 SHA 之后新增的提交（提交后又 revert 的也算：内容与记录一致，判脏备份是空的，提交会随
        // 目录一起丢）整个存成 bundle，并立刻 verify；任何一步失败就保留克隆。HEAD 落在记录 SHA
        // 之前或相同（没有新增提交）就没有东西要存。
        const gitIn = (args) => execFileSync("git", args, {
          cwd: clonePath, env: gitChildEnv(), windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
        });
        try {
          if (Number(gitIn(["rev-list", "--count", `${recordedHead}..HEAD`]).toString().trim()) > 0) {
            const bundlePath = join(dirtyDir, `${key}.bundle`);
            if (existsSync(bundlePath)) return { skip: "dirty_backup_failed", detail: "bundle_exists" };
            gitIn(["bundle", "create", bundlePath, `${recordedHead}..HEAD`]);
            dirtySnapshots.push(bundlePath);
            gitIn(["bundle", "verify", bundlePath]);
            if (statSync(bundlePath).size > dirtyBackupMaxBytes) {
              rmSync(bundlePath, { force: true });
              return { skip: "dirty_backup_too_large", detail: `limit ${dirtyBackupMaxBytes} bytes` };
            }
          }
        } catch {
          return { skip: "dirty_backup_failed", detail: "head_bundle" };
        }
      }
      let backup;
      try {
        backup = backupDirtyTree(clonePath, dirtyDir, key, dirtyBackupMaxBytes, dirty, backupGitExec);
      } catch (error) {
        return { skip: "dirty_backup_failed", ...(error?.code ? { detail: String(error.code) } : {}) };
      }
      if (backup.tooLarge) return { skip: "dirty_backup_too_large", detail: `limit ${dirtyBackupMaxBytes} bytes` };
      const { tooLarge, ...saved } = backup;
      dirtyBackups.push({ runId: key, ...saved });
      return { ok: true };
    };
    for (const item of lineageReclaimItems) {
      const target = lineageTargetOf(item);
      const r = target === null
        ? { outcome: "skipped", reason: "bad_item" }
        : await applyConsultLineageReclaim({
          runDir: planRunDir, item, now, beforeDelete: lineageBackup, inspectCloneFn: inspectLineageClone,
        });
      results.push({
        runId: item.runId ?? null,
        action: "remove_lineage_clone",
        outcome: r.outcome === "deleted" ? "removed" : r.outcome,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.detail ? { detail: r.detail } : {}),
        clonePath: target,
      });
    }
    for (const item of lineageKeepItems) {
      results.push({
        runId: item.runId ?? null, action: "keep_lineage_clone", outcome: "kept",
        reason: item.reason ?? "kept", ...(item.clonePath ? { clonePath: item.clonePath } : {}),
      });
    }

    // ── 第 204 批（TD-310）：lead_workspace 只读复用克隆（在对应槽锁内重核占用/最后使用
    // > 24h/干净/无独有提交再删；当前代的 clone 记录不清——下一轮在原路径重建、照常续接）。──
    for (const item of leadWorkspaceReclaimItems) {
      const target = leadWorkspaceTargetOf(item);
      const r = target === null
        ? { outcome: "skipped", reason: "bad_item" }
        : await applyLeadWorkspaceCloneReclaim({ runDir: planRunDir, item, now });
      results.push({
        runId: item.runId ?? null,
        action: "remove_lead_workspace_clone",
        outcome: r.outcome === "deleted" ? "removed" : r.outcome,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.detail ? { detail: r.detail } : {}),
        cloneName: item.cloneName ?? null,
        clonePath: target,
      });
    }
    for (const item of leadWorkspaceKeepItems) {
      results.push({
        runId: item.runId ?? null, action: "keep_lead_workspace_clone", outcome: "kept",
        reason: item.reason ?? "kept", cloneName: item.cloneName ?? null,
        ...(item.clonePath ? { clonePath: item.clonePath } : {}),
      });
    }

    // ── 第 256 批：独立复用槽文件（在认领同一把槽锁内重读条目、核对认领没变、按磁盘现状
    // 重核同一组条件再删；共享槽没有独立标记，一律不碰）。──
    for (const item of standaloneSlotReclaimItems) {
      const r = await applyStandaloneSlotReclaim({ runDir: planRunDir, item, now });
      results.push({
        runId: item.runId ?? null,
        action: "remove_standalone_slot",
        outcome: r.outcome === "deleted" ? "removed" : r.outcome,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.detail ? { detail: r.detail } : {}),
        keyHash: typeof item.keyHash === "string" ? item.keyHash : null,
      });
    }
    for (const item of standaloneSlotKeepItems) {
      results.push({
        runId: item.runId ?? null, action: "keep_standalone_slot", outcome: "kept",
        reason: item.reason ?? "kept", keyHash: typeof item.keyHash === "string" ? item.keyHash : null,
      });
    }

    for (const item of plan.items) {
      if (item.action === "keep") results.push({ runId: item.runId, action: "keep", outcome: "kept", reason: item.reason });
    }

    countsAfter = currentCounts(sourceRepo);
  } catch (error) {
    aborted = error;
    try {
      countsAfter = currentCounts(sourceRepo);
    } catch { /* 计数失败保持 null，记录如实 */ }
  } finally {
    // 执行结果计数（按条目计：一个 runId 的 remove_tree 与 delete_branch 各计
    // 一次；与分类计数 byCategory——按 runId、沿用计划——口径不同，分别标注）。
    executionCounts = {};
    for (const r of results) {
      const key = `${r.action}:${r.outcome}`;
      executionCounts[key] = (executionCounts[key] ?? 0) + 1;
    }
    // ── 记录落保全目录（计划副本、计划 sha256、逐项结果、脏树快照、bundle
    // sha256）。无论成功、跳过还是中途异常都落盘（finally）——已删除的部分
    // 必须有审计面。写失败不逆转已执行的删除，但必须如实标记——CLI 据此以
    // 非零退出码结束且不打印"完成"。──
    try {
      const dir = claimPreserveDir();
      writeFileSync(join(dir, "plan.json"), planBytes);
      writeFileSync(join(dir, "plan-sha256.txt"), `${sha256Hex(planBytes)}\n`);
      if (bundleSha256) writeFileSync(join(dir, "bundle-sha256.txt"), `${bundleSha256}\n`);
      writeFileSync(join(dir, "results.json"), JSON.stringify({
        appliedAt: new Date(now()).toISOString(),
        countsBefore,
        countsAfter,
        byCategory,
        executionCounts,
        dirtySnapshots,
        dirtyBackups,
        sessionReleases,
        ...(staleRegistrations.size > 0 ? { staleRegistrations: [...staleRegistrations].sort() } : {}),
        ...(liveRegistrationUnreadable ? { liveRegistrationUnreadable: true } : {}),
        aborted: aborted ? { message: aborted.message } : null,
        results,
      }, null, 2) + "\n");
    } catch {
      recordsWriteFailed = true;
    }
  }

  return {
    countsBefore, countsAfter, preserveDir, bundlePath, bundleSha256, results,
    dirtyBackups, sessionReleases, byCategory, executionCounts, recordsWriteFailed,
    ...(liveRegistrationUnreadable ? { liveRegistrationUnreadable: true } : {}),
    ...(aborted ? { aborted: { message: aborted.message } } : {}),
    ...(staleRegistrations.size > 0 ? { staleRegistrations: [...staleRegistrations].sort() } : {}),
  };
}
