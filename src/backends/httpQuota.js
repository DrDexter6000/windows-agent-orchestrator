// src/backends/httpQuota.js
//
// HTTP 来源的额度读取（deepseek-acp / zcode / minimax-code 共用）：四个来源一份
// 读取器——请求、失败归类、收口共用一份，各来源只声明地址、鉴权形状与投影，各
// 后端只说用哪个来源、key 取哪个名字：
//   - deepseek-official / synthetic：按 model.providerID 选（deepSeekQuotaContext）；
//   - glm：open.bigmodel.cn 的用量监控接口（无公开文档；Authorization 直接放 key，
//     没有 Bearer）。model.id 以 bigmodel-api/ 开头才有这个数据源；key 固定取
//     ZHIPU_API_KEY（假定与 zcode 登录是同一账号）；zcode 自己的登录在它的私有
//     配置里，不读；
//   - minimax：按车道 env 的 MCODE_REGION 选区（缺省/ cn 用国内站，其它区用国际站），
//     key 取车道的 credentialEnv。
// 全部是一次只读 GET（不跑模型、不花 token、不跟重定向）。读数形状的唯一定义在
// ./quotaRead.js；响应只拷白名单字段，key、响应原文、错误原文都不进读数。

import { createHash } from "node:crypto";

import { forbiddenAgentEnvKey } from "./processBackend.js";
import { isQuotaReading, QUOTA_READ_TIMEOUT_MS, quotaReadingFailed } from "./quotaRead.js";
import { createEnvResolver } from "../application/credentialReadiness.js";

export const QUOTA_SOURCE = "provider-quota-api";

/** GLM 用量接口的 key env 名（经 resolver：进程环境 → Windows 用户环境桥）。 */
export const GLM_KEY_ENV = "ZHIPU_API_KEY";

/** deepseek-acp 车道的 model.providerID 闭集：这个家族以外的值没有数据源。 */
export const DEEPSEEK_QUOTA_SOURCES = Object.freeze(["deepseek-official", "synthetic"]);

const MINIMAX_DEFAULT_REGION = "cn";
const WEEK_MINS = 7 * 24 * 60;
const HOUR_MINS = 60;

const round1 = (n) => Math.round(n * 10) / 10;

function finite(value) {
  const n = typeof value === "string" ? Number.parseFloat(value) : value;
  if (!Number.isFinite(n)) throw new Error("unexpected quota shape");
  return n;
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// ── GLM（bigmodel.cn 用量监控）───────────────────────────────────────────────

/** 窗口长度：unit 3=小时、6=周，乘 number；其它 unit 不认识，长度如实为 null。 */
function glmWindowMins(row) {
  if (row.unit !== 3 && row.unit !== 6) return null;
  if (!Number.isInteger(row.number) || row.number <= 0) throw new Error("unexpected quota shape");
  return row.unit === 3 ? row.number * HOUR_MINS : row.number * WEEK_MINS;
}

/**
 * limits 数组 → 额度项。只取 TOKENS_LIMIT 与 CREDIT_LIMIT（TIME_LIMIT 是联网工具
 * 次数，不是模型额度）；同类行合成一个额度项的多个窗口。percentage 是已用百分比；
 * nextResetTime 是毫秒、可能缺。
 */
function glmLimits(body) {
  const rows = body?.data?.limits;
  if (!Array.isArray(rows)) throw new Error("unexpected quota shape");
  const byType = new Map();
  for (const row of rows) {
    if (!isPlainObject(row)) throw new Error("unexpected quota shape");
    if (row.type !== "TOKENS_LIMIT" && row.type !== "CREDIT_LIMIT") continue;
    if (typeof row.percentage !== "number" || !Number.isFinite(row.percentage)) {
      throw new Error("unexpected quota shape");
    }
    let resetsAt = null;
    if (row.nextResetTime !== undefined && row.nextResetTime !== null) {
      if (!Number.isInteger(row.nextResetTime)) throw new Error("unexpected quota shape");
      resetsAt = Math.floor(row.nextResetTime / 1000);
    }
    if (!byType.has(row.type)) byType.set(row.type, { limitId: row.type, limitName: null, windows: [] });
    byType.get(row.type).windows.push({
      windowMins: glmWindowMins(row),
      usedPercent: row.percentage,
      resetsAt,
      nextRegen: null,
    });
  }
  return { limits: [...byType.values()] };
}

// ── MiniMax（token_plan/remains）─────────────────────────────────────────────

/** 起止时间算窗口长度；重置时刻 = 结束时间。字段缺失/形状不对整次失败。 */
function minimaxWindow({ start, end, remaining }) {
  for (const value of [start, end]) {
    if (!Number.isFinite(value)) throw new Error("unexpected quota shape");
  }
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) throw new Error("unexpected quota shape");
  return {
    windowMins: Math.round((end - start) / 60000),
    usedPercent: 100 - remaining,
    resetsAt: Math.floor(end / 1000),
    nextRegen: null,
  };
}

