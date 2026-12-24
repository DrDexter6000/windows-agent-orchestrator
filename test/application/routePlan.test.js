// test/application/routePlan.test.js
//
// 派工路线计算（src/application/routePlan.js）——纯函数：路线表、车道行、轮换记录、
// 此刻全部由参数给；不读文件、不读时钟、不导入 laneProfile/modelFamily（族系在车
// 道行里已备好）。车道行手工构造，路线表用虚构车道名。
//
// 钉住的声称（续修后，对齐任务书）：
//   - 能用 = 没暂停、此刻不在高峰（没声明高峰=永不在高峰）、不是 exhausted；
//   - 富余优先：两种模式下，能用的富余格排到挑选顺序最前（其余的格保持 order 顺序，
//     不可用的格不跳格）；
//   - first：重排后的第一格"能用且不紧张"就取它；否则在全部能用的格之间轮换——从
//     轮换记录里上一单的下一格开始（紧张的格留在池里，不紧张的优先）；第一格在
//     高峰时不固定落到第二格，而是按记录轮换；
//   - rotate：从上一单的下一格开始，取第一条能用且不紧张的；都紧张时取剩得最多的；
//   - 组格：组内取第一条能用的（不紧张优先）；
//   - 紧张车道之间按剩余百分比从多到少（同值或读不出保持原顺序，读不出的排后）；
//   - fallback（"全部候选都不能用或都紧张时，改按那条路线算"）：全都紧张且写了
//     fallback → 它有不紧张的 pick 才采用，两边都紧张保留本路线的紧张 pick；
//     一条都不能用且 fallback 给不出 pick → 回本路线"取第一条没用尽的"兜底；
//   - 理由：紧张但没被选中的车道进 skipped（原因"紧张（<quota.reason>）"）并出现在
//     reason 里；没有轮换记录不说"上一单"；
//   - 候选：candidates[0] 恒为 pick（pick 非 null 时），之后按本次轮换顺序展开、
//     不紧张的在前紧张的在后，再做族系去重与条数上限；
//   - firm 只看挑选用到的车道（本路线 order + fallback 实际采用的路线），不看
//     escalate；unknown 才破坏、untracked 不破坏；
//   - routes=null：只透出 notes/issues，不算任何用途。

import { test } from "node:test";
import assert from "node:assert/strict";

import { computeRoutePlan, LANE_PLAN_ISSUES_MAX, LANE_PLAN_ISSUE_MAX_CHARS } from "../../src/application/routePlan.js";
import { ROUTE_PURPOSES } from "../../src/registry.js";

const NOW = Date.parse("2026-12-21T08:00:00.000Z");

/** 车道行：family/held/peak/quota 逐条可覆盖；quota 缺省 normal。 */
const rows = (specs) => {
  const map = new Map();
  for (const [id, over = {}] of Object.entries(specs)) {
    map.set(id, {
      id,
      family: over.family ?? null,
      held: over.held ?? false,
      peak: over.peak ?? null,
      quota: over.quota ?? { state: "normal", reason: "正常", brief: "剩 80%", tight: null, rolling: false },
    });
  }
  return map;
};

const peak = { state: "peak", until: "2026-12-21T18:00:00+08:00", untilLocal: "18:00" };
const quota = (state, brief = "剩 10%", reason = state) => ({ state, reason, brief, tight: state === "tight" ? true : null, rolling: false });
const routesOf = (purposes, over = {}) => ({ purposes, quota: {}, notes: over.notes ?? [], ...over });
const route = (order, mode, over = {}) => ({ order, mode, escalate: over.escalate ?? [], fallback: over.fallback ?? null });

test("first：重排后的第一格能用且不紧张就按首选", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: {}, b: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a");
  assert.match(plan.reason, /按首选/);
  assert.equal(plan.firm, true);
});

test("first：第一格在高峰时不固定取第二格——按轮换记录在后面几格间轮换（有记录时轮到下一格）", () => {
  const routes = routesOf({ worker: route([["x"], ["b"], ["c"]], "first") });
  const laneRows = rows({ x: { peak }, b: {}, c: {} });
  // 上一单派了 c：轮到下一格 → b。
  const afterC = computeRoutePlan({ routes, laneRows, rotation: { worker: { lane: "c", runId: "r", at: NOW } }, nowMs: NOW }).purposes.worker;
  assert.equal(afterC.pick, "b", "第一格 x 高峰，轮换从上一单 c 的下一格开始");
  assert.match(afterC.reason, /上一单 c，轮到下一格/);
  assert.equal(afterC.candidates[0], "b");
  // 上一单派了 b：第一格 x 仍取不了 → 从 b 的下一格轮换 → 取 c。
  const afterB = computeRoutePlan({ routes, laneRows, rotation: { worker: { lane: "b", runId: "r", at: NOW } }, nowMs: NOW }).purposes.worker;
  assert.equal(afterB.pick, "c", "第一格 x 高峰，从上一单 b 的下一格轮到 c");
  assert.match(afterB.reason, /上一单 b，轮到下一格：c 剩 80%/);
  // 没有记录：如实说"暂无上一单记录"，不提"上一单"。
  const noRecord = computeRoutePlan({ routes, laneRows, rotation: {}, nowMs: NOW }).purposes.worker;
  assert.equal(noRecord.pick, "b");
  assert.match(noRecord.reason, /轮换（暂无上一单记录），按顺序/);
  assert.ok(!/上一单 [a-z]/.test(noRecord.reason), "没有记录不点名任何'上一单'车道");
});

test("first：首选格能用但紧张——轮换且紧张的格留在池里，并进 skipped 与 reason", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { quota: quota("tight", "剩 30%", "额度剩 30%、时间剩 60%，比值 0.5 < 0.8，紧张") }, b: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "b");
  assert.deepEqual(plan.skipped, [{ lane: "a", reason: "紧张（额度剩 30%、时间剩 60%，比值 0.5 < 0.8，紧张）" }],
    "能用但紧张、最终没被选中的车道进 skipped");
  assert.match(plan.reason, /^a 紧张（额度剩 30%、时间剩 60%，比值 0\.5 < 0\.8，紧张），跳过；/);
  assert.match(plan.reason, /b 剩 80%$/);
  // 池里只剩紧张的格：照取它（紧张不除名）。
  const onlyTight = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "first") }),
    laneRows: rows({ a: { quota: quota("tight") } }),
    rotation: { worker: { lane: "a", runId: "r1", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(onlyTight.pick, "a");
  assert.match(onlyTight.reason, /都紧张/);
});

