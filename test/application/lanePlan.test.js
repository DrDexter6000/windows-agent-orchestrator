// test/application/lanePlan.test.js
//
// 344 批：application/lanePlan.js 的单元钉——`wao lanes` 与 lead_preflight 的
// lanePlan 共用的这一个函数（computeLanePlan / quotaReadingFor / preflightLanePlan）。
// 覆盖：
//   - computeLanePlan 三条路：没写路线表（plan=null + 状态照备 + **不碰**路线状态
//     文件）、整表降级（issues 透出 + 状态照备 + 不碰状态文件）、写了路线表（完整
//     计算 + persist 落盘紧张标记）；
//   - persist=false（预检的只读面）：紧张标记变了也不写盘；
//   - quotaReadingFor：读数缺失兜成 no_source 闭集形状；
//   - quotaSnapshot store 的 peek：只借新鲜格、绝不调 load、不落盘；
//   - peekLaneQuotaFromSnapshot（预检的额度借读）三分类：作用域算出来了而快照里
//     没有新鲜格（或预算超时）→ read_failed(snapshot_miss)（→ 额度未知、firm=false）；
//     contextOf null → no_source；contextOf {ok:false} → 原因码如实透传。
//     全程不写快照、不起任何读取。
// 一律注入临时路径（snapshotPath/routeStatePath）——绝不读写真实快照与路线状态文件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeLanePlan, preflightLanePlan, quotaReadingFor } from "../../src/application/lanePlan.js";
import { peekLaneQuotaFromSnapshot } from "../../src/application/laneQuota.js";
import { createQuotaSnapshotStore } from "../../src/application/quotaSnapshot.js";
import { makeLaneFactsHandle } from "../../src/registry.js";
import { noQuotaSource, quotaReadingFailed } from "../../src/backends/quotaRead.js";

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

const NOW = Date.UTC(2026, 11, 22, 8, 0);
const okReading = (over = {}) => ({
  status: "ok", reasonCode: null,
  limits: [{ limitId: "codex", limitName: "Codex", windows: [
    { windowMins: 10080, usedPercent: 50, resetsAt: NOW / 1000 + 86_400 * 3, nextRegen: null },
  ] }],
  resetCredits: null, ordinaryUsageAllowed: null, balances: [],
  observedAt: "2026-12-22T08:00:00.000Z", source: "codex-app-server", ...over,
});
const rollingReading = (usedPercent) => ({
  status: "ok", reasonCode: null,
  limits: [{ limitId: "codex", limitName: "Codex", windows: [
    { windowMins: 10080, usedPercent, resetsAt: null, nextRegen: { percent: 2, at: NOW / 1000 + 3600 } },
  ] }],
  resetCredits: null, ordinaryUsageAllowed: null, balances: [],
  observedAt: "2026-12-22T08:00:00.000Z", source: "codex-app-server",
});

const LANES_DOC = {
  ok: true, sha256: "c".repeat(64),
  lanes: [
    { id: "sol", backend: "codex", model: { id: "gpt-sol" } },
    { id: "astra", backend: "codex", model: { id: "gpt-astra" } },
  ],
  issues: [], rolesHint: [],
};

/** 最小视图（buildLanesView 形状的子集——computeLanePlan 只用 lanes/registryLanes）。 */
const fakeView = (over = {}) => ({
  state: "ok",
  lanes: [
    { id: "sol", family: "GPT", dispatchHold: null, traits: undefined },
    { id: "astra", family: "GPT", dispatchHold: null, traits: undefined },
  ],
  registryLanes: [],
  ...over,
});

function tmpEnv() {
  const dir = mkdtempSync(join(tmpdir(), "wao-laneplan-"));
  return { dir, routeStatePath: join(dir, "route-state.json"), snapshotPath: join(dir, "snapshot.json") };
}

