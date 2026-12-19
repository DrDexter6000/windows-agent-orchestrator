// test/application/openFailures.test.js
//
// 第 270 批：未收尾失败清单——看板与 lead_preflight 共用的那一份推导。
//   G  grouping  同一谱系连败几轮是一件；同一场会审的多个失败席位是一件；不同的事分开
//   N  next      wait（同一件事里还有运行没结束）/ decide（有交付等裁决）/ handle（其余）
//   A  age       终态时刻读不出 → 仍进清单，sinceMs 为 null（年龄未知）
//   R  read-only 只读运行（没有 wao/run_* 分支）也在清单里
//   P  project   只列一个项目桶与全量计算逐条一致
//   S  serial    同一项目的并发调用串行（刷新不重叠）
//   L  line      lead_preflight 的一行：总件数 / 最老几天 / 可处理那件的 runId 与命令
//
// 快照形状与 ownerAttention 的派生输入一致（字段齐全的最小行）；桶目录用真实文件。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createOwnerReadModel } from "../../src/application/ownerReadModel.js";
import { deliveryStillWithLead, deriveOwnerAttention } from "../../src/application/ownerAttention.js";
import {
  OPEN_FAILURE_LINE_MAX_CHARS,
  createProjectOpenFailures,
  leadAttentionCandidates,
  openFailuresOf,
  openFailuresOpenItemLine,
  openFailuresReminderLine,
  pruneBlockedRunIdsForRunDir,
} from "../../src/application/openFailures.js";

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ago = (ms) => new Date(NOW - ms).toISOString();

const runRow = (runId, over = {}) => ({
  runId,
  project: { slug: "shop", name: "shop" },
  availability: "ok",
  state: "completed",
  terminal: true,
  liveness: "terminal",
  stage: "terminal",
  agentId: "coder",
  laneId: "coder",
  roleId: "coder",
  readOnly: false,
  deliveryRequested: false,
  title: `title ${runId}`,
  titleBasis: "first_line",
  taskType: "code",
  typeBasis: "persisted",
  startedAt: ago(4 * HOUR),
  terminalAt: ago(3 * HOUR),
  terminalSeq: 2,
  stageSince: ago(3 * HOUR),
  lastEffectAt: ago(3 * HOUR),
  quietSince: null,
  quietSinceSeq: null,
  lastVitalAt: ago(3 * HOUR),
  lastHeartbeatAt: null,
  lastProcessActiveAt: null,
  retryOf: null,
  parentRunId: null,
  delivery: null,
  failure: { category: "provider_error", code: "backend_error" },
  capacity: null,
  lineageRootRunId: runId,
  lineageRootConflict: false,
  lineageClosedAt: null,
  supersessionUndeterminable: false,
  legalDecision: null,
  superseded: null,
  supersededByRunId: null,
  ...over,
});

const failedRun = (runId, over = {}) => runRow(runId, { state: "failed", ...over });
const liveRun = (runId, over = {}) => runRow(runId, { state: "running", terminal: false, liveness: "progress", stage: "active", terminalAt: null, ...over });

/** 一份交付：已收口（delivery_settled）、还没裁决（awaitingDecision 为 true）。 */
const awaitingDelivery = () => ({
  commit: "c".repeat(40),
  settlement: { status: "settled", reason: "delivery_settled" },
  verification: { status: "passed", reverify: { status: "none", reason: null } },
  acceptance: { status: "pending" },
  settledAt: ago(2 * HOUR),
  settledSeq: null,
  ambiguous: false,
  branchPresent: true,
  branches: null,
});

const snapshotOf = (runs, consults = []) => ({
  generatedAt: ago(0),
  projects: [{ slug: "shop", name: "shop", repo: "available", branchesObservedAt: ago(0), consultRecords: "available" }],
  runs,
  consults,
});

const seatRun = (runId, over = {}) => failedRun(runId, { taskType: "plan_review", title: `review ${runId}`, ...over });

const attentionOf = (snapshot) => deriveOwnerAttention(snapshot, { now: NOW });

// ===== G) grouping =====

