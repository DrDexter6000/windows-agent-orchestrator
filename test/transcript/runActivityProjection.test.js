// test/runActivityProjection.test.js
//
// M12-8 Package A — runActivityProjection RED→GREEN causal tests.
//
// Pure trust-boundary projector for the shared read-only activity timeline.
// No fs, no git, no MCP SDK: every case feeds an in-memory event snapshot.
// These tests are written BEFORE the implementation (strict RED→GREEN) and
// encode the 15-item Package A matrix at the projection layer (items 1-11, 15;
// workspace binding (#12), real MCP schema (#13), and zero-append over a real
// file (#14) are covered by the service / MCP / smoke tests).

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  projectRunActivity,
  ACTIVITY_CATEGORIES,
  encodeActivityCursor,
  decodeActivityCursor,
  LEAD_TEXT_EXCERPT_CAP,
  ACTIVITY_THINKING_TEXT_CAP,
  LEAD_PAGE_DEFAULT,
  LEAD_PAGE_HARD_CAP,
  OTHER_EVENT_LABEL,
  computeEventSnapshotDigestForTest,
  // M12-19: typed cursor-rejection signal + bounded recovery SSOT.
  CursorRejectedError,
  buildCursorRecovery,
  ACTIVITY_CURSOR_RECOVERY_STATUSES,
  ACTIVITY_CURSOR_RECOVERY_CHOICES,
} from "../../src/application/runActivityProjection.js";

// ===== Helpers =====

const RUN_ID = "run_act_proj";

let SEQ = 0;
function resetSeq() { SEQ = 0; }
function ev(overrides = {}) {
  SEQ += 1;
  return {
    ts: "2026-08-02T00:00:00.000Z",
    seq: SEQ,
    runId: RUN_ID,
    agentId: "coder_low",
    type: "run.event",
    ...overrides,
  };
}

function msgEvent(role, text, overrides = {}) {
  return ev({ kind: "message", role, parts: [{ type: "text", text }], ...overrides });
}
function cmdEvent(exitCode, overrides = {}) {
  return ev({ kind: "command", command: "rm -rf /super/secret/path", ...(exitCode === undefined ? {} : { exitCode }), ...overrides });
}
function toolUseEvent(tool, input, overrides = {}) {
  return ev({ kind: "tool_use", tool, input, ...overrides });
}
function toolResultEvent(isError, output, overrides = {}) {
  return ev({ kind: "tool_result", tool: "Bash", output, isError, ...overrides });
}
function fileWrittenEvent(path, overrides = {}) {
  return ev({ kind: "file_written", path, ...overrides });
}
function stateEvent(to, overrides = {}) {
  return ev({ type: "run.state_change", from: "running", to, reason: "done", ...overrides });
}
function lifecycleEvent(type, overrides = {}) {
  return ev({ type, ...overrides });
}
function runtimeStatusEvent(status, overrides = {}) {
  return ev({ kind: "runtime_activity", status, ...overrides });
}

function snap(events, opts = {}) {
  return {
    events,
    agentId: opts.agentId ?? "coder_low",
    backend: opts.backend ?? "process",
    state: opts.state ?? "running",
    terminal: opts.terminal ?? false,
  };
}

function project(events, opts = {}) {
  return projectRunActivity(snap(events), {
    runId: RUN_ID,
    ...opts,
  });
}

// base64url encode of a raw UTF-8 string (for forging non-canonical cursors).
function b64urlRaw(str) {
  return Buffer.from(str, "utf8").toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// =====================================================================
// #1 normal ordered activity page + terminal facts
// =====================================================================
test("#1 normal ordered activity page preserves seq order and surfaces terminal facts", () => {
  resetSeq();
  const events = [
    msgEvent("assistant", "hello one"),
    cmdEvent(0),
    toolUseEvent("Read", { command: "rm -rf /" }),
    toolResultEvent(false, "raw output"),
    fileWrittenEvent("src/a.js"),
    runtimeStatusEvent("provider_retry", { error: "SECRET_RAW_PROVIDER_ERROR" }),
    stateEvent("completed"),
  ];
  const r = project(events);
  assert.equal(r.runId, RUN_ID);
  assert.equal(r.state, "running");
  assert.equal(r.terminal, false);
  // entries ordered by seq ascending.
  const seqs = r.entries.map((e) => e.seq);
  assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "entries seq-ordered");
  // categories present in order.
  assert.deepEqual(r.entries.map((e) => e.category), [
    "message", "command", "tool_use", "tool_result", "file_written", "runtime_status", "state",
  ]);
  assert.deepEqual(r.entries[5], {
    category: "runtime_status",
    ts: "2026-08-02T00:00:00.000Z",
    seq: 6,
    status: "provider_retry",
  });
  assert.ok(!JSON.stringify(r.entries[5]).includes("SECRET_RAW_PROVIDER_ERROR"));
  // the state entry carries the terminal fact.
  const st = r.entries.at(-1);
  assert.equal(st.to, "completed");
  assert.equal(st.terminal, true);
  // counts cover the frozen filtered snapshot, not just the page.
  assert.deepEqual(r.counts, {
    message: 1, command: 1, tool_use: 1, tool_result: 1, file_written: 1,
    runtime_status: 1, state: 1, correction: 0, thinking: 0, envelope: 0, other: 0,
  });
  assert.equal(r.total, 7);
  // assistant text excerpt surfaced.
  assert.equal(r.entries[0].role, "assistant");
  assert.equal(r.entries[0].text, "hello one");
});

// =====================================================================
// #2 empty transcript activity
// =====================================================================
test("#2 empty snapshot yields empty entries and zero counts, no cursor", () => {
  resetSeq();
  const r = project([]);
  assert.deepEqual(r.entries, []);
  assert.equal(r.total, 0);
  assert.equal(r.truncated, false);
  assert.equal(r.nextCursor, null);
  assert.deepEqual(r.counts, {
    message: 0, command: 0, tool_use: 0, tool_result: 0, file_written: 0,
    runtime_status: 0, state: 0, correction: 0, thinking: 0, envelope: 0, other: 0,
  });
});

// =====================================================================
// #3 pagination reconstructs exact ordered safe entries
// =====================================================================
test("#3 paginating the whole chain reconstructs every safe entry in order", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 25; i += 1) events.push(msgEvent("assistant", `m${i}`));
  events.push(stateEvent("completed"));
  let cursor = null;
  const collected = [];
  let guard = 0;
  while (true) {
    const page = project(events, { cursor, pageSize: 10 });
    collected.push(...page.entries);
    cursor = page.nextCursor;
    if (!cursor) break;
    guard += 1;
    if (guard > 10) throw new Error("runaway pagination");
  }
  // exact reconstruction: 25 assistant texts + 1 state.
  assert.equal(collected.length, 26);
  for (let i = 0; i < 25; i += 1) assert.equal(collected[i].text, `m${i}`, `msg ${i} in order`);
  assert.equal(collected[25].category, "state");
  assert.equal(collected[25].to, "completed");
});

// =====================================================================
// #4 append-after-page-1 keeps frozen reconstruction/counts stable
// =====================================================================
test("#4 append-only growth after page 1 keeps frozen counts + reconstruction stable", () => {
  resetSeq();
  const base = [];
  for (let i = 0; i < 15; i += 1) base.push(msgEvent("assistant", `m${i}`));
  // page 1 over the original 15-message snapshot.
  const page1 = project(base, { pageSize: 5 });
  assert.ok(page1.nextCursor, "page 1 has a cursor");
  const frozenTotal = page1.total;
  assert.equal(frozenTotal, 15);

  // simulate append-only growth: add 10 more assistant messages after page 1.
  const grown = [...base];
  for (let i = 15; i < 25; i += 1) grown.push(msgEvent("assistant", `m${i}`));
  const page2 = project(grown, { cursor: page1.nextCursor, pageSize: 5 });
  // counts/total describe the FROZEN page-1 snapshot, not the grown file.
  assert.equal(page2.total, frozenTotal, "total frozen at page-1 prefix");
  assert.deepEqual(page2.counts.message, 15, "message count frozen at page-1 prefix");
  // reconstruction continues the frozen prefix exactly (m5..m9), never grown m15+.
  assert.deepEqual(page2.entries.map((e) => e.text), ["m5", "m6", "m7", "m8", "m9"]);
});

// =====================================================================
// #5 historical mutation/shrink rejects cursor
// =====================================================================
test("#5a mutating history after page 1 rejects the cursor (fail closed)", () => {
  resetSeq();
  const base = [];
  for (let i = 0; i < 15; i += 1) base.push(msgEvent("assistant", `m${i}`));
  const page1 = project(base, { pageSize: 5 });
  // mutate an event in the frozen prefix.
  const mutated = base.map((e, i) => (i === 2 ? { ...e, parts: [{ type: "text", text: "TAMPERED" }] } : e));
  assert.throws(() => project(mutated, { cursor: page1.nextCursor, pageSize: 5 }), /snapshot/);
});

