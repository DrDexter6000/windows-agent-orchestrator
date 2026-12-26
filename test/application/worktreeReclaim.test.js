// test/application/worktreeReclaim.test.js
//
// `wao worktree reclaim` 计划面测试：分类闭集与求值顺序、计划绑定拒绝、
// dry-run 零改动、CLI 适配。全部用真 git 临时仓 + 临时 run 目录（os.tmpdir
// 下），从不指向仓库相对 runs/，也从不触碰真实仓库。

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync, rmSync, rmdirSync, utimesSync } from "node:fs";
import { join, resolve } from "node:path";
import { symlinkSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";

const require = createRequire(import.meta.url);
import { execFileSync, spawn } from "node:child_process";

import {
  planWorktreeReclaim, computeTreeFingerprint, inspectLineageClone, untrackedIgnoredManifest, RECENT_BOUND_EVENT_MS,
  GIT_READ_CONCURRENCY, RECLAIM_FACTS_CACHE_FILE, REF_ROOT_MAX_FILE_BYTES, RECLAIM_KEEP_REASONS,
  buildTranscriptFacts,
} from "../../src/application/worktreeReclaim.js";
import { indexInventoryUnreliable, pathPresent, splitIndexInventory } from "../../src/isolation.js";
import { fileNameKey } from "../../src/platform/sameDirectory.js";
import { worktreeCommand } from "../../src/commands/worktree.js";
import { closeRunLineage } from "../../src/application/lineageClose.js";
import { createReclaimOccupancyGate } from "../../src/run/worktreeOccupancy.js";

import {
  git, makeRepo, mkdtemp, makeWorktree, makeLinkedWorktree, makeRunTreeIn, commitIn, seedTranscript,
  cleanRunEvents, decidedRunEvents, memberRunEvents, cleanupDir, fixedNow, OLD_TS,
  lineageRootRunEvents, lineageChildRunEvents, packagedDeliveryEvents, verifiedDeliveryRef, acceptedDecisionEvent,
  occupantRunEvents,
  submittedRunEvents,
} from "../_worktreeReclaimHarness.mjs";

const bases = [];
before(() => {});
after(async () => {
  for (const b of bases) await cleanupDir(b);
});

/** 一条与普查目标无关的终态转录：让转录库非空（8c 拒绝只针对空库）。 */
function seedLibraryDummy(s) {
  s.seed("run_dummy_lib", [
    { type: "run.state_change", from: null, to: "completed", reason: "done" },
  ]);
}

/** 一个场景：自己的 repo + 自己的 runDir（避免跨场景转录污染线系枚举）。 */
async function scenario(prefix = "wao-reclaim-plan-") {
  const base = await mkdtemp(prefix);
  bases.push(base);
  const { repo, mainCommit } = await makeRepo(prefix);
  // makeRepo 在自己的 mkdtemp 下建仓；把 repo 挪进 base 由调用方管理太绕——
  // 直接让 repo 就是这个临时目录（makeRepo 返回的即是独立目录）。
  const runDir = join(base, "runs");
  mkdirSync(runDir, { recursive: true });
  return {
    base, repo, mainCommit, runDir,
    wt(runId) { return makeWorktree(repo, runId); },
    seed(runId, events, where) { return seedTranscript(runDir, runId, events, where); },
    async plan(opts = {}) {
      return planWorktreeReclaim({ repoCwd: repo, runDir, now: fixedNow, ...opts });
    },
  };
}

function itemsOf(plan, runId) {
  return plan.items.filter((i) => i.runId === runId);
}
function oneItem(plan, runId) {
  const items = itemsOf(plan, runId);
  assert.ok(items.length > 0, `plan 应含 ${runId} 的条目`);
  return items[0];
}

function workerQuestionRunEvents({ repo, wt, branch, kind = "lead_decision_required", rootRunId = null, parentRunId = null }) {
  const started = { type: "run.started", backend: "test", cwd: repo, worktreePath: wt, worktreeBranch: branch };
  const head = parentRunId
    ? [{
        type: "run.background_submitted", background: true, cwd: repo,
        deliveryRequested: true, continuation: true, parentRunId, rootRunId: rootRunId ?? parentRunId,
      }]
    : [];
  return [
    ...head,
    started,
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "running", reason: "spawned" },
    { type: "run.state_change", from: "running", to: "failed", reason: "worker_question" },
    { type: "run.worker_question", kind },
    { type: "session.created", backend: "test", backendSessionId: `sess_${branch ?? "x"}` },
  ];
}

test("第 331a 批：未答复 worker 提问 → keep pending_lead/worker_question_unanswered；已启动续修子运行回答后不再挡", async () => {
  const s = await scenario();
  const runId = "run_wq_plan";
  const wt = s.wt(runId);
  s.seed(runId, workerQuestionRunEvents({ repo: s.repo, wt, branch: `wao/${runId}` }));
  const { plan: plan1 } = await s.plan();
  const keep = oneItem(plan1, runId);
  assert.equal(keep.action, "keep");
  assert.equal(keep.category, "pending_lead");
  assert.equal(keep.reason, "worker_question_unanswered");
  assert.ok(existsSync(wt), "计划不删树");
  assert.ok(!plan1.items.some((i) => i.action === "remove_tree" && i.runId === runId));

  // 已启动的续修子运行（首条续修事实指向父运行 + session.created，共享同一谱系根
  // = 提问运行）→ 回答已到，不再由提问阻塞；后代被采纳后线系可回收。
  const childId = "run_wq_plan_child";
  s.seed(childId, [
    {
      type: "run.background_submitted", background: true, cwd: s.repo, deliveryRequested: true,
      continuation: true, parentRunId: runId, rootRunId: runId,
    },
    { type: "run.started", backend: "test", cwd: s.repo },
    { type: "session.created", backend: "test", backendSessionId: "sess_child" },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "running", reason: "spawned" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    ...packagedDeliveryEvents(childId, { baseCommit: s.mainCommit }),
    acceptedDecisionEvent(childId, { baseCommit: s.mainCommit }),
  ]);
  const { plan: plan2 } = await s.plan();
  const after = oneItem(plan2, runId);
  assert.notEqual(after.reason, "worker_question_unanswered", "已答复提问不再阻塞");
  assert.equal(after.category, "reclaim");
  assert.ok(plan2.items.some((i) => i.action === "remove_tree" && i.runId === runId), "树可回收");
});

test("第 331a 批续修：Q -> C 启动失败 -> G 启动（G.priorRunId=Q，共享谱系根）→ Q 在回收计划中放行；只有 C 时仍保护", async () => {
  const s = await scenario();
  const qId = "run_wq_prod_q";
  const cId = "run_wq_prod_c";
  const gId = "run_wq_prod_g";
  const wt = s.wt(qId);
  s.seed(qId, workerQuestionRunEvents({ repo: s.repo, wt, branch: `wao/${qId}` }));
  // C：首条续修事实指向 Q，但没起来（无 session.created/run.submitted/submitted|running）→ 不算答复。
  s.seed(cId, [
    {
      type: "run.background_submitted", background: true, cwd: s.repo, deliveryRequested: true,
      continuation: true, parentRunId: qId, rootRunId: qId,
    },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "failed", reason: "startup_failed" },
  ]);
  let { plan } = await s.plan();
  assert.equal(oneItem(plan, qId).reason, "worker_question_unanswered", "只有 C（未启动）时 Q 仍被提问保护");
  assert.ok(!plan.items.some((i) => i.action === "remove_tree" && i.runId === qId));

  // G：从 C 续出并真正启动——G.parentRunId=C、G.priorRunId=Q（第 328 批绑定 session_reuse）。
  const gBase = lineageChildRunEvents({
    runId: gId, parentRunId: cId, rootRunId: qId, repo: s.repo,
    baseCommit: s.mainCommit, decision: "accepted",
  });
  s.seed(gId, gBase.map((e) => (e.type === "run.session_reuse"
    ? { ...e, turn: "resume", priorRunId: qId }
    : e)));
  ({ plan } = await s.plan());
  const qItem = oneItem(plan, qId);
  assert.notEqual(qItem.reason, "worker_question_unanswered", "G 通过 priorRunId=Q 回答后不再由提问阻塞");
  assert.equal(qItem.category, "reclaim");
  assert.ok(plan.items.some((i) => i.action === "remove_tree" && i.runId === qId), "Q 的树可回收");
});

test("第 331a 批：子运行未真正启动不算回答；谱系关线释放未答复提问", async () => {
  const s = await scenario();
  const runId = "run_wq_plan2";
  const wt = s.wt(runId);
  s.seed(runId, workerQuestionRunEvents({ repo: s.repo, wt, branch: `wao/${runId}`, kind: "scope_expansion_required" }));
  // 只有首条续修事实 + pending（无 session.created/run.submitted）→ 不算已启动
  s.seed("run_wq_plan2_child", [
    {
      type: "run.background_submitted", background: true, cwd: s.repo, deliveryRequested: true,
      continuation: true, parentRunId: runId, rootRunId: "run_other_root",
    },
    { type: "run.state_change", from: null, to: "pending", reason: "background_spawned" },
  ]);
  let { plan } = await s.plan();
  assert.equal(oneItem(plan, runId).reason, "worker_question_unanswered", "没启动的子运行不算回答");
  // lineage-close 释放
  await closeRunLineage({
    runId,
    runDir: s.runDir,
    reasonText: "Lead no longer needs this line",
    apply: true,
  });
  ({ plan } = await s.plan());
  assert.notEqual(oneItem(plan, runId).reason, "worker_question_unanswered", "关线后不再由提问阻塞");
});

test("TD-138-R225-4：范围根直证——两个关联工作树各自的嵌套运行树都拿到自己父树的范围证明，主根树不带该字段（allowedWorktreeRoots 成员与形状）", async () => {
  const s = await scenario();
  const wtMain = s.wt("run_nr_m");
  s.seed("run_nr_m", decidedRunEvents({ repo: s.repo, wt: wtMain, branch: "wao/run_nr_m", baseCommit: s.mainCommit, decision: "accepted" }));
  const devA = makeLinkedWorktree(s.repo, join(s.base, "devnra"), "devnra");
  const wtA = makeRunTreeIn(devA, "run_nr_a");
  s.seed("run_nr_a", decidedRunEvents({ repo: devA, wt: wtA, branch: "wao/run_nr_a", baseCommit: s.mainCommit, decision: "accepted" }));
  const devB = makeLinkedWorktree(s.repo, join(s.base, "devnrb"), "devnrb");
  const wtB = makeRunTreeIn(devB, "run_nr_b");
  s.seed("run_nr_b", decidedRunEvents({ repo: devB, wt: wtB, branch: "wao/run_nr_b", baseCommit: s.mainCommit, decision: "accepted" }));
  const { plan } = await s.plan();
  // 成员资格：每个嵌套树的范围证明恰好指向自己的父树（范围根在集合里且归属正确）。
  const proof = { "run_nr_a": realpathSync(devA), "run_nr_b": realpathSync(devB) };
  for (const [runId, expectedRoot] of Object.entries(proof)) {
    const tree = itemsOf(plan, runId).find((i) => i.action === "remove_tree");
    assert.ok(tree, `${runId} 应有 remove_tree（父树是允许根）`);
    assert.equal(tree.scopeRoot, expectedRoot, `${runId} 的范围根指向自己的父树`);
    assert.equal(tree.scopeGitCommonDir, plan.repo.gitCommonDir, `${runId} 的归属证明 = 本仓 common dir`);
    assert.equal(oneItem(plan, runId).category, "reclaim");
  }
  // 形状：主根（主检出 .wao-worktrees，恒在列的第一项）下的树不带范围证明字段；
  // 两个关联工作树本身不是运行树，照旧 outside_worktrees_dir 保留。
  const treeMain = itemsOf(plan, "run_nr_m").find((i) => i.action === "remove_tree");
  assert.ok(treeMain, "主根树照旧可回收");
  assert.ok(!("scopeRoot" in treeMain), "主根树不携带范围证明字段（主根常在首位的形状）");
  assert.equal(oneItem(plan, "devnra").reason, "outside_worktrees_dir");
  assert.equal(oneItem(plan, "devnrb").reason, "outside_worktrees_dir");
});

test("分类：源工作树本身 → out_of_scope/source_worktree", async () => {
  const s = await scenario();
  const { plan } = await s.plan();
  const mainItem = oneItem(plan, s.repo.split(/[\\/]/).pop());
  assert.equal(mainItem.action, "keep");
  assert.equal(mainItem.reason, "source_worktree");
});

test("分类：仓外路径的 worktree → out_of_scope/outside_worktrees_dir", async () => {
  const s = await scenario();
  const outside = join(s.base, "elsewhere", "run_out");
  git(["worktree", "add", outside, "-b", "wao/run_out"], s.repo);
  s.seed("run_out", cleanRunEvents({ repo: s.repo, wt: outside, branch: "wao/run_out" }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_out");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "outside_worktrees_dir");
});

test("分类：未登记的 junction → out_of_scope/symlink_or_junction（不跟随）", async () => {
  const s = await scenario();
  const target = join(s.base, "junction-target");
  mkdirSync(target, { recursive: true });
  mkdirSync(join(s.repo, ".wao-worktrees"), { recursive: true });
  symlinkSync(target, join(s.repo, ".wao-worktrees", "run_jx"), "junction");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_jx");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "symlink_or_junction");
});

test("分类：外仓 worktree 的空壳 → out_of_scope/foreign_worktree", async () => {
  const s = await scenario();
  seedLibraryDummy(s); // 转录库非空：空库+树目标会整体拒绝（8c）
  const other = await makeRepo("wao-reclaim-foreign-");
  bases.push(other.repo);
  git(["worktree", "add", join(s.repo, ".wao-worktrees", "run_fo"), "-b", "wao/run_fo"], other.repo);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_fo");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "foreign_worktree");
});

test("分类：转录损坏 → undeterminable，且优先于回收类（已 accepted 也不回收）", async () => {
  const s = await scenario();
  const wt = s.wt("run_corr");
  const p = s.seed("run_corr", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_corr", baseCommit: s.mainCommit, decision: "accepted",
  }));
  writeFileSync(p, "{ this is not jsonl\n", "utf8");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_corr");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "transcript_unreadable");
  assert.equal(item.action, "keep");
  assert.equal(itemsOf(plan, "run_corr").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类：twin 转录 → undeterminable/twin_transcripts", async () => {
  const s = await scenario();
  const wt = s.wt("run_tw");
  const events = decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_tw", baseCommit: s.mainCommit, decision: "accepted",
  });
  s.seed("run_tw", events);
  s.seed("run_tw", events, { bucket: "projx" });
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_tw");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "twin_transcripts");
});

test("分类：非终态 → running/non_terminal", async () => {
  const s = await scenario();
  const wt = s.wt("run_nt");
  s.seed("run_nt", [
    { type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt, worktreeBranch: "wao/run_nt" },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
  ]);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_nt");
  assert.equal(item.category, "running");
  assert.equal(item.reason, "non_terminal");
  assert.equal(item.action, "keep");
});

test("分类：最后一条绑定事件 15 分钟内 → running/recent_event", async () => {
  const s = await scenario();
  const wt = s.wt("run_rec");
  s.seed("run_rec", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_rec" })
    .map((e) => (e.type === "run.state_change" && e.to === "completed" ? null : e))
    .filter(Boolean)
    .concat([{ type: "run.state_change", from: "running", to: "completed", reason: "done", ts: new Date(fixedNow() - 30_000).toISOString() }]));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_rec");
  assert.equal(item.reason, "recent_event");
});

// ── 第 133 批：Lead 的记账事件不重置近期活动窗口（RECENT_ACTIVITY_IGNORED_EVENT_TYPES）──
// 已采纳运行的尾部是裁决 + 放树（或收集/谱系关闭）记账、之前的 worker/验证事
// 件早于窗口 → 不再因 recent_event 保留；重新打包被拒与验证结果照旧计入。

/** 记账事件用的"刚发生"时刻（与 fixedNow 同基准，落在 15 分钟窗口内）。 */
const FRESH_BOOKKEEPING_TS = () => new Date(fixedNow() - 30_000).toISOString();

test("分类（第 133 批）：尾部是 run.delivery_accepted + run.worktree_released（15 分钟内）→ 不因 recent_event 保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_bk_a");
  const fresh = FRESH_BOOKKEEPING_TS();
  s.seed("run_bk_a", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_bk_a", baseCommit: s.mainCommit, decision: "accepted",
  }).map((e) => (e.type === "run.delivery_accepted" ? { ...e, ts: fresh } : e))
    .concat([{ type: "run.worktree_released", ts: fresh }]));
  const { plan } = await s.plan();
  const tree = itemsOf(plan, "run_bk_a").find((i) => i.action === "remove_tree");
  assert.ok(tree, `裁决+放树记账不重置窗口，树应可回收: ${JSON.stringify(itemsOf(plan, "run_bk_a"))}`);
  assert.equal(tree.category, "reclaim");
});

test("分类（第 133 批）：尾部是 messages.collected 或 run.lineage_closed（15 分钟内）→ 同样不拦", async () => {
  const s = await scenario();
  const wtB = s.wt("run_bk_b");
  s.seed("run_bk_b", decidedRunEvents({
    repo: s.repo, wt: wtB, branch: "wao/run_bk_b", baseCommit: s.mainCommit, decision: "accepted",
  }).concat([{ type: "messages.collected", ts: FRESH_BOOKKEEPING_TS() }]));
  const wtC = s.wt("run_bk_c");
  s.seed("run_bk_c", decidedRunEvents({
    repo: s.repo, wt: wtC, branch: "wao/run_bk_c", baseCommit: s.mainCommit, decision: "accepted",
  }).concat([{ type: "run.lineage_closed", rootRunId: "run_bk_c", ts: FRESH_BOOKKEEPING_TS() }]));
  const { plan } = await s.plan();
  for (const runId of ["run_bk_b", "run_bk_c"]) {
    const tree = itemsOf(plan, runId).find((i) => i.action === "remove_tree");
    assert.ok(tree, `${runId} 的收集/谱系关闭记账不重置窗口，树应可回收: ${JSON.stringify(itemsOf(plan, runId))}`);
    assert.equal(tree.category, "reclaim");
  }
});

test("分类（第 133 批）：闭集其余记账成员（会话清理良性结果 / 树已不在 / 验收录档）落在尾部 → 同样不拦", async () => {
  const s = await scenario();
  const tails = [
    ["run_bk_s", [{ type: "run.upstream_session_already_gone", backendSessionId: "sess" }]],
    ["run_bk_g", [{ type: "run.worktree_already_gone" }]],
    ["run_bk_ar", [{ type: "acceptance.recorded", decision: "accepted", reason: "r" }]],
  ];
  for (const [runId, tail] of tails) {
    const wt = s.wt(runId);
    s.seed(runId, decidedRunEvents({
      repo: s.repo, wt, branch: `wao/${runId}`, baseCommit: s.mainCommit, decision: "accepted",
    }).concat(tail.map((e) => ({ ...e, ts: FRESH_BOOKKEEPING_TS() }))));
  }
  const { plan } = await s.plan();
  for (const [runId] of tails) {
    const tree = itemsOf(plan, runId).find((i) => i.action === "remove_tree");
    assert.ok(tree, `${runId} 的记账尾部不重置窗口，树应可回收: ${JSON.stringify(itemsOf(plan, runId))}`);
    assert.equal(tree.category, "reclaim");
  }
});

test("分类（第 133 批）反例：尾部是 run.delivery_repackage_rejected（15 分钟内）→ 仍按 recent_event 保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_bk_r");
  s.seed("run_bk_r", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_bk_r", baseCommit: s.mainCommit, decision: "accepted",
  }).concat([{ type: "run.delivery_repackage_rejected", rejectionReason: "disallowed_path", ts: FRESH_BOOKKEEPING_TS() }]));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_bk_r");
  assert.equal(item.reason, "recent_event", "重新打包被拒表示 Lead 正在补救，照旧计入窗口");
});

test("分类（第 133 批）反例：15 分钟内有验证结果事件（run.delivery_verification_passed）→ 仍按 recent_event 保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_bk_v");
  s.seed("run_bk_v", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_bk_v" })
    .concat([{ type: "run.delivery_verification_passed", ts: FRESH_BOOKKEEPING_TS() }]));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_bk_v");
  assert.equal(item.reason, "recent_event", "验证结果事件照旧计入窗口");
});

// ── sol 会审 1：交付未收口的运行一律保留（不靠事件时间碰运气）──

test("分类（sol 会审 1）：前台形状——终态、无心跳、尾部 run.delivery_rejected（15 分钟内）但验证仍 pending → running/delivery_unsettled", async () => {
  const s = await scenario();
  const wt = s.wt("run_fg1");
  const created = verifiedDeliveryRef("run_fg1", { baseCommit: s.mainCommit, verificationStatus: "pending" });
  const rejected = verifiedDeliveryRef("run_fg1", { baseCommit: s.mainCommit, acceptance: "rejected", verificationStatus: "pending" });
  s.seed("run_fg1", [
    { type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt, worktreeBranch: "wao/run_fg1", delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit } },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
    { type: "run.delivery_created", delivery: created },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    { type: "run.delivery_rejected", delivery: rejected, deliveryCommit: created.deliveryCommit, reason: "reject", ts: FRESH_BOOKKEEPING_TS() },
  ]);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_fg1");
  assert.equal(item.category, "running");
  assert.equal(item.reason, "delivery_unsettled", "拒收事件已被豁免、终态心跳都放行——收口门是唯一拦下的关");
  assert.equal(item.detail, "verification_pending");
  assert.equal(itemsOf(plan, "run_fg1").filter((i) => i.action === "remove_tree" || i.action === "delete_branch").length, 0,
    "计划不得出任何删除项");
});

test("分类（sol 会审 1）：补验证链 pending（requested 无结果，事件早于窗口）→ 同样 delivery_unsettled", async () => {
  const s = await scenario();
  const wt = s.wt("run_rv1");
  const created = verifiedDeliveryRef("run_rv1", { baseCommit: s.mainCommit });
  s.seed("run_rv1", [
    ...decidedRunEvents({ repo: s.repo, wt, branch: "wao/run_rv1", baseCommit: s.mainCommit, decision: "accepted" }),
    { type: "run.delivery_reverification_requested", delivery: created, deliveryCommit: created.deliveryCommit, reason: "tooling_invalid" },
  ]);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_rv1");
  assert.equal(item.reason, "delivery_unsettled");
  assert.equal(item.detail, "reverify_pending");
  assert.equal(itemsOf(plan, "run_rv1").filter((i) => i.action === "remove_tree" || i.action === "delete_branch").length, 0);
});

test("分类（sol 会审 2）：runs verify-commit 记账对——outcome 落在尾部不重置窗口，started 照旧计入", async () => {
  const s = await scenario();
  const wtO = s.wt("run_lco");
  s.seed("run_lco", decidedRunEvents({ repo: s.repo, wt: wtO, branch: "wao/run_lco", baseCommit: s.mainCommit, decision: "accepted" })
    .concat([{ type: "run.lead_commit_check_outcome", checkId: "c1", commit: "a".repeat(40), status: "passed", results: [], cleanup: "ok", ts: FRESH_BOOKKEEPING_TS() }]));
  const wtS = s.wt("run_lcs");
  s.seed("run_lcs", decidedRunEvents({ repo: s.repo, wt: wtS, branch: "wao/run_lcs", baseCommit: s.mainCommit, decision: "accepted" })
    .concat([{ type: "run.lead_commit_check_started", checkId: "c2", commit: "b".repeat(40), commands: ["npm test"], ts: FRESH_BOOKKEEPING_TS() }]));
  const { plan } = await s.plan();
  assert.ok(itemsOf(plan, "run_lco").some((i) => i.action === "remove_tree"),
    "核验结束的 outcome 是 Lead 记账，不重置窗口");
  assert.equal(oneItem(plan, "run_lcs").reason, "recent_event",
    "started 启动真实核验命令，照旧计入窗口");
});

