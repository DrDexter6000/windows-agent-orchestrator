// src/application/lineageClose.js
//
// TD-254（决定 0058，2026-10-11）：交付线系闭合出口——Lead 显式放弃一条线系，
// 按门释放其保留 worktree（分支永不删）；会话释放不在本出口（0058，由 sweep 覆盖）。会审
// consult_20261011085852683tcae2e（opus+sol）修正案全量落地：
//   - 成员枚举 = bound（e.runId===文件 runId，TD-128 族）的 run.session_reuse
//     {rootRunId} ∪ run.background_submitted {rootRunId}（续接 claim→转录窗口，
//     opus 漏形态①）∪ 根自身；孪生转录按 runId 去重、状态不一致拒绝；不可读
//     转录拒绝（不静默跳过——sol）。根转录缺席/不可解析 → root_missing 拒绝
//     （不往读不回来的地方写事实——opus Q3）。
//   - 并发封口：close 全程持按根 wx 文件锁；占用门 = 线系成员名下的复用/线系
//     槽条目 updatedAt 新鲜（RECENT_MS 内）→ lineage_busy 拒绝（覆盖 claim→转录
//     窗口；陈旧条目不堵）。continueRun 侧在变异相前读根转录闭态 → 拒绝
//     lineage_closed（闭集新拒因）。残余（check→claim 微窗）显式记录。
//   - tip 门（sol 漂移反例+opus 快照纪律）：成员集在 live git 读**之前**快照、
//     绝不按分支名反查扩充；live 分支 wao/<m> 必须 m∈快照；漂移判定与 worktree
//     reclaim 第 7 门同一份（isTreeHeadDrifted，TD-375）：树在 wao/<m> 上且 HEAD
//     等于这条分支此刻的 tip 才放，detached / 别的分支 / HEAD 不在 tip → head_drift
//     留树（原先要求 HEAD 等于交付提交或基点提交，分支被推进过的树会被误留）。
//     dirty 工作树不阻塞但记审计（放弃=丢弃未提交字节，强放弃合同显式化——sol）。
//   - closed≠released（两席）：已闭合重入 = 跳过写事实、**补偿重试释放**并返回
//     资源结果（W1b already_decided 的崩溃补偿缺口不复制）。
//   - 事实写根转录（Invariant 1 单一权威；0034 只禁重写冻结档不禁热转录追加）：
//     run.lineage_closed {rootRunId, reason(有界), reasonSha256}——理由正文进
//     持久事实（sol），路径不替代内容。
//   - 分支保留（与 0035 S5 原案"删树删分支"的偏离显式记录于 0058：缩小爆炸
//     半径；S5 由本出口的线系形态落地）。dry-run 默认，--apply 才动（opus）。

import { existsSync, lstatSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { listTranscriptsDeep } from "../projectBuckets.js";
import { readTranscript, TERMINAL_STATES } from "../transcript.js";
import { gitChildEnv } from "../delivery.js";
import { removeWorktree } from "../isolation.js";
import { acquireExclusiveLock, exclusiveLockName } from "../exclusiveLock.js";
import { listArchiveTranscriptFiles } from "./serveMaintenance.js";

const LOCK_TIMEOUT_MS = 30_000;
const SLOT_RECENT_MS = 300_000; // claim→转录窗口的占用门新鲜阈
const REASON_BOUND = 500;
// 命名管道独占锁的用途前缀（锁名 = 用途 + 运行目录真实路径 + 线系根 runId）。
const LINEAGE_ROOT_LOCK_PURPOSE = "lineage-close-root";

async function readEventsSafe(path, readTranscriptFn = readTranscript) {
  try { return { ok: true, events: await readTranscriptFn(path) }; } catch (error) { return { ok: false, error }; }
}

const LINEAGE_CANDIDATE_CONCURRENCY = 12; // 字节预筛的有界并发（第 120 批审查 B2：8–16）

/** 有界并发 map（结果无关）。 */
async function forEachLimit(items, limit, fn) {
  let index = 0;
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (index < items.length) await fn(items[index++]);
  }));
}