test("#5b shrinking history after page 1 rejects the cursor (fail closed)", () => {
  resetSeq();
  const base = [];
  for (let i = 0; i < 15; i += 1) base.push(msgEvent("assistant", `m${i}`));
  const page1 = project(base, { pageSize: 5 });
  const shrunk = base.slice(0, 8); // fewer than the frozen prefix length
  assert.throws(() => project(shrunk, { cursor: page1.nextCursor, pageSize: 5 }), /shrink|shrunk|snapshot/);
});

// =====================================================================
// #6 cross-run and cross-filter cursor reject
// =====================================================================
test("#6a cross-run cursor rejects (runId digest mismatch)", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 15; i += 1) events.push(msgEvent("assistant", `m${i}`));
  const page1 = project(events, { pageSize: 5 });
  assert.throws(
    () => projectRunActivity(snap(events), { runId: "run_OTHER", cursor: page1.nextCursor, pageSize: 5 }),
    /runId/,
  );
});

test("#6b cross-filter cursor rejects (view digest mismatch)", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 15; i += 1) events.push(msgEvent("assistant", `m${i}`));
  for (let i = 0; i < 5; i += 1) events.push(cmdEvent(0));
  // page 1 filtered to messages only.
  const page1 = project(events, { categories: ["message"], pageSize: 5 });
  assert.ok(page1.nextCursor);
  // continuation with a DIFFERENT filter set must fail closed.
  assert.throws(
    () => project(events, { categories: ["command"], cursor: page1.nextCursor, pageSize: 5 }),
    /filter|view/,
  );
});

// =====================================================================
// #7 malformed / noncanonical / oversized cursor reject
// =====================================================================
test("#7 malformed cursors reject (charset, structure, extra keys, wrong types)", () => {
  resetSeq();
  const events = [msgEvent("assistant", "x")];
  const bad = [
    "not-base64url!!!", // bad charset
    b64urlRaw("not json{"), // non-JSON
    b64urlRaw(JSON.stringify({ v: 1, r: "x".repeat(22), s: "y".repeat(22), n: 1, f: "z".repeat(22), p: 0, extra: "boom" })), // extra key
    b64urlRaw(JSON.stringify({ v: 99, r: "x".repeat(22), s: "y".repeat(22), n: 1, f: "z".repeat(22), p: 0 })), // bad version
    b64urlRaw(JSON.stringify({ v: 1, r: "x".repeat(22), s: "y".repeat(22), n: -1, f: "z".repeat(22), p: 0 })), // bad n
    b64urlRaw(JSON.stringify({ v: 1, r: "x".repeat(22), s: "y".repeat(22), n: 1, f: "z".repeat(22), p: -3 })), // bad p
  ];
  for (const c of bad) {
    assert.throws(() => project(events, { cursor: c }), /cursor/i, `rejects ${c.slice(0, 16)}`);
  }
});

test("#7b noncanonical cursor rejects (re-encoded with different key order / whitespace)", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 15; i += 1) events.push(msgEvent("assistant", `m${i}`));
  const page1 = project(events, { pageSize: 5 });
  // decode the valid token, then forge a semantically-equal but NON-canonical token
  // (keys reordered + whitespace). decode must reject it as noncanonical.
  const payload = decodeActivityCursor(page1.nextCursor);
  const nonCanonical = b64urlRaw(JSON.stringify({ p: payload.p, f: payload.f, n: payload.n, s: payload.s, r: payload.r, v: payload.v }));
  assert.throws(() => project(events, { cursor: nonCanonical }), /noncanonical|canonical|cursor/i);
});

test("#7c oversized cursor rejects", () => {
  resetSeq();
  const events = [msgEvent("assistant", "x")];
  // a token longer than the hard cap (256).
  const oversized = "A".repeat(300);
  assert.throws(() => project(events, { cursor: oversized }), /cursor|length|long/i);
});

test("#7d out-of-range cursor position rejects", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 5; i += 1) events.push(msgEvent("assistant", `m${i}`));
  const page1 = project(events, { pageSize: 3 });
  const dec = decodeActivityCursor(page1.nextCursor);
  // the cursor's snapshot digest must match the raw-event test export (binding proof).
  assert.equal(dec.s, computeEventSnapshotDigestForTest(events), "snapshot digest bound to raw events");
  // forge a continuation cursor whose position p exceeds the filtered total.
  const outOfRange = encodeActivityCursor({ ...dec, p: 999 });
  assert.throws(() => project(events, { cursor: outOfRange }), /range|position|cursor/i);
});

// =====================================================================
// #8 secret spanning projection boundary is redacted before truncation/pagination
// =====================================================================
test("#8 a secret near the excerpt boundary is redacted before truncation (no raw leak)", () => {
  resetSeq();
  const SECRET = "test-secret-boundary-m128"; // >=8 chars, in env below
  // place the secret so its redaction marker fully fits inside the excerpt,
  // proving redaction runs BEFORE truncation (the marker survives, not the secret).
  const text = "a".repeat(LEAD_TEXT_EXCERPT_CAP - 100) + SECRET + "b".repeat(200);
  const events = [msgEvent("assistant", text)];
  const r = project(events, { env: { LEAK_TOKEN: SECRET } });
  const entry = r.entries[0];
  assert.equal(entry.role, "assistant");
  assert.ok(!entry.text.includes(SECRET), "raw secret must not appear in the excerpt");
  assert.ok(entry.text.includes("[REDACTED"), "secret was redacted before truncation");
  // excerpt still bounded to the lead cap.
  assert.ok(entry.text.length <= LEAD_TEXT_EXCERPT_CAP, "excerpt bounded to lead cap");
  assert.equal(entry.truncated, true);
});

test("#8b a secret in a message that only appears on page 2 is still redacted", () => {
  resetSeq();
  const SECRET = "test-secret-page2-m128b";
  const events = [];
  // page 1 fills with safe messages.
  for (let i = 0; i < LEAD_PAGE_DEFAULT; i += 1) events.push(msgEvent("assistant", `safe-${i}`));
  // page 2 carries the secret.
  events.push(msgEvent("assistant", `prefix ${SECRET} suffix`));
  const page1 = project(events, { env: { LEAK_TOKEN: SECRET } });
  const page2 = project(events, { cursor: page1.nextCursor, env: { LEAK_TOKEN: SECRET } });
  const all = [...page1.entries, ...page2.entries].map((e) => e.text || "").join("\n");
  assert.ok(!all.includes(SECRET), "secret redacted across the page boundary");
  assert.ok(all.includes("[REDACTED"), "redaction marker present");
});

test("#8c 第 311 批: assistant 正文里的 sk- 形状串在 run_activity 投影里看不到原值", () => {
  resetSeq();
  const token = `sk-${"p".repeat(24)}`;
  const events = [msgEvent("assistant", `the key is ${token} and more`)];
  const r = project(events);
  const entry = r.entries[0];
  assert.equal(entry.category, "message");
  assert.ok(!entry.text.includes(token), "raw sk- shape string must not cross the projection");
  assert.ok(!JSON.stringify(r).includes(token));
  assert.ok(entry.text.includes("[REDACTED]"), "shape redaction applied to message body");
});

test("#8d 第 311 批: thinking 预览 ≤500 字符、头截断、形状/精确值先于截断、事件 truncated 传播", () => {
  resetSeq();
  const token = `sk-${"q".repeat(24)}`;
  // token 起点 489（前面有空格词边界），横跨 500 字符投影截断点；脱敏后标记完整落在帽内。
  const raw = `${"z".repeat(488)} ${token} ${"w".repeat(1000)}`;
  const events = [
    ev({ kind: "thinking", text: raw }),
    ev({ kind: "thinking", text: "short thought" }),
    ev({ kind: "thinking", text: "already capped", truncated: true }),
  ];
  const r = project(events);
  const [long, short, capped] = r.entries;
  assert.equal(long.category, "thinking");
  assert.equal(long.text.length, ACTIVITY_THINKING_TEXT_CAP);
  assert.equal(long.truncated, true);
  assert.ok(!long.text.includes(token));
  assert.ok(!long.text.includes("sk-qqq"), "no chopped secret prefix");
  assert.ok(long.text.includes("[REDACTED]"), "shape redaction ran before the 500-char cap");
  assert.equal(short.text, "short thought");
  assert.equal(short.truncated, false);
  assert.equal(capped.text, "already capped");
  assert.equal(capped.truncated, true, "event.truncated propagates even when preview fits");
  // 精确值脱敏 + 形状脱敏都在截断之前。
  const SECRET = `proj-exact-secret-${"e".repeat(60)}`;
  resetSeq();
  const exactEvents = [ev({ kind: "thinking", text: `${"m".repeat(495)}${SECRET}${"n".repeat(600)}` })];
  const exact = project(exactEvents, { env: { LEAK_TOKEN: SECRET } }).entries[0];
  assert.equal(exact.truncated, true);
  assert.ok(!exact.text.includes(SECRET));
  assert.ok(!exact.text.includes("proj-exact-secret-"));
});

