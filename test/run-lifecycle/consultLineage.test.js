// test/run-lifecycle/consultLineage.test.js
//
// 第 163 批（TD-371）：会审席 provider 会话谱系续接的模块级合同。
//   - 键派生：稳定、互相隔离、不透明（不含工作区/agentId 明文）；
//   - 认领矩阵：resumed / first / fresh / busy / parent_superseded / resume_uncertain，
//     以及每个 resumeOff 闭集原因；
//   - 槽记录：clone 路径与 runId、换支、撤回；
//   - 克隆更新：复核归属/干净/按 SHA 精确 fetch/切 WAO 分支/复核 HEAD，失败不删原目录；
//   - 续接轮提示结构：只读合同重述 → 两版 SHA → 本轮简报（不重发旧简报/旧答复）；
//   - 回收：24 小时门槛、在跑席位保护、apply 重核 + 先退槽再删目录。
// 全部 IO 注入或落在测试框架给的临时目录；不派发、不调用付费运行时。

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONSULT_CLONE_UPDATE_REASONS,
  CONSULT_LINEAGE_REUSE_MAX_AGE_MS,
  CONSULT_LINEAGE_ROUTE_KINDS,
  CONSULT_RESUME_OFF_REASONS,
  applyConsultLineageReclaim,
  attachConsultSeatClone,
  buildConsultResumePrompt,
  consultLineageClonePath,
  createConsultLineageStore,
  deriveConsultLineageKeyHash,
  deriveConsultLineageOpaqueUuid,
  ensureConsultLineageClone,
  generateConsultSeatRunId,
  isConsultLineageCloneName,
  isValidConsultClonePath,
  planConsultLineageReclaim,
  readWorkspaceHeadSha,
  releaseConsultSeatClaim,
  resolveConsultSeatTurn,
  switchConsultSeatToFresh,
  updateConsultLineageClone,
} from "../../src/application/consultLineage.js";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const WORKSPACE = "D:/src/repo";
const MATERIAL = {
  rootConsultId: "consult_root_1",
  workspace: WORKSPACE,
  agentId: "seat_a",
  laneFingerprint: "lane:0123456789abcdef",
  roleSha256: "none",
};
const BACKEND_OK = { supportsSessionReuse: true, unavailableReason: null, canResume: () => true };

function withRunDir(fn) {
  const runDir = mkdtempSync(join(tmpdir(), "wao-b163-lineage-"));
  return Promise.resolve(fn(runDir)).finally(() => rmSync(runDir, { recursive: true, force: true }));
}

/** 转录桩：parent 事件表（id → events）；未登记 = 读不出。 */
function transcripts(map) {
  return async (path) => {
    const id = String(path).split(/[\\/]/).pop().replace(/\.jsonl$/, "");
    const events = map.get(id);
    if (!events) throw new Error(`ENOENT: ${id}`);
    return events;
  };
}

function completedRun(runId, { sessionId = `native-${runId}`, stopVerified = true } = {}) {
  return [
    { type: "session.created", runId, backend: "codex", backendSessionId: sessionId },
    { type: "run.state_change", to: "completed", runId },
    ...(stopVerified ? [{ type: "run.stop_verified", outcome: "verified", runId }] : []),
  ];
}

const ROUTE = {
  consultId: "consult_round_1",
  round: 1,
  runId: "run_seat_a_1",
};

function baseTurn(overrides = {}) {
  return {
    runDir: overrides.runDir,
    ...MATERIAL,
    seatAgentId: MATERIAL.agentId,
    ...ROUTE,
    backend: BACKEND_OK,
    readTranscriptFn: transcripts(new Map()),
    ...overrides,
  };
}

// ===== 键派生 =====

test("CL-1: 谱系键稳定、互相隔离、不透明（uuid 不含工作区/agentId 明文）", () => {
  const uuid1 = deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 1 });
  assert.equal(deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 1 }), uuid1, "同材料跨轮稳定");
  assert.match(uuid1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(!uuid1.includes("seat_a") && !uuid1.includes("repo"), "不透明：不含 agentId/工作区明文");
  for (const [label, patch] of [
    ["席位", { agentId: "seat_b" }],
    ["工作区", { workspace: "D:/src/other" }],
    ["车道", { laneFingerprint: "lane:fedcba9876543210" }],
    ["角色", { roleSha256: "a".repeat(64) }],
    ["谱系根", { rootConsultId: "consult_root_2" }],
    ["代数", { branch: 2 }],
  ]) {
    assert.notEqual(deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 1, ...patch }), uuid1,
      `${label}不同必须换 uuid（互不接错会话）`);
  }
  const keyHash = deriveConsultLineageKeyHash(MATERIAL);
  assert.match(keyHash, /^[0-9a-f]{64}$/, "槽位键=sha256");
  assert.equal(deriveConsultLineageKeyHash({ ...MATERIAL }), keyHash, "槽位键跨代数稳定");
  // 工作区规范化：Windows 盘符大小写/分隔符折叠后同键。
  assert.equal(
    deriveConsultLineageKeyHash({ ...MATERIAL, workspace: "d:\\src\\repo" }),
    keyHash,
    "同一物理工作区的不同写法同键",
  );
  assert.throws(() => deriveConsultLineageOpaqueUuid({ ...MATERIAL, agentId: "bad id" }), /canonical id/);
  assert.throws(() => deriveConsultLineageOpaqueUuid({ ...MATERIAL, laneFingerprint: "lane:short" }), /laneFingerprint/);
  assert.throws(() => deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 0 }), /branch/);
});

