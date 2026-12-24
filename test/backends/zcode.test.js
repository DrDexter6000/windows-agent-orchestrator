// test/backends/zcode.test.js
//
// 第 8 个 backend「zcode」（进程式 stdio app-server，ZCode Protocol v1）的确定性
// 单测。照 test/backends/deepSeekAcp.test.js 的注入式 fake 子进程纪律：零真实
// zcode、零模型调用、零网络——child 是 PassThrough 三流拼的 fake（stdin 可读出
// backend 发出的行分隔 JSON 帧、stdout 由测试喂帧）。wire 事实形状 =
// 2026-10-01 本机 live 实测 + 同日对捆绑 zcode.cjs 的只读源码核证
// （src/backends/zcode.js 文件头，行号在案）。
//
// 覆盖：信封（无 jsonrpc）、server→client 请求应答器（逐方法 schema 合法拒绝
// ——第三轮 auditor #5）、create→setModel→setMode(yolo)→send 请求形状（setMode
// 权限帧 + 失败 fail-closed 拒绝派发——scorecard 写拦截修复
// run_20261001213724000cy1b3a）、模型 ref 拆分、完成判定
// （step-finish stop/error）+ 历史含 stop 的 resume 反例（auditor 完成判据反例）、
// stalled 兜底（分相：已有产出后 60 拍 / 零 part 思考预算 120 拍——GLM-5.3 首
// part 延迟实证反例组 ⑥c-⑥e run_20261001195259045cle1ft；步间静默反例 ⑥f——
// 第二轮 live 诊断 run_20261001203009794bb6add，首轮 8 拍门误杀步间 reasoning）、
// tool part 证据投影（④c-④g：write→file_written / bash→command / 未知→tool_use /
// 终态→tool_result，证据先于 assistant 文本、空文本门零证据、非终态不猜——
// bundle zod schema qZe/nor 形状，F2 同族补齐 run_202610012228351231l4qsr）、
// 发射前非空复检（N1）、逐步 tokens→metrics（cacheReadTokens/
// cacheCreationTokens 上游字段名——auditor #2）、abort（幂等/诚实措辞/传输已关
// 不抛——auditor #4）、resume 轮（先 session/resume 装载再 setModel——auditor #1，
// fake 对端有状态）、真杀隔离守卫（全部构造注入 killFn——auditor #3）、policy
// 拒绝分支、通信失败=进程死、registry zcode 分支。

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import {
  ZcodeBackend,
  ZCODE_ROLE_TASK_SEPARATOR,
  ZCODE_TOOL_DENYLIST,
  splitZcodeModelRef,
} from "../../src/backends/zcode.js";
import { backendCapabilitySnapshot, backendFor } from "../../src/backends/factory.js";
import { normalizeAgent } from "../../src/registry.js";
import { diagnoseFailure } from "../../src/diagnosis.js";

const SESSION_ID = "sess_zcode_test_1";

function makeAgent(overrides = {}) {
  return {
    id: "coder_zcode",
    backend: "zcode",
    cwd: "D:/wao-test/zcode-ws",
    // registry 要求绝对路径；spawn 本身被 stub。
    binary: "C:\\Users\\<you>\\AppData\\Local\\Programs\\ZCode\\resources\\glm\\zcode.cjs",
    model: { id: "bigmodel-api/GLM-5.3" },
    ...overrides,
  };
}

/** fake 子进程：PassThrough 三流 + spawn 即成功 + kill/end 即 close。 */
function makeFakeChild() {
  const child = new EventEmitter();
  child.pid = 424243;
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

// ===== #3 真杀隔离（auditor 第三轮）：本文件所有 ZcodeBackend 构造必须注入
// killFn——默认 killFn 是真 taskkill（spawn 一个真实 taskkill 进程），测试中绝不
// 允许执行。fakeKill 是与 spawnFn 同款的注入缝：记录调用、置 exitCode（= 进程已
// 死），由 ⑪ 守卫对源码自扫描钉住"凡构造处必有 killFn"。
function fakeKill() {
  const calls = [];
  const killFn = (child) => {
    calls.push(child);
    child.kill();
  };
  return { calls, killFn };
}

/**
 * fake zcode app-server 对端：记录 backend 发出的全部帧（clientFrames），按
 * options 应答。**有状态（auditor #1）**：activeSessions 集合模拟上游每进程一张
 * 的 sessions Map（zcode.cjs:15262）——create/resume 注册，requireSession 系方法
 * （setModel/setMode/send/messages/usage/stop）查表 miss 即回 "Session is not
 * active"
 * （zcode.cjs:15245 Xy 的形状）。正是 v2 漏检形状：跳过 session/resume 直发
 * setModel 在这里必然失败（⑨d 直接钉）。
 * messages 脚本：函数 (pollCount) => messages[]（第 1 次调用 = spawn 期基线快照，
 * 其后为事件轮询拍）。
 */
function fakeZcodePeer(child, {
  sessionId = SESSION_ID,
  setModelError = null,      // {code, message} → setModel 返回错误（zod 教学形状）
  setModeError = null,       // {code, message} → setMode 返回错误（fail-closed 测试）
  accepted = true,           // session/send 的 accepted 值
  messages = () => [],       // (pollCount) => messages[] | null——null = 不应答这一
                             // 帧（决定 0117 在途轮询测试；挂在 fake 对端，由
                             // answerHungMessages 补答）
  stopError = null,          // session/stop 的错误（abort 失败腿）
  hangCreate = false,        // 不应答 session/create（spawn 期进程死测试用）
  resumeError = null,        // session/resume 的错误帧（fail-closed 测试）
  resumeResult = null,       // 非 null 时 resume 按此原样应答（未知形状测试）
  serverProbeDuringCreate = false, // 收到 create 时先发一个 server→client 请求
  staleTurnStarted = null,   // [method, params] 元组或元组数组：setMode 应答后立即推送（send 之前的残留轮通知）
  sendNotifyBefore = null,   // [method, params] 元组：session/send 应答**之前**先推这条通知
  sendNotifySameChunk = null, // [method, params] 元组：与 send 应答写在同一个 stdout 块里
  read = null,               // session/read 脚本：(pollCount) => result | null——null = 错误帧
                             // （第 280 批：完成判据成立后的后台活判定）。缺省按旧版本
                             // 形状回 {}（无 projection.backgroundJobs——照旧直接收口）。
} = {}) {
  const activeSessions = new Set();
  const clientFrames = [];
  let polls = 0;
  let hungMessagesFrame = null; // 最近一条未应答的 session/messages 帧（决定 0117）
  const send = (obj) => child.stdout.write(JSON.stringify(obj) + "\n");
  const requireActive = (frame) => {
    const sid = frame.params?.sessionId;
    if (!activeSessions.has(sid)) {
      send({
        id: frame.id,
        error: { code: -32009, data: { name: "ProtocolRequestError" }, message: `Session is not active: ${sid}` },
      });
      return false;
    }
    return true;
  };
  const lines = readline.createInterface({ input: child.stdin });
  lines.on("line", (line) => {
    if (!line.trim()) return;
    const frame = JSON.parse(line);
    clientFrames.push(frame);
    if (frame.method === undefined) return; // backend 的应答（对 server 请求）——只记录
    if (frame.method === "session/create") {
      if (serverProbeDuringCreate) {
        send({ id: 9001, method: "session/requestRuntimePreferences", params: {} });
        send({ id: 9002, method: "interaction/requestOfficialMcpAuthHeaders", params: {} });
      }
      if (hangCreate) return;
      activeSessions.add(sessionId);
      send({
        id: frame.id,
        result: {
          session: { sessionId, model: "glm-5.3" },
          settings: { model: { available: [{ ref: { providerId: "bigmodel-api", modelId: "GLM-5.3" } }] } },
          projection: { status: "ready" },
        },
      });
      return;
    }
    if (frame.method === "session/resume") {
      // zKo → wRn（zcode.cjs:15256）：按 params.sessionId 装载持久化记录并注册进
      // 会话表；miss 抛 "Session not found"。默认应答 = 与 create 同源 snapshot。
      if (resumeError) {
        send({ id: frame.id, error: resumeError });
        return;
      }
      activeSessions.add(frame.params?.sessionId);
      if (resumeResult !== null) {
        send({ id: frame.id, result: resumeResult });
        return;
      }
      send({
        id: frame.id,
        result: {
          session: { sessionId: frame.params?.sessionId },
          settings: { model: { available: [{ ref: { providerId: "bigmodel-api", modelId: "GLM-5.3" } }] } },
          projection: { status: "ready" },
        },
      });
      return;
    }
    if (frame.method === "session/setModel") {
      if (!requireActive(frame)) return;
      if (setModelError) send({ id: frame.id, error: setModelError });
      else send({ id: frame.id, result: {} });
      return;
    }
    if (frame.method === "session/setMode") {
      if (!requireActive(frame)) return;
      if (setModeError) send({ id: frame.id, error: setModeError });
      else send({ id: frame.id, result: {} });
      if (staleTurnStarted) {
        const stale = Array.isArray(staleTurnStarted[0]) ? staleTurnStarted : [staleTurnStarted];
        for (const [method, params] of stale) send({ method, params });
      }
      return;
    }
    if (frame.method === "session/send") {
      if (!requireActive(frame)) return;
      if (sendNotifyBefore) send({ method: sendNotifyBefore[0], params: sendNotifyBefore[1] });
      if (sendNotifySameChunk) {
        // 通知与应答写在同一次 stdout 写里（同一数据块到达的形状）
        child.stdout.write(
          JSON.stringify({ method: sendNotifySameChunk[0], params: sendNotifySameChunk[1] }) + "\n"
          + JSON.stringify({ id: frame.id, result: { accepted, stateRevision: 7 } }) + "\n",
        );
        return;
      }
      send({ id: frame.id, result: { accepted, stateRevision: 7 } });
      return;
    }
    if (frame.method === "session/messages") {
      if (!requireActive(frame)) return;
      polls += 1;
      const reply = messages(polls);
      if (reply === null) {
        hungMessagesFrame = frame;
        return;
      }
      send({ id: frame.id, result: { messages: reply } });
      return;
    }
    if (frame.method === "session/read") {
      if (typeof read === "function") {
        const value = read(polls);
        if (value === null) {
          send({ id: frame.id, error: { code: -32000, data: { name: "ProtocolRequestError" }, message: "session/read unavailable (fake)" } });
          return;
        }
        send({ id: frame.id, result: value });
        return;
      }
      send({ id: frame.id, result: {} });
      return;
    }
    if (frame.method === "session/stop") {
      if (!requireActive(frame)) return;
      if (stopError) send({ id: frame.id, error: stopError });
      else send({ id: frame.id, result: { stopped: true } });
      return;
    }
    send({ id: frame.id, result: {} });
  });
  return {
    clientFrames,
    polls: () => polls,
    framesOf: (method) => clientFrames.filter((f) => f.method === method),
    // 决定 0117：挂着未应答的 session/messages 帧——补答后清掉。
    hungMessages: () => hungMessagesFrame !== null,
    answerHungMessages: (msgs) => {
      if (hungMessagesFrame === null) return false;
      const { id } = hungMessagesFrame;
      hungMessagesFrame = null;
      send({ id, result: { messages: msgs } });
      return true;
    },
    notify: (method, params) => send({ method, params }),
    serverRequest: (id, method, params) => send({ id, method, params }),
    closeTransport: (code = 0) => { child.stdout.end(); child.end(code); },
    // 摘掉假对端挂在 child.stdin 上的 readline：readline 自带一个会抛错的
    // 'error' 监听（真实现从不在 stdin 上放 readline），不断管测试里它会盖过
    // 被测的常驻监听。
    detachStdinReader: () => lines.close(),
  };
}

/** 跑一个场景：注入 fake spawn/kill → spawn handle（不收事件）。 */
async function runScenario({ agent = makeAgent(), task = { prompt: "do the task" }, peerOptions = {}, backendOptions = {} } = {}) {
  const child = makeFakeChild();
  const spawnCalls = [];
  const kill = fakeKill();
  const backend = new ZcodeBackend({
    spawnFn: (binary, args, opts) => {
      spawnCalls.push({ binary, args, opts });
      return child;
    },
    killFn: kill.killFn,
    ...backendOptions,
  });
  const peer = fakeZcodePeer(child, peerOptions);
  const handle = await backend.spawn(agent, task);
  return { backend, child, peer, handle, spawnCalls, killCalls: kill.calls };
}

async function collect(handle, opts = {}) {
  const events = [];
  for await (const event of handle.events(new AbortController().signal, {
    pollInterval: 2,
    ...opts,
  })) {
    events.push(event);
  }
  return events;
}

async function waitUntil(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(5);
  }
  return Boolean(predicate());
}

// B′ 根修（2026-10-10）夹具形状 = live 探针实证（.dev/bprime-evidence/）：
// 消息带 info:{id, role}，assistant 另带 info.parentID 指向其宿主 user 消息
// （=完成判据的轮次锚点）；parts 带 id + messageID（宿主回指）。身份经模块级
// 序列生成；assistantMsg/stepStartMsg 的 parent 默认挂最近一条 userMsg
// （__lastUserId）；需要错 parent/无 id 的反例（⑨k/⑨l）手写 info 覆盖。
let __fixtureSeq = 0;
let __lastUserId = null;
const fixtureId = (pfx) => `${pfx}_fx_${String(++__fixtureSeq).padStart(4, "0")}`;
const userMsg = (text) => {
  const id = fixtureId("msg");
  __lastUserId = id;
  return { role: "user", info: { id, role: "user" }, parts: [{ type: "text", text, id: fixtureId("part"), messageID: id }] };
};
// 一步（= 一次模型请求）的用量。
const STEP_TOKENS = { input: 60, output: 30 };

const assistantMsg = (text, reason = "stop") => {
  const id = fixtureId("msg");
  return {
    role: "assistant",
    info: { id, role: "assistant", ...(__lastUserId !== null ? { parentID: __lastUserId } : {}) },
    parts: [
      { type: "text", text, id: fixtureId("part"), messageID: id },
      { type: "step-finish", reason, tokens: STEP_TOKENS, id: fixtureId("part"), messageID: id },
    ],
  };
};
// 步开始 part（本轮 live 实测形状：GLM-5.3 工具任务产出顺序 echo → step-start →
// 步间 reasoning 静默 → step-finish，run_20261001203009794bb6add 时间线）。完成
// 判定只认末位 step-finish，其余 part 类型一律按「新 part 进展」计（zcode.js
// _streamEvents）——step-start 正是该语义的实测载体。
const stepStartMsg = () => {
  const id = fixtureId("msg");
  return {
    role: "assistant",
    info: { id, role: "assistant", ...(__lastUserId !== null ? { parentID: __lastUserId } : {}) },
    parts: [{ type: "step-start", id: fixtureId("part"), messageID: id }],
  };
};
// 手写字面量夹具的一次性身份注入（按书写顺序：首条 user 为锚点宿主、assistant
// 挂最近 user；显式 info 字段最后合入——反例用例可用手写 info 覆盖默认身份）。
const withIdentity = (messages) => {
  let lastUser = null;
  return messages.map((m) => {
    const id = fixtureId("msg");
    const role = m?.info?.role ?? m?.role ?? null;
    if (role === "user") lastUser = id;
    const info = {
      id,
      role,
      ...(role === "assistant" && lastUser !== null ? { parentID: lastUser } : {}),
      ...(m?.info ?? {}),
    };
    const parts = (m?.parts ?? []).map((p) => ({ id: fixtureId("part"), messageID: id, ...p }));
    return { ...m, info, parts };
  });
};
// 内联 parts 字面量的 assistant 消息（parent 挂最近 userMsg——与 assistantMsg 同语义，
// parts 可任意组合）。
const assistantPartsMsg = (parts) => {
  const id = fixtureId("msg");
  return {
    role: "assistant",
    info: { id, role: "assistant", ...(__lastUserId !== null ? { parentID: __lastUserId } : {}) },
    parts: parts.map((p) => ({ id: fixtureId("part"), messageID: id, ...p })),
  };
};

// 上游 zod 结果 schema 的最小复刻（bundle 核证 zcode.cjs:72，第三轮 auditor #5）
// ——只复刻"必填字段在场/枚举成员"这一层校验（上游 resolveClientRequest 对 client
// 应答做 resultSchema.parse，zcode.cjs:15262——空对象对带必填字段的方法 = 校验失败）：
const UPSTREAM_RESULT_VALIDATORS = {
  // pGt：nativeSearchEnhancementsEnabled (boolean) 必填，其余字段有缺省。
  "session/requestRuntimePreferences": (r) => typeof r?.nativeSearchEnhancementsEnabled === "boolean",
  // CYe：action ∈ {accept,decline,cancel} 必填（content/reason 可选）。
  "interaction/requestUserInput": (r) => ["accept", "decline", "cancel"].includes(r?.action),
  // JL/jZe：decision ∈ {allow,deny,escalate,modify} 必填（reason 可选）。
  "interaction/requestPermission": (r) => ["allow", "deny", "escalate", "modify"].includes(r?.decision),
  // DGt 判别联合 headersApplied=false 臂（errorMessage 可选）。
  "interaction/requestProviderRuntimeHeaders": (r) => r?.headersApplied === false,
  // OGt 判别联合 ok=false 臂：reason **必填** ∈ PHt 枚举（裸 {ok:false} 过不了）。
  "interaction/requestOfficialMcpAuthHeaders": (r) => r?.ok === false
    && ["official_auth_unavailable", "official_auth_plan_required", "official_mcp_origin_untrusted"].includes(r?.reason),
};

// ===== ① 信封与应答器 =====

test("zcode ①: 请求信封无 jsonrpc（{id, method, params}），server 请求应答器就绪于握手期", async () => {
  const { peer, child } = await runScenario({
    peerOptions: {
      serverProbeDuringCreate: true,
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("answer")]),
    },
  });
  // create 期间上游发的两个 server→client 请求都被应答（不应答则 session/create
  // 15s 超时——live 实测）。
  assert.ok(
    await waitUntil(() => peer.clientFrames.some((f) => f.id === 9001 && f.result)),
    "requestRuntimePreferences 被应答",
  );
  // 信封纪律：backend 发出的全部请求帧不带 jsonrpc 字段（上游 zod 拒收——live 实测）。
  const requests = peer.clientFrames.filter((f) => typeof f.method === "string");
  assert.ok(requests.length >= 5, "create/setModel/setMode/send(基线 messages) 至少 5 帧");
  for (const frame of requests) {
    assert.equal(Object.hasOwn(frame, "jsonrpc"), false, "请求帧绝不带 jsonrpc 字段");
    assert.equal(typeof frame.id, "number");
    assert.equal(typeof frame.params, "object");
  }
  // 通知（无 id）被忽略：不致崩溃、不影响完成判定。
  peer.notify("startup", {});
  child.kill();
});

// ===== ①b 应答器逐方法 schema 合法拒绝（auditor #5：绝不自动授权）=====

test("zcode ①b: server 请求逐方法应答 schema 合法拒绝——必填字段在场、枚举成员合法、未知方法显式 -32601", async () => {
  const { peer, child, handle } = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("answer")]) },
  });
  // 逐方法发难（handshake 后、终态前——应答器全程在位）。9001/9002 的握手期
  // 就绪由 ① 的 serverProbeDuringCreate 证；这里五个在册方法 + 一个未知方法齐发。
  peer.serverRequest(9001, "session/requestRuntimePreferences", {});
  peer.serverRequest(9002, "interaction/requestOfficialMcpAuthHeaders", {});
  peer.serverRequest(9003, "interaction/requestUserInput", { prompt: "approve?" });
  peer.serverRequest(9004, "interaction/requestPermission", { toolName: "Bash" });
  peer.serverRequest(9005, "interaction/requestProviderRuntimeHeaders", {});
  peer.serverRequest(9006, "automation/create", { prompt: "cron" });
  const answered = await waitUntil(
    () => [9001, 9002, 9003, 9004, 9005, 9006].every(
      (id) => peer.clientFrames.some((f) => f.id === id && (f.result !== undefined || f.error !== undefined)),
    ),
    2000,
  );
  assert.ok(answered, "六个 server 请求全部被应答（不留悬挂的服务端等待）");
  const answerOf = (id) => peer.clientFrames.find((f) => f.id === id);
  // 模拟上游校验：必填字段在场（UPSTREAM_RESULT_VALIDATORS = bundle schema 复刻）。
  for (const [method, id] of [
    ["session/requestRuntimePreferences", 9001],
    ["interaction/requestUserInput", 9003],
    ["interaction/requestPermission", 9004],
    ["interaction/requestProviderRuntimeHeaders", 9005],
  ]) {
    const answer = answerOf(id);
    assert.ok(answer, `${method} 被应答`);
    assert.equal(answer.error, undefined, `${method} 应答是 result 而非错误帧`);
    assert.ok(
      UPSTREAM_RESULT_VALIDATORS[method](answer.result),
      `${method} 应答过上游 schema 复刻校验（必填字段在场）：${JSON.stringify(answer.result)}`,
    );
  }
  // 语义钉：输入/权限类是**显式拒绝**——绝不自动授权。
  assert.equal(answerOf(9003).result.action, "decline", "requestUserInput → decline（无输入可用）");
  assert.equal(answerOf(9004).result.decision, "deny", "requestPermission → deny（绝不自动授权）");
  // official MCP auth：ok:false 且 reason 是 PHt 枚举成员（必填——裸 {ok:false} 过不了 OGt）。
  assert.equal(answerOf(9002).result.ok, false);
  assert.equal(answerOf(9002).result.reason, "official_auth_unavailable");
  assert.ok(
    UPSTREAM_RESULT_VALIDATORS["interaction/requestOfficialMcpAuthHeaders"](answerOf(9002).result),
    "requestOfficialMcpAuthHeaders 应答过 OGt 复刻校验",
  );
  // 未知方法（automation/create）：显式 -32601 错误帧（协议合法的 client 拒绝），
  // 绝不猜 result schema（空对象 result 会撞上未知 schema 的必填字段）。
  const unknown = answerOf(9006);
  assert.equal(unknown.error?.code, -32601, "未知 server 请求 → 显式 -32601 错误帧");
  assert.equal(unknown.result, undefined, "未知方法绝不猜 result");
  await collect(handle);
  child.kill();
});

// ===== ② create→setModel→setMode→send 请求形状 + spawn argv =====

test("zcode ②: spawn argv = node <zcode.cjs> app-server；create/setModel/setMode/send 请求形状逐字段", async () => {
  const agent = makeAgent({ reasoning: { effort: "high" } });
  const { peer, spawnCalls, handle, child } = await runScenario({
    agent,
    task: { prompt: "do the task", roleContract: "ROLE CONTRACT" },
    peerOptions: { messages: (n) => (n <= 1 ? [] : [userMsg("ROLE CONTRACT" + ZCODE_ROLE_TASK_SEPARATOR + "do the task"), assistantMsg("answer")]) },
  });
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].binary, process.execPath, "zcode.cjs 是 node 脚本——必须经 node 入口跑");
  assert.deepEqual(spawnCalls[0].args, [agent.binary, "app-server"]);
  assert.equal(spawnCalls[0].opts.cwd, agent.cwd, "进程式家族：cwd = agent.cwd");
  assert.equal(spawnCalls[0].opts.env.WAO_TARGET_CWD, agent.cwd);

  const create = peer.framesOf("session/create")[0];
  assert.deepEqual(
    create.params,
    { workspace: { workspacePath: agent.cwd, workspaceKey: "wao-coder_zcode" }, toolDenylist: ZCODE_TOOL_DENYLIST },
    "workspace 三元组 + toolDenylist（Skill 工具按次拒掉——worker 不带使用者个人技能）",
  );
  const setModel = peer.framesOf("session/setModel")[0];
  assert.deepEqual(
    setModel.params,
    {
      sessionId: SESSION_ID,
      model: { providerId: "bigmodel-api", modelId: "GLM-5.3", options: { reasoningLevel: "high" } },
    },
    "ref 拆分直传 + effort→options.reasoningLevel（live 验证形状）",
  );
  // 权限模式帧（scorecard 写拦截修复 run_20261001213724000cy1b3a）：app-server 的
  // session/create 默认 build（写需许可），无人值守 worker 必须在提交前放开——
  // mode 固定 "yolo"（CLI -p 的 help 默认同款；枚举 = plan|build|edit|yolo|auto，
  // bundle schema $j）。
  const setMode = peer.framesOf("session/setMode")[0];
  assert.deepEqual(
    setMode.params,
    { sessionId: SESSION_ID, mode: "yolo" },
    "setMode 帧形状：提交前放开写许可（对齐其它席位 --dangerously-skip-permissions / permission_mode:\"auto\" 姿态）",
  );
  const indexOf = (method) => peer.clientFrames.findIndex((f) => f.method === method);
  assert.ok(indexOf("session/create") < indexOf("session/setModel"), "create 先于 setModel");
  assert.ok(indexOf("session/setModel") < indexOf("session/setMode"), "setModel 先于 setMode");
  assert.ok(indexOf("session/setMode") < indexOf("session/send"), "setMode 先于 send——次序固定 create→setModel→setMode→send");
  const sent = peer.framesOf("session/send")[0];
  assert.deepEqual(
    sent.params,
    { sessionId: SESSION_ID, content: "ROLE CONTRACT" + ZCODE_ROLE_TASK_SEPARATOR + "do the task" },
    "角色合同拼前缀恰好一次（prompt 级通道）",
  );
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

test("zcode ②b: effort 缺省不传 options（部分模型缺 reasoningLevel 才报错——配了才发）", async () => {
  const { peer, handle, child } = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("answer")]) },
  });
  const setModel = peer.framesOf("session/setModel")[0];
  assert.deepEqual(
    setModel.params.model,
    { providerId: "bigmodel-api", modelId: "GLM-5.3" },
    "无 options 键",
  );
  await collect(handle);
  child.kill();
});

// worker 不带使用者的个人技能（2026-12-20）：create 与 resume 两处的 toolDenylist
// 必须共用 ZCODE_TOOL_DENYLIST 单一常量——复制字面量会造第二份会漂的值
// （codexSandbox 的源级钉同款纪律）。
test("zcode 源级钉：create 与 resume 的 toolDenylist 来自 ZCODE_TOOL_DENYLIST 单一常量", () => {
  const src = readFileSync(new URL("../../src/backends/zcode.js", import.meta.url), "utf8");
  assert.equal((src.match(/toolDenylist: ZCODE_TOOL_DENYLIST/g) ?? []).length, 2,
    "恰两处引用（session/create 与 session/resume）");
  assert.equal((src.match(/toolDenylist: \[/g) ?? []).length, 0,
    "不出现裸写字面量的第二份值");
  assert.deepEqual(ZCODE_TOOL_DENYLIST, ["Skill"], "常量形状冻结");
});

test("zcode ②c: setModel 上游 zod 教学错误如实透传（code/data.name/message 固定形状）；失败清理走注入 killFn", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  fakeZcodePeer(child, {
    setModelError: { code: -32001, data: { name: "ZodError" }, message: "Reasoning level is required" },
  });
  await assert.rejects(
    () => backend.spawn(makeAgent(), { prompt: "x" }),
    /zcode session\/setModel failed \(code -32001, ZodError\): Reasoning level is required/,
  );
  // #3：失败清理路径的击杀必须是注入 fake（v2 此处漏注 killFn——默认 killFn 会在
  // 测试里真跑 taskkill）。
  assert.equal(kill.calls.length, 1, "半握手进程经注入 killFn 回收");
});

// 权限模式 fail-closed（delta 认证 scorecard 修复 run_20261001213724000cy1b3a）：
// setMode 失败 = 固定错误拒绝派发——app-server 默认 build（写需许可），权限没放开
// 比派发失败更危险，绝不带病做基线快照/送 prompt。
test("zcode ②d: setMode 失败 → fail-closed 拒绝派发（固定错误），零基线快照/零 send；清理走注入 killFn", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const peer = fakeZcodePeer(child, {
    setModeError: { code: -32602, data: { name: "ProtocolRequestError" }, message: "invalid enum value" },
  });
  await assert.rejects(
    () => backend.spawn(makeAgent(), { prompt: "x" }),
    /zcode dispatch refused: session\/setMode did not succeed .*fail-closed/,
    "固定错误前缀 + 有界上游明细（abort 失败腿同款诚实措辞）",
  );
  assert.equal(peer.framesOf("session/messages").length, 0, "绝不带病做基线快照");
  assert.equal(peer.framesOf("session/send").length, 0, "权限未确认放开：绝不 send");
  assert.equal(kill.calls.length, 1, "半握手进程经注入 killFn 回收");
});

// ===== ③ 模型 ref 拆分 + policy 拒绝分支 =====

test("zcode ②e: resolveInvocationPrefix → node 入口前缀（runtimeIdentity 探测消费）；binary 缺失拒绝", async () => {
  const kill = fakeKill();
  const backend = new ZcodeBackend({ killFn: kill.killFn });
  const agent = makeAgent({});
  const prefix = await backend.resolveInvocationPrefix(agent);
  assert.equal(prefix.binary, process.execPath, "zcode.cjs 是 node 脚本——与 spawn argv 一致，必须经 node 入口");
  assert.deepEqual(prefix.args, [agent.binary]);
  await assert.rejects(
    () => backend.resolveInvocationPrefix({ ...agent, binary: "" }),
    /zcode backend requires agent\.binary/,
  );
  // 含空格路径：前缀只承载字符串（引用/转义在 compileInvocation 层），逐字保留。
  const spaced = await backend.resolveInvocationPrefix(
    makeAgent({ binary: "C:/Program Files (x86)/ZCode/resources/glm/zcode.cjs" }),
  );
  assert.deepEqual(spaced.args, ["C:/Program Files (x86)/ZCode/resources/glm/zcode.cjs"]);
});

test("zcode ③: splitZcodeModelRef 恰好一个 '/' 且两段非空", () => {
  assert.deepEqual(splitZcodeModelRef("bigmodel-api/GLM-5.3"), { providerId: "bigmodel-api", modelId: "GLM-5.3" });
  assert.deepEqual(splitZcodeModelRef("bigmodel-api/GLM-5.3-Flash"), { providerId: "bigmodel-api", modelId: "GLM-5.3-Flash" });
  for (const bad of ["GLM-5.3", "", null, undefined, "a/b/c", "/b", "a/", 42]) {
    assert.equal(splitZcodeModelRef(bad), null, `非 ref 形状必须 null：${String(bad)}`);
  }
});

test("zcode ③b: validateAgentPolicy 全拒绝分支 + 通过分支", () => {
  // #3：纯 policy 判定不经 kill 路径，killFn 仍照注入（守卫 ⑪ 钉全部构造处）。
  const backend = new ZcodeBackend({ killFn: fakeKill().killFn });
  assert.doesNotThrow(() => backend.validateAgentPolicy(makeAgent()));
  assert.doesNotThrow(() => backend.validateAgentPolicy(makeAgent({ reasoning: { effort: "max" } })));
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ model: undefined })), /native ref shape/);
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ model: { id: "GLM-5.3" } })), /native ref shape/);
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ model: { id: "a/b/c" } })), /native ref shape/);
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ model: { id: "bigmodel-api/GLM-5.3", contextWindow: 1000000 } })), /contextWindow/);
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ model: { id: "bigmodel-api/GLM-5.3", providerID: "x" } })), /providerID\/model.variant/);
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ args: ["--yolo"] })), /agent\.args/);
  assert.throws(() => backend.validateAgentPolicy(makeAgent({ prependArgs: ["x.js"] })), /prependArgs/);
});

test("zcode ③c: 能力快照与类声明一致（能力轴闭集）", () => {
  assert.ok(backendFor({ backend: "zcode" }) instanceof ZcodeBackend);
  assert.deepEqual(
    backendCapabilitySnapshot({ backend: "zcode" }),
    {
      supportsRoleContract: true,
      supportsSessionReuse: true,
      supportsInFlightCorrection: false,
      replayByRespawn: true,
      reportsTokenUsage: true,
      reportsCommandExitCode: false,
      enforcesWriteSandbox: false,
    },
  );
});

// ===== ④ 完成判定（step-finish stop / error）与发射序列 =====