test("computeLanePlan：没写路线表 → plan=null、额度状态照备（缺省规则）、不碰路线状态文件", async () => {
  const { dir, routeStatePath } = tmpEnv();
  try {
    const handle = makeLaneFactsHandle(LANES_DOC); // 对象注入缝：routes=null、issues=[]
    const readings = new Map([
      ["sol", okReading()],
      ["astra", noQuotaSource("2026-12-22T08:00:00.000Z")],
    ]);
    const { plan, quotaStates } = await computeLanePlan({
      laneHandle: handle, view: fakeView(), quotaById: readings, quotaCacheKeys: new Map(),
      quotaObservedAt: "2026-12-22T08:00:00.000Z", nowMs: NOW, routeStatePath,
    });
    assert.equal(plan, null, "没写路线表 → plan=null");
    assert.equal(quotaStates.sol.state, "normal", "有读数 → 状态照备（缺省规则）");
    assert.equal(quotaStates.astra.state, "untracked", "没有读数 → untracked");
    assert.equal(existsSync(routeStatePath), false, "不碰路线状态文件");
  } finally { cleanupDir(dir); }
});

test("computeLanePlan：整表降级 → issues 透出、状态照备、不碰路线状态文件", async () => {
  const { dir, routeStatePath } = tmpEnv();
  const doc = { ...LANES_DOC };
  writeFileSync(join(dir, "agents.json"), JSON.stringify({
    laneOverrides: { sol: {} },
    routes: { worker: { order: ["sol"], mode: "最快" } },
  }), "utf8");
  try {
    const handle = makeLaneFactsHandle(doc, { registryPath: join(dir, "agents.json") });
    const { plan, quotaStates } = await computeLanePlan({
      laneHandle: handle, view: fakeView(), quotaById: new Map([["sol", okReading()]]), quotaCacheKeys: new Map(),
      quotaObservedAt: "2026-12-22T08:00:00.000Z", nowMs: NOW, routeStatePath,
    });
    assert.deepEqual(plan.purposes, {}, "降级不算用途");
    assert.equal(plan.issues.length, 1, "降级说明随 issues 透出");
    assert.match(plan.issues[0], /mode 不合法/);
    assert.equal(quotaStates.sol.state, "normal", "降级时状态按缺省规则照备（额度表状态列不缺词）");
    assert.equal(existsSync(routeStatePath), false, "不碰路线状态文件");
  } finally { cleanupDir(dir); }
});

test("computeLanePlan：写了路线表 → 完整计算；persist=true 落盘紧张标记、persist=false 只读不写", async () => {
  const doc = { ...LANES_DOC };
  const dir = mkdtempSync(join(tmpdir(), "wao-laneplan-routes-"));
  const routeStatePath = join(dir, "route-state.json");
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { sol: {} },
    routes: { worker: { order: ["sol", "astra"], mode: "rotate" } },
  }), "utf8");
  try {
    const handle = makeLaneFactsHandle(doc, { registryPath });
    const base = {
      laneHandle: handle, view: fakeView(),
      quotaCacheKeys: new Map([["sol", "k-sol"], ["astra", "k-sol"]]),
      quotaObservedAt: "2026-12-22T08:00:00.000Z", nowMs: NOW, routeStatePath,
    };
    // 剩 19%（rolling tight）：persist=true → 标记落盘；pick 仍给（紧张的格留在池里）。
    const tight = await computeLanePlan({
      ...base,
      quotaById: new Map([["sol", rollingReading(81)], ["astra", rollingReading(81)]]),
    });
    assert.equal(tight.plan.purposes.worker.pick, "sol", "都紧张且剩得一样多 → 原顺序");
    assert.equal(tight.plan.purposes.worker.firm, true, "读数已知 → firm");
    assert.equal(tight.quotaStates.sol.state, "tight", "剩 19% ≤ 20 → 紧张");
    assert.deepEqual(
      JSON.parse(readFileSync(routeStatePath, "utf8")),
      { version: 1, rotation: {}, regenTight: { "k-sol": true } },
      "persist=true：紧张标记按缓存键落盘",
    );

    // persist=false（预检面）：标记变了也不写盘（文件内容原样）。
    const other = mkdtempSync(join(tmpdir(), "wao-laneplan-nopersist-"));
    try {
      const routeStatePath2 = join(other, "route-state.json");
      const noWrite = await computeLanePlan({
        ...base,
        routeStatePath: routeStatePath2,
        persist: false,
        quotaById: new Map([["sol", rollingReading(81)], ["astra", rollingReading(81)]]),
      });
      assert.equal(noWrite.quotaStates.sol.state, "tight", "状态照算");
      assert.equal(existsSync(routeStatePath2), false, "persist=false：不写盘");
    } finally { cleanupDir(other); }
  } finally { cleanupDir(dir); }
});

