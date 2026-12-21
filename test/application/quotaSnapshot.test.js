// test/application/quotaSnapshot.test.js
//
// 全机共用的额度快照 store（src/application/quotaSnapshot.js）。全部用注入的
// 快照路径与注入时钟，不起任何子进程、不联网、不碰真实快照文件：夹具目录用
// mkdtempSync 建在仓库的 scratch 槽（.wao/runs/，gitignore）下，每个用例结束即删。
//
// 钉住的声称：
//   - 格新鲜（observedAt 距今 < 10 分钟且没过重置时刻）且非 force：直接返回文件里的，
//     不调 load；过期重读并写回；force 一定重读；
//   - 两个 store 实例共用同一路径（模拟两个进程）：一个写，另一个读到且不调 load；
//   - 真读失败给文件里的旧格（带原 observedAt），旧格已过它记录的重置/恢复时刻就不给；
//     load 抛错同样兜底，没有旧格就原样上抛；失败不写文件；
//   - 写回时锁内重读文件：文件里这格更新就保留并返回它，不被更老的读数覆盖；
//   - 锁被占（未过期的锁文件在场）时不写、仍返回本次读数；过期锁与坏锁可接管；
//   - 坏文件当空、坏格丢弃；只存 status ok 的闭集读数；
//   - 同进程在途合并按"键 + 是否 force"区分：force 不并入在途的普通读（自己真读）；
//   - 首轮运行：快照的父目录（多层）事先不存在也能一次 read 落盘；
//   - 写回不留残余（成功与失败都不留 *.new-* / *.tmp-* / 锁文件）；快照暂时读不出
//     就放弃写回，别的格不被当空抹掉；写回剔除文件里原有的坏格；
//   - 解锁与写盘前都按持有者核对：持锁窗口里锁被接管换新，放弃写回、不动别人的锁；
//   - 兜底旧格有年龄上限（observedAt 距今超 1 小时或不可解析就不兜底）；
//   - 时刻回拨守卫：observedAt 晚于此刻超 1 分钟的格不新鲜，写回也压不过新读数；
//   - 缺省路径 = 模块所在检出根/.wao/runs/quota/snapshot.json（不做主检出重定向）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createQuotaSnapshotStore,
  defaultPackageRoot,
  defaultSnapshotPath,
  QUOTA_SNAPSHOT_CLOCK_SKEW_GUARD_MS,
  QUOTA_SNAPSHOT_DIR_SEGMENTS,
  QUOTA_SNAPSHOT_FALLBACK_MAX_AGE_MS,
  QUOTA_SNAPSHOT_FILE,
  QUOTA_SNAPSHOT_LOCK_STALE_MS,
  QUOTA_SNAPSHOT_TTL_MS,
  QUOTA_SNAPSHOT_VERSION,
} from "../../src/application/quotaSnapshot.js";
import { quotaReadingFailed } from "../../src/backends/quotaRead.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const T0 = Date.parse("2026-12-21T08:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function makeClock(startMs = T0) {
  let now = startMs;
  return { now: () => now, advance: (ms) => { now += ms; } };
}

/** ok 读数：resetMs 给了就带一个重置时刻为它的窗口，否则窗口没有重置时刻。 */
const okReading = ({ observedAt = iso(T0), resetMs = null } = {}) => ({
  status: "ok", reasonCode: null,
  limits: [{ limitId: null, limitName: null, windows: [{ windowMins: 300, usedPercent: 12, resetsAt: resetMs === null ? null : Math.floor(resetMs / 1000), nextRegen: null }] }],
  resetCredits: null, ordinaryUsageAllowed: null, balances: [], source: "fake-source", observedAt,
});
const failedReading = (observedAt = iso(T0)) => quotaReadingFailed("http_error", observedAt, "fake-source");
/** 带闭集 code 的读错误（测试注入 readFileFn 用）。 */
const readError = (code) => Object.assign(new Error(code), { code });

/** 直接把种子内容写进夹具里的快照/锁文件（测试自己的 scratch，无需原子发布）。 */
const seedJson = (file, value) => writeFileSync(file, JSON.stringify(value), "utf8");

/** 计数的 load。produce 给函数则每次调用它（可按时点造不同读数），否则每次给同一份。 */
const counter = (produce) => {
  let loads = 0;
  const load = async () => {
    loads += 1;
    return typeof produce === "function" ? produce() : produce;
  };
  return { load, loads: () => loads };
};

