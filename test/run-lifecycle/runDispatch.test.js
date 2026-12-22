// test/runDispatch.test.js
//
// M9-2A: shared background run dispatch application service — TDD tests.
//
// Proves that CLI background dispatch logic is extracted into a shared,
// argv-free, console-free, MCP-free application service that owns:
//   - runId validation (isValidRunId SSOT, before any file write or fork)
//   - transcript creation + initial durable facts (background_submitted → pending)
//   - rejected (terminal transcript) → structured result, no fork
//   - accepted → detached runner spawn (exactly once, full argv, detached/ignore/unref)
//   - requireCertified actually propagated (no longer silently ignored on background path)
//   - no console output, no commands/mcp imports

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync, fstatSync, readFileSync } from "node:fs";
import { resolveTranscriptPath } from "../../src/projectBuckets.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { readTranscript, findState, findLatest } from "../../src/transcript.js";
import { dispatchRun as dispatchRunService, PROVIDER_SESSION_ROUTING, ModelOverrideConflictError } from "../../src/application/runDispatch.js";
import { registryFromDoc } from "../../src/registry.js";
import { loadLanesConfig } from "../../src/dispatchResolution.js";
import { getRunDelivery } from "../../src/application/runDelivery.js";

// ===== Helpers =====

// 第 266 批：执行链接**注册表句柄**（入口合成一次往下传；服务不再读盘）。测试入口=
// 本包装器：把"盘上路径"用同一个合成器（registryFromDoc）换成句柄，调用形状与断言
// 不变。车道表取本安装表——与改前"缺省读本安装 config/lanes.json"同一份（真实
// runner 侧的 --lanes-merge 哈希因此逐字不变）。
const dispatchRun = (input) => dispatchRunService(
  input.registryPath && !input.registry
    ? { ...input, registry: registryFromDoc(JSON.parse(readFileSync(input.registryPath, "utf8")), loadLanesConfig()) }
    : input,
);

function makeRegistry(dir, agents) {
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({ agents }), "utf8");
  return registryPath;
}

function makeSummary(runDir, workers) {
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "reliability-summary.json"), JSON.stringify({ workers }), "utf8");
  return runDir;
}

// 谱系 workspace 要过与 run_continue 同一个 Git 顶层证明（决定 0133）：续修谱系根的
// 用例需要一个真 Git 仓作为绑定工作区。
function initGitRepo(dir) {
  const run = (cmd) => execSync(cmd, { cwd: dir, stdio: "pipe" });
  run("git init");
  run("git config user.email t@t.com");
  run("git config user.name T");
  writeFileSync(join(dir, "README.md"), "# t\n", "utf8");
  run("git add -A");
  run("git commit -m init");
}
function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// Fake spawn: records the call and returns a detached-like handle.
function makeFakeSpawn() {
  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    const call = { cmd, args, opts, stdinText: null, stdinEnded: false };
    calls.push(call);
    return {
      unref() {},
      // 提示词经 stdin 交给 runner：记下写入的内容。
      stdin: {
        once() {},
        end(text, cb) { call.stdinText = String(text ?? ""); call.stdinEnded = true; cb?.(); },
      },
    };
  };
  return { fakeSpawn, calls };
}

// ===== Tests =====

// ---------------------------------------------------------------------
// M9-2A-01: accepted dispatch writes background_submitted + pending before returning,
//           spawns exactly once with detached/ignore/unref semantics.
// ---------------------------------------------------------------------

test("M9-2A-01: accepted dispatch writes initial durable facts and spawns detached runner once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-01-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = join(dir, "runs");

    const result = await dispatchRun({
      agentId: "coder_low",
      prompt: "do the task",
      registryPath,
      runDir,
      spawnFn: fakeSpawn,
    });

    assert.equal(result.accepted, true, "dispatch accepted");
    assert.ok(result.runId, "runId returned");
    assert.equal(result.state, "pending", "state is pending");

    // Transcript must already be readable and contain the initial durable facts.
    const transcriptPath = resolveTranscriptPath(runDir, result.runId);
    assert.ok(existsSync(transcriptPath), "transcript file exists before spawn returns");
    const events = await readTranscript(transcriptPath);
    const submitted = findLatest(events, "run.background_submitted");
    const stateChange = events.find((e) => e.type === "run.state_change" && e.to === "pending");
    assert.ok(submitted, "background_submitted written");
    assert.ok(stateChange, "pending state_change written");
    assert.equal(stateChange.reason, "background_spawned", "pending reason is background_spawned");

    // Spawn exactly once, detached; stdin carries the prompt, stdout ignored;
    // stderr 是打开的 .runner-<runId>.stderr fd（TD-341 第 89 批 A），派发侧在
    // spawn 之后已关闭自己的句柄。
    assert.equal(calls.length, 1, "spawn called exactly once");
    const { opts: spawnOpts } = calls[0];
    assert.equal(spawnOpts.detached, true, "detached:true");
    assert.equal(spawnOpts.stdio[0], "pipe", "stdin pipe");
    assert.equal(spawnOpts.stdio[1], "ignore", "stdout ignore");
    assert.equal(typeof spawnOpts.stdio[2], "number", "stderr 是打开的 fd（.runner-<runId>.stderr）");
    assert.ok(existsSync(join(runDir, `.runner-${result.runId}.stderr`)), "stderr 证据文件已在 runDir 创建");
    let fdClosed = false;
    try { fstatSync(spawnOpts.stdio[2]); } catch { fdClosed = true; }
    assert.ok(fdClosed, "父进程在 spawn 之后关闭了自己的 fd");
    assert.equal(calls[0].stdinText, "do the task", "prompt written to the runner's stdin");
    assert.equal(calls[0].stdinEnded, true, "stdin closed after the prompt");
    // unref must be called — fakeSpawn returns an object with unref; verify no throw.
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// TD-341（第 89 批 A）：runner stderr 落每运行文件——spawn 传 fd、父进程关闭、
// 打开失败退回 ignore（不阻止派发）。
// ---------------------------------------------------------------------

test("TD-341-A: 打开失败 → stdio[2] 退回 \"ignore\"，派发照常接受", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td341a-fb-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const result = await dispatchRun({
      agentId: "coder_low",
      prompt: "task",
      registryPath,
      runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
      openRunnerStderrFn: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
    });
    assert.equal(result.accepted, true, "打开失败不阻止派发");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].opts.stdio[2], "ignore", "退回 ignore");
  } finally {
    cleanupDir(dir);
  }
});

