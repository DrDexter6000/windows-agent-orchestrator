// test/application/leadOpenItems.test.js
//
// 决定 0113（第 75 批，会审 sol 修订后；第 76 批修订归属口径）：lead_preflight
// 待 Lead 收口事项收集器的分支覆盖。git（分支枚举/运行树列表）与转录读取全部
// 注入；真 git 子进程只出现在临时仓夹具（ROOT 主检出、链接工作树）与旧运行按
// cwd 推导的真实 R8 判定上——全部在 os.tmpdir() 下，不碰真实 runs/ 与真实收件箱。
//
// 钉的语义：
//   - 候选集只认 wao/run_ 前缀且 runId 合法的分支；**全部分支**参与归类（第 147
//     批删掉了"只看最新 50 条"的查看帽——宿主项目里最旧的未裁定运行会被挤出帽外
//     永远看不见），各行计数是全量；"等裁决"行按 runId 内的创建时刻从旧到新，
//     并写明最老一条等了几天（年龄从它绑定的终态事件时间算；取不到不写）；
//   - 枚举失败给一行固定文案（分支账读不出），不再静默省略整段；
//   - 归属=记录的项目身份（identityOfFirstEvent，0113 修订）：首事件在档
//     project 事实的 key 与绑定工作区相同才算本项目——开发树删了也认得出
//     （cwd 是不存在的目录照常计入）；别的 key 跳过、在档事实损坏进"找不到
//     或冲突"行；没有记录的旧运行按 cwd 推导（链接工作树经 R8 归主工作树）；
//   - 分类：等裁定（含可续计数正/负例）、终态未收口（验证 pending）、
//     undeterminable 单独一行（与"还没结果"分开，指向 runs diagnose）、留待
//     回收（已采纳/已拒收/无交付）、未终态不报、转录缺失只计数；
//   - 枚举失败给一行固定文案（分支账读不出）；运行树数全仓口径
//     （.wao-worktrees/<合法 runId> 结尾）；
//   - 第 147 批修正一：畸形/越界时间按"取不到"处理（runId 创建时刻与读模型共用
//     runBranches.runCreatedAtMs 的字段回读；终态 ts 只认 ISO 字符串）；超帽按
//     **全部分支名**计数（与 dispatchResourceAdvisory 同口径）并单独一行；只有
//     "收口未裁决且有谱系引用"的转录取留到谱系派生之后，其余归类完即丢（注入
//     回调数保留条数）。
//   - 收件箱仅同项目出行（可读收件箱在场时读函数 0 次调用）、只 readdir
//     open/ 的合法文件名（closed/、ids/ 不碰，不调 listFeedback——结构上无该
//     依赖，注入读函数钉"只碰 open/"）；
//   - 每行 `open item: ` 开头且 ≤512 字符；任何读失败不抛。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { basename, join } from "node:path";

import {
  collectLeadOpenItems,
  OPEN_ITEM_PREFIX,
  OPEN_ITEM_MAX_CHARS,
  OPEN_ITEM_RUNIDS_CAP,
} from "../../src/application/leadOpenItems.js";
import { BRANCH_CAP, renderDispatchResourceAdvisory } from "../../src/dispatchResourceAdvisory.js";
import { RECENT_BOUND_EVENT_MS } from "../../src/application/worktreeReclaim.js";
import { determineRunSettlement } from "../../src/application/runSettlement.js";
import { containmentOf, createAncestryCache, parseBranchFacts } from "../../src/application/ownerRepoBranches.js";
import { JsonlTranscript, readTranscript } from "../../src/transcript.js";
import {
  deriveProjectBucketSlug,
  identifyProjectFromCwd,
  productionProjectIo,
} from "../../src/projectIdentity.js";

// ===== 夹具基建 =====

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

// 测试用 projectIdentity io：realpath 与 R8 的读文件用生产实现，但**不启用**
// scratch 判定（tmpdir 置空）——夹具仓库就建在 os.tmpdir() 下，生产口径会把
// 它们判成 scratch、盖掉项目归属语义（scratch 判定本身由 projectIdentity
// 自己的测试钉）。同时验证 projectIo 注入缝生效。
const TEST_PROJECT_IO = (() => {
  const io = productionProjectIo();
  return { platform: process.platform, realpath: io.realpath, tmpdir: "", readGitFile: io.readGitFile };
})();

function makeGitRepo(dir) {
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# test\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "pipe" });
  return dir;
}

// 在 ROOT 里登记一棵链接工作树（真实 `git worktree add`——没有在档事实的旧
// 运行按 cwd 推导时，identifyProjectFromCwd 的 R8 判定要读它的 .git 文件/
// gitdir/commondir）。
function makeLinkedWorktree(root, dir) {
  execFileSync("git", ["worktree", "add", dir, "-b", "wt-fixture"], { cwd: root, stdio: "pipe" });
  return dir;
}

const BASE = "b".repeat(40);
const DELIVERED = "d".repeat(40);
const CROSS_TREE_HINT = "some runs were dispatched from another worktree: pass that worktree's root as expectedWorkspaceRoot (or run the CLI there) first";
// b78：留待回收行的固定尾巴——"能否回收以回收计划为准 + 空计划可能正常"；分钟数
// 从 worktreeReclaim 的 RECENT_BOUND_EVENT_MS 派生（改常量时文案跟着变，不抄数字）。
const RECLAIM_TAIL = " left for reclaim (`wao worktree reclaim --out <plan.json>` plans it; read-only; "
  + `the plan decides what is reclaimable — an empty plan can be normal, `
  + `runs with worker or WAO activity in the last ${Math.round(RECENT_BOUND_EVENT_MS / 60_000)} minutes are kept; `
  + `Lead decisions, lineage closes and collect records do not reset the window)`;
const MISSING_LINE = (n) => `open item: ${n} wao/run_* branch(es) without a usable transcript fact `
  + "(not found, unreadable, conflicting copies, or a broken recorded project fact; "
  + "read-only `wao worktree reclaim --out <plan.json>` plan lists the branches)";

// 在档 project 事实（形状与写侧 projectFactFromCwd 一致；bucket 经桶 slug
// 派生，恒过 identityOfFirstEvent 的校验闭集）。
function projectFact(key) {
  return {
    kind: "project",
    rulesVersion: "td190-r3",
    key,
    bucket: deriveProjectBucketSlug({ kind: "project", key, displayName: "wao" }),
  };
}
// 把事实记进首事件（写侧随 run.started 落档的形状）。
function withRecordedFact(events, fact) {
  return events.map((e, i) => (i === 0 ? { ...e, project: fact } : e));
}