/** 夹具：仓库 scratch 槽里的独占目录（.wao/runs/，gitignore；绝不碰真实快照文件），
 *  快照文件、锁文件都在里面，用例结束即删。sleepFn 顺带推进注入时钟：抢锁的有界
 *  等待在测试里即时走完。 */
function fixture(t) {
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "quota-snapshot-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = makeClock();
  return {
    clock,
    dir,
    snapshotPath: join(dir, QUOTA_SNAPSHOT_FILE),
    lockPath: join(dir, "snapshot.lock"),
    store: (over = {}) => createQuotaSnapshotStore({
      path: join(dir, QUOTA_SNAPSHOT_FILE), now: clock.now,
      sleepFn: async (ms) => clock.advance(ms), ...over,
    }),
  };
}

const cellsOnDisk = (snapshotPath) => JSON.parse(readFileSync(snapshotPath, "utf8")).cells;

// ════ 新鲜命中 / 过期重读 / force ════

test("新鲜格直接命中（不调 load）；满 10 分钟重读并写回", async (t) => {
  const f = fixture(t);
  const first = counter(() => okReading());
  assert.equal((await f.store().read("k", first.load)).observedAt, iso(T0));
  assert.equal(first.loads(), 1, "文件空：真读");

  f.clock.advance(QUOTA_SNAPSHOT_TTL_MS - 1);
  const second = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  const hit = await f.store().read("k", second.load);
  assert.equal(second.loads(), 0, "差一毫秒满 10 分钟：文件格仍新鲜，不调 load");
  assert.equal(hit.observedAt, iso(T0), "返回的是文件里那格（带原 observedAt）");

  f.clock.advance(1);
  const reloaded = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  const fresh = await f.store().read("k", reloaded.load);
  assert.equal(reloaded.loads(), 1, "满 10 分钟：重读");
  assert.equal(fresh.observedAt, iso(f.clock.now()), "新读数写回并返回");
  assert.equal(cellsOnDisk(f.snapshotPath).k.observedAt, fresh.observedAt, "写回了文件");
});

test("到读数里最早的重置时刻提前失效（还不到 10 分钟也重读）", async (t) => {
  const f = fixture(t);
  const seed = counter(() => okReading({ resetMs: T0 + 60_000 })); // 一分钟后重置
  await f.store().read("k", seed.load);
  f.clock.advance(59_000);
  const before = counter(() => okReading({ observedAt: iso(f.clock.now()), resetMs: T0 + 60_000 }));
  await f.store().read("k", before.load);
  assert.equal(before.loads(), 0, "重置前复用文件格");
  f.clock.advance(2_000); // 越过重置时刻
  const after = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  await f.store().read("k", after.load);
  assert.equal(after.loads(), 1, "到重置时刻即失效重读");
});

test("force 一定重读并写回（新鲜格也跳过）", async (t) => {
  const f = fixture(t);
  await f.store().read("k", counter(() => okReading()).load);
  const forced = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  const result = await f.store().read("k", forced.load, { force: true });
  assert.equal(forced.loads(), 1, "force 跳过新鲜格");
  assert.equal(result.observedAt, iso(f.clock.now()));
  assert.equal(cellsOnDisk(f.snapshotPath).k.observedAt, result.observedAt, "写回了新读数");
});

// ════ 跨进程：两个 store 实例共用同一路径 ════

test("两个 store 实例共用同一路径（模拟两个进程）：一个写，另一个读到且不调 load", async (t) => {
  const f = fixture(t);
  const writer = counter(() => okReading());
  await f.store().read("k", writer.load);
  const reader = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  const seen = await f.store().read("k", reader.load);
  assert.equal(reader.loads(), 0, "别的进程写过的格：直接读文件，不再真读");
  assert.deepEqual(seen, okReading());
});

// ════ 真读失败：旧格兜底 ════

