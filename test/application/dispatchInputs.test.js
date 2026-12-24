// test/application/dispatchInputs.test.js
//
// 派发输入（参考图）：只读运行把仓库内文件（含被 gitignore 的）带进私有克隆的 `.wao-inputs/`。
//
// 夹具纪律：源仓库、运行目录与私有克隆全部建在 os.tmpdir() 下；后端是记录用的假后端，不起真
// 运行时。真 Git 只用来建仓库与私有克隆（克隆的释放判定要读它）。
//
// 覆盖面：规范化与校验（不存在、越界、.git、链接、数量与总字节超限、带交付、非只读、形状不对）、
// 拷进克隆并写克隆自己的 exclude（幂等）、RunManager.start 在任何副作用之前拒绝（零转录、零克隆、
// 零 spawn）、起跑后克隆里有参考文件且控制面说明告诉了 worker、克隆里的未跟踪参考文件不妨碍
// 终态释放；派发服务同样在 fork 之前拒绝，并把规范化后的路径交给 runner；CLI 旗标收齐。

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  DISPATCH_INPUT_MAX_FILES,
  DISPATCH_INPUT_MAX_TOTAL_BYTES,
  DISPATCH_INPUT_REFUSAL_CODES,
  DispatchInputsError,
  composeDispatchInputsNote,
  copyDispatchInputsIntoClone,
  resolveDispatchInputs,
  validatePersistedDispatchInputs,
} from "../../src/run/dispatchInputs.js";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { dispatchRun as dispatchRunService, DispatchInputsError as ServiceDispatchInputsError } from "../../src/application/runDispatch.js";
import { continueRun as continueRunService } from "../../src/application/runContinue.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { parseOptions, resolveInputFlag } from "../../src/commands/shared.js";

let root;
before(() => { root = mkdtempSync(join(tmpdir(), "wao-dispatch-inputs-")); });
after(() => { rmSync(root, { recursive: true, force: true }); });

