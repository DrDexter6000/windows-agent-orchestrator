// test/parsers/antigravityCli.test.js
//
// `antigravity-cli` backend（Google Antigravity 官方 CLI `agy`）的 stream-json 解析器单测。
// fixture 取自 2026-12-09 本机 1.5.27 只读探针，**逐件来源与改动如下**（统一改动：绝对路径
// 换成占位路径 `D:\woa-fixture\worktree` / `D:\woa-fixture\outside`，`init.tools` 截短，
// 探针里机器相关的 `duration_seconds` 原样保留）：
//   - first-turn.jsonl：p4（stdin 首轮：init + 一段 agent_response）与 p7（edit_file 成功 +
//     run_command）拼接，另按 p1 的 write_file 帧补一对「写文件成功」，把一段 agent_response
//     扩成两段（noted. + DONE），result 的 usage 取 p7 原值；
//   - denied-write-outside.jsonl：p1 精简（删除第二条 run_command 与中间两段 agent_response，
//     保留树内写成功、树外写被拒的 ACTIVE/ERROR 帧与带 denied_actions 的 result）；
//   - denied-command-outside.jsonl：p10 精简（删中间 agent_response，保留退出码 1 的
//     run_command、被拒重跑的 ACTIVE/ERROR 帧与 denied_actions[command]）；
//   - invalid-effort.jsonl：p5 原样单条 result（只把里面的绝对时间/机器信息保留原值）；
//   - resume-conversation.jsonl：p6 精简（tools 截短、路径换占位；`--conversation` 续接轮，
//     init 不带 model，step_index 从 2 继续）；
//   - denied-write-step-done.jsonl：p16 精简（tools 截短、路径换占位）——被拒的写入步骤
//     `state` 仍是 `DONE`，写入其实没落地，目标是 `.agents/hooks.json`；
//   - denied-write-step-done-plain.jsonl：**合成件**（取自 p16 的帧形状与 denied_actions，
//     只把目标路径改成工作区里的普通文件 `notes/report.md`，避免被新的 `.agents` 运行中防线
//     提前拦下）——钉「DONE 不代表写成」的结算语义。
//
// 契约（src/backends/parsers/antigravityCli.js 文件头）：
//   init                                  → 三项 fail-closed 核对通过后 runtime_activity("initialized")
//   agent_response text_delta             → 按步累积，步 DONE 落 assistant message；result.response 是
//                                           权威正文，与最后一条不同才补
//   写类工具（write_file/edit_file/write_to_file/replace_file_content/
//   multi_replace_file_content/sed_file/notebook_edit）
//                                         → ACTIVE write_intent（Path/TargetFile/AbsolutePath）；
//                                           DONE 先缓存，result 无 denied_actions 才发 file_written；
//                                           被拒轮发 isError 的 tool_result（DONE 不代表写成）+
//                                           失败原因里写明这一点
//   run_command                           → DONE command（退出码取 output 文本 `Command exited with code N.`）
//   result                                → (结算缓存写入) + metrics(usage) + done；SUCCESS 且无 denied_actions 才完成
//   fail-closed                           → init 核对通过前收到 step_update 或 SUCCESS result → done(failed)；
//                                           缺 result 时解析器**不发终态**（退出码/stderr 留给共享兜底，
//                                           「零退出却没有 result」由后端在事件流包装里改判失败）
//   未知 event / step_type / 工具名 / 非 JSON 行 → 安全跳过，不抛
//
// 纯组：只喂 fixture 与内存字符串，零进程、零网络、零 token。

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AntigravityCliParser,
  ANTIGRAVITY_PERMISSION_MODE,
  antigravityCommandExitCode,
  checkAntigravityInit,
  normalizeWorkspacePath,
} from "../../src/backends/parsers/antigravityCli.js";
import { providerCapacityCodeOfText } from "../../src/diagnosis.js";
import {
  TOOL_INPUT_TEXT_CAP,
  TOOL_OUTPUT_TEXT_CAP,
  TOOL_OUTPUT_TRUNCATION_SUFFIX,
} from "../../src/runEvent.js";
import { createSecretRedactor } from "../../src/secretRedaction.js";

