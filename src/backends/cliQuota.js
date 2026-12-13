// src/backends/cliQuota.js
//
// 起子进程读额度的共用部分（环境、结束），与一次性命令的读法（antigravity-cli / claude-code）：
// 用车道派发的同一套入口与环境起一次命令，有界收 stdout，结束进程树，交给后端的投影。
// stderr 不接；子进程原文不进读数。
import { buildChildEnv, compileInvocation, forbiddenAgentEnvKey } from "./processBackend.js";
import { assessWorkerReadiness, createEnvResolver } from "../application/credentialReadiness.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed, quotaReadingOk } from "./quotaRead.js";

const STDOUT_MAX_CHARS = 1024 * 1024;
// 每种杀法之后等子进程退出的上限。
const END_GRACE_MS = 5_000;

/**
 * 子进程实际会收到的某个环境变量的值（名字大小写不敏感）。
 *
 * Windows：Node 把 env 交给子进程时按名字排序后构造环境块，同名不同大小写只有
 * 排序最前的那一个到达子进程（真子进程实测；测试用假 app-server 观察钉住这一点）。
 * 所以这里按码元序取最小的那个键——缓存键与子进程看到的值因此同源。
 * 其余平台：同名键按插入序后者胜出（与旧行为一致）。
 *
 * @param {Record<string,string>} env 子进程环境
 * @param {string} name 变量名（大写）
 * @param {string} [platform]
 * @returns {string|undefined}
 */
export function childEnvValue(env, name, platform = process.platform) {
  const wanted = name.toUpperCase();
  const keys = Object.keys(env ?? {}).filter((key) => key.toUpperCase() === wanted);
  if (keys.length === 0) return undefined;
  const key = platform === "win32" ? [...keys].sort()[0] : keys[keys.length - 1];
  return env[key];
}

/**
 * 一次额度读取进程的环境与工作目录（codex 与命令行来源共用的起法）：继承名单、
 * 可选变量（CODEX_HOME 等）、凭据解析、构建序都与真实派发同一套（派发前 RunManager
 * 做的是同一件事；含 backend 自己的 runtimeEnv 段，它改变子进程实际使用的登录面
 * ——如 antigravity 的 USERPROFILE/HOME）。读取器按能力把它交给缓存层，缓存键与
 * 真正 spawn 用的环境因此同源。不发 WAO_* 控制变量：这不是 worker 运行。
 *
 * 凭据面：车道 env 里写凭据形状的键时，派发会拒绝（processBackend.spawn 的同一道
 * 检查，forbiddenAgentEnvKey），额度读取也拒绝且不起子进程（credential_rejected）。
 *
 * @param {object} backend ProcessBackend 实例（提供 credentialEnvNames / runtimeEnv）
 * @param {object} agent 生效条目（normalize 后）
 * @param {object} [opts] { resolver } 本次命令的环境解析器（用户环境桥按名字只读一次）
 * @returns {Promise<{ok:true, childEnv:Record<string,string>, cwd:string}
 *   | {ok:false, reasonCode:"spawn_failed"|"credential_rejected"}>}
 */
export async function quotaProcessEnv(backend, agent, { resolver } = {}) {
  if (forbiddenAgentEnvKey(agent?.env) !== null) {
    // 与派发同一道检查：凭据不得写进车道 agent.env（那里的值原样进子进程环境）。
    return { ok: false, reasonCode: "credential_rejected" };
  }
  try {
    const inheritedNames = backend.credentialEnvNames(agent);
    const { resolvedEnv } = await assessWorkerReadiness({
      agent,
      resolver: resolver ?? createEnvResolver(),
      names: inheritedNames,
    });
    const childEnv = buildChildEnv(inheritedNames, agent?.env ?? {}, backend.runtimeEnv?.(agent, {}) ?? {}, resolvedEnv);
    const cwd = typeof agent?.cwd === "string" && agent.cwd.length > 0 ? agent.cwd : process.cwd();
    return { ok: true, childEnv, cwd };
  } catch {
    // 车道 env 触发拒收（如向下派发豁免标记）或环境解析失败：读取进程起不来。
    return { ok: false, reasonCode: "spawn_failed" };
  }
}

/**
 * 结束一次额度读取的子进程：先树杀，到点仍活着就直接杀进程本身，两步都有界地等它真的退出。
 */
export async function endChild(child, killFn, spawnedOk) {
  // 没起来（ENOENT 等）或已经退出：没有可结束的进程。
  if (!spawnedOk || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  for (const kill of [killFn, (target) => target.kill("SIGKILL")]) {
    try { kill(child); } catch { /* 没发出去：下一步兜底 */ }
    let timer;
    await Promise.race([exited, new Promise((resolve) => { timer = setTimeout(resolve, END_GRACE_MS); })]);
    clearTimeout(timer);
    if (child.exitCode !== null || child.signalCode !== null) return;
  }
}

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
  let timer;
  let text = "";
  const reasonCode = await new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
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
  child.stdout.destroy(); // 结束期间不再收
  await endChild(child, (target) => backend._kill(target), child.pid !== undefined);
  if (reasonCode !== null) return failed(reasonCode);
  try {
    return quotaReadingOk(project(text), new Date(now()).toISOString(), source);
  } catch {
    return failed("unexpected_shape");
  }
}
