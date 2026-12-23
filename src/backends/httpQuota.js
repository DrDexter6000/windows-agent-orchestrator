// src/backends/httpQuota.js
//
// 走 HTTP 的额度来源：每个来源一份地址与投影，请求、失败归类、收口共用。全部是一次只读 GET，
// 不跑模型、不跟重定向。读数形状见 ./quotaRead.js：投影拼错了由 quotaReadingOk 拦下，所以这里
// 不逐字段检查；key、响应原文、错误原文都不进读数。
import { createHash } from "node:crypto";

import { forbiddenAgentEnvKey } from "./processBackend.js";
import { QUOTA_READ_TIMEOUT_MS, quotaReadingFailed, quotaReadingOk, quotaWindow, strictNumber } from "./quotaRead.js";
import { createEnvResolver } from "../application/credentialReadiness.js";

export const QUOTA_SOURCE = "provider-quota-api";

const HOUR = 60;
const WEEK = 7 * 24 * HOUR;
const oneLimit = (windows) => ({ limits: [{ limitId: null, limitName: null, windows }] });

/** 月窗口的长度：按自然月，从重置时刻倒推一个月（UTC）；上一个月没有这一天时
 *  收进它的最后一天（3 月 31 日倒推是 2 月 28/29 日，不溢进 3 月）。 */
const calendarMonthMins = (resetAt) => {
  const reset = new Date(Date.parse(resetAt));
  const back = new Date(Date.UTC(reset.getUTCFullYear(), reset.getUTCMonth() - 1, 1,
    reset.getUTCHours(), reset.getUTCMinutes(), reset.getUTCSeconds(), reset.getUTCMilliseconds()));
  back.setUTCDate(Math.min(reset.getUTCDate(), new Date(Date.UTC(reset.getUTCFullYear(), reset.getUTCMonth(), 0)).getUTCDate()));
  return Math.round((reset.getTime() - back.getTime()) / 60_000);
};

/** 上游没给这一项（没有这个键，或值是 null）就不出这个窗口（缺席≠数坏：给了但数坏了照进投影，由收口拦下）。 */
const given = (mins, used) => (used == null ? null : [mins, used]);

const minimaxSource = (host) => ({
  // 品牌（额度看板的订阅归属）：两个站点同一个 MiniMax 品牌。
  brand: "minimax",
  url: `https://${host}/v1/token_plan/remains`,
  accepted: (body) => body.base_resp.status_code === 0,
  project: ({ model_remains: rows }) => {
    const row = rows.find(({ model_name: name }) => name === "general");
    const windowOf = (start, end, remaining) => quotaWindow(
      Math.round((strictNumber(end) - strictNumber(start)) / 60_000), 100 - strictNumber(remaining), end,
    );
    return oneLimit([
      windowOf(row.start_time, row.end_time, row.current_interval_remaining_percent),
      windowOf(row.weekly_start_time, row.weekly_end_time, row.current_weekly_remaining_percent),
    ]);
  },
});

