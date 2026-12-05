import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import {
  inspectDelivery,
  packageDelivery,
  prepareDeliveryRequest,
  detectAbsolutePathLiteral,
  listWorktreeChangedPaths,
  resolveDeliveryCommit,
  assertCommittedDeliveryRef,
  proveContinuationWorktree,
  DeliveryError,
  DELIVERY_IDENTITY,
  commitMetaMatchesDelivery,
  commitMetaShowArgs,
  deliveryCommitMessage,
  parseCommitMessageAndIdentity,
} from "../../src/delivery.js";
import { baseRepoFixture, copyGitRepo, git as fixtureGit, initGitRepo } from "../_gitRepoFixture.mjs";

// ===== Constants =====

const RUN_ID = "run_test0001";
const BRANCH = `wao/${RUN_ID}`;

// ===== Helpers =====

/** Shared pristine base for this file's repos; each test copies its own. */
const repoBase = baseRepoFixture("delivery", async (dir) => {
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "a.js"), "const a = 1;\n");
  await writeFile(join(dir, "src", "b.js"), "const b = 2;\n");
  await writeFile(join(dir, "README.md"), "# test\n");
  await writeFile(join(dir, ".gitignore"), "node_modules/\n*.env\nsecret/\n");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m "init"', { cwd: dir, stdio: "ignore" });
  return execSync("git rev-parse HEAD", {
    cwd: dir,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  }).trim();
});

/** Create a temp git repo with initial structure. Returns { repo, baseCommit }. */
async function makeRepo() {
  const base = await repoBase;
  return { repo: copyGitRepo(base.dir, "wao-deliv-"), baseCommit: base.value };
}

/** Create a linked worktree at wao/<runId>. */
function makeWorktree(repo, runId = RUN_ID) {
  const wtPath = join(repo, ".wao-worktrees", runId);
  execSync(`git worktree add "${wtPath}" -b wao/${runId}`, {
    cwd: repo,
    stdio: "ignore",
  });
  return wtPath;
}

/** Clean up temp repo with retry (Windows file lock resilience). */
async function cleanupRepo(repo) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await rm(repo, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 4) return; // best effort — don't mask test failures
      await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
    }
  }
}

/** Build a valid base input, allowing overrides. */
function baseInput(worktreePath, baseCommit, overrides = {}) {
  return {
    runId: RUN_ID,
    worktreePath,
    baseCommit,
    allowedPaths: ["src"],
    isolation: { type: "worktree", strategy: "persistent" },
    verificationCommands: ["npm test"],
    ...overrides,
  };
}

// Early-input-rejection cases (e.g. 2A-10..2C-10 below) are thrown by
// validateInput (src/delivery.js) before any Git/filesystem access, so they
// need no real repo/worktree: shape-valid synthetic values suffice and are
// never touched on disk. Only for cases whose assertion never reaches Git.
const SYNTHETIC_WORKTREE_PATH = "C:/wao-synthetic-worktree";
const SYNTHETIC_BASE_COMMIT = "0".repeat(40);

/** Filesystem-free base input for cases rejected by validateInput before Git. */
function syntheticInput(overrides = {}) {
  return baseInput(SYNTHETIC_WORKTREE_PATH, SYNTHETIC_BASE_COMMIT, overrides);
}

/** Assert that a delivery call throws with a specific deliveryCode. */
function assertDeliveryError(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(
      err.deliveryCode,
      code,
      `expected deliveryCode=${code}, got ${err.deliveryCode}: ${err.message}`,
    );
    return true;
  });
}

const norm = (p) => p.replace(/\\/g, "/");

// ===== 2A Tests: Happy path inspection =====

test("2A-01: inspectDelivery returns proposed DeliveryRef for one allowed modified tracked file", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.equal(ref.schemaVersion, 1);
    assert.equal(ref.kind, "git_commit");
    assert.equal(ref.runId, RUN_ID);
    assert.equal(ref.baseCommit, baseCommit);
    assert.equal(ref.deliveryCommit, null);
    assert.equal(ref.branch, BRANCH);
    assert.deepEqual(ref.changedFiles, ["src/a.js"]);
    assert.equal(ref.verification.status, "pending");
    assert.deepEqual(ref.verification.commands, ["npm test"]);
    assert.equal(ref.acceptance.status, "pending");
    assert.equal(ref.acceptance.reviewerType, "lead_agent");
    assert.equal(ref.integration.status, "pending");
    assert.equal(ref.integration.targetCommit, null);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-02: inspectDelivery includes allowed untracked non-ignored file", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "new.js"), "export const x = 1;\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.changedFiles.includes("src/new.js"));
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-03: modified + deleted + untracked produce sorted unique changedFiles", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // modify a.js, delete b.js, create c.js (untracked)
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await rm(join(wtPath, "src", "b.js"));
    await writeFile(join(wtPath, "src", "c.js"), "new\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.changedFiles, ["src/a.js", "src/b.js", "src/c.js"]);
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: Disallowed paths =====

test("2A-04: disallowed modified tracked file fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "README.md"), "# changed\n");
    assertDeliveryError(
      () => inspectDelivery(baseInput(wtPath, baseCommit)),
      "disallowed_path",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-05: disallowed untracked file fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Allowed change + disallowed untracked
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await mkdir(join(wtPath, "other"), { recursive: true });
    await writeFile(join(wtPath, "other", "hack.js"), "bad\n");
    assertDeliveryError(
      () => inspectDelivery(baseInput(wtPath, baseCommit)),
      "disallowed_path",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-06: ignored untracked file is not included in delivery content", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Allowed change
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    // Ignored file (*.env in .gitignore)
    await writeFile(join(wtPath, "src", "secret.env"), "KEY=123\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.ok(!ref.changedFiles.includes("src/secret.env"));
    assert.ok(ref.changedFiles.includes("src/a.js"));
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: Fail-closed conditions =====

test("2A-07: empty diff fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    assertDeliveryError(
      () => inspectDelivery(baseInput(wtPath, baseCommit)),
      "empty_diff",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-08: non-Git path fails closed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-notgit-"));
  // Fixture guard: WAO run rules pin TEMP/TMP inside the worktree scratch
  // (<worktreeRoot>/.wao/runs/<task>/). Git repo discovery would then walk UP
  // from this mkdtemp fixture into the REAL worktree and turn the intended
  // "non-Git path" into an ancestor-repo hit (toplevel mismatch →
  // worktree_path_mismatch instead of not_a_git_repo). GIT_CEILING_DIRECTORIES
  // blocks upward discovery for the duration of this one assertion, making the
  // fixture a genuine non-repo path under ANY TEMP location (with the default
  // out-of-repo TEMP the ceiling is simply never reached). The assertion itself
  // is unchanged; env is restored in finally.
  const previousCeiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = join(import.meta.dirname, "..", "..").replace(/\\/g, "/");
  try {
    assertDeliveryError(
      () => inspectDelivery(baseInput(dir, "0".repeat(40))),
      "not_a_git_repo",
    );
  } finally {
    if (previousCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = previousCeiling;
    await rm(dir, { recursive: true, force: true });
  }
});

test("2A-09: primary checkout fails as non-isolated", async () => {
  const { repo, baseCommit } = await makeRepo();
  try {
    // The primary checkout is on main. To isolate the primary-checkout test
    // from the wrong-branch check, put the primary worktree on wao/<runId>
    // so the only failure is "this is the main checkout, not a linked one".
    execSync(`git checkout -b ${BRANCH}`, { cwd: repo, stdio: "ignore" });
    await writeFile(join(repo, "src", "a.js"), "modified\n");
    assertDeliveryError(
      () => inspectDelivery(baseInput(repo, baseCommit)),
      "primary_checkout",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: Isolation validation =====

test("2A-10: isolation strategy ephemeral fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({
          isolation: { type: "worktree", strategy: "ephemeral" },
        }),
      ),
    "invalid_isolation",
  );
});

test("2A-11: isolation type none fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({
          isolation: { type: "none", strategy: "persistent" },
        }),
      ),
    "invalid_isolation",
  );
});

test("2A-12: missing isolation fails closed", () => {
  const input = syntheticInput();
  delete input.isolation;
  assertDeliveryError(() => inspectDelivery(input), "invalid_isolation");
});

// ===== 2A Tests: Git state validation =====