test("高峰跳过、暂停跳过：skipped 带车道与原因", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "first") }),
    laneRows: rows({ a: { peak }, b: { held: true }, c: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "c", "第一格高峰 → 按轮换顺序取到 c（无记录从头开始）");
  assert.deepEqual(plan.skipped.map(({ lane, reason }) => [lane, reason.slice(0, 2)]), [["a", "高峰"], ["b", "暂停"]]);
  assert.match(plan.reason, /a 高峰至北京 18:00/);
  assert.match(plan.reason, /b 暂停/);
  assert.match(plan.reason, /轮换（暂无上一单记录），按顺序：c 剩 80%/);
});

test("组格：组内取第一条能用的（不紧张优先）；整组不能用才落到下一格", () => {
  const laneRows = rows({ a: { peak }, b: {}, c: {} });
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a", "b"], ["c"]], "first") }),
    laneRows,
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "b", "组内跳过高峰的 a，取能用的 b");
  // 组内不紧张优先：a 能用但不紧张、b 紧张 → 取 a。
  const preferCalm = computeRoutePlan({
    routes: routesOf({ worker: route([["a", "b"]], "first") }),
    laneRows: rows({ a: {}, b: { quota: quota("tight") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(preferCalm.pick, "a");
});

test("富余优先：两种模式下，能用的富余格都排到挑选顺序最前", () => {
  const routes = routesOf({ worker: route([["a"], ["b"]], "first") });
  const laneRows = rows({ a: {}, b: { quota: quota("surplus", "剩 90%") } });
  const first = computeRoutePlan({ routes, laneRows, rotation: {}, nowMs: NOW }).purposes.worker;
  assert.equal(first.pick, "b", "first 模式：重排后的第一格是富余格");
  assert.match(first.reason, /富余/);
  const rotate = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "rotate") }),
    laneRows, rotation: { worker: { lane: "a", runId: "r1", at: NOW } }, nowMs: NOW,
  }).purposes.worker;
  assert.equal(rotate.pick, "b", "rotate 模式：富余格越过上一单的下一格");
  assert.equal(rotate.candidates[0], "b");
});

test("rotate：从上一单的下一格开始；没有记录从头开始；理由措辞与记录一致", () => {
  const routes = routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") });
  const laneRows = rows({ a: {}, b: {}, c: {} });
  const noRecord = computeRoutePlan({ routes, laneRows, rotation: {}, nowMs: NOW }).purposes.worker;
  assert.equal(noRecord.pick, "a");
  assert.match(noRecord.reason, /轮换（暂无上一单记录），按顺序：a 剩 80%/);
  const afterA = computeRoutePlan({ routes, laneRows, rotation: { worker: { lane: "a", runId: "r1", at: NOW } }, nowMs: NOW }).purposes.worker;
  assert.equal(afterA.pick, "b");
  assert.match(afterA.reason, /上一单 a，轮到下一格：b 剩 80%/);
  const afterB = computeRoutePlan({ routes, laneRows, rotation: { worker: { lane: "b", runId: "r2", at: NOW } }, nowMs: NOW }).purposes.worker;
  assert.equal(afterB.pick, "c");
  const afterC = computeRoutePlan({ routes, laneRows, rotation: { worker: { lane: "c", runId: "r3", at: NOW } }, nowMs: NOW }).purposes.worker;
  assert.equal(afterC.pick, "a", "转完一圈回到头");
  // 上一单的格此刻紧张：也跳到下一格（不紧张的优先），紧张格进 skipped。
  const afterTight = computeRoutePlan({
    routes,
    laneRows: rows({ a: { quota: quota("tight", "剩 30%", "剩余 30%，紧张") }, b: {}, c: {} }),
    rotation: { worker: { lane: "a", runId: "r1", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(afterTight.pick, "b");
  assert.deepEqual(afterTight.skipped, [{ lane: "a", reason: "紧张（剩余 30%，紧张）" }]);
});

test("fallback 都紧张：本路线候选都紧张、fallback 有不紧张的 pick → 采用它", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      worker: route([["a"], ["b"]], "first", { fallback: "helper" }),
      helper: route([["h"]], "first"),
    }),
    laneRows: rows({ a: { quota: quota("tight", "剩 30%", "剩余 30%，紧张") }, b: { quota: quota("tight", "剩 25%", "剩余 25%，紧张") }, h: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "h");
  assert.deepEqual(plan.candidates, ["h"], "candidates 随采用的 fallback 路线");
  assert.match(plan.reason, /本路线候选都紧张，按 helper 路线（h 剩 80%，按首选）/);
  assert.deepEqual(plan.skipped.map((s) => s.lane), ["a", "b"], "本路线的紧张格全量进 skipped");
  assert.match(plan.reason, /^a 紧张（剩余 30%，紧张），跳过；本路线候选都紧张，按 helper 路线/,
    "理由只列排在 pick 之前被跳过的车道（b 排在 pick a 之后，只在 skipped 里）");
  assert.ok(!plan.reason.includes("b 紧张"), "pick 之后的紧张格不进理由");
  assert.equal(plan.firm, true, "firm 连 fallback 实际采用的路线一起看");
});

test("fallback 两边都紧张：保留本路线的紧张 pick，理由说明两边都紧张", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      worker: route([["a"], ["b"]], "first", { fallback: "helper" }),
      helper: route([["h"]], "first"),
    }),
    laneRows: rows({
      a: { quota: quota("tight", "剩 30%", "剩余 30%，紧张") }, b: { quota: quota("tight", "剩 25%", "剩余 25%，紧张") },
      h: { quota: quota("tight", "剩 15%", "剩余 15%，紧张") },
    }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a", "fallback 也没有不紧张的 pick → 保留本路线的第一条紧张格");
  assert.match(plan.reason, /候选都紧张，helper 路线也没有不紧张的 pick，保留本路线的 a 剩 30%/);
  assert.equal(plan.candidates[0], "a");
});

