// test/application/routeState.test.js
//
// 派工路线状态文件（src/application/routeState.js）。全部用注入的文件路径，夹具
// 目录用 mkdtempSync 建在仓库的 scratch 槽（.wao/runs/，gitignore）下，每个用例
// 结束即删——绝不碰真实的 route-state.json。锁与原子写复用 quotaSnapshot 抽出的
// withExclusiveFileLock（其行为由 quotaSnapshot.test.js 钉）。
//
// 钉住的声称：
//   - 读：缺失/不可读/坏 JSON/顶层不是对象 → 当空；rotation 条目要带 lane/runId/at
//     才收，regenTight 只收 true（坏条目不繁殖）；
//   - updateRegenTight：true 记紧张、false 解除（删键）；只在标记真的要变时写
//     （已是目标状态=不进锁不写盘）；返回 {changed, wrote}；
//   - recordRotation：记 用途 → {lane, runId, at}；毫秒转 ISO；同值重复记不写；
//     非法参数（空用途/空 lane/runId/缺 at）不写；
//   - 写盘原子：成功与失败都不留 *.new-* 残余与锁文件；
//   - 被占的锁（未过期）在预算内拿不到：不改文件，返回 wrote:false；
//   - 缺省路径 = 模块检出根/.wao/runs/quota/route-state.json（与快照同槽）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  defaultRouteStatePath,
  readRouteState,
  recordRotation,
  ROUTE_STATE_VERSION,
  updateRegenTight,
} from "../../src/application/routeState.js";
import { defaultPackageRoot, defaultSnapshotPath } from "../../src/application/quotaSnapshot.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const T0 = Date.parse("2026-12-21T08:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

