// test/registry-roles/laneReadSurfacesSnapshot.test.js
//
// 车道信息分层（只读投影面）的**等价快照**：同一组代表性夹具（车道表 + 画像 +
// 私有注册表：**启用的**暂停车道、无画像车道、画像形状坏的车道、未启用车道、
// 自包含 agents 条目、合法 ownerRules、孤儿画像键、坏 costTier/peak 降级）在
//   - `wao lanes`（文本与 --json；另含车道表结构坏 / 车道表缺失 / 注册表坏 /
//     重复车道 id 四种坏输入场景——旧代码不论表好坏都单独读画像，画像块与暂停
//     原话不得丢；重复 id 时两行各显示自己的型号与暂停原话）
//   - `lead_preflight` 的 lanes 与 workers
//   - `registry list`（文本与 --json）
//   - 派发事实行（laneFactsLine）与规则摘要（buildLaneRules + stderr 渲染）
// 的输出逐字段冻结在 fixtures/lane-read-surfaces/snapshots.json。重构前后逐字段
// 一致即通过；读取面输出有任何变化都必须在这里显式再生成（有意变更的评审点）。
//
// 生成方式（有意变更快照时；默认只比对，不写盘）：
//   $env:WAO_LANE_READ_SNAPSHOTS='update'; npm run test:one -- test/registry-roles/laneReadSurfacesSnapshot.test.js
// 快照里所有绝对路径归一成 <repo>/<fixtures>——同一份快照在任意工作树/机器上成立。
// 时钟固定（2026-11-26 周四 15:00 北京时间）：高峰行与"此刻"标签确定。
// 启用的暂停车道用 zcode backend（无 PATH CLI 探测面）：readyState 恒 unknown，
// 快照不受宿主 PATH 影响。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { lanesCommand } from "../../src/commands/lanes.js";
import { registryCommand } from "../../src/commands/registry.js";
import { aggregateLeadPreflight } from "../../src/application/leadPreflight.js";
import { getRegistryInventoryWithIssues } from "../../src/application/registryInventory.js";
import { laneFactsLine } from "../../src/application/laneFactsLine.js";
import { buildLaneRules, renderLaneRulesLines } from "../../src/application/laneRules.js";
import { projectLaneProfiles } from "../../src/application/laneProfile.js";
import { createQuotaCache } from "../../src/application/laneQuota.js";
import { lanesDocFromRaw } from "../../src/dispatchResolution.js";
import { registryFromDoc, readLaneTraits } from "../../src/registry.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const FIXTURE_REL = "test/fixtures/lane-read-surfaces";
const FIXTURE_ROOT = join(REPO_ROOT, FIXTURE_REL);
const REGISTRY_PATH = join(FIXTURE_ROOT, "agents.json");
const LANES_REL_PATH = `${FIXTURE_REL}/lanes.json`;
const TRAITS_REL_PATH = `${FIXTURE_REL}/lane-traits.json`;
const SNAPSHOT_PATH = join(FIXTURE_ROOT, "snapshots.json");
// 2026-11-26（周四）15:00 北京时间（固定 UTC+8）——alpha 的 14:00–18:00 高峰内。
const CLOCK = Date.UTC(2026, 10, 26, 15, 0) - 8 * 60 * 60 * 1000;

const readJson = (abs) => JSON.parse(readFileSync(abs, "utf8"));
const toPosix = (p) => p.split("\\").join("/");

// 344 批：额度缺省就读——快照跑法注入零读取器缝（全部 no_source、不问真实能力、
// 不读用户环境、不碰真实快照文件），no_source 的 observedAt 用同一固定时钟，快照
// 不随真实时间漂移。
const noReaderQuotaSeam = () => ({
  cache: createQuotaCache(),
  userEnvReader: async () => undefined,
  readerFor: () => null,
  now: () => CLOCK,
});

/** 快照里的绝对路径归一：工作树根 → <repo>、夹具目录 → <fixtures>（两种分隔符都归一），
 *  命中路径的串统一成正斜杠——快照不随工作树位置/平台分隔符变化。 */