function started(runId, cwd, over = {}) {
  return { type: "run.started", runId, agentId: "coder_low", backend: "claude-code", cwd, ...over };
}
function startedWithDelivery(runId, cwd) {
  return started(runId, cwd, {
    delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
  });
}
function makeRef(runId, verification) {
  return {
    schemaVersion: 1,
    kind: "git_commit",
    runId,
    baseCommit: BASE,
    deliveryCommit: DELIVERED,
    branch: `wao/${runId}`,
    worktreePath: "D:/fake/wt",
    changedFiles: ["src/a.js"],
    verification: verification ?? { status: "pending", commands: [], verifiedCommit: DELIVERED, results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
}
function created(runId, verification) {
  return { type: "run.delivery_created", runId, agentId: "coder_low", delivery: makeRef(runId, verification) };
}
// 已验证 ref：created/outcome/decided 三个事件必须携带同一份验证事实
// （SETTLE-11 的形状——不一致会被 validateDeliveryFacts 判 malformed）。
function makeVerifiedRef(runId) {
  return makeRef(runId, { status: "passed", commands: [], verifiedCommit: DELIVERED, results: [] });
}
function accepted(runId) {
  return {
    type: "run.delivery_accepted", runId, agentId: "coder_low",
    delivery: { ...makeVerifiedRef(runId), acceptance: { status: "accepted", reviewerType: "lead_agent" } },
    deliveryCommit: DELIVERED, reason: "ok",
  };
}
function rejected(runId) {
  return {
    type: "run.delivery_rejected", runId, agentId: "coder_low",
    delivery: { ...makeVerifiedRef(runId), acceptance: { status: "rejected", reviewerType: "lead_agent" } },
    deliveryCommit: DELIVERED, reason: "no",
  };
}
function running(runId) {
  return { type: "run.state_change", runId, agentId: "coder_low", from: "pending", to: "running", reason: "first_event" };
}
function terminal(runId, state = "completed") {
  return { type: "run.state_change", runId, agentId: "coder_low", from: "running", to: state, reason: "done" };
}
// 第 147 批：runId 形状 = run_ + 17 位 UTC 时间戳 + 后缀；年龄读终态事件的 ts。
function runIdAt(ms, tag = "aa") {
  const d = new Date(ms);
  const p = (n, w = 2) => String(n).padStart(w, "0");
  return `run_${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
    + `${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${p(d.getUTCMilliseconds(), 3)}${tag}`;
}
// 给夹具里的终态 state_change 补一个 ts（settledUndecided 形状）。
function withTerminalTs(events, iso) {
  return events.map((e) => (e.type === "run.state_change" && e.to === "completed" ? { ...e, ts: iso } : e));
}
// 任意 ts 值（含数字/畸形串）——钉"只认 ISO 时间字符串"。
function withTerminalTsValue(events, ts) {
  return events.map((e) => (e.type === "run.state_change" && e.to === "completed" ? { ...e, ts } : e));
}
function deliveryFailed(runId, code = "backend_error") {
  return { type: "run.delivery_failed", runId, agentId: "coder_low", deliveryCode: code };
}

// 场景夹具（形状与 test/run-lifecycle/runSettlement.test.js 同源）。
function settledUndecided(runId, cwd) {
  const verified = makeVerifiedRef(runId);
  return [
    startedWithDelivery(runId, cwd),
    running(runId),
    terminal(runId),
    { type: "run.delivery_created", runId, agentId: "coder_low", delivery: verified },
    { type: "run.delivery_verification_passed", runId, agentId: "coder_low", delivery: verified },
  ];
}
function terminalVerificationPending(runId, cwd) {
  return [startedWithDelivery(runId, cwd), running(runId), terminal(runId), created(runId)];
}
// 第 87 批续修：终态 failed + 重打包 + 验证 pending 的形状——事件全部经生产 CAS
// 写出（tryAppendRepackageCreated / tryAppendDecision，与 transcript.test.js
// TD-179-W4 同一构造路径），不手写事件形状。decided 时追加一条 pending 拒收。
async function failedRepackagedPending(runId, cwd, { decided = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wao-oi-repkg-"));
  try {
    const filePath = join(dir, `${runId}.jsonl`);
    const t = new JsonlTranscript(filePath, { runId, agentId: "coder_low" });
    await t.append("run.started", {
      backend: "claude-code",
      cwd,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
    });
    await t.append("run.state_change", { from: "pending", to: "running", reason: "first_event" });
    await t.append("run.delivery_failed", { deliveryCode: "disallowed_path" });
    await t.append("run.state_change", { from: "running", to: "failed", reason: "delivery_failed" });
    const repackaged = await t.tryAppendRepackageCreated({
      delivery: makeRef(runId),
      approvedAllowedPaths: ["src"],
      source: "recovered",
    });
    assert.equal(repackaged.created, true);
    if (decided) {
      const decision = await t.tryAppendDecision({ decision: "rejected", reason: "superseded" });
      assert.equal(decision.accepted, true);
    }
    return await readTranscript(filePath);
  } finally { cleanupDir(dir); }
}
// undeterminable：终态 + 恰好两条绑定 delivery_failed → packaging_conflict
//（SETTLE-05 同款形状——"判不出收口"，不是"还没结果"）。
function terminalUndeterminable(runId, cwd) {
  return [
    startedWithDelivery(runId, cwd), running(runId), terminal(runId, "failed"),
    deliveryFailed(runId), deliveryFailed(runId, "command_failed"),
  ];
}
function noDeliveryTerminal(runId, cwd) {
  return [started(runId, cwd), running(runId), terminal(runId)];
}
function runningOnly(runId, cwd) {
  return [startedWithDelivery(runId, cwd), running(runId)];
}

// 注入 git：for-each-ref 按排序参数返回（refs 是短分支名，按**新到旧**传入；输出
// 完整 refname——生产用 --format=%(refname)，与读模型共用同一份枚举）；sortByFlag=true
// 时收到 `--sort=committerdate`（旧到新）就倒序返回——变异排序方向必红）；worktree list
// 返回脚本化 porcelain。
function fakeGit({ refs = [], worktrees = [], sortByFlag = false } = {}) {
  const calls = [];
  return {
    calls,
    fn(args) {
      calls.push(args);
      if (args[0] === "for-each-ref") {
        const oldestFirst = sortByFlag && args.includes("--sort=committerdate")
          && !args.includes("--sort=-committerdate");
        const ordered = oldestFirst ? [...refs].reverse() : refs;
        return `${ordered.map((ref) => `refs/heads/${ref}`).join("\n")}\n`;
      }
      if (args[0] === "worktree" && args[1] === "list" && args[2] === "--porcelain") {
        return worktrees.map((p) => `worktree ${p}\nHEAD ${"h".repeat(40)}\n`).join("\n");
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    },
  };
}

// dispatchResourceAdvisory 的 fake 执行器：分支帽口径与 leadOpenItems 对照用。
function fakeAdvisoryExec(branchNames) {
  return (command) => {
    if (command === "git worktree list --porcelain") {
      return `worktree D:/fake/wt\nHEAD ${"a".repeat(40)}\n`;
    }
    if (command === 'git branch --list "wao/run_*"') {
      return branchNames.map((branch) => `  ${branch}`).join("\n");
    }
    if (command === "git rev-parse --show-toplevel") return "D:/fake/repo\n";
    throw new Error(`unexpected advisory command: ${command}`);
  };
}

// 组装一次调用：eventsByRun 决定每个 runId 的转录（读不到 = 转录缺失）。
async function runCollect(ROOT, { refs, worktrees, eventsByRun, over = {}, sortByFlag } = {}) {
  const git = fakeGit({ refs, worktrees, sortByFlag });
  const readCalls = [];
  const resolveTranscriptFn = (runDir, runId) => join(runDir, `${runId}.jsonl`);
  const readTranscriptFn = async (path) => {
    readCalls.push(path);
    const runId = basename(String(path)).replace(/\.jsonl$/, "");
    if (eventsByRun && !Object.prototype.hasOwnProperty.call(eventsByRun, runId)) {
      throw Object.assign(new Error("read failed"), { code: "EIO" });
    }
    return eventsByRun?.[runId];
  };
  const lines = await collectLeadOpenItems({
    authorizedWorkspaceRoot: ROOT,
    runDir: join(ROOT, "runs-unused"),
    execGitFn: git.fn,
    resolveTranscriptFn,
    readTranscriptFn,
    projectIo: TEST_PROJECT_IO,
    // 收件箱：默认"别的项目"（identifyProjectFn 两键不同）→ B 不出行，A 独测。
    identifyProjectFn: (r) => ({ kind: "project", key: r === ROOT ? "proj-a" : "proj-b" }),
    codeCheckoutRoot: join(ROOT, "code-checkout"),
    ...over,
  });
  return { lines, git, readCalls };
}

function assertLineShape(lines) {
  for (const line of lines) {
    assert.ok(line.startsWith(OPEN_ITEM_PREFIX), `行必须以 ${OPEN_ITEM_PREFIX} 开头: ${line}`);
    assert.ok(line.length <= OPEN_ITEM_MAX_CHARS, `行 ≤${OPEN_ITEM_MAX_CHARS} 字符: ${line.length}`);
  }
}

// ===== A. 分类 =====

test("OI-A1: 等裁定 / 终态未收口 / 留待回收（已采纳+已拒收+无交付）各一行，未终态不报；全部派发自绑定根 → 无跨工作树提示", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a1-"));
  try {
    makeGitRepo(root);
    const settled = settledUndecided("run_a1", root);
    assert.equal(determineRunSettlement(settled, "run_a1").reason, "delivery_settled", "夹具前提：收口未裁定");
    const pending = terminalVerificationPending("run_a2", root);
    assert.equal(determineRunSettlement(pending, "run_a2").reason, "verification_pending", "夹具前提：验证 pending");
    const { lines } = await runCollect(root, {
      refs: ["wao/run_a1", "wao/run_a2", "wao/run_a3", "wao/run_a4", "wao/run_a5", "wao/run_a6", "not-wao", "wao/foo"],
      worktrees: [],
      eventsByRun: {
        run_a1: settled,
        run_a2: pending,
        run_a3: [...settledUndecided("run_a3", root), accepted("run_a3")],
        run_a4: [...settledUndecided("run_a4", root), rejected("run_a4")],
        run_a5: noDeliveryTerminal("run_a5", root),
        run_a6: runningOnly("run_a6", root),
      },
    });
    assertLineShape(lines);
    assert.equal(lines.length, 3, `恰好三行（未终态与杂 ref 不出行）: ${JSON.stringify(lines)}`);
    assert.equal(lines[0],
      "open item: 1 settled delivery run(s) await a Lead decision (run_delivery / run_delivery_review): run_a1");
    assert.equal(lines[1],
      "open item: 1 terminal run(s) not settled (verification/reverify without a result; "
      + "run_delivery or `wao runs wait <runId> --until-settled`): run_a2");
    assert.equal(lines[2],
      "open item: 3 decided / superseded / lineage-closed / no-delivery / failed wao/run_* branch(es)" + RECLAIM_TAIL);
    for (const line of lines) {
      assert.ok(!line.includes(CROSS_TREE_HINT), `同根派发不出跨工作树提示: ${line}`);
    }
  } finally { cleanupDir(root); }
});

test("OI-A1b: undeterminable 单独一行（判不出收口 ≠ 还没结果）；跨工作树提示按行条件化", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a1b-"));
  const wt = mkdtempSync(join(tmpdir(), "wao-oi-a1b-wt-"));
  try {
    makeGitRepo(root);
    makeLinkedWorktree(root, wt);
    // run_u1 派发自链接工作树（undeterminable 行要带提示）；run_a2 派发自根
    //（pending 行不带）——同一条规则按行生效。
    const und = terminalUndeterminable("run_u1", wt);
    assert.equal(determineRunSettlement(und, "run_u1").status, "undeterminable", "夹具前提：判不出收口");
    const { lines } = await runCollect(root, {
      refs: ["wao/run_u1", "wao/run_a2"],
      worktrees: [],
      eventsByRun: {
        run_u1: und,
        run_a2: terminalVerificationPending("run_a2", root),
      },
    });
    assert.equal(lines.length, 2);
    assert.equal(lines[0],
      "open item: 1 terminal run(s) not settled (verification/reverify without a result; "
      + "run_delivery or `wao runs wait <runId> --until-settled`): run_a2");
    assert.ok(!lines[0].includes(CROSS_TREE_HINT), "pending 行列出的运行都派发自绑定根 → 无提示");
    assert.equal(lines[1],
      "open item: 1 run(s) with undeterminable settlement facts (wao runs diagnose <runId>): run_u1; "
      + `${CROSS_TREE_HINT}`);
    assert.ok(!lines[1].includes("without a result"), "判不出收口不说成还没结果");
    assert.ok(!lines[0].includes("diagnose"), "pending 行不指诊断");
  } finally { cleanupDir(wt); cleanupDir(root); }
});

test("OI-A1c: 旧运行（无在档事实）按 cwd 推导——链接工作树里派发的算本项目（等裁步行点名并带提示），无关目录跳过", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a1c-"));
  const wt = mkdtempSync(join(tmpdir(), "wao-oi-a1c-wt-"));
  const foreign = mkdtempSync(join(tmpdir(), "wao-oi-a1c-other-"));
  try {
    makeGitRepo(root);
    makeLinkedWorktree(root, wt);
    const { lines } = await runCollect(root, {
      refs: ["wao/run_l1", "wao/run_f1"],
      worktrees: [],
      eventsByRun: {
        // 首事件没有 project 字段 → identityOfFirstEvent 退回按 cwd 推导：
        // ROOT 的链接工作树经 R8 归主工作树 → 与绑定根同 key → 算本项目。
        run_l1: settledUndecided("run_l1", wt),
        // 真正的别的目录 → 推导出的 key 不同 → 跳过不计。
        run_f1: settledUndecided("run_f1", foreign),
      },
    });
    assert.equal(lines.length, 1, `链接工作树的运行计入，外来目录跳过: ${JSON.stringify(lines)}`);
    assert.ok(lines[0].startsWith("open item: 1 settled delivery run(s) await a Lead decision "), "run_l1 进入等裁定行");
    assert.ok(lines[0].includes("): run_l1"), `runId 点名: ${lines[0]}`);
    assert.ok(lines[0].includes(CROSS_TREE_HINT), "该行列出的运行派发自另一棵工作树 → 带可执行提示");
    assert.ok(!/[A-Za-z]:[\\/]/.test(lines[0]), "行内无绝对路径");
  } finally { cleanupDir(wt); cleanupDir(foreign); cleanupDir(root); }
});

test("OI-A1d: 终态 failed + 重打包 + 验证 pending——已拒收的不进终态未收口、计入留待回收；同形状未裁定仍进终态未收口", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a1d-"));
  try {
    makeGitRepo(root);
    const undecided = await failedRepackagedPending("run_d1", root);
    assert.equal(determineRunSettlement(undecided, "run_d1").reason, "verification_pending",
      "夹具前提：验证 pending 未收口");
    const decided = await failedRepackagedPending("run_d2", root, { decided: true });
    const settlement = determineRunSettlement(decided, "run_d2");
    assert.equal(settlement.reason, "verification_pending", "收口语义不变（0095）：拒收后仍 unsettled");
    assert.equal(settlement.facts.acceptanceStatus, "rejected", "夹具前提：已拒收");

    const { lines } = await runCollect(root, {
      refs: ["wao/run_d1", "wao/run_d2"],
      worktrees: [],
      eventsByRun: { run_d1: undecided, run_d2: decided },
    });
    assertLineShape(lines);
    assert.equal(lines.length, 2, `恰好两行: ${JSON.stringify(lines)}`);
    assert.equal(lines[0],
      "open item: 1 terminal run(s) not settled (verification/reverify without a result; "
      + "run_delivery or `wao runs wait <runId> --until-settled`): run_d1",
      "未裁定的仍在终态未收口行；已拒收的不在（run_d2 未被点名）");
    assert.equal(lines[1],
      "open item: 1 decided / superseded / lineage-closed / no-delivery / failed wao/run_* branch(es)" + RECLAIM_TAIL,
      "已拒收的计入留待回收");
  } finally { cleanupDir(root); }
});

test("OI-A2: 可续计数正例（谱系在、未采纳、未闭合）在等裁步行内另计", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a2-"));
  try {
    makeGitRepo(root);
    const continuableRun = [
      ...settledUndecided("run_c1", root),
      { type: "run.session_reuse", runId: "run_c1", mode: "run_lineage", turn: "first", rootRunId: "run_c1" },
    ];
    const { lines } = await runCollect(root, {
      refs: ["wao/run_c1", "wao/run_c2"],
      worktrees: [],
      eventsByRun: {
        run_c1: continuableRun,
        run_c2: settledUndecided("run_c2", root), // 无谱系 → 非可续
      },
    });
    assert.equal(lines[0],
      "open item: 2 settled delivery run(s) await a Lead decision (run_delivery / run_delivery_review): "
      + "run_c1, run_c2; 1 continuable (run_continue hint)");
  } finally { cleanupDir(root); }
});

test("OI-A3: 线系已显式关闭（第 120 批）——不再进等裁定行、不计可续，计入留待回收", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a3-"));
  try {
    makeGitRepo(root);
    const closedLineage = [
      ...settledUndecided("run_c3", root),
      { type: "run.session_reuse", runId: "run_c3", mode: "run_lineage", turn: "first", rootRunId: "run_c3" },
      { type: "run.lineage_closed", runId: "run_c3", rootRunId: "run_c3", reason: "dropped" },
    ];
    const { lines } = await runCollect(root, {
      refs: ["wao/run_c3"],
      worktrees: [],
      eventsByRun: { run_c3: closedLineage },
    });
    assert.equal(lines.length, 1, `关闭的线系只出回收一行: ${JSON.stringify(lines)}`);
    assert.ok(lines[0].startsWith("open item: 1 decided / superseded / lineage-closed / no-delivery / failed"),
      `计入留待回收: ${lines[0]}`);
    assert.ok(!lines[0].includes("await a Lead decision"), "关闭的谱系不再催裁决（第 120 批修的旧行为）");
    assert.ok(!lines[0].includes("continuable"), "无 continuable 计数");
  } finally { cleanupDir(root); }
});

test("OI-A3b: 链 A→B→C 采纳 C（第 120 批派生）——A、B 被取代，不进等裁定行、不计可续，三者都计入留待回收", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a3b-"));
  const runDir = join(root, "runs");
  try {
    makeGitRepo(root);
    mkdirSync(runDir, { recursive: true });
    const lineageRoot = (runId) => [
      { type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId },
      ...settledUndecided(runId, root),
    ];
    const lineageChild = (runId, parentRunId, rootRunId) => [
      { type: "run.background_submitted", runId, continuation: true, parentRunId, rootRunId },
      { type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId },
      ...settledUndecided(runId, root),
    ];
    const eventsByRun = {
      run_la: lineageRoot("run_la"),
      run_lb: lineageChild("run_lb", "run_la", "run_la"),
      run_lc: [...lineageChild("run_lc", "run_lb", "run_la"), accepted("run_lc")],
    };
    // 归属口径：首事件必须带在档 project 事实（写侧续修事实上就落了 project；
    // 首事件没有 cwd 时 identityOfFirstEvent 不退回推导）。
    const boundKey = identifyProjectFromCwd(root, TEST_PROJECT_IO).key;
    for (const [runId, events] of Object.entries(eventsByRun)) {
      eventsByRun[runId] = withRecordedFact(events, projectFact(boundKey));
    }
    // 转录真实在场（谱系枚举按三处文件集找成员）；读取仍走注入读器。
    for (const [runId, events] of Object.entries(eventsByRun)) {
      writeFileSync(join(runDir, `${runId}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    }
    const { lines } = await runCollect(root, {
      refs: ["wao/run_la", "wao/run_lb", "wao/run_lc"],
      worktrees: [],
      eventsByRun,
      over: { runDir },
    });
    assertLineShape(lines);
    assert.equal(lines.length, 1, `三运行一行（无等裁决行）: ${JSON.stringify(lines)}`);
    assert.ok(lines[0].startsWith("open item: 3 decided / superseded / lineage-closed / no-delivery / failed"),
      `A、B 被取代，C 已裁决 → 三条都留待回收: ${lines[0]}`);
    assert.ok(!lines[0].includes("await a Lead decision"), "被取代的祖先不再催裁决");
    assert.ok(!lines[0].includes("continuable"), "被取代的运行不计入可续计数");
  } finally { cleanupDir(root); }
});