test("TD-341-A: spawn 抛错时父进程也关闭 fd（不泄漏句柄）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-td341a-th-"));
  const seenFds = [];
  const throwingSpawn = (_cmd, _args, opts) => {
    seenFds.push(opts.stdio[2]);
    throw new Error("spawn boom");
  };
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    await assert.rejects(
      () => dispatchRun({
        agentId: "coder_low",
        prompt: "task",
        registryPath,
        runDir: join(dir, "runs"),
        spawnFn: throwingSpawn,
      }),
      /spawn boom/,
    );
    assert.equal(seenFds.length, 1);
    assert.equal(typeof seenFds[0], "number", "spawn 看到的是 fd");
    let fdClosed = false;
    try { fstatSync(seenFds[0]); } catch { fdClosed = true; }
    assert.ok(fdClosed, "spawn 抛错路径父进程同样关闭了自己的 fd");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-02: spawn argv is complete — agentId, prompt, run-dir, run-id, registry, timeouts.
// ---------------------------------------------------------------------

test("M9-2A-02: spawn argv carries all required background runner params", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-02-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = join(dir, "runs");

    await dispatchRun({
      agentId: "coder_low",
      prompt: "task content",
      registryPath,
      runDir,
      waitTimeout: 90000,
      pollInterval: 2000,
      cwd: dir,
      spawnFn: fakeSpawn,
    });

    assert.equal(calls.length, 1);
    const argv = calls[0].args;
    // Must include runner path, agentId, prompt, run-dir, run-id, registry, timeouts.
    assert.ok(argv.includes("coder_low"), "argv has agentId");
    assert.ok(argv.includes("--prompt-stdin"), "argv says the prompt comes over stdin");
    assert.equal(argv[argv.indexOf("--prompt-stdin") + 1],
      createHash("sha256").update("task content", "utf8").digest("hex"),
      "the flag carries the prompt's sha256 so the runner can detect a truncated handoff");
    assert.ok(!argv.includes("task content"), "prompt is not on the runner's command line");
    assert.equal(calls[0].stdinText, "task content", "prompt delivered over stdin");
    assert.ok(argv.includes("--run-dir"), "argv has --run-dir");
    assert.ok(argv.includes(runDir), "argv has runDir value");
    assert.ok(argv.includes("--run-id"), "argv has --run-id");
    assert.ok(argv.includes("--registry"), "argv has --registry");
    assert.ok(argv.includes(registryPath), "argv has registry path");
    assert.ok(argv.includes("--wait-timeout"), "argv has --wait-timeout");
    assert.ok(argv.includes("90000"), "argv has waitTimeout value");
    assert.ok(argv.includes("--poll-interval"), "argv has --poll-interval");
    assert.ok(argv.includes("--cwd"), "argv has --cwd");
    // requireCertified defaults to false → flag must NOT appear when unset.
    assert.ok(!argv.includes("--require-certified"), "no --require-certified when requireCertified is false/default");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-02b: requireCertified:true → argv carries --require-certified.
//            Locks the flag into the runner argv so M9-2A-07's gate proof
//            rests on a verified propagation path, not an assumption.
// ---------------------------------------------------------------------

test("M9-2A-02b: requireCertified:true adds --require-certified to runner argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-02b-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");

    await dispatchRun({
      agentId: "coder_low",
      prompt: "x",
      registryPath,
      runDir,
      requireCertified: true,
      spawnFn: fakeSpawn,
    });

    assert.equal(calls.length, 1);
    assert.ok(calls[0].args.includes("--require-certified"),
      "argv contains --require-certified when requireCertified:true");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-03: terminal transcript → pending rejected, spawn count 0, structured rejection.
// ---------------------------------------------------------------------

test("M9-2A-03: existing terminal transcript rejects pending, no spawn, structured result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-03-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir },
    });
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const runId = "run_preexist_terminal";
    // Pre-seed a terminal transcript so transitionState(null,pending) is rejected.
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId: "coder_low" });
    await t.transitionState(null, "pending", "seed");
    await t.transitionState("pending", "failed", "seed_terminal");

    const result = await dispatchRun({
      agentId: "coder_low",
      prompt: "x",
      registryPath,
      runDir,
      runId,
      spawnFn: fakeSpawn,
    });

    assert.equal(result.accepted, false, "rejected");
    assert.equal(result.runId, runId, "runId echoed");
    assert.ok(result.state, "terminal state reported");
    assert.equal(calls.length, 0, "no spawn when pending rejected");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-04: malicious/path-type/blank runId rejected before file write or spawn.
// ---------------------------------------------------------------------

test("M9-2A-04: malicious runId rejected before any file write or spawn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-04-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");

    const badIds = ["../escape", "run&injected", "run space", "run;rm", "", "run/path", ".hidden", "-dash"];
    for (const bad of badIds) {
      const before = existsSync(runDir) ? runDir : null;
      let threw = false;
      try {
        await dispatchRun({
          agentId: "coder_low",
          prompt: "x",
          registryPath,
          runDir,
          runId: bad,
          spawnFn: fakeSpawn,
        });
      } catch {
        threw = true;
      }
      assert.ok(threw, `malicious runId ${JSON.stringify(bad)} must throw`);
    }
    assert.equal(calls.length, 0, "no spawn for any malicious runId");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-05: missing/invalid input throws, writes no transcript, spawns nothing.
// ---------------------------------------------------------------------