test("分类：新鲜 owner 心跳 → running/fresh_owner_heartbeat", async () => {
  const s = await scenario();
  const wt = s.wt("run_hb");
  s.seed("run_hb", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_hb" }));
  writeFileSync(join(s.runDir, ".owner-run_hb"), JSON.stringify({ heartbeatAt: fixedNow() - 1000 }), "utf8");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_hb");
  assert.equal(item.reason, "fresh_owner_heartbeat");
});

test("分类：线系成员非终态 → reuse_open/lineage_member_active（共享树）", async () => {
  const s = await scenario();
  const wt = s.wt("run_root1");
  s.seed("run_root1", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_root1" }));
  s.seed("run_mem1", memberRunEvents({ repo: s.repo, wt, branch: "wao/run_root1", rootRunId: "run_root1", terminal: false }));
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_root1").reason, "lineage_member_active");
  assert.equal(itemsOf(plan, "run_root1").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类：槽目录新鲜认领 → reuse_open/slot_claim_fresh", async () => {
  const s = await scenario();
  const wt = s.wt("run_root2");
  s.seed("run_root2", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_root2" }));
  s.seed("run_mem2", memberRunEvents({ repo: s.repo, wt, branch: "wao/run_root2", rootRunId: "run_root2" }));
  const slotDir = join(s.runDir, ".lineage-reuse");
  mkdirSync(slotDir, { recursive: true });
  writeFileSync(join(slotDir, "k.json"), JSON.stringify({ runId: "run_mem2", updatedAt: fixedNow() - 1000 }), "utf8");
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_root2").reason, "slot_claim_fresh");
});

test("分类：线系未闭未收 → reuse_open/lineage_not_closed", async () => {
  const s = await scenario();
  const wt = s.wt("run_root3");
  s.seed("run_root3", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_root3" }));
  s.seed("run_mem3", memberRunEvents({ repo: s.repo, wt, branch: "wao/run_root3", rootRunId: "run_root3" }));
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_root3").category, "reuse_open");
  assert.equal(oneItem(plan, "run_root3").reason, "lineage_not_closed");
});

test("分类：已打包未裁决 → pending_lead/delivery_packaged_undecided", async () => {
  const s = await scenario();
  const wt = s.wt("run_pk");
  s.seed("run_pk", [
    { type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt, worktreeBranch: "wao/run_pk", delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit } },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
    { type: "run.delivery_created" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
  ]);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_pk");
  assert.equal(item.category, "pending_lead");
  assert.equal(item.reason, "delivery_packaged_undecided");
});

test("分类（第 120 批）：已打包未裁决但有被采纳的后代（派生被取代）→ 树干净即可回收，条目写明 supersededByRunId", async () => {
  const s = await scenario();
  const wt = s.wt("run_sp_a");
  s.seed("run_sp_a", lineageRootRunEvents({
    runId: "run_sp_a", repo: s.repo, wt, branch: "wao/run_sp_a", baseCommit: s.mainCommit,
  }));
  // 续修子运行与父共享 retained worktree（生产形状），已合法采纳 → 父被取代。
  s.seed("run_sp_b", lineageChildRunEvents({
    runId: "run_sp_b", parentRunId: "run_sp_a", rootRunId: "run_sp_a",
    repo: s.repo, wt, branch: "wao/run_sp_a", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const tree = itemsOf(plan, "run_sp_a").find((i) => i.action === "remove_tree");
  assert.ok(tree, `被取代的祖先应可回收: ${JSON.stringify(itemsOf(plan, "run_sp_a"))}`);
  assert.equal(tree.category, "reclaim");
  assert.equal(tree.supersededByRunId, "run_sp_b", "计划条目写明那个被采纳的后代");
  assert.equal(itemsOf(plan, "run_sp_a").filter((i) => i.reason === "delivery_packaged_undecided").length, 0,
    "被取代只撤掉 delivery_packaged_undecided 这一个阻塞");
});

test("分类（第 120 批）：被取代但树脏 → 仍按 undecided_dirty_tree 保留（只撤一个阻塞）", async () => {
  const s = await scenario();
  const wt = s.wt("run_sp_c");
  writeFileSync(join(wt, "uncommitted.txt"), "dirty\n", "utf8");
  s.seed("run_sp_c", lineageRootRunEvents({
    runId: "run_sp_c", repo: s.repo, wt, branch: "wao/run_sp_c", baseCommit: s.mainCommit,
  }));
  s.seed("run_sp_d", lineageChildRunEvents({
    runId: "run_sp_d", parentRunId: "run_sp_c", rootRunId: "run_sp_c",
    repo: s.repo, wt, branch: "wao/run_sp_c", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_sp_c");
  assert.equal(item.category, "pending_lead");
  assert.equal(item.reason, "undecided_dirty_tree", "树脏的字节后代不一定有 → 仍保留");
  assert.equal(item.supersededByRunId, "run_sp_d");
  assert.equal(itemsOf(plan, "run_sp_c").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批）：共享树里另一成员待裁决 → 整棵树保留（被取代的祖先也不回收）", async () => {
  const s = await scenario();
  const wt = s.wt("run_sp_e");
  s.seed("run_sp_e", lineageRootRunEvents({
    runId: "run_sp_e", repo: s.repo, wt, branch: "wao/run_sp_e", baseCommit: s.mainCommit,
  }));
  s.seed("run_sp_f", lineageChildRunEvents({
    runId: "run_sp_f", parentRunId: "run_sp_e", rootRunId: "run_sp_e",
    repo: s.repo, wt, branch: "wao/run_sp_e", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 同树成员（无续修父边、已打包未裁决、没有已采纳后代）→ 仍待裁决。
  s.seed("run_sp_m", [
    ...memberRunEvents({ repo: s.repo, wt, branch: "wao/run_sp_e", rootRunId: "run_sp_e" }),
    ...packagedDeliveryEvents("run_sp_m", { baseCommit: s.mainCommit }),
  ]);
  const { plan } = await s.plan();
  const member = oneItem(plan, "run_sp_m");
  assert.equal(member.reason, "delivery_packaged_undecided", "成员自己仍待裁决");
  const root = oneItem(plan, "run_sp_e");
  assert.equal(root.category, "tree_shared");
  assert.equal(root.reason, "shared_tree_kept");
  assert.equal(itemsOf(plan, "run_sp_e").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批续修 G1）：只靠路径声明的共享成员带打包未裁决事实 → 整树按 delivery_packaged_undecided 保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_gp_a");
  s.seed("run_gp_a", lineageRootRunEvents({
    runId: "run_gp_a", repo: s.repo, wt, branch: "wao/run_gp_a", baseCommit: s.mainCommit,
  }));
  s.seed("run_gp_b", lineageChildRunEvents({
    runId: "run_gp_b", parentRunId: "run_gp_a", rootRunId: "run_gp_a",
    repo: s.repo, baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 只靠 run.started.worktreePath 声明这棵树：没有自有树/分支、不在属主谱系内，
  // 因此不会被逐 runId 分类，但它是整棵树的成员（有打包、未裁决）。
  s.seed("run_gp_m", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt, worktreeBranch: null,
      delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit },
    },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    { type: "run.delivery_created", delivery: verifiedDeliveryRef("run_gp_m", { baseCommit: s.mainCommit }) },
    { type: "run.delivery_verification_passed", delivery: verifiedDeliveryRef("run_gp_m", { baseCommit: s.mainCommit }) },
  ]);
  const { plan } = await s.plan();
  const root = oneItem(plan, "run_gp_a");
  assert.equal(root.category, "pending_lead", "整树保留");
  assert.equal(root.reason, "delivery_packaged_undecided");
  assert.equal(root.detail, "tree member run_gp_m");
  assert.equal(itemsOf(plan, "run_gp_a").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批续修 G3）：缺交付载荷的采纳事件不算合法裁决 → 整树保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_gd_a");
  s.seed("run_gd_a", [
    ...lineageRootRunEvents({ runId: "run_gd_a", repo: s.repo, wt, branch: "wao/run_gd_a", baseCommit: s.mainCommit }),
    // 裸采纳事件（没有任何交付载荷）：validateDeliveryFacts 判 malformed，不算裁决。
    { type: "run.delivery_accepted" },
  ]);
  s.seed("run_gd_b", lineageChildRunEvents({
    runId: "run_gd_b", parentRunId: "run_gd_a", rootRunId: "run_gd_a",
    repo: s.repo, baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_gd_a");
  assert.equal(item.category, "pending_lead", "非法采纳不算裁决");
  assert.equal(item.reason, "delivery_packaged_undecided");
  assert.equal(itemsOf(plan, "run_gd_a").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批续修 A1）：祖先自身验证未收口——不推导，仍按 delivery_packaged_undecided 保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_sp_vp");
  s.seed("run_sp_vp", [
    { type: "run.session_reuse", mode: "run_lineage", turn: "first", rootRunId: "run_sp_vp" },
    { type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt, worktreeBranch: "wao/run_sp_vp", delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit } },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    // 只有打包、验证仍 pending → 未收口。
    {
      type: "run.delivery_created",
      delivery: verifiedDeliveryRef("run_sp_vp", { baseCommit: s.mainCommit, verificationStatus: "pending" }),
    },
  ]);
  s.seed("run_sp_vq", lineageChildRunEvents({
    runId: "run_sp_vq", parentRunId: "run_sp_vp", rootRunId: "run_sp_vp",
    repo: s.repo, baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_sp_vp");
  assert.equal(item.category, "pending_lead", "验证未收口的祖先仍被回收门挡住");
  assert.equal(item.reason, "delivery_packaged_undecided");
  assert.equal(item.supersededByRunId, undefined, "未收口 → 不出派生字段");
  assert.equal(itemsOf(plan, "run_sp_vp").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批续修 C1）：计划树条目写明 supersededMembers（apply 只重证这些成员）", async () => {
  const s = await scenario();
  const wt = s.wt("run_sp_sm");
  s.seed("run_sp_sm", lineageRootRunEvents({
    runId: "run_sp_sm", repo: s.repo, wt, branch: "wao/run_sp_sm", baseCommit: s.mainCommit,
  }));
  s.seed("run_sp_sn", lineageChildRunEvents({
    runId: "run_sp_sn", parentRunId: "run_sp_sm", rootRunId: "run_sp_sm",
    repo: s.repo, wt, branch: "wao/run_sp_sm", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const tree = itemsOf(plan, "run_sp_sm").find((i) => i.action === "remove_tree");
  assert.ok(tree, "夹具前提：树可回收");
  assert.deepEqual(tree.supersededMembers, ["run_sp_sm"], "依赖派生放行的成员名单进计划");
  assert.equal(tree.supersededByRunId, "run_sp_sn");
});

test("分类（第 120 批续修第 6 轮 P1）：桶 statSync 持续 EACCES → 计划不出任何删除项", async () => {
  const s = await scenario();
  const wt = s.wt("run_n1_a");
  s.seed("run_n1_a", lineageRootRunEvents({
    runId: "run_n1_a", repo: s.repo, wt, branch: "wao/run_n1_a", baseCommit: s.mainCommit,
  }));
  s.seed("run_n1_accept", lineageChildRunEvents({
    runId: "run_n1_accept", parentRunId: "run_n1_a", rootRunId: "run_n1_a",
    repo: s.repo, baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 同根旁支 X↔Y 放在项目桶里：枚举完整时成环 → 不推导；桶读不出时清单漏掉环。
  const member = (runId, parentRunId) => [
    { type: "run.background_submitted", runId, continuation: true, parentRunId, rootRunId: "run_n1_a" },
    { type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId: "run_n1_a" },
    ...packagedDeliveryEvents(runId, { baseCommit: s.mainCommit }),
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
  ];
  s.seed("run_n1_x", member("run_n1_x", "run_n1_y"), { bucket: "proj-a" });
  s.seed("run_n1_y", member("run_n1_y", "run_n1_x"), { bucket: "proj-a" });
  // sol 的两个扩展形状：只有分支还在跑的运行；漏掉已打包未裁决的共享成员。
  git(["branch", "wao/run_n1_active"], s.repo);
  s.seed("run_n1_active", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: null,
      worktreeBranch: "wao/run_n1_active",
    },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
  ]);
  const tree = s.wt("run_n1_tree");
  s.seed("run_n1_tree", lineageRootRunEvents({
    runId: "run_n1_tree", repo: s.repo, wt: tree, branch: "wao/run_n1_tree",
    baseCommit: s.mainCommit, decision: "accepted",
  }));
  s.seed("run_n1_shared", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: tree, worktreeBranch: null,
      delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit },
    },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    ...packagedDeliveryEvents("run_n1_shared", { baseCommit: s.mainCommit }),
  ]);
  // 健康对照里真的可删的已裁决分支：注入后必须一起消失（证明规则不是空转）。
  git(["branch", "wao/run_n1_del"], s.repo);
  s.seed("run_n1_del", decidedRunEvents({
    repo: s.repo, baseCommit: s.mainCommit, branch: "wao/run_n1_del", decision: "accepted",
  }));
  const normalize = (plan) => plan.items
    .map((i) => ({ runId: i.runId, action: i.action, reason: i.reason ?? null }))
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  const healthy = await s.plan();
  assert.equal(itemsOf(healthy.plan, "run_n1_a").filter((i) => i.action === "delete_branch").length, 0,
    "夹具前提：完整枚举下成环，不出 delete_branch");
  assert.equal(oneItem(healthy.plan, "run_n1_active").reason, "non_terminal", "夹具前提：在跑");
  assert.ok(itemsOf(healthy.plan, "run_n1_del").some((i) => i.action === "delete_branch"),
    "夹具前提：健康计划里有真的删除项");
  assert.equal(oneItem(healthy.plan, "run_n1_tree").reason, "delivery_packaged_undecided",
    "夹具前提：共享成员让整树保留");
  const healthySnapshot = normalize(healthy.plan);
  // 桶 statSync 持续 EACCES：严格枚举抛错 → 退回非严格清单（同样漏掉该桶）+
  // 记枚举不完整。
  const bucketDir = join(s.runDir, "projects", readdirSync(join(s.runDir, "projects"))[0]);
  const fsCjs = require("node:fs");
  const realStat = fsCjs.statSync;
  let injected = 0;
  fsCjs.statSync = (p, ...rest) => {
    if (resolve(String(p)) === resolve(bucketDir)) {
      injected += 1;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return realStat(p, ...rest);
  };
  syncBuiltinESMExports();
  let injectedPlan;
  try {
    injectedPlan = await s.plan();
  } finally {
    fsCjs.statSync = realStat;
    syncBuiltinESMExports();
  }
  assert.ok(injected > 0, "注入生效");
  // P1：枚举不完整时整份计划不出任何删除项；所有条目保留、理由 undeterminable。
  const deleting = injectedPlan.plan.items.filter((i) => i.action !== "keep");
  assert.deepEqual(deleting, [], "枚举不完整时计划没有任何删除项");
  for (const item of injectedPlan.plan.items) {
    assert.equal(item.reason, "undeterminable", `${item.runId} 的保留理由`);
    assert.equal(item.detail, "transcript_enumeration_incomplete", `${item.runId} 的 detail`);
  }
  assert.equal(injectedPlan.plan.counts.byCategory.reclaim, 0, "计数里没有回收项");
  assert.equal(injectedPlan.plan.items.length, injectedPlan.plan.counts.byCategory.undeterminable,
    "所有主体都归无法判定，且照常列出条目");
  // 恢复访问后重新出计划：与健康对照一致。
  const restored = await s.plan();
  assert.deepEqual(normalize(restored.plan), healthySnapshot, "恢复后计划与健康对照一致");
});

test("分类（第 120 批续修第 4 轮 L3）：成员门保留整组共享成员——续修子一并保留、外层仍 has_kept_descendant", async () => {
  const s = await scenario();
  const outer = s.wt("run_l3_out");
  const inner = join(outer, ".wao-worktrees", "run_l3_in");
  git(["worktree", "add", inner, "-b", "wao/run_l3_in"], s.repo);
  git(["branch", "wao/run_l3_c"], s.repo);
  s.seed("run_l3_out", decidedRunEvents({
    repo: s.repo, wt: outer, branch: "wao/run_l3_out", baseCommit: s.mainCommit, decision: "accepted",
  }));
  s.seed("run_l3_in", lineageRootRunEvents({
    runId: "run_l3_in", repo: s.repo, wt: inner, branch: "wao/run_l3_in", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 已采纳、共享内层树的续修子：自己有独立分支（旧行为会出 delete_branch）。
  s.seed("run_l3_c", lineageChildRunEvents({
    runId: "run_l3_c", parentRunId: "run_l3_in", rootRunId: "run_l3_in",
    repo: s.repo, wt: inner, branch: "wao/run_l3_c", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 阻断内层树的只靠路径声明成员。
  s.seed("run_l3_m", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: inner, worktreeBranch: null,
      delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit },
    },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    { type: "run.delivery_created", delivery: verifiedDeliveryRef("run_l3_m", { baseCommit: s.mainCommit }) },
    { type: "run.delivery_verification_passed", delivery: verifiedDeliveryRef("run_l3_m", { baseCommit: s.mainCommit }) },
  ]);
  const { plan } = await s.plan();
  for (const id of ["run_l3_in", "run_l3_c"]) {
    const item = oneItem(plan, id);
    assert.equal(item.category, "pending_lead", `${id} 整组保留`);
    assert.equal(item.reason, "delivery_packaged_undecided");
    assert.equal(item.detail, "tree member run_l3_m");
    assert.equal(itemsOf(plan, id).filter((i) => i.action === "remove_tree").length, 0);
    assert.equal(itemsOf(plan, id).filter((i) => i.action === "delete_branch").length, 0,
      `${id} 不该出 delete_branch`);
  }
  const outerItem = oneItem(plan, "run_l3_out");
  assert.equal(outerItem.category, "tree_protection");
  assert.equal(outerItem.reason, "has_kept_descendant");
  assert.equal(itemsOf(plan, "run_l3_out").filter((i) => i.action === "remove_tree").length, 0);
  assert.equal(plan.counts.byCategory.reclaim, 0, "计划里没有任何回收项");
  // 计划本身不删分支——分支仍在。
  assert.match(git(["rev-parse", "--verify", "refs/heads/wao/run_l3_c"], s.repo), /^[0-9a-f]{40}$/);
});

test("分类（第 120 批续修第 3 轮 K4）：裸拒收按事件类型算已裁决（拒收兼容例外），进回收", async () => {
  const s = await scenario();
  const wt = s.wt("run_bare_r");
  s.seed("run_bare_r", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt,
      worktreeBranch: "wao/run_bare_r", delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit },
    },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    // 裸拒收：没有任何交付载荷。拒收沿用 b120 之前的事件类型口径（兼容例外），
    // 与"采纳必须过 validateDeliveryFacts"分开。
    { type: "run.delivery_rejected" },
  ]);
  const { plan } = await s.plan();
  const tree = plan.items.find((i) => i.action === "remove_tree" && i.runId === "run_bare_r");
  assert.ok(tree, "裸拒收照类型算已裁决 → 可回收");
  assert.equal(tree.facts.lastDecision, "rejected", "审批事实如实写 rejected");
});

test("分类（第 120 批续修第 3 轮 J3）：谱系根转录为空（属主是续修子）→ undeterminable/transcript_empty_now", async () => {
  const s = await scenario();
  const wt = s.wt("run_je_o");
  // 属主是续修子 O；谱系根 R 的转录被截空。
  s.seed("run_je_r", []);
  s.seed("run_je_o", lineageChildRunEvents({
    runId: "run_je_o", parentRunId: "run_je_r", rootRunId: "run_je_r",
    repo: s.repo, wt, branch: "wao/run_je_o", baseCommit: s.mainCommit,
  }));
  s.seed("run_je_d", lineageChildRunEvents({
    runId: "run_je_d", parentRunId: "run_je_o", rootRunId: "run_je_r",
    repo: s.repo, baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_je_o");
  assert.equal(item.category, "undeterminable", "空转录如实归无法判定");
  assert.equal(item.reason, "transcript_empty_now");
  assert.equal(item.detail, "run_je_r", "点名空转录的谱系成员");
  assert.equal(itemsOf(plan, "run_je_o").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批续修第 3 轮 K1）：内容不同、最后状态相同的孪生成员带打包事实 → 整树保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_kt_a");
  s.seed("run_kt_a", lineageRootRunEvents({
    runId: "run_kt_a", repo: s.repo, wt, branch: "wao/run_kt_a", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 只靠路径声明共享树、无独立分支的成员 M：两份副本内容不同（副本多一条无害
  // 事件），最后状态与声明路径相同，均带打包事实、未裁决。
  const memberEvents = [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: wt, worktreeBranch: null,
      delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit },
    },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    { type: "run.delivery_created", delivery: verifiedDeliveryRef("run_kt_m", { baseCommit: s.mainCommit }) },
    { type: "run.delivery_verification_passed", delivery: verifiedDeliveryRef("run_kt_m", { baseCommit: s.mainCommit }) },
  ];
  s.seed("run_kt_m", memberEvents);
  s.seed("run_kt_m", [...memberEvents, { type: "run.lead_note", text: "harmless" }], { bucket: "conflict" });
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_kt_a");
  assert.equal(item.category, "pending_lead", "歧义成员不能既不当候选又被当成不存在");
  assert.equal(item.reason, "delivery_packaged_undecided");
  assert.equal(item.detail, "tree member run_kt_m");
  assert.equal(itemsOf(plan, "run_kt_a").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批续修第 3 轮 K2）：被成员门保留的内层树 → 外层树在计划里就 has_kept_descendant", async () => {
  const s = await scenario();
  const outer = s.wt("run_kn_out");
  const inner = join(outer, ".wao-worktrees", "run_kn_in");
  git(["worktree", "add", inner, "-b", "wao/run_kn_in"], s.repo);
  s.seed("run_kn_out", decidedRunEvents({
    repo: s.repo, wt: outer, branch: "wao/run_kn_out", baseCommit: s.mainCommit, decision: "accepted",
  }));
  s.seed("run_kn_in", lineageRootRunEvents({
    runId: "run_kn_in", repo: s.repo, wt: inner, branch: "wao/run_kn_in", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 内层树的只靠路径声明成员：带打包事实、未裁决 → 内层树被成员门保留。
  s.seed("run_kn_m", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: inner, worktreeBranch: null,
      delivery: { mode: "git_commit_v1", baseCommit: s.mainCommit },
    },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    { type: "run.delivery_created", delivery: verifiedDeliveryRef("run_kn_m", { baseCommit: s.mainCommit }) },
    { type: "run.delivery_verification_passed", delivery: verifiedDeliveryRef("run_kn_m", { baseCommit: s.mainCommit }) },
  ]);
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_kn_in").reason, "delivery_packaged_undecided");
  const outerItem = oneItem(plan, "run_kn_out");
  assert.equal(outerItem.category, "tree_protection");
  assert.equal(outerItem.reason, "has_kept_descendant", "外层在计划里就保留，不写出等执行才拦下的 remove_tree");
  assert.equal(itemsOf(plan, "run_kn_out").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类（第 120 批）：末代被拒收——祖先不推导，仍按 delivery_packaged_undecided 保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_sp_g");
  s.seed("run_sp_g", lineageRootRunEvents({
    runId: "run_sp_g", repo: s.repo, wt, branch: "wao/run_sp_g", baseCommit: s.mainCommit,
  }));
  s.seed("run_sp_h", lineageChildRunEvents({
    runId: "run_sp_h", parentRunId: "run_sp_g", rootRunId: "run_sp_g",
    repo: s.repo, wt, branch: "wao/run_sp_g", baseCommit: s.mainCommit,
  }));
  // 末代拒收（不是采纳）——拒收不上传。
  s.seed("run_sp_i", [
    ...lineageChildRunEvents({
      runId: "run_sp_i", parentRunId: "run_sp_h", rootRunId: "run_sp_g",
      repo: s.repo, wt, branch: "wao/run_sp_g", baseCommit: s.mainCommit,
    }),
    {
      type: "run.delivery_rejected",
      delivery: verifiedDeliveryRef("run_sp_i", { baseCommit: s.mainCommit, acceptance: "rejected" }),
      deliveryCommit: verifiedDeliveryRef("run_sp_i", { baseCommit: s.mainCommit }).deliveryCommit,
      reason: "no",
    },
  ]);
  const { plan } = await s.plan();
  // 拒收不进 accepted 集合 → 不派生；线系又未显式关闭 → 既有 reuse_open 门先保留
  //（反正不回收），祖先仍待裁决。
  assert.equal(oneItem(plan, "run_sp_g").category, "reuse_open");
  assert.equal(oneItem(plan, "run_sp_g").reason, "lineage_not_closed");
  assert.equal(oneItem(plan, "run_sp_h").reason, "lineage_not_closed");
  assert.equal(itemsOf(plan, "run_sp_g").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类：未裁决且树脏 → pending_lead/undecided_dirty_tree", async () => {
  const s = await scenario();
  const wt = s.wt("run_ud");
  writeFileSync(join(wt, "uncommitted.txt"), "dirty\n", "utf8");
  s.seed("run_ud", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_ud" }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_ud");
  assert.equal(item.category, "pending_lead");
  assert.equal(item.reason, "undecided_dirty_tree");
});

test("分界：未裁决脏树保留；线系已关后脏树回收并标注丢弃", async () => {
  const s = await scenario();
  const wtA = s.wt("run_line_a");
  writeFileSync(join(wtA, "uncommitted.txt"), "dirty\n", "utf8");
  s.seed("run_line_a", [
    ...cleanRunEvents({ repo: s.repo, wt: wtA, branch: "wao/run_line_a" }),
    { type: "run.lineage_closed", rootRunId: "run_line_a" },
  ]);
  const { plan } = await s.plan();
  const tree = itemsOf(plan, "run_line_a").find((i) => i.action === "remove_tree");
  assert.ok(tree, "线系已关的脏树应回收");
  assert.ok(tree.notes.includes("脏树：删除即丢弃未提交内容"));
});

test("分类：共享树有一个成员保留 → 整树保留 tree_shared/shared_tree_kept", async () => {
  const s = await scenario();
  const wt = s.wt("run_root4");
  writeFileSync(join(wt, "uncommitted.txt"), "dirty\n", "utf8");
  s.seed("run_root4", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_root4", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 成员未裁决且树脏（同一棵树）→ 成员 pending_lead，根 reclaim 候选被树共享挡下。
  s.seed("run_mem4", memberRunEvents({ repo: s.repo, wt, branch: "wao/run_root4", rootRunId: "run_root4" }));
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_mem4").reason, "undecided_dirty_tree");
  assert.equal(oneItem(plan, "run_root4").category, "tree_shared");
  assert.equal(oneItem(plan, "run_root4").reason, "shared_tree_kept");
  assert.equal(itemsOf(plan, "run_root4").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类：分支 tip 短 SHA 被引用 → include_required/referenced_short_sha", async () => {
  const s = await scenario();
  const wt = s.wt("run_ref");
  const sha = commitIn(wt, "feature.txt", "x\n");
  s.seed("run_ref", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_ref", baseCommit: s.mainCommit, decision: "accepted",
  }));
  writeFileSync(join(s.repo, "docs", "decision-proof.md"), `钉住 ${sha.slice(0, 7)} 不变。\n`, "utf8");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_ref");
  assert.equal(item.category, "include_required");
  assert.equal(item.reason, "referenced_short_sha");
});

test("分类：只有分支没有树、三处无转录且未并入 → include_required/transcript_missing_unmerged；--include 点名豁免", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  // 孤立提交：先借一棵临时树造提交，再把树与临时分支清掉，只留 wao/run_nom。
  const tmpWt = s.wt("run_nom_work");
  const orphan = commitIn(tmpWt, "orphan.txt", "x\n");
  git(["worktree", "remove", "--force", tmpWt], s.repo);
  git(["branch", "-D", "wao/run_nom_work"], s.repo);
  git(["branch", "wao/run_nom", orphan], s.repo);
  // 无转录（run_nom 无树无转录）。
  const plain = await s.plan();
  assert.equal(oneItem(plain.plan, "run_nom").reason, "transcript_missing_unmerged");
  assert.equal(oneItem(plain.plan, "run_nom").action, "keep");

  const named = await s.plan({ includeRunIds: ["run_nom"] });
  const branch = itemsOf(named.plan, "run_nom").find((i) => i.action === "delete_branch");
  assert.ok(branch, "点名后应回收分支");
  assert.deepEqual(branch.notes, ["--include 点名"]);
});

test("分类：有树但三处无转录 → undeterminable/transcript_missing（刚开跑形态不落回收类；--include 不豁免）", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  // 刚开跑、树还干净、tip==main 的形态：转录缺失曾被当成可回收，拆掉在跑
  // worker 的工作目录——现在一律归无法判定并保留。
  const wt = s.wt("run_fresh");
  const plain = await s.plan();
  const item = oneItem(plain.plan, "run_fresh");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "transcript_missing");
  assert.equal(item.action, "keep");
  assert.equal(itemsOf(plain.plan, "run_fresh").filter((i) => i.action === "remove_tree").length, 0);
  // --include 点名豁免的是第 6 类；缺转录的事实缺口点不出事实来。
  const named = await s.plan({ includeRunIds: ["run_fresh"] });
  assert.equal(oneItem(named.plan, "run_fresh").reason, "transcript_missing");
  assert.equal(itemsOf(named.plan, "run_fresh").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类：detached HEAD + 新提交（计划前切）→ tree_protection/head_drift", async () => {
  const s = await scenario();
  const wt = s.wt("run_hd");
  git(["checkout", "--detach", "HEAD"], wt);
  commitIn(wt, "drift.txt", "x\n");
  s.seed("run_hd", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_hd", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_hd");
  assert.equal(item.category, "tree_protection");
  assert.equal(item.reason, "head_drift");
});

// TD-375：头指针漂移两处同一判定。同一棵真实的树，reclaim 计划的第 7 门与
// `runs lineage-close` 的释放门必须给出同一结论——旧口径里 lineage-close 比树 HEAD 与
// 交付提交（这里的转录给的是假交付提交，HEAD 永远对不上），reclaim 比树 HEAD 与分支
// tip，同一棵树 lineage-close 判漂移留下、reclaim 却认为可回收。
// 每个形状写死 lineage-close 的结果：detached HEAD、在别的分支上，lineage-close 连"这是哪个
// 成员的分支"都认不出，在更前面的一道门就是 skipped_not_tip；只有"树在自己分支上、但读到的
// tip 与 HEAD 不一致"才走到漂移判定本身，是 skipped_head_drift。后者在真实仓里造不出静止
// 的形状（附着在分支上时 HEAD 就是分支引用），用 gitRev 缝在读完 HEAD 之后把分支推走，复现
// 两次读取之间 ref 被改动；reclaim 计划面没有对应的缝，这一形状只钉 lineage-close。
const DRIFT_SHAPES = [
  {
    name: "附着自己的分支、HEAD=tip、tip≠交付提交（分支在交付之后又被推进过）",
    drifted: false,
    lineageOutcome: "released",
    setup: (wt) => { commitIn(wt, "after-delivery.txt", "x\n"); },
  },
  {
    name: "附着自己的分支、HEAD=tip=基点（没有新提交）",
    drifted: false,
    lineageOutcome: "released",
    setup: () => {},
  },
  {
    name: "detached HEAD（在 tip 上）",
    drifted: true,
    lineageOutcome: "skipped_not_tip",
    setup: (wt) => { git(["checkout", "--detach", "HEAD"], wt); },
  },
  {
    name: "detached HEAD + 只在这里的新提交",
    drifted: true,
    lineageOutcome: "skipped_not_tip",
    setup: (wt) => {
      git(["checkout", "--detach", "HEAD"], wt);
      commitIn(wt, "only-here.txt", "x\n");
    },
  },
  {
    name: "在别的分支上",
    drifted: true,
    lineageOutcome: "skipped_not_tip",
    setup: (wt) => { git(["checkout", "-b", "scratch-branch"], wt); },
  },
  {
    name: "读完 HEAD 之后分支被推走（HEAD≠tip）",
    drifted: true,
    lineageOutcome: "skipped_head_drift",
    skipReclaimPlan: true, // 计划面没有缝，造不出这个形状
    setup: (wt) => { commitIn(wt, "moves-later.txt", "x\n"); },
    raceGitRev: (repo, branchRef, otherCommit) => {
      let headRead = false;
      return (path, args) => {
        const out = execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
        if (args[0] === "rev-parse" && args[1] === "HEAD") headRead = true;
        // 读完 HEAD 之后，分支 tip 那一次读取回的是被别的进程推走后的值。
        if (headRead && args[0] === "rev-parse" && args[1] === branchRef) return otherCommit;
        return out;
      };
    },
  },
];

for (const shape of DRIFT_SHAPES) {
  test(`TD-375 两处同判：${shape.name} → ${shape.drifted ? "两处都留树" : "两处都放"}`, async () => {
    const s = await scenario();
    const wt = s.wt("run_dsame");
    shape.setup(wt);
    s.seed("run_dsame", decidedRunEvents({
      repo: s.repo, wt, branch: "wao/run_dsame", baseCommit: s.mainCommit, decision: "accepted",
    }));
    const branchTip = git(["rev-parse", "refs/heads/wao/run_dsame"], s.repo);

    // reclaim 计划：第 7 门。
    if (!shape.skipReclaimPlan) {
      const { plan } = await s.plan();
      const tree = itemsOf(plan, "run_dsame").find((i) => i.action === "remove_tree");
      const kept = oneItem(plan, "run_dsame");
      if (shape.drifted) {
        assert.equal(tree, undefined, "漂移的树不进回收计划");
        assert.equal(kept.category, "tree_protection");
        assert.equal(kept.reason, "head_drift");
      } else {
        assert.ok(tree, `没漂移的树应进回收计划：${JSON.stringify(kept)}`);
        assert.equal(tree.category, "reclaim");
      }
    }

    // lineage-close：同一棵树，结果按形状写死。
    const closed = await closeRunLineage({
      runId: "run_dsame", runDir: s.runDir, reasonText: "TD-375 两处同判", apply: true,
      ...(shape.raceGitRev
        ? { gitRev: shape.raceGitRev(s.repo, "refs/heads/wao/run_dsame", s.mainCommit) }
        : {}),
    });
    assert.equal(closed.worktrees[0].outcome, shape.lineageOutcome, JSON.stringify(closed.worktrees));
    if (shape.drifted) assert.ok(existsSync(wt), "lineage-close 留树");
    else assert.ok(!existsSync(wt), "lineage-close 释放树");
    assert.equal(git(["rev-parse", "refs/heads/wao/run_dsame"], s.repo), branchTip, "两条路径都不动分支");
  });
}

test("分类：嵌套保护 → tree_protection/has_kept_descendant", async () => {
  const s = await scenario();
  const outer = s.wt("run_outer");
  const inner = join(outer, ".wao-worktrees", "run_inner");
  git(["worktree", "add", inner, "-b", "wao/run_inner"], s.repo);
  s.seed("run_outer", decidedRunEvents({
    repo: s.repo, wt: outer, branch: "wao/run_outer", baseCommit: s.mainCommit, decision: "accepted",
  }));
  s.seed("run_inner", [
    { type: "run.started", backend: "test", cwd: s.repo, worktreePath: inner, worktreeBranch: "wao/run_inner" },
    { type: "run.state_change", from: null, to: "running", reason: "spawned" },
  ]);
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_outer").reason, "has_kept_descendant");
  assert.equal(oneItem(plan, "run_inner").reason, "non_terminal");
});

test("回收：已裁决（accepted/rejected）→ remove_tree + delete_branch + 信息字段", async () => {
  const s = await scenario();
  const wtA = s.wt("run_ok_a");
  const wtR = s.wt("run_ok_r");
  s.seed("run_ok_a", decidedRunEvents({
    repo: s.repo, wt: wtA, branch: "wao/run_ok_a", baseCommit: s.mainCommit, decision: "accepted",
  }));
  s.seed("run_ok_r", decidedRunEvents({
    repo: s.repo, wt: wtR, branch: "wao/run_ok_r", baseCommit: s.mainCommit, decision: "rejected",
  }));
  const { plan, planSha256 } = await s.plan();
  for (const runId of ["run_ok_a", "run_ok_r"]) {
    const tree = itemsOf(plan, runId).find((i) => i.action === "remove_tree");
    const branch = itemsOf(plan, runId).find((i) => i.action === "delete_branch");
    assert.ok(tree && branch, `${runId} 应有 remove_tree + delete_branch`);
    assert.equal(tree.category, "reclaim");
    assert.ok(tree.fingerprint.head && tree.fingerprint.worktreeDiffSha256
      && tree.fingerprint.indexDiffSha256 && tree.fingerprint.untrackedIgnoredManifestSha256);
    assert.ok(branch.info && typeof branch.info.mergedIntoMain === "boolean"
      && typeof branch.info.cherryPlus === "number"
      && typeof branch.info.uniqueCommitsVsKept === "number");
  }
  assert.match(planSha256, /^[0-9a-f]{64}$/);
  assert.equal(plan.repo.mainBranch, "main");
  assert.ok(plan.generatedAt);
});

test("回收：未裁决但树完全干净 → reclaim", async () => {
  const s = await scenario();
  const wt = s.wt("run_clean");
  s.seed("run_clean", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_clean" }));
  const { plan } = await s.plan();
  assert.ok(itemsOf(plan, "run_clean").some((i) => i.action === "remove_tree"));
  assert.ok(itemsOf(plan, "run_clean").some((i) => i.action === "delete_branch"));
});

test("空壳：空目录 → rmdir_husk；非空目录 → keep（undecided_dirty_tree / husk_not_empty）", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const emptyHusk = join(s.repo, ".wao-worktrees", "run_husk_empty");
  mkdirSync(emptyHusk, { recursive: true });
  const nonEmpty = join(s.repo, ".wao-worktrees", "run_husk_full");
  mkdirSync(nonEmpty, { recursive: true });
  writeFileSync(join(nonEmpty, "leftover.txt"), "x\n", "utf8");
  // 无转录的空壳现在归 undeterminable/transcript_missing；有种子的按原语义判。
  s.seed("run_husk_empty", cleanRunEvents({ repo: s.repo, wt: emptyHusk, branch: null }));
  s.seed("run_husk_full", cleanRunEvents({ repo: s.repo, wt: nonEmpty, branch: null }));
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_husk_empty").action, "rmdir_husk");
  assert.equal(oneItem(plan, "run_husk_full").reason, "undecided_dirty_tree");

  // 已裁决 run 的非空空壳 → 不满足第 8 类空判据 → keep/tree_protection+husk_not_empty
  //（不再记成 reclaim 类，计数不虚高）。
  const decidedFull = join(s.repo, ".wao-worktrees", "run_husk_dec");
  mkdirSync(decidedFull, { recursive: true });
  writeFileSync(join(decidedFull, "leftover.txt"), "x\n", "utf8");
  s.seed("run_husk_dec", decidedRunEvents({
    repo: s.repo, wt: decidedFull, branch: null, baseCommit: s.mainCommit, decision: "rejected",
  }));
  git(["branch", "wao/run_husk_dec"], s.repo); // 分支存在但树不登记（空壳）
  const plan2 = await planWorktreeReclaim({ repoCwd: s.repo, runDir: s.runDir, now: fixedNow });
  const huskItem = plan2.plan.items.find((i) => i.runId === "run_husk_dec" && i.action === "keep");
  assert.ok(huskItem, "已裁决 run 的非空空壳应保留");
  assert.equal(huskItem.reason, "husk_not_empty");
  assert.equal(huskItem.category, "tree_protection", "非空空壳的保留不再计入 reclaim");
  assert.equal(plan2.plan.counts.byCategory.reclaim, 1, "reclaim 计数只含真正的回收项（空壳 rmdir）");
});

test("归档转录参与分类：只存在于 runs-archive/ 的 accepted run → reclaim", async () => {
  const s = await scenario();
  const wt = s.wt("run_arch");
  s.seed("run_arch", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_arch", baseCommit: s.mainCommit, decision: "accepted",
  }), { archiveMonth: "2026-09" });
  const { plan } = await s.plan();
  assert.ok(itemsOf(plan, "run_arch").some((i) => i.action === "remove_tree"), "归档转录应被读到并判为已裁决");
});

test("归档转录参与成员枚举：归档成员非终态 → 根 reuse_open", async () => {
  const s = await scenario();
  const wt = s.wt("run_root5");
  s.seed("run_root5", cleanRunEvents({ repo: s.repo, wt, branch: "wao/run_root5" }));
  // 成员只在归档里，且非终态——枚举不到就会误回收根的树。
  s.seed("run_mem5", memberRunEvents({
    repo: s.repo, wt, branch: "wao/run_root5", rootRunId: "run_root5", terminal: false,
  }), { archiveMonth: "2026-09" });
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_root5").reason, "lineage_member_active");
  assert.equal(itemsOf(plan, "run_root5").filter((i) => i.action === "remove_tree").length, 0);
});

test("计划绑定：--expect-sha256 不符 → 整体拒绝，零删除", async () => {
  const s = await scenario();
  const wt = s.wt("run_bind");
  s.seed("run_bind", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_bind", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const outPath = join(s.base, "plan.json");
  const { planSha256 } = await s.plan({ outPath });
  const { applyWorktreeReclaim } = await import("../../src/application/worktreeReclaim.js");
  // 构造一个必然不同的 sha（末位翻转）。
  const flipped = planSha256.slice(0, 63) + (planSha256[63] === "0" ? "1" : "0");
  const result = await applyWorktreeReclaim({
    planPath: outPath, expectSha256: flipped, runDir: s.runDir,
  });
  assert.equal(result.refused, "sha_mismatch");
  assert.ok(existsSync(wt), "拒绝后树不动");
  assert.ok(git(["for-each-ref", "--format=%(refname:short)", "refs/heads/wao/"], s.repo).includes("wao/run_bind"));
});

test("dry-run：计划生成零改动（分支/树指纹/转录字节/索引文件）", async () => {
  const s = await scenario();
  const wt = s.wt("run_dry");
  writeFileSync(join(wt, "wip.txt"), "wip\n", "utf8");
  mkdirSync(join(wt, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(wt, "node_modules", "pkg", "data.bin"), "binary\n", "utf8");
  s.seed("run_dry", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_dry", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const transcriptPath = join(s.runDir, "run_dry.jsonl");

  const before = {
    refs: git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"], s.repo),
    fingerprint: JSON.stringify(await computeTreeFingerprint(wt)),
    transcript: readFileSync(transcriptPath, "utf8"),
    indexes: snapshotIndexes(s.repo),
    worktreeFiles: readdirSync(wt).sort().join(","),
  };
  const outPath = join(s.base, "plan-dry.json");
  await s.plan({ outPath });
  const after = {
    refs: git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/"], s.repo),
    fingerprint: JSON.stringify(await computeTreeFingerprint(wt)),
    transcript: readFileSync(transcriptPath, "utf8"),
    indexes: snapshotIndexes(s.repo),
    worktreeFiles: readdirSync(wt).sort().join(","),
  };
  assert.deepEqual(after, before, "计划生成（dry-run）不得改动任何 git/转录状态");
});

function snapshotIndexes(repo) {
  const out = {};
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, name.name);
      if (name.name === "index" && name.isFile()) out[prefix + name.name] = readFileSync(p).toString("base64");
      else if (name.isDirectory()) walk(p, `${prefix}${name.name}/`);
    }
  };
  walk(join(repo, ".git", "worktrees"), "");
  out["main-index"] = readFileSync(join(repo, ".git", "index")).toString("base64");
  return out;
}

test("CLI：worktree reclaim 计划模式打印 sha256 并写文件；--apply 缺 --expect-sha256 报错", async () => {
  const s = await scenario();
  const outPath = join(s.base, "plan-cli.json");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], { runDir: s.runDir });
  } finally {
    console.log = origLog;
  }
  assert.ok(existsSync(outPath), "计划文件应写出");
  const shaLine = logs.find((l) => l.includes("sha256"));
  assert.ok(shaLine, "应打印计划 sha256");
  const printed = shaLine.match(/[0-9a-f]{64}/)?.[0];
  const { createHash } = await import("node:crypto");
  const fileSha = createHash("sha256").update(readFileSync(outPath)).digest("hex");
  assert.equal(printed, fileSha, "打印的 sha256 应绑定写出的计划文件字节");

  // b78 续修：sha256 行之后打印可照抄的 apply 命令（实际值，路径带双引号——
  // 含空格的路径照抄才能跑）——计划文件路径、sha256、run-dir 与本次生成一一
  // 对应，Lead 不用猜参数名。
  const applyLine = logs.find((l) => l.includes("wao worktree reclaim --apply"));
  assert.ok(applyLine, `应打印可照抄的 apply 命令行: ${JSON.stringify(logs)}`);
  assert.ok(applyLine.includes(`wao worktree reclaim --apply "${outPath}"`), `命令带实际计划路径（双引号括起）: ${applyLine}`);
  assert.ok(applyLine.includes(`--expect-sha256 ${fileSha}`), `命令带实际 sha256: ${applyLine}`);
  assert.ok(applyLine.includes(`--run-dir "${resolve(s.runDir)}"`), `命令带生成时的 run-dir（双引号括起）: ${applyLine}`);

  // b78：--apply 缺 --expect-sha256 的报错写出命令形状（占位值）。
  await assert.rejects(
    () => worktreeCommand(["reclaim", "--apply", outPath], { runDir: s.runDir }),
    /wao worktree reclaim --apply <plan\.json> --expect-sha256 <hex> --run-dir <生成时的 run-dir>/,
  );
});

// B92（第 133 批修订文案）：分类计数只显示 running=N——里面"近期有计入活动"的
// 保留项不是回收不了，只是要等静默窗过去（记账事件已不计入）。有这类项时摘要
// 多一行固定说明；没有时输出逐字不变；分钟数由常量派生（改常量时文案跟着变）。
test("CLI：计划摘要——recent_event 保留项多一行固定说明；无这类项时不打这行", async () => {
  const s = await scenario();
  const outPath = join(s.base, "plan-recent-cli.json");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    // 基线（无 recent_event 项）：干净终态 run，事件都落在 OLD_TS。
    const wtPlain = s.wt("run_cli_plain");
    s.seed("run_cli_plain", cleanRunEvents({ repo: s.repo, wt: wtPlain, branch: "wao/run_cli_plain" }));
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], { runDir: s.runDir });
    assert.ok(!logs.some((l) => l.includes("分钟内有 worker 或 WAO 活动")), "无 recent_event 项时不打说明行");
    // 有 recent_event 项：最后一条绑定事件 30 秒前（CLI 不注入时钟，用真实时钟）。
    logs.length = 0;
    const wtRecent = s.wt("run_cli_recent");
    s.seed("run_cli_recent", cleanRunEvents({ repo: s.repo, wt: wtRecent, branch: "wao/run_cli_recent" })
      .map((e) => (e.type === "run.state_change" && e.to === "completed" ? null : e))
      .filter(Boolean)
      .concat([{ type: "run.state_change", from: "running", to: "completed", reason: "done", ts: new Date(Date.now() - 30_000).toISOString() }]));
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], { runDir: s.runDir });
    const recentMinutes = Math.round(RECENT_BOUND_EVENT_MS / 60_000);
    assert.ok(
      logs.includes(`  其中 1 项最近 ${recentMinutes} 分钟内有 worker 或 WAO 活动，静默窗过后重新生成计划即可按规则判定（Lead 的裁决、谱系关闭、收集记录不重置窗口）`),
      `说明行逐字打出: ${JSON.stringify(logs)}`,
    );
    const countLine = logs.find((l) => l.includes("分类计数"));
    assert.ok(countLine.includes("running=1"), `分类计数里 running=1（说明行解释的就是它）: ${countLine}`);
  } finally {
    console.log = origLog;
  }
});

// b78 续修：可照抄的 apply 命令在路径含空格时也要真能照抄——两席实测未加引号
// 时拆词出错（plan_unreadable）。双引号在 PowerShell/cmd/Git Bash 里的拆词规则
// 一致：引号内空格不断词。这里按该规则把打印行拆回参数，交给 worktreeCommand
// 执行，apply 必须成功。
test("b78 续修 CLI：计划路径与 run-dir 都含空格——照抄命令带双引号，按引号规则拆参执行 apply 成功", async () => {
  const base = await mkdtemp("wao-reclaim-quote-");
  bases.push(base);
  const { repo, mainCommit } = await makeRepo("wao-reclaim-quote-repo-");
  const runDir = join(base, "runs with spaces");
  mkdirSync(runDir, { recursive: true });
  const plansDir = join(base, "plans with spaces");
  mkdirSync(plansDir, { recursive: true });
  const outPath = join(plansDir, "reclaim plan.json");
  const wt = makeWorktree(repo, "run_quote");
  seedTranscript(runDir, "run_quote", decidedRunEvents({
    repo, wt, branch: "wao/run_quote", baseCommit: mainCommit, decision: "accepted",
  }));

  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["reclaim", "--cwd", repo, "--out", outPath, "--run-dir", runDir], { runDir });
  } finally {
    console.log = origLog;
  }
  assert.ok(existsSync(outPath), "计划文件应写出");
  const applyLine = logs.find((l) => l.includes("wao worktree reclaim --apply"));
  assert.ok(applyLine, `应打印可照抄的 apply 命令行: ${JSON.stringify(logs)}`);
  assert.ok(applyLine.includes(`--apply "${outPath}"`), `计划路径用双引号括起: ${applyLine}`);
  assert.ok(applyLine.includes(`--run-dir "${runDir}"`), `run-dir 用双引号括起: ${applyLine}`);

  // 按带引号的规则拆回参数：双引号成对包裹、引号内空格不断词。
  const cmd = applyLine.slice(applyLine.indexOf("wao worktree reclaim"));
  const tokens = [];
  let cur = "";
  let inQuotes = false;
  for (const ch of cmd) {
    if (ch === '"') { inQuotes = !inQuotes; continue; }
    if (ch === " " && !inQuotes) {
      if (cur) { tokens.push(cur); cur = ""; }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  assert.deepEqual(tokens.slice(0, 3), ["wao", "worktree", "reclaim"], "拆出的前三个词是 wao worktree reclaim");
  assert.ok(tokens.includes(outPath), "拆出的计划路径还原为原始含空格路径");
  assert.ok(tokens.includes(runDir), "拆出的 run-dir 还原为原始含空格路径");

  // 拆出的参数直接执行（等价于 Lead 在 shell 里照抄运行）——必须成功。
  const applyLogs = [];
  const prevExit = process.exitCode;
  console.log = (...a) => applyLogs.push(a.join(" "));
  try {
    await worktreeCommand(tokens.slice(2), { runDir });
  } finally {
    console.log = origLog;
    process.exitCode = prevExit;
  }
  assert.equal(process.exitCode, prevExit, "apply 成功：不设非零退出码");
  assert.ok(applyLogs.some((l) => l.includes("完成")), `apply 走到完成行: ${JSON.stringify(applyLogs)}`);
  assert.ok(!existsSync(wt), "照抄命令执行后运行树已删");
  assert.ok(
    !git(["for-each-ref", "--format=%(refname:short)", "refs/heads/wao/"], repo).includes("wao/run_quote"),
    "照抄命令执行后 wao/run_* 分支已删（先进 bundle）",
  );
});

test("CLI：worktree remove 只删登记在册的链接工作树——独立仓库、子模块、复制的树、子目录与普通目录拒删且不动盘", async () => {
  const s = await scenario();
  const clone = join(s.base, "private-clone");
  git(["clone", "--shared", "--no-checkout", s.repo, clone], s.base);
  const plain = join(s.base, "plain-dir");
  mkdirSync(plain);
  writeFileSync(join(plain, "keep.txt"), "keep\n");
  // .git 是文件、却不是链接工作树的三种形状：伪指针文件、--separate-git-dir 仓库、子模块。
  const strayGitfile = join(s.base, "stray-gitfile");
  mkdirSync(strayGitfile);
  writeFileSync(join(strayGitfile, ".git"), `gitdir: ${join(s.repo, ".git")}\n`);
  const separate = join(s.base, "separate-repo");
  git(["init", "-q", "--separate-git-dir", join(s.base, "separate-gitdir"), separate], s.base);
  const superRepo = join(s.base, "super");
  git(["init", "-q", superRepo], s.base);
  git(["-c", "protocol.file.allow=always", "submodule", "add", "-q", s.repo, "sub"], superRepo);
  const submodule = join(superRepo, "sub");
  // 复制出来的链接工作树：.git 指针照旧指向原树的管理目录，git 会把它认成原树。
  const copied = join(s.base, "copied-worktree");
  cpSync(s.wt("run_remove_copy_src"), copied, { recursive: true });
  const wt = s.wt("run_remove_cli");
  const sub = join(wt, "docs");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(sub, "keep.txt"), "keep\n");
  for (const target of [clone, s.repo, plain, strayGitfile, separate, submodule, copied, sub]) {
    await assert.rejects(
      () => worktreeCommand(["remove", target], {}),
      /只删 git 登记在册的链接工作树/,
      `${target} 应被拒`,
    );
    assert.ok(existsSync(target), `${target} 拒删后应原样在盘`);
  }
  assert.ok(existsSync(join(clone, ".git")), "私有克隆的仓库目录不动");
  assert.ok(existsSync(join(plain, "keep.txt")), "普通目录的文件不动");

  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["remove", wt], {});
  } finally {
    console.log = origLog;
  }
  assert.ok(!existsSync(wt), "链接工作树照删");
  assert.ok(logs.some((l) => l.includes('"removed"')), "删后打印 removed");
  const spaced = makeLinkedWorktree(s.repo, join(s.base, "带 空格的树"), "dev/spaced");
  console.log = () => {};
  try {
    await worktreeCommand(["remove", spaced], {});
  } finally {
    console.log = origLog;
  }
  assert.ok(!existsSync(spaced), "路径带空格与中文的链接工作树照删");
});

test("CLI：worktree remove 不删上锁的树；经 junction 给出时删的是登记的树，目录还在就报错", async () => {
  const s = await scenario();
  const locked = s.wt("run_remove_locked");
  git(["worktree", "lock", "--reason", "keep", locked], s.repo);
  const lockedLink = join(s.base, "locked-link");
  symlinkSync(locked, lockedLink, "junction");
  for (const target of [locked, lockedLink]) {
    await assert.rejects(() => worktreeCommand(["remove", target], {}), /上锁/, `${target} 应被拒`);
    assert.ok(existsSync(join(locked, "a.txt")), "上锁的树原样在盘");
  }
  assert.ok(git(["worktree", "list", "--porcelain"], s.repo).includes("locked keep"), "登记与锁原样");

  // 有进程以树为当前目录：git 与强删兜底都删不掉它，经 junction 给出时兜底只会删掉 junction。
  // 只有 Windows 这样锁目录，别的系统上照样删得掉。
  if (process.platform === "win32") {
    const busy = s.wt("run_remove_busy");
    const busyLink = join(s.base, "busy-link");
    symlinkSync(busy, busyLink, "junction");
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: busy, stdio: "ignore", windowsHide: true });
    try {
      await new Promise((r) => holder.once("spawn", r));
      await assert.rejects(() => worktreeCommand(["remove", busyLink], {}), /目录仍在/);
      assert.ok(existsSync(busy), "目标树目录仍在");
    } finally {
      holder.kill();
    }
  }

  const healthy = s.wt("run_remove_via_link");
  const healthyLink = join(s.base, "healthy-link");
  symlinkSync(healthy, healthyLink, "junction");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["remove", healthyLink], {});
  } finally {
    console.log = origLog;
  }
  assert.ok(!existsSync(healthy), "junction 指向的链接工作树照删");
  const { removed } = JSON.parse(logs[0]);
  assert.ok(removed.toLowerCase().endsWith(join("/", ".wao-worktrees", "run_remove_via_link")), `报的是登记的树：${removed}`);
});

// ── 第 150 批修正二：CLI worktree remove 的登记残留与悬空根链接 ──
// 用 --relative-paths 建的树，管理条目里的 gitdir 是相对路径：旧清理对不上，树删了、登记留着，
// CLI 还打印 removed。登记清不掉时必须如实报错，不报成功。
function adminIdsOf(repo) {
  const dir = join(repo, ".git", "worktrees");
  return existsSync(dir) ? readdirSync(dir).filter((n) => !n.startsWith(".")) : [];
}

async function captureLogs(fn) {
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await fn();
  } finally {
    console.log = origLog;
  }
  return logs;
}

test("CLI：worktree remove 删 --relative-paths 建的树——树与登记都清净，才打印 removed", async (t) => {
  const s = await scenario();
  const wt = join(s.repo, ".wao-worktrees", "run_cli_rel");
  try {
    git(["worktree", "add", "--relative-paths", wt, "-b", "wao/run_cli_rel"], s.repo);
  } catch {
    t.skip("此 git 不支持 worktree add --relative-paths");
    return;
  }
  assert.ok(adminIdsOf(s.repo).includes("run_cli_rel"), "前置：登记在");
  const logs = await captureLogs(() => worktreeCommand(["remove", wt], {}));
  assert.ok(!existsSync(wt), "树删净");
  assert.ok(!adminIdsOf(s.repo).includes("run_cli_rel"), "相对路径登记也清掉");
  assert.ok(logs.some((l) => l.includes('"removed"')), "清净了才打印 removed");
});

test("CLI：树删了但登记清不掉（Windows：进程以管理条目目录为 cwd）→ worktree remove 报错说明登记残留，不打印 removed", async (t) => {
  if (process.platform !== "win32") { t.skip("目录被进程 cwd 锁死是 Windows 行为"); return; }
  const s = await scenario();
  const wt = s.wt("run_cli_resid");
  const adminDir = join(s.repo, ".git", "worktrees", "run_cli_resid");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: adminDir, stdio: "ignore", windowsHide: true });
  try {
    await new Promise((r) => holder.once("spawn", r));
    let logs;
    await assert.rejects(
      async () => { logs = await captureLogs(() => worktreeCommand(["remove", wt], {})); },
      /登记/,
    );
    assert.equal(logs, undefined, "报错路径不会走到打印 removed");
    assert.ok(!existsSync(wt), "树本身已删净");
    assert.ok(adminIdsOf(s.repo).includes("run_cli_resid"), "登记确实还在（报错没有说谎）");
  } finally {
    const exited = new Promise((r) => holder.once("exit", r));
    holder.kill();
    await exited;
  }
});

test("CLI：树根是悬空链接 → worktree remove 拒绝，链接原样（existsSync 看不见悬空链接，不能当成已经不在）", async (t) => {
  const s = await scenario();
  s.wt("run_cli_anchor"); // 让 .wao-worktrees 在
  const link = join(s.repo, ".wao-worktrees", "run_cli_dang");
  const target = join(s.base, "dang-target");
  mkdirSync(target, { recursive: true });
  try {
    symlinkSync(target, link, "junction");
  } catch {
    t.skip("此环境不允许创建 junction，无法构造");
    return;
  }
  rmdirSync(target);
  assert.equal(existsSync(link), false, "前置：existsSync 把悬空链接看成不存在");
  let logs;
  await assert.rejects(
    async () => { logs = await captureLogs(() => worktreeCommand(["remove", link], {})); },
    /只删 git 登记在册的链接工作树/,
  );
  assert.equal(logs, undefined, "不打印 removed");
  assert.ok(lstatSync(link).isSymbolicLink(), "链接原样");
});

test("CLI：未知子命令报错列出新子命令", async () => {
  await assert.rejects(
    () => worktreeCommand(["frobnicate"], {}),
    /list \| remove \| reclaim/,
  );
});

test("分类：孪生成员（无自有树/分支、终态相同）绑定共享树 → 整树保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_twroot");
  s.seed("run_twroot", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_twroot", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const events = memberRunEvents({ repo: s.repo, wt, branch: "wao/run_twroot", rootRunId: "run_twroot", terminal: true });
  s.seed("run_twmem", events);
  s.seed("run_twmem", events, { bucket: "projx" });
  const { plan } = await s.plan();
  // 孪生成员归 undeterminable；路径绑定发生在保留判定之前，整树分组看得到
  // 这个成员——属主树连带保留，不再生成删除动作。
  assert.equal(oneItem(plan, "run_twmem").category, "undeterminable");
  assert.equal(oneItem(plan, "run_twmem").reason, "twin_transcripts");
  assert.equal(oneItem(plan, "run_twroot").category, "tree_shared");
  assert.equal(oneItem(plan, "run_twroot").reason, "shared_tree_kept");
  assert.equal(itemsOf(plan, "run_twroot").filter((i) => i.action === "remove_tree").length, 0);
});

test("分类：已并入 main 且 tip 被引用 → 照常回收（引用检查只对未并入分支）", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  // 分支指在 main 提交上（已并入），tip 短 SHA 被 docs 引用——只读评审运行形态。
  git(["branch", "wao/run_mrg", s.mainCommit], s.repo);
  writeFileSync(join(s.repo, "docs", "review-note.md"), `评审基线 ${s.mainCommit.slice(0, 7)}。\n`, "utf8");
  const { plan } = await s.plan();
  const mergedItem = oneItem(plan, "run_mrg");
  assert.equal(mergedItem.category, "reclaim");
  assert.equal(mergedItem.action, "delete_branch");

  // 对照：未并入且 tip 被引用 → 照旧 include_required（要 --include 点名）。
  const wt = s.wt("run_unm");
  const sha = commitIn(wt, "feature.txt", "x\n");
  git(["worktree", "remove", "--force", wt], s.repo); // 只留分支
  writeFileSync(join(s.repo, "docs", "feature-note.md"), `钉住 ${sha.slice(0, 7)}。\n`, "utf8");
  const plan2 = await s.plan();
  assert.equal(oneItem(plan2.plan, "run_unm").category, "include_required");
  assert.equal(oneItem(plan2.plan, "run_unm").reason, "referenced_short_sha");
});

test("拒绝：转录库为空且普查到树目标 → 整体拒绝；只有分支没有树不触发", async () => {
  const s = await scenario();
  const emptyRunDir = join(s.base, "empty-runs");
  mkdirSync(emptyRunDir, { recursive: true });
  s.wt("run_never"); // 树目标 + 空转录库
  await assert.rejects(
    () => s.plan({ runDir: emptyRunDir }),
    /--run-dir/,
  );
  // 分支-only 目标不受空库拒绝（并入与否是 git 事实，不依赖转录）。
  const s2 = await scenario();
  const emptyRunDir2 = join(s2.base, "empty-runs");
  mkdirSync(emptyRunDir2, { recursive: true });
  git(["branch", "wao/run_bo", s2.mainCommit], s2.repo);
  const { plan } = await s2.plan({ runDir: emptyRunDir2 });
  assert.equal(oneItem(plan, "run_bo").action, "delete_branch");
});

test("CLI：不传 --run-dir 时运行目录缺省取安装根（WAO_INSTALL_ROOT）", async () => {
  const s = await scenario();
  const install = join(s.base, "install-root");
  mkdirSync(join(install, "runs"), { recursive: true });
  const outPath = join(s.base, "plan-installroot.json");
  const prev = process.env.WAO_INSTALL_ROOT;
  process.env.WAO_INSTALL_ROOT = install;
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath], {});
  } finally {
    if (prev === undefined) delete process.env.WAO_INSTALL_ROOT;
    else process.env.WAO_INSTALL_ROOT = prev;
  }
  const plan = JSON.parse(readFileSync(outPath, "utf8"));
  assert.equal(plan.runDir, join(install, "runs"), "缺省运行目录应锚在安装根，不在进程当前目录");
});

test("CLI：--include=<id> 等号写法生效（不再静默忽略）", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const tmpWt = s.wt("run_incl_work");
  const orphan = commitIn(tmpWt, "orphan.txt", "x\n");
  git(["worktree", "remove", "--force", tmpWt], s.repo);
  git(["branch", "-D", "wao/run_incl_work"], s.repo);
  git(["branch", "wao/run_incl", orphan], s.repo);
  const outPath = join(s.base, "plan-incl-eq.json");
  await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--include=run_incl", "--run-dir", s.runDir], {});
  const plan = JSON.parse(readFileSync(outPath, "utf8"));
  assert.deepEqual(plan.include, ["run_incl"], "--include= 等号写法应被收进点名名单");
  const branch = plan.items.find((i) => i.runId === "run_incl" && i.action === "delete_branch");
  assert.ok(branch, "点名后分支应回收");
  assert.ok(branch.notes.includes("--include 点名"));
});

test("CLI：--ref-root=<dir> 与重复给出进计划；不存在的目录 / 与 --apply 同给都 fail-fast", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const refA = join(s.base, "cli-ref-a");
  const refB = join(s.base, "cli-ref-b");
  mkdirSync(refA, { recursive: true });
  mkdirSync(refB, { recursive: true });
  writeFileSync(join(refA, "a.md"), "无引用\n", "utf8");
  const outPath = join(s.base, "plan-refroot.json");
  await worktreeCommand([
    "reclaim", "--cwd", s.repo, "--out", outPath,
    "--ref-root", refA, `--ref-root=${refB}`, "--run-dir", s.runDir,
  ], {});
  const plan = JSON.parse(readFileSync(outPath, "utf8"));
  assert.deepEqual(plan.refRoots, [resolve(refA), resolve(refB)],
    "两种写法都收；plan 里记绝对路径（去重排序）");
  // 拼错目录：显式给的名字必须存在，不能被扫描器当 ENOENT 吞掉。
  await assert.rejects(
    () => worktreeCommand([
      "reclaim", "--cwd", s.repo, "--out", join(s.base, "plan-bad.json"),
      "--ref-root", join(s.base, "no-such-ref-root"), "--run-dir", s.runDir,
    ], {}),
    /不是存在的目录/,
  );
  // apply 只认计划（ref-root 清单已被计划 sha 绑定）：重给是错用，不静默忽略。
  await assert.rejects(
    () => worktreeCommand([
      "reclaim", "--apply", outPath, "--expect-sha256", "0".repeat(64),
      "--run-dir", s.runDir, "--ref-root", refA,
    ], {}),
    /不接受 --ref-root/,
  );
});

// 第 209 批 sol 会审必改：缺值/空值不能丢旗标（丢 = 少扫一个引用面），也不能把
// 空值 resolve 成当前目录（等于把无关目录当引用面）。
test("CLI：--ref-root 缺值 / 空值 / 纯空白当场拒绝（不丢旗标、不扫当前目录）", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const base = ["reclaim", "--cwd", s.repo, "--run-dir", s.runDir];
  const cases = [
    ["行尾缺值", (out) => [...base, "--out", out, "--ref-root"], /--ref-root 缺值/],
    ["后面紧跟旗标", (out) => [...base, "--out", out, "--ref-root", "--cwd", s.repo], /--ref-root 缺值/],
    ["等号空值", (out) => [...base, "--out", out, "--ref-root="], /--ref-root 的值为空/],
    ["等号纯空白", (out) => [...base, "--out", out, "--ref-root=   "], /--ref-root 的值为空/],
    ["空参数值", (out) => [...base, "--out", out, "--ref-root", ""], /--ref-root 的值为空/],
    ["空白参数值", (out) => [...base, "--out", out, "--ref-root", "   "], /--ref-root 的值为空/],
  ];
  for (const [i, [label, argsOf, re]] of cases.entries()) {
    const out = join(s.base, `plan-refroot-bad-${i}.json`);
    await assert.rejects(() => worktreeCommand(argsOf(out), {}), re, `${label} 必须当场拒绝`);
    assert.ok(!existsSync(out), `${label}：拒绝即不出计划（不静默扫当前目录）`);
  }
});

test("分类：引用文本读不出（注入缝，无独占锁）→ 已并入分支照常回收；未并入分支 undeterminable/reference_scan_failed", async () => {
  const s = await scenario();
  // 已并入分支（tip = main 提交，只读评审形态）：引用检查对它不生效，扫描失败
  // 也不受影响（第 7 条：先判并入，再看扫描）。
  git(["branch", "wao/run_mrg_rf", s.mainCommit], s.repo);
  // 未并入分支：需要引用证据，扫描失败 → 无法断言"未被引用" → 无法判定保留。
  const wt = s.wt("run_rf");
  commitIn(wt, "feature.txt", "x\n");
  s.seed("run_rf", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_rf", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const doc = join(s.repo, "docs", "locked.md");
  writeFileSync(doc, "x\n", "utf8");
  const scanIo = {
    lstatSync,
    readdirSync,
    readFileSync: (p, enc) => {
      if (p === doc) {
        const err = new Error("injected read failure");
        err.code = "EBUSY";
        throw err;
      }
      return readFileSync(p, enc);
    },
  };
  const { plan } = await s.plan({ referenceScanIo: scanIo });
  assert.equal(oneItem(plan, "run_mrg_rf").category, "reclaim", "已并入分支不需要引用检查");
  const item = oneItem(plan, "run_rf");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "reference_scan_failed");
  assert.equal(item.action, "keep");
  assert.equal(itemsOf(plan, "run_rf").filter((i) => i.action === "remove_tree").length, 0);
});

// 第 209 批：决定档不再放公开仓库——被清退仓库里没有 .wao/decisions/ 是正常形态，
// 引用面照常工作（不能因此把未并入分支判成 reference_scan_failed）。
test("分类：没有 .wao/decisions/ 时引用扫描照常（不是'引用面读不出'）", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const wt = s.wt("run_nod");
  commitIn(wt, "feature.txt", "x\n");
  s.seed("run_nod", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_nod", baseCommit: s.mainCommit, decision: "accepted",
  }));
  assert.ok(!existsSync(join(s.repo, ".wao", "decisions")), "夹具前提：仓库里没有 .wao/decisions/");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_nod");
  assert.equal(item.category, "reclaim", "缺 .wao/decisions/ 不算引用面读不出，照常回收");
  assert.notEqual(item.reason, "reference_scan_failed");
});

// 第 209 批（`--ref-root <dir>`，可重复）：目录下的 .md 文件也纳入 7 位短 SHA
// 收集——决定档等记录搬到维护者私有仓库后，被引用的未合并分支仍要保护。
test("分类：--ref-root 目录下的 .md 引用短 SHA → include_required/referenced_short_sha；不给则照旧回收", async () => {
  const s = await scenario();
  const wt = s.wt("run_rr");
  const sha = commitIn(wt, "feature.txt", "x\n");
  s.seed("run_rr", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_rr", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 引用写在仓库外（维护者私有记录目录的形态）的一个 .md 里。
  const refRoot = join(s.base, "private-records");
  mkdirSync(join(refRoot, "decisions"), { recursive: true });
  writeFileSync(join(refRoot, "decisions", "0100-branch.md"), `钉住 ${sha.slice(0, 7)} 不变。\n`, "utf8");
  // 非 .md 文件不纳入引用面（--ref-root 只收 .md）。
  writeFileSync(join(refRoot, "notes.txt"), `钉住 ${sha.slice(0, 7)}。\n`, "utf8");

  const without = await s.plan();
  assert.equal(oneItem(without.plan, "run_rr").category, "reclaim", "不给 --ref-root 时照旧（只扫 docs/、.wao/decisions/、README）");
  assert.deepEqual(without.plan.refRoots, [], "计划记下空清单");

  const withRoot = await s.plan({ refRoots: [refRoot] });
  const item = oneItem(withRoot.plan, "run_rr");
  assert.equal(item.category, "include_required");
  assert.equal(item.reason, "referenced_short_sha");
  assert.deepEqual(withRoot.plan.refRoots, [resolve(refRoot)], "计划记下 ref-root（绝对路径）");
  assert.notEqual(withRoot.planSha256, without.planSha256, "ref-root 清单进计划体，计划 sha 因而不同");

  // 只给 .txt 所在的目录（没有 .md）：不构成引用证据。
  const txtOnly = join(s.base, "txt-only");
  mkdirSync(txtOnly, { recursive: true });
  writeFileSync(join(txtOnly, "notes.txt"), `钉住 ${sha.slice(0, 7)}。\n`, "utf8");
  const txtPlan = await s.plan({ refRoots: [txtOnly] });
  assert.equal(oneItem(txtPlan.plan, "run_rr").category, "reclaim", "--ref-root 只收 .md");
});

test("分类：--ref-root 重复给出时清单去重排序；读不出的 .md 归 reference_scan_failed", async () => {
  const s = await scenario();
  const wt = s.wt("run_rr2");
  commitIn(wt, "feature.txt", "x\n");
  s.seed("run_rr2", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_rr2", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const a = join(s.base, "ref-a");
  const b = join(s.base, "ref-b");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  writeFileSync(join(a, "a.md"), "无引用\n", "utf8");
  writeFileSync(join(b, "b.md"), "无引用\n", "utf8");
  const { plan } = await s.plan({ refRoots: [b, a, b] });
  assert.deepEqual(plan.refRoots, [resolve(a), resolve(b)], "去重后按路径排序");
  // 额外的 .md 读不出 → failed（不能断言"未被引用"），未并入分支归无法判定。
  const io = {
    lstatSync,
    readdirSync,
    readFileSync: (p, enc) => {
      if (p === join(b, "b.md")) {
        const err = new Error("injected read failure");
        err.code = "EBUSY";
        throw err;
      }
      return readFileSync(p, enc);
    },
  };
  const failed = await s.plan({ refRoots: [b], referenceScanIo: io });
  const item = oneItem(failed.plan, "run_rr2");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "reference_scan_failed");
});

// 第 209 批 sol 会审必改：ref-root 只要扫不全就不能静默少扫——ENOENT（扫描途中
// 目录/文件消失）与其它读错误同一路径，未合并分支按"无法断言"保留。
test("分类：ref-root 扫描途中目录/文件消失（ENOENT）→ undeterminable/reference_scan_failed，未合并分支保留", async () => {
  const s = await scenario();
  const wt = s.wt("run_rr3");
  commitIn(wt, "feature.txt", "x\n");
  s.seed("run_rr3", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_rr3", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const refRoot = join(s.base, "ref-gone");
  mkdirSync(refRoot, { recursive: true });
  writeFileSync(join(refRoot, "ref.md"), "无引用\n", "utf8");
  const enoent = (message) => {
    const err = new Error(message);
    err.code = "ENOENT";
    return err;
  };
  const ioDirGone = {
    lstatSync,
    readFileSync,
    readdirSync: (p, opts) => {
      if (p === refRoot) throw enoent("injected: ref-root disappeared mid-scan");
      return readdirSync(p, opts);
    },
  };
  const ioFileGone = {
    lstatSync,
    readdirSync,
    readFileSync: (p, enc) => {
      if (p === join(refRoot, "ref.md")) throw enoent("injected: file disappeared mid-scan");
      return readFileSync(p, enc);
    },
  };
  for (const [label, io] of [["目录消失", ioDirGone], ["文件消失", ioFileGone]]) {
    const { plan } = await s.plan({ refRoots: [refRoot], referenceScanIo: io });
    const item = oneItem(plan, "run_rr3");
    assert.equal(item.category, "undeterminable", `${label}：ref-root 扫不全必须按无法判定处理`);
    assert.equal(item.reason, "reference_scan_failed", `${label}：与权限错误同一保留理由`);
    assert.equal(item.action, "keep", `${label}：未合并分支必须保留`);
    assert.equal(itemsOf(plan, "run_rr3").filter((i) => i.action === "remove_tree").length, 0);
  }
});

// 第 209 批 sol 会审必改：ref-root 不设总量上限（逐文件读、逐文件抽短 SHA）；
// 单文件超上限按"无法断言"处理，不静默跳过。
test("分类：ref-root 单文件超上限 → 无法断言（不静默跳过）；总量 >2 MiB 但每文件小 → 正常扫完并保护", async () => {
  const s = await scenario();
  const wt = s.wt("run_rr4");
  const sha = commitIn(wt, "feature.txt", "x\n");
  s.seed("run_rr4", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_rr4", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 单文件超上限：8 MiB + 1 字节。按无法断言处理（保留分支），不是跳过。
  const hugeRoot = join(s.base, "ref-huge");
  mkdirSync(hugeRoot, { recursive: true });
  writeFileSync(join(hugeRoot, "huge.md"), Buffer.alloc(REF_ROOT_MAX_FILE_BYTES + 1, 0x78));
  const huge = await s.plan({ refRoots: [hugeRoot] });
  const hugeItem = oneItem(huge.plan, "run_rr4");
  assert.equal(hugeItem.category, "undeterminable", "超单文件上限不能静默跳过");
  assert.equal(hugeItem.reason, "reference_scan_failed");

  // 总量 >2 MiB（三个各约 1.1 MB 的 .md）但每个文件都远小于单文件上限：正常扫完。
  const manyRoot = join(s.base, "ref-many");
  mkdirSync(manyRoot, { recursive: true });
  const oneMiB = 1_100_000;
  writeFileSync(join(manyRoot, "a.md"), `${"x".repeat(oneMiB - 40)}\n无引用\n`, "utf8");
  writeFileSync(join(manyRoot, "b.md"), `${"y".repeat(oneMiB)}\n无引用\n`, "utf8");
  writeFileSync(join(manyRoot, "c.md"), `${"z".repeat(oneMiB - 40)}\n钉住 ${sha.slice(0, 7)}\n`, "utf8");
  const many = await s.plan({ refRoots: [manyRoot] });
  const manyItem = oneItem(many.plan, "run_rr4");
  assert.equal(manyItem.category, "include_required", "总量超过 2 MiB 不影响逐文件扫描");
  assert.equal(manyItem.reason, "referenced_short_sha", "被引用的未合并分支要保护");
});

test("分类（第 120 批续修第 7 轮 R1）：归档枚举 skipped（归档里的符号链接）→ 枚举不完整，整份计划不出删除项", async () => {
  const s = await scenario();
  const wt = s.wt("run_ask");
  s.seed("run_ask", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_ask", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 归档月份里放一个符号链接转录：枚举面读不干净，成员集不再可信。
  const archDir = join(s.base, "runs-archive", "2026-09");
  mkdirSync(archDir, { recursive: true });
  symlinkSync("C:/nowhere-run-ask", join(archDir, "run_ask_link.jsonl"), "file");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_ask");
  // 口径统一到 P1：所有主体 undeterminable + transcript_enumeration_incomplete。
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "undeterminable");
  assert.equal(item.detail, "transcript_enumeration_incomplete");
  assert.equal(itemsOf(plan, "run_ask").filter((i) => i.action === "remove_tree").length, 0);
  assert.deepEqual(plan.items.filter((i) => i.action !== "keep"), [], "整份计划没有删除项");
});

test("清单指纹：lstat/readdir 读不出 → 抛错（读不出就保留，不静默漏项）", async () => {
  const dir = await mkdtemp("wao-manifest-");
  bases.push(dir);
  writeFileSync(join(dir, "a.txt"), "x\n");
  // record 指向不存在的路径 → lstat ENOENT → 抛错。
  assert.throws(
    () => untrackedIgnoredManifest(dir, [{ x: "?", y: "?", path: "missing.txt" }]),
    /lstat failed/,
  );
  // 目录遍历读不出（注入缝）→ 抛错。
  mkdirSync(join(dir, "sub"), { recursive: true });
  assert.throws(
    () => untrackedIgnoredManifest(dir, [{ x: "?", y: "?", path: "sub" }], [], {
      readdirSync: () => { throw new Error("boom"); },
      lstatSync,
    }),
    /readdir failed/,
  );
});

test("清单指纹（第 150 批修正二）：每行记路径所属类别（status 的 ?? / !!），目录展开出来的文件继承所在记录的类", async () => {
  const dir = await mkdtemp("wao-manifest-");
  bases.push(dir);
  mkdirSync(join(dir, "inner"), { recursive: true });
  writeFileSync(join(dir, "inner", "deep.txt"), "x\n");
  writeFileSync(join(dir, "a.txt"), "a\n");
  writeFileSync(join(dir, "b.txt"), "b\n");
  const U = (path) => ({ x: "?", y: "?", path });
  const I = (path) => ({ x: "!", y: "!", path });
  const lines = (buf) => buf.toString("utf8").split("\n").filter(Boolean);
  assert.match(lines(untrackedIgnoredManifest(dir, [U("a.txt")]))[0], /^a\.txt\t\?\?\t\d+\t/, "未跟踪记 ??");
  assert.match(lines(untrackedIgnoredManifest(dir, [I("a.txt")]))[0], /^a\.txt\t!!\t\d+\t/, "被忽略记 !!");
  assert.match(lines(untrackedIgnoredManifest(dir, [I("inner")]))[0], /^inner\/deep\.txt\t!!\t/, "目录展开出来的文件继承所在记录的类");
  assert.match(lines(untrackedIgnoredManifest(dir, [U("inner")]))[0], /^inner\/deep\.txt\t\?\?\t/);
  // 两个文件互换忽略身份：路径、字节数、mtime 都一样，只有类别不同——清单必须不同。
  const before = untrackedIgnoredManifest(dir, [U("a.txt"), I("b.txt")]);
  const after = untrackedIgnoredManifest(dir, [I("a.txt"), U("b.txt")]);
  assert.notDeepEqual(before, after, "互换忽略身份后清单要变");
  assert.deepEqual(untrackedIgnoredManifest(dir, [I("b.txt"), U("a.txt")]), before, "记录顺序不影响清单");
});

test("清单指纹：在册嵌套 worktree 子树不计入外树清单（嵌套一轮清完的前提）", async () => {
  const dir = await mkdtemp("wao-manifest-");
  bases.push(dir);
  mkdirSync(join(dir, "inner"), { recursive: true });
  writeFileSync(join(dir, "inner", "deep.txt"), "x\n");
  const withoutExcl = untrackedIgnoredManifest(dir, [{ x: "?", y: "?", path: "inner" }]);
  assert.ok(withoutExcl.length > 0, "无排除时清单含嵌套树内容");
  const withExcl = untrackedIgnoredManifest(dir, [{ x: "?", y: "?", path: "inner" }], ["inner"]);
  assert.equal(withExcl.length, 0, "排除后清单不含嵌套树内容");
  // 防御分支：record 落在嵌套树内部也按祖先前缀排除。
  const nestedRecord = untrackedIgnoredManifest(dir, [{ x: "?", y: "?", path: "inner/deep.txt" }], ["inner"]);
  assert.equal(nestedRecord.length, 0);
});

test("计划：remove_tree 条目记录共享树当时的全部成员（treeMembers）", async () => {
  const s = await scenario();
  const wt = s.wt("run_tmem");
  s.seed("run_tmem", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_tmem", baseCommit: s.mainCommit, decision: "accepted",
  }));
  s.seed("run_tmem_m", memberRunEvents({ repo: s.repo, wt, branch: "wao/run_tmem", rootRunId: "run_tmem", terminal: true }));
  const { plan } = await s.plan();
  const tree = itemsOf(plan, "run_tmem").find((i) => i.action === "remove_tree");
  assert.ok(tree, "应有 remove_tree 条目");
  assert.deepEqual(tree.treeMembers, ["run_tmem", "run_tmem_m"], "成员名单=属主+当时声明绑定到这棵树的全部 runId");
});

test("毒化局部化：无关线系有孪生冲突 → 正常线系照常回收；冲突线系 undeterminable/lineage_refused", async () => {
  const s = await scenario();
  // 无关的正常线系：已裁决、树干净 → 回收。
  const wtA = s.wt("run_norm");
  s.seed("run_norm", decidedRunEvents({
    repo: s.repo, wt: wtA, branch: "wao/run_norm", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 冲突线系：成员 run_twcp 的孪生转录状态不一致（一份 completed、一份 running），
  // 且两份都声明绑定 run_twroot 的线系与同一棵树。
  const wtB = s.wt("run_twroot");
  s.seed("run_twroot", decidedRunEvents({
    repo: s.repo, wt: wtB, branch: "wao/run_twroot", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const memberBase = memberRunEvents({ repo: s.repo, wt: wtB, branch: "wao/run_twroot", rootRunId: "run_twroot", terminal: true });
  s.seed("run_twcp", memberBase);
  const diverged = memberBase.map((e) => (e.type === "run.state_change" && e.to === "completed"
    ? { type: "run.state_change", from: "running", to: "running", reason: "still" }
    : e));
  s.seed("run_twcp", diverged, { bucket: "projx" });
  // 自有分支让 run_twcp 成为普查目标（线系枚举拒绝时成员不入列，普查面直接
  // 分类它）。
  git(["branch", "wao/run_twcp", s.mainCommit], s.repo);
  const { plan } = await s.plan();
  // 冲突成员自身：twin_transcripts；其线系根：枚举拒绝（候选集含该孪生）。
  assert.equal(oneItem(plan, "run_twcp").category, "undeterminable");
  assert.equal(oneItem(plan, "run_twcp").reason, "twin_transcripts");
  const rootItem = oneItem(plan, "run_twroot");
  assert.equal(rootItem.category, "undeterminable", "冲突线系的根应无法判定");
  assert.equal(rootItem.reason, "lineage_refused");
  assert.match(rootItem.detail ?? "", /twin_state_mismatch:run_twcp/);
  assert.equal(itemsOf(plan, "run_twroot").filter((i) => i.action === "remove_tree").length, 0, "冲突线系的树不删");
  // 无关线系不受牵连（不再全局毒化）。
  assert.ok(itemsOf(plan, "run_norm").some((i) => i.action === "remove_tree"), "无关线系照常回收");
});

test("归档根目录读不出（runs-archive 是文件）→ 枚举不完整，整份计划保留（不当成归档为空）", async () => {
  const s = await scenario();
  const wt = s.wt("run_archroot");
  s.seed("run_archroot", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_archroot", baseCommit: s.mainCommit, decision: "accepted",
  }));
  writeFileSync(join(s.base, "runs-archive"), "not a directory\n", "utf8");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_archroot");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "undeterminable", "归档 skipped 归枚举不完整");
  assert.equal(item.detail, "transcript_enumeration_incomplete");
  assert.equal(itemsOf(plan, "run_archroot").filter((i) => i.action === "remove_tree").length, 0);
  assert.equal(plan.items.filter((i) => i.action !== "keep").length, 0);
});

test("分类（第 120 批续修第 7 轮 R1）：归档月份 readdirSync 持续 EACCES → 计划不出任何删除项", async () => {
  const s = await scenario();
  // 已裁决、健康时可删的纯分支：注入后必须一起保留（证明规则不是空转）。
  git(["branch", "wao/run_r1_del"], s.repo);
  s.seed("run_r1_del", decidedRunEvents({
    repo: s.repo, baseCommit: s.mainCommit, branch: "wao/run_r1_del", decision: "accepted",
  }));
  // 已打包未裁决的纯分支：转录只放在归档月份里——归档读不出时它会"看起来没有转录"。
  git(["branch", "wao/run_r1_und"], s.repo);
  s.seed("run_r1_und", [
    {
      type: "run.started", backend: "test", cwd: s.repo, worktreePath: null, worktreeBranch: "wao/run_r1_und",
    },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
    ...packagedDeliveryEvents("run_r1_und", { baseCommit: s.mainCommit }),
  ], { archiveMonth: "2026-01" });
  const normalize = (plan) => plan.items
    .map((i) => ({ runId: i.runId, action: i.action, reason: i.reason ?? null }))
    .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
  const healthy = await s.plan();
  assert.equal(oneItem(healthy.plan, "run_r1_und").reason, "delivery_packaged_undecided",
    "夹具前提：健康时因已打包未裁决保留");
  assert.ok(itemsOf(healthy.plan, "run_r1_del").some((i) => i.action === "delete_branch"),
    "夹具前提：健康计划里有真的删除项");
  const healthySnapshot = normalize(healthy.plan);
  // 归档月份目录持续 readdirSync EACCES：归档扫描报 skipped。
  const archDir = join(s.base, "runs-archive", "2026-01");
  assert.ok(existsSync(archDir), "夹具前提：归档月份在场");
  const fsCjs = require("node:fs");
  const realReaddir = fsCjs.readdirSync;
  let injected = 0;
  fsCjs.readdirSync = (p, ...rest) => {
    if (resolve(String(p)) === resolve(archDir)) {
      injected += 1;
      throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    }
    return realReaddir(p, ...rest);
  };
  syncBuiltinESMExports();
  let injectedPlan;
  try {
    injectedPlan = await s.plan();
  } finally {
    fsCjs.readdirSync = realReaddir;
    syncBuiltinESMExports();
  }
  assert.ok(injected > 0, "注入生效");
  assert.deepEqual(injectedPlan.plan.items.filter((i) => i.action !== "keep"), [],
    "归档读不全 → 计划没有任何删除项");
  for (const item of injectedPlan.plan.items) {
    assert.equal(item.reason, "undeterminable", `${item.runId} 的保留理由`);
    assert.equal(item.detail, "transcript_enumeration_incomplete", `${item.runId} 的 detail`);
  }
  assert.equal(injectedPlan.plan.counts.byCategory.reclaim, 0);
  // 恢复访问后重新出计划：与健康对照一致。
  const restored = await s.plan();
  assert.deepEqual(normalize(restored.plan), healthySnapshot, "恢复后计划与健康对照一致");
});

test("分类：登记指向的目录已不存在 → undeterminable/registered_missing，计划不崩", async () => {
  const s = await scenario();
  const wt = s.wt("run_gone_dir");
  s.seed("run_gone_dir", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_gone_dir", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 批准前树目录被外部删掉（登记还在）：plan 的 realpath 崩溃面由此复现。
  rmSync(wt, { recursive: true, force: true });
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_gone_dir");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "registered_missing");
  assert.equal(item.action, "keep");
  assert.equal(itemsOf(plan, "run_gone_dir").filter((i) => i.action === "remove_tree").length, 0);
});

test("CLI：显式相对 --run-dir 按进程当前目录解析（不被锚到安装根）", async () => {
  const s = await scenario();
  const install = join(s.base, "install-root2");
  mkdirSync(join(install, "rel-runs"), { recursive: true });
  // 当前目录与安装根下各放一个同名的相对运行目录，显式 --run-dir rel-runs 只该命中前者。
  const cwdRuns = join(s.base, "cwdroot", "rel-runs");
  mkdirSync(cwdRuns, { recursive: true });
  const outPath = join(s.base, "plan-rundir.json");
  const prev = process.env.WAO_INSTALL_ROOT;
  process.env.WAO_INSTALL_ROOT = install;
  const prevCwd = process.cwd();
  let plan;
  try {
    process.chdir(join(s.base, "cwdroot"));
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", "rel-runs"], {});
    plan = JSON.parse(readFileSync(outPath, "utf8"));
  } finally {
    process.chdir(prevCwd);
    if (prev === undefined) delete process.env.WAO_INSTALL_ROOT;
    else process.env.WAO_INSTALL_ROOT = prev;
  }
  assert.equal(plan.runDir, cwdRuns, "显式相对 --run-dir 应按进程当前目录解析");
});

test("计划条目：保留与回收条目都带审批事实（决定/终态/转录位置）；CLI 逐条打印回收项", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  // 回收项 1：已裁决 run（决定=accepted、终态=completed、转录在 runs/ 平铺）。
  const wtAcc = s.wt("run_f6a");
  s.seed("run_f6a", decidedRunEvents({
    repo: s.repo, wt: wtAcc, branch: "wao/run_f6a", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 回收项 2：未裁决干净 run（决定=none）+ 转录在 projects 桶。
  const wtClean = s.wt("run_f6b");
  s.seed("run_f6b", cleanRunEvents({ repo: s.repo, wt: wtClean, branch: "wao/run_f6b" }), { bucket: "demo" });
  // 回收项 3：空壳（转录在归档）。
  const husk = join(s.repo, ".wao-worktrees", "run_f6c");
  mkdirSync(husk, { recursive: true });
  s.seed("run_f6c", cleanRunEvents({ repo: s.repo, wt: husk, branch: null }), { archiveMonth: "2026-09" });
  // 保留项：孪生转录（平铺+归档两份、终态相同）→ keep，决定/终态缺席（不可
  // 知），但转录位置两处都在场。
  const wtTwin = s.wt("run_f6d");
  s.seed("run_f6d", decidedRunEvents({
    repo: s.repo, wt: wtTwin, branch: "wao/run_f6d", baseCommit: s.mainCommit, decision: "rejected",
  }));
  s.seed("run_f6d", decidedRunEvents({
    repo: s.repo, wt: wtTwin, branch: "wao/run_f6d", baseCommit: s.mainCommit, decision: "rejected",
  }), { archiveMonth: "2026-09" });

  const outPath = join(s.base, "plan-f6.json");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  let plan;
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], {});
    plan = JSON.parse(readFileSync(outPath, "utf8"));
  } finally {
    console.log = origLog;
  }

  const accItems = itemsOf(plan, "run_f6a");
  assert.equal(accItems.length, 2, "remove_tree + delete_branch 两条目");
  for (const item of accItems) {
    assert.deepEqual(item.facts, { lastDecision: "accepted", terminalState: "completed", transcriptLocations: ["flat"] });
  }
  assert.deepEqual(oneItem(plan, "run_f6b").facts, {
    lastDecision: "none", terminalState: "completed", transcriptLocations: ["projects"],
  });
  assert.deepEqual(oneItem(plan, "run_f6c").facts, {
    lastDecision: "none", terminalState: "completed", transcriptLocations: ["archive"],
  });
  const twinItem = oneItem(plan, "run_f6d");
  assert.equal(twinItem.action, "keep");
  assert.equal(twinItem.category, "undeterminable");
  assert.deepEqual(twinItem.facts, { transcriptLocations: ["archive", "flat"] }, "孪生：决定/终态缺席，位置恒在场");

  // CLI 逐条打印回收项：runId、决定、终态、转录位置、已并入、cherry、脏树标注。
  const reclaimLines = logs.filter((l) => l.trimStart().startsWith("回收 "));
  const lineOf = (id) => reclaimLines.find((l) => l.includes(` ${id}  `));
  assert.ok(reclaimLines.length >= 3, `应逐条打印回收项（实际 ${reclaimLines.length} 行）`);
  assert.match(lineOf("run_f6a"), /决定=accepted/);
  assert.match(lineOf("run_f6a"), /终态=completed/);
  assert.match(lineOf("run_f6a"), /转录=flat/);
  assert.match(lineOf("run_f6a"), /已并入=(是|否)/);
  assert.match(lineOf("run_f6a"), /cherry\+=\d+/);
  assert.match(lineOf("run_f6b"), /决定=none/);
  assert.match(lineOf("run_f6b"), /转录=projects/);
  assert.match(lineOf("run_f6c"), /转录=archive/);
  assert.ok(!lineOf("run_f6d"), "保留项不进回收项打印");
  // 脏树标注：run_f6a 树脏时打印丢弃标注。
  const reclaimIds = reclaimLines.map((l) => l.trim().split(/\s+/)[1]);
  assert.ok(reclaimIds.includes("run_f6a") && reclaimIds.includes("run_f6c"), "回收项逐条在列");
});

test("计划条目：脏树回收项打印「删除即丢弃未提交内容」标注", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const wt = s.wt("run_f6e");
  writeFileSync(join(wt, "dirty.txt"), "dropped\n", "utf8");
  s.seed("run_f6e", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_f6e", baseCommit: s.mainCommit, decision: "rejected",
  }));
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", join(s.base, "plan-f6e.json"), "--run-dir", s.runDir], {});
  } finally {
    console.log = origLog;
  }
  const line = logs.find((l) => l.includes("run_f6e"));
  assert.ok(line, "应打印该回收项");
  assert.match(line, /脏树：删除即丢弃未提交内容/);
});

// ── 嵌套范围：关联工作树里的运行树 ──

test("范围：主检出、仓内关联工作树、仓外合法关联工作树三种位置的运行树都按同一套门回收；嵌套项带范围证明；从不同检出生成计划一致", async () => {
  const s = await scenario();
  const wtMain = s.wt("run_pos_m");
  s.seed("run_pos_m", decidedRunEvents({ repo: s.repo, wt: wtMain, branch: "wao/run_pos_m", baseCommit: s.mainCommit, decision: "accepted" }));
  const devIn = makeLinkedWorktree(s.repo, join(s.repo, ".dev", "wt", "devin"), "devin");
  const wtIn = makeRunTreeIn(devIn, "run_pos_in");
  s.seed("run_pos_in", decidedRunEvents({ repo: devIn, wt: wtIn, branch: "wao/run_pos_in", baseCommit: s.mainCommit, decision: "accepted" }));
  const devOut = makeLinkedWorktree(s.repo, join(s.base, "devout"), "devout");
  const wtOut = makeRunTreeIn(devOut, "run_pos_out");
  s.seed("run_pos_out", decidedRunEvents({ repo: devOut, wt: wtOut, branch: "wao/run_pos_out", baseCommit: s.mainCommit, decision: "accepted" }));

  const { plan } = await s.plan();
  for (const runId of ["run_pos_m", "run_pos_in", "run_pos_out"]) {
    const tree = itemsOf(plan, runId).find((i) => i.action === "remove_tree");
    assert.ok(tree, `${runId} 应有 remove_tree（三种位置同一套门）`);
    assert.equal(oneItem(plan, runId).category, "reclaim");
    assert.ok(itemsOf(plan, runId).some((i) => i.action === "delete_branch"));
  }
  // 主根项不带范围证明；嵌套项记录父树真实路径、common git dir、目标真实路径。
  const treeMain = itemsOf(plan, "run_pos_m").find((i) => i.action === "remove_tree");
  assert.ok(!("scopeRoot" in treeMain), "主根项不携带范围证明字段");
  const treeIn = itemsOf(plan, "run_pos_in").find((i) => i.action === "remove_tree");
  assert.equal(treeIn.scopeRoot, realpathSync(devIn));
  assert.equal(treeIn.scopeGitCommonDir, plan.repo.gitCommonDir);
  assert.equal(treeIn.treeRealPath, realpathSync(wtIn));
  const treeOut = itemsOf(plan, "run_pos_out").find((i) => i.action === "remove_tree");
  assert.equal(treeOut.scopeRoot, realpathSync(devOut));
  assert.equal(treeOut.scopeGitCommonDir, plan.repo.gitCommonDir);
  assert.equal(treeOut.treeRealPath, realpathSync(wtOut));
  // 关联工作树本身保留，原因照旧。
  assert.equal(oneItem(plan, "devin").reason, "outside_worktrees_dir");
  assert.equal(oneItem(plan, "devout").reason, "outside_worktrees_dir");
  // 从关联工作树里生成计划：与主检出一致（普查与范围从 porcelain[0] 推导，与
  // 调用 cwd 无关；generatedAt 来自时钟缝，换注入时钟时可能不同，不比）。
  const fromDev = await planWorktreeReclaim({ repoCwd: devOut, runDir: s.runDir, now: fixedNow });
  const stripClock = ({ generatedAt, ...rest }) => rest;
  assert.deepEqual(stripClock(fromDev.plan), stripClock(plan));
});

test("范围：关联工作树本身、其下普通目录、旁边目录与登记不动（不误伤）", async () => {
  const s = await scenario();
  const dev = makeLinkedWorktree(s.repo, join(s.repo, ".dev", "wt", "devkeep"), "devkeep");
  mkdirSync(join(dev, "plaindir"), { recursive: true });
  writeFileSync(join(dev, "plaindir", "keep.txt"), "keep\n", "utf8");
  const wt = makeRunTreeIn(dev, "run_keep");
  s.seed("run_keep", decidedRunEvents({ repo: dev, wt, branch: "wao/run_keep", baseCommit: s.mainCommit, decision: "accepted" }));
  const devNext = makeLinkedWorktree(s.repo, join(s.base, "devnext"), "devnext");
  mkdirSync(join(devNext, "somedir"), { recursive: true });
  const before = {
    entries: git(["worktree", "list", "--porcelain"], s.repo),
    keep: readFileSync(join(dev, "plaindir", "keep.txt"), "utf8"),
  };
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_keep").category, "reclaim");
  assert.equal(oneItem(plan, "devkeep").reason, "outside_worktrees_dir");
  assert.equal(oneItem(plan, "devnext").reason, "outside_worktrees_dir");
  assert.ok(!plan.items.some((i) => i.runId === "plaindir"), "关联工作树下的普通目录不是普查目标");
  assert.ok(!plan.items.some((i) => i.runId === "somedir"), "旁边目录不是普查目标");
  assert.equal(git(["worktree", "list", "--porcelain"], s.repo), before.entries, "dry-run 不动登记");
  assert.equal(readFileSync(join(dev, "plaindir", "keep.txt"), "utf8"), before.keep);
});

test("歧义：不同父树下的重名目录（含大小写变体）→ undeterminable/registration_ambiguous，不取第一项", async () => {
  const s = await scenario();
  const wtMain = s.wt("run_dup");
  s.seed("run_dup", decidedRunEvents({ repo: s.repo, wt: wtMain, branch: "wao/run_dup", baseCommit: s.mainCommit, decision: "accepted" }));
  const dev = makeLinkedWorktree(s.repo, join(s.base, "devdup"), "devdup");
  // 同名目录、另一分支（同名 runId 只能有一棵树绑定同一分支）。
  git(["worktree", "add", join(dev, ".wao-worktrees", "run_dup"), "-b", "devdupA"], dev);
  const dev2 = makeLinkedWorktree(s.repo, join(s.base, "devdup2"), "devdupC");
  // 大小写变体：basename 小写归并后与 run_dup 相撞。
  git(["worktree", "add", join(dev2, ".wao-worktrees", "RUN_DUP"), "-b", "devdupB"], dev2);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_dup");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "registration_ambiguous");
  assert.equal(item.action, "keep");
  assert.equal(itemsOf(plan, "run_dup").filter((i) => i.action === "remove_tree").length, 0, "重名时不得取第一项生成删除动作");
  assert.equal(itemsOf(plan, "run_dup").filter((i) => i.action === "delete_branch").length, 0);
  assert.ok(existsSync(wtMain) && existsSync(join(dev, ".wao-worktrees", "run_dup")));
});

test("歧义空壳在可回收树里：外层树因 has_kept_descendant 保留，不会把保留项连带删掉", async () => {
  const s = await scenario();
  const outer = s.wt("run_outer");
  s.seed("run_outer", decidedRunEvents({ repo: s.repo, wt: outer, branch: "wao/run_outer", baseCommit: s.mainCommit, decision: "accepted" }));
  // 外层运行树自己的 .wao-worktrees 下一个非空空壳，主根下另有同名空壳：两处都未登记。
  mkdirSync(join(outer, ".wao-worktrees", "run_dupx"), { recursive: true });
  writeFileSync(join(outer, ".wao-worktrees", "run_dupx", "keep.txt"), "kept\n");
  mkdirSync(join(s.repo, ".wao-worktrees", "run_dupx"), { recursive: true });
  writeFileSync(join(s.repo, ".wao-worktrees", "run_dupx", "keep.txt"), "kept\n");
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_dupx").reason, "registration_ambiguous");
  const outerItems = itemsOf(plan, "run_outer");
  assert.equal(outerItems.filter((i) => i.action === "remove_tree").length, 0, "外层树不得生成删除动作");
  assert.ok(outerItems.some((i) => i.reason === "has_kept_descendant"), "外层树因保留的后代被挡住");
});

test("范围：嵌在外仓关联工作树里的本仓运行树 → outside_worktrees_dir；关联工作树根下的外仓空壳 → foreign_worktree", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const other = await makeRepo("wao-reclaim-fp-");
  bases.push(other.repo);
  const foreignParent = makeLinkedWorktree(other.repo, join(other.repo, ".dev", "foreign"), "foreign");
  // 本仓的运行树建在外仓关联工作树里：本仓 porcelain 登记了它，但父树不在本
  // 仓登记里——范围根不成立。
  const wt = join(foreignParent, ".wao-worktrees", "run_fp");
  git(["worktree", "add", wt, "-b", "wao/run_fp"], s.repo);
  s.seed("run_fp", decidedRunEvents({ repo: s.repo, wt, branch: "wao/run_fp", baseCommit: s.mainCommit, decision: "accepted" }));
  // 合法父树下的外仓空壳（本仓视角未登记、含外仓 git 元数据）。
  const dev = makeLinkedWorktree(s.repo, join(s.base, "devfh"), "devfh");
  git(["worktree", "add", join(dev, ".wao-worktrees", "run_fh"), "-b", "wao/run_fh"], other.repo);
  s.seed("run_fh", cleanRunEvents({ repo: other.repo, wt: join(dev, ".wao-worktrees", "run_fh"), branch: "wao/run_fh" }));
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_fp").reason, "outside_worktrees_dir");
  assert.equal(itemsOf(plan, "run_fp").filter((i) => i.action === "remove_tree").length, 0);
  assert.equal(oneItem(plan, "run_fh").reason, "foreign_worktree");
  assert.equal(oneItem(plan, "run_fh").action, "keep");
});

test("范围：父树的 .wao-worktrees 本身是 junction → 根不合格，其下登记树与目录都不入范围", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const dev = makeLinkedWorktree(s.repo, join(s.base, "devjx"), "devjx");
  const store = join(s.base, "devjx-store");
  mkdirSync(store, { recursive: true });
  symlinkSync(store, join(dev, ".wao-worktrees"), "junction");
  // 运行树经 junction 落在 store 里（登记路径穿 junction）。
  const wt = join(dev, ".wao-worktrees", "run_jmid");
  git(["worktree", "add", wt, "-b", "wao/run_jmid"], s.repo);
  s.seed("run_jmid", decidedRunEvents({ repo: s.repo, wt, branch: "wao/run_jmid", baseCommit: s.mainCommit, decision: "accepted" }));
  // 不合格根下的未登记目录不枚举（连条目都没有）。
  mkdirSync(join(store, "run_jhusk"), { recursive: true });
  const { plan } = await s.plan();
  assert.equal(oneItem(plan, "run_jmid").reason, "outside_worktrees_dir");
  assert.equal(itemsOf(plan, "run_jmid").filter((i) => i.action === "remove_tree").length, 0);
  assert.ok(!plan.items.some((i) => i.runId === "run_jhusk"), "不合格根下的空壳不枚举");
});

test("空壳：关联工作树根下的空壳同样枚举；空 → rmdir_husk 带范围证明", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const dev = makeLinkedWorktree(s.repo, join(s.base, "devhusk"), "devhusk");
  const emptyHusk = join(dev, ".wao-worktrees", "run_husk_n");
  mkdirSync(emptyHusk, { recursive: true });
  s.seed("run_husk_n", cleanRunEvents({ repo: dev, wt: emptyHusk, branch: null }));
  const { plan } = await s.plan();
  const husk = oneItem(plan, "run_husk_n");
  assert.equal(husk.action, "rmdir_husk");
  assert.equal(husk.category, "reclaim");
  assert.equal(husk.scopeRoot, realpathSync(dev));
  assert.equal(husk.scopeGitCommonDir, plan.repo.gitCommonDir);
  assert.equal(husk.treeRealPath, realpathSync(emptyHusk));
});