/** 只取 model_name 为 general 的一项：一个额度项，两个窗口（当期 + 每周）。 */
function minimaxLimits(body) {
  const rows = body?.model_remains;
  if (!Array.isArray(rows)) throw new Error("unexpected quota shape");
  const general = rows.find((row) => isPlainObject(row) && row.model_name === "general");
  if (!general) throw new Error("unexpected quota shape");
  return {
    limits: [{
      limitId: null,
      limitName: null,
      windows: [
        minimaxWindow({ start: general.start_time, end: general.end_time, remaining: general.current_interval_remaining_percent }),
        minimaxWindow({ start: general.weekly_start_time, end: general.weekly_end_time, remaining: general.current_weekly_remaining_percent }),
      ],
    }],
  };
}

// ── 来源闭集：地址、鉴权形状、应答信封检查与投影 ─────────────────────────────

const SOURCES = Object.freeze({
  // 周额度按固定间隔一点点恢复，没有整周重置时刻。响应里的 subscription / search
  // 实测不随用量变化，不取。
  "deepseek-official": {
    url: () => "https://api.deepseek.com/user/balance",
    bearer: true,
    envelopeOk: () => true,
    project: (body) => ({
      ordinaryUsageAllowed: body.is_available,
      balances: body.balance_infos.map(({ currency, total_balance: total }) => ({
        currency, total: finite(total) || 0, // -0 记 0
      })),
    }),
  },
  synthetic: {
    url: () => "https://api.synthetic.new/v2/quotas",
    bearer: true,
    envelopeOk: () => true,
    project: ({ planWeeklyLimit: week }) => ({
      limits: [{
        limitId: "planWeeklyLimit",
        limitName: null,
        windows: [{
          windowMins: WEEK_MINS,
          usedPercent: round1(100 - finite(week.percentRemaining)),
          resetsAt: null,
          nextRegen: { percent: finite(week.nextRegenPercent), at: Math.floor(finite(Date.parse(week.nextRegenAt)) / 1000) },
        }],
      }],
    }),
  },
  glm: {
    url: () => "https://open.bigmodel.cn/api/monitor/usage/quota/limit",
    bearer: false, // 无公开文档的监控接口：Authorization 直接放 key，没有 Bearer
    envelopeOk: (body) => body?.success === true,
    project: glmLimits,
  },
  minimax: {
    url: (region) => (region === MINIMAX_DEFAULT_REGION
      ? "https://www.minimaxi.com/v1/token_plan/remains"
      : "https://api.minimax.io/v1/token_plan/remains"),
    bearer: true,
    envelopeOk: (body) => body?.base_resp?.status_code === 0,
    project: minimaxLimits,
  },
});

