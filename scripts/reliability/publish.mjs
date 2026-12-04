// scripts/reliability/publish.mjs
//
// 第 219 批（TD-370）：认证台账（runs/reliability-summary.json）的独占发布。
//
// 事故形态（第一轮）：旧发布器是"读旧 summary → 合并 → 写回"的不加锁读改写。两个
// 实例交错发布时，后写者写的是它自己先读到的旧内容，先写者的结果被静默丢掉。
//
// 事故形态（续修，会审必改）：锁内读旧 summary 的 catch 把任何失败都当成"无旧
// summary"。另一个进程独占打开文件时读取报 EBUSY，句柄随后释放、发布照常成功，
// 台账里却只剩本轮的 case——其他车道（含被跳过的暂停车道）的旧记录全丢。
//
// 现状：
//   - 整段读改写在一把命名管道独占锁里（src/exclusiveLock.js：进程退出或被杀时系统
//     自动释放，没有锁文件）；锁名按 summaryPath 所在目录 + 文件名派生；
//   - 台账读取收敛到本模块的 readPriorSummaryCases（单一实现，入口只调用）：只有
//     ENOENT 算空台账；EBUSY/EPERM/EACCES 在锁内按 rename 同款预算（约 2 秒）重试；
//     仍读不出 / JSON 解析失败 / 顶层不是对象 → 抛 SummaryLedgerReadError，调用方
//     不发布并非零退出（绝不拿空台账覆盖旧记录）；
//   - 写盘 = 同目录临时文件 + rename：同一卷内 rename 是原子的，读者要么读到旧文件、
//     要么读到新文件，不会读到写了一半的 JSON（rename 的 EPERM/EBUSY 重试复用
//     src/atomicWriteSync.js 的单一规则）；临时文件名带本模块前缀，强杀留下的旧临时
//     文件由 cleanupStaleSummaryTemps 在锁内清掉（只清本发布路径的规则）。

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS,
  exclusiveLockName,
  withExclusiveLock,
} from "../../src/exclusiveLock.js";
import { ATOMIC_WRITE_RETRY_BUDGET_MS, withTransientRetryAsync } from "../../src/atomicWriteSync.js";

// 用途字符串是锁名的一部分：改它等于换一把锁（并发实例互斥失效），别改。
const SUMMARY_PUBLISH_LOCK_PURPOSE = "reliability-summary-publish";
// 本模块临时文件名的中间标记——cleanupStaleSummaryTemps 只认这个规则。
const SUMMARY_TEMP_TAG = "reliability-publish";
const SUMMARY_READ_RETRY_POLL_MS = 25;

/** 读取台账时按"暂时占用"重试的错误码（其余错误码立刻拒发）。 */
export const SUMMARY_READ_TRANSIENT_CODES = Object.freeze(["EBUSY", "EPERM", "EACCES"]);

/** summary 的发布锁名：同一目录下的同一文件 = 同一把锁。 */
export function summaryPublishLockName(summaryPath) {
  const abs = resolve(summaryPath);
  return exclusiveLockName(SUMMARY_PUBLISH_LOCK_PURPOSE, dirname(abs), basename(abs));
}

/**
 * 在独占锁里跑一次发布（读旧 summary → 合并 → 写回）。回调必须自己重新读盘——
 * 模块只保证互斥，不替调用方读。
 * 目录先建出来：锁名要对它做 realpath，它也是临时文件的落点。
 *
 * @param {string} summaryPath 台账文件路径
 * @param {() => any|Promise<any>} publish 锁内回调
 * @param {{timeoutMs?: number}} [opts]
 * @returns {Promise<any>} 回调返回值
 */
export async function withSummaryPublishLock(
  summaryPath,
  publish,
  { timeoutMs = EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS } = {},
) {
  mkdirSync(dirname(resolve(summaryPath)), { recursive: true });
  return withExclusiveLock(summaryPublishLockName(summaryPath), publish, { timeoutMs });
}

/**
 * 读台账失败（不是"没有台账"）：消息带路径与原因、不带文件内容。
 * 调用方据此不发布、非零退出——绝不能把读失败当空台账覆盖旧记录。
 */
export class SummaryLedgerReadError extends Error {
  constructor(summaryPath, reason) {
    super(`认证台账读不出（${summaryPath}）：${reason}——本轮不发布，旧台账保持原样。`);
    this.name = "SummaryLedgerReadError";
    this.code = "SUMMARY_LEDGER_UNREADABLE";
    this.summaryPath = summaryPath;
    this.reason = reason;
  }
}