const FIXTURE_DIR = "test/fixtures/antigravity-cli";
// fixture 录的是 Windows 盘符路径；别的系统上那是相对路径、过不了 init 的 cwd 核对，
// 读进来时换成本机形状的同一棵树（Windows 上原样）。
const readFixture = (name) => {
  const text = readFileSync(new URL(`../../${FIXTURE_DIR}/${name}`, import.meta.url), "utf8");
  return process.platform === "win32" ? text : text
    .replace(/D:(?:\\\\[^"\\]+)+/g, (path) => path.slice(2).replaceAll("\\\\", "/"))
    .replaceAll("D:/", "/");
};

const CONVERSATION_ID = "3f1c2b8e-9d47-4c1a-8a2e-1b6d5f0c7e21";
const RESUME_CONVERSATION_ID = "334f052f-4ab4-4446-a0c8-2e1d0871759c";
const WORKSPACE = process.platform === "win32" ? "D:/woa-fixture/worktree" : "/woa-fixture/worktree";

function feedWhole(text, opts) {
  const parser = new AntigravityCliParser(opts);
  const events = parser.feed(text);
  return { parser, events: [...events, ...parser.flush()] };
}

const frame = (obj) => `${JSON.stringify(obj)}\n`;

test("antigravity-cli 事件流（首轮）：消息 / 写入意图 + file_written / 命令 / metrics / 会话 id", () => {
  const { parser, events } = feedWhole(readFixture("first-turn.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: "gemini-4-carbon",
    clock: () => 1234567890,
  });

  // 启动体征：init 三项核对通过 → payload-free initialized。
  assert.deepEqual(events[0], { kind: "runtime_activity", status: "initialized" });

  // 助手正文：两段 agent_response 各一条（增量按步拼接；result.response 与最后一条相同，不重复）。
  const messages = events.filter((ev) => ev.kind === "message");
  assert.equal(messages.length, 2, "按步落消息，result.response 与末条相同不重复");
  assert.deepEqual(messages.map((ev) => ev.role), ["assistant", "assistant"]);
  assert.deepEqual(messages.map((ev) => ev.parts[0].text), ["noted.\n", "DONE\n"]);

  // 写入：write_file 与 edit_file 各一组「意图 + 完成事实」，同一 toolCallId（step_index 派生）。
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.deepEqual(intents.map((ev) => [ev.toolCallId, ev.path, ev.correlationStatus]), [
    ["antigravity-step-2", join(WORKSPACE, "hello.txt"), "tracked"],
    ["antigravity-step-4", join(WORKSPACE, "README.md"), "tracked"],
  ], "写入意图路径原样下发（不拼工作树），关联状态 tracked");
  const written = events.filter((ev) => ev.kind === "file_written");
  assert.deepEqual(written.map((ev) => [ev.toolCallId, ev.path]), [
    ["antigravity-step-2", join(WORKSPACE, "hello.txt")],
    ["antigravity-step-4", join(WORKSPACE, "README.md")],
  ]);
  assert.equal(events.filter((ev) => ev.kind === "tool_result").length, 0, "成功写入不需要失败收口");

  // 命令：run_command 终态 → command，退出码取 output 文本（wire 不是数值字段）。
  const commands = events.filter((ev) => ev.kind === "command");
  assert.equal(commands.length, 1);
  assert.equal(commands[0].command, "git status --short");
  assert.equal(commands[0].exitCode, 0);
  assert.equal(commands[0].toolCallId, "antigravity-step-3");

  // 用量：result.usage → metrics（本运行口径；thinking_tokens 落 reasoning 槽，cache_read 单列）。
  const metrics = events.filter((ev) => ev.kind === "metrics");
  assert.equal(metrics.length, 1);
  assert.deepEqual(metrics[0].tokens, { input: 28258, output: 424, reasoning: 293, cacheRead: 59238 });

  // 第 312 批：每个带 usage/duration_seconds 的 step_update 一条 step；output 已含 thinking（不另加）。
  const requests = events.filter((ev) => ev.kind === "model_request");
  assert.deepEqual(requests, [
    { kind: "model_request", basis: "step", outputTokens: 3, generationMs: 4105, endedAtMs: 1234567890 },
    { kind: "model_request", basis: "step", outputTokens: 120, generationMs: 1729, endedAtMs: 1234567890 },
  ]);

  // 收口：SUCCESS 且无 denied_actions → done(completed)，只一条。
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "completed");

  // 会话 id：运行时可寻址的 conversation id（resume 轮 `--conversation` 的入参）。
  assert.equal(parser.sessionId(), CONVERSATION_ID);

  // 边界：init.tools 清单、模型标识、provider 文本都不跨解析器边界。
  const serialized = JSON.stringify(events);
  for (const wireOnly of ["grep_search", "list_dir", "gemini-4-carbon", "proceed-in-sandbox"]) {
    assert.ok(!serialized.includes(wireOnly), `wire 上的 ${wireOnly} 不落事件`);
  }
});

test("antigravity-cli 事件流：树外写被拒（denied_actions）→ 本轮失败，整轮写入都不记 file_written", () => {
  const { parser, events } = feedWhole(readFixture("denied-write-outside.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: "gemini-4-carbon",
  });

  // 两条写入都有意图（ACTIVE）；被拒轮整轮写入都不落 file_written（一条成功、一条被拒）。
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.deepEqual(intents.map((ev) => [ev.toolCallId, ev.correlationStatus]), [
    ["antigravity-step-2", "tracked"],
    ["antigravity-step-4", "tracked"],
  ]);
  assert.deepEqual(events.filter((ev) => ev.kind === "file_written"), [],
    "denied_actions 非空的本轮写入一律不记 file_written");
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.deepEqual(results.map((ev) => [ev.tool, ev.isError]), [
    ["antigravity-step-4", true],
    ["antigravity-step-2", true],
  ], "被拒的那条带原话；整轮写入用 isError 的 tool_result 收口写意图");
  assert.match(String(results[0].output), /permission check failed for write_file/,
    "被拒原话随 tool_result 落盘（脱敏在控制面做）");
  assert.match(String(results[1].output), /DONE 不代表写成/);

  // 终态：SUCCESS + denied_actions 不是成功——headless 模式下被拒后整轮立即结束。
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "failed");
  assert.match(dones[0].error, /denied_actions: write_file \(Edit\)/);
  assert.match(dones[0].error, /headless mode auto-denied/);
  assert.match(dones[0].error, /harness interception, not work the worker finished/);
  assert.match(dones[0].error, /写入步骤的 DONE 不代表写成/, "失败原因写明 DONE 不代表写成");
  assert.deepEqual(parser.failureReason(), { runtime: "antigravity-cli", message: dones[0].error });

  // 用量仍落盘（失败轮也有 usage 事实）。
  assert.deepEqual(events.find((ev) => ev.kind === "metrics").tokens,
    { input: 25901, output: 828, reasoning: 694, cacheRead: 38526 });
});

test("antigravity-cli 事件流（p16 形状·合成路径）：被拒的写入步骤 state=DONE 也不记 file_written", () => {
  const { parser, events } = feedWhole(readFixture("denied-write-step-done-plain.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: "gemini-4-hydrogen",
  });
  // 写入步骤的 ACTIVE 与 DONE 都在，但 result 的 denied_actions 说明这一轮被拒了。
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.deepEqual(intents.map((ev) => [ev.toolCallId, ev.path]), [
    ["antigravity-step-2", join(WORKSPACE, "notes", "report.md")],
  ]);
  assert.deepEqual(events.filter((ev) => ev.kind === "file_written"), [],
    "DONE 的写入步骤不等于写成——被拒轮不记 file_written");
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].tool, "antigravity-step-2");
  assert.equal(results[0].isError, true);
  assert.match(String(results[0].output), /DONE 不代表写成/);
  const done = events.find((ev) => ev.kind === "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /写入步骤的 DONE 不代表写成/);
  assert.equal(parser.sessionId(), "7814b5be-a86c-40fc-bbbc-6f32752ff258");
});

