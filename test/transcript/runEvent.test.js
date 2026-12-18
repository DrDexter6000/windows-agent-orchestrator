import test from "node:test";
import assert from "node:assert/strict";
import {
  messageEvent,
  doneEvent,
  metricsEvent,
  commandEvent,
  fileWrittenEvent,
  writeIntentEvent,
  toolUseEvent,
  toolResultEvent,
  thinkingEvent,
  runtimeActivityEvent,
  modelRequestEvent,
  isOwnerOnlyTelemetryEvent,
  MODEL_REQUEST_BASES,
  boundedToolInput,
  boundedToolOutput,
  TOOL_INPUT_TEXT_CAP,
  TOOL_OUTPUT_TEXT_CAP,
  TOOL_OUTPUT_TRUNCATION_SUFFIX,
  TOOL_TEXT_WITHHELD_PLACEHOLDER,
  RUN_EVENT_KINDS,
} from "../../src/runEvent.js";
import {
  boundThinkingText,
  createSecretRedactor,
  THINKING_TRUNCATION_MARKER,
} from "../../src/secretRedaction.js";

const NO_ENV_REDACTOR = createSecretRedactor({});

test("messageEvent constructs correct shape", () => {
  const ev = messageEvent("assistant", [{ type: "text", text: "hello" }]);
  assert.deepEqual(ev, {
    kind: "message",
    role: "assistant",
    parts: [{ type: "text", text: "hello" }],
  });
});

test("doneEvent with completed reason", () => {
  const ev = doneEvent("completed");
  assert.deepEqual(ev, { kind: "done", reason: "completed" });
});

test("doneEvent with failed reason and error", () => {
  const ev = doneEvent("failed", "backend exploded");
  assert.deepEqual(ev, { kind: "done", reason: "failed", error: "backend exploded" });
});

test("doneEvent rejects invalid reason", () => {
  assert.throws(() => doneEvent("timed_out"), /completed\|failed/);
  assert.throws(() => doneEvent("pending"), /completed\|failed/);
  assert.throws(() => doneEvent(undefined), /completed\|failed/);
});

test("metricsEvent with tokens and cost", () => {
  const ev = metricsEvent({
    input: 100,
    output: 50,
    reasoning: 10,
    cacheRead: 7,
    cacheWrite: 3,
    costUsd: 0.01,
  });
  assert.equal(ev.kind, "metrics");
  assert.deepEqual(ev.tokens, {
    input: 100,
    output: 50,
    reasoning: 10,
    cacheRead: 7,
    cacheWrite: 3,
  });
  assert.equal(ev.costUsd, 0.01);
});

test("metricsEvent omits undefined fields", () => {
  const ev = metricsEvent({ input: 100 });
  assert.deepEqual(ev.tokens, { input: 100 });
  assert.equal(ev.costUsd, undefined);
  assert.ok(!("costUsd" in ev), "costUsd should be absent when undefined");
});

test("metricsEvent with empty object produces empty tokens", () => {
  const ev = metricsEvent({});
  assert.equal(ev.kind, "metrics");
  assert.deepEqual(ev.tokens, {});
});

test("runtimeActivityEvent emits only a closed payload-free status", () => {
  assert.deepEqual(runtimeActivityEvent("initialized"), {
    kind: "runtime_activity",
    status: "initialized",
  });
  assert.deepEqual(runtimeActivityEvent("streaming"), {
    kind: "runtime_activity",
    status: "streaming",
  });
  assert.deepEqual(runtimeActivityEvent("provider_retry"), {
    kind: "runtime_activity",
    status: "provider_retry",
  });
  assert.throws(() => runtimeActivityEvent("raw-provider-payload"), /runtime activity status/i);
});

test("RUN_EVENT_KINDS contains all 12 kinds", () => {
  assert.ok(RUN_EVENT_KINDS.includes("message"));
  assert.ok(RUN_EVENT_KINDS.includes("done"));
  assert.ok(RUN_EVENT_KINDS.includes("metrics"));
  assert.ok(RUN_EVENT_KINDS.includes("command"));
  assert.ok(RUN_EVENT_KINDS.includes("file_written"));
  assert.ok(RUN_EVENT_KINDS.includes("write_intent"));
  assert.ok(RUN_EVENT_KINDS.includes("tool_use"));
  assert.ok(RUN_EVENT_KINDS.includes("tool_result"));
  assert.ok(RUN_EVENT_KINDS.includes("thinking"));
  assert.ok(RUN_EVENT_KINDS.includes("runtime_activity"));
  assert.ok(RUN_EVENT_KINDS.includes("correction_acknowledged"));
  assert.ok(RUN_EVENT_KINDS.includes("model_request"));
  assert.equal(RUN_EVENT_KINDS.length, 12);
});

