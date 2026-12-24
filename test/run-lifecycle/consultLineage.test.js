// test/run-lifecycle/consultLineage.test.js
//
// 第 163 批（TD-371）：会审席 provider 会话谱系续接的模块级合同。
//   - 键派生、闭集；认领矩阵（含真并发、认领漏口、损坏/冲突分开）；槽记录（换代保留旧代）；
//   - 克隆：路径只由推导得出、归属证明（链接/联接点/origin）、不写源仓 Git 元数据、
//     精确 fetch + 切分支 + 复核 HEAD（真实 Git 仓）；
//   - 会话关系投影（后端确认才有 resumedFrom）；
//   - 回收：3 天从最后一次使用结束算、停止核验、锁内核对+标退役+删除、联接点拒删；
//     孤儿克隆与认领同一把锁、槽没列全不判孤儿、HEAD 被动过走备份、单一 origin；
//   - 槽锁（Windows 命名管道独占锁）：跨进程互斥、持有者被杀立即可取、同流重入立即报错。
// IO 全部落在测试框架给的临时目录；不派发、不调用付费运行时。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { readFile, rename as renameAsync, unlink as unlinkAsync } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONSULT_CLONE_UPDATE_REASONS,
  CONSULT_LINEAGE_REUSE_MAX_AGE_MS,
  CONSULT_LINEAGE_ROUTE_KINDS,
  CONSULT_NEW_SESSION_REASONS,
  CONSULT_NO_SESSION_REASONS,
  CONSULT_RESUME_OFF_REASONS,
  alignConsultClone,
  applyConsultLineageReclaim,
  attachConsultSeatClone,
  buildConsultResumePrompt,
  consultCloneOccupancy,
  consultLineageClonePath,
  consultLineageSourceRoot,
  consultSlotLockName,
  createConsultLineageStore,
  ensureConsultCloneRoot,
  deriveConsultLineageKeyHash,
  deriveConsultLineageOpaqueUuid,
  ensureConsultLineageClone,
  generateConsultSeatRunId,
  isConsultLineageCloneName,
  planConsultLineageReclaim,
  proveConsultClone,
  readConsultRunFacts,
  releaseConsultSeatClaim,
  resolveConsultSeatTurn,
  switchConsultSeatToFresh,
  withConsultSlotLock,
} from "../../src/application/consultLineage.js";
import { prepareConsultSeat, projectSeatResume, resolveSeatResumeFacts, seatLineageKeyMaterial, seatSessionRelation } from "../../src/application/consultSeatRoute.js";
import { probeExclusiveLock } from "../../src/application/exclusiveLock.js";
import { inspectLineageClone } from "../../src/application/worktreeReclaim.js";
import { pathPresent } from "../../src/isolation.js";

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const NOW = 100 * CONSULT_LINEAGE_REUSE_MAX_AGE_MS;
const MATERIAL = {
  rootConsultId: "consult_root_1",
  workspace: "D:/src/repo",
  agentId: "seat_a",
  laneFingerprint: "lane:0123456789abcdef",
  roleSha256: "none",
};
const BACKEND_OK = { canResume: () => true };

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), `wao-b163-${prefix}-`));
}
const rm = (dir) => rmSync(dir, { recursive: true, force: true });

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** 真实 Git 仓：一个提交；返回 {root, sha}。root 取 realpath（与证明过的根同形）。 */
function makeRepo(prefix = "repo") {
  const root = tmp(prefix);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "user.email", "t@t.t");
  git(root, "config", "user.name", "T");
  writeFileSync(join(root, "a.txt"), "one\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "one");
  return { root, sha: git(root, "rev-parse", "HEAD") };
}

function commitAnother(root, text = "two\n") {
  writeFileSync(join(root, "a.txt"), text);
  git(root, "commit", "-q", "-am", "next");
  return git(root, "rev-parse", "HEAD");
}

/** 源仓 .git 的内容哈希（文件名 + 内容；不含 mtime）：证明会审没动过源仓 Git 元数据。 */
function hashGitDir(root) {
  const h = createHash("sha256");
  const walk = (dir, rel) => {
    for (const name of readdirSync(dir).sort()) {
      const p = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      let st;
      try { st = readdirSync(p, { withFileTypes: true }); } catch { st = null; }
      if (st) walk(p, r);
      else { h.update(r); h.update(readFileSync(p)); }
    }
  };
  walk(join(root, ".git"), "");
  return h.digest("hex");
}

/** 转录桩：id → 事件表；未登记 = 不存在（空）；值为 "unreadable" = 读失败。 */
function transcripts(map) {
  return async (path) => {
    const id = String(path).split(/[\\/]/).pop().replace(/\.jsonl$/, "");
    const events = map.get(id);
    if (events === "unreadable") throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    return events ?? [];
  };
}

function runEvents(runId, {
  state = "completed", sessionId = `native-${runId}`, stopVerified = true, cleanupDone = true, ts = new Date(NOW - 1000).toISOString(),
} = {}) {
  return [
    ...(sessionId === null ? [] : [{ type: "session.created", runId, backend: "codex", backendSessionId: sessionId, ts }]),
    { type: "run.state_change", to: state, runId, ts },
    // 第 300 批续修 2：收尾完成看终态后的 run.cleanup_done / cleanup_error（不是停止事实）。
    ...(cleanupDone ? [{ type: "run.cleanup_done", runId, ts }] : []),
    stopVerified
      ? { type: "run.stop_verified", runId, outcome: "verified", ts }
      : { type: "run.stop_unverified", runId, outcome: "alive", ts },
  ];
}

const PARENT = { runId: "run_parent_1", consultId: "consult_round_1", round: 1 };

function turn(runDir, overrides = {}) {
  return {
    runDir,
    ...MATERIAL,
    seatAgentId: MATERIAL.agentId,
    consultId: "consult_round_1",
    round: 1,
    runId: "run_seat_1",
    backend: BACKEND_OK,
    now: NOW,
    readTranscriptFn: transcripts(new Map()),
    ...overrides,
  };
}

async function withRunDir(fn) {
  const runDir = tmp("runs");
  try { return await fn(runDir); } finally { rm(runDir); }
}

/** 先建第一轮槽（runId=PARENT.runId），再返回第二轮的参数构造器。 */
async function seedFirstRound(runDir, readTranscriptFn) {
  return resolveConsultSeatTurn(turn(runDir, { runId: PARENT.runId, readTranscriptFn }));
}
const secondRound = (runDir, readTranscriptFn, extra = {}) => turn(runDir, {
  consultId: "consult_round_2", round: 2, runId: "run_seat_2", parent: PARENT, parentTargetSha: SHA1,
  readTranscriptFn, ...extra,
});

// ===== 键派生与闭集 =====

test("CL-1: 谱系键稳定、互相隔离、不透明（uuid 不含工作区/agentId 明文）", () => {
  const uuid1 = deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 1 });
  assert.equal(deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 1 }), uuid1);
  assert.match(uuid1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.ok(!uuid1.includes("seat_a") && !uuid1.includes("repo"));
  for (const [label, patch] of [
    ["席位", { agentId: "seat_b" }], ["工作区", { workspace: "D:/src/other" }],
    ["车道", { laneFingerprint: "lane:fedcba9876543210" }], ["角色", { roleSha256: "a".repeat(64) }],
    ["谱系根", { rootConsultId: "consult_root_2" }], ["代数", { branch: 2 }],
  ]) {
    assert.notEqual(deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 1, ...patch }), uuid1, `${label}不同必须换 uuid`);
  }
  const keyHash = deriveConsultLineageKeyHash(MATERIAL);
  assert.match(keyHash, /^[0-9a-f]{64}$/);
  assert.equal(deriveConsultLineageKeyHash({ ...MATERIAL, workspace: "d:\\src\\repo" }), keyHash, "同一物理工作区的写法折叠");
  assert.throws(() => deriveConsultLineageOpaqueUuid({ ...MATERIAL, agentId: "bad id" }), /canonical id/);
  assert.throws(() => deriveConsultLineageOpaqueUuid({ ...MATERIAL, branch: 0 }), /branch/);
});

test("CL-2: 闭集冻结且互不重叠；resumeOff 完整闭集 = 新开会话原因 ∪ 无会话关系原因", () => {
  assert.deepEqual([...CONSULT_LINEAGE_ROUTE_KINDS].sort(),
    ["busy", "first", "fresh", "parent_superseded", "resume_uncertain", "resumed"]);
  assert.deepEqual([...CONSULT_CLONE_UPDATE_REASONS].sort(),
    ["checkout_failed", "dirty", "fetch_failed", "head_mismatch", "missing_clone", "not_owned", "object_missing"]);
  assert.equal(CONSULT_LINEAGE_REUSE_MAX_AGE_MS, 3 * 24 * 60 * 60 * 1000);
  assert.equal(new Set(CONSULT_RESUME_OFF_REASONS).size, CONSULT_RESUME_OFF_REASONS.length, "无重复");
  assert.deepEqual([...CONSULT_RESUME_OFF_REASONS],
    [...CONSULT_NEW_SESSION_REASONS, ...CONSULT_NO_SESSION_REASONS, "parent_not_completed"],
    "wire enum 保留旧记录里的 parent_not_completed（不再产生，但要读得出来）");
  assert.ok(!CONSULT_NEW_SESSION_REASONS.includes("parent_not_completed"),
    "第 300 批起 parent_not_completed 不再产生（任何终态只要会话在就续接）");
  for (const r of ["claude_token_mode_off", "clone_unusable", "fresh_requested", "generation_retired"]) {
    assert.ok(CONSULT_NEW_SESSION_REASONS.includes(r), r);
  }
  for (const r of ["busy", "parent_superseded", "resume_uncertain", "resume_awaiting_confirmation", "resume_rejected", "resume_unconfirmed", "dispatch_failed"]) {
    assert.ok(CONSULT_NO_SESSION_REASONS.includes(r), r);
  }
  for (const set of [CONSULT_RESUME_OFF_REASONS, CONSULT_LINEAGE_ROUTE_KINDS]) {
    assert.ok(Object.isFrozen(set));
  }
});

// ===== 认领矩阵 =====

test("CL-3: 首轮建槽：first + turn:first；槽只记代数/认领/是否建过克隆，不存路径与分支", async () => {
  await withRunDir(async (runDir) => {
    const d = await resolveConsultSeatTurn(turn(runDir));
    assert.equal(d.kind, "first");
    assert.equal(d.routing.turn, "first");
    assert.deepEqual(d.resumeOff, { reason: "no_parent_round" });
    const entry = await createConsultLineageStore(runDir).readEntry(d.keyHash);
    assert.deepEqual(Object.keys(entry).sort(),
      ["branch", "clone", "consultId", "prior", "rootConsultId", "round", "runId", "state", "updatedAt", "workspace"]);
    assert.equal(entry.clone, null);
    assert.equal(JSON.stringify(entry).includes("wao-worktrees"), false, "槽里没有克隆路径/分支");
  });
});

test("CL-4: 正常续接：返回 parentFacts（P1 回归：服务层用它做克隆更新），同代同 uuid，槽改记本轮", async () => {
  await withRunDir(async (runDir) => {
    const readTranscriptFn = transcripts(new Map([[PARENT.runId, runEvents(PARENT.runId)]]));
    const first = await seedFirstRound(runDir, readTranscriptFn);
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "resumed");
    assert.deepEqual(d.routing, { mode: "consult_lineage", opaqueUuid: first.routing.opaqueUuid, turn: "resume", priorRunId: PARENT.runId });
    assert.deepEqual(d.parent, PARENT);
    assert.equal(d.parentFacts.completed, true);
    assert.equal(d.parentFacts.stopVerified, true);
    assert.equal(d.parentFacts.providerSessionId, `native-${PARENT.runId}`);
    assert.equal((await createConsultLineageStore(runDir).readEntry(d.keyHash)).runId, "run_seat_2");
  });
});

