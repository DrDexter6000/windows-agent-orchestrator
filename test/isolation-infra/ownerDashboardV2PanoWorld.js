// test/isolation-infra/ownerDashboardV2PanoWorld.js
//
// 第 237 批的夹具：一份带"件"的快照（续修两轮、交付审查、方案会审、失败、没动静……）和一条真实的服务端链
// （/api/overview、/api/workers、/api/attention 都由真实服务端从快照算出）。不是测试文件（manifest 只登记
// *.test.js）：ownerDashboardV2Tasks.test.js（模型）与 ownerDashboardV2Pano.test.js（画出来的节点）共用它。

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOwnerDashboardServer } from "../../src/ownerDashboardServer.js";

export const GEN = "2026-11-26T10:42:18.000Z";

// 第 241 批：长期链接口令（服务每次鉴权都读这个文件），以及 Host 核对要用的固定端口。
const LINK_KEY_DIR = mkdtempSync(join(tmpdir(), "wao-dash-pano-key-"));
const LINK_KEY_FILE = join(LINK_KEY_DIR, "link.key");
const LINK_KEY = "ab".repeat(32);
export const TEST_PORT = 18094;
export const TEST_HOST = `127.0.0.1:${TEST_PORT}`;
writeFileSync(LINK_KEY_FILE, LINK_KEY);
process.on("exit", () => { try { rmSync(LINK_KEY_DIR, { recursive: true, force: true }); } catch { /* 已不在 */ } });

function drive(handler, { method = "GET", url = "/", headers = {} } = {}) {
  const req = { method, url, headers: { host: TEST_HOST, ...headers } };
  const state = { statusCode: 200, headers: {}, body: "" };
  const res = {
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    writeHead(status) { state.statusCode = status; },
    write(c) { state.body += typeof c === "string" ? c : Buffer.from(c).toString("utf8"); },
    end(c) { if (c !== undefined) this.write(c); },
  };
  return Promise.resolve(handler(req, res)).then(() => ({ status: state.statusCode, headers: state.headers, body: state.body }));
}

export const GEN_MS = Date.parse(GEN);
export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
export const ago = (ms) => new Date(GEN_MS - ms).toISOString();
export const COMMIT = (ch) => ch.repeat(40);
export const NONE = { status: "none", reason: null };

export const snapProject = (slug, name = slug) => ({ slug, name, repo: "available", branchesObservedAt: GEN, consultRecords: "available" });
export function snapRun(runId, over = {}) {
  return {
    runId,
    project: { slug: "shop-api", name: "shop-api" },
    availability: "ok",
    state: "completed",
    terminal: true,
    liveness: "terminal",
    stage: "terminal",
    agentId: "glm-pro",
    laneId: "glm-pro",
    roleId: "coder",
    readOnly: false,
    deliveryRequested: false,
    title: `title of ${runId}`,
    titleBasis: "first_line",
    taskType: "code",
    typeBasis: "persisted",
    startedAt: ago(5 * HOUR),
    terminalAt: ago(4 * HOUR),
    terminalSeq: null,
    stageSince: ago(5 * HOUR),
    lastEffectAt: ago(4 * HOUR),
    quietSince: ago(5 * HOUR),
    quietSinceSeq: null,
    lastVitalAt: ago(4 * HOUR),
    lastHeartbeatAt: null,
    lastProcessActiveAt: null,
    retryOf: null,
    parentRunId: null,
    delivery: null,
    failure: null,
    capacity: null,
    lineageRootRunId: runId,
    lineageRootConflict: false,
    supersessionUndeterminable: false,
    legalDecision: null,
    supersededByRunId: null,
    ...over,
  };
}
export const snapLive = (runId, over = {}) => snapRun(runId, {
  state: "running", terminal: false, liveness: "progress", stage: "active", terminalAt: null, startedAt: ago(10 * MIN), lastEffectAt: ago(MIN), ...over,
});
export const snapDelivery = (over = {}) => ({
  settlement: { status: "settled", reason: "delivery_settled" },
  commit: COMMIT("c"),
  changedCount: 3,
  verification: { status: "passed", reverify: NONE },
  acceptance: { status: "pending", decidedAt: null, decidedSeq: null },
  settledAt: ago(HOUR),
  settledSeq: null,
  ambiguous: false,
  packagingFailure: null,
  isolationFailure: null,
  branchPresent: true,
  ...over,
});
export const snapSeat = (runId, q1, over = {}) => ({ agentId: `seat_${runId}`, runId, runState: q1 === null ? "running" : "completed", q1, replied: q1 !== null, ...over });
export const snapConsult = (over = {}) => ({
  consultId: "consult_order", projectSlug: "shop-api", createdAt: ago(25 * MIN), reviewedRunId: "run_rev", q1Declared: true, declaredFields: null, seats: [], ...over,
});
export const snapshotOf = ({ runs = [], consults = [], projects = [snapProject("shop-api")] } = {}) => ({ generatedAt: GEN, projects, runs, consults });
export const other = (over = {}) => ({ project: { slug: "docs-site", name: "docs-site" }, ...over });

