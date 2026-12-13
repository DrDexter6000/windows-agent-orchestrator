// src/backends/codexQuota.js
//
// 第 220 批（TD-408 第一刀）：codex 额度读取面。codex CLI 自带 app-server
// （`codex app-server`：stdio 上的 JSON-RPC 2.0，一行一条消息），它的
// account/rateLimits/read 请求用 codex 自己的登录向后端查额度——不跑模型、不花 token。
//
// 协议依据：`codex app-server generate-json-schema --out <目录>` 本地生成的
// ClientRequest.json、ClientNotification.json 与 v2/GetAccountRateLimitsResponse.json。
//
// 硬边界：
//   - WAO 只发三条消息：initialize 请求、initialized 通知、account/rateLimits/read
//     请求。不发任何写请求，绝不调用 account/rateLimitResetCredit/consume（会消耗一张
//     重置券），也不应答服务端的反向请求。
//   - codex 的登录刷新不在 WAO 手里：codex 需要刷新登录时可能自行刷新并写回它自己的
//     凭据文件——这与 codex 平时的行为相同。
//   - 不取、不输出 accountId 与 rateLimitUpsell：响应只经白名单投影
//     （projectRateLimits）拷出要的字段，绝不整体透传。
//   - 错误不带原文：读数里没有自由文本字段，只有闭集原因码
//     （QUOTA_READ_FAILED_REASONS）；stderr 不读、不留（stdio 的 stderr 是 "ignore"）。
//   - 拿到响应（或超时、出错）后立刻结束子进程：树杀 + 有界等待退出。
//
// 已知局限：app-server 在被结束之前自己退出时，它拉起的孙进程可能留在系统里——本模块
// 只保证结束我们这次 spawn 的进程树（外加结束流程里的直接 SIGKILL 兜底），不追这种
// 自行退出后的残留。
//
// 读数形状的唯一定义在 ./quotaRead.js（运行时中立）。

import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

import { childEnvValue, endChild, quotaProcessEnv } from "./cliQuota.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed } from "./quotaRead.js";
import { WAO_VERSION } from "../version.js";

/** 额度读数的来源标签。 */
export const QUOTA_SOURCE = "codex-app-server";

/** 额度读取用的 codex 子命令：接在车道配置的可执行文件与 prependArgs 之后。 */
export const APP_SERVER_SUBCOMMAND = "app-server";

const INITIALIZE_METHOD = "initialize";
const INITIALIZED_NOTIFICATION = "initialized";
const RATE_LIMITS_METHOD = "account/rateLimits/read";
// params 只发这一个键：跳过重置券明细查询，响应仍带可用数量。同一结构里的
// supportsLunaReserve 会让后端记录实验曝光，额度读取面不发它。
const RATE_LIMITS_PARAMS = Object.freeze({ excludeResetCreditDetails: true });
const CLIENT_INFO = Object.freeze({ name: "wao", version: WAO_VERSION });
const CODEX_HOME_ENV = "CODEX_HOME";
// limitId / limitName 来自网络、会进终端与 JSON：给个长度上界。
const LABEL_MAX_CHARS = 120;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function clip(text) {
  return text.length <= LABEL_MAX_CHARS ? text : text.slice(0, LABEL_MAX_CHARS);
}

// ── 响应 → 读数（白名单投影）──────────────────────────────────────────────────

// 快照里的窗口槽位（协议事实）：5 小时窗在前、每周窗在后，顺序即投影顺序。
const RATE_LIMIT_WINDOW_KEYS = Object.freeze(["primary", "secondary"]);

/** 响应形状与协议对不上。调用方归 unexpected_shape，不部分采纳。 */
export class QuotaShapeError extends Error {}

/** limitId / limitName：可空；非空必须是字符串；超长截断。 */
function label(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new QuotaShapeError("limit label");
  return clip(value);
}

