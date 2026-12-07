// src/application/ownerRepoBranches.js
//
// 第 238 批（Owner 批准）：交付提交落在仓库的哪些分支上——只看**别的本地分支**与**默认
// 分支**，两条只读事实：
//   - mergedBranch：提交是某个本地分支头的祖先，且这条分支不是本运行自己的 wao/<runId>、
//     也不是任何 wao/run_* 分支（宿主仓库里可能积着三百多条 run 分支，它们不参与；
//     主控的集成分支、main 等才参与）；
//   - landed：提交是默认分支头的祖先（默认分支的四步认法见 resolveDefaultBranch）。
// Owner 看板的"主控在处理"（mergedBranch）与"已落地 · 没记收下"（landed）都从这里取事实：
// 服务端只陈列，页面不自己判断。
//
// git 怎么查（只读，不 fetch）：
//   - 一次 `for-each-ref` 拿本地分支头与 refs/remotes/origin/HEAD 的 symref 指向；
//   - 每个（提交, 分支头）一次 `git merge-base --is-ancestor`（退出码 0 = 是祖先，
//     1 = 不是，其余失败按"查不出"处理）。
// 两次都只用结构化 argv，执行器由调用方注入（仓库里现成的有界执行器：
// runBranches.execGitReadOnly 给读模型，leadOpenItems 自带同形状的同步执行缝）——本模块
// 自己不起子进程，也不改任何 ref。
//
// 缓存：祖先判定按（仓库身份, 分支头提交, 交付提交）缓存。仓库身份由调用方给（读模型用仓库根的
// realpath；第 240b 批——同一对提交在浅克隆与完整仓库里可能答案不同，只按提交缓存会让换仓库后的
// 观测沿用旧答案）。分支头没动过的（提交, 头）对不再重算，所以一轮发布里只有"新出现的提交"或
// "动过的分支头"要查；分支头集合本身每轮仍读一次 for-each-ref（很便宜），读到才知道有没有动。
//
// 读不出就是 null，不当作"没有"：仓库读不了、默认分支认不出、祖先查不出，一律不给结论
// （landed 为 null、mergedBranch 为 null），调用方按"无法观测"计数（见 ownerAttention 的
// deliveryUnobservable），不把它当成"没被收进去"。
//
// 架构契约：只读；不 import src/commands/**、src/mcp/**、MCP SDK 或 zod。

import { WAO_BRANCH_PREFIX } from "./runBranches.js";

/** 一个项目一次观测里，祖先判定同时在途的上限（有界并发，不一次起几百个 git）。 */
export const OWNER_REPO_ANCESTRY_CONCURRENCY = 4;

const HEADS_PREFIX = "refs/heads/";
const ORIGIN_REFS_PREFIX = "refs/remotes/origin/";
const ORIGIN_HEAD_REF = `${ORIGIN_REFS_PREFIX}HEAD`;
const WAO_RUN_BRANCH_PREFIX = `${WAO_BRANCH_PREFIX}run_`;
/** 分支头/交付提交的形状（40 或 64 位十六进制）；不像提交就不拿它去问 git。 */
const COMMIT_RE = /^[0-9a-f]{40,64}$/i;
/** 祖先判定缓存的上限（超过就整份丢掉，不淘汰单条——总量本来就很小）。 */
const ANCESTRY_CACHE_MAX = 4096;

/**
 * 读本地分支头与 origin/HEAD 的指向（一次 for-each-ref）。`%(symref)` 只在符号引用上
 * 非空（refs/remotes/origin/HEAD 就是），`%(objectname)` 是解引用后的提交。
 * 失败（不是仓库、超时、git 不在 PATH）由执行器抛出，调用方按"读不出"处理。
 *
 * @param {Function} execGitFn — (args, cwd) => stdout | Promise<stdout>；失败抛出/拒绝
 * @param {string} repoRoot
 * @returns {Promise<string>}
 */
export function readBranchFactsRaw(execGitFn, repoRoot) {
  return Promise.resolve(execGitFn(
    ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", "refs/heads/", ORIGIN_REFS_PREFIX],
    repoRoot,
  )).then((out) => String(out ?? ""));
}