test("真读失败给文件里的旧格（带原 observedAt）；旧格已过它记录的重置时刻就不给", async (t) => {
  const f = fixture(t);
  const seed = counter(() => okReading({ resetMs: T0 + 60 * 60_000 })); // 一小时后重置
  await f.store().read("k", seed.load);
  f.clock.advance(QUOTA_SNAPSHOT_TTL_MS + 1); // 过了 10 分钟新鲜度，没过重置时刻
  const failing = counter(() => failedReading(iso(f.clock.now())));
  const old = await f.store().read("k", failing.load);
  assert.equal(failing.loads(), 1, "真读确实发生了");
  assert.equal(old.observedAt, iso(T0), "给旧格，带它原来的 observedAt");
  assert.equal(cellsOnDisk(f.snapshotPath).k.observedAt, iso(T0), "失败不写文件：旧格原样还在");

  const staleSeed = counter(() => okReading({ observedAt: iso(f.clock.now()), resetMs: f.clock.now() + 5_000 }));
  await f.store().read("k2", staleSeed.load);
  f.clock.advance(6_000); // 重置时刻已过（还远不到 10 分钟）
  const failing2 = counter(() => failedReading(iso(f.clock.now())));
  const noFallback = await f.store().read("k2", failing2.load);
  assert.deepEqual(noFallback, failedReading(iso(f.clock.now())), "旧格已过重置时刻：不兜底，给本次失败读数");
});

test("load 抛错：有旧格给旧格，没有就原样上抛（collectLaneQuota 的收口不动）", async (t) => {
  const f = fixture(t);
  const boom = counter(() => { throw new Error("RAW_LOAD_ERROR"); });
  await assert.rejects(f.store().read("k", boom.load), /RAW_LOAD_ERROR/);
  assert.equal(existsSync(f.snapshotPath), false, "失败不写文件");

  const seed = counter(() => okReading({ resetMs: T0 + 60 * 60_000 }));
  await f.store().read("k", seed.load);
  f.clock.advance(QUOTA_SNAPSHOT_TTL_MS + 1);
  const boom2 = counter(() => { throw new Error("RAW_LOAD_ERROR"); });
  const old = await f.store().read("k", boom2.load);
  assert.equal(old.observedAt, iso(T0), "抛错也兜底旧格");
});

// ════ 写回竞态 ════

test("写回竞态：锁内重读文件，文件里更新的格保留并返回（不被更老的读数覆盖）", async (t) => {
  const f = fixture(t);
  // 预置一格较新的读数（另一个进程刚写的）；force 绕过新鲜命中走到写回。
  seedJson(f.snapshotPath, { version: QUOTA_SNAPSHOT_VERSION, cells: { k: okReading({ observedAt: iso(T0) }) } });
  const slower = counter(() => okReading({ observedAt: iso(T0 - 60_000) })); // 更老的读数（比如时钟回拨前读的）
  const result = await f.store().read("k", slower.load, { force: true });
  assert.equal(slower.loads(), 1, "force 真读确实发生了");
  assert.equal(result.observedAt, iso(T0), "文件里这格更新：保留并返回它");
  assert.equal(cellsOnDisk(f.snapshotPath).k.observedAt, iso(T0), "没有被更老的读数覆盖");
});

test("时刻回拨守卫：observedAt 晚于此刻超 1 分钟的格可疑——不算新鲜，重读", async (t) => {
  const f = fixture(t);
  const suspect = okReading({ observedAt: iso(T0 + QUOTA_SNAPSHOT_CLOCK_SKEW_GUARD_MS + 1) });
  seedJson(f.snapshotPath, { version: QUOTA_SNAPSHOT_VERSION, cells: { k: suspect } });
  const produced = okReading({ observedAt: iso(T0) });
  const loaded = counter(() => produced);
  const result = await f.store().read("k", loaded.load);
  assert.equal(loaded.loads(), 1, "可疑的格不算新鲜：重读");
  assert.deepEqual(result, produced, "返回本次读数，不拿可疑的格顶");
});

test("写回不靠可疑的格压新读数：force 读到更老的读数也写进去", async (t) => {
  const f = fixture(t);
  const suspect = okReading({ observedAt: iso(T0 + 5 * 60_000) }); // 晚于此刻 5 分钟（> 1 分钟守卫）
  seedJson(f.snapshotPath, { version: QUOTA_SNAPSHOT_VERSION, cells: { k: suspect } });
  const older = okReading({ observedAt: iso(T0) });
  const result = await f.store().read("k", counter(() => older).load, { force: true });
  assert.equal(cellsOnDisk(f.snapshotPath).k.observedAt, iso(T0), "可疑的格被本次读数替换");
  assert.equal(result.observedAt, iso(T0));
});

