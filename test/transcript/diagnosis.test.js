// diagnosis.test.js
//
// M8-3：故障诊断（🔵 工具起草域——给证据，不给处方）。
//
// 设计契约（铁律）：diagnoseFailure 只输出【事实证据】，绝不输出【建议/处方】。
// 处方权（retry/换 worker/接管/放弃）全在 Lead。诊断函数的"不输出建议"由测试硬约束：
//   - 返回结构无 recommendation 字段
//   - 任何字符串字段不得含 建议/应该/建议重试/换worker 等措辞
//
// 分类（只给证据，按信号归类；不强归类则归 unknown）：
//   provider_auth  — 401/身份验证失败/unauthor/auth fail
//   timeout        — run.timed_out 事件 / 等待超时
//   scorecard_fail — run.error phase:scorecard / scorecard.checked passed:false
//   budget         — run.state_change reason:budget_exceeded
//   crash          — run.error phase:spawn/spawn_fail / backend error 无 done
//   aborted_manual — run.aborted 事件（reason:user/SIGINT）
//   unknown        — 信号不足以归类

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  diagnoseFailure,
  providerCapacityCodeOfText,
  DIAGNOSIS_CATEGORIES,
  DIAGNOSIS_CODES,
  isValidDiagnosisCode,
  PROVIDER_DIAGNOSIS_CODES,
  PROVIDER_CAPACITY_DIAGNOSIS_CODES,
  PROVIDER_POLICY_DIAGNOSIS_CODES,
  NO_EFFECT_DIAGNOSIS_CODES,
  DISPATCH_RESOLUTION_DIAGNOSIS_CODES,
  READ_ONLY_WORKTREE_DIAGNOSIS_CODES,
  READ_ONLY_WORKTREE_REQUIRED_MESSAGE,
  ISOLATION_DESTINATIONS,
  ISOLATION_DISPLAY_PATH_MAX_CHARS,
  ISOLATION_VIOLATION_REASONS,
  ISOLATION_PHYSICAL_ERROR_CODES,
  isolationDisplayPath,
  isolationViolationDetail,
  projectIsolationViolation,
} from "../../src/diagnosis.js";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import { createSecretRedactor } from "../../src/secretRedaction.js";

// ---------------------------------------------------------------------------
// 分类准确性（给证据）
// ---------------------------------------------------------------------------

test("M8-3: 401 transcript → 诊断为 provider_auth + 引用具体事件", () => {
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.error", phase: "wait", error: "provider error [401]: 身份验证失败", ts: "2026-06-26T10:00:05.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "provider_auth");
  assert.ok(Array.isArray(d.evidence), "必须有 evidence 数组");
  assert.ok(d.evidence.length > 0, "至少一条证据");
  // 证据引用具体事件（含事件类型 + 事实描述）
  const ev0 = d.evidence[0];
  assert.ok(ev0.eventType, "证据应含 eventType 指向源事件");
  assert.ok(ev0.fact, "证据应含 fact 描述具体事实");
});

test("M8-3: 超时 transcript → timeout + 引用 timed_out 事件", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.timed_out", backendSessionId: "ses1", ts: "2026-06-26T10:02:00.000Z" },
    { type: "run.state_change", from: "running", to: "timed_out", reason: "timeout", ts: "2026-06-26T10:02:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "timeout");
  assert.ok(d.evidence.some((e) => e.eventType === "run.timed_out"), "应引用 run.timed_out 事件");
});

test("M8-3: scorecard_fail → 列出失败的 check name", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "scorecard.checked", passed: false, checks: [
      { name: "hasDoneEvent", passed: true },
      { name: "hasEvidence", passed: false, detail: "no evidence" },
      { name: "commandsPassed", passed: false, detail: "npm test not run" },
    ], ts: "2026-06-26T10:01:00.000Z" },
    { type: "run.error", phase: "scorecard", detail: "hasEvidence: no evidence; commandsPassed: npm test not run", ts: "2026-06-26T10:01:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "scorecard_failed", ts: "2026-06-26T10:01:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "scorecard_fail");
  // 证据应列出失败的 check name
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /hasEvidence/, "应指出 hasEvidence 失败");
  assert.match(joined, /commandsPassed/, "应指出 commandsPassed 失败");
});

test("M8-3: budget_exceeded → budget 类别", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "budget_exceeded", ts: "2026-06-26T10:01:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "budget");
});

test("M8-3: aborted (user/SIGINT) → aborted_manual", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.aborted", reason: "user", ts: "2026-06-26T10:00:30.000Z" },
    { type: "run.state_change", to: "aborted", reason: "user", ts: "2026-06-26T10:00:30.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "aborted_manual");
});

test("TD-55 legacy: aborted state_change 后又出现 failed state_change（旧双终态 transcript）→ 仍识别 aborted_manual", () => {
  // 旧 transcript 兼容：历史 race 留下的双终态（aborted 先 claim 成功，failed 后被 race 写入）。
  // 这种 transcript 只会从 TD-99 之前的历史 race 产生（新写入受 first-terminal-wins 约束，
  // 不会产生双终态）。
  // 窄兼容规则：有 stop_requested/aborted 证据 + >=2 条 terminal state_change + 第一条是 aborted
  // + 无 state_change_rejected → 按 legacy aborted_manual 解释（aborted 是真正意图）。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.stop_requested", backendSessionId: "proc_123", reason: "user", ts: "2026-06-26T10:00:01.000Z" },
    { type: "run.state_change", from: "submitted", to: "aborted", reason: "stop_requested", ts: "2026-06-26T10:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 143", ts: "2026-06-26T10:00:02.000Z" },
    { type: "run.state_change", from: "aborted", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:02.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "aborted_manual", "旧双终态（aborted 先赢被 race 覆盖）legacy 兼容归 aborted_manual");
});

test("TD-99 新世界: failed 先赢，随后 stop_requested + aborted rejected → 不归 aborted_manual", () => {
  // failed 先 claim 成功，stop 的 aborted 被 transitionState 拒绝。
  // findState=failed（aborted 的 state_change 没写成），迟到的 stop_requested 不抢分类。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 143", ts: "2026-06-26T10:00:02.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:02.000Z" },
    { type: "run.stop_requested", backendSessionId: "proc_123", reason: "user", ts: "2026-06-26T10:00:03.000Z" },
    { type: "run.state_change_rejected", attemptedTo: "aborted", attemptedReason: "stop_requested", existingTerminal: "failed", reason: "first_terminal_wins", ts: "2026-06-26T10:00:03.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash", "failed 已赢，迟到的 stop_requested 不抢分类（exit 143 → crash）");
});

test("TD-99 新世界: aborted 先赢，随后 failed rejected → aborted_manual", () => {
  // aborted 先 claim 成功，waitForCompletion 的 failed 被 rejected。
  // findState=aborted，归 aborted_manual。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.stop_requested", backendSessionId: "proc_123", reason: "user", ts: "2026-06-26T10:00:01.000Z" },
    { type: "run.state_change", from: "submitted", to: "aborted", reason: "stop_requested", ts: "2026-06-26T10:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 143", ts: "2026-06-26T10:00:02.000Z" },
    { type: "run.state_change_rejected", attemptedTo: "failed", attemptedReason: "backend_error", existingTerminal: "aborted", reason: "first_terminal_wins", ts: "2026-06-26T10:00:02.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "aborted_manual", "aborted 先赢，归 aborted_manual");
  assert.ok(d.evidence.some((e) => e.eventType === "run.stop_requested" || e.eventType === "run.state_change"));
});

test("M8-3: spawn 阶段崩溃 → crash", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.error", phase: "spawn", error: "ENOENT: claude not found", ts: "2026-06-26T10:00:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash");
});

test("TD-360: 启动阶段 run.error 的 error 不是字符串 → 不抛错，证据写“未提供详情”", () => {
  // toString 为 null 的形状在模板字符串插值时抛 TypeError；结构化对象则显示 [object Object]。
  for (const [label, error] of [
    ["error 对象", { code: "spawn_failed", message: "no binary" }],
    ["toString 为 null", { toString: null }],
    ["error 缺失", undefined],
  ]) {
    const events = [
      { type: "run.state_change", to: "running", reason: "start", ts: "2026-10-14T09:00:00.000Z" },
      { type: "run.error", phase: "spawn", error, ts: "2026-10-14T09:00:01.000Z" },
      { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-14T09:00:01.000Z" },
    ];
    const d = diagnoseFailure(events);
    assert.equal(d.category, "crash", `${label}：仍按启动阶段失败归 crash`);
    assert.equal(d.evidence[0].fact, "启动阶段失败（phase=spawn）：未提供详情",
      `${label}：非字符串不回显、不抛错`);
    assert.doesNotMatch(d.evidence[0].fact, /\[object Object\]/, `${label}：不出现 [object Object]`);
  }
});

// ---------------------------------------------------------------------------
// C（按 B 冒烟发现扩充）：真实 transcript 暴露的两个诊断盲区
//
// 1) 进程被信号杀死（exit code 143 = SIGTERM 等）→ 此前漏到 unknown。
//    真实例：run.error phase:wait error:"process exited with code 143"。
// 2) 配置冲突（API key 与 claude.ai 登录打架）→ 此前被宽泛 AUTH_SIGNAL 误判为
//    provider_auth。真实例："connectors are disabled because ANTHROPIC_API_KEY...
//    takes precedence"。这不是 401 认证失败，是配置层冲突。
// ---------------------------------------------------------------------------

test("C1: 进程被信号杀死（exit code 143 = SIGTERM）→ crash（非 unknown）", () => {
  // B 冒烟真实样本：run_20260626105147208ba1qxf
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-06-26T10:51:47.213Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 143", ts: "2026-06-26T10:51:48.375Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:51:48.376Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash", "进程被信号杀死（非 0 退出码）应归 crash，非 unknown");
  assert.ok(d.evidence.length > 0, "应有证据");
  assert.match(d.evidence[0].fact, /143|exit|signal|SIGTERM/i, "证据应陈述退出码/信号事实");
});

test("TD-180: 进程退出前零 worker 事件 → crash 另列一条观察事实（只陈述事实，不给处方）", () => {
  // 真实样本形状：run_20261012123408529e9ri5d（会话建立 13.7s 后退出码 1，零 run.event）
  const events = [
    { type: "session.created", backend: "process", backendSessionId: "proc_36288", ts: "2026-10-12T12:34:18.034Z" },
    { type: "run.submitted", ts: "2026-10-12T12:34:18.038Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1; stderr: Reading additional input from stdin...", ts: "2026-10-12T12:34:31.743Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-12T12:34:31.746Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash");
  assert.equal(d.evidence.length, 2);
  assert.match(d.evidence[1].fact, /^进程退出前未观察到任何 worker 事件（会话建立后 14s 退出）；未观察到事件不等于没有副作用/);
  assert.doesNotMatch(JSON.stringify(d), /建议|应该|重试|重派|安全/, "只陈述观察到的事实");

  // 已有 worker 事件的退出不附这条（那不是"还没开始"）
  const withActivity = [
    ...events.slice(0, 2),
    { type: "run.event", kind: "thinking", ts: "2026-10-12T12:34:20.000Z" },
    ...events.slice(2),
  ];
  assert.equal(diagnoseFailure(withActivity).evidence.length, 1);
  // 退出之后才落盘的 worker 事件不抹掉这条事实（判据只看退出事件之前）
  const lateEvent = [...events, { type: "run.event", kind: "thinking", ts: "2026-10-12T12:34:40.000Z" }];
  assert.equal(diagnoseFailure(lateEvent).evidence.length, 2);
  // 时间戳缺席时不编造存活时长
  const noTs = events.map(({ ts, ...rest }) => rest);
  assert.match(diagnoseFailure(noTs).evidence[1].fact, /^进程退出前未观察到任何 worker 事件；/);
});

test("codex 自报额度原话进终态 run.error → provider_capacity / quota_exhausted（非 crash）", () => {
  // 后端把解析器记下的原话拼进退出报错：run.error(phase:wait) =
  // "process exited with code N; codex: <原话>[; stderr: <常规提示>]"。
  // 终态额度规则先于 crash 判——原话进了终局错误，诊断就不再只报 crash。
  const runId = "run_codex_quota";
  const events = [
    { type: "session.created", backend: "process", backendSessionId: "proc_36288", runId, ts: "2026-10-15T01:38:00.000Z" },
    { type: "run.submitted", runId, ts: "2026-10-15T01:38:00.004Z" },
    {
      type: "run.error",
      phase: "wait",
      runId,
      ts: "2026-10-15T01:38:12.000Z",
      error: "process exited with code 1; codex: You've hit your usage limit. Try again at 1:38 AM.;"
        + " stderr: Reading additional input from stdin...",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T01:38:12.003Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_capacity", "终局错误里是用量到顶原话 → provider_capacity");
  assert.equal(d.code, "quota_exhausted");
  assert.ok(d.evidence.some((e) => e.eventType === "run.error" && /quota_exhausted/.test(e.fact)));
  // 同一形状没有原话（只有常规 stderr）时照旧是 crash——证明分类由原话决定。
  const withoutReason = [
    ...events.slice(0, 2),
    {
      type: "run.error",
      phase: "wait",
      runId,
      ts: "2026-10-15T01:38:12.000Z",
      error: "process exited with code 1; stderr: Reading additional input from stdin...",
    },
    ...events.slice(3),
  ];
  assert.equal(diagnoseFailure(withoutReason, runId).category, "crash");
});

// 第 242a 批：claude-code 撞上 Anthropic 服务端过载（12-07 实测原话
// `API Error: 529 {"type":"error","error":{"type":"overloaded_error",
// "message":"Overloaded"}}`）时，诊断要归 provider_capacity / overloaded——不能
// 落到 evidence_passed_backend_failed（"任务可能做对了"，把上游过载说成服务真相）。
test("第 242a 批：API Error: 529 + overloaded_error 的真实转录片段 → provider_capacity / overloaded", () => {
  const runId = "run_20261207095552999overl";
  const apiError = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  const events = [
    { type: "run.submitted", runId, agentId: "sol", ts: "2026-12-07T09:54:00.000Z" },
    { type: "run.state_change", from: "pending", to: "running", runId, agentId: "sol", ts: "2026-12-07T09:54:01.000Z" },
    {
      type: "run.event", kind: "message", role: "assistant", runId, agentId: "sol",
      parts: [{ type: "text", text: "我先读一下任务书并核对交付提交。" }], ts: "2026-12-07T09:54:40.000Z",
    },
    {
      type: "run.event", kind: "message", role: "assistant", runId, agentId: "sol",
      parts: [{ type: "text", text: apiError }], ts: "2026-12-07T09:55:52.000Z",
    },
    { type: "run.error", phase: "wait", error: apiError, runId, agentId: "sol", ts: "2026-12-07T09:55:53.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", runId, agentId: "sol", ts: "2026-12-07T09:55:53.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_capacity", "服务端过载是 provider_capacity，不是 evidence_passed_backend_failed");
  assert.equal(d.code, "overloaded");
  assert.ok(d.evidence.some((e) => /overloaded/.test(e.fact)), "证据点名 overloaded（闭集码），不回显原文");
  // 三种过载写法都认（Anthropic 状态码 + 标签 / 529 Overloaded / overloaded_error）。
  for (const error of [
    "API Error: 529",
    'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}',
    "request failed: 529 Overloaded",
    "upstream said overloaded_error",
    "Selected model is at capacity.",
  ]) {
    const variant = events.map((e) => (e.type === "run.error" ? { ...e, error } : e));
    assert.equal(diagnoseFailure(variant, runId).code, "overloaded", error);
  }
  // 本地磁盘额度不是上游过载（沿用本地资源额度守卫）。
  const local = events.map((e) => (e.type === "run.error" ? { ...e, error: "model cache: disk quota exceeded" } : e));
  assert.notEqual(diagnoseFailure(local, runId).category, "provider_capacity");
});

test("C1: 进程 exit code 1（通用非 0）→ 仍 crash（不归 unknown）", () => {
  // 非 0 退出码都算 crash 候选（OOM/被杀/异常退出），但纯 401 仍优先 provider_auth
  const events = [
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-06-26T10:00:01.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash");
});

// ---------------------------------------------------------------------------
// TD-74：provider 流式中断（provider_disconnect）诊断类
//
// 真实样本 run_2026062818401405116u1yd（coder_hq/GLM-5.2）：worker 正常思考 23s
// 静默后进程 exit 1，claude-code 从未发 result（metrics=0）。属 provider 网关流式
// 中断，非 runtime 真崩。判据（保守，全部满足才贴，否则落回 crash）：
//   ① state=failed；② exitCrash/backend_error 终态；③ 死前 last run.event 距 run.error
//   ≥120s 静默；④ 死前 ≥3 条 run.event；⑤ 无 run.completed。
// Lead 定的参数：静默阈值 120s、≥3 正常事件、保守（宁漏贴勿误贴）。
// ---------------------------------------------------------------------------

test("TD-74: worker 活跃后静默≥120s 退出 → provider_disconnect（非 crash）", () => {
  // 模拟真实样本：死前多条 run.event（正常干活）+ 末段静默 121s + exit 1
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-06-28T18:40:00.000Z" },
    { type: "run.state_change", to: "running", ts: "2026-06-28T18:40:01.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [], ts: "2026-06-28T18:41:00.000Z" },
    { type: "run.event", kind: "command", command: "ls", ts: "2026-06-28T18:42:00.000Z" },
    { type: "run.event", kind: "command", command: "grep x", ts: "2026-06-28T18:42:30.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [], ts: "2026-06-28T18:42:31.000Z" }, // 末次心跳
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-06-28T18:44:32.000Z" }, // 121s 后
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-28T18:44:32.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "provider_disconnect", "静默≥120s + 死前≥3 事件 → provider 流式中断，非 crash");
  assert.ok(d.evidence.length >= 2, "应给足证据（lastActivityTs/静默秒数/事件数/error）");
  assert.ok(!JSON.stringify(d.evidence).match(/重派|retry|建议/), "证据不得含处方（守 diagnosis 铁律）");
});

test("TD-74 回归: 死前活动密集（静默<120s）→ 仍 crash（不误判 provider_disconnect）", () => {
  // exit 1 但死前 10s 还在跳 → 真崩，不是流式中断
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-06-28T18:40:00.000Z" },
    { type: "run.event", kind: "command", command: "ls", ts: "2026-06-28T18:40:01.000Z" },
    { type: "run.event", kind: "command", command: "ls", ts: "2026-06-28T18:40:02.000Z" },
    { type: "run.event", kind: "command", command: "ls", ts: "2026-06-28T18:44:00.000Z" }, // 末次心跳
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-06-28T18:44:10.000Z" }, // 仅 10s 静默
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-28T18:44:10.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash", "静默<120s → 仍 crash（保守，宁漏贴勿误贴）");
});

test("TD-74 回归: 死前<3 事件（启动即崩）→ 仍 crash（排除'刚开始就崩'）", () => {
  // 死前只有 2 条 run.event → 不够 N=3 → 即使静默够长也归 crash
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-06-28T18:40:00.000Z" },
    { type: "run.event", kind: "command", command: "ls", ts: "2026-06-28T18:40:01.000Z" },
    { type: "run.event", kind: "command", command: "ls", ts: "2026-06-28T18:40:02.000Z" }, // 仅 2 条
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-06-28T18:43:00.000Z" }, // 178s 静默
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-28T18:43:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash", "死前<3 事件 → 仍 crash（启动即崩不判 provider_disconnect）");
});

// ---------------------------------------------------------------------------
// 2026-10-14：zcode 静默收口 → provider_disconnect（+\b401\b 边界）
//
// zcode 车道上游额度窗口用尽时模型流停下来，转录里没有上游的错误或额度信号；
// backend（src/backends/zcode.js）在无生命体征的静默后有界收口，done(failed) 的
// 文案经 run.error(phase:wait) 落转录，以三道门之一开头。此前这类 run 落
// no_effect/crash，且文案里的毫秒读数（401872ms / 14010ms）把 AUTH_SIGNAL 的
// 裸 401 误触发成 provider_auth。契约：
//   - 三种收口文案 → provider_disconnect，证据写明哪一道门 + 上游没发错误或
//     额度信号 + 额度用尽/限流/网络中断在转录内无法区分（只给事实不给处方）；
//   - 真 401（"401 Invalid authentication credentials"）仍 provider_auth；
//   - 带额度错误文本的仍 provider_capacity（新规则排在 auth/config/capacity 后）。
// ---------------------------------------------------------------------------

test("zcode 静默收口: silent_timeout 门文案 → provider_disconnect（非 no_effect）", () => {
  const runId = "run_zcode_closeout_st";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", runId, ts: "2026-10-14T09:00:05.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:00:30.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-14T09:15:05.000Z",
      error: "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected) — no vital signs: no model stream chunk observed this turn; no process activity in the last 30s (cpu +1ms/s, io +0B across 3 descendant process(es))",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:15:05.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_disconnect", "silent_timeout 收口 → 上游流中断");
  assert.equal(d.code, null, "provider_disconnect 不带 code");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /silent_timeout 门/, "证据说明是哪一道门收口");
  assert.match(joined, /无法区分/, "证据如实写额度用尽/限流/网络中断不可区分");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
});

test("zcode 静默收口: zero_part 门（thinking budget）文案 → provider_disconnect", () => {
  const runId = "run_zcode_closeout_zp";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:00:30.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-14T09:06:00.000Z",
      error: "zcode thinking budget exceeded (no turn parts observed for 120 consecutive polls, silentTimeout absent — bounded exit) — no vital signs: no model stream chunk observed this turn; no file change in the working tree",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:06:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_disconnect", "zero_part 收口 → 上游流中断（非 budget：那是 token 预算硬闸）");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /zero_part 门/, "证据说明是哪一道门收口");
});

test("zcode 静默收口: stalled 门文案含 401872ms/14010ms 读数 → provider_disconnect，不再误判 provider_auth", () => {
  // 真实形状：文案里的毫秒读数含 "401" 子串——旧裸 /401/ 判成 provider_auth。
  const runId = "run_zcode_closeout_stalled";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:01:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:05:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-14T09:12:00.000Z",
      error: "zcode turn stalled (37 model stream chunk(s) seen this turn, none in the last 60s; no process activity in the last 30s (cpu +0ms/s, io +0B across 2 descendant process(es)); silent stretch 401872ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling; max recovered gap this turn 14010ms — no vital signs, bounded exit)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:12:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_disconnect", "stalled 收口 → 上游流中断");
  assert.notEqual(d.category, "provider_auth", "毫秒读数里的 401 子串不得判成认证失败");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /stalled 门/, "证据说明是哪一道门收口");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
});

test("zcode 静默收口排序: 上游真给了 401 文本 → 仍 provider_auth（新规则不抢）", () => {
  const runId = "run_zcode_closeout_auth";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "401 Invalid authentication credentials", runId, ts: "2026-10-14T09:00:10.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-14T09:15:05.000Z",
      error: "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:15:05.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_auth", "上游真发了认证错误文本 → provider_auth 先判");
});

test("zcode 静默收口排序: 终态错误带额度文本 → 仍 provider_capacity（额度文本在终态位）", () => {
  // 容量规则按契约要 expectedRunId 绑定（findTerminalProviderError）——与
  // m12-24-providerCapacityTruth.test.js 同形 fixture。
  const runId = "run_zcode_closeout_quota";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:00:30.000Z" },
    { type: "run.error", phase: "wait", error: "usage limit reached (5-hour window, resets at 2026-10-14T13:00Z)", runId, ts: "2026-10-14T09:05:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:05:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_capacity", "上游真发了额度错误文本 → provider_capacity 先判");
  assert.equal(d.code, "quota_exhausted");
});

test("zcode 静默收口排序: 早前瞬时 429 + 终态收口文案 → provider_disconnect（capacity 只读终态位）", () => {
  // 容量规则按契约只消费 failed 终态前最后一条 run.error（需 expectedRunId 绑定）；
  // 早前瞬时 429 不得把静默收口抢成 provider_capacity（capacity 判据的既有
  // terminal-only 设计）。
  const runId = "run_zcode_closeout_429";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "HTTP 429: too many requests (transient, retried)", runId, ts: "2026-10-14T09:00:10.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:01:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-14T09:15:05.000Z",
      error: "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:15:05.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_disconnect", "终态位是收口文案 → 静默收口判据接管");
});

// ---------------------------------------------------------------------------
// 2026-11-07：决定 0117 / TD-335——收口文案带「session/messages unanswered」段
//
// 快照请求只留一个在途、不设超时后，三道门在无生命体征时仍会收口；收口时
// 请求仍在途未应答的，backend 在门文案里（上游摘要之前）写明已等秒数。控制
// 面没看到会话——归 unknown，不虚构「上游流中断」；事实写门名 + 已等秒数
// （只取段里整数，不回显原文）。4.4 的上游摘要升级（429/401/403）先于本槽、
// 照旧生效；不带该段的收口文案归类与此前逐字相同（上方用例已在守）。
// ---------------------------------------------------------------------------

test("zcode 未应答收口: stalled 门文案带 unanswered 段 → unknown（非 provider_disconnect），事实含已等秒数", () => {
  const runId = "run_zcode_unanswered_stalled";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-07T02:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-11-07T02:00:30.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-11-07T02:08:00.000Z",
      error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling; max recovered gap this turn 0ms — no vital signs, bounded exit); session/messages unanswered for 270s",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-07T02:08:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "unknown", "收口时没看到会话——真实状态未知，不虚构流中断");
  assert.notEqual(d.category, "provider_disconnect");
  assert.equal(d.code, null);
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /stalled 门/, "证据仍写明哪一道门收口");
  assert.match(joined, /收口时 app-server 已 270 秒没有应答 session\/messages（会话快照请求），会话的真实状态未知/, "事实含段里的整数秒数，不回显原文");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|重派|换\s*worker/), "证据不得含处方");
});

test("zcode 未应答收口: zero_part 与 silent_timeout 门文案带 unanswered 段 → 同归 unknown", () => {
  const zeroPart = diagnoseFailure([
    { type: "run.state_change", to: "running", reason: "start", runId: "r_zp", ts: "2026-11-07T02:00:01.000Z" },
    {
      type: "run.error", phase: "wait", runId: "r_zp", ts: "2026-11-07T02:03:00.000Z",
      error: "zcode thinking budget exceeded (no turn parts observed for 120 consecutive polls, silentTimeout absent — bounded exit) — no vital signs: no model stream chunk observed this turn; no process activity in the last 30s (cpu +0ms, io +0B across 2 descendant process(es)); session/messages unanswered for 61s",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId: "r_zp", ts: "2026-11-07T02:03:00.000Z" },
  ], "r_zp");
  assert.equal(zeroPart.category, "unknown");
  assert.match(zeroPart.evidence.map((e) => e.fact).join(" "), /zero_part 门/);
  assert.match(zeroPart.evidence.map((e) => e.fact).join(" "), /已 61 秒没有应答/);

  const silentTimeout = diagnoseFailure([
    { type: "run.state_change", to: "running", reason: "start", runId: "r_st", ts: "2026-11-07T02:00:01.000Z" },
    {
      type: "run.error", phase: "wait", runId: "r_st", ts: "2026-11-07T02:16:00.000Z",
      error: "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected); session/messages unanswered for 915s",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId: "r_st", ts: "2026-11-07T02:16:00.000Z" },
  ], "r_st");
  assert.equal(silentTimeout.category, "unknown");
  assert.match(silentTimeout.evidence.map((e) => e.fact).join(" "), /silent_timeout 门/);
  assert.match(silentTimeout.evidence.map((e) => e.fact).join(" "), /已 915 秒没有应答/);
});