test("fallback 一条都不能用、fallback 也给不出 pick：回本路线'取第一条没用尽的'兜底", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      "frontend-design": route([["x"]], "rotate", { fallback: "worker" }),
      worker: route([["a"]], "first"),
    }),
    laneRows: rows({ x: { peak }, a: { quota: quota("exhausted", "已用尽") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes["frontend-design"];
  assert.equal(plan.pick, "x", "不再 pick=null：回到本路线取没用尽的兜底");
  assert.match(plan.reason, /worker 路线也没有可用的 pick/, "fallback 给的 pick 不可用（它自己兜底出来的）→ 不采用，如实说");
  assert.match(plan.reason, /全部不可用（高峰\/暂停），取没用尽的 x/);
  // 本路线全部用尽、fallback 也用尽：才 pick=null，理由如实。
  const dead = computeRoutePlan({
    routes: routesOf({
      "frontend-design": route([["x"]], "rotate", { fallback: "worker" }),
      worker: route([["a"]], "first"),
    }),
    laneRows: rows({ x: { quota: quota("exhausted", "已用尽") }, a: { quota: quota("exhausted", "已用尽") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes["frontend-design"];
  assert.equal(dead.pick, null);
  assert.match(dead.reason, /worker 路线也没有可用的 pick/);
  assert.match(dead.reason, /全部用尽/);
});

test("fallback 借 rotate 路线：读写都按发起用途的轮换记录，被借用途自己的记录不受影响", () => {
  const routes = routesOf({
    "frontend-design": route([["x"]], "rotate", { fallback: "worker" }),
    worker: route([["a"], ["b"]], "rotate"),
  });
  const laneRows = rows({ x: { held: true }, a: {}, b: {} });
  const workerRecord = { lane: "b", runId: "run_worker", at: NOW };
  const first = computeRoutePlan({
    routes, laneRows,
    rotation: { worker: workerRecord },
    nowMs: NOW,
  });
  assert.equal(first.purposes["frontend-design"].pick, "a", "发起用途没有记录，从借来路线的第一格开始");
  assert.equal(first.purposes.worker.pick, "a", "worker 自己仍按自己的上一单 b 轮到 a");

  const second = computeRoutePlan({
    routes, laneRows,
    rotation: {
      "frontend-design": { lane: "a", runId: "run_frontend_1", at: NOW },
      worker: workerRecord,
    },
    nowMs: NOW,
  });
  assert.equal(second.purposes["frontend-design"].pick, "b", "第二单按 frontend-design 的记录轮到下一格");
  assert.equal(second.purposes.worker.pick, "a", "给 frontend-design 算路线不改 worker 自己的轮换读法");
});

test("fallback：本路线全部不能用、fallback 可用 → 按它算（原有语义保持）", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      "frontend-design": route([["x"]], "rotate", { fallback: "worker" }),
      worker: route([["a"], ["b"]], "first"),
    }),
    laneRows: rows({ x: { peak }, a: {}, b: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes["frontend-design"];
  assert.equal(plan.pick, "a");
  assert.equal(plan.candidates[0], "a");
  assert.match(plan.reason, /本路线全部不可用，按 worker 路线/);
  assert.match(plan.reason, /按首选/);
});

test("全部不能用、没有 fallback：取第一条没用尽的并在理由里说明；全部用尽不给 pick", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { peak }, b: { held: true } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a");
  assert.match(plan.reason, /全部不可用（高峰\/暂停），取没用尽的 a/);
  const exhausted = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { quota: quota("exhausted", "已用尽") }, b: { quota: quota("exhausted", "已用尽") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(exhausted.pick, null);
  assert.match(exhausted.reason, /全部用尽/);
  assert.deepEqual(exhausted.candidates, []);
});

test("候选：candidates[0] 恒为 pick，之后按本次轮换顺序展开、不紧张的在前紧张的在后，再族系去重取前 N", () => {
  const routes = routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") });
  // 上一单 a → 从 b 开始轮换 → pick b；候选从 b 起按轮换顺序（b → c → a），
  // 紧张的 c 排在不紧张的 a 之后（三个族系互不相同，去重不起作用）。
  const plan = computeRoutePlan({
    routes,
    laneRows: rows({
      a: { family: "GLM" }, b: { family: "GPT" }, c: { family: "KIMI", quota: quota("tight", "剩 30%", "剩余 30%，紧张") },
    }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
    candidateCap: 3,
  }).purposes.worker;
  assert.equal(plan.pick, "b");
  assert.deepEqual(plan.candidates, ["b", "a", "c"], "candidates[0]===pick；不紧张的 a 在紧张的 c 前");
  // 族系去重仍然生效：c 与 a 同族时被挤出。
  const deduped = computeRoutePlan({
    routes,
    laneRows: rows({
      a: { family: "GLM" }, b: { family: "GPT" }, c: { family: "GLM" },
    }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
    candidateCap: 3,
  }).purposes.worker;
  assert.deepEqual(deduped.candidates, ["b", "c"], "轮换顺序 b → c → a 里 c 先占住 GLM 族，a 被去重");
  // pick 是紧张格（都紧张、无 fallback）：candidates[0] 仍是 pick，其余按轮换顺序。
  const allTight = computeRoutePlan({
    routes,
    laneRows: rows({
      a: { family: "GLM", quota: quota("tight", "剩 30%", "剩余 30%，紧张") },
      b: { family: "GPT", quota: quota("tight", "剩 25%", "剩余 25%，紧张") },
      c: { family: "KIMI", quota: quota("tight", "剩 20%", "剩余 20%，紧张") },
    }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
    candidateCap: 3,
  }).purposes.worker;
  assert.equal(allTight.pick, "b");
  assert.deepEqual(allTight.candidates, ["b", "c", "a"], "都紧张时按轮换顺序展开（没有非紧张可提前）");
});

test("escalate 原样透出；escalateSurplus 只收富余的；用途按闭集顺序输出", () => {
  const routes = routesOf({
    worker: route([["a"]], "first", { escalate: ["x", "y"] }),
    "plan-review": route([["b"]], "first", { escalate: ["z"] }),
  });
  const laneRows = rows({ a: {}, b: {}, x: { quota: quota("surplus") }, y: {}, z: { held: true } });
  const { purposes } = computeRoutePlan({ routes, laneRows, rotation: {}, nowMs: NOW });
  assert.deepEqual(Object.keys(purposes), ["plan-review", "worker"], "闭集顺序，不是路线表书写顺序");
  assert.deepEqual(purposes.worker.escalate, ["x", "y"]);
  assert.deepEqual(purposes.worker.escalateSurplus, ["x"]);
  assert.deepEqual(purposes["plan-review"].escalate, ["z"], "暂停的加用车道照列（escalate 只陈列）");
  assert.deepEqual(purposes["plan-review"].escalateSurplus, []);
});

test("firm 只看挑选用到的车道：escalate 的 unknown 不影响；order 的 unknown 破坏；untracked 不破坏", () => {
  const okRows = rows({ a: {}, z: { quota: quota("unknown", "读取失败") } });
  const escalateUnknown = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "first", { escalate: ["z"] }) }),
    laneRows: okRows,
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(escalateUnknown.firm, true, "escalate 只是列出来，不参与 firm");
  const orderUnknown = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { quota: quota("unknown", "读取失败") }, b: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(orderUnknown.firm, false);
  const untracked = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { quota: quota("untracked", "无数据源") }, b: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(untracked.firm, true, "没有额度来源是事实，不算数据不完整");
});

test("routes=null（没写或整表降级）：只透出 issues 与 notes 空，不算任何用途", () => {
  const plan = computeRoutePlan({ routes: null, routeIssues: ["routes 必须是对象"], laneRows: rows({ a: {} }), rotation: {}, nowMs: NOW });
  assert.deepEqual(plan.purposes, {});
  assert.deepEqual(plan.issues, ["routes 必须是对象"]);
  assert.deepEqual(plan.notes, []);
  // 路线表写了但整表没有合法用途：purposes 空。
  const empty = computeRoutePlan({ routes: routesOf({}), laneRows: rows({ a: {} }), rotation: {}, nowMs: NOW });
  assert.deepEqual(empty.purposes, {});
  // 用途闭集：写了未知用途不算。
  const closedSet = computeRoutePlan({ routes: routesOf({ bogus: route([["a"]], "first") }), laneRows: rows({ a: {} }), rotation: {}, nowMs: NOW });
  assert.deepEqual(closedSet.purposes, {});
  assert.ok(ROUTE_PURPOSES.includes("worker"), "用途闭集从注册表 SSOT 来");
});

// ── 续修第二轮：交付审查必改项 ───────────────────────────────────────────────

test("rotate：富余格被轮换甩走时仍被捞回最前（3 格、富余格不是上一单的下一格）", () => {
  // 反例（续修前会选 b）：order [a,b,c]、c 富余、上一单 a——轮换顺序 [b,c,a]，
  // 富余的 c 稳定挪到最前 → 选 c，理由如实写"富余优先"。
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") }),
    laneRows: rows({ a: {}, b: {}, c: { quota: quota("surplus", "剩 95%") } }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "c");
  assert.match(plan.reason, /c 剩 95%，富余优先/);
  assert.equal(plan.candidates[0], "c", "候选从 pick 开始");
});

test("兜底不取暂停的车道：第一条暂停、第二条高峰 → 取高峰那条（理由照写）", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { held: true }, b: { peak } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "b", "全部不可用时取第一条没用尽、也没暂停的（高峰可以）");
  assert.match(plan.reason, /全部不可用（高峰\/暂停），取没用尽的 b/);
  assert.match(plan.reason, /a 暂停，跳过/);
});

test("fallback 自己兜底出来的不可用 pick 不压过本路线：本路线自己兜底", () => {
  // helper 的 pick 是它兜底出来的（h 暂停，不可用）→ 不采用；worker 自己取没用尽的 a。
  const plan = computeRoutePlan({
    routes: routesOf({
      worker: route([["a"]], "first", { fallback: "helper" }),
      helper: route([["h"]], "first"),
    }),
    laneRows: rows({ a: { peak }, h: { held: true } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a");
  assert.match(plan.reason, /helper 路线也没有可用的 pick/);
  assert.match(plan.reason, /取没用尽的 a/);
});

test("路线的格被清空（order: []）且写了 fallback：照样按 fallback 算；没有任何格时 firm=false", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      worker: route([], "first", { fallback: "helper" }),
      helper: route([["h"]], "first"),
    }),
    laneRows: rows({ h: {} }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "h", "空路线按 fallback 算");
  assert.equal(plan.firm, false, "没有任何格 → firm=false");
  assert.match(plan.reason, /本路线没有可用格，按 helper 路线/);
});

test("轮换记录指向不在本路线的车道：理由说'不在本路线，从头开始'，不装作有记录", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") }),
    laneRows: rows({ a: {}, b: {}, c: {} }),
    rotation: { worker: { lane: "ghost", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a");
  assert.match(plan.reason, /上一单 ghost 不在本路线，从头开始：a 剩 80%/);
});

test("单格路线、上一单就是它：理由说'只有这一格'，不说'轮到下一格'", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "rotate") }),
    laneRows: rows({ a: {} }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a");
  assert.match(plan.reason, /只有这一格能用：a 剩 80%/);
  assert.ok(!plan.reason.includes("轮到下一格"));
});

test("escalateSurplus 不收暂停或高峰中的车道", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "first", { escalate: ["x", "y", "z"] }) }),
    laneRows: rows({ a: {}, x: { peak, quota: quota("surplus", "剩 95%") }, y: { held: true, quota: quota("surplus", "剩 95%") }, z: { quota: quota("surplus", "剩 95%") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.deepEqual(plan.escalate, ["x", "y", "z"], "escalate 照列");
  assert.deepEqual(plan.escalateSurplus, ["z"], "只有能用且富余的进 escalateSurplus");
  assert.equal(plan.pick, "z", "能用且富余的加码车道进候选并排最前");
  assert.deepEqual(plan.candidates[0], "z");
  assert.match(plan.reason, /加码车道富余，优先/);
});

test("富余加码车道作为单独的格进候选排最前：first 与 rotate 两种模式都取它；不富余的加码车道行为不变", () => {
  const laneRows = rows({
    a: { family: "GLM" }, b: { family: "GPT" },
    x: { family: "KIMI", quota: quota("surplus", "剩 95%") },
    y: {},
  });
  const routes = routesOf({
    worker: route([["a"], ["b"]], "first", { escalate: ["x", "y"] }),
    "plan-review": route([["a"], ["b"]], "rotate", { escalate: ["x", "y"] }),
    image: route([["a"], ["b"]], "first", { escalate: ["y"] }),
  });
  const internal = computeRoutePlan({
    routes,
    laneRows,
    rotation: { "plan-review": { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
    includeAdoptedCells: true,
  });
  const first = internal.purposes.worker;
  assert.equal(first.pick, "x", "first 模式：富余加码车道排最前");
  assert.equal(first.reason, "x 剩 95%，加码车道富余，优先");
  assert.equal(first.candidates[0], "x", "候选含富余加码车道且排最前");
  assert.deepEqual(internal.adoptedCells.worker, ["x"], "实际采纳的格是它自己（派它不用理由）");
  assert.deepEqual(first.escalate, ["x", "y"], "escalate 照列");
  assert.deepEqual(first.escalateSurplus, ["x"], "escalateSurplus 含义不变");
  assert.ok(!first.candidates.includes("y"), "不富余的加码车道不进候选");

  const rotate = internal.purposes["plan-review"];
  assert.equal(rotate.pick, "x", "rotate 模式：富余加码车道同样越过上一单的下一格");
  assert.match(rotate.reason, /加码车道富余，优先/);
  assert.equal(rotate.candidates[0], "x");
  assert.deepEqual(internal.adoptedCells["plan-review"], ["x"]);

  const unchanged = internal.purposes.image;
  assert.equal(unchanged.pick, "a", "不富余的加码车道不改变 pick");
  assert.match(unchanged.reason, /按首选/);
  assert.ok(!unchanged.candidates.includes("y"), "不富余的加码车道不进候选");
  assert.deepEqual(unchanged.escalate, ["y"]);
  assert.deepEqual(unchanged.escalateSurplus, []);
});

test("富余加码车道与 order 富余格同时在场：加码富余格也排在最前（理由写加码车道富余）", () => {
  const laneRows = rows({
    a: {}, b: { quota: quota("surplus", "剩 90%") }, x: { quota: quota("surplus", "剩 95%") },
  });
  const first = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first", { escalate: ["x"] }) }),
    laneRows, rotation: {}, nowMs: NOW,
  }).purposes.worker;
  assert.equal(first.pick, "x");
  assert.equal(first.reason, "x 剩 95%，加码车道富余，优先");
  assert.deepEqual(first.candidates.slice(0, 2), ["x", "b"]);
  const rotate = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "rotate", { escalate: ["x"] }) }),
    laneRows, rotation: { worker: { lane: "a", runId: "r", at: NOW } }, nowMs: NOW,
  }).purposes.worker;
  assert.equal(rotate.pick, "x", "rotate 也把富余加码车道排在最前");
  assert.equal(rotate.candidates[0], "x");
});

