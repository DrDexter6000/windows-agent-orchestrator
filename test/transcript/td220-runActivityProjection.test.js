import { test } from "node:test";
import assert from "node:assert/strict";
import { projectRunActivity, ENVELOPE_ACTIVITY_LABELS } from "../../src/application/runActivityProjection.js";
import { withInferredCommandExitCode } from "../../src/scorecard.js";

const runId = "run_td220";
const ts = "2026-10-07T00:00:00Z";
function project(items, opts = {}) {
  const events = items.map((e, i) => ({ runId, ts, seq: i + 1, type: "run.event", ...e }));
  return projectRunActivity({ events, backend: "claude-code", state: "running" }, {
    runId, pageSize: 50, env: {}, ...opts,
  });
}

test("TD-220: wire wins; inferred success/failure; unresolved commands omit source (command text per 0069)", () => {
  const r = project([
    { kind: "command", exitCode: 0, toolCallId: "wire", command: "SECRET" },
    { kind: "command", exitCode: 7 },
    { kind: "command", toolCallId: "ok", exitCode: undefined },
    { kind: "command", toolCallId: "failed" },
    { kind: "command", toolCallId: "missing" },
    { kind: "tool_result", tool: "wire", isError: true },
    { kind: "tool_result", tool: "ok", isError: false },
    { kind: "tool_result", tool: "failed", isError: true },
  ], { categories: ["command"] });
  assert.deepEqual(r.entries.map((e) => [e.exitStatus, e.exitStatusSource]), [
    ["ok", "wire"], ["failed", "wire"], ["ok", "inferred"], ["failed", "inferred"], ["unknown", undefined],
  ]);
  for (const e of r.entries) {
    assert.deepEqual(Object.keys(e).sort(), ["category", "exitStatus", ...(e.exitStatusSource ? ["exitStatusSource"] : []), "seq", "text", "truncated", "ts"]);
  }
  // 决定 0069：命令原文随条目给出；事件里没有 command 字段时为空串。
  assert.deepEqual(r.entries.map((e) => e.text), ["SECRET", "", "", "", ""]);
  assert.equal(r.counts.tool_result, 0, "pre-scan includes results outside the category filter");
});

test("TD-220: inference matches scorecard first-result semantics and requires a boolean result", () => {
  for (const results of [[{ isError: "false" }], [{ isError: false }, { isError: true }],
    [{ isError: true }, { isError: false }], [{}, { isError: false }]]) {
    const command = { kind: "command", toolCallId: "id" };
    const toolResults = results.map((r) => ({ kind: "tool_result", tool: "id", ...r }));
    const inferred = withInferredCommandExitCode(command, toolResults);
    const entry = project([command, ...toolResults], { categories: ["command"] }).entries[0];
    assert.equal(entry.exitStatus, inferred.exitCode === 0 ? "ok" : inferred.exitCode === 1 ? "failed" : "unknown");
    assert.equal(Object.hasOwn(entry, "exitStatusSource"), inferred.exitCode !== undefined);
  }
  assert.equal(project([{ kind: "command" }]).entries[0].exitStatus, "unknown");
});

test("TD-220: cursor replay ignores appended results outside the frozen window; fresh window can infer", () => {
  const items = [{ kind: "thinking" }, { kind: "command", toolCallId: "later" }];
  const first = project(items, { pageSize: 1 });
  const grown = [...items, { kind: "tool_result", tool: "later", isError: false }];
  const replay = project(grown, { pageSize: 1, cursor: first.nextCursor });
  assert.equal(replay.entries[0].exitStatus, "unknown");
  assert.equal(Object.hasOwn(replay.entries[0], "exitStatusSource"), false);
  const fresh = project(grown, { categories: ["command"], afterSeq: 1 });
  assert.equal(fresh.entries[0].exitStatusSource, "inferred");
});

test("TD-220 验收修: inference gated to proven backends — kimi-web tool_done never becomes exit 0", () => {
  // sol 会审 Q2 实测：kimi run …itm1mx 三条命令曾被全数 inferred。kimiWeb.js 声明
  // 无已证退出码通道（tool done ≠ exit 0）——推断必须只对 ADR-0032 §8 证明过的
  // backend（claude-code）生效；闭集外 exitStatus 如实 unknown（wire 退出码仍直读）。
  const items = [
    { kind: "command", toolCallId: "k1", exitCode: undefined },
    { kind: "tool_result", tool: "k1", isError: false },
    { kind: "command", exitCode: 3 },
  ];
  for (const backend of ["kimi-web", "codex", "zcode", "", undefined]) {
    const r = projectRunActivity(
      { events: items.map((e, i) => ({ runId, ts, seq: i + 1, type: "run.event", ...e })), backend, state: "running" },
      { runId, pageSize: 50, env: {} },
    );
    const commands = r.entries.filter((e) => e.category === "command");
    assert.deepEqual(
      commands.map((e) => [e.exitStatus, e.exitStatusSource]),
      [["unknown", undefined], ["failed", "wire"]],
      `backend=${backend}: 未证通道不得推断（unknown/无 source），wire 退出码照直读`,
    );
  }
  // 闭集内（claude-code）同形状照常推断——防门控误伤。
  const trusted = project(items, { categories: ["command"] });
  assert.deepEqual(
    trusted.entries.map((e) => [e.exitStatus, e.exitStatusSource]),
    [["ok", "inferred"], ["failed", "wire"]],
  );
});

