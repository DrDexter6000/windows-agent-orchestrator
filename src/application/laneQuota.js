// src/application/laneQuota.js
//
// 第 220 批（TD-408 第一刀）：车道额度的进程内缓存与读取服务（`wao lanes --quota`
// 的数据面；渲染在命令层，lanesView 保持纯函数不碰额度）。
//
// 谁读、读哪个登录：
//   - 只对接线有效（wired）且有生效条目的车道读——与认证/就绪探测同一个门。未接线、
//     条目无效、后端没有额度读取能力（factory 的 quotaReaderFor 给 null）的车道
//     都是 no_source，不去起任何进程。车道 env 里带凭据形状的键时与派发同一道检查
//     拒绝（credential_rejected），同样不起子进程。
//   - 读取器按能力查询拿到（quotaReaderFor），本模块不出现后端身份串、不按运行时
//     名分支。
//
// 缓存：
//   - 键 = 来源 + 登录作用域。作用域键由读取器的 contextOf 一次算出，与它一并给出
//     的子进程 env 和 cwd 是同一份——相对路径按子进程 cwd 解析、同名不同大小写的
//     变量按子进程实际收到的值取，所以缓存键不可能和真正 spawn 的环境不同源。
//     不按车道名、也不按额度池名——读的是同一份的车道自然只读一次。
//   - 同键并发合并成一次读取（在途的 Promise 共用）。
//   - ok 读数存全机共用的快照文件（quotaSnapshot.js）：CLI、各宿主的 MCP 服务与
//     看板是独立进程，同键在 Lead 侧的新鲜线（QUOTA_LEAD_FRESHNESS_MS，30 分钟——
//     看板开着时它是主要读者，Lead 这边 30 分钟内的数直接用）内只有第一个进程真读，
//     其余进程读文件；到读数里最早的重置或恢复时刻提前失效，真读失败给文件里的
//     旧值。时刻已过的读数不缓存。看板自己的 store 用略短的 9 分钟
//     （quotaBoard.QUOTA_BOARD_SNAPSHOT_TTL_MS——看板不等 Lead）。
//   - 失败与无数据源不写快照。
//   - 模块级单例 defaultQuotaStore 供命令层缺省使用；测试可注入独立的缓存或
//     带临时路径的快照 store（overrides.cache）。
//
// 本模块的上层契约：从不因为读额度而抛出——每条车道都拿到 quotaRead.js 闭集
// 形状的读数，命令层的其余输出与退出码不受影响。

import { quotaReaderFor } from "../backends/factory.js";
import { earliestQuotaResetMs, isQuotaReading, noQuotaSource, quotaReadingFailed } from "../backends/quotaRead.js";
import { createEnvResolver } from "./credentialReadiness.js";
import { createQuotaSnapshotStore, QUOTA_SNAPSHOT_TTL_MS } from "./quotaSnapshot.js";

/** ok 读数的缓存上限（全机快照的新鲜度，与看板常规一轮间隔共用同一常量）；最早的 resetsAt 更早时以它为准。 */
export const QUOTA_CACHE_TTL_MS = QUOTA_SNAPSHOT_TTL_MS;

/**
 * Lead 侧的新鲜线（30 分钟，Owner 定）：看板开着时它是主要读者，Lead 这边
 * （wao lanes --quota 的缺省快照 store）30 分钟内的读数直接用，不重复真读。
 * 快照文件的缺省新鲜度是 10 分钟（quotaSnapshot.QUOTA_SNAPSHOT_TTL_MS），看板自己的
 * store 用略短的 9 分钟（quotaBoard.QUOTA_BOARD_SNAPSHOT_TTL_MS）。
 */
export const QUOTA_LEAD_FRESHNESS_MS = 30 * 60_000;

/** Lead 侧的快照 store 参数：缺省路径 + 30 分钟新鲜线（缺省 store 与 snapshotPath 测试缝共用这一个入口；
 *  导出供测试断言构造参数——新鲜线可断言，不必碰真实路径）。 */
export function leadStoreOptions({ path, now } = {}) {
  return { ...(path !== undefined ? { path } : {}), ...(now !== undefined ? { now } : {}), ttlMs: QUOTA_LEAD_FRESHNESS_MS };
}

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

/** 缺省 store 的构造参数（同一冻结对象传给缺省 store——测试不碰真实路径即可断言
 *  "缺省 store 确实用了 30 分钟新鲜线"）。 */
export const LEAD_QUOTA_STORE_OPTIONS = Object.freeze(leadStoreOptions());