test("第 312 批: modelRequestEvent — closed basis, numbers only, optional firstTokenMs, invalid omitted", () => {
  assert.deepEqual(MODEL_REQUEST_BASES, ["decode", "step", "turn"]);
  assert.deepEqual(modelRequestEvent({ basis: "decode", outputTokens: 120, generationMs: 800, firstTokenMs: 250 }), {
    kind: "model_request", basis: "decode", outputTokens: 120, generationMs: 800, firstTokenMs: 250,
  });
  assert.deepEqual(modelRequestEvent({ basis: "turn", outputTokens: 9, generationMs: 100, endedAtMs: 5000 }), {
    kind: "model_request", basis: "turn", outputTokens: 9, generationMs: 100, endedAtMs: 5000,
  });
  assert.deepEqual(modelRequestEvent({ basis: "turn", outputTokens: 9, generationMs: 100, endedAtMs: 5000, excludesToolTime: true }), {
    kind: "model_request", basis: "turn", outputTokens: 9, generationMs: 100, endedAtMs: 5000, excludesToolTime: true,
  });
  assert.equal("excludesToolTime" in modelRequestEvent({ basis: "turn", outputTokens: 9, generationMs: 100, excludesToolTime: false }), false);
  assert.equal("excludesToolTime" in modelRequestEvent({ basis: "turn", outputTokens: 9, generationMs: 100, excludesToolTime: "yes" }), false);
  assert.equal("endedAtMs" in modelRequestEvent({ basis: "turn", outputTokens: 9, generationMs: 100, endedAtMs: -1 }), false);
  assert.equal(isOwnerOnlyTelemetryEvent({ kind: "model_request" }), true);
  assert.equal(isOwnerOnlyTelemetryEvent({ type: "run.event", kind: "model_request" }), true);
  assert.equal(isOwnerOnlyTelemetryEvent({ type: "run.event", kind: "message" }), false);
  assert.equal(isOwnerOnlyTelemetryEvent(null), false);
  assert.deepEqual(modelRequestEvent({ basis: "step", outputTokens: 0, generationMs: 0 }), {
    kind: "model_request", basis: "step", outputTokens: 0, generationMs: 0,
  });
  assert.throws(() => modelRequestEvent({ basis: "raw", outputTokens: 1, generationMs: 1 }), /basis/);
  assert.equal(modelRequestEvent({ basis: "turn", outputTokens: undefined, generationMs: 10 }), null);
  assert.equal(modelRequestEvent({ basis: "turn", outputTokens: -1, generationMs: 10 }), null);
  assert.equal(modelRequestEvent({ basis: "turn", outputTokens: 10, generationMs: Number.NaN }), null);
  const noFirst = modelRequestEvent({ basis: "turn", outputTokens: 10, generationMs: 10, firstTokenMs: -5 });
  assert.equal("firstTokenMs" in noFirst, false, "bad optional firstTokenMs dropped");
  const full = modelRequestEvent({ basis: "decode", outputTokens: 1, generationMs: 2, firstTokenMs: 3 });
  assert.deepEqual(Object.keys(full).sort(), ["basis", "firstTokenMs", "generationMs", "kind", "outputTokens"].sort());
  for (const value of Object.values(full)) {
    assert.ok(typeof value === "string" || typeof value === "number", "only numbers and closed-set strings");
  }
});

// ===== M6-1: 证据链事件 =====

test("commandEvent with exitCode", () => {
  const ev = commandEvent("npm test", 0);
  assert.deepEqual(ev, { kind: "command", command: "npm test", exitCode: 0 });
});

test("commandEvent omits exitCode when undefined", () => {
  const ev = commandEvent("echo hi");
  assert.deepEqual(ev, { kind: "command", command: "echo hi" });
  assert.ok(!("exitCode" in ev), "exitCode should be absent when undefined");
});

test("commandEvent can carry toolCallId for later tool_result correlation", () => {
  const ev = commandEvent("node --version", undefined, { toolCallId: "call_1" });
  assert.deepEqual(ev, { kind: "command", command: "node --version", toolCallId: "call_1" });
});

test("commandEvent with non-zero exitCode", () => {
  const ev = commandEvent("npm test", 1);
  assert.equal(ev.exitCode, 1);
});

test("fileWrittenEvent shape", () => {
  const ev = fileWrittenEvent("src/result.js");
  assert.deepEqual(ev, { kind: "file_written", path: "src/result.js" });
});

test("fileWrittenEvent can carry an optional toolCallId for write confirmation", () => {
  const ev = fileWrittenEvent("src/result.js", { toolCallId: "call_write_1" });
  assert.deepEqual(ev, {
    kind: "file_written",
    path: "src/result.js",
    toolCallId: "call_write_1",
  });
});