export async function chain(snapshot, now = GEN_MS) {
  const readModel = { async refresh() {}, snapshot: (args) => ({ ...snapshot, generatedAt: new Date(args.now).toISOString() }) };
  const s = createOwnerDashboardServer({ runDir: "/server/owned/runs", env: {}, nowFn: () => now, port: TEST_PORT, linkKeyFile: LINK_KEY_FILE, createReadModelFn: () => readModel });
  assert.equal(await s.refreshNow(), "ready");
  const get = async (url) => {
    const r = await drive(s.handler, { url, headers: { authorization: `Bearer ${s.token}` } });
    assert.equal(r.status, 200, url);
    return JSON.parse(r.body);
  };
  return { overview: await get("/api/overview"), workers: await get("/api/workers"), attention: await get("/api/attention") };
}

/**
 * The shop, as tasks: a task with two rounds (the newer one running), a delivered task whose three
 * reviewers disagree (and whose delivery has waited 3 hours), a plan review with one reviewer still out,
 * a failed run, a silent running run, a plain finished one, a fresh delivery nobody has taken yet,
 * and a delivery the Lead already took.
 */
export function taskSnapshot() {
  const seat = (runId, lane, over = {}) => snapRun(runId, { title: `Review ${runId}`, laneId: lane, agentId: lane, taskType: "delivery_review", startedAt: ago(2 * HOUR), terminalAt: ago(100 * MIN), ...over });
  const runs = [
    snapRun("run_l1", {
      title: "Fix login timeout", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("1"), acceptance: { status: "rejected", decidedAt: ago(150 * MIN), decidedSeq: null }, settledAt: ago(3 * HOUR) }),
    }),
    snapLive("run_l2", { title: "Fix login timeout (round 2)", parentRunId: "run_l1", lineageRootRunId: "run_l1", startedAt: ago(12 * MIN), lastEffectAt: ago(20_000) }),
    snapRun("run_ex", { title: "Order export", deliveryRequested: true, startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), delivery: snapDelivery({ commit: COMMIT("e"), settledAt: ago(3 * HOUR), settledSeq: 7 }) }),
    seat("run_ex_s1", "sol"),
    seat("run_ex_s2", "astra"),
    seat("run_ex_s3", "kimi"),
    snapRun("run_pc1", { title: "Plan: cache", taskType: "plan_review", laneId: "opus", agentId: "opus", startedAt: ago(30 * MIN), terminalAt: ago(20 * MIN) }),
    snapRun("run_pc2", { title: "Plan: cache", taskType: "plan_review", laneId: "sol", agentId: "sol", startedAt: ago(30 * MIN), terminalAt: ago(15 * MIN) }),
    snapLive("run_pc3", { title: "Plan: cache", taskType: "plan_review", laneId: "kimi", agentId: "kimi", startedAt: ago(30 * MIN), lastEffectAt: ago(MIN) }),
    snapRun("run_bad", { title: "Broke", state: "failed", startedAt: ago(50 * MIN), terminalAt: ago(30 * MIN), terminalSeq: 90, failure: { category: "provider_error", code: "backend_error" } }),
    snapLive("run_quiet", { title: "Slow job", startedAt: ago(70 * MIN), liveness: "silent", quietSince: ago(40 * MIN), quietSinceSeq: 138, lastEffectAt: ago(40 * MIN) }),
    snapRun("run_done", { title: "Done one", startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
    snapRun("run_fresh", { title: "Fresh delivery", deliveryRequested: true, startedAt: ago(2 * HOUR), terminalAt: ago(35 * MIN), delivery: snapDelivery({ commit: COMMIT("f"), settledAt: ago(30 * MIN) }) }),
    snapRun("run_acc", { title: "Taken delivery", deliveryRequested: true, startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR), delivery: snapDelivery({ commit: COMMIT("a"), acceptance: { status: "accepted", decidedAt: ago(HOUR), decidedSeq: null }, settledAt: ago(2 * HOUR) }) }),
    snapLive("run_docs", other({ title: "Home page copy", startedAt: ago(5 * MIN), lastEffectAt: ago(30_000) })),
  ];
  const consults = [
    snapConsult({ consultId: "consult_ex", reviewedRunId: "run_ex", createdAt: ago(2 * HOUR), seats: [snapSeat("run_ex_s1", "PASS"), snapSeat("run_ex_s2", "FIX_FIRST"), snapSeat("run_ex_s3", "PASS_WITH_NOTES")] }),
    snapConsult({ consultId: "consult_plan", reviewedRunId: null, createdAt: ago(31 * MIN), seats: [snapSeat("run_pc1", "PASS"), snapSeat("run_pc2", "PASS"), snapSeat("run_pc3", null)] }),
  ];
  return snapshotOf({ runs, consults, projects: [snapProject("shop-api"), snapProject("docs-site")] });
}