test("M9-2A-05: missing agentId/prompt throws before any side effect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-05-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");

    // missing agentId
    await assert.rejects(() => dispatchRun({ prompt: "x", registryPath, runDir, spawnFn: fakeSpawn }));
    // missing prompt
    await assert.rejects(() => dispatchRun({ agentId: "coder_low", registryPath, runDir, spawnFn: fakeSpawn }));
    // missing registryPath
    await assert.rejects(() => dispatchRun({ agentId: "coder_low", prompt: "x", runDir, spawnFn: fakeSpawn }));
    // missing runDir
    await assert.rejects(() => dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, spawnFn: fakeSpawn }));

    assert.equal(calls.length, 0, "no spawn for invalid input");
    // runDir should not have been created with any transcript.
    if (existsSync(runDir)) {
      const files = readdirSafe(runDir);
      assert.equal(files.filter((f) => f.endsWith(".jsonl")).length, 0, "no transcript written");
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-06: service does not write to console.
// ---------------------------------------------------------------------

test("M9-2A-06: dispatchRun does not write to console", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-06-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    const logs = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => { logs.push(["log", ...a]); };
    console.error = (...a) => { logs.push(["err", ...a]); };
    try {
      await dispatchRun({
        agentId: "coder_low",
        prompt: "x",
        registryPath,
        runDir,
        spawnFn: fakeSpawn,
      });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assert.equal(logs.length, 0, "service must not write to console.log/error");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-07: requireCertified propagated — uncertified worker fails at the
//           certification gate (not at a later binary/spawn failure).
//           The test proves the flag reaches RunManager by asserting the
//           SPECIFIC failure cause: run.error.phase === "certification-gate",
//           terminal reason === "certification_gate", and the run never entered
//           submitted/running. A nonexistent binary alone cannot explain this —
//           if requireCertified were silently dropped, the worker would proceed
//           past the gate and fail later with a spawn/start error instead.
// ---------------------------------------------------------------------

test("M9-2A-07: requireCertified propagated — fails at certification-gate, never submitted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m92a-07-"));
  try {
    const registryPath = makeRegistry(dir, {
      uncertified_worker: {
        backend: "claude-code",
        binary: "definitely-nonexistent-binary-m92a-07",
        cwd: dir,
      },
    });
    const runDir = join(dir, "runs");
    // Fresh summary that does NOT include uncertified_worker → gate must reject.
    makeSummary(runDir, { other_worker: { status: "certified" } });

    const result = await dispatchRun({
      agentId: "uncertified_worker",
      prompt: "x",
      registryPath,
      runDir,
      requireCertified: true,
    });

    const transcriptPath = resolveTranscriptPath(runDir, result.runId);
    let events = [];
    for (let i = 0; i < 80; i += 1) {
      if (existsSync(transcriptPath)) {
        events = await readTranscript(transcriptPath);
        // Poll ONLY on the explicit terminal run.state_change the assertions
        // below require. findState() would report "failed" on a bare run.error
        // (legacy fallback), which can be observed in the window AFTER the
        // runner appends run.error(phase certification-gate) but BEFORE the
        // subsequent run.state_change → failed is durable — breaking there
        // reads a transcript whose failedChange is still absent.
        const explicitTerminal = events.some(
          (e) => e.type === "run.state_change" && ["failed", "completed", "aborted", "timed_out"].includes(e.to),
        );
        if (explicitTerminal) break;
      }
      await new Promise((r) => setTimeout(r, 150));
    }

    // Terminal state is failed.
    assert.equal(findState(events), "failed", "uncertified worker reaches failed terminal");

    // The failure must be at the certification gate specifically — this is what
    // proves requireCertified reached RunManager. A dropped flag would let the
    // nonexistent binary fail later with phase:"start", not "certification-gate".
    const runError = findLatest(events, "run.error");
    assert.ok(runError, "a run.error event was written");
    assert.equal(runError.phase, "certification-gate",
      `failure cause is certification-gate (got phase=${JSON.stringify(runError.phase)}); ` +
      `if this is "start" or absent, requireCertified was silently dropped`);

    // The failed transition must carry the certification_gate reason.
    const failedChange = events.find(
      (e) => e.type === "run.state_change" && e.to === "failed",
    );
    assert.ok(failedChange, "failed state_change present");
    assert.equal(failedChange.reason, "certification_gate",
      `terminal reason is certification_gate (got ${JSON.stringify(failedChange.reason)})`);

    // The run must NEVER have entered submitted or running — the gate stops it
    // at pending. If a submitted/running state_change exists, the worker was
    // dispatched despite failing certification.
    const submittedOrRunning = events.filter(
      (e) => e.type === "run.state_change" && (e.to === "submitted" || e.to === "running"),
    );
    assert.equal(submittedOrRunning.length, 0,
      "never entered submitted/running — gate rejects before dispatch");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-2A-08: dependency-direction guard — src/application does not import commands/mcp/SDK/Zod.
// ---------------------------------------------------------------------

test("M9-2A-08: src/application does not import commands/, mcp/, MCP SDK, or zod", async () => {
  const { readdir, readFile } = await import("node:fs/promises");
  const appDir = join(process.cwd(), "src", "application");
  const files = (await readdir(appDir)).filter((f) => f.endsWith(".js"));
  assert.ok(files.length > 0, "src/application has .js files");
  const forbidden = /(?:from\s+['"](?:\.\.\/commands\/|.*commands\/|\.\.\/mcp\/|.*mcp\/|@modelcontextprotocol|zod))|(?:require\(\s*['"](?:@modelcontextprotocol|zod))/;
  for (const f of files) {
    const content = await readFile(join(appDir, f), "utf8");
    const importLines = content.split("\n").filter((l) => l.trim().startsWith("import") || l.trim().startsWith("export") && l.includes("from"));
    for (const line of importLines) {
      assert.ok(!forbidden.test(line), `src/application/${f} must not import commands/mcp/SDK/zod: ${line.trim()}`);
    }
  }
});

// ===== Utility =====

import { readdirSync } from "node:fs";
function readdirSafe(p) {
  try { return readdirSync(p); } catch { return []; }
}

// ===== M9-7A: delivery-capable dispatch tests =====

test("M9-7A-01: valid delivery passes through prepareDeliveryRequest, argv gets --delivery-json + --isolate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m97a-01-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const result = await dispatchRun({
      agentId: "coder_low",
      prompt: "do it",
      registryPath,
      runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
      delivery: {
        mode: "git_commit_v1",
        allowedPaths: ["src"],
        verificationCommands: ["npm test"],
      },
    });
    assert.equal(result.accepted, true);
    const argv = calls[0].args;
    // Delivery JSON passed as structured argv.
    const djIdx = argv.indexOf("--delivery-json");
    assert.ok(djIdx >= 0, "argv has --delivery-json");
    const dj = JSON.parse(argv[djIdx + 1]);
    assert.equal(dj.mode, "git_commit_v1");
    assert.deepEqual(dj.allowedPaths, ["src"]);
    // Public shape: verificationCommands (not nested verification.commands).
    assert.deepEqual(dj.verificationCommands, ["npm test"]);
    assert.ok(!dj.verification, "no internal nested verification structure");
    // Isolate forced.
    assert.ok(argv.includes("--isolate"), "argv has --isolate");
    const events = await readTranscript(resolveTranscriptPath(join(dir, "runs"), result.runId));
    const submitted = events.find((event) => event.type === "run.background_submitted");
    assert.equal(
      submitted?.deliveryRequested,
      true,
      "delivery intent is durable before the detached runner starts",
    );
    const deliveryView = await getRunDelivery({
      runId: result.runId,
      runDir: join(dir, "runs"),
    });
    assert.equal(
      deliveryView.deliveryRequested,
      true,
      "the delivery query reads the durable pre-fork intent written by dispatch",
    );
  } finally { cleanupDir(dir); }
});

test("M9-7A-02: invalid delivery rejected before transcript/fork", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m97a-02-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    // M9-7A-02 夹具用仍非法的 "src//"（TD-137④ 后 "src/" 已合法化，不能再用作非法样本）。
    // Missing mode
    await assert.rejects(() => dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
      delivery: { allowedPaths: ["src//"], verificationCommands: ["npm test"] },
    }));
    // Both commands and reason
    await assert.rejects(() => dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src//"], verificationCommands: ["npm test"], verificationUnavailableReason: "no" },
    }));
    // Neither commands nor reason
    await assert.rejects(() => dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src//"] },
    }));
    assert.equal(calls.length, 0, "no spawn for invalid delivery");
  } finally { cleanupDir(dir); }
});