function normalizePaths(value) {
  if (typeof value === "string") {
    let out = value.split(REPO_ROOT).join("<repo>").split(toPosix(REPO_ROOT)).join("<repo>");
    out = out.split(FIXTURE_ROOT).join("<fixtures>").split(toPosix(FIXTURE_ROOT)).join("<fixtures>");
    if (out.includes("<repo>") || out.includes("<fixtures>")) out = toPosix(out);
    return out;
  }
  if (Array.isArray(value)) return value.map(normalizePaths);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, normalizePaths(v)]));
  }
  return value;
}

function loadFixtureInputs() {
  const lanesDoc = lanesDocFromRaw(readFileSync(join(FIXTURE_ROOT, "lanes.json"), "utf8"), { path: LANES_REL_PATH });
  assert.equal(lanesDoc.ok, true, `夹具车道表必须结构合法：${JSON.stringify(lanesDoc.issues)}`);
  const traitsResult = readLaneTraits(TRAITS_REL_PATH);
  assert.equal(traitsResult.state, "ok", "夹具画像必须形状合法（顶层）");
  const agentsDoc = readJson(REGISTRY_PATH);
  // 本次请求一个句柄（车道信息唯一合成入口）。lacking injected traits, the
  // handle would read config/lane-traits.json itself — inject the fixture.
  const handle = registryFromDoc(agentsDoc, lanesDoc, { laneTraits: traitsResult });
  return { lanesDoc, traitsResult, agentsDoc, handle };
}

async function captureConsole(fn) {
  const lines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => { lines.push(a.map(String).join(" ")); };
  console.error = (...a) => { lines.push(a.map(String).join(" ")); };
  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await fn();
  } finally {
    console.log = origLog;
    console.error = origErr;
    if (savedExitCode !== undefined) process.exitCode = savedExitCode;
    else process.exitCode = undefined;
  }
  return lines;
}

