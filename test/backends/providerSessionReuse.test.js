import { test } from "node:test";
import assert from "node:assert/strict";

import { backendFor } from "../../src/backends/factory.js";
import { CodexStreamParser } from "../../src/backends/parsers/codex.js";

// provider 会话复用接线（2026-09-21，ADR-0031 §3.6 形状的运行期自产 id 变体）。
// 上游事实（直跑实测）：`codex exec resume <thread_id>` 能跨 run 携带上下文，
// 错 id 一律 fail-closed。本文件钉 WAO 侧接线：resume 轮编译出正确的续接参数、
// id 缺失在派发前拒绝（双重拒绝点）、parser 只捕获不 emit。

const CODEX_THREAD = "01a0c56d-981d-7ad3-9613-0050e1546f8d";
const RESUME_ROUTING = { mode: "lead_workspace", opaqueUuid: "00000000-0000-4000-8000-000000000000", turn: "resume", priorRunId: "run_20260921000000000aaaaa" };

test("codex: resume 轮编译 exec resume <thread_id>，id 缺失派发前拒绝", () => {
  const backend = backendFor({ backend: "codex" });
  const resumed = backend.buildArgs({}, { prompt: "ping", sessionReuse: RESUME_ROUTING, priorProviderSessionId: CODEX_THREAD });
  assert.deepEqual(resumed.slice(0, 3), ["exec", "resume", CODEX_THREAD], "resume 轮以 exec resume <thread_id> 续接前任会话");
  assert.ok(resumed.includes("--json"), "续接仍走 --json 事件流");
  assert.equal(resumed[resumed.length - 1], "-", "提示位仍在末尾（提示词走标准输入）");
  assert.throws(
    () => backend.buildArgs({}, { prompt: "ping", sessionReuse: RESUME_ROUTING }),
    /prior provider thread id/,
    "resume 轮缺 priorProviderSessionId 必须派发前拒绝（绝不静默开新对话）",
  );
  const fresh = backend.buildArgs({}, { prompt: "ping" });
  assert.deepEqual(fresh.slice(0, 3), ["exec", "--json", "--skip-git-repo-check"], "非复用派发参数逐字节不变");
});

test("parser 只捕获运行时广告的会话 id（不 emit、不猜）", () => {
  const codex = new CodexStreamParser();
  assert.equal(codex.sessionId(), null, "未广告时为 null");
  const codexEvents = codex.feed('{"type":"thread.started","thread_id":"' + CODEX_THREAD + '"}\n');
  assert.equal(codex.sessionId(), CODEX_THREAD, "codex thread.started.thread_id 被捕获");
  assert.deepEqual(codexEvents, [], "捕获不产生额外事件（事件流逐字节不变）");
  const junk = new CodexStreamParser();
  junk.feed('{"type":"thread.started","thread_id":""}\n');
  assert.equal(junk.sessionId(), null, "空串不算可归因会话 id（fail-closed）");
});

// ===== TD188（2026-09-27）：proc_<pid> 占位身份不得交给 provider =====
//
// 生产事故（run_20260926235905551efnojy，TD-188）：Kimi 交付续接把
// session.created.backendSessionId=proc_43244（ProcessBackend spawn 时刻的本地
// 进程标识）当作 provider 会话标识传给续接参数，上游报 Session not found、零工具
// 执行。本节钉 backend 侧防线：compile 守卫拒绝占位 id，backend-owned 纯验证
// 钩子（canResumeWithRecoveredSessionId）给出"该 backend 能否用这个转录取回 id
// 续接"的判定；claude-code 覆写为恒 true（续接编译 routing.opaqueUuid，从不
// 消费该 id——合法 opaque 路径不得被全局 proc 前缀规则误伤）。

test("TD188: codex resume 轮 buildArgs 拒绝 proc_<pid> 占位 priorProviderSessionId（派发前 fail-closed）", async () => {
  const { isProcessPlaceholderSessionId } = await import("../../src/backends/processBackend.js");
  assert.equal(isProcessPlaceholderSessionId("proc_43244"), true, "proc_<pid> 是本类 spawn 时刻写出的占位形状");
  assert.equal(isProcessPlaceholderSessionId("01a0c56d-981d-7ad3-9613-0050e1546f8d"), false, "runtime 自产 native id 不是占位");
  assert.equal(isProcessPlaceholderSessionId("proc_notanumber"), false, "非数字后缀不是本类写出的形状");
  assert.equal(isProcessPlaceholderSessionId(12345), false, "非字符串恒不是占位（调用方判型）");

  const codex = backendFor({ backend: "codex" });
  assert.throws(
    () => codex.buildArgs({}, { prompt: "ping", sessionReuse: RESUME_ROUTING, priorProviderSessionId: "proc_43244" }),
    /prior provider thread id.*refusing instead of silently starting a fresh codex conversation/s,
    "codex resume 轮收到占位进程号必须在派发前拒绝（绝不把 proc_PID 当 thread id）",
  );
});

