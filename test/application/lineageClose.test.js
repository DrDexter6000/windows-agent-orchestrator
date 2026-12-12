// test/application/lineageClose.test.js——TD-254（决定 0058）线系闭合出口。
// 真 git 树全链：dry-run→apply（释放+分支保留+dirty 审计）→补偿重试（closed≠released）。
//
// 形状纪律（TD-255 修复）：断言必须住在 test() 块内。零 test() 的顶层脚本文件在
// `node --test` 下 exit 0（单跑判 pass），但 reporter 只为"子测试事件"建 suite——
// 波内永远 missing（canonical-test.mjs mapReportToFiles）。夹具构建一并住进
// test()（会审补充：顶层构建抛错时 finally 不罩、临时仓泄漏）。构建用的
// execSync 本身隐含"命令必须成功"的断言（失败即抛），但它不构成对 WAO 行为
// 的主张——行为主张全部由显式断言承担。
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync, execSync, spawn } from "node:child_process";
import {
  closeRunLineage,
  enumerateLineageMembers,
  isTreeHeadDrifted,
  lineageMemberFiles,
  lineageRootFromEvents,
  withLineageRootLock,
} from "../../src/application/lineageClose.js";
import { readTranscript } from "../../src/transcript.js";

test("TD-254 冒烟：合成线系 dry-run→apply→补偿重试全链（真 git 树）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-smoke-"));
  try {
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    execSync("git init -q && git config user.email t@t && git config user.name t", { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "a.txt"), "a\n");
    execSync("git add . && git commit -qm init", { cwd: repo, stdio: "ignore" });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    // 根线系树：wao/run_root 分支 @ base（未打包成员 HEAD 证明=baseCommit）
    const wt = join(repo, ".wao-worktrees", "run_root1");
    execSync(`git worktree add -b wao/run_root1 "${wt}" ${base}`, { cwd: repo, stdio: "ignore" });
    // 根转录
    const rootJsonl = [
      { type: "run.started", runId: "run_root1", agentId: "sol", backend: "codex", worktreePath: wt, cwd: repo, delivery: { baseCommit: base }, seq: 1 },
      { type: "run.session_reuse", runId: "run_root1", rootRunId: "run_root1", mode: "run_lineage", turn: "first", seq: 2 },
      { type: "run.state_change", runId: "run_root1", to: "completed", seq: 3 },
      { type: "run.cleanup_done", runId: "run_root1", seq: 4 },
    ];
    writeFileSync(join(runDir, "run_root1.jsonl"), rootJsonl.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

    const dry = await closeRunLineage({ runId: "run_root1", runDir, reasonText: "smoke 放弃", apply: false });
    assert.equal(dry.rootRunId, "run_root1");
    assert.deepEqual(dry.worktrees.map((w) => w.outcome), ["planned"]);
    const app = await closeRunLineage({ runId: "run_root1", runDir, reasonText: "smoke 放弃：验证线系闭合出口全链", apply: true });
    assert.equal(app.closedNow, true);
    assert.deepEqual(app.worktrees.map((w) => w.outcome), ["released"]);
    assert.deepEqual(app.branchesKept, ["wao/run_root1"], "分支保留（0035 S5 偏离在案）");
    // 补偿重试（closed≠released）
    const retry = await closeRunLineage({ runId: "run_root1", runDir, reasonText: "retry", apply: true });
    assert.equal(retry.alreadyClosed, true, "closed≠released：重入=补偿重试");
    assert.deepEqual(retry.worktrees.map((w) => w.outcome), ["already_gone"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// continueRun 的 lineage_closed 拒绝由真业务 dogfood 验证（合成夹具过不了 claim 信封）。

// TD-256 修复钉（opus/sol 会审双实锤）：占用门旧查 join(runDir,".wao","session-reuse")
// ——不存在的目录，门从未触发。真槽位是 runDir/.session-reuse 与 runDir/.lineage-reuse。
test("TD-256: 占用门真路径——新鲜槽条目（.session-reuse/.lineage-reuse）拒 lineage_busy；陈旧不堵", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-slot-"));
  try {
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    const events = [
      { type: "run.started", runId: "run_slot1", agentId: "sol", backend: "codex", worktreePath: join(repo, "wt"), cwd: repo, seq: 1 },
      { type: "run.state_change", runId: "run_slot1", to: "completed", seq: 2 },
      { type: "run.cleanup_done", runId: "run_slot1", seq: 3 },
    ];
    writeFileSync(join(runDir, "run_slot1.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const writeSlot = (dir, entry) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "abc123.json"), JSON.stringify(entry), "utf8");
    };
    // 新鲜 .session-reuse 槽 → 拒
    writeSlot(join(runDir, ".session-reuse"), { runId: "run_slot1", updatedAt: Date.now() });
    let r = await closeRunLineage({ runId: "run_slot1", runDir, reasonText: "占用门钉", apply: false });
    assert.equal(r.refuse, "lineage_busy");
    assert.equal(r.busyRunId, "run_slot1");
    assert.ok(String(r.slotDir).endsWith(".session-reuse"), `slotDir 如实上报：${r.slotDir}`);
    // 换 .lineage-reuse 新鲜槽 → 同样拒
    rmSync(join(runDir, ".session-reuse"), { recursive: true, force: true });
    writeSlot(join(runDir, ".lineage-reuse"), { runId: "run_slot1", updatedAt: Date.now() });
    r = await closeRunLineage({ runId: "run_slot1", runDir, reasonText: "占用门钉", apply: false });
    assert.equal(r.refuse, "lineage_busy", ".lineage-reuse 同款占用");
    // 陈旧槽（>SLOT_RECENT_MS=300s）→ 不堵（观察门只罩新鲜窗口）
    writeSlot(join(runDir, ".lineage-reuse"), { runId: "run_slot1", updatedAt: Date.now() - 400_000 });
    r = await closeRunLineage({ runId: "run_slot1", runDir, reasonText: "占用门钉", apply: false });
    assert.equal(r.refuse, undefined, `陈旧槽不堵（got ${JSON.stringify(r).slice(0, 120)}）`);
    assert.equal(r.rootRunId, "run_slot1");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── worktree reclaim 批扩展：成员枚举并进归档面 + 槽目录判定导出共用 ──

test("成员枚举含归档面：runs-archive/<yyyy-mm>/ 里的线系成员被算进来（释放面覆盖它）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-arch-"));
  try {
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    execSync("git init -q && git config user.email t@t && git config user.name t", { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "a.txt"), "a\n");
    execSync("git add . && git commit -qm init", { cwd: repo, stdio: "ignore" });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const wt = join(repo, ".wao-worktrees", "run_root9");
    execSync(`git worktree add -b wao/run_root9 "${wt}" ${base}`, { cwd: repo, stdio: "ignore" });
    // 根转录在 runs/；成员转录只在归档里（按龄归档、线系未闭合的形态）。
    writeFileSync(join(runDir, "run_root9.jsonl"), [
      { type: "run.started", runId: "run_root9", agentId: "sol", backend: "codex", worktreePath: wt, cwd: repo, delivery: { baseCommit: base }, seq: 1 },
      { type: "run.state_change", runId: "run_root9", to: "completed", seq: 2 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const archiveDir = join(repo, "runs-archive", "2026-09");
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(join(archiveDir, "run_mem9.jsonl"), [
      { type: "run.session_reuse", runId: "run_mem9", rootRunId: "run_root9", mode: "run_lineage", turn: "resume", seq: 1 },
      { type: "run.state_change", runId: "run_mem9", to: "completed", seq: 2 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const dry = await closeRunLineage({ runId: "run_root9", runDir, reasonText: "归档成员钉", apply: false });
    assert.deepEqual(
      dry.members.map((m) => m.runId).sort(),
      ["run_mem9", "run_root9"],
      "归档转录里的成员必须被枚举（否则闭合面漏掉它）",
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("lineageSlotClaimBusy 导出：成员新鲜认领 busy、非成员/陈旧不堵", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-slotx-"));
  try {
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    const slotDir = join(runDir, ".lineage-reuse");
    mkdirSync(slotDir, { recursive: true });
    const now = 1_000_000;
    writeFileSync(join(slotDir, "k.json"), JSON.stringify({ runId: "run_m", updatedAt: now - 1000 }), "utf8");
    const { lineageSlotClaimBusy } = await import("../../src/application/lineageClose.js");
    const busy = await lineageSlotClaimBusy(runDir, new Set(["run_m"]), { nowMs: () => now });
    assert.equal(busy.busy, true);
    assert.equal(busy.busyRunId, "run_m");
    const otherMember = await lineageSlotClaimBusy(runDir, new Set(["run_z"]), { nowMs: () => now });
    assert.equal(otherMember.busy, false, "非成员认领不堵");
    const stale = await lineageSlotClaimBusy(runDir, new Set(["run_m"]), { nowMs: () => now + 400_000 });
    assert.equal(stale.busy, false, "陈旧认领不堵");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── TD-338 修复钉：传入子运行 id 时，闭合事实必须读写根运行自己的转录 ──
// 旧缺陷：rootRunId 推导正确，但 rootPath 没跟着换——run.lineage_closed 追加进
// 子运行转录，而续修门（runContinue 读根转录）与回收计划（worktreeReclaim 读根
// 转录）都看不到，线系实际没关。续修资格断言用 runContinue 的
// deliveryContinuableHint（同一闭态判定 SSOT：根是别的 run 时读根转录）。
test("TD-338: 子运行 id close——run.lineage_closed 落根转录、子转录不增行，续修资格读到已关闭", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-child-"));
  try {
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    execSync("git init -q && git config user.email t@t && git config user.name t", { cwd: repo, stdio: "ignore" });
    writeFileSync(join(repo, "a.txt"), "a\n");
    execSync("git add . && git commit -qm init", { cwd: repo, stdio: "ignore" });
    const base = execSync("git rev-parse HEAD", { cwd: repo, encoding: "utf8" }).trim();
    const wt = join(repo, ".wao-worktrees", "run_root2");
    execSync(`git worktree add -b wao/run_root2 "${wt}" ${base}`, { cwd: repo, stdio: "ignore" });
    const rootFile = join(runDir, "run_root2.jsonl");
    writeFileSync(rootFile, [
      { type: "run.started", runId: "run_root2", agentId: "sol", backend: "codex", worktreePath: wt, cwd: repo, delivery: { baseCommit: base }, seq: 1 },
      { type: "run.session_reuse", runId: "run_root2", rootRunId: "run_root2", mode: "run_lineage", turn: "first", seq: 2 },
      { type: "run.state_change", runId: "run_root2", to: "completed", seq: 3 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const childFile = join(runDir, "run_child2.jsonl");
    writeFileSync(childFile, [
      { type: "run.started", runId: "run_child2", agentId: "sol", backend: "codex", worktreePath: null, cwd: repo, seq: 1 },
      { type: "run.session_reuse", runId: "run_child2", rootRunId: "run_root2", mode: "run_lineage", turn: "resume", seq: 2 },
      { type: "run.state_change", runId: "run_child2", to: "failed", seq: 3 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const childBefore = readFileSync(childFile, "utf8");

    // 续修资格（根是别的 run → 读根转录判闭态）：闭合前可续。
    const { deliveryContinuableHint } = await import("../../src/application/runContinue.js");
    const { readTranscript } = await import("../../src/transcript.js");
    assert.equal(
      await deliveryContinuableHint({ events: await readTranscript(childFile), runId: "run_child2", runDir }),
      true,
      "闭合前：根转录无 run.lineage_closed，线系未关",
    );

    const dry = await closeRunLineage({ runId: "run_child2", runDir, reasonText: "TD-338 子 id 闭合", apply: false });
    assert.equal(dry.rootRunId, "run_root2", "从子转录推导出根 id");
    assert.equal(dry.requestedRunId, "run_child2", "干跑报出实际请求的是子 id");
    assert.equal(dry.alreadyClosed, false, "闭态读的是根转录");
    assert.deepEqual(dry.worktrees.map((w) => w.outcome), ["planned"]);

    const app = await closeRunLineage({ runId: "run_child2", runDir, reasonText: "TD-338 子 id 闭合：事实必须落根转录", apply: true });
    assert.equal(app.closedNow, true);
    assert.equal(app.rootRunId, "run_root2");
    assert.equal(app.requestedRunId, "run_child2");
    assert.deepEqual(app.worktrees.map((w) => w.outcome), ["released"]);

    // 闭合事实在根转录里（信封绑定 rootRunId）……
    const rootAfter = await readTranscript(rootFile);
    const closedFacts = rootAfter.filter((e) => e && e.type === "run.lineage_closed");
    assert.equal(closedFacts.length, 1, "run.lineage_closed 恰一条");
    assert.equal(closedFacts[0].runId, "run_root2", "事实信封绑定根 run");
    // ……子运行转录逐字节不变（不增行）。
    assert.equal(readFileSync(childFile, "utf8"), childBefore, "子转录不被追加");

    // 续修资格读到已关闭（读根转录）。
    assert.equal(
      await deliveryContinuableHint({ events: await readTranscript(childFile), runId: "run_child2", runDir }),
      false,
      "闭合后：根转录 bound run.lineage_closed 在场，线系已关",
    );

    // 传根 id：结果不带 requestedRunId（行为逐字节不变钉），且能看到已闭合。
    const dryRoot = await closeRunLineage({ runId: "run_root2", runDir, reasonText: "根 id 重入干跑", apply: false });
    assert.equal(dryRoot.requestedRunId, undefined, "根 id 干跑不出现 requestedRunId");
    assert.equal(dryRoot.alreadyClosed, true, "根转录里的闭态被看到");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ── TD-375：头指针漂移与 worktree reclaim 第 7 门同一判定（isTreeHeadDrifted）──
// 旧口径要求树 HEAD 等于成员的交付提交（没打包时等于基点提交）：分支在交付之后又被
// 推进过，HEAD 等于分支 tip 却不等于交付提交，树被误留。新口径：树在 wao/<m> 上且
// HEAD 等于这条分支此刻的 tip 才放——提交都在分支上（lineage-close 从不删分支），
// 释放树不丢提交。worktree reclaim 一侧的同形态对照见 worktreeReclaim.test.js。

/**
 * 单成员线系夹具：真 git 树 wao/<runId> 在 base 上，先提交交付提交 D，交付之后分支
 * 又前进到 E（树 HEAD = 分支 tip = E ≠ D）。转录写明 D 为交付提交。
 */
function advancedBranchFixture(prefix, runId, { withDelivery = true, withBase = true } = {}) {
  const repo = mkdtempSync(join(tmpdir(), prefix));
  const runDir = join(repo, "runs");
  mkdirSync(runDir, { recursive: true });
  const sh = (cmd, cwd = repo) => execSync(cmd, { cwd, stdio: "ignore" });
  const out = (cmd, cwd = repo) => execSync(cmd, { cwd, encoding: "utf8" }).trim();
  sh("git init -q && git config user.email t@t && git config user.name t");
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh("git add . && git commit -qm init");
  const base = out("git rev-parse HEAD");
  const wt = join(repo, ".wao-worktrees", runId);
  sh(`git worktree add -b wao/${runId} "${wt}" ${base}`);
  writeFileSync(join(wt, "delivered.txt"), "d\n");
  sh("git add . && git commit -qm delivered", wt);
  const delivered = out("git rev-parse HEAD", wt);
  writeFileSync(join(wt, "after.txt"), "e\n");
  sh("git add . && git commit -qm after-delivery", wt);
  const tip = out("git rev-parse HEAD", wt);
  writeFileSync(join(runDir, `${runId}.jsonl`), [
    {
      type: "run.started", runId, agentId: "sol", backend: "codex", worktreePath: wt, cwd: repo,
      ...(withBase ? { delivery: { baseCommit: base } } : {}), seq: 1,
    },
    ...(withDelivery ? [{ type: "run.delivery_created", runId, delivery: { deliveryCommit: delivered }, seq: 2 }] : []),
    { type: "run.state_change", runId, to: "completed", seq: 3 },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  return { repo, runDir, wt, base, delivered, tip, sh, out };
}

const realGitRev = (path, args) => execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();

test("TD-375: isTreeHeadDrifted 判定表——只有在自己分支上且 HEAD=tip 才没漂移", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const base = { runId: "run_x", treeBranch: "wao/run_x", treeHead: A, branchTip: A };
  assert.equal(isTreeHeadDrifted(base), false, "自己的分支、HEAD=tip");
  assert.equal(isTreeHeadDrifted({ ...base, treeBranch: "refs/heads/wao/run_x" }), false, "完整引用名写法同样认");
  assert.equal(isTreeHeadDrifted({ ...base, treeHead: A.toUpperCase() }), false, "哈希大小写不敏感");
  assert.equal(isTreeHeadDrifted({ ...base, treeHead: B }), true, "HEAD 不在 tip 上");
  assert.equal(isTreeHeadDrifted({ ...base, treeBranch: "HEAD" }), true, "detached HEAD（abbrev-ref 给 HEAD）");
  assert.equal(isTreeHeadDrifted({ ...base, treeBranch: "main" }), true, "在别的分支上");
  assert.equal(isTreeHeadDrifted({ ...base, treeBranch: "wao/run_y" }), true, "在另一个运行的分支上");
  assert.equal(isTreeHeadDrifted({ ...base, branchTip: null }), true, "tip 读不出：证明不了就不放");
  assert.equal(isTreeHeadDrifted({ ...base, branchTip: "" }), true);
  assert.equal(isTreeHeadDrifted({ ...base, treeHead: "" }), true, "HEAD 读不出同样不放");
});

test("TD-375: lineage-close——分支在交付之后被推进（HEAD=分支 tip≠交付提交）→ 释放树、分支保留且提交还在", async () => {
  const fx = advancedBranchFixture("lc-adv-", "run_adv1");
  try {
    assert.notEqual(fx.tip, fx.delivered, "前置：HEAD 不等于交付提交");
    const r = await closeRunLineage({ runId: "run_adv1", runDir: fx.runDir, reasonText: "TD-375 分支已推进", apply: true });
    assert.deepEqual(r.worktrees.map((w) => w.outcome), ["released"], JSON.stringify(r.worktrees));
    assert.ok(!existsSync(fx.wt), "树已释放");
    assert.deepEqual(r.branchesKept, ["wao/run_adv1"]);
    assert.equal(fx.out("git rev-parse refs/heads/wao/run_adv1"), fx.tip, "分支保留，tip 不变——树上的提交都在分支上");
  } finally {
    rmSync(fx.repo, { recursive: true, force: true });
  }
});

test("TD-375: lineage-close——既没有交付提交也没有基点提交的非交付谱系树，在自己分支 tip 上 → 释放树、分支保留", async () => {
  // 新口径下的行为变化（决定 0060 当时写的是"这类树 tip 门必 skipped_head_drift、只记账"，
  // Lead 会去追记）：旧口径要求 HEAD 等于交付/基点提交，两者都没有时 expected 为空、永远
  // 判漂移；现在只看 HEAD 是否在自己分支的 tip 上——提交都在分支上，释放树不丢提交。
  const fx = advancedBranchFixture("lc-nodeliv-", "run_nodeliv1", { withDelivery: false, withBase: false });
  try {
    const r = await closeRunLineage({ runId: "run_nodeliv1", runDir: fx.runDir, reasonText: "TD-375 无交付无基点", apply: true });
    assert.deepEqual(r.worktrees.map((w) => w.outcome), ["released"], JSON.stringify(r.worktrees));
    assert.ok(!existsSync(fx.wt), "树已释放");
    assert.deepEqual(r.branchesKept, ["wao/run_nodeliv1"]);
    assert.equal(fx.out("git rev-parse refs/heads/wao/run_nodeliv1"), fx.tip, "分支保留，tip 不变");
  } finally {
    rmSync(fx.repo, { recursive: true, force: true });
  }
});

test("TD-375: lineage-close——detached HEAD / 在别的分支上 → 留树（树上的提交可能没有分支引用）", async () => {
  const shapes = [
    { name: "detached 在 tip 上", expectBranch: "HEAD", setup: (fx) => fx.sh("git checkout -q --detach", fx.wt) },
    {
      name: "detached + 只在这里的新提交",
      expectBranch: "HEAD",
      setup: (fx) => {
        fx.sh("git checkout -q --detach", fx.wt);
        writeFileSync(join(fx.wt, "only-here.txt"), "x\n");
        fx.sh("git add . && git commit -qm only-here", fx.wt);
      },
    },
    { name: "在别的分支上", expectBranch: "scratch-branch", setup: (fx) => fx.sh("git checkout -q -b scratch-branch", fx.wt) },
  ];
  for (const shape of shapes) {
    const fx = advancedBranchFixture("lc-keep-", "run_keep1");
    try {
      shape.setup(fx);
      const headBefore = fx.out("git rev-parse HEAD", fx.wt);
      const r = await closeRunLineage({ runId: "run_keep1", runDir: fx.runDir, reasonText: "TD-375 应留树", apply: true });
      assert.deepEqual(r.worktrees.map((w) => w.outcome), ["skipped_not_tip"], `${shape.name}: ${JSON.stringify(r.worktrees)}`);
      assert.equal(r.worktrees[0].branch, shape.expectBranch, shape.name);
      assert.ok(existsSync(fx.wt), `${shape.name}: 树必须还在`);
      assert.equal(fx.out("git rev-parse HEAD", fx.wt), headBefore, `${shape.name}: HEAD 不动`);
      assert.equal(fx.out("git rev-parse refs/heads/wao/run_keep1"), fx.tip, `${shape.name}: 分支不动`);
    } finally {
      rmSync(fx.repo, { recursive: true, force: true });
    }
  }
});

test("TD-375: lineage-close——HEAD 与分支 tip 读到不一致、或 tip 读不出 → skipped_head_drift 留树", async () => {
  // 附着在自己分支上时 HEAD 就是分支引用，两次读之间被并发改动才会不一致；用 gitRev 缝
  // 复现这个形态（分支 tip 那一次读回别的值 / 读失败）。
  const fx = advancedBranchFixture("lc-drift-", "run_drift1");
  try {
    const tipRef = "refs/heads/wao/run_drift1";
    const moved = await closeRunLineage({
      runId: "run_drift1", runDir: fx.runDir, reasonText: "TD-375 tip 读到别的值", apply: true,
      gitRev: (p, args) => (args[0] === "rev-parse" && args[1] === tipRef ? fx.base : realGitRev(p, args)),
    });
    assert.deepEqual(moved.worktrees.map((w) => w.outcome), ["skipped_head_drift"], JSON.stringify(moved.worktrees));
    assert.equal(moved.worktrees[0].head, fx.tip);
    assert.equal(moved.worktrees[0].expected, fx.base, "expected 现在是分支 tip（旧口径是交付/基点提交）");
    assert.deepEqual(moved.branchesKept, ["wao/run_drift1"]);
    assert.ok(existsSync(fx.wt), "树还在");

    // 已闭合重入 = 补偿重试释放；这次 tip 读失败 → 同样留树。
    const unreadable = await closeRunLineage({
      runId: "run_drift1", runDir: fx.runDir, reasonText: "retry", apply: true,
      gitRev: (p, args) => {
        if (args[0] === "rev-parse" && args[1] === tipRef) throw new Error("injected: tip unreadable");
        return realGitRev(p, args);
      },
    });
    assert.equal(unreadable.alreadyClosed, true);
    assert.deepEqual(unreadable.worktrees.map((w) => w.outcome), ["skipped_head_drift"], JSON.stringify(unreadable.worktrees));
    assert.equal(unreadable.worktrees[0].expected, null);
    assert.ok(existsSync(fx.wt), "tip 读不出时树还在");
  } finally {
    rmSync(fx.repo, { recursive: true, force: true });
  }
});

test("TD-338: 子运行 id close——根转录缺失 → root_missing 拒绝（不往读不回来的地方写事实）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-childmiss-"));
  try {
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    // 只有子转录指向一个不存在的根；成员枚举也找不到根。
    writeFileSync(join(runDir, "run_orphan3.jsonl"), [
      { type: "run.started", runId: "run_orphan3", agentId: "sol", backend: "codex", seq: 1 },
      { type: "run.session_reuse", runId: "run_orphan3", rootRunId: "run_ghost3", mode: "run_lineage", turn: "resume", seq: 2 },
      { type: "run.state_change", runId: "run_orphan3", to: "completed", seq: 3 },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    const r = await closeRunLineage({ runId: "run_orphan3", runDir, reasonText: "根缺失钉", apply: false });
    assert.equal(r.refuse, "root_missing");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ===== TD-398: 线系根锁 = 命名管道独占锁（进程一死由系统放锁）=====

const lockSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitForChildOutput(handle, tag, ms = 20_000) {
  const end = Date.now() + ms;
  while (!handle.output().includes(tag)) {
    if (Date.now() > end) throw new Error(`timed out waiting for child output ${tag}`);
    await lockSleep(25);
  }
}

async function killLockChild(handle) {
  if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill();
  await handle.done;
}

/** 子进程：持有这个线系根锁，打印 "in" 后一直持有到被杀。 */
function startLineageLockHolder(runDir, rootRunId, holdMs) {
  const moduleUrl = pathToFileURL(join(process.cwd(), "src", "application", "lineageClose.js")).href;
  const script = `
    const { withLineageRootLock } = await import(${JSON.stringify(moduleUrl)});
    await withLineageRootLock(process.argv[1], process.argv[2], async () => {
      console.log("in");
      await new Promise((r) => setTimeout(r, Number(process.argv[3])));
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, runDir, rootRunId, String(holdMs)], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = new Promise((resolve) => child.on("close", () => resolve(out)));
  return { child, done, output: () => out };
}

test("TD-398: 线系根锁跨进程——持有者活着时按 30 秒预算超时（旧实现 600 秒后按年龄接管）；被杀后立刻放行", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-lock-"));
  const runDir = join(repo, "runs");
  mkdirSync(runDir, { recursive: true });
  const holder = startLineageLockHolder(runDir, "run_lock_root", 120_000);
  try {
    await waitForChildOutput(holder, "in");
    const started = Date.now();
    await assert.rejects(
      () => withLineageRootLock(runDir, "run_lock_root", async () => {}),
      (error) => {
        assert.equal(error.message, "lineageClose: root lock timeout (run_lock_root)",
          "等待超时文案保持不变");
        assert.equal(error.cause?.code, "EXCLUSIVE_LOCK_TIMEOUT", "超时来自管道锁");
        return true;
      },
    );
    const elapsed = Date.now() - started;
    assert.ok(elapsed >= 29_000, `等满 30 秒预算才报错（实际 ${elapsed}ms）`);
    assert.ok(elapsed < 40_000, `超时有上界（实际 ${elapsed}ms）`);
  } finally {
    await killLockChild(holder);
  }
  try {
    const started = Date.now();
    let ran = false;
    await withLineageRootLock(runDir, "run_lock_root", async () => { ran = true; });
    const elapsed = Date.now() - started;
    assert.equal(ran, true, "持有者一死：立即进入临界区");
    assert.ok(elapsed < 2_000, `不必等任何陈旧界（实际 ${elapsed}ms，远小于 600 秒）`);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

// ===== 第 270b 批：线系成员枚举先按原始字节预筛候选，再解析 =====
// 预筛（文件名是根 / 原文含根 runId / 原文读不出 → 保留）必须与全量枚举给出同一份
// 成员集与同一拒绝码；不含根 id 的转录不该被解析。

const B270_TS = "2026-01-01T00:00:00.000Z";

function b270Seed(runDir, runId, events) {
  writeFileSync(
    join(runDir, `${runId}.jsonl`),
    events.map((e, i) => JSON.stringify({ runId, agentId: "sol", seq: i + 1, ts: B270_TS, ...e })).join("\n") + "\n",
    "utf8",
  );
}

function b270Root(runId) {
  return [
    { type: "run.started" },
    { type: "run.session_reuse", rootRunId: runId, mode: "run_lineage", turn: "first" },
    { type: "run.state_change", to: "completed", reason: "done" },
  ];
}

function b270Child(runId, rootRunId, terminal = "failed") {
  return [
    { type: "run.background_submitted", continuation: true, parentRunId: rootRunId, rootRunId },
    { type: "run.session_reuse", rootRunId, mode: "run_lineage", turn: "resume" },
    { type: "run.state_change", to: terminal, reason: "done" },
  ];
}

const memberRows = (members) => members.map((m) => ({ runId: m.runId, state: m.state }))
  .sort((a, b) => (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));

test("B270 close: 预筛与全量枚举成员集 / 拒绝码一致（普通链、子运行 id、孪生状态不一致、一份读不出）", async () => {
  const scenarios = [
    {
      name: "普通链",
      seed: (runDir) => {
        b270Seed(runDir, "run_root", b270Root("run_root"));
        b270Seed(runDir, "run_child", b270Child("run_child", "run_root"));
        b270Seed(runDir, "run_unrelated", [{ type: "run.state_change", to: "completed", reason: "done" }]);
      },
    },
    {
      name: "子运行 id 传入",
      callRunId: "run_child",
      seed: (runDir) => {
        b270Seed(runDir, "run_root", b270Root("run_root"));
        b270Seed(runDir, "run_child", b270Child("run_child", "run_root"));
      },
    },
    {
      name: "孪生状态不一致",
      seed: (runDir) => {
        b270Seed(runDir, "run_root", b270Root("run_root"));
        b270Seed(runDir, "run_child", b270Child("run_child", "run_root", "failed"));
        const bucket = join(runDir, "projects", "shop-aaaaaaa1");
        mkdirSync(bucket, { recursive: true });
        b270Seed(bucket, "run_child", b270Child("run_child", "run_root", "completed"));
      },
    },
    {
      name: "一份转录读不出（目录顶着 .jsonl 名）",
      seed: (runDir) => {
        b270Seed(runDir, "run_root", b270Root("run_root"));
        b270Seed(runDir, "run_child", b270Child("run_child", "run_root"));
        mkdirSync(join(runDir, "run_broken.jsonl"));
      },
    },
    {
      name: "成员转录损坏但原文提到根（预筛保留 → 解析失败照旧拒绝）",
      seed: (runDir) => {
        b270Seed(runDir, "run_root", b270Root("run_root"));
        writeFileSync(
          join(runDir, "run_child.jsonl"),
          `{"type":"run.session_reuse","runId":"run_child","rootRunId":"run_root"}\n{ not jsonl\n`,
          "utf8",
        );
      },
    },
  ];
  for (const scenario of scenarios) {
    const repo = mkdtempSync(join(tmpdir(), "lc-b270-prefilter-"));
    const runDir = join(repo, "runs");
    mkdirSync(runDir, { recursive: true });
    try {
      scenario.seed(runDir);
      const callRunId = scenario.callRunId ?? "run_root";
      const callEvents = await readTranscript(join(runDir, `${callRunId}.jsonl`));
      const rootRunId = lineageRootFromEvents(callEvents, callRunId) ?? callRunId;
      // 全量枚举（预筛前的原口径）：这一份就是"结果必须一致"的参照。
      const full = await enumerateLineageMembers(rootRunId, lineageMemberFiles(runDir).files);
      const closed = await closeRunLineage({ runId: callRunId, runDir, reasonText: "B270 预筛一致钉", apply: false });
      if (full.refuse !== undefined) {
        assert.equal(closed.refuse, full.refuse, `${scenario.name}: 拒绝码一致`);
      } else {
        assert.equal(closed.refuse, undefined, `${scenario.name}: 不该拒绝：${JSON.stringify(closed)}`);
        assert.deepEqual(memberRows(closed.members), memberRows(full.members), `${scenario.name}: 成员集一致`);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

test("B270 close: 不含根 id 的转录不被解析（计数桩）", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-b270-count-"));
  const runDir = join(repo, "runs");
  mkdirSync(runDir, { recursive: true });
  try {
    b270Seed(runDir, "run_root", b270Root("run_root"));
    b270Seed(runDir, "run_child", b270Child("run_child", "run_root"));
    for (let i = 0; i < 6; i += 1) {
      b270Seed(runDir, `run_plain_${i}`, [{ type: "run.state_change", to: "completed", reason: "done" }]);
    }
    // 归档面里也放一份无关转录：预筛只看字节，不解析。
    const archiveDir = join(repo, "runs-archive", "2026-01");
    mkdirSync(archiveDir, { recursive: true });
    b270Seed(archiveDir, "run_archived_plain", [{ type: "run.state_change", to: "completed", reason: "done" }]);

    const parsed = [];
    const result = await closeRunLineage({
      runId: "run_root",
      runDir,
      reasonText: "B270 只解析候选",
      apply: false,
      readTranscriptFn: async (path) => { parsed.push(basename(path)); return readTranscript(path); },
    });
    assert.equal(result.refuse, undefined, JSON.stringify(result));
    assert.deepEqual(memberRows(result.members), [
      { runId: "run_child", state: "failed" },
      { runId: "run_root", state: "completed" },
    ]);
    assert.deepEqual([...new Set(parsed)].sort(), ["run_child.jsonl", "run_root.jsonl"],
      "只解析含根 id 的候选成员（无关的平铺/归档转录一律不解析；根另有一次直接读取）");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("B270 close: 与线系无关、字节可读但 JSON 坏掉的转录不再挡住关线", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-b270-unrelated-bad-"));
  const runDir = join(repo, "runs");
  mkdirSync(runDir, { recursive: true });
  try {
    b270Seed(runDir, "run_root", b270Root("run_root"));
    // 全量枚举会因这份读不出而拒绝——预筛只解析可能的成员，所以关线照常成立。
    writeFileSync(join(runDir, "run_unrelated.jsonl"), "{ not jsonl\n", "utf8");
    const full = await enumerateLineageMembers("run_root", lineageMemberFiles(runDir).files);
    assert.equal(full.refuse, "transcript_unreadable:run_unrelated", "全量枚举（改前口径）会拒绝");
    const dry = await closeRunLineage({ runId: "run_root", runDir, reasonText: "B270 无关坏转录", apply: false });
    assert.equal(dry.refuse, undefined, JSON.stringify(dry));
    assert.deepEqual(memberRows(dry.members), [{ runId: "run_root", state: "completed" }]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("B270 close: 根转录的读取也用注入的 readTranscriptFn", async () => {
  const repo = mkdtempSync(join(tmpdir(), "lc-b270-root-reader-"));
  const runDir = join(repo, "runs");
  mkdirSync(runDir, { recursive: true });
  try {
    b270Seed(runDir, "run_root", b270Root("run_root"));
    const result = await closeRunLineage({
      runId: "run_root",
      runDir,
      reasonText: "B270 根读器注入",
      apply: false,
      readTranscriptFn: async () => { throw new Error("injected unreadable"); },
    });
    assert.equal(result.refuse, "root_missing", "注入读器读不出根 → root_missing（不再绕过注入读盘）");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