test("不同键各写各的格：写一格不动别的格", async (t) => {
  const f = fixture(t);
  await f.store().read("a", counter(() => okReading()).load);
  await f.store().read("b", counter(() => okReading({ observedAt: iso(T0 + 1_000) })).load);
  const cells = cellsOnDisk(f.snapshotPath);
  assert.deepEqual(Object.keys(cells).sort(), ["a", "b"]);
  assert.equal(cells.a.observedAt, iso(T0), "a 的格原样保留");
});

// ════ 锁 ════

test("锁被占（未过期的锁文件在场）：不写文件，仍返回本次读数", async (t) => {
  const f = fixture(t);
  // 别的进程 1 秒前拿的锁：形状合法、远没过期。
  seedJson(f.lockPath, { holder: "other-process", at: f.clock.now() - 1_000 });
  const loaded = counter(() => okReading());
  const result = await f.store().read("k", loaded.load);
  assert.equal(loaded.loads(), 1, "真读照常发生（真读不持锁）");
  assert.deepEqual(result, okReading(), "照样返回本次读数");
  assert.equal(existsSync(f.snapshotPath), false, "有界等待内抢不到锁就不写");
  assert.equal(existsSync(f.lockPath), true, "别人的活锁不动");
});

test("过期锁可接管：超过 30 秒的锁被接管、写入完成、锁用后即删", async (t) => {
  const f = fixture(t);
  seedJson(f.lockPath, { holder: "dead-process", at: f.clock.now() - QUOTA_SNAPSHOT_LOCK_STALE_MS - 1 });
  const loaded = counter(() => okReading());
  const result = await f.store().read("k", loaded.load);
  assert.deepEqual(result, okReading());
  assert.equal(existsSync(f.snapshotPath), true, "接管后写入完成");
  assert.equal(existsSync(f.lockPath), false, "锁用后即删");
});

test("写回不留残余：几次成功与失败的写回之后，目录里只剩 snapshot.json", async (t) => {
  const f = fixture(t);
  await f.store().read("a", counter(() => okReading()).load); // 成功写回（临时锁名用后即删）
  seedJson(f.lockPath, { holder: "other-process", at: f.clock.now() }); // 别人的活锁
  await f.store().read("b", counter(() => okReading({ observedAt: iso(f.clock.now()) })).load); // 抢不到锁：不写
  unlinkSync(f.lockPath); // 撤掉测试自己放的锁
  await f.store().read("c", counter(() => failedReading(iso(f.clock.now()))).load); // 真读失败：不写
  await f.store().read("d", counter(() => okReading({ observedAt: iso(f.clock.now()) })).load); // 再一次成功写回
  assert.deepEqual(readdirSync(f.dir).sort(), [QUOTA_SNAPSHOT_FILE],
    "没有 *.new-*、*.tmp-*、锁文件——写回成败都不留残余");
});

test("坏锁（异形内容）可接管", async (t) => {
  const f = fixture(t);
  writeFileSync(f.lockPath, "not-json-at-all", "utf8");
  await f.store().read("k", counter(() => okReading()).load);
  assert.equal(existsSync(f.snapshotPath), true, "坏锁按可接管处理，写入完成");
});

// ════ 坏文件 / 坏格 / 只存 ok ════

test("坏文件当空（照常真读并写回）；坏格被丢弃；非 ok 读数不落盘", async (t) => {
  const f = fixture(t);
  writeFileSync(f.snapshotPath, "{not json", "utf8");
  const loaded = counter(() => okReading());
  const result = await f.store().read("k", loaded.load);
  assert.deepEqual(result, okReading(), "整个文件坏：当空，照常真读");
  assert.equal(JSON.parse(readFileSync(f.snapshotPath, "utf8")).version, QUOTA_SNAPSHOT_VERSION, "坏文件被好的写回替换");

  seedJson(f.snapshotPath, {
    version: QUOTA_SNAPSHOT_VERSION,
    cells: { bad: failedReading(), junk: { status: "ok" }, good: okReading() },
  });
  const forBad = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  await f.store().read("bad", forBad.load);
  assert.equal(forBad.loads(), 1, "非 ok 的格不算命中");
  const forJunk = counter(() => okReading({ observedAt: iso(f.clock.now()) }));
  await f.store().read("junk", forJunk.load);
  assert.equal(forJunk.loads(), 1, "闭集外的格不算命中");
  const forGood = counter(() => okReading());
  await f.store().read("good", forGood.load);
  assert.equal(forGood.loads(), 0, "合法的 ok 格照常命中");

  const forFail = counter(() => failedReading(iso(f.clock.now())));
  const failedResult = await f.store().read("never-ok", forFail.load);
  assert.deepEqual(failedResult, failedReading(iso(f.clock.now())));
  assert.equal(Object.hasOwn(cellsOnDisk(f.snapshotPath), "never-ok"), false, "非 ok 读数不写文件");
});