test("M12-6-FR04: absolute-path verification command rejected before transcript/fork (invalid_verification_path)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m126-fr04-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  const runDir = join(dir, "runs");
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    // A statically identifiable absolute path literal must be rejected at the
    // prepareDeliveryRequest SSOT (before the registry read / spawn / transcript).
    const absoluteCommands = [
      ['"C:\\Program Files\\app\\test.exe"'],
      ["\\\\server\\share\\app\\test.exe"],
      ["/usr/local/bin/special-tool"],
    ];
    for (const verificationCommands of absoluteCommands) {
      let caught = null;
      try {
        await dispatchRun({
          agentId: "coder_low",
          prompt: "x",
          registryPath,
          runDir,
          spawnFn: fakeSpawn,
          delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands },
        });
      } catch (e) { caught = e; }
      assert.ok(caught, "absolute-path verification command must throw");
      assert.equal(caught.name, "DeliveryError", "DeliveryError type");
      assert.equal(caught.deliveryCode, "invalid_verification_path", "closed-set code");
      // The offending path literal must never enter the error message.
      for (const cmd of verificationCommands) {
        const pathPart = cmd.replace(/^["']|["']$/g, "");
        assert.ok(!caught.message.includes(pathPart), `no path echo in message: ${pathPart}`);
      }
    }
    // No spawn, no transcript written — preflight runs before any durable side effect.
    assert.equal(calls.length, 0, "no spawn for absolute-path verification");
    const files = readdirSafe(runDir);
    assert.equal(files.length, 0, "no transcript written for rejected dispatch");
  } finally {
    cleanupDir(dir);
  }
});

test("M9-7A-03: non-delivery dispatch argv unchanged (no --delivery-json, no --isolate)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m97a-03-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
    });
    const argv = calls[0].args;
    assert.ok(!argv.includes("--delivery-json"), "no --delivery-json for non-delivery");
    assert.ok(!argv.includes("--isolate"), "no --isolate for non-delivery");
  } finally { cleanupDir(dir); }
});

test("M9-7A-08: argv total length guard rejects oversized input before transcript/fork", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m97a-08-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    // Oversized scorecard rules make total argv > 24000 chars (the prompt no
    // longer counts: it goes over stdin).
    let threw = false;
    try {
      await dispatchRun({
        agentId: "coder_low", prompt: "x", scorecardRules: "x".repeat(25000), registryPath, runDir,
        spawnFn: fakeSpawn,
      });
    } catch { threw = true; }
    assert.ok(threw, "oversized argv must throw");
    assert.equal(calls.length, 0, "no spawn");
    // CRITICAL: no transcript file must exist — preflight must happen before any write.
    const files = readdirSafe(runDir);
    assert.equal(files.length, 0, "no transcript written for rejected dispatch");
  } finally { cleanupDir(dir); }
});

test("M9-7A-09: delivery with unavailableReason uses public shape in argv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m97a-09-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"),
      spawnFn: fakeSpawn,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationUnavailableReason: "no verification available" },
    });
    const argv = calls[0].args;
    const dj = JSON.parse(argv[argv.indexOf("--delivery-json") + 1]);
    assert.equal(dj.verificationUnavailableReason, "no verification available");
    assert.ok(!dj.verificationCommands, "no commands when reason provided");
    assert.ok(!dj.verification, "no internal nested structure");
  } finally { cleanupDir(dir); }
});

// M12-6 (P1-A): the server-proven frozen head is threaded internally through the
// detached-runner argv as --frozen-git-head. It is NOT a model-owned input
// (expectedGitHead stays at the MCP boundary); CLI callers that do not supply it
// are unchanged.

test("M12-6 P1-A: dispatchRun threads --frozen-git-head into runner argv (absent when omitted)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m126-p1a-argv-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    const FROZEN = "a".repeat(40);
    await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir,
      cwd: dir, spawnFn: fakeSpawn,
      frozenGitHead: FROZEN,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
    });
    const argv = calls[0].args;
    const idx = argv.indexOf("--frozen-git-head");
    assert.ok(idx >= 0, "--frozen-git-head present when threaded");
    assert.equal(argv[idx + 1], FROZEN, "frozen head value threaded verbatim");

    // Absent when not supplied (CLI preservation).
    calls.length = 0;
    await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs2"),
      spawnFn: fakeSpawn,
    });
    assert.ok(!calls[0].args.includes("--frozen-git-head"), "no --frozen-git-head when not supplied");
  } finally { cleanupDir(dir); }
});

// =====================================================================
// M12-25 (Outcome 2): providerSessionRouting — ROUTING REQUEST truth.
//
// dispatchRun exposes providerSessionRouting ∈ {not_used, first_turn_requested,
// resume_requested}, derived ONLY from the internal routing turn dispatchRun
// already selected. It describes what routing dispatch REQUESTED, never whether
// the provider accepted/resumed. It never exposes the routing mode, the opaque
// session uuid, Lead ids, workspace paths, argv, or provider payload.
// =====================================================================