test("zcode 未应答收口排序: 带 unanswered 段又带 429 failed 上游摘要 → 仍是 provider_capacity（4.4 升级先于本槽）", () => {
  const runId = "run_zcode_unanswered_429";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-07T02:00:01.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-11-07T02:08:00.000Z",
      error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); session/messages unanswered for 270s; upstream: last main-turn request model_request_failed (statusCode 429, attempt 11/11)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-07T02:08:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_capacity", "上游终态失败是更具体的根因，升级照旧先于 unknown 槽");
  assert.equal(d.code, "rate_limited");
});

test("zcode 未应答收口: 带未升级的上游摘要（stream_stalled 链尾）→ unknown 仍附中性链尾事实", () => {
  const runId = "run_zcode_unanswered_stalled_stream";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-07T04:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-11-07T04:00:30.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-11-07T04:08:00.000Z",
      error: "zcode turn stalled (12 model stream chunk(s) seen this turn, none in the last 60s; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); session/messages unanswered for 270s; upstream: last main-turn request model_stream_stalled (attempt 3/11)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-07T04:08:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "unknown", "stream_stalled 链尾不升级（非 429/401/403 failed）——仍归 unknown");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /收口时 app-server 已 270 秒没有应答/, "已等秒数事实在场");
  assert.match(joined, /上游主轮请求摘要：最后状态 model_stream_stalled/, "中性链尾事实不因 unknown 归类丢失");
});

test("zcode 未应答收口: 有通过的证据审计 → 仍归 evidence_passed_backend_failed，但附已等秒数事实", () => {
  const runId = "run_zcode_unanswered_evidence";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-07T05:00:01.000Z" },
    { type: "run.event", kind: "tool_use", tool: "Bash", runId, ts: "2026-11-07T05:01:00.000Z" },
    { type: "run.evidence_audit", passed: true, runId, ts: "2026-11-07T05:07:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-11-07T05:08:00.000Z",
      error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); session/messages unanswered for 270s",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-07T05:08:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "evidence_passed_backend_failed", "有产出的运行归本类——与其它 zcode 收口同一顺序（Lead 裁定）");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /证据通过/, "主事实仍是「有产出需人工确认」");
  assert.match(joined, /收口时 app-server 已 270 秒没有应答 session\/messages/, "unanswered 段的已等秒数事实附在 evidence 里");
});

// ---------------------------------------------------------------------------
// 2026-10-15：zcode 收口文案的上游主轮请求摘要（backend 自本轮起追加）
//
// backend 消费 `v4/telemetry/event` 的 model.request.status（仅本会话、本轮
// turnId、querySource=main_turn），链尾已知时在收口文案末尾追加
// `; upstream: last main-turn request <status> (statusCode N, attempt A/M)`
// （只含闭集 status 与整数，绝不带 reason）。诊断契约：
//   - 摘要只绑定本运行**最后一条** run.error（必须是带摘要的 zcode 收口/失败
//     文案）——较早的带摘要收口不抢其后真终局错误（认证/额度文本）的分类；
//   - 链尾 model_request_failed + statusCode 429 → provider_capacity/rate_limited
//     （单凭 429 不断言额度耗尽）；+ 401/403 → provider_auth/unauthorized。
//     升级排在通用 auth/config/capacity 文本规则与 timeout/budget/scorecard 之后、
//     evidence_passed_backend_failed 之前（真错误文本与既有终局原因先判）；
//     升级时转录里有通过的证据审计 → 补「有产出（证据审计通过），需人工确认」；
//   - 不升级的收口带摘要 → 4.6 槽 provider_disconnect 的「带摘要事实」变体
//     （事实带链尾状态与次数；有产出的运行仍先归 evidence_passed_backend_failed）；
//   - step-finish error 带摘要：链尾 failed/stream_stalled/retry_scheduled →
//     provider_disconnect；链尾 started/completed → 照原路径走、只附中性摘要
//     事实（不断言流中断）；
//   - 通用文本规则对剥掉摘要后的文本匹配——摘要里的 "statusCode 401" 不会被
//     AUTH_SIGNAL 抢走，不靠排序防误抢；
//   - 无摘要的历史文案结论不变（上面的既有用例组即回归钉）。
// ---------------------------------------------------------------------------
function zcodeCloseoutFixture(runId, error) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-15T09:01:00.000Z" },
    { type: "run.error", phase: "wait", error, runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
}

// 有产出（file_written + 通过的证据审计）的 zcode 收口运行——升级与 4.6 都不得
// 越过 evidence_passed_backend_failed。
function zcodeEvidenceCloseoutFixture(runId, error) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.event", kind: "file_written", runId, ts: "2026-10-15T09:01:00.000Z" },
    { type: "run.evidence_audit", passed: true, runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.error", phase: "wait", error, runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
}

test("zcode 上游摘要: 链尾 model_request_failed + statusCode 429 → provider_capacity/rate_limited", () => {
  const runId = "run_zcode_upstream_429";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 429, attempt 11/11)",
  ), runId);
  assert.equal(d.category, "provider_capacity", "链尾 failed + 429 → 限流类");
  assert.equal(d.code, "rate_limited", "单凭 429 不断言额度耗尽");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /model_request_failed/);
  assert.match(joined, /statusCode 429/);
  assert.match(joined, /attempt 11\/11/);
  assert.match(joined, /不能断言额度耗尽/);
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|重派|换\s*worker/), "证据不得含处方");
});

test("zcode 上游摘要: 链尾 model_request_failed + statusCode 401 → provider_auth/unauthorized", () => {
  const runId = "run_zcode_upstream_401";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected); upstream: last main-turn request model_request_failed (statusCode 401, attempt 2/11)",
  ), runId);
  assert.equal(d.category, "provider_auth", "链尾 failed + 401 → 认证类");
  assert.equal(d.code, "unauthorized", "闭集兜底码——摘要里没有更具体的拒绝形状，不猜密钥/订阅/组织策略");
  assert.ok(!JSON.stringify(d.evidence).includes("api_key"), "不一概说成密钥错误");
});

test("zcode 上游摘要: 主轮请求不可重试的快速收口文案（第 122 批）→ provider_capacity/rate_limited", () => {
  const runId = "run_zcode_upstream_failfast_429";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn failed (upstream main-turn request failed and will not be retried); upstream: last main-turn request model_request_failed (statusCode 429, attempt 1/11)",
  ), runId);
  assert.equal(d.category, "provider_capacity", "链尾 failed + 429 → 限流类（与三道门/step-finish 文案同款升级）");
  assert.equal(d.code, "rate_limited", "单凭 429 不断言额度耗尽");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /model_request_failed/);
  assert.match(joined, /statusCode 429/);
  assert.match(joined, /attempt 1\/11/);
});

test("zcode 上游摘要: 快速收口文案的 5xx / 无状态码 → provider_disconnect，不虚构 step-finish 路径", () => {
  for (const [name, summary] of [
    ["500", "statusCode 500, attempt 4/11"],
    ["无状态码", "attempt 4/11"],
  ]) {
    const runId = `run_zcode_upstream_failfast_${name === "500" ? "500" : "nostatus"}`;
    const d = diagnoseFailure(zcodeCloseoutFixture(
      runId,
      "zcode turn failed (upstream main-turn request failed and will not be retried); "
        + `upstream: last main-turn request model_request_failed (${summary})`,
    ), runId);
    assert.equal(d.category, "provider_disconnect", `${name}：上游服务端/连接层失败 = 流中断一类归因`);
    assert.equal(d.code, null);
    const joined = d.evidence.map((e) => e.fact).join(" ");
    assert.match(joined, /不会重试/);
    assert.match(joined, /model_request_failed/);
    assert.ok(!joined.includes("step-finish"), "这不是 step-finish reason error 路径——事实不得冒充");
  }
});

test("zcode 上游摘要: 快速收口文案的 4xx（400 请求本身不合法）→ 不归类（unknown），不冒充流中断", () => {
  const runId = "run_zcode_upstream_failfast_400";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn failed (upstream main-turn request failed and will not be retried); upstream: last main-turn request model_request_failed (statusCode 400, attempt 1/11)",
  ), runId);
  assert.equal(d.category, "unknown", "请求本身被拒不是断流；run 终态理由仍由 backend_error 承载");
  assert.equal(d.code, null);
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /4xx/);
  assert.match(joined, /不是流中断/);
  assert.match(joined, /model_request_failed/);
  assert.ok(!joined.includes("provider 流中断"), "证据不得声称流中断");
  assert.ok(!joined.includes("step-finish"), "不虚构 step-finish 路径");
});

test("zcode 上游摘要: 快速收口文案的 2xx/3xx 异常状态码 → 中性事实，不写“4xx 请求级失败”", () => {
  for (const statusCode of [200, 302]) {
    const runId = `run_zcode_upstream_failfast_${statusCode}`;
    const d = diagnoseFailure(zcodeCloseoutFixture(
      runId,
      "zcode turn failed (upstream main-turn request failed and will not be retried); "
        + `upstream: last main-turn request model_request_failed (statusCode ${statusCode}, attempt 1/11)`,
    ), runId);
    assert.equal(d.category, "unknown", `${statusCode}：不是 4xx/5xx，不冒充任何归因`);
    assert.equal(d.code, null);
    const joined = d.evidence.map((e) => e.fact).join(" ");
    assert.ok(!joined.includes("4xx"), `${statusCode}：证据不得声称 4xx 请求级失败`);
    assert.match(joined, /model_request_failed/, `${statusCode}：中性链尾摘要仍在`);
  }
});

test("zcode 上游摘要: 链尾 retry_scheduled → provider_disconnect，事实带最后状态与次数", () => {
  const runId = "run_zcode_upstream_retry";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_retry_scheduled (statusCode 429, attempt 6/11)",
  ), runId);
  assert.equal(d.category, "provider_disconnect", "重试安排不是终局失败——仍归流中断");
  assert.equal(d.code, null);
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /最后状态 model_retry_scheduled/, "事实带链尾状态");
  assert.match(joined, /attempt 6\/11/);
  assert.match(joined, /stalled 门/, "门事实保留");
  assert.notEqual(d.category, "provider_capacity", "退避中的 429 不是终局限流");
});

test("zcode 上游摘要: 已恢复链（链尾 completed）→ provider_disconnect，失败不当根因", () => {
  const runId = "run_zcode_upstream_recovered";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_request_completed (attempt 2/11)",
  ), runId);
  assert.equal(d.category, "provider_disconnect", "失败后重试成功再静默——照旧归流中断");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /最后状态 model_request_completed/);
  assert.match(joined, /已恢复/, "事实写明失败已恢复、不当根因");
});

test("zcode 上游摘要: zcode 以失败结束本轮的文案带摘要 → 同款归类（step-finish error 路径）", () => {
  const runId = "run_zcode_upstream_turnfailed";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn failed (step-finish reason error; no verified error detail on this part — refusing to invent one); upstream: last main-turn request model_request_failed (statusCode 429, attempt 11/11)",
  ), runId);
  assert.equal(d.category, "provider_capacity", "失败结束本轮的路径同样按摘要升级");
  assert.equal(d.code, "rate_limited");
});

test("zcode 上游摘要排序: 链尾非 failed 但摘要含 statusCode 401 → 不误判 provider_auth（剥离匹配）", () => {
  // 摘要里 "statusCode 401" 的裸 401 会被 AUTH_SIGNAL 抢走；通用文本规则对剥掉
  // 摘要后的文本匹配，按链尾（retry_scheduled，非终局）归 provider_disconnect。
  const runId = "run_zcode_upstream_401_notfailed";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_retry_scheduled (statusCode 401, attempt 4/11)",
  ), runId);
  assert.equal(d.category, "provider_disconnect", "链尾非 failed：statusCode 401 不构成认证根因");
  assert.notEqual(d.category, "provider_auth");
});

test("zcode 上游摘要排序: 转录里另有真 401 文本 → 仍 provider_auth（新规则不抢真错误文本）", () => {
  const runId = "run_zcode_upstream_real401";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "401 Invalid authentication credentials", runId, ts: "2026-10-15T09:00:10.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:15:05.000Z",
      error: "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected); upstream: last main-turn request model_retry_scheduled (statusCode 429, attempt 4/11)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:15:05.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_auth", "上游真发了认证错误文本 → 真文本规则先判");
});

test("zcode 上游摘要边界: 毫秒读数 401872ms + 摘要 statusCode 503 → provider_disconnect（读数与状态码互不误触发）", () => {
  const runId = "run_zcode_upstream_503";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (12 model stream chunk(s) seen this turn, none in the last 60s; process activity unavailable; silent stretch 401872ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling; max recovered gap this turn 14010ms — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 503, attempt 5/11)",
  ), runId);
  assert.equal(d.category, "provider_disconnect", "503 不在认证/限流闭集 → 仍归流中断；401872ms 不触发认证");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /statusCode 503/, "事实如实带状态码");
});

test("zcode 上游摘要边界: 解析不出的伪摘要（闭集外 status / 越界状态码）当作没有摘要", () => {
  const runId = "run_zcode_upstream_garbage";
  const bad1 = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget — no vital signs, bounded exit); upstream: last main-turn request model_request_exploded (statusCode 429, attempt 1/11)",
  ), runId);
  assert.equal(bad1.category, "provider_disconnect", "闭集外 status → 无摘要路径");
  assert.ok(!bad1.evidence.some((e) => e.fact.includes("model_request_exploded")), "闭集外值不进事实");

  const bad2 = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 99999, attempt 1/11)",
  ), runId);
  assert.equal(bad2.category, "provider_disconnect", "越界 statusCode → 无摘要路径");
});

// ---------------------------------------------------------------------------
// 会审修正（consult_202610151937394754iihpu sol/opus）：不升级的摘要分支回到
// 4.6 槽——有产出的运行不再被带 completed / failed-500 摘要的收口抢成
// provider_disconnect；摘要只绑定最后一条 run.error；升级时补「有产出」事实。
// ---------------------------------------------------------------------------
test("zcode 上游摘要×证据: evidence_audit passed + completed 摘要 → 仍归 evidence_passed_backend_failed（非 provider_disconnect）", () => {
  const runId = "run_zcode_upstream_ev_completed";
  const d = diagnoseFailure(zcodeEvidenceCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_request_completed (attempt 2/11)",
  ), runId);
  assert.equal(d.category, "evidence_passed_backend_failed", "有产出的运行：摘要（链尾 completed，不升级）不得越过证据审计槽");
  assert.notEqual(d.category, "provider_disconnect");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /最后状态 model_request_completed/, "中性摘要事实附在结论里（只陈述链尾，不断言流中断）");
});

test("zcode 上游摘要×证据: evidence_audit passed + failed 500 摘要 → 仍归 evidence_passed_backend_failed", () => {
  const runId = "run_zcode_upstream_ev_500";
  const d = diagnoseFailure(zcodeEvidenceCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 500, attempt 3/11)",
  ), runId);
  assert.equal(d.category, "evidence_passed_backend_failed", "500 不在升级闭集——有产出的运行仍归证据审计槽");
  assert.notEqual(d.category, "provider_disconnect");
});

test("zcode 上游摘要×证据: failed 429 摘要升级 provider_capacity，且证据里有「有产出」静态事实", () => {
  const runId = "run_zcode_upstream_ev_429";
  const d = diagnoseFailure(zcodeEvidenceCloseoutFixture(
    runId,
    "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 429, attempt 11/11)",
  ), runId);
  assert.equal(d.category, "provider_capacity", "链尾 failed + 429 升级先于证据审计槽");
  assert.equal(d.code, "rate_limited");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /有产出（证据审计通过），需人工确认/, "升级不吞掉产出事实");
});

test("zcode 上游摘要×step-finish: 链尾 completed（请求已完成、轮次却失败）→ 不归 provider_disconnect，照原路径走", () => {
  const runId = "run_zcode_upstream_tf_completed";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.event", kind: "tool_use", runId, ts: "2026-10-15T09:01:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:12:00.000Z",
      error: "zcode turn failed (step-finish reason error; no verified error detail on this part — refusing to invent one); upstream: last main-turn request model_request_completed (attempt 2/11)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.notEqual(d.category, "provider_disconnect", "请求已成功完成、轮次却失败——不虚构流中断");
  assert.equal(d.category, "no_effect", "照原路径走（有 tool_use 活动、无产出）");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /最后状态 model_request_completed/, "只附中性摘要事实");
});

test("zcode 上游摘要×step-finish: 链尾 stream_stalled → 仍归 provider_disconnect（轮次失败且请求未成功完成）", () => {
  const runId = "run_zcode_upstream_tf_stalled";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "zcode turn failed (step-finish reason error; no verified error detail on this part — refusing to invent one); upstream: last main-turn request model_stream_stalled (attempt 3/11)",
  ), runId);
  assert.equal(d.category, "provider_disconnect", "流停滞 + 轮次失败——流中断归因成立");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /zcode 以失败结束本轮/, "事实写明 step-finish error 路径");
  assert.match(joined, /最后状态 model_stream_stalled/, "事实带链尾状态");
});

test("zcode 上游摘要×绑定: 较早的带 completed 摘要收口 + 终局 provider quota exhausted → provider_capacity", () => {
  const runId = "run_zcode_upstream_lastbind";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-15T09:01:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:05:00.000Z",
      error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget — no vital signs, bounded exit); upstream: last main-turn request model_request_completed (attempt 2/11)",
    },
    { type: "run.error", phase: "wait", error: "provider quota exhausted", runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_capacity", "摘要只绑定最后一条 run.error——终局额度文本先判");
  assert.equal(d.code, "quota_exhausted");
});

test("zcode 上游摘要×绑定: 较早的带 completed 摘要收口 + 终局进程退出 → 与只有终局错误时同归 crash", () => {
  const runId = "run_zcode_upstream_lastbind_exit";
  const head = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-15T09:01:00.000Z" },
  ];
  const earlierCloseout = {
    type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:05:00.000Z",
    error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget — no vital signs, bounded exit); upstream: last main-turn request model_request_completed (attempt 2/11)",
  };
  const tail = [
    { type: "run.error", phase: "wait", error: "process exited with code 1", runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
  assert.equal(diagnoseFailure([...head, ...tail], runId).category, "crash", "只有终局错误时归 crash");
  const d = diagnoseFailure([...head, earlierCloseout, ...tail], runId);
  assert.equal(d.category, "crash", "较早的收口不抢终局进程退出的分类");
  assert.ok(!d.evidence.some((e) => /上游主轮请求摘要/.test(e.fact)), "较早收口的摘要不进证据");
});

test("zcode 上游摘要×绑定: 较早的收口 + 终局 step-finish error（链尾 completed）→ 不虚构流中断，照原路径走", () => {
  const runId = "run_zcode_upstream_lastbind_tf";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.event", kind: "tool_use", runId, ts: "2026-10-15T09:01:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:05:00.000Z",
      error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 500, attempt 3/11)",
    },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:12:00.000Z",
      error: "zcode turn failed (step-finish reason error; no verified error detail on this part — refusing to invent one); upstream: last main-turn request model_request_completed (attempt 4/11)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.notEqual(d.category, "provider_disconnect", "终局是请求已完成、轮次却失败——不因较早的收口虚构流中断");
  assert.equal(d.category, "no_effect", "照原路径走（有 tool_use 活动、无产出）");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /最后状态 model_request_completed（attempt 4\/11）/, "只附终局错误的中性摘要事实");
  assert.doesNotMatch(joined, /statusCode 500/, "较早收口的摘要不进证据");
});