// =====================================================================
// #9 C0/C1/DEL neutralized while LF/TAB policy remains explicit
// =====================================================================
test("#9 control chars neutralized; LF and TAB preserved", () => {
  resetSeq();
  // BEL, backspace, DEL, C1 (0x85) must become U+FFFD; \n and \t preserved.
  const text = "line1\tcol\nline2\u0007back\u0008space\u007F\u0085done";
  const events = [msgEvent("assistant", text)];
  const r = project(events);
  const t = r.entries[0].text;
  assert.ok(t.includes("\n"), "LF preserved");
  assert.ok(t.includes("\t"), "TAB preserved");
  assert.ok(!t.includes("\u0007"), "BEL neutralized");
  assert.ok(!t.includes("\u0008"), "backspace neutralized");
  assert.ok(!t.includes("\u007F"), "DEL neutralized");
  assert.ok(!t.includes("\u0085"), "C1 neutralized");
  assert.ok(t.includes("\uFFFD"), "replacement char used");
});

// =====================================================================
// #10 command/tool/file/error raw payloads + absolute paths do not cross
// =====================================================================
test("#10 full tool payloads and absolute file paths never cross the lead schema; command text (0069), input summary and output tail (0070) cross redacted and bounded", () => {
  resetSeq();
  const SECRET = "test-secret-payload-m128c";
  const events = [
    cmdEvent(0), // command text crosses (决定 0069); the secret in argv must NOT
    toolUseEvent("Bash", { command: "echo " + SECRET }), // the summary crosses (决定 0070); the secret must NOT
    toolResultEvent(true, "stderr " + SECRET), // the tail crosses (决定 0070); the secret must NOT
    fileWrittenEvent("C:\\Users\\leak\\secret.txt"), // absolute path must NOT cross
    fileWrittenEvent("/etc/passwd"), // posix absolute must NOT cross
    fileWrittenEvent("src/../etc/escape.txt"), // traversal must NOT cross
    lifecycleEvent("run.error", { error: "raw error " + SECRET }), // raw error must NOT cross -> envelope label only (TD-354)
  ];
  void SECRET;
  const r = project(events, { env: { LEAK_TOKEN: SECRET } });
  const json = JSON.stringify(r.entries);
  // none of the raw payloads may appear.
  assert.ok(!json.includes(SECRET), "no secret anywhere");
  assert.ok(!json.includes("C:\\"), "no absolute windows path");
  assert.ok(!json.includes("/etc/passwd"), "no absolute posix path");
  assert.ok(!json.includes(".."), "no traversal path in this fixture's path fields (a command may legitimately contain '..')");
  assert.ok(!json.includes("raw error"), "no raw error text");
  // 决定 0069：command 条目带命令原文——脱敏、有界；其余仍是闭集 exitStatus。
  const cmd = r.entries.find((e) => e.category === "command");
  assert.deepEqual(Object.keys(cmd).sort(), ["category", "exitStatus", "exitStatusSource", "seq", "text", "truncated", "ts"]);
  assert.ok(["ok", "failed", "unknown"].includes(cmd.exitStatus));
  assert.ok(cmd.text.includes("rm -rf"), "command text is what the Lead reads to tell a test run from a sleep");
  assert.equal(cmd.truncated, false);
  // tool_use carries a bounded tool name and, since 0070, one redacted input field — never the input object.
  const tu = r.entries.find((e) => e.category === "tool_use");
  assert.equal(tu.tool, "Bash");
  assert.ok(!("input" in tu), "no tool input field");
  assert.ok(tu.detail.startsWith("echo [REDACTED"), tu.detail);
  // tool_result carries isError and, since 0070, the redacted tail of its output (no opaque callId as tool name).
  const tr = r.entries.find((e) => e.category === "tool_result");
  assert.deepEqual(Object.keys(tr).sort(), ["category", "isError", "seq", "tail", "truncated", "ts"]);
  assert.ok(tr.tail.startsWith("stderr [REDACTED"), tr.tail);
  // file_written paths are withheld markers (never the absolute/traversal raw).
  // Tightened: the ONLY emitted alternative for an unsafe path is the exact
  // "[path_withheld]" marker — the "[REDACTED]" alternative was dead code
  // (safeFilePath never returns it) and must not be re-introduced.
  const fw = r.entries.filter((e) => e.category === "file_written").map((e) => e.path);
  assert.ok(fw.every((p) => p === "[path_withheld]"), "unsafe paths ALWAYS withheld with the exact marker");
  // run.error projects as a closed-set envelope label (TD-354); the raw error never crosses.
  const err = r.entries.find((e) => e.category === "envelope");
  assert.equal(err.kind, "error", "run.error → fixed envelope label error");
  assert.ok(!JSON.stringify(err).includes("raw error"), "no raw error payload echoed");
});

// TD-354（第 124 批）：活动页把 run.error 显示为未知事件——投影漏了信封分类。
// 失败事实本身是控制面信封级事实，按现有闭集归 envelope；固定标签 error，
// 错误原文（含上游报文、turn id）绝不进活动页。
test("TD-354: run.error → 闭集 envelope 事实（kind=error），不再是 [unknown_event]，错误原文不进活动页", () => {
  resetSeq();
  const RAW = "kimi turn failed (turn t_1b5c97b03f0c, error: provider.api_error: The server had an error while processing your request)";
  const r = project([lifecycleEvent("run.error", { phase: "wait", error: RAW })]);
  assert.equal(r.entries.length, 1);
  assert.deepEqual(r.entries[0], {
    category: "envelope", ts: "2026-08-02T00:00:00.000Z", seq: 1, kind: "error",
  }, "信封条目恰四键，无错误载荷");
  assert.equal(r.counts.envelope, 1);
  assert.equal(r.counts.other, 0, "不再落 other/[unknown_event]");
  const dumped = JSON.stringify(r.entries);
  assert.ok(!dumped.includes("provider.api_error") && !dumped.includes("The server had an error"), "错误原文不进活动页");
  assert.ok(!dumped.includes("t_1b5c97b03f0c"), "turn id 不进活动页");
});

test("#10b exitStatus maps ok/failed/unknown without leaking the raw exit code", () => {
  resetSeq();
  const r = project([
    cmdEvent(0), // ok
    cmdEvent(9009), // failed (real windows code) -> label only, not the number
    ev({ kind: "command", command: "x" }), // unknown (no exitCode)
  ]);
  const statuses = r.entries.map((e) => e.exitStatus);
  assert.deepEqual(statuses, ["ok", "failed", "unknown"]);
  assert.ok(!JSON.stringify(r.entries).includes("9009"), "raw exit code not surfaced");
});

// =====================================================================
// #11 unknown/legacy event shapes become bounded `other` or fail closed, never echo
// =====================================================================
test("#11 unknown run.event kinds + unknown top-level types become bounded other with the FIXED sentinel label, never echo kind/type/payload", () => {
  resetSeq();
  const events = [
    ev({ kind: "weird_future_kind", deep: { secret: "leak" }, blob: "x".repeat(2000) }),
    ev({ type: "future.durable_event", payload: { hidden: "leak" }, whatever: 42 }),
    // null / primitive lines (corrupt) must not crash or echo.
    null,
    42,
    "raw-string-line",
  ];
  const r = project(events);
  const others = r.entries.filter((e) => e.category === "other");
  assert.equal(others.length, 2, "two object-shaped unknown events -> other; non-objects skipped");
  const json = JSON.stringify(r.entries);
  assert.ok(!json.includes("leak"), "unknown payload never echoed");
  assert.ok(!json.includes("hidden"), "unknown payload never echoed");
  // Tightened: the label is the fixed sentinel — arbitrary kind/type text is
  // NEVER echoed (an attacker-controlled kind must not cross as a label).
  for (const o of others) {
    assert.deepEqual(Object.keys(o).sort(), ["category", "label", "seq", "ts"]);
    assert.equal(o.label, OTHER_EVENT_LABEL, "unknown label is the fixed sentinel");
    assert.ok(o.label.length <= 64, "label bounded");
  }
  assert.ok(!json.includes("weird_future_kind"), "raw kind never echoed as a label");
  assert.ok(!json.includes("future.durable_event"), "raw type never echoed as a label");
});

// =====================================================================
// #11c M12-16: correction lifecycle surfaces as a closed-set `correction`
// category with a meaningful status per type. The prompt/body/reason payload is
// NEVER emitted; only the type-derived status + a bounded correctionId cross.
// =====================================================================
test("#11c M12-16: correction lifecycle → closed-set correction category, meaningful status, NEVER prompt/body/reason", () => {
  resetSeq();
  const SECRET = "test-secret-correction-body";
  const events = [
    lifecycleEvent("run.correction_requested", { correctionId: "fix-1", prompt: SECRET }),
    lifecycleEvent("run.correction_claimed", { correctionId: "fix-1" }),
    lifecycleEvent("run.correction_delivered", { correctionId: "fix-1" }),
    lifecycleEvent("run.correction_delivery_failed", { correctionId: "fix-2", reason: "stdin_closed" }),
    lifecycleEvent("run.correction_rejected", { correctionId: "fix-3", reason: "terminal_race" }),
  ];
  const r = project(events);
  // Five correction entries, each the meaningful closed-set status for its type.
  const corr = r.entries.filter((e) => e.category === "correction");
  assert.equal(corr.length, 5, "all five correction lifecycle events classified");
  assert.deepEqual(
    corr.map((e) => e.status),
    ["requested", "claimed", "delivered", "delivery_failed", "rejected"],
    "status derived closed-set from the event type, in order",
  );
  assert.equal(r.counts.correction, 5);
  // correctionId is a bounded Lead-authored id surfaced for correlation.
  assert.deepEqual(corr.map((e) => e.correctionId), ["fix-1", "fix-1", "fix-1", "fix-2", "fix-3"]);
  // Each correction entry is exactly the safe closed-set shape — NO prompt/body/reason field.
  for (const e of corr) {
    assert.deepEqual(Object.keys(e).sort(), ["category", "correctionId", "seq", "status", "ts"]);
  }
  const json = JSON.stringify(r);
  assert.ok(!json.includes(SECRET), "correction prompt body NEVER emitted");
  assert.ok(!json.includes("prompt"), "no prompt field/key crosses the surface");
  assert.ok(!json.includes("stdin_closed") && !json.includes("terminal_race"),
    "raw delivery_failed/rejected reason text NEVER emitted (status conveys the outcome)");
});