/**
 * 一份 for-each-ref 输出 → 分支事实（纯函数）。
 *   - branches：本地分支（refs/heads/），**去掉全部 wao/run_* 分支**，按名字码元序；
 *   - defaultBranch：默认分支的名字，四步认法（第一命中即止）：
 *       1. refs/remotes/origin/HEAD 的 symref 指向（refs/remotes/origin/<name> → <name>）；
 *       2. 本地 main；
 *       3. 本地 master；
 *       4. 都没有 → null（不下"已落地"的结论）。
 *   - defaultHead：默认分支**本地**分支头的提交（主控在本机干活；只认 refs/heads/<name>），
 *     没有这条本地分支、或它读不出合法提交就是 null。
 *
 * @param {string} raw
 * @returns {{branches: Array<{name: string, head: string}>, defaultBranch: string|null, defaultHead: string|null}}
 */
export function parseBranchFacts(raw) {
  const local = new Map(); // 本地分支名 → 提交
  let originHeadBranch = null;
  for (const line of String(raw ?? "").split(/\r?\n/)) {
    if (line.length === 0) continue;
    const [ref, objectname = "", symref = ""] = line.split("\u0000");
    if (typeof ref !== "string" || ref.length === 0) continue;
    if (ref === ORIGIN_HEAD_REF) {
      // 普通分支（老 git 用 detached HEAD 时）不是符号引用：认不出它指向谁，交给下面的回退。
      if (symref.startsWith(ORIGIN_REFS_PREFIX)) originHeadBranch = symref.slice(ORIGIN_REFS_PREFIX.length) || null;
      continue;
    }
    if (!ref.startsWith(HEADS_PREFIX)) continue;
    const name = ref.slice(HEADS_PREFIX.length);
    if (name.length === 0 || name.startsWith(WAO_RUN_BRANCH_PREFIX)) continue;
    if (!COMMIT_RE.test(objectname)) continue; // 形状不合：不当分支头用
    local.set(name, objectname);
  }
  const branches = [...local.keys()].sort().map((name) => ({ name, head: local.get(name) }));
  // 默认分支的名字：origin/HEAD 指向的 > 本地 main > 本地 master > null。名字认出来了、本地没有
  // 这一条分支（或它读不出合法提交）时 defaultHead 为 null——那就不下"已落地"的结论。
  const defaultBranch = originHeadBranch !== null
    ? originHeadBranch
    : local.has("main")
      ? "main"
      : local.has("master")
        ? "master"
        : null;
  return { branches, defaultBranch, defaultHead: defaultBranch === null ? null : local.get(defaultBranch) ?? null };
}

/**
 * 一个仓库的分支事实；读不出（不是仓库、git 失败、超时）→ null（不当作"没有分支"）。
 *
 * @param {Function} execGitFn
 * @param {string} repoRoot
 * @returns {Promise<{branches: Array<{name: string, head: string}>, defaultBranch: string|null, defaultHead: string|null}|null>}
 */
export async function readBranchFacts(execGitFn, repoRoot) {
  try {
    return parseBranchFacts(await readBranchFactsRaw(execGitFn, repoRoot));
  } catch {
    return null;
  }
}

/** 执行器的失败 → git 退出码（execFile 的 error.code 是数字；execFileSync 的 error.status）。其它失败 → null。 */
function exitCodeOf(error) {
  if (Number.isInteger(error?.status)) return error.status;
  if (Number.isInteger(error?.code)) return error.code;
  return null;
}

/**
 * commit 是不是 head 的祖先（含相等）。`git merge-base --is-ancestor` 的退出码：0 = 是，
 * 1 = 不是；其余失败原样抛出（调用方按"查不出"处理，不当成"不是"）。
 *
 * @param {Function} execGitFn
 * @param {string} repoRoot
 * @param {string} commit
 * @param {string} head
 * @returns {Promise<boolean>}
 */
export async function isAncestor(execGitFn, repoRoot, commit, head) {
  try {
    await execGitFn(["merge-base", "--is-ancestor", commit, head], repoRoot);
    return true;
  } catch (error) {
    if (exitCodeOf(error) === 1) return false;
    throw error;
  }
}

