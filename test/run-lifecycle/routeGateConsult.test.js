// test/run-lifecycle/routeGateConsult.test.js
//
// 第 346 批：会审席位的派工路线核对（consultService.runConsult 集成）。
//
// 断言对应任务书：
//   - 席位不在 order/escalate → 拒派 lane_off_route，**任何席位派出之前**抛出
//     （dispatchFn 零调用、零组记录）；
//   - 带 routeWhy（CLI --why / MCP why）：照派，组记录与结果带 route 事实，
//     受理后逐席位按顺序记轮换（临时路线状态文件）；
//   - 被审 run（delivery-review）的作者族系取 run.started 身份事实（读不出=
//     未知不拦；族系核对本身在 routeCheck 单测钉）；
//   - 用途推导：--reviewed-run → delivery-review，否则 plan-review；
//   - routeCheckFn 注入缝被服务使用（缺省真实核对）。
//
// 全 DI 桩（consult.test.js 同款纪律）：dispatchFn/readTranscriptFn 注入，
// 路线状态文件与注册表夹具都在 tmpdir——零真实派发、零仓库相对路径。
// 嵌套派发门显式豁免（consult.test.js 同款；服务只经注入桩，零真实向下派发）。
process.env.WAO_ALLOW_NESTED_DISPATCH = "1";

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readRegistry, readRegistryAttempt } from "../../src/registry.js";
import { runConsult, rerenderConsultFromRecord } from "../../src/application/consultService.js";
import { LANE_OFF_ROUTE_CODE } from "../../src/application/routeCheck.js";
import { quotaReadingOk, quotaWindow } from "../../src/backends/quotaRead.js";

// ── 夹具 ─────────────────────────────────────────────────────────────────────

const LANES = {
  ok: true, path: "fixture", sha256: "ab".repeat(32), issues: [], rolesHint: [],
  lanes: [
    { id: "rev-1", backend: "claude-code", model: { id: "bigmodel-api/GLM-5" }, reasoning: {}, aliases: {} },
    { id: "rev-2", backend: "claude-code", model: { id: "gpt-5.6" }, reasoning: {}, aliases: {} },
    { id: "rev-3", backend: "claude-code", model: { id: "glm-4-air" }, reasoning: {}, aliases: {} },
    { id: "exp-z", backend: "claude-code", model: { id: "claude-opus-5" }, reasoning: {}, aliases: {} },
  ],
};

const ROUTES_RAW = {
  "plan-review": { order: [["rev-1"], ["rev-2"]], mode: "rotate", escalate: [] },
  "delivery-review": { order: [["rev-1"], ["rev-2"], ["rev-3"]], mode: "rotate", escalate: [] },
};

const peekEmpty = async () => ({ readings: new Map(), cacheKeys: new Map() });

async function makeHarness({ reviewedEvents, advisoryLines, routes = ROUTES_RAW } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-consultroute-"));
  const registryPath = join(dir, "agents.json");
  const laneOverrides = {};
  for (const lane of LANES.lanes) laneOverrides[lane.id] = { cwd: dir };
  writeFileSync(registryPath, JSON.stringify({ laneOverrides, routes }), "utf8");
  const attempt = await readRegistryAttempt(registryPath, LANES, {}, readRegistry);
  if (attempt.error) throw attempt.error;

  const calls = [];
  const dispatchFn = async (input) => {
    calls.push(input);
    return { accepted: true, runId: `run_seat_${input.agentId}_${calls.length}`, state: "pending" };
  };
  // 读不出席位转录 → 预算耗尽席位保持 pending（本文件不断言席位收集面）。
  // reviewedEvents 注入时返回它（作者转录可读的族系用例）。
  const readTranscriptFn = reviewedEvents
    ? async () => reviewedEvents
    : async () => { throw new Error("no transcript in fixture"); };
  let now = 0;
  const nowFn = () => now;
  const sleepFn = async (ms) => { now += ms; };

  const base = {
    briefText: "会审任务书\n\n## Q1 方案可行吗\n",
    seats: [{ agentId: "rev-1" }, { agentId: "rev-2" }],
    registryPath,
    runDir: join(dir, "runs"),
    consultsDir: join(dir, "consults"),
    budgetMs: 600000,
    budgetFloorMs: 0,
    pollIntervalMs: 1000,
    env: {},
    nowFn,
    sleepFn,
    registryAttempt: { registry: attempt.registry, error: null, laneFacts: attempt.registry, lanesDoc: attempt.lanesDoc },
    dispatchFn,
    readTranscriptFn,
    ...(advisoryLines ? { advisorySink: (line) => advisoryLines.push(line) } : {}),
    laneQuotaPeekFn: peekEmpty,
    routeStatePath: join(dir, "route-state.json"),
    // 核对的额度借读缝（与 leadPreflight 同名缝）——测试绝不读真实快照。
    quotaSnapshotPath: join(dir, "quota-snapshot.json"),
  };
  return {
    dir, base, calls, routeStatePath: base.routeStatePath,
    cleanup: () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } },
  };
}

