// test/run-lifecycle/b265-consultCapacityResume.test.js
//
// 第 300 批：会审席能不能续接，只看会话还在不在，不看上次为什么失败。
//
// 历史：第 265 批先只给"provider 临时过载失败（provider_capacity）"开了一个口子；
// 真实记录（11-29 起共 153 席）显示断线（MiniMax `upstream error: terminated`、
// Kimi `fetch failed`、Opus `ENOTFOUND`）、额度用完、超时、崩溃同样已建立会话，
// 却都被 `parent_not_completed` 换成新会话。本批删掉失败原因这一维：
//
// 合同（docs/02-architecture.md §4.10「会审席谱系续接」、docs/usage/consult.md）：
//   - 任何终态（completed / failed / timed_out / aborted）的父轮，只要
//     classifyProviderSessionBinding 证明会话确实建立过（native 绑定）→ 同一谱系
//     槽/同一 opaque uuid 续接；
//   - 没有绑定 → 新一代 + parent_has_no_provider_session；未完成的父轮只有进程占位
//     （proc_<pid>）同样新一代；完成的父轮维持原判（占位交给后端判定，不收紧）；
//   - 绑定损坏 → 仍 resume_uncertain（零派发，不自动重发）；
//   - 停止/清理门（第 300 批续修 2，与交付续接同一个 resumeCleanupGate）：终态后
//     收尾完成事实（run.cleanup_done / run.cleanup_error）未落且还很新 → busy（原会话
//     保留，过一会儿再来）；早已安静仍没有它 → aborted 看停止是否已核验（未核验才
//     parent_stop_unverified），其余放行。
//
// 已知局限：无法在测试里制造真实断线/529，这一路只用夹具证明；真实冒烟由 Lead
// 在下次真遇到时补。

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
  rootConsultId: "consult_root_300",
  workspace: "D:/src/repo300",
  agentId: "seat_a",
  laneFingerprint: "lane:0123456789abcdef",
  roleSha256: "none",
};
const SHA = "1".repeat(40);
const NOW = 100 * 24 * 60 * 60 * 1000;
const BACKEND_OK = { canResume: () => true };
const PARENT = { runId: "run_parent_300", consultId: "consult_round_1", round: 1 };

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), `wao-b300-cl-${prefix}-`));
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
  consultId: "consult_round_2", round: 2, runId: "run_seat_300",
  parent: PARENT, parentTargetSha: SHA, readTranscriptFn, ...extra,
});

/** 先建第一轮槽（runId = 父轮 runId），返回第一轮的 uuid 供同代会话断言。 */
async function seedFirstRound(runDir) {
  return resolveConsultSeatTurn(turn(runDir));
}

const ts = new Date(NOW - 1000).toISOString();

/**
 * 父轮转录：会话建立事实（可选）+ 终局错误（可选）+ 终态迁移 + 停止事实（可选）。
 * 默认 completed + 已核验停止 + cleanup_done。cleanupDone:false = 终态后收尾还没写完成事实（刚结束）。
 */
function parentEvents(runId, {
  sessionIds = [`native-${runId}`],
  backend = "codex",
  boundSessionId = null,
  terminalTo = "completed",
  error = null,
  stopVerified = true,
  cleanupDone = true,
  stopRequested = false,
  eventTs = ts,
} = {}) {
  const events = [
    ...sessionIds.map((id) => ({ type: "session.created", runId, backend, backendSessionId: id, ts: eventTs })),
  ];
  if (boundSessionId !== null) {
    events.push({
      type: "run.provider_session_bound",
      runId,
      backend,
      backendSessionId: sessionIds[0] ?? "proc_4242",
      providerSessionId: boundSessionId,
      ts: eventTs,
    });
  }
  if (error !== null) {
    events.push({ type: "run.error", runId, phase: "wait", error, ts: eventTs });
  }
  if (stopRequested) {
    events.push({ type: "run.stop_requested", runId, statedReason: "lead stopped it", ts: eventTs });
  }
  events.push({ type: "run.state_change", runId, from: "running", to: terminalTo, reason: stopRequested ? "stop_requested" : "done", ts: eventTs });
  if (stopVerified) {
    events.push({ type: "run.stop_verified", runId, outcome: "verified", ts: eventTs });
  } else {
    events.push({ type: "run.stop_unverified", runId, outcome: "alive", ts: eventTs });
  }
  if (cleanupDone) events.push({ type: "run.cleanup_done", runId, ts: eventTs });
  return events;
}

