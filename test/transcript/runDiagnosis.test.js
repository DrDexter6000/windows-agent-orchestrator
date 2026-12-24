// test/runDiagnosis.test.js
//
// M9-5A: shared run diagnosis application service — TDD tests.
//
// Proves that CLI diagnosis logic (read transcript → diagnoseFailure → return
// structured result) is extracted into a shared, argv-free, console-free,
// MCP-free read-only service.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getRunDiagnosis } from "../../src/application/runDiagnosis.js";
import { diagnoseFailure } from "../../src/diagnosis.js";
import { readTranscript, findState, TERMINAL_STATES } from "../../src/transcript.js";

// ===== Helpers =====

function writeTranscript(dir, runId, lines) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${runId}.jsonl`), lines, "utf8");
}

function jl(obj) {
  return JSON.stringify(obj) + "\n";
}

function cleanupDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

// ===== Tests =====

// ---------------------------------------------------------------------
// M9-5A-01: service category/evidence deep-equals direct diagnoseFailure for all key categories.
// ---------------------------------------------------------------------

test("M9-5A-01: service diagnosis deep-equals direct diagnoseFailure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m95a-01-"));
  try {
    const cases = [
      { runId: "run_auth", events: [
        jl({ type: "run.state_change", to: "failed", reason: "x", ts: "2026-07-14T00:00:00.000Z", runId: "run_auth", agentId: "w" }),
        jl({ type: "run.error", phase: "wait", error: "401 unauthorized", ts: "2026-07-14T00:00:01.000Z", runId: "run_auth", agentId: "w" }),
      ]},
      { runId: "run_none", events: [
        jl({ type: "run.state_change", to: "completed", reason: "done", ts: "2026-07-14T00:00:00.000Z", runId: "run_none", agentId: "w" }),
      ]},
      { runId: "run_unknown", events: [
        jl({ type: "run.state_change", to: "failed", reason: "x", ts: "2026-07-14T00:00:00.000Z", runId: "run_unknown", agentId: "w" }),
      ]},
    ];
    for (const { runId, events } of cases) {
      const runDir = join(dir, runId);
      writeTranscript(runDir, runId, events.join(""));
      const result = await getRunDiagnosis({ runId, runDir });
      const directEvents = await readTranscript(join(runDir, `${runId}.jsonl`));
      const direct = diagnoseFailure(directEvents);
      assert.deepEqual(result.category, direct.category, `${runId} category matches`);
      assert.deepEqual(result.evidence, direct.evidence, `${runId} evidence matches`);
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-5A-02: state/terminal correct for all terminal states + running.
// ---------------------------------------------------------------------

test("M9-5A-02: state and terminal flag correct", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m95a-02-"));
  try {
    const states = [
      { to: "running", terminal: false },
      { to: "completed", terminal: true },
      { to: "failed", terminal: true },
      { to: "aborted", terminal: true },
      { to: "timed_out", terminal: true },
    ];
    for (const { to, terminal } of states) {
      const runId = `run_${to}`;
      const runDir = join(dir, to);
      writeTranscript(runDir, runId,
        jl({ type: "run.state_change", to: "pending", reason: "init", ts: "2026-07-14T00:00:00.000Z", runId, agentId: "w" }) +
        jl({ type: "run.state_change", to, reason: "test", ts: "2026-07-14T00:00:01.000Z", runId, agentId: "w" }),
      );
      const result = await getRunDiagnosis({ runId, runDir });
      assert.equal(result.state, to, `state is ${to}`);
      assert.equal(result.terminal, terminal, `terminal is ${terminal}`);
    }
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-5A-03: malicious runId rejected before readTranscript.
// ---------------------------------------------------------------------

test("M9-5A-03: malicious runId rejected before read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m95a-03-"));
  let readCalls = 0;
  const fakeRead = async () => { readCalls += 1; return []; };
  try {
    const badIds = ["../escape", "run&injected", "run space", "", "run/path", ".hidden", "-dash"];
    for (const bad of badIds) {
      let threw = false;
      try {
        await getRunDiagnosis({ runId: bad, runDir: dir, readTranscriptFn: fakeRead });
      } catch {
        threw = true;
      }
      assert.ok(threw, `malicious runId ${JSON.stringify(bad)} must throw`);
    }
    assert.equal(readCalls, 0, "readTranscript never called");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-5A-04: missing transcript → fail-closed, no file creation.
// ---------------------------------------------------------------------

test("M9-5A-04: missing transcript fails closed without creating files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m95a-04-"));
  try {
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    let threw = false;
    try {
      await getRunDiagnosis({ runId: "run_missing", runDir });
    } catch {
      threw = true;
    }
    assert.ok(threw, "missing transcript must throw");
    assert.ok(!existsSyncSafe(join(runDir, "run_missing.jsonl")), "no file created");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-5A-05: read-only — transcript bytes unchanged after diagnosis calls.
// ---------------------------------------------------------------------

test("M9-5A-05: diagnosis is read-only — transcript bytes unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m95a-05-"));
  try {
    const runDir = join(dir, "runs");
    const runId = "run_ro";
    writeTranscript(runDir, runId,
      jl({ type: "run.state_change", to: "failed", reason: "x", ts: "2026-07-14T00:00:00.000Z", runId, agentId: "w" }),
    );
    const path = join(runDir, `${runId}.jsonl`);
    const before = readFileSync(path, "utf8");
    await getRunDiagnosis({ runId, runDir });
    await getRunDiagnosis({ runId, runDir });
    const after = readFileSync(path, "utf8");
    assert.equal(after, before, "transcript bytes unchanged after two diagnosis calls");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// M9-5A-06: service writes no console; src/application imports no commands/mcp/SDK/Zod.
// ---------------------------------------------------------------------

test("M9-5A-06: service writes no console + dependency guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m95a-06-"));
  try {
    const runDir = join(dir, "runs");
    writeTranscript(runDir, "run_x",
      jl({ type: "run.state_change", to: "failed", reason: "x", ts: "2026-07-14T00:00:00.000Z", runId: "run_x", agentId: "w" }),
    );
    const logs = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => { logs.push(a); };
    console.error = (...a) => { logs.push(a); };
    try {
      await getRunDiagnosis({ runId: "run_x", runDir });
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assert.equal(logs.length, 0, "no console output");

    const { readdir, readFile } = await import("node:fs/promises");
    const appDir = join(process.cwd(), "src", "application");
    const files = (await readdir(appDir)).filter((f) => f.endsWith(".js"));
    const forbidden = /(?:from\s+['"](?:\.\.\/commands\/|.*commands\/|\.\.\/mcp\/|.*mcp\/|@modelcontextprotocol|zod))/;
    for (const f of files) {
      const content = await readFile(join(appDir, f), "utf8");
      for (const line of content.split("\n").filter((l) => l.trim().startsWith("import"))) {
        assert.ok(!forbidden.test(line), `src/application/${f} must not import commands/mcp/SDK/zod: ${line.trim()}`);
      }
    }
  } finally {
    cleanupDir(dir);
  }
});

// ===== Utility =====
import { existsSync } from "node:fs";
function existsSyncSafe(p) {
  try { return existsSync(p); } catch { return false; }
}

// ---------------------------------------------------------------------
// M12-21: completed-empty truth — real-transcript smoke via the shared
// read-only diagnosis service.
//
// Writes a production-shaped completed-empty transcript (transport activity,
// zero usable effect), then calls the REAL getRunDiagnosis service (no mock
// reader) to prove: (1) the service surfaces the kernel fact
// { category:"no_effect", code:"completed_empty" }; (2) the call is strictly
// read-only — transcript bytes are byte-identical before and after. No real
// model is involved; this is a transcript replay through repository services.
// ---------------------------------------------------------------------

test("M12-21: completed-empty transcript via real getRunDiagnosis → no_effect/completed_empty, bytes unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-m1221-diag-"));
  try {
    const runId = "run_ce";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId, [
      jl({ type: "run.submitted", runId, agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" }),
      jl({ type: "run.started", runId, backend: "claude-code", ts: "2026-08-12T10:00:01.000Z" }),
      jl({ type: "run.event", runId, kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:02.000Z" }),
      jl({ type: "run.event", runId, kind: "runtime_activity", status: "streaming", ts: "2026-08-12T10:00:03.000Z" }),
      jl({ type: "run.event", runId, kind: "metrics", tokens: { input: 0, output: 0 }, ts: "2026-08-12T10:00:04.000Z" }),
      jl({ type: "run.state_change", runId, from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:05.000Z" }),
    ].join(""));
    const path = join(runDir, `${runId}.jsonl`);
    const before = readFileSync(path, "utf8");

    const result = await getRunDiagnosis({ runId, runDir });

    assert.equal(result.state, "completed");
    assert.equal(result.terminal, true);
    assert.equal(result.category, "no_effect",
      "completed-empty transcript diagnosed no_effect via the real service");
    assert.equal(result.code, "completed_empty",
      "kernel code completed_empty surfaces through the read-only service");

    // Read-only: byte-identical after the diagnosis call.
    const after = readFileSync(path, "utf8");
    assert.equal(after, before, "transcript bytes unchanged by getRunDiagnosis");

    // No provider payload echo in the returned evidence.
    const dumped = JSON.stringify(result);
    assert.ok(!/input_tokens|output_tokens|prompt|secret|argv/i.test(dumped), "no provider payload echo");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// 第 254 批：只读运行建不出隔离工作树是具名拒绝——真实转录过一遍共享只读服务，
// 结论是 category=unknown + code=read_only_worktree_required + 一句说明与出路，
// 不再落到没有证据的空 unknown；调用仍严格只读（字节不变）。
// ---------------------------------------------------------------------

test("b254: read_only_worktree_required transcript via real getRunDiagnosis → named code + next step, bytes unchanged", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b254-diag-ro-"));
  try {
    const runId = "run_b254_ro";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId, [
      jl({ type: "run.started", runId, agentId: "coder_hq", backend: "backgroundRunner", ts: "2026-12-10T00:00:00.000Z" }),
      jl({ type: "run.state_change", runId, agentId: "coder_hq", from: null, to: "pending", reason: "created", ts: "2026-12-10T00:00:00.100Z" }),
      jl({
        type: "run.error", runId, agentId: "coder_hq", phase: "start",
        error: "readOnly mode requires an isolated worktree, but worktree creation failed (read_only_worktree_required); refusing the source-checkout fallback",
        reasonCode: "read_only_worktree_required",
        ts: "2026-12-10T00:00:00.200Z",
      }),
      jl({ type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "startup_error", ts: "2026-12-10T00:00:00.300Z" }),
    ].join(""));
    const path = join(runDir, `${runId}.jsonl`);
    const before = readFileSync(path, "utf8");

    const result = await getRunDiagnosis({ runId, runDir });

    assert.equal(result.state, "failed");
    assert.equal(result.terminal, true);
    assert.equal(result.category, "unknown", "类别沿用既有闭集");
    assert.equal(result.code, "read_only_worktree_required", "具名结论经共享服务透出");
    assert.equal(result.evidence.length, 1);
    assert.match(result.evidence[0].fact, /隔离工作树建不出来/);
    assert.match(result.evidence[0].fact, /--cwd/);

    const after = readFileSync(path, "utf8");
    assert.equal(after, before, "transcript bytes unchanged by getRunDiagnosis");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// 第 254 批续修 1：改版前的 runner 只有固定报错文本（没有 reasonCode）——
// 共享只读服务按 WAO 自己写死的整句报错照样给出具名结论（旧转录不再报 unknown）。
// ---------------------------------------------------------------------

test("b254 续修 1: legacy read_only_worktree_required text via real getRunDiagnosis → named code (no reasonCode field)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b254-diag-ro-legacy-"));
  try {
    const runId = "run_b254_ro_legacy";
    const runDir = join(dir, "runs");
    writeTranscript(runDir, runId, [
      jl({ type: "run.started", runId, agentId: "coder_hq", backend: "backgroundRunner", ts: "2026-12-10T00:00:00.000Z" }),
      jl({ type: "run.state_change", runId, agentId: "coder_hq", from: null, to: "pending", reason: "created", ts: "2026-12-10T00:00:00.100Z" }),
      jl({
        type: "run.error", runId, agentId: "coder_hq", phase: "start",
        error: "readOnly mode requires an isolated worktree, but worktree creation failed (read_only_worktree_required); refusing the source-checkout fallback",
        ts: "2026-12-10T00:00:00.200Z",
      }),
      jl({ type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "startup_error", ts: "2026-12-10T00:00:00.300Z" }),
    ].join(""));
    const result = await getRunDiagnosis({ runId, runDir });
    assert.equal(result.category, "unknown");
    assert.equal(result.code, "read_only_worktree_required", "旧转录的固定文本照样给具名结论");
    assert.match(result.evidence[0].fact, /隔离工作树建不出来/);
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------
// 第 254 批：spawn ENOENT + 可执行文件在 %LOCALAPPDATA% 下——共享服务把
// "MSIX 打包宿主会把文件重定向进应用包、后台 runner 看不见"这句可能原因带出来；
// 可执行文件不在其下时不带（同一条判据的负对照）。
// ---------------------------------------------------------------------

test("b254: spawn ENOENT under LOCALAPPDATA via real getRunDiagnosis → MSIX hint present; outside → absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b254-diag-enoent-"));
  const savedLocalAppData = process.env.LOCALAPPDATA;
  try {
    // 固定的 Windows 形状路径：这条判读只比字符串、不碰文件系统，三个系统上结果一样。
    const localAppData = "C:\\Users\\tester\\AppData\\Local";
    process.env.LOCALAPPDATA = localAppData;
    const runDir = join(dir, "runs");
    const seed = (runId, execPath) => {
      writeTranscript(runDir, runId, [
        jl({ type: "run.started", runId, agentId: "agy_hq", backend: "antigravity-cli", ts: "2026-12-10T00:00:00.000Z" }),
        jl({ type: "prompt.sent", runId, agentId: "agy_hq", prompt: "do it", ts: "2026-12-10T00:00:00.100Z" }),
        jl({ type: "run.error", runId, agentId: "agy_hq", phase: "spawn", error: `spawn ${execPath} ENOENT`, ts: "2026-12-10T00:00:00.200Z" }),
        jl({ type: "run.state_change", runId, agentId: "agy_hq", from: "pending", to: "failed", reason: "spawn_error", ts: "2026-12-10T00:00:00.300Z" }),
      ].join(""));
    };
    seed("run_b254_enoent_under", `${localAppData}\\agy\\bin\\agy.exe`);
    seed("run_b254_enoent_outside", "C:\\Users\\tester\\.local\\bin\\agy.exe");

    const under = await getRunDiagnosis({ runId: "run_b254_enoent_under", runDir });
    assert.equal(under.category, "crash");
    assert.equal(under.evidence.length, 2, "原有启动失败事实 + 一条可能原因");
    assert.match(under.evidence[1].fact, /MSIX/);

    const outside = await getRunDiagnosis({ runId: "run_b254_enoent_outside", runDir });
    assert.equal(outside.category, "crash");
    assert.equal(outside.evidence.length, 1, "普通目录不带这条可能原因");
    assert.ok(!outside.evidence.some((e) => /MSIX/.test(e.fact)));
  } finally {
    if (savedLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = savedLocalAppData;
    cleanupDir(dir);
  }
});

// 第 355 批：上游策略拒绝、上游断连，以及续跑限流后的下一步都经共享服务透出。
test("b355: provider policy and disconnect diagnoses carry their exact nextStep", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b355-diag-next-"));
  try {
    const runDir = join(dir, "runs");
    const seed = (runId, error) => writeTranscript(runDir, runId, [
      jl({ type: "run.started", runId, agentId: "coder_low", backend: "codex", ts: "2026-12-22T00:00:00.000Z" }),
      jl({ type: "run.evidence_audit", runId, agentId: "coder_low", passed: true, ts: "2026-12-22T00:00:01.000Z" }),
      jl({ type: "run.error", runId, agentId: "coder_low", phase: "wait", error, ts: "2026-12-22T00:00:02.000Z" }),
      jl({ type: "run.state_change", runId, agentId: "coder_low", from: "running", to: "failed", reason: "backend_error", ts: "2026-12-22T00:00:03.000Z" }),
    ].join(""));

    seed("run_b355_policy", "This content was flagged for possible cybersecurity risk");
    const policy = await getRunDiagnosis({ runId: "run_b355_policy", runDir, surface: "mcp" });
    assert.equal(policy.category, "provider_policy");
    assert.equal(policy.code, "content_flagged");
    assert.equal(policy.nextStep, "上游拒绝了这段内容，换说法不保证能过；可改派别的车道，中途消息可在 `run_activity` 里读。");

    const expectedDiscMcp = "上游中途断开：用 `run_continue` 试续同一会话，照回执处理（busy 等一会儿再续，可修正的修正后重试），回执说不能续才另派；会审席位用 `run_consult` 带 `follows` 开下一轮，沿用原席位、`reviewedRunId` 与声明字段。连续发生就换路线下一格。";
    const expectedDiscCli = "上游中途断开：用 `wao runs continue` 试续同一会话，照回执处理（busy 等一会儿再续，可修正的修正后重试），回执说不能续才另派；会审席位照原会审回执给的重发命令带 --follows 开下一轮，沿用原席位、--reviewed-run 与 --fields。连续发生就换路线下一格。";

    seed("run_b355_disconnect", "BYOK provider minimax_api upstream error: terminated");
    const disconnect = await getRunDiagnosis({ runId: "run_b355_disconnect", runDir, surface: "mcp" });
    assert.equal(disconnect.category, "provider_disconnect");
    assert.equal(disconnect.nextStep, expectedDiscMcp);

    const cliPolicy = await getRunDiagnosis({ runId: "run_b355_policy", runDir, surface: "cli" });
    assert.equal(cliPolicy.nextStep, "上游拒绝了这段内容，换说法不保证能过；可改派别的车道，中途消息可在 `wao tail <runId>` 里读。");
    const cliDisconnect = await getRunDiagnosis({ runId: "run_b355_disconnect", runDir, surface: "cli" });
    assert.equal(cliDisconnect.nextStep, expectedDiscCli);

    // 断连下一步统一一句话（交给续接预检判断），不因谱系/会审事实而分叉。
    const seedDisconnect = (runId, extraEvent) => writeTranscript(runDir, runId, [
      jl({ type: "run.started", runId, agentId: "coder_low", backend: "codex", ts: "2026-12-22T00:00:00.000Z" }),
      jl(extraEvent),
      jl({ type: "run.evidence_audit", runId, agentId: "coder_low", passed: true, ts: "2026-12-22T00:00:01.000Z" }),
      jl({ type: "run.error", runId, agentId: "coder_low", phase: "wait", error: "BYOK provider minimax_api upstream error: terminated", ts: "2026-12-22T00:00:02.000Z" }),
      jl({ type: "run.state_change", runId, agentId: "coder_low", from: "running", to: "failed", reason: "backend_error", ts: "2026-12-22T00:00:03.000Z" }),
    ].join(""));
    seedDisconnect("run_disc_lineage", { type: "run.session_reuse", runId: "run_disc_lineage", agentId: "coder_low", mode: "run_lineage", turn: "first", rootRunId: "run_disc_lineage", ts: "2026-12-22T00:00:00.100Z" });
    assert.equal((await getRunDiagnosis({ runId: "run_disc_lineage", runDir, surface: "mcp" })).nextStep, expectedDiscMcp);
    assert.equal((await getRunDiagnosis({ runId: "run_disc_lineage", runDir, surface: "cli" })).nextStep, expectedDiscCli);

    seedDisconnect("run_disc_consult", { type: "run.session_reuse", runId: "run_disc_consult", agentId: "coder_low", mode: "consult_lineage", turn: "first", ts: "2026-12-22T00:00:00.100Z" });
    const consultDisc = await getRunDiagnosis({ runId: "run_disc_consult", runDir, surface: "mcp" });
    assert.equal(consultDisc.nextStep, expectedDiscMcp);
  } finally {
    cleanupDir(dir);
  }
});

test("b355: resumed provider_capacity without a new commit carries the continuation nextStep only in that state", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-b355-diag-capacity-"));
  try {
    const runDir = join(dir, "runs");
    const seed = (runId, { resumed, delivered = false, parentDelivered = false }) => writeTranscript(runDir, runId, [
      jl({ type: "run.started", runId, agentId: "coder_low", backend: "codex", ts: "2026-12-22T00:00:00.000Z" }),
      ...(resumed ? [jl({ type: "run.session_reuse", runId, agentId: "coder_low", mode: "run_lineage", turn: "resume", rootRunId: "run_parent", priorRunId: "run_parent", ts: "2026-12-22T00:00:00.100Z" })] : []),
      ...(delivered ? [jl({ type: "run.delivery_created", runId, agentId: "coder_low", delivery: { deliveryCommit: "d".repeat(40) }, ts: "2026-12-22T00:00:00.200Z" })] : []),
      ...(parentDelivered ? [jl({ type: "run.delivery_created", runId: "run_parent", agentId: "coder_low", delivery: { deliveryCommit: "e".repeat(40) }, ts: "2026-12-21T00:00:00.200Z" })] : []),
      jl({ type: "run.error", runId, agentId: "coder_low", phase: "wait", error: "429 Too many requests", ts: "2026-12-22T00:00:02.000Z" }),
      jl({ type: "run.state_change", runId, agentId: "coder_low", from: "running", to: "failed", reason: "backend_error", ts: "2026-12-22T00:00:03.000Z" }),
    ].join(""));
    const expected = "续跑不能换车道；可等额度恢复后再试续接（能不能续以预检为准），或另派到别的车道：先确认要沿用哪个交付提交，写进任务书。";

    seed("run_b355_resume_capacity", { resumed: true });
    const resumed = await getRunDiagnosis({ runId: "run_b355_resume_capacity", runDir });
    assert.equal(resumed.category, "provider_capacity");
    assert.equal(resumed.code, "rate_limited");
    assert.equal(resumed.nextStep, expected);

    seed("run_b355_resume_parent_dlv", { resumed: true, parentDelivered: true });
    const resumedWithParent = await getRunDiagnosis({ runId: "run_b355_resume_parent_dlv", runDir });
    assert.equal(resumedWithParent.nextStep, expected);

    seed("run_b355_first_capacity", { resumed: false });
    const first = await getRunDiagnosis({ runId: "run_b355_first_capacity", runDir });
    assert.equal(first.category, "provider_capacity");
    assert.equal(first.nextStep, undefined, "普通首派的限流不套用续跑提示");

    seed("run_b355_resume_delivered", { resumed: true, delivered: true });
    const delivered = await getRunDiagnosis({ runId: "run_b355_resume_delivered", runDir });
    assert.equal(delivered.category, "provider_capacity");
    assert.equal(delivered.nextStep, undefined, "续跑已有新提交时不套用无新提交提示");
  } finally {
    cleanupDir(dir);
  }
});
