// src/application/laneQuota.js
//
// 第 220 批（TD-408 第一刀）：车道额度的进程内缓存与读取服务（`wao lanes --quota`
// 的数据面；渲染在命令层，lanesView 保持纯函数不碰额度）。
//
// 谁读、读哪个登录：
//   - 只读接线有效（wired）且有生效条目的车道——与认证/就绪探测同一个门。未接线、
//     条目无效、后端没有额度读取能力（factory 的 quotaReaderFor 给 null）的车道
//     都是 no_source，不去起任何进程。
//   - 读取器按能力查询拿到（quotaReaderFor），本模块不出现后端身份串、不按运行时
//     名分支。
//
// 缓存：
//   - 键 = 来源 + 登录作用域（读取器的 scopeOf 给出；codex 是生效 CODEX_HOME 的
//     规范化路径）。不按车道名、也不按额度池名——共用一份订阅的两条车道落在同一
//     个作用域上，自然只读一次。
//   - 同键并发合并成一次读取（在途的 Promise 共用）。
//   - ok 读数缓存 5 分钟，但到读数里最早的 resetsAt 提前失效；重置时刻已过的读数
//     不缓存。
//   - 失败与无数据源不缓存。
//   - 模块级单例 processQuotaCache 供命令层缺省使用；测试可注入独立的缓存。
//
// 本模块的上层契约：从不因为读额度而抛出——每条车道都拿到 quotaRead.js 闭集
// 形状的读数，命令层的其余输出与退出码不受影响。

import { quotaReaderFor } from "../backends/factory.js";
import { earliestQuotaResetMs, isQuotaReading, noQuotaSource, quotaReadingFailed } from "../backends/quotaRead.js";
import { createEnvResolver } from "./credentialReadiness.js";

/** ok 读数的缓存上限；最早的 resetsAt 更早时以它为准。 */
export const QUOTA_CACHE_TTL_MS = 5 * 60_000;

/** 缓存键：来源与作用域都进键。 */
export function quotaCacheKey({ source, scopeKey }) {
  return JSON.stringify([source, scopeKey]);
}

/**
 * 额度读数的进程内缓存。
 * @param {object} [opts]
 * @param {number} [opts.ttlMs]
 * @param {() => number} [opts.now] 时钟（毫秒）
 * @returns {{ read(key: string, load: () => Promise<object>): Promise<object> }}
 */
export function createQuotaCache({ ttlMs = QUOTA_CACHE_TTL_MS, now = () => Date.now() } = {}) {
  // 键 → { promise, settled: null（在途）| "ok", expiresAt }
  const entries = new Map();
  return {
    read(key, load) {
      const existing = entries.get(key);
      if (existing) {
        if (existing.settled === null) return existing.promise; // 在途：合并
        if (now() < existing.expiresAt) return existing.promise; // 未过期：复用
        entries.delete(key); // 过期：重读
      }
      const entry = { promise: null, settled: null, expiresAt: Infinity };
      entry.promise = Promise.resolve().then(load).then(
        (reading) => {
          if (reading?.status === "ok") {
            const expiresAt = Math.min(now() + ttlMs, earliestQuotaResetMs(reading) ?? Infinity);
            if (expiresAt > now()) {
              entry.settled = "ok";
              entry.expiresAt = expiresAt;
            } else {
              entries.delete(key); // 重置时刻已过：不缓存
            }
          } else {
            entries.delete(key); // 失败 / 无数据源：不缓存
          }
          return reading;
        },
        (error) => {
          entries.delete(key);
          throw error;
        },
      );
      entries.set(key, entry);
      return entry.promise;
    },
  };
}

const processQuotaCache = createQuotaCache();

const isoNow = (now) => new Date(now()).toISOString();

/** 一条车道的读取：作用域 → 缓存 → 读取器。任何一步出问题都落成读数，不上抛。 */
async function readLane(agent, reader, { cache, resolver, now, timeoutMs }) {
  const source = typeof reader.source === "string" ? reader.source : null;
  let scopeKey;
  try {
    scopeKey = await reader.scopeOf(agent, { resolver });
  } catch {
    return quotaReadingFailed("unexpected_shape", isoNow(now), source);
  }
  if (typeof scopeKey !== "string" || scopeKey.length === 0) {
    // 读取器给不出作用域 = 它的环境构建不了，读取进程起不来。
    return quotaReadingFailed("spawn_failed", isoNow(now), source);
  }
  try {
    return await cache.read(quotaCacheKey({ source, scopeKey }), async () => {
      const reading = await reader.read(agent, { resolver, timeoutMs, now });
      // 读数形状在这里收口：闭集外的读数按读失败处理（也就不进缓存），上层只认闭集形状。
      return isQuotaReading(reading) ? reading : quotaReadingFailed("unexpected_shape", isoNow(now), source);
    });
  } catch {
    return quotaReadingFailed("unexpected_shape", isoNow(now), source);
  }
}

/**
 * 给一批车道读额度。各车道的读取并发发出——同作用域的读取由缓存在途合并，所以
 * 共用一份订阅的车道只读一次（失败也不重复试）。
 *
 * @param {object} input
 * @param {object[]} input.lanes    buildLanesView().lanes（只用 id 与 wiring）
 * @param {Object<string, object>} [input.agents] 生效条目（normalize 后），按车道 id 取
 * @param {EnvResolver} [input.resolver] 本次调用的环境解析器（用户环境桥按名字只读一次）
 * @param {object} [overrides] 测试缝：{ readerFor, cache, now, timeoutMs, userEnvReader }
 * @returns {Promise<Map<string, object>>} 车道 id → 读数（quotaRead.js 闭集形状）
 */
export async function collectLaneQuota({ lanes, agents, resolver } = {}, overrides = {}) {
  const seams = overrides ?? {};
  const readerFor = seams.readerFor ?? quotaReaderFor;
  const cache = seams.cache ?? processQuotaCache;
  const now = seams.now ?? Date.now;
  const envResolver = resolver ?? createEnvResolver(seams.userEnvReader);
  const readings = new Map();
  const inFlight = [];
  for (const lane of Array.isArray(lanes) ? lanes : []) {
    const id = lane?.id;
    if (typeof id !== "string") continue;
    const agent = agents?.[id];
    if (lane.wiring !== "wired" || !agent) {
      readings.set(id, noQuotaSource(isoNow(now)));
      continue;
    }
    let reader = null;
    try {
      reader = readerFor(agent);
    } catch {
      reader = null; // 构造不出后端：能力面不猜，就是没有数据源
    }
    if (!reader) {
      readings.set(id, noQuotaSource(isoNow(now)));
      continue;
    }
    inFlight.push(readLane(agent, reader, { cache, resolver: envResolver, now, timeoutMs: seams.timeoutMs })
      .then((reading) => readings.set(id, reading)));
  }
  await Promise.all(inFlight);
  return readings;
}