test("范围：登记失效（树目录已删）的嵌套运行树 → undeterminable/registered_missing", async () => {
  const s = await scenario();
  seedLibraryDummy(s);
  const dev = makeLinkedWorktree(s.repo, join(s.base, "devstale"), "devstale");
  const wt = makeRunTreeIn(dev, "run_stale_n");
  s.seed("run_stale_n", decidedRunEvents({ repo: dev, wt, branch: "wao/run_stale_n", baseCommit: s.mainCommit, decision: "accepted" }));
  rmSync(wt, { recursive: true, force: true });
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_stale_n");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "registered_missing");
});

test("绑定：可读转录声明的工作树与登记树不一致 → undeterminable/registration_ambiguous（三方绑定的转录腿）", async () => {
  const s = await scenario();
  const wtA = s.wt("run_bnd");
  // 转录声明指向别处（另一条从未登记的路径）：这棵树不能按 run_bnd 的生命周期裁决。
  const declaredElsewhere = join(s.base, "elsewhere-bnd", "run_bnd");
  s.seed("run_bnd", decidedRunEvents({
    repo: s.repo, wt: declaredElsewhere, branch: "wao/run_bnd", baseCommit: s.mainCommit, decision: "accepted",
  }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_bnd");
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "registration_ambiguous");
  assert.equal(itemsOf(plan, "run_bnd").filter((i) => i.action === "remove_tree").length, 0);
  assert.equal(itemsOf(plan, "run_bnd").filter((i) => i.action === "delete_branch").length, 0);
});

test("宿主：没有预置 .wao-worktrees/ 忽略规则的宿主里，嵌套运行树照常按同一套门分类", async () => {
  const base = await mkdtemp("wao-reclaim-noignore-");
  bases.push(base);
  const { repo, mainCommit } = await makeRepo("wao-reclaim-noignore-", { ignoreWaoWorktrees: false });
  const runDir = join(base, "runs");
  mkdirSync(runDir, { recursive: true });
  const dev = makeLinkedWorktree(repo, join(base, "devplain"), "devplain");
  const wt = makeRunTreeIn(dev, "run_norule");
  seedTranscript(runDir, "run_norule", decidedRunEvents({ repo: dev, wt, branch: "wao/run_norule", baseCommit: mainCommit, decision: "accepted" }));
  const { plan } = await planWorktreeReclaim({ repoCwd: repo, runDir, now: fixedNow });
  assert.equal(oneItem(plan, "run_norule").category, "reclaim");
  const tree = itemsOf(plan, "run_norule").find((i) => i.action === "remove_tree");
  assert.equal(tree.scopeRoot, realpathSync(dev));
  assert.equal(oneItem(plan, "devplain").reason, "outside_worktrees_dir");
});

test("CLI：嵌套回收项打印目标路径与父树（审阅时看得见删的是哪棵）", async () => {
  const s = await scenario();
  const dev = makeLinkedWorktree(s.repo, join(s.base, "devcli"), "devcli");
  const wt = makeRunTreeIn(dev, "run_cli_n");
  s.seed("run_cli_n", decidedRunEvents({ repo: dev, wt, branch: "wao/run_cli_n", baseCommit: s.mainCommit, decision: "accepted" }));
  const outPath = join(s.base, "plan-cli-nested.json");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], { runDir: s.runDir });
  } finally {
    console.log = origLog;
  }
  const line = logs.find((l) => l.includes("run_cli_n"));
  assert.ok(line, "应打印该回收项");
  assert.match(line, /目标=.*run_cli_n/);
  assert.match(line, new RegExp(`父树=${realpathSync(dev).replace(/\\/g, "\\\\")}`));
});

