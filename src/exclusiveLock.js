// src/exclusiveLock.js
//
// 第 163 批（TD-371）：按名字命名的 Windows 命名管道独占锁。
// 归属 **shared**（第 187 批，TD-398 第二步）：只依赖 node 内建模块、零相对出边，被
// adapters/application/core/backends 各层消费——最底层的叶子工具。上一批（第 186 批）
// 它放在 core（当时消费方是 core 的 transcript.js）；本批迁 kimi 启动锁需要 backends
// 直接消费它（backends 在 core 之下，core 不能上向 import），故归 shared：
// docs/02-architecture.md §1.1 的 shared 清单与 test/isolation-infra/layering.test.js 的
// SHARED_MEMBERS 同步登记。src/application/exclusiveLock.js 保留为兼容再导出（下向，合法）。
//
// 为什么不用锁文件：靠"删路径来接管"的锁修不干净——两个进程同时接管同一把死锁时，后到的会
// 删掉先到者刚建的新锁，两边都进了临界区。命名管道没有这个问题：同一个管道名上只有一个监
// 听者能成功（第二个拿到 EADDRINUSE，同进程、跨进程都一样）；持有进程退出或被杀，系统自动
// 释放；`close()` 之后可以立刻再次取得。没有锁文件，也就没有"锁目录被换成联接点""残锁""陈
// 旧判定"这些问题。
//
// 约定：
//   - 管道名 = `wao-lock-<sha256(用途 + 基目录真实路径(小写) + 键) 前 32 位>`（exclusiveLockName）；
//   - 拿到 EADDRINUSE 就按间隔重试，到期抛 ExclusiveLockTimeoutError（调用方照旧零派发）；
//   - 有连接进来立即 destroy，不往管道里写任何东西。
//
// 两个入口共用同一套监听/重试/超时/释放代码，但重入语义不同（原因见各自注释）：
//   - withExclusiveLock(name, fn, opts) —— 回调式；重入判定在其 AsyncLocalStorage.run
//     作用域内：回调里再取同名立即报错，别的并发任务照常排队；
//   - acquireExclusiveLock(name, opts)  —— 取得后返回释放函数（try/finally 形状）；**不做**
//     基于异步上下文的重入判定（标记写不回调用者的流，enterWith 反向会误报），同一调用者
//     重入同名 = 正常排队，等预算耗尽抛超时。

import net from "node:net";
import { createHash } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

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
 * 锁名：用途 + 基目录 + 键 的 sha256 前 32 位。原始路径/键不进管道名。基目录先 realpath.native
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

const pipePath = (name) => `\\\\.\\pipe\\${name}`;

function tryAcquire(path) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer((socket) => socket.destroy());
    const onError = (error) => {
      server.removeListener("listening", onListening);
      rejectPromise(error);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      server.on("error", () => {});
      server.unref();
      resolvePromise(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(path);
  });
}

const release = (server) => new Promise((resolvePromise) => server.close(() => resolvePromise()));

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
 * 取锁内核（唯一一份）：EADDRINUSE 重试 + 预算超时。返回已监听的 server。
 * 调用方负责在合适时机 close（withExclusiveLock 在 finally，acquireExclusiveLock 在
 * 返回的释放函数里）。
 *
 * 重入判定**不在**这里：两个入口对"重入"的语义不同（见 withExclusiveLock /
 * acquireExclusiveLock 的注释），由 withExclusiveLock 自己在其 run 作用域内判。
 */
async function acquireServer(name, { timeoutMs, pollMs }) {
  const path = pipePath(name);
  const start = Date.now();
  let server;
  for (;;) {
    try {
      server = await tryAcquire(path);
      break;
    } catch (error) {
      if (error?.code !== "EADDRINUSE") throw error;
      if (Date.now() - start >= timeoutMs) throw new ExclusiveLockTimeoutError(name);
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
  return server;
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
  const server = await acquireServer(name, { timeoutMs, pollMs });
  try {
    return await heldInThisFlow.run(new Set([...(held ?? []), name]), fn);
  } finally {
    await release(server);
  }
}

/**
 * 取得锁并返回释放函数（回调式 withExclusiveLock 的另一种入口形状）：
 *
 *   const release = await acquireExclusiveLock(name);
 *   try { …临界区… } finally { await release(); }
 *
 * 与 withExclusiveLock 共用同一套监听/重试/超时代码，但**不做**基于异步上下文的重入
 * 判定，也不调用 AsyncLocalStorage.enterWith。两者差别与原因：
 *   - withExclusiveLock 的标记活在 run 回调的作用域里，作用域结束标记自然消失——用法正确。
 *   - 这个入口是调用者自己的两条语句（取、放），AsyncLocalStorage 只能在 await 之后影响
 *     "当前这条流"，写不回调用者的流；用 enterWith 去补标记会漏给调用者同步安排的其它任务
 *     （它们继承同一个集合对象），于是同一把锁的排队被误报成重入；同时集合副本还会留下
 *     已经释放掉的名字，管道空闲也误报。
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
  const server = await acquireServer(name, { timeoutMs, pollMs });
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await release(server);
  };
}

/** 此刻锁被别人持有吗（试着取一下再立刻放）。仅供测试与诊断；true = 被持有。 */
export async function probeExclusiveLock(name) {
  try {
    await release(await tryAcquire(pipePath(name)));
    return false;
  } catch (error) {
    if (error?.code === "EADDRINUSE") return true;
    throw error;
  }
}