test("格的构造去重：escalate 重复写同一车道只认一条，轮换指针不会卡在同一个富余加码车道上", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "rotate", { escalate: ["x", "x", "y"] }) }),
    laneRows: rows({ a: {}, x: { quota: quota("surplus", "剩 95%") }, y: { quota: quota("surplus", "剩 90%") } }),
    rotation: { worker: { lane: "x", runId: "r", at: NOW } },
    nowMs: NOW,
    includeAdoptedCells: true,
  });
  const worker = plan.purposes.worker;
  assert.deepEqual(worker.escalate, ["x", "y"], "escalate 按车道去重");
  assert.deepEqual(worker.escalateSurplus, ["x", "y"]);
  assert.deepEqual(plan.adoptedChainCells.worker, [["x"], ["y"], ["a"]], "唯一格：x、y 各一格");
  assert.equal(worker.pick, "y", "上一单 x → 轮到下一个富余加码格 y（不卡在 x）");
  assert.deepEqual(worker.candidates.slice(0, 2), ["y", "x"]);
  assert.equal(worker.reason, "y 剩 90%，加码车道富余，优先");
});

test("格的构造去重：富余加码车道在 order 组格里时拿出来单独成格，原组剩余成员保留", () => {
  const internal = computeRoutePlan({
    routes: routesOf({ worker: route([["a", "x"], ["x", "a", "b"]], "first", { escalate: ["x"] }) }),
    laneRows: rows({ a: {}, x: { quota: quota("surplus", "剩 95%") }, b: {} }),
    rotation: {},
    nowMs: NOW,
    includeAdoptedCells: true,
  });
  const worker = internal.purposes.worker;
  assert.deepEqual(internal.adoptedChainCells.worker, [["x"], ["a"], ["b"]],
    "x 从组格拿出来单独成一格排最前；原组剩下的 a 保留，重复的 x/a 去掉");
  assert.equal(worker.pick, "x");
  assert.equal(worker.reason, "x 剩 95%，加码车道富余，优先");
  assert.deepEqual(internal.adoptedCells.worker, ["x"], "实际采纳的格是 x 的单格");
  assert.ok(worker.candidates.includes("a"), "原组剩余成员 a 仍在候选里");
  assert.equal(worker.candidates.filter((id) => id === "x").length, 1, "x 只出现一次");
});