/** 被审 run 的最小转录（作者族系用例）：run.started 带身份事实。 */
function authorEvents({ backend, modelId }) {
  return [{ type: "run.started", runId: "run_author_x", backend, model: { id: modelId } }];
}

async function withCapturedConsole(fn) {
  const stderr = [];
  const stdout = [];
  const origErr = console.error;
  const origLog = console.log;
  console.error = (...a) => { stderr.push(a.join(" ")); };
  console.log = (...a) => { stdout.push(a.join(" ")); };
  try {
    await fn();
  } finally {
    console.error = origErr;
    console.log = origLog;
  }
  return { stderr, stdout };
}

// ── 拒派：任何席位派出之前 ───────────────────────────────────────────────────

test("席位不在 order/escalate → 拒派 lane_off_route：零席位派出、零组记录", async () => {
  const h = await makeHarness();
  try {
    await assert.rejects(
      () => runConsult({ ...h.base, seats: [{ agentId: "rev-1" }, { agentId: "exp-z" }] }),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.equal(error.reasonCode, LANE_OFF_ROUTE_CODE);
        assert.ok(error.message.includes("exp-z"));
        assert.ok(error.message.includes("--why"));
        return true;
      },
    );
    assert.equal(h.calls.length, 0, "拒派在任何席位派出之前");
  } finally { h.cleanup(); }
});

// ── 照派：route 事实 + 逐席位轮换 ────────────────────────────────────────────

test("在 order 内照派：结果与组记录带 route 事实（ok），受理后逐席位记轮换", async () => {
  const h = await makeHarness();
  try {
    const result = await runConsult(h.base);
    assert.equal(result.route, "ok", "符合路线结果只带 \"ok\"");
    assert.equal(result.record.route.verdict, "ok", "组记录持久核对事实");
    assert.equal(result.record.route.purpose, "plan-review");
    assert.equal(h.calls.length, 2);
    assert.deepEqual(h.calls[0].routeFact, { purpose: "plan-review", verdict: "ok", expected: ["rev-1", "rev-2"] },
      "席位派发穿线 routeFact（进 run.started.route）");
    const doc = JSON.parse(readFileSync(h.routeStatePath, "utf8"));
    assert.equal(doc.rotation["plan-review"].lane, "rev-2", "逐席位按顺序记（最后一个是第二席）");
    assert.equal(doc.rotation["plan-review"].runId, "run_seat_rev-2_2");
  } finally { h.cleanup(); }
});

test("routeWhy（--why）：偏离照派 off_route_why，理由（脱敏后）进记录与派发事实", async () => {
  const h = await makeHarness();
  try {
    const result = await runConsult({ ...h.base, routeWhy: "用户指定", seats: [{ agentId: "rev-1" }, { agentId: "exp-z" }] });
    assert.deepEqual(result.route, {
      verdict: "off_route_why", purpose: "plan-review", expected: ["rev-1", "rev-2"], why: "用户指定",
    });
    assert.equal(result.record.route.verdict, "off_route_why");
    assert.equal(h.calls[1].routeFact.verdict, "off_route_why");
    assert.equal(h.calls[1].routeFact.why, "用户指定");
  } finally { h.cleanup(); }
});

test("席位紧张：advisorySink 与结果 routeNotes 带一行额度提醒，照派、route 仍 \"ok\"", async () => {
  const advisoryLines = [];
  const h = await makeHarness({ advisoryLines });
  // 服务用真实时钟核对，重置时刻按此刻算。
  const laneQuotaPeekFn = async () => ({
    readings: new Map([["rev-2", quotaReadingOk(
      { limits: [{ limitId: null, limitName: null, windows: [quotaWindow(10080, 90, Date.now() + 5 * 86_400_000)] }], balances: [] },
      new Date().toISOString(),
      "fake-source",
    )]]),
    cacheKeys: new Map([["rev-2", "K-rev-2"]]),
  });
  try {
    const result = await runConsult({ ...h.base, laneQuotaPeekFn });
    const reminder = "额度提醒：rev-2 紧张，剩 10%";
    assert.ok(advisoryLines.includes(reminder), `advisorySink：${advisoryLines.join(" | ")}`);
    assert.ok(result.routeNotes.includes(reminder));
    assert.equal(result.route, "ok");
    assert.equal(h.calls.length, 2, "只告知不拦");
  } finally { h.cleanup(); }
});