async function withRunDir(fn) {
  const runDir = tmp("runs");
  try { return await fn(runDir); } finally { rmSync(runDir, { recursive: true, force: true }); }
}

// ===== 核心矩阵：终态形状 × 会话绑定 =====

// 真实记录里的四种"上一轮结束方式"——诊断类别不再参与续接判定，只作为形状来源。
const TERMINAL_SHAPES = [
  ["断线失败", { terminalTo: "failed", error: "BYOK provider minimax_api upstream error: terminated" }],
  ["额度用完", { terminalTo: "failed", error: "API Error: 529 Overloaded" }],
  ["超时", { terminalTo: "timed_out" }],
  ["崩溃", { terminalTo: "failed", error: "process exited with code 1" }],
];

const BINDINGS = [
  ["会话已绑定", { sessionIds: ["native-session"] }, "resumed", null],
  ["只有占位", { sessionIds: ["proc_4242"] }, "fresh", "parent_has_no_provider_session"],
  ["没有会话", { sessionIds: [] }, "fresh", "parent_has_no_provider_session"],
  ["绑定损坏", { sessionIds: ["native-a", "native-b"] }, "resume_uncertain", "binding_damaged"],
];

for (const [shapeLabel, shape] of TERMINAL_SHAPES) {
  for (const [bindingLabel, binding, expectKind, expectReason] of BINDINGS) {
    test(`B300-CL 矩阵: ${shapeLabel} × ${bindingLabel} → ${expectKind}`, async () => {
      await withRunDir(async (runDir) => {
        const first = await seedFirstRound(runDir);
        const readTranscriptFn = transcripts(new Map([[
          PARENT.runId,
          parentEvents(PARENT.runId, { ...shape, ...binding }),
        ]]));
        const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
        assert.equal(d.kind, expectKind);
        if (expectKind === "resumed") {
          assert.deepEqual(d.routing, {
            mode: "consult_lineage",
            opaqueUuid: first.routing.opaqueUuid,
            turn: "resume",
            priorRunId: PARENT.runId,
          }, "同一谱系槽、同一 opaque uuid、从父轮取回会话");
          assert.equal(d.resumeOff, undefined, "没有新开会话的原因");
          assert.equal((await createConsultLineageStore(runDir).readEntry(d.keyHash)).runId, "run_seat_300", "槽改记本轮");
        } else if (expectKind === "fresh") {
          assert.deepEqual(d.resumeOff, { reason: expectReason });
          assert.equal(d.routing.turn, "first");
          assert.notEqual(d.routing.opaqueUuid, first.routing.opaqueUuid, "新一代 = 全新 provider 会话");
          assert.equal((await createConsultLineageStore(runDir).readEntry(d.keyHash)).branch, 2);
        } else {
          assert.deepEqual([d.kind, d.reason], ["resume_uncertain", expectReason], "绑定损坏零派发");
        }
      });
    });
  }
}

// ===== 第 300 批续修 2：终态后清理还在收尾 → busy（原会话保留） =====

test("B300-CL-7: completed 刚结束、cleanup_done 还没落 → busy（零派发、不改槽）；收尾完成后续原会话", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    const store = createConsultLineageStore(runDir);
    const d1 = await resolveConsultSeatTurn(secondRound(
      runDir,
      transcripts(new Map([[PARENT.runId, parentEvents(PARENT.runId, { cleanupDone: false })]]))),
    );
    assert.equal(d1.kind, "busy", "终态刚写、cleanup_done 还没落 = 清理还在收尾");
    assert.equal(d1.activeRunId, PARENT.runId);
    assert.equal((await store.readEntry(first.keyHash)).runId, PARENT.runId, "busy 不改槽");

    const d2 = await resolveConsultSeatTurn(secondRound(
      runDir,
      transcripts(new Map([[PARENT.runId, parentEvents(PARENT.runId, { stopVerified: false })]]))),
    );
    assert.equal(d2.kind, "resumed", "cleanup_done（收尾完成）落下 → 接回原会话");
    assert.equal(d2.routing.opaqueUuid, first.routing.opaqueUuid);
  });
});