test("2A-13: detached HEAD fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    execSync("git checkout --detach", { cwd: wtPath, stdio: "ignore" });
    assertDeliveryError(
      () => inspectDelivery(baseInput(wtPath, baseCommit)),
      "detached_head",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-14: wrong branch fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = join(repo, ".wao-worktrees", "other");
  execSync(`git worktree add "${wtPath}" -b wao/wrong_branch`, {
    cwd: repo,
    stdio: "ignore",
  });
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    assertDeliveryError(
      () => inspectDelivery(baseInput(wtPath, baseCommit)),
      "wrong_branch",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-15: base commit mismatch fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Advance worktree HEAD past base
    await writeFile(join(wtPath, "src", "new.js"), "new\n");
    execSync("git add .", { cwd: wtPath, stdio: "ignore" });
    execSync('git commit -m "advance"', { cwd: wtPath, stdio: "ignore" });
    assertDeliveryError(
      () => inspectDelivery(baseInput(wtPath, baseCommit)),
      "base_commit_mismatch",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: worker-staged changes (第 135 批，决定 0130) =====
//
// 口径（决定 0130）：打包以工作树内容为准；worker 留下的暂存改动在打包前被
// 混合重置（不动工作树文件），不再让整轮交付失败。必改面只有两个——"重置后
// 交付内容与工作树不一致"（不可能：staging 的输入就是工作树读数）与"工作树
// 文件被改动/丢失"（重置是 --mixed，下面逐形实测）。staged-only 字节（暂存后
// 又从工作树删掉的文件）随索引条目一起消失，按工作树权威口径不算内容丢失，
// 用 2A-16d 定格。

test("2A-16: worker-staged changes no longer fail packaging — reset to baseline, worktree-authoritative", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
    // Staged state must NOT show up in the worktree-authoritative diff.
    const inspected = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(inspected.changedFiles, ["src/a.js"]);
    // Packaging resets the index and proceeds; the fact rides on the ref.
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.stagedResetPaths, ["src/a.js"]);
    assert.equal("stagedResetTruncated" in ref, false, "no truncation flag under the cap");
    // The commit carries the worktree content (not the staged bytes — same
    // here), and the working-tree file was never touched by the reset.
    const committed = execSync(`git show ${ref.deliveryCommit}:src/a.js`, {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    assert.equal(committed, "modified\n");
    assert.equal(readFileSync(join(wtPath, "src", "a.js"), "utf8"), "modified\n");
    const stagedLeft = execSync("git diff --name-only --cached -z", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    assert.equal(stagedLeft.trim(), "", "index left clean after packaging");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16b: staged worktree content differing from index — worktree version is delivered, staged-only bytes are not", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Index holds "staged-only\n"; the worktree holds "worktree\n". Packaging
    // is worktree-authoritative: the commit must contain "worktree\n".
    await writeFile(join(wtPath, "src", "a.js"), "staged-only\n");
    execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "a.js"), "worktree\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.stagedResetPaths, ["src/a.js"]);
    const committed = execSync(`git show ${ref.deliveryCommit}:src/a.js`, {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    assert.equal(committed, "worktree\n", "commit matches the working tree, not the staged blob");
    assert.equal(readFileSync(join(wtPath, "src", "a.js"), "utf8"), "worktree\n");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16c: staged new file still present in the worktree — delivered as untracked after the reset", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "new.js"), "brand new\n");
    execSync("git add src/new.js", { cwd: wtPath, stdio: "ignore" });
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.changedFiles.includes("src/new.js"), "untracked-after-reset file is detected and delivered");
    assert.deepEqual(ref.stagedResetPaths, ["src/new.js"]);
    const committed = execSync(`git show ${ref.deliveryCommit}:src/new.js`, {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    assert.equal(committed, "brand new\n");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16d: staged-only blob (file staged then deleted from the worktree) is not delivered — worktree-authoritative loss surface, fixed by design", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Stage a NEW file, then delete it from the worktree. After the mixed
    // reset the path is neither a tracked change nor untracked: the
    // staged-only bytes are gone and the delivery carries no trace of them.
    // A separate real worktree change keeps the diff non-empty.
    await writeFile(join(wtPath, "src", "ghost.js"), "ghost\n");
    execSync("git add src/ghost.js", { cwd: wtPath, stdio: "ignore" });
    rmSync(join(wtPath, "src", "ghost.js")); // Windows 原生命令环境安全（续修 7）
    await writeFile(join(wtPath, "src", "a.js"), "real change\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.changedFiles, ["src/a.js"], "staged-only blob never reaches the delivery");
    assert.deepEqual(ref.stagedResetPaths, ["src/ghost.js"], "the reset fact still names the path");
    let ghostAbsent = false;
    try {
      execSync(`git show ${ref.deliveryCommit}:src/ghost.js`, {
        cwd: repo, stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      ghostAbsent = true; // non-zero exit = path not in the commit (expected)
    }
    assert.ok(ghostAbsent, "ghost.js must not be in the delivery commit");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16e: staged change outside allowedPaths still fails disallowed_path after the reset (no scope widening)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "README.md"), "# hijacked\n");
    execSync("git add README.md", { cwd: wtPath, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "a.js"), "legit\n");
    assertDeliveryError(
      () => packageDelivery(baseInput(wtPath, baseCommit)),
      "disallowed_path",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16f: reset failure fails closed with pre_staged_changes (held index lock)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const indexPath = execSync("git rev-parse --git-path index", {
    cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
  const lockPath = resolve(wtPath, indexPath) + ".lock";
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
    await writeFile(lockPath, "", "utf8");
    assertDeliveryError(
      () => packageDelivery(baseInput(wtPath, baseCommit)),
      "pre_staged_changes",
    );
    // Fail-closed leaves everything as it was: index still staged, worktree
    // file untouched.
    const stagedLeft = execSync("git diff --name-only --cached", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    assert.match(stagedLeft, /src\/a\.js/, "staged entry survives a failed reset");
    assert.equal(readFileSync(join(wtPath, "src", "a.js"), "utf8"), "modified\n");
  } finally {
    try { execSync(`rm "${lockPath}"`, { stdio: "ignore" }); } catch { /* already gone */ }
    await cleanupRepo(repo);
  }
});

test("2A-16g: bounded reset fact — 65 staged paths reset, fact lists 64 with truncation flag", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    for (let i = 0; i < 65; i += 1) {
      await writeFile(join(wtPath, "src", `f${String(i).padStart(2, "0")}.js`), `x${i}\n`);
    }
    execSync("git add src", { cwd: wtPath, stdio: "ignore" });
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.equal(ref.stagedResetPaths.length, 64);
    assert.equal(ref.stagedResetTruncated, true);
    assert.equal(ref.changedFiles.length, 65, "all 65 worktree files delivered regardless of the fact cap");
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: 续修 1（先证明、后重置；显式基线）——任何拒绝前后索引不变 =====

/** 快照 worktree 的暂存路径集（确定性形式，与生产读同款 --no-renames）。 */
function stagedPaths(wtPath) {
  return execSync("git diff --no-renames --name-only --cached -z", {
    cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).split("\0").filter(Boolean).sort();
}

test("2A-16i: primary checkout refusal leaves the index untouched (proof runs before any reset)", async () => {
  const { repo, baseCommit } = await makeRepo();
  try {
    await writeFile(join(repo, "src", "a.js"), "staged in primary\n");
    execSync("git add src/a.js", { cwd: repo, stdio: "ignore" });
    const before = stagedPaths(repo);
    assertDeliveryError(
      () => packageDelivery(baseInput(repo, baseCommit)),
      "primary_checkout",
    );
    assert.deepEqual(stagedPaths(repo), before, "index unchanged after the refusal");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16j: wrong branch refusal leaves the index untouched", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = join(repo, ".wao-worktrees", "other-branch-tree");
  try {
    execSync(`git worktree add -b other-branch "${wtPath}"`, { cwd: repo, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "a.js"), "staged on wrong branch\n");
    execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
    const before = stagedPaths(wtPath);
    assertDeliveryError(
      () => packageDelivery(baseInput(wtPath, baseCommit)),
      "wrong_branch",
    );
    assert.deepEqual(stagedPaths(wtPath), before, "index unchanged after the refusal");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16k: subdirectory worktreePath refusal leaves the real worktree index untouched", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "staged\n");
    execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
    const before = stagedPaths(wtPath);
    assertDeliveryError(
      () => packageDelivery(baseInput(join(wtPath, "src"), baseCommit)),
      "worktree_path_mismatch",
    );
    assert.deepEqual(stagedPaths(wtPath), before, "index unchanged after the refusal");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16l: HEAD drift (base_commit_mismatch) refusal leaves the index untouched", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Move HEAD past the base on the delivery branch, then stage a separate file.
    await writeFile(join(wtPath, "drift.txt"), "drift\n");
    execSync("git add drift.txt && git commit -m drift", { cwd: wtPath, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "a.js"), "staged after drift\n");
    execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
    const before = stagedPaths(wtPath);
    assertDeliveryError(
      () => packageDelivery(baseInput(wtPath, baseCommit)),
      "base_commit_mismatch",
    );
    assert.deepEqual(stagedPaths(wtPath), before, "index unchanged after the refusal");
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: 续修 2——被忽略的暂存新增 fail-closed（索引原样） =====

test("2A-16m: staged rename onto an ignored path refuses and names the destination (git mv b.txt ignored.txt)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, ".gitignore"), "ignored.txt\n");
    execSync("git add .gitignore && git commit -m ignore", { cwd: wtPath, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "b.txt"), "tracked content\n");
    execSync("git add src/b.txt && git commit -m add-b", { cwd: wtPath, stdio: "ignore" });
    const newBase = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
    // sol 的原形态：git mv 到会被忽略的路径，两条路径都在 allowedPaths 内。
    execSync("git mv src/b.txt src/ignored.txt", { cwd: wtPath, stdio: "ignore" });
    const before = stagedPaths(wtPath);
    assert.throws(
      () => packageDelivery(baseInput(wtPath, newBase, { allowedPaths: ["src"] })),
      (err) => {
        assert.equal(err.deliveryCode, "pre_staged_changes");
        assert.match(err.message, /src\/ignored\.txt/, "文案点名会被忽略的暂存新增");
        return true;
      },
    );
    assert.deepEqual(stagedPaths(wtPath), before, "index unchanged (refusal happens before the reset)");
    // 工作树里 ignored.txt 的字节没有被丢弃。
    assert.equal(readFileSync(join(wtPath, "src", "ignored.txt"), "utf8"), "tracked content\n");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16n: git add -f of an ignored file refuses with the same closed code", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, ".gitignore"), "ignored.txt\n");
    execSync("git add .gitignore && git commit -m ignore", { cwd: wtPath, stdio: "ignore" });
    const newBase = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
    await writeFile(join(wtPath, "src", "ignored.txt"), "forced in\n");
    execSync("git add -f src/ignored.txt", { cwd: wtPath, stdio: "ignore" });
    const before = stagedPaths(wtPath);
    assert.throws(
      () => packageDelivery(baseInput(wtPath, newBase, { allowedPaths: ["src"] })),
      (err) => err.deliveryCode === "pre_staged_changes" && err.message.includes("src/ignored.txt"),
    );
    assert.deepEqual(stagedPaths(wtPath), before, "index untouched");
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: 复核后 Lead 收口——`git add -N` 条目与悬空符号链接 =====

// `git diff --cached` hides intent-to-add entries; the whole index listing does not.
const indexEntries = (wt) => execSync("git ls-files -s", { cwd: wt, encoding: "utf8" });

test("2A-16r: an intent-to-add entry alone is reset and the file ships with its worktree bytes", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "new.js"), "new file\n");
    execSync("git add -N src/new.js", { cwd: wtPath, stdio: "ignore" });
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.changedFiles, ["src/new.js"]);
    assert.deepEqual(ref.stagedResetPaths, ["src/new.js"], "the -N entry is a reset fact");
    const shipped = execSync(`git show ${ref.deliveryCommit}:src/new.js`, { cwd: repo, encoding: "utf8" });
    assert.equal(shipped, "new file\n");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16s: an intent-to-add entry whose file was deleted is reset, not a commit_integrity failure", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "gone.js"), "short-lived\n");
    execSync("git add -N src/gone.js", { cwd: wtPath, stdio: "ignore" });
    rmSync(join(wtPath, "src", "gone.js"));
    await writeFile(join(wtPath, "src", "a.js"), "real change\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.changedFiles, ["src/a.js"]);
    assert.deepEqual(ref.stagedResetPaths, ["src/gone.js"]);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16t: an intent-to-add entry on an ignored path refuses and leaves the index as found", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "late.txt"), "kept\n");
    execSync("git add -N src/late.txt", { cwd: wtPath, stdio: "ignore" });
    // The ignore rule arrives in the worktree only after the -N entry.
    await writeFile(join(wtPath, ".gitignore"), "late.txt\n");
    const before = indexEntries(wtPath);
    assert.throws(
      () => packageDelivery(baseInput(wtPath, baseCommit, { allowedPaths: ["src", ".gitignore"] })),
      (err) => err.deliveryCode === "pre_staged_changes" && err.message.includes("src/late.txt"),
    );
    assert.equal(indexEntries(wtPath), before, "index untouched");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-16u: a force-added dangling symlink on an ignored path refuses (lstat, not existsSync)", async (t) => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, ".gitignore"), "ignored/\n");
    execSync("git add .gitignore && git commit -m ignore", { cwd: wtPath, stdio: "ignore" });
    const newBase = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
    mkdirSync(join(wtPath, "src", "ignored"), { recursive: true });
    try {
      symlinkSync("missing-target.txt", join(wtPath, "src", "ignored", "dangling.txt"));
    } catch {
      t.skip("symlink creation not permitted on this machine");
      return;
    }
    execSync("git add -f src/ignored/dangling.txt", { cwd: wtPath, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "a.js"), "real change\n");
    const before = indexEntries(wtPath);
    assert.throws(
      () => packageDelivery(baseInput(wtPath, newBase, { allowedPaths: ["src"] })),
      (err) => err.deliveryCode === "pre_staged_changes" && err.message.includes("src/ignored/dangling.txt"),
    );
    assert.equal(indexEntries(wtPath), before, "index untouched");
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: 续修 4——重置事实随失败带出 =====

test("2A-16o: post-reset packaging failure carries the bounded reset fact on the error", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "staged\n");
    await writeFile(join(wtPath, "README.md"), "out of scope\n");
    execSync("git add src/a.js README.md", { cwd: wtPath, stdio: "ignore" });
    let caught = null;
    try {
      packageDelivery(baseInput(wtPath, baseCommit));
    } catch (err) { caught = err; }
    assert.ok(caught, "packaging failed");
    assert.equal(caught.deliveryCode, "disallowed_path");
    assert.deepEqual(caught.stagedResetPaths, ["README.md", "src/a.js"], "reset fact on the failure");
    assert.equal(caught.stagedResetTruncated, undefined, "no truncation flag under the cap");
    // 不可枚举：绝不经 JSON 序列化外漏（RunManager 显式读取）。
    assert.ok(!Object.keys(caught).includes("stagedResetPaths"), "non-enumerable");
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: 续修 3——改动读取与真实索引无关（base 树临时索引） =====

test("2A-16p: index-only deletion (git rm --cached) never enters the change reads or the delivery", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // .gitignore 在基线被跟踪；工作树一字节未动；只从索引删除它。
    execSync("git rm --cached .gitignore", { cwd: wtPath, stdio: "ignore" });
    await writeFile(join(wtPath, "src", "a.js"), "real change\n");
    // 清点（候选清单同款读取）不含仅索引删除的路径。
    assert.deepEqual(listWorktreeChangedPaths(wtPath, baseCommit), ["src/a.js"]);
    const inspected = inspectDelivery(baseInput(wtPath, baseCommit, { allowedPaths: ["src", ".gitignore"] }));
    assert.deepEqual(inspected.changedFiles, ["src/a.js"], "rm --cached path absent despite being allowed");
    const ref = packageDelivery(baseInput(wtPath, baseCommit, { allowedPaths: ["src", ".gitignore"] }));
    assert.deepEqual(ref.changedFiles, ["src/a.js"]);
    const names = execSync(`git show ${ref.deliveryCommit} --name-only --format=`, {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(names, "src/a.js", "the commit carries only the real change");
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: 续修 6——仅 undefined 取默认 mode =====

test("2A-16q: delivery.mode null is invalid_mode, not the default", () => {
  assert.throws(
    () => prepareDeliveryRequest({
      mode: null,
      allowedPaths: ["src"],
      verificationCommands: ["npm test"],
    }),
    (err) => err.deliveryCode === "invalid_mode" && /null/.test(err.message),
  );
});

// ===== 2A Tests: allowedPaths validation =====

test("2A-16h: delivery.mode is optional — omitted defaults to git_commit_v1; an explicit other value still refuses", () => {
  const out = prepareDeliveryRequest({
    allowedPaths: ["src"],
    verificationCommands: ["npm test"],
  });
  assert.equal(out.mode, "git_commit_v1", "omitted mode defaults to the only supported mode");
  assert.throws(
    () => prepareDeliveryRequest({
      mode: "commit",
      allowedPaths: ["src"],
      verificationCommands: ["npm test"],
    }),
    (err) => err.deliveryCode === "invalid_mode" && /git_commit_v1/.test(err.message),
    "explicit wrong mode keeps the closed invalid_mode refusal naming the legal value",
  );
});

test("2A-17a: invalid allowedPath — path traversal fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["../evil"] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-17b: invalid allowedPath — absolute Windows path fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["C:/evil"] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-17c: invalid allowedPath — rooted slash fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["/evil"] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-17d: invalid allowedPath — empty string fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: [""] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-17e: invalid allowedPath — dot fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["."] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-17f: invalid allowedPath — NUL byte fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["foo\0bar"] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-17g: empty allowedPaths array fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: [] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2A-18: path-segment boundary — src accepts src/a.js but rejects src2/a.js", async () => {
  const { repo, baseCommit } = await makeRepo();
  // Positive: src/a.js under allowed "src"
  const wt1 = makeWorktree(repo, RUN_ID);
  try {
    await writeFile(join(wt1, "src", "a.js"), "modified\n");
    const ref = inspectDelivery(baseInput(wt1, baseCommit));
    assert.deepEqual(ref.changedFiles, ["src/a.js"]);
  } finally {
    await cleanupRepo(repo);
  }

  // Negative: src2/a.js not under allowed "src"
  const { repo: repo2, baseCommit: base2 } = await makeRepo();
  const wt2 = makeWorktree(repo2, RUN_ID);
  try {
    await mkdir(join(wt2, "src2"), { recursive: true });
    await writeFile(join(wt2, "src2", "a.js"), "sneaky\n");
    await writeFile(join(wt2, "src", "a.js"), "legit\n");
    assertDeliveryError(
      () => inspectDelivery(baseInput(wt2, base2)),
      "disallowed_path",
    );
  } finally {
    await cleanupRepo(repo2);
  }
});

// ===== 2A Tests: Special cases =====

test("2A-19: allowed path and changed filename containing spaces work", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "my file.js"), "spaced\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.changedFiles.includes("src/my file.js"));
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-20: missing verification commands and missing reason fail closed", () => {
  const input = syntheticInput();
  delete input.verificationCommands;
  assertDeliveryError(() => inspectDelivery(input), "invalid_verification");
});

test("2A-20b: verification unavailable reason is accepted", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = inspectDelivery(
      baseInput(wtPath, baseCommit, {
        verificationCommands: undefined,
        verificationUnavailableReason: "no test suite",
      }),
    );
    assert.deepEqual(ref.verification.commands, []);
    assert.equal(ref.verification.unavailableReason, "no test suite");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-21: inspection is read-only — HEAD, branch, index, working tree unchanged", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    // Capture state before
    const headBefore = execSync("git rev-parse HEAD", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const branchBefore = execSync("git symbolic-ref --short HEAD", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const stagedBefore = execSync("git diff --name-only --cached", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();

    inspectDelivery(baseInput(wtPath, baseCommit));

    // Capture state after
    const headAfter = execSync("git rev-parse HEAD", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const branchAfter = execSync("git symbolic-ref --short HEAD", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    const stagedAfter = execSync("git diff --name-only --cached", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();

    assert.equal(headAfter, headBefore, "HEAD must not change");
    assert.equal(branchAfter, branchBefore, "branch must not change");
    assert.equal(stagedAfter, stagedBefore, "index must not change");

    // Working tree content intact
    const content = await readFile(join(wtPath, "src", "a.js"), "utf8");
    assert.equal(content, "modified\n");

    // Source checkout HEAD unchanged
    const mainHead = execSync("git rev-parse HEAD", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(mainHead, baseCommit, "source checkout must not move");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2A-22: DeliveryRef has exact v1 defaults and canonical full hashes", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));

    // Canonical full hash: 40 hex chars
    assert.match(ref.baseCommit, /^[0-9a-f]{40}$/);
    assert.equal(ref.baseCommit, baseCommit);
    assert.equal(ref.deliveryCommit, null);
    assert.equal(ref.schemaVersion, 1);
    assert.equal(ref.kind, "git_commit");
    assert.equal(ref.branch, BRANCH);
    assert.deepEqual(ref.verification, {
      status: "pending",
      commands: ["npm test"],
    });
    assert.deepEqual(ref.acceptance, {
      status: "pending",
      reviewerType: "lead_agent",
    });
    assert.deepEqual(ref.integration, {
      status: "pending",
      targetCommit: null,
    });
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2A Tests: Invalid runId =====

test("2A-23: invalid runId with slash fails closed", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ runId: "run_evil/../path" }),
      ),
    "invalid_run_id",
  );
});

// ===== 2B Tests: packageDelivery =====

// Helper: get full HEAD hash of a worktree
function getHead(cwd) {
  return execSync("git rev-parse HEAD", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// Helper: get repo-local user.name/user.email
function getRepoIdentity(cwd) {
  const name = execSync("git config user.name", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
  const email = execSync("git config user.email", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
  return { name, email };
}

// Helper: list files in a commit (sorted)
function commitFiles(cwd, commit) {
  const out = execSync(`git diff-tree --no-commit-id --name-only -r -z ${commit}`, {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  });
  return out.split("\0").filter((s) => s.length > 0).sort();
}

// Helper: get commit author + committer as "Name <email>"
function commitIdentity(cwd, commit) {
  const authorName = execSync(
    `git show -s --format=%an ${commit}`,
    { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
  ).trim();
  const authorEmail = execSync(
    `git show -s --format=%ae ${commit}`,
    { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
  ).trim();
  const committerName = execSync(
    `git show -s --format=%cn ${commit}`,
    { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
  ).trim();
  const committerEmail = execSync(
    `git show -s --format=%ce ${commit}`,
    { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
  ).trim();
  return {
    author: `${authorName} <${authorEmail}>`,
    committer: `${committerName} <${committerEmail}>`,
  };
}

// Helper: rev-count between two commits
function revCount(cwd, from, to) {
  return Number(
    execSync(`git rev-list --count ${from}..${to}`, {
      cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim(),
  );
}

// Helper: get parent of a commit (use ~1, not ^ — caret is cmd.exe escape char)
function parentHash(cwd, commit) {
  return execSync(`git rev-parse ${commit}~1`, {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// Helper: get commit message (subject only)
function commitMessage(cwd, commit) {
  return execSync(`git show -s --format=%s ${commit}`, {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// Helper: get current branch of HEAD
function currentBranch(cwd) {
  return execSync("git symbolic-ref --short HEAD", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

test("2B-01: packageDelivery creates one commit for allowed tracked + deleted + untracked files", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await rm(join(wtPath, "src", "b.js"));
    await writeFile(join(wtPath, "src", "c.js"), "new\n");

    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.deliveryCommit, "deliveryCommit must be set");
    assert.match(ref.deliveryCommit, /^[0-9a-f]{40}$/);

    // Exactly one commit in baseCommit..deliveryCommit
    assert.equal(revCount(wtPath, baseCommit, ref.deliveryCommit), 1);
    // Files match inspected changedFiles
    assert.deepEqual(
      commitFiles(wtPath, ref.deliveryCommit),
      ["src/a.js", "src/b.js", "src/c.js"],
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-02: commit message is exactly 'wao-delivery: <runId>'", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.equal(commitMessage(wtPath, ref.deliveryCommit), `wao-delivery: ${RUN_ID}`);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-03: parent is exactly base commit and rev-count is exactly one", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.equal(parentHash(wtPath, ref.deliveryCommit), baseCommit);
    assert.equal(revCount(wtPath, baseCommit, ref.deliveryCommit), 1);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-04: commit contains only sorted authorized changed files", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "m\n");
    await writeFile(join(wtPath, "src", "new.js"), "n\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(commitFiles(wtPath, ref.deliveryCommit), ["src/a.js", "src/new.js"]);
    assert.deepEqual(ref.changedFiles, ["src/a.js", "src/new.js"]);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-05: source checkout HEAD/branch/status remain unchanged", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    const sourceHeadBefore = getHead(repo);
    const sourceBranchBefore = currentBranch(repo);
    const sourceStatus = execSync("git status --porcelain", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();

    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    packageDelivery(baseInput(wtPath, baseCommit));

    assert.equal(getHead(repo), sourceHeadBefore, "source HEAD must not move");
    assert.equal(currentBranch(repo), sourceBranchBefore, "source branch must not change");
    const sourceStatusAfter = execSync("git status --porcelain", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(sourceStatusAfter, sourceStatus, "source status must not change");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-06: delivery worktree HEAD advances to delivery commit and is clean", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    assert.equal(getHead(wtPath), ref.deliveryCommit, "worktree HEAD must be delivery commit");
    assert.equal(currentBranch(wtPath), BRANCH, "worktree branch must remain wao/<runId>");
    const status = execSync("git status --porcelain", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(status, "", "worktree must be clean after packaging");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-07: returned DeliveryRef fills deliveryCommit and preserves pending lifecycle", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    assert.match(ref.deliveryCommit, /^[0-9a-f]{40}$/);
    assert.equal(ref.baseCommit, baseCommit);
    assert.equal(ref.branch, BRANCH);
    assert.deepEqual(ref.verification, { status: "pending", commands: ["npm test"] });
    assert.deepEqual(ref.acceptance, { status: "pending", reviewerType: "lead_agent" });
    assert.deepEqual(ref.integration, { status: "pending", targetCommit: null });
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-08: repository-local user.name and user.email are byte-for-byte unchanged", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    const before = getRepoIdentity(wtPath);
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    packageDelivery(baseInput(wtPath, baseCommit));
    const after = getRepoIdentity(wtPath);
    assert.equal(after.name, before.name);
    assert.equal(after.email, before.email);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-09: commit author/committer are the WAO process-scoped identity", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    const identity = commitIdentity(wtPath, ref.deliveryCommit);
    assert.equal(identity.author, "WAO Delivery <wao-delivery@local>");
    assert.equal(identity.committer, "WAO Delivery <wao-delivery@local>");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-10: spaces in paths are committed correctly without shell quoting tricks", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "my file.js"), "spaced content\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.changedFiles.includes("src/my file.js"));
    assert.deepEqual(commitFiles(wtPath, ref.deliveryCommit), ["src/my file.js"]);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-11: empty diff and disallowed paths fail before staging/commit", async () => {
  // Empty diff
  const { repo, baseCommit } = await makeRepo();
  const wt1 = makeWorktree(repo);
  try {
    assertDeliveryError(
      () => packageDelivery(baseInput(wt1, baseCommit)),
      "empty_diff",
    );
    // No commit created
    assert.equal(getHead(wt1), baseCommit);
  } finally {
    await cleanupRepo(repo);
  }

  // Disallowed path
  const { repo: repo2, baseCommit: base2 } = await makeRepo();
  const wt2 = makeWorktree(repo2);
  try {
    await writeFile(join(wt2, "README.md"), "# changed\n");
    assertDeliveryError(
      () => packageDelivery(baseInput(wt2, base2)),
      "disallowed_path",
    );
    assert.equal(getHead(wt2), base2);
  } finally {
    await cleanupRepo(repo2);
  }
});

test("2B-12: rejecting pre-commit hook does not affect packaging (hooks not executed)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    // Install a rejecting pre-commit hook in the main repo (shared by linked worktree)
    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "pre-commit");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'rejected by test hook' >&2\nexit 1\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    // Hook must NOT run — packaging succeeds
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.deliveryCommit, "packaging must succeed despite rejecting hook");
    assert.equal(getHead(wtPath), ref.deliveryCommit);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-13: after successful packaging with rejecting hook, worktree is clean and content is committed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "worker modified\n");
    await writeFile(join(wtPath, "src", "new.js"), "worker new\n");

    // Install rejecting hook — must not run
    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "pre-commit");
    await writeFile(hookPath, "#!/bin/sh\nexit 1\n");
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    // HEAD at delivery commit
    assert.equal(getHead(wtPath), ref.deliveryCommit);
    // Index clean
    const staged = execSync("git diff --name-only --cached", {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(staged, "", "index must be clean after packaging");

    // Committed content matches worker content (not modified by hook)
    const committedA = execSync(`git show ${ref.deliveryCommit}:src/a.js`, {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    assert.equal(committedA, "worker modified\n", "committed content must match worker content");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-14: repeated packaging with the same base fails closed rather than creating a second commit", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref1 = packageDelivery(baseInput(wtPath, baseCommit));

    // HEAD is now at delivery commit, not base — second package should fail
    assertDeliveryError(
      () => packageDelivery(baseInput(wtPath, baseCommit)),
      "base_commit_mismatch",
    );
    // Still only one commit
    assert.equal(revCount(wtPath, baseCommit, ref1.deliveryCommit), 1);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2B-15: packaging never pushes and creates no remote refs", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Add a remote (bare) to verify no push happens
    const bareDir = await mkdtemp(join(tmpdir(), "wao-bare-"));
    execSync(`git init --bare "${bareDir}"`, { stdio: "ignore" });
    execSync(`git remote add origin "${bareDir}"`, { cwd: repo, stdio: "ignore" });

    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    packageDelivery(baseInput(wtPath, baseCommit));

    // Remote should have no refs
    const remoteBranches = execSync("git branch -r", {
      cwd: repo, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(remoteBranches, "", "no remote refs should exist");

    // Clean up bare repo
    await rm(bareDir, { recursive: true, force: true });
  } finally {
    await cleanupRepo(repo);
  }
});

// Helper: get porcelain status (tracked + untracked non-ignored), NUL-delimited
function porcelainStatus(cwd) {
  return execSync("git status --porcelain -z", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// Helper: get porcelain v1 with untracked-files=all, NUL-delimited
function porcelainAll(cwd) {
  return execSync("git status --porcelain=v1 -z --untracked-files=all", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// Helper: check if a commit hash is reachable from a branch
function isReachable(cwd, commit, fromRef) {
  try {
    execSync(`git merge-base --is-ancestor ${commit} ${fromRef}`, {
      cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

// Helper: list all commits reachable from a ref (one per line)
function reachableCommits(cwd, fromRef) {
  return execSync(`git rev-list ${fromRef}`, {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim().split(/\s+/).filter(Boolean);
}

// Helper: get cached (staged) diff file list
function cachedDiff(cwd) {
  return execSync("git diff --name-only --cached", {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// ===== 2C Tests: Hook non-execution (plumbing path) =====

test("2C-01: pre-commit hook that stages disallowed file must NOT execute", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    // Install a malicious pre-commit hook: creates + stages evil.txt, then exits 0
    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "pre-commit");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'evil' > evil.txt\ngit add evil.txt\nexit 0\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    // Hook must NOT run — packaging succeeds with only authorized files
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.deliveryCommit, "packaging must succeed — hook must not execute");
    assert.deepEqual(ref.changedFiles, ["src/a.js"], "only authorized files in delivery");

    // evil.txt must not exist (hook never ran)
    assert.ok(!existsSync(join(wtPath, "evil.txt")), "hook-generated file must not exist");

    // HEAD at delivery commit
    assert.equal(getHead(wtPath), ref.deliveryCommit);
    // Worktree clean (no evil.txt, no tracked changes)
    assert.equal(porcelainStatus(wtPath), "", "worktree must be clean");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2C-02: pre-commit hook that creates unstaged disallowed file must NOT execute", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    // Hook creates evil.txt but does NOT stage it, exits 0
    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "pre-commit");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'evil' > evil.txt\nexit 0\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    // Hook must NOT run — packaging succeeds, worktree clean
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.deliveryCommit, "packaging must succeed — hook must not execute");

    // evil.txt must not exist (hook never ran)
    assert.ok(!existsSync(join(wtPath, "evil.txt")), "hook-generated file must not exist");

    assert.equal(getHead(wtPath), ref.deliveryCommit);
    assert.equal(porcelainStatus(wtPath), "", "worktree must be clean");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2C-03: normal success path — worktree must be clean (tracked + untracked non-ignored) after packaging", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await writeFile(join(wtPath, "src", "new.js"), "new\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    // HEAD at delivery commit
    assert.equal(getHead(wtPath), ref.deliveryCommit);

    // porcelain status must be empty (tracked + untracked non-ignored)
    assert.equal(porcelainStatus(wtPath), "", "worktree must be clean after success");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2C-04: ignored files do not affect success — porcelain non-ignored is clean", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    // Create an ignored file (*.env pattern in .gitignore)
    await writeFile(join(wtPath, "src", "secret.env"), "KEY=123\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    assert.equal(getHead(wtPath), ref.deliveryCommit);
    // Non-ignored porcelain must be clean
    assert.equal(porcelainStatus(wtPath), "", "ignored files must not block success");
    // porcelain with --untracked-files=all shows ignored? No — porcelain doesn't show ignored.
    // But the ignored file should not appear in changedFiles
    assert.ok(!ref.changedFiles.includes("src/secret.env"));
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2C Tests: Input boundary hardening =====

test("2C-05: baseCommit starting with '--' must not be interpreted as a git option", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ baseCommit: "--evil" }),
      ),
    "invalid_base_commit",
  );
});

test("2C-06: verificationCommands with only whitespace must be rejected", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ verificationCommands: ["   "] }),
      ),
    "invalid_verification",
  );
});

test("2C-07: verificationUnavailableReason with only whitespace must be rejected", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({
          verificationCommands: undefined,
          verificationUnavailableReason: "   ",
        }),
      ),
    "invalid_verification",
  );
});

test("2C-08: allowedPaths with empty segment must be rejected", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["src//a.js"] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2C-09: allowedPaths with trailing slash is accepted and normalized (TD-137④)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    // TD-137④：尾斜杠条目归一化放行（段边界前缀语义），不再拒绝；归一化形状
    // 与仍非法形状（"src//"、"/"、"./" 等）的钉死在 test/isolation-infra/cli-runs.test.js。
    const ref = inspectDelivery(
      baseInput(wtPath, baseCommit, { allowedPaths: ["src/"] }),
    );
    assert.deepEqual(ref.changedFiles, ["src/a.js"], "目录契约下 src/a.js 如实在册");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2C-10: allowedPaths with leading slash (rooted) must be rejected", () => {
  assertDeliveryError(
    () =>
      inspectDelivery(
        syntheticInput({ allowedPaths: ["/src"] }),
      ),
    "invalid_allowed_paths",
  );
});

test("2C-11: legal paths with normal spaces still work after hardening", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "my file.js"), "spaced\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.changedFiles.includes("src/my file.js"));
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== 2D Tests: Plumbing path — commit-tree + write-tree + update-ref =====

// Helper: get tree hash of a commit (use execFileSync to avoid cmd.exe ^ escaping)
function treeHash(cwd, commit) {
  return execFileSync("git", ["rev-parse", `${commit}^{tree}`], {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  }).trim();
}

// Helper: get full commit message (subject + body, raw)
function fullCommitMessage(cwd, commit) {
  return execSync(`git show -s --format=%B ${commit}`, {
    cwd, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
  });
}

test("2D-01: pre-commit hook that rewrites authorized file content must NOT execute", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Worker intends to change a.js to "worker intended\n"
    await writeFile(join(wtPath, "src", "a.js"), "worker intended\n");

    // Malicious hook rewrites a.js content, stages it, exits 0
    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "pre-commit");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'HOOK REWROTE' > src/a.js\ngit add src/a.js\nexit 0\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    // Committed content must be worker's intended content, not hook's rewrite
    const committedContent = execSync(
      `git show ${ref.deliveryCommit}:src/a.js`,
      { cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
    );
    assert.equal(committedContent, "worker intended\n",
      "committed content must equal worker staged content, not hook rewrite");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-02: prepare-commit-msg hook that rewrites message must NOT execute", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "prepare-commit-msg");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'HOOK HIJACKED MESSAGE' > \"$1\"\nexit 0\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    const msg = fullCommitMessage(wtPath, ref.deliveryCommit).trim();
    assert.equal(msg, `wao-delivery: ${RUN_ID}`,
      "commit message must be exactly wao-delivery: <runId>, not hook-rewritten");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-03: commit-msg hook that rewrites message must NOT execute", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "commit-msg");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'HOOK HIJACKED' > \"$1\"\nexit 0\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    const msg = fullCommitMessage(wtPath, ref.deliveryCommit).trim();
    assert.equal(msg, `wao-delivery: ${RUN_ID}`,
      "commit message must be exactly wao-delivery: <runId>, not hook-rewritten");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-04: post-commit hook that creates marker file must NOT execute", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");

    const hookDir = join(repo, ".git", "hooks");
    await mkdir(hookDir, { recursive: true });
    const hookPath = join(hookDir, "post-commit");
    await writeFile(
      hookPath,
      "#!/bin/sh\necho 'post-commit ran' > hook-marker.txt\nexit 0\n",
    );
    try { execSync(`chmod +x "${hookPath}"`, { stdio: "ignore" }); } catch { /* best effort */ }

    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.deliveryCommit);

    // Marker file must not exist (hook never ran)
    assert.ok(!existsSync(join(wtPath, "hook-marker.txt")),
      "post-commit hook must not execute — no marker file");

    // Worktree must be clean
    assert.equal(porcelainStatus(wtPath), "", "worktree must be clean");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-05: expected staged tree === committed tree (write-tree parity)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await writeFile(join(wtPath, "src", "new.js"), "new\n");

    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    // The committed tree must match the staged index tree at packaging time
    const committedTree = treeHash(wtPath, ref.deliveryCommit);
    assert.match(committedTree, /^[0-9a-f]{40}$/);

    // Reconstruct what the tree should be: base tree + worker changes
    // The delivery commit's tree must be a valid tree object
    // (we can't easily recompute write-tree after HEAD moved, but we can
    // verify the tree contains exactly the expected files)
    const treeFiles = execSync(
      `git ls-tree -r --name-only -z ${ref.deliveryCommit}`,
      { cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] },
    ).split("\0").filter(Boolean).sort();
    // Must contain src/a.js and src/b.js (original) and src/new.js
    assert.ok(treeFiles.includes("src/a.js"));
    assert.ok(treeFiles.includes("src/b.js"));
    assert.ok(treeFiles.includes("src/new.js"));
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-06: update-ref expected-old CAS protection — branch must not move if base changed", async () => {
  // This test verifies that update-ref uses expected-old-value.
  // We simulate a concurrent change to the branch ref by manually moving it
  // between inspect and package. Since packageDelivery re-inspects internally,
  // a truly concurrent move is hard to test deterministically.
  // Instead: verify that after a successful package, the branch ref == deliveryCommit,
  // and a second package attempt with the old base fails (base_commit_mismatch).
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "first\n");
    const ref1 = packageDelivery(baseInput(wtPath, baseCommit));

    // Branch ref must be at deliveryCommit
    const branchRef = execSync(`git rev-parse refs/heads/${BRANCH}`, {
      cwd: wtPath, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"],
    }).trim();
    assert.equal(branchRef, ref1.deliveryCommit, "branch ref must be at delivery commit");

    // Second package with original base must fail (HEAD has moved)
    assertDeliveryError(
      () => packageDelivery(baseInput(wtPath, baseCommit)),
      "base_commit_mismatch",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-07: commit message and identity are exact in plumbing path", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    // Message exact (no trailing newline beyond what git adds)
    const msg = fullCommitMessage(wtPath, ref.deliveryCommit).trim();
    assert.equal(msg, `wao-delivery: ${RUN_ID}`);

    // Author/committer identity
    const identity = commitIdentity(wtPath, ref.deliveryCommit);
    assert.equal(identity.author, "WAO Delivery <wao-delivery@local>");
    assert.equal(identity.committer, "WAO Delivery <wao-delivery@local>");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-08: spaces in paths work via plumbing path", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "my file.js"), "spaced content\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(ref.changedFiles.includes("src/my file.js"));
    assert.deepEqual(commitFiles(wtPath, ref.deliveryCommit), ["src/my file.js"]);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-09: deleted + untracked files work via plumbing path", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await rm(join(wtPath, "src", "b.js"));
    await writeFile(join(wtPath, "src", "c.js"), "new\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(commitFiles(wtPath, ref.deliveryCommit), ["src/a.js", "src/b.js", "src/c.js"]);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-10: ignored files do not affect plumbing path success", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    await writeFile(join(wtPath, "src", "secret.env"), "KEY=123\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit));
    assert.ok(!ref.changedFiles.includes("src/secret.env"));
    assert.equal(porcelainStatus(wtPath), "", "worktree clean (ignored file not counted)");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-11: source checkout remains unchanged after plumbing packaging", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    const sourceHeadBefore = getHead(repo);
    const sourceBranchBefore = currentBranch(repo);

    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    packageDelivery(baseInput(wtPath, baseCommit));

    assert.equal(getHead(repo), sourceHeadBefore, "source HEAD must not move");
    assert.equal(currentBranch(repo), sourceBranchBefore, "source branch must not change");
  } finally {
    await cleanupRepo(repo);
  }
});

test("2D-12: repo-local git identity remains unchanged after plumbing packaging", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    const before = getRepoIdentity(wtPath);
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    packageDelivery(baseInput(wtPath, baseCommit));
    const after = getRepoIdentity(wtPath);
    assert.equal(after.name, before.name);
    assert.equal(after.email, before.email);
  } finally {
    await cleanupRepo(repo);
  }
});

// Helper for reading file content in sync test
import { readFile } from "node:fs/promises";

// ===== M12-6 (FR-04): absolute-path verification command preflight =====
//
// Statically identifiable absolute path literals (Windows drive, UNC, POSIX) in
// verification commands must be rejected with deliveryCode
// "invalid_verification_path". The detector is a conservative command-literal
// scan — NOT a shell interpreter — so URLs, relative paths, and flags are not
// flagged (no false positives). Quote-aware: a quoted region with spaces is one
// literal.

test("M12-6-FR04-01: detectAbsolutePathLiteral flags Windows drive / UNC / POSIX literals", () => {
  // Windows drive absolute (backslash + forward-slash separators).
  assert.ok(detectAbsolutePathLiteral("C:\\Users\\me\\app\\test.exe"));
  assert.ok(detectAbsolutePathLiteral("D:/projects/app test.exe"));
  // Lowercase drive letter.
  assert.ok(detectAbsolutePathLiteral("c:\\windows\\system32\\cmd.exe"));
  // UNC paths (backslash + forward-slash forms).
  assert.ok(detectAbsolutePathLiteral("\\\\server\\share\\app\\test.exe"));
  assert.ok(detectAbsolutePathLiteral("//server/share/app/test.exe"));
  // POSIX absolute.
  assert.ok(detectAbsolutePathLiteral("/usr/local/bin/app"));
  assert.ok(detectAbsolutePathLiteral("/etc/passwd"));
});

test("M12-6-FR04-02: detectAbsolutePathLiteral is quote-aware (spaces inside quotes)", () => {
  // Quoted region with spaces is one literal — the path is detected.
  assert.ok(detectAbsolutePathLiteral('"C:\\Program Files\\app\\test.exe" --flag'));
  assert.ok(detectAbsolutePathLiteral('tester "D:/Program Files/app" --report'));
  // Single quotes too.
  assert.ok(detectAbsolutePathLiteral("'/etc/some path/app'"));
  // The returned span is the verbatim offending literal (diagnostics only).
  const span = detectAbsolutePathLiteral('run "C:\\Users\\me\\app.exe"');
  assert.equal(span, '"C:\\Users\\me\\app.exe"');
});

test("M12-6-FR04-03: detectAbsolutePathLiteral does NOT flag URLs, relative paths, or flags", () => {
  // URLs — scheme prefix precedes any "//", and "https:" has more than one
  // letter before ":" so it is not a drive. No false positives.
  assert.equal(detectAbsolutePathLiteral("curl https://example.com/health"), null);
  assert.equal(detectAbsolutePathLiteral("open file:///relative/to/here"), null);
  assert.equal(detectAbsolutePathLiteral("git clone http://host/repo.git"), null);
  // Relative paths + flags + bare commands.
  assert.equal(detectAbsolutePathLiteral("npm test"), null);
  assert.equal(detectAbsolutePathLiteral("npm run build -- --coverage"), null);
  assert.equal(detectAbsolutePathLiteral("./scripts/check.sh"), null);
  assert.equal(detectAbsolutePathLiteral("node src/index.js"), null);
  assert.equal(detectAbsolutePathLiteral("--help"), null);
  // A bare "C:" without a following separator is NOT a drive (avoids matching
  // a token like a single-letter flag).
  assert.equal(detectAbsolutePathLiteral("echo C:backup"), null);
});

test("M12-6-FR04-04: detectAbsolutePathLiteral handles edge inputs safely", () => {
  assert.equal(detectAbsolutePathLiteral(""), null);
  assert.equal(detectAbsolutePathLiteral("   "), null);
  assert.equal(detectAbsolutePathLiteral(null), null);
  assert.equal(detectAbsolutePathLiteral(undefined), null);
  assert.equal(detectAbsolutePathLiteral(123), null);
  // Only a quote, no content, no closer.
  assert.equal(detectAbsolutePathLiteral('"'), null);
});

test("M12-6-FR04-05: prepareDeliveryRequest rejects absolute path with invalid_verification_path", () => {
  // Windows drive literal in a verification command.
  assert.throws(
    () => prepareDeliveryRequest({
      mode: "git_commit_v1",
      allowedPaths: ["src"],
      verificationCommands: ['"C:\\Program Files\\app\\test.exe"'],
    }),
    (err) => err.name === "DeliveryError" && err.deliveryCode === "invalid_verification_path",
  );
  // UNC literal.
  assert.throws(
    () => prepareDeliveryRequest({
      mode: "git_commit_v1",
      allowedPaths: ["src"],
      verificationCommands: ["\\\\server\\share\\app\\test.exe"],
    }),
    (err) => err.deliveryCode === "invalid_verification_path",
  );
  // POSIX literal mixed with a portable command.
  assert.throws(
    () => prepareDeliveryRequest({
      mode: "git_commit_v1",
      allowedPaths: ["src"],
      verificationCommands: ["npm test", "/usr/local/bin/special-tool"],
    }),
    (err) => err.deliveryCode === "invalid_verification_path",
  );
});

test("M12-6-FR04-06: prepareDeliveryRequest accepts portable verification commands", () => {
  // URL-containing command and relative commands must pass (no false positive).
  const out = prepareDeliveryRequest({
    mode: "git_commit_v1",
    allowedPaths: ["src"],
    verificationCommands: ["npm test", "curl https://example.com/health", "./scripts/check.sh"],
  });
  assert.deepEqual(out.verification.commands, [
    "npm test",
    "curl https://example.com/health",
    "./scripts/check.sh",
  ]);
});

test("M12-6-FR04-07: prepareDeliveryRequest never echoes the offending path in the message", () => {
  const SECRET_PATH = "Z:\\secret\\leak\\path\\m12-6-fr04-07";
  try {
    prepareDeliveryRequest({
      mode: "git_commit_v1",
      allowedPaths: ["src"],
      verificationCommands: [`"${SECRET_PATH}"`],
    });
    assert.fail("should have thrown");
  } catch (err) {
    assert.equal(err.deliveryCode, "invalid_verification_path");
    assert.ok(!err.message.includes(SECRET_PATH), "offending literal must not be in the message");
    assert.ok(!err.message.includes("Z:"), "drive must not be in the message");
  }
});

// ===== M12-6 (FR-04) corner cases: prefixed absolute-path literals =====
//
// The conservative lexical detector originally only inspected the LEADING
// characters of each whitespace/quote-delimited token. That misses absolute
// paths introduced by a small safe delimiter set (assignment "=", redirection
// ">" "<", command separators ";" "|") — e.g. `--require=C:\outside\x.js` or
// `>C:\outside\out.txt`. The detector is extended to recognize an absolute path
// literal appearing immediately after one of those delimiters, WITHOUT becoming
// a shell parser. URL-like tokens (containing "://") are never split, so a URL
// query string like `?file=/etc/passwd` cannot create a false positive.

test("M12-6-FR04-08: detectAbsolutePathLiteral flags absolute paths after assignment/redirection/separators", () => {
  // Assignment (--flag=VALUE, KEY=VALUE).
  assert.ok(detectAbsolutePathLiteral("node --require=C:\\outside\\x.js"));
  assert.ok(detectAbsolutePathLiteral("tester --reporter=/custom/reporter"));
  assert.ok(detectAbsolutePathLiteral("PATH=C:\\tools\\bin run x"));
  // Redirection (>, <, 2>).
  assert.ok(detectAbsolutePathLiteral("run x >C:\\outside\\out.txt"));
  assert.ok(detectAbsolutePathLiteral("run x <C:\\outside\\in.txt"));
  assert.ok(detectAbsolutePathLiteral("run x 2>C:\\outside\\err.txt"));
  // Command separators (;, |).
  assert.ok(detectAbsolutePathLiteral("step1;C:\\evil\\step2.exe"));
  assert.ok(detectAbsolutePathLiteral("gen|C:\\pipe\\tool.exe"));
  // UNC after assignment.
  assert.ok(detectAbsolutePathLiteral("--cert=\\\\server\\share\\ca.pem"));
});

test("M12-6-FR04-09: detectAbsolutePathLiteral does NOT flag relative/URL/flag values after delimiters", () => {
  // Relative path value after "=".
  assert.equal(detectAbsolutePathLiteral("node --require=./config/x.js"), null);
  assert.equal(detectAbsolutePathLiteral("node --require=config/x.js"), null);
  // URL value after "=" (scheme precedes "//"; the "=" inside a query string
  // must NOT turn the value into a flagged path).
  assert.equal(detectAbsolutePathLiteral("fetch --url=https://example.com/health"), null);
  assert.equal(detectAbsolutePathLiteral("curl https://example.com/api?file=/etc/passwd"), null);
  // Ordinary flag values (word, number).
  assert.equal(detectAbsolutePathLiteral("run --reporter=dot"), null);
  assert.equal(detectAbsolutePathLiteral("run --retries=3"), null);
  // Redirect to a relative file / stream descriptor.
  assert.equal(detectAbsolutePathLiteral("run x >out.txt"), null);
  assert.equal(detectAbsolutePathLiteral("run x 2>&1"), null);
  // Bare colon text / separator text is not a drive.
  assert.equal(detectAbsolutePathLiteral("echo a;b"), null);
  assert.equal(detectAbsolutePathLiteral("note=x:y"), null);
});

// ===== 2E Tests: Rename-detection path identity (M12 regression) =====
//
// Retained continuation worktrees frequently SPLIT delivery content: an old
// monolithic file is deleted and several highly similar files are added.
// inspectDelivery records the raw deleted old paths (tracked diff vs base)
// plus the raw untracked new paths (ls-files --others). But after staging,
// Git's rename detection (diff.renames defaults to true) pairs a deleted old
// file with a highly similar added new file and reports the pair as ONE
// rename — `git diff --name-only --cached` then lists only the destination,
// so the staged set no longer equals the inspected set and packaging fails
// with staging_mismatch even though every changed path is authorized.
//
// Delivery path identity MUST be raw repository path identity, independent of
// Git rename heuristics or configuration: a rename or split must still check
// BOTH the deleted source and the added destination against allowedPaths.
// This section pins that contract. diff.renames=true is forced repo-locally so
// the regression is deterministic even when the machine's global config
// disables rename detection; --no-renames on every delivery path-set read
// overrides it.

/** Monolithic test body used as a rename candidate (high similarity). */
const MONO_ALPHA = [
  "import { describe, it } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "describe('monolithic alpha suite', () => {",
  "  it('verifies the alpha core invariant', () => {",
  "    assert.equal(1 + 1, 2);",
  "  });",
  "});",
].join("\n") + "\n";

/** Second body with a distinct core so cross-pairing cannot outrank same-body pairing. */
const MONO_BETA = [
  "import { describe, it } from 'node:test';",
  "import assert from 'node:assert/strict';",
  "describe('monolithic beta suite', () => {",
  "  it('verifies the beta schema round-trip', () => {",
  "    const value = { id: 7, label: 'seven' };",
  "    assert.equal(value.id, 7);",
  "  });",
  "});",
].join("\n") + "\n";

/** Repo whose base contains two monolithic test files with rename detection forced on. */
async function makeRenameRepo() {
  const dir = await mkdtemp(join(tmpdir(), "wao-renam-"));
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "test@test"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "test"', { cwd: dir, stdio: "ignore" });
  // Force rename detection repo-locally: without --no-renames, git diff
  // collapses a delete + highly-similar add into a single rename pair.
  // Repo-local config makes the regression deterministic independent of the
  // machine's global diff.renames setting (which --no-renames overrides).
  execSync("git config diff.renames true", { cwd: dir, stdio: "ignore" });
  await mkdir(join(dir, "src"), { recursive: true });
  await writeFile(join(dir, "src", "mono_alpha.test.js"), MONO_ALPHA);
  await writeFile(join(dir, "src", "mono_beta.test.js"), MONO_BETA);
  await writeFile(join(dir, ".gitignore"), "node_modules/\n*.env\nsecret/\n");
  execSync("git add .", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m "init"', { cwd: dir, stdio: "ignore" });
  const baseCommit = execSync("git rev-parse HEAD", {
    cwd: dir,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "ignore"],
  }).trim();
  return { repo: dir, baseCommit };
}

test("2E-01: rename-detection collapse must not mask raw delete+add path identity", async () => {
  const { repo, baseCommit } = await makeRenameRepo();
  const wtPath = makeWorktree(repo);
  try {
    // Continuation-style split: delete two monolithic tests, add five highly
    // similar split files (untracked). Every path is under allowed "src".
    await rm(join(wtPath, "src", "mono_alpha.test.js"));
    await rm(join(wtPath, "src", "mono_beta.test.js"));
    await writeFile(join(wtPath, "src", "split_a1.test.js"), MONO_ALPHA + "// split a1\n");
    await writeFile(join(wtPath, "src", "split_a2.test.js"), MONO_ALPHA + "// split a2\n");
    await writeFile(join(wtPath, "src", "split_a3.test.js"), MONO_ALPHA + "// split a3\n");
    await writeFile(join(wtPath, "src", "split_b1.test.js"), MONO_BETA + "// split b1\n");
    await writeFile(join(wtPath, "src", "split_b2.test.js"), MONO_BETA + "// split b2\n");

    const expected = [
      "src/mono_alpha.test.js",
      "src/mono_beta.test.js",
      "src/split_a1.test.js",
      "src/split_a2.test.js",
      "src/split_a3.test.js",
      "src/split_b1.test.js",
      "src/split_b2.test.js",
    ];

    // Pre-fix regression: git diff --name-only --cached collapses the rename
    // pairs to destinations only -> staged set != inspected set -> staging_mismatch.
    // Post-fix: raw path identity -> packaging succeeds.
    const ref = packageDelivery(baseInput(wtPath, baseCommit));

    // changedFiles carries BOTH raw deleted sources and raw added destinations
    assert.deepEqual(ref.changedFiles, expected);
    // Committed file identity is the raw path set too (delete + add both present)
    assert.deepEqual(commitFiles(wtPath, ref.deliveryCommit), expected);
  } finally {
    await cleanupRepo(repo);
  }
});

test("2E-02: omitting rename destinations or sources from allowedPaths fails disallowed_path", async () => {
  // Destinations omitted: only the deleted source is allowed — the split
  // destination is outside allowedPaths and must fail closed.
  const { repo, baseCommit } = await makeRenameRepo();
  const wt1 = makeWorktree(repo, RUN_ID);
  try {
    await rm(join(wt1, "src", "mono_alpha.test.js"));
    await writeFile(join(wt1, "src", "split_a1.test.js"), MONO_ALPHA + "// split a1\n");
    assertDeliveryError(
      () =>
        packageDelivery(
          baseInput(wt1, baseCommit, {
            allowedPaths: ["src/mono_alpha.test.js"],
          }),
        ),
      "disallowed_path",
    );
    assert.equal(getHead(wt1), baseCommit, "no commit may be created for a disallowed path");
  } finally {
    await cleanupRepo(repo);
  }

  // Sources omitted: only the added destination is allowed — the deleted source
  // is outside allowedPaths and must fail closed (no containment relaxation).
  const { repo: repo2, baseCommit: base2 } = await makeRenameRepo();
  const wt2 = makeWorktree(repo2, RUN_ID);
  try {
    await rm(join(wt2, "src", "mono_alpha.test.js"));
    await writeFile(join(wt2, "src", "split_a1.test.js"), MONO_ALPHA + "// split a1\n");
    assertDeliveryError(
      () =>
        inspectDelivery(
          baseInput(wt2, base2, {
            allowedPaths: ["src/split_a1.test.js"],
          }),
        ),
      "disallowed_path",
    );
  } finally {
    await cleanupRepo(repo2);
  }
});

// ===== ID-B*: delivery identity check batching (single structured git query) =====
//
// The four WAO identity fields are read ONCE per check as part of one structured
// `git show -s` child process, compared through the waoIdentityMismatch SSOT.
// The historical form issued FOUR separate `git show -s --format=%an|%ae|%cn|%ce`
// child processes per check. 第 225 批（TD-138）：打包门的身份问询并入同一提交的
// 元数据合并读取（%an%x00%ae%x00%cn%x00%ce%x00%B，消息+身份一次 show）——
// verifyDelivery/recover 早已是这一形态，打包门随之收敛。断言与 argv 同步更新。
// The proof counts REAL child-process invocations through a narrowly-scoped
// delegating spy (node:child_process.execFileSync + syncBuiltinESMExports,
// restored in finally) — it is not a speed threshold.

/** Identity-query detector: legacy per-field formats + the NUL-batched forms. */
const IDENTITY_QUERY_FORMATS = new Set([
  "--format=%an", "--format=%ae", "--format=%cn", "--format=%ce",
  "--format=%an%x00%ae%x00%cn%x00%ce",
  "--format=%an%x00%ae%x00%cn%x00%ce%x00%B",
]);

test("ID-B1: packageDelivery identity check issues exactly ONE git query (merged message+identity show, HEAD ref)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const queries = [];
  let ref = null;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && args.some((a) => IDENTITY_QUERY_FORMATS.has(a))) {
        queries.push(args);
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    ref = packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
    assert.ok(ref.deliveryCommit, "packaging must succeed unchanged under the delegating spy");
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
  assert.equal(queries.length, 1,
    `identity check must issue exactly ONE git child query (observed ${queries.length})`);
  // 续修必改 1：门按不可变的候选提交读（HEAD 在校验中途可被切走），ref 随之从
  // "HEAD" 换成候选提交本身——ID-B* 原钉的"同 ref (HEAD)"由本断言更新。
  assert.deepEqual(
    queries[0],
    ["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", ref.deliveryCommit],
    "the single query must be the merged message+identity NUL form against the immutable candidate commit",
  );
});

// ===== TD-138 第 225 批：verifyPostCommitIntegrity 的合并只读元数据 =====
//
// 续修必改 1：第 1 步单独 `rev-parse HEAD` 先报"HEAD 不是候选提交"；此后所有提交
// 对象检查一律按不可变的 candidateCommit 读（父提交与 tree 合成一次
// `rev-parse <candidate>^ <candidate>^{tree}`，按位置严格解析）；全部检查通过、返回
// 之前再复核一次 HEAD（校验中途被切走的 HEAD 在此兜住）。提交说明与身份四字段并入
// 一次五段 NUL show、也按 candidateCommit 读。消息/身份之外的问题不动：rev-list
// --count（与"父提交就是 base"不等价）、diff-tree、status 照旧。本组钉：进程数与
// argv 形状（委托 spy 数真实子进程）、旧的单问零残留、畸形/非零退出仍走原失败路径
//（commit_integrity + 回滚）、校验顺序不变、中途切 HEAD 与根提交两个真实场景。

/** 打包门按候选提交的合并 rev-parse argv 形状（退出 0 的输出按位置解析）。 */
const isGateCandidateRevParse = (args) => Array.isArray(args) && args.length === 3
  && args[0] === "rev-parse"
  && typeof args[1] === "string" && /^[0-9a-f]{40,64}\^$/.test(args[1])
  && typeof args[2] === "string" && /^[0-9a-f]{40,64}\^\{tree\}$/.test(args[2]);

/** 打包门身份/说明环境（commit-tree 造姊妹/孤儿提交用，与 WAO 打包身份一致）。 */
function deliveryIdentityEnv() {
  return {
    ...process.env,
    GIT_AUTHOR_NAME: DELIVERY_IDENTITY.name, GIT_AUTHOR_EMAIL: DELIVERY_IDENTITY.email,
    GIT_COMMITTER_NAME: DELIVERY_IDENTITY.name, GIT_COMMITTER_EMAIL: DELIVERY_IDENTITY.email,
  };
}

test("TD-138-B1: packaging gate issues exactly ONE merged rev-parse and ONE merged metadata show; no legacy single-question reads remain", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const counts = { mergedRevParse: 0, legacyParent: 0, legacyTree: 0, legacyMsg: 0, legacyIdentity: 0 };
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args)) {
        if (isGateCandidateRevParse(args)) counts.mergedRevParse += 1;
        if (args.length === 2 && args[0] === "rev-parse" && args[1] === "HEAD^") counts.legacyParent += 1;
        if (args.length === 2 && args[0] === "rev-parse" && args[1] === "HEAD^{tree}") counts.legacyTree += 1;
        if (args.includes("--format=%B")) counts.legacyMsg += 1;
        if (args.includes("--format=%an%x00%ae%x00%cn%x00%ce")) counts.legacyIdentity += 1;
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    const ref = packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
    assert.ok(ref.deliveryCommit, "packaging must succeed unchanged under the delegating spy");
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
  assert.equal(counts.mergedRevParse, 1, "父提交/tree 恰好一次按候选提交的合并 rev-parse");
  assert.equal(counts.legacyParent, 0, "不得再单独问 rev-parse HEAD^");
  assert.equal(counts.legacyTree, 0, "不得再单独问 rev-parse HEAD^{tree}");
  assert.equal(counts.legacyMsg, 0, "不得再单独问 show -s --format=%B");
  assert.equal(counts.legacyIdentity, 0, "不得再单独问四字段身份 show");
});

test("TD-138-B2: merged candidate rev-parse exit-0 malformed shapes fail closed (commit_integrity + rollback, HEAD back at base)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const sha1 = baseCommit;
  const sha2 = "0123456789abcdef0123456789abcdef01234567";
  const sha3 = "fedcba9876543210fedcba9876543210fedcba98";
  const malformed = [
    ["one line", `${sha1}\n`],
    ["three lines", `${sha1}\n${sha2}\n${sha3}\n`],
    ["empty middle line", `${sha1}\n\n${sha2}\n`],
    ["empty output", ""],
  ];
  try {
    for (const [label, payload] of malformed) {
      await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
      childProcess.execFileSync = (cmd, args, opts) => {
        if (cmd === "git" && isGateCandidateRevParse(args)) {
          return payload;
        }
        return realExecFileSync(cmd, args, opts);
      };
      syncBuiltinESMExports();
      assert.throws(
        () => packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] })),
        (err) => err.deliveryCode === "commit_integrity"
          && /unexpected rev-parse output/.test(err.message)
          && /branch rolled back to base, working-tree contents preserved/.test(err.message),
        `malformed merged rev-parse output (${label}) must fail closed via the read-failure path`,
      );
      const headNow = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
      assert.equal(headNow, baseCommit, `(${label}) rollback must restore HEAD to base`);
    }
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
});

test("TD-138-B3: merged candidate rev-parse non-zero exit follows the same read-failure path (commit_integrity + rollback)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && isGateCandidateRevParse(args)) {
        throw Object.assign(new Error("injected merged rev-parse failure (128)"), { status: 128 });
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    assert.throws(
      () => packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] })),
      (err) => err.deliveryCode === "commit_integrity"
        && /branch rolled back to base, working-tree contents preserved/.test(err.message),
      "git failure on the merged read must keep the original fail-closed path",
    );
    const headNow = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
    assert.equal(headNow, baseCommit, "rollback must restore HEAD to base");
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
});

test("TD-138-B4: merged metadata read — malformed output fails closed, and wrong message+identity reports the MESSAGE rejection first", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const COMBINED = "--format=%an%x00%ae%x00%cn%x00%ce%x00%B";
  const cases = [
    ["three segments (shape rejection)", "WAO Delivery\0wao-delivery@local\0WAO Delivery",
      /message\+identity query for HEAD returned fewer than five NUL-separated segments/],
    ["empty output (shape rejection)", "",
      /message\+identity query for HEAD returned fewer than five NUL-separated segments/],
    ["wrong message AND wrong identity (message first)", "Attacker\0attacker@evil\0Attacker\0attacker@evil\0totally wrong message",
      /commit message \(/],
  ];
  try {
    for (const [label, payload, messageShape] of cases) {
      await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
      childProcess.execFileSync = (cmd, args, opts) => {
        if (cmd === "git" && Array.isArray(args) && args.includes(COMBINED)) {
          return payload;
        }
        return realExecFileSync(cmd, args, opts);
      };
      syncBuiltinESMExports();
      assert.throws(
        () => packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] })),
        (err) => err.deliveryCode === "commit_integrity"
          && messageShape.test(err.message)
          && /branch rolled back to base, working-tree contents preserved/.test(err.message),
        `merged metadata payload (${label}) must fail closed via the original path`,
      );
      const headNow = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
      assert.equal(headNow, baseCommit, `(${label}) rollback must restore HEAD to base`);
    }
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
});

// 续修必改 1 与复核的两个真实 git 场景。姊妹提交/孤儿根提交都在临时夹具仓里用
// 真实 git 提前造好（与 WAO 打包身份一致），spy 只在指定调用序上动作：
//   B5——门运行中途把工作树 HEAD 完整切到同父/同说明/同身份/同路径不同内容的姊妹
//        提交：2–7 项按候选提交读全部照旧放行，打包成功且交付的就是候选提交
//        （检查结果只取决于候选提交本身，与校验之后 HEAD 在哪无关；不设末尾复核，
//        否则会误报并连累回滚把无关分支退到基线）。反例腿：候选对象本体被破坏
//        （对象库文件被删）时门的候选读取失败，仍按 commit_integrity 报错回滚。
//   B6——门第 1 步读到孤儿根提交（无父提交）：必须优先报出原来"HEAD 不是候选
//        提交"的诊断，而不是落进父提交解析的读失败。

test("TD-138-B5: HEAD switched mid-verification does not sway the gate (checks read the candidate); a broken candidate object still fails closed", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  // 姊妹提交：父同 base、说明同 wao-delivery: run_test0001、身份同 WAO 打包身份、
  // 改动路径同 src/a.js、内容不同（树哈希必然不同）。
  await writeFile(join(wtPath, "src", "a.js"), "const a = 'sibling content';\n");
  execSync("git add src/a.js", { cwd: wtPath, stdio: "ignore" });
  const siblingTree = execSync("git write-tree", { cwd: wtPath, encoding: "utf8" }).trim();
  const sibling = execFileSync("git", ["commit-tree", siblingTree, "-p", baseCommit,
    "-m", "wao-delivery: run_test0001"], { cwd: wtPath, encoding: "utf8", env: deliveryIdentityEnv() }).trim();
  execSync("git reset -q --hard", { cwd: wtPath, stdio: "ignore" }); // 工作树/索引还原到 base
  assert.notEqual(siblingTree, "", "夹具前提：姊妹树可写出");

  // 正例腿：门运行中途 HEAD 完整切到姊妹（HEAD+索引+工作树）→ 检查 2–7 读不可变
  // 候选提交，全部放行；第 8 步 status 对的是切换后的工作树，干净；打包成功。
  let switched = 0;
  let ref = null;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args) && isGateCandidateRevParse(args)) {
        switched += 1;
        realExecFileSync("git", ["reset", "--hard", sibling], opts);
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    ref = packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
    assert.ok(ref.deliveryCommit, "中途切走 HEAD 不得影响按候选提交读的门检查");
    assert.notEqual(ref.deliveryCommit, sibling, "交付的是候选提交，不是切过去的姊妹");
    assert.equal(ref.baseCommit, baseCommit, "base 不变");
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
  }
  assert.equal(switched, 1, "夹具前提：切换恰好发生一次（注入缝真的生效）");
  const headNow = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
  assert.equal(headNow, sibling, "夹具前提：工作树停在被切到的姊妹分支上（门不碰它）");
  await cleanupRepo(repo);

  // 反例腿：同一场景，但候选对象本体被破坏（loose object 文件删除——哈希即内容，
  // 这是"候选提交被篡改"唯一现实可达的形态）→ 候选读取失败，仍按 commit_integrity
  // 报错并回滚（fail closed 不依赖末尾复核）。
  const { repo: repo2, baseCommit: base2 } = await makeRepo();
  const wtPath2 = makeWorktree(repo2);
  let candidateSeen = null;
  let candidateRevParseSeen = 0;
  try {
    await writeFile(join(wtPath2, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args)) {
        if (args[0] === "update-ref") candidateSeen = args[2]; // CAS 的第三参即候选
        if (isGateCandidateRevParse(args)) {
          candidateRevParseSeen += 1;
          // 门按候选读的第一问（父提交/tree）之前，把候选的 loose object 删掉。
          const objectsDir = resolve(wtPath2, execSync("git rev-parse --git-path objects",
            { cwd: wtPath2, encoding: "utf8" }).trim());
          const sha = candidateSeen;
          rmSync(join(objectsDir, sha.slice(0, 2), sha.slice(2)), { force: true });
        }
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    assert.throws(
      () => packageDelivery(baseInput(wtPath2, base2, { verificationCommands: ["echo ok"] })),
      (err) => err.deliveryCode === "commit_integrity"
        && /branch rolled back to base, working-tree contents preserved/.test(err.message),
      "候选对象被破坏 → 按候选读失败，仍 fail closed 回滚",
    );
    const headAfter = execSync("git rev-parse HEAD", { cwd: wtPath2, encoding: "utf8" }).trim();
    assert.equal(headAfter, base2, "回滚把 HEAD 拉回 base");
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo2);
  }
  assert.ok(candidateSeen, "夹具前提：候选提交从 CAS 观察到位");
  assert.equal(candidateRevParseSeen, 1, "夹具前提：破坏恰好发生在门的候选读取之前一次");
});

test("TD-138-B6: root-commit HEAD at the gate reports the original HEAD-mismatch diagnostic before parent parsing", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  // 孤儿根提交（无父）：不触碰 HEAD，用空树 + commit-tree 直接造。
  const emptyTree = execSync("git mktree", { cwd: wtPath, encoding: "utf8", input: "" }).trim();
  const orphanRoot = execFileSync("git", ["commit-tree", emptyTree, "-m", "orphan root"],
    { cwd: wtPath, encoding: "utf8", env: deliveryIdentityEnv() }).trim();
  assert.notEqual(orphanRoot, baseCommit, "夹具前提：根提交异于 base");
  let sawUpdateRef = false;
  let candidateObserved = null;
  let hijacked = 0;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args)) {
        if (args[0] === "update-ref") {
          sawUpdateRef = true;
          candidateObserved = args[2]; // CAS 的第三个参数就是候选提交
        }
        if (sawUpdateRef && hijacked === 0 && args[0] === "rev-parse" && args[1] === "HEAD"
          && args.length === 2) {
          hijacked += 1;
          return `${orphanRoot}\n`; // 门第 1 步读到根提交
        }
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    assert.throws(
      () => packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] })),
      (err) => err.deliveryCode === "commit_integrity"
        && err.message === `HEAD (${orphanRoot}) is not candidate commit (${candidateObserved})`
          + "; branch rolled back to base, working-tree contents preserved",
      "根提交形态必须优先报出原来的 HEAD 不符诊断（逐字节）",
    );
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    const headNow = execSync("git rev-parse HEAD", { cwd: wtPath, encoding: "utf8" }).trim();
    assert.equal(headNow, baseCommit, "回滚把 HEAD 拉回 base");
    await cleanupRepo(repo);
  }
  assert.equal(hijacked, 1, "夹具前提：第 1 步的读取被注入恰好一次");
  assert.ok(candidateObserved, "夹具前提：候选提交从 CAS 观察到位");
});

// ===== TD-138 A：交付证明点的合并拓扑读取 =====
//
// proveLinkedWorktree / assertCommittedDeliveryRef / proveContinuationWorktree /
// recoverDeliveryCommit 的三个只读拓扑事实（toplevel / 绝对 git dir / common
// git dir）由一次 `git rev-parse --show-toplevel --absolute-git-dir
// --git-common-dir` 读取。本组钉住：进程数（经委托 spy 数真实子进程调用，
// 不是速度阈值）、合并调用的精确 argv（A1 deepEqual，参数顺序即字段顺序）、
// 失败路径的语义（非零退出的部分 stdout 不用；逐条单问按 toplevel → 比对
// 路径 → 后两问的先后复现失败点；退出 0 形状不对按各调用方自己的错误码
// 失败关闭）。跨步骤的重新证明（每次调用重新读）由既有真实 Git 用例覆盖，
// 不在本组。

/** 合并拓扑询问的精确 argv（退出 0 的输出按位置解析，参数顺序即字段顺序）。 */
const MERGED_TOPOLOGY_ARGS = ["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"];

/** 判定一次 git 调用是否合并拓扑询问 / 单问拓扑询问（rev-parse 三问之一）。 */
function classifyTopologyQuery(args) {
  if (!Array.isArray(args) || args[0] !== "rev-parse") return "other";
  const has = (flag) => args.includes(flag);
  if (has("--show-toplevel") && has("--absolute-git-dir") && has("--git-common-dir")) return "merged";
  if (args.length === 2
    && ["--show-toplevel", "--absolute-git-dir", "--git-common-dir"].includes(args[1])) {
    return "single";
  }
  return "other";
}

/** 装一个只数拓扑查询的委托 spy；返回 [counts, uninstall]。mergedArgs 逐次记录合并询问的 argv。 */
function installTopologySpy() {
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const counts = { merged: 0, single: 0, mergedArgs: [] };
  childProcess.execFileSync = (cmd, args, opts) => {
    if (cmd === "git") {
      const kind = classifyTopologyQuery(args);
      if (kind === "merged") {
        counts.merged += 1;
        counts.mergedArgs.push(args);
      } else if (kind === "single") {
        counts.single += 1;
      }
    }
    return realExecFileSync(cmd, args, opts);
  };
  syncBuiltinESMExports();
  return [counts, () => {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
  }];
}

test("TD-138-A1: proveLinkedWorktree (via inspectDelivery) issues exactly ONE merged topology query with the exact argv, no single-question fallback", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const [counts, uninstall] = installTopologySpy();
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.equal(ref.deliveryCommit, null, "inspection must succeed under the spy");
  } finally {
    uninstall();
    await cleanupRepo(repo);
  }
  assert.equal(counts.merged, 1,
    `linked-worktree proof must issue exactly ONE merged topology query (observed ${counts.merged})`);
  assert.deepEqual(counts.mergedArgs, [MERGED_TOPOLOGY_ARGS],
    "the merged query must carry the exact argv, order included (positional parsing)");
  assert.equal(counts.single, 0,
    `happy path must not fall back to single-question topology queries (observed ${counts.single})`);
});

test("TD-138-A2: recoverDeliveryCommit (via resolveDeliveryCommit) issues exactly ONE merged topology query and ONE merged metadata show", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const counts = { mergedTopology: 0, mergedMetadata: 0, legacyIdentity: 0, legacyMessage: 0 };
  try {
    // Package FIRST (under real execFileSync) so the spy only sees the recover
    // pass — resolveDeliveryCommit sees HEAD past base and takes the recover
    // branch.
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    const packaged = packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
    assert.ok(packaged.deliveryCommit, "packaging precondition");

    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && Array.isArray(args)) {
        const kind = classifyTopologyQuery(args);
        if (kind === "merged") counts.mergedTopology += 1;
        if (args.includes("--format=%an%x00%ae%x00%cn%x00%ce%x00%B")) counts.mergedMetadata += 1;
        if (args.includes("--format=%an%x00%ae%x00%cn%x00%ce")) counts.legacyIdentity += 1;
        if (args.includes("--format=%B")) counts.legacyMessage += 1;
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    const resolved = resolveDeliveryCommit(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
    assert.equal(resolved.source, "recovered", "must take the recover branch (HEAD past base)");
    assert.equal(resolved.ref.deliveryCommit, packaged.deliveryCommit);
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
  // 合并后：拓扑一次、已知提交元数据（消息+身份）一次；旧格式零残留。
  assert.equal(counts.mergedTopology, 1, `recover 拓扑恰好一次合并询问`);
  assert.equal(counts.mergedMetadata, 1, `recover 元数据恰好一次合并 show`);
  assert.equal(counts.legacyIdentity, 0, "不得再出现旧的四字段身份 show");
  assert.equal(counts.legacyMessage, 0, "不得再出现旧的 %B 消息 show");
});

test("TD-138-A3: merged topology query fails -> partial stdout unused, single-query fallback replays, and all-succeed still refuses", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  // 真实 worktree：合并询问被注入非零退出（带部分 stdout，execFileSync 错误
  // 形态），逐条单问走真实 Git——三问全成 ⇒ 绝不放行，抛合并调用的原始错误。
  const injected = Object.assign(new Error("injected merged rev-parse failure (128)"), {
    status: 128,
    stdout: Buffer.from("C:/partial-toplevel\n", "utf8"),
  });
  let singles = 0;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && classifyTopologyQuery(args) === "merged") throw injected;
      if (cmd === "git" && classifyTopologyQuery(args) === "single") singles += 1;
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    let caught = null;
    try {
      inspectDelivery(baseInput(wtPath, baseCommit));
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "the failed merged topology read must fail the proof");
    assert.equal(caught, injected,
      "single-query fallback that all succeeds must still rethrow the MERGED call's original error (never pass)");
    assert.equal(singles, 3,
      `fallback must replay the three single questions in order (observed ${singles})`);
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
});

test("TD-138-A4: merged topology query exit-0 malformed shapes fail closed (no defaults, no first-3-lines)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    // 退出 0 但：空输出 / 少行 / 多行 / 空字段（行数对但中间为空）。
    const shapes = [
      ["empty output", ""],
      ["too few lines", "C:/toplevel\nC:/gitdir"],
      ["too many lines", "C:/toplevel\nC:/gitdir\nC:/common\nextra\n"],
      ["empty middle field", "C:/toplevel\n\nC:/common\n"],
    ];
    for (const [label, payload] of shapes) {
      childProcess.execFileSync = (cmd, args, opts) => {
        if (cmd === "git" && classifyTopologyQuery(args) === "merged") {
          return Buffer.from(payload, "utf8");
        }
        return realExecFileSync(cmd, args, opts);
      };
      syncBuiltinESMExports();
      assert.throws(
        () => inspectDelivery(baseInput(wtPath, baseCommit)),
        (err) => err.deliveryCode === "not_a_git_repo" && /malformed shape/.test(err.message),
        `exit-0 malformed topology output (${label}) must fail closed without defaults`,
      );
    }
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
});

test("TD-138-A7: exit-0 malformed merged topology output fails closed with each proof point's own delivery code", async () => {
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  // 少行形状（两行）——四个调用点共用同一读取器，各自按自己的错误码失败关闭。
  const malformed = Buffer.from("C:/toplevel\nC:/gitdir\n", "utf8");
  const installMalformedMerged = () => {
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git" && classifyTopologyQuery(args) === "merged") return malformed;
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
  };
  const uninstall = () => {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
  };
  const assertShapeRefusal = (label, fn, code) => {
    let caught = null;
    try {
      fn();
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, `${label}: malformed shape must be refused`);
    assert.equal(caught.deliveryCode, code,
      `${label}: shape refusal must use this proof point's own code (got ${caught.deliveryCode}: ${caught.message})`);
    assert.match(caught.message, /malformed shape/, `${label}: shape-refusal message`);
  };

  // assertCommittedDeliveryRef -> artifact_mismatch
  {
    const { repo, baseCommit } = await makeRepo();
    const wtPath = makeWorktree(repo);
    try {
      await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
      const ref = packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
      installMalformedMerged();
      assertShapeRefusal("assertCommittedDeliveryRef", () => assertCommittedDeliveryRef(ref), "artifact_mismatch");
    } finally {
      uninstall();
      await cleanupRepo(repo);
    }
  }

  // proveContinuationWorktree -> not_a_git_repo
  {
    const { repo, baseCommit } = await makeRepo();
    const wtPath = makeWorktree(repo);
    try {
      installMalformedMerged();
      assertShapeRefusal(
        "proveContinuationWorktree",
        () => proveContinuationWorktree(wtPath, { baseCommit, deliveryCommit: null }),
        "not_a_git_repo",
      );
    } finally {
      uninstall();
      await cleanupRepo(repo);
    }
  }

  // recoverDeliveryCommit (via resolveDeliveryCommit, HEAD past base) -> artifact_mismatch
  {
    const { repo, baseCommit } = await makeRepo();
    const wtPath = makeWorktree(repo);
    try {
      await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
      packageDelivery(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] }));
      installMalformedMerged();
      assertShapeRefusal(
        "recoverDeliveryCommit",
        () => resolveDeliveryCommit(baseInput(wtPath, baseCommit, { verificationCommands: ["echo ok"] })),
        "artifact_mismatch",
      );
    } finally {
      uninstall();
      await cleanupRepo(repo);
    }
  }
});

test("TD-138-A8: merged failure + toplevel single answers a mismatching path -> caller's path-mismatch refusal, later single questions never asked", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  const require = createRequire(import.meta.url);
  const childProcess = require("node:child_process");
  const realExecFileSync = childProcess.execFileSync;
  const injected = Object.assign(new Error("injected merged rev-parse failure (128)"), { status: 128 });
  const singles = [];
  try {
    await writeFile(join(wtPath, "src", "a.js"), "const a = 2;\n");
    childProcess.execFileSync = (cmd, args, opts) => {
      if (cmd === "git") {
        const kind = classifyTopologyQuery(args);
        if (kind === "merged") throw injected;
        if (kind === "single") singles.push(args[1]);
      }
      return realExecFileSync(cmd, args, opts);
    };
    syncBuiltinESMExports();
    // cwd = worktree 的子目录：toplevel 单问成功但答复的是 worktree 根，与传入
    // 路径不符——复现路径到此为止，调用方抛它原来的 worktree_path_mismatch，
    // git-dir / common-dir 两问不得发生。
    assertDeliveryError(
      () => inspectDelivery(baseInput(join(wtPath, "src"), baseCommit)),
      "worktree_path_mismatch",
    );
    assert.deepEqual(singles, ["--show-toplevel"],
      "only the toplevel single question may run when it already answers a mismatching path");
  } finally {
    childProcess.execFileSync = realExecFileSync;
    syncBuiltinESMExports();
    await cleanupRepo(repo);
  }
});

// ===== TD-138 A：真实 Git 拓扑回归（合并询问下的拒绝类别）=====

test("TD-138-A5: subdirectory of the worktree fails closed (toplevel mismatch)", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    // 合并拓扑询问从子目录回答的是 worktree 根，不等于传入路径 ——
    // worktree_path_mismatch。
    assertDeliveryError(
      () => inspectDelivery(baseInput(join(wtPath, "src"), baseCommit)),
      "worktree_path_mismatch",
    );
  } finally {
    await cleanupRepo(repo);
  }
});