/** 窗口里可空的整数字段（windowDurationMins / resetsAt）。 */
function nullableInteger(value) {
  if (value === null || value === undefined) return null;
  if (!Number.isInteger(value)) throw new QuotaShapeError("window field");
  return value;
}

function projectWindow(raw) {
  if (!isPlainObject(raw) || typeof raw.usedPercent !== "number" || !Number.isFinite(raw.usedPercent)) {
    throw new QuotaShapeError("window");
  }
  return {
    windowMins: nullableInteger(raw.windowDurationMins),
    usedPercent: raw.usedPercent,
    resetsAt: nullableInteger(raw.resetsAt),
    nextRegen: null, // codex 侧没有"下次恢复"通道：如实为 null（闭集键必须都在）
  };
}

function projectLimit(mapKey, snapshot) {
  if (!isPlainObject(snapshot)) throw new QuotaShapeError("rate limit snapshot");
  const windows = [];
  for (const slot of RATE_LIMIT_WINDOW_KEYS) {
    const raw = snapshot[slot];
    if (raw === null || raw === undefined) continue;
    windows.push(projectWindow(raw));
  }
  return {
    limitId: label(snapshot.limitId) ?? (mapKey === null ? null : clip(String(mapKey))),
    limitName: label(snapshot.limitName),
    windows,
  };
}

/** 额度项清单：优先多桶视图 rateLimitsByLimitId，没有（缺席/空）才退回单桶 rateLimits。 */
function pickSnapshots(result) {
  const byId = result.rateLimitsByLimitId;
  if (byId !== null && byId !== undefined) {
    if (!isPlainObject(byId)) throw new QuotaShapeError("rateLimitsByLimitId");
    const entries = Object.entries(byId);
    for (const [, snapshot] of entries) {
      if (!isPlainObject(snapshot)) throw new QuotaShapeError("rateLimitsByLimitId entry");
    }
    if (entries.length > 0) return entries;
  }
  if (!isPlainObject(result.rateLimits)) throw new QuotaShapeError("rateLimits");
  return [[null, result.rateLimits]];
}

/**
 * account/rateLimits/read 的 result → ok 读数。只拷白名单字段（accountId、
 * rateLimitUpsell 等一概不带）；任一处的类型与协议对不上就整次判为
 * QuotaShapeError，不部分采纳。
 */
export function projectRateLimits(result, observedAt) {
  if (!isPlainObject(result)) throw new QuotaShapeError("result");
  const limits = pickSnapshots(result).map(([mapKey, snapshot]) => projectLimit(mapKey, snapshot));
  const credits = result.rateLimitResetCredits;
  if (credits !== null && credits !== undefined) {
    if (!isPlainObject(credits) || !Number.isInteger(credits.availableCount) || credits.availableCount < 0) {
      throw new QuotaShapeError("rateLimitResetCredits");
    }
  }
  if (result.ordinaryUsageAllowed !== null && result.ordinaryUsageAllowed !== undefined
    && typeof result.ordinaryUsageAllowed !== "boolean") {
    throw new QuotaShapeError("ordinaryUsageAllowed");
  }
  return {
    status: "ok",
    reasonCode: null,
    limits,
    resetCredits: isPlainObject(credits) ? credits.availableCount : null,
    ordinaryUsageAllowed: typeof result.ordinaryUsageAllowed === "boolean"
      ? result.ordinaryUsageAllowed : null,
    balances: [], // codex 侧没有余额通道：如实为空（闭集键必须都在）
    observedAt,
    source: QUOTA_SOURCE,
  };
}

// ── 登录作用域 ────────────────────────────────────────────────────────────────

/**
 * 登录作用域键：子进程实际收到的 CODEX_HOME 的规范化绝对路径。没设时用默认值
 * <主目录>/.codex（与 mcpWorkspaceActivation 的用户级注册同一口径）。相对路径按
 * **子进程的 cwd** 解析（子进程就是这么解析的，不是按 WAO 进程的 cwd）；Windows 下
 * 大小写与尾斜杠归一——同一个目录不因写法不同分裂成两个作用域。
 *
 * @param {Record<string,string>} childEnv 即将交给子进程的那份环境
 * @param {object} [opts]
 * @param {() => string} [opts.homedir]
 * @param {string} [opts.platform]
 * @param {string} [opts.cwd] 子进程的工作目录（相对路径的解析基准）
 */