test("computeLanePlan：内部调用（includeAdoptedCells）的产物另带本次算好的额度状态；公共调用不带", async () => {
  const { dir, routeStatePath } = tmpEnv();
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { sol: {} },
    routes: { worker: { order: ["sol"], mode: "first" } },
  }), "utf8");
  try {
    const base = {
      laneHandle: makeLaneFactsHandle(LANES_DOC, { registryPath }), view: fakeView(),
      quotaById: new Map([["sol", okReading()]]), quotaCacheKeys: new Map(),
      quotaObservedAt: "2026-12-22T08:00:00.000Z", nowMs: NOW, routeStatePath, persist: false,
    };
    const pub = await computeLanePlan(base);
    assert.deepEqual(Object.keys(pub.plan).sort(), ["issues", "notes", "purposes"]);
    const internal = await computeLanePlan({ ...base, includeAdoptedCells: true });
    assert.equal(internal.plan.quotaStates, internal.quotaStates);
  } finally { cleanupDir(dir); }
});

test("quotaReadingFor：有的读数原样返回；缺的兜成 no_source 闭集形状", () => {
  const readings = new Map([["sol", okReading()]]);
  assert.equal(quotaReadingFor(readings, "sol", "at"), readings.get("sol"));
  const fallback = quotaReadingFor(new Map(), "ghost", "2026-12-22T08:00:00.000Z");
  assert.deepEqual(fallback, noQuotaSource("2026-12-22T08:00:00.000Z"));
  assert.deepEqual(quotaReadingFor(null, "sol", "at"), noQuotaSource("at"));
});

// ── quotaSnapshot.peek/peekAll：只借新鲜格，绝不调 load、不落盘 ───────────────

test("peek/peekAll：新鲜格原样给；过了新鲜线给 null 且不触发 load；整批恰读一次文件；不写盘", async () => {
  const { dir, snapshotPath } = tmpEnv();
  try {
    // Lead 侧 30 分钟新鲜线（与 peekLaneQuotaFromSnapshot 缺省同一 ttl）。
    const store = createQuotaSnapshotStore({ path: snapshotPath, now: () => NOW, ttlMs: 30 * 60_000 });
    await store.read("k1", async () => okReading());
    assert.ok(existsSync(snapshotPath), "read 路径照常落盘（对照组）");
    // peek：新鲜格直接给，不调 load（peek 没有 load 参数——结构上就无法真读）。
    const fresh = store.peek("k1");
    assert.equal(fresh?.status, "ok", "新鲜格借得到");
    assert.equal(fresh.observedAt, "2026-12-22T08:00:00.000Z");
    // peekAll：整批一次文件读，各自的格各归各。
    const batch = store.peekAll(["k1", "k2"]);
    assert.equal(batch.get("k1")?.status, "ok", "批里有新鲜格");
    assert.equal(batch.get("k2"), null, "没有的格=null");
    // 过了 30 分钟新鲜线：peek/peekAll 给 null（旧格不兜底、load 结构上不可能被调）。
    const later = createQuotaSnapshotStore({ path: snapshotPath, now: () => NOW + 31 * 60_000, ttlMs: 30 * 60_000 });
    assert.equal(later.peek("k1"), null, "过期格 peek=null（不兜底旧格）");
    assert.equal(later.peekAll(["k1"]).get("k1"), null, "过期格 peekAll=null");
    assert.equal(later.peek("missing-key"), null, "没有的格 peek=null");
    const before = readFileSync(snapshotPath, "utf8");
    later.peek("k1");
    later.peekAll(["k1", "k2"]);
    assert.equal(readFileSync(snapshotPath, "utf8"), before, "peek/peekAll 不写盘");
  } finally { cleanupDir(dir); }
});

