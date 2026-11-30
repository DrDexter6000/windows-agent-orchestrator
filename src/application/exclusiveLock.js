// src/application/exclusiveLock.js
//
// 第 163 批（TD-371）：按名字命名的 Windows 命名管道独占锁。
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
//   - 有连接进来立即 destroy，不往管道里写任何东西；
//   - 同一条异步流里重入同一个名字立即报错（不等满超时）；**别的**并发任务（同进程里另一次
//     调用）照常排队等——所以重入判定按异步上下文记（AsyncLocalStorage），不是全进程一个集合。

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
 * 独占执行 fn。
 * @param {string} name exclusiveLockName 给出的锁名
 * @param {() => Promise<any>} fn
 * @param {{timeoutMs?: number, pollMs?: number}} [opts]
 */
export async function withExclusiveLock(name, fn, { timeoutMs = EXCLUSIVE_LOCK_DEFAULT_TIMEOUT_MS, pollMs = POLL_MS } = {}) {
  const mine = heldInThisFlow.getStore();
  if (mine?.has(name)) {
    throw new Error(`exclusiveLock: re-entrant acquisition of ${name} in the same async flow`);
  }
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
  try {
    return await heldInThisFlow.run(new Set([...(mine ?? []), name]), fn);
  } finally {
    await release(server);
  }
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