test("OI-A3c（第 120 批续修 E1/E4）：普通运行不触发派生预筛（注入字节读计数）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a3c-"));
  const runDir = join(root, "runs");
  try {
    makeGitRepo(root);
    mkdirSync(runDir, { recursive: true });
    const boundKey = identifyProjectFromCwd(root, TEST_PROJECT_IO).key;
    // 5 个普通交付运行（无谱系引用）：会进"等裁决"行，但不会走到 forRoot。
    const eventsByRun = {};
    for (let i = 1; i <= 5; i += 1) {
      const runId = `run_plain_${i}`;
      eventsByRun[runId] = withRecordedFact(settledUndecided(runId, root), projectFact(boundKey));
      writeFileSync(join(runDir, `${runId}.jsonl`), eventsByRun[runId].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    }
    let byteReads = 0;
    const readBytesFn = async (path) => {
      byteReads += 1;
      return readFileSync(path);
    };
    const plain = await runCollect(root, {
      refs: Object.keys(eventsByRun).map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: { runDir, readBytesFn },
    });
    assert.equal(byteReads, 0, "全是普通运行 → 一次全库字节预筛都不该做");
    assert.ok(plain.lines[0].includes("5 settled delivery run(s) await a Lead decision"), plain.lines[0]);

    // 正例对照：加入"有谱系引用 + 打包 + 未裁决 + 已收口"的根与已采纳后代，
    // 预筛才发生，且根不再进等裁决行。
    const lineageRoot = (runId) => [
      { type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId },
      ...settledUndecided(runId, root),
    ];
    const lineageChild = (runId, parentRunId) => [
      { type: "run.background_submitted", runId, continuation: true, parentRunId, rootRunId: parentRunId },
      { type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId: parentRunId },
      ...settledUndecided(runId, root),
      accepted(runId),
    ];
    eventsByRun.run_lin = withRecordedFact(lineageRoot("run_lin"), projectFact(boundKey));
    eventsByRun.run_lin_c = withRecordedFact(lineageChild("run_lin_c", "run_lin"), projectFact(boundKey));
    for (const runId of ["run_lin", "run_lin_c"]) {
      writeFileSync(join(runDir, `${runId}.jsonl`), eventsByRun[runId].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    }
    byteReads = 0;
    const withLineage = await runCollect(root, {
      refs: Object.keys(eventsByRun).map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: { runDir, readBytesFn },
    });
    assert.ok(byteReads > 0, "有真会推导的运行 → 预筛发生");
    assert.ok(!withLineage.lines.some((l) => l.includes("run_lin")), "被取代的根不进等裁决行");
  } finally { cleanupDir(root); }
});

test("OI-A4: 不属于本工作区的运行跳过不计；转录缺失只计数并写明去哪看", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a4-"));
  const other = mkdtempSync(join(tmpdir(), "wao-oi-a4-other-"));
  try {
    makeGitRepo(root);
    const { lines } = await runCollect(root, {
      refs: ["wao/run_o1", "wao/run_o2", "wao/run_m1"],
      worktrees: [],
      eventsByRun: {
        // cwd 是与绑定仓无关的目录 → 推导出的项目 key 不同 → 跳过（任何类都不进）。
        run_o1: settledUndecided("run_o1", other),
        // run_o2 / run_m1 不在 eventsByRun → 读失败 → 只计数。
      },
    });
    assertLineShape(lines);
    assert.equal(lines.length, 1, `外来目录不进任何类，缺失单独一行: ${JSON.stringify(lines)}`);
    assert.equal(lines[0], MISSING_LINE(2));
  } finally { cleanupDir(other); cleanupDir(root); }
});

test("OI-A5: 单条读失败只计数（其余照常分类）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a5-"));
  try {
    makeGitRepo(root);
    const { lines } = await runCollect(root, {
      refs: ["wao/run_s1", "wao/run_m2"],
      worktrees: [],
      eventsByRun: {
        run_s1: settledUndecided("run_s1", root),
        // run_m2 缺席 → 读失败
      },
    });
    assert.equal(lines.length, 2);
    assert.equal(lines[1], MISSING_LINE(1), "单条读失败计入同一行");
  } finally { cleanupDir(root); }
});

// ===== A. 归属=记录的项目身份（0113 修订） =====

test("OI-A12: 派发自已删除工作树的运行——首事件记着与绑定工作区相同的项目 key、cwd 是不存在的目录 → 计入（等裁定行与回收行各一例）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a12-"));
  try {
    makeGitRepo(root);
    const boundKey = identifyProjectFromCwd(root, TEST_PROJECT_IO).key;
    // 开发树（.dev/wt/<批>）合入后已删：run.started 的 cwd 指向一个不存在的
    // 目录——在档事实优先，推导（realpath）根本不参与，照常计入。
    const goneTree = join(root, ".dev", "wt", "b09", ".wao-worktrees", "run_gone");
    const { lines } = await runCollect(root, {
      refs: ["wao/run_g1", "wao/run_g2"],
      worktrees: [],
      eventsByRun: {
        run_g1: withRecordedFact(settledUndecided("run_g1", goneTree), projectFact(boundKey)),
        run_g2: withRecordedFact(
          [...settledUndecided("run_g2", goneTree), accepted("run_g2")],
          projectFact(boundKey),
        ),
      },
    });
    assert.equal(lines.length, 2, `两例都计入: ${JSON.stringify(lines)}`);
    assert.ok(lines[0].startsWith("open item: 1 settled delivery run(s) await a Lead decision "),
      `等裁定行计入已删树的运行: ${lines[0]}`);
    assert.ok(lines[0].includes("): run_g1"), "runId 点名");
    assert.ok(lines[0].includes(CROSS_TREE_HINT),
      "cwd 指向另一棵（已删的）工作树 → 提示按 cwd 与绑定根比较、照常给出");
    assert.ok(lines[1].startsWith("open item: 1 decided / superseded / lineage-closed / no-delivery / failed"), `回收行计入: ${lines[1]}`);
    assertLineShape(lines);
  } finally { cleanupDir(root); }
});

test("OI-A13: 首事件记着别的项目 key → 跳过不计（变异：key 比较改恒真时此测试必红）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a13-"));
  try {
    makeGitRepo(root);
    const other = projectFact("d:/somewhere/else/project");
    assert.notEqual(other.key, identifyProjectFromCwd(root, TEST_PROJECT_IO).key, "夹具前提：key 不同");
    const { lines } = await runCollect(root, {
      refs: ["wao/run_g3"],
      worktrees: [],
      eventsByRun: { run_g3: withRecordedFact(settledUndecided("run_g3", root), other) },
    });
    assert.deepEqual(lines, [], "别的项目 key → 不进任何行");
  } finally { cleanupDir(root); }
});

test("OI-A14: 首事件 project 坏形状（在档事实损坏）→ 不分类、不静默回退 cwd 推导，计入找不到或冲突行", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a14-"));
  try {
    makeGitRepo(root);
    const { lines } = await runCollect(root, {
      refs: ["wao/run_g4", "wao/run_g5"],
      worktrees: [],
      eventsByRun: {
        // project 在场即事实主张：非 kinded 对象 / 缺 bucket 都是损坏事实
        // （identityOfFirstEvent 的 factError）——不回退推导、不按事件分类。
        run_g4: withRecordedFact(settledUndecided("run_g4", root), "junk"),
        run_g5: withRecordedFact(settledUndecided("run_g5", root), { kind: "project", key: "x" }),
      },
    });
    assert.equal(lines.length, 1, `只出缺失/损坏一行，不出等裁定行: ${JSON.stringify(lines)}`);
    assert.equal(lines[0], MISSING_LINE(2));
  } finally { cleanupDir(root); }
});

// ===== A. 全量归类、等裁决排序/年龄、帽注记与枚举失败 =====

