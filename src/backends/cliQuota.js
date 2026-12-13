// src/backends/cliQuota.js
//
// 命令行来源的额度读取（antigravity-cli / claude-code 共用）：起一次子命令、有界收
// stdout、超时结束进程树（结束办法与 codexQuota.js 的 endChild 共用一份），stdout
// 交给后端给的投影函数。可执行文件与环境用后端真实派发的同一套解析
// （codexQuota.quotaProcessEnv / resolveInvocationPrefix / compileInvocation）。
// stderr 不读、不留（stdio 的 stderr 是 "ignore"）。读数形状的唯一定义在
// ./quotaRead.js；子进程原文不进读数。

import { spawn } from "node:child_process";

import { endChild } from "./codexQuota.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed } from "./quotaRead.js";

export const ANTIGRAVITY_QUOTA_SOURCE = "antigravity-usage";
export const CLAUDE_QUOTA_SOURCE = "claude-rate-limit-event";

// stdout 收集上限：这里的应答都是一次性的小 JSON / 短事件流；超限说明来的不是预期
// 形状，收口为形状不对并结束子进程（不让失控输出涨到超时）。
const STDOUT_MAX_CHARS = 10 * 1024 * 1024;

/** 环境里某个名字的值（大小写不敏感；Windows 下同名不同大小写的键只有排序最前的
 *  那个会真正到达子进程，这里与该口径一致）。 */
export function envValueIgnoreCase(env, name) {
  const key = Object.keys(env ?? {}).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * 起一次命令、有界收 stdout，结束后把 stdout 交给 project 投影成 ok 读数。
 * 从不抛出、从不带原文：一切失败都是闭集原因码的读数。
 *
 * @param {object} input
 * @param {{ binary: string, args: string[], windowsVerbatimArguments: boolean }} input.compiled
 *   compileInvocation 的结果（车道入口 + 额度子命令）
 * @param {Record<string,string>} input.childEnv  quotaProcessEnv 构建的子进程环境
 * @param {string} input.cwd
 * @param {string} input.source  数据源标签（进读数的 source 字段）
 * @param {(text: string, observedAt: string) => object} input.project
 *   stdout → ok 读数；形状不对就抛（归 unexpected_shape）
 * @param {string|null} [input.stdinText]  写给 stdin 的内容（写完即关闭）
 * @param {number} [input.timeoutMs]  一次读取的总预算（起进程到拿到响应）
 * @param {Function} [input.spawnFn]
 * @param {Function} [input.killFn]   结束子进程的树杀（缺省直接杀进程）
 * @param {() => number} [input.now]  时钟（observedAt 用）
 * @returns {Promise<object>} ok / read_failed 读数（quotaRead.js 的闭集形状）
 */
export async function readCliQuota({
  compiled, childEnv, cwd, source, project, stdinText = null,
  timeoutMs = QUOTA_READ_TIMEOUT_MS, spawnFn = spawn,
  killFn = (child) => child.kill("SIGKILL"), now = Date.now,
}) {
  const observedAt = () => new Date(now()).toISOString();
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : QUOTA_READ_TIMEOUT_MS;
  let child;
  try {
    child = spawnFn(compiled.binary, compiled.args, {
      cwd,
      // stderr 直接丢弃：它没人消费，接成管道就会被写满的子进程卡到超时；这里的
      // 读数也从不带 stderr 原文。
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      windowsVerbatimArguments: compiled.windowsVerbatimArguments,
      env: childEnv,
    });
  } catch {
    return quotaReadingFailed("spawn_failed", observedAt(), source);
  }
  if (!child.stdout || !child.stdin) {
    // 注入的假 spawn 没给 stdio 管道：读不了。真进程就顺手结束掉，不留活的。
    try { child.kill("SIGKILL"); } catch { /* 没起来或已退出 */ }
    return quotaReadingFailed("spawn_failed", observedAt(), source);
  }

  let settled = false;
  let spawnedOk = false;
  let text = "";
  let resolveDone;
  const done = new Promise((res) => { resolveDone = res; });
  const settle = (reading) => {
    if (settled) return;
    settled = true;
    resolveDone(reading);
  };
  const failWith = (reasonCode) => settle(quotaReadingFailed(reasonCode, observedAt(), source));
  const onStdout = (chunk) => {
    if (settled) return;
    text += chunk.toString("utf8");
    if (text.length > STDOUT_MAX_CHARS) {
      text = "";
      failWith("unexpected_shape"); // 超限 = 不是预期的小应答；finally 里结束子进程
    }
  };
  // 进程退出（stdout 关完）才投影：正常路径在这里收口；超时/溢出已在别处 settle，
  // 这里是空操作。
  const onClose = () => {
    if (settled) return;
    try {
      settle(project(text, observedAt()));
    } catch {
      failWith("unexpected_shape");
    }
  };
  const onChildError = () => failWith("spawn_failed");
  const onChildSpawn = () => { spawnedOk = true; };
  // 子进程先走时写入会报 EPIPE：那次退出由 close 收口，这里只保证本进程不崩。
  const onStdinError = () => {};

  child.on("error", onChildError);
  child.on("spawn", onChildSpawn);
  child.stdout.on("data", onStdout);
  child.on("close", onClose);
  child.stdin.on("error", onStdinError);
  const timer = setTimeout(() => failWith("timeout"), budgetMs);
  try {
    child.stdin.end(stdinText === null ? undefined : stdinText);
  } catch { /* 写不进去由 close/timeout 收口 */ }

  try {
    return await done;
  } finally {
    clearTimeout(timer);
    child.stdout.removeListener("data", onStdout);
    child.removeListener("close", onClose);
    // child 的 error / stdin 的 error 监听留着：结束子进程期间再冒出错误事件，
    // 没有监听就是未捕获异常；settle 已完成，它们现在只是空操作。
    await endChild(child, killFn, spawnedOk);
  }
}