test("zcode ④: step-finish(stop) → user echo + assistant text + metrics + done(completed)", async () => {
  const { peer, handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1
        ? []
        : [userMsg("do the task"), assistantMsg("chunk one "), assistantPartsMsg([{ type: "text", text: "chunk two" }, { type: "step-finish", reason: "stop", tokens: { total: 250, input: 240, output: 10, reasoning: 3, cache: { read: 200, write: 0 } } }])]),
    },
  });
  const events = await collect(handle);
  const messages = events.filter((e) => e.kind === "message");
  assert.equal(messages.length, 3);
  assert.equal(messages[0].role, "user");
  assert.equal(messages[0].parts[0].text, "do the task", "user echo = 发送的 content 原文");
  assert.equal(messages[1].role, "assistant");
  assert.equal(messages[1].parts[0].text, "chunk one ", "跨消息：一条 assistant 消息一段（§2.2：每段发言一个事件）");
  assert.equal(messages[2].role, "assistant");
  assert.equal(messages[2].parts[0].text, "chunk two", "最后一条 assistant message 即回答");
  const metrics = events.filter((e) => e.kind === "metrics");
  assert.equal(metrics.length, 1);
  assert.deepEqual(
    metrics[0].tokens,
    { input: 100, output: 40, reasoning: 3, cacheRead: 200, cacheWrite: 0 },
    "各步求和；上游 input 含缓存命中，记录时减掉",
  );
  assert.deepEqual(metrics[0].firstRequest, { input: 60, cacheRead: 0 }, "首个请求 = 本轮第一个 step-finish");
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "completed");
  child.kill();
});

test("zcode ④a（第 325 批复核）: step-finish 缺 cache.read 或显式报 0 时均按 0 计（保持原行为）", async () => {
  for (const stepTokens of [STEP_TOKENS, { input: 60, output: 30, cache: { read: 0, write: 0 } }]) {
    const scenario = await runScenario({
      peerOptions: {
        messages: (n) => (n <= 1
          ? []
          : [userMsg("do the task"), assistantPartsMsg([{ type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: stepTokens }])]),
      },
    });
    const m = (await collect(scenario.handle)).find((e) => e.kind === "metrics");
    assert.deepEqual(m.tokens, { input: 60, output: 30, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    assert.deepEqual(m.firstRequest, { input: 60, cacheRead: 0 });
    scenario.child.kill();
  }
});

test("zcode ④b: 中间 step-finish(非 stop|error) 不算完成；step-finish(error) → done(failed)", async () => {
  // 轮内多 step：中间 step-finish（如 tool 轮）reason 不在闭集 → 继续等。
  const progressing = (n) => {
    if (n <= 1) return [];
    if (n === 2) return [userMsg("do the task"), assistantPartsMsg([{ type: "text", text: "partial" }, { type: "step-finish", reason: "tool-use", tokens: STEP_TOKENS }])];
    return [
      userMsg("do the task"),
      assistantPartsMsg([{ type: "text", text: "partial" }, { type: "step-finish", reason: "tool-use", tokens: STEP_TOKENS }]),
      assistantMsg("final", "stop"),
    ];
  };
  const { handle, child } = await runScenario({ peerOptions: { messages: progressing } });
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant.length, 2, "中间步的 partial 与最终回答分段各一条");
  assert.equal(assistant.at(-1).parts[0].text, "final", "最后一条 assistant message 即回答");
  child.kill();

  // step-finish(error) → done(failed)（固定文案——该 part 未实证携带错误明细）。
  const failed = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("boom", "error")]) },
  });
  const failedEvents = await collect(failed.handle);
  const done = failedEvents.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /step-finish reason error/);
  assert.equal(failedEvents.filter((e) => e.kind === "message" && e.role === "assistant").length, 0, "失败轮零 assistant 投影");
  failed.child.kill();
});

// ===== ④c-④g tool part 证据投影（2026-10-01 补齐——delta 认证证据链，kimi-web
// F2 同族：模型真写了文件但 WAO 无 file_written 事件，hasEvidence 误红）。tool
// part 形状 = bundle zod schema（zcode.cjs:72 qZe/nor）的最小复刻——测试驱动与
// src/backends/zcode.js 投影实现的同一形状依据（详见该函数注释）。=====

// bundle qZe tool 臂 + nor state 联合的形状复刻（.strict() 字段集）：
// {partId, sessionId, messageId, type:"tool", callId, tool, state:{status, input, …}}。
// 身份键用 3.17 线上的 id / messageID，callId 用 schema 拼写（3.17 线上实为 callID，
// 3.18 线上才是 callId）——有意混用，覆盖面见 to318 用例。
// B′ 根修（2026-10-10 探针实证 live 形状）：part 身份键 = id（part_*）；同一
// 逻辑工具调用的状态翻转（running→completed）跨拍【同 id】——身份台账据此去重。
const toolPart = ({ callId, tool, status, input, output, error, raw }) => ({
  id: `part_${callId}`,
  sessionID: SESSION_ID,
  messageID: "msg_tool_1",
  type: "tool",
  callId,
  tool,
  state: status === "completed"
    ? { status, input, output, title: "done", metadata: {}, startedAt: 1, completedAt: 2 }
    : status === "error"
      ? { status, input, error, metadata: {}, startedAt: 1, completedAt: 2 }
      : status === "running"
        ? { status, input, title: "running", startedAt: 1 }
        : { status, input, raw: raw ?? "" },
});

test("zcode ④c: completed 轮 tool(write) part → file_written + tool_result，证据先于 user echo/assistant 文本（F2 同族补齐）", async () => {
  const writePart = toolPart({
    callId: "call_wao_cert_coder_hq_muq3vm7a",
    tool: "Write",
    status: "completed",
    input: { file_path: "D:/wao-test/zcode-ws/out/wao_cert_coder_hq_muq3vm7a.txt", content: "payload" },
    output: "Created file D:/wao-test/zcode-ws/out/wao_cert_coder_hq_muq3vm7a.txt",
  });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        // live 形状：tool part 与 text part 同轮混排（tool → text → step-finish，
        // 完成判据要求 step-finish 收尾）——证据先行与 part 排布位置无关。
        assistantPartsMsg([writePart, { type: "text", text: "wrote the probe file" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events = await collect(handle);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["file_written", "tool_result", "message", "message", "metrics", "done"],
    "顺序锁死：tool part 证据（file_written + tool_result）→ user echo → assistant text → metrics → done",
  );
  // bundle schema：Write input.file_path "must be absolute, not relative"——绝对路径
  // 原样透传（控制面 containment 求值用词法+realpath，投影层不改写）。
  assert.deepEqual(events[0], {
    kind: "file_written",
    path: "D:/wao-test/zcode-ws/out/wao_cert_coder_hq_muq3vm7a.txt",
  });
  assert.deepEqual(events[1], {
    kind: "tool_result",
    tool: "call_wao_cert_coder_hq_muq3vm7a",
    output: "Created file D:/wao-test/zcode-ws/out/wao_cert_coder_hq_muq3vm7a.txt",
    isError: false,
  });
  // 消息投影不变：回显剔除 + text 拼接只认 type:"text"（tool part 不入文本）。
  assert.equal(events[2].role, "user");
  assert.deepEqual(events[2].parts, [{ type: "text", text: "do the task" }]);
  assert.equal(events[3].role, "assistant");
  assert.deepEqual(events[3].parts, [{ type: "text", text: "wrote the probe file" }]);
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

// ===== ④d 分段发言（§2.2 约定，决定 0128）：一条 assistant 消息（一步）一段 =====

test("zcode ④d: 工具调用之间的叙述与最终回答分段各发一条 assistant message——一条消息一段、换了消息才是新段；最后一条即回答", async () => {
  const bashOne = toolPart({
    callId: "call_seg_one", tool: "Bash", status: "completed",
    input: { command: "echo one" }, output: "one\n",
  });
  const bashTwo = toolPart({
    callId: "call_seg_two", tool: "Bash", status: "completed",
    input: { command: "echo two" }, output: "two\n",
  });
  const { handle, child } = await runScenario({
    peerOptions: {
      // 形状对齐 3.19.1 实录（test/fixtures/zcode-3.19.1/README.md）：每条 assistant
      // 消息是一步（step-start、至多一个 text、若干 tool、step-finish），叙述在带
      // 工具调用的步，回答在最后不调工具的步。
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([
          { type: "step-start" },
          { type: "text", text: "narration before the first tool" },
          bashOne,
          { type: "step-finish", reason: "tool-calls", tokens: STEP_TOKENS },
        ]),
        assistantPartsMsg([
          { type: "step-start" },
          { type: "text", text: "narration between the tools" },
          bashTwo,
          { type: "step-finish", reason: "tool-calls", tokens: STEP_TOKENS },
        ]),
        assistantPartsMsg([
          { type: "step-start" },
          { type: "text", text: "VERDICT: OK" },
          { type: "step-finish", reason: "stop", tokens: STEP_TOKENS },
        ]),
      ]),
    },
  });
  const events = await collect(handle);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["command", "tool_result", "command", "tool_result",
      "message", "message", "message", "message", "metrics", "done"],
    "证据先行 → user echo → 每步一条 assistant message → metrics → done",
  );
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.deepEqual(assistant.map((e) => e.parts[0].text), [
    "narration before the first tool",
    "narration between the tools",
    "VERDICT: OK",
  ], "一条 assistant 消息一段（决定 0128），换了消息才是新段");
  assert.ok(assistant.at(-1).parts[0].text.startsWith("VERDICT: OK"), "最后一条 assistant message 即回答（§2.2 约定）");
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

// 会审 sol 复现（第 130 批必改①）：同一条 assistant 消息里 text → reasoning → text，
// 旧"隔了非 text part 就切"会发两条，最终读取只剩 Q2——一条消息一段后基线行为保留。

test("zcode ④f: 同一条 assistant 消息的多个 text part（含被 reasoning / tool 隔开的）首尾相接成一段——最终读取保留全部", async () => {
  const bash = toolPart({
    callId: "call_intra", tool: "Bash", status: "completed",
    input: { command: "echo x" }, output: "x\n",
  });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("answer two questions in one message"),
        assistantPartsMsg([
          { type: "text", text: "Q1: OK\n" },
          { type: "reasoning", text: "(between the two answers)" },
          { type: "text", text: "Q2: OK" },
          bash,
          { type: "text", text: "Q3: OK" },
          { type: "step-finish", reason: "stop", tokens: STEP_TOKENS },
        ]),
      ]),
    },
  });
  const events = await collect(handle);
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant.length, 1, "一条 assistant 消息就是一段（决定 0128）");
  assert.equal(assistant[0].parts[0].text, "Q1: OK\nQ2: OKQ3: OK", "消息内全部 text parts 按顺序首尾相接（与基线同一消息内的拼法相同）");
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

// ===== ④e 真实夹具（zcode 3.19.1，第 130 批）：叙述步与最终回答的分段切分 =====

test("zcode ④e: 3.19.1 实测 session/messages——每条带 text 的 assistant 步各出一条事件、顺序一致，最后一条以“全部通过。最终报告”开头", async () => {
  // 夹具 = 真实 glm-pro 运行的一个轮，形状实录见 test/fixtures/zcode-3.19.1/README.md
  // （每条 assistant 消息一步、至多一个 text part、叙述在带工具调用的步、回答在最后
  // 不调工具的步）。服务形状只做一处调整：去掉夹具里那条中途 user 消息——实录里它
  // 是 ZCode 在一轮中途插入的 user 角色消息（截断提示、"用户很久没听到你"之类的
  // 提醒），WAO 生产路径按 parent 锚点切片不受它影响；但锚点解析对多条无回显 user
  // 按歧义续等，单轮收口路径要求锚点唯一，测试因此去掉它。assistant 步原样。
  const fixture = JSON.parse(readFileSync(
    new URL("../fixtures/zcode-3.19.1/narration-turn-messages.json", import.meta.url), "utf8",
  ));
  let seenUser = false;
  const turn = fixture.messages.filter((m) => {
    if (m?.info?.role !== "user") return true;
    if (seenUser) return false;
    seenUser = true;
    return true;
  });
  const { handle, child } = await runScenario({
    task: { prompt: "narrate as you go, then report" },
    peerOptions: { messages: (n) => (n <= 1 ? [] : turn) },
  });
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed");
  const expected = fixture.messages
    .filter((m) => m?.info?.role === "assistant")
    .flatMap((m) => (m.parts ?? []).filter((p) => p?.type === "text").map((p) => p.text));
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.deepEqual(
    assistant.map((e) => e.parts[0].text),
    expected,
    "每条带 text 的 assistant 步各一条事件，顺序与文本和夹具一致（3.18 拼写 messageId/parentMessageId）",
  );
  assert.ok(assistant.at(-1).parts[0].text.startsWith("全部通过。最终报告"), "最后一条 assistant message 即回答");
  assert.ok(!JSON.stringify(assistant).includes("narrate as you go, then report"), "用户提示不进 assistant 事件");
  const echo = events.find((e) => e.kind === "message" && e.role === "user");
  assert.equal(echo.parts[0].text, "narrate as you go, then report", "user echo 是发送的 prompt 原文");
  child.kill();
});

// ZCode 3.18.0 的身份拼写（实测 2026-11-11）：消息 info.messageId / info.parentMessageId，
// part partId / messageId / sessionId。把既有夹具改写成这套拼写，旧拼写字段一并去掉。
const to318 = (messages) => messages.map((m) => {
  const { id, parentID, sessionID, ...info } = m.info ?? {};
  return {
    ...m,
    info: {
      ...info,
      ...(id !== undefined ? { messageId: id } : {}),
      ...(parentID !== undefined ? { parentMessageId: parentID } : {}),
      ...(sessionID !== undefined ? { sessionId: sessionID } : {}),
    },
    parts: (m.parts ?? []).map(({ id: partId, messageID, sessionID: partSession, ...part }) => ({
      ...part,
      ...(partId !== undefined ? { partId } : {}),
      ...(messageID !== undefined ? { messageId: messageID } : {}),
      ...(partSession !== undefined ? { sessionId: partSession } : {}),
    })),
  };
});

test("zcode 3.18 拼写：messageId/parentMessageId 与 partId 下完成判据与工具证据照常", async () => {
  const writePart = toolPart({
    callId: "call_wao_318_write",
    tool: "Write",
    status: "completed",
    input: { file_path: "D:/wao-test/zcode-ws/out/wao_318.txt", content: "payload" },
    output: "Created file D:/wao-test/zcode-ws/out/wao_318.txt",
  });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : to318([
        userMsg("do the task"),
        assistantPartsMsg([writePart, { type: "text", text: "wrote the file" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ])),
    },
  });
  const events = await collect(handle);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["file_written", "tool_result", "message", "message", "metrics", "done"],
    "3.18 拼写下事件序列与 3.17 相同：证据 → user echo → assistant 文本 → metrics → done",
  );
  assert.deepEqual(events[0], { kind: "file_written", path: "D:/wao-test/zcode-ws/out/wao_318.txt" });
  assert.equal(events[1].tool, "call_wao_318_write", "3.18 的 callId 进 tool_result");
  assert.equal(events[3].parts[0].text, "wrote the file");
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

test("zcode 3.18 拼写：resume 历史只带 messageId 也认，不按缺身份拒派发", async () => {
  const prior = "sess_prior_run_318";
  const history = to318(RESUME_HISTORY);
  const { handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: prior },
    peerOptions: {
      messages: (n) => (n <= 1 ? history : [...history, ...to318([userMsg("continue"), assistantMsg("answer")])]),
    },
  });
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant[0].parts[0].text, "answer", "只投影本轮 answer——历史不重放");
  child.kill();
});

test("zcode 3.18 拼写：parentMessageId 错挂旧轮 → 不构成完成，停滞门有界收口（⑨k 的 3.18 版）", async () => {
  const history = [userMsg("old question"), assistantMsg("old answer")];
  const u1 = userMsg("continue");
  const aWrong = assistantMsg("stale reply");
  aWrong.info.parentID = history[0].info.id;
  const steady = to318([...history, u1, aWrong]);
  const history318 = to318(history);
  let fakeNow = 1_000;
  const { handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_318" },
    peerOptions: { messages: (n) => (n <= 1 ? history318 : steady) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "failed", "parent 不匹配的新 assistant 绝不构成完成");
  assert.match(events.at(-1).error, /turn stalled/);
  assert.equal(events.filter((e) => e.kind === "message").length, 0);
  child.kill();
});

test("zcode 两种拼写同时在场且不一致 → 按缺身份处理：resume 历史派发前拒绝", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const history = [userMsg("old question"), assistantMsg("old answer")];
  history[0].info.messageId = "msg_conflicting";
  const peer = fakeZcodePeer(child, { messages: () => history });
  await assert.rejects(
    () => backend.spawn(makeAgent(), { prompt: "x", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" }),
    /lacks message identity \(info\.id \/ info\.messageId\)/,
    "id 与 messageId 不一致不猜，按缺身份拒派发",
  );
  assert.equal(peer.framesOf("session/send").length, 0, "零发送、零 token");
});

test("zcode 两种拼写不一致：新 assistant 的 parentID 与 parentMessageId 不同 → 不构成完成，停滞门有界收口", async () => {
  const u1 = userMsg("do the task");
  const a1 = assistantMsg("done");
  a1.info.parentMessageId = "msg_conflicting_parent";
  let fakeNow = 1_000;
  const { handle, child } = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : [u1, a1]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "failed", "parent 两种拼写不一致 = 归属不可解，绝不构成完成");
  assert.match(events.at(-1).error, /turn stalled/);
  child.kill();
});

test("zcode 两种拼写不一致：tool part 的 id 与 partId 不同 → 不进证据台账", async () => {
  const writePart = {
    ...toolPart({
      callId: "call_conflict",
      tool: "Write",
      status: "completed",
      input: { file_path: "D:/wao-test/zcode-ws/out/conflict.txt", content: "x" },
      output: "Created file",
    }),
    partId: "part_conflicting",
  };
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([writePart, { type: "text", text: "wrote it" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed", "消息身份完好，轮次照常完成");
  assert.equal(events.filter((e) => e.kind === "file_written").length, 0, "part 身份不一致不猜，证据不入台账");
  assert.equal(events.filter((e) => e.kind === "tool_result").length, 0);
  child.kill();
});

test("zcode ④d: bash part → commandEvent（exitCode 恒省略）；未知工具 → toolUseEvent；error state → tool_result isError:true", async () => {
  const bashDone = toolPart({
    callId: "call_bash_ok",
    tool: "Bash",
    status: "completed",
    input: { command: "node scripts/probe.mjs" },
    output: "probe ok",
  });
  const readDone = toolPart({
    callId: "call_read",
    tool: "Read",
    status: "completed",
    input: { path: "README.md" },
    output: "readme body",
  });
  const bashError = toolPart({
    callId: "call_bash_err",
    tool: "Bash",
    status: "error",
    input: { command: "node scripts/failing.mjs" },
    error: "exit status 1",
  });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([bashDone, readDone, bashError, { type: "text", text: "done" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events = await collect(handle);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["command", "tool_result", "tool_use", "tool_result", "command", "tool_result", "message", "message", "metrics", "done"],
    "逐 part 双事件形状（投影在前、终态结果在后）与 kimi-web 一致",
  );
  // Bash → commandEvent：tool part state schema 无退出码字段（nor 闭集核证），
  // exitCode 恒省略绝不虚构；toolCallId 关联 tool_result。
  assert.deepEqual(events[0], { kind: "command", command: "node scripts/probe.mjs", toolCallId: "call_bash_ok" });
  assert.deepEqual(events[1], { kind: "tool_result", tool: "call_bash_ok", output: "probe ok", isError: false });
  // 非 bash/write 类工具 → toolUseEvent(tool, state.input)。
  assert.deepEqual(events[2], { kind: "tool_use", tool: "Read", input: { path: "README.md" } });
  assert.deepEqual(events[3], { kind: "tool_result", tool: "call_read", output: "readme body", isError: false });
  // error state → 主投影照发 + tool_result isError:true，output 取 error 臂的
  // state.error（bundle nor error 臂形状）。
  assert.deepEqual(events[4], { kind: "command", command: "node scripts/failing.mjs", toolCallId: "call_bash_err" });
  assert.deepEqual(events[5], { kind: "tool_result", tool: "call_bash_err", output: "exit status 1", isError: true });
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

test("zcode ④e: 非终态 status（pending|running）只投影主事件不追加 tool_result；write 帧缺 file_path 不虚构 file_written", async () => {
  // 腿 1：pending/running（nor 闭集前两臂）= 工具已发起未收口——command 在场、
  // tool_result 缺席（闭集内非终态绝不猜成终态，terminal-status 门）。
  const pending = toolPart({ callId: "call_pending", tool: "Bash", status: "pending", input: { command: "node slow.mjs" }, raw: "queued" });
  const running = toolPart({ callId: "call_running", tool: "Bash", status: "running", input: { command: "node slower.mjs" } });
  const leg1 = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([pending, running, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events1 = await collect(leg1.handle);
  assert.deepEqual(
    events1.map((e) => e.kind),
    ["command", "command", "message", "message", "metrics", "done"],
    "非终态 tool part：主投影在场、tool_result 缺席",
  );
  assert.equal(events1.filter((e) => e.kind === "tool_result").length, 0);
  assert.deepEqual(events1[0], { kind: "command", command: "node slow.mjs", toolCallId: "call_pending" });
  assert.deepEqual(events1[1], { kind: "command", command: "node slower.mjs", toolCallId: "call_running" });
  leg1.child.kill();

  // 腿 2：Write 帧 input 缺 file_path → 零 file_written（不虚构）；终态
  // tool_result 仍按 state 投影（逐 part 双事件形状）。
  const noPath = toolPart({
    callId: "call_nopath",
    tool: "Write",
    status: "completed",
    input: { content: "orphan" },
    output: "nothing written",
  });
  const leg2 = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([noPath, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events2 = await collect(leg2.handle);
  assert.deepEqual(
    events2.map((e) => e.kind),
    ["tool_result", "message", "message", "metrics", "done"],
    "无 file_path 的 Write 帧：零 file_written、终态 tool_result 在场",
  );
  assert.deepEqual(events2[0], { kind: "tool_result", tool: "call_nopath", output: "nothing written", isError: false });
  assert.ok(!events2.some((e) => e.kind === "file_written"));
  leg2.child.kill();
});

test("zcode ④f: 纯文本轮 → 零证据事件（保持——投影只认 type:\"tool\" part）", async () => {
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("answer")]),
    },
  });
  const events = await collect(handle);
  assert.deepEqual(
    events.map((e) => e.kind),
    ["message", "message", "metrics", "done"],
    "纯文本轮发射序列不变（user echo → assistant text → metrics → done）",
  );
  assert.ok(
    !events.some((e) => ["command", "file_written", "tool_use", "tool_result"].includes(e.kind)),
    "零证据事件",
  );
  child.kill();
});

test("zcode ④g: completed 轮只有 tool part 无 assistant 文本 → done(failed) 但已发生的工具证据保留（TD-199 双席会审再裁定：事实不随失败丢失）", async () => {
  const writePart = toolPart({
    callId: "call_write_only",
    tool: "Write",
    status: "completed",
    input: { file_path: "D:/wao-test/zcode-ws/out.txt", content: "payload" },
    output: "Created file D:/wao-test/zcode-ws/out.txt",
  });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([writePart, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /without assistant text/);
  // TD-199（2026-10-02 双席会审）：空文本失败不再压掉已发生的工具事实——
  // 证据先落（file_written + tool_result），随后如实 done(failed)、零伪完成。
  // （旧合同"零证据发射"已废弃：真实工具活动不因无文本而消失。）
  assert.deepEqual(
    events.map((e) => e.kind),
    ["file_written", "tool_result", "done"],
    "证据保留 → done(failed)；零 user echo、零 assistant（不伪造完成）",
  );
  child.kill();
});

// ===== ⑤ 发射前非空复检（N1）与 usage 缺席 =====

test("zcode ⑤: completed 轮无 assistant 文本 → done(failed)，绝不伪造完成", async () => {
  // 只有 user 回显 + step-finish(stop)：回显剔除后为空 → N1 收口。
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantPartsMsg([{ type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])]),
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /without assistant text/);
  assert.equal(events.filter((e) => e.kind === "message").length, 0, "零消息发射（含 user echo）");
  child.kill();
});

test("zcode ⑤b: 逐步 tokens 缺席 → 无 metrics 事件（绝不虚构零值通道）", async () => {
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantPartsMsg([{ type: "text", text: "answer" }, { type: "step-finish", reason: "stop", tokens: {} }])]),
    },
  });
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed");
  assert.equal(events.filter((e) => e.kind === "metrics").length, 0);
  child.kill();
});

// ===== ⑥ stalled 兜底 / silentTimeout 分工 =====

test("zcode ⑥: 已有产出后恒无新 part → done(failed, turn stalled)", async () => {
  // 第 3 拍出现 user 回显（进展一次），此后恒不变 → 真停滞由 TD-197① 时间门
  // 有界收口（预算 floor 的数值钉在 ⑥d；本钉只证形状：既有不变量"已有产出后
  // 的真停滞仍有界收口"不变）。假钟 +30s/拍——与 ⑥d/⑥g/⑨k 同款夹具，缺省
  // 真实单调钟会等满 300s floor。
  let fakeNow = 0;
  const { handle, child } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task")]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled/);
  child.kill();
});

test("zcode ⑥b: silentTimeout 在场且零新 part → 只以 silentTimeout 为界（停滞门不抢先）", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  // 补强（2026-10-01 零 part 分相修复；同日第二轮停滞门 8→60 同步本钉）：
  // silentTimeout 放宽到 3000ms，实证收口前已远超 60 拍——停滞门在零 part 阶段
  // 不生效。silentTimeout 是真实时钟：1000ms 时机器一忙每拍超过 16ms 就只剩
  // 58 拍（11-12 全量首轮红、隔离绿，TD-194），3000ms 给到每拍 50ms。
  const events = await collect(handle, { pollInterval: 5, silentTimeout: 3000 });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /silent timeout/, "无 turn 等待的上界是 silentTimeout，不是停滞门");
  assert.ok(peer.polls() > 60, `收口前已过 60 拍（实际 ${peer.polls()} 拍）——停滞门（60 拍）零 part 阶段不抢先`);
  child.kill();
});

// ===== ⑥c-⑥f 分相反例组（2026-10-01 两轮 live 实证）。拍号约定：fake 对端的
// n=1 是 spawn 期基线快照，事件拍从 n=2 起。 =====
//
// ⑥c-⑥e = 零 part 相（GLM-5.3 high reasoning 首 part 延迟 >8s——delta 认证
// scorecard drill run_20261001195259045cle1ft 转录在案；旧形状 8 拍门把正常思考
// 中的轮次杀成 turn stalled）。⑥f = 已有产出后的步间静默相（第二轮诊断
// run_20261001203009794bb6add：GLM-5.3 步间 reasoning 实测 8-14s，8 拍门误杀 →
// 门限 8→60）。

// 反例①：前 11 个事件拍零 part，首 part 第 12 拍才出现（无 silentTimeout）→
// 不被杀、正常完成。
test("zcode ⑥c: 反例①——首 part 第 12 拍才出现（前 11 拍零 part，无 silentTimeout）→ 不被停滞门误杀、正常完成", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 12 ? [] : [userMsg("do the task"), assistantMsg("answer")]),
    },
  });
  const events = await collect(handle, { pollInterval: 2 });
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "completed", "第 12 拍才出首 part 的思考轮正常完成（停滞门在零 part 阶段不生效）");
  assert.ok(!JSON.stringify(events).includes("turn stalled"), "绝不 turn stalled");
  assert.ok(!JSON.stringify(events).includes("thinking budget"), "远未触及思考预算");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant.length, 1);
  assert.equal(assistant[0].parts[0].text, "answer", "正常走完整发射序列");
  // 恰 13 次轮询（基线 + 12 事件拍）——确定性拍号核对。
  assert.equal(peer.polls(), 13);
  child.kill();
});

// 反例②：已有产出后静默满 60 拍 → 仍 done(failed, "turn stalled")；silentTimeout
// 在场也不豁免——宽松只保护零 part 阶段，不保护已有产出后的真停滞。产出形状取
// 本轮 live 实测的步间形状（echo + step-start，run_20261001203009794bb6add 失败
// 时间线的前缀），只是静默永不终结——门必须在第 60 个无进展拍收口。
test("zcode ⑥d (TD-197①): 有 part 后静默段 ≥ 自适应预算（300s floor，恰不紧于旧 60 拍×5s=300s 门）才收口；silentTimeout 在场也不豁免停滞门", async () => {
  // 基线拍 n=1、零 part n=2、n=3 echo+step-start（prime 基线，t=90s），此后恒
  // 不变；假钟 +30s/拍——静默 300s ≥ floor 时收口（无观测 → 预算 = floor）。
  let fakeNow = 0;
  const clock = () => fakeNow;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    silentTimeout: 6_000_000,
    stallClock: clock,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled/, "已有产出后的真停滞仍由停滞门有界收口");
  assert.match(done.error, /adaptive budget/, "TD-197① 自适应预算合同");
  assert.match(done.error, /300000ms floor/, "floor = NO_PROGRESS_FLOOR_MS = 300000（改动须有意识更新本钉）");
  assert.ok(!JSON.stringify(events).includes("silent timeout"), "silentTimeout 不豁免已有产出后的停滞门");
  // 确定性拍号：prime t=90（n=3）→ 静默 30×(n-3) ≥ 300 → n=13 收口。
  assert.equal(peer.polls(), 13);
  child.kill();
});

test("zcode ⑥d TD-197① 自放大存活（2026-10-02 误杀形态回归钉）：先验 120s gap → 预算 360s，320s 静默（旧 300s 门必杀）→ step-finish 正常完成", async () => {
  // 复刻 run_20261002144448432xikf8k 的形态：先验间隙 120s（n=9 处 parts 增长，
  // t=180-60=120s → 预算 = max(300, 3×120)=360s），随后恒静默到 n=25（t=500，
  // 静默 320s > 旧门 300s【旧门在 n=24、静默 300s 即杀】、< 360s 预算）才
  // step-finish → 必须放行完成。假钟 +20s/拍。
  let fakeNow = 0;
  const clock = () => fakeNow;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n === 3) return [userMsg("do the task"), stepStartMsg()];
        // n=9 parts 增长（先验 gap 120s 的进度点）；此后保持 3 parts 恒定
        // （回落会触发快照缩短 fail-closed——那不是本钉的对象）。
        if (n >= 9 && n < 25) return [userMsg("do the task"), stepStartMsg(), stepStartMsg()];
        if (n >= 25) return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
        return [userMsg("do the task"), stepStartMsg()];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: clock,
    onPollTick: () => { fakeNow += 20_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "320s 批间静默（旧门必杀点之后）在 360s 自适应预算下放行到正常完成");
  assert.ok(peer.polls() >= 25);
  child.kill();
});

// ⑥g 流活性证词（2026-10-12，宿主项目反馈 run_20261012102243802j45ncc /
// run_20261012104046786m8kann + 三轮 glm-pro 真机探针）：长思考步在
// session/messages 快照里完全不可见（step-start 之后整步完成才一次性落 part），
// 但 app-server 持续推送 `v4/telemetry/event` kind=stream.chunk 通知帧。停滞门
// 预算击发时取该证词：最近 60s 内有分片 ⇒ 续命；没有 ⇒ 再看进程活动（⑥h）；
// 都没有才判停滞。决定 0067（Owner 2026-10-12）：有生命体征的运行没有任何自动
// 上限，去留由 Lead 决定。夹具：假钟 +30s/拍，prime 在 n=3（t=90s）。
const streamChunk = (sessionId = SESSION_ID, channel = "thought") => [
  "v4/telemetry/event",
  { kind: "stream.chunk", channel, chunkLength: 12, sessionId },
];

test("zcode ⑥g: 静默段越过预算但模型流分片持续在收 → 证词续命到正常完成（旧门 n=13 必杀）", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; peer.notify(...streamChunk()); },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "持续收流分片的长思考步不是停滞");
  assert.ok(!JSON.stringify(events).includes("turn stalled"), "绝不 turn stalled");
  assert.ok(peer.polls() >= 30, "越过了旧门的 n=13 杀点");
  // 让 Lead 看得见：流在收时节流发射零载荷的 streaming 事实（60s 一条；本夹具
  // 每 30s 一拍、29 拍有流 ⇒ 15 条）。
  const streaming = events.filter((e) => e.kind === "runtime_activity");
  assert.equal(streaming.length, 15);
  assert.deepEqual(streaming[0], { kind: "runtime_activity", status: "streaming" });
  child.kill();
});