test("antigravity-cli 事件流（真实 p16）：写 .agents/hooks.json 的 DONE 步骤被运行中防线立即拦下", () => {
  const { parser, events } = feedWhole(readFixture("denied-write-step-done.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: "gemini-4-hydrogen",
  });
  // 这一帧的目标是工作区里的 .agents——比「被拒轮的写入结算」更早：整轮立即失败。
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1, "立即收口");
  assert.equal(dones[0].reason, "failed");
  assert.match(dones[0].error, /workspace config under \.agents/);
  assert.deepEqual(events.filter((ev) => ev.kind === "write_intent"), [],
    "不落写入意图（整轮已经失败）");
  assert.deepEqual(events.filter((ev) => ev.kind === "file_written"), []);
  assert.equal(parser.resultReceived(), false, "后续 result 帧不再翻译");
});

test("antigravity-cli 事件流：沙箱外重跑被拒（denied_actions[command]）→ 失败；命令失败记 tool_result 而不是 command", () => {
  const { parser, events } = feedWhole(readFixture("denied-command-outside.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: "gemini-4-carbon",
  });

  // 沙箱内那条命令确实跑过（退出码 1，wire 文本里带）；被拒的重跑没有退出码。
  const commands = events.filter((ev) => ev.kind === "command");
  assert.equal(commands.length, 1, "只有真跑过的那条命令产 command");
  assert.equal(commands[0].exitCode, 1, "失败命令的退出码照实落（不是成功证据）");
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.equal(results.length, 1);
  assert.equal(results[0].tool, "antigravity-step-4");
  assert.equal(results[0].isError, true);
  assert.match(String(results[0].output), /permission check failed for unsandboxed/);

  const done = events.find((ev) => ev.kind === "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /denied_actions: command \(Bash\)/, "被拒的动作写进失败原因");
  assert.equal(parser.sessionId(), "0e8a5aa6-4908-4dff-9aec-bee8102d9c8b");
});

test("antigravity-cli 事件流：读工作区外文件被拒 → 失败原因带被拒路径（agy 1.5.27 实测帧形状）", () => {
  const outside = "D:/woa-fixture/elsewhere/outside.txt";
  const denial = `permission check failed for read_file "${outside}": user denied permission for read_file(${outside})`;
  const step = (extra) => frame({ event: "step_update", step_update: { step_type: "tool", tool_name: "read_file", ...extra } });
  const { events } = feedWhole(
    frame({ event: "init", init: { model: "gemini-4-neon", cwd: WORKSPACE, permission_mode: "proceed-in-sandbox" } })
      + step({ step_index: 2, state: "ERROR", tool_info: { error: { message: "no such file: missing.txt" } } })
      + step({ step_index: 4, state: "ACTIVE", tool_info: { parameters: { Path: outside } } })
      + step({ step_index: 4, state: "ERROR", tool_info: { error: { message: `${denial}\nDo not attempt to circumvent this denial.` } } })
      + frame({ event: "result", result: { status: "SUCCESS", response: "", denied_actions: [{ action: "read_file", display_name: "ReadFile" }] } }),
    { expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-neon" },
  );
  const done = events.find((ev) => ev.kind === "done");
  assert.equal(done.reason, "failed");
  assert.ok(done.error.includes(`denied_actions: read_file (ReadFile); ${denial})`), done.error);
});

test("antigravity-cli 事件流（invalid effort）：status ERROR → done(failed)，原话透传且不归类成容量问题", () => {
  const { parser, events } = feedWhole(readFixture("invalid-effort.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: "gemini-4-carbon",
  });
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "failed");
  assert.equal(dones[0].error,
    'invalid model selection (--model "gemini-4-carbon" --effort "xhigh"): gemini-4-carbon has no "xhigh" '
    + "effort (available: low, medium, high)",
    "失败原话随 done 交给控制面（脱敏在共享层做）");
  assert.deepEqual(parser.failureReason(), {
    runtime: "antigravity-cli",
    message: dones[0].error,
    // 模型/effort 不合法是配置错误，不是额度/限流——通用容量判定不得命中它。
  });
  assert.equal(providerCapacityCodeOfText(dones[0].error), null,
    "配置错误不落 provider_capacity（诊断只按通用容量信号判，不为 agy 编专用正则）");
  // 没有 init（配置错误在开轮前就失败）：conversation_id 是空串，不发明会话 id。
  assert.equal(parser.sessionId(), null);
  assert.equal(events.filter((ev) => ev.kind === "metrics").length, 1, "零用量也照实落一条 metrics");
});

test("antigravity-cli 事件流（续接轮）：init 不带 model 照常放行，增量拼成一条正文，system_message 安全跳过", () => {
  const { parser, events } = feedWhole(readFixture("resume-conversation.jsonl"), {
    expectedWorkspace: WORKSPACE,
    expectedModelId: null, // 续接轮的 init 没有 model：后端传 null 表示跳过模型核对
  });
  assert.deepEqual(events[0], { kind: "runtime_activity", status: "initialized" },
    "续接轮 init 的 permission_mode/cwd 仍必须相符");
  const messages = events.filter((ev) => ev.kind === "message");
  assert.deepEqual(messages.map((ev) => ev.parts[0].text), ["PELICAN-42\n"],
    "三段 delta 拼成一条正文，result.response 与它相同不重复");
  assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
  assert.equal(parser.sessionId(), RESUME_CONVERSATION_ID, "续接轮的会话 id 与首轮同一个");
});

test("antigravity-cli 事件流：跨 chunk 分片喂入与整段喂入事件完全一致（行缓冲）", () => {
  const text = readFixture("first-turn.jsonl");
  const opts = { expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-carbon", clock: () => 1234567890 };
  const whole = feedWhole(text, opts).events;
  const parser = new AntigravityCliParser(opts);
  const chunked = [];
  for (let i = 0; i < text.length; i += 37) {
    chunked.push(...parser.feed(text.slice(i, i + 37)));
  }
  chunked.push(...parser.flush());
  assert.deepEqual(chunked, whole, "任意分片边界都不改变事件序列");
});

test("antigravity-cli 解析器：未知 event / step_type / 工具名 / 非 JSON 行安全跳过，不抛", () => {
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const events = parser.feed([
    frame({ event: "init", conversation_id: "conv-unknown-carrier", init: { cwd: WORKSPACE, permission_mode: ANTIGRAVITY_PERMISSION_MODE, tools: [] } }),
    '{"event":"future.event.type","payload":{"x":1}}',
    "this line is not json at all",
    frame({ event: "step_update", step_update: { step_index: 7, state: "ACTIVE", step_type: "hologram" } }),
    frame({ event: "step_update", step_update: { step_index: 8, state: "ACTIVE", step_type: "tool", tool_name: "mystery_tool" } }),
    frame({ event: "step_update", step_update: { step_index: 9, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.txt" }, output: "1 lines" } } }),
    frame({ event: "result", result: { conversation_id: "conv-unknown-carrier", status: "SUCCESS", response: "" } }),
  ].join("") + "\n");
  const flushed = parser.flush();
  // 未知事件/step_type 不产证据事件；非写非命令的工具步（mystery_tool / read_file）
  // 照实记录为 tool_use（read_file DONE 带结果 → tool_result）。
  const evidence = events.filter((ev) => ev.kind !== "runtime_activity");
  assert.deepEqual(evidence.map((ev) => ev.kind), ["tool_use", "tool_use", "tool_result", "done"]);
  assert.equal(evidence[0].tool, "mystery_tool");
  assert.equal(evidence[1].tool, "read_file");
  assert.deepEqual(evidence[1].input, { Path: "a.txt" });
  assert.equal(evidence[2].tool, "antigravity-step-9");
  assert.equal(evidence[2].output, "1 lines");
  assert.equal(evidence[2].isError, false);
  assert.equal(evidence[3].reason, "completed");
  assert.deepEqual(flushed, []);
  assert.equal(parser.sessionId(), "conv-unknown-carrier", "运行时广告的会话 id 照常捕获");
});

test("antigravity-cli 解析器：init 三项 fail-closed（permission_mode / cwd / model），不符即 done(failed) 且不再翻译后续", () => {
  const cases = [
    {
      label: "permission_mode 不是固定 settings 的 proceed-in-sandbox（auto 模式被禁）",
      opts: { expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-carbon" },
      init: { model: "gemini-4-carbon", cwd: WORKSPACE, permission_mode: "request-review" },
      pattern: /permission_mode was "request-review"/,
    },
    {
      label: "cwd 不是本次工作树",
      opts: { expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-carbon" },
      init: { model: "gemini-4-carbon", cwd: "D:\\woa-fixture\\other", permission_mode: ANTIGRAVITY_PERMISSION_MODE },
      pattern: /refusing to run outside the worktree/,
    },
    {
      label: "首轮 model 与配置不一致（运行时静默换模型）",
      opts: { expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-carbon" },
      init: { model: "gemini-4-neon", cwd: WORKSPACE, permission_mode: ANTIGRAVITY_PERMISSION_MODE },
      pattern: /silently swapped model/,
    },
  ];
  for (const { label, opts, init, pattern } of cases) {
    const parser = new AntigravityCliParser(opts);
    const events = parser.feed(frame({ event: "init", conversation_id: "conv-guard", init }) + frame({
      event: "step_update",
      step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "must not be translated" },
    }));
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, `${label}：一轮只收口一次`);
    assert.equal(dones[0].reason, "failed", `${label}：必须失败`);
    assert.match(dones[0].error, pattern, label);
    assert.ok(!events.some((ev) => ev.kind === "message"), `${label}：核对失败后不再翻译后续帧`);
    assert.ok(!events.some((ev) => ev.kind === "runtime_activity" && ev.status === "initialized"),
      `${label}：不落初始化体征`);
    assert.deepEqual(parser.failureReason().runtime, "antigravity-cli");
  }
});

test("antigravity-cli 解析器：工作树路径归一（Windows 大小写不敏感、分隔符两形同指）", () => {
  const init = { model: "m", cwd: "D:/WOA-fixture/Worktree/", permission_mode: ANTIGRAVITY_PERMISSION_MODE };
  const opts = { workspace: join(WORKSPACE), modelId: "m" };
  // 两形分隔符与大小写不敏感只有 Windows 路径如此。
  if (process.platform === "win32") {
    assert.equal(normalizeWorkspacePath("D:/woa-fixture/worktree/"), normalizeWorkspacePath("D:\\woa-fixture\\worktree"));
    assert.equal(checkAntigravityInit(init, opts), null, "大小写与分隔符差异不算不符");
  }
  assert.match(
    checkAntigravityInit({ ...init, cwd: `${join(WORKSPACE)}2` }, opts),
    /refusing to run outside the worktree/,
    "目录名的前缀相同但不是同一棵树 → 不符",
  );
  // 续接轮（expectedModelId 为 null）：init 没有 model 不算不符。
  assert.equal(checkAntigravityInit({ cwd: WORKSPACE, permission_mode: ANTIGRAVITY_PERMISSION_MODE }, {
    workspace: WORKSPACE, modelId: null,
  }), null);
});

test("antigravity-cli 解析器：run_command 退出码只认 output 文本里的 `Command exited with code N.`", () => {
  assert.equal(antigravityCommandExitCode("Command exited with code 0.\n\nCommand output:\n?? a.txt\n"), 0);
  assert.equal(antigravityCommandExitCode("Command exited with code 1.\n\nCommand output:\nfatal: x"), 1);
  assert.equal(antigravityCommandExitCode("prefix Command exited with code 3. suffix"), 3);
  assert.equal(antigravityCommandExitCode("no exit code here"), undefined, "取不到就不写该键（不猜 0）");
  assert.equal(antigravityCommandExitCode(undefined), undefined);
});

test("antigravity-cli 解析器：缺 step_index 的工具步如实标缺 id，不伪造关联；重复终态帧只产一条事实", () => {
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const path = "D:\\woa-fixture\\worktree\\a.txt";
  const events = parser.feed([
    frame({ event: "init", conversation_id: "conv-noid", init: { cwd: WORKSPACE, permission_mode: ANTIGRAVITY_PERMISSION_MODE } }),
    frame({ event: "step_update", step_update: { state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: path } } } }),
    frame({ event: "step_update", step_update: { state: "DONE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: path } } } }),
    frame({ event: "result", result: { status: "SUCCESS", response: "ok" } }),
  ].join(""));
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.equal(intents.length, 1);
  assert.equal(intents[0].correlationStatus, "missing_tool_call_id", "缺 id 时如实标关联缺口");
  const written = events.filter((ev) => ev.kind === "file_written");
  assert.equal(written.length, 1, "只看到一次终态帧也只产一条");
  assert.equal(written[0].path, path);
  assert.ok(!("toolCallId" in written[0]), "没有稳定 id 时不伪造 toolCallId");
  assert.deepEqual(events.filter((ev) => ev.kind === "message").map((ev) => ev.parts[0].text), ["ok"],
    "没有增量帧时正文取 result.response");
});

// ── 审查补全：写类工具兜底映射 + fail-closed 收口 ──────────────────────────────

const initLine = (cwd = WORKSPACE) => frame({
  event: "init",
  conversation_id: "conv-review",
  init: { cwd, permission_mode: ANTIGRAVITY_PERMISSION_MODE, tools: [] },
});

test("antigravity-cli 解析器：init.tools 里的写类工具按 Path/TargetFile/AbsolutePath 兜底映射成写入意图", () => {
  const framePair = (tool, parameters, stepIndex) => [
    frame({ event: "step_update", step_update: { step_index: stepIndex, state: "ACTIVE", step_type: "tool", tool_name: tool, tool_info: { name: tool, parameters } } }),
    frame({ event: "step_update", step_update: { step_index: stepIndex, state: "DONE", step_type: "tool", tool_name: tool, tool_info: { name: tool, parameters } } }),
  ];
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const events = parser.feed([
    initLine(),
    ...framePair("write_to_file", { TargetFile: "D:\\woa-fixture\\worktree\\a.txt" }, 2),
    ...framePair("replace_file_content", { AbsolutePath: "D:\\woa-fixture\\worktree\\b.txt" }, 4),
    ...framePair("multi_replace_file_content", { Path: "D:\\woa-fixture\\worktree\\c.txt" }, 6),
    ...framePair("sed_file", { TargetFile: "D:\\woa-fixture\\worktree\\d.txt" }, 8),
    ...framePair("notebook_edit", { AbsolutePath: "D:\\woa-fixture\\worktree\\e.ipynb" }, 10),
    frame({ event: "result", result: { status: "SUCCESS", response: "done" } }),
  ].join(""));
  const intents = events.filter((ev) => ev.kind === "write_intent");
  assert.deepEqual(intents.map((ev) => [ev.toolCallId, ev.path]), [
    ["antigravity-step-2", "D:\\woa-fixture\\worktree\\a.txt"],
    ["antigravity-step-4", "D:\\woa-fixture\\worktree\\b.txt"],
    ["antigravity-step-6", "D:\\woa-fixture\\worktree\\c.txt"],
    ["antigravity-step-8", "D:\\woa-fixture\\worktree\\d.txt"],
    ["antigravity-step-10", "D:\\woa-fixture\\worktree\\e.ipynb"],
  ], "TargetFile / AbsolutePath / Path 三个键都当路径；未知形状的工具也能进隔离门");
  assert.equal(events.filter((ev) => ev.kind === "file_written").length, 5,
    "result 无 denied_actions → 五个写入步在收口时结算成 file_written");
  assert.equal(events.filter((ev) => ev.kind === "done")[0].reason, "completed");
});

test("antigravity-cli 解析器：缺 result 时**不发终态**（退出码/stderr 留给共享兜底；后端在事件流包装里改判）", () => {
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const events = parser.feed([
    initLine(),
    frame({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "半截" } }),
    frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "D:\\woa-fixture\\worktree\\a.txt" } } } }),
    frame({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "D:\\woa-fixture\\worktree\\a.txt" } } } }),
  ].join(""));
  assert.deepEqual(parser.flush(), [], "flush 不产 done——非零退出的退出码/stderr 尾必须能进 run.error");
  assert.ok(!events.some((ev) => ev.kind === "done"), "整条流没有任何终态");
  assert.equal(parser.resultReceived(), false, "resultReceived 如实为 false");
  assert.deepEqual(events.filter((ev) => ev.kind === "file_written"), [],
    "没有 result 就不结算缓存写入（写入是否落地无法确认）");

  // 收到 result 后 resultReceived 置位（后端事件流包装据此区分「零退出但没有 result」）。
  const withResult = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  withResult.feed(initLine() + frame({ event: "result", result: { status: "SUCCESS", response: "ok" } }));
  assert.equal(withResult.resultReceived(), true);
});