test("writeIntentEvent carries only bounded path and opaque toolCallId", () => {
  const ev = writeIntentEvent("src/new.js", "call_write_1", "tracked");
  assert.deepEqual(ev, {
    kind: "write_intent",
    path: "src/new.js",
    toolCallId: "call_write_1",
    correlationStatus: "tracked",
  });
});

test("writeIntentEvent rejects correlation statuses outside the closed set", () => {
  for (const status of [
    "tracked",
    "missing_tool_call_id",
    "duplicate_tool_call_id",
    "pending_limit",
  ]) {
    assert.equal(
      writeIntentEvent("src/new.js", "call_write_1", status).correlationStatus,
      status,
    );
  }
  assert.throws(
    () => writeIntentEvent("src/new.js", "call_write_1", "raw_provider_reason"),
    /correlationStatus/,
  );
  assert.throws(
    () => writeIntentEvent("src/new.js", "call_write_1"),
    /correlationStatus/,
  );
});

test("toolUseEvent shape", () => {
  const ev = toolUseEvent("Grep", { pattern: "TODO" });
  assert.deepEqual(ev, { kind: "tool_use", tool: "Grep", input: { pattern: "TODO" } });
});

test("toolResultEvent with isError true", () => {
  const ev = toolResultEvent("Bash", "command not found", true);
  assert.deepEqual(ev, {
    kind: "tool_result",
    tool: "Bash",
    output: "command not found",
    isError: true,
  });
});

test("toolResultEvent with isError false", () => {
  const ev = toolResultEvent("Write", "ok", false);
  assert.equal(ev.isError, false);
});

test("toolResultEvent rejects missing isError", () => {
  assert.throws(() => toolResultEvent("Bash", "out"), /isError/);
  assert.throws(() => toolResultEvent("Bash", "out", undefined), /isError/);
  assert.throws(() => toolResultEvent("Bash", "out", "yes"), /isError/);
});

// ===== 第 311 批：thinking 事件带有界正文 =====

test("thinkingEvent() 不带参数保持旧形状（payload-free）", () => {
  assert.deepEqual(thinkingEvent(), { kind: "thinking" });
  assert.deepEqual(thinkingEvent({}), { kind: "thinking" });
});

test("thinkingEvent 缺精确值脱敏器 → 退回无正文心跳；有 redactor 时形状脱敏、不标 truncated", () => {
  assert.deepEqual(thinkingEvent({ text: "would-be body" }), { kind: "thinking" },
    "缺 redactor 时 fail-closed：不存思考正文");
  const token = `sk-${"a".repeat(24)}`;
  const ev = thinkingEvent({ text: `before ${token} after` }, NO_ENV_REDACTOR);
  assert.equal(ev.kind, "thinking");
  assert.ok(!ev.text.includes(token), "shape secret redacted");
  assert.ok(ev.text.includes("[REDACTED]"));
  assert.equal("truncated" in ev, false);
  assert.equal("signature" in ev, false);
});

test("boundThinkingText 形状脱敏发生在截断之前（构造跨 1000 字符截断点的 sk- 密钥）", () => {
  const token = `sk-${"b".repeat(24)}`;
  // 形状规则要求词边界：token 前放一个空格；token 从下标 990 起，横跨 1000 字符截断点。
  const raw = `${"x".repeat(989)} ${token} ${"y".repeat(5000)}`;
  assert.equal(boundThinkingText(raw, null), null, "缺 redactor 时不返回思考正文");
  const bounded = boundThinkingText(raw, NO_ENV_REDACTOR);
  assert.equal(bounded.truncated, true);
  assert.ok(!bounded.text.includes(token));
  assert.ok(!bounded.text.includes("sk-bbb"), "no chopped secret prefix");
  assert.ok(bounded.text.includes("[REDACTED]"), "redaction marker survives the head cut");
  assert.ok(bounded.text.startsWith(`${"x".repeat(989)} `));
  assert.ok(bounded.text.endsWith("y".repeat(3000)));
  assert.equal(bounded.text.includes(THINKING_TRUNCATION_MARKER), true, "explicit omission marker");
});

test("boundThinkingText 精确值脱敏先于形状与截断（跨截断点的环境密钥整段替换）", () => {
  const secret = `exact-secret-value-${"z".repeat(120)}`;
  const redactor = createSecretRedactor({ MY_API_KEY: secret });
  const raw = `${"h".repeat(995)}${secret}${"t".repeat(5000)}`;
  const bounded = boundThinkingText(raw, redactor);
  assert.equal(bounded.truncated, true);
  assert.ok(!bounded.text.includes(secret));
  assert.ok(!bounded.text.includes("exact-secret-value-"), "no truncated exact-secret prefix leaks");
  assert.ok(bounded.text.includes("t".repeat(3000)));
});