/** 缺省缓存：全机共用的快照 store，带 Lead 侧的 30 分钟新鲜线（不传 cache 的调用方都经它跨进程共享读数）。 */
const defaultQuotaStore = createQuotaSnapshotStore(LEAD_QUOTA_STORE_OPTIONS);

const isoNow = (now) => new Date(now()).toISOString();

/**
 * 一条车道的读取：上下文（环境 + cwd + 作用域键）→ 缓存 → 读取器。上下文的
 * 子进程 env/cwd 原样交给读取器，缓存键与它同源。任何一步出问题都落成读数，不上抛。
 * @returns {Promise<{ reading: object, cacheKey: string|null }>} cacheKey=null 表示
 *   没有可读的作用域（未起进程），这条车道也就不与任何车道共用读数。
 */
async function readLane(agent, reader, { cache, resolver, now, timeoutMs, force }) {
  const source = typeof reader.source === "string" ? reader.source : null;
  let context;
  try {
    context = await reader.contextOf(agent, { resolver });
  } catch {
    return { reading: quotaReadingFailed("unexpected_shape", isoNow(now), source), cacheKey: null };
  }
  if (context === null) return { reading: noQuotaSource(isoNow(now)), cacheKey: null };
  if (!context || context.ok !== true || typeof context.scopeKey !== "string" || context.scopeKey.length === 0) {
    // 环境构建不了 / 车道 env 带凭据形状的键 / 没有凭据：不起进程、不发请求。
    return { reading: quotaReadingFailed(context?.reasonCode ?? "spawn_failed", isoNow(now), source), cacheKey: null };
  }
  const cacheKey = quotaCacheKey({ source, scopeKey: context.scopeKey });
  try {
    // force=true（看板的手动刷新那轮）：跳过快照里的新鲜格，一定真读。
    const reading = await cache.read(cacheKey, async () => {
      // 同一次调用的上下文（同一份 env/cwd/作用域）交给读取器：不再二次构建环境。
      const produced = await reader.read(agent, { resolver, timeoutMs, now, context });
      // 读数形状在这里收口：闭集外的读数按读失败处理（也就不进缓存），上层只认闭集形状。
      return isQuotaReading(produced) ? produced : quotaReadingFailed("unexpected_shape", isoNow(now), source);
    }, { force });
    return { reading, cacheKey };
  } catch {
    return { reading: quotaReadingFailed("unexpected_shape", isoNow(now), source), cacheKey };
  }
}

/**
 * 给一批车道读额度。各车道的读取并发发出——同一缓存键的读取由缓存在途合并，所以
 * 读的是同一份的车道只读一次（失败也不重复试）。
 *
 * @param {object} input
 * @param {object[]} input.lanes    buildLanesView().lanes（只用 id 与 wiring）
 * @param {Object<string, object>} [input.agents] 生效条目（normalize 后），按车道 id 取
 * @param {EnvResolver} [input.resolver] 本次调用的环境解析器（用户环境桥按名字只读一次）
 * @param {object} [overrides] 测试缝：{ readerFor, cache, snapshotPath, now, timeoutMs,
 *   userEnvReader }；snapshotPath 只在不传 cache 时生效——缺省走快照 store 但注入临时
 *   路径（测试绝不读写真实快照文件）；force=true 跳过缓存/快照里的新鲜格强制真读
 *   （看板的手动刷新用；普通 createQuotaCache 忽略它——只有快照 store 认）
 * @returns {Promise<{ readings: Map<string, object>, cacheKeys: Map<string, string> }>}
 *   readings：车道 id → 读数（quotaRead.js 闭集形状）；cacheKeys：车道 id → 读取时
 *   用的缓存键（没有可读作用域的车道不在其中）——命令层据此判定"读的是同一份"。
 */
export async function collectLaneQuota({ lanes, agents, resolver } = {}, overrides = {}) {
  const seams = overrides ?? {};
  const readerFor = seams.readerFor ?? quotaReaderFor;
  const now = seams.now ?? Date.now;
  // 缺省走全机共用的快照 store（30 分钟新鲜线，见 QUOTA_LEAD_FRESHNESS_MS）；
  // snapshotPath 是它的测试缝（只在不传 cache 时生效，测试用它注入临时路径，钉住
  // "缺省确实是快照 store"）。缺省 store 与缝 store 都经 leadStoreOptions 建——
  // 新鲜线只有一个出处，缝的行为与生产一致。store 与读取服务共用同一时钟缝。
  const cache = seams.cache ?? (typeof seams.snapshotPath === "string" && seams.snapshotPath.length > 0
    ? createQuotaSnapshotStore(leadStoreOptions({ path: seams.snapshotPath, now }))
    : defaultQuotaStore);
  const envResolver = resolver ?? createEnvResolver(seams.userEnvReader);
  const readings = new Map();
  const cacheKeys = new Map();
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
    inFlight.push(readLane(agent, reader, { cache, resolver: envResolver, now, timeoutMs: seams.timeoutMs, force: seams.force === true })
      .then(({ reading, cacheKey }) => {
        readings.set(id, reading);
        if (typeof cacheKey === "string") cacheKeys.set(id, cacheKey);
      }));
  }
  await Promise.all(inFlight);
  return { readings, cacheKeys };
}

