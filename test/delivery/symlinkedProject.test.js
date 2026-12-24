// 项目放在软链接路径下（macOS 的 /tmp、/var，软链接的家目录/项目盘；Windows 上是 junction）。
// git 报出的路径、Linux/macOS 子进程拿到的 cwd 都是展开过链接的真实路径，WAO 手里的是原写法
// ——两边按字符串比会判错。
// 每个场景：真 git 仓库 <root>/real/repo，经 <root>/link（指向 real 的链接）访问。

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

import {
  ANTIGRAVITY_PERMISSION_MODE, AntigravityCliParser, checkAntigravityInit,
} from "../../src/backends/parsers/antigravityCli.js";
import { resolveDispatchInputs } from "../../src/run/dispatchInputs.js";
import {
  classifyReportedWriteContainment, classifyReportedWriteIntentContainment, describeIsolationOutsideWrite,
  isTd372RelaxableConfirmation,
} from "../../src/run/isolationContainment.js";
import {
  assertCommittedDeliveryRef, packageDelivery, proveContinuationWorktree, proveLinkedWorktree,
  resolveDeliveryCommit,
} from "../../src/delivery.js";
import {
  createReadOnlyClone, createWorktree, provePrivateClone, removeReadOnlyClone, removeWorktree,
  removeWorktreeNoForce, terminalWorktreeVerdict,
} from "../../src/isolation.js";
import { fileNameKey, sameDirectory } from "../../src/platform/sameDirectory.js";
import { _sweepStaleVerifyWorktrees } from "../../src/application/runVerifyCommit.js";
import { applyWorktreeReclaim, planWorktreeReclaim } from "../../src/application/worktreeReclaim.js";
import { collectLeadOpenItems } from "../../src/application/leadOpenItems.js";
import { identifyProjectFromCwd } from "../../src/projectIdentity.js";
import { worktreeOccupiedByOtherRuns } from "../../src/run/worktreeOccupancy.js";
import { dispatchRun } from "../../src/application/runDispatch.js";
import { continueRun } from "../../src/application/runContinue.js";
import { consultCloneOccupancy, consultLineageSourceRoot, deriveConsultLineageKeyHash, pathInsideClone } from "../../src/application/consultLineage.js";
import { proveWorkspaceRoot } from "../../src/application/workspaceBinding.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { JsonlTranscript, findLatest, readTranscript } from "../../src/transcript.js";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { worktreeCommand } from "../../src/commands/worktree.js";
import { git, initGitRepo } from "../_gitRepoFixture.mjs";
import { commitIn, decidedRunEvents, fixedNow, seedTranscript } from "../_worktreeReclaimHarness.mjs";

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

test("清扫：.wao-worktrees 本身是链接时一个都不删；登记的目录展不开时按名字保留", async (t) => {
  const fx = makeProject(t);
  const shared = join(fx.root, "shared");
  mkdirSync(join(shared, "verify-other"), { recursive: true });
  symlinkSync(shared, join(fx.realRepo, ".wao-worktrees"), "junction");
  const gitFn = (args, opts) => (args[1] === "list"
    ? `worktree ${fx.realRepo}\n\nworktree ${join(fx.root, "unmounted", ".wao-worktrees", "verify-away")}\n`
    : execFileSync("git", args, { ...opts, encoding: "utf8" }));
  await _sweepStaleVerifyWorktrees(gitFn, fx.repo);
  assert.equal(existsSync(join(shared, "verify-other")), true, "链接指到的可能是别的仓库的目录");

  unlinkSync(join(fx.realRepo, ".wao-worktrees"));
  mkdirSync(join(fx.realRepo, ".wao-worktrees", "verify-away"), { recursive: true });
  await _sweepStaleVerifyWorktrees(gitFn, fx.repo);
  assert.equal(existsSync(join(fx.realRepo, ".wao-worktrees", "verify-away")), true, "登记里有同名的树就不删");
});

test("复用克隆占用：运行记的子目录已删掉、写法又经链接，仍算在克隆里", (t) => {
  const fx = makeProject(t);
  assert.equal(pathInsideClone(join(fx.repo, "gone", "deep"), fx.realRepo), true);
  assert.equal(pathInsideClone(join(fx.root, "link", "repo-other", "gone"), fx.realRepo), false);
});