test("thinkingEvent 对未截断输入补做有界截断（头 1000 + 标记 + 尾 3000，truncated=true）", () => {
  const raw = `${"A".repeat(1500)}${"B".repeat(5000)}`;
  const ev = thinkingEvent({ text: raw }, NO_ENV_REDACTOR);
  assert.equal(ev.truncated, true);
  assert.ok(ev.text.startsWith("A".repeat(1000)));
  assert.ok(ev.text.endsWith("B".repeat(3000)));
  assert.ok(ev.text.includes(THINKING_TRUNCATION_MARKER));
});

// ===== 第 311 批修订：只读工具输入/输出的脱敏必须先于截断 =====

test("缺 redactor 的工具路径：短文本做形状脱敏，超限文本不保留内容改固定占位", () => {
  const token = `sk-${"t".repeat(24)}`;
  assert.deepEqual(boundedToolInput({ path: `prefix ${token} suffix` }, null),
    { path: "prefix [REDACTED] suffix" }, "short input shape-redacted");
  const inputRaw = `${"a".repeat(TOOL_INPUT_TEXT_CAP - 6)} ${token} ${"b".repeat(500)}`;
  const input = boundedToolInput({ path: inputRaw }, null);
  assert.equal(input.path, TOOL_TEXT_WITHHELD_PLACEHOLDER,
    "over-limit input without redactor: fixed placeholder, no content kept");
  assert.ok(!JSON.stringify(input).includes("sk-ttt"));
  const outputRaw = `${"c".repeat(TOOL_OUTPUT_TEXT_CAP - 6)} ${token} ${"d".repeat(500)}`;
  const output = boundedToolOutput(outputRaw, null);
  assert.equal(output, TOOL_TEXT_WITHHELD_PLACEHOLDER,
    "over-limit output without redactor: fixed placeholder, no content kept");
  assert.ok(!output.includes(token));
  assert.equal(boundedToolOutput(`prefix ${token} suffix`, null), "prefix [REDACTED] suffix",
    "short output shape-redacted");
});

test("boundedToolOutput 对象输出先逐个字符串脱敏再 JSON.stringify（引号/反斜杠密钥不漏）", () => {
  const secret = 'obj"quote\\\\slash-secret';
  const redactor = createSecretRedactor({ MY_API_KEY: secret });
  const output = boundedToolOutput({
    note: `before ${secret} after`,
    nested: [{ raw: `x${secret}y` }, "plain"],
    "key-ok": 7,
  }, redactor);
  assert.ok(!output.includes(secret), "raw secret absent");
  assert.ok(!output.includes(JSON.stringify(secret).slice(1, -1)), "escaped secret absent");
  assert.ok(output.includes("[REDACTED:MY_API_KEY]"));
  const parsed = JSON.parse(output);
  assert.equal(parsed.note, "before [REDACTED:MY_API_KEY] after");
  assert.deepEqual(parsed.nested, [{ raw: "x[REDACTED:MY_API_KEY]y" }, "plain"]);
});

test("boundedToolInput 精确值脱敏先于截断：密钥跨 2000 字符截断点不漏前缀", () => {
  const secret = `tool-input-secret-${"z".repeat(60)}`;
  const redactor = createSecretRedactor({ MY_API_KEY: secret });
  const raw = `${"a".repeat(TOOL_INPUT_TEXT_CAP - 10)}${secret}${"b".repeat(500)}`;
  const input = boundedToolInput({ path: raw, other: "keep" }, redactor);
  assert.ok(!input.path.includes(secret));
  assert.ok(!input.path.includes("tool-input-secret-"), "no truncated exact-secret prefix");
  assert.equal(input.other, "keep");
  assert.ok(input.path.endsWith("…[truncated]"));
  assert.equal(input.path.length, TOOL_INPUT_TEXT_CAP + "…[truncated]".length);
});

test("boundedToolOutput 精确值脱敏先于截断：密钥跨 4000 字符截断点不漏前缀", () => {
  const secret = `tool-output-secret-${"z".repeat(60)}`;
  const redactor = createSecretRedactor({ MY_API_KEY: secret });
  const raw = `${"c".repeat(TOOL_OUTPUT_TEXT_CAP - 10)}${secret}${"d".repeat(500)}`;
  const output = boundedToolOutput(raw, redactor);
  assert.ok(!output.includes(secret));
  assert.ok(!output.includes("tool-output-secret-"), "no truncated exact-secret prefix");
  assert.ok(output.endsWith(TOOL_OUTPUT_TRUNCATION_SUFFIX));
  assert.equal(output.length, TOOL_OUTPUT_TEXT_CAP + TOOL_OUTPUT_TRUNCATION_SUFFIX.length);
});