// 私有索引副本（2026-10-28 会审必改）：computeTreeFingerprint 的工作树 diff
// （diff ... HEAD）经 diff.autoRefreshIndex 会刷新并写回真实索引
// （--no-optional-locks 也拦不住）。改在副本上跑后：真实索引字节不动、不留
// index.lock、mtime-only 不误报 dirty、真实内容改动照报。
test("指纹私有索引：工作树 diff 不写真实索引；mtime-only 不报 dirty、真改动照报", async () => {
  const s = await scenario();
  const wt = s.wt("run_prividx");
  const indexAbs = resolve(wt, git(["rev-parse", "--git-path", "index"], wt));
  const indexBefore = readFileSync(indexAbs);

  // 只改 mtime、内容不变：不得报成 dirty，也不得写真实索引
  const aPath = join(wt, "a.txt");
  const st = lstatSync(aPath);
  utimesSync(aPath, new Date(st.atimeMs), new Date(st.mtimeMs + 5000));
  const fp1 = await computeTreeFingerprint(wt);
  assert.equal(fp1.dirty.unstaged, false, "只改 mtime 不得报成改动");
  assert.equal(fp1.dirty.staged, false);
  assert.equal(fp1.dirty.untracked, false);
  assert.deepEqual(readFileSync(indexAbs), indexBefore, "真实 .git/index 字节必须原样");
  assert.ok(!existsSync(`${indexAbs}.lock`), "不得留下 index.lock 残锁");

  // 真实内容改动仍被报出（比较语义不变），且依旧不写真实索引
  writeFileSync(aPath, "const a = 2;\n", "utf8");
  const fp2 = await computeTreeFingerprint(wt);
  assert.equal(fp2.dirty.unstaged, true, "真实内容改动必须照报");
  assert.notEqual(fp2.worktreeDiffSha256, fp1.worktreeDiffSha256, "工作树 diff 哈希应随内容变化");
  assert.deepEqual(readFileSync(indexAbs), indexBefore, "真实 .git/index 字节仍必须原样");
  assert.ok(!existsSync(`${indexAbs}.lock`), "仍不得留下 index.lock 残锁");
});