// A reusable claude-code expert (sessionReuse:"lead_workspace").
function reusableClaudeAgent(dir, extra = {}) {
  return {
    backend: "claude-code",
    binary: "fake-claude",
    cwd: dir,
    model: { id: "glm-5.2" },
    sessionReuse: "lead_workspace",
    ...extra,
  };
}

// Seed a prior run transcript to a terminal state (with/without session.created).
async function seedTranscript(runDir, runId, agentId, { terminal, sessionCreated } = {}) {
  const { JsonlTranscript } = await import("../../src/transcript.js");
  const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId });
  await t.transitionState(null, "pending", "seed");
  await t.append("run.started", { backend: "claude-code" });
  if (sessionCreated) {
    await t.append("session.created", { backend: "process", backendSessionId: "proc_1" });
  }
  await t.transitionState("pending", "submitted", "seed");
  if (terminal) {
    await t.transitionState("submitted", "completed", "seed_done", {
      factEvents: [{ type: "run.completed", payload: {} }],
    });
  }
  return t;
}

test("M12-25-ROUT-0: PROVIDER_SESSION_ROUTING is the frozen closed set", () => {
  assert.ok(Object.isFrozen(PROVIDER_SESSION_ROUTING), "closed set is frozen");
  assert.deepEqual([...PROVIDER_SESSION_ROUTING], ["not_used", "first_turn_requested", "resume_requested"]);
});

test("M12-25-ROUT-1: ordinary no-reuse dispatch → providerSessionRouting not_used", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout1-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const result = await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"), spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.providerSessionRouting, "not_used", "ordinary dispatch did not request a provider session");
  } finally { cleanupDir(dir); }
});

test("M12-25-ROUT-2 自动关闭: delivery on an incapable backend (bound cwd) → providerSessionRouting not_used", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout2-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    initGitRepo(dir);
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const result = await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"), spawnFn: fakeSpawn,
      cwd: dir,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      backendFor: () => ({ supportsSessionReuse: false }),
    });
    assert.equal(result.accepted, true);
    assert.equal(result.continuable, false);
    assert.equal(result.continuableOff, "backend_unsupported");
    assert.equal(result.providerSessionRouting, "not_used", "an ordinary delivery dispatch starts a fresh backend conversation");
  } finally { cleanupDir(dir); }
});

test("M12-25-ROUT-2b 自动: delivery on a capable backend with a bound cwd → providerSessionRouting first_turn_requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout2b-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    initGitRepo(dir);
    const result = await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"), spawnFn: fakeSpawn,
      cwd: dir,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true);
    assert.equal(result.continuable, true);
    assert.equal(result.providerSessionRouting, "first_turn_requested", "auto default roots the lineage (turn:first)");
  } finally { cleanupDir(dir); }
});

test("M12-25-ROUT-3: reusable expert first turn → providerSessionRouting first_turn_requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout3-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const result = await dispatchRun({
      agentId: "researcher", prompt: "q1", registryPath, runDir: join(dir, "runs"),
      cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.providerSessionRouting, "first_turn_requested", "first turn REQUESTS a new provider session");
    // The result must not leak the opaque uuid / mode / Lead id / workspace.
    const dumped = JSON.stringify(result);
    assert.ok(!/opaqueUuid|opaqueSessionId|leadSession|mode/.test(dumped), "no routing internals leaked");
  } finally { cleanupDir(dir); }
});

test("M12-25-ROUT-4: reusable expert resume turn → providerSessionRouting resume_requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout4-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { researcher: reusableClaudeAgent(dir) });
    const runDir = join(dir, "runs");
    // Turn 1.
    const r1 = await dispatchRun({
      agentId: "researcher", prompt: "q1", registryPath, runDir,
      cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(r1.providerSessionRouting, "first_turn_requested");
    // Mark turn-1 terminal WITH session.created so turn-2 resumes.
    await seedTranscript(runDir, r1.runId, "researcher", { terminal: true, sessionCreated: true });
    // Turn 2.
    const r2 = await dispatchRun({
      agentId: "researcher", prompt: "q2", registryPath, runDir,
      cwd: dir, leadSession: "lead-A", spawnFn: fakeSpawn,
    });
    assert.equal(r2.accepted, true);
    assert.equal(r2.providerSessionRouting, "resume_requested", "resume REQUESTS resuming the provider session (not provider success)");
    assert.notEqual(r1.runId, r2.runId, "fresh runId per turn");
  } finally { cleanupDir(dir); }
});

test("M12-25-ROUT-5: an auto lineage delivery root → providerSessionRouting first_turn_requested", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout5-"));
  const { fakeSpawn } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    initGitRepo(dir);
    const result = await dispatchRun({
      agentId: "coder_low", prompt: "deliver", registryPath, runDir: join(dir, "runs"), spawnFn: fakeSpawn,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      cwd: dir, leadSession: "lead-A",
      backendFor: () => ({ supportsSessionReuse: true }),
    });
    assert.equal(result.accepted, true);
    assert.equal(result.continuable, true);
    assert.equal(result.providerSessionRouting, "first_turn_requested", "the auto lineage root REQUESTS the lineage provider session (turn:first)");
  } finally { cleanupDir(dir); }
});

test("M12-25-ROUT-6: accepted:false (terminal transcript) → providerSessionRouting not_used", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1225-rout6-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const runId = "run_preexist_terminal_rout6";
    const { JsonlTranscript } = await import("../../src/transcript.js");
    const t = new JsonlTranscript(resolveTranscriptPath(runDir, runId), { runId, agentId: "coder_low" });
    await t.transitionState(null, "pending", "seed");
    await t.transitionState("pending", "failed", "seed_terminal");
    const result = await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir, runId, spawnFn: fakeSpawn,
    });
    assert.equal(result.accepted, false, "rejected (terminal transcript)");
    assert.equal(result.providerSessionRouting, "not_used", "a rejected dispatch never requested a provider session");
    assert.equal(calls.length, 0, "no spawn");
  } finally { cleanupDir(dir); }
});