test("zcode ⑥g: 流分片停了 → 照旧在预算处判停滞，诊断带分片事实（流断/真挂死不被证词掩护）", async () => {
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick >= 3 && tick <= 6) peer.notify(...streamChunk()); // 只在前四拍有流，随后静默
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled/);
  assert.match(done.error, /4 model stream chunk\(s\) seen this turn, none in the last 60s/, "分片早已停止（距今 210s > 60s 新鲜度窗）");
  assert.match(done.error, /300000ms floor/, "预算合同不变");
  assert.equal(peer.polls(), 13, "杀点与修复前一致（n=13）——证词只放宽、不收紧");
  child.kill();
});

test("zcode ⑥g: 别的会话的流分片不作证；从未见过分片时诊断如实写明", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      peer.notify(...streamChunk("sess_some_other_session"));
      peer.notify("v4/telemetry/event", { kind: "usage.delta", sessionId: SESSION_ID }); // 非分片遥测不算
      peer.notify("v4/telemetry/event", { kind: "stream.chunk", sessionId: SESSION_ID }); // 缺 chunkLength 不算
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled \(no model stream chunk observed this turn/);
  assert.equal(peer.polls(), 13);
  child.kill();
});

test("zcode ⑥g: 流一直活着但 part 始终不落 → 不自动收口（没有任何上限），Lead 中止才结束", async () => {
  // 决定 0067：有生命体征的运行由 Lead 决定去留。跑过此前两代硬顶的杀点
  // （累计 30min 的 n=63、连续 120min 的 n=243）仍在等；外部 abort 才结束。
  let fakeNow = 0;
  const controller = new AbortController();
  const { handle, child, peer, killCalls } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = [];
  for await (const event of handle.events(controller.signal, {
    pollInterval: 1,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      peer.notify(...streamChunk());
      if (peer.polls() >= 260) controller.abort();
    },
  })) {
    events.push(event);
  }
  assert.ok(peer.polls() >= 260, "越过了 n=63 与 n=243 两个旧杀点");
  assert.ok(!JSON.stringify(events).includes("turn stalled"), "控制面从未判停滞");
  assert.ok(killCalls.length >= 1, "中止即击杀进程树");
  // 中止发生在一拍之内时，这一拍的轮询会撞上已关闭的传输并如实报出——那是
  // 中止的后果，不是控制面的收口裁定（RunManager 在 abort 后不再消费事件）。
  for (const done of events.filter((e) => e.kind === "done")) {
    assert.match(done.error, /transport closed/);
  }
  child.kill();
});

test("zcode ⑥g: 落 part 清零之后流停了 → 照旧判停滞，续命计数已随之清零", async () => {
  // n=13 续命一次（静默 300s、流在收）；n=15 落一个 part（清零）；n=20 之后不再有
  // 流分片。此后静默从 n=15 起算，n=25 满 300s 预算，最近一个分片在 150s 前
  // （> 60s 新鲜度窗）⇒ 停滞收口；文案里不带"prior stream attestation"（已清零）。
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 15) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), stepStartMsg()];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick <= 20) peer.notify(...streamChunk());
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled \(20 model stream chunk\(s\) seen this turn, none in the last 60s; process activity unavailable; silent stretch/,
    "清零不关掉停滞门；续命计数随落 part 清零，文案不带 earlier attestation");
  assert.match(done.error, /no vital signs, bounded exit\)$/);
  assert.equal(peer.polls(), 25);
  child.kill();
});

// ⑥h 观察窗取证（决定 0067）：门到点且流不在收时取后代进程快照与工作树指纹作
// 基线，30s 后再取一次比对——工具命令在跑（CPU 在涨）或工作树有文件变化就不是
// 停滞。比对得出"没有活动"后不当拍收口，下一拍照常轮询一遍仍无进展才收（取样
// 占用时间，其间可能来了流分片或落了 part）。夹具注入 processProbe /
// deliverableProbe（缺省在假 child 下恒为"不适用"）。
const treeSnapshot = (cpuMs, ioBytes = 0, pids = [5001]) => new Map(
  pids.map((pid) => [pid, { cpu100ns: cpuMs * 10_000, ioBytes }]),
);

test("zcode ⑥h: 没有流分片但工具子进程在耗 CPU → 进程证词续命到正常完成（旧门 n=13 必杀）", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child, peer } = await runScenario({
    backendOptions: { processProbe: async () => treeSnapshot((probes += 1) * 5000) },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed", "子进程在干活的长工具调用不是停滞");
  assert.ok(!JSON.stringify(events).includes("turn stalled"));
  // n=13 预算击发取基线、n=14 比对（+5000ms CPU / 30s）续命；n=24 / n=25 再来一轮。
  assert.equal(probes, 4);
  // 决定 0068：每次凭进程活动续命落一条事实（Lead 下钻时看得见），不冒充 streaming。
  assert.deepEqual(
    events.filter((e) => e.kind === "runtime_activity").map((e) => e.status),
    ["process_active", "process_active"],
  );
  child.kill();
});

test("zcode ⑥h: 没有流分片、子进程也不动 → 观察窗满即判停滞，诊断带进程读数", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    backendOptions: { processProbe: async () => treeSnapshot(1200, 4096, [5001, 5002]) },
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled \(no model stream chunk observed this turn; no process activity in the last 30s \(cpu \+0ms, io \+0B across 2 descendant process\(es\)\); silent stretch 360000ms/);
  assert.match(done.error, /no vital signs, bounded exit\)$/);
  assert.equal(peer.polls(), 15, "n=13 基线、n=14 比对、n=15 再看一拍后收口");
  child.kill();
});

test("zcode ⑥h: 快照命令瞬时失败不收口——下一拍重取；一直读不出，静默满 600 秒才收口", async () => {
  // 前两次取样抛错（n=13、n=14），第三次起正常：n=15 取到基线、n=16 比对续命。
  let fakeNow = 0;
  let probes = 0;
  const flaky = await runScenario({
    backendOptions: {
      processProbe: async () => {
        probes += 1;
        if (probes <= 2) throw new Error("snapshot timed out");
        return treeSnapshot(probes * 5000);
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 20) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const survived = await collect(flaky.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(survived.at(-1).reason, "completed", "两次瞬时失败没有收掉运行");
  assert.equal(probes, 4);
  flaky.child.kill();

  fakeNow = 0;
  const broken = await runScenario({
    backendOptions: { processProbe: async () => { throw new Error("snapshot timed out"); } },
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const closed = await collect(broken.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.match(closed.at(-1).error, /process activity unavailable \(11 consecutive snapshot failures\); silent stretch 630000ms/);
  broken.child.kill();
});

test("zcode ⑥h: 比对取样期间来了流分片 → 不收口（收口前再看一拍，会审 sol 席的竞态）", async () => {
  // n=14 的比对取样返回"没有活动"，但取样进行中上游推来一个流分片：当拍不收口，
  // n=15 的轮询看到流在收 ⇒ 续命。此前比对一返回就按旧读数收口并写"没有流分片"。
  let fakeNow = 0;
  let probes = 0;
  let scenario = null;
  scenario = await runScenario({
    backendOptions: {
      processProbe: async () => {
        probes += 1;
        if (probes === 2) scenario.peer.notify(...streamChunk());
        return treeSnapshot(1200);
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 20) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(scenario.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed", "取样期间到达的流分片没有被旧读数盖掉");
  assert.ok(!JSON.stringify(events).includes("turn stalled"));
  assert.equal(events.filter((e) => e.kind === "runtime_activity").length, 1);
  scenario.child.kill();
});

test("zcode ⑥h: 比对阶段快照瞬时失败 → 下一拍重取，不沿用失败下结论", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processProbe: async () => {
        probes += 1;
        if (probes === 2) throw new Error("snapshot timed out"); // 基线已在，比对这次失败
        return treeSnapshot(probes * 5000);
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 20) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed");
  assert.equal(probes, 3, "n=13 基线、n=14 失败、n=15 重取比对续命");
  child.kill();
});

test("zcode ⑥h: 子进程不动但工作树有文件变化 → 续命；两项都不动 → 收口文案两项读数都在", async () => {
  let fakeNow = 0;
  let prints = 0;
  const writing = await runScenario({
    backendOptions: {
      processProbe: async () => treeSnapshot(1200),
      deliverableProbe: async () => `fp-${prints += 1}`,
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 20) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const alive = await collect(writing.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(alive.at(-1).reason, "completed", "窗内指纹变了就是有产出");
  // 决定 0068：凭文件变化续命落 files_changed；进程没动，不落 process_active。
  const signs = alive.filter((e) => e.kind === "runtime_activity").map((e) => e.status);
  assert.ok(signs.length >= 1 && signs.every((s) => s === "files_changed"), `实际 ${JSON.stringify(signs)}`);
  writing.child.kill();

  fakeNow = 0;
  const still = await runScenario({
    backendOptions: {
      processProbe: async () => treeSnapshot(1200),
      deliverableProbe: async () => "fp-constant",
    },
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const closed = await collect(still.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.match(closed.at(-1).error, /no process activity in the last 30s \(cpu \+0ms, io \+0B across 1 descendant process\(es\)\); no file change in the working tree; silent stretch/);
  still.child.kill();
});

test("zcode ⑥h: 零 part 阶段也取证——子进程在干活就不被思考预算收掉；不动才收，文案带读数", async () => {
  // 思考预算（120 拍）到点后每拍都"到点"：忙碌的后代让它一直续命到外部中止。
  let fakeNow = 0;
  let probes = 0;
  const controller = new AbortController();
  const busy = await runScenario({
    backendOptions: { processProbe: async () => treeSnapshot((probes += 1) * 5000) },
    peerOptions: { messages: () => [] },
  });
  const seen = [];
  for await (const event of busy.handle.events(controller.signal, {
    pollInterval: 1,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      if (busy.peer.polls() >= 140) controller.abort();
    },
  })) {
    seen.push(event);
  }
  assert.ok(busy.peer.polls() >= 140, "越过了第 121 拍的思考预算杀点");
  assert.ok(!JSON.stringify(seen).includes("thinking budget exceeded"));
  assert.ok(probes >= 4, "到点后反复开窗取证");
  busy.child.kill();

  fakeNow = 0;
  const idle = await runScenario({
    backendOptions: { processProbe: async () => treeSnapshot(1200) },
    peerOptions: { messages: () => [] },
  });
  const closed = await collect(idle.handle, {
    pollInterval: 1,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.match(
    closed.at(-1).error,
    /^zcode thinking budget exceeded \(no turn parts observed for 120 consecutive polls, silentTimeout absent — bounded exit\) — no vital signs: no model stream chunk observed this turn; no process activity in the last 30s/,
  );
  idle.child.kill();
});

test("zcode ⑥h: silentTimeout 到点但流在收 → 不收口；流停了照旧以 silent timeout 收口", async () => {
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({ peerOptions: { messages: () => [] } });
  const events = await collect(handle, {
    pollInterval: 2,
    silentTimeout: 30,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick <= 60) peer.notify(...streamChunk());
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /^silent timeout: no turn parts observed within 30ms/);
  // 30ms 的 silentTimeout 在头十几拍内就到点；流一直收到第 61 次轮询，第 64 次
  // 轮询距最后分片 90s > 60s 新鲜度窗 ⇒ 收口。
  assert.equal(peer.polls(), 64);
  child.kill();
});

test("zcode ⑥h: 观察窗内来了流分片 → 按流证词续命，不等进程比对", async () => {
  let fakeNow = 0;
  let tick = 0;
  let probes = 0;
  const { handle, child, peer } = await runScenario({
    backendOptions: { processProbe: async () => { probes += 1; return treeSnapshot(1200); } },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 20) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      // 第 k 次 onPollTick 对应第 k+1 次轮询（第 1 次轮询是 spawn 取基线）：
      // 进程基线在 n=13 取，流从 n=14 那一拍才来。
      if (tick >= 13) peer.notify(...streamChunk());
    },
  });
  assert.equal(events.at(-1).reason, "completed");
  assert.equal(probes, 1, "只取了基线；流一来即续命，未做第二次比对");
  child.kill();
});

test("zcode ⑥h: 既有 tool part 原位落了新证据（个数不变）也算进度", async () => {
  // n=10 工具调用原位完成（part 个数不变）→ 静默从 n=10 重新起算且预算自放大；
  // 只认"个数增长"的旧口径会在 n=13 收掉。
  let fakeNow = 0;
  const running = { type: "tool", id: "part_call_inplace", callId: "call_inplace", tool: "Bash", state: { status: "running", input: { command: "node build.mjs" } } };
  const completed = toolPart({ callId: "call_inplace", tool: "Bash", status: "completed", input: { command: "node build.mjs" }, output: "built" });
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 10) return [userMsg("do the task"), assistantPartsMsg([running])];
        if (n < 19) return [userMsg("do the task"), assistantPartsMsg([completed])];
        return [userMsg("do the task"), assistantPartsMsg([completed, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed");
  assert.equal(events.filter((e) => e.kind === "tool_result").length, 1);
  assert.equal(peer.polls(), 19);
  child.kill();
});

test("zcode ⑥h: 零 part 阶段流在收 → 思考预算让位；流一停照旧收口", async () => {
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 1,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick <= 140) peer.notify(...streamChunk());
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /thinking budget exceeded/);
  // 120 拍思考预算早已用完，但流在收（最后一个分片随第 141 次轮询到达）；
  // 第 144 次轮询距最后分片 90s > 60s 新鲜度窗 ⇒ 收口。
  assert.equal(peer.polls(), 144);
  child.kill();
});

// ===== ⑥k 作业证词（2026-11-09，决定 0121 / TD-346：MSYS env 式断链的补证） =====
//
// zcode 跑 `#!/usr/bin/env bash` 脚本（npm/npx 皆此形状）时，bash fork 的子进程
// exec env、env 再 exec bash 后退出，新链的父 pid 指向已退出进程——走树看不到
// （第 90 批实测：约 4 分钟每 30s 窗全判"无体征"）。真进程形状由
// test/backends/processJobMsys.test.js 钉；这里全部注入桩：
//   processJobAttach — spawn 就绪屏障处的一次性挂接（成功 {ok,name} / 失败
//   {ok:false,code,win32} / null=不适用）；
//   runProcessProbe — 有作业名时的合并取样（{tree, host, job, jobNote}）。
const JOB_NAME = "Local\\wao-job-424243-" + "ab".repeat(16);
const jobWindowRow = (cpuMs, ioBytes, total, active) => ({
  cpu100ns: cpuMs * 10_000, ioBytes, totalProcesses: total, activeProcesses: active,
});
const jobSnap = (tree, host, job, jobNote = null) => ({ tree, host, job, jobNote });
const hostSnap = (cpuMs, ioBytes) => ({ cpu100ns: cpuMs * 10_000, ioBytes });
const attachOk = async () => ({ ok: true, name: JOB_NAME });

test("zcode ⑥k: 走树静止但作业 CPU 越线 → 不收口、记 process_active，且先落 attach 的 system 消息", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child, peer } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      runProcessProbe: async () => {
        probes += 1;
        // 走树恒静止；宿主恒静止；作业累计每次读 +5000ms CPU（断链链在作业里）。
        return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800 + probes * 5000, 50_000 + probes * 100, 5, 5));
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed", "断链的工具子进程在干活——不是停滞");
  const system = events.filter((e) => e.kind === "message" && e.role === "system");
  assert.equal(system.length, 1, "恰好一条作业 system 消息");
  // 如实陈述（第 94 批续修）：不说"no kill-on-close"这类会误导的话——挂上后
  // 子孙随 runner 一起结束是真实效果，消息里写明。
  assert.equal(system[0].parts[0].text, `zcode process job attached: ${JOB_NAME} (observation-only; processes started after attach end with the runner)`);
  // 决定 0068：凭作业活动续命落 process_active（与走树同一闭集成员）。
  assert.deepEqual(
    events.filter((e) => e.kind === "runtime_activity").map((e) => e.status),
    ["process_active", "process_active"],
  );
  assert.ok(probes >= 4, "两个观察窗各取基线 + 比对");
  child.kill();
});

test("zcode ⑥k: 只有 app-server 自身 CPU/I/O 在涨 → 不算活动，照旧收口且文案带作业读数", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child, peer } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      deliverableProbe: async () => "fp-constant",
      runProcessProbe: async () => {
        probes += 1;
        // 单成员作业形状：作业累计只涨宿主自身那一份——净增量必须为 0。
        return jobSnap(treeSnapshot(1200), hostSnap(1000 + probes * 500, 100_000 + probes * 50_000), jobWindowRow(1500 + probes * 500, 200_000 + probes * 50_000, 5, 5));
      },
    },
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(events.filter((e) => e.kind === "runtime_activity").length, 0, "宿主自身读数不作证");
  assert.match(done.error, /no process job activity in the last 30s \(job cpu \+0ms, io \+0B, processes 5->5\)/,
    "扣宿主后的净增量如实写进收口文案");
  assert.equal(peer.polls(), 15, "n=13 基线、n=14 比对、n=15 再看一拍后收口（与走树同节奏）");
  child.kill();
});

test("zcode ⑥k: 窗内进程生又灭（ActiveProcesses 不变、TotalProcesses 涨）→ 有活动，不收口", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      runProcessProbe: async () => {
        probes += 1;
        // 走树/宿主/作业 CPU 全静止；只有 TotalProcesses 每窗 +2（短命进程的形状）。
        return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800, 50_000, 5 + probes * 2, 5));
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed", "生又灭的短命进程 = 窗内有活动");
  assert.deepEqual(
    events.filter((e) => e.kind === "runtime_activity").map((e) => e.status),
    ["process_active", "process_active"],
  );
  child.kill();
});

test("zcode ⑥k: 计数回退 / job,unavailable / 宿主行缺失 → 作业证词不可用（不当无活动），走树与工作树照常收口", async () => {
  // 三种不可用形状共用：走树静止 + 工作树静止 + 作业证词缺失 ⇒ 收口，文案写明
  // "process job unavailable (<原因>)"——绝不把它写成 "no process job activity"。
  const closeCase = async (secondSnap) => {
    let fakeNow = 0;
    let probes = 0;
    const { handle, child } = await runScenario({
      backendOptions: {
        processJobAttach: attachOk,
        deliverableProbe: async () => "fp-constant",
        runProcessProbe: async () => {
          probes += 1;
          if (probes === 1) return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800, 50_000, 5, 5));
          return secondSnap;
        },
      },
      peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
    });
    const events = await collect(handle, {
      pollInterval: 2,
      stallClock: () => fakeNow,
      onPollTick: () => { fakeNow += 30_000; },
    });
    assert.equal(events.at(-1).reason, "failed");
    assert.equal(events.filter((e) => e.kind === "runtime_activity").length, 0);
    return events.at(-1).error;
  };
  assert.match(
    await closeCase(jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(799, 50_000, 5, 5))),
    /process job unavailable \(counters regressed\)/,
  );
  assert.match(
    await closeCase(jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), null, "job query unavailable (win32 error 2)")),
    /process job unavailable \(job query unavailable \(win32 error 2\)\)/,
  );
  assert.match(
    await closeCase(jobSnap(treeSnapshot(1200), null, jobWindowRow(900, 60_000, 6, 5))),
    /process job unavailable \(host row missing\)/,
    "宿主行缺失读不了扣除基准——不可用，而 6>5 的 TotalProcesses 增量不当活动",
  );
});

test("zcode ⑥k: 走树取样失败（tree 缺席）不遮蔽有效作业活动", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      // 走树不可用（tree: null——合并快照取不到进程表形状），作业读数照常在。
      runProcessProbe: async () => {
        probes += 1;
        return jobSnap(null, hostSnap(800, 50_000), jobWindowRow(800 + probes * 5000, 50_000, 5, 5));
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed", "走树失明不遮蔽作业证词");
  assert.deepEqual(
    events.filter((e) => e.kind === "runtime_activity").map((e) => e.status),
    ["process_active", "process_active"],
  );
  child.kill();
});

test("zcode ⑥k: 三者全静止 → 收口文案同时有走树与作业两类读数", async () => {
  let fakeNow = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      deliverableProbe: async () => "fp-constant",
      runProcessProbe: async () => jobSnap(treeSnapshot(1200, 4096, [5001, 5002]), hostSnap(800, 50_000), jobWindowRow(800, 50_000, 5, 5)),
    },
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /no process activity in the last 30s \(cpu \+0ms, io \+0B across 2 descendant process\(es\)\)/);
  assert.match(done.error, /no process job activity in the last 30s \(job cpu \+0ms, io \+0B, processes 5->5\)/);
  assert.match(done.error, /no file change in the working tree/);
  child.kill();
});

test("zcode ⑥k: attach 失败/超时不挡派发，落带失败码与 Win32 错误号的 system 消息；不适用 → 无消息", async () => {
  const completeMessages = (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("answer")]);
  const failed = await runScenario({
    backendOptions: { processJobAttach: async () => ({ ok: false, code: "timeout", win32: null }) },
    peerOptions: { messages: completeMessages },
  });
  const failedEvents = await collect(failed.handle);
  assert.equal(failedEvents.at(-1).reason, "completed", "attach 失败照常派发（退回只用走树）");
  assert.deepEqual(
    failedEvents.filter((e) => e.kind === "message" && e.role === "system"),
    [{
      kind: "message",
      role: "system",
      parts: [{ type: "text", text: "zcode process job unavailable (code timeout, win32 n/a) — process-tree evidence only" }],
    }],
  );
  failed.child.kill();

  const win32Case = await runScenario({
    backendOptions: { processJobAttach: async () => ({ ok: false, code: "open_process", win32: 87 }) },
    peerOptions: { messages: completeMessages },
  });
  const win32Events = await collect(win32Case.handle);
  assert.equal(win32Events.at(-1).reason, "completed");
  assert.ok(
    win32Events.some((e) => e.kind === "message" && e.role === "system" && e.parts.some((p) => p.text.includes("code open_process, win32 87"))),
    "步骤码 + Win32 错误号都在消息里",
  );
  win32Case.child.kill();

  // 不适用（注入 spawnFn 的测试缺省——非 Windows 同形）→ 零 system 消息，行为不变。
  const notApplicable = await runScenario({ peerOptions: { messages: completeMessages } });
  const naEvents = await collect(notApplicable.handle);
  assert.equal(naEvents.filter((e) => e.kind === "message" && e.role === "system").length, 0);
  assert.equal(naEvents.at(-1).reason, "completed");
  notApplicable.child.kill();

  // attach 注入实现自己抛错（合同外）→ 兜底归 spawn_failed，照常派发。
  const threw = await runScenario({
    backendOptions: { processJobAttach: async () => { throw new Error("attach blew up"); } },
    peerOptions: { messages: completeMessages },
  });
  const threwEvents = await collect(threw.handle);
  assert.equal(threwEvents.at(-1).reason, "completed", "attach 抛错不挡派发");
  assert.ok(
    threwEvents.some((e) => e.kind === "message" && e.role === "system" && e.parts.some((p) => p.text.includes("code spawn_failed, win32 n/a"))),
    "系统消息走 spawn_failed 那条",
  );
  threw.child.kill();
});

// ===== ⑥k 续修（第 94 批会审结论）：作业读数的瞬时失败计数 =====
//
// 已挂作业时，作业读数一时不可用与整次快照抛错**共用同一个连续失败计数**
// （上限 3）：先 pending 重读，连续达到上限才降级（快照抛错 → 走树+工作树+作业全
// 不可用；仅作业读数不可用 → 只降级作业证词，走树照常），读到有效读数清零。
// 停滞门遇到整次快照抛错不看这个上限：一直重取到静默满 600 秒。

test("zcode ⑥k: 合并快照一直抛错 → 静默满 600 秒才收口，文案写明两类读数都读不出", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      deliverableProbe: async () => "fp-constant",
      runProcessProbe: async () => {
        probes += 1;
        throw new Error("snapshot timed out");
      },
    },
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(events.filter((e) => e.kind === "runtime_activity").length, 0);
  // 静默 600 秒那拍放弃重取、取工作树基线，下一窗比对，再看一拍后收口。
  assert.match(done.error, /process activity unavailable \(12 consecutive snapshot failures\)/);
  assert.match(done.error, /process job unavailable \(12 consecutive snapshot failures\)/);
  assert.match(done.error, /silent stretch 660000ms/);
  assert.equal(probes, 12);
  child.kill();
});

test("zcode ⑥k: 超过三次抛错后快照读出来了 → 回到正常判断，凭作业活动续命到完成", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      // 前四次抛错；之后读得出，作业 CPU 每窗 +5000ms。
      runProcessProbe: async () => {
        probes += 1;
        if (probes <= 4) throw new Error("snapshot timed out");
        return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800 + probes * 5000, 50_000, 5, 5));
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 25) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed");
  assert.ok(!JSON.stringify(events).includes("turn stalled"));
  assert.deepEqual(
    events.filter((e) => e.kind === "runtime_activity").map((e) => e.status),
    ["process_active"],
  );
  child.kill();
});

test("zcode ⑥k: 零 part 门照旧——快照连续三次抛错就收口", async () => {
  let fakeNow = 0;
  let probes = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      runProcessProbe: async () => {
        probes += 1;
        throw new Error("snapshot timed out");
      },
    },
    peerOptions: { messages: (n) => (n <= 1 ? [] : null) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.ok(done.error.startsWith("zcode thinking budget exceeded ("));
  assert.match(done.error, /process activity unavailable \(3 consecutive snapshot failures\)/);
  assert.equal(probes, 3);
  child.kill();
});

test("zcode ⑥k: 作业读数不可用 → 先 pending 重读；读到有效读数计数清零（第二个窗再不可用仍从头数）", async () => {
  let fakeNow = 0;
  let probes = 0;
  // 两个观察窗的读数脚本：各为 [坏, 坏, 好(基线), 好(比对)]——坏 = job,unavailable
  // 形状（tree 照常静止），好 = 作业 CPU 越线。若"有效后清零"没实现，第二窗的
  // 两次坏会让计数从 2 直接到 4（≥3）→ 降级 → 静止收口；实现正确则第二窗照样
  // 凭作业活动续命到完成。
  const script = [false, false, true, true, false, false, true, true];
  let jobCpu = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      deliverableProbe: async () => null,
      runProcessProbe: async () => {
        const good = script[probes] ?? true;
        probes += 1;
        if (good) {
          jobCpu += 5000;
          return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800 + jobCpu, 50_000, 5, 5));
        }
        return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), null, "job query unavailable (win32 error 2)");
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 35) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(events.at(-1).reason, "completed", "两次瞬时不可用各 pending 两拍后读到有效读数——两个窗都凭作业活动续命");
  assert.ok(!JSON.stringify(events).includes("turn stalled"));
  assert.deepEqual(
    events.filter((e) => e.kind === "runtime_activity").map((e) => e.status),
    ["process_active", "process_active"],
    "两个窗各续命一次（第二窗若不清零会被降级收口）",
  );
  assert.equal(probes, 8, "每窗恰 4 次取样：坏、坏、基线、比对");
  child.kill();
});

// 会审复核（第 94 批）：上一条用例在"有效读数清零"被删掉时仍会通过（窗间 alive
// 走 resetObservation 也会清零）。这两条在**同一个窗内**钉住两个分支：删掉其一，
// 窗尾那次失败就会让计数直接到 3、降级收口。
const jobScriptScenario = async (script) => {
  let fakeNow = 0;
  let probes = 0;
  let jobCpu = 0;
  const { handle, child } = await runScenario({
    backendOptions: {
      processJobAttach: attachOk,
      deliverableProbe: async () => null,
      runProcessProbe: async () => {
        const step = script[probes] ?? "good";
        probes += 1;
        if (step === "bad") {
          return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), null, "job query unavailable (win32 error 2)");
        }
        if (step === "regressed") {
          return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800, 50_000, 5, 5));
        }
        jobCpu += 5000;
        return jobSnap(treeSnapshot(1200), hostSnap(800, 50_000), jobWindowRow(800 + jobCpu, 50_000, 5, 5));
      },
    },
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  child.kill();
  return { events, probes };
};

test("zcode ⑥k: 同一窗内读到有效基线即清零——窗尾再坏一次只算第 1 次，重读后照常判活动", async () => {
  // 坏(1) → 坏(2) → 好(基线，清零) → 坏(窗尾，计数 1，pending) → 好(比对) ⇒ 续命。
  // 若有效读数不清零：窗尾那次坏 = 3 ⇒ 降级、作业证词不可用、走树静止 ⇒ 收口。
  const { events } = await jobScriptScenario(["bad", "bad", "good", "bad", "good"]);
  assert.equal(events.at(-1).reason, "completed", "有效基线清零后，窗尾一次瞬时失败不降级");
  const statuses = events.filter((e) => e.kind === "runtime_activity").map((e) => e.status);
  assert.equal(statuses[0], "process_active", "第一窗靠重读后的作业读数续命");
});

test("zcode ⑥k: 窗尾判出计数回退先 pending 重读，读到有效读数照常判活动", async () => {
  // 好(基线) → 回退(窗尾，计数 1，pending 重读) → 好(比对) ⇒ 续命。
  // 若回退不走 pending：这一窗作业证词即不可用、走树静止 ⇒ 收口。
  const { events, probes } = await jobScriptScenario(["good", "regressed", "good"]);
  assert.equal(events.at(-1).reason, "completed", "一次计数回退不当作无活动收口");
  const statuses = events.filter((e) => e.kind === "runtime_activity").map((e) => e.status);
  assert.equal(statuses[0], "process_active");
  assert.ok(probes >= 3, "基线、回退、重读至少三次取样");
});

// 就绪屏障次序：attach 挂起时绝不发 resume/create。用同一个 helper 构造（守卫 ⑪
// 的字面量只此一处），fresh 与 resume 两形状各跑一遍。
async function spawnHoldingAttach(task) {
  const child = makeFakeChild();
  const kill = fakeKill();
  let releaseAttach = null;
  const attachCalls = [];
  const backend = new ZcodeBackend({
    spawnFn: () => child,
    killFn: kill.killFn,
    processJobAttach: (pid) => {
      attachCalls.push(pid);
      return new Promise((resolve) => { releaseAttach = resolve; });
    },
  });
  const peer = fakeZcodePeer(child, { messages: () => [] });
  const spawnPromise = backend.spawn(makeAgent(), task);
  await waitUntil(() => attachCalls.length === 1, 2000);
  return { child, peer, attachCalls, releaseAttach, spawnPromise, killCalls: kill.calls };
}

test("zcode ⑥k: 就绪屏障——attach 未结束前不发 session/create|resume，resolve 后才走握手", async () => {
  // fresh 轮：create 之前 attach 必须已结束
  const fresh = await spawnHoldingAttach({ prompt: "x" });
  assert.equal(fresh.attachCalls[0], 424243, "attach 收到 child.pid");
  assert.equal(fresh.peer.framesOf("session/create").length, 0, "attach 挂起期间零 create 帧");
  fresh.releaseAttach({ ok: true, name: JOB_NAME });
  await fresh.spawnPromise;
  assert.equal(fresh.peer.framesOf("session/create").length, 1);
  const clientFrames = fresh.peer.clientFrames;
  const sendAt = clientFrames.findIndex((f) => f.method === "session/send");
  const createAt = clientFrames.findIndex((f) => f.method === "session/create");
  assert.ok(createAt >= 0 && sendAt > createAt, "create → … → send 次序保持");
  fresh.child.kill();

  // resume 轮：resume 同样在屏障之后（spawn 之后、session/resume 之前）
  const resume = await spawnHoldingAttach({ prompt: "x", sessionReuse: { turn: "resume" }, priorProviderSessionId: "sess_prior_1" });
  assert.equal(resume.peer.framesOf("session/resume").length, 0, "attach 挂起期间零 resume 帧");
  resume.releaseAttach({ ok: false, code: "no_sentinel", win32: null });
  await resume.spawnPromise;
  assert.equal(resume.peer.framesOf("session/resume").length, 1, "失败也放行——照常 resume");
  resume.child.kill();
});