test("includeAdoptedCells：adoptedChainCells 给采纳链上的唯一格（含进候选的富余加码单格，不含备用用途其他 escalate）", () => {
  const internal = computeRoutePlan({
    routes: routesOf({
      "plan-review": route([["a"]], "first", { escalate: ["r"], fallback: "worker" }),
      worker: route([["b"]], "first", { escalate: ["x", "y", "x"] }),
    }),
    laneRows: rows({ a: { held: true }, r: {}, b: {}, x: { quota: quota("surplus", "剩 95%") }, y: {} }),
    rotation: {},
    nowMs: NOW,
    includeAdoptedCells: true,
  });
  assert.equal(internal.purposes["plan-review"].pick, "x", "会审经 fallback 借到 worker 的富余加码车道");
  assert.deepEqual(internal.adoptedChains["plan-review"], ["plan-review", "worker"]);
  assert.deepEqual(internal.adoptedChainCells["plan-review"], [["a"], ["x"], ["b"]]);
  assert.deepEqual(internal.adoptedChainCells.worker, [["x"], ["b"]]);
  const flat = internal.adoptedChainCells["plan-review"].flat();
  assert.ok(flat.includes("x"), "实际进了候选的富余加码车道在链格里");
  assert.ok(!flat.includes("y") && !flat.includes("r"), "备用用途和自己的非富余 escalate 不进来");
});