test("TD-220: thinking preview redacted/bounded (legacy without text stays count-only); envelope labels fixed; collect audits skipped; unknown remains opaque", () => {
  const types = ["run.error", "prompt.sent", "run.wait_policy", "run.metrics", "scorecard.checked", "run.stop_verified",
    "run.cleanup_done", "run.session_reuse", "run.provider_session_bound",
    // 0056（TD-250）：终态上游会话卫生事件族（additive）。
    "run.upstream_session_deleted", "run.upstream_session_already_gone",
    "run.upstream_session_delete_skipped", "run.upstream_session_delete_failed",
    // 0057（TD-251）：worktree 释放事件族（additive）。
    "run.worktree_released", "run.worktree_already_gone",
    "run.worktree_release_skipped", "run.worktree_release_failed",
    // 0062（TD-260 丙′）：零独有分支回收事件族（additive，树释放成功之后追加）。
    "run.worktree_branch_recycled", "run.worktree_branch_kept",
    // 第 141b 批：隔离违规事实（只出固定标签；路径等细节由 run_diagnose 给）。
    "run.isolation_violation"];
  const labels = ["error", "prompt", "wait_policy", "metrics", "scorecard", "stop_verified",
    "cleanup_done", "session_reuse", "provider_session_bound",
    "upstream_session_deleted", "upstream_session_already_gone",
    "upstream_session_delete_skipped", "upstream_session_delete_failed",
    "worktree_released", "worktree_already_gone",
    "worktree_release_skipped", "worktree_release_failed",
    "worktree_branch_recycled", "worktree_branch_kept",
    "isolation_violation"];
  assert.deepEqual([...ENVELOPE_ACTIVITY_LABELS], labels);
  const shapeSecret = `sk-${"s".repeat(24)}`;
  const payload = { text: shapeSecret, payload: "SECRET", prompt: "SECRET", parts: [{ text: "SECRET" }], kind: "SECRET" };
  const r = project([
    { ...payload, kind: "thinking" }, // 第 311 批：带正文 thinking → 脱敏后的有界预览
    { kind: "thinking" }, // 旧转录无正文 → 保持 count-only 形状
    ...types.map((type) => ({ type, ...payload })),
    { type: "messages.collected", ...payload },
    { type: "unrecognized", ...payload },
    { kind: "future_worker_kind", payload: "SECRET" },
    { type: "toString", ...payload },
  ], {});
  assert.deepEqual(r.entries[0], { category: "thinking", ts, seq: 1, text: "[REDACTED]", truncated: false });
  assert.deepEqual(r.entries[1], { category: "thinking", ts, seq: 2 });
  assert.deepEqual(r.entries.slice(2, types.length + 2).map((e) => e.kind), labels);
  for (const e of r.entries.slice(2, types.length + 2)) assert.deepEqual(Object.keys(e).sort(), ["category", "kind", "seq", "ts"]);
  assert.equal(r.counts.thinking, 2);
  assert.equal(r.counts.envelope, types.length);
  assert.equal(r.counts.other, 3);
  assert.equal(r.total, 2 + types.length + 3);
  assert.equal(JSON.stringify(r).includes("SECRET"), false);
  assert.equal(JSON.stringify(r).includes(shapeSecret), false, "shape secret never crosses the thinking preview");
  for (const e of r.entries.slice(types.length + 2)) assert.equal(e.label, "[unknown_event]");
});

test("第 312 批: model_request 不进 run_activity 时间线（不计 counts/total/entries，不占一条 other）", () => {
  const base = [{ kind: "message", role: "assistant", parts: [{ type: "text", text: "hi" }] }];
  const before = project(base);
  const after = project([...base, { kind: "model_request", basis: "decode", outputTokens: 10, generationMs: 5, firstTokenMs: 2 }]);
  assert.deepEqual(after.entries, before.entries);
  assert.deepEqual(after.counts, before.counts);
  assert.equal(after.total, before.total);
  assert.equal(after.entries.some((e) => e.category === "other"), false);
});
