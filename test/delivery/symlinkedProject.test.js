// 项目放在软链接路径下（macOS 的 /tmp、/var，软链接的家目录/项目盘；Windows 上是 junction）。
// git 报出的路径是展开过链接的真实路径，WAO 手里的是原写法——两边按字符串比会判错。
// 每个场景：真 git 仓库 <root>/real/repo，经 <root>/link（指向 real 的链接）访问。

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertCommittedDeliveryRef, packageDelivery, proveContinuationWorktree, proveLinkedWorktree,
  resolveDeliveryCommit,
} from "../../src/delivery.js";
import {
  createWorktree, removeWorktree, removeWorktreeNoForce, terminalWorktreeVerdict,
} from "../../src/isolation.js";
import { sameDirectory } from "../../src/platform/sameDirectory.js";
import { _sweepStaleVerifyWorktrees } from "../../src/application/runVerifyCommit.js";
import { applyWorktreeReclaim } from "../../src/application/worktreeReclaim.js";
import { collectLeadOpenItems } from "../../src/application/leadOpenItems.js";
import { identifyProjectFromCwd } from "../../src/projectIdentity.js";
import { git, initGitRepo } from "../_gitRepoFixture.mjs";

const RUN_ID = "run_linked0001";
const ISOLATION = { type: "worktree", strategy: "persistent" };

function makeProject(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "wao-symlinked-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const realRepo = join(root, "real", "repo");
  mkdirSync(join(realRepo, "src"), { recursive: true });
  symlinkSync(join(root, "real"), join(root, "link"), "junction");
  initGitRepo(realRepo);
  writeFileSync(join(realRepo, "src", "a.js"), "const a = 1;\n");
  git(["add", "."], realRepo);
  git(["commit", "-m", "init"], realRepo);
  return { root, realRepo, repo: join(root, "link", "repo"), base: git(["rev-parse", "HEAD"], realRepo) };
}

function deliveryInput(worktreePath, baseCommit) {
  return {
    runId: RUN_ID, worktreePath, baseCommit,
    allowedPaths: ["src"], isolation: ISOLATION, verificationCommands: ["node --version"],
  };
}

const verdict = (fx, worktreePath) => terminalWorktreeVerdict({ worktreePath, runId: RUN_ID, repoCwd: fx.repo });
const deliveryCode = (code) => (error) => {
  assert.equal(error.deliveryCode, code, error.message);
  return true;
};

test("经链接路径：打包、核验提交、恢复、续修前树证明都通过，记录里保留原写法", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  proveLinkedWorktree(deliveryInput(wt.path, fx.base));
  writeFileSync(join(wt.path, "src", "a.js"), "const a = 2;\n");

  const input = deliveryInput(wt.path, fx.base);
  const ref = packageDelivery(input);
  assert.equal(ref.worktreePath, wt.path.replace(/\\/g, "/"));
  assertCommittedDeliveryRef(ref);
  assert.equal(resolveDeliveryCommit(input).source, "recovered");
  const proof = proveContinuationWorktree(wt.path, { baseCommit: fx.base, deliveryCommit: ref.deliveryCommit });
  assert.equal(proof.worktreePath, wt.path.replace(/\\/g, "/"));
});

test("经链接路径：终态判定可回收，删树后目录与 git 登记都清掉", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  assert.equal(verdict(fx, wt.path), "ready");
  assert.deepEqual(await removeWorktree(wt.path), { removed: true, registrationLeft: null });
  assert.equal(existsSync(wt.path), false);
  assert.equal(existsSync(join(fx.realRepo, ".git", "worktrees", RUN_ID)), false, "管理条目应已清掉");
});

test("经链接路径：终态自动回收用的无 --force 删法同样删净", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  assert.equal(removeWorktreeNoForce(wt.path), true);
  assert.equal(existsSync(join(fx.realRepo, ".git", "worktrees", RUN_ID)), false, "管理条目应已清掉");
});

test("sameDirectory：链接与真实路径是同一个；不同目录、读不出都不是", (t) => {
  const fx = makeProject(t);
  assert.equal(sameDirectory(fx.repo, fx.realRepo), true);
  assert.equal(sameDirectory(fx.repo, join(fx.realRepo, "src")), false);
  assert.equal(sameDirectory(join(fx.repo, "missing"), join(fx.realRepo, "missing")), false);
});

test("经链接给出主检出：仍然按主检出拒绝", async (t) => {
  const fx = makeProject(t);
  assert.throws(() => proveLinkedWorktree(deliveryInput(fx.repo, fx.base)), deliveryCode("primary_checkout"));
  assert.throws(
    () => proveContinuationWorktree(fx.repo, { baseCommit: fx.base, deliveryCommit: null }),
    deliveryCode("primary_checkout"),
  );
  assert.throws(
    () => assertCommittedDeliveryRef({
      schemaVersion: 1, kind: "git_commit", runId: RUN_ID, worktreePath: fx.repo,
    }),
    /primary checkout/,
  );
});

test("别处的 .wao-worktrees 链接指到本仓的树：拒绝", async (t) => {
  const fx = makeProject(t);
  await createWorktree(fx.repo, RUN_ID);
  mkdirSync(join(fx.root, "alias"));
  symlinkSync(join(fx.realRepo, ".wao-worktrees"), join(fx.root, "alias", ".wao-worktrees"), "junction");
  const alias = join(fx.root, "alias", ".wao-worktrees", RUN_ID);

  assert.equal(verdict(fx, alias), "unproven_path");
  assert.throws(
    () => proveContinuationWorktree(alias, { baseCommit: fx.base, deliveryCommit: null }),
    deliveryCode("worktree_path_mismatch"),
  );
});

