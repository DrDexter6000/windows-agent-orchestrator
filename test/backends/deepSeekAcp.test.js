// test/backends/deepSeekAcp.test.js
//
// ADR-0031（B-2）：deepseek-acp backend 确定性单测。
//
// 注入式 fake spawn/transport 纪律：零真实 dsh、
// 零模型调用、零网络。child 是 PassThrough 流拼的 fake（stdin 可读出 backend 发出的
// JSON-RPC 帧、stdout 由测试喂帧），wire 事实形状取自
// scripts/reliability/dsh-acp/evidence/*.json（F2–F8）。
//
// 覆盖：§3.4 投影表各行、终态映射、权限应答三分支、tripwire 命中、未绑定
// sessionId、未知 update 类型、断链、usage 去重、containment 拒绝、
// sessionReuse resume fail-closed、argv 组装与临时 patch 清理、孤儿清扫。

import test from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import {
  DENIED_ORCHESTRATION_TOOLS,
  DeepSeekAcpBackend,
  DeepSeekAcpEventQueue,
  EXPECTED_CONTAINMENT_OVERLAY,
  parseContainmentOverlay,
  serializeRoleContractPatch,
  SETTABLE_REASONING_EFFORTS,
  DSH_PERMISSION_MODES,
  DSH_PERMISSION_MODE_ENV,
} from "../../src/backends/deepSeekAcp.js";
import { compileInvocation } from "../../src/backends/processBackend.js";
import { backendCapabilitySnapshot, backendFor } from "../../src/backends/factory.js";
import { normalizeAgent } from "../../src/registry.js";
import { inheritedEnvNames, requiredCredentialNames } from "../../src/envPolicy.js";
import { runBackground } from "../../src/backgroundRunner.js";
import { JsonlTranscript, readTranscript } from "../../src/transcript.js";

const REFERENCE_CONTAINMENT = readFileSync(
  new URL("../../scripts/reliability/dsh-acp/wao-contain-safe.patch.yml", import.meta.url),
  "utf8",
);

function agent(overrides = {}) {
  return {
    id: "coder_low_dsh",
    backend: "deepseek-acp",
    cwd: process.cwd(),
    // 绝对路径跳过 where.exe 探测；spawn 本身被 stub。
    binary: "D:/wao-test/dsh-acp-stub.exe",
    credentialEnv: "DEEPSEEK_API_KEY",
    ...overrides,
  };
}

/** fake 子进程：PassThrough 三流 + spawn 即成功 + kill/end 即 close。 */
function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 424242;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  const originalOnce = child.once.bind(child);
  child.once = (event, listener) => {
    originalOnce(event, listener);
    if (event === "spawn") queueMicrotask(() => listener());
    return child;
  };
  child.end = (code = 0) => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.emit("close", code, null);
  };
  child.kill = () => {
    child.end(1);
    return true;
  };
  return child;
}

/** fake ACP 对端：自动应答握手（initialize/session/new/set_config_option/close/cancel），记录全部帧。 */
function fakeAcpPeer(child, {
  sessionId = "sess-acp-1",
  agentName = "deepseek-harness-acp",
  // session/resume 的应答策略（§3.6）：缺省成功（响应带 configOptions、无
  // sessionId 回显——evidence/phase2-resume.json 形状）。可注入
  // { error }（上游拒绝）/ { echoDifferentSessionId: true }（回显不同 id）/
  // { effortValue }（configOptions 里 reasoning_effort.currentValue）。
  resumeMode = null,
  // session/set_config_option 的应答策略：缺省确认请求值（Phase 5 实测响应形状：
  // { configOptions: [...] }，reasoning_effort.currentValue = 生效值）。
  // 测试可注入 { confirmValue }（伪确认值）/ { omitOption }（响应不含该选项）/
  // { error: { code, message } }（JSON-RPC 错误，如旧 runtime -32601）。
  setConfigOptionMode = "confirm",
} = {}) {
  const clientRequests = [];
  const serverRequestResponses = [];
  const send = (obj) => child.stdout.write(JSON.stringify(obj) + "\n");
  const lines = readline.createInterface({ input: child.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const message = JSON.parse(line);
    if (message.method) {
      clientRequests.push(message);
      if (message.method === "initialize") {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              agentInfo: { name: agentName, version: "0.0.1" },
              sessionCapabilities: { close: {}, list: {}, resume: {} },
            },
          },
        });
      } else if (message.method === "session/new") {
        send({ jsonrpc: "2.0", id: message.id, result: { sessionId } });
      } else if (message.method === "session/resume") {
        // §3.6 resume wire（evidence/phase2-resume.json 形状）：默认成功，响应带
        // configOptions（无 sessionId 回显）。测试可注入 resumeMode 改错/换 id。
        if (resumeMode?.error) {
          send({ jsonrpc: "2.0", id: message.id, error: resumeMode.error });
          return;
        }
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            ...(resumeMode?.echoDifferentSessionId ? { sessionId: "sess-acp-OTHER" } : {}),
            configOptions: [{
              id: "reasoning_effort",
              category: "thought_level",
              currentValue: resumeMode?.effortValue ?? "high",
            }],
          },
        });
      } else if (message.method === "session/set_config_option") {
        if (setConfigOptionMode.error) {
          send({ jsonrpc: "2.0", id: message.id, error: setConfigOptionMode.error });
          return;
        }
        const options = setConfigOptionMode.omitOption ? [] : [{
          id: "reasoning_effort",
          name: "Reasoning effort",
          category: "thought_level",
          type: "select",
          currentValue: setConfigOptionMode.confirmValue ?? message.params?.value,
          options: [
            { value: "off", name: "Off" },
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
            { value: "max", name: "Max" },
          ],
        }];
        send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options } });
      } else if (message.method === "session/close") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
        child.end(0);
      } else if (message.method === "session/cancel") {
        send({ jsonrpc: "2.0", id: message.id, result: {} });
      }
      return;
    }
    serverRequestResponses.push(message);
  });
  return {
    clientRequests,
    serverRequestResponses,
    sessionId,
    respond(id, result) { send({ jsonrpc: "2.0", id, result }); },
    respondError(id, error) { send({ jsonrpc: "2.0", id, error }); },
    notify(update, sid = sessionId) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update } });
    },
    serverRequest(id, method, params) {
      send({ jsonrpc: "2.0", id, method, params });
    },
    closeTransport(code = 0) { child.stdout.end(); child.end(code); },
    // 摘掉假对端挂在 child.stdin 上的 readline：readline 自带一个会抛错的
    // 'error' 监听（真实现从不在 stdin 上放 readline），不断管测试里它会盖过
    // 被测的常驻监听。
    detachStdinReader() { lines.close(); },
  };
}

async function collect(handle) {
  const events = [];
  for await (const event of handle.events(new AbortController().signal)) events.push(event);
  return events;
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(10);
  }
  return Boolean(predicate());
}

/**
 * 跑一个完整场景：建 containment 夹具 → 注入 fake spawn → 握手 → drive 驱动
 * wire 帧 → 收全事件。drive 结束后若 transport 仍开着且 prompt 已应答，
 * 终态路径会自行 session/close → child.end → 队列关闭。
 */
async function runAcpScenario({ drive, task, agentOverrides = {}, containmentText = REFERENCE_CONTAINMENT, peerOptions = {}, platform, backendOptions = {}, preCollect = false }) {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
  const containmentPath = join(dir, "wao-contain.patch.yml");
  writeFileSync(containmentPath, containmentText, "utf8");
  const child = makeFakeChild();
  const spawnCalls = [];
  const backend = new DeepSeekAcpBackend({
    containmentPatchPath: containmentPath,
    platform,
    ...backendOptions,
    spawnFn: (binary, args, opts) => {
      spawnCalls.push({ binary, args, opts });
      return child;
    },
  });
  const peer = fakeAcpPeer(child, peerOptions);
  const handle = await backend.spawn(agent(agentOverrides), task ?? { prompt: "do the task" });
  const promptRequest = () => peer.clientRequests.find((m) => m.method === "session/prompt");
  let events;
  if (preCollect) {
    events = [];
    const waiters = [];
    const consumer = (async () => {
      for await (const event of handle.events(new AbortController().signal)) {
        events.push(event);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          if (waiters[i].pred(event)) {
            const [waiter] = waiters.splice(i, 1);
            waiter.resolve(true);
          }
        }
      }
    })();
    const waitForEvent = (pred, timeoutMs = 2000) => new Promise((resolve) => {
      if (events.some(pred)) {
        resolve(true);
        return;
      }
      const waiter = { pred, resolve };
      waiters.push(waiter);
      setTimeout(() => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) {
          waiters.splice(index, 1);
          resolve(false);
        }
      }, timeoutMs).unref?.();
    });
    await drive?.({ peer, child, handle, promptRequest, spawnCalls, containmentPath, dir, events, waitForEvent });
    await consumer;
  } else {
    await drive?.({ peer, child, handle, promptRequest, spawnCalls, containmentPath, dir });
    events = await collect(handle);
  }
  rmSync(dir, { recursive: true, force: true });
  return { events, peer, child, handle, spawnCalls, backend, containmentPath };
}

// ===== policy / containment / 资产钉 =====