test("CL-5: 两个认领者真正并发（同一父轮）：只有一个 resumed，另一个 busy；输家不改槽", async () => {
  await withRunDir(async (runDir) => {
    const readTranscriptFn = transcripts(new Map([[PARENT.runId, runEvents(PARENT.runId)]]));
    await seedFirstRound(runDir, readTranscriptFn);
    const [a, b] = await Promise.all([
      resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn, { runId: "run_claim_a", consultId: "consult_round_2a" })),
      resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn, { runId: "run_claim_b", consultId: "consult_round_2b" })),
    ]);
    const kinds = [a.kind, b.kind].sort();
    assert.deepEqual(kinds, ["busy", "resumed"], "一个续接、一个 busy——第一场已认领、转录还没出现也是 busy（不是 resume_uncertain）");
    const winner = a.kind === "resumed" ? a : b;
    const loser = a.kind === "resumed" ? b : a;
    assert.equal(loser.activeRunId, winner.claim.runId);
    assert.equal((await createConsultLineageStore(runDir).readEntry(winner.keyHash)).runId, winner.claim.runId);
  });
});

test("CL-6: 槽主在跑 → busy；槽主已终态（父轮被续过）→ parent_superseded；父轮失败时第二个跟随者仍被挡（不开第二支）", async () => {
  await withRunDir(async (runDir) => {
    const parentOk = transcripts(new Map([[PARENT.runId, runEvents(PARENT.runId)]]));
    await seedFirstRound(runDir, parentOk);
    await resolveConsultSeatTurn(secondRound(runDir, parentOk, { runId: "run_child_1" }));
    const running = transcripts(new Map([
      [PARENT.runId, runEvents(PARENT.runId)],
      ["run_child_1", [{ type: "run.state_change", to: "running", runId: "run_child_1" }]],
    ]));
    const busy = await resolveConsultSeatTurn(secondRound(runDir, running, { runId: "run_x", consultId: "consult_round_2x" }));
    assert.equal(busy.kind, "busy");
    assert.equal(busy.activeRunId, "run_child_1");
    const done = transcripts(new Map([
      [PARENT.runId, runEvents(PARENT.runId)], ["run_child_1", runEvents("run_child_1")],
    ]));
    const superseded = await resolveConsultSeatTurn(secondRound(runDir, done, { runId: "run_y", consultId: "consult_round_2y" }));
    assert.equal(superseded.kind, "parent_superseded");
    assert.equal(superseded.activeRunId, "run_child_1");
  });
  await withRunDir(async (runDir) => {
    // 父轮失败且会话没建立过：第一个跟随者开新支（认领槽），第二个跟随同一父轮的
    // 不得再开一支。第 300 批：失败本身不再挡续接——换代原因是"没有会话"。
    const failed = transcripts(new Map([[PARENT.runId, runEvents(PARENT.runId, { state: "failed", sessionId: null })]]));
    await seedFirstRound(runDir, failed);
    const first = await resolveConsultSeatTurn(secondRound(runDir, failed, { runId: "run_f1", consultId: "consult_round_2f1" }));
    assert.equal(first.kind, "fresh");
    assert.deepEqual(first.resumeOff, { reason: "parent_has_no_provider_session" });
    const second = await resolveConsultSeatTurn(secondRound(runDir, failed, { runId: "run_f2", consultId: "consult_round_2f2" }));
    assert.equal(second.kind, "busy", "已认领待启动 → busy，零进程");
    const store = createConsultLineageStore(runDir);
    assert.equal((await store.readEntry(first.keyHash)).runId, "run_f1", "输家不改槽");
    assert.equal((await store.readEntry(first.keyHash)).branch, 2, "没有开出第三代");
  });
});

test("CL-7: 不确定（零进程、不改槽）：父转录读不出 / 槽主转录读不出 / 绑定证据损坏 / 认领陈旧未启动 / 谱系根冲突", async () => {
  const ok = () => transcripts(new Map([[PARENT.runId, runEvents(PARENT.runId)]]));
  const expectUncertain = async (label, setup, input, reason) => {
    await withRunDir(async (runDir) => {
      const store = createConsultLineageStore(runDir);
      const first = await seedFirstRound(runDir, ok());
      if (setup) await setup({ runDir, store, first });
      const before = JSON.stringify(await store.readEntry(first.keyHash));
      const d = await resolveConsultSeatTurn(secondRound(runDir, input.readTranscriptFn ?? ok(), input.extra ?? {}));
      assert.deepEqual([d.kind, d.reason], ["resume_uncertain", reason], label);
      assert.equal(JSON.stringify(await store.readEntry(first.keyHash)), before, `${label}：不改槽`);
    });
  };
  await expectUncertain("父转录读不出", null,
    { readTranscriptFn: transcripts(new Map([[PARENT.runId, "unreadable"]])) }, "parent_transcript_unreadable");
  await expectUncertain("槽主转录读不出", null,
    { readTranscriptFn: transcripts(new Map([[PARENT.runId, "unreadable"]])), extra: { parent: { ...PARENT, runId: "run_other" } } },
    "slot_owner_transcript_unreadable");
  await expectUncertain("绑定损坏 ≠ 明确缺失（不开新会话）", null, {
    readTranscriptFn: transcripts(new Map([[PARENT.runId, [
      ...runEvents(PARENT.runId),
      { type: "run.provider_session_bound", runId: PARENT.runId, backend: "codex", backendSessionId: "nope", providerSessionId: "x" },
    ]]])),
  }, "binding_damaged");
  await expectUncertain("槽主已认领但迟迟没启动（陈旧）", async ({ runDir }) => {
    await resolveConsultSeatTurn(secondRound(runDir, ok(), { runId: "run_claimant" }));
  }, { extra: { now: NOW + 6 * 60 * 1000, runId: "run_late", consultId: "consult_round_2late" } }, "claim_unstarted_stale");
  await expectUncertain("两个互不相同的旧式 session.created（不按最后一条取值）", null, {
    readTranscriptFn: transcripts(new Map([[PARENT.runId, [
      { type: "session.created", runId: PARENT.runId, backend: "codex", backendSessionId: "native-a" },
      { type: "session.created", runId: PARENT.runId, backend: "codex", backendSessionId: "native-b" },
      { type: "run.state_change", to: "completed", runId: PARENT.runId },
      { type: "run.stop_verified", runId: PARENT.runId },
    ]]])),
  }, "binding_damaged");
  await expectUncertain("槽属于另一个谱系根", async ({ store, first }) => {
    await store.writeEntry(first.keyHash, { ...(await store.readEntry(first.keyHash)), rootConsultId: "consult_other_root" });
  }, {}, "slot_ownership_conflict");
});

test("CL-6b: 先判'父轮已被消费'，再判退役：R1→R2，R2 那一代退役后再跟 R1 → parent_superseded（不开第三轮）", async () => {
  await withRunDir(async (runDir) => {
    const store = createConsultLineageStore(runDir);
    const done = transcripts(new Map([
      [PARENT.runId, runEvents(PARENT.runId)], ["run_child_1", runEvents("run_child_1")],
    ]));
    await seedFirstRound(runDir, done);
    const second = await resolveConsultSeatTurn(secondRound(runDir, done, { runId: "run_child_1" }));
    assert.equal(second.kind, "resumed");
    await store.writeEntry(second.keyHash, { ...(await store.readEntry(second.keyHash)), state: "retired" });
    const again = await resolveConsultSeatTurn(secondRound(runDir, done, { runId: "run_x", consultId: "consult_round_2x" }));
    assert.equal(again.kind, "parent_superseded", "跟随已被消费的父轮，哪怕那一代已退役");
    assert.equal((await store.readEntry(second.keyHash)).runId, "run_child_1", "不改槽");
  });
});

test("CL-7b: 槽读不出（EACCES/EBUSY 一类 I/O 错）→ resume_uncertain 零进程；JSON/结构损坏才走 slot_unusable 换代；不存在 = 无槽", async () => {
  await withRunDir(async (runDir) => {
    const ok = createConsultLineageStore(runDir);
    const first = await resolveConsultSeatTurn(turn(runDir, { runId: PARENT.runId }));
    const eacces = createConsultLineageStore(runDir, {
      readFile: (p, enc) => (String(p).endsWith(".json")
        ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
        : readFile(p, enc)),
    });
    for (const extra of [{}, { fresh: true }, { parent: PARENT, parentTargetSha: SHA1 }]) {
      const d = await resolveConsultSeatTurn(turn(runDir, { runId: "run_io", store: eacces, ...extra }));
      assert.deepEqual([d.kind, d.reason], ["resume_uncertain", "slot_io_error"], "不论 fresh/有无父轮，都不能把读不出当成没有槽");
    }
    assert.equal((await ok.readEntry(first.keyHash)).runId, PARENT.runId, "槽原样");
    writeFileSync(join(runDir, ".consult-lineage", `${first.keyHash}.json`), "{not json", "utf8");
    const damaged = await resolveConsultSeatTurn(turn(runDir, { runId: "run_dmg", consultId: "consult_round_2", round: 2, fresh: false }));
    assert.deepEqual([damaged.kind, damaged.resumeOff.reason], ["fresh", "slot_unusable"]);
  });
});

test("CL-8: 新开会话的具名原因：aborted 停止未核验/明确无绑定/缺 SHA/地址不可用/退役代，都是新一代（branch+1）", async () => {
  const cases = [
    ["parent_stop_unverified", runEvents(PARENT.runId, { state: "aborted", stopVerified: false }), {}],
    ["parent_has_no_provider_session", runEvents(PARENT.runId, { sessionId: null }), {}],
    ["parent_missing_target_sha", runEvents(PARENT.runId), { parentTargetSha: null }],
    ["session_unaddressable", runEvents(PARENT.runId), { backend: { canResume: () => false } }],
  ];
  for (const [reason, events, extra] of cases) {
    await withRunDir(async (runDir) => {
      const readTranscriptFn = transcripts(new Map([[PARENT.runId, events]]));
      const first = await seedFirstRound(runDir, readTranscriptFn);
      const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn, extra));
      assert.equal(d.kind, "fresh", reason);
      assert.deepEqual(d.resumeOff, { reason });
      assert.equal(d.routing.turn, "first");
      assert.notEqual(d.routing.opaqueUuid, first.routing.opaqueUuid, "新一代 = 全新 provider 会话");
      const entry = await createConsultLineageStore(runDir).readEntry(d.keyHash);
      assert.equal(entry.branch, 2);
      assert.deepEqual(entry.prior.map((g) => g.branch), [1], "旧代进 prior（回收仍找得到）");
    });
  }
  await withRunDir(async (runDir) => {
    const readTranscriptFn = transcripts(new Map([[PARENT.runId, runEvents(PARENT.runId)]]));
    const first = await seedFirstRound(runDir, readTranscriptFn);
    const store = createConsultLineageStore(runDir);
    await store.writeEntry(first.keyHash, { ...(await store.readEntry(first.keyHash)), state: "retired" });
    const d = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn));
    assert.equal(d.kind, "fresh");
    assert.deepEqual(d.resumeOff, { reason: "generation_retired" }, "认领拒绝退役代");
  });
});

test("CL-9: fresh 开新支，之后 follows 这场 fresh 会审接这条支；槽损坏弃档换代（代数取当前秒，与旧代 uuid 不撞）", async () => {
  await withRunDir(async (runDir) => {
    const first = await resolveConsultSeatTurn(turn(runDir, { runId: "run_b1" }));
    const fresh = await resolveConsultSeatTurn(turn(runDir, { runId: "run_b2", consultId: "consult_round_2", round: 2, fresh: true }));
    assert.equal(fresh.kind, "fresh");
    assert.deepEqual(fresh.resumeOff, { reason: "fresh_requested" });
    assert.notEqual(fresh.routing.opaqueUuid, first.routing.opaqueUuid);
    const readTranscriptFn = transcripts(new Map([["run_b2", runEvents("run_b2")]]));
    const resumed = await resolveConsultSeatTurn(turn(runDir, {
      runId: "run_b3", consultId: "consult_round_3", round: 3,
      parent: { runId: "run_b2", consultId: "consult_round_2", round: 2 }, parentTargetSha: SHA2, readTranscriptFn,
    }));
    assert.equal(resumed.kind, "resumed");
    assert.equal(resumed.routing.opaqueUuid, fresh.routing.opaqueUuid);

    writeFileSync(join(runDir, ".consult-lineage", `${first.keyHash}.json`), "{not json", "utf8");
    const damaged = await resolveConsultSeatTurn(turn(runDir, {
      runId: "run_b4", consultId: "consult_round_4", round: 4,
      parent: { runId: "run_b3", consultId: "consult_round_3", round: 3 }, parentTargetSha: SHA2,
      readTranscriptFn: transcripts(new Map([["run_b3", runEvents("run_b3")]])),
    }));
    assert.equal(damaged.kind, "fresh");
    assert.deepEqual(damaged.resumeOff, { reason: "slot_unusable" });
    assert.equal(damaged.claim.nextEntry.branch, Math.floor(NOW / 1000));
    assert.notEqual(damaged.routing.opaqueUuid, first.routing.opaqueUuid);
  });
});

