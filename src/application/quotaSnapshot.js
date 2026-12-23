// src/application/quotaSnapshot.js
//
// 全机（同一检出的所有进程）共用的额度快照：同一份额度（同一缓存键：来源 + 登录
// 作用域）在一个新鲜线内（缺省 10 分钟，QUOTA_SNAPSHOT_TTL_MS）只真读一次，其余进程
// 读这里的文件。CLI、每个宿主的
// MCP 服务、看板服务是独立进程，进程内缓存挡不住跨进程的重复真读——读额度有成本
// （Claude 一读约 900 token，Kimi 要拉起 serve）。
//
// 它只是缓存：最坏情况应该是"多读一次"或"读数旧一些"，不能是丢别的格、把旧值
// 长期当新值、文件越积越多。落到行为上：
//   - 抢不到锁、写盘前发现锁被接管、快照暂时读不出：都放弃写回，照样返回本次读数；
//   - 兜底旧格有年龄上限（observedAt 距今超 1 小时、或不可解析就不兜底）；
//   - 时刻回拨的格不可信：observedAt 晚于此刻超 1 分钟的格不算新鲜，写回也压不过
//     新读数（手动刷新的新读数必须能写进去）；
//   - 写回时剔除文件里校验不过的旧格，坏格不随写回繁殖。
//
// 文件：`<检出根>/.wao/runs/quota/snapshot.json`，内容
// `{ version: 1, cells: { "<缓存键>": <读数> } }`。落 runs 槽是因为 src/waoDir.js
// 锁死了 .wao/ 的顶层槽位（serveMaintenance.js 同款先例）；不放 %LOCALAPPDATA%：
// Claude 桌面端的进程写那里会被重定向到私有副本，别的进程看不到。检出根 = 模块
// 所在的检出（defaultPackageRoot，由本模块自身位置推出，不看 cwd）——不做主检出
// 重定向：开发工作树里经缺省 store 的读取写本工作树的 scratch，不会混进主检出
// 那份生产快照；生产安装形态只有一个检出，等同全机一份。
// 只存 status:"ok" 的读数（quotaRead.js 闭集形状）；不存凭据，不存任何错误原文。
//
// store 与 laneQuota 的 createQuotaCache 接口兼容（read(key, load, { force })）：
//   - 格新鲜（observedAt 距今 < 新鲜线、没过 earliestQuotaResetMs、也没回拨可疑）
//     且非 force：直接返回文件里的，不调 load；
//   - 否则调 load（不持锁——一次真读最长 15 秒）。拿到 ok 读数后：抢锁 → 锁内重读
//     文件 → 文件里这格更新就保留文件里的，否则写回 → 解锁；
//   - load 返回非 ok 或抛出：文件里有这格、没过重置时刻、距今不超 1 小时就给旧格
//     （带它原来的 observedAt），否则原样给出本次结果（抛错照旧上抛，由
//     collectLaneQuota 收口）；失败不写文件；
//   - 同进程在途读取合并按"键 + 是否 force"区分：force 不并入在途的普通读（一定
//     自己真读），普通读也不并入在途的 force；
//   - 锁有约 2 秒的有界等待，抢不到就不写；锁文件带持有者与时刻，超 30 秒算过期
//     可接管；解锁与写盘前都按持有者核对，只认自己的那把。
//
// 原子写用 src/atomicWriteSync.js 的 atomicWriteFileSync（失败自己清临时文件）；
// 快照暂时读不出（EPERM/EBUSY 这类）按 withTransientRetry 有界瞬态重试，仍失败就
// 放弃写回；锁的独占创建沿用 dashboardFiles 的 launch.lock 办法（内容先写临时文件
// 再 linkSync 发布——锁要么不在、要么内容完整，没有半写窗口），过期接管与持有者
// 核对共用它的内容核对移除 removeFileWhen。
//
// 已知局限（一句话一条）：
//   - 不支持硬链接的卷（FAT、部分网络盘）上 linkSync 失败，快照不落盘，退化为
//     各进程各读；看板启动锁也是同样的前提；
//   - 三个以上进程同时接管过期锁时，removeFileWhen 挪走再还原的窄窗口；
//   - 写盘前的持有者核对与原子改名之间仍有窄窗口：接管恰好落在其中仍可能双写
//     （写回按格合并，最坏丢一次别人的更新，下一轮读数会纠正）。