test("TD-360: 最后一条 run.error 只有结构化字段 → 不采用更早那条 zcode 收口摘要", () => {
  const runId = "run_td360_structured_last";
  const head = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:05:00.000Z",
      error: "zcode turn stalled (no model stream chunk observed this turn; process activity unavailable; silent stretch 480000ms exceeded adaptive budget — no vital signs, bounded exit); upstream: last main-turn request model_request_failed (statusCode 429, attempt 11/11)",
    },
  ];
  const failed = { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" };
  for (const [label, terminal] of [
    ["error 非字符串", { type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:12:00.000Z", error: { code: "stream_error", message: "socket closed" } }],
    ["error 缺失", { type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:12:00.000Z", code: "stream_error" }],
  ]) {
    const d = diagnoseFailure([...head, terminal, failed], runId);
    assert.equal(d.category, "unknown", `${label}：终局错误没有可匹配文本，不得回到更早的错误匹配`);
    assert.deepEqual(d.evidence, [], `${label}：更早收口的摘要不得进证据`);
  }
});

test("kimi-web 收口×绑定: 较早的收口 + 终局进程退出 → 与只有终局错误时同归 crash", () => {
  const runId = "run_kimi_closeout_lastbind_exit";
  const head = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
  ];
  const earlierCloseout = {
    type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:05:00.000Z",
    error: "silent timeout: turn for this prompt not observed within 120000ms",
  };
  const tail = [
    { type: "run.error", phase: "wait", error: "process exited with code 1", runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
  assert.equal(diagnoseFailure([...head, ...tail], runId).category, "crash", "只有终局错误时归 crash");
  assert.equal(diagnoseFailure([...head, earlierCloseout, ...tail], runId).category, "crash", "较早的收口不抢终局进程退出的分类");
  assert.equal(diagnoseFailure([...head, earlierCloseout, tail[1]], runId).category, "provider_disconnect", "收口是最后一条 run.error 时照旧按门表归类");
});

test("zcode 上游摘要×剥离: 标记子串之后不是合法摘要时原文不动——真实认证信号照常归 provider_auth", () => {
  const runId = "run_zcode_upstream_strip_invalid";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "provider error; upstream: last main-turn request invalid response; HTTP 401 unauthorized", runId, ts: "2026-10-15T09:12:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:12:00.000Z" },
  ];
  assert.equal(diagnoseFailure(events, runId).category, "provider_auth", "不是合法摘要——401 unauthorized 仍是上游错误文本");
});

test("zcode 上游摘要×剥离: 链尾 completed 且摘要含 statusCode 401 → AUTH_SIGNAL 不抢分类", () => {
  const runId = "run_zcode_upstream_401_completed";
  const d = diagnoseFailure(zcodeCloseoutFixture(
    runId,
    "silent timeout: no turn parts observed within 900000ms (provider may have silently rejected); upstream: last main-turn request model_request_completed (statusCode 401, attempt 2/11)",
  ), runId);
  assert.notEqual(d.category, "provider_auth", "摘要里的 401 是控制面投影，不是上游认证错误文本");
  assert.equal(d.category, "provider_disconnect", "剥离后按门表归流中断");
});

test("401 边界: 读数里的 401 子串（非独立 401）不触发 provider_auth", () => {
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-10-14T09:00:00.000Z" },
    { type: "run.error", phase: "wait", error: "stream stalled after 401872ms of silence, kimi serve envelope code 40401", ts: "2026-10-14T09:07:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-14T09:07:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.notEqual(d.category, "provider_auth", "401872ms / 40401 里的 401 子串不是独立 401");
});

test("401 边界: 真实样本 401 Invalid authentication credentials 仍判 provider_auth", () => {
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-10-14T09:00:00.000Z" },
    { type: "run.error", phase: "wait", error: "401 Invalid authentication credentials", ts: "2026-10-14T09:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-14T09:00:05.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "provider_auth", "独立的 401 + 认证凭据文本 → provider_auth");
});

test("TD-360: 报文里孤立的 401（裸数字/计数/行号）不再判 provider_auth", () => {
  for (const err of ["401", "processed 401 files", "see line 401", "request failed 401 times"]) {
    const events = [
      { type: "run.error", phase: "wait", error: err, ts: "2026-10-14T09:00:05.000Z" },
      { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-14T09:00:05.000Z" },
    ];
    const d = diagnoseFailure(events);
    assert.notEqual(d.category, "provider_auth", `"${err}" 没有状态码上下文，不得判成认证失败`);
    assert.equal(d.category, "unknown", `"${err}" 没有其它信号 → unknown`);
  }
});

test("TD-360: 像状态码上下文的 401 仍判 provider_auth", () => {
  for (const err of [
    "HTTP 401",
    "statusCode: 401",
    "\"status\":401",
    "401 Unauthorized",
    "error 401",
    // 2026-12-04 会审补：真实认证失败写法（收紧前 \b401\b 都认得出）
    "HTTP/1.1 401",
    "HTTP/2 401",
    "kimi web request failed 401: ",
    "HTTP 状态码：401",
    "状态码: 401",
    "401 - 未授权",
    "401 - Unauthorized",
    "errorCode: 401",
    "error_code: 401",
    "\"status\" : 401",
  ]) {
    const events = [
      { type: "run.error", phase: "wait", error: err, ts: "2026-10-14T09:00:05.000Z" },
      { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-14T09:00:05.000Z" },
    ];
    const d = diagnoseFailure(events);
    assert.equal(d.category, "provider_auth", `"${err}" 是状态码上下文 → provider_auth`);
  }
});

test("TD-360: kimi web request failed 401（空正文）→ provider_auth，不回落 unknown", () => {
  const events = [
    { type: "run.error", phase: "wait", error: "kimi web request failed 401: ", ts: "2026-12-04T09:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-12-04T09:00:05.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "provider_auth", "kimiWeb 自己拼的状态码文案必须能认出 401");
  assert.equal(d.code, "unauthorized");
});

test("C2: 配置冲突（API key 与 claude.ai 登录打架）→ config_conflict（非 provider_auth）", () => {
  // B 冒烟真实样本：run_20260625083928248mlo78b
  // 关键：含 "auth"/"API_KEY" 但不是 401 认证失败，是配置层冲突
  const events = [
    { type: "run.error", phase: "wait", error: "process exited with code 1; stderr: ⚠ claude.ai connectors are disabled because ANTHROPIC_API_KEY or another auth source is set and takes precedence over your claude.ai login · Unset it to load your organization's connectors", ts: "2026-06-26T10:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "config_conflict", "配置冲突（precedence/connectors/auth source）应归 config_conflict，非 provider_auth");
  assert.ok(d.evidence.length > 0);
});

test("C2 回归: 真正的 401 仍归 provider_auth（AUTH_SIGNAL 收紧后不漏）", () => {
  // 收紧 AUTH_SIGNAL 后，真 401/身份验证失败/unauthor/invalid key 仍须命中 provider_auth
  const cases = [
    "Error: 401 Unauthorized",
    "[401] 身份验证失败",
    "unauthorized: invalid api key",
    "invalid API key",
  ];
  for (const err of cases) {
    const events = [
      { type: "run.error", phase: "wait", error: err, ts: "2026-06-26T10:00:05.000Z" },
      { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
    ];
    const d = diagnoseFailure(events);
    assert.equal(d.category, "provider_auth", `真 auth 失败 "${err}" 收紧后仍应归 provider_auth`);
  }
});

test("C2 回归: 配置冲突措辞不误判为 provider_auth（AUTH_SIGNAL 不含 precedence/connectors）", () => {
  // 宽泛的 "auth source"/"precedence"/"connectors" 不该触发 provider_auth
  const events = [
    { type: "run.error", phase: "wait", error: "another auth source takes precedence", ts: "2026-06-26T10:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.notEqual(d.category, "provider_auth", "宽泛 auth 措辞不该误判 provider_auth");
});

test("TD-360: precedence 只认 takes precedence 短句——单独的 precedence 不判 config_conflict", () => {
  const bare = diagnoseFailure([
    { type: "run.error", phase: "wait", error: "operator precedence changed the merge order", ts: "2026-06-26T10:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
  ]);
  assert.notEqual(bare.category, "config_conflict", "单独出现的 precedence 不是配置冲突");
  assert.equal(bare.category, "unknown", "没有其它信号 → unknown");

  const real = diagnoseFailure([
    { type: "run.error", phase: "wait", error: "connectors are disabled because ANTHROPIC_API_KEY is set and takes precedence over your claude.ai login", ts: "2026-06-26T10:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
  ]);
  assert.equal(real.category, "config_conflict", "真实样本（connectors disabled + takes precedence）仍是配置冲突");
});

test("M8-3: 信号不足 → unknown（不强归类）", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:01:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "unknown", "无明确信号 → unknown，不强归类");
});

// ---------------------------------------------------------------------------
// 🔵 铁律：绝不输出建议/处方（处方权留 Lead）
// ---------------------------------------------------------------------------

test("M8-3 铁律: 返回结构无 recommendation 字段（处方权留 Lead）", () => {
  const events = [
    { type: "run.error", phase: "wait", error: "[401] 身份验证失败", ts: "2026-06-26T10:00:05.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-26T10:00:05.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.recommendation, undefined, "诊断结构不得有 recommendation 字段");
  assert.equal(d.suggestedAction, undefined, "不得有 suggestedAction 字段");
  assert.equal(d.advice, undefined, "不得有 advice 字段");
});

test("M8-3 铁律: 任何字符串字段不含 建议/应该/重试/换worker 措辞", () => {
  // 覆盖各类别的样本，全部扫描字符串字段
  const samples = [
    [{ type: "run.error", phase: "wait", error: "[401] 身份验证失败" }, { type: "run.state_change", to: "failed", reason: "backend_error" }],
    [{ type: "run.timed_out" }, { type: "run.state_change", to: "timed_out", reason: "timeout" }],
    [{ type: "scorecard.checked", passed: false, checks: [{ name: "hasEvidence", passed: false }] }, { type: "run.error", phase: "scorecard", detail: "x" }],
    [{ type: "run.error", phase: "spawn", error: "crash" }],
    [{ type: "run.error", phase: "wait", error: "process exited with code 143" }, { type: "run.state_change", to: "failed", reason: "backend_error" }], // C1 crash
    [{ type: "run.error", phase: "wait", error: "ANTHROPIC_API_KEY takes precedence" }, { type: "run.state_change", to: "failed", reason: "backend_error" }], // C2 config_conflict
  ];
  for (const events of samples) {
    const d = diagnoseFailure(events);
    const allText = JSON.stringify(d);
    assert.doesNotMatch(allText, /建议/, `类别 ${d.category} 输出含"建议"`);
    assert.doesNotMatch(allText, /应该/, `类别 ${d.category} 输出含"应该"`);
    assert.doesNotMatch(allText, /重试/, `类别 ${d.category} 输出含"重试"`);
    assert.doesNotMatch(allText, /换\s*worker|换人/, `类别 ${d.category} 输出含"换worker/换人"`);
  }
});

// ---------------------------------------------------------------------------
// 空输入 / 成功 run（非失败 run）
// ---------------------------------------------------------------------------

test("M8-3: 空 events → category=unknown 不崩", () => {
  const d = diagnoseFailure([]);
  assert.equal(d.category, "unknown");
  assert.ok(Array.isArray(d.evidence));
});

test("M8-3: 成功 run（无失败信号）→ category=none（诊断目标不存在）", () => {
  const events = [
    { type: "run.submitted", agentId: "a", ts: "2026-06-26T10:00:00.000Z" },
    { type: "run.state_change", to: "completed", reason: "done", ts: "2026-06-26T10:01:00.000Z" },
    { type: "scorecard.checked", passed: true, checks: [], ts: "2026-06-26T10:01:00.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "成功 run 无需诊断 → category=none");
});

// ---------------------------------------------------------------------------
// TD-95 #4/#5 新增分类（复盘真实任务）
// ---------------------------------------------------------------------------

test("TD-95 #5: failed run + evidence_audit passed → category=evidence_passed_backend_failed", () => {
  // 复盘 #5：worker 写了文件 + 跑了测试，但 backend 进程崩了。
  // B2 已在 runManager 写 run.evidence_audit {passed:true}。diagnosis 应识别此信号。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-07-08T10:00:00.000Z" },
    { type: "run.event", kind: "file_written", path: "src/foo.js", ts: "2026-07-08T10:01:00.000Z" },
    { type: "run.event", kind: "command", command: "node test.js", exitCode: 0, ts: "2026-07-08T10:01:05.000Z" },
    { type: "run.evidence_audit", passed: true, note: "backend failed but evidence passed", ts: "2026-07-08T10:01:10.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-08T10:01:10.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-08T10:01:11.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "failed run 但证据通过应识别为 evidence_passed_backend_failed（让 Lead 知道任务可能做对了）");
  assert.ok(d.evidence.length > 0, "应附证据");
});

test("TD-95 #4: failed run + 无 file_written + 无 command exit0 → category=no_effect", () => {
  // 复盘 #4：coder_hq 读了上下文但没写任何文件，backend 崩了 → "读完没产出"。
  // 审计修正：transcript 实际把 message 落为 run.event kind=message（不是 run.message）。
  // M9-5P：timestamp 间隔 <120s 静默，避免满足 provider_disconnect 严格签名。
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-07-08T10:00:00.000Z" },
    { type: "run.event", kind: "tool_use", name: "Read", ts: "2026-07-08T10:00:30.000Z" },
    { type: "run.event", kind: "tool_result", isError: false, ts: "2026-07-08T10:00:31.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading..." }], ts: "2026-07-08T10:01:00.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-08T10:02:30.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-08T10:02:31.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect",
    "failed run 无产出证据应识别为 no_effect（读完没写文件/没跑成功命令）");
  assert.ok(d.evidence.length > 0, "应附证据");
});

test("审计 P2: failed run 只有 assistant text（无 tool_use）→ 仍应识别 no_effect", () => {
  // 审计发现：diagnosis 原查 run.message（不存在的事件类型），实际是 run.event kind=message。
  // 只有 assistant text 没有 tool_use 的 failed run 应仍判 no_effect（有活动但无产出）。
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-07-08T10:00:00.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "let me read the files first" }], ts: "2026-07-08T10:00:30.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-08T10:05:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-08T10:05:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect",
    "有 assistant text 活动但无产出的 failed run 应判 no_effect（不是 crash）");
});

// ---------------------------------------------------------------------------
// M9-5P：provider_disconnect 优先级修复。
//
// 真实样本 run_202607082124125368q0r9t（脱敏提取）：worker 有 14 条活动事件
// （tool_use/tool_result/message/command），无 file_written、无 command exit0，
// 末段静默 266s 后 exit 1。当前被 no_effect 抢先误判（no_effect 在 provider_disconnect
// 之前 return）。修复后严格 provider_disconnect 签名应优先。
//
// 回归矩阵：
//   1. 本 fixture（266s 静默 + 有活动无产出）：no_effect → provider_disconnect
//   2. 22s 静默样本（run_2026062818401405116u1yd 外形）：仍为 no_effect（不满足 120s）
//   3. 现有普通 no_effect fixture：仍为 no_effect
//   4. evidence_passed_backend_failed 同时满足断流外形时仍由更高优先级赢
// ---------------------------------------------------------------------------

test("M9-5P: provider_disconnect 优先于 no_effect（真实脱敏 fixture，266s 静默）", () => {
  // 从 run_202607082124125368q0r9t 脱敏提取：保留事件类型、顺序、timestamp 间隔、
  // 活动数量、退出码。去掉 prompt、路径、命令正文、tool input/output、凭据。
  const events = [
    { type: "run.started", ts: "2026-07-08T21:24:12.538Z", runId: "run_m95p", agentId: "w" },
    { type: "run.state_change", to: "pending", ts: "2026-07-08T21:24:12.539Z", runId: "run_m95p", agentId: "w" },
    { type: "session.created", backend: "claude-code", backendSessionId: "proc_redacted", ts: "2026-07-08T21:24:12.665Z", runId: "run_m95p", agentId: "w" },
    { type: "run.state_change", to: "running", ts: "2026-07-08T21:24:20.700Z", runId: "run_m95p", agentId: "w" },
    // 14 run.event（tool_use/tool_result/message/command）— 有活动但无 file_written/exit0
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "redacted" }], ts: "2026-07-08T21:24:20.703Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Read", input: {}, ts: "2026-07-08T21:24:20.708Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "Read", output: "redacted", ts: "2026-07-08T21:24:20.716Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Read", input: {}, ts: "2026-07-08T21:24:20.917Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "Read", output: "redacted", ts: "2026-07-08T21:24:20.921Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "redacted" }], ts: "2026-07-08T21:24:31.098Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Edit", input: {}, ts: "2026-07-08T21:24:31.105Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "Edit", output: "redacted", ts: "2026-07-08T21:24:31.106Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "command", command: "redacted", ts: "2026-07-08T21:24:31.671Z", runId: "run_m95p", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "Bash", output: "redacted", ts: "2026-07-08T21:24:47.155Z", runId: "run_m95p", agentId: "w" },
    // 末段静默 266s 后 exit 1
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-08T21:29:13.184Z", runId: "run_m95p", agentId: "w" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-07-08T21:29:13.186Z", runId: "run_m95p", agentId: "w" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "provider_disconnect",
    "严格 provider_disconnect 签名（≥3 events + ≥120s 静默 + exit crash）优先于 no_effect");
  assert.ok(d.evidence.length >= 2, "provider_disconnect 证据完整");
  // evidence event types 与现有严格规则一致
  const types = d.evidence.map((e) => e.eventType);
  assert.ok(types.includes("run.event"), "evidence 含 run.event（lastActivity）");
  assert.ok(types.includes("run.error"), "evidence 含 run.error（exit crash）");
});

test("M9-5P 回归: 22s 静默 + 有活动无产出 → 仍 no_effect（不满足 120s 阈值）", () => {
  // run_2026062818401405116u1yd 外形：有活动无产出，但静默只有 22s < 120s。
  // provider_disconnect 严格签名不满足 → 仍应走 no_effect。
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-06-28T18:40:00.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Read", input: {}, ts: "2026-06-28T18:44:50.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "Read", output: "x", ts: "2026-06-28T18:44:51.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Read", input: {}, ts: "2026-06-28T18:44:52.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "Read", output: "x", ts: "2026-06-28T18:44:53.000Z", runId: "r", agentId: "w" },
    // 22s 静默后 exit 1
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-06-28T18:45:15.000Z", runId: "r", agentId: "w" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-06-28T18:45:15.000Z", runId: "r", agentId: "w" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect",
    "22s 静默 < 120s 阈值 → provider_disconnect 签名不满足 → 仍 no_effect");
});

test("M9-5P 回归: evidence_passed_backend_failed 同时满足断流外形 → 仍 evidence_passed_backend_failed", () => {
  // 有 evidence_audit passed + ≥3 events + ≥120s 静默 + exit crash。
  // evidence_passed_backend_failed 优先级必须高于 provider_disconnect 和 no_effect。
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-07-14T00:00:00.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "X", input: {}, ts: "2026-07-14T00:01:00.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "X", output: "y", ts: "2026-07-14T00:01:01.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Y", input: {}, ts: "2026-07-14T00:01:02.000Z", runId: "r", agentId: "w" },
    { type: "run.evidence_audit", passed: true, ts: "2026-07-14T00:02:00.000Z", runId: "r", agentId: "w" },
    // ≥120s 静默后 exit crash
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-14T00:05:00.000Z", runId: "r", agentId: "w" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-07-14T00:05:00.000Z", runId: "r", agentId: "w" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "evidence_passed_backend_failed 优先于 provider_disconnect 和 no_effect");
});

test("审计 P2 fixture: 真实脱敏 transcript → evidence_passed_backend_failed（现场回放验证）", async () => {
  // 审计要求：涉及外部系统的功能不能只靠 mock，需真实 fixture 回放。
  // 本 fixture 从真实任务 run_20260708212945430tnnchx（coder_low，复盘 #5 状态悖论案例）
  // 脱敏提取：worker 写了文件 + 测试输出 OK，但 backend 进程 exit 1 → WAO 终态 failed。
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "transcript-evidence-passed-backend-failed.jsonl");
  const raw = readFileSync(fixturePath, "utf8");
  const events = raw.trim().split("\n").map((l) => JSON.parse(l));
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "真实脱敏 transcript 应诊断为 evidence_passed_backend_failed（不是 crash/provider_disconnect）");
  assert.ok(d.evidence.length > 0, "应附证据");
  assert.ok(d.evidence.some((e) => e.fact.includes("证据通过")),
    "证据应说明'证据通过'——让 Lead 知道任务可能做对了");
});

// ---------------------------------------------------------------------------
// TD-80：legacy transcript（无 run.evidence_audit）证据提升。
//
// 背景：TD-95 之后 runManager 才在 failed 路径写 run.evidence_audit。此前的历史
// transcript（如 run_20260702142549160dfqmrt：worker 命令轮询有产出，backend 却
// 非零退出）没有 audit 事件——原诊断把这类 run 归 crash，Lead 无法把结果当
// clean pass/fail。修复：无 audit 时复用 assessRunEvidence（同一 SSOT）重建证据，
// 仅当 hasFileWritten || hasCommandExit0 才提升为 evidence_passed_backend_failed。
//
// 铁律（fail-closed）：
//   1. 只要存在任意 run.evidence_audit 事件，audit 就是唯一权威——显式
//      passed:false（或畸形值）绝不被重建的原始证据推翻。
//   2. 仅 assistant text / tool_use 活动不构成"证据通过"，不得提升。
//   3. 优先级不变：provider_auth/config/timeout/budget/scorecard 仍先于提升判；
//      提升仍先于 provider_disconnect/no_effect/crash。
//   4. 终态 truthfulness 不变：state=failed 就是 failed，不加新 category。
// ---------------------------------------------------------------------------

test("TD-80: legacy failed run（无 audit）+ file_written → evidence_passed_backend_failed（不是 crash）", () => {
  // 历史 transcript 形状：有 file_written，无 run.evidence_audit，backend exit 1。
  // 旧行为：no_effect 不适用（有 file_written）→ 被 crash 抢归。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-07-02T10:00:00.000Z" },
    { type: "run.event", kind: "file_written", path: "src/foo.js", ts: "2026-07-02T10:01:00.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-02T10:02:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-02T10:02:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "legacy failed run 含成功文件证据应提升为 evidence_passed_backend_failed（不是 crash）");
  assert.ok(d.evidence.some((e) => e.fact.includes("证据通过")), "证据应说明'证据通过'");
  assert.ok(d.evidence.some((e) => e.fact.includes("1 个文件写入")), "事实应含 SSOT 文件写入计数");
  // 不暴露原始路径/命令。
  assert.ok(!JSON.stringify(d.evidence).includes("src/foo.js"), "证据不得回显原始 path");
});

test("TD-80: legacy failed run（无 audit）+ command exit0 → evidence_passed_backend_failed（不是 crash）", () => {
  // run_20260702142549160dfqmrt 形状：命令轮询正常产出（exitCode 0），backend 非零退出。
  // 只有 command exit0 证据（无 file_written）也应提升。
  const events = [
    { type: "run.submitted", agentId: "tester", ts: "2026-07-02T14:25:49.000Z" },
    { type: "run.event", kind: "command", command: "gh run view --redacted", exitCode: 0, ts: "2026-07-02T14:25:52.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-02T14:26:40.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-02T14:26:40.100Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "legacy failed run 含成功命令证据应提升为 evidence_passed_backend_failed（不是 crash）");
  assert.ok(d.evidence.some((e) => e.fact.includes("1 个命令 exit0")), "事实应含 SSOT 命令 exit0 计数");
  // 不暴露原始命令/路径/transcript 文本。
  const blob = JSON.stringify(d.evidence);
  assert.ok(!blob.includes("gh run view"), "证据不得回显原始 command");
});

test("TD-80 guard: legacy failed run 只有 assistant text（无 file/command）→ 仍 no_effect，不提升", () => {
  // 只有 assistant text 是"活动"不是"证据通过"——不得提升为 evidence_passed_backend_failed。
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-07-02T10:00:00.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "let me read the files first" }], ts: "2026-07-02T10:00:30.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-02T10:05:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-02T10:05:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect", "assistant text 单独不构成证据通过 → 仍 no_effect");
  assert.notEqual(d.category, "evidence_passed_backend_failed", "不得仅凭 assistant text 提升");
});

test("TD-80 guard: legacy failed run 只有 tool_use 活动（无 file/command exit0）→ 仍 no_effect，不提升", () => {
  // tool_use/tool_result 是活动证据，不是"通过"证据（无 file_written + 无 command exit0）。
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-07-02T10:00:00.000Z" },
    { type: "run.event", kind: "tool_use", name: "Read", ts: "2026-07-02T10:00:30.000Z" },
    { type: "run.event", kind: "tool_result", isError: false, ts: "2026-07-02T10:00:31.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-02T10:02:30.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-02T10:02:31.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect", "tool_use 活动单独不构成证据通过 → 仍 no_effect");
  assert.notEqual(d.category, "evidence_passed_backend_failed", "不得仅凭 tool_use 提升");
});

test("TD-80 guard: 显式 audit passed:false + 原始 file 证据 → audit 权威，不被重建证据推翻（仍 crash）", () => {
  // 只要存在 run.evidence_audit，audit 就是唯一权威。显式 passed:false 绝不能被
  // 重建的 file_written 证据覆盖——即使原始证据看起来"通过了"。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-07-08T10:00:00.000Z" },
    { type: "run.event", kind: "file_written", path: "src/foo.js", ts: "2026-07-08T10:01:00.000Z" },
    { type: "run.evidence_audit", passed: false, note: "evidence audit rejected", ts: "2026-07-08T10:01:10.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-08T10:02:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-08T10:02:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash",
    "显式 audit passed:false 是权威——原始 file 证据不得把 crash 提升为 evidence_passed_backend_failed");
});

test("TD-80 guard: 畸形 audit（passed 非布尔）+ 原始 file 证据 → audit 权威，不回退重建 → 仍 crash", () => {
  // "ANY audit exists" 即权威：畸形 audit 也不得触发重建提升（fail-closed）。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-07-08T10:00:00.000Z" },
    { type: "run.event", kind: "file_written", path: "src/foo.js", ts: "2026-07-08T10:01:00.000Z" },
    { type: "run.evidence_audit", passed: "yes", ts: "2026-07-08T10:01:10.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-08T10:02:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-08T10:02:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "crash", "畸形 audit 存在 → 不回退到重建提升 → 仍 crash");
});

test("TD-80 priority: legacy 证据 run 同时满足断流签名 → 仍 evidence_passed_backend_failed（优先级不变）", () => {
  // 与 M9-5P audit 版回归同形：≥3 events + ≥120s 静默 + exit crash + file 证据、无 audit。
  // evidence_passed_backend_failed 的优先级槽位不变——仍高于 provider_disconnect。
  const events = [
    { type: "run.state_change", to: "running", ts: "2026-07-02T00:00:00.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "X", input: {}, ts: "2026-07-02T00:01:00.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_result", tool: "X", output: "y", ts: "2026-07-02T00:01:01.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "file_written", path: "src/foo.js", ts: "2026-07-02T00:01:02.000Z", runId: "r", agentId: "w" },
    { type: "run.event", kind: "tool_use", tool: "Y", input: {}, ts: "2026-07-02T00:01:03.000Z", runId: "r", agentId: "w" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-07-02T00:05:00.000Z", runId: "r", agentId: "w" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-07-02T00:05:00.000Z", runId: "r", agentId: "w" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "legacy 证据通过仍优先于 provider_disconnect 和 no_effect（优先级槽位不变）");
});

test("TD-80 priority: legacy 证据 run 含 auth 信号 → 仍 provider_auth（更高优先级不被证据提升抢走）", () => {
  // 提升只发生在 4.5 槽位——provider_auth 等更高优先级分类先判，不得被重建证据覆盖。
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-07-02T10:00:00.000Z" },
    { type: "run.event", kind: "file_written", path: "src/foo.js", ts: "2026-07-02T10:01:00.000Z" },
    { type: "run.error", phase: "wait", error: "provider error [401]: 身份验证失败", ts: "2026-07-02T10:02:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-07-02T10:02:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "provider_auth", "auth 信号仍先于证据提升判（优先级不变）");
});

test("TD-80 fixture: 真实脱敏 legacy transcript（run_20260702142549160dfqmrt 形状）→ evidence_passed_backend_failed", async () => {
  // 从历史 run_20260702142549160dfqmrt（Codex tester，CI 监控只读任务）脱敏提取：
  // 命令轮询有产出（command exitCode 0 ×2），无 run.evidence_audit（TD-95 之前的 legacy），
  // backend 非零退出 → 旧行为 crash。修复后应提升为 evidence_passed_backend_failed。
  const { readFileSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "transcript-legacy-evidence-backend-failed.jsonl");
  const raw = readFileSync(fixturePath, "utf8");
  const events = raw.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(!events.some((e) => e.type === "run.evidence_audit"), "fixture 必须是无 audit 的 legacy transcript");
  const d = diagnoseFailure(events);
  assert.equal(d.category, "evidence_passed_backend_failed",
    "真实脱敏 legacy transcript 应诊断为 evidence_passed_backend_failed（不是 crash）");
  assert.ok(d.evidence.some((e) => e.fact.includes("证据通过")),
    "证据应说明'证据通过'——让 Lead 知道任务可能做对了");
  assert.ok(d.evidence.some((e) => e.fact.includes("2 个命令 exit0")), "事实应含 SSOT 命令 exit0 计数");
  const blob = JSON.stringify(d);
  assert.ok(!/redacted|gh run|proc_redacted/.test(blob), "不得回显脱敏占位文本（fixture 内容不泄漏）");
});

// ---------------------------------------------------------------------------
// M12-21: completed-empty truth (provider-neutral).
//
// Mainline: a Lead must NEVER mistake a worker runtime that exits successfully
// without doing any model work for a valid completed review or delivery.
//
// Contract:
//   - A backend COMPLETION (state=completed) with NO usable effect AND
//     transport activity (runtime initialized/streamed / metrics) must NOT
//     become an ordinary completed run. It is diagnosed:
//       category = "no_effect", code = "completed_empty"
//   - Usable effect (→ stays category "none"): non-empty assistant text,
//     command activity (exit 0), file-written evidence, tool use/result.
//   - Runtime init/thinking/zero-usage metrics are transport activity, NOT
//     usable effect.
//   - A minimal completed stub with NO transport activity stays "none"
//     (the m12-9 completed-non-delivery contract).
//   - The completed_empty code names the completed-empty machine truth; it is
//     Lead-visible on the wire (category=no_effect, code=completed_empty) via
//     the unified DIAGNOSIS_CODES SSOT + category-code pair check. No provider
//     text/raw argv/path/prompt/secret is ever exposed.
// ---------------------------------------------------------------------------

test("M12-21: completed + transport activity + zero usable effect → no_effect / completed_empty", () => {
  // Production completed-empty signature: the runtime initialized, streamed,
  // and reported token usage, but produced NO assistant text, NO command,
  // NO file write, NO tool use. A process-exit-0 / parser-done(completed) that
  // did no model work.
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.event", kind: "metrics", tokens: { input: 0, output: 0 }, ts: "2026-08-12T10:00:03.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:04.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect", "completed + transport activity + zero usable effect → no_effect");
  assert.equal(d.code, "completed_empty", "kernel code labels the completed-empty truth");
  assert.ok(DIAGNOSIS_CATEGORIES.includes(d.category), "category ∈ closed set");
  assert.ok(d.evidence.length > 0, "must carry fact evidence");
  // No raw provider text / payload leaks into evidence.
  const blob = JSON.stringify(d);
  assert.ok(!/input_tokens|output_tokens|prompt|secret|argv/i.test(blob), "no provider payload echo");
});

test("M12-21 + 第 311 批: completed + thinking 带正文 + metrics → 仍 no_effect / completed_empty", () => {
  // 思考正文不是可用产出：没有助手正文/工具/命令/写入的 completed 仍判零产出。
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "thinking", text: "I considered the approach in detail.", ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.event", kind: "metrics", tokens: { input: 0, output: 0 }, ts: "2026-08-12T10:00:03.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:04.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect");
  assert.equal(d.code, "completed_empty");
  assert.ok(!JSON.stringify(d).includes("I considered the approach"), "diagnosis never echoes thinking text");
});

test("M12-21: completed + metrics-only (no runtime_activity) is still transport → completed_empty", () => {
  // A result-success path that emitted zero-usage metrics but no assistant text
  // and no tools. Metrics alone is transport activity → completed_empty.
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "metrics", tokens: { input: 0, output: 0 }, ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:02.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect");
  assert.equal(d.code, "completed_empty");
});

test("M12-21 guard: completed + non-empty assistant text → none (valid completion)", () => {
  // Usable effect = non-empty assistant text → NOT completed-empty.
  const events = [
    { type: "run.submitted", agentId: "reviewer", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "metrics", tokens: { input: 12, output: 8 }, ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "review looks good" }], ts: "2026-08-12T10:00:03.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:04.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "assistant text is a usable effect → valid completion");
  assert.equal(d.code, null);
});

test("M12-21 guard: completed + command exit 0 → none (valid command-only run)", () => {
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "command", command: "npm test", exitCode: 0, ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:03.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "command exit 0 is a usable effect → valid completion");
  assert.equal(d.code, null);
});

test("M12-21 guard: completed + file_written → none (valid file-only run)", () => {
  const events = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "file_written", path: "src/a.js", ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:03.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "file_written is a usable effect → valid completion");
  assert.equal(d.code, null);
});

test("M12-21 guard: completed + tool_use/tool_result → none (valid pure-tool run)", () => {
  const events = [
    { type: "run.submitted", agentId: "researcher", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "tool_use", tool: "Grep", input: {}, ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.event", kind: "tool_result", tool: "Grep", isError: false, ts: "2026-08-12T10:00:03.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:04.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "tool activity is a usable effect → valid completion");
  assert.equal(d.code, null);
});

test("M12-21 guard: completed minimal stub with NO transport activity → none (m12-9 contract)", () => {
  // A synthetic completed stub that lacks runtime_activity/metrics/thinking
  // must NOT be misread as completed-empty. This is the m12-9 completed
  // non-delivery contract: no transport activity → no completed-empty gate.
  const events = [
    { type: "run.submitted", agentId: "researcher", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "no transport activity → stays none");
  assert.equal(d.code, null);
});

test("M12-21: failed run no_effect keeps null code (completed_empty is completion-only)", () => {
  // The existing failed no_effect path must NOT adopt completed_empty — that
  // code labels a successful-completion-with-no-effect, not a failed run.
  const events = [
    { type: "run.submitted", agentId: "coder_hq", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading..." }], ts: "2026-08-12T10:00:30.000Z" },
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-08-12T10:05:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", ts: "2026-08-12T10:05:01.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect");
  assert.equal(d.code, null, "failed no_effect is NOT completed_empty");
});

// ---------------------------------------------------------------------------
// M12-21B gap #2 (historical retrofit, trim): whitespace-only assistant text
// is NOT a usable effect. assessRunEvidence._hasNonEmptyTextPart trims, so the
// historical evidence retrofit treats whitespace-only output as no effect — the
// read-only counterpart to the live ProcessBackend marker test. Live and
// historical decisions cannot diverge on blank output.
// ---------------------------------------------------------------------------
test("M12-21B: completed + transport activity + WHITESPACE-ONLY assistant text → completed_empty (retrofit trims)", () => {
  // A historical transcript (no durable marker) whose only assistant output is
  // whitespace. The retrofit must trim and project completed_empty.
  const events = [
    { type: "run.submitted", agentId: "reviewer", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "   \n\t  " }], ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:03.000Z" },
  ];
  const d = diagnoseFailure(events);
  assert.equal(d.category, "no_effect", "whitespace-only text is no usable effect");
  assert.equal(d.code, "completed_empty", "retrofit projects completed_empty for blank output");
});

// ---------------------------------------------------------------------------
// M12-21B gap #1 / M12-21C trust boundary (durable marker): RunManager persists
// completionMarker on the accepted run.completed fact. It is a control-plane
// fact, so diagnoseFailure consumes it ONLY under a fail-closed run binding:
// a valid expectedRunId AND run.completed.runId === expectedRunId (same shape
// as run.delivery_failed / run.isolation_violation). No expectedRunId, a
// cross-run marker, a missing runId, or an unknown marker value must NOT drive
// no_effect/completed_empty. The evidence retrofit above is unchanged and does
// not consult completionMarker, so historical transcripts without a bound
// marker are still covered exactly as before.
// ---------------------------------------------------------------------------

const MARKER_RUN = "run_marker_a";

function markerBaseEvents(runId, completionMarker) {
  // A no-transport completion (no runtime_activity/metrics) so the ONLY thing
  // that can project completed_empty here is the durable marker — the retrofit
  // cannot fire without transport activity. runId is bound on every fact.
  const completed = { type: "run.completed", runId, backendSessionId: "bs-1", messageCount: 0, ts: "2026-08-12T10:00:01.000Z" };
  if (completionMarker !== undefined) completed.completionMarker = completionMarker;
  return [
    { type: "run.submitted", runId, agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.state_change", runId, from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:01.000Z" },
    completed,
  ];
}

test("M12-21C: same-run bound marker → completed_empty (valid expectedRunId + runId match)", () => {
  const events = markerBaseEvents(MARKER_RUN, "completed_empty");
  const d = diagnoseFailure(events, MARKER_RUN);
  assert.equal(d.category, "no_effect", "bound same-run marker → no_effect even with no transport activity");
  assert.equal(d.code, "completed_empty");
  assert.ok(d.evidence.some((e) => /completionMarker=completed_empty/.test(e.fact)), "evidence cites the durable marker");
});

test("M12-21C: cross-run marker is ignored (runId !== expectedRunId) → none", () => {
  // A concatenated/corrupt transcript: the requested run (MARKER_RUN) completed
  // with no marker of its own, but a DIFFERENT run's run.completed carries the
  // marker. The cross-run marker must NOT pollute the requested run.
  const events = [
    ...markerBaseEvents(MARKER_RUN, undefined),
    { type: "run.completed", runId: "run_marker_other", backendSessionId: "bs-2", messageCount: 0, completionMarker: "completed_empty", ts: "2026-08-12T10:00:02.000Z" },
  ];
  const d = diagnoseFailure(events, MARKER_RUN);
  assert.equal(d.category, "none", "cross-run marker must not drive completed_empty");
  assert.equal(d.code, null);
});

test("M12-21C: unbound caller (no expectedRunId) → marker NOT consumed → none", () => {
  // No expectedRunId: an unbound caller must never attribute completed-empty.
  const events = markerBaseEvents(MARKER_RUN, "completed_empty");
  const d = diagnoseFailure(events);
  assert.equal(d.category, "none", "unbound caller ignores the durable marker");
  assert.equal(d.code, null);
});

test("M12-21C: run.completed missing runId is NOT consumed (fail-closed binding) → none", () => {
  // A run.completed with a marker but no runId envelope cannot be bound to the
  // requested run → ignored (defends against malformed/hand-crafted facts).
  const events = [
    { type: "run.submitted", runId: MARKER_RUN, agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.state_change", runId: MARKER_RUN, from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.completed", backendSessionId: "bs-1", messageCount: 0, completionMarker: "completed_empty", ts: "2026-08-12T10:00:01.000Z" },
  ];
  const d = diagnoseFailure(events, MARKER_RUN);
  assert.equal(d.category, "none", "missing runId → marker not bound → none");
  assert.equal(d.code, null);
});

test("M12-21C: unknown marker value is NOT consumed (closed-set only, even when bound) → none", () => {
  // Bound to the right run, but the marker is not the closed-set member.
  // RunManager never persists raw values, so this could only appear in a
  // hand-crafted/legacy transcript; it is not trusted.
  const events = markerBaseEvents(MARKER_RUN, "totally_raw_value");
  const d = diagnoseFailure(events, MARKER_RUN);
  assert.equal(d.category, "none", "unknown marker value ignored even when bound");
  assert.equal(d.code, null);
});

test("M12-21C: valid completion (assistant text) bound → none, no marker projected", () => {
  // Real assistant output is a usable effect; run.completed carries no marker.
  const events = [
    { type: "run.submitted", runId: MARKER_RUN, agentId: "reviewer", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", runId: MARKER_RUN, kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", runId: MARKER_RUN, kind: "message", role: "assistant", parts: [{ type: "text", text: "review looks good" }], ts: "2026-08-12T10:00:02.000Z" },
    { type: "run.state_change", runId: MARKER_RUN, from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:03.000Z" },
    { type: "run.completed", runId: MARKER_RUN, backendSessionId: "bs-1", messageCount: 1, ts: "2026-08-12T10:00:03.000Z" },
  ];
  const d = diagnoseFailure(events, MARKER_RUN);
  assert.equal(d.category, "none", "valid completion is not diagnosed as no-effect");
  assert.equal(d.code, null);
});

// ---------------------------------------------------------------------------
// M12-21 Lead correction: the single general diagnosis-code SSOT + the
// category-code pair check that BOTH the kernel (diagnoseFailure) and the wire
// (run_diagnose / run_await_result) project through. No second hand-maintained
// enum; completed_empty is NOT folded into PROVIDER_DIAGNOSIS_CODES.
// ---------------------------------------------------------------------------

test("M12-24: DIAGNOSIS_CODES is the single general SSOT (auth ∪ capacity ∪ no-effect ∪ dispatch-resolution ∪ read-only-worktree)", () => {
  assert.deepEqual(
    [...DIAGNOSIS_CODES],
    [...PROVIDER_DIAGNOSIS_CODES, ...PROVIDER_CAPACITY_DIAGNOSIS_CODES, ...PROVIDER_POLICY_DIAGNOSIS_CODES, ...NO_EFFECT_DIAGNOSIS_CODES, ...DISPATCH_RESOLUTION_DIAGNOSIS_CODES, ...READ_ONLY_WORKTREE_DIAGNOSIS_CODES],
  );
  // completed_empty is present and is the only no-effect code.
  assert.ok(DIAGNOSIS_CODES.includes("completed_empty"));
  assert.deepEqual([...NO_EFFECT_DIAGNOSIS_CODES], ["completed_empty"]);
  // Contract #2: completed_empty is NOT folded into PROVIDER_DIAGNOSIS_CODES.
  assert.equal(PROVIDER_DIAGNOSIS_CODES.includes("completed_empty"), false);
  // Every provider code is a member of the general SSOT (no drift).
  for (const c of PROVIDER_DIAGNOSIS_CODES) assert.ok(DIAGNOSIS_CODES.includes(c));
  for (const c of PROVIDER_CAPACITY_DIAGNOSIS_CODES) assert.ok(DIAGNOSIS_CODES.includes(c));
  for (const c of DISPATCH_RESOLUTION_DIAGNOSIS_CODES) assert.ok(DIAGNOSIS_CODES.includes(c));
  for (const c of READ_ONLY_WORKTREE_DIAGNOSIS_CODES) assert.ok(DIAGNOSIS_CODES.includes(c));
});

test("M12-21: isValidDiagnosisCode enforces exact category-code pairs (fail closed)", () => {
  // Valid pairs.
  for (const c of PROVIDER_DIAGNOSIS_CODES) {
    assert.equal(isValidDiagnosisCode("provider_auth", c), true, `provider_auth × ${c} is valid`);
  }
  for (const c of PROVIDER_CAPACITY_DIAGNOSIS_CODES) {
    assert.equal(isValidDiagnosisCode("provider_capacity", c), true, `provider_capacity × ${c} is valid`);
  }
  assert.equal(isValidDiagnosisCode("no_effect", "completed_empty"), true, "no_effect × completed_empty is valid");
  for (const c of DISPATCH_RESOLUTION_DIAGNOSIS_CODES) {
    assert.equal(isValidDiagnosisCode("unknown", c), true, `unknown × ${c} is valid`);
  }
  for (const c of READ_ONLY_WORKTREE_DIAGNOSIS_CODES) {
    assert.equal(isValidDiagnosisCode("unknown", c), true, `unknown × ${c} is valid`);
  }
  // Invalid pairings: a provider code under no_effect, or completed_empty under provider_auth.
  assert.equal(isValidDiagnosisCode("no_effect", "unauthorized"), false, "provider code under no_effect is invalid");
  assert.equal(isValidDiagnosisCode("provider_auth", "completed_empty"), false, "completed_empty under provider_auth is invalid");
  // Every other category never carries a code.
  for (const category of DIAGNOSIS_CATEGORIES) {
    if (category === "provider_auth" || category === "provider_capacity" || category === "no_effect") continue;
    assert.equal(isValidDiagnosisCode(category, "completed_empty"), false, `${category} never carries a code`);
    assert.equal(isValidDiagnosisCode(category, "unauthorized"), false, `${category} never carries a code`);
  }
  // Non-arguments fail closed.
  assert.equal(isValidDiagnosisCode("provider_auth", null), false);
  assert.equal(isValidDiagnosisCode("provider_auth", undefined), false);
  assert.equal(isValidDiagnosisCode(null, "unauthorized"), false);
  assert.equal(isValidDiagnosisCode("not_a_category", "unauthorized"), false);
});

test("0070（会审 sol）: 控制面自己观察到的体征事实不当作 provider 曾在出流的证据，也不算 worker 事件", () => {
  const base = [
    { type: "session.created", backend: "process", backendSessionId: "proc_4321", ts: "2026-10-13T06:00:00.000Z" },
    { type: "run.submitted", ts: "2026-10-13T06:00:00.100Z" },
  ];
  const observed = (status, ts) => ({ type: "run.event", kind: "runtime_activity", status, ts });
  const exit = [
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-10-13T06:30:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-13T06:30:00.010Z" },
  ];
  // 只有三条取样事实，之后静默超过 120s 退出码 1：此前会被读成 provider_disconnect（"≥3 条 run.event + 静默 + 崩溃"）。
  const onlyObserved = [
    ...base,
    observed("process_active", "2026-10-13T06:05:30.000Z"),
    observed("files_changed", "2026-10-13T06:11:00.000Z"),
    observed("process_active", "2026-10-13T06:16:30.000Z"),
    ...exit,
  ];
  const d = diagnoseFailure(onlyObserved);
  assert.equal(d.category, "crash", "本机活动不能证明 provider 曾正常出流");
  assert.ok(d.evidence.some((e) => /^进程退出前未观察到任何 worker 事件/.test(e.fact)), "零 worker 事件的事实照旧附上");
  // provider 流里出来的事件照旧算：三条 streaming + 静默 + 崩溃 → provider_disconnect。
  const streamed = [
    ...base,
    observed("streaming", "2026-10-13T06:05:30.000Z"),
    observed("streaming", "2026-10-13T06:06:30.000Z"),
    observed("streaming", "2026-10-13T06:07:30.000Z"),
    ...exit,
  ];
  assert.equal(diagnoseFailure(streamed).category, "provider_disconnect");
});

test("第 312 批：model_request 不计入 provider_disconnect 的事件数，也不改变 completed_empty", () => {
  const base = [
    { type: "session.created", backend: "process", backendSessionId: "proc_4321", ts: "2026-10-13T06:00:00.000Z" },
    { type: "run.submitted", ts: "2026-10-13T06:00:00.100Z" },
  ];
  const observed = (status, ts) => ({ type: "run.event", kind: "runtime_activity", status, ts });
  const exit = [
    { type: "run.error", phase: "wait", error: "process exited with code 1", ts: "2026-10-13T06:30:00.000Z" },
    { type: "run.state_change", to: "failed", reason: "backend_error", ts: "2026-10-13T06:30:00.010Z" },
  ];
  const modelReq = (ts) => ({
    type: "run.event", kind: "model_request", basis: "turn", outputTokens: 5, generationMs: 10, ts,
  });
  const twoReal = [
    ...base,
    observed("streaming", "2026-10-13T06:05:30.000Z"),
    observed("streaming", "2026-10-13T06:06:30.000Z"),
    modelReq("2026-10-13T06:07:00.000Z"),
    modelReq("2026-10-13T06:07:10.000Z"),
    modelReq("2026-10-13T06:07:20.000Z"),
    ...exit,
  ];
  assert.equal(diagnoseFailure(twoReal).category, "crash",
    "model_request 不计入死前 run.event 条数（仍只有 2 条真活动 → 不判 provider_disconnect）");
  const completedEvents = (extra) => [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "initialized", ts: "2026-08-12T10:00:01.000Z" },
    { type: "run.event", kind: "metrics", tokens: { input: 1, output: 1 }, ts: "2026-08-12T10:00:02.000Z" },
    ...extra,
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:04.000Z" },
  ];
  const without = diagnoseFailure(completedEvents([]));
  const withReq = diagnoseFailure(completedEvents([modelReq("2026-08-12T10:00:03.000Z")]));
  assert.deepEqual(withReq, without, "model_request 不改变 completed_empty 判定/证据");
  assert.equal(withReq.category, "no_effect");
  assert.equal(withReq.code, "completed_empty");
  const minimal = [
    { type: "run.submitted", agentId: "coder_low", ts: "2026-08-12T10:00:00.000Z" },
    { type: "run.state_change", from: "running", to: "completed", reason: "done", ts: "2026-08-12T10:00:04.000Z" },
  ];
  const minimalWithReq = diagnoseFailure([
    ...minimal.slice(0, 1),
    modelReq("2026-08-12T10:00:01.000Z"),
    minimal[1],
  ]);
  assert.deepEqual(minimalWithReq, diagnoseFailure(minimal), "最小 stub completed 仍是 none，model_request 不把它变成 completed_empty");
});

test("zcode 静默收口证据: 只写原文能证的事——无取样结论不写「无生命体征」，也不断言转录里没有上游信号（会审 sol / deepseek-flash Q5）", () => {
  const runId = "run_zcode_closeout_facts";
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-14T09:00:01.000Z" },
    { type: "run.error", phase: "wait", error: "HTTP 429: too many requests (transient, retried)", runId, ts: "2026-10-14T09:00:10.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-10-14T09:01:00.000Z" },
    {
      type: "run.error", phase: "wait", runId, ts: "2026-10-14T09:06:00.000Z",
      // 进程活动取样不可用时，零 part 门的文案不带取样结论。
      error: "zcode thinking budget exceeded (no turn parts observed for 120 consecutive polls, silentTimeout absent — bounded exit)",
    },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-14T09:06:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "provider_disconnect");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.ok(!/无生命体征/.test(joined), "文案没有取样结论时不写无生命体征");
  assert.match(joined, /静默到点后/);
  assert.ok(!/没有上游|未发出/.test(joined), "转录里有过上游 429，证据不得断言没有上游信号");
  assert.match(joined, /收口本身不带上游原因/);
});

// ---------------------------------------------------------------------------
// 2026-10-15：kimi-web 静默收口 → 逐门判定（与 zcode 门表同槽位 4.6）。
//
// kimi-web 车道（src/backends/kimiWeb.js）的 turn 迟迟没有进展时有界收口，
// run.error(phase:wait) 的文案由控制面自己写、以门表前缀开头。收口本身不带上游原因；
// 收口时 serve 有没有被问到、当时怎么答决定类别与事实：
//   - turn 一直没出现（silentTimeout 到点 / silentTimeout 缺席时的拍数兜底）→
//     provider_disconnect，证据写明收口没有向 serve 取证、三种上游原因不可区分；
//   - 停滞到点 + serve 作证本轮不活跃 → provider_disconnect；
//   - 停滞到点 + serve 不应答 → unknown（serve 状态未知，不冒充已知的 provider 中断）；
//   - serve 一直作证在跑、输出不增长到封顶 → provider_disconnect；
//   - 两道历史门（8 拍无增长 / 不带证词子句的自适应停滞）→ provider_disconnect，
//     证据写明收口时没有向 serve 取证。
// 锚定前缀只匹配这些收口文案的开头（恰好引用它们的其它错误不命中）；门表排在
// auth/config/capacity 之后、no_effect/crash 之前；空答复收口不在门表内。
// ---------------------------------------------------------------------------

const KIMI_CLOSEOUT_RUN = "run_kimi_closeout";

function kimiCloseoutEvents(runId, error, extra = []) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-15T09:00:01.000Z" },
    ...extra,
    { type: "run.error", phase: "wait", runId, ts: "2026-10-15T09:15:05.000Z", error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-15T09:15:05.000Z" },
  ];
}

function kimiCloseoutDiagnosis(error, extra) {
  return diagnoseFailure(kimiCloseoutEvents(KIMI_CLOSEOUT_RUN, error, extra), KIMI_CLOSEOUT_RUN);
}

test("kimi-web 静默收口: silent_timeout 门（turn 一直未出现）→ provider_disconnect + 三种原因不可区分", () => {
  const d = kimiCloseoutDiagnosis(
    "silent timeout: turn for this prompt not observed within 900000ms (provider may have silently rejected)",
  );
  assert.equal(d.category, "provider_disconnect", "turn 一直没出现的有界收口 → provider 流中断");
  assert.equal(d.code, null, "provider_disconnect 不带 code");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /silent_timeout 门/, "证据说明是哪一道门收口");
  assert.match(joined, /上游拒绝、serve 未受理与网络中断在本转录内无法区分/, "turn 未出现的门：收口不带原因，三种原因不可区分");
  assert.match(joined, /收口本身不带上游原因/);
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
});

test("kimi-web 静默收口: silentTimeout 缺席时的拍数兜底门 → provider_disconnect", () => {
  const d = kimiCloseoutDiagnosis(
    "turn stalled (no progress): turn not observed for 8 consecutive polls (bounded exit, silentTimeout absent)",
  );
  assert.equal(d.category, "provider_disconnect");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /turn_absent 门/, "证据说明是哪一道门收口");
  assert.match(joined, /上游拒绝、serve 未受理与网络中断在本转录内无法区分/);
  assert.match(joined, /收口本身不带上游原因/);
});

test("kimi-web 静默收口: 停滞到点 + serve 作证本轮不活跃 → provider_disconnect（14010ms 读数不误判 auth）", () => {
  const d = kimiCloseoutDiagnosis(
    "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit); attestation: inactive — the serve reports the turn NOT active (likely a true stall; probe the session before re-dispatching)",
  );
  assert.equal(d.category, "provider_disconnect", "serve 明确作证本轮不活跃 → 已知的停滞");
  assert.notEqual(d.category, "provider_auth", "毫秒读数里的 401 数字串不得判成认证失败");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /stalled_attestation_inactive 门/, "证据说明是哪一道门收口");
  assert.match(joined, /serve 作证本轮已不活跃/);
  assert.match(joined, /收口本身不带上游原因/);
});

test("kimi-web 静默收口: 停滞到点 + serve 不应答 → unknown（serve 状态未知），证词计数不混淆两态", () => {
  const d = kimiCloseoutDiagnosis(
    "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit; 3 prior liveness attestation(s) since the last output growth); attestation: unavailable — the attestation probe failed (unknown liveness; do NOT assume the serve is dead — probe the session, then diagnose)",
  );
  assert.equal(d.category, "unknown", "serve 不应答 = 状态未知，不冒充已知的 provider 侧中断");
  assert.equal(d.code, null);
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /stalled_attestation_unavailable 门/, "先前的证词计数不得把 unavailable 读成 inactive");
  assert.match(joined, /serve 不应答，serve 的状态未知/);
  assert.match(joined, /收口本身不带上游原因/);
});

test("kimi-web 静默收口: serve 一直作证在跑、输出不增长到封顶 → provider_disconnect", () => {
  const d = kimiCloseoutDiagnosis(
    "turn stalled: serve-attested silence since the last output growth exceeded the 30min cap (1900000ms across 7 attestation(s); adaptive budget diagnostics: floor 60000ms / ×3 / ceiling 240000ms) — bounded exit despite liveness (the serve keeps attesting an active turn that never lands output)",
  );
  assert.equal(d.category, "provider_disconnect", "证词封顶门 → provider 流中断");
  assert.notEqual(d.category, "provider_auth");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /serve_attested_cap 门/, "证据说明是哪一道门收口");
  assert.match(joined, /serve 一直作证本轮在跑，但输出一直不增长/);
  assert.match(joined, /收口本身不带上游原因/);
});

test("kimi-web 静默收口（历史门）: 8 拍无增长 → provider_disconnect + 收口时没有向 serve 取证", () => {
  const d = kimiCloseoutDiagnosis(
    "turn stalled (no progress): turn state unchanged and no steps/frames growth for 8 consecutive polls (bounded exit)",
  );
  assert.equal(d.category, "provider_disconnect");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /legacy_poll_no_growth 门/, "证据说明是哪一种历史门");
  assert.match(joined, /收口时没有向 serve 取证/);
  assert.match(joined, /收口本身不带上游原因/);
});

test("kimi-web 静默收口（历史门）: 不带证词子句的自适应停滞 → provider_disconnect + 收口时没有向 serve 取证", () => {
  const d = kimiCloseoutDiagnosis(
    "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit)",
  );
  assert.equal(d.category, "provider_disconnect");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /legacy_adaptive_budget 门/, "没有 attestation 子句的文案落到历史门");
  assert.match(joined, /收口时没有向 serve 取证/);
  assert.match(joined, /收口本身不带上游原因/);
  assert.ok(!/stalled_attestation_/.test(joined), "历史门不得被读成带证词的现行门");
});

test("kimi-web 静默收口: 轮内有活动但无产出 → 门表先于 no_effect 判 provider_disconnect", () => {
  // 收口 run 的轮内通常已有 tool_use / assistant text（读上下文），而无 file_written /
  // command exit0——旧读法落到 no_effect，读不出"这是收口门杀的"。
  const d = kimiCloseoutDiagnosis(
    "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit); attestation: inactive — the serve reports the turn NOT active (likely a true stall; probe the session before re-dispatching)",
    [
      { type: "run.event", kind: "tool_use", tool: "Read", input: {}, runId: KIMI_CLOSEOUT_RUN, ts: "2026-10-15T09:05:00.000Z" },
      { type: "run.event", kind: "tool_result", tool: "Read", output: "redacted", runId: KIMI_CLOSEOUT_RUN, ts: "2026-10-15T09:05:01.000Z" },
      { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading…" }], runId: KIMI_CLOSEOUT_RUN, ts: "2026-10-15T09:06:00.000Z" },
    ],
  );
  assert.equal(d.category, "provider_disconnect", "有活动无产出的收口 run：门表在 no_effect 之前");
  assert.ok(!d.evidence.some((e) => /无 file_written/.test(e.fact)), "不得落 no_effect 的事实");
});

test("kimi-web 静默收口: 七种文案的门 → 类别映射（每条都带「哪道门 + 收口不带上游原因」两条事实）", () => {
  const cases = [
    { gate: "silent_timeout", category: "provider_disconnect", error: "silent timeout: turn for this prompt not observed within 60000ms (provider may have silently rejected)" },
    { gate: "turn_absent", category: "provider_disconnect", error: "turn stalled (no progress): turn not observed for 8 consecutive polls (bounded exit, silentTimeout absent)" },
    { gate: "stalled_attestation_inactive", category: "provider_disconnect", error: "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit); attestation: inactive — the serve reports the turn NOT active (likely a true stall; probe the session before re-dispatching)" },
    { gate: "stalled_attestation_unavailable", category: "unknown", error: "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit); attestation: unavailable — the attestation probe failed (unknown liveness; do NOT assume the serve is dead — probe the session, then diagnose)" },
    { gate: "serve_attested_cap", category: "provider_disconnect", error: "turn stalled: serve-attested silence since the last output growth exceeded the 30min cap (1900000ms across 7 attestation(s); adaptive budget diagnostics: floor 60000ms / ×3 / ceiling 240000ms) — bounded exit despite liveness (the serve keeps attesting an active turn that never lands output)" },
    { gate: "legacy_poll_no_growth", category: "provider_disconnect", error: "turn stalled (no progress): turn state unchanged and no steps/frames growth for 8 consecutive polls (bounded exit)" },
    { gate: "legacy_adaptive_budget", category: "provider_disconnect", error: "turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit)" },
  ];
  for (const c of cases) {
    const d = kimiCloseoutDiagnosis(c.error);
    assert.equal(d.category, c.category, `${c.gate} 门的类别`);
    assert.equal(d.evidence.length, 2, `${c.gate} 门两条事实（哪道门 + 收口本身不带上游原因）`);
    assert.ok(d.evidence.every((e) => e.eventType === "run.error"), `${c.gate} 门证据指向 run.error`);
    const joined = d.evidence.map((e) => e.fact).join(" ");
    assert.match(joined, new RegExp(`${c.gate} 门`), `${c.gate} 门：证据说明是哪道门`);
    assert.match(joined, /收口本身不带上游原因/, `${c.gate} 门：证据写明收口不带上游原因`);
  }
});

test("kimi-web 静默收口: 毫秒读数含 401/429 数字串 → 仍按门表归类（不误判 auth/capacity）", () => {
  // 真实形状：读数只有独立数字边界（401872ms / 429140ms / 14010ms），没有独立 401/429。
  const legs = [
    {
      gate: /stalled_attestation_inactive 门/,
      error: "turn stalled (no progress): silent stretch 401872ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit); attestation: inactive — the serve reports the turn NOT active (likely a true stall; probe the session before re-dispatching)",
    },
    {
      gate: /legacy_adaptive_budget 门/,
      error: "turn stalled (no progress): silent stretch 429140ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit)",
    },
    {
      gate: /silent_timeout 门/,
      error: "silent timeout: turn for this prompt not observed within 429401ms (provider may have silently rejected)",
    },
  ];
  for (const leg of legs) {
    const d = kimiCloseoutDiagnosis(leg.error);
    assert.equal(d.category, "provider_disconnect", `读数里的 401/429 数字串不得改类别：${leg.error.slice(0, 40)}…`);
    assert.match(d.evidence.map((e) => e.fact).join(" "), leg.gate);
  }
});

test("kimi-web 静默收口: 只是引用收口文案的其它错误不命中门表", () => {
  const quoted = [
    'relayed upstream note: "silent timeout: turn for this prompt not observed within 60000ms (provider may have silently rejected)"',
    "backend error before closeout: turn stalled (no progress): silent stretch 300544ms exceeded adaptive budget 60000ms floor / ×3 / 240000ms ceiling; max recovered gap this turn 14010ms (bounded exit)",
  ];
  for (const error of quoted) {
    const d = kimiCloseoutDiagnosis(error);
    assert.equal(d.category, "unknown", "引用不是收口本体：没有别的信号时落兜底 unknown");
    assert.ok(!d.evidence.some((e) => /有界收口/.test(e.fact)), "不得带门表事实");
  }
});

test("kimi-web 空答复收口: 不在门表内——照既有优先级走（命令证据 / 有活动无产出 / 兜底）", () => {
  const closeout = "kimi turn completed without assistant text (state=completed, no text frames — refusing to fabricate completion)";
  // ① 有通过的命令证据 → 既有 4.5 槽位先判 evidence_passed_backend_failed。
  const withCommand = kimiCloseoutDiagnosis(closeout, [
    { type: "run.event", kind: "command", command: "npm test", exitCode: 0, runId: KIMI_CLOSEOUT_RUN, ts: "2026-10-15T09:10:00.000Z" },
  ]);
  assert.equal(withCommand.category, "evidence_passed_backend_failed", "命令证据 → 既有提升规则不变");
  // ② 有活动无产出 → no_effect。
  const withActivity = kimiCloseoutDiagnosis(closeout, [
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading…" }], runId: KIMI_CLOSEOUT_RUN, ts: "2026-10-15T09:10:00.000Z" },
  ]);
  assert.equal(withActivity.category, "no_effect", "有活动无产出 → no_effect 不变");
  // ③ 其余 → 兜底 unknown。
  const bare = kimiCloseoutDiagnosis(closeout);
  assert.equal(bare.category, "unknown", "无信号 → 终态兜底不搬新类别");
  for (const d of [withCommand, withActivity, bare]) {
    assert.ok(!d.evidence.some((e) => /kimi-web 有界收口/.test(e.fact)), "空答复收口不得带门表事实");
  }
});

test("kimi-web 收口排序: 带上游错误正文的 kimi turn failed (… 429 …) → 仍 provider_capacity（门表不抢）", () => {
  const d = kimiCloseoutDiagnosis("kimi turn failed (turn state=failed, error: 429 Too Many Requests)");
  assert.equal(d.category, "provider_capacity", "上游真发了额度错误文本 → provider_capacity 先判");
  assert.equal(d.code, "rate_limited");
});

// ---------------------------------------------------------------------------
// TD-354（第 124 批）：kimi-web 上游服务端失败（provider.api_error）→
// provider_disconnect。
//
// 真实样本（kimi-web 车道 11-19、11-20 两次撞上 Kimi 服务端故障）：turn 以
// outcome=failed 收口，backend 的 turnFailureText 把轮 error 的 code/message 拼成
// run.error(phase:wait)：
//   kimi turn failed (turn t_1b5c97b03f0c, error: provider.api_error: The server
//   had an error while processing your request)
// 旧读法落 no_effect/unknown，读不出这是服务商故障。契约：
//   - 本运行最后一条 run.error 是 phase:wait 的这个形状、且错误码恰为
//     provider.api_error → provider_disconnect，一条固定事实，不回显上游报文、
//     不给处方；
//   - 识别边界收紧：整条字符串就是控制面那句话——码后接 ": "+报文直到收尾 ")"，
//     或只有码且紧跟 ")" 结束；报文可含换行（kimi 的 message 原样拼入、JSONL 也
//     原样保留）；截断（少了收尾 ")"）、")" 后还有附文、带外层前缀的改写都不认；
//     phase 不是 wait 不认；
//   - 其它 kimi 错误码（没有真实样本）保持原归类，不冒充服务端失败；
//   - 排序：同报文带 401/429 仍归 auth/capacity，有产出的运行仍归
//     evidence_passed_backend_failed，报文带网络不可达信号时保留网络证据；
//   - 只认最后一条：更早的 provider.api_error 不抢其后真终局错误（进程退出 → crash）。
// 诚实上限：kimiWeb 的 turnErrorText 会把「只有 message、没有 code」的错误拼成与
// code+message 相同的文本——规则无法区分二者，本批不改格式器。
// ---------------------------------------------------------------------------

const KIMI_API_ERROR_RUN = "run_kimi_api_error";
const KIMI_API_ERROR_REAL =
  "kimi turn failed (turn t_1b5c97b03f0c, error: provider.api_error: The server had an error while processing your request)";
const KIMI_API_ERROR_FACT = "kimi 上游返回 provider.api_error（服务端错误）";

function kimiApiErrorEvents(runId, error, { extra = [], lastError, phase = "wait" } = {}) {
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-20T09:00:01.000Z" },
    ...extra,
    { type: "run.error", phase, runId, ts: "2026-11-20T09:10:05.000Z", error },
  ];
  if (lastError !== undefined) {
    events.push({ type: "run.error", phase: "wait", runId, ts: "2026-11-20T09:11:05.000Z", error: lastError });
  }
  events.push({
    type: "run.state_change", to: "failed", reason: "backend_error", runId,
    ts: lastError !== undefined ? "2026-11-20T09:11:05.000Z" : "2026-11-20T09:10:05.000Z",
  });
  return events;
}

function kimiApiErrorDiagnosis(error, opts) {
  return diagnoseFailure(kimiApiErrorEvents(KIMI_API_ERROR_RUN, error, opts), KIMI_API_ERROR_RUN);
}

test("TD-354: kimi-web provider.api_error 真实形状 → provider_disconnect，证据不回显上游报文", () => {
  const d = kimiApiErrorDiagnosis(KIMI_API_ERROR_REAL, {
    extra: [
      { type: "run.event", kind: "tool_use", tool: "Read", input: {}, runId: KIMI_API_ERROR_RUN, ts: "2026-11-20T09:02:00.000Z" },
      { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading…" }], runId: KIMI_API_ERROR_RUN, ts: "2026-11-20T09:03:00.000Z" },
    ],
  });
  assert.equal(d.category, "provider_disconnect", "上游服务端失败 → provider 流中断一类归因，不再 no_effect/unknown");
  assert.equal(d.code, null, "provider_disconnect 不带 code");
  assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: KIMI_API_ERROR_FACT }],
    "一条固定句式事实（kimi 上游返回 provider.api_error）");
  const dumped = JSON.stringify(d.evidence);
  assert.ok(!dumped.includes("The server had an error"), "上游报文原文不得进证据");
  assert.ok(!dumped.includes("t_1b5c97b03f0c"), "turn id 不得进证据");
  assert.ok(!dumped.match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
});

test("TD-354: 其它 kimi 错误码没有真实样本 → 保持原归类（不冒充服务端失败）", () => {
  const other = "kimi turn failed (turn t_other, error: provider.upstream_timeout: upstream request took too long)";
  const active = kimiApiErrorDiagnosis(other, {
    extra: [
      { type: "run.event", kind: "tool_use", tool: "Read", input: {}, runId: KIMI_API_ERROR_RUN, ts: "2026-11-20T09:02:00.000Z" },
    ],
  });
  assert.equal(active.category, "no_effect", "有活动无产出 → 原归类 no_effect 不变");
  assert.ok(!active.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), "不得带 provider.api_error 事实");
  const bare = kimiApiErrorDiagnosis(other);
  assert.equal(bare.category, "unknown", "无信号 → 原兜底 unknown 不变");
  assert.ok(!bare.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), "不得带 provider.api_error 事实");
});