// ===== ⑥j 在途轮询（2026-11-07，决定 0117 / TD-335：session/messages 只留一个
// 在途、不设请求超时——慢应答不再等于失败）=====
//
// 长会话的单次 session/messages 应答会变慢（快照整份取回）。旧口径 30s 请求
// 超时一到就 done(failed)，不看生命体征、不经三道门（2026-11-06 续修
// run_20261106101004854tw1j83）。新口径：没有在途请求才发一个（timeoutMs 0 =
// 不设计时器）；每拍最多等一个 pollInterval；没等到 = 该拍无进展，照走三道门
// 与生命体征判据；下一拍接着等**同一个**请求；被拒（传输关闭/进程退出/协议
// 错误/写 stdin 失败）才照旧立即失败。收口时仍在途的，三道门文案写明已等秒数。

test("zcode ⑥j: 轮询请求跨拍不应答、期间流分片照到 → 运行不失败；应答后正常 completed；全程只发过一个 session/messages", async () => {
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    // n=1 spawn 基线快照照答；n=2（首个轮询拍）起挂起不应答。
    peerOptions: { messages: (n) => (n <= 1 ? [] : null) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick <= 10) peer.notify(...streamChunk());
      // 第 5 拍起补答最近挂着的那一帧（正确实现下就是唯一的那个请求）。断言全
      // 部放在 collect 之后——backend 对本钩子 best-effort 吞异常，钩内断言失败
      // 会被吞掉。
      if (tick >= 5) peer.answerHungMessages([userMsg("do the task"), assistantMsg("done text", "stop")]);
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "慢应答的拍只是无进展，不是失败");
  assert.ok(events.some((e) => e.kind === "runtime_activity" && e.status === "streaming"), "在途期间流分片照到、streaming 事实照落");
  // 基线 1 帧 + 轮询 1 帧：在途期间绝没有第二个 session/messages。回退成"每拍
  // 新发一个"时补答永远答不到当拍在等的那个请求，流停后由 zero_part 预算收口
  // （帧数远超 2）——本用例在 completed 或帧数断言上变红，不挂死。
  assert.equal(peer.framesOf("session/messages").length, 2, "整个过程只发过一个轮询请求");
  child.kill();
});

test("zcode ⑥j: 请求挂着跨过停滞门、期间每拍都有流分片 → 不收口；之后补答 stop 完成快照 → completed（未应答拍照样推进流分片读数）", async () => {
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    // n=1 基线空、n=2 落 part（停滞门武装）、n>=3 挂起；停滞门（300s floor）自
    // 第 11 拍起每拍到点，但每拍都有流分片 ⇒ 续命。
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task"), stepStartMsg()];
        return null;
      },
    },
  });
  const controller = new AbortController();
  const events = [];
  for await (const event of handle.events(controller.signal, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      peer.notify(...streamChunk());
      // 第 30 拍（远过停滞门杀点）补答最近挂着的那一帧：一份 stop 完成快照。
      if (tick === 30) peer.answerHungMessages([userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")]);
      // 兜底出口：回退成"每拍新发一个"时补答落在旧请求上，流分片又让运行一直有
      // 生命体征、合法地永不收口——第 200 拍外部中止，让用例以断言变红而不是挂死。
      if (tick >= 200) controller.abort();
    },
  })) {
    events.push(event);
  }
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "流分片每拍都在收——未应答的拍不是收口理由，停滞门到点也不收");
  assert.ok(!JSON.stringify(events).includes("turn stalled"), "控制面从未判停滞");
  assert.equal(peer.framesOf("session/messages").length, 3, "基线 + 落 part + 唯一在途，恰三个请求");
  child.kill();
});

test("zcode ⑥j: 零 part 阶段、不配 silentTimeout、请求一直不应答、没有生命体征 → zero_part 门收口且文案写明已等秒数（未应答拍计入 120 拍预算）", async () => {
  let fakeNow = 0;
  let tick = 0;
  const controller = new AbortController();
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : null) },
  });
  const events = [];
  for await (const event of handle.events(controller.signal, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      // 兜底出口：预算失效（变异）时运行永不收口——第 200 拍外部中止，让用例
      // 以断言变红，而不是挂死。
      if (tick >= 200) controller.abort();
    },
  })) {
    events.push(event);
  }
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.ok(done.error.startsWith("zcode thinking budget exceeded ("), "经 zero_part 门收口（未应答拍也数一拍）");
  // 第 1 拍（t=30s）发出、第 120 拍（t=3600s）预算到点 → 已等 round(3570)s。
  assert.match(done.error, /; session\/messages unanswered for 3570s$/);
  assert.equal(peer.framesOf("session/messages").length, 2, "基线 + 唯一在途的轮询请求，绝无第二个");
  child.kill();
});

test("zcode ⑥j: 链尾 429 failed 的上游摘要与 unanswered 段共存 → 段在摘要之前；真实文案交 diagnoseFailure → provider_capacity/rate_limited", async () => {
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task"), stepStartMsg()];
        return null;
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 3) peer.notify(...reqStatus({ status: "model_request_failed", attempt: 10, statusCode: 429, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  // 两段的先后（unanswered 在 upstream 之前）：交换插值后此断言变红；摘要不再
  // 锚在句尾时诊断也会丢升级。
  assert.match(
    done.error,
    /; session\/messages unanswered for 270s; upstream: last main-turn request model_request_failed \(statusCode 429, attempt 10\/11\)$/,
  );
  // 同一条真实文案装进转录交给诊断：429 摘要升级先于 unanswered 槽。
  const runId = "run_zcode_6j_upstream";
  const d = diagnoseFailure([
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-07T03:00:01.000Z" },
    { type: "run.event", kind: "runtime_activity", status: "streaming", runId, ts: "2026-11-07T03:00:30.000Z" },
    { type: "run.error", phase: "wait", runId, ts: "2026-11-07T03:08:00.000Z", error: done.error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-07T03:08:00.000Z" },
  ], runId);
  assert.equal(d.category, "provider_capacity", "链尾 429 failed 的升级先于 unanswered 的 unknown 槽");
  assert.equal(d.code, "rate_limited");
  child.kill();
});

test("zcode ⑥j: requestTimeoutMs 注入缝——缺省超时设成 250ms，轮询请求挂约 1s 也不失败（轮询不设超时）", async () => {
  let fakeNow = 0;
  let tick = 0;
  const child = makeFakeChild();
  const kill = fakeKill();
  // 250ms 而不是更小：启动期的其它请求（基线快照等）也用这个缺省值，太小时机器
  // 一忙就会误超时。
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn, requestTimeoutMs: 250 });
  const peer = fakeZcodePeer(child, { messages: (n) => (n <= 1 ? [] : null) });
  const agent = makeAgent();
  const handle = await backend.spawn(agent, { prompt: "do the task" });
  const events = [];
  for await (const event of handle.events(new AbortController().signal, {
    pollInterval: 25,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      tick += 1;
      if (tick >= 40) peer.answerHungMessages([userMsg("do the task"), assistantMsg("done text", "stop")]);
    },
  })) {
    events.push(event);
  }
  // 未应答的拍各等满一个 pollInterval：40 拍 × 25ms ≈ 1s 真实时间（机器越忙越长），
  // 远过 250ms 的缺省超时：轮询请求显式 0 超时，挂着不等于失败；第 40 拍补答后
  // 正常完成。
  assert.equal(events.at(-1).reason, "completed", "缺省请求超时不适用于轮询请求");
  child.kill();
});

test("zcode ⑥j: 轮询请求一直不应答、没有生命体征 → 经现有停滞门收口，文案以原门前缀开头并写明已等秒数（N 与注入钟一致）", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    // n=1 基线空、n=2 落 part（本轮有产出，停滞门武装）、n>=3 挂起不应答。
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task"), stepStartMsg()];
        return null;
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  // 三道门文案开头不变（原门前缀）， unanswered 段在句尾（无上游摘要可附）。
  assert.ok(done.error.startsWith("zcode turn stalled ("), "原门前缀逐字节不变");
  // 注入钟：n=3 的请求在第 2 拍（t=60s）发出；停滞门在第 11 拍（t=330s）到点
  // （静默 300s floor）→ 已等 round((330-60)/1) = 270s。
  assert.match(done.error, /; session\/messages unanswered for 270s$/, "已等秒数与注入钟一致");
  assert.equal(peer.framesOf("session/messages").length, 3, "基线 + 落 part + 在途，恰三个请求");
  child.kill();
});

test("zcode ⑥j: 轮询在途时传输关闭 → 立即 failed，文案照旧以 zcode polling failed: 开头", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : null) },
  });
  const collectPromise = collect(handle, { pollInterval: 2 });
  assert.ok(await waitUntil(() => peer.hungMessages()), "首个轮询请求已挂在途");
  peer.closeTransport(1);
  const events = await collectPromise;
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.ok(done.error.startsWith("zcode polling failed:"), "与旧口径同款前缀");
  assert.match(done.error, /transport closed \(exit code: 1\)/);
  child.kill();
});

test("zcode ⑥j: 没有在途请求时三道门收口文案逐字节不变（不带 unanswered 段）", async () => {
  // 应答拍里收口：请求已应答、无在途——文案不得多出任何字符（含 unanswered 段）。
  let fakeNow = 0;
  let tick = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick >= 3 && tick <= 6) peer.notify(...streamChunk()); // 只在前四拍有流
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.ok(!done.error.includes("unanswered"), "无在途请求时绝无 unanswered 段");
  // 与决定 0117 之前的文案逐字节相同（⑥g 同款夹具同款杀点 n=13）。
  assert.equal(peer.polls(), 13);
  assert.equal(
    done.error,
    "zcode turn stalled (4 model stream chunk(s) seen this turn, none in the last 60s; process activity unavailable; silent stretch 300000ms exceeded adaptive budget 300000ms floor / ×3 / 600000ms ceiling; max recovered gap this turn 0ms — no vital signs, bounded exit)",
  );
  child.kill();
});

// 第 83/84 批：拍内 race 的关闭等待没摘掉时，每拍留下一个永不兑现的 promise，
// 连同那一拍的快照一起留在内存里——生产每 5 s 一拍，大会话的快照解析后十几到
// 几十 MB，runner 7–33 分钟撑满 Node 堆上限、无声退出（四次实录：zcode 进程与
// runner 同时消失、转录停在 running）。本例用 ~200 KB 的会话快照跑 300 拍，比
// GC 后的堆读数（被计量的是后端每拍 JSON.parse 出的新副本；实测修后约 0.1 MB，
// 回退到 64ba083 约 59 MB）。只钉拍内 race：应答后 sleep 那处留下的是 undefined，
// 堆读数分辨不出。
test("zcode ⑥j: 大快照会话跑几百拍，堆不随拍数增长（拍内 race 的关闭等待用完即摘）", async () => {
  const v8 = await import("node:v8");
  const vm = await import("node:vm");
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc");
  const history = userMsg("x".repeat(200 * 1024));
  const echo = userMsg("do the task");
  const step = stepStartMsg();
  const heap = [];
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n === 50 || n === 350) { gc(); heap.push(process.memoryUsage().heapUsed); }
        return n <= 1 ? [history] : [history, echo, step];
      },
    },
  });
  const ac = new AbortController();
  const drain = (async () => {
    for await (const event of handle.events(ac.signal, { pollInterval: 1 })) void event;
  })();
  assert.ok(await waitUntil(() => peer.polls() >= 351, 60_000), "跑满 350 拍");
  ac.abort();
  child.kill();
  await drain.catch(() => {});
  assert.equal(heap.length, 2);
  const grewMB = (heap[1] - heap[0]) / 1024 / 1024;
  assert.ok(grewMB < 20, `300 拍后堆增长 ${grewMB.toFixed(1)} MB（不摘等待时约 60 MB）`);
});

// ===== ⑥i 本轮主轮请求链（2026-10-15，TD-291 探针事实 + bundle 核证） =====
//
// 额度耗尽的长静默形态：zcode 在按 delayMs 退避重试本轮主轮请求（通知
// `v4/telemetry/event` kind=model.request.status）。重试等待期流分片、进程活动、
// 工作树变化三项体征都看不到它——第四种生命体征让停滞门在退避窗内不误判停滞，
// 窗过仍无进展照旧收口，收口文案末尾带本轮主轮请求链的有界上游摘要（闭集
// status + 整数 statusCode + attempt/maxAttempts，绝不带 reason）。夹具与 ⑥d 同
// 款：假钟 +30s/拍，prime 在 n=3，停滞门自 n=13（静默 300s floor）起每拍到点。
const TURN_ID = "turn_fx_main_1";
const turnStarted = (turnId = TURN_ID, sessionId = SESSION_ID) => [
  "v4/telemetry/event",
  { kind: "turn.started", sessionId, turnId, version: 1, eventId: "ev_ts", eventSeq: 1, occurredAt: "2026-10-15T00:00:00.000Z" },
];
const turnTerminal = (turnId = TURN_ID, sessionId = SESSION_ID) => [
  "v4/telemetry/event",
  { kind: "turn.terminal", sessionId, turnId, version: 1, eventId: "ev_tt", eventSeq: 99, occurredAt: "2026-10-15T00:01:00.000Z", status: "failed", resultType: "failed", durationMs: 60000 },
];
const reqStatus = (over = {}) => [
  "v4/telemetry/event",
  {
    kind: "model.request.status",
    sessionId: SESSION_ID,
    turnId: TURN_ID,
    requestId: "req_a",
    querySource: "main_turn",
    status: "model_request_started",
    attempt: 1,
    maxAttempts: 11,
    ...over,
  },
];

test("zcode ⑥i: 退避窗内停滞门不收口、落节流的 provider_retry；窗过仍无进展即收口，文案带上游摘要", async () => {
  // 每拍安排一次新的退避（新 attempt ⇒ 新 key ⇒ 续命窗不断重立，delayMs 120s ⇒
  // 窗覆盖其后 5 拍）：n=13 起停滞门每拍到点但持续续命到 n=30 正常完成。
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 30) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus());
      if (tick >= 4) {
        peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: tick - 3, requestId: `req_${tick - 3}`, delayMs: 120_000, statusCode: 429, retryable: true }));
      }
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "退避窗内的重试等待不是停滞——续命到正常完成");
  assert.ok(!JSON.stringify(events).includes("turn stalled"));
  // 续命即落零载荷事实（60s 节流；门自 n=13 起每拍到点 ⇒ n=13/15/17/…各一条，
  // 直到 n=30 完成）。
  const retries = events.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry");
  assert.ok(retries.length >= 5, `provider_retry 至少每分钟一条（实际 ${retries.length}）`);
  assert.ok(retries.length <= 9, "节流在场（每 60s 至多一条，不是每拍一条）");
  assert.deepEqual(retries[0], { kind: "runtime_activity", status: "provider_retry" }, "零载荷：不带状态码、次数、延迟");
  child.kill();

  // 同一夹具停发退避安排：最后一个窗（tick 10，t=300s，delayMs 120s ⇒ 窗至 450s）
  // 过后仍无进展 → n=16（t=450，窗不再 > 当前）收口，文案末尾带最后状态摘要。
  fakeNow = 0;
  const closed = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const closedEvents = await collect(closed.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = closed.peer.polls();
      if (tick === 1) closed.peer.notify(...turnStarted());
      if (tick === 2) closed.peer.notify(...reqStatus());
      if (tick >= 4 && tick <= 10) {
        closed.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: tick - 3, requestId: `req_${tick - 3}`, delayMs: 120_000, statusCode: 429, retryable: true }));
      }
    },
  });
  const closedDone = closedEvents.at(-1);
  assert.equal(closedDone.reason, "failed");
  assert.match(closedDone.error, /turn stalled/);
  assert.match(
    closedDone.error,
    /; upstream: last main-turn request model_retry_scheduled \(statusCode 429, attempt 7\/11\)$/,
    "窗过收口：文案末尾带链尾摘要（最后一个安排 = tick 10 = attempt 7）",
  );
  assert.equal(closed.peer.polls(), 16, "窗至 450s（120+120+30 余量），n=16（t=450）收口");
  closed.child.kill();
});

test("zcode ⑥i: 同一安排（同 requestId 同 attempt）的重复通知不延长；新 attempt 才延长", async () => {
  // 腿 1：tick 4 安排一次（delayMs 30s ⇒ 窗至 120+30+30=180s），此后每拍重复同
  // 一条通知——不延长 ⇒ 窗 180s 早在停滞门（n=13，t=360）之前过期，n=13 照收。
  let fakeNow = 0;
  const dup = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const dupEvents = await collect(dup.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = dup.peer.polls();
      if (tick === 1) dup.peer.notify(...turnStarted());
      if (tick >= 4) {
        dup.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 2, requestId: "req_x", delayMs: 30_000, statusCode: 429 }));
      }
    },
  });
  assert.equal(dupEvents.at(-1).reason, "failed", "重复通知没有把窗推到门后");
  assert.equal(dup.peer.polls(), 13, "杀点与无退避时一致（n=13）");
  assert.match(
    dupEvents.at(-1).error,
    /; upstream: last main-turn request model_retry_scheduled \(statusCode 429, attempt 2\/11\)$/,
  );
  assert.equal(dupEvents.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "窗在门前已过，从未续命");
  dup.child.kill();

  // 腿 2：同样每拍一条，但 attempt 递增（= 新安排）⇒ 每拍延长 ⇒ 越过 n=13 杀点
  // 活到 n=20 正常完成。
  fakeNow = 0;
  const fresh = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 20) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")];
      },
    },
  });
  const freshEvents = await collect(fresh.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = fresh.peer.polls();
      if (tick === 1) fresh.peer.notify(...turnStarted());
      if (tick >= 4) {
        fresh.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: tick - 2, requestId: `req_${tick - 2}`, delayMs: 30_000, statusCode: 429 }));
      }
    },
  });
  assert.equal(freshEvents.at(-1).reason, "completed", "新 attempt 的安排持续延长退避窗");
  assert.ok(fresh.peer.polls() >= 20, "越过了 n=13 杀点");
  fresh.child.kill();
});

test("zcode ⑥i: failed 与 stream_stalled 本身不续命（只说明出过问题，不说明还在推进）", async () => {
  let fakeNow = 0;
  const failedOnly = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const failedEvents = await collect(failedOnly.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = failedOnly.peer.polls();
      if (tick === 1) failedOnly.peer.notify(...turnStarted());
      if (tick === 2) failedOnly.peer.notify(...reqStatus());
      if (tick === 3) failedOnly.peer.notify(...reqStatus({ status: "model_request_failed", attempt: 3, statusCode: 429, retryable: true }));
    },
  });
  assert.equal(failedEvents.at(-1).reason, "failed");
  assert.equal(failedOnly.peer.polls(), 13, "终局失败后照旧在预算处收口（无续命）");
  assert.equal(failedEvents.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0);
  assert.match(
    failedEvents.at(-1).error,
    /; upstream: last main-turn request model_request_failed \(statusCode 429, attempt 3\/11\)$/,
  );
  failedOnly.child.kill();

  fakeNow = 0;
  const stalledStream = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const stalledEvents = await collect(stalledStream.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = stalledStream.peer.polls();
      if (tick === 1) stalledStream.peer.notify(...turnStarted());
      if (tick === 2) stalledStream.peer.notify(...reqStatus());
      if (tick === 3) stalledStream.peer.notify(...reqStatus({ status: "model_stream_stalled", attempt: 3, idleMs: 600_000, timeoutMs: 600_000 }));
    },
  });
  assert.equal(stalledEvents.at(-1).reason, "failed");
  assert.equal(stalledStream.peer.polls(), 13, "流停滞不续命");
  assert.match(
    stalledEvents.at(-1).error,
    /; upstream: last main-turn request model_stream_stalled \(attempt 3\/11\)$/,
    "statusCode 缺席时摘要只带 attempt/maxAttempts",
  );
  stalledStream.child.kill();
});

// ===== 第 122 批（TD-359）：上游宣布本轮主轮请求不可重试 → 几秒内收口 =====
//
// 事故形态（2026-11-19 GLM 周额度用尽）：ZCode 3.19 收到 429/1310
// （retryable:false）后 4 秒内记下 model.request.failed，不再重试；旧实现没有
// assistant 消息就没有 step-finish，只能等零 part 预算/停滞门（实测 5 分多钟）才
// 以 failed/backend_error 结束——reliability 的观察截止先到，运行没有终态。新判据：
// 本轮链尾 failed 且 retryable:false 或 attempt 已到 maxAttempts，宽限窗内没有新的
// started/retry_scheduled 换掉链尾 → done(failed)，文案固定句 + 现有摘要。

test("zcode ⑥k: 本轮主轮请求 failed(retryable:false) → 宽限后几秒内收口（不等零 part 预算/停滞门），诊断 provider_capacity", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] }, // 零 part：与事故同形（没有 assistant 消息/step-finish）
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 3) peer.notify(...reqStatus({ status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(
    done.error,
    "zcode turn failed (upstream main-turn request failed and will not be retried); upstream: last main-turn request model_request_failed (statusCode 429, attempt 1/11)",
  );
  assert.equal(
    peer.polls(),
    9,
    "注入钟 +1s/拍：5s 宽限过后的下一拍（t=9s）收口——远早于 120 拍零 part 预算 / 300s 停滞 floor",
  );
  assert.ok(!done.error.includes("turn stalled"), "不是停滞门文案");
  assert.ok(!done.error.includes("thinking budget"), "不是零 part 预算文案");
  // 同一条真实文案装进转录交给诊断：429 摘要升级 → provider_capacity/rate_limited。
  const runId = "run_zcode_6k_upstream_fastfail";
  const d = diagnoseFailure([
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-19T16:30:00.000Z" },
    { type: "run.error", phase: "wait", runId, ts: "2026-11-19T16:30:04.000Z", error: done.error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-19T16:30:04.000Z" },
  ], runId);
  assert.equal(d.category, "provider_capacity");
  assert.equal(d.code, "rate_limited");
  child.kill();
});

test("zcode ⑥k: attempt 已到 maxAttempts（retryable:true）同样走宽限快速收口，不等到兜底门", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 3) peer.notify(...reqStatus({ status: "model_request_failed", attempt: 11, maxAttempts: 11, statusCode: 503, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(
    done.error,
    "zcode turn failed (upstream main-turn request failed and will not be retried); upstream: last main-turn request model_request_failed (statusCode 503, attempt 11/11)",
    "maxAttempts 已到 = 最后一次尝试失败，重试预算用尽",
  );
  assert.equal(peer.polls(), 9, "attempt 到顶与 retryable:false 同一条宽限路径（宽限过后即收口）");
  child.kill();
});

test("zcode ⑥k: turn.terminal 不提前收口——晚一拍到达的 step-finish 仍正常完成", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 2 ? [] : n < 6
        ? [userMsg("do the task"), stepStartMsg()]
        : [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_started", attempt: 1 }));
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      if (tick === 4) peer.notify(...turnTerminal());
    },
  });
  assert.equal(events.at(-1).reason, "completed", "terminal 到达后仍等宽限/完成判据；第 6 拍的 stop 生效");
  assert.equal(peer.polls(), 6);
  child.kill();
});

test("zcode ⑥k: terminal 先到、不可重试失败后到 → 仍等满宽限（不立即收口）", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...turnTerminal());
      if (tick === 3) peer.notify(...reqStatus({ status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(
    done.error,
    "zcode turn failed (upstream main-turn request failed and will not be retried); upstream: last main-turn request model_request_failed (statusCode 429, attempt 1/11)",
  );
  assert.equal(peer.polls(), 9, "terminal 不加速：失败候选仍要等满 5s 宽限（t=9s）");
  child.kill();
});

test("zcode ⑥k: 被替换的旧请求的重复失败不重新立候选（req_a 失败 → req_b 开始 → 迟到的 req_a 失败忽略）", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 2 ? [] : n < 12
        ? [userMsg("do the task"), stepStartMsg()]
        : [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_started", attempt: 1 }));
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      if (tick === 4) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      // 迟到的旧请求重复失败：若重新立候选，第 6 拍就会误杀，等不到第 12 拍 stop。
      if (tick === 5) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
    },
  });
  assert.equal(events.at(-1).reason, "completed", "旧请求已被 req_b 替换——它的重复失败不得立候选");
  assert.ok(!events.some((e) => e.kind === "done" && e.reason === "failed"), "从未发射快速失败");
  assert.equal(peer.polls(), 12, "第 12 拍的 step-finish(stop) 正常完成");
  child.kill();
});

test("zcode ⑥k: 同一失败的重复通知不重置宽限", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      // 同一失败（同 requestId/attempt/状态码）重复到达：不延长宽限。
      if (tick === 6) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
    },
  });
  assert.equal(events.at(-1).reason, "failed");
  assert.equal(peer.polls(), 9, "宽限仍从首见（t=4s）算起，第 9 拍收口；重复通知没有推到第 12 拍");
  child.kill();
});

test("zcode ⑥k: 跨拍到达的 retry_scheduled 清空候选——旧请求被替换后不再立候选", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : n < 10
        ? [userMsg("do the task"), stepStartMsg()]
        : [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      // 下一拍（跨拍）才到的新尝试安排：替换 req_a，清空候选。
      if (tick === 5) peer.notify(...reqStatus({ requestId: "req_b", status: "model_retry_scheduled", attempt: 2, delayMs: 60_000, statusCode: 429, retryable: true }));
    },
  });
  assert.equal(events.at(-1).reason, "completed", "跨拍 retry_scheduled 清空候选；第 10 拍正常完成");
  assert.ok(!JSON.stringify(events).includes("will not be retried"));
  assert.equal(peer.polls(), 10);
  child.kill();
});

test("zcode ⑥k: 换轮后旧轮的不可重试失败不立候选", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 2 ? [] : n < 10
        ? [userMsg("do the task"), stepStartMsg()]
        : [userMsg("do the task"), stepStartMsg(), assistantMsg("done text", "stop")]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      if (tick === 3) peer.notify(...turnStarted("turn_fx_next")); // 换轮：候选清空
      if (tick === 4) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
    },
  });
  assert.equal(events.at(-1).reason, "completed", "换轮后旧轮的失败通知不采纳；第 10 拍正常完成");
  assert.equal(peer.polls(), 10);
  child.kill();
});

test("zcode ⑥k: maxAttempts:0（上游重试预算无界）不算到顶——仍走兜底门，不早收口", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus());
      if (tick === 3) peer.notify(...reqStatus({ status: "model_request_failed", attempt: 3, maxAttempts: 0, statusCode: 429, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(peer.polls(), 13, "maxAttempts:0 = 无界预算，不按 attempt>=maxAttempts 提前收口");
  assert.match(
    done.error,
    /; upstream: last main-turn request model_request_failed \(statusCode 429, attempt 3\/0\)$/,
  );
  assert.ok(!done.error.includes("will not be retried"), "不是快速收口文案");
  child.kill();
});

test("zcode ⑥k: 不可重试失败后同批出现 retry_scheduled / model_request_started → 链尾被换掉，不早收口", async () => {
  for (const [name, followUp] of [
    ["retry_scheduled", { status: "model_retry_scheduled", attempt: 2, requestId: "req_b", delayMs: 60_000, statusCode: 429, retryable: true }],
    ["model_request_started", { status: "model_request_started", attempt: 2, requestId: "req_b" }],
  ]) {
    let fakeNow = 0;
    const scenario = await runScenario({
      peerOptions: {
        messages: (n) => (n < 6 ? [] : [userMsg("do the task"), assistantMsg("done text", "stop")]),
      },
    });
    const events = await collect(scenario.handle, {
      pollInterval: 2,
      stallClock: () => fakeNow,
      onPollTick: () => {
        fakeNow += 1_000;
        const tick = scenario.peer.polls();
        if (tick === 1) scenario.peer.notify(...turnStarted());
        if (tick === 3) {
          scenario.peer.notify(...reqStatus({ status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
          // 上游实际还在推进：失败通知与下一次尝试的首个状态同批到达。
          scenario.peer.notify(...reqStatus(followUp));
        }
      },
    });
    assert.equal(events.at(-1).reason, "completed", `${name}：链尾已换掉，不按不可重试失败收口`);
    assert.ok(!JSON.stringify(events).includes("will not be retried"), `${name}：从未发射快速失败文案`);
    scenario.child.kill();
  }
});

test("zcode ⑥k: 快照未应答的拍上不判快速失败（完成判据没跑，可能只是快照没回来）", async () => {
  let fakeNow = 0;
  let tick = 0;
  const controller = new AbortController();
  const { handle, child, peer } = await runScenario({
    // 基线之后轮询请求一直挂着：宽限过了也不能判——本拍没有快照、完成判据没跑过。
    peerOptions: { messages: (n) => (n <= 1 ? [] : null) },
  });
  const events = [];
  for await (const event of handle.events(controller.signal, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      tick += 1;
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      if (tick >= 8) controller.abort();
    },
  })) {
    events.push(event);
  }
  assert.ok(
    !events.some((e) => e.kind === "done" && String(e.error ?? "").includes("will not be retried")),
    "未应答的拍上不抢先收口（宽限已过也不判，等快照回来）",
  );
  assert.equal(peer.hungMessages(), true, "快照请求仍挂在途");
  // 中止会杀进程；收口竞态里最多出现 transport closed，绝不能是快速失败文案。
  for (const done of events.filter((e) => e.kind === "done")) {
    assert.match(String(done.error ?? ""), /zcode polling failed: zcode app-server transport closed/);
    assert.ok(!String(done.error ?? "").includes("will not be retried"));
  }
  child.kill();
});

test("zcode ⑥k: 快速门只认失败之后发出的快照——失败前发出的旧快照晚到不作证", async () => {
  let fakeNow = 0;
  let tick = 0;
  const controller = new AbortController();
  const { handle, child, peer } = await runScenario({
    // 基线之后快照请求一直挂着；由 onPollTick 指定拍补答。
    peerOptions: { messages: (n) => (n === 1 ? [] : null) },
  });
  const events = [];
  for await (const event of handle.events(controller.signal, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      tick += 1;
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      // 第 8 拍补答第 2 拍（失败前）发出的旧快照：宽限早已过，但它不能作证。
      if (tick === 8) peer.answerHungMessages([]);
      // 之后引擎会发一份新快照（发出于失败之后），第 10 拍补答——这一份才能作证。
      if (tick === 10) peer.answerHungMessages([]);
      if (tick >= 20) controller.abort();
    },
  })) {
    events.push(event);
  }
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /^zcode turn failed \(upstream main-turn request failed and will not be retried\)/);
  assert.equal(
    peer.polls(),
    3,
    "旧快照（第 2 拍发出）第 8 拍到达时被拒绝作证；第 9 拍发出、第 10 拍到达的新快照才触发收口——若旧快照被采纳，第 8 拍（polls=2）就会收口",
  );
  child.kill();
});

test("zcode ⑥k: 被替换请求的迟到通知不清当前请求的失败候选", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_started", attempt: 1 }));
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      if (tick === 4) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      if (tick === 5) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_failed", attempt: 2, statusCode: 429, retryable: false }));
      // 旧请求 req_a 的迟到通知（已被 req_b 替换）：不得清掉 req_b 的失败候选。
      if (tick === 6) peer.notify(...reqStatus({ requestId: "req_a", status: "model_retry_scheduled", attempt: 1, delayMs: 60_000, statusCode: 429, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /^zcode turn failed \(upstream main-turn request failed and will not be retried\)/,
    "旧通知没有把候选清掉——快速门照常收口（否则退回 120 拍零 part 预算）");
  assert.equal(peer.polls(), 11, "req_b 的失败候选在 t=6s 成立，5s 宽限后第 11 拍收口");
  child.kill();
});

test("zcode ⑥k: 迟到的旧请求 429 不得改写当前请求 401 的收口诊断（⑥i 续修 4）", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_started", attempt: 1 }));
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      // 当前请求 req_b 401 不可重试 → 候选。
      if (tick === 4) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_failed", attempt: 2, statusCode: 401, retryable: false }));
      // 已被替换的旧请求 req_a 迟到 429：整条忽略，不得把链尾/诊断改成额度问题。
      if (tick === 5) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      // 当前请求重发同一条 401：重复通知不重置宽限。
      if (tick === 6) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_failed", attempt: 2, statusCode: 401, retryable: false }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /; upstream: last main-turn request model_request_failed \(statusCode 401, attempt 2\/11\)$/,
    "旧请求的 429 整条忽略——链尾仍是当前请求的 401");
  const runId = "run_zcode_6k_stale_429";
  const d = diagnoseFailure([
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-19T16:30:00.000Z" },
    { type: "run.error", phase: "wait", runId, ts: "2026-11-19T16:30:04.000Z", error: done.error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-19T16:30:04.000Z" },
  ], runId);
  assert.equal(d.category, "provider_auth", "按当前请求 401 判认证类——不是额度问题");
  assert.equal(d.code, "unauthorized");
  child.kill();
});