test("CL-2: 闭集是冻结的（路由结果 / resumeOff 原因 / 克隆更新原因）", () => {
  assert.deepEqual([...CONSULT_LINEAGE_ROUTE_KINDS].sort(),
    ["busy", "first", "fresh", "parent_superseded", "resume_uncertain", "resumed"]);
  assert.ok(CONSULT_RESUME_OFF_REASONS.includes("claude_token_mode_off"), "claude 令牌模式原因是闭集成员");
  assert.ok(CONSULT_RESUME_OFF_REASONS.includes("clone_unusable"), "克隆不可用原因是闭集成员");
  assert.ok(CONSULT_RESUME_OFF_REASONS.includes("fresh_requested"), "显式 fresh 原因是闭集成员");
  assert.deepEqual([...CONSULT_CLONE_UPDATE_REASONS].sort(),
    ["checkout_failed", "dirty", "fetch_failed", "head_mismatch", "missing_clone", "not_owned", "object_missing"]);
  assert.equal(CONSULT_LINEAGE_REUSE_MAX_AGE_MS, 24 * 60 * 60 * 1000, "回收门槛恰 24 小时");
});

// ===== 认领矩阵 =====

test("CL-3: 首轮建槽：first + turn:first + 槽记录（无 clone 记录时 null），不点名父轮", async () => {
  await withRunDir(async (runDir) => {
    const decision = await resolveConsultSeatTurn(baseTurn({ runDir }));
    assert.equal(decision.kind, "first");
    assert.equal(decision.routing.turn, "first");
    assert.equal(decision.routing.mode, "consult_lineage");
    assert.deepEqual(decision.resumeOff, { reason: "no_parent_round" });
    const entry = await createConsultLineageStore(runDir).readEntry(decision.keyHash);
    assert.equal(entry.runId, "run_seat_a_1");
    assert.equal(entry.branch, 1);
    assert.equal(entry.consultId, "consult_round_1");
    assert.equal(entry.round, 1);
    assert.equal(entry.clone, null);
    assert.equal(entry.state, "active");
  });
});

test("CL-4: 续接点名父轮：父轮 completed+停止核验+有绑定且仍是槽最后一轮 → resumed（同一 uuid/代数）", async () => {
  await withRunDir(async (runDir) => {
    const readTranscriptFn = transcripts(new Map([["run_parent_1", completedRun("run_parent_1")]]));
    const first = await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_parent_1", readTranscriptFn }));
    assert.equal(first.kind, "first");
    const decision = await resolveConsultSeatTurn(baseTurn({
      runDir,
      runId: "run_seat_a_2",
      consultId: "consult_round_2",
      round: 2,
      parentRunId: "run_parent_1",
      parentConsultId: "consult_round_1",
      parentRound: 1,
      parentTargetSha: SHA1,
      readTranscriptFn,
    }));
    assert.equal(decision.kind, "resumed");
    assert.equal(decision.routing.turn, "resume");
    assert.equal(decision.routing.priorRunId, "run_parent_1");
    assert.equal(decision.routing.opaqueUuid, first.routing.opaqueUuid, "同一代数同一 uuid（provider 会话续接）");
    assert.deepEqual(decision.parent, { runId: "run_parent_1", consultId: "consult_round_1", round: 1 });
    const entry = await createConsultLineageStore(runDir).readEntry(decision.keyHash);
    assert.equal(entry.runId, "run_seat_a_2", "槽改记本轮 runId");
    assert.equal(entry.branch, 1, "续接不换代数");
  });
});

