// test/run-lifecycle/b265-consultCapacityResume.test.js
//
// 第 265 批：会审席因 provider 临时过载失败后，`--follows` 续接同一 provider 会话。
//
// 上下文：会审席默认续接自己上一轮的会话（consult_lineage）；认领矩阵原先只认
// 父轮终态 == completed，于是"上一轮 provider 过载失败（provider_capacity）但会话
// 确实建立过"的席位被当成 parent_not_completed，`--follows` 开新一代，前面建立的
// 会话与缓存全丢。
//
// 合同（docs/02-architecture.md §4.10「会审席谱系续接」、docs/usage/consult.md）：
//   - 失败判断只读该运行自己的转录与现有诊断函数（diagnoseFailure 的闭集 category，
//     不另造分类）；只有 state === "failed" 且 category === "provider_capacity"
//     才进入"可续"判定；
//   - 转录里确实绑定过 provider 会话（classifyProviderSessionBinding 为 bound）→
//     同一谱系槽/同一 opaque uuid 续接（走现有 resolveConsultSeatTurn 路由）；
//   - 会话没建立过（absent）→ 照旧新一代，原因 parent_has_no_provider_session；
//   - 失败原因是别的（crash / no_effect / aborted…）→ 照旧新一代，parent_not_completed；
//   - 停止未核验、绑定损坏仍按既有安全门留原判（parent_stop_unverified /
//     resume_uncertain）——过载不是绕过停止核对的理由。
//
// 已知局限：无法在测试里制造真实 529 / capacity，这一路只用夹具证明；真实冒烟由
// Lead 在下次真遇到时补。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createConsultLineageStore,
  resolveConsultSeatTurn,
} from "../../src/application/consultLineage.js";

const MATERIAL = {
  rootConsultId: "consult_root_265",
  workspace: "D:/src/repo265",
  agentId: "seat_a",
  laneFingerprint: "lane:0123456789abcdef",
  roleSha256: "none",
};
const SHA = "1".repeat(40);
const NOW = 100 * 24 * 60 * 60 * 1000;
const BACKEND_OK = { canResume: () => true };
const PARENT = { runId: "run_parent_265", consultId: "consult_round_1", round: 1 };

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), `wao-b265-cl-${prefix}-`));
}

function transcripts(map) {
  return async (path) => {
    const id = String(path).split(/[\\/]/).pop().replace(/\.jsonl$/, "");
    const events = map.get(id);
    if (events === "unreadable") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return events ?? [];
  };
}

function turn(runDir, overrides = {}) {
  return {
    runDir,
    ...MATERIAL,
    seatAgentId: MATERIAL.agentId,
    consultId: "consult_round_1",
    round: 1,
    runId: PARENT.runId,
    backend: BACKEND_OK,
    now: NOW,
    readTranscriptFn: transcripts(new Map()),
    ...overrides,
  };
}

const secondRound = (runDir, readTranscriptFn, extra = {}) => turn(runDir, {
  consultId: "consult_round_2", round: 2, runId: "run_seat_265",
  parent: PARENT, parentTargetSha: SHA, readTranscriptFn, ...extra,
});

/** 先建第一轮槽（runId = 父轮 runId），返回第一轮的 uuid 供同代会话断言。 */
async function seedFirstRound(runDir) {
  return resolveConsultSeatTurn(turn(runDir));
}

const ts = new Date(NOW - 1000).toISOString();

/**
 * 父轮转录：会话建立事实（可选）+ 终局错误 + 终态迁移（可选停止核验）。
 * providerOverload 默认 true → 写一条 phase:"wait" 的 529 过载 run.error（真实形状）；
 * false → 写一条普通的 crash 文本（诊断 category=crash）。
 */
function parentEvents(runId, {
  sessionIds = [`native-${runId}`],
  backend = "codex",
  boundSessionId = null,
  terminalTo = "failed",
  stopVerified = true,
  rateLimitMissingStop = false,
  providerOverload = true,
  stopRequested = false,
} = {}) {
  const events = [
    ...sessionIds.map((id) => ({ type: "session.created", runId, backend, backendSessionId: id, ts })),
  ];
  // 第 265 批续修 1：运行期绑定的 native provider 会话事实（既有事件，不新造）。
  if (boundSessionId !== null) {
    events.push({
      type: "run.provider_session_bound",
      runId,
      backend,
      backendSessionId: sessionIds[0] ?? "proc_4242",
      providerSessionId: boundSessionId,
      ts,
    });
  }
  if (providerOverload) {
    events.push({ type: "run.error", runId, phase: "wait", error: "API Error: 529 Overloaded", ts });
  } else {
    events.push({ type: "run.error", runId, phase: "wait", error: "process exited with code 1", ts });
  }
  if (stopRequested) {
    events.push({ type: "run.stop_requested", runId, statedReason: "lead stopped it", ts });
  }
  events.push({ type: "run.state_change", runId, from: "running", to: terminalTo, reason: stopRequested ? "stop_requested" : "backend_error", ts });
  if (stopVerified && !rateLimitMissingStop) {
    events.push({ type: "run.stop_verified", runId, outcome: "verified", ts });
  }
  return events;
}