// ===== TD-404：谱系克隆判脏的索引清点合并成一次 git ls-files -v -s =====
//
// 改前 inspectLineageClone 跑两次（ls-files -v、ls-files -s）。合并前先在真 git 仓上证明
// `-v -s` 每行 = `<tag> <mode> <sha> <stage>\t<path>`，能逐行还原两份单跑输出，于是判定仍
// 交给同一个 indexInventoryUnreliable（不是第二套规则）。下面五例各造真仓：断言改后判定与
// 改前（两次单跑喂同一谓词）逐例一致，并钉住谓词的活性方向（不是永远 false/true）。

/** 真 git 仓（一个提交、一个受控文件）。 */
async function inventoryRepo(prefix = "wao-inventory-") {
  const dir = await mkdtemp(prefix);
  bases.push(dir);
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "t@t.t"], dir);
  git(["config", "user.name", "T"], dir);
  writeFileSync(join(dir, "a.txt"), "a\n", "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
  return dir;
}

/** 改前判定：两次单跑的输出喂同一个谓词。 */
function preChangeInventoryVerdict(dir) {
  return indexInventoryUnreliable(
    execFileSync("git", ["ls-files", "-v"], { cwd: dir, encoding: "utf8" }),
    execFileSync("git", ["ls-files", "-s"], { cwd: dir, encoding: "utf8" }),
  );
}