// 验收批必改⑥（consult_…tzta）：--transcript-dir 在首个 argv 长度门**之后**
// 追加——追加后必须对最终完整 argv 复检（sol 实测 24121>24000 曾被 accepted）。
test("D2-②b argv 门: --transcript-dir 追加后复检最终 argv 长度（两门之间窗口必红）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-argv2-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = join(dir, "runs");
    // 校准：先发一次短 prompt，从捕获的最终实参测量总长与 transcript-dir 对的
    // 占用；随后把 prompt 加长到"过首门、撞复检门"的窗口内。
    const probe = await dispatchRun({ agentId: "coder_low", prompt: "X", scorecardRules: "X", registryPath, runDir, cwd: dir, spawnFn: fakeSpawn });
    assert.equal(probe.accepted, true);
    const args = calls[calls.length - 1].args;
    const totalOf = (a) => a.reduce((sum, x) => sum + String(x).length + 1, 0);
    const totalProbe = totalOf(args);
    const tdIdx = args.indexOf("--transcript-dir");
    assert.ok(tdIdx >= 0, "探针实参含 --transcript-dir");
    const tdPair = "--transcript-dir".length + 1 + String(args[tdIdx + 1]).length + 1;
    const probeRules = "X".length;
    // 窗口：pre 门总额 = total - tdPair + Δ ≤ 24000 且 final = total + Δ > 24000。
    const delta = (24000 - totalProbe) + tdPair - Math.ceil(tdPair / 2); // 窗口中点附近
    const bigRules = "X".repeat(probeRules + delta);
    await assert.rejects(
      dispatchRun({ agentId: "coder_low", prompt: "X", scorecardRules: bigRules, registryPath, runDir, cwd: dir, spawnFn: fakeSpawn }),
      /argv too long after transcript-dir/,
      `复检门命中（探针总额 ${totalProbe}，tdPair ${tdPair}，Δ ${delta}）`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 复验 F1（consult_…tn2juh）：claim 生命周期=仲裁→首条事实。零副作用拒绝
//（复检 argv 门在转录写入之前）不得残留 claim——同 runId 换短 prompt 重试
// 必须 accepted。
test("D2-②b F1: 复检门拒绝后同 runId 重试可 accepted，claim 零残留", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-argv3-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = join(dir, "runs");
    const customRunId = "run_custom_retry_f1";
    // 校准探针（同 argv 门测试法）
    const probe = await dispatchRun({ agentId: "coder_low", prompt: "X", scorecardRules: "X", registryPath, runDir, cwd: dir, spawnFn: fakeSpawn, runId: "run_probe_cal" });
    assert.equal(probe.accepted, true);
    const args = calls[calls.length - 1].args;
    const totalOf = (a) => a.reduce((sum, x) => sum + String(x).length + 1, 0);
    const totalProbe = totalOf(args);
    const tdIdx = args.indexOf("--transcript-dir");
    const tdPair = "--transcript-dir".length + 1 + String(args[tdIdx + 1]).length + 1;
    const delta = (24000 - totalProbe) + tdPair - Math.ceil(tdPair / 2);
    // 第一次：超长 prompt 撞复检门（零副作用拒绝——claim 必须随之释放）
    await assert.rejects(
      dispatchRun({ agentId: "coder_low", prompt: "X", scorecardRules: "X".repeat(1 + delta), registryPath, runDir, cwd: dir, spawnFn: fakeSpawn, runId: customRunId }),
      /argv too long after transcript-dir/,
    );
    assert.ok(existsSync(join(runDir, ".claims", `${customRunId}.g0.released`)), "拒绝路径 claim 已释放（g0.released——代文件按终法永不删除，八轮 R7-a 语义）");
    // 第二次：同 runId、短 prompt → accepted（修前=永久 concurrently claimed）
    const retry = await dispatchRun({ agentId: "coder_low", prompt: "short", registryPath, runDir, cwd: dir, spawnFn: fakeSpawn, runId: customRunId });
    assert.equal(retry.accepted, true, "同 runId 重试 accepted");
    assert.ok(existsSync(join(runDir, ".claims", `${customRunId}.g0.released`)), "首条事实落盘后持有代已标记释放（八轮 R7-a：改断真路径）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 三轮 sol⑥：argv 终检必须覆盖**既有档复用分支**（--transcript-dir 同样
// 追加；修前该分支漏检，24041>24000 仍 accepted）。
test("D2-②b 三轮 sol⑥: 复用分支同样过最终 argv 门", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-argv4-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, {
      coder_low: { backend: "claude-code", cwd: dir, model: { id: "glm-5-turbo" } },
    });
    const runDir = join(dir, "runs");
    const runId = "run_reuse_gate";
    // 建档：短 prompt 首发成功（转录落位）
    const first = await dispatchRun({ agentId: "coder_low", prompt: "X", scorecardRules: "X", registryPath, runDir, cwd: dir, spawnFn: fakeSpawn, runId });
    assert.equal(first.accepted, true);
    const totalOf = (a) => a.reduce((sum, x) => sum + String(x).length + 1, 0);
    const args = calls[calls.length - 1].args;
    const totalProbe = totalOf(args);
    const tdIdx = args.indexOf("--transcript-dir");
    const tdPair = "--transcript-dir".length + 1 + String(args[tdIdx + 1]).length + 1;
    const delta = (24000 - totalProbe) + tdPair - Math.ceil(tdPair / 2);
    // 复用分支（同 runId 已有档）+ 超长 prompt → 必须拒（修前漏检）
    await assert.rejects(
      dispatchRun({ agentId: "coder_low", prompt: "X", scorecardRules: "X".repeat(1 + delta), registryPath, runDir, cwd: dir, spawnFn: fakeSpawn, runId }),
      /argv too long after transcript-dir/,
      "复用分支也过最终门（sol 探针：24041 曾 accepted）",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== 隔离三态 + 标签穿线（后台派发遵守 --isolate / --no-isolate / --tag）=====
//
// 前台语义：--isolate→true / --no-isolate→false / 都不给→undefined（沿用配置）；
// --tag key=value 可重复。dispatchRun 把它们原样穿进 detached runner argv。

test("isolate tri-state: true→--isolate, false→--no-isolate, absent→两者都不传", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-iso3-argv-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");

    await dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, isolate: true, spawnFn: fakeSpawn });
    let argv = calls[0].args;
    assert.ok(argv.includes("--isolate"), "isolate:true → argv 带 --isolate");
    assert.ok(!argv.includes("--no-isolate"), "isolate:true → 不带 --no-isolate");

    await dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, isolate: false, spawnFn: fakeSpawn });
    argv = calls[1].args;
    assert.ok(argv.includes("--no-isolate"), "isolate:false → argv 带 --no-isolate");
    assert.ok(!argv.includes("--isolate"), "isolate:false → 不带 --isolate");

    await dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, spawnFn: fakeSpawn });
    argv = calls[2].args;
    assert.ok(!argv.includes("--isolate"), "isolate 缺席 → 不带 --isolate（沿用配置）");
    assert.ok(!argv.includes("--no-isolate"), "isolate 缺席 → 不带 --no-isolate");
  } finally {
    cleanupDir(dir);
  }
});