test("OI-A6 (147): 超过旧查看帽——全部 55 条都读、都参与归类；最旧 5 条等裁决（含旧 50 帽之外的）进清单，计数全量、截断后缀消失", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a6-"));
  try {
    makeGitRepo(root);
    const total = 55; // 旧口径只看最新 50 条：最旧 5 条会被漏掉
    const refs = []; // 新到旧
    const eventsByRun = {};
    for (let i = total - 1; i >= 0; i -= 1) {
      const runId = `run_b${String(i).padStart(2, "0")}`;
      refs.push(`wao/${runId}`);
      // 最旧 5 条（b00–b04）收口未裁定；最新 50 条（b05–b54）无交付。
      eventsByRun[runId] = i < 5 ? settledUndecided(runId, root) : noDeliveryTerminal(runId, root);
    }
    const { lines, git, readCalls } = await runCollect(root, { refs, worktrees: [], eventsByRun, sortByFlag: true });
    assert.ok(git.calls.some((a) => a.includes("--sort=-committerdate")),
      "枚举请求新到旧排序（假 git 按排序参数返回不同顺序）");
    assert.equal(total, 55);
    assert.equal(readCalls.length, total, `全部分支都读转录（旧口径只读 50）: ${readCalls.length}`);
    assertLineShape(lines);
    const awaiting = lines.find((l) => l.includes("await a Lead decision"));
    const reclaim = lines.find((l) => l.includes("left for reclaim"));
    assert.ok(awaiting, `最旧 5 条等裁决必须出现（旧 50 帽之外）: ${JSON.stringify(lines)}`);
    assert.ok(awaiting.includes("5 settled delivery run(s) await a Lead decision"), `计数是全量: ${awaiting}`);
    for (let i = 0; i < 5; i += 1) {
      assert.ok(awaiting.includes(`run_b${String(i).padStart(2, "0")}`), `旧 50 帽之外的 run_b0${i} 被点名: ${awaiting}`);
    }
    assert.ok(reclaim, "其余 50 条落留待回收");
    assert.ok(reclaim.includes("50 decided / superseded / lineage-closed / no-delivery / failed"), `回收计数是全量: ${reclaim}`);
    assert.ok(!reclaim.includes("exceed the cap of"), `55 ≤ 帽（${BRANCH_CAP}）→ 不写帽注记: ${reclaim}`);
    assert.ok(!lines.some((l) => l.includes("counts cover the")), `旧截断后缀已删: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

test("OI-A16 (147): 等裁决行按 runId 内的创建时刻从旧到新（最旧先点名），年龄从该运行绑定的终态事件时间算", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a16-"));
  try {
    makeGitRepo(root);
    const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0); // 2026-11-25T12:00:00Z
    const createdBaseMs = Date.UTC(2026, 9, 1, 0, 0, 0);
    const terminalIso = "2026-11-07T12:00:00.000Z"; // 最老一条等了 18 天
    const refs = []; // 新到旧
    const eventsByRun = {};
    const ids = [];
    for (let i = 0; i < 8; i += 1) {
      const runId = runIdAt(createdBaseMs + i * 86_400_000, `c${i}`);
      ids.push(runId);
      refs.unshift(`wao/${runId}`); // unshift → 数组成为新到旧
      // 每条都收口未裁定；终态时刻各不相同（年龄只看最老那条）。
      eventsByRun[runId] = withTerminalTs(
        settledUndecided(runId, root),
        new Date(Date.parse(terminalIso) + i * 86_400_000).toISOString(),
      );
    }
    const { lines } = await runCollect(root, {
      refs, worktrees: [], eventsByRun, over: { nowFn: () => nowMs },
    });
    assertLineShape(lines);
    const awaiting = lines.find((l) => l.includes("await a Lead decision"));
    assert.ok(awaiting, `等裁决行在场: ${JSON.stringify(lines)}`);
    assert.ok(awaiting.includes("8 settled delivery run(s) await a Lead decision"), `计数是全量: ${awaiting}`);
    // 最旧（ids[0]）先点名；列出的前 5 个就是 ids[0..4]（升序）——枚举是新到旧，
    // 不排序会反过来。
    assert.ok(awaiting.includes(`): ${ids.slice(0, OPEN_ITEM_RUNIDS_CAP).join(", ")} (+3 more)`),
      `最旧 5 个按创建时刻升序点名: ${awaiting}`);
    assert.ok(awaiting.indexOf(ids[0]) < awaiting.indexOf(ids[1]), "最老的在前");
    assert.ok(awaiting.includes("; oldest waited 18 day(s) since its terminal state"),
      `年龄从终态事件时间算（不是从创建时刻的 55 天）: ${awaiting}`);
  } finally { cleanupDir(root); }
});

test("OI-A16b (147): 最老一条取不到终态事件时间 → 不写年龄（不猜、不用创建时刻代替）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a16b-"));
  try {
    makeGitRepo(root);
    const nowMs = Date.UTC(2026, 10, 25, 12, 0, 0);
    const createdBaseMs = Date.UTC(2026, 9, 1, 0, 0, 0);
    const ids = [
      runIdAt(createdBaseMs, "d0"),
      runIdAt(createdBaseMs + 86_400_000, "d1"),
      runIdAt(createdBaseMs + 2 * 86_400_000, "d2"),
    ];
    const eventsByRun = {
      // 最老一条：终态事件没有 ts → 年龄取不到。
      [ids[0]]: settledUndecided(ids[0], root),
      // 后两条有 ts——仍然只写给最老那条，取不到就整句不写。
      [ids[1]]: withTerminalTs(settledUndecided(ids[1], root), "2026-11-20T00:00:00.000Z"),
      [ids[2]]: withTerminalTs(settledUndecided(ids[2], root), "2026-11-21T00:00:00.000Z"),
    };
    const { lines } = await runCollect(root, {
      refs: [...ids].reverse().map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: { nowFn: () => nowMs },
    });
    const awaiting = lines.find((l) => l.includes("await a Lead decision"));
    assert.ok(awaiting, `等裁决行在场: ${JSON.stringify(lines)}`);
    assert.ok(!awaiting.includes("oldest waited"), `取不到终态时间不写年龄: ${awaiting}`);
    assert.ok(awaiting.includes(ids[0]), "最老一条照常点名");
  } finally { cleanupDir(root); }
});

test("OI-A17 (147): 全量读转录有界并发——最多 8 份同时在途（不一次全起）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a17-"));
  try {
    makeGitRepo(root);
    const total = 24;
    const refs = [];
    const eventsByRun = {};
    for (let i = total - 1; i >= 0; i -= 1) {
      const runId = `run_p${String(i).padStart(2, "0")}`;
      refs.push(`wao/${runId}`);
      eventsByRun[runId] = noDeliveryTerminal(runId, root);
    }
    let inFlight = 0;
    let maxInFlight = 0;
    const readPaths = [];
    const readFn = async (path) => {
      readPaths.push(path);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolveTick) => setImmediate(resolveTick));
      inFlight -= 1;
      const runId = basename(String(path)).replace(/\.jsonl$/, "");
      return eventsByRun[runId];
    };
    const { lines } = await runCollect(root, {
      refs, worktrees: [], eventsByRun, over: { readTranscriptFn: readFn },
    });
    assert.equal(readPaths.length, total, "全部分支都读");
    assert.ok(maxInFlight <= 8, `有界并发：同时在途 ${maxInFlight} ≤ 8`);
    assert.ok(maxInFlight > 1, `确实并发（不是串行）: ${maxInFlight}`);
    assert.ok(lines[0].startsWith(`open item: ${total} decided / superseded / lineage-closed / no-delivery / failed`), lines[0]);
  } finally { cleanupDir(root); }
});

test("OI-A16c (147-1): 畸形 runId 时间戳（10 月 0 日）按取不到处理——不因 Date.UTC 归一化排到最前", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a16c-"));
  try {
    makeGitRepo(root);
    // 17 位时间戳：2026-10-00 00:00:00.000（0 日）——Date.UTC 会归一化成 2026-09-30。
    const malformed = "run_20261000000000000bbbbbb";
    const valid = runIdAt(Date.UTC(2026, 10, 20, 0, 0, 0), "ok");
    const { lines } = await runCollect(root, {
      // 枚举新到旧：合法那条在前；buggy 归一化会把 malformed 排到 valid 之前。
      refs: [`wao/${valid}`, `wao/${malformed}`],
      worktrees: [],
      eventsByRun: {
        [valid]: settledUndecided(valid, root),
        [malformed]: settledUndecided(malformed, root),
      },
    });
    const awaiting = lines.find((l) => l.includes("await a Lead decision"));
    assert.ok(awaiting, `等裁决行在场: ${JSON.stringify(lines)}`);
    assert.equal(awaiting.match(/\): ([a-z0-9_, ]+)/)?.[1], `${valid}, ${malformed}`,
      `畸形时间戳不算创建时刻（排在合法项之后）: ${awaiting}`);
    assert.ok(awaiting.indexOf(valid) < awaiting.indexOf(malformed), "合法时间的那一刻在前");
    assert.ok(!awaiting.includes("oldest waited"), "两条都没有终态 ts → 不写年龄");
  } finally { cleanupDir(root); }
});

test("OI-A16d (147-1): 终态 ts 是数字（12）→ 不是 ISO 时间串，不写年龄（不再算出 9,125 天）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a16d-"));
  try {
    makeGitRepo(root);
    const runId = runIdAt(Date.UTC(2026, 10, 20, 0, 0, 0), "n1");
    const { lines } = await runCollect(root, {
      refs: [`wao/${runId}`],
      worktrees: [],
      eventsByRun: { [runId]: withTerminalTsValue(settledUndecided(runId, root), 12) },
      over: { nowFn: () => Date.UTC(2026, 10, 25, 12, 0, 0) },
    });
    const awaiting = lines.find((l) => l.includes("await a Lead decision"));
    assert.ok(awaiting, `等裁决行在场: ${JSON.stringify(lines)}`);
    assert.ok(!awaiting.includes("oldest waited"), `数字 ts 不是时间串 → 不写年龄: ${awaiting}`);
  } finally { cleanupDir(root); }
});

test("OI-A18 (147-1): 超帽按全部 wao/run_* 分支名计数（与派发提示同口径），单独一行；恰好等于帽不出", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a18-"));
  const stateDir = mkdtempSync(join(tmpdir(), "wao-oi-a18-state-"));
  try {
    makeGitRepo(root);
    // 全部形状不合法（runId 含 '.'）：0 条参与归类——没有任何归类行/回收行时，
    // 超帽事实仍必须单独显示（旧实现挂在"留待回收"行上会整条消失）。
    const badBranches = (n) => Array.from({ length: n }, (_, i) => `wao/run_bad.${i}`);
    const atCap = await runCollect(root, { refs: badBranches(BRANCH_CAP), worktrees: [], eventsByRun: {} });
    assert.deepEqual(atCap.lines, [], `帽内且无合法 runId → 零行: ${JSON.stringify(atCap.lines)}`);

    const overCap = await runCollect(root, { refs: badBranches(BRANCH_CAP + 1), worktrees: [], eventsByRun: {} });
    const capOnly = `open item: ${BRANCH_CAP + 1} wao/run_* branch(es) in this repository exceed the cap of ${BRANCH_CAP} `
      + "(reclaim: `wao worktree reclaim --out <plan.json>`)";
    assert.deepEqual(overCap.lines, [capOnly], `超帽单独一行（不依赖回收候选）: ${JSON.stringify(overCap.lines)}`);

    // 口径对照：派发提示对同一批分支名（含形状不合法的）也数到 61 → 同样判超帽。
    const advisory = renderDispatchResourceAdvisory("D:/fake/repo", {
      exec: fakeAdvisoryExec(badBranches(BRANCH_CAP + 1)),
      stateDir,
    });
    assert.ok(advisory && advisory.includes(`waoRunBranches=${BRANCH_CAP + 1}`),
      `同一计数口径（全部 wao/run_* 分支名）: ${advisory}`);
    assert.ok(BRANCH_CAP + 1 > BRANCH_CAP, "两侧对同一批分支都判超帽");

    // 混合：坏形状 + 1 条合法无交付 → 回收行与超帽行是两条独立事实。
    const mixed = await runCollect(root, {
      refs: [...badBranches(BRANCH_CAP), "wao/run_ok"],
      worktrees: [],
      eventsByRun: { run_ok: noDeliveryTerminal("run_ok", root) },
    });
    const reclaimLine = mixed.lines.find((l) => l.includes("left for reclaim"));
    const capLine = mixed.lines.find((l) => l.includes("exceed the cap of"));
    assert.ok(reclaimLine, `回收行在场: ${JSON.stringify(mixed.lines)}`);
    assert.ok(capLine, `超帽行在场: ${JSON.stringify(mixed.lines)}`);
    assert.notEqual(capLine, reclaimLine, "两条独立行");
    assert.ok(!reclaimLine.includes("exceed the cap of"), `超帽不挂在回收行上: ${reclaimLine}`);
    assert.equal(capLine, capOnly, "超帽行文案与纯超帽场景一致");
    assert.ok(!mixed.lines.some((l) => l.includes("counts cover the")), "没有旧截断后缀");
    assertLineShape(mixed.lines);
  } finally { cleanupDir(stateDir); cleanupDir(root); }
});

test("OI-A19 (147-1): 非候选转录不留到归类结束——只有收口未裁决且带谱系引用的转录取留", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a19-"));
  const runDir = join(root, "runs");
  try {
    makeGitRepo(root);
    mkdirSync(runDir, { recursive: true });
    const toJsonl = (events) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    const eventsByRun = {};
    const plainIds = [];
    for (let i = 0; i < 6; i += 1) {
      const runId = runIdAt(Date.UTC(2026, 9, 10, 0, 0, i), `p${i}`);
      plainIds.push(runId);
      eventsByRun[runId] = settledUndecided(runId, root); // 收口未裁决、无谱系引用 → 当场归类
    }
    // 两个带谱系引用的收口未裁决运行：forRun 需要 prepare 后的根派生 → 保留。
    // 首事件带在档 project 事实（与写侧续修同形；否则归属判不出会跳过）。
    const boundKey = identifyProjectFromCwd(root, TEST_PROJECT_IO).key;
    const candidateIds = [];
    for (let i = 0; i < 2; i += 1) {
      const runId = runIdAt(Date.UTC(2026, 9, 12, 0, 0, i), `g${i}`);
      candidateIds.push(runId);
      eventsByRun[runId] = withRecordedFact([
        { type: "run.session_reuse", runId, mode: "run_lineage", turn: "first", rootRunId: runId },
        ...settledUndecided(runId, root),
      ], projectFact(boundKey));
      writeFileSync(join(runDir, `${runId}.jsonl`), toJsonl(eventsByRun[runId]), "utf8");
    }
    const retained = [];
    const { lines } = await runCollect(root, {
      refs: [...candidateIds, ...plainIds].reverse().map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: {
        runDir,
        onBranchEventsRetainedFn: (runId) => retained.push(runId),
      },
    });
    assert.deepEqual([...retained].sort(), [...candidateIds].sort(),
      `只为谱系候选保留转录（普通 6 条不留）: ${JSON.stringify(retained)}`);
    const awaiting = lines.find((l) => l.includes("await a Lead decision"));
    assert.ok(awaiting, `等裁决行在场: ${JSON.stringify(lines)}`);
    assert.ok(awaiting.includes("8 settled delivery run(s)"), `归类仍覆盖全部 8 条: ${awaiting}`);
    assert.ok(awaiting.includes(`): ${plainIds.slice(0, OPEN_ITEM_RUNIDS_CAP).join(", ")} (+3 more)`),
      `最旧 5 条（普通运行）照常点名: ${awaiting}`);
  } finally { cleanupDir(root); }
});

test("OI-A7 (147): 枚举失败 → 一行固定文案（分支账读不出，不是没有旧账；不含路径/错误原文），不再静默省略整段", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a7-"));
  try {
    makeGitRepo(root);
    const calls = [];
    const lines = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir: join(root, "runs"),
      execGitFn: (args) => {
        calls.push(args);
        throw new Error(`git gone at ${root}`);
      },
      resolveTranscriptFn: () => { throw new Error("must not resolve"); },
      readTranscriptFn: async () => { throw new Error("must not read"); },
      identifyProjectFn: (r) => ({ kind: "project", key: String(r) }),
      codeCheckoutRoot: "nowhere",
    });
    assert.equal(lines.length, 1, `恰好一行固定文案: ${JSON.stringify(lines)}`);
    assert.equal(lines[0],
      "open item: the wao/run_* branch ledger could not be read "
      + "(git enumeration failed; this is not \"no old branches\" — check the bound repository with "
      + "`git branch --list \"wao/run_*\"` and `wao worktree reclaim --out <plan.json>`)",
      "固定文案钉住（不掺错误原文；回收命令可直接跑）");
    assert.ok(!lines[0].includes(root), "不含绝对路径");
    assert.ok(!lines[0].includes("git gone"), "不含动态错误文本");
    assertLineShape(lines);
    assert.equal(calls.length, 1, "只有一次枚举调用（worktree list 不再跑）");
  } finally { cleanupDir(root); }
});

// ===== A. 运行树 =====

test("OI-A8: 运行树按全仓口径数——路径以 .wao-worktrees/<合法 runId> 结尾即算，不限于绑定根下", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a8-"));
  try {
    makeGitRepo(root);
    const { lines } = await runCollect(root, {
      refs: ["wao/run_w1"],
      worktrees: [
        root,                                                       // 主检出本身 → 不数
        join(root, ".wao-worktrees", "run_x"),                      // 绑定根下 → 数
        join(root, ".dev", "wt", "b09", ".wao-worktrees", "run_y"), // 仓内别处的链接工作树 → 数（开发 Lead 形态）
        join(root, ".wao-worktrees", "run_z", "sub"),               // 深一层 → 结尾不是 runId → 不数
        join(root, ".wao-worktrees", "deploy.tmp"),                 // 结尾不是合法 runId → 不数
        join(root, ".wao-worktrees").toUpperCase(),                 // 裸 .wao-worktrees 目录 → 不数
      ],
      eventsByRun: { run_w1: [...settledUndecided("run_w1", root), accepted("run_w1")] },
    });
    assert.equal(lines.length, 1);
    assert.equal(lines[0],
      "open item: 1 decided / superseded / lineage-closed / no-delivery / failed wao/run_* branch(es) + 2 run worktree(s) under .wao-worktrees/" + RECLAIM_TAIL);
  } finally { cleanupDir(root); }
});

