// src/backends/deepSeekQuota.js
//
// deepseek-acp 后端的额度读取（`wao lanes --quota`）：按 model.providerID 选一个固定地址，
// 用车道自己的凭据发一次只读 GET（不跑模型、不花 token、不跟重定向）。其它 providerID 没有
// 数据源。读数形状的唯一定义在 ./quotaRead.js；响应只拷白名单字段，key、响应原文、错误原文
// 都不进读数。

import { createHash } from "node:crypto";

import { forbiddenAgentEnvKey } from "./processBackend.js";
import { isQuotaReading, QUOTA_READ_TIMEOUT_MS, quotaReadingFailed } from "./quotaRead.js";
import { createEnvResolver } from "../application/credentialReadiness.js";

export const QUOTA_SOURCE = "provider-quota-api";

const WEEK_MINS = 7 * 24 * 60;
const MAX_RESPONSE_CHARS = 64 * 1024;

const round1 = (n) => Math.round(n * 10) / 10;

function finite(value) {
  const n = typeof value === "string" ? Number.parseFloat(value) : value;
  if (!Number.isFinite(n)) throw new Error("unexpected quota shape");
  return n;
}

// providerID → 固定地址 + 响应里要的字段。字段不对就抛，调用方归 unexpected_shape。
const SOURCES = Object.freeze({
  "deepseek-official": {
    url: "https://api.deepseek.com/user/balance",
    project: (body) => ({
      ordinaryUsageAllowed: body.is_available,
      balances: body.balance_infos.map(({ currency, total_balance: total }) => ({
        currency, total: finite(total) || 0, // -0 记 0
      })),
    }),
  },
  // 周额度按固定间隔一点点恢复，没有整周重置时刻。响应里的 subscription / search 实测不随
  // 用量变化，不取。
  synthetic: {
    url: "https://api.synthetic.new/v2/quotas",
    project: ({ planWeeklyLimit: week }) => ({
      limits: [{
        limitId: "planWeeklyLimit",
        limitName: null,
        windows: [{
          kind: "primary",
          windowMins: WEEK_MINS,
          usedPercent: round1(100 - finite(week.percentRemaining)),
          resetsAt: null,
          nextRegen: { percent: finite(week.nextRegenPercent), at: Math.floor(finite(Date.parse(week.nextRegenAt)) / 1000) },
        }],
      }],
    }),
  },
});

/** 读取上下文：地址、凭据与作用域键（不含 key 原文）。null = 该 providerID 没有数据源。 */
export async function quotaContextFor(agent, { resolver = createEnvResolver() } = {}) {
  const providerID = agent?.model?.providerID;
  if (!Object.hasOwn(SOURCES, providerID ?? "")) return null;
  // 与派发同一道检查：凭据不得写进车道 agent.env。
  if (forbiddenAgentEnvKey(agent.env) !== null) return { ok: false, reasonCode: "credential_rejected" };
  const key = agent.credentialEnv ? (await resolver.resolve(agent.credentialEnv)).value : null;
  if (!key) return { ok: false, reasonCode: "credential_missing" };
  return { ok: true, providerID, key, scopeKey: `${providerID}:${createHash("sha256").update(key).digest("hex")}` };
}

/** 读一次额度。从不抛出：失败都是闭集原因码的读数。fetchImpl 是测试注入缝。 */
export async function readProviderQuota({ context, timeoutMs = QUOTA_READ_TIMEOUT_MS, now = Date.now, fetchImpl = fetch }) {
  const failed = (reasonCode) => quotaReadingFailed(reasonCode, new Date(now()).toISOString(), QUOTA_SOURCE);
  const { url, project } = SOURCES[context.providerID];
  const signal = AbortSignal.timeout(timeoutMs);
  let text;
  try {
    const response = await fetchImpl(url, { headers: { authorization: `Bearer ${context.key}` }, redirect: "error", signal });
    if (!response.ok) return failed("http_error");
    text = await response.text();
  } catch {
    return failed(signal.aborted ? "timeout" : "http_error");
  }
  if (text.length > MAX_RESPONSE_CHARS) return failed("unexpected_shape");
  try {
    const reading = { ...failed("unexpected_shape"), status: "ok", reasonCode: null, ...project(JSON.parse(text)) };
    return isQuotaReading(reading) ? reading : failed("unexpected_shape");
  } catch {
    return failed("unexpected_shape");
  }
}