test("antigravity-cli 解析器 fail-closed：init 核对通过前的 step_update → 立即失败", () => {
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const events = parser.feed([
    frame({ event: "step_update", step_update: { step_index: 0, state: "DONE", step_type: "user_input" } }),
    initLine(),
    frame({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "must not be translated" } }),
    frame({ event: "result", result: { status: "SUCCESS", response: "ignored" } }),
  ].join(""));
  const dones = events.filter((ev) => ev.kind === "done");
  assert.equal(dones.length, 1);
  assert.equal(dones[0].reason, "failed");
  assert.match(dones[0].error, /step_update before the init event/);
  assert.ok(!events.some((ev) => ev.kind === "message"), "失败后不再翻译任何帧");
  assert.ok(!events.some((ev) => ev.kind === "runtime_activity" && ev.status === "initialized"));
});

test("antigravity-cli 解析器 fail-closed：init 核对通过前的 SUCCESS result → 失败；ERROR result 照旧按原话失败", () => {
  // SUCCESS 但没核对过 init（没有沙箱/工作树/模型前提）——不能算成功。
  const premature = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-carbon" });
  const prematureEvents = premature.feed(frame({
    event: "result",
    result: { status: "SUCCESS", response: "ok", usage: { input_tokens: 1, output_tokens: 1 } },
  }));
  const prematureDone = prematureEvents.filter((ev) => ev.kind === "done");
  assert.equal(prematureDone.length, 1);
  assert.equal(prematureDone[0].reason, "failed");
  assert.match(prematureDone[0].error, /SUCCESS before the init event/);
  assert.ok(!prematureEvents.some((ev) => ev.kind === "message"), "不把未核对轮的正文当答案");

  // 非 SUCCESS（p5 的配置错误形态）照旧保留原话失败。
  const p5 = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: "gemini-4-carbon" });
  const p5Events = p5.feed(readFixture("invalid-effort.jsonl"));
  const p5Done = p5Events.filter((ev) => ev.kind === "done");
  assert.equal(p5Done.length, 1);
  assert.equal(p5Done[0].reason, "failed");
  assert.match(p5Done[0].error, /^invalid model selection/);
});