test("写回剔除文件里原有的坏格：合法的格保留，坏格不随写回繁殖", async (t) => {
  const f = fixture(t);
  seedJson(f.snapshotPath, {
    version: QUOTA_SNAPSHOT_VERSION,
    cells: { good: okReading(), junk: { nope: 1 }, failed: failedReading() },
  });
  await f.store().read("fresh", counter(() => okReading({ observedAt: iso(f.clock.now()) })).load);
  const cells = cellsOnDisk(f.snapshotPath);
  assert.deepEqual(Object.keys(cells).sort(), ["fresh", "good"], "坏格被剔除，合法的格与本次读数保留");
  assert.deepEqual(cells.good, okReading(), "合法的格原样保留");
});

test("快照暂时读不出（其它读错误）：放弃写回——别的格还在，本次读数照常返回", async (t) => {
  const f = fixture(t);
  await f.store().read("keep", counter(() => okReading()).load); // 先落一格
  // 注入读错误缝：之后的读一律 EACCES（非瞬态码，立即失败；EPERM/EBUSY 的有界瞬态
  // 重试是 withTransientRetry 的既有行为，另有测试）。
  const broken = f.store({ readFileFn: () => { throw readError("EACCES"); } });
  const produced = okReading({ observedAt: iso(f.clock.now()) });
  const result = await broken.read("fresh", counter(() => produced).load);
  assert.deepEqual(result, produced, "本次读数照常返回");
  assert.deepEqual(Object.keys(cellsOnDisk(f.snapshotPath)), ["keep"], "别的格没有被当空抹掉");
});

test("读失败兜底旧格有年龄上限：observedAt 距今超 1 小时不兜底；不可解析也不兜底", async (t) => {
  const f = fixture(t);
  // 旧格：恰好 1 小时前观察的、没有重置时刻的读数（余额类——重置时刻挡不住的那种）。
  const edgeOld = okReading({ observedAt: iso(T0 - QUOTA_SNAPSHOT_FALLBACK_MAX_AGE_MS) });
  seedJson(f.snapshotPath, {
    version: QUOTA_SNAPSHOT_VERSION,
    cells: { k: edgeOld, badDate: { ...okReading(), observedAt: "not-a-date" } },
  });
  const failing = () => failedReading(iso(f.clock.now()));
  const within = await f.store().read("k", counter(failing).load);
  assert.equal(within.observedAt, iso(T0 - QUOTA_SNAPSHOT_FALLBACK_MAX_AGE_MS), "恰好 1 小时的旧格仍兜底");
  f.clock.advance(1);
  const tooOld = await f.store().read("k", counter(failing).load);
  assert.deepEqual(tooOld, failedReading(iso(f.clock.now())), "超过 1 小时：不兜底，给本次失败读数");
  const unparseable = await f.store().read("badDate", counter(failing).load);
  assert.deepEqual(unparseable, failedReading(iso(f.clock.now())), "observedAt 不可解析：不兜底");
});

// ════ 同进程在途合并（按 键 + 是否 force 区分） ════

