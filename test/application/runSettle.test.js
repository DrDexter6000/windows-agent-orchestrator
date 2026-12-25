// test/application/runSettle.test.js
//
// `wao runs settle` 的数据逻辑（任务第 3 步）：
//   - 五道门的通过与拒绝各一条（闭集理由）；
//   - owner 租约心跳走真实 readOwnerLease 读文件（TD-316）：有限远未来
//     heartbeatAt 不算新鲜、租约门照走；1e400（解析成 Infinity）判畸形 →
//     owner_lease_corrupt；
//   - dry-run 零写入（转录字节不变）；
//   - --apply 写入的事件形状（failed/process_missing + 确认事实载荷）；
//   - expectedLastSeq 不符 → observed_seq_changed、不写终态；
//   - 先写终态者胜（证明与写入之间他方落了终态 → terminal）；
//   - 非终态运行带确认事实（腐蚀）→ 抛错不写；
//   - 理由空 → 抛错。
//
// 进程探测/时钟/扫描全部注入；零真实进程、零真实 PowerShell。
// expectedLastSeq"不传选项行为不变"由 test/transcript/transitionExpectedLastSeq.test.js
// 在 transcript 层钉住。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

import { JsonlTranscript, readTranscript } from "../../src/transcript.js";
import { checkOwnerLiveness, readOwnerLease } from "../../src/application/ownerLiveness.js";
import {
  settleRun,
  listSettleCandidates,
  proveVerifierGone,
  SETTLE_REJECTION_REASONS,
  VERIFIER_GONE_REFUSALS,
  SETTLE_QUIET_WINDOW_MS,
  QUIET_WINDOW_IGNORED_EVENT_TYPES,
  parseRunnerScanOutput,
  defaultRunnerScan,
  buildRunnerScanScript,
  judgeRunnerProcesses,
} from "../../src/application/runSettle.js";
import { PS_SYSTEM_MODULES } from "../../src/platform/processInfo.js";

// Windows 那条扫描路（PowerShell，execFileFn 可注入）。
const windowsScan = (runId, execFileFn, notBeforeMs = null) =>
  defaultRunnerScan(runId, execFileFn, notBeforeMs, { platform: "win32" });

const NOW = Date.parse("2026-10-15T12:00:00.000Z");
const OLD = "2026-09-01T00:00:00.000Z"; // 远早于 15 分钟静默窗

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeLines(tp, lines) {
  writeFileSync(tp, `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`, "utf8");
}

const ev = (runId, seq, type, ts, extra = {}) => ({
  runId, agentId: "coder_x", type, seq, ts, ...extra,
});

/** 建会话前死掉的后台运行（任务背景第一类）。 */
function seedNoSession(tp, runId) {
  writeLines(tp, [
    ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
    ev(runId, 2, "run.background_submitted", OLD, { background: true }),
    ev(runId, 3, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
  ]);
}

/** 中途死掉的 proc 会话运行（任务背景第二类）。 */
function seedProcSession(tp, runId, pid = 4321) {
  writeLines(tp, [
    ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
    ev(runId, 2, "run.background_submitted", OLD, { background: true }),
    ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: `proc_${pid}` }),
    ev(runId, 4, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
    ev(runId, 5, "run.state_change", OLD, { from: "pending", to: "running", reason: "first_event" }),
  ]);
}

/** 全部通过的注入集；各测试按需覆写单门。
 * bootTimeFn 缺省取 OLD 之前（现有无 pid 用例的机器"开机早于最后活动"），
 * TD-348 的放行用例显式覆写成更晚的开机时刻。 */
function settleDeps(overrides = {}) {
  return {
    nowFn: () => NOW,
    ownerLeaseReader: () => ({ present: false }),
    identifyFn: async () => ({ verdict: "gone", basis: "pid_exited" }),
    runnerScanFn: async () => ({ alive: false }),
    bootTimeFn: () => Date.parse(OLD) - 86_400_000,
    ...overrides,
  };
}

const REASON = "机器 2026-09-30 重启过，runner 与会话进程都不在了，转录无终态记录。";

// ── 拒绝理由闭集 ──────────────────────────────────────────────────────────────

test("SET-00: 拒绝理由闭集与静默窗常量", () => {
  assert.deepEqual(SETTLE_REJECTION_REASONS, [
    "terminal", "unknown_state", "owner_fresh", "owner_lease_corrupt", "owner_alive",
    "runner_alive", "runner_scan_failed", "quiet_window", "foreground_no_session",
    "session_ambiguous", "session_has_stop_route", "process_alive", "process_identity_unknown",
    "observed_seq_changed",
  ]);
  assert.equal(SETTLE_QUIET_WINDOW_MS, 15 * 60 * 1000, "静默窗 15 分钟具名常量");
});

// ── 门 1：状态 ────────────────────────────────────────────────────────────────

test("SET-01: 门 1 拒绝——终态运行 → terminal", async () => {
  const dir = tempDir("wao-set-01-");
  try {
    const runId = "run_set01";
    seedProcSession(dir ? join(dir, `${runId}.jsonl`) : "", runId);
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId, 4, "run.completed", OLD, {}),
      ev(runId, 5, "run.state_change", OLD, { from: "running", to: "completed", reason: "done" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "terminal");
    assert.ok(Array.isArray(r.gates) && r.gates.length >= 1, "拒绝附已评估门的事实");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-02: 门 1 拒绝——状态不在闭集 → unknown_state", async () => {
  const dir = tempDir("wao-set-02-");
  try {
    const runId = "run_set02";
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.state_change", OLD, { from: null, to: "limbo", reason: "future" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "unknown_state");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 门 2：owner 租约 ──────────────────────────────────────────────────────────

test("SET-03: 门 2 通过——租约缺失 + proc 会话判 gone → eligible", async () => {
  const dir = tempDir("wao-set-03-");
  try {
    const runId = "run_set03";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.eligible, true);
    assert.equal(r.sessionShape, "process_session");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-04: 门 2 拒绝——租约新鲜 → owner_fresh", async () => {
  const dir = tempDir("wao-set-04-");
  try {
    const runId = "run_set04";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: true, heartbeatAt: NOW - 1000, pid: 100 }),
    }) });
    assert.equal(r.refused, "owner_fresh");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-05: 门 2 拒绝——租约损坏 → owner_lease_corrupt", async () => {
  const dir = tempDir("wao-set-05-");
  try {
    const runId = "run_set05";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: () => ({ present: true, wellFormed: false }),
    }) });
    assert.equal(r.refused, "owner_lease_corrupt");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-06: 门 2 拒绝——过期租约 owner pid 判 same → owner_alive（锚=heartbeatAt）", async () => {
  const dir = tempDir("wao-set-06-");
  try {
    const runId = "run_set06";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    let seenPid = null;
    let seenAnchor = null;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: NOW - 3600_000, pid: 777 }),
      identifyFn: async (pid, anchorAt) => {
        seenPid = pid; seenAnchor = anchorAt;
        return { verdict: "same", basis: "identity_confirmed" };
      },
    }) });
    assert.equal(r.refused, "owner_alive");
    assert.equal(seenPid, 777, "owner 身份门探的是租约里的 pid");
    assert.equal(seenAnchor, NOW - 3600_000, "owner 身份门的锚取租约 heartbeatAt");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-07: 门 2 拒绝——过期租约 owner pid 判 unknown → process_identity_unknown", async () => {
  const dir = tempDir("wao-set-07-");
  try {
    const runId = "run_set07";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: NOW - 3600_000, pid: 777 }),
      identifyFn: async () => ({ verdict: "unknown", basis: "identity_unknown" }),
    }) });
    assert.equal(r.refused, "process_identity_unknown");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-08: 门 2 通过——过期租约 owner pid 判 gone（锚=heartbeatAt）继续走后续门", async () => {
  const dir = tempDir("wao-set-08-");
  try {
    const runId = "run_set08";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    let ownerAnchor = null;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: NOW - 7200_000, pid: 777 }),
      identifyFn: async (pid, anchorAt) => {
        if (pid === 777) { ownerAnchor = anchorAt; return { verdict: "gone", basis: "pid_exited" }; }
        return { verdict: "gone", basis: "rebooted_since_anchor" };
      },
    }) });
    assert.equal(r.eligible, true);
    assert.equal(ownerAnchor, NOW - 7200_000);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 门 3：无活 runner ─────────────────────────────────────────────────────────