test("rotate：上一单派的是富余加码车道、它这次回落了 → 从头开始并如实说已回落", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "rotate", { escalate: ["x"] }) }),
    laneRows: rows({ a: {}, b: {}, x: {} }),
    rotation: { worker: { lane: "x", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a");
  assert.equal(plan.reason, "上一单 x 是富余加码车道，已回落，从头开始：a 剩 80%");
  assert.ok(!plan.reason.includes("不在本路线"));
});

test("排在 pick 之后被跳过的车道不进 reason、但仍在 skipped（9b556019）", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "first") }),
    laneRows: rows({
      a: { quota: quota("tight", "剩 30%", "剩余 30%，紧张") },
      b: {},
      c: { quota: quota("tight", "剩 20%", "剩余 20%，紧张") },
    }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "b");
  assert.deepEqual(plan.skipped.map((s) => s.lane), ["a", "c"], "skipped 是全量");
  assert.match(plan.reason, /^a 紧张（剩余 30%，紧张），跳过；/);
  assert.ok(!plan.reason.includes("c 紧张"), "排在 pick 之后的 c 不进理由");
  assert.ok(!plan.reason.includes("c 剩 20%"), "c 的任何跳过描述都不进理由");
});

test("candidateCap 截断：5 条互不同族系只取前 N", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"], ["d"], ["e"]], "rotate") }),
    laneRows: rows({
      a: { family: "GLM" }, b: { family: "GPT" }, c: { family: "KIMI" }, d: { family: "DS" }, e: { family: "MM" },
    }),
    rotation: {},
    nowMs: NOW,
    candidateCap: 2,
  }).purposes.worker;
  assert.deepEqual(plan.candidates, ["a", "b"], "截到 2 条");
});

test("fallback 采用时 firm 取两者合取：fallback 路线里有 unknown → firm=false", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      worker: route([["a"], ["b"]], "first", { fallback: "helper" }),
      helper: route([["h"]], "first"),
    }),
    laneRows: rows({
      a: { quota: quota("tight", "剩 30%", "剩余 30%，紧张") },
      b: { quota: quota("tight", "剩 25%", "剩余 25%，紧张") },
      h: { quota: quota("unknown", "读取失败") },
    }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  // helper 的 pick（h）不可用（unknown 不影响可用性——unknown 只是额度未知，车道能用）；
  // 这里 h 的额度 unknown → fallback 的 pick 不"不紧张"成立（unknown ≠ tight）→ 采用。
  assert.equal(plan.pick, "h");
  assert.equal(plan.firm, false, "本路线已知但 fallback 路线有 unknown → 合取为 false");
});

// ── 续修第四轮：复审必改项 ──────────────────────────────────────────────────

test("first：带轮换记录时仍取第一格（第一格与轮换记录无关）", () => {
  // 反例（回归）：order [a,b]、都正常、上一单 a——第一格 a 可用非紧张 → 按首选 a，不轮到 b。
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: {}, b: {} }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "a", "第一格按 order 顺序算，不看轮换记录");
  assert.match(plan.reason, /a 剩 80%，按首选/);
  assert.equal(plan.candidates[0], "a");
});

test("候选：两个富余、族系未知——每格恰好出现一次，不重复", () => {
  // 反例（回归）：scanIdxs 后半段没排除已放的富余格 → ["b","c","a","c"]。
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") }),
    laneRows: rows({ a: {}, b: { quota: quota("surplus", "剩 95%") }, c: { quota: quota("surplus", "剩 90%") } }),
    rotation: {},
    nowMs: NOW,
    candidateCap: 4,
  }).purposes.worker;
  assert.equal(plan.pick, "b", "order 顺序里第一个富余格排最前");
  assert.deepEqual(plan.candidates, ["b", "c", "a"], "富余格不重复出现");
});

test("理由：rotate 因富余提前取格时，不把排在它前面、本来就没被考虑的车道列成跳过", () => {
  // order [a, b(peak), c(surplus)]、上一单 a：富余 c 挪到挑选顺序最前 → pick c；
  // b 在挑选顺序里排在 c 之后，理由不列 b。
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") }),
    laneRows: rows({ a: {}, b: { peak }, c: { quota: quota("surplus", "剩 95%") } }),
    rotation: { worker: { lane: "a", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "c");
  assert.equal(plan.reason, "c 剩 95%，富余优先");
  assert.deepEqual(plan.skipped, [{ lane: "b", reason: "高峰至北京 18:00（UTC 10:00）" }], "b 仍在 skipped（全量）");
});

test("无 pick 的三种情况措辞各不相同", () => {
  const planOf = (laneRowsSpec) => computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "first") }),
    laneRows: rows(laneRowsSpec),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  // 车道行缺失（不在本机车道行）——a 不在车道行 Map 里。
  const missing = planOf({ b: {} });
  assert.equal(missing.pick, null);
  assert.equal(missing.reason, "路线的车道不在本机车道行，无可用车道");
  // 只有暂停/高峰（没有用尽）。
  const paused = planOf({ a: { held: true } });
  assert.equal(paused.reason, "全部不可用（暂停或高峰），无可用车道");
  // 只有高峰：兜底取高峰那条（暂停不行）——不是无 pick。
  const peaked = planOf({ a: { peak } });
  assert.equal(peaked.pick, "a", "高峰可以兜底取");
  assert.match(peaked.reason, /取没用尽的 a/);
  // 全部用尽。
  const exhaustedAll = planOf({ a: { quota: quota("exhausted", "已用尽") } });
  assert.equal(exhaustedAll.reason, "全部用尽，无可用车道");
  assert.ok(new Set([missing.reason, paused.reason, exhaustedAll.reason]).size === 3, "三种措辞互不相同");
});