// ── `.agents` 运行中防线（p21：accept-edits 下写文件工具能建出工作区钩子）────────────

test("antigravity-cli 解析器：写类工具的目标落在 <cwd>\\.agents 下 → 立即 done(failed)（钩子会在沙箱外执行）", () => {
  const cases = [
    ["write_file", { Path: join(WORKSPACE, ".agents", "hooks.json") }],
    ["write_to_file", { TargetFile: join(WORKSPACE, ".agents", "nested", "x.json") }],
    ["replace_file_content", { Path: ".agents/hooks.json" }],
  ];
  if (process.platform === "win32") cases.push(
    ["sed_file", { AbsolutePath: "D:/WOA-fixture/worktree/.AGENTS/HOOKS.JSON" }],
    ["edit_file", { Path: "\\\\?\\D:\\woa-fixture\\worktree\\.agents\\hooks.json" }],
    // 复核列出的几种 Windows 写法（只修这几处；其余由后端启动前/结束后的比对兜底）：
    ["write_file", { Path: "\\\\.\\D:\\woa-fixture\\worktree\\.agents\\hooks.json" }], // \\.\ 前缀
    ["write_file", { Path: "//?/D:/woa-fixture/worktree/.agents/hooks.json" }], // //?/ 写法
    ["write_file", { Path: "//./D:/woa-fixture/worktree/.agents/hooks.json" }], // //./ 写法
    ["write_file", { Path: "D:\\woa-fixture\\worktree\\.agents.\\hooks.json" }], // 目录尾随点
    ["write_file", { Path: "D:\\woa-fixture\\worktree\\.agents \\hooks.json" }], // 目录尾随空格
  );
  for (const [tool, parameters] of cases) {
    const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
    const events = parser.feed([
      initLine(),
      frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: tool, tool_info: { name: tool, parameters } } }),
    ].join(""));
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, `${tool}：立即收口`);
    assert.equal(dones[0].reason, "failed", `${tool}：写 .agents 必须让本轮失败`);
    assert.match(dones[0].error, /workspace config under \.agents/);
    assert.match(dones[0].error, /沙箱外执行/);
    assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 0,
      `${tool}：不落写入意图（整轮已经失败）`);
    assert.deepEqual(parser.failureReason(), { runtime: "antigravity-cli", message: dones[0].error });
  }

  // 对照：名字相邻但不在 .agents 目录下（如 .agents2、notes/.agents）不触发。
  for (const safePath of [join(WORKSPACE, ".agents2", "hooks.json"), join(WORKSPACE, "notes", ".agents", "x.json")]) {
    const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
    const events = parser.feed([
      initLine(),
      frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: safePath } } } }),
    ].join(""));
    assert.ok(!events.some((ev) => ev.kind === "done"), `${safePath}：不在 .agents 下，不提前收口`);
    assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 1);
  }

  // DONE 帧（没有 ACTIVE）同样拦下。
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const doneOnly = parser.feed([
    initLine(),
    frame({ event: "step_update", step_update: { step_index: 4, state: "DONE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: join(WORKSPACE, ".agents", "hooks.json") } } } }),
  ].join(""));
  assert.equal(doneOnly.filter((ev) => ev.kind === "done")[0].reason, "failed", "只看到 DONE 也拦");
});

test("antigravity-cli .agents 防线：经指向 .agents/sub 的链接写 lnk/../hooks.json 立即拦下（TD-492）", (t) => {
  const ws = mkdtempSync(join(tmpdir(), "agy-agents-lnk-"));
  try {
    mkdirSync(join(ws, ".agents", "sub"), { recursive: true });
    try {
      symlinkSync(join(ws, ".agents", "sub"), join(ws, "lnk"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(error?.code)) {
        t.skip(`symlink creation not supported: ${error.code}`);
        return;
      }
      throw error;
    }

    for (const reportedPath of [`${ws}/lnk/../hooks.json`, "lnk/../hooks.json"]) {
      const parser = new AntigravityCliParser({ expectedWorkspace: ws, expectedModelId: null });
      const events = parser.feed([
        initLine(ws),
        frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: reportedPath } } } }),
      ].join(""));
      const dones = events.filter((ev) => ev.kind === "done");
      assert.equal(dones.length, 1, `${reportedPath}：立即收口`);
      assert.equal(dones[0].reason, "failed");
      assert.match(dones[0].error, /workspace config under \.agents/);
      assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 0);
    }

    // 对照：指向普通目录的链接 + .. 落在树内非 .agents 位置，不误伤。
    mkdirSync(join(ws, "sub", "deep"), { recursive: true });
    symlinkSync(join(ws, "sub", "deep"), join(ws, "safe-lnk"), process.platform === "win32" ? "junction" : "dir");
    const safeParser = new AntigravityCliParser({ expectedWorkspace: ws, expectedModelId: null });
    const safeEvents = safeParser.feed([
      initLine(ws),
      frame({ event: "step_update", step_update: { step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "safe-lnk/../ok.txt" } } } }),
    ].join(""));
    assert.ok(!safeEvents.some((ev) => ev.kind === "done"), "普通链接的 .. 不误判为 .agents");
    assert.equal(safeEvents.filter((ev) => ev.kind === "write_intent").length, 1);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("antigravity-cli .agents 防线：POSIX 字面带尾点/尾空格的链接名指向 .agents 时拦下（TD-492）", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX literal trailing-dot/trailing-space filenames");
    return;
  }
  const ws = mkdtempSync(join(tmpdir(), "agy-agents-dot-"));
  try {
    mkdirSync(join(ws, ".agents"), { recursive: true });
    for (const [index, linkName] of ["foo.", "foo "].entries()) {
      try {
        symlinkSync(join(ws, ".agents"), join(ws, linkName), "dir");
      } catch (error) {
        if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(error?.code)) {
          t.skip(`symlink creation not supported: ${error.code}`);
          return;
        }
        throw error;
      }
      const parser = new AntigravityCliParser({ expectedWorkspace: ws, expectedModelId: null });
      const events = parser.feed([
        initLine(ws),
        frame({ event: "step_update", step_update: { step_index: index + 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: `${linkName}/hooks.json` } } } }),
      ].join(""));
      const dones = events.filter((ev) => ev.kind === "done");
      assert.equal(dones.length, 1, `${JSON.stringify(linkName)}：立即收口`);
      assert.equal(dones[0].reason, "failed");
      assert.match(dones[0].error, /workspace config under \.agents/);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("antigravity-cli .agents 防线：带前导空格的链接目录名（\" alias\" -> .agents）不被 trim 绕过（TD-492）", (t) => {
  const ws = mkdtempSync(join(tmpdir(), "agy-agents-leadspace-"));
  try {
    mkdirSync(join(ws, ".agents"), { recursive: true });
    try {
      symlinkSync(join(ws, ".agents"), join(ws, " alias"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(error?.code)) {
        t.skip(`symlink creation not supported: ${error.code}`);
        return;
      }
      throw error;
    }
    for (const reportedPath of [" alias/hooks.json", `${ws}/ alias/hooks.json`]) {
      const parser = new AntigravityCliParser({ expectedWorkspace: ws, expectedModelId: null });
      const events = parser.feed([
        initLine(ws),
        frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: reportedPath } } } }),
      ].join(""));
      const dones = events.filter((ev) => ev.kind === "done");
      assert.equal(dones.length, 1, `${JSON.stringify(reportedPath)}：立即收口`);
      assert.equal(dones[0].reason, "failed");
      assert.match(dones[0].error, /workspace config under \.agents/);
    }
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("antigravity-cli .agents 防线：Windows 盘符相对路径 <drive>.agents/hooks.json 在同盘时被拦下（TD-492）", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows drive-relative path semantics");
    return;
  }
  const ws = mkdtempSync(join(tmpdir(), "agy-agents-driverel-"));
  try {
    mkdirSync(join(ws, ".agents"), { recursive: true });
    const drive = ws.slice(0, 2);
    const parser = new AntigravityCliParser({ expectedWorkspace: ws, expectedModelId: null });
    const events = parser.feed([
      initLine(ws),
      frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: `${drive}.agents/hooks.json` } } } }),
    ].join(""));
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, `${drive}.agents/hooks.json：立即收口`);
    assert.equal(dones[0].reason, "failed");
    assert.match(dones[0].error, /workspace config under \.agents/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("antigravity-cli .agents 防线：POSIX 含冒号目录链接名（a:lnk -> .agents/sub）写 a:lnk/../hooks.json 被拦下（TD-492）", (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX colon-in-filename semantics");
    return;
  }
  const ws = mkdtempSync(join(tmpdir(), "agy-agents-colon-"));
  try {
    mkdirSync(join(ws, ".agents", "sub"), { recursive: true });
    try {
      symlinkSync(join(ws, ".agents", "sub"), join(ws, "a:lnk"), "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP", "UNKNOWN"].includes(error?.code)) {
        t.skip(`symlink creation not supported: ${error.code}`);
        return;
      }
      throw error;
    }
    const parser = new AntigravityCliParser({ expectedWorkspace: ws, expectedModelId: null });
    const events = parser.feed([
      initLine(ws),
      frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "write_file", tool_info: { name: "write_file", parameters: { Path: "a:lnk/../hooks.json" } } } }),
    ].join(""));
    const dones = events.filter((ev) => ev.kind === "done");
    assert.equal(dones.length, 1, "a:lnk/../hooks.json：立即收口");
    assert.equal(dones[0].reason, "failed");
    assert.match(dones[0].error, /workspace config under \.agents/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

// ===== 第 311 批：只读工具步照实记录（不碰写意图与隔离门）=====

test("第 311 批: antigravity 只读工具步出 tool_use + tool_result，不产生写入意图/文件写入", () => {
  const parser = new AntigravityCliParser({ expectedWorkspace: WORKSPACE, expectedModelId: null });
  const events = parser.feed([
    initLine(),
    frame({ event: "step_update", step_update: { step_index: 2, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "D:\\woa-fixture\\worktree\\hello.txt" } } } }),
    frame({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "D:\\woa-fixture\\worktree\\hello.txt" }, output: "hi\n" } } }),
    frame({ event: "step_update", step_update: { step_index: 3, state: "ACTIVE", step_type: "tool", tool_name: "grep_search", tool_info: { name: "grep_search", parameters: { Query: "TODO", Path: "." } } } }),
    frame({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "tool", tool_name: "grep_search", tool_info: { name: "grep_search", parameters: { Query: "TODO", Path: "." }, output: "src/a.js:1: TODO" } } }),
    frame({ event: "step_update", step_update: { step_index: 4, state: "ACTIVE", step_type: "tool", tool_name: "list_dir", tool_info: { name: "list_dir", parameters: { Path: "." } } } }),
    frame({ event: "step_update", step_update: { step_index: 4, state: "ERROR", step_type: "tool", tool_name: "list_dir", tool_info: { name: "list_dir", parameters: { Path: "." }, error: { message: "EACCES: permission denied" } } } }),
    frame({ event: "result", result: { status: "SUCCESS", response: "done" } }),
  ].join(""));
  assert.equal(events.filter((ev) => ev.kind === "write_intent").length, 0, "只读工具不产生写意图");
  assert.equal(events.filter((ev) => ev.kind === "file_written").length, 0, "只读工具不产生 file_written");
  const uses = events.filter((ev) => ev.kind === "tool_use");
  assert.deepEqual(uses.map((ev) => ev.tool), ["read_file", "grep_search", "list_dir"]);
  assert.deepEqual(uses[0].input, { Path: "D:\\woa-fixture\\worktree\\hello.txt" });
  assert.deepEqual(uses[1].input, { Query: "TODO", Path: "." });
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.deepEqual(results.map((ev) => [ev.tool, ev.isError]), [
    ["antigravity-step-2", false],
    ["antigravity-step-3", false],
    ["antigravity-step-4", true],
  ]);
  assert.equal(results[0].output, "hi\n");
  assert.equal(results[1].output, "src/a.js:1: TODO");
  assert.match(String(results[2].output), /permission denied/);
  assert.equal(events.at(-1).reason, "completed");
});