test("#11c-filter M12-16: correction is a member of ACTIVITY_CATEGORIES (filterable + counted)", () => {
  assert.ok(ACTIVITY_CATEGORIES.includes("correction"), "correction is a first-class category");
  resetSeq();
  const events = [
    msgEvent("assistant", "hi"),
    lifecycleEvent("run.correction_requested", { correctionId: "c1", prompt: "secret" }),
    lifecycleEvent("run.correction_delivered", { correctionId: "c1" }),
  ];
  // Filter to the correction category only.
  const r = project(events, { categories: ["correction"] });
  assert.equal(r.entries.length, 2, "category filter narrows to correction entries");
  assert.equal(r.counts.correction, 2);
  assert.equal(r.counts.message, 0, "non-correction category counted 0 in the filtered view");
});

// =====================================================================
// #15 the Lead view's text / page caps are bounded (the Owner audience was retired in 145a)
// =====================================================================
test("#15 the single Lead view bounds the text excerpt and uses the lead page default", () => {
  resetSeq();
  const longText = "z".repeat(LEAD_TEXT_EXCERPT_CAP + 50);
  const events = [
    msgEvent("assistant", longText),
    cmdEvent(1),
    fileWrittenEvent("src/a.js"),
    stateEvent("completed"),
  ];
  const lead = projectRunActivity(snap(events), { runId: RUN_ID });
  assert.equal(lead.entries[0].text.length, LEAD_TEXT_EXCERPT_CAP, "the excerpt stops at the lead cap");
  assert.equal(lead.entries[0].truncated, true);
  assert.equal(lead.pageSize, LEAD_PAGE_DEFAULT, "the default page size is the lead default");
  // The cursor machinery still round-trips.
  const leadMulti = projectRunActivity(snap([...events, ...events]), { runId: RUN_ID, pageSize: 2 });
  assert.ok(leadMulti.nextCursor, "cursor emitted for multi-page view");
  const dec = decodeActivityCursor(leadMulti.nextCursor);
  assert.equal(dec.v, 1);
  assert.ok(Number.isInteger(dec.p));
});

// =====================================================================
// Sanity: closed-set category filter narrows entries and counts together.
// =====================================================================
test("category filter narrows entries + counts consistently", () => {
  resetSeq();
  const events = [
    msgEvent("assistant", "a"),
    cmdEvent(0),
    cmdEvent(1),
    stateEvent("completed"),
  ];
  const r = project(events, { categories: ["command"] });
  assert.deepEqual(r.entries.map((e) => e.category), ["command", "command"]);
  assert.equal(r.counts.command, 2);
  assert.equal(r.counts.message, 0, "filtered-out category counted 0 in the filtered view");
  assert.equal(r.total, 2);
});

// =====================================================================
// Sanity: afterSeq filters by seq (> afterSeq), never wall-clock.
// =====================================================================
test("afterSeq filters events with seq > afterSeq", () => {
  resetSeq();
  const events = [
    msgEvent("assistant", "a"), // seq 1
    msgEvent("assistant", "b"), // seq 2
    msgEvent("assistant", "c"), // seq 3
  ];
  const r = project(events, { afterSeq: 1 });
  assert.deepEqual(r.entries.map((e) => e.text), ["b", "c"]);
  assert.equal(r.total, 2);
});

// =====================================================================
// EXACT RUN BINDING (closeout): missing/mismatched/conflicting envelope facts
// fail closed BEFORE any structured activity result — never degrade and
// project. Every case asserts the throw AND that no partial result escaped.
// =====================================================================
test("envelope runId mismatch on a message with assistant text + secret FAILS CLOSED (no result, no leak)", () => {
  resetSeq();
  const SECRET = "test-secret-env-bound-1";
  const good = [msgEvent("assistant", "benign")];
  const mismatch = [...good, msgEvent("assistant", `leak here ${SECRET}`, { runId: "run_OTHER" })];
  assert.throws(
    () => project(mismatch, { env: { LEAK_TOKEN: SECRET } }),
    (e) => /runId/.test(e.message) && !String(e.message).includes(SECRET),
    "mismatched event fails closed; the error itself never carries the secret",
  );
});

test("envelope facts missing / empty / non-string runId each FAIL CLOSED", () => {
  resetSeq();
  const base = [msgEvent("assistant", "ok")];
  const missingField = ev({ kind: "message", role: "assistant", parts: [{ type: "text", text: "x" }] });
  delete missingField.runId;
  const emptyRunId = ev({ kind: "message", role: "assistant", parts: [{ type: "text", text: "x" }], runId: "" });
  const nonStringRunId = ev({ kind: "message", role: "assistant", parts: [{ type: "text", text: "x" }], runId: 42 });
  for (const [label, events] of [
    ["missing field", [...base, missingField]],
    ["empty string", [...base, emptyRunId]],
    ["non-string", [...base, nonStringRunId]],
  ]) {
    assert.throws(() => project(events), /runId/, `${label} fails closed`);
  }
});

test("conflicting envelope runIds within one snapshot FAIL CLOSED", () => {
  resetSeq();
  const events = [
    msgEvent("assistant", "a", { runId: "run_one" }),
    msgEvent("assistant", "b", { runId: "run_two" }),
  ];
  assert.throws(() => project(events, { runId: "run_one" }), /runId/, "conflicting runIds fail closed");
});

// =====================================================================
// UNIFORM DYNAMIC-STRING SAFETY (closeout): every transcript-derived dynamic
// string crosses output via the single redact → sanitize → bound path. A
// secret in tool name / backend / role / relative path / state / ts must be
// replaced by the marker BEFORE any cap — the raw secret never crosses.
// =====================================================================
test("secrets in tool name, role, and relative path are redacted IN PLACE (never leak)", () => {
  resetSeq();
  const SECRET = "test-secret-dynfields-1";
  const events = [
    toolUseEvent("Bash_" + SECRET, { command: "x" }),
    fileWrittenEvent("src/" + SECRET + "/keep.js"),
    msgEvent("assistant_" + SECRET, "hello"),
    stateEvent("completed"),
  ];
  const r = project(events, { env: { LEAK_TOKEN: SECRET } });
  const dump = JSON.stringify(r);
  assert.ok(!dump.includes(SECRET), "raw secret never crosses any field");
  const tu = r.entries.find((e) => e.category === "tool_use");
  assert.ok(tu.tool.includes("[REDACTED"), "tool name redacted in place");
  const fw = r.entries.find((e) => e.category === "file_written");
  assert.ok(fw.path.includes("[REDACTED") && fw.path.startsWith("src/"), "relative path redacted in place, still relative");
  const msg = r.entries.find((e) => e.category === "message");
  assert.ok(msg.role.includes("[REDACTED"), "role redacted in place");
});

test("secrets in backend and state (top-level facts) are redacted before the label cap", () => {
  resetSeq();
  const SECRET = "test-secret-dynfacts-1";
  const events = [msgEvent("assistant", "hi"), stateEvent("completed")];
  const r = projectRunActivity(
    snap(events, { backend: "process_" + SECRET, state: "running_" + SECRET }),
    { runId: RUN_ID, env: { LEAK_TOKEN: SECRET } },
  );
  const dump = JSON.stringify(r);
  assert.ok(!dump.includes(SECRET), "raw secret never crosses backend/state");
  assert.ok(r.backend.includes("[REDACTED"), "backend redacted in place");
  assert.ok(r.state.includes("[REDACTED"), "state redacted in place");
});

// =====================================================================
// CURSOR VIEW BINDING (closeout): the view digest includes the canonicalized
// UNIQUE sorted filter set and afterSeq, so duplicate-category filters are one view.
// =====================================================================

test("duplicate categories collapse: a continuation with a canonical-equivalent filter set is accepted", () => {
  resetSeq();
  // 3 messages + 1 command → the ["message"] view spans two pages at size 1.
  const events = [msgEvent("assistant", "a"), msgEvent("assistant", "b"), msgEvent("assistant", "c"), cmdEvent(0)];
  const page1 = project(events, { categories: ["message"], pageSize: 1 });
  assert.ok(page1.nextCursor, "page 1 has a cursor");
  const page2 = project(events, { categories: ["message", "message"], cursor: page1.nextCursor, pageSize: 1 });
  assert.deepEqual(page2.entries.map((e) => e.category), ["message"], "same canonical view, accepted");
});