test("TD-354 绑定: 只认本运行最后一条 run.error——更早的 provider.api_error 不抢进程退出归类", () => {
  const d = kimiApiErrorDiagnosis(KIMI_API_ERROR_REAL, { lastError: "process exited with code 1" });
  assert.equal(d.category, "crash", "最后一条 run.error 是进程退出 → 照原路径 crash");
  assert.ok(!d.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), "更早的 api_error 不得带事实");
});

test("TD-354 锚定: 只是引用该文案/码被改写时不命中（宁漏贴勿误贴）", () => {
  for (const error of [
    "upstream relay: kimi turn failed (turn t_1, error: provider.api_error: The server had an error)",
    "kimi turn failed (turn t_1, error: provider.api_error_extra: The server had an error)",
  ]) {
    const d = kimiApiErrorDiagnosis(error);
    assert.notEqual(d.category, "provider_disconnect", `引用/改写不命中：${error.slice(0, 40)}…`);
    assert.ok(!d.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), "不得带 provider.api_error 事实");
  }
});

test("TD-354 只有码、没有报文的形状（…error: provider.api_error) 命中）", () => {
  const d = kimiApiErrorDiagnosis("kimi turn failed (turn t_1, error: provider.api_error)");
  assert.equal(d.category, "provider_disconnect", "码后紧跟收尾 ) 且字符串到此结束 → 命中");
  assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: KIMI_API_ERROR_FACT }]);
});