/** 车道 env 的 MCODE_REGION：缺省/空 = cn；其它值（trim + 小写）= 国际区。 */
function minimaxRegion(agent) {
  const raw = agent?.env?.MCODE_REGION;
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim().toLowerCase() : MINIMAX_DEFAULT_REGION;
}

/** 共用的上下文构造：来源闭集检查 → 凭据面（与派发同一道检查）→ 作用域键
 *  （来源 + 区域（minimax）+ key 摘要——不含 key 原文）。 */
async function httpQuotaContext(agent, { resolver, source, keyEnv } = {}) {
  const spec = SOURCES[source ?? ""];
  if (!spec) return null;
  // 与派发同一道检查：凭据不得写进车道 agent.env。
  if (forbiddenAgentEnvKey(agent.env) !== null) return { ok: false, reasonCode: "credential_rejected" };
  const name = keyEnv ?? (typeof agent.credentialEnv === "string" && agent.credentialEnv.length > 0
    ? agent.credentialEnv : null);
  if (!name) return { ok: false, reasonCode: "credential_missing" };
  const key = (await resolver.resolve(name)).value;
  if (!key) return { ok: false, reasonCode: "credential_missing" };
  const scopeParts = [source];
  let region;
  if (source === "minimax") {
    region = minimaxRegion(agent);
    scopeParts.push(region);
  }
  scopeParts.push(createHash("sha256").update(key).digest("hex"));
  return { ok: true, source, key, ...(region !== undefined ? { region } : {}), scopeKey: scopeParts.join(":") };
}

/** deepseek-acp：按 model.providerID 选来源，key 取车道的 credentialEnv。 */
export async function deepSeekQuotaContext(agent, { resolver = createEnvResolver() } = {}) {
  const providerID = agent?.model?.providerID;
  if (!DEEPSEEK_QUOTA_SOURCES.includes(providerID ?? "")) return null;
  return httpQuotaContext(agent, { resolver, source: providerID });
}

/** zcode：model.id 以 bigmodel-api/ 开头才有 GLM 数据源；key 固定取 ZHIPU_API_KEY。 */
export async function glmQuotaContext(agent, { resolver = createEnvResolver() } = {}) {
  const modelId = agent?.model?.id;
  if (typeof modelId !== "string" || !modelId.startsWith("bigmodel-api/")) return null;
  return httpQuotaContext(agent, { resolver, source: "glm", keyEnv: GLM_KEY_ENV });
}

/** minimax-code：key 取车道的 credentialEnv；区域取车道 env 的 MCODE_REGION。 */
export async function minimaxQuotaContext(agent, { resolver = createEnvResolver() } = {}) {
  return httpQuotaContext(agent, { resolver, source: "minimax" });
}

/** 读一次额度。从不抛出：失败都是闭集原因码的读数。fetchImpl 是测试注入缝。 */
export async function readHttpQuota({ context, timeoutMs = QUOTA_READ_TIMEOUT_MS, now = Date.now, fetchImpl = fetch }) {
  const failed = (reasonCode) => quotaReadingFailed(reasonCode, new Date(now()).toISOString(), QUOTA_SOURCE);
  const spec = SOURCES[context?.source ?? ""];
  if (!spec) return failed("unexpected_shape");
  const signal = AbortSignal.timeout(timeoutMs);
  let text;
  try {
    const headers = spec.bearer ? { authorization: `Bearer ${context.key}` } : { authorization: context.key };
    const response = await fetchImpl(spec.url(context.region), { headers, redirect: "error", signal });
    if (!response.ok) return failed("http_error");
    text = await response.text();
  } catch {
    return failed(signal.aborted ? "timeout" : "http_error");
  }
  try {
    const body = JSON.parse(text);
    if (spec.envelopeOk(body) !== true) return failed("http_error");
    const reading = { ...failed("unexpected_shape"), status: "ok", reasonCode: null, ...spec.project(body) };
    return isQuotaReading(reading) ? reading : failed("unexpected_shape");
  } catch {
    return failed("unexpected_shape");
  }
}