test("B300-CL-8: completed 很久以前结束、没有 cleanup_done（runner 中途死了/旧记录）→ 续接", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    const old = parentEvents(PARENT.runId, {
      cleanupDone: false,
      eventTs: new Date(NOW - 6 * 60 * 1000).toISOString(),
    });
    const d = await resolveConsultSeatTurn(secondRound(runDir, transcripts(new Map([[PARENT.runId, old]]))));
    assert.equal(d.kind, "resumed", "早已安静：清理不可能还在跑，按终态放行");
    assert.equal(d.routing.opaqueUuid, first.routing.opaqueUuid);
  });
});

test("B300-CL-9: aborted 刚结束、没有 cleanup_done → busy；早已安静 → parent_stop_unverified", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const recent = parentEvents(PARENT.runId, {
      terminalTo: "aborted", stopRequested: true, cleanupDone: false,
    });
    const d1 = await resolveConsultSeatTurn(secondRound(runDir, transcripts(new Map([[PARENT.runId, recent]]))));
    assert.equal(d1.kind, "busy", "aborted 刚结束同样先等清理收尾");

    const old = parentEvents(PARENT.runId, {
      terminalTo: "aborted", stopRequested: true, cleanupDone: false, stopVerified: false,
      eventTs: new Date(NOW - 6 * 60 * 1000).toISOString(),
    });
    const d2 = await resolveConsultSeatTurn(secondRound(runDir, transcripts(new Map([[PARENT.runId, old]]))));
    assert.equal(d2.kind, "fresh");
    assert.deepEqual(d2.resumeOff, { reason: "parent_stop_unverified" });
  });
});

// ===== 停止核验：只有 aborted 要求 =====

test("B300-CL-1: completed + 停止未核验 → 仍续接（停止核验不再换会话）", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { stopVerified: false }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resumed");
    assert.equal(d.routing.opaqueUuid, first.routing.opaqueUuid);
    assert.equal(d.resumeOff, undefined);
  });
});

test("B300-CL-2: aborted + 停止未核验 → 新一代 parent_stop_unverified", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { terminalTo: "aborted", stopRequested: true, stopVerified: false }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh");
    assert.deepEqual(d.resumeOff, { reason: "parent_stop_unverified" });
    assert.equal(d.routing.turn, "first");
  });
});

test("B300-CL-3: aborted + 停止已核验 → 续接", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { terminalTo: "aborted", stopRequested: true }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resumed", "aborted 的会话已建立、停止已核验 → 接回");
    assert.equal(d.routing.turn, "resume");
    assert.equal(d.routing.opaqueUuid, first.routing.opaqueUuid);
  });
});

// ===== 完成的父轮维持原判：占位仍交给后端判定（不收紧） =====

test("B300-CL-4: completed + 只有进程占位 → 维持原判续接（后端 canResume 判定）", async () => {
  await withRunDir(async (runDir) => {
    const first = await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { sessionIds: ["proc_4242"] }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resumed", "完成的父轮不因占位收紧（既有判法）");
    assert.equal(d.routing.opaqueUuid, first.routing.opaqueUuid);
    assert.equal(d.parentFacts.providerSessionId, "proc_4242");
  });
});

test("B300-CL-5: 完成的父轮 + 后端判定占位不可续 → session_unaddressable（后端钩子说了算）", async () => {
  await withRunDir(async (runDir) => {
    await seedFirstRound(runDir);
    const readTranscriptFn = transcripts(new Map([[
      PARENT.runId,
      parentEvents(PARENT.runId, { sessionIds: ["proc_4242"] }),
    ]]));
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn, {
      backend: { canResume: (id) => id !== "proc_4242" },
    }));
    assert.equal(d.kind, "fresh");
    assert.deepEqual(d.resumeOff, { reason: "session_unaddressable" });
  });
});

test("B300-CL-6: 未完成父轮 + claude 占位但已绑定 native 会话 → 续接", async () => {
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
    assert.equal(d.routing.opaqueUuid, first.routing.opaqueUuid);
    assert.equal(d.parentFacts.providerSessionId, "claude-native-session-9");
  });
});