test("tags: 每条 --tag 都进 argv（含键值对），单条与多条都原样", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-tags-argv-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");

    await dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, tags: ["team=alpha", "work=fix"], spawnFn: fakeSpawn });
    let argv = calls[0].args;
    let tagValues = argv.filter((_, i) => argv[i - 1] === "--tag");
    assert.deepEqual(tagValues, ["team=alpha", "work=fix"], "两条 --tag 全部到达且保持顺序");

    await dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, tags: "solo=1", spawnFn: fakeSpawn });
    argv = calls[1].args;
    tagValues = argv.filter((_, i) => argv[i - 1] === "--tag");
    assert.deepEqual(tagValues, ["solo=1"], "单条（字符串形状）也到达");

    await dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, spawnFn: fakeSpawn });
    argv = calls[2].args;
    assert.ok(!argv.includes("--tag"), "不给 tags → argv 无 --tag");
  } finally {
    cleanupDir(dir);
  }
});

test("delivery 强制隔离不被用户 isolate:false 稀释：argv 只有 --isolate，无 --no-isolate", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-iso3-deliv-"));
  const { fakeSpawn, calls } = makeFakeSpawn();
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    await dispatchRun({
      agentId: "coder_low", prompt: "x", registryPath, runDir: join(dir, "runs"),
      isolate: false,
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
      spawnFn: fakeSpawn,
    });
    const argv = calls[0].args;
    assert.ok(argv.includes("--isolate"), "delivery 仍强制 --isolate");
    assert.ok(!argv.includes("--no-isolate"), "强制隔离时不叠加 --no-isolate（冲突面在 CLI 边界拒绝）");
  } finally {
    cleanupDir(dir);
  }
});

// 会审（kimi）：runner 活着却一直不读 stdin 时，派发不能无限等待——到时限结束 runner，
// 按启动失败收口（run.error + failed），不留 pending 转录。
test("prompt handoff 超时：结束 runner，转录落 run.error(prompt_handoff) + failed，派发报错", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-handoff-timeout-"));
  try {
    const registryPath = makeRegistry(dir, { coder_low: { backend: "claude-code", cwd: dir } });
    const runDir = join(dir, "runs");
    let kills = 0;
    const stuckSpawn = () => ({
      unref() {},
      kill() { kills += 1; },
      stdin: { once() {}, end() { /* 回调一直不来 */ } },
    });
    await assert.rejects(
      dispatchRun({ agentId: "coder_low", prompt: "x", registryPath, runDir, spawnFn: stuckSpawn, promptHandoffTimeoutMs: 30 }),
      /prompt handoff timed out/,
    );
    assert.equal(kills, 1, "runner 被结束");
    const { listTranscriptsDeep } = await import("../../src/projectBuckets.js");
    const [only] = listTranscriptsDeep(runDir);
    const events = await readTranscript(only.path);
    assert.equal(events.find((e) => e.type === "run.error")?.phase, "prompt_handoff");
    assert.equal(findState(events), "failed");
  } finally { cleanupDir(dir); }
});

// ============================================================================
// 第 163 批（TD-371）：会审席不接受 --model / --reasoning 覆盖续接
//   —— 覆盖参数与 consult_lineage 路由互斥；具名错误在任何副作用之前。
// ============================================================================

test("第 163 批：consult_lineage 路由拒绝 modelOverride / reasoningOverride（零转录、零 spawn）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-dispatch-cl163-"));
  try {
    initGitRepo(dir);
    const registryPath = makeRegistry(dir, {
      seat_a: { id: "seat_a", backend: "codex", cwd: dir, model: { id: "m" } },
    });
    const runDir = join(dir, "runs");
    const { fakeSpawn, calls } = makeFakeSpawn();
    const routing = {
      mode: "consult_lineage",
      opaqueUuid: "11111111-1111-4111-8111-111111111111",
      turn: "first",
    };
    await assert.rejects(
      () => dispatchRun({
        agentId: "seat_a", prompt: "x", registryPath, runDir, cwd: dir,
        readOnly: true, consultLineageRouting: routing, modelOverride: "other-model",
        skipCredentialCheck: true, spawnFn: fakeSpawn,
      }),
      (error) => error instanceof ModelOverrideConflictError
        && error.reasonCode === "model_override_reuse_conflict"
        && error.reuseShape === "consult_lineage"
        && /consult_lineage/.test(error.message),
      "模型覆盖与会审谱系续接互斥（具名错误）",
    );
    await assert.rejects(
      () => dispatchRun({
        agentId: "seat_a", prompt: "x", registryPath, runDir, cwd: dir,
        readOnly: true, consultLineageRouting: routing, reasoningOverride: "high",
        skipCredentialCheck: true, spawnFn: fakeSpawn,
      }),
      /reasoningOverride is mutually exclusive with provider-session reuse \(consult_lineage\)/,
      "推理档位覆盖同样拒绝",
    );
    assert.equal(calls.length, 0, "零 spawn");
    assert.equal(existsSync(runDir) && existsSync(join(runDir, "seat_a.jsonl")), false, "零转录");
  } finally {
    cleanupDir(dir);
  }
});