test("TD-354 多行报文命中（kimi 的 message 可含换行，formatter 与 JSONL 原样保留）", () => {
  for (const [label, nl] of [["LF", "\n"], ["CRLF", "\r\n"]]) {
    const error = `kimi turn failed (turn t_1, error: provider.api_error: The server had an error${nl}while processing your request)`;
    const d = kimiApiErrorDiagnosis(error);
    assert.equal(d.category, "provider_disconnect", `${label}：多行报文仍是明确的服务端失败，不得漏成 unknown`);
    assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: KIMI_API_ERROR_FACT }], `${label}：固定事实`);
    assert.ok(!JSON.stringify(d.evidence).includes("The server had an error"), `${label}：报文原文不进证据`);
  }
});

test("TD-354 边界收紧: 截断 / 收尾 ) 后有附文 / phase 不是 wait 都不命中", () => {
  const notMatched = [
    ["截断在报文中间（少了收尾 )）", "kimi turn failed (turn t_1, error: provider.api_error: The server had an error"],
    ["截断在码后面（少了收尾 )）", "kimi turn failed (turn t_1, error: provider.api_error"],
    ["只有码、收尾 ) 后还有附文", "kimi turn failed (turn t_1, error: provider.api_error) trailing text"],
    ["带报文、收尾 ) 后还有附文", "kimi turn failed (turn t_1, error: provider.api_error: The server had an error) trailing text"],
    ["码后先 ) 再附文", "kimi turn failed (turn t_1, error: provider.api_error) The server had an error"],
  ];
  for (const [label, error] of notMatched) {
    const d = kimiApiErrorDiagnosis(error);
    assert.notEqual(d.category, "provider_disconnect", `${label}：不命中`);
    assert.ok(!d.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), `${label}：不得带 provider.api_error 事实`);
  }
  // phase 不是 wait：spawn 阶段照原路径归 crash，delivery 阶段无其它信号 → unknown。
  for (const [phase, expected] of [["spawn", "crash"], ["delivery", "unknown"]]) {
    const d = kimiApiErrorDiagnosis(KIMI_API_ERROR_REAL, { phase });
    assert.equal(d.category, expected, `phase=${phase}：新规则不认，照原路径 ${expected}`);
    assert.ok(!d.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), `phase=${phase}：不得带 provider.api_error 事实`);
  }
});

test("TD-354 排序: 同报文带 401 → provider_auth；带 429 → provider_capacity；有产出 → evidence_passed_backend_failed", () => {
  const with401 = kimiApiErrorDiagnosis(
    "kimi turn failed (turn t_1, error: provider.api_error: API Error: 401 Authentication Fails)",
  );
  assert.equal(with401.category, "provider_auth", "报文里状态码写法的 401 → 更具体的认证规则先判");
  const with429 = kimiApiErrorDiagnosis(
    "kimi turn failed (turn t_1, error: provider.api_error: too many requests (429))",
  );
  assert.equal(with429.category, "provider_capacity", "报文里的限流文本 → 额度规则先判");
  assert.equal(with429.code, "rate_limited");
  const withAudit = kimiApiErrorDiagnosis(KIMI_API_ERROR_REAL, {
    extra: [
      { type: "run.evidence_audit", passed: true, runId: KIMI_API_ERROR_RUN, ts: "2026-11-20T09:05:00.000Z" },
    ],
  });
  assert.equal(withAudit.category, "evidence_passed_backend_failed", "有产出的运行仍归证据通过一类");
  for (const [label, d] of [["401", with401], ["429", with429], ["evidence_audit", withAudit]]) {
    assert.ok(!d.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT),
      `${label}：新规则不抢，不得带 provider.api_error 事实`);
  }
});

test("TD-354 排序: 报文含 ECONNREFUSED → 保留网络不可达证据（规则在网络规则之后）", () => {
  const d = kimiApiErrorDiagnosis(
    "kimi turn failed (turn t_1, error: provider.api_error: connect ECONNREFUSED 127.0.0.1:443)",
  );
  assert.equal(d.category, "provider_disconnect");
  // NETWORK_UNREACHABLE_FACT_TEXT 定义在本节之后的网络不可达小节；测试体在模块求值后执行。
  assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: NETWORK_UNREACHABLE_FACT_TEXT }],
    "更具体的网络证据保留：不是 provider.api_error 那条事实");
  assert.ok(!d.evidence.some((e) => e.fact === KIMI_API_ERROR_FACT), "网络证据取代通用服务端事实");
});

// ---------------------------------------------------------------------------
// 2026-10-30：deepseek-acp 报出的上游传输失败 → provider_disconnect（反馈
// fb_20261030T122616Z_sr9otr）。
//
// 真实样本 run_20261030122044630xal92g（deepseek-flash 只读会审席）：dsh 以
// JSON-RPC -32603 回绝 session/prompt，报文 "Internal error: turn failed:
// DeepSeek Messages transport failed"。会审席本来不写文件——run 有活动、无
// file_written / 无 command exit0，旧读法落 no_effect（"读完没产出"），读不出
// 根因是 harness 到上游的传输断了。文案前两段由控制面拼（deepSeekAcp.js 的
// promptPromise 收口 + processFrame reject），锚定它们 + -32603 + 单行
// "transport failed" 标记；同前缀的 "stream: duplicate message_start" 是流
// 协议异常，不命中（宁漏贴勿误贴）。契约：
//   - 命中 → provider_disconnect，两条固定短语事实（标记命中 + 更细原因不可
//     区分），不回显上游报文原文（"Internal error…"、"DeepSeek Messages"
//     不进证据）、不给处方；
//   - 真 401/额度文本仍按 auth/capacity 规则先判；有产出的运行仍归
//     evidence_passed_backend_failed。
// ---------------------------------------------------------------------------

const DEEPSEEK_TRANSPORT_RUN = "run_deepseek_transport";

function deepseekTransportEvents(runId, error, extra = []) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-10-30T12:20:01.000Z" },
    ...extra,
    { type: "run.error", phase: "wait", runId, ts: "2026-10-30T12:24:55.000Z", error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-10-30T12:24:55.000Z" },
  ];
}

// 只读会审席的轮内活动：读上下文（tool_use / assistant text），无文件写、无命令。
const DEEPSEEK_CONSULT_ACTIVITY = [
  { type: "run.event", kind: "tool_use", tool: "Read", input: {}, runId: DEEPSEEK_TRANSPORT_RUN, ts: "2026-10-30T12:21:00.000Z" },
  { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reviewing…" }], runId: DEEPSEEK_TRANSPORT_RUN, ts: "2026-10-30T12:22:00.000Z" },
];

const DEEPSEEK_TRANSPORT_ERROR =
  "deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: turn failed: DeepSeek Messages transport failed";

function deepseekTransportDiagnosis(error, extra = DEEPSEEK_CONSULT_ACTIVITY) {
  return diagnoseFailure(deepseekTransportEvents(DEEPSEEK_TRANSPORT_RUN, error, extra), DEEPSEEK_TRANSPORT_RUN);
}

test("deepseek-acp 上游传输失败: 真实文案 → provider_disconnect（非 no_effect），证据不回显报文原文", () => {
  const d = deepseekTransportDiagnosis(DEEPSEEK_TRANSPORT_ERROR);
  assert.equal(d.category, "provider_disconnect", "上游传输失败 → provider 流中断，不再误读 no_effect");
  assert.equal(d.code, null, "provider_disconnect 不带 code");
  assert.equal(d.evidence.length, 2, "两条事实（标记命中 + 更细原因不可区分）");
  assert.ok(d.evidence.every((e) => e.eventType === "run.error"), "证据指向 run.error");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.match(joined, /transport failed 标记/, "证据说明命中的是传输失败标记");
  assert.match(joined, /无法区分/, "证据如实写更细原因不可区分");
  assert.ok(!joined.includes("Internal error") && !joined.includes("DeepSeek Messages"),
    "上游报文原文（Internal error… / DeepSeek Messages…）不得进证据");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
  assert.ok(!d.evidence.some((e) => /无 file_written/.test(e.fact)), "不得落 no_effect 的事实");
});

test("deepseek-acp 同前缀的其它 -32603 报文（stream: duplicate message_start）→ 不命中（宁漏贴勿误贴）", () => {
  // 真实姊妹样本（run_20261030082505403xlpe1d）：同前缀同错误码，报文是流协议
  // 异常不是传输失败——照原路径走（有活动无产出 → no_effect）。
  const d = deepseekTransportDiagnosis(
    "deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: turn failed: DeepSeek Messages stream: duplicate message_start",
  );
  assert.equal(d.category, "no_effect", "流协议异常不虚构传输失败，照原路径走");
  assert.ok(!d.evidence.some((e) => /transport failed 标记/.test(e.fact)), "不得带传输失败事实");
});

test("deepseek-acp 上游传输失败: 只是引用这句文案的其它错误不命中（锚定控制面前缀）", () => {
  const d = deepseekTransportDiagnosis(`relayed upstream note: "${DEEPSEEK_TRANSPORT_ERROR}"`);
  assert.equal(d.category, "no_effect", "引用不是报错本体：照原路径走（有活动无产出）");
  assert.ok(!d.evidence.some((e) => /transport failed 标记/.test(e.fact)), "不得带传输失败事实");
});

test("deepseek-acp 上游传输失败排序: 有命令 exit0 产出 → 仍 evidence_passed_backend_failed（传输失败门不抢）", () => {
  const d = deepseekTransportDiagnosis(DEEPSEEK_TRANSPORT_ERROR, [
    { type: "run.event", kind: "command", command: "npm test", exitCode: 0, runId: DEEPSEEK_TRANSPORT_RUN, ts: "2026-10-30T12:23:00.000Z" },
  ]);
  assert.equal(d.category, "evidence_passed_backend_failed", "有产出的运行仍归「证据通过需人工确认」");
});

test("deepseek-acp 上游传输失败排序: 报文带真 401 文本 → 仍 provider_auth（auth 文本规则先判）", () => {
  const d = deepseekTransportDiagnosis(
    "deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: 401 Unauthorized after DeepSeek Messages transport failed",
  );
  assert.equal(d.category, "provider_auth", "上游真给了 401 文本 → provider_auth 先判，传输失败标记不抢");
  assert.equal(d.code, "unauthorized");
});

// ---------------------------------------------------------------------------
// 2026-11-07：连不上上游的网络不可达信号 → provider_disconnect（批 83 W1）。
//
// 真实转录 9 例全部误读成 crash / no_effect，原话形如：claude-code "API Error:
// Can't reach the API server — check your internet or DNS (ENOTFOUND)"；
// kimi-web "fetch failed"、"kimi turn failed (turn state=failed, error: OAuth
// request to https://auth.kimi.com/api/oauth/token failed: fetch failed:
// Connect Timeout Error …)"。契约：最后一条 run.error 命中信号闭集（词边界、
// 大小写不敏感）→ provider_disconnect，一条固定句式事实，不回显原文；同文本带
// 401 → provider_auth、带 429 额度文本 → provider_capacity（更具体的规则先判）；
// 有通过的证据审计 → evidence_passed_backend_failed；不含信号的崩溃文本归类与
// 现在相同；信号只在较早的 run.error、最后一条是别的 → 不归本条。
// ---------------------------------------------------------------------------

const NET_UNREACHABLE_RUN = "run_net_unreachable";

function netUnreachableEvents(error, extra = [
  { type: "run.event", kind: "tool_use", tool: "Read", input: {}, runId: NET_UNREACHABLE_RUN, ts: "2026-11-07T10:01:00.000Z" },
]) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId: NET_UNREACHABLE_RUN, ts: "2026-11-07T10:00:01.000Z" },
    ...extra,
    { type: "run.error", phase: "wait", runId: NET_UNREACHABLE_RUN, ts: "2026-11-07T10:04:55.000Z", error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId: NET_UNREACHABLE_RUN, ts: "2026-11-07T10:04:55.000Z" },
  ];
}

function netUnreachableDiagnosis(error, extra) {
  return diagnoseFailure(netUnreachableEvents(error, extra), NET_UNREACHABLE_RUN);
}

const NETWORK_UNREACHABLE_FACT_TEXT =
  "运行时报告连不上上游（DNS 解析失败、连接被拒、连接超时或请求未发出）——本机网络中断与上游不可达在本转录内无法区分（provider 流中断）";

// 每信号一例，样本各自只含一个信号（改窄闭集时对应的例变红）；大小写不敏感由
// enotfound 小写例钉住。
const NETWORK_SIGNAL_SAMPLES = [
  ["ENOTFOUND", "API Error: dns lookup failed (ENOTFOUND)"],
  ["EAI_AGAIN", "dns resolution error EAI_AGAIN, will retry"],
  ["getaddrinfo", "name resolution stopped at getaddrinfo"],
  ["ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:443"],
  ["ECONNRESET", "read ECONNRESET during upstream response"],
  ["ETIMEDOUT", "upstream request failed: ETIMEDOUT"],
  ["fetch failed", "OAuth request to https://auth.kimi.com/api/oauth/token failed: fetch failed"],
  ["Can't reach the API server", "API Error: Can't reach the API server — check your internet or DNS"],
  ["大小写不敏感", "upstream error: enotfound"],
];

for (const [label, errorText] of NETWORK_SIGNAL_SAMPLES) {
  test(`网络不可达信号[${label}]: 最后一条 run.error → provider_disconnect，事实为固定句`, () => {
    const d = netUnreachableDiagnosis(errorText);
    assert.equal(d.category, "provider_disconnect", "连不上上游 → provider 流中断，不再误读 no_effect/crash");
    assert.equal(d.code, null, "provider_disconnect 不带 code");
    assert.equal(d.evidence.length, 1, "一条固定句式事实");
    assert.equal(d.evidence[0].eventType, "run.error", "证据指向 run.error");
    assert.equal(d.evidence[0].fact, NETWORK_UNREACHABLE_FACT_TEXT, "事实逐字等于固定句");
    assert.ok(!JSON.stringify(d.evidence).includes(errorText), "不回显错误原文");
    assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
  });
}

test("网络不可达: 真实 claude-code 原话（Can't reach + ENOTFOUND 双信号）→ provider_disconnect", () => {
  const d = netUnreachableDiagnosis("API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)");
  assert.equal(d.category, "provider_disconnect");
  const joined = d.evidence.map((e) => e.fact).join(" ");
  assert.ok(!joined.includes("API Error") && !joined.includes("check your internet"),
    "原文（API Error… / check your internet…）不得进证据");
});

test("网络不可达: 真实 kimi-web 原话（OAuth fetch failed + Connect Timeout Error）→ provider_disconnect", () => {
  const d = netUnreachableDiagnosis(
    "kimi turn failed (turn state=failed, error: OAuth request to https://auth.kimi.com/api/oauth/token failed: fetch failed: Connect Timeout Error)",
  );
  assert.equal(d.category, "provider_disconnect");
  assert.ok(!d.evidence.some((e) => e.fact.includes("OAuth") || e.fact.includes("auth.kimi.com")),
    "原文（OAuth… / auth.kimi.com…）不得进证据");
});

test("网络不可达词边界: ENOTFOUNDXX / prefetch failed 不命中（词边界内不误贴）→ 照原路径走", () => {
  for (const errorText of ["dns lookup failed (ENOTFOUNDXX)", "prefetch failed for upstream batch"]) {
    const d = netUnreachableDiagnosis(errorText);
    assert.notEqual(d.category, "provider_disconnect", `词边界外不命中：${errorText}`);
    assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT), "不得带网络不可达事实");
  }
});

test("网络不可达排序: 同文本带 401 → 仍 provider_auth（更具体的认证规则先判）", () => {
  const d = netUnreachableDiagnosis("upstream call failed: fetch failed, then 401 Unauthorized");
  assert.equal(d.category, "provider_auth", "同一条文本里同时有 401 → 按原有认证规则走");
  assert.equal(d.code, "unauthorized");
});

test("网络不可达排序: 同文本带 429 额度文本 → 仍 provider_capacity（额度规则先判）", () => {
  const d = netUnreachableDiagnosis("upstream call failed: fetch failed, too many requests (rate limit, 429)");
  assert.equal(d.category, "provider_capacity", "同一条文本里同时有 429 额度信号 → 按原有额度规则走");
  assert.equal(d.code, "rate_limited");
});

test("网络不可达排序: 有通过的证据审计 → 仍 evidence_passed_backend_failed（有产出的运行归它）", () => {
  const d = netUnreachableDiagnosis("API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)", [
    { type: "run.evidence_audit", passed: true, runId: NET_UNREACHABLE_RUN, ts: "2026-11-07T10:04:56.000Z" },
  ]);
  assert.equal(d.category, "evidence_passed_backend_failed", "有产出的运行仍归「证据通过需人工确认」");
  assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT), "网络事实不抢分类");
});

test("网络不可达回归: 不含信号的崩溃文本 → 归类与现在相同（crash）", () => {
  const d = netUnreachableDiagnosis("process exited with code 1", []);
  assert.equal(d.category, "crash", "无信号的进程退出仍归 crash");
  assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT));
});

test("网络不可达绑定: 信号只在较早的 run.error、最后一条是进程退出 → 不归本条（crash 照旧）", () => {
  const runId = NET_UNREACHABLE_RUN;
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-07T10:00:01.000Z" },
    { type: "run.error", phase: "wait", runId, ts: "2026-11-07T10:01:00.000Z", error: "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)" },
    { type: "run.error", phase: "wait", runId, ts: "2026-11-07T10:04:55.000Z", error: "process exited with code 1" },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-07T10:04:55.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "crash", "最后一条 run.error 不含信号 → 不归本条，照原路径");
  assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT), "不得带网络不可达事实");
});

// ---------------------------------------------------------------------------
// 2026-12（第 300 批）：MiniMax 车道的上游断开 `upstream error: terminated`
// → provider_disconnect（不再误读成 no_effect）。
//
// 真实转录：最后一条 run.error（phase:"wait"）为
// "BYOK provider minimax_api upstream error: terminated"；worker 此前有活动、
// 无 file_written / 无 command exit0，旧规则落 no_effect。契约与网络不可达同一
// 读法：只认本运行最后一条 run.error 的这个完整形状，固定事实、不回显原文；
// worker 消息里的同样字不是 run.error，不触发；其它含 terminated 的文本也不
// 泛匹配。
// ---------------------------------------------------------------------------

const MINIMAX_TERMINATED_RUN = "run_minimax_terminated";
const MINIMAX_TERMINATED_ERROR = "BYOK provider minimax_api upstream error: terminated";
const MINIMAX_TERMINATED_FACT_TEXT =
  "上游连接在传输中被断开（upstream error: terminated）——本转录内无法再细分网络中断与 provider 侧断流（provider 流中断）";

function minimaxTerminatedEvents(error, extra = [
  { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading the repo" }], runId: MINIMAX_TERMINATED_RUN, ts: "2026-12-10T10:01:00.000Z" },
]) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId: MINIMAX_TERMINATED_RUN, ts: "2026-12-10T10:00:01.000Z" },
    ...extra,
    ...(error === null ? [] : [{ type: "run.error", phase: "wait", runId: MINIMAX_TERMINATED_RUN, ts: "2026-12-10T10:04:55.000Z", error }]),
    { type: "run.state_change", to: "failed", reason: "backend_error", runId: MINIMAX_TERMINATED_RUN, ts: "2026-12-10T10:04:55.000Z" },
  ];
}

test("MiniMax 上游断开: 真实文案 → provider_disconnect（非 no_effect），固定事实不回显原文", () => {
  const d = diagnoseFailure(minimaxTerminatedEvents(MINIMAX_TERMINATED_ERROR), MINIMAX_TERMINATED_RUN);
  assert.equal(d.category, "provider_disconnect", "上游连接被断开 → provider 流中断，不再误读 no_effect");
  assert.equal(d.code, null, "provider_disconnect 不带 code");
  assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: MINIMAX_TERMINATED_FACT_TEXT }]);
  assert.ok(!JSON.stringify(d.evidence).includes("BYOK"), "不回显错误原文");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
});

