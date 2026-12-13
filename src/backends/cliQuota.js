// src/backends/cliQuota.js
//
// 走命令行的额度来源（antigravity-cli / claude-code）：用车道派发的同一套入口与环境起一次命令，
// 有界收 stdout，结束进程树，交给后端的投影。stderr 不接；子进程原文不进读数。
import { compileInvocation } from "./processBackend.js";
import { endChild } from "./codexQuota.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed, quotaReadingOk } from "./quotaRead.js";

const STDOUT_MAX_CHARS = 1024 * 1024;

/**
 * 从不抛出：失败都是闭集原因码的读数。
 *
 * @param {object} backend ProcessBackend 实例
 * @param {object} agent 生效条目
 * @param {object} opts { context, timeoutMs, now }：context 由 quotaContext 给出（childEnv 与 cwd）
 * @param {object} command { source, args, input, env, project(text) → 读数事实 }
 */
export async function readCliQuota(
  backend, agent, { context, timeoutMs = QUOTA_READ_TIMEOUT_MS, now = Date.now },
  { source, args, input = "", env = {}, project },
) {
  const failed = (reasonCode) => quotaReadingFailed(reasonCode, new Date(now()).toISOString(), source);
  let child;
  try {
    const prefix = await backend.resolveInvocationPrefix(agent);
    const compiled = compileInvocation({
      binary: prefix.binary, builtArgs: [...prefix.args, ...args], platform: process.platform,
    });
    child = backend._spawnFn(compiled.binary, compiled.args, {
      cwd: context.cwd,
      env: { ...context.childEnv, ...env },
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      windowsVerbatimArguments: compiled.windowsVerbatimArguments,
    });
  } catch {
    return failed("spawn_failed");
  }
  let started = false;
  let timer;
  let text = "";
  const reasonCode = await new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    child.on("spawn", () => { started = true; });
    child.on("error", () => resolve("spawn_failed"));
    child.on("close", () => resolve(null));
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.length > STDOUT_MAX_CHARS) resolve("unexpected_shape");
    });
    child.stdin.on("error", () => {}); // 子进程先走时写入报 EPIPE，由 close 收口
    child.stdin.end(input);
  });
  clearTimeout(timer);
  await endChild(child, (target) => backend._kill(target), started);
  if (reasonCode !== null) return failed(reasonCode);
  try {
    return quotaReadingOk(project(text), new Date(now()).toISOString(), source);
  } catch {
    return failed("unexpected_shape");
  }
}