test("fallback：本路线全不能用、fallback 给出紧张但能用的 pick → 采用它", () => {
  const plan = computeRoutePlan({
    routes: routesOf({
      "frontend-design": route([["x"]], "rotate", { fallback: "worker" }),
      worker: route([["w"]], "first"),
    }),
    laneRows: rows({ x: { peak }, w: { quota: quota("tight", "剩 30%", "剩余 30%，紧张") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes["frontend-design"];
  assert.equal(plan.pick, "w", "紧张但真能用 → 采用");
  assert.match(plan.reason, /本路线全部不可用，按 worker 路线/);
  assert.match(plan.reason, /候选都紧张，取剩得最多的：w 剩 30%/);
});

// ── 紧张车道之间按剩余百分比排 ───────────────────────────────────────────────

/** 紧张车道行的额度：leftPct=null 表示读不出。 */
const tightQuota = (leftPct) => ({ ...quota("tight", leftPct === null ? "无法读出" : `剩 ${leftPct}%`), leftPct });

test("都紧张：取剩得最多的（first 与 rotate 都一样），理由说取剩得最多的", () => {
  const laneRows = rows({ a: { quota: tightQuota(0.8) }, b: { quota: tightQuota(31) } });
  for (const mode of ["first", "rotate"]) {
    const plan = computeRoutePlan({
      routes: routesOf({ image: route([["a"], ["b"]], mode) }),
      laneRows, rotation: {}, nowMs: NOW,
    }).purposes.image;
    assert.equal(plan.pick, "b", `${mode}: 后一条剩得多 → 取后一条`);
    assert.equal(plan.reason, "a 紧张（tight），跳过；候选都紧张，取剩得最多的：b 剩 31%", mode);
    assert.deepEqual(plan.candidates, ["b", "a"]);
  }
});

test("都紧张：剩余相同或读不出保持原顺序，读不出的排在读得出的后面", () => {
  const planOf = (...lefts) => computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "first") }),
    laneRows: rows({ a: { quota: tightQuota(lefts[0]) }, b: { quota: tightQuota(lefts[1]) }, c: { quota: tightQuota(lefts[2]) } }),
    rotation: {}, nowMs: NOW,
  }).purposes.worker;
  assert.deepEqual(planOf(10, 10, 10).candidates, ["a", "b", "c"], "相同 → 原顺序");
  assert.deepEqual(planOf(null, null, null).candidates, ["a", "b", "c"], "都读不出 → 原顺序");
  const mixed = planOf(null, 0.8, 31);
  assert.equal(mixed.pick, "c");
  assert.deepEqual(mixed.candidates, ["c", "b", "a"], "读不出的排在读得出的后面");
  assert.equal(planOf(null, 0, null).pick, "b", "剩 0% 也是读得出，排在读不出的前面");
});

test("组格内都紧张：代表取剩得最多的；相同取原顺序；有不紧张的照旧取不紧张的", () => {
  const planOf = (specs) => computeRoutePlan({
    routes: routesOf({ worker: route([["a", "b", "c"]], "first") }),
    laneRows: rows(specs), rotation: {}, nowMs: NOW,
  }).purposes.worker;
  assert.equal(planOf({ a: { quota: tightQuota(5) }, b: { quota: tightQuota(31) }, c: { quota: tightQuota(20) } }).pick, "b");
  assert.equal(planOf({ a: { quota: tightQuota(5) }, b: { quota: tightQuota(5) }, c: { quota: tightQuota(5) } }).pick, "a");
  assert.equal(planOf({ a: { quota: tightQuota(50) }, b: {}, c: { quota: tightQuota(90) } }).pick, "b", "不紧张的仍在紧张的前面");
});

test("候选：不紧张的照旧排在紧张的前面且互相不换序；末尾紧张部分按剩余从多到少", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"], ["d"], ["e"]], "first") }),
    laneRows: rows({
      a: { quota: { ...quota("normal"), leftPct: 25 } },
      b: { quota: tightQuota(0.8) },
      c: { quota: { ...quota("normal"), leftPct: 90 } },
      d: { quota: tightQuota(null) },
      e: { quota: tightQuota(31) },
    }),
    rotation: {}, nowMs: NOW, candidateCap: 5,
  }).purposes.worker;
  assert.equal(plan.pick, "a", "不紧张的首选不因剩得少换掉");
  assert.deepEqual(plan.candidates, ["a", "c", "e", "b", "d"]);
});

test("候选：同族系的紧张车道留剩得多的那条", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"], ["c"]], "first") }),
    laneRows: rows({
      a: { family: "GLM" },
      b: { family: "GPT", quota: tightQuota(5) },
      c: { family: "GPT", quota: tightQuota(31) },
    }),
    rotation: {}, nowMs: NOW,
  }).purposes.worker;
  assert.deepEqual(plan.candidates, ["a", "c"]);
});

test("全部高峰时的兜底：落在紧张车道上时也取剩得最多的", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b"]], "first") }),
    laneRows: rows({ a: { peak, quota: tightQuota(0.8) }, b: { peak, quota: tightQuota(31) } }),
    rotation: {}, nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "b");
  assert.match(plan.reason, /取没用尽的 b 剩 31%/);
});

test("组格：组内富余优先", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a", "b"]], "first") }),
    laneRows: rows({ a: {}, b: { quota: quota("surplus", "剩 95%") } }),
    rotation: {},
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(plan.pick, "b", "组内能用的富余格排在前面");
  assert.match(plan.reason, /b 剩 95%，富余优先/);
});

test("rotate：理由与候选按本次轮换顺序——上一单不列作跳过，刚用过的排在后面；轮一圈回到上一单如实说", () => {
  const routes = routesOf({ worker: route([["a"], ["b"], ["c"]], "rotate") });
  const prevA = { worker: { lane: "a", runId: "r", at: NOW } };
  // 上一单 a、a 紧张：轮换从 b 起，a 不在 b 之前，理由不写"a … 跳过"。
  const tightA = computeRoutePlan({ routes, laneRows: rows({ a: { quota: quota("tight") }, b: {}, c: {} }), rotation: prevA, nowMs: NOW }).purposes.worker;
  assert.equal(tightA.pick, "b");
  assert.doesNotMatch(tightA.reason, /a .*跳过/);
  assert.match(tightA.reason, /上一单 a，轮到下一格：b/);
  // 上一单 a、c 富余：c 富余优先；候选按轮换顺序 c、b、a（刚用过的 a 在最后）。
  const surplusC = computeRoutePlan({ routes, laneRows: rows({ a: {}, b: {}, c: { quota: quota("surplus", "剩 90%") } }), rotation: prevA, nowMs: NOW }).purposes.worker;
  assert.equal(surplusC.pick, "c");
  assert.deepEqual(surplusC.candidates, ["c", "b", "a"]);
  // 两格、上一单 b、c 紧张：轮一圈回到 b，不说"轮到下一格"。
  const wrap = computeRoutePlan({
    routes: routesOf({ worker: route([["b"], ["c"]], "rotate") }),
    laneRows: rows({ b: {}, c: { quota: quota("tight") } }),
    rotation: { worker: { lane: "b", runId: "r", at: NOW } },
    nowMs: NOW,
  }).purposes.worker;
  assert.equal(wrap.pick, "b");
  assert.match(wrap.reason, /上一单 b，其余格紧张或不可用，仍取它/);
});