test("peekLaneQuotaFromSnapshot：未接线/无读取器 → no_source；真工厂路径下不起子进程（快照借读）", async () => {
  const { dir, snapshotPath } = tmpEnv();
  try {
    // 未接线车道：no_source，不问读取器（与 collectLaneQuota 同一门）。
    const readings = await peekLaneQuotaFromSnapshot({
      lanes: [{ id: "off", wiring: "unwired" }],
      agents: {},
      snapshotPath,
      now: () => NOW,
    });
    assert.equal(readings.readings.get("off").status, "no_source");
    assert.equal(readings.cacheKeys.size, 0, "未接线没有缓存键");
    assert.equal(readings.readings.get("off").observedAt, "2026-12-22T08:00:00.000Z", "观测时刻用注入时钟");
    assert.equal(existsSync(snapshotPath), false, "全程不写快照");
  } finally { cleanupDir(dir); }
});

// ── preflightLanePlan：预检路径的整段（视图自备、额度只借快照、persist=false）──

test("preflightLanePlan：路线表写了 → lanePlan 同源（与 computeLanePlan 同一产物）；额度快照没有 → firm=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-laneplan-preflight-"));
  const routeStatePath = join(dir, "route-state.json");
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { sol: {}, astra: {} },
    routes: { worker: { order: ["sol", "astra"], mode: "rotate" } },
  }), "utf8");
  try {
    const handle = makeLaneFactsHandle(LANES_DOC, { registryPath });
    // 额度快照是空的 → 每条车道 read_failed(snapshot_miss) → unknown → firm=false；
    // 挑选照常（unknown 不算紧张也不算不可用）。
    const plan = await preflightLanePlan({
      laneHandle: handle,
      lanesDoc: LANES_DOC,
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents: { sol: { id: "sol", backend: "codex", model: { id: "gpt-sol" } }, astra: { id: "astra", backend: "codex", model: { id: "gpt-astra" } } },
      nowMs: NOW,
      routeStatePath,
      peekFn: async () => ({
        readings: new Map([
          ["sol", quotaReadingFailed("snapshot_miss", "2026-12-22T08:00:00.000Z", "codex-app-server")],
          ["astra", quotaReadingFailed("snapshot_miss", "2026-12-22T08:00:00.000Z", "codex-app-server")],
        ]),
        cacheKeys: new Map([["sol", "k"], ["astra", "k"]]),
      }),
    });
    assert.ok(plan, "路线表写了 → plan 在场");
    assert.equal(plan.purposes.worker.pick, "sol", "额度未知照常挑（unknown 当正常用）");
    assert.equal(plan.purposes.worker.firm, false, "额度未知 → firm=false");
    assert.equal(existsSync(routeStatePath), false, "预检面不写路线状态文件");
  } finally { cleanupDir(dir); }
});

test("preflightLanePlan：没写路线表 → null（peekFn 一被调就抛错——能抓住越权借读的回归）；车道表不可用 → null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-laneplan-pf-null-"));
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ laneOverrides: { sol: {} } }), "utf8");
  try {
    const handle = makeLaneFactsHandle(LANES_DOC, { registryPath });
    // 344 续修三：peek 桩一被调就抛错——没写路线表时借读根本不该发生；桩若被调，
    // preflightLanePlan 直接拒绝，测试即红。
    const peekBoom = async () => { throw new Error("没写路线表不得借读额度"); };
    const noRoutes = await preflightLanePlan({
      laneHandle: handle, lanesDoc: LANES_DOC,
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents: {}, nowMs: NOW, routeStatePath: join(dir, "rs.json"),
      peekFn: peekBoom,
    });
    assert.equal(noRoutes, null, "没写路线表 → null（借读零发生）");
    const badTable = await preflightLanePlan({
      laneHandle: handle,
      lanesDoc: { ok: false, path: "x", sha256: null, lanes: [], issues: ["坏"], rolesHint: [] },
      inventory: { agents: [], issues: [], issuesTruncated: false },
      registryAgents: {}, nowMs: NOW, routeStatePath: join(dir, "rs.json"),
      peekFn: peekBoom,
    });
    assert.equal(badTable, null, "车道表不可用 → null（借读零发生）");
    assert.equal(existsSync(join(dir, "rs.json")), false, "两条路都不碰路线状态文件");
  } finally { cleanupDir(dir); }
});