test("CL-5: 父轮还在跑 → busy；父轮已被续过 → parent_superseded；两者都不改槽、不起进程", async () => {
  await withRunDir(async (runDir) => {
    const keyHash = deriveConsultLineageKeyHash(MATERIAL);
    const store = createConsultLineageStore(runDir);
    await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_parent_busy" }));
    const busy = await resolveConsultSeatTurn(baseTurn({
      runDir,
      runId: "run_seat_a_2",
      consultId: "consult_round_2",
      round: 2,
      parentRunId: "run_parent_busy",
      parentConsultId: "consult_round_1",
      parentRound: 1,
      parentTargetSha: SHA1,
      readTranscriptFn: transcripts(new Map([["run_parent_busy", [
        { type: "session.created", runId: "run_parent_busy", backend: "codex", backendSessionId: "native-1" },
        { type: "run.state_change", to: "running", runId: "run_parent_busy" },
      ]]])),
    }));
    assert.equal(busy.kind, "busy");
    assert.equal(busy.activeRunId, "run_parent_busy");
    assert.equal((await store.readEntry(keyHash)).runId, "run_parent_busy", "busy 不覆盖槽");

    // 槽的最后一轮已经是下一轮：再引用更早的父轮 → parent_superseded。
    await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_child_2", consultId: "consult_round_2", round: 2,
      parentRunId: "run_parent_busy", parentConsultId: "consult_round_1", parentRound: 1,
      parentTargetSha: SHA1,
      readTranscriptFn: transcripts(new Map([
        ["run_parent_busy", completedRun("run_parent_busy")],
      ])),
    }));
    const superseded = await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_grandchild_3", consultId: "consult_round_3", round: 3,
      parentRunId: "run_parent_busy", parentConsultId: "consult_round_1", parentRound: 1,
      parentTargetSha: SHA1,
      readTranscriptFn: transcripts(new Map([
        ["run_parent_busy", completedRun("run_parent_busy")],
        ["run_child_2", completedRun("run_child_2")],
      ])),
    }));
    assert.equal(superseded.kind, "parent_superseded");
    assert.equal(superseded.activeRunId, "run_child_2");
  });
});

test("CL-6: 归属证据冲突/父转录读不出 → resume_uncertain（不自动重发）", async () => {
  await withRunDir(async (runDir) => {
    const uncertainMissingParent = await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_seat_a_2", consultId: "consult_round_2", round: 2,
      parentRunId: "run_missing", parentConsultId: "consult_round_1", parentRound: 1, parentTargetSha: SHA1,
      readTranscriptFn: transcripts(new Map()),
    }));
    assert.equal(uncertainMissingParent.kind, "resume_uncertain");
    assert.equal(uncertainMissingParent.reason, "parent_transcript_unreadable");

    // 槽存在，但槽主的转录此刻读不出。
    const first = await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_slot_owner" }));
    const uncertainOwner = await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_seat_a_3", consultId: "consult_round_3", round: 3,
      parentRunId: "run_other_parent", parentConsultId: "consult_some", parentRound: 2, parentTargetSha: SHA1,
      readTranscriptFn: transcripts(new Map([["run_other_parent", completedRun("run_other_parent")]])),
    }));
    assert.equal(uncertainOwner.kind, "resume_uncertain");
    assert.equal(uncertainOwner.reason, "slot_owner_transcript_unreadable");
    assert.equal(first.keyHash, deriveConsultLineageKeyHash(MATERIAL));
  });
});

test("CL-7: 父轮不可用（失败/未核验停止/无绑定/缺 SHA）→ 新支 + 具名 resumeOff（branch+1）", async () => {
  const cases = [
    {
      label: "父轮失败",
      parentEvents: [
        { type: "session.created", runId: "run_parent_x", backend: "codex", backendSessionId: "native-x" },
        { type: "run.state_change", to: "failed", runId: "run_parent_x" },
        { type: "run.stop_verified", outcome: "verified", runId: "run_parent_x" },
      ],
      withTargetSha: true,
      resumeOffReason: "parent_not_completed",
    },
    {
      label: "停止未核验",
      parentEvents: completedRun("run_parent_x", { stopVerified: false }),
      withTargetSha: true,
      resumeOffReason: "parent_stop_unverified",
    },
    {
      label: "无 provider 绑定",
      parentEvents: [
        { type: "run.state_change", to: "completed", runId: "run_parent_x" },
        { type: "run.stop_verified", outcome: "verified", runId: "run_parent_x" },
      ],
      withTargetSha: true,
      resumeOffReason: "parent_has_no_provider_session",
    },
    {
      label: "父记录缺 SHA",
      parentEvents: completedRun("run_parent_x"),
      withTargetSha: false,
      resumeOffReason: "parent_missing_target_sha",
    },
  ];
  for (const c of cases) {
    await withRunDir(async (runDir) => {
      const keyHash = deriveConsultLineageKeyHash(MATERIAL);
      await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_parent_x" }));
      const store = createConsultLineageStore(runDir);
      const decision = await resolveConsultSeatTurn(baseTurn({
        runDir,
        runId: "run_seat_next",
        consultId: "consult_round_2",
        round: 2,
        parentRunId: "run_parent_x",
        parentConsultId: "consult_round_1",
        parentRound: 1,
        ...(c.withTargetSha ? { parentTargetSha: SHA1 } : {}),
        readTranscriptFn: transcripts(new Map([["run_parent_x", c.parentEvents]])),
      }));
      assert.equal(decision.kind, "fresh", `${c.label}：开新会话`);
      assert.equal(decision.routing.turn, "first", `${c.label}：新会话首轮`);
      assert.deepEqual(decision.resumeOff, { reason: c.resumeOffReason }, `${c.label}：具名原因`);
      assert.equal(decision.branch, 2, `${c.label}：新支代数 +1`);
      const entry = await store.readEntry(keyHash);
      assert.equal(entry.runId, "run_seat_next", "槽改记新支本轮 runId");
      assert.equal(entry.branch, 2);
    });
  }
});