import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync, withTransientRetry } from "../atomicWriteSync.js";
import { earliestQuotaResetMs, isQuotaReading } from "../backends/quotaRead.js";
import { removeFileWhen } from "./dashboardFiles.js";

export const QUOTA_SNAPSHOT_VERSION = 1;
/** 全机只定义这一处的 10 分钟：快照文件的新鲜度缺省、看板常规一轮的门（手上最旧读数满
 *  10 分钟就起下一轮）与真读失败的冷却共用它；看板自己的 store 用略短的 9 分钟
 *  （quotaBoard.QUOTA_BOARD_SNAPSHOT_TTL_MS，由本常量推出，让前后差几秒的读数同轮到期）；
 *  Lead 侧（wao lanes/派工路线）的新鲜线是 30 分钟（laneQuota.QUOTA_LEAD_FRESHNESS_MS，
 *  它的缺省 store 建的时候显式传入）。 */
export const QUOTA_SNAPSHOT_TTL_MS = 10 * 60_000;
/** 锁的有界等待与过期上限（快照与路线状态两个文件共用同一套）。 */
export const QUOTA_SNAPSHOT_LOCK_WAIT_MS = 2_000;
export const QUOTA_SNAPSHOT_LOCK_STALE_MS = 30_000;
/** 真读失败时旧格兜底的年龄上限：更旧（或不可解析）的旧格不再兜底，免得被永远当新值。 */
export const QUOTA_SNAPSHOT_FALLBACK_MAX_AGE_MS = 60 * 60_000;
/** 时刻回拨守卫：格的 observedAt 晚于此刻超过这个数就当可疑（不新鲜、写回压不过新读数）。 */
export const QUOTA_SNAPSHOT_CLOCK_SKEW_GUARD_MS = 60_000;
/** 位置：runs 槽（src/waoDir.js 锁死顶层槽位；serveMaintenance.js 同款先例）。 */
export const QUOTA_SNAPSHOT_DIR_SEGMENTS = Object.freeze([".wao", "runs", "quota"]);
export const QUOTA_SNAPSHOT_FILE = "snapshot.json";
export const QUOTA_SNAPSHOT_LOCK_FILE = "snapshot.lock";
const LOCK_POLL_MS = 25;

/** WAO 代码所在检出的根（模块自身位置推出，不看 cwd）。 */
export function defaultPackageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

/**
 * 快照文件的缺省路径：`<检出根>/.wao/runs/quota/snapshot.json`，检出根 = 模块所在的
 * 检出（不看 cwd，不做主检出重定向）。只算路径：不建目录、不写文件。
 */
export function defaultSnapshotPath({ packageRoot } = {}) {
  return join(packageRoot ?? defaultPackageRoot(), ...QUOTA_SNAPSHOT_DIR_SEGMENTS, QUOTA_SNAPSHOT_FILE);
}

const isOkReading = (value) => isQuotaReading(value) && value.status === "ok";
const observedMsOf = (reading) => Date.parse(reading?.observedAt ?? "");

/** 锁内容的闭集形状（持有者 + 时刻）；其余一律当坏锁、可接管。 */
const isLockShape = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
  && typeof value.holder === "string" && value.holder.length > 0
  && typeof value.at === "number" && Number.isFinite(value.at);

/** 接管谓词：内容缺失（含读不出）、不合形状、或时刻已超上限，都算可接管。 */
const lockTakeable = (value, now, staleMs) => !isLockShape(value) || now() - value.at > staleMs;

/**
 * 锁文件内容里的持有者 id（不在/读不出/异形=null）。写盘前的"还是不是我的锁"
 * 核对用它；路线状态文件（routeState.js）与快照共用同一套锁纪律。
 */
export function lockHolderOf(lockPath, readFileFn = (file) => readFileSync(file, "utf8")) {
  let doc;
  try {
    doc = JSON.parse(readFileFn(lockPath));
  } catch {
    return null; // 不在或读不出：不是自己的锁
  }
  return isLockShape(doc) ? doc.holder : null;
}