test("复用克隆占用：经克隆里的链接指到外面也算；展不开时，没收口的运行挡住，收口的不挡", async (t) => {
  const fx = makeProject(t);
  const outside = join(fx.root, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(fx.realRepo, "out"), "junction");
  assert.equal(pathInsideClone(join(fx.realRepo, "out", "gone"), fx.realRepo), true);

  const target = join(fx.root, "target");
  const dangling = join(fx.root, "dangling");
  mkdirSync(target);
  symlinkSync(target, dangling, "junction");
  rmSync(target, { recursive: true });
  assert.equal(pathInsideClone(join(dangling, "sub"), fx.realRepo), null);
  const runDir = join(fx.root, "runs");
  mkdirSync(runDir);
  const transcript = new JsonlTranscript(join(runDir, `${RUN_ID}.jsonl`), { runId: RUN_ID, agentId: "coder_hq" });
  await transcript.append("run.started", { backend: "claude-code", cwd: join(dangling, "sub") });
  assert.equal((await consultCloneOccupancy(runDir, fx.realRepo)).occupied, true);
  await transcript.transitionState("pending", "completed", "done");
  await transcript.append("run.stop_verified", { backend: "claude-code", path: "_runCleanup", outcome: "verified" });
  assert.equal((await consultCloneOccupancy(runDir, fx.realRepo)).occupied, false);
});

test("批量清退：计划与执行用同一运行目录的两种写法，照常执行；别的目录仍拒", async (t) => {
  const fx = makeProject(t);
  const realRuns = join(fx.root, "real", "runs");
  mkdirSync(realRuns);
  const outPath = join(fx.root, "plan.json");
  const { planSha256 } = await planWorktreeReclaim({
    repoCwd: fx.repo, runDir: join(fx.root, "link", "runs"), outPath, now: fixedNow,
  });
  const apply = (runDir) => applyWorktreeReclaim({ planPath: outPath, expectSha256: planSha256, runDir, now: fixedNow });
  assert.equal((await apply(realRuns)).refused, undefined);
  assert.equal((await apply(fx.root)).refused, "run_dir_mismatch");
});