test("第 163 批：会审席已有 lead_workspace 策略时只走谱系这一条路（不因双路由冲突被拒、不写专家槽）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-dispatch-cl163b-"));
  try {
    initGitRepo(dir);
    const registryPath = makeRegistry(dir, {
      seat_a: { id: "seat_a", backend: "claude-code", binary: "fake-claude", cwd: dir, model: { id: "m" }, sessionReuse: "lead_workspace" },
    });
    const runDir = join(dir, "runs");
    const { fakeSpawn, calls } = makeFakeSpawn();
    const routing = { mode: "consult_lineage", opaqueUuid: "11111111-1111-4111-8111-111111111111", turn: "first" };
    const cloneDir = join(dir, ".wao-worktrees", "consult-aaaaaaaaaaaaaaaa-b1");
    mkdirSync(cloneDir, { recursive: true }); // 第 349 批：派发前检查本轮执行目录（克隆）存在；真实会审在准备步骤里已建好
    const head = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const result = await dispatchRun({
      agentId: "seat_a", prompt: "x", registryPath, runDir, cwd: dir, readOnly: true,
      consultLineageRouting: routing, reuseWorktree: { path: cloneDir, branch: "wao/consult-aaaaaaaaaaaaaaaa-b1" },
      snapshotGitHead: head, skipCredentialCheck: true, spawnFn: fakeSpawn,
      // 席位自己的 lead_workspace 策略要求 leadSession；谱系路由下不该再用到它。
    });
    assert.equal(result.accepted, true);
    assert.equal(result.providerSessionRouting, "first_turn_requested");
    const argv = calls[0].args;
    assert.deepEqual(JSON.parse(argv[argv.indexOf("--session-reuse-json") + 1]), routing, "runner 收到的是谱系信封，不是 lead_workspace 信封");
    assert.equal(argv[argv.indexOf("--snapshot-git-head") + 1], head);
    assert.equal(argv.includes("--frozen-git-head"), false, "快照与源仓 HEAD 门是两种口径，不同时带");
    assert.equal(existsSync(join(runDir, ".session-reuse")), false, "没有认领 lead_workspace 专家槽");
  } finally { cleanupDir(dir); }
});

test("第 163 批：snapshotGitHead 只给只读非交付派发，且与 frozenGitHead 互斥；形状非法零副作用拒绝", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-dispatch-cl163c-"));
  try {
    initGitRepo(dir);
    const registryPath = makeRegistry(dir, { seat_a: { id: "seat_a", backend: "codex", cwd: dir, model: { id: "m" } } });
    const runDir = join(dir, "runs");
    const { fakeSpawn, calls } = makeFakeSpawn();
    const head = execSync("git rev-parse HEAD", { cwd: dir, encoding: "utf8" }).trim();
    const base = { agentId: "seat_a", prompt: "x", registryPath, runDir, cwd: dir, skipCredentialCheck: true, spawnFn: fakeSpawn };
    for (const [label, extra] of [
      ["非只读", { snapshotGitHead: head }],
      ["非法 SHA", { readOnly: true, snapshotGitHead: "HEAD" }],
      ["与 frozenGitHead 互斥", { readOnly: true, snapshotGitHead: head, frozenGitHead: head }],
    ]) {
      await assert.rejects(() => dispatchRun({ ...base, ...extra }), /snapshotGitHead requires/, label);
    }
    assert.equal(calls.length, 0, "零 spawn");
    const ok = await dispatchRun({ ...base, readOnly: true, snapshotGitHead: head });
    assert.equal(ok.accepted, true);
    assert.equal(calls[0].args[calls[0].args.indexOf("--snapshot-git-head") + 1], head);
  } finally { cleanupDir(dir); }
});

test("第 163 批：sessionReuseDisabled 显式关掉席位自己的 lead_workspace 策略（会审降级席位）；不给 = 原策略不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-dispatch-cl163d-"));
  try {
    initGitRepo(dir);
    const registryPath = makeRegistry(dir, {
      seat_a: { id: "seat_a", backend: "claude-code", binary: "fake-claude", cwd: dir, model: { id: "m" }, sessionReuse: "lead_workspace" },
    });
    const runDir = join(dir, "runs");
    const { fakeSpawn, calls } = makeFakeSpawn();
    const base = { agentId: "seat_a", prompt: "x", registryPath, runDir, cwd: dir, readOnly: true, skipCredentialCheck: true, spawnFn: fakeSpawn };
    // 原策略：lead_workspace 席位没有 leadSession 就拒（普通 run_dispatch 的既有行为，不变）。
    await assert.rejects(() => dispatchRun(base), /leadSession is required/);
    assert.equal(calls.length, 0);
    // 会审降级席位显式关掉复用：照常派发，runner 拿不到任何复用信封，也不认领专家槽。
    const result = await dispatchRun({ ...base, sessionReuseDisabled: true });
    assert.equal(result.accepted, true);
    assert.equal(result.providerSessionRouting, "not_used");
    assert.equal(calls[0].args.includes("--session-reuse-json"), false);
    assert.equal(existsSync(join(runDir, ".session-reuse")), false);
  } finally { cleanupDir(dir); }
});

test("第 260 批：受理结果带 scorecard.rules.requireCommands × backend 的提示（与 registry validate 同一条判定）；声明产出退出码的车道没有提示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-dispatch-260-advisory-"));
  try {
    const registryPath = makeRegistry(dir, {
      // antigravity-cli 如实声明 reportsCommandExitCode=false（按类能力判定，不按名字分支）。
      warn_lane: { id: "warn_lane", backend: "antigravity-cli", cwd: dir, scorecard: { rules: { requireCommands: ["npm test"] } } },
      // claude-code 声明 true：同一条规则能通过，不该出提示。
      clean_lane: { id: "clean_lane", backend: "claude-code", cwd: dir, scorecard: { rules: { requireCommands: ["npm test"] } } },
    });
    const runDir = join(dir, "runs");
    const { fakeSpawn } = makeFakeSpawn();
    const warned = await dispatchRun({
      agentId: "warn_lane", prompt: "x", registryPath, runDir, spawnFn: fakeSpawn,
    });
    assert.equal(warned.accepted, true, "只提示、不拒绝：派发照常受理");
    assert.equal(typeof warned.scorecardAdvisory, "string");
    assert.match(warned.scorecardAdvisory, /antigravity-cli.*requireCommands/);
    assert.match(warned.scorecardAdvisory, /reportsCommandExitCode/);
    // 第 260 批续修 1：MCP 回执放不下全文，另带一句短版（同一判定、同一事实）。
    assert.equal(typeof warned.scorecardAdvisoryShort, "string", "短版随受理结果返回（MCP 回执用）");
    assert.ok(warned.scorecardAdvisoryShort.length < warned.scorecardAdvisory.length, "短版确实更短");
    assert.match(warned.scorecardAdvisoryShort, /requireCommands/);
    assert.match(warned.scorecardAdvisoryShort, /registry validate/);
    const clean = await dispatchRun({
      agentId: "clean_lane", prompt: "x", registryPath, runDir, spawnFn: fakeSpawn,
    });
    assert.equal(clean.accepted, true);
    assert.equal(clean.scorecardAdvisory, null, "backend 声明产出退出码 → 无提示");
    assert.equal(clean.scorecardAdvisoryShort, null);
  } finally { cleanupDir(dir); }
});
