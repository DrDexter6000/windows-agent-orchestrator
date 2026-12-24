// src/run/worktreeOccupancy.js
//
// TD-410（第 231 批）：终态自动回收的"不在使用中"门——运行存储占用扫描
// （worktreeOccupiedByOtherRuns：其它未终态 run 的派发位置落在本树 → 保留）与
// 只读克隆的清退（disposeReadOnlyClone）。从 src/runManager.js 原样拆出（纯搬迁，
// 行为不变）；runManager.js 经 import 使用，导出面不变。

import { existsSync, readFileSync, realpathSync, openSync, readSync, closeSync } from "node:fs";
import { resolve, sep } from "node:path";
import { TERMINAL_STATES, findState } from "../transcript.js";
import { listTranscriptsDeep } from "../projectBuckets.js";
import { probeReadOnlyClone, removeReadOnlyClone } from "../isolation.js";
import { realPathAllowingMissingTail } from "../platform/sameDirectory.js";

// ── 终态自动回收的"不在使用中"门：运行存储占用扫描 ─────────────────────────
//
// 派发允许指定 cwd、也允许不隔离——另一个尚未终态的 run B 可以把 A 的树当作
// 工作目录（不建嵌套树、不切 A 的分支）。A 收尾时只查自己，删除可能落在 B
// 脚下；Windows 上 git 还可能先删一部分文件、再在被占用的目录上失败。删除
// 前扫描运行存储：任一**其它尚未终态** run 的 run.started.cwd 或
// run.started.worktreePath 等于本树、或位于本树之内（原写法与真实路径任一命中，
// win32 大小写折叠）→ 保留（tree_in_use）。记录的目录可能还没建出来：展开最近的
// 存在的上级再接上剩余段；展不开或别的解析失败 → 判断不了。
//
// 扫描面与读放量（有界）：listTranscriptsDeep（strict）枚举 runsRoot 根层 +
// projects/* 全部桶的 run_*.jsonl（历史 wf_* 工作流转录与非 .jsonl 文件不在面内；
// run 的项目桶由它的 cwd 决定，cwd 在本树内的 run 可能落在任何桶里，所以必须
// 扫全部桶）。转录按 <runId>.jsonl 存放，属主就是文件名里的 runId，只认绑定
// 到它的事件（别的 run 混写进来的行不算）。
//
// 派发位置只认 run.started：每个 run 只有一条，由 runner 开跑时按它实际使用的
// cwd 写下（启动失败时补一条不带 cwd 的占位）。run.background_submitted 的 cwd
// 是提交时的取值，不显式传 --cwd 时 runner 开跑会重读注册表，两者可能不同——
// 它只能作"落在本树"的正面证据，不能证明一个 run 不在本树（批量清退另有口径，
// 见 createReclaimOccupancyGate）。
//
// 每个文件先做一次有界头读：绑定的 run.started 完整可读、cwd 与 worktreePath
// 都在树外 → 排除，不再打开。其余（命中本树，或头读下不了结论：run.started
// 没有、写坏、在窗外、不带 cwd）整读，坏行跳过（坏行只会让事件变少，造不出
// 终态；终态不可逆）：已终态 → 不占用；尚未终态 → 按 run.started 的位置判，
// 没有可用的 run.started 时提交时的 cwd 落在本树 → 占用，否则判断不了。
//
// 任一环节读不出、判断不了（存储根不在、桶目录 stat 失败、文件打开或读取出错、
// 路径解析出错而不是不在盘上、没有绑定事件、尚未终态且位置证不了）→ 保留，
// 原因记 occupancy_unprovable（fail-closed）。它与确有占用的 tree_in_use 分开
// 记：这类转录会让所有回收停下，Lead 要看得出这是存储的问题，而不是去找一个
// 不存在的占用者。

/** 占用扫描单文件头读的字节上限（窗内没有可用的 run.started → 整读）。 */
const WORKTREE_OCCUPANCY_HEAD_BYTES = 16384;

/** run.started 的派发位置；cwd 不是非空字符串 → null（位置证不了）。 */
function dispatchLocation(started) {
  if (typeof started?.cwd !== "string" || started.cwd.length === 0) return null;
  return {
    cwd: started.cwd,
    ...(typeof started.worktreePath === "string" && started.worktreePath.length > 0
      ? { worktreePath: started.worktreePath } : {}),
  };
}

/**
 * 有界头读：窗内绑定到 runId 的那条 run.started 的派发位置；没有完整可读、带
 * cwd 的这条事件 → null。解析不了的行（半写、被读窗截断、写坏）跳过：
 * run.started 每个 run 只有一条，跳过别的行不会让它被错认，它自己坏了就找不到。
 * 打开、读取出错直接抛出。
 */