test("手动删树：两棵登记的树只差大小写时，删的是给出的那棵", async (t) => {
  const fx = makeProject(t);
  if (existsSync(join(fx.realRepo, "SRC"))) return t.skip("这块盘不分大小写，建不出两棵");
  const upper = join(fx.root, "Tree");
  const lower = join(fx.root, "tree");
  for (const path of [upper, lower]) git(["worktree", "add", "--detach", path], fx.realRepo);
  await worktreeCommand(["remove", lower], {});
  assert.deepEqual([existsSync(upper), existsSync(lower)], [true, false]);
  const left = git(["worktree", "list", "--porcelain"], fx.realRepo);
  assert.ok(left.includes(`worktree ${upper}`) && !left.includes(`worktree ${lower}`), left);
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

// ----- worker 进程上报的路径（WAO 存原写法，子进程看到的是真实路径）-----

const noSleep = async () => {};
const classifiers = [classifyReportedWriteContainment, classifyReportedWriteIntentContainment];

/** <root>/outside/x.js，并在仓库里放一个指过去的链接 hop。 */
function addEscapeLink(fx) {
  mkdirSync(join(fx.root, "outside"));
  writeFileSync(join(fx.root, "outside", "x.js"), "x\n");
  symlinkSync(join(fx.root, "outside"), join(fx.realRepo, "hop"), "junction");
}

test("隔离判定：worker 按真实路径报工作区内的写入算在内，原写法、相对写法照旧", async (t) => {
  const fx = makeProject(t);
  for (const reported of [join(fx.realRepo, "src", "a.js"), join(fx.repo, "src", "a.js"), join("src", "a.js")]) {
    for (const classify of classifiers) {
      assert.deepEqual(await classify(reported, fx.repo, { sleep: noSleep }), { verdict: "inside" }, reported);
    }
  }
  assert.deepEqual(
    await classifyReportedWriteIntentContainment(join(fx.realRepo, "new", "b.js"), fx.repo, { sleep: noSleep }),
    { verdict: "inside" },
    "还没建出来的文件",
  );
  assert.deepEqual(
    await classifyReportedWriteContainment(join(fx.realRepo, "src", "gone.js"), fx.repo, { sleep: noSleep }),
    { verdict: "physical_unresolved", errorCode: "ENOENT", path: "src/gone.js", unresolvedAt: "target" },
    "记录的相对路径与原写法上报时一样",
  );
});

test("隔离判定：真实路径写法下经链接逃出的仍判越界", async (t) => {
  const fx = makeProject(t);
  addEscapeLink(fx);
  for (const classify of classifiers) {
    assert.deepEqual(
      await classify(join(fx.realRepo, "hop", "x.js"), fx.repo, { sleep: noSleep }),
      { verdict: "physical_outside", physicalLanding: join(fx.root, "outside", "x.js") },
    );
    assert.deepEqual(
      await classify(join(fx.root, "real", "other", "x.js"), fx.repo, { sleep: noSleep }),
      { verdict: "lexical_outside" },
    );
  }
});

test("隔离判定：真实路径写法带 `..`、工作区根读不出，仍按词法越界", async (t) => {
  const fx = makeProject(t);
  addEscapeLink(fx);
  const rootUnreadable = (path) => {
    if (path === resolve(fx.repo)) throw Object.assign(new Error("denied"), { code: "EPERM" });
    return realpathSync.native(path);
  };
  for (const classify of classifiers) {
    assert.deepEqual(
      await classify(`${fx.realRepo}${sep}hop${sep}..${sep}src${sep}a.js`, fx.repo, { sleep: noSleep }),
      { verdict: "lexical_outside" },
    );
    assert.deepEqual(
      await classify(join(fx.realRepo, "src", "a.js"), fx.repo, { realpath: rootUnreadable, sleep: noSleep }),
      { verdict: "lexical_outside" },
    );
  }
});

test("写后即删的放宽：意图与确认一处写原写法、一处写真实路径仍对得上，别的差异照旧不认", (t) => {
  const fx = makeProject(t);
  const relaxed = (intentPath, fileWrittenPath) => isTd372RelaxableConfirmation({
    verdict: "physical_unresolved", errorCode: "ENOENT", unresolvedAt: "target",
    intentPath, fileWrittenPath, effectiveCwd: fx.repo,
  });
  const linked = join(fx.repo, "src", "t.js");
  const real = join(fx.realRepo, "src", "t.js");
  assert.equal(relaxed(linked, real), true);
  assert.equal(relaxed(real, linked), true);
  assert.equal(relaxed(real, real), true);
  assert.equal(relaxed(linked, join(fx.realRepo, "src", "other.js")), false);
  assert.equal(relaxed(join("src", "t.js"), real), false, "相对与绝对之差不在放宽之列");
  assert.equal(
    relaxed(`${fx.repo}${sep}src${sep}..${sep}t.js`, `${fx.realRepo}${sep}src${sep}..${sep}t.js`),
    false,
  );
});

test("越界记录：真实路径写法的链接逃逸仍指得出是哪一层；目的地按展开后的位置认", (t) => {
  const fx = makeProject(t);
  addEscapeLink(fx);
  const describe = (rawPath, verdict, rootsFn) => describeIsolationOutsideWrite({
    rawPath, verdict, effectiveCwd: fx.repo, redact: (text) => text, rootsFn,
  });
  assert.equal(describe(join(fx.realRepo, "hop", "x.js"), "physical_outside", () => []).escapedAt, "hop");
  // 根目录清单用链接写法（macOS 的 tmpdir 就是），上报用真实写法。
  const tempRoot = () => [{ kind: "temp", path: join(fx.root, "link") }];
  assert.equal(describe(join(fx.root, "real", "stray.js"), "lexical_outside", tempRoot).destination, "temp");
});

test("派发输入：经链接写的仓库内绝对路径收下；链接本身、.git、逃出仓库照旧拒", (t) => {
  const fx = makeProject(t);
  addEscapeLink(fx);
  const resolveOne = (input) => resolveDispatchInputs({
    sourceRoot: fx.realRepo, inputs: [input], readOnly: true, delivery: false,
  }).files.map((file) => file.rel);
  const refused = (code) => (error) => {
    assert.equal(error.reasonCode, code, error.message);
    return true;
  };

  assert.deepEqual(resolveOne(join(fx.repo, "src", "a.js")), ["src/a.js"]);
  assert.throws(() => resolveOne(join(fx.repo, "src", "missing.js")), refused("dispatch_input_not_found"));
  assert.throws(() => resolveOne(join(fx.repo, "hop")), refused("dispatch_input_not_found"), "链接本身不收");
  assert.throws(() => resolveOne(join(fx.repo, "hop", "x.js")), refused("dispatch_input_outside_repo"));
  assert.throws(() => resolveOne(join(fx.repo, ".git", "config")), refused("dispatch_input_outside_repo"));
  assert.throws(() => resolveOne(fx.repo), refused("dispatch_input_outside_repo"));
  assert.throws(
    () => resolveOne(`${fx.repo}${sep}hop${sep}..${sep}src${sep}a.js`), refused("dispatch_input_outside_repo"),
    "链接后跟 `..`：实际位置与折叠后的写法不是一处",
  );
  assert.throws(
    () => resolveOne(`${fx.repo}${sep}src${sep}..${sep}..${sep}..${sep}outside${sep}x.js`),
    refused("dispatch_input_outside_repo"),
  );
});

test("antigravity init：cwd 报真实路径也是本次工作区，别的目录仍拒", (t) => {
  const fx = makeProject(t);
  const check = (cwd) => checkAntigravityInit(
    { cwd, permission_mode: ANTIGRAVITY_PERMISSION_MODE },
    { workspace: fx.repo },
  );
  assert.equal(check(fx.realRepo), null);
  assert.equal(check(fx.repo), null);
  assert.match(check(join(fx.realRepo, "src")), /outside the worktree/);
  assert.match(check(join(fx.root, "missing")), /outside the worktree/);
});

/** 喂一轮 init + 一步 write_file，返回这步是否让整轮失败。 */
function writeStepRefused(workspace, path) {
  const parser = new AntigravityCliParser({ expectedWorkspace: workspace });
  const frame = (obj) => `${JSON.stringify(obj)}\n`;
  const events = parser.feed(
    frame({ event: "init", init: { cwd: workspace, permission_mode: ANTIGRAVITY_PERMISSION_MODE } })
    + frame({
      event: "step_update",
      step_update: {
        step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "write_file",
        tool_info: { name: "write_file", parameters: { Path: path } },
      },
    }),
  );
  return events.some((event) => event.kind === "done" && /under \.agents/.test(event.error));
}

test("antigravity .agents 防护：工作区与目标无论哪种写法、文件在不在，都拦得住", (t) => {
  const fx = makeProject(t);
  const targets = () => [
    join(".agents", "hooks.json"),
    join(fx.repo, ".agents", "hooks.json"),
    join(fx.realRepo, ".agents", "hooks.json"),
  ];
  const assertRefused = (label) => {
    for (const workspace of [fx.repo, fx.realRepo]) {
      for (const target of targets()) {
        assert.equal(writeStepRefused(workspace, target), true, `${label}: ${workspace} <- ${target}`);
      }
    }
  };
  assertRefused("还没有 .agents");
  mkdirSync(join(fx.realRepo, ".agents"));
  writeFileSync(join(fx.realRepo, ".agents", "hooks.json"), "{}\n");
  assertRefused("文件已存在");

  for (const workspace of [fx.repo, fx.realRepo]) {
    assert.equal(writeStepRefused(workspace, join(fx.realRepo, "src", "a.js")), false);
    assert.equal(writeStepRefused(workspace, join(fx.repo, ".agents-notes", "x.md")), false);
  }
});

test("antigravity .agents 防护：.agents 本身是指向别处的链接，经它写仍拦", (t) => {
  const fx = makeProject(t);
  mkdirSync(join(fx.root, "hooks"));
  writeFileSync(join(fx.root, "hooks", "hooks.json"), "{}\n");
  symlinkSync(join(fx.root, "hooks"), join(fx.realRepo, ".agents"), "junction");
  assert.equal(writeStepRefused(fx.repo, join(fx.realRepo, ".agents", "hooks.json")), true);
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

// ----- 占用扫描：别的运行记下的 cwd 可能还没建出来 -----

/** 运行存储里放一条别的运行的转录：开跑时 cwd 如给定；terminal = 是否已终态。 */
function occupancyStore(fx, name, cwd, { terminal = false } = {}) {
  const store = join(fx.root, name);
  seedTranscript(store, "run_other", [
    { type: "run.started", backend: "test", cwd },
    { type: "run.state_change", from: null, to: "pending", reason: "created" },
    ...(terminal ? [{ type: "run.state_change", from: "pending", to: "completed", reason: "done" }] : []),
  ]);
  return store;
}

test("占用扫描：cwd 是经链接写的、还没建出来的子目录，仍算占用", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  const realTree = join(fx.realRepo, ".wao-worktrees", RUN_ID);
  const inUse = { inUse: true, byRunId: "run_other" };

  const linked = occupancyStore(fx, "store-linked", join(wt.path, "not", "yet"));
  assert.deepEqual(await worktreeOccupiedByOtherRuns(linked, RUN_ID, wt.path), inUse);
  assert.deepEqual(await worktreeOccupiedByOtherRuns(linked, RUN_ID, realTree), inUse, "树按真实路径给出");
  const real = occupancyStore(fx, "store-real", join(realTree, "not", "yet"));
  assert.deepEqual(await worktreeOccupiedByOtherRuns(real, RUN_ID, wt.path), inUse, "树按链接写法给出");

  const outside = occupancyStore(fx, "store-outside", join(fx.repo, "not", "yet"));
  assert.deepEqual(await worktreeOccupiedByOtherRuns(outside, RUN_ID, wt.path), { inUse: false }, "树外的照旧不占用");
});

test("占用扫描：cwd 展不开就按判断不了保留；已终态的不挡", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  // 指向树里一个还没建出来的目录的链接：经它写的 cwd 可能就在树里。
  const dangling = join(fx.root, "dangling");
  symlinkSync(join(fx.realRepo, ".wao-worktrees", RUN_ID, "later"), dangling, "junction");
  const unprovable = [join(dangling, "sub")];
  if (sep === "\\") {
    const drive = ["Q", "R", "W", "Y"].map((letter) => `${letter}:\\`).find((root) => !existsSync(root));
    if (drive) unprovable.push(join(drive, "gone"));
  }
  for (const [index, cwd] of unprovable.entries()) {
    const live = occupancyStore(fx, `store-live-${index}`, cwd);
    assert.deepEqual(
      await worktreeOccupiedByOtherRuns(live, RUN_ID, wt.path), { inUse: false, unprovable: true }, cwd,
    );
    const done = occupancyStore(fx, `store-done-${index}`, cwd, { terminal: true });
    assert.deepEqual(await worktreeOccupiedByOtherRuns(done, RUN_ID, wt.path), { inUse: false }, cwd);
  }
});

// ----- 只读续接与谱系键 -----

function registryFor(fx, cwd) {
  const registryPath = join(fx.root, "agents.json");
  const doc = { agents: { coder_hq: { backend: "claude-code", cwd } } };
  writeFileSync(registryPath, JSON.stringify(doc));
  return { registryPath, registry: registryFromDoc(doc, loadLanesConfig()) };
}

/** 假 spawn：记下后台 runner 的 argv，不起进程。 */
function fakeSpawn() {
  const calls = [];
  const spawnFn = (cmd, args) => {
    calls.push(args);
    return { unref() {}, stdin: { once() {}, end(text, done) { done?.(); } } };
  };
  const json = (flag) => JSON.parse(calls[0][calls[0].indexOf(flag) + 1]);
  return { calls, spawnFn, json };
}

const supportsReuse = () => ({ supportsSessionReuse: true });

/** 只读根跑完的事实：克隆建在记录路径上、终态、停止已核实、树已释放。 */
async function finishReadOnlyRun(transcript, cwd, clone) {
  await transcript.append("run.started", {
    backend: "claude-code", cwd, worktreePath: clone.path, worktreeBranch: clone.branch,
    worktreeForm: "private_clone", worktreeBaseCommit: clone.baseCommit, worktreeStrategy: "ephemeral",
  });
  await transcript.appendReadOnlyDeclared();
  await transcript.append("session.created", { backend: "claude-code", backendSessionId: "proc_4321", serveUrl: null });
  await transcript.transitionState("pending", "completed", "done");
  await transcript.append("run.stop_verified", { backend: "claude-code", path: "_runCleanup", outcome: "verified" });
  await transcript.append("run.worktree_released", {});
  await transcript.append("run.cleanup_done", {});
}

const continueReadOnly = (fx, { runDir, parentRunId, root, spawnFn }) => continueRun({
  ...registryFor(fx, fx.repo), parentRunId, prompt: "follow up", runDir, authorizedWorkspaceRoot: root,
  skipCredentialCheck: true, spawnFn, backendFor: supportsReuse,
});

test("只读续接：链接路径派发的运行，.wao-worktrees 在或已被删都能续接", async (t) => {
  const fx = makeProject(t);
  const runDir = join(fx.root, "runs");
  mkdirSync(runDir);
  const seed = async (runId, recordedPath) => {
    const clone = await createReadOnlyClone(fx.repo, runId);
    removeReadOnlyClone(clone.path);
    const transcript = new JsonlTranscript(join(runDir, `${runId}.jsonl`), { runId, agentId: "coder_hq" });
    await transcript.append("run.background_submitted", { background: true, cwd: fx.repo, deliveryRequested: false });
    await transcript.transitionState(null, "pending", "background_spawned");
    await transcript.append("run.session_reuse", { mode: "run_lineage", turn: "first", rootRunId: runId });
    await finishReadOnlyRun(transcript, fx.repo, { ...clone, path: recordedPath ?? clone.path });
    return clone;
  };

  for (const [runId, dropWorktreesRoot] of [[RUN_ID, false], ["run_linked0002", true]]) {
    const clone = await seed(runId);
    if (dropWorktreesRoot) rmSync(join(fx.realRepo, ".wao-worktrees"), { recursive: true, force: true });
    const { spawnFn, json } = fakeSpawn();
    const result = await continueReadOnly(fx, { runDir, parentRunId: runId, root: fx.repo, spawnFn });
    assert.equal(result.accepted, true, `${runId}: ${JSON.stringify(result)}`);
    const reuse = json("--reuse-worktree-json");
    assert.equal(reuse.path, clone.path, "续接用记录里的原写法");
    // runner 接手前按同一套证明再核一遍（src/runManager.js）。
    const proven = await provePrivateClone({
      ancestorDirs: [reuse.sourceRoot], cloneRoot: resolve(reuse.path, ".."), cloneName: runId,
      branch: reuse.branch, expectedSource: reuse.sourceRoot, expectedHead: clone.baseCommit,
    });
    assert.equal(proven.ok, true, JSON.stringify(proven));
  }

  // 重建克隆之后 runner 没起来：只清自己建的那棵，哪怕链接这时已改指别处。
  const own = await seed("run_linked0004");
  const other = join(fx.root, "other", "repo", ".wao-worktrees", "run_linked0004");
  mkdirSync(other, { recursive: true });
  const link = join(fx.root, "link");
  const failing = () => {
    unlinkSync(link);
    symlinkSync(join(fx.root, "other"), link, "junction");
    throw new Error("spawn failed");
  };
  await assert.rejects(continueReadOnly(fx, { runDir, parentRunId: "run_linked0004", root: fx.repo, spawnFn: failing }));
  assert.equal(existsSync(other), true, "别处的同名目录不动");
  unlinkSync(link);
  symlinkSync(join(fx.root, "real"), link, "junction");
  assert.equal(existsSync(own.path), false, "自己建的已清掉");

  // 记录的树不在本仓的 .wao-worktrees 下：照旧拒。
  await seed("run_linked0003", join(fx.root, "link", ".wao-worktrees", "run_linked0003"));
  const { calls, spawnFn } = fakeSpawn();
  const refused = await continueReadOnly(fx, { runDir, parentRunId: "run_linked0003", root: fx.repo, spawnFn });
  assert.equal(refused.accepted, false);
  assert.equal(calls.length, 0);
});

for (const [name, spellings] of [
  ["链接写法派发、真实路径续接", (fx) => [fx.repo, fx.realRepo]],
  ["真实路径派发、链接写法续接", (fx) => [fx.realRepo, fx.repo]],
]) {
  test(`谱系键：${name}，命中同一个槽，不能两轮同时驱动`, async (t) => {
    const fx = makeProject(t);
    const [first, second] = spellings(fx);
    const runDir = join(fx.root, "runs");
    const dispatch = fakeSpawn();
    const dispatched = await dispatchRun({
      ...registryFor(fx, first), agentId: "coder_hq", prompt: "survey", runDir, cwd: first, readOnly: true,
      leadSession: "cli-one-shot", leadSessionOneShot: true, backendFor: supportsReuse, spawnFn: dispatch.spawnFn,
    });
    assert.equal(dispatched.continuable, true, JSON.stringify(dispatched));
    const uuid = dispatch.json("--session-reuse-json").opaqueUuid;

    const clone = await createReadOnlyClone(first, dispatched.runId);
    removeReadOnlyClone(clone.path);
    const path = resolveTranscriptPath(runDir, dispatched.runId);
    await finishReadOnlyRun(
      new JsonlTranscript(path, { runId: dispatched.runId, agentId: "coder_hq" }), first, clone,
    );
    assert.equal(findLatest(await readTranscript(path), "run.session_reuse").rootRunId, dispatched.runId);

    const next = fakeSpawn();
    const input = { runDir, parentRunId: dispatched.runId };
    const child = await continueReadOnly(fx, { ...input, root: second, spawnFn: next.spawnFn });
    assert.equal(child.accepted, true, JSON.stringify(child));
    assert.equal(next.json("--session-reuse-json").opaqueUuid, uuid, "同一个 provider 会话");

    // 子运行还没终态：换回第一种写法再续同一个父运行，必须被挡。
    const again = fakeSpawn();
    const refused = await continueReadOnly(fx, { ...input, root: first, spawnFn: again.spawnFn });
    assert.equal(refused.accepted, false, JSON.stringify(refused));
    assert.equal(again.calls.length, 0);
    const slots = readdirSync(join(runDir, ".lineage-reuse")).filter((n) => n.endsWith(".json"));
    assert.equal(slots.length, 1, `两种写法只占一个槽：${slots.join(",")}`);
  });
}

test("谱系键：会审谱系按证明过的源仓根算键，两种写法是同一个槽", (t) => {
  const fx = makeProject(t);
  const keyFor = (spelling) => deriveConsultLineageKeyHash({
    rootConsultId: "consult_linked",
    workspace: consultLineageSourceRoot(proveWorkspaceRoot(spelling).root),
    agentId: "coder_hq",
    laneFingerprint: `lane:${"0".repeat(16)}`,
    roleSha256: "none",
  });
  assert.equal(keyFor(fx.repo), keyFor(fx.realRepo));
});

// ----- 批量清退与 CLI 删树 -----

test("清退分类：经链接路径，引用文本读不出的未并入分支仍归无法判定", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  commitIn(wt.path, "feature.txt", "x\n");
  const runDir = join(fx.root, "runs");
  seedTranscript(runDir, RUN_ID, decidedRunEvents({
    repo: fx.repo, wt: wt.path, branch: `wao/${RUN_ID}`, baseCommit: fx.base, decision: "accepted",
  }));
  mkdirSync(join(fx.realRepo, "docs"));
  writeFileSync(join(fx.realRepo, "docs", "locked.md"), "x\n");
  const locked = realpathSync.native(join(fx.realRepo, "docs", "locked.md"));
  // 产品按 git 报的真实路径读：注入按文件认，不按路径字符串认。
  const referenceScanIo = {
    lstatSync,
    readdirSync,
    readFileSync: (path, encoding) => {
      if (realpathSync.native(path) === locked) throw Object.assign(new Error("injected"), { code: "EBUSY" });
      return readFileSync(path, encoding);
    },
  };

  const { plan } = await planWorktreeReclaim({ repoCwd: fx.repo, runDir, now: fixedNow, referenceScanIo });
  const item = plan.items.find((i) => i.runId === RUN_ID);
  assert.equal(item.category, "undeterminable");
  assert.equal(item.reason, "reference_scan_failed");
  assert.equal(plan.items.some((i) => i.action === "remove_tree"), false);
});

test("批量清退：runDir 经链接落在待删树里、本身还没建出来，也拒绝", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  for (const runDir of [join(wt.path, "runs"), join(wt.path, "a", "b", "runs")]) {
    const planPath = join(fx.root, "plan.json");
    const plan = JSON.stringify({
      version: 1,
      runDir,
      repo: { gitCommonDir: join(fx.realRepo, ".git"), mainWorktreePath: fx.realRepo },
      items: [{ action: "remove_tree", treePath: join(fx.realRepo, ".wao-worktrees", RUN_ID) }],
    });
    writeFileSync(planPath, plan);
    const result = await applyWorktreeReclaim({
      planPath, expectSha256: createHash("sha256").update(plan).digest("hex"),
    });
    assert.ok(["preserve_dir_inside_target", "preserve_dir_unsafe"].includes(result.refused), JSON.stringify(result));
  }
  assert.equal(existsSync(join(wt.path, "src", "a.js")), true);
});

