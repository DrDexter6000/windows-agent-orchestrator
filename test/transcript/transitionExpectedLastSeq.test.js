// test/transcript/transitionExpectedLastSeq.test.js
//
// transitionState 的 expectedLastSeq 选项（runs settle 的写入守卫）：
//   - 锁内最后 seq 与证明时记下的不一致 → 拒绝（observed_seq_changed）、不写终态；
//   - 一致 → 正常结算（factEvents 与 state_change 原子同批）；
//   - 终态判定默认绑定本运行（本 runId 的事件 + 旧式前缀；信封出现之后的无 runId
//     行与外 run 的伪造终态行都不参与 first-terminal-wins）；
//   - 不传该选项 → 既有 first-terminal-wins 拒绝路径照旧（行为不变）。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { JsonlTranscript, readTranscript } from "../../src/transcript.js";

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

async function seedPending(tp, runId) {
  const t = new JsonlTranscript(tp, { runId, agentId: "a" });
  await t.append("run.background_submitted", { background: true });
  await t.transitionState(null, "pending", "created");
  return t;
}

test("SEQ-01: expectedLastSeq 不符 → accepted:false、rejection.reason=observed_seq_changed、不写终态", async () => {
  const dir = tempDir("wao-seq01-");
  try {
    const tp = join(dir, "run_seq01.jsonl");
    await seedPending(tp, "run_seq01");
    const events = await readTranscript(tp);
    const staleSeq = events.at(-1).seq; // 证明时刻
    // 证明之后、写入之前：转录长过（别的写入者追加了一条）。
    const grow = new JsonlTranscript(tp, { runId: "run_seq01", agentId: "a", initialSeq: staleSeq });
    await grow.append("session.created", { backend: "process", backendSessionId: "proc_123" });

    const t = new JsonlTranscript(tp, { runId: "run_seq01", agentId: "a", initialSeq: staleSeq + 1 });
    const result = await t.transitionState("pending", "failed", "process_missing", {
      expectedLastSeq: staleSeq,
      factEvents: [{ type: "run.process_missing_confirmed", payload: { settledBy: "lead_settle" } }],
    });
    assert.equal(result.accepted, false);
    assert.equal(result.rejection.reason, "observed_seq_changed");
    assert.equal(result.rejection.observedLastSeq, staleSeq + 1);
    assert.equal(result.rejection.expectedLastSeq, staleSeq);

    const after = await readTranscript(tp);
    assert.ok(!after.some((e) => e.type === "run.state_change" && e.to === "failed"), "不写终态");
    assert.ok(!after.some((e) => e.type === "run.process_missing_confirmed"), "不写确认事实");
    assert.ok(after.some((e) => e.type === "run.state_change_rejected"
      && e.reason === "observed_seq_changed"), "拒绝有审计事件（不静默消失）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-02: expectedLastSeq 相符 → 正常接受，factEvents 与 state_change 原子同批", async () => {
  const dir = tempDir("wao-seq02-");
  try {
    const tp = join(dir, "run_seq02.jsonl");
    await seedPending(tp, "run_seq02");
    const events = await readTranscript(tp);
    const expectedLastSeq = events.at(-1).seq;

    const t = new JsonlTranscript(tp, { runId: "run_seq02", agentId: "a", initialSeq: expectedLastSeq });
    const result = await t.transitionState("pending", "failed", "process_missing", {
      expectedLastSeq,
      factEvents: [{ type: "run.process_missing_confirmed", payload: { settledBy: "lead_settle" } }],
    });
    assert.equal(result.accepted, true);
    assert.equal(result.state, "failed");
    assert.deepEqual(result.facts.map((f) => f.type), ["run.process_missing_confirmed"]);

    const after = await readTranscript(tp);
    const confirmed = after.find((e) => e.type === "run.process_missing_confirmed");
    const terminal = after.find((e) => e.type === "run.state_change" && e.to === "failed");
    assert.equal(confirmed.seq, terminal.seq - 1, "确认事实紧邻终态转移（同批连续 seq）");
    assert.equal(terminal.reason, "process_missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-03: 不传 expectedLastSeq → 行为不变：既有终态仍 first_terminal_wins，正常路径照写", async () => {
  const dir = tempDir("wao-seq03-");
  try {
    const tp = join(dir, "run_seq03.jsonl");
    await seedPending(tp, "run_seq03");
    const t1 = new JsonlTranscript(tp, { runId: "run_seq03", agentId: "a" });
    await t1.transitionState("pending", "failed", "backend_error", {});

    // 不传选项 + 已有终态 → 既有拒绝（first_terminal_wins），审计事件形状不变。
    const t2 = new JsonlTranscript(tp, { runId: "run_seq03", agentId: "a", initialSeq: 3 });
    const rejected = await t2.transitionState("pending", "aborted", "user", {
      attemptEvents: [{ type: "run.stop_requested", payload: { reason: "user" } }],
    });
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.rejection.reason, "first_terminal_wins");
    assert.equal(rejected.state, "failed");
    assert.deepEqual(rejected.attempts.map((a) => a.type), ["run.stop_requested"]);

    const raw = readFileSync(tp, "utf8");
    const rejection = raw.split("\n").filter(Boolean).map((l) => JSON.parse(l))
      .find((e) => e.type === "run.state_change_rejected");
    assert.ok(rejection.existingTerminal, "拒绝载荷仍带 existingTerminal（既有形状）");
    assert.equal(rejection.expectedLastSeq, undefined, "不出现新载荷字段");
    assert.equal(rejection.observedLastSeq, undefined);

    // 不传选项 + 无终态 → 正常接受（字节形状不变）。
    const tp2 = join(dir, "run_seq03b.jsonl");
    await seedPending(tp2, "run_seq03b");
    const t3 = new JsonlTranscript(tp2, { runId: "run_seq03b", agentId: "a" });
    const okResult = await t3.transitionState("pending", "failed", "process_missing", {});
    assert.equal(okResult.accepted, true);
    assert.deepEqual(okResult.facts, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-04: observed_seq_changed 拒绝也同批写 attemptEvents（无论成败都落盘的既有契约）", async () => {
  const dir = tempDir("wao-seq04-");
  try {
    const tp = join(dir, "run_seq04.jsonl");
    await seedPending(tp, "run_seq04");
    const events = await readTranscript(tp);
    const staleSeq = events.at(-1).seq;
    const t = new JsonlTranscript(tp, { runId: "run_seq04", agentId: "a", initialSeq: staleSeq });
    const result = await t.transitionState("pending", "failed", "process_missing", {
      expectedLastSeq: staleSeq - 1, // 永远不符
      attemptEvents: [{ type: "run.stop_requested", payload: { reason: "user" } }],
    });
    assert.equal(result.accepted, false);
    assert.equal(result.rejection.reason, "observed_seq_changed");
    assert.deepEqual(result.attempts.map((a) => a.type), ["run.stop_requested"]);
    const after = await readTranscript(tp);
    assert.ok(!after.some((e) => e.type === "run.state_change" && e.to === "failed"), "终态仍不写");
    assert.ok(after.some((e) => e.type === "run.stop_requested"), "attempt 事实落盘");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── TD-377：targetSinceSeq（stop 的锁内目标校验）与"未终态才写"原语 ──────────

async function seedSubmitted(tp, runId) {
  const t = await seedPending(tp, runId);
  await t.transitionState("pending", "submitted", "spawned");
  return readTranscript(tp);
}

// 两个独立用例（各自只注入一种事件）：任一判据半边被删，对应那条单独变红——
// 一条用例同时注入认领 + rerun 会互相掩护。
async function assertTargetChanged(tp, runId, snapshotSeq, mutate) {
  await mutate(new JsonlTranscript(tp, { runId, agentId: "a", initialSeq: snapshotSeq }));
  const t = new JsonlTranscript(tp, { runId, agentId: "a", initialSeq: snapshotSeq });
  const rejected = await t.transitionState("submitted", "aborted", "stop_requested", {
    targetSinceSeq: snapshotSeq,
    attemptEvents: [{ type: "run.stop_requested", payload: { reason: "user" } }],
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.rejection.reason, "target_changed");
  assert.equal(rejected.rejection.targetSinceSeq, snapshotSeq);
  assert.ok(Number.isInteger(rejected.rejection.targetChangedSeq), "拒绝载荷指出换了目标的那个事件");
  assert.deepEqual(rejected.attempts.map((a) => a.type), ["run.stop_requested"]);
  const after = await readTranscript(tp);
  assert.ok(!after.some((e) => e.type === "run.state_change" && e.to === "aborted"), "不写终态");
  assert.ok(after.some((e) => e.type === "run.state_change_rejected"
    && e.reason === "target_changed" && e.attemptedReason === "stop_requested"), "拒绝有审计事件");
  assert.ok(after.some((e) => e.type === "run.stop_requested"), "attempt 事实同批落盘");
}

test("SEQ-05a (TD-377): targetSinceSeq——快照之后只有 resume_claimed 认领 → target_changed", async () => {
  const dir = tempDir("wao-seq05a-");
  try {
    const tp = join(dir, "run_seq05a.jsonl");
    const events = await seedSubmitted(tp, "run_seq05a");
    await assertTargetChanged(tp, "run_seq05a", events.at(-1).seq, (writer) => (
      writer.transitionState("submitted", "submitted", "resume_claimed")
    ));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-05b (TD-377): targetSinceSeq——快照之后只有 run.rerun → target_changed", async () => {
  const dir = tempDir("wao-seq05b-");
  try {
    const tp = join(dir, "run_seq05b.jsonl");
    const events = await seedSubmitted(tp, "run_seq05b");
    await assertTargetChanged(tp, "run_seq05b", events.at(-1).seq, (writer) => (
      writer.append("run.rerun", { originalSessionId: "proc_1", newSessionId: "proc_2" })
    ));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-06 (TD-377): targetSinceSeq 接受面——快照之后的普通事件不挡 claim；无续跑事件的快照照常认领", async () => {
  const dir = tempDir("wao-seq06-");
  try {
    const tp = join(dir, "run_seq06.jsonl");
    const events = await seedSubmitted(tp, "run_seq06");
    const snapshotSeq = events.at(-1).seq;
    // 快照之后只多了普通 worker 事件（不是 rerun / 认领）：停止目标没换。
    const writer = new JsonlTranscript(tp, { runId: "run_seq06", agentId: "a", initialSeq: snapshotSeq });
    await writer.append("run.event", { kind: "message", role: "assistant" });

    const t = new JsonlTranscript(tp, { runId: "run_seq06", agentId: "a", initialSeq: snapshotSeq });
    const accepted = await t.transitionState("submitted", "aborted", "stop_requested", {
      targetSinceSeq: snapshotSeq,
      factEvents: [{ type: "run.aborted", payload: { reason: "stop_requested" } }],
    });
    assert.equal(accepted.accepted, true);
    assert.equal(accepted.state, "aborted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-08 (TD-377): 终态判定默认绑定本运行——外 run 伪造终态不挡认领/重放，本 run 终态照挡", async () => {
  const dir = tempDir("wao-seq08-");
  try {
    const tp = join(dir, "run_seq08.jsonl");
    await seedSubmitted(tp, "run_seq08");
    // 外 run 伪终态尾条（无 seq；TD-128 篡改探针形状）。
    writeFileSync(tp, `${JSON.stringify({
      ts: new Date().toISOString(), type: "run.state_change",
      runId: "run_evil", agentId: "a", from: "running", to: "completed", reason: "evil",
    })}\n`, { encoding: "utf8", flag: "a" });
    const events = await readTranscript(tp);
    const scoped = new JsonlTranscript(tp, { runId: "run_seq08", agentId: "a" });
    const claim = await scoped.transitionState("submitted", "submitted", "resume_claimed");
    assert.equal(claim.accepted, true, "外 run 终态不挡本 run 认领（默认绑定作用域）");
    const rerun = await scoped.appendUnlessTerminal("run.rerun", {
      originalSessionId: "proc_1", newSessionId: "proc_2", reason: "replay",
    });
    assert.equal(rerun.accepted, true, "外 run 终态不挡本 run 的重放记录（同一绑定纪律）");

    // 本 run 认领终态之后（干净文件，无外 run 行）：两条路都拒。
    const tp2 = join(dir, "run_seq08b.jsonl");
    await seedSubmitted(tp2, "run_seq08b");
    const own = new JsonlTranscript(tp2, { runId: "run_seq08b", agentId: "a" });
    await own.transitionState("submitted", "aborted", "external_signal");
    const before = (await readTranscript(tp2)).length;
    const ownScoped = new JsonlTranscript(tp2, { runId: "run_seq08b", agentId: "a" });
    const refusedClaim = await ownScoped.transitionState("submitted", "submitted", "resume_claimed");
    assert.equal(refusedClaim.accepted, false, "本 run 终态照样 first-terminal-wins");
    assert.equal(refusedClaim.state, "aborted");
    const refusedRerun = await ownScoped.appendUnlessTerminal("run.rerun", {
      originalSessionId: "proc_1", newSessionId: "proc_3", reason: "replay",
    });
    assert.equal(refusedRerun.accepted, false);
    assert.equal(refusedRerun.state, "aborted");
    assert.equal((await readTranscript(tp2)).length, before + 1,
      "认领被拒只落一条审计；未终态才写的原语零写入");
    assert.equal(events.some((e) => e.type === "run.state_change" && e.to === "completed"), true,
      "夹具：外 run 终态行确实在文件里");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-09 (TD-377 续修): 外 run 伪造的 resume_claimed / run.rerun 行不触发 target_changed（runId 过滤）", async () => {
  const dir = tempDir("wao-seq09-");
  try {
    const tp = join(dir, "run_seq09.jsonl");
    const events = await seedSubmitted(tp, "run_seq09");
    const snapshotSeq = events.at(-1).seq;
    // 快照之后：外 run 伪造的"续跑认领 + 重放"行（seq 比快照大——只有 runId
    // 过滤能挡住它们）。
    writeFileSync(tp, [
      JSON.stringify({
        ts: new Date().toISOString(), type: "run.state_change", seq: snapshotSeq + 1,
        runId: "run_evil", agentId: "a", from: "submitted", to: "submitted", reason: "resume_claimed",
      }),
      JSON.stringify({
        ts: new Date().toISOString(), type: "run.rerun", seq: snapshotSeq + 2,
        runId: "run_evil", agentId: "a", originalSessionId: "proc_1", newSessionId: "proc_2", reason: "replay",
      }),
    ].join("\n") + "\n", { encoding: "utf8", flag: "a" });

    const t = new JsonlTranscript(tp, { runId: "run_seq09", agentId: "a", initialSeq: snapshotSeq });
    const accepted = await t.transitionState("submitted", "aborted", "stop_requested", {
      targetSinceSeq: snapshotSeq,
      factEvents: [{ type: "run.aborted", payload: { reason: "stop_requested" } }],
    });
    assert.equal(accepted.accepted, true, "外 run 的行不得把停止挡成 target_changed");
    assert.equal(accepted.state, "aborted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-10 (217 续修): 拒绝回显按绑定作用域——外 run 终态不冒充本 run 状态", async () => {
  const dir = tempDir("wao-seq10-");
  try {
    const tp = join(dir, "run_seq10.jsonl");
    const events = await seedSubmitted(tp, "run_seq10");
    const snapshotSeq = events.at(-1).seq;
    // 外 run 伪造终态尾条（seq 在快照之后）：整份文件求状态会回显 completed。
    writeFileSync(tp, `${JSON.stringify({
      ts: new Date().toISOString(), type: "run.state_change", seq: snapshotSeq + 1,
      runId: "run_evil", agentId: "a", from: "running", to: "completed", reason: "evil",
    })}\n`, { encoding: "utf8", flag: "a" });

    // observed_seq_changed 拒绝：回显本 run 的 submitted，不是外 run 的 completed。
    const stale = new JsonlTranscript(tp, { runId: "run_seq10", agentId: "a", initialSeq: snapshotSeq + 1 });
    const observed = await stale.transitionState("submitted", "failed", "backend_error", {
      expectedLastSeq: snapshotSeq - 1,
    });
    assert.equal(observed.accepted, false);
    assert.equal(observed.rejection.reason, "observed_seq_changed");
    assert.equal(observed.state, "submitted", "回显本 run 状态，不读外 run 终态");

    // target_changed 拒绝：外 run 终态在场时同样只回显本 run 状态。
    const writer = new JsonlTranscript(tp, { runId: "run_seq10", agentId: "a", initialSeq: snapshotSeq + 1 });
    await writer.transitionState("submitted", "submitted", "resume_claimed");
    const moved = new JsonlTranscript(tp, { runId: "run_seq10", agentId: "a", initialSeq: snapshotSeq + 1 });
    const target = await moved.transitionState("submitted", "aborted", "stop_requested", {
      targetSinceSeq: snapshotSeq,
    });
    assert.equal(target.accepted, false);
    assert.equal(target.rejection.reason, "target_changed");
    assert.equal(target.state, "submitted", "回显本 run 状态，不读外 run 终态");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-11 (217 续修二): 新式转录后插的无 runId run.rerun 不算数——不触发 target_changed", async () => {
  const dir = tempDir("wao-seq11-");
  try {
    const tp = join(dir, "run_seq11.jsonl");
    const events = await seedSubmitted(tp, "run_seq11");
    const snapshotSeq = events.at(-1).seq;
    // 种子事件全部带本 runId（新式）；尾部后插一条无 runId 的 rerun。
    writeFileSync(tp, `${JSON.stringify({
      ts: new Date().toISOString(), seq: snapshotSeq + 1, type: "run.rerun",
      originalSessionId: "proc_1", newSessionId: "proc_forged", reason: "replay",
    })}\n`, { encoding: "utf8", flag: "a" });

    const t = new JsonlTranscript(tp, { runId: "run_seq11", agentId: "a", initialSeq: snapshotSeq + 1 });
    const accepted = await t.transitionState("submitted", "aborted", "stop_requested", {
      targetSinceSeq: snapshotSeq,
      factEvents: [{ type: "run.aborted", payload: { reason: "stop_requested" } }],
    });
    assert.equal(accepted.accepted, true, "信封之后的无 runId rerun 不算停止目标变化");
    assert.equal(accepted.state, "aborted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SEQ-07 (TD-377): appendUnlessTerminal——未终态才写；已认领终态 → 不写、返回现有状态", async () => {
  const dir = tempDir("wao-seq07-");
  try {
    const tp = join(dir, "run_seq07.jsonl");
    await seedSubmitted(tp, "run_seq07");

    // 未终态：写入成功，事件带分配的 seq 与信封。
    const t1 = new JsonlTranscript(tp, { runId: "run_seq07", agentId: "a" });
    const written = await t1.appendUnlessTerminal("run.rerun", {
      originalSessionId: "proc_1", newSessionId: "proc_2", reason: "replay",
    });
    assert.equal(written.accepted, true);
    assert.equal(written.event.type, "run.rerun");
    assert.ok(Number.isInteger(written.event.seq));
    assert.equal(written.event.runId, "run_seq07");

    // 别人先认领终态 → 原语不写，如实返回现有状态。
    const terminalWriter = new JsonlTranscript(tp, { runId: "run_seq07", agentId: "a" });
    await terminalWriter.transitionState("submitted", "aborted", "external_signal");
    const before = (await readTranscript(tp)).length;
    const t2 = new JsonlTranscript(tp, { runId: "run_seq07", agentId: "a" });
    const refused = await t2.appendUnlessTerminal("run.rerun", { originalSessionId: "proc_1", newSessionId: "proc_3", reason: "replay" });
    assert.equal(refused.accepted, false);
    assert.equal(refused.state, "aborted");
    const after = await readTranscript(tp);
    assert.equal(after.length, before, "拒绝路径零写入");
    assert.equal(after.filter((e) => e.type === "run.rerun").length, 1, "没有第二条 rerun");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