/** 夹具：仓库 scratch 槽里的独占目录（.wao/runs/，gitignore；绝不碰真实路线状态文件）。 */
function scratch(t, name) {
  const base = join(ROOT, ".wao", "runs");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, `route-state-${name}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const writeFile = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
};
const readRaw = (path) => JSON.parse(readFileSync(path, "utf8"));

test("缺省路径 = 模块检出根/.wao/runs/quota/route-state.json（与快照同槽；只算路径，不 IO）", () => {
  assert.equal(defaultRouteStatePath(), join(defaultPackageRoot(), ".wao", "runs", "quota", "route-state.json"));
  assert.equal(defaultRouteStatePath({ packageRoot: "D:/somewhere" }), join("D:/somewhere", ".wao", "runs", "quota", "route-state.json"));
  assert.ok(isAbsolute(defaultRouteStatePath()));
});

test("读：缺失/坏 JSON/顶层不是对象 → 当空（真文件夹具）", (t) => {
  const dir = scratch(t, "read");
  const path = join(dir, "route-state.json");
  assert.deepEqual(readRouteState(path), { version: ROUTE_STATE_VERSION, rotation: {}, regenTight: {} }, "缺失当空");
  writeFile(path, "不是 JSON{{{");
  assert.deepEqual(readRouteState(path), { version: ROUTE_STATE_VERSION, rotation: {}, regenTight: {} }, "坏 JSON 当空");
  writeFile(path, JSON.stringify([1, 2]));
  assert.deepEqual(readRouteState(path), { version: ROUTE_STATE_VERSION, rotation: {}, regenTight: {} }, "数组顶层当空");
  // 坏条目丢弃，好条目保留。
  writeFile(path, JSON.stringify({
    version: 99,
    rotation: {
      "worker": { lane: "a", runId: "r1", at: iso(T0) },
      "bogus": { lane: "" },
      "bad2": { lane: "a", runId: "r2" }, // 缺 at
    },
    regenTight: { '"k1"': true, '"k2"': "yes", '"k3"': false },
  }));
  assert.deepEqual(readRouteState(path), {
    version: ROUTE_STATE_VERSION,
    rotation: { worker: { lane: "a", runId: "r1", at: iso(T0) } },
    regenTight: { '"k1"': true },
  });
});

test("updateRegenTight：只在标记变化时写；true 记紧张、false 解除（删键）", async (t) => {
  const dir = scratch(t, "tight");
  const path = join(dir, "route-state.json");
  // 空文件：记 true → 写。
  let result = await updateRegenTight(path, { '"k1"': true }, { now: () => T0 });
  assert.deepEqual(result, { changed: true, wrote: true });
  assert.deepEqual(readRaw(path), { version: ROUTE_STATE_VERSION, rotation: {}, regenTight: { '"k1"': true } });
  // 同值再记：不写（changed=false）。
  result = await updateRegenTight(path, { '"k1"': true }, { now: () => T0 });
  assert.deepEqual(result, { changed: false, wrote: false });
  // 解除：删键并写。
  result = await updateRegenTight(path, { '"k1"': false }, { now: () => T0 });
  assert.deepEqual(result, { changed: true, wrote: true });
  assert.deepEqual(readRaw(path), { version: ROUTE_STATE_VERSION, rotation: {}, regenTight: {} });
  // 已是 false 再解除：不写。
  result = await updateRegenTight(path, { '"k1"': false }, { now: () => T0 });
  assert.deepEqual(result, { changed: false, wrote: false });
  // rotation 不被紧张标记的写回抹掉。
  await recordRotation(path, "worker", { lane: "a", runId: "r1", at: T0 }, { now: () => T0 });
  await updateRegenTight(path, { '"k2"': true }, { now: () => T0 });
  assert.deepEqual(readRaw(path).rotation.worker, { lane: "a", runId: "r1", at: iso(T0) });
  assert.deepEqual(readRaw(path).regenTight, { '"k2"': true });
  // 空清单/非法键：不写。
  assert.deepEqual(await updateRegenTight(path, {}, { now: () => T0 }), { changed: false, wrote: false });
  assert.deepEqual(await updateRegenTight(path, { '"k9"': "yes" }, { now: () => T0 }), { changed: false, wrote: false });
});

test("recordRotation：用途 → {lane, runId, at}；毫秒转 ISO；同值不重写；非法参数不写", async (t) => {
  const dir = scratch(t, "rotation");
  const path = join(dir, "route-state.json");
  const result = await recordRotation(path, "plan-review", { lane: "a", runId: "run_1", at: T0 }, { now: () => T0 });
  assert.deepEqual(result, { wrote: true, entry: { lane: "a", runId: "run_1", at: iso(T0) } });
  assert.deepEqual(readRaw(path), {
    version: ROUTE_STATE_VERSION,
    rotation: { "plan-review": { lane: "a", runId: "run_1", at: iso(T0) } },
    regenTight: {},
  });
  // 同值重复记：不写。
  assert.deepEqual(await recordRotation(path, "plan-review", { lane: "a", runId: "run_1", at: T0 }, { now: () => T0 }), { wrote: false, entry: { lane: "a", runId: "run_1", at: iso(T0) } });
  // 换一单：覆盖写。
  await recordRotation(path, "plan-review", { lane: "b", runId: "run_2", at: iso(T0 + 1) }, { now: () => T0 });
  assert.deepEqual(readRaw(path).rotation["plan-review"], { lane: "b", runId: "run_2", at: iso(T0 + 1) });
  // 非法参数：不写、不抛。
  assert.deepEqual(await recordRotation(path, "", { lane: "a", runId: "r", at: T0 }, { now: () => T0 }), { wrote: false, entry: null });
  assert.deepEqual(await recordRotation(path, "worker", { lane: "", runId: "r", at: T0 }, { now: () => T0 }), { wrote: false, entry: null });
  assert.deepEqual(await recordRotation(path, "worker", { lane: "a", runId: "r", at: undefined }, { now: () => T0 }), { wrote: false, entry: null });
  assert.equal(readRaw(path).rotation.worker, undefined);
});

test("被占的锁（未过期）在预算内拿不到：不改文件，wrote:false；过期锁可接管；写盘不留残余", async (t) => {
  const dir = scratch(t, "lock");
  const path = join(dir, "route-state.json");
  writeFile(path, JSON.stringify({ version: 1, rotation: {}, regenTight: {} }));
  // 一把活着的外来锁（持有者"别人"、时刻刚盖戳）：预算 0 → 不等不写。
  const lockPath = join(dir, "route-state.lock");
  writeFile(lockPath, JSON.stringify({ holder: "someone-else", at: T0 }));
  let result = await updateRegenTight(path, { '"k"': true }, { now: () => T0, lockWaitMs: 0 });
  assert.deepEqual(result, { changed: false, wrote: false });
  assert.deepEqual(readRaw(path).regenTight, {}, "文件没被动过");
  // 锁过期（时刻早于 stale 上限）：接管并写成功。
  result = await updateRegenTight(path, { '"k"': true }, { now: () => T0 + 60_000, lockWaitMs: 0 });
  assert.deepEqual(result, { changed: true, wrote: true });
  assert.deepEqual(readRaw(path).regenTight, { '"k"': true });
  // 写盘后无残余（锁与临时文件都不留）。
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes(".new-")), []);
  assert.equal(existsSync(lockPath), false, "解锁后锁文件不在");
});

test("缺省路径与快照同槽（同一目录，只差文件名）", () => {
  assert.equal(dirname(defaultRouteStatePath()), dirname(defaultSnapshotPath()));
});

// ── 续修第二轮：瞬时读错绝不当空写回；锁等待有界；未知顶层键保留 ─────────────

const epermReadFn = (badPath) => (file) => {
  if (file === badPath) { const e = new Error("EPERM（测试注入）"); e.code = "EPERM"; throw e; }
  return readFileSync(file, "utf8");
};

test("瞬时读错（EPERM）：公开 readRouteState 当空；写入侧放弃、绝不拿空底稿覆盖原文件", async (t) => {
  const dir = scratch(t, "eperm");
  const path = join(dir, "route-state.json");
  writeFile(path, JSON.stringify({ version: 1, rotation: { worker: { lane: "a", runId: "r1", at: iso(T0) } }, regenTight: { '"k"': true } }));
  const before = readFileSync(path, "utf8");
  // 公开读：unreadable 当空（只读面语义）。
  assert.deepEqual(readRouteState(path, { readFileFn: epermReadFn(path) }), { version: ROUTE_STATE_VERSION, rotation: {}, regenTight: {} });
  // 写入侧：锁外快查遇到 unreadable 放弃，不写。
  const result = await updateRegenTight(path, { '"k2"': true }, { readFileFn: epermReadFn(path), now: () => T0 });
  assert.deepEqual(result, { changed: false, wrote: false }, "unreadable 不当'没变化'，也不写");
  assert.equal(readFileSync(path, "utf8"), before, "原文件一字不动（别的用途的轮换记录与别的缓存键的标记都在）");
});

test("锁等待有界：活锁（未过期）在场、lockWaitMs > 0 → 在等待上限内返回、不写盘（真实时钟）", async (t) => {
  const dir = scratch(t, "lock-wait");
  const path = join(dir, "route-state.json");
  writeFile(path, JSON.stringify({ version: 1, rotation: {}, regenTight: {} }));
  const lockPath = join(dir, "route-state.lock");
  writeFile(lockPath, JSON.stringify({ holder: "someone-else", at: Date.now() })); // 刚盖戳的活锁
  const started = Date.now();
  const result = await updateRegenTight(path, { '"k"': true }, { lockWaitMs: 80 });
  const elapsed = Date.now() - started;
  assert.deepEqual(result, { changed: false, wrote: false }, "拿不到锁：不写");
  assert.ok(elapsed < 1500, `在等待上限内返回（实际 ${elapsed}ms，冻住的时钟会在这里挂死）`);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { version: 1, rotation: {}, regenTight: {} }, "文件没被动过");
  // 清掉活锁再验证等待过后能接管。
  rmSync(lockPath, { force: true });
  assert.deepEqual((await updateRegenTight(path, { '"k"': true }, { now: () => Date.now() })), { changed: true, wrote: true });
});

test("写回保留文件里认不得的顶层键；recordRotation 保留已有 regenTight", async (t) => {
  const dir = scratch(t, "unknown-keys");
  const path = join(dir, "route-state.json");
  writeFile(path, JSON.stringify({ version: 1, rotation: {}, regenTight: { '"k1"': true }, futureField: { x: 1 } }));
  await updateRegenTight(path, { '"k2"': true }, { now: () => T0 });
  const afterTight = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(afterTight.futureField, { x: 1 }, "认不得的顶层键原样保留");
  assert.deepEqual(afterTight.regenTight, { '"k1"': true, '"k2"': true });
  // recordRotation 写 rotation 时已有的 regenTight 不被抹掉。
  await recordRotation(path, "worker", { lane: "a", runId: "r1", at: T0 }, { now: () => T0 });
  const afterRotation = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(afterRotation.regenTight, { '"k1"': true, '"k2"': true }, "记轮换保留紧张标记");
  assert.deepEqual(afterRotation.rotation.worker, { lane: "a", runId: "r1", at: iso(T0) });
  assert.deepEqual(afterRotation.futureField, { x: 1 });
});

test("锁文件的持有者核对不用状态文件的 readFileFn 测试缝：缝对锁路径抛错也照常接管过期锁", async (t) => {
  const dir = scratch(t, "lock-seam");
  const path = join(dir, "route-state.json");
  writeFile(path, JSON.stringify({ version: 1, rotation: {}, regenTight: {} }));
  const lockPath = join(dir, "route-state.lock");
  writeFile(lockPath, JSON.stringify({ holder: "stale-holder", at: Date.now() - 60_000 })); // 过期锁
  // 缝只对锁文件路径抛错（状态文件照常可读）——若实现把这条缝传给锁核对，接管会失败。
  const seam = (file) => { if (file === lockPath) { const e = new Error("EPERM（测试注入）"); e.code = "EPERM"; throw e; } return readFileSync(file, "utf8"); };
  const result = await updateRegenTight(path, { '"k"': true }, { readFileFn: seam, now: () => Date.now() });
  assert.deepEqual(result, { changed: true, wrote: true }, "锁核对按真实读取：过期锁照常接管");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).regenTight, { '"k"': true });
});