/**
 * 第 244 批的现场（第 242b 那条线）：根 → 两轮续修（都还在等裁决）→ 一轮被收下 → 下一轮空 diff
 * 失败；根转录已关线（各运行的 lineageClosedAt 都是那条事件的时间）。关线后旧轮次的 awaiting_decision
 * 与空 diff 那一轮的 failed 都按 lineage_closed 了结：全景 / 此刻都不该再画它。
 */
export function closedLineageSnapshot() {
  const closedAt = ago(HOUR);
  const round = (runId, over) => snapRun(runId, { deliveryRequested: true, lineageClosedAt: closedAt, ...over });
  const runs = [
    round("run_ln1", {
      title: "Fix login timeout", startedAt: ago(7 * HOUR), terminalAt: ago(6 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("1"), settledAt: ago(5 * HOUR), settledSeq: 21 }),
    }),
    round("run_ln2", {
      title: "Fix login timeout, round 2", lineageRootRunId: "run_ln1", parentRunId: "run_ln1",
      startedAt: ago(5 * HOUR), terminalAt: ago(4.5 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("2"), settledAt: ago(4 * HOUR), settledSeq: 22 }),
    }),
    round("run_ln3", {
      title: "Fix login timeout, round 3", lineageRootRunId: "run_ln1", parentRunId: "run_ln2",
      startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR),
      delivery: snapDelivery({ commit: COMMIT("3"), settledAt: ago(3 * HOUR), acceptance: { status: "accepted", decidedAt: ago(2.5 * HOUR), decidedSeq: 23 } }),
    }),
    round("run_ln4", {
      title: "Fix login timeout, smoke", lineageRootRunId: "run_ln1", parentRunId: "run_ln3",
      startedAt: ago(3 * HOUR), terminalAt: ago(2.5 * HOUR), state: "failed",
      failure: { category: "delivery_packaging_failed", code: "empty_diff" },
      // 空 diff 打包失败：收口判定 settled / packaging_failed，没有提交、没有验证、没有分支。
      delivery: snapDelivery({
        settlement: { status: "settled", reason: "packaging_failed" },
        commit: null,
        changedCount: null,
        verification: null,
        acceptance: { status: null, decidedAt: null, decidedSeq: null },
        settledAt: ago(2.5 * HOUR),
        packagingFailure: "empty_diff",
        branchPresent: false,
      }),
    }),
  ];
  return snapshotOf({ runs });
}