for (const [name, segments] of [
  [".wao-worktrees 自己", [".wao-worktrees"]],
  ["树目录自己", [".wao-worktrees", RUN_ID]],
]) {
  test(`${name}是链接：拒绝`, async (t) => {
    const fx = makeProject(t);
    const wt = await createWorktree(fx.repo, RUN_ID);
    const moved = join(fx.root, "elsewhere");
    renameSync(join(fx.realRepo, ...segments), moved);
    symlinkSync(moved, join(fx.realRepo, ...segments), "junction");

    assert.equal(verdict(fx, wt.path), "unproven_path");
    assert.throws(
      () => proveContinuationWorktree(wt.path, { baseCommit: fx.base, deliveryCommit: null }),
      deliveryCode("worktree_path_mismatch"),
    );
    assert.throws(
      () => proveLinkedWorktree(deliveryInput(wt.path, fx.base)),
      deliveryCode("worktree_path_mismatch"),
    );
  });
}

test("经链接路径：登记着、目录已消失的嵌套树仍挡住回收", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  git(["worktree", "add", "--detach", join(wt.path, ".wao-worktrees", "run_nested0001")], wt.path);
  rmSync(join(wt.path, ".wao-worktrees"), { recursive: true, force: true });
  assert.equal(verdict(fx, wt.path), "nested_tree_present");
});

test("清扫经链接也不删登记着的 verify-* 目录，没登记的孤儿照删", async (t) => {
  const fx = makeProject(t);
  const live = join(fx.repo, ".wao-worktrees", "verify-live");
  const orphan = join(fx.repo, ".wao-worktrees", "verify-orphan");
  git(["worktree", "add", "--detach", live], fx.repo);
  mkdirSync(orphan);

  await _sweepStaleVerifyWorktrees(
    (args, opts) => execFileSync("git", args, { ...opts, encoding: "utf8", stdio: "pipe", windowsHide: true }),
    fx.repo,
  );

  assert.equal(existsSync(join(live, "src", "a.js")), true, "登记着的目录可能正在用，不能删");
  assert.equal(existsSync(orphan), false);
});

test("批量清退：runDir 经链接落在待删树里仍拒绝", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  const runDir = join(wt.path, "runs");
  mkdirSync(runDir);
  const planPath = join(fx.root, "plan.json");
  const plan = JSON.stringify({
    version: 1,
    runDir,
    repo: { gitCommonDir: join(fx.realRepo, ".git"), mainWorktreePath: fx.realRepo },
    // 计划里的树路径是 `git worktree list` 的写法（真实路径）。
    items: [{ action: "remove_tree", treePath: join(fx.realRepo, ".wao-worktrees", RUN_ID) }],
  });
  writeFileSync(planPath, plan);

  const result = await applyWorktreeReclaim({
    planPath, expectSha256: createHash("sha256").update(plan).digest("hex"),
  });
  assert.equal(result.refused, "run_dir_inside_target");
});

test("临时目录判定：tmpdir 是链接写法、cwd 是真实路径，仍算 scratch", (t) => {
  const fx = makeProject(t);
  const identity = identifyProjectFromCwd(fx.realRepo, {
    platform: process.platform, realpath: realpathSync.native, tmpdir: join(fx.root, "link"),
  });
  assert.equal(identity.kind, "scratch");
});

test("跨工作树提示：派发记录是链接写法、绑定根是真实路径，不算另一棵树", async (t) => {
  const fx = makeProject(t);
  const ref = {
    schemaVersion: 1, kind: "git_commit", runId: RUN_ID, baseCommit: fx.base, deliveryCommit: "d".repeat(40),
    branch: `wao/${RUN_ID}`, worktreePath: join(fx.repo, ".wao-worktrees", RUN_ID), changedFiles: ["src/a.js"],
    verification: { status: "passed", commands: [], verifiedCommit: "d".repeat(40), results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
  };
  const events = [
    {
      type: "run.started", runId: RUN_ID, agentId: "coder_low", backend: "claude-code", cwd: fx.repo,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
    },
    { type: "run.state_change", runId: RUN_ID, agentId: "coder_low", from: "pending", to: "running", reason: "first_event" },
    { type: "run.state_change", runId: RUN_ID, agentId: "coder_low", from: "running", to: "completed", reason: "done" },
    { type: "run.delivery_created", runId: RUN_ID, agentId: "coder_low", delivery: ref },
    { type: "run.delivery_verification_passed", runId: RUN_ID, agentId: "coder_low", delivery: ref },
  ];

  const lines = await collectLeadOpenItems({
    authorizedWorkspaceRoot: fx.realRepo,
    runDir: join(fx.root, "runs-unused"),
    execGitFn: (args) => (args[0] === "for-each-ref" ? `refs/heads/wao/${RUN_ID}\n` : ""),
    resolveTranscriptFn: (runDir, runId) => join(runDir, `${runId}.jsonl`),
    readTranscriptFn: async () => events,
    projectIo: { platform: process.platform, realpath: realpathSync.native, tmpdir: "" },
    identifyProjectFn: (root) => ({ kind: "project", key: root === fx.realRepo ? "a" : "b" }),
    codeCheckoutRoot: join(fx.root, "code-checkout"),
  });

  assert.equal(lines.length, 1, JSON.stringify(lines));
  assert.match(lines[0], new RegExp(RUN_ID));
  assert.doesNotMatch(lines[0], /another worktree/);
});