test("zcode ⑥k: 迟到的旧请求 retry_scheduled 不得把当前 429 盖成未知（⑥i 续修 4）", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 1_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_started", attempt: 1 }));
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      // 当前请求 req_b 429 不可重试 → 候选。
      if (tick === 4) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_failed", attempt: 2, statusCode: 429, retryable: false }));
      // 已被替换的旧请求 req_a 迟到 retry_scheduled：整条忽略，不得改写链尾。
      if (tick === 5) peer.notify(...reqStatus({ requestId: "req_a", status: "model_retry_scheduled", attempt: 1, delayMs: 60_000, statusCode: 429, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /; upstream: last main-turn request model_request_failed \(statusCode 429, attempt 2\/11\)$/,
    "旧请求的 retry_scheduled 整条忽略——链尾仍是当前请求的 429");
  const runId = "run_zcode_6k_stale_retry";
  const d = diagnoseFailure([
    { type: "run.state_change", to: "running", reason: "start", runId, ts: "2026-11-19T16:30:00.000Z" },
    { type: "run.error", phase: "wait", runId, ts: "2026-11-19T16:30:04.000Z", error: done.error },
    { type: "run.state_change", to: "failed", reason: "backend_error", runId, ts: "2026-11-19T16:30:04.000Z" },
  ], runId);
  assert.equal(d.category, "provider_capacity", "按当前请求 429 判额度类——不被旧退避通知盖成 unknown");
  assert.equal(d.code, "rate_limited");
  child.kill();
});

test("zcode ⑥i: session_title 请求、别的会话、别的 turn、拿不到本轮 turnId —— 各自不采纳（无摘要收口）", async () => {
  const scenarios = {
    "session_title 的请求不采纳": (peer, tick) => {
      if (tick === 1) peer.notify(...turnStarted());
      if (tick >= 4) {
        peer.notify(...reqStatus({ querySource: "session_title", status: "model_retry_scheduled", attempt: tick, requestId: `title_${tick}`, delayMs: 120_000, statusCode: 429, transport: "http" }));
      }
    },
    "session_title 的 failed(retryable:false) 不采纳（第 122 批）": (peer, tick) => {
      if (tick === 1) peer.notify(...turnStarted());
      if (tick >= 4) {
        peer.notify(...reqStatus({ querySource: "session_title", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: false }));
      }
    },
    "别的会话的状态不采纳": (peer, tick) => {
      if (tick === 1) peer.notify(...turnStarted(TURN_ID, "sess_some_other"));
      if (tick >= 4) {
        peer.notify(...reqStatus({ sessionId: "sess_some_other", status: "model_retry_scheduled", attempt: tick, requestId: `req_${tick}`, delayMs: 120_000, statusCode: 429 }));
      }
    },
    "别的 turn 的状态不采纳": (peer, tick) => {
      if (tick === 1) peer.notify(...turnStarted());
      if (tick >= 4) {
        peer.notify(...reqStatus({ turnId: "turn_some_other_turn", status: "model_retry_scheduled", attempt: tick, requestId: `req_${tick}`, delayMs: 120_000, statusCode: 429 }));
      }
    },
    "没有 turn.started（拿不到本轮 turnId）不采纳": (peer, tick) => {
      if (tick >= 4) {
        peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: tick, requestId: `req_${tick}`, delayMs: 120_000, statusCode: 429 }));
      }
    },
  };
  for (const [name, script] of Object.entries(scenarios)) {
    let fakeNow = 0;
    const scenario = await runScenario({
      peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
    });
    const events = await collect(scenario.handle, {
      pollInterval: 2,
      stallClock: () => fakeNow,
      onPollTick: () => {
        fakeNow += 30_000;
        script(scenario.peer, scenario.peer.polls());
      },
    });
    const done = events.at(-1);
    assert.equal(done.reason, "failed", name);
    assert.equal(scenario.peer.polls(), 13, `${name}：杀点不变（n=13）`);
    assert.ok(!done.error.includes("upstream: last main-turn request"), `${name}：链尾未知，文案不带摘要`);
    assert.equal(events.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, `${name}：不续命`);
    scenario.child.kill();
  }
});

test("zcode ⑥i: 恢复链——A failed→retry_scheduled 后换了 requestId 的 B started→completed，再静默收口；摘要最后状态是 completed", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = peer.polls();
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a" }));
      if (tick === 3) {
        peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 1, statusCode: 429, retryable: true }));
        peer.notify(...reqStatus({ requestId: "req_a", status: "model_retry_scheduled", attempt: 1, delayMs: 60_000, statusCode: 429 }));
      }
      // 换 requestId 的第 2 次尝试：started 即作废在途退避窗，completed 成为链尾。
      if (tick === 5) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      if (tick === 6) peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_completed", attempt: 2 }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed", "恢复后再静默——照旧由停滞门收口（A 的窗已被 B started 作废）");
  assert.equal(peer.polls(), 13, "无在途退避窗：杀点不变");
  assert.match(
    done.error,
    /; upstream: last main-turn request model_request_completed \(attempt 2\/11\)$/,
    "已恢复的失败不当链尾：摘要最后状态是 completed（无 statusCode）",
  );
  assert.equal(events.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "A 的窗在门到点前已被作废，从未续命");
  child.kill();
});

test("zcode ⑥i: turn 结束与换轮即失效——turn.terminal 后不再续命；新 turn.started 清链，旧链尾不进摘要", async () => {
  // 腿 1：退避安排立窗后 turn.terminal 到达 → 窗立即失效（n=13 照收，摘要仍是
  // 链尾——terminal 只作废续命资格，不清链）。
  let fakeNow = 0;
  const ended = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const endedEvents = await collect(ended.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = ended.peer.polls();
      if (tick === 1) ended.peer.notify(...turnStarted());
      if (tick === 4) {
        // delayMs 240s（≤300s 采纳上界）：窗至 120+240+30=390s，本可越过 n=13 杀点。
        ended.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, delayMs: 240_000, statusCode: 429 }));
      }
      if (tick === 5) ended.peer.notify(...turnTerminal());
    },
  });
  assert.equal(endedEvents.at(-1).reason, "failed");
  assert.equal(ended.peer.polls(), 13, "turn 结束后续命资格失效，杀点不变");
  assert.match(
    endedEvents.at(-1).error,
    /; upstream: last main-turn request model_retry_scheduled \(statusCode 429, attempt 1\/11\)$/,
    "链保留：摘要仍带本轮链尾",
  );
  ended.child.kill();

  // 腿 2：换轮（另一个 turnId 的 turn.started）→ 链清空，摘要不再出现。
  fakeNow = 0;
  const nextTurn = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const nextEvents = await collect(nextTurn.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = nextTurn.peer.polls();
      if (tick === 1) nextTurn.peer.notify(...turnStarted());
      if (tick === 2) nextTurn.peer.notify(...reqStatus());
      if (tick === 3) nextTurn.peer.notify(...turnStarted("turn_fx_next"));
    },
  });
  assert.equal(nextEvents.at(-1).reason, "failed");
  assert.ok(!nextEvents.at(-1).error.includes("upstream: last main-turn request"), "换轮后旧链清空，无摘要");
  nextTurn.child.kill();
});

test("zcode ⑥i: zcode 以失败结束本轮（step-finish reason error）→ 文案带上游摘要；reason 字段绝不进文案与转录", async () => {
  // 上游每条状态都带自由文本 reason（注入假密钥字样）——实现不读、不存、不回显：
  // 摘要只含闭集 status / 整数 statusCode / attempt。失败路径取 step-finish
  // reason error（zcode 自己结束本轮的路径）。
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n < 12) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), assistantPartsMsg([{ type: "step-finish", reason: "error", tokens: STEP_TOKENS }])];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = peer.polls();
      const reason = "upstream said sk-LIVE-FAKE-KEY-9f3a quota window drained, retry pointless";
      if (tick === 1) peer.notify(...turnStarted());
      if (tick === 2) peer.notify(...reqStatus({ requestId: "req_a", reason }));
      if (tick === 3) peer.notify(...reqStatus({ requestId: "req_a", status: "model_request_failed", attempt: 10, statusCode: 429, retryable: true, reason }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(
    done.error,
    /zcode turn failed \(step-finish reason error; no verified error detail on this part — refusing to invent one\); upstream: last main-turn request model_request_failed \(statusCode 429, attempt 10\/11\)$/,
  );
  assert.ok(!JSON.stringify(events).includes("sk-LIVE-FAKE-KEY-9f3a"), "reason（自由文本）绝不进任何事件");
  assert.ok(!JSON.stringify(events).includes("quota window drained"), "reason 的内容不回显");
  child.kill();
});

// ===== ⑥i 会审修正（consult_202610151937394754iihpu sol/opus 两席 FIX_FIRST 的四条） =====
//
// ① turn.started 不能漏收：tracker 自会话建立即武装、send 帧发起即 markSent——
//    应答之前/与应答同块到达的 turn.started 也算本轮，之后的 429 进得了摘要；
//    上一轮残留（send 之前到达）只记基线，绝不被当成本轮。
test("zcode ⑥i: turn.started 在 send 应答之前、与应答同块到达都被采纳——之后的 429 进摘要", async () => {
  for (const [name, peerOptions] of [
    ["应答之前到达", { sendNotifyBefore: turnStarted() }],
    ["与应答同块到达", { sendNotifySameChunk: turnStarted() }],
  ]) {
    let fakeNow = 0;
    const scenario = await runScenario({
      peerOptions: { ...peerOptions, messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
    });
    const events = await collect(scenario.handle, {
      pollInterval: 2,
      stallClock: () => fakeNow,
      onPollTick: () => {
        fakeNow += 30_000;
        const tick = scenario.peer.polls();
        if (tick === 2) scenario.peer.notify(...reqStatus());
        if (tick === 3) scenario.peer.notify(...reqStatus({ status: "model_request_failed", attempt: 10, statusCode: 429, retryable: true }));
      },
    });
    const done = events.at(-1);
    assert.equal(done.reason, "failed", name);
    assert.equal(scenario.peer.polls(), 13, `${name}：杀点不变`);
    assert.match(
      done.error,
      /; upstream: last main-turn request model_request_failed \(statusCode 429, attempt 10\/11\)$/,
      `${name}：send 应答前/同块的 turn.started 已被采纳——链尾进摘要`,
    );
    scenario.child.kill();
  }
});

test("zcode ⑥i: 上一轮残留的 turn.started 不被当成本轮（基线排除，不绑链不续命）", async () => {
  let fakeNow = 0;
  const scenario = await runScenario({
    peerOptions: {
      // setMode 应答后（send 之前）推送另一轮的 turn.started——武装期只记基线
      staleTurnStarted: turnStarted("turn_stale_prev"),
      messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]),
    },
  });
  const events = await collect(scenario.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = scenario.peer.polls();
      // 不发本轮 turn.started；全部状态挂在残留轮的 turnId 上——若残留轮被误当
      // 本轮，failed 429 会进摘要、300s 退避会立窗续命
      if (tick >= 2) scenario.peer.notify(...reqStatus({ turnId: "turn_stale_prev", status: "model_request_failed", attempt: 11, statusCode: 429 }));
      if (tick >= 4) scenario.peer.notify(...reqStatus({ turnId: "turn_stale_prev", status: "model_retry_scheduled", attempt: 1, requestId: "req_stale", delayMs: 300_000, statusCode: 429 }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(scenario.peer.polls(), 13, "残留轮的状态不立窗——杀点不变");
  assert.ok(!done.error.includes("upstream: last main-turn request"), "残留轮不绑链：文案不带摘要");
  assert.equal(events.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "残留轮不续命");
  scenario.child.kill();
});

// ② 合法退避不止 300s：安装包在「retry-after ≤300s **或** 小于未封顶计算值」时
//    整段采纳（缺省参数、第 9 次、retry-after 400000ms ⇒ 400000ms）。采纳上界
//    是控制面自己的具名常量（1 小时）——只拒非有限/负/超界值。
test("zcode ⑥i: 400000ms 的合法退避立窗续命；超过采纳上界（1h）的值不立窗", async () => {
  let fakeNow = 0;
  const legal = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const legalEvents = await collect(legal.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = legal.peer.polls();
      if (tick === 1) legal.peer.notify(...turnStarted());
      if (tick === 2) legal.peer.notify(...reqStatus());
      if (tick === 4) legal.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 9, requestId: "req_9", delayMs: 400_000, statusCode: 429, retryable: true }));
    },
  });
  const legalDone = legalEvents.at(-1);
  assert.equal(legalDone.reason, "failed", "400s 窗（至 120+400+30=550s）盖过 360s 杀点，窗过才收口");
  assert.equal(legal.peer.polls(), 20, "n=20（t=570 ≥ 550）收口");
  assert.match(
    legalDone.error,
    /; upstream: last main-turn request model_retry_scheduled \(statusCode 429, attempt 9\/11\)$/,
  );
  assert.ok(legalEvents.some((e) => e.kind === "runtime_activity" && e.status === "provider_retry"), "退避窗内落过 provider_retry");
  legal.child.kill();

  fakeNow = 0;
  const overBound = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const overEvents = await collect(overBound.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = overBound.peer.polls();
      if (tick === 1) overBound.peer.notify(...turnStarted());
      if (tick === 2) overBound.peer.notify(...reqStatus());
      if (tick >= 4) overBound.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: tick - 3, requestId: `req_${tick - 3}`, delayMs: 3_600_001, statusCode: 429 }));
    },
  });
  assert.equal(overEvents.at(-1).reason, "failed");
  assert.equal(overBound.peer.polls(), 13, "超过采纳上界的 delayMs 不立窗——杀点不变");
  assert.equal(overEvents.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "不续命");
  assert.ok(!overEvents.at(-1).error.includes("3600001"), "越界值不回显");
  overBound.child.kill();
});

test("zcode ⑥i: 小数 delayMs（400000.5ms）同样立窗续命——采纳校验只拒非有限、负数与超界值", async () => {
  let fakeNow = 0;
  const scenario = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(scenario.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = scenario.peer.polls();
      if (tick === 1) scenario.peer.notify(...turnStarted());
      if (tick === 2) scenario.peer.notify(...reqStatus());
      if (tick === 4) scenario.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 9, requestId: "req_9", delayMs: 400_000.5, statusCode: 429, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(scenario.peer.polls(), 20, "与 400000ms 同一杀点（窗至 550000.5ms）");
  assert.ok(events.some((e) => e.kind === "runtime_activity" && e.status === "provider_retry"), "退避窗内落过 provider_retry");
  assert.ok(!done.error.includes("400000.5"), "delayMs 不进收口文案");
  scenario.child.kill();
});

// ③ 作废粘住：started/completed、turn.terminal、换轮作废续命资格后，作废前首见
//    的安排连同其重复通知不再立窗；只有作废之后新出现的安排才能。
test("zcode ⑥i: 作废粘住——重复通知不复活作废的安排；作废之后的新安排可立窗", async () => {
  // 腿 1：A 安排（req_a:1，delayMs 300s ⇒ 窗至 450s）被 B started 作废后，A 的
  // 重复通知整条忽略（第 122 批续修 4）——不复活续命窗，也不覆盖链尾摘要。
  let fakeNow = 0;
  const dead = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const deadEvents = await collect(dead.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = dead.peer.polls();
      if (tick === 1) dead.peer.notify(...turnStarted());
      if (tick === 2) dead.peer.notify(...reqStatus());
      if (tick === 4) dead.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 300_000, statusCode: 429 }));
      if (tick === 5) dead.peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      if (tick === 6) dead.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 300_000, statusCode: 429 }));
    },
  });
  assert.equal(deadEvents.at(-1).reason, "failed", "作废后的重复通知没有把窗推到门后");
  assert.equal(dead.peer.polls(), 13, "杀点与无退避时一致（n=13）");
  assert.equal(deadEvents.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "从未续命");
  assert.match(
    deadEvents.at(-1).error,
    /; upstream: last main-turn request model_request_started \(attempt 2\/11\)$/,
    "作废后的重复通知整条忽略：链尾仍是 req_b 的 started，不被旧 req_a 覆盖",
  );
  dead.child.kill();

  // 腿 2：同样作废之后，新安排（req_c:3 首见于作废之后）可以立窗——续命是
  // 上游「还在退避」的体征，不该被上一条安排的作废连坐。
  fakeNow = 0;
  const fresh = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const freshEvents = await collect(fresh.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = fresh.peer.polls();
      if (tick === 1) fresh.peer.notify(...turnStarted());
      if (tick === 2) fresh.peer.notify(...reqStatus());
      if (tick === 4) fresh.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 300_000, statusCode: 429 }));
      if (tick === 5) fresh.peer.notify(...reqStatus({ requestId: "req_b", status: "model_request_started", attempt: 2 }));
      if (tick === 6) fresh.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 300_000, statusCode: 429 }));
      if (tick === 7) fresh.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 3, requestId: "req_c", delayMs: 300_000, statusCode: 429 }));
    },
  });
  assert.equal(freshEvents.at(-1).reason, "failed");
  assert.equal(fresh.peer.polls(), 19, "新安排（t=210 立窗至 540s）盖过杀点，n=19（t=540）收口");
  assert.ok(freshEvents.some((e) => e.kind === "runtime_activity" && e.status === "provider_retry"), "新安排续命生效");
  assert.match(
    freshEvents.at(-1).error,
    /; upstream: last main-turn request model_retry_scheduled \(statusCode 429, attempt 3\/11\)$/,
  );
  fresh.child.kill();
});

// ③'' 只在首见时立窗：窗换给新安排之后，旧安排的重复通知也不延长。
test("zcode ⑥i: 安排只在首见时立窗——A → B → 重复 A，重复 A 不延长", async () => {
  // A（t=120，窗至 270s）、B（t=150，窗至 300s）都在杀点（n=13）之前到期。第 10 拍
  // 重复 A：若按当前时刻重立窗会到 300+150=450s，n=16 才收口。
  let fakeNow = 0;
  const scenario = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(scenario.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = scenario.peer.polls();
      if (tick === 1) scenario.peer.notify(...turnStarted());
      if (tick === 2) scenario.peer.notify(...reqStatus());
      if (tick === 4) scenario.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 120_000, statusCode: 429 }));
      if (tick === 5) scenario.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 2, requestId: "req_b", delayMs: 120_000, statusCode: 429 }));
      if (tick === 10) scenario.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 120_000, statusCode: 429 }));
    },
  });
  assert.equal(events.at(-1).reason, "failed");
  assert.equal(scenario.peer.polls(), 13, "重复 A 没有重立窗——杀点与没有重复通知时一致");
  assert.equal(events.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "从未续命");
  scenario.child.kill();
});

// ③' 采纳单调：换轮后旧轮的重复 turn.started 换不回旧轮，旧安排的重复通知不
//    复活（首见表不随换轮清空）；send 之前见过的任一残留轮都不被采纳。
test("zcode ⑥i: 采纳单调——旧轮的重复 turn.started 换不回旧轮，旧安排不复活；多条残留轮都不采纳", async () => {
  // 腿 1：T1 安排 A（300s）→ T2 started（换轮作废）→ T1 重复 started → A 重复。
  // T1 若被重新采纳，A 会重立窗至 t=210+330=540s，n=19 才收口。
  let fakeNow = 0;
  const back = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const backEvents = await collect(back.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = back.peer.polls();
      if (tick === 1) back.peer.notify(...turnStarted());
      if (tick === 2) back.peer.notify(...reqStatus());
      if (tick === 4) back.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 300_000, statusCode: 429 }));
      if (tick === 5) back.peer.notify(...turnStarted("turn_fx_main_2"));
      if (tick === 6) back.peer.notify(...turnStarted());
      if (tick === 7) back.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: 1, requestId: "req_a", delayMs: 300_000, statusCode: 429 }));
    },
  });
  assert.equal(backEvents.at(-1).reason, "failed");
  assert.equal(back.peer.polls(), 13, "旧安排没有复活——杀点与无退避时一致");
  assert.equal(backEvents.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "从未续命");
  assert.ok(!backEvents.at(-1).error.includes("upstream: last main-turn request"), "换轮后链清空，旧轮的通知不再进链");
  back.child.kill();

  // 腿 2：send 之前见过两条残留轮；send 之后较早那条的重复 started 不被当成本轮
  // ——挂在它上面的 failed 429 与 300s 退避都不进链、不续命。
  fakeNow = 0;
  const stale = await runScenario({
    peerOptions: {
      staleTurnStarted: [turnStarted("turn_stale_a"), turnStarted("turn_stale_b")],
      messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]),
    },
  });
  const staleEvents = await collect(stale.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = stale.peer.polls();
      if (tick === 1) stale.peer.notify(...turnStarted("turn_stale_a"));
      if (tick >= 2) stale.peer.notify(...reqStatus({ turnId: "turn_stale_a", status: "model_request_failed", attempt: 11, statusCode: 429 }));
      if (tick >= 4) stale.peer.notify(...reqStatus({ turnId: "turn_stale_a", status: "model_retry_scheduled", attempt: 1, requestId: "req_stale", delayMs: 300_000, statusCode: 429 }));
    },
  });
  assert.equal(staleEvents.at(-1).reason, "failed");
  assert.equal(stale.peer.polls(), 13, "残留轮不立窗——杀点不变");
  assert.ok(!staleEvents.at(-1).error.includes("upstream: last main-turn request"), "残留轮不绑链");
  assert.equal(staleEvents.filter((e) => e.kind === "runtime_activity" && e.status === "provider_retry").length, 0, "残留轮不续命");
  stale.child.kill();
});

// ④ 续命证词按段计数：一个连续的退避窗只计一次 attestation——收口文案里的
// "N earlier attestation(s)" 如实（按拍累计会把轮询拍数当证词数）。
test("zcode ⑥i: 续命证词按段计数——一个退避窗只计一次 attestation", async () => {
  let fakeNow = 0;
  const scenario = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]) },
  });
  const events = await collect(scenario.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = scenario.peer.polls();
      if (tick === 1) scenario.peer.notify(...turnStarted());
      if (tick === 2) scenario.peer.notify(...reqStatus());
      if (tick >= 4 && tick <= 10) scenario.peer.notify(...reqStatus({ status: "model_retry_scheduled", attempt: tick - 3, requestId: `req_${tick - 3}`, delayMs: 120_000, statusCode: 429, retryable: true }));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.equal(scenario.peer.polls(), 16, "窗至 450s，n=16 收口（与既有退避夹具同款）");
  // 门到点的 n=13/14/15 三拍都在同一个退避窗内续命——按段计数 = 1（按拍会是 3）
  assert.match(done.error, /; 1 earlier attestation\(s\) since the last progress;/, "一个连续续命段只计一次证词");
  assert.ok(!/; [23] earlier attestation/.test(done.error), "不再把轮询拍数当证词数");
  scenario.child.kill();
});


// 反例③的在场分支见 ⑥b（补强）；此处钉思考预算本身的界：silentTimeout 缺席、
// 零 part 恒持续 → 120 拍有界收口（第二轮起与 NO_PROGRESS_POLL_LIMIT 解耦的
// 固定值，取值沿用上轮裁定）——绝不无限等待、也绝不在停滞门抢先。
test("zcode ⑥e: 思考预算收口——零 part 恒持续 + silentTimeout 缺席 → 120 拍 bounded fail（非停滞门抢先）", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const events = await collect(handle, { pollInterval: 1 });
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /thinking budget exceeded/);
  assert.match(done.error, /for 120 consecutive polls/, "预算值 = 固定 120（已与 NO_PROGRESS_POLL_LIMIT 解耦——改动须有意识更新本钉）");
  assert.match(done.error, /silentTimeout absent/);
  // 恰 121 次轮询（基线 + 120 事件拍）——既非停滞门抢先、也非无限等待。
  assert.equal(peer.polls(), 121);
  child.kill();
});

// 反例④（第二轮 live 实测形状：run_20261001203009794bb6add + 1s 轮询 part 时间
// 线）——echo → step-start 之后模型步间 reasoning 静默（实测 8-14s），之后才
// step-finish。本反例静默 20 拍：> 旧 8 拍门（旧门会在第 11 拍误杀）、< 新门
// 60 拍 → 必须放行到正常完成。这是门限 8→60 的直接回归钉：回退常量本测试即红。
test("zcode ⑥f: 反例④——echo+step-start 后步间静默 20 拍再 step-finish → 不被杀、正常完成（GLM-5.3 live 形状）", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      // 拍号脚本（live 时间线的确定性缩放）：基线 → 第 2 拍 echo（live t=1s）→
      // 第 3 拍 step-start（live t=4s）→ 第 4..23 拍静默 20 拍（live t=4s~18s 的
      // 步间 reasoning）→ 第 24 拍 step-finish(stop)（live t=18s）。
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task")];
        if (n <= 23) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("answer")];
      },
    },
  });
  const events = await collect(handle, { pollInterval: 2 });
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "completed", "步间静默 20 拍（> 旧 8 拍门）的轮次必须放行到完成");
  assert.ok(!JSON.stringify(events).includes("turn stalled"), "绝不 turn stalled");
  assert.ok(!JSON.stringify(events).includes("thinking budget"), "零 part 预算不适用（第 2 拍起已有产出）");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant.length, 1);
  assert.equal(assistant[0].parts[0].text, "answer", "echo 被剔除、step-start 不投影——正常发射序列");
  // 确定性拍号：基线 + 23 个事件拍（第 24 拍完成收口）——静默段恰 20 拍（n=4..23）。
  assert.equal(peer.polls(), 24);
  child.kill();
});

// ===== ⑭ 第 332 批：逐请求速度遥测（v4/telemetry/model-request-metrics → model_request）=====
//
// 上游事实（ZCode 4.2.1 真机 GLM 轮实测，src/backends/zcode.js 注释在案）：每个请求
// 完成后 app-server 在独立方法上推一帧通知，紧跟该请求的 model_request_completed、
// 先于 turn.terminal。产出 numbers-only 的 model_request 事件供 Owner 看板汇总速度；
// 纯遥测——不算体征/进度/证据，不碰任何收口门；每个 requestId 恰一条，已完成的
// 请求不因下一次尝试已开始而被剔除（不用 tracker 的 superseded 规则）。
const metricsParams = (over = {}) => ({
  version: 1,
  kind: "model.request.metrics",
  sessionId: SESSION_ID,
  turnId: TURN_ID,
  requestId: "req_speed_1",
  querySource: "main_turn",
  occurredAt: 1797675101239,
  durationMs: 12803,
  timeToFirstContentMs: 6642,
  inputTokens: 37201,
  outputTokens: 353,
  cacheReadTokens: 0,
  providerId: "bigmodel-api",
  modelId: "GLM-5.3",
  eventId: "ev_m1",
  eventSeq: 7,
  ...over,
});
const notifyMetrics = (peer, over = {}) => peer.notify("v4/telemetry/model-request-metrics", metricsParams(over));
const modelRequestsOf = (events) => events.filter((e) => e.kind === "model_request");

test("zcode ⑭: 速度遥测 decode 记录——turn.started 在 send 应答同块到达也采纳，数字逐字", async () => {
  for (const [name, extra] of [
    ["常规时序", {}],
    ["通知与 send 应答同块到达（先于 session/send 返回）", { sendNotifySameChunk: turnStarted() }],
  ]) {
    const { handle, child, peer } = await runScenario({
      peerOptions: {
        ...extra,
        messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), assistantMsg("answer")]),
      },
    });
    const events = await collect(handle, {
      pollInterval: 2,
      onPollTick: () => {
        if (peer.polls() === 1) {
          peer.notify(...turnStarted());
          notifyMetrics(peer);
        }
      },
    });
    const records = modelRequestsOf(events);
    assert.equal(records.length, 1, `${name}：恰一条`);
    assert.deepEqual(
      records[0],
      {
        kind: "model_request",
        basis: "decode",
        outputTokens: 353,
        generationMs: 12803 - 6642,
        firstTokenMs: 6642,
        endedAtMs: 1797675101239,
      },
      `${name}：decode 口径 = 首字起算（durationMs - timeToFirstContentMs），endedAtMs = occurredAt`,
    );
    assert.equal(events.at(-1).reason, "completed", name);
    child.kill();
  }
});

test("zcode ⑭: 速度遥测 step 记录——没有首字字段时整步耗时", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), assistantMsg("answer")]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    onPollTick: () => {
      if (peer.polls() === 1) {
        peer.notify(...turnStarted());
        notifyMetrics(peer, { requestId: "req_step", timeToFirstContentMs: undefined });
      }
    },
  });
  assert.deepEqual(
    modelRequestsOf(events),
    [{ kind: "model_request", basis: "step", outputTokens: 353, generationMs: 12803, endedAtMs: 1797675101239 }],
    "step 口径 = 整个 durationMs（含首字等待）",
  );
  child.kill();
});

test("zcode ⑭: 一轮两次请求 → 两条记录按到达序、都在 done 之前；同一 requestId 两次 = 重复只记首见", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), assistantMsg("answer")]) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    onPollTick: () => {
      const tick = peer.polls();
      if (tick === 1) {
        peer.notify(...turnStarted());
        notifyMetrics(peer, { requestId: "req_a", outputTokens: 100, occurredAt: 1000 });
      }
      if (tick === 2) {
        notifyMetrics(peer, { requestId: "req_b", outputTokens: 200, occurredAt: 2000 });
        // 重复 requestId：换一组数字也不发第二条。
        notifyMetrics(peer, { requestId: "req_a", outputTokens: 999, occurredAt: 3000 });
      }
    },
  });
  assert.deepEqual(
    modelRequestsOf(events).map((r) => [r.outputTokens, r.endedAtMs]),
    [[100, 1000], [200, 2000]],
    "到达序两条，重复的 req_a 不重发",
  );
  const doneAt = events.findIndex((e) => e.kind === "done");
  assert.ok(events.slice(0, doneAt).some((e) => e.kind === "model_request"), "两条记录都在 done 之前");
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

test("zcode ⑭: 记录在轮还在跑时就发出（一拍内落转录，不等完成）", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      // 第 3..8 拍只有 step-start（无 step-finish → 不完成），第 9 拍才收口。
      messages: (n) => {
        if (n <= 2) return [];
        if (n <= 8) return [userMsg("do the task"), stepStartMsg()];
        return [userMsg("do the task"), stepStartMsg(), assistantMsg("answer")];
      },
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    onPollTick: () => {
      if (peer.polls() === 1) {
        peer.notify(...turnStarted());
        notifyMetrics(peer);
      }
    },
  });
  const recordAt = events.findIndex((e) => e.kind === "model_request");
  const messageAt = events.findIndex((e) => e.kind === "message" && e.role === "assistant");
  assert.ok(recordAt !== -1, "记录在场");
  assert.ok(recordAt < messageAt, "记录先于回答落转录——轮还在跑时就已发出");
  assert.ok(recordAt < events.findIndex((e) => e.kind === "done"));
  assert.equal(events.at(-1).reason, "completed");
  child.kill();
});