test("TD-138-A6: calling from inside the main repo's .git directory fails closed as not_a_git_repo", async () => {
  const { repo, baseCommit } = await makeRepo();
  try {
    // 在 .git 目录内：合并询问因 --show-toplevel 排第一而整体失败（它先于
    // --absolute-git-dir 出错，不产生半截 stdout）；逐条单问复现 —— toplevel
    // 单问同样失败 —— 照旧按 not_a_git_repo 拒绝。
    assertDeliveryError(
      () => inspectDelivery(baseInput(join(repo, ".git"), baseCommit)),
      "not_a_git_repo",
    );
  } finally {
    await cleanupRepo(repo);
  }
});


// 会审验收修回归钉（astra P2-3，2026-10-08）：内核空清单拒绝——单父==base、
// 树==base、正确消息/身份的【空提交】配 changedFiles:[] 曾可通过纯等值比较；
// 现与 recover 的非空拒绝对称。
test("TD-233 council P2-3: kernel rejects an empty-changes delivery commit (parity with recover)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "wao-p23-"));
  try {
    execSync("git init -b main", { cwd: dir, stdio: "ignore" });
    execSync('git config user.email "wao-delivery@local"', { cwd: dir, stdio: "ignore" });
    execSync('git config user.name "WAO Delivery"', { cwd: dir, stdio: "ignore" });
    await mkdir(join(dir, "src"), { recursive: true });
    await writeFile(join(dir, "src", "a.js"), "const a = 1;\n");
    execSync("git add .", { cwd: dir, stdio: "ignore" });
    execSync('git commit -m "init"', { cwd: dir, stdio: "ignore" });
    const baseCommit = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    // 空提交：单父==base、树==base、WAO 消息与身份。
    execSync(`git commit --allow-empty -m "wao-delivery: ${RUN_ID}"`, { cwd: dir, stdio: "ignore" });
    const deliveryCommit = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const { assertDeliveryCommitInRepository } = await import("../../src/delivery.js");
    await assert.rejects(
      async () => assertDeliveryCommitInRepository({
        repoRoot: dir,
        deliveryRef: {
          schemaVersion: 1, kind: "git_commit", runId: RUN_ID,
          baseCommit, deliveryCommit, branch: "main", worktreePath: dir,
          changedFiles: [],
          verification: { status: "passed", commands: ["npm test"], verifiedCommit: deliveryCommit, results: [] },
          acceptance: { status: "pending", reviewerType: "lead_agent" },
          integration: { status: "pending", targetCommit: null },
        },
      }),
      (e) => e.deliveryCode === "artifact_mismatch" && /no changes vs base/.test(e.message),
      "空清单提交被内核拒绝（与 recover 对称）",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// 私有索引副本（2026-10-28 会审必改）：工作树 diff 经 diff.autoRefreshIndex 会
// 刷新并写回真实索引（--no-optional-locks 也拦不住）。listWorktreeChangedPaths
// 与 detectChanges（经 inspectDelivery）的工作树 diff 改在副本上跑后：真实索引
// 字节不动、不留 index.lock、mtime-only 不误报、真实内容改动照报。
test("私有索引副本：工作树 diff 不写真实索引；mtime-only 不报改动、真改动照报", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    const indexPath = resolve(
      wtPath,
      execSync("git rev-parse --git-path index", { cwd: wtPath, encoding: "utf8" }).trim(),
    );
    const indexBefore = readFileSync(indexPath);

    // 只改 mtime、内容不变：不得报成改动，也不得写真实索引
    const aPath = join(wtPath, "src", "a.js");
    const st = statSync(aPath);
    utimesSync(aPath, new Date(st.atimeMs), new Date(st.mtimeMs + 5000));
    assert.deepEqual(listWorktreeChangedPaths(wtPath, baseCommit), [], "mtime-only 不报成改动");
    // 经 inspectDelivery 走到 detectChanges 的同一工作树 diff：mtime-only = 空
    // diff → empty_diff（既有语义不变），同时索引字节不动
    assertDeliveryError(() => inspectDelivery(baseInput(wtPath, baseCommit)), "empty_diff");
    assert.deepEqual(readFileSync(indexPath), indexBefore, "真实 .git/index 字节必须原样");
    assert.ok(!existsSync(`${indexPath}.lock`), "不得留下 index.lock 残锁");

    // 真实内容改动仍被报出（比较语义不变），且依旧不写真实索引
    await writeFile(join(wtPath, "src", "b.js"), "const b = 3;\n");
    assert.deepEqual(listWorktreeChangedPaths(wtPath, baseCommit), ["src/b.js"]);
    const ref = inspectDelivery(baseInput(wtPath, baseCommit));
    assert.deepEqual(ref.changedFiles, ["src/b.js"]);
    assert.deepEqual(readFileSync(indexPath), indexBefore, "真实 .git/index 字节仍必须原样");
    assert.ok(!existsSync(`${indexPath}.lock`), "仍不得留下 index.lock 残锁");
  } finally {
    await cleanupRepo(repo);
  }
});

// split-index（2026-10-28 复核）：副本写回若另写一份共享索引，git 会顺手清理过期
// 的 sharedindex.*，连真实索引仍引用的那份也删，真实索引随即打不开。副本上关掉
// core.splitIndex 后，共享索引文件原样留着，真实索引照常可读；继承来的
// GIT_CONFIG_PARAMETERS（如上游 `git -c core.splitIndex=true`）也重新打不开它。
test("私有索引副本：split-index 仓库里不删真实索引引用的共享索引", async () => {
  const repo = await mkdtemp(join(tmpdir(), "wao-deliv-split-"));
  try {
    initGitRepo(repo);
    fixtureGit(["config", "core.splitIndex", "true"], repo);
    fixtureGit(["config", "splitIndex.sharedIndexExpire", "now"], repo);
    fixtureGit(["config", "splitIndex.maxPercentChange", "0"], repo);
    await writeFile(join(repo, "a.txt"), "a\n");
    await writeFile(join(repo, "b.txt"), "b\n");
    fixtureGit(["add", "a.txt", "b.txt"], repo);
    fixtureGit(["commit", "-q", "-m", "init"], repo);
    const baseCommit = fixtureGit(["rev-parse", "HEAD"], repo);
    const shared = () => readdirSync(join(repo, ".git")).filter((n) => n.startsWith("sharedindex.")).sort();
    const sharedBefore = shared();
    assert.ok(sharedBefore.length > 0, "夹具应是 split-index 仓库");

    const aPath = join(repo, "a.txt");
    const st = statSync(aPath);
    utimesSync(aPath, new Date(st.atimeMs), new Date(st.mtimeMs + 5000));
    assert.deepEqual(listWorktreeChangedPaths(repo, baseCommit), [], "mtime-only 不报成改动");
    assert.deepEqual(shared(), sharedBefore, "真实索引引用的共享索引文件必须留着");
    // 真实索引仍可读：共享索引被删时这里以 fatal 退出 128 而抛错
    fixtureGit(["--no-optional-locks", "status", "--porcelain"], repo);

    utimesSync(aPath, new Date(st.atimeMs), new Date(st.mtimeMs + 10000));
    const inherited = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = "'core.splitIndex=true'";
    try {
      assert.deepEqual(listWorktreeChangedPaths(repo, baseCommit), []);
    } finally {
      if (inherited === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = inherited;
    }
    assert.deepEqual(shared(), sharedBefore, "继承的 GIT_CONFIG_PARAMETERS 打开 split-index 时也必须留着");
    fixtureGit(["--no-optional-locks", "status", "--porcelain"], repo);
  } finally {
    await cleanupRepo(repo);
  }
});

// ===== b108: allowedPaths are literal paths, not globs =====

test("b108-01: prepareDeliveryRequest refuses * and ? entries with invalid_allowed_paths and says how to write a directory", () => {
  for (const glob of ["tests/**", "src/*.js", "*", "docs/a?.md"]) {
    assert.throws(
      () => prepareDeliveryRequest({ mode: "git_commit_v1", allowedPaths: ["src", glob], verificationCommands: ["npm test"] }),
      (err) => err.name === "DeliveryError"
        && err.deliveryCode === "invalid_allowed_paths"
        && err.message.includes(`${JSON.stringify(glob)} is a glob`)
        && err.message.includes("write tests, not tests/**"),
      glob,
    );
  }
});

test("b108-02: a bracket is a file-name character, not a glob - app/[id] stays legal", () => {
  const out = prepareDeliveryRequest({ mode: "git_commit_v1", allowedPaths: ["app/[id]"], verificationCommands: ["npm test"] });
  assert.deepEqual(out.allowedPaths, ["app/[id]"]);
});

test("b108-03: packaging does not re-check globs - a run dispatched before the rule still packages what its other entries cover", async () => {
  const { repo, baseCommit } = await makeRepo();
  const wtPath = makeWorktree(repo);
  try {
    await writeFile(join(wtPath, "src", "a.js"), "modified\n");
    const ref = packageDelivery(baseInput(wtPath, baseCommit, { allowedPaths: ["src", "tests/**"] }));
    assert.deepEqual(ref.changedFiles, ["src/a.js"]);
    assert.match(ref.deliveryCommit, /^[0-9a-f]{40}$/);
  } finally {
    await cleanupRepo(repo);
  }
});

test("b108-04: a persisted contract is revalidated without the glob rule (resume of a run dispatched before it)", () => {
  const out = prepareDeliveryRequest(
    { mode: "git_commit_v1", allowedPaths: ["src", "tests/**"], verificationCommands: ["npm test"] },
    { persisted: true },
  );
  assert.deepEqual(out.allowedPaths, ["src", "tests/**"]);
  assert.throws(
    () => prepareDeliveryRequest({ mode: "git_commit_v1", allowedPaths: ["../x"], verificationCommands: ["npm test"] }, { persisted: true }),
    (err) => err.deliveryCode === "invalid_allowed_paths",
    "the older path rules still apply to a persisted contract",
  );
});

// ===== 第 141 批修正二：交付提交的说明与身份判定（Owner 看板的有界异步证明共用） =====

test("交付提交元数据：说明恰好 wao-delivery: <runId>、作者与提交者是 WAO 固定打包身份；解析与比较是纯函数，与内核同一份语义", () => {
  const meta = (an, ae, cn, ce, body) => `${an}\0${ae}\0${cn}\0${ce}\0${body}`;
  const good = meta(DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, `${deliveryCommitMessage("run_x")}\n`);
  assert.equal(deliveryCommitMessage("run_x"), "wao-delivery: run_x");
  assert.equal(commitMetaMatchesDelivery(good, "wao-delivery: run_x"), true, "说明整体 trim；身份逐字段 trim");
  assert.equal(commitMetaMatchesDelivery(meta(` ${DELIVERY_IDENTITY.name} `, DELIVERY_IDENTITY.email, DELIVERY_IDENTITY.name, `${DELIVERY_IDENTITY.email} `, "wao-delivery: run_x"), "wao-delivery: run_x"), true);
  assert.equal(commitMetaMatchesDelivery(good, "wao-delivery: run_y"), false, "说明绑定的是另一个运行");
  assert.equal(commitMetaMatchesDelivery(meta("t", DELIVERY_IDENTITY.email, DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, "wao-delivery: run_x"), "wao-delivery: run_x"), false, "作者名不对");
  assert.equal(commitMetaMatchesDelivery(meta(DELIVERY_IDENTITY.name, "t@example.invalid", DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, "wao-delivery: run_x"), "wao-delivery: run_x"), false, "作者邮箱不对");
  assert.equal(commitMetaMatchesDelivery(meta(DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, "t", DELIVERY_IDENTITY.email, "wao-delivery: run_x"), "wao-delivery: run_x"), false, "提交者名不对");
  assert.equal(commitMetaMatchesDelivery(meta(DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, DELIVERY_IDENTITY.name, "t@example.invalid", "wao-delivery: run_x"), "wao-delivery: run_x"), false, "提交者邮箱不对");
  assert.equal(commitMetaMatchesDelivery(meta(DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, DELIVERY_IDENTITY.name, DELIVERY_IDENTITY.email, "wao-delivery: run_x\n\n正文"), "wao-delivery: run_x"), false, "说明必须正好是这一行");
  for (const bad of ["", "a\0b\0c", `a\0b\0c\0d`, null, undefined, 7]) {
    assert.equal(commitMetaMatchesDelivery(bad, "wao-delivery: run_x"), false, `截断 / 非字符串输出失败关闭：${JSON.stringify(bad)}`);
  }
  // 解析在前四个 NUL 处切开，说明里的 NUL 留在说明里。
  assert.deepEqual(parseCommitMessageAndIdentity("a\0b\0c\0d\0msg\0more"), {
    message: "msg\0more", authorName: "a", authorEmail: "b", committerName: "c", committerEmail: "d",
  });
  assert.deepEqual(commitMetaShowArgs("a".repeat(40)), ["show", "-s", "--format=%an%x00%ae%x00%cn%x00%ce%x00%B", "a".repeat(40)]);
  assert.ok(Object.isFrozen(DELIVERY_IDENTITY), "常量不可改");
});