test("SET-09: 门 3 拒绝——扫描发现 runner → runner_alive", async () => {
  const dir = tempDir("wao-set-09-");
  try {
    const runId = "run_set09";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      runnerScanFn: async () => ({ alive: true }),
    }) });
    assert.equal(r.refused, "runner_alive");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-10: 门 3 拒绝——扫描失败 → runner_scan_failed（单凭租约缺失不能证明 runner 已死）", async () => {
  const dir = tempDir("wao-set-10-");
  try {
    const runId = "run_set10";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      runnerScanFn: async () => ({ failed: true }),
    }) });
    assert.equal(r.refused, "runner_scan_failed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 门 4：静默窗 ──────────────────────────────────────────────────────────────

test("SET-11: 门 4 拒绝——最后一条绑定事件太新 → quiet_window（即使 runner 已死也只筛不代）", async () => {
  const dir = tempDir("wao-set-11-");
  try {
    const runId = "run_set11";
    const recent = new Date(NOW - 60_000).toISOString();
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId, 5, "run.event", recent, { kind: "message", data: "x" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "quiet_window");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// B92：Lead 调 run_delivery_repackage 被拒时 WAO 追加 run.delivery_repackage_rejected
// 审计（不经 runner）。被拒不证明任何进程还在活动——静默窗不因它重新计时。
test("SET-11b (B92): 被拒的重打包审计不重置静默窗；闭集只含这一项", async () => {
  assert.deepEqual(QUIET_WINDOW_IGNORED_EVENT_TYPES, ["run.delivery_repackage_rejected"],
    "不计入静默窗的事件类型闭集恰好一项");
  const dir = tempDir("wao-set-11b-");
  try {
    const runId = "run_set11b";
    const recent = new Date(NOW - 60_000).toISOString();
    // 最后一条绑定事件是被拒审计；它之前的事件已远超 15 分钟 → 门 4 按前一条放行。
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId, 5, "run.delivery_repackage_rejected", recent, { rejectionReason: "lease_held" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.eligible, true, "被拒审计之后无别的活动 → 按已满 15 分钟的前一条放行");
    assert.equal(r.sessionShape, "process_session");
    assert.equal(r.gates.find((g) => g.gate === "quiet_window").ok, true);

    // 被拒审计之后又有别的绑定事件 → 照那条算（闭集不豁免后续活动）。
    const runId2 = "run_set11b2";
    writeLines(join(dir, `${runId2}.jsonl`), [
      ev(runId2, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId2, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId2, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId2, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId2, 5, "run.delivery_repackage_rejected", OLD, { rejectionReason: "lease_held" }),
      ev(runId2, 6, "run.event", recent, { kind: "message", data: "x" }),
    ]);
    const r2 = await settleRun({ runId: runId2, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r2.refused, "quiet_window", "别的绑定事件照旧计时");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-11b2 (第 312 批修订): model_request 只给 Owner 汇总，不重置 Lead 的静默窗", async () => {
  const dir = tempDir("wao-set-11b2-");
  try {
    const runId = "run_set11b2";
    const recent = new Date(NOW - 60_000).toISOString();
    const other = "run_set11b2_other";
    // 最后一条是 model_request（recent）：不应把静默窗刷新，仍按之前 OLD 事件放行。
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId, 5, "run.event", recent, {
        kind: "model_request", basis: "decode", outputTokens: 10, generationMs: 100,
        firstTokenMs: 20, endedAtMs: NOW - 60_000,
      }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.eligible, true, "model_request 不刷新静默窗");
    assert.equal(r.gates.find((g) => g.gate === "quiet_window").ok, true);

    // model_request 之后又有真正的 worker 事件 → 照常刷新静默窗并拒绝。
    writeLines(join(dir, `${other}.jsonl`), [
      ev(other, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(other, 2, "run.background_submitted", OLD, { background: true }),
      ev(other, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(other, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(other, 5, "run.event", OLD, {
        kind: "model_request", basis: "decode", outputTokens: 10, generationMs: 100,
      }),
      ev(other, 6, "run.event", recent, { kind: "message", role: "assistant", parts: [{ type: "text", text: "hi" }] }),
    ]);
    const r2 = await settleRun({ runId: other, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r2.refused, "quiet_window", "别的 worker 事件照旧计时");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-11c (TD-377): 认领之后再证明——静默窗从 resume_claimed 认领起算 → quiet_window", async () => {
  const dir = tempDir("wao-set-11c-");
  try {
    const runId = "run_set11c";
    const recent = new Date(NOW - 60_000).toISOString();
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
      ev(runId, 5, "run.state_change", OLD, { from: "pending", to: "running", reason: "first_event" }),
      // 续跑认领是最新一条绑定事件：静默窗必须从它起算（不是从更早的 worker 事件）。
      ev(runId, 6, "run.state_change", recent, { from: "running", to: "submitted", reason: "resume_claimed" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "quiet_window", "认领之后还在静默窗内，不能结算");
    const fact = r.gates.find((g) => g.gate === "quiet_window");
    assert.ok(fact, "静默窗门已评估");
    assert.equal(fact.ok, false);
    assert.match(fact.detail, /距今 60s/, "窗口从认领时刻（60s 前）起算");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 门 5：会话 ────────────────────────────────────────────────────────────────

test("SET-12: 门 5 通过——无会话但有 background_submitted → no_session（建会话前死亡）", async () => {
  const dir = tempDir("wao-set-12-");
  try {
    const runId = "run_set12";
    seedNoSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.eligible, true);
    assert.equal(r.sessionShape, "no_session");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-13: 门 5 拒绝——前台运行（无会话无 background_submitted）→ foreground_no_session", async () => {
  const dir = tempDir("wao-set-13-");
  try {
    const runId = "run_set13";
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "foreground_no_session");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-14: 门 5 拒绝——serveUrl 会话 → session_has_stop_route", async () => {
  const dir = tempDir("wao-set-14-");
  try {
    const runId = "run_set14";
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "kimi-web" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "kimi-web", backendSessionId: "ses_1", serveUrl: "http://127.0.0.1:1" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "session_has_stop_route");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-15: 门 5 拒绝——native 会话 id 取不出 pid → session_ambiguous", async () => {
  const dir = tempDir("wao-set-15-");
  try {
    const runId = "run_set15";
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "deepseek-acp" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "deepseek-acp", backendSessionId: "native-uuid" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps() });
    assert.equal(r.refused, "session_ambiguous");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// B92：deepseek-acp 记下 hostPid 后（backend 变更），其会话形状是"上游 UUID
// 会话 id + hostPid"——门 5 靠 hostPid 锚到本机进程，判 gone 即通过（无 hostPid
// 的旧形状照旧 session_ambiguous，见 SET-15）。
test("SET-15b (B92): deepseek-acp 会话（UUID + hostPid）过得了门 5", async () => {
  const dir = tempDir("wao-set-15b-");
  try {
    const runId = "run_set15b";
    const uuidSessionId = "75c13e12-ce24-4409-b88e-59669cc70712";
    let seenPid = null;
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "deepseek-acp" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "deepseek-acp", backendSessionId: uuidSessionId, hostPid: 4321 }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      identifyFn: async (pid) => { seenPid = pid; return { verdict: "gone", basis: "pid_exited" }; },
    }) });
    assert.equal(r.eligible, true, "UUID 会话 id + hostPid → 门 5 可锚定");
    assert.equal(r.sessionShape, "process_session");
    assert.equal(seenPid, 4321, "pid 取 session.created.hostPid（UUID 解析不出 pid）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── TD-348：重启之后的僵尸运行可以结算（门 5 的 session_rebooted 出口） ──────

/** 只有上游 UUID 会话、没有本机 pid 的旧 deepseek-acp 形状（TD-348 的目标）。 */
function seedUuidSessionOnly(tp, runId) {
  writeLines(tp, [
    ev(runId, 1, "run.started", OLD, { backend: "deepseek-acp" }),
    ev(runId, 2, "run.background_submitted", OLD, { background: true }),
    ev(runId, 3, "session.created", OLD, { backend: "deepseek-acp", backendSessionId: "native-uuid-td348" }),
    ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
  ]);
}

test("SET-15c (TD-348): 取不出 pid，但开机晚于最后可见活动 → 门 5 放行 session_rebooted", async () => {
  const dir = tempDir("wao-set-15c-");
  try {
    const runId = "run_set15c";
    const tp = join(dir, `${runId}.jsonl`);
    seedUuidSessionOnly(tp, runId);
    const bootAt = Date.parse(OLD) + 60_000;
    const r = await settleRun({
      runId,
      runDir: dir,
      reasonText: REASON,
      apply: true,
      deps: settleDeps({ bootTimeFn: () => bootAt }),
    });
    assert.equal(r.settled, true, "重启证据成立即放行门 5，结算成功");
    assert.equal(r.sessionShape, "session_rebooted");
    const sessionGate = r.gates.find((g) => g.gate === "session");
    assert.equal(sessionGate.ok, true);
    assert.match(sessionGate.detail, /rebooted_since_anchor/);
    const after = await readTranscript(tp);
    assert.equal(after.find((e) => e.type === "run.process_missing_confirmed").sessionShape, "session_rebooted");
    assert.equal(after.find((e) => e.type === "run.state_change" && e.to === "failed").reason, "process_missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-15d (TD-348): 开机不晚于最后可见活动 → 照旧拒 session_ambiguous", async () => {
  const dir = tempDir("wao-set-15d-");
  try {
    const runId = "run_set15d";
    seedUuidSessionOnly(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      bootTimeFn: () => Date.parse(OLD), // 不严格晚于最后活动
    }) });
    assert.equal(r.refused, "session_ambiguous");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-15e (TD-348): 开机时刻不是有限数 → 照旧拒 session_ambiguous", async () => {
  const dir = tempDir("wao-set-15e-");
  try {
    for (const bad of [NaN, Infinity, -Infinity, "2026-09-02", null]) {
      const runId = `run_set15e_${String(bad).replaceAll(/[^a-z0-9]/gi, "_")}`;
      seedUuidSessionOnly(join(dir, `${runId}.jsonl`), runId);
      const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
        bootTimeFn: () => bad,
      }) });
      assert.equal(r.refused, "session_ambiguous", `bootAt=${String(bad)}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-15f (TD-348): owner 租约心跳比最后事件晚 → 以心跳为最后活动锚（开机不晚于心跳则拒）", async () => {
  const dir = tempDir("wao-set-15f-");
  try {
    const runId = "run_set15f";
    seedUuidSessionOnly(join(dir, `${runId}.jsonl`), runId);
    const heartbeatAt = Date.parse(OLD) + 3_600_000;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt, pid: 777 }),
      // 开机晚于最后事件、但早于租约心跳 → 重启关系不成立。
      bootTimeFn: () => Date.parse(OLD) + 60_000,
    }) });
    assert.equal(r.refused, "session_ambiguous", "心跳是最后可见活动，开机早于它不算重启后");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-15g (TD-348): 能取到 pid 的会话不读开机时刻（行为不变）", async () => {
  const dir = tempDir("wao-set-15g-");
  try {
    const runId = "run_set15g";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    let bootReads = 0;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      bootTimeFn: () => { bootReads += 1; throw new Error("boot time must not be read for a pid session"); },
    }) });
    assert.equal(r.eligible, true);
    assert.equal(r.sessionShape, "process_session");
    assert.equal(bootReads, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-15h (TD-348 review): last activity is the MAX bound-event ts, not the file's last line", async () => {
  const dir = tempDir("wao-set-15h-");
  try {
    const runId = "run_set15h";
    const recent = "2026-09-20T00:00:00.000Z"; // later than OLD, but appended before the last line
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "deepseek-acp" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "deepseek-acp", backendSessionId: "native-uuid-out-of-order" }),
      ev(runId, 4, "run.state_change", recent, { from: null, to: "running", reason: "first_event" }),
      // Out-of-order tail: the last line is OLD, but the run's latest activity
      // is `recent` above.
      ev(runId, 5, "run.event", OLD, { kind: "message", data: "late append" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      bootTimeFn: () => Date.parse(OLD) + 60_000, // after OLD, before `recent`
    }) });
    assert.equal(r.refused, "session_ambiguous", "boot is not later than the MAX activity ts");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-16: 门 5 拒绝——会话进程判 same → process_alive（锚=session.created 的 ts）", async () => {
  const dir = tempDir("wao-set-16-");
  try {
    const runId = "run_set16";
    seedProcSession(join(dir, `${runId}.jsonl`), runId, 4321);
    let seenPid = null;
    let seenAnchor = null;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      identifyFn: async (pid, anchorAt) => {
        seenPid = pid; seenAnchor = anchorAt;
        return { verdict: "same", basis: "identity_confirmed" };
      },
    }) });
    assert.equal(r.refused, "process_alive");
    assert.equal(seenPid, 4321, "会话身份门探的是 proc_ 解析出的 pid");
    assert.equal(seenAnchor, Date.parse(OLD), "锚取 session.created 的 ts");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-17: 门 5 拒绝——会话进程判 unknown → process_identity_unknown", async () => {
  const dir = tempDir("wao-set-17-");
  try {
    const runId = "run_set17";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      identifyFn: async () => ({ verdict: "unknown", basis: "identity_unknown" }),
    }) });
    assert.equal(r.refused, "process_identity_unknown");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-18: 门 5——重放过：锚取 run.rerun 的 ts、pid 取重放记录（新进程不会被旧锚误判）", async () => {
  const dir = tempDir("wao-set-18-");
  try {
    const runId = "run_set18";
    const rerunTs = "2026-09-20T00:00:00.000Z";
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_1111" }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId, 5, "run.rerun", rerunTs, { originalSessionId: "proc_1111", newSessionId: "proc_9999", reason: "replay", hostPid: 8888 }),
    ]);
    let seenPid = null;
    let seenAnchor = null;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      identifyFn: async (pid, anchorAt) => {
        seenPid = pid; seenAnchor = anchorAt;
        return { verdict: "gone", basis: "pid_reused" };
      },
    }) });
    assert.equal(r.eligible, true, "重放后的新进程判 gone → 可结算");
    assert.equal(seenPid, 9999, "pid 取重放记录的 newSessionId（proc_ 优先于 hostPid）");
    assert.equal(seenAnchor, Date.parse(rerunTs), "锚取 run.rerun 的 ts，不沿用旧 session.created");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── dry-run 与 apply ──────────────────────────────────────────────────────────

test("SET-21: dry-run 零写入（转录字节不变）", async () => {
  const dir = tempDir("wao-set-21-");
  try {
    const runId = "run_set21";
    const tp = join(dir, `${runId}.jsonl`);
    seedNoSession(tp, runId);
    const before = readFileSync(tp, "utf8");
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: false, deps: settleDeps() });
    assert.equal(r.eligible, true);
    assert.equal(readFileSync(tp, "utf8"), before, "dry-run 转录字节不变");
    assert.equal(r.note.includes("dry-run"), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-22: apply 写入事件形状——failed/process_missing + 确认事实载荷", async () => {
  const dir = tempDir("wao-set-22-");
  try {
    const runId = "run_set22";
    const tp = join(dir, `${runId}.jsonl`);
    seedNoSession(tp, runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps() });
    assert.equal(r.settled, true);
    assert.equal(r.sessionShape, "no_session");
    assert.equal(r.reasonSha256, createHash("sha256").update(REASON, "utf8").digest("hex"));

    const after = await readTranscript(tp);
    const confirm = after.find((e) => e.type === "run.process_missing_confirmed");
    assert.ok(confirm, "写入确认事实");
    assert.equal(confirm.settledBy, "lead_settle");
    assert.equal(confirm.sessionShape, "no_session");
    assert.equal(confirm.reason, REASON);
    assert.equal(confirm.reasonSha256, createHash("sha256").update(REASON, "utf8").digest("hex"));
    assert.equal(confirm.runId, runId);
    const terminal = after.find((e) => e.type === "run.state_change" && e.to === "failed");
    assert.ok(terminal, "写入终态");
    assert.equal(terminal.reason, "process_missing");
    assert.equal(terminal.from, "pending");
    assert.equal(confirm.seq, terminal.seq - 1, "确认事实与终态转移原子同批（连续 seq）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-23: apply——proc 会话运行：sessionShape=process_session", async () => {
  const dir = tempDir("wao-set-23-");
  try {
    const runId = "run_set23";
    const tp = join(dir, `${runId}.jsonl`);
    seedProcSession(tp, runId);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps() });
    assert.equal(r.settled, true);
    assert.equal(r.sessionShape, "process_session");
    const after = await readTranscript(tp);
    assert.equal(after.find((e) => e.type === "run.process_missing_confirmed").sessionShape, "process_session");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-24: expectedLastSeq 不符 → observed_seq_changed、不写终态（证明后转录长过）", async () => {
  const dir = tempDir("wao-set-24-");
  try {
    const runId = "run_set24";
    const tp = join(dir, `${runId}.jsonl`);
    seedNoSession(tp, runId);
    // 门评估读到的是"少了最后一条"的快照（证明时刻的视图），锁内实读多一条
    // ——等价于证明之后别的写入者追加了事件。
    let reads = 0;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps({
      readTranscriptFn: async (p) => {
        reads += 1;
        const all = await readTranscript(p);
        return reads === 1 ? all.slice(0, -1) : all;
      },
    }) });
    assert.equal(r.refused, "observed_seq_changed");
    const after = await readTranscript(tp);
    assert.ok(!after.some((e) => e.type === "run.state_change" && e.to === "failed"), "不写终态");
    assert.ok(!after.some((e) => e.type === "run.process_missing_confirmed"), "不写确认事实");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-24b (TD-377): 证明之后出现续跑认领（resume_claimed）→ apply 被拒 observed_seq_changed、零终态", async () => {
  const dir = tempDir("wao-set-24b-");
  try {
    const runId = "run_set24b";
    const tp = join(dir, `${runId}.jsonl`);
    seedNoSession(tp, runId);
    let reads = 0;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps({
      readTranscriptFn: async (p) => {
        reads += 1;
        const all = await readTranscript(p);
        if (reads === 1) {
          // 证明开始之后、写入之前：一次 resume 原子认领落盘。
          const writer = new JsonlTranscript(tp, {
            runId, agentId: "coder_x", initialSeq: all.at(-1).seq,
          });
          await writer.transitionState("pending", "submitted", "resume_claimed");
        }
        return all;
      },
    }) });
    assert.equal(r.refused, "observed_seq_changed", "锁内多出认领事件 → 证明作废");
    const after = await readTranscript(tp);
    assert.equal(after.some((e) => e.type === "run.state_change" && e.to === "failed"), false, "不写终态");
    assert.equal(after.some((e) => e.type === "run.process_missing_confirmed"), false, "不写确认事实");
    const rejected = after.find((e) => e.type === "run.state_change_rejected");
    assert.ok(rejected, "拒绝审计落盘");
    assert.equal(rejected.reason, "observed_seq_changed");
    assert.equal(rejected.attemptedReason, "process_missing");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-25: 先写终态者胜——终态后被复活的转录（findState 非终态、锁内已有终态，seq 未变）→ terminal", async () => {
  const dir = tempDir("wao-set-25-");
  try {
    const runId = "run_set25";
    const tp = join(dir, `${runId}.jsonl`);
    // 终态后又错误复活到 running：findState（门 1 用）= running 非终态 → 过门；
    // transitionState 锁内的 _detectExistingTerminal 认得 completed（防复活）→
    // first_terminal_wins。seq 没变，走的不是 observed_seq_changed 分支。
    writeLines(tp, [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
      ev(runId, 4, "run.state_change", OLD, { from: "pending", to: "completed", reason: "done" }),
      ev(runId, 5, "run.state_change", OLD, { from: "completed", to: "running", reason: "evil_revival" }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps() });
    assert.equal(r.refused, "terminal");
    const after = await readTranscript(tp);
    assert.ok(!after.some((e) => e.type === "run.process_missing_confirmed"), "败者不写确认事实");
    assert.ok(!after.some((e) => e.type === "run.state_change" && e.to === "failed"), "不写终态");
    // 拒绝按既有契约落一条审计事件（不静默消失），且只此一条新事件。
    assert.equal(after.length, 6);
    assert.equal(after.at(-1).type, "run.state_change_rejected");
    assert.equal(after.at(-1).reason, "first_terminal_wins");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-25b (217 批): 外 run 伪造终态不挡本 run 结算——终态判定绑定本运行", async () => {
  const dir = tempDir("wao-set-25b-");
  try {
    const runId = "run_set25b";
    const tp = join(dir, `${runId}.jsonl`);
    seedProcSession(tp, runId);
    // 外 run 的终态行先落盘（seq 6 > 本 run 最后一条）：按整份文件判定会误以为已终态。
    writeFileSync(tp, `${JSON.stringify({
      runId: "run_evil", agentId: "coder_x", type: "run.state_change",
      seq: 6, ts: OLD, from: "running", to: "completed", reason: "evil",
    })}\n`, { encoding: "utf8", flag: "a" });

    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps() });
    assert.equal(r.settled, true, "外 run 终态不挡本 run 结算");
    assert.equal(r.state, "failed");
    const after = await readTranscript(tp);
    const failed = after.filter((e) => e.type === "run.state_change" && e.to === "failed");
    assert.equal(failed.length, 1, "恰一条到 failed 的转移");
    assert.equal(failed[0].runId, runId, "终态转移绑定本 run");
    assert.equal(after.filter((e) => e.type === "run.process_missing_confirmed").length, 1);
    assert.ok(after.some((e) => e.type === "run.state_change"
      && e.runId === "run_evil" && e.to === "completed"), "夹具：外 run 终态行仍在文件里");
    assert.equal(after.some((e) => e.type === "run.state_change_rejected"), false,
      "没有 first_terminal_wins 拒绝审计（预判与认领同一绑定口径）");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-26: 非终态运行带确认事实（持久记录腐蚀）→ 抛错、不写", async () => {
  const dir = tempDir("wao-set-26-");
  try {
    const runId = "run_set26";
    const tp = join(dir, `${runId}.jsonl`);
    writeLines(tp, [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
      ev(runId, 4, "run.process_missing_confirmed", OLD, { settledBy: "lead_settle" }),
    ]);
    await assert.rejects(
      () => settleRun({ runId, runDir: dir, reasonText: REASON, apply: true, deps: settleDeps() }),
      /confirmation in a nonterminal state/,
    );
    const after = await readTranscript(tp);
    assert.equal(after.length, 4, "未追加任何事件");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-27: 理由空 → 抛错；runId/转录缺失的输入面", async () => {
  const dir = tempDir("wao-set-27-");
  try {
    await assert.rejects(
      () => settleRun({ runId: "run_set27", runDir: dir, reasonText: "   ", deps: settleDeps() }),
      /reasonText must be non-empty/,
    );
    await assert.rejects(
      () => settleRun({ runId: "../escape", runDir: dir, reasonText: REASON, deps: settleDeps() }),
      /invalid runId/,
    );
    await assert.rejects(
      () => settleRun({ runId: "run_nope", runDir: dir, reasonText: REASON, deps: settleDeps() }),
      /no transcript/,
    );
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 列候选（只读） ────────────────────────────────────────────────────────────

test("SET-28: 列候选——非终态且无新鲜心跳逐条给结论；终态/新鲜心跳不列；坏转录跳过", async () => {
  const dir = tempDir("wao-set-28-");
  try {
    seedNoSession(join(dir, "run_cand_a.jsonl"), "run_cand_a");
    seedProcSession(join(dir, "run_cand_b.jsonl"), "run_cand_b");
    // 终态：不列。
    writeLines(join(dir, "run_done.jsonl"), [
      ev("run_done", 1, "run.state_change", OLD, { from: null, to: "completed", reason: "done" }),
    ]);
    // 新鲜 owner 心跳：不列。
    seedProcSession(join(dir, "run_fresh.jsonl"), "run_fresh");
    writeFileSync(join(dir, ".owner-run_fresh"), JSON.stringify({ pid: 1, heartbeatAt: NOW - 1000 }), "utf8");
    // 坏转录：跳过。
    writeFileSync(join(dir, "run_broken.jsonl"), "{not json}\n", "utf8");

    const result = await listSettleCandidates({
      runDir: dir,
      deps: settleDeps({
        // 与生产同判：真实 checkOwnerLiveness 读 .owner 文件判新鲜。
        ownerHeartbeatReader: (runDir2, runId, now) => checkOwnerLiveness(runDir2, runId, now),
      }),
    });
    assert.equal(result.runDir, dir);
    const ids = result.candidates.map((c) => c.runId);
    assert.deepEqual(ids, ["run_cand_a", "run_cand_b"], "只列非终态且无新鲜心跳的运行");
    const a = result.candidates.find((c) => c.runId === "run_cand_a");
    assert.equal(a.eligible, true);
    assert.equal(a.sessionShape, "no_session");
    assert.ok(Array.isArray(a.gates) && a.gates.length === 5, "通过运行给全部五道门的事实");
    const b = result.candidates.find((c) => c.runId === "run_cand_b");
    assert.equal(b.eligible, true);
    assert.equal(b.state, "running");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── 门 2 租约心跳（TD-316，端到端：真实 readOwnerLease 读磁盘租约文件） ────────

test("SET-32: 门 2——有限远未来 heartbeatAt 不算新鲜（TD-316）：租约门照走，eligible", async () => {
  const dir = tempDir("wao-set-32-");
  try {
    const runId = "run_set32";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    // settleDeps 默认带 present:false 的租约桩——显式换回真实 readOwnerLease
    // （同 SET-28 给 ownerHeartbeatReader 注真实 checkOwnerLiveness 的做法），
    // 让门 2 端到端读磁盘上的租约文件。pid 等其余字段合法、heartbeatAt 是
    // 有限数字但在阈值外的远未来：wellFormed:true 且 fresh:false（TD-316 前
    // 这里会读成 fresh:true）。
    writeFileSync(join(dir, `.owner-${runId}`), JSON.stringify({ pid: 100, heartbeatAt: NOW + 3600_000 }), "utf8");
    assert.equal(readOwnerLease(dir, runId, NOW).fresh, false, "自证：有限远未来按 TD-316 判不新鲜");
    let ownerAnchor = null;
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: readOwnerLease,
      identifyFn: async (pid, anchorAt) => {
        if (pid === 100) ownerAnchor = anchorAt;
        return { verdict: "gone", basis: "pid_exited" };
      },
    }) });
    assert.equal(r.eligible, true, "远未来心跳不再触发 owner_fresh；租约过门后其余门全过");
    assert.equal(ownerAnchor, NOW + 3600_000, "身份门以租约 heartbeatAt 为锚——租约确实被读到且判 wellFormed");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-33: 门 2 拒绝——租约写 1e400（JSON 解析成 Infinity）→ owner_lease_corrupt（保守拒绝）", async () => {
  const dir = tempDir("wao-set-33-");
  try {
    const runId = "run_set33";
    seedProcSession(join(dir, `${runId}.jsonl`), runId);
    // JSON.stringify 写不出 1e400（Infinity 会序列化成 null），必须落原始 JSON
    // 文本；ownerLeaseReader 同样显式换回真实 readOwnerLease（见 SET-32）。
    writeFileSync(join(dir, `.owner-${runId}`), '{"pid":100,"heartbeatAt":1e400}', "utf8");
    assert.equal(readOwnerLease(dir, runId, NOW).wellFormed, false, "自证：非有限 heartbeatAt 判畸形");
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      ownerLeaseReader: readOwnerLease,
    }) });
    assert.equal(r.refused, "owner_lease_corrupt", "畸形租约保守拒绝——既有正确行为，钉住");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-29: 列候选——被拒运行给闭集拒绝理由（不 eligible）", async () => {
  const dir = tempDir("wao-set-29-");
  try {
    // 前台运行 → foreground_no_session。
    writeLines(join(dir, "run_fg.jsonl"), [
      ev("run_fg", 1, "run.started", OLD, { backend: "claude-code" }),
      ev("run_fg", 2, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
    ]);
    const result = await listSettleCandidates({ runDir: dir, deps: settleDeps() });
    const fg = result.candidates.find((c) => c.runId === "run_fg");
    assert.equal(fg.eligible, false);
    assert.equal(fg.refusal, "foreground_no_session");
    assert.equal(fg.sessionShape, undefined, "被拒运行不给 sessionShape");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-30: runner 扫描判读只认哨兵行——扫描失败绝不读成没有 runner", () => {
  // 旧形状：CIM 出非终止错误时计数照样是 0、退出码 0。没有哨兵 = 失败。
  assert.deepEqual(parseRunnerScanOutput("0"), { failed: true });
  assert.deepEqual(parseRunnerScanOutput(""), { failed: true });
  assert.deepEqual(parseRunnerScanOutput(undefined), { failed: true });
  assert.deepEqual(parseRunnerScanOutput("wao-scan-ok:0"), { failed: true }, "缺第二段也不算成功");
  assert.deepEqual(parseRunnerScanOutput("wao-scan-ok:0:0\r\n"), { alive: false });
  assert.deepEqual(parseRunnerScanOutput("WARNING: x\nwao-scan-ok:0:0"), { alive: false }, "哨兵前有别的行照样认");
  assert.deepEqual(parseRunnerScanOutput("wao-scan-ok:1:0"), { alive: true });
  assert.deepEqual(parseRunnerScanOutput("wao-scan-ok:1:2"), { alive: true }, "命中优先于盲区");
  // 读不到命令行的 node 进程（如提权运行的）：证明不了 runner 不在。
  assert.deepEqual(parseRunnerScanOutput("wao-scan-ok:0:2"), { failed: true });
});

test("SET-31: 默认 runner 扫描——进程出错、旧式裸计数都判失败；脚本把 CIM 错误升级为终止错误", async () => {
  const calls = [];
  const fakeExec = (stdout, err = null) => (file, args, opts, cb) => {
    calls.push({ file, command: args[args.length - 1] });
    cb(err, stdout);
  };
  assert.deepEqual(await windowsScan("run_20260101000000000abcdef", fakeExec("0")), { failed: true });
  assert.deepEqual(await windowsScan("run_20260101000000000abcdef", fakeExec("", new Error("exit 1"))), { failed: true });
  assert.deepEqual(await windowsScan("run_20260101000000000abcdef", fakeExec("wao-scan-ok:0:0")), { alive: false });
  assert.deepEqual(await windowsScan("run_20260101000000000abcdef", fakeExec("wao-scan-ok:1:0")), { alive: true });
  const throwing = () => { throw new Error("spawn failed"); };
  assert.deepEqual(await windowsScan("run_20260101000000000abcdef", throwing), { failed: true });
  assert.equal(calls[0].file, "powershell.exe");
  assert.ok(calls[0].command.startsWith(`${PS_SYSTEM_MODULES}$ErrorActionPreference='Stop';`), "CIM 的非终止错误必须升级为终止错误");
  assert.match(calls[0].command, /--run-id run_20260101000000000abcdef/);
  assert.match(calls[0].command, /--resume-run-id run_20260101000000000abcdef/);
});

test("TD-495: buildRunnerScanScript 自带 PS_SYSTEM_MODULES 前缀，defaultRunnerScan 不重复拼接", async () => {
  const runId = "run_20260101000000000abcdef";
  for (const notBeforeMs of [null, Date.parse("2026-10-30T08:00:00.000Z")]) {
    const script = buildRunnerScanScript(runId, notBeforeMs);
    assert.ok(script.startsWith(`${PS_SYSTEM_MODULES}$ErrorActionPreference='Stop';`), "前缀在 buildRunnerScanScript 首段且不隔空格");
    assert.equal(script.split(PS_SYSTEM_MODULES).length - 1, 1, "前缀恰好一次");

    let command;
    await defaultRunnerScan(runId, (file, args, opts, cb) => {
      command = args[args.length - 1];
      cb(null, "wao-scan-ok:0:0");
    }, notBeforeMs, { platform: "win32" });
    assert.equal(command, script, "defaultRunnerScan 与 buildRunnerScanScript 共用同一份带前缀脚本");
  }
});

test("SET-63: 非 Windows 的 runner 判定——同样的三种写法、只认 node、排除自身和祖先、盲区按创建时间收窄", () => {
  const runId = "run_20260101000000000abcdef";
  const row = (pid, ppid, name, commandLine, startedAtMs = 1_000_000) => ({ pid, ppid, name, commandLine, startedAtMs });
  const self = [row(10, 1, "bash", "bash"), row(20, 10, "node", `node wao.js runs settle --run-id ${runId}`), row(30, 20, "node", "node scan")];
  const judge = (others, notBeforeMs = null) => judgeRunnerProcesses([...self, ...others], runId, notBeforeMs, 30);

  assert.deepEqual(judge([]), { alive: false }, "扫描进程与祖先带同一 runId 也不算");
  for (const flag of ["--run-id", "--resume-run-id", "resume"]) {
    assert.deepEqual(judge([row(40, 1, "node-v22", `/opt/node x.js ${flag} ${runId}`)]), { alive: true }, flag);
  }
  assert.deepEqual(judge([row(40, 1, "Node", `node x.js --RUN-ID ${runId}`)]), { alive: true }, "与 -like 一样不分大小写");
  assert.deepEqual(judge([row(40, 1, "bash", `bash -c 'wao resume ${runId}'`)]), { alive: false });
  assert.deepEqual(judge([row(40, 1, "node", null)]), { failed: true });
  assert.deepEqual(judge([row(40, 1, "node", null, null)], 2_000_000), { failed: true }, "读不到创建时间的照旧计入");
  assert.deepEqual(judge([row(40, 1, "node", null, 2_000_000 - 5_001)], 2_000_000), { alive: false });
  assert.deepEqual(judge([row(40, 1, "node", null, 2_000_000 - 5_000)], 2_000_000), { failed: true });
  assert.deepEqual(judge([row(40, 1, null, null)]), { failed: true }, "名字也不可信的行按 node 计");
  assert.deepEqual(judge([row(40, 1, null, null, 2_000_000 - 5_001)], 2_000_000), { alive: false });
  assert.deepEqual(judge([row(40, 1, "kworker/0:1", null)]), { alive: false }, "内核线程");
  assert.deepEqual(judgeRunnerProcesses([row(40, 1, "node", "node x")], runId, null, 30), { failed: true }, "清单里没有扫描进程自己");
});

test("SET-55: 非 Windows 的默认扫描读进程清单；读不到整张表按扫描失败", async () => {
  const runId = "run_20260101000000000abcdef";
  const stat = (pid, ppid) => `${pid} (node) S ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0`;
  const files = {
    "/proc/stat": "btime 1700000000\n",
    [`/proc/${process.pid}/stat`]: stat(process.pid, 1),
    [`/proc/${process.pid}/cmdline`]: "node\0test\0",
    "/proc/999999999/stat": stat(999999999, 1),
    "/proc/999999999/cmdline": `node\0wao.js\0--run-id\0${runId}\0`,
  };
  const io = {
    readFile: (path) => {
      if (Object.hasOwn(files, path)) return files[path];
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    },
    readdir: () => [String(process.pid), "999999999"],
    readlink: () => "/usr/bin/node",
  };
  assert.deepEqual(await defaultRunnerScan(runId, undefined, null, { platform: "linux", io }), { alive: true });
  const broken = { ...io, readdir: () => { throw new Error("EACCES"); } };
  assert.deepEqual(await defaultRunnerScan(runId, undefined, null, { platform: "linux", io: broken }), { failed: true });
});

// ═══════════════════════════════════════════════════════════════════════════
// 决定 0096：proveVerifierGone——终态 completed + 验证显式 pending 的后台运行，
// 其验证者是否已不在。全部探测注入；零真实进程、零真实 PowerShell。
// ═══════════════════════════════════════════════════════════════════════════

const BASE = "b".repeat(40);
const DELIVERED = "d".repeat(40);

function makePendingRef(runId, over = {}) {
  return {
    schemaVersion: 1,
    kind: "git_commit",
    runId,
    baseCommit: BASE,
    deliveryCommit: DELIVERED,
    branch: `wao/${runId}`,
    worktreePath: "D:/fake/wt",
    changedFiles: ["src/a.js"],
    verification: { status: "pending", commands: [], verifiedCommit: DELIVERED, results: [] },
    acceptance: { status: "pending", reviewerType: "lead_agent" },
    integration: { status: "pending", targetCommit: null },
    ...over,
  };
}

/**
 * 后台派发、已完成、交付显式 pending 的运行（验证者形状的基线）。
 * opts.rerun / opts.backgroundCount / opts.noBackground / opts.completed 可改前提。
 */
function seedVerifierGoneRun(tp, runId, opts = {}) {
  const ref = opts.ref ?? makePendingRef(runId);
  const events = [
    ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
    ev(runId, 2, "run.background_submitted", OLD, { background: true }),
    ev(runId, 3, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
    ev(runId, 4, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
    ev(runId, 5, "run.delivery_created", OLD, { delivery: ref }),
    ev(runId, 6, "run.state_change", OLD, { from: "running", to: "completed", reason: "done" }),
  ];
  if (opts.noBackground) events.splice(1, 1);
  if (opts.doubleBackground) events.splice(2, 0, ev(runId, 50, "run.background_submitted", OLD, { background: true }));
  if (opts.rerun) {
    events.push(ev(runId, 7, "run.rerun", OLD, {
      originalSessionId: "proc_4321", newSessionId: "proc_9999", reason: "replay", hostPid: 9999,
    }));
  }
  if (opts.extra) events.push(...opts.extra.map((e, i) => ev(runId, 100 + i, e.type, e.ts ?? OLD, e.extra ?? {})));
  writeLines(tp, events);
  return ref;
}

/** 前提取快照：读出已落盘的转录（prove 接收 events，不自己读）。 */
async function readSeed(tp) {
  return readTranscript(tp);
}

function proofDeps(overrides = {}) {
  return settleDeps(overrides);
}

test("SET-35b: completed 形状的 legacy ref（未显式声明 pending）照 B91 之前拒于 not_pending——交付事实校验就判它 invalid", async () => {
  const dir = tempDir("wao-vg-35b-");
  try {
    const runId = "run_vg35b";
    const tp = join(dir, `${runId}.jsonl`);
    const legacy = makePendingRef(runId, { verification: { commands: [], verifiedCommit: DELIVERED, results: [] } });
    seedVerifierGoneRun(tp, runId, { ref: legacy });
    const events = await readSeed(tp);
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: false, refusal: "not_pending" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-34: VERIFIER_GONE_REFUSALS 闭集", () => {
  assert.deepEqual(VERIFIER_GONE_REFUSALS, [
    "not_pending", "foreground_verifier", "resumed",
    "owner_lease_corrupt", "owner_fresh", "owner_alive",
    "process_identity_unknown", "quiet_window",
    "runner_scan_failed", "runner_alive",
  ]);
});

test("SET-35: 证明成立——租约缺失 → gone，basis=lease_missing", async () => {
  const dir = tempDir("wao-vg-35-");
  try {
    const runId = "run_vg35";
    const tp = join(dir, `${runId}.jsonl`);
    seedVerifierGoneRun(tp, runId);
    const events = await readSeed(tp);
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: true, basis: "lease_missing" });
    assert.equal(Object.hasOwn(r, "pid"), false, "不回显 pid");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-36: 证明成立——过期租约 + 身份判定三种 gone basis", async () => {
  const dir = tempDir("wao-vg-36-");
  try {
    for (const basis of ["pid_exited", "rebooted_since_anchor", "pid_reused"]) {
      const runId = `run_vg36_${basis}`;
      const tp = join(dir, `${runId}.jsonl`);
      seedVerifierGoneRun(tp, runId);
      const events = await readSeed(tp);
      let seen = null;
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps({
        ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: NOW - 3600_000, pid: 777 }),
        identifyFn: async (pid, anchorAt) => {
          seen = { pid, anchorAt };
          return { verdict: "gone", basis };
        },
      }) });
      assert.deepEqual(r, { gone: true, basis }, basis);
      assert.deepEqual(seen, { pid: 777, anchorAt: NOW - 3600_000 }, "探的是租约 pid 与 heartbeatAt 锚");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-37: not_pending——有结果 / 有 reverify 事实 / legacy 未显式 pending / 非终态", async () => {
  const dir = tempDir("wao-vg-37-");
  try {
    // ① 原始验证已有结果。
    {
      const runId = "run_vg37_result";
      const tp = join(dir, `${runId}.jsonl`);
      const ref = seedVerifierGoneRun(tp, runId);
      const events = await readSeed(tp);
      events.push(ev(runId, 200, "run.delivery_verification_passed", OLD, {
        delivery: { ...ref, verification: { status: "passed", commands: [], verifiedCommit: DELIVERED, results: [] } },
      }));
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    }
    // ② 原始验证 pending 却有 reverify 事实（断链）。
    {
      const runId = "run_vg37_reverify";
      const tp = join(dir, `${runId}.jsonl`);
      const ref = seedVerifierGoneRun(tp, runId);
      const events = await readSeed(tp);
      events.push(ev(runId, 200, "run.delivery_reverification_requested", OLD, {
        delivery: ref, deliveryCommit: DELIVERED, reason: "tooling_invalid",
      }));
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    }
    // ③ legacy created 未显式声明 pending（没有拒绝资格，也就没有这项证明）。
    {
      const runId = "run_vg37_legacy";
      const tp = join(dir, `${runId}.jsonl`);
      const legacyRef = makePendingRef(runId, { verification: { commands: [], verifiedCommit: DELIVERED, results: [] } });
      seedVerifierGoneRun(tp, runId, { ref: legacyRef });
      const events = await readSeed(tp);
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    }
    // ④ 非终态。
    {
      const runId = "run_vg37_running";
      const tp = join(dir, `${runId}.jsonl`);
      seedVerifierGoneRun(tp, runId);
      const events = (await readSeed(tp)).filter((e) => !(e.type === "run.state_change" && e.to === "completed"));
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-38: foreground_verifier——前台运行（无 background_submitted）", async () => {
  const dir = tempDir("wao-vg-38-");
  try {
    const runId = "run_vg38";
    const tp = join(dir, `${runId}.jsonl`);
    seedVerifierGoneRun(tp, runId, { noBackground: true });
    const events = await readSeed(tp);
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: false, refusal: "foreground_verifier" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-39: resumed——有绑定的 run.rerun（驱动进程换过）", async () => {
  const dir = tempDir("wao-vg-39-");
  try {
    const runId = "run_vg39";
    const tp = join(dir, `${runId}.jsonl`);
    seedVerifierGoneRun(tp, runId, { rerun: true });
    const events = await readSeed(tp);
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: false, refusal: "resumed" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function proveWith(seedOpts, depsOverrides) {
  const dir = tempDir("wao-vg-gate-");
  const runId = "run_vg_gate";
  try {
    const tp = join(dir, `${runId}.jsonl`);
    seedVerifierGoneRun(tp, runId, seedOpts);
    const events = await readSeed(tp);
    return await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps(depsOverrides) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("SET-40: owner 租约门——损坏 / 新鲜 / 判 alive / 判 unknown", async () => {
  assert.deepEqual(await proveWith({}, {
    ownerLeaseReader: () => ({ present: true, wellFormed: false }),
  }), { gone: false, refusal: "owner_lease_corrupt" });
  assert.deepEqual(await proveWith({}, {
    ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: true, heartbeatAt: NOW - 1000, pid: 100 }),
  }), { gone: false, refusal: "owner_fresh" });
  assert.deepEqual(await proveWith({}, {
    ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: NOW - 3600_000, pid: 100 }),
    identifyFn: async () => ({ verdict: "same", basis: "identity_confirmed" }),
  }), { gone: false, refusal: "owner_alive" });
  assert.deepEqual(await proveWith({}, {
    ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: false, heartbeatAt: NOW - 3600_000, pid: 100 }),
    identifyFn: async () => ({ verdict: "unknown", basis: "identity_unknown" }),
  }), { gone: false, refusal: "process_identity_unknown" });
});

test("SET-41: quiet_window——最后一条绑定事件太新", async () => {
  const dir = tempDir("wao-vg-41-");
  try {
    const runId = "run_vg41";
    const tp = join(dir, `${runId}.jsonl`);
    seedVerifierGoneRun(tp, runId);
    const events = await readSeed(tp);
    events.push(ev(runId, 200, "run.event", new Date(NOW - 60_000).toISOString(), { kind: "message" }));
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: false, refusal: "quiet_window" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-44: 进程扫描门——扫描失败 / 命中", async () => {
  assert.deepEqual(await proveWith({}, {
    runnerScanFn: async () => ({ failed: true }),
  }), { gone: false, refusal: "runner_scan_failed" });
  assert.deepEqual(await proveWith({}, {
    runnerScanFn: async () => ({ alive: true }),
  }), { gone: false, refusal: "runner_alive" });
});

test("SET-45: 有界 pending 拒绝之后同样成立", async () => {
  const dir = tempDir("wao-vg-45-");
  try {
    const runId = "run_vg45";
    const tp = join(dir, `${runId}.jsonl`);
    const ref = seedVerifierGoneRun(tp, runId);
    const decisionRef = {
      ...ref,
      verification: { status: "pending", commands: [], verifiedCommit: DELIVERED, results: [] },
      acceptance: { status: "rejected", reviewerType: "lead_agent" },
    };
    const events = await readSeed(tp);
    events.push(ev(runId, 200, "run.delivery_rejected", OLD, {
      delivery: decisionRef,
      deliveryCommit: DELIVERED,
      reviewerType: "lead_agent",
      reason: "验证不会完成，先有界拒收",
    }));
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: true, basis: "lease_missing" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-46: runner 扫描命令含三种 -like 匹配（--run-id / --resume-run-id / resume），仍排除自身祖先链", async () => {
  const calls = [];
  const fakeExec = (stdout) => (file, args, opts, cb) => {
    calls.push({ file, command: args[args.length - 1] });
    cb(null, stdout);
  };
  const runId = "run_20260101000000000abcdef";
  assert.deepEqual(await windowsScan(runId, fakeExec("wao-scan-ok:0:0")), { alive: false });
  const command = calls[0].command;
  assert.match(command, new RegExp(`\\*--run-id ${runId}\\*`), "--run-id 匹配");
  assert.match(command, new RegExp(`\\*--resume-run-id ${runId}\\*`), "--resume-run-id 匹配");
  assert.match(command, new RegExp(`\\*resume ${runId}\\*`), "前台 resume <runId> 匹配");
  assert.match(command, /\$ex=\@\(\); \$pp=\$PID;/, "从扫描进程自身开始建祖先链");
  assert.match(command, /\$pp=\$q\.ParentProcessId/, "沿父链上溯");
  assert.match(command, /\$ex -notcontains \[string\]\$_.ProcessId/, "排除祖先链上的进程");
});

test("SET-47: settle 门 3——前台 resume 续跑中的非终态运行被扫描命中 → runner_alive", async () => {
  const dir = tempDir("wao-vg-47-");
  try {
    const runId = "run_vg47";
    writeLines(join(dir, `${runId}.jsonl`), [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "running", reason: "first_event" }),
      ev(runId, 4, "run.rerun", OLD, { originalSessionId: "proc_1111", newSessionId: "proc_4321", reason: "replay", hostPid: 4321 }),
    ]);
    const r = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({
      // 前台 `wao resume <runId>` 正在续跑：默认扫描会命中（新匹配），结算必须拒。
      runnerScanFn: async () => ({ alive: true }),
    }) });
    assert.equal(r.refused, "runner_alive");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ═══════════════════════════════════════════════════════════════════════════
// 第 51 批修正轮（会审必改 1/2/3 + 建议 7 + 会审缺口）。
// ═══════════════════════════════════════════════════════════════════════════

test("SET-51: legacy completed（只有 run.completed、没有绑定 state_change→completed）→ not_pending", async () => {
  const dir = tempDir("wao-vg-51-");
  try {
    const runId = "run_vg51";
    const tp = join(dir, `${runId}.jsonl`);
    writeLines(tp, [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "run.delivery_created", OLD, { delivery: makePendingRef(runId) }),
      ev(runId, 4, "run.completed", OLD, {}),
    ]);
    const events = await readSeed(tp);
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
    assert.deepEqual(r, { gone: false, refusal: "not_pending" },
      "有界 pending 拒绝要求绑定的 completed state_change；没有它证明不成立");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-52: 扫描命令——命中只认 node 进程；notBeforeMs 给出时按 CreationDate 收窄", async () => {
  const calls = [];
  const fakeExec = (stdout) => (file, args, opts, cb) => {
    calls.push({ file, command: args[args.length - 1] });
    cb(null, stdout);
  };
  const runId = "run_20260101000000000abcdef";
  // 缺省命令逐字节钉住：$hit 的命中条件先按进程名过滤 Name -like 'node*'——
  // Git Bash 包装进程（bash/npm/cmd 链）的命令行同样带 runId，祖先排除在 MSYS
  // fork 助手处断链够不着它们，不按进程名过滤会把结算调用者自己判成活 runner。
  const expectedCommand = PS_SYSTEM_MODULES + [
    "$ErrorActionPreference='Stop';",
    "$ex=@(); $pp=$PID; $n=0;",
    "while ($pp -and ($ex -notcontains [string]$pp) -and $n -lt 64) { $ex+=[string]$pp; $n++;",
    "  $q=Get-CimInstance Win32_Process -Filter ('ProcessId='+$pp);",
    "  if (-not $q) { break }; $pp=$q.ParentProcessId };",
    "$all=@(Get-CimInstance Win32_Process | Where-Object { $ex -notcontains [string]$_.ProcessId });",
    `$hit=@($all | Where-Object { $_.Name -like 'node*' -and ($_.CommandLine -like '*--run-id ${runId}*' -or $_.CommandLine -like '*--resume-run-id ${runId}*' -or $_.CommandLine -like '*resume ${runId}*') }).Count;`,
    "$blind=@($all | Where-Object { $_.Name -like 'node*' -and -not $_.CommandLine }).Count;",
    "'wao-scan-ok:' + $hit + ':' + $blind",
  ].join(" ");
  await windowsScan(runId, fakeExec("wao-scan-ok:0:0"));
  assert.equal(calls[0].command, expectedCommand,"缺省命令逐字节（$hit 带 node 名过滤）");
  assert.match(calls[0].command, /\$hit=@\(\$all \| Where-Object \{ \$_\.Name -like 'node\*' -and \(\$/, "$hit 先过滤 node 进程名再看命令行");
  // 收窄：$cut 用 epoch ms − 5000 换算；blind 行按 CreationDate（转 UTC）过滤，
  // 读不到 CreationDate 的照旧计入；命令行原文仍不出 PowerShell，回传仍只有计数。
  const notBefore = Date.parse("2026-10-30T08:00:00.000Z");
  await windowsScan(runId, fakeExec("wao-scan-ok:0:1"), notBefore);
  const narrowed = calls[1].command;
  assert.match(narrowed, /\$cut=\[DateTimeOffset\]::FromUnixTimeMilliseconds\((\d+)\)\.UtcDateTime;/);
  assert.equal(
    Number(/\$cut=\[DateTimeOffset\]::FromUnixTimeMilliseconds\((\d+)\)/.exec(narrowed)[1]),
    notBefore - 5000,
    "换算带 5 秒时钟偏差余量",
  );
  assert.match(narrowed, /\$null -eq \$\_\.CreationDate\) -or \(\$\_\.CreationDate\.ToUniversalTime\(\) -ge \$cut/, "读不到 CreationDate 的照旧计入");
  assert.ok(!narrowed.includes("-and -not $_.CommandLine }).Count;"), "旧版 blind 行不再出现");
  assert.match(narrowed, /'wao-scan-ok:' \+ \$hit \+ ':' \+ \$blind/, "回传仍只有计数");
  assert.match(narrowed, /CommandLine -like/, "匹配仍在 PowerShell 内做");
  assert.match(narrowed, /\$hit=@\(\$all \| Where-Object \{ \$_\.Name -like 'node\*' -and \(\$/, "收窄命令同样只认 node 进程");
});

test("SET-53: 扫描的收窄锚只取那条 run.background_submitted 的时刻；前台运行、多条或读不出就不传", async () => {
  const dir = tempDir("wao-vg-53-");
  try {
    const runId = "run_vg53";
    const tp = join(dir, `${runId}.jsonl`);
    // run.started 比派发事实早一分钟：锚必须是派发事实，不是最早一条事件。
    const submittedMs = Date.parse(OLD);
    const startedIso = new Date(submittedMs - 60_000).toISOString();
    writeLines(tp, [
      ev(runId, 1, "run.started", startedIso, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
    ]);
    const seen = [];
    const scanStub = async (id, notBeforeMs) => {
      seen.push(notBeforeMs);
      return { alive: false };
    };
    await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({ runnerScanFn: scanStub }) });
    assert.equal(seen[0], submittedMs, "settle 门 3 传派发事实的时刻");
    // 证明部分用验证者形状（终态 completed + 交付显式 pending）才会走到扫描。
    const proofId = "run_vg53_proof";
    seedVerifierGoneRun(join(dir, `${proofId}.jsonl`), proofId);
    const events = await readSeed(join(dir, `${proofId}.jsonl`));
    seen.length = 0;
    await proveVerifierGone({ events, runId: proofId, runDir: dir, deps: proofDeps({ runnerScanFn: scanStub }) });
    assert.equal(seen[0], submittedMs, "证明的扫描同样传派发事实的时刻");
    // 前台运行（会审复现：前台驱动先启动、后写 run.started，比首条事件早，命令行
    // 读不到）：没有派发事实就不收窄，读不到命令行的进程照旧让扫描判失败。
    writeLines(tp, [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "running", reason: "first_message" }),
    ]);
    seen.length = 0;
    await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({ runnerScanFn: scanStub }) });
    assert.equal(seen.length, 1, "前台运行同样走到门 3");
    assert.equal(seen[0], undefined, "前台运行不传锚");
    // 结果层面：扫描桩模拟"有读不到命令行、且早于首事件创建的活驱动"——不传锚时
    // 它仍在盲区（失败），传锚才会被排除。前台运行不传锚，结算必须拒。
    const blindDriverScan = async (id, notBeforeMs) => (notBeforeMs === undefined ? { failed: true } : { alive: false });
    const refused = await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({ runnerScanFn: blindDriverScan }) });
    assert.equal(refused.refused, "runner_scan_failed", "前台运行的盲区活驱动不能被收窄排除");
    // 两条派发事实 → 不传。
    writeLines(tp, [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", OLD, { background: true }),
      ev(runId, 3, "run.background_submitted", OLD, { background: true }),
      ev(runId, 4, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
    ]);
    seen.length = 0;
    await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({ runnerScanFn: scanStub }) });
    assert.equal(seen[0], undefined, "两条派发事实不传锚");
    // 派发事实的 ts 读不出 → 不传。
    writeLines(tp, [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "run.background_submitted", "not-a-timestamp", { background: true }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "pending", reason: "background_spawned" }),
    ]);
    seen.length = 0;
    await settleRun({ runId, runDir: dir, reasonText: REASON, deps: settleDeps({ runnerScanFn: scanStub }) });
    assert.equal(seen[0], undefined, "读不出锚就不传");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-54: 前面的门拒绝后不再起扫描（证明顺序：租约→静默→扫描）", async () => {
  const scanThrows = async () => { throw new Error("scan must not run after an earlier gate refused"); };
  // 前提拒绝（两条 background_submitted）也不进探测。
  assert.deepEqual(await proveWith({ doubleBackground: true }, {
    runnerScanFn: scanThrows,
  }), { gone: false, refusal: "foreground_verifier" });
  // 租约门拒绝：扫描不起。
  assert.deepEqual(await proveWith({}, {
    ownerLeaseReader: () => ({ present: true, wellFormed: false }),
    runnerScanFn: scanThrows,
  }), { gone: false, refusal: "owner_lease_corrupt" });
  // 静默窗拒绝：扫描不起（尾追一条近时的绑定事件把窗压满）。
  assert.deepEqual(await proveWith({
    extra: [{ type: "run.event", ts: new Date(NOW - 60_000).toISOString() }],
  }, {
    runnerScanFn: scanThrows,
  }), { gone: false, refusal: "quiet_window" });
});

test("SET-56: 两条 background_submitted → foreground_verifier（恰好一条的前提）", async () => {
  assert.deepEqual(await proveWith({ doubleBackground: true }, {}), { gone: false, refusal: "foreground_verifier" });
});

// ═══════════════════════════════════════════════════════════════════════════
// TD-341（第 89 批 B）：共享证明入口 runnerGoneProof.js——前置筛选、进程内节流
// 缓存（run_status 读面）、在飞共用、proveRunnerGone 搬家透传。证明在测试里一律
// 注入桩，不跑真实进程扫描。
// ═══════════════════════════════════════════════════════════════════════════

import {
  runnerGonePrefilter,
  proveRunnerGone,
  probeRunnerGoneCached,
  createRunnerGoneProofCache,
  RUNNER_GONE_PROOF_CACHE_TTL_MS,
  RUNNER_GONE_PREFILTER_REASONS,
} from "../../src/application/runnerGoneProof.js";
import { ownerFilePath } from "../../src/application/ownerLiveness.js";

/** 前置筛通用夹具：非终态、有后台派发、事件 ts 可解析（默认远早于静默窗）。 */
function prefilterEvents(runId, { terminal = false, background = true, ts = OLD } = {}) {
  const lines = [ev(runId, 1, "run.started", ts, { backend: "claude-code" })];
  if (background) lines.push(ev(runId, 2, "run.background_submitted", ts, { background: true }));
  lines.push(ev(runId, 3, "run.state_change", ts, { from: null, to: "pending", reason: "background_spawned" }));
  if (terminal) lines.push(ev(runId, 4, "run.state_change", ts, { from: "pending", to: "failed", reason: "backend_error" }));
  return lines;
}

test("TD-341-B: 前置筛选各拒——非数组/终态/心跳新鲜/静默未满", () => {
  const dir = tempDir("wao-td341b-pre-");
  try {
    const runId = "run_td341_pre";
    assert.deepEqual(
      runnerGonePrefilter({ events: null, runId, runDir: dir, now: NOW }),
      { pass: false, reason: "no_events" },
      "events 不是数组 → no_events（调用方形状错误）",
    );
    assert.deepEqual(
      runnerGonePrefilter({ events: prefilterEvents(runId, { terminal: true }), runId, runDir: dir, now: NOW }),
      { pass: false, reason: "terminal" },
    );
    // 心跳新鲜：写真实 .owner 文件（复用 ownerLiveness 现有读法）。
    writeFileSync(ownerFilePath(dir, runId), JSON.stringify({ pid: 4321, heartbeatAt: NOW }), "utf8");
    assert.deepEqual(
      runnerGonePrefilter({ events: prefilterEvents(runId), runId, runDir: dir, now: NOW }),
      { pass: false, reason: "owner_heartbeat_fresh" },
    );
    // 删掉心跳后：静默未满（事件 ts 距 now 仅 5 分钟）。
    rmSync(ownerFilePath(dir, runId), { force: true });
    const recent = new Date(NOW - 5 * 60_000).toISOString();
    assert.deepEqual(
      runnerGonePrefilter({ events: prefilterEvents(runId, { ts: recent }), runId, runDir: dir, now: NOW }),
      { pass: false, reason: "quiet_window" },
    );
    // 心跳读器可注入（确定性；同 ownerLiveness 契约）。
    assert.deepEqual(
      runnerGonePrefilter({
        events: prefilterEvents(runId), runId, runDir: dir, now: NOW,
        deps: { heartbeatReader: () => ({ fresh: false }) },
      }),
      { pass: true, quietMs: NOW - Date.parse(OLD) },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// B92：前置筛选与门 4 同一取法（lastQuietWindowBoundMs）——被拒的重打包审计
// 不重置静默窗。
test("TD-341-B (B92): 前置筛选——被拒的重打包审计不算活动", () => {
  const dir = tempDir("wao-td341b-quiet-");
  try {
    const runId = "run_td341_quiet";
    const recent = new Date(NOW - 60_000).toISOString();
    // 最后一条是被拒审计、其前一条已满 15 分钟 → 前置筛选放行（值得发证明）。
    const events = [
      ...prefilterEvents(runId),
      ev(runId, 4, "run.delivery_repackage_rejected", recent, { rejectionReason: "lease_held" }),
    ];
    assert.deepEqual(
      runnerGonePrefilter({
        events, runId, runDir: dir, now: NOW,
        deps: { heartbeatReader: () => ({ fresh: false }) },
      }),
      { pass: true, quietMs: NOW - Date.parse(OLD) },
    );
    // 被拒审计之后又有别的绑定事件 → 照那条算。
    const eventsAfter = [
      ...prefilterEvents(runId),
      ev(runId, 4, "run.delivery_repackage_rejected", OLD, { rejectionReason: "lease_held" }),
      ev(runId, 5, "run.event", recent, { kind: "message" }),
    ];
    assert.deepEqual(
      runnerGonePrefilter({
        events: eventsAfter, runId, runDir: dir, now: NOW,
        deps: { heartbeatReader: () => ({ fresh: false }) },
      }),
      { pass: false, reason: "quiet_window" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 续修 1（Lead 审后）：前置筛选不筛"有无后台派发"——settle 门 5 允许"有会话、
// 会话进程判 gone"的前台运行结算；筛了等待器就证明不了前台运行的 runner 已不在。
test("TD-341-B: 前台运行（有 session.created、无 background_submitted）静默满 + 心跳不新鲜 → 前置筛通过，证明被调", async () => {
  const dir = tempDir("wao-td341b-fg-");
  try {
    const runId = "run_td341_fg";
    // 前台形状：无 background_submitted，有 proc 会话（门 5 的 no_session 拒不适用）。
    const events = [
      ev(runId, 1, "run.started", OLD, { backend: "claude-code" }),
      ev(runId, 2, "session.created", OLD, { backend: "process", backendSessionId: "proc_4321" }),
      ev(runId, 3, "run.state_change", OLD, { from: null, to: "pending", reason: "created" }),
      ev(runId, 4, "run.state_change", OLD, { from: "pending", to: "running", reason: "first_event" }),
    ];
    const pre = runnerGonePrefilter({ events, runId, runDir: dir, now: NOW });
    assert.deepEqual(pre, { pass: true, quietMs: NOW - Date.parse(OLD) }, "前台运行的前置筛照过（会话形状归门 5）");
    let proofCalls = 0;
    const result = await probeRunnerGoneCached({
      runId, runDir: dir, events,
      deps: { heartbeatReader: () => ({ fresh: false }) },
      proveFn: async () => { proofCalls += 1; return { gone: true }; },
      nowFn: () => NOW,
    });
    assert.equal(proofCalls, 1, "证明被调（注入桩计数）");
    assert.equal(result.gone, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-341-B: 前置筛选不通过就不调证明（注入证明桩零调用）", async () => {
  const dir = tempDir("wao-td341b-noprobe-");
  try {
    const runId = "run_td341_noprobe";
    const events = prefilterEvents(runId, { ts: new Date(NOW - 60_000).toISOString() }); // 静默未满
    let proofCalls = 0;
    const result = await probeRunnerGoneCached({
      runId, runDir: dir, events,
      deps: { heartbeatReader: () => ({ fresh: false }) },
      proveFn: async () => { proofCalls += 1; return { gone: true }; },
      nowFn: () => NOW,
    });
    assert.equal(proofCalls, 0, "前置筛不过 → 一次证明都不发起");
    assert.equal(result.gone, false);
    assert.equal(result.prefilter, "quiet_window");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-341-B: proveRunnerGone 搬家透传——干跑 eligible → gone；拒绝 → 闭集理由", async () => {
  const dir = tempDir("wao-td341b-moved-");
  try {
    const runId = "run_td341_moved";
    seedNoSession(join(dir, `${runId}.jsonl`), runId);
    const goneDeps = {
      nowFn: () => NOW,
      ownerLeaseReader: () => ({ present: false }),
      identifyFn: async () => ({ verdict: "gone", basis: "pid_exited" }),
      runnerScanFn: async () => ({ alive: false }),
    };
    assert.deepEqual(await proveRunnerGone({ runId, runDir: dir, deps: goneDeps }), { gone: true });
    const refusedDeps = { ...goneDeps, ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: true, heartbeatAt: NOW, pid: 1 }) };
    assert.deepEqual(await proveRunnerGone({ runId, runDir: dir, deps: refusedDeps }), { gone: false, refusal: "owner_fresh" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TD-341-B: 节流缓存——命中不重复证明；seq 变化或 TTL 过期即失效；在飞共用", async () => {
  const dir = tempDir("wao-td341b-cache-");
  try {
    const runId = "run_td341_cache";
    const deps = { heartbeatReader: () => ({ fresh: false }) };
    let proofCalls = 0;
    const proveFn = async () => { proofCalls += 1; return { gone: true }; };
    let clock = NOW;
    const events = prefilterEvents(runId);
    const cache = createRunnerGoneProofCache();
    const first = await probeRunnerGoneCached({ runId, runDir: dir, events, cache, deps, proveFn, nowFn: () => clock });
    assert.equal(first.gone, true);
    assert.equal(proofCalls, 1);
    // 命中：同 seq、TTL 内 → 不再证明。
    await probeRunnerGoneCached({ runId, runDir: dir, events, cache, deps, proveFn, nowFn: () => clock });
    assert.equal(proofCalls, 1, "缓存命中不重复调证明");
    // TTL 过期 → 重证。
    clock = NOW + RUNNER_GONE_PROOF_CACHE_TTL_MS + 1;
    await probeRunnerGoneCached({ runId, runDir: dir, events, cache, deps, proveFn, nowFn: () => clock });
    assert.equal(proofCalls, 2, "TTL 过期重新证明");
    // seq 变化 → 失效（转录长过：事实面可能已变）。
    const grown = [...events, ev(runId, 9, "run.event", new Date(clock - 20 * 60_000).toISOString(), { kind: "command", command: "x" })];
    // 末条绑定事件仍早于静默窗（-20min），前置筛照过、seq 不同 → 重证。
    await probeRunnerGoneCached({ runId, runDir: dir, events: grown, cache, deps, proveFn, nowFn: () => clock });
    assert.equal(proofCalls, 3, "seq 变化使缓存失效");
    // 在飞共用：清缓存后并发两调只发一次证明。
    const freshCache = createRunnerGoneProofCache();
    const slowProve = () => new Promise((resolve) => setTimeout(() => resolve({ gone: true }), 20));
    let slowCalls = 0;
    const [a, b] = await Promise.all([
      probeRunnerGoneCached({ runId, runDir: dir, events, cache: freshCache, deps, proveFn: async () => { slowCalls += 1; return slowProve(); }, nowFn: () => clock }),
      probeRunnerGoneCached({ runId, runDir: dir, events, cache: freshCache, deps, proveFn: async () => { slowCalls += 1; return slowProve(); }, nowFn: () => clock }),
    ]);
    assert.equal(slowCalls, 1, "同一 runId 的并发调用共用一次在飞的证明");
    assert.equal(a.gone, true);
    assert.equal(b.gone, true);
    // 闭集理由钉：预筛选理由成员。
    assert.deepEqual([...RUNNER_GONE_PREFILTER_REASONS], ["terminal", "no_events", "owner_heartbeat_fresh", "quiet_window"]);
    assert.equal(RUNNER_GONE_PROOF_CACHE_TTL_MS, 60_000, "缓存时长 60 秒左右（常量写清）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 续修 5（二轮会审 deepseek 复现）：在飞证明只在同一 lastSeq 时共用——第二个
// 调用带着更新的快照（seq 已变）加入时共用旧结果会把过时事实面当成当前。
test("TD-341-续修5: 并发调用、不同 seq → 各发各的证明（在飞不跨 seq 共用）", async () => {
  const dir = tempDir("wao-td341r2-seq-");
  try {
    const runId = "run_td341_seq";
    const deps = { heartbeatReader: () => ({ fresh: false }) };
    const events = prefilterEvents(runId);
    const grown = [...events, ev(runId, 9, "run.event", new Date(Date.parse(OLD)).toISOString(), { kind: "command", command: "x" })];
    const cache = createRunnerGoneProofCache();
    let proofCalls = 0;
    const proveFn = async () => {
      proofCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 15)); // 慢证明：让两个调用重叠
      return { gone: true };
    };
    const [a, b] = await Promise.all([
      probeRunnerGoneCached({ runId, runDir: dir, events, cache, deps, proveFn, nowFn: () => NOW }),
      probeRunnerGoneCached({ runId, runDir: dir, events: grown, cache, deps, proveFn, nowFn: () => NOW }),
    ]);
    assert.equal(proofCalls, 2, "seq 不同（4 vs 9）的并发调用各发各的证明");
    assert.equal(a.gone, true);
    assert.equal(b.gone, true);
    // 同 seq 的并发照旧共用（上一用例已钉；这里再钉一次最小形状）。
    const cache2 = createRunnerGoneProofCache();
    let calls2 = 0;
    const prove2 = async () => { calls2 += 1; await new Promise((resolve) => setTimeout(resolve, 15)); return { gone: false, refusal: "runner_alive" }; };
    await Promise.all([
      probeRunnerGoneCached({ runId, runDir: dir, events, cache: cache2, deps, proveFn: prove2, nowFn: () => NOW }),
      probeRunnerGoneCached({ runId, runDir: dir, events, cache: cache2, deps, proveFn: prove2, nowFn: () => NOW }),
    ]);
    assert.equal(calls2, 1, "同 seq 的并发调用共用一次在飞证明");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ═══════════════════════════════════════════════════════════════════════════
// B91（TD-345）：proveVerifierGone 覆盖重新打包的形状——绑定状态 failed、最后
// 一条绑定的 state_change 是到 failed、created 带有效的重新打包来源、created
// 显式 pending、无结果、无 reverify。验证者是调用 run_delivery_repackage 的
// 进程：不要求 background_submitted、不拒绝 rerun；扫描锚是
// created 的 ts。completed 形状的既有用例全绿（上方 SET-34…SET-56）。
// 证明在测试里一律注入桩，不跑真实进程扫描。
// ═══════════════════════════════════════════════════════════════════════════

const CREATED_TS = "2026-09-05T00:00:00.000Z"; // 重新打包落盘 created 的时刻

/**
 * 重新打包形状的转录：disallowed_scope 恢复候选（恰一条绑定的
 * run.delivery_failed{disallowed_path}）+ 到 failed 的终态 + created（显式
 * pending）+ 有效 provenance。opts 控制前提的变形。缺省【没有】
 * run.background_submitted（前提 2 对该形状豁免的正面用例）。
 */
function seedRepackagePendingRun(tp, runId, opts = {}) {
  const ref = opts.ref ?? makePendingRef(runId);
  const events = [
    ev(runId, 1, "run.started", OLD, {
      backend: "claude-code",
      delivery: { mode: "git_commit_v1", allowedPaths: ["src"], verificationCommands: ["npm test"] },
    }),
    ev(runId, 2, "run.delivery_failed", OLD, { deliveryCode: "disallowed_path", message: "changes outside allowedPaths" }),
    ev(runId, 3, "run.state_change", OLD, { from: "running", to: "failed", reason: "delivery_failed" }),
    ev(runId, 4, "run.delivery_created", CREATED_TS, { delivery: ref }),
    ev(runId, 5, "run.delivery_repackaged", CREATED_TS, {
      delivery: ref,
      approvedAllowedPaths: ["src"],
      source: "packaged",
      recoveryKind: "disallowed_scope",
    }),
  ];
  if (opts.background) events.splice(1, 0, ev(runId, 50, "run.background_submitted", OLD, { background: true }));
  if (opts.rerun) {
    events.push(ev(runId, 6, "run.rerun", OLD, {
      originalSessionId: "proc_1111", newSessionId: "proc_9999", reason: "replay", hostPid: 9999,
    }));
  }
  if (opts.dropProvenance) {
    const index = events.findIndex((e) => e.type === "run.delivery_repackaged");
    events.splice(index, 1);
  }
  writeLines(tp, events);
  return ref;
}

async function proveRepackageWith(seedOpts, depsOverrides) {
  const dir = tempDir("wao-vg-b91-");
  const runId = "run_vg_b91";
  try {
    const tp = join(dir, `${runId}.jsonl`);
    seedRepackagePendingRun(tp, runId, seedOpts);
    const events = await readSeed(tp);
    return await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps(depsOverrides) });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test("SET-57 (B91): 重新打包形状证明成立——failed + 有效 provenance + created pending、无 background_submitted，租约缺失 + 扫描无命中 + 过静默窗 → gone", async () => {
  assert.deepEqual(await proveRepackageWith({}, {}), { gone: true, basis: "lease_missing" });
  // 有 background_submitted 同样成立（前提 2 豁免——在或不在都不挡）。
  assert.deepEqual(await proveRepackageWith({ background: true }, {}), { gone: true, basis: "lease_missing" });
});

test("SET-58 (B91): 扫描收到的时间锚 = created 的 ts（不是 background_submitted）", async () => {
  const dir = tempDir("wao-vg-b91-scan-");
  const runId = "run_vg_b91_scan";
  try {
    const tp = join(dir, `${runId}.jsonl`);
    seedRepackagePendingRun(tp, runId, { background: true });
    const events = await readSeed(tp);
    const seen = [];
    const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps({
      runnerScanFn: async (id, notBeforeMs) => {
        seen.push(notBeforeMs);
        return { alive: false };
      },
    }) });
    assert.deepEqual(r, { gone: true, basis: "lease_missing" });
    assert.equal(seen[0], Date.parse(CREATED_TS), "收窄锚是绑定的 run.delivery_created 的 ts");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("SET-60 (B91): run.rerun 不挡重新打包形状（前提 3 豁免——验证者是 repackage 调用方）", async () => {
  assert.deepEqual(await proveRepackageWith({ rerun: true }, {}), { gone: true, basis: "lease_missing" });
});

test("SET-61 (B91): 重新打包形状的门照旧——新鲜租约 → owner_fresh；扫描命中 → runner_alive", async () => {
  assert.deepEqual(await proveRepackageWith({}, {
    ownerLeaseReader: () => ({ present: true, wellFormed: true, fresh: true, heartbeatAt: NOW - 1000, pid: 100 }),
  }), { gone: false, refusal: "owner_fresh" }, "持租约者在验证中 → 继续等");
  assert.deepEqual(await proveRepackageWith({}, {
    runnerScanFn: async () => ({ alive: true }),
  }), { gone: false, refusal: "runner_alive" });
  assert.deepEqual(await proveRepackageWith({}, {
    runnerScanFn: async () => ({ failed: true }),
  }), { gone: false, refusal: "runner_scan_failed" });
});

test("SET-62 (B91): not_pending——无有效 provenance / 已有结果 / 已有 reverify / legacy 未显式 pending", async () => {
  // 无有效 provenance（dropped）：failures>0 无 provenance → 交付事实 malformed。
  assert.deepEqual(await proveRepackageWith({ dropProvenance: true }, {}),
    { gone: false, refusal: "not_pending" });
  // 已有原始结果：验证已 settle，不在等待形状。
  {
    const dir = tempDir("wao-vg-b91-outcome-");
    const runId = "run_vg_b91_outcome";
    try {
      const tp = join(dir, `${runId}.jsonl`);
      const ref = seedRepackagePendingRun(tp, runId);
      const events = await readSeed(tp);
      events.push(ev(runId, 200, "run.delivery_verification_passed", OLD, {
        delivery: { ...ref, verification: { status: "passed", commands: [], verifiedCommit: DELIVERED, results: [] } },
      }));
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  // 已有 reverify 事实。
  {
    const dir = tempDir("wao-vg-b91-reverify-");
    const runId = "run_vg_b91_reverify";
    try {
      const tp = join(dir, `${runId}.jsonl`);
      const ref = seedRepackagePendingRun(tp, runId);
      const events = await readSeed(tp);
      events.push(ev(runId, 200, "run.delivery_reverification_requested", OLD, {
        delivery: ref, deliveryCommit: DELIVERED, reason: "tooling_invalid",
      }));
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  // legacy created 未显式 pending。
  {
    const dir = tempDir("wao-vg-b91-legacy-");
    const runId = "run_vg_b91_legacy";
    try {
      const tp = join(dir, `${runId}.jsonl`);
      const legacyRef = makePendingRef(runId, { verification: { commands: [], verifiedCommit: DELIVERED, results: [] } });
      seedRepackagePendingRun(tp, runId, { ref: legacyRef });
      const events = await readSeed(tp);
      const r = await proveVerifierGone({ events, runId, runDir: dir, deps: proofDeps() });
      assert.deepEqual(r, { gone: false, refusal: "not_pending" });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});