async function buildSnapshot() {
  const { lanesDoc, traitsResult, handle } = loadFixtureInputs();

  // ── wao lanes（文本 + JSON）──
  const lanesConfig = {
    registry: REGISTRY_PATH,
    runDir: FIXTURE_ROOT,
    loadLanesConfigFn: () => lanesDoc,
    readLaneTraitsFn: () => traitsResult,
    nowMsFn: () => CLOCK,
    laneQuota: noReaderQuotaSeam(),
  };
  const lanesTextLines = await captureConsole(() => lanesCommand(["--registry", REGISTRY_PATH, "--run-dir", FIXTURE_ROOT], lanesConfig));
  let lanesJsonCaptured = null;
  await captureConsole(async () => {
    const orig = console.log;
    console.log = (s) => { lanesJsonCaptured = JSON.parse(s); };
    try {
      await lanesCommand(["--json", "--registry", REGISTRY_PATH, "--run-dir", FIXTURE_ROOT], lanesConfig);
    } finally { console.log = orig; }
  });

  // ── registry list（文本 + JSON）──
  const registryConfig = { registry: REGISTRY_PATH, runDir: FIXTURE_ROOT, lanesDocFn: () => lanesDoc };
  const registryTextLines = await captureConsole(() => registryCommand(
    ["list", "--registry", REGISTRY_PATH, "--run-dir", FIXTURE_ROOT], registryConfig,
  ));
  let registryJsonCaptured = null;
  await captureConsole(async () => {
    const orig = console.log;
    console.log = (s) => { registryJsonCaptured = JSON.parse(s); };
    try {
      await registryCommand(["list", "--registry", REGISTRY_PATH, "--run-dir", FIXTURE_ROOT, "--format", "json"], registryConfig);
    } finally { console.log = orig; }
  });

  // ── lead_preflight：workers + lanes（固定时钟；注入夹具来源，不读真实配置）──
  const preflight = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/fixture-workspace", gitHead: "a".repeat(40), dirty: false },
    registryPath: REGISTRY_PATH,
    runDir: FIXTURE_ROOT,
    userEnvReader: async () => undefined,
    getRegistryInventoryFn: async () => getRegistryInventoryWithIssues({
      registryPath: REGISTRY_PATH,
      runDir: FIXTURE_ROOT,
      lanesMergeDoc: lanesDoc,
    }),
    lanesMergeDoc: lanesDoc,
    // 新路径：入口一次的读取结果整个传给聚合器（275 批收口——laneFacts 从这里取，
    // 聚合器不补读）；画像走聚合器的默认投影（从同一句柄，ownerRules/costTier 取
    // 私有注册表夹具的值）。
    registryAttempt: { registry: handle, error: null, laneFacts: handle, lanesDoc },
    laneProfilesFn: () => projectLaneProfiles({ handle, nowMs: CLOCK }),
    nowMsFn: () => CLOCK,
    listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
    workerContextFn: () => null,
    openItemsFn: async () => [],
    consultFailuresFn: async () => [],
    countProjectBucketsFn: async () => 0,
    gateStatusFn: async () => ({ free: true }),
  });

  // ── 坏输入场景：车道表结构坏 / 车道表缺失 / 注册表坏（旧代码同样渲染画像块）──
  const badLanesDoc = lanesDocFromRaw(
    readFileSync(join(FIXTURE_ROOT, "lanes-invalid.json"), "utf8"),
    { path: `${FIXTURE_REL}/lanes-invalid.json` },
  );
  const missingLanesDoc = { ok: true, path: `${FIXTURE_REL}/lanes-missing.json`, sha256: null, lanes: [], issues: [], rolesHint: [] };
  // 手改出重复车道 id：两行各显示自己的型号（按行配对，不按 id 归并）；暂停原话
  // 住私有注册表 lanePolicy（275 批起按 id 一份）——两行同取 lanePolicy["dup"] 的
  // 原话（夹具注册表带 "dup"）。
  const duplicateLaneDoc = {
    ok: true,
    path: `${FIXTURE_REL}/lanes-duplicate.json`,
    sha256: "dd".repeat(32),
    issues: [],
    rolesHint: [],
    lanes: [
      { id: "dup", backend: "codex", model: { id: "dup-model-a" }, reasoning: { effort: "low" }, aliases: {} },
      { id: "dup", backend: "codex", model: { id: "dup-model-b" }, reasoning: { effort: "high" }, aliases: {} },
    ],
  };
  const BAD_REGISTRY_PATH = join(FIXTURE_ROOT, "agents-bad.json");
  const captureLaneRun = async (registryPathArg, loadDoc) => {
    const config = {
      registry: registryPathArg,
      runDir: FIXTURE_ROOT,
      loadLanesConfigFn: () => loadDoc,
      readLaneTraitsFn: () => traitsResult,
      nowMsFn: () => CLOCK,
      laneQuota: noReaderQuotaSeam(),
    };
    const textLines = await captureConsole(() => lanesCommand(["--registry", registryPathArg, "--run-dir", FIXTURE_ROOT], config));
    let json = null;
    await captureConsole(async () => {
      const orig = console.log;
      console.log = (s) => { json = JSON.parse(s); };
      try {
        await lanesCommand(["--json", "--registry", registryPathArg, "--run-dir", FIXTURE_ROOT], config);
      } finally { console.log = orig; }
    });
    return { text: textLines.join("\n"), json };
  };
  const badInputs = {
    laneTableInvalid: await captureLaneRun(REGISTRY_PATH, badLanesDoc),
    laneTableMissing: await captureLaneRun(REGISTRY_PATH, missingLanesDoc),
    registryInvalid: await captureLaneRun(BAD_REGISTRY_PATH, lanesDoc),
    duplicateLaneIds: await captureLaneRun(REGISTRY_PATH, duplicateLaneDoc),
  };

  // ── 派发事实行（句柄优先；旧实现回退到显式传入的文档——同一份输出）──
  const factsOpts = { handle, lanesDoc, traitsResult, nowMsFn: () => CLOCK };
  const laneFacts = {
    alpha: laneFactsLine("alpha", factsOpts),
    paused: laneFactsLine("paused", factsOpts),
    bare: laneFactsLine("bare", factsOpts),
    missing_lane: laneFactsLine("no-such-lane", factsOpts),
  };

  // ── 规则摘要（构造 + stderr 渲染）──
  const laneRules = buildLaneRules({ handle, lanesDoc, traitsResult, nowMsFn: () => CLOCK });
  const laneRulesLines = renderLaneRulesLines(laneRules);

  return normalizePaths({
    lanes: { text: lanesTextLines.join("\n"), json: lanesJsonCaptured },
    registryList: { text: registryTextLines.join("\n"), json: registryJsonCaptured },
    leadPreflight: {
      workers: preflight.workers,
      lanes: preflight.lanes,
      now: preflight.now,
      // 344 批：派工路线（夹具注册表没写 routes → null；worker 上下文之外恒带键）。
      lanePlan: preflight.lanePlan,
      observations: preflight.observations,
      warnings: preflight.warnings,
      registryIssues: preflight.registryIssues,
    },
    laneFacts,
    laneRules,
    laneRulesLines,
    badInputs,
  });
}

