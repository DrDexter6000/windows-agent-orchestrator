import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { execSync } from "node:child_process";
import { rmSync, readdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { listTranscriptsDeep, resolveTranscriptPath } from "../../src/projectBuckets.js";
import { identifyProjectFromCwd } from "../../src/projectIdentity.js";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve, dirname, basename} from "node:path";
import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { RunManager } from "../fixtures/runManagerWithHandle.js";
import { Run, ResumeClaimConflictError, gracefulShutdown } from "../../src/runManager.js";
import { KimiWebBackend } from "../../src/backends/kimiWeb.js";
import { JsonlTranscript, findLastEventSeq, readTranscript, findState } from "../../src/transcript.js";
import { diagnoseFailure } from "../../src/diagnosis.js";
import { createSecretRedactor } from "../../src/secretRedaction.js";
import { raiseAlert } from "../../src/alerts.js";
import { checkScorecard } from "../../src/scorecard.js";
import { runServer, KIMI_TEST_SERVE_URL, KIMI_TEST_TOKEN_ENV, KIMI_TEST_TOKEN_VALUE } from "../fixtures/kimiWebServe.js";

// kimi-web agent 的假 bearer（现行唯一 serve 家族后端；绝不发真实请求）。
before(() => {
  process.env[KIMI_TEST_TOKEN_ENV] = KIMI_TEST_TOKEN_VALUE;
});
after(() => {
  delete process.env[KIMI_TEST_TOKEN_ENV];
});

// kimi-web 假服务器驱动 run：提交后
// assistantDelay 毫秒 turn 才 completed（0 = 立即）。
function createMockFetch({ assistantDelay = 0 } = {}) {
  return runServer(KIMI_TEST_SERVE_URL, { delayMs: assistantDelay }).fetchImpl;
}

function createManager(dir, fetchImpl) {
  const config = {
    registry: "config/agents.json",
    runDir: dir,
    pollInterval: 10,
    waitTimeout: 1000,
    timeout: 5000,
    retries: 0,
  };
  const backendFor = (agent) => new KimiWebBackend({ fetchImpl, timeout: 1000, retries: 0 });
  // readRegistry mock：返回一个固定 agent
  const readRegistry = async () => ({
    getAgent(id, overrides = {}) {
      // 验收批 M1 附注：生产 registry 的 getAgent 会过滤 undefined 覆盖——
      // mock 对齐（曾把 cwd 覆盖成 undefined，制造"agent.cwd 神秘缺失"假象）。
      return {
        id,
        backend: "kimi-web",
        serveUrl: KIMI_TEST_SERVE_URL,
        cwd: dir, // 第 349 批：kimi-web 也要求派发目录存在，用本测试的临时目录
        model: { id: "kimi-code/k3" },
        tokenEnv: KIMI_TEST_TOKEN_ENV,
        ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)),
      };
    },
    listAgents() { return []; },
  });
  return new RunManager({ config, readRegistry, transcriptDir: dir, backendFor });
}

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "wao-rm-"));
  return dir;
}