/** 预检借读一轮的总时间上限（contextOf 的并发整体预算；常量只在这一处）。
 *  超预算没算出作用域的车道按未知处理，预检照常返回。 */
export const QUOTA_SNAPSHOT_PEEK_BUDGET_MS = 3_000;

/**
 * 快照没命中的借读结果：形状同 read_failed，原因如实写 snapshot_miss（闭集成员，
 * 见 quotaRead.js QUOTA_READ_FAILED_REASONS）——没读过，只是快照里没有新鲜格。
 * 不冒充 timeout（timeout 是真读了、预算耗尽；借读从未起过读取）。走正常的闭集
 * 构造（quotaReadingFailed），能通过 isQuotaReading 校验。
 */
export function snapshotMissReading(observedAt, source = null) {
  return quotaReadingFailed("snapshot_miss", observedAt, source);
}

/**
 * 只借快照的额度收集（预检 lead_preflight 的 lanePlan 用；调用方先看 laneHandle.routes()
 * ——没写路线表时不要调这里）：与 collectLaneQuota 同一套能力查询与缓存键（读取器的
 * contextOf 一次算出——它只构建环境与作用域，不起进程、不发请求），contextOf **并发**
 * 调用、整段有总时间上限（QUOTA_SNAPSHOT_PEEK_BUDGET_MS）；快照文件整轮恰读一次
 * （store.peekAll），只取**新鲜**读数（30 分钟 Lead 新鲜线），绝不触发真读、不落盘。
 * 结果分类与 collectLaneQuota 同口径：contextOf 返回 null = 没有数据源；{ok:false} 原因码
 * 透传；抛错 = unexpected_shape；只有作用域算出来而快照里没有新鲜格、或超预算，才是
 * snapshot_miss（未知，firm=false）。预检本身照常。
 *
 * 已知副作用披露（344 续修二）：contextOf 照常调用——kimi-web 的 quotaContext 在
 * tokenEnv 车道上会做 bridgeBearer 的内存写入（per-agent WeakMap，agent 对象随本次
 * 预检请求生灭，不落盘不跨请求）。共享层不按运行时名分支（仓库不变量 3），"只读
 * 路径跳过有副作用的 contextOf"需要后端声明能力（如 quotaContextSideEffectFree）+
 * 工厂透出——SSOT 在 src/backends/**（本批授权路径之外，见交付说明）；声明缝落地前
 * 这里照常调用并在此披露，不静默。
 *
 * @param {object} input
 * @param {object[]} [input.lanes]   车道行（只用 id 与 wiring）
 * @param {Object<string, object>} [input.agents] 生效条目（normalize 后），按车道 id 取
 * @param {EnvResolver} [input.resolver] 本次调用的环境解析器（给了就复用——整个预检
 *   只建一个 env 桥；没给现建一个）
 * @param {object} [overrides] 测试缝：{ userEnvReader, snapshotPath, now, readerFor,
 *   budgetMs, createStore }（snapshotPath 注入临时路径，测试绝不读写真实快照文件；
 *   readerFor 与 collectLaneQuota 同款注入缝；createStore 包一层可数 peekAll 调用）
 * @returns {Promise<{ readings: Map<string, object>, cacheKeys: Map<string, string> }>}
 *   形状与 collectLaneQuota 相同（cacheKeys 只含算得出缓存键的车道——没有新鲜读数
 *   的车道也有键，路线状态文件的紧张标记按它沿用）。
 */