async function withRunDir(fn) {
  const runDir = tmp("runs");
  try { return await fn(runDir); } finally { rmSync(runDir, { recursive: true, force: true }); }
}

// ===== 核心矩阵 =====

test("B265-CL-1: provider_capacity 失败 + 已绑定 provider 会话 → follows 续接同一会话（同槽同 uuid）", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    assert.equal(first.kind, "first");
    const readTranscriptFn = transcripts(new Map([[PARENT.runId, parentEvents(PARENT.runId)]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resumed", "过载失败不再被 parent_not_completed 打回");
    assert.deepEqual(d.routing, {
      mode: "consult_lineage",
      opaqueUuid: first.routing.opaqueUuid,
      turn: "resume",
      priorRunId: PARENT.runId,
    }, "同一谱系槽、同一 opaque uuid、从父轮取回会话");
    assert.equal(d.parentFacts.providerSessionId, `native-${PARENT.runId}`);
    assert.equal(d.resumeOff, undefined, "没有新开会话的原因");
    const entry = await createConsultLineageStore(runDir).readEntry(d.keyHash);
    assert.equal(entry.runId, "run_seat_265", "槽改记本轮");
  });
});

test("B265-CL-2: provider_capacity 失败但会话没建立过 → 新一代，原因 parent_has_no_provider_session", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { sessionIds: [] }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh", "会话没建立过，不能假装续接");
    assert.deepEqual(d.resumeOff, { reason: "parent_has_no_provider_session" });
    assert.equal(d.routing.turn, "first");
  });
});

test("B265-CL-3: provider_capacity 失败但绑定损坏 → resume_uncertain（零派发，不自动重发）", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { sessionIds: ["native-a", "native-b"] }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resume_uncertain");
    assert.equal(d.reason, "binding_damaged");
  });
});

test("B265-CL-4: 失败原因不是 provider_capacity → 照旧新一代 parent_not_completed", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { providerOverload: false }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh");
    assert.deepEqual(d.resumeOff, { reason: "parent_not_completed" });
  });
});

test("B265-CL-5: aborted 父轮（不是 failed）→ 照旧 parent_not_completed", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { terminalTo: "aborted", stopRequested: true }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh");
    assert.deepEqual(d.resumeOff, { reason: "parent_not_completed" },
      "过载诊断不扩到 aborted：aborted 走既有 aborted_manual 语义");
  });
});

test("B265-CL-6: provider_capacity 但停止未核验 → 安全门优先：parent_stop_unverified", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { rateLimitMissingStop: true }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh");
    assert.deepEqual(d.resumeOff, { reason: "parent_stop_unverified" },
      "过载不是绕过停止核对的理由");
  });
});

// 第 265 批续修 1（sol）：claude-code 的 `proc_<pid>` 只是进程占位，不证明会话
// 建立过——过载失败这条新分支必须看到 native 会话证据（run.provider_session_bound）。

test("B265-CL-7: provider_capacity + claude 进程占位（proc_<pid>）→ 新一代 parent_has_no_provider_session", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, {
        backend: "claude-code",
        sessionIds: ["proc_4242"],
        // 没有 run.provider_session_bound：claude 只落了 spawn 身份占位。
      }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh", "proc_<pid> 只证明进程起来过，不冒充已建立会话");
    assert.deepEqual(d.resumeOff, { reason: "parent_has_no_provider_session" });
  });
});

test("B265-CL-8: provider_capacity + claude 占位但已绑定 native 会话（run.provider_session_bound）→ 续接", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, {
        backend: "claude-code",
        sessionIds: ["proc_4242"],
        boundSessionId: "claude-native-session-9",
      }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resumed", "有 native 绑定事实才算会话确实建立过");
    assert.equal(d.routing.turn, "resume");
    assert.equal(d.routing.opaqueUuid, first.routing.opaqueUuid);
    assert.equal(d.parentFacts.providerSessionId, "claude-native-session-9");
  });
});