test("CL-8: 后端/令牌/会话地址不可用 → 新会话并记闭集原因", async () => {
  const cases = [
    [{ supportsSessionReuse: false, unavailableReason: null }, "backend_unsupported"],
    [{ supportsSessionReuse: true, unavailableReason: "token_required" }, "claude_token_mode_off"],
    [{ supportsSessionReuse: true, unavailableReason: "capability_probe_failed" }, "backend_unsupported"],
    [{ supportsSessionReuse: true, unavailableReason: null, canResume: () => false }, "session_unaddressable"],
  ];
  for (const [backend, reason] of cases) {
    await withRunDir(async (runDir) => {
      await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_parent_y" }));
      const decision = await resolveConsultSeatTurn(baseTurn({
        runDir, runId: "run_next", consultId: "consult_round_2", round: 2,
        parentRunId: "run_parent_y", parentConsultId: "consult_round_1", parentRound: 1,
        parentTargetSha: SHA1, backend,
        readTranscriptFn: transcripts(new Map([["run_parent_y", completedRun("run_parent_y")]])),
      }));
      assert.equal(decision.kind, "fresh", `${reason}：开新会话`);
      assert.deepEqual(decision.resumeOff, { reason }, `原因闭集：${reason}`);
    });
  }
});

test("CL-9: 显式 fresh 开新支；之后 follows 这场 fresh 会审接这条支；槽损坏 → slot_unusable", async () => {
  await withRunDir(async (runDir) => {
    const keyHash = deriveConsultLineageKeyHash(MATERIAL);
    const store = createConsultLineageStore(runDir);
    const first = await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_branch_1" }));
    const fresh = await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_branch_2", consultId: "consult_round_2", round: 2, fresh: true,
    }));
    assert.equal(fresh.kind, "fresh");
    assert.equal(fresh.branch, 2);
    assert.deepEqual(fresh.resumeOff, { reason: "fresh_requested" });
    assert.notEqual(fresh.routing.opaqueUuid, first.routing.opaqueUuid, "新支=全新 provider 会话");

    // follows 这场 fresh 会审（父轮 = fresh 那一轮的 run），接 branch 2。
    const resumed = await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_branch_3", consultId: "consult_round_3", round: 3,
      parentRunId: "run_branch_2", parentConsultId: "consult_round_2", parentRound: 2, parentTargetSha: SHA2,
      readTranscriptFn: transcripts(new Map([["run_branch_2", completedRun("run_branch_2")]])),
    }));
    assert.equal(resumed.kind, "resumed");
    assert.equal(resumed.routing.opaqueUuid, fresh.routing.opaqueUuid, "接的是 fresh 开的那条支");

    // 槽文件损坏：不静默续接——新支并记 slot_unusable。
    writeFileSync(join(runDir, ".consult-lineage", `${keyHash}.json`), "{not json", "utf8");
    const damaged = await resolveConsultSeatTurn(baseTurn({
      runDir, runId: "run_branch_4", consultId: "consult_round_4", round: 4,
      parentRunId: "run_branch_3", parentConsultId: "consult_round_3", parentRound: 3, parentTargetSha: SHA2,
      readTranscriptFn: transcripts(new Map([["run_branch_3", completedRun("run_branch_3")]])),
    }));
    assert.equal(damaged.kind, "fresh");
    assert.deepEqual(damaged.resumeOff, { reason: "slot_unusable" });
    assert.equal((await store.readEntry(keyHash)).runId, "run_branch_4", "损坏槽被新条目覆盖");
  });
});

// ===== 槽记录与撤回 =====