test("G1: 同一谱系连败三轮是一件；同一场方案会审的两个失败席位是一件；不同的事各一件", () => {
  const runs = [
    // 一个谱系：根 + 两轮续修都失败（都在 24 小时内）。
    failedRun("run_root", { lineageRootRunId: "run_root", startedAt: ago(9 * HOUR), terminalAt: ago(8 * HOUR) }),
    failedRun("run_r2", { lineageRootRunId: "run_root", startedAt: ago(7 * HOUR), terminalAt: ago(6 * HOUR) }),
    failedRun("run_r3", { lineageRootRunId: "run_root", startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
    // 一场方案会审的两个失败席位。
    seatRun("run_pc1", { startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    seatRun("run_pc2", { startedAt: ago(3 * HOUR), terminalAt: ago(90 * MIN) }),
    // 另一件事。
    failedRun("run_other", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ];
  const consults = [{
    consultId: "consult_plan", projectSlug: "shop", createdAt: ago(3 * HOUR), reviewedRunId: null, q1Declared: false,
    seats: [
      { agentId: "seat_a", runId: "run_pc1", runState: "failed", q1: null, replied: false },
      { agentId: "seat_b", runId: "run_pc2", runState: "failed", q1: null, replied: false },
    ],
  }];
  const items = openFailuresOf(snapshotOf(runs, consults), attentionOf(snapshotOf(runs, consults)));
  assert.equal(items.length, 3, `三件事：${JSON.stringify(items)}`);
  const lineage = items.find((item) => item.runIds.includes("run_root"));
  assert.deepEqual(lineage.runIds, ["run_root", "run_r2", "run_r3"], "连败三轮按失败先后排成一件");
  assert.equal(lineage.latestRunId, "run_r3", "最近失败的那轮");
  assert.equal(lineage.sinceMs, Date.parse(ago(8 * HOUR)), "年龄从最早那次失败算");
  assert.equal(lineage.projectSlug, "shop");
  const review = items.find((item) => item.runIds.includes("run_pc1"));
  assert.deepEqual(review.runIds, ["run_pc1", "run_pc2"], "同一场会审的两个失败席位是一件");
  assert.equal(review.taskKey, "consult:shop:consult_plan");
  assert.deepEqual(items.find((item) => item.runIds.includes("run_other")).runIds, ["run_other"]);
});

test("G2: 已了结的失败（后续成功 / 谱系关线）不在清单里；同一件事里新的一轮成功不会被当成未了结", () => {
  const runs = [
    failedRun("run_closed", { lineageClosedAt: ago(2 * HOUR), startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR) }),
    failedRun("run_ok", { startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }),
    runRow("run_later_ok", { lineageRootRunId: "run_ok", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    failedRun("run_open", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(items.map((item) => item.runIds), [["run_open"]]);
});

// ===== N) next =====

test("N1: wait —— 同一件事里还有运行没结束；不提示关线", () => {
  const runs = [
    failedRun("run_f1", { startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    liveRun("run_f2", { lineageRootRunId: "run_f1", startedAt: ago(30 * MIN) }),
  ];
  const [item] = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.equal(item.next, "wait");
  const line = openFailuresOpenItemLine({ items: [item], now: NOW });
  assert.match(line, /^open item: 1 unresolved failed task\(s\); oldest \d+ day\(s\) old; next: a run of this task is still going/);
  assert.ok(!line.includes("lineage-close"), `wait 不得提示关线：${line}`);
});

test("N2: decide —— 同一件事里有交付还在主控手上（未裁决、分支还在）；不提示关线", () => {
  const runs = [
    failedRun("run_d1", { startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
    runRow("run_d2", { lineageRootRunId: "run_d1", startedAt: ago(6 * HOUR), terminalAt: ago(2 * HOUR), delivery: awaitingDelivery() }),
  ];
  const [item] = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.ok(item, "前提：还有未了结的失败");
  assert.equal(item.next, "decide");
  const line = openFailuresOpenItemLine({ items: [item], now: NOW });
  assert.match(line, /next: a delivery of this task is not decided yet — check it with run_delivery and decide it first/);
  assert.ok(!line.includes("lineage-close"), `decide 不得提示关线：${line}`);
});

test("N3: handle —— 其余；给诊断与关线两条路，点名可处理那件的 latestRunId", () => {
  const runs = [
    failedRun("run_h1", { startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR) }),
    failedRun("run_h2", { startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
  ];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(items.map((item) => item.next), ["handle", "handle"]);
  const line = openFailuresOpenItemLine({ items, now: NOW });
  assert.match(line, /^open item: 2 unresolved failed task\(s\); oldest 0 day\(s\) old; next: diagnose with `wao runs diagnose run_h1`/);
  assert.ok(line.includes("`wao runs lineage-close --run-id run_h1 --reason-file <reason file>` (dry run first, then --apply)"), line);
  assert.ok(line.length <= OPEN_FAILURE_LINE_MAX_CHARS, `行 ≤${OPEN_FAILURE_LINE_MAX_CHARS} 字符：${line.length}`);
});

test("N4: 全部在等时用最老那件的说法；有可处理件时点名它（最老的可处理件）", () => {
  const waitOnly = [
    failedRun("run_w1", { startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }),
    liveRun("run_w2", { lineageRootRunId: "run_w1", startedAt: ago(MIN) }),
  ];
  const items = openFailuresOf(snapshotOf(waitOnly), attentionOf(snapshotOf(waitOnly)));
  const line = openFailuresOpenItemLine({ items, now: NOW });
  assert.match(line, /next: a run of this task is still going/);
  assert.ok(!line.includes("wao runs diagnose"), "没有可处理的运行时不给诊断命令");
  // 等着的旧件 + 可处理的新件：命令点名可处理那件。
  const mixed = [
    ...waitOnly,
    failedRun("run_h", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ];
  const mixedItems = openFailuresOf(snapshotOf(mixed), attentionOf(snapshotOf(mixed)));
  const mixedLine = openFailuresOpenItemLine({ items: mixedItems, now: NOW });
  assert.match(mixedLine, /wao runs lineage-close --run-id run_h /);
});

// ===== A) age unknown =====

test("A1: 终态时刻读不出 → 仍在清单里，sinceMs 为 null（年龄未知），行里明说年龄未知", () => {
  const runs = [failedRun("run_nt", { terminalAt: null })];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(items.map((item) => [item.runIds, item.sinceMs]), [[["run_nt"], null]]);
  const line = openFailuresOpenItemLine({ items, now: NOW });
  assert.match(line, /oldest age unknown/);
});

// ===== R) read-only =====

test("R1: 只读运行（没有 wao/run_* 分支、没请求交付）也在清单里——清单只看转录事实", () => {
  const runs = [failedRun("run_ro", { readOnly: true, deliveryRequested: false, delivery: null })];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(items.map((item) => item.latestRunId), ["run_ro"]);
});

// ===== L) the preflight line =====

test("L1: 空清单不出行；complete=false 写明清单可能不全；超长行封顶", () => {
  assert.equal(openFailuresOpenItemLine({ items: [], now: NOW }), null);
  const runs = [failedRun("run_c", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) })];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  const line = openFailuresOpenItemLine({ items, complete: false, now: NOW });
  assert.ok(line.endsWith("; this list may be incomplete (some transcripts could not be read)"), line);
  const long = openFailuresOpenItemLine({
    items: [{ taskKey: "t", runIds: ["r"], latestRunId: `run_${"x".repeat(200)}`, sinceMs: NOW - HOUR, next: "handle", projectSlug: "shop" }],
    now: NOW,
  });
  assert.ok(long.length <= OPEN_FAILURE_LINE_MAX_CHARS, `超长行被截到上限：${long.length}`);
});

// ===== P) one project bucket vs the full computation =====

const transcript = (events) => `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;

/** 一个项目桶里的一条失败运行的转录（首末状态都是失败，终态事件带 ts；可请求交付）。 */
const failedTranscript = (runId, atMs, { deliveryRequested = false } = {}) => transcript([
  ...(deliveryRequested
    ? [{ type: "run.background_submitted", runId, agentId: "coder", seq: 1, ts: new Date(atMs - HOUR).toISOString(), background: true, deliveryRequested: true }]
    : [{ type: "run.submitted", runId, agentId: "coder", seq: 1, ts: new Date(atMs - HOUR).toISOString() }]),
  { type: "run.state_change", from: "pending", to: "running", runId, agentId: "coder", seq: 2, ts: new Date(atMs - HOUR).toISOString() },
  { type: "run.error", phase: "wait", error: "boom", runId, agentId: "coder", seq: 3, ts: new Date(atMs).toISOString() },
  { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", runId, agentId: "coder", seq: 4, ts: new Date(atMs).toISOString() },
]);

function projectRunDir() {
  const runDir = mkdtempSync(join(tmpdir(), "wao-open-failures-"));
  const projects = join(runDir, "projects");
  const shop = join(projects, "shop-aaaaaaa1");
  const docs = join(projects, "docs-bbbbbbb2");
  mkdirSync(shop, { recursive: true });
  mkdirSync(docs, { recursive: true });
  writeFileSync(join(shop, ".project.json"), JSON.stringify({ key: "D:/fake/shop", slug: "shop-aaaaaaa1", displayName: "shop" }));
  writeFileSync(join(docs, ".project.json"), JSON.stringify({ key: "D:/fake/docs", slug: "docs-bbbbbbb2", displayName: "docs" }));
  writeFileSync(join(projects, ".index.json"), JSON.stringify({ version: 1, entries: { "D:/fake/shop": "shop-aaaaaaa1", "D:/fake/docs": "docs-bbbbbbb2" } }));
  writeFileSync(join(shop, "run_shop1.jsonl"), failedTranscript("run_shop1", Date.parse(ago(3 * HOUR))));
  writeFileSync(join(shop, "run_shop2.jsonl"), failedTranscript("run_shop2", Date.parse(ago(2 * HOUR))));
  writeFileSync(join(docs, "run_docs1.jsonl"), failedTranscript("run_docs1", Date.parse(ago(4 * HOUR))));
  return runDir;
}

/** 不碰真 git 的读模型（分支观测读不出 = repo unknown，不影响失败事实）。 */
const noGitReadModel = (input) => createOwnerReadModel({
  ...input,
  io: { ...input.io, execGit: () => { throw new Error("no git in this test"); } },
});

test("P1: 只列一个项目桶与全量计算逐条一致（两件事都一样）", async () => {
  const runDir = projectRunDir();
  try {
    // 全量：默认枚举全部桶。
    const full = noGitReadModel({ runDir, nowFn: () => NOW });
    await full.refresh();
    const fullSnapshot = full.snapshot({ now: NOW });
    const all = openFailuresOf(fullSnapshot, deriveOwnerAttention(fullSnapshot, { now: NOW }));
    const shopItems = all.filter((item) => item.projectSlug === "shop-aaaaaaa1");
    assert.deepEqual(shopItems.map((item) => item.latestRunId), ["run_shop1", "run_shop2"], "夹具前提：shop 有两条失败、各是一件未收尾");
    assert.deepEqual(all.filter((item) => item.projectSlug === "docs-bbbbbbb2").map((item) => item.latestRunId), ["run_docs1"]);

    // 只列一个项目桶：项目身份用现有判定（这里注入一个 project 身份，桶名从索引取）。
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: (root) => (root === "/fake/shop"
        ? { kind: "project", key: "D:/fake/shop", displayName: "shop" }
        : { kind: "unattributed", reason: "not a project in this test" }),
      createReadModelFn: noGitReadModel,
    });
    const scoped = await failures.list("/fake/shop");
    assert.ok(scoped !== null, "项目判得出、索引里有桶");
    assert.equal(scoped.projectSlug, "shop-aaaaaaa1");
    assert.deepEqual(scoped.items, shopItems, "逐条一致（件数、runIds、latestRunId、sinceMs、next）");
    assert.equal(scoped.complete, true, "没有读不出的转录");

    // 判不出项目 / 索引里没有这个 key → null（不出行，也不冒充"没有失败"）。
    const unknown = await failures.list("/fake/elsewhere");
    assert.equal(unknown, null);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ===== S) serial =====

test("S1: 同一项目的并发调用串行——两次刷新不重叠", async () => {
  const runDir = projectRunDir();
  try {
    let inFlight = 0;
    let maxInFlight = 0;
    let refreshes = 0;
    const fakeModel = {
      async refresh() {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        refreshes += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return { unreadable: 0 };
      },
      snapshot: () => snapshotOf([failedRun("run_a", {
        project: { slug: "shop-aaaaaaa1", name: "shop" }, startedAt: ago(2 * HOUR), terminalAt: ago(HOUR),
      })]),
    };
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: () => ({ kind: "project", key: "D:/fake/shop", displayName: "shop" }),
      createReadModelFn: () => fakeModel,
    });
    const [first, second] = await Promise.all([
      failures.list("/fake/shop"),
      failures.list("/fake/shop"),
    ]);
    assert.equal(refreshes, 2, "两次调用各刷新一次");
    assert.equal(maxInFlight, 1, "同一项目的刷新从不重叠");
    assert.deepEqual(first.items, second.items);
    assert.equal(first.projectSlug, "shop-aaaaaaa1");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ===== 第 270a 批：next 的每一条来源、latestRunId、单项目范围、读不出 =====

const deliveryOf = (over = {}) => ({ ...awaitingDelivery(), ...over });

test("A1-1 验证还没出结果的交付：没裁决的归 decide、不提示关线；已拒收 / 分支已回收 / 被取代的不再挡住后面失败的收尾", () => {
  const of = (runOver = {}, deliveryOver = {}) => {
    const runs = [
      failedRun("run_f", { startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
      runRow("run_g", {
        lineageRootRunId: "run_f", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR),
        delivery: deliveryOf({ verification: { status: "pending", reverify: { status: "none", reason: null } }, ...deliveryOver }),
        ...runOver,
      }),
    ];
    const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
    assert.equal(items.length, 1, "前提：失败仍未了结");
    return items;
  };
  const pending = of();
  assert.equal(pending[0].next, "decide");
  assert.ok(!openFailuresOpenItemLine({ items: pending, now: NOW }).includes("lineage-close"));
  assert.equal(of({}, { acceptance: { status: "rejected" } })[0].next, "handle", "验证没出结果就被拒收");
  assert.equal(of({}, { branchPresent: false })[0].next, "handle", "分支早已回收");
  assert.equal(of({ supersededByRunId: "run_newer" })[0].next, "handle", "已被后续轮取代");
});

test("A1-3 decide 口径（deliveryStillWithLead）：未裁决且分支没有消失 = 在主控手上；从没打成包的不算", () => {
  const run = (over = {}) => runRow("run_d", over);
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf() })), true, "已收口待裁决");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ branchPresent: null }) })), true, "分支读不出（不是消失）也算");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ commit: null, settlement: { status: "undeterminable", reason: "terminal_delivery_ambiguous" } }) })), false, "中途断掉、没打成包：没有东西可裁决");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" } }) })), true, "有提交而收口判不出：在主控手上");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ commit: null, ambiguous: true }) })), false, "交付事实自相矛盾、没有可指认的提交：同样没有东西可裁决");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ acceptance: { status: "accepted" } }) })), false, "已裁决");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ acceptance: { status: "rejected" } }) })), false, "已拒收");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf(), supersededByRunId: "run_next" })), false, "被后续轮取代");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf(), superseded: true })), false, "被后续轮取代（布尔事实）");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ branchPresent: false }) })), false, "分支被收回");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ branches: { landed: true, landedBranch: "main", mergedBranch: null } }) })), false, "已落地：只差补记");
  assert.equal(deliveryStillWithLead(run({ delivery: deliveryOf({ commit: null, settlement: { status: "settled", reason: "no_delivery_requested" } }) })), false, "没有交付记录");
  assert.equal(deliveryStillWithLead(runRow("run_plain")), false, "没请求交付");
  const closed = runRow("run_closed", {
    delivery: deliveryOf({ settledAt: ago(3 * HOUR) }), startedAt: ago(4 * HOUR), lineageClosedAt: ago(HOUR),
  });
  assert.equal(deliveryStillWithLead(closed), false, "谱系已关：这条线结束了");
});

test("A1-4 decide：同一件事里有交付还在主控手上；被取代 / 已裁决的不再算，下一件才是 handle", () => {
  const withDelivery = (runOver = {}, deliveryOver = {}) => runRow("run_m", {
    lineageRootRunId: "run_f", startedAt: ago(5 * HOUR), terminalAt: ago(HOUR),
    delivery: deliveryOf(deliveryOver), ...runOver,
  });
  const of = (member) => {
    const runs = [failedRun("run_f", { startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }), member];
    return openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)))[0];
  };
  assert.equal(of(withDelivery()).next, "decide");
  assert.equal(of(withDelivery({ supersededByRunId: "run_newer" })).next, "handle", "已被取代：不再在等主控");
  assert.equal(of(withDelivery({}, { acceptance: { status: "accepted" } })).next, "handle", "已裁决");
  assert.equal(of(withDelivery({}, { commit: null, settlement: { status: "undeterminable", reason: "terminal_delivery_ambiguous" } })).next, "handle",
    "没打成包的没有东西可裁决：说'先裁决'会让它永远收不了尾");
});

test("A3-1 latestRunId：优先取失败时刻读得出的里面最晚的一个（更晚但读不出的不算）", () => {
  const runs = [
    failedRun("run_a", { lineageRootRunId: "run_root", startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }),
    failedRun("run_b", { lineageRootRunId: "run_root", startedAt: ago(3 * HOUR), terminalAt: null }),
  ];
  const [item] = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(item.runIds, ["run_a", "run_b"], "读不出的排在后面");
  assert.equal(item.latestRunId, "run_a", "读不出的更晚那次不当成最近失败");
});

test("A3-2 latestRunId：全都读不出时才退回按 runIds 次序取最后一个；line 用年龄未知", () => {
  const runs = [
    failedRun("run_x", { lineageRootRunId: "run_root", terminalAt: null }),
    failedRun("run_y", { lineageRootRunId: "run_root", terminalAt: null }),
  ];
  const [item] = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(item.runIds, ["run_x", "run_y"]);
  assert.equal(item.latestRunId, "run_y");
  assert.equal(item.sinceMs, null);
  assert.match(openFailuresOpenItemLine({ items: [item], now: NOW }), /oldest age unknown/);
});

test("A5-1 空清单但读不全：照样出一行说明可能不全；读全的空清单才不出行", () => {
  assert.equal(openFailuresOpenItemLine({ items: [], complete: true, now: NOW }), null);
  const line = openFailuresOpenItemLine({ items: [], complete: false, now: NOW });
  assert.match(line, /^open item: unresolved failures could not be fully read/);
  assert.match(line, /may be incomplete/);
  assert.ok(line.length <= OPEN_FAILURE_LINE_MAX_CHARS);
});

test("A5-2 缓存索引缺条目 → 重建一次索引找到桶（不把项目当成不存在）", async () => {
  const runDir = projectRunDir();
  try {
    // 索引缺这条 key（.project.json 还在）：只读缓存会判成"没有这个项目"。
    writeFileSync(join(runDir, "projects", ".index.json"), JSON.stringify({ version: 1, entries: {} }));
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: () => ({ kind: "project", key: "D:/fake/shop", displayName: "shop" }),
      createReadModelFn: noGitReadModel,
    });
    const scoped = await failures.list("/fake/shop");
    assert.ok(scoped !== null, "重建后找到桶");
    assert.equal(scoped.projectSlug, "shop-aaaaaaa1");
    assert.deepEqual(scoped.items.map((item) => item.latestRunId), ["run_shop1", "run_shop2"]);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("A5-3 索引读不出的 I/O 异常向上抛（不伪装成'没有这个项目'）", async () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-open-failures-badindex-"));
  try {
    // projects/ 是个文件：桶枚举读不出（ENOTDIR）。
    writeFileSync(join(runDir, "projects"), "not a directory");
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: () => ({ kind: "project", key: "D:/fake/shop", displayName: "shop" }),
      createReadModelFn: noGitReadModel,
    });
    await assert.rejects(failures.list("/fake/shop"), /ENOTDIR|not a directory|EACCES|EPERM/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("A5-4 刷新失败一次后恢复：调用报错，下一次照常给出清单", async () => {
  const runDir = projectRunDir();
  try {
    let calls = 0;
    const fakeModel = {
      async refresh() {
        calls += 1;
        if (calls === 1) throw new Error("refresh boom");
        return { unreadable: 0 };
      },
      snapshot: () => snapshotOf([failedRun("run_r", {
        project: { slug: "shop-aaaaaaa1", name: "shop" }, startedAt: ago(2 * HOUR), terminalAt: ago(HOUR),
      })]),
    };
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: () => ({ kind: "project", key: "D:/fake/shop", displayName: "shop" }),
      createReadModelFn: () => fakeModel,
    });
    await assert.rejects(failures.list("/fake/shop"), /refresh boom/);
    const recovered = await failures.list("/fake/shop");
    assert.equal(recovered.items.length, 1, "失败不粘住：下一次照常");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ===== A4) 单项目范围：读模型真的只读一个项目 =====

/** 两个项目桶，key 是真实目录；别的项目的会审目录读不出（consults 是个文件）。 */
function twoProjectRunDir() {
  const runDir = mkdtempSync(join(tmpdir(), "wao-open-failures-scope-"));
  const projects = join(runDir, "projects");
  const shop = join(projects, "shop-aaaaaaa1");
  const docs = join(projects, "docs-bbbbbbb2");
  const shopKey = mkdtempSync(join(tmpdir(), "wao-open-key-shop-"));
  const docsKey = mkdtempSync(join(tmpdir(), "wao-open-key-docs-"));
  // 两个 key 各自像一个仓库根（有 .git）：分支观测只问自己的仓库。
  mkdirSync(join(shopKey, ".git"), { recursive: true });
  mkdirSync(join(docsKey, ".git"), { recursive: true });
  mkdirSync(shop, { recursive: true });
  mkdirSync(docs, { recursive: true });
  // 别的项目有一条读不出的会审目录。
  mkdirSync(join(docsKey, ".wao", "runs"), { recursive: true });
  writeFileSync(join(docsKey, ".wao", "runs", "consults"), "not a directory");
  writeFileSync(join(shop, ".project.json"), JSON.stringify({ key: shopKey, slug: "shop-aaaaaaa1", displayName: "shop" }));
  writeFileSync(join(docs, ".project.json"), JSON.stringify({ key: docsKey, slug: "docs-bbbbbbb2", displayName: "docs" }));
  writeFileSync(join(projects, ".index.json"), JSON.stringify({ version: 1, entries: { [shopKey]: "shop-aaaaaaa1", [docsKey]: "docs-bbbbbbb2" } }));
  writeFileSync(join(shop, "run_shop1.jsonl"), failedTranscript("run_shop1", Date.parse(ago(3 * HOUR)), { deliveryRequested: true }));
  writeFileSync(join(docs, "run_docs1.jsonl"), failedTranscript("run_docs1", Date.parse(ago(2 * HOUR)), { deliveryRequested: true }));
  return { runDir, shopKey, docsKey };
}

test("A4 单项目范围：转录 / 项目 / 会审 / 分支都只取这个项目，别的项目的坏会审记录不影响 complete", async () => {
  const { runDir, shopKey, docsKey } = twoProjectRunDir();
  try {
    // 全量：别的项目的坏会审目录让 unreadable 增加（读不全）。
    const fullGit = [];
    const full = createOwnerReadModel({
      runDir, nowFn: () => NOW,
      io: { execGit: (args, cwd) => { fullGit.push(cwd); throw new Error("no git"); } },
    });
    const fullRefresh = await full.refresh();
    assert.ok(fullRefresh.unreadable > 0, `全量读不全（别的项目的坏会审目录）：${fullRefresh.unreadable}`);
    assert.ok(fullGit.includes(docsKey), "全量会为两个项目观测分支");

    // 单项目：只读这个桶。
    const scopedGit = [];
    const scoped = createOwnerReadModel({
      runDir, nowFn: () => NOW, scope: { projectSlug: "shop-aaaaaaa1" },
      io: { execGit: (args, cwd) => { scopedGit.push(cwd); throw new Error("no git"); } },
    });
    const scopedRefresh = await scoped.refresh();
    assert.equal(scopedRefresh.unreadable, 0, "别的项目读不出不算到这个项目头上");
    const snap = scoped.snapshot({ now: NOW });
    assert.deepEqual(snap.runs.map((run) => run.runId), ["run_shop1"], "只列这个项目的转录");
    assert.deepEqual(snap.projects.map((project) => project.slug), ["shop-aaaaaaa1"], "只列这个项目");
    assert.ok(scopedGit.length > 0 && scopedGit.every((cwd) => cwd === shopKey), `分支只观测本站项目：${JSON.stringify(scopedGit)}`);

    // 取数器：complete 只反映本项目的读取。
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: () => ({ kind: "project", key: shopKey, displayName: "shop" }),
      createReadModelFn: (input) => createOwnerReadModel({ ...input, io: { execGit: () => { throw new Error("no git"); } } }),
    });
    const listed = await failures.list("/fake/shop");
    assert.equal(listed.complete, true);
    assert.deepEqual(listed.items.map((item) => item.latestRunId), ["run_shop1"]);
    assert.ok(!JSON.stringify(listed.items).includes("run_docs1"), "别的项目的失败不进清单");
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

test("A4-2 单项目范围拒绝不安全的桶名（不猜路径）", () => {
  const runDir = mkdtempSync(join(tmpdir(), "wao-open-failures-scope-bad-"));
  try {
    for (const bad of ["../x", "a/b", "", null]) {
      assert.throws(() => createOwnerReadModel({ runDir, scope: { projectSlug: bad } }), /scope\.projectSlug/);
    }
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ===== 第 270b 批：裁决回执的提醒行（与 preflight 行共用件数与年龄写法） =====

test("R-270b: 提醒行——件数、最老几天、可处理那件的诊断命令；没有可处理件的也带前缀与年龄；读不全补半句", () => {
  const runs = [
    failedRun("run_old", { startedAt: ago(5 * 24 * HOUR), terminalAt: ago(4 * 24 * HOUR) }),
    failedRun("run_new", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) }),
  ];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  const line = openFailuresReminderLine({ items, now: NOW });
  assert.equal(line, "open item: 2 unresolved failed task(s); oldest 4 day(s) old; next: `wao runs diagnose run_old`");
  // 与 preflight 那一行的开头共用同一份件数与年龄写法。
  const preflight = openFailuresOpenItemLine({ items, now: NOW });
  assert.ok(preflight.startsWith(`${line.slice(0, line.indexOf("; next:"))}; next: diagnose with`), preflight);
  // 清单读不全：照 preflight 的写法补半句「可能不全」。
  const incomplete = openFailuresReminderLine({ items, complete: false, now: NOW });
  assert.ok(incomplete.endsWith("; this list may be incomplete (some transcripts could not be read)"), incomplete);
  // 没有可处理的件（都在等运行 / 等裁决）：也带 `open item: ` 前缀与年龄，不给命令。
  const waitingRuns = [failedRun("run_w", { startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }), liveRun("run_live", { lineageRootRunId: "run_w", startedAt: ago(MIN) })];
  const waiting = openFailuresOf(snapshotOf(waitingRuns), attentionOf(snapshotOf(waitingRuns)));
  const waitingLine = openFailuresReminderLine({ items: waiting, now: NOW });
  assert.equal(waitingLine, "open item: 1 unresolved failed task(s); oldest 0 day(s) old");
  assert.ok(!waitingLine.includes("diagnose"));
  // 空清单：不加这一行；超长仍封顶。
  assert.equal(openFailuresReminderLine({ items: [], now: NOW }), null);
  const long = openFailuresReminderLine({
    items: [{ taskKey: "t", runIds: ["r"], latestRunId: `run_${"x".repeat(600)}`, sinceMs: NOW - HOUR, next: "handle", projectSlug: "shop" }],
    now: NOW,
  });
  assert.ok(long.length <= OPEN_FAILURE_LINE_MAX_CHARS, `超长行被截到上限：${long.length}`);
  // 年龄读不出：沿用 preflight 的写法。
  assert.match(
    openFailuresReminderLine({ items: [{ runIds: ["r"], latestRunId: "r", sinceMs: null, next: "handle" }], now: NOW }),
    /oldest age unknown/,
  );
});

// ===== 第 270b 批续修 1：prune 不能清的运行集（整件事 + 读不出 / 孪生冲突） =====

/** 假读模型：只要指定的快照 / 刷新行为（不碰真实文件）。 */
function fakeReadModel(snapshot, { fail = false } = {}) {
  return {
    async refresh() {
      if (fail) throw new Error("read model boom");
      return { unreadable: 0 };
    },
    snapshot: () => snapshot,
    close() {},
  };
}

test("R-270b-2: 未收尾失败所在的整件事都进集合；读不出 / 孪生冲突的运行也进；无关运行不误伤", async () => {
  const rootOfTask = failedRun("run_task_f", {
    lineageRootRunId: "run_task_f", startedAt: ago(9 * HOUR), terminalAt: ago(8 * HOUR),
  });
  const blocker = liveRun("run_task_child", {
    lineageRootRunId: "run_task_f", startedAt: ago(30 * MIN),
  });
  const unreadable = runRow("run_unreadable", { availability: "unreadable", state: null, terminal: null, failure: null });
  const conflicting = runRow("run_conflict", { availability: "conflict", state: null, terminal: null, failure: null });
  const unrelated = runRow("run_ok", { startedAt: ago(2 * HOUR), terminalAt: ago(HOUR) });
  const snapshot = snapshotOf([rootOfTask, blocker, unreadable, conflicting, unrelated]);
  const blocked = await pruneBlockedRunIdsForRunDir({
    runDir: "/runs",
    nowFn: () => NOW,
    createReadModelFn: () => fakeReadModel(snapshot),
  });
  // 同一件事（同一谱系）的失败根与还在跑的子运行都留（子运行不是失败件，但少了它就关不了线）。
  assert.ok(blocked.has("run_task_f"), "失败根留下");
  assert.ok(blocked.has("run_task_child"), "同一件事的运行也留下");
  assert.ok(blocked.has("run_unreadable"), "读不出的运行留下");
  assert.ok(blocked.has("run_conflict"), "孪生冲突的运行留下");
  assert.ok(!blocked.has("run_ok"), "无关的正常运行不进集合");
});

test("第 331a 批 prune：未答复 worker 提问留；已启动续修子运行回答 / 谱系已关后放行", async () => {
  const qOpen = failedRun("run_q_open", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const qAnswered = failedRun("run_q_answered", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const qClosed = failedRun("run_q_closed", {
    failure: { category: "worker_question", code: null },
    lineageClosedAt: ago(HOUR),
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const qPendingChild = failedRun("run_q_pending", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const answeredChild = runRow("run_q_answered_child", {
    parentRunId: "run_q_answered", lineageRootRunId: "run_q_answered",
    state: "completed", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR), failure: null,
  });
  const pendingChild = runRow("run_q_pending_child", {
    parentRunId: "run_q_pending", lineageRootRunId: "run_q_pending",
    state: "failed", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR), failure: { category: "crash", code: null },
  });
  const snapshot = snapshotOf([qOpen, qAnswered, qClosed, qPendingChild, answeredChild, pendingChild]);
  const eventsByRun = new Map([
    ["run_q_answered_child", [
      {
        type: "run.background_submitted", runId: "run_q_answered_child",
        continuation: true, parentRunId: "run_q_answered", rootRunId: "run_q_answered",
      },
      { type: "session.created", runId: "run_q_answered_child" },
    ]],
    ["run_q_pending_child", [
      {
        type: "run.background_submitted", runId: "run_q_pending_child",
        continuation: true, parentRunId: "run_q_pending", rootRunId: "run_q_pending",
      },
      { type: "run.state_change", runId: "run_q_pending_child", from: null, to: "pending", reason: "background_spawned" },
    ]],
  ]);
  const model = {
    ...fakeReadModel(snapshot),
    async readRunEvents(runId) { return eventsByRun.get(runId) ?? []; },
  };
  const blocked = await pruneBlockedRunIdsForRunDir({
    runDir: "/runs",
    nowFn: () => NOW,
    createReadModelFn: () => model,
  });
  assert.ok(blocked.has("run_q_open"), "未答复提问保留");
  assert.ok(blocked.has("run_q_pending"), "未启动的子运行不算回答，保留");
  assert.ok(!blocked.has("run_q_answered"), "已启动续修子运行回答后放行");
  assert.ok(!blocked.has("run_q_closed"), "谱系已关的提问放行");
});

test("第 331a 批续修 prune 生产形状：Q -> C 启动失败 -> G 启动（G.priorRunId=Q）→ Q 放行；只有 C 时仍保护", async () => {
  const q = failedRun("run_pq_q", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const c = failedRun("run_pq_c", {
    parentRunId: "run_pq_q", lineageRootRunId: "run_pq_q",
    failure: { category: "crash", code: null },
    startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR),
  });
  const g = runRow("run_pq_g", {
    parentRunId: "run_pq_c", lineageRootRunId: "run_pq_q",
    state: "completed", terminal: true, failure: null,
    startedAt: ago(1 * HOUR), terminalAt: ago(30 * MIN),
  });
  const eventsByRun = new Map([
    ["run_pq_c", [
      {
        type: "run.background_submitted", runId: "run_pq_c",
        continuation: true, parentRunId: "run_pq_q", rootRunId: "run_pq_q",
      },
      { type: "run.state_change", runId: "run_pq_c", from: null, to: "pending", reason: "created" },
      { type: "run.state_change", runId: "run_pq_c", from: "pending", to: "failed", reason: "startup_failed" },
    ]],
    ["run_pq_g", [
      {
        type: "run.background_submitted", runId: "run_pq_g",
        continuation: true, parentRunId: "run_pq_c", rootRunId: "run_pq_q",
      },
      { type: "run.session_reuse", runId: "run_pq_g", mode: "run_lineage", turn: "resume", rootRunId: "run_pq_q", priorRunId: "run_pq_q" },
      { type: "session.created", runId: "run_pq_g" },
    ]],
  ]);
  const modelFor = (runs) => ({
    ...fakeReadModel(snapshotOf(runs)),
    async readRunEvents(runId) { return eventsByRun.get(runId) ?? []; },
  });
  const onlyC = await pruneBlockedRunIdsForRunDir({
    runDir: "/runs", nowFn: () => NOW, createReadModelFn: () => modelFor([q, c]),
  });
  assert.ok(onlyC.has("run_pq_q"), "只有 C（启动失败）时 Q 仍受保护");

  const withG = await pruneBlockedRunIdsForRunDir({
    runDir: "/runs", nowFn: () => NOW, createReadModelFn: () => modelFor([q, c, g]),
  });
  assert.ok(!withG.has("run_pq_q"), "G 通过 priorRunId=Q 回答后 Q 放行");
});

test("第 331a 批续修：未答复提问作为独立一类——读/答措辞（CLI 用 CLI 命令），不提示诊断/重发/关线；同树未裁决交付时不吞掉", async () => {
  const q = failedRun("run_open_q", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const pendingDeliveryMember = runRow("run_open_d", {
    lineageRootRunId: "run_open_q", state: "completed", terminal: true, failure: null,
    // 开始早于 Q 失败（不算后续成功解除 Q），交付未裁决仍在主控手上
    delivery: awaitingDelivery(),
    startedAt: ago(6 * HOUR), terminalAt: ago(1 * HOUR),
  });
  const snap = snapshotOf([q, pendingDeliveryMember]);
  const attention = attentionOf(snap);
  const items = openFailuresOf(snap, attention);
  const question = items.find((item) => item.kind === "question");
  assert.ok(question, `提问作为独立一类列出：${JSON.stringify(items)}`);
  assert.equal(question.next, "question");
  assert.deepEqual(question.runIds, ["run_open_q"]);

  const mcpLine = openFailuresOpenItemLine({ items: [question], now: NOW });
  assert.ok(mcpLine.includes("the worker asked; read it with run_collect, answer with run_continue"), mcpLine);
  assert.ok(!/diagnose|redispatch|lineage-close/i.test(mcpLine), `不提示诊断/重发/关线：${mcpLine}`);
  const cliLine = openFailuresOpenItemLine({ items: [question], now: NOW, surface: "cli" });
  assert.ok(cliLine.includes("the worker asked; read it with wao collect, answer with wao runs continue"), cliLine);
  const cliReminder = openFailuresReminderLine({ items: [question], now: NOW, surface: "cli" });
  assert.ok(cliReminder.includes("the worker asked; read it with wao collect, answer with wao runs continue"), cliReminder);

  // 已答复 / 谱系已关的提问不进清单（由 deriveQuestionFacts 给出）。
  const qAnswered = failedRun("run_open_q_answered", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const qClosed = failedRun("run_open_q_closed", {
    failure: { category: "worker_question", code: null },
    lineageClosedAt: ago(HOUR),
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const g = runRow("run_open_g", {
    parentRunId: "run_open_c", lineageRootRunId: "run_open_q_answered",
    state: "completed", terminal: true, failure: null,
    startedAt: ago(HOUR), terminalAt: ago(30 * MIN),
  });
  const c = failedRun("run_open_c", {
    parentRunId: "run_open_q_answered", lineageRootRunId: "run_open_q_answered",
    failure: { category: "crash", code: null },
    startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR),
  });
  const q2 = runRow("run_open_q2", {
    state: "failed", failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const snap2 = snapshotOf([qAnswered, qClosed, c, g, q2]);
  const gEvents = [
    { type: "run.background_submitted", runId: "run_open_g", continuation: true, parentRunId: "run_open_c", rootRunId: "run_open_q_answered" },
    { type: "run.session_reuse", runId: "run_open_g", mode: "run_lineage", turn: "resume", rootRunId: "run_open_q_answered", priorRunId: "run_open_q_answered" },
    { type: "session.created", runId: "run_open_g" },
  ];
  const { deriveQuestionFacts } = await import("../../src/application/openFailures.js");
  const facts = await deriveQuestionFacts(snap2, async (runId) => (runId === "run_open_g" ? gEvents : []));
  const items2 = openFailuresOf(snap2, attentionOf(snap2), facts);
  const ids = items2.flatMap((item) => item.runIds);
  assert.ok(!ids.includes("run_open_q_answered"), "已答复（priorRunId 链路）不列");
  assert.ok(!ids.includes("run_open_q_closed"), "谱系已关不列");
  assert.ok(ids.includes("run_open_q2"), "仍然未答复的照列");
});

test("第 331a 批续修：wao retry 重跑原提示成功不算答复——提问仍在清单里，prune 仍保留它的转录", async () => {
  const q = failedRun("run_retry_q", {
    failure: { category: "worker_question", code: null },
    startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR),
  });
  const retry = runRow("run_retry_ok", {
    retryOf: "run_retry_q", state: "completed", terminal: true, failure: null,
    startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR),
  });
  const snap = snapshotOf([q, retry]);
  // 前提：普通失败规则把它算成"后来成功了"。
  assert.deepEqual(openFailuresOf(snap, attentionOf(snap)), []);
  const blocked = await pruneBlockedRunIdsForRunDir({
    runDir: "/runs", nowFn: () => NOW, createReadModelFn: () => fakeReadModel(snap),
  });
  assert.ok(blocked.has("run_retry_q"), `提问转录受保护：${JSON.stringify([...blocked])}`);
});

test("R-270b-3: 读模型取不出来时拒绝（原错误上抛）", async () => {
  await assert.rejects(
    () => pruneBlockedRunIdsForRunDir({
      runDir: "/runs",
      nowFn: () => NOW,
      createReadModelFn: () => fakeReadModel(snapshotOf([]), { fail: true }),
    }),
    /read model boom/,
  );
});

test("A-24h 24 小时以上的失败：纯函数仍在清单里（expired 栏），汇总行说年龄；真实转录端到端也一样", async () => {
  // 纯函数：>24 小时的未收尾失败在清单一里、next 仍是 handle（时间不能了结它）。
  const runs = [failedRun("run_old", { startedAt: ago(30 * HOUR), terminalAt: ago(26 * HOUR) })];
  const items = openFailuresOf(snapshotOf(runs), attentionOf(snapshotOf(runs)));
  assert.deepEqual(items.map((item) => [item.runIds, item.next]), [[["run_old"], "handle"]]);
  assert.match(openFailuresOpenItemLine({ items, now: NOW }), /oldest 1 day\(s\) old/);

  // 端到端：项目桶里一条 26 小时前失败的转录 → 通过单项目读模型取到同一件。
  const runDir = mkdtempSync(join(tmpdir(), "wao-open-failures-old-"));
  try {
    const bucket = join(runDir, "projects", "shop-aaaaaaa1");
    mkdirSync(bucket, { recursive: true });
    writeFileSync(join(bucket, ".project.json"), JSON.stringify({ key: "D:/fake/shop", slug: "shop-aaaaaaa1", displayName: "shop" }));
    writeFileSync(join(runDir, "projects", ".index.json"), JSON.stringify({ version: 1, entries: { "D:/fake/shop": "shop-aaaaaaa1" } }));
    writeFileSync(join(bucket, "run_shop_old.jsonl"), failedTranscript("run_shop_old", Date.parse(ago(26 * HOUR))));
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: () => ({ kind: "project", key: "D:/fake/shop", displayName: "shop" }),
      createReadModelFn: noGitReadModel,
    });
    const listed = await failures.list("/fake/shop");
    assert.deepEqual(listed.items.map((item) => [item.latestRunId, item.sinceMs]), [["run_shop_old", Date.parse(ago(26 * HOUR))]]);
    assert.equal(listed.complete, true);
    assert.match(openFailuresOpenItemLine({ items: listed.items, complete: listed.complete, now: NOW }), /oldest 1 day\(s\) old/);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});

// ===== 第 310 批：本项目"等 Lead 收口"的候选（与看板同一份推导） =====

/** 一份快照的候选（不给项目时是全量）。 */
function candidatesOf(runs, consults = [], { projectSlug = null } = {}) {
  const snap = snapshotOf(runs, consults);
  const attention = attentionOf(snap);
  return leadAttentionCandidates(attention, openFailuresOf(snap, attention), { now: NOW, projectSlug });
}

test("第 310 批 失败候选：59 分钟不列、61 分钟列；next wait 不列；handling 的不列；交付类在前、同类从老到新", () => {
  // 年龄两侧：失败时刻距今满 60 分钟才列。
  const young = failedRun("run_59", { startedAt: ago(2 * HOUR), terminalAt: ago(59 * MIN) });
  assert.deepEqual(candidatesOf([young]), [], "59 分钟不列");
  const old = failedRun("run_61", { startedAt: ago(3 * HOUR), terminalAt: ago(61 * MIN) });
  assert.deepEqual(candidatesOf([old]), [
    { id: "failed:run_61", runId: "run_61", kind: "failed", since: ago(61 * MIN) },
  ], "61 分钟列；id 用未收尾失败现成的稳定键");

  // next: wait（同一件事还有运行没结束）不列——即使已经过了 60 分钟。
  const waiting = [
    failedRun("run_w", { startedAt: ago(3 * HOUR), terminalAt: ago(61 * MIN) }),
    liveRun("run_w_next", { lineageRootRunId: "run_w", startedAt: ago(MIN) }),
  ];
  assert.deepEqual(candidatesOf(waiting), [], "next wait 不列");

  // 主控已在处理（handling）的不列：同一件事的新一轮自己还挂着未裁决的交付。
  const handled = [
    failedRun("run_h", { startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR) }),
    runRow("run_h_next", {
      lineageRootRunId: "run_h", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR),
      delivery: awaitingDelivery(),
    }),
  ];
  const handledCandidates = candidatesOf(handled);
  assert.deepEqual(handledCandidates.map((candidate) => candidate.id), ["delivery:run_h_next"],
    "失败那件已被新一轮接手：不列；新一轮自己的待裁决照列");

  // 同一谱系两轮连败、都满 60 分钟、都结束、组外没有运行在处理：归成一件提醒。
  // 看板会把前一轮标成"由后一轮跟进"——组内已结束的失败轮次不能把整件遮掉。
  const consecutive = [
    failedRun("run_c1", { startedAt: ago(6 * HOUR), terminalAt: ago(5 * HOUR) }),
    failedRun("run_c2", { lineageRootRunId: "run_c1", startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
  ];
  assert.deepEqual(candidatesOf(consecutive).map((candidate) => [candidate.id, candidate.runId]),
    [["failed:run_c1", "run_c2"]], "两轮都失败：整件提醒一次");

  // 过 24 小时窗口的旧失败（expired 栏）同样按 handling 排除——忘记收口的旧失败不会被
  // 新一轮接手之后还催一次。
  const expiredHandled = [
    failedRun("run_eh", { startedAt: ago(30 * HOUR), terminalAt: ago(26 * HOUR) }),
    runRow("run_eh_next", { lineageRootRunId: "run_eh", startedAt: ago(5 * HOUR), terminalAt: ago(4 * HOUR), delivery: awaitingDelivery() }),
  ];
  assert.deepEqual(candidatesOf(expiredHandled).map((candidate) => candidate.id), ["delivery:run_eh_next"],
    "expired 的旧失败已被新一轮接手：不列");

  // 已在别处合入（merged_elsewhere）的失败也不列。
  const merged = [failedRun("run_m", {
    startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR),
    delivery: {
      ...awaitingDelivery(),
      verification: { status: "failed", reverify: { status: "none", reason: null } },
      branches: { landed: false, landedBranch: null, mergedBranch: "feature/x" },
    },
  })];
  assert.deepEqual(candidatesOf(merged), [], "交付提交已在别的本地分支：不列");

  // 同类从老到新；交付类排在失败前面（即使失败更老）；失败读不出年龄的不列（说不清满没满 60 分钟）。
  const ordered = candidatesOf([
    failedRun("run_newer", { startedAt: ago(2 * HOUR), terminalAt: ago(70 * MIN) }),
    failedRun("run_older", { startedAt: ago(5 * HOUR), terminalAt: ago(3 * HOUR) }),
    runRow("run_await_new", { delivery: { ...awaitingDelivery(), settledAt: ago(65 * MIN) } }),
    failedRun("run_unknown_age", { terminalAt: null }),
  ]);
  assert.deepEqual(ordered.map((candidate) => candidate.runId), ["run_await_new", "run_older", "run_newer"],
    "交付类在前；失败同类从老到新");
});

test("第 310 批 交付类候选：awaiting_decision / verification_pending / delivery_ambiguous 未了结且没在处理才列；verification_failed、已裁决、被取代的不列", () => {
  // awaitingDelivery() 是这份夹具的固定形；这里的变体在它上面覆盖字段。
  const deliveryWith = (over = {}) => ({ ...awaitingDelivery(), ...over });
  const pendingDelivery = runRow("run_await", { delivery: deliveryWith({ settledAt: ago(3 * HOUR) }) });
  const verificationPending = runRow("run_vp", {
    terminalAt: ago(4 * HOUR),
    delivery: deliveryWith({
      verification: { status: "pending", reverify: { status: "none", reason: null } },
      settlement: { status: "unsettled", reason: "verification_pending" },
      settledAt: null,
    }),
  });
  const ambiguous = runRow("run_amb", {
    terminalAt: ago(3 * HOUR),
    delivery: deliveryWith({ settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null }),
  });
  const verificationFailed = runRow("run_vf", {
    delivery: deliveryWith({ verification: { status: "failed", reverify: { status: "none", reason: null } } }),
  });
  const candidates = candidatesOf([pendingDelivery, verificationPending, ambiguous, verificationFailed]);
  assert.deepEqual(candidates.map((candidate) => [candidate.id, candidate.kind, candidate.runId]), [
    ["delivery:run_vp", "verification_pending", "run_vp"],
    ["delivery:run_amb", "delivery_ambiguous", "run_amb"],
    ["delivery:run_await", "awaiting_decision", "run_await"],
    // 验证失败的那一轮收口后也还在等裁决——列的是它的 awaiting_decision，不是 verification_failed。
    ["delivery:run_vf", "awaiting_decision", "run_vf"],
  ], "交付类同类按 since 从老到新、同时刻按 id；verification_failed 这一种不在提醒集合里");
  assert.ok(!candidates.some((candidate) => candidate.id.startsWith("verification_failed:")), "verification_failed 不列");
  assert.ok(candidates.every((candidate) => candidate.id === `delivery:${candidate.runId}`), "交付类 id 按运行给");

  // 已裁决 / 被取代 / 谱系已关：都了结了，不列。
  const decided = runRow("run_decided", {
    delivery: deliveryWith({ settledAt: ago(4 * HOUR), acceptance: { status: "accepted", decidedAt: ago(HOUR) } }),
  });
  const superseded = runRow("run_sup", { delivery: deliveryWith({ settledAt: ago(4 * HOUR) }), supersededByRunId: "run_sup_next" });
  const successor = runRow("run_sup_next", {
    lineageRootRunId: "run_sup", delivery: deliveryWith({ settledAt: ago(HOUR), acceptance: { status: "accepted", decidedAt: ago(30 * MIN) } }),
  });
  const closed = runRow("run_closed", { delivery: deliveryWith({ settledAt: ago(4 * HOUR) }), lineageClosedAt: ago(HOUR) });
  assert.deepEqual(candidatesOf([decided, superseded, successor, closed]), [], "已裁决 / 被取代 / 谱系已关都不列");

  // 主控已在处理（handling = newer_run）的交付类事项也不列。
  const handled = [
    runRow("run_handled", { delivery: deliveryWith({ settledAt: ago(5 * HOUR) }) }),
    liveRun("run_handled_next", { lineageRootRunId: "run_handled", startedAt: ago(HOUR) }),
  ];
  assert.deepEqual(candidatesOf(handled), [], "handling 的不列");
});

test("第 310 批 交付类也走同一个 60 分钟门槛：59 分钟、收口时刻读不出的这一轮不列（看板照旧）", () => {
  const ambiguousAt = (ms) => runRow("run_edge", {
    terminalAt: ago(ms),
    delivery: { ...awaitingDelivery(), settlement: { status: "undeterminable", reason: "delivery_facts_malformed" }, settledAt: null },
  });
  assert.deepEqual(candidatesOf([ambiguousAt(59 * MIN)]), [], "不满 60 分钟不列");
  assert.deepEqual(candidatesOf([ambiguousAt(60 * MIN)]).map((candidate) => candidate.id), ["delivery:run_edge"],
    "满 60 分钟才列（收口不明在看板上可以立刻出现，提醒仍要等满 60 分钟）");
  const unknownSince = runRow("run_unknown_since", {
    delivery: { ...awaitingDelivery(), settledAt: null, settledSeq: 7 },
  });
  assert.deepEqual(candidatesOf([unknownSince]), [], "since 读不出：这一轮不列");
});

test("第 310 批 事项 id 按运行：同一交付从「验证长期没结果」变成「待裁决」id 不变", () => {
  const pendingVerification = runRow("run_stable", {
    delivery: {
      ...awaitingDelivery(),
      settlement: { status: "unsettled", reason: "verification_pending" },
      verification: { status: "pending", reverify: { status: "none", reason: null } },
      settledAt: null,
    },
  });
  const awaitDecision = runRow("run_stable", { delivery: { ...awaitingDelivery(), settledAt: ago(2 * HOUR) } });
  const first = candidatesOf([pendingVerification]);
  const second = candidatesOf([awaitDecision]);
  assert.equal(first[0].kind, "verification_pending");
  assert.equal(second[0].kind, "awaiting_decision");
  assert.equal(first[0].id, "delivery:run_stable");
  assert.equal(second[0].id, "delivery:run_stable", "种类变了 id 不变（同一进程只提一次）");
});

test("第 310 批 只列本项目：项目桶一的项目归属沿用读模型（失败按 projectSlug、交付事项按 projectSlugs 的交集）", () => {
  const shop = { slug: "shop", name: "shop" };
  const docs = { slug: "docs", name: "docs" };
  const runs = [
    failedRun("run_shop_fail", { project: shop, startedAt: ago(3 * HOUR), terminalAt: ago(2 * HOUR) }),
    failedRun("run_docs_fail", { project: docs, startedAt: ago(4 * HOUR), terminalAt: ago(3 * HOUR) }),
    runRow("run_shop_await", { project: shop, delivery: { ...awaitingDelivery(), settledAt: ago(3 * HOUR) } }),
    runRow("run_docs_await", { project: docs, delivery: { ...awaitingDelivery(), settledAt: ago(3 * HOUR) } }),
  ];
  const shopOnly = candidatesOf(runs, [], { projectSlug: "shop" });
  assert.deepEqual(shopOnly.map((candidate) => candidate.runId).sort(), ["run_shop_await", "run_shop_fail"]);
  const docsOnly = candidatesOf(runs, [], { projectSlug: "docs" });
  assert.deepEqual(docsOnly.map((candidate) => candidate.runId).sort(), ["run_docs_await", "run_docs_fail"]);
});

test("第 310 批 取数：createProjectOpenFailures().list 在返回里多带一份本项目的候选（与 items 同一份快照）", async () => {
  const runDir = projectRunDir();
  try {
    const failures = createProjectOpenFailures({
      runDir,
      nowFn: () => NOW,
      identifyProjectFn: (root) => (root === "/fake/shop"
        ? { kind: "project", key: "D:/fake/shop", displayName: "shop" }
        : { kind: "unattributed", reason: "not a project in this test" }),
      createReadModelFn: noGitReadModel,
    });
    const listed = await failures.list("/fake/shop");
    assert.ok(listed !== null);
    assert.deepEqual(listed.attention.map((candidate) => [candidate.id, candidate.runId, candidate.kind]), [
      ["failed:run_shop1", "run_shop1", "failed"],
      ["failed:run_shop2", "run_shop2", "failed"],
    ], "两条失败都满了 60 分钟，按失败先后排");
    assert.ok(listed.attention.every((candidate) => candidate.since !== null));
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