/**
 * 读旧台账的 cases。三条纪律（第 219 批续修）：
 *   - 只有 ENOENT（文件不存在）算空台账（全新认证）；
 *   - EBUSY/EPERM/EACCES 这类暂时占用：在锁内有界重试，预算与 rename 的重试同源
 *     （ATOMIC_WRITE_RETRY_BUDGET_MS，约 2 秒）；
 *   - 重试后仍读不出、JSON 解析失败、顶层不是对象 → 抛 SummaryLedgerReadError。
 *
 * @param {string} summaryPath 台账文件路径
 * @param {{readFile?: Function, sleep?: (ms:number)=>Promise<void>, budgetMs?: number}} [opts]
 *   注入缝：readFile 模拟 EBUSY / 损坏内容（不真去占用文件句柄）；budgetMs 只在测试里缩短。
 * @returns {Promise<object[]>} 旧 cases（文件不存在 = []）
 */
export async function readPriorSummaryCases(
  summaryPath,
  {
    readFile = readFileSync,
    sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)),
    budgetMs = ATOMIC_WRITE_RETRY_BUDGET_MS,
  } = {},
) {
  const abs = resolve(summaryPath);
  const transient = new Set(SUMMARY_READ_TRANSIENT_CODES);
  const deadline = Date.now() + budgetMs;
  let raw;
  for (;;) {
    try {
      raw = await readFile(abs, "utf8");
      break;
    } catch (error) {
      if (error?.code === "ENOENT") return []; // 唯一的"空台账"：文件不存在 = 全新认证
      const retryable = transient.has(error?.code);
      if (!retryable || Date.now() >= deadline) {
        throw new SummaryLedgerReadError(
          abs,
          retryable
            ? `文件被占用（${error.code}），${budgetMs}ms 内重试未成功`
            : `读取失败（${error?.code ?? "unknown"}）`,
        );
      }
      await sleep(SUMMARY_READ_RETRY_POLL_MS);
    }
  }
  let prior;
  try {
    prior = JSON.parse(raw);
  } catch {
    throw new SummaryLedgerReadError(abs, "JSON 解析失败");
  }
  if (prior === null || typeof prior !== "object" || Array.isArray(prior)) {
    throw new SummaryLedgerReadError(abs, "顶层不是 JSON 对象");
  }
  // cases 缺省 = 只有 workers 等其它字段的台账，按无旧 case 处理；cases 在场却不是数组 =
  // 台账已损坏，拿空账覆盖会丢记录，同样拒发。
  if (prior.cases === undefined) return [];
  if (!Array.isArray(prior.cases)) throw new SummaryLedgerReadError(abs, "cases 不是数组");
  return prior.cases;
}

/** 本发布路径的临时文件名前缀（含 summary 文件名，别的台账/别的写入者不会撞上）。 */
export function summaryTempFilePrefix(summaryPath) {
  return `.${basename(resolve(summaryPath))}.${SUMMARY_TEMP_TAG}-`;
}

/**
 * 清掉【本发布路径】留下的旧临时文件（强杀发生在 rename 之前会留下它们）。
 * 只认 summaryTempFilePrefix + ".tmp" 的规则——同目录别的写入者的临时文件不动。
 *
 * @param {string} summaryPath
 * @returns {string[]} 已删除的临时文件名
 */
export function cleanupStaleSummaryTemps(summaryPath) {
  const abs = resolve(summaryPath);
  const dir = dirname(abs);
  const prefix = summaryTempFilePrefix(abs);
  const removed = [];
  let entries;
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return removed; // 目录还不存在 = 没有残留
    throw error;
  }
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
    try {
      rmSync(join(dir, name), { force: true });
      removed.push(name);
    } catch {
      // Windows 文件锁：清不掉就留给下一次发布前再清，不阻断本次发布。
    }
  }
  return removed;
}

/**
 * 原子写 summary：同目录临时文件 + rename（临时文件名属于本模块规则；rename 的
 * EPERM/EBUSY 重试复用 src/atomicWriteSync.js 的单一规则）。失败只清自己的临时文件。
 *
 * @param {string} summaryPath 目标文件
 * @param {object} summary 要写的 JSON 值
 */
export async function writeSummaryAtomic(summaryPath, summary) {
  const abs = resolve(summaryPath);
  const tempPath = join(
    dirname(abs),
    `${summaryTempFilePrefix(abs)}${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    writeFileSync(tempPath, JSON.stringify(summary, null, 2));
    await withTransientRetryAsync(() => renameSync(tempPath, abs));
  } catch (error) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // best effort：临时文件删不掉也不改报原错误。
    }
    throw error;
  }
}