test("cross-afterSeq cursor REJECTS (afterSeq bound in view digest)", () => {
  resetSeq();
  const events = [msgEvent("assistant", "a"), msgEvent("assistant", "b"), msgEvent("assistant", "c")];
  const page1 = project(events, { afterSeq: 0, pageSize: 1 });
  assert.ok(page1.nextCursor);
  assert.throws(
    () => project(events, { afterSeq: 1, cursor: page1.nextCursor, pageSize: 1 }),
    /view|filter/,
  );
});

// =====================================================================
// PAGESIZE (closeout): an explicitly provided invalid pageSize is REJECTED,
// never silently clamped (project convention: invalid values are rejected,
// not masked). Omitted/null still means the lead default.
// =====================================================================
test("invalid explicitly-provided pageSize REJECTED, never silently clamped", () => {
  resetSeq();
  const events = [msgEvent("assistant", "a"), msgEvent("assistant", "b")];
  for (const bad of [0, -1, LEAD_PAGE_HARD_CAP + 1, 1.5, "5", NaN, Infinity]) {
    assert.throws(() => project(events, { pageSize: bad }), /pageSize/, `rejects ${String(bad)}`);
  }
  assert.equal(project(events, { pageSize: 1 }).entries.length, 1, "pageSize 1 accepted");
  assert.equal(project(events, { pageSize: LEAD_PAGE_HARD_CAP }).entries.length, 2, "hard cap accepted");
  assert.equal(project(events).pageSize, LEAD_PAGE_DEFAULT, "omitted pageSize → lead default");
});

// =====================================================================
// M12-8C Package C — optional closed-set order (asc default | desc).
//
// asc default preserves EVERY existing Lead behavior AND old asc cursor
// digest compatibility (byte-identical view digest). desc gives latest-first
// reads, is cursor-bound, stable on an append-only frozen snapshot, and
// rejects cross-order/cross-run/filter cursors. desc never changes the
// closed-set classifier, redaction-before-bound, or caps.
// =====================================================================

// Build a multi-page snapshot so cursors are emitted.
function multiPageEvents(n) {
  resetSeq();
  const events = [];
  for (let i = 0; i < n; i += 1) events.push(msgEvent("assistant", `m${i}`));
  events.push(stateEvent("completed"));
  return events;
}

test("ORDER asc default: omitted order ≡ explicit 'asc' (byte-identical cursor)", () => {
  const events = multiPageEvents(15);
  const omitted = project(events, { pageSize: 5 });
  const explicitAsc = project(events, { order: "asc", pageSize: 5 });
  // Same digest algorithm ⇒ identical cursor token (byte-for-byte).
  assert.equal(omitted.nextCursor, explicitAsc.nextCursor, "omitted and explicit asc share one digest");
  // And the page contents are identical.
  assert.deepEqual(omitted.entries, explicitAsc.entries);
});

test("ORDER asc default: an asc cursor remains a valid continuation under the SAME (asc) digest", () => {
  const events = multiPageEvents(15);
  const page1 = project(events, { pageSize: 5 });
  assert.ok(page1.nextCursor, "page 1 has an asc cursor");
  // A continuation with NO order (default asc) accepts the asc cursor — this is
  // the byte-compat guarantee for every cursor already in the wild.
  const page2 = project(events, { cursor: page1.nextCursor, pageSize: 5 });
  assert.deepEqual(page2.entries.map((e) => e.text), ["m5", "m6", "m7", "m8", "m9"]);
});

test("ORDER desc: distinct digest from asc (cursor tokens differ)", () => {
  const events = multiPageEvents(15);
  const asc = project(events, { pageSize: 5 });
  const desc = project(events, { order: "desc", pageSize: 5 });
  assert.ok(asc.nextCursor);
  assert.ok(desc.nextCursor);
  assert.notEqual(asc.nextCursor, desc.nextCursor, "desc is a distinct view (distinct digest)");
});

test("ORDER desc: entries are the EXACT reverse of the asc safe filtered entries", () => {
  const events = multiPageEvents(6); // m0..m5 + state
  const asc = project(events);
  const desc = project(events, { order: "desc" });
  const ascSeqs = asc.entries.map((e) => e.seq);
  const descSeqs = desc.entries.map((e) => e.seq);
  assert.deepEqual(descSeqs, [...ascSeqs].reverse(), "desc is the exact reverse of asc");
  // Shared classifier: counts + total are order-independent.
  assert.deepEqual(desc.counts, asc.counts);
  assert.equal(desc.total, asc.total);
  // desc page-1 surfaces the LATEST activity first (the terminal state here).
  assert.equal(desc.entries[0].category, "state");
  assert.equal(desc.entries[0].to, "completed");
});

test("ORDER desc: paginating the whole chain reconstructs the exact reverse deterministically", () => {
  const events = multiPageEvents(25); // m0..m24 + state (26 entries)
  let cursor = null;
  const collected = [];
  let guard = 0;
  while (true) {
    const page = project(events, { order: "desc", cursor, pageSize: 10 });
    collected.push(...page.entries);
    cursor = page.nextCursor;
    if (!cursor) break;
    guard += 1;
    if (guard > 10) throw new Error("runaway pagination");
  }
  assert.equal(collected.length, 26, "full reconstruction");
  // Exact reverse: state first, then m24..m0.
  assert.equal(collected[0].category, "state");
  for (let i = 0; i < 25; i += 1) {
    assert.equal(collected[1 + i].text, `m${24 - i}`, `desc reconstruction m${24 - i}`);
  }
});

test("ORDER desc: append-only growth after page 1 keeps frozen desc reconstruction stable", () => {
  const base = multiPageEvents(15); // m0..m14 + state (16 entries), seqs reset
  const page1 = project(base, { order: "desc", pageSize: 5 });
  assert.ok(page1.nextCursor, "desc page 1 has a cursor");
  // First desc page = latest 5 of the frozen prefix: state, m14, m13, m12, m11.
  assert.deepEqual(
    page1.entries.map((e) => (e.category === "state" ? "state" : e.text)),
    ["state", "m14", "m13", "m12", "m11"],
  );
  // Append-only growth: add m15..m19 (5 more messages) AFTER page 1.
  const grown = [...base];
  for (let i = 15; i < 20; i += 1) grown.push(msgEvent("assistant", `m${i}`));
  // Continuation is frozen to the page-1 prefix — grown entries never appear.
  const page2 = project(grown, { order: "desc", cursor: page1.nextCursor, pageSize: 5 });
  assert.deepEqual(
    page2.entries.map((e) => (e.category === "state" ? "state" : e.text)),
    ["m10", "m9", "m8", "m7", "m6"],
    "frozen desc prefix continues m10..m6, never grown m15+",
  );
  assert.equal(page2.total, 16, "total frozen at page-1 prefix");
});

test("ORDER cross-order cursor REJECTS both directions (view digest binds order)", () => {
  const events = multiPageEvents(15);
  const ascPage = project(events, { pageSize: 5 });
  const descPage = project(events, { order: "desc", pageSize: 5 });
  assert.ok(ascPage.nextCursor && descPage.nextCursor);
  // asc cursor must be rejected by a desc view.
  assert.throws(
    () => project(events, { order: "desc", cursor: ascPage.nextCursor, pageSize: 5 }),
    /view|filter|order/,
    "desc view rejects an asc cursor",
  );
  // desc cursor must be rejected by an asc view.
  assert.throws(
    () => project(events, { cursor: descPage.nextCursor, pageSize: 5 }),
    /view|filter|order/,
    "asc view rejects a desc cursor",
  );
});

test("ORDER desc with category filter + afterSeq still reverses the filtered set", () => {
  resetSeq();
  // 3 messages + 2 commands; filter to commands with afterSeq 0.
  const events = [
    msgEvent("assistant", "a"), // seq 1
    cmdEvent(0), // seq 2
    msgEvent("assistant", "b"), // seq 3
    cmdEvent(1), // seq 4
    stateEvent("completed"), // seq 5
  ];
  const asc = project(events, { categories: ["command"], afterSeq: 0 });
  const desc = project(events, { categories: ["command"], order: "desc", afterSeq: 0 });
  assert.deepEqual(asc.entries.map((e) => e.seq), [2, 4]);
  assert.deepEqual(desc.entries.map((e) => e.seq), [4, 2], "desc reverses the filtered set");
});

test("ORDER desc with filter: cross-filter cursor still rejects", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 8; i += 1) events.push(msgEvent("assistant", `m${i}`));
  for (let i = 0; i < 3; i += 1) events.push(cmdEvent(0));
  const msgDesc = project(events, { categories: ["message"], order: "desc", pageSize: 3 });
  assert.ok(msgDesc.nextCursor);
  assert.throws(
    () => project(events, { categories: ["command"], order: "desc", cursor: msgDesc.nextCursor, pageSize: 3 }),
    /view|filter|order/,
  );
});