test("CL-10: 克隆登记/换代/撤回：登记记'建过'和检出的 SHA；换代保留旧代克隆记录；撤回恢复认领前条目且不碰别人的认领", async () => {
  await withRunDir(async (runDir) => {
    const first = await resolveConsultSeatTurn(turn(runDir, { runId: "run_c1" }));
    await assert.rejects(() => attachConsultSeatClone({ runDir, claim: first.claim }), /checked-out target SHA/, "不给检出 SHA 就不登记");
    assert.equal(await attachConsultSeatClone({ runDir, claim: first.claim, head: SHA1 }), true);
    const store = createConsultLineageStore(runDir);
    assert.deepEqual((await store.readEntry(first.keyHash)).clone, { runId: "run_c1", head: SHA1 });

    const readTranscriptFn = transcripts(new Map([["run_c1", runEvents("run_c1")]]));
    const resumed = await resolveConsultSeatTurn(secondRound(runDir, readTranscriptFn, { parent: { ...PARENT, runId: "run_c1" } }));
    assert.equal(resumed.kind, "resumed");
    const switched = await switchConsultSeatToFresh({ runDir, claim: resumed.claim, base: MATERIAL });
    assert.equal(switched.branch, 2);
    const entry = await store.readEntry(first.keyHash);
    assert.equal(entry.clone, null);
    assert.deepEqual(entry.prior.map((g) => [g.branch, g.runId, g.clone]), [[1, "run_c1", { runId: "run_c1", head: SHA1 }]],
      "旧代连同它的克隆记录留在 prior，不会变成永远保留的 slot_missing");

    assert.equal(await releaseConsultSeatClaim({ runDir, claim: switched.claim }), true);
    assert.equal((await store.readEntry(first.keyHash)).runId, "run_c1", "撤回恢复认领前的条目");
    assert.equal(await releaseConsultSeatClaim({ runDir, claim: { keyHash: first.keyHash, runId: "run_other", previousEntry: null } }), false);
  });
});

// ===== 克隆：WAO 目录里的推导路径、归属证明、更新（真实 Git） =====

/** 一个源仓 + 一个 runDir；runDir 里克隆根已就绪。 */
function cloneEnv() {
  const { root, sha } = makeRepo();
  const runDir = tmp("clone-runs");
  assert.equal(ensureConsultCloneRoot(runDir).ok, true);
  const keyHash = deriveConsultLineageKeyHash({ ...MATERIAL, workspace: root });
  const derived = consultLineageClonePath({ runDir, keyHash, branch: 1 });
  return { root, sha, runDir, keyHash, derived, cleanup: () => { rm(root); rm(runDir); } };
}