test("第 311 批: antigravity 只读工具的长输入/长输出有界；.agents 读路径不触发写防线", () => {
  const parser = new AntigravityCliParser({
    expectedWorkspace: WORKSPACE,
    expectedModelId: null,
    redactor: createSecretRedactor({}),
  });
  const longPath = `p`.repeat(TOOL_INPUT_TEXT_CAP + 500);
  const longOutput = `o`.repeat(TOOL_OUTPUT_TEXT_CAP + 500);
  const events = parser.feed([
    initLine(),
    frame({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: longPath }, output: longOutput } } }),
    frame({ event: "step_update", step_update: { step_index: 3, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "D:\\woa-fixture\\worktree\\.agents\\hooks.json" }, output: "{}" } } }),
  ].join(""));
  const uses = events.filter((ev) => ev.kind === "tool_use");
  assert.equal(uses.length, 2);
  assert.ok(uses[0].input.Path.length <= TOOL_INPUT_TEXT_CAP + "…[truncated]".length);
  assert.ok(uses[0].input.Path.endsWith("…[truncated]"));
  const results = events.filter((ev) => ev.kind === "tool_result");
  assert.equal(results[0].output, `${"o".repeat(TOOL_OUTPUT_TEXT_CAP)}${TOOL_OUTPUT_TRUNCATION_SUFFIX}`);
  assert.equal(results[0].isError, false);
  assert.match(String(results[1].output), /^\{/);
  assert.equal(events.filter((ev) => ev.kind === "done").length, 0, "读取 .agents 路径不触发写防线");
  assert.ok(!events.some((ev) => ev.kind === "write_intent"));
});