/**
 * 线系成员候选的字节预筛（第 120 批做法，第 270b 批收成一处供派生器与 close 共用）：文件名就是根、
 * 原文含根 runId 字节、或原文读不出的文件保留，其余不可能是该根的成员。只读字节、不解析；桶按输入
 * 顺序给出。statFn 给了就顺带把每份文件的 {size, mtimeMs} 记进 fileStats（读模型刷新用）。
 *
 * @returns {Promise<Map<string, Array<{name:string,path:string}>>>}
 */
export async function prefilterLineageCandidates(files, roots, {
  readBytesFn = readFile,
  statFn = null,
  fileStats = null,
  concurrency = LINEAGE_CANDIDATE_CONCURRENCY,
} = {}) {
  const rootIds = [...new Set(roots)];
  const needles = new Map(rootIds.map((root) => [root, Buffer.from(root, "utf8")]));
  const kept = new Map(rootIds.map((root) => [root, new Set()]));
  await forEachLimit(files, concurrency, async (file) => {
    if (statFn !== null) {
      try {
        const st = await statFn(file.path);
        fileStats.set(file.path, { size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        fileStats.set(file.path, null);
      }
    }
    let bytes = null;
    try {
      bytes = await readBytesFn(file.path);
    } catch {
      // 读不出：保留，交给后面的解析失败照旧拒绝
    }
    const fileRunId = file.name.slice(0, -".jsonl".length);
    for (const root of rootIds) {
      if (fileRunId === root || bytes === null || bytes.includes(needles.get(root))) kept.get(root).add(file.path);
    }
  });
  return new Map(rootIds.map((root) => [root, files.filter((file) => kept.get(root).has(file.path))]));
}

function lastState(events, fileRunId) {
  let state = null;
  for (const e of events) {
    if (e && e.type === "run.state_change" && e.runId === fileRunId && typeof e.to === "string") state = e.to;
  }
  return state;
}

/** 线系根解析：bound session_reuse / background_submitted 的 rootRunId。 */
export function lineageRootFromEvents(events, fileRunId) {
  for (const e of events) {
    if (!e || e.runId !== fileRunId) continue;
    const srRoot = e.type === "run.session_reuse" && typeof e.rootRunId === "string" ? e.rootRunId : null;
    const bsRoot = e.type === "run.background_submitted" && typeof e.rootRunId === "string" ? e.rootRunId : null;
    if (srRoot || bsRoot) return srRoot ?? bsRoot;
  }
  return null;
}

/**
 * 枚举线系成员（bound 读）。孪生转录状态不一致 → refuse。
 * @param {string} rootRunId
 * @param {Array<{name:string,path:string}>} files 候选文件集（调用方可传全量或
 *   预筛后的子集——成员判据只依赖每个文件自身的事件，子集结果与全量一致）
 * @param {Function} [readEventsFn] 读单个转录（测试/共享缓存缝；缺省 readEventsSafe）
 * @returns {{members:Array<{runId,state,worktreePath,deliveryCommit,baseCommit,sessionId,backend}>, refuse?:string}}
 */
export async function enumerateLineageMembers(rootRunId, files, readEventsFn = readEventsSafe) {
  const byRun = new Map();
  for (const f of files) {
    const fileRunId = f.name.replace(/\.jsonl$/, "");
    const r = await readEventsFn(f.path);
    if (!r.ok) return { members: [], refuse: `transcript_unreadable:${fileRunId}` };
    let inLineage = fileRunId === rootRunId;
    if (!inLineage) {
      for (const e of r.events) {
        if (!e || e.runId !== fileRunId) continue;
        if ((e.type === "run.session_reuse" || e.type === "run.background_submitted")
          && e.rootRunId === rootRunId) { inLineage = true; break; }
      }
    }
    if (!inLineage) continue;
    const state = lastState(r.events, fileRunId);
    const prev = byRun.get(fileRunId);
    if (prev && prev.state !== state) return { members: [], refuse: `twin_state_mismatch:${fileRunId}` };
    if (prev) continue;
    const started = r.events.find((e) => e && e.type === "run.started" && e.runId === fileRunId);
    const claim = r.events.find((e) => e && e.type === "session.created" && e.runId === fileRunId);
    // dogfood 修正：deliveryCommit 在 delivery 族事件里是**嵌套**载荷
    // （e.delivery.deliveryCommit——顶层字段缺席），两处都读，嵌套优先。
    let deliveryCommit = null;
    for (const e of r.events) {
      if (!e || e.runId !== fileRunId) continue;
      if (e.type !== "run.delivery_created" && e.type !== "run.delivery_accepted") continue;
      const nested = e.delivery && typeof e.delivery.deliveryCommit === "string" ? e.delivery.deliveryCommit : null;
      if (nested) deliveryCommit = nested;
      else if (typeof e.deliveryCommit === "string") deliveryCommit = e.deliveryCommit;
    }
    byRun.set(fileRunId, {
      runId: fileRunId,
      state,
      worktreePath: typeof started?.worktreePath === "string" ? started.worktreePath : null,
      baseCommit: typeof started?.delivery?.baseCommit === "string" ? started.delivery.baseCommit : null,
      deliveryCommit,
      sessionId: typeof claim?.backendSessionId === "string" ? claim.backendSessionId : null,
      serveUrl: typeof claim?.serveUrl === "string" ? claim.serveUrl : null,
      backend: typeof started?.backend === "string" ? started.backend : null,
      agentId: typeof r.events[0]?.agentId === "string" ? r.events[0].agentId : null,
    });
  }
  return { members: [...byRun.values()] };
}

/**
 * 线系根锁的锁名：运行目录真实路径 + 线系根 runId（close 侧同一把）。
 * @param {string} runDir
 * @param {string} rootRunId
 * @returns {string} 命名管道锁名
 */
export function lineageRootLockName(runDir, rootRunId) {
  return exclusiveLockName(LINEAGE_ROOT_LOCK_PURPOSE, runDir, `root=${rootRunId}`);
}

/**
 * 线系封口全程持按根的跨进程独占锁（命名管道，TD-398；进程退出即释放，不按时间接管）。
 * 等不到锁按既有文案报错（调用方照旧零事实写入）；锁名算不出来（运行目录读不出真实路径）
 * 同样直接抛错。
 */
export async function withLineageRootLock(runDir, rootRunId, fn) {
  let release;
  try {
    release = await acquireExclusiveLock(lineageRootLockName(runDir, rootRunId), {
      timeoutMs: LOCK_TIMEOUT_MS,
    });
  } catch (error) {
    if (error?.code === "EXCLUSIVE_LOCK_TIMEOUT") {
      throw new Error(`lineageClose: root lock timeout (${rootRunId})`, { cause: error });
    }
    throw error;
  }
  try { return await fn(); } finally { await release(); }
}

/** 线系闭态检查（continueRun 复用）：根转录 bound run.lineage_closed 在场即 true。 */
export function lineageClosedIn(events, fileRunId) {
  return events.some((e) => e && e.type === "run.lineage_closed" && e.runId === fileRunId);
}

/**
 * 头指针漂移判定（TD-375）：lineage-close 的释放门与 worktree reclaim 的第 7 门共用
 * 的唯一实现，两处不得各写一套。没漂移 = 树附着在这个运行自己的分支 wao/<runId>
 * 上，并且树 HEAD 等于这条分支此刻的 tip。
 *
 * 为什么这样就不丢提交：树 HEAD 可达的每个提交都被分支 wao/<runId> 引用着；
 * reclaim 删分支之前先把分支打进 bundle，lineage-close 从不删分支，所以删树不会让
 * 任何提交失去引用。detached HEAD、换到别的分支、或 HEAD 不在分支 tip 上（树上有
 * 分支没有的提交）时，这些提交可能没有任何分支引用，删树即丢——一律判漂移、留树。
 * tip 读不出（branchTip 为空）同样判漂移：证明不了就不放。
 *
 * 只管提交，不管未提交的字节：lineage-close 是 Lead 显式放弃一条线系，按决定 0058
 * 丢弃未提交字节并留审计；reclaim 删脏树之前另有内容备份（TD-374）。
 *
 * 同一条规则在 src/isolation.js 的 terminalWorktreeVerdict（终态自动回收，"提交都在分支
 * 上"一段）里还有一份：core 层不能反向引用 application 层，所以各写一份。
 * test/run-lifecycle/terminalWorktreeRelease.test.js 的同表测试用同一组
 * (树的分支, HEAD, tip) 喂两个函数、要求结论一致——任何一边单独改规则，那里红。
 * （历史）旧验收期释放工厂（upstreamSessionRelease，第 242a 批第 2 轮起不再由验收接线）
 * 的门槛不在此列：它要求 HEAD 等于本次验收的交付提交，是"归属证明"，比这里更严，刻意不改。
 *
 * @param {object} p
 * @param {string} p.runId 这棵树对应的运行（分支应是 wao/<runId>）
 * @param {string} p.treeBranch 树的 `rev-parse --abbrev-ref HEAD`（detached 时是 "HEAD"）
 * @param {string} p.treeHead 树的 `rev-parse HEAD`
 * @param {string|null} p.branchTip 分支 wao/<runId>（或 allowedBranches 里树所在的那条分支）当前的 tip（读不出传 null）
 * @param {string[]} [p.allowedBranches] 第 242a 批第 3 轮：线系共用的树——树可以停在本线系任一成员的
 *   `wao/<member>` 上。给了就用这份闭集（缺省只认 wao/<runId>，既有调用方零变化）；
 *   branchTip 必须是树实际所在那条分支的 tip。
 * @returns {boolean} true = 漂移，留树
 */
export function isTreeHeadDrifted({ runId, treeBranch, treeHead, branchTip, allowedBranches = null }) {
  const normalize = (value) => (typeof value === "string" && value.startsWith("refs/heads/")
    ? value.slice("refs/heads/".length)
    : value);
  const allowed = Array.isArray(allowedBranches) && allowedBranches.length > 0
    ? new Set(allowedBranches.map(normalize))
    : new Set([`wao/${runId}`]);
  if (!allowed.has(normalize(treeBranch))) return true;
  if (typeof branchTip !== "string" || branchTip.length === 0) return true;
  if (typeof treeHead !== "string" || treeHead.length === 0) return true;
  return treeHead.toLowerCase() !== branchTip.toLowerCase();
}

/**
 * 成员枚举文件集：runs/ 平铺 + projects/* 桶 + runs-archive/<yyyy-mm>/ 归档面。
 * 归档转录是线系成员的合法所在（run 已按龄归档、线系未闭合），枚举面不含
 * 归档会把成员错认缺席。归档枚举复用 listArchiveTranscriptFiles（同一实现）。
 * 归档枚举的 skipped（目录/文件读不出、符号链接不跟随）不静默丢弃——返回给
 * 调用方，由它保守处置（worktree reclaim 归 undeterminable）。
 * `strict: true`（第 120 批续修 L2）：桶目录/存储根读不出（权限等）时抛出而不是
 * 静默跳过——把"枚举不完整"和"确实没有转录"分开。派生读器与回收执行用它；
 * `runs lineage-close` 保持缺省的非严格口径。
 */
export function lineageMemberFiles(runDir, { strict = false } = {}) {
  const archive = listArchiveTranscriptFiles(runDir);
  return {
    files: [...listTranscriptsDeep(runDir, { strict }), ...archive.files],
    skipped: archive.skipped,
  };
}

/**
 * 槽目录占用门（close 与 reclaim 共用）：线系成员名下的复用/线系槽条目
 * updatedAt 新鲜（recentMs 内）→ busy。条目形状 {runId, updatedAt}；陈旧或
 * 不可读条目不堵（观察门，非权威）。
 */
export async function lineageSlotClaimBusy(runDir, memberIds, { existsFn = existsSync, nowMs = Date.now, recentMs = SLOT_RECENT_MS } = {}) {
  for (const slotDir of [join(runDir, ".session-reuse"), join(runDir, ".lineage-reuse")]) {
    if (!existsFn(slotDir)) continue;
    for (const name of readdirSync(slotDir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const entry = JSON.parse(await readFile(join(slotDir, name), "utf8"));
        if (memberIds.has(entry?.runId) && nowMs() - Number(entry?.updatedAt ?? 0) < recentMs) {
          return { busy: true, busyRunId: entry.runId, slotDir };
        }
      } catch { /* 单条不可读跳过 */ }
    }
  }
  return { busy: false };
}

const gitRevDefault = (path, args) => execFileSync("git", ["-C", path, ...args], {
  env: gitChildEnv(), stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 10_000,
}).toString().trim();

/**
 * 主入口。返回结构化结果（refuse 闭集 / 成员 / 释放结果）。apply=false=dry-run。
 */
export async function closeRunLineage({
  runId, runDir, reasonText, apply = false,
  readTranscriptFn = readTranscript, resolveTranscriptPathFn = null,
  readBytesFn = readFile,
  gitRev = gitRevDefault, removeWorktreeFn = removeWorktree, existsFn = existsSync,
  nowMs = Date.now,
}) {
  if (typeof runId !== "string" || runId.length === 0) return { refuse: "malformed_input" };
  const reason = typeof reasonText === "string" ? reasonText.trim().slice(0, REASON_BOUND) : "";
  if (reason.length === 0) return { refuse: "reason_required" };
  const resolve = resolveTranscriptPathFn ?? (await import("../projectBuckets.js")).resolveTranscriptPath;
  const rootPath = resolve(runDir, runId);
  if (!existsFn(rootPath)) return { refuse: "root_missing" };
  const rootEvents = await readEventsSafe(rootPath, readTranscriptFn);
  if (!rootEvents.ok) return { refuse: "root_missing" };
  const rootRunId = lineageRootFromEvents(rootEvents.events, runId) ?? runId;
  // TD-338：传入子运行 id 时推导出的 rootRunId ≠ 传入 id——闭合事实与闭态检查必须
  // 落在根运行自己的转录（续修门 runContinue 与回收计划 worktreeReclaim 都只读根
  // 转录）；rootPath 不跟着换会把 run.lineage_closed 追加进子运行转录，线系实际
  // 没关。存在性检查、读取、锁内重读与追加都换成根文件；根转录缺失/不可读 →
  // 既有 root_missing 拒绝。传根 id 时 targetPath 逐字节等于 rootPath，行为不变。
  let targetPath = rootPath;
  let targetEvents = rootEvents;
  if (rootRunId !== runId) {
    targetPath = resolve(runDir, rootRunId);
    if (!existsFn(targetPath)) return { refuse: "root_missing" };
    targetEvents = await readEventsSafe(targetPath, readTranscriptFn);
    if (!targetEvents.ok) return { refuse: "root_missing" };
  }
  const files = lineageMemberFiles(runDir).files;
  // 第 270b 批：成员枚举先按原始字节预筛（与 lineageSupersession 同一份实现），只解析可能的成员。
  // 成员自己一定声明根 runId；原文读不出的保留（解析失败照旧拒绝）。无关、字节可读但 JSON 坏掉
  // 的转录不再挡住关线（预筛不看它）。
  const candidates = await prefilterLineageCandidates(files, [rootRunId], { readBytesFn });
  const enum1 = await enumerateLineageMembers(
    rootRunId,
    candidates.get(rootRunId),
    (path) => readEventsSafe(path, readTranscriptFn),
  );
  if (enum1.refuse) return { refuse: enum1.refuse };
  const members = enum1.members;
  if (!members.some((m) => m.runId === rootRunId)) return { refuse: "root_missing" };
  const nonTerminal = members.filter((m) => !TERMINAL_STATES.includes(m.state ?? ""));
  if (nonTerminal.length > 0) return { refuse: "member_not_terminal", members: nonTerminal.map((m) => ({ runId: m.runId, state: m.state })) };

  // 占用门：线系成员名下的槽条目新鲜 → busy（覆盖 continue claim→转录窗口）。
  // 两个真实槽位目录（runDir/.session-reuse 与 runDir/.lineage-reuse）都查
  //（lineageSlotClaimBusy 是 close 与 worktree reclaim 共用的同一判定）。
  const memberIds = new Set(members.map((m) => m.runId));
  const slotBusy = await lineageSlotClaimBusy(runDir, memberIds, { existsFn, nowMs });
  if (slotBusy.busy) {
    return { refuse: "lineage_busy", busyRunId: slotBusy.busyRunId, slotDir: slotBusy.slotDir };
  }

  // 快照纪律（opus）：成员集在 live git 读之前冻结；此后绝不按分支名反查扩充。
  const snapshot = new Set(members.map((m) => m.runId));
  const paths = [...new Set(members.map((m) => m.worktreePath).filter((p) => typeof p === "string" && p.length > 0))];
  const worktreePlans = paths.map((p) => {
    const norm = p.replace(/\//g, "\\").replace(/\\+$/, "");
    const idx = norm.lastIndexOf("\\");
    const parent = idx > 0 ? norm.slice(0, idx) : "";
    const pidx = parent.lastIndexOf("\\");
    const parentName = pidx >= 0 ? parent.slice(pidx + 1) : parent;
    if (parentName.toLowerCase() !== ".wao-worktrees") return { path: p, outcome: "skipped_unproven_path" };
    return { path: p, outcome: "planned" };
  });

  const dryRun = {
    rootRunId,
    ...(rootRunId !== runId ? { requestedRunId: runId } : {}),
    members: members.map((m) => ({ runId: m.runId, state: m.state })),
    alreadyClosed: lineageClosedIn(targetEvents.events, rootRunId),
    worktrees: worktreePlans,
    note: "dry-run（--apply 执行：写闭合事实+按门释放保留的树）",
  };
  if (!apply) return dryRun;

  return withLineageRootLock(runDir, rootRunId, async () => {
    // 锁内重读根（close-vs-close）。TD-338：重读与追加都在根运行自己的转录文件上
    //（targetPath——传入子 id 时已换成根文件；传根 id 时就是 rootPath 本身）。
    const rootRe = await readEventsSafe(targetPath, readTranscriptFn);
    if (!rootRe.ok) return { refuse: "root_missing" };
    const alreadyClosed = lineageClosedIn(rootRe.events, rootRunId);
    let closedNow = false;
    if (!alreadyClosed) {
      const { JsonlTranscript } = await import("../transcript.js");
      const seqBase = rootRe.events.length;
      const transcript = new JsonlTranscript(targetPath, {
        runId: rootRunId,
        agentId: rootRe.events[0]?.agentId ?? "unknown",
        initialSeq: rootRe.events[rootRe.events.length - 1]?.seq ?? seqBase,
      });
      await transcript.append("run.lineage_closed", {
        rootRunId,
        reason,
        reasonSha256: createHash("sha256").update(reason, "utf8").digest("hex"),
      });
      closedNow = true;
    }

    const results = [];
    const branchesKept = [];
    for (const plan of worktreePlans) {
      if (plan.outcome !== "planned") { results.push(plan); continue; }
      const p = plan.path;
      try {
        if (!existsFn(p)) { results.push({ path: p, outcome: "already_gone" }); continue; }
        const st = lstatSync(p);
        if (!st?.isDirectory() || st.isSymbolicLink()) { results.push({ path: p, outcome: "skipped_unproven_path" }); continue; }
        const branch = gitRev(p, ["rev-parse", "--abbrev-ref", "HEAD"]);
        const head = gitRev(p, ["rev-parse", "HEAD"]);
        let dirtyFiles = 0;
        try { dirtyFiles = gitRev(p, ["--no-optional-locks", "status", "--porcelain"]).split(/\r?\n/).filter(Boolean).length; } catch { dirtyFiles = -1; }
        const m = branch.startsWith("wao/") ? branch.slice(4) : null;
        if (!m || !snapshot.has(m)) { results.push({ path: p, outcome: "skipped_not_tip", branch }); continue; }
        // TD-375：漂移与 worktree reclaim 第 7 门同一判定（isTreeHeadDrifted）——HEAD 等
        // 于分支 wao/<m> 此刻的 tip 就放，不再要求等于交付提交或基点提交（分支在
        // 交付之后被推进过，提交仍在分支上，删树不丢）。tip 用只读 git 现读；读不
        // 出按漂移处置。
        let tip = null;
        try { tip = gitRev(p, ["rev-parse", `refs/heads/wao/${m}`]); } catch { /* 读不出：下面判漂移 */ }
        if (isTreeHeadDrifted({ runId: m, treeBranch: branch, treeHead: head, branchTip: tip })) {
          results.push({ path: p, outcome: "skipped_head_drift", branch, head, expected: tip });
          branchesKept.push(branch);
          continue;
        }
        await removeWorktreeFn(p);
        const outcome = existsFn(p) ? "failed_still_present" : "released";
        results.push({ path: p, outcome, branch, dirtyFiles });
        branchesKept.push(branch);
      } catch {
        results.push({ path: p, outcome: existsFn(p) ? "failed_still_present" : "released" });
      }
    }
    return {
      rootRunId,
      ...(rootRunId !== runId ? { requestedRunId: runId } : {}),
      alreadyClosed,
      closedNow,
      members: members.map((m) => ({ runId: m.runId, state: m.state })),
      worktrees: results,
      branchesKept: [...new Set(branchesKept)],
      note: alreadyClosed ? "已闭合——补偿重试释放（closed≠released）" : undefined,
    };
  });
}