function readDispatchLocationFromHead(filePath, runId) {
  const fd = openSync(filePath, "r");
  let text;
  try {
    const buf = Buffer.alloc(WORKTREE_OCCUPANCY_HEAD_BYTES);
    const n = readSync(fd, buf, 0, buf.length, 0);
    text = buf.toString("utf8", 0, n);
  } finally {
    closeSync(fd);
  }
  for (const line of text.split(/\r?\n/)) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.type === "run.started" && ev.runId === runId) return dispatchLocation(ev);
  }
  return null;
}

/** 整读转录里绑定到 runId 的事件，跳过解析不了的行。读取出错直接抛出。 */
function readBoundEventsSkippingBadLines(filePath, runId) {
  const out = [];
  for (const line of readFileSync(filePath, "utf8").split(/\r?\n/)) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev?.runId === runId) out.push(ev);
  }
  return out;
}

/** child 是否等于 ancestor 或位于其内（win32 大小写折叠，原生 sep 段边界）。 */
function pathCoversFold(ancestor, child) {
  const a = String(ancestor).replace(/\/+$/, "").toLowerCase();
  const c = String(child).replace(/\/+$/, "").toLowerCase();
  if (c === a) return true;
  return c.startsWith(a.endsWith(sep) ? a : a + sep);
}

/** 整读一份转录，收成占用判定要的几样事实。 */
function readRunFacts(filePath, runId) {
  const bound = readBoundEventsSkippingBadLines(filePath, runId);
  return {
    empty: bound.length === 0,
    terminal: TERMINAL_STATES.includes(findState(bound)),
    location: dispatchLocation(bound.find((e) => e.type === "run.started")),
    submitted: bound.filter((e) => e.type === "run.background_submitted")
      .map(({ cwd, rootRunId }) => ({ cwd, rootRunId })),
  };
}

/**
 * 运行存储的一次收集：枚举一次；每份转录的头读、整读和每个路径的展开都在首次
 * 用到时做一次并记住。要新鲜事实就重新收集。读不出直接抛出。
 */
function collectRunStore(runsRoot) {
  const entries = listTranscriptsDeep(runsRoot, { strict: true })
    .filter((e) => e.name.startsWith("run_"))
    .map((e) => ({ path: e.path, runId: e.name.slice(0, -".jsonl".length) })); // 转录的属主：文件名即 runId
  const once = (read) => {
    const seen = new Map();
    return (key, ...args) => {
      if (!seen.has(key)) seen.set(key, read(key, ...args));
      return seen.get(key);
    };
  };
  const head = once(readDispatchLocationFromHead);
  const facts = once(readRunFacts);
  return {
    entries,
    headOf: (e) => head(e.path, e.runId),
    factsOf: (e) => facts(e.path, e.runId),
    realOf: once((p) => realPathAllowingMissingTail(p)),
  };
}

const locationPaths = (loc) => [loc.cwd, loc.worktreePath].filter((p) => typeof p === "string");

/**
 * 没有可用 run.started 的运行可能落脚的位置：提交时的 cwd，续接再加根运行
 * run.started 的位置。true = 有一处在树内；false = 全部确证在树外；null = 证不全。
 */
function submissionCovers(store, submitted, anyCovers) {
  const places = [];
  let complete = submitted.length > 0;
  for (const { cwd, rootRunId } of submitted) {
    if (typeof cwd === "string" && cwd.length > 0) places.push(cwd);
    else complete = false;
    if (rootRunId == null) continue;
    const roots = store.entries.filter((e) => e.runId === rootRunId)
      .map((e) => store.headOf(e) ?? store.factsOf(e).location);
    if (roots.length === 0 || roots.includes(null)) complete = false;
    places.push(...roots.filter(Boolean).flatMap(locationPaths));
  }
  const covered = anyCovers(places);
  return covered === true || complete ? covered : null;
}

/** 一个目标是否被占用。collect() 给出 collectRunStore 的结果；本函数不抛错。 */
function judgeOccupancy(collect, selfRunId, treePath, { bySubmission }) {
  const unprovable = { inUse: false, unprovable: true };
  try {
    const treeRealPath = realpathSync(treePath);
    const treeSpellings = [resolve(treePath), treeRealPath];
    const store = collect();
    // true = 在本树内；false = 确证在树外；null = 展不开，判断不了。
    const covers = (p) => {
      const spelled = resolve(p);
      if (treeSpellings.some((tree) => pathCoversFold(tree, spelled))) return true;
      const real = store.realOf(spelled);
      return real === null ? null : pathCoversFold(treeRealPath, real);
    };
    const anyCovers = (paths) => {
      const results = paths.map(covers);
      if (results.includes(true)) return true;
      return results.includes(null) ? null : false;
    };
    for (const entry of store.entries) {
      if (entry.runId === selfRunId) continue;
      const head = store.headOf(entry);
      if (head !== null && anyCovers(locationPaths(head)) === false) continue; // 头读确证在树外
      // 命中本树，或头读下不了结论：整读，按绑定事件判。拼接或混写进来的别的
      // run 的事件不能替它作证。
      const facts = store.factsOf(entry);
      if (facts.empty) return unprovable;
      if (facts.terminal) continue; // 终态 run 不占用
      let covered;
      if (facts.location !== null) covered = anyCovers(locationPaths(facts.location));
      else if (bySubmission) covered = submissionCovers(store, facts.submitted, anyCovers);
      // 尚未终态、没有可用的 run.started：提交时的 cwd 只作正面证据
      else covered = facts.submitted.some(({ cwd }) => typeof cwd === "string" && cwd.length > 0 && covers(cwd) === true) || null;
      if (covered === true) return { inUse: true, byRunId: entry.runId };
      if (covered === null) return unprovable;
    }
    return { inUse: false };
  } catch {
    return unprovable; // 枚举、头读、整读任一环节读不出
  }
}

