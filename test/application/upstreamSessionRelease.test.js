// test/application/upstreamSessionRelease.test.js
//
// TD-250（决定 0056）A1b 钉：验收（run.delivery_accepted）后的线系上游会话卫生。
// 两层：upstreamSessionRelease 纯函数/工厂（注入 registry+backend）；
// decideRunDelivery 触发合同（accepted 才触发、rejected 永不、释放抛错被吞）。

import test from "node:test";
import assert from "node:assert/strict";
import {
  sessionIdFromEvents,
  releaseOutcomeEvent,
  releaseUpstreamSessionForRun,
  makeAcceptedSessionRelease,
} from "../../src/application/upstreamSessionRelease.js";
import { decideRunDelivery } from "../../src/application/runDelivery.js";

// ===== 纯函数 =====

test("TD-250 A1b: sessionIdFromEvents 取最后一条绑定 session.created；缺席/非数组 → null", () => {
  assert.equal(sessionIdFromEvents([
    { type: "session.created", backendSessionId: "session_first", seq: 1 },
    { type: "run.state_change", seq: 2 },
    { type: "session.created", backendSessionId: "session_second", seq: 3 },
  ]), "session_second");
  assert.equal(sessionIdFromEvents([{ type: "run.metrics" }]), null);
  assert.equal(sessionIdFromEvents([]), null);
  assert.equal(sessionIdFromEvents(null), null);
  assert.equal(sessionIdFromEvents([{ type: "session.created", backendSessionId: "" }]), null);
});

test("TD-250 A1b: releaseOutcomeEvent 闭集映射与 runManager 侧逐字同源", () => {
  assert.deepEqual(releaseOutcomeEvent("s", { outcome: "deleted" }),
    { type: "run.upstream_session_deleted", payload: { backendSessionId: "s" } });
  assert.deepEqual(releaseOutcomeEvent("s", { outcome: "already_gone" }),
    { type: "run.upstream_session_already_gone", payload: { backendSessionId: "s" } });
  assert.deepEqual(releaseOutcomeEvent("s", { outcome: "skipped_busy" }),
    { type: "run.upstream_session_delete_skipped", payload: { backendSessionId: "s", reason: "busy" } });
  assert.deepEqual(releaseOutcomeEvent("s", { outcome: "failed", reason: "upstream_rejected", code: 50001 }),
    { type: "run.upstream_session_delete_failed", payload: { backendSessionId: "s", reason: "upstream_rejected", code: 50001 } });
  assert.deepEqual(releaseOutcomeEvent("s", { outcome: "failed", reason: "bogus" }),
    { type: "run.upstream_session_delete_failed", payload: { backendSessionId: "s", reason: "http_error" } });
  assert.deepEqual(releaseOutcomeEvent("s", null),
    { type: "run.upstream_session_delete_failed", payload: { backendSessionId: "s", reason: "http_error" } });
});

// ===== 工厂（注入 registry / backendFor）=====

function fakeRegistryFn(agent) {
  return async () => ({ getAgent: (id) => (id === agent.id ? agent : (() => { throw new Error("Unknown agent"); })()) });
}

test("TD-250 A1b: makeAcceptedSessionRelease——能力在场+有会话 → 恰一事件落验收转录", async () => {
  const released = [];
  const agent = { id: "kimi", backend: "kimi-web", serveUrl: "http://x", tokenEnv: "T" };
  const release = makeAcceptedSessionRelease({
    registryPath: "/r.json",
    readRegistryFn: fakeRegistryFn(agent),
    backendForFn: () => ({
      supportsSessionRelease: true,
      async releaseSession(a, sid) { released.push({ a: a.id, sid }); return { outcome: "deleted" }; },
    }),
  });
  const appended = [];
  const transcript = { async append(type, payload) { appended.push({ type, payload }); } };
  const fired = await release({
    agentId: "kimi",
    events: [{ type: "session.created", backend: "kimi-web", backendSessionId: "session_lin", agentId: "kimi", seq: 1 }],
    transcript,
  });
  assert.equal(fired.session, true);
  assert.deepEqual(released, [{ a: "kimi", sid: "session_lin" }]);
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, "run.upstream_session_deleted");
  assert.equal(appended[0].payload.backendSessionId, "session_lin");
});