test("zcode ⑭: 不收的形状——无效数字/别的 querySource/别的会话零记录；轮未被采纳时连合法形状也零记录", async () => {
  // 腿 1：turn 已采纳——首字字段在场但不合法（负数/非有限/不小于 durationMs/非数字）
  // 整条不发，绝不回退成 step 口径；durationMs/outputTokens 缺席或不合法同弃；
  // querySource 不是 main_turn、sessionId 不是本运行的也不发。
  // 腿 2：从没有 turn.started（轮从未被采纳）——连逐字合法的形状也不发。
  for (const [name, turn] of [
    ["轮已采纳", turnStarted()],
    ["轮从未采纳", null],
  ]) {
    const { handle, child, peer } = await runScenario({
      peerOptions: { messages: (n) => (n <= 2 ? [] : [userMsg("do the task"), assistantMsg("answer")]) },
    });
    const events = await collect(handle, {
      pollInterval: 2,
      onPollTick: () => {
        if (peer.polls() !== 1) return;
        if (turn) peer.notify(...turn);
        notifyMetrics(peer, { requestId: "r_title", querySource: "session_title" });
        notifyMetrics(peer, { requestId: "r_sub", querySource: "subagent" });
        notifyMetrics(peer, { requestId: "r_sess", sessionId: "sess_other" });
        notifyMetrics(peer, { requestId: "r_neg", timeToFirstContentMs: -1 });
        notifyMetrics(peer, { requestId: "r_nan", timeToFirstContentMs: Number.NaN });
        notifyMetrics(peer, { requestId: "r_big", timeToFirstContentMs: 12803 });
        notifyMetrics(peer, { requestId: "r_null", timeToFirstContentMs: null });
        notifyMetrics(peer, { requestId: "r_nodur", durationMs: undefined });
        notifyMetrics(peer, { requestId: "r_negdur", durationMs: -5 });
        notifyMetrics(peer, { requestId: "r_inf", durationMs: Number.POSITIVE_INFINITY });
        notifyMetrics(peer, { requestId: "r_nout", outputTokens: undefined });
        notifyMetrics(peer, { requestId: "r_negout", outputTokens: -1 });
        if (!turn) notifyMetrics(peer, { requestId: "r_valid" });
      },
    });
    assert.deepEqual(modelRequestsOf(events), [], `${name}：一条不发`);
    assert.equal(events.at(-1).reason, "completed", `${name}：遥测不影响收口`);
    child.kill();
  }
});

test("zcode ⑭: 只有遥测通知也照旧被停滞门在同一拍收口——遥测不是体征、不是进度", async () => {
  const messages = (n) => (n <= 2 ? [] : [userMsg("do the task"), stepStartMsg()]);
  let fakeNow = 0;
  const quiet = await runScenario({ peerOptions: { messages } });
  const quietEvents = await collect(quiet.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(quietEvents.at(-1).reason, "failed");
  assert.match(quietEvents.at(-1).error, /turn stalled/);
  assert.equal(quiet.peer.polls(), 13, "基线：静默 300s 停滞门在 n=13 收口");

  fakeNow = 0;
  const withMetrics = await runScenario({ peerOptions: { messages } });
  const metricsEvents = await collect(withMetrics.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = withMetrics.peer.polls();
      if (tick === 1) withMetrics.peer.notify(...turnStarted());
      // 每拍一条新 requestId 的合法遥测——若遥测被当成进度/体征，门就被推走。
      if (tick >= 2) notifyMetrics(withMetrics.peer, { requestId: `req_t${tick}`, occurredAt: 1797675101239 + tick });
    },
  });
  const done = metricsEvents.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /turn stalled/);
  assert.equal(withMetrics.peer.polls(), 13, "杀点与无遥测时逐拍一致");
  assert.ok(modelRequestsOf(metricsEvents).length >= 5, "前提：记录确实在发——测的是它们续命不了");
  withMetrics.child.kill();
  quiet.child.kill();
});

test("zcode ⑭: 失败收口（传输关闭）也带上已到的记录——done 之前发出", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 2) return [];
        if (n === 3) return [userMsg("do the task"), stepStartMsg()];
        return null; // 第 4 拍起挂起这一拍：传输由下面的消费循环关闭
      },
    },
  });
  const events = [];
  for await (const event of handle.events(new AbortController().signal, {
    pollInterval: 2,
    onPollTick: () => {
      if (peer.polls() === 1) {
        peer.notify(...turnStarted());
        notifyMetrics(peer);
      }
      // 第 4 拍挂起的轮询在途：这一拍开头直接关闭传输（挂起拍没有事件，消费循环里
      // 没有机会动手）。
      if (peer.polls() >= 4) peer.closeTransport(0);
    },
  })) {
    events.push(event);
  }
  const recordAt = events.findIndex((e) => e.kind === "model_request");
  assert.ok(recordAt !== -1, "已到的记录不因失败收口而丢");
  assert.equal(events.at(-1).kind, "done");
  assert.equal(events.at(-1).reason, "failed", "传输关闭 = 失败收口");
  assert.ok(recordAt < events.length - 1, "记录在 failed done 之前");
  child.kill();
});

// ===== ⑦ 通信失败 = 进程死 =====

test("zcode ⑦: 轮询中进程死 → done(failed, transport closed)", async () => {
  // B′ 根修：夹具一次性构造（跨拍同 id——每拍重建会在身份前缀校验下被读成历史变异）。
  const msgs = [userMsg("do the task")];
  const { child, handle } = await runScenario({
    peerOptions: { messages: () => msgs },
  });
  const collectPromise = collect(handle);
  child.end(1);
  const events = await collectPromise;
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /transport closed/);
});

// 第 83 批 A：子进程死后写 stdin（EPIPE）不得打死 runner。
//
// 现场（2026-11-07）：zcode app-server 退出后，下一次 child.stdin.write 的回调
// 收到 EPIPE，**同时** stdin 发出无人监听的 'error' 事件——后台 runner 整个进程
// 退出码 1，转录停在 running。writeLine 的回调本就拒掉在途请求（轮询循环按
// "请求被拒"收口 failed），⑦d 钉的是：子进程已死而 close 尚未到达（EPIPE 先于
// close，与现场同时序）时，写失败照常以 failed 收口、测试进程不崩。删掉 zcode.js
// 的常驻 stdin 'error' 监听后，helper 里的 emit("error") 无监听 → 未捕获异常 →
// 本测试文件判红。
function breakStdin(child) {
  // 断管：就地破坏同一个 stdin 对象（对象身份不变——backend 在 spawn 时挂上的
  // 常驻 'error' 监听正是挂在它上面；换对象会把监听留在旧流上，测不到实现）。
  // 每次 write 的回调收到错误，同时（与真实流同一次序：先回调、后事件）发出
  // 'error' 事件；EPIPE 之后才轮到 close。真实流的错误由 OS 异步送达，这里用
  // setImmediate 模拟同样的异步时序。
  const stdin = child.stdin;
  stdin.write = (_data, cb) => {
    const error = new Error("write EPIPE");
    setImmediate(() => {
      child.exitCode = 0; // EPIPE 先到，close 随后（_kill 对已退出进程是幂等 no-op）
      (typeof cb === "function" ? cb : () => {})(error);
      stdin.emit("error", error);
      // close 再晚一拍：让写回调的拒绝先被消费（现场的 EPIPE 也先于 close 到达）。
      setImmediate(() => child.emit("close", 0, null));
    });
    return true;
  };
}

test("zcode ⑦d: 轮询中子进程死、stdin 断（EPIPE 先于 close）→ 照常 done(failed, zcode polling failed)，进程不崩", async () => {
  const { child, peer, handle } = await runScenario({
    peerOptions: { messages: () => [] },
  });
  const collectPromise = collect(handle);
  // 等首个轮询拍落定，然后"子进程死亡"：stdin 断（不先 emit close——现场里
  // EPIPE 比子进程的 close 事件先到）。
  assert.ok(await waitUntil(() => peer.polls() >= 1), "先有正常轮询拍");
  peer.detachStdinReader();
  breakStdin(child);
  const events = await collectPromise;
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /^zcode polling failed:.*EPIPE/,
    "失败文本照现有口径（请求被拒 = 进程死）");
});

test("zcode ⑦b: spawn 握手期进程死 → spawn 上抛（transport closed）；失败清理走注入 killFn", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const peer = fakeZcodePeer(child, { hangCreate: true, messages: () => [] });
  const spawnPromise = backend.spawn(makeAgent(), { prompt: "x" });
  assert.ok(await waitUntil(() => peer.framesOf("session/create").length === 1));
  child.end(1);
  await assert.rejects(() => spawnPromise, /transport closed/);
  // #3：killFn 照注入（守卫 ⑪ 钉全部构造处）。此处进程在失败清理前已死
  // （child.end 置 exitCode）——_kill 对已退出进程是幂等 no-op，killFn 不被调用
  // 是正确行为（绝不对已死 pid 启动树杀）。
  assert.equal(kill.calls.length, 0, "进程已死：失败清理是幂等 no-op（killFn 零调用）");
});

test("zcode ⑦c: session/messages 响应缺 messages 数组 → fail-closed（spawn 基线 + 轮询两处）", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const lines = readline.createInterface({ input: child.stdin });
  lines.on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.method === "session/create") {
      child.stdout.write(JSON.stringify({ id: frame.id, result: { session: { sessionId: SESSION_ID } } }) + "\n");
      return;
    }
    if (frame.method === "session/setModel") {
      child.stdout.write(JSON.stringify({ id: frame.id, result: {} }) + "\n");
      return;
    }
    // 基线 messages 响应缺 messages 数组。
    child.stdout.write(JSON.stringify({ id: frame.id, result: {} }) + "\n");
  });
  await assert.rejects(
    () => backend.spawn(makeAgent(), { prompt: "x" }),
    /session\/messages response malformed/,
  );
});

test("zcode ⑦d: stdout 非 JSON 行 → 协议破裂 done(failed)（fail-closed，不静默吞）", async () => {
  const msgs = [userMsg("do the task")];
  const { child, handle } = await runScenario({
    peerOptions: { messages: () => msgs },
  });
  const collectPromise = collect(handle);
  child.stdout.write("this is not json\n");
  const events = await collectPromise;
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /non-JSON stdout line/);
});

// ===== ⑧ abort：session/stop + 树杀两层（auditor #4：幂等/诚实措辞/传输已关不抛） =====

test("zcode ⑧: abort 调 session/stop {sessionId}；失败腿抛固定错误（措辞只声明「树杀已启动」）", async () => {
  const ok = await runScenario({ peerOptions: { messages: () => [userMsg("do the task")] } });
  await ok.handle.abort();
  const stops = ok.peer.framesOf("session/stop");
  assert.equal(stops.length, 1, "abort 恰发一次 session/stop");
  assert.deepEqual(stops[0].params, { sessionId: SESSION_ID });
  assert.notEqual(ok.child.exitCode, null, "注入 killFn 被调用（fake kill 置 exitCode）");
  // stop 请求绝不带 jsonrpc；应答帧（result）不是请求。
  assert.equal(Object.hasOwn(stops[0], "jsonrpc"), false);

  const failing = await runScenario({
    peerOptions: {
      messages: () => [userMsg("do the task")],
      stopError: { code: -32000, message: "unknown shape" },
    },
  });
  await assert.rejects(
    () => failing.handle.abort(),
    /zcode abort: session\/stop failed.*launched as the backstop \(launching the kill is not a verified kill/,
    "#4② 诚实措辞：taskkill 启动 ≠ 树杀成功——检查退出码前不得断言 killed",
  );
  assert.notEqual(failing.child.exitCode, null, "stop 失败也启动树杀（注入 killFn 观察到）");
});

test("zcode ⑧b: abort 幂等——共享 Promise 复用首次结果，二次调用不重发 stop、拒绝原样重放", async () => {
  const ok = await runScenario({ peerOptions: { messages: () => [userMsg("do the task")] } });
  const p1 = ok.handle.abort();
  const p2 = ok.handle.abort();
  assert.equal(p1, p2, "二次调用返回同一共享 Promise（#4①）");
  await p1;
  await p2;
  assert.equal(ok.peer.framesOf("session/stop").length, 1, "两次调用只发一次 session/stop");
  assert.equal(ok.killCalls.length, 1, "两次调用只杀一次树（注入 killFn 计数）");

  // 失败腿同样幂等：首次的拒绝原样重放（同一 Error 实例），不重发 stop、不再杀树。
  const failing = await runScenario({
    peerOptions: {
      messages: () => [userMsg("do the task")],
      stopError: { code: -32000, message: "unknown shape" },
    },
  });
  const err1 = await failing.handle.abort().then(() => null, (e) => e);
  const err2 = await failing.handle.abort().then(() => null, (e) => e);
  assert.ok(err1 instanceof Error, "首次 abort 拒绝（stop 失败如实上抛）");
  assert.equal(err1, err2, "二次调用复用首次的拒绝（同 Error 实例）");
  assert.equal(failing.peer.framesOf("session/stop").length, 1, "失败腿也只发一次 stop");
  assert.equal(failing.killCalls.length, 1, "失败腿也只杀一次树");
});

test("zcode ⑧c: 传输已关（进程死）后 abort 不抛、不发 stop——无可停止物（#4①）", async () => {
  const scenario = await runScenario({
    peerOptions: { messages: () => [userMsg("do the task")] },
  });
  // 终态前杀进程（模拟 RunManager 侧 signal 先杀——abort() 的 stop 仅在进程仍活
  // 时可达，两层语义见 zcode.js abort 注释）。
  scenario.child.end(1);
  await assert.doesNotReject(() => scenario.handle.abort(), "传输已关：不试 stop、不抛");
  await assert.doesNotReject(() => scenario.handle.abort(), "幂等复用同一（已 resolve 的）结果");
  assert.equal(scenario.peer.framesOf("session/stop").length, 0, "进程已死，stop 无人应答——绝不发");
});

test("zcode ⑧d: 状态面穷举——终态后 abort 幂等 no-op；协议破裂（fatal 但进程活）如实上抛", async () => {
  // 状态 1：终态已发射（completed 轮回收完毕）——abort 是幂等 no-op，不发 stop。
  const done1 = await runScenario({
    peerOptions: { messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("answer")]) },
  });
  const events = await collect(done1.handle);
  assert.equal(events.at(-1).reason, "completed");
  await assert.doesNotReject(() => done1.handle.abort(), "终态后 abort = no-op（进程已回收）");
  assert.equal(done1.peer.framesOf("session/stop").length, 0, "终态后绝不发 stop");

  // 状态 2：协议破裂（fatalError 置位）但进程仍活、终态未发射——stop 请求被 fatal
  // 短路拒绝，如实上抛固定错误且树杀仍被启动（诚实措辞：启动 ≠ 树杀成功）。
  const fatal = await runScenario({
    peerOptions: { messages: () => [userMsg("do the task")] },
  });
  fatal.child.stdout.write("this is not json\n");
  await assert.rejects(
    () => fatal.handle.abort(),
    /zcode abort: session\/stop failed.*launched as the backstop/,
    "fatal-but-alive：stop 不可达，失败如实上抛 + 树杀已启动",
  );
  assert.equal(fatal.killCalls.length, 1, "树杀仍被启动（注入 killFn 观察到）");
});

// ===== ⑨ resume 轮：先装载（session/resume）再 setModel→send（auditor #1）=====

const RESUME_ROUTING = {
  mode: "lead_workspace",
  opaqueUuid: "00000000-0000-4000-8000-000000000000",
  turn: "resume",
  priorRunId: "run_20261001000000000aaaaa",
};

// resume 场景的历史：含 assistant+step-finish(stop)——历史尾部即是一个"完成形状"，
// 任何以历史 stop 判完成的实现都会在这里误报（⑨/⑨c 的基线正确性证明用）。
const RESUME_HISTORY = [userMsg("old question"), assistantMsg("old answer")];

test("zcode ⑨: resume 轮不 create，先 session/resume 装载 → setModel → setMode → send（次序固定）", async () => {
  const prior = "sess_prior_run_1";
  const { peer, handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: prior },
    peerOptions: {
      messages: (n) => (n <= 1
        ? RESUME_HISTORY
        : [...RESUME_HISTORY, userMsg("continue"), assistantMsg("answer")]),
    },
  });
  assert.equal(peer.framesOf("session/create").length, 0, "resume 轮绝不 create");
  // #1 次序链：resume 先于 setModel 先于 send（上游会话表每进程一张，zcode.cjs:
  // 15262；setModel 走 requireSession——15256 QKo→15245 Xy，未装载必抛
  // "Session is not active"）。
  const resume = peer.framesOf("session/resume")[0];
  assert.ok(resume, "resume 轮必须先发 session/resume");
  assert.deepEqual(resume.params, { sessionId: prior, toolDenylist: ZCODE_TOOL_DENYLIST },
    "resume params = 前任 sess_ id + toolDenylist（worker 不带使用者个人技能）");
  const indexOf = (method) => peer.clientFrames.findIndex((f) => f.method === method);
  assert.ok(indexOf("session/resume") < indexOf("session/setModel"), "resume 先于 setModel");
  assert.ok(indexOf("session/setModel") < indexOf("session/setMode"), "setModel 先于 setMode（写许可放开同 setModel 一样每次派发生效）");
  assert.ok(indexOf("session/setMode") < indexOf("session/send"), "setMode 先于 send");
  const setModel = peer.framesOf("session/setModel")[0];
  assert.equal(setModel.params.sessionId, prior, "setModel 作用于前任会话（配置模型每次派发生效）");
  assert.deepEqual(
    peer.framesOf("session/setMode")[0].params,
    { sessionId: prior, mode: "yolo" },
    "setMode 同样作用于前任会话（resume 轮的写许可不豁免——fail-closed 同款）",
  );
  assert.deepEqual(peer.framesOf("session/send")[0].params, { sessionId: prior, content: "continue" });
  // 基线含历史（含历史 step-finish(stop)）：完成判定只认基线之后的 parts——历史
  // 文本/stop 永不重放。
  assert.equal(handle.backendSessionId, prior, "resume 轮 backendSessionId = 前任 native id");
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "completed");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistant[0].parts[0].text, "answer", "只投影本轮 answer——历史 old answer 不重放");
  child.kill();
});

test("第 163 批：consult_lineage 续接走同一条 session/resume 通道（次序与参数不变）", async () => {
  const prior = "sess_prior_consult_1";
  const { peer, handle, child } = await runScenario({
    task: {
      prompt: "continue",
      sessionReuse: {
        mode: "consult_lineage",
        turn: "resume",
        opaqueUuid: "11111111-1111-4111-8111-111111111111",
        priorRunId: "run_20261129160000000abcde",
      },
      priorProviderSessionId: prior,
    },
    peerOptions: {
      messages: (n) => (n <= 1
        ? RESUME_HISTORY
        : [...RESUME_HISTORY, userMsg("continue"), assistantMsg("answer")]),
    },
  });
  assert.equal(peer.framesOf("session/create").length, 0, "resume 轮绝不 create");
  assert.deepEqual(peer.framesOf("session/resume")[0].params, { sessionId: prior, toolDenylist: ZCODE_TOOL_DENYLIST },
    "consult_lineage 同样以 session/resume {sessionId, toolDenylist} 装载前任会话");
  assert.ok(peer.framesOf("session/send")[0].params.sessionId === prior, "send 作用于前任会话");
  assert.equal(handle.backendSessionId, prior);
  child.kill();
});
test("zcode ⑨b: resume 轮 prior id 缺失/占位 → 派发前拒绝（spawn + preflight 双拒绝点）", async () => {
  const child = makeFakeChild();
  const spawnCalls = [];
  const backend = new ZcodeBackend({
    spawnFn: (binary, args, opts) => {
      spawnCalls.push({ binary, args, opts });
      return child;
    },
    killFn: fakeKill().killFn,
  });
  for (const bad of [undefined, "", "proc_424243"]) {
    await assert.rejects(
      () => backend.spawn(makeAgent(), {
        prompt: "x",
        sessionReuse: { ...RESUME_ROUTING },
        ...(bad === undefined ? {} : { priorProviderSessionId: bad }),
      }),
      /prior provider session id.*refusing instead of silently starting a fresh zcode conversation/s,
      `spawn 拒绝：${String(bad)}`,
    );
    await assert.rejects(
      () => backend.preflightInvocation(makeAgent(), {
        prompt: "x",
        sessionReuse: { ...RESUME_ROUTING },
        ...(bad === undefined ? {} : { priorProviderSessionId: bad }),
      }),
      /prior provider session id/,
      `preflight 拒绝：${String(bad)}`,
    );
  }
  // backend-owned 纯判定钩子：占位恒 false、native id 恒 true（TD188 形状）。
  assert.equal(backend.canResumeWithRecoveredSessionId("proc_424243"), false);
  assert.equal(backend.canResumeWithRecoveredSessionId("sess_ok"), true);
  assert.equal(backend.canResumeWithRecoveredSessionId(""), false);
  // 预检先于进程创建：拒绝路径上零 spawn（绝不先起 app-server 再拒绝）。
  assert.equal(spawnCalls.length, 0, "prior id 拒绝发生在 spawn 之前");
});

// auditor 完成判据反例：历史含 assistant+step-finish(stop) 的 resume 会话、新轮
// prompt 已发但新轮 parts 未现——**不得以历史 stop 判完成**（基线=历史长度切片的
// 正确性证明：历史 stop 的序号必 < baselineParts，判据的 >= 守卫必须挡住它）。
test("zcode ⑨c: 反例——历史尾部 step-finish(stop) + 新轮无新 part ≠ 完成（有界收口，零误报）", async () => {
  const { handle, child, peer } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" },
    peerOptions: {
      // 恒定历史（含尾部 stop）：新轮 prompt 已发（send accepted）但新轮 parts 永不出现。
      messages: () => RESUME_HISTORY,
    },
  });
  assert.equal(peer.framesOf("session/send").length, 1, "新轮 prompt 已发出且被接受");
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed", "绝不 completed——历史 stop 不是本轮完成信号");
  // 零 part 分相修复（2026-10-01）后，本形状（无 silentTimeout、恒零 new part）
  // 由零 part 思考预算有界收口——不是 stalled 门（停滞门在零 part 阶段不生效；
  // GLM-5.3 首 part 延迟实证 run_20261001195259045cle1ft）；不变量不变：绝不
  // completed、零消息发射。
  assert.match(done.error, /thinking budget exceeded/, "由零 part 思考预算有界收口（停滞门不在零 part 阶段生效）");
  assert.equal(
    events.filter((e) => e.kind === "message").length, 0,
    "零消息发射——历史 old answer 绝不被当作本轮 assistant 产出",
  );
  child.kill();
});

// ===== ⑨h-⑨l/⑫f B′ 根修验收（2026-10-10，双席方案会审 consult_20261010134035145ef1yzp
// + live 探针 .dev/bprime-evidence/）：身份切片反例组 =====
// 旧位置式判据（全局尾部 step-finish 且序号 ≥ 基线）在头部插入下被旧 stop 右移
// 击穿：假 completed + 发射旧答案，并连带击穿 0052 失败即弃（假 completed 让下一
// 轮照常 resume 半死会话）、run_lineage 交付链同暴露（finish 会杀死真在跑的续接
// 轮）。身份切片（锚点 U=新 user 消息；完成=parent 指向 U 的新 assistant 末位
// step-finish；变异=基线 id 序列不再前缀）从构造上关死该窗口。

test("⑨h B′: 头部插入+无新轮 → 具名 history mutated 失败、零消息（旧位置判据=假 completed+发射旧答案）", async () => {
  const history = [userMsg("old question"), assistantMsg("old answer")];
  const inserted = [
    { role: "user", info: { id: fixtureId("msg"), role: "user" }, parts: [{ type: "text", text: "head inserted", id: fixtureId("part") }] },
    ...history,
  ];
  const { handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" },
    peerOptions: { messages: (n) => (n <= 1 ? history : inserted) },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  assert.match(done.error, /history mutated non-append/, "变异具名（前缀击穿），绝不静默续用错位快照");
  assert.equal(events.filter((e) => e.kind === "message").length, 0, "旧答案绝不发射");
  child.kill();
});

test("⑨i B′: 头部插入+真新轮完成 → v1 保守仍具名失败（变异已确认，归属不可信）", async () => {
  const history = [userMsg("old question"), assistantMsg("old answer")];
  const u1 = userMsg("continue");
  const a1 = assistantMsg("new answer");
  const inserted = [
    { role: "user", info: { id: fixtureId("msg"), role: "user" }, parts: [{ type: "text", text: "head inserted", id: fixtureId("part") }] },
    ...history, u1, a1,
  ];
  const { handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" },
    peerOptions: { messages: (n) => (n <= 1 ? history : inserted) },
  });
  const events = await collect(handle);
  assert.equal(events.at(-1).reason, "failed");
  assert.match(events.at(-1).error, /history mutated non-append/);
  assert.equal(events.filter((e) => e.kind === "message").length, 0, "即使随后出现真新轮，变异确认后归属不可信（v1 保守；放宽需 live 证据）");
  child.kill();
});