test("full lifecycle: pending → submitted → running → completed", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    assert.equal(run.state, "submitted");
    const waitResult = await run.waitForCompletion({});
    assert.equal(waitResult.completed, true);
    assert.equal(run.state, "completed");

    // 验证 transcript 写入了完整的状态转移链
    const events = await readTranscript(run.transcript.filePath);
    const stateChanges = events.filter((e) => e.type === "run.state_change");
    const transitions = stateChanges.map((e) => `${e.from}→${e.to}`);
    assert.deepEqual(transitions, [
      "null→pending",
      "pending→submitted",
      "submitted→running",
      "running→completed",
    ]);
    // seq 单调递增
    const seqs = events.map((e) => e.seq);
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i] > seqs[i - 1], `seq not monotonic at ${i}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- N4 修复：message 事件（含 assistant text）必须落 transcript ---
// 原 bug：waitForCompletion 把 message 事件只 push 进内存 messages 数组，不写 transcript。
// 后果：transcript（source of truth）重建不出 worker 的文字产出——tool 证据有，文字回答没有。
// 修复：message 事件也 append 到 transcript（run.event, kind=message），事后可重建。
test("N4: assistant message text 落 transcript（可事后重建产出）", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });
    await run.waitForCompletion({});

    const events = await readTranscript(run.transcript.filePath);
    // 找落盘的 message 事件（assistant 文字产出）
    const messageEvents = events.filter(
      (e) => e.type === "run.event" && e.kind === "message",
    );
    assert.ok(messageEvents.length > 0, "transcript 应含 message 事件（assistant text 落盘）");
    // 该 message 应带 assistant role + parts（含文字）
    const assistantMsg = messageEvents.find((e) => e.role === "assistant");
    assert.ok(assistantMsg, "应有 assistant role 的 message 事件");
    assert.ok(Array.isArray(assistantMsg.parts), "message 应带 parts 数组");
    const text = assistantMsg.parts.map((p) => p.text).filter(Boolean).join("");
    assert.ok(text.length > 0, `assistant message 应含非空文字，实际: "${text}"`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SIGINT handler installed once process-wide regardless of manager count", async () => {
  const dirs = [];
  try {
    const before = process.listenerCount("SIGINT");
    const fetchImpl = createMockFetch();
    for (let i = 0; i < 5; i += 1) {
      const dir = await makeTempDir();
      dirs.push(dir);
      const manager = createManager(dir, fetchImpl);
      await manager.start("test_agent", { prompt: "hello" });
    }
    const after = process.listenerCount("SIGINT");
    // 每个 RunManager 实例不应各自注册一个全局 SIGINT listener；
    // 整个进程最多只应有一个共享 handler。
    assert.ok(after - before <= 1, `expected at most 1 SIGINT listener added, got ${after - before}`);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test("gracefulShutdown aborts all active managers' runs on SIGINT", async () => {
  const dirs = [];
  try {
    const fetchImpl = createMockFetch();
    const managers = [];
    const runs = [];
    for (let i = 0; i < 2; i += 1) {
      const dir = await makeTempDir();
      dirs.push(dir);
      const manager = createManager(dir, fetchImpl);
      const run = await manager.start("test_agent", { prompt: "hello" });
      managers.push(manager);
      runs.push(run);
    }
    assert.equal(managers[0].activeRuns.size, 1);
    assert.equal(managers[1].activeRuns.size, 1);

    await gracefulShutdown("SIGINT");

    for (const manager of managers) assert.equal(manager.activeRuns.size, 0);
    for (const run of runs) assert.equal(run.state, "aborted");
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

// TD-151（ADR-0030）迁移：原断言"无 assistant 消息 → waitTimeout 到 → timed_out"。
// 到期语义已改为通知不杀——本测试改为钉新语义：assistant 在 deadline 之后才出现，
// run 活过 deadline 并自然 completed，到期事实落盘（迁移理由见实施说明 TD-151-A）。
test("deadline 到期后 assistant 才出现：通知不杀，自然 completed（TD-151 迁移）", async () => {
  const dir = await makeTempDir();
  try {
    // 慢 worker mock：assistant 在提交后 150ms 才出现在 transcript 轮里
    // （> waitTimeout 50——deadline 先到）。延迟挂 transcript 轮询而非提交
    // （提交阻塞在 start 内，等不到 wait 窗）。
    const fetchImpl = runServer(KIMI_TEST_SERVE_URL, { delayMs: 150, replies: ["slow reply"] }).fetchImpl;
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    const waitResult = await run.waitForCompletion({ waitTimeout: 50, pollInterval: 10 });
    assert.equal(waitResult.completed, true, "到期后继续等，assistant 到来即自然 completed");
    assert.equal(waitResult.timedOut, false);
    assert.equal(run.state, "completed");

    const events = await readTranscript(run.transcript.filePath);
    const stateChanges = events.filter((e) => e.type === "run.state_change");
    const last = stateChanges.at(-1);
    assert.equal(last.to, "completed");
    const deadlineFacts = events.filter((e) => e.type === "run.observation_deadline_reached");
    assert.equal(deadlineFacts.length, 1, "到期事实恰一条");
    assert.equal(deadlineFacts[0].waitTimeoutMs, 50);
    assert.equal(events.some((e) => e.type === "run.timed_out"), false,
      "到期不得产生 run.timed_out");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed transition when backend throws during wait", async () => {
  const dir = await makeTempDir();
  try {
    // 提交后的 transcript 轮询抛错 → streamEvents 收成 done(failed) → waitForCompletion 失败
    const fetchImpl = runServer(KIMI_TEST_SERVE_URL, { failTranscriptAfterSubmit: "backend exploded" }).fetchImpl;
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    await assert.rejects(
      () => run.waitForCompletion({ waitTimeout: 100, pollInterval: 10 }),
      /backend exploded/,
    );
    assert.equal(run.state, "failed");

    const events = await readTranscript(run.transcript.filePath);
    const errorEvent = events.find((e) => e.type === "run.error");
    assert.ok(errorEvent);
    assert.equal(errorEvent.phase, "wait");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aborted transition via Run.abort()", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch({ assistantDelay: 500 }); // 延迟回 assistant
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    // 在等待过程中 abort
    const waitPromise = run.waitForCompletion({ waitTimeout: 2000, pollInterval: 10 });
    // 给一点时间进入 submitted 状态
    await new Promise((r) => setTimeout(r, 5));
    await run.abort("user");

    const waitResult = await waitPromise;
    // abort 后 waitResult 可能已完成或被打断，但状态必须是 aborted
    assert.equal(run.state, "aborted");
    assert.equal(waitResult.aborted, true);
    assert.equal(waitResult.failed, false);

    const events = await readTranscript(run.transcript.filePath);
    const abortedEvent = events.find((e) => e.type === "run.aborted");
    assert.ok(abortedEvent);
    assert.equal(abortedEvent.reason, "user");
    // 中止成功不落 error；与 failAbort 用例（落 error）互为对照，钉住夹具的 :abort 路由。
    assert.equal(abortedEvent.error, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-55: external stop aborted terminal is not overwritten by wait failed path", async () => {
  const dir = await makeTempDir();
  try {
    const config = {
      registry: "config/agents.json",
      runDir: dir,
      pollInterval: 10,
      waitTimeout: 1000,
      timeout: 5000,
      retries: 0,
    };
    const readRegistry = async () => ({
      getAgent(id) {
        return { id, backend: "fake", cwd: dir };
      },
      listAgents() { return []; },
    });
    // The backend fails only once the stop is on disk: a fixed delay loses that race on a busy machine.
    let stopWritten;
    const stopOnDisk = new Promise((resolve) => { stopWritten = resolve; });
    const backendFor = () => ({
      async spawn() {
        return {
          backend: "fake",
          backendSessionId: "ses_external_stop",
          abort: async () => {},
          events: async function* () {
            await stopOnDisk;
            yield { kind: "done", reason: "failed", error: "late backend failure after stop" };
          },
        };
      },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor });
    const run = await manager.start("test_agent", { prompt: "hello", runId: "run_external_stop" });
    const waitPromise = run.waitForCompletion({ waitTimeout: 1000, pollInterval: 10 });

    const beforeStop = await readTranscript(run.transcript.filePath);
    const external = new JsonlTranscript(run.transcript.filePath, {
      runId: run.runId,
      agentId: run.agentId,
      initialSeq: findLastEventSeq(beforeStop),
    });
    await external.append("run.stop_requested", { backendSessionId: "ses_external_stop", reason: "user" });
    await external.append("run.aborted", { backendSessionId: "ses_external_stop", reason: "user" });
    await external.append("run.state_change", { from: "submitted", to: "aborted", reason: "stop_requested" });
    stopWritten();

    const waitResult = await waitPromise;
    assert.equal(waitResult.completed, false);
    assert.equal(run.state, "aborted");

    const events = await readTranscript(run.transcript.filePath);
    assert.equal(findState(events), "aborted");
    const abortedIndex = events.findIndex((e) => e.type === "run.state_change" && e.to === "aborted");
    const failedAfterAbort = events.findIndex((e, i) => i > abortedIndex && e.type === "run.state_change" && e.to === "failed");
    assert.equal(failedAfterAbort, -1, "wait path must not append failed after external aborted terminal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 217 批：终态判定绑定本运行——外 run 伪造的终态尾条不得让运行自己的收口被
// first_terminal_wins 拒掉。RED 信号是 run.state_change_rejected（修复前整份文件
// 判定会把外 run 的 completed 当成已认领终态，运行自己的 completed 认领被拒并留审计）。
test("217: 外 run 伪造终态不挡运行自己收口——本 run 仍写出自己的终态转移", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_217_self_close";
    const manager = createManager(dir, createMockFetch());
    const run = await manager.start("test_agent", { prompt: "hello", runId });
    const before = await readTranscript(run.transcript.filePath);
    const foreignSeq = findLastEventSeq(before) + 1;
    writeFileSync(run.transcript.filePath, `${JSON.stringify({
      ts: new Date().toISOString(), seq: foreignSeq, runId: "run_evil", agentId: "forger",
      type: "run.state_change", from: "running", to: "completed", reason: "evil",
    })}\n`, { encoding: "utf8", flag: "a" });

    const waitResult = await run.waitForCompletion({});
    assert.equal(waitResult.completed, true);
    assert.equal(run.state, "completed");

    const events = await readTranscript(run.transcript.filePath);
    const boundCompleted = events.filter((e) => e.type === "run.state_change"
      && e.to === "completed" && e.runId === runId);
    assert.equal(boundCompleted.length, 1, "本 run 自己写出恰一条 completed 转移");
    assert.equal(events.filter((e) => e.type === "run.state_change_rejected").length, 0,
      "外 run 终态不触发 first_terminal_wins 拒绝审计");
    assert.ok(events.some((e) => e.type === "run.state_change"
      && e.runId === "run_evil" && e.to === "completed"), "夹具：外 run 的终态行仍在文件里");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resume returns null for terminal run", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });
    await run.waitForCompletion({});

    const resumed = await manager.resume(run.runId);
    assert.equal(resumed, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resume rebuilds Run handle for non-terminal run", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });
    // 不调 waitForCompletion，run 处于 submitted

    const resumed = await manager.resume(run.runId);
    assert.ok(resumed, "resume should return a Run for non-terminal state");
    assert.equal(resumed.runId, run.runId);
    assert.equal(resumed.state, "submitted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("transcript state_change events have from/to/reason fields", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });
    await run.waitForCompletion({});

    const events = await readTranscript(run.transcript.filePath);
    for (const e of events.filter((e) => e.type === "run.state_change")) {
      assert.ok(typeof e.from === "string" || e.from === null, "from must be present");
      assert.ok(typeof e.to === "string", "to must be present");
      assert.ok(typeof e.reason === "string", "reason must be present");
    }
    // findState 从 transcript 推算应等于 run 最终状态
    const state = findState(events);
    assert.equal(state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("onRemove is idempotent: abort + waitForCompletion error don't double-remove", async () => {
    // 覆盖审计发现的技术债：waitForCompletion 错误路径与 abort 同时触发时
    // _removeFromManager 只执行一次，不产生重复 activeRuns 操作。
    // 可观察量：start 后在册（阳性前提）→ 错误路径后不在册；对 activeRuns.delete
    // 的计数证明这个 runId 只被摘除一次。
    const dir = await makeTempDir();
    try {
      // 提交后的 transcript 轮询抛错 → 触发 waitForCompletion 错误路径
      const fetchImpl = runServer(KIMI_TEST_SERVE_URL, { failTranscriptAfterSubmit: "concurrent failure" }).fetchImpl;
      const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    // 阳性前提：start 之后该 run 确实在册（后续"被摘除"的断言才有意义）。
    assert.equal(manager.activeRuns.has(run.runId), true, "start 后 run 在 activeRuns 里");
    // 计数这个 runId 被 delete 的次数（只许一次）。
    let removals = 0;
    const realDelete = manager.activeRuns.delete.bind(manager.activeRuns);
    manager.activeRuns.delete = (key) => {
      if (key === run.runId) removals += 1;
      return realDelete(key);
    };
    // 触发错误路径 → _removeFromManager 执行
    await assert.rejects(() => run.waitForCompletion({ waitTimeout: 100, pollInterval: 10 }));
    assert.equal(manager.activeRuns.has(run.runId), false, "错误路径已把 run 从 activeRuns 摘除");
    // 再直接调 run.abort → _removeFromManager 幂等，不应抛错、不重复摘除
    await run.abort("user");
    assert.equal(removals, 1, "该 runId 只被 activeRuns.delete 摘除一次（无重复移除/复活）");
    assert.equal(manager.activeRuns.has(run.runId), false, "终态仍在册外");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("abort updates state to aborted even when backend.abort fails", async () => {
  // 覆盖审计发现的技术债：abort 失败时内存 state 必须仍更新到 aborted
  const dir = await makeTempDir();
  try {
    // :abort 端点抛错（abort 杠杆故障——kimi-web 的 abortActivePrompt 会收成
    // 固定失败文案，run 仍按意图转 aborted）
    const fetchImpl = runServer(KIMI_TEST_SERVE_URL, { failAbort: true }).fetchImpl;
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });
    await run.abort("user");

    // 内存 state 必须是 aborted（即使后端 abort 失败）
    assert.equal(run.state, "aborted");
    // transcript 里也要有 aborted 状态转移
    const events = await readTranscript(run.transcript.filePath);
    const state = findState(events);
    assert.equal(state, "aborted");
    // 且记录了 abort 失败的 error 标记
    const abortedEvent = events.find((e) => e.type === "run.aborted");
    assert.ok(abortedEvent.error, "should record abort failure error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// TD-151（ADR-0030）迁移：原断言"永不完成 → waitTimeout 到 → timed_out（reason=timeout）"。
// 到期不再终态化——改为钉：到期只落观察事实（RunManager 侧的职责切分保留），
// 监督继续（非终态），由外部显式 stop 收尾（终止只剩 Lead stop / 硬安全线）。
test("M1 核心切分（ADR-0030 迁移）: 到期由 RunManager 记事实；终止需显式 stop，不依赖 backend emit done", async () => {
  // mock 持续不完成（永不 emit done）。
  const dir = await makeTempDir();
  try {
    // transcript 轮恒 running（delayMs 无限）——backend 永不 emit done
    const fetchImpl = runServer(KIMI_TEST_SERVE_URL, { delayMs: Infinity }).fetchImpl;
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    // 外部显式 stop（Lead stop 是两个合法终止来源之一）。
    const stopSignal = new AbortController();
    const waitPromise = run.waitForCompletion({ waitTimeout: 50, pollInterval: 10, signal: stopSignal.signal });
    // 等到期事实落盘（到期时刻 RunManager 侧的动作只有这一个）。
    await new Promise((resolve) => {
      const timer = setInterval(async () => {
        try {
          const evs = await readTranscript(run.transcript.filePath);
          if (evs.some((e) => e.type === "run.observation_deadline_reached")) {
            clearInterval(timer);
            resolve();
          }
        } catch { /* 尚未建文件 */ }
      }, 10);
    });
    const atDeadline = await readTranscript(run.transcript.filePath);
    const stateAtDeadline = findState(atDeadline);
    assert.ok(!["completed", "failed", "aborted", "timed_out"].includes(stateAtDeadline),
      `到期时刻不得终态化（通知不杀），实际 ${stateAtDeadline}`);
    assert.equal(atDeadline.some((e) => e.type === "run.timed_out"), false);

    // 显式 stop 后终态 aborted（终止来自 Lead，不来自时钟）。
    stopSignal.abort();
    const waitResult = await waitPromise;
    assert.equal(waitResult.aborted, true);
    assert.equal(run.state, "aborted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M1 核心切分: 完成由 backend emit done(completed)，RunManager 只消费", async () => {
  // backend 看到 assistant 消息后 emit done(completed)，RunManager 据此转 completed。
  // 验证状态转移 reason 是 done（来自 backend），而非 first_message 之类。
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });
    await run.waitForCompletion({});

    const events = await readTranscript(run.transcript.filePath);
    const stateChanges = events.filter((e) => e.type === "run.state_change");
    const transitions = stateChanges.map((e) => `${e.from}→${e.to}(${e.reason})`);
    assert.deepEqual(transitions, [
      "null→pending(created)",
      "pending→submitted(spawned)",
      "submitted→running(first_message)",
      "running→completed(done)",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("backend emit done(failed) 时 RunManager 转 failed 并抛错", async () => {
  // backend 的 streamEvents 在轮询抛错时 emit done(failed)。
  // RunManager 应据此转 failed，并 rethrow 让调用方感知。
  const dir = await makeTempDir();
  try {
    // 提交后的 transcript 轮询抛错 → streamEvents emit done(failed)
    const fetchImpl = runServer(KIMI_TEST_SERVE_URL, { failTranscriptAfterSubmit: "backend gone" }).fetchImpl;
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" });

    await assert.rejects(
      () => run.waitForCompletion({ waitTimeout: 500, pollInterval: 10 }),
      /backend gone/,
    );
    assert.equal(run.state, "failed");

    const events = await readTranscript(run.transcript.filePath);
    const lastChange = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastChange.to, "failed");
    assert.equal(lastChange.reason, "backend_error");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== TD-95 #5: 状态悖论修复——evidence audit on failed backend =====
// 复盘 #5：coder_low 写了文件 + 跑了测试(exit0)，但 backend 进程退出码非零 → done(failed)。
// WAO 终态 failed（不撒谎——backend 确实崩了），但应在 transcript 写 run.evidence_audit
// 让 Lead 知道"证据其实通过了，任务可能做对了，需人工确认"。

test("TD-95 #5: backend done(failed) 但证据通过 → transcript 含 run.evidence_audit passed:true", async () => {
  const dir = await makeTempDir();
  try {
    const config = { registry: "config/agents.json", runDir: dir, pollInterval: 10, waitTimeout: 1000, timeout: 5000, retries: 0 };
    const mockBackend = {
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "ses_evidence_audit",
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "done" }] };
            yield { kind: "file_written", path: "src/foo.js" };
            yield { kind: "command", command: "node test.js", exitCode: 0 };
            yield { kind: "done", reason: "failed", error: "process exited with code 1" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
      sessionOutlivesProcess: false,
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "process", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor: () => mockBackend });
    const run = await manager.start("test_agent", { prompt: "implement foo" });

    // waitForCompletion 仍 throw（终态 failed 是真的——backend 崩了）
    await assert.rejects(
      () => run.waitForCompletion({ waitTimeout: 500, pollInterval: 10 }),
      /process exited with code 1/,
    );
    assert.equal(run.state, "failed");

    // 但 transcript 应含 run.evidence_audit——让 Lead 知道证据通过了
    const events = await readTranscript(run.transcript.filePath);
    const audit = events.find((e) => e.type === "run.evidence_audit");
    assert.ok(audit, "failed run 有证据时应写 run.evidence_audit 事件");
    assert.equal(audit.passed, true, "evidence audit 应标 passed:true（证据其实通过了）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-265: 后端 spawn 结果带 hostPid → 记入 session.created；不带则字段缺席", async () => {
  const dir = await makeTempDir();
  try {
    const config = { registry: "config/agents.json", runDir: dir, pollInterval: 10, waitTimeout: 1000, timeout: 5000, retries: 0 };
    const backendWith = (extra) => ({
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "sess_native_host",
          ...extra,
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "done" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
      sessionOutlivesProcess: false,
    });
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "process", cwd: dir }; },
      listAgents() { return []; },
    });
    const sessionOf = async (extra) => {
      const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor: () => backendWith(extra) });
      const run = await manager.start("test_agent", { prompt: "x" });
      await run.waitForCompletion({ waitTimeout: 500, pollInterval: 10 });
      return (await readTranscript(run.transcript.filePath)).find((e) => e.type === "session.created");
    };
    assert.equal((await sessionOf({ hostPid: 4321 })).hostPid, 4321);
    assert.equal("hostPid" in (await sessionOf({})), false);
    assert.equal("hostPid" in (await sessionOf({ hostPid: -1 })), false, "非正整数不落盘");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-95 #5: backend done(failed) 且无证据 → 不写 evidence_audit（真的失败了）", async () => {
  const dir = await makeTempDir();
  try {
    const config = { registry: "config/agents.json", runDir: dir, pollInterval: 10, waitTimeout: 1000, timeout: 5000, retries: 0 };
    const mockBackend = {
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "ses_no_evidence",
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "reading..." }] };
            yield { kind: "done", reason: "failed", error: "crash" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
      sessionOutlivesProcess: false,
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "process", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor: () => mockBackend });
    const run = await manager.start("test_agent", { prompt: "implement foo" });

    await assert.rejects(
      () => run.waitForCompletion({ waitTimeout: 500, pollInterval: 10 }),
      /crash/,
    );
    const events = await readTranscript(run.transcript.filePath);
    const audit = events.find((e) => e.type === "run.evidence_audit");
    assert.ok(!audit, "无证据的 failed run 不应写 evidence_audit（避免误导 Lead）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== M3-5: 进程式 resume 测试 =====

/** mock 进程式 backend：spawn 计数 + 返回含 events/abort 的 handle */
function createMockProcessBackend() {
  let spawnCount = 0;
  return {
    spawnCount: () => spawnCount,
    backend: {
      async spawn(agent, task) {
        spawnCount += 1;
        const sessionId = `proc_mock_${spawnCount}`;
        return {
          backend: "process",
          backendSessionId: sessionId,
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "replayed" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    },
  };
}

test("TD-265: resume 重放把新进程记进 run.rerun（hostPid）", async () => {
  const dir = await makeTempDir();
  try {
    let spawns = 0;
    const backend = {
      async spawn() {
        spawns += 1;
        return {
          backend: "process",
          backendSessionId: "sess_native_replay",
          hostPid: 5000 + spawns,
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "replayed" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return { id, backend: "claude-code", cwd: dir, ...defined };
      },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, backendFor: () => backend });
    const run1 = await manager.start("proc_agent", { prompt: "original prompt", runId: "replay_host_pid" });
    const resumed = await manager.resume("replay_host_pid");
    await resumed.waitForCompletion({});
    const events = await readTranscript(run1.transcript.filePath);
    assert.equal(events.find((e) => e.type === "session.created").hostPid, 5001);
    assert.equal(events.find((e) => e.type === "run.rerun").hostPid, 5002);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M3-5: 进程式 resume 重放 prompt，产生新 session + run.rerun 事件", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createMockProcessBackend();
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return { id, backend: "claude-code", cwd: dir, ...defined };
      },
      listAgents() { return []; },
    });
    const manager = new RunManager({
      config, readRegistry, backendFor: () => mock.backend,
    });

    // start 一个进程式 run，但不 waitForCompletion（模拟中断，停在 submitted）
    const run1 = await manager.start("proc_agent", { prompt: "original prompt", runId: "proc_run_1" });
    assert.equal(run1.state, "submitted");

    // resume：应重放 prompt（spawn 被再调一次）
    const resumed = await manager.resume("proc_run_1");
    assert.ok(resumed, "resume should return a Run for process backend");
    await resumed.waitForCompletion({});

    // spawn 被调了 2 次（start + resume 重放）
    assert.equal(mock.spawnCount(), 2, "resume should re-spawn for process backend");

    // transcript 有 run.rerun 事件
    const events = await readTranscript(run1.transcript.filePath);
    const rerunEvent = events.find((e) => e.type === "run.rerun");
    assert.ok(rerunEvent, "should have run.rerun event");
    assert.equal(rerunEvent.reason, "replay");
    assert.notEqual(rerunEvent.newSessionId, rerunEvent.originalSessionId);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M3-5: 进程式 resume 终态 run 返回 null（不重放已完成的）", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createMockProcessBackend();
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return { id, backend: "codex", cwd: dir, ...defined };
      },
      listAgents() { return []; },
    });
    const manager = new RunManager({
      config, readRegistry, backendFor: () => mock.backend,
    });
    const run = await manager.start("proc_agent", { prompt: "done already", runId: "proc_run_2" });
    await run.waitForCompletion({});
    // 已 completed → resume 返回 null
    const resumed = await manager.resume("proc_run_2");
    assert.equal(resumed, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== TD-377：resume 的原子认领 / rerun CAS / 新进程清理 =====
//
// 病灶：旧 resume 顺序是 spawn → run.rerun → state(submitted)，转移结果不检查；
// settle/stop/repackage 在 spawn 与 rerun 之间写终态 → "活着的新 worker + 已终态
// 的运行"。本组钉住新顺序（认领 → spawn → rerun）、具名冲突、以及失败路径必须
// 先清理新进程（abort + 核验 + dispose）再抛。

function resumeTestManager(dir, backend, overrides = {}) {
  const config = {
    registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
    timeout: 5000, retries: 0, defaultIsolation: "none",
  };
  const readRegistry = async () => ({
    getAgent(id, overrides2 = {}) {
      const defined = Object.fromEntries(Object.entries(overrides2).filter(([, v]) => v !== undefined));
      return { id, backend: "claude-code", cwd: dir, ...defined };
    },
    listAgents() { return []; },
  });
  return new RunManager({ config, readRegistry, transcriptDir: dir, backendFor: () => backend, ...overrides });
}

/**
 * resume 竞态 backend：第 1 次 spawn（start）返回普通 handle；第 2 次（resume）
 * 交给 onSpawn 定制。计数 abort/dispose 供清理断言。
 */
function resumeRaceBackend({ onSpawn, abortThrows = false, aliveAfterAbort = false } = {}) {
  const calls = { spawn: 0, abort: 0, dispose: 0 };
  const makeHandle = () => ({
    backend: "process",
    backendSessionId: "proc_60001",
    events: async function* () {
      yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "replayed" }] };
      yield { kind: "done", reason: "completed" };
    },
    abort: async () => {
      calls.abort += 1;
      if (abortThrows) throw new Error("abort boom");
    },
    isAlive: () => aliveAfterAbort,
  });
  const backend = {
    replayByRespawn: true,
    async spawn(agent, task) {
      calls.spawn += 1;
      if (calls.spawn === 1) return makeHandle();
      if (typeof onSpawn === "function") return onSpawn({ agent, task, calls, makeHandle });
      return makeHandle();
    },
    async dispose() { calls.dispose += 1; },
  };
  return { backend, calls };
}

async function seedResumable(manager, runId) {
  const started = await manager.start("proc_agent", { prompt: "original prompt", runId });
  assert.equal(started.state, "submitted", "start 后停在 submitted（未 wait）");
  return started;
}

function writeTerminalIn(filePath, runId, agentId = "proc_agent") {
  const t = new JsonlTranscript(filePath, { runId, agentId, initialSeq: 0 });
  return t.transitionState("submitted", "aborted", "external_signal");
}

test("TD-377-R1: resume 顺序钉——认领（resume_claimed）先落盘，spawn 时已可见，run.rerun 在其后", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_order";
    let claimAtSpawn = null;
    const { backend } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const events = await readTranscript(resolveTranscriptPath(dir, runId));
        claimAtSpawn = events.some((e) => e.type === "run.state_change" && e.reason === "resume_claimed");
        return makeHandle();
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const resumed = await manager.resume(runId);
    assert.ok(resumed, "resume 返回 Run");
    assert.equal(claimAtSpawn, true, "spawn 之前认领已落盘（起进程之前认领）");
    const events = await readTranscript(started.transcript.filePath);
    const claimIndex = events.findIndex((e) => e.type === "run.state_change" && e.reason === "resume_claimed");
    const rerunIndex = events.findIndex((e) => e.type === "run.rerun");
    assert.ok(claimIndex >= 0, "认领事件在场");
    assert.ok(rerunIndex > claimIndex, "run.rerun 在认领之后");
    assert.equal(events.some((e) => e.type === "run.state_change" && e.reason === "replay_respawned"), false,
      "旧的 replay_respawned 转移不再写入");
    await resumed.waitForCompletion({});
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R2: 读与认领之间转录长过 → ResumeClaimConflictError(observed_seq_changed)、零 spawn、dispose", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_grow";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: () => { throw new Error("must not spawn after a rejected claim"); },
    });
    backend.preflightInvocation = async () => {
      if (calls.spawn !== 1) return; // start 的预检不动
      const writer = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: "proc_agent" });
      await writer.append("run.event", { kind: "command", command: "echo x" });
    };
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "observed_seq_changed");
    assert.equal(calls.spawn, 1, "零 resume spawn");
    assert.equal(calls.abort, 0, "没起进程 → 不需要清理进程");
    assert.equal(calls.dispose, 1, "认领被拒也 dispose backend 工件");
    const events = await readTranscript(started.transcript.filePath);
    const rejected = events.find((e) => e.type === "run.state_change_rejected");
    assert.ok(rejected, "拒绝审计照常落盘");
    assert.equal(rejected.reason, "observed_seq_changed");
    assert.equal(rejected.attemptedReason, "resume_claimed");
    assert.equal(findState(events), "submitted", "状态未被冲突改变");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R3: 认领时已终态 → ResumeClaimConflictError(terminal)、零 spawn、dispose", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_terminal";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: () => { throw new Error("must not spawn after a terminal claim conflict"); },
    });
    backend.preflightInvocation = async () => {
      if (calls.spawn !== 1) return;
      await writeTerminalIn(resolveTranscriptPath(dir, runId), runId);
    };
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "terminal");
    assert.equal(calls.spawn, 1, "零 resume spawn");
    assert.equal(calls.dispose, 1);
    const events = await readTranscript(started.transcript.filePath);
    assert.equal(findState(events), "aborted", "先到的终态未被覆盖");
    const rejected = events.find((e) => e.type === "run.state_change_rejected");
    // 终态是在证明之后落下的，所以锁内先撞 expectedLastSeq 守卫（审计 reason 是
    // observed_seq_changed）；错误面的 reason 归并看锁内状态——已终态 → terminal。
    assert.ok(rejected, "认领被拒有审计");
    assert.equal(rejected.attemptedReason, "resume_claimed");
    assert.equal(rejected.observedLastSeq > rejected.expectedLastSeq, true, "审计带期望/实读 seq");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R4: spawn 期间落下终态 → rerun 被拒（rerun_rejected）、新 handle 被停且核验、不再写 rerun", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_rerun_rejected";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const handle = makeHandle();
        handle.hostPid = 60002; // 新进程的本机 pid：清理事实应带上它
        await writeTerminalIn(resolveTranscriptPath(dir, runId), runId); // 典型：stop 照旧 pid 认领 aborted
        return handle;
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.equal(calls.spawn, 2, "新进程确实起过");
    assert.equal(calls.abort, 1, "新 handle 被 abort");
    assert.equal(calls.dispose, 1, "最后 dispose backend 工件");
    const events = await readTranscript(started.transcript.filePath);
    assert.equal(events.some((e) => e.type === "run.rerun"), false, "被拒的 rerun 不落盘");
    const verified = events.find((e) => e.type === "run.stop_verified");
    assert.ok(verified, "核验已退出 → stop_verified");
    assert.equal(verified.outcome, "verified", "证停词表与 Run._runCleanup 对齐");
    assert.equal(verified.detail, "rerun_rejected");
    assert.equal(verified.hostPid, 60002, "清理事实带新进程 hostPid（有就带）");
    assert.equal(findState(events), "aborted", "终态仍是先到的 aborted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R4b: 真实 stopRun 在认领与 rerun 之间赢下终态——rerun 被拒、新进程被清理且清理事实在案", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_real_stop";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const handle = makeHandle();
        // 用真实 stopRun（不是裸 transitionState）：resume 已认领 submitted，
        // stop 按旧 session.created 的 proc pid 认领 aborted 并击杀。
        const { stopRun } = await import("../../src/application/runStop.js");
        const current = await readTranscript(started.transcript.filePath);
        const stopResult = await stopRun({
          runId,
          runDir: dir,
          justification: { reason: "worker loops on the same edit", observedSeq: current.at(-1).seq },
          deps: {
            kill: () => ({ called: true, exitCode: 0 }),
            isAlive: () => false,
            identify: async () => ({ verdict: "same", basis: "identity_confirmed" }),
            alert: async () => {},
          },
        });
        assert.equal(stopResult.terminalAccepted, true, `夹具：真实 stop 赢下终态 ${JSON.stringify(stopResult)}`);
        return handle;
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.equal(calls.abort, 1, "新进程被清理（abort）");
    assert.equal(calls.dispose, 1, "清理收尾 dispose");
    const events = await readTranscript(started.transcript.filePath);
    assert.equal(findState(events), "aborted", "真实 stop 的终态保留");
    assert.equal(events.some((e) => e.type === "run.rerun"), false, "被拒的 rerun 不落盘");
    const cleanup = events.find((e) => e.type === "run.stop_verified" && e.path === "resume_claim_cleanup");
    assert.ok(cleanup, "清理有核验事实（与 stop 自己的 stop_verified 分开）");
    assert.equal(cleanup.detail, "rerun_rejected");
    assert.equal(cleanup.outcome, "verified");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R5: abort 抛错 + abort 后仍存活 → run.stop_unverified（detail 写明冲突），告警落盘", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_alive";
    const { backend, calls } = resumeRaceBackend({
      abortThrows: true,
      aliveAfterAbort: true,
      onSpawn: async ({ makeHandle }) => {
        const handle = makeHandle();
        await writeTerminalIn(resolveTranscriptPath(dir, runId), runId);
        return handle;
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.equal(calls.abort, 1, "abort 抛错不影响继续核验");
    assert.equal(calls.dispose, 1);
    const events = await readTranscript(started.transcript.filePath);
    const unverified = events.find((e) => e.type === "run.stop_unverified");
    assert.ok(unverified, "仍存活 → stop_unverified");
    assert.equal(unverified.outcome, "alive", "与 _runCleanup/registry 的 outcome 词表一致");
    assert.equal(unverified.detail, "rerun_rejected", "冲突 detail 写明");
    assert.equal(unverified.abortFailed, true, "abort 抛错如实入事实");
    assert.equal(events.some((e) => e.type === "run.stop_verified"), false, "不声称已停");
    const alertsPath = join(dirname(started.transcript.filePath), "ALERTS.log");
    assert.ok(existsSync(alertsPath), "走既有告警通道（ALERTS.log）");
    const alertText = readFileSync(alertsPath, "utf8");
    assert.match(alertText, /stop_unverified/);
    assert.match(alertText, /detail=rerun_rejected/);
    assert.match(alertText, /abort attempted, failed/);
    assert.equal(alertText.includes("abort sent"), false, "abort 抛错时不得写 abort sent");
    assert.match(alertText, /outcome=alive/, "告警带上核验结论");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 30_000 });

test("TD-377-R6: rerun 追加失败 → 先清理新进程再抛原错误", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_append_fail";
    const { backend, calls } = resumeRaceBackend();
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const realAppend = JsonlTranscript.prototype.appendUnlessTerminal;
    JsonlTranscript.prototype.appendUnlessTerminal = async function patched() {
      throw new Error("rerun append boom");
    };
    try {
      await assert.rejects(manager.resume(runId), /rerun append boom/);
    } finally {
      JsonlTranscript.prototype.appendUnlessTerminal = realAppend;
    }
    assert.equal(calls.abort, 1, "清理新进程：abort 已调用");
    assert.equal(calls.dispose, 1, "清理收尾：dispose 已调用");
    const events = await readTranscript(started.transcript.filePath);
    const verified = events.find((e) => e.type === "run.stop_verified");
    assert.ok(verified, "已核验退出 → stop_verified");
    assert.equal(verified.detail, "post_spawn_error", "非冲突错误也写明清理来源");
    assert.equal(events.some((e) => e.type === "run.rerun"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R7: serve 形 handle（无本机 pid）只能 abort，写 stop_unverified 并注明原因", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_serve";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const { isAlive, ...rest } = makeHandle();
        await writeTerminalIn(resolveTranscriptPath(dir, runId), runId);
        return { ...rest, backendSessionId: "sess_serve_1" };
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.equal(calls.abort, 1, "仍发 abort");
    assert.equal(calls.dispose, 1);
    const events = await readTranscript(started.transcript.filePath);
    const unverified = events.find((e) => e.type === "run.stop_unverified");
    assert.ok(unverified, "无 pid 无法核验 → stop_unverified");
    assert.equal(unverified.outcome, "no_local_pid");
    assert.equal(unverified.detail, "rerun_rejected");
    assert.equal(events.some((e) => e.type === "run.stop_verified"), false, "不声称已停");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R8: 前台 resume spawn 失败——最后一条转移是 resume_claimed、findState=submitted、无 run.error", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_spawn_fail";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: () => { throw new Error("resume spawn boom"); },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    await assert.rejects(manager.resume(runId), /resume spawn boom/);
    assert.equal(calls.spawn, 2);
    assert.equal(calls.dispose, 1, "spawn 失败就地 dispose（既有契约）");
    const events = await readTranscript(started.transcript.filePath);
    const lastTransition = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastTransition.reason, "resume_claimed", "认领已落盘（起进程之前）");
    assert.equal(findState(events), "submitted");
    assert.equal(events.some((e) => e.type === "run.error" && e.phase === "resume"), false,
      "前台 resume 不写 run.error（原错误上抛）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R9: 外 run 伪造终态不得把 observed_seq_changed 错标成 terminal（冲突原因按本 runId 判定）", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_foreign_terminal";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: () => { throw new Error("must not spawn after a rejected claim"); },
    });
    // 读与认领之间：本 run 的普通事件让转录长过（真 seq 变化）。
    backend.preflightInvocation = async () => {
      if (calls.spawn !== 1) return;
      const writer = new JsonlTranscript(resolveTranscriptPath(dir, runId), { runId, agentId: "proc_agent" });
      await writer.append("run.event", { kind: "command", command: "echo x" });
    };
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    // 本 run 读快照之前：外 run 伪造终态尾条（无 seq，不影响 expectedLastSeq）。
    writeFileSync(started.transcript.filePath, `${JSON.stringify({
      ts: new Date().toISOString(), type: "run.state_change",
      runId: "run_evil", agentId: "proc_agent", from: "running", to: "completed", reason: "evil",
    })}\n`, { encoding: "utf8", flag: "a" });

    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "observed_seq_changed",
      "外 run 终态不得把 seq 变化错标成 terminal（绑定判定）");
    assert.equal(calls.spawn, 1, "零 resume spawn");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R10: 核验探针抛错不盖原错误——写 probe_error 清理事实，主错误仍是具名冲突", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_probe_error";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const handle = makeHandle();
        handle.isAlive = () => { throw new Error("probe boom"); };
        await writeTerminalIn(resolveTranscriptPath(dir, runId), runId);
        return handle;
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `核验失败不得盖掉原错误，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.equal(calls.dispose, 1);
    const events = await readTranscript(started.transcript.filePath);
    const unverified = events.find((e) => e.type === "run.stop_unverified");
    assert.ok(unverified, "核验出错 → stop_unverified");
    assert.equal(unverified.outcome, "probe_error");
    assert.equal(unverified.detail, "rerun_rejected");
    assert.equal(events.some((e) => e.type === "run.stop_verified"), false, "不声称已停");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377-R11: serve 形 handle 有会话静默探针 → 走 verifyStopQuiet 核验（不是直接记 no_local_pid）", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_serve_probe";
    const probeCalls = { status: 0, session: 0, messages: 0 };
    const { backend, calls } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const { isAlive, ...rest } = makeHandle();
        await writeTerminalIn(resolveTranscriptPath(dir, runId), runId);
        return {
          ...rest,
          backendSessionId: "session_resume_cleanup",
          serveUrl: "http://127.0.0.1:4310",
          // 基线即 busy → verifyStopQuiet 立即判未静默（不睡眠、不发真实请求）。
          sessionStatus: async () => { probeCalls.status += 1; return "busy"; },
          session: async () => {
            probeCalls.session += 1;
            return { tokens: { input: 1, output: 1 } };
          },
          messages: async () => { probeCalls.messages += 1; return { data: [] }; },
        };
      },
    });
    const manager = resumeTestManager(dir, backend);
    const started = await seedResumable(manager, runId);
    const error = await manager.resume(runId).then(() => null, (e) => e);
    assert.ok(error instanceof ResumeClaimConflictError, `应抛具名冲突，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.equal(calls.abort, 1);
    assert.ok(probeCalls.status >= 1, "会话静默探针确实被调用");
    const events = await readTranscript(started.transcript.filePath);
    const unverified = events.find((e) => e.type === "run.stop_unverified");
    assert.ok(unverified, "探针判未静默 → stop_unverified");
    assert.equal(unverified.outcome, "alive");
    assert.equal(unverified.method, "abort+verify");
    assert.equal(unverified.detail, "rerun_rejected");
    assert.equal(events.some((e) => e.type === "run.stop_verified"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-377 续修二: serve 核验有总期限——探针永不返回时按期收口为 probe_error，原冲突照常抛", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_td377_probe_deadline";
    const { backend, calls } = resumeRaceBackend({
      onSpawn: async ({ makeHandle }) => {
        const { isAlive, ...rest } = makeHandle();
        await writeTerminalIn(resolveTranscriptPath(dir, runId), runId);
        return {
          ...rest,
          backendSessionId: "session_never_quiet",
          serveUrl: "http://127.0.0.1:4310",
          // 永不完结的探针：不设总期限时清理会一直挂着。
          sessionStatus: () => new Promise(() => {}),
          session: () => new Promise(() => {}),
          messages: () => new Promise(() => {}),
        };
      },
    });
    // 测试把生产 30s 期限缩短到 50ms（RunManager 注入缝）。
    const manager = resumeTestManager(dir, backend, { resumeCleanupProbeDeadlineMs: 50 });
    const started = await seedResumable(manager, runId);
    const startedAt = Date.now();
    const error = await manager.resume(runId).then(() => null, (e) => e);
    const elapsedMs = Date.now() - startedAt;
    assert.ok(error instanceof ResumeClaimConflictError, `原冲突必须是主错误，实际 ${error}`);
    assert.equal(error.reason, "rerun_rejected");
    assert.ok(elapsedMs < 5000, `清理必须在期限内收口（实际 ${elapsedMs}ms）`);
    assert.equal(calls.dispose, 1, "到期不阻止 dispose");
    const events = await readTranscript(started.transcript.filePath);
    const unverified = events.find((e) => e.type === "run.stop_unverified");
    assert.ok(unverified, "到期 → stop_unverified");
    assert.equal(unverified.outcome, "probe_error");
    assert.equal(unverified.detail, "rerun_rejected");
    assert.equal(unverified.method, "abort+verify");
    assert.ok(existsSync(join(dirname(started.transcript.filePath), "ALERTS.log")), "照常告警");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 10_000 });

// ===== M4-3: metrics 消费测试 =====

test("M4-3: metrics 事件被消费并写入 transcript", async () => {
  const dir = await makeTempDir();
  try {
    // mock 进程式 backend：events 流 emit metrics + done
    const mockBackend = {
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "proc_m4",
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "hi" }] };
            yield { kind: "metrics", tokens: { input: 100, output: 50 }, costUsd: 0.01 };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return { id, backend: "claude-code", cwd: dir, ...defined };
      },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, backendFor: () => mockBackend });
    const run = await manager.start("test", { prompt: "hi", runId: "m4_metrics_test" });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true);
    assert.ok(result.metrics, "waitResult should have metrics");
    assert.equal(result.metrics.tokens.input, 100);
    assert.equal(result.metrics.tokens.output, 50);
    assert.equal(result.metrics.costUsd, 0.01);

    // transcript 应有 run.metrics 事件
    const events = await readTranscript(run.transcript.filePath);
    const metricsEvent = events.find((e) => e.type === "run.metrics");
    assert.ok(metricsEvent, "transcript should have run.metrics event");
    assert.equal(metricsEvent.tokens.input, 100);
    assert.equal(metricsEvent.costUsd, 0.01);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-333 写侧: run.metrics 带后端声明的 usageScope/firstRequest；codex 式 input 保留总量使闸门按原值触发", async () => {
  const dir = await makeTempDir();
  try {
    const mock = {
      backend: {
        usageScope: "session",
        inputIncludesCacheRead: true,
        async spawn() {
          return {
            backend: "process",
            backendSessionId: "proc_td333",
            events: async function* () {
              yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] };
              yield {
                kind: "metrics",
                tokens: { input: 200, output: 10, cacheRead: 120 },
                firstRequest: { input: 100, cacheRead: 20 },
              };
              yield { kind: "done", reason: "completed" };
            },
            abort: async () => {},
          };
        },
      },
    };
    const manager = budgetManager(dir, mock, { tokenBudget: 150, tokenBudgetMultiplier: 1 });
    const run = await manager.start("a", { prompt: "go" });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.budgetExceeded, true,
      "input 保留 200（+output 10）才超 150；若被减成 80 则不会触发");

    const events = await readTranscript(run.transcript.filePath);
    const metricsEvent = events.find((event) => event.type === "run.metrics");
    assert.ok(metricsEvent, "transcript 应有 run.metrics 事件");
    assert.equal(metricsEvent.usageScope, "session", "写侧带上后端声明的范围");
    assert.deepEqual(metricsEvent.firstRequest, { input: 100, cacheRead: 20 },
      "有逐请求用量时写侧带上第一个请求");
    assert.equal(metricsEvent.tokens.input, 200, "input 保留上游总量");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M4-3: 无 metrics 事件时 waitResult.metrics 为 null（不崩溃）", async () => {
  const dir = await makeTempDir();
  try {
    const mockBackend = {
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "proc_nom",
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "hi" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return { id, backend: "claude-code", cwd: dir, ...defined };
      },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, backendFor: () => mockBackend });
    const run = await manager.start("test", { prompt: "hi", runId: "m4_no_metrics" });
    const result = await run.waitForCompletion({});
    assert.equal(result.metrics, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== M6-2: 证据事件落盘 =====

/** mock backend，注入含证据事件的流 */
function createMockEvidenceBackend(events) {
  return {
    async spawn(agent, task) {
      return {
        backend: "process",
        backendSessionId: "proc_evidence",
        events: async function* () {
          for (const ev of events) yield ev;
        },
        abort: async () => {},
        isAlive: () => false,
      };
    },
  };
}

function makeProcessManager(dir, mockBackend) {
  const config = {
    registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 5000,
    timeout: 5000, retries: 0, defaultIsolation: "none",
  };
  const readRegistry = async () => ({
    getAgent(id, overrides = {}) {
      const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
      return { id, backend: "claude-code", cwd: dir, ...defined };
    },
    listAgents() { return []; },
  });
  return new RunManager({ config, readRegistry, backendFor: () => mockBackend });
}

test("M6-2: 证据事件写入 transcript run.event，含原始 kind", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] },
      { kind: "command", command: "npm test", exitCode: 0 },
      { kind: "file_written", path: "src/result.js" },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "do it" });
    await run.waitForCompletion({});

    const transcript = await readTranscript(run.transcript.filePath);
    const runEvents = transcript.filter((e) => e.type === "run.event");
    // N4 后 message 也落 run.event（kind=message），故 3 个：message + command + file_written
    assert.equal(runEvents.length, 3, "should have 3 run.event (message + command + file_written)");
    assert.equal(runEvents[0].kind, "message");
    assert.equal(runEvents[0].role, "assistant");
    assert.equal(runEvents[1].kind, "command");
    assert.equal(runEvents[1].command, "npm test");
    assert.equal(runEvents[1].exitCode, 0);
    assert.equal(runEvents[2].kind, "file_written");
    assert.equal(runEvents[2].path, "src/result.js");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-2: 证据事件不触发状态转移（state 仍由 message/done 驱动）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "echo hi", exitCode: 0 },
      { kind: "tool_use", tool: "Grep", input: { pattern: "x" } },
      { kind: "tool_result", tool: "Grep", output: "no match", isError: false },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "go" });
    await run.waitForCompletion({});

    const transcript = await readTranscript(run.transcript.filePath);
    const stateChanges = transcript.filter((e) => e.type === "run.state_change");
    const transitions = stateChanges.map((e) => `${e.from}→${e.to}(${e.reason})`);
    // 证据事件不应出现在状态转移链里
    assert.deepEqual(transitions, [
      "null→pending(created)",
      "pending→submitted(spawned)",
      "submitted→running(first_message)",
      "running→completed(done)",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-56: first active tool/command/metrics event marks run as running", async () => {
  const cases = [
    { name: "tool_use", event: { kind: "tool_use", tool: "Read", input: { path: "package.json" } } },
    { name: "command", event: { kind: "command", command: "npm test", exitCode: 0 } },
    { name: "metrics", event: { kind: "metrics", tokens: { input: 1, output: 0 }, costUsd: 0.001 } },
  ];

  for (const { name, event } of cases) {
    const dir = await makeTempDir();
    try {
      const manager = makeProcessManager(dir, createMockEvidenceBackend([
        event,
        { kind: "done", reason: "completed" },
      ]));
      const run = await manager.start("test", { prompt: "go", runId: `first_${name}` });
      await run.waitForCompletion({});

      const transcript = await readTranscript(run.transcript.filePath);
      const transitions = transcript
        .filter((e) => e.type === "run.state_change")
        .map((e) => `${e.from}→${e.to}(${e.reason})`);
      assert.deepEqual(transitions, [
        "null→pending(created)",
        "pending→submitted(spawned)",
        "submitted→running(first_event)",
        "running→completed(done)",
      ], `${name} should mark running before completion`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ===== M12-21B/21C: durable completed_empty marker — RunManager/transcript causality =====
//
// ProcessBackend stamps the closed-set completed_empty marker on a no-effect
// completion (proven directly in processBackend.test.js). These tests prove the
// REST of the chain RunManager owns: the marker is captured from the accepted
// done event, persisted on the run.completed fact (bound to the run envelope
// runId), and the read-only diagnosis (diagnoseFailure) consumes that durable
// marker — under the M12-21C trust boundary — only because it is diagnosed with
// the REAL runId matching run.completed.runId. A valid completion carries none.

test("M12-21C: no-effect completion → terminal completed + bound run.completed.completionMarker; diagnosis (real runId) projects no_effect/completed_empty", async () => {
  const dir = await makeTempDir();
  const runId = "m12_21c_no_effect";
  try {
    // Mirrors a real exit-0 / parser-done(completed) no-effect run: the runtime
    // streamed (transport activity) but did no model work, so ProcessBackend
    // stamps completed_empty on the done event.
    const events = [
      { kind: "runtime_activity", status: "streaming" },
      { kind: "done", reason: "completed", marker: "completed_empty" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "noop", runId });
    const result = await run.waitForCompletion({});

    // Terminal truth: state=completed (transport success) — NOT a new terminal
    // state, NOT auto-retry/stop. completed_empty is a marker, not a verdict.
    assert.equal(result.completed, true, "no-effect completion is still terminal completed");
    assert.equal(findState(await readTranscript(run.transcript.filePath)), "completed");

    const transcript = await readTranscript(run.transcript.filePath);
    // The closed-set marker is persisted on the accepted run.completed fact,
    // bound to the run envelope runId (the trust boundary needs a matching runId).
    const completedFact = transcript.find((e) => e.type === "run.completed");
    assert.ok(completedFact, "run.completed fact was written");
    assert.equal(completedFact.runId, runId, "run.completed carries the run envelope runId");
    assert.equal(completedFact.completionMarker, "completed_empty", "durable marker persisted on run.completed");
    // Terminal state_change to completed is present.
    assert.ok(
      transcript.some((e) => e.type === "run.state_change" && e.to === "completed"),
      "terminal completed state_change present",
    );

    // Read-only diagnosis consumes the durable marker via the trust boundary:
    // the REAL runId binds run.completed.runId → no_effect / completed_empty.
    const d = diagnoseFailure(transcript, runId);
    assert.equal(d.category, "no_effect");
    assert.equal(d.code, "completed_empty");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-21C: valid completion (assistant text) → run.completed carries NO marker; diagnosis (real runId)=none", async () => {
  const dir = await makeTempDir();
  const runId = "m12_21c_valid";
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "review looks good" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "review", runId });
    await run.waitForCompletion({});

    const transcript = await readTranscript(run.transcript.filePath);
    const completedFact = transcript.find((e) => e.type === "run.completed");
    assert.ok(completedFact, "run.completed fact was written");
    assert.equal(completedFact.completionMarker, undefined, "valid output carries no marker");
    const d = diagnoseFailure(transcript, runId);
    assert.equal(d.category, "none", "valid completion is not diagnosed as no-effect");
    assert.equal(d.code, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-2: waitForCompletion 返回值含 evidence 数组，顺序与到达一致", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "npm test", exitCode: 0 },
      { kind: "file_written", path: "a.js" },
      { kind: "file_written", path: "b.js" },
      { kind: "command", command: "echo done", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "go" });
    const result = await run.waitForCompletion({});

    assert.ok(Array.isArray(result.evidence), "evidence should be an array");
    assert.equal(result.evidence.length, 4, "4 evidence events");
    assert.equal(result.evidence[0].kind, "command");
    assert.equal(result.evidence[0].command, "npm test");
    assert.equal(result.evidence[1].kind, "file_written");
    assert.equal(result.evidence[1].path, "a.js");
    assert.equal(result.evidence[3].kind, "command");
    assert.equal(result.evidence[3].command, "echo done");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-2: 无证据事件的 run，evidence 为空数组（向后兼容）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "hi" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "hi" });
    const result = await run.waitForCompletion({});

    assert.deepEqual(result.evidence, []);
    assert.equal(result.completed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== M6-6: scorecard 接入状态机（opt-in 硬门控）=====

test("M6-6: 无 scorecard 配置 → done(completed) 直接 completed（旧行为不变）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "hi" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "hi" });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true);
    assert.equal(run.state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-6: scorecard rules 在 options 传入，证据满足 → completed", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "echo hi", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireCommands: ["echo hi"] } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true);
    assert.equal(run.state, "completed");

    const transcript = await readTranscript(run.transcript.filePath);
    const scEvent = transcript.find((e) => e.type === "scorecard.checked");
    assert.ok(scEvent, "should have scorecard.checked event");
    assert.equal(scEvent.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("0072: 退出码推断按 backend 的 reportsCommandExitCode 声明门控——未声明的 backend 上 requireCommands 不再靠推断通过", async () => {
  const events = [
    { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
    { kind: "command", command: "npm test", toolCallId: "call_1" },
    { kind: "tool_result", tool: "call_1", output: "ok", isError: false },
    { kind: "done", reason: "completed" },
  ];
  const commandsCheckOf = async (run) => {
    const transcript = await readTranscript(run.transcript.filePath);
    return transcript.find((e) => e.type === "scorecard.checked").checks.find((c) => c.name === "commandsPassed");
  };
  const dirUndeclared = await makeTempDir();
  try {
    const manager = makeProcessManager(dirUndeclared, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireCommands: ["npm test"] } },
    });
    await run.waitForCompletion({});
    assert.equal(run.state, "failed", "工具结束 ≠ exit 0：未声明的 backend 不推断");
    const check = await commandsCheckOf(run);
    assert.equal(check.passed, false);
    assert.ok(check.detail.includes("requireAcceptance"));
  } finally {
    rmSync(dirUndeclared, { recursive: true, force: true });
  }
  const dirDeclared = await makeTempDir();
  try {
    const backend = { ...createMockEvidenceBackend(events), reportsCommandExitCode: true };
    const manager = makeProcessManager(dirDeclared, backend);
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireCommands: ["npm test"] } },
    });
    await run.waitForCompletion({});
    assert.equal(run.state, "completed", "声明能产出退出码证据的 backend 照旧推断");
    assert.equal((await commandsCheckOf(run)).passed, true);
  } finally {
    rmSync(dirDeclared, { recursive: true, force: true });
  }
});

test("M6-6: scorecard requireCommands 不满足 → failed + scorecard.checked passed:false", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "echo hi", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireCommands: ["npm test"] } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, false);
    assert.equal(result.failed, true);
    assert.equal(run.state, "failed");

    const transcript = await readTranscript(run.transcript.filePath);
    const scEvent = transcript.find((e) => e.type === "scorecard.checked");
    assert.ok(scEvent);
    assert.equal(scEvent.passed, false);

    const lastChange = transcript.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastChange.to, "failed");
    assert.equal(lastChange.reason, "scorecard_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-6: scorecard requireFiles 文件不存在 → failed", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "file_written", path: "result.js" },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireFiles: ["result.js"] } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, false);
    assert.equal(run.state, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-6: scorecard 失败时返回值含 scorecard 结果", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireEvidence: true } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, false);
    assert.ok(result.scorecard, "should return scorecard result");
    assert.equal(result.scorecard.passed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M6-6: agent.scorecard 定义（options 不传时用 agent 配置）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "npm test", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    // 自定义 readRegistry 让 agent 带 scorecard
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 5000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id, overrides = {}) {
        const defined = Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined));
        return {
          id, backend: "claude-code", cwd: dir,
          scorecard: { rules: { requireCommands: ["npm test"] } },
          ...defined,
        };
      },
      listAgents() { return []; },
    });
    const manager = new RunManager({
      config, readRegistry, backendFor: () => createMockEvidenceBackend(events),
    });
    const run = await manager.start("test", { prompt: "go" });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true);
    const transcript = await readTranscript(run.transcript.filePath);
    const scEvent = transcript.find((e) => e.type === "scorecard.checked");
    assert.ok(scEvent);
    assert.equal(scEvent.passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== P4 融合项 #4（决策C warn-only）：scorecard mode:"warn" 不阻断 completed =====
// 决策C：默认 requireEvidence 可 warn-only——记门结果（scorecard.checked passed:false +
// scorecard.warn 事件）但不转 failed，run 仍 completed。渐进引导而非硬拦。
// 规则里带 mode:"warn" 即 warn-only；不带（默认 gate）仍是 M6-6 硬门。

test("P4-T4 决策C: scorecard rules 带 mode:warn + 证据不满足 → 仍 completed（不阻断）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "echo hi", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      // requireCommands 没满足（跑了 echo hi 不是 npm test），但 mode:warn → 不阻断
      scorecard: { rules: { requireCommands: ["npm test"], mode: "warn" } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true, "warn-only：证据不满足仍 completed（不阻断）");
    assert.equal(run.state, "completed");

    const transcript = await readTranscript(run.transcript.filePath);
    const scEvent = transcript.find((e) => e.type === "scorecard.checked");
    assert.ok(scEvent, "仍记 scorecard.checked");
    assert.equal(scEvent.passed, false, "门结果如实记录 passed:false");

    const warnEvent = transcript.find((e) => e.type === "scorecard.warn");
    assert.ok(warnEvent, "warn-only 失败应记 scorecard.warn 事件");

    // 最终态是 completed 不是 failed
    const lastChange = transcript.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastChange.to, "completed", "warn-only 不转 failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P4-T4 决策C: mode:warn 但证据满足 → completed（与 gate 行为一致，无 warn 事件）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "npm test", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      scorecard: { rules: { requireCommands: ["npm test"], mode: "warn" } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true);
    const transcript = await readTranscript(run.transcript.filePath);
    assert.equal(transcript.find((e) => e.type === "scorecard.warn"), undefined, "证据满足不应记 warn");
    assert.equal(transcript.find((e) => e.type === "scorecard.checked").passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P4-T4 决策C: 不带 mode（默认 gate）证据不满足 → 仍 failed（向后兼容不变）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "echo hi", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      // 不带 mode → 默认 gate（M6-6 旧行为）
      scorecard: { rules: { requireCommands: ["npm test"] } },
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, false, "默认 gate：证据不满足 → failed（向后兼容）");
    assert.equal(run.state, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// M8-1：默认 scorecard（warn 模式 + 升级开关）
//
// 设计：run 不传任何 scorecard 参数时，默认带 { requireEvidence:true, mode:"warn" }。
// 这是把"防伪完成"从 opt-in 升级为默认行为——但用 warn（不阻塞完成，只记留痕）做渐进引导，
// 不用 hard（回归风险高）。Lead 用 --scorecard-mode 在三个状态间切：
//   warn（默认）| hard（升级硬闸，无证据→failed）| off（完全关闭，恢复旧 opt-in 行为）
//
// 契约：start() 新增 scorecardMode 选项；resolveScorecardRules 接收 scorecardMode。
// 优先级：显式 scorecard > scorecardMode（warn/hard/off）。
// ---------------------------------------------------------------------------

test("M8-1: 无任何 scorecard 参数 → 默认 requireEvidence:warn（不阻塞完成，记 warn 事件）", async () => {
  const dir = await makeTempDir();
  try {
    // 无证据：只有 assistant 文本，无 command/file evidence
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "done" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "go" }); // 不传 scorecard 任何参数
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true, "默认 warn：无证据仍 completed（不阻塞）");
    assert.equal(run.state, "completed");

    const transcript = await readTranscript(run.transcript.filePath);
    const scEvent = transcript.find((e) => e.type === "scorecard.checked");
    assert.ok(scEvent, "默认开启：应记 scorecard.checked（即使无显式 rules）");
    assert.equal(scEvent.passed, false, "无证据 → 门结果 passed:false 如实记录");

    const warnEvent = transcript.find((e) => e.type === "scorecard.warn");
    assert.ok(warnEvent, "默认 warn：无证据应记 scorecard.warn 留痕");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M8-1: scorecardMode:hard 升级 → 无证据 → failed（硬闸升级）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "done" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "go", scorecardMode: "hard" });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, false, "hard 模式：无证据 → failed");
    assert.equal(run.state, "failed");
    const transcript = await readTranscript(run.transcript.filePath);
    const lastChange = transcript.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastChange.reason, "scorecard_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M8-1: scorecardMode:off → 完全关闭默认（无 scorecard.checked，恢复旧 opt-in 行为）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "done" }] },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", { prompt: "go", scorecardMode: "off" });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true, "off：完全关闭，旧行为不变");
    const transcript = await readTranscript(run.transcript.filePath);
    assert.equal(
      transcript.find((e) => e.type === "scorecard.checked"),
      undefined,
      "off 模式：不应记 scorecard.checked（完全关闭）",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M8-1: 显式 scorecard 优先于 scorecardMode（显式 rules 不受默认影响）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "npm test", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    const run = await manager.start("test", {
      prompt: "go",
      // 显式传 rules，即使全局 scorecardMode 是 hard 也不应被默认覆盖
      scorecard: { rules: { requireCommands: ["npm test"] } },
      scorecardMode: "hard",
    });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true, "显式 rules 满足 → completed");
    const transcript = await readTranscript(run.transcript.filePath);
    const scEvent = transcript.find((e) => e.type === "scorecard.checked");
    assert.ok(scEvent);
    assert.equal(scEvent.passed, true, "显式 rules 满足证据");
    // 关键：不应记 warn（显式 rules + 证据满足，hard 模式也放行）
    assert.equal(transcript.find((e) => e.type === "scorecard.warn"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M8-1: 默认 warn + 证据满足 → completed（无 warn 事件，与正常 hard 一致）", async () => {
  const dir = await makeTempDir();
  try {
    const events = [
      { kind: "message", role: "assistant", parts: [{ type: "text", text: "go" }] },
      { kind: "command", command: "npm test", exitCode: 0 },
      { kind: "done", reason: "completed" },
    ];
    const manager = makeProcessManager(dir, createMockEvidenceBackend(events));
    // 不传任何 scorecard 参数 → 默认 warn，但证据满足 → 不应记 warn
    const run = await manager.start("test", { prompt: "go" });
    const result = await run.waitForCompletion({});

    assert.equal(result.completed, true);
    const transcript = await readTranscript(run.transcript.filePath);
    assert.equal(transcript.find((e) => e.type === "scorecard.warn"), undefined, "证据满足不应记 warn");
    assert.equal(transcript.find((e) => e.type === "scorecard.checked").passed, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 会话兜底 abort（事故修复，2026-06-17）
//
// 背景：serve 家族后端（现行 kimi-web）的 HTTP session 在 run 结束后可能继续
// 生成。对会自然停止的模型（GLM）无害，但对无限多轮模型（DeepSeek-v4-flash）是
// quota 黑洞——run 已 completed/timed_out/failed，serve 端 session 还在无限生成。
//
// 真实事故（06-17，当时用 opencode-serve）：一次 researcher(deepseek) run 超时后，RunManager 只写了 run.timed_out，
// 没有发送 serve session abort，DeepSeek 在后台烧光了用户当日 quota。
//
// 契约：RunManager 在任何终态（completed/failed/timed_out）的清理路径里，
// 必须调一次 handle.abort() 兜底发送 serve 端 abort（HTTP 类 backend）。
// 进程式 backend 进程死了就是死了，abort 是 no-op（幂等，不报错）。
// ---------------------------------------------------------------------------

/**
 * 构造一个 mock backend，handle.abort 计数 + events 按 scenario 产出。
 * scenario: "completed" | "failed" | "hang"（hang = 永不 emit done，直到 signal
 * 被 abort）| "hang-then-complete"（TD-151：跨过等待窗 deadline 沉默 hangMs 后自然
 * 完成——到期=通知不杀的构造形状）
 */
function createSessionKillBackend(scenario, { hangMs = 120 } = {}) {
  let abortCalls = 0;
  const backend = {
    async spawn(agent, task) {
      return {
        backend: "kimi-web",
        backendSessionId: "ses_kill_test",
        messageId: "msg_kill",
        admittedSeq: null,
        // events 工厂：waitForCompletion 传 (signal, opts)
        events: async function* (signal, opts) {
          const interval = opts?.pollInterval ?? 10;
          // 先 emit 一个 message 让状态进 running
          yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "x" }] };
          if (scenario === "completed") {
            yield { kind: "done", reason: "completed" };
          } else if (scenario === "failed") {
            yield { kind: "done", reason: "failed", error: "boom" };
          } else if (scenario === "hang") {
            // 永不 emit done，直到 signal 被 abort（显式 stop / 外部打断）
            while (!signal?.aborted) {
              await new Promise((r) => setTimeout(r, interval));
            }
          } else if (scenario === "hang-then-complete") {
            // TD-151：沉默跨过 deadline（hangMs > waitTimeout），然后自然完成。
            await new Promise((r) => setTimeout(r, hangMs));
            yield { kind: "done", reason: "completed" };
          }
        },
        abort: async () => { abortCalls += 1; },
      };
    },
    // resume 路径用不到，占位
    async streamEvents() { throw new Error("not used"); },
    async abort() { abortCalls += 1; },
  };
  return { backend, abortCalls: () => abortCalls };
}

test("事故修复: run completed 后必须兜底 abort serve session（防 deepseek 黑洞）", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createSessionKillBackend("completed");
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "kimi-web", serveUrl: "http://x", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, backendFor: () => mock.backend });
    const run = await manager.start("a", { prompt: "go" });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.completed, true);
    assert.equal(run.state, "completed");
    assert.equal(mock.abortCalls(), 1,
      "completed 后 handle.abort 必须被调一次（兜底发送 serve abort）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("事故修复: run failed 后必须兜底 abort serve session", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createSessionKillBackend("failed");
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 2000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "kimi-web", serveUrl: "http://x", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, backendFor: () => mock.backend });
    const run = await manager.start("a", { prompt: "go" });
    await assert.rejects(() => run.waitForCompletion({ pollInterval: 5 }), /boom/);
    assert.equal(run.state, "failed");
    assert.equal(mock.abortCalls(), 1,
      "failed 后 handle.abort 必须被调一次（兜底发送 serve abort）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// TD-151（ADR-0030）迁移：原断言"hang → 超时 → timed_out 后兜底 abort serve session"。
// 到期不再产生 timed_out——事故契约（任何终态的清理路径必须兜底 abort serve session，
// 防 deepseek quota 黑洞）本身与终态种类无关，改为在"到期后自然 completed"形状上钉
// （迁移理由见实施说明 TD-151-B）。
test("事故修复（TD-151 迁移）: 到期后自然 completed 的清理路径必须兜底 abort serve session（防 deepseek 黑洞）", async () => {
  const dir = await makeTempDir();
  try {
    // 沉默 120ms 跨过 deadline（80ms）后自然完成。
    const mock = createSessionKillBackend("hang-then-complete", { hangMs: 120 });
    const config = {
      registry: "x", runDir: dir, pollInterval: 10, waitTimeout: 80,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "kimi-web", serveUrl: "http://x", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, backendFor: () => mock.backend });
    const run = await manager.start("a", { prompt: "go" });
    const result = await run.waitForCompletion({ pollInterval: 5, waitTimeout: 80 });
    assert.equal(result.completed, true, "到期后应自然 completed（通知不杀）");
    assert.equal(run.state, "completed");
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(events.some((e) => e.type === "run.observation_deadline_reached"),
      "到期事实应落盘");
    assert.equal(events.some((e) => e.type === "run.timed_out"), false);
    assert.equal(mock.abortCalls(), 1,
      "终态清理路径必须兜底 abort 一次（事故主因：终态后未发送 serve abort）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// token 预算硬闸门（S1-1，事故修复 2026-06-18）
//
// 背景：06-18 事故证明（当时后端为 opencode-serve），即使 abort 被调（TD-35），serve 端 session
// 仍可能继续烧 token（TD-37）。唯一不依赖 abort 是否生效的防线是：本地累计
// token 超阈值即强制终止 run，不再依赖后端"真的停了"。
//
// 契约：waitForCompletion 收到 metrics 事件时累计 effectiveTokens =
//   (input + output + reasoning) × multiplier。超 agent.tokenBudget 即转 failed
//   （reason=budget_exceeded），写 run.budget_exceeded，走 _runCleanup 兜底 abort。
//   未配 tokenBudget 的 agent 不启用闸门（向后兼容）。
//
// 计量口径：serve 端 session 计量比 provider 账单偏小 1-2 数量级（cache read/
// context 重发不计），故用 multiplier（默认 100）逼近 provider 计费。
// ---------------------------------------------------------------------------

/**
 * 构造一个 mock backend，产出可控的 metrics 事件流。
 * mode: "growing" = metrics token 逐次翻倍（模拟失控）；"stable" = 固定值；"normal-completed" = 正常完成
 */
function createBudgetBackend(mode, { stepTokens = 2000, multiplier = 100 } = {}) {
  let abortCalls = 0;
  let metricsCalls = 0;
  const backend = {
    async spawn(agent, task) {
      return {
        backend: "kimi-web",
        backendSessionId: "ses_budget_test",
        messageId: "msg_budget",
        admittedSeq: null,
        events: async function* (signal, opts) {
          const interval = opts?.pollInterval ?? 10;
          // 先 emit message 进 running
          yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "working" }] };
          if (mode === "normal-completed") {
            yield { kind: "metrics", tokens: { input: 1000, output: 10, reasoning: 0 }, costUsd: 0.001 };
            yield { kind: "done", reason: "completed" };
            return;
          }
          // growing / stable：循环 emit metrics，直到被 abort 打断
          while (!signal?.aborted) {
            metricsCalls += 1;
            if (mode === "growing") {
              // 每轮翻倍：第 1 轮 2000，第 2 轮 4000，第 3 轮 8000...
              const t = stepTokens * Math.pow(2, metricsCalls - 1);
              yield { kind: "metrics", tokens: { input: t, output: 10, reasoning: 0 } };
            } else {
              // stable：固定值，不增长
              yield { kind: "metrics", tokens: { input: stepTokens, output: 10, reasoning: 0 } };
            }
            await new Promise((r) => setTimeout(r, interval));
          }
        },
        abort: async () => { abortCalls += 1; },
      };
    },
    async streamEvents() { throw new Error("not used"); },
    async abort() { abortCalls += 1; },
  };
  return { backend, abortCalls: () => abortCalls, metricsCalls: () => metricsCalls };
}

function budgetManager(dir, mock, agentOverrides = {}) {
  const config = {
    registry: "x", runDir: dir, pollInterval: 5, waitTimeout: 2000,
    timeout: 5000, retries: 0, defaultIsolation: "none",
  };
  const readRegistry = async () => ({
    getAgent(id) {
      return { id, backend: "kimi-web", serveUrl: "http://x", cwd: dir, ...agentOverrides };
    },
    listAgents() { return []; },
  });
  return new RunManager({ config, readRegistry, backendFor: () => mock.backend });
}

test("S1-1: token 超 budget → failed + run.budget_exceeded + 兜底 abort", async () => {
  const dir = await makeTempDir();
  try {
    // growing：2000, 4000, 8000... multiplier=100 → effective: 20万, 40万, 80万
    // budget=500000 → 第 3 轮（80万）超限触发
    const mock = createBudgetBackend("growing", { stepTokens: 2000 });
    const manager = budgetManager(dir, mock, { tokenBudget: 500000, tokenBudgetMultiplier: 100 });
    const run = await manager.start("a", { prompt: "go" });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.completed, false, "超预算不应 completed");
    assert.equal(result.budgetExceeded, true, "应在 result 标记 budgetExceeded");
    assert.equal(run.state, "failed", "超预算终态必须是 failed");

    const events = await readTranscript(run.transcript.filePath);
    const budgetEvent = events.find((e) => e.type === "run.budget_exceeded");
    assert.ok(budgetEvent, "必须写 run.budget_exceeded 事件");
    assert.equal(budgetEvent.budget, 500000);
    assert.ok(budgetEvent.used > 500000 / budgetEvent.multiplier,
      "used 是逻辑 token（未乘 multiplier），effective=used×multiplier 应超 budget");
    assert.equal(budgetEvent.multiplier, 100);
    const lastState = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastState.to, "failed");
    assert.equal(lastState.reason, "budget_exceeded");
    assert.ok(mock.abortCalls() >= 1, "budget_exceeded 后必须兜底 abort");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S1-1: agent 不配 tokenBudget → 闸门不启用，正常完成（向后兼容）", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createBudgetBackend("normal-completed");
    const manager = budgetManager(dir, mock); // 无 tokenBudget
    const run = await manager.start("a", { prompt: "go" });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.completed, true, "无 budget 配置应正常完成");
    assert.equal(run.state, "completed");
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(!events.some((e) => e.type === "run.budget_exceeded"),
      "未配 budget 不应出现 budget_exceeded 事件");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S1-1: multiplier 生效 — 同样 token，multiplier=1 不触发，multiplier=100 触发", async () => {
  // stable 模式：固定 input=2000 output=10。multiplier=1 → effective=2010 < budget(5000) 不触发
  // TD-151（ADR-0030）迁移：multiplier=1 分支原以 waitTimeout 到期收尾（timed_out）；
  // 到期不再终态化，改为外部显式 stop 收尾，并顺带钉"预算闸门静默 ≠ 到期杀"。
  const dir1 = await makeTempDir();
  let run1;
  try {
    const mock1 = createBudgetBackend("stable", { stepTokens: 2000 });
    const manager1 = budgetManager(dir1, mock1, { tokenBudget: 5000, tokenBudgetMultiplier: 1 });
    run1 = await manager1.start("a", { prompt: "go" });
    const stopSignal = new AbortController();
    const wait1 = run1.waitForCompletion({ pollInterval: 5, waitTimeout: 60, signal: stopSignal.signal });
    // 等 waitTimeout(60) 到期事实落盘（stable 不增长 → 闸门不触发，监督继续）。
    await new Promise((resolve) => {
      const timer = setInterval(async () => {
        try {
          const evs = await readTranscript(run1.transcript.filePath);
          if (evs.some((e) => e.type === "run.observation_deadline_reached")) {
            clearInterval(timer);
            resolve();
          }
        } catch { /* 尚未建文件 */ }
      }, 10);
    });
    const ev1 = await readTranscript(run1.transcript.filePath);
    assert.ok(!ev1.some((e) => e.type === "run.budget_exceeded"), "multiplier=1 不应触发闸门");
    // 显式 stop 收尾：终态来自 Lead，不是时钟。
    stopSignal.abort();
    await wait1;
    assert.equal(run1.state, "aborted", "multiplier=1 时闸门静默，终态由显式 stop 落（非时钟）");
  } finally {
    rmSync(dir1, { recursive: true, force: true });
  }
  // 同样 stable token，multiplier=100 → effective=201000 > budget(5000) 立即触发
  const dir2 = await makeTempDir();
  try {
    const mock2 = createBudgetBackend("stable", { stepTokens: 2000 });
    const manager2 = budgetManager(dir2, mock2, { tokenBudget: 5000, tokenBudgetMultiplier: 100 });
    const run2 = await manager2.start("a", { prompt: "go" });
    const r2 = await run2.waitForCompletion({ pollInterval: 5 });
    assert.equal(run2.state, "failed", "multiplier=100 时应触发 budget_exceeded → failed");
    assert.equal(r2.failed, true);
    const ev2 = await readTranscript(run2.transcript.filePath);
    assert.ok(ev2.some((e) => e.type === "run.budget_exceeded"), "multiplier=100 应触发闸门");
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

// TD-151（ADR-0030）迁移：TD-105 原钉"定时器 abort 打断后 backend 报 failed 仍记
// timed_out"——该因果前提（定时器 abort）已随 ADR-0030 废弃，不再可构造。存续的
// 不变量是终态真相诚实：到期事实不改变 backend 自报终态的分类（done(failed) →
// failed，不伪造 timed_out）。
test("TD-105（ADR-0030 迁移）: 到期后 backend 自报 failed → 如实 failed（到期事实不污染终态真相）", async () => {
  const dir = await makeTempDir();
  try {
    const backend = {
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "proc_timeout_race",
          async *events() {
            // 跨过 deadline（20ms）后自报失败——不再依赖 signal.abort（定时器已不 abort）。
            await new Promise((resolve) => setTimeout(resolve, 80));
            yield { kind: "done", reason: "failed", error: "process exited with code 1 after taskkill" };
          },
          async abort() {},
          isAlive: () => false,
        };
      },
    };
    const manager = makeProcessManager(dir, backend);
    const run = await manager.start("test", { prompt: "go" });
    await assert.rejects(() => run.waitForCompletion({ waitTimeout: 20, pollInterval: 5 }), /process exited with code 1/);

    assert.equal(run.state, "failed", "backend 自报 failed 即 failed（不伪造 timed_out）");
    const events = await readTranscript(run.transcript.filePath);
    assert.ok(events.some((event) => event.type === "run.observation_deadline_reached"),
      "到期事实应先于终态落盘");
    assert.equal(events.some((event) => event.type === "run.timed_out"), false,
      "到期不得伪造 timed_out");
    assert.equal(events.some((event) => event.type === "run.state_change" && event.to === "timed_out"), false);
    const waitError = events.find((event) => event.type === "run.error" && event.phase === "wait");
    assert.ok(waitError, "backend 失败应如实记 run.error(phase=wait)");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-104: worker output is redacted before in-memory results and transcript persistence", async () => {
  const dir = await makeTempDir();
  const previous = process.env.WAO_RESULT_CHANNEL;
  const secret = "result-test-secret-value-104";
  process.env.WAO_RESULT_CHANNEL = secret;
  try {
    const redactor = createSecretRedactor(process.env, ["WAO_RESULT_CHANNEL"]);
    const backend = {
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "proc_redaction",
          async *events() {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: `seen ${secret}` }] };
            yield { kind: "tool_result", output: { value: secret } };
            yield { kind: "done", reason: "completed" };
          },
          async abort() {},
          isAlive: () => false,
          redact: (value) => redactor.redact(value),
        };
      },
    };
    const manager = makeProcessManager(dir, backend);
    const run = await manager.start("test", { prompt: "go" });
    const result = await run.waitForCompletion({ waitTimeout: 1000 });
    const raw = await readFile(run.transcript.filePath, "utf8");

    assert.equal(JSON.stringify(result).includes(secret), false);
    assert.equal(raw.includes(secret), false);
    assert.match(JSON.stringify(result), /\[REDACTED:WAO_RESULT_CHANNEL\]/);
  } finally {
    if (previous === undefined) delete process.env.WAO_RESULT_CHANNEL;
    else process.env.WAO_RESULT_CHANNEL = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S1-1: budget_exceeded 后 handle.abort 被调用（独立于 TD-35 的兜底，确认闸门也走 abort）", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createBudgetBackend("growing", { stepTokens: 5000 });
    // budget=100000, multiplier=100 → 第 1 轮 effective=500500 > 100000 立即触发
    const manager = budgetManager(dir, mock, { tokenBudget: 100000, tokenBudgetMultiplier: 100 });
    const run = await manager.start("a", { prompt: "go" });
    await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(run.state, "failed");
    assert.equal(mock.abortCalls(), 1,
      "budget_exceeded 终态必须调一次 handle.abort（和 TD-35 终态一致）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S1-3 集成: budget_exceeded 触发 raiseAlert → ALERTS.log 被写", async () => {
  const dir = await makeTempDir();
  try {
    const mock = createBudgetBackend("growing", { stepTokens: 5000 });
    const manager = budgetManager(dir, mock, { tokenBudget: 100000, tokenBudgetMultiplier: 100 });
    const run = await manager.start("a", { prompt: "go" });
    await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(run.state, "failed");
    // raiseAlert 是 fire-and-forget，等一下让异步写完成
    await new Promise((r) => setTimeout(r, 50));
    // D2-②b：ALERTS 随转录实际目录（分桶子目录）。
    const alertsPath = join(dirname(run.transcript.filePath), "ALERTS.log");
    const { readFileSync, existsSync } = await import("node:fs");
    assert.ok(existsSync(alertsPath), "budget_exceeded 必须触发告警写 ALERTS.log");
    const content = readFileSync(alertsPath, "utf8");
    assert.match(content, /\[budget\]/, "ALERTS.log 必须含 budget 级别");
    assert.match(content, new RegExp(run.runId), "ALERTS.log 必须含 runId");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("并发 start 同毫秒不产生 runId 碰撞（并发派发场景）", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    // 同毫秒并行 start 3 个 run（模拟并发派发的 Promise.all）
    const runs = await Promise.all([
      manager.start("test_agent", { prompt: "a" }),
      manager.start("test_agent", { prompt: "b" }),
      manager.start("test_agent", { prompt: "c" }),
    ]);
    const runIds = runs.map((r) => r.runId);
    const unique = new Set(runIds);
    assert.equal(unique.size, 3, `runIds must be unique, got: ${runIds.join(", ")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-5: 多 run 并发 wait 时交叉 abort 不互相干扰", async () => {
  // 并发场景：两个 run 同时处于 waitForCompletion，中途 abort 其中一个，
  // 另一个应正常完成，不受 abort 的干扰（activeRuns 隔离、_aborted flag 各自独立）。
  const dirs = [];
  try {
    const fetchImpl = createMockFetch({ assistantDelay: 100 });
    const dirA = await makeTempDir(); dirs.push(dirA);
    const dirB = await makeTempDir(); dirs.push(dirB);
    const managerA = createManager(dirA, fetchImpl);
    const managerB = createManager(dirB, fetchImpl);
    const runA = await managerA.start("test_agent", { prompt: "a" });
    const runB = await managerB.start("test_agent", { prompt: "b" });

    // 两者同时进入 wait
    const waitA = runA.waitForCompletion({ waitTimeout: 5000, pollInterval: 10 });
    const waitB = runB.waitForCompletion({ waitTimeout: 5000, pollInterval: 10 });
    await new Promise((r) => setTimeout(r, 5)); // 让两者进入 submitted/running

    // 中途只 abort A
    await runA.abort("user");

    const [resA, resB] = await Promise.all([waitA, waitB]);
    // A 必须 aborted
    assert.equal(runA.state, "aborted", "runA 被 abort → state=aborted");
    // B 必须不受影响，正常完成
    assert.equal(runB.state, "completed", "runB 不受 A 的 abort 干扰 → 正常 completed");
    assert.equal(resB.completed, true, "runB 的 waitResult 应 completed:true");
    // 两个 manager 的 activeRuns 都已清空（A 因 abort，B 因完成）
    assert.equal(managerA.activeRuns.size, 0);
    assert.equal(managerB.activeRuns.size, 0);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

// 到期通知后才释放 slow 的事件流；到期写入等流结束才放行，确定性制造
// append 与收尾的交错。完成前必须收齐写入，不能靠响应/磁盘耗时碰巧排序。
test("TD-5: 同一 manager 内多 run 并发，一个小等待窗慢 run 另一个正常完成（TD-151 迁移）", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const runFast = await manager.start("test_agent", { prompt: "fast", runId: "concurrent_fast" });
    const runSlow = await manager.start("test_agent", { prompt: "slow", runId: "concurrent_slow" });
    assert.equal(manager.activeRuns.size, 2);

    const observed = Promise.withResolvers();
    const streamEnded = Promise.withResolvers();
    let deadlinePersisted = false;
    const append = runSlow.transcript.append.bind(runSlow.transcript);
    runSlow.transcript.append = async (type, payload) => {
      if (type !== "run.observation_deadline_reached") return append(type, payload);
      await streamEnded.promise;
      const event = await append(type, payload);
      deadlinePersisted = true;
      return event;
    };
    const events = runSlow.handle.events;
    runSlow.handle.events = async function* (...args) {
      await observed.promise;
      try { yield* events(...args); }
      finally { streamEnded.resolve(); }
    };
    const remove = runSlow._removeFromManager.bind(runSlow);
    runSlow._removeFromManager = () => {
      assert.equal(deadlinePersisted, true, "到期写入必须先于完成收尾");
      return remove();
    };

    // fast 给充足时间完成；slow 给极短等待窗（到期只通知）
    const waitFast = runFast.waitForCompletion({ waitTimeout: 2000, pollInterval: 10 });
    const waitSlow = runSlow.waitForCompletion({
      waitTimeout: 1, pollInterval: 5, onObservationDeadline: observed.resolve,
    });
    const [resFast, resSlow] = await Promise.all([waitFast, waitSlow]);

    assert.equal(resFast.completed, true, "fast 应正常完成");
    assert.equal(resSlow.completed, true, "slow 应活过 deadline 自然 completed（通知不杀）");
    assert.equal(resSlow.timedOut, false);
    assert.equal(runFast.state, "completed");
    assert.equal(runSlow.state, "completed");
    // slow 的到期事实独立落盘，不串扰 fast。
    const slowEvents = await readTranscript(runSlow.transcript.filePath);
    assert.ok(slowEvents.some((e) => e.type === "run.observation_deadline_reached"),
      "slow 的等待窗到期事实应落盘");
    const fastEvents = await readTranscript(runFast.transcript.filePath);
    assert.ok(!fastEvents.some((e) => e.type === "run.observation_deadline_reached"),
      "fast 无到期事实（不串扰）");
    // 两个 run 都从 activeRuns 移除
    assert.equal(manager.activeRuns.size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- P1-1 认证新鲜度强制门（requireCertified）---
// 守卫已落地的门控逻辑（runManager.js:127-163）。门控在 backend.spawn() 前拒绝，
// 拒绝时 transition pending→failed + 写 run.error(certification-gate) + 抛 Error("Refused dispatch")。

async function writeReliabilitySummary(dir, workers, generatedAt = new Date().toISOString()) {
  const { writeFileSync } = await import("node:fs");
  const summary = {
    version: 1,
    generatedAt,
    counts: {},
    allCertified: false,
    workers,
    cases: [],
  };
  writeFileSync(join(dir, "reliability-summary.json"), JSON.stringify(summary));
}

test("P1-1: requireCertified 默认关 — 不检查 summary，正常派发", async () => {
  const dir = await makeTempDir();
  try {
    // dir 里没有 reliability-summary.json
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello" }); // 不传 requireCertified
    assert.equal(run.state, "submitted", "默认不检查，应正常进入 submitted");
    await run.waitForCompletion({});
    assert.equal(run.state, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + 缺 summary → 拒绝", async () => {
  const dir = await makeTempDir();
  try {
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    await assert.rejects(
      manager.start("test_agent", { prompt: "hello", requireCertified: true }),
      /Refused dispatch/,
      "缺 summary 应在 spawn 前拒绝",
    );
    // 拒绝时状态应为 failed
    const managerInDir = [...manager.allRuns?.values?.() ?? []];
    // 直接验证：dir 下应有 transcript 记录 certification-gate 错误
    const { readdirSync, readFileSync: rf } = await import("node:fs");
    // D2-②b：经深层枚举正牌入口（根层 + projects/* 桶内；.index.json 非桶）。
    const jsonl = listTranscriptsDeep(dir).map((e) => e.path)[0];
    assert.ok(jsonl, "应有 transcript 文件");
    const content = rf(jsonl, "utf8");
    assert.ok(content.includes("certification-gate"), "transcript 应记录 certification-gate 拒绝");
    assert.ok(content.includes("reliability-summary.json 不存在"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + worker 未在 summary → 拒绝", async () => {
  const dir = await makeTempDir();
  try {
    await writeReliabilitySummary(dir, { other_agent: { agentId: "other_agent", status: "certified" } });
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    await assert.rejects(
      manager.start("test_agent", { prompt: "hello", requireCertified: true }),
      /未在 reliability-summary/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + status=rejected → 拒绝", async () => {
  const dir = await makeTempDir();
  try {
    await writeReliabilitySummary(dir, { test_agent: { agentId: "test_agent", status: "rejected" } });
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    await assert.rejects(
      manager.start("test_agent", { prompt: "hello", requireCertified: true }),
      /status=rejected/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + status=certified 且新鲜 → 放行", async () => {
  const dir = await makeTempDir();
  try {
    // TD-132: 新鲜度按 per-worker lastHealthyRunAt 判（不再读全局 generatedAt）。
    await writeReliabilitySummary(dir, { test_agent: { agentId: "test_agent", status: "certified", lastHealthyRunAt: new Date().toISOString() } });
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello", requireCertified: true });
    assert.equal(run.state, "submitted", "certified 且新鲜应放行进入 submitted");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + status=conditional → 放行（core 全过即放行阈值）", async () => {
  const dir = await makeTempDir();
  try {
    await writeReliabilitySummary(dir, { test_agent: { agentId: "test_agent", status: "conditional", lastHealthyRunAt: new Date().toISOString() } });
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello", requireCertified: true });
    assert.equal(run.state, "submitted", "conditional 应放行");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + manualOverride=cleared → 放行（即便 status 差）", async () => {
  const dir = await makeTempDir();
  try {
    await writeReliabilitySummary(dir, {
      test_agent: { agentId: "test_agent", status: "rejected", manualOverride: "cleared" },
    });
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    const run = await manager.start("test_agent", { prompt: "hello", requireCertified: true });
    assert.equal(run.state, "submitted", "manualOverride=cleared 应强制放行");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("P1-1: requireCertified + 认证过期 → 拒绝", async () => {
  const dir = await makeTempDir();
  try {
    // TD-132: 新鲜度按 per-worker lastHealthyRunAt 判——全局 generatedAt 保持新鲜
    // （默认值=现在），该 worker 自己的 lastHealthyRunAt = 40 天前（certFreshnessDays 默认 30）。
    const staleHealthy = new Date(Date.now() - 40 * 86_400_000).toISOString();
    await writeReliabilitySummary(dir, { test_agent: { agentId: "test_agent", status: "certified", lastHealthyRunAt: staleHealthy } });
    const fetchImpl = createMockFetch();
    const manager = createManager(dir, fetchImpl);
    await assert.rejects(
      manager.start("test_agent", { prompt: "hello", requireCertified: true }),
      /认证已过期/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- TD-99 审计收尾：start rejection 行为 ---

test("TD-99: 已有 terminal transcript + 相同 runId start → spawn 调用次数为 0", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_already_terminal";
    const tp = join(dir, `${runId}.jsonl`);
    const seed = new JsonlTranscript(tp, { runId, agentId: "test_agent" });
    await seed.append("run.started", { backend: "test" });
    await seed.transitionState(null, "running", "first_message");
    await seed.transitionState("running", "failed", "backend_error");

    let spawnCalls = 0;
    const backendFor = () => ({
      async spawn() { spawnCalls += 1; return { backend: "fake", backendSessionId: "ses" }; },
    });
    const config = { registry: "config/agents.json", runDir: dir, timeout: 5000, retries: 0 };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "fake", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor });

    await assert.rejects(
      manager.start("test_agent", { prompt: "hello", runId }),
      /already in terminal state/,
    );
    assert.equal(spawnCalls, 0, "pending rejected → backend.spawn 不得调用");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-99: backend.spawn 返回前由第二个 writer claim aborted → submitted rejected + handle abort + 不注册 activeRuns", async () => {
  const dir = await makeTempDir();
  try {
    const runId = "run_spawn_race";
    let handleAborted = false;
    let resolveSpawn;
    const spawnPromise = new Promise((resolve) => { resolveSpawn = resolve; });
    // spawnEntered barrier：spawn 被调用时 resolve，测试据此确定 start 已走到 spawn
    // （pending accepted），无需 setTimeout 猜测时序。
    let signalSpawnEntered;
    const spawnEntered = new Promise((resolve) => { signalSpawnEntered = resolve; });
    const backendFor = () => ({
      async spawn() {
        signalSpawnEntered();
        return spawnPromise.then(() => ({
          backend: "fake",
          backendSessionId: "ses_race",
          abort: async () => { handleAborted = true; },
        }));
      },
    });
    const config = { registry: "config/agents.json", runDir: dir, timeout: 5000, retries: 0 };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "fake", cwd: dir }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({ config, readRegistry, transcriptDir: dir, backendFor });

    const startPromise = manager.start("test_agent", { prompt: "hello", runId });
    // 等 spawn 真正被调用（barrier），此时 pending 已 accepted，start 在等 spawn resolve。
    await spawnEntered;

    // 第二个 writer 在 spawn resolve 前 claim aborted（确定性，不依赖 sleep）。
    // D2-②b：外部写者必须写本 run 实际转录位置（分桶后经解析链定位）。
    const tp = resolveTranscriptPath(dir, runId);
    const externalWriter = new JsonlTranscript(tp, { runId, agentId: "test_agent" });
    await externalWriter.transitionState("pending", "aborted", "external_stop");

    resolveSpawn();

    await assert.rejects(startPromise, /became terminal/);
    assert.equal(handleAborted, true, "rejected 时新 handle 被 abort");
    assert.equal(manager.activeRuns.has(runId), false, "不注册到 activeRuns");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── TD-167a：registry 读取 ENOENT 的报错指路（仅文案；不改解析语义） ──────────
// 状态枚举（WQ-02）：正常读取（既有全套测试覆盖，不改）；ENOENT（下案钉指路文案 +
// code 保留 + 零副作用）；非 ENOENT 错误（下案钉原样透传，不注入指路）。start()
// 与 resume() 共用同一 _readRegistryWithGuidance 读取点，故注入级钉以 start 为代表。

test("TD-167a: readRegistry 抛 ENOENT → start 拒绝并携带死 worktree 槽位指路文案（code 保留，零 transcript）", async () => {
  const dir = await makeTempDir();
  try {
    const registryPath = join(dir, "config", "agents.json");
    // 篡改注入：fake readRegistry 抛 node:fs 同款 ENOENT 形状（含 code）。
    const readRegistry = async (p) => {
      const err = new Error(`ENOENT: no such file or directory, open '${p}'`);
      err.code = "ENOENT";
      throw err;
    };
    const manager = new RunManager({
      config: { registry: registryPath, runDir: dir, timeout: 5000, retries: 0 },
      readRegistry,
      transcriptDir: dir,
      backendFor: () => ({}),
    });
    await assert.rejects(
      manager.start("test_agent", { prompt: "hello" }),
      (err) => {
        assert.match(err.message, /registry not found at /, "回显 registry 路径（fixed-safe）");
        assert.match(err.message, /worktree remove/, "指路含清理命令");
        assert.match(err.message, /config\/agents\.json/, "指路说明 worktree 不带 gitignored config");
        assert.equal(err.code, "ENOENT", "code 保留（下游按 code 分类的行为不变）");
        return true;
      },
    );
    // 零副作用：拒绝发生在 registry 读取点（transcript/spawn 之前）。
    const jsonl = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(jsonl.length, 0, "ENOENT 指路拒绝在 transcript 写入前 → 零 transcript 字节");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-167a: 非 ENOENT 错误原样透传——不注入指路文案", async () => {
  const dir = await makeTempDir();
  try {
    const readRegistry = async () => {
      throw new Error("registry read failed");
    };
    const manager = new RunManager({
      config: { registry: "config/agents.json", runDir: dir, timeout: 5000, retries: 0 },
      readRegistry,
      transcriptDir: dir,
      backendFor: () => ({}),
    });
    await assert.rejects(
      manager.start("test_agent", { prompt: "hello" }),
      (err) => {
        assert.equal(err.message, "registry read failed", "原文案逐字保留");
        assert.equal(err.message.includes("worktree remove"), false, "非 ENOENT 不注入指路");
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── M12-16：RunManager.start 的 correctable 能力门 + 透传 ──────────────────
// correctable 是 Lead opt-in：只有声明 supportsInFlightCorrection 的 backend 才能接受。
// 能力门在 backend 解析后、transcript/spawn 前执行（defense-in-depth，零副作用）。

test("M12-16: correctable + 无能力 backend → start 抛错，零 transcript 字节（能力门在副作用前）", async () => {
  const dir = await makeTempDir();
  try {
    // createMockEvidenceBackend 不声明 supportsInFlightCorrection（undefined）。
    const manager = makeProcessManager(dir, createMockEvidenceBackend([]));
    await assert.rejects(
      manager.start("test", { prompt: "x", correctable: true }),
      /supportsInFlightCorrection/,
      "correctable 必须拒绝无能力 backend",
    );
    // 零副作用：runDir 里没有任何 .jsonl transcript
    const jsonl = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    assert.equal(jsonl.length, 0, "能力门拒绝在 transcript 写入前 → 零 transcript 字节");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("M12-16: correctable + 有能力 backend → start 透传 correctable，Run.correctable=true 且 handle 挂 sendCorrection", async () => {
  const dir = await makeTempDir();
  try {
    const captured = {};
    const capableBackend = {
      supportsInFlightCorrection: true,
      async spawn(agent, task) {
        captured.task = task;
        return {
          backend: "process",
          backendSessionId: "proc_capable",
          events: async function* () { /* 不 yield，本测试不 waitForCompletion */ },
          abort: async () => {},
          isAlive: () => false,
          // 与真实 processBackend 一致：correctable handle 同时挂能力标记 + sendCorrection。
          supportsSendCorrection: true,
          sendCorrection: async () => ({ ok: true }),
        };
      },
    };
    const manager = makeProcessManager(dir, capableBackend);
    const run = await manager.start("test", { prompt: "do it", correctable: true });
    try {
      assert.equal(run.correctable, true, "Run.correctable=true");
      assert.equal(captured.task.correctable, true, "backend.spawn 收到 task.correctable=true");
      assert.equal(typeof run.handle.sendCorrection, "function", "handle 挂 sendCorrection");
      assert.equal(run.handle.supportsSendCorrection, true);
    } finally {
      await manager.abort(run.runId);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// =====================================================================
// TD-150 批A：completed_empty 闭包的下游消费
//   T1 打包失败出口事件携带 completionMarker（absent 非 null）+ 文案升级
//   T2 scorecard 经合成事件读闭集 marker 升级 hasEvidence detail（判定仍 false）
//   T3 no_effect 告警（交付+marker+终态 failed 双出口，防重，fire-and-forget）
//   T5 klwc9 形状（marker+empty_diff）经真实 RunManager 的端到端集成钉
//   T6 TD-145 只读豁免活路径回归钉（--read-only 零证据 ⇒ 无 scorecard.warn）
//   T7 真实案卷转录回放（诊断投影区分性事实；只读访问，缺席则 skip）
//
// 任务书约束：新测试一切读写限于 worktree 内（workdir_escape 教训）——scratch
// 一律建在 <worktreeRoot>/.wao/ 下（gitignore 覆盖 .wao/*，崩溃残留不污染 status）。
// =====================================================================

const WORKTREE_ROOT = fileURLToPath(new URL("../..", import.meta.url));

async function makeTd150Dir(prefix = "td150-") {
  const base = join(WORKTREE_ROOT, ".wao");
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

/** Windows rmSync 对刚写完的目录会抖，套用 runDelivery.test.js 的重试清理。 */
function cleanupTd150Dir(dir) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      if (attempt === 4) return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, false, 50 * (attempt + 1));
  }
}

/** ALERTS.log 里 [no_effect] 行数；文件不存在返回 null（"根本没告警"）。 */
function countNoEffectLines(alertsPath) {
  if (!existsSync(alertsPath)) return null;
  return readFileSync(alertsPath, "utf8").split("[no_effect]").length - 1;
}

/**
 * 直接构造交付类 Run（m12-14 fixture 形状）：worker 只 yield 一个带 marker 的
 * done，打包器抛 empty_diff。scorecardRules 可选注入（默认 null 走纯打包路径）。
 */
async function makeTd150DeliveryFixture({
  runId = "run_td150_fixture",
  events = [{ kind: "done", reason: "completed", marker: "completed_empty" }],
  scorecardRules = null,
} = {}) {
  const root = await makeTd150Dir();
  const effectiveCwd = join(root, "wt");
  const runDir = join(root, "runs");
  const transcriptPath = join(runDir, `${runId}.jsonl`);
  const transcript = new JsonlTranscript(transcriptPath, { runId, agentId: "coder_hq" });
  await transcript.append("session.created", {
    backend: "claude-code",
    backendSessionId: "ses_td150",
  });
  let packageCount = 0;
  const handle = {
    backend: "claude-code",
    backendSessionId: "ses_td150",
    events: async function* () {
      // 真实 run 的状态链是 submitted→running→terminal（TD-56：首个 active 事件标
      // running）。直构 fixture 跳过了 start()，不先落一个 active 事件，硬门路径的
      // 裸终态转移会被 first-terminal-wins 拒掉。metrics 不算证据事件（klwc9 实证：
      // 有零 token metrics 仍判零证据），不干扰 scorecard 场景。
      yield { kind: "metrics", tokens: { input: 1, output: 0 }, costUsd: 0 };
      for (const ev of events) yield ev;
    },
    async abort() {},
  };
  const run = new Run({
    runId,
    agentId: "coder_hq",
    agent: { id: "coder_hq", cwd: effectiveCwd },
    backend: {},
    handle,
    transcript,
    result: {
      backend: "claude-code",
      backendSessionId: "ses_td150",
      messageId: "msg_td150",
      admittedSeq: 1,
    },
    config: { runDir },
    onRemove: () => {},
    initialState: "submitted",
    effectiveCwd,
    scorecardRules,
    deliveryContext: { runId },
    packageDeliveryFn: async () => {
      packageCount += 1;
      // 含 "no changes" → _sanitizeDeliveryMessage 映射为固定安全标签。
      const error = new Error("fixture: no changes to package");
      error.deliveryCode = "empty_diff";
      throw error;
    },
  });
  return {
    root,
    transcriptPath,
    run,
    runId,
    alertsPath: join(runDir, "ALERTS.log"),
    getPackageCount: () => packageCount,
  };
}

async function finishTd150(fx) {
  const result = await fx.run.waitForCompletion({ pollInterval: 1 });
  const events = await readTranscript(fx.transcriptPath);
  return { result, events };
}

// ----- T1：打包失败出口事件携带 completionMarker -----

test("TD-150-T1a: 打包失败 + completed_empty ⇒ 两事件携带 completionMarker 且 message 升级", async () => {
  const fx = await makeTd150DeliveryFixture();
  try {
    const { result, events } = await finishTd150(fx);
    assert.equal(fx.run.state, "failed");
    assert.equal(result.failed, true);
    assert.equal(result.deliveryError.code, "empty_diff");
    // TD-168（修弱不删）：原 `... || true` 恒真。本意 = result.deliveryError 透传
    // sanitized 原文、不携带 T1 的事件级升级注记（runManager.js：升级只上
    // run.delivery_failed 事件 message；安全标签自身含 "no changes"，不能按
    // 子串排斥钉），故钉完整标签值。
    assert.equal(
      result.deliveryError.message,
      "empty diff — no changes to package",
      "sanitized 原文不携 marker 注记（升级只上事件 message）",
    );

    const df = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(df, "必须落 run.delivery_failed");
    assert.equal(df.deliveryCode, "empty_diff");
    assert.equal(df.completionMarker, "completed_empty", "marker 挂在事件上（机器可读）");
    assert.equal(
      df.message,
      "empty diff — no changes to package — packaging failed and the worker produced no model work",
      "message 升级为区分性文案（打包失败且 worker 未产生模型工作）",
    );

    const re = events.find((e) => e.type === "run.error" && e.phase === "delivery");
    assert.ok(re, "必须落 run.error phase=delivery");
    assert.equal(re.completionMarker, "completed_empty");

    const lastState = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastState.to, "failed");
    assert.equal(lastState.reason, "delivery_failed");
  } finally {
    cleanupTd150Dir(fx.root);
  }
});

test("TD-150-T1b: 打包失败无 marker ⇒ completionMarker absent（非 null），message 原文不变", async () => {
  const fx = await makeTd150DeliveryFixture({
    events: [{ kind: "done", reason: "completed" }],
  });
  try {
    const { events } = await finishTd150(fx);
    assert.equal(fx.run.state, "failed");

    const df = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(df);
    assert.equal(
      Object.hasOwn(df, "completionMarker"), false,
      "无 marker 时字段必须缺席（仓库惯例：absent 非 null）",
    );
    assert.equal(df.completionMarker, undefined);
    assert.equal(df.message, "empty diff — no changes to package", "原文案逐字节保留");

    const re = events.find((e) => e.type === "run.error" && e.phase === "delivery");
    assert.ok(re);
    assert.equal(Object.hasOwn(re, "completionMarker"), false);
  } finally {
    cleanupTd150Dir(fx.root);
  }
});

// ----- 第 135 批续修 4：重置事实随失败事件落转录 -----

test("0130-续修4: 打包中途发生过索引重置时，run.delivery_failed 携带有界 stagedResetPaths（absent 非 null）", async () => {
  // 复用 TD-150 直构 fixture 形状：注入的打包器按 delivery.js 真实产物的形状
  // 抛错——错误对象带不可枚举 stagedResetPaths（不可枚举本身由 2A-16o 在
  // 真实 packageDelivery 上钉住，这里钉 RunManager 把它读进失败事件的管道）。
  const root = await makeTd150Dir("0130-reset-fact-");
  const effectiveCwd = join(root, "wt");
  const runDir = join(root, "runs");
  const runId = "run_0130_reset_fact";
  const transcriptPath = join(runDir, `${runId}.jsonl`);
  const transcript = new JsonlTranscript(transcriptPath, { runId, agentId: "coder_hq" });
  await transcript.append("session.created", {
    backend: "claude-code",
    backendSessionId: "ses_0130",
  });
  const handle = {
    backend: "claude-code",
    backendSessionId: "ses_0130",
    events: async function* () {
      yield { kind: "metrics", tokens: { input: 1, output: 0 }, costUsd: 0 };
      yield { kind: "done", reason: "completed" };
    },
    async abort() {},
  };
  const failingError = new Error("fixture: disallowed path after reset");
  failingError.deliveryCode = "disallowed_path";
  Object.defineProperty(failingError, "stagedResetPaths", {
    value: ["README.md", "src/a.js"], enumerable: false,
  });
  const run = new Run({
    runId,
    agentId: "coder_hq",
    agent: { id: "coder_hq", cwd: effectiveCwd },
    backend: {},
    handle,
    transcript,
    result: {
      backend: "claude-code",
      backendSessionId: "ses_0130",
      messageId: "msg_0130",
      admittedSeq: 1,
    },
    config: { runDir },
    onRemove: () => {},
    initialState: "submitted",
    effectiveCwd,
    scorecardRules: null,
    deliveryContext: { runId },
    packageDeliveryFn: async () => { throw failingError; },
  });
  try {
    const result = await run.waitForCompletion({ pollInterval: 1 });
    assert.equal(run.state, "failed");
    assert.equal(result.failed, true);
    assert.equal(result.deliveryError.code, "disallowed_path");
    const events = await readTranscript(transcriptPath);
    const df = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(df, "必须落 run.delivery_failed");
    assert.deepEqual(df.stagedResetPaths, ["README.md", "src/a.js"], "失败事件带重置事实");
    assert.equal(Object.hasOwn(df, "stagedResetTruncated"), false, "未截断时键缺席（absent 非 null）");
  } finally {
    cleanupTd150Dir(root);
  }
});

test("0130-续修4b: 未发生重置的打包失败不带 stagedResetPaths 键（absent 非 null）", async () => {
  const fx = await makeTd150DeliveryFixture({
    events: [{ kind: "done", reason: "completed" }],
  });
  try {
    const { events } = await finishTd150(fx);
    const df = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(df);
    assert.equal(Object.hasOwn(df, "stagedResetPaths"), false, "无重置无此键");
  } finally {
    cleanupTd150Dir(fx.root);
  }
});

// ----- T2：checkScorecard 经合成事件读 marker -----

test("TD-150-T2a: 合成 run.completed 携带闭集 marker ⇒ hasEvidence detail 升级，判定仍 false", async () => {
  const result = await checkScorecard({
    events: [{ type: "run.completed", completionMarker: "completed_empty" }],
    cwd: WORKTREE_ROOT,
    rules: { requireEvidence: true },
  });
  assert.equal(result.passed, false, "marker 解释零证据，但不把零证据变成有证据");
  const he = result.checks.find((c) => c.name === "hasEvidence");
  assert.equal(he.passed, false);
  assert.equal(he.detail, "completed_empty: backend produced no model work");
});

test("TD-150-T2b: 无 marker / 非闭集值 ⇒ detail 原文逐字节不变；豁免优先级不受 marker 影响", async () => {
  const originalDetail = "no command/file_written/tool_use/tool_result events";
  // 无 marker：原文案
  const plain = await checkScorecard({
    events: [{ type: "run.completed" }],
    cwd: WORKTREE_ROOT,
    rules: { requireEvidence: true },
  });
  assert.equal(plain.checks.find((c) => c.name === "hasEvidence").detail, originalDetail);
  // 非闭集值 fail-closed：绝不回显原始值，维持原文案
  const bad = await checkScorecard({
    events: [{ type: "run.completed", completionMarker: "totally_not_a_marker" }],
    cwd: WORKTREE_ROOT,
    rules: { requireEvidence: true },
  });
  assert.equal(bad.checks.find((c) => c.name === "hasEvidence").detail, originalDetail);
  // TD-145 豁免优先级不变：声明只读 + 有 marker ⇒ 仍走豁免分支（passed，无 detail）
  const exempt = await checkScorecard({
    events: [
      { type: "run.read_only_declared" },
      { type: "run.completed", completionMarker: "completed_empty" },
    ],
    cwd: WORKTREE_ROOT,
    rules: { requireEvidence: true },
  });
  const he = exempt.checks.find((c) => c.name === "hasEvidence");
  assert.equal(he.passed, true);
  assert.equal(he.evidence, "read-only declared: evidence not required");
  assert.equal(he.detail, undefined);
});

// ----- T3：no_effect 告警（双出口、防重、红线）-----

test("TD-150-T3a: 交付 + marker + scorecard 硬门 failed ⇒ 恰一次 no_effect 告警", async () => {
  const fx = await makeTd150DeliveryFixture({
    scorecardRules: { requireEvidence: true, mode: "hard" },
  });
  try {
    const { result, events } = await finishTd150(fx);
    assert.equal(fx.run.state, "failed");
    assert.equal(result.scorecard?.passed, false);
    assert.equal(fx.getPackageCount(), 0, "硬门拦下不得触达打包器");
    const lastState = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastState.reason, "scorecard_failed");
    assert.ok(events.some((e) => e.type === "run.error" && e.phase === "scorecard"));

    // fire-and-forget：等异步写完成再断言恰一次
    await new Promise((r) => setTimeout(r, 50));
    const count = countNoEffectLines(fx.alertsPath);
    assert.equal(count, 1, `no_effect 告警必须恰好一次，实际 ${count}`);
    const content = (await import("node:fs")).readFileSync(fx.alertsPath, "utf8");
    assert.match(content, new RegExp(`runId=${fx.runId}`), "ALERTS.log 必须含 runId");
  } finally {
    cleanupTd150Dir(fx.root);
  }
});

test("TD-150-T3b: 交付 + marker + empty_diff 打包失败 ⇒ 恰一次 no_effect 告警", async () => {
  const fx = await makeTd150DeliveryFixture();
  try {
    const { events } = await finishTd150(fx);
    assert.equal(fx.run.state, "failed");
    assert.equal(fx.getPackageCount(), 1);
    const lastState = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastState.reason, "delivery_failed");

    await new Promise((r) => setTimeout(r, 50));
    const count = countNoEffectLines(fx.alertsPath);
    assert.equal(count, 1, `no_effect 告警必须恰好一次，实际 ${count}`);
  } finally {
    cleanupTd150Dir(fx.root);
  }
});

test("TD-150-T3c: 非交付 run + marker ⇒ 不警（咨询类已有 await_result 同步投影）", async () => {
  const dir = await makeTd150Dir("td150-nondelivery-");
  try {
    const manager = makeProcessManager(dir, createMockEvidenceBackend([
      { kind: "runtime_activity", status: "streaming" },
      { kind: "done", reason: "completed", marker: "completed_empty" },
    ]));
    const run = await manager.start("test", { prompt: "consult", runId: "run_td150_nondelivery" });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.completed, true, "非交付 run 不受 marker 影响，正常完成");
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      countNoEffectLines(join(dir, "ALERTS.log")), null,
      "非交付 run 绝不写 no_effect 告警",
    );
  } finally {
    cleanupTd150Dir(dir);
  }
});

test("TD-150-T3d: 交付 + 无 marker + 打包失败 ⇒ 不警（无 marker 不警红线）", async () => {
  const fx = await makeTd150DeliveryFixture({
    events: [{ kind: "done", reason: "completed" }],
  });
  try {
    await finishTd150(fx);
    assert.equal(fx.run.state, "failed");
    assert.equal(fx.getPackageCount(), 1, "打包器确实被调过（失败是真实的）");
    await new Promise((r) => setTimeout(r, 50));
    const count = countNoEffectLines(fx.alertsPath);
    assert.ok(count === null || count === 0, `无 marker 绝不告警，实际 ${count}`);
  } finally {
    cleanupTd150Dir(fx.root);
  }
});

test("TD-150-T3e: notify reject 不上抛且日志已写（告警失败不影响终态通道）", async () => {
  const dir = await makeTd150Dir("td150-notify-");
  try {
    const logPath = join(dir, "ALERTS.log");
    await raiseAlert("no_effect", "td150 notify-reject probe", {
      runId: "run_td150_notify",
      logPath,
      notify: async () => { throw new Error("msg.exe exploded"); },
    });
    const content = (await import("node:fs")).readFileSync(logPath, "utf8");
    assert.match(content, /\[no_effect\]/);
    assert.match(content, /run_td150_notify/);
    assert.match(content, /td150 notify-reject probe/);
  } finally {
    cleanupTd150Dir(dir);
  }
});

// ----- T5：klwc9 形状经真实 RunManager 的端到端集成钉 -----

/** 最小真实 git repo（start() 要在其中跑 git rev-parse HEAD 定基线）。 */
function makeTd150GitRepo(dir) {
  execSync("git init -b main", { cwd: dir, stdio: "ignore" });
  execSync('git config user.email "test@test"', { cwd: dir, stdio: "ignore" });
  execSync('git config user.name "test"', { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# td150\n", "utf8");
  execSync("git add README.md", { cwd: dir, stdio: "ignore" });
  execSync('git commit -m init', { cwd: dir, stdio: "ignore" });
}

test("TD-150-T5: klwc9 形状（marker+empty_diff）走真实 manager.start ⇒ 失败事件带 marker + 告警恰一次 + warn detail 升级", async () => {
  const root = await makeTd150Dir("td150-t5-");
  try {
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    makeTd150GitRepo(repo);
    const runDir = join(root, "runs");
    let packageCount = 0;
    // klwc9 复现三件套：默认 warn 规则 + 流式但零模型工作 + empty_diff 打包失败。
    const workerBackend = {
      supportsRoleContract: true,
      async spawn() {
        return {
          backend: "process",
          backendSessionId: "proc_td150_t5",
          events: async function* () {
            yield { kind: "runtime_activity", status: "streaming" };
            yield { kind: "done", reason: "completed", marker: "completed_empty" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const config = {
      registry: "x", runDir, pollInterval: 5, waitTimeout: 5000,
      timeout: 5000, retries: 0, defaultIsolation: "none",
    };
    const readRegistry = async () => ({
      getAgent(id) { return { id, backend: "claude-code", cwd: repo }; },
      listAgents() { return []; },
    });
    const manager = new RunManager({
      config,
      readRegistry,
      backendFor: () => workerBackend,
      createWorktreeFn: async () => ({ path: repo, branch: "wao/run_td150_t5_klwc9" }),
      packageDeliveryFn: async () => {
        packageCount += 1;
        const error = new Error("fixture: no changes to package");
        error.deliveryCode = "empty_diff";
        throw error;
      },
      verifyDeliveryFn: async (ref) => ({ delivery: ref, outcome: "passed" }),
    });

    const run = await manager.start("coder_ox", {
      prompt: "td150 t5 probe",
      isolate: true,
      runId: "run_td150_t5_klwc9",
      delivery: {
        mode: "git_commit_v1",
        allowedPaths: ["src"],
        verificationCommands: ["npm test"],
      },
      // scorecardMode 省略 → 默认 warn {requireEvidence:true}，即 klwc9 的规则形状
    });
    const result = await run.waitForCompletion({ pollInterval: 5 });

    assert.equal(result.completed, false);
    assert.equal(result.failed, true);
    assert.equal(result.deliveryError.code, "empty_diff");
    assert.equal(packageCount, 1);

    const events = await readTranscript(run.transcript.filePath);

    // T2 活路径：scorecard.checked 的 hasEvidence 失败 detail 已升级
    const checked = events.find((e) => e.type === "scorecard.checked");
    assert.ok(checked, "默认 warn 规则必产 scorecard.checked");
    const heCheck = checked.checks.find((c) => c.name === "hasEvidence");
    assert.equal(heCheck.passed, false);
    assert.equal(heCheck.detail, "completed_empty: backend produced no model work");
    // warn 分支：记 warn 不阻断（klwc9 形状的核心）
    const warn = events.find((e) => e.type === "scorecard.warn");
    assert.ok(warn, "warn 规则下零证据必须记 scorecard.warn");
    assert.match(warn.detail, /completed_empty: backend produced no model work/);

    // T1 活路径：失败事件携带 marker + 升级文案
    const df = events.find((e) => e.type === "run.delivery_failed");
    assert.ok(df);
    assert.equal(df.deliveryCode, "empty_diff");
    assert.equal(df.completionMarker, "completed_empty");
    assert.equal(
      df.message,
      "empty diff — no changes to package — packaging failed and the worker produced no model work",
    );
    const re = events.find((e) => e.type === "run.error" && e.phase === "delivery");
    assert.ok(re);
    assert.equal(re.completionMarker, "completed_empty");
    const lastState = events.filter((e) => e.type === "run.state_change").at(-1);
    assert.equal(lastState.to, "failed");
    assert.equal(lastState.reason, "delivery_failed");

    // T3 活路径：告警恰一次
    await new Promise((r) => setTimeout(r, 50));
    // D2-②b：ALERTS 随转录实际目录（分桶子目录）。
    const count = countNoEffectLines(join(dirname(run.transcript.filePath), "ALERTS.log"));
    assert.equal(count, 1, `no_effect 告警必须恰好一次，实际 ${count}`);

    // 下游消费自证：诊断投影区分性事实（码 fail-closed null——红线自证）
    const d = diagnoseFailure(events, "run_td150_t5_klwc9");
    assert.equal(d.category, "delivery_packaging_failed");
    assert.equal(d.code, null, "delivery_packaging_failed 绝不带诊断码");
    assert.ok(d.evidence.some((ev) => ev.eventType === "run.delivery_failed"));
  } finally {
    cleanupTd150Dir(root);
  }
});

// ----- T6：TD-145 只读豁免活路径回归钉 -----

/** readOnlyDispatch 形状的 manager：fake 隔离缝 + process 式 mock backend。 */
function makeTd150RoManager(runDir, backend) {
  const config = {
    registry: "x", runDir, pollInterval: 10, waitTimeout: 5000,
    timeout: 5000, retries: 0, defaultIsolation: "none",
  };
  const readRegistry = async () => ({
    getAgent(id) { return { id, backend: "claude-code", cwd: runDir }; },
    listAgents() { return []; },
  });
  return new RunManager({
    config,
    readRegistry,
    backendFor: () => backend,
    userEnvReader: async () => ({}),
    // 决定 0102：readOnly 非复用轮的隔离缝=私有克隆。
    createReadOnlyCloneFn: async (cwd, rid) => ({
      path: join(runDir, `wt_${rid}`), branch: `wao/${rid}`, baseCommit: "a".repeat(40), form: "private_clone",
    }),
    createWorktreeFn: async (cwd, rid) => ({ path: join(runDir, `wt_${rid}`), branch: `wao/${rid}` }),
  });
}

test("TD-150-T6a: --read-only 声明 + 零证据活路径 ⇒ 豁免生效（无 scorecard.warn），TD-145 断线修复钉", async () => {
  const dir = await makeTd150Dir("td150-ro-exempt-");
  try {
    const runDir = join(dir, "runs");
    // 只读运行要注入控制面只读执行合同，后端须声明 supportsRoleContract。
    const backend = { ...createMockEvidenceBackend([{ kind: "done", reason: "completed" }]), supportsRoleContract: true };
    const manager = makeTd150RoManager(runDir, backend);
    const run = await manager.start("consult_ox", {
      prompt: "survey only",
      isolate: false,
      readOnly: true,
      runId: "run_td150_ro_exempt",
    });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.completed, true);

    const events = await readTranscript(run.transcript.filePath);
    const declarations = events.filter((e) => e.type === "run.read_only_declared");
    assert.equal(declarations.length, 1, "声明 durable 事实恰好一条");
    const checked = events.find((e) => e.type === "scorecard.checked");
    assert.ok(checked, "requireEvidence 默认开 ⇒ 必有 scorecard.checked");
    const he = checked.checks.find((c) => c.name === "hasEvidence");
    assert.equal(he.passed, true, "豁免生效：零证据不再判 false");
    assert.match(he.evidence, /read-only declared/);
    assert.ok(!events.some((e) => e.type === "scorecard.warn"),
      "修复前此路径必产 scorecard.warn（合成序列缺声明事实）→ 修复后必须为零");
  } finally {
    cleanupTd150Dir(dir);
  }
});

test("TD-150-T6b 对照: 同形状零证据但未声明只读 ⇒ scorecard.warn 仍在且 detail 为原文（豁免确由声明驱动）", async () => {
  const dir = await makeTd150Dir("td150-ro-control-");
  try {
    const runDir = join(dir, "runs");
    const backend = createMockEvidenceBackend([{ kind: "done", reason: "completed" }]);
    const manager = makeTd150RoManager(runDir, backend);
    const run = await manager.start("coder_ox", {
      prompt: "build something",
      runId: "run_td150_ro_control",
    });
    const result = await run.waitForCompletion({ pollInterval: 5 });
    assert.equal(result.completed, true, "warn 模式不阻断");

    const events = await readTranscript(run.transcript.filePath);
    assert.ok(!events.some((e) => e.type === "run.read_only_declared"), "未声明");
    const warn = events.find((e) => e.type === "scorecard.warn");
    assert.ok(warn, "未声明的零证据 run 必须仍记 warn");
    assert.equal(
      warn.detail,
      "hasEvidence: no command/file_written/tool_use/tool_result events",
      "原文案逐字节保留（T2b 的活路径版本）",
    );
  } finally {
    cleanupTd150Dir(dir);
  }
});

// ----- T7：真实案卷转录回放 smoke -----

test("TD-150-T7: klwc9 真实案卷转录回放 ⇒ 诊断投影区分性事实 + 批A前的历史缺口在案", async (t) => {
  const CASE_FILE = "run_202608231635164277klwc9.jsonl";
  const RUN_ID = "run_202608231635164277klwc9";
  // 案卷按 AGENTS.md 不入库：先探 worktree 内 runs/，再探主 checkout 的 runs/；
  // 全部只读访问，缺席则 skip（不伪造案卷内容）。
  const candidates = [
    join(WORKTREE_ROOT, "runs", CASE_FILE),
    // worktree 位于主 checkout 的 .wao-worktrees/<name>/ 下，主 checkout 再上一级。
    join(WORKTREE_ROOT, "..", "..", "runs", CASE_FILE),
  ];
  const { existsSync, readFileSync } = await import("node:fs");
  const found = candidates.find((p) => existsSync(p));
  if (!found) {
    t.skip(`case-file transcript ${CASE_FILE} not available in this checkout`);
    return;
  }
  const raw = readFileSync(found, "utf8");
  const events = raw.split("\n").filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));

  // 诊断投影（下游消费视角）
  const d = diagnoseFailure(events, RUN_ID);
  assert.equal(d.category, "delivery_packaging_failed", "klwc9 归 delivery_packaging_failed");
  assert.equal(d.code, null, "诊断码 fail-closed null（闭集红线自证）");
  assert.ok(d.evidence.some((ev) => ev.eventType === "run.delivery_failed"));

  // 区分性事实：零 token 度量 + warn 后打包失败 + 终态 failed(delivery_failed)
  const metrics = events.find((e) => e.type === "run.metrics");
  assert.ok(metrics, "案卷含 run.metrics");
  assert.equal(metrics.tokens.output, 0, "worker 零产出 token（未产生模型工作）");
  assert.ok(events.some((e) => e.type === "scorecard.warn"));
  const df = events.find((e) => e.type === "run.delivery_failed");
  assert.ok(df);
  assert.equal(df.deliveryCode, "empty_diff");
  assert.equal(Object.hasOwn(df, "completionMarker"), false,
    "案卷是批A前的历史形状：marker 字段缺席（本批要补的缺口，absent 非 null）");
  const lastState = events.filter((e) => e.type === "run.state_change").at(-1);
  assert.equal(lastState.from, "running");
  assert.equal(lastState.to, "failed");
  assert.equal(lastState.reason, "delivery_failed");
});
// test/runManager.test.js
// 验收批 M1（consult_…tzta）：自决新桶的 run.started 归属事实必须与**最终写位**
// 同源——冻结索引里的 slug ≠ 现行推导 slug 时，事实 bucket === 转录实际目录名。
test("D2-②b M1: 前台自决桶 → run.started 归属事实与转录实际位置一致", async () => {
  const dir = await makeTempDir();
  try {
    // 注：夹具在 os.tmpdir() 下——生产 R5 规则把 tmpdir 前缀 cwd 判 scratch
    //（by design）。本钉验证 M1 核心=事实与最终写位同源；project-kind 的
    // "冻结 slug≠现行推导"分叉留在 projectBuckets.test.js 单元层（同 key 复用
    // 旧桶+碰撞加长两钉已覆盖）。
    const backend = {
      async spawn() {
        return {
          backend: "fake",
          backendSessionId: "ses_m1",
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "ok" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {},
          isAlive: () => false,
        };
      },
    };
    const manager = new RunManager({
      config: { registry: "config/agents.json", runDir: join(dir, "runs"), pollInterval: 10, waitTimeout: 2000, timeout: 2000, retries: 0 },
      readRegistry: async () => ({
        getAgent: (id, overrides = {}) => ({ id, backend: "fake", cwd: dir, ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)) }),
        listAgents: () => [],
      }),
      backendFor: () => backend,
    });
    const run = await manager.start("w", { prompt: "go", runId: "run_m1_fact" });
    try { await run.waitForCompletion({ pollInterval: 5 }); } catch { /* tolerate */ }
    const raw = await import("node:fs/promises").then((m) => m.readFile(run.transcript.filePath, "utf8"));
    const started = raw.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.type === "run.started");
    assert.ok(started, "run.started 在档");
    assert.equal(started.project.kind, "scratch", "tmpdir cwd → scratch 事实（生产 R5）");
    assert.equal(started.project.key, "_scratch");
    assert.equal(basename(dirname(run.transcript.filePath)), "_scratch", "转录实际位置=保留桶");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 复验 sol②：project-kind 的"冻结 slug≠现行推导"分叉必须经 RunManager.start
// 真实落档——agent.cwd 指向仓库真实目录（非 tmpdir → project 身份；夹具
// runDir 仍在 tmpdir，写面零越界）。
test("D2-②b M1b: project-kind 自决桶 → 事实沿冻结 slug（≠现行推导）且等于实际目录", async () => {
  const dir = await makeTempDir();
  try {
    const repoCwd = process.cwd(); // 仓库真目录=project 身份（不经 tmpdir 判定）
    const { resolveRunDirForWrite, projectFactForWrite } = await import("../../src/projectBuckets.js");
    const { identifyProjectFromCwd } = await import("../../src/projectIdentity.js");
    const prodIo = (await import("../../src/projectIdentity.js")).productionProjectIo();
    const identity = identifyProjectFromCwd(repoCwd, prodIo);
    assert.equal(identity.kind, "project", "测试前提：仓库 cwd=project 身份");
    // 冻结桶：手工建加长哈希 slug（≠现行 8-hex 推导）+索引
    const derived = (await import("node:crypto")).createHash("sha256").update(identity.key, "utf8").digest("hex");
    const frozenSlug = `${identity.displayName}-${derived.slice(0, 12)}`;
    assert.notEqual(frozenSlug, `${identity.displayName}-${derived.slice(0, 8)}`, "冻结名≠现行推导名");
    const runDir = join(dir, "runs");
    const frozenDir = join(runDir, "projects", frozenSlug);
    await mkdir(frozenDir, { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(frozenDir, ".project.json"),
      JSON.stringify({ key: identity.key, slug: frozenSlug, displayName: identity.displayName, rulesVersion: "td190-r2", createdAt: new Date().toISOString(), aliases: [] }), "utf8");
    await writeFile(join(runDir, "projects", ".index.json"),
      JSON.stringify({ version: 1, entries: { [identity.key]: frozenSlug } }), "utf8");
    const backend = {
      async spawn() {
        return {
          backend: "fake", backendSessionId: "ses_m1b",
          events: async function* () {
            yield { kind: "message", role: "assistant", parts: [{ type: "text", text: "ok" }] };
            yield { kind: "done", reason: "completed" };
          },
          abort: async () => {}, isAlive: () => false,
        };
      },
    };
    const manager = new RunManager({
      config: { registry: "config/agents.json", runDir, pollInterval: 10, waitTimeout: 2000, timeout: 2000, retries: 0 },
      readRegistry: async () => ({
        getAgent: (id, overrides = {}) => ({ id, backend: "fake", cwd: repoCwd, ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)) }),
        listAgents: () => [],
      }),
      backendFor: () => backend,
    });
    const run = await manager.start("w", { prompt: "go", runId: "run_m1b_fact" });
    try { await run.waitForCompletion({ pollInterval: 5 }); } catch { /* tolerate */ }
    assert.equal(basename(dirname(run.transcript.filePath)), frozenSlug, "转录实际位置=冻结桶（非重推 8-hex）");
    const raw = await import("node:fs/promises").then((m) => m.readFile(run.transcript.filePath, "utf8"));
    const started = raw.trim().split("\n").map((l) => JSON.parse(l)).find((e) => e.type === "run.started");
    assert.ok(started, "run.started 在档");
    assert.equal(started.project.bucket, frozenSlug, "事实 bucket=冻结 slug（M1b 核心：经 manager 落档的分叉用例）");
    assert.equal(started.project.bucket, basename(dirname(run.transcript.filePath)), "事实=实际目录");
    // 三轮 R3：manager 侧 claim 释放有钉——run.started 落盘后 .claims 零残留。
    assert.ok(existsSync(join(runDir, ".claims", "run_m1b_fact.g0.released")), "manager claim 已释放（run.started 落盘→g0.released 标记——八轮 R7-a：manager 侧释放从此有真钉）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("0114：续修子运行（sessionReuse turn=resume）的 run.started 不记 fresh_identity_transition；first 轮仍记", async () => {
  const dir = await makeTempDir();
  try {
    const priorRunId = "run_0114_resume_prior";
    const prior = new JsonlTranscript(join(dir, `${priorRunId}.jsonl`), { runId: priorRunId, agentId: "test" });
    await prior.append("run.started", { backend: "mock", cwd: dir });
    await prior.append("session.created", { backend: "mock", backendSessionId: "native-1", serveUrl: null });
    await prior.transitionState(null, "pending", "seed");
    await prior.transitionState("pending", "completed", "done");

    const backend = {
      supportsSessionReuse: true,
      supportsRoleContract: true,
      sessionOutlivesProcess: false,
      defaultBinary() { return "node"; },
      credentialEnvNames: () => [],
      validateAgentPolicy() {},
      async spawn() {
        return {
          backend: "mock", backendSessionId: "proc_1", messageId: "m1", admittedSeq: 5,
          async *events() { yield { kind: "done", reason: "completed" }; },
          abort: async () => {},
        };
      },
    };
    const readRegistry = async () => ({
      getAgent: (id) => ({ id, backend: "mock", cwd: dir, model: { id: "m" } }),
      listAgents: () => [],
    });
    const manager = new RunManager({
      config: { registry: "config/agents.json", runDir: dir, pollInterval: 5, waitTimeout: 1000, timeout: 2000, retries: 0, defaultIsolation: "none" },
      readRegistry,
      backendFor: () => backend,
    });
    const resolvedTarget = {
      kind: "resolved", source: "explicit", agentId: "test_agent",
      laneId: "test-lane", roleId: "researcher", lanesSha256: "ab".repeat(32),
    };

    const startResume = await manager.start("test_agent", {
      prompt: "fix", runId: "run_0114_resume_child",
      resolvedTarget,
      sessionReuse: {
        mode: "run_lineage", opaqueUuid: "11111111-2222-4333-8444-555555555555",
        turn: "resume", priorRunId,
      },
    });
    try { await startResume.waitForCompletion({ pollInterval: 5 }); } catch { /* tolerate */ }
    const resumeStarted = (await readTranscript(resolveTranscriptPath(dir, "run_0114_resume_child")))
      .find((e) => e.type === "run.started");
    assert.equal(resumeStarted.resolvedFrom, "explicit");
    assert.equal(resumeStarted.sessionReuseDecision, undefined,
      "continuation resumed the same provider session — not a fresh identity transition");

    const startFirst = await manager.start("test_agent", {
      prompt: "new lineage", runId: "run_0114_first_child",
      resolvedTarget,
      sessionReuse: {
        mode: "run_lineage", opaqueUuid: "22222222-3333-4444-8555-666666666666",
        turn: "first",
      },
    });
    try { await startFirst.waitForCompletion({ pollInterval: 5 }); } catch { /* tolerate */ }
    const firstStarted = (await readTranscript(resolveTranscriptPath(dir, "run_0114_first_child")))
      .find((e) => e.type === "run.started");
    assert.equal(firstStarted.sessionReuseDecision, "fresh_identity_transition",
      "a genuine first turn still records the fresh transition");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