test("MiniMax 上游断开: worker 消息里出现同样的字不触发（只认本运行最后一条 run.error）", () => {
  const workerText = { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: MINIMAX_TERMINATED_ERROR }], runId: MINIMAX_TERMINATED_RUN, ts: "2026-12-10T10:01:00.000Z" };
  const d = diagnoseFailure(minimaxTerminatedEvents("process exited with code 1", [workerText]), MINIMAX_TERMINATED_RUN);
  assert.equal(d.category, "no_effect", "worker 消息不是 run.error——有活动无产出照旧 no_effect");
  assert.ok(!d.evidence.some((e) => e.fact === MINIMAX_TERMINATED_FACT_TEXT), "不得带上游断开事实");

  const onlyMessage = diagnoseFailure(minimaxTerminatedEvents(null, [workerText]), MINIMAX_TERMINATED_RUN);
  assert.equal(onlyMessage.category, "no_effect", "只有 worker 消息、没有 run.error 时更不凭文本改判");
  assert.ok(!onlyMessage.evidence.some((e) => e.fact === MINIMAX_TERMINATED_FACT_TEXT));
});

test("MiniMax 上游断开: 不泛匹配 terminated（其它含同词的文本照原路径走）", () => {
  for (const text of ["worker terminated by watchdog", "stream terminated after 3 chunks"]) {
    const d = diagnoseFailure(minimaxTerminatedEvents(text), MINIMAX_TERMINATED_RUN);
    assert.notEqual(d.category, "provider_disconnect", `不泛匹配：${text}`);
    assert.ok(!d.evidence.some((e) => e.fact === MINIMAX_TERMINATED_FACT_TEXT), "不得带上游断开事实");
  }
});

test("MiniMax 上游断开排序: 同文本带 401 → 仍 provider_auth（更具体的认证规则先判）", () => {
  const d = diagnoseFailure(
    minimaxTerminatedEvents("BYOK provider minimax_api upstream error: terminated (401 Unauthorized)"),
    MINIMAX_TERMINATED_RUN,
  );
  assert.equal(d.category, "provider_auth");
  assert.equal(d.code, "unauthorized");
});

// ---------------------------------------------------------------------------
// 2026-12-15（第 309 批）：deepseek-acp 的两条上游报错不再误读成 no_effect。
//
// 真实转录（车道 deepseek-acp，run.error phase:"wait"、本运行最后一条，终态
// failed，worker 此前有活动、无 file_written / 无 command exit0）：
//   1) `429 "Too many concurrent requests"` 是并发限流 → provider_capacity /
//      rate_limited（RATE_LIMIT_SIGNAL 只放宽第一处 too many requests）；
//   2) `Request timed out.: Connect Timeout Error (attempted ad…` 是连接超时 →
//      provider_disconnect（NETWORK_UNREACHABLE_SIGNAL 认 connect timeout error）。
// 契约：两条都只认本运行最后一条 run.error（worker 消息里的同样字不触发）；
// 限流更严——那条 run.error 还必须是 phase:"wait" 且紧挨同一运行的 failed 终态；
// 连接超时只要求终态 failed + 最后一条 run.error。另：不认单独的 timed out /
// 不完整的 Connect Timeout，也不泛匹配裸 429。
// ---------------------------------------------------------------------------

const DEEPSEEK_CONCURRENT_LIMIT_RUN = "run_20261215100000deepseeklimit";
const DEEPSEEK_CONCURRENT_LIMIT_ERROR =
  'deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: turn failed: 429 "Too many concurrent requests"';
const DEEPSEEK_CONNECT_TIMEOUT_RUN = "run_20261215100000deepseektimeout";
const DEEPSEEK_CONNECT_TIMEOUT_ERROR =
  "deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: turn failed: Request timed out.: Connect Timeout Error (attempted ad";

function deepseekAcpFailureEvents(runId, error, extra = []) {
  return [
    { type: "run.started", backend: "deepseek-acp", agentId: "worker", runId, ts: "2026-12-15T10:00:00.000Z" },
    { type: "run.state_change", from: null, to: "running", reason: "start", runId, ts: "2026-12-15T10:00:01.000Z" },
    { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: "reading the repo" }], runId, ts: "2026-12-15T10:01:00.000Z" },
    { type: "run.event", kind: "tool_use", tool: "Read", input: {}, runId, ts: "2026-12-15T10:01:05.000Z" },
    { type: "run.event", kind: "thinking", runId, ts: "2026-12-15T10:01:10.000Z" },
    ...extra,
    ...(error === null ? [] : [{ type: "run.error", phase: "wait", runId, ts: "2026-12-15T10:04:55.000Z", error }]),
    { type: "run.state_change", from: "running", to: "failed", reason: "backend_error", runId, ts: "2026-12-15T10:04:55.000Z" },
  ];
}

test("第 309 批 deepseek-acp 并发限流: 最后一条 run.error → provider_capacity / rate_limited（非 no_effect）", () => {
  const d = diagnoseFailure(
    deepseekAcpFailureEvents(DEEPSEEK_CONCURRENT_LIMIT_RUN, DEEPSEEK_CONCURRENT_LIMIT_ERROR),
    DEEPSEEK_CONCURRENT_LIMIT_RUN,
  );
  assert.equal(d.category, "provider_capacity", "并发限流是上游容量，不是 worker 没产出");
  assert.equal(d.code, "rate_limited");
  assert.ok(!JSON.stringify(d.evidence).includes("Too many concurrent requests"), "不回显错误原文");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不得含处方");
});

test("第 309 批 deepseek-acp 连接超时: 最后一条 run.error → provider_disconnect（非 no_effect）", () => {
  const d = diagnoseFailure(
    deepseekAcpFailureEvents(DEEPSEEK_CONNECT_TIMEOUT_RUN, DEEPSEEK_CONNECT_TIMEOUT_ERROR),
    DEEPSEEK_CONNECT_TIMEOUT_RUN,
  );
  assert.equal(d.category, "provider_disconnect", "连不上上游 → provider 流中断，不是 worker 没产出");
  assert.equal(d.code, null);
  assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: NETWORK_UNREACHABLE_FACT_TEXT }]);
  assert.ok(!JSON.stringify(d.evidence).includes("Connect Timeout Error"), "不回显错误原文");
});

test("第 309 批 deepseek-acp 并发限流排序: 有 file_written 产出 → 仍 provider_capacity / rate_limited", () => {
  const fileWritten = { type: "run.event", kind: "file_written", path: "src/delivery.js", runId: DEEPSEEK_CONCURRENT_LIMIT_RUN, ts: "2026-12-15T10:02:00.000Z" };
  const d = diagnoseFailure(
    deepseekAcpFailureEvents(DEEPSEEK_CONCURRENT_LIMIT_RUN, DEEPSEEK_CONCURRENT_LIMIT_ERROR, [fileWritten]),
    DEEPSEEK_CONCURRENT_LIMIT_RUN,
  );
  assert.equal(d.category, "provider_capacity", "终态容量规则先于证据提升");
  assert.equal(d.code, "rate_limited");
});

test("第 309 批 deepseek-acp 连接超时排序: 有 file_written 产出 → evidence_passed_backend_failed（有产出的运行归它）", () => {
  const fileWritten = { type: "run.event", kind: "file_written", path: "src/delivery.js", runId: DEEPSEEK_CONNECT_TIMEOUT_RUN, ts: "2026-12-15T10:02:00.000Z" };
  const d = diagnoseFailure(
    deepseekAcpFailureEvents(DEEPSEEK_CONNECT_TIMEOUT_RUN, DEEPSEEK_CONNECT_TIMEOUT_ERROR, [fileWritten]),
    DEEPSEEK_CONNECT_TIMEOUT_RUN,
  );
  assert.equal(d.category, "evidence_passed_backend_failed", "有产出 → 证据通过需人工确认，网络规则不抢");
  assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT), "不得带网络不可达事实");
});

test("第 309 批 deepseek-acp 上游报错: 同样的字只在 worker 消息里 → 不触发，照旧 no_effect", () => {
  for (const [runId, error] of [
    [DEEPSEEK_CONCURRENT_LIMIT_RUN, DEEPSEEK_CONCURRENT_LIMIT_ERROR],
    [DEEPSEEK_CONNECT_TIMEOUT_RUN, DEEPSEEK_CONNECT_TIMEOUT_ERROR],
  ]) {
    const workerText = { type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: error }], runId, ts: "2026-12-15T10:01:00.000Z" };
    const d = diagnoseFailure(
      deepseekAcpFailureEvents(runId, "deepseek-acp session/prompt failed: session closed before completion", [workerText]),
      runId,
    );
    assert.equal(d.category, "no_effect", "worker 消息不是 run.error——有活动无产出照旧 no_effect");
    assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT), "不得带网络不可达事实");
    assert.ok(!d.evidence.some((e) => /rate_limited/.test(e.fact)), "不得带限流事实");

    const onlyMessage = diagnoseFailure(deepseekAcpFailureEvents(runId, null, [workerText]), runId);
    assert.equal(onlyMessage.category, "no_effect", "只有 worker 消息、没有 run.error 时更不凭文本改判");
  }
});

test("第 309 批 deepseek-acp 连接超时: 不认单独的 timed out / 不完整的 Connect Timeout", () => {
  for (const error of [
    "deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: turn failed: Request timed out.",
    "deepseek-acp session/prompt failed: deepseek-acp JSON-RPC error -32603: Internal error: turn failed: Connect Timeout",
  ]) {
    const d = diagnoseFailure(
      deepseekAcpFailureEvents(DEEPSEEK_CONNECT_TIMEOUT_RUN, error),
      DEEPSEEK_CONNECT_TIMEOUT_RUN,
    );
    assert.notEqual(d.category, "provider_disconnect", `不认不完整措辞：${error}`);
    assert.ok(!d.evidence.some((e) => e.fact === NETWORK_UNREACHABLE_FACT_TEXT), "不得带网络不可达事实");
  }
});

test("第 309 批 providerCapacityCodeOfText: 并发限流与既有措辞同样归 rate_limited，本地/非请求措辞仍 null", () => {
  assert.equal(providerCapacityCodeOfText("Too many concurrent requests"), "rate_limited");
  assert.equal(providerCapacityCodeOfText('429 "Too many concurrent requests"'), "rate_limited");
  assert.equal(providerCapacityCodeOfText("Too many requests"), "rate_limited");
  assert.equal(providerCapacityCodeOfText("disk quota exceeded: too many concurrent requests"), null);
  assert.equal(providerCapacityCodeOfText("too many concurrent connections"), null);
});

// ---------------------------------------------------------------------------
// runs settle 结算的 process_missing 运行（终态 failed + 理由 process_missing
// + 确认事实）：归 unknown，证据只给两条事实——结算的由来与原因不在转录内。
// ---------------------------------------------------------------------------