test("CL-11: 首轮克隆建在 WAO 自己的目录（<runDir>/.consult-lineage/clones/…）；源仓里什么都不多；不写源仓 .git；证明通过", async () => {
  const e = cloneEnv();
  try {
    assert.match(e.derived.path.replace(/\\/g, "/"), /\/\.consult-lineage\/clones\/consult-[0-9a-f]{16}-b1$/);
    assert.equal(e.derived.branch, `wao/${e.derived.name}`);
    assert.equal(isConsultLineageCloneName(e.derived.name), true);
    assert.equal(isConsultLineageCloneName("run_20260101000000abc"), false);
    const gitBefore = hashGitDir(e.root);
    const created = await ensureConsultLineageClone({
      runDir: e.runDir, sourceRoot: e.root, keyHash: e.keyHash, branch: 1, targetSha: e.sha,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(git(created.path, "rev-parse", "HEAD"), e.sha);
    assert.equal(git(created.path, "symbolic-ref", "--short", "HEAD"), e.derived.branch, "不停在 detached HEAD");
    assert.equal(hashGitDir(e.root), gitBefore, "源仓 .git 逐字节未动（含 info/exclude）");
    assert.equal(existsSync(join(e.root, ".wao-worktrees")), false, "被审仓里没有多出任何目录");
    assert.equal(git(e.root, "status", "--porcelain"), "", "被审仓不会因此被判脏");
    assert.equal((await proveConsultClone({ runDir: e.runDir, cloneName: e.derived.name, expectedSource: e.root })).ok, true);
    const again = await ensureConsultLineageClone({
      runDir: e.runDir, sourceRoot: e.root, keyHash: e.keyHash, branch: 1, targetSha: e.sha,
      createFn: async () => { throw new Error("must not clone again"); },
    });
    assert.equal(again.ok, true, "重试：已在的干净克隆直接对准，不再 clone");
  } finally { e.cleanup(); }
});

test("CL-12: 克隆根与克隆身份：runDir 下的段是联接点 → 零建克隆、外部目录不被写；目录是联接点/origin 不符/分支被切走 → 不属于本谱系", async () => {
  const outside = tmp("outside");
  const runDirA = tmp("rootlink-a");
  const runDirB = tmp("rootlink-b");
  const e = cloneEnv();
  try {
    // clones 是联接点：ensureConsultCloneRoot 在 lstat 后拒绝，不顺着它建任何东西。
    mkdirSync(join(runDirA, ".consult-lineage"));
    symlinkSync(outside, join(runDirA, ".consult-lineage", "clones"), "junction");
    assert.deepEqual(ensureConsultCloneRoot(runDirA), { ok: false, reason: "clone_root_link" });
    // .consult-lineage 本身是联接点。
    symlinkSync(outside, join(runDirB, ".consult-lineage"), "junction");
    assert.deepEqual(ensureConsultCloneRoot(runDirB), { ok: false, reason: "clone_root_link" });
    assert.deepEqual(readdirSync(outside), [], "联接目标里没被建任何东西");

    // 克隆目录本身是联接点（指向外面一棵"看起来像克隆"的树）。
    mkdirSync(join(outside, "fake", ".git"), { recursive: true });
    symlinkSync(join(outside, "fake"), e.derived.path, "junction");
    assert.deepEqual(await proveConsultClone({ runDir: e.runDir, cloneName: e.derived.name, expectedSource: e.root }),
      { ok: false, reason: "not_owned", why: "link" });
    assert.equal((await ensureConsultLineageClone({
      runDir: e.runDir, sourceRoot: e.root, keyHash: e.keyHash, branch: 1, targetSha: e.sha,
    })).ok, false, "首轮遇到不属于本谱系的残留：不删、不复用");
    rmSync(e.derived.path, { recursive: true, force: false });
    assert.equal(existsSync(join(outside, "fake", ".git")), true, "联接目标完好");

    // origin 指向别的仓：不是这个源仓的克隆。
    const other = makeRepo("other");
    try {
      git(e.runDir, "clone", "-q", "--shared", other.root, e.derived.path);
      git(e.derived.path, "checkout", "-q", "-b", e.derived.branch);
      assert.deepEqual(await proveConsultClone({ runDir: e.runDir, cloneName: e.derived.name, expectedSource: e.root }),
        { ok: false, reason: "not_owned", why: "origin" });
    } finally { rm(other.root); }
    rmSync(e.derived.path, { recursive: true, force: true });

    // 真克隆被切到别的分支：当前分支不是推导出的 WAO 分支 → 不属于（保留）。
    const created = await ensureConsultLineageClone({
      runDir: e.runDir, sourceRoot: e.root, keyHash: e.keyHash, branch: 1, targetSha: e.sha,
    });
    assert.equal(created.ok, true);
    git(created.path, "checkout", "-q", "-b", "personal");
    writeFileSync(join(created.path, "mine.txt"), "mine\n");
    assert.deepEqual(await proveConsultClone({ runDir: e.runDir, cloneName: e.derived.name, expectedSource: e.root }),
      { ok: false, reason: "not_owned", why: "branch" });
    assert.deepEqual(await alignConsultClone({ runDir: e.runDir, sourceRoot: e.root, cloneName: e.derived.name, targetSha: e.sha }),
      { ok: false, reason: "not_owned", why: "branch" });
    assert.equal(existsSync(join(created.path, "mine.txt")), true, "原目录原样保留");
  } finally { e.cleanup(); rm(outside); rm(runDirA); rm(runDirB); }
});

test("CL-13: 续接前更新：干净 → 已有目标提交（借源仓对象库）跳过 fetch → checkout -B WAO 分支 → 复核 HEAD；源仓 HEAD 前进后仍对准冻结 SHA；失败原因具名", async () => {
  const e = cloneEnv();
  try {
    const created = await ensureConsultLineageClone({
      runDir: e.runDir, sourceRoot: e.root, keyHash: e.keyHash, branch: 1, targetSha: e.sha,
    });
    assert.equal(created.ok, true);
    const sha2 = commitAnother(e.root);
    const sha3 = commitAnother(e.root, "three\n");
    const before = hashGitDir(e.root);
    const calls = [];
    const spy = (cmd, args, opts) => {
      calls.push(args.filter((a) => a !== "--no-optional-locks"));
      return execFileSync(cmd, args, opts);
    };
    const run = (extra) => alignConsultClone({
      runDir: e.runDir, sourceRoot: e.root, cloneName: e.derived.name, targetSha: sha2, ...extra,
    });
    assert.deepEqual(await run({ execFn: spy }), { ok: true, path: created.path, branch: e.derived.branch });
    // 克隆 --shared 借源仓对象库：sha2 源仓里有，克隆里就有——不 fetch 直接对准。
    const fetches = calls.filter((c) => c[0] === "fetch");
    assert.equal(fetches.length, 0, "已有目标提交就跳过 fetch");
    assert.equal(git(created.path, "rev-parse", "HEAD"), sha2, "冻结 SHA（不是源仓最新 sha3）");
    assert.notEqual(sha2, sha3);
    assert.equal(hashGitDir(e.root), before, "更新克隆不动源仓 .git");

    writeFileSync(join(created.path, "scratch.txt"), "x\n");
    assert.deepEqual(await run({ targetSha: sha3 }), { ok: false, reason: "dirty" }, "未跟踪文件也算脏");
    rmSync(join(created.path, "scratch.txt"));

    assert.deepEqual(await run({ targetSha: "9".repeat(40), execFn: spy }), { ok: false, reason: "object_missing" }, "源仓没有这个对象");
    assert.equal(calls.filter((c) => c[0] === "fetch").length, 1, "克隆缺对象才走到 fetch（上面这一回）");
    assert.equal(git(created.path, "rev-parse", "HEAD"), sha2, "失败不改克隆");
    assert.deepEqual(await run({ targetSha: "not-a-sha" }), { ok: false, reason: "head_mismatch" });
    assert.deepEqual(await run({ cloneName: "consult-0000000000000000-b9" }), { ok: false, reason: "missing_clone" });
  } finally { e.cleanup(); }
});

test("CL-13b: 克隆缺目标提交（普通 clone 的对象快照，不借源仓库）才按 SHA 精确 fetch：fetch 的目标就是 SHA；失败不再拉 HEAD；双双缺对象 object_missing", async () => {
  const e = cloneEnv();
  try {
    execFileSync("git", ["clone", "--quiet", "--no-checkout", "--", e.root, e.derived.path], { stdio: "pipe" });
    execFileSync("git", ["checkout", "-q", "-b", e.derived.branch, e.sha], { cwd: e.derived.path, stdio: "pipe" });
    const calls = [];
    const spy = (cmd, args, opts) => {
      calls.push(args.filter((a) => a !== "--no-optional-locks"));
      return execFileSync(cmd, args, opts);
    };
    const run = (extra) => alignConsultClone({
      runDir: e.runDir, sourceRoot: e.root, cloneName: e.derived.name, ...extra,
    });
    const sha2 = commitAnother(e.root);
    assert.deepEqual(await run({ targetSha: sha2, execFn: spy }), { ok: true, path: e.derived.path, branch: e.derived.branch });
    const fetches = calls.filter((c) => c[0] === "fetch");
    assert.equal(fetches.length, 1, "克隆里没有的对象才 fetch");
    assert.equal(fetches[0].at(-1), sha2, "fetch 的目标就是目标 SHA（不是 HEAD、不是分支名）");
    assert.equal(fetches[0].includes("HEAD"), false);
    assert.equal(git(e.derived.path, "rev-parse", "HEAD"), sha2);
    const failCalls = [];
    const failFetch = (cmd, args, opts) => {
      failCalls.push(args.filter((a) => a !== "--no-optional-locks")[0]);
      if (args[0] === "fetch") throw new Error("fetch refused");
      return execFileSync(cmd, args, opts);
    };
    const sha3 = commitAnother(e.root, "three\n");
    assert.deepEqual(await run({ targetSha: sha3, execFn: failFetch }), { ok: false, reason: "fetch_failed" });
    assert.equal(failCalls.filter((c) => c === "fetch").length, 1, "没有'再拉 HEAD'的第二次 fetch");
    assert.equal(git(e.derived.path, "rev-parse", "HEAD"), sha2, "失败不改克隆");
    assert.deepEqual(await run({ targetSha: "9".repeat(40), execFn: failFetch }), { ok: false, reason: "object_missing" });
  } finally { e.cleanup(); }
});

test("CL-34: 谱系源根认主检出：主检出与两棵链接工作树推到同一个根；--separate-git-dir 与读不出公共目录照旧返回该根", () => {
  const e = makeRepo("cl-src-root");
  const baseA = tmp("cl-wta");
  const baseB = tmp("cl-wtb");
  const wtA = join(baseA, "wt");
  const wtB = join(baseB, "wt");
  try {
    git(e.root, "worktree", "add", "-q", wtA, "-b", "wt-a");
    git(e.root, "worktree", "add", "-q", wtB, "-b", "wt-b");
    const main = consultLineageSourceRoot(e.root);
    assert.equal(main, realpathSync(e.root).replace(/\\/g, "/"), "主检出推到自己（realpath、正斜杠同形）");
    assert.equal(consultLineageSourceRoot(wtA), main, "树 A 推到主检出：键不再认树");
    assert.equal(consultLineageSourceRoot(wtB), main, "树 B 推到同一个主检出");
  } finally { rm(baseA); rm(baseB); rm(e.root); }
  // --separate-git-dir：公共目录不叫 .git → 照旧返回证明过的根（键仍按工作目录）。
  const sep = tmp("cl-sep");
  const sepRepo = join(sep, "repo");
  git(sep, "init", "-q", "--separate-git-dir", join(sep, "repo-git"), sepRepo);
  git(sepRepo, "config", "user.email", "t@t.t");
  git(sepRepo, "config", "user.name", "T");
  writeFileSync(join(sepRepo, "a.txt"), "one\n");
  git(sepRepo, "add", "-A");
  git(sepRepo, "commit", "-q", "-m", "one");
  const sepWt = join(sep, "wt");
  git(sepRepo, "worktree", "add", "-q", sepWt, "-b", "sep-wt");
  assert.equal(consultLineageSourceRoot(sepRepo), sepRepo, "公共目录不叫 .git：主检出不换根");
  assert.equal(consultLineageSourceRoot(sepWt), sepWt, "separate-git-dir 的工作树也不换根（行为同以前）");
  rm(sep);
  // 读不出公共目录（不是仓库）：原样返回。
  const missing = join(tmpdir(), "wao-b163-cl-missing-none");
  assert.equal(consultLineageSourceRoot(missing), missing);
});

// ===== TD-404：归属证明的 git 进程合并（同样的判定、更少的进程） =====
//
// 改前每次证明跑 3 个 git 进程（rev-parse --show-toplevel / symbolic-ref -q HEAD /
// config --get-all remote.origin.url），给 expectedHead 时再加 rev-parse HEAD。合并后
// 顶层路径与当前分支（以及 expectedHead 时的提交）来自同一次 rev-parse，origin 保持
// 独立（--get-all 在没有 origin 时退出码非零，现行为就是判 git）。

/** 建好的真谱系克隆；execFn 注入可数每次 git 调用。 */
async function existingClone() {
  const e = cloneEnv();
  const created = await ensureConsultLineageClone({
    runDir: e.runDir, sourceRoot: e.root, keyHash: e.keyHash, branch: 1, targetSha: e.sha,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  return { ...e, clonePath: created.path };
}

const proveOf = (e, extra = {}) => proveConsultClone({
  runDir: e.runDir, cloneName: e.derived.name, expectedSource: e.root, ...extra,
});

test("TD-404: 正常路径 proveConsultClone 从 3 次 git 调用降到 2 次（顶层+分支合成一次；origin 仍独立）；给 expectedHead 也是 2 次（原 4 次）", async () => {
  const e = await existingClone();
  try {
    const calls = [];
    const spy = (cmd, args, opts) => {
      calls.push(args.filter((a) => a !== "--no-optional-locks"));
      return execFileSync(cmd, args, opts);
    };
    const proven = await proveOf(e, { execFn: spy });
    assert.equal(proven.ok, true, JSON.stringify(proven));
    assert.equal(proven.name, e.derived.name);
    assert.equal(calls.length, 2, `原 3 次 → 2 次，实测 ${JSON.stringify(calls)}`);
    assert.deepEqual(calls.map((c) => c[0]), ["rev-parse", "config"], "顶层+分支一次 rev-parse，origin 保持独立");

    const withHead = [];
    const spy2 = (cmd, args, opts) => {
      withHead.push(args.filter((a) => a !== "--no-optional-locks"));
      return execFileSync(cmd, args, opts);
    };
    assert.equal((await proveOf(e, { expectedHead: e.sha, execFn: spy2 })).ok, true, "HEAD 等于槽里记的 SHA → 通过");
    assert.equal(withHead.length, 2, `原 4 次 → 2 次，实测 ${JSON.stringify(withHead)}`);
  } finally { e.cleanup(); }
});

test("TD-404: 分离 HEAD → 不属于本谱系（why: branch，不是 git 失败）", async () => {
  const e = await existingClone();
  try {
    // 改前 `git symbolic-ref -q HEAD` 在分离 HEAD 时退出码 1，证明整条落进 catch 报 why:"git"；
    // 合并调用拿到的是引用名那一行 "HEAD"（不是 refs/heads/*），按分支不符判 branch。两种都
    // 保留克隆（拒绝方向相同），这里钉任务书要求的更精确原因。
    git(e.clonePath, "checkout", "-q", "--detach", "HEAD");
    assert.deepEqual(await proveOf(e), { ok: false, reason: "not_owned", why: "branch" });
    assert.equal(existsSync(join(e.clonePath, "a.txt")), true, "只判定，不动克隆");
  } finally { e.cleanup(); }
});

test("TD-404: HEAD 漂移 → head_drift；一致 → 通过（提交与分支来自同一次 rev-parse）", async () => {
  const e = await existingClone();
  try {
    assert.equal((await proveOf(e, { expectedHead: e.sha })).ok, true);
    const moved = commitAnother(e.root, "drift\n"); // 源仓前进；克隆仍停在槽里记的旧 SHA
    assert.notEqual(moved, e.sha);
    assert.deepEqual(await proveOf(e, { expectedHead: moved }), { ok: false, reason: "not_owned", why: "head_drift" });
    assert.equal(git(e.clonePath, "rev-parse", "HEAD"), e.sha, "没有 reset");
    assert.equal((await proveOf(e, { expectedHead: e.sha })).ok, true, "对照：仍等于槽里记的 SHA 时通过");
  } finally { e.cleanup(); }
});

test("TD-404: origin 多条 → origin；缺失 → git（config --get-all 退出码非零，原行为不变）", async () => {
  const e = await existingClone();
  try {
    git(e.clonePath, "config", "--add", "remote.origin.url", e.root);
    assert.deepEqual(await proveOf(e), { ok: false, reason: "not_owned", why: "origin" });
    git(e.clonePath, "config", "--unset-all", "remote.origin.url");
    assert.deepEqual(await proveOf(e), { ok: false, reason: "not_owned", why: "git" }, "没有 origin 时 git 失败，照旧判 git");
  } finally { e.cleanup(); }
});

test("TD-404: 顶层不是克隆自己 → toplevel；`.git` 在但不是仓 → git；输出行数不对 → git（保守）", async () => {
  const e = await existingClone();
  try {
    const other = join(e.runDir, "other-worktree");
    mkdirSync(other, { recursive: true });
    git(e.clonePath, "config", "core.worktree", other);
    assert.deepEqual(await proveOf(e), { ok: false, reason: "not_owned", why: "toplevel" });
    git(e.clonePath, "config", "--unset", "core.worktree");
    assert.equal((await proveOf(e)).ok, true, "对照：撤销 core.worktree 后证明通过");
  } finally { e.cleanup(); }

  const noRepo = await existingClone();
  try {
    rmSync(join(noRepo.clonePath, ".git"), { recursive: true, force: true });
    mkdirSync(join(noRepo.clonePath, ".git")); // 在盘但不是仓库：git 失败
    assert.deepEqual(await proveOf(noRepo), { ok: false, reason: "not_owned", why: "git" });
  } finally { noRepo.cleanup(); }

  const malformed = await existingClone();
  try {
    const oneLine = (cmd, args, opts) => (args.includes("rev-parse")
      ? "only-one-line\n"
      : execFileSync(cmd, args, opts));
    assert.deepEqual(await proveOf(malformed, { execFn: oneLine }), { ok: false, reason: "not_owned", why: "git" },
      "输出行数不是 2（或带 expectedHead 的 3）→ 保守判 git 失败");
  } finally { malformed.cleanup(); }
});

// ===== 续接提示 =====

test("CL-14: 续接轮提示 = 两版 SHA + 重读要求 + 本轮简报；不重发旧简报/答复；不再自带第二份只读合同", () => {
  const body = "本轮新简报\n\nQ1: 结论";
  const prompt = buildConsultResumePrompt({ previousSha: SHA1, currentSha: SHA2, body });
  assert.ok(prompt.indexOf(SHA1) < prompt.indexOf(SHA2) && prompt.indexOf(SHA2) < prompt.indexOf(body));
  assert.match(prompt, /重新读取这两个提交之间改过、删过或支撑你上一轮结论的文件/);
  assert.match(prompt, new RegExp(`以 ${SHA2} 为准`));
  assert.equal(prompt.split(body).length, 2);
  assert.equal(prompt.includes("READ-ONLY EXECUTION CONTRACT"), false, "只读合同由角色合同通道重述一次，提示里不再前置");
  assert.throws(() => buildConsultResumePrompt({ previousSha: "short", currentSha: SHA2, body }), /two canonical commit SHAs/);
  assert.throws(() => buildConsultResumePrompt({ previousSha: SHA1, currentSha: SHA2, body: "" }), /body is required/);
});

// ===== 会话关系投影（后端确认才有 resumedFrom） =====

test("CL-15: resumedFrom 只在本轮与父轮绑定到同一 provider 会话后才有；等待/拒绝/不确定各有闭集原因", async () => {
  const facts = async (events) => readConsultRunFacts("unused", "r", transcripts(new Map([["r", events]])));
  const sessionOf = (id, extra = {}) => [{ type: "session.created", runId: "r", backend: "codex", backendSessionId: id }, ...extra];
  const state = (to) => ({ type: "run.state_change", to, runId: "r" });
  const parent = await facts(sessionOf("native-1", [state("completed")]));
  const REQ = { runId: "p", consultId: "consult_round_1", round: 1 };

  assert.deepEqual(projectSeatResume(await facts(sessionOf("native-1", [state("completed")])), parent, REQ), { resumedFrom: REQ });
  assert.deepEqual(projectSeatResume(await facts(sessionOf("native-2", [state("completed")])), parent, REQ),
    { resumeOff: { reason: "resume_unconfirmed" } }, "绑定的是另一个会话");
  assert.deepEqual(projectSeatResume(await facts(sessionOf("proc_4242", [state("running")])), parent, REQ),
    { resumeOff: { reason: "resume_awaiting_confirmation" } }, "只有进程占位、还在跑 → 等待确认");
  assert.deepEqual(projectSeatResume(await facts(sessionOf("proc_4242", [state("completed")])), parent, REQ),
    { resumeOff: { reason: "resume_unconfirmed" } }, "结束了仍无确认");
  assert.deepEqual(projectSeatResume(await facts(sessionOf("proc_4242", [state("failed")])), parent, REQ),
    { resumeOff: { reason: "resume_rejected" } }, "后端拒绝/失败");
  assert.deepEqual(projectSeatResume({ status: "absent" }, parent, REQ), { resumeOff: { reason: "resume_awaiting_confirmation" } });
  assert.deepEqual(projectSeatResume({ status: "unreadable" }, parent, REQ), { resumeOff: { reason: "resume_unconfirmed" } });
  assert.deepEqual(projectSeatResume(await facts(sessionOf("native-1", [state("completed")])), { status: "absent" }, REQ),
    { resumeOff: { reason: "resume_unconfirmed" } }, "父轮转录没了就证明不了");
  assert.equal(seatSessionRelation({ resumedFrom: REQ }), "resumed_own");
  assert.equal(seatSessionRelation({ resumeOff: { reason: "fresh_requested" } }, true), "fresh");
  assert.equal(seatSessionRelation({ resumeOff: { reason: "fresh_requested" } }, false), "unknown", "没有启动事实就不报'新开了会话'");
  assert.equal(seatSessionRelation({ resumeOff: { reason: "busy" } }), "unknown");
  assert.equal(seatSessionRelation({ resumeOff: { reason: "resume_awaiting_confirmation" } }), "unknown");
});

test("CL-15b: 旧记录里的 parent_not_completed 仍读得出来（不再产生；按新开会话关系读）", async () => {
  const readTranscriptFn = transcripts(new Map([["r", [
    { type: "session.created", runId: "r", backend: "codex", backendSessionId: "native-1" },
    { type: "run.state_change", to: "completed", runId: "r" },
  ]]]));
  const facts = await resolveSeatResumeFacts({
    runDir: "unused",
    runId: "r",
    recorded: { resumeOff: { reason: "parent_not_completed" } },
    readTranscriptFn,
  });
  assert.deepEqual(facts.resumeOff, { reason: "parent_not_completed" }, "旧原因原样回放，读旧记录不报错");
  assert.equal(facts.providerSessionRelation, "fresh", "旧记录当时确按新会话启动");
});

// ===== 回收（直接扫 WAO 目录；覆盖所有源根） =====

const IDLE_TS = new Date(NOW - CONSULT_LINEAGE_REUSE_MAX_AGE_MS - 1000).toISOString();

/** 带真克隆的槽：{root(源仓), runDir, keyHash, clonePath, name, readTranscriptFn, cleanup}。 */
async function seatWithClone({ runId = "run_idle", ts = IDLE_TS, source } = {}) {
  const { root, sha } = source ?? makeRepo();
  const runDir = tmp("reclaim-runs");
  assert.equal(ensureConsultCloneRoot(runDir).ok, true);
  const keyHash = deriveConsultLineageKeyHash({ ...MATERIAL, workspace: root });
  const route = await resolveConsultSeatTurn({ ...turn(runDir, { runId }), workspace: root });
  const created = await ensureConsultLineageClone({ runDir, sourceRoot: root, keyHash, branch: 1, targetSha: sha });
  assert.equal(created.ok, true, JSON.stringify(created));
  await attachConsultSeatClone({ runDir, claim: route.claim, head: sha });
  const name = consultLineageClonePath({ runDir, keyHash, branch: 1 }).name;
  return {
    root, sha, runDir, keyHash, clonePath: created.path, name,
    readTranscriptFn: transcripts(new Map([[runId, runEvents(runId, { ts })]])),
    cleanup: () => { rm(root); rm(runDir); },
  };
}

// 判脏用 worktreeReclaim 的 TD-374 那一套（生产里也是它注入）。
const planOf = (s, extra = {}) => planConsultLineageReclaim({
  runDir: s.runDir, now: () => NOW, readTranscriptFn: s.readTranscriptFn, inspectCloneFn: inspectLineageClone, ...extra,
});
const applyOf = (s, item, extra = {}) => applyConsultLineageReclaim({
  runDir: s.runDir, item, now: () => NOW, readTranscriptFn: s.readTranscriptFn, inspectCloneFn: inspectLineageClone, ...extra,
});

test("CL-16: 回收计划：3 天从最后一次使用【结束】算；在跑/停止未核验/读不出都保留；克隆根是联接点整面保留；只给 runDir（不依赖任何源仓）", async () => {
  const s = await seatWithClone();
  try {
    const plan = await planOf(s);
    assert.equal(plan.items.length, 1);
    assert.deepEqual([plan.items[0].action, plan.items[0].reason, plan.items[0].branch], ["reclaim", "idle", 1]);
    assert.equal(plan.items[0].lastUsedAt, Date.parse(IDLE_TS));
    assert.equal(typeof plan.items[0].workspace, "string", "计划里带这条谱系的源工作区（核对 origin 用）");
    assert.equal(plan.items[0].dirty, false);
    const recent = await planOf(s, { now: () => Date.parse(IDLE_TS) + 1000 });
    assert.deepEqual([recent.items[0].action, recent.items[0].reason], ["keep", "recently_used"],
      "认领时间早、最后使用结束时间晚 → 不到 3 天");
    const noStop = await planOf(s, {
      readTranscriptFn: transcripts(new Map([["run_idle", runEvents("run_idle", { stopVerified: false, ts: IDLE_TS })]])),
    });
    assert.deepEqual([noStop.items[0].action, noStop.items[0].reason], ["keep", "seat_running"], "终态已落盘 ≠ 进程已停");
    const unknown = await planOf(s, { readTranscriptFn: transcripts(new Map([["run_idle", "unreadable"]])) });
    assert.deepEqual([unknown.items[0].action, unknown.items[0].reason], ["keep", "seat_unknown"]);
  } finally { s.cleanup(); }

  const outside = tmp("outside");
  const t = await seatWithClone();
  try {
    const linked = join(t.runDir, ".consult-lineage", "clones");
    renameSync(linked, join(t.runDir, "moved-clones"));
    symlinkSync(outside, linked, "junction");
    const plan = await planOf(t);
    assert.deepEqual(plan.items.map((i) => [i.action, i.reason]), [["keep", "clones_root_link"]]);
    assert.deepEqual(readdirSync(outside), []);
  } finally { t.cleanup(); rm(outside); }
});

test("CL-16b: 源根是链接工作树也能看到它的克隆；换代后的旧代、被撤回认领留下的孤儿克隆都能被计划找到", async () => {
  const main = makeRepo();
  const linkedPath = join(tmp("linked-parent"), "wt");
  git(main.root, "worktree", "add", "-q", linkedPath, "-b", "wt-branch");
  const s = await seatWithClone({ source: { root: linkedPath, sha: main.sha } });
  try {
    const plan = await planOf(s);
    assert.deepEqual(plan.items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]], "链接工作树作源根：克隆照样在计划里");
    // 换代：旧代进 prior，仍在计划里（不是永远保留的 slot_missing）。
    const fresh = await resolveConsultSeatTurn({
      ...turn(s.runDir, { runId: "run_new", consultId: "consult_round_2", round: 2, fresh: true }), workspace: linkedPath,
    });
    assert.equal(fresh.kind, "fresh");
    const afterSwitch = await planOf(s);
    assert.deepEqual(afterSwitch.items.map((i) => [i.branch, i.action, i.reason]), [[1, "reclaim", "idle"]]);
    // 撤回新一代认领后，新一代若已建了克隆就成了孤儿：槽不再引用、没有活着的运行 → 进回收项。
    const newKey = fresh.keyHash;
    const orphanCreated = await ensureConsultLineageClone({
      runDir: s.runDir, sourceRoot: linkedPath, keyHash: newKey, branch: 2, targetSha: main.sha,
    });
    assert.equal(orphanCreated.ok, true);
    await releaseConsultSeatClaim({ runDir: s.runDir, claim: fresh.claim });
    writeFileSync(join(s.runDir, "run_bystander.jsonl"), "");
    let scans = 0;
    const withOrphan = await planOf(s, {
      readTranscriptFn: async (path) => {
        if (path.endsWith("run_bystander.jsonl")) scans += 1;
        return s.readTranscriptFn(path);
      },
    });
    assert.deepEqual([withOrphan.reclaim, scans], [2, 1], "两棵克隆都要问占用，运行库只读一遍");
    const orphan = withOrphan.items.find((i) => i.branch === 2);
    assert.deepEqual([orphan.orphan, orphan.action, orphan.reason], [true, "reclaim", "unreferenced"]);
    // 有活着的运行在用它 → 保留。
    const live = await planOf(s, {
      occupancyFn: async () => ({ occupied: true, why: "run_alive" }),
    });
    assert.deepEqual([live.items.find((i) => i.branch === 2).action, live.items.find((i) => i.branch === 2).reason], ["keep", "orphan_in_use"]);
    // 孤儿的 apply：重核后删掉，不碰槽里引用的那一代。
    assert.deepEqual(await applyOf(s, orphan), { outcome: "deleted" });
    assert.equal(existsSync(orphanCreated.path), false);
    assert.equal(existsSync(s.clonePath), true);
  } finally { s.cleanup(); rm(main.root); }
});

test("CL-16c: 默认占用扫描：转录里有指向孤儿克隆、未终态的运行 → 占用；读不出转录也按占用", async () => {
  const s = await seatWithClone();
  try {
    writeFileSync(join(s.runDir, "run_user.jsonl"), [
      { type: "run.started", runId: "run_user", worktreePath: s.clonePath },
      { type: "run.state_change", to: "running", runId: "run_user" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    assert.equal((await consultCloneOccupancy(s.runDir, s.clonePath)).occupied, true);
    writeFileSync(join(s.runDir, "run_user.jsonl"), [
      { type: "run.started", runId: "run_user", worktreePath: s.clonePath },
      { type: "run.state_change", to: "completed", runId: "run_user" },
      { type: "run.stop_verified", runId: "run_user" },
    ].map((e) => JSON.stringify(e)).join("\n") + "\n");
    assert.equal((await consultCloneOccupancy(s.runDir, s.clonePath)).occupied, false);
    assert.equal((await consultCloneOccupancy(s.runDir, s.clonePath, async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    })).occupied, true);
  } finally { s.cleanup(); }
});

test("CL-16d: 槽里引用的克隆也过占用判定（计划与删前）——走注入的 occupancyFn；缺省判据要求停止已核验", async () => {
  const s = await seatWithClone();
  try {
    const seen = [];
    const busy = async (...args) => {
      seen.push(args);
      return { occupied: true, why: "run_alive", runId: "run_user" };
    };
    const kept = (await planOf(s, { occupancyFn: busy })).items[0];
    assert.deepEqual([kept.action, kept.reason, kept.detail], ["keep", "occupied_by_other_run", "run_user"]);
    assert.deepEqual(seen, [[s.runDir, kept.clonePath, s.readTranscriptFn]]);
    const unknown = (await planOf(s, { occupancyFn: async () => ({ occupied: true, why: "transcript_unreadable" }) })).items[0];
    assert.deepEqual([unknown.action, unknown.reason], ["keep", "occupancy_unprovable"]);
    // 已终态但没核验停止的运行仍算占用。
    writeFileSync(join(s.runDir, "run_user.jsonl"), "");
    const readTranscriptFn = transcripts(new Map([
      ["run_idle", runEvents("run_idle", { ts: IDLE_TS })],
      ["run_user", [
        { type: "run.started", runId: "run_user", cwd: s.clonePath },
        { type: "run.state_change", to: "completed", runId: "run_user" },
      ]],
    ]));
    const unstopped = (await planOf(s, { readTranscriptFn })).items[0];
    assert.deepEqual([unstopped.action, unstopped.reason, unstopped.detail], ["keep", "occupied_by_other_run", "run_user"]);
    // 计划放行之后占用：apply 删前再问。
    const item = (await planOf(s)).items[0];
    assert.equal(item.action, "reclaim");
    assert.deepEqual(await applyOf(s, item, { occupancyFn: busy }),
      { outcome: "skipped", reason: "occupied_by_other_run", detail: "run_user" });
    assert.equal(existsSync(s.clonePath), true);
  } finally { s.cleanup(); }
});

test("CL-17: apply 在同一把槽锁内：重核 → 标退役 → 删目录 → 以整个目标是否还在判定；删前放锁会被抓到", async () => {
  const s = await seatWithClone();
  try {
    const store = createConsultLineageStore(s.runDir);
    const lockName = consultSlotLockName(store, s.keyHash);
    const item = { action: "reclaim", keyHash: s.keyHash, branch: 1, cloneName: s.name };
    let sawLock = null;
    let sawState = null;
    const failed = await applyOf(s, item, {
      removeFn: () => {
        sawLock = probeExclusiveLock(lockName); // 同步发起：此刻锁被持有 → true
        sawState = JSON.parse(readFileSync(join(s.runDir, ".consult-lineage", `${s.keyHash}.json`), "utf8")).state;
      },
    });
    assert.deepEqual(failed, { outcome: "delete_failed" }, "removeFn 没删掉 → 以目录是否仍在为准");
    assert.equal(await sawLock, true, "删除发生在槽锁内");
    assert.equal(sawState, "retired", "先标退役再删");
    const claim = await resolveConsultSeatTurn({
      ...turn(s.runDir, {
        runId: "run_next", consultId: "consult_round_2", round: 2,
        parent: { runId: "run_idle", consultId: "consult_round_1", round: 1 }, parentTargetSha: SHA1,
        readTranscriptFn: s.readTranscriptFn,
      }),
      workspace: s.root,
    });
    assert.deepEqual([claim.kind, claim.resumeOff?.reason], ["fresh", "generation_retired"], "删除失败留下的克隆不能被重新认领");
    await releaseConsultSeatClaim({ runDir: s.runDir, claim: claim.claim });
    // 重试：retired 无需再等 3 天，真删。
    assert.deepEqual(await applyOf(s, item, { now: () => 1, readTranscriptFn: transcripts(new Map()) }), { outcome: "deleted" });
    assert.equal(existsSync(s.clonePath), false);
    assert.equal((await store.readEntry(s.keyHash)).clone, null);
    assert.equal(await probeExclusiveLock(lockName), false, "锁已释放");
  } finally { s.cleanup(); }
});

test("CL-18: apply 重新核对：3 天 内 / 席位在跑 / 停止未核验 / 这一代不在槽里 / 槽读不出 → skipped，目录不动；目录已不在 → already_gone；删净后槽写失败如实报告", async () => {
  const s = await seatWithClone();
  try {
    const item = { keyHash: s.keyHash, branch: 1, cloneName: s.name };
    const apply = (extra = {}, over = item) => applyOf(s, over, { removeFn: () => { throw new Error("must not delete"); }, ...extra });
    assert.deepEqual(await apply({ now: () => Date.parse(IDLE_TS) + 1000 }), { outcome: "skipped", reason: "recently_used" });
    assert.deepEqual(await apply({
      readTranscriptFn: transcripts(new Map([["run_idle", runEvents("run_idle", { state: "running", ts: IDLE_TS })]])),
    }), { outcome: "skipped", reason: "seat_running" });
    assert.deepEqual(await apply({
      readTranscriptFn: transcripts(new Map([["run_idle", runEvents("run_idle", { stopVerified: false, ts: IDLE_TS })]])),
    }), { outcome: "skipped", reason: "seat_running" });
    assert.deepEqual(await apply({}, { keyHash: s.keyHash, branch: 7, cloneName: s.name.replace(/-b1$/, "-b7") }),
      { outcome: "skipped", reason: "ownership_changed" });
    assert.deepEqual(await apply({}, { keyHash: "e".repeat(64), branch: 1, cloneName: `consult-${"e".repeat(16)}-b1` }),
      { outcome: "skipped", reason: "slot_gone" });
    assert.deepEqual(await apply({}, { keyHash: "bad", branch: 1, cloneName: s.name }), { outcome: "skipped", reason: "bad_item" });
    assert.deepEqual(await apply({}, { keyHash: s.keyHash, branch: 1, cloneName: "x" }), { outcome: "skipped", reason: "bad_item" });
    assert.equal(existsSync(join(s.clonePath, ".git")), true);
    // 槽读不出（EACCES）：不当"没有槽"处理。
    const unreadable = createConsultLineageStore(s.runDir, {
      readFile: (p, enc) => (String(p).endsWith(".json")
        ? Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" }))
        : readFile(p, enc)),
    });
    assert.deepEqual(await apply({ store: unreadable }), { outcome: "skipped", reason: "slot_io_error" });

    // 删净后槽写失败：目录确实删了，原因如实写成 slot_clear_failed，不是加锁失败。
    const real = createConsultLineageStore(s.runDir);
    let writes = 0;
    const flaky = { ...real, writeEntry: async (k, e) => { writes += 1; if (writes >= 2) throw new Error("EIO"); return real.writeEntry(k, e); } };
    assert.deepEqual(await applyOf(s, item, { store: flaky }), { outcome: "deleted", reason: "slot_clear_failed" });
    assert.equal(existsSync(s.clonePath), false);

    // 目录已经不在：没有要删的，只收记录；槽写失败 → slot_write_failed。
    assert.deepEqual(await applyOf(s, item, { store: { ...real, writeEntry: async () => { throw new Error("EIO"); } } }),
      { outcome: "skipped", reason: "slot_write_failed" });
    assert.deepEqual(await applyOf(s, item), { outcome: "skipped", reason: "already_gone" });
    const entry = await real.readEntry(s.keyHash);
    assert.deepEqual([entry.state, entry.clone], ["retired", null], "already_gone 把记录收成退役、无克隆");
  } finally { s.cleanup(); }
});

test("CL-19: 删除前核对克隆身份：被切到别的分支且有未跟踪文件 → 3 天后也保留；联接点/树里目录链接 → 拒删，外部目录完好", async () => {
  const outside = tmp("outside");
  writeFileSync(join(outside, "precious.txt"), "keep me\n");
  const s = await seatWithClone();
  try {
    const item = { keyHash: s.keyHash, branch: 1, cloneName: s.name };
    // sol 的实测形态：克隆被切到 personal 分支、留下未跟踪文件。
    git(s.clonePath, "checkout", "-q", "-b", "personal");
    writeFileSync(join(s.clonePath, "mine.txt"), "mine\n");
    const plan = await planOf(s);
    assert.deepEqual([plan.items[0].action, plan.items[0].reason], ["keep", "clone_not_owned"]);
    const removed = [];
    assert.deepEqual(await applyOf(s, item, { removeFn: (p) => removed.push(p) }),
      { outcome: "skipped", reason: "clone_not_owned", detail: "branch" });
    assert.deepEqual(removed, []);
    assert.equal(existsSync(join(s.clonePath, "mine.txt")), true, "整棵树原样保留");
    git(s.clonePath, "checkout", "-q", s.name.replace(/^/, "wao/"));
    rmSync(join(s.clonePath, "mine.txt"));

    // 树里有目录联接：保守拒删（与 removeWorktree 同口径）。
    symlinkSync(outside, join(s.clonePath, "link-out"), "junction");
    assert.deepEqual(await applyOf(s, item), { outcome: "skipped", reason: "tree_contains_link" });
    rmSync(join(s.clonePath, "link-out"), { recursive: true, force: false });

    // 克隆目录本身换成联接点（指向外面一棵"像克隆"的树）：拒绝（归属证明不过）。
    rmSync(s.clonePath, { recursive: true, force: true });
    mkdirSync(join(outside, "real", ".git"), { recursive: true });
    symlinkSync(join(outside, "real"), s.clonePath, "junction");
    const removedViaLink = [];
    assert.deepEqual(await applyOf(s, item, { removeFn: (p) => removedViaLink.push(p) }),
      { outcome: "skipped", reason: "clone_not_owned", detail: "link" });
    assert.deepEqual(removedViaLink, []);
    assert.equal(existsSync(join(outside, "real", ".git")), true, "联接目标完好");
    rmSync(s.clonePath, { recursive: false, force: false });
    assert.equal(readFileSync(join(outside, "precious.txt"), "utf8"), "keep me\n", "外部目录完好");
  } finally { s.cleanup(); rm(outside); }
});

test("CL-20: 脏克隆（含未跟踪文件）：没有备份通道就保留；备份通道成功才删；备份失败保留且槽不标退役", async () => {
  const s = await seatWithClone();
  try {
    const item = { keyHash: s.keyHash, branch: 1, cloneName: s.name };
    writeFileSync(join(s.clonePath, "scratch.txt"), "x\n");
    writeFileSync(join(s.clonePath, "a.txt"), "changed\n");
    const plan = await planOf(s);
    assert.deepEqual([plan.items[0].action, plan.items[0].dirty], ["reclaim", true], "计划里就标出脏克隆");
    assert.deepEqual(await applyOf(s, item), { outcome: "skipped", reason: "dirty_not_backed_up" });
    const failing = await applyOf(s, item, { beforeDelete: async () => ({ skip: "dirty_backup_failed", detail: "EIO" }) });
    assert.deepEqual(failing, { outcome: "skipped", reason: "dirty_backup_failed", detail: "EIO" });
    assert.equal(existsSync(s.clonePath), true);
    assert.equal((await createConsultLineageStore(s.runDir).readEntry(s.keyHash)).state, "active", "备份不成，不标退役");
    let seen = null;
    const ok = await applyOf(s, item, {
      beforeDelete: async (info) => { seen = info; return { ok: true }; },
    });
    assert.deepEqual(ok, { outcome: "deleted" });
    assert.equal(seen.dirty.untracked && seen.dirty.unstaged, true);
    assert.equal(seen.clonePath, s.clonePath);
    assert.equal(existsSync(s.clonePath), false);
  } finally { s.cleanup(); }
});

// ===== 槽锁：Windows 命名管道独占锁（进程退出即释放） =====

/** 子进程：在槽锁内持有 holdMs；stdout 逐行 "<label> start|in|out <毫秒时间戳>"。 */
function startLockChild(runDir, key, holdMs, label) {
  const modulePath = pathToFileURL(join(process.cwd(), "src", "application", "consultLineage.js")).href;
  const script = `
    import { createConsultLineageStore, withConsultSlotLock } from ${JSON.stringify(modulePath)};
    const [runDir, key, holdMs, label] = process.argv.slice(1);
    const store = createConsultLineageStore(runDir);
    console.log(label + " start " + Date.now());
    await withConsultSlotLock(store, key, async () => {
      console.log(label + " in " + Date.now());
      await new Promise((r) => setTimeout(r, Number(holdMs)));
      console.log(label + " out " + Date.now());
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, runDir, key, String(holdMs), label], {
    stdio: ["ignore", "pipe", "inherit"], windowsHide: true,
  });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  const done = new Promise((resolve) => child.on("close", () => resolve(out)));
  return { child, done, output: () => out };
}

async function waitUntil(predicate, label, ms = 15_000) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const stampOf = (out, tag) => Number(new RegExp(`${tag} (\\d+)`).exec(out)[1]);

test("CL-21: 两个真实进程：持有者在锁内时第二个进程进不去，持有者放锁之后才进", async () => {
  const runDir = tmp("lock-runs");
  try {
    const key = "c".repeat(64);
    const a = startLockChild(runDir, key, 2000, "A");
    await waitUntil(() => a.output().includes("A in"), "A 持锁");
    const b = startLockChild(runDir, key, 10, "B");
    await waitUntil(() => b.output().includes("B start"), "B 启动");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(b.output().includes("B in"), false, "A 还在锁内，B 不能进");
    const [outA, outB] = await Promise.all([a.done, b.done]);
    assert.ok(stampOf(outB, "B in") >= stampOf(outA, "A out"), "B 在 A 释放之后才进锁（没有两个进程同时在锁内）");
    assert.equal(await probeExclusiveLock(consultSlotLockName(createConsultLineageStore(runDir), key)), false, "最后锁已释放");
  } finally { rm(runDir); }
});

test("CL-22: 持有者进程被杀 → 系统自动放锁，等着的另一个进程立刻拿到（没有残锁、没有陈旧判定）", async () => {
  const runDir = tmp("lock2-runs");
  try {
    const key = "d".repeat(64);
    const a = startLockChild(runDir, key, 60_000, "A");
    await waitUntil(() => a.output().includes("A in"), "A 持锁");
    const b = startLockChild(runDir, key, 10, "B");
    await waitUntil(() => b.output().includes("B start"), "B 启动");
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(b.output().includes("B in"), false, "A 活着，B 还在等");
    const killedAt = Date.now();
    a.child.kill();
    const outB = await b.done;
    await a.done;
    assert.ok(stampOf(outB, "B in") - killedAt < 5000, "A 一死 B 马上进（远小于 30 秒的等锁上限）");
    assert.equal(await probeExclusiveLock(consultSlotLockName(createConsultLineageStore(runDir), key)), false);
  } finally { rm(runDir); }
});

test("CL-22b: 同一条异步流里重入同一把锁立即报错（不等满超时）；别的任务照常排队；等不到按超时抛错且不进临界区", async () => {
  const runDir = tmp("lock3-runs");
  try {
    const store = createConsultLineageStore(runDir);
    const key = "e".repeat(64);
    const lockName = consultSlotLockName(store, key);
    const t0 = Date.now();
    await assert.rejects(
      withConsultSlotLock(store, key, async () => withConsultSlotLock(store, key, async () => {})),
      /re-entrant/,
    );
    assert.ok(Date.now() - t0 < 2000, "重入立即报错，不是等满 30 秒");
    assert.equal(await probeExclusiveLock(lockName), false, "报错后外层的锁也已释放");

    let release;
    const gate = new Promise((r) => { release = r; });
    let inside;
    const insideP = new Promise((r) => { inside = r; });
    const holder = withConsultSlotLock(store, key, async () => { inside(); await gate; });
    await insideP;
    let ran = false;
    await assert.rejects(
      withConsultSlotLock(store, key, async () => { ran = true; }, { timeoutMs: 150 }),
      (error) => error.code === "EXCLUSIVE_LOCK_TIMEOUT",
    );
    assert.equal(ran, false, "超时没拿到锁，临界区不执行");
    const waiter = withConsultSlotLock(store, key, async () => "got", { timeoutMs: 5000 });
    release();
    await holder;
    assert.equal(await waiter, "got", "别的任务排队，持有者放锁后拿到");
  } finally { rm(runDir); }
});

// ===== 回收（续）：孤儿同锁、列不全不判孤儿、HEAD 被动过、单一 origin、复用 TD-374 判脏 =====

const unreadableIo = (code) => () => Promise.reject(Object.assign(new Error(code), { code }));

test("CL-24: 孤儿克隆与认领用同一把锁（按克隆名里的 key16）；锁内重读槽，槽又引用它就不删", async () => {
  const s = await seatWithClone();
  try {
    const store = createConsultLineageStore(s.runDir);
    const entry = await store.readEntry(s.keyHash);
    await store.deleteEntry(s.keyHash); // 槽没了：克隆成孤儿
    const orphan = (await planOf(s)).items[0];
    assert.deepEqual([orphan.orphan, orphan.action, orphan.reason], [true, "reclaim", "unreferenced"]);
    const lockName = consultSlotLockName(store, s.keyHash);
    assert.equal(lockName, consultSlotLockName(store, s.name.split("-")[1]), "克隆名里的 key16 推导出的就是认领那把锁");

    // 计划到 apply 之间槽又出现、引用了它：锁内重读 → 不删。
    const referenced = { ...store, listEntries: async () => ({ entries: [{ keyHash: s.keyHash, entry }], complete: true }) };
    assert.deepEqual(await applyOf(s, orphan, { store: referenced, removeFn: () => { throw new Error("must not delete"); } }),
      { outcome: "skipped", reason: "now_referenced" });
    assert.equal(existsSync(s.clonePath), true);

    // 别人（比如一次认领）持着这把锁时，孤儿回收排队等，放锁后才删。
    let release;
    const gate = new Promise((r) => { release = r; });
    let inside;
    const insideP = new Promise((r) => { inside = r; });
    const held = withConsultSlotLock(store, s.keyHash, async () => { inside(); await gate; });
    await insideP;
    let probe = null;
    let finished = false;
    const applying = applyOf(s, orphan, {
      removeFn: (p) => { probe = probeExclusiveLock(lockName); rmSync(p, { recursive: true, force: true }); },
    }).then((r) => { finished = true; return r; });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(finished, false, "锁被占着：孤儿回收在等");
    assert.equal(existsSync(s.clonePath), true);
    release();
    await held;
    assert.deepEqual(await applying, { outcome: "deleted" });
    assert.equal(await probe, true, "删除发生在锁内");
    assert.equal(existsSync(s.clonePath), false);
  } finally { s.cleanup(); }
});

test("CL-25: 槽没列全不判孤儿：目录读不出 / 任何槽读不出或损坏 → 该克隆保留（slot_listing_incomplete），apply 锁内同样", async () => {
  const s = await seatWithClone();
  try {
    const real = createConsultLineageStore(s.runDir);
    await real.deleteEntry(s.keyHash); // 槽没了：列全时它是孤儿
    const orphan = (await planOf(s)).items[0];
    assert.deepEqual([orphan.action, orphan.reason], ["reclaim", "unreferenced"], "对照：列全了才判孤儿");

    // (a) 槽目录读不出（不是"不存在"）。
    const noList = createConsultLineageStore(s.runDir, { readdir: unreadableIo("EACCES") });
    assert.deepEqual((await planOf(s, { store: noList })).items.map((i) => [i.orphan, i.action, i.reason]),
      [[true, "keep", "slot_listing_incomplete"]]);
    assert.deepEqual(await applyOf(s, orphan, { store: noList, removeFn: () => { throw new Error("must not delete"); } }),
      { outcome: "skipped", reason: "slot_listing_incomplete" });

    // (b) 另一个槽损坏。
    const other = join(s.runDir, ".consult-lineage", `${"f".repeat(64)}.json`);
    writeFileSync(other, "{broken");
    assert.deepEqual((await planOf(s)).items.map((i) => [i.action, i.reason]), [["keep", "slot_listing_incomplete"]]);
    assert.deepEqual(await applyOf(s, orphan, { removeFn: () => { throw new Error("must not delete"); } }),
      { outcome: "skipped", reason: "slot_listing_incomplete" });

    // (c) 另一个槽读不出（EACCES，不是损坏）。
    writeFileSync(other, "{}");
    const flaky = createConsultLineageStore(s.runDir, {
      readFile: (p, enc) => (String(p).endsWith(`${"f".repeat(64)}.json`) ? unreadableIo("EACCES")() : readFile(p, enc)),
    });
    assert.deepEqual((await planOf(s, { store: flaky })).items.map((i) => [i.action, i.reason]), [["keep", "slot_listing_incomplete"]]);
    assert.equal(existsSync(s.clonePath), true, "全程没删");
  } finally { s.cleanup(); }
});

test("CL-26: 克隆 HEAD 不是槽里记的 SHA（被动过）：续接更新不 reset、证明失败 head_drift；回收按脏处理（先备份再删）", async () => {
  const s = await seatWithClone();
  try {
    const entry = await createConsultLineageStore(s.runDir).readEntry(s.keyHash);
    assert.deepEqual(entry.clone, { runId: "run_idle", head: s.sha }, "槽里记着检出的 SHA");
    // 在克隆里提交一次：工作区干净，HEAD 已移动。
    writeFileSync(join(s.clonePath, "extra.txt"), "x\n");
    git(s.clonePath, "add", "extra.txt");
    git(s.clonePath, "-c", "user.email=t@t.t", "-c", "user.name=T", "commit", "-q", "-m", "seat commit");
    const moved = git(s.clonePath, "rev-parse", "HEAD");
    assert.notEqual(moved, s.sha);

    const sha2 = commitAnother(s.root);
    assert.deepEqual(
      await alignConsultClone({ runDir: s.runDir, sourceRoot: s.root, cloneName: s.name, targetSha: sha2, expectedHead: s.sha }),
      { ok: false, reason: "not_owned", why: "head_drift" });
    assert.equal(git(s.clonePath, "rev-parse", "HEAD"), moved, "没有 reset，克隆原样");

    const item = { keyHash: s.keyHash, branch: 1, cloneName: s.name };
    const plan = await planOf(s);
    assert.deepEqual([plan.items[0].action, plan.items[0].dirty], ["reclaim", true], "HEAD 被动过 = 计划标脏");
    assert.deepEqual(await applyOf(s, item), { outcome: "skipped", reason: "dirty_not_backed_up" });
    let seen = null;
    assert.deepEqual(await applyOf(s, item, { beforeDelete: async (info) => { seen = info; return { ok: true }; } }), { outcome: "deleted" });
    assert.equal(seen.dirty.headDrift, true);
    assert.equal(seen.recordedHead, s.sha);
    assert.equal(seen.dirty.untracked || seen.dirty.unstaged || seen.dirty.staged, false, "工作区本身是干净的");
    assert.equal(existsSync(s.clonePath), false);
  } finally { s.cleanup(); }
});

test("CL-27: origin 必须恰好一条且是源仓（孤儿克隆也一样）：多出一条 url → 不属于本谱系，更新/回收都保留", async () => {
  const s = await seatWithClone();
  try {
    git(s.clonePath, "config", "--add", "remote.origin.url", s.root); // 两条，其中一条就是源仓
    assert.deepEqual(await proveConsultClone({ runDir: s.runDir, cloneName: s.name, expectedSource: s.root }),
      { ok: false, reason: "not_owned", why: "origin" });
    assert.deepEqual((await planOf(s)).items.map((i) => [i.action, i.reason]), [["keep", "clone_not_owned"]]);

    await createConsultLineageStore(s.runDir).deleteEntry(s.keyHash); // 变孤儿：不知道源仓，只看"恰一条"
    assert.deepEqual((await planOf(s)).items.map((i) => [i.orphan, i.action, i.reason]), [[true, "keep", "clone_not_owned"]]);
    assert.deepEqual(
      await applyOf(s, { cloneName: s.name, keyHash: null, orphan: true }, { removeFn: () => { throw new Error("must not delete"); } }),
      { outcome: "skipped", reason: "clone_not_owned", detail: "origin" });
    assert.equal(existsSync(s.clonePath), true);
  } finally { s.cleanup(); }
});

test("CL-28: 回收判脏复用 TD-374 的函数：索引标志藏起改动（skip-worktree）→ 清点不了，计划与 apply 都保留；没有注入判脏函数也保留", async () => {
  const s = await seatWithClone();
  try {
    const item = { keyHash: s.keyHash, branch: 1, cloneName: s.name };
    git(s.clonePath, "update-index", "--skip-worktree", "a.txt");
    assert.deepEqual((await planOf(s)).items.map((i) => [i.action, i.reason]), [["keep", "inventory_unreadable"]]);
    assert.deepEqual(await applyOf(s, item, { removeFn: () => { throw new Error("must not delete"); } }),
      { outcome: "skipped", reason: "inventory_unreadable" });
    git(s.clonePath, "update-index", "--no-skip-worktree", "a.txt");
    assert.deepEqual((await planOf(s)).items.map((i) => [i.action, i.reason]), [["reclaim", "idle"]], "对照：取消标志后正常");
    const bare = await planConsultLineageReclaim({ runDir: s.runDir, now: () => NOW, readTranscriptFn: s.readTranscriptFn });
    assert.deepEqual(bare.items.map((i) => [i.action, i.reason]), [["keep", "dirty_unreadable"]], "判不了脏 = 保留");
    assert.equal(existsSync(s.clonePath), true);
  } finally { s.cleanup(); }
});

// ===== 席位路由：HEAD 登记/换代、克隆目录是链接 → 零派发 =====

function seatRouteEnv() {
  const { root, sha } = makeRepo("seat-src");
  const runDir = tmp("seat-runs");
  const store = createConsultLineageStore(runDir);
  const agent = { backend: "codex", model: { id: "m1", providerID: "p1" } };
  const seat = (parent) => ({
    agentId: "seat_a", agent, roleId: null,
    backend: { supportsSessionReuse: true, canResumeWithRecoveredSessionId: () => true },
    credentials: {}, parent,
  });
  const ctx = (extra = {}) => ({
    runDir, sourceRoot: root, offReason: null, rootConsultId: MATERIAL.rootConsultId, consultId: "consult_round_1", round: 1,
    targetSha: sha, fresh: false, store, now: () => NOW, readTranscriptFn: transcripts(new Map()),
    runIdFn: () => "run_r1", parentTargetSha: null, ...extra,
  });
  const keyHash = deriveConsultLineageKeyHash({
    rootConsultId: MATERIAL.rootConsultId, workspace: root, agentId: "seat_a",
    ...seatLineageKeyMaterial({ agent, roleId: null }),
  });
  return { root, sha, runDir, store, seat, ctx, keyHash, cleanup: () => { rm(root); rm(runDir); } };
}

const ROUND1 = { runId: "run_r1", consultId: "consult_round_1", round: 1 };
const ROUND2 = { runId: "run_r2", consultId: "consult_round_2", round: 2 };

test("CL-29: 席位路由：每轮都把检出的 SHA 记进槽；克隆 HEAD 被动过 → 不 reset、按 slot_unusable 换代，旧克隆保留", async () => {
  const e = seatRouteEnv();
  try {
    const r1 = await prepareConsultSeat(e.ctx(), e.seat(null));
    assert.deepEqual([r1.outcome, r1.route], ["dispatch", "first"]);
    assert.deepEqual((await e.store.readEntry(e.keyHash)).clone, { runId: "run_r1", head: e.sha });

    const sha2 = commitAnother(e.root, "two\n");
    const readTranscriptFn = transcripts(new Map([["run_r1", runEvents("run_r1")], ["run_r2", runEvents("run_r2")]]));
    const round2 = (extra = {}) => e.ctx({
      consultId: "consult_round_2", round: 2, runIdFn: () => "run_r2", targetSha: sha2, parentTargetSha: e.sha,
      readTranscriptFn, ...extra,
    });
    const r2 = await prepareConsultSeat(round2(), e.seat(ROUND1));
    assert.deepEqual([r2.outcome, r2.route], ["dispatch", "resumed"]);
    assert.equal(r2.clone.path, r1.clone.path, "同一路径续接");
    assert.deepEqual((await e.store.readEntry(e.keyHash)).clone, { runId: "run_r2", head: sha2 }, "每次检出都更新记录的 SHA");

    // 席位在克隆里提交过：工作区干净但 HEAD 不是记录的 sha2。
    writeFileSync(join(r2.clone.path, "seat.txt"), "x\n");
    git(r2.clone.path, "add", "seat.txt");
    git(r2.clone.path, "-c", "user.email=t@t.t", "-c", "user.name=T", "commit", "-q", "-m", "seat commit");
    const moved = git(r2.clone.path, "rev-parse", "HEAD");
    const sha3 = commitAnother(e.root, "three\n");
    const r3 = await prepareConsultSeat(
      e.ctx({ consultId: "consult_round_3", round: 3, runIdFn: () => "run_r3", targetSha: sha3, parentTargetSha: sha2, readTranscriptFn }),
      e.seat(ROUND2),
    );
    assert.deepEqual([r3.outcome, r3.route], ["dispatch", "fresh"]);
    assert.deepEqual(r3.resumeOff, { reason: "slot_unusable" });
    assert.equal(r3.cloneUpdateReason, "not_owned");
    assert.notEqual(r3.clone.path, r2.clone.path, "新代新路径");
    assert.equal(git(r2.clone.path, "rev-parse", "HEAD"), moved, "旧克隆没有被 reset，原样保留");
    assert.equal(git(r3.clone.path, "rev-parse", "HEAD"), sha3);
    const entry = await e.store.readEntry(e.keyHash);
    assert.deepEqual([entry.branch, entry.clone.head, entry.prior.map((g) => g.branch)], [2, sha3, [1]]);
  } finally { e.cleanup(); }
});

test("CL-30: 克隆目录本身是链接（首轮 / 续接）→ 零派发 resume_uncertain + clone_root_link，认领撤回，链接目标不被写", async () => {
  const e = seatRouteEnv();
  const outside = tmp("seat-outside");
  try {
    mkdirSync(join(outside, "fake", ".git"), { recursive: true });
    const first = consultLineageClonePath({ runDir: e.runDir, keyHash: e.keyHash, branch: 1 }).path;
    assert.equal(ensureConsultCloneRoot(e.runDir).ok, true);
    symlinkSync(join(outside, "fake"), first, "junction");
    const r1 = await prepareConsultSeat(e.ctx(), e.seat(null));
    assert.deepEqual([r1.outcome, r1.route, r1.routeReason], ["not_dispatched", "resume_uncertain", "clone_root_link"], "首轮：不是 clone_unusable，零派发");
    assert.deepEqual(r1.resumeOff, { reason: "resume_uncertain" });
    assert.equal(await e.store.readEntry(e.keyHash), null, "认领已撤回");
    assert.equal(existsSync(join(outside, "fake", ".git")), true);
    assert.deepEqual(readdirSync(join(outside, "fake", ".git")), [], "链接目标里什么都没被写");
    rmSync(first, { recursive: false, force: false });

    // 续接：第一轮正常，克隆目录之后被换成链接。
    const ok1 = await prepareConsultSeat(e.ctx(), e.seat(null));
    assert.equal(ok1.outcome, "dispatch");
    rmSync(ok1.clone.path, { recursive: true, force: true });
    symlinkSync(join(outside, "fake"), ok1.clone.path, "junction");
    const readTranscriptFn = transcripts(new Map([["run_r1", runEvents("run_r1")]]));
    const r2 = await prepareConsultSeat(e.ctx({
      consultId: "consult_round_2", round: 2, runIdFn: () => "run_r2", parentTargetSha: e.sha, readTranscriptFn,
    }), e.seat(ROUND1));
    assert.deepEqual([r2.outcome, r2.route, r2.routeReason], ["not_dispatched", "resume_uncertain", "clone_root_link"], "续接：同样零派发");
    assert.equal((await e.store.readEntry(e.keyHash)).runId, "run_r1", "认领撤回到上一轮的条目");
    assert.deepEqual(readdirSync(join(outside, "fake", ".git")), []);
  } finally { e.cleanup(); rm(outside); }
});

test("CL-32: 槽写入的改名、槽删除的 unlink 遇 EPERM/EBUSY 在预算内重试（同 atomicWriteSync 的规则）；其他错误码立即抛；预算用完抛原错误码并删掉临时文件", async () => {
  await withRunDir(async (runDir) => {
    const first = await resolveConsultSeatTurn(turn(runDir));
    const key = first.keyHash;
    const slotDir = join(runDir, ".consult-lineage");
    const base = await createConsultLineageStore(runDir).readEntry(key);
    const leftovers = () => readdirSync(slotDir).filter((n) => n.includes(".tmp-"));
    const flaky = (codes, calls) => async (...args) => {
      calls.n += 1;
      const code = codes[calls.n - 1];
      if (code) throw Object.assign(new Error(code), { code });
      return renameAsync(...args);
    };
    let t = 0;
    const fakeClock = () => ({ sleepFn: async () => {}, nowFn: () => (t += 500), budgetMs: 2000 });

    // 前两次 EPERM / EBUSY、第三次成功 → 写入成功，没有临时文件残留。
    const ok = { n: 0 };
    const store = createConsultLineageStore(runDir, { rename: flaky(["EPERM", "EBUSY"], ok) }, { sleepFn: async () => {} });
    await store.writeEntry(key, { ...base, round: 5 });
    assert.equal(ok.n, 3, "改名试了三次");
    assert.equal((await store.readEntry(key)).round, 5);
    assert.deepEqual(leftovers(), []);

    // 一直 EPERM → 预算用完后抛出原错误码（不是别的），临时文件已删，槽保持原样。
    const stuck = { n: 0 };
    const stuckStore = createConsultLineageStore(runDir, { rename: flaky(Array(100).fill("EPERM"), stuck) }, fakeClock());
    await assert.rejects(stuckStore.writeEntry(key, { ...base, round: 9 }), (error) => error.code === "EPERM");
    assert.ok(stuck.n > 1 && stuck.n < 100, `只在预算内重试（${stuck.n} 次）`);
    assert.deepEqual(leftovers(), [], "失败后临时文件已删");
    assert.equal((await store.readEntry(key)).round, 5, "失败的写不改槽");

    // 其他错误码立即抛出，不重试。
    const denied = { n: 0 };
    const deniedStore = createConsultLineageStore(runDir, { rename: flaky(["EACCES"], denied) }, { sleepFn: async () => {} });
    await assert.rejects(deniedStore.writeEntry(key, { ...base, round: 7 }), (error) => error.code === "EACCES");
    assert.equal(denied.n, 1);
    assert.deepEqual(leftovers(), []);

    // 删除同规则：EPERM 两次后成功；一直 EPERM 抛原码；ENOENT = 已删，不抛、不重试。
    const unlinks = { n: 0 };
    const flakyUnlink = (codes) => async (...args) => {
      unlinks.n += 1;
      const code = codes[unlinks.n - 1];
      if (code) throw Object.assign(new Error(code), { code });
      return unlinkAsync(...args);
    };
    const delStore = createConsultLineageStore(runDir, { unlink: flakyUnlink(["EPERM", "EPERM"]) }, { sleepFn: async () => {} });
    await delStore.deleteEntry(key);
    assert.equal(unlinks.n, 3);
    assert.equal(await store.readEntry(key), null, "槽已删");
    unlinks.n = 0;
    const stuckDel = createConsultLineageStore(runDir, { unlink: flakyUnlink(Array(100).fill("EBUSY")) }, fakeClock());
    await assert.rejects(stuckDel.deleteEntry(key), (error) => error.code === "EBUSY");
    assert.ok(unlinks.n > 1 && unlinks.n < 100);
    unlinks.n = 0;
    await store.deleteEntry(key); // 槽已不在：ENOENT 不是错误
    const missing = createConsultLineageStore(runDir, { unlink: async (...args) => { unlinks.n += 1; return unlinkAsync(...args); } });
    await missing.deleteEntry(key);
    assert.equal(unlinks.n, 1, "ENOENT 不重试");
  });
});

test("CL-33: 运行目录换写法（联接点别名、盘符/路径大小写、斜杠方向）得到同一把锁，一方持有时另一方进不去；运行目录读不出真实路径 → 拒绝", async () => {
  const real = tmp("lock-alias-real");
  const parent = tmp("lock-alias-parent");
  try {
    const alias = join(parent, "alias");
    symlinkSync(real, alias, "junction");
    const key = "ab".repeat(32);
    const stores = { real: createConsultLineageStore(real), alias: createConsultLineageStore(alias) };
    if (process.platform === "win32") {
      stores.upper = createConsultLineageStore(real.toUpperCase());
      stores.lower = createConsultLineageStore(real.toLowerCase());
      stores.slashes = createConsultLineageStore(real.replace(/\\/g, "/"));
    }
    const names = Object.entries(stores).map(([label, s]) => [label, consultSlotLockName(s, key)]);
    for (const [label, name] of names) assert.equal(name, names[0][1], `${label} 与真实路径是同一把锁`);

    // 一方持有时，换写法的另一方进不去（等到超时，临界区不执行）。
    for (const holderLabel of ["real", "alias"]) {
      let release;
      const gate = new Promise((r) => { release = r; });
      let inside;
      const insideP = new Promise((r) => { inside = r; });
      const held = withConsultSlotLock(stores[holderLabel], key, async () => { inside(); await gate; });
      await insideP;
      for (const [label, other] of Object.entries(stores)) {
        if (label === holderLabel) continue;
        let ran = false;
        await assert.rejects(
          withConsultSlotLock(other, key, async () => { ran = true; }, { timeoutMs: 100 }),
          (error) => error.code === "EXCLUSIVE_LOCK_TIMEOUT",
          `${holderLabel} 持有时 ${label} 进不去`,
        );
        assert.equal(ran, false);
      }
      release();
      await held;
    }

    // 运行目录不存在 / 读不出真实路径：算不出锁名，直接拒绝，临界区不执行。
    const missing = createConsultLineageStore(join(real, "no-such-run-dir"));
    assert.throws(() => consultSlotLockName(missing, key), (error) => error.code === "ENOENT");
    let ran = false;
    await assert.rejects(withConsultSlotLock(missing, key, async () => { ran = true; }), (error) => error.code === "ENOENT");
    assert.equal(ran, false);
  } finally { rm(real); rm(parent); }
});

test("CL-31: 目标还在不在只认 ENOENT：不存在 = 不在；别的 lstat 错误 = 不确定，按还在算", () => {
  const dir = tmp("path-present");
  try {
    assert.equal(pathPresent(join(dir, "nope")), false);
    writeFileSync(join(dir, "f"), "x");
    assert.equal(pathPresent(join(dir, "f")), true);
    assert.equal(pathPresent(`${dir}\0bad`), true, "非 ENOENT 的错误（这里是含 NUL 的非法路径）= 不确定 = 当作还在");
  } finally { rm(dir); }
});

// ===== 杂项 =====

test("CL-23: 会审席 runId 形状（缺省取当前时间）", () => {
  assert.match(generateConsultSeatRunId(Date.UTC(2026, 0, 1, 2, 3, 4), () => "abcdef"), /^run_20260101020304000abcdef$/);
  assert.match(generateConsultSeatRunId(), /^run_\d{17}[0-9a-z]{6}$/);
});