test("ORDER invalid value REJECTED (closed set, never silently treated as asc)", () => {
  resetSeq();
  const events = [msgEvent("assistant", "a"), msgEvent("assistant", "b")];
  for (const bad of ["sideways", "ASC", "descending", "", 1, true, "reverse"]) {
    assert.throws(() => project(events, { order: bad }), /order/i, `rejects order=${JSON.stringify(bad)}`);
  }
  // null/undefined are the legitimate "asc default" — accepted, not rejected.
  assert.equal(project(events, { order: undefined }).entries.length, 2);
  assert.equal(project(events, { order: null }).entries.length, 2);
});

test("ORDER desc: redaction-before-bound still holds (secret never crosses in desc output)", () => {
  resetSeq();
  const SECRET = "test-secret-desc-order-m128c";
  const events = [
    msgEvent("assistant", `safe ${SECRET} tail`),
    cmdEvent(0),
    stateEvent("completed"),
  ];
  const desc = project(events, { order: "desc", env: { LEAK_TOKEN: SECRET } });
  const dump = JSON.stringify(desc);
  assert.ok(!dump.includes(SECRET), "raw secret never crosses desc output");
  assert.ok(dump.includes("[REDACTED"), "secret redacted before the desc bound");
  // desc first entry is the latest (state), and the message secret was redacted.
  const msg = desc.entries.find((e) => e.category === "message");
  assert.ok(msg.text.includes("[REDACTED"));
});

// =====================================================================
// M12-14 additive scopeObservation (frozen prefix + historical readability)
// =====================================================================
function scopeStartedEvent() {
  return lifecycleEvent("run.started", {
    backend: "claude-code",
    worktreePath: "D:/wao-runs/scope_1",
    delivery: {
      mode: "git_commit_v1",
      baseCommit: "a".repeat(40),
      allowedPaths: ["src"],
      verificationCommands: ["node --test"],
    },
  });
}

test("M12-14 additive: scopeObservation derives from the FROZEN prefix on page 1 AND continuation", () => {
  resetSeq();
  const base = [
    scopeStartedEvent(),
    ...Array.from({ length: 15 }, (_, i) => msgEvent("assistant", `m${i}`)),
    fileWrittenEvent("src/a.js"),
  ];
  const page1 = project(base, { pageSize: 8 });
  assert.ok(page1.nextCursor, "page 1 has a cursor");
  assert.equal(page1.scopeObservation.status, "within_declared_paths");
  assert.equal(page1.scopeObservation.source, "transcript_file_events");
  assert.equal(page1.scopeObservation.complete, false);

  // Append a later OUTSIDE file write after page 1.
  const grown = [...base, fileWrittenEvent("test/bad.js")];
  const page2 = project(grown, { cursor: page1.nextCursor, pageSize: 8 });
  assert.equal(page2.scopeObservation.status, "within_declared_paths",
    "a continuation cursor projects scopeObservation from its frozen prefix only");
  assert.equal(page2.scopeObservation.observedFileCount, 1);
  assert.equal(page2.scopeObservation.outsidePathCount, 0);

  // A FRESH page-1 call may observe the appended outside write.
  const fresh = project(grown, { pageSize: 8 });
  assert.equal(fresh.scopeObservation.status, "outside_declared_paths");
  assert.equal(fresh.scopeObservation.observedFileCount, 2);
  assert.deepEqual(fresh.scopeObservation.outsidePaths, ["test/bad.js"]);
});

test("M12-14 historical / non-delivery snapshot stays readable: scopeObservation unknown, no throw", () => {
  resetSeq();
  const events = [
    lifecycleEvent("run.submitted"),
    msgEvent("assistant", "hi"),
    fileWrittenEvent("src/a.js"),
  ];
  const r = project(events);
  assert.equal(r.scopeObservation.status, "unknown", "absent scope facts never throw");
  assert.equal(r.scopeObservation.complete, false);
  assert.equal(r.scopeObservation.observedFileCount, 0);
  assert.deepEqual(r.scopeObservation.outsidePaths, []);
  assert.equal(r.entries.length, 2, "activity entries still project normally");
});

// =====================================================================
// M12-19: structured cursor-recovery SIGNAL (TDD RED→GREEN).
//
// A syntactically-valid cursor that is stale / cross-run / cross-view /
// snapshot-changed / out-of-range is rejected via a TYPED application-layer
// signal (CursorRejectedError) — classified by TYPE, never by matching error
// strings, and never a generic Error. Non-cursor failures (bad snapshot,
// envelope mismatch, invalid pageSize/order/afterSeq/categories) stay generic
// Error so the MCP layer can contain them as the fixed generic error with no
// structuredContent. The bounded recovery payload is a small closed set
// (cursor_rejected) + static choices, built from one SSOT.
// =====================================================================

test("M12-19 proj: cross-run cursor rejects via the typed CursorRejectedError (not string-matched)", () => {
  resetSeq();
  // Cursor ISSUED for RUN_ID over RUN_ID's events.
  const eventsA = [];
  for (let i = 0; i < 15; i += 1) eventsA.push(msgEvent("assistant", `m${i}`));
  const page1 = projectRunActivity(snap(eventsA), { runId: RUN_ID, pageSize: 5 });
  assert.ok(page1.nextCursor);
  // A DIFFERENT run's events (bound to run_OTHER) replayed with RUN_ID's cursor.
  // The envelope check passes (events belong to run_OTHER); the cursor's runId
  // digest (sha256(RUN_ID)) ≠ sha256(run_OTHER) → typed CursorRejectedError.
  resetSeq();
  const eventsB = [];
  for (let i = 0; i < 15; i += 1) eventsB.push(msgEvent("assistant", `b${i}`, { runId: "run_OTHER" }));
  assert.throws(
    () => projectRunActivity(snap(eventsB), { runId: "run_OTHER", cursor: page1.nextCursor, pageSize: 5 }),
    (e) => e instanceof CursorRejectedError,
    "cross-run cursor must throw the typed signal (not a generic Error)",
  );
});

test("M12-19 proj: cross-view / snapshot-changed / shrunk / out-of-range cursors all reject via CursorRejectedError", () => {
  resetSeq();
  const events = [];
  for (let i = 0; i < 15; i += 1) events.push(msgEvent("assistant", `m${i}`));
  for (let i = 0; i < 5; i += 1) events.push(cmdEvent(0));
  // cross-view: page 1 filtered to messages, continue with a different filter.
  const msgPage = project(events, { categories: ["message"], pageSize: 5 });
  assert.ok(msgPage.nextCursor);
  assert.throws(
    () => project(events, { categories: ["command"], cursor: msgPage.nextCursor, pageSize: 5 }),
    (e) => e instanceof CursorRejectedError,
    "cross-view cursor typed signal",
  );
  // snapshot-changed: mutate one event in the frozen prefix (same length → digest mismatch).
  const page1 = project(events, { pageSize: 5 });
  const mutated = events.map((e, i) => (i === 2 ? { ...e, parts: [{ type: "text", text: "TAMPERED" }] } : e));
  assert.throws(
    () => project(mutated, { cursor: page1.nextCursor, pageSize: 5 }),
    (e) => e instanceof CursorRejectedError,
    "snapshot-changed (stale) cursor typed signal",
  );
  // shrunk: fewer events than the frozen prefix length.
  const shrunk = events.slice(0, 8);
  assert.throws(
    () => project(shrunk, { cursor: page1.nextCursor, pageSize: 5 }),
    (e) => e instanceof CursorRejectedError,
    "shrunk cursor typed signal",
  );
  // out-of-range position: forge a cursor whose p exceeds the filtered total.
  const dec = decodeActivityCursor(page1.nextCursor);
  const outOfRange = encodeActivityCursor({ ...dec, p: 999 });
  assert.throws(
    () => project(events, { cursor: outOfRange, pageSize: 5 }),
    (e) => e instanceof CursorRejectedError,
    "out-of-range cursor typed signal",
  );
});

test("M12-19 proj: malformed-syntax cursors reject via CursorRejectedError (safe; no containment weakening)", () => {
  resetSeq();
  const events = [msgEvent("assistant", "x")];
  for (const c of ["not-base64url!!!", b64urlRaw("not json{")]) {
    assert.throws(
      () => project(events, { cursor: c }),
      (e) => e instanceof CursorRejectedError,
      `malformed-syntax cursor must throw the typed signal: ${c.slice(0, 12)}`,
    );
  }
});

test("M12-19 proj: NON-cursor failures throw generic Error, NOT CursorRejectedError (containment)", () => {
  resetSeq();
  const events = [msgEvent("assistant", "a"), msgEvent("assistant", "b")];
  // invalid snapshot shape (malformed snapshot) stays generic.
  assert.throws(
    () => projectRunActivity(null, { runId: RUN_ID }),
    (e) => !(e instanceof CursorRejectedError) && e instanceof Error,
    "bad snapshot stays generic Error",
  );
  // caller-arg validation failures stay generic (not cursor rejection).
  assert.throws(
    () => project(events, { pageSize: 0 }),
    (e) => !(e instanceof CursorRejectedError) && e instanceof Error,
    "invalid pageSize stays generic Error",
  );
  assert.throws(
    () => project(events, { order: "sideways" }),
    (e) => !(e instanceof CursorRejectedError) && e instanceof Error,
    "invalid order stays generic Error",
  );
  assert.throws(
    () => project(events, { afterSeq: -1 }),
    (e) => !(e instanceof CursorRejectedError) && e instanceof Error,
    "invalid afterSeq stays generic Error",
  );
  assert.throws(
    () => project(events, { categories: ["bogus"] }),
    (e) => !(e instanceof CursorRejectedError) && e instanceof Error,
    "invalid category stays generic Error",
  );
  // invalid transcript envelope (runId mismatch) stays generic — it is NOT a
  // cursor rejection and must be containable as the fixed generic error.
  const mismatch = [msgEvent("assistant", "a", { runId: "run_OTHER" })];
  assert.throws(
    () => project(mismatch, { runId: RUN_ID }),
    (e) => !(e instanceof CursorRejectedError) && e instanceof Error,
    "envelope runId mismatch stays generic Error",
  );
});