export function quotaScopeKey(childEnv, {
  homedir: homeDir = homedir, platform = process.platform, cwd = process.cwd(),
} = {}) {
  const value = childEnvValue(childEnv, CODEX_HOME_ENV, platform);
  const effective = typeof value === "string" && value.length > 0 ? value : path.join(homeDir(), ".codex");
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const absolute = pathApi.resolve(cwd, effective);
  const trimmed = absolute.replace(/[\\/]+$/, "");
  const root = pathApi.parse(absolute).root;
  const canonical = trimmed.length > root.length ? trimmed : absolute;
  return platform === "win32" ? canonical.toLowerCase() : canonical;
}

/**
 * codex 登录作用域版：环境 + cwd + CODEX_HOME 登录作用域键（作用域键从**即将交给
 * 子进程的同一份 env 与 cwd** 派生，相对路径按子进程 cwd 解析，缓存层因此不可能与
 * 真正 spawn 用的环境不同源）。
 *
 * @param {object} backend ProcessBackend 实例
 * @param {object} agent 生效条目（normalize 后）
 * @param {object} [opts] { resolver }
 * @returns {Promise<{ok:true, scopeKey:string, childEnv:Record<string,string>, cwd:string}
 *   | {ok:false, reasonCode:"spawn_failed"|"credential_rejected"}>}
 */
export async function quotaContextFor(backend, agent, opts = {}) {
  const base = await quotaProcessEnv(backend, agent, opts);
  return base.ok ? { ...base, scopeKey: quotaScopeKey(base.childEnv, { cwd: base.cwd }) } : base;
}

// ── 一次性会话 ────────────────────────────────────────────────────────────────

/**
 * 起一次 codex app-server，握手后读一次额度，然后结束子进程。
 * 从不抛出、从不带原文：一切失败都是闭集原因码的读数。
 *
 * @param {object} input
 * @param {{ binary: string, args: string[], windowsVerbatimArguments: boolean }} input.compiled
 *   compileInvocation 的结果（车道入口 + app-server 子命令）
 * @param {Record<string, string>} input.childEnv  quotaContextFor 构建的子进程环境
 * @param {string} input.cwd
 * @param {number} [input.timeoutMs]  一次读取的总预算（起进程到拿到响应）
 * @param {Function} [input.spawnFn]
 * @param {Function} [input.killFn]   结束子进程的树杀（缺省直接杀进程）
 * @param {() => number} [input.now]  时钟（observedAt 用）
 * @returns {Promise<object>} ok / read_failed 读数（quotaRead.js 的闭集形状）
 */