test("⑨j B′: 合法相同答案（不同轮 id、同文本）→ 照常 completed（防未来指纹护栏误伤）", async () => {
  const history = [userMsg("run the suite"), assistantMsg("PASS")];
  const u1 = userMsg("run the suite");
  const a1 = assistantMsg("PASS");
  const { handle, child } = await runScenario({
    task: { prompt: "run the suite", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" },
    peerOptions: { messages: (n) => (n <= 1 ? history : [...history, u1, a1]) },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "不同轮的相同文本是合法完成（tester 重跑同套件常态）");
  const assistantMsgs = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.equal(assistantMsgs.length, 1);
  assert.equal(assistantMsgs[0].parts[0].text, "PASS");
  child.kill();
});

test("⑨k B′: 新 assistant parent 错挂旧轮（parentID 指向 U0）→ 不构成完成，停滞门有界收口", async () => {
  const history = [userMsg("old question"), assistantMsg("old answer")];
  const u1 = userMsg("continue");
  const aWrong = (() => {
    const id = fixtureId("msg");
    return {
      role: "assistant",
      info: { id, role: "assistant", parentID: history[0].info.id },
      parts: [
        { type: "text", text: "stale reply", id: fixtureId("part"), messageID: id },
        { type: "step-finish", reason: "stop", tokens: {}, id: fixtureId("part"), messageID: id },
      ],
    };
  })();
  const steady = [...history, u1, aWrong];
  let fakeNow = 1_000;
  const clock = () => fakeNow;
  const { handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" },
    peerOptions: { messages: (n) => (n <= 1 ? history : steady) },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: clock,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed", "parent 不匹配的新 assistant 绝不构成完成");
  assert.match(done.error, /turn stalled/, "由停滞门有界收口");
  assert.equal(events.filter((e) => e.kind === "message").length, 0);
  child.kill();
});

test("⑨l B′: resume 历史缺消息身份 → 派发前拒绝（session/send 帧数为 0，零 token）", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const peer = fakeZcodePeer(child, {
    // 旧形状历史（无 info）——身份归属不可解。
    messages: () => [{ role: "user", parts: [{ type: "text", text: "legacy" }] }],
  });
  await assert.rejects(
    () => backend.spawn(makeAgent(), { prompt: "x", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" }),
    /lacks message identity \(info\.id \/ info\.messageId\)/,
    "历史缺 id = 位置式归属 = B′ 暴露面——发送之前拒绝",
  );
  assert.equal(peer.framesOf("session/send").length, 0, "零发送、零 token");
});

test("⑫f B′: 头部插入下旧轮 tool part 不重发（变异即拒，零 command/tool_result）", async () => {
  const oldTool = toolPart({ callId: "call_old", tool: "Bash", status: "completed", input: { command: "node old.mjs" }, output: "old ok" });
  const history = [userMsg("old question"), assistantPartsMsg([oldTool, { type: "text", text: "old answer" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])];
  const inserted = [
    { role: "user", info: { id: fixtureId("msg"), role: "user" }, parts: [{ type: "text", text: "head inserted", id: fixtureId("part") }] },
    ...history,
  ];
  const { handle, child } = await runScenario({
    task: { prompt: "continue", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "sess_prior_run_1" },
    peerOptions: { messages: (n) => (n <= 1 ? history : inserted) },
  });
  const events = await collect(handle);
  assert.match(events.at(-1).error, /history mutated non-append/);
  assert.equal(events.filter((e) => e.kind === "command").length, 0, "旧轮命令证据不重发");
  assert.equal(events.filter((e) => e.kind === "tool_result").length, 0, "旧轮工具结果不重发");
  assert.equal(events.filter((e) => e.kind === "file_written").length, 0, "旧轮文件写入证据不重发");
  child.kill();
});

// auditor #1 的直接钉：fake 对端有状态——未经 create/resume 注册的 sessionId 上
// setModel 必失败（"Session is not active"，zcode.cjs:15245 形状）。v2 的（错误的）
// "复用 id 直发 setModel" 序列撞上真上游就是这个形状——本测试用不经 backend 的
// 手动 wire 驱动把它钉成回归防线（若有人删掉 spawn 里的 session/resume，⑨ 会在
// 本形状上变红，这里则直接证明 fake 能看见它）。
test("zcode ⑨d: fake 对端有状态——未装载的 sessionId 上 setModel 即「Session is not active」（v2 漏检形状）", async () => {
  const child = makeFakeChild();
  fakeZcodePeer(child, {});
  const replies = [];
  readline.createInterface({ input: child.stdout }).on("line", (line) => replies.push(JSON.parse(line)));
  // 模拟 v2 的直发序列：跳过 session/resume，直接对未注册 id 发 setModel。
  child.stdin.write(JSON.stringify({
    id: 1,
    method: "session/setModel",
    params: { sessionId: "sess_never_loaded", model: { providerId: "bigmodel-api", modelId: "GLM-5.3" } },
  }) + "\n");
  assert.ok(await waitUntil(() => replies.some((f) => f.id === 1 && f.error)));
  const reply = replies.find((f) => f.id === 1);
  assert.match(reply.error.message, /Session is not active: sess_never_loaded/);
});

test("zcode ⑨e: resume 帧失败 → fail-closed 拒绝派发（固定错误），绝不带病 setModel/send", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const prior = "sess_prior_run_1";
  const peer = fakeZcodePeer(child, {
    resumeError: { code: -32009, data: { name: "ProtocolRequestError" }, message: `Session not found: ${prior}` },
  });
  await assert.rejects(
    () => backend.spawn(makeAgent(), {
      prompt: "continue",
      sessionReuse: RESUME_ROUTING,
      priorProviderSessionId: prior,
    }),
    /zcode session\/resume failed \(code -32009, ProtocolRequestError\): Session not found/,
    "resume 错误帧如实上抛（上游 wRn 装载 miss 的真实形状，zcode.cjs:15256）",
  );
  assert.equal(peer.framesOf("session/setModel").length, 0, "resume 失败后绝不 setModel");
  assert.equal(peer.framesOf("session/send").length, 0, "resume 失败后绝不 send");
  assert.equal(kill.calls.length, 1, "半握手进程经注入 killFn 回收");
});

test("zcode ⑨f: resume 响应未知形状 → fail-closed 拒绝派发（固定错误，绝不猜）", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const prior = "sess_prior_run_1";
  const peer = fakeZcodePeer(child, { resumeResult: {} });
  await assert.rejects(
    () => backend.spawn(makeAgent(), {
      prompt: "continue",
      sessionReuse: RESUME_ROUTING,
      priorProviderSessionId: prior,
    }),
    /zcode session\/resume returned an unexpected shape \(expected result\.session\.sessionId/,
  );
  assert.equal(peer.framesOf("session/setModel").length, 0);
  assert.equal(kill.calls.length, 1, "半握手进程经注入 killFn 回收");
});

// 第四轮 auditor P3：resume 应答携带**不同但非空**的 sessionId（sess_other）——
// 上游装载的会话与请求恢复的会话身份不一致。此时 fail-closed 拒绝派发（固定
// 错误），绝不改用返回的新 id、绝不带病 setModel/send、绝不回落新会话。
test("zcode ⑨g: resume 返回不同但非空的 sessionId → fail-closed 拒绝派发（身份不匹配），零 setModel/send", async () => {
  const child = makeFakeChild();
  const kill = fakeKill();
  const backend = new ZcodeBackend({ spawnFn: () => child, killFn: kill.killFn });
  const prior = "sess_prior_run_1";
  const peer = fakeZcodePeer(child, { resumeResult: { session: { sessionId: "sess_other" } } });
  await assert.rejects(
    () => backend.spawn(makeAgent(), {
      prompt: "continue",
      sessionReuse: RESUME_ROUTING,
      priorProviderSessionId: prior,
    }),
    /zcode session\/resume returned an unexpected shape \(expected result\.session\.sessionId === "sess_prior_run_1", got "sess_other" — refusing to guess\)/,
    "resume 应答 id ≠ 请求 id = 身份不匹配——固定错误拒绝，绝不猜、绝不改用返回的新 id",
  );
  assert.equal(peer.framesOf("session/setModel").length, 0, "身份不匹配：绝不 setModel");
  assert.equal(peer.framesOf("session/send").length, 0, "身份不匹配：绝不 send");
  assert.equal(peer.framesOf("session/create").length, 0, "绝不回落新会话");
  assert.equal(kill.calls.length, 1, "半握手进程经注入 killFn 回收");
});

// ===== ⑩ registry zcode 分支 + ref 形状互钉 =====

test("zcode ⑩: normalizeAgent zcode 分支（binary 绝对路径必填 + model.id ref 形状）", () => {
  const base = { backend: "zcode", cwd: "D:/proj" };
  const binary = resolve("/tools/zcode.cjs"); // 本机形状的绝对路径（Windows 上带盘符）
  const valid = normalizeAgent("coder_zcode", {
    ...base,
    binary,
    model: { id: "bigmodel-api/GLM-5.3-Flash" },
  });
  assert.equal(valid.backend, "zcode");
  assert.throws(() => normalizeAgent("coder_zcode", { ...base, model: { id: "bigmodel-api/GLM-5.3" } }),
    /zcode requires binary/);
  assert.throws(() => normalizeAgent("coder_zcode", { ...base, binary: "zcode.cjs", model: { id: "bigmodel-api/GLM-5.3" } }),
    /absolute path/, "相对路径拒绝（桌面更新会漂移——必须显式绝对路径）");
  assert.throws(() => normalizeAgent("coder_zcode", { ...base, binary }),
    /missing model\.id/);
  // ref 形状与 backend 的 splitZcodeModelRef 互钉（core 不 import backends，两处
  // 独立实现——形状漂移在此变红）。
  for (const id of ["GLM-5.3", "a/b/c", "/b", "a/", "bigmodel-api/GLM-5.3/extra"]) {
    assert.equal(splitZcodeModelRef(id), null, `backend 拆分拒绝：${id}`);
    assert.throws(
      () => normalizeAgent("coder_zcode", { ...base, binary, model: { id } }),
      /native ref shape/,
      `registry 同形状拒绝：${id}`,
    );
  }
});

test("zcode ⑩b: preflightInvocation 预算预检（node <binary> app-server 的 compile 形状）", async () => {
  // #3：纯预检不经 kill 路径，killFn 仍照注入（守卫 ⑪ 钉全部构造处）。
  const backend = new ZcodeBackend({ platform: "win32", killFn: fakeKill().killFn });
  const compiled = await backend.preflightInvocation(makeAgent(), { prompt: "x" });
  assert.equal(compiled.binary, process.execPath);
  assert.deepEqual(compiled.args, [makeAgent().binary, "app-server"]);
  assert.equal(compiled.windowsVerbatimArguments, false, "node .exe 无 cmd 包裹");
  await assert.rejects(
    () => backend.preflightInvocation(makeAgent({ binary: undefined }), { prompt: "x" }),
    /requires agent\.binary/,
  );
});

// ===== ⑪ 真杀隔离守卫（auditor #3）：全部构造处必须注入 killFn =====
//
// 默认 killFn 是真 taskkill（defaultTreeKill spawn 一个真实 taskkill 进程）——测试
// 中绝不允许执行（v2 在 ②c/⑦b/⑦c 三处漏注，失败清理路径曾真跑 taskkill）。本守卫
// 对本文件自身源码做静态扫描：每一处构造表达式的实参块都必须含 killFn 注入。
//
// v4（auditor P2）三处加固：
//   - ②a 构造识别改正则（含空格/换行变体——v3 的 indexOf 单空格字面量识别不到
//     跨行/多空格形状）；
//   - ②b 计数与当前实际构造数**严格相等**（v3 的 >= 7 宽松下界会让"删构造"静默
//     通过）——加/删构造不更新守卫即红，这正是守卫目的；
//   - ②c killFn 检查限定在**该构造的括号范围**内（从构造的 `(` 起配平圈出实参块，
//     块内命中才算注入——别的构造块/无关文本里的 killFn 不算数），扫描器独立成
//     函数供 ⑪b 负例直接驱动。
// 自扫描安全性：识别正则以字面量书写——模式文本里 "new" 后随反斜杠（\s）而非
// 空白，扫描不会命中自己；⑪b 的样本串运行时拼装（join），源码无字面邻接。
function scanZcodeConstructions(source) {
  const CTOR_RE = /new\s+ZcodeBackend\s*\(/g;
  const constructions = [];
  const violations = [];
  for (let match = CTOR_RE.exec(source); match !== null; match = CTOR_RE.exec(source)) {
    // 括号配平：match[0] 已含构造自己的 `(`——从其后起 depth=1 配平到闭括号，
    // 圈出该构造的实参块（含 new 表达式与外侧括号）。
    let depth = 1;
    let end = match.index + match[0].length;
    while (end < source.length && depth > 0) {
      const ch = source[end];
      if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      end += 1;
    }
    const block = source.slice(match.index, end);
    constructions.push(block);
    // P2②c：killFn 必须出现在**该构造的括号范围内**（实参块内文本命中）。
    if (!/killFn\s*:/.test(block)) violations.push(block);
  }
  return { constructions, violations };
}

test("zcode ⑪: 真杀隔离守卫——本文件全部构造处均注入 killFn（正则识别 + 计数严格相等 + 块级检查）", () => {
  const source = readFileSync(new URL(import.meta.url), "utf8");
  const { constructions, violations } = scanZcodeConstructions(source);
  // P2②b：严格相等。当前实际 = 16 处：runScenario / ②c / ②d / ②e / ③b / ⑦b /
  // ⑦c / ⑨b / ⑨e / ⑨f / ⑨g / ⑩b / ⑨l / ⑥j(requestTimeoutMs) /
  // ⑥k(spawnHoldingAttach——就绪屏障次序) / 3.18 两种拼写不一致。加/删构造必须同步更新此数字——
  // 不更新即红。
  assert.equal(
    constructions.length,
    16,
    `守卫扫描应找到恰 16 处构造（runScenario/②c/②d/②e/③b/⑦b/⑦c/⑨b/⑨e/⑨f/⑨g/⑩b/⑨l/⑥j/⑥k/3.18 拼写不一致），实际 ${constructions.length}——加/删构造必须同步更新守卫计数（扫描器失效即守卫空转）`,
  );
  assert.deepEqual(
    violations,
    [],
    "每个构造的实参块内必须显式注入 killFn（默认 killFn = 真 taskkill，测试中绝不执行）",
  );
});

// P2②c 负例：守卫的判红路径必须可验证（扫描器独立可调用，直接喂样本串断言变红
// ——不经真实源码，负例形状可精确控制）。样本串运行时拼装，源码无字面邻接。
test("zcode ⑪b: 守卫负例——无 killFn 构造判红；跨块文本命中不算注入；空格/换行变体仍可识别", () => {
  const CTOR = ["new", "ZcodeBackend"].join(" ");
  // 负例 1：实参块内无 killFn → 判红。
  const bad1 = `const b = ${CTOR}({ spawnFn: () => child });`;
  // 负例 2：killFn 文本出现在**另一构造**的实参块内——被测构造仍判红
  // （violations 恰为缺 killFn 的一块；注入到位的一块不误伤）。
  const bad2 = [
    `const a = ${CTOR}({ spawnFn: () => child, killFn: fakeKill().killFn });`,
    `const b = ${CTOR}({ spawnFn: () => child });`,
  ].join("\n");
  // 负例 3（P2②a）：跨行变体——v3 的 indexOf 单空格字面量识别不到，正则必须
  // 识别且同样判红。
  const bad3 = `const b = ${CTOR.split(" ").join("\n  ")}({ spawnFn: () => child });`;
  for (const [label, sample] of [["无 killFn", bad1], ["跨行变体", bad3]]) {
    const { constructions, violations } = scanZcodeConstructions(sample);
    assert.equal(constructions.length, 1, `${label}：构造被识别`);
    assert.equal(violations.length, 1, `${label}：判红（violations = 全部构造）`);
    assert.match(violations[0], /spawnFn/, `${label}：判红块即该构造实参块`);
  }
  {
    const { constructions, violations } = scanZcodeConstructions(bad2);
    assert.equal(constructions.length, 2, "两处构造都被识别");
    assert.equal(violations.length, 1, "跨块文本命中不算注入——只有缺 killFn 的一块判红");
    assert.match(violations[0], /spawnFn/, "判红的是缺 killFn 的那一块");
  }
  // 正例对照：注入到位（含多空格变体）→ 零判红，不误伤。
  const good = [
    `const a = ${CTOR}({ spawnFn: () => child, killFn: fakeKill().killFn });`,
    `const b = ${CTOR.split(" ").join("  ")}({ platform: "win32", killFn: fakeKill().killFn });`,
  ].join("\n");
  const goodScan = scanZcodeConstructions(good);
  assert.equal(goodScan.constructions.length, 2, "多空格变体构造被识别（P2②a）");
  assert.deepEqual(goodScan.violations, [], "注入齐全零判红");
});


// ===== ⑫ TD-199 增量证据投影（2026-10-02，双席会审重设：part 投影台账驱动）=====

test("zcode ⑫a: 轮询期增量落盘——running bash 的 command 事件在终态快照送达前即可拉取", async () => {
  // 增量投影的硬证明：消费者 it.next() 在 peer 从未应答过含 step-finish 的快照
  // 时拉到 command（批式实现的第一事件要等到终态投影——本用例对它是红的）。
  const running = toolPart({ callId: "call_inc1", tool: "Bash", status: "running", input: { command: "node long.mjs" } });
  const doneTool = toolPart({ callId: "call_inc1", tool: "Bash", status: "completed", input: { command: "node long.mjs" }, output: "long ok" });
  // B′ 根修：阶段数组一次性构造（跨拍同消息/同 part id——回调内每拍重建会被
  // 身份台账当成新 part 重复发射）。
  const phaseRunning = [userMsg("do the task"), assistantPartsMsg([running])];
  const phaseFinal = [userMsg("do the task"), assistantPartsMsg([doneTool, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])];
  let maxPoll = 0;
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        maxPoll = Math.max(maxPoll, n);
        if (n <= 1) return [];
        if (n === 2) return phaseRunning;
        return phaseFinal;
      },
    },
  });
  const gen = handle.events(new AbortController().signal, { pollInterval: 2 });
  const first = await gen.next();
  assert.equal(
    first.value.kind, "command",
    "第一条事件是工具证据且在终态快照存在前到达（maxPoll 此刻 <=2）",
  );
  assert.equal(first.value.command, "node long.mjs");
  assert.ok(maxPoll <= 2, "拉到首事件时 peer 尚未送达任何 step-finish 快照");
  const rest = [];
  for (;;) {
    const r = await gen.next();
    if (r.done) break;
    rest.push(r.value);
  }
  assert.deepEqual(
    rest.map((e) => e.kind),
    ["tool_result", "message", "message", "metrics", "done"],
    "原位收口补 tool_result → echo → assistant → metrics → done（与既有终态合同一致）",
  );
  child.kill();
});

test("zcode ⑫b: 同 part 原位终态（parts.length 不变）→ tool_result 恰一次补发（纯新增切片方案会永久漏发的杀伤用例）", async () => {
  const running = toolPart({ callId: "call_flip", tool: "Bash", status: "running", input: { command: "node flip.mjs" } });
  const flipped = toolPart({ callId: "call_flip", tool: "Bash", status: "completed", input: { command: "node flip.mjs" }, output: "flip ok" });
  // B′ 根修：阶段数组一次性构造；running/flipped 经 toolPart 同 callId → 同
  // part id（身份台账跨拍识别为同一逻辑 part 的状态翻转，恰一次主事件+恰一次补发）。
  const phaseRunning = [userMsg("do the task"), assistantPartsMsg([running])];
  const phaseFlipped = [userMsg("do the task"), assistantPartsMsg([flipped])];
  const phaseFinal = [userMsg("do the task"), assistantPartsMsg([flipped, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])];
  let sawSameLengthFlip = false;
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return phaseRunning;
        if (n === 3) {
          sawSameLengthFlip = true;
          return phaseFlipped;
        }
        return phaseFinal;
      },
    },
  });
  const events = await collect(handle);
  assert.ok(sawSameLengthFlip, "场景确实经历了同长原位翻转拍");
  assert.equal(events.filter((e) => e.kind === "command").length, 1, "主事件恰一次（台账防重发）");
  const results = events.filter((e) => e.kind === "tool_result");
  assert.equal(results.length, 1, "原位终态的 tool_result 恰一次被补发");
  assert.deepEqual(results[0], { kind: "tool_result", tool: "call_flip", output: "flip ok", isError: false });
  child.kill();
});

test("zcode ⑫c: live 形状（callId 缺席，toolCallId 回落工具名）——同名多次调用各自独立在场，不因去重坍缩", async () => {
  // live 实证（2026-10-02 三轮 run）：真实转录 tool_result 的 toolCallId 去重后
  // 只剩工具名——台账键必须是 part 序号，同名调用不得坍缩成一个。
  const b1 = { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "npm test one" }, output: "ok1" } };
  const b2 = { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "npm test two" }, output: "ok2" } };
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [
        userMsg("do the task"),
        assistantPartsMsg([b1, b2, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }]),
      ]),
    },
  });
  const events = await collect(handle);
  const commands = events.filter((e) => e.kind === "command");
  const results = events.filter((e) => e.kind === "tool_result");
  assert.equal(commands.length, 2, "两次同名 Bash 调用各有一条 command（未坍缩）");
  assert.deepEqual(commands.map((c) => c.command), ["npm test one", "npm test two"]);
  assert.equal(results.length, 2, "两条 tool_result 各自在场");
  assert.deepEqual(results.map((r) => r.output), ["ok1", "ok2"]);
  assert.ok(commands.every((c) => c.toolCallId === "Bash"), "callId 缺席时回落工具名（live 形状）");
  child.kill();
});

test("zcode ⑫d: 快照缩短（parts.length 回退）→ fail-closed done(failed)，不把错位序号当本轮证据", async () => {
  const running = toolPart({ callId: "call_shrink", tool: "Bash", status: "running", input: { command: "node x.mjs" } });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task"), assistantPartsMsg([running])];
        return [userMsg("do the task")];
      },
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "failed");
  assert.match(done.error, /snapshot shrank \(1 < 2\)/);
  child.kill();
});

test("zcode ⑫e: running write（path 在场）只发 write_intent、零 file_written——completed 收口才发 file_written（写意图不冒充成功，RunEvent 契约；TD-361 起在途拍发意图）", async () => {
  const writePending = toolPart({ callId: "call_w", tool: "Write", status: "running", input: { file_path: "D:/wao-test/zcode-ws/out.txt", content: "x" } });
  const writeDone = toolPart({ callId: "call_w", tool: "Write", status: "completed", input: { file_path: "D:/wao-test/zcode-ws/out.txt", content: "x" }, output: "Created" });
  // 两个阶段数组各构造一次：同一阶段内跨拍 id 不变；翻转后是一条新的 assistant
  // 消息（id 不同，callId 相同）。pending 保持 20 拍后翻转；停滞门是 TD-197① 时间门
  // （300s floor，真钟），20 拍轮询远触不到，无需填充 part 撑进度。
  const echo = userMsg("do the task");
  const phasePending = [echo, assistantPartsMsg([writePending])];
  const phaseFinal = [echo, assistantPartsMsg([writeDone, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])];
  const FLIP_POLL = 21;
  let maxPoll = 0;
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        maxPoll = Math.max(maxPoll, n);
        if (n <= 1) return [];
        if (n < FLIP_POLL) return phasePending;
        return phaseFinal;
      },
    },
  });
  // 验证会审补强（auditor）：只看终序列抓不住"running 拍提前发 file_written"。
  // 确定性次序证明（⑫a 的镜像）：TD-361 起 running 拍发 write_intent（首事件，此刻
  // peer 还没翻转：maxPoll < FLIP_POLL）；file_written 必须是紧随其后的下一个事件，
  // 且到达时 peer 已在供 completed 快照（提前 file_written 会让 maxPoll 断言立刻红）。
  const gen = handle.events(new AbortController().signal, { pollInterval: 2 });
  const first = await gen.next();
  assert.equal(first.value.kind, "write_intent", "running 拍发写意图（首事件）");
  assert.ok(maxPoll < FLIP_POLL, `写意图在翻转之前到达（实得 maxPoll=${maxPoll}）`);
  const second = await gen.next();
  assert.equal(second.value.kind, "file_written", "写意图之后的下一个事件即 file_written，期间没有别的事件");
  assert.ok(maxPoll >= FLIP_POLL, `file_written 只在翻转拍及之后到达（实得 maxPoll=${maxPoll}）`);
  const collected = [first.value, second.value];
  for (;;) {
    const r = await gen.next();
    if (r.done) break;
    collected.push(r.value);
  }
  assert.deepEqual(
    collected.map((e) => e.kind),
    ["write_intent", "file_written", "tool_result", "message", "message", "metrics", "done"],
    "running 拍意图、completed 收口才 file_written + tool_result；意图只发一次",
  );
  assert.deepEqual(collected[0], { kind: "write_intent", path: "D:/wao-test/zcode-ws/out.txt", toolCallId: "call_w", correlationStatus: "tracked" });
  assert.deepEqual(collected[1], { kind: "file_written", path: "D:/wao-test/zcode-ws/out.txt", toolCallId: "call_w" });
  child.kill();
});

// ===== TD-361：写文件类 tool part 在途（pending/running）发 write_intent，completed 同 id 同路径确认 =====
// 控制面（runManager 的隔离门）在意图时刻判界内、完成时刻按同 toolCallId + 同原文路径放行
// "写了又删"的文件（TD-372）。意图只从完成之前的帧发——绝不在 completed 那一刻补发；
// 每条意图都要收口（file_written 或 tool.=toolCallId 的 isError tool_result）。

const WRITE_TD361_PATH = "D:/wao-test/zcode-ws/out/td361.txt";

/** 把"各拍的快照"写成阶段数组：每个阶段只构造一次（同阶段内跨拍消息 id 不变）。 */
function td361Phases(partsByPhase) {
  const echo = userMsg("do the task");
  return partsByPhase.map((parts) => [echo, assistantPartsMsg(parts)]);
}
const FINISH = [{ type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }];
async function runTd361(phases, { holdPolls = 3 } = {}) {
  // n=1 基线；之后每个阶段保持 holdPolls 拍（多拍重复帧 = 去重面），最后一个阶段保持到收口。
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        return phases[Math.min(phases.length - 1, Math.floor((n - 2) / holdPolls))];
      },
    },
  });
  const events = await collect(handle);
  child.kill();
  return events;
}
const writePartFor = (callId, status, extra = {}) => toolPart({
  callId, tool: "Write", status,
  input: { file_path: WRITE_TD361_PATH, content: "x" },
  output: status === "completed" ? "Created" : undefined,
  error: status === "error" ? "disk full" : undefined,
  ...extra,
});

test("zcode TD-361①: pending→running→completed 跨多拍——意图只发一次（TRACKED、callId 为 id、路径原样），completed 发同 id 同路径的 file_written", async () => {
  const events = await runTd361(td361Phases([
    [writePartFor("call_a", "pending")],
    [writePartFor("call_a", "running")],
    [writePartFor("call_a", "completed"), ...FINISH],
  ]));
  assert.deepEqual(
    events.map((e) => e.kind),
    ["write_intent", "file_written", "tool_result", "message", "message", "metrics", "done"],
  );
  assert.deepEqual(events[0], { kind: "write_intent", path: WRITE_TD361_PATH, toolCallId: "call_a", correlationStatus: "tracked" });
  assert.deepEqual(events[1], { kind: "file_written", path: WRITE_TD361_PATH, toolCallId: "call_a" });
  assert.deepEqual(events[2], { kind: "tool_result", tool: "call_a", output: "Created", isError: false });
  assert.equal(events.filter((e) => e.kind === "write_intent").length, 1);
});

test("zcode TD-361②: 完成帧之前没见过的写入（首见即 completed）——只发不带 toolCallId 的 file_written，零意图（绝不在确认那一刻补发）", async () => {
  for (const tool of ["Write", "Edit", "MultiEdit"]) {
    const events = await runTd361(td361Phases([[
      toolPart({ callId: "call_b", tool, status: "completed", input: { file_path: WRITE_TD361_PATH }, output: "ok" }),
      ...FINISH,
    ]]));
    assert.ok(!events.some((e) => e.kind === "write_intent"), `${tool}: 零意图`);
    const written = events.find((e) => e.kind === "file_written");
    assert.deepEqual(written, { kind: "file_written", path: WRITE_TD361_PATH }, `${tool}: 无 toolCallId`);
    assert.ok(!Object.hasOwn(written, "toolCallId"));
  }
});

test("zcode TD-361③: 失败的写入（error 状态）——意图由 tool=callId、isError:true 的 tool_result 收口，零 file_written", async () => {
  const events = await runTd361(td361Phases([
    [writePartFor("call_c", "running")],
    [writePartFor("call_c", "error"), ...FINISH],
  ]));
  assert.deepEqual(
    events.map((e) => e.kind),
    ["write_intent", "tool_result", "message", "message", "metrics", "done"],
  );
  assert.equal(events[0].toolCallId, "call_c");
  assert.deepEqual(events[1], { kind: "tool_result", tool: "call_c", output: "disk full", isError: true });
  assert.ok(!events.some((e) => e.kind === "file_written"));
});

test("zcode TD-361④: 没有稳定 id 不发意图——callId 缺席（回落工具名）/ 空串 / 纯空白 / unknown", async () => {
  for (const callId of [undefined, "", "   ", "unknown"]) {
    const running = { ...writePartFor("call_d", "running"), callId, id: "part_d" };
    const done = { ...writePartFor("call_d", "completed"), callId, id: "part_d" };
    const events = await runTd361(td361Phases([[running], [done, ...FINISH]]));
    assert.ok(!events.some((e) => e.kind === "write_intent"), `callId=${JSON.stringify(callId)}: 零意图`);
    assert.deepEqual(events.find((e) => e.kind === "file_written"), { kind: "file_written", path: WRITE_TD361_PATH }, `callId=${JSON.stringify(callId)}`);
  }
});

test("zcode TD-361⑤: 两个不同 part 共用同一 callId——同一 id 只发一次意图（台账去重）", async () => {
  const p1 = { ...writePartFor("call_e", "running"), id: "part_e1" };
  const p2 = { ...writePartFor("call_e", "running"), id: "part_e2" };
  const p1Done = { ...writePartFor("call_e", "completed"), id: "part_e1" };
  const p2Done = { ...writePartFor("call_e", "completed"), id: "part_e2" };
  const events = await runTd361(td361Phases([[p1, p2], [p1Done, p2Done, ...FINISH]]));
  assert.equal(events.filter((e) => e.kind === "write_intent").length, 1);
  const written = events.filter((e) => e.kind === "file_written");
  assert.equal(written.length, 2);
  assert.equal(written.filter((e) => e.toolCallId === "call_e").length, 1, "id 只被确认一次");
  assert.equal(written.filter((e) => !Object.hasOwn(e, "toolCallId")).length, 1, "另一条退回无 id 的 file_written");
});

test("zcode TD-361⑥: 尚未收口的意图到 128 条就不再发新意图——第 129 条在途写入只发 file_written（无 toolCallId）；收口后额度回来", async () => {
  const mk = (i, status) => toolPart({
    callId: `call_cap_${i}`,
    tool: "Write",
    status,
    input: { file_path: `D:/wao-test/zcode-ws/out/cap_${i}.txt`, content: "x" },
    output: status === "completed" ? "Created" : undefined,
  });
  const indexes = Array.from({ length: 129 }, (_, i) => i);
  const events = await runTd361(td361Phases([
    indexes.map((i) => mk(i, "running")),
    [...indexes.map((i) => mk(i, "completed")), ...FINISH],
  ]));
  const intents = events.filter((e) => e.kind === "write_intent");
  assert.equal(intents.length, 128);
  assert.ok(!intents.some((e) => e.toolCallId === "call_cap_128"), "第 129 条没有意图");
  const written = events.filter((e) => e.kind === "file_written");
  assert.equal(written.length, 129);
  assert.equal(written.filter((e) => Object.hasOwn(e, "toolCallId")).length, 128);
  assert.deepEqual(written.at(-1), { kind: "file_written", path: "D:/wao-test/zcode-ws/out/cap_128.txt" });

  // 收口后额度回来：前 128 条完成（收口）之后才出现的第 129 条在途写入仍可发意图。
  const events2 = await runTd361(td361Phases([
    indexes.slice(0, 128).map((i) => mk(i, "running")),
    [...indexes.slice(0, 128).map((i) => mk(i, "completed")), mk(128, "running")],
    [...indexes.map((i) => mk(i, "completed")), ...FINISH],
  ]));
  assert.equal(events2.filter((e) => e.kind === "write_intent").length, 129, "额度回来后第 129 条发意图");
  assert.equal(events2.filter((e) => e.kind === "file_written" && Object.hasOwn(e, "toolCallId")).length, 129);
});

test("zcode TD-361⑦: 收口时 write part 仍在 running——意图在 done(completed) 之前用 isError tool_result 收口（今天能过的运行不因这条新意图失败）", async () => {
  const events = await runTd361(td361Phases([
    [writePartFor("call_f", "running"), ...FINISH],
  ]));
  assert.deepEqual(
    events.map((e) => e.kind),
    ["write_intent", "tool_result", "message", "message", "metrics", "done"],
  );
  assert.equal(events[1].tool, "call_f");
  assert.equal(events[1].isError, true);
  assert.ok(!events.some((e) => e.kind === "file_written"), "没完成的写入不冒充确认");
  assert.equal(events.at(-1).reason, "completed");
});

test("zcode TD-361⑧: file_written 报完成帧自己的路径（意图时的输入与完成时不同，不替换），并带意图的 toolCallId 收口；放不放宽由控制面按逐字节比较决定", async () => {
  const running = writePartFor("call_g", "running");
  const OTHER_PATH = "D:/wao-test/zcode-ws/out/other-at-completion.txt";
  const doneOtherPath = {
    ...writePartFor("call_g", "completed"),
    state: { ...writePartFor("call_g", "completed").state, input: { file_path: OTHER_PATH } },
  };
  const events = await runTd361(td361Phases([[running], [doneOtherPath, ...FINISH]]));
  assert.deepEqual(events.find((e) => e.kind === "write_intent"), {
    kind: "write_intent", path: WRITE_TD361_PATH, toolCallId: "call_g", correlationStatus: "tracked",
  }, "意图仍是意图时刻的路径");
  assert.deepEqual(
    events.find((e) => e.kind === "file_written"),
    { kind: "file_written", path: OTHER_PATH, toolCallId: "call_g" },
    "确认报完成帧里的路径，不是记下的意图路径",
  );
  // 同一路径只是写法不同（反斜杠）：同样原样报完成帧的写法，不改写。
  const SAME_FILE_BACKSLASHES = "D:\\wao-test\\zcode-ws\\out\\td361.txt";
  const doneBackslashes = {
    ...writePartFor("call_g2", "completed"),
    state: { ...writePartFor("call_g2", "completed").state, input: { file_path: SAME_FILE_BACKSLASHES } },
  };
  const events2 = await runTd361(td361Phases([[writePartFor("call_g2", "running")], [doneBackslashes, ...FINISH]]));
  assert.deepEqual(events2.find((e) => e.kind === "file_written"), { kind: "file_written", path: SAME_FILE_BACKSLASHES, toolCallId: "call_g2" });
});

test("zcode TD-361⑧b: 完成帧里没有路径、但发过意图——不发 file_written，意图由 tool=toolCallId、isError:true 的 tool_result 收口", async () => {
  const doneNoPath = {
    ...writePartFor("call_h", "completed"),
    state: { ...writePartFor("call_h", "completed").state, input: { content: "x" } },
  };
  const events = await runTd361(td361Phases([[writePartFor("call_h", "running")], [doneNoPath, ...FINISH]]));
  assert.ok(!events.some((e) => e.kind === "file_written"), "没有路径不虚构 file_written");
  assert.equal(events.filter((e) => e.kind === "write_intent").length, 1);
  const closers = events.filter((e) => e.kind === "tool_result" && e.tool === "call_h" && e.isError === true);
  assert.equal(closers.length, 1, "意图恰被一条错误 tool_result 收口");
  assert.ok(!String(closers[0].output).includes("td361.txt"), "不回显路径");
  // 收口是在完成帧上立即发的（不等到收口兜底）：意图之后的第一条 tool_result 就是那条
  // isError 的收口，随后才是完成帧自己的 isError:false 结果。收口兜底发的错误结果排在
  // 完成帧结果之后，这条断言对立即收口的代码才会变红。
  assert.deepEqual(events.map((e) => e.kind).slice(0, 3), ["write_intent", "tool_result", "tool_result"]);
  assert.deepEqual([events[1].tool, events[1].isError], ["call_h", true], "第一条 tool_result 就是 isError 的立即收口");
  assert.deepEqual([events[2].tool, events[2].isError], ["call_h", false], "随后才是完成帧自己的结果");
  assert.equal(events.at(-1).reason, "completed");
});

test("zcode TD-361⑩: 空串/纯空白的在途路径不发意图（控制面会把空白路径直接判 lexical_outside）；file_written 与错误收口照旧", async () => {
  for (const blank of ["", "   ", "\t "]) {
    const blankRunning = (callId) => writePartFor(callId, "running", { input: { file_path: blank, content: "x" } });
    // completed 帧带真实路径：没有意图可依，只发无 toolCallId 的 file_written。
    const done = await runTd361(td361Phases([[blankRunning("call_blank")], [writePartFor("call_blank", "completed"), ...FINISH]]));
    assert.ok(!done.some((e) => e.kind === "write_intent"), `path=${JSON.stringify(blank)}: 零意图`);
    assert.deepEqual(done.find((e) => e.kind === "file_written"), { kind: "file_written", path: WRITE_TD361_PATH }, `path=${JSON.stringify(blank)}: 无 toolCallId`);
    assert.equal(done.at(-1).reason, "completed");
    // 写入本来就失败（error 状态）：零意图，错误结果照旧，run 照常 completed。
    const failed = await runTd361(td361Phases([[blankRunning("call_blank_err")], [writePartFor("call_blank_err", "error"), ...FINISH]]));
    assert.ok(!failed.some((e) => e.kind === "write_intent"), `path=${JSON.stringify(blank)}: 失败写入也零意图`);
    assert.deepEqual(failed.filter((e) => e.kind === "tool_result").map((e) => [e.tool, e.isError]), [["call_blank_err", true]]);
    assert.equal(failed.at(-1).reason, "completed");
  }
  // 先空白、后来路径到了：路径到了才发意图。
  const later = await runTd361(td361Phases([
    [writePartFor("call_later", "pending", { input: { file_path: "  ", content: "x" } })],
    [writePartFor("call_later", "running")],
    [writePartFor("call_later", "completed"), ...FINISH],
  ]));
  assert.deepEqual(later.filter((e) => e.kind === "write_intent").map((e) => [e.toolCallId, e.path]), [["call_later", WRITE_TD361_PATH]]);
});

test("zcode TD-361⑨: 在途但还没有路径的写入不发意图（路径到了才发）；Bash 等非写类工具不受影响", async () => {
  const noPathYet = toolPart({ callId: "call_i", tool: "Write", status: "pending", input: {}, raw: "{" });
  const bash = toolPart({ callId: "call_bash", tool: "Bash", status: "running", input: { command: "node x.mjs" } });
  const events = await runTd361(td361Phases([
    [noPathYet, bash],
    [writePartFor("call_i", "running"), bash],
    [writePartFor("call_i", "completed"), { ...bash, state: { ...bash.state, status: "completed", output: "ok" } }, ...FINISH],
  ]));
  assert.deepEqual(
    events.filter((e) => e.kind === "write_intent" || e.kind === "file_written").map((e) => [e.kind, e.toolCallId]),
    [["write_intent", "call_i"], ["file_written", "call_i"]],
  );
  assert.equal(events.filter((e) => e.kind === "command").length, 1);
});