test("SETTLE-DX-1: 结算运行 → unknown + 两条事实（结算由来/原因不在转录内）", () => {
  const runId = "run_settle_dx1";
  const events = [
    { type: "run.started", backend: "claude-code", runId, ts: "2026-09-01T00:00:00.000Z" },
    { type: "run.background_submitted", background: true, runId, ts: "2026-09-01T00:00:01.000Z" },
    { type: "run.state_change", from: null, to: "running", reason: "first_event", runId, ts: "2026-09-01T00:00:02.000Z" },
    { type: "run.process_missing_confirmed", settledBy: "lead_settle", sessionShape: "process_session", runId, ts: "2026-10-15T00:00:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "process_missing", runId, ts: "2026-10-15T00:00:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "unknown");
  assert.equal(d.code, null);
  assert.equal(d.evidence.length, 2);
  assert.equal(d.evidence[0].eventType, "run.process_missing_confirmed");
  assert.match(d.evidence[0].fact, /runner 与会话进程都已不在/);
  assert.match(d.evidence[0].fact, /Lead 事后结算/);
  assert.match(d.evidence[1].fact, /原因不在转录内/);
});

test("SETTLE-DX-2: 只有终态理由、无确认事实 → 不触发新规则（防御：不完整 durable 记录不强归类）", () => {
  const runId = "run_settle_dx2";
  const events = [
    { type: "run.state_change", from: null, to: "running", reason: "first_event", runId, ts: "2026-09-01T00:00:02.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "process_missing", runId, ts: "2026-10-15T00:00:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "unknown");
  assert.deepEqual(d.evidence, [], "无确认事实 → 走终态兜底，不写结算事实");
});

test("SETTLE-DX-3 回归钉: M12-19 交付恢复运行带通过的证据审计 → 仍归 evidence_passed_backend_failed（新规则在后）", () => {
  const runId = "run_settle_dx3";
  const events = [
    { type: "run.started", backend: "claude-code", runId, ts: "2026-09-01T00:00:00.000Z" },
    { type: "run.background_submitted", background: true, runId, ts: "2026-09-01T00:00:01.000Z" },
    { type: "run.state_change", from: null, to: "running", reason: "first_event", runId, ts: "2026-09-01T00:00:02.000Z" },
    { type: "run.evidence_audit", passed: true, runId, ts: "2026-09-01T00:10:00.000Z" },
    { type: "run.process_missing_confirmed", settledBy: "lead_settle", runId, ts: "2026-10-15T00:00:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "process_missing", runId, ts: "2026-10-15T00:00:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "evidence_passed_backend_failed", "带通过审计的结算运行结论不变（不翻成 unknown）");
});

test("SETTLE-DX-4 回归钉: 已被重新打包恢复的运行（legacy 证据重建通过）结论不变", () => {
  const runId = "run_settle_dx4";
  const events = [
    { type: "run.started", backend: "claude-code", runId, ts: "2026-09-01T00:00:00.000Z" },
    { type: "run.state_change", from: null, to: "running", reason: "first_event", runId, ts: "2026-09-01T00:00:02.000Z" },
    { type: "run.event", kind: "tool_result", runId, ts: "2026-09-01T00:05:00.000Z" },
    { type: "run.event", kind: "file_written", path: "src/a.js", runId, ts: "2026-09-01T00:06:00.000Z" },
    { type: "run.process_missing_confirmed", settledBy: "lead_settle", runId, ts: "2026-10-15T00:00:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "process_missing", runId, ts: "2026-10-15T00:00:00.000Z" },
    // 已恢复：交付已重封装 + 验证通过。
    { type: "run.delivery_repackaged", runId, ts: "2026-10-15T01:00:00.000Z" },
    { type: "run.delivery_created", runId, ts: "2026-10-15T01:00:00.000Z" },
    { type: "run.delivery_verification_passed", runId, ts: "2026-10-15T01:05:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "evidence_passed_backend_failed", "文件写入证据在场 → 结论不变（新规则排在 4.5 之后）");
});

test("SETTLE-DX-5 回归钉: 已恢复但无证据的运行 → 结论仍是 unknown（类别不变；新规则只补充事实）", () => {
  const runId = "run_settle_dx5";
  const events = [
    { type: "run.state_change", from: null, to: "running", reason: "first_event", runId, ts: "2026-09-01T00:00:02.000Z" },
    { type: "run.process_missing_confirmed", settledBy: "lead_settle", runId, ts: "2026-10-15T00:00:00.000Z" },
    { type: "run.state_change", from: "running", to: "failed", reason: "process_missing", runId, ts: "2026-10-15T00:00:00.000Z" },
    { type: "run.delivery_created", runId, ts: "2026-10-15T01:00:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "unknown", "无证据的已恢复运行此前归 unknown，现在仍归 unknown");
});

test("SETTLE-DX-6: 结算运行转录里有 run.error → 不走结算规则，按 run.error 归类（原因在转录里）", () => {
  const runId = "run_settle_dx6";
  const events = [
    { type: "run.started", backend: "claude-code", runId, ts: "2026-09-01T00:00:00.000Z" },
    { type: "run.background_submitted", background: true, runId, ts: "2026-09-01T00:00:01.000Z" },
    { type: "run.error", phase: "spawn", error: "spawn ENOENT", runId, ts: "2026-09-01T00:00:02.000Z" },
    { type: "run.process_missing_confirmed", settledBy: "lead_settle", sessionShape: "no_session", runId, ts: "2026-10-15T00:00:00.000Z" },
    { type: "run.state_change", from: "pending", to: "failed", reason: "process_missing", runId, ts: "2026-10-15T00:00:00.000Z" },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "crash");
  assert.ok(!d.evidence.some((e) => /原因不在转录内/.test(e.fact)), "有 run.error 时不得声称原因不在转录内");
});

// ---------------------------------------------------------------------------
// isolation violation: the physical_unresolved fact names the filesystem error
// code that kept the target unprovable. The suffix is added ONLY when the
// persisted errorCode is an exact closed-set member — an absent, non-string or
// unknown code leaves the wording byte-identical to the reason-only fact, and a
// reason that is not physical_unresolved never grows the suffix at all.
// ---------------------------------------------------------------------------

const ISOLATION_FACT_BASE = Object.freeze({
  write_intent_physical_unresolved:
    "the physical location of an intended write path could not be confirmed inside the authorized delivery worktree",
  file_written_physical_unresolved:
    "the physical location of a reported file write could not be confirmed inside the authorized delivery worktree",
});

function diagnoseIsolationViolation(extra) {
  return diagnoseFailure(
    [{
      type: "run.isolation_violation",
      runId: "run_dx_iso",
      code: "workdir_escape",
      eventKind: "write_intent",
      ...extra,
    }],
    "run_dx_iso",
  );
}

test("DX-ISO-1: a closed-set errorCode is appended to the physical_unresolved fact", () => {
  for (const [reason, baseFact] of Object.entries(ISOLATION_FACT_BASE)) {
    for (const code of ISOLATION_PHYSICAL_ERROR_CODES) {
      const d = diagnoseIsolationViolation({ reason, errorCode: code });
      assert.equal(d.category, "workdir_escape");
      assert.equal(d.code, null, "provider code stays null for workdir_escape");
      assert.equal(d.evidence.length, 1);
      assert.equal(
        d.evidence[0].fact,
        `${baseFact} (filesystem error code: ${code})`,
        `${reason} + ${code} states which filesystem error it was`,
      );
    }
  }
});

test("DX-ISO-2: a missing or non-closed-set errorCode leaves the fact wording unchanged", () => {
  for (const [reason, baseFact] of Object.entries(ISOLATION_FACT_BASE)) {
    for (const bad of [undefined, null, 42, "", "OTHER", "ENOENT ", "eNoent", "ENOTFOUND", "EIO\n"]) {
      const d = diagnoseIsolationViolation({ reason, errorCode: bad });
      assert.equal(d.evidence[0].fact, baseFact, `errorCode ${JSON.stringify(bad)} adds nothing`);
      assert.ok(!d.evidence[0].fact.includes("filesystem error code"));
      if (typeof bad === "string" && bad.length > 0) {
        assert.ok(!d.evidence[0].fact.includes(bad), "the untrusted code value is never echoed");
      }
    }
  }
});

test("DX-ISO-3: a reason that is not physical_unresolved never grows the suffix", () => {
  for (const reason of ISOLATION_VIOLATION_REASONS) {
    if (reason.endsWith("_physical_unresolved")) continue;
    const d = diagnoseIsolationViolation({ reason, errorCode: "ENOENT" });
    assert.ok(
      !d.evidence[0].fact.includes("filesystem error code"),
      `${reason} must not name a filesystem error code`,
    );
  }
  // A malformed reason that merely ends with the suffix is not a closed-set
  // reason, so it projects the generic fact and still never echoes a code.
  const malformed = diagnoseIsolationViolation({ reason: "future_physical_unresolved", errorCode: "ENOENT" });
  assert.match(malformed.evidence[0].fact, /no trusted reason recorded/);
  assert.ok(!malformed.evidence[0].fact.includes("filesystem error code"));
});

// TD-373: the CLI-side isolation fact appends the redacted destination fields
// for confirmed-outside reasons. Every field is untrusted transcript text on
// this side: wrong types are ignored, control characters are escaped again and
// the value is bounded again. 第 141b 批：MCP run_diagnose 另带同一份清理结果的
// 机读对象 isolationViolation（见 DX-ISO-8..12 与 mcpRunDiagnose.test.js 的
// 141b-ISO-*）；diagnoseFailure 本身的返回形状不变。
test("DX-ISO-4: outside reasons append destination + worker-reported path + resolved path + physical landing + escapedAt", () => {
  const d = diagnoseIsolationViolation({
    reason: "file_written_physical_outside",
    destination: "temp",
    reportedPath: "linked/evil\u0007name.js",
    resolvedPath: "C:\\outside\\evil.js",
    physicalLanding: "C:\\outside\\linked-dir",
    escapedAt: "linked",
  });
  assert.equal(d.category, "workdir_escape");
  const fact = d.evidence[0].fact;
  assert.match(fact, /destination: temp/);
  assert.match(fact, /worker-reported path: linked\/evil\\u0007name\.js/);
  assert.match(fact, /resolved path: C:\\outside\\evil\.js/);
  assert.match(fact, /physical landing: C:\\outside\\linked-dir/);
  assert.match(fact, /escaped at: linked/);
  assert.ok(!fact.includes("\u0007"), "raw control character is not echoed");
});

test("DX-ISO-5: malformed TD-373 fields are not echoed; missing fields keep the old fact", () => {
  const base = "worker reported a file write outside the authorized delivery worktree";
  const malformed = diagnoseIsolationViolation({
    reason: "file_written_lexical_outside",
    destination: "NOT_A_MEMBER",
    reportedPath: 42,
    resolvedPath: null,
    escapedAt: { path: "x" },
  });
  assert.equal(malformed.evidence[0].fact, base, "no malformed value enters the fact and no suffix is invented");
  const withOnlyDestination = diagnoseIsolationViolation({
    reason: "write_intent_lexical_outside",
    destination: "home",
  });
  assert.equal(
    withOnlyDestination.evidence[0].fact,
    "worker reported an intended write path outside the authorized delivery worktree (destination: home)",
  );
});

test("DX-ISO-6: the read side bounds every quoted path field again (untrusted transcript text)", () => {
  const long = "y".repeat(1000);
  const d = diagnoseIsolationViolation({
    reason: "file_written_lexical_outside",
    destination: "other",
    reportedPath: long,
    resolvedPath: long,
    escapedAt: long,
  });
  const fact = d.evidence[0].fact;
  assert.ok(!fact.includes(long), "the full oversized value is never echoed");
  for (const match of fact.matchAll(/y+/g)) {
    assert.ok(match[0].length <= 300, "each quoted path is bounded to 300 UTF-16 units");
  }
});

test("DX-ISO-7: escapedAt is displayed only for a physical-outside reason", () => {
  const physical = diagnoseIsolationViolation({
    reason: "file_written_physical_outside",
    destination: "temp",
    reportedPath: "linked/x.js",
    resolvedPath: "C:\\outside\\x.js",
    escapedAt: "linked",
  });
  assert.match(physical.evidence[0].fact, /escaped at: linked/);
  const lexical = diagnoseIsolationViolation({
    reason: "file_written_lexical_outside",
    destination: "temp",
    reportedPath: "C:\\outside\\x.js",
    resolvedPath: "C:\\outside\\x.js",
    escapedAt: "forged-level",
  });
  assert.ok(!lexical.evidence[0].fact.includes("escaped at:"), "lexical reasons never display escapedAt");
  assert.ok(!lexical.evidence[0].fact.includes("forged-level"), "the field is not echoed either");
});

// TD-402：混合序列（先越界、后被删）——越界复核结束时链接/文件已经没了，写入侧
// 补算的 resolvedPath 只能退回工作树内的原路径，而 reason 仍是 *_physical_outside，
// 两者并排读起来互相矛盾。读侧（诊断文字证据与看板/MCP 共用的机读投影）在事件带
// physicalLanding 时以它为越界落点：能证明 resolvedPath 在树内（绑定本 runId 的
// run.started.worktreePath）而 physicalLanding 在树外时，resolvedPath 不出现；
// 其余情形照旧（词法越界、两者都在树外、树根不可知）。
test("TD-402: 带 physicalLanding 的混合序列以物理落点为主显示，树内回退的 resolvedPath 不单独出现", () => {
  const runId = "run_td402_mixed";
  const root = "C:\\wao\\worktrees\\run_td402_mixed";
  const event = {
    type: "run.isolation_violation", runId, agentId: "coder_low",
    code: "workdir_escape", eventKind: "file_written",
    reason: "file_written_physical_outside", destination: "temp",
    reportedPath: "..\\escape\\mixed.js",
    resolvedPath: `${root}\\src\\mixed.js`, // 先越界、后被删：只能退回树内原路径
    physicalLanding: "C:\\outside\\linked\\mixed.js",
    escapedAt: "linked",
  };
  const events = [
    { type: "run.started", runId, agentId: "coder_low", backend: "claude-code", cwd: root, worktreePath: root },
    event,
    { type: "run.state_change", runId, agentId: "coder_low", from: "running", to: "failed", reason: "workdir_escape" },
  ];
  const projected = projectIsolationViolation(event, { worktreeRoot: root });
  assert.equal(projected.physicalLanding, "C:\\outside\\linked\\mixed.js", "physicalLanding 仍是主显示的落点");
  assert.equal(Object.hasOwn(projected, "resolvedPath"), false, "树内回退值不当作越界落点");
  assert.deepEqual(isolationViolationDetail(events, runId), projected,
    "看板与 MCP 读同一个 isolationViolationDetail 投影（工作树根由事件里的 run.started 提供）");
  const fact = diagnoseFailure(events, runId).evidence[0].fact;
  assert.match(fact, /physical landing: C:\\outside\\linked\\mixed\.js/);
  assert.ok(!fact.includes("resolved path:"), "回退值不会单独出现在 physical_outside 旁边");
  assert.ok(!fact.includes(root), "树内回退路径整个不出现");

  // 其余情形输出不变：
  // (a) 词法越界没有 physicalLanding——resolvedPath 照旧显示（没有"物理落点"可优先）。
  const lexicalFact = diagnoseFailure([
    events[0],
    { ...event, reason: "file_written_lexical_outside", physicalLanding: undefined, escapedAt: undefined },
  ], runId).evidence[0].fact;
  assert.match(lexicalFact, /resolved path: C:\\wao\\worktrees\\run_td402_mixed\\src\\mixed\.js/);
  assert.ok(!lexicalFact.includes("physical landing:"));
  // (b) 物理越界但 resolvedPath 也在树外（正常形状）：两个都保留，物理落点排在前面。
  const bothOutside = {
    ...event,
    resolvedPath: "C:\\outside\\linked\\mixed.js",
  };
  assert.equal(projectIsolationViolation(bothOutside, { worktreeRoot: root }).resolvedPath, "C:\\outside\\linked\\mixed.js");
  const bothFact = diagnoseFailure([events[0], bothOutside], runId).evidence[0].fact;
  assert.match(bothFact, /resolved path: C:\\outside\\linked\\mixed\.js/);
  assert.ok(bothFact.indexOf("physical landing:") !== -1
    && bothFact.indexOf("physical landing:") < bothFact.indexOf("resolved path:"), "物理落点是主显示（排在 resolved path 之前）");
  // (c) 不知道工作树根（历史转录没有 run.started.worktreePath）：不推导，两个都保留。
  assert.equal(projectIsolationViolation(event).resolvedPath, `${root}\\src\\mixed.js`);
  // 投影幂等：服务层过一遍、MCP 边界再过一遍不改变结果。
  assert.deepEqual(projectIsolationViolation(projected), projected);
});

// TD-402 续修：真实转录里的路径不是裸绝对路径——写入侧用 isolationDisplayPath 落盘，
// 主目录下的路径会写成 `~\...`（落点或工作树在 %TEMP%/用户目录下时很常见）。读侧做
// 树内/树外比较前必须把它们还原成可比较的绝对路径：同一个 homeDir 展开 `~`、去掉
// `\\?\` 前缀，只认带盘符的 `X:\`/`X:/` 或 UNC `\\server\share`；`\foo`（只有根没有
// 盘符）与其他相对路径证明不了，照旧输出 resolvedPath。夹具路径一律用写入侧同一个
// isolationDisplayPath 生成，不手写绝对路径。
test("TD-402c: 显示形式路径（~\\...、\\\\?\\ 前缀）也能识别树内回退；\\foo 等证明不了就照旧输出", () => {
  const runId = "run_td402_display";
  const home = homedir();
  // 写入侧的显示形式（同一函数、同一 homeDir）。
  const written = (raw) => isolationDisplayPath(raw, (value) => value, home);
  const eventsFor = (worktree, violation) => [
    { type: "run.started", runId, agentId: "coder_low", backend: "claude-code", cwd: worktree, worktreePath: worktree },
    {
      type: "run.isolation_violation", runId, agentId: "coder_low",
      code: "workdir_escape", eventKind: "file_written",
      reason: "file_written_physical_outside", destination: "temp",
      reportedPath: "..\\escape\\mixed.js",
      ...violation,
    },
  ];

  // (a) 落点在主目录下：physicalLanding 写成 ~\...；展开后仍在树外，树内回退的
  //     resolvedPath 不输出。
  {
    const worktree = "D:\\dev\\run_td402a";
    const landingRaw = join(home, "outside", "landed.js");
    const events = eventsFor(worktree, {
      resolvedPath: written(`${worktree}\\src\\mixed.js`),
      physicalLanding: written(landingRaw),
      escapedAt: "linked",
    });
    assert.ok(events[1].physicalLanding.startsWith("~"), `夹具前提：落点写成 ~ 形式（实际 ${events[1].physicalLanding}）`);
    assert.equal(events[1].resolvedPath, `${worktree}\\src\\mixed.js`, "不在主目录下的路径照原样落盘");
    const projected = isolationViolationDetail(events, runId);
    assert.equal(Object.hasOwn(projected, "resolvedPath"), false, "~\\... 落点展开后仍能识别树内回退");
    assert.equal(projected.physicalLanding, written(landingRaw));
    assert.ok(!diagnoseFailure(events, runId).evidence[0].fact.includes("resolved path:"),
      "文字证据同样不显示回退值");
  }

  // (b) 工作树在主目录下：resolvedPath 写成 ~\...；展开后等于树内路径 → 不输出。
  {
    const worktreeRaw = join(home, "wao-worktrees", "run_td402b");
    const events = eventsFor(worktreeRaw, {
      resolvedPath: written(`${worktreeRaw}\\src\\mixed.js`),
      physicalLanding: written("D:\\outside\\mixed.js"),
      escapedAt: "linked",
    });
    assert.ok(events[1].resolvedPath.startsWith("~"), `夹具前提：树内回退写成 ~ 形式（实际 ${events[1].resolvedPath}）`);
    assert.equal(events[1].physicalLanding, "D:\\outside\\mixed.js");
    assert.equal(Object.hasOwn(isolationViolationDetail(events, runId), "resolvedPath"), false,
      "~\\... 的树内回退也要展开后再比较");
  }

  // (c) 只有根没有盘符的 \foo：证明不了 → 照旧输出（fail-open）。
  {
    const events = eventsFor("D:\\dev\\run_td402c", {
      resolvedPath: written("\\foo\\mixed.js"),
      physicalLanding: written(join(home, "outside", "x.js")),
    });
    const projected = isolationViolationDetail(events, runId);
    assert.equal(projected.resolvedPath, "\\foo\\mixed.js", "无盘符的根路径证明不了，照旧输出");
    assert.equal(projected.physicalLanding, written(join(home, "outside", "x.js")));
  }

  // (d) `\\?\` 前缀：选择"能正确识别为同一位置"这一支——去掉前缀后与工作树根比较。
  {
    const worktree = "C:\\dev\\run_td402d";
    const events = eventsFor(worktree, {
      resolvedPath: written(`\\\\?\\${`${worktree}\\src\\mixed.js`}`),
      physicalLanding: "D:\\outside\\mixed.js",
      escapedAt: "linked",
    });
    assert.ok(events[1].resolvedPath.startsWith("\\\\?\\"), "夹具前提：事件保留 \\\\?\\ 前缀");
    assert.equal(Object.hasOwn(isolationViolationDetail(events, runId), "resolvedPath"), false,
      "\\\\?\\ 前缀去掉后是同一位置（选「正确识别」这一支）");
  }

  // (e) 盘符相对路径 D:foo：证明不了 → 照旧输出。
  {
    const events = eventsFor("D:\\dev\\run_td402e", {
      resolvedPath: "D:foo\\mixed.js",
      physicalLanding: "D:\\outside\\mixed.js",
    });
    assert.equal(isolationViolationDetail(events, runId).resolvedPath, "D:foo\\mixed.js");
  }

  // (f) 其余被接受的绝对路径形状：X:/ 正斜杠盘符路径与 UNC。
  {
    const worktree = "C:/dev/run_td402f";
    const events = eventsFor(worktree, {
      resolvedPath: "C:/dev/run_td402f/src/mixed.js",
      physicalLanding: "D:/outside/mixed.js",
    });
    assert.equal(Object.hasOwn(isolationViolationDetail(events, runId), "resolvedPath"), false,
      "X:/ 正斜杠盘符路径也认");
  }
  {
    const worktree = "\\\\server\\share\\wt";
    const events = eventsFor(worktree, {
      resolvedPath: "\\\\server\\share\\wt\\src\\mixed.js",
      physicalLanding: "D:\\outside\\mixed.js",
    });
    assert.equal(Object.hasOwn(isolationViolationDetail(events, runId), "resolvedPath"), false,
      "UNC \\\\server\\share 也认");
  }
});

// Linux / macOS 的转录里是 `/` 开头的路径。夹具是手写的字面路径，任何平台上结果一样。
test("TD-402d: `/` 开头的路径按 POSIX 规则认树内回退（区分大小写）；与另一种路径互不包含", () => {
  const home = "/home/wao-nobody";
  const root = "/srv/proj/.wao-worktrees/run_posix";
  const inside = `${root}/src/mixed.js`;
  const outside = "/outside/linked/mixed.js";
  const resolvedOf = (resolvedPath, physicalLanding, worktreeRoot = root) => {
    const out = projectIsolationViolation(
      { reason: "file_written_physical_outside", resolvedPath, physicalLanding },
      { env: {}, homeDir: home, worktreeRoot },
    );
    assert.equal(out.physicalLanding, physicalLanding, "落点永远照常输出");
    return out.resolvedPath;
  };

  // 树内回退 + 树外落点 → 回退值不出。
  assert.equal(resolvedOf(inside, outside), undefined);
  assert.equal(resolvedOf("~/wt/src/mixed.js", outside, `${home}/wt`), undefined, "~/ 先展开");
  assert.equal(resolvedOf(inside, "D:\\outside\\x.js"), undefined, "落点是另一种路径：一定在树外");
  assert.equal(resolvedOf("C:\\wt\\src\\a.js", outside, "C:\\wt"), undefined, "树是盘符路径、落点是 `/` 路径：同上");
  // 其余照旧输出。
  for (const kept of [
    outside, // 本来就在树外
    `${root}-evil/src/mixed.js`, // 同名前缀的兄弟目录
    `${root}/../other/mixed.js`, // .. 逃出
    "/srv/proj/.WAO-worktrees/run_posix/src/mixed.js", // 大小写不同就是另一个目录
    "C:\\wt\\src\\a.js", // 与树根种类不同：证明不了在树内
    "//server/share/mixed.js", // `//` 开头的不认
    "src/mixed.js",
  ]) {
    assert.equal(resolvedOf(kept, outside), kept, kept);
  }
  assert.equal(resolvedOf(inside, `${root}/real.js`), inside, "落点也在树内：不去掉");

  // 文字证据走同一份结果（树根取自 run.started）。
  const runId = "run_posix";
  const fact = diagnoseFailure([
    { type: "run.started", runId, agentId: "coder_low", backend: "claude-code", cwd: root, worktreePath: root },
    {
      type: "run.isolation_violation", runId, agentId: "coder_low", code: "workdir_escape",
      eventKind: "file_written", reason: "file_written_physical_outside", destination: "temp",
      resolvedPath: inside, physicalLanding: outside,
    },
  ], runId).evidence[0].fact;
  assert.ok(fact.includes(`physical landing: ${outside}`), fact);
  assert.ok(!fact.includes(root), "树内回退路径整个不出现");
});

// 第 141b 批：机读面。文字证据（上面 DX-ISO-4..7）与 isolationViolation 读同一份清理，
// 下面逐条钉住清理本身与绑定规则。

test("DX-ISO-8: projectIsolationViolation admits closed-set reason/destination only, sanitizes paths, gates physicalLanding/escapedAt", () => {
  const full = {
    reason: "file_written_physical_outside", destination: "other_worktree",
    reportedPath: "a/b.js", resolvedPath: "C:\\o\\b.js", physicalLanding: "C:\\o", escapedAt: "a",
    errorCode: "EBUSY", eventKind: "file_written", unrelatedField: "x", // 不是可放行字段 → 丢弃
  };
  assert.deepEqual(projectIsolationViolation(full), {
    reason: "file_written_physical_outside", destination: "other_worktree",
    reportedPath: "a/b.js", resolvedPath: "C:\\o\\b.js", physicalLanding: "C:\\o", escapedAt: "a",
  });
  // 每个闭集成员原样放行；闭集外（含大小写、空白、原型键）一律不回显。
  for (const reason of ISOLATION_VIOLATION_REASONS) {
    assert.equal(projectIsolationViolation({ reason }).reason, reason);
  }
  // 目的地与路径只在越界类原因下放行（第 141 批会审：按原因放行，见 DX-ISO-13）。
  for (const destination of ISOLATION_DESTINATIONS) {
    assert.equal(projectIsolationViolation({ reason: "file_written_lexical_outside", destination }).destination, destination);
  }
  for (const bad of ["Temp", "temp ", "", "toString", "__proto__", "constructor", 5, null, ["temp"], {}]) {
    assert.equal(projectIsolationViolation({ destination: bad }), null, `destination ${JSON.stringify(bad)}`);
    assert.equal(projectIsolationViolation({ reason: bad }), null, `reason ${JSON.stringify(bad)}`);
    assert.equal(
      Object.hasOwn(projectIsolationViolation({ reason: "file_written_lexical_outside", destination: bad }), "destination"),
      false,
      `越界原因下的闭集外 destination ${JSON.stringify(bad)} 也不回显`,
    );
  }
  // 路径字段：非字符串与空串不回显；控制字符转义；统一限长。
  for (const bad of [undefined, null, 0, false, {}, [], ""]) {
    assert.equal(projectIsolationViolation({ reportedPath: bad, resolvedPath: bad }), null);
    assert.deepEqual(projectIsolationViolation({ reason: "file_written_lexical_outside", reportedPath: bad, resolvedPath: bad }), { reason: "file_written_lexical_outside" });
  }
  const clean = projectIsolationViolation({
    reason: "file_written_lexical_outside",
    reportedPath: "x\u0007\n\u0085",
    resolvedPath: "y".repeat(ISOLATION_DISPLAY_PATH_MAX_CHARS + 50),
  });
  assert.equal(clean.reportedPath, "x\\u0007\\n\\u0085");
  assert.equal(clean.resolvedPath.length, ISOLATION_DISPLAY_PATH_MAX_CHARS);
  // 清理幂等：服务层与 MCP 边界各过一次不会二次改写。
  assert.deepEqual(projectIsolationViolation(clean), clean);
  assert.deepEqual(projectIsolationViolation(projectIsolationViolation(full)), projectIsolationViolation(full));
  // 非对象输入与没有任何可信字段 → null。
  for (const bad of [undefined, null, "s", 7, true, [], [{ reason: "file_written_physical_outside" }], {}]) {
    assert.equal(projectIsolationViolation(bad), null, `input ${JSON.stringify(bad)}`);
  }
});

test("DX-ISO-9: physicalLanding / escapedAt need a CLOSED-SET reason ending _physical_outside (a lookalike or absent reason never unlocks them)", () => {
  for (const reason of ISOLATION_VIOLATION_REASONS) {
    const p = projectIsolationViolation({ reason, physicalLanding: "C:\\x\\landing", escapedAt: "lvl" });
    const physical = reason.endsWith("_physical_outside");
    assert.equal(Object.hasOwn(p, "physicalLanding"), physical, reason);
    assert.equal(Object.hasOwn(p, "escapedAt"), physical, reason);
  }
  for (const reason of ["future_physical_outside", "_physical_outside", "x_physical_outside ", undefined, null, 3]) {
    assert.equal(
      projectIsolationViolation({ reason, physicalLanding: "C:\\x\\landing", escapedAt: "lvl" }),
      null,
      `reason ${JSON.stringify(reason)}`,
    );
  }
});

test("DX-ISO-13: destination 与两个路径字段按原因放行——只有闭集内 *_lexical_outside / *_physical_outside；其余原因（含缺失、未知、unresolved）一个都不给", () => {
  const paths = { destination: "temp", reportedPath: "a/b.js", resolvedPath: "C:\\o\\b.js", escapedAt: "a" };
  for (const reason of ISOLATION_VIOLATION_REASONS) {
    const p = projectIsolationViolation({ reason, ...paths });
    if (/_(lexical|physical)_outside$/.test(reason)) {
      assert.equal(p.destination, "temp", reason);
      assert.equal(p.reportedPath, "a/b.js", reason);
      assert.equal(p.resolvedPath, "C:\\o\\b.js", reason);
    } else {
      assert.deepEqual(p, { reason }, `${reason}：只给原因本身`);
    }
  }
  for (const reason of [undefined, null, "", "future_physical_outside", "x_lexical_outside", 3, ["file_written_lexical_outside"]]) {
    assert.equal(projectIsolationViolation({ reason, ...paths }), null, `reason ${JSON.stringify(reason)}：不给任何字段`);
  }
  // 文字证据读同一份结果：unresolved 原因不再引用路径。
  const fact = diagnoseFailure([isoEvent({ reason: "file_written_physical_unresolved", ...paths })], "run_iso_bind").evidence[0].fact;
  assert.ok(!fact.includes("a/b.js") && !fact.includes("destination:"), fact);
});

test("DX-ISO-14: 读侧显示脱敏与写入侧同一条——精确值与形状脱敏在限长之前、主目录换成 ~、用户名段守卫、双向控制符转义、末次限长", () => {
  const home = join(tmpdir(), "wao-alice-home");
  const opts = { env: { PROBE_API_KEY: "placeholder-exact-value-0001" }, homeDir: home };
  const exact = opts.env.PROBE_API_KEY;
  const shape = "sk-placeholder0123456789";
  const outside = (fields) => projectIsolationViolation({ reason: "file_written_lexical_outside", ...fields }, opts);

  // 主目录前缀换成 ~（原样出现的主目录就是泄漏）。
  const underHome = outside({ reportedPath: join(home, "Documents", "report.txt") });
  assert.equal(underHome.reportedPath, ["~", "Documents", "report.txt"].join(sep));
  assert.ok(!underHome.reportedPath.includes("wao-alice-home"));
  // 用户名出现在主目录前缀之外：整个字段不给；其余字段照常。
  const guarded = outside({ reportedPath: "ok.txt", resolvedPath: `D:\\backup\\wao-alice-home\\x.txt` });
  assert.deepEqual(guarded, { reason: "file_written_lexical_outside", reportedPath: "ok.txt" });
  // 精确值与形状秘密脱敏；先脱敏后限长：跨在截断点上的秘密不留半截。
  const secret = outside({ reportedPath: `${shape} ${exact}` }).reportedPath;
  assert.ok(!secret.includes(exact) && !secret.includes(shape), secret);
  const pad = "p".repeat(ISOLATION_DISPLAY_PATH_MAX_CHARS - 6);
  const straddleExact = outside({ reportedPath: `${pad} ${exact}` }).reportedPath;
  assert.ok(!straddleExact.includes(exact.slice(0, 5)), `精确值跨截断点：${straddleExact.slice(-20)}`);
  const straddleShape = outside({ reportedPath: `${pad} ${shape}` }).reportedPath;
  assert.ok(!/sk-/.test(straddleShape), `形状秘密跨截断点：${straddleShape.slice(-20)}`);
  assert.ok(straddleExact.length <= ISOLATION_DISPLAY_PATH_MAX_CHARS && straddleShape.length <= ISOLATION_DISPLAY_PATH_MAX_CHARS);
  // 双向格式控制符：U+202A–U+202E、U+2066–U+2069、U+200E、U+200F 一个都不留，变成可见转义。
  const bidiChars = ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f"];
  const bidi = outside({ reportedPath: `a${bidiChars.join("")}b` }).reportedPath;
  for (const ch of bidiChars) assert.ok(!bidi.includes(ch), `U+${ch.codePointAt(0).toString(16)}`);
  assert.equal(bidi, "a\\u202a\\u202b\\u202c\\u202d\\u202e\\u2066\\u2067\\u2068\\u2069\\u200e\\u200fb");
  // 幂等；主目录不明（读不出）→ 路径字段整个不给（证明不了脱敏）。
  assert.deepEqual(projectIsolationViolation(underHome, opts), underHome);
  assert.deepEqual(projectIsolationViolation({ reason: "file_written_lexical_outside", reportedPath: "ok.txt" }, { env: {}, homeDir: null }), { reason: "file_written_lexical_outside" });
  // 共享函数本身：非字符串、空串、缺 redact 或主目录 → null。
  const redact = createSecretRedactor(opts.env).redactString;
  for (const bad of [undefined, null, 5, "", {}]) assert.equal(isolationDisplayPath(bad, redact, home), null);
  assert.equal(isolationDisplayPath("x", null, home), null);
  assert.equal(isolationDisplayPath("x", redact, null), null);
  assert.equal(isolationDisplayPath("x", redact, home), "x");
});

function isoEvent(extra = {}, runId = "run_iso_bind") {
  return { type: "run.isolation_violation", runId, code: "workdir_escape", eventKind: "file_written", ...extra };
}

test("DX-ISO-10: isolationViolationDetail binds to the requested runId and the safe code (same predicate as the diagnosis)", () => {
  const runId = "run_iso_bind";
  const physical = { reason: "file_written_physical_outside", destination: "temp", reportedPath: "p", resolvedPath: "q", escapedAt: "p" };
  const events = [
    isoEvent({ reason: "file_written_lexical_outside", reportedPath: "OTHER_RUN" }, "run_other"),
    isoEvent(physical),
  ];
  assert.deepEqual(isolationViolationDetail(events, runId), physical, "取绑定本 runId 的那条，外 run 的伪事件不抢");
  assert.equal(diagnoseFailure(events, runId).category, "workdir_escape", "与诊断判定同一条");
  // 没有合法 expectedRunId → 不读（与内核"不绑定就不消费"同向）。
  for (const bad of [undefined, null, "", 5]) assert.equal(isolationViolationDetail(events, bad), null);
  // 事件码不是安全码 / runId 不匹配 / 只有外 run 事件 / 非数组输入 → null，且诊断也不判越界。
  const wrongCode = [isoEvent({ ...physical, code: "other" })];
  const onlyOther = [isoEvent(physical, "run_other")];
  assert.equal(isolationViolationDetail(wrongCode, runId), null);
  assert.equal(isolationViolationDetail(onlyOther, runId), null);
  assert.equal(isolationViolationDetail(null, runId), null);
  assert.notEqual(diagnoseFailure(wrongCode, runId).category, "workdir_escape");
  assert.notEqual(diagnoseFailure(onlyOther, runId).category, "workdir_escape");
});

test("DX-ISO-11: historical / reason-less events carry no trustworthy fields → null (category stays workdir_escape)", () => {
  const events = [isoEvent({})];
  assert.equal(diagnoseFailure(events, "run_iso_bind").category, "workdir_escape");
  assert.equal(isolationViolationDetail(events, "run_iso_bind"), null);
});

test("DX-ISO-12: diagnoseFailure keeps its return shape — no isolationViolation key (CLI `wao run` embeds this object byte-for-byte)", () => {
  const d = diagnoseFailure([isoEvent({ reason: "file_written_physical_outside", destination: "temp", reportedPath: "p", escapedAt: "p" })], "run_iso_bind");
  assert.equal(d.category, "workdir_escape");
  assert.deepEqual(Object.keys(d).sort(), ["category", "code", "evidence"]);
});

// ---------------------------------------------------------------------------
// b158a 修复二：runner 起跑前具名拒绝（dispatch_resolution）在诊断面可见
// ---------------------------------------------------------------------------

test("b158a 修复二: dispatch_resolution 三种具名拒绝 → unknown 类别 + 闭集 code + 固定出路文案", () => {
  const runId = "run_fix2_dispatch_resolution";
  const cases = [
    ["lanes_merge_spec_missing", /lanes_merge_spec_missing/, /重启.*WAO MCP 服务/],
    ["lanes_changed_since_dispatch", /lanes_changed_since_dispatch/, /config\/lanes\.json 改过/],
    ["lanes_merge_unavailable", /lanes_merge_unavailable/, /修好 config\/lanes\.json/],
  ];
  for (const [code, codeRe, factRe] of cases) {
    const events = [
      { type: "run.started", runId, agentId: "coder_hq", backend: "claude-code", ts: "2026-11-28T00:00:00.000Z", seq: 1 },
      { type: "run.error", runId, agentId: "coder_hq", phase: "dispatch_resolution", error: code, message: "fixed", ts: "2026-11-28T00:00:00.100Z", seq: 2 },
      { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "dispatch_resolution_failed", ts: "2026-11-28T00:00:00.200Z", seq: 3 },
    ];
    const d = diagnoseFailure(events, runId);
    assert.equal(d.category, "unknown", `${code}: 类别沿用既有 unknown`);
    assert.equal(d.code, code, `${code}: code 暴露在诊断结果`);
    assert.ok(DIAGNOSIS_CODES.includes(code), `${code}: 在 DIAGNOSIS_CODES 闭集`);
    assert.ok(isValidDiagnosisCode("unknown", code), `${code}: (unknown, code) 成对有效`);
    assert.equal(d.evidence.length, 1, `${code}: 一条固定事实`);
    assert.match(d.evidence[0].fact, codeRe, `${code}: 文案点名原因码`);
    assert.match(d.evidence[0].fact, factRe, `${code}: 文案写出路`);
  }
  // 外 run 的同类事件不污染本 run 的诊断（绑定纪律）。
  const foreign = [
    { type: "run.error", runId: "run_other", agentId: "coder_hq", phase: "dispatch_resolution", error: "lanes_merge_spec_missing", message: "x" },
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "dispatch_resolution_failed" },
  ];
  const dForeign = diagnoseFailure(foreign, runId);
  assert.equal(dForeign.code, null, "非本 run 的拒绝事件不采信");
});

// ---------------------------------------------------------------------------
// 第 254 批：只读运行建不出隔离工作树（read_only_worktree_required）——
// runner 启动阶段具名拒绝，诊断面给具名结论与出路，不再落到空的 unknown。
// ---------------------------------------------------------------------------

test("b254: run.error phase=start + reasonCode=read_only_worktree_required → unknown 类别 + 闭集 code + 固定说明文案", () => {
  const runId = "run_b254_read_only_worktree";
  const event = (over = {}) => ({
    type: "run.error", runId, agentId: "coder_hq", phase: "start",
    error: "readOnly mode requires an isolated worktree, but worktree creation failed (read_only_worktree_required); refusing the source-checkout fallback",
    reasonCode: "read_only_worktree_required",
    ts: "2026-12-10T00:00:00.300Z", seq: 3, ...over,
  });
  const events = [
    { type: "run.started", runId, agentId: "coder_hq", backend: "backgroundRunner", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.state_change", runId, agentId: "coder_hq", from: null, to: "pending", reason: "created", ts: "2026-12-10T00:00:00.100Z", seq: 2 },
    event(),
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "startup_error", ts: "2026-12-10T00:00:00.400Z", seq: 4 },
  ];
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "unknown", "类别沿用既有 unknown（不扩类别闭集）");
  assert.equal(d.code, "read_only_worktree_required", "具名结论：闭集 code 暴露在诊断结果");
  assert.ok(DIAGNOSIS_CODES.includes("read_only_worktree_required"), "码在 DIAGNOSIS_CODES 闭集");
  assert.ok(isValidDiagnosisCode("unknown", "read_only_worktree_required"), "(unknown, code) 成对有效");
  assert.equal(d.evidence.length, 1, "一条固定事实");
  assert.match(d.evidence[0].fact, /read_only_worktree_required/, "文案点名原因");
  assert.match(d.evidence[0].fact, /隔离工作树建不出来/, "说明是建不出隔离工作树（不止 cwd 不在仓库里这一种触发）");
  assert.match(d.evidence[0].fact, /Git 仓库/, "给出先确认工作目录的要求");
  assert.match(d.evidence[0].fact, /--cwd/, "下一步：把 --cwd 指到仓库内");
  // 不外 run 采信（绑定纪律）。
  const foreign = [
    event({ runId: "run_other" }),
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "startup_error" },
  ];
  assert.equal(diagnoseFailure(foreign, runId).code, null, "非本 run 的拒绝事件不采信");
});

// 旧转录（改版前的 runner）：只有 WAO 自己写死的整句报错、没有结构化 reasonCode。
// 这句子是确定的（逐字比对 WAO 自己的常量），按它兜底不算猜。
test("b254 续修 1: 旧转录只有固定报错文本（无 reasonCode）→ 同样给具名结论；别的启动失败文本不猜", () => {
  const runId = "run_b254_legacy_ro";
  const legacyEvents = (errorText) => [
    { type: "run.started", runId, agentId: "coder_hq", backend: "backgroundRunner", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.state_change", runId, agentId: "coder_hq", from: null, to: "pending", reason: "created", ts: "2026-12-10T00:00:00.100Z", seq: 2 },
    { type: "run.error", runId, agentId: "coder_hq", phase: "start", error: errorText, ts: "2026-12-10T00:00:00.200Z", seq: 3 },
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "startup_error", ts: "2026-12-10T00:00:00.300Z", seq: 4 },
  ];
  const legacy = diagnoseFailure(legacyEvents(READ_ONLY_WORKTREE_REQUIRED_MESSAGE), runId);
  assert.equal(legacy.category, "unknown");
  assert.equal(legacy.code, "read_only_worktree_required", "旧转录的固定文本照旧给具名结论");
  assert.match(legacy.evidence[0].fact, /隔离工作树建不出来/);
  // 不逐字相等（前缀/后缀/别的句子）就不认——不扫关键词、不猜。
  for (const other of [
    `prefix: ${READ_ONLY_WORKTREE_REQUIRED_MESSAGE}`,
    `readOnly mode requires an isolated worktree, but worktree creation failed (read_only_worktree_required)`,
    "registry not found at config/agents.json",
  ]) {
    const d = diagnoseFailure(legacyEvents(other), runId);
    assert.equal(d.code, null, `不认非完整固定文本: ${other.slice(0, 40)}`);
    assert.deepEqual(d.evidence, [], "不虚构证据");
  }
});

// ---------------------------------------------------------------------------
// 第 254 批续修 1：spawn ENOENT 的两种原因必须分开说——
//   · MSIX 重定向只是"可能原因之一"（不断言不是 cwd 问题），并给出按 §3.2 判读一
//     核对工作目录的指引；
//   · 可执行文件就是 WAO 自己跑的 node（== process.execPath，不分大小写）时，
//     后台 runner 自己就跑在它上面，不加 MSIX 那句，只给 cwd 判读；
//   · 只认结构化 errorCode/errorPath，或旧转录里完整的 `spawn <path> ENOENT` 文本；
//     路径里碰巧含 ENOENT/Unauthorized 的其它失败不误判。
// ---------------------------------------------------------------------------

test("b254: spawn ENOENT 且可执行文件在 LOCALAPPDATA 下 → MSIX 只作可能原因之一（同时给 cwd 核对指引，不断言排除 cwd）", () => {
  const runId = "run_b254_spawn_enoent";
  const localAppData = "C:\\Users\\tester\\AppData\\Local";
  const env = { LOCALAPPDATA: localAppData };
  const eventsWithSpawnError = (execPath) => [
    { type: "run.started", runId, agentId: "agy_hq", backend: "antigravity-cli", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "prompt.sent", runId, agentId: "agy_hq", prompt: "do it", ts: "2026-12-10T00:00:00.100Z", seq: 2 },
    { type: "run.error", runId, agentId: "agy_hq", phase: "spawn", error: `spawn ${execPath} ENOENT`, ts: "2026-12-10T00:00:00.200Z", seq: 3 },
    { type: "run.state_change", runId, agentId: "agy_hq", from: "pending", to: "failed", reason: "spawn_error", ts: "2026-12-10T00:00:00.300Z", seq: 4 },
  ];
  const MSIX_FACT = /MSIX/;

  // 1) 绝对路径落在 LOCALAPPDATA 下 → 崩溃事实 + 一句"可能原因之一"。
  const under = diagnoseFailure(
    eventsWithSpawnError("C:\\Users\\tester\\AppData\\Local\\agy\\bin\\agy.exe"), runId, { env },
  );
  assert.equal(under.category, "crash", "spawn 失败仍是 crash 类别（不扩类别闭集）");
  assert.equal(under.evidence.length, 2, "原有启动失败事实 + 一条可能原因");
  const fact = under.evidence[1].fact;
  assert.match(fact, MSIX_FACT, "点名 MSIX 打包宿主");
  assert.match(fact, /可能原因之一/, "只说可能原因之一，不断言别的都排除");
  assert.match(fact, /%LOCALAPPDATA%/, "点名 LOCALAPPDATA");
  assert.match(fact, /\\.local\\bin/, "给出普通目录的落点");
  assert.match(fact, /binary/, "指向注册表 binary 的绝对路径");
  assert.match(fact, /§3\.2/, "同时指向排障手册 §3.2 的判读一");
  assert.match(fact, /cwd/, "提示先核对工作目录是否还在");
  assert.ok(!/不是 cwd/.test(fact), "不再断言'这不是 cwd 问题'");
  // 2) 大小写不敏感（Windows 路径比较）。
  const upper = diagnoseFailure(
    eventsWithSpawnError("c:\\users\\TESTER\\appdata\\local\\Agy\\bin\\agy.exe"), runId, { env },
  );
  assert.equal(upper.evidence.length, 2, "大小写不同仍判在 LOCALAPPDATA 下");
  // 3) 不在 LOCALAPPDATA 下（普通目录）→ 不加这句。
  const outside = diagnoseFailure(
    eventsWithSpawnError("C:\\Users\\tester\\.local\\bin\\agy.exe"), runId, { env },
  );
  assert.equal(outside.category, "crash");
  assert.equal(outside.evidence.length, 1, "普通目录不附 MSIX 判读");
  assert.ok(!outside.evidence.some((e) => MSIX_FACT.test(e.fact)), "不虚构 MSIX 原因");
  // 4) 前缀相邻但不在同一路径段（Local2 ≠ Local/）→ 不加。
  const sibling = diagnoseFailure(
    eventsWithSpawnError("C:\\Users\\tester\\AppData\\Local2\\agy\\bin\\agy.exe"), runId, { env },
  );
  assert.equal(sibling.evidence.length, 1, "路径段边界不匹配");
  // 5) 环境里拿不到 LOCALAPPDATA → 不加这句（不猜）。
  assert.equal(diagnoseFailure(eventsWithSpawnError("C:\\Users\\tester\\AppData\\Local\\agy\\bin\\agy.exe"), runId, { env: {} }).evidence.length, 1);
  // 6) 相对/裸可执行名（PATH 上的名字）证明不了位置 → 不加。
  const bare = diagnoseFailure(eventsWithSpawnError("agy"), runId, { env });
  assert.equal(bare.evidence.length, 1, "裸名字不判 LOCALAPPDATA");
});

test("b254 续修 1: 可执行文件就是 WAO 自己的 node（== process.execPath，大小写不敏感）→ 不加 MSIX，只给 cwd 判读", () => {
  const runId = "run_b254_own_node";
  const eventsWithSpawnError = (execPath) => [
    { type: "run.started", runId, agentId: "coder_hq", backend: "codex", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.error", runId, agentId: "coder_hq", phase: "spawn", error: `spawn ${execPath} ENOENT`, ts: "2026-12-10T00:00:00.200Z", seq: 3 },
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "spawn_error", ts: "2026-12-10T00:00:00.300Z", seq: 4 },
  ];
  // 模拟实测形态：WAO 自己的 node 在 %LOCALAPPDATA%\Programs\nodejs-v22\node.exe，
  // cwd 目录没了时 Node 把 ENOENT 归咎到它身上。本机 process.execPath 就是这么跑的，
  // 大小写不敏感比较必须认出来，不能反过来说成 MSIX 重定向。
  const execPath = process.execPath;
  const env = { LOCALAPPDATA: process.execPath.replace(/[\\/][^\\/]+$/, "") };
  // “大写也是同一个”只是 Windows 的路径规则。
  const variants = [["原样", execPath]];
  if (process.platform === "win32") variants.push(["大写", execPath.toUpperCase()]);
  for (const [label, path] of variants) {
    const d = diagnoseFailure(eventsWithSpawnError(path), runId, { env });
    assert.equal(d.category, "crash", label);
    assert.ok(!d.evidence.some((e) => /MSIX/.test(e.fact)), `${label}: 不加 MSIX 那句`);
    assert.equal(d.evidence.length, 2, `${label}: 给一条 cwd 判读`);
    assert.match(d.evidence[1].fact, /cwd/, `${label}: 指向工作目录`);
    assert.match(d.evidence[1].fact, /§3\.2/, `${label}: 指向排障手册 §3.2 判读一`);
  }
});

test("b254: 认自己的 node——'/' 开头的路径也认、区分大小写；Windows 形状的路径不分大小写", () => {
  const runId = "run_b254_own_node_shapes";
  const evidenceCount = (execPath, ownExecPath) => diagnoseFailure([
    { type: "run.started", runId, agentId: "coder_hq", backend: "codex", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.error", runId, agentId: "coder_hq", phase: "spawn", error: `spawn ${execPath} ENOENT`, ts: "2026-12-10T00:00:00.200Z", seq: 2 },
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "spawn_error", ts: "2026-12-10T00:00:00.300Z", seq: 3 },
  ], runId, { env: {}, ownExecPath }).evidence.length;

  assert.equal(evidenceCount("/opt/node/bin/node", "/opt/node/bin/node"), 2, "同一个 → 给 cwd 判读");
  assert.equal(evidenceCount("/opt/node/bin/NODE", "/opt/node/bin/node"), 1, "大小写不同是另一个文件");
  assert.equal(evidenceCount("c:\\nodejs\\NODE.EXE", "C:\\nodejs\\node.exe"), 2, "Windows 形状不分大小写");
});

test("b254 续修 1: 只认完整的 spawn ENOENT 文本（路径里碰巧含 ENOENT/Unauthorized 的失败不误判）", () => {
  const runId = "run_b254_spawn_shapes";
  const env = { LOCALAPPDATA: "C:\\Fixture\\AppData\\Local" };
  const eventsWith = (error) => [
    { type: "run.started", runId, agentId: "coder_hq", backend: "codex", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.error", runId, agentId: "coder_hq", phase: "spawn", error, ts: "2026-12-10T00:00:00.200Z", seq: 2 },
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "spawn_error", ts: "2026-12-10T00:00:00.300Z", seq: 3 },
  ];
  // (a) 真实 ENOENT 落在 Unauthorized 子目录下：归类必须是 crash，不是 provider_auth。
  const unauthorizedDir = diagnoseFailure(
    eventsWith("spawn C:\\Fixture\\AppData\\Local\\Unauthorized\\bin\\helper.exe ENOENT"), runId, { env },
  );
  assert.equal(unauthorizedDir.category, "crash", "路径里的 Unauthorized 不当作上游认证失败");
  assert.equal(unauthorizedDir.code, null, "不给认证码");
  assert.ok(unauthorizedDir.evidence.some((e) => /MSIX/.test(e.fact)), "真实 ENOENT 形状照常判 LOCALAPPDATA");
  // (b) EACCES 报文、路径里碰巧有 "ENOENT"：不是完整 spawn ENOENT 文本 → 不加 MSIX。
  const eacces = diagnoseFailure(
    eventsWith("spawn C:\\Fixture\\AppData\\Local\\helper ENOENT.exe EACCES"), runId, { env },
  );
  assert.equal(eacces.category, "crash");
  assert.ok(!eacces.evidence.some((e) => /MSIX/.test(e.fact)), "非完整 spawn ENOENT 文本不判 MSIX");
  // (c) 文本带前后缀（不是整条 Node 报文）→ 不加。
  const suffixed = diagnoseFailure(
    eventsWith("spawn C:\\Fixture\\AppData\\Local\\helper.exe ENOENT (retried twice)"), runId, { env },
  );
  assert.ok(!suffixed.evidence.some((e) => /MSIX/.test(e.fact)), "带后缀的文本不算完整报文");
});

test("b254 续修 1: 结构化 errorCode/errorPath 优先——旧文本不可解析时也能判，非 ENOENT 码不加", () => {
  const runId = "run_b254_structured_spawn";
  const env = { LOCALAPPDATA: "C:\\Fixture\\AppData\\Local" };
  const eventsWith = (error, extra = {}) => [
    { type: "run.started", runId, agentId: "coder_hq", backend: "codex", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.error", runId, agentId: "coder_hq", phase: "spawn", error, ts: "2026-12-10T00:00:00.200Z", seq: 2, ...extra },
    { type: "run.state_change", runId, agentId: "coder_hq", from: "pending", to: "failed", reason: "spawn_error", ts: "2026-12-10T00:00:00.300Z", seq: 3 },
  ];
  // 结构化事实在：即使文本不是 Node 原样报文，也能判（路径来自 errorPath，不解析文本）。
  const structured = diagnoseFailure(
    eventsWith("failed to start helper", { errorCode: "ENOENT", errorPath: "C:\\Fixture\\AppData\\Local\\bin\\helper.exe" }),
    runId, { env },
  );
  assert.ok(structured.evidence.some((e) => /MSIX/.test(e.fact)), "结构化 ENOENT + 路径照常判");
  // 结构化码不是 ENOENT（如 EACCES）→ 不加 MSIX。
  const eacces = diagnoseFailure(
    eventsWith("failed to start helper", { errorCode: "EACCES", errorPath: "C:\\Fixture\\AppData\\Local\\bin\\helper.exe" }),
    runId, { env },
  );
  assert.ok(!eacces.evidence.some((e) => /MSIX/.test(e.fact)), "非 ENOENT 码不加");
  // 结构化 ENOENT 但路径就是本机 node → 不加 MSIX（与文本路径同一判据）。
  const own = diagnoseFailure(
    eventsWith("failed to start", { errorCode: "ENOENT", errorPath: process.execPath }),
    runId, { env },
  );
  assert.ok(!own.evidence.some((e) => /MSIX/.test(e.fact)), "本机 node 不加");
  // 结构化 ENOENT 文本里含 unauthorized 字样（路径/报文）：不当作上游认证失败。
  const noAuth = diagnoseFailure(
    eventsWith("spawn Unauthorized helper.exe ENOENT", { errorCode: "ENOENT", errorPath: "C:\\Fixture\\AppData\\Local\\x.exe" }),
    runId, { env },
  );
  assert.equal(noAuth.category, "crash", "结构化 spawn 失败文本不参与认证判读");
});

test("b254: spawn ENOENT 的判读只在 spawn 阶段——phase=wait 的同一文本不附 MSIX 判读", () => {
  const runId = "run_b254_wait_enoent";
  const env = { LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local" };
  const waitExit = [
    { type: "run.started", runId, agentId: "agy_hq", backend: "antigravity-cli", ts: "2026-12-10T00:00:00.000Z", seq: 1 },
    { type: "run.error", runId, agentId: "agy_hq", phase: "wait", error: "spawn C:\\Users\\tester\\AppData\\Local\\agy\\bin\\agy.exe ENOENT", ts: "2026-12-10T00:00:00.200Z", seq: 2 },
    { type: "run.state_change", runId, agentId: "agy_hq", from: "pending", to: "failed", reason: "backend_error", ts: "2026-12-10T00:00:00.300Z", seq: 3 },
  ];
  assert.ok(!diagnoseFailure(waitExit, runId, { env }).evidence.some((e) => /MSIX/.test(e.fact)),
    "MSIX 判读只挂在 spawn 阶段的启动失败上");
});

// ---------------------------------------------------------------------------
// 第 299 批：antigravity-cli headless 轮被 harness 权限策略拒绝动作 → permission_denied。
//
// 真实样本（转录最后一条 run.error，phase:wait；src/backends/parsers/antigravityCli.js
// 生成）：
//   antigravity-cli: headless mode auto-denied the action and ended the turn
//   (denied_actions: read_file (ReadFile); permission check failed for read_file
//   "D:/x/outside.txt": user denied permission for read_file(D:/x/outside.txt)) —
//   this is a harness interception, not work the worker finished; a write step's DONE
//   does not mean the write landed（写入步骤的 DONE 不代表写成）
// 旧运行的分号后可没有原话，只有 `(denied_actions: read_file (ReadFile))`。
//
// 契约：
//   - state=failed 且本运行**最后一条** run.error 以这句控制面前缀开头 → permission_denied，
//     不带 code；只认控制面整句，不宽泛匹配 "permission denied"；
//   - 事实写出被拒动作名（可多个）；有原话时写清理过的被拒目标（isolationDisplayPath）；
//     与 4.4 同一做法，有通过的证据审计时补「有产出」事实；
//   - 先于 auth/capacity/config 文本规则：被拒目标路径里带 error401 / quota 字样也不改判；
//   - worker 消息、工具输出、别的运行里的同文都不触发；更早的拒绝句不抢其后真终局错误。
// ---------------------------------------------------------------------------

const PERMISSION_RUN = "run_b299_permission";
const PERMISSION_PREFIX = "antigravity-cli: headless mode auto-denied the action and ended the turn";

function permissionDeniedError({ actions = "read_file (ReadFile)", denial = null } = {}) {
  return `${PERMISSION_PREFIX} (denied_actions: ${actions}`
    + `${denial === null ? "" : `; ${denial}`}) — this is a harness interception, not work the worker finished; `
    + "a write step's DONE does not mean the write landed（写入步骤的 DONE 不代表写成）";
}

function permissionDeniedEvents(error, { extra = [], lastError, runId = PERMISSION_RUN } = {}) {
  const events = [
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-12-14T09:00:01.000Z" },
    ...extra,
    { type: "run.error", phase: "wait", runId, ts: "2026-12-14T09:10:05.000Z", error },
  ];
  if (lastError !== undefined) {
    events.push({ type: "run.error", phase: "wait", runId, ts: "2026-12-14T09:11:05.000Z", error: lastError });
  }
  events.push({
    type: "run.state_change", to: "failed", reason: "backend_error", runId,
    ts: lastError !== undefined ? "2026-12-14T09:11:05.000Z" : "2026-12-14T09:10:05.000Z",
  });
  return events;
}

function permissionDiagnosis(error, opts) {
  return diagnoseFailure(permissionDeniedEvents(error, opts), opts?.runId ?? PERMISSION_RUN);
}

test("b299: harness 权限拒绝（带原话）→ permission_denied，事实写出动作与清理过的目标", () => {
  const d = permissionDiagnosis(permissionDeniedError({
    denial: "permission check failed for read_file \"D:/x/outside.txt\": user denied permission for read_file(D:/x/outside.txt)",
  }));
  assert.equal(d.category, "permission_denied");
  assert.equal(d.code, null, "permission_denied 没有 code");
  assert.ok(DIAGNOSIS_CATEGORIES.includes("permission_denied"), "类别 ∈ 闭集");
  assert.equal(d.evidence.length, 1);
  assert.equal(d.evidence[0].eventType, "run.error");
  assert.match(d.evidence[0].fact, /read_file/, "事实写出被拒的动作名");
  assert.match(d.evidence[0].fact, /denied target: D:\/x\/outside\.txt/, "有原话时带被拒目标");
  assert.ok(!JSON.stringify(d.evidence).includes("user denied permission for read_file("),
    "整句原文不回显");
  assert.ok(!JSON.stringify(d.evidence).match(/建议|应该|retry|重派|换\s*worker/), "证据不含处方");
});

test("b299: 旧形状（分号后没有原话）→ permission_denied，只写动作、不写目标", () => {
  const d = permissionDiagnosis(permissionDeniedError({ actions: "read_file (ReadFile)" }));
  assert.equal(d.category, "permission_denied");
  assert.match(d.evidence[0].fact, /read_file/);
  assert.ok(!/denied target/.test(d.evidence[0].fact), "没有原话就没有目标");
});

test("b299: 被拒的是整条命令 → 只写动作名，命令行（里面的主目录）不进事实", () => {
  const d = permissionDiagnosis(permissionDeniedError({
    actions: "command (Bash)",
    denial: "permission check failed for unsandboxed \"dir C:\\\\Users\\\\tester\\\\ -Force; echo ok\": user denied",
  }));
  assert.equal(d.category, "permission_denied");
  assert.match(d.evidence[0].fact, /command/);
  assert.ok(!/tester|denied target/.test(d.evidence[0].fact), d.evidence[0].fact);
});

test("b299: 一次拒绝多个动作 → 动作名全部写出", () => {
  const d = permissionDiagnosis(permissionDeniedError({
    actions: "command (Bash), mcp (McpTool), write_file (Edit)",
    denial: "permission check failed for write_file \"D:/x/outside.txt\": user denied",
  }));
  assert.equal(d.category, "permission_denied");
  const fact = d.evidence[0].fact;
  for (const action of ["command", "mcp", "write_file"]) assert.match(fact, new RegExp(`\\b${action}\\b`), `动作 ${action}`);
});

test("b299: 有通过的证据审计 → 仍归 permission_denied，并补「有产出」事实（同 4.4）", () => {
  const d = permissionDiagnosis(permissionDeniedError(), {
    extra: [{ type: "run.evidence_audit", passed: true, runId: PERMISSION_RUN, ts: "2026-12-14T09:05:00.000Z" }],
  });
  assert.equal(d.category, "permission_denied", "拒绝句比有产出的运行更具体");
  assert.deepEqual(d.evidence[1], { eventType: "run.evidence_audit", fact: "有产出（证据审计通过），需人工确认" });
});

test("b299 排序: 被拒目标路径里带 error401 / quota 字样 → 仍是 permission_denied（不被 auth/capacity 抢走）", () => {
  const d = permissionDiagnosis(permissionDeniedError({
    denial: "permission check failed for read_file \"D:/x/error401/quota_exhausted.txt\": user denied",
  }));
  assert.equal(d.category, "permission_denied", "路径里的字样不是 provider 报文");
  assert.equal(d.code, null);
  assert.match(d.evidence[0].fact, /D:\/x\/error401\/quota_exhausted\.txt/);
});

test("b299 不得误触发: worker 消息里复述这句话、或别的运行写同样的 run.error 都不算", () => {
  const quoted = permissionDeniedError();
  const workerMessage = permissionDiagnosis(quoted, {
    extra: [{ type: "run.event", kind: "message", role: "assistant", parts: [{ type: "text", text: quoted }], runId: PERMISSION_RUN, ts: "2026-12-14T09:05:00.000Z" }],
    lastError: "process exited with code 1",
  });
  assert.notEqual(workerMessage.category, "permission_denied",
    "worker 复述不是控制面的 run.error——照原路径走（有活动无产出）");
  const foreign = permissionDiagnosis("process exited with code 1", {
    extra: [{ type: "run.error", phase: "wait", runId: "run_other", ts: "2026-12-14T09:06:00.000Z", error: quoted }],
  });
  assert.equal(foreign.category, "crash", "别的运行的同文在绑定后不参与本运行判定");
});

test("b299 最后一条: 更早的权限拒绝句不抢其后真终局错误", () => {
  const d = permissionDiagnosis(permissionDeniedError(), { lastError: "process exited with code 1" });
  assert.equal(d.category, "crash", "只认本运行最后一条 run.error");
  assert.ok(!d.evidence.some((e) => /harness denied permission/.test(e.fact)));
});

test("b299: 没有失败终态时这句不触发（不把 completed 的运行判成权限拒绝）", () => {
  const runId = "run_b299_permission_completed";
  const events = [
    { type: "run.started", runId, agentId: "agy", ts: "2026-12-14T09:00:00.000Z", seq: 1 },
    { type: "run.error", phase: "wait", runId, error: permissionDeniedError(), ts: "2026-12-14T09:00:02.000Z", seq: 2 },
    { type: "run.state_change", to: "completed", reason: "done", runId, ts: "2026-12-14T09:00:03.000Z", seq: 3 },
  ];
  assert.equal(diagnoseFailure(events, runId).category, "none");
});

test("第 331a 批: worker_question 终态 → 具名诊断类别（control_plane 来源），不落 unknown/backend", async () => {
  const { projectObservation } = await import("../../src/application/runObservationProjection.js");
  const runId = "run_331a_diag";
  const events = [
    { type: "run.started", runId, agentId: "coder_hq", ts: "2026-12-19T00:00:00.000Z", seq: 1 },
    { type: "run.state_change", runId, from: "running", to: "failed", reason: "worker_question", ts: "2026-12-19T00:00:02.000Z", seq: 2 },
    { type: "run.worker_question", runId, kind: "lead_decision_required", ts: "2026-12-19T00:00:02.000Z", seq: 3 },
  ];
  assert.ok(DIAGNOSIS_CATEGORIES.includes("worker_question"));
  const d = diagnoseFailure(events, runId);
  assert.equal(d.category, "worker_question");
  assert.equal(d.code, null);
  assert.equal(d.evidence.length, 1);
  assert.equal(d.evidence[0].eventType, "run.worker_question");
  assert.match(d.evidence[0].fact, /asked the Lead for a decision/);
  assert.match(d.evidence[0].fact, /kind=lead_decision_required/);
  assert.ok(!d.evidence[0].fact.includes("Which "), "不带问题原文");
  // scope expansion kind
  const dScope = diagnoseFailure([
    { type: "run.started", runId, agentId: "coder_hq" },
    { type: "run.state_change", runId, to: "failed", reason: "worker_question" },
    { type: "run.worker_question", runId, kind: "scope_expansion_required" },
  ], runId);
  assert.equal(dScope.category, "worker_question");
  assert.match(dScope.evidence[0].fact, /kind=scope_expansion_required/);
  // 未绑定调用方不消费
  assert.notEqual(diagnoseFailure(events).category, "worker_question");
  // 外 run 信封 + 非 worker_question 终态不误判
  const foreign = events.map((e) => ({ ...e, runId: "run_other" }));
  assert.notEqual(diagnoseFailure(foreign, runId).category, "worker_question");
  const completed = [
    events[0],
    { type: "run.state_change", runId, from: "running", to: "completed", reason: "done" },
    { type: "run.worker_question", runId, kind: "lead_decision_required" },
  ];
  assert.notEqual(diagnoseFailure(completed, runId).category, "worker_question", "非提问终态不认残留事实");
  // 观察投影：termination.source 是 control_plane（不是 unknown / backend）
  const obs = projectObservation({ events, runId, currentState: "failed", terminal: true, waitedMs: 0, windowMs: 0 });
  assert.equal(obs.termination?.source, "control_plane");
  assert.equal(obs.observation.outcome, "terminal");
});

// ---------------------------------------------------------------------------
// 第 355 批：上游内容策略拒绝与 MiniMax 断连都先于通用 evidence-passed 归类。
// ---------------------------------------------------------------------------

const PROVIDER_POLICY_RUN = "run_provider_policy_flagged";
const PROVIDER_POLICY_FACT_TEXT = "provider content policy flagged the request (content_flagged)";

function providerPolicyEvents(error) {
  return [
    { type: "run.state_change", to: "running", reason: "start", runId: PROVIDER_POLICY_RUN, ts: "2026-12-22T10:00:01.000Z" },
    { type: "run.evidence_audit", passed: true, runId: PROVIDER_POLICY_RUN, ts: "2026-12-22T10:04:54.000Z" },
    { type: "run.error", phase: "wait", runId: PROVIDER_POLICY_RUN, ts: "2026-12-22T10:04:55.000Z", error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId: PROVIDER_POLICY_RUN, ts: "2026-12-22T10:04:55.000Z" },
  ];
}

test("上游内容过滤: cybersecurity 原文与 content was flagged → provider_policy/content_flagged，已有产出也不吞分类", () => {
  for (const error of [
    "This content was flagged for possible cybersecurity risk",
    "OpenAI upstream: content was flagged by the provider safety policy",
  ]) {
    const d = diagnoseFailure(providerPolicyEvents(error), PROVIDER_POLICY_RUN);
    assert.equal(d.category, "provider_policy");
    assert.equal(d.code, "content_flagged");
    assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: PROVIDER_POLICY_FACT_TEXT }]);
    assert.ok(!JSON.stringify(d.evidence).includes("cybersecurity"), "证据不回显上游原文");
  }
  assert.equal(isValidDiagnosisCode("provider_policy", "content_flagged"), true);
  assert.equal(isValidDiagnosisCode("provider_policy", "rate_limited"), false);
  assert.equal(isValidDiagnosisCode("provider_capacity", "content_flagged"), false);
  assert.deepEqual([...PROVIDER_POLICY_DIAGNOSIS_CODES], ["content_flagged"]);
});

test("上游内容过滤: 只认本运行最后一条 run.error，不把普通叙述或较早错误升级", () => {
  const unrelated = diagnoseFailure(providerPolicyEvents("worker discussed content flagging in general"), PROVIDER_POLICY_RUN);
  assert.notEqual(unrelated.category, "provider_policy");

  const earlier = providerPolicyEvents("This content was flagged for possible cybersecurity risk");
  earlier.splice(3, 0, { type: "run.error", phase: "wait", runId: PROVIDER_POLICY_RUN, ts: "2026-12-22T10:04:55.100Z", error: "process exited with code 1" });
  const d = diagnoseFailure(earlier, PROVIDER_POLICY_RUN);
  assert.notEqual(d.category, "provider_policy", "较早的过滤文本不抢最后一条进程错误");
});

test("上游分类: spawn 路径的报文碰巧含匹配短语，不得冒充上游自报错误（退出兜底附带的 stderr 尾尚未区分）", () => {
  for (const error of [
    "spawn D:/tools/content was flagged/helper.js ENOENT",
    "spawn D:/tools/upstream error: terminated/helper.js ENOENT",
  ]) {
    const runId = "run_spawn_provider_signal";
    const d = diagnoseFailure([
      { type: "run.state_change", to: "running", reason: "start", runId },
      { type: "run.error", phase: "spawn", error, runId },
      { type: "run.state_change", to: "failed", reason: "spawn_error", runId },
    ], runId);
    assert.equal(d.category, "crash", error);
    assert.notEqual(d.category, "provider_policy");
    assert.notEqual(d.category, "provider_disconnect");
  }
});

test("MiniMax 上游断开: 有通过的证据审计也归 provider_disconnect，不再落通用后端失败", () => {
  const events = minimaxTerminatedEvents(MINIMAX_TERMINATED_ERROR, [
    { type: "run.evidence_audit", passed: true, runId: MINIMAX_TERMINATED_RUN, ts: "2026-12-22T10:04:54.000Z" },
  ]);
  const d = diagnoseFailure(events, MINIMAX_TERMINATED_RUN);
  assert.equal(d.category, "provider_disconnect");
  assert.equal(d.code, null);
  assert.deepEqual(d.evidence, [{ eventType: "run.error", fact: MINIMAX_TERMINATED_FACT_TEXT }]);
});