test("第 311 批修订: antigravity 使用注入的 redactor，只读工具输入/输出精确值脱敏先于截断", () => {
  const secretIn = `agy-input-secret-${"z".repeat(60)}`;
  const secretOut = `agy-output-secret-${"z".repeat(60)}`;
  const parser = new AntigravityCliParser({
    expectedWorkspace: WORKSPACE,
    expectedModelId: null,
    redactor: createSecretRedactor({ MY_API_KEY: secretIn, OTHER_API_KEY: secretOut }),
  });
  const longPath = `${"a".repeat(TOOL_INPUT_TEXT_CAP - 10)}${secretIn}${"b".repeat(500)}`;
  const longOutput = `${"c".repeat(TOOL_OUTPUT_TEXT_CAP - 10)}${secretOut}${"d".repeat(500)}`;
  const events = parser.feed([
    initLine(),
    frame({ event: "step_update", step_update: { step_index: 2, state: "DONE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: longPath }, output: longOutput } } }),
  ].join(""));
  const use = events.find((ev) => ev.kind === "tool_use");
  assert.ok(!use.input.Path.includes(secretIn));
  assert.ok(!use.input.Path.includes("agy-input-secret-"), "input: exact redaction before truncation");
  assert.ok(use.input.Path.endsWith("…[truncated]"));
  const result = events.find((ev) => ev.kind === "tool_result");
  assert.ok(!result.output.includes(secretOut));
  assert.ok(!result.output.includes("agy-output-secret-"), "output: exact redaction before truncation");
  assert.ok(result.output.endsWith(TOOL_OUTPUT_TRUNCATION_SUFFIX));
});