test("M12-19 proj: buildCursorRecovery is a bounded closed-set payload (status + static choices)", () => {
  const r = buildCursorRecovery();
  assert.deepEqual([...ACTIVITY_CURSOR_RECOVERY_STATUSES], ["cursor_rejected"], "single closed-set recovery fact");
  assert.equal(r.status, "cursor_rejected");
  assert.ok(Array.isArray(r.choices), "choices is a bounded array");
  assert.deepEqual(r.choices, [...ACTIVITY_CURSOR_RECOVERY_CHOICES], "choices match the SSOT closed set");
  // the two contract-named recovery choices are present.
  assert.ok(ACTIVITY_CURSOR_RECOVERY_CHOICES.includes("request_page_1_without_cursor"));
  assert.ok(ACTIVITY_CURSOR_RECOVERY_CHOICES.some((c) => c.startsWith("use_afterSeq")));
  // the recovery payload carries NOTHING but the closed-set fact + choices — no
  // cursor, no subtype, no path, no dynamic text.
  assert.deepEqual(Object.keys(r).sort(), ["choices", "status"]);
});

// ===== 决定 0069：command 条目的命令原文 =====

test("0069-P1: command text is bounded to ACTIVITY_COMMAND_CAP keeping the head; truncated says so", async () => {
  const { ACTIVITY_COMMAND_CAP } = await import("../../src/application/runActivityProjection.js");
  resetSeq();
  const long = `node -e "${"x".repeat(ACTIVITY_COMMAND_CAP)}"`;
  const short = "npm test 2>&1 | tail -20";
  const r = project([
    cmdEvent(0, { command: long }),
    cmdEvent(undefined, { command: short }),
    ev({ kind: "command" }),
  ]);
  const [a, b, c] = r.entries.filter((e) => e.category === "command");
  assert.equal(a.text.length, ACTIVITY_COMMAND_CAP);
  assert.ok(a.text.startsWith('node -e "xxx'), "the head is what identifies the command");
  assert.equal(a.truncated, true);
  assert.deepEqual([b.text, b.truncated], [short, false]);
  assert.deepEqual([c.text, c.truncated], ["", false], "no command field → empty text, never undefined");
});

test("0069-P2: secrets written into a command are redacted by env value and by shape; ordinary commands are untouched", async () => {
  const { redactSecretShapes } = await import("../../src/secretRedaction.js");
  resetSeq();
  // 运行时拼出来——仓库的脱敏门不允许出现形似凭证的字面量。
  const fromEnv = ["env", "held", "value", "0069"].join("-");
  const r = project([
    cmdEvent(undefined, { command: `curl -H "X-Key: ${fromEnv}" https://example.test` }),
    cmdEvent(undefined, { command: "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345' https://example.test" }),
    cmdEvent(undefined, { command: "DEEPSEEK_API_KEY=abcdefgh12345678 node run.js" }),
    cmdEvent(undefined, { command: "aws s3 ls --profile AKIAIOSFODNN7EXAMPLE" }),
    cmdEvent(undefined, { command: "git push https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git" }),
  ], { env: { MY_API_KEY: fromEnv } });
  const texts = r.entries.filter((e) => e.category === "command").map((e) => e.text);
  assert.ok(texts[0].includes("[REDACTED") && !texts[0].includes(fromEnv), "env value");
  assert.equal(texts[1], "curl -H 'Authorization: Bearer [REDACTED]' https://example.test");
  assert.equal(texts[2], "DEEPSEEK_API_KEY=[REDACTED] node run.js");
  assert.equal(texts[3], "aws s3 ls --profile [REDACTED]");
  assert.equal(texts[4], "git push https://[REDACTED]@github.com/o/r.git");
  // 形状兜底不碰普通命令。
  for (const plain of [
    "npm test 2>&1 | tail -20",
    "sleep 420",
    "node --test --test-name-pattern token test/a.test.js",
    "git diff --stat main..feat/x -- src/mcp/server.js",
    "rg -n \"secret\" src",
  ]) {
    assert.equal(redactSecretShapes(plain), plain, plain);
  }
});

test("0069-P3: every backend registers its vital signs and closure gates (the standard item for a backend adaptation)", async () => {
  const { CAPABILITY_NOTES } = await import("../../src/backends/factory.js");
  const { KNOWN_BACKENDS } = await import("../../src/registry.js");
  for (const backend of KNOWN_BACKENDS) {
    const note = CAPABILITY_NOTES[backend]?.vitalSigns;
    assert.ok(typeof note === "string" && note.trim().length >= 20, `${backend}: CAPABILITY_NOTES.vitalSigns is required`);
  }
});

test("0069-P4（会审 sol）: common ways a key is written into a command are all redacted; env values are replaced whole before shapes", () => {
  resetSeq();
  const pat = "github_pat_" + "a1B2c3D4e5".repeat(3);
  // 环境值本身含一段有形状的子串：先整段替换，尾巴不漏。
  const composite = ["alpha:sk-", "a".repeat(20), ":suffixTail"].join("");
  const r = project([
    cmdEvent(undefined, { command: 'curl -d \'{"api_key":"abcdefgh12345678"}\' https://example.test' }),
    cmdEvent(undefined, { command: "tool --api-key abcdefgh12345678 --verbose" }),
    cmdEvent(undefined, { command: 'curl -H "Authorization: bearer abcdefgh12345678" https://example.test' }),
    cmdEvent(undefined, { command: '$env:PRIVATE_KEY="abcdefgh12345678"; node run.js' }),
    cmdEvent(undefined, { command: `git push https://${pat}@github.com/o/r.git` }),
    cmdEvent(undefined, { command: 'TOKEN="abcdefgh\\"suffixSECRET" node run.js' }),
    cmdEvent(undefined, { command: `echo ${composite}` }),
  ], { env: { MY_API_KEY: composite } });
  const texts = r.entries.filter((e) => e.category === "command").map((e) => e.text);
  assert.equal(texts[0], 'curl -d \'{"api_key":[REDACTED]}\' https://example.test');
  assert.equal(texts[1], "tool --api-key [REDACTED] --verbose");
  assert.equal(texts[2], 'curl -H "Authorization: bearer [REDACTED]" https://example.test');
  assert.equal(texts[3], "$env:PRIVATE_KEY=[REDACTED]; node run.js");
  assert.equal(texts[4], "git push https://[REDACTED]@github.com/o/r.git");
  assert.equal(texts[5], "TOKEN=[REDACTED] node run.js", "an escaped quote inside the value leaves no tail");
  assert.ok(!texts[6].includes("suffixTail") && !texts[6].includes("alpha"), `env value replaced whole, got ${JSON.stringify(texts[6])}`);
  for (const t of texts) assert.ok(!t.includes("abcdefgh12345678") && !t.includes("suffixSECRET"), t);
});

test("0069-P5（会审 kimi）: URL / curl 的口令、Google / npm 令牌、PEM 私钥块被遮掉；不含口令的 URL 与 host:port 不被误改", async () => {
  const { redactSecretShapes } = await import("../../src/secretRedaction.js");
  const google = "AIza" + "b".repeat(30);
  const npmToken = "npm_" + "c".repeat(30);
  const pem = ["-----BEGIN RSA PRIVATE KEY-----", "MIIEabc", "-----END RSA PRIVATE KEY-----"].join("\n");
  assert.equal(redactSecretShapes("curl -u alice:Passw0rd123 https://example.test"), "curl -u alice:[REDACTED] https://example.test");
  assert.equal(redactSecretShapes("git clone https://bob:hunter2pass@host.test/r.git"), "git clone https://bob:[REDACTED]@host.test/r.git");
  assert.equal(redactSecretShapes(`curl "https://maps.test/api?key=${google}"`), 'curl "https://maps.test/api?key=[REDACTED]"');
  assert.equal(redactSecretShapes(`npm publish --//registry.test/:_authToken=${npmToken}`), "npm publish --//registry.test/:_authToken=[REDACTED]");
  assert.equal(redactSecretShapes(`echo "${pem}" > key.pem`), 'echo "[REDACTED]" > key.pem');
  for (const plain of [
    "curl http://localhost:8080/health",
    "git clone https://github.com/o/r.git",
    "git remote add origin git@github.com:o/r.git",
    "scp build.zip deploy@host.test:/srv/app",
  ]) {
    assert.equal(redactSecretShapes(plain), plain, plain);
  }
});