const INDEX_INVENTORY_SHAPES = [
  { label: "普通条目（对照）", expected: false, setup: () => {} },
  {
    label: "skip-worktree（S 标记）",
    expected: true,
    setup: (dir) => { git(["update-index", "--skip-worktree", "a.txt"], dir); },
  },
  {
    label: "assume-unchanged（小写标记）",
    expected: true,
    setup: (dir) => { git(["update-index", "--assume-unchanged", "a.txt"], dir); },
  },
  {
    label: "冲突条目（stage 1/2/3，M 标记）",
    expected: true,
    setup: (dir) => {
      writeFileSync(join(dir, "conflict.txt"), "base\n", "utf8");
      git(["add", "."], dir);
      git(["commit", "-q", "-m", "base"], dir);
      git(["checkout", "-q", "-b", "side"], dir);
      writeFileSync(join(dir, "conflict.txt"), "side\n", "utf8");
      git(["commit", "-q", "-am", "side"], dir);
      git(["checkout", "-q", "main"], dir);
      writeFileSync(join(dir, "conflict.txt"), "main\n", "utf8");
      git(["commit", "-q", "-am", "main"], dir);
      try { git(["merge", "side"], dir); } catch { /* 冲突：索引留 stage 1/2/3 */ }
    },
  },
  {
    label: "gitlink（mode 160000，子模块）",
    expected: true,
    setup: (dir) => {
      const head = git(["rev-parse", "HEAD"], dir);
      git(["update-index", "--add", "--cacheinfo", `160000,${head},sub`], dir);
    },
  },
];

for (const shape of INDEX_INVENTORY_SHAPES) {
  test(`TD-404 索引清点：${shape.label} → 一次 ls-files -v -s 的判定与改前逐例一致`, async () => {
    const dir = await inventoryRepo();
    shape.setup(dir);
    assert.equal(preChangeInventoryVerdict(dir), shape.expected, "夹具前提：改前谓词给出的方向");
    const after = await inspectLineageClone(dir);
    if (shape.expected) {
      assert.deepEqual(after, { ok: false, reason: "inventory_unreadable" }, "改前判不可信 → 改后同一结论");
    } else {
      assert.equal(after.ok, true, JSON.stringify(after));
      assert.equal(after.head, git(["rev-parse", "HEAD"], dir), "HEAD 仍来自同一次 rev-parse");
      assert.deepEqual(after.dirty, {
        staged: false, unstaged: false, untracked: false, ignored: false,
      });
    }
  });
}

// 兜底：未用到的导入保持显式（OLD_TS 供手工调试种子扩展）。
void OLD_TS; void rmSync;

// ===== 第 225 批续修必改 2：splitIndexInventory 的行格式严格校验 ==============
//
// 合法行形如 `<标签字符> <6 位八进制模式> <40 或 64 位十六进制对象名> <阶段 0-3><TAB><路径>`；
// 不符合（缺 TAB、字段数不对、模式/对象名/阶段格式不对、路径为空）一律抛错，
// 调用方的 catch 归"清点不了、保留"（reclaim 删前复核 inventory_unreadable；
// 谱系克隆 inspectLineageClone 与 lead_workspace 克隆 probeCloneDeletable 是
// clone_unreadable），三个调用方都是保守方向。拆回的两份输入与逐字节等价的
// 真实 `ls-files -v` / `ls-files -s` 输出喂同一谓词时判定一致。

test("续修必改 2：splitIndexInventory 接受合法行（含 40/64 位对象名、多阶段、U+2028/U+2029 路径、内嵌 TAB 的引号形态）并逐字节拆回两份输入", () => {
  const SHA40 = "45b983be36b73c0788dc9cbcb76cbb80fc7bb057";
  const SHA64 = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const out = [
    `H 100644 ${SHA40} 0\ta.txt`,
    `S 100755 ${SHA40} 0\tbin/run.sh`,
    `h 100644 ${SHA64} 0\t类.md`,
    `M 100644 ${SHA40} 2\tconflicted.txt`,
    `H 160000 ${SHA40} 0\tsub`,
    // 路径段是任意非空字符：U+2028/U+2029 是 JS `.` 不匹配的行分隔符
    //（core.quotePath=false 时合法文件名可以原样出现），不得判畸形。
    `H 100644 ${SHA40} 0\t\u2028sep\u2029path`,
    `H 100644 ${SHA40} 0\t"tab\tinside"`,
  ].join("\n") + "\n";
  const { verbose, stage } = splitIndexInventory(out);
  assert.deepEqual(verbose.split(/\r?\n/).filter((l) => l.length > 0),
    ["H a.txt", "S bin/run.sh", "h 类.md", "M conflicted.txt", "H sub",
      "H \u2028sep\u2029path", "H \"tab\tinside\""]);
  assert.deepEqual(stage.split(/\r?\n/).filter((l) => l.length > 0),
    [`100644 ${SHA40} 0\ta.txt`, `100755 ${SHA40} 0\tbin/run.sh`, `100644 ${SHA64} 0\t类.md`,
      `100644 ${SHA40} 2\tconflicted.txt`, `160000 ${SHA40} 0\tsub`,
      `100644 ${SHA40} 0\t\u2028sep\u2029path`, `100644 ${SHA40} 0\t"tab\tinside"`]);
  // 拆回的输入喂同一谓词：gitlink 形态照旧判不可信（第二套规则不存在）。
  assert.equal(indexInventoryUnreliable(verbose, stage), true, "gitlink 行 → 不可信");
  const clean = splitIndexInventory(`H 100644 ${SHA40} 0\ta.txt\n`);
  assert.equal(indexInventoryUnreliable(clean.verbose, clean.stage), false, "正常行 → 可信");
});

test("续修必改 2：splitIndexInventory 空输入/纯空行 → 两份空输出（可信）", () => {
  assert.deepEqual(splitIndexInventory(""), { verbose: "", stage: "" });
  assert.deepEqual(splitIndexInventory("\n\n"), { verbose: "", stage: "" });
});

for (const [label, payload] of [
  ["缺 TAB（截断）", `H 160000 45b983be36b73c0788dc9cbcb76cbb80fc7bb057 0`],
  ["字段数不对（多一列）", `H 100644 45b983be36b73c0788dc9cbcb76cbb80fc7bb057 0 0\ta.txt`],
  ["模式格式不对（5 位）", `H 10064 45b983be36b73c0788dc9cbcb76cbb80fc7bb057 0\ta.txt`],
  ["对象名不是十六进制", `H 100644 zzz983be36b73c0788dc9cbcb76cbb80fc7bb057 0\ta.txt`],
  ["阶段越界（4）", `H 100644 45b983be36b73c0788dc9cbcb76cbb80fc7bb057 4\ta.txt`],
  ["路径为空", `H 100644 45b983be36b73c0788dc9cbcb76cbb80fc7bb057 0\t`],
  ["垃圾行", "garbage line"],
]) {
  test(`续修必改 2：splitIndexInventory 畸形行抛错——${label}`, () => {
    assert.throws(() => splitIndexInventory(payload),
      /splitIndexInventory: malformed ls-files -v -s line/,
      `畸形输出不得被当成"索引可信"：${label}`);
  });
}

// ===== TD-138 第 225 批：回收计划的合并只读 git 读取 ==========================
//
// 计划阶段走异步 execFile（promisify 在模块加载时定型，事后打补丁追不进去），
// 所以本组经"打补丁 → 带查询串动态 import 新鲜模块实例"注入计数/输出：新鲜实例
// 的 promisify 捕获打补丁后的 execFile，其余模块全部沿用原始绑定。钉三件事：
// 树级 HEAD 不再单独 rev-parse（并入 computeTreeFingerprint 同一次读取）、指纹
// 读取畸形/失败仍按读失败 fail-closed、范围根候选先做不起进程的目录检查。行为
// 等价用"同一场景未注入的基线计划逐条 deepEqual"证明。

/** 计数/注入计划阶段异步 git 的 spy；返回 { fresh, counts, restore }。fresh 是
 * 打了补丁后动态加载的 worktreeReclaim 新鲜实例（只此实例走 spy；每次调用换一
 * 个查询串——同串会被模块缓存命中，promisify 就定型在上一个 spy 上）。注入面
 * fingerprintRevParse 是 async () => {stdout, stderr}（抛错即非零退出形态）。
 * 注意：execFile 带 nodejs 的自定义 promisify 符号（worktreeReclaim 的
 * execFileAsync 走它），spy 必须挂同一符号，否则承诺解析形状错位。 */
let td225SpySeq = 0;
async function installAsyncGitSpy(s, { inject } = {}) {
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFile = childProcess.execFile;
  const mainRepoPath = resolve(s.repo);
  const PROM = Symbol.for("nodejs.util.promisify.custom");
  const realPromiseExecFile = realExecFile[PROM] ?? ((file, args, opts) => new Promise((resolve, reject) => {
    realExecFile(file, args, opts, (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })));
  }));
  const counts = {};
  const count = (key) => { counts[key] = (counts[key] ?? 0) + 1; };
  const classify = (args, opts = {}) => {
    const rest = args[0] === "--no-optional-locks" ? args.slice(1) : args;
    if (rest[0] !== "rev-parse") return null;
    if (rest.length === 2 && rest[1] === "HEAD") return "singleTreeHead";
    if (rest.length === 3 && rest[1] === "--abbrev-ref" && rest[2] === "HEAD") return "abbrevRefHead";
    if (rest.length === 4 && rest[1] === "HEAD" && rest[2] === "--git-path" && rest[3] === "index") {
      return "fingerprintRevParse";
    }
    if (rest[1] === "--git-common-dir") {
      // 主检出自身的 common dir 询问（repoIdentity，既有调用）与候选树的归属
      // 证明（allowedWorktreeRoots，本批优化面）argv 相同——按 cwd 区分。
      return opts?.cwd && mainRepoPath && resolve(String(opts.cwd)) !== mainRepoPath
        ? "commonDirCandidate"
        : "commonDir";
    }
    return null;
  };
  const spy = (file, args, opts, cb) => {
    if (file === "git" && Array.isArray(args)) {
      const kind = classify(args, opts);
      if (kind) count(kind);
    }
    return realExecFile(file, args, opts, cb);
  };
  spy[PROM] = async (file, args, opts) => {
    if (file === "git" && Array.isArray(args)) {
      const kind = classify(args, opts);
      if (kind) count(kind);
      if (kind === "fingerprintRevParse" && inject?.fingerprintRevParse) {
        return inject.fingerprintRevParse();
      }
    }
    return realPromiseExecFile(file, args, opts);
  };
  childProcess.execFile = spy;
  syncBuiltinESMExports();
  const fresh = await import(`../../src/application/worktreeReclaim.js?td138r225-${td225SpySeq += 1}`);
  return {
    fresh,
    counts,
    restore() {
      childProcess.execFile = realExecFile;
      syncBuiltinESMExports();
    },
  };
}

/** 一棵已采纳、干净的回收树（remove_tree + delete_branch 的标准形态）。 */
function seedAcceptedTree(s, runId) {
  const wt = s.wt(runId);
  s.seed(runId, decidedRunEvents({
    repo: s.repo, wt, branch: `wao/${runId}`, baseCommit: s.mainCommit, decision: "accepted",
  }));
  return wt;
}

