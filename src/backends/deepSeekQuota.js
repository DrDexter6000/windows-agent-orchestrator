// src/backends/deepSeekQuota.js
//
// 第 287 批：deepseek-acp 后端的额度读取面。按生效条目的 model.providerID 选
// 两个固定地址之一，GET + `Authorization: Bearer <凭据>`，用内置 fetch——不起
// 子进程、不跑模型、不花 token。
//
// 硬边界：
//   - 来源按 providerID 闭集选（两个固定地址）；其它 providerID 没有数据源
//    （quotaContext 返回 null）。
//   - 凭据与派发同一套解析：inheritedEnvNames + 传入的 resolver（用户环境桥按
//     名字只读一次）。车道 env 里写凭据形状的键 → credential_rejected（不起
//     请求）；解析不到值 → credential_missing（同样不发请求）。
//   - scopeKey = providerID + key 的 sha256：缓存作用域不含 key 原文。
//   - 请求带超时中止信号；`redirect: "error"`（重定向按失败处理，不跟）。
//   - 只做白名单投影：余额来源拷 balance_infos 的 currency/total_balance，
//     周期窗口来源只取 planWeeklyLimit 的三个字段（subscription/search 实测
//     不计数，不投影）；key、响应原文、错误原文一律不进读数、不打印——读数
//     只有闭集形状，失败只有闭集原因码。
//
// 读数形状的唯一定义在 ./quotaRead.js（运行时中立）。

import { createHash } from "node:crypto";

import { forbiddenAgentEnvKey } from "./processBackend.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed } from "./quotaRead.js";
import { assessWorkerReadiness, createEnvResolver } from "../application/credentialReadiness.js";
import { inheritedEnvNames } from "../envPolicy.js";

/** 额度读数的来源标签。 */
export const QUOTA_SOURCE = "deepseek-acp-quota-api";

/** providerID → 固定地址（闭集：之外的 providerID 没有额度数据源）。 */
const PROVIDER_SOURCES = Object.freeze({
  "deepseek-official": "https://api.deepseek.com/user/balance",
  synthetic: "https://api.synthetic.new/v2/quotas",
});

// 周期窗口：上游 weekly 窗口的固定长度（分钟）。
const WEEKLY_WINDOW_MINS = 10080;
// 响应体上界（字节）：超了按形状不对处理，不做无界读。
const MAX_RESPONSE_BYTES = 64 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** 保留一位小数（投影用的两个百分比都过这里）。 */
const round1 = (n) => Math.round(n * 10) / 10;

// ── 响应 → 读数（白名单投影）──────────────────────────────────────────────────

/** 响应形状与来源对不上。调用方归 unexpected_shape，不部分采纳。 */
export class QuotaShapeError extends Error {}

/** 余额来源：is_available + balance_infos → balances（total 归一成数字，-0 记 0）。 */
export function projectBalance(payload, observedAt) {
  if (!isPlainObject(payload) || typeof payload.is_available !== "boolean" || !Array.isArray(payload.balance_infos)) {
    throw new QuotaShapeError("balance payload");
  }
  const balances = payload.balance_infos.map((entry) => {
    if (!isPlainObject(entry) || typeof entry.currency !== "string" || entry.currency.length === 0
      || typeof entry.total_balance !== "string") {
      throw new QuotaShapeError("balance entry");
    }
    const total = Number(entry.total_balance);
    if (!Number.isFinite(total)) throw new QuotaShapeError("total_balance");
    return { currency: entry.currency, total: total === 0 ? 0 : total };
  });
  return {
    status: "ok",
    reasonCode: null,
    limits: [],
    resetCredits: null,
    ordinaryUsageAllowed: payload.is_available,
    balances,
    observedAt,
    source: QUOTA_SOURCE,
  };
}

/** 周期窗口来源：planWeeklyLimit → 一个 primary 窗口（下次恢复 = nextRegen）。 */
export function projectWeeklyLimit(payload, observedAt) {
  const weekly = isPlainObject(payload) ? payload.planWeeklyLimit : undefined;
  if (!isPlainObject(weekly) || typeof weekly.percentRemaining !== "number" || !Number.isFinite(weekly.percentRemaining)
    || typeof weekly.nextRegenPercent !== "number" || !Number.isFinite(weekly.nextRegenPercent)
    || typeof weekly.nextRegenAt !== "string") {
    throw new QuotaShapeError("planWeeklyLimit");
  }
  const regenMs = Date.parse(weekly.nextRegenAt);
  if (!Number.isFinite(regenMs)) throw new QuotaShapeError("nextRegenAt");
  return {
    status: "ok",
    reasonCode: null,
    limits: [{
      limitId: "planWeeklyLimit",
      limitName: null,
      windows: [{
        kind: "primary",
        windowMins: WEEKLY_WINDOW_MINS,
        usedPercent: round1(100 - weekly.percentRemaining),
        resetsAt: null,
        nextRegen: { percent: round1(weekly.nextRegenPercent), at: Math.floor(regenMs / 1000) },
      }],
    }],
    resetCredits: null,
    ordinaryUsageAllowed: null,
    balances: [],
    observedAt,
    source: QUOTA_SOURCE,
  };
}