// ===== 决定 0070：tool_use 的输入摘要与 tool_result 的输出尾部 =====

test("0070-P1: tool_use carries one identifying input field (bounded, redacted); absent when the input has none", async () => {
  const { ACTIVITY_TOOL_DETAIL_CAP } = await import("../../src/application/runActivityProjection.js");
  resetSeq();
  const fromEnv = ["env", "held", "value", "0070"].join("-");
  const r = project([
    toolUseEvent("Read", { file_path: "D:/work/src/app.js", limit: 50 }),
    toolUseEvent("Grep", { pattern: "createServer", path: "src", output_mode: "content" }),
    toolUseEvent("TaskOutput", { task_id: "bg_42", block: true, timeout: 600000 }),
    toolUseEvent("WebFetch", { url: `https://example.test/?k=${fromEnv}`, prompt: "summarize" }),
    toolUseEvent("Read", { path: "x".repeat(ACTIVITY_TOOL_DETAIL_CAP + 50) }),
    toolUseEvent("TodoWrite", { todos: [{ content: "a" }] }),
    toolUseEvent("Bash", { command: "API_KEY=abcdefgh12345678 npm test" }),
    toolUseEvent("Odd", "not-an-object"),
  ], { env: { MY_API_KEY: fromEnv } });
  const uses = r.entries.filter((e) => e.category === "tool_use");
  assert.equal(uses[0].detail, "D:/work/src/app.js", "a path the worker is touching is shown as is");
  assert.equal(uses[1].detail, "createServer", "pattern wins over path");
  assert.equal(uses[2].detail, "bg_42");
  assert.ok(uses[3].detail.startsWith("https://example.test/?k=[REDACTED") && !uses[3].detail.includes(fromEnv));
  assert.equal(uses[4].detail.length, ACTIVITY_TOOL_DETAIL_CAP);
  assert.equal("detail" in uses[5], false, "no identifying string field → no detail");
  assert.equal(uses[6].detail, "API_KEY=[REDACTED] npm test");
  assert.equal("detail" in uses[7], false);
  for (const u of uses) {
    assert.ok(!("input" in u), "the full input never crosses");
    assert.deepEqual(Object.keys(u).filter((k) => k !== "detail").sort(), ["category", "seq", "tool", "ts"]);
  }
});

test("0070-P2: tool_result carries the tail of its output (bounded, redacted); truncated says whether more came before", async () => {
  const { ACTIVITY_OUTPUT_TAIL_CAP } = await import("../../src/application/runActivityProjection.js");
  resetSeq();
  const fromEnv = ["env", "held", "value", "0070"].join("-");
  const long = Array.from({ length: 400 }, (_, i) => `line ${i} ok`).join("\n") + "\n# pass 400\n# fail 0\n";
  const pemTail = "MIIEabcdefghijklmnop\n".repeat(300) + "-----END RSA PRIVATE KEY-----\nwrote key.pem\n";
  const r = project([
    toolResultEvent(false, "# pass 3\n# fail 0\n"),
    toolResultEvent(false, long),
    toolResultEvent(true, `request failed: token=${fromEnv}`),
    toolResultEvent(false, "Authorization: Bearer abcdefghijklmnopqrstuvwx\nok"),
    toolResultEvent(false, pemTail),
    toolResultEvent(false, ""),
    toolResultEvent(false, { not: "a string" }),
  ], { env: { MY_API_KEY: fromEnv } });
  const results = r.entries.filter((e) => e.category === "tool_result");
  assert.deepEqual([results[0].tail, results[0].truncated], ["# pass 3\n# fail 0", false]);
  assert.equal(results[1].tail.length, ACTIVITY_OUTPUT_TAIL_CAP);
  assert.ok(results[1].tail.endsWith("# pass 400\n# fail 0"), "the newest lines are what the Lead sees");
  assert.equal(results[1].truncated, true);
  assert.ok(results[2].tail.includes("[REDACTED") && !results[2].tail.includes(fromEnv));
  assert.equal(results[2].isError, true);
  assert.equal(results[3].tail, "Authorization: Bearer [REDACTED]\nok");
  // 窗口开头落在 PEM 私钥块中间：END 之前整段遮掉，块体不漏。
  assert.ok(!results[4].tail.includes("MIIE"), results[4].tail.slice(0, 80));
  assert.ok(results[4].tail.endsWith("wrote key.pem"));
  assert.deepEqual([results[5].tail, results[5].truncated], ["", false]);
  assert.deepEqual([results[6].tail, results[6].truncated], ["", false], "non-string output → empty tail");
  for (const res of results) {
    assert.deepEqual(Object.keys(res).sort(), ["category", "isError", "seq", "tail", "truncated", "ts"]);
  }
});

test("0073: tool_result tail reads text blocks too — flat and ACP-nested — and stays empty for blocks with no text", async () => {
  resetSeq();
  const fromEnv = ["env", "held", "value", "0073"].join("-");
  const nested = (text) => ({ type: "content", content: { type: "text", text } });
  const r = project([
    // deepseek-acp 线上的真实形状：嵌套块（真实转录 314 条无一例外）。
    toolResultEvent(true, [nested("Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\\work)")]),
    toolResultEvent(false, [nested("line one"), nested("line two\n")]),
    toolResultEvent(false, [{ type: "text", text: "flat block" }, { type: "image_url", image_url: { url: "data:..." } }]),
    toolResultEvent(false, [nested(`token=${fromEnv}`)]),
    toolResultEvent(false, [{ type: "content", content: { type: "image", data: "AAAA" } }, { type: "tool_reference", id: "x" }]),
    toolResultEvent(false, []),
  ], { env: { MY_API_KEY: fromEnv } });
  const results = r.entries.filter((e) => e.category === "tool_result");
  assert.equal(results[0].tail, "Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\\work)", "the Lead sees why the command failed");
  assert.equal(results[1].tail, "line one\nline two", "blocks are joined in order");
  assert.equal(results[2].tail, "flat block", "non-text blocks contribute nothing");
  assert.ok(results[3].tail.includes("[REDACTED") && !results[3].tail.includes(fromEnv), "redaction applies to block text");
  assert.deepEqual([results[4].tail, results[4].truncated], ["", false]);
  assert.deepEqual([results[5].tail, results[5].truncated], ["", false]);
});

test("0070-P3（会审 sol）: a secret whose marker lies far before the tail is still redacted; the tail never starts inside a surrogate pair", async () => {
  const { ACTIVITY_OUTPUT_TAIL_CAP } = await import("../../src/application/runActivityProjection.js");
  resetSeq();
  const body = "MIIEabcdefghijklmnopqrstuv\n".repeat(400); // > 4000 chars of key body
  const longValue = "v".repeat(5000);
  const r = project([
    // 没闭合的 PEM 块：BEGIN 在很前面，输出到结尾都没有 END。
    toolResultEvent(false, `-----BEGIN RSA PRIVATE KEY-----\n${body}`),
    // 超长的带名赋值：名字和开引号离尾部 5000 字符。
    toolResultEvent(false, `PASSWORD="${longValue}"`),
    // 截断点落在代理对中间。
    toolResultEvent(false, "\u{1F600}" + "x".repeat(ACTIVITY_OUTPUT_TAIL_CAP - 1)),
    toolResultEvent(false, "y".repeat(ACTIVITY_OUTPUT_TAIL_CAP)),
  ]);
  const [pem, assigned, emoji, exact] = r.entries.filter((e) => e.category === "tool_result");
  assert.equal(pem.tail, "[REDACTED]", "an unclosed key block is redacted to the end of the text");
  assert.equal(pem.truncated, false);
  assert.equal(assigned.tail, "PASSWORD=[REDACTED]");
  assert.ok(!assigned.tail.includes("vvvv"));
  const first = emoji.tail.charCodeAt(0);
  assert.ok(!(first >= 0xDC00 && first <= 0xDFFF), "no lone low surrogate at the start");
  assert.equal(emoji.tail, "x".repeat(ACTIVITY_OUTPUT_TAIL_CAP - 1));
  assert.equal(emoji.truncated, true);
  assert.deepEqual([exact.tail.length, exact.truncated], [ACTIVITY_OUTPUT_TAIL_CAP, false], "exactly at the cap: nothing came before");
});

test("0070-P4: tails are computed for the page's entries only, and shape redaction stays linear on a long alphanumeric blob", async () => {
  const { redactSecretShapes } = await import("../../src/secretRedaction.js");
  resetSeq();
  const blob = "A1b2C3d4".repeat(40_000); // 320 KB, one unbroken alphanumeric run
  const startedAt = Date.now();
  assert.equal(redactSecretShapes(blob), blob);
  assert.ok(Date.now() - startedAt < 2000, `shape redaction took ${Date.now() - startedAt}ms on 320KB`);
  const events = [];
  for (let i = 0; i < 30; i += 1) events.push(toolResultEvent(false, `${blob}\nresult ${i}`));
  const page = project(events, { pageSize: 2, order: "desc" });
  assert.deepEqual(page.entries.map((e) => e.tail.slice(-9)), ["result 29", "result 28"]);
  assert.equal(page.total, 30);
});