let counter = 0;
const freshDir = (label) => {
  counter += 1;
  const dir = join(root, `${label}-${counter}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** 源仓库：带一张被 gitignore 的参考图（克隆里不会有它）与一张已提交的图。 */
function makeSourceRepo() {
  const repo = freshDir("repo");
  writeFileSync(join(repo, ".gitignore"), "ref/\n");
  mkdirSync(join(repo, "ref", "sub"), { recursive: true });
  mkdirSync(join(repo, "assets"), { recursive: true });
  writeFileSync(join(repo, "ref", "style.png"), Buffer.from("fake-png-bytes-1"));
  writeFileSync(join(repo, "ref", "sub", "face.png"), Buffer.from("fake-png-bytes-2"));
  writeFileSync(join(repo, "assets", "logo.png"), Buffer.from("fake-png-bytes-3"));
  execSync("git init -q", { cwd: repo, stdio: "ignore" });
  execSync('git config user.email "t@t"', { cwd: repo, stdio: "ignore" });
  execSync('git config user.name "t"', { cwd: repo, stdio: "ignore" });
  writeFileSync(join(repo, "README.md"), "# t\n");
  execSync("git add .gitignore README.md assets && git commit -qm init", { cwd: repo, stdio: "ignore" });
  return repo;
}

const refusal = (code) => (error) => {
  assert.ok(error instanceof DispatchInputsError || error.name === "DispatchInputsError", `DispatchInputsError (${error.message})`);
  assert.equal(error.reasonCode, code);
  assert.match(error.message, new RegExp(code));
  assert.match(error.message, /before any side effect/i);
  return true;
};

const resolveWith = (sourceRoot, inputs, extra = {}) => resolveDispatchInputs({ sourceRoot, inputs, readOnly: true, delivery: false, ...extra });

// ===== 校验与规范化 =====

test("规范化：仓库相对路径（含被 gitignore 的）与仓库内绝对路径都认，去重，结果是相对源仓库根的正斜杠路径", () => {
  const repo = makeSourceRepo();
  // join 出本机分隔符的相对写法（Windows 上是反斜杠；别处反斜杠是合法文件名字符，不是分隔符）。
  const { files, totalBytes } = resolveWith(repo, ["ref/style.png", join(repo, "ref", "sub", "face.png"), join("ref", "style.png"), "assets/logo.png"]);
  assert.deepEqual(files.map((f) => f.rel), ["ref/style.png", "ref/sub/face.png", "assets/logo.png"]);
  assert.equal(totalBytes, files.reduce((sum, f) => sum + f.size, 0));
  assert.deepEqual(resolveWith(repo, []), { files: [], totalBytes: 0 });
  assert.deepEqual(resolveDispatchInputs({ sourceRoot: repo, inputs: undefined, readOnly: false, delivery: true }), { files: [], totalBytes: 0 },
    "没带输入就不触发任何拒绝（带交付的普通派发不受影响）");
});

test("拒绝码：不存在 / 是目录 / 越界 / .git / 形状不对，各有具名码与一句出路", () => {
  const repo = makeSourceRepo();
  const outsideRepo = freshDir("elsewhere");
  writeFileSync(join(outsideRepo, "x.png"), "x");
  assert.throws(() => resolveWith(repo, ["ref/missing.png"]), refusal("dispatch_input_not_found"));
  assert.throws(() => resolveWith(repo, ["ref"]), refusal("dispatch_input_not_found"), "目录不是普通文件");
  assert.throws(() => resolveWith(repo, ["../elsewhere/x.png"]), refusal("dispatch_input_outside_repo"));
  assert.throws(() => resolveWith(repo, [join(outsideRepo, "x.png")]), refusal("dispatch_input_outside_repo"));
  assert.throws(() => resolveWith(repo, [".git/config"]), refusal("dispatch_input_outside_repo"));
  assert.throws(() => resolveWith(repo, ["."]), refusal("dispatch_input_outside_repo"), "仓库根本身不是文件");
  assert.throws(() => resolveWith(null, ["ref/style.png"]), refusal("dispatch_input_outside_repo"), "不是仓库");
  assert.throws(() => resolveWith(repo, [""]), refusal("dispatch_input_invalid"));
  assert.throws(() => resolveWith(repo, ["ref/style.png\u0000.png"]), refusal("dispatch_input_invalid"));
  assert.throws(() => resolveWith(repo, [42]), refusal("dispatch_input_invalid"));
  assert.throws(() => resolveWith(repo, "ref/style.png"), refusal("dispatch_input_invalid"), "不是数组");
});

test("拒绝码：带交付拒绝（交付会把未跟踪文件算作改动）、非只读拒绝", () => {
  const repo = makeSourceRepo();
  assert.throws(() => resolveWith(repo, ["ref/style.png"], { delivery: true }), (error) => {
    refusal("dispatch_inputs_delivery_conflict")(error);
    assert.match(error.message, /untracked files as changes/);
    return true;
  });
  assert.throws(() => resolveWith(repo, ["ref/style.png"], { readOnly: false }), refusal("dispatch_inputs_read_only_required"));
});

test("拒绝码：数量超限、总字节超限（拒在任何拷贝之前）", () => {
  const repo = makeSourceRepo();
  const many = [];
  for (let i = 0; i < DISPATCH_INPUT_MAX_FILES + 1; i += 1) {
    writeFileSync(join(repo, "ref", `m${i}.png`), "m");
    many.push(`ref/m${i}.png`);
  }
  assert.throws(() => resolveWith(repo, many), refusal("dispatch_inputs_too_many"));
  assert.equal(resolveWith(repo, many.slice(0, DISPATCH_INPUT_MAX_FILES)).files.length, DISPATCH_INPUT_MAX_FILES, "恰好上限张不拒");

  const half = Buffer.alloc(Math.floor(DISPATCH_INPUT_MAX_TOTAL_BYTES / 2) + 1, 1);
  writeFileSync(join(repo, "ref", "big1.png"), half);
  writeFileSync(join(repo, "ref", "big2.png"), half);
  assert.equal(resolveWith(repo, ["ref/big1.png"]).files.length, 1, "单个大文件在总量内");
  assert.throws(() => resolveWith(repo, ["ref/big1.png", "ref/big2.png"]), refusal("dispatch_inputs_too_large"));
});

test("链接：叶子是符号链接 / 祖先目录是联接点指向仓库外，一律拒绝（此环境不能建链接则跳过）", (t) => {
  const repo = makeSourceRepo();
  const outside = freshDir("link-target");
  writeFileSync(join(outside, "secret.png"), "secret");
  let leaf = false;
  let ancestor = false;
  try { symlinkSync(join(outside, "secret.png"), join(repo, "ref", "leaf.png"), "file"); leaf = true; } catch { /* 无权限 */ }
  try { symlinkSync(outside, join(repo, "ref", "hop"), "junction"); ancestor = true; } catch { /* 无权限 */ }
  if (!leaf && !ancestor) { t.skip("此环境不允许创建符号链接 / 目录联接"); return; }
  if (leaf) assert.throws(() => resolveWith(repo, ["ref/leaf.png"]), refusal("dispatch_input_not_found"));
  if (ancestor) assert.throws(() => resolveWith(repo, ["ref/hop/secret.png"]), refusal("dispatch_input_outside_repo"));
});

test("拒绝码集合是闭集，每个码都有固定的一句出路", () => {
  assert.deepEqual([...DISPATCH_INPUT_REFUSAL_CODES].sort(), [
    "dispatch_input_invalid", "dispatch_input_not_found", "dispatch_input_outside_repo",
    "dispatch_inputs_delivery_conflict", "dispatch_inputs_read_only_required", "dispatch_inputs_too_large", "dispatch_inputs_too_many",
  ]);
  for (const code of DISPATCH_INPUT_REFUSAL_CODES) assert.ok(new DispatchInputsError(code).message.length > 60, code);
  assert.equal(ServiceDispatchInputsError, DispatchInputsError, "派发服务转出同一个类");
});

// ===== 拷进克隆 =====

test("拷进克隆：保留仓库相对路径放进 .wao-inputs/，写进克隆自己的 .git/info/exclude，重复执行幂等", () => {
  const repo = makeSourceRepo();
  const clone = freshDir("clone");
  mkdirSync(join(clone, ".git", "info"), { recursive: true });
  writeFileSync(join(clone, ".git", "info", "exclude"), "# existing\n/.wao-worktrees/");

  const copied = copyDispatchInputsIntoClone({ sourceRoot: repo, clonePath: clone, rels: ["ref/style.png", "ref/sub/face.png"] });
  assert.deepEqual(copied, ["ref/style.png", "ref/sub/face.png"]);
  assert.equal(readFileSync(join(clone, ".wao-inputs", "ref", "style.png"), "utf8"), "fake-png-bytes-1");
  assert.equal(readFileSync(join(clone, ".wao-inputs", "ref", "sub", "face.png"), "utf8"), "fake-png-bytes-2");
  copyDispatchInputsIntoClone({ sourceRoot: repo, clonePath: clone, rels: ["ref/style.png"] });
  const exclude = readFileSync(join(clone, ".git", "info", "exclude"), "utf8");
  assert.equal(exclude, "# existing\n/.wao-worktrees/\n/.wao-inputs/\n", "只追加一次，原内容与换行保留");
  assert.deepEqual(copyDispatchInputsIntoClone({ sourceRoot: repo, clonePath: clone, rels: [] }), []);
});

test("拷进克隆：起跑时再核一遍源文件——派发到起跑之间文件没了就拒绝，克隆里不留半截", () => {
  const repo = makeSourceRepo();
  const clone = freshDir("clone-gone");
  mkdirSync(join(clone, ".git", "info"), { recursive: true });
  rmSync(join(repo, "ref", "sub", "face.png"));
  assert.throws(
    () => copyDispatchInputsIntoClone({ sourceRoot: repo, clonePath: clone, rels: ["ref/style.png", "ref/sub/face.png"] }),
    refusal("dispatch_input_not_found"),
  );
  assert.equal(existsSync(join(clone, ".wao-inputs")), false);
});

test("控制面说明：列出克隆里 .wao-inputs/ 下的每个相对路径", () => {
  const note = composeDispatchInputsNote(["ref/style.png", "a b.png"]);
  assert.match(note, /\.wao-inputs\/ref\/style\.png, \.wao-inputs\/a b\.png/);
  assert.match(note, /WAO control plane/);
});

// ===== RunManager.start：真克隆 + 假后端 =====

function recordingBackend() {
  const spawns = [];
  const backend = {
    supportsRoleContract: true,
    validateAgentPolicy() {},
    async spawn(agent, task) {
      spawns.push({ cwd: agent.cwd, roleContract: task.roleContract });
      return {
        backend: "process",
        backendSessionId: "proc_1",
        events: async function* () {
          yield { kind: "message", parts: [{ type: "text", text: "ok" }] };
          yield { kind: "done", reason: "completed" };
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  return { backend, spawns };
}

function makeManager(repo, runDir, backend) {
  return new RunManager({
    config: {
      registry: "x", runDir, pollInterval: 5, waitTimeout: 5000, timeout: 5000, retries: 0, defaultIsolation: "none",
    },
    readRegistry: async () => ({
      getAgent(id) { return { id, backend: "claude-code", cwd: repo }; },
      listAgents() { return []; },
    }),
    backendFor: () => backend,
    userEnvReader: async () => ({}),
    createReadOnlyCloneFn: emulatedClone,
  });
}

/**
 * 私有克隆的仿真：整份拷贝源仓的 .git，再在里面建 wao/<runId> 并检出基点——形状与 createReadOnlyClone 的返回一致
 * （.git 是目录、分支、基点），释放时的探测也认它。不用 `git clone --shared`（受限环境里本地 clone 会失败）。
 */
async function emulatedClone(sourceCwd, runId) {
  const clonePath = join(sourceCwd, ".wao-worktrees", runId);
  mkdirSync(clonePath, { recursive: true });
  cpSync(join(sourceCwd, ".git"), join(clonePath, ".git"), { recursive: true });
  const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe", windowsHide: true }).trim();
  const baseCommit = git(["rev-parse", "HEAD"], sourceCwd);
  const branch = `wao/${runId}`;
  git(["remote", "add", "origin", resolve(sourceCwd)], clonePath);
  git(["checkout", "-q", "-f", "-b", branch, baseCommit], clonePath);
  return { path: clonePath, branch, baseCommit, form: "private_clone", sourceRoot: resolve(sourceCwd) };
}

const noSideEffects = (repo, runDir) => {
  const transcripts = existsSync(runDir)
    ? readdirSync(runDir, { recursive: true }).filter((name) => String(name).endsWith(".jsonl"))
    : [];
  assert.deepEqual(transcripts, [], "零转录");
  assert.equal(existsSync(join(repo, ".wao-worktrees")), false, "零克隆");
};

test("RunManager.start：不存在 / 越界 / 带交付 / 非只读 / 超限都在任何副作用之前拒绝（零转录、零克隆、零 spawn）", async () => {
  const repo = makeSourceRepo();
  const runDir = join(freshDir("runs"), "runs");
  const { backend, spawns } = recordingBackend();
  const manager = makeManager(repo, runDir, backend);
  const cases = [
    [{ readOnly: true, inputs: ["ref/nope.png"] }, "dispatch_input_not_found"],
    [{ readOnly: true, inputs: ["../outside.png"] }, "dispatch_input_outside_repo"],
    [{ readOnly: false, inputs: ["ref/style.png"] }, "dispatch_inputs_read_only_required"],
    [{ inputs: ["ref/style.png"], delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["node --test"] }, isolate: true },
      "dispatch_inputs_delivery_conflict"],
    [{ readOnly: true, inputs: Array.from({ length: DISPATCH_INPUT_MAX_FILES + 1 }, (_, i) => `ref/x${i}.png`) }, "dispatch_inputs_too_many"],
  ];
  for (const [options, code] of cases) {
    await assert.rejects(manager.start("coder_low", { prompt: "draw", runId: "run_inputs_refused", ...options }), refusal(code), code);
    noSideEffects(repo, runDir);
  }
  assert.equal(spawns.length, 0, "worker 一次也没起");
});

test("RunManager.start：克隆里有 .wao-inputs/ 的参考文件（含被 gitignore 的），控制面说明告诉 worker 在哪，克隆里的 git 视它们为不存在，终态照常释放克隆", async () => {
  const repo = makeSourceRepo();
  const runDir = join(freshDir("runs"), "runs");
  const { backend, spawns } = recordingBackend();
  const manager = makeManager(repo, runDir, backend);
  const run = await manager.start("coder_low", {
    prompt: "draw in this style", runId: "run_inputs_ok", readOnly: true, inputs: ["ref/style.png", "assets/logo.png"],
  });
  const clone = join(repo, ".wao-worktrees", "run_inputs_ok");
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].cwd, clone, "worker 在私有克隆里跑");
  assert.equal(existsSync(join(clone, "ref")), false, "被 gitignore 的源文件不在克隆的已提交内容里");
  assert.equal(readFileSync(join(clone, ".wao-inputs", "ref", "style.png"), "utf8"), "fake-png-bytes-1");
  assert.equal(readFileSync(join(clone, ".wao-inputs", "assets", "logo.png"), "utf8"), "fake-png-bytes-3");
  assert.match(spawns[0].roleContract, /\.wao-inputs\/ref\/style\.png, \.wao-inputs\/assets\/logo\.png/, "说明走合同通道");
  assert.match(spawns[0].roleContract, /read-only/i, "只读执行合同仍在");
  assert.equal(execSync("git status --porcelain", { cwd: clone, encoding: "utf8" }).trim(), "", "克隆里的 git 看不到这些未跟踪文件");

  const result = await run.waitForCompletion({});
  assert.equal(result.completed, true);
  assert.equal(existsSync(clone), false, "带着被排除的参考文件，克隆仍按干净处置释放");
});

test("RunManager.start：没带输入的只读运行字节不变——合同里没有参考文件说明，克隆里没有 .wao-inputs", async () => {
  const repo = makeSourceRepo();
  const runDir = join(freshDir("runs"), "runs");
  const { backend, spawns } = recordingBackend();
  const manager = makeManager(repo, runDir, backend);
  const run = await manager.start("coder_low", { prompt: "plain", runId: "run_inputs_none", readOnly: true });
  assert.doesNotMatch(spawns[0].roleContract, /Reference files/);
  assert.equal(existsSync(join(repo, ".wao-worktrees", "run_inputs_none", ".wao-inputs")), false);
  await run.waitForCompletion({});
});

// ===== 派发服务与 CLI =====

const dispatchRun = (input) => dispatchRunService(
  { ...input, registry: registryFromDoc({ agents: { coder_low: { backend: "claude-code", cwd: input.cwd } } }, loadLanesConfig()) },
);

function fakeSpawn() {
  const calls = [];
  return { calls, spawnFn: (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { unref() {}, stdin: { once() {}, end(_t, cb) { cb?.(); } } }; } };
}

test("派发服务：参考文件有问题就在 fork 之前拒绝（零转录、零 fork）；没问题把规范化路径经 --inputs-json 交给 runner", async () => {
  const repo = makeSourceRepo();
  const runDir = join(freshDir("dispatch-runs"), "runs");
  const { calls, spawnFn } = fakeSpawn();
  const base = { agentId: "coder_low", prompt: "draw", registryPath: join(repo, "agents.json"), runDir, cwd: repo, spawnFn, readOnly: true };

  await assert.rejects(dispatchRun({ ...base, inputs: ["ref/nope.png"] }), refusal("dispatch_input_not_found"));
  await assert.rejects(dispatchRun({ ...base, inputs: ["../x.png"] }), refusal("dispatch_input_outside_repo"));
  await assert.rejects(dispatchRun({ ...base, readOnly: false, inputs: ["ref/style.png"] }), refusal("dispatch_inputs_read_only_required"));
  await assert.rejects(
    dispatchRun({ ...base, readOnly: false, inputs: ["ref/style.png"], delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] } }),
    refusal("dispatch_inputs_delivery_conflict"),
  );
  assert.equal(calls.length, 0, "零 fork");
  noSideEffects(repo, runDir);

  const accepted = await dispatchRun({ ...base, inputs: [join("ref", "style.png"), join(repo, "ref", "sub", "face.png"), "ref/style.png"] });
  assert.equal(accepted.accepted, true);
  assert.equal(calls.length, 1);
  const argv = calls[0].args;
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--inputs-json") + 1]), ["ref/style.png", "ref/sub/face.png"]);

  const plain = fakeSpawn();
  await dispatchRun({ ...base, spawnFn: plain.spawnFn });
  assert.equal(plain.calls[0].args.includes("--inputs-json"), false, "没带输入 argv 不变");
});

test("CLI 旗标：--input 可重复，收齐为数组；每个 --input 缺值都直接报错不抛 TypeError；没给就是 undefined", () => {
  assert.deepEqual(resolveInputFlag(parseOptions(["--read-only", "--input", "a.png", "--input", "b/c.png", "--prompt", "x"])), ["a.png", "b/c.png"]);
  assert.deepEqual(resolveInputFlag(parseOptions(["--input", "only.png"])), ["only.png"]);
  assert.equal(resolveInputFlag(parseOptions(["--read-only"])), undefined);
  for (const bad of [
    ["--input"],
    ["--input", "--prompt-file", "x"],
    ["--input", "--input", "a.png"],
    ["--input", "a.png", "--input"],
    ["--input", ""],
  ]) {
    assert.throws(
      () => parseOptions(bad),
      (err) => err instanceof Error && err.name !== "TypeError" && /--input needs a file path/.test(err.message),
      `argv ${JSON.stringify(bad)} 报缺值错且绝不抛 TypeError`,
    );
  }
});

test("第 323 批审查收口：RunManager.start 记下 inputs 到 run.started；同 run 重放重验、重拷与重注合同说明，文件缺失在起跑前拒绝", async () => {
  const repo = makeSourceRepo();
  const runDir = join(freshDir("resume-runs"), "runs");
  const spawns = [];
  const backend = {
    supportsRoleContract: true,
    replayByRespawn: true,
    validateAgentPolicy() {},
    async preflightInvocation() {},
    async spawn(agent, task) {
      spawns.push({ cwd: agent.cwd, roleContract: task.roleContract });
      return {
        backend: "process",
        backendSessionId: "proc_1",
        async *events() {
          // 首轮模拟崩溃：一直没发 done
          await new Promise(() => {});
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  const manager = makeManager(repo, runDir, backend);
  await manager.start("coder_low", {
    prompt: "draw", runId: "run_resume_inputs", readOnly: true, inputs: ["ref/style.png", "assets/logo.png"],
  });
  // 转录里持久记下了 run.started.inputs。
  const transcriptPath = join(runDir, "projects", readdirSync(join(runDir, "projects"))[0], "run_resume_inputs.jsonl");
  const startedLine = readFileSync(transcriptPath, "utf8")
    .trim().split("\n").map((line) => JSON.parse(line)).find((e) => e.type === "run.started");
  assert.deepEqual(startedLine.inputs, ["ref/style.png", "assets/logo.png"]);

  // 删掉克隆里的 .wao-inputs 模拟崩溃后重建/复原，同一 run 重放要按源仓重拷并重注合同说明。
  const clone = join(repo, ".wao-worktrees", "run_resume_inputs");
  rmSync(join(clone, ".wao-inputs"), { recursive: true, force: true });
  const spawnedOk = {
    supportsRoleContract: true,
    replayByRespawn: true,
    validateAgentPolicy() {},
    async preflightInvocation() {},
    async spawn(agent, task) {
      spawns.push({ cwd: agent.cwd, roleContract: task.roleContract });
      return {
        backend: "process",
        backendSessionId: "proc_2",
        async *events() { yield { kind: "done", reason: "completed" }; },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
  const resumeMgr = makeManager(repo, runDir, spawnedOk);
  const resumedRun = await resumeMgr.resume("run_resume_inputs", { registry: "x", waitTimeout: 5000 });
  assert.equal(spawns.length, 2);
  assert.match(spawns[1].roleContract, /\.wao-inputs\/ref\/style\.png, \.wao-inputs\/assets\/logo\.png/, "重放重注参考文件说明");
  assert.equal(readFileSync(join(clone, ".wao-inputs", "ref", "style.png"), "utf8"), "fake-png-bytes-1");
  await resumedRun.waitForCompletion({});

  // 若源仓参考文件已删除：另一条待重放 run 在起 worker 前具名拒绝。
  await manager.start("coder_low", {
    prompt: "draw2", runId: "run_resume_missing_input", readOnly: true, inputs: ["ref/style.png"],
  });
  rmSync(join(repo, "ref", "style.png"));
  const badSpawns = [];
  const failResumeMgr = makeManager(repo, runDir, { ...spawnedOk, async spawn(a, t) { badSpawns.push([a, t]); } });
  await assert.rejects(
    failResumeMgr.resume("run_resume_missing_input", { registry: "x", waitTimeout: 5000 }),
    refusal("dispatch_input_not_found"),
  );
  assert.equal(badSpawns.length, 0, "重放文件缺失不起 worker");
});

test("第 323 批审查收口：只读谱系续接重建克隆时按源仓重拷 .wao-inputs/ 并传 --inputs-json；文件缺失/校验不过按 inputs_unavailable 在起 worker 前拒绝", async () => {
  const repo = makeSourceRepo();
  const runDir = join(freshDir("cont-runs"), "runs");
  const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  const regDoc = {
    agents: {
      coder_low: { backend: "claude-code", cwd: repo },
    },
  };
  const registry = registryFromDoc(regDoc, loadLanesConfig());
  const manager = new RunManager({
    config: { registry: "x", runDir, pollInterval: 5, waitTimeout: 5000, timeout: 5000, retries: 0, defaultIsolation: "none" },
    backendFor: () => ({
      supportsRoleContract: true,
      supportsSessionReuse: true,
      validateAgentPolicy() {},
      async preflightInvocation() {},
      async spawn(agent, task) {
        return {
          backend: "claude-code",
          backendSessionId: "11111111-2222-4333-8444-555555555555",
          async *events() {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "ok" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    }),
    userEnvReader: async () => ({}),
    createReadOnlyCloneFn: emulatedClone,
  });
  const rootRunId = "run_20261217190000000rocont01";
  const root = await manager.start("coder_low", {
    prompt: "draw ro root",
    runId: rootRunId,
    registryHandle: registry,
    readOnly: true,
    inputs: ["ref/style.png", "assets/logo.png"],
    sessionReuse: {
      mode: "run_lineage",
      opaqueUuid: "22222222-3333-4444-8555-666666666666",
      turn: "first",
    },
  });
  await root.waitForCompletion({});
  const rootTranscript = join(runDir, "projects", readdirSync(join(runDir, "projects"))[0], `${rootRunId}.jsonl`);
  // 补写只读根必需的 background_submitted / session_reuse 谱系事件（模拟 dispatchRun 写入）。
  const existingLines = readFileSync(rootTranscript, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lastSeq = Math.max(...existingLines.map((e) => e.seq ?? 0));
  const prefix = [
    JSON.stringify({ type: "run.background_submitted", runId: rootRunId, agentId: "coder_low", seq: lastSeq + 1, ts: new Date().toISOString(), background: true, cwd: repo, scorecardConfigured: false, deliveryRequested: false }),
    JSON.stringify({ type: "run.session_reuse", runId: rootRunId, agentId: "coder_low", seq: lastSeq + 2, ts: new Date().toISOString(), mode: "run_lineage", turn: "first", rootRunId }),
  ];
  writeFileSync(rootTranscript, `${[...existingLines.map((e) => JSON.stringify(e)), ...prefix].join("\n")}\n`);
  const clonePath = join(repo, ".wao-worktrees", rootRunId);
  assert.equal(existsSync(clonePath), false, "根结束时私有克隆已按只读策略释放");
  assert.equal(baseCommit.length, 40);

  // 验证共享复验函数对合法/缺席/非只读/缺失文件的行为。
  assert.deepEqual(validatePersistedDispatchInputs(undefined, { sourceRoot: repo, readOnly: true }), []);
  assert.deepEqual(validatePersistedDispatchInputs(["ref/style.png"], { sourceRoot: repo, readOnly: true }), ["ref/style.png"]);
  assert.throws(() => validatePersistedDispatchInputs(["ref/style.png"], { sourceRoot: repo, readOnly: false }), refusal("dispatch_inputs_read_only_required"));
  assert.throws(() => validatePersistedDispatchInputs([], { sourceRoot: repo, readOnly: true }), refusal("dispatch_input_invalid"));

  // 1) 续接时重建私有克隆并重拷 .wao-inputs/，runnerArgs 带回 --inputs-json。
  const launches = [];
  const continued = await continueRunService({
    parentRunId: rootRunId,
    prompt: "draw one more",
    runDir,
    registryPath: join(repo, "agents.json"),
    registry,
    authorizedWorkspaceRoot: repo,
    userEnvReader: async () => ({}),
    backendFor: () => ({
      supportsRoleContract: true,
      supportsSessionReuse: true,
      validateAgentPolicy() {},
      canResumeWithRecoveredSessionId: () => true,
    }),
    privateCloneCreateFn: async (srcRoot, cloneName) => emulatedClone(srcRoot, cloneName),
    launchRunnerFn: async (opts) => {
      launches.push(opts);
      return { outcome: "started" };
    },
  });
  assert.equal(continued.accepted, true);
  assert.equal(launches.length, 1);
  const args = launches[0].args;
  assert.deepEqual(JSON.parse(args[args.indexOf("--inputs-json") + 1]), ["ref/style.png", "assets/logo.png"]);
  assert.equal(readFileSync(join(clonePath, ".wao-inputs", "ref", "style.png"), "utf8"), "fake-png-bytes-1");
  assert.equal(readFileSync(join(clonePath, ".wao-inputs", "assets", "logo.png"), "utf8"), "fake-png-bytes-3");

  // 2) 源仓参考文件被删掉：在起 worker 之前按 inputs_unavailable 拒绝，零启动。
  const root2Id = "run_20261217190000000rocont02";
  const root2 = await manager.start("coder_low", {
    prompt: "draw ro root 2",
    runId: root2Id,
    registryHandle: registry,
    readOnly: true,
    inputs: ["ref/sub/face.png"],
    sessionReuse: {
      mode: "run_lineage",
      opaqueUuid: "33333333-4444-4555-8666-777777777777",
      turn: "first",
    },
  });
  await root2.waitForCompletion({});
  const root2Transcript = join(runDir, "projects", readdirSync(join(runDir, "projects"))[0], `${root2Id}.jsonl`);
  const existing2 = readFileSync(root2Transcript, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const seq2 = Math.max(...existing2.map((e) => e.seq ?? 0));
  writeFileSync(root2Transcript, `${[
    ...existing2,
    { type: "run.background_submitted", runId: root2Id, agentId: "coder_low", seq: seq2 + 1, ts: new Date().toISOString(), background: true, cwd: repo, scorecardConfigured: false, deliveryRequested: false },
    { type: "run.session_reuse", runId: root2Id, agentId: "coder_low", seq: seq2 + 2, ts: new Date().toISOString(), mode: "run_lineage", turn: "first", rootRunId: root2Id },
  ].map((e) => JSON.stringify(e)).join("\n")}\n`);
  rmSync(join(repo, "ref", "sub", "face.png"));
  const launches2 = [];
  const refused = await continueRunService({
    parentRunId: root2Id,
    prompt: "try continue after delete",
    runDir,
    registryPath: join(repo, "agents.json"),
    registry,
    authorizedWorkspaceRoot: repo,
    userEnvReader: async () => ({}),
    backendFor: () => ({
      supportsRoleContract: true,
      supportsSessionReuse: true,
      validateAgentPolicy() {},
      canResumeWithRecoveredSessionId: () => true,
    }),
    launchRunnerFn: async (opts) => {
      launches2.push(opts);
      return { outcome: "started" };
    },
  });
  assert.equal(refused.accepted, false);
  assert.equal(refused.rejectionReason, "inputs_unavailable");
  assert.equal(launches2.length, 0, "缺失参考文件时不起 worker");
});