const PROJECT_BY_PROVIDER = Object.freeze({
  "deepseek-official": projectBalance,
  synthetic: projectWeeklyLimit,
});

// ── 上下文（凭据与作用域）────────────────────────────────────────────────────

/**
 * 一次额度读取的上下文：凭据值、选定的地址与作用域键。与真实派发同一套凭据
 * 解析（inheritedEnvNames + resolver；deepseek-acp 的凭据通道=registry 声明的
 * credentialEnv）。车道 env 里凭据形状的键走派发同一道检查（credential_rejected）。
 *
 * @param {object} agent 生效条目（normalize 后）
 * @param {object} [opts] { resolver } 本次命令的环境解析器（用户环境桥按名字只读一次）
 * @returns {Promise<{ok:true, scopeKey:string, providerID:string, url:string, key:string}
 *   | {ok:false, reasonCode:"credential_rejected"|"credential_missing"}|null>}
 *   null = 该 providerID 没有额度数据源。
 */
export async function quotaContextFor(agent, { resolver } = {}) {
  if (forbiddenAgentEnvKey(agent?.env) !== null) {
    // 与派发同一道检查：凭据不得写进车道 agent.env。
    return { ok: false, reasonCode: "credential_rejected" };
  }
  const providerID = agent?.model?.providerID;
  const url = typeof providerID === "string" ? PROVIDER_SOURCES[providerID] : undefined;
  if (url === undefined) return null; // 没有数据源：能力面不猜
  try {
    const names = inheritedEnvNames(agent);
    const { resolvedEnv } = await assessWorkerReadiness({
      agent,
      resolver: resolver ?? createEnvResolver(),
      names,
    });
    const key = typeof agent?.credentialEnv === "string" ? resolvedEnv[agent.credentialEnv] : undefined;
    if (typeof key !== "string" || key.length === 0) {
      return { ok: false, reasonCode: "credential_missing" }; // 没有凭据就不发请求
    }
    return {
      ok: true,
      scopeKey: `${providerID}:${createHash("sha256").update(key, "utf8").digest("hex")}`,
      providerID,
      url,
      key,
    };
  } catch {
    // 车道 env 触发拒收（如向下派发豁免标记）或环境解析失败。
    return { ok: false, reasonCode: "credential_missing" };
  }
}

// ── 读取 ─────────────────────────────────────────────────────────────────────

/**
 * 读一次额度：GET 选定地址，2xx 才解析；非 2xx、重定向、网络不通 → http_error，
 * 超时 → timeout，超界/解析不了/字段不对 → unexpected_shape。从不抛出、从不带
 * 原文：一切失败都是闭集原因码的读数。
 *
 * @param {object} input
 * @param {object} input.context    quotaContextFor 的 ok 结果（缓存层传回，与缓存键同源）
 * @param {number} [input.timeoutMs] 一次读取的总预算（发出请求到拿到解析前的响应）
 * @param {() => number} [input.now] 时钟（observedAt 用）
 * @param {Function} [input.fetchImpl] fetch 注入缝（测试不联网；缺省内置 fetch）
 * @returns {Promise<object>} quotaRead.js 闭集形状的读数
 */
export async function readDeepSeekQuota({
  context, timeoutMs = QUOTA_READ_TIMEOUT_MS, now = Date.now, fetchImpl = globalThis.fetch,
}) {
  const observedAt = () => new Date(now()).toISOString();
  const budgetMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : QUOTA_READ_TIMEOUT_MS;
  const project = PROJECT_BY_PROVIDER[context?.providerID];
  if (!project) return noSource(observedAt);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budgetMs);
  try {
    let response;
    try {
      response = await fetchImpl(context.url, {
        method: "GET",
        headers: { authorization: `Bearer ${context.key}` },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) {
        try { response.body?.cancel(); } catch { /* 已断开 */ }
        return quotaReadingFailed("http_error", observedAt(), QUOTA_SOURCE);
      }
      const body = await response.arrayBuffer();
      if (body.byteLength > MAX_RESPONSE_BYTES) {
        return quotaReadingFailed("unexpected_shape", observedAt(), QUOTA_SOURCE);
      }
      let payload;
      try {
        payload = JSON.parse(new TextDecoder().decode(body));
      } catch {
        return quotaReadingFailed("unexpected_shape", observedAt(), QUOTA_SOURCE);
      }
      try {
        return project(payload, observedAt());
      } catch {
        return quotaReadingFailed("unexpected_shape", observedAt(), QUOTA_SOURCE);
      }
    } catch {
      // 请求面失败：超时中止 → timeout；其余（重定向拒绝、网络不通）→ http_error。
      return quotaReadingFailed(controller.signal.aborted ? "timeout" : "http_error", observedAt(), QUOTA_SOURCE);
    }
  } finally {
    clearTimeout(timer);
  }
}

function noSource(observedAt) {
  return {
    status: "no_source",
    reasonCode: null,
    limits: [],
    resetCredits: null,
    ordinaryUsageAllowed: null,
    balances: [],
    observedAt,
    source: null,
  };
}