export async function peekLaneQuotaFromSnapshot({
  lanes, agents, resolver, userEnvReader, snapshotPath, now = Date.now,
  readerFor: readerForOverride, budgetMs = QUOTA_SNAPSHOT_PEEK_BUDGET_MS, createStore,
} = {}) {
  const createStoreOf = typeof createStore === "function" ? createStore : (opts) => createQuotaSnapshotStore(opts);
  const store = createStoreOf(leadStoreOptions({
    ...(typeof snapshotPath === "string" && snapshotPath.length > 0 ? { path: snapshotPath } : {}),
    ...(now !== undefined ? { now } : {}),
  }));
  const readerForOf = readerForOverride ?? quotaReaderFor;
  const envResolver = resolver ?? createEnvResolver(userEnvReader);
  const isoAt = isoNow(now);
  const readings = new Map();
  const cacheKeys = new Map();

  // 第一遍（并发）：接线且有读取器的车道算作用域；整段共享一个总预算，到点没落定的
  // 按 snapshot_miss 处理（其余归类见第二遍）。任务自己收错，绝不 reject（超时弃掉的尾巴也不挂 unhandled）。
  const pending = [];
  for (const lane of Array.isArray(lanes) ? lanes : []) {
    const id = lane?.id;
    if (typeof id !== "string") continue;
    const agent = agents?.[id];
    if (lane.wiring !== "wired" || !agent) {
      readings.set(id, noQuotaSource(isoAt));
      continue;
    }
    let reader = null;
    try { reader = readerForOf(agent); } catch { reader = null; }
    if (!reader) {
      readings.set(id, noQuotaSource(isoAt));
      continue;
    }
    const source = typeof reader.source === "string" ? reader.source : null;
    pending.push({
      id,
      source,
      task: (async () => {
        // 抛错与返回 null 分开记：collectLaneQuota.readLane 同口径——抛错 =
        // unexpected_shape，返回 null = 后端约定的"没有数据源"。
        try {
          return { context: await reader.contextOf(agent, { resolver: envResolver }) };
        } catch {
          return { thrown: true };
        }
      })(),
    });
  }
  const startedAt = now();
  let timer = null;
  const deadline = new Promise((done) => {
    timer = setTimeout(() => done({ timedOut: true }), Math.max(0, startedAt + budgetMs - now()));
  });
  const settled = await Promise.all(pending.map(({ task }) => Promise.race([task, deadline])));
  if (timer !== null) clearTimeout(timer);

  // 第二遍：算得出作用域的缓存键合起来，快照文件恰读一次（peekAll），各车道按
  // 与 collectLaneQuota.readLane 同口径的四分类取结果——contextOf 抛错 =
  // unexpected_shape（collect 同款）；返回 null 是后端约定的"没有数据源"（no_source，
  // untracked，结论照算）；返回 {ok:false, reasonCode} 时原因码如实透传（闭集外由
  // quotaReadingFailed 兜 unexpected_shape）；只有作用域算出来了而快照里没有新鲜格、
  // 或整段预算超时，才是 snapshot_miss。
  const byId = new Map(pending.map(({ id }, i) => [id, settled[i]]));
  const keyOf = new Map();
  for (const { id, source } of pending) {
    const result = byId.get(id) ?? { timedOut: true };
    const context = result?.timedOut === true || result?.thrown === true ? null : result?.context ?? null;
    if (context && context.ok === true && typeof context.scopeKey === "string" && context.scopeKey.length > 0) {
      keyOf.set(id, quotaCacheKey({ source, scopeKey: context.scopeKey }));
    }
  }
  const freshByKey = store.peekAll([...keyOf.values()]);
  for (const { id, source } of pending) {
    const result = byId.get(id) ?? { timedOut: true };
    if (result?.timedOut === true) {
      // 预算超时（contextOf 没落定）：没算出作用域、也没读——snapshot_miss。
      readings.set(id, snapshotMissReading(isoAt, source));
      continue;
    }
    if (result?.thrown === true) {
      // collectLaneQuota.readLane 同口径：能力调用抛错 → unexpected_shape；无缓存键。
      readings.set(id, quotaReadingFailed("unexpected_shape", isoAt, source));
      continue;
    }
    const context = result?.context ?? null;
    if (context === null) {
      readings.set(id, noQuotaSource(isoAt)); // 后端约定 null = 没有数据源；无缓存键
      continue;
    }
    if (!context || context.ok !== true || typeof context.scopeKey !== "string" || context.scopeKey.length === 0) {
      readings.set(id, quotaReadingFailed(context?.reasonCode ?? "unexpected_shape", isoAt, source));
      continue;
    }
    const key = keyOf.get(id);
    cacheKeys.set(id, key);
    readings.set(id, freshByKey.get(key) ?? snapshotMissReading(isoAt, source));
  }
  return { readings, cacheKeys };
}