test("zcode ⑫f: 证据已落后进程死（通信失败）→ done(failed) 且已发证据保留、零双发", async () => {
  const bashDone = toolPart({ callId: "call_dead", tool: "Bash", status: "completed", input: { command: "node a.mjs" }, output: "a ok" });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task"), assistantPartsMsg([bashDone])];
        // 拍 3 起：不给终态，外部杀进程（wire closed → done(failed)）
        return [userMsg("do the task"), assistantPartsMsg([bashDone])];
      },
    },
  });
  const gen = handle.events(new AbortController().signal, { pollInterval: 2 });
  const first = await gen.next();
  assert.equal(first.value.kind, "command", "进程死前证据已增量落盘");
  child.kill();
  const rest = [];
  for (;;) {
    const r = await gen.next();
    if (r.done) break;
    rest.push(r.value);
  }
  assert.equal(rest.filter((e) => e.kind === "command").length, 0, "零双发（台账）");
  const done = rest.at(-1);
  assert.equal(done.kind, "done");
  assert.equal(done.reason, "failed");
  child.kill();
});

test("zcode ⑫h: 输入晚来——Bash 首拍 input 空壳不投占位/不锁台账，command 补齐后补发 commandEvent（验证会审发现）", async () => {
  const shellEmpty = { type: "tool", callId: "call_late", tool: "Bash", state: { status: "running", input: {} } };
  const shellFilled = toolPart({ callId: "call_late", tool: "Bash", status: "completed", input: { command: "node late.mjs" }, output: "late ok" });
  const { handle, child } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return [userMsg("do the task"), assistantPartsMsg([shellEmpty])];
        return [userMsg("do the task"), assistantPartsMsg([shellFilled, { type: "text", text: "ok" }, { type: "step-finish", reason: "stop", tokens: STEP_TOKENS }])];
      },
    },
  });
  const events = await collect(handle);
  const commands = events.filter((e) => e.kind === "command");
  assert.equal(commands.length, 1, "空壳拍零 tool_use 占位；command 补齐后恰一次补发");
  assert.equal(commands[0].command, "node late.mjs");
  assert.equal(events.filter((e) => e.kind === "tool_use").length, 0, "Bash 家族永不落 tool_use 占位");
  const results = events.filter((e) => e.kind === "tool_result");
  assert.equal(results.length, 1);
  child.kill();
});

// ===== ⑬ 第 280 批：后台活没收完不判完成（zcode 4.2.0 录制数据回放）=====
//
// 事实依据 = test/fixtures/zcode-4.2.0/ 两份真实录制（background-subagent /
// background-command）：Agent 与后台 Bash 启动轮以 step-finish(stop) 结束、会话
// 转 idle，任务还在 projection.backgroundJobs 里 running；结束时通知以
// <task-notification> 用户消息（带 <task-id> 与 <tool-use-id>）到达——可能自己开
// 新一轮（回答 parent 挂通知消息），也可能并进正在跑的轮、回答挂在第一条通知下
// （第 2 轮实测，⑬i/⑬j）。session/read
// 结果形状 = {session:{status}, projection:{status, turnCount, currentTurnId,
// backgroundJobs:[{taskId, toolCallId, toolName, taskKind, childSessionId?,
// status, startedAt, completedAt?}]}}。
const bgJob = (over = {}) => ({
  taskId: "agent_bg_1",
  toolCallId: "call_bg_1",
  toolName: "Agent",
  taskKind: "subagent",
  childSessionId: "sess_sub_child_1",
  status: "running",
  startedAt: "2026-12-13T00:45:07.217Z",
  ...over,
});
const bgRead = (jobs, status = "idle") => ({
  session: { status },
  projection: { status, turnCount: 1, currentTurnId: "turn_bg_1", backgroundJobs: jobs },
});
const bgNotificationMsg = (taskId = "agent_bg_1", toolUseId = "call_bg_1") => userMsg(
  "<task-notification>\n"
  + `<task-id>${taskId}</task-id>\n`
  + `<tool-use-id>${toolUseId}</tool-use-id>\n`
  + "<output-file><path></output-file>\n"
  + "<status>completed</status>\n"
  + '<summary>Agent "Find limit values in src" finished</summary>\n'
  + "<note>A task-notification fires each time a background task reaches a terminal state.</note>",
);
// 启动轮快照（录制形状：带工具调用的步 step-finish(tool-calls) 收尾，叙述步
// step-finish(stop) 收尾——完成判据只认 stop）。工具 part 必须带 callId：任务
// 归属靠它对上 backgroundJobs.toolCallId。
const bgLaunchPart = toolPart({
  callId: "call_bg_1",
  tool: "Agent",
  status: "completed",
  input: { subagent_type: "Explore", prompt: "find the limits" },
  output: "spawned in background",
});
const bgTurn1 = () => [
  userMsg("do the task"),
  // 工具步的 step-finish 不带 tokens（逐步计量缺席的形状）——首请求用量取首个
  // 带 tokens 的 step-finish（即原始 prompt 轮的叙述步）。
  assistantPartsMsg([bgLaunchPart, { type: "step-finish", reason: "tool-calls" }]),
  assistantMsg("launched in background", "stop"),
];
const bgTurn2 = () => [...bgTurn1(), bgNotificationMsg(), assistantMsg("found: limit1 = 7, limit2 = 14", "stop")];

test("zcode ⑬a: 子代理后台活——running 不收口；通知到了看新一轮回答；收口覆盖两轮发言", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 4) return bgTurn1();
        return bgTurn2();
      },
      read: (n) => bgRead([bgJob({ status: n <= 4 ? "running" : "completed" })]),
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "任务还在 running 时绝不判完成；通知轮回答到位才收口");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.deepEqual(
    assistant.map((e) => e.parts[0].text),
    ["launched in background", "found: limit1 = 7, limit2 = 14"],
    "锚点 = 原始 prompt + 通知：两轮发言都投影，最后一条即回答",
  );
  assert.equal(events.filter((e) => e.kind === "message" && e.role === "user").length, 1, "user echo 仍只发原始 prompt 一次");
  assert.equal(events.filter((e) => e.kind === "tool_use").length, 1, "启动轮的 Agent 工具证据照投影");
  const reads = peer.framesOf("session/read");
  assert.equal(reads.length, 4, "每个 stop 拍恰好一次 session/read（轮询期判活）");
  assert.deepEqual(reads[0].params, { sessionId: SESSION_ID }, "session/read 参数形状 = {sessionId}");
  child.kill();

  // 快路径反例腿：任务与通知、新一轮回答在同一次快照里才首次可见——tool-use-id
  // 对上本轮工具调用即算本运行通知（不依赖此前拍见过的 backgroundJobs）。
  const fast = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : bgTurn2()),
      read: () => bgRead([bgJob({ status: "completed", completedAt: "2026-12-13T00:45:30.937Z" })]),
    },
  });
  const fastEvents = await collect(fast.handle);
  assert.equal(fastEvents.at(-1).reason, "completed", "同拍全到位：分类不依赖历史 backgroundJobs");
  assert.equal(fastEvents.filter((e) => e.kind === "message" && e.role === "assistant").length, 2);
  fast.child.kill();
});

test("zcode ⑬b: 后台命令（Bash run_in_background）同规则——running 扣住，通知轮回答后收口", async () => {
  const shellPart = toolPart({
    callId: "call_bgsh_1",
    tool: "Bash",
    status: "completed",
    input: { command: "sleep 20; echo finished-marker", run_in_background: true },
    output: "started in background",
  });
  const launch = () => [
    userMsg("do the task"),
    assistantPartsMsg([shellPart, { type: "step-finish", reason: "tool-calls", tokens: STEP_TOKENS }]),
    assistantMsg("LAUNCHED", "stop"),
  ];
  const settled = () => [
    ...launch(),
    bgNotificationMsg("exec_bgsh_1", "call_bgsh_1"),
    assistantMsg("finished-marker", "stop"),
  ];
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 5) return launch();
        return settled();
      },
      read: (n) => bgRead([bgJob({
        taskId: "exec_bgsh_1",
        toolCallId: "call_bgsh_1",
        toolName: "Bash",
        taskKind: "bash",
        childSessionId: undefined,
        status: n <= 5 ? "running" : "completed",
      })]),
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "completed");
  assert.deepEqual(
    events.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["LAUNCHED", "finished-marker"],
  );
  assert.equal(events.filter((e) => e.kind === "command").length, 1, "后台命令的 command 证据照投影");
  assert.ok(peer.framesOf("session/read").length >= 2);
  child.kill();

  // 反例腿：通知轮以 step-finish(error) 结束 → 照现有 error 路径失败（第 280 批
  // 合同第 4 条），不等其它后台活、不投错误轮的发言。
  const erroredTurn = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 3) return launch();
        return [
          ...launch(),
          bgNotificationMsg("exec_bgsh_1", "call_bgsh_1"),
          assistantMsg("upstream blew up", "error"),
        ];
      },
      read: () => bgRead([bgJob({
        taskId: "exec_bgsh_1",
        toolCallId: "call_bgsh_1",
        toolName: "Bash",
        taskKind: "bash",
        childSessionId: undefined,
        status: "completed",
      })]),
    },
  });
  const erroredTurnEvents = await collect(erroredTurn.handle);
  const erroredDone = erroredTurnEvents.at(-1);
  assert.equal(erroredDone.reason, "failed");
  assert.match(erroredDone.error, /step-finish reason error/);
  assert.equal(
    erroredTurnEvents.filter((e) => e.kind === "message" && e.role === "assistant").length,
    0,
    "失败轮零 assistant 投影（与既有 error 路径一致）",
  );
  erroredTurn.child.kill();
});

test("zcode ⑬c: 任务已结束但通知迟到——30s 具名宽限内不收口；超时且 idle 按已有内容收口，不无限等", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : bgTurn1()),
      read: (n) => bgRead([bgJob({ status: n <= 2 ? "running" : "completed" })]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "通知迟到超时 + 会话 idle：按已有内容有界收口");
  const assistant = events.filter((e) => e.kind === "message" && e.role === "assistant");
  assert.deepEqual(assistant.map((e) => e.parts[0].text), ["launched in background"], "只有已到的内容");
  // p2（t=60s）running 扣住；p3（t=90s）completed 首见（宽限起点）；p4（t=120s）
  // 满 30s 且 idle → 收口。恰三次 session/read，多一拍都不等。
  assert.equal(peer.framesOf("session/read").length, 3);
  child.kill();

  // 反例腿：超时点会话非 idle（通知轮正在开）→ 不收口，照常等通知轮回答。
  fakeNow = 0;
  const busy = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 4) return bgTurn1();
        return bgTurn2();
      },
      read: (n) => bgRead(
        [bgJob({ status: n <= 2 ? "running" : "completed" })],
        n === 4 ? "running" : "idle",
      ),
    },
  });
  const busyEvents = await collect(busy.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(busyEvents.at(-1).reason, "completed", "p4 超时点会话 running：不收口，等 p5 通知轮回答到位才收口");
  assert.deepEqual(
    busyEvents.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["launched in background", "found: limit1 = 7, limit2 = 14"],
    "不是按已有内容收口——通知轮的发言也收进来了",
  );
  busy.child.kill();
});

test("zcode ⑬d: 旧会话残留的后台任务不作数——toolCallId 对不上本轮工具调用就照常收口", async () => {
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : bgTurn1()),
      read: () => bgRead([bgJob({
        taskId: "agent_from_prior_run",
        toolCallId: "call_from_prior_run",
        childSessionId: "sess_sub_from_prior_run",
      })]),
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "续接运行的旧任务不扣住本轮收口");
  assert.equal(peer.framesOf("session/read").length, 1, "首个 stop 拍即收口");
  child.kill();
});

test("zcode ⑬e: 新一轮再起新后台活——照同一规则循环；收口覆盖三轮发言", async () => {
  const secondPart = toolPart({
    callId: "call_bg_2",
    tool: "Agent",
    status: "completed",
    input: { subagent_type: "Explore", prompt: "find the ceilings" },
    output: "spawned in background",
  });
  const turn2 = () => [
    ...bgTurn1(),
    bgNotificationMsg(),
    assistantPartsMsg([secondPart, { type: "step-finish", reason: "tool-calls", tokens: STEP_TOKENS }]),
    assistantMsg("second agent launched", "stop"),
  ];
  const turn3 = () => [
    ...turn2(),
    bgNotificationMsg("agent_bg_2", "call_bg_2"),
    // 末轮 tokens 用可区分的值：首请求用量必须仍取原始 prompt 轮的第一个
    // step-finish（input 60），不是最后一轮的（777）。
    assistantPartsMsg([
      { type: "text", text: "all limits found" },
      { type: "step-finish", reason: "stop", tokens: { input: 777, output: 1 } },
    ]),
  ];
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 4) return bgTurn1();
        if (n <= 7) return turn2();
        return turn3();
      },
      read: (n) => bgRead(
        n <= 4
          ? [bgJob()]
          : n <= 7
            ? [bgJob({ status: "completed" }), bgJob({ taskId: "agent_bg_2", toolCallId: "call_bg_2", status: "running" })]
            : [bgJob({ status: "completed" }), bgJob({ taskId: "agent_bg_2", toolCallId: "call_bg_2", status: "completed" })],
      ),
    },
  });
  const events = await collect(handle);
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "第二枚后台活照样扣住收口，直到它的通知轮回答到位");
  assert.deepEqual(
    events.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["launched in background", "second agent launched", "all limits found"],
    "三轮发言都投影（锚点 = prompt + 两条通知）",
  );
  assert.equal(events.filter((e) => e.kind === "tool_use").length, 2, "两枚 Agent 调用的证据都在");
  assert.equal(peer.framesOf("session/read").length, 7);
  const metrics = events.filter((e) => e.kind === "metrics");
  assert.equal(metrics.length, 1);
  assert.deepEqual(
    metrics[0].firstRequest,
    { input: 60, cacheRead: 0 },
    "首请求用量仍取本运行第一个请求（原始 prompt 轮），不漂移到最后一轮",
  );
  child.kill();
});

test("zcode ⑬f: session/read 报错 / 没有 backgroundJobs（旧版本）→ 照旧直接收口；没起后台活的运行只多一次 session/read", async () => {
  // 腿 1：session/read 错误帧 → 完成判据照旧收口。
  const errored = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("done text", "stop")]),
      read: () => null,
    },
  });
  const erroredEvents = await collect(errored.handle);
  assert.equal(erroredEvents.at(-1).reason, "completed", "读不到 = 保持今天的行为");
  assert.equal(errored.peer.framesOf("session/read").length, 1, "没起后台活的运行：只多一次 session/read");
  errored.child.kill();

  // 腿 2：读到了但没有 backgroundJobs 数组（旧版本形状）→ 同样照旧。
  const legacy = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("done text", "stop")]),
      read: () => ({ session: { status: "idle" }, projection: { status: "idle", turnCount: 1 } }),
    },
  });
  const legacyEvents = await collect(legacy.handle);
  assert.equal(legacyEvents.at(-1).reason, "completed");
  legacy.child.kill();

  // 腿 3：backgroundJobs 是空数组（本运行没起过后台活的形状）→ 首个 stop 拍即收口。
  const empty = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("done text", "stop")]),
      read: () => bgRead([]),
    },
  });
  const emptyEvents = await collect(empty.handle);
  assert.equal(emptyEvents.at(-1).reason, "completed");
  assert.equal(empty.peer.framesOf("session/read").length, 1);
  empty.child.kill();
});

test("zcode ⑬g: 等待期只有子会话在流——子会话分片算生命体征，停滞门不误收；外来分片照旧不续命", async () => {
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 19) return bgTurn1();
        return bgTurn2();
      },
      read: (n) => bgRead([bgJob({ status: n <= 19 ? "running" : "completed" })]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      // 子代理会话的分片：主会话 idle、主会话零流，活的是子会话。
      peer.notify(...streamChunk("sess_sub_child_1"));
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "子会话在收流 = 有生命体征，300s 停滞门不收口");
  assert.ok(!JSON.stringify(events).includes("turn stalled"), "等待期从未被判停滞");
  assert.ok(events.some((e) => e.kind === "runtime_activity" && e.status === "streaming"), "子会话流也落 streaming 事实");
  assert.deepEqual(
    events.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["launched in background", "found: limit1 = 7, limit2 = 14"],
  );
  child.kill();

  // 反例腿：别的会话（非本运行任务的子会话）的分片不作证——停滞门照旧收口。
  // 分片必须发进本场运行的 peer（第 3 轮修正：此前误发给前一场的 peer，等于没
  // 发）；第 40 拍兜底击杀传输——"任何会话的流都算"的错误实现下分片会一直续命、
  // 跑不到停滞门，用例在这里以断言变红而不是挂死。
  fakeNow = 0;
  const foreign = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : bgTurn1()),
      read: () => bgRead([bgJob({ status: "running", childSessionId: "sess_sub_child_1" })]),
    },
  });
  const foreignEvents = await collect(foreign.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      foreign.peer.notify(...streamChunk("sess_some_other_session"));
      if (foreign.peer.polls() >= 40) foreign.child.kill();
    },
  });
  const foreignDone = foreignEvents.at(-1);
  assert.equal(foreignDone.reason, "failed");
  assert.match(foreignDone.error, /turn stalled/, "外来分片不续命——现有停滞门照旧收口");
});

test("zcode ⑬h: 新一轮的上游请求失败被快速门跟踪（tracker 随 turn.started 换轮）→ done(failed) 带上游摘要", async () => {
  let fakeNow = 0;
  const NEW_TURN = "turn_bg_2";
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : bgTurn1()),
      read: () => bgRead([bgJob()]),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => {
      fakeNow += 30_000;
      const tick = peer.polls();
      if (tick === 3) {
        // 通知轮自己开新一轮 + 该轮主轮请求不可重试失败（第 280 批合同：照现有
        // error 路径失败；快速门必须跟踪的是新一轮的 turnId）。
        peer.notify(...turnStarted(NEW_TURN));
        peer.notify(...reqStatus({
          turnId: NEW_TURN,
          requestId: "req_bg2",
          status: "model_request_failed",
          attempt: 11,
          maxAttempts: 11,
          retryable: false,
          statusCode: 503,
        }));
      }
    },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "failed", "新一轮上游请求不可重试失败：不等后台活，快速失败收口");
  assert.match(done.error, /zcode turn failed \(upstream main-turn request failed and will not be retried\)/);
  assert.match(
    done.error,
    /; upstream: last main-turn request model_request_failed \(statusCode 503, attempt 11\/11\)$/,
    "上游摘要来自新一轮（tracker 已随 turn.started 换轮）",
  );
  child.kill();
});

test("zcode ⑬i: 三条通知并进同一轮（第 2 轮实测表逐快照回放）——只在最终回答收口，发言/工具证据齐全", async () => {
  // 第 2 轮实测消息表：#0 prompt；#8 三个后台 Bash（tool-calls）；#9 LAUNCHED
  // (stop)；#10 通知 A；#11 工具调用（tool-calls，父 A）；#12 通知 B（并进正在跑
  // 的轮）；#13 通知 C（同上）；#14/#15 文本+工具调用（父 A）；#16 最终回答
  // (stop，父 A)。完成判据按位置（最后一条通知之后、父为任一锚点）——挂在通知 C
  // 下判永不成立（第 1 轮实现的真实缺陷）。
  const bashA = toolPart({ callId: "call_exec_a", tool: "Bash", status: "completed", input: { command: "sleep 5; echo a" }, output: "a started" });
  const bashB = toolPart({ callId: "call_exec_b", tool: "Bash", status: "completed", input: { command: "sleep 5; echo b" }, output: "b started" });
  const bashC = toolPart({ callId: "call_exec_c", tool: "Bash", status: "completed", input: { command: "sleep 6; echo c" }, output: "c started" });
  const notifTool1 = toolPart({ callId: "call_notif_tool_1", tool: "Bash", status: "completed", input: { command: "echo collecting" }, output: "ok" });
  const notifTool2 = toolPart({ callId: "call_notif_tool_2", tool: "Bash", status: "completed", input: { command: "echo tallying" }, output: "ok" });
  // 回答挂在通知 A 下——手工指定 parentID（A 的 id 每次快照重新生成，取自同一份
  // 基底快照，快照内一致即可）。
  const underNotifA = (parentId, parts) => {
    const id = fixtureId("msg");
    return {
      role: "assistant",
      info: { id, role: "assistant", parentID: parentId },
      parts: parts.map((p) => ({ id: fixtureId("part"), messageID: id, ...p })),
    };
  };
  const stage9 = () => [
    userMsg("do the task"),
    assistantPartsMsg([bashA, bashB, bashC, { type: "step-finish", reason: "tool-calls" }]),
    assistantMsg("LAUNCHED", "stop"),
  ];
  const stage11 = () => {
    const base = [...stage9(), bgNotificationMsg("exec_bg_a", "call_exec_a")];
    return [...base, underNotifA(base.at(-1).info.id, [notifTool1, { type: "step-finish", reason: "tool-calls" }])];
  };
  const stage13 = () => [...stage11(), bgNotificationMsg("exec_bg_b", "call_exec_b"), bgNotificationMsg("exec_bg_c", "call_exec_c")];
  const stage15 = () => {
    const base = stage13();
    const notifAId = base[3].info.id;
    return [
      ...base,
      underNotifA(notifAId, [{ type: "text", text: "A: done 1; B: done 2" }, { type: "step-finish", reason: "tool-calls" }]),
      underNotifA(notifAId, [notifTool2]),
    ];
  };
  const stage16 = () => {
    const base = stage15();
    const notifAId = base[3].info.id;
    return [...base, underNotifA(notifAId, [{ type: "text", text: "final: 1, 2, 3" }, { type: "step-finish", reason: "stop" }])];
  };
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return stage9();
        if (n === 3) return stage11();
        if (n === 4) return stage13();
        if (n === 5) return stage15();
        return stage16();
      },
      read: (n) => bgRead(
        n <= 3
          ? [
            bgJob({ taskId: "exec_bg_a", toolCallId: "call_exec_a", toolName: "Bash", taskKind: "bash", childSessionId: undefined }),
            bgJob({ taskId: "exec_bg_b", toolCallId: "call_exec_b", toolName: "Bash", taskKind: "bash", childSessionId: undefined }),
            bgJob({ taskId: "exec_bg_c", toolCallId: "call_exec_c", toolName: "Bash", taskKind: "bash", childSessionId: undefined }),
          ]
          : [
            bgJob({ taskId: "exec_bg_a", toolCallId: "call_exec_a", toolName: "Bash", taskKind: "bash", childSessionId: undefined, status: "completed" }),
            bgJob({ taskId: "exec_bg_b", toolCallId: "call_exec_b", toolName: "Bash", taskKind: "bash", childSessionId: undefined, status: "completed" }),
            bgJob({ taskId: "exec_bg_c", toolCallId: "call_exec_c", toolName: "Bash", taskKind: "bash", childSessionId: undefined, status: "completed" }),
          ],
      ),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed", "通知 B/C 并进 A 的轮：按位置判据在最终回答（#16）收口，不等通知 C 名下永远不出现的回答");
  assert.equal(peer.polls(), 6, "恰在 stage16 那拍收口（#9/#11/#13/#15 都不构成完成）");
  assert.equal(peer.framesOf("session/read").length, 2, "只在 #9（有任务在跑）与 #16（收口前）读过 session/read");
  assert.deepEqual(
    events.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["LAUNCHED", "A: done 1; B: done 2", "final: 1, 2, 3"],
    "最后一段发言是 #16 的；通知轮进行中的叙述也投影",
  );
  assert.deepEqual(
    events.filter((e) => e.kind === "command").map((e) => e.toolCallId),
    ["call_exec_a", "call_exec_b", "call_exec_c", "call_notif_tool_1", "call_notif_tool_2"],
    "三枚启动 + 通知轮两个工具调用的证据齐全",
  );
  assert.equal(events.filter((e) => e.kind === "tool_result").length, 5);
  child.kill();
});

test("zcode ⑬j: 通知 B 在通知轮已 stop 之后才到——不得在 B 的回答前收口，等 B 自己那一轮的回答", async () => {
  const bashA = toolPart({ callId: "call_seq_a", tool: "Bash", status: "completed", input: { command: "sleep 5; echo a" }, output: "a started" });
  const bashB = toolPart({ callId: "call_seq_b", tool: "Bash", status: "completed", input: { command: "sleep 30; echo b" }, output: "b started" });
  const stage1 = () => [
    userMsg("do the task"),
    assistantPartsMsg([bashA, bashB, { type: "step-finish", reason: "tool-calls" }]),
    assistantMsg("LAUNCHED", "stop"),
  ];
  const stage2 = () => [...stage1(), bgNotificationMsg("exec_seq_a", "call_seq_a"), assistantMsg("A result", "stop")];
  const stage3 = () => [...stage2(), bgNotificationMsg("exec_seq_b", "call_seq_b")];
  const stage4 = () => [...stage3(), assistantMsg("B result", "stop")];
  let fakeNow = 0;
  const { handle, child, peer } = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n === 2) return stage1();
        if (n === 3) return stage2();
        if (n === 4) return stage3();
        return stage4();
      },
      read: (n) => bgRead(
        n <= 2
          ? [
            bgJob({ taskId: "exec_seq_a", toolCallId: "call_seq_a", toolName: "Bash", taskKind: "bash", childSessionId: undefined }),
            bgJob({ taskId: "exec_seq_b", toolCallId: "call_seq_b", toolName: "Bash", taskKind: "bash", childSessionId: undefined }),
          ]
          : n <= 4
            ? [
              bgJob({ taskId: "exec_seq_a", toolCallId: "call_seq_a", toolName: "Bash", taskKind: "bash", childSessionId: undefined, status: "completed" }),
              bgJob({ taskId: "exec_seq_b", toolCallId: "call_seq_b", toolName: "Bash", taskKind: "bash", childSessionId: undefined }),
            ]
            : [
              bgJob({ taskId: "exec_seq_a", toolCallId: "call_seq_a", toolName: "Bash", taskKind: "bash", childSessionId: undefined, status: "completed" }),
              bgJob({ taskId: "exec_seq_b", toolCallId: "call_seq_b", toolName: "Bash", taskKind: "bash", childSessionId: undefined, status: "completed" }),
            ],
      ),
    },
  });
  const events = await collect(handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const done = events.at(-1);
  assert.equal(done.reason, "completed");
  // p3（A 轮已 stop、B 还在跑）不收口；p4（B 的通知到了、B 还没回答）不收口；
  // p5（B 的回答 stop）才收口。
  assert.equal(peer.polls(), 5);
  assert.equal(peer.framesOf("session/read").length, 3);
  assert.deepEqual(
    events.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["LAUNCHED", "A result", "B result"],
    "A 轮与 B 轮的发言都在，最后一段是 B 轮回答",
  );
  child.kill();
});

test("zcode ⑬k: 确认过有后台活后读不到状态不放行；从没认领过任务才照旧收口（第 3 轮）", async () => {
  // 正例腿：p2 读到 running（认领），p3 session/read 报错帧——不得放行，继续等；
  // p4 恢复读到 completed（宽限起点），p5 通知轮回答到位才收口。
  let fakeNow = 0;
  const errored = await runScenario({
    peerOptions: {
      messages: (n) => {
        if (n <= 1) return [];
        if (n <= 4) return bgTurn1();
        return bgTurn2();
      },
      read: (n) => (n === 3 ? null : bgRead([bgJob({ status: n <= 4 ? "running" : "completed" })])),
    },
  });
  const erroredEvents = await collect(errored.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(erroredEvents.at(-1).reason, "completed", "认领过的任务在读不到的那拍不放行");
  assert.deepEqual(
    erroredEvents.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["launched in background", "found: limit1 = 7, limit2 = 14"],
    "不是在报错拍按已有内容提前收口",
  );
  assert.equal(errored.peer.framesOf("session/read").length, 4);
  errored.child.kill();

  // 正例腿 2：读到了但没有 backgroundJobs 数组——同样不放行。
  fakeNow = 0;
  const missing = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 4 ? (n <= 1 ? [] : bgTurn1()) : bgTurn2()),
      read: (n) => (n === 3 ? { session: { status: "idle" } } : bgRead([bgJob({ status: n <= 4 ? "running" : "completed" })])),
    },
  });
  const missingEvents = await collect(missing.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  assert.equal(missingEvents.at(-1).reason, "completed");
  assert.equal(missing.peer.framesOf("session/read").length, 4);
  missing.child.kill();

  // 反例腿：session/read 从第一拍起就一直报错、从没认领过任务 → 照旧直接收口
  //（旧版本兼容；另见 ⑬f 腿 1 的缺 backgroundJobs 形状）。
  const neverClaimed = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : [userMsg("do the task"), assistantMsg("done text", "stop")]),
      read: () => null,
    },
  });
  const neverClaimedEvents = await collect(neverClaimed.handle);
  assert.equal(neverClaimedEvents.at(-1).reason, "completed", "没认领过任何任务：读不到照旧放行");
  assert.equal(neverClaimed.peer.framesOf("session/read").length, 1, "首个 stop 拍即收口");
  neverClaimed.child.kill();
});

test("zcode ⑬l: 只剩 bash 类后台活没动静（如开发服务器）——停滞门到点按已有内容正常收口；还有 subagent 在跑照旧失败", async () => {
  const devServerPart = toolPart({
    callId: "call_devsrv_1",
    tool: "Bash",
    status: "completed",
    input: { command: "npm run dev", run_in_background: true },
    output: "dev server started",
  });
  const devTurn = () => [
    userMsg("do the task"),
    assistantPartsMsg([devServerPart, { type: "step-finish", reason: "tool-calls" }]),
    assistantMsg("dev server launched", "stop"),
  ];
  // 正例腿：bash 任务一直 running、无任何生命体征 → 停滞门到点（300s floor）按
  // 已有内容收口 done(completed)，不判失败。
  let fakeNow = 0;
  const quiet = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : devTurn()),
      read: () => bgRead([bgJob({
        taskId: "exec_devsrv_1",
        toolCallId: "call_devsrv_1",
        toolName: "Bash",
        taskKind: "bash",
        childSessionId: undefined,
      })]),
    },
  });
  const quietEvents = await collect(quiet.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const quietDone = quietEvents.at(-1);
  assert.equal(quietDone.reason, "completed", "worker 留下的没动静的后台命令不把做完的运行判失败");
  assert.ok(!JSON.stringify(quietEvents).includes("turn stalled"), "不走停滞失败文案");
  assert.deepEqual(
    quietEvents.filter((e) => e.kind === "message" && e.role === "assistant").map((e) => e.parts[0].text),
    ["dev server launched"],
    "按已有内容收口",
  );
  assert.equal(quiet.peer.polls(), 12, "停滞门到点（300s floor）才收口——不是提前放行");
  quiet.child.kill();

  // 反例腿：还有 subagent 任务在跑 → 不适用，照旧停滞失败。
  fakeNow = 0;
  const subagent = await runScenario({
    peerOptions: {
      messages: (n) => (n <= 1 ? [] : bgTurn1()),
      read: () => bgRead([bgJob({ status: "running", childSessionId: "sess_sub_child_1" })]),
    },
  });
  const subagentEvents = await collect(subagent.handle, {
    pollInterval: 2,
    stallClock: () => fakeNow,
    onPollTick: () => { fakeNow += 30_000; },
  });
  const subagentDone = subagentEvents.at(-1);
  assert.equal(subagentDone.reason, "failed", "还有 subagent 在跑：bash 类豁免不适用");
  assert.match(subagentDone.error, /turn stalled/);
  subagent.child.kill();
});

test("zcode ⑬m: 停滞门到点前后任务刚结束、通知晚一拍——不拿旧回答收口，也不判停滞失败", async () => {
  // 停滞门在第 12 拍执行收口（⑬l）：任务在它之前、取证中、到点那一拍结束都要等到通知轮。
  for (const taskKind of ["bash", "subagent"]) {
    for (const endsAt of [10, 11, 12]) {
      let fakeNow = 0;
      const { handle, child } = await runScenario({
        peerOptions: {
          messages: (n) => (n <= 1 ? [] : n <= endsAt ? bgTurn1() : bgTurn2()),
          read: (n) => bgRead([bgJob({ taskKind, status: n < endsAt ? "running" : "completed" })]),
        },
      });
      const events = await collect(handle, {
        pollInterval: 2,
        stallClock: () => fakeNow,
        onPollTick: () => { fakeNow += 30_000; },
      });
      const label = `${taskKind} 第 ${endsAt} 拍结束`;
      assert.equal(events.at(-1).reason, "completed", label);
      assert.equal(
        events.filter((e) => e.kind === "message" && e.role === "assistant").at(-1).parts[0].text,
        "found: limit1 = 7, limit2 = 14",
        `${label}：回答是通知轮的`,
      );
      child.kill();
    }
  }
});
