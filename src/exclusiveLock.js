// src/exclusiveLock.js
//
// 按名字命名的跨进程独占锁。
// 归属 **shared**：只依赖 node 内建模块与 src/platform/，被 adapters/application/core/backends
// 各层消费——最底层的叶子工具。docs/02-architecture.md §1.1 的 shared 清单与
// test/isolation-infra/layering.test.js 的 SHARED_MEMBERS 同步登记。
// src/application/exclusiveLock.js 保留为兼容再导出（下向，合法）。
//
// 各系统靠什么独占、为什么不靠删文件接管：见 src/platform/exclusiveLockHandle.js。
//
// 约定：
//   - 锁名 = `wao-lock-<sha256(用途 + 基目录真实路径(Windows 下转小写) + 键) 前 32 位>`（exclusiveLockName）；
//   - 被别人持有就按间隔重试，到期抛 ExclusiveLockTimeoutError（调用方照旧零派发）。
//
// 两个入口共用同一套取锁/重试/超时/释放代码，但重入语义不同（原因见各自注释）：
//   - withExclusiveLock(name, fn, opts) —— 回调式；重入判定在其 AsyncLocalStorage.run
//     作用域内：回调里再取同名立即报错，别的并发任务照常排队；
//   - acquireExclusiveLock(name, opts)  —— 取得后返回释放函数（try/finally 形状）；**不做**
//     基于异步上下文的重入判定（标记写不回调用者的流，enterWith 反向会误报），同一调用者
//     重入同名 = 正常排队，等预算耗尽抛超时。

import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { tryExclusiveLock } from "./platform/exclusiveLockHandle.js";

export const EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS = 30_000;
const POLL_MS = 5;

const heldInThisFlow = new AsyncLocalStorage();

export class ExclusiveLockTimeoutError extends Error {
  constructor(name) {
    super(`exclusiveLock: timed out waiting for ${name}`);
    this.name = "ExclusiveLockTimeoutError";
    this.code = "EXCLUSIVE_LOCK_TIMEOUT";
  }
}

/**
 * 锁名：用途 + 基目录 + 键 的 sha256 前 32 位。原始路径/键不进锁名。基目录先 realpath.native
 * （联接点别名、8.3 短名、盘符大小写都落到同一个真实路径），再把斜杠方向统一、按 Windows 规则全部转
 * 小写——同一个目录换一种写法不能算出另一把锁。基目录不存在/读不出（realpath 失败）直接抛错，
 * 调用方照旧零派发。
 */
export function exclusiveLockName(purpose, baseDir, key) {
  const folded = realpathSync.native(resolve(baseDir)).replace(/\\/g, "/");
  const base = process.platform === "win32" ? folded.toLowerCase() : folded;
  const digest = createHash("sha256").update(`${purpose}\n${base}\n${key}`, "utf8").digest("hex");
  return `wao-lock-${digest.slice(0, 32)}`;
}

/**
 * 同一异步流重入判定（唯一一份，两个入口共用）：这条流已经持有 name → 立即报错，
 * 不等满超时。返回这条流当前持有的名字集合（可能 undefined）。
 */
function heldInThisFlowOrThrow(name) {
  const held = heldInThisFlow.getStore();
  if (held?.has(name)) {
    throw new Error(`exclusiveLock: re-entrant acquisition of ${name} in the same async flow`);
  }
  return held;
}

/**
 * 取锁内核（唯一一份）：被占重试 + 预算超时。返回带 release 的句柄。
 * 调用方负责在合适时机 release（withExclusiveLock 在 finally，acquireExclusiveLock 在
 * 返回的释放函数里）。
 *
 * 重入判定**不在**这里：两个入口对"重入"的语义不同（见 withExclusiveLock /
 * acquireExclusiveLock 的注释），由 withExclusiveLock 自己在其 run 作用域内判。
 */
async function acquireHandle(name, { timeoutMs, pollMs }) {
  const start = Date.now();
  for (;;) {
    const handle = await tryExclusiveLock(name);
    if (handle) return handle;
    if (Date.now() - start >= timeoutMs) throw new ExclusiveLockTimeoutError(name);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

/**
 * 独占执行 fn。
 *
 * 重入判定：按异步上下文记（AsyncLocalStorage.run 的作用域正好覆盖回调），回调里再取
 * 同名立即报错，不等满超时；**别的**并发任务（同进程里另一次调用）照常排队等。这种用法
 * 是对的——作用域内的回调确实"这条流正持有它"。
 *
 * @param {string} name exclusiveLockName 给出的锁名
 * @param {() => Promise<any>} fn
 * @param {{timeoutMs?: number, pollMs?: number}} [opts]
 */
export async function withExclusiveLock(name, fn, { timeoutMs = EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS, pollMs = POLL_MS } = {}) {
  const held = heldInThisFlowOrThrow(name);
  const handle = await acquireHandle(name, { timeoutMs, pollMs });
  try {
    return await heldInThisFlow.run(new Set([...(held ?? []), name]), fn);
  } finally {
    await handle.release();
  }
}

/**
 * 取得锁并返回释放函数（回调式 withExclusiveLock 的另一种入口形状）：
 *
 *   const release = await acquireExclusiveLock(name);
 *   try { …临界区… } finally { await release(); }
 *
 * 与 withExclusiveLock 共用同一套取锁/重试/超时代码，但**不做**基于异步上下文的重入
 * 判定，也不调用 AsyncLocalStorage.enterWith。两者差别与原因：
 *   - withExclusiveLock 的标记活在 run 回调的作用域里，作用域结束标记自然消失——用法正确。
 *   - 这个入口是调用者自己的两条语句（取、放），AsyncLocalStorage 只能在 await 之后影响
 *     "当前这条流"，写不回调用者的流；用 enterWith 去补标记会漏给调用者同步安排的其它任务
 *     （它们继承同一个集合对象），于是同一把锁的排队被误报成重入；同时集合副本还会留下
 *     已经释放掉的名字，锁空闲也误报。
 * 所以这里的语义是诚实的排队：**同一调用者重入同一个名字会一直等，等自己的预算耗尽抛
 * ExclusiveLockTimeoutError**。调用方按 try/finally 形状使用（LIFO 释放），不要在持锁期间
 * 再取同一个名字。src/transcript.js 已核实没有这种路径（锁内写出口都直接 appendFile，
 * 不回调公开的 append）。
 *
 * @param {string} name exclusiveLockName 给出的锁名
 * @param {{timeoutMs?: number, pollMs?: number}} [opts]
 * @returns {Promise<() => Promise<void>>} 释放函数（幂等：重复调用不会二次 close 报错）
 */
export async function acquireExclusiveLock(name, { timeoutMs = EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS, pollMs = POLL_MS } = {}) {
  const handle = await acquireHandle(name, { timeoutMs, pollMs });
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await handle.release();
  };
}

/** 此刻锁被别人持有吗（试着取一下再立刻放）。仅供测试与诊断；true = 被持有。 */
export async function probeExclusiveLock(name) {
  const handle = await tryExclusiveLock(name);
  await handle?.release();
  return handle === null;
}