/**
 * 祖先判定的缓存（一次调用 / 一轮发布一个）：键是（**仓库身份**, 分支头提交, 交付提交）。
 * 分支头没动过的那一对直接命中，不重算；查不出的（抛错）不缓存——下一轮重试。
 *
 * 为什么带仓库身份（第 240b 批）：同一对（分支头, 交付提交）在不同仓库里可能给出不同答案——
 * 浅克隆里 `merge-base --is-ancestor` 可能返回 1（历史被截断），完整仓库里返回 0。原来只按提交
 * 缓存，项目换了仓库（或同一个 slug 改指另一个仓库）就会直接沿用旧答案。
 *
 * `repoIdentity` 由调用方给（读模型给仓库根的 realpath；不传时退回 repoRoot 字符串，保持旧调用
 * 的缓存行为）。显式传 null 表示身份读不出：这条答案不进缓存、也不命中缓存，宁可重问。
 *
 * @param {{limit?: number}} [options]
 * @returns {{check: (execGitFn: Function, repoRoot: string, commit: string, head: string, repoIdentity?: string|null) => Promise<boolean>, size: () => number}}
 */
export function createAncestryCache({ limit = ANCESTRY_CACHE_MAX } = {}) {
  const cache = new Map();
  return {
    async check(execGitFn, repoRoot, commit, head, repoIdentity = repoRoot) {
      const key = repoIdentity === null ? null : `${repoIdentity}\u0000${head}\u0000${commit}`;
      if (key !== null && cache.has(key)) return cache.get(key);
      const answer = await isAncestor(execGitFn, repoRoot, commit, head);
      if (key !== null) {
        if (cache.size >= limit) cache.clear();
        cache.set(key, answer);
      }
      return answer;
    },
    size: () => cache.size,
  };
}

/**
 * 一个交付提交落在哪。只问"别的本地分支"（wao/run_* 已在 parseBranchFacts 里去掉）与
 * 默认分支：
 *   - landed：是默认分支头的祖先 → true；默认分支认不出或查不出 → null（不下结论）；
 *   - landedBranch：landed 为 true 时默认分支的名字；
 *   - mergedBranch：第一条包含它的别的本地分支（按分支名码元序的第一个），没有/查不出 → null。
 * 提交形状不合（不是 40/64 位十六进制）→ 三项全 null（不拿它去问 git）。
 *
 * @param {object} input
 * @param {Function} input.execGitFn
 * @param {string} input.repoRoot
 * @param {string|null} input.commit
 * @param {{branches: Array<{name: string, head: string}>, defaultBranch: string|null, defaultHead: string|null}} input.facts
 * @param {{check: Function}} input.cache
 * @param {string|null} [input.repoIdentity] — 缓存键里的仓库身份（仓库根 realpath；缺省用 repoRoot）
 * @param {boolean} [input.defaultOnly=false] — 只判"已落地"：不扫别的本地分支（lead_preflight 只要这一项）
 * @param {() => boolean|null} [input.isCurrent=null] — 作业是否仍然有效（第 240f 批：关看板 / 换仓库后
 *   为 false）。每次排下一条 git 查询前都问一次；false 时不再起查询，交回三项 null（迟到的结果作废）。
 * @returns {Promise<{landed: boolean|null, landedBranch: string|null, mergedBranch: string|null}>}
 */
export async function containmentOf({ execGitFn, repoRoot, commit, facts, cache, repoIdentity = repoRoot, defaultOnly = false, isCurrent = null }) {
  const none = { landed: null, landedBranch: null, mergedBranch: null };
  const active = () => isCurrent === null || isCurrent() === true;
  if (typeof commit !== "string" || !COMMIT_RE.test(commit)) return none;
  if (!active()) return none;
  let landed = null;
  if (facts.defaultHead !== null && facts.defaultHead !== undefined) {
    try {
      landed = await cache.check(execGitFn, repoRoot, commit, facts.defaultHead, repoIdentity);
    } catch {
      landed = null; // 查不出：不给结论
    }
    if (!active()) return none; // 关停 / 换仓库：这一条迟到的答复不算
  }
  let mergedBranch = null;
  if (!defaultOnly) {
    for (const branch of facts.branches) {
      if (branch.name === facts.defaultBranch) continue;
      // 第 240f 批：每排下一条 merge-base 之前先看作业是否仍然有效（关看板 / 换仓库后不再接着查）。
      if (!active()) return none;
      let hit;
      try {
        hit = await cache.check(execGitFn, repoRoot, commit, branch.head, repoIdentity);
      } catch {
        continue; // 这一条查不出：再试下一条，结论仍是"没有证据"
      }
      if (!active()) return none;
      if (hit) {
        mergedBranch = branch.name;
        break;
      }
    }
  }
  return { landed, landedBranch: landed === true ? facts.defaultBranch : null, mergedBranch };
}