test("CLI worktree remove：经链接给出的树，上锁的拒删，删不掉的报错，能删的删登记的那棵", async (t) => {
  const fx = makeProject(t);
  const wt = await createWorktree(fx.repo, RUN_ID);
  git(["worktree", "lock", wt.path], fx.repo);
  await assert.rejects(() => worktreeCommand(["remove", wt.path], {}), /上锁/);
  git(["worktree", "unlock", wt.path], fx.repo);

  // 进程以树为当前目录时删不掉，是 Windows 的行为；Linux/macOS 允许删，目录不会留下。
  if (sep === "\\") {
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      cwd: wt.path, stdio: "ignore", windowsHide: true,
    });
    const exited = new Promise((done) => holder.once("exit", done));
    try {
      await new Promise((done) => holder.once("spawn", done));
      await assert.rejects(() => worktreeCommand(["remove", wt.path], {}), /目录仍在/);
    } finally {
      holder.kill();
      await exited;
    }
  }

  const logged = t.mock.method(console, "log", () => {});
  await worktreeCommand(["remove", wt.path], {});
  const { removed } = JSON.parse(logged.mock.calls[0].arguments[0]);
  logged.mock.restore();
  assert.equal(resolve(removed), join(fx.realRepo, ".wao-worktrees", RUN_ID), "报的是 git 登记的树");
  assert.equal(existsSync(join(fx.realRepo, ".wao-worktrees", RUN_ID)), false);
});

// ----- 派发输入去重 -----

test("派发输入去重：只在 Windows 把只差大小写的两个名字当成一个", (t) => {
  assert.equal(fileNameKey("src/Ref.txt", "win32"), fileNameKey("src/ref.txt", "win32"));
  for (const platform of ["linux", "darwin"]) {
    assert.notEqual(fileNameKey("src/Ref.txt", platform), fileNameKey("src/ref.txt", platform), platform);
  }

  const fx = makeProject(t);
  writeFileSync(join(fx.realRepo, "src", "Ref.txt"), "a\n");
  writeFileSync(join(fx.realRepo, "src", "ref.txt"), "bb\n");
  const stored = readdirSync(join(fx.realRepo, "src")).filter((n) => n.toLowerCase() === "ref.txt");
  const { files } = resolveDispatchInputs({
    sourceRoot: fx.repo, inputs: ["src/Ref.txt", "src/ref.txt"], readOnly: true, delivery: false,
  });
  // 区分大小写的文件系统上是两个文件，都要收下；Windows 上本来就是一个。
  if (stored.length === 2) assert.deepEqual(files.map((f) => f.rel), ["src/Ref.txt", "src/ref.txt"]);
  else if (sep === "\\") assert.equal(files.length, 1);
});