test("OI-A9: 0 分支但残留运行树 → 仍出留待回收行；worktree list 读不出则省该数", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a9-"));
  try {
    makeGitRepo(root);
    const withTrees = await runCollect(root, {
      refs: [],
      worktrees: [join(root, ".wao-worktrees", "run_z")],
      eventsByRun: {},
    });
    assert.equal(withTrees.lines.length, 1, "0 分支 + 1 棵运行树 → 仍一行");
    assert.equal(withTrees.lines[0],
      "open item: 0 decided / superseded / lineage-closed / no-delivery / failed wao/run_* branch(es) + 1 run worktree(s) under .wao-worktrees/" + RECLAIM_TAIL);
    // worktree list 失败 → 只有分支数，无运行树数。
    const git = fakeGit({ refs: ["wao/run_w2"] });
    const baseFn = git.fn;
    git.fn = (args) => {
      if (args[0] === "worktree") throw new Error("worktree list gone");
      return baseFn(args);
    };
    const lines = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir: join(root, "runs"),
      execGitFn: git.fn,
      resolveTranscriptFn: (runDir, runId) => join(runDir, `${runId}.jsonl`),
      readTranscriptFn: async () => [...settledUndecided("run_w2", root), accepted("run_w2")],
      projectIo: TEST_PROJECT_IO,
      identifyProjectFn: (r) => ({ kind: "project", key: String(r) }),
      codeCheckoutRoot: "elsewhere",
    });
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes("worktree(s)"), `运行树数读不出 → 省略该数: ${lines[0]}`);
  } finally { cleanupDir(root); }
});

test("OI-A10: 等裁定超过 5 个 runId → 行内至多 5 个，其余折成 (+N more)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a10-"));
  try {
    makeGitRepo(root);
    const refs = [];
    const eventsByRun = {};
    for (let i = 0; i < 7; i += 1) {
      const runId = `run_d${i}`;
      refs.push(`wao/${runId}`);
      eventsByRun[runId] = settledUndecided(runId, root);
    }
    const { lines } = await runCollect(root, { refs, worktrees: [], eventsByRun });
    assert.equal(lines.length, 1);
    assert.ok(lines[0].includes("7 settled delivery run(s)"), `总数 7: ${lines[0]}`);
    assert.ok(/\(\+2 more\)$/.test(lines[0]), `截断计数在场: ${lines[0]}`);
    assert.ok(!lines[0].includes("run_d5") && !lines[0].includes("run_d6"), "只点名前 5 个");
    assertLineShape(lines);
  } finally { cleanupDir(root); }
});

// ===== A. 统一入口（不注入解析函数） =====

test("OI-A11: 缺省解析走 resolveTranscriptPathDetailed——桶内正常份被分类（runId 进等裁定行）；桶+平铺内容不同的副本计冲突不分类", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-a11-"));
  const runDir = mkdtempSync(join(tmpdir(), "wao-oi-a11-runs-"));
  try {
    makeGitRepo(root);
    // 用写侧 SSOT 建本项目桶（temp run dir 下的合成状态，不碰真实 runs/）。
    const { resolveRunDirForWrite } = await import("../../src/projectBuckets.js");
    const { identifyProjectFromCwd, productionProjectIo } = await import("../../src/projectIdentity.js");
    const { transcriptPathFor } = await import("../../src/transcript.js");
    const identity = identifyProjectFromCwd(root, productionProjectIo());
    const { transcriptDir } = resolveRunDirForWrite(runDir, identity);
    const toJsonl = (events) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    // run_k1：仅桶内一份，已收口、未裁定的交付 → 应进等裁定行（runId 被点名）。
    writeFileSync(join(transcriptDir, "run_k1.jsonl"), toJsonl(settledUndecided("run_k1", root)), "utf8");
    // run_k2：桶内与平铺各一份且内容不同（平铺份多一条重复终态事件——字节不同、
    // 语义同为已收口未裁定）→ 统一入口判 conflict，不分类；两份都做成等裁定
    // 形状是刻意的——若默认入口被改成手工平铺拼路径，平铺份会被读走并混进
    // 等裁定行（run_k2 出现在该行 → 断言红）。
    writeFileSync(join(transcriptDir, "run_k2.jsonl"), toJsonl(settledUndecided("run_k2", root)), "utf8");
    writeFileSync(
      transcriptPathFor(runDir, "run_k2"),
      toJsonl([...settledUndecided("run_k2", root), terminal("run_k2", "completed")]),
      "utf8",
    );
    // run_k3：两处都没有 → 未找到，与冲突同一行。
    const git = fakeGit({ refs: ["wao/run_k1", "wao/run_k2", "wao/run_k3"], worktrees: [] });
    const lines = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir,
      execGitFn: git.fn,
      projectIo: TEST_PROJECT_IO,
      identifyProjectFn: (r) => ({ kind: "project", key: r === root ? "proj-a" : "proj-b" }),
      codeCheckoutRoot: join(root, "code-checkout"),
    });
    assert.equal(lines.length, 2, `等裁定一行 + 冲突/缺失一行: ${JSON.stringify(lines)}`);
    assert.equal(lines[0],
      "open item: 1 settled delivery run(s) await a Lead decision (run_delivery / run_delivery_review): run_k1",
      "恰好 run_k1 被分类并点名（k2 冲突不静默择一——变异后平铺份混入即红）");
    assert.ok(!lines[0].includes("run_k2"), "冲突副本的 runId 不进等裁定行");
    assert.equal(lines[1], MISSING_LINE(2), "1 份冲突副本 + 1 份未找到同行计数");
  } finally { cleanupDir(runDir); cleanupDir(root); }
});

// ===== B. 收件箱 =====

// 只碰 open/ 的读函数：任何别的目录（closed/、ids/、收件箱根）被读即断言失败。
function openOnlyReadDir(names) {
  return (dir) => {
    assert.ok(String(dir).replaceAll("\\", "/").endsWith("/open"),
      `只允许读收件箱 open/ 子目录，读到: ${dir}`);
    return names;
  };
}

async function runInbox(ROOT, { readDirFn } = {}) {
  return collectLeadOpenItems({
    authorizedWorkspaceRoot: ROOT,
    runDir: join(ROOT, "runs"),
    execGitFn: fakeGit({ refs: [], worktrees: [] }).fn, // A 空转（枚举成功、零分支）
    resolveTranscriptFn: () => { throw new Error("no transcripts expected"); },
    readTranscriptFn: async () => { throw new Error("no transcripts expected"); },
    identifyProjectFn: (r) => ({ kind: "project", key: r === ROOT ? "wao-proj" : "other-proj" }),
    codeCheckoutRoot: join(ROOT, "code"), // ≠ ROOT → 不同项目
    inboxDirFn: () => join(ROOT, "inbox-root"),
    readDirFn,
  });
}

test("OI-B1: 同项目 + open/ 有合法条目 → 一行（只数合法文件名，不读内容）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b1-"));
  try {
    makeGitRepo(root);
    const lines = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir: join(root, "runs"),
      execGitFn: fakeGit({ refs: [], worktrees: [] }).fn,
      resolveTranscriptFn: () => { throw new Error("no transcripts expected"); },
      readTranscriptFn: async () => { throw new Error("no transcripts expected"); },
      identifyProjectFn: (r) => {
        // 同一项目：两个根都归 wao-proj（链接工作树归主工作树的场景由该判定承担，
        // 这里注入同一键模拟——真实 R8 判定在 projectIdentity 自己的测试里钉）。
        if (r === root || r === join(root, "code")) return { kind: "project", key: "wao-proj" };
        return { kind: "project", key: "other" };
      },
      codeCheckoutRoot: join(root, "code"),
      inboxDirFn: () => join(root, "inbox-root"),
      readDirFn: openOnlyReadDir([
        "fb_20261104T120000Z_abc123.json", // 合法
        "fb_20261104T120000Z_abc123.json.tmp", // 尾巴杂物
        "notes.txt",
        "fb_short.json",
      ]),
    });
    assert.deepEqual(lines,
      ["open item: 1 unprocessed feedback entry in the WAO inbox (`wao feedback list`)"]);
  } finally { cleanupDir(root); }
});

test("OI-B2: 别的项目不出行——可读收件箱在场，读函数 0 次调用（删掉同项目限制即红）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b2-"));
  try {
    makeGitRepo(root);
    let reads = 0;
    const lines = await runInbox(root, {
      // 收件箱真实可读且有合法条目：若同项目限制被删，这里会被调用 → 行出现。
      readDirFn: (dir) => {
        reads += 1;
        assert.ok(String(dir).replaceAll("\\", "/").endsWith("/open"), `只可能读 open/: ${dir}`);
        return ["fb_20261104T120000Z_abc123.json"];
      },
    });
    assert.equal(reads, 0, "不同项目 → 收件箱读函数 0 次调用");
    assert.deepEqual(lines, [], "不同项目 → 无收件箱行（A 空转也无行）");
  } finally { cleanupDir(root); }
});

test("OI-B3: open/ 不存在（ENOENT 当 0）与目录读不出（省略）都不出行、不抛", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b3-"));
  try {
    makeGitRepo(root);
    const sameProjectIdentify = (r) => (r === root || r === join(root, "code"))
      ? { kind: "project", key: "wao-proj" }
      : { kind: "project", key: "other" };
    const base = {
      authorizedWorkspaceRoot: root,
      runDir: join(root, "runs"),
      execGitFn: fakeGit({ refs: [], worktrees: [] }).fn,
      resolveTranscriptFn: () => { throw new Error("no transcripts expected"); },
      readTranscriptFn: async () => { throw new Error("no transcripts expected"); },
      identifyProjectFn: sameProjectIdentify,
      codeCheckoutRoot: join(root, "code"),
      inboxDirFn: () => join(root, "inbox-root"),
    };
    const missing = await collectLeadOpenItems({
      ...base,
      readDirFn: openOnlyReadDir([]),
    });
    assert.deepEqual(missing, [], "open/ 不存在当 0 → 不出行");
    const unreadable = await collectLeadOpenItems({
      ...base,
      readDirFn: (dir) => {
        assert.ok(String(dir).replaceAll("\\", "/").endsWith("/open"));
        throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      },
    });
    assert.deepEqual(unreadable, [], "目录读不出 → 省略该行");
    const emptyValid = await collectLeadOpenItems({
      ...base,
      readDirFn: openOnlyReadDir(["garbage.txt", "fb_wrong.json"]),
    });
    assert.deepEqual(emptyValid, [], "无合法文件名条目 → 不出行");
  } finally { cleanupDir(root); }
});

test("OI-B4: 复数条目用 entries；A 的行在前、收件箱行在后", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b4-"));
  try {
    makeGitRepo(root);
    const lines = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir: join(root, "runs"),
      execGitFn: fakeGit({ refs: ["wao/run_e1"], worktrees: [] }).fn,
      resolveTranscriptFn: (runDir, runId) => join(runDir, `${runId}.jsonl`),
      readTranscriptFn: async () => noDeliveryTerminal("run_e1", root),
      projectIo: TEST_PROJECT_IO,
      identifyProjectFn: (r) => (r === root || r === join(root, "code"))
        ? { kind: "project", key: "wao-proj" }
        : { kind: "project", key: "other" },
      codeCheckoutRoot: join(root, "code"),
      inboxDirFn: () => join(root, "inbox-root"),
      readDirFn: openOnlyReadDir([
        "fb_20261104T120000Z_aaa111.json",
        "fb_20261104T120001Z_bbb222.json",
      ]),
    });
    assert.equal(lines.length, 2);
    assert.ok(lines[0].startsWith("open item: 1 decided / superseded / lineage-closed / no-delivery / failed"), "A 行在前");
    assert.equal(lines[1], "open item: 2 unprocessed feedback entries in the WAO inbox (`wao feedback list`)");
    assertLineShape(lines);
  } finally { cleanupDir(root); }
});

// ===== 兜底 =====

test("OI-Z1: 非法 authorizedWorkspaceRoot → 零行不抛；空 refs → 零行", async () => {
  assert.deepEqual(await collectLeadOpenItems({}), []);
  assert.deepEqual(await collectLeadOpenItems({ authorizedWorkspaceRoot: "", runDir: "/r" }), []);
  const root = mkdtempSync(join(tmpdir(), "wao-oi-z1-"));
  try {
    makeGitRepo(root);
    const { lines } = await runCollect(root, { refs: [], worktrees: [], eventsByRun: {} });
    assert.deepEqual(lines, [], "零分支零树零条目 → 无任何行");
  } finally { cleanupDir(root); }
});

test("OI-Z2: 读侧意外抛错全部沉降（子收集器内或顶层兜底），不向上抛", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-z2-"));
  try {
    makeGitRepo(root);
    // 枚举输出毒对象（String() 抛）→ 判枚举失败，给固定一行；identify 抛 → B 省略。
    const hostile = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir: join(root, "runs"),
      execGitFn: () => ({ toString: () => { throw new Error("hostile output"); } }),
      resolveTranscriptFn: () => "/x",
      readTranscriptFn: async () => [],
      identifyProjectFn: () => { throw new Error("identify broken"); },
      codeCheckoutRoot: join(root, "code"),
      readDirFn: () => [],
    });
    assert.equal(hostile.length, 1, `毒输出 → 一行枚举失败文案，不抛: ${JSON.stringify(hostile)}`);
    assert.ok(hostile[0].includes("branch ledger could not be read"), hostile[0]);
    // runDir 非字符串 → resolve 抛 → 顶层兜底 → A 省略（无论 resolve 是否抛，
    // 枚举缝也抛，两条路都收敛为零行）。
    const badRunDir = await collectLeadOpenItems({
      authorizedWorkspaceRoot: root,
      runDir: null,
      execGitFn: () => { throw new Error("git unreachable"); },
      identifyProjectFn: (r) => ({ kind: "project", key: String(r) }),
      codeCheckoutRoot: "elsewhere",
    });
    assert.deepEqual(badRunDir, []);
  } finally { cleanupDir(root); }
});