// ── 内部派生：实际采纳的格（routeCheck 用；公共输出形状不变）────────────────────

test("includeAdoptedCells：实际采纳的格（多跳 fallback 递归带下来；兜底取所在格）；公共输出仍七键", () => {
  const routes = routesOf({
    worker: route([["a"]], "first", { fallback: "plan-review" }),
    "plan-review": route([["b"]], "first", { fallback: "image" }),
    image: route([["c", "d"]], "first"),
  });
  const laneRows = rows({ a: { held: true }, b: { held: true }, c: {}, d: {} });
  const pub = computeRoutePlan({ routes, laneRows, rotation: {}, nowMs: NOW });
  assert.deepEqual(Object.keys(pub).sort(), ["issues", "notes", "purposes"], "公共输出顶层只有三键");
  const SEVEN_KEYS = ["candidates", "escalate", "escalateSurplus", "firm", "pick", "reason", "skipped"];
  for (const [name, plan] of Object.entries(pub.purposes)) {
    assert.deepEqual(Object.keys(plan).sort(), SEVEN_KEYS, `公共用途 ${name} 恰七键`);
  }
  assert.equal("adoptedCells" in pub, false, "公共输出不带内部派生字段");
  assert.equal("adoptedChains" in pub, false, "公共输出不带采纳链内部派生字段");

  const internal = computeRoutePlan({ routes, laneRows, rotation: {}, nowMs: NOW, includeAdoptedCells: true });
  assert.deepEqual(internal.adoptedCells.worker, ["c", "d"], "多跳 fallback 实际采纳的格");
  assert.deepEqual(internal.adoptedCells["plan-review"], ["c", "d"], "中间用途也带下实际采纳的格");
  assert.deepEqual(internal.adoptedCells.image, ["c", "d"], "首跳用途的格");
  assert.deepEqual(internal.adoptedChains.worker, ["worker", "plan-review", "image"], "多跳采纳链（含本用途）");
  assert.deepEqual(internal.adoptedChains["plan-review"], ["plan-review", "image"], "中间用途的采纳链");
  assert.deepEqual(internal.adoptedChains.image, ["image"], "未采纳 fallback 时只有自己");
  for (const [name, plan] of Object.entries(internal.purposes)) {
    assert.deepEqual(Object.keys(plan).sort(), SEVEN_KEYS, `内部选项不改变用途 ${name} 的七键形状`);
  }

  // 兜底取的 pick：取它所在的格（组格含同组成员）。
  const fallbackOwn = computeRoutePlan({
    routes: routesOf({ worker: route([["a"], ["b", "x"]], "first") }),
    laneRows: rows({ a: { held: true }, b: { held: true }, x: {} }),
    rotation: {},
    nowMs: NOW,
    includeAdoptedCells: true,
  });
  assert.equal(fallbackOwn.purposes.worker.pick, "x");
  assert.deepEqual(fallbackOwn.adoptedCells.worker, ["b", "x"], "兜底 pick 所在格");
  assert.deepEqual(fallbackOwn.adoptedChains.worker, ["worker"], "兜底没采纳 fallback：采纳链只有本用途");

  // fallback 没被采纳（本路线还有可用 pick）→ 采纳链只有本用途。
  const noAdopt = computeRoutePlan({
    routes: routesOf({
      worker: route([["a"]], "first", { fallback: "plan-review" }),
      "plan-review": route([["b"]], "first"),
    }),
    laneRows: rows({ a: {}, b: {} }),
    rotation: {},
    nowMs: NOW,
    includeAdoptedCells: true,
  });
  assert.equal(noAdopt.purposes.worker.pick, "a");
  assert.deepEqual(noAdopt.adoptedChains.worker, ["worker"], "未采纳 fallback：不在采纳链上");
});

test("351 修：单条超长诊断截短到上限（不让一条长诊断挤掉预检整段 lanePlan）", () => {
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "first") }),
    routeIssues: ["x".repeat(600), "short"],
    laneRows: rows({ a: {} }),
    rotation: {},
    nowMs: NOW,
  });
  assert.equal(plan.issues[0].length, LANE_PLAN_ISSUE_MAX_CHARS, "截到上限");
  assert.ok(plan.issues[0].endsWith("…"), "截短处有省略号");
  assert.equal(plan.issues[1], "short", "短的原样");
  assert.equal(plan.purposes.worker.pick, "a", "用途照常");
});

test("351 修：公共 lanePlan.issues 有界汇总（前 N 条 + 一条汇总；不超限原样；用途照常）", () => {
  const many = Array.from({ length: 20 }, (_, i) => `issue-${i + 1}`);
  const plan = computeRoutePlan({
    routes: routesOf({ worker: route([["a"]], "first") }),
    routeIssues: many,
    laneRows: rows({ a: {} }),
    rotation: {},
    nowMs: NOW,
  });
  assert.equal(plan.issues.length, LANE_PLAN_ISSUES_MAX + 1, "N 条 + 汇总行");
  assert.deepEqual(plan.issues.slice(0, LANE_PLAN_ISSUES_MAX), many.slice(0, LANE_PLAN_ISSUES_MAX),
    "保留前 N 条");
  assert.equal(plan.issues.at(-1), `另有 ${20 - LANE_PLAN_ISSUES_MAX} 条，见 \`wao registry validate\``,
    "末尾汇总指向 registry validate");
  assert.equal(plan.purposes.worker.pick, "a", "公共用途字段照常给出");
  // 不超限：原样透出，不加汇总行。
  const short = computeRoutePlan({
    routes: null,
    routeIssues: ["routes 必须是对象"],
    laneRows: rows({ a: {} }),
    rotation: {},
    nowMs: NOW,
  });
  assert.deepEqual(short.issues, ["routes 必须是对象"]);
});