/** 计划条目的可比投影（去掉与顺序无关的杂音字段，按 runId 排序）。 */
function planItemsProjection(plan) {
  return JSON.stringify(plan.items.map((i) => ({
    runId: i.runId, action: i.action, category: i.category, reason: i.reason ?? null, detail: i.detail ?? null,
  })).sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0)));
}

test("TD-138-R225-1：树级 HEAD 不再单独 rev-parse（并入指纹同一次读取），分类结果与基线逐条一致", async () => {
  const s = await scenario();
  seedAcceptedTree(s, "run_td225a");
  // 基线：未注入时同一场景的计划（同一份代码路径的对照）。
  const baseline = (await s.plan()).plan;
  const spy = await installAsyncGitSpy(s);
  let plan;
  try {
    ({ plan } = await spy.fresh.planWorktreeReclaim({ repoCwd: s.repo, runDir: s.runDir, now: fixedNow }));
  } finally {
    spy.restore();
  }
  assert.equal(planItemsProjection(baseline), planItemsProjection(plan), "计划与基线逐条一致");
  const tree = plan.items.find((i) => i.action === "remove_tree" && i.runId === "run_td225a");
  assert.ok(tree, "夹具前提：干净采纳树照旧可回收");
  assert.equal(spy.counts.singleTreeHead ?? 0, 0, "树级 HEAD 不得再单独 rev-parse");
  assert.ok((spy.counts.abbrevRefHead ?? 0) >= 1, "rev-parse --abbrev-ref HEAD 保留");
  assert.ok((spy.counts.fingerprintRevParse ?? 0) >= 1, "指纹内部一次 rev-parse HEAD --git-path index 仍在");
});

test("TD-138-R225-2：指纹读取畸形（行数不对/空行/部分输出）与 git 非零退出 → 同一读失败路径留树", async () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const shapes = [
    ["一行（缺 index 路径）", async () => ({ stdout: `${SHA}\n`, stderr: "" })],
    ["三行（多一行）", async () => ({ stdout: `${SHA}\na\nb\n`, stderr: "" })],
    ["空行", async () => ({ stdout: `${SHA}\n\na\n`, stderr: "" })],
    ["空输出", async () => ({ stdout: "", stderr: "" })],
    ["非零退出", async () => { throw Object.assign(new Error("git exited 128"), { code: 128 }); }],
  ];
  for (const [label, inject] of shapes) {
    const i = shapes.findIndex((x) => x[0] === label);
    const runId = `run_td225b${i}`;
    const s = await scenario();
    seedAcceptedTree(s, runId);
    const spy = await installAsyncGitSpy(s, {
      inject: { fingerprintRevParse: inject },
    });
    try {
      const { plan } = await spy.fresh.planWorktreeReclaim({ repoCwd: s.repo, runDir: s.runDir, now: fixedNow });
      const item = plan.items.find((x) => x.runId === runId);
      assert.ok(item, `(${label}) 夹具前提：树在场`);
      assert.equal(item.action, "keep", `(${label}) 读失败 → 保留`);
      assert.equal(item.category, "undeterminable", `(${label}) 指纹读不出 → 无法判定`);
      assert.equal(item.reason, "git_fact_failed", `(${label}) 保留理由`);
      assert.equal(item.detail, "tree_head_or_fingerprint_unreadable", `(${label}) detail 指向树事实读取`);
      assert.equal(itemsOf(plan, runId).filter((x) => x.action === "remove_tree").length, 0, `(${label}) 没有 remove_tree`);
      assert.equal(plan.counts.byCategory.reclaim, 0, `(${label}) 没有任何回收项`);
    } finally {
      spy.restore();
    }
  }
});

test("TD-138-R225-3：范围根候选先做目录检查——没有 .wao-worktrees 子目录的关联工作树不再起 git 归属进程，计划与基线一致", async () => {
  const s = await scenario();
  seedAcceptedTree(s, "run_td225c");
  const wtNested = seedAcceptedTree(s, "run_td225d");
  mkdirSync(join(wtNested, ".wao-worktrees"), { recursive: true }); // 唯一仍需 git 归属证明的候选
  const baseline = (await s.plan()).plan;
  const spy = await installAsyncGitSpy(s);
  let plan;
  try {
    ({ plan } = await spy.fresh.planWorktreeReclaim({ repoCwd: s.repo, runDir: s.runDir, now: fixedNow }));
  } finally {
    spy.restore();
  }
  assert.equal(planItemsProjection(baseline), planItemsProjection(plan), "计划与基线逐条一致");
  assert.equal(spy.counts.commonDirCandidate ?? 0, 1, "只有带 .wao-worktrees 子目录的候选（run_td225d）起一次 git 归属证明");
});

// ===== 决定 0102：私有克隆的盘点识别 =========================================

import { createReadOnlyClone } from "../../src/isolation.js";

/** 私有克隆绑定的终态转录事件（run.started 带 worktreeForm/worktreePath）。 */
function privateCloneRunEvents({ repo, clone, runId, withForm = true }) {
  return [
    {
      type: "run.started", backend: "test", cwd: repo, worktreePath: clone, worktreeBranch: `wao/${runId}`,
      ...(withForm ? { worktreeForm: "private_clone" } : {}),
    },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    { type: "run.state_change", from: "pending", to: "running", reason: "spawned" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done" },
  ];
}

test("分类：WAO 私有克隆（真克隆+绑定转录）→ tree_protection/private_clone；源仓工作树计数不含克隆", async () => {
  const s = await scenario();
  // 用生产原语在源仓 .wao-worktrees/<runId> 下建真实私有克隆（冻结基点=建仓提交）
  const clone = await createReadOnlyClone(s.repo, "run_pc", { commitish: s.mainCommit });
  s.seed("run_pc", privateCloneRunEvents({ repo: s.repo, clone: clone.path, runId: "run_pc" }));
  // 前置事实：克隆不在源仓的 worktree 登记里（工作树与分支计数只数源仓自己的登记）
  const wtList = git(["worktree", "list", "--porcelain"], s.repo);
  assert.ok(!wtList.includes("run_pc"), "源仓 worktree list 不含克隆");
  assert.ok(!git(["for-each-ref", "refs/heads/wao/"], s.repo).includes("run_pc"), "源仓无克隆分支");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_pc");
  assert.equal(item.action, "keep");
  assert.equal(item.category, "tree_protection");
  assert.equal(item.reason, "private_clone");
});

test("分类：转录绑定此目录但没有 worktreeForm（链接树形态的转录）→ foreign_worktree", async () => {
  const s = await scenario();
  const clone = await createReadOnlyClone(s.repo, "run_pc_nf", { commitish: s.mainCommit });
  s.seed("run_pc_nf", privateCloneRunEvents({ repo: s.repo, clone: clone.path, runId: "run_pc_nf", withForm: false }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_pc_nf");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "foreign_worktree");
});

test("分类：转录声明的树路径不是此目录（声明的是源仓）→ foreign_worktree", async () => {
  const s = await scenario();
  await createReadOnlyClone(s.repo, "run_pc_elsewhere", { commitish: s.mainCommit });
  s.seed("run_pc_elsewhere", privateCloneRunEvents({ repo: s.repo, clone: s.repo, runId: "run_pc_elsewhere" }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_pc_elsewhere");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "foreign_worktree");
});

test("分类：同样的克隆但无转录 → out_of_scope/foreign_worktree（认不出来源不误删）", async () => {
  const s = await scenario();
  seedLibraryDummy(s); // 转录库非空：空库+树目标会整体拒绝（8c）
  await createReadOnlyClone(s.repo, "run_pc_nt");
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_pc_nt");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "foreign_worktree");
});

test("分类：alternates 指向别处的克隆（转录谎报 private_clone）→ foreign_worktree", async () => {
  const s = await scenario();
  const other = await makeRepo("wao-reclaim-pc-foreign-");
  bases.push(other.repo);
  git(["clone", "--shared", "--no-checkout", "--quiet", "--", other.repo, join(s.repo, ".wao-worktrees", "run_alt")], other.repo);
  s.seed("run_alt", privateCloneRunEvents({ repo: s.repo, clone: join(s.repo, ".wao-worktrees", "run_alt"), runId: "run_alt" }));
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_alt");
  assert.equal(item.action, "keep");
  assert.equal(item.reason, "foreign_worktree");
});

test("夹具：fixedNow 在一个测试进程内不前进（每次重读真实时钟时，写心跳到判新鲜一慢就过期）", async () => {
  const t0 = fixedNow();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fixedNow(), t0);
});

// ============================================================================
// 第 163 批（TD-371）：会审谱系克隆进入回收计划的条件
//   - 克隆在 run-dir 自己的 .consult-lineage/clones/ 下，不在任何源仓里：计划直接扫那个
//     目录（覆盖所有源根，主检出还是链接工作树都一样），单列 lineageClones，不进通用 items；
//   - 有槽的：最后使用【结束】> 3 天、终态且停止已核验才进 reclaim 项；否则 keep；
//   - 计划文本在 apply 之前就列出谱系克隆条目和计数（不能只显示"回收 0"，apply 却照删）。
// ============================================================================

import { CONSULT_LINEAGE_REUSE_MAX_AGE_MS } from "../../src/application/consultLineage.js";
import { lineageSeatEvents, seedLineageClone } from "../_worktreeReclaimHarness.mjs";

test("第 163 批：谱系克隆单列在 lineageClones，不进通用 items、不在被审仓里", async () => {
  const s = await scenario();
  const clone = await seedLineageClone(s, { runId: "run_lineage_owner" });
  s.seed("run_lineage_owner", lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000));
  assert.equal(existsSync(join(s.repo, ".wao-worktrees")), false, "被审仓里没有这棵克隆");
  const { plan } = await s.plan();
  assert.equal(plan.items.some((i) => i.runId === clone.name), false, "谱系克隆不进通用 items");
  assert.deepEqual(plan.lineageClones.map((i) => [i.cloneName, i.action, i.reason]), [[clone.name, "reclaim", "idle"]]);
  assert.equal(plan.lineageClones[0].clonePath.toLowerCase(), clone.clonePath.toLowerCase(), "路径在 run-dir 的 WAO 目录下");
  assert.deepEqual(plan.counts.lineageClones, { keep: 0, reclaim: 1 });
});

test("第 163 批：谱系克隆回收只在最后使用【结束】> 3 天、终态且停止已核验时进计划", async () => {
  const s = await scenario();
  const clone = await seedLineageClone(s, { runId: "run_lineage_owner" });
  const lineageItem = (plan) => plan.lineageClones.find((i) => i.cloneName === clone.name);
  const seed = (events) => s.seed("run_lineage_owner", events);

  // 席位已终态且停止已核验、但 3 天内才用完 → keep（时间从转录最后事件起算，不是认领时间）。
  seed(lineageSeatEvents(fixedNow() - 1000));
  let plan = (await s.plan()).plan;
  assert.equal(lineageItem(plan).action, "keep");
  assert.equal(lineageItem(plan).reason, "recently_used");

  // 用完超过 3 天 → reclaim 项。
  seed(lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000));
  plan = (await s.plan()).plan;
  assert.equal(lineageItem(plan).action, "reclaim");
  assert.equal(lineageItem(plan).reason, "idle");
  assert.equal(lineageItem(plan).branch, 1);
  assert.deepEqual(plan.counts.lineageClones, { keep: 0, reclaim: 1 });

  // 终态已落盘但进程没证明已停 → keep（终态落盘 ≠ 进程已停）。
  seed(lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000, { stopVerified: false }));
  plan = (await s.plan()).plan;
  assert.deepEqual([lineageItem(plan).action, lineageItem(plan).reason], ["keep", "seat_running"]);

  // 席位仍在跑（转录非终态）→ keep，哪怕超过 3 天。
  seed(lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000, { state: "running", stopVerified: false }));
  plan = (await s.plan()).plan;
  assert.deepEqual([lineageItem(plan).action, lineageItem(plan).reason], ["keep", "seat_running"]);
});

test("第 163 批：源根是链接工作树时，从主检出出的回收计划也看得到它的克隆", async () => {
  const s = await scenario();
  const linkedParent = await mkdtemp("wao-reclaim-linked-");
  bases.push(linkedParent);
  const linked = join(linkedParent, "wt");
  git(["worktree", "add", "-q", linked, "-b", "wt-lineage"], s.repo);
  const clone = await seedLineageClone(s, { runId: "run_lineage_owner", sourceRoot: realpathSync(linked) });
  s.seed("run_lineage_owner", lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000));
  const { plan } = await s.plan(); // 计划的仓是主检出
  const item = plan.lineageClones.find((i) => i.cloneName === clone.name);
  assert.ok(item, "克隆在计划里（不依赖计划所在仓的 mainWorktreePath）");
  assert.deepEqual([item.action, item.reason], ["reclaim", "idle"]);
  assert.equal(item.workspace.toLowerCase(), realpathSync(linked).replace(/\\/g, "/").toLowerCase().replace(/\//g, "/"),
    "条目带这条谱系的源工作区（链接工作树）");
});

test("CLI：计划文本在 apply 之前就列出谱系克隆条目与计数（只有谱系项时也不只显示'回收 0'）", async () => {
  const s = await scenario();
  const clone = await seedLineageClone(s, { runId: "run_lineage_owner" });
  // CLI 用真实时钟：fixedNow() 领先 60 秒，前面的用例跑得不够慢时这里还算"刚用过"。
  s.seed("run_lineage_owner", lineageSeatEvents(Date.now() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000));
  writeFileSync(join(clone.clonePath, "scratch.txt"), "x\n"); // 脏克隆：要提示删前先备份
  const outPath = join(s.base, "plan-lineage-cli.json");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], { runDir: s.runDir });
  } finally {
    console.log = origLog;
  }
  const summary = logs.find((l) => l.includes("会审谱系克隆"));
  assert.ok(summary, `计划文本应有谱系克隆计数行：${logs.join(" | ")}`);
  assert.match(summary, /回收 1，保留 0/);
  const itemLine = logs.find((l) => l.includes(`回收谱系克隆 ${clone.name}`));
  assert.ok(itemLine, "逐条列出回收项");
  assert.match(itemLine, /原因=idle/);
  assert.match(itemLine, /脏克隆：删除前先把未保存内容备份/);
});

// ============================================================================
// TD-404 第二步：计划阶段只读 git 核对有界并发 + 转录事实缓存
//   - 树/分支/谱系克隆的核对彼此独立：并发跑与逐个串行的计划逐字节相同；
//   - 转录事实缓存只加速：命中、追加失效、损坏、版本不符、删除后都与无缓存计划相同。
// ============================================================================

test("TD-404 第二步：树/分支/谱系克隆的只读 git 核对——串行与有界并发产出逐字节相同的计划", async () => {
  const s = await scenario();
  // 3 棵树 + 各自分支（树核对与分支核对面）
  for (const id of ["run_cc_a", "run_cc_b", "run_cc_c"]) {
    const wt = s.wt(id);
    s.seed(id, decidedRunEvents({
      repo: s.repo, wt, branch: `wao/${id}`, baseCommit: s.mainCommit, decision: "accepted",
    }));
  }
  // 2 条只有分支的目标（无树）：并入判定/信息字段各自跑 git
  for (const id of ["run_cc_b1", "run_cc_b2"]) {
    git(["branch", `wao/${id}`], s.repo);
    s.seed(id, [{ type: "run.state_change", from: null, to: "completed", reason: "done" }]);
  }
  // 2 个会审谱系克隆：一个可回收、一个 3 天内用过（保留），覆盖克隆核对的并发面
  const cloneReclaim = await seedLineageClone(s, { agentId: "seat_a", runId: "run_cc_lineage_a" });
  s.seed("run_cc_lineage_a", lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000));
  await seedLineageClone(s, { agentId: "seat_b", runId: "run_cc_lineage_b" });
  s.seed("run_cc_lineage_b", lineageSeatEvents(fixedNow() - 1000));

  const cachePath = join(s.runDir, RECLAIM_FACTS_CACHE_FILE);
  const outSerial = join(s.base, "plan-serial.json");
  const outConcurrent = join(s.base, "plan-concurrent.json");
  rmSync(cachePath, { force: true });
  const serial = await s.plan({ gitConcurrency: 1, outPath: outSerial });
  rmSync(cachePath, { force: true });
  const concurrent = await s.plan({ gitConcurrency: GIT_READ_CONCURRENCY, outPath: outConcurrent });

  assert.equal(GIT_READ_CONCURRENCY, 6, "并发上限常量是 6");
  assert.equal(serial.planSha256, concurrent.planSha256, "串行与并发的计划 sha256 相同（逐字节）");
  assert.deepEqual(serial.plan, concurrent.plan);
  assert.deepEqual(readFileSync(outConcurrent), readFileSync(outSerial), "写出的计划文件逐字节相同");
  // 夹具活性：三类核对都真的产出了条目（否则这条没有牙）
  assert.ok(serial.plan.items.some((i) => i.action === "remove_tree"), "树核对产出了回收项");
  assert.ok(serial.plan.items.some((i) => i.action === "delete_branch"), "分支核对产出了删除项");
  assert.ok(serial.plan.lineageClones.some((i) => i.cloneName === cloneReclaim.name && i.action === "reclaim"),
    "谱系克隆核对产出了回收项");
  assert.ok(serial.plan.lineageClones.some((i) => i.action === "keep"), "谱系克隆核对产出了保留项");
});

test("TD-404 第二步：转录事实缓存只加速——命中/追加失效/损坏/版本不符/删除都与无缓存计划相同", async () => {
  const s = await scenario();
  const wt = s.wt("run_cache_a");
  const transcriptPath = s.seed("run_cache_a", decidedRunEvents({
    repo: s.repo, wt, branch: "wao/run_cache_a", baseCommit: s.mainCommit, decision: "accepted",
  }));
  // 库里再放 20 份与候选无关的终态转录：全局扫描若没被缓存挡住，第二次计划会把它们全部重解析。
  const dummyIds = Array.from({ length: 20 }, (_, i) => `run_cache_dummy_${String(i).padStart(2, "0")}`);
  for (const id of dummyIds) {
    s.seed(id, [{ type: "run.state_change", from: null, to: "completed", reason: "done" }]);
  }
  const cachePath = join(s.runDir, RECLAIM_FACTS_CACHE_FILE);
  const planNow = async () => (await s.plan()).plan;
  /** 无缓存参照（每次先删缓存；内容不变时结果必须与有缓存一致）。 */
  const planWithoutCache = async () => { rmSync(cachePath, { force: true }); return planNow(); };

  const reference = await planWithoutCache();
  // 1) 第一遍建缓存；2) 命中缓存的一遍与无缓存逐字节相同。
  const created = await planNow();
  assert.deepEqual(created, reference, "建缓存那一遍的计划与无缓存一致");
  assert.ok(existsSync(cachePath), "计划在运行目录下写出缓存文件");
  const cacheDoc = JSON.parse(readFileSync(cachePath, "utf8"));
  assert.equal(cacheDoc.version, 2, "缓存带格式版本号");
  assert.equal(Object.keys(cacheDoc.files).length, 21, "每份转录一条精简事实（1 个候选 + 20 个无关）");
  assert.deepEqual(readdirSync(s.runDir).filter((n) => n.includes(".tmp")), [], "临时文件已被 rename 收掉");

  // 命中：被缓存盖住的 20 份无关转录不该再被整份解析（只按需读候选/线系涉及的文件）。
  const fspCjs = require("node:fs/promises");
  const realReadFile = fspCjs.readFile;
  let transcriptReads = 0;
  fspCjs.readFile = (p, ...rest) => {
    if (typeof p === "string" && p.endsWith(".jsonl")) transcriptReads += 1;
    return realReadFile(p, ...rest);
  };
  syncBuiltinESMExports();
  let hit;
  try {
    hit = await planNow();
  } finally {
    fspCjs.readFile = realReadFile;
    syncBuiltinESMExports();
  }
  assert.deepEqual(hit, reference, "命中缓存：计划与无缓存相同");
  assert.ok(transcriptReads > 0 && transcriptReads < dummyIds.length + 1,
    `命中缓存的这一遍只按需读少量转录（实测 ${transcriptReads} 份；全库 ${dummyIds.length + 1} 份）`);

  // 3) 损坏：读不出 → 当没有，整份重建。
  writeFileSync(cachePath, "{ this is not json\n", "utf8");
  assert.deepEqual(await planNow(), reference, "缓存损坏：当没有缓存，整份重建后计划相同");
  assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).version, 2, "损坏后重建为合法缓存");
  // 形状不像样（版本对、字段坏）同样整份丢弃。
  writeFileSync(cachePath, JSON.stringify({ version: 2, files: { "C:/nope.jsonl": { size: 1, mtimeMs: 1, facts: { roots: "no" } } } }), "utf8");
  assert.deepEqual(await planNow(), reference, "内容不像样：整份丢弃重建后计划相同");
  // 4) 版本不符：整份重建。
  writeFileSync(cachePath, JSON.stringify({ version: 999, files: {} }), "utf8");
  assert.deepEqual(await planNow(), reference, "缓存版本不符：整份重建后计划相同");
  assert.equal(JSON.parse(readFileSync(cachePath, "utf8")).version, 2, "版本不符后重建为当前版本");

  // 5) 文件追加（size/mtime 变）→ 该文件失效、现读重算；与删掉缓存的对照逐字节相同。
  appendFileSync(transcriptPath, `${JSON.stringify({
    ts: OLD_TS, seq: 999, runId: "run_cache_a", agentId: "coder_hq", type: "run.delivery_rejected",
  })}\n`, "utf8");
  const appendedWithCache = await planNow();
  const appendedNoCache = await planWithoutCache();
  assert.deepEqual(appendedWithCache, appendedNoCache, "追加后旧缓存不再被采用，计划与无缓存一致");
  assert.notDeepEqual(appendedWithCache, reference, "追加真的改变了计划（否则这条没有牙）");

  // 6) 删掉缓存文件：结果不变。
  rmSync(cachePath, { force: true });
  assert.deepEqual(await planNow(), appendedNoCache, "删除缓存文件后计划结果不变");
});

// ============================================================================
// OOM 回归（大批清退 4GB 堆崩溃）：批量普查不得把全库事件数组钉在 readMemo
// 里；readFn 的 memo 按 LRU 有界。
// ============================================================================

test("OOM 回归：批量普查（factsCache: false）事实准确，且不把扫描过的转录预钉进 readMemo", async () => {
  const s = await scenario();
  s.seed("run_memo_root", cleanRunEvents({ repo: s.repo, wt: s.repo, branch: "wao/run_memo_root" }));
  s.seed("run_memo_member", memberRunEvents({ repo: s.repo, wt: null, branch: "wao/run_memo_member", rootRunId: "run_memo_root" }));
  const plainPath = s.seed("run_memo_plain", [{ type: "run.state_change", from: null, to: "completed", reason: "done" }]);
  const rootPath = join(s.runDir, "run_memo_root.jsonl");
  const memberPath = join(s.runDir, "run_memo_member.jsonl");

  const t = await buildTranscriptFacts(s.runDir, { factsCache: false });
  // 普查准确：fileFacts / fileStamps / byRoot / byDeclaredReal 都按盘面事实来。
  assert.equal(t.poison, null);
  assert.equal(t.enumerationIncomplete, false);
  const rootFacts = t.fileFacts.get(rootPath);
  assert.equal(rootFacts.ok, true);
  assert.equal(rootFacts.state, "completed");
  assert.equal(rootFacts.declaredPath, s.repo);
  assert.deepEqual(rootFacts.roots, ["run_memo_root"]);
  assert.deepEqual(t.fileFacts.get(memberPath).roots, ["run_memo_member", "run_memo_root"], "成员绑定线系根");
  const st = statSync(plainPath);
  assert.deepEqual(t.fileStamps.get(plainPath), { size: st.size, mtimeMs: st.mtimeMs });
  assert.deepEqual(t.byRoot.get("run_memo_root").map((f) => f.name).sort(),
    ["run_memo_member.jsonl", "run_memo_root.jsonl"], "byRoot 收根自身与成员");
  assert.deepEqual(t.byDeclaredReal.get(fileNameKey(realpathSync(s.repo))), ["run_memo_root"], "声明工作树 realpath 索引照常折叠");

  // 关键回归：批量普查不把 events 预装进 readMemo（旧实现全库预装 = OOM 来路）。
  // 可观察证明——普查返回后改盘，readFn 必须读到新盘面：
  // 1) 追加事件后 readFn 看得到追加（预装的话会返回旧数组）；
  appendFileSync(plainPath, `${JSON.stringify({
    ts: OLD_TS, seq: 99, runId: "run_memo_plain", agentId: "coder_hq", type: "run.lineage_closed",
  })}\n`, "utf8");
  const fresh = await t.readFn(plainPath);
  assert.equal(fresh.ok, true);
  assert.equal(fresh.events.length, 2);
  assert.equal(fresh.events.at(-1).type, "run.lineage_closed", "普查后 readFn 现读盘面（未预装）");
  // 2) 删掉文件后 readFn 报不可读（预装的话会返回 ok:true 的旧事件）。
  rmSync(rootPath);
  assert.deepEqual(await t.readFn(rootPath), { ok: false }, "删盘后 readFn 现读报不可读（未预装）");
});