export async function readCodexQuota({
  compiled, childEnv, cwd, timeoutMs = QUOTA_READ_TIMEOUT_MS, spawnFn = spawn,
  killFn = (child) => child.kill("SIGKILL"), now = Date.now,
}) {
  const observedAt = () => new Date(now()).toISOString();
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : QUOTA_READ_TIMEOUT_MS;
  let child;
  try {
    child = spawnFn(compiled.binary, compiled.args, {
      cwd,
      // stderr 直接丢弃：它没人消费，接成管道就会被写满的子进程卡到超时；这里的
      // 读数也从不带 stderr 原文。stdin/stdout 是 JSON-RPC 通道。
      stdio: ["pipe", "pipe", "ignore"],
      windowsHide: true,
      windowsVerbatimArguments: compiled.windowsVerbatimArguments,
      env: childEnv,
    });
  } catch {
    return quotaReadingFailed("spawn_failed", observedAt(), QUOTA_SOURCE);
  }
  if (!child.stdout || !child.stdin) {
    // 注入的假 spawn 没给 stdio 管道：读不了。真进程就顺手结束掉，不留活的。
    try { child.kill("SIGKILL"); } catch { /* 没起来或已退出 */ }
    return quotaReadingFailed("spawn_failed", observedAt(), QUOTA_SOURCE);
  }

  let settled = false;
  let spawnedOk = false;
  let nextId = 0;
  const waiters = new Map(); // String(id) → { onResult }
  let resolveDone;
  const done = new Promise((res) => { resolveDone = res; });
  const settle = (reading) => {
    if (settled) return;
    settled = true;
    resolveDone(reading);
  };
  const failWith = (reasonCode) => settle(quotaReadingFailed(reasonCode, observedAt(), QUOTA_SOURCE));

  const onLine = (line) => {
    if (settled || line.trim().length === 0) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return; // 不是 JSON 的行：不是给我们的应答（启动横幅之类），不靠它判对错
    }
    if (!isPlainObject(frame)) return;
    // 通知、服务端反向请求（带 method 又带 id）、无 id 的帧、陌生 id 的应答：
    // 一律不理，也不应答——这是一次性会话，读完就走。
    if (typeof frame.method === "string" || !Object.hasOwn(frame, "id")) return;
    const waiter = waiters.get(String(frame.id));
    if (!waiter) return;
    waiters.delete(String(frame.id));
    const hasResult = Object.hasOwn(frame, "result");
    const hasError = Object.hasOwn(frame, "error");
    if (hasResult === hasError) {
      failWith("protocol_error"); // 应答必须恰有 result 或 error 之一
      return;
    }
    if (hasError) {
      failWith("rpc_error");
      return;
    }
    waiter.onResult(frame.result);
  };
  const onChildError = () => failWith("spawn_failed");
  const onChildSpawn = () => { spawnedOk = true; };
  // 传输关了而响应未到（子进程退出、stdout 先结束）：协议面没走完，不必等到超时。
  const onTransportClosed = () => failWith("protocol_error");
  // 子进程先走时写入会报 EPIPE：那次退出由 close 收口，这里只保证本进程不崩。
  const onStdinError = () => {};

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on("line", onLine);
  lines.once("close", onTransportClosed);
  child.on("error", onChildError);
  child.on("spawn", onChildSpawn);
  child.on("close", onTransportClosed);
  child.stdin.on("error", onStdinError);
  const timer = setTimeout(() => failWith("timeout"), budgetMs);

  const write = (frame) => new Promise((resolve, reject) => {
    child.stdin.write(`${JSON.stringify(frame)}\n`, (error) => (error ? reject(error) : resolve()));
  });
  const request = (method, params, accept) => new Promise((resolve, reject) => {
    nextId += 1;
    waiters.set(String(nextId), {
      onResult: (result) => (accept(result) ? resolve(result) : reject(new QuotaShapeError(method))),
    });
    write({ id: nextId, method, params }).catch(reject);
  });

  (async () => {
    try {
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      await request(INITIALIZE_METHOD, { clientInfo: CLIENT_INFO }, isPlainObject);
      await write({ method: INITIALIZED_NOTIFICATION });
      const limits = await request(RATE_LIMITS_METHOD, RATE_LIMITS_PARAMS, () => true);
      settle(projectRateLimits(limits, observedAt()));
    } catch (error) {
      if (settled) return;
      settle(quotaReadingFailed(error instanceof QuotaShapeError ? "unexpected_shape" : "protocol_error",
        observedAt(), QUOTA_SOURCE));
    }
  })();

  try {
    return await done;
  } finally {
    clearTimeout(timer);
    lines.removeListener("line", onLine);
    lines.removeListener("close", onTransportClosed);
    lines.close();
    child.removeListener("close", onTransportClosed);
    // child 的 error / stdin 的 error 监听留着：结束子进程期间再冒出错误事件，
    // 没有监听就是未捕获异常；settle 已完成，它们现在只是空操作。
    await endChild(child, killFn, spawnedOk);
  }
}