test("在途合并：并发的普通读只加载一次；force 不并入在途的普通读（一定自己真读）；收尾后回落到文件", async (t) => {
  const f = fixture(t);
  let plainLoads = 0;
  let forcedLoads = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const store = f.store();
  const p1 = store.read("k", async () => { plainLoads += 1; await gate; return okReading(); });
  const p2 = store.read("k", async () => { plainLoads += 1; await gate; return okReading(); });
  const p3 = store.read("k", async () => { forcedLoads += 1; return okReading({ observedAt: iso(f.clock.now()) }); }, { force: true });
  await new Promise((r) => setImmediate(r));
  assert.equal(plainLoads, 1, "并发的普通读合并成一次加载");
  assert.equal(forcedLoads, 1, "force 不并入在途的普通读：一定自己真读");
  release();
  const readings = await Promise.all([p1, p2, p3]);
  assert.equal(new Set(readings).size, 2, "普通读同一份，force 读是另一份");
  const next = counter(() => okReading());
  await store.read("k", next.load);
  assert.equal(next.loads(), 0, "在途表已清：下一次读直接命中文件");
});

// ════ 首轮运行：父目录不存在 ════

test("首轮运行：快照的父目录（多层）事先不存在，一次 read 后文件落盘且含这一格", async (t) => {
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, "quota-snapshot-first-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const nested = join(dir, "a", "b", "quota"); // 生产首次运行的形状：.wao/runs/quota/ 整条不存在
  const snapshotPath = join(nested, QUOTA_SNAPSHOT_FILE);
  const clock = makeClock();
  const store = createQuotaSnapshotStore({ path: snapshotPath, now: clock.now, sleepFn: async (ms) => clock.advance(ms) });
  const loaded = counter(() => okReading());
  const result = await store.read("k", loaded.load);
  assert.deepEqual(result, okReading(), "读数照常返回");
  assert.deepEqual(cellsOnDisk(snapshotPath).k, okReading(), "快照落盘且含这一格");
  assert.equal(existsSync(join(nested, "snapshot.lock")), false, "锁用后即删");
});

// ════ 解锁只删自己的锁 ════

test("解锁只删自己的锁：持锁窗口里锁被接管换新——放弃写回（不双写），迟到的解锁不动它", async (t) => {
  const f = fixture(t);
  let releaseLoad;
  const gate = new Promise((r) => { releaseLoad = r; });
  const pending = f.store().read("k", async () => {
    await gate; // 真读停在门外（真读不持锁）；放行后本方才抢锁
    return okReading();
  });
  await new Promise((r) => setImmediate(r));
  releaseLoad();
  // 让出两拍微任务：第一拍让真读收尾、第二拍让 commit 抢到锁（锁文件此刻已在场）
  // 而写回与解锁还在下一拍——正是"持锁窗口"。
  await Promise.resolve();
  await Promise.resolve();
  // 别的进程接管换上自己的新锁（真实的接管发生在本方持锁超时之后；文件级结果相同）。
  seedJson(f.lockPath, { holder: "hijacker-process", at: f.clock.now() });
  const result = await pending;
  assert.deepEqual(result, okReading(), "读数照常返回");
  assert.equal(existsSync(f.snapshotPath), false,
    "写盘前核对锁还是不是自己的：被接管就放弃写回，不双写");
  assert.equal(JSON.parse(readFileSync(f.lockPath, "utf8")).holder, "hijacker-process",
    "迟到的解锁核对持有者：别人的锁原样保留");
});

// ════ 缺省路径（只算路径，不写） ════

test("缺省路径 = 模块所在检出根/.wao/runs/quota/snapshot.json（不做主检出重定向）", () => {
  assert.equal(defaultPackageRoot(), ROOT, "模块自身位置推出的检出根 = 仓库根");
  assert.equal(defaultSnapshotPath(), join(ROOT, ...QUOTA_SNAPSHOT_DIR_SEGMENTS, QUOTA_SNAPSHOT_FILE),
    "开发工作树里也用本检出自己的快照，不写进主检出那份生产快照");
  assert.equal(
    defaultSnapshotPath({ packageRoot: join("Z:", "install-form") }),
    join("Z:", "install-form", ...QUOTA_SNAPSHOT_DIR_SEGMENTS, QUOTA_SNAPSHOT_FILE),
    "packageRoot 可注入（测试缝）",
  );
  const real = defaultSnapshotPath();
  assert.equal(isAbsolute(real), true);
  assert.ok(real.endsWith(join(...QUOTA_SNAPSHOT_DIR_SEGMENTS, QUOTA_SNAPSHOT_FILE)), "落在 .wao/runs/quota/snapshot.json");
  assert.equal(createQuotaSnapshotStore().path(), real, "不传 path 的 store 用同一份缺省路径");
});