/**
 * "不在使用中"门判定：除 selfRunId 外，有没有尚未终态的 run 把工作目录
 * （或派发树）落在本树上。确有占用 → inUse:true（带占用者 runId）；任何读
 * 不出/判不定（任一环节抛错也算）→ unprovable:true。两者调用方都保留树。
 * 本函数不抛错。
 *
 * @param {string} runsRoot 中心运行存储根（runs/）
 * @param {string} selfRunId 本 run（自身转录按文件名 runId 排除）
 * @param {string} treePath 本树路径（verdict 已证真实路径与它一致）
 * @returns {Promise<{inUse: boolean, byRunId?: string, unprovable?: boolean}>}
 */
export async function worktreeOccupiedByOtherRuns(runsRoot, selfRunId, treePath) {
  return judgeOccupancy(() => collectRunStore(runsRoot), selfRunId, treePath, { bySubmission: false });
}

/**
 * 批量清退（`wao worktree reclaim`）的占用门。一个门只收集一次运行存储（首次发问
 * 时），之后逐个目标问；要新鲜事实就另建一个。问的结果：放行 → null。
 *
 * 与 worktreeOccupiedByOtherRuns 只差在还没写 run.started 的运行：这里按提交记录
 * 判（确证在别处就不挡），那边只认正面证据——自动释放没人看，批量清退先出计划
 * 给 Lead 审。
 *
 * @returns {(selfRunId: string, treePath: string) =>
 *   null|{reason:"occupied_by_other_run", detail:string}|{reason:"occupancy_unprovable"}}
 */
export function createReclaimOccupancyGate(runsRoot) {
  let store = null;
  const collect = () => (store ??= collectRunStore(runsRoot));
  return (selfRunId, treePath) => {
    const occupancy = judgeOccupancy(collect, selfRunId, treePath, { bySubmission: true });
    if (occupancy.inUse) return { reason: "occupied_by_other_run", detail: occupancy.byRunId };
    return occupancy.unprovable ? { reason: "occupancy_unprovable" } : null;
  };
}

/** 删除前的一问：现收集现判。 */
export async function reclaimOccupancyHold(runsRoot, selfRunId, treePath) {
  return createReclaimOccupancyGate(runsRoot)(selfRunId, treePath);
}

/**
 * 决定 0102：私有克隆的共用处置原语（spawn 失败清理与 _releaseDeferredWorktree
 * 共用）。先查后删，事件即事实，全程 best-effort：
 *   - 目录已不在 → run.worktree_already_gone；
 *   - probe keep（独有提交 / head_drift / nested_worktree / 读不出）→ 整个克隆
 *     保留，记 run.worktree_branch_kept（能数时带 uniqueCommits，否则带闭集
 *     reason）；
 *   - clean → removeReadOnlyClone（绝不调 git worktree remove——源仓里没有克隆
 *     的登记），按 existsSync 记 run.worktree_released 或
 *     run.worktree_release_failed（still_present）。
 * 停止未确认的门在调用方（_releaseDeferredWorktree 的 skipped 事件照旧由门
 * 产生）。probe/remove 不抛错；append 失败向上抛，由调用方的 best-effort
 * try/catch 收口——绝不改终态。
 */
export async function disposeReadOnlyClone({ clonePath, branch, baseCommit, sourceCwd, transcript, probeFn = probeReadOnlyClone, removeFn = removeReadOnlyClone }) {
  if (!existsSync(clonePath)) {
    await transcript.append("run.worktree_already_gone", {});
    return;
  }
  const probe = probeFn(clonePath, { branch, baseCommit, sourceCwd });
  if (probe.outcome === "keep") {
    await transcript.append("run.worktree_branch_kept",
      probe.uniqueCommits != null ? { uniqueCommits: probe.uniqueCommits } : { reason: probe.reason });
    return;
  }
  removeFn(clonePath);
  if (existsSync(clonePath)) {
    await transcript.append("run.worktree_release_failed", { reason: "still_present" });
  } else {
    await transcript.append("run.worktree_released", {});
  }
}