test("只读投影面等价快照：wao lanes / lead_preflight / registry list / 派发事实行与规则摘要", async () => {
  const snapshot = await buildSnapshot();
  if (process.env.WAO_LANE_READ_SNAPSHOTS === "update") {
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
    return; // update 模式只写快照，不比对（生成后另跑一次断言）
  }
  const expected = readJson(SNAPSHOT_PATH);
  assert.deepEqual(snapshot, expected,
    "读取面输出与冻结快照不一致——若是有意变更，按文件头命令再生成快照并在评审中点名");
});

// 预检的 lanes 走**生产默认投影**（不注入 laneProfilesFn/laneTraits 替身）：默认
// 从本次请求的注册表句柄取车道视图与画像结果。旧代码的默认路径读本安装真实配置，
// 因此这条只在新代码（句柄携带车道事实）上成立——它钉住"默认路径也走句柄"。
test("预检 lanes 默认投影：句柄车道视图 + 合法 ownerRules + 名册/画像同一份暂停映射", async () => {
  const { lanesDoc, handle } = loadFixtureInputs();
  const result = await aggregateLeadPreflight({
    workspaceBinding: { bound: true, source: "call_target", root: "/fixture-workspace", gitHead: "a".repeat(40), dirty: false },
    registryPath: REGISTRY_PATH,
    runDir: FIXTURE_ROOT,
    userEnvReader: async () => undefined,
    getRegistryInventoryFn: async () => getRegistryInventoryWithIssues({
      registryPath: REGISTRY_PATH,
      runDir: FIXTURE_ROOT,
      lanesMergeDoc: lanesDoc,
    }),
    lanesMergeDoc: lanesDoc,
    registryAttempt: { registry: handle, error: null, laneFacts: handle, lanesDoc },
    // 不注入 laneProfilesFn：走聚合器的默认投影（从读取结果里的车道事实句柄）。
    nowMsFn: () => CLOCK,
    listRunsFn: async () => ({ runs: [], matchedCount: 0, unresolvedCount: 0 }),
    workerContextFn: () => null,
    openItemsFn: async () => [],
    consultFailuresFn: async () => [],
    countProjectBucketsFn: async () => 0,
    gateStatusFn: async () => ({ free: true }),
  });
  assert.ok(result.lanes != null, "默认投影在场（不注入替身函数）");
  assert.deepEqual(result.lanes.rows.map((row) => row.id), ["alpha", "paused", "disabled"],
    "行序=车道表声明序；坏画像车道省略、无画像车道不出现");
  assert.deepEqual(result.lanes.ownerRules, ["夹具规则一：非高峰优先派低价车道", "夹具规则二：越级要写理由"],
    "合法 ownerRules 走完整投影");
  assert.equal(result.now.beijing, "周四 15:00", "固定时钟的北京时间标签");
  // 344 批：夹具注册表没写 routes → lanePlan=null（键在场，"没写"不是失败）。
  assert.equal(result.lanePlan, null, "没写路线表 → lanePlan=null（默认投影同口径）");
  const pausedWorker = result.workers.find((w) => w.id === "paused");
  assert.equal(pausedWorker.dispatchHold, "夹具：暂停派发（Owner 原话）", "启用的暂停车道进名册且带暂停说明");
  assert.equal(handle.laneById("paused").dispatchHold, pausedWorker.dispatchHold,
    "名册的暂停说明与车道画像同一份暂停映射");
});