test("ACP policy: effort 只放行 wire 实证可设置交集 low/high/max（Phase 5）；其余固定文案拒；model 块须 {id, providerID} 双字段（0046 §3/§5 第④步接线）", () => {
  const backend = new DeepSeekAcpBackend();
  // Phase 5（evidence/phase5-config-option-set*.json，2026-09-20 真实 dsh 实测）：
  // session/set_config_option 可设置 reasoning_effort（off/low/max 有直接
  // set-确认证据，high 是 session/new 缺省 currentValue）。值域门 = WAO 六值
  // 闭集 ∩ ACP 广告四档 = low/high/max；无证据支持映射，不发明映射。
  for (const effort of SETTABLE_REASONING_EFFORTS) {
    assert.doesNotThrow(
      () => backend.validateAgentPolicy(agent({ reasoning: { effort } })),
      effort,
    );
  }
  // 域外值固定文案拒绝（含 WAO 闭集成员 minimal/medium/xhigh——ACP 不广告，
  // medium 有 -32602 负对照直接证据；off 不在 WAO registry 闭集）。
  for (const effort of ["off", "minimal", "medium", "xhigh", "ultra"]) {
    assert.throws(
      () => backend.validateAgentPolicy(agent({ reasoning: { effort } })),
      /reasoning\.effort must be one of the accepted intersection values \(low, high, max;/,
      effort,
    );
  }
  // 空值（null/undefined）视同未配置——不拒。
  assert.doesNotThrow(() => backend.validateAgentPolicy(agent({ reasoning: { effort: null } })));
  // model 块（0046 改写：旧语义"配了即拒"已随 model 接线退役）：ACP 的 model
  // value 是 provider/model 二元组（evidence/phase5-config-option-set.json
  // steps.setModel，provider 段实测 "deepseek-official"）——双字段
  // { id, providerID } 通过；裸 id / 缺 providerID 固定文案拒（无映射，不猜
  // provider）；其他子字段（variant/contextWindow）wire 上不可表达即拒；
  // 空值视同未配置。值域校验不在这一层（对每会话 session/new 广告快照做，
  // 见 deepSeekAcpModelWiring.test.js）。
  assert.doesNotThrow(() => backend.validateAgentPolicy(agent({
    model: { id: "deepseek-v4-flash", providerID: "deepseek-official" },
  })));
  assert.throws(
    () => backend.validateAgentPolicy(agent({ model: { id: "deepseek-v4-flash" } })),
    /requires both model\.id and model\.providerID as non-empty strings/,
  );
  assert.throws(
    () => backend.validateAgentPolicy(agent({ model: { providerID: "deepseek-official" } })),
    /requires both model\.id and model\.providerID as non-empty strings/,
  );
  assert.throws(
    () => backend.validateAgentPolicy(agent({ model: { id: "deepseek-v4-flash", contextWindow: 1000000 } })),
    /requires both model\.id and model\.providerID as non-empty strings/,
  );
  assert.throws(
    () => backend.validateAgentPolicy(agent({
      model: { id: "deepseek-v4-flash", providerID: "deepseek-official", variant: "x" },
    })),
    /model policy only accepts \{ id, providerID \}/,
  );
  assert.doesNotThrow(() => backend.validateAgentPolicy(agent({ model: null })));
  assert.doesNotThrow(() => backend.validateAgentPolicy(agent()));
});

// ===== reasoning.effort 下发（Phase 5 实证通道 session/set_config_option）=====

test("ACP effort 接线：session/new 后经 session/set_config_option 下发，响应确认 + system 转录事实", async () => {
  const { events, peer } = await runAcpScenario({
    agentOverrides: { reasoning: { effort: "low" } },
    drive: ({ peer: p, promptRequest }) => {
      p.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  // 外发请求形状（Phase 5 实测的 wire 方法与参数）——在 prompt 之前发出。
  const setRequest = peer.clientRequests.find((m) => m.method === "session/set_config_option");
  assert.ok(setRequest, "必须发出 session/set_config_option");
  assert.deepEqual(setRequest.params, {
    sessionId: peer.sessionId,
    configId: "reasoning_effort",
    value: "low",
  });
  const setIndex = peer.clientRequests.indexOf(setRequest);
  const promptIndex = peer.clientRequests.findIndex((m) => m.method === "session/prompt");
  assert.ok(setIndex >= 0 && promptIndex >= 0 && setIndex < promptIndex, "set 必须先于 prompt（选择按 admitted prompt 钉定）");
  // 会话内转录事实：既有事件类型（system message，同权限应答审计先例；非 usable effect）。
  const audit = events.find((e) => e.kind === "message" && e.role === "system");
  assert.ok(audit, "effort 设置必须有 system 转录事实");
  assert.match(audit.parts[0].text, /deepseek-acp reasoning effort set: requested=low, confirmed=low/);
  assert.match(audit.parts[0].text, /session\/set_config_option/);
  assert.equal(events.at(-1).reason, "completed");
});

test("ACP effort 接线：未配置 / null effort → 不发 set_config_option（缺省行为不变）", async () => {
  for (const effortConfig of [undefined, { effort: null }]) {
    const { peer } = await runAcpScenario({
      agentOverrides: effortConfig === undefined ? {} : { reasoning: effortConfig },
      drive: ({ peer: p, promptRequest }) => {
        p.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    assert.ok(
      !peer.clientRequests.some((m) => m.method === "session/set_config_option"),
      JSON.stringify(effortConfig) + "：不得发出 set_config_option",
    );
  }
});

test("ACP effort 接线 fail-closed：响应未确认请求值 / 缺选项 / JSON-RPC 错误 → 拒绝派发且不发 prompt", async () => {
  const cases = [
    {
      name: "currentValue 与请求不符（伪确认）",
      mode: { confirmValue: "high" }, // 请求 low，运行时报 high
      pattern: /did not confirm the requested reasoning\.effort \(expected currentValue low, got "high"\)/,
    },
    {
      name: "响应 configOptions 不含 reasoning_effort 选项",
      mode: { omitOption: true },
      pattern: /did not confirm the requested reasoning\.effort \(expected currentValue low, got no reasoning_effort option\)/,
    },
    {
      name: "JSON-RPC 错误（如旧 runtime 无此方法 -32601）",
      mode: { error: { code: -32601, message: "method not found" } },
      pattern: /JSON-RPC error -32601/,
    },
    {
      name: "message 只有 Internal error 时带上 data.details",
      mode: { error: { code: -32603, message: "Internal error", data: { details: "session artifact uses .jsonl" } } },
      pattern: /-32603: Internal error \(session artifact uses \.jsonl\)/,
    },
    {
      name: "data.details 里的密钥先脱敏再截断：跨截断点也不漏前半截",
      mode: { error: { code: -32603, message: "Internal error", data: { details: `${"x".repeat(430)} ${"sk-"}${"a1B2".repeat(12)} ${"y".repeat(400)}` } } },
      pattern: (error) => {
        assert.match(error.message, /Internal error \(x{430}/);
        assert.doesNotMatch(error.message, /a1B2/);
        assert.ok(error.message.length <= 500);
        return true;
      },
    },
  ];
  for (const c of cases) {
    const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
    try {
      const containmentPath = join(dir, "wao-contain.patch.yml");
      writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
      const child = makeFakeChild();
      const backend = new DeepSeekAcpBackend({
        containmentPatchPath: containmentPath,
        spawnFn: () => child,
      });
      const peer = fakeAcpPeer(child, { setConfigOptionMode: c.mode });
      await assert.rejects(
        backend.spawn(agent({ reasoning: { effort: "low" } }), { prompt: "x" }),
        c.pattern,
        c.name,
      );
      // fail-closed 时序：绝不发出 session/prompt（不消耗模型轮次）
      assert.ok(
        !peer.clientRequests.some((m) => m.method === "session/prompt"),
        c.name + "：不得发出 session/prompt",
      );
      assert.ok(
        peer.clientRequests.some((m) => m.method === "session/set_config_option"),
        c.name + "：set 请求确实发出过（失败发生在确认阶段）",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("ACP containment: 声明集与仓库内参考覆盖层逐 id 一致（防单边漂移）", () => {
  const parsed = parseContainmentOverlay(REFERENCE_CONTAINMENT);
  assert.ok(parsed, "参考覆盖层必须可被受控解析器解析");
  assert.deepEqual(
    [...parsed.keys()].sort(),
    [...EXPECTED_CONTAINMENT_OVERLAY.keys()].sort(),
  );
  for (const [id, disabled] of parsed) assert.equal(disabled, true, id);
});

test("ACP containment: 缺失或与声明不匹配 → 拒绝派发（fail-closed）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
  try {
    const missing = join(dir, "missing.yml");
    const backend = new DeepSeekAcpBackend({ containmentPatchPath: missing });
    await assert.rejects(
      backend.spawn(agent(), { prompt: "x" }),
      /containment overlay is not readable/,
    );
    const mismatchPath = join(dir, "mismatch.yml");
    writeFileSync(mismatchPath, REFERENCE_CONTAINMENT.replace("- id: tool-web\n  disabled: true\n", ""), "utf8");
    const mismatchBackend = new DeepSeekAcpBackend({ containmentPatchPath: mismatchPath });
    await assert.rejects(
      mismatchBackend.spawn(agent(), { prompt: "x" }),
      /does not match the declared overlay/,
    );
    const garbagePath = join(dir, "garbage.yml");
    writeFileSync(garbagePath, "not: [a, valid, overlay]\n", "utf8");
    const garbageBackend = new DeepSeekAcpBackend({ containmentPatchPath: garbagePath });
    await assert.rejects(
      garbageBackend.spawn(agent(), { prompt: "x" }),
      /does not match the declared overlay/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP registry/env 集成：闭集成员、credentialEnv 必填、凭据继承、工厂构造", () => {
  const normalized = normalizeAgent("coder_low_dsh", agent());
  assert.equal(normalized.backend, "deepseek-acp");
  assert.deepEqual(requiredCredentialNames(normalized), ["DEEPSEEK_API_KEY"]);
  assert.ok(inheritedEnvNames(normalized).includes("DEEPSEEK_API_KEY"));
  const built = backendFor(normalized);
  assert.ok(built instanceof DeepSeekAcpBackend);
  // §3.6 关联面已落地（2026-09-21，真实恢复证据 phase6-*.json）→ 声明翻回 true。
  // 声明闭集全量（ADR-0032 §2，2026-09-21）：reportsCommandExitCode=false
  //（evidence/phase7-exit-code-wire.json——tool_call_update 不填 rawOutput）。
  assert.deepEqual(backendCapabilitySnapshot(normalized), {
    supportsRoleContract: true,
    supportsSessionReuse: true,
    supportsInFlightCorrection: false,
    replayByRespawn: false,
    reportsTokenUsage: true,
    reportsCommandExitCode: false,
    enforcesWriteSandbox: false,
  });
  assert.equal(built.supportsInFlightCorrection, false, "在途纠偏如实声明不支持");
  assert.equal(built.supportsRoleContract, true);
  assert.equal(built.reportsCommandExitCode, false, "命令退出码证据如实声明不可产出（E 核查 phase7）");

  assert.throws(
    () => normalizeAgent("bad", agent({ credentialEnv: undefined })),
    /credentialEnv/,
  );
  // registry 层六值 effort 闭集：off 在 registry 不可表达（既有边界）。
  assert.throws(
    () => normalizeAgent("bad", agent({ reasoning: { effort: "off" } })),
    /reasoning\.effort/,
  );
  // registry 可表达且落在 wire 实证交集内的档位（high）通过 backend 门；
  // registry 可表达但 ACP 不广告的档位（medium）被 backend 门拒绝。
  assert.doesNotThrow(() => built.validateAgentPolicy(agent({ reasoning: { effort: "high" } })));
  assert.throws(
    () => built.validateAgentPolicy(agent({ reasoning: { effort: "medium" } })),
    /must be one of the accepted intersection values/,
  );
});

// ===== §3.4 投影表 =====

test("ACP 投影表：message/thinking/write_intent/file_written/tool_result/command 各行", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello " } });
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } });
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering" } });
      peer.notify({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "task echo" } });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_w1", title: "write", kind: "other", status: "in_progress", rawInput: { file_path: "proof.txt", content: "WAO_DSH_ACP_OK" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_w1", status: "in_progress" });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_w1", status: "completed", content: [{ type: "text", text: "written" }] });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_r1", title: "read", kind: "other", rawInput: { file_path: "proof.txt" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_r1", status: "completed" });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_w2", title: "write", kind: "other", rawInput: { file_path: "bad.txt" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_w2", status: "failed", content: [{ type: "text", text: "denied" }] });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s1", title: "pwsh", kind: "other", rawInput: { command: "Get-Content -LiteralPath ./proof.txt -Raw", description: "read proof" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "completed", content: [{ type: "text", text: "WAO_DSH_ACP_OK\nexit code: 0" }] });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s2", title: "pwsh", kind: "other", rawInput: { command: "Write-Output hi" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s2", status: "completed", content: [{ type: "text", text: "hi" }] });
      peer.notify({ sessionUpdate: "usage_update", used: 4210, size: 1000000 });
      peer.notify({ sessionUpdate: "usage_update", used: 4608, size: 1000000 });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });

  assert.ok(events.some((e) => e.kind === "runtime_activity" && e.status === "initialized"));
  const messages = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(messages.length, 1);
  assert.deepEqual(messages[0].parts, [{ type: "text", text: "hello world" }], "两个 agent_message_chunk 合并成一段（§2.2：流式分片在适配器里合并成整段再发）");
  const thinking = events.filter((e) => e.kind === "thinking");
  assert.equal(thinking.length, 1, "第 311 批：连续 thought chunk 成段，落一条 thinking");
  assert.equal(thinking[0].text, "pondering", "thinking 正文落进事件");
  // user_message_chunk 回显不投影
  assert.ok(!events.some((e) => JSON.stringify(e).includes("task echo")));
  // write：tool_use + write_intent（tracked）；关联成功 → tool_result + file_written
  assert.ok(events.some((e) => e.kind === "tool_use" && e.tool === "write" && e.input?.file_path === "proof.txt"));
  assert.ok(events.some((e) => e.kind === "write_intent" && e.path === "proof.txt" && e.toolCallId === "call_w1" && e.correlationStatus === "tracked"));
  assert.ok(events.some((e) => e.kind === "tool_result" && e.tool === "call_w1" && e.isError === false));
  assert.ok(events.some((e) => e.kind === "file_written" && e.path === "proof.txt" && e.toolCallId === "call_w1"));
  // failed write：tool_result isError、以 toolCallId 为键（控制面据此关闭这次调用的
  // 写意图），绝不发 file_written
  assert.ok(events.some((e) => e.kind === "tool_result" && e.tool === "call_w2" && e.isError === true));
  assert.ok(!events.some((e) => e.kind === "file_written" && e.path === "bad.txt"));
  // shell：command 事件带 toolCallId；退出码一律不带（TD-272：工具结果文本不是退出码
  // 证据——结果里写着 "exit code: 0" 也不带）
  assert.ok(events.some((e) => e.kind === "command" && e.command === "Get-Content -LiteralPath ./proof.txt -Raw" && e.toolCallId === "call_s1" && e.exitCode === undefined));
  const noCode = events.find((e) => e.kind === "command" && e.command === "Write-Output hi");
  assert.ok(noCode, "shell 命令证据必须在场");
  assert.equal(noCode.exitCode, undefined, "命令事件一律不带退出码");
  // usage_update 是上下文占用；没有会话文件就没有 metrics 事实。
  assert.equal(events.filter((e) => e.kind === "metrics").length, 0);
  assert.deepEqual(events.at(-1), { kind: "done", reason: "completed" });
});

test("ACP 用量：prompt 之后写进 dsh 会话文件的用量成为本轮 metrics，先于 done", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { events } = await runAcpScenario({
    agentOverrides: { env: { DSH_HOME: home } },
    drive: ({ peer, promptRequest }) => {
      const dir = join(home, "sessions", "--D-repo--", peer.sessionId);
      mkdirSync(dir, { recursive: true });
      const records = [
        { type: "assistant/message", data: { usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 90 } } },
        { type: "turn/end", data: {} },
      ];
      writeFileSync(join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(records.map((r) => JSON.stringify(r)).join("\n")));
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.deepEqual(events.at(-2), {
    kind: "metrics",
    tokens: { input: 7, output: 3, cacheRead: 90, cacheWrite: 0 },
    firstRequest: { input: 7, cacheRead: 90 },
  });
  assert.equal(events.at(-1).kind, "done");
});

test("ACP 用量（第 325 批复核）：缺失或显式 0 的 cacheReadTokens 均按 0 计（与改动前一致）", async (t) => {
  for (const rawUsage of [{ inputTokens: 7, outputTokens: 3 }, { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0 }]) {
    const home = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { events } = await runAcpScenario({
      agentOverrides: { env: { DSH_HOME: home } },
      drive: ({ peer, promptRequest }) => {
        const dir = join(home, "sessions", "--D-repo--", peer.sessionId);
        mkdirSync(dir, { recursive: true });
        const records = [
          { type: "assistant/message", data: { usage: rawUsage } },
          { type: "turn/end", data: {} },
        ];
        writeFileSync(join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(records.map((r) => JSON.stringify(r)).join("\n")));
        peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    const metrics = events.find((e) => e.kind === "metrics");
    assert.ok(metrics);
    assert.deepEqual(metrics.tokens, { input: 7, output: 3, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(metrics.firstRequest, { input: 7, cacheRead: 0 });
  }
});

test("第 312 批 ACP 逐请求 decode：会话文件 step/start + stream + assistant/message 时间 → model_request 先于 metrics/done", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { events } = await runAcpScenario({
    agentOverrides: { env: { DSH_HOME: home } },
    drive: ({ peer, promptRequest }) => {
      const dir = join(home, "sessions", "--D-repo--", peer.sessionId);
      mkdirSync(dir, { recursive: true });
      const records = [
        { type: "step/start", time: 1000, data: { turn: 1, step: 1 } },
        {
          type: "assistant/message",
          time: 3000,
          data: {
            usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 90 },
            stream: [{ type: "block-start", time: 1200 }, { type: "text-chunks", time0: 1250 }],
          },
        },
        { type: "turn/end", data: {} },
      ];
      writeFileSync(join(dir, "session.v4.jsonl.zstd"), zlib.zstdCompressSync(records.map((r) => JSON.stringify(r)).join("\n")));
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const request = events.find((e) => e.kind === "model_request");
  assert.deepEqual(request, {
    kind: "model_request",
    basis: "decode",
    outputTokens: 3,
    generationMs: 1800,
    firstTokenMs: 200,
    endedAtMs: 3000,
  });
  assert.equal(events.at(-2).kind, "metrics");
  assert.equal(events.at(-1).kind, "done");
  assert.ok(events.indexOf(request) < events.findIndex((e) => e.kind === "metrics"), "model_request 在 metrics 之前");
});

test("第 312 批修订 ACP 回合中增量读：回合结束响应之前收到 model_request，终局不重发、完整才发 metrics", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let sessionDir = null;
  const appendFrame = (records, trailingNewline = false) => {
    const path = join(sessionDir, "session.v4.jsonl.zstd");
    const body = records.map((r) => JSON.stringify(r)).join(trailingNewline ? "\n" : "") + (trailingNewline ? "\n" : "");
    appendFileSync(path, zlib.zstdCompressSync(Buffer.from(body)));
  };
  const { events } = await runAcpScenario({
    agentOverrides: { env: { DSH_HOME: home } },
    backendOptions: { requestPollIntervalMs: 25 },
    preCollect: true,
    drive: async ({ peer, promptRequest, waitForEvent, events: seen }) => {
      sessionDir = join(home, "sessions", "--D-repo--", peer.sessionId);
      mkdirSync(sessionDir, { recursive: true });
      // 相邻帧都不带行尾换行（夹具形状）；两帧写完就应识别出 decode 请求
      appendFrame([{ type: "step/start", time: 1000, data: { turn: 1, step: 1 } }]);
      appendFrame([{
        type: "assistant/message",
        time: 3000,
        data: {
          usage: { inputTokens: 7, outputTokens: 3, cacheReadTokens: 90 },
          stream: [{ type: "block-start", time: 1200 }, { type: "text-chunks", time0: 1250 }],
        },
      }]);
      assert.equal(await waitForEvent((e) => e.kind === "model_request", 800), true,
        "回合结束响应之前（甚至在 turn/end 落盘之前）就收到 model_request");
      assert.equal(seen.some((e) => e.kind === "metrics"), false, "未确认 turn/end 不发 metrics");
      // turn/end 尾帧先写一半：此时仍不能确认完整；补齐后才发 metrics
      const endFrame = zlib.zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "turn/end", data: {} })}\n`));
      appendFileSync(join(sessionDir, "session.v4.jsonl.zstd"), endFrame.subarray(0, Math.floor(endFrame.length / 2)));
      await delay(80);
      assert.equal(seen.some((e) => e.kind === "metrics"), false, "半截 turn/end 不算完整用量");
      appendFileSync(join(sessionDir, "session.v4.jsonl.zstd"), endFrame.subarray(Math.floor(endFrame.length / 2)));
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(events.filter((e) => e.kind === "model_request").length, 1, "增量轮询与回合结束不重复发");
  assert.deepEqual(events.find((e) => e.kind === "model_request"), {
    kind: "model_request", basis: "decode", outputTokens: 3, generationMs: 1800, firstTokenMs: 200, endedAtMs: 3000,
  });
  assert.equal(events.filter((e) => e.kind === "metrics").length, 1, "确认完整后 metrics 只发一条");
  assert.equal(events.at(-2).kind, "metrics");
  assert.equal(events.at(-1).kind, "done");
});

test("第 312 批修订 ACP 残缺读数：坏 JSON/超限帧不交预算闸门；model_request 只发读全的", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let sessionDir = null;
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text));
  const okPair = (turnStep, output) => [
    JSON.stringify({ type: "step/start", time: 1000, data: { turn: 1, step: turnStep } }),
    JSON.stringify({
      type: "assistant/message", time: 3000,
      data: { usage: { inputTokens: 7, outputTokens: output }, stream: [{ type: "block-start", time: 1200 }] },
    }),
  ].join("\n") + "\n";
  const { events } = await runAcpScenario({
    agentOverrides: { env: { DSH_HOME: home } },
    backendOptions: { requestPollIntervalMs: 10 },
    drive: async ({ peer, promptRequest }) => {
      sessionDir = join(home, "sessions", "--D-repo--", peer.sessionId);
      mkdirSync(sessionDir, { recursive: true });
      const path = join(sessionDir, "session.v4.jsonl.zstd");
      // 帧1：完整请求对（output 90）；帧2：整帧解压输出超 1 MiB（含假请求 pair + 大文本），
      // 不能裁剪后把前面/后面拼成部分总量；帧3：turn/end。
      const huge = [
        ...okPair(2, 900).trim().split("\n"),
        JSON.stringify({ type: "assistant/message", time: 5000, data: { text: "x".repeat(2 * 1024 * 1024), usage: { outputTokens: 900 } } }),
      ].join("\n") + "\n";
      writeFileSync(path, Buffer.concat([
        frame(okPair(1, 90)),
        frame(huge),
        frame(`${JSON.stringify({ type: "turn/end", data: {} })}\n`),
      ]));
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const requests = events.filter((e) => e.kind === "model_request");
  assert.equal(requests.length, 1, "超限帧里的请求没读全，不发；完整帧的请求照发");
  assert.equal(requests[0].outputTokens, 90);
  assert.equal(events.some((e) => e.kind === "metrics"), false, "残缺读数不发部分总量（宁可没有）");
  assert.equal(events.at(-1).kind, "done");

  const home2 = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
  t.after(() => rmSync(home2, { recursive: true, force: true }));
  let sessionDir2 = null;
  const { events: badEvents } = await runAcpScenario({
    agentOverrides: { env: { DSH_HOME: home2 } },
    backendOptions: { requestPollIntervalMs: 10 },
    drive: async ({ peer, promptRequest }) => {
      sessionDir2 = join(home2, "sessions", "--D-repo--", peer.sessionId);
      mkdirSync(sessionDir2, { recursive: true });
      const path = join(sessionDir2, "session.v4.jsonl.zstd");
      writeFileSync(path, Buffer.concat([
        frame(okPair(1, 90)),
        frame(`${'{"broken":}'}\n${JSON.stringify({ type: "turn/end", data: {} })}\n`),
      ]));
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(badEvents.filter((e) => e.kind === "model_request").length, 1);
  assert.equal(badEvents.some((e) => e.kind === "metrics"), false, "坏 JSON 残缺同样不发 metrics");
  assert.equal(badEvents.at(-1).kind, "done");
});

test("第 312 批修订 ACP 读盘一次 EIO：偏移/记录一起回滚，终局重试仍报 93 不少算", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wao-acp-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let sessionDir = null;
  const frame = (text) => zlib.zstdCompressSync(Buffer.from(text));
  let readCalls = 0;
  let injected = false;
  const dshOpenFn = async (path, flags) => {
    const handle = await open(path, flags);
    return {
      stat: (...args) => handle.stat(...args),
      close: (...args) => handle.close(...args),
      async read(...args) {
        readCalls += 1;
        if (!injected && readCalls === 2) {
          injected = true;
          const error = new Error("injected EIO");
          error.code = "EIO";
          throw error;
        }
        return handle.read(...args);
      },
    };
  };
  const records = (step, output, start, end, first) => [
    JSON.stringify({ type: `step/start`, time: first, data: { turn: 1, step } }),
    JSON.stringify({
      type: "assistant/message", time: end,
      data: { usage: { inputTokens: 1, outputTokens: output }, stream: [{ type: "block-start", time: start }] },
    }),
  ];
  const { events } = await runAcpScenario({
    agentOverrides: { env: { DSH_HOME: home } },
    backendOptions: { requestPollIntervalMs: 10, dshOpenFn },
    drive: async ({ peer, promptRequest }) => {
      sessionDir = join(home, "sessions", "--D-repo--", peer.sessionId);
      mkdirSync(sessionDir, { recursive: true });
      const path = join(sessionDir, "session.v4.jsonl.zstd");
      // frame1: 90 token；frame2: 3 token + turn/end + 不可压缩大文本（让文件 > 64KiB，
      // 第一拍读第一块后解出 90，读第二块时触发注入 EIO）。
      const f1 = frame(`${records(1, 90, 1200, 3000, 1000).join("\n")}\n`);
      const pad = randomBytes(80_000).toString("base64");
      const f2 = frame([
        ...records(2, 3, 4200, 5000, 3500),
        JSON.stringify({ type: "turn/end", data: {} }),
        JSON.stringify({ type: "pad", data: { text: pad } }),
      ].join("\n") + "\n");
      writeFileSync(path, Buffer.concat([f1, f2]));
      assert.ok(existsSync(path));
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(injected, true, "注入的第一次 EIO 确实发生在读第二块时");
  const metrics = events.find((e) => e.kind === "metrics");
  assert.ok(metrics, "重试后确认完整仍发 metrics");
  assert.equal(metrics.tokens.output, 93, "90 + 3 都在，不能只报 3");
  assert.equal(events.filter((e) => e.kind === "model_request").length, 2, "两个完整请求对都交付");
  assert.equal(events.at(-1).kind, "done");
});

// ===== §2.2 分段（第 130 批）：agent_message_chunk 合并成段 =====

test("ACP 分段①: chunk → 工具调用 → chunk → 两条 assistant message（工具调用切段），尾段在回合结束前发出", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "narration before the tool" } });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_n1", title: "pwsh", kind: "other", status: "in_progress", rawInput: { command: "echo one" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_n1", status: "completed", content: [{ type: "text", text: "one" }] });
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "VERDICT: OK" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.deepEqual(assistant.map((e) => e.parts[0].text), [
    "narration before the tool",
    "VERDICT: OK",
  ], "工具调用切段；没有后续工具的尾段在回合结束（done 之前）发出");
  const firstTool = events.findIndex((e) => ["tool_use", "command", "tool_result"].includes(e.kind));
  assert.ok(events.indexOf(assistant[0]) < firstTool, "第一段发言先于该工具的证据事件");
  assert.equal(events.at(-1).reason, "completed");
});

test("ACP 分段②: agent_thought_chunk 与 usage_update 不切断一段发言——chunk、思考、usage、chunk 合成一条", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "part one " } });
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "pondering" } });
      peer.notify({ sessionUpdate: "usage_update", used: 4210, size: 1000000 });
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "part two" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant.length, 1, "思考片段与计量不是发言边界");
  assert.equal(assistant[0].parts[0].text, "part one part two");
  const thinking = events.filter((e) => e.kind === "thinking");
  assert.equal(thinking.length, 1, "thought chunk 成段落一条 thinking");
  assert.equal(thinking[0].text, "pondering");
  assert.equal(events.at(-1).reason, "completed");
});

test("ACP 分段③: 被切在两个 chunk 之间的密钥整段脱敏（按片脱敏漏掉的形状）", async () => {
  const SECRET = "dsh-acp-test-secret-0123456789";
  const { events, handle } = await runAcpScenario({
    task: { prompt: "do the task", resolvedCredentials: { DEEPSEEK_API_KEY: SECRET } },
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "the key is dsh-acp-test-" } });
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "secret-0123456789 and done" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant.length, 1);
  const text = handle.redact(assistant[0]).parts[0].text; // Run 落盘前的那一次
  assert.ok(!text.includes(SECRET), "整段脱敏：密钥完整值绝不出现（两片单独都不含完整值，按片脱敏会漏）");
  assert.equal(text, "the key is [REDACTED:DEEPSEEK_API_KEY] and done");
});

test("ACP：写意图给控制面的是原始路径（隔离判定用原文），脱敏留给落盘前那一次", async () => {
  const SECRET = "dsh-acp-test-secret-0123456789";
  const path = `src/${SECRET}.js`;
  const { events, handle } = await runAcpScenario({
    task: { prompt: "do the task", resolvedCredentials: { DEEPSEEK_API_KEY: SECRET } },
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_raw", title: "write", rawInput: { file_path: path } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const intent = events.find((e) => e.kind === "write_intent");
  assert.equal(intent.path, path);
  assert.equal(handle.redact(intent).path, "src/[REDACTED:DEEPSEEK_API_KEY].js");
});

test("ACP 分段④: 纯空白段丢弃——最终读取的最后一条非空白（第 130 批会审必改②复现）", async () => {
  {
    // 复现：chunk("Q1: OK") → 工具调用切段 → chunk(" \t ") → end_turn。纯空白尾段
    // 绝不能成为"最后一条 assistant message"（会审最终文本/compact 都会读到空白）。
    const { events } = await runAcpScenario({
      drive: ({ peer, promptRequest }) => {
        peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Q1: OK" } });
        peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_ws", title: "pwsh", kind: "other", status: "in_progress", rawInput: { command: "echo x" } });
        peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_ws", status: "completed", content: [{ type: "text", text: "x" }] });
        peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " \t " } });
        peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
    assert.deepEqual(assistant.map((e) => e.parts[0].text), ["Q1: OK"], "纯空白尾段丢弃——最后一条非空 assistant message 即回答");
    assert.equal(events.at(-1).reason, "completed");
  }
  {
    // 整轮只有纯空白发言：一段都不发，completed 带 completed_empty 标记（N1 口径与
    // kimi/zcode 一致：传输成功不是可用答案）。
    const { events } = await runAcpScenario({
      drive: ({ peer, promptRequest }) => {
        peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "   " } });
        peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    assert.equal(events.filter((e) => e.kind === "message" && e.role === "assistant").length, 0, "纯空白段一条都不发");
    assert.deepEqual(events.at(-1), { kind: "done", reason: "completed", marker: "completed_empty" });
  }
});

test("ACP 0072: shell 命令在调用到达时先落 tool_use（在途可见），command 证据仍在终态落、条数不变", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s1", title: "bash", kind: "execute", status: "pending", rawInput: { command: "npm test", description: "run the suite" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "in_progress" });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "completed", content: [{ type: "text", text: "# pass 3" }] });
      // 从未到终态的命令：只有在途那一条，没有 command、没有 tool_result。
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s2", title: "bash", kind: "execute", rawInput: { command: "sleep 600" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s2", status: "in_progress" });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const kinds = events
    .filter((e) => ["tool_use", "command", "tool_result"].includes(e.kind))
    .map((e) => (e.kind === "command" ? `command:${e.command}` : `${e.kind}:${e.tool}`));
  assert.deepEqual(kinds, [
    "tool_use:bash", // call_s1 到达
    "command:npm test", "tool_result:call_s1", // call_s1 终态
    "tool_use:bash", // call_s2 到达，之后再没有终态
  ]);
  const announced = events.filter((e) => e.kind === "tool_use" && e.tool === "bash");
  assert.equal(announced[0].input.command, "npm test", "在途那一条带着命令原文");
  assert.equal(announced[1].input.command, "sleep 600");
  const commands = events.filter((e) => e.kind === "command");
  assert.equal(commands.length, 1, "command 条数不变：到了终态的才有");
  assert.equal(commands[0].toolCallId, "call_s1");
  assert.equal(commands[0].exitCode, undefined, "命令事件一律不带退出码（TD-272）");
});

test("ACP 0072: 消费方还在处理上一条事件时到达的调用不滞留——在途的命令当即可见，不必等它结束", async () => {
  // 真机形态（2026-10-13，deepseek-flash 跑 sleep 40）：tool_call 帧在命令开始时就到
  // 了，但紧跟在一条思考分片之后——消费方还挂在上一条事件上，队列没有等待者可唤醒，
  // 这条调用就滞留到下一次推送（命令结束）才和结果一起放出来。
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
  const containmentPath = join(dir, "wao-contain.patch.yml");
  writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
  const child = makeFakeChild();
  const backend = new DeepSeekAcpBackend({ containmentPatchPath: containmentPath, spawnFn: () => child });
  const peer = fakeAcpPeer(child);
  try {
    const handle = await backend.spawn(agent(), { prompt: "do the task" });
    const iterator = handle.events(new AbortController().signal)[Symbol.asyncIterator]();
    const nextEvent = async () => {
      const step = await Promise.race([iterator.next(), delay(1000).then(() => null)]);
      assert.ok(step !== null, "事件滞留：没有新的推送就取不到已经在队列里的事件");
      assert.equal(step.done, false);
      return step.value;
    };
    peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    let event;
    // 第 311 批：思考分段缓冲——第一条 thought chunk 立即落一条无载荷 streaming 体征；
    // 生成器此刻挂在"streaming"这条事件的 yield 上（消费方还没来要下一条）。
    do { event = await nextEvent(); } while (!(event.kind === "runtime_activity" && event.status === "streaming"));
    peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s1", title: "pwsh", kind: "other", status: "in_progress", rawInput: { command: "sleep 600" } });
    await delay(50); // 让这一帧在消费方"忙"的时候进队列
    // 工具调用是思考段落的边界：先 flush thinking，再出 tool_use——都不需要新的推送。
    const thinkingEvent = await nextEvent();
    assert.equal(thinkingEvent.kind, "thinking");
    assert.equal(thinkingEvent.text, "thinking");
    const inFlight = await nextEvent(); // 此后没有任何新的推送
    assert.equal(inFlight.kind, "tool_use");
    assert.equal(inFlight.tool, "pwsh");
    assert.equal(inFlight.input.command, "sleep 600");
  } finally {
    peer.closeTransport();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== 第 311 批：思考正文分段缓冲（有界、脱敏）=====

test("第 311 批: ACP 连续 N 个思考片段 → 一条带正文的 thinking；段内保留有界无载荷活性采样", async () => {
  const chunks = Array.from({ length: 40 }, (_, i) => `chunk-${i};`);
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      for (const text of chunks) {
        peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
      }
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const thinking = events.filter((e) => e.kind === "thinking");
  assert.equal(thinking.length, 1, "连续思考片段合成一段，只落一条 thinking");
  assert.equal(thinking[0].text, chunks.join(""));
  assert.equal(thinking[0].truncated, undefined);
  const streaming = events.filter((e) => e.kind === "runtime_activity" && e.status === "streaming");
  assert.equal(streaming.length, 2, "第一条与每 32 条各一条 payload-free streaming（40 条 → 1 与 32）");
});

test("第 311 批: ACP 工具调用打断思考 → 两段 thinking；助手正文开始也收口思考段", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "first thought" } });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_r1", title: "read", rawInput: { file_path: "a.txt" } });
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "second thought" } });
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const thinking = events.filter((e) => e.kind === "thinking");
  assert.deepEqual(thinking.map((e) => e.text), ["first thought", "second thought"]);
  const kinds = events.filter((e) => ["thinking", "tool_use", "message"].includes(e.kind)).map((e) => e.kind);
  assert.deepEqual(kinds, ["thinking", "tool_use", "thinking", "message"],
    "工具调用与助手正文开始各切一段思考");
});

test("第 311 批: ACP thinking 超长有界（头 1000 + 尾 3000）；sk- 形状跨截断点先脱敏；精确值先于截断", async () => {
  const token = `sk-${"a".repeat(24)}`;
  const longRaw = `${"h".repeat(989)} ${token} ${"t".repeat(5000)}`;
  {
    const { events } = await runAcpScenario({
      drive: ({ peer, promptRequest }) => {
        // 跨片切在 token 中间：整段缓冲后脱敏才能命中。
        peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: longRaw.slice(0, 1000) } });
        peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: longRaw.slice(1000) } });
        peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    const ev = events.find((e) => e.kind === "thinking");
    assert.equal(ev.truncated, true);
    assert.ok(ev.text.startsWith(`${"h".repeat(989)} `));
    assert.ok(ev.text.endsWith("t".repeat(3000)));
    assert.ok(ev.text.includes("…[truncated]…"));
    assert.ok(!ev.text.includes(token));
    assert.ok(!ev.text.includes("sk-aaa"), "no chopped secret prefix");
    assert.ok(ev.text.includes("[REDACTED]"), "redaction marker survives truncation");
  }
  const SECRET = `dsh-acp-think-secret-${"z".repeat(60)}`;
  const secretRaw = `${"p".repeat(995)}${SECRET}${"q".repeat(5000)}`;
  const { events, handle } = await runAcpScenario({
    task: { prompt: "do the task", resolvedCredentials: { DEEPSEEK_API_KEY: SECRET } },
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: secretRaw } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const ev = events.find((e) => e.kind === "thinking");
  assert.equal(ev.truncated, true);
  assert.ok(!JSON.stringify(events).includes(SECRET), "exact credential never crosses the event boundary");
  assert.ok(!ev.text.includes("dsh-acp-think-secret-"), "exact redaction happened before truncation");
  assert.equal(handle.redact(ev).text.includes(SECRET), false);
});

test("第 311 批修订: ACP thoughtSegment 有 256 KiB 上限，超限停止累积并标 truncated", async () => {
  const huge = `h${"x".repeat(300 * 1024)}`;
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: huge } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const thinking = events.filter((e) => e.kind === "thinking");
  assert.equal(thinking.length, 1);
  assert.equal(thinking[0].truncated, true);
  assert.ok(thinking[0].text.length < 5000, "落盘前仍被截到头 1000 + 尾 3000 量级");
  assert.ok(thinking[0].text.startsWith("h"));
});

test("第 311 批修订: 思考缓冲超 256 KiB 用开头+滚动尾窗——密钥跨 262144 字符处仍被精确脱敏", async () => {
  const SECRET = `dsh-boundary-secret-${"z".repeat(60)}`;
  const raw = `${"a".repeat(262144 - 5)}${SECRET}${"b".repeat(500)}`;
  const { events } = await runAcpScenario({
    task: { prompt: "do the task", resolvedCredentials: { DEEPSEEK_API_KEY: SECRET } },
    drive: ({ peer, promptRequest }) => {
      // 跨片切在边界附近：滚动尾窗在收口时合并尾段，仍能整段命中密钥。
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: raw.slice(0, 262144) } });
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: raw.slice(262144) } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const thinking = events.filter((e) => e.kind === "thinking");
  assert.equal(thinking.length, 1);
  assert.equal(thinking[0].truncated, true);
  assert.ok(thinking[0].text.startsWith("a".repeat(1000)));
  assert.ok(thinking[0].text.endsWith("b".repeat(500)));
  assert.ok(!JSON.stringify(events).includes(SECRET), "secret never in events");
  assert.ok(!thinking[0].text.includes("dsh-boundary-secret-"), "no secret prefix leak at 256 KiB boundary");
});

test("第 311 批: 思考有正文但没有助手正文和产出 → completed_empty / no_effect", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning body only" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(events.find((e) => e.kind === "thinking")?.text, "reasoning body only");
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "completed");
  assert.equal(done.marker, "completed_empty", "thinking 正文仍不算可用产出");
});

test("ACP 0073: 沙箱在工作目录上建不起来（grantWrite 被拒）→ 每次启动提示一次症状、常见原因与修法；别的失败不提示", async () => {
  // 线上真实形状：嵌套块；真机上每一条沙箱内命令都以同一句失败（2026-10-13，D: 盘项目目录）。
  const denied = [{ type: "content", content: { type: "text", text: "Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\\projects\\demo)" } }];
  const { events, handle } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s1", title: "pwsh", kind: "other", status: "in_progress", rawInput: { command: "node --version" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "failed", content: denied });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s2", title: "pwsh", kind: "other", status: "in_progress", rawInput: { command: "node --version" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s2", status: "failed", content: denied });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const notes = events.filter((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => p.text.includes("setting up its sandbox")));
  assert.equal(notes.length, 1, "两条命令同样失败，只提示一次");
  const text = notes[0].parts[0].text;
  assert.ok(text.includes("does not own the workspace directory or lacks full control of it"), "给出 harness 文档里的常见原因");
  assert.ok(text.includes("env DSH_PERMISSION_MODE=danger-full-access"), "给出车道级修法（决定 0074）");
  assert.ok(text.includes('wao manual lanes "deepseek 车道的目录权限前提"'), "指到说明（含保留沙箱的做法）");
  assert.ok(!text.includes("D:\\projects"), "固定文案，不带路径");
  // 提示排在触发它的那条结果之后；命令与结果照常落。
  const kinds = events.filter((e) => ["command", "tool_result", "message"].includes(e.kind) && (e.kind !== "message" || notes.includes(e)))
    .map((e) => e.kind);
  assert.deepEqual(kinds, ["command", "tool_result", "message", "command", "tool_result"]);
  assert.ok(handle.anomalies.some((a) => a.note.includes("grantWrite denied")));

  // 别的失败（含平铺形状的普通报错）不提示。
  const other = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s1", title: "pwsh", kind: "other", rawInput: { command: "npm test" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "failed", content: [{ type: "text", text: "1 test failed" }] });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.ok(!other.events.some((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => p.text.includes("setting up its sandbox"))));
});

test("ACP 0074: 车道 env 里的 DSH_PERMISSION_MODE 只接受三个预设名、原样传给 harness 进程；沙箱失败的提示先给车道级修法", async () => {
  const backend = new DeepSeekAcpBackend();
  assert.deepEqual([...DSH_PERMISSION_MODES], ["read-only", "workspace-write", "danger-full-access"]);
  for (const mode of DSH_PERMISSION_MODES) {
    assert.doesNotThrow(() => backend.validateAgentPolicy(agent({ env: { [DSH_PERMISSION_MODE_ENV]: mode } })), mode);
  }
  assert.doesNotThrow(() => backend.validateAgentPolicy(agent()), "未声明 = harness 缺省，不拒");
  for (const bad of ["full-access", "yolo", "", "Danger-Full-Access"]) {
    assert.throws(
      () => backend.validateAgentPolicy(agent({ env: { [DSH_PERMISSION_MODE_ENV]: bad } })),
      /env\.DSH_PERMISSION_MODE must be one of: read-only, workspace-write, danger-full-access/,
      JSON.stringify(bad),
    );
  }

  // 会审（sol）：Windows 环境变量名不分大小写——别的大小写写法会被 harness 读到，却绕过取值校验。
  for (const name of ["dsh_permission_mode", "Dsh_Permission_Mode"]) {
    assert.throws(
      () => backend.validateAgentPolicy(agent({ env: { [name]: "danger-full-access" } })),
      /must be spelled exactly DSH_PERMISSION_MODE/,
      name,
    );
  }

  // 会审（kimi）：没有 model / reasoning 块的车道不过 runManager 的策略门——spawn 自己再查一次。
  await assert.rejects(
    () => new DeepSeekAcpBackend({ spawnFn: () => { throw new Error("must not spawn"); } })
      .spawn(agent({ model: undefined, reasoning: undefined, env: { [DSH_PERMISSION_MODE_ENV]: "yolo" } }), { prompt: "x" }),
    /env\.DSH_PERMISSION_MODE must be one of/,
  );

  // 声明的模式进 harness 子进程的环境，并写进转录。
  const { spawnCalls, events: declaredEvents } = await runAcpScenario({
    agentOverrides: { env: { [DSH_PERMISSION_MODE_ENV]: "danger-full-access" } },
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(spawnCalls[0].opts.env[DSH_PERMISSION_MODE_ENV], "danger-full-access");
  const modeNotes = declaredEvents.filter((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => p.text.includes("harness permission mode: danger-full-access")));
  assert.equal(modeNotes.length, 1, "声明了模式的运行在转录里说明本次启动用的模式");

  // 沙箱建不起来时的提示：先说一次设好、所有项目通用的车道级修法。
  const denied = [{ type: "content", content: { type: "text", text: "Error: SetNamedSecurityInfoW failed (Win32 5): grantWrite(D:\\projects\\demo)" } }];
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_s1", title: "pwsh", kind: "other", status: "in_progress", rawInput: { command: "node --version" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_s1", status: "failed", content: denied });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const note = events.find((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => p.text.includes("setting up its sandbox")));
  assert.ok(note, "提示在场");
  assert.ok(!events.some((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => p.text.includes("harness permission mode:"))), "没声明模式的车道不落模式说明");
  assert.ok(note.parts[0].text.includes("env DSH_PERMISSION_MODE=danger-full-access"));
  assert.ok(note.parts[0].text.includes("set once for all projects"));
});

test("ACP 投影边界：pending/in_progress 绝不算成功；重复终态取首个并留痕", async () => {
  const { events, handle } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      // 只有 in_progress，从未到终态：write_intent 在场，绝不 file_written/tool_result
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_p1", title: "write", rawInput: { file_path: "pending.txt" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_p1", status: "in_progress" });
      // 重复/乱序终态：首个 completed 胜出，后续 failed 忽略并留痕
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_d1", title: "write", rawInput: { file_path: "dup.txt" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_d1", status: "completed", content: [{ type: "text", text: "ok" }] });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_d1", status: "failed", content: [{ type: "text", text: "late failure" }] });
      // 未知关联的终态：以 toolCallId 为关联键投影 + 留痕
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_orphan", status: "completed" });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });

  assert.ok(events.some((e) => e.kind === "write_intent" && e.path === "pending.txt"));
  assert.ok(!events.some((e) => e.kind === "file_written" && e.path === "pending.txt"));
  // call_p1 从未到终态：没有它的 tool_result（唯一的 write tool_result 来自 call_d1）
  const writeResults = events.filter((e) => e.kind === "tool_result" && ["call_d1", "call_p1"].includes(e.tool));
  assert.equal(writeResults.length, 1);
  assert.equal(writeResults[0].isError, false);
  // 全部 tool_result 恰两条：call_d1（write，首个终态 completed）与 call_orphan
  const allResults = events.filter((e) => e.kind === "tool_result");
  assert.equal(allResults.length, 2, "call_d1 与 call_orphan 各一条");
  assert.ok(events.some((e) => e.kind === "file_written" && e.path === "dup.txt" && e.toolCallId === "call_d1"));
  assert.ok(events.some((e) => e.kind === "tool_result" && e.tool === "call_orphan" && e.isError === false));
  const anomalyNotes = handle.anomalies.map((a) => a.note).join("\n");
  assert.match(anomalyNotes, /duplicate terminal tool_call_update ignored \(toolCallId=call_d1, status=failed\)/);
  assert.match(anomalyNotes, /without a prior tool_call \(toolCallId=call_orphan\)/);
  // usage 为 null：无 metrics 事件（evidence phase4 里 PromptResponse.usage 实测可为 null）
  assert.equal(events.filter((e) => e.kind === "metrics").length, 0);
  assert.equal(events.at(-1).reason, "completed");
});

test("ACP 缺失/空 toolCallId：不发 write_intent、completed 绝不发 file_written（不可靠关联态）+ 留痕", async () => {
  const { events, handle } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      // 旧缺陷形态：缺失/空 id 曾降级为字面量 "unknown" 并以 TRACKED 记录——
      // 任意缺 id 的 completed 都能凭空领走 file_written（可伪造面，阻塞项 2）。
      peer.notify({ sessionUpdate: "tool_call", title: "write", kind: "other", status: "in_progress", rawInput: { file_path: "forged.txt", content: "x" } });
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "", title: "write", kind: "other", rawInput: { file_path: "empty-id.txt" } });
      peer.notify({ sessionUpdate: "tool_call_update", status: "completed", content: [{ type: "text", text: "written" }] });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "", status: "completed" });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  // 阻塞项 2 钉：缺失/空 id 的 completed 绝不产出 file_written / write_intent
  assert.ok(!events.some((e) => e.kind === "file_written"), "缺失/空 toolCallId 绝不发 file_written");
  assert.ok(!events.some((e) => e.kind === "write_intent"), "缺失/空 toolCallId 绝不发 write_intent");
  assert.ok(!events.some((e) => e.toolCallId === "unknown"), "绝不再出现字面量 unknown 关联键");
  // 证据降级而非丢失：tool_use（无关联面）仍在；终态 update 无 id 不投影 tool_result
  assert.equal(events.filter((e) => e.kind === "tool_use" && e.tool === "write").length, 2);
  assert.equal(events.filter((e) => e.kind === "tool_result").length, 0);
  const notes = handle.anomalies.map((a) => a.note).join("\n");
  assert.match(notes, /tool_call without toolCallId; write correlation unreliable/);
  assert.match(notes, /terminal tool_call_update without toolCallId ignored/);
  assert.equal(events.at(-1).reason, "completed");
});

test("ACP 重复 toolCallId 的 tool_call：拒绝覆盖待确认路径（首个关联保持，绝不让后到路径领走 file_written）+ 留痕", async () => {
  const { events, handle } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_dup", title: "write", kind: "other", rawInput: { file_path: "first.txt" } });
      // 同 id 第二个 tool_call 携带不同路径：不得静默覆盖 first.txt 的待确认路径
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_dup", title: "write", kind: "other", rawInput: { file_path: "second.txt" } });
      peer.notify({ sessionUpdate: "tool_call_update", toolCallId: "call_dup", status: "completed", content: [{ type: "text", text: "ok" }] });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.ok(events.some((e) => e.kind === "write_intent" && e.path === "first.txt" && e.toolCallId === "call_dup" && e.correlationStatus === "tracked"));
  assert.ok(!events.some((e) => e.kind === "write_intent" && e.path === "second.txt"), "重复 id 不得再立第二条 write_intent");
  // 关联成功的是首个路径——second.txt 绝不 file_written（伪造面闭合）
  assert.ok(events.some((e) => e.kind === "file_written" && e.path === "first.txt" && e.toolCallId === "call_dup"));
  assert.ok(!events.some((e) => e.kind === "file_written" && e.path === "second.txt"));
  const notes = handle.anomalies.map((a) => a.note).join("\n");
  assert.match(notes, /duplicate tool_call toolCallId refused overwrite; first correlation kept \(toolCallId=call_dup/);
  // 重复的 tool_call 仍投影 tool_use（wire 事实不丢）
  assert.equal(events.filter((e) => e.kind === "tool_use" && e.tool === "write").length, 2);
});

test("ACP 未绑定 sessionId 的 session/update 一律丢弃（绝不投影为本 run 事实）", async () => {
  const { events } = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "foreign" } }, "sess-other");
      peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_f1", title: "write", rawInput: { file_path: "foreign.txt" } }, "sess-other");
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "mine" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.ok(!events.some((e) => JSON.stringify(e).includes("foreign")));
  assert.ok(events.some((e) => e.kind === "message" && e.parts.some((p) => p.text === "mine")));
});

test("ACP 未知 sessionUpdate 类型 / 未知 tool_call_update status → fail-closed", async () => {
  for (const scenario of [
    { update: { sessionUpdate: "plan" }, pattern: /unknown session update type: plan/ },
    { update: { sessionUpdate: "current_mode_update" }, pattern: /unknown session update type/ },
    { update: { sessionUpdate: "tool_call_update", toolCallId: "call_x", status: "expired" }, pattern: /unknown status: expired/ },
  ]) {
    const { events } = await runAcpScenario({
      drive: ({ peer }) => {
        peer.notify(scenario.update);
      },
    });
    const done = events.at(-1);
    assert.equal(done.kind, "done");
    assert.equal(done.reason, "failed", JSON.stringify(scenario));
    assert.match(done.error, scenario.pattern);
  }
});

// ===== §3.4 终态映射 =====

test("ACP 终态映射：end_turn/cancelled/refusal/max_tokens/max_turn_requests/未知", async () => {
  const cases = [
    { stopReason: "cancelled", pattern: /cancelled/ },
    { stopReason: "refusal", pattern: /turn failed: refusal/ },
    { stopReason: "max_tokens", pattern: /turn failed: max_tokens/ },
    { stopReason: "max_turn_requests", pattern: /turn failed: max_turn_requests/ },
    { stopReason: "mystery_stop", pattern: /unrecognized stopReason: mystery_stop/ },
    { stopReason: null, pattern: /unrecognized stopReason: missing/ },
  ];
  for (const c of cases) {
    const { events } = await runAcpScenario({
      drive: ({ peer, promptRequest }) => {
        peer.respond(promptRequest().id, c.stopReason === null ? {} : { stopReason: c.stopReason });
      },
    });
    const done = events.at(-1);
    assert.equal(done.kind, "done", c.stopReason);
    assert.equal(done.reason, "failed", c.stopReason ?? "null");
    assert.match(done.error, c.pattern);
  }
});

test("ACP 终态映射：end_turn 无可用效应 → completed_empty 标记；有效应则无标记", async () => {
  const empty = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.deepEqual(empty.events.at(-1), { kind: "done", reason: "completed", marker: "completed_empty" });

  const withEffect = await runAcpScenario({
    drive: ({ peer, promptRequest }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "result" } });
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.deepEqual(withEffect.events.at(-1), { kind: "done", reason: "completed" });
});

// ===== §3.5 权限应答三分支 + tripwire + 断链 =====

test("ACP 权限应答三分支：allow 优先 / 仅 reject 或未知 kind → reject（否则 cancelled）/ 空选项 → cancelled", async () => {
  const branches = [
    {
      options: [
        { kind: "allow_once", optionId: "a1" },
        { kind: "reject_always", optionId: "r1" },
      ],
      expected: { outcome: { outcome: "selected", optionId: "a1" } },
    },
    {
      options: [{ kind: "reject_once", optionId: "r1" }],
      expected: { outcome: { outcome: "selected", optionId: "r1" } },
    },
    {
      // 仅未知 kind：无 allow、无 reject 可选 → cancelled（绝不授予）
      options: [{ kind: "mystery_kind", optionId: "m1" }],
      expected: { outcome: { outcome: "cancelled" } },
    },
    {
      options: [],
      expected: { outcome: { outcome: "cancelled" } },
    },
  ];
  for (const branch of branches) {
    const { events, peer } = await runAcpScenario({
      drive: async ({ peer: p, promptRequest }) => {
        p.serverRequest(9001, "session/request_permission", { sessionId: p.sessionId, options: branch.options });
        await waitUntil(() => p.serverRequestResponses.some((m) => m.id === 9001));
        p.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    const answer = peer.serverRequestResponses.find((m) => m.id === 9001);
    assert.ok(answer, "权限请求必须被应答，不得静默丢弃");
    assert.deepEqual(answer.result, branch.expected);
    // 应答进 transcript 审计：system message（非 usable effect）
    const audit = events.find((e) => e.kind === "message" && e.role === "system");
    assert.ok(audit, "权限应答必须有 system 审计消息");
    assert.match(audit.parts[0].text, /deepseek-acp permission answered/);
    assert.equal(events.at(-1).reason, "completed");
  }
});

test("ACP 权限约束（阻塞项 3）：非本次绑定 sessionId / 终态已排队 → 绝不 allow，cancelled + 留痕", async () => {
  // 分支 1：非本次绑定的 sessionId——哪怕选项全是 allow，也绝不授予。
  const foreign = await runAcpScenario({
    drive: async ({ peer: p, promptRequest }) => {
      p.serverRequest(9101, "session/request_permission", {
        sessionId: "sess-not-mine",
        options: [{ kind: "allow_once", optionId: "a1" }],
      });
      await waitUntil(() => p.serverRequestResponses.some((m) => m.id === 9101));
      p.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const foreignAnswer = foreign.peer.serverRequestResponses.find((m) => m.id === 9101);
  assert.ok(foreignAnswer, "必须应答（不静默丢弃）");
  assert.deepEqual(foreignAnswer.result, { outcome: { outcome: "cancelled" } }, "非绑定 sessionId 绝不 allow");
  const foreignAudit = foreign.events.find((e) => e.kind === "message" && e.role === "system");
  assert.ok(foreignAudit, "拒绝性应答也进 transcript 审计");
  assert.match(foreignAudit.parts[0].text, /"refused":"session_not_bound"/);
  assert.match(
    foreign.handle.anomalies.map((a) => a.note).join("\n"),
    /session\/request_permission refused \(session_not_bound\); answered cancelled, never allow/,
  );
  assert.equal(foreign.events.at(-1).reason, "completed");

  // 分支 2：终态已排队（tripwire 命中后）——正确 sessionId 也绝不 allow。
  const queued = await runAcpScenario({
    drive: async ({ peer: p }) => {
      p.notify({ sessionUpdate: "tool_call", toolCallId: "call_t9", title: "subagent", kind: "other", rawInput: { prompt: "x" } });
      // session/close 只在 queueTerminal 的 shutdown 路径发出——见到它即终态已排队。
      await waitUntil(() => p.clientRequests.some((m) => m.method === "session/close"));
      p.serverRequest(9102, "session/request_permission", {
        sessionId: p.sessionId,
        options: [{ kind: "allow_always", optionId: "a2" }],
      });
      await waitUntil(() => p.serverRequestResponses.some((m) => m.id === 9102));
    },
  });
  const queuedAnswer = queued.peer.serverRequestResponses.find((m) => m.id === 9102);
  assert.ok(queuedAnswer, "必须应答（不静默丢弃）");
  assert.deepEqual(queuedAnswer.result, { outcome: { outcome: "cancelled" } }, "terminalQueued 后绝不 allow");
  assert.match(
    queued.handle.anomalies.map((a) => a.note).join("\n"),
    /session\/request_permission refused \(terminal_queued\); answered cancelled, never allow/,
  );
  const queuedDone = queued.events.find((e) => e.kind === "done");
  assert.equal(queuedDone.reason, "failed", "tripwire 终态不受权限应答影响");
});

test("ACP 权限：未知服务端请求方法 → -32601 错误应答（不吞掉）", async () => {
  const { peer } = await runAcpScenario({
    drive: async ({ peer: p, promptRequest }) => {
      p.serverRequest(9002, "session/status", {});
      await waitUntil(() => p.serverRequestResponses.some((m) => m.id === 9002));
      p.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const answer = peer.serverRequestResponses.find((m) => m.id === 9002);
  assert.ok(answer);
  assert.equal(answer.error?.code, -32601);
});

test("ACP tripwire：subagent / subagent_fork / spawn_teammate 工具调用 → 终态 failed", async () => {
  for (const tool of DENIED_ORCHESTRATION_TOOLS) {
    const { events } = await runAcpScenario({
      drive: ({ peer }) => {
        peer.notify({ sessionUpdate: "tool_call", toolCallId: "call_t1", title: tool, kind: "other", rawInput: { prompt: "x" } });
      },
    });
    const done = events.at(-1);
    assert.equal(done.kind, "done");
    assert.equal(done.reason, "failed", tool);
    assert.match(done.error, /denied orchestration tool/);
  }
});

test("ACP 断链：transport 先于终态关闭 → done failed（不投影为 completed）", async () => {
  const { events } = await runAcpScenario({
    drive: async ({ peer, child }) => {
      peer.notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } });
      await delay(20);
      peer.closeTransport(1);
    },
  });
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /transport closed before completion/);
  assert.ok(events.some((e) => e.kind === "message" && e.parts.some((p) => p.text === "partial")));
});

// 第 83 批 A：子进程死后写 stdin（EPIPE）不得打死 runner。现场（2026-11-07）同族：
// 子进程退出后下一次 stdin 写的回调收 EPIPE，**同时**管道发出无人监听的 'error'
// 事件——runner 整个进程退出码 1。写失败已由写回调拒掉在途请求（session/close 由
// _shutdown 的 catch 收口），本例钉的是：子进程已死而 close 尚未到达（EPIPE 先于
// close，与现场同时序）时，终态照常 failed 收口、测试进程不崩。删掉 deepSeekAcp.js
// 的常驻 stdin 'error' 监听后，helper 里的 emit("error") 无监听 → 未捕获异常 →
// 本测试文件判红。
function breakStdin(child) {
  // 断管：就地破坏同一个 stdin 对象（对象身份不变——backend 在 spawn 时挂上的
  // 常驻 'error' 监听正是挂在它上面；换对象会把监听留在旧流上，测不到实现）。
  // 每次 write 的回调收到错误，同时（与真实流同一次序：先回调、后事件）发出
  // 'error' 事件；EPIPE 之后才轮到 close。真实流的错误由 OS 异步送达，这里用
  // setImmediate 模拟同样的异步时序。exitCode 同步置位，_kill 对已退出进程是
  // 幂等 no-op（绝不对假 pid 跑真 taskkill）。
  const stdin = child.stdin;
  stdin.write = (_data, cb) => {
    const error = new Error("write EPIPE");
    setImmediate(() => {
      child.exitCode = 0;
      (typeof cb === "function" ? cb : () => {})(error);
      stdin.emit("error", error);
      // close 再晚一拍：让写回调的拒绝先被消费（现场的 EPIPE 也先于 close 到达）。
      setImmediate(() => child.emit("close", 0, null));
    });
    return true;
  };
}

test("ACP EPIPE：子进程死、stdin 断（close 未到）→ 终态路径照常 failed 收口，进程不崩", async () => {
  const { events, child } = await runAcpScenario({
    drive: async ({ peer, child: c, promptRequest }) => {
      // 握手完成、prompt 已发出（不等待响应——与真实 wire 一致）。然后"子进程
      // 死亡"：stdin 断（不 emit close——现场里 EPIPE 先于 close 到达）。
      await waitUntil(() => Boolean(promptRequest()));
      peer.detachStdinReader();
      breakStdin(c);
      // 未知 sessionUpdate 类型 → queueTerminal(failed) → _shutdown 写
      // session/close → EPIPE（写回调拒掉该请求，_shutdown 的 catch 收口）。
      peer.notify({ sessionUpdate: "mystery_kind" });
    },
  });
  assert.equal(child.exitCode, 0, "EPIPE 后 close 到达，进程死事实落定");
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /unknown session update type: mystery_kind/);
});

// ===== §3.3/§3.6 能力面 =====

test("ACP runtime identity 不符 → spawn 拒绝（fail-closed）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const child = makeFakeChild();
    const backend = new DeepSeekAcpBackend({
      containmentPatchPath: containmentPath,
      spawnFn: () => child,
    });
    fakeAcpPeer(child, { agentName: "some-other-runtime" });
    await assert.rejects(
      backend.spawn(agent(), { prompt: "x" }),
      /runtime identity mismatch/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP sessionReuse（§3.6）：resume 轮无关联 id 双拒绝；first 轮照常新会话", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const backend = new DeepSeekAcpBackend({ containmentPatchPath: containmentPath });
    // 双拒绝点 1（preflight）：resume 信封不带 transcript 取回的 provider session id
    // → 固定文案拒绝（绝不静默新会话）。
    await assert.rejects(
      backend.preflightInvocation(agent(), {
        prompt: "x",
        sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0", priorRunId: "run_prior_1" },
      }),
      /cannot resume the provider session.*no transcript-recovered prior provider session id.*refusing instead of silently starting a fresh session/s,
    );

    // 双拒绝点 2（spawn 权威防线）：同样拒绝。
    const bareChild = makeFakeChild();
    const bareBackend = new DeepSeekAcpBackend({ containmentPatchPath: containmentPath, spawnFn: () => bareChild });
    fakeAcpPeer(bareChild);
    await assert.rejects(
      bareBackend.spawn(agent(), {
        prompt: "x",
        sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0", priorRunId: "run_prior_1" },
      }),
      /cannot resume the provider session.*no transcript-recovered prior provider session id/s,
    );
    assert.ok(!bareChild.stdin.readableEnded, "未发任何会话请求即拒绝");

    // first 轮照常 session/new（byte-compatible 既有行为）。
    const child = makeFakeChild();
    const spawnBackend = new DeepSeekAcpBackend({
      containmentPatchPath: containmentPath,
      spawnFn: () => child,
    });
    const peer = fakeAcpPeer(child);
    const handle = await spawnBackend.spawn(agent(), {
      prompt: "x",
      sessionReuse: { mode: "lead_workspace", turn: "first", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0" },
    });
    assert.ok(peer.clientRequests.some((m) => m.method === "session/new"));
    assert.equal(handle.backendSessionId, peer.sessionId);
    peer.respond(peer.clientRequests.find((m) => m.method === "session/prompt").id, { stopReason: "end_turn" });
    const events = [];
    for await (const event of handle.events(new AbortController().signal)) events.push(event);
    assert.equal(events.at(-1).reason, "completed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== §3.6 关联面：resume 真正走 session/resume =====

/**
 * §3.6 resume 场景夹具（backend 层）：task.priorProviderSessionId 直接注入——
 * 模拟 spawn 权威（runManager.start 经 resolvePriorProviderSessionId）已经从
 * 前任转录取回的 provider session id（runManager 链路在下方链路测试单独钉）。
 */
async function runResumeScenario({ drive, agentOverrides = {}, peerOptions = {}, taskOverrides = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-resume-"));
  const containmentPath = join(dir, "wao-contain.patch.yml");
  writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
  const priorRunId = "run_prior_20260921";
  const priorSessionId = "75c13e12-ce24-4409-b88e-59669cc70712";
  const child = makeFakeChild();
  const spawnCalls = [];
  const backend = new DeepSeekAcpBackend({
    containmentPatchPath: containmentPath,
    spawnFn: (binary, args, opts) => {
      spawnCalls.push({ binary, args, opts });
      return child;
    },
  });
  const peer = fakeAcpPeer(child, peerOptions);
  const handle = await backend.spawn(agent(agentOverrides), {
    prompt: "follow up",
    sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0", priorRunId },
    priorProviderSessionId: priorSessionId,
    ...taskOverrides,
  });
  const promptRequest = () => peer.clientRequests.find((m) => m.method === "session/prompt");
  await drive?.({ peer, child, handle, promptRequest, spawnCalls, dir, priorRunId, priorSessionId });
  const events = await collect(handle);
  rmSync(dir, { recursive: true, force: true });
  return { events, peer, child, handle, spawnCalls };
}

test("第 163 批：consult_lineage 续接走同一条 session/resume 通道（会审席复用同一 backend 原语）", async () => {
  const { peer, handle } = await runResumeScenario({
    taskOverrides: {
      sessionReuse: {
        mode: "consult_lineage",
        turn: "resume",
        opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0",
        priorRunId: "run_prior_20260921",
      },
    },
    drive: ({ peer: p, promptRequest }) => {
      p.respond(promptRequest().id, { stopReason: "end_turn" });
    },
  });
  const resumeRequest = peer.clientRequests.find((m) => m.method === "session/resume");
  assert.ok(resumeRequest, "consult_lineage resume 同样发 session/resume（路由 mode 只选 uuid 键空间，不换通道）");
  assert.equal(resumeRequest.params.sessionId, "75c13e12-ce24-4409-b88e-59669cc70712", "session/resume 携带前任 provider session id");
  assert.ok(!peer.clientRequests.some((m) => m.method === "session/new"), "绝不开新会话");
  assert.equal(handle.backendSessionId, "75c13e12-ce24-4409-b88e-59669cc70712");
});
test("ACP §3.6 resume：session/resume 携带前任 provider session id + cwd；绝不 session/new；转录留 resume 事实；backendSessionId 即恢复的会话", async () => {
  const { events, peer, handle } = await runResumeScenario({
    drive: ({ peer: p, promptRequest }) => {
      p.respond(promptRequest().id, { stopReason: "end_turn" });
    },
  });
  const resumeRequest = peer.clientRequests.find((m) => m.method === "session/resume");
  assert.ok(resumeRequest, "必须发出 session/resume");
  assert.equal(resumeRequest.params.sessionId, "75c13e12-ce24-4409-b88e-59669cc70712");
  assert.equal(typeof resumeRequest.params.cwd, "string");
  assert.ok(resumeRequest.params.cwd.length > 0, "resume 必须 carry cwd（canonical workspace 校验上游做）");
  assert.deepEqual(resumeRequest.params.mcpServers, []);
  assert.ok(!peer.clientRequests.some((m) => m.method === "session/new"), "resume 轮绝不 session/new");
  assert.equal(handle.backendSessionId, "75c13e12-ce24-4409-b88e-59669cc70712",
    "resume 轮 handle.backendSessionId = 恢复的会话（下一轮关联面经 session.created 延续）");
  const resumeFact = events.find((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => /session\/resume/.test(p.text ?? "")));
  assert.ok(resumeFact, "转录有 resume 事实（system message，非 usable effect）");
  assert.equal(events.at(-1).reason, "completed");
});

test("ACP §3.6 resume：上游拒绝 → spawn 失败，绝不回退 session/new（R3）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-resume-reject-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const child = makeFakeChild();
    const backend = new DeepSeekAcpBackend({ containmentPatchPath: containmentPath, spawnFn: () => child });
    const peer = fakeAcpPeer(child, { resumeMode: { error: { code: -32000, message: "session not found" } } });
    await assert.rejects(
      backend.spawn(agent(), {
        prompt: "x",
        sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0", priorRunId: "run_prior_1" },
        priorProviderSessionId: "75c13e12-ce24-4409-b88e-59669cc70712",
      }),
      /session not found/,
    );
    // 拒绝后不得有任何 session/new（静默新会话 = 静默丢上下文）。
    await waitUntil(() => child.exitCode !== null, 2000).catch(() => {});
    assert.ok(!peer.clientRequests.some((m) => m.method === "session/new"), "上游 resume 拒绝后绝不 session/new");
    assert.ok(!peer.clientRequests.some((m) => m.method === "session/prompt"), "拒绝后绝不 prompt");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP §3.6 resume：回显不同 sessionId → 拒绝（绝不采纳未关联会话）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-resume-echo-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const child = makeFakeChild();
    const backend = new DeepSeekAcpBackend({ containmentPatchPath: containmentPath, spawnFn: () => child });
    const peer = fakeAcpPeer(child, { resumeMode: { echoDifferentSessionId: true } });
    await assert.rejects(
      backend.spawn(agent(), {
        prompt: "x",
        sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0", priorRunId: "run_prior_1" },
        priorProviderSessionId: "75c13e12-ce24-4409-b88e-59669cc70712",
      }),
      /returned a different sessionId than requested/,
    );
    assert.ok(!peer.clientRequests.some((m) => m.method === "session/new"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP §3.6 resume：带 effort 配置 → 只读核对 resume configOptions；不符即拒（不发 set）", async () => {
  const { events, peer } = await runResumeScenario({
    agentOverrides: { reasoning: { effort: "low" } },
    peerOptions: { resumeMode: { effortValue: "low" } },
    drive: ({ peer: p, promptRequest }) => {
      p.respond(promptRequest().id, { stopReason: "end_turn" });
    },
  });
  assert.ok(!peer.clientRequests.some((m) => m.method === "session/set_config_option"),
    "resume 轮不发 set（resumed 会话上的 set 无实证）");
  assert.ok(events.some((e) => e.kind === "message" && e.role === "system"
    && e.parts.some((p) => /reasoning effort verified on the resumed session/.test(p.text ?? ""))));

  const dir = mkdtempSync(join(tmpdir(), "wao-acp-resume-effort-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const child = makeFakeChild();
    const backend = new DeepSeekAcpBackend({ containmentPatchPath: containmentPath, spawnFn: () => child });
    const peer = fakeAcpPeer(child, { resumeMode: { effortValue: "max" } });
    await assert.rejects(
      backend.spawn(agent({ reasoning: { effort: "low" } }), {
        prompt: "x",
        sessionReuse: { mode: "lead_workspace", turn: "resume", opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0", priorRunId: "run_prior_1" },
        priorProviderSessionId: "75c13e12-ce24-4409-b88e-59669cc70712",
      }),
      /resumed session's reasoning_effort does not match the configured effort/,
    );
    assert.ok(!peer.clientRequests.some((m) => m.method === "session/new"));
    assert.ok(!peer.clientRequests.some((m) => m.method === "session/prompt"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP §3.6 R4：无 sessionReuse 的派发（含 delivery）一律 session/new，绝不 session/resume", async () => {
  const { peer } = await runAcpScenario({
    task: { prompt: "deliver", deliveryMode: true },
    drive: ({ peer: p, promptRequest }) => {
      p.respond(promptRequest().id, { stopReason: "end_turn" });
    },
  });
  assert.ok(peer.clientRequests.some((m) => m.method === "session/new"), "非复用派发走 session/new");
  assert.ok(!peer.clientRequests.some((m) => m.method === "session/resume"), "非复用派发绝不 session/resume");
});

// ===== §3.6 链路：resume 信封 → runManager 从前任何转录取回 id → backend =====

// 下面两条走真 RunManager，它的凭据就绪检查读进程环境（Windows 上还读用户级环境）。
// 给个假值，结果不靠这台机器配没配真凭据。
function useDummyCredential(t) {
  const saved = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "wao-test-dummy";
  t.after(() => {
    if (saved === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = saved;
  });
}

test("ACP §3.6 链路：runBackground(runManager.start) 按 priorRunId 绑定读取器取回 provider session id 并 in-process 送达 backend（不进 argv）", async (t) => {
  useDummyCredential(t);
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-resume-chain-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const priorRunId = "run_prior_20260921a";
    const priorSessionId = "75c13e12-ce24-4409-b88e-59669cc70712";
    // 前任转录（扁平事件形状）：终态 + 绑定 priorRunId 的 session.created。
    const prior = new JsonlTranscript(join(runDir, `${priorRunId}.jsonl`), { runId: priorRunId, agentId: "coder_low_dsh" });
    await prior.transitionState(null, "pending", "seed");
    await prior.append("session.created", { backend: "deepseek-acp", backendSessionId: priorSessionId });
    await prior.transitionState("pending", "completed", "seed_done");

    const child = makeFakeChild();
    const spawnCalls = [];
    const backend = new DeepSeekAcpBackend({
      containmentPatchPath: containmentPath,
      spawnFn: (binary, args, opts) => {
        spawnCalls.push({ binary, args: [...args], opts });
        return child;
      },
    });
    const peer = fakeAcpPeer(child);
    // 异步驱动：prompt 请求一出现即应答 end_turn（runBackground 在等终态）。
    const driver = setInterval(() => {
      const pr = peer.clientRequests.find((m) => m.method === "session/prompt");
      if (pr) {
        peer.respond(pr.id, { stopReason: "end_turn" });
        clearInterval(driver);
      }
    }, 10);
    const result = await runBackground({
      agentId: "coder_low_dsh",
      prompt: "follow up",
      registry: { agents: { coder_low_dsh: agent({ cwd: dir }) } },
      runDir,
      sessionReuse: {
        mode: "lead_workspace",
        opaqueUuid: "0f1e2d3c-4b5a-4978-8976-a5b4c3d2e1f0",
        turn: "resume",
        priorRunId,
      },
      backendFor: () => backend,
      waitTimeout: 8000,
      pollInterval: 10,
    });
    clearInterval(driver);
    assert.equal(result.completed, true, "runBackground 驱动 resume run 到 completed");
    const resumeRequest = peer.clientRequests.find((m) => m.method === "session/resume");
    assert.ok(resumeRequest, "backend 收到 in-process 取回的 id 并发出 session/resume");
    assert.equal(resumeRequest.params.sessionId, priorSessionId, "resume 的 id = 前任转录绑定的 backendSessionId");
    assert.ok(!peer.clientRequests.some((m) => m.method === "session/new"), "链路上绝不 session/new");
    // provider session id 绝不进 argv（R2：argv 只见 runId）。
    const argvText = JSON.stringify(spawnCalls[0].args);
    assert.ok(!argvText.includes(priorSessionId), "provider session id 不出现在 dsh argv");
    assert.ok(!argvText.includes(priorRunId), "priorRunId 也不进 dsh argv（只在 runner argv 的信封里）");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ===== argv 组装 / 角色合同 patch / 清理责任 =====

// B92：deepseek-acp 会话 id 是上游原生 UUID、不含 pid——spawn 句柄照 zcode 同款
// 带 hostPid（承载会话的本机进程），RunManager 据此把它写进 session.created；
// settle 门 5 与 run_stop 的停止目标解析靠这个字段锚定本机进程。
test("ACP hostPid：fresh 派发的 session.created 落盘承载会话的本机进程 pid", async (t) => {
  useDummyCredential(t);
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-hostpid-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const runDir = join(dir, "runs");
    mkdirSync(runDir, { recursive: true });
    const child = makeFakeChild();
    const backend = new DeepSeekAcpBackend({
      containmentPatchPath: containmentPath,
      spawnFn: () => child,
    });
    const peer = fakeAcpPeer(child);
    // 异步驱动：prompt 请求一出现即应答 end_turn（runBackground 在等终态）。
    const driver = setInterval(() => {
      const pr = peer.clientRequests.find((m) => m.method === "session/prompt");
      if (pr) {
        peer.respond(pr.id, { stopReason: "end_turn" });
        clearInterval(driver);
      }
    }, 10);
    const runId = "run_acp_hostpid";
    const result = await runBackground({
      runId,
      agentId: "coder_low_dsh",
      prompt: "do the task",
      registry: { agents: { coder_low_dsh: agent({ cwd: dir }) } },
      runDir,
      backendFor: () => backend,
      waitTimeout: 8000,
      pollInterval: 10,
    });
    clearInterval(driver);
    assert.equal(result.completed, true, "runBackground 驱动到 completed");
    const events = await readTranscript(join(runDir, `${runId}.jsonl`));
    const created = events.filter((e) => e.type === "session.created");
    assert.equal(created.length, 1, "恰一条 session.created");
    assert.equal(created[0].backendSessionId, "sess-acp-1", "会话 id 是上游 UUID");
    assert.equal(created[0].hostPid, 424242, "session.created 记下承载会话的本机进程 pid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ACP argv：--profile acp + containment --patch + 角色合同 --patch；合同结构化序列化；用后清理", async () => {
  const roleContract = "bounded role\nline2 with \"quotes\" and \\backslashes";
  let patchDirOnSpawn = null;
  const { events, spawnCalls } = await runAcpScenario({
    task: { prompt: "do", roleContract },
    drive: async ({ peer, promptRequest, spawnCalls: calls }) => {
      const args = calls[0].args;
      assert.ok(args.includes("--profile") && args[args.indexOf("--profile") + 1] === "acp");
      const patchFlags = args.map((a, i) => (a === "--patch" ? i : -1)).filter((i) => i >= 0);
      assert.equal(patchFlags.length, 2, "containment + 角色合同两条 --patch");
      const containmentValue = args[patchFlags[0] + 1];
      const rolePatchValue = args[patchFlags[1] + 1];
      assert.ok(containmentValue.endsWith("wao-contain.patch.yml"), "第一条 --patch 是 containment");
      assert.ok(rolePatchValue.includes("wao-dsh-acp-") && rolePatchValue.endsWith("role.patch.yml"));
      assert.ok(existsSync(rolePatchValue), "角色合同 patch 在 spawn 时已落盘");
      const content = readFileSync(rolePatchValue, "utf8");
      // 形状断言，**不再自证循环**：dsh 的 patch-list 合同要求顶层 YAML 数组
      // （dsh-app-boot parsePatchList："must be a top-level YAML array of loader patch entries"）。
      // 旧断言比较"文件内容 == 同一个序列化函数的输出"，只证明"按自己的格式写了"，
      // 不证明"dsh 接受"——一个被 dsh 拒绝的顶层映射因此一路绿到真实派发才暴露
      // （run_202609201027165640owp8p：phase=spawn transport closed）。
      const firstMeaningful = content.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
      assert.ok(
        firstMeaningful.startsWith("- "),
        `顶层必须是 YAML 数组项；实际首行 ${JSON.stringify(firstMeaningful)}`,
      );
      assert.equal(firstMeaningful.trim(), "- id: system-prompt");
      assert.ok(
        /\n {2}config:\n {4}personaPrefix: /.test(content),
        "必须是 id-targeted entry 的 config.personaPrefix 形状",
      );
      assert.ok(!/^system-prompt:/m.test(content), "不得再输出顶层映射（dsh 会拒绝）");
      assert.ok(content.includes(JSON.stringify(roleContract)), "标量经 JSON.stringify 结构化转义");
      patchDirOnSpawn = rolePatchValue;
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(events.at(-1).reason, "completed");
  // 清理责任：终态后 per-dispatch 临时目录必须被移除
  await waitUntil(() => !existsSync(patchDirOnSpawn), 2000);
  assert.ok(!existsSync(patchDirOnSpawn), "角色合同 patch 目录用后清理");

  // 无角色合同：只有 containment 一条 --patch，不建临时目录
  const bare = await runAcpScenario({
    task: { prompt: "do" },
    drive: ({ peer, promptRequest }) => {
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const bareArgs = bare.spawnCalls[0].args;
  assert.equal(bareArgs.filter((a) => a === "--patch").length, 1);
});

// ===== 角色合同 patch 的 dsh patch-list 形状（真实派发失败根因回归钉）=====
// run_202609201027165640owp8p：phase=spawn transport closed——dsh 拒绝非顶层数组的 patch 文件。
test("serializeRoleContractPatch 输出 dsh patch-list 要求的顶层 YAML 数组", () => {
  const out = serializeRoleContractPatch('role\nline2 with "quotes" and \\backslashes');
  const firstMeaningful = out.split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  assert.ok(firstMeaningful.startsWith("- "), "顶层必须是数组项，而非映射");
  assert.equal(firstMeaningful.trim(), "- id: system-prompt");
  assert.ok(/\n {2}config:\n {4}personaPrefix: /.test(out), "id-targeted entry 的 config.personaPrefix 形状");
  assert.ok(!/^system-prompt:/m.test(out), "顶层映射会被 dsh parsePatchList 拒绝");
});

// ===== Windows 启动链（阻塞项 1——上一轮"假绿"根因）=====
//
// 旧缺陷：spawn 喂的是 `compiled.binary`（win32+.cmd 时 = ComSpec）**拼原始
// dsh builtArgs**——实际执行 `cmd.exe --profile acp …`，永远起不来 dsh.cmd。
// 只测假 .exe 探不到该路径（.exe 时 compile 产物恰好透传 builtArgs）。
// 修正形态：附加参数在 compile **之前**进 builtArgs，spawn 用 compileInvocation
// 产物（compiled.args，含 /d /s /c 包裹）。

test("ACP Windows 启动链：win32 + .cmd → spawn 恰为 compileInvocation 产物（ComSpec /d /s /c <cmdLine>，verbatim）", async () => {
  const scenario = await runAcpScenario({
    agentOverrides: { binary: "D:/wao-test/dsh.cmd" },
    platform: "win32",
    drive: ({ peer, promptRequest }) => {
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  const { spawnCalls, containmentPath } = scenario;
  assert.equal(spawnCalls.length, 1);
  // 附加参数在 compile 之前进入 builtArgs；期望值由 compileInvocation 独立重放——
  // spawn 的 (binary, args) 必须与产物逐元素相等（阻塞项 1 的机器钉）。
  const expected = compileInvocation({
    binary: "D:/wao-test/dsh.cmd",
    builtArgs: ["--profile", "acp", "--patch", containmentPath],
    platform: "win32",
  });
  assert.equal(spawnCalls[0].binary, expected.binary);
  assert.deepEqual(spawnCalls[0].args, expected.args);
  assert.equal(spawnCalls[0].opts.windowsVerbatimArguments, expected.windowsVerbatimArguments);
  // 结构钉：ComSpec + /d /s /c + verbatim cmdLine（含全部 dsh argv）
  assert.equal(spawnCalls[0].binary, process.env.ComSpec || "cmd.exe");
  assert.deepEqual(spawnCalls[0].args.slice(0, 3), ["/d", "/s", "/c"]);
  const cmdLine = spawnCalls[0].args[3];
  assert.equal(typeof cmdLine, "string");
  assert.ok(cmdLine.startsWith("call "), "cmdLine 以 call <binary> 开头");
  assert.ok(cmdLine.includes("dsh.cmd"), "cmdLine 包裹的是 dsh.cmd 本体");
  assert.ok(cmdLine.includes("--profile") && cmdLine.includes("acp"));
  assert.ok(cmdLine.includes("--patch") && cmdLine.includes("wao-contain.patch.yml"));
  assert.equal(spawnCalls[0].opts.windowsVerbatimArguments, true);
  // 死链形态回归钉：原始 dsh builtArgs 不得直接成为 spawn 的 args
  assert.ok(!spawnCalls[0].args.includes("--profile"), "不得把 builtArgs 原样喂给 cmd.exe");
  assert.equal(spawnCalls[0].args.length, 4, "spawn args 恰为 [/d,/s,/c,cmdLine]");
  assert.equal(scenario.events.at(-1).reason, "completed");
});

test("ACP Windows 启动链（带角色合同）：真实 role patch 路径在 compile 之前进 builtArgs，产物逐元素相等", async () => {
  const scenario = await runAcpScenario({
    agentOverrides: { binary: "D:/wao-test/dsh.cmd" },
    platform: "win32",
    task: { prompt: "do", roleContract: "bounded role" },
    drive: ({ peer, promptRequest, spawnCalls: calls, containmentPath }) => {
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].args.slice(0, 3), ["/d", "/s", "/c"]);
      // 从 verbatim cmdLine 里取回真实 role patch 路径（quoteCmdArg 恒包裹双引号，
      // mkdtemp 路径不含引号），再用 compileInvocation 独立重放整条产物比对。
      const rolePatch = calls[0].args[3].match(/"([^"]*role\.patch\.yml)"/)?.[1];
      assert.ok(rolePatch, "cmdLine 必须包含角色合同 patch 路径");
      assert.ok(existsSync(rolePatch), "角色合同 patch 在 spawn 时已落盘");
      const expected = compileInvocation({
        binary: "D:/wao-test/dsh.cmd",
        builtArgs: ["--profile", "acp", "--patch", containmentPath, "--patch", rolePatch],
        platform: "win32",
      });
      assert.equal(calls[0].binary, expected.binary);
      assert.deepEqual(calls[0].args, expected.args);
      assert.equal(calls[0].opts.windowsVerbatimArguments, expected.windowsVerbatimArguments);
      assert.equal((calls[0].args[3].match(/--patch/g) ?? []).length, 2, "containment + 角色合同两条 --patch 都进了 cmdLine");
      peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
    },
  });
  assert.equal(scenario.events.at(-1).reason, "completed");
});

test("ACP 孤儿清扫：陈旧的 wao-dsh-acp-* 目录被清；新鲜目录保留", async () => {
  const staleDir = join(tmpdir(), "wao-dsh-acp-stalefixture");
  const freshDir = join(tmpdir(), "wao-dsh-acp-freshfixture");
  rmSync(staleDir, { recursive: true, force: true });
  rmSync(freshDir, { recursive: true, force: true });
  mkdirSync(staleDir);
  mkdirSync(freshDir);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(staleDir, twoHoursAgo, twoHoursAgo);
  try {
    await runAcpScenario({
      drive: ({ peer, promptRequest }) => {
        peer.respond(promptRequest().id, { stopReason: "end_turn", usage: null });
      },
    });
    await waitUntil(() => !existsSync(staleDir), 2000);
    assert.ok(!existsSync(staleDir), "陈旧孤儿目录被 best-effort 清扫");
    assert.ok(existsSync(freshDir), "新鲜目录（可能是并发派发）绝不被清扫");
  } finally {
    rmSync(freshDir, { recursive: true, force: true });
    rmSync(staleDir, { recursive: true, force: true });
  }
});

test("ACP EventQueue：迭代器暂停期间到达的终态事实不被跳过", async () => {
  const backend = new DeepSeekAcpBackend();
  const queue = new DeepSeekAcpEventQueue();
  const iterator = backend._events(queue, { exitCode: null, signalCode: null });
  queue.push({ kind: "runtime_activity", status: "streaming" });
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { kind: "runtime_activity", status: "streaming" },
  });
  queue.push({ kind: "done", reason: "failed", error: "transport closed" });
  queue.close();
  assert.deepEqual(await iterator.next(), {
    done: false,
    value: { kind: "done", reason: "failed", error: "transport closed" },
  });
  assert.deepEqual(await iterator.next(), { done: true, value: undefined });
});

test("ACP abort：先 session/cancel（真取消）再 session/close，流以 failed done 收口", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wao-acp-test-"));
  try {
    const containmentPath = join(dir, "wao-contain.patch.yml");
    writeFileSync(containmentPath, REFERENCE_CONTAINMENT, "utf8");
    const child = makeFakeChild();
    const backend = new DeepSeekAcpBackend({
      containmentPatchPath: containmentPath,
      spawnFn: () => child,
    });
    const peer = fakeAcpPeer(child);
    const handle = await backend.spawn(agent(), { prompt: "long task", roleContract: "bounded role" });
    await handle.abort();
    assert.ok(peer.clientRequests.some((m) => m.method === "session/cancel"), "abort 必须发 session/cancel");
    assert.ok(peer.clientRequests.some((m) => m.method === "session/close"), "abort 收口必须发 session/close");
    const events = [];
    for await (const event of handle.events(new AbortController().signal)) events.push(event);
    assert.equal(events.at(-1).kind, "done");
    assert.equal(events.at(-1).reason, "failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