// ── 用途推导与作者族系（delivery-review） ────────────────────────────────────

test("带 --reviewed-run → delivery-review；作者族系取被审 run.started 身份事实（读不出不拦）", async () => {
  const h = await makeHarness();
  try {
    // 被审 run 的转录读不出 → 作者族系未知 → 不拦（照派），verdict=unsure。
    const result = await runConsult({ ...h.base, reviewedRunId: "run_author_x" });
    assert.equal(result.route.verdict, "unsure", "族系未知 = 没核全（不拦但不是 ok）");
    assert.equal(result.record.route.purpose, "delivery-review");
    assert.equal(h.calls[0].taskType, "delivery_review", "用途推导与 taskType 同源");
  } finally { h.cleanup(); }
});

test("路线表在场但该用途没写 → skipped：无行、无事实、不记轮换，照常扇出", async () => {
  const advisoryLines = [];
  const h = await makeHarness({
    advisoryLines,
    // 路线表在场，但 plan-review 没写。
    routes: { worker: { order: [["rev-2"]], mode: "first", escalate: [] } },
  });
  try {
    const result = await runConsult(h.base);
    assert.equal(result.route, undefined, "skipped = 无 route 事实");
    assert.equal(result.record.route, undefined, "组记录也不带 route");
    assert.deepEqual(advisoryLines.filter((l) => l.includes("路线")), [], "无路线提示行");
    assert.ok(!existsSync(h.routeStatePath), "skipped = 不记轮换（临时路线状态文件未建）");
    assert.equal(h.calls.length, 2, "核对 skipped 照常扇出");
  } finally { h.cleanup(); }
});

test("routeCheckFn 注入缝被服务使用（purpose/seats 传解析后的车道键）", async () => {
  const h = await makeHarness();
  try {
    const seen = [];
    const result = await runConsult({
      ...h.base,
      routeCheckFn: async (input) => {
        seen.push(input);
        return { status: "skipped", fact: null, lines: [], rotationEligible: false, purpose: input.purpose, seats: input.seats };
      },
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].purpose, "plan-review");
    assert.deepEqual(seen[0].seats, ["rev-1", "rev-2"]);
    assert.equal(result.route, undefined, "skipped = 无 route 事实");
    assert.ok(!existsSync(h.routeStatePath), "skipped = 不记轮换");
    assert.equal(h.calls.length, 2, "核对 skipped 照常扇出");
  } finally { h.cleanup(); }
});

// ── CLI 入口（consult run --why）─────────────────────────────────────────────