/**
 * 独占创建锁（内容先写唯一临时文件再 linkSync 发布——dashboardFiles 的 launch.lock
 * 同款，读者永远看不到半写的锁；发布后临时名用后即删）；被占就核对过期/坏锁接管，
 * 预算内拿不到返回 null。首轮运行快照目录还不存在：抢锁之前先建（建不了按没拿到
 * 锁处理）。快照与路线状态两个文件的写入口共用本实现。
 * @param {string} lockPath 锁文件绝对路径
 * @param {object} [opts] now/lockWaitMs/lockStaleMs/sleepFn（测试缝；缺省同快照 store 常量）
 * @returns {Promise<{path: string, holder: string}|null>}
 */
export async function acquireExclusiveFileLock(lockPath, opts = {}) {
  const now = opts.now ?? Date.now;
  const lockWaitMs = opts.lockWaitMs ?? QUOTA_SNAPSHOT_LOCK_WAIT_MS;
  const lockStaleMs = opts.lockStaleMs ?? QUOTA_SNAPSHOT_LOCK_STALE_MS;
  const sleepFn = opts.sleepFn ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
  const lockHolder = `${process.pid}-${randomBytes(4).toString("hex")}`; // 本次抢锁的持有者 id，核对与解锁都按它
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
  } catch {
    return null;
  }
  const deadline = now() + lockWaitMs;
  for (;;) {
    const tmp = `${lockPath}.new-${process.pid}-${randomBytes(6).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify({ holder: lockHolder, at: now() }), { flag: "wx" });
    } catch {
      return null; // 临时文件写不出（目录不可写等）：按没拿到锁处理
    }
    let acquired = false;
    try {
      linkSync(tmp, lockPath); // 目标已存在 → EEXIST；发布即完整
      acquired = true;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        try { unlinkSync(tmp); } catch { /* 已不在 */ }
        return null;
      }
    }
    try { unlinkSync(tmp); } catch { /* link 成功后 tmp 是同一 inode 的另一个名字 */ }
    if (acquired) return { path: lockPath, holder: lockHolder };
    // 被占：过期/坏锁（持有者崩溃留下的异形内容）就按内容核对接管；否则等一小拍再试。
    if (await removeFileWhen(lockPath, (value) => lockTakeable(value, now, lockStaleMs))) continue;
    if (now() >= deadline) return null;
    await sleepFn(LOCK_POLL_MS);
  }
}

/**
 * 解锁：只删写着自己持有者 id 的那把（内容核对的移除）——持锁超时被别人接管换新
 * 后，迟到的解锁不动别人的新锁。removeFileWhen 内部全同步，调用即完成核对与删除。
 */
export function releaseExclusiveFileLock(lock) {
  return removeFileWhen(lock.path, (value) => isLockShape(value) && value.holder === lock.holder);
}

/**
 * 独占文件锁的组合体（抢锁 → fn → finally 解锁）：路线状态文件（routeState.js）
 * 用它；快照 store 自己用 acquire/release 两半（写回要在"抢到锁"与"核对"之间
 * 保留原来的 await 边界）。拿到锁调 fn 并返回其结果；有界等待内抢不到返回 null。
 */
export async function withExclusiveFileLock(lockPath, opts = {}, fn) {
  const lock = await acquireExclusiveFileLock(lockPath, opts);
  if (lock === null) return null;
  try {
    return await fn(lock);
  } finally {
    releaseExclusiveFileLock(lock);
  }
}

/**
 * 全机共用的额度快照 store。文件路径与时钟可注入（测试缝：path / now / sleepFn /
 * readFileFn / packageRoot）；缺省路径是上面的生产路径（惰性解析，创建 store 不做 IO）。
 *
 * @param {object} [opts]
 * @param {string} [opts.path] 快照文件绝对路径（缺省 = defaultSnapshotPath()）
 * @param {() => number} [opts.now] 时钟（毫秒）
 * @param {number} [opts.ttlMs] 格的新鲜上限
 * @param {number} [opts.lockWaitMs] 抢锁的有界等待
 * @param {number} [opts.lockStaleMs] 锁的过期上限
 * @param {(ms: number) => Promise<void>} [opts.sleepFn] 抢锁重试间的等待（测试注入）
 * @param {(file: string) => string} [opts.readFileFn] 读快照文件内容的缝（测试注入读错误）
 * @param {string} [opts.packageRoot] 模块检出根的覆盖（测试注入）
 * @returns {{ read(key: string, load: () => Promise<object>, opts?: {force?: boolean}): Promise<object>, peek(key: string): object|null, peekAll(keys: string[]): Map<string, object|null>, path(): string }}
 *   read 立刻给手上的结果（需要时顺手起一轮）；peek/peekAll 只给快照里的新鲜读数
 *   （没有=null），绝不调 load、不落盘——peekAll 整轮恰读一次文件；path 给快照文件路径。
 */
export function createQuotaSnapshotStore({
  path, now = Date.now, ttlMs = QUOTA_SNAPSHOT_TTL_MS,
  lockWaitMs = QUOTA_SNAPSHOT_LOCK_WAIT_MS, lockStaleMs = QUOTA_SNAPSHOT_LOCK_STALE_MS,
  packageRoot, readFileFn = (file) => readFileSync(file, "utf8"),
  sleepFn = (ms) => new Promise((done) => setTimeout(done, ms)),
} = {}) {
  const fixedPath = typeof path === "string" && path.length > 0 ? resolve(path) : null;
  let lazyPath = null; // 缺省路径只解析一次
  const pathOf = () => {
    if (fixedPath !== null) return fixedPath;
    if (lazyPath === null) lazyPath = defaultSnapshotPath({ packageRoot });
    return lazyPath;
  };
  const lockPathOf = () => join(dirname(pathOf()), QUOTA_SNAPSHOT_LOCK_FILE);
  /** 时刻回拨可疑：格自称的观察时刻晚于此刻超过守卫宽限。 */
  const suspectAt = (at) => Number.isFinite(at) && at > now() + QUOTA_SNAPSHOT_CLOCK_SKEW_GUARD_MS;
  // 同进程在途读取合并（沿用 createQuotaCache 的合并）：键 → { plain, forced }——
  // force 不并入在途的普通读（一定自己真读），普通读也不并入在途的 force。
  const inflight = new Map();

  async function read(key, load, { force = false } = {}) {
    const slot = force === true ? "forced" : "plain";
    const pending = inflight.get(key)?.[slot];
    if (pending) return pending;
    const promise = once(key, load, force === true);
    const entry = inflight.get(key) ?? {};
    entry[slot] = promise;
    inflight.set(key, entry);
    return promise.finally(() => {
      const entryNow = inflight.get(key);
      if (entryNow?.[slot] === promise) delete entryNow[slot];
      if (entryNow && !entryNow.plain && !entryNow.forced) inflight.delete(key);
    });
  }

  async function once(key, load, force) {
    if (!force) {
      const file = readDoc();
      const fresh = file.state === "ok" ? freshCellFrom(file.doc, key) : null;
      if (fresh) return fresh;
    }
    let produced;
    try {
      produced = await load();
    } catch (error) {
      const old = oldCellOf(key);
      if (old) return old;
      throw error;
    }
    if (!isOkReading(produced)) {
      // 非 ok 读数不落盘：有旧格给旧格，否则原样给出本次结果。
      return oldCellOf(key) ?? produced;
    }
    return commit(key, produced);
  }

  // ── 文件读取（无锁；单文件原子发布，读到的要么完整要么不存在） ──

  /** 只看不读：快照文件里这格的新鲜读数（没有=null）。绝不调 load、不落盘、不兜底
   *  旧格——"只借快照、绝不真读"的读者（预检的 lanePlan）用它；新鲜度判定与 read
   *  的免读路径同一份 freshCellFrom。 */
  function peek(key) {
    const file = readDoc();
    return file.state === "ok" ? freshCellFrom(file.doc, key) : null;
  }

  /** 只看不读的批量形（344 续修二：整轮只读一次文件）：一批缓存键 → 各自的新鲜
   *  读数（没有=null）。与 peek 同一纪律（绝不调 load、不落盘、不兜底旧格），
   *  文件恰读一次——预检一轮 N 条车道不再重读 N 次。空键清单直接返回（键全空
   *  = 没有任何一格可借），不读文件。 */
  function peekAll(keys) {
    const out = new Map();
    if (!Array.isArray(keys) || keys.length === 0) {
      for (const key of Array.isArray(keys) ? keys : []) out.set(key, null);
      return out;
    }
    const file = readDoc();
    for (const key of keys) out.set(key, file.state === "ok" ? freshCellFrom(file.doc, key) : null);
    return out;
  }

  /** 三态：empty = 不存在或内容坏（当空，写回可整体替换）；ok；unreadable = 暂时读不出（放弃写回）。 */
  function readDoc() {
    let raw;
    try {
      raw = withTransientRetry(() => readFileFn(pathOf()));
    } catch (error) {
      return error?.code === "ENOENT" ? { state: "empty" } : { state: "unreadable" };
    }
    let doc;
    try {
      doc = JSON.parse(raw);
    } catch {
      return { state: "empty" }; // 整个文件坏：当空
    }
    if (doc === null || typeof doc !== "object" || Array.isArray(doc)) return { state: "empty" };
    const cells = doc.cells;
    if (cells === null || typeof cells !== "object" || Array.isArray(cells)) return { state: "empty" };
    return { state: "ok", doc };
  }

  /** 逐格校验：只认闭集形状且 status ok 的读数，坏格丢弃。 */
  function cellFrom(doc, key) {
    const cell = doc?.cells?.[key];
    return isOkReading(cell) ? cell : null;
  }

  /** 新鲜 = observedAt 距今 < ttl、没过读数里最早的重置/恢复时刻、也没回拨可疑。 */
  function freshCellFrom(doc, key) {
    const cell = cellFrom(doc, key);
    const at = observedMsOf(cell);
    if (cell === null || !Number.isFinite(at) || suspectAt(at)) return null;
    const expiresAt = Math.min(at + ttlMs, earliestQuotaResetMs(cell) ?? Infinity);
    return expiresAt > now() ? cell : null;
  }

  /** 真读失败的旧格兜底：只看重置时刻与年龄（10 分钟新鲜度不挡兜底——旧值好过失败；
   *  但 observedAt 不可解析或距今超 1 小时的旧格不再兜底，免得被永远当新值）。 */
  function fallbackCellFrom(doc, key) {
    const cell = cellFrom(doc, key);
    if (cell === null) return null;
    const at = observedMsOf(cell);
    if (!Number.isFinite(at) || now() - at > QUOTA_SNAPSHOT_FALLBACK_MAX_AGE_MS) return null;
    const reset = earliestQuotaResetMs(cell);
    return reset !== null && reset <= now() ? null : cell;
  }

  /** 读写两侧共用的旧格兜底入口：文件暂时读不出就当没有旧格。 */
  function oldCellOf(key) {
    const file = readDoc();
    return file.state === "ok" ? fallbackCellFrom(file.doc, key) : null;
  }

  // ── 落盘（持锁；真读永远不发生在锁内） ──

  async function commit(key, produced) {
    const lock = await acquireExclusiveFileLock(lockPathOf(), { now, lockWaitMs, lockStaleMs, sleepFn });
    if (lock === null) return produced; // 有界等待仍抢不到：不写，照样返回本次读数
    try {
      const file = readDoc(); // 加锁后重读文件：期间别的进程可能已写了新的格
      if (file.state === "unreadable") return produced; // 暂时读不出：放弃写回，免得把别的格当空抹掉
      const doc = file.state === "ok" ? file.doc : { cells: {} }; // 不存在/内容坏：当空
      const existing = cellFrom(doc, key);
      const existingAt = observedMsOf(existing);
      if (existing !== null && !suspectAt(existingAt) && existingAt > observedMsOf(produced)) return existing;
      // 写盘前核对锁还是不是自己的：持锁期间被接管就放弃（接管落在核对之后的窄窗口是已知局限）。
      if (lockHolderOf(lock.path) !== lock.holder) return produced;
      const cells = {}; // 剔除文件里原有的坏格：合法的格保留，坏格不随写回繁殖
      for (const [cellKey, value] of Object.entries(doc.cells)) if (isOkReading(value)) cells[cellKey] = value;
      cells[key] = produced;
      atomicWriteFileSync(pathOf(), JSON.stringify({ version: QUOTA_SNAPSHOT_VERSION, cells }));
      return produced;
    } catch {
      return produced; // 落盘失败不连累读取：本次读数照常给出，下次再试写
    } finally {
      releaseExclusiveFileLock(lock);
    }
  }

  return { read, peek, peekAll, path: pathOf };
}