test("CL-10: 克隆记进槽（路径+runId）；换支清空克隆并+1；撤回认领恢复父轮条目", async () => {
  await withRunDir(async (runDir) => {
    const first = await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_clone_1" }));
    const clone = consultLineageClonePath({ workspace: WORKSPACE, keyHash: first.keyHash, branch: 1 });
    assert.equal(await attachConsultSeatClone({
      runDir,
      claim: first.claim,
      clone: { path: clone.path, branch: clone.branch, runId: "run_clone_1" },
    }), true);
    const entry = await createConsultLineageStore(runDir).readEntry(first.keyHash);
    assert.equal(entry.clone.path, clone.path);
    assert.equal(entry.clone.branch, clone.branch);
    assert.equal(entry.clone.runId, "run_clone_1", "槽记录写明克隆路径与建它的 runId");

    const switched = await switchConsultSeatToFresh({
      runDir,
      claim: { keyHash: first.keyHash, runId: "run_clone_1" },
      base: MATERIAL,
      reason: "clone_unusable",
    });
    assert.equal(switched.branch, 2);
    assert.equal(switched.routing.turn, "first");
    const branch2 = await createConsultLineageStore(runDir).readEntry(first.keyHash);
    assert.equal(branch2.clone, null, "换支后旧克隆不再记在本轮槽上");

    // 撤回：恢复到认领前的条目（这里认领前没有条目 → 删除）。
    const claim2 = { keyHash: first.keyHash, runId: branch2.runId };
    assert.equal(await releaseConsultSeatClaim({ runDir, claim: claim2 }), true);
    assert.equal(await createConsultLineageStore(runDir).readEntry(first.keyHash), null);
    // 别人的认领不碰。
    const owner = await resolveConsultSeatTurn(baseTurn({ runDir, runId: "run_owner" }));
    assert.equal(await releaseConsultSeatClaim({
      runDir, claim: { keyHash: owner.keyHash, runId: "run_someone_else" },
    }), false);
    assert.equal((await createConsultLineageStore(runDir).readEntry(owner.keyHash)).runId, "run_owner");
  });
});

// ===== 克隆建立与更新 =====

