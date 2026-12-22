// src/backends/quotaRead.js
//
// 第 220 批（TD-408 第一刀）：车道额度读数的闭集形状——后端（产出）、应用层缓存
// （消费）与命令层渲染三方共用的唯一定义。运行时中立：这里不出现任何后端身份，
// 也不做 IO。
//
// 形状（闭集）：
//   { status: "ok" | "no_source" | "read_failed", reasonCode: string|null,
//     limits: [{ limitId, limitName, windows: [{ windowMins, usedPercent,
//               resetsAt, nextRegen: { percent, at }|null }] }],
//     resetCredits: number|null, ordinaryUsageAllowed: boolean|null,
//     balances: [{ currency, total }],
//     observedAt: ISO 字符串, source: string|null }
//   - ok：reasonCode=null，limits 按上游额度项列出，source=读到它的数据源；
//     没有窗口重置时刻而只有"下次恢复 N%"的窗口带 nextRegen（at=Unix 秒）；
//     按余额计费的来源带 balances（total 归一成数字，-0 记 0）；
//   - no_source：该车道没有可读的额度数据源——limits/balances 空，其余 null，
//     source=null；
//   - read_failed：reasonCode 取 QUOTA_READ_FAILED_REASONS 之一（credential_rejected =
//     车道 env 里写了凭据形状的键，与派发同一道检查，不起读取；credential_missing =
//     声明的凭据 env 解析不到值；http_error = HTTP 面失败：非 2xx、重定向或网络
//     不通；snapshot_miss = 快照里没有新鲜格，只在借读路径出现，没有发生真读），
//     limits/balances 空，其余 null。
// 结果里没有任何自由文本字段：失败原因只有闭集码，子进程原文与响应原文无处可放。

export const QUOTA_STATUSES = Object.freeze(["ok", "no_source", "read_failed"]);

export const QUOTA_READ_FAILED_REASONS = Object.freeze([
  "timeout", "spawn_failed", "protocol_error", "rpc_error", "unexpected_shape",
  "credential_rejected", "credential_missing", "http_error",
  // snapshot_miss：快照里没有新鲜格，只在借读路径出现（laneQuota.peekLaneQuotaFromSnapshot
  // ——预检只借快照、绝不真读），没有发生真读，所以不是 timeout。
  "snapshot_miss",
]);

/** 一次额度读取的总预算（从起子进程到拿到响应）；超时即结束子进程。 */
export const QUOTA_READ_TIMEOUT_MS = 15_000;

const EMPTY_FACTS = Object.freeze({ limits: [], resetCredits: null, ordinaryUsageAllowed: null, balances: [] });

/** 读失败的读数。不在闭集内的原因码归 unexpected_shape（闭集不漏）。 */
export function quotaReadingFailed(reasonCode, observedAt, source = null) {
  return {
    status: "read_failed",
    reasonCode: QUOTA_READ_FAILED_REASONS.includes(reasonCode) ? reasonCode : "unexpected_shape",
    ...EMPTY_FACTS,
    observedAt,
    source,
  };
}

/**
 * ok 读数。拼出来不是闭集形状、或什么数都没有，就归 unexpected_shape——各来源的投影因此
 * 不用逐字段检查。
 */
export function quotaReadingOk(facts, observedAt, source) {
  const reading = { status: "ok", reasonCode: null, ...EMPTY_FACTS, ...facts, observedAt, source };
  const empty = reading.balances.length === 0 && reading.limits.every((limit) => limit.windows.length === 0);
  return !empty && isQuotaReading(reading) ? reading : quotaReadingFailed("unexpected_shape", observedAt, source);
}

/** 来源给的数不是有限数字就变成 NaN——免得 null 参与运算后成了 0，把坏数据显示成"已用 0%"。 */
export const strictNumber = (value) => (Number.isFinite(value) ? value : NaN);

/** 一个窗口：已用百分比留一位小数；重置时刻收毫秒、存 Unix 秒，来源没给就是 null。 */
export function quotaWindow(windowMins, usedPercent, resetMs = null, nextRegen = null) {
  return {
    windowMins, usedPercent: Math.round(strictNumber(usedPercent) * 10) / 10,
    resetsAt: resetMs === null ? null : Math.floor(strictNumber(resetMs) / 1000), nextRegen,
  };
}