test("TD188: canResumeWithRecoveredSessionId —— codex 拒占位、放 native；claude 恒 true（opaque 路径）", async () => {
  const { CodexBackend } = await import("../../src/backends/codex.js");
  const { ClaudeCodeBackend } = await import("../../src/backends/claudeCode.js");

  const codex = new CodexBackend();
  assert.equal(codex.canResumeWithRecoveredSessionId("proc_43244"), false, "codex：proc-only 缺真实 id 必须 fail-closed");
  assert.equal(codex.canResumeWithRecoveredSessionId(CODEX_THREAD), true, "codex：thread.started 广告的 thread id 可续接");

  const claude = new ClaudeCodeBackend();
  assert.equal(claude.canResumeWithRecoveredSessionId("proc_1234"), true,
    "claude：续接编译 routing.opaqueUuid（--resume <uuid>），从不消费取回 id——proc 身份不是阻断（合法 opaque 路径保留）");
  assert.equal(claude.canResumeWithRecoveredSessionId(CODEX_THREAD), true, "claude：任何取回值都不阻断（该 lane 不消费它）");
});

// ===== 第 163 批（TD-371）：会审席谱系路由骑同一条续接通道 =====
//
// 路由信封的 mode 只选 uuid 键空间（lead_workspace / run_lineage / consult_lineage），
// backend 编译参数的面不变：claude-code 首轮 --session-id、续轮 --resume（同一
// opaque uuid）；codex 续轮 exec resume <native thread id>。本节用 consult_lineage
// 信封逐项钉住这些参数（会审续接不另开一条后端通道）。

const CONSULT_FIRST = {
  mode: "consult_lineage",
  opaqueUuid: "11111111-1111-4111-8111-111111111111",
  turn: "first",
};
const CONSULT_RESUME = {
  mode: "consult_lineage",
  opaqueUuid: "11111111-1111-4111-8111-111111111111",
  turn: "resume",
  priorRunId: "run_20261129160000000abcde",
};

test("第 163 批：claude-code consult_lineage 首轮 --session-id / 续轮 --resume（同一固定 uuid）", async () => {
  const { ClaudeCodeBackend } = await import("../../src/backends/claudeCode.js");
  const backend = new ClaudeCodeBackend();
  const first = backend.buildArgs({}, { prompt: "ping", sessionReuse: CONSULT_FIRST });
  const sessionIdAt = first.indexOf("--session-id");
  assert.ok(sessionIdAt >= 0, "首轮必须带 --session-id");
  assert.equal(first[sessionIdAt + 1], CONSULT_FIRST.opaqueUuid, "首轮会话 id = 控制面派生的 opaque uuid");
  assert.ok(!first.includes("--resume"), "首轮不带 --resume");
  assert.ok(!first.includes("--no-session-persistence"), "首轮不能关会话持久化（否则续接无会话可续）");

  const resumed = backend.buildArgs({}, { prompt: "ping", sessionReuse: CONSULT_RESUME });
  const resumeAt = resumed.indexOf("--resume");
  assert.ok(resumeAt >= 0, "续轮必须带 --resume");
  assert.equal(resumed[resumeAt + 1], CONSULT_RESUME.opaqueUuid, "续轮续接同一固定 uuid（与进程号无关）");
  assert.ok(!resumed.includes("--session-id"), "续轮不带 --session-id");
});

test("第 163 批：codex consult_lineage 续轮编译 exec resume <native id>（会话 id 由转录取回、不进信封）", () => {
  const codex = backendFor({ backend: "codex" });
  const resumed = codex.buildArgs({}, {
    prompt: "ping", sessionReuse: CONSULT_RESUME, priorProviderSessionId: CODEX_THREAD,
  });
  assert.deepEqual(resumed.slice(0, 3), ["exec", "resume", CODEX_THREAD],
    "consult_lineage 续轮与既有会话复用同一条 exec resume 通道");
  assert.throws(
    () => codex.buildArgs({}, { prompt: "ping", sessionReuse: CONSULT_RESUME }),
    /prior provider thread id/,
    "缺 native id 仍在派发前 fail-closed（绝不静默新会话）",
  );
  const first = codex.buildArgs({}, { prompt: "ping", sessionReuse: CONSULT_FIRST });
  assert.deepEqual(first.slice(0, 3), ["exec", "--json", "--skip-git-repo-check"],
    "首轮照常新会话（codex 的 native id 由运行时自产）");
});

test("第 163 批：deepseek-acp / zcode 声明 supportsSessionReuse 且拒占位取回 id（session/resume 通道见各自套件）", async () => {
  const { DeepSeekAcpBackend } = await import("../../src/backends/deepSeekAcp.js");
  const { ZcodeBackend } = await import("../../src/backends/zcode.js");
  const acp = new DeepSeekAcpBackend();
  const zcode = new ZcodeBackend();
  assert.equal(acp.supportsSessionReuse, true);
  assert.equal(zcode.supportsSessionReuse, true);
  assert.equal(zcode.canResumeWithRecoveredSessionId("proc_123"), false, "zcode 拒占位进程号");
  assert.equal(zcode.canResumeWithRecoveredSessionId("sess_native_1"), true, "zcode 接受上游自产 sess_ id");
  // ACP 的 resume 通道是 session/resume {sessionId, cwd}；wire 面由
  // test/backends/deepSeekAcp.test.js「§3.6 resume」与第 163 批用例逐字钉住，
  // 本文件只钉共享路由面（mode 不选后端通道）。
});