test("OOM 回归：readFn memo 按 maxReadMemo LRU 有界——命中刷新新近度、逐出最旧、cap<=0 不 memo", async () => {
  const s = await scenario();
  const ids = ["run_lru_a", "run_lru_b", "run_lru_c"];
  const paths = new Map(ids.map((id) => [id, s.seed(id, [
    { type: "run.state_change", from: null, to: "completed", reason: "done" },
  ])]));
  const t = await buildTranscriptFacts(s.runDir, { factsCache: false, maxReadMemo: 2 });
  const readFn = t.readFn;
  await readFn(paths.get("run_lru_a"));
  await readFn(paths.get("run_lru_b")); // memo = [a, b]（a 最旧）
  await readFn(paths.get("run_lru_a")); // 命中刷新新近度 → memo = [b, a]
  await readFn(paths.get("run_lru_c")); // 插入逐出最旧的 b → memo = [a, c]

  // 命中证明：删盘后 a/c 仍命中 memo 返回旧值——命中刷新过新近度的 a 没被逐出
  // （没有刷新逻辑的 FIFO 会错逐 a）。
  rmSync(paths.get("run_lru_a"));
  rmSync(paths.get("run_lru_c"));
  assert.equal((await readFn(paths.get("run_lru_a"))).ok, true, "a 留在 memo（命中刷新过新近度）");
  assert.equal((await readFn(paths.get("run_lru_c"))).ok, true, "c 留在 memo");
  // 逐出证明：b 已被逐出，删盘后现读报不可读。
  rmSync(paths.get("run_lru_b"));
  assert.deepEqual(await readFn(paths.get("run_lru_b")), { ok: false }, "最旧的 b（未刷新过新近度）被逐出：现读盘面");

  // cap<=0：完全不 memo——两次读之间删盘，第二次必须现读报不可读。
  const s0 = await scenario();
  const p0 = s0.seed("run_lru_zero", [{ type: "run.state_change", from: null, to: "completed", reason: "done" }]);
  const t0 = await buildTranscriptFacts(s0.runDir, { maxReadMemo: 0 });
  assert.equal((await t0.readFn(p0)).ok, true);
  rmSync(p0);
  assert.deepEqual(await t0.readFn(p0), { ok: false }, "cap<=0 不 memo：删盘后现读");
});

// ============================================================================
// 第 204 批（TD-310）：lead_workspace 只读复用克隆的 plan / CLI 面
//   - 克隆在 run-dir 自己的 .lead-workspace/clones/ 下，不在被审仓里；计划直接扫那个
//     目录（不看槽），单列 leadWorkspaceClones，不进通用 items；
//   - 计划文本在 apply 之前就列出计数与条目。
// ============================================================================

import { createHash } from "node:crypto";

const LEAD_WORKSPACE_LW_DAY = 24 * 60 * 60 * 1000;

/** 在场景 runDir 里造一棵 solo 的只读复用克隆（名字 lw-<key16>-e0）+ 槽 + 闲暇转录。 */
async function seedLeadWorkspaceClone(s, { runId, updatedAt = fixedNow() - 2 * LEAD_WORKSPACE_LW_DAY, endedAt = OLD_TS, dirty = false } = {}) {
  const key16 = createHash("sha256").update(runId).digest("hex").slice(0, 16);
  const keyHash = key16.repeat(4);
  const name = `lw-${key16}-e0`;
  const clonesRoot = join(s.runDir, ".lead-workspace", "clones");
  mkdirSync(clonesRoot, { recursive: true });
  const clonePath = join(clonesRoot, name);
  await createReadOnlyClone(s.repo, name, { destPath: clonePath, branchName: `wao/${name}` });
  const head = git(["rev-parse", "HEAD"], clonePath);
  mkdirSync(join(s.runDir, ".session-reuse"), { recursive: true });
  writeFileSync(
    join(s.runDir, ".session-reuse", `${keyHash}.json`),
    JSON.stringify({ runId, updatedAt, clone: { head } }),
    "utf8",
  );
  s.seed(runId, [
    { type: "run.started", backend: "test", cwd: s.repo, worktreePath: clonePath, ts: endedAt },
    { type: "run.state_change", from: null, to: "completed", reason: "done", ts: endedAt },
    { type: "run.stop_verified", outcome: "verified", ts: endedAt },
  ]);
  if (dirty) writeFileSync(join(clonePath, "scratch.txt"), "x\n");
  return { keyHash, key16, name, clonePath, head };
}

test("第 204 批（TD-310）：只读复用克隆单列在 leadWorkspaceClones，不进通用 items、不在被审仓里", async () => {
  const s = await scenario();
  const clone = await seedLeadWorkspaceClone(s, { runId: "run_lw_owner" });
  assert.equal(existsSync(join(s.repo, ".wao-worktrees")), false, "被审仓里没有这棵克隆");
  const { plan } = await s.plan();
  assert.equal(plan.items.some((i) => i.runId === clone.name), false, "只读复用克隆不进通用 items");
  assert.deepEqual(plan.leadWorkspaceClones.map((i) => [i.cloneName, i.action, i.reason]), [[clone.name, "reclaim", "idle"]]);
  assert.equal(plan.leadWorkspaceClones[0].keyHash, clone.keyHash, "条目带完整槽键");
  assert.deepEqual(plan.counts.leadWorkspaceClones, { keep: 0, reclaim: 1 });
});

test("第 204 批（TD-310）：脏 / 最近使用的只读复用克隆在计划里保留并给闭集原因", async () => {
  const s = await scenario();
  const dirty = await seedLeadWorkspaceClone(s, { runId: "run_lw_dirty", dirty: true });
  const recent = await seedLeadWorkspaceClone(s, {
    runId: "run_lw_recent", updatedAt: fixedNow() - 1000, endedAt: new Date(fixedNow() - 1000).toISOString(),
  });
  const { plan } = await s.plan();
  const byName = new Map(plan.leadWorkspaceClones.map((i) => [i.cloneName, i]));
  assert.deepEqual([byName.get(dirty.name).action, byName.get(dirty.name).reason], ["keep", "clone_dirty"]);
  assert.deepEqual([byName.get(recent.name).action, byName.get(recent.name).reason], ["keep", "recently_used"]);
  assert.deepEqual(plan.counts.leadWorkspaceClones, { keep: 2, reclaim: 0 });
});

test("第 204 批（TD-310）CLI：计划文本在 apply 之前就列出只读复用克隆条目与计数", async () => {
  const s = await scenario();
  const clone = await seedLeadWorkspaceClone(s, { runId: "run_lw_cli" });
  const outPath = join(s.base, "plan-lw-cli.json");
  const logs = [];
  const origLog = console.log;
  console.log = (...a) => logs.push(a.join(" "));
  try {
    await worktreeCommand(["reclaim", "--cwd", s.repo, "--out", outPath, "--run-dir", s.runDir], { runDir: s.runDir });
  } finally {
    console.log = origLog;
  }
  const summary = logs.find((l) => l.includes("只读复用克隆"));
  assert.ok(summary, `计划文本应有只读复用克隆计数行：${logs.join(" | ")}`);
  assert.match(summary, /回收 1，保留 0/);
  const itemLine = logs.find((l) => l.includes(`回收只读复用克隆 ${clone.name}`));
  assert.ok(itemLine, "逐条列出回收项");
  assert.match(itemLine, /原因=idle/);
  assert.match(itemLine, /代数=0/);
});

// ============================================================================
// 占用门：别的未终态运行正在用的树不删
// ============================================================================

const keptAs = (plan, runId) => itemsOf(plan, runId).map((i) => [i.action, i.category, i.reason, i.detail]);
const actionsOf = (plan, runId) => itemsOf(plan, runId).map((i) => i.action);

test("占用门（计划）：别的未终态运行 cwd 在树的子目录 → 保留并写占用者；它终态后可删；同名前缀的兄弟目录不算", async () => {
  const s = await scenario();
  const runId = "run_occ_tree";
  const wt = s.wt(runId);
  s.seed(runId, cleanRunEvents({ repo: s.repo, wt, branch: `wao/${runId}` }));
  s.seed("run_occ_sibling", occupantRunEvents(`${wt}-sibling`));
  const { plan: sibling } = await s.plan();
  assert.deepEqual(actionsOf(sibling, runId), ["remove_tree", "delete_branch"], "兄弟目录不在树内");

  s.seed("run_occupier", occupantRunEvents(join(wt, "sub")));
  const { plan: busy } = await s.plan();
  assert.deepEqual(keptAs(busy, runId), [["keep", "running", "occupied_by_other_run", "run_occupier"]]);

  s.seed("run_occupier", occupantRunEvents(join(wt, "sub"), { terminal: true }));
  const { plan: done } = await s.plan();
  assert.deepEqual(actionsOf(done, runId), ["remove_tree", "delete_branch"]);
});

test("占用门（计划）：同一谱系共用树，已收口成员以树为工作目录不算占用", async () => {
  const s = await scenario();
  const rootRunId = "run_occ_lineage_root";
  const wt = s.wt(rootRunId);
  const member = { repo: wt, wt, branch: `wao/${rootRunId}`, rootRunId }; // cwd = 共用的树
  s.seed(rootRunId, [...memberRunEvents(member), { type: "run.lineage_closed" }]);
  s.seed("run_occ_lineage_member", memberRunEvents(member));
  const { plan } = await s.plan();
  assert.deepEqual(actionsOf(plan, rootRunId), ["remove_tree", "delete_branch"]);
});

test("占用门（计划）：占用判断不了 → 保留，归无法判定", async () => {
  const s = await scenario();
  const runId = "run_occ_unknown";
  const wt = s.wt(runId);
  s.seed(runId, cleanRunEvents({ repo: s.repo, wt, branch: `wao/${runId}` }));
  // 尚未终态又没有 run.started：它的工作目录证不了。
  s.seed("run_no_location", [{ type: "run.state_change", from: null, to: "running", reason: "spawned" }]);
  const { plan } = await s.plan();
  assert.deepEqual(keptAs(plan, runId), [["keep", "undeterminable", "occupancy_unprovable", undefined]]);
  assert.equal(plan.counts.byCategory.undeterminable, 1);
});

test("占用门（计划）：只有提交记录的运行按目标判——在别处不挡，在树里保留并带 runId，没有 cwd 判断不了", async () => {
  const s = await scenario();
  const runId = "run_occ_queued";
  const wt = s.wt(runId);
  s.seed(runId, cleanRunEvents({ repo: s.repo, wt, branch: `wao/${runId}` }));
  const planned = async (fields) => {
    s.seed("run_queued", submittedRunEvents(fields));
    return (await s.plan()).plan;
  };
  assert.deepEqual(actionsOf(await planned({ cwd: s.repo }), runId), ["remove_tree", "delete_branch"]);
  assert.deepEqual(keptAs(await planned({ cwd: join(wt, "sub") }), runId),
    [["keep", "running", "occupied_by_other_run", "run_queued"]]);
  assert.deepEqual(keptAs(await planned({}), runId),
    [["keep", "undeterminable", "occupancy_unprovable", undefined]]);
});

test("占用门（计划）：未启动的续接按根运行的位置判——根的位置在树里 → 保留，在别处 → 可删，根找不到 → 判断不了", async () => {
  const s = await scenario();
  const runId = "run_occ_cont";
  const wt = s.wt(runId);
  s.seed(runId, cleanRunEvents({ repo: s.repo, wt, branch: `wao/${runId}` }));
  s.seed("run_other_root", occupantRunEvents(join(wt, "sub"), { terminal: true }));
  s.seed("run_elsewhere", occupantRunEvents(join(s.repo, "elsewhere"), { terminal: true }));
  const planned = async (rootRunId) => {
    s.seed("run_queued", submittedRunEvents({ cwd: s.repo, continuation: true, parentRunId: rootRunId, rootRunId }));
    return (await s.plan()).plan;
  };
  assert.deepEqual(keptAs(await planned("run_other_root"), runId),
    [["keep", "running", "occupied_by_other_run", "run_queued"]]);
  assert.deepEqual(actionsOf(await planned("run_elsewhere"), runId), ["remove_tree", "delete_branch"]);
  s.seed("run_bare_root", [{ type: "run.state_change", from: null, to: "failed", reason: "seed" }]);
  for (const root of ["run_gone", "run_bare_root"]) { // 根找不到 / 根没有位置
    assert.deepEqual(keptAs(await planned(root), runId),
      [["keep", "undeterminable", "occupancy_unprovable", undefined]], root);
  }
  // 根的树就是目标：计划里线系门先一步保留；占用门自己也判占用。
  assert.deepEqual(actionsOf(await planned(runId), runId), ["keep"]);
  assert.deepEqual(createReclaimOccupancyGate(s.runDir)(runId, wt),
    { reason: "occupied_by_other_run", detail: "run_queued" });
});

test("占用门（计划）：整个运行库只收集一次，各树与空壳共用", async () => {
  const s = await scenario();
  for (const runId of ["run_occ_once_a", "run_occ_once_b"]) {
    s.seed(runId, cleanRunEvents({ repo: s.repo, wt: s.wt(runId), branch: `wao/${runId}` }));
  }
  const husk = join(s.repo, ".wao-worktrees", "run_occ_once_husk");
  mkdirSync(husk);
  s.seed("run_occ_once_husk", cleanRunEvents({ repo: s.repo, wt: husk, branch: "wao/run_occ_once_husk" }));
  const bystander = s.seed("run_bystander", occupantRunEvents(join(s.repo, "elsewhere")));
  // 占用扫描对每份转录同步头读一次：数旁观者被打开的次数就是扫了几遍。
  const fsCjs = require("node:fs");
  const realOpen = fsCjs.openSync;
  let opened = 0;
  fsCjs.openSync = (p, ...rest) => {
    if (resolve(String(p)) === resolve(bystander)) opened += 1;
    return realOpen(p, ...rest);
  };
  syncBuiltinESMExports();
  let plan;
  try {
    ({ plan } = await s.plan());
  } finally {
    fsCjs.openSync = realOpen;
    syncBuiltinESMExports();
  }
  assert.equal(plan.items.filter((i) => i.action === "remove_tree" || i.action === "rmdir_husk").length, 3,
    "夹具前提：三个目标都走到占用门");
  assert.equal(opened, 1);
});

test("占用门（计划）：内层树被占用 → 外层按嵌套保护保留；被占用的空壳目录也保留", async () => {
  const s = await scenario();
  const outer = s.wt("run_occ_outer");
  const inner = makeRunTreeIn(outer, "run_occ_inner");
  for (const [runId, wt] of [["run_occ_outer", outer], ["run_occ_inner", inner]]) {
    s.seed(runId, decidedRunEvents({
      repo: s.repo, wt, branch: `wao/${runId}`, baseCommit: s.mainCommit, decision: "accepted",
    }));
  }
  const husk = join(s.repo, ".wao-worktrees", "run_occ_husk");
  mkdirSync(husk);
  s.seed("run_occ_husk", cleanRunEvents({ repo: s.repo, wt: husk, branch: "wao/run_occ_husk" }));
  s.seed("run_user_inner", occupantRunEvents(inner));
  s.seed("run_user_husk", occupantRunEvents(husk));
  const { plan } = await s.plan();
  assert.deepEqual(keptAs(plan, "run_occ_inner"), [["keep", "running", "occupied_by_other_run", "run_user_inner"]]);
  assert.deepEqual(keptAs(plan, "run_occ_outer"), [["keep", "tree_protection", "has_kept_descendant", undefined]]);
  assert.deepEqual(keptAs(plan, "run_occ_husk"), [["keep", "running", "occupied_by_other_run", "run_user_husk"]]);
});

test("占用门（计划）：别的未终态运行 cwd 在会审谱系克隆里 → 该克隆保留并写占用者", async () => {
  const s = await scenario();
  const clone = await seedLineageClone(s, { agentId: "seat_a", runId: "run_occ_seat" });
  s.seed("run_occ_seat", lineageSeatEvents(fixedNow() - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000));
  s.seed("run_occupier", occupantRunEvents(join(clone.clonePath, "sub")));
  const { plan } = await s.plan();
  assert.deepEqual(
    plan.lineageClones.map((i) => [i.action, i.reason, i.detail]),
    [["keep", "occupied_by_other_run", "run_occupier"]],
  );
  assert.deepEqual(plan.counts.lineageClones, { keep: 1, reclaim: 0 });
});


// ── TD-493：计划阶段目录链接分类（只放行进本树内被忽略目录链接）──────────────

function seedAcceptedForLink(s, runId, wt) {
  s.seed(runId, decidedRunEvents({
    repo: s.repo, wt, branch: `wao/${runId}`, baseCommit: s.mainCommit, decision: "accepted",
  }));
}

function ignoreInPlanRepo(s, pattern) {
  appendFileSync(join(s.repo, ".git", "info", "exclude"), `\n${pattern}\n`, "utf8");
}

test("计划（TD-493）：本树内被忽略目录链接（pytest-current 形态，多个排序）→ 归 reclaim、记 inTreeIgnoredLinks 与 notes，CLI 标出且计划零改动", async () => {
  const s = await scenario();
  const wt = s.wt("run_plinkok");
  mkdirSync(join(wt, "tmp", "pytest-0"), { recursive: true });
  writeFileSync(join(wt, "tmp", "pytest-0", "out.txt"), "result\n", "utf8");
  ignoreInPlanRepo(s, "tmp/");
  for (const name of ["pytest-b", "pytest-a"]) {
    symlinkSync(join(wt, "tmp", "pytest-0"), join(wt, "tmp", name), "junction");
  }
  seedAcceptedForLink(s, "run_plinkok", wt);

  const outPath = join(s.base, "plan-links.json");
  const { plan } = await s.plan({ outPath });
  const tree = plan.items.find((i) => i.action === "remove_tree" && i.runId === "run_plinkok");
  assert.ok(tree, "本树内被忽略目录链接归回收");
  assert.equal(tree.category, "reclaim");
  assert.deepEqual(tree.inTreeIgnoredLinks, ["tmp/pytest-a", "tmp/pytest-b"]);
  assert.ok(tree.notes.some((n) => n.includes("2 个本树内被忽略目录链接") && n.includes("先摘链接再删树")));
  assert.ok(pathPresent(join(wt, "tmp", "pytest-a")) && pathPresent(join(wt, "tmp", "pytest-b")), "计划只读不摘链接");

  const logs = await captureLogs(() => worktreeCommand(
    ["reclaim", "--cwd", s.repo, "--out", join(s.base, "plan-links-cli.json"), "--run-dir", s.runDir],
    { runDir: s.runDir },
  ));
  assert.ok(
    logs.some((l) => l.includes("回收 run_plinkok") && l.includes("本树内被忽略目录链接 2 个") && l.includes("tmp/pytest-a")),
    `CLI 计划打印行标出链接：${logs.join(" | ")}`,
  );
});

test("计划（TD-493）：指向本树内但未忽略的目录链接 → tree_protection/tree_contains_junction，无 remove_tree，链接原样", async (t) => {
  const s = await scenario();
  const wt = s.wt("run_plinkun");
  mkdirSync(join(wt, "inner"), { recursive: true });
  writeFileSync(join(wt, "inner", "a.txt"), "a\n");
  const linkAbs = join(wt, "inner-link");
  try {
    symlinkSync(join(wt, "inner"), linkAbs, "junction");
  } catch {
    t.skip("此环境不允许创建 junction，无法构造");
    return;
  }
  seedAcceptedForLink(s, "run_plinkun", wt);
  const { plan } = await s.plan();
  const items = itemsOf(plan, "run_plinkun");
  assert.ok(items.every((i) => i.action === "keep"), "树与分支都不出删除项");
  assert.deepEqual([oneItem(plan, "run_plinkun").category, oneItem(plan, "run_plinkun").reason], [
    "tree_protection", "tree_contains_junction",
  ]);
  assert.ok(RECLAIM_KEEP_REASONS.includes("tree_contains_junction"), "保留理由在闭集内");
  assert.match(String(oneItem(plan, "run_plinkun").detail), /inner-link（link_not_ignored）/);
  assert.ok(pathPresent(linkAbs), "链接原样保留");
});

test("计划（TD-493）：悬空被忽略目录链接与指向树根的自环链接 → 均按 tree_contains_junction 保留", async (t) => {
  const s = await scenario();
  const wtD = s.wt("run_pldang");
  mkdirSync(join(wtD, "tmp"), { recursive: true });
  ignoreInPlanRepo(s, "tmp/");
  const dangAbs = join(wtD, "tmp", "pytest-current");
  const wtSelf = s.wt("run_plself");
  const selfAbs = join(wtSelf, "node_modules", "self-loop");
  mkdirSync(join(wtSelf, "node_modules"), { recursive: true });
  try {
    symlinkSync(join(wtD, "tmp", "missing"), dangAbs, "junction");
    symlinkSync(wtSelf, selfAbs, "junction");
  } catch {
    t.skip("此环境不允许创建 junction，无法构造");
    return;
  }
  seedAcceptedForLink(s, "run_pldang", wtD);
  seedAcceptedForLink(s, "run_plself", wtSelf);
  const { plan } = await s.plan();

  const dangItem = oneItem(plan, "run_pldang");
  assert.deepEqual([dangItem.action, dangItem.category, dangItem.reason], ["keep", "tree_protection", "tree_contains_junction"]);
  assert.match(String(dangItem.detail), /dangling:/);
  assert.ok(pathPresent(dangAbs));

  const selfItem = oneItem(plan, "run_plself");
  assert.deepEqual([selfItem.action, selfItem.category, selfItem.reason], ["keep", "tree_protection", "tree_contains_junction"]);
  assert.match(String(selfItem.detail), /link_target_outside_tree/);
  assert.ok(pathPresent(selfAbs));
});

test("计划（TD-493）：内层在册嵌套树有树外链接被保留 → 外层树计划即触发 has_kept_descendant", async (t) => {
  const s = await scenario();
  const outer = s.wt("run_plout");
  const inner = join(outer, ".wao-worktrees", "run_plin");
  git(["worktree", "add", inner, "-b", "wao/run_plin"], s.repo);
  const { outside } = (() => {
    const dir = join(s.base, "outside-for-inner");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "keep.txt"), "outside\n");
    return { outside: dir };
  })();
  try {
    symlinkSync(outside, join(inner, "linkdir"), "junction");
  } catch {
    t.skip("此环境不允许创建 junction，无法构造");
    return;
  }
  seedAcceptedForLink(s, "run_plout", outer);
  seedAcceptedForLink(s, "run_plin", inner);
  const { plan } = await s.plan();
  assert.deepEqual([oneItem(plan, "run_plin").category, oneItem(plan, "run_plin").reason], [
    "tree_protection", "tree_contains_junction",
  ]);
  assert.deepEqual([oneItem(plan, "run_plout").category, oneItem(plan, "run_plout").reason], [
    "tree_protection", "has_kept_descendant",
  ]);
  assert.ok(existsSync(join(outside, "keep.txt")));
});

test("计划（TD-493 续修）：core.ignoreCase 下受控大写目录 TRACKED 在索引中、exclude 写 tracked/，磁盘小写 tracked 链接 → 计划判 tree_contains_junction（link_conflicts_tracked_index）", async (t) => {
  if (process.platform !== "win32") {
    t.skip("大小写折叠冲突在 Windows（core.ignoreCase=true）上真实构造");
    return;
  }
  const s = await scenario();
  const wt = s.wt("run_caseidx");
  mkdirSync(join(wt, "TRACKED"), { recursive: true });
  commitIn(wt, "TRACKED/a.txt", "tracked\n");
  ignoreInPlanRepo(s, "tracked/");
  mkdirSync(join(wt, "node_modules", "inside-target"), { recursive: true });
  writeFileSync(join(wt, "node_modules", "inside-target", "a.txt"), "tracked\n", "utf8");
  rmSync(join(wt, "TRACKED"), { recursive: true, force: true });
  const linkAbs = join(wt, "tracked");
  try {
    symlinkSync(join(wt, "node_modules", "inside-target"), linkAbs, "junction");
  } catch {
    t.skip("此环境不允许创建 junction，无法构造");
    return;
  }
  seedAcceptedForLink(s, "run_caseidx", wt);
  const { plan } = await s.plan();
  const item = oneItem(plan, "run_caseidx");
  assert.deepEqual([item.action, item.category, item.reason], ["keep", "tree_protection", "tree_contains_junction"]);
  assert.match(String(item.detail), /link_conflicts_tracked_index/);
  assert.ok(pathPresent(linkAbs) && lstatSync(linkAbs).isSymbolicLink(), "链接未被摘除");
  assert.ok(!plan.items.some((i) => i.runId === "run_caseidx" && i.action !== "keep"));
});