/** 没有数据源的读数。 */
export function noQuotaSource(observedAt) {
  return { status: "no_source", reasonCode: null, ...EMPTY_FACTS, observedAt, source: null };
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNullableInteger = (value) => value === null || Number.isInteger(value);
const isNullableString = (value) => value === null || typeof value === "string";
// 闭集形状是严格的：每个键都要在，也不许多带键（多出来的字段没有归宿，只会外泄）。
// 读数的键集从构造函数派生（与产出侧不会漂）；额度项与窗口各是一个小闭集。
const READING_KEYS = Object.freeze(Object.keys(quotaReadingFailed("timeout", "")));
const LIMIT_KEYS = Object.freeze(["limitId", "limitName", "windows"]);
const WINDOW_KEYS = Object.freeze(["windowMins", "usedPercent", "resetsAt", "nextRegen"]);
const NEXT_REGEN_KEYS = Object.freeze(["percent", "at"]);
const BALANCE_KEYS = Object.freeze(["currency", "total"]);
const hasOnlyKeys = (object, keys) => Object.keys(object).every((key) => keys.includes(key));

const isNextRegen = (nextRegen) => nextRegen === null
  || (isPlainObject(nextRegen) && hasOnlyKeys(nextRegen, NEXT_REGEN_KEYS)
    && typeof nextRegen.percent === "number" && Number.isFinite(nextRegen.percent)
    && typeof nextRegen.at === "number" && Number.isFinite(nextRegen.at));

function isQuotaWindow(window) {
  return isPlainObject(window) && hasOnlyKeys(window, WINDOW_KEYS)
    && (window.windowMins === null || (Number.isInteger(window.windowMins) && window.windowMins > 0))
    && isNullableInteger(window.resetsAt)
    && isNextRegen(window.nextRegen)
    && typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent);
}

/**
 * 值是不是闭集形状的读数（键集严格）。消费侧（应用层）在读取器返回的那一刻用它
 * 收口：不是的一律按 unexpected_shape 的读失败处理——所以不管读取器给出什么，
 * 上层拿到的都是闭集形状，没有自由文本可外泄。
 */
export function isQuotaReading(value) {
  if (!isPlainObject(value) || !hasOnlyKeys(value, READING_KEYS)
    || typeof value.observedAt !== "string" || !Array.isArray(value.limits)) {
    return false;
  }
  switch (value.status) {
    case "ok":
      return value.reasonCode === null
        && value.limits.every((limit) => isPlainObject(limit) && hasOnlyKeys(limit, LIMIT_KEYS)
          && isNullableString(limit.limitId) && isNullableString(limit.limitName)
          && Array.isArray(limit.windows) && limit.windows.every(isQuotaWindow))
        && (value.resetCredits === null || (Number.isInteger(value.resetCredits) && value.resetCredits >= 0))
        && (value.ordinaryUsageAllowed === null || typeof value.ordinaryUsageAllowed === "boolean")
        && Array.isArray(value.balances) && value.balances.every((balance) => isPlainObject(balance)
          && hasOnlyKeys(balance, BALANCE_KEYS) && typeof balance.currency === "string"
          && balance.currency.length > 0 && typeof balance.total === "number" && Number.isFinite(balance.total))
        && typeof value.source === "string";
    case "no_source":
      return value.reasonCode === null && value.limits.length === 0
        && value.resetCredits === null && value.ordinaryUsageAllowed === null
        && Array.isArray(value.balances) && value.balances.length === 0 && value.source === null;
    case "read_failed":
      return QUOTA_READ_FAILED_REASONS.includes(value.reasonCode) && value.limits.length === 0
        && value.resetCredits === null && value.ordinaryUsageAllowed === null
        && Array.isArray(value.balances) && value.balances.length === 0 && isNullableString(value.source);
    default:
      return false;
  }
}

/** 读数里最早的窗口重置/恢复时刻（Unix 毫秒；resetsAt 与 nextRegen.at 都算）；
 *  两者都没有的读数返回 null。 */
export function earliestQuotaResetMs(reading) {
  let earliest = null;
  const consider = (unixSec) => {
    if (!Number.isFinite(unixSec)) return;
    const ms = unixSec * 1000;
    if (earliest === null || ms < earliest) earliest = ms;
  };
  for (const limit of reading?.limits ?? []) {
    for (const window of limit?.windows ?? []) {
      consider(window?.resetsAt);
      consider(window?.nextRegen?.at);
    }
  }
  return earliest;
}