test("CLI consult run：--why 空值具名拒绝；非空穿线 runConsult 的 routeWhy", async () => {
  const { consultCommand } = await import("../../src/commands/consult.js");
  const dir = mkdtempSync(join(tmpdir(), "wao-consultroute-cli-"));
  try {
    const briefPath = join(dir, "brief.md");
    writeFileSync(briefPath, "会审任务书\n\n## Q1 方案可行吗\n", "utf8");
    const cfg = {
      registry: join(dir, "agents.json"),
      readRegistry: async () => { throw new Error("stub: registry unused by stub service"); },
      loadLanesConfigFn: () => LANES,
      runConsult: undefined,
    };
    // 空值拒绝（先于注册表读取）。
    await assert.rejects(
      () => consultCommand(["run", briefPath, "--seats", "rev-1", "--why", "  "], cfg),
      (error) => error.message.includes("--why expects a non-empty reason text"),
    );
    // 非空穿线（服务全桩——不真扇出）。
    const seen = [];
    const stub = async (input) => {
      seen.push(input);
      return {
        consultId: "consult_cli_stub", recordPath: join(dir, "consult.json"),
        round: 1, questions: [], brief: { path: null, sha256: "a".repeat(64) },
        budgetMs: 600000, elapsedMs: 1, seats: [], fieldDiff: [], fieldValues: {},
        bricks: { runtimeFacts: [], authorInSeats: null, reviewedAgentId: null, sessionIndependence: "未提供" },
      };
    };
    await withCapturedConsole(async () => {
      await consultCommand(["run", briefPath, "--seats", "rev-1", "--why", "用户指定", "--wait-timeout", "180000"], { ...cfg, runConsult: undefined }, { runConsult: stub });
    });
    assert.equal(seen[0]?.routeWhy, "用户指定", "routeWhy 穿线会审服务");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 作者族系（被审转录可读的三态）+ 重读回执 ─────────────────────────────────

test("作者转录可读：作者与某席同族系 → 拒派；跨族系 → 放行 verdict ok", async () => {
  // 作者 GLM（zcode + bigmodel-api/GLM-5）与席位 rev-1（GLM）同族 → 拒。
  const same = await makeHarness({ reviewedEvents: authorEvents({ backend: "zcode", modelId: "bigmodel-api/GLM-5" }) });
  try {
    await assert.rejects(
      () => runConsult({ ...same.base, reviewedRunId: "run_author_x" }),
      (error) => {
        assert.equal(error.name, "LaneOffRouteError");
        assert.ok(error.message.includes("同族系"), "同族系点名");
        return true;
      },
    );
    assert.equal(same.calls.length, 0, "拒派在任何席位派出之前");
  } finally { same.cleanup(); }

  // 作者 Claude 与两席（GLM / GPT）跨族 → 放行 verdict ok。
  const cross = await makeHarness({ reviewedEvents: authorEvents({ backend: "claude-code", modelId: "claude-opus-5" }) });
  try {
    const result = await runConsult({ ...cross.base, reviewedRunId: "run_author_x" });
    assert.equal(result.route, "ok", "跨族系照派且核全 → ok");
    assert.equal(result.record.route.verdict, "ok");
  } finally { cross.cleanup(); }
});

test("席位族系未知：放行、verdict unsure、提示行走 advisorySink；路线结果随组记录持久", async () => {
  const advisoryLines = [];
  const h = await makeHarness({ advisoryLines });
  try {
    // rev-2 无 backend/model → 族系未知 → 不拦、verdict unsure。
    const seats = [{ agentId: "rev-1" }, { agentId: "rev-2" }];
    const agentsUnknown = { "rev-1": { backend: "claude-code", model: { id: "gpt-5.6" } }, "rev-2": null };
    const result = await runConsult({
      ...h.base,
      seats,
      routeCheckFn: async (input) => {
        // 用 routeCheck 的真实现 + 未知族系夹具（agentsById 覆写）。
        const { checkConsultSeats } = await import("../../src/application/routeCheck.js");
        return checkConsultSeats({
          ...input,
          purpose: "delivery-review",
          reviewedRunHint: undefined,
          agentsById: agentsUnknown,
          authorIdentity: { backend: "claude-code", modelId: "claude-opus-5" },
          peekFn: peekEmpty,
        });
      },
    });
    assert.equal(result.route.verdict, "unsure", "席位族系未知 = 没核全");
    assert.equal(typeof advisoryLines.find((l) => l.includes("族系未知")), "string", "提示行送到 advisorySink");
  } finally { h.cleanup(); }
});

test("重读（rerenderConsultFromRecord）：记录里的 verdict=ok 事实回放为字符串 \"ok\"；unsure 回放为对象", async () => {
  const h = await makeHarness();
  try {
    const created = await runConsult(h.base);
    assert.equal(created.route, "ok");
    mkdirSync(h.base.consultsDir, { recursive: true });
    const recordPath = join(h.base.consultsDir, `${created.consultId}.json`);
    writeFileSync(recordPath, JSON.stringify(created.record), "utf8");
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    const rerendered = await rerenderConsultFromRecord({
      record,
      runDir: h.base.runDir,
      consultsDir: h.base.consultsDir,
      readTranscriptFn: async () => { throw new Error("no transcript in fixture"); },
      env: {},
      nowFn: () => Date.now() + 10 ** 12, // 预算必已过——读取面只回放事实
    });
    assert.equal(rerendered.route, "ok", "verdict ok 的记录事实重读为字符串 \"ok\"（与创建回执一致）");

    // unsure 记录 → 回放为对象（回执看得出没核全）。作者转录读不出 → 族系未知 → unsure。
    const unsure = await makeHarness();
    try {
      const result = await runConsult({ ...unsure.base, reviewedRunId: "run_author_x" });
      assert.equal(result.route.verdict, "unsure");
      const recordPath2 = join(unsure.base.consultsDir, `${result.consultId}.json`);
      mkdirSync(unsure.base.consultsDir, { recursive: true });
      writeFileSync(recordPath2, JSON.stringify(result.record), "utf8");
      const rerendered2 = await rerenderConsultFromRecord({
        record: JSON.parse(readFileSync(recordPath2, "utf8")),
        runDir: unsure.base.runDir,
        consultsDir: unsure.base.consultsDir,
        readTranscriptFn: async () => { throw new Error("no transcript in fixture"); },
        env: {},
        nowFn: () => Date.now() + 10 ** 12,
      });
      assert.deepEqual(rerendered2.route, result.route, "unsure 记录回放为同一对象");
    } finally { unsure.cleanup(); }
  } finally { h.cleanup(); }
});