test("160: makeAcceptedSessionRelease 取合成后的生效条目——注册表只写本机差异，backend 来自车道表", async () => {
  const released = [];
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "wao-td250-160-"));
  try {
  // 注册表只写本机接线（laneOverrides）；车道表供给 backend/model（第 160 批）。
  const registryPath = join(dir, "agents.json");
  writeFileSync(registryPath, JSON.stringify({
    laneOverrides: { kimi: { cwd: "D:/w", serveUrl: "http://x", tokenEnv: "T" } },
  }), "utf8");
  const lanesDoc = {
    ok: true, path: "<fixture>", sha256: "f".repeat(64), issues: [], rolesHint: [],
    lanes: [{ id: "kimi", backend: "kimi-web", model: { id: "kimi-code/k3" }, reasoning: { effort: null }, wiring: { tokenEnv: "T" }, certification: { profile: "delta" }, aliases: {} }],
  };
  const release = makeAcceptedSessionRelease({
    registryPath,
    backendForFn: () => ({
      supportsSessionRelease: true,
      async releaseSession(a, sid) { released.push({ backend: a.backend, sid }); return { outcome: "deleted" }; },
    }),
    lanesMergeDoc: lanesDoc,
  });
  const appended = [];
  const fired = await release({
    agentId: "kimi",
    events: [{ type: "session.created", backend: "kimi-web", backendSessionId: "session_lin", agentId: "kimi", seq: 1 }],
    transcript: { async append(type, payload) { appended.push({ type, payload }); } },
  });
  assert.equal(fired.session, true, "合成后的生效条目可解析 backend → 释放照常");
  assert.deepEqual(released, [{ backend: "kimi-web", sid: "session_lin" }]);
  assert.equal(appended[0]?.type, "run.upstream_session_deleted");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("TD-250 A1b: 能力缺席/无会话/未知 agent/注册表故障 → 零事件零副作用（静默 no-op）", async () => {
  const appended = [];
  const transcript = { async append(type, payload) { appended.push({ type, payload }); } };
  const events = [{ type: "session.created", backend: "kimi-web", backendSessionId: "session_lin", agentId: "kimi", seq: 1 }];
  const mk = ({ backend, registryFn }) => makeAcceptedSessionRelease({
    registryPath: "/r.json",
    readRegistryFn: registryFn ?? fakeRegistryFn({ id: "kimi" }),
    backendForFn: () => backend,
  });
  // 能力缺席
  let fired = await mk({ backend: {} })({ agentId: "kimi", events, transcript });
  assert.equal(fired.session, false);
  // 无会话（pre-spawn 形态）
  fired = await mk({
    backend: { supportsSessionRelease: true, async releaseSession() { throw new Error("must not"); } },
    registryFn: fakeRegistryFn({ id: "kimi" }),
  })({ agentId: "kimi", events: [], transcript });
  assert.equal(fired.session, false);
  // agentId unknown 哨兵
  fired = await mk({ backend: { supportsSessionRelease: true } })({ agentId: "unknown", events, transcript });
  assert.equal(fired.session, false);
  // 注册表抛错
  fired = await mk({
    backend: { supportsSessionRelease: true },
    registryFn: async () => { throw new Error("registry io"); },
  })({ agentId: "kimi", events, transcript });
  assert.equal(fired.session, false);
  assert.equal(appended.length, 0);
});

// ===== 第 242a 批第 2 轮（TD-422）：验收不再触发释放；释放挪到回收 =====

test("第 242a 批第 2 轮: decide accepted / rejected 都不触发任何释放——收下只落裁决事实，工作树与会话留给续接和 reclaim", async () => {
  const mkTranscript = (decisionResult) => {
    const appended = [];
    return {
      appended,
      transcript: {
        async tryAppendDecision() { return decisionResult; },
        async append(type, payload) { appended.push({ type, payload }); },
      },
    };
  };
  const events = [{ type: "session.created", backend: "kimi-web", backendSessionId: "session_lin", agentId: "kimi", seq: 1 }];
  const calls = [];
  const run = async (decision, decisionResult) => {
    const { transcript, appended } = mkTranscript(decisionResult);
    const res = await decideRunDelivery({
      runId: "run_td250_a1b",
      runDir: "/runs",
      decision,
      reason: "ok",
      readTranscriptFn: async () => events,
      transcriptFactory: async () => transcript,
      // 旧装配面即使还传这个键，也不得被调用（函数签名已不再接受）。
      sessionRelease: async () => { calls.push(decision); return true; },
    });
    return { res, appended };
  };
  const ok = await run("accepted", { accepted: true, event: { type: "run.delivery_accepted" } });
  assert.equal(ok.res.accepted, true);
  const rej = await run("rejected", { accepted: true, event: { type: "run.delivery_rejected" } });
  assert.equal(rej.res.accepted, true);
  assert.deepEqual(calls, [], "验收路径零释放调用");
  assert.deepEqual([...ok.appended, ...rej.appended], [], "验收路径零释放事件");
});

test("第 242a 批第 2 轮: releaseUpstreamSessionForRun——回收期能力在场+有会话 → 恰一事件；无会话/无能力/没注册表 → 零事件", async () => {
  const appended = [];
  const transcript = { async append(type, payload) { appended.push({ type, payload }); } };
  const events = [{ type: "session.created", backend: "kimi-web", backendSessionId: "session_reclaim", agentId: "kimi", seq: 1 }];
  const registryFn = async () => ({ getAgent: (id) => (id === "kimi" ? { id: "kimi", backend: "kimi-web" } : (() => { throw new Error("Unknown agent"); })()) });
  const capable = { supportsSessionRelease: true, async releaseSession() { return { outcome: "deleted" }; } };
  const out = await releaseUpstreamSessionForRun({
    runId: "run_reclaim", agentId: "kimi", events, transcript,
    registryPath: "/r.json", readRegistryFn: registryFn, backendForFn: () => capable,
  });
  assert.deepEqual([out.released, out.outcome], [true, "deleted"]);
  assert.deepEqual(appended, [{ type: "run.upstream_session_deleted", payload: { backendSessionId: "session_reclaim" } }]);

  const noEvent = async (input) => {
    const got = await releaseUpstreamSessionForRun({ runId: "r", agentId: "kimi", events, transcript, registryPath: "/r.json", readRegistryFn: registryFn, backendForFn: () => capable, ...input });
    return got.released;
  };
  assert.equal(await noEvent({ agentId: "unknown" }), false, "信封 agentId 不可用：不猜");
  assert.equal(await noEvent({ events: [] }), false, "没有 session.created：零事件");
  assert.equal(await noEvent({ backendForFn: () => ({ supportsSessionRelease: false }) }), false, "后端没有能力：零事件");
  assert.equal(await noEvent({ registryPath: "" }), false, "没配置注册表：零事件");
  assert.equal(appended.length, 1, "失败/跳过都不写事件");
});