// =====================================================================
// 第 238 批：默认分支四步认法 + "已落地、还没裁决"一行
// =====================================================================

const MAIN_HEAD = "a".repeat(40);
const INTEGRATION_HEAD = "b".repeat(40);
/** for-each-ref（本地分支 + origin/HEAD）的原始输出形状：`ref\0commit\0symref`。 */
function headsOut({ heads = [], originHead = null }) {
  const rows = heads.map((h) => `refs/heads/${h.name}\u0000${h.head}\u0000`);
  if (originHead !== null) rows.push(`refs/remotes/origin/HEAD\u0000${originHead.head}\u0000refs/remotes/origin/${originHead.name}`);
  return `${rows.join("\n")}\n`;
}

test("第 238 批：默认分支的四步认法——origin/HEAD 指向的分支 > 本地 main > 本地 master > 都不下结论；wao/run_* 不参与'别的分支'", () => {
  const main = { name: "main", head: MAIN_HEAD };
  const master = { name: "master", head: INTEGRATION_HEAD };
  // 1) origin/HEAD 指向的分支说了算（哪怕本地同时有 main、master）。
  assert.deepEqual(parseBranchFacts(headsOut({
    heads: [main, master, { name: "trunk", head: "c".repeat(40) }],
    originHead: { name: "trunk", head: "d".repeat(40) },
  })), {
    branches: [{ name: "main", head: MAIN_HEAD }, { name: "master", head: INTEGRATION_HEAD }, { name: "trunk", head: "c".repeat(40) }],
    defaultBranch: "trunk",
    defaultHead: "c".repeat(40), // 默认分支的**本地**分支头（主控在本机干活）
  });
  // 2) 没有 origin/HEAD → 本地 main。
  assert.equal(parseBranchFacts(headsOut({ heads: [main, master] })).defaultBranch, "main");
  // 3) 没有 main → 本地 master。
  assert.equal(parseBranchFacts(headsOut({ heads: [master] })).defaultBranch, "master");
  const onlyMaster = parseBranchFacts(headsOut({ heads: [master] }));
  assert.equal(onlyMaster.defaultHead, INTEGRATION_HEAD);
  // 4) 都没有 → null（不下"已落地"的结论）。
  assert.deepEqual(parseBranchFacts(headsOut({ heads: [{ name: "feature", head: MAIN_HEAD }] })), {
    branches: [{ name: "feature", head: MAIN_HEAD }], defaultBranch: null, defaultHead: null,
  });
  // origin/HEAD 指向 main、本地没有 main：默认分支仍是 main（名字是事实），但没有本地分支头可比 →
  // defaultHead null（不拿远端跟踪分支冒充本地默认分支头，"已落地"也不下结论）。
  const remoteOnly = parseBranchFacts(headsOut({ heads: [master], originHead: { name: "main", head: MAIN_HEAD } }));
  assert.deepEqual([remoteOnly.defaultBranch, remoteOnly.defaultHead], ["main", null]);
  // 三百条 wao/run_* 分支不进"别的分支"这个集合；wao/ 下别的分支（主控的集成分支）进。
  const many = headsOut({ heads: [main, { name: "wao/integration", head: INTEGRATION_HEAD }] });
  assert.deepEqual(parseBranchFacts(many).branches.map((branch) => branch.name), ["main", "wao/integration"]);
  const runs = Array.from({ length: 300 }, (_, i) => ({ name: `wao/run_2026010100000${String(i).padStart(5, "0")}aa`, head: MAIN_HEAD }));
  assert.deepEqual(parseBranchFacts(headsOut({ heads: [main, ...runs] })).branches.map((branch) => branch.name), ["main"]);
});

test("第 238 批：containmentOf —— landed / mergedBranch 两个事实；默认分支认不出、祖先查不出都给 null（不当作'没收进去'）", async () => {
  const facts = {
    branches: [{ name: "main", head: MAIN_HEAD }, { name: "integration", head: INTEGRATION_HEAD }],
    defaultBranch: "main",
    defaultHead: MAIN_HEAD,
  };
  const exec = (answers) => async (args) => {
    if (args[0] !== "merge-base") throw new Error(`unexpected: ${args.join(" ")}`);
    const key = `${args[2]} ${args[3]}`;
    if (!(key in answers)) throw Object.assign(new Error("not an ancestor"), { code: 1 });
    if (answers[key] === "boom") throw new Error("git died");
    return "";
  };
  const commit = "1".repeat(40);
  // 在 main 上 → landed，不是"别的分支"。
  assert.deepEqual(await containmentOf({
    execGitFn: exec({ [`${commit} ${MAIN_HEAD}`]: true }), repoRoot: "R", commit, facts, cache: createAncestryCache(),
  }), { landed: true, landedBranch: "main", mergedBranch: null });
  // 在 integration 上、不在 main 上 → mergedBranch（landed false）。
  assert.deepEqual(await containmentOf({
    execGitFn: exec({ [`${commit} ${INTEGRATION_HEAD}`]: true }), repoRoot: "R", commit, facts, cache: createAncestryCache(),
  }), { landed: false, landedBranch: null, mergedBranch: "integration" });
  // 默认分支查不出（git 其它错误）→ landed null；别的分支那条照查。
  assert.deepEqual(await containmentOf({
    execGitFn: exec({ [`${commit} ${MAIN_HEAD}`]: "boom", [`${commit} ${INTEGRATION_HEAD}`]: true }), repoRoot: "R", commit, facts, cache: createAncestryCache(),
  }), { landed: null, landedBranch: null, mergedBranch: "integration" });
  // 默认分支认不出 → landed null。
  assert.deepEqual(await containmentOf({
    execGitFn: exec({}), repoRoot: "R", commit, facts: { ...facts, defaultBranch: null, defaultHead: null }, cache: createAncestryCache(),
  }), { landed: null, landedBranch: null, mergedBranch: null });
  // 提交形状不合 → 不拿它去问 git。
  assert.deepEqual(await containmentOf({ execGitFn: exec({}), repoRoot: "R", commit: "nope", facts, cache: createAncestryCache() }), {
    landed: null, landedBranch: null, mergedBranch: null,
  });
  // 缓存：分支头不动时同一对（分支头, 提交）不重问 git。
  const calls = [];
  const counting = createAncestryCache();
  const counted = async (args) => { calls.push(args); return ""; };
  await containmentOf({ execGitFn: counted, repoRoot: "R", commit, facts, cache: counting });
  await containmentOf({ execGitFn: counted, repoRoot: "R", commit, facts, cache: counting });
  assert.equal(calls.length, 2, "只问一次 main、一次 integration（第二次命中缓存）");
});

/** 一个"收口未裁决"的运行，交付提交由用例指定。 */
function settledDelivery(runId, cwd, commit) {
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId, baseCommit: BASE, deliveryCommit: commit,
    branch: `wao/${runId}`, worktreePath: "D:/fake/wt", changedFiles: ["src/a.js"],
    verification: { status: "passed", commands: [], verifiedCommit: commit, results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
  return [
    startedWithDelivery(runId, cwd), running(runId), terminal(runId),
    { type: "run.delivery_created", runId, agentId: "coder_low", delivery: ref },
    { type: "run.delivery_verification_passed", runId, agentId: "coder_low", delivery: ref },
  ];
}

/** 注入 git：wao/run_* 枚举 + 本地分支头 + merge-base 祖先判定，其它调用一律报错。 */
function landedGit({ refs, heads, originHead = null, ancestry = {}, branchFactsFail = false }) {
  const calls = [];
  return {
    calls,
    fn(args) {
      calls.push(args);
      if (args[0] === "for-each-ref" && args.includes("refs/heads/wao/")) {
        return `${refs.map((ref) => `refs/heads/${ref}`).join("\n")}\n`;
      }
      if (args[0] === "for-each-ref") {
        if (branchFactsFail) throw new Error("branch facts unreadable");
        return headsOut({ heads, originHead });
      }
      if (args[0] === "worktree" && args[1] === "list" && args[2] === "--porcelain") return "";
      if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
        const key = `${args[2]} ${args[3]}`;
        if (ancestry[key] === true) return "";
        throw Object.assign(new Error("not an ancestor"), { code: 1 });
      }
      throw new Error(`unexpected git call: ${args.join(" ")}`);
    },
  };
}

test("第 238 批：交付提交已在默认分支上、还没裁决 → 单独的'已落地'一行；'等裁决'一行不再重复计它", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-landed-"));
  try {
    makeGitRepo(root);
    const LANDED = "1".repeat(40);
    const PENDING = "2".repeat(40);
    const git = landedGit({
      refs: ["wao/run_landed", "wao/run_pending"],
      heads: [{ name: "main", head: MAIN_HEAD }, { name: "integration", head: INTEGRATION_HEAD }],
      ancestry: { [`${LANDED} ${MAIN_HEAD}`]: true },
    });
    const { lines } = await runCollect(root, {
      refs: [],
      eventsByRun: {
        run_landed: settledDelivery("run_landed", root, LANDED),
        run_pending: settledDelivery("run_pending", root, PENDING),
        // 不在"收口未裁决"这个分支集合里的运行：已裁决、验证还没结果的，都不该被问祖先。
        run_decided: accepted("run_decided"),
        run_unsettled: terminalVerificationPending("run_unsettled", root),
      },
      over: { execGitFn: git.fn },
    });
    assertLineShape(lines);
    // 祖先判定只问"收口未裁决"的那两个运行（它们的提交）；已裁决 / 还没收口的一个都不问。
    const asked = [...new Set(git.calls.filter((call) => call[0] === "merge-base").map((call) => call[2]))].sort();
    assert.deepEqual(asked, ["1".repeat(40), "2".repeat(40)].sort(), "只对'收口未裁决'的运行做祖先判定");
    const landedLine = lines.find((line) => line.includes("landed delivery run(s) not recorded yet"));
    const awaitingLine = lines.find((line) => line.includes("settled delivery run(s) await a Lead decision"));
    assert.ok(landedLine, "有'已落地、还没裁决'一行");
    assert.ok(awaitingLine, "其余照旧在'等裁决'一行");
    assert.match(landedLine, /^open item: 1 landed delivery run\(s\) not recorded yet \(the commit is already on the default branch; record the decision: run_delivery \/ run_delivery_review\): run_landed$/);
    assert.match(awaitingLine, /^open item: 1 settled delivery run\(s\) await a Lead decision .*: run_pending/);
    // 两行不重复计同一个运行。
    assert.ok(!awaitingLine.includes("run_landed"), "已落地的不再进'等裁决'行");
    assert.ok(!landedLine.includes("run_pending"), "没落地的不进'已落地'行");
  } finally {
    cleanupDir(root);
  }
});

test("第 238 批：仓库读不出（分支事实读不出）→ 不产生'已落地'一行，运行照旧等裁决（不当作'已落地'）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-landed-fail-"));
  try {
    makeGitRepo(root);
    const LANDED = "1".repeat(40);
    const git = landedGit({
      refs: ["wao/run_landed"],
      heads: [{ name: "main", head: MAIN_HEAD }],
      ancestry: { [`${LANDED} ${MAIN_HEAD}`]: true },
      branchFactsFail: true,
    });
    const { lines } = await runCollect(root, {
      refs: [],
      eventsByRun: { run_landed: settledDelivery("run_landed", root, LANDED) },
      over: { execGitFn: git.fn },
    });
    assertLineShape(lines);
    assert.equal(lines.find((line) => line.includes("landed delivery run(s) not recorded yet")), undefined);
    assert.match(lines.find((line) => line.includes("await a Lead decision")), /: run_landed$/);
  } finally {
    cleanupDir(root);
  }
});

test("第 240b 批：lead_preflight 只判'已落地'——20 个待裁决交付只跑 20 次祖先判定（外加一次分支头枚举），不逐条扫别的本地分支", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-default-only-"));
  try {
    makeGitRepo(root);
    const refs = [];
    const eventsByRun = {};
    const commits = [];
    for (let i = 0; i < 20; i += 1) {
      const runId = `run_do_${String(i).padStart(2, "0")}`;
      refs.push(`wao/${runId}`);
      const commit = i.toString(16).padStart(40, "0");
      commits.push(commit);
      eventsByRun[runId] = settledDelivery(runId, root, commit);
    }
    // 默认分支之外还有四条别的本地分支：旧实现会为每条待裁决交付各扫一遍（1 + 4 次）。
    const git = landedGit({
      refs,
      heads: [
        { name: "main", head: MAIN_HEAD },
        { name: "integration", head: INTEGRATION_HEAD },
        { name: "release", head: "c".repeat(40) },
        { name: "feature", head: "d".repeat(40) },
        { name: "docs", head: "e".repeat(40) },
      ],
    });
    const { lines } = await runCollect(root, { refs: [], eventsByRun, over: { execGitFn: git.fn } });
    assertLineShape(lines);
    assert.ok(lines[0]?.includes("20 settled delivery run(s) await a Lead decision"), lines[0]);
    const mergeBases = git.calls.filter((call) => call[0] === "merge-base");
    assert.equal(mergeBases.length, 20, "每个待裁决交付只问默认分支一次");
    assert.deepEqual([...new Set(mergeBases.map((call) => call[2]))].sort(), [...commits].sort(), "问的正是这 20 个提交");
    assert.ok(mergeBases.every((call) => call[3] === MAIN_HEAD), "只跟默认分支头比");
    const headEnumerations = git.calls.filter((call) => call[0] === "for-each-ref" && !call.includes("refs/heads/wao/"));
    assert.equal(headEnumerations.length, 1, "分支头只枚举一次（外加 wao/run_* 枚举那一次）");
  } finally {
    cleanupDir(root);
  }
});