test("CL-11: 首轮克隆建在谱系稳定路径（consult-<key16>-bN / wao 分支）；已存在的克隆幂等复用", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-b163-clone-"));
  try {
    const keyHash = deriveConsultLineageKeyHash(MATERIAL);
    const tree = consultLineageClonePath({ workspace: root, keyHash, branch: 1 });
    assert.match(tree.name, /^consult-[0-9a-f]{16}-b1$/);
    assert.equal(tree.branch, `wao/${tree.name}`);
    assert.equal(isConsultLineageCloneName(tree.name), true);
    assert.equal(isValidConsultClonePath(tree.path, root), true);
    assert.equal(isValidConsultClonePath(join(root, "elsewhere", tree.name), root), false, "不在 .wao-worktrees 下不算");
    assert.equal(isConsultLineageCloneName("run_20260101000000abc"), false, "普通 runId 目录不是谱系克隆");

    const calls = [];
    const created = await ensureConsultLineageClone({
      workspace: root, keyHash, branch: 1, targetSha: SHA1,
      createFn: async (source, name, opts) => {
        calls.push([source, name, opts.commitish]);
        mkdirSync(join(source, ".wao-worktrees", name, ".git"), { recursive: true });
        return { path: join(source, ".wao-worktrees", name), branch: `wao/${name}`, baseCommit: opts.commitish, form: "private_clone" };
      },
    });
    assert.equal(created.ok, true);
    assert.deepEqual(calls, [[root, tree.name, SHA1]], "首轮：git clone --shared 目标 = 谱系稳定路径，冻结到本轮 SHA");
    // 第二次：目录已在且 HEAD 已对准 → 不再 clone。
    const reused = await ensureConsultLineageClone({
      workspace: root, keyHash, branch: 1, targetSha: SHA1,
      createFn: async () => { throw new Error("must not clone again"); },
      execFn: (cmd, args) => {
        assert.deepEqual(args, ["rev-parse", "HEAD"]);
        return `${SHA1}\n`;
      },
    });
    assert.equal(reused.ok, true);
    assert.equal(reused.reused, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CL-12: 续接前克隆更新：status → 按 SHA 精确 fetch → checkout -B 分支 → 复核 HEAD", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-b163-update-"));
  try {
    const keyHash = deriveConsultLineageKeyHash(MATERIAL);
    const tree = consultLineageClonePath({ workspace: root, keyHash, branch: 1 });
    mkdirSync(join(tree.path, ".git"), { recursive: true });
    const slotClone = { path: tree.path, branch: tree.branch, runId: "run_parent_1" };
    const calls = [];
    const execFn = (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts.cwd });
      if (args[1] === "status") return "";
      if (args[0] === "fetch") return "";
      if (args[0] === "checkout") return "";
      if (args[0] === "rev-parse") return `${SHA2}\n`;
      return "";
    };
    const result = await updateConsultLineageClone({
      workspace: root,
      clonePath: tree.path,
      cloneBranch: tree.branch,
      targetSha: SHA2,
      slotClone,
      parent: { present: true, terminal: true, completed: true, stopVerified: true },
      execFn,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(calls.map((c) => c.args[0]), ["--no-optional-locks", "fetch", "checkout", "rev-parse"], "固定顺序（status 带 --no-optional-locks）");
    assert.equal(calls[0].args[1], "status", "status 是 --no-optional-locks 后的第一个词");
    assert.deepEqual(calls[1].args, ["fetch", "--no-tags", "--quiet", "--", root, SHA2],
      "从已核验源路径按 SHA 精确 fetch（不用 origin/main）");
    assert.deepEqual(calls[2].args, ["checkout", "-q", "-B", tree.branch, SHA2],
      "切到 WAO 管理分支并对准 SHA（不留在 detached HEAD）");
    assert.equal(calls[1].cwd, tree.path, "fetch 在克隆里执行");
    assert.equal(calls[2].cwd, tree.path);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CL-13: 克隆更新失败逐项具名且保留原目录（dirty/object_missing/fetch_failed/checkout/head/归属/缺失）", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-b163-update-fail-"));
  try {
    const keyHash = deriveConsultLineageKeyHash(MATERIAL);
    const tree = consultLineageClonePath({ workspace: root, keyHash, branch: 1 });
    mkdirSync(join(tree.path, ".git"), { recursive: true });
    const slotClone = { path: tree.path, branch: tree.branch, runId: "run_parent_1" };
    const parent = { present: true, terminal: true, completed: true, stopVerified: true };
    const execWith = (script) => (cmd, args) => {
      const r = script(args);
      if (r instanceof Error) throw r;
      return r;
    };
    const run = (execFn, overrides = {}) => updateConsultLineageClone({
      workspace: root, clonePath: tree.path, cloneBranch: tree.branch, targetSha: SHA2,
      slotClone, parent, execFn, ...overrides,
    });
    const fail = (args) => { throw new Error(`git ${args[0]} failed`); };

    assert.deepEqual(await run(execWith(() => ""), { slotClone: null }), { ok: false, reason: "not_owned" });
    assert.deepEqual(await run(execWith(() => ""), {
      slotClone: { path: join(root, "other"), branch: tree.branch, runId: "run_x" },
    }), { ok: false, reason: "not_owned" }, "克隆不属于这个槽");
    assert.deepEqual(await run(execWith(() => ""), {
      parent: { present: true, terminal: true, completed: true, stopVerified: false },
    }), { ok: false, reason: "not_owned" }, "停止未核验不接");
    assert.deepEqual(await run(execWith(fail), { clonePath: join(root, "missing-clone") }),
      { ok: false, reason: "not_owned" }, "路径/槽不一致优先于目录缺失");
    assert.deepEqual(await run(execWith((args) => {
      if (args[1] === "status") return " M src/a.js\n";
      return "";
    })), { ok: false, reason: "dirty" }, "脏克隆不更新");
    assert.deepEqual(await run(execWith((args) => {
      if (args[1] === "status") return "";
      if (args[0] === "fetch") throw new Error("not our ref");
      if (args[0] === "cat-file") throw new Error("missing"); // 源仓对象被清掉
      return "";
    })), { ok: false, reason: "object_missing" }, "共享对象缺失 → object_missing（保留目录）");
    assert.deepEqual(await run(execWith((args) => {
      if (args[1] === "status") return "";
      if (args[0] === "fetch") throw new Error("fetch failed");
      if (args[0] === "cat-file") return ""; // 源仓有对象
      return "";
    })), { ok: false, reason: "fetch_failed" }, "按 SHA fetch 不通、源仓有对象 → fetch_failed");
    assert.deepEqual(await run(execWith((args) => {
      if (args[1] === "status") return "";
      if (args[0] === "fetch") return "";
      if (args[0] === "checkout") throw new Error("checkout failed");
      return "";
    })), { ok: false, reason: "checkout_failed" });
    assert.deepEqual(await run(execWith((args) => {
      if (args[1] === "status") return "";
      if (args[0] === "fetch") return "";
      if (args[0] === "checkout") return "";
      if (args[0] === "rev-parse") return `${SHA1}\n`;
      return "";
    })), { ok: false, reason: "head_mismatch" }, "切完复核实际 HEAD");
    assert.equal(existsSync(join(tree.path, ".git")), true, "所有失败都不删原目录");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ===== 续接轮提示结构 =====

test("CL-14: 续接轮提示：只读合同重述 → 两版 SHA → 本轮简报；不重发旧简报/旧答复", () => {
  const body = "本轮新简报\n\nQ1: 结论";
  const prompt = buildConsultResumePrompt({
    previousSha: SHA1,
    currentSha: SHA2,
    body,
    readOnlyContractFn: () => "READ-ONLY CONTRACT RESTATEMENT",
  });
  const contractAt = prompt.indexOf("READ-ONLY CONTRACT RESTATEMENT");
  const prevAt = prompt.indexOf(SHA1);
  const curAt = prompt.indexOf(SHA2);
  const bodyAt = prompt.indexOf(body);
  assert.equal(contractAt, 0, "第一条 = 只读合同重述（必须在场，续接轮不能靠角色合同重述结束只读）");
  assert.ok(prevAt > contractAt && curAt > prevAt, "两版 SHA 在合同之后");
  assert.ok(bodyAt > curAt, "本轮简报在 SHA 之后");
  assert.match(prompt, /上一轮审查的提交/);
  assert.match(prompt, /本轮审查的提交/);
  assert.match(prompt, /重新读取这两个提交之间改过、删过或支撑你上一轮结论的文件/);
  assert.match(prompt, new RegExp(`以 ${SHA2} 为准`), "引用以本轮 SHA 为准");
  assert.equal(prompt.split(body).length, 2, "本轮简报恰好出现一次");
  assert.throws(() => buildConsultResumePrompt({ previousSha: "short", currentSha: SHA2, body }), /two canonical commit SHAs/);
  assert.throws(() => buildConsultResumePrompt({ previousSha: SHA1, currentSha: SHA2, body: "" }), /body is required/);
});

// ===== 回收 =====

function writeSlot(runDir, keyHash, entry) {
  const dir = join(runDir, ".consult-lineage");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${keyHash}.json`), JSON.stringify(entry), "utf8");
}

function slotEntryWithClone({ branch = 1, runId, clonePath, updatedAt, state = "active" }) {
  return {
    rootConsultId: MATERIAL.rootConsultId,
    branch,
    runId,
    consultId: "consult_round_1",
    round: 1,
    updatedAt,
    state,
    clone: { path: clonePath, branch: `wao/${clonePath.split(/[\\/]/).pop()}`, runId },
  };
}

test("CL-15: 回收计划：24 小时门槛 + 在跑席位保护 + 非本仓/非谱系形状不处置", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-b163-plan-"));
  try {
    const runDir = join(root, "runs");
    const keyHashA = "a".repeat(64);
    const keyHashB = "b".repeat(64);
    const keyHashC = "c".repeat(64);
    const cloneA = join(root, ".wao-worktrees", `consult-${"a".repeat(16)}-b1`);
    const cloneB = join(root, ".wao-worktrees", `consult-${"b".repeat(16)}-b1`);
    const now = 10 * CONSULT_LINEAGE_REUSE_MAX_AGE_MS;
    writeSlot(runDir, keyHashA, slotEntryWithClone({ runId: "run_old_done", clonePath: cloneA, updatedAt: now - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1 }));
    writeSlot(runDir, keyHashB, slotEntryWithClone({ runId: "run_old_running", clonePath: cloneB, updatedAt: now - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1 }));
    writeSlot(runDir, keyHashC, slotEntryWithClone({ runId: "run_recent", clonePath: cloneA, updatedAt: now - 1000 }));
    mkdirSync(cloneA, { recursive: true });
    mkdirSync(cloneB, { recursive: true });

    const readTranscriptFn = transcripts(new Map([
      ["run_old_done", completedRun("run_old_done")],
      ["run_recent", completedRun("run_recent")],
      ["run_old_running", [
        { type: "session.created", runId: "run_old_running", backend: "codex", backendSessionId: "n" },
        { type: "run.state_change", to: "running", runId: "run_old_running" },
      ]],
    ]));
    const plan = await planConsultLineageReclaim({ runDir, workspace: root, now: () => now, readTranscriptFn });
    const byKey = new Map(plan.items.map((i) => [i.keyHash, i]));
    assert.equal(byKey.get(keyHashA).action, "reclaim", "超过 24h 且席位已终态 → 回收项");
    assert.equal(byKey.get(keyHashA).reason, "idle");
    assert.equal(byKey.get(keyHashB).action, "keep", "超过 24h 但席位仍在跑 → 保留");
    assert.equal(byKey.get(keyHashB).reason, "seat_running");
    assert.equal(byKey.get(keyHashC).action, "keep");
    assert.equal(byKey.get(keyHashC).reason, "recently_used", "24h 内不回收");
    assert.equal(plan.keep, 2);
    assert.equal(plan.reclaim, 1);
    // 转录读不出 = 不确定 → 保留（保守）。
    const unknown = await planConsultLineageReclaim({
      runDir, workspace: root, now: () => now, readTranscriptFn: transcripts(new Map()),
    });
    assert.equal(unknown.items.every((i) => i.action === "keep"), true, "读不出席位状态不回收");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CL-16: apply：先在同一把槽锁下重核 → 槽标记 retired → 再删目录；删除失败可重试", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-b163-apply-"));
  try {
    const runDir = join(root, "runs");
    const keyHash = "d".repeat(64);
    const clonePath = join(root, ".wao-worktrees", `consult-${"d".repeat(16)}-b1`);
    mkdirSync(join(clonePath, ".git"), { recursive: true });
    const now = 10 * CONSULT_LINEAGE_REUSE_MAX_AGE_MS;
    writeSlot(runDir, keyHash, slotEntryWithClone({ runId: "run_idle", clonePath, updatedAt: now - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1 }));
    const readTranscriptFn = transcripts(new Map([["run_idle", completedRun("run_idle")]]));
    const item = { action: "reclaim", keyHash, clonePath, cloneName: "consult-x", runId: "run_idle" };

    // 删除时读槽：必须已经是 retired（先退槽再删目录）。
    let stateAtRemoval = null;
    const removeOk = (p) => {
      stateAtRemoval = JSON.parse(readFileSync(join(runDir, ".consult-lineage", `${keyHash}.json`), "utf8")).state;
      rmSync(p, { recursive: true, force: true });
    };
    const deleted = await applyConsultLineageReclaim({ runDir, item, now: () => now, readTranscriptFn, removeFn: removeOk });
    assert.deepEqual(deleted, { outcome: "deleted" });
    assert.equal(stateAtRemoval, "retired", "先标退役，再删目录");
    assert.equal(existsSync(clonePath), false);

    // 删除失败：槽保持 retired（下次计划/执行可重试）。
    mkdirSync(join(clonePath, ".git"), { recursive: true });
    const retryItem = { ...item };
    const failed = await applyConsultLineageReclaim({
      runDir, item: retryItem, now: () => now, readTranscriptFn,
      removeFn: () => { throw new Error("locked"); },
    });
    assert.deepEqual(failed, { outcome: "delete_failed" });
    assert.equal(JSON.parse(readFileSync(join(runDir, ".consult-lineage", `${keyHash}.json`), "utf8")).state, "retired");
    const retried = await applyConsultLineageReclaim({
      runDir, item: retryItem, now: () => now, readTranscriptFn, removeFn: removeOk,
    });
    assert.deepEqual(retried, { outcome: "deleted" }, "retired 槽无需再等 24h，可重试删除");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CL-17: apply 重新核对：24h 内 / 席位在跑 / 归属变了 → skipped，不删目录", async () => {
  const root = mkdtempSync(join(tmpdir(), "wao-b163-apply-skip-"));
  try {
    const runDir = join(root, "runs");
    const keyHash = "e".repeat(64);
    const clonePath = join(root, ".wao-worktrees", `consult-${"e".repeat(16)}-b1`);
    mkdirSync(join(clonePath, ".git"), { recursive: true });
    const now = 10 * CONSULT_LINEAGE_REUSE_MAX_AGE_MS;
    writeSlot(runDir, keyHash, slotEntryWithClone({ runId: "run_recent", clonePath, updatedAt: now - 1000 }));
    const readTranscriptFn = transcripts(new Map([["run_recent", completedRun("run_recent")]]));
    const item = { action: "reclaim", keyHash, clonePath, runId: "run_recent" };
    assert.deepEqual(await applyConsultLineageReclaim({ runDir, item, now: () => now, readTranscriptFn }),
      { outcome: "skipped", reason: "recently_used" }, "计划与执行之间未满 24h → 不删");
    assert.equal(existsSync(join(clonePath, ".git")), true);

    writeSlot(runDir, keyHash, slotEntryWithClone({ runId: "run_running", clonePath, updatedAt: now - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1 }));
    const running = transcripts(new Map([["run_running", [
      { type: "session.created", runId: "run_running", backend: "codex", backendSessionId: "n" },
      { type: "run.state_change", to: "running", runId: "run_running" },
    ]]]));
    assert.deepEqual(await applyConsultLineageReclaim({ runDir, item: { ...item, runId: "run_running" }, now: () => now, readTranscriptFn: running }),
      { outcome: "skipped", reason: "seat_running" }, "席位在跑 → 不删");

    writeSlot(runDir, keyHash, slotEntryWithClone({ runId: "run_other", clonePath: join(root, "elsewhere"), updatedAt: now - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1 }));
    assert.deepEqual(await applyConsultLineageReclaim({ runDir, item, now: () => now, readTranscriptFn }),
      { outcome: "skipped", reason: "ownership_changed" }, "槽里的克隆路径变了 → 不按旧计划删");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ===== 杂项合同 =====

test("CL-18: runId 形状与冻结 HEAD 读取（失败按 null，不猜）", () => {
  const id = generateConsultSeatRunId(Date.UTC(2026, 0, 1, 2, 3, 4), () => "abcdef");
  assert.match(id, /^run_20260101020304000abcdef$/);
  assert.match(generateConsultSeatRunId(Date.now()), /^run_\d{17}[0-9a-z]{6}$/);
  const ok = readWorkspaceHeadSha("D:/repo", () => `${SHA1}\n`);
  assert.equal(ok, SHA1);
  assert.equal(readWorkspaceHeadSha("D:/repo", () => "not-a-sha\n"), null);
  assert.equal(readWorkspaceHeadSha("D:/repo", () => { throw new Error("nope"); }), null);
});
