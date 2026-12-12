// test/delivery/b165-runsCorrectCliFlags.test.js
//
// 第 165 批（TD-394）: CLI `wao runs correct` — the boolean flag and its
// conditional companion.
//   - `--stop-then-continue` is a VALUE-LESS boolean flag; repeated use is
//     refused, and it never swallows the next word;
//   - `--observed-seq N` must be a non-negative integer; it is REQUIRED when
//     `--stop-then-continue` is present (checked in the CLI before any side
//     effect);
//   - the CLI threads the same backend/registry/lane-table/cert wiring as
//     `runs continue` and surfaces the four additive receipt fields;
//   - the stop path passes the same nested-dispatch gate as `runs continue`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runsCommand } from "../../src/commands/runs.js";
import { proveWorkspaceRoot } from "../../src/application/workspaceBinding.js";

const RUN = "run_b165_cli_parent";
const AGENT = "coder_hq";

function git(args, cwd) {
  return String(execSync("git " + args, { cwd, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] })).trim();
}
function makeRepo() {
  const repo = mkdtempSync(join(tmpdir(), "wao-b165-cli-repo-"));
  git("init -b main", repo);
  git("config user.email t@t.com", repo);
  git("config user.name T", repo);
  writeFileSync(join(repo, "README.md"), "# base\n", "utf8");
  git("add -A", repo);
  git("commit -m base", repo);
  return repo;
}
function makeConfig(dir, repo, correctRunFn) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents: { [AGENT]: { backend: "claude-code", cwd: repo } } }), "utf8");
  return {
    registry: registryPath,
    runDir: join(dir, "runs"),
    waitTimeout: 1000,
    pollInterval: 10,
    ...(correctRunFn ? { correctRunFn } : {}),
  };
}
function writePrompt(dir, text = "add the missing test") {
  const p = join(dir, "prompt.txt");
  writeFileSync(p, text, "utf8");
  return p;
}
async function runCli(fn) {
  const logs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.error = () => {};
  try {
    await fn();
    return { error: null, exitCode: process.exitCode ?? 0, out: logs.join("\n") };
  } catch (e) {
    return { error: e, exitCode: process.exitCode ?? 0, out: logs.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = 0;
  }
}
function stub(result) {
  const calls = [];
  const fn = async (input) => { calls.push(input); return result; };
  return { fn, calls };
}
function baseResult(extra = {}) {
  return {
    runId: RUN, correctionId: "fix-1", outcome: "queued", reason: null,
    stop: null, childRunId: null, continueRejectionReason: null, stopThenContinue: null,
    ...extra,
  };
}

test("B165-CLI-1: --stop-then-continue without --observed-seq is refused before the service", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  const svc = stub(baseResult());
  try {
    const promptFile = writePrompt(dir);
    const r = await runCli(() => runsCommand(
      ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo, "--stop-then-continue"],
      makeConfig(dir, repo), { correctRunFn: svc.fn },
    ));
    assert.ok(r.error);
    assert.match(r.error.message, /--stop-then-continue requires --observed-seq/);
    assert.equal(svc.calls.length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-CLI-2: --observed-seq must be a non-negative integer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  const svc = stub(baseResult());
  try {
    const promptFile = writePrompt(dir);
    for (const bad of ["abc", "-1", "1.5", ""]) {
      const r = await runCli(() => runsCommand(
        ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo,
          "--stop-then-continue", "--observed-seq", bad],
        makeConfig(dir, repo), { correctRunFn: svc.fn },
      ));
      assert.ok(r.error, `observed-seq=${JSON.stringify(bad)} 必须被拒`);
      assert.equal(svc.calls.length, 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-CLI-3: the boolean flag does not swallow the positional and threads the continuation wiring", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  const svc = stub(baseResult({
    outcome: "continued", stop: { requested: true, verified: true, refusal: null },
    childRunId: "run_b165_child", stopThenContinue: "performed",
  }));
  try {
    const promptFile = writePrompt(dir);
    const config = makeConfig(dir, repo);
    const altRegistry = join(dir, "alt-agents.json");
    writeFileSync(altRegistry, JSON.stringify({ agents: { [AGENT]: { backend: "claude-code", cwd: repo } } }), "utf8");
    const r = await runCli(() => runsCommand(
      ["correct", "--stop-then-continue", RUN, "--observed-seq", "12", "--correction-id", "fix-1",
        "--prompt-file", promptFile, "--cwd", repo, "--registry", altRegistry, "--format", "json"],
      config, { correctRunFn: svc.fn },
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 0);
    const parsed = JSON.parse(r.out);
    assert.deepEqual(parsed, {
      runId: RUN, correctionId: "fix-1", outcome: "continued", reason: null,
      stop: { requested: true, verified: true, refusal: null },
      childRunId: "run_b165_child", continueRejectionReason: null, stopThenContinue: "performed",
    });
    assert.equal(svc.calls.length, 1);
    const call = svc.calls[0];
    assert.equal(call.runId, RUN);
    assert.equal(call.stopThenContinue, true);
    assert.equal(call.observedSeq, 12);
    assert.equal(call.authorizedWorkspaceRoot, proveWorkspaceRoot(repo).root);
    assert.equal(call.registryPath, altRegistry, "--registry 与 runs continue 同义");
    assert.equal(call.globalWaitTimeout, config.waitTimeout);
    assert.equal(call.requireCertified, false);
    assert.equal(typeof call.registry?.lanesDoc, "object", "第 266 批：入口合成的句柄带着本次请求的车道表");
    assert.equal(typeof call.backendFor, "function");
    assert.equal(typeof call.continueOptions.prepareCall, "function");
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-CLI-4: stopped_not_continued is exit 1 and prints the truthful receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  const svc = stub(baseResult({
    outcome: "stopped_not_continued", reason: null,
    stop: { requested: true, verified: true, refusal: null },
    continueRejectionReason: "busy", stopThenContinue: "performed",
  }));
  try {
    const promptFile = writePrompt(dir);
    const r = await runCli(() => runsCommand(
      ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo,
        "--stop-then-continue", "--observed-seq", "0"],
      makeConfig(dir, repo), { correctRunFn: svc.fn },
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    assert.match(r.out, /Outcome: stopped_not_continued/);
    assert.match(r.out, /Stop: requested, verified/);
    assert.match(r.out, /Continuation refused: busy/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-CLI-7: stop refusal nextStep — stop_refused for a refused stop, terminal_run for an already-terminal run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  try {
    const promptFile = writePrompt(dir);
    const refused = stub(baseResult({
      outcome: "rejected", reason: "not_correctable",
      stop: { requested: true, verified: false, refusal: "observation_stale" },
      stopThenContinue: "performed",
    }));
    const r1 = await runCli(() => runsCommand(
      ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo,
        "--stop-then-continue", "--observed-seq", "0", "--format", "json"],
      makeConfig(dir, repo), { correctRunFn: refused.fn },
    ));
    const p1 = JSON.parse(r1.out);
    assert.equal(r1.exitCode, 1);
    assert.match(p1.nextStep, /The stop was refused \(observation_stale\); see stop\.refusal/);
    assert.doesNotMatch(p1.nextStep, /no in-flight correction channel/);

    const terminal = stub(baseResult({
      outcome: "rejected", reason: "terminal_run",
      stop: { requested: true, verified: false, refusal: "terminal" },
      stopThenContinue: null,
    }));
    const r2 = await runCli(() => runsCommand(
      ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo,
        "--stop-then-continue", "--observed-seq", "0", "--format", "json"],
      makeConfig(dir, repo), { correctRunFn: terminal.fn },
    ));
    const p2 = JSON.parse(r2.out);
    assert.equal(p2.stopThenContinue, null);
    assert.match(p2.nextStep, /wao runs continue/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-CLI-6: a preflight-refused stop-then-continue says the run was NOT stopped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  const svc = stub(baseResult({
    outcome: "rejected", reason: "not_correctable", stopThenContinue: "refused_before_stop",
    continueRejectionReason: "not_continuable",
  }));
  try {
    const promptFile = writePrompt(dir);
    const r = await runCli(() => runsCommand(
      ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo,
        "--stop-then-continue", "--observed-seq", "0", "--format", "json"],
      makeConfig(dir, repo), { correctRunFn: svc.fn },
    ));
    assert.equal(r.error, null);
    assert.equal(r.exitCode, 1);
    const parsed = JSON.parse(r.out);
    assert.equal(parsed.stopThenContinue, "refused_before_stop");
    assert.equal(parsed.continueRejectionReason, "not_continuable");
    assert.match(parsed.nextStep, /Continuation eligibility was refused \(not_continuable\)/);
    assert.match(parsed.nextStep, /NOT stopped/);
  } finally { rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }); }
});

test("B165-CLI-5: the stop path passes the same nested-dispatch gate as runs continue", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b165-cli-"));
  const repo = makeRepo();
  const svc = stub(baseResult());
  const savedWorker = process.env.WAO_IN_WORKER;
  const savedBypass = process.env.WAO_ALLOW_NESTED_DISPATCH;
  process.env.WAO_IN_WORKER = "1";
  delete process.env.WAO_ALLOW_NESTED_DISPATCH;
  try {
    const promptFile = writePrompt(dir);
    const r = await runCli(() => runsCommand(
      ["correct", RUN, "--correction-id", "fix-1", "--prompt-file", promptFile, "--cwd", repo,
        "--stop-then-continue", "--observed-seq", "0"],
      makeConfig(dir, repo), { correctRunFn: svc.fn },
    ));
    assert.ok(r.error);
    assert.match(r.error.message, /nested dispatch refused/);
    assert.equal(svc.calls.length, 0);
  } finally {
    if (savedWorker === undefined) delete process.env.WAO_IN_WORKER; else process.env.WAO_IN_WORKER = savedWorker;
    if (savedBypass === undefined) delete process.env.WAO_ALLOW_NESTED_DISPATCH; else process.env.WAO_ALLOW_NESTED_DISPATCH = savedBypass;
    rmSync(dir, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true });
  }
});