test("第 240b 批：进'已落地'一行的运行也打上跨工作树标记（提示照常出现，且不重复计进'等裁决'）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-landed-x-"));
  const other = mkdtempSync(join(tmpdir(), "wao-oi-landed-x-other-"));
  try {
    makeGitRepo(root);
    const boundKey = identifyProjectFromCwd(root, TEST_PROJECT_IO).key;
    const LANDED = "1".repeat(40);
    const events = withRecordedFact(settledDelivery("run_landed_other", other, LANDED), projectFact(boundKey));
    const git = landedGit({
      refs: ["wao/run_landed_other"],
      heads: [{ name: "main", head: MAIN_HEAD }],
      ancestry: { [`${LANDED} ${MAIN_HEAD}`]: true },
    });
    const { lines } = await runCollect(root, {
      refs: [],
      eventsByRun: { run_landed_other: events },
      over: { execGitFn: git.fn },
    });
    assertLineShape(lines);
    const landedLine = lines.find((line) => line.includes("landed delivery run(s) not recorded yet"));
    assert.ok(landedLine, `有'已落地'一行: ${JSON.stringify(lines)}`);
    assert.ok(landedLine.includes(CROSS_TREE_HINT), "已落地一行也带跨工作树提示");
    assert.ok(!lines.some((line) => line.includes("await a Lead decision")), "不重复计进等裁决行");
  } finally {
    cleanupDir(root);
    cleanupDir(other);
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 243–246 批：失败了、谱系还开着的运行——待收口清单里一行，带两条路：诊断后
// 重派/续修；不再追就关线（lineage-close，先空跑看计划再加 --apply）。第 246 批把
// 第 243 批的 empty_diff 单独一行推广到 isolation_failed、各种 packaging_failed
//（含 empty_diff）与其他终态 failed 的收口；empty_diff 的说明（这一轮没有改动可
// 交付）用行内计数保留。筛选（第 243、244 批定下，照旧）：只看谱系最新一轮；谱系里
// 还有交付在等裁决时不提示；谱系已关的不提示。第 246 批加一条：只看终态时刻在 24
// 小时内的失败——与看板"等主控"同一个窗口（ownerAttention 的
// OWNER_ATTENTION_WINDOW_MS 派生）；更早的照旧计入留待回收。
// ═══════════════════════════════════════════════════════════════════════════

const FAILED_OPEN_MARKER = "failed run(s) whose lineage is still open";
// 窗口用例的"现在"与两个终态时刻（1 小时前 = 窗口内；25 小时前 = 窗口外）。
const WINDOW_NOW_MS = Date.UTC(2026, 11, 9, 12, 0, 0);
const RECENT_TS = new Date(WINDOW_NOW_MS - 3_600_000).toISOString();
const STALE_TS = new Date(WINDOW_NOW_MS - 25 * 3_600_000).toISOString();

// 失败收口的终态事件带 ts（年龄/窗口从它算，与看板的 terminalAt 同一条事件）。
function withFailedTs(events, iso) {
  return events.map((e) => (e.type === "run.state_change" && e.to === "failed" ? { ...e, ts: iso } : e));
}
function packagingFailed(runId, cwd, code) {
  return [startedWithDelivery(runId, cwd), running(runId), deliveryFailed(runId, code), terminal(runId, "failed")];
}
function emptyDiffFailed(runId, cwd) {
  return packagingFailed(runId, cwd, "empty_diff");
}
function isolationFailed(runId, cwd) {
  return [
    startedWithDelivery(runId, cwd),
    running(runId),
    { type: "run.isolation_violation", runId, agentId: "coder_low", code: "workdir_escape", reason: "file_written_physical_outside" },
    terminal(runId, "failed"),
  ];
}

test("第 246 批：24 小时内的 isolation_failed 出现在'失败了、谱系还开着'一行（诊断 + 关线两条路）；谱系已关、超 24 小时都不提示、计入留待回收", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246a-"));
  try {
    makeGitRepo(root);
    const OPEN = "run_b246iso_open";
    const CLOSED = "run_b246iso_closed";
    const STALE = "run_b246iso_stale";
    assert.equal(determineRunSettlement(isolationFailed(OPEN, root), OPEN).reason, "isolation_failed",
      "夹具前提：隔离失败是收口");
    const eventsByRun = {
      [OPEN]: withFailedTs(isolationFailed(OPEN, root), RECENT_TS),
      [CLOSED]: withFailedTs([
        ...isolationFailed(CLOSED, root),
        { type: "run.lineage_closed", runId: CLOSED, rootRunId: CLOSED, reason: "dropped" },
      ], RECENT_TS),
      [STALE]: withFailedTs(isolationFailed(STALE, root), STALE_TS),
    };
    const { lines } = await runCollect(root, {
      refs: [OPEN, CLOSED, STALE].map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    const failedLines = lines.filter((line) => line.includes(FAILED_OPEN_MARKER));
    assert.equal(failedLines.length, 1, `只有 24 小时内、谱系还开着的那条出行: ${JSON.stringify(lines)}`);
    const line = failedLines[0];
    assert.ok(line.startsWith(OPEN_ITEM_PREFIX), line);
    assert.ok(line.includes("1 failed run(s)"), `计数: ${line}`);
    assert.ok(line.includes(OPEN), `点名: ${line}`);
    assert.ok(!line.includes(CLOSED), `谱系已关的不提示: ${line}`);
    assert.ok(!line.includes(STALE), `超 24 小时的不提示: ${line}`);
    assert.ok(line.includes("wao runs diagnose <runId>"), `先诊断: ${line}`);
    assert.ok(line.includes("wao runs lineage-close --run-id <runId> --reason-file <reason file>"),
      `不再追就关线: ${line}`);
    assert.ok(line.includes("--apply"), `先空跑看计划，再加 --apply: ${line}`);
    assert.ok(!line.includes("empty diff"), `没有空 diff 时不写那半句: ${line}`);
    assert.ok(!/[A-Za-z]:[\\/]/.test(line), `行内无绝对路径: ${line}`);
    assert.ok(lines.some((l) => l.startsWith("open item: 2 decided / superseded / lineage-closed / no-delivery / failed")),
      `谱系已关 + 超窗口的都计入留待回收: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

test("第 246 批（b243a 改写）：空 diff、其他打包失败与隔离失败都在同一行；空 diff 用计数说明；≤512、命令完整", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246b-"));
  try {
    makeGitRepo(root);
    const EMPTY = "run_b246empty";
    const OTHER = "run_b246other";
    const ISO = "run_b246iso";
    const eventsByRun = {
      [EMPTY]: withFailedTs(emptyDiffFailed(EMPTY, root), RECENT_TS),
      [OTHER]: withFailedTs(packagingFailed(OTHER, root, "disallowed_path"), RECENT_TS),
      [ISO]: withFailedTs(isolationFailed(ISO, root), RECENT_TS),
    };
    const { lines } = await runCollect(root, {
      refs: Object.keys(eventsByRun).map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    assert.equal(lines.length, 1, `一条待收口行（没有留待回收）: ${JSON.stringify(lines)}`);
    const line = lines[0];
    assert.ok(line.includes(FAILED_OPEN_MARKER), line);
    assert.ok(line.includes("3 failed run(s)"), `计数是全量: ${line}`);
    for (const id of [EMPTY, OTHER, ISO]) assert.ok(line.includes(id), `${id} 点名: ${line}`);
    assert.ok(line.includes("1 with an empty diff (nothing to deliver)"),
      `空 diff 的说明用计数保留: ${line}`);
    assert.ok(line.includes("wao runs diagnose <runId>"), `本该改却没改：诊断: ${line}`);
    assert.ok(line.includes("wao runs lineage-close --run-id <runId> --reason-file <reason file>"),
      `不再追就关线: ${line}`);
    assert.ok(line.includes("--apply"), `先空跑看计划，再加 --apply: ${line}`);
    assert.ok(!/[A-Za-z]:[\\/]/.test(line), `行内无绝对路径: ${line}`);
    // 行宽兜底：合法的最长 runId（128 字符）在行内、命令完整、整行 ≤512（不靠 boundedLine 截断）。
    const LONG = "run_" + "z".repeat(124);
    const long = await runCollect(root, {
      refs: [`wao/${LONG}`],
      worktrees: [],
      eventsByRun: { [LONG]: withFailedTs(isolationFailed(LONG, root), RECENT_TS) },
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(long.lines);
    assert.equal(long.lines.length, 1, JSON.stringify(long.lines));
    assert.ok(long.lines[0].includes(LONG), `长 runId 在行内: ${long.lines[0]}`);
    assert.ok(long.lines[0].includes("--reason-file <reason file>` — dry run first, then --apply"),
      `命令完整（没被截断）: ${long.lines[0]}`);
    assert.ok(long.lines[0].length <= OPEN_ITEM_MAX_CHARS, `${long.lines[0].length}`);
  } finally { cleanupDir(root); }
});

test("第 246 批（b243b 改写）：谱系已关的不出这一行——根是自己、根是别人且根转录已关都算；根读不出不催", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246c-"));
  const runDir = join(root, "runs");
  try {
    makeGitRepo(root);
    mkdirSync(runDir, { recursive: true });
    const fact = projectFact(identifyProjectFromCwd(root, TEST_PROJECT_IO).key);
    // 1) 根就是自己、且已关。
    const selfClosed = withRecordedFact(withFailedTs([
      ...emptyDiffFailed("run_b246c1", root),
      { type: "run.lineage_closed", runId: "run_b246c1", rootRunId: "run_b246c1", reason: "dropped" },
    ], RECENT_TS), fact);
    // 2) 根是另一条运行、根转录已关（子只是续修成员）。
    const closedRoot = "run_b246root1";
    const closedChild = withRecordedFact(withFailedTs([
      { type: "run.session_reuse", runId: "run_b246c2", mode: "run_lineage", turn: "resume", rootRunId: closedRoot },
      ...emptyDiffFailed("run_b246c2", root),
    ], RECENT_TS), fact);
    // 3) 对照：根是另一条运行、根转录**没有**关闭事实 → 这一行出现。
    const openRoot = "run_b246root2";
    const openChild = withRecordedFact(withFailedTs([
      { type: "run.session_reuse", runId: "run_b246c3", mode: "run_lineage", turn: "resume", rootRunId: openRoot },
      ...emptyDiffFailed("run_b246c3", root),
    ], RECENT_TS), fact);
    // 4) 根转录读不出 → 不下"已关/未关"的结论，不催。
    const unreadableChild = withRecordedFact(withFailedTs([
      { type: "run.session_reuse", runId: "run_b246c4", mode: "run_lineage", turn: "resume", rootRunId: "run_b246root3" },
      ...emptyDiffFailed("run_b246c4", root),
    ], RECENT_TS), fact);
    const eventsByRun = {
      run_b246c1: selfClosed,
      run_b246c2: closedChild,
      run_b246c3: openChild,
      run_b246c4: unreadableChild,
      [closedRoot]: [{ type: "run.lineage_closed", runId: closedRoot, rootRunId: closedRoot, reason: "dropped" }],
      [openRoot]: [started(openRoot, root)],
      // run_b246root3 故意缺席：读失败。
    };
    // 根转录真实在场（解析按 runId 找文件；关闭事实的读取经注入读器）。
    for (const runId of [closedRoot, openRoot]) {
      writeFileSync(join(runDir, `${runId}.jsonl`), eventsByRun[runId].map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
    }
    const { lines } = await runCollect(root, {
      refs: ["wao/run_b246c1", "wao/run_b246c2", "wao/run_b246c3", "wao/run_b246c4"],
      worktrees: [],
      eventsByRun,
      over: { runDir, nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    const failedRows = lines.filter((line) => line.includes(FAILED_OPEN_MARKER));
    assert.equal(failedRows.length, 1, `只有谱系未关的那条出行: ${JSON.stringify(lines)}`);
    assert.ok(failedRows[0].includes("run_b246c3"), `没关的谱系点名: ${failedRows[0]}`);
    for (const hidden of ["run_b246c1", "run_b246c2", "run_b246c4"]) {
      assert.ok(!failedRows[0].includes(hidden), `${hidden} 不出这一行: ${failedRows[0]}`);
    }
    // 两条已关 + 一条根读不出 = 3 条都进留待回收（关不掉的线 / 已关的线不催）。
    assert.ok(lines.some((line) => line.startsWith("open item: 3 decided / superseded / lineage-closed / no-delivery / failed")),
      `其余照旧留待回收: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

test("第 246 批（b243c 改写）：谱系里已有交付在等裁决时不提示；只有谱系里没有待裁决交付的最新一轮才提示", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246d-"));
  try {
    makeGitRepo(root);
    const fact = projectFact(identifyProjectFromCwd(root, TEST_PROJECT_IO).key);
    const lineageResume = (runId, rootRunId) => [
      { type: "run.session_reuse", runId, mode: "run_lineage", turn: "resume", rootRunId },
    ];
    // 谱系一：旧一轮空 diff 失败（窗口内），后一轮（有交付、待裁决）更新 → 旧一轮不提示（不是最新一轮）。
    const OLD_ROOT = runIdAt(Date.UTC(2026, 10, 20, 1, 0, 0), "rt");
    const NEW_CHILD = runIdAt(Date.UTC(2026, 10, 20, 2, 0, 0), "ch");
    // 谱系二：旧一轮有交付待裁决，后一轮（最新）才是空 diff 失败 → 不提示；
    // 该收下的是那份待裁决的交付，不是关线。
    const OLD_ROOT2 = runIdAt(Date.UTC(2026, 10, 21, 1, 0, 0), "r2");
    const NEW_CHILD2 = runIdAt(Date.UTC(2026, 10, 21, 2, 0, 0), "c2");
    // 谱系三对照：没有待裁决交付的独立空 diff 运行 → 照旧提示关线（判定按谱系根，不是全局关掉）。
    const SOLO = runIdAt(Date.UTC(2026, 10, 22, 1, 0, 0), "so");
    const eventsByRun = {
      [OLD_ROOT]: withRecordedFact(withFailedTs([
        ...lineageResume(OLD_ROOT, OLD_ROOT),
        ...emptyDiffFailed(OLD_ROOT, root),
      ], RECENT_TS), fact),
      [NEW_CHILD]: withRecordedFact(withTerminalTs([
        ...lineageResume(NEW_CHILD, OLD_ROOT),
        ...settledUndecided(NEW_CHILD, root),
      ], RECENT_TS), fact),
      [OLD_ROOT2]: withRecordedFact(withTerminalTs([
        ...lineageResume(OLD_ROOT2, OLD_ROOT2),
        ...settledUndecided(OLD_ROOT2, root),
      ], RECENT_TS), fact),
      [NEW_CHILD2]: withRecordedFact(withFailedTs([
        ...lineageResume(NEW_CHILD2, OLD_ROOT2),
        ...emptyDiffFailed(NEW_CHILD2, root),
      ], RECENT_TS), fact),
      [SOLO]: withRecordedFact(withFailedTs(emptyDiffFailed(SOLO, root), RECENT_TS), fact),
    };
    const { lines } = await runCollect(root, {
      refs: [`wao/${OLD_ROOT}`, `wao/${NEW_CHILD}`, `wao/${OLD_ROOT2}`, `wao/${NEW_CHILD2}`, `wao/${SOLO}`],
      worktrees: [],
      eventsByRun,
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    const failedRows = lines.filter((line) => line.includes(FAILED_OPEN_MARKER));
    assert.equal(failedRows.length, 1, `只有没有待裁决交付那条出行: ${JSON.stringify(lines)}`);
    assert.ok(failedRows[0].includes(SOLO), `提示指向独立那条: ${failedRows[0]}`);
    for (const hidden of [OLD_ROOT, NEW_CHILD, OLD_ROOT2, NEW_CHILD2]) {
      assert.ok(!failedRows[0].includes(hidden), `${hidden} 不出这一行: ${failedRows[0]}`);
    }
    // 两轮空 diff（谱系一的旧一轮、谱系二的最新一轮）都计入留待回收（不再催）。
    assert.ok(lines.some((line) => line.startsWith("open item: 2 decided / superseded / lineage-closed / no-delivery / failed")),
      `不催的空 diff 进留待回收: ${JSON.stringify(lines)}`);
    // 两份待裁决交付仍在"等裁决"里——关线提示不能把它们抹掉。
    assert.ok(lines.some((line) => line.startsWith("open item: 2 settled delivery run(s) await a Lead decision")
      && line.includes(OLD_ROOT2) && line.includes(NEW_CHILD)), `待裁决交付仍在等裁决行: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

test("第 246 批：其他终态 failed 的收口也进这一行；已有交付在等裁决的失败不进（留在等裁决行）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246e-"));
  try {
    makeGitRepo(root);
    // 没请求交付、终态 failed：no_delivery_requested 也是"WAO 看得到的失败收口"。
    const NO_DELIVERY_FAILED = "run_b246ndf";
    // 交付已创建、验证有结果，但运行终态 failed：delivery_settled，待 Lead 裁决——
    // 关线会把这份待裁决交付抹掉，所以不进这一行。
    const DELIVERED_FAILED = "run_b246dvf";
    const verified = makeVerifiedRef(DELIVERED_FAILED);
    const deliveredFailed = withFailedTs([
      startedWithDelivery(DELIVERED_FAILED, root),
      running(DELIVERED_FAILED),
      terminal(DELIVERED_FAILED, "failed"),
      { type: "run.delivery_created", runId: DELIVERED_FAILED, agentId: "coder_low", delivery: verified },
      { type: "run.delivery_verification_passed", runId: DELIVERED_FAILED, agentId: "coder_low", delivery: verified },
    ], RECENT_TS);
    assert.equal(determineRunSettlement(deliveredFailed, DELIVERED_FAILED).reason, "delivery_settled",
      "夹具前提：交付待裁决（状态 failed）");
    const { lines } = await runCollect(root, {
      refs: [`wao/${NO_DELIVERY_FAILED}`, `wao/${DELIVERED_FAILED}`],
      worktrees: [],
      eventsByRun: {
        [NO_DELIVERY_FAILED]: withFailedTs([
          started(NO_DELIVERY_FAILED, root), running(NO_DELIVERY_FAILED), terminal(NO_DELIVERY_FAILED, "failed"),
        ], RECENT_TS),
        [DELIVERED_FAILED]: deliveredFailed,
      },
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    const failedRows = lines.filter((line) => line.includes(FAILED_OPEN_MARKER));
    assert.equal(failedRows.length, 1, JSON.stringify(lines));
    assert.ok(failedRows[0].includes(NO_DELIVERY_FAILED), `终态 failed 的无交付收口进这一行: ${failedRows[0]}`);
    assert.ok(!failedRows[0].includes(DELIVERED_FAILED), `待裁决交付的失败不进这一行: ${failedRows[0]}`);
    assert.ok(lines.some((line) => line.includes("await a Lead decision") && line.includes(DELIVERED_FAILED)),
      `待裁决交付照旧在等裁决行: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 246 批第 2 轮（opus FIX_FIRST）：
//   - 重派（wao retry）不声明谱系根，只在新运行的 run.started.retryOf 里记原 runId——
//     被重派过的失败在旧谱系里仍像"最新一轮"，但不该再提示关线（看板把 retryOf 指向
//     它的运行算跟进：ownerAttention 的 isFollowUp）。重派那条还在跑、已经收下都算。
//   - 续修并收下（同一谱系更晚一轮且已裁决）→ 不提示（最新一轮规则）。
//   - 终态事件读不到时间、nowFn 抛错 → 说不清 24 小时窗口，不提示，计入留待回收。
// ═══════════════════════════════════════════════════════════════════════════

test("第 246 批第 2 轮：失败后重派（重派还在跑 / 已收下）→ 不提示关线，计入留待回收", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246r1-"));
  try {
    makeGitRepo(root);
    const F1 = "run_b246retry_running";
    const R1 = "run_b246retry_running_again";
    const F2 = "run_b246retry_done";
    const R2 = "run_b246retry_done_again";
    // 重派那条还在跑：只记 retryOf（不声明谱系根，所以是另一条谱系）。
    const retryRunning = [
      { ...startedWithDelivery(R1, root), retryOf: F1 },
      running(R1),
    ];
    // 重派那条已经收下：交付验证通过并已采纳。
    const verified = makeVerifiedRef(R2);
    const retryAccepted = [
      { ...startedWithDelivery(R2, root), retryOf: F2 },
      running(R2),
      terminal(R2),
      { type: "run.delivery_created", runId: R2, agentId: "coder_low", delivery: verified },
      { type: "run.delivery_verification_passed", runId: R2, agentId: "coder_low", delivery: verified },
      accepted(R2),
    ];
    const eventsByRun = {
      [F1]: withFailedTs(isolationFailed(F1, root), RECENT_TS),
      [F2]: withFailedTs(emptyDiffFailed(F2, root), RECENT_TS),
      [R1]: retryRunning,
      [R2]: retryAccepted,
    };
    assert.equal(determineRunSettlement(eventsByRun[F1], F1).reason, "isolation_failed", "夹具前提：失败收口");
    assert.equal(determineRunSettlement(eventsByRun[F2], F2).reason, "packaging_failed", "夹具前提：打包失败收口");
    assert.equal(determineRunSettlement(eventsByRun[R2], R2).facts.acceptanceStatus, "accepted",
      "夹具前提：重派那条已收下");
    const { lines } = await runCollect(root, {
      refs: Object.keys(eventsByRun).map((id) => `wao/${id}`),
      worktrees: [],
      eventsByRun,
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    assert.ok(!lines.some((line) => line.includes(FAILED_OPEN_MARKER)),
      `重派过的不提示关线: ${JSON.stringify(lines)}`);
    // 两条旧失败与已收下的重派都计入留待回收；还在跑的重派不算。
    assert.ok(lines.some((line) => line.startsWith("open item: 3 decided / superseded / lineage-closed / no-delivery / failed")),
      `被重派的失败在回收行: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

test("第 246 批第 2 轮：失败后续修并收下（同一谱系更晚一轮、已裁决）→ 不提示关线", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246r2-"));
  try {
    makeGitRepo(root);
    const fact = projectFact(identifyProjectFromCwd(root, TEST_PROJECT_IO).key);
    const FAILED = runIdAt(Date.UTC(2026, 10, 20, 1, 0, 0), "fa");
    const CONTINUED = runIdAt(Date.UTC(2026, 10, 20, 2, 0, 0), "fc");
    const eventsByRun = {
      [FAILED]: withRecordedFact(withFailedTs([
        { type: "run.session_reuse", runId: FAILED, mode: "run_lineage", turn: "first", rootRunId: FAILED },
        ...emptyDiffFailed(FAILED, root),
      ], RECENT_TS), fact),
      [CONTINUED]: withRecordedFact(withTerminalTs([
        { type: "run.session_reuse", runId: CONTINUED, mode: "run_lineage", turn: "resume", rootRunId: FAILED },
        ...settledUndecided(CONTINUED, root),
        accepted(CONTINUED),
      ], RECENT_TS), fact),
    };
    assert.equal(determineRunSettlement(eventsByRun[CONTINUED], CONTINUED).facts.acceptanceStatus, "accepted",
      "夹具前提：续修那条已收下");
    const { lines } = await runCollect(root, {
      refs: [`wao/${FAILED}`, `wao/${CONTINUED}`],
      worktrees: [],
      eventsByRun,
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(lines);
    assert.ok(!lines.some((line) => line.includes(FAILED_OPEN_MARKER)),
      `续修并收下的旧失败不提示关线: ${JSON.stringify(lines)}`);
    assert.ok(lines.some((line) => line.startsWith("open item: 2 decided / superseded / lineage-closed / no-delivery / failed")),
      `旧失败与已收下的续修都计入留待回收: ${JSON.stringify(lines)}`);
  } finally { cleanupDir(root); }
});

test("第 246 批第 2 轮：终态时刻读不到、nowFn 抛错 → 都不提示关线，计入留待回收", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-oi-b246r3-"));
  try {
    makeGitRepo(root);
    // 1) 终态事件没有 ts → 年龄/窗口说不清。
    const NO_TS = "run_b246nots";
    const noTs = await runCollect(root, {
      refs: [`wao/${NO_TS}`],
      worktrees: [],
      eventsByRun: { [NO_TS]: isolationFailed(NO_TS, root) },
      over: { nowFn: () => WINDOW_NOW_MS },
    });
    assertLineShape(noTs.lines);
    assert.ok(!noTs.lines.some((line) => line.includes(FAILED_OPEN_MARKER)),
      `读不到时间不提示: ${JSON.stringify(noTs.lines)}`);
    assert.ok(noTs.lines.some((line) => line.startsWith("open item: 1 decided / superseded / lineage-closed / no-delivery / failed")),
      `计入留待回收: ${JSON.stringify(noTs.lines)}`);

    // 2) nowFn 抛错 → 24 小时窗口说不清（不能因此让整份 preflight 失败）。
    const CLOCK = "run_b246clock";
    const clock = await runCollect(root, {
      refs: [`wao/${CLOCK}`],
      worktrees: [],
      eventsByRun: { [CLOCK]: withFailedTs(isolationFailed(CLOCK, root), RECENT_TS) },
      over: { nowFn: () => { throw new Error("clock unreadable"); } },
    });
    assertLineShape(clock.lines);
    assert.ok(!clock.lines.some((line) => line.includes(FAILED_OPEN_MARKER)),
      `nowFn 抛错不提示: ${JSON.stringify(clock.lines)}`);
    assert.ok(clock.lines.some((line) => line.startsWith("open item: 1 decided / superseded / lineage-closed / no-delivery / failed")),
      `计入留待回收: ${JSON.stringify(clock.lines)}`);
  } finally { cleanupDir(root); }
});