const SOURCES = Object.freeze({
  "deepseek-official": {
    // 品牌：额度看板的订阅归属（闭集在 application/quotaBoard.js）。
    brand: "deepseek",
    url: "https://api.deepseek.com/user/balance",
    project: (body) => ({
      ordinaryUsageAllowed: body.is_available,
      balances: body.balance_infos.map(({ currency, total_balance: total }) => ({
        currency, total: Number.parseFloat(total) + 0, // -0 记 0
      })),
    }),
  },
  // 周额度按固定间隔一点点恢复，没有整周重置时刻。响应里的 subscription / search
  // 实测不随用量变化，不取。
  synthetic: {
    brand: "synthetic",
    url: "https://api.synthetic.new/v2/quotas",
    project: ({ planWeeklyLimit: week }) => oneLimit([quotaWindow(WEEK, 100 - strictNumber(week.percentRemaining), null, {
      percent: week.nextRegenPercent, at: Math.floor(Date.parse(week.nextRegenAt) / 1000),
    })]),
  },
  // 智谱没有公开文档的用量接口：key 直接放进 Authorization，没有 Bearer。
  "bigmodel.cn": {
    brand: "glm",
    url: "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
    authorization: (key) => key,
    accepted: (body) => body.success === true,
    // TIME_LIMIT 是联网工具次数，不取。unit 3 = 小时、6 = 周，别的没见过。
    project: ({ data }) => oneLimit(data.limits
      .filter(({ type }) => type === "TOKENS_LIMIT" || type === "CREDIT_LIMIT")
      .map((row) => quotaWindow({ 3: HOUR, 6: WEEK }[row.unit] * row.number || null, row.percentage, row.nextResetTime))),
  },
  "minimaxi.com": minimaxSource("www.minimaxi.com"),
  "minimax.io": minimaxSource("api.minimax.io"),
  // 本机的 kimi serve，地址由上下文给。上游给哪个窗口就出哪个（各套餐给的不同，
  // 有的没有周额度）；monthCode 是月总量里的一部分，不取。
  "kimi-serve": {
    brand: "kimi",
    accepted: (body) => body.code === 0,
    project: ({ data: { quota: { usages } } }) => oneLimit([
      given(5 * HOUR, usages.limit5h),
      given(WEEK, usages.limit7d),
      given(calendarMonthMins(usages.monthTotal?.resetAt), usages.monthTotal),
    ].filter((entry) => entry !== null)
      .map(([mins, used]) => quotaWindow(mins, strictNumber(used.usedRatio) * 100, Date.parse(used.resetAt)))),
  },
});

const digest = (text) => createHash("sha256").update(text).digest("hex");

/**
 * HTTP 来源的品牌（额度看板的订阅归属，见各来源的 brand）：闭集外的来源没有品牌，
 * 给 null——读数本身与品牌无关，这里只是看板的归属表。
 */
export function quotaBrandOfSource(source) {
  return SOURCES[source ?? ""]?.brand ?? null;
}

/**
 * 读取上下文：未知来源为 null；凭据面与派发同一道检查；作用域键不含 key 与地址原文。
 * key 取 keyEnv 这个环境变量；kimi 的令牌与地址各车道不同，由 extra 给。
 */
export async function httpQuotaContext(agent, source, keyEnv, { resolver = createEnvResolver() } = {}, extra = {}) {
  if (!Object.hasOwn(SOURCES, source ?? "")) return null;
  if (forbiddenAgentEnvKey(agent.env) !== null) return { ok: false, reasonCode: "credential_rejected" };
  const key = extra.key ?? (keyEnv ? (await resolver.resolve(keyEnv)).value : undefined);
  if (!key) return { ok: false, reasonCode: "credential_missing" };
  return { ok: true, source, key, url: extra.url, scopeKey: `${source}:${digest(`${extra.url}\n${key}`)}` };
}

/** 读一次额度。从不抛出：失败都是闭集原因码的读数。context 由 quotaContext 给出。 */
export async function readHttpQuota({ context, timeoutMs = QUOTA_READ_TIMEOUT_MS, now = Date.now, fetchImpl = fetch }) {
  const failed = (reasonCode) => quotaReadingFailed(reasonCode, new Date(now()).toISOString(), QUOTA_SOURCE);
  const { url, authorization = (key) => `Bearer ${key}`, accepted = () => true, project } = SOURCES[context.source];
  const signal = AbortSignal.timeout(timeoutMs);
  let text;
  try {
    const response = await fetchImpl(context.url ?? url, {
      headers: { authorization: authorization(context.key) }, redirect: "error", signal,
    });
    if (!response.ok) return failed("http_error");
    text = await response.text();
  } catch {
    return failed(signal.aborted ? "timeout" : "http_error");
  }
  try {
    const body = JSON.parse(text);
    return accepted(body) ? quotaReadingOk(project(body), new Date(now()).toISOString(), QUOTA_SOURCE) : failed("http_error");
  } catch {
    return failed("unexpected_shape");
  }
}
